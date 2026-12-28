// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nav Roudsari. See LICENSE and NOTICE.
/*
 * tsseg.js: cut a live MPEG-TS stream (as sent by an HDHomeRun) into segments
 * that each start on a video keyframe, with the latest PAT/PMT prepended.
 *
 * Runs in Samsung's TV service runtime (Node 18) or plain Node.
 * No dependencies.
 *
 *   const seg = new Segmenter({ targetSec: 2 });
 *   seg.on('segment', s => ...);   // { seq, duration, data: Buffer, videoType, meta }: meta = layout at its start
 *   seg.on('info', i => ...);      // { videoPid, videoType, audioPids, subtitlePids }: on any PMT change
 *   seg.write(chunk);              // feed bytes as they arrive
 */
'use strict';

const EventEmitter = require('events');
const { crc32 } = require('./retime.js');

const TS = 188;
const PTS_WRAP = 2 ** 33;
const VIDEO_TYPES = { 0x01: 'mpeg1', 0x02: 'mpeg2', 0x1b: 'h264', 0x24: 'hevc' };
const MAX_SUB_PES = 64 * 1024;                   // a subtitle PES being put together (real ones: a few KB)
// The segment being built is a list of packet copies (~450 bytes each in memory, not 188).
const MAX_PARTS = 140000;                       // ~26 MB of packets, ~60 MB in memory: maxSec at ~20 Mbit/s is ~133k
// Cuts follow video timestamps: with no video PES for this many packets (the picture stopped,
// sound carrying on) the segment is closed rather than left to grow (~7.5 MB; a few minutes of sound).
const NO_VIDEO_PKTS = 40000;

class Segmenter extends EventEmitter {
    constructor(opts = {}) {
        super();
        this.targetSec = opts.targetSec || 2;
        this.maxSec = opts.maxSec || 10;          // force a cut even without a keyframe (bad signal)
        this.leftover = null;
        this.pmtPid = -1;
        this.videoPid = -1;
        this.videoType = null;
        this.audioPids = [];
        this.subtitlePids = [];
        this.subtitleStreams = [];                 // [{ pid, lang, type, compositionPage, ancillaryPage }]
        this.subPid = -1;                          // the subtitle stream being extracted
        this.subParts = null;
        this.subWant = 0;
        this.subBytes = 0;
        this.patPkt = null;
        this.pmtPkt = null;
        this.parts = null;                         // packet chunks of the segment being built
        this.partBytes = 0;                        // total bytes across this.parts (multiple of TS)
        this._runBuf = null;                       // transient aligned-run state during write()
        this._runStart = -1;
        this._runEnd = -1;
        this.segStartPts = -1;
        this.lastVideoPts = -1;
        this.sinceVideo = 0;                       // packets added since the last video timestamp
        this.seq = 0;
        this.pmtSig = null;
    }

    _flushRun() {
        if (this._runStart < 0) { return; }
        if (this.parts) {
            const slice = Buffer.from(this._runBuf.subarray(this._runStart, this._runEnd));
            this.parts.push(slice);
            this.partBytes += slice.length;
        }
        this._runStart = -1;
        this._runEnd = -1;
    }

    // Feed bytes. Emits 'aligned' once whole, in-sync packets have been added to the current
    // segment, so live pass-through readers can pump.
    write(chunk) {
        let buf = this.leftover ? Buffer.concat([this.leftover, chunk]) : chunk;
        let i = 0, any = false;
        this._runBuf = buf;
        this._runStart = -1;
        this._runEnd = -1;
        while (i + TS <= buf.length) {
            if (buf[i] !== 0x47) {                 // lost sync: find the next 0x47 that repeats 188 bytes on
                this._flushRun();
                let j = i + 1;
                while (j + TS < buf.length && !(buf[j] === 0x47 && buf[j + TS] === 0x47)) { j++; }
                i = j;
                continue;
            }
            any = true;
            this._packet(buf.subarray(i, i + TS), i);
            i += TS;
        }
        this._flushRun();
        this._runBuf = null;
        this.leftover = i < buf.length ? Buffer.from(buf.subarray(i)) : null;
        if (any && this.listenerCount('aligned')) { this.emit('aligned'); }
    }

    // Throw away the segment being built (tuner reconnect, timestamp jump) and restart on the next
    // keyframe. Its number is used up, so a player part-way through it can never be handed the
    // replacement's bytes at the old offset.
    discard() {
        this._runStart = -1;
        this._runEnd = -1;
        if (this.parts) { this.seq++; }
        this.parts = null;
        this.partBytes = 0;
        this.discontinuity = true;
    }

