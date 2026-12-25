/* Analyser - text & lightweight-markup document viewer
   ============================================================================
   A family of formats whose content is really just text or simple XML/HTML:
     - markup source (DITA, TEI, JATS, reStructuredText, AsciiDoc, Org, Textile,
       TeX/LaTeX, BibTeX) - shown as selectable source on page sheets;
     - RTF                - control words stripped to readable prose;
     - AbiWord (.abw)     - XML word processor, paragraph text;
     - FictionBook (.fb2) - XML ebook, titles + paragraphs;
     - HWPX               - Hangul Office (zip of XML), paragraph text;
     - MHTML (.mht)       - MIME web archive, the HTML part rendered (sanitised);
     - Safari .webarchive - binary-plist web archive, every frame's HTML
                            rendered (sanitised), its saved images in a grid.

   Everything funnels into the shared page-preview + per-page selectable text
   cards in paged.js, so these read like the other document viewers. Every
   extractor is guarded so a malformed file degrades to a message.
   ============================================================================ */
import { el, buildReadout, fileExt, fmtBytes, rowHelp, integrityCard, errorCard } from '../core/util.js';
// Saved web pages arrive as untrusted markup - sanitised with the shared rules.
import { sanitizeHtml } from '../core/sanitize.js';
import { buildOsintCard } from '../core/osint.js';
import { SCAN_LARGE, TEXTDOC_READ_MAX, WEBARCHIVE_READ_MAX } from '../core/limits.js';
import { parsePlist } from '../lib/plist.js';
import { openZip } from './zip.js';
import { buildEmbeddedImagesCard } from './embedded-images.js';
import { paginateText, paginateFlow, pagedPreviewCard, pagedTextCard, pagePreviewSkeleton } from './paged.js';
const LABELS = {
    rtf: 'Rich Text Format', abw: 'AbiWord document', fb2: 'FictionBook e-book',
    hwpx: 'Hangul (HWPX) document', mht: 'MHTML web archive', mhtml: 'MHTML web archive',
    webarchive: 'Safari web archive',
    dita: 'DITA topic', ditamap: 'DITA map', tei: 'TEI document', jats: 'JATS article',
    nxml: 'JATS / NLM article', rst: 'reStructuredText', adoc: 'AsciiDoc', asciidoc: 'AsciiDoc',
    org: 'Org-mode document', textile: 'Textile markup', tex: 'TeX / LaTeX source',
    latex: 'LaTeX source', ltx: 'LaTeX source', sty: 'LaTeX style', cls: 'LaTeX class',
    bib: 'BibTeX bibliography',
    mod: 'Go module file',
    rels: 'OPC relationships (XML)', md5: 'MD5 checksum',
};
function parseXml(text) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    return doc.querySelector('parsererror') ? null : doc;
}
// ---------- RTF ----------
// Strip RTF control words / ignorable destinations down to readable text.
function stripRtf(rtf) {
    let out = '';
    let i = 0;
    const n = rtf.length;
    const stack = [];
    let ignore = false;
    // Destinations whose contents are not body text.
    const SKIP = new Set(['fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object',
        'header', 'footer', 'headerl', 'headerr', 'footerl', 'footerr', 'footnote',
        'generator', 'datastore', 'themedata', 'colorschememapping', 'latentstyles',
        'rsidtbl', 'listtable', 'listoverridetable', 'xmlnstbl', 'mmath', 'fldinst', 'filetbl']);
    // \'xx escapes are bytes in the document's own code page.
    const cp = (/\\ansicpg(\d+)/.exec(rtf.slice(0, 4096)) || [])[1] || '1252';
    const NAMES = { 932: 'shift_jis', 936: 'gbk', 950: 'big5', 65001: 'utf-8' };
    let ansi;
    try {
        ansi = new TextDecoder(NAMES[cp] || 'windows-' + cp);
    }
    catch (_) {
        ansi = new TextDecoder('windows-1252');
    }
    while (i < n) {
        const c = rtf[i];
        if (c === '{') {
            stack.push(ignore);
            i++;
            continue;
        }
        if (c === '}') {
            ignore = stack.length ? stack.pop() : false;
            i++;
            continue;
        }
        if (c === '\\') {
            const next = rtf[i + 1];
            if (next === '*') {
                ignore = true;
                i += 2;
                continue;
            } // ignorable destination
            if (next === "'") { // a run of \'xx hex bytes
                const run = [];
                for (; rtf[i] === '\\' && rtf[i + 1] === "'"; i += 4) {
                    const code = parseInt(rtf.substr(i + 2, 2), 16);
                    if (!isNaN(code))
                        run.push(code);
                }
                if (!ignore)
                    out += ansi.decode(new Uint8Array(run));
                continue;
            }
            if (next === '\\' || next === '{' || next === '}') {
                if (!ignore)
                    out += next;
                i += 2;
                continue;
            }
            if (next === '\n' || next === '\r' || next === '~') {
                if (!ignore)
                    out += (next === '~' ? ' ' : '\n');
                i += 2;
                continue;
            }
            const m = /^\\([a-zA-Z]+)(-?\d+)? ?/.exec(rtf.slice(i));
            if (m) {
                const word = m[1], arg = m[2];
                i += m[0].length;
                if (ignore)
                    continue;
                if (word === 'par' || word === 'line' || word === 'sect' || word === 'pard')
                    out += '\n';
                else if (word === 'tab')
                    out += '\t';
                else if (word === 'u' && arg != null) {
                    let code = parseInt(arg, 10);
                    if (code < 0)
                        code += 65536;
                    out += String.fromCharCode(code);
                    if (rtf[i] && rtf[i] !== '\\' && rtf[i] !== '{' && rtf[i] !== '}')
                        i++; // skip 1 fallback char
                }
                else if (SKIP.has(word))
                    ignore = true;
                continue;
            }
            i++;
            continue;
        }
        if (c === '\n' || c === '\r') {
            i++;
            continue;
        }
        if (!ignore)
            out += c;
        i++;
    }
    return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
// ---------- AbiWord / HWPX (paragraph text from XML) ----------
function paragraphsFromXml(doc) {
    const paras = [];
    // A paragraph can hold a table whose cells hold paragraphs of their own; those
    // come up by themselves, so their text is left out of the outer one.
    const ownText = (node) => {
        let t = '';
        for (const c of node.childNodes) {
            if (c.nodeType === 3 || c.nodeType === 4)
                t += c.nodeValue;
            else if (c.nodeType === 1 && c.localName !== 'p')
                t += ownText(c);
        }
        return t;
    };
    for (const p of doc.getElementsByTagName('*')) {
        if (p.localName === 'p')
            paras.push(ownText(p).replace(/\s+/g, ' ').trim());
    }
    return paras.join('\n');
}
async function extractHwpx(file) {
    const zip = await openZip(file, 64 * 1024 * 1024);
    const sections = zip.match(/Contents\/section\d+\.xml$/i).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    let text = '';
    for (const s of sections) {
        const xml = await zip.text(s.name);
        const doc = xml && parseXml(xml);
        if (doc)
            text += (text ? '\n' : '') + paragraphsFromXml(doc);
    }
    return text;
}
// ---------- FictionBook (.fb2) ----------
function renderFb2Content(doc) {
    const container = document.createElement('div');
    const FB = doc.documentElement && doc.documentElement.namespaceURI;
    const bodies = doc.getElementsByTagNameNS(FB || '*', 'body');
    const emit = (node, depth) => {
        for (const c of node.children) {
            const ln = c.localName;
            if (ln === 'title') {
                const h = document.createElement('h' + Math.min(6, depth + 2));
                h.textContent = c.textContent.replace(/\s+/g, ' ').trim();
                if (h.textContent)
                    container.appendChild(h);
            }
            else if (ln === 'subtitle') {
                const p = document.createElement('p');
                p.style.fontWeight = 'bold';
                p.textContent = c.textContent.replace(/\s+/g, ' ').trim();
                container.appendChild(p);
            }
            else if (ln === 'p') {
                const p = document.createElement('p');
                p.style.margin = '0 0 10px';
                p.textContent = c.textContent.replace(/\s+/g, ' ').trim() || ' ';
                container.appendChild(p);
            }
            else if (ln === 'empty-line') {
                container.appendChild(document.createElement('br'));
            }
            else if (ln === 'section') {
                emit(c, depth + 1);
            }
        }
    };
    for (const b of bodies)
        emit(b, 0);
    return container;
}
// ---------- MHTML ----------
// Pull the text/html part out of a MIME multipart archive and decode it.
function extractMhtmlHtml(text) {
    const mb = /boundary="?([^"\r\n;]+)"?/i.exec(text);
    let html = null;
    const decodePart = (raw) => {
        const sep = raw.indexOf('\r\n\r\n') >= 0 ? '\r\n\r\n' : '\n\n';
        const split = raw.indexOf(sep);
        if (split < 0)
            return null;
        const headers = raw.slice(0, split).toLowerCase();
        if (!/content-type:\s*text\/html/.test(headers))
            return null;
        let body = raw.slice(split + sep.length);
        // QP and base64 decode to BYTES, which then need the part's own charset -
        // a windows-1251 or shift_jis page otherwise comes out as Latin-1 mojibake.
        const cs = /charset\s*=\s*"?([^";\s]+)/.exec(headers);
        const decode = (bytes) => {
            let dec;
            try {
                dec = new TextDecoder(cs ? cs[1] : 'utf-8');
            }
            catch (_) {
                dec = new TextDecoder('utf-8');
            }
            return dec.decode(bytes);
        };
        if (/content-transfer-encoding:\s*quoted-printable/.test(headers)) {
            // The archive was read as UTF-8 text, so literal non-ASCII characters go
            // back to their UTF-8 bytes and each =XX escape becomes the byte it names.
            const rawBytes = new TextEncoder().encode(body.replace(/=\r?\n/g, ''));
            const out = new Uint8Array(rawBytes.length);
            const hex = (b) => (b >= 48 && b <= 57) || (b >= 65 && b <= 70) || (b >= 97 && b <= 102);
            let n = 0;
            for (let i = 0; i < rawBytes.length; i++) {
                if (rawBytes[i] === 0x3d && i + 2 < rawBytes.length && hex(rawBytes[i + 1]) && hex(rawBytes[i + 2])) {
                    out[n++] = parseInt(String.fromCharCode(rawBytes[i + 1], rawBytes[i + 2]), 16);
                    i += 2;
                }
                else
                    out[n++] = rawBytes[i];
            }
            body = decode(out.subarray(0, n));
        }
        else if (/content-transfer-encoding:\s*base64/.test(headers)) {
            try {
                body = decode(Uint8Array.from(atob(body.replace(/\s+/g, '')), (c) => c.charCodeAt(0)));
            }
            catch (_) { }
        }
        return body;
    };
    if (mb) {
        const parts = text.split('--' + mb[1]);
        for (const part of parts) {
            const h = decodePart(part);
            if (h) {
                html = h;
                break;
            }
        }
    }
    if (!html && /content-type:\s*text\/html/i.test(text))
        html = decodePart(text);
    return html;
}
// ---------- Safari web archive (.webarchive) ----------
// A binary plist of three keys: WebMainResource (the page), WebSubresources
// (the scripts, stylesheets and images it had loaded) and WebSubframeArchives
// (one nested archive of the same shape per <iframe>). Web apps that draw the
// document inside a frame - Word and Excel online, webmail, Google Docs - keep
// the readable text in a SUBFRAME while the main page is an empty script shell,
// so every frame's HTML is collected, main page first.
function walkWebarchive(root) {
    const frames = [];
    const subresources = [];
    const seen = new Set(); // plist objects can be shared, so the tree may be a DAG
    const visit = (a, depth) => {
        if (!a || typeof a !== 'object' || seen.has(a) || depth > 32)
            return;
        seen.add(a);
        const main = a.WebMainResource;
        if (main && main.WebResourceData instanceof Uint8Array && /html|xml/i.test(main.WebResourceMIMEType || 'text/html')) {
            let dec;
            try {
                dec = new TextDecoder(main.WebResourceTextEncodingName || 'utf-8');
            }
            catch (_) {
                dec = new TextDecoder('utf-8');
            }
            frames.push({ url: String(main.WebResourceURL || ''), html: dec.decode(main.WebResourceData) });
        }
        if (Array.isArray(a.WebSubresources))
            for (const r of a.WebSubresources)
                if (r && typeof r === 'object')
                    subresources.push(r);
        if (Array.isArray(a.WebSubframeArchives))
            for (const f of a.WebSubframeArchives)
                visit(f, depth + 1);
    };
    visit(root, 0);
    return { frames, subresources };
}
// Elements that only group other blocks. A web app nests its whole page in a
// few of these, which paginateFlow would take as ONE block taller than any
// sheet; unwrapping them hands it the paragraphs instead. Runs of inline
// content between blocks are kept together in a div of their own.
const FLOW_WRAPPERS = new Set(['div', 'section', 'article', 'main', 'header', 'footer', 'nav', 'aside', 'form', 'center']);
const FLOW_BLOCKS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'dl', 'table', 'pre', 'blockquote',
    'figure', 'hr', 'address', 'fieldset', 'details', 'li']);
