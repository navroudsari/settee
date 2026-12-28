// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nav Roudsari. See LICENSE and NOTICE.
/*
 * dvbsub.js: DVB bitmap subtitle decoder (ETSI EN 300 743), as used by Freeview.
 *
 *   const dec = new DvbSubDecoder({ compositionPage, ancillaryPage });
 *   const sets = dec.decode(pesPayload, pts);   // 0..n finished display sets
 *   // set = { pts, timeout, width, height, regions: [{ x, y, w, h, rgba: Uint8Array }] }
 *
 * Supports page/region/CLUT/object/display-definition segments, 2/4/8-bit run-length
 * pixel strings with map tables, default CLUTs, page states and field interlacing.
 * No dependencies. Node 18 / modern browsers.
 */
'use strict';

const MAX_W = 1920, MAX_H = 1080;   // the largest display a DVB subtitle stream can define
const MAX_REGIONS = 16;             // regions on a page (Freeview uses one or two)
const MAX_PIXELS = 2 * MAX_W * MAX_H;   // all regions together
const MAX_OBJECTS = 32;             // objects placed in one region
// One PES normally finishes one display set. A damaged one can name a page again and again: each
// would be a full set of images, so only the last few are kept (what a dropped one drew is given
// back), the sets kept may draw at most MAX_PIXELS together, and past MAX_PAGES page segments the
// rest of the PES is ignored (each set is drawn as it finishes, so this bounds the work too).
const MAX_SETS = 2;
const MAX_PAGES = 8;

class Bits {
    constructor(buf, pos, end) { this.b = buf; this.p = pos * 8; this.end = end * 8; }
    get(n) {
        let v = 0;
        for (let i = 0; i < n; i++) {
            if (this.p >= this.end) { this.overrun = true; return v << (n - i - 1); }
            v = (v << 1) | ((this.b[this.p >> 3] >> (7 - (this.p & 7))) & 1);
            this.p++;
        }
        return v;
    }
    peek(n) { const p = this.p; const v = this.get(n); this.p = p; this.overrun = false; return v; }
    align() { this.p = (this.p + 7) & ~7; }
    get bytePos() { return this.p >> 3; }
}

function clamp(v) { return v < 0 ? 0 : v > 255 ? 255 : Math.round(v); }

// ITU-R BT.601 (limited range), as broadcast. Y = 0 means fully transparent.
function yuvToRgba(y, cr, cb, t) {
    if (y === 0) { return [0, 0, 0, 0]; }
    const yy = 1.164 * (y - 16);
    return [clamp(yy + 1.596 * (cr - 128)), clamp(yy - 0.813 * (cr - 128) - 0.392 * (cb - 128)), clamp(yy + 2.017 * (cb - 128)), 255 - t];
}

// Default CLUTs (EN 300 743 section 10).
function defaultClut() {
    const c2 = [[0, 0, 0, 0], [255, 255, 255, 255], [0, 0, 0, 255], [127, 127, 127, 255]];
    const c4 = [];
    for (let i = 0; i < 16; i++) {
        if (i === 0) { c4.push([0, 0, 0, 0]); continue; }
        const v = i < 8 ? 255 : 127;
        c4.push([(i & 1) ? v : 0, (i & 2) ? v : 0, (i & 4) ? v : 0, 255]);
    }
    const c8 = [];
    for (let i = 0; i < 256; i++) {
        if (i < 8) {
            c8.push(i === 0 ? [0, 0, 0, 0] : [(i & 1) ? 255 : 0, (i & 2) ? 255 : 0, (i & 4) ? 255 : 0, 191]);
            continue;
        }
        const lo = (bit, a, b) => ((i & bit) ? a : 0) + b;
        switch (i & 0x88) {
            case 0x00: c8.push([lo(1, 85, 0) + lo(0x10, 170, 0), lo(2, 85, 0) + lo(0x20, 170, 0), lo(4, 85, 0) + lo(0x40, 170, 0), 255]); break;
            case 0x08: c8.push([lo(1, 85, 0) + lo(0x10, 170, 0), lo(2, 85, 0) + lo(0x20, 170, 0), lo(4, 85, 0) + lo(0x40, 170, 0), 127]); break;
            case 0x80: c8.push([127 + lo(1, 43, 0) + lo(0x10, 85, 0), 127 + lo(2, 43, 0) + lo(0x20, 85, 0), 127 + lo(4, 43, 0) + lo(0x40, 85, 0), 255]); break;
            default: c8.push([lo(1, 43, 0) + lo(0x10, 85, 0), lo(2, 43, 0) + lo(0x20, 85, 0), lo(4, 43, 0) + lo(0x40, 85, 0), 255]); break;
        }
    }
    return { 2: c2, 4: c4, 8: c8 };
}

