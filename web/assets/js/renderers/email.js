/* Analyser - email message viewer (.eml / .emlx / .mbox)
   ============================================================================
   RFC 822 / MIME messages. .eml is the raw message; .emlx (Apple Mail) prefixes
   a byte-count line and appends a plist trailer; .mbox concatenates many
   messages, each starting with a "From " separator line.

   We parse the headers (unfolding continuation lines, decoding RFC 2047 encoded
   words), walk the MIME tree to find the displayable body (preferring text/html,
   sanitised, else text/plain), and list attachments. Sender authentication
   (SPF / DKIM / DMARC) is surfaced from the Authentication-Results header. No
   network fetches and no scripts ever run - the HTML body is sanitised the same
   way the MHTML viewer sanitises saved web pages.
   ============================================================================ */
import { el, row, buildReadout, fmtBytes, rowHelp, integrityCard, errorCard } from '../core/util.js';
import { MBOX_SCAN_CHUNK } from '../core/limits.js';
// The HTML rules, shared with the MHTML, EPUB and SVG viewers: no scripts, styles,
// network or handlers survive.
import { sanitizeHtml } from '../core/sanitize.js';
// ---------- bytes ----------
// A message is held as a "byte string" - one character for each byte - because each
// part names its own charset, which can only be applied to the bytes as they were.
async function byteText(blob) {
    let b = new Uint8Array(await blob.arrayBuffer());
    // Saved as UTF-16 (it starts with a byte-order mark): no part's charset describes that.
    if ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff))
        b = new TextEncoder().encode(new TextDecoder(b[0] === 0xff ? 'utf-16le' : 'utf-16be').decode(b));
    const out = [];
    for (let i = 0; i < b.length; i += 0x8000)
        out.push(String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)));
    return out.join('');
}
const bytesOf = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
// ---------- header parsing ----------
function splitHeaderBody(text) {
    const i = text.search(/\r?\n\r?\n/);
    if (i < 0)
        return { head: text, body: '' };
    const m = /\r?\n\r?\n/.exec(text.slice(i));
    return { head: text.slice(0, i), body: text.slice(i + m[0].length) };
}
function parseHeaders(head) {
    const map = Object.create(null); // lowercased name -> array of values
    const lines = decodeCharset(bytesOf(head), '').replace(/\r\n/g, '\n').split('\n');
    let cur = null;
    for (const ln of lines) {
        if (/^[ \t]/.test(ln) && cur) {
            cur.v += ' ' + ln.trim();
            continue;
        }
        const c = ln.indexOf(':');
        if (c < 0)
            continue;
        const name = ln.slice(0, c).trim().toLowerCase();
        cur = { v: ln.slice(c + 1).trim() };
        (map[name] || (map[name] = [])).push(cur);
    }
    const out = Object.create(null);
    for (const k in map)
        out[k] = map[k].map((x) => x.v);
    return out;
}
const h1 = (hdrs, name) => (hdrs[name] && hdrs[name][0]) || '';
// Decode bytes in the charset a header or part declares. TextDecoder knows the
// WHATWG label set (windows-1251, koi8-r, shift_jis, gb2312, iso-2022-jp, ...),
// so Cyrillic or Japanese mail no longer comes out as Latin-1 mojibake. An
// unknown label falls back to UTF-8. With no label, or one that says plain ASCII
// (which has no accented letters to get wrong), bytes that are valid UTF-8 are read
// as that and anything else as Latin-1.
function decodeCharset(bytes, charset) {
    // RFC 2231 lets an encoded word carry a language after '*' (utf-8*en).
    const label = (charset || '').trim().replace(/^["']|["']$/g, '').replace(/\*.*$/, '');
    if (!label || /^us-ascii$/i.test(label)) {
        try {
            return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        }
        catch (_) {
            return new TextDecoder('iso-8859-1').decode(bytes);
        }
    }
    let dec;
    try {
        dec = new TextDecoder(label);
    }
    catch (_) {
        dec = new TextDecoder('utf-8');
    }
    return dec.decode(bytes);
}
// RFC 2047 encoded words: =?charset?B?....?= or =?charset?Q?....?=
function decodeWords(s) {
    if (!s || s.indexOf('=?') < 0)
        return s || '';
    // White space between two encoded words is not part of the text.
    return s.replace(/(\?=)\s+(?==\?)/g, '$1').replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (m, cs, enc, data) => {
        try {
            return decodeCharset(bytesOf(enc.toUpperCase() === 'B' ? atob(data.replace(/\s+/g, ''))
                : data.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))), cs);
        }
        catch (_) {
            return m;
        }
    });
}
function paramOf(headerVal, key) {
    // RFC 2231: key*=charset'lang'percent-encoded, or the value split over key*0=,
    // key*1= ... where a trailing * marks the pieces that are percent-encoded.
    const parts = [...(headerVal || '').matchAll(new RegExp('(?:^|[;\\s])' + key + '\\*(?:(\\d+)(\\*)?)?\\s*=\\s*(?:"([^"]*)"|([^;\\s]*))', 'gi'))]
        .sort((a, b) => +(a[1] || 0) - +(b[1] || 0));
    if (parts.length) {
        const isEnc = (p) => p[1] === undefined || !!p[2];
        let charset = '';
        const s = parts.map((p, i) => {
            const v = p[3] ?? p[4];
            if (!isEnc(p))
                return v;
            const q = i ? null : /^([^']*)'[^']*'(.*)$/.exec(v);
            if (q)
                charset = q[1];
            return (q ? q[2] : v).replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
        }).join('');
        return parts.some(isEnc) ? decodeCharset(bytesOf(s), charset) : s;
    }
    const re = new RegExp(key + '\\s*=\\s*"?([^";]+)"?', 'i');
    const m = re.exec(headerVal || '');
    return m ? m[1].trim() : '';
}
// Quoted-printable to bytes: each =XX escape becomes the single byte it names.
function qpBytes(body) {
    const raw = bytesOf(body.replace(/=\r?\n/g, ''));
    const out = new Uint8Array(raw.length);
    const hex = (b) => (b >= 48 && b <= 57) || (b >= 65 && b <= 70) || (b >= 97 && b <= 102);
    let n = 0;
    for (let i = 0; i < raw.length; i++) {
        if (raw[i] === 0x3d && i + 2 < raw.length && hex(raw[i + 1]) && hex(raw[i + 2])) {
            out[n++] = parseInt(String.fromCharCode(raw[i + 1], raw[i + 2]), 16);
            i += 2;
        }
        else
            out[n++] = raw[i];
    }
    return out.subarray(0, n);
}
function decodeBody(body, encoding, charset) {
    const enc = (encoding || '').toLowerCase();
    if (enc.includes('quoted-printable'))
        return decodeCharset(qpBytes(body), charset);
    if (enc.includes('base64')) {
        try {
            body = atob(body.replace(/\s+/g, ''));
        }
        catch (_) { /* damaged: shown as it is */ }
    }
    return decodeCharset(bytesOf(body), charset);
}
// Walk the MIME tree. Returns { html, text, attachments:[{name,type,size}] }.
function walkMime(head, body, acc, depth = 0) {
    // Cap nesting: a crafted message with deeply nested multipart/* parts would
    // otherwise recurse without bound (and re-split the whole body at each level).
    if (depth > 24)
        return;
    const hdrs = parseHeaders(head);
    const ctype = (h1(hdrs, 'content-type') || 'text/plain').toLowerCase();
    const cte = h1(hdrs, 'content-transfer-encoding');
    const cdisp = h1(hdrs, 'content-disposition');
    if (ctype.startsWith('multipart/')) {
        const boundary = paramOf(h1(hdrs, 'content-type'), 'boundary');
        if (!boundary)
            return;
        const parts = body.split('--' + boundary);
        for (let p of parts) {
            p = p.replace(/^\r?\n/, '');
            if (!p || p.startsWith('--'))
                continue;
            const sub = splitHeaderBody(p);
            walkMime(sub.head, sub.body, acc, depth + 1);
        }
        return;
    }
    const filename = paramOf(cdisp, 'filename') || paramOf(h1(hdrs, 'content-type'), 'name');
    const isAttach = /attachment/i.test(cdisp) || (filename && !ctype.startsWith('text/'));
    if (isAttach) {
        acc.attachments.push({ name: decodeWords(filename) || '(unnamed)', type: ctype.split(';')[0], size: Math.round(body.replace(/\s+/g, '').length * 0.75) });
        return;
    }
    const charset = paramOf(h1(hdrs, 'content-type'), 'charset');
    const decoded = decodeBody(body, cte, charset);
    if (ctype.startsWith('text/html')) {
        if (!acc.html)
            acc.html = decoded;
    }
    else if (ctype.startsWith('text/plain')) {
        if (!acc.text)
            acc.text = decoded;
    }
}
function authVerdict(hdrs) {
    const blob = ((hdrs['authentication-results'] || []).join(' ') + ' ' +
        (hdrs['received-spf'] || []).join(' ')).toLowerCase();
    const find = (re) => { const m = re.exec(blob); return m ? m[1] : null; };
    const received = /^\w+/.exec(h1(hdrs, 'received-spf').toLowerCase()); // "pass (google.com: domain of ...)"
    return {
        spf: find(/spf=(\w+)/) || (received && received[0]),
        dkim: find(/dkim=(\w+)/),
        dmarc: find(/dmarc=(\w+)/),
        has: blob.trim().length > 0,
    };
}
// Build a card for one parsed message.
function messageCard(text, title) {
    const { head, body } = splitHeaderBody(text);
    const hdrs = parseHeaders(head);
    const acc = { html: null, text: null, attachments: [] };
    try {
        walkMime(head, body, acc);
    }
    catch (_) { }
    if (!acc.html && !acc.text)
        acc.text = decodeCharset(bytesOf(body), ''); // not MIME / single part
    const card = el('div', { class: 'anr-card' });
    card.appendChild(el('h3', {}, title || 'Message'));
    const rows = [
        ['From', decodeWords(h1(hdrs, 'from'))],
        ['To', decodeWords(h1(hdrs, 'to'))],
        h1(hdrs, 'cc') && ['Cc', decodeWords(h1(hdrs, 'cc'))],
        ['Subject', decodeWords(h1(hdrs, 'subject')) || '(no subject)'],
        h1(hdrs, 'date') && ['Date', h1(hdrs, 'date')],
        (hdrs['received'] && hdrs['received'].length) && rowHelp('Received hops', String(hdrs['received'].length), 'The number of mail servers that passed this message along on its way to you. Each server that handles an email stamps a "Received:" line into the hidden headers, so counting those lines shows how many hops the message made.'),
    ];
    const auth = authVerdict(hdrs);
    if (auth.has) {
        const parts = [];
        if (auth.spf)
            parts.push('SPF ' + auth.spf);
        if (auth.dkim)
            parts.push('DKIM ' + auth.dkim);
        if (auth.dmarc)
            parts.push('DMARC ' + auth.dmarc);
        if (parts.length)
            rows.push(rowHelp('Authentication', parts.join('  -  '), 'Checks that help prove an email really came from who it claims. The receiving server runs three: SPF (was this server allowed to send for that domain?), DKIM (does the message carry a valid cryptographic signature?) and DMARC (do those two line up with the domain’s stated policy?). "pass" is good; "fail" or "none" is worth a closer look.'));
    }
    card.appendChild(buildReadout(rows.filter(Boolean)));
    if (acc.attachments.length) {
        card.appendChild(el('h4', { class: 'anr-subhead' }, 'Attachments (' + acc.attachments.length + ')'));
        const tbl = el('table', { class: 'anr-readout' });
        for (const a of acc.attachments)
            tbl.appendChild(row(a.name, a.type + '  -  ' + fmtBytes(a.size)));
        card.appendChild(tbl);
    }
    card.appendChild(el('h4', { class: 'anr-subhead' }, 'Message body'));
    if (acc.html) {
        card.appendChild(sanitizeHtml(acc.html, { className: 'anr-email-html' }));
    }
    else {
        const pre = el('pre', { class: 'anr-pagetext' });
        pre.textContent = (acc.text || '').trim() || '(empty body)';
        card.appendChild(pre);
    }
    return card;
}
// ---------- entry points ----------
export async function renderEml(file, container) {
    container.hidden = false;
    container.innerHTML = '';
    container.appendChild(el('div', { class: 'anr-info' }, 'Reading message...'));
    try {
        let text = await byteText(file);
        // .emlx: first line is a byte count; a plist trailer follows the message.
        if (/\.emlx$/i.test(file.name)) {
            const nl = text.indexOf('\n');
            const n = parseInt(text.slice(0, nl), 10);
            if (nl > 0 && Number.isFinite(n))
                text = text.slice(nl + 1, nl + 1 + n);
        }
        container.innerHTML = '';
        const info = el('div', { class: 'anr-card' });
        info.appendChild(el('h3', {}, 'Email message'));
        info.appendChild(buildReadout([['File', file.name], ['Size', fmtBytes(file.size)]]));
        container.appendChild(info);
        container.insertBefore(messageCard(text), container.firstChild);
        container.appendChild(integrityCard(file));
    }
    catch (e) {
        container.innerHTML = '';
        container.appendChild(errorCard('Could not read message: ' + (e && e.message || 'unknown error')));
    }
}
// Byte offsets of every mbox separator - a line beginning "From " - found by
// scanning the file in MBOX_SCAN_CHUNK slices (each read 4 bytes long, so a
// separator split across two slices is still seen). The mailbox is never held
// whole: a multi-GB Takeout .mbox is past the browser's longest string, which is
// what file.text() used to hit. Returns [start, end) byte ranges, one a message.
async function mboxRanges(file, onProgress) {
    const starts = [0];
    let prevLast = 10; // as if a newline came before byte 0
    for (let off = 0; off < file.size; off += MBOX_SCAN_CHUNK) {
        const b = new Uint8Array(await file.slice(off, off + MBOX_SCAN_CHUNK + 4).arrayBuffer());
        const n = Math.min(MBOX_SCAN_CHUNK, b.length);
        for (let i = 0; i < n; i++) {
            if (b[i] !== 0x46 || (i ? b[i - 1] : prevLast) !== 10)
                continue; // 'F' at a line start
            if (b[i + 1] === 0x72 && b[i + 2] === 0x6F && b[i + 3] === 0x6D && b[i + 4] === 0x20 && off + i > 0)
                starts.push(off + i);
        }
        prevLast = b[n - 1];
        onProgress(Math.min(1, (off + n) / file.size));
        await new Promise((r) => setTimeout(r, 0));
    }
    const ranges = [];
    for (let k = 0; k < starts.length; k++)
        ranges.push([starts[k], k + 1 < starts.length ? starts[k + 1] : file.size]);
    return ranges;
}
// One message's text: its separator line dropped, and the line break that led
// into the next separator trimmed (what the old whole-text split removed).
async function mboxMessage(file, [a, b]) {
    let t = await byteText(file.slice(a, b));
    if (t.startsWith('From ')) {
        const nl = t.indexOf('\n');
        t = nl < 0 ? '' : t.slice(nl + 1);
    }
    return t.replace(/\r?\n$/, '');
}
export async function renderMbox(file, container) {
    container.hidden = false;
    container.innerHTML = '';
    const status = el('div', { class: 'anr-info' }, 'Reading mailbox...');
    container.appendChild(status);
    try {
        let ranges = await mboxRanges(file, (f) => { status.textContent = 'Reading mailbox... ' + Math.round(f * 100) + '%'; });
        // Whatever sits before the first separator is a message only if it has
        // text in it (the old split dropped a blank preamble). A real separator at
        // byte 0 makes the first range a message anyway.
        if (ranges.length && ranges[0][1] - ranges[0][0] <= 64 * 1024 && !(await mboxMessage(file, ranges[0])).trim())
            ranges = ranges.slice(1);
        const chunks = ranges;
        container.innerHTML = '';
        const info = el('div', { class: 'anr-card' });
        info.appendChild(el('h3', {}, 'Mailbox (mbox)'));
        info.appendChild(buildReadout([
            ['File', file.name],
            ['Size', fmtBytes(file.size)],
            ['Messages', chunks.length.toLocaleString()],
        ]));
        container.appendChild(info);
        if (!chunks.length) {
            container.appendChild(el('div', { class: 'anr-card' }, [el('h3', {}, 'Messages'), el('p', { class: 'anr-hint' }, 'No messages found in this mailbox.')]));
            return;
        }
        let shown = 0;
        const BATCH = 10;
        const host = el('div');
        container.insertBefore(host, container.firstChild);
        const btnRow = el('div', { class: 'anr-btn-row' });
        const moreBtn = el('button', { type: 'button', class: 'anr-btn' }, 'Show more messages');
        btnRow.appendChild(moreBtn);
        container.appendChild(btnRow);
        // Each message is sliced and decoded only when it is revealed.
        async function reveal(upTo) {
            moreBtn.disabled = true;
            for (; shown < upTo && shown < chunks.length; shown++)
                host.appendChild(messageCard(await mboxMessage(file, chunks[shown]), 'Message ' + (shown + 1)));
            moreBtn.disabled = false;
            if (shown >= chunks.length)
                btnRow.hidden = true;
            else
                moreBtn.textContent = 'Show more messages (' + shown + '/' + chunks.length + ')';
        }
        moreBtn.addEventListener('click', () => { reveal(shown + BATCH); });
        await reveal(Math.min(chunks.length, BATCH));
        container.appendChild(integrityCard(file));
    }
    catch (e) {
        container.innerHTML = '';
        container.appendChild(errorCard('Could not read mailbox: ' + (e && e.message || 'unknown error')));
    }
}
//# sourceMappingURL=email.js.map