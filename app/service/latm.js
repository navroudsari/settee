// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nav Roudsari. See LICENSE and NOTICE.
/*
 * latm.js: Freeview HD sound in a form Samsung's player will play.
 *
 * Freeview HD sends its AAC sound as LATM/LOAS (stream type 0x11). Newer Samsung TVs list such a
 * track and select it, but play it silently. The same AAC frames in ADTS (stream type 0x0f) play
 * fine, so each LOAS frame's AAC payload is moved into an ADTS frame as it passes through: nothing
 * is decoded or re-encoded, and timestamps are untouched. The PMT is rewritten to say 0x0f.
 *
 *   const a = new LatmToAdts({ pmtPid, audioPids, audioTypes });   // audioTypes: pid -> stream type
 *   out = a.run(chunk);   // whole 188-byte packets in, whole packets out
 *
 * A frame it can't follow (unusual LATM settings) is dropped, never passed on half-converted.
 * No dependencies. Runs in Samsung's TV service runtime (Node 18) or plain Node.
 */
'use strict';

const { crc32, readTs, writeTs } = require('./retime');

const TS = 188;
const MAX_PES = 64 * 1024;   // a sound PES being put together (real ones: a few KB)
const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

class Bits {
    constructor(b, from, to) { this.b = b; this.pos = from * 8; this.end = to * 8; }
    left() { return this.end - this.pos; }
    r(n) {
        if (n > this.left()) { throw new Error('short'); }
        let v = 0;
        for (let k = 0; k < n; k++, this.pos++) { v = v * 2 + ((this.b[this.pos >> 3] >> (7 - (this.pos & 7))) & 1); }
        return v;
    }
    peek(n) { if (n > this.left()) { return -1; } const p = this.pos, v = this.r(n); this.pos = p; return v; }
    bytes(n) {
        if (n * 8 > this.left()) { throw new Error('short'); }
        if (!(this.pos & 7)) { const o = this.pos >> 3; this.pos += n * 8; return Buffer.from(this.b.subarray(o, o + n)); }
        const out = Buffer.alloc(n);
        for (let i = 0; i < n; i++) { out[i] = this.r(8); }
        return out;
    }
}

function latmValue(g) {
    const n = g.r(2);
    let v = 0;
    for (let i = 0; i <= n; i++) { v = v * 256 + g.r(8); }
    return v;
}

function objectType(g) { const t = g.r(5); return t === 31 ? 32 + g.r(6) : t; }

// AudioSpecificConfig: what an ADTS header needs (core object type, rate index, channels).
function audioConfig(g, syncExt) {
    let aot = objectType(g);
    const sfi = g.r(4);
    if (sfi > 12) { throw new Error('sample rate index ' + sfi); }   // 15: explicit rate; 13, 14: reserved
    const ch = g.r(4);
    if (aot === 5 || aot === 29) {                         // HE-AAC: the core is described next
        if (g.r(4) === 15) { g.r(24); }
        aot = objectType(g);
    }
    if ([1, 2, 3, 4, 6, 7, 17, 19, 20, 21, 22, 23].indexOf(aot) < 0) { throw new Error('object type ' + aot); }
    if (!ch) { throw new Error('channel config 0'); }      // would need a program config element
    g.r(1);                                                 // frameLengthFlag
    if (g.r(1)) { g.r(14); }                                // dependsOnCoreCoder: coreCoderDelay
    const ext = g.r(1);
    if (aot === 6 || aot === 20) { g.r(3); }
    if (ext) {
        if (aot === 22) { g.r(5); g.r(11); }
        if (aot === 17 || aot === 19 || aot === 20 || aot === 23) { g.r(3); }
        g.r(1);
    }
    if (syncExt && g.peek(11) === 0x2b7) {                  // backward-compatible SBR/PS signalling
        g.r(11);
        if (objectType(g) === 5 && g.r(1)) {
            if (g.r(4) === 15) { g.r(24); }
            if (g.peek(11) === 0x548) { g.r(11); g.r(1); }
        }
    }
    if (aot > 4) { throw new Error('object type ' + aot + ' has no ADTS profile'); }
    return { profile: aot - 1, sfi, ch };
}

function streamMuxConfig(g) {
    const ver = g.r(1);
    if (ver && g.r(1)) { throw new Error('audioMuxVersionA'); }
    if (ver) { latmValue(g); }                              // taraBufferFullness
    const allSame = g.r(1), numSub = g.r(6), numProg = g.r(4), numLayer = g.r(3);
    if (!allSame || numProg || numLayer) { throw new Error('multi-program LATM'); }
    let asc;
    if (ver) {
        const len = latmValue(g), start = g.pos;
        asc = audioConfig(g, false);
        g.pos = start + len;
    } else {
        asc = audioConfig(g, true);
    }
    const flt = g.r(3);
    if (flt !== 0) { throw new Error('frameLengthType ' + flt); }
    g.r(8);                                                 // latmBufferFullness
    if (g.r(1)) {                                           // otherDataPresent
        if (ver) { latmValue(g); }
        else { let esc; do { esc = g.r(1); g.r(8); } while (esc); }
    }
    if (g.r(1)) { g.r(8); }                                 // crcCheckSum
    return { ver, numSub, asc };
}

