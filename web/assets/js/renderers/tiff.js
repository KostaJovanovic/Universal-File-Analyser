/* Analyser - TIFF decoding: the streamed decoder and the multi-page extractor.
   Browsers can't decode TIFF at all. tiffStreamPreview decodes a TIFF's first
   image straight off the File (classic or BigTIFF, any size) in a pool of
   workers, strip by strip, into a preview; decodeTiffRegion serves the
   lightbox's full-detail zoom from the same pool. The DOM-free strip decoder
   is lib/tiff-strips.ts, run by lib/tiff-worker.ts.
   A TIFF is also a directory of images (IFDs): scanners, faxes and document tools
   often pack many pages into one .tif, so we walk the IFD chain in pure JS (cheap,
   no decode) to learn the page count and each page's size; only when there really
   are 2+ pages do we spin up ImageMagick to render them all to PNG for the shared
   embedded-images card. */
import { buildEmbeddedImagesCard } from './embedded-images.js';
import { WALL_PARSE, TIFF_PREVIEW_MAX_PX, CANVAS_EDGE_MAX, TIFF_DECODE_WORKERS, TIFF_STRIP_READ_MAX } from '../core/limits.js';
import { readImagesAsPngs } from './photo-convert.js';
import { el } from '../core/util.js';
import { openTiffStrips, stripBands } from '../lib/tiff-strips.js';
export { openTiffStrips };
// Worker pool for decodeTiffRegion: strips are independent Deflate streams, so up
// to TIFF_DECODE_WORKERS of them decode at once (one core each did ~45 s on a
// 6 GB file; decompression alone is most of that). Created on first use and kept
// for the page's life - the zoom detail reuses it. Empty when workers can't start,
// which makes every strip decode in this thread instead. A worker that dies (its
// script failed to load, say offline with a stale cache) is dropped and its jobs
// rejected with `dead`, which the caller answers by decoding that strip here -
// without that, a job posted to it would wait forever.
let pool = null;
const idle = [];
const waiting = [];
let jobSeq = 0;
const pending = new Map();
function dropWorker(w) {
    if (!pool || !pool.includes(w))
        return;
    pool.splice(pool.indexOf(w), 1);
    if (idle.includes(w))
        idle.splice(idle.indexOf(w), 1);
    try {
        w.terminate();
    }
    catch (_) { /* already gone */ }
    for (const [id, p] of pending) {
        if (p.w !== w)
            continue;
        pending.delete(id);
        p.reject(Object.assign(new Error('TIFF worker died'), { dead: true }));
    }
    if (!pool.length)
        while (waiting.length)
            waiting.shift()(null); // nothing left: decode here
}
function getPool() {
    if (pool)
        return pool;
    pool = [];
    const n = Math.max(1, Math.min(TIFF_DECODE_WORKERS, (navigator.hardwareConcurrency || 2) - 1));
    try {
        for (let i = 0; i < n; i++) {
            const w = new Worker(new URL('../lib/tiff-worker.js', import.meta.url), { type: 'module' });
            w.onmessage = (e) => {
                const p = pending.get(e.data.id);
                if (!p)
                    return;
                pending.delete(e.data.id);
                if (e.data.error)
                    p.reject(new Error(e.data.error));
                else
                    p.resolve(e.data);
            };
            w.onerror = (e) => { e.preventDefault(); dropWorker(w); };
            w.onmessageerror = () => dropWorker(w);
            pool.push(w);
            idle.push(w);
        }
    }
    catch (_) { /* no module workers: decode in this thread */ }
    return pool;
}
// A free worker (null when there is no pool), waiting for one if all are busy.
function acquire() {
    if (!getPool().length)
        return Promise.resolve(null);
    const w = idle.pop();
    return w ? Promise.resolve(w) : new Promise((res) => waiting.push(res));
}
function release(w) {
    if (!w || !pool || !pool.includes(w))
        return; // none, or dropped meanwhile
    const next = waiting.shift();
    if (next)
        next(w);
    else
        idle.push(w);
}
function runOn(w, src, job) {
    const id = ++jobSeq;
    return new Promise((resolve, reject) => {
        pending.set(id, { w, resolve, reject });
        try {
            w.postMessage({ id, src, job }, src instanceof ArrayBuffer ? [src] : []);
        }
        catch (e) {
            // The browser would not hand this strip over (cloning refused): decode it here.
            pending.delete(id);
            reject(Object.assign(new Error(String(e)), { dead: true }));
        }
    });
}
// Decode the rectangle [x0,x1) x [y0,y1) of a stripped TIFF straight off the File,
// box-averaging every s x s block into one output pixel. Only the strips the rows
// fall in are touched, and each row is un-predicted only as far as x1, so a small
// window of a huge file is cheap. Strips are READ here, in file order - one
// reader keeps a spinning disk streaming instead of seeking between parallel
// readers - and DECODED in the worker pool. Returns RGBA ImageData of
// ceil(w/s) x ceil(h/s), or null if aborted. onRows, if given, is handed each
// output band [r0, r1) as soon as it is complete - in whatever order strips
// finish - so the caller can paint the picture in as it decodes.
export async function decodeTiffRegion(t, x0, y0, x1, y1, s, onProgress, signal, onRows) {
    const { file, W, spp, comp, photo, pred, rps, offs, lens, rgb } = t;
    x0 = Math.max(0, x0 | 0);
    y0 = Math.max(0, y0 | 0);
    x1 = Math.min(W, Math.ceil(x1));
    y1 = Math.min(t.H, Math.ceil(y1));
    if (x1 <= x0 || y1 <= y0)
        return null;
    const ow = Math.ceil((x1 - x0) / s), oh = Math.ceil((y1 - y0) / s);
    const img = new ImageData(ow, oh), out = img.data;
    // Bands still waiting for rows: summed across the strips they straddle.
    const open = new Map();
    const finish = (b, sums, rows) => {
        for (let ox = 0, a = 0, q = b * ow * 4; ox < ow; ox++, a += 3, q += 4) {
            const n = rows * Math.min(s, x1 - x0 - ox * s);
            let r = sums[a] / n, g = sums[a + 1] / n, bl = sums[a + 2] / n;
            if (photo === 0) {
                r = 255 - r;
                g = 255 - g;
                bl = 255 - bl;
            } // WhiteIsZero
            out[q] = r;
            out[q + 1] = g;
            out[q + 2] = bl;
            out[q + 3] = 255;
        }
        if (onRows)
            onRows(img, b, b + 1);
    };
    let rowsIn = 0;
    const merge = (res) => {
        const n = ow * 3;
        for (let i = 0; i < res.counts.length; i++) {
            const b = res.b0 + i, part = res.sums.subarray(i * n, (i + 1) * n), need = Math.min(s, y1 - (y0 + b * s));
            let o = open.get(b);
            if (!o) {
                o = { sums: new Uint32Array(n), rows: 0 };
                open.set(b, o);
            }
            for (let k = 0; k < n; k++)
                o.sums[k] += part[k];
            o.rows += res.counts[i];
            rowsIn += res.counts[i];
            if (o.rows >= need) {
                open.delete(b);
                finish(b, o.sums, o.rows);
            }
        }
    };
    const k0 = Math.floor(y0 / rps), k1 = Math.ceil(y1 / rps);
    let done = 0;
    const jobs = [];
    for (let k = k0; k < k1 && !signal.aborted; k++) {
        const job = { comp, W, spp, pred, rgb, x0, x1, y0, s, rowStart: k * rps,
            useA: Math.max(y0, k * rps), useB: Math.min(y1, (k + 1) * rps) };
        const w = await acquire();
        if (signal.aborted) {
            release(w);
            break;
        }
        const blob = file.slice(offs[k], offs[k] + lens[k]);
        // A normal strip is read here (sequential I/O) and its bytes transferred; one
        // too big to hold goes as a Blob and the worker streams it.
        const src = lens[k] <= TIFF_STRIP_READ_MAX ? await blob.arrayBuffer() : blob;
        // A worker that died mid-job: decode the strip here (re-read - its bytes were transferred).
        const run = w ? runOn(w, src, job).catch((e) => { if (e && e.dead)
            return stripBands(blob, job); throw e; })
            : stripBands(src instanceof Blob ? src : new Uint8Array(src), job);
        const job_ = run.then((res) => { if (!signal.aborted)
            merge(res); }, () => { })
            .finally(() => { release(w); onProgress(++done / (k1 - k0)); });
        jobs.push(job_);
        // No worker: decode in this thread one strip at a time. Without this wait the
        // loop would read every strip up front - the whole file in memory at once.
        if (!w)
            await job_;
    }
    await Promise.all(jobs);
    if (signal.aborted)
        return null;
    // Not one row decoded (every strip unreadable): a failure, not a blank picture,
    // so the caller falls back to its old path.
    if (!rowsIn)
        return null;
    // Bands a short or corrupt strip left incomplete: average what did arrive.
    for (const [b, o] of open)
        if (o.rows)
            finish(b, o.sums, o.rows);
    return img;
}
// Decode a TIFF's first image whole into a JPEG of at most TIFF_PREVIEW_MAX_PX -
// the browser has no TIFF decoder and ImageMagick copies the whole file into its
// heap, so this is what opens a multi-GB print TIFF. The returned `strips` lets
// the lightbox decode any window of the original at full detail later. The
// preview canvas is handed to onCanvas before decoding starts and filled in
// strip by strip, so the caller can show the picture as it arrives.
export async function tiffStreamPreview(file, allowMulti, onProgress, signal, onCanvas) {
    const t = await openTiffStrips(file, allowMulti);
    if (!t)
        return null;
    const { W, H } = t;
    // Integer box factor; the edge cap keeps a long thin image inside the canvas side limit.
    const s = Math.max(1, Math.ceil(Math.sqrt(W * H / TIFF_PREVIEW_MAX_PX)), Math.ceil(Math.max(W, H) / CANVAS_EDGE_MAX));
    const cv = document.createElement('canvas');
    cv.width = Math.ceil(W / s);
    cv.height = Math.ceil(H / s);
    const ctx = cv.getContext('2d');
    if (onCanvas)
        onCanvas(cv);
    const img = await decodeTiffRegion(t, 0, 0, W, H, s, onProgress, signal, (im, r0, r1) => ctx.putImageData(im, 0, 0, 0, r0, im.width, r1 - r0));
    if (!img)
        return null;
    const blob = await new Promise((res) => cv.toBlob(res, 'image/jpeg', 0.92));
    if (!blob)
        return null;
    return {
        file: new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' }),
        width: W, height: H, scale: s, strips: t,
    };
}
// tiffStreamPreview shown live in `container`: a progress line over the picture,
// which fills in from the top as each strip decodes. Null on any failure.
export async function decodeTiffStreamed(file, container, signal) {
    const msg = el('div', { class: 'anr-info' }, 'Decoding TIFF…');
    const box = el('div', { class: 'anr-tiff-live' }, msg);
    container.innerHTML = '';
    container.appendChild(box);
    let res = null;
    try {
        res = await tiffStreamPreview(file, file.size > WALL_PARSE, (f) => { msg.textContent = f < 1 ? 'Decoding TIFF… ' + Math.round(f * 100) + '%' : 'Decoded - analysing…'; }, signal, (cv) => { box.appendChild(cv); });
    }
    catch (_) {
        res = null;
    }
    // On success the picture stays up until the photo analysis replaces the results.
    if (!res)
        box.remove();
    return res;
}
// Walk the TIFF IFD chain. Returns [{ w, h }, ...] (one per page) or null if the
// bytes aren't a classic TIFF. Dimensions are best-effort (0 if not inline).
export function tiffPages(buf) {
    if (!buf || buf.byteLength < 8)
        return null;
    const dv = new DataView(buf);
    const bo = dv.getUint16(0, false);
    let le;
    if (bo === 0x4949)
        le = true;
    else if (bo === 0x4D4D)
        le = false;
    else
        return null;
    const magic = dv.getUint16(2, le);
    if (magic !== 0x002A)
        return null; // 0x002B = BigTIFF, not walked here
    const n = buf.byteLength;
    const sizeOf = (type) => (type === 3 ? 2 : type === 4 || type === 13 ? 4 : type === 1 || type === 2 || type === 6 || type === 7 ? 1 : 0);
    const readVal = (pos, type) => (type === 3 ? dv.getUint16(pos, le) : dv.getUint32(pos, le));
    const pages = [];
    let ifd = dv.getUint32(4, le);
    const seen = new Set();
    while (ifd && ifd + 2 <= n && !seen.has(ifd) && pages.length < 4096) {
        seen.add(ifd);
        const count = dv.getUint16(ifd, le);
        const base = ifd + 2;
        if (base + count * 12 + 4 > n)
            break;
        let w = 0, h = 0;
        for (let i = 0; i < count; i++) {
            const e = base + i * 12;
            const tag = dv.getUint16(e, le);
            if (tag !== 256 && tag !== 257)
                continue; // ImageWidth / ImageLength
            const type = dv.getUint16(e + 2, le);
            if (!sizeOf(type))
                continue;
            const v = readVal(e + 8, type);
            if (tag === 256)
                w = v;
            else
                h = v;
        }
        pages.push({ w, h });
        ifd = dv.getUint32(base + count * 12, le);
    }
    return pages.length ? pages : null;
}
// Build the "Embedded images" card for a multi-page TIFF, or null if it's a single
// page (or not a walkable TIFF). Decodes via ImageMagick only when worthwhile.
export async function buildTiffPagesCard(file, signal, container) {
    if (file.size > WALL_PARSE)
        return null; // the page walk reads the whole file
    let pages = null;
    try {
        pages = tiffPages(await file.arrayBuffer());
    }
    catch (_) {
        pages = null;
    }
    if (!pages || pages.length < 2)
        return null; // single-page TIFF: nothing extra to show
    const baseName = (file.name || 'document').replace(/\.[^/.]+$/, '');
    const rendered = await readImagesAsPngs(file, container);
    if (signal && signal.aborted)
        return null;
    if (!rendered.length)
        return null;
    const items = rendered.map((r, i) => ({
        width: r.width || (pages[i] && pages[i].w) || 0,
        height: r.height || (pages[i] && pages[i].h) || 0,
        label: 'Page ' + (i + 1),
        bytes: r.blob.size,
        viewBlob: r.blob,
        downloadBlob: r.blob,
        downloadName: baseName + '_page' + (i + 1) + '.png',
    }));
    return buildEmbeddedImagesCard({
        title: 'Pages',
        hint: rendered.length + ' pages in this TIFF, each converted to a PNG image. Web browsers cannot show TIFF files directly, so every page is drawn out here for you.',
        items, signal, resultsEl: container, sourceFile: file,
    });
}
//# sourceMappingURL=tiff.js.map