    _packet(p, pos) {
        const pid = ((p[1] & 0x1f) << 8) | p[2];
        const pusi = (p[1] & 0x40) !== 0;
        const afc = (p[3] >> 4) & 0x3;
        let off = 4;
        let rai = false;
        if (afc & 0x2) {                           // adaptation field
            const len = p[4];
            if (len > 0) { rai = (p[5] & 0x40) !== 0; }
            off = 5 + len;
        }
        const hasPayload = (afc & 0x1) !== 0 && off < TS;

        const tei = (p[1] & 0x80) !== 0;           // the tuner flagged this packet as damaged
        if (pid === 0 && pusi && hasPayload && !tei) { this._pat(p, off); }
        else if (pid === this.pmtPid && pusi && hasPayload && !tei) { this._pmt(p, off); }

        // Subtitle data has no checksum of its own: a packet the tuner marks as damaged is left out
        // (the subtitle it belongs to is dropped rather than drawn wrong).
        if (pid === this.subPid && hasPayload) {
            if (tei) { this.subParts = null; } else { this._subPacket(p.subarray(off), pusi); }
        }

        // A damaged packet's timestamp can't be trusted (a bad one would cut a long segment and
        // put a false jump in the timeline): it is skipped, and the next good one times the cut.
        if (pid === this.videoPid && pusi && hasPayload && !tei) {
            const pes = parsePes(p, off);
            if (pes && pes.dts >= 0) {
                const key = rai || isKeyframe(this.videoType, p.subarray(pes.payloadOff));
                // Segment timing uses DTS: with B-frames, PTS runs backwards in decode order.
                this._videoStart(pes.dts, key);
                this.lastVideoPts = pes.dts;
                this.sinceVideo = 0;
            }
        }
        if (this.parts) {
            if (this._runBuf && pos !== undefined) {
                if (this._runStart < 0) { this._runStart = pos; this._runEnd = pos + TS; }
                else if (this._runEnd === pos) { this._runEnd += TS; }
                else { this._flushRun(); this._runStart = pos; this._runEnd = pos + TS; }
            } else {
                const cp = Buffer.from(p);
                this.parts.push(cp);
                this.partBytes += cp.length;
            }
            const totalBytes = this.partBytes + (this._runStart >= 0 ? this._runEnd - this._runStart : 0);
            // Cuts only happen on video timestamps: if the picture stops while the rest flows on,
            // close the segment rather than let it grow without end.
            if (++this.sinceVideo > NO_VIDEO_PKTS || totalBytes > MAX_PARTS * TS) { this._restart(); }
        }
    }

    // Close the segment being built at its last good timestamp (if any) and start again on the
    // next keyframe, flagged as a discontinuity.
    // Its data runs on past that timestamp (sound with no picture, minutes of it): it is timed by
    // the clock since it began instead (the stream arrives as it is broadcast), and flagged
    // forced, so its size over a short timestamp span isn't taken as the stream's bitrate.
    _restart() {
        this._flushRun();
        const good = ptsDiff(this.lastVideoPts, this.segStartPts) / 90000;
        if (good > 0 && this.parts && this.partBytes > 2 * TS) {
            const wall = this.segWallAt ? (Date.now() - this.segWallAt) / 1000 : 0;
            this._emitSegment(Math.max(good, Math.min(wall, 3600)), true);
            this.parts = null;
            this.partBytes = 0;
        }
        this.discard();
    }

    // Reassemble subtitle PES packets; emits 'subpes' { pts, data, segPts } as each completes.
    _subPacket(payload, pusi) {
        if (pusi) {
            this._subFlush();
            if (payload.length < 6 || payload[0] !== 0 || payload[1] !== 0 || payload[2] !== 1) { this.subParts = null; return; }
            this.subParts = [Buffer.from(payload)];
            this.subBytes = payload.length;
            const len = (payload[4] << 8) | payload[5];
            this.subWant = len ? len + 6 : 0;
        } else if (this.subParts) {
            this.subParts.push(Buffer.from(payload));
            this.subBytes += payload.length;
            // No length given and no next start: a real subtitle PES is a few KB, so stop here.
            if (this.subBytes > MAX_SUB_PES) { this.subParts = null; return; }
        } else { return; }
        if (this.subWant && this.subBytes >= this.subWant) { this._subFlush(); }
    }

    _subFlush() {
        if (!this.subParts) { return; }
        let pes = Buffer.concat(this.subParts);
        this.subParts = null;
        if (this.subWant) { pes = pes.subarray(0, this.subWant); }
        const flags = pes[7], hdrLen = pes[8];
        if (!(flags & 0x80) || hdrLen < 5 || pes.length < 9 + hdrLen) { return; }   // no usable PTS
        const b = pes.subarray(9, 14);
        const pts = ((b[0] >> 1) & 0x07) * 2 ** 30 + (b[1] << 22 | (b[2] >> 1) << 15 | b[3] << 7 | b[4] >> 1);
        // segPts/segActive let the caller place it on the same timeline as the segments.
        this.emit('subpes', { pts, data: pes.subarray(9 + hdrLen), segPts: this.parts ? this.segStartPts : -1 });
    }

