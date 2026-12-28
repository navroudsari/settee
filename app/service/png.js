// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nav Roudsari. See LICENSE and NOTICE.
/* Minimal RGBA PNG encoder (Node zlib). Subtitles are mostly transparent, so they compress well. */
'use strict';
const zlib = require('zlib');

const CRC = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) { c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; }
        t[n] = c;
    }
    return t;
})();

function crc32(buf) {
    let c = -1;
    for (let i = 0; i < buf.length; i++) { c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8); }
    return (c ^ -1) >>> 0;
}

function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
}

// The rows (filter byte "none" + RGBA) and the header, ready to compress.
function prepare(w, h, rgba) {
    const raw = Buffer.alloc((w * 4 + 1) * h);
    for (let y = 0; y < h; y++) {
        raw[y * (w * 4 + 1)] = 0;                                   // filter: none
        Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;   // 8-bit RGBA
    return { raw, ihdr };
}

function assemble(ihdr, idat) {
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))
    ]);
}

// Compressed off the main thread (zlib's thread pool): the service also feeds the video, and a
// big subtitle image compressed in line would hold it up. Level 1 is fast and travels only over
// loopback (127.0.0.1). cb(err, png).
function encodeRGBA(w, h, rgba, cb) {
    let p;
    try { p = prepare(w, h, rgba); } catch (e) { setImmediate(cb, e); return; }
    zlib.deflate(p.raw, { level: 1 }, (err, idat) => {
        if (err) { cb(err); return; }
        let png;
        try { png = assemble(p.ihdr, idat); } catch (e) { cb(e); return; }
        cb(null, png);
    });
}

function encodeRGBASync(w, h, rgba) {
    const p = prepare(w, h, rgba);
    return assemble(p.ihdr, zlib.deflateSync(p.raw, { level: 1 }));
}

module.exports = { encodeRGBA, encodeRGBASync };
