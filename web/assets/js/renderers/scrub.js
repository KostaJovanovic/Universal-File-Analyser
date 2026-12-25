/* Analyser - metadata scrubber
   Lossless removal of identifying metadata from images. Works by container
   surgery, not re-encoding: we parse the segment/chunk structure and drop only
   the metadata blocks (EXIF, XMP, IPTC, comments), copying every other byte -
   including the pixel/scan data - verbatim. So the output is bit-identical in
   its imagery and colour handling; only the identifying metadata is gone.

   Rendering-critical blocks are deliberately KEPT so the picture looks the same:
   JPEG JFIF/ICC/Adobe segments, PNG colour chunks (iCCP/gAMA/cHRM/sRGB), WebP
   ICCP. GPS lives inside EXIF, so stripping EXIF removes location too. Bytes
   after the primary image's end (JPEG EOI / PNG IEND) are dropped as well - an
   MPO second image, Ultra HDR gain map or Motion Photo MP4 has its own EXIF.

   One EXIF value is rendering-critical too: Orientation, which is how a phone
   photo says it was held sideways. When it asks for a turn, the EXIF block is
   replaced by a minimal one holding that number and nothing else.

   Supported: JPEG, PNG, WebP. Each stripper returns { out, removed, orientation }
   (or null if the bytes don't parse as that format) where `removed` is a list of
   { label, bytes } describing what was cut and `orientation` is the rotation
   value kept in the copy (0 when there is none to keep). */
