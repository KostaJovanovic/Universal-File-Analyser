/* Analyser - lazy parser chunk: science / medical / engineering / simulation.

   Loaded on demand by renderProprietary() when a file whose FORMATS entry has
   `chunk: 'sci'` is opened. Each entry in PARSERS is `({head, file, ext}) =>
   rows` where `rows` is a plain object of label->value pairs, optionally
   carrying `_sections: [{title, node, open?}]` for collapsible blocks and
   `_previewNode` for a decoded preview. Return null to fall back to the generic
   identification card. Dependency-free: only the shared toolkit. */
import { fmtBytes, preBlock, readSlice, readText } from '../core/util.js';
import { Reader, ascii, findBytes, matchMagic, startsWithAscii, latin1, gunzip } from '../core/binutil.js';
import { SCI_FRAME_MAX, NIFTI_READ_MAX, NIFTI_SLICE_MAX, PARSE_TEXT_MAX } from '../core/limits.js';
import { canvasFromRGBA, tarStr } from './parser-util.js';
// A fixed-width ASCII field, up to its first NUL.
function nulStr(b, off, len) {
    return new Reader(b.subarray(off, off + len), true).cstr().trim();
}
// ---------- pixel preview helpers ----------
// Pack a grayscale Float64/typed array (length w*h) into RGBA using a window/level.
// `lo`/`hi` map to 0/255; values are clamped. `invert` flips (MONOCHROME1).
function grayToRGBA(samples, w, h, lo, hi, invert) {
    const px = w * h;
    const rgba = new Uint8ClampedArray(px * 4);
    const span = (hi - lo) || 1;
    for (let i = 0; i < px; i++) {
        let v = ((samples[i] - lo) / span) * 255;
        if (v < 0)
            v = 0;
        else if (v > 255)
            v = 255;
        if (invert)
            v = 255 - v;
        const d = i * 4;
        rgba[d] = rgba[d + 1] = rgba[d + 2] = v;
        rgba[d + 3] = 255;
    }
    return rgba;
}
// Robust low/high bounds via a 0.5 / 99.5 percentile stretch over a sample.
function percentileBounds(samples, count, loP = 0.005, hiP = 0.995) {
    const n = Math.min(count, samples.length);
    if (n <= 0)
        return [0, 1];
    // Sample up to ~50k values to keep the sort cheap on big volumes.
    const step = Math.max(1, Math.floor(n / 50000));
    const vals = [];
    for (let i = 0; i < n; i += step) {
        const v = samples[i];
        if (Number.isFinite(v))
            vals.push(v);
    }
    if (!vals.length)
        return [0, 1];
    vals.sort((a, b) => a - b);
    let lo = vals[Math.floor(vals.length * loP)];
    let hi = vals[Math.floor(vals.length * hiP)];
    if (!(hi > lo)) {
        lo = vals[0];
        hi = vals[vals.length - 1];
    }
    if (!(hi > lo))
        hi = lo + 1;
    return [lo, hi];
}
// ============================================================================
// DICOM (.dcm / .dicom)
// ============================================================================
// Minimal VR dictionary for the few elements we surface. (group,element) hex.
const DICOM_TAGS = {
    '00080020': 'StudyDate',
    '00080060': 'Modality',
    '00080070': 'Manufacturer',
    '00080090': 'ReferringPhysician', // patient-adjacent, redactable
    '00081030': 'StudyDescription',
    '00100010': 'PatientName', // redactable
    '00100020': 'PatientID', // redactable (presence only)
    '00100030': 'PatientBirthDate', // redactable
    '00100040': 'PatientSex', // redactable
    '00020010': 'TransferSyntaxUID',
    '00280002': 'SamplesPerPixel',
    '00280004': 'PhotometricInterpretation',
    '00280010': 'Rows',
    '00280011': 'Columns',
    '00280100': 'BitsAllocated',
    '00280101': 'BitsStored',
    '00280103': 'PixelRepresentation', // 0 = unsigned, 1 = signed (two's complement)
    '00281050': 'WindowCenter',
    '00281051': 'WindowWidth',
    '00281052': 'RescaleIntercept',
    '00281053': 'RescaleSlope',
    '00280006': 'PlanarConfiguration',
};
// VRs that store length as a 4-byte field (explicit VR, with a 2-byte reserved).
const DICOM_VR_LONG = new Set(['OB', 'OW', 'OF', 'OD', 'OL', 'SQ', 'UT', 'UN', 'UC', 'UR']);
const TRANSFER_SYNTAX = {
    '1.2.840.10008.1.2': 'Implicit VR Little Endian',
    '1.2.840.10008.1.2.1': 'Explicit VR Little Endian',
    '1.2.840.10008.1.2.1.99': 'Deflated Explicit VR Little Endian',
    '1.2.840.10008.1.2.2': 'Explicit VR Big Endian',
    '1.2.840.10008.1.2.4.50': 'JPEG Baseline (lossy)',
    '1.2.840.10008.1.2.4.57': 'JPEG Lossless',
    '1.2.840.10008.1.2.4.70': 'JPEG Lossless (SV1)',
    '1.2.840.10008.1.2.4.80': 'JPEG-LS Lossless',
    '1.2.840.10008.1.2.4.90': 'JPEG 2000 Lossless',
    '1.2.840.10008.1.2.4.91': 'JPEG 2000',
    '1.2.840.10008.1.2.5': 'RLE Lossless',
};
// Walk past an undefined-length element whose value starts at `p`: items
// (FFFE,E000), item delimiters (FFFE,E00D) and the sequence delimiter
// (FFFE,E0DD) carry no VR in any transfer syntax. Every undefined-length
// container opens a level and every delimiter closes one. Returns the offset
// just past the closing sequence delimiter, or -1 if the buffer runs out.
function skipDicomUndefined(buf, dv, p, explicit, little) {
    let depth = 1;
    let guard = 0;
    while (p + 8 <= buf.length && guard++ < 1_000_000) {
        const g = dv.getUint16(p, little), e = dv.getUint16(p + 2, little);
        if (g === 0xfffe) {
            const l = dv.getUint32(p + 4, little);
            p += 8;
            if (e === 0xe000) {
                if (l === 0xffffffff)
                    depth++;
                else
                    p += l;
            }
            else if (e === 0xe00d || e === 0xe0dd)
                depth--;
            if (depth === 0)
                return p;
            continue;
        }
        p += 4;
        let l;
        if (explicit) {
            const vr = String.fromCharCode(buf[p], buf[p + 1]);
            p += 2;
            if (DICOM_VR_LONG.has(vr)) {
                p += 2;
                l = dv.getUint32(p, little);
                p += 4;
            }
            else {
                l = dv.getUint16(p, little);
                p += 2;
            }
        }
        else {
            l = dv.getUint32(p, little);
            p += 4;
        }
        if (l === 0xffffffff)
            depth++;
        else
            p += l;
    }
    return -1;
}
async function parseDicom(file) {
    const buf = await readSlice(file, 0, Math.min(file.size, 1_000_000));
    if (buf.length < 132)
        return null;
    if (!(buf[128] === 0x44 && buf[129] === 0x49 && buf[130] === 0x43 && buf[131] === 0x4d))
        return null; // "DICM"
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const found = {};
    // Meta header (group 0002) is always Explicit VR Little Endian. After it we
    // honour the negotiated transfer syntax for endianness/VR style.
    let pos = 132;
    let explicit = true; // explicit VR
    let little = true;
    let metaEnd = Infinity; // switch after group 0002
    let pixelDataOffset = -1; // file offset of (7FE0,0010) value
    let datasetLittle = true; // endianness of the dataset (post-meta)
    try {
        while (pos + 8 <= buf.length) {
            if (pos >= metaEnd) {
                // Determine dataset encoding from the transfer syntax we captured.
                const ts = found.TransferSyntaxUID;
                if (ts === '1.2.840.10008.1.2') {
                    explicit = false;
                    little = true;
                }
                else if (ts === '1.2.840.10008.1.2.2') {
                    explicit = true;
                    little = false;
                }
                else {
                    explicit = true;
                    little = true;
                }
                datasetLittle = little;
                metaEnd = Infinity; // only switch once
            }
            const group = dv.getUint16(pos, little);
            const elem = dv.getUint16(pos + 2, little);
            pos += 4;
            const inMeta = group === 0x0002;
            const useExplicit = inMeta ? true : explicit;
            const useLittle = inMeta ? true : little;
            let vr = '', len = 0;
            if (useExplicit) {
                vr = String.fromCharCode(buf[pos], buf[pos + 1]);
                pos += 2;
                if (DICOM_VR_LONG.has(vr)) {
                    pos += 2; // reserved
                    len = dv.getUint32(pos, useLittle);
                    pos += 4;
                }
                else {
                    len = dv.getUint16(pos, useLittle);
                    pos += 2;
                }
            }
            else {
                len = dv.getUint32(pos, useLittle);
                pos += 4;
            }
            // When group 0002 length tag (0002,0000) is read, find where meta ends.
            const tag = group.toString(16).padStart(4, '0') + elem.toString(16).padStart(4, '0');
            if (tag === '00020000' && len === 4 && pos + 4 <= buf.length) {
                const groupLen = dv.getUint32(pos, useLittle);
                metaEnd = pos + 4 + groupLen;
            }
            if (len === 0xffffffff) {
                // Undefined-length pixel data is encapsulated (compressed): stop there.
                if (group === 0x7fe0 && elem === 0x0010)
                    break;
                // An undefined-length SQ (or UN) is closed by delimiters, not a length:
                // step over its items so the elements after it are still read. Nested
                // content (icon images carry their own Rows/Columns) is skipped, not read.
                const after = skipDicomUndefined(buf, dv, pos, vr === 'UN' ? false : useExplicit, useLittle);
                if (after < 0)
                    break;
                pos = after;
                continue;
            }
            // Pixel data (7FE0,0010): record where its value starts in the file and
            // stop. Before the bounds check, as it usually runs past this 1 MB head.
            if (group === 0x7fe0 && elem === 0x0010) {
                pixelDataOffset = pos;
                break;
            }
            if (pos + len > buf.length + 4)
                break;
            const want = DICOM_TAGS[tag];
            if (want) {
                if (want === 'Rows' || want === 'Columns' || want === 'BitsAllocated' ||
                    want === 'BitsStored' || want === 'SamplesPerPixel' ||
                    want === 'PixelRepresentation' || want === 'PlanarConfiguration') {
                    if (len >= 2)
                        found[want] = dv.getUint16(pos, useLittle);
                }
                else {
                    const raw = ascii(buf, pos, Math.min(len, 96)).trim();
                    found[want] = raw;
                }
            }
            pos += len;
            if (pos <= 0)
                break;
        }
    }
    catch (_) { /* partial parse is fine */ }
    const out = { 'Format': 'DICOM medical image' };
    if (found.Modality)
        out['Modality'] = found.Modality;
    if (found.StudyDescription)
        out['Study description'] = found.StudyDescription;
    if (found.StudyDate)
        out['Study date'] = found.StudyDate;
    if (found.Manufacturer)
        out['Manufacturer'] = found.Manufacturer;
    if (found.Rows != null && found.Columns != null)
        out['Image size'] = found.Columns + ' × ' + found.Rows;
    else {
        if (found.Rows != null)
            out['Rows'] = found.Rows;
        if (found.Columns != null)
            out['Columns'] = found.Columns;
    }
    if (found.BitsAllocated != null)
        out['Bits allocated'] = found.BitsAllocated + (found.BitsStored != null ? ' (' + found.BitsStored + ' stored)' : '');
    if (found.SamplesPerPixel != null)
        out['Samples per pixel'] = found.SamplesPerPixel;
    if (found.PhotometricInterpretation)
        out['Photometric'] = found.PhotometricInterpretation;
    if (found.TransferSyntaxUID) {
        const ts = found.TransferSyntaxUID;
        out['Transfer syntax'] = (TRANSFER_SYNTAX[ts] || 'unknown') + ' (' + ts + ')';
    }
    // Patient fields: redacted, presence only.
    const pii = [];
    if (found.PatientName)
        pii.push('name');
    if (found.PatientID != null && found.PatientID !== '')
        pii.push('ID');
    if (found.PatientBirthDate)
        pii.push('birth date');
    if (found.PatientSex)
        pii.push('sex');
    if (pii.length)
        out['⚠ Patient data present'] = pii.join(', ') + ' (redacted)';
    // ---- pixel preview (uncompressed transfer syntaxes only) ----
    const tsClean = found.TransferSyntaxUID || '';
    const uncompressed = tsClean === '' || tsClean === '1.2.840.10008.1.2' ||
        tsClean === '1.2.840.10008.1.2.1' || tsClean === '1.2.840.10008.1.2.2';
    if (!uncompressed) {
        out['Pixel data'] = 'compressed (' + (TRANSFER_SYNTAX[tsClean] || tsClean) + ') - not rendered';
    }
    else {
        out['Pixel data'] = 'uncompressed';
        try {
            const node = await renderDicomPreview(file, found, {
                offset: pixelDataOffset, little: datasetLittle,
            });
            if (node)
                out._previewNode = node;
        }
        catch (_) { /* fall back to metadata only */ }
    }
    return out;
}
// Decode the first frame of an uncompressed DICOM image to a <canvas>.
async function renderDicomPreview(file, found, px) {
    const cols = found.Columns | 0, rows = found.Rows | 0;
    if (!cols || !rows || cols > 20000 || rows > 20000)
        return null;
    if (px.offset < 0 || px.offset > file.size)
        return null;
    const bits = found.BitsAllocated || 8;
    if (bits !== 8 && bits !== 16)
        return null;
    const spp = found.SamplesPerPixel || 1;
    const photo = (found.PhotometricInterpretation || '').toUpperCase();
    const rgb = spp === 3 || photo.startsWith('RGB') || photo.startsWith('YBR');
    // YBR_FULL is full-range YCbCr, converted below. The other YBR_* forms are
    // chroma-subsampled (a different frame layout) or only valid compressed.
    const ybrFull = photo === 'YBR_FULL';
    if (photo.startsWith('YBR') && !ybrFull)
        return null;
    const signed = found.PixelRepresentation === 1;
    const invert = photo === 'MONOCHROME1';
    const bytesPerSample = bits >> 3;
    const frameSamples = cols * rows * (rgb ? 3 : 1);
    const frameBytes = frameSamples * bytesPerSample;
    // Cap memory: only ever read/decode one frame, and bail on absurd sizes.
    if (frameBytes <= 0 || frameBytes > SCI_FRAME_MAX)
        return null;
    const buf = await readSlice(file, px.offset, frameBytes);
    if (buf.length < frameBytes)
        return null;
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const little = px.little;
    if (rgb) {
        // 8-bit RGB (planar config 0 = interleaved). Most uncompressed RGB is 8-bit.
        const planar = found.PlanarConfiguration === 1;
        const rgba = new Uint8ClampedArray(cols * rows * 4);
        const plane = cols * rows;
        for (let i = 0; i < plane; i++) {
            let r, g, b;
            if (bytesPerSample === 1) {
                if (planar) {
                    r = buf[i];
                    g = buf[plane + i];
                    b = buf[2 * plane + i];
                }
                else {
                    r = buf[i * 3];
                    g = buf[i * 3 + 1];
                    b = buf[i * 3 + 2];
                }
            }
            else {
                if (planar) {
                    r = dv.getUint16(i * 2, little) >> 8;
                    g = dv.getUint16((plane + i) * 2, little) >> 8;
                    b = dv.getUint16((2 * plane + i) * 2, little) >> 8;
                }
                else {
                    r = dv.getUint16(i * 6, little) >> 8;
                    g = dv.getUint16(i * 6 + 2, little) >> 8;
                    b = dv.getUint16(i * 6 + 4, little) >> 8;
                }
            }
            const d = i * 4;
            if (ybrFull) { // r/g/b hold Y/Cb/Cr here
                const y = r, cb = g - 128, cr = b - 128;
                r = y + 1.402 * cr;
                g = y - 0.344136 * cb - 0.714136 * cr;
                b = y + 1.772 * cb;
            }
            rgba[d] = r;
            rgba[d + 1] = g;
            rgba[d + 2] = b;
            rgba[d + 3] = 255;
        }
        return canvasFromRGBA(rgba, cols, rows, cols + ' × ' + rows + (ybrFull ? ' RGB (from YBR_FULL)' : ' RGB') + ', first frame');
    }
    // Grayscale: read samples into a typed array, apply rescale slope/intercept.
    const n = cols * rows;
    const samples = new Float64Array(n);
    const slope = parseFloat(found.RescaleSlope) || 1;
    const intercept = parseFloat(found.RescaleIntercept) || 0;
    for (let i = 0; i < n; i++) {
        let v;
        if (bytesPerSample === 1)
            v = signed ? (buf[i] << 24 >> 24) : buf[i];
        else
            v = signed ? dv.getInt16(i * 2, little) : dv.getUint16(i * 2, little);
        samples[i] = v * slope + intercept;
    }
    // Window/level: prefer the stored WindowCenter/WindowWidth, else min/max.
    let lo, hi, src;
    const wc = parseFloat((found.WindowCenter || '').split('\\')[0]);
    const ww = parseFloat((found.WindowWidth || '').split('\\')[0]);
    if (Number.isFinite(wc) && Number.isFinite(ww) && ww > 0) {
        lo = wc - ww / 2;
        hi = wc + ww / 2;
        src = 'W/L ' + wc + '/' + ww;
    }
    else {
        let mn = Infinity, mx = -Infinity;
        for (let i = 0; i < n; i++) {
            const v = samples[i];
            if (v < mn)
                mn = v;
            if (v > mx)
                mx = v;
        }
        lo = mn;
        hi = mx > mn ? mx : mn + 1;
        src = 'auto min/max';
    }
    const rgba = grayToRGBA(samples, cols, rows, lo, hi, invert);
    const cap = cols + ' × ' + rows + ' grayscale, first frame (' + src + (invert ? ', inverted' : '') + ')';
    return canvasFromRGBA(rgba, cols, rows, cap);
}
// ============================================================================
// FIT (.fit) - Garmin / ANT. Disambiguated from FITS via SIMPLE sniff.
// ============================================================================
function parseFit(head, file) {
    // FITS astronomy files reuse .fit; their header begins "SIMPLE  =".
    if (startsWithAscii(head, 'SIMPLE') && /^SIMPLE\s*=/.test(ascii(head, 0, 16))) {
        return parseFits(head, file);
    }
    if (head.length < 12)
        return null;
    const r = new Reader(head, true);
    const headerSize = r.u8();
    if (headerSize < 12 || headerSize > 14)
        return null;
    const protocol = r.u8();
    const profile = r.u16();
    const dataSize = r.u32();
    const magic = ascii(head, 8, 4);
    if (magic !== '.FIT')
        return null;
    let headerCrc = null;
    if (headerSize >= 14)
        headerCrc = r.u16At(12);
    const out = {
        'Format': 'FIT activity file (Garmin/ANT)',
        'Header size': headerSize + ' bytes',
        'Protocol version': (protocol >> 4) + '.' + (protocol & 0x0f),
        'Profile version': (profile / 100).toFixed(2),
        'Data records size': fmtBytes(dataSize),
    };
    if (headerCrc != null)
        out['Header CRC'] = '0x' + headerCrc.toString(16).padStart(4, '0');
    out['Note'] = 'The track, heart rate and power records are not read';
    return out;
}
// ============================================================================
// FITS (.fits / .fts / .fit-as-FITS) - 2880-byte header cards.
// ============================================================================
function fitsCards(buf) {
    // Cards are 80-byte fixed records of "KEYWORD = value / comment".
    const cards = {};
    const limit = Math.min(buf.length, 2880 * 36);
    for (let off = 0; off + 80 <= limit; off += 80) {
        const card = ascii(buf, off, 80);
        const key = card.slice(0, 8).trim();
        if (key === 'END')
            break;
        if (!key)
            continue;
        if (card[8] === '=') {
            const rest = card.slice(10);
            let val;
            const q = rest.match(/^\s*'((?:[^']|'')*)'/);
            if (q)
                val = q[1].replace(/''/g, "'").trim(); // quoted string: '/' inside is not a comment
            else
                val = rest.split('/')[0].trim();
            if (!(key in cards))
                cards[key] = val;
        }
    }
    return cards;
}
// Byte length of the primary header (padded to the next 2880 block), or -1.
function fitsHeaderBytes(head) {
    const limit = Math.min(head.length, 2880 * 36);
    for (let off = 0; off + 80 <= limit; off += 80) {
        if (ascii(head, off, 8).trim() === 'END') {
            return Math.ceil((off + 80) / 2880) * 2880;
        }
    }
    return -1;
}
async function parseFits(head, file) {
    if (!startsWithAscii(head, 'SIMPLE'))
        return null;
    // A header can run to many 2880-byte blocks; when END is not in the head we
    // were handed, read up to 36 blocks so the cards and the data offset are found.
    if (fitsHeaderBytes(head) < 0 && file.size > head.length)
        head = await readSlice(file, 0, 2880 * 36);
    const c = fitsCards(head);
    if (!('SIMPLE' in c))
        return null;
    const out = { 'Format': 'FITS (Flexible Image Transport System)' };
    out['SIMPLE'] = c.SIMPLE;
    if (c.BITPIX) {
        const map = { 8: 'uint8', 16: 'int16', 32: 'int32', 64: 'int64', '-32': 'float32', '-64': 'float64' };
        out['BITPIX'] = c.BITPIX + (map[c.BITPIX] ? ' (' + map[c.BITPIX] + ')' : '');
    }
    const naxis = Math.min(999, parseInt(c.NAXIS || '0', 10)); // FITS allows at most 999
    if (c.NAXIS) {
        const dims = [];
        for (let i = 1; i <= naxis; i++)
            if (c['NAXIS' + i])
                dims.push(c['NAXIS' + i]);
        out['Axes'] = naxis + (dims.length ? ' (' + dims.join(' × ') + ')' : '');
    }
    if (c.OBJECT)
        out['Object'] = c.OBJECT;
    if (c.TELESCOP)
        out['Telescope'] = c.TELESCOP;
    if (c.INSTRUME)
        out['Instrument'] = c.INSTRUME;
    if (c['DATE-OBS'])
        out['Date observed'] = c['DATE-OBS'];
    if (c.EXPTIME)
        out['Exposure time'] = c.EXPTIME + ' s';
    // ---- primary-HDU 2-D image preview (big-endian per FITS spec) ----
    const bitpix = parseInt(c.BITPIX || '0', 10);
    const nx = parseInt(c.NAXIS1 || '0', 10);
    const ny = parseInt(c.NAXIS2 || '0', 10);
    const bzero = c.BZERO != null ? parseFloat(c.BZERO) : 0;
    const bscale = c.BSCALE != null ? parseFloat(c.BSCALE) : 1;
    const FITS_BPV = { 8: 1, 16: 2, 32: 4, '-32': 4, 64: 8, '-64': 8 };
    const bpv = FITS_BPV[bitpix];
    const hdrBytes = fitsHeaderBytes(head);
    if (bpv && naxis >= 2 && nx > 0 && ny > 0 && nx <= 16384 && ny <= 16384 && hdrBytes > 0) {
        out['Pixel data'] = 'uncompressed primary image';
        try {
            const node = await renderFitsImage(file, {
                nx, ny, bitpix, bpv, bzero: Number.isFinite(bzero) ? bzero : 0,
                bscale: Number.isFinite(bscale) && bscale !== 0 ? bscale : 1, dataOffset: hdrBytes,
            });
            if (node)
                out._previewNode = node;
        }
        catch (_) { /* metadata only */ }
    }
    else {
        out['Pixel data'] = 'not rendered (no 2-D primary image or unsupported BITPIX)';
    }
    return out;
}
async function renderFitsImage(file, h) {
    const px = h.nx * h.ny;
    const dataBytes = px * h.bpv;
    if (dataBytes <= 0 || dataBytes > SCI_FRAME_MAX)
        return null;
    if (h.dataOffset + dataBytes > file.size)
        return null;
    const buf = await readSlice(file, h.dataOffset, dataBytes);
    if (buf.length < dataBytes)
        return null;
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const samples = new Float64Array(px);
    const read = (() => {
        switch (h.bitpix) {
            case 8: return (o) => dv.getUint8(o);
            case 16: return (o) => dv.getInt16(o, false);
            case 32: return (o) => dv.getInt32(o, false);
            case 64: return (o) => Number(dv.getBigInt64(o, false));
            case -32: return (o) => dv.getFloat32(o, false);
            default: return (o) => dv.getFloat64(o, false); // -64
        }
    })();
    for (let i = 0; i < px; i++)
        samples[i] = read(i * h.bpv) * h.bscale + h.bzero;
    const [lo, hi] = percentileBounds(samples, px);
    // FITS images are stored bottom-up (first row = bottom); flip vertically.
    const rgba = grayToRGBA(samples, h.nx, h.ny, lo, hi, false);
    const flipped = new Uint8ClampedArray(rgba.length);
    const rowBytes = h.nx * 4;
    for (let y = 0; y < h.ny; y++) {
        const src = y * rowBytes;
        const dst = (h.ny - 1 - y) * rowBytes;
        flipped.set(rgba.subarray(src, src + rowBytes), dst);
    }
    return canvasFromRGBA(flipped, h.nx, h.ny, h.nx + ' × ' + h.ny + ' primary HDU (percentile stretch)');
}
// ============================================================================
// TCX (.tcx) - Training Center XML
// ============================================================================
async function parseTcx(file) {
    const text = await readText(file, PARSE_TEXT_MAX);
    if (!text || !/<TrainingCenterDatabase|<Activities|<Activity\b/.test(text))
        return null;
    const sport = (text.match(/<Activity[^>]*\bSport="([^"]+)"/i) || [])[1];
    const laps = (text.match(/<Lap\b/gi) || []).length;
    const trackpoints = (text.match(/<Trackpoint\b/gi) || []).length;
    // Lap totals only: every trackpoint also carries a DistanceMeters, and that
    // one is cumulative.
    const lapText = text.replace(/<Track\b[\s\S]*?(?:<\/Track>|$)/gi, '');
    const sum = (re) => {
        let total = 0, any = false;
        for (const m of lapText.matchAll(re)) {
            const v = parseFloat(m[1]);
            if (!isNaN(v)) {
                total += v;
                any = true;
            }
        }
        return any ? total : null;
    };
    const dist = sum(/<DistanceMeters>([\d.]+)<\/DistanceMeters>/gi);
    const time = sum(/<TotalTimeSeconds>([\d.]+)<\/TotalTimeSeconds>/gi);
    const cals = sum(/<Calories>(\d+)<\/Calories>/gi);
    const range = (re) => {
        let lo = Infinity, hi = -Infinity, any = false;
        for (const m of text.matchAll(re)) {
            const v = parseFloat(m[1]);
            if (!isNaN(v)) {
                lo = Math.min(lo, v);
                hi = Math.max(hi, v);
                any = true;
            }
        }
        return any ? [lo, hi] : null;
    };
    const hr = range(/<HeartRateBpm>(?:[^<]*<Value>)?\s*(\d+)\s*</gi);
    const cad = range(/<Cadence>(\d+)<\/Cadence>/gi);
    const out = { 'Format': 'Training Center XML (TCX)' };
    if (sport)
        out['Sport'] = sport;
    out['Laps'] = laps;
    out['Trackpoints'] = trackpoints.toLocaleString();
    if (dist != null)
        out['Total distance'] = (dist / 1000).toFixed(2) + ' km';
    if (time != null) {
        const s = Math.round(time);
        out['Total time'] = Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm ' + (s % 60) + 's';
    }
    if (cals != null)
        out['Calories'] = cals.toLocaleString();
    if (hr)
        out['Heart rate'] = hr[0] + '–' + hr[1] + ' bpm';
    if (cad)
        out['Cadence'] = cad[0] + '–' + cad[1];
    out['Note'] = 'The GPS track is not drawn';
    return out;
}
// ============================================================================
// FASTA / FASTQ
// ============================================================================
function guessSeqType(seq) {
    if (!seq)
        return 'unknown';
    const sample = seq.slice(0, 2000).toUpperCase().replace(/[^A-Z]/g, '');
    if (!sample)
        return 'unknown';
    let acgtun = 0, prot = 0;
    for (const ch of sample) {
        if ('ACGTUN'.includes(ch))
            acgtun++;
        else if ('EFILPQZ'.includes(ch))
            prot++;
    }
    if (acgtun / sample.length > 0.9)
        return /U/.test(sample) && !/T/.test(sample) ? 'RNA' : 'DNA / nucleotide';
    if (prot > 0)
        return 'protein';
    return 'unknown';
}
const SEQ_SAMPLE = 4_000_000; // bytes of a FASTA / FASTQ file that are counted
async function parseFasta(file) {
    const text = await readText(file, SEQ_SAMPLE);
    const trimmed = text.replace(/^\s+/, '');
    if (trimmed[0] !== '>' && trimmed[0] !== ';')
        return null;
    const lines = text.split(/\r?\n/);
    let records = 0, totalLen = 0, gc = 0, atgc = 0;
    let curSeq = '';
    const flush = () => {
        if (curSeq) {
            totalLen += curSeq.length;
            for (const ch of curSeq) {
                const c = ch.toUpperCase();
                if (c === 'G' || c === 'C') {
                    gc++;
                    atgc++;
                }
                else if (c === 'A' || c === 'T' || c === 'U')
                    atgc++;
            }
        }
        curSeq = '';
    };
    for (const l of lines) {
        if (l[0] === '>') {
            flush();
            records++;
        }
        else if (l[0] === ';') { /* comment */ }
        else
            curSeq += l.trim();
    }
    flush();
    if (!records)
        return null;
    const out = {
        'Format': 'FASTA sequence' + (file.size > SEQ_SAMPLE ? ' (first 4 MB sampled)' : ''),
        'Records': records.toLocaleString(),
        'Total length': totalLen.toLocaleString() + ' residues',
        'Mean length': Math.round(totalLen / records).toLocaleString(),
    };
    out['Sequence type'] = guessSeqType(text.replace(/^>.*$/gm, ''));
    if (atgc > 0)
        out['GC content'] = (100 * gc / atgc).toFixed(1) + '%';
    return out;
}
async function parseFastq(file) {
    const text = await readText(file, SEQ_SAMPLE);
    if (text.replace(/^\s+/, '')[0] !== '@')
        return null;
    const lines = text.split(/\r?\n/);
    let records = 0, totalLen = 0, gc = 0, atgc = 0;
    let minLen = Infinity, maxLen = -Infinity;
    let qMin = 999, qMax = -1;
    let i = 0;
    // Read complete 4-line records only.
    while (i + 3 < lines.length) {
        if (lines[i][0] !== '@') {
            i++;
            continue;
        }
        const seq = lines[i + 1] || '';
        const plus = lines[i + 2] || '';
        const qual = lines[i + 3] || '';
        if (plus[0] !== '+') {
            i++;
            continue;
        }
        records++;
        const L = seq.trim().length;
        totalLen += L;
        minLen = Math.min(minLen, L);
        maxLen = Math.max(maxLen, L);
        for (const ch of seq) {
            const c = ch.toUpperCase();
            if (c === 'G' || c === 'C') {
                gc++;
                atgc++;
            }
            else if (c === 'A' || c === 'T' || c === 'N' || c === 'U')
                atgc++;
        }
        for (const ch of qual.trim()) {
            const v = ch.charCodeAt(0);
            if (v < qMin)
                qMin = v;
            if (v > qMax)
                qMax = v;
        }
        i += 4;
    }
    if (!records)
        return null;
    // Phred encoding guess from observed quality ASCII range.
    let encoding = 'unknown';
    if (qMax >= 0) {
        if (qMin >= 33 && qMax <= 74 && qMin < 59)
            encoding = 'Phred+33 (Sanger / Illumina 1.8+)';
        else if (qMin >= 64)
            encoding = 'Phred+64 (Illumina 1.3–1.7)';
        else if (qMin >= 59 && qMin < 64)
            encoding = 'Phred+64 (Solexa)';
        else
            encoding = 'Phred+33';
    }
    const out = {
        'Format': 'FASTQ sequencing reads' + (file.size > SEQ_SAMPLE ? ' (first 4 MB sampled)' : ''),
        'Reads': records.toLocaleString(),
        'Total bases': totalLen.toLocaleString(),
        'Read length': (minLen === maxLen ? String(minLen) : minLen + '–' + maxLen) + ' bp',
    };
    if (atgc > 0)
        out['GC content'] = (100 * gc / atgc).toFixed(1) + '%';
    out['Quality encoding'] = encoding + (qMax >= 0 ? ' (ASCII ' + qMin + '–' + qMax + ')' : '');
    return out;
}
// ============================================================================
// EDA: Gerber (.gbr / .gbl / .gtl)
// ============================================================================
async function parseGerber(file) {
    const text = await readText(file, 2_000_000);
    if (!text)
        return null;
    if (!/%FS|%MO|G04|^\s*X[\d-]/m.test(text) && !/\*%/.test(text)) {
        // weak check; require at least a Gerber-ish token
        if (!/%ADD|%FS|%MO|%TF/.test(text))
            return null;
    }
    const out = { 'Format': 'Gerber RS-274X (PCB)' };
    const fs = text.match(/%FS([LT]?)([AI]?)X(\d)(\d)Y(\d)(\d)\*/);
    if (fs)
        out['Format spec'] = 'X' + fs[3] + '.' + fs[4] + ' Y' + fs[5] + '.' + fs[6] + (fs[1] === 'L' ? ' (leading-zero suppr.)' : fs[1] === 'T' ? ' (trailing-zero suppr.)' : '');
    const mo = text.match(/%MO(MM|IN)\*/);
    if (mo)
        out['Units'] = mo[1] === 'MM' ? 'millimeters' : 'inches';
    const ff = text.match(/%TF\.FileFunction,([^*]+)\*/);
    if (ff)
        out['File function'] = ff[1].trim();
    const gen = text.match(/%TF\.GenerationSoftware,([^*]+)\*/);
    if (gen)
        out['Generator'] = gen[1].replace(/,/g, ' ').trim();
    const apertures = (text.match(/%ADD\d+/g) || []).length;
    out['Aperture definitions'] = apertures;
    const flashes = (text.match(/D0?3\*/g) || []).length;
    if (flashes)
        out['Flash ops (D03)'] = flashes;
    return out;
}
// ============================================================================
// EDA: Excellon drill (.drl / .xln)
// ============================================================================
async function parseExcellon(file) {
    const text = await readText(file, 2_000_000);
    if (!text)
        return null;
    if (!/M48|^T\d+C[\d.]/m.test(text) && !/INCH|METRIC/.test(text))
        return null;
    const out = { 'Format': 'Excellon drill (PCB)' };
    const units = text.match(/\b(INCH|METRIC)\b/);
    if (units)
        out['Units'] = units[1] === 'METRIC' ? 'metric (mm)' : 'inch';
    // Tool table: T<n>C<diameter>
    const tools = {};
    for (const m of text.matchAll(/^T(\d+)C([\d.]+)/gm))
        tools[m[1]] = parseFloat(m[2]);
    const toolList = Object.keys(tools);
    out['Tools'] = toolList.length;
    // Hole counts: each tool selection line "T<n>" (no C) precedes coordinate rows.
    const holesByTool = {};
    let curTool = null, totalHoles = 0;
    for (const line of text.split(/\r?\n/)) {
        const ts = line.match(/^T(\d+)\s*$/);
        if (ts) {
            curTool = ts[1];
            continue;
        }
        if (/^[XY][-\d.]/.test(line) && curTool != null) {
            holesByTool[curTool] = (holesByTool[curTool] || 0) + 1;
            totalHoles++;
        }
    }
    out['Total holes'] = totalHoles;
    if (toolList.length) {
        const rows = toolList.map((t) => 'T' + t + '  ⌀' + tools[t] + (holesByTool[t] ? '  ×' + holesByTool[t] : ''));
        out._sections = [{ title: 'Tool table (' + toolList.length + ')', node: preBlock(rows.join('\n')) }];
    }
    return out;
}
// ============================================================================
// SPICE netlist (.cir / .sp / .spi / .spice)
// ============================================================================
async function parseSpice(file) {
    const text = await readText(file, 2_000_000);
    if (!text)
        return null;
    const lines = text.split(/\r?\n/);
    // First non-blank line is the title, never a component.
    const titleAt = lines.findIndex((l) => l.trim());
    const title = (lines[titleAt] || '').trim();
    const compTypes = { R: 'Resistors', C: 'Capacitors', L: 'Inductors', D: 'Diodes', Q: 'BJTs', M: 'MOSFETs', V: 'Voltage sources', I: 'Current sources', X: 'Subckt instances', E: 'VCVS', G: 'VCCS', J: 'JFETs', K: 'Coupled inductors' };
    const counts = {};
    let any = false;
    for (const l of lines.slice(titleAt + 1)) {
        const c = l.trim()[0];
        if (!c)
            continue;
        const u = c.toUpperCase();
        if (compTypes[u]) {
            counts[u] = (counts[u] || 0) + 1;
            any = true;
        }
    }
    if (!any && !/\.(model|subckt|tran|ac|dc|op|end)\b/i.test(text))
        return null;
    const out = { 'Format': 'SPICE netlist' };
    out['Title'] = title.slice(0, 100) || '-';
    let dialect = 'Generic SPICE';
    if (/\.(asc|tran|meas)\b/i.test(text) && /Version 4|LTspice|XVII/i.test(text))
        dialect = 'LTspice';
    else if (/ngspice|\.control/i.test(text))
        dialect = 'ngspice';
    else if (/PSpice|\.PROBE|\.STEP/i.test(text))
        dialect = 'PSpice';
    out['Dialect'] = dialect;
    const comps = Object.entries(counts).map(([k, v]) => compTypes[k] + ': ' + v);
    if (comps.length)
        out['Components'] = comps.join(', ');
    out['.model defs'] = (text.match(/^\s*\.model\b/gim) || []).length;
    out['.subckt defs'] = (text.match(/^\s*\.subckt\b/gim) || []).length;
    const analyses = Array.from(text.matchAll(/^\s*\.(tran|ac|dc|op|noise|tf|disto|pz|sens|four)\b/gim)).map((m) => '.' + m[1].toLowerCase());
    if (analyses.length)
        out['Analyses'] = Array.from(new Set(analyses)).join(', ');
    return out;
}
// ============================================================================
// Biosignals: EDF / BDF (ASCII header)
// ============================================================================
async function parseEdf(file) {
    const buf = await readSlice(file, 0, 256);
    if (buf.length < 256)
        return null;
    // EDF version field: "0       "; BDF: byte0=0xFF then "BIOSEMI".
    const isBdf = buf[0] === 0xff;
    const ver = ascii(buf, 0, 8).trim();
    if (!isBdf && ver !== '0' && !/^0+$/.test(ver)) {
        // Could still be EDF+; accept if header looks ASCII-ish
        if (!/EDF|BIOSEMI/.test(ascii(buf, 0, 200)))
            return null;
    }
    const patient = ascii(buf, 8, 80).trim();
    const recording = ascii(buf, 88, 80).trim();
    const startDate = ascii(buf, 168, 8).trim();
    const startTime = ascii(buf, 176, 8).trim();
    const reserved = ascii(buf, 192, 44).trim();
    const numRecords = parseInt(ascii(buf, 236, 8).trim(), 10);
    const recDur = parseFloat(ascii(buf, 244, 8).trim());
    const numSignals = parseInt(ascii(buf, 252, 4).trim(), 10);
    const out = { 'Format': isBdf ? 'BDF biosignal (BioSemi)' : 'EDF biosignal (European Data Format)' };
    if (reserved)
        out['Subtype'] = reserved;
    out['Patient ID'] = patient || '-';
    out['Recording ID'] = recording || '-';
    out['Start'] = (startDate + ' ' + startTime).trim() || '-';
    if (Number.isFinite(numRecords))
        out['Data records'] = numRecords + (Number.isFinite(recDur) ? ' × ' + recDur + 's' : '');
    if (Number.isFinite(numSignals))
        out['Signals'] = numSignals;
    // Signal labels live at offset 256, 16 bytes each.
    if (Number.isFinite(numSignals) && numSignals > 0 && numSignals < 4096) {
        const labelsBuf = await readSlice(file, 256, numSignals * 16);
        const labels = [];
        for (let i = 0; i < numSignals && (i + 1) * 16 <= labelsBuf.length; i++) {
            labels.push(ascii(labelsBuf, i * 16, 16).trim());
        }
        if (labels.length)
            out._sections = [{ title: 'Signal labels (' + labels.length + ')', node: preBlock(labels.join('\n')) }];
    }
    out['Note'] = 'The channel waveforms are not drawn';
    return out;
}
// ============================================================================
// Spectroscopy: JCAMP-DX (.jdx / .dx)
// ============================================================================
async function parseJcamp(file) {
    const text = await readText(file, 2_000_000);
    if (!text || !/##TITLE\s*=/i.test(text))
        return null;
    const grab = (key) => {
        const m = text.match(new RegExp('##' + key.replace(/[.$]/g, '\\$&') + '\\s*=\\s*([^\\r\\n]*)', 'i'));
        return m ? m[1].trim() : null;
    };
    const out = { 'Format': 'JCAMP-DX spectrum' };
    const title = grab('TITLE');
    if (title)
        out['Title'] = title;
    const dt = grab('DATA TYPE') || grab('DATATYPE');
    if (dt)
        out['Data type'] = dt;
    const xu = grab('XUNITS');
    if (xu)
        out['X units'] = xu;
    const yu = grab('YUNITS');
    if (yu)
        out['Y units'] = yu;
    const np = grab('NPOINTS');
    if (np)
        out['Points'] = np;
    const fx = grab('FIRSTX'), lx = grab('LASTX');
    if (fx || lx)
        out['X range'] = [fx, lx].filter((v) => v != null).join(' → ');
    const inst = grab('SPECTROMETER/DATA SYSTEM') || grab('INSTRUMENT') || grab('ORIGIN');
    if (inst)
        out['Instrument/origin'] = inst;
    const blocks = (text.match(/##TITLE\s*=/gi) || []).length;
    if (blocks > 1)
        out['Spectra (blocks)'] = blocks;
    out['Note'] = 'The spectrum is not drawn';
    return out;
}
// ============================================================================
// Stats datasets: SPSS .sav
// ============================================================================
async function parseSav(file) {
    const buf = await readSlice(file, 0, 200_000);
    if (ascii(buf, 0, 4) !== '$FL2' && ascii(buf, 0, 4) !== '$FL3')
        return null;
    if (buf.length < 176)
        return null;
    const productName = ascii(buf, 4, 60).trim();
    // SPSS header layout (after 60-char product): layout_code(i32), nominal_case_size(i32),
    // compression(i32), weight_index(i32), ncases(i32), bias(f64), creation date(9), time(8), label(64)
    // The layout code is 2 or 3; read in the wrong byte order it is a huge number,
    // which is how a file from a big-endian machine is told apart.
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const little = dv.getInt32(64, true) === 2 || dv.getInt32(64, true) === 3;
    const r = new Reader(buf, little).seek(68);
    const caseSize = r.i32(); // nominal number of variables (incl. continuation)
    const compression = r.i32();
    r.i32(); // weight index
    const ncases = r.i32();
    r.f64(); // bias
    const creationDate = ascii(buf, r.tell(), 9).trim();
    r.skip(9);
    const creationTime = ascii(buf, r.tell(), 8).trim();
    r.skip(8);
    const fileLabel = ascii(buf, r.tell(), 64).trim();
    const out = { 'Format': 'SPSS data file (.sav)' };
    if (productName)
        out['Created by'] = productName;
    out['Variables (nominal)'] = caseSize >= 0 ? caseSize : '-';
    out['Cases'] = ncases >= 0 ? ncases.toLocaleString() : 'unknown (streamed)';
    out['Compression'] = compression === 1 ? 'bytecode' : compression === 2 ? 'ZSAV' : 'none';
    if (creationDate)
        out['Creation date'] = (creationDate + ' ' + creationTime).trim();
    if (fileLabel)
        out['File label'] = fileLabel;
    // Variable names: records of type 2 begin with int32 rec_type == 2.
    const names = [];
    // The 176-byte header ends after the 64-byte label (@109) and 3 padding bytes.
    let pos = 176;
    let guard = 0;
    while (pos + 4 <= buf.length && guard++ < 5000) {
        if (dv.getInt32(pos, little) !== 2)
            break; // value labels / docs / extension - stop name harvest
        // rec_type(4) type(4) has_var_label(4) n_missing(4) print(4) write(4) name(8)
        if (pos + 32 > buf.length)
            break;
        const varType = dv.getInt32(pos + 4, little);
        const hasLabel = dv.getInt32(pos + 8, little);
        let nMissing = dv.getInt32(pos + 12, little);
        if (varType !== -1)
            names.push(ascii(buf, pos + 24, 8).trim()); // -1 = string continuation
        pos += 32;
        if (hasLabel === 1 && pos + 4 <= buf.length) {
            const ll = dv.getUint32(pos, little);
            pos += 4 + (Math.ceil(ll / 4) * 4);
        }
        if (nMissing > 3 || nMissing < -3)
            nMissing = 0;
        pos += Math.abs(nMissing) * 8;
    }
    if (names.length) {
        out['Variable names found'] = names.length;
        out._sections = [{ title: 'Variables', node: preBlock(names.filter(Boolean).slice(0, 200).join('\n')) }];
    }
    return out;
}
// ============================================================================
// Stats datasets: Stata .dta
// ============================================================================
async function parseDta(file) {
    const buf = await readSlice(file, 0, 4096);
    if (buf.length < 8)
        return null;
    // New format (>=117) is XML-ish: "<stata_dta><header><release>117".
    if (ascii(buf, 0, 11) === '<stata_dta>') {
        const text = latin1(buf);
        const release = (text.match(/<release>(\d+)<\/release>/) || [])[1];
        const byteorder = (text.match(/<byteorder>(\w+)<\/byteorder>/) || [])[1];
        const out = { 'Format': 'Stata dataset (.dta)' };
        out['Release'] = release || '-';
        out['Byte order'] = byteorder === 'MSF' ? 'big-endian' : byteorder === 'LSF' ? 'little-endian' : (byteorder || '-');
        // nvar/nobs are binary inside the tags; decode from the raw bytes.
        const little = byteorder !== 'MSF';
        const kIdx = findBytes(buf, [0x3c, 0x4b, 0x3e]); // "<K>"
        if (kIdx >= 0 && kIdx + 5 <= buf.length)
            out['Variables'] = new DataView(buf.buffer, buf.byteOffset).getUint16(kIdx + 3, little);
        const nIdx = findBytes(buf, [0x3c, 0x4e, 0x3e]); // "<N>"
        if (nIdx >= 0 && nIdx + 7 <= buf.length) {
            const dv = new DataView(buf.buffer, buf.byteOffset);
            const nobs = release && parseInt(release, 10) >= 118 ? Number(dv.getBigUint64(nIdx + 3, little)) : dv.getUint32(nIdx + 3, little);
            out['Observations'] = nobs.toLocaleString();
        }
        // Length-prefixed text: the label's prefix is 1 byte in release 117 and 2
        // from 118 on, the timestamp's always 1. `text` is latin1, so its indices are
        // byte offsets.
        const prefixed = (tag, wide) => {
            const p = text.indexOf(tag) + tag.length;
            if (p < tag.length || p + 2 > buf.length)
                return '';
            const n = wide ? new DataView(buf.buffer, buf.byteOffset).getUint16(p, little) : buf[p];
            return wide ? tarStr(buf, p + 2, n) : nulStr(buf, p + 1, n); // UTF-8 from release 118 on
        };
        const label = prefixed('<label>', parseInt(release || '0', 10) >= 118);
        if (label)
            out['Dataset label'] = label;
        const stamp = prefixed('<timestamp>', false);
        if (stamp)
            out['Timestamp'] = stamp;
        return out;
    }
    // Old format: first byte = release code (113,114,115), byteorder, filetype.
    const release = buf[0];
    if (![0x69, 0x6e, 0x71, 0x72, 0x73].includes(release))
        return null; // 105,110,113,114,115
    const relMap = { 0x69: '105', 0x6e: '110', 0x71: '113', 0x72: '114', 0x73: '115' };
    const little = buf[1] === 0x02;
    const dv = new DataView(buf.buffer, buf.byteOffset);
    // ds_format, byteorder, filetype, unused, then nvar u16 @4, nobs u32 @6, label @10.
    const nvar = dv.getUint16(4, little);
    const nobs = dv.getUint32(6, little);
    const out = {
        'Format': 'Stata dataset (.dta, legacy)',
        'Release': relMap[release] || release,
        'Byte order': little ? 'little-endian' : 'big-endian',
        'Variables': nvar,
        'Observations': nobs.toLocaleString(),
    };
    const label = nulStr(buf, 10, release === 0x69 ? 32 : 81);
    if (label)
        out['Dataset label'] = label;
    return out;
}
// ============================================================================
// Stats datasets: SAS .sas7bdat
// ============================================================================
const SAS7BDAT_MAGIC = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xc2, 0xea, 0x81, 0x60, 0xb3, 0x14, 0x11, 0xcf, 0xbd, 0x92, 0x08, 0, 0x09, 0xc7, 0x31, 0x8c, 0x18, 0x1f, 0x10, 0x11];
async function parseSas(file) {
    const buf = await readSlice(file, 0, 1024);
    if (!matchMagic(buf, SAS7BDAT_MAGIC, 0))
        return null;
    // alignment + endianness flags
    const a1 = buf[32] === 0x33 ? 4 : 0; // u64 alignment
    const a2 = buf[35] === 0x33 ? 4 : 0;
    const out = { 'Format': 'SAS dataset (.sas7bdat)' };
    // Dataset name at offset 92 (64 bytes), file type at 156 (8 bytes).
    const dsName = nulStr(buf, 92, 64);
    if (dsName)
        out['Dataset name'] = dsName;
    const fileType = nulStr(buf, 156, 8);
    if (fileType)
        out['File type'] = fileType;
    // SAS release and host follow the page count, shifted by BOTH alignment pads.
    const release = nulStr(buf, 216 + a1 + a2, 8);
    if (release)
        out['SAS release'] = release;
    const host = nulStr(buf, 224 + a1 + a2, 16);
    if (host)
        out['Host/OS'] = host;
    out['Note'] = 'Row and column counts are not read';
    return out;
}
// ============================================================================
// VTK (.vtk legacy + .vtu/.vtp/.vti/.vts/.vtr XML)
// ============================================================================
async function parseVtk(file, ext) {
    const text = await readText(file, 1_000_000);
    if (ext === 'vtk') {
        if (!/^#\s*vtk DataFile Version/i.test(text))
            return null;
        const lines = text.split(/\r?\n/);
        const out = { 'Format': 'VTK legacy' };
        const ver = (lines[0].match(/Version\s+([\d.]+)/i) || [])[1];
        if (ver)
            out['Version'] = ver;
        if (lines[1])
            out['Title'] = lines[1].trim().slice(0, 100);
        if (lines[2])
            out['Encoding'] = lines[2].trim();
        const dsType = (text.match(/DATASET\s+(\w+)/i) || [])[1];
        if (dsType)
            out['Dataset type'] = dsType;
        const pts = (text.match(/POINTS\s+(\d+)/i) || [])[1];
        if (pts)
            out['Points'] = parseInt(pts, 10).toLocaleString();
        const cells = (text.match(/(?:CELLS|POLYGONS|TRIANGLE_STRIPS|LINES|VERTICES)\s+(\d+)/i) || [])[1];
        if (cells)
            out['Cells'] = parseInt(cells, 10).toLocaleString();
        return out;
    }
    // XML-based VTK.
    if (!/<VTKFile/i.test(text))
        return null;
    const typeM = text.match(/<VTKFile[^>]*\btype="([^"]+)"/i);
    const verM = text.match(/<VTKFile[^>]*\bversion="([^"]+)"/i);
    const out = { 'Format': 'VTK XML (' + (typeM ? typeM[1] : ext.toUpperCase()) + ')' };
    if (verM)
        out['Version'] = verM[1];
    out['Pieces'] = (text.match(/<Piece\b/gi) || []).length;
    const np = Array.from(text.matchAll(/NumberOfPoints="(\d+)"/gi)).reduce((a, m) => a + parseInt(m[1], 10), 0);
    const nc = Array.from(text.matchAll(/NumberOfCells="(\d+)"/gi)).reduce((a, m) => a + parseInt(m[1], 10), 0);
    if (np)
        out['Points'] = np.toLocaleString();
    if (nc)
        out['Cells'] = nc.toLocaleString();
    const compress = text.match(/compressor="([^"]+)"/i);
    if (compress)
        out['Compressor'] = compress[1];
    if (file.size > 1_000_000)
        out['Note'] = 'counts from first 1 MB';
    return out;
}
// ============================================================================
// NIfTI (.nii / .nii.gz)
// ============================================================================
const NIFTI_DTYPES = { 2: 'uint8', 4: 'int16', 8: 'int32', 16: 'float32', 32: 'complex64', 64: 'float64', 256: 'int8', 512: 'uint16', 768: 'uint32', 1024: 'int64', 1280: 'uint64' };
async function parseNifti(file) {
    let buf = await readSlice(file, 0, 1024);
    if (buf.length < 4)
        return null;
    // gzip-wrapped (.nii.gz) -> inflate at least the header.
    if (buf[0] === 0x1f && buf[1] === 0x8b) {
        // A 64 KB slice of a gzip is truncated input: inflate it as a prefix and
        // keep only the first KB, which holds the whole 348-byte header.
        const slice = await readSlice(file, 0, Math.min(file.size, 65536));
        const inflated = await gunzip(slice, 1024, { partial: true });
        if (!inflated || inflated.length < 348)
            return null;
        buf = inflated.subarray(0, 1024);
    }
    if (buf.length < 348)
        return null;
    // sizeof_hdr at 0 is 348 (NIfTI-1) in either endianness; detect order.
    const dvLE = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let little = true;
    const sizeofHdr = dvLE.getInt32(0, true);
    if (sizeofHdr !== 348) {
        if (dvLE.getInt32(0, false) === 348)
            little = false;
        else
            return null;
    }
    // NIfTI-1 magic is "ni1\0" or "n+1\0".
    const magic = ascii(buf, 344, 4);
    if (!(magic[0] === 'n' && (magic[1] === 'i' || magic[1] === '+')))
        return null;
    const r = new Reader(buf, little);
    const dim = [];
    r.seek(40);
    const ndim = r.i16();
    for (let i = 0; i < 7; i++)
        dim.push(r.i16());
    r.seek(70);
    const datatype = r.i16();
    const bitpix = r.i16();
    r.seek(76);
    const pixdim = [];
    for (let i = 0; i < 8; i++)
        pixdim.push(r.f32());
    r.seek(108);
    const voxOffset = r.f32();
    const sclSlope = r.f32(); // 112
    const sclInter = r.f32(); // 116
    const shape = dim.slice(0, Math.max(0, Math.min(ndim, 7)));
    const out = {
        'Format': 'NIfTI neuroimaging (' + (magic[1] === '+' ? 'single-file' : 'paired') + ')',
        'Magic': magic,
        'Dimensions': ndim + 'D (' + shape.join(' × ') + ')',
        'Datatype': (NIFTI_DTYPES[datatype] || 'code ' + datatype) + ' / ' + bitpix + ' bpp',
        'Voxel size': pixdim.slice(1, 1 + Math.min(ndim, 3)).map((v) => +v.toFixed(4)).join(' × '),
    };
    // ---- middle axial slice preview (single-file .n+1 only; paired .ni1 keeps
    // its voxels in a separate .img we don't have) ----
    const nx = dim[0] | 0, ny = dim[1] | 0, nz = (ndim >= 3 ? dim[2] : 1) | 0;
    const render = NIFTI_RENDER_DTYPES[datatype];
    if (magic[1] === '+' && render && nx > 0 && ny > 0 && nz > 0 && nx <= 8192 && ny <= 8192) {
        try {
            const node = await renderNiftiSlice(file, {
                nx, ny, nz, datatype, voxOffset: voxOffset > 0 ? voxOffset : 352,
                little, sclSlope, sclInter,
            });
            if (node) {
                out._previewNode = node;
                out['Preview'] = 'middle axial slice (z = ' + (nz >> 1) + ')';
            }
            else
                out['Note'] = 'Orthogonal slice preview not rendered for this datatype';
        }
        catch (_) {
            out['Note'] = 'Orthogonal slice preview not rendered';
        }
    }
    else {
        out['Note'] = render ? 'Slice preview needs the paired .img data file' : 'Orthogonal slice preview not rendered for this datatype';
    }
    return out;
}
// Datatypes we can render: bytes-per-voxel + reader.
const NIFTI_RENDER_DTYPES = {
    2: { bpv: 1, read: (dv, o) => dv.getUint8(o) }, // uint8
    256: { bpv: 1, read: (dv, o) => dv.getInt8(o) }, // int8
    4: { bpv: 2, read: (dv, o, le) => dv.getInt16(o, le) }, // int16
    512: { bpv: 2, read: (dv, o, le) => dv.getUint16(o, le) }, // uint16
    8: { bpv: 4, read: (dv, o, le) => dv.getInt32(o, le) }, // int32
    768: { bpv: 4, read: (dv, o, le) => dv.getUint32(o, le) }, // uint32
    16: { bpv: 4, read: (dv, o, le) => dv.getFloat32(o, le) }, // float32
    64: { bpv: 8, read: (dv, o, le) => dv.getFloat64(o, le) }, // float64
};
async function renderNiftiSlice(file, h) {
    const dt = NIFTI_RENDER_DTYPES[h.datatype];
    if (!dt)
        return null;
    const sliceVox = h.nx * h.ny;
    const z = h.nz >> 1; // middle axial slice
    const sliceBytes = sliceVox * dt.bpv;
    if (sliceBytes <= 0 || sliceBytes > NIFTI_SLICE_MAX)
        return null;
    const sliceStart = h.voxOffset + z * sliceBytes;
    let dv;
    const sig = await readSlice(file, 0, 2);
    if (sig.length >= 2 && sig[0] === 0x1f && sig[1] === 0x8b) {
        // .nii.gz - stream-inflate only up to where the slice ends, and never past
        // NIFTI_READ_MAX of output (a deep volume's middle slice may be out of reach).
        const need = Math.ceil(sliceStart + sliceBytes);
        if (need > NIFTI_READ_MAX)
            return null;
        const inflated = await gunzip(file, need, { partial: true });
        if (!inflated || inflated.length < sliceStart + sliceBytes)
            return null;
        const sub = inflated.subarray(sliceStart, sliceStart + sliceBytes);
        dv = new DataView(sub.buffer, sub.byteOffset, sub.byteLength);
    }
    else {
        const buf = await readSlice(file, sliceStart, sliceBytes);
        if (buf.length < sliceBytes)
            return null;
        dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    const slope = (h.sclSlope && Number.isFinite(h.sclSlope) && h.sclSlope !== 0) ? h.sclSlope : 1;
    const inter = (Number.isFinite(h.sclInter)) ? h.sclInter : 0;
    const samples = new Float64Array(sliceVox);
    for (let i = 0; i < sliceVox; i++)
        samples[i] = dt.read(dv, i * dt.bpv, h.little) * slope + inter;
    const [lo, hi] = percentileBounds(samples, sliceVox);
    const rgba = grayToRGBA(samples, h.nx, h.ny, lo, hi, false);
    return canvasFromRGBA(rgba, h.nx, h.ny, h.nx + ' × ' + h.ny + ' axial slice z=' + z);
}
// ============================================================================
// Identification-only (rare AND hard) - {Format, Note}
// ============================================================================
async function parseSegy(file) {
    // EBCDIC 3200-byte textual header + 400-byte binary header. Just identify.
    const buf = await readSlice(file, 3200, 60);
    const dv = buf.length >= 26 ? new DataView(buf.buffer, buf.byteOffset) : null;
    const out = { 'Format': 'SEG-Y seismic data' };
    if (dv) {
        const sampleInterval = dv.getUint16(16, false); // bytes 3217-3218 (BE)
        const samples = dv.getUint16(20, false);
        const fmtCode = dv.getUint16(24, false);
        if (sampleInterval)
            out['Sample interval'] = sampleInterval + ' µs';
        if (samples)
            out['Samples/trace'] = samples;
        const fmts = { 1: 'IBM float', 2: 'int32', 3: 'int16', 5: 'IEEE float', 8: 'int8' };
        if (fmtCode && fmts[fmtCode])
            out['Data format'] = fmts[fmtCode];
    }
    out['Note'] = 'The text header and the traces are not shown';
    return out;
}
async function parseSamVcf(file, ext) {
    // BAM = gzip(BGZF) then "BAM\1"; BCF = "BCF\2". Just identify.
    if (ext === 'bam' || ext === 'bcf') {
        return { 'Format': ext === 'bam' ? 'BAM genomics alignment' : 'BCF genomics variants', 'Note': 'BGZF-compressed; the records are not read' };
    }
    const text = await readText(file, 500_000);
    // Only a header longer than the cap makes the counts partial.
    const partial = (last) => file.size > 500_000 && last < 0 ? ' (counts from the first 500 KB)' : '';
    if (ext === 'vcf') {
        if (!/^##fileformat=VCF/m.test(text))
            return null;
        // The catalogue names .vcf a vCard; the email chunk hands these files here.
        const out = { _app: 'Genomics VCF', 'Format': 'VCF genomics variants' };
        const ver = (text.match(/^##fileformat=(VCFv[\d.]+)/m) || [])[1];
        if (ver)
            out['Version'] = ver;
        out['Contigs'] = (text.match(/^##contig=/gm) || []).length;
        out['INFO fields'] = (text.match(/^##INFO=/gm) || []).length;
        out['FORMAT fields'] = (text.match(/^##FORMAT=/gm) || []).length;
        const headerLine = (text.match(/^#CHROM.*$/m) || [''])[0];
        const cols = headerLine.split('\t');
        if (cols.length > 9)
            out['Samples'] = cols.length - 9;
        out['Note'] = 'Header only, the variant records are not read' + partial(text.search(/^#CHROM/m));
        return out;
    }
    // SAM is TSV text with @HD/@SQ header lines.
    if (!/^@HD\t|^@SQ\t/m.test(text))
        return null;
    const out = { 'Format': 'SAM genomics alignment' };
    out['Reference sequences'] = (text.match(/^@SQ\t/gm) || []).length;
    out['Read groups'] = (text.match(/^@RG\t/gm) || []).length;
    out['Programs'] = (text.match(/^@PG\t/gm) || []).length;
    out['Note'] = 'Header only, the alignment records are not read' + partial(text.search(/^[^@\s]/m));
    return out;
}
async function parseHea(file) {
    // WFDB .hea: "record nsig fs nsamp" on line 1.
    const text = await readText(file, 100_000);
    if (!text)
        return null;
    const first = (text.split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#')) || '').trim();
    const m = first.match(/^(\S+)\s+(\d+)(?:\s+([\d./]+))?(?:\s+(\d+))?/);
    if (!m)
        return null;
    const out = { 'Format': 'WFDB header (PhysioNet)' };
    out['Record'] = m[1];
    out['Signals'] = parseInt(m[2], 10);
    if (m[3])
        out['Sampling frequency'] = m[3] + ' Hz';
    if (m[4])
        out['Samples per signal'] = parseInt(m[4], 10).toLocaleString();
    out['Note'] = 'The waveform is in the companion .dat file';
    return out;
}
// ============================================================================
// R serialized objects: .rds / .RData / .rda  (RDX2/RDX3 + XDR / gzip)
// ============================================================================
const R_SEXP = {
    0: 'NULL', 1: 'symbol', 2: 'pairlist', 3: 'closure', 4: 'environment',
    6: 'language', 9: 'char', 10: 'logical', 13: 'integer', 14: 'double',
    15: 'complex', 16: 'character', 19: 'list', 20: 'expression', 24: 'raw',
    25: 'S4 object', 238: 'altrep',
};
async function parseRds(file, ext) {
    let buf = await readSlice(file, 0, Math.min(file.size, 4096));
    if (buf.length < 6)
        return null;
    // R serialization files may be gzip ('\x1f\x8b'), bzip2 ('BZh') or raw. We can
    // only inflate gzip dependency-free; bzip2/xz fall through to header sniff.
    let compression = 'none';
    if (buf[0] === 0x1f && buf[1] === 0x8b) {
        compression = 'gzip';
        // Prefix-inflate the truncated 64 KB slice; only the first 4 KB is read.
        const inflated = await gunzip(await readSlice(file, 0, Math.min(file.size, 65536)), 4096, { partial: true });
        if (inflated && inflated.length >= 6)
            buf = inflated.subarray(0, 4096);
        else {
            buf = null;
        }
    }
    else if (buf[0] === 0x42 && buf[1] === 0x5a && buf[2] === 0x68) {
        compression = 'bzip2';
    }
    else if (buf[0] === 0xfd && ascii(buf, 1, 4) === '7zXZ') {
        compression = 'xz';
    }
    // After (optional) decompression the stream begins with the serialization
    // format byte: 'X'(0x58)=XDR binary, 'A'=ASCII, 'B'=binary, or the workspace
    // wrapper 'RDX2'/'RDX3' (older .RData prepend "RDX2\n").
    const out = { 'Format': ext === 'rds' ? 'R serialized object (.rds)' : 'R workspace (.RData)' };
    if (compression !== 'none')
        out['Compression'] = compression;
    let fmt = null, off = 0;
    if (buf) {
        const head = ascii(buf, 0, 4);
        if (/^RDX[23]$/.test(head) && buf[4] === 0x0a) {
            out['Workspace header'] = head;
            off = 5;
        }
        const c = buf[off];
        if (c === 0x58)
            fmt = 'XDR binary'; // 'X'
        else if (c === 0x41)
            fmt = 'ASCII'; // 'A'
        else if (c === 0x42)
            fmt = 'binary little-endian'; // 'B'
    }
    if (!fmt && compression === 'none')
        return null; // not an R stream we recognise
    if (fmt)
        out['Serialization'] = fmt;
    // XDR header: format byte, '\n', then int32 (version), int32 (writer Rver),
    // int32 (min Rver) - all big-endian. Decode the R version that wrote it.
    if (buf && fmt === 'XDR binary' && buf[off] === 0x58 && buf[off + 1] === 0x0a) {
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const p = off + 2;
        if (p + 12 <= buf.length) {
            const ver = dv.getInt32(p, false);
            const writer = dv.getInt32(p + 4, false);
            out['Serial version'] = ver;
            if (writer > 0)
                out['Written by R'] = ((writer >> 16) & 0xff) + '.' + ((writer >> 8) & 0xff) + '.' + (writer & 0xff);
            // First object after the three version ints: SEXP type in low byte of int32.
            if (p + 16 <= buf.length) {
                const flags = dv.getInt32(p + 12, false);
                const type = flags & 0xff;
                if (R_SEXP[type])
                    out['Top-level object'] = R_SEXP[type];
            }
        }
    }
    out['Note'] = 'The stored objects are not listed';
    return out;
}
// ============================================================================
// ABIF / AB1 sequencing trace (Applied Biosystems)
// ============================================================================
async function parseAb1(file) {
    const buf = await readSlice(file, 0, 128);
    if (buf.length < 128 || ascii(buf, 0, 4) !== 'ABIF')
        return null;
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const version = dv.getUint16(4, false); // big-endian throughout
    // Root directory entry sits at offset 6: name(4) number(i32) elemtype(i16)
    // elemsize(i16) numelements(i32) datasize(i32) dataoffset(i32) ...
    const dirEntries = dv.getInt32(6 + 12, false);
    const dirOffset = dv.getInt32(6 + 20, false);
    const out = { 'Format': 'ABIF sequencing trace (AB1)' };
    out['Version'] = (version / 100).toFixed(2);
    out['Directory entries'] = dirEntries;
    // The element types the wanted tags use. pString = length byte + chars.
    const readVal = (v, type) => {
        if (type === 18)
            return ascii(v, 1, v.length - 1);
        if (type === 19 || type === 2)
            return ascii(v, 0, v.length); // cString, char array
        const p2 = (n) => String(n).padStart(2, '0');
        if (type === 10 && v.length >= 4)
            return ((v[0] << 8) | v[1]) + '-' + p2(v[2]) + '-' + p2(v[3]); // year, month, day
        if (type === 11 && v.length >= 3)
            return [v[0], v[1], v[2]].map(p2).join(':'); // hour, minute, second, hundredths
        return null;
    };
    const want = {
        SMPL1: 'Sample name', MCHN1: 'Machine', MODL1: 'Instrument model',
        DySN1: 'Dye set', RUND1: 'Run date', RUNT1: 'Run time',
    };
    let basesLen = null;
    if (dirEntries > 0 && dirEntries < 5000 && dirOffset > 0) {
        // The directory is usually at the end of the file, so read it by its offset.
        const dir = await readSlice(file, dirOffset, dirEntries * 28);
        const dd = new DataView(dir.buffer, dir.byteOffset, dir.byteLength);
        for (let e = 0; e + 28 <= dir.length; e += 28) {
            const key = ascii(dir, e, 4) + dd.getInt32(e + 4, false);
            if (key === 'PBAS2') {
                basesLen = dd.getInt32(e + 12, false);
                continue;
            }
            if (!Object.hasOwn(want, key))
                continue;
            const dsize = dd.getInt32(e + 16, false);
            if (dsize <= 0)
                continue;
            // For data <= 4 bytes the value is inline at offset 20; else it's a pointer.
            const bytes = dsize <= 4 ? dir.subarray(e + 20, e + 20 + dsize)
                : await readSlice(file, dd.getInt32(e + 20, false), Math.min(dsize, 256));
            const v = (readVal(bytes, dd.getUint16(e + 8, false)) || '').trim();
            if (v)
                out[want[key]] = v.slice(0, 80);
        }
    }
    if (basesLen != null)
        out['Base-called length'] = basesLen.toLocaleString() + ' bp';
    out['Note'] = 'The chromatogram is not drawn';
    return out;
}
// ============================================================================
// DFT structures: POSCAR (VASP), .cube (Gaussian), .xsf (XCrySDen) - text
// ============================================================================
async function parsePoscar(file) {
    const text = await readText(file, 1_000_000);
    if (!text)
        return null;
    const lines = text.split(/\r?\n/);
    if (lines.length < 8)
        return null;
    // POSCAR: line1 comment, line2 scale, lines 3-5 lattice vectors, line6 element
    // symbols (VASP5) OR counts (VASP4), line7 counts, then Direct/Cartesian.
    const scale = parseFloat((lines[1] || '').trim());
    if (!Number.isFinite(scale))
        return null;
    const vec = (l) => (l || '').trim().split(/\s+/).map(Number);
    const a = vec(lines[2]), b = vec(lines[3]), c = vec(lines[4]);
    if (a.length !== 3 || b.length !== 3 || c.length !== 3 ||
        a.concat(b, c).some((n) => !Number.isFinite(n)))
        return null;
    const len = (v) => Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) * (scale > 0 ? scale : 1);
    const out = { 'Format': 'VASP POSCAR/CONTCAR (DFT structure)' };
    const comment = (lines[0] || '').trim();
    if (comment)
        out['Comment'] = comment.slice(0, 100);
    out['Scale'] = scale;
    out['Lattice lengths'] = [len(a), len(b), len(c)].map((v) => v.toFixed(4)).join(', ') + ' Å';
    // VASP5 species line is alphabetic; counts line is the next numeric line.
    let symbols = null, counts = null;
    const l6 = (lines[5] || '').trim();
    if (l6 && /[A-Za-z]/.test(l6)) {
        symbols = l6.split(/\s+/);
        counts = (lines[6] || '').trim().split(/\s+/).map((n) => parseInt(n, 10));
    }
    else {
        counts = l6.split(/\s+/).map((n) => parseInt(n, 10));
    }
    if (counts && counts.every((n) => Number.isFinite(n)) && counts.length) {
        const total = counts.reduce((s, n) => s + n, 0);
        out['Atoms'] = total.toLocaleString();
        if (symbols && symbols.length === counts.length) {
            out['Composition'] = symbols.map((s, i) => s + counts[i]).join(' ');
        }
    }
    return out;
}
async function parseCube(file) {
    const text = await readText(file, 1_000_000);
    if (!text)
        return null;
    const lines = text.split(/\r?\n/);
    if (lines.length < 6)
        return null;
    // Gaussian cube: 2 comment lines, then "natoms x0 y0 z0", then 3 grid lines
    // "n vx vy vz". natoms may be negative (DSET_IDS present). Fail soft - .cube
    // is a generic extension (also used by image cube maps etc.).
    const a3 = (lines[2] || '').trim().split(/\s+/);
    const g1 = (lines[3] || '').trim().split(/\s+/);
    const g2 = (lines[4] || '').trim().split(/\s+/);
    const g3 = (lines[5] || '').trim().split(/\s+/);
    if (a3.length < 4 || g1.length < 4 || g2.length < 4 || g3.length < 4)
        return null;
    const natoms = parseInt(a3[0], 10);
    const nx = parseInt(g1[0], 10), ny = parseInt(g2[0], 10), nz = parseInt(g3[0], 10);
    if (![natoms, nx, ny, nz].every(Number.isFinite))
        return null;
    if (!Number.isFinite(parseFloat(a3[1])) || nx <= 0 || ny <= 0 || nz <= 0)
        return null;
    const out = { 'Format': 'Gaussian cube (volumetric)' };
    const c1 = (lines[0] || '').trim(), c2 = (lines[1] || '').trim();
    if (c1)
        out['Comment'] = c1.slice(0, 100);
    if (c2 && c2 !== c1)
        out['Subtitle'] = c2.slice(0, 100);
    out['Atoms'] = Math.abs(natoms).toLocaleString();
    out['Grid'] = nx + ' × ' + ny + ' × ' + nz;
    out['Grid points'] = (nx * ny * nz).toLocaleString();
    return out;
}
async function parseXsf(file) {
    const text = await readText(file, 1_000_000);
    if (!text)
        return null;
    // XCrySDen Structure File: keyword-driven (CRYSTAL/SLAB/MOLECULE/ATOMS/
    // PRIMVEC/BEGIN_BLOCK_DATAGRID_3D ...).
    if (!/\b(CRYSTAL|SLAB|POLYMER|MOLECULE|ATOMS|PRIMVEC|CONVVEC|ANIMSTEPS|BEGIN_BLOCK_DATAGRID)\b/.test(text))
        return null;
    const out = { 'Format': 'XCrySDen Structure File (XSF)' };
    const periodic = (text.match(/^\s*(CRYSTAL|SLAB|POLYMER|MOLECULE)\b/m) || [])[1];
    if (periodic)
        out['Dimensionality'] = periodic;
    const anim = (text.match(/^\s*ANIMSTEPS\s+(\d+)/m) || [])[1];
    if (anim)
        out['Animation steps'] = parseInt(anim, 10);
    // PRIMCOORD's first number on the following line is the atom count.
    const pc = text.match(/PRIMCOORD\s*\r?\n\s*(\d+)/);
    if (pc)
        out['Atoms (PRIMCOORD)'] = parseInt(pc[1], 10).toLocaleString();
    else {
        const at = text.match(/^\s*ATOMS\b[\s\S]*?(?=^\s*[A-Z_]{4,}|$(?![\s\S]))/m);
        if (at)
            out['Atom lines'] = (at[0].match(/^\s*\d+\s+[-\d.]/gm) || []).length;
    }
    // One block can hold several grids. Each opens with BEGIN_DATAGRID_3D or, from
    // some writers, a bare DATAGRID_3D_<name>; the block line is not a grid.
    const grids = (text.match(/^\s*(?:BEGIN_)?DATAGRID_3D/gm) || []).length;
    if (grids)
        out['3D datagrids'] = grids;
    return out;
}
// ============================================================================
// ChemDraw: .cdx (binary) / .cdxml (XML)
// ============================================================================
async function parseCdx(file, ext) {
    if (ext === 'cdxml') {
        const text = await readText(file, 2_000_000);
        if (!text || !/<CDXML\b/i.test(text))
            return null;
        const out = { 'Format': 'ChemDraw XML (CDXML)' };
        const ver = (text.match(/<CDXML[^>]*\bCreationProgram="([^"]+)"/i) || [])[1];
        if (ver)
            out['Creator'] = ver.slice(0, 80);
        out['Fragments'] = (text.match(/<fragment\b/gi) || []).length;
        out['Atoms (nodes)'] = (text.match(/<n\b/gi) || []).length;
        out['Bonds'] = (text.match(/<b\b/gi) || []).length;
        out['Text labels'] = (text.match(/<t\b/gi) || []).length;
        return out;
    }
    const buf = await readSlice(file, 0, 64);
    if (ascii(buf, 0, 8) !== 'VjCD0100')
        return null;
    const out = { 'Format': 'ChemDraw binary (CDX)' };
    out['Signature'] = 'VjCD0100';
    out['Note'] = 'The structure itself is not read';
    return out;
}
// ============================================================================
// Axon Binary File (.abf) - Molecular Devices pCLAMP
// ============================================================================
const ABF_OP_MODES = { 1: 'event-driven variable-length', 2: 'event-driven fixed-length', 3: 'gap-free', 4: 'high-speed oscilloscope', 5: 'episodic stimulation' };
async function parseAbf(file) {
    const buf = await readSlice(file, 0, 512);
    if (buf.length < 16)
        return null;
    const sig = ascii(buf, 0, 4);
    if (sig !== 'ABF ' && sig !== 'ABF2')
        return null;
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const out = { 'Format': 'Axon Binary File (pCLAMP)' };
    if (sig === 'ABF2') {
        // ABF2: 'ABF2', then the version as four bytes: build, bugfix, minor, major.
        out['Format version'] = 'ABF2';
        if (buf[7])
            out['File version'] = buf[7] + '.' + buf[6];
        out['Note'] = 'The section table and sweeps are not read';
        return out;
    }
    // ABF1: 'ABF ' then f32 version at offset 4. Many fields are i16/i32/f32.
    const fileVer = dv.getFloat32(4, true);
    if (Number.isFinite(fileVer) && fileVer > 0)
        out['File version'] = fileVer.toFixed(2);
    const opMode = dv.getInt16(8, true);
    if (ABF_OP_MODES[opMode])
        out['Acquisition mode'] = ABF_OP_MODES[opMode];
    const adcChannels = dv.getInt16(120, true);
    if (adcChannels > 0 && adcChannels < 64)
        out['ADC channels'] = adcChannels;
    out['Note'] = 'The sweeps are not drawn';
    return out;
}
// ============================================================================
// NI TDMS (.tdms) - National Instruments LabVIEW
// ============================================================================
async function parseTdms(file) {
    const buf = await readSlice(file, 0, 28);
    if (buf.length < 28 || ascii(buf, 0, 4) !== 'TDSm')
        return null;
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const out = { 'Format': 'NI TDMS (LabVIEW measurement)' };
    // ToC bitmask @4, version @8, next-segment offset @12 (u64), raw-data offset @20.
    // kTocMetaData 1<<1, kTocNewObjList 1<<2, kTocRawData 1<<3,
    // kTocInterleavedData 1<<5, kTocBigEndian 1<<6, kTocDAQmxRawData 1<<7.
    // The ToC itself is always little-endian; the rest of the lead-in follows it.
    const toc = dv.getUint32(4, true);
    const le = !(toc & 0x40);
    const version = dv.getUint32(8, le);
    out['Version'] = version === 4713 ? '2.0 (4713)' : version === 4712 ? '1.0 (4712)' : String(version);
    const flags = [];
    if (toc & 0x2)
        flags.push('meta data');
    if (toc & 0x8)
        flags.push('raw data');
    if (toc & 0x80)
        flags.push('DAQmx raw data');
    if (toc & 0x20)
        flags.push('interleaved');
    if (toc & 0x40)
        flags.push('big-endian');
    if (toc & 0x4)
        flags.push('new object list');
    if (flags.length)
        out['Segment contains'] = flags.join(', ');
    const nextSeg = Number(dv.getBigUint64(12, le));
    if (Number.isFinite(nextSeg) && nextSeg > 0)
        out['First segment'] = fmtBytes(nextSeg + 28);
    out['Note'] = 'Groups, channels and properties are not read';
    return out;
}
// ============================================================================
// BrainVision EEG: .vhdr (header INI), .vmrk (markers) - text
// ============================================================================
async function parseBrainVision(file, ext) {
    const text = await readText(file, 1_000_000);
    if (!text)
        return null;
    if (ext === 'vmrk') {
        if (!/Brain\s*Vision/i.test(text) && !/\[Marker Infos\]/i.test(text))
            return null;
        const out = { 'Format': 'BrainVision markers (.vmrk)' };
        const dataFile = (text.match(/DataFile=([^\r\n]+)/i) || [])[1];
        if (dataFile)
            out['Data file'] = dataFile.trim();
        const markers = (text.match(/^Mk\d+=/gim) || []).length;
        out['Markers'] = markers.toLocaleString();
        const types = Array.from(new Set(Array.from(text.matchAll(/^Mk\d+=([^,]+),/gim)).map((m) => m[1].trim()))).filter(Boolean);
        if (types.length)
            out['Marker types'] = types.slice(0, 12).join(', ');
        return out;
    }
    // .vhdr - INI-style "Brain Vision Data Exchange Header File".
    if (!/Brain\s*Vision/i.test(text) && !/\[Common Infos\]/i.test(text))
        return null;
    const out = { 'Format': 'BrainVision header (.vhdr)' };
    const grab = (key) => { const m = text.match(new RegExp('^' + key + '=([^\\r\\n]+)', 'im')); return m ? m[1].trim() : null; };
    const dataFile = grab('DataFile');
    if (dataFile)
        out['Data file'] = dataFile;
    const markerFile = grab('MarkerFile');
    if (markerFile)
        out['Marker file'] = markerFile;
    const nch = grab('NumberOfChannels');
    if (nch)
        out['Channels'] = parseInt(nch, 10);
    const si = grab('SamplingInterval');
    if (si) {
        const us = parseFloat(si);
        out['Sampling interval'] = us + ' µs' + (us > 0 ? ' (' + Math.round(1e6 / us) + ' Hz)' : '');
    }
    const fmt = grab('DataFormat') || grab('BinaryFormat');
    if (fmt)
        out['Data format'] = fmt;
    const orient = grab('DataOrientation');
    if (orient)
        out['Orientation'] = orient;
    // Channel labels live under [Channel Infos] as "Ch1=label,ref,res,unit".
    const labels = Array.from(text.matchAll(/^Ch\d+=([^,\r\n]+)/gim)).map((m) => m[1].trim());
    if (labels.length)
        out._sections = [{ title: 'Channel labels (' + labels.length + ')', node: preBlock(labels.join(' ')) }];
    return out;
}
// ============================================================================
// Generic EEG container (.eeg / .cnt) - fail-soft identification
// ============================================================================
async function parseEeg(file, ext) {
    const buf = await readSlice(file, 0, 900);
    if (buf.length < 16)
        return null;
    if (ext === 'cnt') {
        // Neuroscan CNT begins with the ASCII tag "Version 3.0" in the SETUP block.
        const head = ascii(buf, 0, 20);
        if (!/^Version 3\.\d/.test(head))
            return null;
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const out = { 'Format': 'Neuroscan continuous EEG (.cnt)' };
        out['Header tag'] = head.trim();
        // Channel count is a u16 at offset 370 in the Neuroscan SETUP structure.
        const nchan = dv.getUint16(370, true);
        if (nchan > 0 && nchan < 1024)
            out['Channels'] = nchan;
        out['Note'] = 'The EEG traces are not drawn';
        return out;
    }
    // Bare .eeg: BrainVision binary data file (paired with .vhdr) - no own header.
    // Only claim it when the bytes look like a BrainVision text data file, else
    // fail soft so a misrouted .eeg falls back to the generic card.
    const head = ascii(buf, 0, 64);
    if (/Brain\s*Vision/i.test(head)) {
        return { 'Format': 'BrainVision EEG data (.eeg)', 'Note': 'Binary samples paired with a .vhdr header (channels/rate live there)' };
    }
    return null;
}
// ============================================================================
// EEGLAB .set - careful: also a generic extension. .set is a MAT-file (CFBF or
// MAT 5 "MATLAB 5.0"), or HDF5 (v7.3). Fail soft otherwise.
// ============================================================================
async function parseEeglabSet(file) {
    const buf = await readSlice(file, 0, 128);
    if (buf.length < 16)
        return null;
    const head = ascii(buf, 0, 19);
    const isMat5 = head.startsWith('MATLAB 5.0 MAT-file');
    const isHdf5 = buf[0] === 0x89 && ascii(buf, 1, 3) === 'HDF';
    if (!isMat5 && !isHdf5)
        return null; // not an EEGLAB MAT-file - bail
    const out = { 'Format': 'EEGLAB dataset (.set)' };
    out['Container'] = isHdf5 ? 'HDF5 (MAT v7.3)' : 'MAT-file v5';
    if (isMat5) {
        const desc = ascii(buf, 0, 116).trim();
        if (desc)
            out['Header'] = desc.slice(0, 100);
    }
    out['Note'] = 'Channels, sampling rate and events are not read from the EEG structure';
    return out;
}
// ============================================================================
// FEA / CFD decks: Gmsh .msh, Abaqus/Nastran .inp, ANSYS .cdb - text
// ============================================================================
async function parseMsh(file) {
    const text = await readText(file, 2_000_000);
    if (!text || !/\$MeshFormat/.test(text))
        return null;
    const out = { 'Format': 'Gmsh mesh (.msh)' };
    const fmt = text.match(/\$MeshFormat\s*\r?\n\s*([\d.]+)\s+(\d+)\s+(\d+)/);
    if (fmt) {
        out['Version'] = fmt[1];
        out['Storage'] = fmt[2] === '0' ? 'ASCII' : 'binary';
    }
    const nodeM = text.match(/\$Nodes\s*\r?\n\s*([\d\s]+?)\r?\n/);
    if (nodeM) {
        const nums = nodeM[1].trim().split(/\s+/).map(Number);
        // v4 line is "numEntityBlocks numNodes minTag maxTag"; v2 is just "numNodes".
        out['Nodes'] = (nums.length >= 2 ? nums[1] : nums[0]).toLocaleString();
    }
    const elemM = text.match(/\$Elements\s*\r?\n\s*([\d\s]+?)\r?\n/);
    if (elemM) {
        const nums = elemM[1].trim().split(/\s+/).map(Number);
        out['Elements'] = (nums.length >= 2 ? nums[1] : nums[0]).toLocaleString();
    }
    const pn = (text.match(/\$PhysicalNames\s*\r?\n\s*(\d+)/) || [])[1];
    if (pn)
        out['Physical groups'] = parseInt(pn, 10);
    return out;
}
async function parseInp(file) {
    const text = await readText(file, 2_000_000);
    if (!text)
        return null;
    // Abaqus/Nastran/CalculiX decks are keyword text. Abaqus uses "*KEYWORD";
    // Nastran uses fixed/free-field "GRID"/"CHEXA"/"BEGIN BULK". Fail soft for the
    // many other .inp uses (config files etc.).
    const isAbaqus = /^\s*\*(NODE|ELEMENT|MATERIAL|STEP|HEADING|PART|INSTANCE)\b/im.test(text);
    const isNastran = /^\s*(BEGIN BULK|GRID\b|CHEXA|CTETRA|CQUAD4|SOL\s+\d)/im.test(text);
    if (!isAbaqus && !isNastran)
        return null;
    const out = { 'Format': isAbaqus ? 'Abaqus input deck (.inp)' : 'Nastran bulk data (.inp)' };
    if (isAbaqus) {
        const heading = (text.match(/^\s*\*HEADING\s*\r?\n([^\r\n*]+)/im) || [])[1];
        if (heading)
            out['Heading'] = heading.trim().slice(0, 100);
        out['Nodes'] = (text.match(/^\s*\*NODE\b/gim) || []).length + ' block(s)';
        out['Element blocks'] = (text.match(/^\s*\*ELEMENT\b/gim) || []).length;
        out['Materials'] = (text.match(/^\s*\*MATERIAL\b/gim) || []).length;
        out['Steps'] = (text.match(/^\s*\*STEP\b/gim) || []).length;
        const etypes = Array.from(new Set(Array.from(text.matchAll(/^\s*\*ELEMENT[^\r\n]*\bTYPE=([A-Za-z0-9]+)/gim)).map((m) => m[1])));
        if (etypes.length)
            out['Element types'] = etypes.slice(0, 12).join(', ');
    }
    else {
        out['GRID points'] = (text.match(/^\s*GRID\b/gim) || []).length.toLocaleString();
        const sol = (text.match(/^\s*SOL\s+(\d+)/im) || [])[1];
        if (sol)
            out['Solution sequence'] = 'SOL ' + sol;
        const elems = Array.from(new Set(Array.from(text.matchAll(/^\s*(C[A-Z0-9]{3,5})\b/gim)).map((m) => m[1].toUpperCase())));
        if (elems.length)
            out['Element cards'] = elems.slice(0, 12).join(', ');
    }
    return out;
}
async function parseCdb(file) {
    const text = await readText(file, 2_000_000);
    if (!text)
        return null;
    // ANSYS CDB archive: command-stream text with NBLOCK/EBLOCK and a leading
    // /COM or /PREP7 banner. Fail soft - .cdb is also a generic database ext.
    if (!/NBLOCK|EBLOCK|\/PREP7|\/COM,ANSYS|ET\s*,\s*\d/i.test(text))
        return null;
    const out = { 'Format': 'ANSYS CDB archive (.cdb)' };
    const banner = (text.match(/^\/COM,([^\r\n]+)/im) || [])[1];
    if (banner)
        out['Banner'] = banner.trim().slice(0, 100);
    // NBLOCK line is "NBLOCK,6,SOLID,    maxnode,    numnodes".
    const nb = text.match(/NBLOCK\s*,[^\r\n]*?,\s*(\d+)\s*,\s*(\d+)/i);
    if (nb)
        out['Nodes'] = parseInt(nb[2] || nb[1], 10).toLocaleString();
    const eb = text.match(/EBLOCK\s*,\s*\d+[^\r\n]*?,\s*(\d+)/i);
    if (eb)
        out['Element block size'] = parseInt(eb[1], 10).toLocaleString();
    const ets = Array.from(new Set(Array.from(text.matchAll(/^\s*ET\s*,\s*\d+\s*,\s*(\d+)/gim)).map((m) => m[1])));
    if (ets.length)
        out['Element types (ET)'] = ets.slice(0, 12).join(', ');
    const mps = (text.match(/^\s*MP\s*,/gim) || []).length;
    if (mps)
        out['Material props (MP)'] = mps;
    return out;
}
// ============================================================================
// Oscilloscope waveform (.wfm) - Tektronix / generic
// ============================================================================
async function parseWfm(file) {
    const buf = await readSlice(file, 0, 16);
    if (buf.length < 4)
        return null;
    // Tektronix WFM: bytes 0-1 = byte-order verifier (':WFM' rare); modern files
    // start with ':WFM#003' or 0x0F0F (endian) marker. Keep it identify-only.
    const head = ascii(buf, 0, 8);
    const out = { 'Format': 'Oscilloscope waveform (.wfm)' };
    if (head.startsWith(':WFM')) {
        out['Signature'] = head;
        out['Vendor'] = 'Tektronix';
    }
    else {
        out['Vendor'] = 'unknown (vendor-specific binary)';
    }
    out['Note'] = 'The samples are not decoded, their layout differs by scope vendor';
    return out;
}
// ---------- dispatch ----------
export const PARSERS = {
    // Medical imaging
    dcm: (c) => parseDicom(c.file),
    dicom: (c) => parseDicom(c.file),
    nii: (c) => parseNifti(c.file),
    // Activity / fitness
    fit: (c) => parseFit(c.head, c.file),
    tcx: (c) => parseTcx(c.file),
    // Astronomy
    fits: (c) => parseFits(c.head, c.file),
    fts: (c) => parseFits(c.head, c.file),
    // Bio sequences
    fasta: (c) => parseFasta(c.file),
    fa: (c) => parseFasta(c.file),
    fna: (c) => parseFasta(c.file),
    faa: (c) => parseFasta(c.file),
    fastq: (c) => parseFastq(c.file),
    fq: (c) => parseFastq(c.file),
    // EDA / PCB
    gbr: (c) => parseGerber(c.file),
    gbl: (c) => parseGerber(c.file),
    gtl: (c) => parseGerber(c.file),
    drl: (c) => parseExcellon(c.file),
    xln: (c) => parseExcellon(c.file),
    // SPICE
    cir: (c) => parseSpice(c.file),
    sp: (c) => parseSpice(c.file),
    spi: (c) => parseSpice(c.file),
    spice: (c) => parseSpice(c.file),
    // Biosignals
    edf: (c) => parseEdf(c.file),
    bdf: (c) => parseEdf(c.file),
    // Spectroscopy
    jdx: (c) => parseJcamp(c.file),
    dx: (c) => parseJcamp(c.file),
    // Stats datasets
    sav: (c) => parseSav(c.file),
    dta: (c) => parseDta(c.file),
    sas7bdat: (c) => parseSas(c.file),
    // Simulation mesh
    vtk: (c) => parseVtk(c.file, c.ext),
    vtu: (c) => parseVtk(c.file, c.ext),
    vtp: (c) => parseVtk(c.file, c.ext),
    vti: (c) => parseVtk(c.file, c.ext),
    vts: (c) => parseVtk(c.file, c.ext),
    vtr: (c) => parseVtk(c.file, c.ext),
    // R serialized data
    rds: (c) => parseRds(c.file, c.ext),
    rdata: (c) => parseRds(c.file, c.ext),
    rda: (c) => parseRds(c.file, c.ext),
    // Bio sequencing trace
    ab1: (c) => parseAb1(c.file),
    // DFT / computational chemistry structures
    poscar: (c) => parsePoscar(c.file),
    cube: (c) => parseCube(c.file),
    xsf: (c) => parseXsf(c.file),
    // ChemDraw
    cdx: (c) => parseCdx(c.file, c.ext),
    cdxml: (c) => parseCdx(c.file, c.ext),
    // Electrophysiology / instrumentation
    abf: (c) => parseAbf(c.file),
    tdms: (c) => parseTdms(c.file),
    // EEG / MEG
    vhdr: (c) => parseBrainVision(c.file, c.ext),
    vmrk: (c) => parseBrainVision(c.file, c.ext),
    cnt: (c) => parseEeg(c.file, c.ext),
    eeg: (c) => parseEeg(c.file, c.ext),
    set: (c) => parseEeglabSet(c.file),
    // SPICE netlist (extra)
    net: (c) => parseSpice(c.file),
    // FEA / CFD decks
    msh: (c) => parseMsh(c.file),
    inp: (c) => parseInp(c.file),
    cdb: (c) => parseCdb(c.file),
    // Oscilloscope waveform
    wfm: (c) => parseWfm(c.file),
    // Identification-only (rare AND hard)
    segy: (c) => parseSegy(c.file),
    sgy: (c) => parseSegy(c.file),
    bam: (c) => parseSamVcf(c.file, c.ext),
    sam: (c) => parseSamVcf(c.file, c.ext),
    vcf: (c) => parseSamVcf(c.file, c.ext),
    bcf: (c) => parseSamVcf(c.file, c.ext),
    hea: (c) => parseHea(c.file),
};
//# sourceMappingURL=parsers-sci.js.map