const DEPTH = { 1: 2, 2: 4, 3: 8 };
const MAP_2_4 = [0x0, 0x7, 0x8, 0xf];
const MAP_2_8 = [0x00, 0x77, 0x88, 0xff];
const MAP_4_8 = Array.from({ length: 16 }, (_, i) => i * 0x11);

class DvbSubDecoder {
    constructor(opts = {}) {
        this.compPage = opts.compositionPage == null ? -1 : opts.compositionPage;
        this.ancPage = opts.ancillaryPage == null ? -1 : opts.ancillaryPage;
        this.reset();
        this.display = { width: 720, height: 576, x: 0, y: 0 };
        this.stats = { pes: 0, sets: 0, errors: 0, lastError: null };
        this.budget = MAX_PIXELS;   // pixels the PES being decoded may still draw (see decode)
    }

    reset() {
        this.regions = new Map();   // id -> { w, h, depth, clut, buf: Uint8Array, objects: [] , version }
        this.cluts = new Map();     // id -> { 2: [...], 4: [...], 8: [...] }
        this.page = null;           // { timeout, version, regions: [{ id, x, y }] }
        this.pending = null;        // display set being built
    }

    decode(data, pts) {
        this.stats.pes++;
        const out = [];
        this.budget = MAX_PIXELS;
        let pages = 0;
        // A set about to finish: the oldest kept one makes way first, so what it drew is given
        // back before the new one is drawn.
        const finish = () => {
            if (!this.pending || !this.page) { return; }
            if (out.length >= MAX_SETS) { this.budget += out.shift().pixels; this.stats.dropped = (this.stats.dropped || 0) + 1; }
            const d = this._finish();
            if (d) { out.push(d); }
        };
        try {
            let p = 0;
            if (data[0] === 0x20) { p = 2; }            // data_identifier, subtitle_stream_id
            while (p + 6 <= data.length && data[p] === 0x0f) {
                const type = data[p + 1];
                const pageId = (data[p + 2] << 8) | data[p + 3];
                const len = (data[p + 4] << 8) | data[p + 5];
                const s = p + 6, e = Math.min(data.length, s + len);
                const mine = this.compPage < 0 || pageId === this.compPage || pageId === this.ancPage;
                if (mine) {
                    if (type === 0x10 && ++pages > MAX_PAGES) { this.stats.dropped = (this.stats.dropped || 0) + 1; break; }
                    if (type === 0x10) { finish(); this._page(data, s, e, pts); }
                    else if (type === 0x11) { this._region(data, s, e); }
                    else if (type === 0x12) { this._clut(data, s, e); }
                    else if (type === 0x13) { this._object(data, s, e); }
                    else if (type === 0x14) { this._displayDef(data, s, e); }
                    else if (type === 0x80) { finish(); }
                }
                p = e;
            }
        } catch (err) {
            this.stats.errors++;
            this.stats.lastError = err.message;
        }
        return out;
    }

    // ---- segments

    _page(d, s, e, pts) {
        if (s + 2 > e) { return; }
        const timeout = d[s];
        const state = (d[s + 1] >> 2) & 3;
        if (state === 1 || state === 2) { this.regions.clear(); this.cluts.clear(); }   // acquisition point / mode change
        // Each region named once, and only a few: a damaged page naming one full-screen region
        // hundreds of times would otherwise mean hundreds of full-screen images.
        const regions = [], seen = new Set();
        for (let i = s + 2; i + 6 <= e && regions.length < MAX_REGIONS; i += 6) {
            if (seen.has(d[i])) { this.stats.badRegions = (this.stats.badRegions || 0) + 1; continue; }
            seen.add(d[i]);
            regions.push({ id: d[i], x: (d[i + 2] << 8) | d[i + 3], y: (d[i + 4] << 8) | d[i + 5] });
        }
        this.page = { timeout, regions };
        this.pending = { pts };
    }