import { el, fileExt, fmtBytes, wireInfoToggle, crc32Hex } from '../core/util.js';
import { latin1 } from '../core/binutil.js';
import { WALL_PARSE } from '../core/limits.js';
// ---------- the one EXIF value kept ----------
const EXIF_SIG = 'Exif\0\0';
const KEPT_EXIF_LABEL = 'EXIF (all but the rotation)';
// The smallest EXIF (TIFF) block: header, one IFD holding only Orientation, no next IFD.
function orientationTiff(o) {
    return new Uint8Array([0x4D, 0x4D, 0, 0x2A, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, o, 0, 0, 0, 0, 0, 0]);
}
// Where the TIFF data starts in an EXIF payload (some writers put "Exif\0\0" first).
function tiffStart(b, start) {
    return latin1(b.subarray(start, start + 6)) === EXIF_SIG ? start + 6 : start;
}
// The Orientation in b[start, end) when it changes how the picture is shown (2-8), else 0.
function readOrientation(b, start, end) {
    const t = tiffStart(b, start);
    const dv = new DataView(b.buffer, b.byteOffset + t, Math.max(0, end - t));
    if (dv.byteLength < 14)
        return 0;
    const le = dv.getUint16(0) === 0x4949;
    if ((!le && dv.getUint16(0) !== 0x4D4D) || dv.getUint16(2, le) !== 42)
        return 0;
    const ifd = dv.getUint32(4, le);
    if (ifd + 2 > dv.byteLength)
        return 0;
    const count = dv.getUint16(ifd, le);
    for (let k = 0, p = ifd + 2; k < count && p + 12 <= dv.byteLength; k++, p += 12) {
        if (dv.getUint16(p, le) !== 0x0112)
            continue;
        const v = dv.getUint16(p + 2, le) === 3 ? dv.getUint16(p + 8, le) : 0;
        return v >= 2 && v <= 8 ? v : 0;
    }
    return 0;
}
// Is b[start, end) exactly the block orientationTiff() writes?
function isOrientationOnly(b, start, end) {
    const o = readOrientation(b, start, end);
    const t = tiffStart(b, start);
    return o > 0 && end - t === 26 && orientationTiff(o).every((v, k) => b[t + k] === v);
}
// ---------- JPEG ----------
// A JPEG is SOI (FF D8) then a run of marker segments, each FF <marker> <2-byte
// big-endian length> <payload>. SOS (FF DA) is followed by entropy-coded scan
// data, which runs until the next real marker (FF 00 is a stuffed data byte and
// FF D0-D7 are restart markers, both part of the scan). A progressive JPEG has
// several scans with table segments between them, so after each scan we go back
// to walking segments - stripping any APPn/COM found there too - until the EOI
// (FF D9) that ends the primary image. Everything after that EOI is dropped:
// that is where an MPO's second image, an Ultra HDR gain map or a Motion Photo's
// MP4 lives, and each of those carries its own EXIF/GPS.
const JPEG_KEEP_APP = new Set([0xE0, 0xE2, 0xEE]); // APP0 JFIF, APP2 ICC, APP14 Adobe
// Describe what sits after the end of the picture, for the "Removed" list.
function trailerLabel(b, start) {
    const head = latin1(b.subarray(start, start + 64));
    if (head.indexOf('\xFF\xD8\xFF') >= 0)
        return 'Appended image after the picture (second image, gain map or preview)';
    if (head.indexOf('ftyp') >= 0)
        return 'Appended video after the picture (Motion Photo)';
    if (head.indexOf('jumb') >= 0 || head.indexOf('c2pa') >= 0)
        return 'Content Credentials (C2PA) after the picture';
    return 'Data after the end of the picture';
}
// From `p` (first byte after an SOS segment), return the offset of the first
// real marker that ends the entropy-coded data, or b.length if it runs to EOF.
function scanEnd(b, p) {
    const n = b.length;
    while (p + 1 < n) {
        if (b[p] !== 0xFF) {
            p++;
            continue;
        }
        const m = b[p + 1];
        if (m === 0x00 || (m >= 0xD0 && m <= 0xD7)) {
            p += 2;
            continue;
        } // stuffed byte / RSTn
        if (m === 0xFF) {
            p++;
            continue;
        } // fill byte before a marker
        return p;
    }
    return n;
}
function app1Label(bytes, payloadStart) {
    // Identify what an APP1 segment carries from its leading signature.
    const sig = latin1(bytes.subarray(payloadStart, payloadStart + 34));
    if (sig.startsWith('Exif'))
        return 'EXIF';
    if (sig.startsWith('http://ns.adobe.com/xap'))
        return 'XMP';
    if (sig.startsWith('http://ns.adobe.com/xmp'))
        return 'XMP (extension)';
    return 'APP1 metadata';
}
function stripJpeg(b) {
    if (b[0] !== 0xFF || b[1] !== 0xD8)
        return null;
    const keep = [b.subarray(0, 2)]; // SOI
    const removed = [];
    let orientation = 0;
    let i = 2;
    while (i + 1 < b.length) {
        if (b[i] !== 0xFF)
            return null; // not aligned on a marker - refuse rather than corrupt
        let marker = b[i + 1];
        while (marker === 0xFF && i + 2 < b.length) {
            i++;
            marker = b[i + 1];
        } // skip fill bytes
        if (marker === 0xD9) { // EOI - primary image ends here
            keep.push(b.subarray(i, i + 2));
            if (i + 2 < b.length)
                removed.push({ label: trailerLabel(b, i + 2), bytes: b.length - (i + 2) });
            break;
        }
        if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) {
            keep.push(b.subarray(i, i + 2));
            i += 2;
            continue;
        }
        if (i + 3 >= b.length)
            return null;
        const len = (b[i + 2] << 8) | b[i + 3];
        if (len < 2)
            return null;
        const segEnd = i + 2 + len;
        if (segEnd > b.length)
            return null;
        if (marker === 0xDA) { // SOS - keep header + scan data
            const end = scanEnd(b, segEnd);
            keep.push(b.subarray(i, end));
            i = end;
            continue;
        }
        const isApp = marker >= 0xE0 && marker <= 0xEF;
        const isCom = marker === 0xFE;
        // APP2 is kept for its ICC profile, but an MPF index (APP2 "MPF\0") only
        // points at the appended images removed below, so it goes with them.
        const isMpf = marker === 0xE2 && latin1(b.subarray(i + 4, i + 8)) === 'MPF\0';
        const o = marker === 0xE1 && !orientation && latin1(b.subarray(i + 4, i + 10)) === EXIF_SIG ? readOrientation(b, i + 4, segEnd) : 0;
        if (o && isOrientationOnly(b, i + 4, segEnd)) {
            orientation = o;
            keep.push(b.subarray(i, segEnd));
        }
        else if ((isApp && !JPEG_KEEP_APP.has(marker)) || isCom || isMpf) {
            const label = o ? KEPT_EXIF_LABEL
                : isCom ? 'Comment'
                    : isMpf ? 'Multi-picture index (MPF)'
                        : marker === 0xE1 ? app1Label(b, i + 4)
                            : marker === 0xED ? 'IPTC / Photoshop (APP13)'
                                : marker === 0xEB ? 'JUMBF / Content Credentials (APP11)'
                                    : 'APP' + (marker - 0xE0) + ' metadata';
            let bytes = segEnd - i;
            if (o) {
                orientation = o;
                // FF E1, length 34 (itself, "Exif\0\0" and the 26-byte block).
                const seg = assemble([new Uint8Array([0xFF, 0xE1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0]), orientationTiff(o)]);
                keep.push(seg);
                bytes = Math.max(0, bytes - seg.length);
            }
            removed.push({ label, bytes });
        }
        else {
            keep.push(b.subarray(i, segEnd));
        }
        i = segEnd;
    }
    return { out: assemble(keep), removed, orientation };
}
// ---------- PNG ----------
// PNG is an 8-byte signature then length(4 BE) + type(4) + data + CRC(4) chunks.
// Metadata lives in text and timestamp chunks; every colour/rendering chunk is
// kept so the image is unchanged.
const PNG_SIG = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
// caBX is the C2PA (Content Credentials) manifest store, which names the creator,
// the tools used and often a signing identity.
const PNG_DROP = new Set(['tEXt', 'zTXt', 'iTXt', 'eXIf', 'tIME', 'caBX']);
function stripPng(b) {
    for (let k = 0; k < 8; k++)
        if (b[k] !== PNG_SIG[k])
            return null;
    const keep = [b.subarray(0, 8)];
    const removed = [];
    let orientation = 0;
    let i = 8;
    while (i + 8 <= b.length) {
        const len = (b[i] << 24 | b[i + 1] << 16 | b[i + 2] << 8 | b[i + 3]) >>> 0;
        const type = latin1(b.subarray(i + 4, i + 8));
        const chunkEnd = i + 12 + len;
        if (chunkEnd > b.length)
            return null;
        const o = type === 'eXIf' && !orientation ? readOrientation(b, i + 8, i + 8 + len) : 0;
        if (o && isOrientationOnly(b, i + 8, i + 8 + len)) {
            orientation = o;
            keep.push(b.subarray(i, chunkEnd));
        }
        else if (PNG_DROP.has(type)) {
            let label = type;
            let bytes = chunkEnd - i;
            if (o) {
                label = KEPT_EXIF_LABEL;
                orientation = o;
                const body = assemble([new Uint8Array([0x65, 0x58, 0x49, 0x66]), orientationTiff(o)]); // "eXIf" + data, what the CRC covers
                const tail = new Uint8Array(4);
                new DataView(tail.buffer).setUint32(0, parseInt(crc32Hex(body), 16));
                const chunk = assemble([new Uint8Array([0, 0, 0, 26]), body, tail]);
                keep.push(chunk);
                bytes = Math.max(0, bytes - chunk.length);
            }
            else if (type === 'eXIf')
                label = 'EXIF';
            else if (type === 'tIME')
                label = 'Timestamp (tIME)';
            else if (type === 'caBX')
                label = 'Content Credentials (C2PA)';
            else {
                const kw = latin1(b.subarray(i + 8, i + 8 + Math.min(len, 79))).split('\0')[0];
                label = (/xmp/i.test(kw) ? 'XMP' : 'Text') + (kw ? ' (' + kw + ')' : '');
            }
            removed.push({ label, bytes });
        }
        else {
            keep.push(b.subarray(i, chunkEnd));
        }
        if (type === 'IEND') {
            // Nothing after IEND is part of the image - drop it (appended files,
            // Content Credentials or other data tacked on the end).
            if (chunkEnd < b.length)
                removed.push({ label: trailerLabel(b, chunkEnd), bytes: b.length - chunkEnd });
            break;
        }
        i = chunkEnd;
    }
    return { out: assemble(keep), removed, orientation };
}
// ---------- WebP ----------
// RIFF: "RIFF" size(4 LE) "WEBP" then FourCC(4) size(4 LE) data pad(to even).
// Drop the EXIF and XMP chunks; set their presence flags in the VP8X header to
// what is left so the container stays self-consistent. The RIFF size is
// recomputed on assembly.
function stripWebp(b) {
    if (latin1(b.subarray(0, 4)) !== 'RIFF' || latin1(b.subarray(8, 12)) !== 'WEBP')
        return null;
    const removed = [];
    const chunks = [b.subarray(0, 12)]; // the RIFF header, then the kept chunks
    let orientation = 0;
    let vp8xFlagsOff = -1; // where the flags land in the output
    let i = 12;
    while (i + 8 <= b.length) {
        const fourcc = latin1(b.subarray(i, i + 4));
        const size = (b[i + 4] | b[i + 5] << 8 | b[i + 6] << 16 | b[i + 7] * 0x1000000) >>> 0;
        const dataEnd = i + 8 + size;
        const padEnd = dataEnd + (size & 1);
        if (dataEnd > b.length)
            return null;
        const o = fourcc === 'EXIF' && !orientation ? readOrientation(b, i + 8, dataEnd) : 0;
        if (o && isOrientationOnly(b, i + 8, dataEnd)) {
            orientation = o;
            chunks.push(b.subarray(i, padEnd));
        }
        else if (fourcc === 'EXIF' || fourcc === 'XMP ') {
            let bytes = Math.min(padEnd, b.length) - i;
            if (o) {
                orientation = o;
                const chunk = assemble([new Uint8Array([0x45, 0x58, 0x49, 0x46, 26, 0, 0, 0]), orientationTiff(o)]); // "EXIF", size
                chunks.push(chunk);
                bytes = Math.max(0, bytes - chunk.length);
            }
            removed.push({ label: o ? KEPT_EXIF_LABEL : fourcc === 'EXIF' ? 'EXIF' : 'XMP', bytes });
        }
        else {
            if (fourcc === 'VP8X')
                vp8xFlagsOff = chunks.reduce((n, c) => n + c.length, 8); // first payload byte holds the feature flags
            chunks.push(b.subarray(i, padEnd));
        }
        i = padEnd;
    }
    if (!removed.length)
        return { out: b, removed, orientation };
    const out = assemble(chunks);
    new DataView(out.buffer).setUint32(4, out.length - 8, true);
    if (vp8xFlagsOff >= 0)
        out[vp8xFlagsOff] = (out[vp8xFlagsOff] & ~0x0C) | (orientation ? 0x08 : 0); // EXIF 0x08, XMP 0x04
    return { out, removed, orientation };
}
// ---------- shared helpers ----------
// Join byte pieces into one Uint8Array.
function assemble(parts) {
    let total = 0;
    for (const part of parts)
        total += part.length;
    const out = new Uint8Array(total);
    let p = 0;
    for (const part of parts) {
        out.set(part, p);
        p += part.length;
    }
    return out;
}
// Metadata signatures looked for ANYWHERE in the cleaned output, not just in the
// block headers the stripper walks - so a copy of EXIF/XMP/IPTC/C2PA hiding in a
// structure we don't parse still stops the "Verified" line. Long, specific
// strings, so compressed pixel data can't plausibly match by chance. ICC is kept
// on purpose and isn't listed.
const LEFTOVER_SIGS = [
    ['EXIF', EXIF_SIG],
    ['XMP', '<x:xmpmeta'],
    ['XMP', 'http://ns.adobe.com/xap/1.0/'],
    ['IPTC', 'Photoshop 3.0\0'],
    ['C2PA', 'c2pa.claim'],
];
function findLatin1(b, needle, from = 0) {
    const n0 = needle.charCodeAt(0), nl = needle.length;
    outer: for (let i = b.indexOf(n0, from); i >= 0 && i + nl <= b.length; i = b.indexOf(n0, i + 1)) {
        for (let k = 1; k < nl; k++)
            if (b[i + k] !== needle.charCodeAt(k))
                continue outer;
        return i;
    }
    return -1;
}
// Names of the metadata kinds whose signature still appears in `b` (deduplicated).
// The rotation-only EXIF block the strippers keep is not counted.
function leftoverMetadata(b) {
    const found = new Set();
    for (const [name, sig] of LEFTOVER_SIGS) {
        let at = findLatin1(b, sig);
        while (at >= 0 && sig === EXIF_SIG && isOrientationOnly(b, at, Math.min(at + 32, b.length)))
            at = findLatin1(b, sig, at + 1);
        if (at >= 0)
            found.add(name);
    }
    return [...found];
}
const STRIPPERS = { jpeg: stripJpeg, png: stripPng, webp: stripWebp };
// Pick a stripper from the magic bytes (trust the bytes, not the extension).
function detectFormat(b) {
    if (b[0] === 0xFF && b[1] === 0xD8)
        return 'jpeg';
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47)
        return 'png';
    if (latin1(b.subarray(0, 4)) === 'RIFF' && latin1(b.subarray(8, 12)) === 'WEBP')
        return 'webp';
    return null;
}
export function scrubSupportsImage(file) {
    const ext = fileExt(file.name);
    const type = file.type || '';
    return /^(jpe?g|jpe|png|webp)$/i.test(ext) || /^image\/(jpeg|png|webp)$/i.test(type);
}
// Strip metadata from an image File; returns { out:Uint8Array, removed, orientation, format }
// or null if the bytes don't parse as a supported image.
export async function stripImage(file) {
    if (file.size > WALL_PARSE)
        throw new Error('too large to strip in memory');
    const b = new Uint8Array(await file.arrayBuffer());
    const format = detectFormat(b);
    if (!format)
        return null;
    const res = STRIPPERS[format](b);
    if (!res)
        return null;
    return { ...res, format };
}
// ---------- UI ----------
// Appends a "Remove metadata" control to an existing card (the photo Metadata
// card). On click it strips, lists what was removed, re-scans the output to
// confirm nothing remains, and offers the clean copy for download.
const SCRUB_HELP = 'Removes identifying information (EXIF, GPS location, XMP, IPTC, Content Credentials and comments) by cutting out only those parts of the file. Anything stored after the end of the picture - a second image, a Motion Photo video clip, an HDR gain map - is removed too, since it carries its own copy of the same details. ' +
    'The main image and its colour profile are copied across untouched, so the picture itself does not change. The cleaned copy is made here on your device and never uploaded. Colour-management data (ICC) is kept so the image still looks the same. If the photo relies on the EXIF rotation setting to display the right way up, that one number is kept and everything else in the EXIF is removed.';
