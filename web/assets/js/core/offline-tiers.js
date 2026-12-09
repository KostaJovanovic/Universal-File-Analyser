/* Analyser - offline download tiers, the install button and clear-storage.
   The whole 'Download for offline use' footer section: the cumulative tier
   manifests (Essentials/Everything/Complete), per-tier download + progress +
   'Cached' badge logic, the collapsible section, the install button (a link to
   the latest app release), and the clear-storage button. setupOfflineTiers() is called
   once from boot(); it queries its own DOM by id/class, so it is a no-op on
   pages without the offline markup. COMMIT_COUNT / RELEASE_COMMITS / analyserVersion
   are passed in (COMMIT_COUNT is bumped in app.js by save.bat, so it must live there).

   NOTE: TIERS.essentials below is the offline manifest of app modules - keep it in
   step with sw.js SHELL when adding a new core/renderer/parser module. */
import { el } from './util.js';
import { renderHistoryPanel } from './history.js';
import { MDX_OFFLINE_URLS, MDX_RETIRED_URLS, MDX_TIER_MB } from '../lib/mdx-model.js';
import { DFN_MODEL, DFN_RETIRED_URLS } from '../lib/dfn-model.js';
// The denoise model on its own (its ONNX runtime is shared with MDX, already in
// MDX_OFFLINE_URLS), so the AI pack adds only this model file on top of the vocal
// separator, and the Complete tier the same on top of MDX.
const DFN_MODEL_MB = Math.round(DFN_MODEL.bytes / 1e6);
// Where "Install as app" goes on the website: the latest GitHub release, which
// carries the desktop and Android apps (the same link as the header's Get App chip).
const RELEASES_URL = 'https://github.com/KostaJovanovic/Universal-File-Analyser/releases/latest';
// Module scope, not per call: setupOfflineTiers() re-runs on every SPA navigation,
// but a download outlives the footer that started it.
// Live AbortControllers for in-progress tier downloads, so "Clear storage" can
// stop them before wiping the cache they are writing into - otherwise a running
// download keeps repopulating the just-cleared cache and records the tier as
// cached again, making the clear look inert. Shared by every boot, so a clear on
// a later page still reaches a download started on an earlier one.
const activeDownloads = new Set();
// Tiers/packs with a download running, keyed like the buttons' data-tier, so the
// fresh footer of a later navigation cannot start a second, parallel copy.
const activeTiers = new Set();
// The version-refresh re-download runs once per page load. Per boot it started
// a forced re-download of every stale tier (120-345 MB each) in parallel with
// the previous boot's.
let autoRefreshStarted = false;
export function setupOfflineTiers(COMMIT_COUNT, RELEASE_COMMITS, analyserVersion) {
    // ----- Offline download buttons -----
    const TESS_DATA = 'assets/vendor/tesseract';
    const TESS_WORKER = 'assets/vendor/tesseract/worker.min.js';
    // Remove only known retired/mutable AI objects. This includes every former
    // Heavy stem model and the replaced branch URLs, while preserving current
    // immutable models and every unrelated offline file.
    async function pruneRetiredAiStorage() {
        try {
            const retired = MDX_RETIRED_URLS.concat(DFN_RETIRED_URLS);
            const keys = await caches.keys();
            await Promise.all(keys.map(async (key) => {
                const cache = await caches.open(key);
                await Promise.all(retired.map((url) => cache.delete(url).catch(() => false)));
            }));
            await Promise.all([
                caches.delete('analyser-mdx').catch(() => false),
                caches.delete('analyser-dfn').catch(() => false),
            ]);
        }
        catch (_) { }
    }
    // Canonical per-tier download sizes - the SINGLE source of truth. Tiers are
    // cumulative (each includes every lower tier's files), so TIER_MB are totals in MB.
    // TIER_SIZES (the labels stamped onto the buttons + help-panel legend on every page,
    // and used by the post-clear reset) derive from it, and the "+N MB more" upgrade
    // deltas in refreshTierButtons() use the numbers directly. One place to edit.
    const TIER_ORDER = ['essentials', 'everything', 'complete'];
    const TIER_MB = { essentials: 50, everything: 120, complete: 345 + MDX_TIER_MB + DFN_MODEL_MB };
    const TIER_SIZES = {};
    TIER_ORDER.forEach((t) => { TIER_SIZES[t] = '~' + TIER_MB[t] + ' MB'; });
    // ffmpeg.wasm's core. tierUrls() leaves it out in an app that runs native ffmpeg.
    const WASM_FFMPEG_CORE = [
        'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/esm/ffmpeg-core.js',
        'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/esm/ffmpeg-core.wasm',
    ];
    const TIERS = {
        essentials: [
            './', './about', './patch', './compare', './manifest.json', './assets/css/analyser.css', './assets/css/fonts.css',
            './assets/js/core/app.js', './assets/js/core/formats.js', './assets/js/core/util.js', './assets/js/core/sanitize.js', './assets/js/core/search.js',
            './assets/js/core/stats-page.js', './assets/js/core/history.js', './assets/js/core/file-sniff.js', './assets/js/core/forensics.js', './assets/js/core/overlays.js', './assets/js/core/patch-tldr.js', './assets/js/core/offline-tiers.js', './assets/js/core/format-overlay.js', './assets/js/core/classify.js',
            './assets/js/renderers/photo.js', './assets/js/renderers/scrub.js', './assets/js/renderers/c2pa.js', './assets/js/renderers/ai-signals.js', './assets/js/renderers/timeline-forensic.js', './assets/js/renderers/audio.js', './assets/js/renderers/audio-analysis.js',
            './assets/js/renderers/audio-codec.js', './assets/js/renderers/video.js', './assets/js/renderers/spectrogram.js',
            './assets/js/renderers/pdf.js', './assets/js/renderers/pdf3d.js', './assets/js/renderers/archive.js', './assets/js/renderers/svg.js',
            './assets/js/renderers/csv.js', './assets/js/renderers/unknown.js', './assets/js/renderers/proprietary.js',
            './assets/js/renderers/folder.js', './assets/js/renderers/folder-archive-shared.js',
            './assets/js/renderers/treemap.js', './assets/js/core/navigate.js',
            './assets/js/renderers/photo-convert.js', './assets/js/renderers/gif-frames.js', './assets/js/renderers/audio-player.js', './assets/js/renderers/video-avi.js',
            // The asteroids easter-egg game and its modules - the whole set the
            // service-worker SHELL precaches, so Essentials really is the whole app.
            './assets/js/games/asteroids.js', './assets/js/games/config.js', './assets/js/games/style.js',
            './assets/js/games/state.js', './assets/js/games/geometry.js', './assets/js/games/world.js',
            './assets/js/games/ufos.js', './assets/js/games/drones.js', './assets/js/games/weapons.js',
            './assets/js/games/boss.js', './assets/js/games/leaderboard.js', './assets/js/games/menus.js',
            './assets/js/games/render.js', './assets/js/games/update.js', './assets/js/games/input.js',
            './assets/js/renderers/docx.js', './assets/js/renderers/xlsx.js', './assets/js/renderers/epub.js',
            './assets/js/renderers/pptx.js', './assets/js/renderers/stl.js', './assets/js/renderers/mesh-stream.js', './assets/js/renderers/zip.js',
            './assets/js/renderers/lrc.js', './assets/js/renderers/midi.js', './assets/js/renderers/subtitles.js',
            './assets/js/renderers/geo.js', './assets/js/renderers/markdown.js', './assets/js/renderers/comic.js',
            './assets/js/core/binutil.js', './assets/js/lib/plist.js', './assets/js/lib/cfbf.js', './assets/js/lib/sqlite.js', './assets/js/lib/sqlite-pages.js', './assets/js/lib/libarchive-loader.js', './assets/js/lib/openjpeg-loader.js', './assets/js/lib/xz-loader.js', './assets/js/lib/ghostscript-loader.js', './assets/js/lib/nanoprc-loader.js', './assets/js/parsers/parsers-dev.js',
            './assets/js/parsers/parsers-archive.js', './assets/js/parsers/parsers-email.js',
            './assets/js/parsers/parsers-security.js', './assets/js/parsers/parsers-gaming.js',
            './assets/js/parsers/parsers-disk.js', './assets/js/parsers/parsers-sci.js', './assets/js/parsers/parsers-osmisc.js',
            './assets/js/parsers/parsers-image.js', './assets/js/parsers/parsers-threed.js', './assets/js/parsers/parsers-geodata.js',
            './assets/js/parsers/parsers-audio.js', './assets/js/parsers/parsers-video.js', './assets/js/parsers/parsers-docs.js',
            './assets/js/parsers/parsers-raw.js', './assets/js/parsers/parser-util.js',
            // Format viewers + helpers kept in step with the service-worker SHELL so the
            // "Essentials" download really is the whole app (each is small JS; the heavy
            // viewer libraries they may pull in live in the Everything/Complete tiers).
            './assets/js/renderers/aftereffects.js', './assets/js/renderers/psd.js', './assets/js/renderers/paint.js',
            './assets/js/renderers/illustrator.js', './assets/js/renderers/font.js', './assets/js/renderers/djvu.js',
            './assets/js/renderers/mdb.js', './assets/js/renderers/mobi.js', './assets/js/renderers/dwg.js',
            './assets/js/renderers/xlsb.js', './assets/js/renderers/model3d.js', './assets/js/renderers/odf.js',
            './assets/js/renderers/legacy-office.js', './assets/js/renderers/textdoc.js', './assets/js/renderers/notebook.js',
            './assets/js/renderers/email.js', './assets/js/renderers/dataview.js', './assets/js/renderers/diagram.js',
            './assets/js/renderers/iwork.js', './assets/js/renderers/timeline.js', './assets/js/renderers/gitobject.js',
            './assets/js/renderers/paged.js', './assets/js/renderers/proprietary-formats.js', './assets/js/renderers/tiff.js',
            './assets/js/lib/tiff-strips.js', './assets/js/lib/tiff-worker.js',
            './assets/js/renderers/mpo.js', './assets/js/renderers/ico.js', './assets/js/renderers/embedded-images.js',
            './assets/js/renderers/gif-encode.js', './assets/js/renderers/webp-frames.js', './assets/js/renderers/media-reverse.js', './assets/js/renderers/compare.js',
            // Editing-project / engine viewers + the video gyro-metadata helper, kept in
            // step with the service-worker SHELL so Essentials remains the whole app.
            './assets/js/core/video-sync.js', './assets/js/renderers/premiere.js', './assets/js/renderers/davinci.js',
            './assets/js/renderers/vegas.js', './assets/js/renderers/sony-rtmd.js', './assets/js/renderers/gcsv.js',
            './assets/js/renderers/unity.js', './assets/js/renderers/vssolution.js',
            './assets/js/lib/legacy-decompress.js', './assets/js/lib/lzma-loader.js', './assets/js/lib/nrbf.js', './assets/js/lib/occt-loader.js',
            // AI vocal-separation modules (same-origin app code; the heavy ONNX runtime
            // + model URLs they pull live in the Complete tier below).
            './assets/js/lib/mdx-model.js', './assets/js/lib/mdx-stft.js', './assets/js/lib/mdx-separate.js',
            './assets/js/lib/mdx-client.js', './assets/js/lib/mdx-worker.js',
            // On-device denoise (DeepFilterNet3) modules; the heavy ONNX runtime + model
            // URLs they pull live in the Complete tier below.
            './assets/js/lib/dfn-model.js', './assets/js/lib/dfn-dsp.js', './assets/js/lib/dfn-enhance.js',
            './assets/js/lib/dfn-client.js', './assets/js/lib/dfn-worker.js',
            // Streaming file hashes (the Integrity card past HASH_SUBTLE_MAX).
            './assets/js/lib/hash-stream.js', './assets/js/lib/hash-client.js', './assets/js/lib/hash-worker.js',
            // Pure-JS TAR / .tar.gz / ISO reader, tried before libarchive.
            './assets/js/lib/stream-archive.js',
            './assets/js/core/effects.js', './assets/js/core/popups.js', './assets/js/core/export-data.js',
            './assets/img/favicon.svg', './assets/img/icon.png', './assets/img/icon-192.png', './assets/img/icon-512.png',
            './assets/vendor/exifr.umd.js',
            './assets/fonts/geist-latin.woff2', './assets/fonts/geist-latin-ext.woff2',
            './assets/fonts/geist-cyrillic.woff2', './assets/fonts/geist-cyrillic-ext.woff2',
            './assets/fonts/geist-vietnamese.woff2',
            './assets/fonts/geist-mono-latin.woff2', './assets/fonts/geist-mono-latin-ext.woff2',
            './assets/fonts/geist-mono-cyrillic.woff2', './assets/fonts/geist-mono-cyrillic-ext.woff2',
            './assets/fonts/geist-mono-symbols.woff2', './assets/fonts/geist-mono-vietnamese.woff2',
            './assets/vendor/imagemagick/index.mjs',
            './assets/vendor/imagemagick/magick.wasm',
            './assets/vendor/libraw/index.js',
            './assets/vendor/libraw/worker.js',
            './assets/vendor/libraw/libraw.js',
            './assets/vendor/libraw/libraw.wasm',
            './assets/vendor/ffmpeg/ffmpeg.js',
            './assets/vendor/ffmpeg/index.js',
            './assets/vendor/ffmpeg/classes.js',
            './assets/vendor/ffmpeg/const.js',
            './assets/vendor/ffmpeg/errors.js',
            './assets/vendor/ffmpeg/types.js',
            './assets/vendor/ffmpeg/utils.js',
            './assets/vendor/ffmpeg/worker.js',
            ...WASM_FFMPEG_CORE,
            './assets/vendor/ffmpeg/ffmpeg-util.js'
        ],
        everything: [
            './assets/vendor/jsQR.js',
            './assets/vendor/tesseract/tesseract.min.js',
            TESS_WORKER,
            TESS_DATA + '/eng.traineddata.gz',
            TESS_DATA + '/tesseract-core-simd-lstm.wasm.js',
            TESS_DATA + '/tesseract-core-simd-lstm.wasm',
            TESS_DATA + '/tesseract-core-lstm.wasm.js',
            TESS_DATA + '/tesseract-core-lstm.wasm',
            './assets/vendor/leaflet/leaflet.css',
            './assets/vendor/leaflet/leaflet.js',
            './assets/vendor/leaflet/images/marker-icon.png',
            './assets/vendor/leaflet/images/marker-icon-2x.png',
            './assets/vendor/leaflet/images/marker-shadow.png',
            './assets/vendor/leaflet/images/layers.png',
            './assets/vendor/leaflet/images/layers-2x.png',
            './assets/vendor/heic2any.min.js',
            './assets/vendor/pdfjs/pdf.min.mjs',
            './assets/vendor/pdfjs/pdf.worker.min.mjs',
            './assets/vendor/fflate.js',
            './assets/vendor/lottie/lottie.min.js',
            './assets/vendor/sqljs/sql-wasm.js',
            './assets/vendor/sqljs/sql-wasm.wasm',
            './assets/vendor/fzstd.js',
            './assets/vendor/libarchive/la-archive.js',
            './assets/vendor/libarchive/worker-bundle.js',
            './assets/vendor/libarchive/wasm-gen/libarchive.wasm',
            './assets/vendor/openjpeg/openjpegwasm.js',
            './assets/vendor/openjpeg/openjpegwasm.wasm',
            './assets/vendor/xzwasm/xzwasm.min.js',
            // libopenmpt (~1.5 MB): the tracker engine that renders MOD/XM/IT/S3M and
            // their ~60 relatives to PCM. Here rather than in Essentials so the
            // headline "whole app" download stays where it is.
            './assets/vendor/libopenmpt.js',
            // lamejs (~150 KB): the MP3 encoder behind the waveform's MP3 export.
            './assets/vendor/lame.min.js',
            // 3Dmol.js (~500 KB): the WebGL renderer behind the chemical-structure
            // viewer - ball-and-stick for small molecules, cartoon ribbons for
            // proteins. Same reasoning as libopenmpt for putting it here.
            './assets/vendor/3dmol/3Dmol-min.js',
            // Format-specific viewer libraries (lazy-loaded on demand when their file
            // type is opened): Photoshop (ag-psd), Excel binary (SheetJS), fonts
            // (opentype.js), DjVu, Kindle/MOBI (foliate-js) and Access (mdb-reader).
            './assets/vendor/ag-psd/bundle.js',
            './assets/vendor/sheetjs/xlsx.full.min.js',
            './assets/vendor/opentype/opentype.min.js',
            './assets/vendor/djvu/djvu.js',
            './assets/vendor/foliate/mobi.js',
            './assets/vendor/mdb/mdb.js',
            // OpenCASCADE (occt-import-js) for STEP/IGES/BREP CAD - CDN-hosted, like the
            // ffmpeg core; keep the version in sync with OCCT_VERSION in occt-loader.js.
            'https://cdn.jsdelivr.net/npm/occt-import-js@0.0.23/dist/occt-import-js.js',
            'https://cdn.jsdelivr.net/npm/occt-import-js@0.0.23/dist/occt-import-js.wasm',
            // Ghostscript (~16 MB) for EPS/PostScript rendering.
            './assets/vendor/ghostscript/gs.mjs',
            './assets/vendor/ghostscript/browser.js',
            './assets/vendor/ghostscript/gs.js',
            './assets/vendor/ghostscript/gs.wasm',
            // nanoPRC (WebAssembly) for the models in 3D PDFs - ~600 KB.
            './assets/vendor/nanoprc/nanoprc.mjs',
            './assets/vendor/nanoprc/nanoprc.wasm',
            // LibreDWG (WebAssembly) for AutoCAD DWG/DWT drawings - ~6 MB.
            './assets/vendor/libredwg/dist/libredwg-web.js',
            './assets/vendor/libredwg/wasm/libredwg-web.js',
            './assets/vendor/libredwg/wasm/libredwg-web.wasm',
            // Small on-demand pieces with no other offline guarantee: the LZMA decode
            // core (lazy-loaded by lzma-loader.js), the MP4/WebM muxers behind the G-code
            // viewer's clip export (lazy-imported by gcode.js), the LUT preview sample
            // image (fetched at runtime by lut.js) and the PNG favicon fallback.
            './assets/vendor/lzma/lzma-decode.js',
            './assets/vendor/mp4-muxer.min.mjs',
            './assets/vendor/webm-muxer.min.mjs',
            './assets/img/LUT_TEST.jpg',
            './assets/img/favicon.png',
            // Pages and app modules that previously had no tier entry (most sit in the
            // sw.js SHELL, whose cache is dropped on every version bump; /atari was in
            // neither, so the Konami-code easter egg used to 404 offline). Listing them
            // here gives them the permanent analyser-offline cache too.
            './formats', './stats', './privacy', './samples', './atari',
            './assets/js/core/osint.js', './assets/js/renderers/lottie.js',
            './assets/js/renderers/photo-recover.js', './assets/js/renderers/video-recover.js',
            './assets/js/renderers/sonify.js', './assets/js/renderers/altium.js',
            './assets/js/renderers/kicad.js', './assets/js/renderers/eda-viewer.js',
            './assets/js/renderers/spice.js',
            './assets/js/renderers/ipcnet.js', './assets/js/renderers/lut.js',
            './assets/js/renderers/f3d.js', './assets/js/renderers/solidworks.js',
            './assets/js/renderers/gcode.js',
            // The /samples gallery files (~18 MB) so the demo gallery works fully
            // offline. Keep this list in step with the samples/ directory.
            './samples/3D-model.obj', './samples/3D-models.3mf', './samples/3D-printer.gcode',
            './samples/After-effects.aep', './samples/CNC-mill.tap', './samples/Cave14.ogg',
            './samples/LUT-file.cube', './samples/PCB-design.kicad_pcb', './samples/archive.zip',
            './samples/audio.mp3', './samples/image.jpg', './samples/pdf_file.pdf',
            './samples/termodinamika.csv', './samples/video.mp4', './samples/webpage.html',
            './samples/Fraunces.ttf'
        ],
        // The "Complete" tier is split into optional feature packs (FEATURES below),
        // each downloadable on its own from the Complete popup and added on top of the
        // Everything download. The tier itself stays the union of every pack, still
        // used for cumulative-cache detection and the daily version auto-refresh.
        complete: []
    };
    // OCR language packs (English ships in "Everything"; the rest stream from the
    // CDN, not the repo) and the on-device audio-AI pack (vocal separation + denoise,
    // sharing one ONNX runtime) - the two optional packs the Complete popup offers,
    // each added on top of Everything.
    const LANG_CODES = [
        'spa', 'fra', 'deu', 'ita', 'por', 'rus', 'chi_sim', 'jpn',
        'srp', 'srp_latn', 'hrv', 'ell', 'ara', 'chi_tra', 'kor', 'heb', 'tur',
        'ukr', 'pol', 'ron', 'hun', 'ces', 'slk', 'slv', 'bul', 'mkd', 'nld',
        'swe', 'nor', 'fin', 'dan',
    ];
    const LANG_URLS = LANG_CODES.map(c => 'https://tessdata.projectnaptha.com/4.0.0/' + c + '.traineddata.gz');
    const FEATURE_ORDER = ['languages', 'ai'];
    const FEATURES = {
        languages: { label: 'Languages', desc: 'Read text (OCR) in 30+ languages, not just English.', mb: TIER_MB.complete - TIER_MB.everything - MDX_TIER_MB - DFN_MODEL_MB, urls: LANG_URLS },
        // Both on-device audio AI tools ship together: the vocal separator and the
        // denoise model share one ONNX runtime, so the denoise model is a small add
        // on top of the separator rather than its own pack.
        ai: { label: 'AI vocal separation', desc: 'Split a song into separate vocal and instrumental stems, and remove background noise from a recording, on your device.', mb: MDX_TIER_MB + DFN_MODEL_MB, urls: MDX_OFFLINE_URLS.concat([DFN_MODEL.url]) },
    };
    // ORT runtime is shared between the AI packs, so add only the denoise MODEL on
    // top of MDX_OFFLINE_URLS (which already carries the runtime) to avoid duplicates.
    TIERS.complete = LANG_URLS.concat(MDX_OFFLINE_URLS).concat([DFN_MODEL.url]);
    // Built lazily the first time the Complete popup opens.
    let featPopup = null;
    const featButtons = {};
    // Shared note under the download buttons (created on first use), used to report
    // any files that failed to download. Pass '' to clear it.
    function setOfflineStatus(msg) {
        const options = document.querySelector('.offline-options');
        if (!options)
            return;
        let status = document.getElementById('offlineStatus');
        if (!msg) {
            if (status) {
                status.hidden = true;
                status.textContent = '';
            }
            return;
        }
        if (!status) {
            status = document.createElement('p');
            status.id = 'offlineStatus';
            status.className = 'offline-status';
            status.setAttribute('role', 'status');
            options.insertAdjacentElement('afterend', status);
        }
        status.textContent = msg;
        status.hidden = false;
    }
    // Persisted record of which tiers are fully cached and at what app version, so
    // the "Cached" tag can be restored on load and a tier refreshed when the app
    // updates. localStorage 'anr-offline' = { <tier>: <COMMIT_COUNT cached at>, ... }.
    function readOfflineState() {
        try {
            return JSON.parse(localStorage.getItem('anr-offline') || '{}') || {};
        }
        catch (_) {
            return {};
        }
    }
    function writeOfflineState(state) {
        try {
            localStorage.setItem('anr-offline', JSON.stringify(state));
        }
        catch (_) { }
    }
    // Which optional Complete-popup packs (languages / ai) are cached, at what app
    // version. Separate from the tier record so a pack can be held on its own.
    function readFeatState() {
        try {
            return JSON.parse(localStorage.getItem('anr-offline-feat') || '{}') || {};
        }
        catch (_) {
            return {};
        }
    }
    function writeFeatState(state) {
        try {
            localStorage.setItem('anr-offline-feat', JSON.stringify(state));
        }
        catch (_) { }
    }
    // Probe the offline cache for the highest tier actually present, by checking a
    // sentinel file each tier adds last (downloads run in order, so the last file
    // being cached means the tier finished). Lets the "Cached" tag self-heal when
    // a tier was cached before this record existed, or localStorage was wiped.
    async function detectCachedTier() {
        try {
            const cache = await caches.open('analyser-offline');
            const has = async (url) => !!(url && await cache.match(new Request(url)));
            // Complete's sentinel is the AI model, which the audio panel can download on
            // its own (without the tier) - so require an Everything-tier file too, or a
            // lone model fetched from the Isolate panel would be misread as a full
            // Complete cache.
            if (await has(TIERS.complete[TIERS.complete.length - 1])
                && await has(TIERS.everything[TIERS.everything.length - 1]))
                return 'complete';
            if (await has(TIERS.everything[TIERS.everything.length - 1]))
                return 'everything';
            if (await has(TIERS.essentials[TIERS.essentials.length - 1]))
                return 'essentials';
        }
        catch (_) { }
        return null;
    }
    // The "✓ Cached" badge pinned to the bottom of a button (created lazily so the
    // HTML stays untouched across all three pages that share this markup).
    function cachedBadge(btn) {
        let badge = btn.querySelector('.offline-cached');
        if (!badge) {
            badge = document.createElement('span');
            badge.className = 'offline-cached';
            badge.hidden = true;
            btn.appendChild(badge);
        }
        return badge;
    }
    function markCached(btn, version) {
        const badge = cachedBadge(btn);
        // Parts are separate spans so the responsive trimming is pure CSS: on mobile
        // the checkmark and the · separator are hidden (a - is shown instead), so the
        // badge reads just "Cached - v2.0". Desktop keeps "✓ Cached · v2.0".
        const ver = 'v' + analyserVersion(Number(version), RELEASE_COMMITS);
        badge.textContent = '';
        badge.appendChild(el('span', { class: 'offline-cached-check' }, '✓'));
        badge.appendChild(el('span', {}, 'Cached'));
        badge.appendChild(el('span', { class: 'offline-cached-dot' }, '·'));
        badge.appendChild(el('span', { class: 'offline-cached-dash' }, '-'));
        badge.appendChild(el('span', {}, ver));
        badge.hidden = false;
        btn.classList.add('is-done', 'is-fading');
    }
    // The apps run a real ffmpeg binary when they find one (desktop/ffmpeg-native.mjs,
    // AnrFfmpeg.java), and then the ~31 MB WASM core is never loaded, so a tier
    // skips it. With no binary the core is cached as on the website. Asked quietly,
    // so this question never raises the desktop's "get FFmpeg" offer.
    async function tierUrls(tier) {
        let urls = [...TIERS.essentials];
        if (tier === 'everything' || tier === 'complete')
            urls.push(...TIERS.everything);
        if (tier === 'complete')
            urls.push(...TIERS.complete);
        const ff = window.anrDesktop && window.anrDesktop.ffmpeg;
        if (ff) {
            let native = false;
            try {
                const caps = await ff.caps({ quiet: true });
                native = !!(caps && caps.available);
            }
            catch (_) { }
            if (native)
                urls = urls.filter((u) => !WASM_FFMPEG_CORE.includes(u));
        }
        return urls;
    }
    // Reflect the current offline state across all three tier buttons at once:
    //  - the highest cached tier keeps its "Cached" badge,
    //  - every LOWER tier it already covers is greyed out and marked "Included"
    //    (downloading a tier caches all lower tiers' files too, so you already have them),
    //  - every HIGHER tier shows how much MORE storage upgrading to it costs ("+~N MB"),
    //    relative to what's cached, instead of its full size.
    // Buttons mid-download (is-active) are left to their own live progress UI.
    function refreshTierButtons() {
        const state = readOfflineState();
        let cachedIdx = -1;
        TIER_ORDER.forEach((t, i) => { if (state[t] != null)
            cachedIdx = Math.max(cachedIdx, i); });
        const cachedMb = cachedIdx >= 0 ? TIER_MB[TIER_ORDER[cachedIdx]] : 0;
        document.querySelectorAll('.offline-btn').forEach((btn) => {
            if (btn.classList.contains('is-active'))
                return;
            const tier = btn.dataset.tier;
            const idx = TIER_ORDER.indexOf(tier);
            const sizeEl = btn.querySelector('.offline-size');
            if (idx < 0)
                return;
            if (idx === cachedIdx) {
                // The highest cached tier: full "Cached" badge, shown normally (not greyed).
                btn.classList.remove('is-included');
                if (sizeEl)
                    sizeEl.textContent = 'Cached';
                markCached(btn, state[tier] != null ? state[tier] : COMMIT_COUNT);
            }
            else if (idx < cachedIdx) {
                // Already covered by a higher cached tier: grey it out, not clickable.
                cachedBadge(btn).hidden = true;
                btn.classList.add('is-done', 'is-included');
                btn.classList.remove('is-fading');
                if (sizeEl)
                    sizeEl.textContent = 'Included';
            }
            else {
                // Not cached yet: clickable, and show the incremental upgrade cost only.
                cachedBadge(btn).hidden = true;
                btn.classList.remove('is-done', 'is-fading', 'is-included');
                if (sizeEl)
                    sizeEl.textContent = cachedIdx >= 0 ? '+~' + (TIER_MB[tier] - cachedMb) + ' MB' : TIER_SIZES[tier];
            }
        });
        refreshCompleteButton();
    }
    // Download (or, with force, re-download) every file in a tier into the
    // 'analyser-offline' cache, driving the button's progress bar. Records the
    // current app version on full success. On partial failure a user-initiated
    // download clears the record (so the button offers a retry), but the automatic
    // version-refresh (auto) leaves the existing cached record untouched - a flaky
    // network must not downgrade a tier the user already has fully cached.
    // Core cache loop shared by tier and feature-pack downloads: fetch every URL
    // into the 'analyser-offline' cache, driving the button's progress bar. Returns
    // the outcome so the caller records the right state (a tier vs a pack) itself.
    async function runCacheLoop(btn, urls, force) {
        const abort = new AbortController();
        activeDownloads.add(abort);
        btn.classList.add('is-active');
        btn.classList.remove('is-done', 'is-fading');
        const bar = btn.querySelector('.offline-bar');
        const sizeEl = btn.querySelector('.offline-size');
        cachedBadge(btn).hidden = true;
        bar.hidden = false;
        function setBar(frac) {
            const ch = parseFloat(getComputedStyle(bar).fontSize) * 0.6 || 8;
            // Fit to the bar's own content width - it already excludes the button's
            // padding, so this adapts to the resized (narrower) mobile buttons
            // instead of assuming desktop padding. Reserve 2 chars for the [ ].
            const barW = bar.clientWidth || btn.clientWidth;
            const total = Math.max(4, Math.floor(barW / ch) - 2);
            const filled = Math.round(Math.max(0, Math.min(1, frac)) * total);
            bar.innerHTML = '[<span class="offline-bar-fill">' +
                '/'.repeat(filled) + '</span>' +
                ' '.repeat(total - filled) + ']';
        }
        setBar(0);
        const cache = await caches.open('analyser-offline');
        setOfflineStatus(''); // a fresh attempt clears any previous failure note
        let done = 0, failed = 0;
        const failedUrls = [];
        for (const url of urls) {
            if (abort.signal.aborted)
                break; // Clear storage cancelled us mid-run
            let ok = false;
            try {
                // force re-fetches even cached entries (used by the daily version
                // refresh); unchanged files come cheaply from the HTTP cache / 304.
                const exists = force ? null : await cache.match(new Request(url));
                if (exists) {
                    ok = true;
                }
                else {
                    // CORS only - no opaque no-cors fallback. Every remote asset here
                    // (ffmpeg core, OCCT, Tesseract data, the ONNX runtime) is later
                    // fetched in CORS mode, and an opaque cache entry turns that fetch
                    // into a network error while the badge claims "Cached". A host that
                    // refuses CORS is a real failure the user can retry.
                    const resp = await fetch(url, { mode: url.startsWith('http') ? 'cors' : 'same-origin', signal: abort.signal });
                    if (resp && resp.ok) {
                        await cache.put(url, resp);
                        ok = true;
                    }
                }
            }
            catch (_) { }
            if (!ok) {
                failed++;
                failedUrls.push(url);
            }
            done++;
            setBar(done / urls.length);
            sizeEl.textContent = done + ' / ' + urls.length;
        }
        activeDownloads.delete(abort);
        btn.classList.remove('is-active');
        return { aborted: abort.signal.aborted, failed, failedUrls, total: urls.length, setBar, sizeEl };
    }
    // Name the files that failed so a single bad URL (offline asset, blocked CDN) is
    // identifiable rather than just a count. Basenames, capped so a mass failure
    // doesn't flood the status line. Leaves the button enabled for a retry.
    function reportDownloadFailure(r) {
        r.sizeEl.textContent = 'Try again';
        const shortName = (u) => { try {
            return decodeURIComponent(u.split('?')[0].split('/').pop()) || u;
        }
        catch (_) {
            return u;
        } };
        const names = r.failedUrls.map(shortName);
        const shown = names.slice(0, 8).join(', ') + (names.length > 8 ? ', +' + (names.length - 8) + ' more' : '');
        setOfflineStatus(r.failed + ' of ' + r.total + ' file' + (r.total === 1 ? '' : 's') +
            ' failed to download (' + shown + '). You may be offline or a server was unreachable - try again to finish.');
    }
    // Download (or, with force, re-download) a cumulative tier into the offline cache.
    async function downloadTier(btn, { force = false, auto = false } = {}) {
        if (btn.classList.contains('is-active'))
            return false;
        const tier = btn.dataset.tier;
        if (activeTiers.has(tier))
            return false; // already running from an earlier boot
        activeTiers.add(tier);
        let r;
        try {
            r = await runCacheLoop(btn, await tierUrls(tier), force);
        }
        finally {
            activeTiers.delete(tier);
        }
        if (r.aborted)
            return false; // Clear storage cancelled us: it resets the UI itself
        r.setBar(1);
        const state = readOfflineState();
        if (r.failed > 0) {
            // Automatic version-refresh must NOT tear down a tier the user already has
            // fully cached over a transient network failure - keep the record and retry
            // next load. A user-initiated attempt drops the record so it offers a retry.
            if (auto) {
                refreshTierButtons();
                return false;
            }
            reportDownloadFailure(r);
            delete state[tier];
            writeOfflineState(state);
            return false;
        }
        r.sizeEl.textContent = 'Cached';
        state[tier] = COMMIT_COUNT;
        writeOfflineState(state);
        // Refresh ALL buttons: this one gets its badge, lower tiers grey out as "Included",
        // higher tiers switch to the "+N MB more" upgrade delta.
        refreshTierButtons();
        return true;
    }
    // Download one optional feature pack (Languages / AI) from the Complete popup,
    // on top of the Everything base (already-cached base files come free from the
    // loop's cache.match). Completing both packs crowns the "Complete" tier.
    async function downloadFeature(btn, key) {
        if (btn.classList.contains('is-active'))
            return false;
        const feat = FEATURES[key];
        if (!feat)
            return false;
        if (activeTiers.has('feat:' + key))
            return false; // already running from an earlier boot
        activeTiers.add('feat:' + key);
        let r;
        try {
            r = await runCacheLoop(btn, (await tierUrls('everything')).concat(feat.urls), false);
        }
        finally {
            activeTiers.delete('feat:' + key);
        }
        if (r.aborted)
            return false;
        r.setBar(1);
        if (r.failed > 0) {
            reportDownloadFailure(r);
            return false;
        }
        r.sizeEl.textContent = 'Cached';
        // The Everything base is cached now too - record it, this pack, and the whole
        // Complete tier once both packs are in.
        const state = readOfflineState();
        state.essentials = COMMIT_COUNT;
        state.everything = COMMIT_COUNT;
        const feats = readFeatState();
        feats[key] = COMMIT_COUNT;
        writeFeatState(feats);
        if (FEATURE_ORDER.every(k => feats[k] != null))
            state.complete = COMMIT_COUNT;
        writeOfflineState(state);
        refreshTierButtons();
        refreshFeatureButtons();
        return true;
    }
    // Paint each feature button in the popup from the saved pack state.
    function refreshFeatureButtons() {
        const feats = readFeatState();
        FEATURE_ORDER.forEach((key) => {
            const btn = featButtons[key];
            if (!btn || btn.classList.contains('is-active'))
                return;
            const sizeEl = btn.querySelector('.offline-size');
            const bar = btn.querySelector('.offline-bar');
            if (feats[key] != null) {
                if (sizeEl)
                    sizeEl.textContent = 'Cached';
                markCached(btn, feats[key]);
            }
            else {
                cachedBadge(btn).hidden = true;
                btn.classList.remove('is-done', 'is-fading', 'is-included');
                if (bar)
                    bar.hidden = true;
                if (sizeEl)
                    sizeEl.textContent = '~' + FEATURES[key].mb + ' MB';
            }
        });
    }
    // The Complete button opens the feature popup rather than downloading directly.
    // refreshTierButtons paints it as a tier (Cached / +N MB); when only one of the
    // two packs is cached, show the pack count so the partial state reads at a glance.
    function refreshCompleteButton() {
        const btn = document.querySelector('.offline-options .offline-btn[data-tier="complete"]');
        if (!btn || btn.classList.contains('is-active'))
            return;
        const state = readOfflineState();
        if (state.complete != null)
            return; // fully cached: keep the "Cached" badge
        const feats = readFeatState();
        const have = FEATURE_ORDER.filter(k => feats[k] != null).length;
        if (!have)
            return; // nothing yet: keep the size / upgrade label
        const sizeEl = btn.querySelector('.offline-size');
        if (sizeEl)
            sizeEl.textContent = have + ' of ' + FEATURE_ORDER.length + ' packs';
        btn.classList.remove('is-done', 'is-fading', 'is-included');
        cachedBadge(btn).hidden = true;
    }
    // The Complete popup: two optional packs on top of Everything, each a real
    // offline-btn (progress + Cached badge). Built once, on first open. Reuses the
    // .anr-modal overlay pattern (Escape / backdrop close, one at a time).
    function closeFeaturePopup() {
        if (!featPopup)
            return;
        featPopup.classList.remove('is-open');
        document.removeEventListener('keydown', featPopup._onKey);
        // The overlay is reused (not rebuilt), so after the fade take it out of layout
        // entirely - display:none has no hitbox on any browser, unlike a transparent
        // fixed box which can keep swallowing taps (seen on Samsung Internet).
        clearTimeout(featPopup._hideT);
        featPopup._hideT = setTimeout(() => { featPopup.style.display = 'none'; }, 220);
    }
    function buildFeaturePopup() {
        if (featPopup)
            return;
        const closeBtn = el('button', { type: 'button', class: 'anr-modal-btn anr-modal-cancel' }, 'Close');
        const list = el('div', { class: 'offline-feat-list' });
        FEATURE_ORDER.forEach((key) => {
            const f = FEATURES[key];
            const btn = el('button', { type: 'button', class: 'offline-btn offline-feat-btn', 'data-feature': key }, [
                el('span', { class: 'offline-tier' }, f.label),
                el('span', { class: 'offline-desc' }, f.desc),
                el('span', { class: 'offline-size' }, '~' + f.mb + ' MB'),
                el('div', { class: 'offline-bar', hidden: true }, el('div', { class: 'offline-bar-fill' })),
            ]);
            btn.addEventListener('click', () => {
                if (btn.classList.contains('is-active') || btn.classList.contains('is-done'))
                    return;
                downloadFeature(btn, key);
            });
            featButtons[key] = btn;
            list.appendChild(btn);
        });
        const card = el('div', { class: 'anr-modal-card offline-feat-card' }, [
            el('p', { class: 'anr-modal-kicker' }, 'Complete'),
            el('p', { class: 'anr-modal-title' }, 'Extra downloads'),
            el('p', { class: 'offline-feat-note' }, 'Optional packs, added on top of the Everything download. Pick what you need - each one works fully offline once cached.'),
            list,
            el('div', { class: 'anr-modal-actions' }, [closeBtn]),
        ]);
        featPopup = el('div', { class: 'anr-modal offline-feat-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Extra downloads' }, card);
        document.body.appendChild(featPopup);
        featPopup._onKey = (e) => { if (e.key === 'Escape')
            closeFeaturePopup(); };
        closeBtn.addEventListener('click', closeFeaturePopup);
        featPopup.addEventListener('click', (e) => { if (e.target === featPopup)
            closeFeaturePopup(); });
    }
    function openFeaturePopup() {
        buildFeaturePopup();
        refreshFeatureButtons();
        clearTimeout(featPopup._hideT);
        featPopup.style.display = ''; // undo the closed display:none before fading in
        document.removeEventListener('keydown', featPopup._onKey);
        document.addEventListener('keydown', featPopup._onKey);
        requestAnimationFrame(() => featPopup.classList.add('is-open'));
    }
    // The help-panel legend always shows the absolute per-tier totals (it describes the
    // tiers, not the live upgrade state). Stamped from the canonical map so every page
    // agrees and any stale figure baked into the markup is overridden.
    document.querySelectorAll('.offline-help-panel > div').forEach(d => {
        const tier = (d.querySelector('strong')?.textContent || '').trim().toLowerCase();
        const s = d.querySelector('span');
        if (s && TIER_SIZES[tier])
            s.textContent = TIER_SIZES[tier];
    });
    // Button labels are dynamic (greyed "Included" for covered tiers, "+N MB more" deltas
    // for upgrades), so let refreshTierButtons own them - it reads the saved state.
    refreshTierButtons();
    document.querySelectorAll('.offline-options .offline-btn').forEach(btn => {
        // The Complete tier opens the feature-pack popup instead of downloading directly.
        if (btn.dataset.tier === 'complete') {
            btn.addEventListener('click', () => {
                if (btn.classList.contains('is-active'))
                    return;
                openFeaturePopup();
            });
            return;
        }
        btn.addEventListener('click', () => {
            if (btn.classList.contains('is-active') || btn.classList.contains('is-done'))
                return;
            downloadTier(btn, { force: false });
        });
    });
    // ----- Collapsible "Download for offline use" -----
    // The section's heading is a toggle. Default state on load: expanded when
    // nothing is cached yet (first-time visitors get the options in front of them),
    // collapsed once any tier is downloaded (return visits stay tidy). A manual
    // toggle wins for the rest of the session and isn't overridden by the async
    // self-heal below; clearing storage resets that so it re-opens.
    const offlineSection = document.getElementById('offlineSection');
    const offlineToggle = document.getElementById('offlineToggle');
    let offlineUserToggled = false;
    function setOfflineOpen(open) {
        if (!offlineSection || !offlineToggle)
            return;
        offlineSection.classList.toggle('is-open', open);
        offlineToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    function applyDefaultOfflineCollapse() {
        if (offlineUserToggled)
            return;
        setOfflineOpen(Object.keys(readOfflineState()).length === 0);
    }
    if (offlineToggle) {
        offlineToggle.addEventListener('click', () => {
            offlineUserToggled = true;
            setOfflineOpen(offlineToggle.getAttribute('aria-expanded') !== 'true');
        });
    }
    applyDefaultOfflineCollapse();
    // On every load: restore the persisted "Cached" badges, then re-check the app
    // version - refreshing in place any cached tier whose files were stored under
    // an older version (i.e. the app updated since they were downloaded). Files
    // that did not change come cheaply from the HTTP cache, so the refresh is light.
    (async () => {
        await pruneRetiredAiStorage();
        let state = readOfflineState();
        const buttons = {};
        document.querySelectorAll('.offline-btn').forEach(b => { buttons[b.dataset.tier] = b; });
        // Self-heal: if nothing is recorded (a tier cached before this record
        // existed, or localStorage was wiped) but files are actually in the offline
        // cache, backfill the record for the highest tier present so the tag shows.
        if (!Object.keys(state).length) {
            const detected = await detectCachedTier();
            if (detected) {
                state[detected] = COMMIT_COUNT;
                writeOfflineState(state);
            }
        }
        // A self-healed tier means something IS cached after all - re-apply the
        // default collapse so the section starts closed (unless the user toggled it).
        applyDefaultOfflineCollapse();
        // Paint the restored / self-healed state (badges, greying, upgrade deltas).
        refreshTierButtons();
        // Once per page load (see autoRefreshStarted): later boots only repaint.
        if (autoRefreshStarted || !Object.keys(buttons).length)
            return;
        autoRefreshStarted = true;
        for (const tier of Object.keys(state)) {
            if (state[tier] !== COMMIT_COUNT && buttons[tier]) {
                await downloadTier(buttons[tier], { force: true, auto: true });
            }
        }
        refreshTierButtons();
    })();
    // ----- Install as app -----
    // Website: the button opens the latest GitHub release in a new tab, where the
    // desktop and Android apps are. It no longer offers the browser's PWA install.
    // Desktop app and Android: the reader already has the app, so the button
    // becomes "Check for updates" and asks the shell (desktop/updater.mjs,
    // AnrUpdate.java), which shows the answer itself. A shell without that
    // method hides it. The download tiers stay - those still matter there (the
    // ffmpeg core, OCCT, Tesseract data and the ONNX models are all remote).
    // onclick, not addEventListener: this runs on every SPA navigation, and one
    // handler must not become several.
    const installBtn = document.getElementById('offlineInstall');
    if (installBtn && window.anrDesktop) {
        const check = window.anrDesktop.checkUpdates;
        if (check) {
            installBtn.textContent = 'Check for updates';
            installBtn.onclick = () => { check().catch(() => { }); };
        }
        else {
            installBtn.hidden = true;
        }
    }
    else if (installBtn) {
        installBtn.onclick = () => { window.open(RELEASES_URL, '_blank', 'noopener'); };
    }
    // The footer's tagline says "Everything runs in your browser.", which is not
    // true of an app, so the apps say what is: nothing needs a connection.
    if (window.anrDesktop) {
        const mark = document.querySelector('.footer-mark');
        if (mark)
            mark.textContent = 'Everything runs offline.';
    }
    // Still swallow beforeinstallprompt, so the browser shows no install banner of
    // its own: the site points at the apps now, not at a PWA install. The listener
    // is window-level and setupOfflineTiers() re-runs on every SPA navigation, so
    // wire it once.
    if (!setupOfflineTiers._winWired) {
        setupOfflineTiers._winWired = true;
        window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); });
    }
    // ----- Clear storage: everything this site has put on the device. -----
    //        Analysis-side state (history, the queued stats pings, nudge timers, the
    //        Asteroids scores), every IndexedDB database, all of sessionStorage AND
    //        the offline downloads - the 'analyser-offline' tier cache plus the model
    //        caches ('analyser-mdx-v2', 'analyser-dfn-v2', the shared runtime cache,
    //        and their legacy predecessors), together with the records that say they
    //        are cached.
    //        Reclaiming that space was previously
    //        impossible from inside the site: nothing else deletes those caches (the
    //        service worker's KEEP_CACHES deliberately preserves all three across
    //        version bumps), so this button was the only place it could live.
    //
    //        What survives is SETTINGS, never stored data:
    //          - 'anr-theme' (+ ':ts')      the light/dark choice
    //          - 'anr-a11y'                 Clear view, the low-vision mode
    //          - 'anr-asteroids-settings'   the game's options object
    //        Wiping any of them would change how the site BEHAVES for someone who
    //        only asked to delete what it had stored - and two are accessibility
    //        choices: app.js marks 'anr-a11y' permanent precisely so it can never
    //        silently expire, and the game's object carries "Reduce flashing",
    //        which is the same kind of promise. The game's PROGRESS goes with
    //        everything else - high score, best wave, boss unlock, start wave,
    //        the dismissed keyboard hint, and the leaderboard name/submit counter.
    //
    //        Not touched: the service worker's app-shell cache (keyed by VERSION).
    //        That is the application itself, not user data, and the SW repopulates
    //        it on the next online load - deleting it would only break offline use
    //        until then. The native builds ship their content as static files, so
    //        they are unaffected by any of the cache deletions here.
    const clearBtn = document.getElementById('offlineClear');
    if (clearBtn) {
        clearBtn.addEventListener('click', async () => {
            clearBtn.textContent = 'Clearing…';
            // Stop any tier/pack download still running FIRST. Left alone it would carry
            // on writing into the cache we are about to delete and re-record its tier as
            // cached, which is what makes a clear look inert (see activeDownloads above).
            for (const abort of activeDownloads) {
                try {
                    abort.abort();
                }
                catch (_) { }
            }
            activeDownloads.clear();
            // Preserve the settings keys, wipe localStorage + sessionStorage, restore
            // them. Everything else goes, including the download records
            // ('anr-offline' / 'anr-offline-feat') - they must not outlive the caches
            // they describe, or the badges would claim a download that is no longer
            // there. Model readiness itself is probed directly from Cache Storage.
            // The game's keys live in games/config.js; only its options object is
            // listed here, deliberately - see the note above.
            const KEEP = ['anr-theme', 'anr-theme:ts', 'anr-a11y', 'anr-asteroids-settings'];
            const kept = {};
            for (const k of KEEP) {
                const v = localStorage.getItem(k);
                if (v !== null)
                    kept[k] = v;
            }
            try {
                localStorage.clear();
            }
            catch (_) { }
            try {
                sessionStorage.clear();
            }
            catch (_) { }
            for (const k in kept) {
                try {
                    localStorage.setItem(k, kept[k]);
                }
                catch (_) { }
            }
            // Every IndexedDB database (analysis-side state).
            try {
                if (indexedDB.databases) {
                    const dbs = await indexedDB.databases();
                    await Promise.all(dbs.map(d => d.name && new Promise(res => {
                        const req = indexedDB.deleteDatabase(d.name);
                        req.onsuccess = req.onerror = req.onblocked = () => res();
                    })));
                }
            }
            catch (_) { }
            // The downloads themselves. Each delete is independently caught so a bucket
            // that does not exist (nothing was ever downloaded) can't abort the rest.
            try {
                await Promise.all([
                    'analyser-offline', 'analyser-mdx-v2', 'analyser-mdx',
                    'analyser-dfn-v2', 'analyser-dfn', 'analyser-ai-runtime',
                ]
                    .map((name) => caches.delete(name).catch(() => false)));
            }
            catch (_) { }
            // Records and caches are both gone, so the tier/pack badges repaint as
            // un-cached - detectCachedTier()'s sentinel probe now finds nothing.
            refreshTierButtons();
            refreshFeatureButtons();
            renderHistoryPanel(); // history lived in localStorage - now wiped
            clearBtn.textContent = 'Data cleared ✓';
            setTimeout(() => { clearBtn.textContent = 'Clear storage'; }, 3000);
        });
    }
}
//# sourceMappingURL=offline-tiers.js.map