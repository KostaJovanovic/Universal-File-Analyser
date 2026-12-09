/* Analyser - shared "page preview" presentation for documents
   ============================================================================
   Mirrors the PDF viewer's page experience for documents that have no real
   page geometry of their own (Word/ODF text, spreadsheets, presentations).

   Two halves:
     1. paginateFlow(contentEl, opts) - takes a container of flowing block
        children (paragraphs, headings, tables, images, as docx/odf produce)
        and lays them out onto A4-proportioned page sheets, breaking to a new
        sheet whenever the current one fills up. Returns an array of .anr-page
        nodes. Blocks taller than a whole page are left to overflow their sheet
        rather than being split mid-block (good enough, and never loses text).
     2. pagedPreviewCard(pages, opts) - builds the "Page previews" card: the
        sheets shown at a readable size, revealed in batches (like the PDF
        thumbnails), each clickable to open the reader (openDocLightbox):
        every page in one scrolling column, with page jumps and pinch / wheel zoom.

   Callers that already have natural pages (one slide / one sheet each) build
   the .anr-page nodes themselves and skip straight to pagedPreviewCard.
   ============================================================================ */
import { el, row, openOverlayBack, lightboxOpened } from '../core/util.js';
import { PAGED_PAGES_MAX, PAGED_TEXT_LINES_MAX } from '../core/limits.js';
// A4 at ~96dpi is 794x1123; we trim to a slightly narrower sheet that reads
// well inside a card and still keeps the 1:1.414 proportion.
export const PAGE_W = 760;
export const PAGE_H = 1075;
// Build an empty A4 page sheet. `variant` tweaks the look ('slide' = landscape
// presentation page, 'sheet' = spreadsheet page that may grow tall).
export function makePage(variant) {
    const p = el('div', { class: 'anr-page' + (variant ? ' anr-page--' + variant : '') });
    return p;
}
// Lay flowing block content onto page sheets. Mutates contentEl (moves its
// children into the returned pages), so callers must read any whole-document
// text BEFORE calling this.
export function paginateFlow(contentEl, opts = {}) {
    const pageH = opts.pageHeight || PAGE_H;
    const maxPages = opts.maxPages || PAGED_PAGES_MAX;
    // Offscreen host so each page can be measured with real layout while hidden.
    const host = el('div', {
        style: 'position:absolute;left:-99999px;top:0;visibility:hidden;width:' + PAGE_W + 'px;'
    });
    document.body.appendChild(host);
    const pages = [];
    const blocks = Array.from(contentEl.children);
    let page = makePage();
    // Declared out here so the catch below can rescue anything left inside it -
    // the blocks live in this sheet until they are dealt out, so letting it go
    // down with the host on an error would lose the document rather than
    // degrading to a partial one.
    const measure = makePage();
    let next = 0; // index of the first block not yet measured
    let truncated = false; // the page cap cut the flow short
    try {
        // Measure the whole flow once, then distribute arithmetically.
        //
        // This used to append a block to a live page and immediately read
        // page.scrollHeight to decide whether to break - a write/read/write cycle
        // that forces a synchronous layout on every single block, against a host
        // attached to document.body so each one is a real full-document reflow. A
        // long document meant tens of thousands of them in one unbroken task, and
        // this function is the shared spine of the docx/odf/textdoc/legacy-office/
        // markdown viewers, so every one of them paid it.
        //
        // Now: lay every block out once in a single sheet (writes), read all the
        // geometry in one pass (one flush for the entire document), then decide the
        // page breaks with pure arithmetic and move the blocks into place (writes
        // only, never read again).
        host.appendChild(measure);
        let capacity = 0;
        let pageTop = 0;
        let used = 0; // height already filled on the current page, carried across chunks
        // The flow is measured a chunk of blocks at a time, so a document far past
        // the page cap stops being laid out as soon as the cap is reached instead
        // of paying for one enormous layout first and then dropping the rest.
        // A document that fits in one chunk is measured exactly as before.
        while (next < blocks.length && page) {
            const chunk = blocks.slice(next, next + PAGINATE_CHUNK);
            for (const b of chunk)
                measure.appendChild(b);
            next += chunk.length;
            // --- read pass: nothing below this writes until every measurement is in ---
            if (!capacity) {
                const cs = getComputedStyle(measure);
                const padV = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
                // scrollHeight used to be compared against pageH including padding, so the
                // usable content height is the sheet minus its own padding.
                capacity = Math.max(50, pageH - padV);
            }
            const tops = [], heights = [];
            for (const b of chunk) {
                tops.push(b.offsetTop);
                heights.push(b.offsetHeight);
            }
            // --- write pass ---
            pageTop = (tops.length ? tops[0] : 0) - used;
            for (let i = 0; i < chunk.length; i++) {
                // Same rule as before: a block that overflows moves to the next page,
                // unless it is the only thing on this one.
                if (page.childElementCount > 0 && (tops[i] + heights[i] - pageTop) > capacity + 2) {
                    pages.push(page);
                    if (pages.length >= maxPages) {
                        page = null;
                        truncated = true;
                        break;
                    }
                    page = makePage();
                    pageTop = tops[i];
                }
                page.appendChild(chunk[i]);
                used = tops[i] + heights[i] - pageTop;
            }
            // Whatever a cap break left in the measuring sheet goes with it.
            if (!page)
                while (measure.firstChild)
                    measure.removeChild(measure.firstChild);
        }
        if (next < blocks.length)
            truncated = true;
    }
    catch (_) {
        // Fall through with whatever we paginated, keeping any unplaced blocks.
        // (A maxPages break leaves blocks unplaced deliberately - that path doesn't throw.)
        if (page) {
            while (measure.firstChild)
                page.appendChild(measure.firstChild);
            for (; next < blocks.length; next++)
                page.appendChild(blocks[next]);
        }
    }
    measure.remove();
    if (page)
        pages.push(page);
    host.remove();
    // Say so when the cap cut the document short, rather than silently ending.
    if (truncated && pages.length)
        pages[pages.length - 1].appendChild(truncationNote(pages.length));
    return pages;
}
// Blocks laid out per measuring pass in paginateFlow.
const PAGINATE_CHUNK = 1500;
function truncationNote(shown) {
    return el('p', { style: 'margin:16px 0 0;font-size:12px;font-style:italic;color:#666;' }, 'The preview stops here, after ' + shown + ' pages - the rest of the document is not shown.');
}
// Lay plain text onto page sheets. `mono` keeps source formatting (one block
// per line, monospace, whitespace preserved); otherwise each line becomes a
// prose paragraph. Returns page nodes ready for pagedPreviewCard.
export function paginateText(text, opts = {}) {
    const container = document.createElement('div');
    let lines = String(text == null ? '' : text).split('\n');
    // Size wall: one DOM block per line, and paginateFlow stops at its page cap
    // anyway, so never build more lines than the preview could possibly show.
    if (lines.length > PAGED_TEXT_LINES_MAX)
        lines = lines.slice(0, PAGED_TEXT_LINES_MAX);
    if (opts.mono) {
        container.style.cssText = 'font-family:var(--font-mono, monospace);font-size:12.5px;line-height:1.5;';
        for (const ln of lines) {
            const d = document.createElement('div');
            d.style.cssText = 'white-space:pre-wrap;min-height:1.2em;';
            d.textContent = ln;
            container.appendChild(d);
        }
    }
    else {
        let blanks = 0;
        for (const raw of lines) {
            const line = raw.replace(/\s+$/, '');
            if (!line) {
                if (++blanks > 1)
                    continue;
            }
            else
                blanks = 0;
            const p = document.createElement('p');
            p.style.margin = line ? '0 0 10px' : '0 0 4px';
            p.textContent = line || ' ';
            container.appendChild(p);
        }
    }
    return paginateFlow(container, opts);
}
// The document reader. Every page sits in one scrolling column, the way Google
// Drive's and PDF.js's viewers work: scroll or swipe to read on, and the counter
// follows the page in view. The side arrows, ← / → and PageUp / PageDown jump a
// page; Home / End go to either end. Zoom with the - % + control, Ctrl+wheel or a
// trackpad pinch, a two-finger pinch on a phone, the + / - / 0 keys, or a
// double-click / double-tap at a point. A single drag still selects text. Built
// once and reused; each open clones that document's pages in (the grid keeps its
// own nodes).
export function openDocLightbox(pages, startIndex, label) {
    const overlay = document.getElementById('anr-doc-viewer') || buildDocViewer();
    const wasHidden = overlay.hidden;
    overlay.hidden = false; // visible first: the fit is measured from the stage
    document.body.style.overflow = 'hidden';
    overlay._load(pages, startIndex, label || 'Page');
    if (wasHidden) {
        overlay._backClose = openOverlayBack(overlay._hide);
        lightboxOpened(overlay, 'Document viewer');
        // Focus the pages, not Close: Space / Shift+Space then scroll a screen, as in
        // every document reader, and keys work without a click first.
        overlay.querySelector('.anr-doc-stage').focus({ preventScroll: true });
    }
}
// Zoom steps for - / + (1 = the sheet at its own 760 px width).
const DOC_ZOOMS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.25, 1.5, 2, 3, 4];
function buildDocViewer() {
    const overlay = el('div', { id: 'anr-doc-viewer', class: 'lightbox anr-doc-lightbox' });
    overlay.hidden = true;
    const closeBtn = el('button', { type: 'button', class: 'lightbox-close', 'aria-label': 'Close' }, 'Close');
    const prevBtn = el('button', { type: 'button', class: 'lightbox-nav lightbox-prev', 'aria-label': 'Previous page', title: 'Previous page (←)' }, '‹');
    const nextBtn = el('button', { type: 'button', class: 'lightbox-nav lightbox-next', 'aria-label': 'Next page', title: 'Next page (→)' }, '›');
    const meta = el('p', { class: 'lightbox-meta' });
    const stage = el('div', { class: 'anr-doc-stage', tabindex: '-1' });
    const col = el('div', { class: 'anr-doc-col' });
    stage.appendChild(col);
    const zBtn = (txt, title, fn) => {
        const b = el('button', { type: 'button', class: 'lightbox-zoom-btn', title, 'aria-label': title }, txt);
        b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
        return b;
    };
    const pct = zBtn('', 'Fit the page to the screen (0)', () => setZoom(fit));
    pct.className = 'lightbox-zoom-pct';
    overlay.append(closeBtn, prevBtn, nextBtn, el('div', { class: 'lightbox-center' }, [stage]), meta, el('div', { class: 'lightbox-zoom' }, [zBtn('−', 'Zoom out (-)', () => step(-1)), pct, zBtn('+', 'Zoom in (+)', () => step(1))]));
    let sheets = [], label = 'Page', zoom = 1, fit = 1;
    // CSS `zoom` scales the layout, so the scroll area grows with it and text stays
    // selectable. Firefox before 126 lacks it: there a top-left transform stands in,
    // which adds the same scaled overflow to the stage.
    const hasCssZoom = !!(window.CSS && CSS.supports && CSS.supports('zoom', '2'));
    if (!hasCssZoom) {
        col.style.transformOrigin = '0 0';
        col.style.margin = '0';
    }
    function applyZoom(z) {
        zoom = Math.max(0.2, Math.min(5, z));
        if (hasCssZoom)
            col.style.zoom = String(zoom);
        else
            col.style.transform = 'scale(' + zoom + ')';
        pct.textContent = Math.round(zoom * 100) + '%';
    }
    // Zoom to z keeping the document point under (x, y) - the stage centre by default - in place.
    function setZoom(z, x, y) {
        const sr = stage.getBoundingClientRect();
        const px = x ?? sr.left + sr.width / 2, py = y ?? sr.top + sr.height / 2;
        const r0 = col.getBoundingClientRect();
        const fx = (px - r0.left) / r0.width, fy = (py - r0.top) / r0.height;
        applyZoom(z);
        const r1 = col.getBoundingClientRect();
        stage.scrollLeft += r1.left + fx * r1.width - px;
        stage.scrollTop += r1.top + fy * r1.height - py;
    }
    function step(dir) {
        const z = dir > 0 ? DOC_ZOOMS.find((v) => v > zoom * 1.01) : [...DOC_ZOOMS].reverse().find((v) => v < zoom * 0.99);
        if (z)
            setZoom(z);
    }
    const toggleZoom = (x, y) => setZoom(zoom > fit * 1.2 ? fit : Math.max(fit * 2, 1), x, y);
    // The page whose top has passed the upper third of the view (the last one once
    // scrolled to the bottom, however short it is).
    function current() {
        if (!sheets.length)
            return 0;
        if (stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 2)
            return sheets.length - 1;
        const sr = stage.getBoundingClientRect(), line = sr.top + sr.height / 3;
        let lo = 0, hi = sheets.length - 1;
        while (lo < hi) {
            const m = (lo + hi + 1) >> 1;
            if (sheets[m].getBoundingClientRect().top <= line)
                lo = m;
            else
                hi = m - 1;
        }
        return lo;
    }
    function go(i) {
        i = Math.max(0, Math.min(sheets.length - 1, i));
        stage.scrollTop += sheets[i].getBoundingClientRect().top - stage.getBoundingClientRect().top - 12;
        sync();
    }
    function sync() {
        const i = current();
        meta.replaceChildren(el('span', { class: 'lightbox-count' }, label + ' ' + (i + 1) + ' / ' + sheets.length));
        prevBtn.hidden = i <= 0;
        nextBtn.hidden = i >= sheets.length - 1;
    }
    let syncQueued = false;
    stage.addEventListener('scroll', () => {
        if (syncQueued)
            return;
        syncQueued = true;
        requestAnimationFrame(() => { syncQueued = false; sync(); });
    }, { passive: true });
    overlay._hide = () => { overlay.hidden = true; document.body.style.overflow = ''; overlay._backClose = null; col.replaceChildren(); sheets = []; };
    const close = () => { if (overlay._backClose)
        overlay._backClose();
    else
        overlay._hide(); };
    closeBtn.addEventListener('click', close);
    prevBtn.addEventListener('click', (e) => { e.stopPropagation(); go(current() - 1); });
    nextBtn.addEventListener('click', (e) => { e.stopPropagation(); go(current() + 1); });
    // A click on the backdrop beside the pages closes - but only a real click: not
    // one that ends a text selection, and not the end of a drag (a drag that starts
    // beside the pages ends with its click on the stage).
    let downX = 0, downY = 0;
    overlay.addEventListener('pointerdown', (e) => { downX = e.clientX; downY = e.clientY; }, true);
    overlay.addEventListener('click', (e) => {
        if (e.target !== overlay && e.target !== stage)
            return;
        if (Math.hypot(e.clientX - downX, e.clientY - downY) > 5)
            return;
        const sel = window.getSelection && window.getSelection();
        if (sel && String(sel).length)
            return;
        close();
    });
    document.addEventListener('keydown', (e) => {
        if (overlay.hidden || e.ctrlKey || e.metaKey || e.altKey)
            return;
        const k = e.key;
        if (k === 'Escape')
            close();
        else if (k === 'ArrowLeft' || k === 'PageUp')
            go(current() - 1);
        else if (k === 'ArrowRight' || k === 'PageDown')
            go(current() + 1);
        else if (k === 'Home')
            go(0);
        else if (k === 'End')
            go(sheets.length - 1);
        else if (k === 'ArrowUp' || k === 'ArrowDown')
            stage.scrollBy(0, k === 'ArrowUp' ? -60 : 60);
        else if (k === '+' || k === '=')
            step(1);
        else if (k === '-' || k === '_')
            step(-1);
        else if (k === '0')
            setZoom(fit);
        else
            return;
        e.preventDefault();
    });
    // Ctrl+wheel, and a trackpad pinch (which arrives as one), zoom at the pointer.
    stage.addEventListener('wheel', (e) => {
        if (!e.ctrlKey && !e.metaKey)
            return;
        e.preventDefault();
        setZoom(zoom * Math.exp(-e.deltaY * 0.01), e.clientX, e.clientY);
    }, { passive: false });
    // Two-finger pinch on a touch screen. The stage's touch-action keeps the browser
    // from zooming the whole page instead; one finger still scrolls natively.
    let pinch0 = 0, pinchZ = 1, pinchRaf = 0;
    const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    stage.addEventListener('touchstart', (e) => { if (e.touches.length === 2) {
        pinch0 = dist(e.touches);
        pinchZ = zoom;
    } }, { passive: true });
    stage.addEventListener('touchmove', (e) => {
        if (e.touches.length !== 2 || !pinch0)
            return;
        if (e.cancelable)
            e.preventDefault();
        const z = pinchZ * dist(e.touches) / pinch0;
        const x = (e.touches[0].clientX + e.touches[1].clientX) / 2, y = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        cancelAnimationFrame(pinchRaf); // one relayout a frame, however fast the events come
        pinchRaf = requestAnimationFrame(() => setZoom(z, x, y));
    }, { passive: false });
    stage.addEventListener('touchend', (e) => { if (e.touches.length < 2)
        pinch0 = 0; });
    // Double-click / double-tap zooms in at the point, and back out to fit.
    stage.addEventListener('dblclick', (e) => {
        e.preventDefault();
        const sel = window.getSelection && window.getSelection();
        if (sel)
            sel.removeAllRanges(); // the double-click also selected a word
        toggleZoom(e.clientX, e.clientY);
    });
    let lastTap = 0, lastX = 0, lastY = 0;
    stage.addEventListener('pointerup', (e) => {
        if (e.pointerType !== 'touch')
            return;
        const now = e.timeStamp;
        if (now - lastTap < 320 && Math.abs(e.clientX - lastX) < 30 && Math.abs(e.clientY - lastY) < 30) {
            const sel = window.getSelection && window.getSelection();
            if (!(sel && String(sel).length))
                toggleZoom(e.clientX, e.clientY);
            lastTap = 0;
        }
        else {
            lastTap = now;
            lastX = e.clientX;
            lastY = e.clientY;
        }
    });
    // A resize or rotation changes what "fit" is; keep the reader at fit if it was.
    window.addEventListener('resize', () => {
        if (overlay.hidden)
            return;
        const wasFit = Math.abs(zoom - fit) < 0.01;
        fit = fitZoom();
        if (wasFit)
            setZoom(fit);
    });
    function fitZoom() { return Math.min(1, Math.max(0.2, (stage.clientWidth - 24) / PAGE_W)); }
    overlay._load = (pages, start, lbl) => {
        label = lbl;
        sheets = pages.map((p) => {
            const s = p.cloneNode(true);
            s.classList.add('anr-page--lightbox');
            return s;
        });
        col.replaceChildren(...sheets);
        fit = fitZoom();
        applyZoom(fit);
        stage.scrollLeft = 0;
        go(start);
    };
    document.body.appendChild(overlay);
    return overlay;
}
// Thumbnail width for the preview grid. On phones shrink it so at least two
// previews sit side by side per row (two tiles + the grid's 16px gap must clear
// the viewport, less a rough allowance for the card/results padding); capped at
// 200 and floored so it never gets uselessly tiny. Everything downstream (inner
// scale, height cap, box width) derives from this, so the tile stays
// self-consistent at any width - and the ghost sheets below use it too, so the
// swap from placeholder to real pages doesn't shift the layout.
export function thumbWidth() {
    const vw = (typeof window !== 'undefined' && window.innerWidth) || 1024;
    return vw <= 560 ? Math.max(132, Math.floor((vw - 48 - 16) / 2)) : 200;
}
// One empty page-shaped tile. Grids that aren't the A4 page grid (PPTX slides,
// comic pages) build their own `.anr-ghost-sheet` div at their own size - the
// placeholder is a CSS idiom, so it doesn't need to come through here.
function ghostSheet(w, h) {
    const box = el('div', { class: 'anr-ghost-sheet' });
    box.style.width = w + 'px';
    box.style.height = h + 'px';
    return box;
}
// The stand-in "Page previews" card, shown from the moment a file is known to be
// paged until its real sheets exist. Getting to them takes a while - unzip, parse
// and paginate for an Office document, one pdf.js render pass per page for a PDF -
// and without a placeholder the results look finished, then shove everything down
// when a tall card lands on top of them. Callers keep the returned node and
// `.replaceWith()` the real card (or the "nothing to preview" one) onto it.
// opts: { title, note, count }
export function pagePreviewSkeleton(opts = {}) {
    const count = Math.max(1, Math.min(opts.count || 4, 12));
    const w = thumbWidth();
    const h = Math.round(w * (PAGE_H / PAGE_W));
    const card = el('div', { class: 'anr-card' });
    card.appendChild(el('h3', {}, opts.title || 'Page previews'));
    card.appendChild(el('p', { class: 'anr-hint' }, opts.note || 'Preparing pages…'));
    const grid = el('div', { class: 'anr-page-grid' });
    for (let i = 0; i < count; i++) {
        const fig = el('figure', { class: 'anr-page-fig' });
        fig.style.width = w + 'px';
        fig.appendChild(ghostSheet(w, h));
        // A blank bar rather than "Page 1", "Page 2": the page count is usually still
        // unknown here, so a numbered caption would promise pages that may not exist.
        fig.appendChild(el('figcaption', { class: 'anr-page-cap' }, el('span', { class: 'anr-page-cap-ghost' })));
        grid.appendChild(fig);
    }
    card.appendChild(grid);
    return card;
}
// Build the "Page previews" card from an array of .anr-page nodes. Pages are
// revealed in batches so a long document doesn't lay out every sheet up front.
// opts: { title, label, initial, batch }
export function pagedPreviewCard(pages, opts = {}) {
    const title = opts.title || 'Page previews';
    const label = opts.label || 'Page';
    const batch = opts.batch || 12;
    const initial = opts.initial || Math.min(pages.length, 12);
    const THUMB_W = thumbWidth();
    const card = el('div', { class: 'anr-card' });
    card.appendChild(el('h3', {}, title));
    if (!pages.length) {
        card.appendChild(el('p', { class: 'anr-hint' }, 'No content to preview.'));
        return card;
    }
    const grid = el('div', { class: 'anr-page-grid' });
    card.appendChild(grid);
    const btnRow = el('div', { class: 'anr-btn-row' });
    const moreBtn = el('button', { type: 'button', class: 'anr-btn' }, 'Show next ' + batch + ' pages');
    const allBtn = el('button', { type: 'button', class: 'anr-btn' }, 'Show all');
    btnRow.appendChild(moreBtn);
    btnRow.appendChild(allBtn);
    card.appendChild(btnRow);
    let shown = 0;
    function addPage(i) {
        const inner = el('div', { class: 'anr-page-thumb-inner' });
        inner.appendChild(pages[i]);
        const box = el('div', { class: 'anr-page-thumb', title: 'Click to read', tabindex: '0', role: 'button', 'aria-label': 'Read from ' + label.toLowerCase() + ' ' + (i + 1) });
        box.appendChild(inner);
        box.addEventListener('click', () => openDocLightbox(pages, i, label));
        box.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openDocLightbox(pages, i, label);
        } });
        const fig = el('figure', { class: 'anr-page-fig' });
        fig.appendChild(box);
        fig.appendChild(el('figcaption', { class: 'anr-page-cap' }, label + ' ' + (i + 1)));
        grid.appendChild(fig);
        // Scale the full-width sheet down to a thumbnail (like the PDF page grid),
        // sizing the clip box from the laid-out page height - capped so a tall
        // spreadsheet stays a compact tile. Width is driven here (not just CSS) so the
        // responsive THUMB_W above stays in step with the inner scale.
        fig.style.width = THUMB_W + 'px';
        box.style.width = THUMB_W + 'px';
        const scale = THUMB_W / PAGE_W;
        inner.style.transform = 'scale(' + scale + ')';
        const h = pages[i].offsetHeight || PAGE_H;
        box.style.height = Math.min(Math.round(THUMB_W * 1.6), Math.round(h * scale)) + 'px';
    }
    function reveal(upTo) {
        for (; shown < upTo && shown < pages.length; shown++)
            addPage(shown);
        if (shown >= pages.length) {
            btnRow.hidden = true;
        }
        else {
            btnRow.hidden = false;
            moreBtn.textContent = 'Show next ' + batch + ' pages (' + shown + '/' + pages.length + ')';
        }
    }
    moreBtn.addEventListener('click', () => reveal(shown + batch));
    allBtn.addEventListener('click', () => reveal(pages.length));
    reveal(initial);
    return card;
}
// Build a "Text content" card of per-page, selectable + copyable text blocks
// (the same shape the PDF viewer uses), revealed in batches. `pageTexts` is one
// string per page. opts: { title, label, initial, batch }
export function pagedTextCard(pageTexts, opts = {}) {
    const label = opts.label || 'Page';
    const batch = opts.batch || 5;
    const total = pageTexts.length;
    const lower = label.toLowerCase();
    const card = el('div', { class: 'anr-card' });
    card.appendChild(el('h3', {}, opts.title || 'Text content'));
    const all = pageTexts.join('\n\n');
    const words = all.trim() ? all.trim().split(/\s+/).filter(Boolean).length : 0;
    const tbl = el('table', { class: 'anr-readout' });
    tbl.appendChild(row('Words', words.toLocaleString()));
    tbl.appendChild(row('Characters', all.length.toLocaleString()));
    card.appendChild(tbl);
    const copyAll = el('button', { type: 'button', class: 'anr-btn', style: 'margin:8px 0;' }, 'Copy all text');
    copyAll.addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(all);
            copyAll.textContent = 'Copied ✓';
        }
        catch (_) {
            copyAll.textContent = 'Copy failed';
        }
        setTimeout(() => { copyAll.textContent = 'Copy all text'; }, 2000);
    });
    card.appendChild(copyAll);
    const wrap = el('div', { class: 'anr-pagetext-wrap' });
    card.appendChild(wrap);
    const btnRow = el('div', { class: 'anr-btn-row' });
    const moreBtn = el('button', { type: 'button', class: 'anr-btn' }, 'Show next ' + batch);
    const allBtn = el('button', { type: 'button', class: 'anr-btn' }, 'Show all');
    btnRow.appendChild(moreBtn);
    btnRow.appendChild(allBtn);
    card.appendChild(btnRow);
    if (!total) {
        wrap.appendChild(el('p', { class: 'anr-hint' }, 'No text content found.'));
        btnRow.hidden = true;
        return card;
    }
    let shown = 0;
    function block(i) {
        const b = el('div', { class: 'anr-pagetext-block' });
        const head = el('div', { class: 'anr-pagetext-head' });
        head.appendChild(el('span', { class: 'anr-pagetext-label' }, label + ' ' + (i + 1)));
        const t = (pageTexts[i] || '').trim();
        if (t) {
            const cp = el('button', { type: 'button', class: 'anr-btn anr-btn-sm' }, 'Copy');
            cp.addEventListener('click', async () => {
                try {
                    await navigator.clipboard.writeText(t);
                    cp.textContent = 'Copied';
                }
                catch (_) {
                    cp.textContent = 'Failed';
                }
                setTimeout(() => { cp.textContent = 'Copy'; }, 1500);
            });
            head.appendChild(cp);
        }
        b.appendChild(head);
        const pre = el('pre', { class: 'anr-pagetext' });
        pre.textContent = t || '(no text on this ' + lower + ')';
        b.appendChild(pre);
        wrap.appendChild(b);
    }
    function reveal(upTo) {
        for (; shown < upTo && shown < total; shown++)
            block(shown);
        if (shown >= total) {
            btnRow.hidden = true;
        }
        else {
            btnRow.hidden = false;
            moreBtn.textContent = 'Show next ' + batch + ' (' + shown + '/' + total + ')';
        }
    }
    moreBtn.addEventListener('click', () => reveal(shown + batch));
    allBtn.addEventListener('click', () => reveal(total));
    reveal(Math.min(total, opts.initial || 5));
    return card;
}
//# sourceMappingURL=paged.js.map