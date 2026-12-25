/* Analyser - service worker
   Precache the app shell; serve everything cache-first (version-epoched cache, so
   a hit needs no revalidation), falling back to the network only on a miss. */

const VERSION = 'analyser-v369';

// Local dev (server.bat on localhost, or a LAN IP for phone testing) skips all
// caching: the SW becomes a network pass-through so a single refresh shows the
// latest edits, with no manual cache clearing. Production (analyser.valjdakosta.com)
// is none of these hosts, so it keeps the full offline-first behaviour below.
const HOST = self.location.hostname;
const DEV = HOST === 'localhost' || HOST === '127.0.0.1' || HOST === '0.0.0.0' ||
  /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(HOST);
const SHELL = [
  './',
  './about',
  './patch',
  './formats',
  './stats',
  './privacy',
  './samples',
  './compare',
  './manifest.json',
  './assets/css/analyser.css',
  './assets/css/fonts.css',
  './assets/js/core/app.js',
  './assets/js/core/effects.js',
  './assets/js/core/popups.js',
  './assets/js/core/export-data.js',
  './assets/js/core/util.js',
  './assets/js/core/sanitize.js',
  './assets/js/core/limits.js',
  './assets/js/core/osint.js',
  './assets/js/core/formats.js',
  './assets/js/core/search.js',
  './assets/js/core/stats-page.js',
  './assets/js/core/history.js',
  './assets/js/core/file-sniff.js',
  './assets/js/core/forensics.js',
  './assets/js/core/overlays.js',
  './assets/js/core/patch-tldr.js',
  './assets/js/core/offline-tiers.js',
  './assets/js/core/format-overlay.js',
  './assets/js/core/classify.js',
  './assets/js/renderers/photo.js',
  './assets/js/renderers/media-ui.js',
  './assets/js/renderers/lottie.js',
  './assets/js/renderers/photo-convert.js',
  './assets/js/renderers/photo-recover.js',
  './assets/js/renderers/photo-forensics.js',
  './assets/js/renderers/jpeg-salvage.js',
  './assets/js/renderers/carve-gallery.js',
  './assets/js/renderers/scrub.js',
  './assets/js/renderers/c2pa.js',
  './assets/js/renderers/ai-signals.js',
  './assets/js/renderers/timeline-forensic.js',
  './assets/js/renderers/gif-frames.js',
  './assets/js/renderers/webp-frames.js',
  './assets/js/renderers/gif-encode.js',
  './assets/js/renderers/ico.js',
  './assets/js/renderers/embedded-images.js',
  './assets/js/renderers/mpo.js',
  './assets/js/renderers/tiff.js',
  './assets/js/renderers/media-reverse.js',
  './assets/js/games/asteroids.js',
  './assets/js/games/config.js',
  './assets/js/games/style.js',
  './assets/js/games/state.js',
  './assets/js/games/geometry.js',
  './assets/js/games/world.js',
  './assets/js/games/ufos.js',
  './assets/js/games/drones.js',
  './assets/js/games/weapons.js',
  './assets/js/games/boss.js',
  './assets/js/games/leaderboard.js',
  './assets/js/games/menus.js',
  './assets/js/games/render.js',
  './assets/js/games/update.js',
  './assets/js/games/input.js',
  './assets/js/renderers/audio.js',
  './assets/js/renderers/audio-player.js',
  './assets/js/renderers/audio-analysis.js',
  './assets/js/renderers/audio-codec.js',
  './assets/js/renderers/audio-forensics.js',
  './assets/js/renderers/audio-dsp.js',
  './assets/js/renderers/audio-dsp-client.js',
  './assets/js/renderers/audio-dsp-worker.js',
  './assets/js/renderers/video.js',
  './assets/js/renderers/video-avi.js',
  './assets/js/renderers/video-recover.js',
  './assets/js/renderers/video-forensics.js',
  './assets/js/renderers/video-telemetry.js',
  './assets/js/renderers/video-bitstream.js',
  './assets/js/renderers/sony-rtmd.js',
  './assets/js/renderers/gcsv.js',
  './assets/js/core/video-sync.js',
  './assets/js/renderers/spectrogram.js',
  './assets/js/renderers/sonify.js',
  './assets/js/renderers/pdf.js',
  './assets/js/renderers/pdf3d.js',
  './assets/js/renderers/archive.js',
  './assets/js/renderers/diskimage.js',
  './assets/js/renderers/diskimage-fat.js',
  './assets/js/renderers/svg.js',
  './assets/js/renderers/csv.js',
  './assets/js/renderers/lrc.js',
  './assets/js/renderers/midi.js',
  './assets/js/renderers/subtitles.js',
  './assets/js/renderers/geo.js',
  './assets/js/renderers/markdown.js',
  './assets/js/renderers/comic.js',
  './assets/js/renderers/gitobject.js',
  './assets/js/renderers/unknown.js',
  './assets/js/renderers/compare.js',
  './assets/js/renderers/proprietary.js',
  './assets/js/renderers/proprietary-formats.js',
  './assets/js/core/binutil.js',
  './assets/js/lib/bcn.js',
  './assets/js/lib/cgbi.js',
  './assets/js/lib/pe-packer.js',
  './assets/js/lib/ssdeep.js',
  './assets/js/lib/plist.js',
  './assets/js/lib/cfbf.js',
  './assets/js/lib/sqlite.js',
  './assets/js/lib/sqlite-pages.js',
  './assets/js/renderers/mesh-stream.js',
  './assets/js/lib/libarchive-loader.js',
  './assets/js/lib/openjpeg-loader.js',
  './assets/js/lib/xz-loader.js',
  './assets/js/lib/lzma-loader.js',
  './assets/js/lib/legacy-decompress.js',
  './assets/js/lib/nrbf.js',
  './assets/js/lib/ghostscript-loader.js',
  './assets/js/lib/nanoprc-loader.js',
  './assets/js/lib/mdx-model.js',
  './assets/js/lib/mdx-stft.js',
  './assets/js/lib/mdx-separate.js',
  './assets/js/lib/mdx-client.js',
  './assets/js/lib/mdx-worker.js',
  './assets/js/lib/dfn-model.js',
  './assets/js/lib/dfn-dsp.js',
  './assets/js/lib/dfn-enhance.js',
  './assets/js/lib/dfn-client.js',
  './assets/js/lib/hash-stream.js',
  './assets/js/lib/hash-client.js',
  './assets/js/lib/hash-worker.js',
  './assets/js/lib/tiff-strips.js',
  './assets/js/lib/tiff-worker.js',
  './assets/js/lib/stream-archive.js',
  './assets/js/lib/dfn-worker.js',
  './assets/js/parsers/parsers-dev.js',
  './assets/js/parsers/parsers-archive.js',
  './assets/js/parsers/parsers-email.js',
  './assets/js/parsers/parsers-security.js',
  './assets/js/parsers/parsers-gaming.js',
  './assets/js/parsers/parsers-disk.js',
  './assets/js/parsers/parsers-sci.js',
  './assets/js/parsers/parsers-osmisc.js',
  './assets/js/parsers/parsers-image.js',
  './assets/js/parsers/parsers-threed.js',
  './assets/js/parsers/parsers-geodata.js',
  './assets/js/parsers/parsers-audio.js',
  './assets/js/parsers/parsers-video.js',
  './assets/js/parsers/parsers-docs.js',
  './assets/js/parsers/parsers-raw.js',
  './assets/js/parsers/parser-util.js',
  './assets/js/renderers/docx.js',
  './assets/js/renderers/xlsx.js',
  './assets/js/renderers/tablekit.js',
  './assets/js/lib/table-stats.js',
  './assets/js/renderers/epub.js',
  './assets/js/renderers/pptx.js',
  './assets/js/renderers/paged.js',
  './assets/js/renderers/odf.js',
  './assets/js/renderers/legacy-office.js',
  './assets/js/renderers/textdoc.js',
  './assets/js/renderers/notebook.js',
  './assets/js/renderers/email.js',
  './assets/js/renderers/dataview.js',
  './assets/js/renderers/diagram.js',
  './assets/js/renderers/iwork.js',
  './assets/js/renderers/paint.js',
  './assets/js/renderers/illustrator.js',
  './assets/js/renderers/psd.js',
  './assets/js/renderers/aseprite.js',
  './assets/js/renderers/xcf.js',
  './assets/js/renderers/sketch.js',
  './assets/js/renderers/tracker.js',
  './assets/js/renderers/terraria.js',
  './assets/js/lib/openmpt-loader.js',
  './assets/js/renderers/xlsb.js',
  './assets/js/renderers/font.js',
  './assets/js/renderers/djvu.js',
  './assets/js/renderers/mdb.js',
  './assets/js/renderers/mobi.js',
  './assets/js/renderers/dwg.js',
  './assets/js/renderers/altium.js',
  './assets/js/renderers/kicad.js',
  './assets/js/renderers/eda-viewer.js',
  './assets/js/renderers/spice.js',
  './assets/js/renderers/ipcnet.js',
  './assets/js/renderers/aftereffects.js',
  './assets/js/renderers/premiere.js',
  './assets/js/renderers/davinci.js',
  './assets/js/renderers/vegas.js',
  './assets/js/renderers/daw.js',
  './assets/js/renderers/mlmodel.js',
  './assets/js/renderers/molecule.js',
  './assets/js/renderers/ifc.js',
  './assets/js/lib/onnx.js',
  './assets/js/renderers/unity.js',
  './assets/js/renderers/vssolution.js',
  './assets/js/renderers/lut.js',
  './assets/js/renderers/xmp.js',
  './assets/js/renderers/stl.js',
  './assets/js/renderers/model3d.js',
  './assets/js/renderers/f3d.js',
  './assets/js/renderers/solidworks.js',
  './assets/js/renderers/gcode.js',
  './assets/js/renderers/timeline.js',
  './assets/js/lib/occt-loader.js',
  './assets/js/renderers/zip.js',
  './assets/js/renderers/folder.js',
  './assets/js/renderers/folder-archive-shared.js',
  './assets/js/renderers/treemap.js',
  './assets/js/core/navigate.js',
  './assets/img/favicon.svg',
  './assets/img/icon.png',
  './assets/img/icon-192.png',
  './assets/img/icon-512.png',
  './assets/img/linkback.gif',
  './assets/vendor/exifr.umd.js'
];

