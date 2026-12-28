// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nav Roudsari. See LICENSE and NOTICE.
/*
 * steady.js: one picture format for a channel that keeps changing it.
 *
 * Freeview HD switches between 1080i and 1080p during programmes, several times a minute at times.
 * H.264 gives an interlaced stream's height per field, half the number a progressive one gives, and
 * on a 2024 Samsung the picture was seen to drop to half its height for a moment and spring back.
 * So the progressive stretches are described in the interlaced form too (a stream that may hold
 * fields, whose pictures here are all whole frames): the size on paper never changes. Only headers
 * are rewritten; the picture data is copied as it is, and decodes to exactly the same frames.
 *
 *   const s = new Steady({ videoPid, fix: true });   // fix false: only counts the changes
 *   out = s.run(chunk);                               // whole 188-byte packets in, whole packets out
 *
 * What it can't follow is left as broadcast. No dependencies. Node 18 (Samsung's TV service runtime).
 */
'use strict';

const TS = 188;
const SC = Buffer.from([0, 0, 1]);
const MAX_PES = 4 * 1024 * 1024;       // a picture being put together (real ones: up to a few hundred KB)

class Reader {
    constructor(b) { this.b = b; this.pos = 0; this.end = b.length * 8; }
    u(n) {
        if (this.pos + n > this.end) { throw new Error('short'); }
        let v = 0;
        for (let k = 0; k < n; k++, this.pos++) { v = v * 2 + ((this.b[this.pos >> 3] >> (7 - (this.pos & 7))) & 1); }
        return v;
    }
    ue() { let z = 0; while (!this.u(1)) { if (++z > 31) { throw new Error('bad code'); } } return 2 ** z - 1 + (z ? this.u(z) : 0); }
    se() { const k = this.ue(); return k & 1 ? (k + 1) / 2 : -k / 2; }
}

class Writer {
    constructor() { this.a = []; this.cur = 0; this.n = 0; }
    bit(v) { this.cur = this.cur << 1 | v; if (++this.n === 8) { this.a.push(this.cur); this.cur = 0; this.n = 0; } }
    ue(v) { const s = (v + 1).toString(2); for (let i = 1; i < s.length; i++) { this.bit(0); } for (const c of s) { this.bit(+c); } }
    copy(b, from, to) { for (let p = from; p < to; p++) { this.bit((b[p >> 3] >> (7 - (p & 7))) & 1); } }
    align(v) { while (this.n) { this.bit(v); } }
}

// The first `max` bytes of a NAL unit without its emulation prevention (00 00 03 -> 00 00), and
// where each of them was.
function unescape(nal, max) {
    const out = [], at = [];
    let z = 0;
    for (let i = 0; i < nal.length && out.length < max; i++) {
        if (z >= 2 && nal[i] === 3) { z = 0; continue; }
        out.push(nal[i]); at.push(i);
        z = nal[i] ? 0 : z + 1;
    }
    return { b: Buffer.from(out), at };
}

function escape(bytes) {
    const out = [];
    let z = 0;
    for (const x of bytes) {
        if (z >= 2 && x <= 3) { out.push(3); z = 0; }
        out.push(x);
        z = x ? 0 : z + 1;
    }
    return Buffer.from(out);
}

function skipScaling(r, size) {
    let last = 8, next = 8;
    for (let j = 0; j < size; j++) {
        if (next) { next = (last + r.se() + 256) % 256; }
        last = next || last;
    }
}

const HIGH = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135];

function parseSps(nal) {
    const b = unescape(nal, nal.length).b, r = new Reader(b), s = { b };
    r.u(8);
    const profile = r.u(8);
    r.u(16);
    s.id = r.ue();
    s.chroma = 1; s.planes = 0;
    if (HIGH.includes(profile)) {
        s.chroma = r.ue();
        if (s.chroma === 3) { s.planes = r.u(1); }
        r.ue(); r.ue(); r.u(1);
        if (r.u(1)) { for (let i = 0; i < (s.chroma === 3 ? 12 : 8); i++) { if (r.u(1)) { skipScaling(r, i < 6 ? 16 : 64); } } }
    }
    s.frameNumBits = r.ue() + 4;
    s.pocType = r.ue();
    if (s.pocType === 0) { s.pocBits = r.ue() + 4; }
    else if (s.pocType === 1) { s.pocZero = r.u(1); r.se(); r.se(); for (let n = r.ue(); n > 0; n--) { r.se(); } }
    r.ue(); r.u(1); r.ue();
    s.heightAt = r.pos;
    s.height = r.ue() + 1;                                   // in macroblock rows, of a frame or of a field
    s.progressive = r.u(1);
    if (!s.progressive) { r.u(1); }
    s.directAt = r.pos;
    s.direct8 = r.u(1);
    s.crop = r.u(1) ? [r.ue(), r.ue(), r.ue(), r.ue()] : null;
    s.restAt = r.pos;
    return s;
}

