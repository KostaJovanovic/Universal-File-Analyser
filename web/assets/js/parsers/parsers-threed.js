/* Analyser - lazy parser chunk: 3D / CAD / mesh / scene / point-cloud formats.

   Loaded on demand by renderProprietary() when a file whose FORMATS entry has
   `chunk: 'threed'` is opened. Each entry in PARSERS is
   `({head, file, ext}) => rows` where `rows` is a plain object of label->value
   pairs (rendered as a readout), optionally carrying `_sections:[{title,node,
   open?}]` and `_previewNode`. Return null to fall back to the generic card.

   HEADER / METADATA extraction only - no WebGL viewer, no mesh render. Just
   counts and metadata. Dependency-free. */
import { fmtBytes, preBlock, readSlice, readText } from '../core/util.js';
import { Reader, ascii, latin1, utf8, utf16, gunzip, inflate } from '../core/binutil.js';
import { openZip } from '../renderers/zip.js';
import { openCfbf } from '../lib/cfbf.js';
import { SCAN_SMALL } from '../core/limits.js';
import { ident } from './parser-util.js';
// ---------- small helpers ----------
// Format a bounding box from {min:[x,y,z], max:[..]} (3 dp).
function fmtBbox(bb) {
    if (!bb || !isFinite(bb.min[0]))
        return null;
    const r = (a) => a.map((v) => (Math.round(v * 1000) / 1000)).join(', ');
    return '[' + r(bb.min) + '] -> [' + r(bb.max) + ']';
}
function bboxAdd(bb, x, y, z) {
    if (x < bb.min[0])
        bb.min[0] = x;
    if (x > bb.max[0])
        bb.max[0] = x;
    if (y < bb.min[1])
        bb.min[1] = y;
    if (y > bb.max[1])
        bb.max[1] = y;
    if (z < bb.min[2])
        bb.min[2] = z;
    if (z > bb.max[2])
        bb.max[2] = z;
}
function newBbox() {
    return { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
}
const SAMPLE = 2 * 1024 * 1024; // bytes scanned for line-based formats / bbox
// ---------- MagicaVoxel VOX ----------
async function parseVox(file) {
    const WINDOW = 65536;
    let b = await readSlice(file, 0, WINDOW), base = 0;
    if (ascii(b, 0, 4) !== 'VOX ')
        return null;
    const out = { 'Format': 'MagicaVoxel VOX', 'Version': new Reader(b, true).seek(4).u32() };
    const dims = [];
    let sizes = 0, voxels = 0, models = 0, paletteCustom = false;
    // The chunks follow the 8-byte file header and the 12-byte MAIN header. Only
    // their first bytes are read, and to the end of the file, because the palette
    // comes after all the voxels.
    let pos = 20;
    try {
        while (pos + 12 <= file.size) {
            if (pos + 24 > base + b.length && base !== pos) {
                base = pos;
                b = await readSlice(file, pos, WINDOW);
            }
            const r = new Reader(b, true).seek(pos - base);
            const id = r.ascii(4);
            const contentSize = r.u32();
            r.skip(4); // children size
            if (id === 'SIZE') {
                const dim = [r.u32(), r.u32(), r.u32()].join('x');
                if (sizes++ < 4)
                    dims.push(dim);
            }
            else if (id === 'XYZI') {
                voxels += r.u32();
                models++;
            }
            else if (id === 'RGBA') {
                paletteCustom = true;
            }
            pos += 12 + contentSize;
        }
    }
    catch (_) { }
    if (sizes)
        out['Model dimensions'] = dims.join(', ') + (sizes > 4 ? ', ...' : '');
    out['Models'] = models || sizes || 1;
    if (voxels)
        out['Voxels'] = voxels.toLocaleString();
    out['Palette'] = paletteCustom ? 'custom RGBA' : 'default';
    return out;
}
// ---------- COLLADA (.dae) / ZAE ----------
function parseDaeXml(xml) {
    const out = { 'Format': 'COLLADA (DAE)' };
    const tool = (xml.match(/<authoring_tool>([^<]*)<\/authoring_tool>/i) || [])[1];
    if (tool)
        out['Authoring tool'] = tool;
    const up = (xml.match(/<up_axis>([^<]*)<\/up_axis>/i) || [])[1];
    if (up)
        out['Up axis'] = up;
    const unitM = xml.match(/<unit\b([^>]*)\/?>/i);
    if (unitM) {
        const name = (unitM[1].match(/name="([^"]+)"/) || [])[1];
        const meter = (unitM[1].match(/meter="([^"]+)"/) || [])[1];
        if (name || meter)
            out['Units'] = (name || '') + (meter ? ' (' + meter + ' m)' : '');
    }
    const ver = (xml.match(/<COLLADA[^>]*\bversion="([^"]+)"/i) || [])[1];
    if (ver)
        out['COLLADA version'] = ver;
    out['Geometries'] = (xml.match(/<geometry\b/gi) || []).length;
    out['Meshes'] = (xml.match(/<mesh\b/gi) || []).length;
    const polys = (xml.match(/<polylist\b/gi) || []).length + (xml.match(/<polygons\b/gi) || []).length + (xml.match(/<triangles\b/gi) || []).length;
    out['Polygon primitives'] = polys;
    out['Materials'] = (xml.match(/<material\b/gi) || []).length;
    out['Nodes'] = (xml.match(/<node\b/gi) || []).length;
    const anims = (xml.match(/<animation\b/gi) || []).length;
    if (anims)
        out['Animations'] = anims;
    return out;
}
async function parseDae(file) {
    const xml = await readText(file, SAMPLE);
    if (!/<COLLADA/i.test(xml))
        return null;
    return parseDaeXml(xml);
}
async function parseZae(file) {
    let zip;
    try {
        zip = await openZip(file);
    }
    catch (_) {
        return null;
    }
    const daeName = zip.names().find((n) => /\.dae$/i.test(n));
    if (!daeName)
        return null;
    const xml = await zip.text(daeName);
    if (!xml)
        return null;
    const out = parseDaeXml(xml);
    out['Format'] = 'ZAE (zipped COLLADA)';
    out['Root document'] = daeName;
    const assets = zip.names().filter((n) => !/\/$/.test(n) && n !== daeName);
    if (assets.length)
        out['_sections'] = [{ title: 'Bundled assets (' + assets.length + ')', node: preBlock(assets.join('\n')) }];
    return out;
}
// ---------- USD Crate (.usdc binary) ----------
async function parseUsdc(file) {
    const b = await readSlice(file, 0, 64);
    if (ascii(b, 0, 8) !== 'PXR-USDC')
        return null;
    const r = new Reader(b, true);
    r.seek(8);
    const major = r.u8(), minor = r.u8(), patch = r.u8();
    const out = {
        'Format': 'USD Crate (binary)',
        'Version': major + '.' + minor + '.' + patch,
        'Note': 'Pixar Universal Scene Description, binary crate',
    };
    // TOC offset is a u64 at byte 16
    try {
        r.seek(16);
        const tocOffset = Number(r.u64());
        if (tocOffset > 0 && tocOffset < file.size) {
            const tb = new Uint8Array(await file.slice(tocOffset, Math.min(file.size, tocOffset + 4096)).arrayBuffer());
            const tr = new Reader(tb, true);
            const sectionCount = Number(tr.u64());
            if (sectionCount > 0 && sectionCount < 64) {
                const names = [];
                for (let i = 0; i < sectionCount && tr.remaining() >= 16; i++) {
                    const name = tr.ascii(16);
                    tr.skip(16); // start + size (u64 each)
                    if (name)
                        names.push(name);
                }
                if (names.length)
                    out['TOC sections'] = names.join(', ');
            }
        }
    }
    catch (_) { }
    return out;
}
// ---------- X3D / VRML ----------
async function parseX3d(file, ext) {
    const text = await readText(file, SAMPLE);
    const isVrml = /^#VRML/i.test(text) || ext === 'wrl' || ext === 'vrml';
    const isX3d = /<X3D/i.test(text) || ext === 'x3d' || ext === 'x3dv';
    if (!isVrml && !isX3d)
        return null;
    const out = {};
    if (isX3d && /<X3D/i.test(text)) {
        out['Format'] = 'X3D';
        const profile = (text.match(/<X3D[^>]*\bprofile="([^"]+)"/i) || [])[1];
        if (profile)
            out['Profile'] = profile;
        const version = (text.match(/<X3D[^>]*\bversion="([^"]+)"/i) || [])[1];
        if (version)
            out['Version'] = version;
        out['Transforms'] = (text.match(/<Transform\b/gi) || []).length;
        out['Shapes'] = (text.match(/<Shape\b/gi) || []).length;
        out['IndexedFaceSets'] = (text.match(/<IndexedFaceSet\b/gi) || []).length;
        out['Materials'] = (text.match(/<Material\b/gi) || []).length;
        out['Viewpoints'] = (text.match(/<Viewpoint\b/gi) || []).length;
    }
    else {
        out['Format'] = 'VRML';
        const ver = (text.match(/^#VRML\s+(\S+\s+\S+)/i) || [])[1];
        if (ver)
            out['Header'] = ver.trim();
        out['Transforms'] = (text.match(/\bTransform\s*\{/g) || []).length;
        out['Shapes'] = (text.match(/\bShape\s*\{/g) || []).length;
        out['IndexedFaceSets'] = (text.match(/\bIndexedFaceSet\s*\{/g) || []).length;
        out['Materials'] = (text.match(/\bMaterial\s*\{/g) || []).length;
    }
    if (file.size > SAMPLE)
        out['Note'] = 'counts from first 2 MB';
    return out;
}
// ---------- LightWave LWO / LWS ----------
async function parseLwo(file, ext) {
    const b = await readSlice(file, 0, SAMPLE);
    if (ext === 'lws') {
        const text = latin1(b);
        if (!/^LWSC/.test(text))
            return null;
        const out = { 'Format': 'LightWave Scene (LWS)' };
        const ver = (text.match(/^LWSC\s*\r?\n?\s*(\d+)/) || [])[1];
        if (ver)
            out['Version'] = ver;
        out['Objects'] = (text.match(/^(LoadObjectLayer|AddNullObject|LoadObject)\b/gm) || []).length;
        out['Lights'] = (text.match(/^AddLight\b/gm) || []).length;
        out['Cameras'] = (text.match(/^AddCamera\b/gm) || []).length;
        const fr = (text.match(/^FirstFrame\s+(\d+)/m) || [])[1];
        const lr = (text.match(/^LastFrame\s+(\d+)/m) || [])[1];
        if (fr || lr)
            out['Frame range'] = (fr || '?') + ' - ' + (lr || '?');
        return out;
    }
    // LWO: IFF FORM container
    if (ascii(b, 0, 4) !== 'FORM')
        return null;
    const r = new Reader(b, false);
    r.seek(8); // past the FORM length
    const formType = r.ascii(4);
    if (!/^(LWO2|LWOB|LWO3|LWLO)$/.test(formType))
        return null;
    const out = {
        'Format': 'LightWave Object (LWO)',
        'IFF type': formType + (formType === 'LWOB' ? ' (v5.x)' : formType === 'LWO2' ? ' (v6+)' : ''),
    };
    let layers = 0, points = 0, polys = 0, surfaces = 0;
    try {
        while (r.remaining() >= 8) {
            const id = r.ascii(4);
            const len = r.u32();
            const next = r.tell() + len + (len & 1); // IFF chunks are word-aligned
            if (id === 'LAYR')
                layers++;
            else if (id === 'PNTS')
                points += Math.floor(len / 12);
            else if (id === 'POLS')
                polys++;
            else if (id === 'SURF')
                surfaces++;
            if (next <= r.tell() || next > b.length)
                break;
            r.seek(next);
        }
    }
    catch (_) { }
    out['Layers'] = layers || 1;
    if (points)
        out['Points'] = points.toLocaleString();
    if (polys)
        out['Polygon chunks'] = polys;
    if (surfaces)
        out['Surfaces'] = surfaces;
    if (file.size > SAMPLE)
        out['Note'] = 'partial (first 2 MB)';
    return out;
}
// ---------- draw.io / diagrams.net ----------
async function parseDrawio(file) {
    const text = await readText(file, SAMPLE);
    if (!/<mxfile|<mxGraphModel/i.test(text))
        return null;
    const out = { 'Format': 'draw.io / diagrams.net diagram' };
    const host = (text.match(/<mxfile[^>]*\bhost="([^"]+)"/i) || [])[1];
    if (host)
        out['Host'] = host;
    const date = (text.match(/<mxfile[^>]*\bmodified="([^"]+)"/i) || [])[1];
    if (date)
        out['Modified'] = date;
    const agent = (text.match(/<mxfile[^>]*\bagent="([^"]+)"/i) || [])[1];
    if (agent)
        out['Agent'] = agent.slice(0, 80);
    const diagrams = Array.from(text.matchAll(/<diagram\b[^>]*>([\s\S]*?)<\/diagram>/gi));
    const diagramSelfClose = (text.match(/<diagram\b[^>]*\/>/gi) || []).length;
    out['Pages'] = diagrams.length + diagramSelfClose;
    // Cells may be stored compressed (deflate+base64) inside each <diagram>.
    let cells = 0, vertices = 0, edges = 0, decoded = false;
    let plainCells = (text.match(/<mxCell\b/gi) || []).length;
    if (plainCells) {
        cells = plainCells;
        vertices = (text.match(/vertex="1"/gi) || []).length;
        edges = (text.match(/edge="1"/gi) || []).length;
    }
    else {
        for (const m of diagrams) {
            const payload = m[1].trim();
            if (!payload || /</.test(payload))
                continue;
            try {
                const bin = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
                const xmlBytes = await inflate(bin, 'deflate-raw');
                if (!xmlBytes)
                    continue;
                const inner = decodeURIComponent(utf8(xmlBytes));
                cells += (inner.match(/<mxCell\b/gi) || []).length;
                vertices += (inner.match(/vertex="1"/gi) || []).length;
                edges += (inner.match(/edge="1"/gi) || []).length;
                decoded = true;
            }
            catch (_) { }
        }
    }
    if (cells) {
        out['Cells'] = cells + (decoded ? ' (decompressed)' : '');
        out['Shapes (vertices)'] = vertices;
        out['Edges'] = edges;
    }
    return out;
}
// ---------- Quake models md2 / md3 / mdl ----------
async function parseQuakeModel(file) {
    const b = await readSlice(file, 0, 1024 * 1024);
    const magic = ascii(b, 0, 4);
    const r = new Reader(b, true);
    if (magic === 'IDP2') { // Quake II md2
        // header: magic, version, skinwidth, skinheight, framesize,
        //         num_skins, num_xyz, num_st, num_tris, num_glcmds, num_frames
        r.seek(4);
        const version = r.u32();
        r.skip(12); // skinwidth, skinheight, framesize
        const numSkins = r.u32(), numVerts = r.u32(), numTexcoords = r.u32(), numTris = r.u32();
        r.skip(4); // num_glcmds
        const numFrames = r.u32();
        return {
            'Format': 'Quake II model (MD2)',
            'Version': version,
            'Frames': numFrames.toLocaleString(),
            'Vertices/frame': numVerts.toLocaleString(),
            'Texture coords': numTexcoords.toLocaleString(),
            'Triangles': numTris.toLocaleString(),
            'Skins': numSkins,
        };
    }
    if (magic === 'IDP3') { // Quake III md3
        r.seek(4);
        const version = r.u32();
        const name = new Reader(r.bytes_(64), true).cstr().trim();
        r.skip(4); // flags
        const numFrames = r.u32(), numTags = r.u32(), numSurfaces = r.u32(), numSkins = r.u32();
        return {
            'Format': 'Quake III model (MD3)',
            'Version': version,
            'Internal name': name || '-',
            'Frames': numFrames.toLocaleString(),
            'Tags': numTags,
            'Surfaces': numSurfaces,
            'Skins': numSkins,
        };
    }
    if (magic === 'IDPO') { // Quake I mdl
        r.seek(4);
        const version = r.u32();
        r.skip(12); // scale vec3
        r.skip(12); // translate vec3
        r.skip(4); // bounding radius
        r.skip(12); // eye position
        const numSkins = r.u32();
        r.skip(8); // skinwidth, skinheight
        const numVerts = r.u32(), numTris = r.u32(), numFrames = r.u32();
        return {
            'Format': 'Quake model (MDL)',
            'Version': version,
            'Frames': numFrames.toLocaleString(),
            'Vertices': numVerts.toLocaleString(),
            'Triangles': numTris.toLocaleString(),
            'Skins': numSkins,
        };
    }
    return null;
}
// ---------- LAS / LAZ point cloud ----------
async function parseLas(file, ext) {
    const b = await readSlice(file, 0, 384);
    if (ascii(b, 0, 4) !== 'LASF')
        return null;
    const r = new Reader(b, true);
    r.seek(4);
    r.skip(2); // file source id
    r.skip(2); // global encoding
    r.skip(16); // project GUID
    const verMajor = r.u8(), verMinor = r.u8();
    const systemId = r.ascii(32).trim();
    const genSoft = r.ascii(32).trim();
    const creationDay = r.u16(), creationYear = r.u16();
    r.skip(2 + 4); // header size, offset to point data
    const numVlr = r.u32();
    const pointFormat = r.u8() & 0x3f; // LASzip sets the top bits to mark compression
    const pointLen = r.u16();
    let pointCount = r.u32(); // legacy 32-bit count
    r.skip(5 * 4); // legacy points-by-return (5 x u32)
    const sx = r.f64(), sy = r.f64(), sz = r.f64();
    const ox = r.f64(), oy = r.f64(), oz = r.f64();
    const maxX = r.f64(), minX = r.f64();
    const maxY = r.f64(), minY = r.f64();
    const maxZ = r.f64(), minZ = r.f64();
    // 1.4 introduced a 64-bit point count at offset 247
    if (verMajor === 1 && verMinor >= 4 && b.length >= 255) {
        try {
            const r2 = new Reader(b, true);
            r2.seek(247);
            const big = Number(r2.u64());
            if (big > 0)
                pointCount = big;
        }
        catch (_) { }
    }
    const fmtHasGps = pointFormat === 1 || pointFormat >= 3;
    const fmtHasRgb = pointFormat === 2 || pointFormat === 3 || pointFormat === 5 || pointFormat === 7 || pointFormat === 8 || pointFormat === 10;
    const out = {
        'Format': ext === 'laz' ? 'LAZ (compressed LAS)' : 'LAS point cloud',
        'LAS version': verMajor + '.' + verMinor,
        'Point format': pointFormat + ' (' + pointLen + ' bytes/point)',
        'Points': pointCount.toLocaleString(),
    };
    if (genSoft)
        out['Generating software'] = genSoft;
    if (systemId)
        out['System ID'] = systemId;
    if (creationYear)
        out['Created'] = 'day ' + creationDay + ', ' + creationYear;
    out['X bounds'] = minX.toFixed(3) + ' .. ' + maxX.toFixed(3);
    out['Y bounds'] = minY.toFixed(3) + ' .. ' + maxY.toFixed(3);
    out['Z bounds'] = minZ.toFixed(3) + ' .. ' + maxZ.toFixed(3);
    out['Scale (x,y,z)'] = [sx, sy, sz].join(', ');
    out['Offset (x,y,z)'] = [ox, oy, oz].join(', ');
    out['GPS time'] = fmtHasGps ? 'yes' : 'no';
    out['RGB colour'] = fmtHasRgb ? 'yes' : 'no';
    out['VLR records'] = numVlr;
    if (ext === 'laz')
        out['Compression'] = 'LASzip (LAZ)';
    return out;
}
// ---------- PCD (Point Cloud Data) ----------
async function parsePcd(file) {
    const text = await readText(file, 8192);
    if (!/(^|\n)\s*(#|VERSION|FIELDS)/i.test(text.slice(0, 200)) && !/POINTS/.test(text))
        return null;
    const line = (kw) => { const m = text.match(new RegExp('^' + kw + '\\s+(.+)$', 'mi')); return m ? m[1].trim() : null; };
    const fields = line('FIELDS');
    const points = line('POINTS');
    if (!fields && !points)
        return null;
    const out = { 'Format': 'PCD (Point Cloud Data)' };
    const version = line('VERSION');
    if (version)
        out['Version'] = version;
    if (fields)
        out['Fields'] = fields;
    const size = line('SIZE');
    if (size)
        out['Field sizes'] = size;
    const type = line('TYPE');
    if (type)
        out['Field types'] = type;
    const width = line('WIDTH'), height = line('HEIGHT');
    if (width || height)
        out['Dimensions'] = (width || '?') + ' x ' + (height || '?');
    if (points)
        out['Points'] = (parseInt(points, 10) || points).toLocaleString();
    const vp = line('VIEWPOINT');
    if (vp)
        out['Viewpoint'] = vp;
    const data = line('DATA');
    if (data)
        out['Data encoding'] = data;
    return out;
}
// ---------- PTS / PTX ASCII point clouds ----------
async function parsePtsPtx(file, ext) {
    const text = await readText(file, SAMPLE);
    const lines = text.split(/\r?\n/);
    let i = 0;
    const nextNonEmpty = () => { while (i < lines.length) {
        const l = lines[i++].trim();
        if (l)
            return l;
    } return null; };
    if (ext === 'ptx') {
        // PTX: cols, rows, then 4 lines scanner position (1x3) + 3x3 axes, then 4x4 transform
        const cols = nextNonEmpty(), rows = nextNonEmpty();
        if (!/^\d+$/.test(cols || '') || !/^\d+$/.test(rows || ''))
            return null;
        // The catalogue names .ptx a Pro Tools session.
        const out = { _app: 'PTX Point Cloud', 'Format': 'PTX point cloud (Leica/Cyclone)' };
        out['Grid'] = cols + ' cols x ' + rows + ' rows';
        out['Declared points'] = (parseInt(cols, 10) * parseInt(rows, 10)).toLocaleString();
        // 4 lines scanner registration (position + 3 axis vectors), then 4 lines matrix
        for (let k = 0; k < 4; k++)
            nextNonEmpty();
        const mat = [];
        for (let k = 0; k < 4; k++) {
            const l = nextNonEmpty();
            if (l)
                mat.push(l);
        }
        if (mat.length === 4 && mat.every((l) => l.split(/\s+/).length === 4)) {
            out['_sections'] = [{ title: 'Registration (4x4 matrix)', node: preBlock(mat.join('\n')) }];
        }
        // first data line column count
        const first = nextNonEmpty();
        if (first)
            out['Columns/point'] = describePtsCols(first.split(/\s+/).length);
        return out;
    }
    // PTS: optional count header then rows of "x y z [intensity] [r g b]"
    const first = nextNonEmpty();
    if (!first)
        return null;
    const out = { 'Format': 'PTS point cloud' };
    let dataLine = first;
    if (/^\d+$/.test(first)) {
        out['Declared points'] = parseInt(first, 10).toLocaleString();
        dataLine = nextNonEmpty();
    }
    if (!dataLine)
        return null;
    const cols = dataLine.split(/\s+/).length;
    out['Columns/point'] = describePtsCols(cols);
    // bbox over sampled lines
    const bb = newBbox();
    let counted = 0;
    const add = (l) => {
        const p = l.trim().split(/\s+/);
        const x = +p[0], y = +p[1], z = +p[2];
        if (isFinite(x) && isFinite(y) && isFinite(z)) {
            bboxAdd(bb, x, y, z);
            counted++;
        }
    };
    add(dataLine);
    for (; i < lines.length; i++)
        add(lines[i]);
    const box = fmtBbox(bb);
    if (box)
        out['Bounding box (sampled)'] = box;
    out['Sampled points'] = counted.toLocaleString() + (file.size > SAMPLE ? ' (first 2 MB)' : '');
    return out;
}
function describePtsCols(n) {
    if (n >= 7)
        return n + ' (XYZ + intensity + RGB)';
    if (n === 6)
        return '6 (XYZ + RGB)';
    if (n === 4)
        return '4 (XYZ + intensity)';
    if (n === 3)
        return '3 (XYZ)';
    return String(n);
}
// ---------- E57 ----------
async function parseE57(file) {
    const b = await readSlice(file, 0, 64);
    if (ascii(b, 0, 8) !== 'ASTM-E57')
        return null;
    const r = new Reader(b, true);
    r.seek(8);
    const verMajor = r.u32(), verMinor = r.u32(); // both u32 (ASTM E2807 header)
    const fileLen = Number(r.u64());
    const xmlOffset = Number(r.u64()); // PHYSICAL offset
    const xmlLength = Number(r.u64()); // LOGICAL length (CRCs excluded)
    const pageSize = Number(r.u64()) || 1024;
    const out = {
        'Format': 'E57 point cloud (ASTM E57)',
        'Version': verMajor + '.' + verMinor,
        'File length': fmtBytes(fileLen),
    };
    // The XML section at the file tail holds scan metadata.
    if (xmlOffset > 0 && xmlLength > 0 && xmlOffset < file.size && pageSize > 4 && pageSize <= 1 << 20) {
        try {
            // Every page ends in a 4-byte CRC, so the logical XML is the physical run
            // with the last 4 bytes of each page (counted from file start) dropped.
            const want = Math.min(xmlLength, 524288);
            const physLen = Math.min(file.size - xmlOffset, (Math.ceil(want / (pageSize - 4)) + 1) * pageSize);
            const phys = new Uint8Array(await file.slice(xmlOffset, xmlOffset + physLen).arrayBuffer());
            const logical = new Uint8Array(want);
            let n = 0;
            for (let i = 0; i < phys.length && n < want; i++) {
                if ((xmlOffset + i) % pageSize < pageSize - 4)
                    logical[n++] = phys[i];
            }
            const xml = new TextDecoder().decode(logical.subarray(0, n));
            // One <vectorChild> per scan; images2D holds vectorChild elements too.
            const data3d = (xml.match(/<data3D\b[\s\S]*?<\/data3D>/i) || [''])[0];
            const scans = (data3d.match(/<vectorChild\b/gi) || []).length;
            const guid = (xml.match(/<guid[^>]*>([^<]+)<\/guid>/i) || [])[1];
            const sensorVendor = (xml.match(/<sensorVendor[^>]*>([^<]+)<\/sensorVendor>/i) || [])[1];
            const sensorModel = (xml.match(/<sensorModel[^>]*>([^<]+)<\/sensorModel>/i) || [])[1];
            const records = Array.from(xml.matchAll(/<points\b[^>]*\brecordCount="(\d+)"/gi)).reduce((a, m) => a + parseInt(m[1], 10), 0);
            const ts = (xml.match(/<dateTimeValue[^>]*>([^<]+)<\/dateTimeValue>/i) || [])[1];
            if (scans)
                out['Scans (data3D)'] = scans;
            if (records)
                out['Total point records'] = records.toLocaleString();
            if (sensorVendor || sensorModel)
                out['Sensor'] = [sensorVendor, sensorModel].filter(Boolean).join(' ');
            if (ts)
                out['Timestamp'] = ts;
            if (guid)
                out['GUID'] = guid;
        }
        catch (_) { }
    }
    return out;
}
// ---------- IFCZIP (IFC / STEP text in a ZIP) ----------
function parseIfcText(text) {
    const out = { 'Format': 'IFC (Industry Foundation Classes)' };
    const schema = (text.match(/FILE_SCHEMA\s*\(\s*\(\s*'([^']+)'/i) || [])[1];
    if (schema)
        out['Schema'] = schema;
    const nameM = text.match(/FILE_NAME\s*\(([\s\S]*?)\)\s*;/i);
    if (nameM) {
        const parts = nameM[1].split(',').map((s) => s.trim().replace(/^'|'$/g, ''));
        if (parts[0])
            out['File name'] = parts[0];
        if (parts[1])
            out['Timestamp'] = parts[1];
        const app = (nameM[1].match(/'([^']*(?:Revit|ArchiCAD|Tekla|Allplan|Bentley|IfcOpenShell|BlenderBIM)[^']*)'/i) || [])[1];
        if (app)
            out['Application'] = app;
    }
    const count = (e) => (text.match(new RegExp('=\\s*' + e + '\\(', 'gi')) || []).length;
    out['IfcWall'] = count('IFCWALL');
    out['IfcDoor'] = count('IFCDOOR');
    out['IfcWindow'] = count('IFCWINDOW');
    out['IfcSpace'] = count('IFCSPACE');
    out['IfcBuildingStorey'] = count('IFCBUILDINGSTOREY');
    return out;
}
async function parseIfcZip(file) {
    let zip;
    try {
        zip = await openZip(file);
    }
    catch (_) {
        return null;
    }
    const name = zip.names().find((n) => /\.ifc$/i.test(n));
    if (!name)
        return null;
    const text = await zip.text(name);
    if (!text)
        return null;
    const out = parseIfcText(text);
    out['Format'] = 'IFCZIP (compressed IFC)';
    out['Inner file'] = name;
    return out;
}
// ---------- VRM (glTF + VRM extension) ----------
async function parseVrm(file) {
    // VRM is a GLB; the JSON chunk holds the VRM extension.
    const b = await readSlice(file, 0, 4 * 1024 * 1024);
    if (ascii(b, 0, 4) !== 'glTF')
        return null;
    const r = new Reader(b, true);
    r.seek(12);
    let json = null;
    try {
        while (r.remaining() >= 8) {
            const len = r.u32();
            const type = r.u32();
            if (type === 0x4E4F534A) { // 'JSON'
                json = utf8(r.bytes_(len));
                break;
            }
            r.skip(len);
        }
    }
    catch (_) { }
    if (!json)
        return null;
    let j;
    try {
        j = JSON.parse(json);
    }
    catch (_) {
        return null;
    }
    const ext = (j.extensions && (j.extensions.VRM || j.extensions.VRMC_vrm)) || null;
    const out = { 'Format': 'VRM avatar (glTF)' };
    if (j.asset && j.asset.generator)
        out['Generator'] = j.asset.generator;
    const meta = ext && (ext.meta || ext);
    if (meta) {
        const title = meta.title || meta.name;
        if (title)
            out['Title'] = title;
        const author = meta.author || (Array.isArray(meta.authors) ? meta.authors.join(', ') : null);
        if (author)
            out['Author'] = author;
        const license = meta.licenseName || meta.licenseUrl || meta.commercialUssageName || meta.avatarPermission;
        if (license)
            out['License'] = String(license);
        out['VRM spec'] = j.extensions && j.extensions.VRMC_vrm ? '1.0' : '0.x';
    }
    // VRM 0.x lists the bones in an array, 1.0 in an object keyed by bone name.
    const hb = ext && ext.humanoid && ext.humanoid.humanBones;
    if (hb)
        out['Humanoid bones'] = Object.keys(hb).length;
    const bs = ext && (ext.blendShapeMaster || ext.expressions || ext.blendShape);
    if (bs && bs.blendShapeGroups)
        out['Blendshapes'] = bs.blendShapeGroups.length;
    else if (bs && bs.preset)
        out['Blendshapes'] = Object.keys(bs.preset).length;
    out['Meshes'] = (j.meshes || []).length;
    out['Materials'] = (j.materials || []).length;
    out['Textures'] = (j.textures || []).length;
    return out;
}
// ---------- JT (Jupiter Tessellation) ----------
async function parseJt(file) {
    const b = await readSlice(file, 0, 80);
    // Version header is an 80-byte ASCII string starting with "Version"
    const hdr = latin1(b.subarray(0, 80));
    if (!/^Version\s/i.test(hdr))
        return null;
    const out = { 'Format': 'JT (Jupiter Tessellation)' };
    const ver = (hdr.match(/^Version\s+([\d.]+)/i) || [])[1];
    if (ver)
        out['JT version'] = ver;
    out['Version header'] = hdr.replace(/\0+/g, '').trim().slice(0, 80);
    // After the 80-byte version string: byte order u8 @80 (0 = little-endian),
    // empty field i32 @81, TOC offset @85 (i32 before JT 10, u64 from JT 10), then
    // the LSG segment GUID.
    try {
        const tb = new Uint8Array(await file.slice(80, 96).arrayBuffer());
        const le = tb[0] === 0;
        const tr = new Reader(tb, le);
        tr.seek(5);
        const major = parseInt(ver || '0', 10);
        const tocOffset = major >= 10 ? Number(tr.u64()) : tr.i32();
        if (tocOffset > 0 && tocOffset < file.size) {
            const cb = new Uint8Array(await file.slice(tocOffset, tocOffset + 4).arrayBuffer());
            const cr = new Reader(cb, le);
            const entryCount = cr.u32();
            if (entryCount > 0 && entryCount < 1e6)
                out['TOC segments'] = entryCount;
        }
    }
    catch (_) { }
    out['Note'] = 'Siemens NX / Teamcenter tessellated 3D';
    return out;
}
// ---------- PTC Creo / Pro/ENGINEER (.prt / .asm) ----------
// A plain-text "#UGC:2 PART ..." header of "#- KEY value \" records, a
// "#<product> TM <release> (c) ... M020" banner (release + build datecode),
// then a "#UGC_TOC" table of "name offset length ..." lines padded with '#'.
// The sections themselves are PTC's undocumented binary serialisation.
// Siemens NX also uses .prt but is not "#UGC" - return null and let the
// generic OLE/magic handling take it.
async function parseCreo(file) {
    const text = await readText(file, 16384);
    const m = text.match(/^#UGC:\d+\s+(\w+)/);
    if (!m)
        return null;
    const out = { 'Format': 'PTC Creo / Pro/ENGINEER model', 'Model type': m[1][0] + m[1].slice(1).toLowerCase() };
    const banner = text.match(/^#(.+?)\s+\(c\)[^\n]*?\b(M\d{3})?\s*$/m);
    if (banner) {
        out['Written by'] = banner[1].replace(/\s+TM\s+/, ' ').replace(/\s+/g, ' ').trim();
        if (banner[2])
            out['Build datecode'] = banner[2];
    }
    // Creo names cannot contain spaces; an empty record is just padding + '\'.
    const name = ((text.match(/^#- CMNM (\d{3}[^\s\\]+)/m) || [])[1] || '').slice(3); // length-prefixed, e.g. "011part.prt"
    if (name)
        out['Model name'] = name;
    const mach = ((text.match(/^#- MACH ([^\s\\]+)/m) || [])[1] || '').replace(/^_/, '');
    if (mach)
        out['Saved on'] = mach;
    const toc = [...text.matchAll(/^([A-Za-z][\w:#]*) ([0-9a-f]+) ([0-9a-f]+) [0-9a-f]+ \d+ /gm)];
    if (toc.length) {
        out['Sections'] = toc.length;
        const w = Math.max(...toc.map(t => t[1].length));
        out._sections = [{ title: 'Sections (' + toc.length + ')', node: preBlock(toc.map(t => t[1].padEnd(w + 2) + fmtBytes(parseInt(t[3], 16))).join('\n')) }];
    }
    // The unit system is spelled out as text inside the binary sections.
    const body = latin1(await readSlice(file, 0, SCAN_SMALL));
    const units = body.match(/\b([A-Za-z]+ [A-Za-z]+ Second) \((\w+)\)/);
    if (units)
        out['Units'] = units[1] + ' (' + units[2] + ')';
    out['Note'] = 'Header and section table only - the geometry is stored in PTC\'s undocumented binary format. Export STEP from Creo to view the model.';
    return out;
}
// ---------- Gaussian splats: .splat / .spz ----------
async function parseSplat(file) {
    // Antimatter15 .splat: packed 32-byte records (pos f32x3, scale f32x3, rgba u8x4, rot u8x4)
    if (file.size % 32 !== 0)
        return { 'Format': 'Gaussian splat (.splat)', 'Note': 'size not a multiple of 32 - non-standard layout', 'File size': fmtBytes(file.size) };
    const count = file.size / 32;
    const out = {
        'Format': 'Gaussian splat (.splat)',
        'Splats': count.toLocaleString(),
        'Record size': '32 bytes',
    };
    // bbox from sampled positions (first 3 f32 of each record)
    try {
        const n = Math.min(count, 200000);
        const b = new Uint8Array(await file.slice(0, n * 32).arrayBuffer());
        const r = new Reader(b, true);
        const bb = newBbox();
        for (let k = 0; k < n; k++) {
            const x = r.f32(), y = r.f32(), z = r.f32();
            r.skip(32 - 12);
            if (isFinite(x) && isFinite(y) && isFinite(z))
                bboxAdd(bb, x, y, z);
        }
        const box = fmtBbox(bb);
        if (box)
            out['Bounding box' + (n < count ? ' (sampled)' : '')] = box;
    }
    catch (_) { }
    return out;
}
async function parseSpz(file) {
    const raw = await readSlice(file, 0, 64);
    let b = raw;
    // SPZ payload is gzip-compressed.
    // Only the 16-byte header is needed: stream-inflate the prefix, never the file.
    if (raw[0] === 0x1F && raw[1] === 0x8B) {
        const inf = await gunzip(file, 64, { partial: true });
        if (inf)
            b = inf;
    }
    // header: magic 'NGSP', version u32, numPoints u32, shDegree u8, ...
    const r = new Reader(b, true);
    if (r.ascii(4) !== 'NGSP')
        return null;
    const version = r.u32();
    const numPoints = r.u32();
    const shDegree = r.u8();
    const fractionalBits = r.u8();
    const flags = r.u8();
    return {
        'Format': 'SPZ (compressed Gaussian splat)',
        'Version': version,
        'Splats': (numPoints >>> 0).toLocaleString(),
        'SH degree': shDegree,
        'Fractional bits': fractionalBits,
        'Antialiased': (flags & 0x1) ? 'yes' : 'no',
        'Note': 'Niantic / Scaniverse compressed 3DGS',
    };
}
// ---------- Draco compressed mesh (.drc) ----------
async function parseDraco(file) {
    // Header: 'DRACO' magic, major u8, minor u8, encoderType u8, encoderMethod u8,
    //         flags u16 (all big-endian).
    const b = await readSlice(file, 0, 16);
    if (ascii(b, 0, 5) !== 'DRACO')
        return null;
    const r = new Reader(b, false);
    r.seek(5);
    const major = r.u8(), minor = r.u8();
    const encoderType = r.u8();
    const encoderMethod = r.u8();
    const out = {
        'Format': 'Draco compressed mesh',
        'Draco version': major + '.' + minor,
    };
    out['Geometry type'] = encoderType === 0 ? 'point cloud' : encoderType === 1 ? 'triangular mesh' : 'type ' + encoderType;
    if (encoderType === 1)
        out['Method'] = encoderMethod === 0 ? 'sequential' : encoderMethod === 1 ? 'edgebreaker' : 'method ' + encoderMethod;
    out['File size'] = fmtBytes(file.size);
    out['Note'] = 'Google Draco geometry compression (glTF / web). Full attribute decode needs the Draco library.';
    return out;
}
// ---------- DirectX model (.x - text 'xof ' or binary) ----------
async function parseDirectX(file) {
    const b = await readSlice(file, 0, SAMPLE);
    if (ascii(b, 0, 4) !== 'xof ')
        return null;
    // 16-byte header: 'xof ', 4-byte version (e.g. '0303'), 4-byte format
    // ('txt ', 'bin ', 'tzip', 'bzip'), 4-byte float size ('0032'/'0064').
    const hdr = latin1(b.subarray(0, 16));
    const verMaj = hdr.slice(4, 6), verMin = hdr.slice(6, 8);
    const format = hdr.slice(8, 12).trim();
    const floatBits = hdr.slice(12, 16);
    const fmtMap = { txt: 'text', bin: 'binary', tzip: 'compressed text', bzip: 'compressed binary' };
    const out = {
        'Format': 'DirectX model (.x)',
        'Version': verMaj + '.' + verMin,
        'Encoding': (fmtMap[format] || format) + (/^\d+$/.test(floatBits) ? ' (' + parseInt(floatBits, 10) + '-bit floats)' : ''),
    };
    if (format === 'txt') {
        const text = latin1(b);
        out['Meshes'] = (text.match(/\bMesh\b/g) || []).length;
        out['Frames'] = (text.match(/\bFrame\b/g) || []).length;
        out['Materials'] = (text.match(/\bMaterial\b/g) || []).length;
        const anims = (text.match(/\bAnimationSet\b/g) || []).length;
        if (anims)
            out['Animation sets'] = anims;
        if (file.size > SAMPLE)
            out['Note'] = 'counts from first 2 MB';
    }
    else {
        out['Note'] = 'binary token stream - counts need full token decode';
    }
    return out;
}
// ---------- Qubicle Binary (.qb) ----------
async function parseQb(file) {
    // Header: version u32 (e.g. 0x01010000), colorFormat u32, zAxisOrientation u32,
    //         compressed u32, visibilityMaskEncoded u32, numMatrices u32. Then per
    //         matrix: nameLen u8, name, sizeX/Y/Z u32, posX/Y/Z i32, voxel data.
    const b = await readSlice(file, 0, 256 * 1024);
    const r = new Reader(b, true);
    const verBytes = b.subarray(0, 4);
    const version = verBytes[0] + '.' + verBytes[1] + '.' + verBytes[2] + '.' + verBytes[3];
    r.skip(4);
    const colorFormat = r.u32();
    const zOrient = r.u32();
    const compressed = r.u32();
    r.u32(); // visibilityMaskEncoded
    const numMatrices = r.u32();
    if (numMatrices === 0 || numMatrices > 100000)
        return null;
    const out = {
        'Format': 'Qubicle Binary (voxel)',
        'Version': version,
        'Colour format': colorFormat === 0 ? 'RGBA' : 'BGRA',
        'Z-axis orientation': zOrient === 0 ? 'left-handed' : 'right-handed',
        'Compression': compressed ? 'RLE' : 'none',
        'Matrices': numMatrices,
    };
    // Read matrix names + dimensions (only safe to walk when uncompressed; for the
    // header summary we just read names/dims which precede voxel data either way).
    const names = [];
    let totalVoxels = 0;
    try {
        for (let i = 0; i < numMatrices && r.remaining() > 16; i++) {
            const nameLen = r.u8();
            if (nameLen > r.remaining())
                break;
            const name = r.ascii(nameLen);
            const sx = r.u32(), sy = r.u32(), sz = r.u32();
            r.skip(12); // posX/Y/Z (i32 each)
            names.push(name + ' (' + sx + 'x' + sy + 'x' + sz + ')');
            totalVoxels += sx * sy * sz;
            if (compressed)
                break; // can't skip RLE voxel data cheaply
            const voxBytes = sx * sy * sz * 4;
            if (voxBytes > r.remaining())
                break;
            r.skip(voxBytes);
        }
    }
    catch (_) { }
    if (names.length)
        out['Matrix list'] = names.slice(0, 8).join(', ') + (names.length > 8 ? ', ...' : '');
    if (!compressed && totalVoxels)
        out['Grid voxels'] = totalVoxels.toLocaleString();
    return out;
}
// ---------- ksplat (block-compressed Gaussian splat) ----------
async function parseKsplat(file) {
    // GaussianSplats3D / SuperSplat .ksplat: 4096-byte header. Common layout has a
    // version major/minor near the start and a max-section-count; section headers
    // follow. Layout has changed across versions, so we identify + read conservatively.
    const b = await readSlice(file, 0, 8192);
    const r = new Reader(b, true);
    const versionMajor = r.u8();
    const versionMinor = r.u8();
    // Plausibility: versions are small.
    if (versionMajor > 20)
        return null;
    const out = {
        'Format': 'KSplat (block-compressed Gaussian splat)',
        'Version': versionMajor + '.' + versionMinor,
        'File size': fmtBytes(file.size),
        'Note': 'GaussianSplats3D / SuperSplat compressed 3DGS. Splat counts live in per-section headers; full decode needs the loader.',
    };
    return out;
}
// ---------- Universal 3D (.u3d, ECMA-363) ----------
async function parseU3d(file) {
    // First block is the File Header block: blockType u32 = 0x00443355, then dataSize
    // u32, metaDataSize u32, then version i16 (major), i16 (minor), profile u32.
    const b = await readSlice(file, 0, 64);
    const r = new Reader(b, true);
    const blockType = r.u32();
    if (blockType !== 0x00443355)
        return null; // 'U3D\0' file-header marker
    const dataSize = r.u32();
    r.u32(); // metaDataSize
    const verMajor = r.i16(), verMinor = r.i16();
    const profile = r.u32();
    const profiles = []; // ECMA-363 9.4.1.3: 0 = base profile
    if (profile & 0x2)
        profiles.push('extensible');
    if (profile & 0x4)
        profiles.push('no compression');
    if (profile & 0x8)
        profiles.push('defined units');
    const out = {
        'Format': 'Universal 3D (ECMA-363)',
        'Version': verMajor + (verMinor ? '.' + verMinor : ''),
        'Header data size': dataSize,
    };
    if (profiles.length)
        out['Profile flags'] = profiles.join(', ');
    out['Note'] = 'U3D scene (3D PDF). Mesh/node counts need full block-stream decode.';
    return out;
}
// ---------- 3DXML (Dassault, ZIP/XML) ----------
async function parse3dxml(file) {
    let zip;
    try {
        zip = await openZip(file);
    }
    catch (_) {
        return null;
    }
    const names = zip.names();
    // The root document, or the manifest when there is none.
    let xml = null, used = null;
    for (const cand of [names.find((n) => /\.3dxml$/i.test(n)), names.find((n) => /Manifest\.xml$/i.test(n))]) {
        if (!cand)
            continue;
        try {
            const t = await zip.text(cand);
            if (t && /<\w/.test(t)) {
                xml = t;
                used = cand;
                break;
            }
        }
        catch (_) { }
    }
    if (!xml)
        return null;
    const out = { 'Format': '3DXML (Dassault)' };
    if (used)
        out['Root document'] = used;
    const app = (xml.match(/<Application[^>]*>([^<]+)<\/Application>/i) || [])[1] ||
        (xml.match(/applicationName="([^"]+)"/i) || [])[1];
    if (app)
        out['Application'] = app;
    const ver = (xml.match(/SchemaVersion="([^"]+)"/i) || [])[1] || (xml.match(/<Schema[^>]*version="([^"]+)"/i) || [])[1];
    if (ver)
        out['Schema version'] = ver;
    const refs = (xml.match(/<Reference3D\b/gi) || []).length;
    const instances = (xml.match(/<Instance3D\b/gi) || []).length;
    const reps = (xml.match(/<ReferenceRep\b/gi) || []).length;
    if (refs)
        out['Product references'] = refs;
    if (instances)
        out['Instances'] = instances;
    if (reps)
        out['Representations'] = reps;
    const reps3d = names.filter((n) => /\.3DRep$/i.test(n)).length;
    if (reps3d)
        out['3DRep parts'] = reps3d;
    out['Members'] = names.filter((n) => !/\/$/.test(n)).length;
    return out;
}
// ---------- Wings3D (.wings - Erlang term binary, gzipped) ----------
async function parseWings(file) {
    const raw = await readSlice(file, 0, 1024 * 1024);
    // File starts with the ASCII tag '#!WINGS-1.0\r\n' then a gzip stream of an
    // Erlang external term (which itself begins with 0x83).
    const tag = latin1(raw.subarray(0, 16));
    if (!/^#!WINGS/i.test(tag))
        return null;
    const out = { 'Format': 'Wings3D model' };
    const verM = tag.match(/^#!WINGS-([\d.]+)/i);
    if (verM)
        out['File tag version'] = verM[1];
    // Locate the gzip stream after the tag and inflate.
    let gzStart = -1;
    for (let i = 0; i < raw.length - 1; i++) {
        if (raw[i] === 0x1f && raw[i + 1] === 0x8b) {
            gzStart = i;
            break;
        }
    }
    if (gzStart >= 0) {
        try {
            // Stream-inflate from the file (never read it whole) and stop at
            // SCAN_SMALL of output: the counts below are approximate either way.
            const inf = await gunzip(file.slice(gzStart), SCAN_SMALL, { partial: true });
            if (inf && inf.length) {
                const text = latin1(inf);
                // Erlang term holds shape/material atoms; count object/material markers.
                const objects = (text.match(/\bobject_mode\b/g) || []).length || (text.match(/\bwe\b/g) || []).length;
                const mats = (text.match(/\bdiffuse\b/g) || []).length;
                if (objects)
                    out['Objects (approx)'] = objects;
                if (mats)
                    out['Material refs (approx)'] = mats;
            }
        }
        catch (_) { }
    }
    out['Note'] = 'Wings3D subdivision model (gzipped Erlang term). Exact counts need a term decoder.';
    return out;
}
// ---------- Autodesk Revit (.rvt/.rfa/.rte/.rft - OLE/CFBF) ----------
const REVIT_KIND = { rvt: 'Revit project', rfa: 'Revit family', rte: 'Revit project template', rft: 'Revit family template' };
async function parseRevit(file, ext) {
    let cfbf;
    try {
        cfbf = await openCfbf(file);
    }
    catch (_) {
        cfbf = null;
    }
    if (!cfbf)
        return null;
    const out = { 'Format': REVIT_KIND[ext] || 'Autodesk Revit document' };
    // BasicFileInfo stream holds a UTF-16 blob with the Revit build/version string.
    let bytes = null;
    try {
        bytes = cfbf.readStream((c) => /BasicFileInfo/i.test(c.name));
    }
    catch (_) { }
    if (bytes && bytes.length) {
        const txt = utf16(bytes, true).replace(/\x00/g, '');
        const build = (txt.match(/Revit Build:\s*([^\r\n]+)/i) || [])[1];
        if (build)
            out['Revit build'] = build.trim();
        const ver = (txt.match(/Version Name:\s*([^\r\n]+)/i) || [])[1] ||
            (txt.match(/Autodesk Revit\s+([0-9]{4}[^\r\n]*)/i) || [])[1] ||
            (txt.match(/Format:\s*([0-9]{4})/i) || [])[1];
        if (ver)
            out['Version'] = ver.trim();
        const central = /Central Model Path:\s*(\S+)/i.exec(txt);
        if (central && central[1])
            out['Central model'] = central[1].trim();
        if (/IsSingleUserCloudModel|IsLocal/i.test(txt)) {
            const wsm = /Worksharing:\s*([^\r\n]+)/i.exec(txt);
            if (wsm)
                out['Worksharing'] = wsm[1].trim();
        }
    }
    out['OLE streams'] = cfbf.entries.filter((e) => e.type === 2).length;
    if (!out['Version'] && !out['Revit build'])
        out['Note'] = 'Autodesk Revit OLE2 document - version blob not located.';
    return out;
}
// ---------- Solid Edge (.par/.psm/.pwd - OLE/CFBF) ----------
const SE_KIND = { par: 'Solid Edge Part', psm: 'Solid Edge Sheet Metal', pwd: 'Solid Edge Weldment' };
async function parseSolidEdge(file, ext) {
    let cfbf;
    try {
        cfbf = await openCfbf(file);
    }
    catch (_) {
        cfbf = null;
    }
    if (!cfbf)
        return null;
    const out = { 'Format': SE_KIND[ext] || 'Solid Edge document' };
    // SummaryInformation / document streams carry the application + version.
    let ver = null;
    try {
        const si = cfbf.readStream((c) => /SummaryInformation/i.test(c.name));
        if (si) {
            const txt = latin1(si);
            const m = txt.match(/Solid Edge[^\d]*([\d.]+)/i) || txt.match(/Version[^\d]*([\d.]+)/i);
            if (m)
                ver = m[1];
        }
    }
    catch (_) { }
    if (ver)
        out['Solid Edge version'] = ver;
    out['OLE streams'] = cfbf.entries.filter((e) => e.type === 2).length;
    out['Note'] = 'Siemens Solid Edge OLE2 document - identification only.';
    return out;
}
// ---------- legacy Visio binary (.vsd - OLE/CFBF) ----------
async function parseVsd(file) {
    let cfbf;
    try {
        cfbf = await openCfbf(file);
    }
    catch (_) {
        cfbf = null;
    }
    if (!cfbf)
        return null;
    const out = { 'Format': 'Visio Drawing (legacy binary)' };
    const names = cfbf.entries.map((e) => e.name);
    const visio = names.some((n) => /VisioDocument/i.test(n));
    if (!visio)
        return null;
    out['Container'] = 'OLE2 compound (VisioDocument stream)';
    out['OLE streams'] = cfbf.entries.filter((e) => e.type === 2).length;
    out['Note'] = 'Pre-2013 binary Visio. Use .vsdx for full page/metadata extraction.';
    return out;
}
// ---------- Autodesk Navisworks (.nwd/.nwf/.nwc) ----------
const NW_KIND = { nwd: 'published model', nwf: 'aggregated file set', nwc: 'cache file' };
async function parseNavisworks(file, ext) {
    const b = await readSlice(file, 0, 256);
    const text = latin1(b);
    const out = { 'Format': 'Autodesk Navisworks (' + NW_KIND[ext] + ')' };
    const verM = text.match(/Navisworks[^0-9]*([0-9]{1,4}(?:\.[0-9]+)?)/i);
    if (verM)
        out['Navisworks version'] = verM[1];
    out['Note'] = 'Proprietary container - identification only.';
    return out;
}
// ---------- CATIA V4 (.model/.exp/.dlv/.session) ----------
async function parseCatiaV4(file, ext) {
    const b = await readSlice(file, 0, 512);
    const text = latin1(b);
    // CATIA V4 files carry a 'CATIA' / 'V4' signature in the leading record.
    if (!/CATIA/i.test(text))
        return null;
    const out = { 'Format': 'CATIA V4 ' + ext.toUpperCase() };
    const verM = text.match(/V4[^0-9]*([0-9]+(?:\.[0-9]+)?)/i) || text.match(/RELEASE[^0-9]*([0-9.]+)/i);
    if (verM)
        out['Version'] = verM[1];
    out['Note'] = 'Dassault CATIA V4 legacy geometry - identification only.';
    return out;
}
// ---------- Raise3D ideaMaker (.idea project / exported profile) ----------
// ideaMaker (Raise3D's slicer) writes a short ASCII signature, then a proprietary
// compressed/encrypted body. Two flavours turn up: a full sliced project
// ("IDEA - MAKER") and an exported printer/filament profile ("IEDA - PROFILE" -
// the transposed letters are genuinely how the bytes read). The body isn't
// documented, so we identify the file and read the signature only. Shared by the
// `.idea` extension and, via a magic sniff in app.js, profile exports saved as
// a bare `.bin`.
function parseIdeaMaker(c) {
    const b = c.head;
    const sig = ascii(b, 0, 14);
    let format, app, signature;
    if (sig.startsWith('IDEA - MAKER')) {
        format = 'ideaMaker project';
        app = 'Raise3D ideaMaker project';
        signature = 'IDEA - MAKER';
    }
    else if (sig.startsWith('IEDA - PROFILE')) {
        format = 'ideaMaker print profile';
        app = 'Raise3D ideaMaker print profile';
        signature = 'IEDA - PROFILE';
    }
    else {
        return null;
    }
    return {
        _app: app,
        'Format': format,
        'Slicer': 'Raise3D ideaMaker',
        'Signature': signature,
        'Note': 'ideaMaker stores its ' + (format === 'ideaMaker project'
            ? 'sliced project (models, supports and print settings)'
            : 'exported printer / filament profile')
            + ' in a proprietary compressed binary after this header, so only the signature is read here.',
    };
}
// ---------- identification-only (rare AND hard) ----------
async function parseAbc(file) {
    const b = await readSlice(file, 0, 16);
    // Ogawa: 'Ogawa' magic; HDF5: \x89HDF
    let variant = 'unknown';
    if (ascii(b, 0, 5) === 'Ogawa')
        variant = 'Ogawa';
    else if (b[0] === 0x89 && ascii(b, 1, 3) === 'HDF')
        variant = 'HDF5 (legacy)';
    return {
        'Format': 'Alembic (ABC)',
        'Container': variant,
        'Note': 'Animated 3D cache (Maya/Houdini). Full hierarchy decode needs the Alembic library.',
    };
}
function parseVdb(b) {
    if (ascii(b, 0, 4) !== ' BDV')
        return null; // 'VDB ' as a little-endian integer
    return {
        'Format': 'OpenVDB',
        'Note': 'Sparse volumetric grids (Houdini/Blender). Grid metadata decode needs the OpenVDB library.',
    };
}
// ---------- Graphisoft ArchiCAD (.pln / .pla - "ROF FDB" container) ----------
// ArchiCAD 17 and newer write the 8-byte magic "ROF FDB "; older versions begin
// with "MM", "WW" or "mm". The model body is a proprietary Graphisoft database, so
// this is header identification only.
const ARCHICAD_KIND = { pln: 'solo project', pla: 'archive project' };
async function parseArchicad(file, ext) {
    const b = await readSlice(file, 0, 4096);
    if (b.length < 8)
        return null;
    const NEW = [0x52, 0x4F, 0x46, 0x20, 0x46, 0x44, 0x42, 0x20]; // "ROF FDB "
    const isNew = NEW.every((c, i) => b[i] === c);
    const c0 = b[0], c1 = b[1];
    const isOld = (c0 === 0x4D && c1 === 0x4D) || (c0 === 0x57 && c1 === 0x57) || (c0 === 0x6D && c1 === 0x6D);
    if (!isNew && !isOld)
        return null;
    return {
        'Format': 'Graphisoft ArchiCAD ' + (ARCHICAD_KIND[ext] || 'project'),
        'Container': isNew
            ? '"ROF FDB" header (ArchiCAD 17 and newer)'
            : '"' + ascii(b, 0, 2) + '" header (ArchiCAD 16 and older)',
        'Note': 'ArchiCAD BIM project, identified from its header. The model body is in a proprietary Graphisoft format, so it is not rendered.',
    };
}
// ---------- dispatch ----------
export const PARSERS = {
    idea: (c) => parseIdeaMaker(c),
    // mesh / scene formats
    vox: (c) => parseVox(c.file),
    dae: (c) => parseDae(c.file),
    zae: (c) => parseZae(c.file),
    usdc: (c) => parseUsdc(c.file),
    x3d: (c) => parseX3d(c.file, c.ext),
    x3dv: (c) => parseX3d(c.file, c.ext),
    wrl: (c) => parseX3d(c.file, c.ext),
    vrml: (c) => parseX3d(c.file, c.ext),
    lwo: (c) => parseLwo(c.file, c.ext),
    lws: (c) => parseLwo(c.file, c.ext),
    drawio: (c) => parseDrawio(c.file),
    dio: (c) => parseDrawio(c.file),
    md2: (c) => parseQuakeModel(c.file),
    md3: (c) => parseQuakeModel(c.file),
    mdl: (c) => parseQuakeModel(c.file),
    vrm: (c) => parseVrm(c.file),
    jt: (c) => parseJt(c.file),
    prt: (c) => parseCreo(c.file),
    asm: (c) => parseCreo(c.file),
    // point clouds
    las: (c) => parseLas(c.file, c.ext),
    laz: (c) => parseLas(c.file, c.ext),
    pcd: (c) => parsePcd(c.file),
    pts: (c) => parsePtsPtx(c.file, c.ext),
    ptx: (c) => parsePtsPtx(c.file, c.ext),
    e57: (c) => parseE57(c.file),
    // BIM / CAD exchange
    ifczip: (c) => parseIfcZip(c.file),
    // Gaussian splats
    splat: (c) => parseSplat(c.file),
    spz: (c) => parseSpz(c.file),
    ksplat: (c) => parseKsplat(c.file),
    // compressed / exchange mesh
    drc: (c) => parseDraco(c.file),
    x: (c) => parseDirectX(c.file),
    qb: (c) => parseQb(c.file),
    u3d: (c) => parseU3d(c.file),
    '3dxml': (c) => parse3dxml(c.file),
    wings: (c) => parseWings(c.file),
    // Graphisoft ArchiCAD (.pln/.pla - "ROF FDB" container)
    pln: (c) => parseArchicad(c.file, c.ext),
    pla: (c) => parseArchicad(c.file, c.ext),
    // Autodesk Revit (OLE/CFBF)
    rvt: (c) => parseRevit(c.file, c.ext),
    rfa: (c) => parseRevit(c.file, c.ext),
    rte: (c) => parseRevit(c.file, c.ext),
    rft: (c) => parseRevit(c.file, c.ext),
    // Siemens Solid Edge (OLE/CFBF)
    par: (c) => parseSolidEdge(c.file, c.ext),
    psm: (c) => parseSolidEdge(c.file, c.ext),
    pwd: (c) => parseSolidEdge(c.file, c.ext),
    // legacy Visio binary (OLE/CFBF)
    vsd: (c) => parseVsd(c.file),
    // Autodesk Navisworks
    nwd: (c) => parseNavisworks(c.file, c.ext),
    nwf: (c) => parseNavisworks(c.file, c.ext),
    nwc: (c) => parseNavisworks(c.file, c.ext),
    // CATIA V4 legacy
    model: (c) => parseCatiaV4(c.file, c.ext),
    exp: (c) => parseCatiaV4(c.file, c.ext),
    dlv: (c) => parseCatiaV4(c.file, c.ext),
    session: (c) => parseCatiaV4(c.file, c.ext),
    // identification-only (rare AND hard)
    abc: (c) => parseAbc(c.file),
    vdb: (c) => parseVdb(c.head),
    prc: ident('PRC (3D PDF)', 'Adobe/ISO 3D PDF stream. Tessellation/B-rep decode needs a dedicated PRC reader.'),
    fls: ident('FARO scan (FLS)', 'FARO laser-scan project. Proprietary binary - identification only.'),
    fws: ident('FARO workspace (FWS)', 'FARO scan workspace. Proprietary binary - identification only.'),
    cl3: ident('FARO scan (CL3)', 'FARO Scene point cloud. Proprietary binary - identification only.'),
    clr: ident('FARO scan (CLR)', 'FARO Scene compressed point cloud. Proprietary binary - identification only.'),
    tzf: ident('Trimble scan (TZF)', 'Trimble RealWorks scan. Proprietary binary - identification only.'),
};
//# sourceMappingURL=parsers-threed.js.map