    _region(d, s, e) {
        if (s + 10 > e) { return; }
        const id = d[s];
        const fill = (d[s + 1] >> 3) & 1;
        const w = (d[s + 2] << 8) | d[s + 3], h = (d[s + 4] << 8) | d[s + 5];
        const depth = DEPTH[(d[s + 6] >> 2) & 7] || 4;
        const clut = d[s + 7];
        const code8 = d[s + 8], code4 = (d[s + 9] >> 4) & 0xf, code2 = (d[s + 9] >> 2) & 3;
        // No CRC on subtitle data: a corrupt size (up to 65535 x 65535) would mean gigabytes. A region
        // can't be bigger than the screen it is drawn on, so ignore one that is.
        if (!(w > 0 && h > 0 && w <= this.display.width && h <= this.display.height)) { this.stats.badRegions = (this.stats.badRegions || 0) + 1; this.regions.delete(id); return; }
        let r = this.regions.get(id);
        if (!r || r.w !== w || r.h !== h || r.depth !== depth) {
            // Bounded memory: a few regions, and no more pixels in all than two screens' worth.
            let px = w * h;
            for (const [k, o] of this.regions) { if (k !== id) { px += o.w * o.h; } }
            if ((!r && this.regions.size >= MAX_REGIONS) || px > MAX_PIXELS) { this.stats.badRegions = (this.stats.badRegions || 0) + 1; this.regions.delete(id); return; }
            r = { w, h, depth, buf: new Uint8Array(w * h), objects: [] };
            this.regions.set(id, r);
        }
        r.clut = clut;
        if (fill) { r.buf.fill(depth === 8 ? code8 : depth === 4 ? code4 : code2); }
        r.objects = [];
        // No CRC here either: a corrupt length could list thousands of objects, each drawn again in
        // full. A real region has a handful, each placed once.
        const ids = new Set();
        for (let i = s + 10; i + 6 <= e && r.objects.length < MAX_OBJECTS;) {
            const objId = (d[i] << 8) | d[i + 1];
            const otype = d[i + 2] >> 6;
            const x = ((d[i + 2] & 0x0f) << 8) | d[i + 3];
            const y = ((d[i + 4] & 0x0f) << 8) | d[i + 5];
            if (!ids.has(objId)) { ids.add(objId); r.objects.push({ id: objId, x, y }); }
            i += (otype === 1 || otype === 2) ? 8 : 6;
        }
    }

    _clut(d, s, e) {
        if (s + 2 > e) { return; }
        const id = d[s];
        const base = this.cluts.get(id) || defaultClut();
        for (let i = s + 2; i + 2 <= e;) {
            const entry = d[i], flags = d[i + 1];
            let y, cr, cb, t;
            if (flags & 1) {
                if (i + 6 > e) { break; }
                y = d[i + 2]; cr = d[i + 3]; cb = d[i + 4]; t = d[i + 5]; i += 6;
            } else {
                if (i + 4 > e) { break; }
                const v = (d[i + 2] << 8) | d[i + 3];
                y = (v >> 10) << 2; cr = ((v >> 6) & 0xf) << 4; cb = ((v >> 2) & 0xf) << 4; t = (v & 3) << 6; i += 4;
            }
            const rgba = yuvToRgba(y, cr, cb, t);
            if (flags & 0x80) { base[2][entry & 3] = rgba; }
            if (flags & 0x40) { base[4][entry & 15] = rgba; }
            if (flags & 0x20) { base[8][entry & 255] = rgba; }
        }
        this.cluts.set(id, base);
    }