// Progressive, and expressible in the interlaced form without touching the pictures.
function fixable(s) {
    return !!s.progressive && s.height === 68 && !!s.direct8 && s.pocType !== 1 && !s.planes &&
        (!s.crop || (!(s.crop[2] & 1) && !(s.crop[3] & 1)));
}

function rewriteSps(s) {
    const w = new Writer(), b = s.b;
    let stop = b.length * 8 - 1;
    while (stop > s.restAt && !((b[stop >> 3] >> (7 - (stop & 7))) & 1)) { stop--; }      // the closing 1 bit
    w.copy(b, 0, s.heightAt);
    w.ue(s.height / 2 - 1);
    w.bit(0);                                                // frame_mbs_only_flag: may hold fields...
    w.bit(0);                                                // mb_adaptive_frame_field_flag: ...but never mixed in a frame
    w.bit(1);                                                // direct_8x8_inference_flag, as it was
    w.bit(s.crop ? 1 : 0);
    if (s.crop) { w.ue(s.crop[0]); w.ue(s.crop[1]); w.ue(s.crop[2] / 2); w.ue(s.crop[3] / 2); }   // counted in field lines
    w.copy(b, s.restAt, stop + 1);
    w.align(0);
    return escape(w.a);
}

function parsePps(nal) {
    const r = new Reader(unescape(nal, nal.length).b), p = {};
    r.u(8);
    p.id = r.ue(); p.sps = r.ue();
    p.cabac = r.u(1); p.bottomPoc = r.u(1);
    p.groups = r.ue();
    if (p.groups) { return p; }
    p.refs = [r.ue() + 1, r.ue() + 1];
    p.wpred = r.u(1); p.wbi = r.u(2);
    r.se(); r.se(); r.se();
    p.deblock = r.u(1); r.u(1); p.redundant = r.u(1);
    return p;
}

// One slice: field_pic_flag = 0 goes in after frame_num, and the rest of the header moves along a
// bit. The picture data after it starts on a whole byte (CABAC), so it is copied untouched.
function rewriteSlice(nal, st) {
    const u = unescape(nal, 1024), r = new Reader(u.b);
    r.u(1);
    const refIdc = r.u(2), type = r.u(5), idr = type === 5;
    r.ue();
    const kind = r.ue() % 5, B = kind === 1, I = kind === 2;
    const p = st.pps[r.ue()], s = p && st.sps[p.sps];
    if (!s || !p.cabac || p.groups || kind > 2) { throw new Error('slice kind'); }
    if (!s.fixed) { return nal; }
    r.u(s.frameNumBits);
    const cut = r.pos;
    if (idr) { r.ue(); }
    if (s.pocType === 0) { r.u(s.pocBits); if (p.bottomPoc) { r.se(); } }
    if (p.redundant) { r.ue(); }
    const refs = p.refs.slice();
    if (B) { r.u(1); }
    if (!I) {
        if (r.u(1)) { refs[0] = r.ue() + 1; if (B) { refs[1] = r.ue() + 1; } }
        for (let l = 0; l < (B ? 2 : 1); l++) {
            if (r.u(1)) { for (;;) { const op = r.ue(); if (op === 3) { break; } if (op > 3) { throw new Error('ref list'); } r.ue(); } }
        }
        if ((p.wpred && !B) || (p.wbi === 1 && B)) {
            r.ue();
            if (s.chroma) { r.ue(); }
            for (let l = 0; l < (B ? 2 : 1); l++) {
                for (let i = 0; i < refs[l]; i++) {
                    if (r.u(1)) { r.se(); r.se(); }
                    if (s.chroma && r.u(1)) { r.se(); r.se(); r.se(); r.se(); }
                }
            }
        }
    }
    if (refIdc) {
        if (idr) { r.u(2); }
        else if (r.u(1)) {
            for (;;) {
                const op = r.ue();
                if (!op) { break; }
                if (op > 6) { throw new Error('ref marking'); }
                if (op !== 5) { r.ue(); }
                if (op === 3) { r.ue(); }
            }
        }
    }
    if (!I) { r.ue(); }                                      // cabac_init_idc
    r.se();
    if (p.deblock && r.ue() !== 1) { r.se(); r.se(); }
    const w = new Writer();
    w.copy(u.b, 0, cut);
    w.bit(0);
    w.copy(u.b, cut, r.pos);
    w.align(1);                                              // cabac_alignment_one_bit
    // Join to the data: far enough in that its emulation prevention can't depend on the new header.
    let d = (r.pos + 7) >> 3, k = d + 2;
    while (k < u.b.length && u.b[k - 1] === 0) { k++; }
    if (k >= u.b.length) { if (u.at.length && u.at[u.at.length - 1] !== nal.length - 1) { throw new Error('long header'); } k = u.b.length; }
    for (; d < k; d++) { w.a.push(u.b[d]); }
    return Buffer.concat([escape(w.a), nal.subarray(k ? u.at[k - 1] + 1 : 0)]);
}

