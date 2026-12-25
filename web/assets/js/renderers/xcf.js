/* Analyser - GIMP XCF viewer (.xcf)

   XCF has no baked composite. Unlike a PSD - which stores a flattened image
   alongside its layers - a GIMP file is ONLY the layer stack, so showing the
   picture means compositing it here: walk the layer list, decode each layer's
   tile pyramid, apply its mask, opacity and blend mode, and paint bottom-up.

   Structure, briefly. A 14-byte magic carrying the version, then image width /
   height / base type, then a property list (compression, palette, ...). After
   that a list of pointers to layers, each of which has its own property list and
   a pointer to a "hierarchy" - a mip pyramid whose level 0 is the full-size
   image, itself divided into 64x64 tiles. Tiles are stored either raw, RLE'd per
   channel, or zlib'd; all three are handled below.

   Deliberate limits, each reported on screen rather than guessed at:
     - Only 8-bit precision is decoded. GIMP 2.10 can store 16/32-bit integer and
       float channels; those need a different tile reader and are rare in the
       wild, so the file is described instead of drawn.
     - Indexed and grayscale images are converted through the palette / channel
       replication; CMYK is not an XCF base type so does not arise.
     - A file whose canvas, layers and masks add up past XCF_PIXEL_BUDGET
       (limits.ts) is described rather than drawn, decided from the layer
       headers before any pixels are allocated.
     - The non-separable blend modes (hue, saturation, colour, value and the LCh
       and luminance ones) are named on the layer row and composited as Normal,
       the same honest fallback aseprite.js makes.

   Pointers are 32-bit up to version 10 and 64-bit from version 11, which is the
   single easiest thing to get wrong when reading one of these. */
