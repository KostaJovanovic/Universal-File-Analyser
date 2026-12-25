/* Analyser - shared helpers for the lazy parsers-<domain> chunks and the
   built-in proprietary.js dispatch.

   Parser contract (same for every chunk's PARSERS map and the built-in map):
     ParseFn = (ctx: { head: Uint8Array, file: File, ext: string })
                 => Rows | null | Promise<Rows | null>
   where Rows is a plain { label: value } object rendered as a readout table.
   Return null (or a falsy value) to decline and fall through to generic handling.
   A parser should never need to throw - `safe()` turns a throw into a graceful
   decline so one bad parser can't reject the whole render.

   THE `_`-PREFIXED PAYLOAD KEYS carry out-of-band content: renderProprietary
   pulls them out and strips them before printing the rest, so a typo in one
   becomes a printed field instead of a payload. They are typed in
   core/types.d.ts, which is what stops that silently happening:

     _sections      [{ title, node, open? }] collapsible blocks. Most used by far.
     _previewNode   a DOM Node shown as the preview (canvas, image, whole card).
                    Built synchronously; a parser that needs async work appends
                    into a placeholder it already returned.
     _app           override the catalog display name when the bytes prove a
                    more specific one
     _readableText  extracted plain text, for the reader view and search
     _help          { label: explanation } per-field help, merged over LABEL_HELP
     _fileList      archive/container member listing
     _rsrc _index _dir format-specific payloads; see core/types.d.ts

   READ ONLY WHAT YOU NEED. `ctx.head` is the first 4096 bytes and is already in
   memory - free. If a structure's headers are in there, parse them and then read
   exactly the bytes they point at from `ctx.file`, rather than slurping megabytes
   to go looking. parseBlender in renderers/proprietary.ts is the worked example:
   block headers out of `head`, then one exact slice for the thumbnail's pixels.
   Any cap you need while doing that belongs in core/limits.ts, not inline here. */

import { el, readSlice } from '../core/util.js';
import { Reader, ascii, utf8 } from '../core/binutil.js';
import type { ParseCtx, ParseFn, Row } from '../core/types.js';

/** Cap on a decoded preview's longest edge, in px. */
export const MAX_EDGE = 1024;

// Build a <canvas> from an RGBA Uint8ClampedArray, scaling down so the longest
// edge is <= MAX_EDGE (nearest-neighbour, cheap). Returns the canvas node or null.
// Shared rather than per-chunk: several chunks decode raw pixels (Netpbm, TGA,
// QOI and DDS in parsers-image, Valve VTF in parsers-gaming) and every one of
// them wants the same checkerboard-backed, size-capped, captioned preview.
// `caption` replaces the default "Decoded preview" line under it.
export function canvasFromRGBA(rgba: Uint8ClampedArray, w: number, h: number, caption?: string) {
  if (!w || !h || w < 1 || h < 1) return null;
  if (rgba.length < w * h * 4) return null;
  let dw = w, dh = h;
  const longest = Math.max(w, h);
  if (longest > MAX_EDGE) {
    const s = MAX_EDGE / longest;
    dw = Math.max(1, Math.round(w * s));
    dh = Math.max(1, Math.round(h * s));
  }
  try {
    if (dw === w && dh === h) {
      const c = el('canvas');
      c.width = w; c.height = h;
      c.style.maxWidth = '100%'; c.style.height = 'auto'; c.style.imageRendering = 'auto';
      const ctx = c.getContext('2d')!;
      ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba.buffer as ArrayBuffer, rgba.byteOffset, w * h * 4), w, h), 0, 0);
      return wrapPreview(c, w, h, caption);
    }
    // Render full-res to an offscreen canvas, then draw scaled into the visible one.
    const off = document.createElement('canvas');
    off.width = w; off.height = h;
    off.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(rgba.buffer as ArrayBuffer, rgba.byteOffset, w * h * 4), w, h), 0, 0);
    const c = el('canvas');
    c.width = dw; c.height = dh;
    c.style.maxWidth = '100%'; c.style.height = 'auto';
    c.getContext('2d')!.drawImage(off, 0, 0, dw, dh);
    return wrapPreview(c, w, h, caption);
  } catch (_) {
    return null;
  }
}

// Wrap a canvas with a checkerboard background (so transparency reads) + caption.
function wrapPreview(canvas: HTMLCanvasElement, w: number, h: number, caption?: string) {
  const wrap = el('div', { class: 'anr-img-preview', style: 'margin-top:12px;' });
  const board = el('div', {
    style: 'display:inline-block;background-image:linear-gradient(45deg,#bbb 25%,transparent 25%),linear-gradient(-45deg,#bbb 25%,transparent 25%),linear-gradient(45deg,transparent 75%,#bbb 75%),linear-gradient(-45deg,transparent 75%,#bbb 75%);background-size:16px 16px;background-position:0 0,0 8px,8px -8px,-8px 0;border:1px solid var(--anr-border,#3a3a3a);max-width:100%;',
  }, canvas);
  wrap.appendChild(board);
  wrap.appendChild(el('div', { style: 'font-size:11px;opacity:.6;margin-top:4px;' },
    caption || 'Decoded preview · ' + w + ' × ' + h + (Math.max(w, h) > MAX_EDGE ? ' (scaled)' : '')));
  return wrap;
}

// A PARSERS row for a format that is only named and described, never read.
export function ident(format: string, note: string) {
  return (): Row => ({ 'Format': format, 'Note': note });
}

// A fixed-width text field (tar member names, RPM strings): UTF-8 up to the
// first NUL, trimmed.
export function tarStr(bytes: Uint8Array, off: number, len: number) {
  const max = Math.min(off + len, bytes.length);
  let end = off;
  while (end < max && bytes[end] !== 0) end++;
  return utf8(bytes.subarray(off, end)).trim();
}

const SQFS_COMP: Record<number, string> = { 1: 'gzip', 2: 'lzma', 3: 'lzo', 4: 'xz', 5: 'lz4', 6: 'zstd' };
// The SquashFS superblock ('hsqs' little-endian, 'sqsh' big-endian), or null.
export async function readSquashfs(file: File) {
  const b = await readSlice(file, 0, 96);
  const magic = ascii(b, 0, 4);
  if (magic !== 'hsqs' && magic !== 'sqsh') return null;
  const little = magic === 'hsqs';
  const r = new Reader(b, little).seek(4);
  const inodes = r.u32(), modTime = r.u32(), blockSize = r.u32(), fragments = r.u32();
  const compId = r.u16();
  r.skip(6); // block log, flags, id count
  const version = r.u16() + '.' + r.u16();
  r.skip(8); // root inode
  const bytesUsed = Number(r.u64());
  return { little, inodes, modTime, blockSize, fragments, version, bytesUsed, codec: SQFS_COMP[compId] as string | undefined, compId };
}

// Wrap a parser so a throw becomes null instead of rejecting renderProprietary.
// The dispatcher applies it to every parser it calls, built-in or from a chunk,
// so a PARSERS map never needs to. (undefined and null are treated identically
// by the renderer downstream.)
export function safe(fn: ParseFn): (c: ParseCtx) => Promise<Row | null | undefined> {
  return async (c) => { try { return await fn(c); } catch (_) { return null; } };
}