    _videoStart(pts, key) {
        if (!this.parts) {
            if (!key || !this.patPkt || !this.pmtPkt) { return; }   // wait for a clean start
            this._begin(pts);
            return;
        }
        const dur = ptsDiff(pts, this.segStartPts) / 90000;
        if (dur < 0 || dur > this.maxSec * 3) {
            // Timestamps jumped (signal glitch, stream restart): close what we have at its last
            // good timestamp and restart on the next keyframe, flagged as a discontinuity.
            this._restart();
            if (key) { this._begin(pts); }
            return;
        }
        if ((key && dur >= this.targetSec) || dur >= this.maxSec) {
            this._emitSegment(dur);
            this._begin(pts);
        }
    }

    _begin(pts) {
        this.parts = [Buffer.from(this.patPkt), Buffer.from(this.pmtPkt)];
        this.partBytes = 2 * TS;
        this.segStartPts = pts;
        this.segWallAt = Date.now();
        this.segDiscontinuity = !!this.discontinuity;
        this.discontinuity = false;
        // The layout this segment starts with (its stored PAT/PMT), kept with it for replay.
        this.segMeta = { videoPid: this.videoPid, pmtPid: this.pmtPid, audioPids: this.audioPids, audioTypes: this.audioTypes, videoType: this.videoType };
    }

    _emitSegment(dur, forced) {
        this._flushRun();
        const data = Buffer.concat(this.parts, this.partBytes);
        this.emit('segment', { seq: this.seq++, duration: Math.max(0.04, dur), data, videoType: this.videoType, startPts: this.segStartPts, discontinuity: !!this.segDiscontinuity, meta: this.segMeta, forced: !!forced });
    }

    // A PSI section in one packet must pass its CRC (one flipped bit would otherwise change the
    // stream's PIDs, and every segment starts with the stored copy). A section running on into
    // further packets can't be checked here: accepted only once the same start has been seen twice.
    _psiOk(p, s) {
        if (s + 3 > TS) { return false; }
        const secLen = ((p[s + 1] & 0x0f) << 8) | p[s + 2];
        if (secLen < 9 || secLen > 1021) { return false; }
        if (s + 3 + secLen <= TS) { return crc32(p, s, s + 3 + secLen) === 0; }
        // Its CRC is in a later packet: it's only taken once the same section start has been seen
        // twice (one damaged copy isn't enough). Tables repeat several times a second, so this
        // costs a fraction of a second at most.
        const key = p[s], cand = this.psiCand || (this.psiCand = {});
        const seen = cand[key];
        if (seen && seen.equals(p.subarray(s))) { return true; }
        cand[key] = Buffer.from(p.subarray(s));
        return false;
    }

    _pat(p, off) {
        const s = off + 1 + p[off];                // skip pointer field
        if (s >= TS || p[s] !== 0x00 || !this._psiOk(p, s)) { return; }
        const secLen = ((p[s + 1] & 0x0f) << 8) | p[s + 2];
        const end = Math.min(s + 3 + secLen - 4, TS);
        for (let i = s + 8; i + 4 <= end; i += 4) {
            const prog = (p[i] << 8) | p[i + 1];
            const pmt = ((p[i + 2] & 0x1f) << 8) | p[i + 3];
            if (prog !== 0) { this.pmtPid = pmt; break; }
        }
        this.patPkt = Buffer.from(p);
    }