const MAX_EVENTS = 8;
function note(list, text) { list.push({ at: Date.now(), text }); if (list.length > MAX_EVENTS) { list.shift(); } }

/*
 * SD (MPEG-2) is never changed, only watched: size, shape, interlacing, and whether pictures are sent
 * whole or as separate fields (each half the height). Each change is noted with its time, so a jump
 * seen on screen can be matched to what the broadcast did.
 */
class MpegWatch {
    constructor(info) {
        this.pid = info.videoPid;
        this.tail = Buffer.alloc(0);
        this.size = null; this.prog = null; this.form = null;
        this.changes = 0; this.changedAt = 0; this.events = [];
        this.pictures = 0; this.fields = 0; this.inFields = false; this.whole = 0;
    }

    run(buf) {
        for (let i = 0; i + TS <= buf.length; i += TS) {
            if (buf[i] !== 0x47 || (((buf[i + 1] & 31) << 8) | buf[i + 2]) !== this.pid || !(buf[i + 3] & 0x10)) { continue; }
            const o = i + 4 + ((buf[i + 3] & 0x20) ? 1 + buf[i + 4] : 0);
            if (o < i + TS) { this.scan(buf.subarray(o, i + TS)); }
        }
        return buf;
    }

    // Headers can run across packets: the last few bytes are looked at again with the next ones.
    scan(d) {
        const b = this.tail.length ? Buffer.concat([this.tail, d]) : d;
        const safe = b.length - 12;                           // a header starting later waits for more
        let i = b.indexOf(SC);
        for (; i >= 0 && i < safe; i = b.indexOf(SC, i + 3)) {
            const c = b[i + 3];
            if (c === 0xb3) {
                this.size = ((b[i + 4] << 4) | (b[i + 5] >> 4)) + 'x' + (((b[i + 5] & 15) << 8) | b[i + 6]) + ' ' + ({ 2: '4:3', 3: '16:9' }[b[i + 7] >> 4] || 'shape ' + (b[i + 7] >> 4));
            } else if (c === 0xb5 && (b[i + 4] >> 4) === 1) {
                this.prog = (b[i + 5] >> 3) & 1;
                this.settle();
            } else if (c === 0xb5 && (b[i + 4] >> 4) === 8) {
                const field = (b[i + 6] & 3) !== 3;
                this.pictures++;
                if (field) {
                    this.fields++; this.whole = 0;
                    if (!this.inFields) { this.inFields = true; this.settle(); }
                } else if (this.inFields && ++this.whole >= 25) { this.inFields = false; this.settle(); }   // whole for a second
            }
        }
        this.tail = Buffer.from(b.subarray(Math.max(0, i >= 0 ? i : safe)));
    }