import { el, row, fmtBytes, h3help, downloadBlob, inlineLoader, tooLargeCard } from '../core/util.js';
import { Reader, inflate } from '../core/binutil.js';
import { PREVIEW_EDGE, CANVAS_EDGE_MAX, XCF_EDGE_MAX, XCF_LAYERS_MAX, XCF_PIXEL_BUDGET, WALL_PARSE } from '../core/limits.js';
const TILE = 64;
// GIMP's XCF_TILE_MAX_DATA_LENGTH_FACTOR: its reader rejects any stored tile longer
// than 1.5x the tile's raw size, so no genuine file has one. A format constant.
const TILE_DATA_FACTOR = 1.5;
// PROP ids used here (the full list is much longer; the rest are skipped).
const PROP_END = 0, PROP_COLORMAP = 1, PROP_OPACITY = 6, PROP_MODE = 7, PROP_VISIBLE = 8, PROP_OFFSETS = 15, PROP_COMPRESSION = 17, PROP_APPLY_MASK = 11, PROP_GROUP_ITEM = 29, PROP_ITEM_PATH = 30, PROP_FLOAT_OPACITY = 33;
const BASE_TYPE = ['RGB', 'Grayscale', 'Indexed'];
// GIMP's blend modes, from PROP_MODE in the XCF spec
// (developer.gimp.org/core/standards/xcf). Numbering runs in two eras: 0-22 are the
// legacy modes, and 23+ are the "modern" set GIMP 2.10 writes. Both are mapped onto
// one internal id so the compositor only has one switch to satisfy.
const MODE_NAME = {
    0: 'Normal', 1: 'Dissolve', 2: 'Behind', 3: 'Multiply', 4: 'Screen',
    5: 'Overlay', 6: 'Difference', 7: 'Addition', 8: 'Subtract', 9: 'Darken only',
    10: 'Lighten only', 11: 'Hue', 12: 'Saturation', 13: 'Colour', 14: 'Value',
    15: 'Divide', 16: 'Dodge', 17: 'Burn', 18: 'Hard light', 19: 'Soft light',
    20: 'Grain extract', 21: 'Grain merge', 22: 'Colour erase',
    23: 'Overlay', 24: 'Hue (LCh)', 25: 'Chroma (LCh)', 26: 'Colour (LCh)', 27: 'Lightness (LCh)',
    28: 'Normal', 29: 'Behind', 30: 'Multiply', 31: 'Screen', 32: 'Difference',
    33: 'Addition', 34: 'Subtract', 35: 'Darken only', 36: 'Lighten only',
    37: 'Hue', 38: 'Saturation', 39: 'Colour', 40: 'Value',
    41: 'Divide', 42: 'Dodge', 43: 'Burn', 44: 'Hard light', 45: 'Soft light',
    46: 'Grain extract', 47: 'Grain merge', 48: 'Vivid light', 49: 'Pin light',
    50: 'Linear light', 51: 'Hard mix', 52: 'Exclusion', 53: 'Linear burn',
    54: 'Luma darken only', 55: 'Luma lighten only', 56: 'Luminance', 57: 'Colour erase',
    58: 'Erase', 59: 'Merge', 60: 'Split', 61: 'Pass through',
};
const PASS_THROUGH = 61;
// Internal blend ids the compositor implements.
var B;
(function (B) {
    B[B["Normal"] = 0] = "Normal";
    B[B["Multiply"] = 1] = "Multiply";
    B[B["Screen"] = 2] = "Screen";
    B[B["Overlay"] = 3] = "Overlay";
    B[B["Difference"] = 4] = "Difference";
    B[B["Addition"] = 5] = "Addition";
    B[B["Subtract"] = 6] = "Subtract";
    B[B["Darken"] = 7] = "Darken";
    B[B["Lighten"] = 8] = "Lighten";
    B[B["Divide"] = 9] = "Divide";
    B[B["Dodge"] = 10] = "Dodge";
    B[B["Burn"] = 11] = "Burn";
    B[B["HardLight"] = 12] = "HardLight";
    B[B["SoftLight"] = 13] = "SoftLight";
    B[B["GrainExtract"] = 14] = "GrainExtract";
    B[B["GrainMerge"] = 15] = "GrainMerge";
    B[B["Exclusion"] = 16] = "Exclusion";
    B[B["LinearBurn"] = 17] = "LinearBurn";
    B[B["NonSeparable"] = 18] = "NonSeparable";
})(B || (B = {}));
function modeToBlend(m) {
    switch (m) {
        case 3:
        case 30: return B.Multiply;
        case 4:
        case 31: return B.Screen;
        case 5:
        case 23: return B.Overlay;
        case 6:
        case 32: return B.Difference;
        case 7:
        case 33: return B.Addition;
        case 8:
        case 34: return B.Subtract;
        case 9:
        case 35: return B.Darken;
        case 10:
        case 36: return B.Lighten;
        case 15:
        case 41: return B.Divide;
        case 16:
        case 42: return B.Dodge;
        case 17:
        case 43: return B.Burn;
        case 18:
        case 44: return B.HardLight;
        case 19:
        case 45: return B.SoftLight;
        case 20:
        case 46: return B.GrainExtract;
        case 21:
        case 47: return B.GrainMerge;
        case 52: return B.Exclusion;
        case 53: return B.LinearBurn;
        case 11:
        case 12:
        case 13:
        case 14:
        case 24:
        case 25:
        case 26:
        case 27:
        case 37:
        case 38:
        case 39:
        case 40:
        case 54:
        case 55:
        case 56: return B.NonSeparable;
        default: return B.Normal;
    }
}
// GIMP RLE, per channel: an opcode byte, then either a repeated byte or a
// literal run. 127 and 128 escape to a 16-bit length.
function rleDecode(src, p, out, stride, count) {
    let written = 0;
    while (written < count && p < src.length) {
        const op = src[p++];
        if (op < 128) {
            let n = op + 1;
            if (op === 127) {
                n = (src[p] << 8) | src[p + 1];
                p += 2;
            }
            const v = src[p++];
            for (let i = 0; i < n && written < count; i++, written++)
                out[written * stride] = v;
        }
        else {
            let n = 256 - op;
            if (op === 128) {
                n = (src[p] << 8) | src[p + 1];
                p += 2;
            }
            for (let i = 0; i < n && written < count; i++, written++)
                out[written * stride] = src[p++];
        }
    }
    return p;
}
class XcfReader {
    r;
    wide; // 64-bit pointers (version >= 11)
    constructor(bytes, wide) {
        this.r = new Reader(bytes, false); // XCF is big-endian throughout
        this.wide = wide;
    }
    ptr() { return this.wide ? this.r.u64num() : this.r.u32(); }
    // A GIMP string: length INCLUDING the terminating NUL, then the bytes.
    str() {
        const n = this.r.u32();
        if (!n)
            return '';
        const b = this.r.bytes_(n);
        return new TextDecoder().decode(b.subarray(0, n - 1));
    }
}
// Read one hierarchy (level 0 only - the full-resolution image) into `bpp`
// interleaved bytes per pixel. `ew` x `eh` is the size the owning layer/mask
// header declared - the size the pixel budget was checked against - so a
// hierarchy claiming anything else is refused before it allocates.
async function readHierarchy(xr, bytes, at, compression, ew, eh) {
    xr.r.seek(at);
    const w = xr.r.u32(), h = xr.r.u32(), bpp = xr.r.u32();
    if (!w || !h || !bpp || bpp > 4 || w > XCF_EDGE_MAX || h > XCF_EDGE_MAX)
        return null;
    if (w !== ew || h !== eh)
        return null;
    const levelPtr = xr.ptr(); // level 0 = full size
    if (!levelPtr || levelPtr >= bytes.length)
        return null;
    xr.r.seek(levelPtr);
    const lw = xr.r.u32(), lh = xr.r.u32();
    if (lw !== w || lh !== h)
        return null;
    const tilesX = Math.ceil(w / TILE), tilesY = Math.ceil(h / TILE);
    const tilePtrs = [];
    for (let i = 0; i < tilesX * tilesY; i++) {
        const p = xr.ptr();
        if (!p)
            break;
        tilePtrs.push(p);
    }
    if (tilePtrs.length < tilesX * tilesY)
        return null;
    const px = new Uint8Array(w * h * bpp);
    for (let t = 0; t < tilePtrs.length; t++) {
        const tx = (t % tilesX) * TILE, ty = Math.floor(t / tilesX) * TILE;
        const tw = Math.min(TILE, w - tx), th = Math.min(TILE, h - ty);
        const n = tw * th;
        const tile = new Uint8Array(n * bpp);
        const start = tilePtrs[t];
        // Tiles are contiguous, so the next pointer bounds this one; the last runs
        // to the end of the file. GIMP never writes a compressed tile longer than
        // TILE_DATA_FACTOR x its raw size, so that bounds it too - otherwise a file
        // whose pointers all alias one spot would hand each tile the rest of the file.
        const end = Math.min(t + 1 < tilePtrs.length ? tilePtrs[t + 1] : bytes.length, start + Math.ceil(tile.length * TILE_DATA_FACTOR));
        if (start >= bytes.length)
            continue;
        const raw = bytes.subarray(start, Math.min(end, bytes.length));
        if (compression === 0) { // uncompressed, interleaved
            tile.set(raw.subarray(0, Math.min(tile.length, raw.length)));
        }
        else if (compression === 1) { // RLE, one plane per channel
            // rleDecode writes at most `n` values per plane, so a run length can never
            // push output past this tile, however many tiles alias the same bytes.
            let p = 0;
            for (let c = 0; c < bpp; c++)
                p = rleDecode(raw, p, tile.subarray(c), bpp, n);
        }
        else if (compression === 2) { // zlib, interleaved
            try {
                // Capped at this tile's own size (edge tiles are smaller than 64x64).
                const inf = await inflate(raw, 'deflate', tile.length, { partial: true });
                if (inf)
                    tile.set(inf.subarray(0, Math.min(tile.length, inf.length)));
            }
            catch (_) { /* leave the tile blank */ }
        }
        else {
            return null; // fractal: not produced by GIMP
        }
        for (let y = 0; y < th; y++) {
            const dst = ((ty + y) * w + tx) * bpp;
            px.set(tile.subarray(y * tw * bpp, (y + 1) * tw * bpp), dst);
        }
    }
    return { w, h, bpp, px };
}
/** Parse an XCF file: image properties, then every layer with its pixels and
    mask decoded. Returns null if the bytes aren't XCF. */
