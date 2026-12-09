/* Analyser - PPTX slide viewer
   Reads .pptx (Office Open XML presentation) and renders each slide as a card
   with its text (title + body) and any embedded images, in presentation order. */
import { el, row, rowHelp, fmtBytes, integrityCard, errorCard, openOverlayBack, blobImg } from '../core/util.js';
import { openZip } from './zip.js';
const EMU_PER_PX = 9525; // 914400 EMU/inch ÷ 96 px/inch
// Open a slide full-size in a lightbox. The real slide element is MOVED into the
// overlay (not cloned) so its embedded-image click handlers keep working, and a
// comment node marks its place in the grid so it can be returned on close. The
// slide sizes its text from container-query units (see .anr-pptx-slide), so at
// the overlay's width the text renders large instead of thumbnail-sized.
// The deck can be stepped through in place, like a slideshow: the ‹ › buttons,
// ← / → / PageUp / PageDown, Home / End, or a sideways swipe; the heading counts
// "Slide 3 / 12". Each step returns the shown slide to the grid first.
function openSlideLightbox(start) {
    const grid = start.parentElement;
    let box = null, placeholder = null;
    const title = el('h3', {});
    const navBtn = (txt, label) => el('button', { type: 'button', class: 'anr-btn anr-pptx-nav', 'aria-label': label, title: label }, txt);
    const prevBtn = navBtn('‹', 'Previous slide (←)'), nextBtn = navBtn('›', 'Next slide (→)');
    const closeBtn = el('button', { type: 'button', class: 'fmt-overlay-close', 'aria-label': 'Close' }, '×');
    const header = el('div', { class: 'fmt-overlay-header' }, [title, el('div', { class: 'anr-pptx-navs' }, [prevBtn, nextBtn, closeBtn])]);
    const bodyEl = el('div', { class: 'fmt-overlay-body' });
    const inner = el('div', { class: 'fmt-overlay-inner', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Slide viewer' }, [header, bodyEl]);
    const overlay = el('div', { class: 'fmt-overlay anr-pptx-lightbox' }, [inner]);
    document.body.appendChild(overlay);
    document.body.style.overflow = 'hidden';
    // Put the shown slide back in its place in the grid.
    function restore() {
        if (!box)
            return;
        box.classList.remove('anr-pptx-lightboxed');
        box._anrLightboxClose = null;
        if (placeholder && placeholder.parentNode)
            placeholder.replaceWith(box);
        else
            box.remove();
        box = placeholder = null;
    }
    // The slides that have finished loading (a long deck may still be filling ghosts in).
    const slides = () => [...grid.children].filter((c) => c.classList.contains('anr-pptx-slide'));
    function show(b) {
        restore();
        const list = slides(), i = list.indexOf(b);
        placeholder = document.createComment('pptx-slide');
        b.replaceWith(placeholder);
        b.classList.add('anr-pptx-lightboxed');
        // Let in-slide actions (e.g. analysing an embedded image) dismiss the lightbox
        // so their result isn't hidden behind the overlay.
        b._anrLightboxClose = close;
        bodyEl.replaceChildren(b);
        bodyEl.scrollTop = 0;
        box = b;
        title.textContent = 'Slide ' + (i + 1) + ' / ' + list.length;
        prevBtn.disabled = i <= 0;
        nextBtn.disabled = i >= list.length - 1;
    }
    // Step by `d` slides from the shown one (Infinity / -Infinity: to either end).
    function step(d) {
        if (!box)
            return;
        const cur = box;
        restore();
        const list = slides(), i = list.indexOf(cur);
        show(list[Math.max(0, Math.min(list.length - 1, i + d))] || cur);
    }
    function hide() {
        restore();
        overlay.remove();
        document.body.style.overflow = '';
        document.removeEventListener('keydown', onKey);
    }
    const close = openOverlayBack(hide); // Back button / Esc / outside-click all close
    function onKey(e) {
        if (e.ctrlKey || e.metaKey || e.altKey)
            return;
        const k = e.key;
        if (k === 'Escape')
            close();
        else if (k === 'ArrowLeft' || k === 'PageUp')
            step(-1);
        else if (k === 'ArrowRight' || k === 'PageDown')
            step(1);
        else if (k === 'Home')
            step(-Infinity);
        else if (k === 'End')
            step(Infinity);
        else
            return;
        e.preventDefault();
    }
    closeBtn.addEventListener('click', close);
    prevBtn.addEventListener('click', () => step(-1));
    nextBtn.addEventListener('click', () => step(1));
    // Backdrop click closes - a real click only: selecting slide text by dragging out
    // past the panel ends with its click on the backdrop.
    let downX = 0, downY = 0;
    overlay.addEventListener('pointerdown', (e) => { downX = e.clientX; downY = e.clientY; }, true);
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay && Math.hypot(e.clientX - downX, e.clientY - downY) <= 5)
            close();
    });
    document.addEventListener('keydown', onKey);
    // A sideways swipe on a touch screen turns the slide.
    let sx = 0, sy = 0;
    bodyEl.addEventListener('pointerdown', (e) => { sx = e.clientX; sy = e.clientY; });
    bodyEl.addEventListener('pointerup', (e) => {
        if (e.pointerType !== 'touch')
            return;
        const dx = e.clientX - sx, dy = e.clientY - sy;
        if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5)
            step(dx < 0 ? 1 : -1);
    });
    show(start);
    closeBtn.focus({ preventScroll: true });
}
function parseXml(text) {
    return new DOMParser().parseFromString(text, 'application/xml');
}
function resolveRel(basePath, target) {
    const dir = basePath.slice(0, basePath.lastIndexOf('/') + 1);
    const combined = (dir + target).split('/');
    const out = [];
    for (const p of combined) {
        if (p === '..')
            out.pop();
        else if (p !== '.' && p !== '')
            out.push(p);
    }
    return out.join('/');
}
export async function renderPptx(file, resultsEl) {
    resultsEl.hidden = false;
    resultsEl.innerHTML = '';
    resultsEl.appendChild(el('div', { class: 'anr-info' }, `Reading presentation "${file.name}"…`));
    let zip;
    try {
        zip = await openZip(file);
    }
    catch (e) {
        resultsEl.innerHTML = '';
        resultsEl.appendChild(errorCard('Could not read PPTX: ' + (e && e.message)));
        return;
    }
    resultsEl.innerHTML = '';
    // ---- Presentation: slide size + slide order ----
    let slideW = 960, slideH = 540;
    const slideOrder = [];
    const hiddenSlides = new Set();
    if (zip.has('ppt/presentation.xml')) {
        const pres = parseXml(await zip.text('ppt/presentation.xml'));
        const sz = pres.getElementsByTagName('p:sldSz')[0] || pres.getElementsByTagName('sldSz')[0];
        if (sz) {
            slideW = (parseInt(sz.getAttribute('cx'), 10) || 9144000) / EMU_PER_PX;
            slideH = (parseInt(sz.getAttribute('cy'), 10) || 5143500) / EMU_PER_PX;
        }
        // Order comes from sldIdLst → r:id → rels
        const rels = {};
        if (zip.has('ppt/_rels/presentation.xml.rels')) {
            const rd = parseXml(await zip.text('ppt/_rels/presentation.xml.rels'));
            for (const r of rd.getElementsByTagName('Relationship'))
                rels[r.getAttribute('Id')] = r.getAttribute('Target');
        }
        for (const sid of pres.getElementsByTagName('p:sldId')) {
            const rid = sid.getAttribute('r:id') || sid.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
            if (rels[rid]) {
                const path = resolveRel('ppt/presentation.xml', rels[rid]);
                slideOrder.push(path);
                // p:sld @show='0' on the slide part marks it hidden during a slideshow
                // (the attribute lives on the slide root, not the p:sldId list entry).
                if (zip.has(path)) {
                    try {
                        const sld = parseXml(await zip.text(path));
                        const root = sld.getElementsByTagName('p:sld')[0] || sld.documentElement;
                        if (root && root.getAttribute('show') === '0')
                            hiddenSlides.add(path);
                    }
                    catch (_) { /* unreadable slide part - treat as visible */ }
                }
            }
        }
    }
    if (!slideOrder.length) {
        // Fallback: every slideN.xml in numeric order.
        zip.match(/^ppt\/slides\/slide\d+\.xml$/)
            .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
            .forEach((e) => slideOrder.push(e.name));
    }
    // ---- Metadata ----
    const metaCard = el('div', { class: 'anr-card' });
    metaCard.appendChild(el('h3', {}, 'Presentation'));
    const metaTbl = el('table', { class: 'anr-readout' });
    metaTbl.appendChild(row('File', file.name));
    metaTbl.appendChild(row('Size', fmtBytes(file.size)));
    metaTbl.appendChild(row('Slides', slideOrder.length || '-'));
    metaTbl.appendChild(rowHelp('Slide size', Math.round(slideW) + ' × ' + Math.round(slideH) + ' px', 'The width and height of each slide, in pixels. The shape of the slides - widescreen 16:9 or the older 4:3 - is worked out from these two numbers.'));
    if (zip.has('docProps/core.xml')) {
        const core = parseXml(await zip.text('docProps/core.xml'));
        const get = (t) => { const e = core.getElementsByTagName(t)[0]; return e ? e.textContent : ''; };
        const creator = get('dc:creator');
        if (creator)
            metaTbl.appendChild(row('Author', creator));
        const title = get('dc:title');
        if (title)
            metaTbl.appendChild(row('Title', title));
    }
    if (zip.has('docProps/app.xml')) {
        const app = parseXml(await zip.text('docProps/app.xml'));
        const a = app.getElementsByTagName('Application')[0];
        if (a)
            metaTbl.appendChild(row('Application', a.textContent));
        // HiddenSlides count from extended properties (additive).
        try {
            const hs = app.getElementsByTagName('HiddenSlides')[0];
            if (hs && hs.textContent && hs.textContent !== '0')
                metaTbl.appendChild(row('Hidden slides (declared)', hs.textContent));
        }
        catch (_) { /* ignore */ }
    }
    metaCard.appendChild(metaTbl);
    resultsEl.appendChild(metaCard);
    // ---- Structure card (outline / tables / hyperlinks) - populated after the
    //      slide loop below, inserted here so it appears above the slides. ----
    const structCard = el('div', { class: 'anr-card' });
    resultsEl.appendChild(structCard);
    const outline = []; // { num, title, hidden }
    let totalHyperlinks = 0;
    const tableReports = []; // { num, rows, cols }
    const externalLinks = []; // external hyperlink targets (TargetMode=External) from slide rels
    const hasMacros = zip.has('ppt/vbaProject.bin'); // .pptm carries a VBA project here
    // ---- Slides ----
    const slidesCard = el('div', { class: 'anr-card' });
    slidesCard.appendChild(el('h3', {}, 'Slides'));
    // Slides tile into a responsive grid (2 per row, 3 when the width allows) - see
    // .anr-pptx-grid. Kept in its own wrapper so the card's <h3> stays full-width.
    const slidesGrid = el('div', { class: 'anr-pptx-grid' });
    slidesCard.appendChild(slidesGrid);
    resultsEl.insertBefore(slidesCard, resultsEl.firstChild);
    const aspect = slideH / slideW;
    // Fill the grid with empty slide-shaped tiles first. Each slide's XML is read
    // and parsed one at a time below, so on a long deck the card would otherwise
    // sit empty and then grow a row at a time under everything already on screen;
    // the ghosts give it its full height from the start and are replaced in place.
    const slideGhosts = slideOrder.map(() => {
        const gh = el('div', { class: 'anr-ghost-sheet', style: 'aspect-ratio:' + (slideW / slideH).toFixed(3) + ';' });
        slidesGrid.appendChild(gh);
        return gh;
    });
    for (let i = 0; i < slideOrder.length; i++) {
        const slidePath = slideOrder[i];
        const xml = await zip.text(slidePath).catch(() => null);
        const slideBox = el('div', { class: 'anr-pptx-slide', style: 'aspect-ratio:' + (slideW / slideH).toFixed(3) + ';' });
        const num = el('div', { class: 'anr-pptx-num' }, String(i + 1));
        slideBox.appendChild(num);
        // Click a grid thumbnail to open it large in the lightbox; once it IS the
        // lightboxed slide, clicks fall through to its contents (image analyse, notes).
        slideBox.addEventListener('click', () => {
            if (!slideBox.classList.contains('anr-pptx-lightboxed'))
                openSlideLightbox(slideBox);
        });
        slideBox.tabIndex = 0;
        slideBox.setAttribute('role', 'button');
        slideBox.setAttribute('aria-label', 'Open slide ' + (i + 1));
        slideBox.addEventListener('keydown', (e) => {
            if ((e.key === 'Enter' || e.key === ' ') && e.target === slideBox && !slideBox.classList.contains('anr-pptx-lightboxed')) {
                e.preventDefault();
                openSlideLightbox(slideBox);
            }
        });
        if (xml) {
            const doc = parseXml(xml);
            // Shape text, separating title placeholders from body text.
            let slideTitle = '';
            let firstText = '';
            for (const sp of doc.getElementsByTagName('p:sp')) {
                const ph = sp.getElementsByTagName('p:ph')[0];
                const phType = ph ? (ph.getAttribute('type') || '') : '';
                const isTitle = /title/i.test(phType);
                const paras = [];
                for (const p of sp.getElementsByTagName('a:p')) {
                    let line = '';
                    for (const t of p.getElementsByTagName('a:t'))
                        line += t.textContent;
                    if (line.trim())
                        paras.push(line);
                }
                if (!paras.length)
                    continue;
                if (isTitle && !slideTitle)
                    slideTitle = paras.join(' ');
                if (!firstText)
                    firstText = paras[0];
                const block = el('div', { class: isTitle ? 'anr-pptx-title' : 'anr-pptx-body' });
                for (const line of paras)
                    block.appendChild(el('p', {}, line));
                slideBox.appendChild(block);
            }
            // Outline entry (title, else first text on slide), plus hidden flag.
            try {
                outline.push({ num: i + 1, title: slideTitle || firstText || '(no text)', hidden: hiddenSlides.has(slidePath) });
            }
            catch (_) { /* ignore */ }
            // On-slide tables (a:tbl): report row/col counts.
            try {
                for (const tbl of doc.getElementsByTagName('a:tbl')) {
                    const rows = tbl.getElementsByTagName('a:tr');
                    let cols = 0;
                    const grid = tbl.getElementsByTagName('a:gridCol');
                    if (grid.length)
                        cols = grid.length;
                    else if (rows.length)
                        cols = rows[0].getElementsByTagName('a:tc').length;
                    tableReports.push({ num: i + 1, rows: rows.length, cols });
                }
            }
            catch (_) { /* ignore */ }
            // Hyperlinks (a:hlinkClick with a relationship id).
            try {
                for (const hl of doc.getElementsByTagName('a:hlinkClick')) {
                    const rid = hl.getAttribute('r:id') || hl.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
                    if (rid)
                        totalHyperlinks++;
                }
            }
            catch (_) { /* ignore */ }
            // Mark hidden slides visually.
            if (hiddenSlides.has(slidePath)) {
                slideBox.appendChild(el('div', { class: 'anr-pptx-num', style: 'left:auto;right:6px;background:var(--accent);' }, 'Hidden'));
            }
            // Embedded images via slide rels.
            const relsPath = slidePath.replace(/slides\/(slide\d+)\.xml$/, 'slides/_rels/$1.xml.rels');
            if (zip.has(relsPath)) {
                const rels = parseXml(await zip.text(relsPath));
                const relMap = {};
                for (const r of rels.getElementsByTagName('Relationship')) {
                    relMap[r.getAttribute('Id')] = r.getAttribute('Target');
                    // External hyperlink rels (TargetMode='External', or a bare http target)
                    // point off-document - the same signal docx/xlsx flag.
                    const type = r.getAttribute('Type') || '';
                    const target = r.getAttribute('Target') || '';
                    const isExt = (r.getAttribute('TargetMode') || '') === 'External';
                    // Only collect http/https/mailto targets. A relationship can carry
                    // TargetMode="External" with a javascript:/data: scheme, which would
                    // become a live href in the "View links" list below.
                    if (/hyperlink/i.test(type) && (isExt || /^https?:/i.test(target)) && /^(https?:|mailto:)/i.test(target))
                        externalLinks.push(target);
                }
                for (const blip of doc.getElementsByTagName('a:blip')) {
                    const embed = blip.getAttribute('r:embed') || blip.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'embed');
                    if (embed && relMap[embed]) {
                        const imgPath = resolveRel(slidePath, relMap[embed]);
                        const bytes = await zip.bytes(imgPath).catch(() => null);
                        if (bytes) {
                            const ext = (imgPath.match(/\.(\w+)$/) || [, 'png'])[1];
                            const mime = 'image/' + (ext === 'jpg' ? 'jpeg' : ext);
                            const blob = new Blob([bytes], { type: mime });
                            const img = blobImg(blob, { class: 'anr-pptx-img', title: 'Open the slide, then click to analyse as a photo', style: 'cursor: pointer;' });
                            img.addEventListener('click', (e) => {
                                // In a thumbnail, let the click bubble up to open the lightbox;
                                // only analyse the image once the slide is open in the lightbox.
                                if (!slideBox.classList.contains('anr-pptx-lightboxed'))
                                    return;
                                e.stopPropagation();
                                if (slideBox._anrLightboxClose)
                                    slideBox._anrLightboxClose(); // close the lightbox first
                                if (window._anrHandleFile)
                                    window._anrHandleFile(new File([bytes], 'slide-image.' + ext, { type: mime }), { nested: true });
                            });
                            slideBox.appendChild(img);
                        }
                    }
                }
            }
        }
        // Speaker notes
        const notesPath = slidePath.replace(/slides\/(slide\d+)\.xml$/, 'notesSlides/notesSlide' + (i + 1) + '.xml');
        if (zip.has(notesPath)) {
            const notes = parseXml(await zip.text(notesPath));
            let noteText = '';
            for (const t of notes.getElementsByTagName('a:t'))
                noteText += t.textContent + ' ';
            noteText = noteText.trim();
            // Drop the slide-number-only auto note.
            if (noteText && !/^\d+$/.test(noteText)) {
                const det = el('details', { class: 'anr-pptx-notes' });
                det.appendChild(el('summary', {}, 'Speaker notes'));
                det.appendChild(el('p', {}, noteText));
                slideBox.appendChild(det);
            }
        }
        slideGhosts[i].replaceWith(slideBox);
    }
    if (!slideOrder.length)
        slidesCard.appendChild(el('p', { class: 'anr-hint' }, 'No slides found.'));
    // ---- Populate structure card (additive) ----
    try {
        const hiddenCount = outline.filter((o) => o.hidden).length;
        const hasContent = outline.length || tableReports.length || totalHyperlinks || hiddenCount || hasMacros || externalLinks.length;
        if (hasContent) {
            structCard.appendChild(el('h3', {}, 'Outline & structure'));
            const t = el('table', { class: 'anr-readout' });
            if (hasMacros)
                t.appendChild(row('Macros', '⚠ Contains macros (ppt/vbaProject.bin)'));
            if (hiddenCount)
                t.appendChild(row('Hidden slides', hiddenCount));
            if (tableReports.length) {
                t.appendChild(row('Tables', tableReports.length + ' (' + tableReports.map((r) => 'slide ' + r.num + ': ' + r.rows + '×' + r.cols).join(', ') + ')'));
            }
            if (totalHyperlinks)
                t.appendChild(row('Hyperlinks', totalHyperlinks));
            if (externalLinks.length)
                t.appendChild(row('External links', externalLinks.length));
            structCard.appendChild(t);
            if (externalLinks.length) {
                const det = el('details', { style: 'margin-top:8px;' });
                det.appendChild(el('summary', {}, 'View links (' + externalLinks.length + ')'));
                for (const u of externalLinks.slice(0, 100)) {
                    det.appendChild(el('a', { href: u, target: '_blank', rel: 'noopener noreferrer', style: 'display:block;word-break:break-all;color:var(--accent);' }, u));
                }
                structCard.appendChild(det);
            }
            if (outline.length) {
                const det = el('details', { style: 'margin-top:8px;' });
                det.appendChild(el('summary', {}, 'Slide outline (' + outline.length + ')'));
                const ol = el('ol', { style: 'margin:6px 0;padding-left:24px;' });
                for (const o of outline) {
                    const li = el('li', { style: 'margin:2px 0;' });
                    li.appendChild(document.createTextNode(o.title.length > 120 ? o.title.slice(0, 120) + '…' : o.title));
                    if (o.hidden)
                        li.appendChild(el('span', { class: 'anr-hint', style: 'margin-left:6px;' }, '(hidden)'));
                    ol.appendChild(li);
                }
                det.appendChild(ol);
                structCard.appendChild(det);
            }
        }
        else {
            structCard.remove();
        }
    }
    catch (_) {
        try {
            structCard.remove();
        }
        catch (__) { /* ignore */ }
    }
    resultsEl.appendChild(integrityCard(file));
}
//# sourceMappingURL=pptx.js.map