function adts(asc, raw) {
    const len = 7 + raw.length;
    const h = Buffer.alloc(7);
    h[0] = 0xff; h[1] = 0xf1;                               // MPEG-4, no CRC
    h[2] = (asc.profile << 6) | (asc.sfi << 2) | ((asc.ch >> 2) & 1);
    h[3] = ((asc.ch & 3) << 6) | ((len >> 11) & 3);
    h[4] = (len >> 3) & 0xff;
    h[5] = ((len & 7) << 5) | 0x1f;                         // buffer fullness 0x7ff: variable rate
    h[6] = 0xfc;
    return Buffer.concat([h, raw]);
}

// One PES (or more, a frame can run across) of LOAS frames -> ADTS frames. The first carryLen
// bytes are a frame begun in the previous PES; st.early counts the AAC frames made from it.
function convert(st, data, carryLen) {
    const out = [];
    let i = 0;
    st.early = 0;
    while (i + 3 <= data.length) {
        if (data[i] !== 0x56 || (data[i + 1] & 0xe0) !== 0xe0) { i++; continue; }   // find sync
        const len = ((data[i + 1] & 0x1f) << 8) | data[i + 2];
        if (i + 3 + len > data.length) { break; }          // rest of this frame comes with the next PES
        const g = new Bits(data, i + 3, i + 3 + len);
        try {
            if (!g.r(1)) { st.cfg = streamMuxConfig(g); }   // useSameStreamMux = 0: new settings
            if (st.cfg) {
                for (let s = 0; s <= st.cfg.numSub; s++) {
                    let n = 0, t;
                    do { t = g.r(8); n += t; } while (t === 255);
                    out.push(adts(st.cfg.asc, g.bytes(n)));
                    if (i < carryLen) { st.early++; }
                }
            }
        } catch (e) { st.errors++; st.lastError = e.message; }
        i += 3 + len;
    }
    st.carry = i < data.length ? Buffer.from(data.subarray(i)) : null;
    return out;
}

class LatmToAdts {
    constructor(info) {
        this.pmtPid = info.pmtPid;
        this.st = {};                                        // pid -> { hdr, parts, size, need, carry, cfg, cc }
        for (const pid of LatmToAdts.pids(info.audioPids, info.audioTypes)) {
            this.st[pid] = { hdr: null, parts: [], size: 0, need: 0, carry: null, cfg: null, cc: 0, errors: 0, lastError: null };
        }
    }

    // The main sound only: the first LATM stream in the PMT. Audio description (also LATM on
    // Freeview, often empty) stays as it is, so the player never waits on a silent extra track.
    static pids(audioPids, audioTypes) {
        const p = (audioPids || []).find(x => audioTypes && audioTypes[x] === 0x11);
        return p === undefined ? [] : [p];
    }

    static usable(audioPids, audioTypes) { return LatmToAdts.pids(audioPids, audioTypes).length > 0; }

    // Stream type 0x11 -> 0x0f for the converted PIDs (single-packet PMTs, as Freeview sends).
    pmt(src) {
        if (!(src[1] & 0x40)) { return src; }
        const afc = (src[3] >> 4) & 3;
        let o = 4 + ((afc & 2) ? 1 + src[4] : 0);
        if (!(afc & 1) || o >= TS) { return src; }
        o += 1 + src[o];
        if (src[o] !== 0x02) { return src; }
        const end = o + 3 + (((src[o + 1] & 0x0f) << 8) | src[o + 2]);
        if (end > TS || end - o < 16) { return src; }
        if (crc32(src, o, end) !== 0) { return src; }      // damaged: never give a broken PMT a valid CRC
        const p = Buffer.from(src);
        let i = o + 12 + (((p[o + 10] & 0x0f) << 8) | p[o + 11]), changed = false;
        while (i + 5 <= end - 4) {
            const pid = ((p[i + 1] & 0x1f) << 8) | p[i + 2];
            const next = i + 5 + (((p[i + 3] & 0x0f) << 8) | p[i + 4]);
            if (next > end - 4) { return src; }             // an entry runs past the section: malformed
            if (p[i] === 0x11 && this.st[pid]) { p[i] = 0x0f; changed = true; }
            i = next;
        }
        if (changed) { p.writeUInt32BE(crc32(p, o, end - 4), end - 4); }
        return p;
    }

