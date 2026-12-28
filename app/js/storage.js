// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nav Roudsari. See LICENSE and NOTICE.
/*
 * Settee storage layer (ES5):
 *  - Settings & lineup cache stay synchronous in localStorage (small, needed before first paint).
 *  - The 4-day EPG guide cache lives in IndexedDB (async, larger quota, keeps full synopses,
 *    never blocks the UI thread or crowds settings out of localStorage), with automatic migration
 *    from legacy localStorage['settee.guide'] and graceful fallback if IndexedDB is unavailable.
 */
(function () {
    'use strict';

    var SETTINGS_KEY = 'settee.settings';
    var LINEUP_KEY = 'settee.lineup';
    var LEGACY_GUIDE_KEY = 'settee.guide';
    var DB_NAME = 'settee_db';
    var DB_VERSION = 1;
    var STORE_NAME = 'kv';
    var GUIDE_KEY = 'guide';
    var FALLBACK_MAX_CHARS = 1500000;

    var dbPromise = null;
    var dbFailed = false;

    function openDb(cb) {
        if (dbFailed || typeof window === 'undefined' || !window.indexedDB) { cb(null); return; }
        if (dbPromise && dbPromise.db) { cb(dbPromise.db); return; }
        if (dbPromise && dbPromise.waiters) { dbPromise.waiters.push(cb); return; }
        var state = dbPromise = { db: null, waiters: [cb] };
        function finish(db) {
            state.db = db;
            if (!db) { dbFailed = true; }
            var w = state.waiters;
            state.waiters = null;
            for (var i = 0; i < w.length; i++) {
                try { w[i](db); } catch (e) { }
            }
        }
        try {
            var req = window.indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = function (ev) {
                var db = ev.target.result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    db.createObjectStore(STORE_NAME);
                }
            };
            req.onsuccess = function (ev) { finish(ev.target.result); };
            req.onerror = function () { finish(null); };
            req.onblocked = function () { finish(null); };
        } catch (e) {
            finish(null);
        }
    }

    function readLegacyGuide() {
        try {
            var raw = window.localStorage.getItem(LEGACY_GUIDE_KEY);
            return raw ? JSON.parse(raw) : null;
        } catch (e) { return null; }
    }

    function removeLegacyGuide() {
        try { window.localStorage.removeItem(LEGACY_GUIDE_KEY); } catch (e) { }
    }

    function readGuide(cb) {
        openDb(function (db) {
            if (!db) { cb(readLegacyGuide()); return; }
            try {
                var tx = db.transaction(STORE_NAME, 'readonly');
                var req = tx.objectStore(STORE_NAME).get(GUIDE_KEY);
                req.onsuccess = function () {
                    var val = req.result;
                    if (val) {
                        removeLegacyGuide();
                        cb(val);
                        return;
                    }
                    // One-time migration from legacy localStorage cache.
                    var legacy = readLegacyGuide();
                    if (legacy) {
                        writeGuide(legacy);
                        removeLegacyGuide();
                    }
                    cb(legacy);
                };
                req.onerror = function () { cb(readLegacyGuide()); };
            } catch (e) {
                cb(readLegacyGuide());
            }
        });
    }

    function trimGuide(meta, keepSynopsisUntil) {
        var now = Math.floor(Date.now() / 1000), g = {}, src = meta.guide || {};
        for (var gn in src) {
            if (!src.hasOwnProperty(gn)) { continue; }
            var out = [], list = src[gn];
            for (var i = 0; i < list.length; i++) {
                var p = list[i];
                if (p.EndTime <= now) { continue; }
                if (p.Synopsis && keepSynopsisUntil !== null && p.StartTime > keepSynopsisUntil) {
                    var q = {};
                    for (var k in p) { if (p.hasOwnProperty(k) && k !== 'Synopsis') { q[k] = p[k]; } }
                    p = q;
                }
                out.push(p);
            }
            g[gn] = out;
        }
        return { device: meta.device, fetchedAt: meta.fetchedAt, nextRefresh: meta.nextRefresh, logos: meta.logos, guide: g };
    }

    function writeGuideFallback(meta) {
        try {
            var trimmed = trimGuide(meta, Math.floor(Date.now() / 1000) + 86400);
            var json = JSON.stringify(trimmed);
            if (json.length > FALLBACK_MAX_CHARS) {
                trimmed = trimGuide(meta, 0);
                json = JSON.stringify(trimmed);
            }
            if (json.length > FALLBACK_MAX_CHARS) { removeLegacyGuide(); return; }
            window.localStorage.setItem(LEGACY_GUIDE_KEY, json);
        } catch (e) { removeLegacyGuide(); }
    }

    function writeGuide(meta, cb) {
        var cleaned = trimGuide(meta, null);   // IndexedDB keeps full 4-day synopses
        openDb(function (db) {
            if (!db) {
                writeGuideFallback(cleaned);
                if (cb) { cb(false); }
                return;
            }
            try {
                var tx = db.transaction(STORE_NAME, 'readwrite');
                tx.objectStore(STORE_NAME).put(cleaned, GUIDE_KEY);
                tx.oncomplete = function () { removeLegacyGuide(); if (cb) { cb(true); } };
                tx.onerror = function () { writeGuideFallback(cleaned); if (cb) { cb(false); } };
            } catch (e) {
                writeGuideFallback(cleaned);
                if (cb) { cb(false); }
            }
        });
    }

    function loadSettingsRaw() {
        try {
            var raw = window.localStorage.getItem(SETTINGS_KEY);
            return raw ? JSON.parse(raw) : null;
        } catch (e) { return null; }
    }

    function saveSettingsRaw(settings) {
        var json = JSON.stringify(settings);
        try { window.localStorage.setItem(SETTINGS_KEY, json); }
        catch (e) {
            try { removeLegacyGuide(); window.localStorage.setItem(SETTINGS_KEY, json); } catch (e2) { }
        }
    }

    function loadLineupCache() {
        try {
            var raw = window.localStorage.getItem(LINEUP_KEY);
            return raw ? JSON.parse(raw) : null;
        } catch (e) { return null; }
    }

    function saveLineupCache(obj) {
        try { window.localStorage.setItem(LINEUP_KEY, JSON.stringify(obj)); } catch (e) { }
    }

    window.SetteeStorage = {
        loadSettingsRaw: loadSettingsRaw,
        saveSettingsRaw: saveSettingsRaw,
        loadLineupCache: loadLineupCache,
        saveLineupCache: saveLineupCache,
        readGuide: readGuide,
        writeGuide: writeGuide
    };
})();
