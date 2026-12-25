/* Analyser - lazy parser chunk: documents, ebooks, publishing (more).

   Loaded on demand by renderProprietary() when a file whose FORMATS entry has
   `chunk: 'docs'` is opened. Each entry in PARSERS is
   `({head, file, ext}) => rows` where `rows` is a plain object of label->value
   pairs (rendered as a readout), optionally carrying
   `_sections: [{title, node, open?}]` for collapsible blocks and
   `_previewNode` for a preview. Return null to fall back to the generic card.

   Dependency-free: OPC and web-archive containers reuse openZip or are walked
   from their headers, OLE documents go through lib/cfbf.js, and text formats are
   parsed with regex. Comic books, OpenDocument, Word templates, TeX and most
   markup have renderers of their own (comic, odf, docx, textdoc). Formats rated
   both rare AND hard (CHM/WPD/Quark/PageMaker/LIT/KFX) stay identification-only.
   No top-level side effects. */
import { preBlock, readSlice, readText } from '../core/util.js';
import { Reader, ascii, latin1, utf8, utf16, inflate } from '../core/binutil.js';
import { openZip } from '../renderers/zip.js';
import { SCAN_SMALL } from '../core/limits.js';
import { ident } from './parser-util.js';
// ---------- small shared helpers ----------
async function fileText(file, cap = 4 * 1024 * 1024) {
    return readText(file, cap);
}
// Pull the first capture group of a regex from text, trimmed, or null.
function pick(text, re) { const m = text.match(re); return m ? m[1].trim() : null; }
// Strip a tiny bit of XML: collapse entities we care about and trim.
function xmlText(s) {
    return (s || '')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&')
        .trim();
}
// First tag content match (namespace-agnostic): <ns:tag ...>VALUE</ns:tag>.
function tag(text, name) {
    const re = new RegExp('<(?:[\\w.-]+:)?' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?' + name + '>', 'i');
    const m = (text || '').match(re);
    return m ? xmlText(m[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() : null;
}
// Count non-overlapping matches of a global regex.
function countRe(text, re) { const m = text.match(re); return m ? m.length : 0; }
// ---------- OPC / ZIP-doc shared bits ----------
// Read OOXML / OPC core.xml-style Dublin-Core metadata into out.
function opcCore(out, coreXml) {
    if (!coreXml)
        return;
    for (const [t, label] of [
        ['title', 'Title'], ['subject', 'Subject'], ['creator', 'Author'],
        ['description', 'Description'], ['keywords', 'Keywords'],
        ['lastModifiedBy', 'Last modified by'], ['revision', 'Revision'],
        ['category', 'Category'], ['language', 'Language'],
    ]) {
        const v = tag(coreXml, t);
        if (v)
            out[label] = v;
    }
    const created = tag(coreXml, 'created');
    const modified = tag(coreXml, 'modified');
    if (created)
        out['Created'] = created;
    if (modified)
        out['Modified'] = modified;
}
// ---------- XPS / OpenXPS ----------
async function parseXps(file, ext) {
    let zip;
    try {
        zip = await openZip(file);
    }
    catch (_) {
        return null;
    }
    const names = zip.names();
    const out = { 'Format': ext === 'oxps' ? 'OpenXPS document (.oxps)' : 'XML Paper Specification (.xps)' };
    // FixedDocument / page parts.
    const pages = zip.entries.filter((e) => /\/Pages\/.+\.fpage$/i.test(e.name) || /\.fpage$/i.test(e.name));
    const docs = zip.entries.filter((e) => /\.fdoc$/i.test(e.name));
    if (docs.length)
        out['Documents'] = docs.length;
    out['Pages'] = pages.length;
    out['Fonts'] = zip.entries.filter((e) => /\/Fonts\/|\.(odttf|ttf|otf)$/i.test(e.name)).length;
    out['Images'] = zip.entries.filter((e) => /\.(png|jpe?g|tiff?|wdp|jxr)$/i.test(e.name)).length;
    const coreName = names.find((n) => /docProps\/core\.xml$/i.test(n) || /core\.xml$/i.test(n));
    if (coreName)
        opcCore(out, await zip.text(coreName));
    if (names.some((n) => /\.wdp$|\.jxr$/i.test(n)))
        out['Image codec'] = 'JPEG XR (HD Photo) present';
    return out;
}
// ---------- FB3 (FictionBook 3) ----------
async function parseFb3(file) {
    let zip;
    try {
        zip = await openZip(file);
    }
    catch (_) {
        return null;
    }
    const out = { 'Format': 'FictionBook 3 (.fb3)' };
    const descName = zip.names().find((n) => /description\.xml$/i.test(n)) ||
        zip.names().find((n) => /core\.xml$/i.test(n));
    if (descName) {
        const xml = (await zip.text(descName));
        const t = tag(xml, 'title') || tag(xml, 'main');
        if (t)
            out['Title'] = t;
        const authors = Array.from(xml.matchAll(/<author>([\s\S]*?)<\/author>/gi))
            .map((m) => [tag(m[1], 'first'), tag(m[1], 'middle'), tag(m[1], 'last')].filter(Boolean).join(' ')).filter(Boolean);
        if (authors.length)
            out['Authors'] = authors.join('; ');
        const genres = Array.from(xml.matchAll(/<subject>([^<]+)<\/subject>/gi)).map((m) => m[1].trim());
        if (genres.length)
            out['Genres'] = genres.join(', ');
        const lang = tag(xml, 'lang');
        if (lang)
            out['Language'] = lang;
    }
    const bodies = zip.entries.filter((e) => /fb3\/body.*\.xml$/i.test(e.name) || /body\d*\.xml$/i.test(e.name));
    if (bodies.length)
        out['Body parts'] = bodies.length;
    out['Cover / images'] = zip.entries.filter((e) => /\.(png|jpe?g|gif)$/i.test(e.name)).length;
    // Chapter count: count <section> in body parts (first body only, to bound work).
    if (bodies.length) {
        try {
            const bxml = (await zip.text(bodies[0].name));
            const ch = countRe(bxml, /<section\b/gi);
            if (ch)
                out['Sections (body 1)'] = ch;
        }
        catch (_) { }
    }
    return out;
}
// ---------- iBooks (.ibooks) ----------
async function parseIbooks(file) {
    let zip;
    try {
        zip = await openZip(file);
    }
    catch (_) {
        return null;
    }
    const out = { 'Format': 'Apple iBooks Author book (.ibooks)' };
    const opfName = zip.names().find((n) => /\.opf$/i.test(n));
    if (opfName) {
        const opf = (await zip.text(opfName));
        const t = tag(opf, 'title');
        if (t)
            out['Title'] = t;
        const creators = Array.from(opf.matchAll(/<dc:creator[^>]*>([^<]+)<\/dc:creator>/gi)).map((m) => xmlText(m[1]));
        if (creators.length)
            out['Author'] = creators.join('; ');
        const pub = tag(opf, 'publisher');
        if (pub)
            out['Publisher'] = pub;
        const lang = tag(opf, 'language');
        if (lang)
            out['Language'] = lang;
        out['Manifest items'] = countRe(opf, /<item\b/gi);
        out['Spine items'] = countRe(opf, /<itemref\b/gi);
    }
    if (zip.names().some((n) => /com\.apple\.ibooks/i.test(n)))
        out['Apple extensions'] = 'present';
    return Object.keys(out).length > 1 ? out : null;
}
// ---------- Scrivener (.scriv / .scrivx) ----------
async function parseScriv(file, ext) {
    // .scrivx is the XML; .scriv is the package folder (when dropped as a file it's
    // rare, but treat its text as the scrivx).
    const text = await fileText(file, 8 * 1024 * 1024);
    if (!/<ScrivenerProject/i.test(text) && !/<Binder\b/i.test(text))
        return null;
    const out = { 'Format': 'Scrivener project (' + (ext === 'scriv' ? '.scriv' : '.scrivx') + ')' };
    const ver = pick(text, /Version="([^"]+)"/i);
    if (ver)
        out['Version'] = ver;
    const items = countRe(text, /<BinderItem\b/gi);
    out['Binder items'] = items;
    const byType = {};
    for (const m of text.matchAll(/<BinderItem[^>]*\bType="([^"]+)"/gi))
        byType[m[1]] = (byType[m[1]] || 0) + 1;
    if (byType['Text'])
        out['Documents'] = byType['Text'];
    if (Object.keys(byType).length)
        out['Item types'] = Object.entries(byType).map(([k, v]) => k + ' (' + v + ')').join(', ');
    // Title outline (first 60 titles).
    const titles = Array.from(text.matchAll(/<Title>([^<]+)<\/Title>/gi)).map((m) => xmlText(m[1])).slice(0, 60);
    if (titles.length)
        out._sections = [{ title: 'Binder titles (first ' + titles.length + ')', node: preBlock(titles.join('\n')) }];
    return out;
}
// ---------- AbiWord (.abw / .zabw) ----------
async function parseAbw(file, ext) {
    let text;
    if (ext === 'zabw') {
        // .zabw is gzip-compressed .abw. Prefix inflate, capped like the plain .abw
        // read below, so a gzip bomb stops at SCAN_SMALL of output.
        const inflated = await inflate(file.slice(0, Math.min(file.size, 16 * 1024 * 1024)), 'gzip', SCAN_SMALL, { partial: true });
        if (inflated)
            text = utf8(inflated);
    }
    if (!text)
        text = await fileText(file, 8 * 1024 * 1024);
    if (!/<abiword/i.test(text))
        return null;
    const out = { 'Format': 'AbiWord document (.' + ext + ')' };
    const ver = pick(text, /<abiword[^>]*\bfileformat="([^"]+)"/i) || pick(text, /<abiword[^>]*\bversion="([^"]+)"/i);
    if (ver)
        out['File format'] = ver;
    // Dublin-core metadata lives in <m key="dc.title">value</m>.
    const meta = (k) => pick(text, new RegExp('<m\\s+key="' + k + '"\\s*>([^<]*)</m>', 'i'));
    const title = meta('dc.title');
    if (title)
        out['Title'] = title;
    const creator = meta('dc.creator');
    if (creator)
        out['Author'] = creator;
    const desc = meta('dc.description');
    if (desc)
        out['Description'] = desc;
    out['Paragraphs'] = countRe(text, /<p(\s[^>]*)?>/gi);
    out['Images'] = countRe(text, /<image\b/gi) + countRe(text, /<d\s+name="image/gi);
    return out;
}
// ---------- Visio (.vsdx) ----------
async function parseVsdx(file) {
    let zip;
    try {
        zip = await openZip(file);
    }
    catch (_) {
        return null;
    }
    const out = { 'Format': 'Microsoft Visio drawing (.vsdx)' };
    const core = await zip.text('docProps/core.xml');
    if (core)
        opcCore(out, core);
    const pages = zip.entries.filter((e) => /visio\/pages\/page\d+\.xml$/i.test(e.name));
    out['Pages'] = pages.length || countRe((await zip.text('visio/pages/pages.xml')) || '', /<Page\b/gi);
    out['Masters'] = zip.entries.filter((e) => /visio\/masters\/master\d+\.xml$/i.test(e.name)).length;
    out['Embedded images'] = zip.entries.filter((e) => /visio\/media\//i.test(e.name)).length;
    out['Thumbnail'] = zip.names().some((n) => /docProps\/thumbnail/i.test(n)) ? 'present' : 'none';
    return out;
}
// ---------- R Markdown / Quarto (.rmd / .qmd) ----------
async function parseRmd(file, ext) {
    const text = await fileText(file, 4 * 1024 * 1024);
    const out = { 'Format': ext === 'qmd' ? 'Quarto document (.qmd)' : 'R Markdown (.rmd)' };
    // YAML front-matter between leading --- fences.
    const ym = text.match(/^---\s*\n([\s\S]*?)\n---\s*\n/);
    if (ym) {
        const y = ym[1];
        const title = pick(y, /^title:\s*["']?(.+?)["']?\s*$/im);
        if (title)
            out['Title'] = title;
        const author = pick(y, /^author:\s*["']?(.+?)["']?\s*$/im);
        if (author)
            out['Author'] = author;
        const fmt = pick(y, /^format:\s*(.+)$/im) || pick(y, /^output:\s*(.+)$/im);
        if (fmt)
            out['Output / format'] = fmt;
        const engine = pick(y, /^engine:\s*(.+)$/im);
        if (engine)
            out['Engine'] = engine;
    }
    // Fenced code chunks ```{engine ...}
    const chunks = Array.from(text.matchAll(/^```\{([a-zA-Z0-9_]+)/gm)).map((m) => m[1].toLowerCase());
    out['Code chunks'] = chunks.length;
    if (chunks.length) {
        const byEng = {};
        for (const c of chunks)
            byEng[c] = (byEng[c] || 0) + 1;
        out['Chunks by engine'] = Object.entries(byEng).map(([k, v]) => k + ' (' + v + ')').join(', ');
    }
    out['Headings'] = countRe(text, /^#{1,6}\s+\S/gm);
    return out;
}
// ---------- Apple RTFD (.rtfd) ----------
async function parseRtfd(file) {
    // .rtfd is a package; if dropped as a file it may be a flattened bundle. Treat
    // best-effort: look for an inner TXT.rtf header in the bytes.
    const text = await fileText(file, 2 * 1024 * 1024);
    const out = { 'Format': 'Apple RTFD document (.rtfd)' };
    if (/\{\\rtf/i.test(text)) {
        out['Inner RTF'] = 'TXT.rtf present';
        const ansicpg = pick(text, /\\ansicpg(\d+)/i);
        if (ansicpg)
            out['Code page'] = 'cp' + ansicpg;
        const cocoa = pick(text, /\\cocoartf(\d+)/i);
        if (cocoa)
            out['Cocoa RTF version'] = cocoa;
    }
    else {
        out['Note'] = 'RTFD bundle (TXT.rtf + attachments) - drop the .rtfd folder to inspect attachments';
    }
    out['Embedded refs'] = countRe(text, /\\NeXTGraphic\b/gi);
    return out;
}
// ---------- WARC (.warc) ----------
async function parseWarc(file) {
    const text = await fileText(file, 6 * 1024 * 1024);
    if (!/^WARC\/\d/m.test(text))
        return null;
    const out = { 'Format': 'Web ARChive (.warc)' };
    const types = {};
    const urls = new Set();
    const hosts = new Set();
    const dates = [];
    for (const m of text.matchAll(/^WARC-Type:\s*(\S+)/gim))
        types[m[1].toLowerCase()] = (types[m[1].toLowerCase()] || 0) + 1;
    for (const m of text.matchAll(/^WARC-Target-URI:\s*(\S+)/gim)) {
        const u = m[1].trim();
        urls.add(u);
        try {
            hosts.add(new URL(u).host);
        }
        catch (_) { }
    }
    for (const m of text.matchAll(/^WARC-Date:\s*(\S+)/gim))
        dates.push(m[1]);
    out['Records (scanned)'] = Object.values(types).reduce((a, b) => a + b, 0);
    out['Record types'] = Object.entries(types).map(([k, v]) => k + ' (' + v + ')').join(', ');
    out['Distinct URLs'] = urls.size;
    out['Distinct hosts'] = hosts.size;
    if (dates.length) {
        dates.sort();
        out['Date range'] = dates[0] + ' → ' + dates[dates.length - 1];
    }
    if (hosts.size)
        out._sections = [{ title: 'Hosts (' + hosts.size + ')', node: preBlock(Array.from(hosts).slice(0, 200).join('\n')) }];
    return out;
}
// ---------- MAFF (.maff) ----------
async function parseMaff(file) {
    let zip;
    try {
        zip = await openZip(file);
    }
    catch (_) {
        return null;
    }
    const out = { 'Format': 'Mozilla Archive Format (.maff)' };
    const rdfName = zip.names().find((n) => /index\.rdf$/i.test(n));
    if (rdfName) {
        const rdf = (await zip.text(rdfName));
        const url = pick(rdf, /<MAF:originalurl[^>]*\bRDF:resource="([^"]+)"/i) || pick(rdf, /originalurl[^>]*>([^<]+)</i);
        if (url)
            out['Original URL'] = url;
        const title = pick(rdf, /<MAF:title[^>]*\bRDF:resource="([^"]+)"/i) || pick(rdf, /title[^>]*>([^<]+)</i);
        if (title)
            out['Title'] = title;
        const date = pick(rdf, /<MAF:archivetime[^>]*\bRDF:resource="([^"]+)"/i) || pick(rdf, /archivetime[^>]*>([^<]+)</i);
        if (date)
            out['Capture date'] = date;
    }
    // Top-level page folders.
    const folders = new Set();
    for (const n of zip.names()) {
        const f = n.split('/')[0];
        if (f)
            folders.add(f);
    }
    out['Archived pages'] = folders.size;
    out['Resources'] = zip.entries.filter((e) => !/\/$/.test(e.name)).length;
    return out;
}
// ---------- DVI (.dvi) ----------
async function parseDvi(file) {
    const b = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
    // Preamble opcode 247, then the format id.
    if (b[0] !== 0xf7)
        return null;
    const version = b[1];
    const r = new Reader(b);
    r.seek(2);
    const num = r.u32(); // numerator
    const den = r.u32(); // denominator
    const mag = r.u32(); // magnification
    const cmtLen = r.u8();
    const comment = ascii(b, 15, cmtLen);
    const out = {
        'Format': 'TeX DVI (Device Independent)',
        'DVI version': version + (version === 2 ? ' (standard)' : version === 3 ? ' (pTeX)' : version >= 5 ? ' (XeTeX)' : ''),
        'Magnification': (mag / 1000).toFixed(3) + '×',
        'Units': num + '/' + den,
    };
    if (comment)
        out['Comment'] = comment;
    return out;
}
// ---------- Scribus document (.sla / .scd) ----------
async function parseScribus(file, ext) {
    // .sla is XML (sometimes gzip-compressed); .scd is the legacy variant.
    let bytes = await readSlice(file, 0, 16 * 1024 * 1024);
    let text;
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
        // Prefix inflate: the header and DOCUMENT attributes sit at the top, so the
        // first SCAN_SMALL of XML is enough, and a truncated 16 MB slice still decodes.
        const inflated = await inflate(bytes, 'gzip', SCAN_SMALL, { partial: true });
        if (inflated)
            text = utf8(inflated);
    }
    if (!text)
        text = latin1(bytes.subarray(0, 4 * 1024 * 1024));
    if (!/<SCRIBUSUTF8NEW\b/i.test(text) && !/<SCRIBUS\b/i.test(text))
        return null;
    const out = { 'Format': 'Scribus document (.' + ext + ')' };
    const ver = pick(text, /<SCRIBUSUTF8NEW[^>]*\bVersion="([^"]+)"/i) || pick(text, /<SCRIBUS[^>]*\bVersion="([^"]+)"/i);
    if (ver)
        out['Scribus version'] = ver;
    // DOCUMENT element carries author/title/page geometry.
    const doc = (text.match(/<DOCUMENT\b([^>]*)>/i) || [])[1] || '';
    const title = pick(doc, /\bTITLE="([^"]*)"/i);
    if (title)
        out['Title'] = title;
    const author = pick(doc, /\bAUTHOR="([^"]*)"/i);
    if (author)
        out['Author'] = author;
    const kw = pick(doc, /\bKEYWORDS="([^"]*)"/i);
    if (kw)
        out['Keywords'] = kw;
    const w = pick(doc, /\bPAGEWIDTH="([^"]+)"/i);
    const h = pick(doc, /\bPAGEHEIGHT="([^"]+)"/i);
    if (w && h)
        out['Page size'] = Math.round(parseFloat(w)) + ' × ' + Math.round(parseFloat(h)) + ' pt';
    out['Pages'] = countRe(text, /<PAGE\b/gi);
    out['Master pages'] = countRe(text, /<MASTERPAGE\b/gi) || undefined;
    out['Objects'] = countRe(text, /<PAGEOBJECT\b/gi);
    const fonts = new Set(Array.from(text.matchAll(/<PAGEOBJECT\b[^>]*\bIFONT="([^"]+)"/gi)).map((m) => m[1]));
    if (fonts.size)
        out['Fonts used'] = fonts.size;
    out['Embedded images'] = countRe(text, /\bPFILE="[^"]+\.(?:png|jpe?g|tiff?|gif|psd|eps)"/gi) || undefined;
    return out;
}
// ---------- OLE / CFBF documents (.wps .wpt .wri .dot .sdw .sdc .sdd .hwp) ----------
// Decode the SummaryInformation property set (FMTID is implicit; we scan the
// stream for the VT_LPSTR Title/Author/Subject values via the property table).
function oleSummary(out, bytes) {
    if (!bytes || bytes.length < 48)
        return;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    try {
        // Property-set header: byte order (0xFFFE), then at 0x2C section offset.
        if (dv.getUint16(0, true) !== 0xfffe)
            return;
        const secOff = dv.getUint32(0x2c, true);
        if (secOff + 8 > bytes.length)
            return;
        const numProps = dv.getUint32(secOff + 4, true);
        if (numProps > 256)
            return;
        const PID = { 2: 'Title', 3: 'Subject', 4: 'Author', 5: 'Keywords', 6: 'Comments', 8: 'Last author' };
        for (let i = 0; i < numProps; i++) {
            const e = secOff + 8 + i * 8;
            if (e + 8 > bytes.length)
                break;
            const pid = dv.getUint32(e, true);
            const off = secOff + dv.getUint32(e + 4, true);
            if (!PID[pid] || off + 8 > bytes.length)
                continue;
            const type = dv.getUint32(off, true);
            if (type !== 30 && type !== 31)
                continue; // VT_LPSTR / VT_LPWSTR
            const len = dv.getUint32(off + 4, true);
            if (len <= 0 || len > 2048 || off + 8 + len > bytes.length)
                continue;
            let val;
            if (type === 31)
                val = utf16(bytes.subarray(off + 8, off + 8 + len * 2), true).replace(/\0+$/, '');
            else
                val = latin1(bytes.subarray(off + 8, off + 8 + len)).replace(/\0+$/, '');
            val = val.trim();
            if (val && !out[PID[pid]])
                out[PID[pid]] = val;
        }
    }
    catch (_) { }
}
const OLE_DOC = {
    wps: 'Microsoft Works word processor (.wps)',
    wpt: 'Microsoft Works template (.wpt)',
    wri: 'Windows Write (.wri)',
    dot: 'Word 97-2003 template (.dot)',
    sdw: 'StarOffice 5.x Writer (.sdw)',
    sdc: 'StarOffice 5.x Calc (.sdc)',
    sdd: 'StarOffice 5.x Impress / Draw (.sdd)',
    hwp: 'Hangul Word Processor (.hwp)',
};
async function parseOleDoc(file, ext) {
    // .wri is a flat binary (not CFBF) with a 0x31BE / 0x32BE magic.
    const head = new Uint8Array(await file.slice(0, 64).arrayBuffer());
    const isCfbf = head[0] === 0xd0 && head[1] === 0xcf && head[2] === 0x11 && head[3] === 0xe0;
    if (ext === 'wri' && !isCfbf) {
        const w0 = head[0] | (head[1] << 8);
        if (w0 !== 0xbe31 && w0 !== 0xbe32)
            return null;
        const out = { 'Format': OLE_DOC.wri };
        out['Signature'] = '0x' + w0.toString(16).toUpperCase() + (w0 === 0xbe32 ? ' (with OLE objects)' : ' (text only)');
        // Word count of the document text is at offset 0x60 (fcMac - 0x80 region varies);
        // surface only what is reliable: the magic + a note.
        out['Note'] = 'Windows Write binary; drop into a converter to extract body text.';
        return out;
    }
    if (!isCfbf)
        return null;
    let cf;
    try {
        const { openCfbf } = await import('../lib/cfbf.js');
        cf = await openCfbf(file);
    }
    catch (_) {
        return null;
    }
    if (!cf)
        return null;
    const out = { 'Format': OLE_DOC[ext] || ('OLE document (.' + ext + ')') };
    out['Container'] = 'OLE2 / CFBF v' + cf.version;
    const names = cf.names();
    // Identify the embedded application from characteristic stream names.
    const has = (re) => names.some((n) => re.test(n));
    if (has(/^WksSSWorkBook$/i))
        out['Works module'] = 'Spreadsheet';
    else if (has(/^CONTENTS$/i) && ext.startsWith('wp'))
        out['Works module'] = 'Word processor';
    if (has(/^StarWriterDocument$|StarWriter/i))
        out['StarOffice module'] = 'Writer';
    else if (has(/^StarCalcDocument$|StarCalc/i))
        out['StarOffice module'] = 'Calc';
    else if (has(/^StarDrawDocument|StarImpress/i))
        out['StarOffice module'] = 'Draw / Impress';
    if (has(/^WordDocument$/i))
        out['Word stream'] = 'WordDocument present';
    if (has(/^Workbook$|^Book$/i))
        out['Excel stream'] = 'Workbook present';
    // SummaryInformation -> Title / Author / etc.
    const si = cf.readStream((e) => /SummaryInformation$/i.test(e.name) && !/Document/i.test(e.name));
    if (si)
        oleSummary(out, si);
    out['Streams'] = cf.entries.filter((e) => e.type === 2).length;
    return out;
}
// ---------- Shanda Bambook ebook (.snb) ----------
async function parseSnb(file) {
    let zip;
    try {
        zip = await openZip(file);
    }
    catch (_) {
        return null;
    }
    const names = zip.names();
    if (!names.some((n) => /snbf\//i.test(n)) && !names.some((n) => /^(?:snbf|snbc)/i.test(n))) {
        // Some SNB are not plain ZIP; bail to identification.
        return null;
    }
    const out = { 'Format': 'Shanda Bambook e-book (.snb)' };
    const bookName = names.find((n) => /book\.snbf$/i.test(n)) || names.find((n) => /snbf\/book/i.test(n));
    if (bookName) {
        const xml = await zip.text(bookName);
        const t = tag(xml, 'book-name') || tag(xml, 'title');
        if (t)
            out['Title'] = t;
        const a = tag(xml, 'author');
        if (a)
            out['Author'] = a;
        const pub = tag(xml, 'publisher');
        if (pub)
            out['Publisher'] = pub;
        const lang = tag(xml, 'language');
        if (lang)
            out['Language'] = lang;
    }
    out['Chapters'] = names.filter((n) => /snbc\/.+\.snbc$/i.test(n) || /chapter\d+/i.test(n)).length || undefined;
    out['Images'] = names.filter((n) => /\.(png|jpe?g|gif)$/i.test(n)).length;
    out['Cover'] = names.some((n) => /cover/i.test(n)) ? 'present' : 'none';
    return Object.keys(out).length > 1 ? out : null;
}
// ---------- Sony BBeB book (.lrf / .lrx) ----------
async function parseLrf(file, ext) {
    const b = new Uint8Array(await file.slice(0, 0x60).arrayBuffer());
    // Magic: 'L','R','F' as UTF-16LE 'LRF\0' -> bytes 4C 00 52 00 46 00 ...
    // The first 8 bytes are the L/R/F GUID-style signature; check 'L\0R\0F\0'.
    const sigOk = b[0] === 0x4c && b[2] === 0x52 && b[4] === 0x46;
    if (!sigOk && !(b[0] === 0x4c && b[1] === 0x52 && b[2] === 0x46))
        return null;
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const out = { 'Format': ext === 'lrx' ? 'Sony BBeB book - DRM (.lrx)' : 'Sony BBeB book (.lrf)' };
    // Version at offset 0x08 (u16 LE).
    const version = dv.getUint16(0x08, true);
    if (version)
        out['BBeB version'] = version;
    out['Object count'] = dv.getUint32(0x10, true) >>> 0 || undefined;
    if (ext === 'lrx')
        out['DRM'] = 'encrypted (Sony Marlin DRM)';
    out['Note'] = 'BBeB metadata (title / author) lives in a compressed object table; identification + header only.';
    return out;
}
// ---------- Psion / EBookwise TCR (.tcr) ----------
async function parseTcr(file) {
    const b = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    const sig = ascii(b, 0, 8);
    if (sig !== 'BOOKDOUG' && sig !== '!!8-Bit!')
        return null;
    const out = { 'Format': 'Psion / EBookwise TCR e-book (.tcr)' };
    out['Signature'] = sig === 'BOOKDOUG' ? 'BOOKDOUG' : '!!8-Bit!!';
    out['Compression'] = 'PalmDoc-style dictionary (256 entries)';
    out['Note'] = 'Compressed text book; body needs the embedded code dictionary to expand.';
    return out;
}
// ---------- FrameMaker (.fm / .book) ----------
async function parseFrame(file, ext) {
    const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    const headStr = ascii(head, 0, 16);
    // MIF is text ('<MIFFile N.NN>'); binary .fm/.book start with '<MakerFile'.
    if (/^<MIFFile/i.test(headStr)) {
        const text = await fileText(file, 4 * 1024 * 1024);
        const out = { 'Format': 'FrameMaker Interchange Format (.mif)' };
        const ver = pick(text, /<MIFFile\s+([\d.]+)/i);
        if (ver)
            out['MIF version'] = ver;
        out['Fonts (PgfFont/Font)'] = countRe(text, /<PgfFont\b|<Font\b/gi) || undefined;
        out['Paragraph formats'] = countRe(text, /<Pgf\b/gi) || undefined;
        out['Text flows'] = countRe(text, /<TextFlow\b/gi) || undefined;
        out['Pages'] = countRe(text, /<Page\b/gi) || undefined;
        out['Tables'] = countRe(text, /<Tbl\b/gi) || undefined;
        out['Imported graphics'] = countRe(text, /<ImportObject\b/gi) || undefined;
        return out;
    }
    if (/^<MakerFile/i.test(headStr) || /^<MakerDictionary/i.test(headStr) || /^<MakerScreenFont/i.test(headStr)) {
        const out = { 'Format': ext === 'book' ? 'FrameMaker book (.book)' : 'FrameMaker binary document (.fm)' };
        const sig = headStr.match(/^<Maker\w+/i);
        if (sig)
            out['Signature'] = sig[0] + ' ...';
        // Version string follows the signature on the first line, e.g. "<MakerFile 12.0>".
        const verStr = ascii(new Uint8Array(await file.slice(0, 32).arrayBuffer()), 0, 32);
        const v = verStr.match(/<Maker\w+\s+([\d.]+)/i);
        if (v)
            out['Version'] = v[1];
        out['Note'] = 'FrameMaker binary; structure is proprietary - identification + version only.';
        return out;
    }
    return null;
}
// ---------- dispatch ----------
export const PARSERS = {
    // OPC / ZIP docs
    xps: (c) => parseXps(c.file, c.ext),
    oxps: (c) => parseXps(c.file, c.ext),
    fb3: (c) => parseFb3(c.file),
    ibooks: (c) => parseIbooks(c.file),
    scriv: (c) => parseScriv(c.file, c.ext),
    scrivx: (c) => parseScriv(c.file, c.ext),
    abw: (c) => parseAbw(c.file, c.ext),
    zabw: (c) => parseAbw(c.file, c.ext),
    awt: (c) => parseAbw(c.file, c.ext),
    vsdx: (c) => parseVsdx(c.file),
    // Markup
    rmd: (c) => parseRmd(c.file, c.ext),
    qmd: (c) => parseRmd(c.file, c.ext),
    rtfd: (c) => parseRtfd(c.file),
    // Web archives
    warc: (c) => parseWarc(c.file),
    maff: (c) => parseMaff(c.file),
    dvi: (c) => parseDvi(c.file),
    // Scribus desktop publishing
    sla: (c) => parseScribus(c.file, c.ext),
    scd: (c) => parseScribus(c.file, c.ext),
    // OLE / CFBF word processors and StarOffice 5.x binaries
    wps: (c) => parseOleDoc(c.file, c.ext),
    wpt: (c) => parseOleDoc(c.file, c.ext),
    wri: (c) => parseOleDoc(c.file, c.ext),
    dot: (c) => parseOleDoc(c.file, c.ext),
    sdw: (c) => parseOleDoc(c.file, c.ext),
    sdc: (c) => parseOleDoc(c.file, c.ext),
    sdd: (c) => parseOleDoc(c.file, c.ext),
    hwp: (c) => parseOleDoc(c.file, c.ext),
    // ebooks
    snb: (c) => parseSnb(c.file),
    lrf: (c) => parseLrf(c.file, c.ext),
    lrx: (c) => parseLrf(c.file, c.ext),
    tcr: (c) => parseTcr(c.file),
    // FrameMaker
    fm: (c) => parseFrame(c.file, c.ext),
    book: (c) => parseFrame(c.file, c.ext),
    // identification-only: rare AND hard
    chm: ident('Compiled HTML Help (.chm)', 'Microsoft ITSF help container; identification only.'),
    wpd: ident('WordPerfect Document (.wpd)', 'Corel WordPerfect; identification only.'),
    qxd: ident('QuarkXPress Document (.qxd)', 'Quark proprietary binary; identification only.'),
    qxp: ident('QuarkXPress Project (.qxp)', 'Quark proprietary binary; identification only.'),
    pmd: ident('Adobe PageMaker (.pmd)', 'PageMaker proprietary binary; identification only.'),
    pm6: ident('Adobe PageMaker 6 (.pm6)', 'PageMaker 6.x proprietary binary; identification only.'),
    p65: ident('Adobe PageMaker 6.5 (.p65)', 'PageMaker 6.5 proprietary binary; identification only.'),
    pt6: ident('Adobe PageMaker 6.5 template (.pt6)', 'PageMaker 6.5 template; proprietary binary, identification only.'),
    cba: ident('Comic Book ACE (.cba)', 'ACE-compressed comic; no in-browser ACE decoder exists - identification only.'),
    lit: ident('Microsoft Reader e-book (.lit)', 'ITOLITLS DRM container; identification only.'),
    kfx: ident('Amazon Kindle KFX (.kfx)', 'Amazon KFX/KDF container; identification only.'),
};
//# sourceMappingURL=parsers-docs.js.map