    settle() {
        if (!this.size || this.prog === null) { return; }
        const f = this.size + (this.prog ? ' progressive' : ' interlaced') + (this.inFields ? ', sent as fields' : '');
        if (f === this.form) { return; }
        if (this.form) { this.changes++; this.changedAt = Date.now(); }
        this.form = f;
        note(this.events, f);
    }

    stats() { return { form: this.form, changes: this.changes, changedAt: this.changedAt, events: this.events, pictures: this.pictures, fields: this.fields }; }
}

class Steady {
    constructor(info) {
        this.pid = info.videoPid;
        this.fix = info.fix !== false;
        this.sps = {}; this.pps = {};
        this.held = null; this.heldBytes = 0;                // the packets of a picture being put together
        this.active = false;                                 // in a stretch that is being rewritten
        this.add = 0;                                        // continuity counter: packets added so far
        this.form = null;                                    // 'p' or 'i', as broadcast
        this.changes = 0; this.changedAt = 0; this.fixedPics = 0;
        this.errors = 0; this.lastError = null; this.events = [];
    }

    // The picture's NAL units, rewritten where needed; null: nothing to change.
    picture(es) {
        const out = [];
        let i = es.indexOf(SC), from = 0, changed = false;
        while (i >= 0) {
            const start = i + 3, next = es.indexOf(SC, start);
            const type = es[start] & 31, end = next < 0 ? es.length : next;
            let nal = null;
            if (type === 7) {
                // (Zeros before the next start code aren't part of it: rewriteSps finds the closing bit.)
                const s = parseSps(es.subarray(start, end)), form = s.progressive ? 'p' : 'i';
                if (this.form && form !== this.form) { this.changes++; this.changedAt = Date.now(); }
                if (form !== this.form) { note(this.events, s.height === 68 || s.height === 34 ? '1080' + form : (s.height * (s.progressive ? 16 : 32)) + form); }
                this.form = form;
                s.fixed = this.fix && this.errors < 3 && fixable(s);
                this.sps[s.id] = s;
                this.active = s.fixed;
                if (s.fixed) { nal = Buffer.concat([rewriteSps(s), Buffer.from([0])]); }
            } else if (type === 8) {
                const p = parsePps(es.subarray(start, end));
                this.pps[p.id] = p;
            } else if ((type === 1 || type === 5) && this.active) { nal = rewriteSlice(es.subarray(start, end), this); }
            if (nal) { out.push(es.subarray(from, start), nal); from = end; changed = true; }
            i = next;
        }
        if (!changed) { return null; }
        this.fixedPics++;
        out.push(es.subarray(from));
        return Buffer.concat(out);
    }

    // A whole picture: rewritten into its own packets, whose clocks and flags stay where they were.
    flush(out) {
        const pk = this.held;
        this.held = null; this.heldBytes = 0;
        if (!pk || !pk.length) { return; }
        const at = pk.map(q => 4 + ((q[3] & 0x20) ? 1 + q[4] : 0));
        const pes = Buffer.concat(pk.map((q, k) => ((q[3] & 0x10) && at[k] < TS ? q.subarray(at[k]) : q.subarray(TS))));
        let body = null;
        const h = pes.length > 9 ? 9 + pes[8] : 0;
        if (h && h < pes.length && pes[0] === 0 && pes[1] === 0 && pes[2] === 1) {
            try { body = this.picture(pes.subarray(h)); }
            catch (e) { this.errors++; this.lastError = e.message; this.active = false; }
        }
        if (!body) { for (const q of pk) { this.pass(q, out); } return; }
        const data = Buffer.concat([pes.subarray(0, h), body]);
        const len = data.readUInt16BE(4);
        if (len) { const n = data.length - 6; data.writeUInt16BE(n <= 0xffff ? n : 0, 4); }
        let off = 0, cc = 0;
        for (let k = 0; k < pk.length; k++) {
            const src = pk[k], last = k === pk.length - 1;
            cc = (src[3] + this.add) & 15;
            if (!(src[3] & 0x10)) { this.pass(src, out); continue; }
            const af = src[3] & 0x20 ? afUsed(src) : 0;      // its adaptation field without the padding
            const room = last ? 184 - af : TS - at[k];
            const n = Math.min(room, data.length - off);
            if (!n) {                                        // nothing left for it (the picture got shorter)
                if (af > 1) { const q = packet(src, af, null, 0, 0); q[3] = (q[3] & 0xf0) | ((cc - 1) & 15); out.push(q); }
                this.add--;
                continue;
            }
            const q = packet(src, last || n < room ? af : at[k] - 4, data, off, n);
            q[3] = (q[3] & 0xf0) | cc;
            out.push(q);
            off += n;
        }
        while (off < data.length) {                          // it got longer: another packet
            const n = Math.min(184, data.length - off), q = packet(Buffer.from([0x47, (this.pid >> 8) & 31, this.pid & 255, 0x10]), 0, data, off, n);
            this.add++; cc = (cc + 1) & 15;
            q[3] = (q[3] & 0xf0) | cc;
            out.push(q);
            off += n;
        }
    }

