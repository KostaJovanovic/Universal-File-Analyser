/* Analyser - Comic book archive viewer (CBZ / CBR / CBT / CB7).

   Mirrors the PDF viewer's UX: a metadata card, a page-thumbnail grid, and a
   click-to-open lightbox reader with prev/next (and arrow-key) navigation. Pages
   are image files inside the archive; they're extracted on demand so a 200-page
   comic doesn't build hundreds of object URLs up front. CBZ is a ZIP, CBT a TAR,
   and CBR/CB7 go through the lazy libarchive (unrar/7z) WASM loader. */
import { el, row, rowHelp, fileExt, fmtBytes, errorCard, integrityCard, isLowMemoryDevice } from '../core/util.js';
import { openZip } from './zip.js';
import { openTar } from '../lib/stream-archive.js';
import { DECOMP_ENTRY_MAX, MOBILE_WALL } from '../core/limits.js';
const IMG_RE = /\.(jpe?g|png|gif|webp|avif|bmp|jxl)$/i;
const NATIVE_RE = /\.(jpe?g|png|gif|webp|avif|bmp)$/i; // formats <img> can display directly
const natCmp = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
// .cbt is a TAR: walked header by header with slices of the file (openTar in
// lib/stream-archive.ts), so a large one is never read whole. Returns image page
// entries + ComicInfo.xml text.
async function tarPages(file) {
    const tar = await openTar(file);
    const entries = tar ? tar.entries : [];
    const pages = entries.filter((e) => e.size > 0 && IMG_RE.test(e.name)).map((e) => ({ name: e.name, getBytes: () => e.getBytes() }));
    let comicInfo = null;
    const ci = entries.find((e) => /comicinfo\.xml$/i.test(e.name));
    if (ci && ci.size <= DECOMP_ENTRY_MAX) {
        try {
            comicInfo = new TextDecoder('utf-8').decode(await ci.getBytes());
        }
        catch (_) { }
    }
    return { pages, comicInfo };
}
// Returns { pages: [{name, getBytes}], comicInfo } for the archive.
async function extractPages(file, ext) {
    if (ext === 'cbz') {
        const zip = await openZip(file, Math.min(file.size, 800 * 1024 * 1024));
        const names = zip.names();
        const imgs = names.filter((n) => IMG_RE.test(n) && !/^__MACOSX\//.test(n)).sort(natCmp);
        const ciName = names.find((n) => /comicinfo\.xml$/i.test(n));
        const comicInfo = ciName ? await zip.text(ciName).catch(() => null) : null;
        return { pages: imgs.map((n) => ({ name: n, getBytes: () => zip.bytes(n) })), comicInfo };
    }
    if (ext === 'cbt') {
        const r = await tarPages(file);
        r.pages.sort((a, b) => natCmp(a.name, b.name));
        return r;
    }
    // cbr / cb7 -> libarchive (lazy WASM). ComicInfo.xml and the page thumbnails
    // are read without a click, so each is held to DECOMP_ENTRY_MAX.
    const { extractArchive } = await import('../lib/libarchive-loader.js');
    const arc = await extractArchive(file);
    const imgs = (arc.entries || []).filter((e) => IMG_RE.test(e.name)).sort((a, b) => natCmp(a.name, b.name));
    let comicInfo = null;
    const ci = (arc.entries || []).find((e) => /comicinfo\.xml$/i.test(e.name));
    if (ci) {
        try {
            comicInfo = new TextDecoder('utf-8').decode(await ci.getBytes(DECOMP_ENTRY_MAX));
        }
        catch (_) { }
    }
    return { pages: imgs.map((e) => ({ name: e.name, getBytes: () => e.getBytes(DECOMP_ENTRY_MAX) })), comicInfo };
}
// Pull common fields out of a ComicInfo.xml string.
function parseComicInfo(xml) {
    const out = {};
    if (!xml)
        return out;
    const root = new DOMParser().parseFromString(xml.trim(), 'application/xml').documentElement;
    const grab = (tag) => {
        const n = [...root.children].find((c) => c.localName.toLowerCase() === tag.toLowerCase());
        return n ? n.textContent.trim() : null;
    };
    for (const [tag, label] of [
        ['Series', 'Series'], ['Title', 'Title'], ['Number', 'Issue'], ['Count', 'Issue count'],
        ['Volume', 'Volume'], ['Writer', 'Writer'], ['Penciller', 'Penciller'], ['Inker', 'Inker'],
        ['Colorist', 'Colorist'], ['Publisher', 'Publisher'], ['Year', 'Year'], ['Month', 'Month'],
        ['Genre', 'Genre'], ['LanguageISO', 'Language'], ['AgeRating', 'Age rating'], ['Summary', 'Summary'],
    ]) {
        const v = grab(tag);
        if (v)
            out[label] = v.replace(/\s+/g, ' ');
    }
    return out;
}
// Page object URLs, per results element. They persist in a per-render cache for
// the reader's lifetime, so a comic's set is freed when a new one renders into
// the same element or its element has left the page. Per element, not module-
// wide: /compare shows two comics at once, and B must not revoke A's pages.
const _comicRenders = [];
function revokeComicPageUrls(resultsEl) {
    for (let i = _comicRenders.length - 1; i >= 0; i--) {
        const r = _comicRenders[i];
        if (r.el !== resultsEl && r.el.isConnected)
            continue;
        _comicRenders.splice(i, 1);
        for (const u of r.urls) {
            try {
                URL.revokeObjectURL(u);
            }
            catch (_) { }
        }
    }
}
// The reader is the shared photo viewer; each openReader() takes a number so a
// slow page that finishes decoding after a later one can't replace it.
let comicShowSeq = 0;
export async function renderComic(file, resultsEl, extOverride) {
    resultsEl.hidden = false;
    resultsEl.innerHTML = '';
    revokeComicPageUrls(resultsEl); // free earlier comics' page object URLs
    const pageUrls = new Set();
    _comicRenders.push({ el: resultsEl, urls: pageUrls });
    resultsEl.appendChild(el('div', { class: 'anr-info' }, `Opening "${file.name}"…`));
    const ext = extOverride || fileExt(file.name);
    // A .cbr / .cb7 is read whole into the libarchive WASM heap, and these run to
    // hundreds of MB - a reliable tab-crash on a phone. Bail with a clear notice on
    // memory-constrained devices rather than taking the tab down. (.cbz and .cbt
    // are read a page at a time, so any size opens.)
    if (isLowMemoryDevice() && (ext === 'cbr' || ext === 'cb7') && file.size > MOBILE_WALL) {
        resultsEl.innerHTML = '';
        resultsEl.appendChild(errorCard(`This comic is ${fmtBytes(file.size)}, too large to open on a mobile device without running out of memory. Try it on a desktop browser.`));
        resultsEl.appendChild(integrityCard(file));
        return;
    }
    let data;
    try {
        data = await extractPages(file, ext);
    }
    catch (e) {
        resultsEl.innerHTML = '';
        resultsEl.appendChild(errorCard('Could not open comic archive: ' + (e && e.message ? e.message : e)));
        resultsEl.appendChild(integrityCard(file));
        return;
    }
    const pages = data.pages || [];
    resultsEl.innerHTML = '';
    if (!pages.length) {
        resultsEl.appendChild(errorCard('No image pages were found inside this comic archive.'));
        resultsEl.appendChild(integrityCard(file));
        return;
    }
    const ci = parseComicInfo(data.comicInfo);
    // Per-page object-URL cache (created on demand; kept for the session).
    const urlCache = new Map();
    async function pageUrl(i) {
        if (urlCache.has(i))
            return urlCache.get(i);
        const bytes = await pages[i].getBytes();
        // null: the page could not be read (or inflated past the decompression cap).
        if (!bytes)
            throw new Error('page unreadable');
        const url = URL.createObjectURL(new Blob([bytes]));
        urlCache.set(i, url);
        pageUrls.add(url);
        return url;
    }
    // --- Metadata card ---
    const APP = { cbz: 'Comic Book ZIP', cbr: 'Comic Book RAR', cbt: 'Comic Book TAR', cb7: 'Comic Book 7-Zip' };
    const metaCard = el('div', { class: 'anr-card' });
    metaCard.appendChild(el('h3', {}, ci.Series ? (ci.Series + (ci.Issue ? ' #' + ci.Issue : '')) : 'Comic book'));
    const tbl = el('table', { class: 'anr-readout' });
    tbl.appendChild(row('Application', APP[ext] || 'Comic Book Archive'));
    tbl.appendChild(row('File', file.name));
    tbl.appendChild(row('Size', fmtBytes(file.size)));
    tbl.appendChild(rowHelp('Pages', String(pages.length), 'How many page images are stored inside the comic file - a comic is really a zip holding one picture per page.'));
    // Format breakdown of the pages.
    const fmtCount = {};
    for (const p of pages) {
        const e = (p.name.split('.').pop() || '').toLowerCase();
        fmtCount[e] = (fmtCount[e] || 0) + 1;
    }
    tbl.appendChild(row('Page formats', Object.entries(fmtCount).map(([k, v]) => k.toUpperCase() + ' ×' + v).join(', ')));
    for (const [k, v] of Object.entries(ci))
        tbl.appendChild(row(k, v));
    metaCard.appendChild(tbl);
    resultsEl.appendChild(metaCard);
    // --- Reader: the shared photo viewer, stepping through the pages ---
    // Side arrows, swipe, ← / → / PageUp / PageDown / Home / End, a page counter,
    // pinch and wheel zoom all come with it. The next page is unpacked and decoded
    // while this one is read, so turning a page is instant.
    const title = ci.Series ? ci.Series + (ci.Issue ? ' #' + ci.Issue : '') : file.name;
    const last = pages.length - 1;
    async function openReader(i) {
        const seq = ++comicShowSeq;
        const { openLightbox } = await import('./photo.js');
        if (seq !== comicShowSeq)
            return;
        const nav = {
            pos: [i, pages.length],
            onPrev: i > 0 ? () => openReader(i - 1) : null,
            onNext: i < last ? () => openReader(i + 1) : null,
            onFirst: () => openReader(0),
            onLast: () => openReader(last),
        };
        const open = (src) => openLightbox(src, 'Page ' + (i + 1), title, null, false, false, nav);
        const waiting = !urlCache.has(i);
        if (waiting)
            open(''); // "Loading…" while a slow page unpacks
        let url = 'data:,'; // an unreadable page: the viewer says it could not be displayed
        try {
            url = await pageUrl(i);
        }
        catch (_) { /* keep data:, */ }
        if (seq !== comicShowSeq)
            return;
        // Closed while it said "Loading…": opening again would bring it back up.
        if (waiting && document.querySelector('.lightbox:not(.anr-doc-lightbox)').hidden)
            return;
        open(url);
        if (i < last)
            pageUrl(i + 1).then((u) => { new Image().src = u; }, () => { });
    }
    // --- Page previews (thumbnail grid) ---
    const thumbCard = el('div', { class: 'anr-card' });
    const headRow = el('div', { style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;' });
    headRow.appendChild(el('h3', {}, 'Page previews'));
    const readBtn = el('button', { type: 'button', class: 'anr-btn', style: 'font-size:11px;padding:3px 10px;' }, 'Read (' + pages.length + ' pages)');
    readBtn.addEventListener('click', () => openReader(0));
    headRow.appendChild(readBtn);
    thumbCard.appendChild(headRow);
    const thumbContainer = el('div', { style: 'display:flex;flex-wrap:wrap;gap:12px;justify-content:flex-start;margin-top:12px;' });
    thumbCard.appendChild(thumbContainer);
    resultsEl.insertBefore(thumbCard, resultsEl.firstChild);
    const THUMB_LIMIT = 12;
    const shown = Math.min(THUMB_LIMIT, pages.length);
    for (let i = 0; i < shown; i++) {
        const native = NATIVE_RE.test(pages[i].name);
        const cap = el('div', { style: 'font-family:var(--font-mono);font-size:10px;color:var(--muted);text-align:center;margin-top:4px;' }, 'Page ' + (i + 1));
        const thumb = el('div', { style: 'width:120px;cursor:pointer;', title: 'Page ' + (i + 1) + ' - click to read', tabindex: '0', role: 'button' });
        thumb.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openReader(i);
        } });
        // The box is a ghost sheet until its page decodes, so the grid shows page-shaped
        // placeholders from the start rather than a row of blank squares.
        const box = el('div', { class: 'anr-ghost-sheet', style: 'width:120px;height:170px;' });
        const img = el('img', { loading: 'lazy', alt: '', style: 'width:100%;height:100%;object-fit:cover;display:block;' });
        box.appendChild(img);
        thumb.appendChild(box);
        thumb.appendChild(cap);
        thumb.addEventListener('click', () => openReader(i));
        thumbContainer.appendChild(thumb);
        // Decode the page (<img> can't show jxl in most browsers - those pages still
        // have a slot here, just without a thumbnail image). Anything that will never
        // produce a picture stops sweeping immediately.
        const settle = () => box.classList.add('is-loaded');
        if (native) {
            img.addEventListener('load', settle, { once: true });
            img.addEventListener('error', settle, { once: true });
            pageUrl(i).then((u) => { img.src = u; }).catch(settle);
        }
        else
            settle();
    }
    if (pages.length > shown) {
        thumbCard.appendChild(el('p', { class: 'anr-hint', style: 'margin-top:12px;' }, '+ ' + (pages.length - shown) + ' more pages - open the reader to view them all.'));
    }
    resultsEl.appendChild(integrityCard(file));
}
//# sourceMappingURL=comic.js.map