// Cloudflare Turnstile script - cross-origin and CORS-less, so it can't go in the
// addAll() SHELL (that would fail the whole install). Precache it best-effort with
// a no-cors fetch + cache.put (which accepts opaque responses); any failure is
// swallowed so install still succeeds. The challenge itself still needs the
// network at run time - this just makes the script itself available.
const TURNSTILE_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
function precacheTurnstile(cache) {
  return fetch(new Request(TURNSTILE_URL, { mode: 'no-cors' }))
    .then((res) => cache.put(TURNSTILE_URL, res))
    .catch(() => {});
}

self.addEventListener('install', (e) => {
  // Dev: don't precache anything, just take over immediately.
  if (DEV) { self.skipWaiting(); return; }
  // Cache each shell entry independently (allSettled) instead of cache.addAll's
  // all-or-nothing: a single transient miss (a file mid-regeneration, a OneDrive
  // sync lock, a stale dev server) used to reject the WHOLE install, leaving the
  // SW dead and nothing cached. Now the install always completes; any entry that
  // failed is logged and picked up later by the stale-while-revalidate fetch
  // handler. The fetch fast-path (cached || network) tolerates a missing entry.
  e.waitUntil(
    caches.open(VERSION)
      .then((c) =>
        Promise.allSettled(SHELL.map((u) => c.add(u).catch((err) => {
          console.warn('SW precache skipped:', u, err && err.message);
          throw err;
        })))
          .then(() => precacheTurnstile(c))
      )
      .then(() => self.skipWaiting())
  );
});

