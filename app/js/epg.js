// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nav Roudsari. See LICENSE and NOTICE.
/*
 * Pure EPG query, search, time-jump, and schedule helpers (ES5).
 * No DOM dependencies; directly unit-testable in Node.js.
 */
(function () {
    'use strict';

    var EPG_TABS = [
        { id: 'channels', label: 'Channels' }, { id: 'favs', label: 'Favourites' },
        { id: 'tonight', label: 'On tonight' }, { id: 'genres', label: 'Genres' },
        { id: 'search', label: 'Search' }
    ];
    var FILM_RE = /^(movie|film|feature film)s?$/i;
    var SPORT_RE = /sport|soccer|football|rugby|cricket|tennis|golf|racing|boxing|darts|snooker|cycling|athletics|motor|wrestling|basketball|baseball|hockey|olympic/i;
    var GENRES = [
        { id: 'films', label: 'Films', re: FILM_RE },
        { id: 'kids', label: 'Kids', re: /^children/i },
        { id: 'news', label: 'News', re: /^(news|public affairs|politics|bus\.\/financial)$/i },
        { id: 'series', label: 'Series', re: /^(series|miniseries|soap)$/i },
        { id: 'sport', label: 'Sport', re: SPORT_RE },
        { id: 'drama', label: 'Drama', re: /drama|crime|thriller|mystery|soap/i },
        { id: 'comedy', label: 'Comedy', re: /comedy|sitcom/i },
        { id: 'docs', label: 'Documentaries', re: /^(documentary|nature|history|science|travel|educational|biography|animals|environment)$/i },
        { id: 'ent', label: 'Entertainment', re: /^(entertainment|reality|game show|talk|competition reality|variety|music)$/i },
        { id: 'life', label: 'Food & home', re: /^(cooking|house\/garden|home improvement|how-to|consumer|fashion|auto)$/i }
    ];

    function pad2(n) { return (n < 10 ? '0' : '') + n; }
    function hhmm(epochSec) { var d = new Date(epochSec * 1000); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()); }

    function dayLabel(t) {
        var now = new Date(), d = new Date(t * 1000);
        var a = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
        var b = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
        var diff = Math.round((b - a) / 86400000);
        if (diff === 0) { return 'Today'; }
        if (diff === 1) { return 'Tomorrow'; }
        return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()] + ' ' + d.getDate();
    }

    function whenLabel(t0) { return (dayLabel(t0) === 'Today' ? '' : dayLabel(t0) + ' ') + hhmm(t0); }

    function inLabel(sec) {
        var m = Math.round(sec / 60);
        return m < 60 ? 'in ' + Math.max(1, m) + ' min' : 'in ' + Math.floor(m / 60) + ' h' + (m % 60 ? ' ' + (m % 60) + ' min' : '');
    }

    function progPct(p, t) { return Math.max(0, Math.min(100, (t - p.StartTime) / (p.EndTime - p.StartTime) * 100)); }

    function hasCat(p, re) {
        var c = p && p.Categories || [];
        for (var i = 0; i < c.length; i++) { if (re.test(c[i])) { return true; } }
        return false;
    }

    function genreOf(id) {
        for (var i = 0; i < GENRES.length; i++) { if (GENRES[i].id === id) { return GENRES[i]; } }
        return GENRES[0];
    }

    // Binary search on a channel's StartTime-sorted guide: entry covering t, or rightmost before t (-1 if none).
    function progSearch(a, t) {
        var lo = 0, hi = a.length - 1, hit = -1;
        while (lo <= hi) {
            var mid = (lo + hi) >> 1;
            if (a[mid].StartTime <= t) { hit = mid; lo = mid + 1; } else { hi = mid - 1; }
        }
        while (hit > 0 && a[hit - 1].EndTime > t) { hit--; }
        return hit;
    }

    function scheduleFor(guide, gn, t, max, floorNow) {
        var a = (guide && guide[gn]) || [], out = [], i = progSearch(a, t);
        if (i >= 0 && a[i].EndTime <= t) { i++; }
        else if (i < 0) { i = 0; }
        for (var guard = 0; guard < max; guard++) {
            if (i < a.length && a[i].StartTime <= t && a[i].EndTime > t) {
                out.push(a[i]);
                t = a[i].EndTime;
                i++;
                while (i < a.length && a[i].EndTime <= t) { i++; }
            } else {
                var nextStart = i < a.length ? a[i].StartTime : 0;
                var prevEnd = i > 0 ? a[i - 1].EndTime : 0;
                var gap = { gap: true, Title: 'No information', StartTime: prevEnd || Math.min(t, floorNow), EndTime: nextStart || 0 };
                out.push(gap);
                if (!gap.EndTime || gap.EndTime <= t) { break; }
                t = gap.EndTime;
            }
        }
        return out;
    }

    function tonightEnd(t) {
        var d = new Date((t + 3 * 3600) * 1000);
        var four = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 4, 0, 0).getTime() / 1000;
        return four > t + 3 * 3600 ? four : four + 86400;
    }

    function guideAll(lineup, guide, fromT, toT, opts) {
        opts = opts || {};
        var out = [], seen = Object.create(null);
        for (var i = 0; i < lineup.length; i++) {
            var ch = lineup[i];
            if (opts.isHidden && opts.isHidden(ch)) { continue; }
            if (!opts.includeRadio && opts.isRadio && opts.isRadio(ch)) { continue; }
            var a = guide[ch.GuideNumber] || [];
            for (var j = 0; j < a.length; j++) {
                var p = a[j];
                if (p.EndTime <= fromT || p.StartTime >= toT || hasCat(p, /^shop/i) || /^(tele)?shop/i.test(p.Title || '')) { continue; }
                var key = p.StartTime + '|' + p.Title;
                if (seen[key]) { continue; }
                seen[key] = true;
                out.push({ ch: ch, p: p, i: i });
            }
        }
        out.sort(function (x, y) { return x.p.StartTime - y.p.StartTime || x.i - y.i; });
        return out;
    }

    function epgTimeSlots(now) {
        var slots = [{ label: 'Now', t: 0 }];
        var nextH = Math.ceil((now + 1800) / 1800) * 1800;
        slots.push({ label: '+1 h (' + hhmm(nextH) + ')', shortLabel: hhmm(nextH), t: nextH });
        var d = new Date(now * 1000);
        var hrs = [20, 21, 22];
        for (var i = 0; i < hrs.length; i++) {
            var ts = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hrs[i], 0, 0).getTime() / 1000;
            if (ts > now + 1800 && Math.abs(ts - nextH) >= 1200) {
                slots.push({ label: hhmm(ts), shortLabel: hhmm(ts), t: ts });
            }
        }
        var tom20 = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 20, 0, 0).getTime() / 1000;
        slots.push({ label: 'Tomorrow 20:00', shortLabel: 'Tom 20:00', t: tom20 });
        return slots;
    }

    function otherAirings(lineup, guide, ch, p, now, opts) {
        opts = opts || {};
        var titleLo = String(p && p.Title || '').trim().toLowerCase();
        if (!titleLo) { return []; }
        var out = [], seen = Object.create(null);
        for (var i = 0; i < lineup.length; i++) {
            var c = lineup[i];
            if (opts.isHidden && opts.isHidden(c)) { continue; }
            var a = guide[c.GuideNumber] || [];
            for (var j = 0; j < a.length; j++) {
                var q = a[j];
                if (q.EndTime <= now) { continue; }
                if (String(q.Title || '').trim().toLowerCase() !== titleLo) { continue; }
                if (c.GuideNumber === ch.GuideNumber && q.StartTime === p.StartTime) { continue; }
                var k = q.StartTime + '|' + c.GuideNumber;
                if (seen[k]) { continue; }
                seen[k] = true;
                out.push({ ch: c, p: q });
            }
        }
        var cmp = opts.cmpNum || function (a, b) { return parseFloat(a) - parseFloat(b); };
        out.sort(function (a, b) { return a.p.StartTime - b.p.StartTime || cmp(a.ch.GuideNumber, b.ch.GuideNumber); });
        return out.slice(0, 10);
    }

    function buildTonight(all, t) {
        var lists = { soon: [], films: [], sport: [], fresh: [] };
        var titles = { soon: Object.create(null), films: Object.create(null), sport: Object.create(null), fresh: Object.create(null) };
        function add(k, x, cap) {
            var ti = String(x.p.Title || '').toLowerCase();
            if (lists[k].length >= cap || titles[k][ti]) { return; }
            titles[k][ti] = true;
            lists[k].push(x);
        }
        for (var i = 0; i < all.length; i++) {
            var x = all[i], p = x.p, later = p.StartTime > t;
            var film = hasCat(p, FILM_RE), sport = hasCat(p, SPORT_RE), news = hasCat(p, /^news/i);
            if (later && p.StartTime <= t + 1800 && !news) { add('soon', x, 8); }
            if (film && (later || t - p.StartTime < 1800)) { add('films', x, 20); }
            if (sport && p.EndTime - t > 900) { add('sport', x, 15); }
            if (p.New && later && new Date(p.StartTime * 1000).getHours() >= 18 && !film && !sport && !news) { add('fresh', x, 15); }
        }
        var items = [];
        function section(label, list) {
            if (!list.length) { return; }
            items.push({ head: label });
            for (var j = 0; j < list.length; j++) { items.push(list[j]); }
        }
        section('Starting soon', lists.soon);
        section('Films', lists.films);
        section('Sport', lists.sport);
        section('New tonight', lists.fresh);
        return items;
    }

    function buildGenre(all, id, t) {
        var g = genreOf(id), items = [], day = '', seen = Object.create(null), n = 0;
        var kidsOk = g.id === 'kids';
        for (var i = 0; i < all.length && n < 120; i++) {
            var p = all[i].p;
            if (!hasCat(p, g.re)) { continue; }
            if (!kidsOk && g.id !== 'films' && hasCat(p, /^children/i)) { continue; }
            if (p.StartTime <= t && t - p.StartTime > (p.EndTime - p.StartTime) * 0.75 && g.id !== 'news') { continue; }
            var dl = p.StartTime <= t ? 'On now' : dayLabel(p.StartTime);
            var key = dl + '|' + String(p.Title || '').toLowerCase();
            if (seen[key]) { continue; }
            seen[key] = true;
            if (dl !== day) { items.push({ head: dl }); day = dl; }
            items.push(all[i]);
            n++;
        }
        return items;
    }

    function buildSearch(all, q, t) {
        q = String(q || '').trim();
        if (q.length < 2) { return []; }
        var re = new RegExp('(^|[^a-z0-9])' + q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        var items = [], day = '', n = 0;
        for (var i = 0; i < all.length && n < 80; i++) {
            var p = all[i].p;
            if (!re.test(p.Title || '') && !re.test(p.EpisodeTitle || '')) { continue; }
            var dl = p.StartTime <= t ? 'On now' : dayLabel(p.StartTime);
            if (dl !== day) { items.push({ head: dl }); day = dl; }
            items.push(all[i]);
            n++;
        }
        return items;
    }

    window.SetteeEpg = {
        EPG_TABS: EPG_TABS,
        GENRES: GENRES,
        FILM_RE: FILM_RE,
        SPORT_RE: SPORT_RE,
        pad2: pad2,
        hhmm: hhmm,
        dayLabel: dayLabel,
        whenLabel: whenLabel,
        inLabel: inLabel,
        progPct: progPct,
        hasCat: hasCat,
        genreOf: genreOf,
        progSearch: progSearch,
        scheduleFor: scheduleFor,
        tonightEnd: tonightEnd,
        guideAll: guideAll,
        epgTimeSlots: epgTimeSlots,
        otherAirings: otherAirings,
        buildTonight: buildTonight,
        buildGenre: buildGenre,
        buildSearch: buildSearch
    };
})();