function flattenBlocks(root, out, depth) {
    let run = null;
    for (const n of Array.from(root.childNodes)) {
        const e = n.nodeType === 1 ? n : null;
        const name = e ? e.localName : '';
        if (e && depth < 64 && FLOW_WRAPPERS.has(name) &&
            Array.from(e.children).some((k) => FLOW_WRAPPERS.has(k.localName) || FLOW_BLOCKS.has(k.localName))) {
            run = null;
            flattenBlocks(e, out, depth + 1);
        }
        else if (e && (FLOW_BLOCKS.has(name) || FLOW_WRAPPERS.has(name))) {
            run = null;
            out.appendChild(e);
        }
        else if (e || (n.textContent || '').trim()) {
            if (!run) {
                run = document.createElement('div');
                out.appendChild(run);
            }
            run.appendChild(n);
        }
    }
}
// ---------- main ----------
async function renderTextDoc(file, container, kind) {
    container.hidden = false;
    container.innerHTML = '';
    // Ghost sheets stand in while the file is read, decoded and paginated.
    container.appendChild(pagePreviewSkeleton({ note: 'Reading document...' }));
    try {
        let pages;
        const label = LABELS[fileExt(file.name)] || LABELS[kind] || 'Document';
        // Whole-file reads are capped (TEXTDOC_READ_MAX): everything below turns the
        // text into DOM, and a multi-GB file with a .tex name would take the tab down.
        // A truncated FB2 / AbiWord no longer parses as XML - the FB2 path says so,
        // the AbiWord one falls back to showing the text.
        let shownMax = Infinity;
        let extraRows = [];
        const imageItems = [];
        const readCapped = (max = TEXTDOC_READ_MAX) => { shownMax = max; return file.slice(0, max).text(); };
        // XML names its own encoding (many Russian FB2 books are windows-1251).
        const readXml = async () => {
            const head = await file.slice(0, 256).text();
            const enc = /^\s*<\?xml[^>]*\bencoding\s*=\s*["']([\w.:-]+)["']/.exec(head);
            if (!enc || /^utf-?(8|16)/i.test(enc[1]))
                return readCapped();
            let dec;
            try {
                dec = new TextDecoder(enc[1]);
            }
            catch (_) {
                return readCapped();
            }
            shownMax = TEXTDOC_READ_MAX;
            return dec.decode(await file.slice(0, shownMax).arrayBuffer());
        };
        if (kind === 'hwpx') {
            const text = await extractHwpx(file);
            pages = paginateText(text);
        }
        else if (kind === 'mhtml') {
            // Cap the slice read: an adversarial multi-hundred-MB .mht would otherwise
            // be buffered whole and then regex-scanned on the main thread.
            const html = extractMhtmlHtml(await readCapped(SCAN_LARGE));
            if (html == null) {
                container.innerHTML = '';
                container.appendChild(errorCard('Could not find an HTML part in this MHTML archive.'));
                return;
            }
            pages = paginateFlow(sanitizeHtml(html));
        }
        else if (kind === 'webarchive') {
            if (file.size > WEBARCHIVE_READ_MAX) {
                container.innerHTML = '';
                container.appendChild(errorCard('This web archive is ' + fmtBytes(file.size) + ', past the ' + fmtBytes(WEBARCHIVE_READ_MAX) + ' that can be opened here - a binary plist has to be read whole.'));
                return;
            }
            const parsed = await parsePlist(file);
            const root = parsed && parsed.value;
            if (!root || typeof root !== 'object' || !root.WebMainResource) {
                container.innerHTML = '';
                container.appendChild(errorCard('This does not look like a Safari web archive - its property list has no WebMainResource.'));
                return;
            }
            const wa = walkWebarchive(root);
            if (!wa.frames.length) {
                container.innerHTML = '';
                container.appendChild(errorCard('Could not find an HTML page in this web archive.'));
                return;
            }
            const flow = document.createElement('div');
            for (const f of wa.frames)
                flattenBlocks(sanitizeHtml(f.html), flow, 0);
            pages = paginateFlow(flow);
            const main = root.WebMainResource;
            const byType = new Map();
            for (const r of wa.subresources) {
                const t = String(r.WebResourceMIMEType || 'unknown').split('/')[0];
                byType.set(t, (byType.get(t) || 0) + 1);
            }
            extraRows = [
                main.WebResourceURL && rowHelp('Saved from', String(main.WebResourceURL), 'The address the page was showing when it was saved in Safari. Nothing is fetched from it here - everything shown comes from the copy inside the file.'),
                main.WebResourceTextEncodingName && ['Encoding', String(main.WebResourceTextEncodingName)],
                ['Frames', String(wa.frames.length) + (wa.frames.length > 1 ? ' (the page and ' + (wa.frames.length - 1) + ' embedded frame' + (wa.frames.length > 2 ? 's' : '') + ', shown in order)' : '')],
                wa.subresources.length && ['Saved resources', wa.subresources.length + ' (' + [...byType].map(([t, n]) => n + ' ' + t).join(', ') + ')'],
            ];
            for (const r of wa.subresources) {
                const type = String(r.WebResourceMIMEType || '');
                if (!/^image\//i.test(type) || !(r.WebResourceData instanceof Uint8Array) || !r.WebResourceData.length)
                    continue;
                if (imageItems.length >= 200)
                    break;
                const blob = new Blob([r.WebResourceData], { type });
                const name = (String(r.WebResourceURL || '').split(/[?#]/)[0].split('/').pop() || '') || 'image';
                imageItems.push({ viewBlob: blob, downloadBlob: blob, downloadName: name, bytes: r.WebResourceData.length,
                    label: type.slice(6).toUpperCase().replace('SVG+XML', 'SVG') });
            }
        }
        else if (kind === 'fb2') {
            const doc = parseXml(await readXml());
            if (!doc) {
                container.innerHTML = '';
                container.appendChild(errorCard('Could not parse this FictionBook file.'));
                return;
            }
            pages = paginateFlow(renderFb2Content(doc));
        }
        else if (kind === 'abw') {
            const text = await readXml();
            const doc = parseXml(text);
            pages = paginateText(doc ? paragraphsFromXml(doc) : text);
        }
        else if (kind === 'rtf') {
            pages = paginateText(stripRtf(await readCapped()));
        }
        else {
            // markup / source: show the raw text as selectable source on page sheets.
            pages = paginateText(await readCapped(), { mono: true });
        }
        const pageTexts = pages.map((p) => p.textContent);
        container.innerHTML = '';
        const info = el('div', { class: 'anr-card' });
        info.appendChild(el('h3', {}, label));
        info.appendChild(buildReadout([
            ['File', file.name],
            ['Size', fmtBytes(file.size)],
            file.size > shownMax && ['Shown', 'The first ' + fmtBytes(shownMax) + ' only'],
            file.type && rowHelp('MIME', file.type, "The MIME type is a short standard label for what kind of file this is - for example image/jpeg for a photo or audio/mpeg for an MP3. The browser guesses it from the file's extension or from the operating system, so it's a hint about the format, not proof."),
            file.lastModified && ['Last modified', new Date(file.lastModified).toLocaleString()],
            ...extraRows,
        ]));
        container.appendChild(info);
        if (pages.length && pageTexts.some((t) => t.trim())) {
            container.insertBefore(pagedPreviewCard(pages, { label: 'Page' }), container.firstChild);
            container.appendChild(pagedTextCard(pageTexts, { label: 'Page' }));
        }
        else {
            container.appendChild(el('div', { class: 'anr-card' }, [
                el('h3', {}, 'Page previews'),
                el('p', { class: 'anr-hint' }, 'No readable text content could be extracted from this file.'),
            ]));
        }
        if (imageItems.length) {
            container.appendChild(buildEmbeddedImagesCard({
                title: 'Saved images', items: imageItems, resultsEl: container, sourceFile: file,
                hint: 'Images Safari stored inside the archive with the page. They are shown from the file itself - the page preview above leaves them out, like any remote content.',
            }));
        }
        // Network indicators (URLs / IPs / domains / emails) lifted from the source text.
        const oc = buildOsintCard(pageTexts.join('\n'));
        if (oc)
            container.appendChild(oc);
        container.appendChild(integrityCard(file));
    }
    catch (e) {
        container.innerHTML = '';
        container.appendChild(errorCard('Could not read document: ' + (e && e.message || 'unknown error')));
    }
}
export const renderRtf = (f, c) => renderTextDoc(f, c, 'rtf');
export const renderAbw = (f, c) => renderTextDoc(f, c, 'abw');
export const renderFb2 = (f, c) => renderTextDoc(f, c, 'fb2');
export const renderHwpx = (f, c) => renderTextDoc(f, c, 'hwpx');
export const renderMhtml = (f, c) => renderTextDoc(f, c, 'mhtml');
export const renderWebarchive = (f, c) => renderTextDoc(f, c, 'webarchive');
export const renderMarkup = (f, c) => renderTextDoc(f, c, 'markup');
//# sourceMappingURL=textdoc.js.map