// Caches to keep on activate. The versioned app shell (VERSION) is dropped and
// rebuilt each release, but 'analyser-offline' - the user's explicitly downloaded
// offline tiers (Essentials/Everything/Complete) - must SURVIVE a version bump,
// or every deploy (and, in dev, every SW re-activation) would silently wipe the
// downloads the user chose to keep. Its files are refreshed in place by the
// version-aware re-download in offline-tiers.js, not by this cleanup.
// 'analyser-mdx-v2' - the immutable Standard/Lite AI separation models (see
// mdx-worker.js) - also survives, so a service-worker update doesn't force a
// multi-MB model re-download. The old 'analyser-mdx' bucket is intentionally
// omitted so activate deletes any removed Heavy models still stored there.
// 'analyser-dfn-v2' holds the immutable denoise model. 'analyser-ai-runtime'
// keeps the pinned ONNX runtime across releases even when Complete is not installed.
const AI_RUNTIME_CACHE = 'analyser-ai-runtime';
const KEEP_CACHES = [
  VERSION, 'analyser-offline', 'analyser-mdx-v2', 'analyser-dfn-v2', AI_RUNTIME_CACHE,
];

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => !KEEP_CACHES.includes(k)).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

// What the runtime fetch handler may store in the VERSION cache: the site's own
// files (status 200 only - a 404 or a redirect pinned for a whole release is a
// bug), plus the pinned, versioned CDN assets the app loads lazily (ffmpeg core,
// OCCT, ONNX runtime from jsDelivr; Tesseract language data). Everything else -
// OpenStreetMap tiles above all, whose opaque responses are each padded to
// several MB of quota and include 429/404s - goes to the network uncached.
const CACHE_HOSTS = ['cdn.jsdelivr.net', 'tessdata.projectnaptha.com'];
function cacheable(url, res) {
  if (url.origin === self.location.origin) return res.status === 200 && res.type === 'basic' && !res.redirected;
  if (!CACHE_HOSTS.includes(url.hostname)) return false;
  return res.status === 200 || res.type === 'opaque';
}

