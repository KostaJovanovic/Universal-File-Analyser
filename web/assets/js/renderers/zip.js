/* Analyser - shared ZIP reader
   Reader for ZIP-based formats. Primary path reads the archive's central
   directory (at the tail of the file) and fetches each entry with a ranged read
   of just its local header + data, so it is order-independent and never loads the
   whole file - a large media-heavy archive whose XML parts sit after tens of MB
   of embedded media (e.g. a PowerPoint with the slides written after the video)
   still resolves. Falls back to a sequential local-header walk for truncated or
   headerless archives with no usable central directory. Inflates on demand with
   DecompressionStream (fflate fallback). Widely shared: imported by many
   renderers (xlsx, epub, pptx, docx, odf, iwork, comic, textdoc, paint, f3d,
   lottie, proprietary, ...) and several parsers-*.js chunks. */
import { loadScript } from '../core/util.js';
import { DECOMP_ENTRY_MAX, ZIP_CD_READ_MAX } from '../core/limits.js';
// fflate (vendored ES module) is the pure-JS raw-DEFLATE fallback for the
// method-8 path below, used when DecompressionStream is missing (Safari < 16.4,
// Firefox < 113) or throws on 'deflate-raw' (Chromium 80-102 / old Android
// WebView). Lazy-loaded on first use so it never costs anything on modern
// browsers that take the native path.
const FFLATE_URL = new URL('../../vendor/fflate.js', import.meta.url).href;
let fflateLib = null;
async function loadFflate() {
    if (fflateLib)
        return fflateLib;
    fflateLib = await import(FFLATE_URL);
    return fflateLib;
}
// Output ceiling for one inflated entry. DECOMP_ENTRY_MAX stops a small
// deflate/zstd bomb, but an entry that barely compresses (an embedded video in
// a .pptx) is already paid for in compressed bytes, so a few times its
// compressed size is allowed too - that is bounded by the file, not the ratio.
function entryOutMax(compSize) {
    return Math.max(DECOMP_ENTRY_MAX, (compSize || 0) * 4);
}
function joinChunks(chunks, total) {
    if (chunks.length === 1)
        return chunks[0];
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
        out.set(c, off);
        off += c.length;
    }
    return out;
}
// Inflate raw DEFLATE (ZIP method 8). Prefers the native DecompressionStream,
// falling back to fflate. Returns bytes, or null if every path fails or the
// output passes `maxOut` (the reader is cancelled there, so a bomb never
// finishes inflating).
async function inflateRaw(raw, maxOut) {
    if (typeof DecompressionStream !== 'undefined') {
        let reader = null;
        try {
            reader = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
            const chunks = [];
            let total = 0;
            while (true) {
                const { done, value } = await reader.read();
                if (done)
                    break;
                total += value.length;
                if (total > maxOut) {
                    try {
                        reader.cancel();
                    }
                    catch (_) { }
                    return null;
                }
                chunks.push(value);
            }
            return joinChunks(chunks, total);
        }
        catch (_) {
            // 'deflate-raw' unsupported on this build - fall through to fflate.
        }
    }
    try {
        const { Inflate } = await loadFflate();
        const chunks = [];
        let total = 0, over = false;
        const inf = new Inflate((chunk) => {
            total += chunk.length;
            if (total > maxOut) {
                over = true;
                throw new Error('entry too large');
            }
            chunks.push(chunk);
        });
        // Feed in slices so the size check runs between them, not after the lot.
        const STEP = 64 * 1024;
        for (let o = 0; o < raw.length && !over; o += STEP)
            inf.push(raw.subarray(o, o + STEP), o + STEP >= raw.length);
        if (!raw.length)
            inf.push(raw, true);
        return over ? null : joinChunks(chunks, total);
    }
    catch (_) {
        return null;
    }
}
// Zstandard (ZIP method 93) - Autodesk Fusion 360 .f3d packs every member this
// way. Decompressed lazily via the vendored fzstd UMD library, loaded on first
// use, through its streaming Decompress so the output can be stopped at
// `maxOut`. Returns the bytes, or null on any failure so callers degrade
// gracefully.
async function zstdInflate(raw, maxOut) {
    try {
        if (!(window.fzstd && window.fzstd.Decompress))
            await loadScript('assets/vendor/fzstd.js');
        if (!(window.fzstd && window.fzstd.Decompress))
            return null;
        const chunks = [];
        let total = 0;
        const dec = new window.fzstd.Decompress((chunk) => {
            total += chunk.length;
            if (total > maxOut)
                throw new Error('entry too large');
            chunks.push(chunk);
        });
        const STEP = 64 * 1024;
        for (let o = 0; o < raw.length; o += STEP)
            dec.push(raw.subarray(o, o + STEP), o + STEP >= raw.length);
        if (!raw.length)
            dec.push(raw, true);
        return joinChunks(chunks, total);
    }
    catch (_) {
        return null;
    }
}
// Decode one entry's compressed bytes by ZIP method (0 stored, 8 deflate, 93
// zstd), stopping at `maxOut`. Null for any other method, corrupt data, or an
// entry that would pass the ceiling. Shared with archive.ts, which reads the
// raw bytes out of its own buffer.
export async function inflateZipData(raw, method, maxOut) {
    if (method === 0)
        return raw.length > maxOut ? null : raw;
    if (method === 8)
        return inflateRaw(raw, maxOut);
    if (method === 93)
        return zstdInflate(raw, maxOut);
    return null;
}
// Code page 437, bytes 0x80-0xFF - the encoding APPNOTE assigns to a ZIP name
// whose general-purpose bit 11 (UTF-8) is clear.
const CP437_HIGH = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';
const utf8Strict = new TextDecoder('utf-8', { fatal: true });
const utf8Loose = new TextDecoder();
// Decode an entry name. Bit 11 set means UTF-8. With it clear the spec says
// CP437, but plenty of tools (macOS Archive Utility, many Linux zips) write
// UTF-8 without setting the flag, so a name that is valid UTF-8 is read as
// such and only the rest falls back to CP437. The reader below looks entries
// up by this name, so it has to match the Unicode path a manifest gives (an
// EPUB chapter named poglavlje-č.xhtml). Shared with archive.ts.
export function decodeZipName(raw, flags) {
    if (flags & 0x0800)
        return utf8Loose.decode(raw);
    let ascii = true;
    for (let i = 0; i < raw.length; i++)
        if (raw[i] > 0x7F) {
            ascii = false;
            break;
        }
    if (ascii)
        return String.fromCharCode.apply(null, Array.from(raw));
    try {
        return utf8Strict.decode(raw);
    }
    catch (_) { /* not UTF-8 */ }
    let s = '';
    for (let i = 0; i < raw.length; i++)
        s += raw[i] < 0x80 ? String.fromCharCode(raw[i]) : CP437_HIGH[raw[i] - 0x80];
    return s;
}
// Sequential local-header walk (fallback path). Returns { entries, buf } where
// each entry is { name, method, compSize, uncompSize, dataStart } indexing into
// buf. Reads up to maxBytes. Used only when the central directory is absent or
// unusable (truncated / headerless archives).
export async function readZipEntries(file, maxBytes = 32 * 1024 * 1024) {
    const maxRead = Math.min(file.size, maxBytes);
    const buf = new Uint8Array(await file.slice(0, maxRead).arrayBuffer());
    const view = new DataView(buf.buffer);
    const entries = [];
    let pos = 0;
    while (pos + 30 < buf.length) {
        if (buf[pos] !== 0x50 || buf[pos + 1] !== 0x4B ||
            buf[pos + 2] !== 0x03 || buf[pos + 3] !== 0x04)
            break;
        const flags = view.getUint16(pos + 6, true);
        const method = view.getUint16(pos + 8, true);
        let compSize = view.getUint32(pos + 18, true);
        const uncompSize = view.getUint32(pos + 22, true);
        const nameLen = view.getUint16(pos + 26, true);
        const extraLen = view.getUint16(pos + 28, true);
        const name = decodeZipName(buf.subarray(pos + 30, Math.min(pos + 30 + nameLen, buf.length)), flags);
        const dataStart = pos + 30 + nameLen + extraLen;
        // Bit 3 set means sizes live in a trailing data descriptor; we can't trust
        // compSize, so bail out of sequential walking for that entry.
        if ((flags & 0x08) && compSize === 0)
            break;
        entries.push({ name, method, compSize, uncompSize, dataStart });
        pos = dataStart + compSize;
    }
    return { entries, buf };
}
// Read the central directory from the tail of the file: only the tail, the
// directory bytes and (for ZIP64) two small records are read, never the entries'
// data - so a ZIP of any size lists without being loaded. ZIP64 is followed: when
// the classic EOCD holds 0xFFFF / 0xFFFFFFFF sentinels, its locator (the 20 bytes
// just before it) points at the ZIP64 EOCD with the real count, size and offset,
// and each entry's 0x0001 extra field carries its 64-bit sizes and offset. Stops
// after `maxEntries` (`truncated` then says so) and reads at most ZIP_CD_READ_MAX
// of directory. Null when there is no usable EOCD or no entries - callers then
// fall back to the sequential walk (readZipEntries) or report it.
export async function readZipDirectory(file, maxEntries = Infinity) {
    const tailLen = Math.min(file.size, 65557 + 22); // max ZIP comment (65535) + EOCD (22)
    if (tailLen < 22)
        return null;
    const tailStart = file.size - tailLen;
    const tail = new Uint8Array(await file.slice(tailStart, file.size).arrayBuffer());
    // Scan backwards for the End Of Central Directory signature (PK\x05\x06).
    let e = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
        if (tail[i] === 0x50 && tail[i + 1] === 0x4B && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) {
            e = i;
            break;
        }
    }
    if (e < 0)
        return null;
    const edv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
    let count = edv.getUint16(e + 10, true);
    let cdSize = edv.getUint32(e + 12, true);
    let cdOff = edv.getUint32(e + 16, true);
    const u64 = (dv, p) => dv.getUint32(p, true) + dv.getUint32(p + 4, true) * 0x100000000;
    if (count === 0xFFFF || cdSize === 0xFFFFFFFF || cdOff === 0xFFFFFFFF) {
        const locAt = tailStart + e - 20;
        if (locAt < 0)
            return null;
        const loc = new DataView(await file.slice(locAt, locAt + 20).arrayBuffer());
        if (loc.byteLength < 20 || loc.getUint32(0, true) !== 0x07064b50)
            return null;
        const recAt = u64(loc, 8);
        if (!(recAt >= 0 && recAt + 56 <= file.size))
            return null;
        const rec = new DataView(await file.slice(recAt, recAt + 56).arrayBuffer());
        if (rec.byteLength < 56 || rec.getUint32(0, true) !== 0x06064b50)
            return null;
        count = u64(rec, 32);
        cdSize = u64(rec, 40);
        cdOff = u64(rec, 48);
    }
    if (cdOff + cdSize > file.size || cdSize < 46)
        return null;
    // The central directory is usually inside the tail we already read; otherwise
    // fetch just those bytes.
    const want = Math.min(cdSize, ZIP_CD_READ_MAX);
    let cd;
    if (cdOff >= tailStart)
        cd = tail.subarray(cdOff - tailStart, cdOff - tailStart + want);
    else
        cd = new Uint8Array(await file.slice(cdOff, cdOff + want).arrayBuffer());
    const cdv = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
    const entries = [];
    let p = 0;
    while (entries.length < count && entries.length < maxEntries && p + 46 <= cd.length && cdv.getUint32(p, true) === 0x02014b50) {
        const versionMadeBy = cdv.getUint16(p + 4, true);
        const flags = cdv.getUint16(p + 8, true);
        const method = cdv.getUint16(p + 10, true);
        const modTime = cdv.getUint16(p + 12, true);
        const modDate = cdv.getUint16(p + 14, true);
        const crc = cdv.getUint32(p + 16, true);
        let compSize = cdv.getUint32(p + 20, true);
        let uncompSize = cdv.getUint32(p + 24, true);
        const nameLen = cdv.getUint16(p + 28, true);
        const extraLen = cdv.getUint16(p + 30, true);
        const cmtLen = cdv.getUint16(p + 32, true);
        let lho = cdv.getUint32(p + 42, true);
        const name = decodeZipName(cd.subarray(p + 46, Math.min(p + 46 + nameLen, cd.length)), flags);
        // A Zip64 extended-information extra field (id 0x0001) carries, in order,
        // the 64-bit value of each field whose 32-bit slot holds 0xFFFFFFFF.
        let zip64 = false;
        let ep = p + 46 + nameLen;
        const extraEnd = Math.min(ep + extraLen, cd.length);
        while (ep + 4 <= extraEnd) {
            const id = cdv.getUint16(ep, true), sz = cdv.getUint16(ep + 2, true);
            if (id === 0x0001) {
                zip64 = true;
                let zp = ep + 4;
                const zEnd = Math.min(ep + 4 + sz, extraEnd);
                const next = () => { if (zp + 8 > zEnd)
                    return -1; const v = u64(cdv, zp); zp += 8; return v; };
                if (uncompSize === 0xFFFFFFFF) {
                    const v = next();
                    if (v >= 0)
                        uncompSize = v;
                }
                if (compSize === 0xFFFFFFFF) {
                    const v = next();
                    if (v >= 0)
                        compSize = v;
                }
                if (lho === 0xFFFFFFFF) {
                    const v = next();
                    if (v >= 0)
                        lho = v;
                }
                break;
            }
            ep += 4 + sz;
        }
        entries.push({ name, method, compMethod: method, compSize, uncompSize, crc, isDir: name.endsWith('/'),
            flags, versionMadeBy, modTime, modDate, zip64, lho, index: entries.length });
        p += 46 + nameLen + extraLen + cmtLen;
    }
    if (!entries.length)
        return null;
    return { entries, total: count, truncated: entries.length < count };
}
// zip.ts's own reader wants just the list.
async function readCentralDirectory(file) {
    const d = await readZipDirectory(file);
    return d ? d.entries : null;
}
// Read one entry's data by its local-header offset with two ranged reads (the
// local header, whose name/extra lengths can differ from the central record,
// then the compressed bytes), and decode it, stopping at `maxOut`. Null for an
// encrypted, unsupported, corrupt or over-cap entry. Shared with archive.ts.
export async function readZipEntryAt(file, e, maxOut) {
    if (!e || e.isDir || (e.flags & 0x0001))
        return null;
    if (e.uncompSize > maxOut)
        return null;
    if (typeof e.lho !== 'number' || e.lho + 30 > file.size)
        return null;
    const lh = new Uint8Array(await file.slice(e.lho, e.lho + 30).arrayBuffer());
    if (lh.length < 30 || !(lh[0] === 0x50 && lh[1] === 0x4B && lh[2] === 0x03 && lh[3] === 0x04))
        return null;
    const ldv = new DataView(lh.buffer);
    const ds = e.lho + 30 + ldv.getUint16(26, true) + ldv.getUint16(28, true);
    if (ds + e.compSize > file.size)
        return null;
    if (e.compMethod === 0 && e.compSize > maxOut)
        return null;
    const raw = new Uint8Array(await file.slice(ds, ds + e.compSize).arrayBuffer());
    return inflateZipData(raw, e.compMethod, maxOut);
}
// Read one entry's raw (still-compressed) bytes. Sequential-walk entries have
// their data in `buf` at `dataStart`; central-directory entries carry `lho` and
// are fetched with a ranged read of the local header (whose name/extra lengths
// can differ from the central record) plus the compressed data.
async function readEntryRaw(file, buf, entry) {
    if (entry.dataStart != null && buf) {
        return buf.slice(entry.dataStart, entry.dataStart + entry.compSize);
    }
    const lh = new Uint8Array(await file.slice(entry.lho, entry.lho + 30).arrayBuffer());
    if (lh.length < 30 || !(lh[0] === 0x50 && lh[1] === 0x4B && lh[2] === 0x03 && lh[3] === 0x04))
        return null;
    const ldv = new DataView(lh.buffer);
    const nameLen = ldv.getUint16(26, true);
    const extraLen = ldv.getUint16(28, true);
    const ds = entry.lho + 30 + nameLen + extraLen;
    return new Uint8Array(await file.slice(ds, ds + entry.compSize).arrayBuffer());
}
async function decodeEntry(file, buf, entry) {
    const maxOut = entryOutMax(entry.compSize);
    // A declared size past the ceiling is refused before a byte is read.
    if (entry.method !== 0 && entry.uncompSize > maxOut)
        return null;
    const raw = await readEntryRaw(file, buf, entry);
    if (raw == null)
        return null;
    if (entry.method === 0)
        return raw;
    if (entry.method === 8)
        return inflateRaw(raw, maxOut);
    if (entry.method === 93)
        return zstdInflate(raw, maxOut);
    return null;
}
// Open an archive as a name -> entry map. Reads the central directory first
// (order-independent, ranged), falling back to the sequential local-header walk.
// `maxBytes` bounds only the fallback buffer read.
export async function openZip(file, maxBytes) {
    let entries;
    let buf = null;
    try {
        entries = await readCentralDirectory(file);
    }
    catch (_) {
        entries = null;
    }
    if (!entries) {
        const seq = await readZipEntries(file, maxBytes);
        entries = seq.entries;
        buf = seq.buf;
    }
    const map = new Map();
    for (const e of entries)
        map.set(e.name, e);
    return {
        buf,
        entries,
        has: (name) => map.has(name),
        names: () => [...map.keys()],
        text: async (name) => { const e = map.get(name); if (!e)
            return null; const b = await decodeEntry(file, buf, e); return b ? new TextDecoder().decode(b) : null; },
        bytes: async (name) => { const e = map.get(name); return e ? decodeEntry(file, buf, e) : null; },
        // All entries whose name matches a predicate, in archive order.
        match: (re) => entries.filter((e) => re.test(e.name)),
    };
}
// Resolve a relationship target or href against the part it came from. A leading
// "/" is the package root.
export function resolveRel(basePath, target) {
    const full = target.startsWith('/') ? target : basePath.slice(0, basePath.lastIndexOf('/') + 1) + target;
    const out = [];
    for (const p of full.split('/')) {
        if (p === '..')
            out.pop();
        else if (p !== '.' && p !== '')
            out.push(p);
    }
    return out.join('/');
}
//# sourceMappingURL=zip.js.map