    _pmt(p, off) {
        const s = off + 1 + p[off];
        if (s >= TS || p[s] !== 0x02 || !this._psiOk(p, s)) { return; }
        const secLen = ((p[s + 1] & 0x0f) << 8) | p[s + 2];
        const end = Math.min(s + 3 + secLen - 4, TS);
        const progInfoLen = ((p[s + 10] & 0x0f) << 8) | p[s + 11];
        let i = s + 12 + progInfoLen;
        let video = -1, vtype = null;
        const audio = [], subs = [], subStreams = [], audioTypes = {};
        while (i + 5 <= end) {
            const type = p[i];
            const epid = ((p[i + 1] & 0x1f) << 8) | p[i + 2];
            const esInfo = ((p[i + 3] & 0x0f) << 8) | p[i + 4];
            if (i + 5 + esInfo > end && !(s + 3 + secLen > TS)) { return; }   // an entry runs past the section: malformed
            if (VIDEO_TYPES[type] && video < 0) { video = epid; vtype = VIDEO_TYPES[type]; }
            else if ([0x03, 0x04, 0x0f, 0x11, 0x81].indexOf(type) >= 0) { audio.push(epid); audioTypes[epid] = type; }
            else if (type === 0x06) {
                // Private data: DVB subtitles carry descriptor 0x59; AC-3/E-AC-3 carry 0x6a/0x7a, AAC 0x7c.
                // Anything else private is noted as 'other' audio: it may be sound we can't name.
                let known = false;
                for (let d = i + 5; d + 2 <= i + 5 + esInfo; d += 2 + p[d + 1]) {
                    if (p[d] === 0x59 || p[d] === 0x6a || p[d] === 0x7a || p[d] === 0x7c) { known = true; }
                    if (p[d] === 0x59) {
                        subs.push(epid);
                        for (let k = d + 2; k + 8 <= d + 2 + p[d + 1]; k += 8) {
                            subStreams.push({ pid: epid, lang: String.fromCharCode(p[k], p[k + 1], p[k + 2]), type: p[k + 3],
                                compositionPage: (p[k + 4] << 8) | p[k + 5], ancillaryPage: (p[k + 6] << 8) | p[k + 7] });
                        }
                    }
                    if (p[d] === 0x6a || p[d] === 0x7a) { audio.push(epid); audioTypes[epid] = p[d] === 0x6a ? 'ac3' : 'eac3'; }
                    if (p[d] === 0x7c) { audio.push(epid); audioTypes[epid] = 'aac'; }
                }
                if (!known) { audioTypes[epid] = 'other'; }
            }
            i += 5 + esInfo;
        }
        this.pmtPkt = Buffer.from(p);
        // Any change to the streams counts, sound included (a new audio-description track, the main
        // sound moving PID): the HD sound fix and quick start follow audioPids/audioTypes.
        const sig = JSON.stringify([video, vtype, audio, audioTypes, subStreams]);
        if (sig !== this.pmtSig) {
            this.pmtSig = sig;
            const subsChanged = JSON.stringify(subStreams) !== JSON.stringify(this.subtitleStreams);
            // The picture moved or went (a part-time channel closing): the segment being built is
            // cut by video timestamps, so close it now and start again on the new picture's keyframe.
            if (video !== this.videoPid && this.parts) { this._restart(); }
            this.videoPid = video;
            this.videoType = vtype;
            this.audioPids = audio;
            this.audioTypes = audioTypes;              // pid -> stream type (3/4 MPEG audio, 0x0f/0x11 AAC) or 'ac3'/'eac3'
            this.subtitlePids = subs;
            this.subtitleStreams = subStreams;
            // Prefer English; otherwise the first subtitle stream.
            const pick = subStreams.find(x => x.lang.toLowerCase() === 'eng') || subStreams[0];
            if (subsChanged || !pick) { this.subPid = pick ? pick.pid : -1; this.subParts = null; }
            this.emit('info', { videoPid: video, videoType: vtype, audioPids: audio, subtitlePids: subs, subtitleStreams: subStreams, subtitle: pick || null });
        }
    }
}

function parsePes(p, off) {
    if (off + 9 > TS || p[off] !== 0 || p[off + 1] !== 0 || p[off + 2] !== 1) { return null; }
    const flags = p[off + 7];
    const hdrLen = p[off + 8];
    const ts = o => {
        const b = p.subarray(o, o + 5);
        return ((b[0] >> 1) & 0x07) * 2 ** 30 + (b[1] << 22 | (b[2] >> 1) << 15 | b[3] << 7 | b[4] >> 1);
    };
    let pts = -1, dts = -1;
    if ((flags & 0x80) && off + 14 <= TS) { pts = ts(off + 9); dts = pts; }
    if ((flags & 0xc0) === 0xc0 && off + 19 <= TS) { dts = ts(off + 14); }   // decode order: always moves forward
    return { pts, dts, payloadOff: Math.min(TS, off + 9 + hdrLen) };
}

// Look for the start of a decodable picture in the first bytes of a video PES payload.
function isKeyframe(type, b) {
    for (let i = 0; i + 4 < b.length; i++) {
        if (b[i] !== 0 || b[i + 1] !== 0 || b[i + 2] !== 1) { continue; }
        const c = b[i + 3];
        if (type === 'mpeg2' || type === 'mpeg1') {
            if (c === 0xb3 || c === 0xb8) { return true; }          // sequence or GOP header
        } else if (type === 'h264') {
            const nal = c & 0x1f;
            if (nal === 5 || nal === 7) { return true; }           // IDR slice or SPS (broadcast I-frames carry SPS)
        } else if (type === 'hevc') {
            const nal = (c >> 1) & 0x3f;
            if ((nal >= 16 && nal <= 21) || nal === 32 || nal === 33) { return true; }   // IRAP, VPS, SPS
        }
    }
    return false;
}

function ptsDiff(a, b) {
    let d = a - b;
    if (d < -PTS_WRAP / 2) { d += PTS_WRAP; }
    if (d > PTS_WRAP / 2) { d -= PTS_WRAP; }
    return d;
}

module.exports = { Segmenter, isKeyframe, parsePes, ptsDiff };