self.addEventListener('fetch', (e) => {
  // Dev: never intercept - let every request go straight to the network so edits
  // appear on a single refresh. The activate handler above already deleted any
  // pre-existing cache, so there's nothing stale left to serve.
  if (DEV) return;

  const req = e.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.protocol === 'chrome-extension:' || url.protocol === 'about:') return;

  // Stats endpoints are always live, never cached. POST is already skipped above;
  // this also lets GET /api/stats hit the network (and fail cleanly when offline,
  // which the /stats page handles) instead of being served a stale cached copy.
  if (url.pathname.startsWith('/api/')) return;

  // /__anr/* exists only inside the Android app (mobile/), where the native side
  // serves ffmpeg output and files opened from other apps under it. Those are
  // the user's own bytes, often hundreds of MB, and never the same twice - so
  // they must never land in a cache. Nothing on the website lives there.
  if (url.pathname.startsWith('/__anr/')) return;

  // /__chrome/* is the Electron desktop window's OWN title bar (desktop/chrome/),
  // served by the main process beside the app. It is not part of the site and
  // must never be cached or answered from a cache under the app's origin.
  if (url.pathname.startsWith('/__chrome/')) return;

  // The connectivity probe (core/popups.js probeOnline) must always hit the
  // network - a cached answer would report Online with the cable out. It is a
  // HEAD everywhere (on the website at our own origin, in the Electron desktop
  // app a cross-origin no-cors one at the real site), so the method check above
  // already lets it past. This guard is belt-and-braces for the day it becomes
  // a GET: left to the cache-first path below it would miss every time (the URL
  // carries a timestamp) and then store an opaque junk entry per launch.
  if (url.searchParams.has('_anrping')) return;
  // The offline tiers' version refresh (core/offline-tiers.js) wants the file as it is
  // on the server now. Every cache here may hold the copy it is about to replace.
  if (req.headers.has('x-anr-refresh')) return;
  const isOrtRuntime = url.hostname === 'cdn.jsdelivr.net'
    && /\/npm\/onnxruntime-web@[^/]+\/dist\/ort[-.]/.test(url.pathname);

  // Cache-FIRST, not stale-while-revalidate: a cache hit is returned without any
  // background network fetch. The cache is version-epoched (VERSION bumps every
  // deploy; activate drops the old cache and install precaches the new SHELL), so a
  // cached entry is always the current build's - there is nothing to revalidate.
  // The old always-on revalidation fired a network request for EVERY asset on every
  // load (~200 files); through the service worker that overhead is what made a warm
  // load crawl on Chromium/Edge while staying instant on Firefox. Only a cache MISS
  // touches the network, and the fresh response is cached under the current version.
  //
  // IMPORTANT: check the CURRENT version cache explicitly first, not caches.match(),
  // which searches every named cache in creation order. The persistent
  // 'analyser-offline' tier (survives version bumps) stores application URLs from an
  // older build; a bare caches.match() could return that older app.js/module before
  // the newly-precached VERSION copy, pinning opted-in offline users on a stale build
  // whose own refresh logic then can't detect that it is stale. Only fall back to the
  // other surviving caches (offline tiers, mdx model) on a VERSION miss - those hold
  // large vendor/model files the version cache doesn't carry.
  // A cached OPAQUE (no-cors) response is unusable for a CORS-mode request - the
  // browser turns it into a network error - so such a hit is skipped and the
  // request goes to the network instead of failing from the cache.
  const usable = (r) => r && !(r.type === 'opaque' && req.mode === 'cors') ? r : null;
  e.respondWith(
    caches.open(VERSION).then((current) => current.match(req)).then((cached) => {
      if (usable(cached)) return cached;
      return caches.match(req).then((fallback) => {
        if (usable(fallback)) return fallback;
        return fetch(req).then((res) => {
          // AI models have their own persistent, validated caches. Keeping the
          // same large response here too doubles storage and can strand removed
          // models until the next application release.
          const isModelRequest = url.hostname === 'huggingface.co'
            || url.hostname.endsWith('.huggingface.co');
          if (res && (res.status === 200 || res.type === 'opaque') && isOrtRuntime) {
            const copy = res.clone();
            caches.open(AI_RUNTIME_CACHE).then((c) => c.put(req, copy)).catch(() => {});
          } else if (!isModelRequest && res && cacheable(url, res)) {
            const copy = res.clone();
            caches.open(VERSION).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        });
      });
    })
  );
});
