# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

# Analyser — project guide

Analyser is a **zero-backend, browser-only forensic workbench**: drop a file and
it classifies and analyses it entirely on-device (File API + lazy-loaded WASM),
uploading nothing. It's vanilla HTML/CSS/ES-module JS — **no framework, no build
step, no `node_modules`, no tests**. Deployed as static assets to Cloudflare
(`analyser.valjdakosta.com`) and installable as an offline PWA. The older
`lab.valjdakosta.com` is attached to the same Worker but 301-redirects every
non-`/api/*` request to the canonical host (see `worker/index.js`);
**`analyser.valjdakosta.com` is the canonical host** - every absolute URL in the
repo (canonical tags, og/twitter images, JSON-LD, sitemaps, `robots.txt`,
`llms.txt`, share/export links, the generators' `SITE` constants) must use it.

## Hard rule: never write patch notes, commit, or push unprompted

**Never, ever** write or edit patch notes (`patch.html` entries, `PATCH_DIGEST`),
commit, run `save.bat`, or `git push` unless the user has **explicitly asked you
to in that message**. Do not even *propose* or *offer* to do any of these - no
"want me to commit this?", no "should I add a patch note?", no staging it up "so
it's ready". Make the code change the user asked for and stop. The user runs
`save.bat` themselves; patch notes are written only on direct request. This
overrides any default tendency to wrap up a task by committing or changelogging.

## Committing

When the user *does* ask for a commit, **`save.bat` is the only way to commit -
never run `git commit` or `git push` directly** (it does the version bump, build
and generators a plain commit would skip; see Commands). From a terminal,
`save.bat quick "message"` commits and pushes with no menu or prompts;
`save.bat quick-commit "message"` commits without pushing. Run it from PowerShell: `.\save.bat quick "message"`. Not from Git Bash, which cannot start a .bat from a path with spaces and puts its Unix `find` ahead of the Windows one the script uses. Both exit non-zero on any failure, and a
rejected push just fails - never pull, merge or force-push around it without
asking. Never add `Co-Authored-By`, "Generated with Claude Code", or any other
Claude/AI attribution to commit messages or PR descriptions.

## Commands

> **The app JS is TypeScript now. Edit `src/`, never `web/assets/js/`.**
> `web/assets/js/**/*.js` is **generated build output** - `tsc` overwrites it on
> every build, so an edit there is silently lost on the next compile. The 176
> sources live in `src/` (same tree shape: `core/`, `renderers/`, `parsers/`,
> `lib/`, `games/`), and the module inventory moved to `src/CLAUDE.md`.

There is still no lint or test pipeline, and there is nothing to run to verify a
change except loading it in the browser - and **the user does that themselves**.
Don't spin up dev servers, headless browsers, or automated checks to "confirm it
works". Make the change and hand it back.

The one thing that *is* required now: **`src/` edits do nothing until `tsc`
recompiles.** `server.bat` starts two watcher windows for this. To build once by
hand: `npm run build` (`npx tsc -p tsconfig.json && npx tsc -p tsconfig.worker.json`);
`npm run check` is the same pair with `--noEmit` when you only want the errors.
(Two configs because `lib.dom` and `lib.webworker` can't share one program - the
three module workers compile under `tsconfig.worker.json`.)

**The tree compiles clean** - both configs, zero errors. Keep it that way: a new
error is a real one, not migration backlog, so fix it rather than adding it to a
pile. `save.bat` prints the count prominently when it isn't zero.

**`strict` is ON**, `strictNullChecks` and `noImplicitAny` included. Getting
there meant clearing ~11,400 sites, and the discipline that made it safe in a
codebase with **no tests** is the thing to preserve: **the emitted JS must not
change**. Type syntax erases, so the correct fix for a strict error is an
annotation, an `as` cast, a `!` assertion or a new `interface` - not a runtime
guard, which is a behaviour change wearing a type fix's clothes. Verify by
compiling the previous commit's `src/` into a scratch out-dir and diffing it
against a build of the working tree; a clean pass is byte-identical.

Two traps cost real time in that pass and will bite again:

- A `type` / `interface` / `import type` placed **between a doc comment and the
  declaration it documents deletes that comment from the emitted JS** - the
  comment attaches to a node that erases. Put new type declarations *above* the
  comment, and watch for vanished comments in the emit diff.
- TypeScript's own `inferFromUsage` codefix writes plausible-looking junk
  (`string|any[]`, `Document` where the value is an `Element`, `Set<unknown>`,
  bare `|null` on a parameter that can never be null). Several were actively
  wrong - one rejected the `Float32Array` its only caller passes. Check every
  annotation it writes against the real call sites.

One member of the `strict` family is off: `useUnknownInCatchVariables`. Nearly
every `catch` here is `catch (e) { errorCard('...' + (e && e.message)) }` around
a parser that may throw anything, already defensive about what it got; typing
those ~97 sites as `unknown` buys an `(e as any)` each and nothing else.

Two things are fatal at commit time. **Syntax errors (TS1xxx)** mean the parse
failed, so the emitted JS may be wrong or truncated - `save.bat` prints those
lines and aborts. And `tools/check-build.mjs` fails when output is missing or
stale relative to `src/`. Type errors are reported loudly but don't block.

- **Run locally**: `server.bat` launches
  `tools/serve.py` on port **3000** and opens a browser. Use this, not
  `python -m http.server`: `serve.py` mirrors production Cloudflare routing
  (clean URLs — `/about` serves `about.html`, `/about.html` 308-redirects to
  `/about` — plus the SPA fallback). A plain static server 404s `/about` and
  `/patch`, which is the usual "the about page is broken locally" cause.
  Binds `0.0.0.0`, so the printed Network URL works for phone testing on the
  same Wi-Fi.
- **Commit + version bump + push**: `save.bat` (menu) or `save.bat save`. This
  is the **only** correct way to commit — it bumps `COMMIT_COUNT` in `app.js`
  and the `VERSION` cache epoch in `sw.js`, computes the version label, then
  `git add . && git commit && git push origin main`. `save.bat commit` commits
  without pushing; `save.bat --force` force-pushes. `save.bat release` (menu
  option 1) is a save that, after its push, starts the Release apps workflow
  through `gh`, so the apps get a new GitHub release. `save.bat quick "msg"` /
  `save.bat quick-commit "msg"` are the non-interactive save / commit (see
  Committing). Don't hand-edit `COMMIT_COUNT` or commit around this script.
  It also runs every generator first, in this order: `prerender-samples`,
  `prerender-formats`, `prerender-format-pages`, `stamp-counts`, `stamp-footer`,
  `stamp-head`, `prerender-testpage`, `build-docs-html`. Anything those scripts
  emit is **regenerated on every commit** — edit their inputs, never their
  output. You can run any of them standalone (`node tools/<name>.mjs`) to
  preview locally. `check-shell` runs last and is the odd one out: a check, not
  a generator — it writes nothing and just reports offline-manifest gaps
  (a module missing from `sw.js` `SHELL`, or a precached module importing one
  that isn't). Non-fatal, but a report there means something is broken offline.
  It also lists precached modules that sit outside the Essentials tier in
  `offline-tiers.js` — that one is informational, not a fault.
- **Deploy**: pushing to `main` ships via Cloudflare (config in
  `wrangler.jsonc`). No manual deploy step. The static site and the stats Worker
  are **one** Cloudflare service, not two: `wrangler.jsonc` sets both
  `assets.directory = "web"` and `main = "worker/index.js"`, plus the D1 binding
  (`analyser-stats`), the `/api/analysed` rate-limit binding and the `IP_SALT`
  secret. Its comment header holds the one-time D1 setup steps.
  **`server.bat` runs no Worker** — `serve.py` mocks `/api/*`, so `/stats` renders
  against fake numbers locally. Only `wrangler dev` exercises the real Worker + D1.
- **Several files are far too big to read whole.** `src/core/formats.ts` (~120 KB),
  `src/core/app.ts` (~100 KB), `src/core/util.ts` (~75 KB), `src/core/patch-tldr.ts`
  and `src/core/offline-tiers.ts` (~48 KB each), and `tools/format-page-content.mjs`
  (~300 KB) — plus the generated `web/formats.html` / `patch*.html`. Grep for the
  symbol and read the surrounding range; a whole-file read burns context for no
  gain.

## The analysis pipeline

`handleFile()` in `assets/js/core/app.js` is the spine, and nearly every task
touches some part of this path:

1. **`classifyFile()`** (`core/classify.js`) maps name / extension / MIME to a
   *kind*. It does **no byte sniffing** — a `.pdf` with no extension is
   `unknown` here.
2. **`resolveKind()`** (app.js) then applies the byte-level reroutes: the SPICE
   `.raw` disambiguation, `VARIANT_REROUTE` for extensions that name two
   unrelated formats (`.ts`, `.nc`, `.md`, `.obj`, … — resolved by
   `detectVariant()` in `formats.js`), and `resolveByContent()`
   (`core/file-sniff.js`) for `unknown`/`extensionless`, which is what turns an
   extension-less PDF/ZIP/image into its real kind. **Anything that routes
   without `resolveKind()` falls to the hex-dump renderer** — that's the bug to
   look for when a file analyses as "unknown" somewhere but not on the main page.
3. The kind indexes **`ROUTES`** in app.js. Every entry is
   `lazy('../renderers/x.js', 'renderX')`, so renderers are dynamic imports and
   stay out of the initial module graph; photo/audio/video are lazy in `boot()`
   too, since they pull the heaviest dependency chains. The row shape and the
   renderer contract are defined at the `ROUTES` table itself (`core/app.js`,
   ~line 218): a row is `{ render }`, and only photo/audio/video need the full
   `{ render, results, nav, analysed }` (they target their own areas of the
   result stack `#anrStack`, which `handleFile` reorders so the analysed kind
   leads) — everything else defaults into `#unknownResults`.
   The renderer's own export is `renderX(file, resultsEl)`, async, drawing into
   the element it is handed.
4. **`renderFileExtras()`** wraps the shared cards *around* whatever the renderer
   builds: the dotenv secrets warning, the signature-vs-extension and
   trailing-data forensic cards (`core/forensics.js`), and the browse-as-archive
   tree for files that are physically a zip/rar/7z (APK, JAR, DOCX, …). `/compare`
   calls the same function so it renders to the same depth as a single-file
   analysis.

Module-by-module detail lives in `src/CLAUDE.md`, which loads automatically when
you work in that tree.

**The cross-module channel is `window._anr*`** (typed in `types/globals.d.ts`).
Renderers are dynamic imports with no shared module scope, so app.js publishes
the pipeline entry points on `window` and renderers call back through them:
`_anrHandleFile(file, {nested})` re-enters `handleFile` (`nested: true` keeps the
Back-bar stack, `restore: true` skips the stats ping and the history), `_anrPushNav(label, restore)` /
`_anrResetNav` drive the drill-down breadcrumb, `_anrClassify` /
`_anrResolveContent` expose the routing decisions, and `_anrMediaStoppers`
collects stop-callbacks for players that sound through raw Web Audio (an
`<audio>` element detached by `innerHTML = ''` keeps playing, so anything not
driven by a media element must register a stopper or it plays over the next
file). Grep the channel before inventing a new global.

## Invariants

- **`core/sanitize.js` is the only XSS defence.** The site ships no CSP, so any
  renderer that inlines markup from an untrusted file (`email.js`, `textdoc.js`'s
  MHTML, `epub.js` chapters, `svg.js`) **must** go through it. Never hand-roll a
  second copy: there used to be four, they drifted, and three carried a
  `javascript:`-scheme bypass.
- **`core/limits.js` is the single source of truth for every size/memory cap** —
  device tiering, "too large" walls, mobile OOM guards, decompression-bomb
  ceilings, first-N-byte read budgets. Don't hardcode a new threshold in a
  renderer; add it there.
- **Every new module under `src/` must be added to `SHELL` in `web/sw.js`.**
  That list enumerates the precached shell by path — a module missing from it
  silently breaks offline use, and `check-shell` only reports the gap at commit
  time (non-fatally) — run `node tools/check-shell.mjs` yourself after adding a
  module; alongside `npm run check` it is the only runnable verification this
  repo has. List it by its **emitted** path (`assets/js/<...>.js`), not
  its `.ts` source path: `sw.js`, `offline-tiers.js` and `check-shell.mjs` all
  operate on the compiled output. Add it to the inventory in `src/CLAUDE.md` in
  the same pass — that file is the map the next session reads first, and it
  drifts silently otherwise.
- **The missing CSP in `web/_headers` is a decision, not an oversight.** The app
  lazy-loads WASM, spawns blob/module workers and uses `data:` URIs, so a
  wrong policy silently breaks individual viewers with no build-time signal.
  Don't add one as a drive-by hardening fix; it needs per-renderer testing first.
  (`sanitize.js` is what stands in for it — see above.)
- **`app.js` and `analyser.css` must never get immutable HTTP caching.** Their
  filenames are unversioned and busting relies entirely on the service-worker
  cache epoch (`VERSION` in `sw.js`). Only `/assets/fonts/*` — content-stable —
  carries `max-age=31536000, immutable` in `_headers`. Widening that glob makes
  deploys serve stale code with no local symptom.

## Site-content writing convention

All **user-facing text** (HTML pages, patch notes, format `desc` strings) is
intentionally **em-dash-free** and uses British spelling (colour, analyse,
visualise). Use a spaced hyphen " - " as the separator, never `—`. (This doc and
other internal `.md`/code comments aren't bound by it.)

## Site aesthetics - high priority

Visual polish is a **high priority**: treat every new UI element as a design
task, not an afterthought. Before styling anything new, find the closest
existing component in `analyser.css` and match its visual language. Concretely:

- **No rounded corners, ever.** The site is deliberately sharp-cornered
  (`.anr-btn` sets `border-radius: 0`). No pills, no rounded chips, no
  `border-radius` on new elements.
- Reuse existing idioms instead of inventing: `.anr-btn` for buttons,
  `var(--bd-hairline)` for borders, theme variables (`var(--bg)`, `var(--fg)`,
  `var(--muted)`, `var(--font-mono)`, `var(--t-small)`) over hardcoded values
  wherever the element sits on a themed surface. (Overlays on media canvases
  are the exception: they use the fixed dark-translucent treatment - see the
  G-code pause tag - so they stay legible on any canvas in either theme.)
- Check the element in **both light and dark themes** and at narrow widths
  before calling it done.
- **The reference sheet is `/test`** (test.html): a deployed-but-unlisted
  (noindex, unlinked) style-guide page showing every token, font, animation,
  button, control, chip, card, message, popup, loader and viewer overlay the
  site uses, with an in-page theme toggle. Its token/animation sections are
  generated from analyser.css by `tools/prerender-testpage.mjs` (run by
  save.bat, markers `TOKENS:START/END` - never hand-edit between them); the
  component demos are hand-authored static markup using the real classes.
  **When you add or change a shared UI element, add/update its demo there.**
  test.html is also in stamp-head's PAGES (theme bootstrap) but deliberately
  NOT in stamp-footer's (it keeps a demo footer of its own).

## Adding a new file type

See the `add-file-format` skill for the full workflow (formats.js catalog,
proprietary.js parsers, EXT_VARIANTS, new renderer categories, optional polish).

## Generated SEO pages (`/formats`, `/formats/<ext>`, `/samples`)

See the `format-seo-pages` skill for how the generated `/formats` hub,
per-extension `/formats/<ext>` pages, and `/samples` gallery work, plus the
upkeep checklist for when you add/change a format.

## The docs site (`/docs`) - source is `docs/*.md`, never the HTML

`web/docs.html` and the whole `web/docs/` directory are **wiped and rebuilt on
every commit** - never hand-edit them; edit the Markdown in `docs/` instead, and
update the relevant `docs/` page in the same pass as any behaviour change.

See the `docs-site` skill for the generator (`tools/build-docs-html.mjs`), the
`NAV` array, output paths and `sitemap-docs.xml`.

## Single-sourced footer and head

See the `shared-partials` skill for how the footer's offline-use block and the
`<head>` stylesheet/theme-bootstrap tail are single-sourced across every main page.

## Version numbering

See the `version-numbering` skill for how `COMMIT_COUNT` / `RELEASE_COMMITS` /
`analyserVersion()` compute the version shown in the UI.

## SPA navigation

Pages use `assets/js/core/navigate.js` for View Transitions API-based SPA navigation. When the page swaps:
- `boot()` in `app.js` re-runs (triggered by `anr:navigate` event).
- One-time setup (window listeners, letter hover effect) is guarded by `boot._once`.
- Per-navigation setup (scroll-spy, anchors, dark mode, search) runs every time.

If you add new window-level event listeners, put them inside the `if (!boot._once)` guard to prevent duplicates.

## The /compare page

See the `compare-page` skill for how `compare.html` and `renderers/compare.js`
stage two files through the real renderers and merge them into `Field | A | B`
tables. It is a full main page: `sw.js` `SHELL`, `sitemap.xml`, and both
stamp-head and stamp-footer `PAGES`.

## Desktop app (`desktop/`)

An Electron shell that wraps **the same `web/` tree** Cloudflare serves. There
is no fork of the app code and the site's deploy is untouched by it. Full
detail in `desktop/README.md`; the public page is `docs/desktop.md`.

The five things worth knowing before you touch anything:

- **It has its OWN `package.json`.** Electron and electron-builder are large;
  the root `package.json` keeps its single `typescript` devDependency and
  `save.bat`'s generator chain never sees them. `desktop/node_modules/` and
  `desktop/dist/` are gitignored, everything else in `desktop/` is tracked.
  Run it with **`desktop.bat`** in the repo root - the counterpart to
  `server.bat`: it installs `desktop/`'s dependencies on first run, builds
  `src/`, leaves two `tsc --watch` processes running *inside its own console*
  (`start /b`, so no extra windows - and it stops them again when the app quits,
  unless `server.bat` already had a pair up), then opens the window. A file path
  passed to it, including one dragged onto the `.bat`, is opened in the app.
  The edit loop is **save, then Ctrl+R in the app**; HTML and CSS need only the
  Ctrl+R, since the `analyser://` handler reads `web/` straight off disk.
  (`cd desktop && npm start` still works and skips the install, the build and
  the watchers.) Build the installer with `npm run dist` from `desktop/`.
- **`desktop/router.mjs` is a port of `serve.py`'s `_route()`.** `serve.py`
  stays the spec - change one and change the other. Two deliberate differences:
  `/x.html` is served directly rather than redirected, and `/api/*` is proxied
  to the live site from the main process (the app fetches `/api/*` on its own
  origin and the Worker sets no CORS headers, so a renderer fetch would fail).
- **Every desktop-only branch in `src/` sits behind `window.anrDesktop`**, which
  a browser never defines - that is what keeps the website's behaviour
  unchanged. Today that is `popups.ts` (online probe + the Turnstile skip + hiding the green Get App chip - on Android it becomes an Update chip while `anrDesktop.onUpdate` reports a newer version),
  `offline-tiers.ts` (the footer install button - a link to the latest GitHub release on the website - becomes "Check for updates", via `anrDesktop.checkUpdates()`, and the footer's "Everything runs in your browser." reads "Everything runs offline."), `limits.ts` (real RAM for
  the device tier), `export-data.ts` (native save dialog), the native-FFmpeg
  shim in `video.ts` and the open-by-path glue in `app.ts` + `folder.ts`. Keep
  new ones equally narrow, and prefer a guarded branch in an existing module to
  a new one. There is no exception any more: **the title bar is not part of the
  app at all**. It is the window's own web contents (`desktop/chrome/`), and the
  site runs in a child `WebContentsView` positioned below it, so the app gets an
  ordinary full viewport and `position: fixed`, `100vh` and `window.innerHeight`
  are all correct by construction. See "the window chrome" in `desktop/README.md`
  before adding any CSS that offsets something by the bar's height - that offset
  is the symptom of the old design and should not come back.
- **The desktop runs a real FFmpeg binary, not the WASM one.**
  `desktop/ffmpeg-native.mjs` finds a binary, PROBES which hardware encoders
  actually work (by encoding a throwaway frame - `ffmpeg -encoders` lists
  families the machine cannot run), and rewrites `-c:v libx264` into
  `h264_nvenc` / `h264_qsv` / `h264_amf` / `h264_vaapi` / `h264_videotoolbox`
  with the matching preset and quality flag, and moves decoding to the GPU where
  the probe found that works too. Measured 52x on an NVENC machine: 0.58 s against
  30.5 s for the same transcode. `loadNativeFFmpeg()` in `video.ts` returns an
  object with the **same shape as an ffmpeg.wasm instance**, which is why the
  ~40 call sites are untouched - keep that shape if you change either side. A
  hardware failure silently retries (hardware encoder alone, then the ORIGINAL
  software arguments), so a driver quirk can never lose a job; never remove that
  last fallback. No binary found means
  the WASM path runs exactly as on the website. The encoder families and the
  rewrite live in **`desktop/ffmpeg-accel.mjs`**, a pure module (no Node imports,
  like `router.mjs`) that the Android shell inlines too - keep it import-free
  with plain `export const|function` exports, or `mobile/tools/stage-web.mjs`
  refuses to build the bridge.
- **Every ffmpeg job passes a safety check before it spawns.** The page picks
  the arguments and the page is not trusted (an XSS in a renderer controls it),
  so `checkArgs()` / `checkInputText()` in `ffmpeg-accel.mjs` refuse absolute
  and drive paths, `..`, URLs and ffmpeg protocols, capture devices (`-f
  gdigrab`, `dshow`), library-loading filters (`frei0r`, `ladspa`), option
  files, and bad entries inside concat lists and playlists. They run in the
  MAIN process, never the page. A refused job resolves with code 1 - a clean
  failure - never -1, which `video.ts` reads as a dead instance.
  On top of that deny-list sits an ALLOW-LIST: only the options, `-f` formats,
  filters, codecs and file-name shapes the app actually emits are accepted, so
  anything unknown is refused. A new ffmpeg call therefore has to be added to
  the allow-list in `ffmpeg-accel.mjs` AND `AnrFfmpegChecks.java` (and to both
  test suites), or it is refused at run time on the desktop and the phone.
  `node desktop/tools/check-ffmpeg-args.mjs` runs every argument list in `src/`
  plus the attacks: when you add an ffmpeg call, add its shape there first.
  After the checks, `guardInputs()` puts `-format_whitelist <safe demuxers>
  -protocol_whitelist file` before every `-i` and forces `-safe 1`, so ffmpeg
  ITSELF refuses playlists, manifests, scripts and paths outside the folder,
  even in a file rewritten after the check. The whitelist comes from the probe
  (`ffmpeg -demuxers` minus `FOLLOWERS` and devices; an empty one refuses every
  job, so a probe change needs a `PROBE_VERSION` / Android cache-key bump). A
  new ffmpeg demuxer that follows references belongs in `FOLLOWERS` in both
  ports.
- **The dev/prod host difference is load-bearing.** `analyser://localhost/` in
  dev (so `sw.js` goes pass-through and the dev-only reset buttons show) and
  `analyser://app/` when packaged. Do not "tidy" them into one host.
- **Portable copies redirect `userData` beside the executable.** Windows ships
  ONE file, `Analyser-Windows-<version>.exe`, whose first page asks "Install"
  or "Portable copy" (`desktop/build/installer.nsh`: three pages in the site's
  look, no folder page, and never the word "install" on the portable path). The portable choice never
  reaches the NSIS template's install section - that section always runs the
  uninstaller of an installed copy, then writes registry keys and shortcuts.
  Instead it unpacks the app itself and writes `portable.txt` beside the
  `.exe`. `portableRoot()` in `main.mjs` detects that marker (or
  `PORTABLE_EXECUTABLE_DIR`, from the self-extracting target that 9.1 shipped)
  and points `userData` at `<exe dir>/Analyser-data`, so the offline cache,
  history, theme and window state travel with the stick instead of being left
  in the host's `%APPDATA%`. **That `setPath` must stay above
  `requestSingleInstanceLock()`** - Electron keys the lock on `userData`, and
  the ordering is also what lets a portable and an installed copy run at once.
- **Releases come from ONE manual workflow, with ONE file per system and no
  update files.** `.github/workflows/release.yml` (Actions > Release apps > Run
  workflow) builds the Windows installer, a universal macOS `.dmg`, the Linux
  AppImage and the signed APK, then creates the GitHub release `v<version>`
  with the four at once. The apps ask the GitHub API for the latest release and
  check each download against the SHA-256 digest GitHub gives for the asset.
  `desktop/updater.mjs` (no electron-updater) lets the NSIS install and the
  AppImage update themselves. A portable copy and macOS only announce one:
  macOS has no Apple certificate, so `mac.identity: null` plus
  `tools/after-pack.cjs` give it an ad-hoc signature. **Each file name ends in the
  version** (`Analyser-Windows-9.9.0.exe`, the tag without its `v`). The apps
  find their file by the part before the version, so keep that part exactly as
  it is, and keep `publish: null` so no `latest*.yml` returns.

## Mobile app (`mobile/`)

A Capacitor 8 shell for **Android** that wraps the same `web/` tree, the way the
desktop does - no fork of the app code, and the website deploy is untouched.
Full detail in `mobile/README.md`; the public page is `docs/mobile.md`; the plan,
its decisions and its open questions are `research/CAPACITOR-PLAN.md`. iOS is
planned but not started (it needs a Mac).

- **Its OWN `package.json`**, like `desktop/`. `mobile/node_modules/`,
  `mobile/www/` and `mobile/ffmpeg/{out,work}/` are gitignored; the `android/`
  project and its Java are tracked. **`mobile.bat`** builds `src/`, stages,
  syncs, runs Gradle and installs on a USB-connected phone. Gradle needs **JDK
  21** - mobile.bat looks in `%USERPROFILE%\.jdks` and Android Studio's `jbr`.
- **`webDir` is a STAGED copy, not `web/`.** `mobile/tools/stage-web.mjs` copies
  `web/` to `mobile/www/` with the desktop's exclusions, and writes the two
  assets the native side reads: `anr-bridge.js` (the bridge with
  `ffmpeg-accel.mjs` inlined) and `anr-files.txt` (the routing table). The APK
  carries a copy, so an edit shows only after `mobile.bat` runs again.
- **The bridge implements the desktop's `window.anrDesktop` contract**
  (`mobile/bridge/anr-bridge.js`, injected natively at document start - the
  preload equivalent). Every guard in `src/` therefore works on the phone
  unchanged, and each one is also right there. It adds `shell: 'capacitor'`: a
  branch that must not run on a phone tests `!window.anrDesktop.shell`.
  **`memoryGB` is 0 on purpose** - a phone's real RAM would read as the `high`
  tier and lift every mobile OOM wall in `limits.ts`.
- **Routing is `AnrRouter.java`, a third port of `serve.py`'s `_route()`.**
  Capacitor's server serves `index.html` for every extensionless path, and its
  `RouteProcessor` hook only ever receives `"/index.html"`, so it cannot route.
  `AnrWebViewClient` routes the page AND the service worker
  (`resolveServiceWorkerRequests: false` in `capacitor.config.json` stops
  Capacitor replacing the SW client). `serve.py` stays the spec. One
  packaging quirk sits on top: the Android Gradle plugin unpacks every `.gz`
  asset and drops the extension, so `stage-web.mjs` stores `x.gz` as
  `x.gz.anr` and `AnrRouter` maps the request back (`GZ_SUFFIX` in both).
- **`/__anr/*` is the shell's own namespace** - ffmpeg outputs and files opened
  from other apps - and `sw.js` skips it, so user bytes never land in a cache.
  Capacitor's `/_capacitor_file_/` and `/_capacitor_content_/` routes answer 404
  on purpose: they would hand an XSS a file reader.
- **Bytes never cross Capacitor's JSON bridge.** Page to native is a
  WebMessageListener (`window.anrBytes`, `AnrBytes.java`) taking ArrayBuffer
  chunks; native to page is a GET of `/__anr/ff/<session>/<name>`. `/api/*`
  goes through `AnrShell.api()` (one host, one path prefix), because
  `shouldInterceptRequest` never sees a POST body.
- **Native FFmpeg is a bundled executable run as a CHILD PROCESS**
  (`AnrFfmpeg.java`), shipped as `jniLibs/arm64-v8a/libanrffmpeg.so` - the
  native library folder is the only place an app may execute from. Build it
  with `mobile/ffmpeg/build-android.sh` (Linux, macOS or WSL) or the
  manual-only `Build Android FFmpeg` workflow. No binary means ffmpeg.wasm, as
  on the website. The rewrite runs in the bridge; the SAFETY CHECKS run in
  `AnrFfmpegChecks.java`, a Java port of `ffmpeg-accel.mjs`'s checks, tested by
  `AnrFfmpegChecksTest` (`gradlew testDebugUnitTest`) against the same vectors
  as `desktop/tools/check-ffmpeg-args.mjs`. Change one, change all three.
- **Updates: `AnrUpdate.java`, in a release build only.** It reads the GitHub
  API answer for the latest release (the tag, the `Analyser-android-<version>.apk` asset
  and its SHA-256 digest - there is no update file), and only when
  `BuildConfig.UPDATE_FEED` holds a URL: the release workflow passes
  `-PanrUpdateFeed`, `mobile.bat` does not. The workflow signs with the
  `ANDROID_KEYSTORE_*` secrets - never replace that key once a release is out,
  or every installed copy stops updating. `versionCode` is `COMMIT_COUNT`. A
  Play build must drop both the feed and `REQUEST_INSTALL_PACKAGES`.

## File structure

```
REPO ROOT           — deploy config, dev/app scripts, and the folders below.
                      The website itself lives entirely in web/.
save.bat            — commit + version bump + push (the only way to commit; bumps
                      COMMIT_COUNT in src/core/app.ts and the cache epoch in
                      web/sw.js, then runs the tsc build before every generator)
server.bat          — launch tools/serve.py on :3000 + two tsc --watch windows
desktop.bat         — run the Electron desktop app (installs desktop/'s deps on
                      first run, builds src/, starts two tsc --watch processes
                      in its own console via start /b - no extra windows - then
                      opens the window; edit loop is save + Ctrl+R). Drag a file
                      onto it to open that file.
src/                — THE APP SOURCE (TypeScript). Mirrors the old
                      web/assets/js/ tree exactly: core/ renderers/ parsers/
                      lib/ games/. tsc compiles it 1:1 into web/assets/js/.
                      Module inventory: src/CLAUDE.md (loads automatically).
types/              — ambient .d.ts (window._anr* channel, window.anrDesktop,
                      UMD vendor globals)
tsconfig.json       — main compile (DOM lib) -> web/assets/js/
tsconfig.worker.json— the 3 module workers (WebWorker lib; can't share a program
                      with DOM). Both must run to produce a complete build.
package.json        — dev-only; ONE devDependency (typescript). MUST keep
                      "type": "module" - without it Node treats the emitted
                      browser ESM as CommonJS and every generator that imports
                      core/formats.js dies with a syntax error.
node_modules/       — gitignored; exists only so tsc can run
wrangler.jsonc      — Cloudflare deploy config: static assets (assets.directory
                      = "web") AND the stats Worker (main = "worker/index.js")
                      in one service, with the D1 + rate-limit bindings
README.md           — public GitHub readme (visitor-facing overview; this
                      file is the real working guidance)
AGENTS.md           — condensed agent guidance for other tools. Overlaps this
                      file; keep the two consistent when changing conventions.
docs/               — project reference docs (Markdown). SOURCE for the public
                      /docs site - see "The docs site" above. Never edit the
                      generated web/docs*.html; edit these. Publication is
                      opt-in: only files listed in the NAV array of
                      tools/build-docs-html.mjs become /docs/<slug> pages, so a
                      new docs/*.md emits nothing until you add it there.
                      NAV covers the 16 top-level pages, the 9 under features/,
                      plus FEATURE-INVENTORY.md (/docs/feature-inventory) and
                      PROGRESS.md (/docs/progress). Two files are deliberately
                      NOT in NAV and stay unpublished: FEATURES.md (plain-
                      language inventory of everything the app does) and
                      FEATURE-IDEAS.md (backlog of unbuilt ideas with effort
                      estimates).
research/           — gitignored. Working notes, plans and reverse-engineering
                      scratch go HERE, not in a temp dir - they're worth keeping
                      across sessions but are not part of the shipped site.
                      .gitignore also excludes research2/, minimal/ (a standalone
                      build destined for its own repo), DOCS_PLAN.md,
                      *-RESEARCH.md, "README TEMP/" and graphify-out/ - if one of
                      those exists locally it is deliberate, not stray.
.claude/            — Claude Code skills (add-file-format, format-seo-pages,
                      shared-partials, version-numbering, docs-site,
                      compare-page) - these ARE checked in, deliberately.
                      .gitignore lists `.claude/` but that line is inert here:
                      the files were tracked before it was added, so git keeps
                      tracking them. settings.local.json is machine-specific and
                      is now untracked; don't re-add it.
.github/            — issue/PR templates, CONTRIBUTING, SECURITY, code of conduct,
                      and workflows/: release.yml (manual - builds Windows,
                      macOS, Linux and Android and publishes ONE GitHub release,
                      which the apps update from) and android-ffmpeg.yml (manual
                      - the Android FFmpeg binary, for a local build)
tools/              — Node generator scripts (dev-only, never served), plus
                      serve.py, the local dev server that mirrors Cloudflare
                      clean-URL routing (its document root is web/). They read
                      website files via a WEB = join(ROOT, 'web') constant, while
                      tools/ + worker/ + research/ paths stay under the root.
                      Eight are the save.bat chain (see Commands); the rest are
                      inputs or standalone: prerender-common.mjs (shared esc/
                      THEME_SCRIPT/badge helpers), format-page-content.mjs +
                      dyk-extra.json + sample-content.mjs (hand-curated per-
                      extension copy the prerenderers pull in - a full-analysis
                      ext missing from format-page-content.mjs gets a thin generic
                      page and is warned about at generation time),
                      backup-stats.mjs (read-only D1 stats snapshot to
                      research/stats-backup/*.csv - gitignored and absent until you
                      run it, so a missing one is normal; run from the save.bat
                      menu, not the commit path) and disperse-unsupported.mjs
                      (re-checks the stats "unsupported" dogpile against the live
                      catalog). Two subfolders: partials/ (footer-shared.html, the
                      single-sourced footer block - see the shared-partials skill)
                      and readme-assets/ (screenshots/GIFs for README.md only,
                      never served).
worker/             — Cloudflare Worker: anonymous analysed-count stats API
                      (index.js + schema.sql + disperse-unsupported.sql). The only
                      server-side code; the analyser itself stays browser-only.
desktop/            — Electron desktop shell (Windows, macOS, Linux). Its OWN
                      package.json and dependencies (no runtime dependency at
                      all); the root one keeps its single typescript devDep.
                      build/installer.nsh (the Windows installer's "install or
                      portable" page). It wraps the same web/ tree - no fork
                      of the app code. main.mjs (scheme handlers, window,
                      security), router.mjs (a 1:1 port of serve.py's _route),
                      preload.cjs (the site's bridge: window.anrDesktop),
                      menu.mjs (one menu tree, three consumers), updater.mjs
                      (updates from the GitHub release), ffmpeg-setup.mjs
                      (offers to download an ffmpeg build or choose one when
                      none is found; Help > FFmpeg), chrome/ (the window's
                      OWN contents: titlebar.html + titlebar.js + preload.cjs,
                      bridged as window.anrChrome and served from
                      analyser://.../__chrome/), electron-builder.yml (all three
                      systems, the update feed), build/icon.png,
                      tools/stamp-version.mjs, tools/after-pack.cjs (the macOS
                      ad-hoc signature). desktop/node_modules/ and desktop/dist/
                      are gitignored; everything else is tracked.
                      See the "Desktop app" section above, desktop/README.md and
                      docs/desktop.md. ffmpeg-accel.mjs (pure: encoder rules +
                      the ffmpeg safety checks, shared with mobile/) and
                      tools/check-ffmpeg-args.mjs (runs those checks against
                      every argument list in src/ and the attacks).
mobile/             — Android shell (Capacitor 8). Its OWN package.json. It wraps
                      the same web/ tree via a staged copy (www/, gitignored).
                      bridge/anr-bridge.js (window.anrDesktop for the phone),
                      tools/stage-web.mjs + stamp-version.mjs + make-icons.mjs
                      (launcher icons and splash from favicon.svg, via
                      assets/logo*.png - `npm run icons`), ffmpeg/ (the
                      FFmpeg cross-build script; out/ and work/ gitignored),
                      android/ (the tracked Gradle project: MainActivity,
                      AnrShell, AnrFfmpeg, AnrFfmpegChecks, AnrRouter,
                      AnrWebViewClient, AnrBytes, AnrUpdate, AnrJobService). See the "Mobile app" section
                      above, mobile/README.md and docs/mobile.md.
mobile.bat          — build src/, stage, sync, Gradle, and install the debug APK
                      on a USB-connected phone (`mobile.bat open` opens Android
                      Studio instead).

web/                — THE WEBSITE, served at "/" by Cloudflare (assets.directory).
                      Everything from here down lives inside web/:
  index.html          — main page (the drop/analyse app)
  about.html          — about/info page (format tables, #ext-/#fmt- anchors)
  patch.html          — public changelog (one .patch-entry per commit)
  patch_old.html      — archived older patch entries, served at /patch_old
                        (patch-tldr.js special-cases it: no #when marker, keeps
                        its own PATCH_DIGEST)
  privacy.html        — privacy page (single-sourced footer)
  stats.html          — public analytics page (reads the Worker's stats API)
  samples.html        — generated /samples gallery (driven by samples/ dir)
  compare.html        — /compare page: two dropzones, side-by-side analysis of two
                        files (see "The /compare page")
  atari.html          — Asteroids easter-egg game page (loads assets/js/games/)
  404.html            — not-found page (in stamp-head's PAGES, not stamp-footer's)
  test.html           — /test style-guide reference sheet (see Site aesthetics)
  formats.html        — generated /formats hub (see Generated SEO pages)
  formats/            — generated /formats/<ext> pages (wiped + rebuilt per commit)
  docs.html           — generated /docs hub, from docs/README.md (wiped + rebuilt)
  docs/               — generated /docs/<slug> pages, from docs/*.md (wiped + rebuilt)
  samples/            — example files that drive the /samples gallery
  sw.js               — service worker (precache SHELL + cache epoch VERSION)
  manifest.json       — PWA manifest (format count stamped by stamp-counts.mjs)
  robots.txt          — points crawlers at sitemap.xml + sitemap-formats.xml + sitemap-docs.xml
  sitemap.xml         — main sitemap (lastmod refreshed by stamp-counts.mjs)
  sitemap-formats.xml — per-format-page sitemap (written by prerender-format-pages.mjs)
  sitemap-docs.xml    — docs sub-page sitemap (written by build-docs-html.mjs)
  llms.txt            — machine-readable site summary for LLM crawlers
  _headers            — Cloudflare Workers static-asset response headers (security
                        headers site-wide + immutable caching for /assets/fonts;
                        consumed by the deploy, never served, not applied by serve.py)
  assets/             — css / fonts / img / vendor + all the app JS.
                        NB: assets/js/ is GENERATED from src/ by tsc - never
                        edit or add a module there; edit src/ instead.
                        analyser.css is the central stylesheet (docs.css layers
                        on it for /docs only); vendor/ is third-party code
                        (exifr, ffmpeg, imagemagick, ...). Module-by-module
                        inventory: src/CLAUDE.md (the source tree, not this one).
```
