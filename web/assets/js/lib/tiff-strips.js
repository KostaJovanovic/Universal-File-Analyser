/* Analyser - the DOM-free half of the streamed TIFF decoder (renderers/tiff.ts).

   openTiffStrips reads a TIFF's first image directory; stripBands decodes ONE
   strip of it into per-band partial sums. A strip is the unit of work because
   strips are independent Deflate streams, so they can be decoded in parallel:
   lib/tiff-worker.ts runs stripBands off the main thread, and renderers/tiff.ts
   merges the partial sums (an output band of s rows can straddle two strips)
   and paints each band as it completes. Imported by both, so it must stay free
   of DOM types - it compiles under the WebWorker lib too. */
// Tags the streamed decode needs; everything else in the IFD (XMP, ICC, IPTC) is
// left to exifr, so its out-of-line data is never fetched here.
const STREAM_TAGS = new Set([256, 257, 258, 259, 262, 273, 277, 278, 279, 284, 317, 322, 339]);
// Read a TIFF's first image directory and check the streamed decoder can handle
// it: classic TIFF and BigTIFF; 8-bit grey or RGB(A), chunky, stripped,
// uncompressed or Deflate, with or without the horizontal predictor. Anything
// else is null and the caller keeps its old path. A file with more images than
// the first is null unless `allowMulti` (the ImageMagick pages card handles
// those when it can).
export async function openTiffStrips(file, allowMulti) {
    const rd = async (pos, len) => new DataView(await file.slice(pos, pos + len).arrayBuffer());
    const h = await rd(0, 16);
    if (h.byteLength < 8)
        return null;
    const bo = h.getUint16(0, false);
    if (bo !== 0x4949 && bo !== 0x4D4D)
        return null;
    const le = bo === 0x4949;
    const magic = h.getUint16(2, le), big = magic === 43;
    if (!big && magic !== 42)
        return null;
    if (big && (h.byteLength < 16 || h.getUint16(4, le) !== 8))
        return null;
    const u64 = (dv, p) => Number(dv.getBigUint64(p, le));
    const ent = big ? 20 : 12, cntSize = big ? 8 : 2, valSize = big ? 8 : 4;
    const ifd = big ? u64(h, 8) : h.getUint32(4, le);
    if (!ifd || ifd + cntSize > file.size)
        return null;
    const cdv = await rd(ifd, cntSize);
    const count = big ? u64(cdv, 0) : cdv.getUint16(0, le);
    if (!count || count > 4096)
        return null;
    const dir = await rd(ifd + cntSize, count * ent + valSize);
    if (dir.byteLength < count * ent + valSize)
        return null;
    const next = big ? u64(dir, count * ent) : dir.getUint32(count * ent, le);
    if (next && !allowMulti)
        return null;
    const SZ = { 1: 1, 3: 2, 4: 4, 13: 4, 16: 8, 18: 8 };
    const tags = new Map();
    for (let i = 0; i < count; i++) {
        const e = i * ent, tag = dir.getUint16(e, le), sz = SZ[dir.getUint16(e + 2, le)];
        const n = big ? u64(dir, e + 4) : dir.getUint32(e + 4, le);
        if (!STREAM_TAGS.has(tag) || !sz || n > 1e6)
            continue;
        const vp = e + (big ? 12 : 8);
        const src = n * sz <= valSize ? new DataView(dir.buffer, vp, n * sz)
            : await rd(big ? u64(dir, vp) : dir.getUint32(vp, le), n * sz);
        if (src.byteLength < n * sz)
            return null;
        const vals = [];
        for (let k = 0, p = 0; k < n; k++, p += sz) {
            vals.push(sz === 1 ? src.getUint8(p) : sz === 2 ? src.getUint16(p, le) : sz === 4 ? src.getUint32(p, le) : u64(src, p));
        }
        tags.set(tag, vals);
    }
    const one = (t, d) => (tags.get(t) || [d])[0];
    const W = one(256, 0), H = one(257, 0), spp = one(277, 1), comp = one(259, 1);
    const photo = one(262, -1), pred = one(317, 1), rps = Math.min(one(278, H), H);
    const offs = tags.get(273), lens = tags.get(279);
    if (!W || !H || rps < 1 || !offs || !lens || offs.length < Math.ceil(H / rps) || lens.length < offs.length)
        return null;
    if ((tags.get(258) || [1]).some((b) => b !== 8) || one(284, 1) !== 1 || one(339, 1) !== 1 || tags.has(322))
        return null;
    if ((comp !== 1 && comp !== 8 && comp !== 32946) || (pred !== 1 && pred !== 2))
        return null;
    // Deflate needs DecompressionStream (Chrome 80, Firefox 113, Safari 16.4). Without
    // it every strip would fail and the picture come out blank - decline instead.
    if (comp !== 1 && typeof DecompressionStream === 'undefined')
        return null;
    const rgb = photo === 2 && spp >= 3;
    if (!rgb && photo !== 0 && photo !== 1)
        return null;
    return { file, W, H, spp, comp, photo, pred, rps, offs, lens, rgb };
}
// Decode one strip (its compressed bytes, or a Blob of them) and box-sum the rows
// [useA, useB) into the output bands they fall in. Band b covers region rows
// [y0 + b*s, y0 + (b+1)*s); this strip touches bands [b0, b0 + counts.length).
// Returns per band the R,G,B sums for each output column (ow*3 Uint32 each) and
// how many rows went in - a band split across two strips is completed by the
// caller adding both halves. Each row is un-predicted only as far as x1. A strip
// that ends early (truncated file) just contributes fewer rows; a corrupt one
// throws.
export async function stripBands(src, j) {
    const { comp, W, spp, pred, rgb, x0, x1, y0, s, rowStart, useA, useB } = j;
    const ow = Math.ceil((x1 - x0) / s);
    const b0 = Math.floor((useA - y0) / s), nb = Math.floor((useB - 1 - y0) / s) + 1 - b0;
    const sums = new Uint32Array(nb * ow * 3), counts = new Uint32Array(nb);
    const rowBytes = W * spp, predEnd = x1 * spp, c1 = rgb ? 1 : 0, c2 = rgb ? 2 : 0;
    const row = new Uint8Array(rowBytes);
    let y = rowStart, fill = 0;
    const addRow = () => {
        if (pred === 2)
            for (let i = spp; i < predEnd; i++)
                row[i] += row[i - spp];
        const b = Math.floor((y - y0) / s) - b0;
        counts[b]++;
        for (let ox = 0, a = b * ow * 3, i = x0 * spp; ox < ow; ox++, a += 3) {
            const end = Math.min(x1, x0 + (ox + 1) * s) * spp;
            let r = 0, g = 0, bl = 0;
            for (; i < end; i += spp) {
                r += row[i];
                g += row[i + c1];
                bl += row[i + c2];
            }
            sums[a] += r;
            sums[a + 1] += g;
            sums[a + 2] += bl;
        }
    };
    let stream = (src instanceof Blob ? src : new Blob([src])).stream();
    if (comp !== 1)
        stream = stream.pipeThrough(new DecompressionStream('deflate'));
    const reader = stream.getReader();
    try {
        while (y < useB) {
            const { done, value } = await reader.read();
            if (done)
                break;
            for (let p = 0; p < value.length && y < useB;) {
                const take = Math.min(rowBytes - fill, value.length - p);
                row.set(value.subarray(p, p + take), fill);
                fill += take;
                p += take;
                if (fill === rowBytes) {
                    if (y >= useA)
                        addRow();
                    y++;
                    fill = 0;
                }
            }
        }
    }
    finally {
        reader.cancel().catch(() => { });
    }
    return { b0, sums, counts };
}
//# sourceMappingURL=tiff-strips.js.map