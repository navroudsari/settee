// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nav Roudsari. See LICENSE and NOTICE.
/*
 * retime.js: slow motion for instant replay.
 *
 * The TV's player has no slow motion for live streams, so the stream is slowed down instead:
 * every timestamp (video PTS/DTS and the PCR clock) is stretched by k from the first one seen,
 * and the player shows each frame k times as long. Sound and subtitles can't be stretched, so
 * they are dropped and the PMT is rewritten to list only the video stream. A PCR carried on a
 * dropped stream is kept as a PCR-only packet.
 *
 *   const r = new Retimer(2, { videoPid, pmtPid });
 *   out = r.run(chunk);   // whole 188-byte packets in, whole packets out (a new Buffer)
 *
 * No dependencies. Runs in Samsung's TV service runtime (Node 18) or plain Node.
 */
'use strict';

const TS = 188;
const WRAP = 2 ** 33;

function d33(a, b) { let d = (a - b) % WRAP; if (d < 0) { d += WRAP; } return d > WRAP / 2 ? d - WRAP : d; }
function m33(v) { v %= WRAP; return v < 0 ? v + WRAP : v; }

const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i << 24;
        for (let j = 0; j < 8; j++) { c = (c & 0x80000000) ? ((c << 1) ^ 0x04c11db7) : (c << 1); }
        t[i] = c >>> 0;
    }
    return t;
})();

function crc32(b, from, to) {
    let c = 0xffffffff;
    for (let i = from; i < to; i++) { c = ((c << 8) ^ CRC_TABLE[((c >>> 24) ^ b[i]) & 0xff]) >>> 0; }
    return c >>> 0;
}

function readTs(b, o) {
    return ((b[o] >> 1) & 7) * 2 ** 30 + (b[o + 1] << 22) + ((b[o + 2] >> 1) << 15) + (b[o + 3] << 7) + (b[o + 4] >> 1);
}

function writeTs(b, o, v) {
    const hi = Math.floor(v / 2 ** 30) & 7, lo = v % 2 ** 30;
    b[o] = (b[o] & 0xf0) | (hi << 1) | 1;
    b[o + 1] = (lo >> 22) & 0xff;
    b[o + 2] = (((lo >> 15) & 0x7f) << 1) | 1;
    b[o + 3] = (lo >> 7) & 0xff;
    b[o + 4] = ((lo & 0x7f) << 1) | 1;
}

function readPcr(b, o) { return b[o] * 2 ** 25 + (b[o + 1] << 17) + (b[o + 2] << 9) + (b[o + 3] << 1) + (b[o + 4] >> 7); }

function writePcr(b, o, base) {
    const ext = ((b[o + 4] & 1) << 8) | b[o + 5];
    const lo = base % 2 ** 25;
    b[o] = Math.floor(base / 2 ** 25) & 0xff;
    b[o + 1] = (lo >> 17) & 0xff;
    b[o + 2] = (lo >> 9) & 0xff;
    b[o + 3] = (lo >> 1) & 0xff;
    b[o + 4] = ((lo & 1) << 7) | 0x7e | ((ext >> 8) & 1);
    b[o + 5] = ext & 0xff;
}

class Retimer {
    constructor(k, info) {
        this.k = k;
        this.videoPid = info.videoPid;
        this.pmtPid = info.pmtPid;
        this.pts0 = null;
        this.pcr0 = null;
    }

    stretchPts(v) {
        if (this.pts0 === null) { this.pts0 = v; }
        return m33(this.pts0 + d33(v, this.pts0) * this.k);
    }

    stretchPcr(v) {
        if (this.pcr0 === null) { this.pcr0 = v; }
        return m33(this.pcr0 + d33(v, this.pcr0) * this.k);
    }

