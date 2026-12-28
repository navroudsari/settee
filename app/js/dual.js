// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nav Roudsari. See LICENSE and NOTICE.
/*
 * Dual-video (PiP / Side-by-Side) geometry and AVPlay lifecycle coordinator (ES5).
 * Enforces the Tizen 7/8 Multi-View Z-order invariant: in PiP mode, the secondary
 * player (VIDEO_VIEW_RESOURCE_SUB) is always opened/layered AFTER the main player
 * (VIDEO_VIEW_RESOURCE_MAIN) reaches playing state.
 */
(function () {
    'use strict';

    var PIP_CORNERS = ['br', 'tr', 'tl', 'bl'];
    var PIP_CORNER_LABELS = { br: 'Bottom right', tr: 'Top right', tl: 'Top left', bl: 'Bottom left' };
    var PIP_SIZES = { standard: [576, 324], large: [720, 405] };
    // The strip above the pictures (to y=216) is for the row of channels or choices, and the one
    // below for a picture's bar: neither ever covers a picture.
    var SPLIT_L = [32, 284, 912, 513];
    var SPLIT_R = [976, 284, 912, 513];
    var HERO_L = [40, 225, 1120, 630];
    var HERO_R = [1184, 225, 696, 392];

    function pipRect(corner, size) {
        var sz = PIP_SIZES[size] || PIP_SIZES.standard;
        var w = sz[0], h = sz[1], c = corner || 'br';
        var x = c.charAt(1) === 'l' ? 96 : (1920 - 96 - w);
        var y = c.charAt(0) === 't' ? 54 : (1080 - 90 - h);
        return [x, y, w, h];
    }

    function sideRect(side, layout) {
        if (layout === 'hero') { return side === 'right' ? HERO_R : HERO_L; }
        return side === 'right' ? SPLIT_R : SPLIT_L;
    }
    function otherSide(side) { return side === 'left' ? 'right' : 'left'; }

    function createCoordinator(hooks) {
        var pending = null, timer = null;

        function clear() {
            clearTimeout(timer);
            timer = null;
            pending = null;
        }

        function waitForMain(d, minToken, fn) {
            clear();
            if (hooks.getDual() !== d) { return; }
            var tok = hooks.getPlayToken();
            if (tok >= minToken && hooks.isMainPlaying()) {
                d.layeredAfterToken = tok;
                fn();
                return;
            }
            pending = { d: d, minToken: minToken, fn: fn };
            timer = setTimeout(function () {
                var p = pending;
                clear();
                if (p && hooks.getDual() === p.d) {
                    p.d.layeredAfterToken = hooks.getPlayToken();
                    p.fn();
                }
            }, hooks.timeoutMs || 4000);
        }

        function onMainPlaying(token) {
            if (pending) {
                var p = pending;
                if (hooks.getDual() !== p.d) { clear(); return; }
                if (token >= p.minToken) {
                    clear();
                    p.d.layeredAfterToken = token;
                    p.fn();
                    return;
                }
            }
            var d = hooks.getDual();
            if (d && d.mode === 'pip' && d.playing && d.layeredAfterToken !== token) {
                d.layeredAfterToken = token;
                hooks.reopenSub(d);
            }
        }

        return { clear: clear, waitForMain: waitForMain, onMainPlaying: onMainPlaying };
    }

    window.SetteeDual = {
        PIP_CORNERS: PIP_CORNERS,
        PIP_CORNER_LABELS: PIP_CORNER_LABELS,
        PIP_SIZES: PIP_SIZES,
        SPLIT_L: SPLIT_L,
        SPLIT_R: SPLIT_R,
        HERO_L: HERO_L,
        HERO_R: HERO_R,
        pipRect: pipRect,
        sideRect: sideRect,
        otherSide: otherSide,
        createCoordinator: createCoordinator
    };
})();