    pass(q, out) {
        if (this.add & 15) { q = Buffer.from(q); q[3] = (q[3] & 0xf0) | ((q[3] + this.add) & 15); }
        out.push(q);
    }

    run(buf) {
        const out = [];
        let from = -1, i = 0;
        const flushRun = end => { if (from >= 0) { out.push(buf.subarray(from, end)); from = -1; } };
        for (; i + TS <= buf.length; i += TS) {
            const video = buf[i] === 0x47 && (((buf[i + 1] & 31) << 8) | buf[i + 2]) === this.pid && !(buf[i + 3] & 0xc0);
            if (!video) { if (from < 0) { from = i; } continue; }
            const q = buf.subarray(i, i + TS);
            if (buf[i + 1] & 0x40) {
                flushRun(i);
                this.flush(out);
                if (this.active || hasSps(q)) { this.held = []; }
            }
            if (this.held) {
                flushRun(i);
                this.held.push(q);
                this.heldBytes += TS;
                if (this.heldBytes > MAX_PES) { for (const x of this.held) { this.pass(x, out); } this.held = null; this.heldBytes = 0; }
            } else if (this.add & 15) { flushRun(i); this.pass(q, out); }
            else if (from < 0) { from = i; }
        }
        flushRun(i);
        return out.length === 1 ? out[0] : Buffer.concat(out);
    }

    stats() { return { form: this.form && (this.events.length ? this.events[this.events.length - 1].text : this.form), changes: this.changes, changedAt: this.changedAt, events: this.events, fixing: this.fix && this.errors < 3, fixed: this.fixedPics, errors: this.errors, lastError: this.lastError }; }
}

// A picture that starts with stream settings (or might: they can run into the next packet).
function hasSps(q) {
    const o = 4 + ((q[3] & 0x20) ? 1 + q[4] : 0);
    if (!(q[3] & 0x10) || o + 9 > TS) { return true; }
    let i = o + 9 + q[o + 8], units = 0;
    for (i = q.indexOf(SC, i); i >= 0 && i + 3 < TS; i = q.indexOf(SC, i + 3)) {
        const t = q[i + 3] & 31;
        if (t === 7) { return true; }
        if (t === 1 || t === 5) { return false; }
        units++;
    }
    return units < 2;                                        // only the access unit marker seen so far
}

// Bytes an adaptation field needs without its padding (its length byte included).
function afUsed(q) {
    const L = q[4];
    if (!L) { return 1; }
    const f = q[5];
    let n = 1 + ((f & 0x10) ? 6 : 0) + ((f & 0x08) ? 6 : 0) + ((f & 0x04) ? 1 : 0);
    if (f & 0x02) { n += 1 + q[5 + n]; }
    if (f & 0x01) { n += 1 + q[5 + n]; }
    return 1 + (f ? Math.min(n, L) : 0);
}

// A packet with src's header and the first `af` bytes of its adaptation field, then n bytes of data;
// padding goes into the adaptation field.
function packet(src, af, data, off, n) {
    const q = Buffer.alloc(TS, 0xff);
    src.copy(q, 0, 0, 4 + af);
    const total = 184 - n;                                   // what the adaptation field has to fill
    q[3] = (q[3] & 0xcf) | (n ? 0x10 : 0) | (total ? 0x20 : 0);
    if (total) { q[4] = total - 1; if (total > 1 && af < 2) { q[5] = 0; } }
    if (n) { data.copy(q, TS - n, off, off + n); }
    return q;
}

module.exports = { Steady, MpegWatch };