export async function parseXcf(bytes) {
    let magic = '';
    for (let i = 0; i < 14 && i < bytes.length; i++)
        magic += String.fromCharCode(bytes[i]);
    if (!magic.startsWith('gimp xcf '))
        return null;
    const vtxt = magic.slice(9, 13);
    const version = vtxt === 'file' ? 0 : parseInt(vtxt.replace(/^v/, ''), 10) || 0;
    const xr = new XcfReader(bytes, version >= 11);
    xr.r.seek(14);
    const width = xr.r.u32(), height = xr.r.u32(), baseType = xr.r.u32();
    const precision = version >= 4 ? xr.r.u32() : 0;
    if (!width || !height || width > XCF_EDGE_MAX || height > XCF_EDGE_MAX)
        return null;
    const doc = {
        version, width, height, baseType, precision,
        compression: 0, layers: [], colormap: null, undecodable: null,
    };
    // 8-bit only. v4-v6 wrote 0 for 8-bit; v7+ writes 100 (linear) or 150 (gamma).
    const eightBit = precision === 0 || precision === 100 || precision === 150;
    if (!eightBit) {
        doc.undecodable = 'this file stores ' +
            (precision >= 600 ? '32-bit floating point' : precision >= 500 ? '16-bit floating point'
                : precision >= 300 ? '32-bit integer' : '16-bit integer') +
            ' channels, and only 8-bit precision is decoded here';
    }
    // ---- image property list ----
    for (;;) {
        const type = xr.r.u32();
        const len = xr.r.u32();
        if (type === PROP_END)
            break;
        const next = xr.r.pos + len;
        if (type === PROP_COMPRESSION)
            doc.compression = xr.r.u8();
        else if (type === PROP_COLORMAP) {
            const n = xr.r.u32();
            if (n > 0 && n <= 256)
                doc.colormap = xr.r.bytes_(n * 3).slice();
        }
        if (next > bytes.length)
            break;
        xr.r.seek(next);
    }
    // ---- layer pointer list ----
    const layerPtrs = [];
    for (;;) {
        const p = xr.ptr();
        if (!p)
            break;
        if (p >= bytes.length || layerPtrs.length >= XCF_LAYERS_MAX)
            break;
        layerPtrs.push(p);
    }
    // Pass 1 reads every layer header (cheap); pass 2 decodes pixels, but only once
    // the total those headers declare is known to fit XCF_PIXEL_BUDGET.
    const pending = [];
    // XCF stores layers TOP first; compositing runs bottom-up, so reverse.
    for (const ptr of layerPtrs.slice().reverse()) {
        xr.r.seek(ptr);
        const lw = xr.r.u32(), lh = xr.r.u32(), ltype = xr.r.u32();
        const name = xr.str();
        const layer = {
            name: name || '(unnamed)', width: lw, height: lh, type: ltype,
            offsetX: 0, offsetY: 0, opacity: 1, visible: true, mode: 0,
            applyMask: true, group: false, depth: 1, rgba: null, mask: null,
        };
        for (;;) {
            const type = xr.r.u32();
            const len = xr.r.u32();
            if (type === PROP_END)
                break;
            const next = xr.r.pos + len;
            if (type === PROP_OPACITY)
                layer.opacity = xr.r.u32() / 255;
            else if (type === PROP_FLOAT_OPACITY)
                layer.opacity = xr.r.f32();
            else if (type === PROP_VISIBLE)
                layer.visible = xr.r.u32() !== 0;
            else if (type === PROP_MODE)
                layer.mode = xr.r.u32();
            else if (type === PROP_APPLY_MASK)
                layer.applyMask = xr.r.u32() !== 0;
            else if (type === PROP_OFFSETS) {
                layer.offsetX = xr.r.i32();
                layer.offsetY = xr.r.i32();
            }
            else if (type === PROP_GROUP_ITEM)
                layer.group = true;
            else if (type === PROP_ITEM_PATH)
                layer.depth = len / 4; // one uint32 per level
            if (next > bytes.length)
                break;
            xr.r.seek(next);
        }
        const hierarchyPtr = xr.ptr();
        const maskPtr = xr.ptr();
        pending.push({ layer, hierarchyPtr, maskPtr });
        doc.layers.push(layer);
    }
    // ---- pixel budget, checked before any layer is allocated ----
    if (!doc.undecodable) {
        if (width > CANVAS_EDGE_MAX || height > CANVAS_EDGE_MAX) {
            doc.undecodable = 'the ' + width + ' × ' + height + ' px canvas is wider than a browser canvas can hold (' +
                CANVAS_EDGE_MAX + ' px a side)';
        }
        else {
            let total = width * height;
            for (const { layer: l, maskPtr } of pending) {
                if (!l.width || !l.height)
                    continue;
                total += l.width * l.height * (maskPtr && l.applyMask ? 2 : 1);
            }
            if (total > XCF_PIXEL_BUDGET) {
                doc.undecodable = 'the canvas, layers and masks add up to ' + Math.round(total / 1e6) +
                    ' megapixels, more than the ' + Math.round(XCF_PIXEL_BUDGET / 1e6) +
                    ' megapixels decoded here on this device';
            }
        }
    }
    for (const { layer, hierarchyPtr, maskPtr } of pending) {
        const lw = layer.width, lh = layer.height, ltype = layer.type;
        if (!doc.undecodable && hierarchyPtr && hierarchyPtr < bytes.length && lw && lh) {
            const hier = await readHierarchy(xr, bytes, hierarchyPtr, doc.compression, lw, lh);
            if (hier)
                layer.rgba = hierarchyToRgba(hier, ltype, doc);
            // A layer mask is its own single-channel hierarchy, stored after the
            // layer's own; it multiplies the layer's alpha where applied.
            if (maskPtr && maskPtr < bytes.length && layer.applyMask) {
                xr.r.seek(maskPtr);
                xr.r.u32();
                xr.r.u32(); // mask width/height
                xr.str(); // mask name
                for (;;) { // mask property list
                    const type = xr.r.u32();
                    const len = xr.r.u32();
                    if (type === PROP_END)
                        break;
                    const next = xr.r.pos + len;
                    if (next > bytes.length)
                        break;
                    xr.r.seek(next);
                }
                const mh = xr.ptr();
                if (mh && mh < bytes.length) {
                    const mask = await readHierarchy(xr, bytes, mh, doc.compression, lw, lh);
                    if (mask) {
                        const m = new Uint8Array(lw * lh);
                        for (let i = 0; i < m.length; i++)
                            m[i] = mask.px[i * mask.bpp];
                        layer.mask = m;
                    }
                }
            }
        }
    }
    return doc;
}
// A decoded hierarchy -> RGBA, using the layer type and (for indexed) the
// image's colormap.
function hierarchyToRgba(hier, ltype, doc) {
    const { w, h, bpp, px } = hier;
    const out = new Uint8ClampedArray(w * h * 4);
    const n = w * h;
    for (let i = 0; i < n; i++) {
        const s = i * bpp, d = i * 4;
        if (ltype === 0 || ltype === 1) { // RGB / RGBA
            out[d] = px[s];
            out[d + 1] = px[s + 1];
            out[d + 2] = px[s + 2];
            out[d + 3] = ltype === 1 ? px[s + 3] : 255;
        }
        else if (ltype === 2 || ltype === 3) { // GRAY / GRAYA
            const v = px[s];
            out[d] = out[d + 1] = out[d + 2] = v;
            out[d + 3] = ltype === 3 ? px[s + 1] : 255;
        }
        else { // INDEXED / INDEXEDA
            const idx = px[s];
            const cm = doc.colormap;
            if (cm && idx * 3 + 2 < cm.length) {
                out[d] = cm[idx * 3];
                out[d + 1] = cm[idx * 3 + 1];
                out[d + 2] = cm[idx * 3 + 2];
            }
            out[d + 3] = ltype === 5 ? px[s + 1] : 255;
        }
    }
    return out;
}
// One channel of a separable blend, both operands 0-255.
function blendChannel(mode, b, s) {
    switch (mode) {
        case B.Multiply: return b * s / 255;
        case B.Screen: return 255 - (255 - b) * (255 - s) / 255;
        case B.Overlay: return b < 128 ? 2 * b * s / 255 : 255 - 2 * (255 - b) * (255 - s) / 255;
        case B.Difference: return Math.abs(b - s);
        case B.Addition: return Math.min(255, b + s);
        case B.Subtract: return Math.max(0, b - s);
        case B.Darken: return Math.min(b, s);
        case B.Lighten: return Math.max(b, s);
        case B.Divide: return s === 0 ? 255 : Math.min(255, b * 255 / s);
        case B.Dodge: return s >= 255 ? 255 : Math.min(255, b * 255 / (255 - s));
        case B.Burn: return s <= 0 ? 0 : 255 - Math.min(255, (255 - b) * 255 / s);
        case B.HardLight: return s < 128 ? 2 * s * b / 255 : 255 - 2 * (255 - s) * (255 - b) / 255;
        case B.SoftLight: {
            const bn = b / 255, sn = s / 255;
            const d = bn <= 0.25 ? ((16 * bn - 12) * bn + 4) * bn : Math.sqrt(bn);
            return 255 * (sn <= 0.5 ? bn - (1 - 2 * sn) * bn * (1 - bn) : bn + (2 * sn - 1) * (d - bn));
        }
        // GIMP's own pair: the difference from mid-grey, subtracted or added.
        case B.GrainExtract: return Math.max(0, Math.min(255, b - s + 128));
        case B.GrainMerge: return Math.max(0, Math.min(255, b + s - 128));
        case B.Exclusion: return b + s - 2 * b * s / 255;
        case B.LinearBurn: return Math.max(0, b + s - 255);
        default: return s;
    }
}
// Which layers to paint, and at what opacity. A group is stored before its children
// (top first) with a raster of its own that already holds them, so either the group
// is painted or its children are: the children only for a pass-through group or one
// whose raster did not decode, carrying the group's opacity down with them.
// shortcut: a mask on such a group is not applied, add it if a real file needs it.
function paintedLayers(layers) {
    const alpha = new Map();
    const inherited = [1]; // opacity handed down, per depth
    let covered = Infinity; // deeper layers are hidden or already painted
    for (let i = layers.length - 1; i >= 0; i--) {
        const l = layers[i];
        if (l.depth > covered)
            continue;
        covered = Infinity;
        const a = (inherited[l.depth - 1] ?? 1) * l.opacity;
        if (l.group && l.visible && (l.mode === PASS_THROUGH || !l.rgba)) {
            inherited[l.depth] = a;
            continue;
        }
        if (l.group)
            covered = l.depth;
        if (l.visible && l.rgba)
            alpha.set(l, a);
    }
    return alpha;
}
/** Composite the whole layer stack into one RGBA buffer, bottom layer first. */
export function compositeXcf(doc) {
    const { width: W, height: H } = doc;
    const dst = new Uint8ClampedArray(W * H * 4);
    const painted = paintedLayers(doc.layers);
    for (const layer of doc.layers) {
        const opacity = painted.get(layer);
        if (opacity === undefined || !layer.rgba)
            continue;
        const mode = modeToBlend(layer.mode);
        const sep = mode === B.NonSeparable ? B.Normal : mode;
        for (let y = 0; y < layer.height; y++) {
            const dy = layer.offsetY + y;
            if (dy < 0 || dy >= H)
                continue;
            for (let x = 0; x < layer.width; x++) {
                const dx = layer.offsetX + x;
                if (dx < 0 || dx >= W)
                    continue;
                const si = y * layer.width + x, s = si * 4, d = (dy * W + dx) * 4;
                let sa = (layer.rgba[s + 3] / 255) * opacity;
                if (layer.mask)
                    sa *= layer.mask[si] / 255;
                if (sa <= 0)
                    continue;
                const da = dst[d + 3] / 255;
                const outA = sa + da * (1 - sa);
                for (let c = 0; c < 3; c++) {
                    const bc = dst[d + c], sc = layer.rgba[s + c];
                    const blended = da > 0 ? blendChannel(sep, bc, sc) : sc;
                    const mixed = sc + (blended - sc) * da;
                    dst[d + c] = (mixed * sa + bc * da * (1 - sa)) / outA;
                }
                dst[d + 3] = outA * 255;
            }
        }
    }
    return dst;
}
/** Render a GIMP XCF document: the composited image plus the layer stack. */
export async function renderXcf(file, resultsEl) {
    if (file.size > WALL_PARSE) {
        resultsEl.appendChild(tooLargeCard(WALL_PARSE));
        return;
    }
    const loader = inlineLoader('Compositing layers…');
    resultsEl.appendChild(loader);
    let doc = null;
    try {
        doc = await parseXcf(new Uint8Array(await file.arrayBuffer()));
    }
    catch (_) {
        doc = null;
    }
    loader.remove();
    if (!doc) {
        resultsEl.appendChild(el('div', { class: 'anr-info' }, 'This file has a GIMP extension but its header does not parse as XCF.'));
        return;
    }
    const xcf = doc;
    if (!xcf.undecodable && xcf.layers.some((l) => l.rgba)) {
        const rgba = compositeXcf(xcf);
        const cv = document.createElement('canvas');
        cv.width = xcf.width;
        cv.height = xcf.height;
        cv.getContext('2d').putImageData(new ImageData(rgba, xcf.width, xcf.height), 0, 0);
        cv.style.maxWidth = '100%';
        cv.style.width = Math.min(xcf.width, PREVIEW_EDGE) + 'px';
        cv.style.height = 'auto';
        const card = el('div', { class: 'anr-card' });
        const [h, help] = h3help('Composite', 'GIMP files store no flattened image - unlike a PSD, an XCF is only its layer stack. This picture is composited here from those layers, applying each one’s mask, opacity and blend mode.');
        card.appendChild(h);
        card.appendChild(help);
        card.appendChild(el('div', {
            style: 'display:inline-block; border:1px solid var(--hairline); ' +
                'background:repeating-conic-gradient(#7a7a7a 0% 25%, #9a9a9a 0% 50%) 50% / 16px 16px;',
        }, [cv]));
        card.appendChild(el('div', { style: 'margin-top:10px;' }, [
            el('button', { type: 'button', class: 'anr-btn', onclick: () => {
                    cv.toBlob((b) => { if (b)
                        downloadBlob((file.name || 'image').replace(/\.[^.]+$/, '') + '.png', b); }, 'image/png');
                } }, 'Save composite (PNG)'),
        ]));
        resultsEl.appendChild(card);
    }
    else {
        resultsEl.appendChild(el('div', { class: 'anr-info' }, xcf.undecodable
            ? 'The layer stack is described below, but not drawn: ' + xcf.undecodable + '.'
            : 'No layer pixels could be decoded from this file, so only its structure is shown.'));
    }
    const info = el('div', { class: 'anr-card' });
    info.appendChild(el('h3', {}, 'Details'));
    const tbl = el('table', { class: 'anr-table' });
    tbl.appendChild(row('Canvas', xcf.width + ' × ' + xcf.height + ' px'));
    tbl.appendChild(row('Colour mode', BASE_TYPE[xcf.baseType] || ('type ' + xcf.baseType)));
    tbl.appendChild(row('XCF version', xcf.version === 0 ? 'v0 (original)' : 'v' + xcf.version));
    tbl.appendChild(row('Tile compression', ['None', 'RLE', 'zlib', 'Fractal'][xcf.compression] || String(xcf.compression)));
    tbl.appendChild(row('Layers', xcf.layers.length));
    if (xcf.colormap)
        tbl.appendChild(row('Palette colours', xcf.colormap.length / 3));
    tbl.appendChild(row('File size', fmtBytes(file.size)));
    info.appendChild(tbl);
    resultsEl.appendChild(info);
    if (xcf.layers.length) {
        const lc = el('div', { class: 'anr-card' });
        const [lh, lhelp] = h3help('Layers', 'Listed bottom to top - the order they composite in. Hue, saturation, colour and value are non-separable modes: they are read and named, but drawn as Normal here.');
        lc.appendChild(lh);
        lc.appendChild(lhelp);
        const lt = el('table', { class: 'anr-table' });
        for (const l of xcf.layers) {
            const bits = [MODE_NAME[l.mode] || ('mode ' + l.mode)];
            if (l.group)
                bits.unshift('group');
            bits.push(Math.round(l.opacity * 100) + '% opacity');
            if (l.width !== xcf.width || l.height !== xcf.height)
                bits.push(l.width + '×' + l.height);
            if (l.offsetX || l.offsetY)
                bits.push('at ' + l.offsetX + ',' + l.offsetY);
            if (l.mask)
                bits.push('masked');
            if (!l.visible)
                bits.push('hidden');
            if (modeToBlend(l.mode) === B.NonSeparable)
                bits.push('drawn as Normal');
            lt.appendChild(row(l.name, bits.join(' · ')));
        }
        lc.appendChild(lt);
        resultsEl.appendChild(lc);
    }
}
//# sourceMappingURL=xcf.js.map