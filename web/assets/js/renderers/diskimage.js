/* Analyser - raw disk-image browser
   Mounts a raw FAT12/16/32 filesystem image and lists its files as a browsable
   tree + treemap, exactly like a folder or archive - click any file to analyse
   it. Handles both a bare "superfloppy" (a FAT boot sector at offset 0, e.g. an
   SD-card / USB-stick image) and a whole-disk image behind an MBR partition
   table (the first FAT partition is browsed; every partition is listed).

   Everything stays on-device, and the image is never held in memory: the tree
   is read through small slices (the boot sector, the FAT, each directory's
   clusters - parseFatVolumeAt in diskimage-fat.js), a file opens as a Blob
   built from slices along its cluster chain, and the raw-sector image scan runs
   over the image in overlapping windows. So a 128 GB SD-card image browses the
   same way a floppy does. When the image holds no FAT filesystem we can read
   (an ISO, ext4, NTFS, DMG, firmware blob, ...) it degrades to the normal
   identification card, with the partition table shown when present. */
import { el, row, rowHelp, h3help, fmtBytes, errorCard, integrityCard, isUnreadableError, cloudFileWarning, downloadBlob, keyOpen } from '../core/util.js';
import { hexByte } from '../core/binutil.js';
import { renderHandleTree } from './archive.js';
import { carveImages, repairJpeg, ensureJpegHuffman } from './photo-recover.js';
import { detectCorruptCut } from './jpeg-salvage.js';
import { salvageFullCanvas, emptyFraction } from './carve-gallery.js';
import { CARVE_THUMB_EDGE, DISK_FAT_READ_MAX, DISK_CARVE_WINDOW } from '../core/limits.js';
import { looksLikeFatBoot, parseFatVolumeAt, fileBlobFromChain, parseMbr, mbrSignatureDamaged, otherFsLabel, FAT_PART_TYPES, PART_TYPE_NAMES, MAX_ENTRIES, } from './diskimage-fat.js';
// The raw scan collects up to SCAN_CARVE hits (a used card is dominated by tiny
// thumbnails and video frames), then the gallery shows MAX_CARVE of them - every
// photo first, frames after - so no photo is lost to the cap and the DOM stays
// responsive. The "Hide
// frames" toggle, not a tight cap, is what declutters the frame-heavy view.
const MAX_CARVE = 2000;
const SCAN_CARVE = 20000;
// A carved image no bigger than this on its longer side is treated as a video
// frame or thumbnail, not a photo: MJPEG AVI frames (320x240 / 640x480, including
// the many orphaned ones left by deleted clips) and EXIF/THM thumbnails all fall
// here, while real stills (e.g. 2272x1704) sit well above it. Drives the toggle.
const FRAME_MAXDIM = 640;
// A carve larger than this is almost always a false signature match (random data
// that looked like a header with a huge declared length) - skip it rather than
// try to allocate a multi-hundred-MB blob that will never decode.
const MAX_CARVE_BYTES = 64 * 1024 * 1024;
const CARVE_MIME = { jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' };
const CARVE_EXT = { jpeg: 'jpg', png: 'png', gif: 'gif', webp: 'webp', bmp: 'bmp' };
// ---------- main render ----------
export async function renderDiskImage(file, resultsEl, opts = {}) {
    resultsEl.hidden = false;
    resultsEl.innerHTML = '';
    resultsEl.appendChild(el('div', { class: 'anr-info' }, `Reading disk image "${file.name}"…`));
    // The image is only ever read in slices: `img` below is the first MB (the
    // partition table, boot sector and filesystem signatures), and the FAT tree
    // reads what it needs through readAt.
    let img;
    const readAt = async (off, len) => new Uint8Array(await file.slice(off, Math.min(file.size, off + len)).arrayBuffer());
    let vol = null;
    let partitions = null;
    let layout = 'Bare filesystem (no partition table)';
    let volStart = 0;
    // Set when the partition table points at a FAT partition whose boot sector is
    // not there (blank, or overwritten with other data).
    let fatBootGone = null;
    const read = async (n) => new Uint8Array(await file.slice(0, Math.min(file.size, n)).arrayBuffer());
    try {
        // The layout is decided by the first sector alone: a FAT boot sector at
        // offset 0 (superfloppy), or an MBR whose partition table tells us where the
        // filesystems start. Settling this before reading anything substantial means
        // an image with no FAT in it never gets pulled into memory just to find out.
        img = await read(64 * 1024);
        const bare = looksLikeFatBoot(img, 0);
        partitions = bare ? null : parseMbr(img);
        if (partitions)
            layout = 'MBR partition table (' + partitions.length + ' partition' + (partitions.length === 1 ? '' : 's') + ')'
                + (mbrSignatureDamaged(img) ? ' - its signature is damaged' : '');
        // Where a browsable FAT volume might begin, if anywhere.
        let candidate = bare ? 0 : -1;
        if (partitions) {
            for (const p of partitions) {
                if (!FAT_PART_TYPES.has(p.type))
                    continue;
                const start = p.lba * 512;
                if (start < file.size) {
                    candidate = start;
                    break;
                } // the first FAT partition
            }
            // The table names a FAT partition, but is there a FAT boot sector where it
            // points? On a wiped or overwritten card there isn't, and growing the prefix
            // to find out would read the whole image for nothing.
            if (candidate > 0) {
                const boot = new Uint8Array(await file.slice(candidate, candidate + 512).arrayBuffer());
                if (!looksLikeFatBoot(boot, 0)) {
                    fatBootGone = { lba: candidate / 512, blank: boot.every((x) => x === 0) };
                    candidate = -1;
                }
            }
        }
        // The identification card needs only the volume header (renderProprietary
        // reads its own slices).
        img = await read(1024 * 1024);
        if (candidate >= 0) {
            vol = await parseFatVolumeAt(readAt, candidate, DISK_FAT_READ_MAX);
            if (vol)
                volStart = candidate;
        }
    }
    catch (e) {
        resultsEl.innerHTML = '';
        if (isUnreadableError(e))
            resultsEl.appendChild(cloudFileWarning(file));
        else
            resultsEl.appendChild(errorCard('Could not read file: ' + (e && e.message)));
        return;
    }
    resultsEl.innerHTML = '';
    // Couldn't mount a FAT filesystem: fall back to the identification card (what a
    // .img got before), plus the partition table / detected-filesystem context.
    if (!vol || !vol.entries.length) {
        const otherFs = otherFsLabel(img, volStart) || (partitions ? null : otherFsLabel(img, 0));
        const note = el('div', { class: 'anr-card' });
        note.appendChild(el('h3', {}, 'Disk image'));
        const t = el('table', { class: 'anr-readout' });
        t.appendChild(row('Name', file.name));
        t.appendChild(row('Size', fmtBytes(file.size) + '   (' + file.size.toLocaleString() + ' bytes)'));
        t.appendChild(row('Layout', layout));
        if (otherFs)
            t.appendChild(rowHelp('Filesystem', otherFs, 'The way files are organised on the disc inside this image (its filesystem). Analyser can currently open and browse only FAT12, FAT16 and FAT32 discs; this one is recognised but not opened.'));
        note.appendChild(t);
        note.appendChild(el('p', { class: 'anr-hint', style: 'margin-top:10px;' }, vol && !vol.entries.length
            ? 'A FAT filesystem was found but it holds no readable files (empty, or the directory area is damaged).'
            : fatBootGone
                ? 'The partition table names a FAT partition starting at sector ' + fatBootGone.lba.toLocaleString() + ', but its boot sector is '
                    + (fatBootGone.blank ? 'blank' : 'overwritten with other data')
                    + ' - the start of the filesystem has been wiped, so its file list cannot be rebuilt. The photos themselves may still be in the raw sectors: use Scan for images below.'
                : 'This image does not contain a FAT12/16/32 filesystem that Analyser can browse yet. It is identified below.'));
        resultsEl.appendChild(note);
        if (partitions)
            resultsEl.appendChild(partitionCard(partitions));
        // Even when the filesystem can't be mounted (ISO/NTFS/ext, or a damaged
        // directory) the raw bytes may still hold whole photos - carve and show them.
        // The card is positioned now but filled last (see carvedImageGallery).
        const galleryHost = el('div', {});
        resultsEl.appendChild(galleryHost);
        resultsEl.appendChild(integrityCard(file));
        // Hand off to the generic identifier so nothing is lost vs. the old behaviour.
        try {
            const { renderProprietary } = await import('./proprietary.js');
            const host = el('div', {});
            resultsEl.appendChild(host);
            await renderProprietary(file, host, 'img');
        }
        catch (_) { }
        carvedImageGallery(file, galleryHost, null);
        return;
    }
    // A browsable FAT volume: summary rows for renderHandleTree's Overview card.
    const summaryRows = [
        row('Application', 'Disk image (' + vol.type + ')'),
        row('Name', file.name),
        row('Image size', fmtBytes(file.size) + '   (' + file.size.toLocaleString() + ' bytes)'),
        rowHelp('Layout', layout, 'Whether the image is a single storage area on its own, or a whole disk divided into several sections (partitions). For a divided disk, Analyser opens the first FAT section.'),
        rowHelp('Filesystem', vol.type + (vol.oem ? ' · ' + vol.oem : ''), 'Which version of the FAT file-storage system this is (FAT12, 16 or 32), plus the short maker name that the formatting tool wrote into the disc’s start-up area (the boot sector).'),
    ];
    if (vol.volumeLabel)
        summaryRows.push(row('Volume label', vol.volumeLabel));
    summaryRows.push(rowHelp('Cluster size', fmtBytes(vol.bytesPerCluster), 'The smallest chunk of space the disc hands out at a time (a cluster). Every file is stored in whole chunks, so even a tiny file uses at least one full chunk.'));
    if (vol.capacityBytes) {
        const usedPct = Math.round((1 - vol.freeBytes / vol.capacityBytes) * 100);
        summaryRows.push(rowHelp('Used space', fmtBytes(vol.capacityBytes - vol.freeBytes) + ' of ' + fmtBytes(vol.capacityBytes) + '  (' + usedPct + '%)', 'How much of the disc’s space is taken up, worked out from how many storage chunks the disc lists as still free.'));
    }
    if (vol.truncated)
        summaryRows.push(rowHelp('⚠ Listing truncated', 'over ' + MAX_ENTRIES.toLocaleString() + ' entries', 'The disc holds more files and folders than are shown here; the list was capped to keep the page quick to use.'));
    // Each file is a Blob of slices along its cluster chain (getBlob), so opening
    // even a multi-GB video off the card reads nothing up front.
    const v = vol;
    const entries = v.entries.map((e) => ({
        name: e.name,
        size: e.size,
        getBlob: () => fileBlobFromChain(file, v.geom, v.fat, e.startCl, e.size),
        getBytes: async () => new Uint8Array(await fileBlobFromChain(file, v.geom, v.fat, e.startCl, e.size).arrayBuffer()),
    }));
    // Synthetic libarchive-shaped handle so we can reuse the archive tree/treemap.
    const handle = { entries, close() { } };
    renderHandleTree(handle, entries, file, resultsEl, { label: 'Disk image', summaryRows });
    // Gallery of every image carved straight from the raw sectors - the live
    // photos above plus any deleted/orphaned ones the directory no longer lists.
    // Its card is positioned here now, but the scan that fills it is kicked off
    // last, once every cheap card below is on the page (see carvedImageGallery).
    const galleryHost = el('div', {});
    resultsEl.appendChild(galleryHost);
    if (partitions)
        resultsEl.appendChild(partitionCard(partitions));
    resultsEl.appendChild(integrityCard(file));
    carvedImageGallery(file, galleryHost, vol);
}
// ---------- carved-image gallery ----------
// Scan the whole raw image for embedded image signatures (JPEG/PNG/GIF/WebP/BMP)
// and show each as a lazily-decoded thumbnail with Analyse / Download. This finds
// photos regardless of the filesystem - including deleted and orphaned files that
// are no longer in any directory, the usual win when a card's directory is
// corrupt. When the volume mounted (`vol`), a carve that begins at a cluster with
// a surviving FAT chain is read along that chain instead of straight through, so
// a *fragmented* file reassembles correctly rather than coming back garbled; only
// a deleted file whose chain was cleared falls back to the contiguous carve.
// Opt-in: the scan starts from a button, not automatically - it reads the whole
// image and carves every signature, so it stays out of the way until asked.
function carvedImageGallery(file, resultsEl, vol) {
    const card = el('div', { class: 'anr-card anr-collapsible' });
    const [cardH, cardHelp] = h3help('Images in this disk', 'Scans every raw sector of the image for embedded picture signatures, so it finds photos regardless of the filesystem - including deleted and orphaned files the directory no longer lists, plus MJPEG video frames and thumbnails. It can therefore show more, or different, files than the tree above. Fragmented files are reassembled from the filesystem when their allocation map survives; a deleted file whose map was cleared can only be read straight through, so it may come back partly garbled or without a preview.');
    card.appendChild(cardH);
    card.appendChild(cardHelp);
    const body = el('div', {});
    card.appendChild(body);
    resultsEl.appendChild(card);
    // Not automatic: the tree above already lists the live files; this recovers what
    // it doesn't (deleted / orphaned photos, MJPEG frames) but must read the entire
    // image (up to ~1.5 GB) and carve every signature, so it runs only on request.
    body.appendChild(el('p', { class: 'anr-hint', style: 'margin:0 0 12px;' }, 'Recover deleted and orphaned images from the raw sectors. It reads the whole image, so it can take a few seconds.'));
    const scanBtn = el('button', { type: 'button', class: 'anr-btn anr-btn--cta' }, 'Scan for images');
    body.appendChild(scanBtn);
    scanBtn.addEventListener('click', async () => {
        const status = el('p', { class: 'anr-hint', style: 'margin:0;' }, 'Scanning the raw sectors for embedded images…');
        scanBtn.replaceWith(status);
        // The image is scanned in windows of DISK_CARVE_WINDOW, each read
        // MAX_CARVE_BYTES long so a picture that starts in it is whole in it (a
        // longer carve is dropped as a false match anyway). The next window resumes
        // where the last picture ended, as the single whole-image pass did, so a
        // thumbnail inside a photo is still not counted as a picture of its own.
        // Anything needing the bytes - the BMP sanity check, the EXIF date - runs
        // while the window is in memory; afterwards a carve is just an extent, read
        // again by slice when it is shown.
        let carved = [];
        try {
            let pos = 0;
            while (pos < file.size && carved.length < SCAN_CARVE) {
                const win = new Uint8Array(await file.slice(pos, Math.min(file.size, pos + DISK_CARVE_WINDOW + MAX_CARVE_BYTES)).arrayBuffer());
                const coreEnd = Math.min(win.length, DISK_CARVE_WINDOW);
                let next = pos + coreEnd;
                for (const c of carveImages(win, { max: SCAN_CARVE - carved.length })) {
                    if (c.start >= coreEnd)
                        break;
                    next = Math.max(next, pos + c.end);
                    // Drop false positives: implausibly large extents (a bad signature
                    // match) and BMPs whose 2-byte 'BM' magic isn't backed by a real DIB
                    // header - both are rife in raw disk data.
                    const len = c.end - c.start;
                    if (len < 512 || len > MAX_CARVE_BYTES)
                        continue;
                    if (c.format === 'bmp' && !plausibleBmp(win, c.start))
                        continue;
                    // Read the capture date from the header now - it survives carving
                    // even for deleted files, so the gallery can show it and sort by it.
                    if (c.format === 'jpeg')
                        c._rawDate = carveExifDate(win, c.start, c.end);
                    c.start += pos;
                    c.end += pos;
                    carved.push(c);
                }
                if (win.length <= coreEnd)
                    break; // that was the last window
                pos = next;
                status.textContent = 'Scanning the raw sectors for embedded images… ' + Math.round(Math.min(1, pos / file.size) * 100) + '%';
                await new Promise((r) => setTimeout(r, 0));
            }
        }
        catch (_) {
            if (!carved.length) {
                body.innerHTML = '';
                body.appendChild(el('p', { class: 'anr-hint', style: 'margin:0;' }, 'Could not read the image to scan it for embedded pictures.'));
                return;
            }
        }
        body.innerHTML = '';
        if (!carved.length) {
            body.appendChild(el('p', { class: 'anr-hint', style: 'margin:0;' }, 'No embedded images were found in the raw sectors.'));
            return;
        }
        // Classify the clutter the toggle hides: MJPEG video frames (including the
        // orphaned ones left behind by deleted AVI clips, whose container is gone) and
        // EXIF/THM thumbnails are all small; real photos are not. Size is the reliable
        // signal - the deleted-clip frames sit in no surviving AVI, so a container
        // scan would miss them.
        for (const c of carved)
            c.frame = !!(c.width && c.height && Math.max(c.width, c.height) <= FRAME_MAXDIM);
        // Photos before frames, then largest first: a used card is dominated by tiny
        // thumbnails and video frames, and the display cap must never bury a photo
        // under them - including a deleted photo's surviving header, which is small
        // (one cluster) but still shows its EXIF thumbnail and date.
        carved.sort((a, b) => (a.frame - b.frame) || ((b.end - b.start) - (a.end - a.start)));
        const total = carved.length;
        const shown = Math.min(total, MAX_CARVE);
        const list = carved.slice(0, shown);
        const frameShown = list.filter((c) => c.frame).length;
        // Publish this gallery as the current one so the lightbox arrows can step
        // through it (only one disk image is open at a time).
        _carveList = list;
        _carveFile = file;
        _carveVol = vol;
        // The EXIF capture dates were read during the scan.
        for (const c of list) {
            const raw = c._rawDate || null;
            c._dateFmt = fmtExifDate(raw);
            c._date = c._dateFmt ? raw : null;
        }
        body.appendChild(el('p', { class: 'anr-hint', style: 'margin:0 0 12px;' }, 'Found ' + total + (total >= SCAN_CARVE ? '+' : '') + ' image' + (total === 1 ? '' : 's')
            + ' by scanning every sector for image signatures'
            + (total > shown ? ' - showing ' + shown + ': every photo, then the largest frames and thumbnails' : '')
            + '.'));
        const grid = el('div', { class: 'anr-carve-grid' });
        // Controls sit in one row above the grid.
        const controls = el('div', { style: 'display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin:0 0 12px;' });
        // Toggle to hide the small video frames / thumbnails (shown by default),
        // leaving just the full-size photos.
        if (frameShown) {
            let hidden = false;
            const toggle = el('button', { type: 'button', class: 'anr-btn anr-btn-sm', style: 'margin:0;' }, 'Hide frames & thumbnails (' + frameShown + ')');
            toggle.addEventListener('click', () => {
                hidden = !hidden;
                for (const cell of grid.children) {
                    if (cell.dataset && cell.dataset.frame === '1')
                        cell.style.display = hidden ? 'none' : '';
                }
                toggle.textContent = (hidden ? 'Show' : 'Hide') + ' frames & thumbnails (' + frameShown + ')';
            });
            controls.appendChild(toggle);
        }
        // Sort control: newest first (the default), oldest, or by file size. Re-orders
        // the cells in place; the lightbox index is unaffected (it tracks _carveList,
        // not the DOM order).
        const sortSel = el('select', { class: 'anr-btn anr-btn-sm anr-select', 'aria-label': 'Sort images', style: 'margin:0;' }, [
            el('option', { value: 'newest' }, 'Newest first'),
            el('option', { value: 'oldest' }, 'Oldest first'),
            el('option', { value: 'size' }, 'Largest first'),
        ]);
        controls.appendChild(sortSel);
        body.appendChild(controls);
        body.appendChild(grid);
        // One observer for the whole gallery: build each thumbnail only as it scrolls
        // into view, then revoke its full-size blob so memory stays bounded. Decodes
        // are pumped one at a time through a queue rather than fired all at once: a
        // single scroll can bring dozens of large photos into view together, and
        // decoding them concurrently exhausts the browser's image decoder so some come
        // back blank and show a false "no preview".
        const queue = [];
        let pumping = false;
        const pump = async () => {
            if (pumping)
                return;
            pumping = true;
            // try/finally per thumbnail: one carve that throws (a RangeError from a
            // corrupt extent, a decoder fault) must not leave `pumping` stuck true,
            // which would freeze every thumbnail after it on its placeholder.
            try {
                while (queue.length) {
                    const t = queue.shift();
                    try {
                        await renderCarveThumb(t);
                    }
                    catch (_) {
                        const ph = t.querySelector('.anr-hint');
                        if (ph)
                            ph.textContent = 'no preview';
                    }
                    await new Promise((r) => setTimeout(r)); // let the bitmap be reclaimed
                }
            }
            finally {
                pumping = false;
            }
        };
        const io = new IntersectionObserver((entries) => {
            for (const en of entries) {
                if (!en.isIntersecting)
                    continue;
                io.unobserve(en.target);
                queue.push(en.target);
            }
            pump();
        }, { rootMargin: '300px' });
        const cells = [];
        for (let k = 0; k < list.length; k++) {
            const cell = carveCell(file, list[k], k, io, vol);
            cells.push({ c: list[k], cell });
            grid.appendChild(cell);
        }
        // Re-order the built cells for the chosen sort by moving the DOM nodes (a carve
        // with no EXIF date - a video frame, or a reset camera clock - sinks to the
        // bottom of a date sort). The frames toggle still finds cells by their dataset.
        const bySize = (a, b) => (b.c.end - b.c.start) - (a.c.end - a.c.start);
        const applySort = (mode) => {
            const newest = mode === 'newest';
            const arr = cells.slice();
            arr.sort(mode === 'size' ? bySize : (a, b) => {
                const da = a.c._date, db = b.c._date;
                if (da && db)
                    return da === db ? bySize(a, b) : (newest ? (da < db ? 1 : -1) : (da < db ? -1 : 1));
                if (da)
                    return -1;
                if (db)
                    return 1;
                return bySize(a, b);
            });
            for (const { cell } of arr)
                grid.appendChild(cell);
        };
        sortSel.addEventListener('change', () => applySort(sortSel.value));
        applySort(sortSel.value); // newest first is the default (the first option)
    });
}
// Current gallery state, so the lightbox arrows / keyboard can step through it.
let _carveLbUrl = null;
let _carveList = null, _carveFile = null, _carveVol = null;
// Open carved image `pos` full-size in the shared photo lightbox, with prev/next
// arrows (← / → keys too), Analyse and Download actions, and the alpha
// checkerboard so a partly recovered image's transparent region shows. The
// full-resolution blob is built on demand (thumbnails revoke theirs after
// decoding) and only one lightbox URL is kept alive at a time.
async function openCarveLightboxAt(pos) {
    const list = _carveList;
    if (!list || !list.length || !_carveFile)
        return;
    const n = list.length;
    pos = ((pos % n) + n) % n; // wrap around at the ends
    const c = list[pos], file = _carveFile, vol = _carveVol;
    const f = await carvedFile(file, c, pos, vol);
    // A carve the browser couldn't decode was shown from the salvage decoder; the
    // lightbox has to use that recovered raster too, or it would open blank. It is
    // re-decoded here on open (the gallery keeps only the small thumbnail) and
    // handed over as a PNG blob URL - never a full-resolution data URL, which
    // would sit in memory as a multi-megabyte string - with the canvas's backing
    // store released as soon as the PNG is encoded.
    if (c._salvaged) {
        const sc = salvageFullCanvas(await carveBytes(file, vol, c));
        if (sc) {
            sc.toBlob((b) => {
                sc.width = sc.height = 0;
                showCarveInLightbox(pos, n, c, f, file, vol, URL.createObjectURL(b || f));
            }, 'image/png');
            return;
        }
    }
    showCarveInLightbox(pos, n, c, f, file, vol, URL.createObjectURL(f));
}
function showCarveInLightbox(pos, n, c, f, file, vol, url) {
    const prevUrl = _carveLbUrl;
    _carveLbUrl = url;
    const dims = (c.width && c.height) ? c.width + ' × ' + c.height : '';
    const meta = f.name + (dims ? '  ·  ' + dims : '')
        + '  ·  ' + fmtBytes(f.size) + (c._thumb ? '  · embedded thumbnail (full image overwritten)' : c._corrupt ? '  · top strip real, rest corrupt' : c._salvaged ? '  · recovered (partial)' : c.recovered ? '  · reassembled' : c.complete ? '' : '  · partial');
    import('./photo.js').then(({ openLightbox, closeLightbox }) => {
        const nav = {
            onPrev: () => openCarveLightboxAt(pos - 1),
            onNext: () => openCarveLightboxAt(pos + 1),
            onFirst: () => openCarveLightboxAt(0),
            onLast: () => openCarveLightboxAt(n - 1),
            pos: [pos, n],
            checker: true,
            rawOrientation: true, // show the stored raster, not the EXIF-rotated view
            actions: [
                { label: 'Analyse', onClick: () => { closeLightbox(); analyseCarve(file, c, pos, vol); } },
                { label: 'Download', onClick: () => downloadCarve(file, c, pos, vol) },
            ],
        };
        openLightbox(url, f.name, meta, null, true, false, nav);
        if (prevUrl)
            URL.revokeObjectURL(prevUrl);
    }).catch(() => { if (prevUrl)
        URL.revokeObjectURL(prevUrl); });
}
// Run the full analysis on a carved region (registers a Back-nav restore first).
async function analyseCarve(file, c, idx, vol) {
    const f = await carvedFile(file, c, idx, vol);
    if (window._anrPushNav)
        window._anrPushNav(file.name || 'disk image', () => { if (window._anrHandleFile)
            window._anrHandleFile(file, {}); });
    if (window._anrHandleFile)
        window._anrHandleFile(f, { nested: true });
}
// Download a carved region as a file.
async function downloadCarve(file, c, idx, vol) {
    const f = await carvedFile(file, c, idx, vol);
    downloadBlob(f.name, f);
}
// A real BMP has its declared file size fitting inside the image and a known DIB
// header size (12/40/52/56/64/108/124). Random 'BM' pairs almost never satisfy
// both, so this rejects the false positives the bare 2-byte magic lets through.
function plausibleBmp(img, off) {
    const n = img.length;
    if (off + 26 > n)
        return false;
    const u32 = (o) => (img[o] | (img[o + 1] << 8) | (img[o + 2] << 16) | (img[o + 3] * 0x1000000)) >>> 0;
    const fileSize = u32(off + 2);
    if (fileSize < 54 || off + fileSize > n)
        return false;
    const dib = u32(off + 14);
    return dib === 12 || dib === 40 || dib === 52 || dib === 56 || dib === 64 || dib === 108 || dib === 124;
}
// Build a File for one carved region (repairing a cut-off JPEG so it decodes).
async function carvedFile(file, c, idx, vol) {
    const sub = await carveBytes(file, vol, c);
    const ext = CARVE_EXT[c.format] || 'bin';
    return new File([sub], 'carved_' + String(idx + 1).padStart(4, '0') + '_0x' + c.start.toString(16) + '.' + ext, { type: CARVE_MIME[c.format] || 'application/octet-stream' });
}
// The best bytes for a carve. On a mounted volume, a carve that begins at a
// cluster boundary with a surviving, fragmented FAT chain is read along that
// chain (recoverViaChain) - which reassembles a scattered file the straight
// contiguous carve would garble. Everything else uses the contiguous extent,
// closing off a cut-off JPEG so it still decodes. Read by slice each time rather
// than cached on the carve: a gallery holds up to MAX_CARVE of them, and keeping
// every one's bytes would put the whole card back in memory.
async function carveBytes(file, vol, c) {
    let sub = vol ? await recoverViaChain(file, vol, c) : null;
    if (sub) {
        c.recovered = true;
    }
    else {
        sub = new Uint8Array(await file.slice(c.start, c.end).arrayBuffer());
        if (c.format === 'jpeg' && !c.complete) {
            const r = repairJpeg(sub);
            if (r && r.data)
                sub = r.data;
        }
    }
    // A Motion-JPEG frame (the bulk of what a raw sector scan turns up on a card that
    // held video) carries no Huffman tables, so it decodes to nothing until the
    // standard ones are grafted back in. No-op for a normal JPEG that has its own.
    if (c.format === 'jpeg')
        sub = ensureJpegHuffman(sub);
    return sub;
}
// If the carve starts exactly on a cluster whose FAT chain is allocated,
// multi-cluster and *fragmented* (non-contiguous), follow that chain and return
// the reassembled bytes trimmed to their last EOI; otherwise null (a contiguous
// or a cleared/deleted chain has nothing to add over the plain carve). This is
// what turns a fragmented-file carve from a garbled preview into the real image.
async function recoverViaChain(file, vol, c) {
    const g = vol.geom;
    if (!g || (g.type !== 'FAT12' && g.type !== 'FAT16' && g.type !== 'FAT32'))
        return null;
    const dataStart = g.partStart + g.firstDataSector * g.bps;
    if (c.start < dataStart)
        return null;
    const rel = c.start - dataStart;
    if (rel % g.bytesPerCluster !== 0)
        return null; // signature not at a cluster start
    const startCl = rel / g.bytesPerCluster + 2;
    // Walked through the FAT copy parseFatVolumeAt kept (indexed from 0).
    const fat = vol.fat;
    const next = (cl) => {
        if (g.type === 'FAT16') {
            const o = cl * 2;
            return (o + 1 < fat.length) ? (fat[o] | (fat[o + 1] << 8)) : 0x0FFFFFFF;
        }
        if (g.type === 'FAT32') {
            const o = cl * 4;
            return (o + 3 < fat.length) ? ((fat[o] | (fat[o + 1] << 8) | (fat[o + 2] << 16) | (fat[o + 3] << 24)) & 0x0FFFFFFF) : 0x0FFFFFFF;
        }
        const o = Math.floor(cl * 3 / 2);
        if (o + 1 >= fat.length)
            return 0x0FFFFFFF;
        const v = fat[o] | (fat[o + 1] << 8);
        return (cl & 1) ? (v >> 4) : (v & 0x0FFF);
    };
    const isEoc = (v) => g.type === 'FAT12' ? v >= 0x0FF8 : g.type === 'FAT16' ? v >= 0xFFF8 : v >= 0x0FFFFFF8;
    // Walk the chain: it must terminate cleanly in an EOC marker, be longer than
    // one cluster, and be non-contiguous (a contiguous chain equals the plain
    // carve, so there's nothing to gain). A cleared entry (0 = free) mid-chain, a
    // loop, or a runaway length means the map is gone - bail to contiguous.
    // The chain length is capped so the reassembled file stays within
    // MAX_CARVE_BYTES, the same ceiling the contiguous carve is held to - a
    // runaway chain otherwise asked readFileBytes for gigabytes.
    const maxLen = Math.max(1, Math.floor(MAX_CARVE_BYTES / g.bytesPerCluster));
    const seen = new Set();
    let cur = startCl, len = 0, contiguous = true, prev = -1, terminated = false;
    while (cur >= 2 && len < maxLen) {
        if (seen.has(cur))
            return null; // loop -> untrustworthy
        seen.add(cur);
        if (prev >= 0 && cur !== prev + 1)
            contiguous = false;
        prev = cur;
        len++;
        const nx = next(cur);
        if (isEoc(nx)) {
            terminated = true;
            break;
        }
        if (nx < 2)
            return null; // free/bad -> deleted, chain lost
        cur = nx;
    }
    if (!terminated || len <= 1 || contiguous)
        return null;
    const bytes = new Uint8Array(await fileBlobFromChain(file, g, fat, startCl, len * g.bytesPerCluster).arrayBuffer());
    // Trim to the last EOI so the file ends cleanly (JPEG only; others use as-is).
    if (c.format === 'jpeg') {
        for (let i = bytes.length - 2; i >= 2; i--)
            if (bytes[i] === 0xFF && bytes[i + 1] === 0xD9)
                return bytes.subarray(0, i + 2);
    }
    return bytes;
}
// One gallery cell: a bare thumbnail (no card around it) whose Analyse / Download
// actions sit overlaid on the image and only appear on hover, matching the PDF
// page previews. The caption lines go underneath. Clicking the thumbnail itself
// opens the lightbox, so the buttons stop their click from reaching it.
function carveCell(file, c, idx, io, vol) {
    const cell = el('div', { class: 'anr-carve-cell' });
    if (c.frame)
        cell.dataset.frame = '1';
    const thumb = el('div', { class: 'anr-carve-thumb', title: 'Click to view full size' }, el('span', { class: 'anr-hint', style: 'margin:0;' }, c.format.toUpperCase()));
    thumb._carve = { file, c, vol };
    // Skip the lightbox for a carve that turned out undecodable - it would just be
    // an invisible transparent frame (renderCarveThumb sets the flag on decode).
    thumb.addEventListener('click', () => { if (!c.undecodable)
        openCarveLightboxAt(idx); });
    keyOpen(thumb, 'Open carved image ' + (idx + 1) + ' full-screen');
    const an = el('button', { type: 'button', class: 'anr-carve-btn' }, 'Analyse');
    an.addEventListener('click', (e) => { e.stopPropagation(); analyseCarve(file, c, idx, vol); });
    const dl = el('button', { type: 'button', class: 'anr-carve-btn' }, 'Download');
    dl.addEventListener('click', (e) => { e.stopPropagation(); downloadCarve(file, c, idx, vol); });
    thumb.appendChild(el('div', { class: 'anr-carve-actions' }, [an, dl]));
    cell.appendChild(thumb);
    const dims = (c.width && c.height) ? c.width + ' × ' + c.height : '';
    cell.appendChild(el('div', { class: 'anr-carve-cap' }, c.format.toUpperCase() + (dims ? '  ' + dims : '') + (c.complete ? '' : '  · partial') + (c.frame ? '  · frame' : '')));
    cell.appendChild(el('div', { class: 'anr-carve-cap', style: 'margin-top:2px;' }, 'offset 0x' + c.start.toString(16) + ' · ' + fmtBytes(c.end - c.start)));
    if (c._dateFmt)
        cell.appendChild(el('div', { class: 'anr-carve-cap', style: 'margin-top:2px;' }, c._dateFmt));
    io.observe(thumb);
    return cell;
}
// Read a carved photo's EXIF capture date from its header - the DateTimeOriginal
// (0x9003) in the Exif IFD, or the DateTime modify tag (0x0132) in IFD0 - as its
// raw "YYYY:MM:DD HH:MM:SS" string (lexicographically sortable), or null. The
// header survives carving even for deleted files, so this dates recovered photos.
// Only the header is scanned (bounded to 64 KB), so it stays cheap over the gallery.
function carveExifDate(img, start, end) {
    const lim = Math.min(end, start + 65536);
    if (start + 4 > lim || img[start] !== 0xFF || img[start + 1] !== 0xD8)
        return null;
    // Scan the header for the "Exif\0\0" APP1 signature. A byte scan is used
    // deliberately rather than a strict marker walk: a carved header can carry a
    // malformed segment that would stop a walk early, yet the signature is still
    // findable (this lifts date coverage on a real card from ~91% to ~99%).
    let tiff = -1;
    for (let i = start + 2; i + 6 < lim; i++) {
        if (img[i] === 0x45 && img[i + 1] === 0x78 && img[i + 2] === 0x69 && img[i + 3] === 0x66 && img[i + 4] === 0 && img[i + 5] === 0) {
            tiff = i + 6;
            break;
        }
    }
    if (tiff < 0 || tiff + 8 > lim)
        return null;
    const le = img[tiff] === 0x49;
    const u16 = (o) => le ? (img[o] | (img[o + 1] << 8)) : ((img[o] << 8) | img[o + 1]);
    const u32 = (o) => ((le ? (img[o] | (img[o + 1] << 8) | (img[o + 2] << 16) | (img[o + 3] * 0x1000000)) : (img[o] * 0x1000000 + (img[o + 1] << 16) + (img[o + 2] << 8) + img[o + 3])) >>> 0);
    if (u16(tiff + 2) !== 0x002A)
        return null;
    const readStr = (o, cnt) => { let s = ''; for (let j = 0; j < cnt - 1 && o + j < lim; j++) {
        const ch = img[o + j];
        if (!ch)
            break;
        s += String.fromCharCode(ch);
    } return s; };
    const readIFD = (ifdOff, wantTag) => {
        const base = tiff + ifdOff;
        if (base + 2 > lim)
            return {};
        const n = u16(base);
        let exifPtr = 0, dt = null;
        for (let k = 0; k < n; k++) {
            const ent = base + 2 + k * 12;
            if (ent + 12 > lim)
                break;
            const tag = u16(ent), type = u16(ent + 2), cnt = u32(ent + 4);
            if (tag === 0x8769)
                exifPtr = u32(ent + 8);
            else if (tag === wantTag && type === 2 && cnt >= 8) {
                const vo = cnt <= 4 ? ent + 8 : tiff + u32(ent + 8);
                dt = readStr(vo, cnt);
            }
        }
        return { exifPtr, dt };
    };
    const ifd0 = readIFD(u32(tiff + 4), 0x0132);
    if (ifd0.exifPtr) {
        const ex = readIFD(ifd0.exifPtr, 0x9003);
        if (ex.dt)
            return ex.dt;
    }
    return ifd0.dt || null;
}
// Format an EXIF "YYYY:MM:DD HH:MM:SS" date as "YYYY-MM-DD HH:MM" for display, or
// null if it isn't a real date (an all-zero placeholder).
function fmtExifDate(s) {
    const m = /^(\d{4}):(\d{2}):(\d{2})\s+(\d{2}):(\d{2})/.exec(s || '');
    return (m && m[1] !== '0000') ? m[1] + '-' + m[2] + '-' + m[3] + ' ' + m[4] + ':' + m[5] : null;
}
// Decode a carve for display: the browser first (fast, handles the valid majority),
// and when it yields nothing - a fragmented or corrupt JPEG it refuses to render -
// the fault-tolerant decoder (jpeg-salvage.js) recovers whatever top strip survives,
// or, if even that is gone, the file's embedded EXIF thumbnail. Resolves { canvas,
// cat, salvaged, thumb }; canvas is null only when nothing at all decodes.
function decodeCarveToCanvas(sub, format, maxD) {
    return new Promise((resolve) => {
        const url = URL.createObjectURL(new Blob([sub], { type: CARVE_MIME[format] || 'application/octet-stream' }));
        const im = new Image();
        // Draw the raw stored raster: ignore the EXIF orientation tag so the preview
        // matches the reported pixel dimensions (and the salvage decoder, which never
        // rotates). A carved photo with a spurious rotate tag then shows as-stored, not
        // silently flipped to portrait.
        im.style.imageOrientation = 'none';
        const done = (canvas, cat, salvaged, thumb, corrupt) => { im.onload = im.onerror = null; im.src = ''; URL.revokeObjectURL(url); resolve({ canvas, cat, salvaged: !!salvaged, thumb: !!thumb, corrupt: !!corrupt }); };
        const trySalvage = () => { const s = format === 'jpeg' ? salvageCanvas(sub, maxD) : null; return s ? done(s.canvas, s.cat, true, s.thumb, s.corrupt) : done(null, 'none', false, false); };
        im.onload = () => {
            const nw = im.naturalWidth || 0, nh = im.naturalHeight || 0;
            if (!nw || !nh) {
                trySalvage();
                return;
            } // loaded but nothing to draw
            const scale = Math.min(1, maxD / Math.max(nw, nh));
            const cw = Math.max(1, Math.round(nw * scale)), ch = Math.max(1, Math.round(nh * scale));
            const cv = document.createElement('canvas');
            cv.width = cw;
            cv.height = ch;
            const ctx = cv.getContext('2d');
            let drew = true;
            try {
                ctx.drawImage(im, 0, 0, cw, ch);
            }
            catch (_) {
                drew = false;
            }
            if (!drew) {
                trySalvage();
                return;
            }
            const frac = emptyFraction(ctx, cw, ch);
            if (frac >= 0.99 && format === 'jpeg') { // browser drew nothing - salvage may still recover a strip or the thumbnail
                const s = salvageCanvas(sub, maxD);
                if (s) {
                    done(s.canvas, s.cat, true, s.thumb, s.corrupt);
                    return;
                }
            }
            // The browser draws a desynced JPEG as a real top strip over saturated colour-block
            // noise and reports success. Keep that raster - it's what a system viewer shows -
            // but flag it corrupt so the caption says the lower part is decoder noise, not real.
            let corrupt = false;
            if (format === 'jpeg' && frac < 0.99) {
                try {
                    corrupt = detectCorruptCut(ctx.getImageData(0, 0, cw, ch).data, cw, ch) >= 0;
                }
                catch (_) { }
            }
            done(cv, corrupt ? 'partial' : classifyFill(frac), false, false, corrupt);
        };
        im.onerror = () => trySalvage();
        im.src = url;
    });
}
// Run the fault-tolerant JPEG decoder over `sub` and paint what it recovered into a
// downscaled canvas (real top rows + mid-grey fill below, or the embedded thumbnail
// if the main image was overwritten). Returns { canvas, cat, thumb } or null.
function salvageCanvas(sub, maxD) {
    const full = salvageFullCanvas(sub);
    if (!full)
        return null;
    const scale = Math.min(1, maxD / Math.max(full.width, full.height));
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round(full.width * scale));
    cv.height = Math.max(1, Math.round(full.height * scale));
    cv.getContext('2d').drawImage(full, 0, 0, cv.width, cv.height);
    // A thumbnail-only recovery is 'partial' (you got a preview, not the full image).
    const res = { canvas: cv, cat: (full._thumb || full._realFrac <= 0.95) ? 'partial' : 'ok', thumb: full._thumb, corrupt: full._corrupt };
    // Only the downscaled copy is kept; the lightbox re-decodes on open, so the
    // full-resolution backing store is released now rather than at GC.
    full.width = full.height = 0;
    return res;
}
// Lazily decode a carved region into a downscaled canvas. Only the placeholder is
// swapped out - the hover-actions overlay is a sibling inside the same thumb and
// has to survive. Returns a Promise that settles once the thumbnail has decoded (or
// failed), so the gallery can run these one at a time (the pump in carvedImageGallery).
async function renderCarveThumb(thumbEl) {
    const { file, c, vol } = thumbEl._carve;
    const placeholder = thumbEl.querySelector('.anr-hint');
    // carveBytes reassembles a fragmented file via its FAT chain when it can, so a
    // scattered photo previews correctly here instead of as garbage.
    const sub = await carveBytes(file, vol, c);
    return decodeCarveToCanvas(sub, c.format, CARVE_THUMB_EDGE).then(({ canvas, cat, salvaged, thumb, corrupt }) => {
        c._cat = cat;
        c._decoded = cat !== 'none';
        c.undecodable = cat === 'none';
        c._salvaged = salvaged;
        c._thumb = thumb;
        c._corrupt = corrupt;
        if (!canvas) {
            // Nothing at all decodes - keep the text placeholder, but the cell stays in
            // the gallery; nothing is removed.
            thumbEl.classList.add('is-plain');
            thumbEl.title = '';
            if (placeholder)
                placeholder.textContent = c.format.toUpperCase() + ' · no preview';
        }
        else {
            if (placeholder)
                placeholder.replaceWith(canvas);
            else
                thumbEl.prepend(canvas);
            if (thumb)
                thumbEl.title = 'Embedded thumbnail - the full-size image was overwritten';
            else if (corrupt)
                thumbEl.title = 'Only the top strip is the real picture - below the break the scan is corrupt (decoder noise, not the actual image)';
            else if (cat !== 'ok')
                thumbEl.title = 'Click to view full size (' + cat + ' - recovered data is incomplete)';
        }
    });
}
// Name a decode by how much real content it has, for the on-hover caption.
// Nothing is hidden - even 'empty' carves are shown as whatever grey/noise they
// decoded to, so the gallery reflects everything the scan found.
function classifyFill(frac) { return frac < 0.5 ? 'ok' : frac < 0.99 ? 'partial' : 'empty'; }
// A readout card listing every MBR partition (type, offset, size, bootable).
function partitionCard(partitions) {
    const card = el('div', { class: 'anr-card' });
    card.appendChild(el('h3', {}, 'Partitions'));
    const t = el('table', { class: 'anr-readout' });
    for (const p of partitions) {
        const name = PART_TYPE_NAMES[p.type] || ('Type 0x' + hexByte(p.type));
        const val = name + ' · ' + fmtBytes(p.sectors * 512) + ' · start LBA ' + p.lba.toLocaleString() + (p.boot ? ' · bootable' : '');
        t.appendChild(row('Partition ' + (p.index + 1), val));
    }
    card.appendChild(t);
    return card;
}
//# sourceMappingURL=diskimage.js.map