    _displayDef(d, s, e) {
        if (s + 5 > e) { return; }
        const w = ((d[s + 1] << 8) | d[s + 2]) + 1, h = ((d[s + 3] << 8) | d[s + 4]) + 1;
        const win = (d[s] & 0x08) && s + 13 <= e;
        const x = win ? ((d[s + 5] << 8) | d[s + 6]) : 0;
        const y = win ? ((d[s + 9] << 8) | d[s + 10]) : 0;
        const width = Math.min(w, MAX_W), height = Math.min(h, MAX_H);
        this.display = { width, height, x: Math.min(x, width), y: Math.min(y, height) };   // HD subtitles are 1920x1080 at most
    }

    _object(d, s, e) {
        if (s + 3 > e) { return; }
        const id = (d[s] << 8) | d[s + 1];
        const coding = (d[s + 2] >> 2) & 3;
        const nonMod = (d[s + 2] >> 1) & 1;
        if (coding !== 0 || s + 7 > e) { return; }        // character-coded objects: not used on Freeview
        const topLen = (d[s + 3] << 8) | d[s + 4];
        const botLen = (d[s + 5] << 8) | d[s + 6];
        const top = s + 7, bot = top + topLen;
        for (const r of this.regions.values()) {
            for (const o of r.objects) {
                if (o.id !== id) { continue; }
                this._field(r, o, d, top, Math.min(e, top + topLen), 0, nonMod);
                if (botLen > 0) { if (bot < e) { this._field(r, o, d, bot, Math.min(e, bot + botLen), 1, nonMod); } }
                else { this._field(r, o, d, top, Math.min(e, top + topLen), 1, nonMod); }   // bottom = top
            }
        }
    }

    // One field of pixel data: lines 0,2,4... (top) or 1,3,5... (bottom) of the object.
    _field(r, o, d, s, e, field, nonMod) {
        let x = o.x, y = o.y + field;
        const map24 = MAP_2_4.slice(), map28 = MAP_2_8.slice(), map48 = MAP_4_8.slice();
        let p = s;
        const put = (code, run, srcDepth) => {
            let v = code;
            if (srcDepth !== r.depth) {
                if (srcDepth === 2) { v = r.depth === 4 ? map24[code] : map28[code]; }
                else if (srcDepth === 4) { v = r.depth === 8 ? map48[code] : code >> 2; }
                else { v = r.depth === 4 ? code >> 4 : code >> 6; }
            }
            if (y >= r.h) { return; }
            const row = y * r.w;
            for (let k = 0; k < run && x < r.w; k++, x++) {
                if (nonMod && code === 1) { continue; }
                if (x >= 0) { r.buf[row + x] = v; }
            }
        };
        while (p < e) {
            const type = d[p++];
            if (type === 0x10 || type === 0x11 || type === 0x12) {
                const bits = new Bits(d, p, e);
                if (type === 0x10) { this._str2(bits, put); }
                else if (type === 0x11) { this._str4(bits, put); }
                else { this._str8(bits, put); }
                bits.align();
                p = bits.bytePos;
            } else if (type === 0x20) { if (p + 2 > e) { break; } map24[0] = d[p] >> 4; map24[1] = d[p] & 15; map24[2] = d[p + 1] >> 4; map24[3] = d[p + 1] & 15; p += 2; }
            else if (type === 0x21) { if (p + 4 > e) { break; } for (let i = 0; i < 4; i++) { map28[i] = d[p + i]; } p += 4; }
            else if (type === 0x22) { if (p + 16 > e) { break; } for (let i = 0; i < 16; i++) { map48[i] = d[p + i]; } p += 16; }
            else if (type === 0xf0) { x = o.x; y += 2; }    // end of object line
            else { break; }                                   // unknown: stop this field
        }
    }

    _str2(b, put) {
        for (;;) {
            if (b.overrun) { return; }
            const c = b.get(2);
            if (c !== 0) { put(c, 1, 2); continue; }
            if (b.get(1) === 1) { const run = 3 + b.get(3); put(b.get(2), run, 2); continue; }
            if (b.get(1) === 1) { put(0, 1, 2); continue; }
            const sw3 = b.get(2);
            if (sw3 === 0) { return; }                       // end of string
            if (sw3 === 1) { put(0, 2, 2); continue; }
            if (sw3 === 2) { const run = 12 + b.get(4); put(b.get(2), run, 2); continue; }
            const run = 29 + b.get(8); put(b.get(2), run, 2);
        }
    }

