// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nav Roudsari. See LICENSE and NOTICE.
/*
 * Freeview (DVB) subtitle restyling and placement helpers (ES5).
 * Draws restyled subtitles straight to a <canvas> (no main-thread PNG re-encoding)
 * with rounded translucent line boxes and smoothed text while preserving speaker colours.
 */
(function () {
    'use strict';

    var SUB_PAD = 14;
    var subScratch = null;

    function subElReady(el) {
        if (!el) { return false; }
        return el.tagName === 'CANVAS' ? el.width > 0 && el.height > 0 : !!(el.complete && el.naturalWidth && el.getAttribute('src'));
    }

    function padRect(r, pad) {
        return pad ? { id: r.id, x: r.x - pad, y: r.y - pad, w: r.w + 2 * pad, h: r.h + 2 * pad, dw: r.dw, dh: r.dh } : r;
    }

    function sized(left, top, w, h, scale) {
        var f = scale || 1;
        return { left: left - (w * f - w) / 2, top: top - (h * f - h), w: w * f, h: h * f };
    }

    function restyleSubCanvas(img) {
        try {
            var w = img.naturalWidth, h = img.naturalHeight;
            if (!w || !h || w * h > 1920 * 600) { return null; }
            var c = subScratch || (subScratch = document.createElement('canvas'));
            c.width = w; c.height = h;
            var x = c.getContext('2d', { willReadFrequently: true }) || c.getContext('2d');
            x.drawImage(img, 0, 0);
            var id = x.getImageData(0, 0, w, h), d = id.data, rows = [], ink = false, i, p;
            for (i = 0; i < h; i++) { rows.push(null); }
            for (i = 0, p = 0; i < d.length; i += 4, p++) {
                if (d[i + 3] < 40) { d[i + 3] = 0; continue; }
                var l = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
                if (l < 70) { d[i + 3] = 0; continue; }           // the box and outlines: ours replace them
                var m = Math.max(d[i], d[i + 1], d[i + 2]), k = 255 / m;
                d[i + 3] = Math.round(d[i + 3] * Math.min(1, (l - 70) / 90));   // edge pixels fade out
                d[i] = Math.min(255, d[i] * k); d[i + 1] = Math.min(255, d[i + 1] * k); d[i + 2] = Math.min(255, d[i + 2] * k);
                var y = (p / w) | 0, xx = p - y * w, rr = rows[y];
                if (!rr) { rows[y] = [xx, xx]; } else { if (xx < rr[0]) { rr[0] = xx; } if (xx > rr[1]) { rr[1] = xx; } }
                ink = true;
            }
            if (!ink) { return null; }
            x.putImageData(id, 0, 0);
            var lines = [], cur = null, gap = 0;
            for (i = 0; i < h; i++) {
                if (rows[i]) {
                    if (!cur) { cur = { y0: i, y1: i, x0: rows[i][0], x1: rows[i][1] }; lines.push(cur); }
                    cur.y1 = i; cur.x0 = Math.min(cur.x0, rows[i][0]); cur.x1 = Math.max(cur.x1, rows[i][1]);
                    gap = 0;
                } else if (cur && ++gap > 3) { cur = null; }
            }
            var S = 2, P = SUB_PAD, o = document.createElement('canvas');
            o.width = (w + 2 * P) * S; o.height = (h + 2 * P) * S;
            var g = o.getContext('2d');
            g.fillStyle = 'rgba(8, 10, 18, .78)';
            g.beginPath();
            for (i = 0; i < lines.length; i++) {
                var L = lines[i], bx = (L.x0 + P - 12) * S, by = (L.y0 + P - 7) * S, bw = (L.x1 - L.x0 + 25) * S, bh = (L.y1 - L.y0 + 15) * S, rad = 9 * S;
                g.moveTo(bx + rad, by);
                g.arcTo(bx + bw, by, bx + bw, by + bh, rad); g.arcTo(bx + bw, by + bh, bx, by + bh, rad);
                g.arcTo(bx, by + bh, bx, by, rad); g.arcTo(bx, by, bx + bw, by, rad);
                g.closePath();
            }
            g.fill();
            g.imageSmoothingEnabled = true;
            g.shadowColor = 'rgba(0, 0, 0, .85)';
            g.shadowBlur = 3 * S;
            g.shadowOffsetY = S;
            g.drawImage(c, P * S, P * S, w * S, h * S);
            return { canvas: o, pad: P };
        } catch (e) { return null; }
    }

    function restyleSub(img) {
        var r = restyleSubCanvas(img);
        if (!r) { return null; }
        try { return { url: r.canvas.toDataURL('image/png'), pad: r.pad }; } catch (e) { return null; }
    }

    function swapSubImg(id, url, restyle, isCurrent, ready) {
        var pre = new Image();
        pre.alt = '';
        function put(el, pad) {
            if (!isCurrent()) { return; }
            var old = document.getElementById(id);
            el.id = id;
            el.className = 'dvbsub hidden';
            if (old && old.parentNode) { old.parentNode.replaceChild(el, old); }
            ready(pad);
        }
        pre.onload = function () {
            if (!isCurrent()) { return; }
            var out = restyle ? restyleSubCanvas(pre) : null;
            if (!out) { put(pre, 0); return; }
            put(out.canvas, out.pad);
        };
        if (restyle) { pre.crossOrigin = 'anonymous'; }
        pre.src = url;
    }

    window.SetteeSubs = {
        SUB_PAD: SUB_PAD,
        subElReady: subElReady,
        padRect: padRect,
        sized: sized,
        restyleSubCanvas: restyleSubCanvas,
        restyleSub: restyleSub,
        swapSubImg: swapSubImg
    };
})();
