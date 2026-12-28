// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nav Roudsari. See LICENSE and NOTICE.
/*
 * Age ratings looked up online (TMDB, The Movie Database), for programmes whose guide data
 * has none. UK (BBFC) certificate first, US rating as a fallback.
 *
 * - Films: search by title (+ year when known) -> release dates -> certification.
 * - Series: search by name -> content ratings.
 * Only an exact title match is used (for series, a British one first), which keeps wrong
 * ratings rare; two different programmes with the same title can still be confused.
 * Titles with no Latin letters or digits aren't looked up.
 * Results (including "no rating") are cached on the TV for 30 days; lookups are queued
 * two at a time, what's on screen first.
 *
 * Needs a free TMDB API key (v3 key or v4 read-access token). ES5, no dependencies.
 * This application uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB.
 */
(function () {
    'use strict';

    var API = 'https://api.themoviedb.org/3';
    var CACHE_KEY = 'settee.ratings';
    var TTL = 30 * 86400, TTL_MISS = 7 * 86400;
    var MAX_CACHE = 4000;
    var CONCURRENCY = 2;

    var getKey = function () { return ''; };
    var onUpdate = function () { };
    var cache = {};
    var queue = [], queued = {}, running = 0;
    // After a failure: that title waits 5 minutes, and all lookups pause (30 s, doubling to
    // 10 min) so a dead network or a rate limit isn't hammered. A refused key stops until changed.
    var failed = {}, pauseUntil = 0, backoff = 0, badKey = '', pumpTimer = null;
    var stats = { looked: 0, found: 0, errors: 0, lastError: '' };
    var saveTimer = null, updateTimer = null;

    function now() { return Math.floor(Date.now() / 1000); }

    function load() {
        try { cache = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}') || {}; } catch (e) { cache = {}; }
        if (expire(cache)) { save(); }
    }

    // Past its 30 days, a result is deleted, not just ignored (TMDB's terms limit how long it may be kept).
    function expire(store) {
        var gone = 0, keys = Object.keys(store), oldest = now() - TTL;
        for (var i = 0; i < keys.length; i++) {
            if (!store[keys[i]] || !(store[keys[i]].t > oldest)) { delete store[keys[i]]; gone++; }
        }
        return gone;
    }

    // The key was removed: everything looked up with it goes too.
    function forget() {
        clearTimeout(saveTimer); clearTimeout(dsaveTimer);
        cache = {}; dcache = {}; queue = []; queued = {};
        try { localStorage.removeItem(CACHE_KEY); localStorage.removeItem(DCACHE_KEY); } catch (e) { }
    }

    function save() {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(function () {
            expire(cache);
            var keys = Object.keys(cache);
            if (keys.length > MAX_CACHE) {
                keys.sort(function (a, b) { return cache[a].t - cache[b].t; });
                for (var i = 0; i < keys.length - MAX_CACHE; i++) { delete cache[keys[i]]; }
            }
            try { localStorage.setItem(CACHE_KEY, JSON.stringify(cache)); } catch (e) { }
        }, 2000);
    }

    function norm(s) {
        return String(s || '').toLowerCase().replace(/&/g, 'and').replace(/^the\s+/, '')
            .replace(/[^a-z0-9]+/g, ' ').trim();
    }

    // "Late Film: Brief Encounter (1945)" -> { title: "Brief Encounter", year: 1945 }
    function cleanTitle(t) {
        var s = String(t || '').trim(), year = 0;
        s = s.replace(/^(new|late film|film|movie|film ?4|the [a-z]+ film|sunday film|saturday film)\s*[:\-]\s*/i, '');
        var m = /\s*\((\d{4})\)\s*$/.exec(s);
        if (m) { year = +m[1]; s = s.substr(0, m.index); }
        s = s.replace(/^\.\.\.\s*/, '').replace(/\s*\.\.\.$/, '').replace(/…$/, '').trim();
        return { title: s, year: year };
    }

    function categories(p) {
        var c = [];
        if (p.Categories) { c = c.concat(p.Categories); }
        if (p.Filter) { c = c.concat(p.Filter); }
        return c.join(' ').toLowerCase();
    }

    function isFilm(p) {
        var c = categories(p);
        if (/\b(movie|movies|film|films)\b/.test(c)) { return true; }
        if (/^(late film|film|movie|film ?4)\s*[:\-]/i.test(p.Title || '')) { return true; }
        var mins = (p.EndTime - p.StartTime) / 60;
        return !c && mins >= 80 && !p.Episode && !p.EpisodeTitle;
    }

    // Programmes not worth looking up (no age rating exists for them).
    function skip(p) {
        var c = categories(p), t = String(p.Title || '');
        if (/\b(news|sport|sports|weather|shopping|religio\w*|current affairs|talk)\b/.test(c)) { return true; }
        if (/\b(news|weather|qvc|ideal world|this is bbc|test card)\b|^live:|\bclose$/i.test(t)) { return true; }
        return !t || p.gap;
    }

    function keyFor(p) {
        var ct = cleanTitle(p.Title);
        if (!ct.title || !norm(ct.title)) { return null; }   // e.g. all Cyrillic: nothing left to match on
        var film = isFilm(p);
        var year = ct.year || p.Year || 0;
        return { id: (film ? 'm:' : 't:') + norm(ct.title) + (film && year ? ':' + year : ''), film: film, title: ct.title, year: year };
    }

    function req(path, cb) {
        var key = getKey();
        if (!key) { return cb(new Error('no key')); }
        if (!/^[\x21-\x7e]+$/.test(key)) { return cb(new Error('TMDB key not accepted')); }   // a header can't carry it
        var bearer = key.length > 40;   // v4 read-access token (a JWT); otherwise a v3 key
        var url = API + path + (bearer ? '' : (path.indexOf('?') < 0 ? '?' : '&') + 'api_key=' + encodeURIComponent(key));
        var xhr = new XMLHttpRequest();
        try {
            xhr.open('GET', url, true);
            xhr.timeout = 10000;
            if (bearer) { xhr.setRequestHeader('Authorization', 'Bearer ' + key); }
        } catch (e) { return cb(e); }
        xhr.onload = function () {
            if (xhr.status >= 200 && xhr.status < 300) {
                try { return cb(null, JSON.parse(xhr.responseText)); } catch (e) { return cb(e); }
            }
            cb(new Error(xhr.status === 401 ? 'TMDB key not accepted' : 'TMDB HTTP ' + xhr.status));
        };
        xhr.onerror = function () { cb(new Error('network error')); };
        xhr.ontimeout = function () { cb(new Error('timed out')); };
        try { xhr.send(); } catch (e) { cb(e); }
    }

    // The first result with exactly this title (a British one first, when there are several).
    function pickExact(results, title, field1, field2, year, dateField) {
        var want = norm(title), best = null;
        if (!want) { return null; }
        for (var i = 0; i < (results || []).length; i++) {
            var r = results[i];
            if (norm(r[field1]) !== want && norm(r[field2]) !== want) { continue; }
            var y = r[dateField] ? +String(r[dateField]).substr(0, 4) : 0;
            if (year && y && Math.abs(y - year) > 1) { continue; }
            if ((r.origin_country || []).indexOf('GB') >= 0) { return r; }
            if (!best) { best = r; }
        }
        return best;
    }

    function certFrom(list, getCerts) {
        var order = ['GB', 'US'];
        for (var o = 0; o < order.length; o++) {
            for (var i = 0; i < (list || []).length; i++) {
                if (list[i].iso_3166_1 !== order[o]) { continue; }
                var certs = getCerts(list[i]);
                for (var j = 0; j < certs.length; j++) {
                    var c = String(certs[j] || '').trim();
                    if (c && !/^(nr|not rated|unrated|tbc|e|exempt)$/i.test(c)) { return { r: c, c: order[o] }; }
                }
            }
        }
        return null;
    }

    function certFromDetails(d, film) {
        if (!d) { return null; }
        if (film) {
            return certFrom(d.release_dates && d.release_dates.results, function (x) {
                return (x.release_dates || []).map(function (rd) { return rd.certification; });
            });
        }
        return certFrom(d.content_ratings && d.content_ratings.results, function (x) { return [x.rating]; });
    }

    function searchTmdb(k, cb) {
        if (k.film) {
            req('/search/movie?query=' + encodeURIComponent(k.title) + (k.year ? '&year=' + k.year : '') + '&include_adult=false&region=GB', function (e, d) {
                if (e) { return cb(e); }
                cb(null, pickExact(d.results, k.title, 'title', 'original_title', k.year, 'release_date'));
            });
        } else {
            req('/search/tv?query=' + encodeURIComponent(k.title) + '&include_adult=false', function (e, d) {
                if (e) { return cb(e); }
                cb(null, pickExact(d.results, k.title, 'name', 'original_name', 0, 'first_air_date'));
            });
        }
    }

    function lookup(k, cb) {
        var c = cached(k), knownId = c && c.mid ? c.mid : 0;
        function withId(id) {
            if (!id) { return cb(null, { rating: null, detail: null, mid: 0 }); }
            if (k.wantDetails) {
                var append = k.film ? 'credits,release_dates' : 'credits,content_ratings';
                req('/' + (k.film ? 'movie' : 'tv') + '/' + id + '?append_to_response=' + append, function (e2, d2) {
                    if (e2) { return cb(e2); }
                    cb(null, { rating: certFromDetails(d2, k.film), detail: slim(d2, k.film), mid: id });
                });
            } else if (k.film) {
                req('/movie/' + id + '/release_dates', function (e2, d2) {
                    if (e2) { return cb(e2); }
                    cb(null, { rating: certFrom(d2.results, function (x) { return (x.release_dates || []).map(function (rd) { return rd.certification; }); }), mid: id });
                });
            } else {
                req('/tv/' + id + '/content_ratings', function (e2, d2) {
                    if (e2) { return cb(e2); }
                    cb(null, { rating: certFrom(d2.results, function (x) { return [x.rating]; }), mid: id });
                });
            }
        }
        if (knownId) { return withId(knownId); }
        searchTmdb(k, function (e, m) {
            if (e) { return cb(e); }
            withId(m ? m.id : 0);
        });
    }

    function finishDetailWaiters(id) {
        var q = dwait[id];
        if (!q) { return; }
        delete dwait[id];
        for (var i = 0; i < q.length; i++) { if (q[i]) { q[i](); } }
    }

    function clearAllDetailWaiters() {
        var ids = Object.keys(dwait);
        for (var i = 0; i < ids.length; i++) { finishDetailWaiters(ids[i]); }
    }

    function pump() {
        if (getKey() && getKey() === badKey) { return; }
        var wait = pauseUntil - now();
        if (wait > 0) {
            if (!pumpTimer) { pumpTimer = setTimeout(function () { pumpTimer = null; pump(); }, wait * 1000); }
            return;
        }
        while (running < CONCURRENCY && queue.length && getKey()) {
            var k = queue.shift();
            running++;
            (function (k) {
                lookup(k, function (err, res) {
                    running--;
                    delete queued[k.id];
                    stats.looked++;
                    if (err) {
                        stats.errors++; stats.lastError = err.message;
                        failed[k.id] = now();
                        if (k.wantDetails) { dfail[k.id] = now(); finishDetailWaiters(k.id); }
                        if (/not accepted/.test(err.message)) { queue = []; queued = {}; badKey = getKey(); clearAllDetailWaiters(); }   // bad key: stop
                        else { backoff = Math.min(600, backoff ? backoff * 2 : 30); pauseUntil = now() + backoff; }
                    } else {
                        backoff = 0;
                        var rating = res && res.rating;
                        cache[k.id] = { r: rating ? rating.r : '', c: rating ? rating.c : '', t: now(), mid: (res && res.mid) || 0 };
                        if (rating) { stats.found++; }
                        save();
                        if (k.wantDetails) {
                            dload();
                            dcache[k.id] = { d: (res && res.detail) || null, t: now() };
                            dsave();
                            finishDetailWaiters(k.id);
                        } else if (dwait[k.id]) {
                            // Details were requested while this rating-only lookup was in flight:
                            // fetch them next (the cached mid skips /search).
                            k.wantDetails = true;
                            queued[k.id] = k;
                            queue.unshift(k);
                        }
                        clearTimeout(updateTimer);
                        updateTimer = setTimeout(onUpdate, 300);
                    }
                    setTimeout(pump, 120);
                });
            })(k);
        }
    }

    function cached(k) {
        var c = cache[k.id];
        if (!c) { return null; }
        if (now() - c.t > (c.r ? TTL : TTL_MISS)) { return null; }
        return c;
    }

    function enqueue(k, first, wantDetails) {
        var existing = queued[k.id];
        if (existing) {
            if (wantDetails) { existing.wantDetails = true; }
            if (first) {
                for (var i = 0; i < queue.length; i++) {
                    if (queue[i].id === k.id) { queue.unshift(queue.splice(i, 1)[0]); break; }
                }
            }
            return;
        }
        k.wantDetails = !!wantDetails;
        queued[k.id] = k;
        if (first) { queue.unshift(k); } else { queue.push(k); }
        pump();
    }

    // Fill in a rating from the cache, or queue a lookup. first = put at the front (on screen now).
    function want(p, first) {
        if (!p || p.Rating || skip(p)) { return; }
        var k = keyFor(p);
        if (!k) { return; }
        var c = cached(k);
        if (c) { if (c.r) { p.Rating = c.r; p.RatingSystem = 'TMDB ' + c.c; } return; }
        if (!getKey() || getKey() === badKey) { return; }
        if (failed[k.id] && now() - failed[k.id] < 300) { return; }   // failed just now: not again yet
        enqueue(k, first, false);
    }

    // Apply cached ratings to a whole guide; queue films in the background.
    function applyGuide(guide) {
        for (var gn in guide) {
            if (!guide.hasOwnProperty(gn)) { continue; }
            for (var i = 0; i < guide[gn].length; i++) {
                var p = guide[gn][i];
                if (p.Rating) { continue; }
                var k = !skip(p) && keyFor(p);
                if (!k) { continue; }
                var c = cached(k);
                if (c && c.r) { p.Rating = c.r; p.RatingSystem = 'TMDB ' + c.c; }
                else if (!c && k.film) { want(p, false); }
            }
        }
    }

    // ---- Film and series details (poster, score, runtime, genres, cast), looked up when a
    // programme is shown in the guide's detail pane. Same exact-title match as the ratings.
    var DCACHE_KEY = 'settee.tmdbinfo', DMAX = 300, DTTL = 30 * 86400;
    var dcache = null, dwait = {}, dfail = {}, dsaveTimer = null;
    var IMG = 'https://image.tmdb.org/t/p/w185';

    function dload() { if (!dcache) { try { dcache = JSON.parse(localStorage.getItem(DCACHE_KEY) || '{}') || {}; } catch (e) { dcache = {}; } if (expire(dcache)) { dsave(); } } }
    function dsave() {
        clearTimeout(dsaveTimer);
        dsaveTimer = setTimeout(function () {
            expire(dcache);
            var keys = Object.keys(dcache);
            if (keys.length > DMAX) {
                keys.sort(function (a, b) { return dcache[a].t - dcache[b].t; });
                for (var i = 0; i < keys.length - DMAX; i++) { delete dcache[keys[i]]; }
            }
            try { localStorage.setItem(DCACHE_KEY, JSON.stringify(dcache)); } catch (e) { }
        }, 2000);
    }

    function names(list, max) {
        var out = [];
        for (var i = 0; i < (list || []).length && out.length < max; i++) { if (list[i] && list[i].name) { out.push(list[i].name); } }
        return out;
    }

    function slim(d, film) {
        var cr = d.credits || {}, who = [];
        if (film) {
            for (var i = 0; i < (cr.crew || []).length; i++) { if (cr.crew[i].job === 'Director') { who.push(cr.crew[i].name); } }
        } else { who = names(d.created_by, 2); }
        var rt = film ? d.runtime : (d.episode_run_time || [])[0];
        return {
            film: !!film,
            poster: d.poster_path ? IMG + d.poster_path : '',
            score: d.vote_count >= 20 ? Math.round(d.vote_average * 10) / 10 : 0,
            runtime: rt || 0,
            genres: names(d.genres, 3),
            cast: names(cr.cast, 4),
            by: who.slice(0, 2),
            year: +String(film ? d.release_date : d.first_air_date || '').substr(0, 4) || 0,
            overview: String(d.overview || '').substr(0, 500)
        };
    }

    // Details for a programme: returns them if known (false if TMDB has nothing), else null and
    // queues a throttled lookup calling done() once they arrive. cachedOnly = read cache only.
    function details(p, done, cachedOnly) {
        if (!p || skip(p)) { return false; }
        var k = keyFor(p);
        if (!k) { return false; }
        var rc = cached(k);
        if (rc && rc.r && !p.Rating) { p.Rating = rc.r; p.RatingSystem = 'TMDB ' + rc.c; }
        if (!getKey() || getKey() === badKey) { return false; }
        dload();
        var c = dcache[k.id];
        if (c && now() - c.t < (c.d ? DTTL : TTL_MISS)) { return c.d || false; }
        if (cachedOnly) { return null; }
        if (dfail[k.id] && now() - dfail[k.id] < 300) { return false; }   // failed just now: not again yet
        if (dwait[k.id]) { if (done && dwait[k.id].indexOf(done) < 0) { dwait[k.id].push(done); } return null; }
        dwait[k.id] = done ? [done] : [];
        enqueue(k, true, true);
        return null;
    }

    // Is the key accepted? cb(err)
    function check(cb) { req('/authentication', function (e, d) { cb(e || (d && d.success === false ? new Error('TMDB key not accepted') : null)); }); }

    function clearMisses() {
        for (var id in cache) { if (cache.hasOwnProperty(id) && !cache[id].r) { delete cache[id]; } }
        dload();
        for (var did in dcache) { if (dcache.hasOwnProperty(did) && !dcache[did].d) { delete dcache[did]; } }
        failed = {}; dfail = {}; badKey = ''; backoff = 0; pauseUntil = 0;   // a new key: try everything again
        save();
        dsave();
    }

    function info() {
        return { cached: Object.keys(cache).length, queued: queue.length, looked: stats.looked, found: stats.found, errors: stats.errors, lastError: stats.lastError };
    }

    load();
    dload();                                   // so its expired entries go at every start, not at the first use
    window.SetteeRatings = {
        init: function (o) { getKey = o.getKey || getKey; onUpdate = o.onUpdate || onUpdate; },
        want: want, applyGuide: applyGuide, info: info, clearMisses: clearMisses, check: check, details: details, forget: forget
    };
})();