    // The PMT with only the video stream left in it (single-packet PMTs; others pass as they are).
    pmt(p) {
        if (!(p[1] & 0x40)) { return p; }
        const afc = (p[3] >> 4) & 3;
        let o = 4 + ((afc & 2) ? 1 + p[4] : 0);
        if (!(afc & 1) || o >= TS) { return p; }
        o += 1 + p[o];                                     // pointer field
        if (p[o] !== 0x02) { return p; }
        const secLen = ((p[o + 1] & 0x0f) << 8) | p[o + 2];
        const end = o + 3 + secLen;                         // end of section (CRC included)
        if (end > TS || secLen < 13) { return p; }
        if (crc32(p, o, end) !== 0) { return p; }          // damaged: passed on as it is, for the player to ignore
        const progInfoLen = ((p[o + 10] & 0x0f) << 8) | p[o + 11];
        let i = o + 12 + progInfoLen;
        const keep = [];
        while (i + 5 <= end - 4) {
            const pid = ((p[i + 1] & 0x1f) << 8) | p[i + 2];
            const esLen = ((p[i + 3] & 0x0f) << 8) | p[i + 4];
            if (i + 5 + esLen > end - 4) { return p; }      // an entry runs past the section: malformed
            if (pid === this.videoPid) { keep.push(p.subarray(i, i + 5 + esLen)); }
            i += 5 + esLen;
        }
        if (!keep.length) { return p; }
        if (o + 12 + progInfoLen + keep.reduce((n, e) => n + e.length, 0) + 4 > TS) { return p; }
        const out = Buffer.alloc(TS, 0xff);
        p.copy(out, 0, 0, o + 12 + progInfoLen);           // header, pointer, PMT header, program info
        let w = o + 12 + progInfoLen;
        for (const e of keep) { e.copy(out, w); w += e.length; }
        const newLen = w + 4 - (o + 3);
        out[o + 1] = (out[o + 1] & 0xf0) | ((newLen >> 8) & 0x0f);
        out[o + 2] = newLen & 0xff;
        out.writeUInt32BE(crc32(out, o, w), w);
        return out;
    }

    run(buf) {
        const out = [];
        let runStart = -1, i = 0;
        const flush = end => { if (runStart >= 0) { out.push(buf.subarray(runStart, end)); runStart = -1; } };
        for (; i + TS <= buf.length; i += TS) {
            const src = buf.subarray(i, i + TS);
            if (src[0] !== 0x47) { flush(i); continue; }
            const pid = ((src[1] & 0x1f) << 8) | src[2];
            const afc = (src[3] >> 4) & 3;
            const hasPcr = (afc & 2) && src[4] >= 7 && (src[5] & 0x10);
            if (pid === 0) { if (runStart < 0) { runStart = i; } continue; }    // PAT (untouched)
            if (pid === this.pmtPid) { flush(i); out.push(this.pmt(src)); continue; }
            if (pid !== this.videoPid) {
                flush(i);
                if (!hasPcr) { continue; }                 // sound, subtitles, data: dropped
                const q = Buffer.alloc(TS, 0xff);          // keep its clock only
                q[0] = 0x47; q[1] = src[1] & 0x1f; q[2] = src[2]; q[3] = 0x20 | (src[3] & 0x0f);
                q[4] = 183; q[5] = 0x10;
                src.copy(q, 6, 6, 12);
                writePcr(q, 6, this.stretchPcr(readPcr(q, 6)));
                out.push(q);
                continue;
            }
            const hasPes = (src[1] & 0x40) && (afc & 1);
            if (!hasPcr && !hasPes) {                      // video continuation packet: untouched, zero-copy
                if (runStart < 0) { runStart = i; }
                continue;
            }
            flush(i);
            const p = Buffer.from(src);
            if (hasPcr) { writePcr(p, 6, this.stretchPcr(readPcr(p, 6))); }
            if (hasPes) {                                  // a PES starts here: stretch its PTS/DTS
                const o = 4 + ((afc & 2) ? 1 + p[4] : 0);
                if (o + 14 <= TS && p[o] === 0 && p[o + 1] === 0 && p[o + 2] === 1) {
                    const flags = p[o + 7] >> 6;
                    if (flags & 2) { writeTs(p, o + 9, this.stretchPts(readTs(p, o + 9))); }
                    if (flags === 3 && o + 19 <= TS) { writeTs(p, o + 14, this.stretchPts(readTs(p, o + 14))); }
                }
            }
            out.push(p);
        }
        flush(i);
        return out.length === 1 ? out[0] : Buffer.concat(out);
    }
}

/*
 * Slow-motion start (a test). The TV's player won't start until it holds 4 s of picture and
 * sound (counted in programme time), and a new channel only arrives in real time. Here the first
 * W seconds of picture are stretched to T = k*W seconds, with silence in place of their sound, so
 * the player starts after W seconds. The stretch eases in: it starts slow (2T/W - 1 times slower)
 * and speeds up evenly to normal speed right at the end (m = a*c + b*c^2, m' = 1 at c = W), so the
 * picture spins up rather than jumping from slow motion to normal. Afterwards everything runs at
 * normal speed, T - W seconds later on the player's clock. The silent frames go into the stream just ahead of the picture
 * they belong with, as a broadcast would be laid out, not all at once.
 * Only for MPEG audio (MP2, Freeview SD): a header followed by zeros is a valid silent frame.
 */