export function attachImageScrub(file, cardEl) {
    if (!scrubSupportsImage(file))
        return;
    const wrap = el('div', { class: 'anr-scrub', style: 'margin-top:14px;' });
    const titleRow = el('div', { style: 'display:flex; align-items:center; gap:6px; margin-bottom:8px;' });
    titleRow.appendChild(el('span', { class: 'anr-readout-section', style: 'margin:0;' }, 'Remove metadata'));
    const infoBtn = el('button', { type: 'button', class: 'anr-info-btn', title: 'Info' }, '[?]');
    const help = el('div', { class: 'anr-info-panel is-hidden', html: SCRUB_HELP });
    wireInfoToggle(infoBtn, help);
    titleRow.appendChild(infoBtn);
    wrap.appendChild(titleRow);
    wrap.appendChild(help);
    const btn = el('button', { type: 'button', class: 'anr-btn' }, 'Strip metadata & download clean copy');
    const out = el('div', { style: 'margin-top:10px;' });
    wrap.appendChild(btn);
    wrap.appendChild(out);
    let lastUrl = '';
    btn.addEventListener('click', async () => {
        btn.disabled = true;
        out.textContent = '';
        if (lastUrl) {
            URL.revokeObjectURL(lastUrl);
            lastUrl = '';
        }
        let res;
        try {
            res = await stripImage(file);
        }
        catch (e) {
            out.appendChild(el('div', { class: 'anr-info' }, 'Could not read the file to strip it.'));
            btn.disabled = false;
            return;
        }
        if (!res) {
            out.appendChild(el('div', { class: 'anr-info' }, 'This image could not be safely parsed for stripping, so nothing was changed.'));
            btn.disabled = false;
            return;
        }
        if (!res.removed.length) {
            const still = leftoverMetadata(res.out);
            out.appendChild(el('div', { class: 'anr-info' }, still.length
                ? 'No removable metadata blocks found, but the file still contains ' + still.join(', ') + ' data somewhere this tool cannot safely cut out, so nothing was changed.'
                : res.orientation ? 'No removable metadata found. The only EXIF value left is the rotation setting, which the picture needs to display the right way up.'
                    : 'No removable metadata found - this file is already clean.'));
            btn.disabled = false;
            return;
        }
        // Removed-items summary.
        const tbl = el('table', { class: 'anr-readout' });
        let totalRemoved = 0;
        for (const r of res.removed) {
            totalRemoved += r.bytes;
            tbl.appendChild(el('tr', {}, [el('th', {}, r.label), el('td', {}, fmtBytes(r.bytes))]));
        }
        out.appendChild(el('div', { class: 'anr-readout-section', style: 'margin-top:0;' }, 'Removed'));
        out.appendChild(tbl);
        if (res.orientation)
            out.appendChild(el('p', { class: 'anr-hint', style: 'margin-top:8px;' }, 'Kept: the rotation setting (EXIF Orientation ' + res.orientation + '), so the picture still displays the right way up.'));
        // Re-scan the output to confirm no metadata remains: the block structure
        // (the stripper finds nothing left to cut) AND the whole byte stream (no
        // EXIF/XMP/IPTC/C2PA signature anywhere, including places we don't parse).
        const verify = STRIPPERS[res.format](res.out);
        const leftover = leftoverMetadata(res.out);
        const clean = verify && verify.removed.length === 0 && leftover.length === 0;
        out.appendChild(el('p', { class: 'anr-hint', style: 'margin-top:8px;' }, clean
            ? '✓ Verified - re-scanned the whole clean copy and found no ' + (res.orientation ? 'metadata other than the rotation setting. ' : 'remaining metadata. ') + fmtBytes(totalRemoved) + ' removed; pixels unchanged.'
            : 'Stripped ' + fmtBytes(totalRemoved) + ', but a re-scan still sees metadata' +
                (leftover.length ? ' (' + leftover.join(', ') + ')' : '') + ' - the file may use an unusual structure.'));
        const cleanName = (file.name || 'image').replace(/(\.[^.]+)?$/, (m) => '-clean' + (m || ''));
        const blob = new Blob([res.out], { type: file.type || 'application/octet-stream' });
        // The URL stays valid until the next strip replaces this link, so the
        // download can be clicked more than once (it used to be revoked 2 s after
        // the first click, which broke a second try).
        const url = lastUrl = URL.createObjectURL(blob);
        const dl = el('a', { class: 'anr-btn anr-btn--cta', href: url, download: cleanName, style: 'margin-top:10px;' }, 'Download clean copy (' + fmtBytes(res.out.length) + ')');
        out.appendChild(dl);
        btn.disabled = false;
    });
    cardEl.appendChild(wrap);
}
//# sourceMappingURL=scrub.js.map