    _str4(b, put) {
        for (;;) {
            if (b.overrun) { return; }
            const c = b.get(4);
            if (c !== 0) { put(c, 1, 4); continue; }
            if (b.get(1) === 0) {
                const n = b.get(3);
                if (n === 0) { return; }                     // end of string
                put(0, n + 2, 4); continue;
            }
            if (b.get(1) === 0) { const run = 4 + b.get(2); put(b.get(4), run, 4); continue; }
            const sw3 = b.get(2);
            if (sw3 === 0) { put(0, 1, 4); continue; }
            if (sw3 === 1) { put(0, 2, 4); continue; }
            if (sw3 === 2) { const run = 9 + b.get(4); put(b.get(4), run, 4); continue; }
            const run = 25 + b.get(8); put(b.get(4), run, 4);
        }
    }

    _str8(b, put) {
        for (;;) {
            if (b.overrun) { return; }
            const c = b.get(8);
            if (c !== 0) { put(c, 1, 8); continue; }
            if (b.get(1) === 0) {
                const n = b.get(7);
                if (n === 0) { return; }                     // end of string
                put(0, n, 8); continue;
            }
            const run = b.get(7); put(b.get(8), run, 8);
        }
    }

    // A display set is complete: render the page's regions through their CLUTs.
    _finish() {
        if (!this.pending || !this.page) { return null; }
        const set = { pts: this.pending.pts, timeout: this.page.timeout, width: this.display.width, height: this.display.height, regions: [], pixels: 0 };
        this.pending = null;
        for (const pr of this.page.regions) {
            const r = this.regions.get(pr.id);
            if (!r) { continue; }
            if (!(this.budget >= r.w * r.h)) { continue; }   // this PES has drawn enough already
            this.budget -= r.w * r.h;
            set.pixels += r.w * r.h;
            const clut =(this.cluts.get(r.clut) || defaultClut())[r.depth];
            const rgba = new Uint8Array(r.w * r.h * 4);
            let any = false;
            for (let i = 0; i < r.buf.length; i++) {
                const c = clut[r.buf[i]] || [0, 0, 0, 0];
                rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = c[3];
                if (c[3]) { any = true; }
            }
            if (any) { set.regions.push({ x: (this.display.x || 0) + pr.x, y: (this.display.y || 0) + pr.y, w: r.w, h: r.h, rgba }); }
        }
        this.stats.sets++;
        return set;
    }
}

// Composite a display set's regions into one image covering their bounding box, clipped to the
// display (a corrupt position far off screen must not stretch the box to gigabytes).
function composite(set) {
    if (!set.regions.length) { return null; }
    const W = Math.min(set.width || MAX_W, MAX_W), H = Math.min(set.height || MAX_H, MAX_H);
    let x0 = Infinity, y0 = Infinity, x1 = 0, y1 = 0;
    for (const r of set.regions) {
        if (r.x >= W || r.y >= H) { continue; }
        x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y); x1 = Math.max(x1, Math.min(r.x + r.w, W)); y1 = Math.max(y1, Math.min(r.y + r.h, H));
    }
    if (!(x1 > x0 && y1 > y0)) { return null; }
    const w = x1 - x0, h = y1 - y0;
    const rgba = new Uint8Array(w * h * 4);
    for (const r of set.regions) {
        if (r.x >= W || r.y >= H) { continue; }
        const cols = Math.min(r.w, x1 - r.x), rows = Math.min(r.h, y1 - r.y);
        for (let yy = 0; yy < rows; yy++) {
            const src = yy * r.w * 4, dst = ((r.y - y0 + yy) * w + (r.x - x0)) * 4;
            for (let k = 0; k < cols * 4; k += 4) {
                if (r.rgba[src + k + 3]) { rgba.set(r.rgba.subarray(src + k, src + k + 4), dst + k); }
            }
        }
    }
    return { x: x0, y: y0, w, h, rgba };
}

module.exports = { DvbSubDecoder, composite, defaultClut, yuvToRgba };