const MP2_RATES = { 1: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384], 0: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160] };
const MP2_FREQ = { 1: [44100, 48000, 32000], 0: [22050, 24000, 16000] };

// The first MPEG audio Layer II frame header in a PES payload: { bytes, ticks, header } or null.
function mp2Header(b) {
    for (let i = 0; i + 4 <= b.length; i++) {
        if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) { continue; }
        const id = (b[i + 1] >> 3) & 1, layer = (b[i + 1] >> 1) & 3;
        if (layer !== 2) { continue; }
        const br = MP2_RATES[id][b[i + 2] >> 4], fr = MP2_FREQ[id][(b[i + 2] >> 2) & 3];
        if (!br || !fr) { continue; }
        const h = Buffer.from(b.subarray(i, i + 4));
        h[1] |= 1;                                          // no CRC
        h[2] &= ~2;                                         // no padding
        return { bytes: Math.floor(144000 * br / fr), ticks: Math.round(1152 * 90000 / fr), header: h };
    }
    return null;
}

// One PES as whole TS packets on a PID (continuity counters are numbered on the way out).
function packetize(pid, pes) {
    const out = [];
    for (let off = 0, first = true; off < pes.length; first = false) {
        const q = Buffer.alloc(TS, 0xff);
        q[0] = 0x47; q[1] = (first ? 0x40 : 0) | ((pid >> 8) & 0x1f); q[2] = pid & 0xff;
        const left = pes.length - off;
        if (left >= 184) { q[3] = 0x10; pes.copy(q, 4, off, off + 184); off += 184; }
        else {
            const af = 184 - left - 1;
            q[3] = 0x30; q[4] = af;
            if (af > 0) { q[5] = 0x00; }
            pes.copy(q, 5 + af, off, off + left);
            off += left;
        }
        out.push(q);
    }
    return out;
}

// The silent frame for an audio stream: MPEG audio only. (Silent AAC frames for HD were tried:
// valid ones, matched to the broadcast's own settings and frame size, still left a 2025 Samsung
// with no sound on BBC One HD, so HD channels start normally.)
function silenceFor(type, payload) {
    if (type !== 3 && type !== 4) { return null; }
    const f = mp2Header(payload);
    if (!f) { return null; }
    const data = Buffer.alloc(f.bytes);
    f.header.copy(data, 0);
    return { data, ticks: f.ticks };
}

const LEAD = 0.3 * 90000;                       // silence goes in this far ahead of the picture

class RampRetimer {
    constructor(k, w, info) {
        this.k = k;
        this.w = w * 90000;
        this.a = 2 * k - 1;                       // ease-in curve: m(c) = a*c + b*c^2 (ticks)
        this.b = (1 - k) / this.w;
        this.videoPid = info.videoPid;
        this.audio = info.audioTypes || {};
        this.pts0 = null;
        this.pcr0 = null;
        this.drop = {};
        this.mp2 = {};                           // audio PID -> { sid, frame: { data, ticks }, next (ticks from pts0) }
        this.cc = {};
        this.vNow = 0;                           // the picture's place on the player's clock (ticks from pts0)
    }

    // SD only: MPEG-2 picture and every audio stream MPEG audio. Any other sound (AAC, Dolby,
    // unknown) can't be filled with silence and would end up out of step.
    static usable(audioTypes, videoType) {
        const pids = Object.keys(audioTypes || {});
        return (videoType === undefined || videoType === 'mpeg2') && pids.length > 0 && pids.every(p => audioTypes[p] === 3 || audioTypes[p] === 4);
    }

    map(v, origin) {
        const c = d33(v, origin);
        if (c < 0) { return v; }
        return m33(c < this.w ? origin + Math.round(this.a * c + this.b * c * c) : v + (this.k - 1) * this.w);
    }

    number(q) {
        const pid = ((q[1] & 0x1f) << 8) | q[2];
        if (!(q[3] & 0x10) || pid === 0x1fff) { return q; }
        const c = this.cc[pid] = this.cc[pid] === undefined ? (q[3] & 0x0f) : (this.cc[pid] + 1) & 0x0f;
        q[3] = (q[3] & 0xf0) | c;
        return q;
    }

