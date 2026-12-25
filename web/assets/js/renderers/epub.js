/* Analyser - EPUB reader
   Reads .epub (zipped XHTML eBook): metadata, cover, and chapter-by-chapter
   reading with navigation. */
import { el, row, rowHelp, fmtBytes, integrityCard, errorCard } from '../core/util.js';
import { sanitizeDoc, ID_PREFIX } from '../core/sanitize.js';
import { openZip, resolveRel } from './zip.js';
function parseXml(text) {
    return new DOMParser().parseFromString(text, 'application/xml');
}
// The two standard font-obfuscation algorithms (IDPF and Adobe).
const FONT_OBFUSCATION = new Set(['http://www.idpf.org/2008/embedding', 'http://ns.adobe.com/pdf/enc#RC']);
// Strip scripts/handlers from a chapter's body so it can be shown inline. The
// rules live in core/sanitize.js, shared with the email, MHTML and SVG viewers -
// which also means a chapter can no longer pull a remote image (an EPUB's own
// images are zip-relative, so they never resolved over the network anyway; an
// absolute http:// one would have been a silent call home).
function sanitizeBody(doc) {
    return sanitizeDoc(doc, { className: 'anr-epub-content' });
}
export async function renderEpub(file, resultsEl) {
    resultsEl.hidden = false;
    resultsEl.innerHTML = '';
    resultsEl.appendChild(el('div', { class: 'anr-info' }, `Reading e-book "${file.name}"…`));
    let zip;
    try {
        zip = await openZip(file);
    }
    catch (e) {
        resultsEl.innerHTML = '';
        resultsEl.appendChild(errorCard('Could not read EPUB: ' + (e && e.message)));
        return;
    }
    resultsEl.innerHTML = '';
    // ---- Locate the OPF package document ----
    let opfPath = null;
    if (zip.has('META-INF/container.xml')) {
        const container = parseXml(await zip.text('META-INF/container.xml'));
        const rootfile = container.getElementsByTagName('rootfile')[0];
        if (rootfile)
            opfPath = rootfile.getAttribute('full-path');
    }
    if (!opfPath) {
        const opf = zip.match(/\.opf$/)[0];
        if (opf)
            opfPath = opf.name;
    }
    if (!opfPath || !zip.has(opfPath)) {
        resultsEl.appendChild(errorCard('Could not find the EPUB package document.'));
        return;
    }
    // Hrefs are URLs, so "chapter%201.xhtml" names "chapter 1.xhtml" in the zip. A
    // book whose zip really holds the encoded name keeps it.
    const resolvePath = (basePath, href) => {
        const raw = resolveRel(basePath, href);
        if (zip.has(raw))
            return raw;
        try {
            return resolveRel(basePath, decodeURIComponent(href));
        }
        catch (_) {
            return raw;
        }
    };
    const opf = parseXml(await zip.text(opfPath));
    // ---- Metadata ----
    const metaGet = (tag) => { const e = opf.getElementsByTagName(tag)[0]; return e ? e.textContent : ''; };
    const metaCard = el('div', { class: 'anr-card' });
    metaCard.appendChild(el('h3', {}, 'e-book'));
    const metaTbl = el('table', { class: 'anr-readout' });
    const title = metaGet('dc:title');
    metaTbl.appendChild(row('Title', title || file.name));
    const creator = metaGet('dc:creator');
    if (creator)
        metaTbl.appendChild(row('Author', creator));
    const publisher = metaGet('dc:publisher');
    if (publisher)
        metaTbl.appendChild(row('Publisher', publisher));
    const language = metaGet('dc:language');
    if (language)
        metaTbl.appendChild(row('Language', language));
    const date = metaGet('dc:date');
    if (date)
        metaTbl.appendChild(row('Date', date));
    const pkg = opf.getElementsByTagName('package')[0];
    if (pkg && pkg.getAttribute('version'))
        metaTbl.appendChild(rowHelp('EPUB version', pkg.getAttribute('version'), 'Which version of the EPUB e-book standard this book was built to (for example 2.0 or the newer 3.0). Later versions allow richer layout and interactive features.'));
    // Producing software: <meta name="generator">, or the book-producer
    // contributor (opf:role="bkp") that tools like calibre and Sigil stamp.
    try {
        let producer = '';
        for (const m of opf.getElementsByTagName('meta')) {
            if ((m.getAttribute('name') || '').toLowerCase() === 'generator') {
                producer = m.getAttribute('content') || '';
                break;
            }
        }
        if (!producer) {
            for (const c of opf.getElementsByTagName('dc:contributor')) {
                if ((c.getAttribute('opf:role') || c.getAttribute('role') || '') === 'bkp') {
                    producer = c.textContent || '';
                    break;
                }
            }
        }
        producer = producer.trim();
        if (producer)
            metaTbl.appendChild(rowHelp('Generated with', producer.length > 120 ? producer.slice(0, 120) + '…' : producer, 'The program that created this e-book file. Tools that build or convert EPUBs - such as calibre, Sigil or InDesign - often leave their name here.'));
    }
    catch (_) { /* ignore */ }
    // --- Extra metadata (additive): description, series, reading direction ---
    try {
        const description = metaGet('dc:description');
        if (description) {
            const clean = description.replace(/<[^>]+>/g, '').trim();
            if (clean)
                metaTbl.appendChild(row('Description', clean.length > 400 ? clean.slice(0, 400) + '…' : clean));
        }
    }
    catch (_) { /* ignore */ }
    try {
        // Calibre series info is stored as <meta name="calibre:series"> /
        // calibre:series_index (EPUB2) or refines (EPUB3); cover the common case.
        let series = '', seriesIdx = '';
        for (const m of opf.getElementsByTagName('meta')) {
            const nm = m.getAttribute('name') || '';
            if (nm === 'calibre:series')
                series = m.getAttribute('content') || '';
            else if (nm === 'calibre:series_index')
                seriesIdx = m.getAttribute('content') || '';
        }
        if (series)
            metaTbl.appendChild(row('Series', series + (seriesIdx ? ' #' + seriesIdx : '')));
    }
    catch (_) { /* ignore */ }
    try {
        const spineTag = opf.getElementsByTagName('spine')[0];
        const dir = spineTag ? (spineTag.getAttribute('page-progression-direction') || '') : '';
        if (dir)
            metaTbl.appendChild(row('Reading direction', dir === 'rtl' ? 'Right to left' : (dir === 'ltr' ? 'Left to right' : dir)));
    }
    catch (_) { /* ignore */ }
    // --- DRM / encryption detection (additive) ---
    try {
        // encryption.xml also lists fonts that were only obfuscated, which publishing
        // tools do in books with no copy protection at all.
        const hasEnc = zip.has('META-INF/encryption.xml');
        const algorithms = hasEnc
            ? [...parseXml(await zip.text('META-INF/encryption.xml')).getElementsByTagNameNS('*', 'EncryptionMethod')].map((m) => m.getAttribute('Algorithm') || '') : [];
        const fontsOnly = algorithms.length > 0 && algorithms.every((a) => FONT_OBFUSCATION.has(a));
        if (fontsOnly && !zip.has('META-INF/rights.xml')) {
            metaTbl.appendChild(rowHelp('Obfuscated fonts', String(algorithms.length), 'The book’s fonts are lightly scrambled so they cannot simply be copied out of the file. This is not copy protection: the book itself is not locked.'));
        }
        else if (hasEnc || zip.has('META-INF/rights.xml')) {
            metaTbl.appendChild(rowHelp('DRM', '⚠ Encryption present (META-INF/' + (hasEnc && !fontsOnly ? 'encryption.xml' : 'rights.xml') + ')', 'DRM (digital rights management) is copy protection. This book carries encrypted content, so it is locked to the shop or app you bought it from, and other readers may refuse to open it or show only a free sample.'));
        }
    }
    catch (_) { /* ignore */ }
    metaTbl.appendChild(row('File', file.name));
    metaTbl.appendChild(row('Size', fmtBytes(file.size)));
    metaCard.appendChild(metaTbl);
    resultsEl.appendChild(metaCard);
    // ---- Manifest (id -> { href, type, props }) ----
    const manifest = {};
    for (const item of opf.getElementsByTagName('item')) {
        manifest[item.getAttribute('id')] = {
            href: item.getAttribute('href'),
            type: item.getAttribute('media-type'),
            props: item.getAttribute('properties') || ''
        };
    }
    // ---- Cover image ----
    let coverId = null;
    for (const m of opf.getElementsByTagName('meta')) {
        if (m.getAttribute('name') === 'cover')
            coverId = m.getAttribute('content');
    }
    for (const id in manifest)
        if (manifest[id].props.includes('cover-image'))
            coverId = id;
    if (coverId && manifest[coverId]) {
        const coverPath = resolvePath(opfPath, manifest[coverId].href);
        const bytes = await zip.bytes(coverPath).catch(() => null);
        if (bytes) {
            const mime = manifest[coverId].type || 'image/jpeg';
            const ext = (mime.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
            // A slim pointer here. On a page with a Photo area the cover is offered there
            // as a prompt box at the foot of the analysis; the compare view has none, so
            // it is analysed inline below.
            const hasPhotoArea = !!document.getElementById('photoResults');
            const labelCard = el('div', { class: 'anr-card' });
            labelCard.appendChild(el('h3', {}, 'Cover'));
            labelCard.appendChild(el('p', { class: 'anr-hint', style: 'margin:0;' }, hasPhotoArea ? 'The Cover box at the end of the analysis opens it in the photo tools.' : 'Analysed below.'));
            resultsEl.appendChild(labelCard);
            const note = 'Cover image from ' + (file.name || 'this e-book') + '.';
            const coverFile = new File([bytes], 'cover.' + ext, { type: mime });
            import('./photo.js')
                .then(({ renderPhoto, mountPhotoPrompt }) => {
                if (mountPhotoPrompt('Cover', 'This e-book carries a cover picture. Analyse it with the photo tools - colours, dimensions, EXIF and the rest.', 'Analyse cover', (host) => renderPhoto(coverFile, host, { sourceNote: note })))
                    return;
                // No Photo section on this page (the compare view): render into a local
                // slot tagged anr-cmp-sub-photo, which the compare merge files under the
                // Photo section - otherwise the cover analysis vanishes with the section.
                const slot = el('div', { class: 'anr-results anr-cmp-subslot anr-cmp-sub-photo' });
                resultsEl.appendChild(slot);
                renderPhoto(coverFile, slot, { inline: true, sourceNote: note });
            })
                .catch(() => { });
        }
    }
    // ---- Spine (reading order) ----
    const spine = [];
    for (const ref of opf.getElementsByTagName('itemref')) {
        const id = ref.getAttribute('idref');
        if (manifest[id])
            spine.push(resolvePath(opfPath, manifest[id].href));
    }
    // ---- Real table of contents (additive) ----
    // Map a resolved spine path (without #fragment) -> chapter label, plus an
    // ordered toc list for display. Tries EPUB3 nav.xhtml then EPUB2 toc.ncx.
    const tocByPath = {}; // path -> label (first match wins)
    const tocList = []; // { label, path } in document order
    try {
        // EPUB3: manifest item with properties="nav".
        let navHref = null;
        for (const id in manifest)
            if (/\bnav\b/.test(manifest[id].props))
                navHref = manifest[id].href;
        if (navHref) {
            const navPath = resolvePath(opfPath, navHref);
            const navXml = await zip.text(navPath).catch(() => null);
            if (navXml) {
                const nd = new DOMParser().parseFromString(navXml, 'application/xhtml+xml');
                const ndoc = nd.querySelector('parsererror') ? new DOMParser().parseFromString(navXml, 'text/html') : nd;
                // Find the <nav epub:type="toc"> (fall back to first <nav>).
                let navEl = null;
                for (const n of ndoc.getElementsByTagName('nav')) {
                    const t = n.getAttribute('epub:type') || n.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || n.getAttribute('type') || '';
                    if (/toc/i.test(t)) {
                        navEl = n;
                        break;
                    }
                }
                if (!navEl)
                    navEl = ndoc.getElementsByTagName('nav')[0] || null;
                if (navEl) {
                    for (const a of navEl.getElementsByTagName('a')) {
                        const label = (a.textContent || '').trim();
                        const href = a.getAttribute('href') || '';
                        if (!label || !href)
                            continue;
                        const p = resolvePath(navPath, href.split('#')[0]);
                        tocList.push({ label, path: p });
                        if (!(p in tocByPath))
                            tocByPath[p] = label;
                    }
                }
            }
        }
        // EPUB2 fallback: toc.ncx (referenced by spine @toc, or any *.ncx).
        if (!tocList.length) {
            let ncxPath = null;
            const spineEl = opf.getElementsByTagName('spine')[0];
            const tocId = spineEl ? spineEl.getAttribute('toc') : null;
            if (tocId && manifest[tocId])
                ncxPath = resolvePath(opfPath, manifest[tocId].href);
            if (!ncxPath) {
                const m = zip.match(/\.ncx$/)[0];
                if (m)
                    ncxPath = m.name;
            }
            if (ncxPath) {
                const ncxXml = await zip.text(ncxPath).catch(() => null);
                if (ncxXml) {
                    const ncx = parseXml(ncxXml);
                    for (const np of ncx.getElementsByTagName('navPoint')) {
                        const labelEl = np.getElementsByTagName('navLabel')[0];
                        const textEl = labelEl ? labelEl.getElementsByTagName('text')[0] : null;
                        const label = textEl ? (textEl.textContent || '').trim() : '';
                        const contentEl = np.getElementsByTagName('content')[0];
                        const src = contentEl ? (contentEl.getAttribute('src') || '') : '';
                        if (!label || !src)
                            continue;
                        const p = resolvePath(ncxPath, src.split('#')[0]);
                        tocList.push({ label, path: p });
                        if (!(p in tocByPath))
                            tocByPath[p] = label;
                    }
                }
            }
        }
    }
    catch (_) { /* ignore - chapter labels fall back to "Chapter N" */ }
    // ---- Book-wide word count + reading time (additive) ----
    // Sum visible text across spine documents, capping total bytes read so a
    // huge book doesn't stall the page.
    let totalWords = 0;
    let wordCountCapped = false;
    try {
        const BYTE_CAP = 6 * 1024 * 1024; // stop summing after ~6 MB of XHTML
        let bytesRead = 0;
        for (const p of spine) {
            if (bytesRead >= BYTE_CAP) {
                wordCountCapped = true;
                break;
            }
            const xhtml = await zip.text(p).catch(() => null);
            if (!xhtml)
                continue;
            bytesRead += xhtml.length;
            const text = xhtml.replace(/<style[\s\S]*?<\/style>/gi, ' ')
                .replace(/<script[\s\S]*?<\/script>/gi, ' ')
                .replace(/<[^>]+>/g, ' ')
                .replace(/&[a-z#0-9]+;/gi, ' ');
            const words = text.trim().split(/\s+/).filter(Boolean).length;
            totalWords += words;
        }
    }
    catch (_) { /* ignore */ }
    // ---- Contents & stats card (additive) ----
    try {
        if (tocList.length || totalWords) {
            const c = el('div', { class: 'anr-card' });
            c.appendChild(el('h3', {}, 'Contents & stats'));
            const t = el('table', { class: 'anr-readout' });
            if (totalWords) {
                t.appendChild(row('Word count', totalWords.toLocaleString() + (wordCountCapped ? '+ (sampled)' : '')));
                const mins = Math.max(1, Math.round(totalWords / 220)); // ~220 wpm
                const rt = mins >= 60 ? Math.floor(mins / 60) + ' h ' + (mins % 60) + ' min' : mins + ' min';
                t.appendChild(rowHelp('Reading time', '~' + rt, 'A rough guess at how long the book takes to read, based on a typical adult pace of about 220 words a minute.'));
            }
            if (tocList.length)
                t.appendChild(row('TOC entries', tocList.length));
            c.appendChild(t);
            if (tocList.length) {
                const det = el('details', { style: 'margin-top:8px;' });
                det.appendChild(el('summary', {}, 'Table of contents (' + tocList.length + ')'));
                const ol = el('ol', { style: 'margin:6px 0;padding-left:24px;' });
                for (const e of tocList.slice(0, 500))
                    ol.appendChild(el('li', { style: 'margin:2px 0;' }, e.label));
                det.appendChild(ol);
                c.appendChild(det);
            }
            resultsEl.appendChild(c);
        }
    }
    catch (_) { /* ignore */ }
    // ---- Reader ----
    const readerCard = el('div', { class: 'anr-card' });
    readerCard.appendChild(el('h3', {}, 'Read'));
    const nav = el('div', { class: 'anr-epub-nav' });
    const prevBtn = el('button', { type: 'button', class: 'anr-btn' }, '← Prev');
    const nextBtn = el('button', { type: 'button', class: 'anr-btn' }, 'Next →');
    const chapSel = el('select', { class: 'anr-btn anr-select', style: 'flex:1; min-width:0;', 'aria-label': 'Chapter' });
    spine.forEach((p, i) => {
        const label = tocByPath[p] || ('Chapter ' + (i + 1));
        chapSel.appendChild(el('option', { value: String(i) }, label.length > 80 ? label.slice(0, 80) + '…' : label));
    });
    nav.appendChild(prevBtn);
    nav.appendChild(chapSel);
    nav.appendChild(nextBtn);
    readerCard.appendChild(nav);
    const content = el('div', { class: 'anr-epub-viewport' });
    readerCard.appendChild(content);
    resultsEl.insertBefore(readerCard, resultsEl.firstChild);
    let current = 0;
    // Request token: each showChapter() takes a number, and only the latest may
    // write into the viewport once its zip read resolves. Without it two quick
    // Next clicks both clear the viewport before awaiting, then both append -
    // two chapters stacked, in whichever order the reads finished.
    let chapterReq = 0;
    // Scroll the viewport (not the page) to a fragment inside the shown chapter.
    // Ids carry the sanitiser's ID_PREFIX, so the raw fragment is prefixed to match.
    function scrollToFragment(frag) {
        let id = frag;
        try {
            id = decodeURIComponent(frag);
        }
        catch (_) { }
        const target = id ? content.querySelector('[id="' + CSS.escape(ID_PREFIX + id) + '"], [name="' + CSS.escape(ID_PREFIX + id) + '"]') : null;
        if (target)
            content.scrollTop += target.getBoundingClientRect().top - content.getBoundingClientRect().top;
    }
    async function showChapter(i, frag = '') {
        if (i < 0 || i >= spine.length)
            return;
        const req = ++chapterReq;
        current = i;
        chapSel.value = String(i);
        prevBtn.disabled = i === 0;
        nextBtn.disabled = i === spine.length - 1;
        content.innerHTML = '';
        const xhtml = await zip.text(spine[i]).catch(() => null);
        if (req !== chapterReq)
            return; // superseded by a later navigation
        if (!xhtml) {
            content.appendChild(el('p', { class: 'anr-hint' }, '(could not load chapter)'));
            return;
        }
        const doc = new DOMParser().parseFromString(xhtml, 'application/xhtml+xml');
        const fallback = doc.querySelector('parsererror') ? new DOMParser().parseFromString(xhtml, 'text/html') : doc;
        content.appendChild(sanitizeBody(fallback));
        content.scrollTop = 0;
        if (frag)
            scrollToFragment(frag);
    }
    // The book's own links (a TOC page, footnotes, "next chapter") point at other
    // files inside the zip. Left alone they would open a site URL in a new tab, so
    // resolve them against the current chapter and turn the page here instead.
    // Links out of the book (http:, mailto:) keep the browser's default.
    content.addEventListener('click', (e) => {
        const a = e.target.closest('a');
        if (!a || !content.contains(a))
            return;
        const href = (a.getAttribute('href') || '').trim();
        if (!href || /^[a-z][a-z0-9+.-]*:/i.test(href) || /^[\/\\]{2}/.test(href))
            return;
        e.preventDefault();
        const hashAt = href.indexOf('#');
        const path = hashAt >= 0 ? href.slice(0, hashAt) : href;
        const frag = hashAt >= 0 ? href.slice(hashAt + 1) : '';
        if (!path) {
            // Same-chapter fragment: the sanitiser has already prefixed it.
            scrollToFragment(frag.startsWith(ID_PREFIX) ? frag.slice(ID_PREFIX.length) : frag);
            return;
        }
        const idx = spine.indexOf(resolvePath(spine[current], path));
        if (idx >= 0)
            showChapter(idx, frag);
    });
    prevBtn.addEventListener('click', () => showChapter(current - 1));
    nextBtn.addEventListener('click', () => showChapter(current + 1));
    chapSel.addEventListener('change', () => showChapter(parseInt(chapSel.value, 10)));
    if (spine.length)
        showChapter(0);
    else
        readerCard.appendChild(el('p', { class: 'anr-hint' }, 'No readable chapters found.'));
    resultsEl.appendChild(integrityCard(file));
}
//# sourceMappingURL=epub.js.map