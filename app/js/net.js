// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nav Roudsari. See LICENSE and NOTICE.
/*
 * Network and tuner URL helpers (ES5).
 */
(function () {
    'use strict';

    function makeToken() {
        var a = new Uint8Array(16), s = '';
        try { window.crypto.getRandomValues(a); }
        catch (e) { for (var j = 0; j < 16; j++) { a[j] = Math.floor(Math.random() * 256); } }
        for (var i = 0; i < a.length; i++) { s += (a[i] < 16 ? '0' : '') + a[i].toString(16); }
        return s;
    }

    function isPrivateHost(h) {
        var m = /^(?:https?:\/\/)?(\d+)\.(\d+)\.(\d+)\.(\d+)(?::\d+)?(?:\/|$)/.exec(String(h || ''));
        if (!m) { return false; }
        var a = +m[1], b = +m[2], c = +m[3], d = +m[4];
        if (a > 255 || b > 255 || c > 255 || d > 255) { return false; }
        return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
    }

    function normaliseBase(input) {
        var s = String(input || '').trim();
        if (!s) { return ''; }
        if (!/^https?:\/\//i.test(s)) { s = 'http://' + s; }
        return s.replace(/\/+$/, '');
    }

    function createClient(tsBase, token) {
        function tsHeader(xhr, url) {
            if (String(url).indexOf(tsBase) === 0) { xhr.setRequestHeader('X-Settee', token); }
        }
        function getJSON(url, timeoutMs, cb) {
            var xhr = new XMLHttpRequest(), done = false;
            function finish(err, data) { if (!done) { done = true; cb(err, data); } }
            xhr.open('GET', url, true);
            xhr.timeout = timeoutMs;
            tsHeader(xhr, url);
            xhr.onload = function () {
                if (xhr.status >= 200 && xhr.status < 300) {
                    try { finish(null, JSON.parse(xhr.responseText)); }
                    catch (e) { finish(new Error('Bad JSON from ' + url)); }
                } else { finish(new Error('HTTP ' + xhr.status + ' from ' + url)); }
            };
            xhr.onerror = function () { finish(new Error('Network error: ' + url)); };
            xhr.ontimeout = function () { finish(new Error('Timed out: ' + url)); };
            xhr.send();
        }
        function getText(url, timeoutMs, cb) {
            var xhr = new XMLHttpRequest(), done = false;
            function finish(err, data) { if (!done) { done = true; cb(err, data); } }
            xhr.open('GET', url, true);
            xhr.timeout = timeoutMs;
            tsHeader(xhr, url);
            xhr.onload = function () {
                if (xhr.status >= 200 && xhr.status < 300) { finish(null, xhr.responseText); }
                else { finish(new Error('HTTP ' + xhr.status)); }
            };
            xhr.onerror = function () { finish(new Error('Network error')); };
            xhr.ontimeout = function () { finish(new Error('Timed out')); };
            xhr.send();
        }
        return { tsHeader: tsHeader, getJSON: getJSON, getText: getText };
    }

    window.SetteeNet = {
        makeToken: makeToken,
        isPrivateHost: isPrivateHost,
        normaliseBase: normaliseBase,
        createClient: createClient
    };
})();