    // Silent frames due up to the picture's place (plus a little lead), never past the stretch.
    silenceUpTo(out) {
        const end = this.k * this.w;
        for (const pid of Object.keys(this.mp2)) {
            const a = this.mp2[pid];
            while (a.next < end - a.frame.ticks / 2 && a.next <= this.vNow + LEAD) {
                const frame = a.frame.data;
                const pes = Buffer.alloc(14 + frame.length);
                pes[0] = 0; pes[1] = 0; pes[2] = 1; pes[3] = a.sid;
                pes.writeUInt16BE(8 + frame.length, 4);
                pes[6] = 0x80; pes[7] = 0x80; pes[8] = 5; pes[9] = 0x21;
                writeTs(pes, 9, m33(this.pts0 + a.next));
                frame.copy(pes, 14);
                for (const q of packetize(+pid, pes)) { out.push(this.number(q)); }
                a.next += a.frame.ticks;
            }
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
            const afc = (src[3] >> 4) & 3, pusi = (src[1] & 0x40) !== 0;
            const hasPcr = (afc & 2) && src[4] >= 7 && (src[5] & 0x10);
            if (pid === 0 || pid === 0x1fff) { if (runStart < 0) { runStart = i; } continue; }
            const o = 4 + ((afc & 2) ? 1 + src[4] : 0);
            const pes = pusi && (afc & 1) && o + 14 <= TS && src[o] === 0 && src[o + 1] === 0 && src[o + 2] === 1;
            const flags = pes ? src[o + 7] >> 6 : 0;
            if (pid === this.videoPid && pes && (flags & 2) && this.pts0 === null) { this.pts0 = readTs(src, o + 9); }
            if (this.pts0 === null) {
                if (pid !== this.videoPid && this.audio[pid] === undefined && !pes && !hasPcr) { if (runStart < 0) { runStart = i; } }   // tables
                else { flush(i); }
                continue;
            }
            if (pid === this.videoPid && !hasPcr && !pes) {   // video continuation packet: untouched, zero-copy
                if (runStart < 0) { runStart = i; }
                continue;
            }
            flush(i);
            const p = Buffer.from(src);
            if (hasPcr) {
                const v = readPcr(p, 6);
                if (this.pcr0 === null) { this.pcr0 = v; }
                writePcr(p, 6, this.map(v, this.pcr0));
            }
            if (pid !== this.videoPid) {
                if (pes && this.audio[pid] !== undefined && !this.mp2[pid]) {
                    const f = silenceFor(this.audio[pid], src.subarray(o + 9 + src[o + 8], TS));
                    if (f) { this.mp2[pid] = { sid: src[o + 3], frame: f, next: 0 }; this.silenceUpTo(out); }
                }
                if (pes) {
                    this.drop[pid] = (flags & 2) ? d33(readTs(p, o + 9), this.pts0) < this.w : !!this.drop[pid];
                    if (!this.drop[pid]) {
                        if (flags & 2) { writeTs(p, o + 9, this.map(readTs(p, o + 9), this.pts0)); }
                        if (flags === 3 && o + 19 <= TS) { writeTs(p, o + 14, this.map(readTs(p, o + 14), this.pts0)); }
                    }
                }
                if (this.drop[pid]) {
                    if (!hasPcr) { continue; }
                    const q = Buffer.alloc(TS, 0xff);  // keep its clock only
                    q[0] = 0x47; q[1] = p[1] & 0x1f; q[2] = p[2]; q[3] = 0x20 | (p[3] & 0x0f); q[4] = 183; q[5] = 0x10;
                    p.copy(q, 6, 6, 12);
                    out.push(q);
                    continue;
                }
                out.push(this.number(p));
                continue;
            }
            if (pes) {
                if (flags & 2) {
                    const m = this.map(readTs(p, o + 9), this.pts0);
                    writeTs(p, o + 9, m);
                    this.vNow = Math.max(this.vNow, d33(m, this.pts0));
                }
                if (flags === 3 && o + 19 <= TS) { writeTs(p, o + 14, this.map(readTs(p, o + 14), this.pts0)); }
                this.silenceUpTo(out);
            }
            out.push(p);
        }
        flush(i);
        return out.length === 1 ? out[0] : Buffer.concat(out);
    }
}

module.exports = { Retimer, RampRetimer, mp2Header, crc32, readTs, writeTs, readPcr, writePcr };
