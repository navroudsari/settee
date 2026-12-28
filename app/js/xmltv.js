// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nav Roudsari. See LICENSE and NOTICE.
/*
 * XMLTV -> { GuideNumber: [programme, ...] } for the channels in our lineup.
 * Programmes use the same shape as SiliconDust's guide API so the rest of the app
 * doesn't care where data came from:
 *   { StartTime, EndTime, Title, EpisodeTitle, Synopsis, Episode, New, Subtitled, AD }
 * ES5, no dependencies.
 */
(function () {
    'use strict';

    var MAX_DESC = 400;

    // "20261020203000 +0100" (or +01:00, +01, or Z) -> epoch seconds. No offset: UTC.
    function parseTime(s) {
        var m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*(?:([+-])(\d{2})(?::?(\d{2}))?|Z)?/.exec(s || '');
        if (!m) { return 0; }
        var t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) / 1000;
        if (m[7]) { t -= (m[7] === '-' ? -1 : 1) * (+m[8] * 3600 + +(m[9] || 0) * 60); }
        return t;
    }

    // Lookups keyed by names from the feed: "constructor" must not find Object's.
    function own(o, k) { return Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined; }

    function norm(name) { return String(name || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }

    function childText(el, tag) {
        var c = el.getElementsByTagName(tag);
        return c.length ? (c[0].textContent || '').trim() : '';
    }

    // xmltv_ns "1.4.0/1" (zero-based) -> "S2 E5"
    function episodeLabel(el) {
        var eps = el.getElementsByTagName('episode-num');
        var onscreen = '', ns = '';
        for (var i = 0; i < eps.length; i++) {
            var sys = eps[i].getAttribute('system');
            if (sys === 'onscreen') { onscreen = (eps[i].textContent || '').trim(); }
            if (sys === 'xmltv_ns') { ns = (eps[i].textContent || '').trim(); }
        }
        if (onscreen) { return onscreen; }
        if (!ns) { return ''; }
        var parts = ns.split('.');
        var se = parseInt(parts[0], 10), ep = parseInt(parts[1], 10);
        var out = [];
        if (!isNaN(se)) { out.push('S' + (se + 1)); }
        if (!isNaN(ep)) { out.push('E' + (ep + 1)); }
        return out.join(' ');
    }

    /*
     * Map each XMLTV channel to lineup GuideNumbers: first by channel number
     * (display-name or <lcn> equal to a GuideNumber), otherwise by name.
     */
    function mapChannels(doc, lineup, logos) {
        var byNumber = {}, byName = {};
        for (var i = 0; i < lineup.length; i++) {
            byNumber[lineup[i].GuideNumber] = true;
            var n = norm(lineup[i].GuideName);
            if (n) { (own(byName, n) || (byName[n] = [])).push(lineup[i].GuideNumber); }
        }
        var map = {}, claimed = {}, found = [];
        var chans = doc.getElementsByTagName('channel');
        // First every match by channel number, then by name for the rest: a channel matched by
        // number doesn't also get a second feed's programmes by name.
        for (var c = 0; c < chans.length; c++) {
            var id = chans[c].getAttribute('id');
            var labels = [];
            var dn = chans[c].getElementsByTagName('display-name');
            for (var d = 0; d < dn.length; d++) { labels.push((dn[d].textContent || '').trim()); }
            var lcn = chans[c].getElementsByTagName('lcn');
            for (var l = 0; l < lcn.length; l++) { labels.push((lcn[l].textContent || '').trim()); }
            var gns = [];
            for (var k = 0; k < labels.length; k++) {
                if (own(byNumber, labels[k]) && gns.indexOf(labels[k]) < 0) { gns.push(labels[k]); }
            }
            // Some feeds use the channel number as the id itself.
            if (!gns.length && own(byNumber, id)) { gns.push(id); }
            for (var q = 0; q < gns.length; q++) { claimed[gns[q]] = true; }
            found.push({ el: chans[c], id: id, labels: labels, gns: gns });
        }
        for (var f = 0; f < found.length; f++) {
            var fc = found[f];
            gns = fc.gns;
            id = fc.id;
            if (!gns.length) {
                for (var k2 = 0; k2 < fc.labels.length; k2++) {
                    var hit = own(byName, norm(fc.labels[k2]));
                    if (hit) { gns = hit.filter(function (gn) { return !own(claimed, gn); }); if (gns.length) { break; } }
                }
            }
            if (gns.length) {
                map[id] = gns;
                for (var q2 = 0; q2 < gns.length; q2++) { claimed[gns[q2]] = true; }   // one feed per channel
                // Channel logo (SiliconDust hosts these for its guide data). https only. (app.js may show it in white, and keeps
                // small copies of those on the TV.)
                var ic = fc.el.getElementsByTagName('icon')[0];
                var src = ic && ic.getAttribute('src');
                if (src && /^https:\/\/[^\s"'<>]+$/.test(src)) { for (var g2 = 0; g2 < gns.length; g2++) { logos[gns[g2]] = src; } }
            }
        }
        return map;
    }

    // Age/content rating: <rating system="BBFC"><value>15</value></rating>. Prefer UK systems.
    function ratingOf(el) {
        var rs = el.getElementsByTagName('rating');
        var pick = null;
        for (var i = 0; i < rs.length; i++) {
            var v = childText(rs[i], 'value') || (rs[i].textContent || '').trim();
            if (!v) { continue; }
            var sys = rs[i].getAttribute('system') || '';
            var r = { value: v, system: sys };
            if (!pick || /bbfc|uk|gb|ofcom|freeview/i.test(sys)) { pick = r; }
        }
        return pick;
    }

    function parse(xmlText, lineup, nowSec, horizonSec) {
        var doc = new DOMParser().parseFromString(xmlText, 'text/xml');
        if (doc.getElementsByTagName('parsererror').length) { throw new Error('Guide data could not be read'); }
        var logos = {};
        var chanMap = mapChannels(doc, lineup, logos);
        var guide = {};
        var count = 0;
        var progs = doc.getElementsByTagName('programme');
        for (var i = 0; i < progs.length; i++) {
            var p = progs[i];
            var gns = own(chanMap, p.getAttribute('channel'));
            if (!gns) { continue; }
            var start = parseTime(p.getAttribute('start'));
            var stop = parseTime(p.getAttribute('stop'));   // optional in XMLTV: filled in below when missing
            if (!start || (stop && stop <= nowSec) || start > nowSec + horizonSec) { continue; }
            var desc = childText(p, 'desc');
            if (desc.length > MAX_DESC) { desc = desc.substr(0, MAX_DESC - 1) + '…'; }
            var subs = p.getElementsByTagName('subtitles');
            var rec = {
                StartTime: start,
                EndTime: stop,
                Title: childText(p, 'title'),
                EpisodeTitle: childText(p, 'sub-title'),
                Synopsis: desc,
                Episode: episodeLabel(p),
                New: p.getElementsByTagName('new').length > 0,
                Subtitled: subs.length > 0,
                AD: p.getElementsByTagName('audio-described').length > 0
            };
            var cats = p.getElementsByTagName('category');
            if (cats.length) { rec.Categories = []; for (var ci = 0; ci < cats.length; ci++) { rec.Categories.push((cats[ci].textContent || '').trim()); } }
            var yr = /^(\d{4})/.exec(childText(p, 'date'));
            if (yr) { rec.Year = +yr[1]; }
            var rt = ratingOf(p);
            if (rt) { rec.Rating = rt.value; rec.RatingSystem = rt.system; }
            for (var g = 0; g < gns.length; g++) { (own(guide, gns[g]) || (guide[gns[g]] = [])).push(rec); }
            count++;
        }
        for (var gn in guide) {
            if (!guide.hasOwnProperty(gn)) { continue; }
            guide[gn].sort(function (a, b) { return a.StartTime - b.StartTime; });
            // No stop time: it ends when the next programme starts (the last one: half an hour).
            for (var e = 0; e < guide[gn].length; e++) {
                var pe = guide[gn][e];
                if (!pe.EndTime) { pe.EndTime = e + 1 < guide[gn].length ? guide[gn][e + 1].StartTime : pe.StartTime + 1800; }
            }
            guide[gn] = guide[gn].filter(function (pe) { return pe.EndTime > pe.StartTime && pe.EndTime > nowSec; });
            // The same programme twice (e.g. listed in two feeds): keep the first.
            guide[gn] = guide[gn].filter(function (p, i, a) { return i === 0 || p.StartTime !== a[i - 1].StartTime || p.Title !== a[i - 1].Title; });
        }
        return { guide: guide, logos: logos, programmes: count, channels: Object.keys(chanMap).length };
    }

    window.SetteeXmltv = { parse: parse, parseTime: parseTime };
})();
