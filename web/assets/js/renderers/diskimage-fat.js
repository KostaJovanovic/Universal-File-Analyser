/* Analyser - FAT filesystem + MBR parser (pure, no DOM)
   The byte-level half of the disk-image browser (diskimage.js). Kept DOM-free and
   dependency-free - the same split photo-recover.js and video-recover.js use.

   parseFatVolumeAt() mounts a FAT12/16/32 volume that begins at a byte offset in
   the image, through ranged reads, and returns a descriptor plus a flat entry
   list; fileBlobFromChain() turns one entry into a Blob of slices.
   Everything is defensive - cluster-chain loop guards, entry / depth caps,
   bounds-checked reads - because a common reason to open a disk image is that it
   is damaged. */
// Defensive caps so a corrupt image can't spin forever or exhaust memory while
// the directory tree is walked.
export const MAX_ENTRIES = 100000;
export const MAX_DEPTH = 64;
// ---------- little-endian readers over the in-memory image ----------
const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
function trimAscii(b, o, n) {
    let s = '';
    for (let i = 0; i < n; i++) {
        const c = b[o + i];
        if (c)
            s += String.fromCharCode(c);
    }
    return s.replace(/\s+$/, '');
}
// ---------- boot sector / BPB sniffing ----------
// A FAT boot sector begins with a jump (EB xx 90 or E9 xx xx), a power-of-two
// bytes-per-sector and a valid sectors-per-cluster. Checked before we trust any
// BPB field, so a random blob at this offset can't be mis-read as a filesystem.
export function looksLikeFatBoot(b, o) {
    if (o + 512 > b.length)
        return false;
    if (!(b[o] === 0xEB || b[o] === 0xE9))
        return false;
    const bps = u16(b, o + 0x0B);
    if (bps !== 512 && bps !== 1024 && bps !== 2048 && bps !== 4096)
        return false;
    const spc = b[o + 0x0D];
    if (![1, 2, 4, 8, 16, 32, 64, 128].includes(spc))
        return false;
    if (u16(b, o + 0x0E) === 0)
        return false; // reserved sectors must be >= 1
    return true;
}
// ---------- FAT next-cluster lookup ----------
// `fat` holds the FAT bytes from entry 0. An entry past its end reads as the end
// of a chain.
export function nextCluster(fat, type, cl) {
    if (type === 'FAT12') {
        const o = Math.floor(cl * 3 / 2);
        if (o + 1 >= fat.length)
            return 0x0FFFFFFF;
        const v = fat[o] | (fat[o + 1] << 8);
        return (cl & 1) ? (v >> 4) : (v & 0x0FFF);
    }
    if (type === 'FAT16') {
        const o = cl * 2;
        if (o + 1 >= fat.length)
            return 0x0FFFFFFF;
        return fat[o] | (fat[o + 1] << 8);
    }
    const o = cl * 4;
    if (o + 3 >= fat.length)
        return 0x0FFFFFFF;
    return (fat[o] | (fat[o + 1] << 8) | (fat[o + 2] << 16) | (fat[o + 3] << 24)) & 0x0FFFFFFF;
}
export function isEoc(type, v) {
    if (type === 'FAT12')
        return v >= 0x0FF8;
    if (type === 'FAT16')
        return v >= 0xFFF8;
    return v >= 0x0FFFFFF8;
}
// Follow a cluster chain into an array of cluster numbers, guarding against the
// loops and runaway chains a corrupt FAT can produce.
function chain(fat, type, first, maxClusters) {
    const out = [];
    const seen = new Set();
    let cl = first;
    while (cl >= 2 && !isEoc(type, cl) && out.length < maxClusters) {
        if (seen.has(cl))
            break; // loop in the FAT
        seen.add(cl);
        out.push(cl);
        const nxt = nextCluster(fat, type, cl);
        if (nxt < 2 || nxt === cl || nxt === 0x0FFFFFFF)
            break;
        cl = nxt;
    }
    return out;
}
// Long-filename (VFAT) UCS-2 assembly for one 32-byte LFN slot.
function lfnPart(b, p) {
    let s = '';
    const grab = (off, count) => {
        for (let i = 0; i < count; i += 2) {
            const c = b[p + off + i] | (b[p + off + i + 1] << 8);
            if (c === 0x0000 || c === 0xFFFF)
                return false;
            s += String.fromCharCode(c);
        }
        return true;
    };
    grab(1, 10) && grab(14, 12) && grab(28, 4);
    return s;
}
// Classic 8.3 short name -> "NAME.EXT".
function shortName(b, p) {
    let n = '';
    for (let i = 0; i < 8; i++) {
        const c = b[p + i];
        if (c === 0x20)
            continue;
        n += String.fromCharCode(c === 0x05 && i === 0 ? 0xE5 : c); // 0x05 escapes a real 0xE5 lead byte
    }
    let e = '';
    for (let i = 8; i < 11; i++) {
        const c = b[p + i];
        if (c !== 0x20)
            e += String.fromCharCode(c);
    }
    return e ? n + '.' + e : n;
}
// Parse one directory's raw bytes into { files, dirs, volumeLabel }.
function readDir(raw) {
    const files = [];
    const dirs = [];
    let volumeLabel = '';
    let lfn = '';
    for (let p = 0; p + 32 <= raw.length; p += 32) {
        const first = raw[p];
        if (first === 0x00)
            break; // no more entries in this directory
        if (first === 0xE5) {
            lfn = '';
            continue;
        } // deleted
        const attr = raw[p + 11];
        if ((attr & 0x3F) === 0x0F) {
            lfn = lfnPart(raw, p) + lfn;
            continue;
        } // LFN slot (reverse order)
        if (attr & 0x08) { // volume-label entry (also the FAT32 root label)
            if (!(attr & 0x10))
                volumeLabel = trimAscii(raw, p, 11);
            lfn = '';
            continue;
        }
        const name = (lfn || shortName(raw, p)).replace(/�/g, '');
        lfn = '';
        if (!name || name === '.' || name === '..')
            continue;
        const startCl = (u16(raw, p + 0x14) << 16) | u16(raw, p + 0x1A);
        const size = u32(raw, p + 0x1C);
        (attr & 0x10 ? dirs : files).push({ name, startCl, size });
    }
    return { files, dirs, volumeLabel };
}
// ---------- the volume, read without holding the image ----------
//
// Reads only what the tree needs through `read(offset, length)`: the boot
// sector, the first FAT copy (kept, since every chain walk needs it), and each
// directory's own clusters. A 128 GB card then costs its FAT (16 MB at 32 KB
// clusters) plus its directories. Returns a descriptor, a flat entry list
// ([{ name, size, startCl }]) and `fat` - the FAT bytes, indexed from 0 - which
// fileBlobFromChain() and the disk-image carver walk chains through. Null when
// there is no FAT here, or its FAT is larger than `fatMax`.
export async function parseFatVolumeAt(read, partStart, fatMax) {
    const boot = await read(partStart, 512);
    if (!looksLikeFatBoot(boot, 0))
        return null;
    const bps = u16(boot, 0x0B);
    const spc = boot[0x0D];
    const reserved = u16(boot, 0x0E);
    const numFats = boot[0x10];
    const rootEntries = u16(boot, 0x11);
    const totalSectors = u16(boot, 0x13) || u32(boot, 0x20);
    let fatSize = u16(boot, 0x16);
    let rootCluster = 0;
    const isFat32 = fatSize === 0;
    if (isFat32) {
        fatSize = u32(boot, 0x24);
        rootCluster = u32(boot, 0x2C);
    }
    if (!fatSize || !numFats || !totalSectors)
        return null;
    if (fatSize * bps > fatMax)
        return null;
    const bytesPerCluster = bps * spc;
    const rootDirSectors = Math.ceil((rootEntries * 32) / bps);
    const firstDataSector = reserved + numFats * fatSize + rootDirSectors;
    const countOfClusters = Math.max(0, Math.floor((totalSectors - firstDataSector) / spc));
    const type = isFat32 ? 'FAT32' : (countOfClusters < 4085 ? 'FAT12' : 'FAT16');
    const fatStart = partStart + reserved * bps;
    const maxClusters = countOfClusters + 2;
    const geom = { partStart, bps, spc, reserved, numFats, fatSize, rootEntries, firstDataSector, bytesPerCluster, fatStart, type, maxClusters };
    const fat = await read(fatStart, fatSize * bps);
    // A FAT directory holds at most 65,536 32-byte entries (2 MB), so a directory
    // chain longer than that many clusters is corrupt - reading it would only
    // allocate from a runaway chain.
    const dirMaxClusters = Math.min(maxClusters, Math.ceil(65536 * 32 / bytesPerCluster));
    // A directory's clusters, contiguous runs read as one slice each.
    async function clustersToBytes(clusters) {
        const parts = [];
        let total = 0;
        for (let i = 0; i < clusters.length;) {
            let j = i + 1;
            while (j < clusters.length && clusters[j] === clusters[j - 1] + 1)
                j++;
            const off = partStart + (firstDataSector + (clusters[i] - 2) * spc) * bps;
            const b = await read(off, (j - i) * bytesPerCluster);
            parts.push(b);
            total += b.length;
            if (b.length < (j - i) * bytesPerCluster)
                break; // ran off the end of the image
            i = j;
        }
        const out = new Uint8Array(total);
        let o = 0;
        for (const p of parts) {
            out.set(p, o);
            o += p.length;
        }
        return out;
    }
    const rootRaw = isFat32
        ? await clustersToBytes(chain(fat, type, rootCluster, dirMaxClusters))
        : await read(partStart + (reserved + numFats * fatSize) * bps, rootEntries * 32);
    const entries = [];
    let truncated = false;
    const visitedDirs = new Set();
    let volumeLabel = '';
    async function walk(raw, path, depth) {
        if (depth > MAX_DEPTH || entries.length >= MAX_ENTRIES) {
            truncated = truncated || entries.length >= MAX_ENTRIES;
            return;
        }
        const { files, dirs, volumeLabel: vl } = readDir(raw);
        if (depth === 0 && vl)
            volumeLabel = vl;
        for (const f of files) {
            if (entries.length >= MAX_ENTRIES) {
                truncated = true;
                return;
            }
            entries.push({ name: path ? path + '/' + f.name : f.name, size: f.size, startCl: f.startCl });
        }
        for (const d of dirs) {
            if (d.startCl < 2 || visitedDirs.has(d.startCl))
                continue; // loop / bad-pointer guard
            visitedDirs.add(d.startCl);
            await walk(await clustersToBytes(chain(fat, type, d.startCl, dirMaxClusters)), path ? path + '/' + d.name : d.name, depth + 1);
        }
    }
    await walk(rootRaw, '', 0);
    if (!volumeLabel)
        volumeLabel = trimAscii(boot, isFat32 ? 0x47 : 0x2B, 11);
    const oem = trimAscii(boot, 0x03, 8);
    const fatEntries = type === 'FAT12' ? Math.floor(fat.length * 2 / 3) : type === 'FAT16' ? Math.floor(fat.length / 2) : Math.floor(fat.length / 4);
    const lastCl = Math.min(countOfClusters + 2, fatEntries);
    let freeClusters = 0;
    for (let cl = 2; cl < lastCl; cl++)
        if (nextCluster(fat, type, cl) === 0)
            freeClusters++;
    return {
        type, oem, volumeLabel, bytesPerCluster,
        capacityBytes: countOfClusters * bytesPerCluster,
        freeBytes: freeClusters * bytesPerCluster,
        truncated, geom, fat, entries,
    };
}
// One file's bytes as a Blob built from slices of the image along its cluster
// chain (contiguous runs as one slice each) - nothing is read until the Blob is.
// `fat` is parseFatVolumeAt's FAT copy, indexed from 0.
export function fileBlobFromChain(file, geom, fat, startCl, size) {
    if (!size || startCl < 2)
        return new Blob([]);
    const { partStart, bps, spc, firstDataSector, bytesPerCluster, type, maxClusters } = geom;
    const clusters = chain(fat, type, startCl, Math.min(Math.ceil(size / bytesPerCluster) + 1, maxClusters));
    let left = Math.min(size, clusters.length * bytesPerCluster);
    const parts = [];
    for (let i = 0; i < clusters.length && left > 0;) {
        let j = i + 1;
        while (j < clusters.length && clusters[j] === clusters[j - 1] + 1)
            j++;
        const off = partStart + (firstDataSector + (clusters[i] - 2) * spc) * bps;
        const n = Math.min((j - i) * bytesPerCluster, left);
        if (off >= file.size)
            break;
        parts.push(file.slice(off, off + n));
        left -= n;
        i = j;
    }
    return new Blob(parts);
}
// ---------- MBR partition table ----------
export const FAT_PART_TYPES = new Set([0x01, 0x04, 0x06, 0x0B, 0x0C, 0x0E, 0x14, 0x16, 0x1B, 0x1C, 0x1E]);
export const PART_TYPE_NAMES = {
    0x01: 'FAT12', 0x04: 'FAT16 (<32M)', 0x05: 'Extended', 0x06: 'FAT16', 0x07: 'NTFS / exFAT',
    0x0B: 'FAT32 (CHS)', 0x0C: 'FAT32 (LBA)', 0x0E: 'FAT16 (LBA)', 0x0F: 'Extended (LBA)',
    0x82: 'Linux swap', 0x83: 'Linux', 0xA5: 'FreeBSD', 0xAF: 'HFS / HFS+', 0xEE: 'GPT protective',
};
// Whether sector 0's 0x55AA signature is damaged rather than intact.
export function mbrSignatureDamaged(img) {
    return img.length >= 512 && (img[510] !== 0x55 || img[511] !== 0xAA);
}
// Parse a 4-entry MBR partition table, or null when the 0x55AA signature or the
// entries don't look like a partition table. A signature with ONE damaged byte
// (a bit flip on a failing card) is still accepted, but only when every entry
// in the table is fully valid - so a random sector can't pass as a table.
export function parseMbr(img) {
    if (img.length < 512)
        return null;
    const sigOk = img[510] === 0x55 && img[511] === 0xAA;
    if (!sigOk && img[510] !== 0x55 && img[511] !== 0xAA)
        return null;
    const parts = [];
    for (let i = 0; i < 4; i++) {
        const o = 0x1BE + i * 16;
        const status = img[o];
        const type = img[o + 4];
        const lba = u32(img, o + 8);
        const sectors = u32(img, o + 12);
        // A valid entry has status 0x00/0x80 and a non-zero type + extent.
        if ((status !== 0x00 && status !== 0x80) || type === 0 || sectors === 0) {
            if (!sigOk && (status !== 0 || type !== 0 || sectors !== 0))
                return null;
            continue;
        }
        if (!sigOk && (!(type in PART_TYPE_NAMES) || lba === 0))
            return null;
        parts.push({ index: i, status, type, lba, sectors, boot: status === 0x80 });
    }
    return parts.length ? parts : null;
}
// Identify a non-FAT filesystem from signature bytes, so an image we can't browse
// still gets a helpful label rather than a bare "unknown".
export function otherFsLabel(img, off) {
    const at = (o, s) => { for (let i = 0; i < s.length; i++)
        if (img[off + o + i] !== s.charCodeAt(i))
            return false; return true; };
    if (off + 0x8006 <= img.length && at(0x8001, 'CD001'))
        return 'ISO 9660 (CD/DVD)';
    if (at(0x03, 'NTFS'))
        return 'NTFS';
    if (at(0x03, 'EXFAT'))
        return 'exFAT';
    if (off + 0x43A <= img.length && img[off + 0x438] === 0x53 && img[off + 0x439] === 0xEF)
        return 'ext2/3/4';
    return null;
}
//# sourceMappingURL=diskimage-fat.js.map