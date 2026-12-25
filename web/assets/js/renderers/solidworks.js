/* Analyser - SolidWorks reader (.sldprt / .sldasm / .slddrw)

   Two eras, two outcomes:

   - OLDER files (pre-~2015) are OLE2 / Compound File documents, like legacy
     Office. They embed a render preview (a "PreviewPNG" stream, or a CF_DIB
     thumbnail in the SummaryInformation property set) and standard document
     metadata (title, author, save dates). We read those - the f3d-style result.

   - MODERN files (~2015 onward) are encrypted end to end: no OLE2 header, no
     plaintext streams, ~8.0 bits/byte entropy throughout. SolidWorks' own shell
     extension decrypts to draw the Explorer thumbnail; a browser has no key and
     no documented format, so nothing can be extracted. We identify the file and
     say so plainly, pointing at STEP/STL export for the 3D viewer.

   The actual geometry is proprietary ShapeManager either way and is never
   reconstructed here - export to STEP/STL/3MF for the built-in 3D viewer. */
import { el, row, rowHelp, h3help, fmtBytes, integrityCard, errorCard, blobImg } from '../core/util.js';
import { openCfbf } from '../lib/cfbf.js';
import { dibToBmp, filetimeToDate, matchMagic, latin1, utf16, shannonEntropy } from '../core/binutil.js';
const KIND_LABEL = {
    sldprt: 'SolidWorks part',
    sldasm: 'SolidWorks assembly',
    slddrw: 'SolidWorks drawing',
};
function swLabel(ext) { return KIND_LABEL[(ext || '').toLowerCase()] || 'SolidWorks document'; }
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
// A FILETIME as a readable date, or '' if absurd.
function fmtFiletime(lo, hi) {
    const d = filetimeToDate(lo, hi);
    if (!d || isNaN(d.getTime()) || d.getUTCFullYear() < 1985 || d.getUTCFullYear() > 2100)
        return '';
    return d.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
// Decode the SummaryInformation property set: text fields, save/create dates, and
// the thumbnail (PIDSI_THUMBNAIL, VT_CF). Mirrors the property-table walk used for
// legacy Office (parsers-docs.js oleSummary), extended for FILETIME + VT_CF.
function parseSummary(bytes) {
    const out = { fields: {}, thumb: null };
    if (!bytes || bytes.length < 48)
        return out;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    try {
        if (dv.getUint16(0, true) !== 0xfffe)
            return out;
        const secOff = dv.getUint32(0x2c, true);
        if (secOff + 8 > bytes.length)
            return out;
        const numProps = dv.getUint32(secOff + 4, true);
        if (numProps > 256)
            return out;
        const PID = { 2: 'Title', 3: 'Subject', 4: 'Author', 5: 'Keywords', 6: 'Comments', 8: 'Last saved by', 9: 'Revision', 12: 'Created', 13: 'Last saved' };
        for (let i = 0; i < numProps; i++) {
            const e = secOff + 8 + i * 8;
            if (e + 8 > bytes.length)
                break;
            const pid = dv.getUint32(e, true);
            const off = secOff + dv.getUint32(e + 4, true);
            if (off + 8 > bytes.length)
                continue;
            const type = dv.getUint32(off, true);
            // Thumbnail: VT_CF (71) - a clipboard blob: Size, Format, Data[Size-4].
            if (pid === 17 && type === 71) {
                const size = dv.getUint32(off + 4, true);
                const fmt = dv.getUint32(off + 8, true);
                const dataLen = Math.min(size - 4, bytes.length - (off + 12));
                if (dataLen > 8 && off + 12 + dataLen <= bytes.length) {
                    const data = bytes.subarray(off + 12, off + 12 + dataLen);
                    if (matchMagic(data, PNG_MAGIC))
                        out.thumb = { bytes: data, mime: 'image/png' };
                    else if (fmt === 8 || fmt === 17 || dv.getUint32(off + 12, true) >= 40) {
                        const bmp = dibToBmp(data);
                        if (bmp)
                            out.thumb = { bytes: bmp, mime: 'image/bmp' };
                    }
                }
                continue;
            }
            if (PID[pid] && (type === 30 || type === 31)) { // VT_LPSTR / VT_LPWSTR
                const len = dv.getUint32(off + 4, true);
                if (len <= 0 || len > 4096)
                    continue;
                const val = (type === 31
                    ? utf16(bytes.subarray(off + 8, off + 8 + len * 2))
                    : latin1(bytes.subarray(off + 8, off + 8 + len))).replace(/\0+$/, '').trim();
                if (val && !out.fields[PID[pid]])
                    out.fields[PID[pid]] = val;
            }
            else if (PID[pid] && type === 64) { // VT_FILETIME
                const lo = dv.getUint32(off + 4, true);
                const hi = dv.getUint32(off + 8, true);
                const d = fmtFiletime(lo, hi);
                if (d)
                    out.fields[PID[pid]] = d;
            }
        }
    }
    catch (_) { }
    return out;
}
// Append the geometry note + integrity card, the parts every SolidWorks readout
// ends with regardless of era.
function appendTail(file, resultsEl, encrypted) {
    const note = el('div', { class: 'anr-card' });
    const [nh, nhelp] = h3help('About the geometry', encrypted
        ? 'This is most likely a modern (2015 or newer) SolidWorks file: their contents are encrypted with Dassault Systemes’ proprietary scheme, so neither the model, the metadata nor the preview thumbnail can be read outside SolidWorks.'
        : 'SolidWorks stores its solid model as proprietary Parasolid / ShapeManager geometry, which cannot be rebuilt in the browser.');
    note.appendChild(nh);
    note.appendChild(nhelp);
    note.appendChild(el('p', { class: 'anr-hint', style: 'margin:0;' }, 'To open the actual model, export it from SolidWorks as STEP, STL or 3MF and drop that here for the full 3D viewer.'));
    resultsEl.appendChild(note);
    resultsEl.appendChild(integrityCard(file));
}
export async function renderSolidworks(file, resultsEl) {
    resultsEl.hidden = false; // the results container starts hidden (clearResultsUI)
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    const label = swLabel(ext);
    // OLE2 / CFBF? Older SolidWorks files are; the encrypted modern format is not,
    // so openCfbf returns null (no D0CF11E0 magic) and we take the honest path. It
    // returns null for a file it could not read or follow too, so the start of the file
    // is read here first, to tell those apart.
    let start;
    try {
        start = new Uint8Array(await file.slice(0, 65536).arrayBuffer());
    }
    catch (e) {
        resultsEl.appendChild(errorCard('Could not read this file: ' + (e && e.message)));
        return;
    }
    const cf = await openCfbf(file);
    const card = el('div', { class: 'anr-card' });
    card.appendChild(el('h3', {}, label));
    const t = el('table', { class: 'anr-readout' });
    t.appendChild(row('Software', 'SolidWorks (Dassault Systemes)'));
    t.appendChild(row('Document', label.replace('SolidWorks ', '').replace(/^\w/, (c) => c.toUpperCase())));
    if (!cf) {
        // Encrypted bytes look random (close to 8 bits of information in each).
        const encrypted = !matchMagic(start, OLE2_MAGIC) && shannonEntropy(start) > 7.5;
        t.appendChild(rowHelp('Container', matchMagic(start, OLE2_MAGIC) ? 'Damaged OLE2 document'
            : encrypted ? 'Not an OLE2 document - most likely the encrypted 2015+ format'
                : 'Not a SolidWorks container this page knows', 'The underlying file structure that stores the SolidWorks document. Older versions use OLE2, which can be read here. Versions from 2015 onward encrypt the file, so it can be recognised but not opened.'));
        t.appendChild(row('File size', fmtBytes(file.size)));
        card.appendChild(t);
        resultsEl.appendChild(card);
        appendTail(file, resultsEl, encrypted);
        return;
    }
    // Older OLE2 file: read metadata + preview.
    t.appendChild(rowHelp('Container', 'OLE2 / CFBF v' + cf.version, 'The underlying file structure that stores the SolidWorks document - an OLE2 / Compound File Binary container, the same wrapper older Microsoft Office files use.'));
    const sumStream = cf.readStream((e) => /SummaryInformation$/i.test(e.name) && !/Document/i.test(e.name));
    const sum = sumStream ? parseSummary(sumStream) : { fields: {}, thumb: null };
    for (const [k, v] of Object.entries(sum.fields))
        t.appendChild(row(k, v));
    t.appendChild(rowHelp('Streams', String(cf.entries.filter((e) => e.type === 2).length), 'The number of separate data streams stored inside the file’s OLE2 container. Each stream holds one part of the document - metadata, the preview image, geometry and so on - a bit like files inside a folder.'));
    t.appendChild(row('File size', fmtBytes(file.size)));
    card.appendChild(t);
    resultsEl.appendChild(card);
    // Preview: a dedicated PreviewPNG stream wins; otherwise the SummaryInformation
    // thumbnail (PNG or a reconstructed BMP).
    let preview = null;
    const pngStream = cf.readStream((e) => /Preview.*PNG$/i.test(e.name));
    if (pngStream && matchMagic(pngStream, PNG_MAGIC))
        preview = { bytes: pngStream, mime: 'image/png' };
    else if (sum.thumb)
        preview = sum.thumb;
    if (preview) {
        const pv = el('div', { class: 'anr-card' });
        const [ph, phelp] = h3help('Preview', 'The thumbnail image SolidWorks saved inside the file, so it can be shown without opening the full model.');
        pv.appendChild(ph);
        pv.appendChild(phelp);
        // Cast only: these bytes always come from a File read, never shared memory,
        // so the ArrayBufferLike backing store is an ArrayBuffer in practice.
        const img = blobImg(new Blob([preview.bytes], { type: preview.mime }), {
            alt: label + ' preview', loading: 'lazy',
            style: 'max-width:100%; height:auto; border:1px solid var(--rule); background:var(--surface);',
        });
        // A reconstructed BMP that didn't decode shouldn't leave a broken-image icon.
        img.addEventListener('error', () => pv.remove(), { once: true });
        pv.appendChild(img);
        resultsEl.insertBefore(pv, resultsEl.firstChild);
    }
    appendTail(file, resultsEl, false);
}
//# sourceMappingURL=solidworks.js.map