    flush(pid, s, out) {
        if (!s.hdr) { return; }
        let data = Buffer.concat(s.parts, s.size);
        const carryLen = s.carry ? s.carry.length : 0;
        if (s.carry) { data = Buffer.concat([s.carry, data]); }
        const frames = convert(s, data, carryLen);
        const hdr = s.hdr;
        s.hdr = null; s.parts = []; s.size = 0;
        if (!frames.length) { return; }
        // The PES's time is that of the first frame that begins in it; a frame carried over from
        // the previous PES now comes first, so move the time back by the frames put in front.
        if (s.early && s.cfg && (hdr[7] & 0x80) && hdr.length >= 14) {
            const back = Math.round(s.early * 1024 * 90000 / RATES[s.cfg.asc.sfi]);
            writeTs(hdr, 9, (readTs(hdr, 9) - back + 2 ** 33) % 2 ** 33);
            if ((hdr[7] & 0x40) && hdr.length >= 19) { writeTs(hdr, 14, (readTs(hdr, 14) - back + 2 ** 33) % 2 ** 33); }
        }
        const pes = Buffer.concat([hdr].concat(frames));
        const after = pes.length - 6;
        pes.writeUInt16BE(after <= 0xffff ? after : 0, 4);
        for (let off = 0, first = true; off < pes.length; first = false) {
            const q = Buffer.alloc(TS, 0xff);
            q[0] = 0x47; q[1] = (first ? 0x40 : 0) | ((pid >> 8) & 0x1f); q[2] = pid & 0xff;
            const left = pes.length - off;
            if (left >= 184) { q[3] = 0x10 | s.cc; pes.copy(q, 4, off, off + 184); off += 184; }
            else {
                const af = 183 - left;
                q[3] = 0x30 | s.cc; q[4] = af;
                if (af > 0) { q[5] = 0x00; }
                pes.copy(q, 5 + af, off, off + left);
                off += left;
            }
            s.cc = (s.cc + 1) & 0x0f;
            out.push(q);
        }
    }

    run(buf) {
        const out = [];
        let runStart = -1, i = 0;
        const flush = end => { if (runStart >= 0) { out.push(buf.subarray(runStart, end)); runStart = -1; } };
        for (; i + TS <= buf.length; i += TS) {
            const src = buf.subarray(i, i + TS);
            if (src[0] !== 0x47) { flush(i); continue; }
            const pid = ((src[1] & 0x1f) << 8) | src[2];
            if (pid === this.pmtPid) { flush(i); out.push(this.pmt(src)); continue; }
            const s = this.st[pid];
            if (!s) { if (runStart < 0) { runStart = i; } continue; }
            flush(i);
            const afc = (src[3] >> 4) & 3;
            if ((afc & 2) && src[4] >= 7 && (src[5] & 0x10)) {   // a clock on the sound PID: kept, without payload
                const q = Buffer.alloc(TS, 0xff);
                q[0] = 0x47; q[1] = src[1] & 0x1f; q[2] = src[2]; q[3] = 0x20 | s.cc;
                q[4] = 183; q[5] = 0x10;
                src.copy(q, 6, 6, 12);
                out.push(q);
            }
            if (!(afc & 1)) { continue; }
            const o = 4 + ((afc & 2) ? 1 + src[4] : 0);
            if (o >= TS) { continue; }
            if (src[1] & 0x40) {
                this.flush(pid, s, out);
                if (o + 9 > TS || src[o] !== 0 || src[o + 1] !== 0 || src[o + 2] !== 1) { continue; }
                const h = o + 9 + src[o + 8];
                if (h > TS) { continue; }
                s.hdr = Buffer.from(src.subarray(o, h));
                const plen = src.readUInt16BE(o + 4);
                // Payload bytes in this PES, if it says (a length shorter than its own header is
                // damaged: treated as no length, ended by the next PES start).
                const need = plen + 6 - (h - o);
                s.need = plen && need > 0 ? need : 0;
                s.parts.push(src.subarray(h)); s.size = TS - h;
            } else if (s.hdr) {
                s.parts.push(src.subarray(o)); s.size += TS - o;
                // No length given and no next start for far too long (real ones are a few KB):
                // send what there is; the rest waits for the next PES start.
                if (s.size > MAX_PES) { this.flush(pid, s, out); continue; }
            } else { continue; }                             // joined mid-PES: wait for the next one
            if (s.need && s.size >= s.need) {                // complete: send it now, not at the next PES
                if (s.size > s.need) { s.parts = [Buffer.concat(s.parts, s.size).subarray(0, s.need)]; s.size = s.need; }
                this.flush(pid, s, out);
            }
        }
        flush(i);
        return out.length === 1 ? out[0] : Buffer.concat(out);
    }

    stats() {
        const o = {};
        for (const pid of Object.keys(this.st)) { o[pid] = { errors: this.st[pid].errors, lastError: this.st[pid].lastError, ok: !!this.st[pid].cfg }; }
        return o;
    }
}

module.exports = { LatmToAdts };
