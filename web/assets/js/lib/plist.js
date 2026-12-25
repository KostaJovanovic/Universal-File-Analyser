/* Analyser - Apple Property List parser (shared).

   Handles both encodings:
   - XML plists (<?xml ... <!DOCTYPE plist ...) via DOMParser
   - Binary plists ("bplist00") via a compact object-table walker

   Returns a plain JS value tree (objects/arrays/strings/numbers/booleans/Date/
   Uint8Array) plus a `format` tag. Used by webloc, mobileconfig, provisioning
   profiles, iOS sprite atlases, game saves, and other Apple-ecosystem formats. */
import { SCAN_SMALL } from '../core/limits.js';
// Set a dict key from the file. A key literally named "__proto__" is defined
// as an ordinary own property instead of re-pointing the object's prototype.
function setKey(o, k, v) {
    if (k === '__proto__')
        Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
    else
        o[k] = v;
}
// How big a value gets once every shared object in it is written out again, in
// nodes plus string characters. A binary plist or a keyed archive can nest a few
// shared arrays so that ~150 bytes expand without end in JSON.stringify or
// String(), so a container past the limit is replaced by a note.
const weights = new WeakMap();
function weigh(v) {
    if (typeof v === 'string')
        return 1 + v.length;
    if (!v || typeof v !== 'object' || v instanceof Date || v instanceof Uint8Array)
        return 1;
    let w = weights.get(v);
    if (w === undefined) {
        w = 1;
        if (Array.isArray(v))
            for (const x of v)
                w += weigh(x);
        else
            for (const k of Object.keys(v))
                w += k.length + weigh(v[k]);
        weights.set(v, w);
    }
    return w;
}
const bounded = (v, max) => (weigh(v) > max ? '(repeated content, too large to show)' : v);
// A key is text in any real file; an array used as one is not spelled out.
const keyText = (k) => (Array.isArray(k) ? '(array)' : String(k));
// ---------- XML plist ----------
function parseXmlPlist(text) {
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    if (doc.querySelector('parsererror'))
        return null;
    const root = doc.querySelector('plist > *') || doc.querySelector('plist');
    if (!root)
        return null;
    const node = (el) => {
        switch (el.tagName) {
            case 'dict': {
                const o = {};
                const kids = Array.from(el.children);
                for (let i = 0; i < kids.length; i += 2) {
                    if (kids[i] && kids[i].tagName === 'key')
                        setKey(o, kids[i].textContent, node(kids[i + 1]));
                }
                return o;
            }
            case 'array': return Array.from(el.children).map(node);
            case 'string': return el.textContent;
            case 'integer': return parseInt(el.textContent, 10);
            case 'real': return parseFloat(el.textContent);
            case 'true': return true;
            case 'false': return false;
            case 'date': return new Date(el.textContent);
            case 'data': return el.textContent.trim(); // base64, left as-is
            default: return el.textContent;
        }
    };
    return node(root.tagName === 'plist' ? root.children[0] : root);
}
// ---------- binary plist (bplist00) ----------
function parseBinaryPlist(bytes) {
    if (bytes.length < 40)
        return null;
    // trailer: last 32 bytes
    const tStart = bytes.length - 32;
    const offsetSize = bytes[tStart + 6];
    const objRefSize = bytes[tStart + 7];
    const readBE = (off, size) => { let v = 0; for (let i = 0; i < size; i++)
        v = v * 256 + bytes[off + i]; return v; };
    // Both widths are 1-8 bytes by the format. A width of 0 would defeat every
    // "clamp to buffer" division below (and read every ref as object 0).
    if (offsetSize < 1 || offsetSize > 8 || objRefSize < 1 || objRefSize > 8)
        return null;
    const numObjects = readBE(tStart + 8, 8);
    const topObject = readBE(tStart + 16, 8);
    const offTableOff = readBE(tStart + 24, 8);
    if (numObjects > 5_000_000)
        return null; // sanity guard
    // The offset table must fit before the trailer.
    if (offTableOff + numObjects * offsetSize > tStart)
        return null;
    const offsets = [];
    for (let i = 0; i < numObjects; i++)
        offsets.push(readBE(offTableOff + i * offsetSize, offsetSize));
    // Cycle guard + memoisation. bplist allows the same object to be referenced
    // many times (shared/interned values) - that is a DAG, not a cycle - so we
    // memoise completed results by index to stop billion-laughs-style exponential
    // re-expansion, and track in-progress indices to break true reference cycles.
    const memo = new Map();
    const inProgress = new Set();
    const maxWeight = Math.max(SCAN_SMALL, bytes.length * 4); // an unshared tree never weighs more than ~2x its bytes
    function obj(index) {
        if (index >= offsets.length || inProgress.has(index))
            return null;
        if (memo.has(index))
            return memo.get(index);
        inProgress.add(index);
        let result = null;
        try {
            result = bounded(build(index), maxWeight);
        }
        catch (_) {
            result = null;
        } // a read past the end is one bad object, not a failed file
        inProgress.delete(index);
        memo.set(index, result);
        return result;
    }
    function build(index) {
        let p = offsets[index];
        const marker = bytes[p++];
        const type = marker >> 4, info = marker & 0x0f;
        // An element count, capped by the bytes left after it: every element
        // occupies at least one byte (or one ref of objRefSize), so a count past
        // that is a lie and would only spin the loops below.
        const count = () => {
            if (info !== 0x0f)
                return info;
            const szMarker = bytes[p++];
            const n = 1 << (szMarker & 0x0f);
            if (n > 8)
                return 0;
            const v = readBE(p, n);
            p += n;
            return Math.min(v, Math.max(0, bytes.length - p));
        };
        switch (type) {
            case 0x0:
                return info === 0 ? null : info === 8 ? false : info === 9 ? true : null;
            case 0x1: { // int; only the 8-byte width is signed
                const n = 1 << info;
                return n === 8 ? Number(new DataView(bytes.buffer, bytes.byteOffset + p, 8).getBigInt64(0)) : readBE(p, n);
            }
            case 0x2: {
                const n = 1 << info;
                const dv = new DataView(bytes.buffer, bytes.byteOffset + p, n);
                return n === 4 ? dv.getFloat32(0) : dv.getFloat64(0);
            }
            case 0x3: {
                const dv = new DataView(bytes.buffer, bytes.byteOffset + p, 8);
                return new Date(978307200000 + dv.getFloat64(0) * 1000);
            } // Apple epoch 2001
            case 0x4: {
                const n = count();
                return bytes.subarray(p, p + n);
            } // data
            case 0x5: {
                const n = count();
                return new TextDecoder('ascii').decode(bytes.subarray(p, p + n));
            } // ASCII
            case 0x6: {
                const n = count();
                return new TextDecoder('utf-16be').decode(bytes.subarray(p, p + n * 2));
            } // UTF-16
            // UID - an object reference used only by NSKeyedArchiver. Shaped the way
            // an XML plist spells it, so unarchiveKeyed() reads both alike.
            case 0x8: return { 'CF$UID': readBE(p, info + 1) };
            case 0xa:
            case 0xc: { // array / set
                let n = count();
                const arr = [];
                if (p + n * objRefSize > bytes.length)
                    n = Math.max(0, Math.floor((bytes.length - p) / objRefSize)); // clamp to buffer
                for (let i = 0; i < n; i++)
                    arr.push(obj(readBE(p + i * objRefSize, objRefSize)));
                return arr;
            }
            case 0xd: { // dict
                let n = count();
                const o = {};
                if (p + 2 * n * objRefSize > bytes.length)
                    n = Math.max(0, Math.floor((bytes.length - p) / (2 * objRefSize))); // clamp to buffer
                for (let i = 0; i < n; i++) {
                    const k = obj(readBE(p + i * objRefSize, objRefSize));
                    const v = obj(readBE(p + (n + i) * objRefSize, objRefSize));
                    setKey(o, keyText(k), v);
                }
                return o;
            }
            default: return null;
        }
    }
    return obj(topObject);
}
// ---------- NSKeyedArchiver ----------
// Cocoa's object archive (nibs, text clippings, app caches, iOS backups) is a
// plist whose real content is FLATTENED: every object sits in one `$objects`
// array and refers to the others by UID, and `$top` names the roots. This
// rebuilds the tree, turning the common Foundation classes back into plain
// values (NSString -> string, NSArray -> array, NSDictionary -> object,
// NSDate -> Date, NSURL -> its string) and leaving any other class as an
// object tagged with its `$class` name. Not an archive: returned unchanged.
const NS_EPOCH = 978307200000; // 2001-01-01, NSDate's reference date
export function unarchiveKeyed(v) {
    if (!v || typeof v !== 'object' || v.$archiver !== 'NSKeyedArchiver' || !Array.isArray(v.$objects) || !v.$top)
        return v;
    const objs = v.$objects;
    const memo = new Map();
    const busy = new Set();
    const arrMemo = new Map();
    const maxWeight = Math.max(SCAN_SMALL, weigh(objs) * 4);
    const isUid = (x) => x && typeof x === 'object' && !Array.isArray(x) && typeof x['CF$UID'] === 'number';
    const ref = (x, depth) => {
        if (isUid(x))
            return obj(x['CF$UID'], depth + 1);
        if (Array.isArray(x)) {
            let out = arrMemo.get(x);
            if (out === undefined)
                arrMemo.set(x, out = bounded(x.map((y) => ref(y, depth + 1)), maxWeight));
            return out;
        }
        return x;
    };
    const className = (o) => {
        const c = isUid(o.$class) ? objs[o.$class['CF$UID']] : null;
        return c && typeof c.$classname === 'string' ? c.$classname : '';
    };
    function obj(i, depth) {
        if (i < 0 || i >= objs.length || depth > 200 || busy.has(i))
            return null;
        if (memo.has(i))
            return memo.get(i);
        const o = objs[i];
        if (o === '$null')
            return null;
        if (!o || typeof o !== 'object' || Array.isArray(o) || o instanceof Date || o instanceof Uint8Array)
            return o;
        busy.add(i);
        let out;
        const cls = className(o);
        if (Array.isArray(o['NS.keys']) && Array.isArray(o['NS.objects'])) {
            out = {};
            o['NS.keys'].forEach((k, n) => setKey(out, keyText(ref(k, depth)), ref(o['NS.objects'][n], depth)));
        }
        else if (Array.isArray(o['NS.objects']))
            out = ref(o['NS.objects'], depth);
        else if (o['NS.string'] != null)
            out = String(ref(o['NS.string'], depth));
        else if (o['NS.bytes'] instanceof Uint8Array)
            out = o['NS.bytes'];
        else if (o['NS.data'] != null)
            out = ref(o['NS.data'], depth);
        else if (typeof o['NS.time'] === 'number')
            out = new Date(NS_EPOCH + o['NS.time'] * 1000);
        else if (o['NS.relative'] != null) {
            const rel = ref(o['NS.relative'], depth), base = ref(o['NS.base'], depth);
            out = (base ? String(base) : '') + String(rel);
        }
        else {
            out = {};
            if (cls)
                out.$class = cls;
            for (const k of Object.keys(o))
                if (k !== '$class')
                    setKey(out, k, ref(o[k], depth));
        }
        out = bounded(out, maxWeight);
        busy.delete(i);
        memo.set(i, out);
        return out;
    }
    const top = {};
    for (const k of Object.keys(v.$top))
        setKey(top, k, ref(v.$top[k], 0));
    const keys = Object.keys(top);
    return keys.length === 1 && (keys[0] === 'root' || keys[0] === '$0') ? top[keys[0]] : top;
}
// Parse a File (or Uint8Array) into a plist value tree. Returns
// { format: 'xml' | 'binary', value } or null.
export async function parsePlist(input) {
    let bytes;
    if (input instanceof Uint8Array)
        bytes = input;
    else
        bytes = new Uint8Array(await input.arrayBuffer());
    // bplist00 magic
    if (bytes.length >= 8 && bytes[0] === 0x62 && bytes[1] === 0x70 && bytes[2] === 0x6c && bytes[3] === 0x69 &&
        bytes[4] === 0x73 && bytes[5] === 0x74) {
        const value = parseBinaryPlist(bytes);
        return value == null ? null : { format: 'binary', value };
    }
    const text = new TextDecoder('utf-8').decode(bytes);
    const value = parseXmlPlist(text);
    return value == null ? null : { format: 'xml', value };
}
//# sourceMappingURL=plist.js.map