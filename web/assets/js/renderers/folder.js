/* Analyser - folder overview
   Recursively walks a dropped folder via webkitGetAsEntry
   and renders a treemap + summary using the shared folder/archive modules. */
import { el, row, inlineLoader, probeReadable, asciiBar, copyText, desktopFile, errorCard } from '../core/util.js';
import { findBytes } from '../core/binutil.js';
import { normalizeFolder, renderBreakdownCards, renderViewToggle, extOf, isZipBlob, edaProjectItems, showEdaProject } from './folder-archive-shared.js';
import { ARCHIVE_EXTS, RAW_EXTS, HEIC_EXTS } from '../core/formats.js';
import { CONVERT_TIMEOUT_MS } from '../core/limits.js';
// Marks a tree leaf (file) so directory objects can never be mistaken for files.
const LEAF = Symbol('leaf');
// ---- openability probe (the "which files can't be opened" scan) ----------
// The app treats a file as "can't be opened" only when its sole viewer path
// fails outright: bytes that won't read (cloud-only/permission), a HEIC that
// won't convert, or a RAW with neither a usable embedded preview nor a working
// full decode. Everything else it can always show (metadata, a hex dump, or a
// "browser can't preview this" banner), so it counts as openable. This probe
// mirrors that decision file-by-file without rendering anything.
function withTimeout(p, ms) {
    return new Promise((resolve, reject) => {
        let done = false;
        const t = setTimeout(() => { if (!done) {
            done = true;
            reject(new Error('timed out'));
        } }, ms);
        p.then((v) => { if (!done) {
            done = true;
            clearTimeout(t);
            resolve(v);
        } }, (e) => { if (!done) {
            done = true;
            clearTimeout(t);
            reject(e);
        } });
    });
}
async function decodes(blob) {
    try {
        const bmp = await createImageBitmap(blob);
        if (bmp && bmp.close)
            bmp.close();
        return true;
    }
    catch (_) {
        return false;
    }
}
// Decide whether a HEIC/HEIF file is decodable WITHOUT decoding any pixels.
// heic2any (libheif) taking ~1s per file just to confirm it opens is wasteful in
// a folder scan, so instead we read the ISOBMFF container: a HEIF `ftyp` brand
// plus an HEVC image (an `hvcC` config box and a `pict` handler in the `meta`
// box) is exactly what libheif decodes. Returns true (decodable) or null
// (couldn't tell - the caller falls back to a real decode).
//
// The boxes are walked by reading HEADERS ONLY and skipping each box's body via
// offset arithmetic, so the multi-megabyte `mdat` pixel payload is never read.
// This matters because box order varies wildly: iPhone writes `meta` first, but
// Samsung writes `mdat` first and `meta` near the END of the file - a fixed
// front-of-file read would miss it and force the slow decode.
async function heicDecodableFast(file) {
    try {
        const slice = async (off, len) => new Uint8Array(await file.slice(off, off + len).arrayBuffer());
        const tagAt = (buf, o) => String.fromCharCode(buf[o], buf[o + 1], buf[o + 2], buf[o + 3]);
        const HEIF_BRANDS = new Set(['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1', 'heif', 'hevm', 'hevs']);
        let p = 0, brandOk = false;
        for (let i = 0; i < 64 && p + 8 <= file.size; i++) {
            const hb = await slice(p, 32); // box header (room for a 64-bit size / small ftyp)
            if (hb.length < 8)
                break;
            const dv = new DataView(hb.buffer);
            let size = dv.getUint32(0);
            const type = tagAt(hb, 4);
            let hdr = 8;
            if (size === 1) {
                if (hb.length < 16)
                    break;
                size = Number(dv.getBigUint64(8));
                hdr = 16;
            }
            else if (size === 0) {
                size = file.size - p;
            }
            if (size < hdr)
                break;
            if (type === 'ftyp') {
                const fb = size <= hb.length ? hb : await slice(p, Math.min(size, 256));
                for (let q = 8; q + 4 <= Math.min(size, fb.length); q += 4) {
                    if (q === 12)
                        continue; // skip minor_version
                    if (HEIF_BRANDS.has(tagAt(fb, q))) {
                        brandOk = true;
                        break;
                    }
                }
            }
            else if (type === 'meta') {
                if (!brandOk)
                    return null;
                const meta = await slice(p + hdr, Math.min(size - hdr, 1024 * 1024));
                const has = (tag) => findBytes(meta, Array.from(tag, (c) => c.charCodeAt(0))) >= 0;
                return has('hvcC') && has('pict') ? true : null;
            }
            p += size;
        }
        return null; // no meta box reached - let a real decode decide
    }
    catch (_) {
        return null;
    }
}
async function probeOpenable(file) {
    if (!file)
        return { ok: false, reason: 'No file data available', cloud: true };
    if (file.size === 0)
        return { ok: true }; // opens, just nothing to show
    if (await probeReadable(file)) {
        return { ok: false, reason: 'Bytes could not be read (cloud-only file, or no permission)', cloud: true };
    }
    const ext = extOf(file.name);
    if (HEIC_EXTS.has(ext)) {
        // Fast path: confirm it's a decodable HEVC-coded HEIF from the container
        // alone (~1ms), instead of a full ~1s libheif pixel decode per file.
        const fast = await heicDecodableFast(file);
        if (fast === true)
            return { ok: true };
        if (await decodes(file))
            return { ok: true }; // Safari decodes HEIC natively
        // Inconclusive or structurally suspect (fast === null/false): confirm with a
        // real decode so a genuinely-broken file is still caught accurately.
        try {
            const m = await import('./photo-convert.js');
            const jpg = await withTimeout(m.convertHeic(file), CONVERT_TIMEOUT_MS);
            if (await decodes(jpg))
                return { ok: true };
        }
        catch (_) { }
        return { ok: false, reason: 'HEIC/HEIF could not be decoded' };
    }
    if (RAW_EXTS.has(ext)) {
        const m = await import('./photo-convert.js');
        // Sigma Foveon X3F embeds a full-res JPEG in its container (not findable by
        // the TIFF/byte-scan extractors) - read it straight from the X3F directory.
        if (ext === 'x3f') {
            try {
                const p = await m.extractX3fPreview(file);
                if (await decodes(p))
                    return { ok: true };
            }
            catch (_) { }
        }
        // Fast path: a JPEG preview baked into the RAW (no WASM needed).
        let prev = null;
        try {
            const j = await m.extractRawJpegs(file, { max: 1 });
            if (j && j[0])
                prev = j[0].blob;
        }
        catch (_) { }
        if (!prev) {
            try {
                prev = await m.extractRawPreview(file);
            }
            catch (_) { }
        }
        if (prev && await decodes(prev))
            return { ok: true };
        // Slow path 1: ImageMagick-WASM.
        try {
            const jpg = await withTimeout(m.convertWithImageMagick(file, null), CONVERT_TIMEOUT_MS);
            if (await decodes(jpg))
                return { ok: true };
        }
        catch (_) { }
        // Slow path 2: full libraw demosaic - the viewer's last resort, so the scan
        // verdict matches what actually happens when you open the file.
        try {
            const jpg = await withTimeout(m.demosaicRaw(file, null), CONVERT_TIMEOUT_MS);
            if (await decodes(jpg))
                return { ok: true };
        }
        catch (_) { }
        return { ok: false, reason: 'No usable preview and the RAW could not be decoded' };
    }
    // A file the extension classifier sends to a dedicated renderer opens as its
    // type (HEIC/RAW were decided above). Everything else - an unrecognised
    // extension OR no extension at all - can only open by content or as a text/hex
    // view, so probe the bytes and decide. The three hooks are the drop path's own
    // classifier, content resolver and text test, published by app.js, so the scan
    // can't disagree with what opens.
    const cls = window._anrClassify(file);
    if (cls !== 'unknown' && cls !== 'extensionless')
        return { ok: true };
    // Content covers images saved under an odd/absent extension, the niche game/dev
    // magics, git objects and CSV.
    if ((await window._anrResolveContent(file)).kind !== 'unknown')
        return { ok: true };
    // Readable text opens fine (an extensionless LICENSE / README / Makefile shows
    // as text); a binary with no recognised type only opens as a raw hex dump, so
    // flag it - including extensionless binaries, which used to slip through.
    if (await window._anrReadableText(file))
        return { ok: true };
    return { ok: false, reason: extOf(file.name)
            ? 'Unrecognised file type - opens only as a raw hex dump'
            : 'No extension and unreadable binary content - opens only as a hex dump' };
}
function renderScanReport(host, total, failures, cancelled, checked) {
    host.innerHTML = '';
    if (!failures.length) {
        host.appendChild(el('p', { class: 'anr-scan-ok' }, cancelled
            ? 'Checked ' + checked + ' of ' + total + ' files before stopping - all of them open.'
            : 'All ' + total + ' files open in Analyser.'));
        return;
    }
    host.appendChild(el('p', { class: 'anr-scan-bad' }, cancelled
        ? checked + ' of ' + total + ' files checked - ' + failures.length + ' can’t be opened:'
        : failures.length + ' of ' + total + ' files can’t be opened:'));
    // "Copy paths" - one representative path per unsupported format, skipping the
    // cloud-only / unreadable failures (those aren't a format problem, just files
    // that never downloaded). Format key = extension, or the lowercased basename
    // for extensionless files (so COPYING / LICENSE / Makefile each count once but
    // duplicate copies across sub-folders collapse to a single path).
    const formatKey = (path) => {
        const name = path.split('/').pop() || path;
        const ext = extOf(name);
        return ext ? ext : name.toLowerCase();
    };
    const samplePaths = [];
    const seenFmts = new Set();
    for (const f of failures) {
        if (f.cloud)
            continue;
        const k = formatKey(f.path);
        if (seenFmts.has(k))
            continue;
        seenFmts.add(k);
        samplePaths.push(f.path);
    }
    if (samplePaths.length) {
        const copyBtn = el('button', { type: 'button', class: 'anr-btn anr-scan-copy' }, 'Copy paths (' + samplePaths.length + ' format' + (samplePaths.length === 1 ? '' : 's') + ')');
        copyBtn.title = 'Copy one file path per unrecognised format (cloud-only files skipped)';
        copyBtn.addEventListener('click', async () => {
            const ok = await copyText(samplePaths.join('\n'));
            copyBtn.textContent = ok
                ? 'Copied ' + samplePaths.length + ' path' + (samplePaths.length === 1 ? '' : 's') + ' ✓'
                : 'Press Ctrl+C';
            setTimeout(() => {
                copyBtn.textContent = 'Copy paths (' + samplePaths.length + ' format' + (samplePaths.length === 1 ? '' : 's') + ')';
            }, 2200);
        });
        host.appendChild(copyBtn);
    }
    const list = el('ul', { class: 'anr-scan-list' });
    for (const f of failures) {
        list.appendChild(el('li', {}, [
            el('span', { class: 'anr-scan-path' }, f.path),
            el('span', { class: 'anr-scan-reason' }, f.reason || 'Could not be opened'),
        ]));
    }
    host.appendChild(list);
}
function readEntries(reader) {
    return new Promise((resolve, reject) => {
        const all = [];
        (function read() {
            reader.readEntries((entries) => {
                if (!entries.length)
                    return resolve(all);
                all.push(...entries);
                read();
            }, reject);
        })();
    });
}
function entryToFile(entry) {
    return new Promise((resolve, reject) => entry.file(resolve, reject));
}
// How many FileSystem API calls to keep in flight at once. Every entry.file()
// and readEntries() is a round-trip to the browser's file layer; issuing them
// strictly one after another (which this used to do, via `await` per child in a
// depth-first recursion) meant a folder of N files took N serialised
// round-trips. On a large tree that reads as "it just loads forever".
const WALK_CONCURRENCY = 32;
// Terminal condition for a pathological tree. Without it a deep enough folder
// has no bound at all, and the walk has to finish before anything is shown.
export const FOLDER_ENTRY_CAP = 100000;
function mapLimited(items, limit, fn) {
    // Small bounded-concurrency map: keeps `limit` promises in flight, preserving
    // input order in the result.
    return new Promise((resolve) => {
        const out = new Array(items.length);
        let next = 0, done = 0;
        if (!items.length)
            return resolve(out);
        const startOne = () => {
            const i = next++;
            if (i >= items.length)
                return;
            Promise.resolve(fn(items[i], i)).then((v) => { out[i] = v; }, () => { out[i] = undefined; })
                .then(() => {
                if (++done === items.length)
                    resolve(out);
                else
                    startOne();
            });
        };
        for (let i = 0; i < Math.min(limit, items.length); i++)
            startOne();
    });
}
// Breadth-first walk with bounded parallelism. `opts.shouldStop()` is polled
// between batches so Cancel takes effect during the walk rather than after it,
// and `opts.onProgress(count)` reports files found so far.
async function walkTree(roots, opts = {}) {
    const shouldStop = opts.shouldStop || (() => false);
    const onProgress = opts.onProgress;
    // The walk result is an array of entries that also carries end-of-walk flags,
    // so the caller can tell "these are all the files" from "we hit the cap",
    // "the user cancelled" or "some could not be read" without a second return
    // value.
    const out = [];
    let level = roots.map((entry) => ({ entry, path: '' }));
    let truncated = false;
    let unreadable = 0;
    while (level.length && !shouldStop() && out.length < FOLDER_ENTRY_CAP) {
        // List every directory at this depth concurrently.
        const listings = await mapLimited(level, WALK_CONCURRENCY, async (d) => {
            try {
                return { d, children: await readEntries(d.entry.createReader()) };
            }
            catch (_) {
                unreadable++;
                return { d, children: [] };
            }
        });
        if (shouldStop())
            break;
        const nextLevel = [], fileEntries = [];
        for (const listing of listings) {
            if (!listing)
                continue;
            const base = listing.d.path + listing.d.entry.name + '/';
            for (const c of listing.children) {
                if (c.isDirectory)
                    nextLevel.push({ entry: c, path: base });
                else if (c.isFile)
                    fileEntries.push({ entry: c, path: base + c.name });
            }
        }
        // Resolve this depth's files concurrently, in batches so progress reports
        // and cancellation land partway through a very wide directory.
        for (let i = 0; i < fileEntries.length; i += WALK_CONCURRENCY * 8) {
            if (shouldStop())
                break;
            if (out.length >= FOLDER_ENTRY_CAP) {
                truncated = true;
                break;
            }
            const batch = fileEntries.slice(i, i + WALK_CONCURRENCY * 8);
            const resolved = await mapLimited(batch, WALK_CONCURRENCY, async (fe) => {
                try {
                    const file = await entryToFile(fe.entry);
                    return { path: fe.path, size: file.size, file };
                }
                catch (_) {
                    unreadable++;
                    return null;
                }
            });
            for (const f of resolved) {
                if (!f)
                    continue;
                if (out.length >= FOLDER_ENTRY_CAP) {
                    truncated = true;
                    break;
                }
                out.push(f);
            }
            if (onProgress)
                onProgress(out.length);
        }
        level = nextLevel;
    }
    if (level.length && out.length >= FOLDER_ENTRY_CAP)
        truncated = true;
    out.truncated = truncated;
    out.unreadable = unreadable;
    out.cancelled = shouldStop();
    return out;
}
export async function walkItems(dataTransfer, opts) {
    const items = dataTransfer.items;
    if (!items)
        return null;
    const entries = [];
    for (let i = 0; i < items.length; i++) {
        const entry = items[i].webkitGetAsEntry && items[i].webkitGetAsEntry();
        if (entry && entry.isDirectory)
            entries.push(entry);
    }
    if (!entries.length)
        return null;
    return walkTree(entries, opts || {});
}
export function renderFolder(files, resultsEl) {
    resultsEl.hidden = false;
    resultsEl.innerHTML = '';
    // walkTree stops at FOLDER_ENTRY_CAP so an enormous tree still finishes. Say
    // so rather than quietly showing a partial folder as if it were the whole one.
    if (files.truncated) {
        resultsEl.appendChild(el('div', { class: 'anr-info' }, 'This folder holds more than ' + FOLDER_ENTRY_CAP.toLocaleString()
            + ' files - showing the first ' + files.length.toLocaleString() + '.'));
    }
    if (files.unreadable) {
        resultsEl.appendChild(el('div', { class: 'anr-info' }, files.unreadable.toLocaleString() + (files.unreadable === 1 ? ' item' : ' items')
            + ' in this folder could not be read (no permission, or moved since) and ' + (files.unreadable === 1 ? 'is' : 'are') + ' not counted below.'));
    }
    const folderName = files.length ? files[0].path.split('/')[0] : 'folder';
    const items = normalizeFolder(files);
    // KiCad project detection (done early): when the folder is a KiCad project, the
    // combined board/schematic view is the main thing, so the generic folder
    // analysis (breakdown, treemap, openability) is rendered into a collapsible
    // container - `host` - that sits behind a "Show folder analysis" button, instead
    // of straight into resultsEl.
    const kiFiles = edaProjectItems('KiCad', files, (f) => f.path);
    const analysisHost = kiFiles ? el('div', { class: 'anr-folder-analysis', hidden: '' }) : null;
    const host = analysisHost || resultsEl;
    // Summary + breakdown cards (with folder name as extra row) - rendered
    // immediately so the Overview/File-types paint instantly for big folders.
    renderBreakdownCards(items, host, [
        row('Name', folderName)
    ]);
    // A folder holding an Altium or KiCad project gets its documents stitched into
    // one combined cross-probing view above the generic breakdown.
    const altFiles = edaProjectItems('Altium', files, (f) => f.path);
    if (altFiles)
        showEdaProject('Altium', resultsEl, altFiles, folderName);
    if (kiFiles) {
        showEdaProject('KiCad', resultsEl, kiFiles, folderName);
        // The folder analysis lives in `host` (analysisHost) - tuck it behind a button
        // below the project view.
        const toggle = el('button', { type: 'button', class: 'anr-btn anr-folder-analysis-toggle' }, 'Show folder analysis');
        toggle.addEventListener('click', () => {
            const reveal = analysisHost.hidden;
            analysisHost.hidden = !reveal;
            toggle.textContent = reveal ? 'Hide folder analysis' : 'Show folder analysis';
        });
        resultsEl.appendChild(toggle);
        resultsEl.appendChild(analysisHost);
    }
    // Openability check: walk every file and flag the ones the app can't open.
    if (files.length) {
        const scanCard = el('div', { class: 'anr-card anr-folder-scan' });
        scanCard.appendChild(el('h3', {}, 'Openability check'));
        scanCard.appendChild(el('p', { class: 'anr-folder-scan-intro' }, 'Check every file and flag the ones Analyser can’t open or doesn’t recognise - unknown file types, cloud-only files that won’t download, undecodable HEIC, and RAW with no usable preview. Large RAW folders may load the full decoder, so this can take a while.'));
        const scanBtn = el('button', { type: 'button', class: 'anr-btn anr-folder-scan-btn' }, 'Check which files open (' + files.length + ')');
        const scanBar = asciiBar({ fit: true });
        const scanProgress = el('div', { class: 'anr-folder-scan-progress', hidden: '' }, scanBar);
        const scanStatus = el('div', { class: 'anr-folder-scan-status', hidden: '' });
        const scanReport = el('div', { class: 'anr-folder-scan-report' });
        scanCard.appendChild(scanBtn);
        scanCard.appendChild(scanProgress);
        scanCard.appendChild(scanStatus);
        scanCard.appendChild(scanReport);
        host.appendChild(scanCard);
        let scanning = false, cancelScan = false;
        scanBtn.addEventListener('click', async () => {
            if (scanning) {
                cancelScan = true;
                scanBtn.textContent = 'Stopping…';
                return;
            }
            scanning = true;
            cancelScan = false;
            scanReport.innerHTML = '';
            scanProgress.hidden = false;
            scanBar.set(0);
            scanStatus.hidden = false;
            scanBtn.textContent = 'Stop checking';
            const failures = [];
            let i = 0, lastPaint = performance.now();
            for (const f of files) {
                if (cancelScan)
                    break;
                i++;
                scanBar.set(i / files.length);
                scanStatus.textContent = 'Checking ' + i + ' / ' + files.length + ' - ' + f.path;
                let res;
                // desktopFile() is identity on the website; in the desktop app it turns
                // this entry's stub into real bytes so the probe has something to read.
                // It throws when the shell refuses the read (an expired access token), which
                // is reported as that, not as a fault in the file.
                let real = null;
                try {
                    real = await desktopFile(f.file);
                }
                catch (e) {
                    res = { ok: false, reason: 'Could not be read - access to the folder has expired. Open the folder again to re-check it.' };
                }
                if (real) {
                    try {
                        res = await probeOpenable(real);
                    }
                    catch (e) {
                        res = { ok: false, reason: 'Unexpected error: ' + ((e && e.message) || e) };
                    }
                }
                if (res && !res.ok)
                    failures.push({ path: f.path, size: f.size, reason: res.reason, cloud: !!res.cloud });
                // Throttle repaints so a folder of cheap (non-image) files doesn't pay a
                // frame each - yield only when ~a frame has passed since the last paint.
                const now = performance.now();
                if (now - lastPaint > 60) {
                    await new Promise((r) => requestAnimationFrame(() => r()));
                    lastPaint = performance.now();
                }
            }
            scanning = false;
            scanProgress.hidden = true;
            scanStatus.hidden = true;
            scanBtn.textContent = 'Re-check (' + files.length + ')';
            renderScanReport(scanReport, files.length, failures, cancelScan, i);
        });
    }
    // Contents (treemap/tree) can be heavy to build for a large folder, so show a
    // placeholder with a loading bar and defer the real build to the next frames.
    const pendingCard = el('div', { class: 'anr-card' });
    pendingCard.appendChild(el('h3', {}, 'Contents'));
    pendingCard.appendChild(inlineLoader('Building file map…'));
    // Sit the placeholder at the anchor slot (between Overview and File types) so
    // it occupies the spot the real tree/treemap will take when they finish.
    const contentsSlot = host.querySelector('.anr-contents-slot');
    if (contentsSlot)
        host.insertBefore(pendingCard, contentsSlot);
    else
        host.appendChild(pendingCard);
    // Open a file: nested archive → archive view; everything else → main analyser.
    // Before leaving, register a Back-bar restore that re-renders this folder so the
    // breadcrumb can step back to it one level at a time.
    function pushBack() {
        if (window._anrPushNav) {
            window._anrPushNav(folderName, () => { resultsEl.hidden = false; renderFolder(files, resultsEl); });
        }
    }
    async function openFile(entry) {
        if (!entry)
            return;
        // A folder opened through the desktop shell lists stubs, not File objects -
        // this is where one becomes real bytes. Identity on the website.
        let file;
        try {
            file = await desktopFile(entry);
        }
        catch (e) {
            // The desktop shell refused the read (an expired access token): say so at
            // the top of the folder view instead of failing silently.
            resultsEl.insertBefore(errorCard('Could not open this file - access to the folder has expired. Open the folder again and retry.'), resultsEl.firstChild);
            return;
        }
        const ext = extOf(file.name);
        // renderArchive reads ZIP only, so only a real PK container goes there; a
        // .rar/.7z/.tar/.gz takes the main pipeline, whose resolveKind routes it.
        if (ARCHIVE_EXTS.has(ext) && await isZipBlob(file)) {
            import('./archive.js').then(m => {
                pushBack();
                resultsEl.innerHTML = '';
                m.renderArchive(file, resultsEl);
            });
        }
        else if (window._anrHandleFile) {
            pushBack();
            window._anrHandleFile(file, { nested: true });
        }
    }
    // Treemap click → normalized item carries .file / .path directly.
    function onFileClick(item) {
        openFile(item.file);
    }
    // Tree click → the leaf object carries the File directly (no name matching).
    function onTreeFileClick(_key, leaf) {
        if (leaf && leaf.file)
            openFile(leaf.file);
    }
    // Defer the (potentially heavy) tree build + treemap layout by two frames so
    // the Overview and File-types cards paint first, then swap in the real card.
    requestAnimationFrame(() => requestAnimationFrame(() => {
        // Leaves are tagged with a Symbol so directory objects (plain {}) can never
        // be mistaken for files, even if a file is literally named "name"/"size".
        // Prototype-free nodes, so a folder named `__proto__` or `constructor` is an
        // ordinary key.
        const tree = Object.create(null);
        for (const f of files) {
            const parts = f.path.split('/');
            let node = tree;
            for (let i = 0; i < parts.length - 1; i++) {
                if (!node[parts[i]] || typeof node[parts[i]] !== 'object' || node[parts[i]][LEAF])
                    node[parts[i]] = Object.create(null);
                node = node[parts[i]];
            }
            node[parts[parts.length - 1]] = { [LEAF]: true, size: f.size, file: f.file, path: f.path };
        }
        pendingCard.remove();
        renderViewToggle(host, items, tree, {
            isDir: (v) => v !== null && typeof v === 'object' && !v[LEAF],
            fileSize: (v) => v.size,
            copyPath: (_key, leaf) => leaf && leaf.path,
            onFileClick: onTreeFileClick
        }, onFileClick);
    }));
}
//# sourceMappingURL=folder.js.map