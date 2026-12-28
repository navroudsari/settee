// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nav Roudsari. See LICENSE and NOTICE.
/*
 * Settee — unofficial live TV player for Samsung Tizen TVs and HDHomeRun tuners.
 *
 * Written in ES5 on purpose: 2017-2018 Samsung TVs run old Chromium builds.
 *
 * Flow: find tuner (saved IP -> SiliconDust cloud discovery -> manual IP)
 *       -> discover.json + lineup.json -> channel list -> AVPlay plays the
 *       raw MPEG-TS stream from http://<tuner>:5004/auto/v<channel>.
 */
(function () {
    'use strict';

    // ------------------------------------------------------------------
    // Constants
    // ------------------------------------------------------------------
    var CLOUD_DISCOVER = 'https://ipv4-api.hdhomerun.com/discover';
    var XMLTV_API = 'https://api.hdhomerun.com/api/xmltv?DeviceAuth=';         // free: a few days ahead (14 with a guide subscription)
    var GUIDE_RETRY_S = 30 * 60;             // after a failed guide download, wait this long before trying again
    var GUIDE_CHECK_MS = 60 * 60 * 1000;     // how often to check whether the guide needs refreshing
    var GUIDE_HORIZON_S = 4 * 86400;
    var GUIDE_CACHE_KEY = 'settee.guide';
    var EPG = {                              // guide geometry (1920x1080 canvas); keep in step with .epg-* in style.css
        video: { x: 1024, y: 60, w: 800, h: 450 },       // Now-list live preview window (16:9)
        gridVideo: { x: 800, y: 0, w: 1120, h: 630 },    // Multi-channel grid preview window (16:9)
        rows: 10,                            // channels in the list (10 + 1 time-strip row; also CH page size)
        gridRows: 6,                         // channels visible at once in Multi-channel grid view
        sched: 4,                            // schedule items shown at the foot of the details card
        step: 1800
    };
    var SET_VIDEO = { x: 1184, y: 64, w: 640, h: 360 };  // Settings live 16:9 preview window
    var ZAP_DEBOUNCE_MS = 450;     // wait for the user to stop pressing before tuning
    var DIGIT_TIMEOUT_MS = 1800;
    var BANNER_MS = 5000;
    var WATCHDOG_MS = 5000;
    var STALL_LIMIT = 3;           // watchdog ticks with no progress before a restart
    var MAX_STALLS = 3;            // restarts for a frozen picture before giving up on the channel
    var BUF_SHOW_MS = 1500;        // once playing, buffering must last this long before a spinner shows
    var MAX_RETRIES = 2;
    var TRANSCODE_OPTIONS = ['', 'heavy', 'internet720', 'mobile'];   // EXTEND models only
    var LIST_FILTERS = ['tv', 'favs', 'radio', 'recent'];               // channel list: Up to the heading, then Left/Right (or Blue)
    var HD_MODES = ['hd', 'sd', 'both'];
    var HD_LABELS = { hd: 'HD', sd: 'SD', both: 'Show both' };
    var FILTER_LABELS = { tv: 'TV channels', radio: 'Radio', favs: 'Favourites', recent: 'Recent' };
    var REPLAY_S = 10;             // instant replay goes back this far, then returns to live
    var LOCK_LEVELS = [            // parental lock: block programmes rated at or above a level
        { level: 0, label: 'Off' }, { level: 1, label: 'PG and above' }, { level: 2, label: '12 and above' },
        { level: 3, label: '15 and above' }, { level: 4, label: '18 only' }];
    var RECENT_MAX = 12;
    var REMIND_EARLY_S = 60;       // a reminder pops up this long before the programme starts
    var REMIND_SHOW_MS = 60000;    // and stays up this long unless answered

    // Picture shapes. UK broadcasts are anamorphic (720x576 SD, often 1440x1080 HD), so
    // AVPlay's LETTER_BOX mode, which keeps the raw pixel shape, shows them squashed to ~4:3.
    // Tizen 6+ only offers LETTER_BOX / FULL_SCREEN / AUTO_ASPECT_RATIO; the 4:3 and
    // 4:3 shape is made by stretching into a centred 1440x1080 rectangle.
    var ASPECTS = [
        { id: '16:9', label: '16:9 widescreen', mode: 'PLAYER_DISPLAY_MODE_FULL_SCREEN', rect: [0, 0, 1920, 1080] },
        { id: 'auto', label: 'Auto (as broadcast)', mode: 'PLAYER_DISPLAY_MODE_AUTO_ASPECT_RATIO', rect: [0, 0, 1920, 1080] },
        { id: '4:3', label: '4:3 (black bars at sides)', mode: 'PLAYER_DISPLAY_MODE_FULL_SCREEN', rect: [240, 0, 1440, 1080] }
    ];

    var KEY = {
        LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, ENTER: 13,
        RETURN: 10009, EXIT: 10182,
        CH_UP: 427, CH_DOWN: 428, PREV_CH: 10190, INFO: 457, GUIDE: 458, CAPTION: 10221,
        RED: 403, GREEN: 404, YELLOW: 405, BLUE: 406,
        PLAY: 415, PAUSE: 19, PLAY_PAUSE: 10252, STOP: 413, REWIND: 412, FF: 417,
        IME_DONE: 65376, IME_CANCEL: 65385,
        // Desktop-browser equivalents for testing
        BACKSPACE: 8, ESC: 27, PAGE_UP: 33, PAGE_DOWN: 34
    };

    // ------------------------------------------------------------------
    // State
    // ------------------------------------------------------------------
    var SPLASH_MS = 2000;                  // how long the splash shows from launch
    var BOOT = { t0: Date.now() };          // first-start timing (Stream info)
    var LINEUP_CACHE_KEY = 'settee.lineup';
    var THEMES = [                         // the first is the default
        { id: 'espresso', label: 'Warm Espresso', sub: 'Deep roasted coffee surfaces with terracotta copper', swatches: ['#191310', '#261d18', '#e27447'] },
        { id: 'lamplight', label: 'Lamplight', sub: 'Deep teal and warm white, with a touch of saffron', swatches: ['#16323a', '#fff4e0', '#f2b552'] },
        { id: 'comfy', label: 'Settee Classic', sub: 'Warm cream, espresso & terracotta everywhere', swatches: ['#ebdfcd', '#f8f2e9', '#cf5f36'] },
        { id: 'warm-glass', label: 'Warm Frame + Glass', sub: 'Warm cream Guide & Settings, dark glass over video', swatches: ['#ebdfcd', '#141216', '#cf5f36'] },
        { id: 'dark', label: 'Settee Dark', sub: 'Midnight slate with a clear blue', swatches: ['#121726', '#1a2134', '#4d8dff'] },
        { id: 'oled', label: 'OLED Cinema', sub: 'Obsidian low-glare theatre black with brushed amber', swatches: ['#090a0d', '#14171f', '#e8a23b'] },
        { id: 'sage', label: 'Nordic Sage', sub: 'Frame matte mineral sage & linen with smoked forest glass', swatches: ['#dfe4dc', '#eff2ec', '#2b7a5b'] },
        { id: 'broadcast', label: 'Broadcast Navy', sub: 'Sapphire navy with sky-cyan highlights & frosted glass', swatches: ['#0c1829', '#15253e', '#38bdf8'] }
    ];
    function themeInfo(id) {
        for (var i = 0; i < THEMES.length; i++) { if (THEMES[i].id === id) { return THEMES[i]; } }
        return THEMES[0];
    }

    var settings = loadSettings();
    applyTheme();                          // before the first paint: no flash of the other theme

    // TV-safe themes driven by CSS custom properties on <body>.
    function applyTheme() {
        var cur = themeInfo(settings.theme).id;
        for (var i = 0; i < THEMES.length; i++) {
            var id = THEMES[i].id;
            if (id === 'dark') { continue; }
            document.body.classList.toggle('theme-' + id, cur === id);
        }
        document.body.classList.toggle('theme-dark', cur === 'dark');
    }
    var state = {
        device: null,          // discover.json payload + baseURL
        lineup: [],            // all channels
        view: [],              // channels currently listed (all or favourites)
        focus: 0,              // index into view
        current: null,         // channel being shown
        previous: null,        // for PREV_CH
        panelOpen: true,
        guide: {},             // GuideNumber -> [programmes]
        playToken: 0,
        retries: 0,
        zapTimer: null,
        bannerTimer: null,
        toastTimer: null,
        digitBuffer: '',
        digitTimer: null,
        watchdog: null,
        lastTime: -1,
        stallTicks: 0,
        guideTimer: null,
        setupItems: [],
        setupFocus: 0,
        set: [],               // settings panel: stack of { id, focus }
        setItems: [],
        canTranscode: false,   // only HDHomeRun EXTEND (HDTC-*) models transcode
        guideSource: '',       // 'xmltv' | ''
        guideFetchedAt: 0,
        guideNextRefresh: 0,
        guideBusy: false,
        guideError: '',
        guideCacheRead: false,
        logos: {},             // GuideNumber -> logo URL from the guide data
        epg: { tab: 'channels', row: 0, top: 0, pane: 'list', sel: 0, items: [], q: '', genre: 'films' },   // guide: tab, row, first visible row, 'tabs'|'field'|'list'|'sched', schedule item
        remind: null,          // reminder card on screen: { r, ch }
        remindQueue: [],
        remindTimer: null,
        dialogKind: '',        // '' | 'signal' | 'scan'
        scan: { running: false, progress: 0, found: 0, done: -1, error: '', resumeGN: '', timer: null },
        sigTimer: null,
        radioTimer: null,
        radioMoved: 0,
        lock: null,            // parental lock on screen: { ch, p, entered, msg }
        unlocked: {},          // programmes opened with the PIN: 'gn|start' -> rewind session id ('*': the next one)
        pin: null,             // PIN prompt from Settings: { title, msg, entered, cb, back }
        replay: null,          // instant replay running: { endT, toLive, timer, token }
        sleep: null,           // sleep timer: { until, label, warned, warnTimer, stopTimer }
        dual: null,            // second picture: { mode: 'pip'|'split', ch, audio: 'main'|'sub', sess, t0, ... }
        dualToken: 0,
        pick: null,            // choosing the second picture's channel in the list: 'pip' | 'split'
        epgTimer: null,
        subTimer: null,
        paused: false,         // user pressed pause
        pausedAt: 0,
        pauseDropped: false,   // the tuner gave up on us while paused
        behindLive: 0,         // seconds behind live after resuming a pause
        pauseTimer: null,
        barVisible: false,
        barTimer: null,
        barHideTimer: null,
        exitArmedUntil: 0,
        ts: { ready: null, failedAt: 0, mode: 'direct', session: null, status: null, hold: null,
              relayT0: null, atLive: true, pausePos: null, pollTimer: null, nearLiveSince: 0, notedDirect: false, lastError: '' },
        mode: 'list'           // synced automatically with layers.topName()
    };
    var layers = window.SetteeLayers.create(function (m) { state.mode = m; });

    var hasAVPlay = typeof window.webapis !== 'undefined' && window.webapis && window.webapis.avplay;
    var av = hasAVPlay ? window.webapis.avplay : null;
    var av2 = null;            // second player (picture-in-picture / side by side), made when first needed

    // ------------------------------------------------------------------
    // Small helpers
    // ------------------------------------------------------------------
    function $(id) { return document.getElementById(id); }

    function show(el) { el.classList.remove('hidden'); }
    function hide(el) { el.classList.add('hidden'); }

    function loadSettings() {
        var defaults = { deviceBase: '', lastChannel: '', favs: {}, hidden: {}, listFilter: 'tv', recent: [], recentSearches: [], reminders: [], remindAuto: false,
            radioSeen: {}, lockLevel: 0, pin: '', replaySlow: true, quickStart: true, steadyPic: true, startGuide: true, theme: 'espresso', subStyle: 'restyled', subSize: 'standard',
            transcode: '', aspect: '16:9', subs: false, rewind: 'smart', tmdbKey: '',
            hdMode: 'hd', hdPick: {}, hdPairs: {}, saveTo: 'usb', tvStorageGB: 2, pipCorner: 'br', pipSize: 'standard',
            splitLayout: 'hero', guideMode: 'grid' };
        var parsed = window.SetteeStorage ? window.SetteeStorage.loadSettingsRaw() : null;
        if (parsed) {
            for (var k in parsed) { if (parsed.hasOwnProperty(k)) { defaults[k] = parsed[k]; } }
        }
        if (LIST_FILTERS.indexOf(defaults.listFilter) < 0) { defaults.listFilter = 'tv'; }   // incl. 'all' from earlier versions
        if (!defaults.radioSeen || typeof defaults.radioSeen !== 'object') { defaults.radioSeen = {}; }
        if (!defaults.favs || typeof defaults.favs !== 'object' || defaults.favs instanceof Array) { defaults.favs = {}; }
        if (!defaults.hidden || typeof defaults.hidden !== 'object' || defaults.hidden instanceof Array) { defaults.hidden = {}; }
        if (HD_MODES.indexOf(defaults.hdMode) < 0) { defaults.hdMode = 'hd'; }
        if ([1, 2, 4].indexOf(defaults.tvStorageGB) < 0) { defaults.tvStorageGB = 2; }
        if (['usb', 'tv', 'none'].indexOf(defaults.saveTo) < 0) { defaults.saveTo = 'usb'; }
        if (['br', 'tr', 'tl', 'bl'].indexOf(defaults.pipCorner) < 0) { defaults.pipCorner = 'br'; }
        if (['standard', 'large'].indexOf(defaults.pipSize) < 0) { defaults.pipSize = 'standard'; }
        if (['hero', 'equal'].indexOf(defaults.splitLayout) < 0) { defaults.splitLayout = 'hero'; }
        if (['now', 'grid'].indexOf(defaults.guideMode) < 0) { defaults.guideMode = 'now'; }
        defaults.theme = themeInfo(defaults.theme).id;
        if (!defaults.hdPick || typeof defaults.hdPick !== 'object' || defaults.hdPick instanceof Array) { defaults.hdPick = {}; }
        if (!defaults.hdPairs || typeof defaults.hdPairs !== 'object' || defaults.hdPairs instanceof Array) { defaults.hdPairs = {}; }
        defaults.pin = typeof defaults.pin === 'number' ? String(defaults.pin) : defaults.pin;   // compared as typed text
        if (!/^\d{4}$/.test(defaults.pin)) { defaults.pin = ''; defaults.lockLevel = 0; }
        // Unknown values from a damaged or hand-edited store. (REWIND_MODES isn't set yet here.)
        if (['smart', 'always', 'off'].indexOf(defaults.rewind) < 0) { defaults.rewind = 'smart'; }
        var lv = +defaults.lockLevel;
        defaults.lockLevel = [0, 1, 2, 3, 4].indexOf(lv) >= 0 ? lv : defaults.pin ? 1 : 0;   // a PIN set: lock, don't open
        if (TRANSCODE_OPTIONS.indexOf(defaults.transcode) < 0) { defaults.transcode = ''; }
        if (!(defaults.recent instanceof Array)) { defaults.recent = []; }
        if (!(defaults.recentSearches instanceof Array)) { defaults.recentSearches = []; }
        defaults.recentSearches = defaults.recentSearches.filter(function (s) { return typeof s === 'string' && s.trim().length >= 2; }).slice(0, 6);
        if (!(defaults.reminders instanceof Array)) { defaults.reminders = []; }
        defaults.reminders = defaults.reminders.filter(function (r) {
            return r && typeof r === 'object' && typeof r.start === 'number' && typeof r.end === 'number' && r.gn !== undefined && r.gn !== null;
        });
        return defaults;
    }

    function saveSettings() {
        if (window.SetteeStorage) { window.SetteeStorage.saveSettingsRaw(settings); return; }
        try { window.localStorage.setItem('settee.settings', JSON.stringify(settings)); } catch (e) { }
    }

    var TS_BASE = 'http://127.0.0.1:9124';
    var TS_TOKEN = window.SetteeNet.makeToken();
    var net = window.SetteeNet.createClient(TS_BASE, TS_TOKEN);
    var tsHeader = net.tsHeader, getJSON = net.getJSON, getText = net.getText;
    var isPrivateHost = window.SetteeNet.isPrivateHost, normaliseBase = window.SetteeNet.normaliseBase;
    var Epg = window.SetteeEpg, pad2 = Epg.pad2, hhmm = Epg.hhmm, progSearch = Epg.progSearch;

    function nowSec() { return Math.floor(Date.now() / 1000); }

    function toast(msg, isError) {
        var el = $('toast');
        el.textContent = msg;
        el.className = 'toast' + (isError ? ' error' : '');
        clearTimeout(state.toastTimer);
        state.toastTimer = setTimeout(function () { hide(el); }, isError ? 6000 : 3000);
    }

    function exitApp() {
        stopDualPlayer();
        stopPlayback();
        // Tell the rewind service to let go of the tuner now. A normal (async) request would be
        // cut off by exit(), leaving the tuner busy until the service's idle timeout. Also when
        // the service looks down (slow status checks) or is starting: a session may still be live.
        if (state.ts.ready || state.ts.session || state.dual || state.pair || state.ts.waiters) {
            var stops = ['/session/stop?all=1'];
            if (state.pair) { stops.push('/pair/stop?token=' + state.pair.token); }   // the phone page goes with the app
            stops.forEach(function (path) {
                try {
                    var xhr = new XMLHttpRequest();
                    xhr.open('GET', TS_BASE + path, false);   // synchronous on purpose; local and quick
                    tsHeader(xhr, TS_BASE);
                    xhr.send();
                } catch (e) { }
            });
        }
        state.ts.ready = false;                                     // so tsStop doesn't send it again
        tsStop();
        try { window.tizen.application.getCurrentApplication().exit(); } catch (e2) { }
    }

    // ------------------------------------------------------------------
    // Remote keys
    // ------------------------------------------------------------------
    function registerKeys() {
        if (!window.tizen || !window.tizen.tvinputdevice) { return; }
        var names = ['ChannelUp', 'ChannelDown', 'PreviousChannel', 'Info', 'Guide', 'Caption',
            'ColorF0Red', 'ColorF1Green', 'ColorF2Yellow', 'ColorF3Blue',
            'MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaStop', 'MediaRewind', 'MediaFastForward', 'Exit',
            '0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];
        // Register one at a time: registerKeyBatch fails entirely if any key is unsupported.
        for (var i = 0; i < names.length; i++) {
            try { window.tizen.tvinputdevice.registerKey(names[i]); } catch (e) { }
        }
    }

    // ------------------------------------------------------------------
    // Discovery
    // ------------------------------------------------------------------
    function start() {
        registerKeys();
        if (window.SetteeRatings) { window.SetteeRatings.init({ getKey: tmdbKey, onUpdate: ratingsUpdated }); }
        document.addEventListener('keydown', onKey);
        document.addEventListener('keyup', onKeyUp);
        document.addEventListener('visibilitychange', onVisibility);
        setupSetupScreen();
        setInterval(function () {
            try { checkReminders(); } catch (e) { }
            checkLock();                                // on its own: a reminder going wrong can't stop the lock
            if (state.current && isRadio(state.current)) { syncRadio(); }
        }, 15000);
        setTimeout(checkReminders, 4000);
        var q = $('epg-q'), qTimer = null;
        q.addEventListener('input', function () { clearTimeout(qTimer); qTimer = setTimeout(runSearch, 300); });

        if (av && settings.rewind !== 'off') { ensureService(function () { }); }   // start it while we find the tuner
        if (settings.deviceBase) {
            playFromCache();
            connect(settings.deviceBase, function (err) {
                if (err) { cloudDiscover(); }
            });
        } else {
            cloudDiscover();
        }
        // Show the screen only now, in the state chosen above (guide or full screen, not the list first).
        setTimeout(function () { document.body.classList.remove('booting'); }, 50);
        setTimeout(hideSplash, Math.max(0, SPLASH_MS - (Date.now() - BOOT.t0)));
    }

    // The splash covers start-up (tuner, channel list, guide, first channel opening behind it).
    function hideSplash() {
        var el = $('splash');
        if (!el || el.classList.contains('out')) { return; }
        el.classList.add('out');
        setTimeout(function () { if (el.parentNode) { el.parentNode.removeChild(el); } }, 500);
    }

    // SiliconDust's cloud service returns the local IPs of tuners that share
    // this household's public IP. Works without UDP broadcast, which Tizen web apps can't do.
    function cloudDiscover() {
        $('device-name').textContent = 'Searching…';
        getJSON(CLOUD_DISCOVER, 6000, function (err, list) {
            var tuners = [];
            if (!err && list && list.length) {
                for (var i = 0; i < list.length; i++) {
                    // Record engines have StorageID instead of DeviceID; we only want tuners.
                    // Only accept tuners on the home network: a spoofed reply can't point us elsewhere.
                    if (list[i].DeviceID && isPrivateHost(list[i].BaseURL || list[i].LocalIP)) { tuners.push(list[i]); }
                }
            }
            if (tuners.length === 1) {
                connect(tuners[0].BaseURL || normaliseBase(tuners[0].LocalIP), function (e) {
                    if (e) { openSetup('Found a tuner at ' + tuners[0].LocalIP + ' but could not reach it. Check it is on the same network as the TV.', []); }
                });
            } else if (tuners.length > 1) {
                openSetup('More than one tuner found. Pick one, or type an IP address.', tuners);
            } else {
                openSetup(err
                    ? 'Automatic search failed (' + err.message + '). Enter the tuner\'s IP address.'
                    : 'No tuner found automatically. Enter its IP address (shown in the HDHomeRun app or your router).', []);
            }
        });
    }

    function connect(base, cb) {
        base = normaliseBase(base);
        $('device-name').textContent = 'Connecting to ' + base.replace(/^https?:\/\//, '') + '…';
        getJSON(base + '/discover.json', 5000, function (err, info) {
            if (err || !info) { if (cb) { cb(err || new Error('No response')); } return; }
            info.baseURL = base;
            var lineupURL = info.LineupURL || (base + '/lineup.json');
            getJSON(lineupURL, 8000, function (err2, lineup) {
                if (err2 || !lineup) { if (cb) { cb(err2 || new Error('No lineup')); } return; }
                if (state.device && state.device.baseURL !== base) {
                    // Switched to a different tuner: drop the old channel, its rewind session,
                    // second picture and lock screen (they all belong to the old tuner).
                    stopDual(true);
                    state.playToken++;
                    stopPlayback();
                    tsStop();
                    hideLock();
                    state.current = null;
                    state.previous = null;
                }
                state.device = info;
                state.canTranscode = /^HDTC/i.test(info.ModelNumber || '');
                if (!state.canTranscode && settings.transcode) { settings.transcode = ''; }
                updateQualityButton();
                state.lineup = cleanLineup(lineup);
                updateHdPairs();
                if (!BOOT.lineup) { BOOT.lineup = Date.now(); }
                if (window.SetteeStorage) { window.SetteeStorage.saveLineupCache({ base: base, dev: info.DeviceID, lineup: state.lineup }); }
                // Started from the saved list: use the fresh entries. If the channel's address changed
                // (the tuner got a new IP), the old stream is dead: start the new one.
                var restart = false;
                if (state.current) {
                    var fresh = lineupCh(state.current.GuideNumber);
                    if (fresh) { restart = fresh.URL !== state.current.URL; state.current = fresh; }
                }
                if (state.previous) { state.previous = lineupCh(state.previous.GuideNumber) || state.previous; }
                if (state.lock && state.current && state.lock.ch.GuideNumber === state.current.GuideNumber) { state.lock.ch = state.current; }
                settings.deviceBase = base;
                saveSettings();
                closeSetup();
                $('device-name').textContent = (info.FriendlyName || 'HDHomeRun').replace(/^HDHomeRun\s+/i, '') + ' · ' + (info.TunerCount || '?') + ' tuners';
                if (!state.lineup.length) {
                    toast('Tuner found but no channels. Run a scan: Settings → Tuner & advanced → Scan for channels.', true);
                }
                buildView();
                loadGuide();
                if (restart && !state.lock) { state.retries = 0; startPlayback(state.current); }
                autoPlay();
                if (cb) { cb(null); }
            });
        });
    }

    // Start the last channel straight away from the channel list saved last time, while the
    // tuner is asked for the current one (which replaces it moments later).
    function playFromCache() {
        try {
            var c = window.SetteeStorage ? window.SetteeStorage.loadLineupCache() : JSON.parse(window.localStorage.getItem(LINEUP_CACHE_KEY) || 'null');
            if (!c || c.base !== normaliseBase(settings.deviceBase) || !(c.lineup instanceof Array) || !c.lineup.length) { return; }
            state.lineup = c.lineup;
            if (indexOfGN(c.lineup, settings.lastChannel) >= 0) { state.panelOpen = false; $('panel').classList.add('closed'); }   // it will play: don't draw the list
            state.cacheDev = c.dev || '';            // lets the saved guide be read before the tuner answers
            BOOT.lineup = Date.now();
            BOOT.fromCache = true;
            buildView();
            autoPlay();
        } catch (e) { }
    }

    function cleanLineup(lineup) {
        var out = [];
        for (var i = 0; i < lineup.length; i++) {
            var c = lineup[i];
            if (!c || !c.URL || !c.GuideNumber) { continue; }
            if (c.DRM) { continue; }   // DRM channels can't be played by third-party apps
            if (c.Favorite && settings.favs[c.GuideNumber] === undefined) { settings.favs[c.GuideNumber] = true; }
            out.push(c);
        }
        return out;
    }

    // ------------------------------------------------------------------
    // Guide data from SiliconDust's XMLTV service (free), the one it offers to third-party apps.
    // Cached in localStorage and refreshed about once a day, at a randomised time as
    // SiliconDust asks, or sooner if the cached data is running out.
    // ------------------------------------------------------------------
    function loadGuide(force) {
        clearTimeout(state.guideTimer);
        state.guideTimer = setTimeout(function () { loadGuide(false); }, GUIDE_CHECK_MS);
        if (!state.device) { return; }
        if (!state.guideCacheRead) {
            readGuideCache(function () { loadGuide(force); });
            return;
        }
        if (!force && !guideNeedsRefresh()) { return; }
        if (state.guideBusy) { return; }
        state.guideBusy = true;
        var dev = state.device;
        // DeviceAuth rotates every few hours, so always read a fresh one.
        getJSON(dev.baseURL + '/discover.json', 5000, function (err, info) {
            var auth = (!err && info && info.DeviceAuth) || dev.DeviceAuth;
            if (!auth) { state.guideBusy = false; state.guideError = 'Tuner gave no guide authorisation'; return; }
            getText(XMLTV_API + encodeURIComponent(auth), 120000, function (err2, text) {
                var t = nowSec();
                if (!err2 && text && window.SetteeXmltv) {
                    var r = null;
                    try {
                        r = window.SetteeXmltv.parse(text, state.lineup, t, GUIDE_HORIZON_S);
                        if (!r.programmes) { r = null; err2 = new Error('no programmes matched your channels'); }
                    } catch (e) { r = null; err2 = e; }
                    if (r) {
                        // Outside the try: a drawing error is not a bad download.
                        state.guideFetchedAt = t;
                        state.guideNextRefresh = t + 20 * 3600 + Math.floor(Math.random() * 8 * 3600);
                        state.guideBusy = false;
                        state.guideError = '';
                        state.logos = r.logos || {};
                        try { setGuide(r.guide, 'xmltv'); } finally { saveGuideCache(); }
                        return;
                    }
                }
                // No guide this time: keep whatever is cached and try again later.
                state.guideBusy = false;
                state.guideError = 'Guide unavailable (' + ((err2 && err2.message) || 'no data') + ')';
                state.guideNextRefresh = nowSec() + GUIDE_RETRY_S;
                if (state.mode === 'guide') { renderGuide(); }
            });
        });
    }

    function setGuide(g, source) {
        state.guide = g;
        state.guideSource = source;
        state.guideRev = (state.guideRev || 0) + 1;
        if (window.SetteeRatings) { window.SetteeRatings.applyGuide(g); }
        // How much of the guide carries age ratings (shown in Stream info).
        var rated = 0, total = 0, systems = {};
        for (var gn in g) {
            if (!g.hasOwnProperty(gn)) { continue; }
            for (var i = 0; i < g[gn].length; i++) {
                total++;
                if (g[gn][i].Rating && !/^TMDB/.test(g[gn][i].RatingSystem || '')) { rated++; systems[g[gn][i].RatingSystem || g[gn][i].Rating] = true; }
            }
        }
        state.guideRatings = { rated: rated, total: total, systems: Object.keys(systems).slice(0, 6) };
        preloadLogos();
        updateHdPairs();                                 // the schedules show which SD and HD channels match
        if (settings.listFilter === 'tv' || settings.listFilter === 'radio') { buildView(); } else { renderList(); }   // radio is known better now
        syncRadio();
        checkLock();
        if (!$('banner').classList.contains('hidden')) { updateBanner(); }
        if (state.mode === 'guide') { refreshGuideTab(); renderGuide(); }
    }

    function guideCoverageEnd() {
        var end = 0;
        for (var gn in state.guide) {
            if (state.guide.hasOwnProperty(gn)) {
                var a = state.guide[gn];
                if (a.length && a[a.length - 1].EndTime > end) { end = a[a.length - 1].EndTime; }
            }
        }
        return end;
    }

    function guideNeedsRefresh() {
        var t = nowSec();
        if (t >= state.guideNextRefresh) { return true; }
        if (!state.guideSource) { return false; }   // nothing yet: wait for the retry time
        return state.guideSource === 'xmltv' && guideCoverageEnd() < t + 12 * 3600;
    }

    function readGuideCache(cb) {
        if (state.guideCacheRead) { if (cb) { cb(); } return; }
        if (state.guideCacheWaiters) { if (cb) { state.guideCacheWaiters.push(cb); } return; }
        state.guideCacheWaiters = cb ? [cb] : [];
        function done(c) {
            state.guideCacheRead = true;
            try {
                var dev = state.device ? state.device.DeviceID : state.cacheDev;
                if (c && dev && c.device === dev && c.guide && !state.guideSource) {
                    state.guideFetchedAt = c.fetchedAt || 0;
                    state.guideNextRefresh = c.nextRefresh || 0;
                    state.logos = c.logos || {};
                    if (!c.logos) { state.guideNextRefresh = 0; }   // cached before logos were kept: fetch again now
                    setGuide(c.guide, 'xmltv');
                }
            } catch (e) { }
            var w = state.guideCacheWaiters || [];
            state.guideCacheWaiters = null;
            for (var i = 0; i < w.length; i++) { try { w[i](); } catch (e2) { } }
        }
        if (window.SetteeStorage) { window.SetteeStorage.readGuide(done); }
        else { done(null); }
    }

    function saveGuideCache() {
        if (!state.device || !window.SetteeStorage) { return; }
        window.SetteeStorage.writeGuide({
            device: state.device.DeviceID,
            fetchedAt: state.guideFetchedAt,
            nextRefresh: state.guideNextRefresh,
            logos: state.logos,
            guide: state.guide
        });
    }

    // (progSearch is provided by js/epg.js via Epg.progSearch.)

    function nowNext(gn) {
        var progs = state.guide[gn];
        if (!progs || !progs.length) { return null; }
        var t = Date.now() / 1000, i = progSearch(progs, t);
        if (i >= 0 && progs[i].EndTime > t) {
            return { now: progs[i], next: progs[i + 1] || null };
        }
        return null;
    }

    // ------------------------------------------------------------------
    // Channel list
    // ------------------------------------------------------------------
    function isHiddenCh(c) { return !!(c && settings.hidden && settings.hidden[c.GuideNumber]); }

    function hiddenChannels() {
        var out = [];
        for (var i = 0; i < state.lineup.length; i++) {
            var c = state.lineup[i];
            if (grouping() && sdPartner(c)) { continue; }
            if (isHiddenCh(c)) { out.push(c); }
        }
        return out;
    }

    function hideChannel(c) {
        if (!c) { return; }
        settings.hidden[c.GuideNumber] = true;
        saveSettings();
        buildView();
        if (isPlayingCh(c)) {
            if (state.view.length) { tune(state.view[state.focus]); }
            else { stopWatching(); }
        }
        toast('Hidden ' + (c.GuideName || c.GuideNumber) + '. Restore in Settings → Channels & guide');
    }

    function unhideChannel(gn) {
        if (!settings.hidden || !settings.hidden[gn]) { return; }
        delete settings.hidden[gn];
        saveSettings();
        buildView();
    }

    function unhideAllChannels() {
        settings.hidden = {};
        saveSettings();
        buildView();
        toast('All hidden channels restored');
    }

    function buildView() {
        var keepGN = state.view[state.focus] ? state.view[state.focus].GuideNumber : (state.current && state.current.GuideNumber);
        var epgGN = state.mode === 'guide' && isChTab(state.epg.tab) && state.view[state.epg.row] ? state.view[state.epg.row].GuideNumber : null;
        var f = settings.listFilter, i;
        state.view = [];
        if (f === 'favs' || f === 'tv' || f === 'radio') {
            for (i = 0; i < state.lineup.length; i++) {
                var c = state.lineup[i];
                if (grouping() && sdPartner(c)) { continue; }          // an HD copy: listed as its SD channel
                if (isHiddenCh(c)) { continue; }
                if (f === 'favs' ? settings.favs[c.GuideNumber] : isRadio(c) === (f === 'radio')) { state.view.push(c); }
            }
        } else if (f === 'recent') {
            for (i = 0; i < settings.recent.length; i++) {
                var rc = canonical(lineupCh(settings.recent[i]));
                if (rc && !isHiddenCh(rc) && indexOfGN(state.view, rc.GuideNumber) < 0) { state.view.push(rc); }
            }
        }
        if (f !== 'tv' && !state.view.length && state.lineup.length) {
            toast(f === 'favs' ? 'No favourites yet. Press Yellow on a channel to add it.' : f === 'radio' ? 'No radio stations found' : 'No recent channels yet.');
            f = settings.listFilter = 'tv';
            saveSettings();
            return buildView();
        }
        if (!state.view.length) {
            for (i = 0; i < state.lineup.length; i++) {
                if (!isHiddenCh(state.lineup[i])) { state.view.push(state.lineup[i]); }
            }
            if (!state.view.length) { state.view = state.lineup.slice(); }
        }
        if (state.epg.tab === 'favs' && settings.listFilter !== 'favs') { state.epg.tab = 'channels'; state.epg.lastTop = null; }
        renderFilterLabel();
        state.focus = Math.max(0, indexOfGN(state.view, keepGN));
        if (epgGN !== null) {                       // the guide stays on the same channel
            var ei = indexOfGN(state.view, epgGN);
            state.epg.row = ei >= 0 ? ei : Math.max(0, Math.min(state.epg.row, state.view.length - 1));
        }
        state.guideRev = (state.guideRev || 0) + 1;
        renderList();
    }

    // The channel list's heading: which list it is. Up from the first channel highlights it, and
    // Left/Right then switch lists.
    function renderFilterLabel() {
        var el = $('filter-label'), f = settings.listFilter;
        el.innerHTML = '';
        el.className = 'filter-label' + (state.filterFocus ? ' focused' : '');
        if (state.pick) { el.textContent = state.pick === 'pip' ? 'Small picture' : !state.dual || state.dual.mainSide === 'left' ? 'Right-hand side' : 'Left-hand side'; return; }
        el.appendChild(node('span', 'fl-a', '\u2039'));
        el.appendChild(node('span', 'fl-t', FILTER_LABELS[f]));
        el.appendChild(node('span', 'fl-a', '\u203A'));
    }

    function setFilterFocus(on) {
        state.filterFocus = on;
        var li = $('channel-list').children[state.focus];
        if (li) { li.classList.toggle('focused', !on); }
        startMarquee(on ? null : li, '.now, .sub');
        renderFilterLabel();
    }

    // Next or previous list; an empty one (no favourites yet) is passed over.
    // A list with nothing in it (no favourites, no radio, nothing watched yet).
    // Channels a second picture can show: the list on screen, or every channel if that list has
    // none with a picture (e.g. it's on Radio).
    function pictureList() {
        var v = state.view.length ? state.view : state.lineup;
        for (var i = 0; i < v.length; i++) { if (!isRadio(v[i]) && !isHiddenCh(v[i])) { return v; } }
        var out = [];
        for (var j = 0; j < state.lineup.length; j++) { if (!isHiddenCh(state.lineup[j])) { out.push(state.lineup[j]); } }
        return out.length ? out : state.lineup;
    }

    function filterEmpty(f) {
        var i;
        // Counted the way buildView lists them: HD copies shown as their SD channel; Recent only
        // channels still in the lineup.
        if (f === 'favs' || f === 'radio') {
            for (i = 0; i < state.lineup.length; i++) {
                var c = state.lineup[i];
                if (grouping() && sdPartner(c)) { continue; }
                if (isHiddenCh(c)) { continue; }
                if (f === 'favs' ? settings.favs[c.GuideNumber] : isRadio(c)) { return false; }
            }
            return true;
        }
        if (f === 'recent') {
            for (i = 0; i < settings.recent.length; i++) {
                var r = canonical(lineupCh(settings.recent[i]));
                if (r && !isHiddenCh(r)) { return false; }
            }
            return true;
        }
        return false;
    }

    // Next or previous list, passing over empty ones (quietly).
    function stepFilter(d) {
        var n = LIST_FILTERS.length, i = LIST_FILTERS.indexOf(settings.listFilter);
        for (var k = 1; k < n; k++) {
            var f = LIST_FILTERS[((i + d * k) % n + n) % n];
            if (filterEmpty(f)) { continue; }
            setFilter(f, true);
            if (settings.listFilter === f) { break; }
        }
        state.focus = 0;                                // Down goes to the first channel of the new list
        renderList();
    }

    // Most recently watched first; the second one is the "previous channel".
    function noteRecent(gn) {
        var r = settings.recent, i = r.indexOf(gn);
        if (i >= 0) { r.splice(i, 1); }
        r.unshift(gn);
        if (r.length > RECENT_MAX) { r.length = RECENT_MAX; }
    }

    function lineupCh(gn) { var i = indexOfGN(state.lineup, gn); return i >= 0 ? state.lineup[i] : null; }

    function goPrevious() {
        if (state.previous) { tune(state.previous); closePanel(); }
        else { toast('No previous channel yet'); }
    }

    function indexOfGN(arr, gn) {
        for (var i = 0; i < arr.length; i++) { if (arr[i].GuideNumber === gn) { return i; } }
        return -1;
    }

    // Radio: the tuner reports an audio-only service, or the guide files its programmes as
    // "Audio", or the TV's player found no picture in it. The tuner only knows the codecs of
    // channels it has tuned, so failing all that, Freeview's radio numbers (700-789) decide.
    function isRadio(c) {
        if (!c) { return false; }
        if (c.VideoCodec) { return false; }
        if (c.AudioCodec) { return true; }
        var seen = settings.radioSeen[c.GuideNumber];
        if (seen !== undefined) { return seen; }
        var g = state.guide[c.GuideNumber];
        if (g && g.length) { return hasCat(g[0], /^audio$/i); }
        var n = parseInt(c.GuideNumber, 10);
        return n >= 700 && n <= 789;
    }

    // ------------------------------------------------------------------
    // HD and SD copies of a channel (BBC One and BBC One HD) show as one channel, in the SD
    // channel's place, playing HD unless SD is chosen (for all, or for that channel).
    // settings.hdPairs maps an SD channel number to its HD copy's.
    // ------------------------------------------------------------------
    function grouping() { return settings.hdMode !== 'both'; }
    function hdPartner(ch) { var g = ch && settings.hdPairs[ch.GuideNumber]; return g ? lineupCh(g) : null; }
    function sdPartner(ch) {
        if (!ch) { return null; }
        for (var gn in settings.hdPairs) { if (settings.hdPairs.hasOwnProperty(gn) && settings.hdPairs[gn] === ch.GuideNumber) { return lineupCh(gn); } }
        return null;
    }
    // The channel as listed: an HD copy stands for its SD channel's entry.
    function canonical(ch) { return grouping() && sdPartner(ch) || ch; }
    function wantsHD(ch) { var p = settings.hdPick[ch.GuideNumber]; return p ? p === 'hd' : settings.hdMode !== 'sd'; }
    // The channel actually streamed for a listed one.
    function src(ch) {
        if (!ch || !grouping()) { return ch; }
        var h = hdPartner(ch);
        return h && wantsHD(ch) ? h : ch;
    }

    function isHdCh(c) { return !!c.HD || /\bHD$/i.test(c.GuideName || ''); }
    function hdBase(name) { return String(name || '').toLowerCase().replace(/\s+hd$/, '').replace(/[^a-z0-9]+/g, ' ').trim(); }

    // How many of the HD channel's programmes in the next 12 h the SD one also has (0 unless
    // nearly all: regional names differ, "BBC ONE S East" and "BBC ONE SE HD", but schedules match).
    function schedMatch(hd, sd) {
        var A = state.guide[hd] || [], B = state.guide[sd] || [], t = nowSec(), end = t + 43200, have = {}, n = 0, hit = 0, i;
        for (i = 0; i < B.length; i++) { if (B[i].EndTime > t && B[i].StartTime < end) { have[B[i].StartTime + '|' + B[i].Title] = true; } }
        for (i = 0; i < A.length; i++) {
            if (A[i].EndTime > t && A[i].StartTime < end) { n++; if (have[A[i].StartTime + '|' + A[i].Title]) { hit++; } }
        }
        return n >= 4 && hit / n >= 0.8 ? hit : 0;
    }

    // Find the pairs: same name but "HD", or the same first word and the same programmes.
    // Pairs found from the guide are kept while it hasn't loaded.
    function findHdPairs() {
        var hd = [], sd = [], pairs = {}, taken = {}, i, j;
        for (i = 0; i < state.lineup.length; i++) {
            var c = state.lineup[i];
            if (isRadio(c)) { continue; }
            (isHdCh(c) ? hd : sd).push(c);
        }
        for (i = 0; i < hd.length; i++) {
            var h = hd[i], hn = hdBase(h.GuideName), best = null, score = 0;
            for (j = 0; j < sd.length; j++) {
                var c2 = sd[j], sn = hdBase(c2.GuideName);
                if (taken[c2.GuideNumber]) { continue; }
                if (sn === hn) { best = c2; score = 1e9; break; }
                if (sn.split(' ')[0] !== hn.split(' ')[0]) { continue; }
                var m = schedMatch(h.GuideNumber, c2.GuideNumber);
                if (m > score) { best = c2; score = m; }
            }
            if (!best) {                                   // no guide yet: keep what was found before
                for (var g in settings.hdPairs) {
                    if (settings.hdPairs.hasOwnProperty(g) && settings.hdPairs[g] === h.GuideNumber && lineupCh(g) && !taken[g] &&
                        !(state.guide[g] && state.guide[h.GuideNumber])) { best = lineupCh(g); }
                }
            }
            if (best) { pairs[best.GuideNumber] = h.GuideNumber; taken[best.GuideNumber] = true; }
        }
        return pairs;
    }

    // After a new channel list or guide: regroup, and redraw if anything changed.
    function updateHdPairs() {
        if (!state.lineup.length) { return; }
        var pairs = findHdPairs();
        if (JSON.stringify(pairs) === JSON.stringify(settings.hdPairs)) { return; }
        settings.hdPairs = pairs;
        for (var gn in pairs) {                         // a favourite HD copy makes its channel a favourite
            if (pairs.hasOwnProperty(gn) && settings.favs[pairs[gn]] && settings.favs[gn] === undefined) { settings.favs[gn] = true; }
        }
        saveSettings();
        var cur = state.current && src(state.current);
        if (state.current) { state.current = canonical(state.current); }
        buildView();
        if (state.mode === 'guide') { renderGuide(); }
        // The pairing changed what this channel should stream (e.g. found from the guide just now):
        // switch at live, so the HD/SD labels match what plays. Paused or rewound, leave it be.
        if (state.current && cur && src(state.current) !== cur && state.ts.atLive && !state.paused && !state.dual) {
            state.retries = 0; startPlayback(state.current);
        }
    }

    // SD or HD for the channel playing (More menu). Remembered for that channel.
    function setChannelHd(ch, hd) {
        settings.hdPick[ch.GuideNumber] = hd === (settings.hdMode !== 'sd') ? undefined : (hd ? 'hd' : 'sd');
        if (settings.hdPick[ch.GuideNumber] === undefined) { delete settings.hdPick[ch.GuideNumber]; }
        saveSettings();
        renderList();
        if (isPlayingCh(ch)) { state.retries = 0; startPlayback(state.current); }
        toast(ch.GuideName + ' in ' + (hd ? 'HD' : 'SD'));
    }

    function setHdMode(mode) {
        var cur = state.current && src(state.current);
        settings.hdMode = mode;
        settings.hdPick = {};                           // the new choice is for every channel
        saveSettings();
        // Show both: keep the copy actually playing (HD 101), not its SD entry.
        if (state.current) { state.current = grouping() ? canonical(state.current) : cur; }
        buildView();
        if (state.current && src(state.current) !== cur) { state.retries = 0; startPlayback(state.current); }
    }

    function renderList() {
        if (!state.panelOpen) { state.listDirty = true; return; }   // hidden: drawn when it next opens
        state.listDirty = false;
        state.listMin = Math.floor(nowSec() / 60);
        state.listPlayGN = state.current ? state.current.GuideNumber : '';
        var ul = $('channel-list');
        ul.innerHTML = '';
        if (!state.view.length) {
            var li0 = document.createElement('li');
            li0.className = 'empty';
            li0.textContent = state.device ? 'No channels' : 'Looking for your tuner…';
            ul.appendChild(li0);
            return;
        }
        var frag = document.createDocumentFragment();
        for (var i = 0; i < state.view.length; i++) {
            var c = state.view[i];
            var li = document.createElement('li');
            if (i === state.focus && !state.filterFocus) { li.className = 'focused'; }
            if (state.current && state.current.GuideNumber === c.GuideNumber) { li.className += ' playing'; }

            // Left: number and name (in place of a logo). Right: compact time meta, what's on,
            // subtle progress bar, and (shown when highlighted) the episode/genre or what's next.
            li.appendChild(logoBlock(c, 'logo'));
            var title = node('div', 'title');
            var meta = node('span', 'meta');
            var watchingThis = !!(state.current && state.current.GuideNumber === c.GuideNumber);
            if (watchingThis) { meta.appendChild(playIcon()); meta.appendChild(node('b', 'w', 'Watching')); }
            var nn = nowNext(c.GuideNumber), tNow = nowSec();
            if (nn) {
                var leftM = Math.max(1, Math.round((nn.now.EndTime - tNow) / 60));
                meta.appendChild(document.createTextNode(watchingThis ? ('·  ' + leftM + 'm left') :
                    (hhmm(nn.now.StartTime) + '–' + hhmm(nn.now.EndTime) + '  ·  ' + leftM + 'm left')));
            } else if (isRadio(c)) { meta.appendChild(document.createTextNode('Radio')); }
            title.appendChild(meta);
            var now = node('span', 'now' + (nn ? '' : ' none'));
            if (nn && nn.now.Rating) { now.appendChild(ratingBadge(nn.now.Rating, true)); }
            now.appendChild(document.createTextNode(nn ? (nn.now.Title || '') : 'No information'));
            title.appendChild(now);
            if (nn) {
                var ep = [nn.now.Episode, nn.now.EpisodeTitle].filter(function (x) { return x; }).join('  ·  ') ||
                    (nn.now.Categories && nn.now.Categories[0]) || '';
                var sub = ep || (nn.next ? 'Next  ' + hhmm(nn.next.StartTime) + '  ' + (nn.next.Title || '') : '');
                if (sub) { title.appendChild(node('span', 'sub', sub)); }
                if (nn.now.EndTime > nn.now.StartTime) {
                    var cb = node('div', 'cbar'), cf = node('div');
                    cf.style.width = progPct(nn.now, tNow) + '%';
                    cb.appendChild(cf);
                    title.appendChild(cb);
                }
            }
            li.appendChild(title);
            if (settings.favs[c.GuideNumber]) {
                var fav = document.createElement('span'); fav.className = 'fav'; fav.textContent = '★';
                li.appendChild(fav);
            }
            if (src(c).HD) { li.appendChild(node('span', 'hd', 'HD')); }
            frag.appendChild(li);
        }
        ul.appendChild(frag);
        scrollFocusedIntoView();
        startMarquee(state.filterFocus ? null : ul.children[state.focus], '.now, .sub');
    }

    // ---- Text too long for its line: once the highlight has rested a moment, it scrolls to the end
    // and back (as TV home screens do), then stops when the highlight moves.
    var marquee = { timer: null, els: [] };
    function stopMarquee() {
        clearTimeout(marquee.timer);
        for (var i = 0; i < marquee.els.length; i++) { marquee.els[i].classList.remove('mq'); }
        marquee.els = [];
    }
    function startMarquee(root, sel) {
        stopMarquee();
        if (!root) { return; }
        marquee.timer = setTimeout(function () {
            var els = root.querySelectorAll(sel);
            for (var i = 0; i < els.length; i++) {
                var el = els[i], over = el.scrollWidth - el.clientWidth;
                if (over < 4) { continue; }
                var inner = el.firstChild && el.firstChild.className === 'mq-in' ? el.firstChild : null;
                if (!inner) {
                    inner = document.createElement('span');
                    inner.className = 'mq-in';
                    while (el.firstChild) { inner.appendChild(el.firstChild); }
                    el.appendChild(inner);
                }
                inner.style.setProperty('--mq', (-over - 8) + 'px');
                inner.style.animationDuration = Math.max(5, over / 45 + 3) + 's';   // about 45 px a second, with rests
                el.classList.add('mq');
                marquee.els.push(el);
            }
        }, 1800);
    }

    // Channel identity: the logo from the guide data when there is one (with the number under it),
    // else the number and name. A logo that fails to load falls back to the name.
    // Logos are shown as clean white silhouettes so they all read on the dark panels. Each is
    // processed once when it first loads (SiliconDust's image server allows cross-origin reads):
    //  - near-white pixels enclosed by the logo's colour (letters cut into a box) become holes,
    //    so the letters still show;
    //  - a logo that is a filled box with its own colours (BBC One, BBC Four) is kept as it is.
    // The kind ('w' white / 'b' boxed) is remembered; the white version is rebuilt per session.
    var LOGO_KIND_KEY = 'settee.logokind2';      // 2: near-white boxes count as white
    var logoKinds = null, logoKindTimer = null, logoWhite = {}, logoWaiting = {};

    function logoKind(src) {
        if (!logoKinds) { try { logoKinds = JSON.parse(window.localStorage.getItem(LOGO_KIND_KEY) || '{}') || {}; } catch (e) { logoKinds = {}; } }
        return logoKinds[src];
    }

    function whiteLogo(img) {
        try {
            var w = 180, h = 135, cv = document.createElement('canvas');
            cv.width = w; cv.height = h;
            var cx = cv.getContext('2d');
            cx.drawImage(img, 0, 0, w, h);
            var id = cx.getImageData(0, 0, w, h), d = id.data;
            var kind = new Uint8Array(w * h);                    // 0 clear, 1 white-ish, 2 coloured
            var n = 0, nw = 0, x0 = w, y0 = h, x1 = -1, y1 = -1, x, y, i;
            for (y = 0; y < h; y++) {
                for (x = 0; x < w; x++) {
                    i = (y * w + x) * 4;
                    if (d[i + 3] < 128) { continue; }
                    var mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
                    kind[y * w + x] = mn > 200 && mx - mn < 40 ? 1 : 2;
                    n++;
                    if (kind[y * w + x] === 1) { nw++; }
                    if (x < x0) { x0 = x; } if (x > x1) { x1 = x; } if (y < y0) { y0 = y; } if (y > y1) { y1 = y; }
                }
            }
            if (!n) { return null; }
            if (n / ((x1 - x0 + 1) * (y1 - y0 + 1)) > 0.7) {
                // A filled box. Coloured (BBC One, TLC): keep its own colours. Near-white with the
                // letters cut out (BBC Four): it's a white logo already, so it's treated like one
                // (on Comfy's cream a pale box would all but vanish).
                if (nw / n < 0.8) { return null; }
                for (i = 0; i < d.length; i += 4) { if (d[i + 3]) { d[i] = d[i + 1] = d[i + 2] = 255; } }
                cx.putImageData(id, 0, 0);
                return cv.toDataURL('image/png');
            }
            // A white pixel is a hole (letters cut into a box) when the first non-white pixel in each of
            // the four directions is coloured. Four sweeps record, for every pixel, what that first
            // non-white pixel is (0 none, 2 coloured): linear time, not a scan from every pixel.
            var L = new Uint8Array(w * h), R = new Uint8Array(w * h), U = new Uint8Array(w * h), D = new Uint8Array(w * h), last, j;
            for (y = 0; y < h; y++) {
                for (last = 0, x = 0; x < w; x++) { j = y * w + x; L[j] = last; if (kind[j] !== 1) { last = kind[j]; } }
                for (last = 0, x = w - 1; x >= 0; x--) { j = y * w + x; R[j] = last; if (kind[j] !== 1) { last = kind[j]; } }
            }
            for (x = 0; x < w; x++) {
                for (last = 0, y = 0; y < h; y++) { j = y * w + x; U[j] = last; if (kind[j] !== 1) { last = kind[j]; } }
                for (last = 0, y = h - 1; y >= 0; y--) { j = y * w + x; D[j] = last; if (kind[j] !== 1) { last = kind[j]; } }
            }
            for (y = y0; y <= y1; y++) {
                for (x = x0; x <= x1; x++) {
                    j = y * w + x;
                    var k0 = kind[j];
                    if (!k0) { continue; }
                    i = j * 4;
                    if (k0 === 1 && L[j] === 2 && R[j] === 2 && U[j] === 2 && D[j] === 2) { d[i + 3] = 0; continue; }   // a hole
                    d[i] = d[i + 1] = d[i + 2] = 255;
                }
            }
            cx.putImageData(id, 0, 0);
            return cv.toDataURL('image/png');
        } catch (e) { return null; }
    }

    // White logos are kept on the TV (about 5 KB each), so later launches show them at once with no
    // work. Capped so they never crowd out settings or the guide.
    var LOGO_WHITE_KEY = 'settee.logowhite2', LOGO_WHITE_MAX = 900000;
    try { window.localStorage.removeItem('settee.logokind1'); window.localStorage.removeItem('settee.logowhite1'); } catch (eL) { }   // earlier versions' copies
    var logoWhiteSaved = false, logoWhiteTimer = null;
    function loadLogoWhite() {
        if (logoWhiteSaved) { return; }
        logoWhiteSaved = true;
        try { var o = JSON.parse(window.localStorage.getItem(LOGO_WHITE_KEY) || '{}'); for (var k in o) { if (o.hasOwnProperty(k)) { logoWhite[k] = o[k]; } } } catch (e) { }
    }
    function saveLogoWhite() {
        clearTimeout(logoWhiteTimer);
        logoWhiteTimer = setTimeout(function () {
            var keep = {}, size = 0;
            for (var gn = 0; gn < state.lineup.length; gn++) {          // only logos of channels we have
                var src = state.logos[state.lineup[gn].GuideNumber];
                if (src && logoWhite[src] && !keep[src] && size + logoWhite[src].length < LOGO_WHITE_MAX) { keep[src] = logoWhite[src]; size += logoWhite[src].length; }
            }
            try { window.localStorage.setItem(LOGO_WHITE_KEY, JSON.stringify(keep)); } catch (e) { }
        }, 5000);
    }

    // Logos are made white one at a time, with a pause between, so the app never freezes
    // (doing them all at once held everything up for seconds at launch).
    var logoQueue = [], logoBusy = false;
    function logoWork(fn) {
        logoQueue.push(fn);
        if (!logoBusy) { logoBusy = true; setTimeout(logoNext, 0); }
    }
    function logoNext() {
        var fn = logoQueue.shift();
        if (!fn) { logoBusy = false; return; }
        fn();
        setTimeout(logoNext, 16);
    }

    // cb(url, isWhite) once the logo is ready; cb(null) if it can't be loaded.
    function prepareLogo(src, cb) {
        var k = logoKind(src);
        if (k === 'b') { return cb(src, false); }
        loadLogoWhite();
        if (k === 'w' && logoWhite[src]) { return cb(logoWhite[src], true); }
        if (logoWaiting[src]) { logoWaiting[src].push(cb); return; }
        logoWaiting[src] = [cb];
        var raw = new Image();
        raw.crossOrigin = 'anonymous';
        function done(url, white) { var q = logoWaiting[src]; delete logoWaiting[src]; for (var j = 0; j < q.length; j++) { q[j](url, white); } }
        raw.onload = function () {
            logoWork(function () {
                var url = whiteLogo(raw);
                logoKinds[src] = url ? 'w' : 'b';
                if (url) { logoWhite[src] = url; saveLogoWhite(); }
                clearTimeout(logoKindTimer);
                logoKindTimer = setTimeout(function () { try { window.localStorage.setItem(LOGO_KIND_KEY, JSON.stringify(logoKinds)); } catch (e) { } }, 2000);
                done(url || src, !!url);
            });
        };
        raw.onerror = function () { done(null); };
        raw.src = src;
    }

    // In the background after launch: get every channel's logo ready (downloaded and made white),
    // nearest to the current channel first, one at a time, so scrolling the guide never waits.
    var logoPreloadTimer = null;
    var logoPreloadGen = 0;
    function preloadLogos() {
        clearTimeout(logoPreloadTimer);
        var gen = ++logoPreloadGen;                  // a newer call ends this chain
        logoPreloadTimer = setTimeout(function () {
            var v = state.view, at = state.current ? Math.max(0, indexOfGN(v, state.current.GuideNumber)) : 0, todo = [], seen = {};
            for (var d = 0; d < v.length; d++) {
                var a = v[at + d], b = d ? v[at - d] : null;
                if (a && state.logos[a.GuideNumber]) { todo.push(state.logos[a.GuideNumber]); }
                if (b && state.logos[b.GuideNumber]) { todo.push(state.logos[b.GuideNumber]); }
            }
            (function next() {
                if (gen !== logoPreloadGen) { return; }
                var src = todo.shift();
                while (src && seen[src]) { src = todo.shift(); }
                if (!src) { return; }
                seen[src] = true;
                var go = function () { logoPreloadTimer = setTimeout(next, 30); };
                if (logoKind(src) === 'b') { var im = new Image(); im.onload = im.onerror = go; im.src = src; }   // kept as is: just download it
                else { prepareLogo(src, go); }
            })();
        }, 1500);
    }

    function logoTile(src, onFail) {
        var tile = node('span', 'lgt');
        var img = node('img', 'lg');
        img.alt = '';
        img.style.visibility = 'hidden';                     // shown once it's ready (no flash of the original)
        img.onerror = function () { if (onFail) { onFail(tile); } };
        prepareLogo(src, function (url, white) {
            if (!url) { if (onFail) { onFail(tile); } return; }
            if (white) { img.className += ' mono'; }
            img.src = url;
            img.style.visibility = '';
        });
        tile.appendChild(img);
        return tile;
    }

    // A logo slot (player bar, banner) rebuilt only when the channel or its logo URL changes.
    function setLogoSlot(el, c) {
        var src = c ? (state.logos[c.GuideNumber] || '') : '';
        var key = c ? c.GuideNumber + '|' + src : '';
        if (!el || el.getAttribute('data-gn') === key) { return; }
        el.setAttribute('data-gn', key);
        el.innerHTML = '';
        if (src) { el.appendChild(logoTile(src, function (tile) { if (tile.parentNode) { tile.parentNode.removeChild(tile); } })); }
    }

    // Long channel numbers (4 digits and more, e.g. 5010) set smaller, so they stay in their column.
    function numSize(gn) { var l = String(gn || '').length; return l >= 5 ? ' longer' : l === 4 ? ' long' : ''; }

    // Channel identity for the list: the number, then the logo tile (or the name if there's no logo).
    function logoBlock(c, cls) {
        var box = node('div', cls), src = state.logos[c.GuideNumber];
        box.appendChild(node('span', 'num' + numSize(c.GuideNumber), c.GuideNumber));
        if (src) {
            box.className += ' has-img';
            box.appendChild(logoTile(src, function (tile) {
                box.className = box.className.replace(' has-img', '');
                if (tile.parentNode) { tile.parentNode.removeChild(tile); }
            }));
        }
        box.appendChild(node('span', 'name', c.GuideName || ''));
        return box;
    }

    // Holding Up/Down speeds up: a row per repeat at first, then 2, then 5, then a page (CH+/-
    // still page straight away). Letting go (key-up, or a pause in the repeats) starts slow again.
    function holdStep(e) {
        var now = Date.now(), h = state.hold;
        if (!h || h.key !== e.keyCode || now - h.last > 350) { h = state.hold = { key: e.keyCode, start: now, last: now }; }
        h.last = now;
        var held = now - h.start;
        return held < 700 ? 1 : held < 1800 ? 2 : held < 3200 ? 5 : EPG.rows;
    }
    function holding() { return !!(state.hold && Date.now() - state.hold.last < 350 && state.hold.last > state.hold.start); }

    function moveFocus(delta, clamp) {
        if (!state.view.length) { return; }
        var items = $('channel-list').children;
        if (items[state.focus]) { items[state.focus].classList.remove('focused'); }
        var n = state.view.length;
        state.focus = clamp ? Math.max(0, Math.min(n - 1, state.focus + delta)) : (state.focus + delta + n) % n;   // held: stop at the ends
        if (items[state.focus]) { items[state.focus].classList.add('focused'); }
        startMarquee(items[state.focus], '.now, .sub');
        state.listMoved = true;
        scrollFocusedIntoView(true);
    }

    // The highlighted channel kept mid-list. The list slides there (animate), or jumps (redrawn,
    // opened, or a big step); a held key gets a quick, even slide so it keeps up.
    function scrollFocusedIntoView(animate) {
        var ul = $('channel-list');
        var li = ul.children[state.focus];
        if (!li) { return; }
        var rowH = li.offsetHeight || 72;
        var visible = Math.floor(ul.parentNode.clientHeight / rowH) || 10;
        var max = Math.max(0, ul.children.length - visible);
        var first = Math.max(0, Math.min(max, state.focus - Math.floor(visible / 2)));
        var y = -first * rowH, jump = Math.abs(y - (state.listY || 0)) > rowH * 2;
        ul.classList.toggle('still', !animate || jump);
        ul.classList.toggle('quick', !!animate && holding());
        ul.style.transform = 'translateY(' + y + 'px)';
        state.listY = y;
    }

    function openPanel() {
        hide($('banner'));
        $('panel').classList.remove('closed');
        state.panelOpen = true;
        if (state.filterFocus) { state.filterFocus = false; renderFilterLabel(); }
        state.listMoved = false;                     // opens on your channel: Back closes
        if (settings.listFilter === 'recent') { buildView(); }   // newest first each time it opens
        var prevFocus = state.focus;
        if (state.current) {
            var i = indexOfGN(state.view, state.current.GuideNumber);
            if (i >= 0) { state.focus = i; }
        }
        var ul = $('channel-list'), curGN = state.current ? state.current.GuideNumber : '';
        if (!state.listDirty && state.listMin === Math.floor(nowSec() / 60) && state.listPlayGN === curGN && state.view.length && ul.children.length === state.view.length) {
            if (ul.children[prevFocus]) { ul.children[prevFocus].classList.remove('focused'); }
            if (ul.children[state.focus]) { ul.children[state.focus].classList.add('focused'); }
            scrollFocusedIntoView();
            startMarquee(ul.children[state.focus], '.now, .sub');
            return;
        }
        renderList();
    }

    function closePanel() {
        if (!state.current) { return; }   // nothing to show behind it
        endPick();                        // however it closes, the next opening is the plain list
        $('panel').classList.add('closed');
        state.panelOpen = false;
        stopMarquee();
    }

    // ------------------------------------------------------------------
    // Playback (Samsung AVPlay)
    // ------------------------------------------------------------------
    function streamURL(ch) {
        var url = src(ch).URL;                          // the HD (or SD) copy chosen for it
        if (settings.transcode) { url += (url.indexOf('?') < 0 ? '?' : '&') + 'transcode=' + settings.transcode; }
        return url;
    }

    // Tune immediately (used for Enter / autoplay)
    function tune(ch) {
        ch = canonical(ch);                             // 101 BBC One HD: the BBC One entry
        if (!ch) { return; }
        bar2CancelScrub();                              // a marker on a side bar belongs to the old channel
        endPick();                                      // changing channel ends choosing a second one
        if (state.scan && state.scan.running) { toast('A channel scan is running: channels can be changed when it finishes'); return; }
        // Already in the second picture: swap the two rather than show it twice.
        if (state.dual && !state.swapping && canonical(state.dual.ch).GuideNumber === ch.GuideNumber && state.current) { swapPictures(); return; }
        clearTimeout(state.zapTimer);
        state.zapTimer = null;
        if (state.current && state.current.GuideNumber !== ch.GuideNumber) { state.previous = state.current; }
        state.current = ch;
        state.retries = 0;
        state.wakeGrace = false;
        state.stalls = 0;
        state.restarts = [];
        state.ts.tapAt = Date.now();
        settings.lastChannel = ch.GuideNumber;
        noteRecent(ch.GuideNumber);
        saveSettings();
        showBanner();
        startPlayback(ch);
        syncRadio();
    }

    // Zap with debounce so holding CH+ doesn't hammer the tuner
    function zap(delta) {
        var list = state.view.length ? state.view : state.lineup;
        bar2CancelScrub();                              // a marker on a side bar belongs to the old channel
        cancelScrub();                                  // and so does one on the main bar
        if (!list.length) { return; }
        if (state.scan && state.scan.running) { toast('A channel scan is running: channels can be changed when it finishes'); return; }
        var base = state.current ? indexOfGN(list, state.current.GuideNumber) : -1, next = null;
        // Side by side: step over the channel the other picture shows.
        for (var n = 1; n <= list.length && !next; n++) {
            var c = list[((base + delta * n) % list.length + list.length) % list.length];
            if (!(state.dual && state.dual.ch && c.GuideNumber === state.dual.ch.GuideNumber)) { next = c; }
        }
        if (!next) { return; }
        // Only the channel we started from counts as "previous", not each one zapped past.
        if (state.current && !state.zapTimer) { state.previous = state.current; }
        state.ts.tapAt = Date.now();             // timed from the last press
        state.current = next;
        state.retries = 0;
        state.stalls = 0;
        state.restarts = [];
        endReplay();
        hideLock();
        showBanner();
        syncRadio();
        stopPlayback();
        state.playToken++;                       // drop in-flight callbacks for the old channel
        clearInterval(state.ts.pollTimer);
        startLoader();
        clearTimeout(state.zapTimer);
        state.zapTimer = setTimeout(function () {
            state.zapTimer = null;
            settings.lastChannel = next.GuideNumber;
            noteRecent(next.GuideNumber);
            saveSettings();
            startPlayback(next);
        }, ZAP_DEBOUNCE_MS);
    }

    // ------------------------------------------------------------------
    // Rewind service (service/timeshift.js, runs on the TV). The player always plays the
    // service's stream ("relay"): live, it follows the tuner as fast as playing it directly;
    // paused, it just stops reading; rewound, it is reopened at the chosen moment of the
    // recording. Rewind Off, or no service: the player reads the tuner directly ("direct").
    // ------------------------------------------------------------------
    var TS_ID = 'SetteeTV01.Rewind';   // TS_BASE is defined at the top with SetteeNet
    var TS_CATCHUP_S = 8;
    var REWIND_STEP_S = 10, FORWARD_STEP_S = 30;
    var REWIND_MODES = ['smart', 'always', 'off'];
    var REWIND_LABELS = { smart: 'Smart', always: 'Always (USB)', off: 'Off' };

    function ensureService(cb, any) {
        if ((settings.rewind === 'off' && !any) || !av) { return cb(false); }
        if (state.ts.ready) { return cb(true); }
        if (state.ts.failedAt && Date.now() - state.ts.failedAt < 60000) { return cb(false); }
        if (state.ts.waiters) { state.ts.waiters.push(cb); return; }     // already starting it
        state.ts.waiters = [cb];
        function done(ok) {
            var w = state.ts.waiters || [];
            state.ts.waiters = null;
            if (ok && !BOOT.service) { BOOT.service = Date.now(); }
            for (var i = 0; i < w.length; i++) { w[i](ok); }
        }
        function fail(why) { state.ts.ready = false; state.ts.failedAt = Date.now(); state.ts.lastError = why; done(false); }
        // Ask Samsung to start the service straight away (harmless if it's already running) and
        // poll until it answers (once it has the launch's token, it answers this app only).
        var until = Date.now() + 14000;
        function waitPing() {
            getText(TS_BASE + '/ping', 600, function (e) {
                if (!e) { state.ts.ready = true; return done(true); }
                if (Date.now() > until) { return fail('service did not answer'); }
                setTimeout(waitPing, 150);
            });
        }
        BOOT.svcAsk = Date.now();
        try {
            window.tizen.application.launchAppControl(new window.tizen.ApplicationControl('http://tizen.org/appcontrol/operation/service', null, null, null,
                [new window.tizen.ApplicationControlData('token', [TS_TOKEN])]), TS_ID,
                function () { BOOT.svcLaunched = Date.now(); },
                function (err) { BOOT.svcLaunchErr = (err && (err.name + ' ' + err.message)) || 'launch failed'; });
        } catch (ex) { return fail(ex.message || 'no service support'); }
        waitPing();
    }

    function tsStop() {
        var sid = state.ts.session;                     // named: a stop arriving late can't end a newer session
        state.ts.session = null;
        state.ts.hold = null;
        clearInterval(state.ts.pollTimer);
        if (state.ts.ready) { getText(TS_BASE + '/session/stop' + (sid ? '?s=' + encodeURIComponent(sid) : ''), 2000, function () { }); }
    }

    function tsHold(on, cb) {
        if (!state.ts.session) { if (cb) { cb(null); } return; }
        getJSON(TS_BASE + '/session/hold?on=' + (on ? 1 : 0) + tvStorageQ(), 3000, function (e, r) {
            if (on && r && r.ok) { state.ts.hold = r; }
            if (!on) { state.ts.hold = null; }
            if (cb) { cb(e ? null : r); }
        });
    }

    // Loading: a ring and the channel's name, centred in the picture that is loading.
    function spinnerRect() {
        var pv = previewBox();
        if (pv) { return [pv.x, pv.y, pv.w, pv.h]; }
        return splitActive() ? mainRect() : [0, 0, 1920, 1080];
    }

    function placeSpin(el, r, ch) {
        el.style.left = Math.round(r[0] + r[2] / 2) + 'px';
        el.style.top = Math.round(r[1] + r[3] / 2) + 'px';
        // The same card as changing channel: the channel's logo, its name, a sliding line.
        el.querySelector('.spin-ch').textContent = ch ? ch.GuideName || '' : '';
        if (ch) { setLogoSlot(el.querySelector('.spin-logo'), ch); }
        el.classList.toggle('small', r[2] < 1000);
    }

    function showSpinner() {
        if (state.loadCard) { return; }            // the channel card is showing the loading instead
        placeSpin($('spinner'), spinnerRect(), state.current); show($('spinner'));
    }

    // Changing channel, full screen: the channel's logo card is the loader (its line slides while
    // the stream loads), and it stays through a slow-motion start. Elsewhere, the spinner.
    function startLoader() {
        var c = state.current;
        if (!c || splitActive() || state.lock) { showSpinner(); return; }
        hide($('spinner'));
        var el = $('rampcard');
        placeCard();
        setLogoSlot($('rampcard-logo'), c);
        $('rampcard-name').textContent = c.GuideName || '';
        clearInterval(state.rampTimer);
        var fill = $('rampcard-fill');
        fill.style.transition = 'none';
        fill.style.width = '';
        el.classList.add('loading');
        el.classList.remove('out');
        if (el.classList.contains('hidden')) { show(el); }   // only animates in when it first appears
        state.loadCard = true;
        clearTimeout(state.loadCardTimer);
        state.loadCardTimer = setTimeout(endLoaderCard, 20000);   // never left up if something goes wrong
    }

    // The channel card sits in the middle of the picture: full screen, or the guide's preview window.
    function placeCard() {
        var el = $('rampcard'), r = spinnerRect();
        el.style.left = Math.round(r[0] + r[2] / 2) + 'px';
        el.style.top = Math.round(r[1] + r[3] / 2) + 'px';
        el.classList.toggle('small', r[2] < 1000);
    }

    function endLoaderCard() {
        var el = $('rampcard');
        state.loadCard = false;
        clearTimeout(state.loadCardTimer);
        clearInterval(state.rampTimer);
        if (el.classList.contains('hidden')) { return; }
        el.classList.add('out');
        setTimeout(function () { if (el.classList.contains('out')) { hide(el); el.classList.remove('out'); el.classList.remove('loading'); } }, 600);
    }

    function showSpinner2(on) {
        var el = $('spinner2'), d = state.dual;
        if (!on || !d || state.mode === 'guide') { hide(el); return; }
        placeSpin(el, subRect(), d.zapTo || d.ch);
        show(el);
    }

    function curTime() { try { return av.getCurrentTime(); } catch (e) { return 0; } }

    // Once playing: does this channel have a picture? Remembered, so radio sorts itself out.
    function noteTracks() {
        var c = state.current;
        if (!c || !av || c.VideoCodec || c.AudioCodec) { return; }
        var v = false, a = false;
        try {
            var all = av.getTotalTrackInfo();
            for (var i = 0; i < all.length; i++) { if (all[i].type === 'VIDEO') { v = true; } if (all[i].type === 'AUDIO') { a = true; } }
        } catch (e) { return; }
        if (!a && !v) { return; }
        var radio = a && !v, was = isRadio(c);
        settings.radioSeen[c.GuideNumber] = radio;
        saveSettings();
        if (radio !== was) {
            if (settings.listFilter === 'tv' || settings.listFilter === 'radio') { buildView(); }
            syncRadio();
        }
    }

    function startPlayback(ch) {
        stopPlayback();
        state.failed = false;
        if (document.hidden) { state.playToken++; return; }   // in the background: don't take a tuner
        var lp = lockedProg(ch);
        if (lp) { state.playToken++; tsStop(); state.lock = null; showLock(ch, lp); return; }
        hideLock();
        state.ts.relayT0 = null;
        state.ts.atLive = true;
        state.ts.slowK = 1;
        state.ts.status = null;
        state.ts.pausePos = null;
        state.scrub = null;
        var token = ++state.playToken;
        var launch = !state.ts.launched;                // the app's first channel: no quick start (see below)
        state.ts.launched = true;
        var tm = { tap: state.ts.tapAt || Date.now(), start: Date.now(), sessOk: 0 };   // channel-change timing
        state.ts.tapAt = 0;
        document.body.classList.remove('idle');
        startLoader();

        if (!av) {
            endLoaderCard();
            hide($('spinner'));
            toast('Preview mode: video only plays on the TV. Stream URL: ' + streamURL(ch));
            return;
        }
        var hdSound = needsSoundFix(ch);
        if (settings.rewind === 'off' && !hdSound) { tsStop(); return openPlayer(token, streamURL(ch), 'direct', { tm: tm }); }
        function viaService(ok) {
            if (token !== state.playToken) { return; }
            if (!ok) { noteDirect(state.ts.lastError); return openPlayer(token, streamURL(ch), 'direct', { tm: tm }); }
            getJSON(TS_BASE + '/session/start?mode=' + svcMode() + tvStorageQ() + steadyQ() + '&ch=' + encodeURIComponent(ch.GuideNumber) +
                '&url=' + encodeURIComponent(streamURL(ch)), 5000, function (e, r) {
                if (token !== state.playToken) { return; }
                if (e || !r || !r.ok) {
                    if (e) { state.ts.ready = false; }
                    noteDirect(e ? e.message : r && r.error);
                    return openPlayer(token, streamURL(ch), 'direct', { tm: tm });
                }
                state.ts.session = r.id;
                bindUnlocks(r.id);
                state.ts.hold = null;
                tm.sessOk = Date.now();
                // Quick start: the service stretches the first second to four, with
                // silence for its sound, so the player might start after one (SD channels only).
                // At launch the channel loads behind its logo card instead: slow motion there
                // (often in the guide's preview) looked odd and saved little.
                var ramp = launch ? 0 : quickStartFor(ch);
                openPlayer(token, TS_BASE + '/s/relay.ts?s=' + r.id + (ramp ? '&ramp=' + ramp : '') + '&t=' + Date.now(), 'relay', { tm: tm, ramp: !!ramp });
                startTsPoll(token);
            });
        }
        if (!state.ts.ready && !(state.ts.failedAt && Date.now() - state.ts.failedAt < 60000)) {
            // The rewind service is still starting (app launch). Wait a little for it: through it
            // the channel gets quick start, and there's no switch-over a few seconds later. If it's
            // slow, play straight from the tuner and move over once it's ready. SD channels with
            // quick start wait longer, as they start about a second after the service anyway, and
            // HD longer still: straight from the tuner its sound would be silent.
            var quick = launch ? 0 : quickStartFor(ch);
            var gaveUp = false;
            var wait = setTimeout(function () {
                gaveUp = true;
                if (token === state.playToken) { BOOT.direct = true; openPlayer(token, streamURL(ch), 'direct', { tm: tm }); }
            }, hdSound ? 6000 : quick ? 3000 : 1000);
            ensureService(function (ok) {
                if (gaveUp) { if (ok && token === state.playToken) { upgradeToRelay(ch); } return; }
                clearTimeout(wait);
                viaService(ok);
            }, hdSound);
            return;
        }
        ensureService(viaService, hdSound);
    }

    // Freeview HD sound (AAC sent as LATM) plays silently on newer Samsung TVs. The service
    // rewraps it as plain AAC on the way through, so HD channels always go through the service,
    // even with Rewind off (then it only passes the stream on, keeping the usual 30 s in memory).
    // Freeview HD's changes between 1080i and 1080p are smoothed by the service unless turned off.
    function steadyQ() { return settings.steadyPic === false ? '&steady=0' : ''; }
    function needsSoundFix(ch) { return !!(ch && /AAC/i.test(src(ch).AudioCodec || '')); }
    function svcMode() { return settings.rewind === 'off' ? 'smart' : settings.rewind; }
    // The TV's own storage for pause and rewind: only if allowed (Settings → Rewind & replay).
    // Without it, and without a USB stick, only the last 30 s are kept (in memory).
    // Rewind Off: HD channels still pass through the service (for their sound), but nothing is saved.
    function tvStorageQ() { return '&store=' + (settings.rewind === 'off' ? 'none' : settings.saveTo) + '&tvmax=' + tvMaxNow(); }
    // The TV-storage size to ask for: the choice, or the largest that fits right now (the choice
    // itself is kept, for when there's room again). Matches what Save to shows.
    function tvMaxNow() {
        var t = state.tvInfo, g = settings.tvStorageGB;
        while (g > 1 && t && t.usableMB !== undefined && g * 1024 > t.usableMB) { g = g / 2; }
        return g;
    }
    var SAVE_TO = ['usb', 'tv', 'none'];
    var SAVE_LABELS = { usb: 'USB stick', tv: 'TV storage', none: 'Don\'t save' };
    function setSaveTo(w) {
        settings.saveTo = w;
        saveSettings();
        if (w !== 'usb' && settings.rewind === 'always') { setRewind('smart'); toast('Rewind mode set to Smart: Always needs a USB stick'); return; }   // that restarts the stream anyway
        if (state.ts.hold) { tsHold(true); }                // recording now: the service moves it to the new place
        if (state.dual && state.dual.svcHold) { subHold(state.dual, true); }   // the second picture too
    }

    // The USB stick and the TV's own storage, as the rewind service sees them (asked again while
    // the Rewind menus are open, at most every 15 s).
    function storageInfo() {
        if (state.ts.ready && (!state.tvInfoAt || Date.now() - state.tvInfoAt > 15000)) {
            state.tvInfoAt = Date.now();
            getJSON(TS_BASE + '/status', 2000, function (e, st) {
                if (e || !st) { return; }
                if (st.tv) { state.tvInfo = st.tv; }
                if (st.usbInfo) { state.usbInfo = st.usbInfo; }
                var top = state.set && state.set[state.set.length - 1];
                if (state.mode === 'options' && top && (top.id === 'rewind' || top.id === 'saveto')) { renderSettings(); }
            });
        }
        return { usb: state.usbInfo, tv: state.tvInfo };
    }

    // Quick start is for SD channels (MPEG-2 picture, MPEG sound), going by the tuner's channel
    // list; the service checks the stream itself too and reports whether it applied it.
    // (HD was tried with silent AAC: this TV then plays no sound.)
    function quickStartFor(ch) {
        if (!settings.quickStart || state.ts.noRamp || !ch) { return 0; }
        ch = src(ch);
        var v = ch.VideoCodec || '', a = ch.AudioCodec || '';
        return /MPEG2/i.test(v) && (!a || /^MPEG/i.test(a)) ? 1 : 0;
    }

    function upgradeToRelay(ch) {
        var token = state.playToken;
        getJSON(TS_BASE + '/session/start?mode=' + svcMode() + tvStorageQ() + steadyQ() + '&ch=' + encodeURIComponent(ch.GuideNumber) +
            '&url=' + encodeURIComponent(streamURL(ch)), 5000, function (e, r) {
            if (token !== state.playToken || e || !r || !r.ok) { return; }
            var tries = 0;
            // Not switching after all: let the service's session go so it doesn't hold a second tuner.
            function drop() { getText(TS_BASE + '/session/stop?s=' + encodeURIComponent(r.id), 2000, function () { }); }
            (function wait() {
                getJSON(TS_BASE + '/status', 1500, function (e2, st) {
                    if (token !== state.playToken) { return; }
                    var se = !e2 && st && st.session;
                    if (!se || se.id !== r.id || se.status === 'error') { if (se && se.id === r.id) { drop(); } return; }   // e.g. no second tuner: stay as we are
                    if (se.windowSec < 5 && ++tries < 30) { setTimeout(wait, 500); return; }
                    if (state.paused || state.ts.mode !== 'direct' || se.windowSec < 5) { drop(); return; }
                    state.ts.session = r.id;
                    bindUnlocks(r.id);
                    state.ts.status = st;
                    state.ts.statusAt = Date.now();
                    state.ts.hold = null;
                    state.ts.mode = 'relay';
                    BOOT.upgraded = Date.now();
                    openAt(se.liveT - 5, false, 0, true);
                    startTsPoll(state.playToken);
                });
            })();
        });
    }

    function bootText() {
        function s(t) { return t ? '+' + ((t - BOOT.t0) / 1000).toFixed(1) + ' s' : '–'; }
        return 'channels ' + s(BOOT.lineup) + (BOOT.fromCache ? ' (saved list)' : '') + ', service ' + s(BOOT.service) +
            ', picture ' + s(BOOT.moving) + (BOOT.direct ? ' (straight from the tuner)' : '') + (BOOT.upgraded ? ', moved to rewind service ' + s(BOOT.upgraded) : '') +
            (BOOT.svcAsk ? '\n    service: asked ' + s(BOOT.svcAsk) + ', launched ' + s(BOOT.svcLaunched) + (BOOT.svcLaunchErr ? ' (' + BOOT.svcLaunchErr + ')' : '') : '');
    }

    function noteDirect(why) {
        if (state.ts.notedDirect) { return; }
        state.ts.notedDirect = true;
        toast('Rewind unavailable right now' + (why ? ' (' + why + ')' : '') + '; playing directly');
    }

    // Open the player on a URL. opts.paused leaves it paused.
    function openPlayer(token, url, mode, opts) {
        opts = opts || {};
        state.ts.mode = mode;
        state.ts.openUrl = url;
        try { av.stop(); } catch (e0) { }
        try { av.close(); } catch (e1) { }
        state.ts.ramp = !!opts.ramp;
        var sw = { mode: mode, ramp: !!opts.ramp, t0: Date.now(), prepared: 0, seeked: 0, playing: 0, moving: 0, bufDone: 0, tm: opts.tm || null };
        state.ts.lastSwitch = sw;
        notePic('player opened (' + mode + ')');
        if (state.dual) { noteDual('main reopened'); }
        try {
            av.open(url);
            state.ts.dispMethod = null;                // a newly opened player needs its display method set
            av.setListener({
                onbufferingstart: function () {
                    if (token !== state.playToken) { return; }
                    // Once playing, short top-ups (close to live, e.g. two pictures) aren't shown:
                    // only buffering that lasts brings the spinner up.
                    clearTimeout(state.bufTimer);
                    if (sw.bufDone) { notePic('buffering'); }
                    if (sw.bufDone) { state.bufTimer = setTimeout(function () { if (token === state.playToken) { showSpinner(); } }, BUF_SHOW_MS); }
                    else { showSpinner(); }
                },
                onbufferingprogress: function () { },
                onbufferingcomplete: function () { if (token === state.playToken) { clearTimeout(state.bufTimer); hide($('spinner')); if (!sw.bufDone) { sw.bufDone = Date.now(); } else { notePic('buffered'); } } },
                onstreamcompleted: function () {
                    // A live stream "completing" means the tuner dropped the connection.
                    if (token !== state.playToken) { return; }
                    if (state.paused) { state.pauseDropped = true; return; }
                    retry('Stream ended');
                },
                oncurrentplaytime: function () {
                    if (sw.playing && !sw.moving && token === state.playToken) {
                        sw.moving = Date.now(); if (!BOOT.moving) { BOOT.moving = sw.moving; } if (sw.tm) { reportStartTiming(sw); }
                        if (sw.ramp) { showRampCard(token); } else { endLoaderCard(); }
                    }
                },
                onerror: function (type) {
                    if (token !== state.playToken) { return; }
                    if (state.paused) { state.pauseDropped = true; return; }
                    retry(type);
                },
                onevent: function () { },
                onsubtitlechange: function (duration, text) {
                    if (token === state.playToken && settings.subs) { showSubText(text, duration); }
                },
                ondrmevent: function () { }
            });
            applyAspect();
            if (state.dual) {
                try { av.setStreamingProperty('IN_APP_MULTIVIEW', 'VIDEO_VIEW_RESOURCE_MAIN'); } catch (eM) { }
            }
            // Sound on or off is set here, before prepare: switching it while playing stalls the player.
            if (state.dual && state.dual.audio === 'sub') { try { av.disableAudioStream(); } catch (eA) { } }
            else if (state.dual) { try { av.enableAudioStream(); } catch (eB) { } }
            setBuffers(av, sw);
            av.prepareAsync(function () {
                if (token !== state.playToken) { return; }
                sw.prepared = Date.now();
                function go() {
                    sw.seeked = sw.seeked || Date.now();
                    try {
                        // Paused or not as the user wants it now, not when the jump was asked for
                        // (OK or Pause may have come while the jump was on its way).
                        if (!state.paused) { av.play(); hide($('spinner')); }
                        else { hide($('spinner')); }
                        sw.playing = Date.now();
                        startWatchdog(token);
                        DualCoord.onMainPlaying(token);
                        renderList();
                        if (state.barVisible) { renderPlayerBar(); }
                        // Track info is only reliable once playback has settled.
                        setTimeout(function () { if (token === state.playToken) { applySubtitles(true); noteTracks(); } }, 1500);
                    } catch (e4) { retry(e4.name || e4.message); }
                }
                go();
            }, function (err) {
                if (token === state.playToken) { retry(err && (err.name || err.message)); }
            });
        } catch (e) {
            retry(e.name || e.message);
        }
    }

    // How long the last channel change took, counted from the key press (seconds, cumulative):
    // CH-key wait, first data from the tuner, first picture sent to the player (rewind service only),
    // player ready, picture moving.
    // The player won't start until its buffer holds 4 s of programme (Samsung's minimum; asking
    // for less has no effect on these TVs), and live TV only arrives in real time.
    // Slow-motion start: the player's clock (seconds) -> seconds of programme. Inverse of the
    // service's ease-in curve m = 7c - 3c^2 over the first second (4 s), then 3 s ahead.
    function rampContent(m) {
        if (m >= 4) { return m - 3; }
        if (m <= 0) { return 0; }
        return (-7 + Math.sqrt(49 - 12 * m)) / -6;
    }

    // Channels whose sound isn't MPEG audio (most HD) don't get the slow-motion start (no silence).

    // While a slow-motion start spins up (4 s on the player's clock): the channel's logo fades in
    // over the picture with a line that fills until the sound comes in, then fades away.
    // The picture is spinning up (slow-motion start, 4 s on the player's clock): the channel card
    // (already up as the loader, or shown now) fills its line until the sound comes in, then goes.
    function showRampCard(token) {
        var el = $('rampcard'), c = state.current;
        if (!c || splitActive() || state.mode === 'guide') { endLoaderCard(); return; }
        if (el.classList.contains('hidden')) {
            setLogoSlot($('rampcard-logo'), c);
            $('rampcard-name').textContent = c.GuideName || '';
            show(el);
        }
        state.loadCard = false;
        clearTimeout(state.loadCardTimer);
        el.classList.remove('out');
        el.classList.remove('loading');
        var fill = $('rampcard-fill');
        fill.style.transition = 'none';
        fill.style.width = '0';
        clearInterval(state.rampTimer);
        var t0 = Date.now();
        state.rampTimer = setInterval(function () {
            var ms = curTime(), done = token !== state.playToken || ms >= 3800 || Date.now() - t0 > 6000;
            fill.style.transition = 'width .3s linear';
            fill.style.width = Math.min(100, ms / 40) + '%';
            if (done) { endLoaderCard(); }
        }, 200);
    }

    function setBuffers(player, sw) {
        var err = '';
        try { player.setBufferingParam('PLAYER_BUFFER_FOR_PLAY', 'PLAYER_BUFFER_SIZE_IN_SECOND', 4); } catch (e) { err += 'play: ' + (e.name || e.message) + '; '; }
        try { player.setBufferingParam('PLAYER_BUFFER_FOR_RESUME', 'PLAYER_BUFFER_SIZE_IN_SECOND', 4); } catch (e2) { err += 'resume: ' + (e2.name || e2.message) + '; '; }
        try { player.setTimeoutForBuffering(3); } catch (e3) { err += 'timeout: ' + (e3.name || e3.message); }
        if (sw) { sw.bufErr = err; }
    }

    function startTimingText(sw, at) {
        var tm = sw.tm, end = sw.moving || sw.playing;
        function s(t) { return t ? '+' + ((t - tm.tap) / 1000).toFixed(1) : '–'; }
        var parts = [];
        if (tm.start - tm.tap > 50) { parts.push('key wait ' + s(tm.start)); }
        if (at && at.start >= tm.start - 1000) { parts.push('tuner ' + s(at.firstData)); parts.push('picture ' + s(at.firstPicture)); }
        parts.push('player ready ' + s(sw.prepared));
        parts.push('moving ' + s(end));
        return ((end - tm.tap) / 1000).toFixed(1) + ' s  (' + parts.join(', ') + (sw.mode === 'direct' ? ', direct' : sw.ramp ? ', quick start' : '') + ')';
    }

    // Kept for Settings → Tuner & advanced → Stream info.
    function reportStartTiming(sw) {
        sw.report = startTimingText(sw, null);
        if (sw.mode !== 'relay') { return; }
        getJSON(TS_BASE + '/status', 1500, function (e, st) {
            sw.report = startTimingText(sw, !e && st && st.session ? st.session.at : null);
        });
    }

    // Poll the service: keeps it alive, picks up tuner errors, and catches up with live.
    // A USB stick plugged in or taken out while watching: say so (pause and rewind use it first).
    function noteUsb(u) {
        if (!u) { return; }
        var now = u.usable ? 'usable' : u.found ? 'readonly' : 'none', was = state.usbSeen;
        state.usbSeen = now;
        state.usbInfo = u;
        if (was === undefined || was === now) { return; }        // the first look sets the baseline
        if (now === 'usable') {
            toast(settings.saveTo === 'usb' ? 'USB stick found: pause and rewind will use it (' + (u.freeMB / 1024).toFixed(1) + ' GB free)' :
                'USB stick found. To keep pauses on it: Settings → Rewind & replay → Save to → USB stick');
        }
        else if (now === 'readonly') { toast('USB stick found, but it can\'t be written to: pause and rewind won\'t use it', true); }
        else if (settings.saveTo === 'usb') { toast('USB stick removed: only the last 30 s are kept until one is plugged in'); }
    }

    function sseLive() { return !!(state.ts.sseOpen && Date.now() - (state.ts.sseAt || 0) < 6000); }

    function clearSubTimers(list) {
        if (!list) { return; }
        for (var i = 0; i < list.length; i++) { clearTimeout(list[i]); }
        list.length = 0;
    }

    function closeTsEvents() {
        if (state.ts.sse) {
            try { state.ts.sse.close(); } catch (e) { }
            state.ts.sse = null;
        }
        state.ts.sseOpen = false;
        clearSubTimers(state.subTimers);
    }

    function scheduleSseSub(r) {
        if (!r || !r.s) { return; }
        // Main session live subtitle push
        if (r.s === state.ts.session && dvbSubsActive() && state.ts.atLive && !state.paused && state.mode !== 'guide') {
            var t = playPos();
            if (t === null || r.end < t) { return; }
            state.ts.sseSubSeen = r.s;
            state.subsAvailable = true;
            noteSubs(state.current);
            state.subNextAt = 0;
            var delay = Math.max(0, Math.min(12000, Math.round((r.t - t) * 1000)));
            var tok = state.playToken;
            if (!state.subTimers) { state.subTimers = []; }
            var showFn = function () {
                if (tok !== state.playToken || !dvbSubsActive() || !state.ts.atLive || state.paused || state.mode === 'guide') { return; }
                if (!r.id) { state.dvbSubId = null; hideDvbSub(); return; }
                if (r.id !== state.dvbSubId) {
                    state.dvbSubId = r.id;
                    swapSubImg('dvbsub', TS_BASE + '/subs/' + r.id + '.png?s=' + encodeURIComponent(state.ts.session || ''),
                        function () { return state.dvbSubId === r.id; }, function (pad) { state.dvbSubRect = padRect(r, pad); placeDvbSub(); });
                } else { placeDvbSub(); }
                if (r.end > r.t) {
                    var hideId = r.id;
                    var ht = setTimeout(function () { if (state.dvbSubId === hideId) { state.dvbSubId = null; hideDvbSub(); } }, Math.min(20000, Math.round((r.end - r.t) * 1000)));
                    state.subTimers.push(ht);
                }
            };
            if (delay <= 80) { showFn(); }
            else { state.subTimers.push(setTimeout(showFn, delay)); }
            return;
        }
        // Second picture (PiP / Split) live subtitle push
        var d = state.dual;
        if (d && r.s === d.sess && d.t0 !== null && subSubsWanted(d) && !d.paused && subBehind(d) < 2 && state.mode !== 'guide' && !state.lock) {
            var t2 = subPos(d);
            if (t2 === null || r.end < t2) { return; }
            d.sseSubSeen = r.s;
            noteSubs(d.ch);
            d.subNextAt = 0;
            var delay2 = Math.max(0, Math.min(12000, Math.round((r.t - t2) * 1000)));
            if (!d.subTimers) { d.subTimers = []; }
            var showFn2 = function () {
                var img = $('dvbsub2');
                if (state.dual !== d || !subSubsWanted(d) || d.paused || state.mode === 'guide' || state.lock) { return; }
                if (!r.id) { d.subId = null; hide(img); return; }
                if (r.id !== d.subId) {
                    d.subId = r.id;
                    swapSubImg('dvbsub2', TS_BASE + '/subs/' + r.id + '.png?s=' + encodeURIComponent(d.sess),
                        function () { return state.dual === d && d.subId === r.id; }, function (pad) { d.subRect = padRect(r, pad); placeDvbSub2(); });
                } else { placeDvbSub2(); }
                if (r.end > r.t) {
                    var hideId2 = r.id;
                    var ht2 = setTimeout(function () { if (state.dual === d && d.subId === hideId2) { d.subId = null; hide($('dvbsub2')); } }, Math.min(20000, Math.round((r.end - r.t) * 1000)));
                    d.subTimers.push(ht2);
                }
            };
            if (delay2 <= 80) { showFn2(); }
            else { d.subTimers.push(setTimeout(showFn2, delay2)); }
        }
    }

    function connectTsEvents() {
        if (state.ts.sse || typeof window.EventSource !== 'function' || document.hidden) { return; }
        try {
            var es = new window.EventSource(TS_BASE + '/events?tok=' + encodeURIComponent(TS_TOKEN));
            state.ts.sse = es;
            es.onopen = function () {
                if (state.ts.sse !== es) { return; }
                state.ts.sseOpen = true;
                state.ts.sseAt = Date.now();
            };
            es.onerror = function () {
                if (state.ts.sse !== es) { return; }
                state.ts.sseOpen = false;
            };
            es.addEventListener('status', function (ev) {
                if (state.ts.sse !== es) { return; }
                state.ts.sseOpen = true;
                state.ts.sseAt = Date.now();
                var st;
                try { st = JSON.parse(ev.data); } catch (e) { return; }
                if (state.ts.mode === 'relay') { applyTsStatus(state.playToken, st); }
                if (state.dual && state.dual.sess) { applyDualStatus(state.dual, st); }
            });
            es.addEventListener('sub', function (ev) {
                if (state.ts.sse !== es) { return; }
                state.ts.sseAt = Date.now();
                var r;
                try { r = JSON.parse(ev.data); } catch (e) { return; }
                scheduleSseSub(r);
            });
        } catch (e) { state.ts.sseOpen = false; }
    }

    function applyTsStatus(token, st) {
        if (token !== state.playToken || !st) { return; }
        state.ts.pollFails = 0;
        state.ts.status = st;
        state.ts.statusAt = Date.now();
        noteUsb(st.usbInfo);
        var sess = st.session;
        // No session because the app itself ended it (lock screen, gave up, stopped): not a failure.
        // One that's gone is forgotten before retrying, so later status updates don't count it again.
        if (!sess) {
            if (state.current && state.ts.session) { state.ts.session = null; retry('rewind session ended'); }
            return;
        }
        if (sess.relayRamp === false && state.ts.ramp) {   // the service didn't apply quick start here
            state.ts.ramp = false;
            if (state.ts.lastSwitch) { state.ts.lastSwitch.ramp = false; }
            if (!state.loadCard) { endLoaderCard(); }
        }
        if (sess.status === 'error' && !state.paused) {
            giveUp();
            toast(/805|in use/i.test(sess.error || '') ? 'All tuners are in use by other devices.' : 'Could not play ' + state.current.GuideName + ' (' + sess.error + ')', true);
            return;
        }
        // Smart mode: once playback has been close to live for 30 s, stop recording to storage
        // (the last 30 s stay in memory, so nothing on screen changes).
        if (state.ts.mode === 'relay' && !state.paused && state.ts.hold && svcMode() === 'smart') {
            var b = timeline();
            if (b.behind < TS_CATCHUP_S) {
                if (!state.ts.nearLiveSince) { state.ts.nearLiveSince = Date.now(); }
                else if (Date.now() - state.ts.nearLiveSince > 30000) { state.ts.nearLiveSince = 0; tsHold(false); }
            } else { state.ts.nearLiveSince = 0; }
        }
        if (state.current && sess.ch === state.current.GuideNumber) { noteStream(state.current, sess); }
        if (state.barVisible) { renderPlayerBar(); }
    }

    function startTsPoll(token) {
        clearInterval(state.ts.pollTimer);
        state.ts.nearLiveSince = 0;
        connectTsEvents();
        state.ts.pollTimer = setInterval(function () {
            if (token !== state.playToken) { clearInterval(state.ts.pollTimer); return; }
            if (sseLive()) { return; }   // SSE is delivering live status every 2 s
            getJSON(TS_BASE + '/status', 2500, function (e, st) {
                if (token !== state.playToken) { return; }
                if (e) {
                    // One slow answer (a busy USB stick) isn't a dead service: only three in a row are.
                    state.ts.pollFails = (state.ts.pollFails || 0) + 1;
                    if (state.ts.pollFails < 3) { return; }
                    state.ts.pollFails = 0;
                    // Paused: play picks it up again, so don't throw the pause away. Keep asking:
                    // the service ends a session it hears nothing from (an idle player doesn't count).
                    if (state.paused) { state.pauseDropped = true; return; }
                    state.ts.ready = false;
                    closeTsEvents();
                    clearInterval(state.ts.pollTimer);
                    retry('rewind service stopped');
                    return;
                }
                applyTsStatus(token, st);
            });
        }, 3000);
    }

    function currentAspect() {
        for (var i = 0; i < ASPECTS.length; i++) { if (ASPECTS[i].id === settings.aspect) { return ASPECTS[i]; } }
        return ASPECTS[0];
    }

    // Safe to call before prepare or while playing (valid in IDLE/READY/PLAYING/PAUSED).
    function clockS(ms) { return new Date(ms).toTimeString().slice(0, 8); }
    function notePic(text) { state.picLog = (state.picLog || []).concat({ at: Date.now(), text: text }).slice(-12); }

    function applyAspect() {
        if (!av) { return; }
        var a = currentAspect();
        var pv = previewBox();
        var split = state.dual && state.dual.mode === 'split' && !pv;
        var r = split ? mainRect() : a.rect;
        if (previewShowsSub()) { r = [0, 0, 160, 90]; }   // the second picture has the sound: it takes the preview
        else if (pv) {
            // Same shape, scaled into the guide's or settings' preview window.
            var k3 = pv.w / 1920;
            r = [pv.x + Math.round(r[0] * k3), pv.y + Math.round(r[1] * k3), Math.round(r[2] * k3), Math.round(r[3] * k3)];
        }
        // Samsung: when the video area changes, the <object> element must be moved/resized too,
        // otherwise newer TVs keep the video full screen (the guide preview then shows a crop).
        var el = $('av-player'), k = (document.documentElement.clientWidth || 1920) / 1920;
        if (el) {
            el.style.left = Math.round(r[0] * k) + 'px'; el.style.top = Math.round(r[1] * k) + 'px';
            el.style.width = Math.round(r[2] * k) + 'px'; el.style.height = Math.round(r[3] * k) + 'px';
        }
        // Only when it changes: on the TV, setting the display method shows the picture full screen
        // for a moment before the rectangle applies (a flash when swapping sides).
        var method = split ? 'PLAYER_DISPLAY_MODE_FULL_SCREEN' : a.mode;
        var size = r[2] + 'x' + r[3];
        if (size !== state.picSize) { state.picSize = size; notePic('app sized picture ' + size); }
        try { av.setDisplayRect(r[0], r[1], r[2], r[3]); } catch (e) { }
        if (state.ts.dispMethod !== method) {
            try { av.setDisplayMethod(method); state.ts.dispMethod = method; }
            catch (e2) { try { av.setDisplayMethod('PLAYER_DISPLAY_MODE_FULL_SCREEN'); state.ts.dispMethod = 'PLAYER_DISPLAY_MODE_FULL_SCREEN'; } catch (e3) { } }
            try { av.setDisplayRect(r[0], r[1], r[2], r[3]); } catch (e4) { }
        }
        var sp = $('spinner');
        if (sp && !sp.classList.contains('hidden')) { placeSpin(sp, spinnerRect(), state.current); }
        placeSub();
    }

    function setAspect(id) {
        settings.aspect = id;
        saveSettings();
        applyAspect();
        placeDvbSub();
        toast('Picture: ' + currentAspect().label);
        if (!$('banner').classList.contains('hidden')) { updateBanner(); }
    }

    function clearPause() {
        state.paused = false;
        state.ts.pausePos = null;
        state.pauseDropped = false;
        state.behindLive = 0;
        clearInterval(state.pauseTimer);
        var el = $('paused');
        if (el) { hide(el); }
    }

    // Pause. Through the rewind service the recording starts at once ("hold"), so a resume
    // continues from the exact moment. Direct from the tuner, a pause only lasts as long
    // as the TV's player can buffer; if the connection drops we resume at live instead.
    // ------------------------------------------------------------------
    // Pause, resume, rewind, forward. Everything plays through the service's stream: a paused
    // player simply stops reading, so play carries on instantly from the same frame. Moving to
    // another point reopens the stream there, which is about as quick as a channel change.
    // ------------------------------------------------------------------
    function pauseTV() {
        if (!av || !state.current || state.paused) { return; }
        var pos = playPos();
        try { av.pause(); } catch (e) { toast('This TV could not pause the stream', true); return; }
        state.paused = true;
        state.pausedAt = nowSec();
        hide($('banner'));
        updatePausedBadge();
        if (!state.barVisible) { show($('paused')); }
        clearInterval(state.pauseTimer);
        state.pauseTimer = setInterval(updatePausedBadge, 1000);
        if (state.ts.mode === 'relay') {
            // Pin the pause point (the stream can run slightly ahead of the last finished segment).
            var live = liveNowT();
            state.ts.pausePos = pos !== null && live !== null ? Math.min(pos, live) : pos;
            state.ts.atLive = false;
            tsHold(true, function (r) {
                // Nowhere to record: say so once, so a long pause going back to live isn't a surprise.
                if (r && r.ok && !r.persist && !state.noStoreTold) {
                    state.noStoreTold = true;
                    toast('Only the last 30 s are kept while paused' + (r.note ? ' (' + r.note + ')' : '') +
                        (settings.saveTo === 'none' ? '' : settings.saveTo === 'usb' ? ': plug in a USB stick' : '') + '. See Settings → Rewind & replay → Save to');
                }
            });
        }
        if (state.barVisible) { renderPlayerBar(); }
    }

    function resumeTV() {
        if (!state.paused) { return; }
        var gap = nowSec() - state.pausedAt;
        clearInterval(state.pauseTimer);
        hide($('paused'));
        state.paused = false;
        if (state.ts.mode === 'relay') {
            if (state.pauseDropped) { state.pauseDropped = false; return openAt(state.ts.pausePos, false); }
            try { av.play(); } catch (e0) { return openAt(state.ts.pausePos, false); }
            lockEdge();                                 // playing on: time the next programme change again
            if (state.barVisible) { renderPlayerBar(); }
            return;
        }
        if (state.pauseDropped || !av) {
            state.pauseDropped = false;
            state.behindLive = 0;
            state.retries = 0;
            startPlayback(state.current);
            toast('Back to live: that pause was longer than the TV could hold');
            return;
        }
        try {
            av.play();
            state.behindLive += gap;
            if (state.behindLive >= 5 && !state.barVisible) { toast('Playing ' + fmtDur(state.behindLive) + ' behind live. Press OK, then Right to catch up'); }
            if (state.barVisible) { renderPlayerBar(); }
        } catch (e) {
            state.retries = 0;
            startPlayback(state.current);
            toast('Back to live');
        }
    }

    function togglePause() { if (state.paused) { resumeTV(); } else { pauseTV(); } }

    // Play from moment t of the session timeline (snaps to the 2-second segment holding it).
    // near: open there even if it's within a few seconds of live (instead of going live);
    // asLive (defaults to near): count the result as live.
    function openAt(t, keepPaused, slow, near, asLive) {
        if (asLive === undefined) { asLive = !!near; }
        if (!state.current) { return; }
        if (state.ts.mode !== 'relay' || !state.ts.session) { return backToLive(); }
        var live = liveNowT();
        if (t === null || t === undefined || (!near && live !== null && t >= live - TS_CATCHUP_S)) { return goLive(); }
        if (lockRefuses(t)) { renderPlayerBar(); return; }
        var token = ++state.playToken;
        showSpinner();
        if (!asLive) { tsHold(true); }                  // reopened at live (sound swap, keep): nothing to save
        var at = t, again = false;
        function seek() { getJSON(TS_BASE + '/s/seek?t=' + at.toFixed(2), 3000, opened); }
        function opened(e, r) {
            if (token !== state.playToken) { return; }
            if (e || !r || !r.ok || r.seq === null || r.seq === undefined) { return goLive(true); }
            // The stream starts at the segment holding t, up to 2 s earlier: if that is still in a
            // locked programme (t just after it ended), start from the next segment instead.
            if (r.startT < t - 0.05 && lockedAtT(state.current, svcToClock(r.startT))) {
                if (!again) { again = true; at = t + 2.05; seek(); return; }
                if (lockRefuses(r.startT)) { return goLive(true); }
            }
            state.ts.relayT0 = r.startT;
            state.ts.atLive = false;
            if (keepPaused) { state.ts.pausePos = r.startT; }
            if (asLive) { state.ts.atLive = true; }        // a few seconds back, counted as live
            state.ts.slowK = slow || 1;
            openPlayer(token, TS_BASE + '/s/relay.ts?s=' + state.ts.session + '&seq=' + r.seq + (slow ? '&slow=' + slow : '') + '&t=' + Date.now(), 'relay', { paused: !!keepPaused });
            startTsPoll(token);
            lockEdge();
            if (state.barVisible) { renderPlayerBar(); }
        }
        seek();
    }

    function goLive(quiet) {
        if (!state.current) { return; }
        if (state.ts.mode !== 'relay' || !state.ts.session) { return backToLive(); }
        // A locked programme may have started while you were behind: the lock comes first.
        var lp = lockedProg(state.current);
        if (lp) { endReplay(); state.scrub = null; state.playToken++; stopPlayback(); tsStop(); showLock(state.current, lp); return; }
        clearPause();
        state.scrub = null;
        var token = ++state.playToken;
        showSpinner();
        tsHold(false);
        getJSON(TS_BASE + '/s/seek?live=1', 3000, function (e, r) {
            if (token !== state.playToken) { return; }
            var seq = !e && r && r.ok && r.seq !== null && r.seq !== undefined ? r.seq : null;
            state.ts.relayT0 = seq !== null ? r.startT : null;
            state.ts.atLive = true;
            state.ts.slowK = 1;
            openPlayer(token, TS_BASE + '/s/relay.ts?s=' + state.ts.session + (seq !== null ? '&seq=' + seq : '') + '&t=' + Date.now(), 'relay');
            startTsPoll(token);
            lockEdge();
            if (state.barVisible) { renderPlayerBar(); }
        });
        if (!quiet) { toast('Live'); }
    }

    function backToLive() {
        if (!state.current) { return; }
        clearPause();
        state.retries = 0;
        startPlayback(state.current);
        toast('Live');
    }

    // Seeking: presses move a marker on the bar; the jump happens once you stop pressing (or OK),
    // so several quick presses make one jump.
    var SCRUB_COMMIT_MS = 900;
    var SCRUB_PREVIEW_MS = 700;

    // Moving along the bar: once the marker rests, the picture jumps there and holds still
    // (paused); OK then plays on from it, Back goes back to where you were.
    function previewScrub() {
        var sc = state.scrub, live = liveNowT();
        if (!sc || !sc.manual || (live !== null && sc.t >= live - TS_CATCHUP_S)) { return; }   // live: OK just goes there
        if (lockedAtT(state.current, svcToClock(sc.t))) { return; }   // locked there: OK says so
        if (!state.paused) {
            state.paused = true;
            state.pausedAt = nowSec();
            clearInterval(state.pauseTimer);
            state.pauseTimer = setInterval(updatePausedBadge, 1000);
        }
        sc.previewT = sc.t;
        openAt(sc.t, true);
    }
    // manual: moving along the bar itself; it only jumps on OK (the buttons and ⏪/⏩ jump by themselves).
    function scrubBy(delta, manual) {
        if (!state.current) { return; }
        if (!state.barVisible) { showPlayerBar(); }
        if (state.ts.mode !== 'relay') {
            if (delta < 0) { toast(settings.rewind === 'off' ? 'Rewind is off (Settings → Rewind & replay → Mode)' : 'Rewind isn\'t available right now'); }
            else if (state.behindLive > 0 || state.paused) { backToLive(); showPlayerBar(); }
            else { toast('Already live'); }
            return;
        }
        var st = sessStatus(), live = liveNowT(), tl = timeline();
        if (!st || live === null || tl.posT === undefined) { toast('Nothing recorded yet'); return; }
        var sc = state.scrub;
        if (!sc) { sc = state.scrub = { t: tl.posT, n: 0, sess: state.ts.session, orig: { t: tl.posT, live: state.ts.atLive && !state.paused, paused: !!state.paused } }; }
        sc.n++;
        sc.t = Math.max(tl.oldestT + 0.5, Math.min(live, sc.t + delta));
        clearTimeout(sc.timer);
        sc.manual = !!manual;
        if (!manual) { sc.timer = setTimeout(commitScrub, SCRUB_COMMIT_MS); }
        else { sc.timer = setTimeout(previewScrub, SCRUB_PREVIEW_MS); }   // stopped moving: show that moment
        renderPlayerBar();
        scheduleBarHide();
    }

    // Small steps; holding Left/Right (presses under 0.3 s apart) speeds up gently.
    function trackStep(dir) {
        var now = Date.now(), h = state.trackHold;
        if (!h || h.dir !== dir || now - h.at > 300) { h = state.trackHold = { dir: dir, n: 0 }; }
        h.n++;
        h.at = now;
        return h.n <= 6 ? 5 : h.n <= 16 ? 10 : 30;
    }

    function commitScrub() {
        var sc = state.scrub;
        if (!sc) { return; }
        clearTimeout(sc.timer);
        state.scrub = null;
        if (sc.sess !== state.ts.session) { return; }    // the channel changed meanwhile: its times don't apply
        var live = liveNowT();
        if (live !== null && sc.t >= live - TS_CATCHUP_S) {
            if (state.ts.atLive && !state.paused) { renderPlayerBar(); }
            else { goLive(); }
        } else {
            // OK on a point picked on the bar: play from there (even if paused); already showing
            // it (the preview), just play. The ⏪/⏩ jumps keep a paused picture paused.
            if (sc.manual && sc.previewT === sc.t && state.paused) { resumeTV(); }
            else if (!lockRefuses(sc.t)) {
                if (sc.manual && state.paused) { clearPause(); }
                openAt(sc.t, sc.manual ? false : state.paused);
            }
        }
        if (state.barVisible) { renderPlayerBar(); }
        scheduleBarHide();
    }

    // restore: after a preview, go back to where you were (live, paused there, or playing there).
    function cancelScrub(restore) {
        var sc = state.scrub;
        if (!sc) { return; }
        clearTimeout(sc.timer);
        state.scrub = null;
        if (!restore || sc.previewT === undefined) { return; }
        var o = sc.orig;
        if (o.live) { goLive(); }
        else if (o.paused) { openAt(o.t, true); }
        else { clearPause(); openAt(o.t, false); }
    }

    function setRewind(mode) {
        if (settings.rewind === mode) { return; }
        settings.rewind = mode;
        saveSettings();
        state.ts.notedDirect = false;
        state.ts.failedAt = 0;
        toast({
            smart: 'Rewind: Smart. You can always go back 30 s (held briefly, never saved); longer pauses are kept where Save to says.',
            always: 'Rewind: Always. Records continuously to the USB stick, up to 2 hours. Without a stick it works like Smart.',
            off: 'Rewind: Off. Nothing is saved; SD channels play straight from the tuner.'
        }[settings.rewind]);
        if (state.current) { state.retries = 0; startPlayback(state.current); }
        if (state.dual && state.dual.svcHold) { subHold(state.dual, true); }   // Off: the second picture stops saving too
    }

    function fmtDur(sec) {
        sec = Math.max(0, Math.round(sec));
        if (sec >= 3600) { return Math.floor(sec / 3600) + 'h ' + pad2(Math.floor(sec % 3600 / 60)) + 'm'; }
        var m = Math.floor(sec / 60), s2 = sec % 60;
        return m ? m + 'm ' + pad2(s2) + 's' : s2 + 's';
    }

    function updatePausedBadge() {
        $('paused-time').textContent = fmtDur(nowSec() - state.pausedAt);
    }

    // ---- One timeline for the bar and subtitles, on the rewind service's clock (seconds).
    function sessStatus() { return state.ts.status && state.ts.status.session; }

    // Live edge now: last reported, moved on by the time since that report, never backwards.
    function liveNowT() {
        var st = sessStatus();
        if (!st || st.liveT === null || st.liveT === undefined) { return null; }
        var edge = st.edgeT !== undefined ? st.edgeT : st.liveT;
        var t = edge + Math.min(6, Math.max(0, (Date.now() - (state.ts.statusAt || Date.now())) / 1000));
        if (state.ts.liveSess === st.id && state.ts.liveMax > t && state.ts.liveMax - t < 3) { t = state.ts.liveMax; }
        state.ts.liveSess = st.id; state.ts.liveMax = t;
        return t;
    }

    // The moment on screen, on the service timeline (null if unknown).
    function playPos() {
        if (state.ts.mode !== 'relay') { return null; }
        var t0 = state.ts.relayT0;
        if (t0 === null || t0 === undefined) {
            var st = sessStatus();
            t0 = st && st.relayStartT !== null && st.relayStartT !== undefined ? st.relayStartT : null;
        }
        if (t0 === null) { return null; }
        if (state.paused && state.ts.pausePos !== null && state.ts.pausePos !== undefined) { return state.ts.pausePos; }
        var ct = curTime() / 1000;
        if (state.ts.ramp) { ct = rampContent(ct); }   // slow-motion start: 1 s spun up over 4, then 3 s ahead
        return t0 + ct / (state.ts.slowK || 1);   // slow motion: the player's clock runs k times the content
    }


    // Where we are against the clock (wall-clock seconds), plus the same on the service timeline.
    function timeline() {
        var now = Date.now() / 1000;
        if (state.ts.mode === 'relay') {
            var st = sessStatus(), live = liveNowT(), pos = playPos();
            if (st && live !== null && pos !== null) {
                var atLive = state.ts.atLive && !state.paused;
                var S = state.ts;
                // "Live" on this TV is a few seconds behind the newest part of the recording (the
                // player keeps a 4 s cushion). Measured while watching live, that gap isn't counted
                // as behind: a pause starts at 0 s, not -4 s.
                if (S.lagSess !== st.id) { S.lag = undefined; S.lagSess = st.id; }   // measured afresh for each session
                if (atLive && pos !== null) {
                    var lagNow = live - pos;
                    if (lagNow > 0 && lagNow < 15) { S.lag = S.lag === undefined ? lagNow : S.lag + (lagNow - S.lag) * 0.1; }
                }
                var lag = S.lag || 0;
                if (atLive) { pos = live; }
                pos = Math.min(pos, live);
                var oldest = Math.min(st.windowStartT, pos);
                var behind = Math.max(0, live - pos - lag);
                // The service's timeline sits a little behind the clock, and that gap is only known
                // from its status every few seconds, so it wobbles. Smoothed over ~10 s, the dot
                // stays still while paused instead of creeping and snapping back.
                var off = now - live, dt = S.offAt ? Math.max(0, now - S.offAt) : 0;
                if (S.offSess !== st.id || S.offS === undefined || Math.abs(off - S.offS) > 5) { S.offS = off; S.offSess = st.id; }
                else { S.offS += (off - S.offS) * Math.min(1, dt / 10); }
                S.offAt = now;
                return { now: now, head: atLive ? now : Math.min(now, pos + S.offS + lag), bufStart: oldest + S.offS, behind: behind,
                    canRewind: pos - oldest > 1.5, canForward: behind > 0, budget: st.budgetSec, kept: live - oldest,
                    liveT: live, oldestT: oldest, posT: pos };
            }
            return { now: now, head: now, bufStart: null, behind: 0, canRewind: false, canForward: false };
        }
        var b = state.behindLive + (state.paused ? now - state.pausedAt : 0);
        return { now: now, head: now - b, bufStart: null, behind: b, canRewind: false, canForward: b > 0 };
    }

    // True (and says so) if the parental lock keeps the main picture from moment t of its recording.
    // Checked before anything changes, so a refused jump leaves the picture as it was.
    function lockRefuses(t) {
        var lp = state.current && lockedAtT(state.current, svcToClock(t));
        if (lp) { toast('Can\'t rewind into ' + lp.Title + ': it needs the PIN.', true); }
        return !!lp;
    }

    // A moment on the main picture's recording timeline as clock time (what the guide uses).
    function svcToClock(t) {
        var off = mainOff(), live;
        if (off === undefined) { live = liveNowT(); off = live === null ? 0 : Date.now() / 1000 - live; }
        return t + off + mainLag();
    }

    // The smoothed clock offset and live cushion, only if measured on this session (each session's
    // timeline starts at 0, so another's would point at the wrong programme).
    function mainOff() { return state.ts.offSess === state.ts.session ? state.ts.offS : undefined; }
    function mainLag() { return state.ts.lagSess === state.ts.session ? state.ts.lag || 0 : 0; }

    // The same for the second picture.
    function subToClock(d, t) {
        if (d.offS !== undefined) { return t + d.offS; }
        var edge = d.edgeT === null || d.edgeT === undefined ? null : d.edgeT + (Date.now() - d.edgeAt) / 1000;
        return edge === null ? t : t + Date.now() / 1000 - edge;
    }

    // The programme at a given time, or a 30-minute slot without guide data.
    function progAt(gn, t) {
        var progs = state.guide[gn];
        if (!progs || !progs.length) { return null; }
        var i = progSearch(progs, t);
        return i >= 0 && progs[i].EndTime > t ? progs[i] : null;
    }

    function barScale(t, ch) {
        ch = ch || state.current;
        var p = ch ? progAt(ch.GuideNumber, t) : null;
        if (p && p.EndTime - p.StartTime >= 300 && p.EndTime - p.StartTime <= 6 * 3600) { return { a: p.StartTime, b: p.EndTime, prog: p }; }
        var a = Math.floor(t / 1800) * 1800;
        return { a: a, b: a + 1800, prog: null };
    }

    // ---- Player bar, as streaming apps lay it out: play/pause has the focus when it opens, the
    // play controls either side of it; Up selects the bar itself (Left/Right move along it), and
    // Up again the icons at the top right.
    var BAR_TOP = ['subs', 'pip', 'split', 'more', 'set'];
    var BAR_MID = ['replay', 'rw', 'pp', 'ff', 'live'];
    var BAR_KEYS = BAR_TOP.concat(BAR_MID);
    // Picture in picture only where the TV can show two pictures (Multi View, 2023 and newer).
    function barRow(f) {
        var row = BAR_TOP.indexOf(f) >= 0 ? BAR_TOP : BAR_MID;
        return dualSupported() ? row : row.filter(function (k) { return k !== 'pip' && k !== 'split'; });
    }
    var BAR_HIDE_MS = 2500;

    function showPlayerBar(initialFocus) {
        if (!state.current) { return; }
        hide($('banner'));
        hide($('paused'));
        if (!state.barVisible) { state.barFocus = initialFocus || (!state.paused && state.ts.mode === 'relay' ? 'track' : 'pp'); }
        state.barVisible = true;
        show($('pbar'));
        placeDvbSub();
        renderPlayerBar();
        clearInterval(state.barTimer);
        state.barTimer = setInterval(renderPlayerBar, 500);
        scheduleBarHide();
    }

    function hidePlayerBar() {
        cancelScrub();
        state.barVisible = false;
        state.barCache = null;
        setTimeout(placeDvbSub, 0);
        clearInterval(state.barTimer);
        clearTimeout(state.barHideTimer);
        hide($('pbar'));
        if (state.paused) { updatePausedBadge(); show($('paused')); }
    }

    // The bar tucks itself away a couple of seconds after the last button press.
    function scheduleBarHide() {
        clearTimeout(state.barHideTimer);
        state.barHideTimer = setTimeout(function () {
            if (state.scrub) { return scheduleBarHide(); }
            if (state.paused) { return; }              // paused: the bar stays until Back (or play)
            hidePlayerBar();
        }, BAR_HIDE_MS);
    }

    function barKey(k) {
        var f = state.barFocus || 'track', top = BAR_TOP.indexOf(f) >= 0;
        if (k === KEY.UP) {
            if (f === 'track') { cancelScrub(true); state.barFocus = 'subs'; }   // always from the first icon
            else if (!top) { state.barFocus = 'track'; }
        }
        else if (k === KEY.DOWN) {
            if (top) { state.barFocus = 'track'; }
            else if (f === 'track') { cancelScrub(true); state.barFocus = 'pp'; }
        }
        else if (k === KEY.LEFT || k === KEY.RIGHT) {
            var dir = k === KEY.LEFT ? -1 : 1;
            if (f === 'track') { scrubBy(dir * trackStep(dir), true); return; }
            var bk = barRow(f), i = bk.indexOf(f);
            state.barFocus = bk[Math.max(0, Math.min(bk.length - 1, i + dir))];
            if (top) { state.barTopLast = state.barFocus; }
        }
        else if (k === KEY.ENTER) { barAction(f); return; }
        renderPlayerBar();
        scheduleBarHide();
    }

    function barAction(f) {
        if (f === 'track') { if (state.scrub) { commitScrub(); } else { togglePause(); renderPlayerBar(); scheduleBarHide(); } return; }
        if (f === 'replay') { instantReplay(); return; }
        if (f === 'rw') { scrubBy(-REWIND_STEP_S); return; }
        if (f === 'ff') { scrubBy(FORWARD_STEP_S); return; }
        if (f === 'pp') { cancelScrub(); togglePause(); renderPlayerBar(); scheduleBarHide(); return; }
        if (f === 'live') {
            cancelScrub();
            if (state.ts.mode === 'relay') { if (!state.ts.atLive || state.paused) { goLive(); } else { toast('Already live'); } }
            else if (state.behindLive > 0 || state.paused) { backToLive(); }
            else { toast('Already live'); }
            scheduleBarHide();
            return;
        }
        if (f === 'subs') { toggleSubs(); renderPlayerBar(); scheduleBarHide(); return; }
        if (f === 'pip') {
            if (state.dual) { hidePlayerBar(); stopDual(); return; }   // on: closes it
            openPicker('pip');                                       // choose the small picture's channel
            return;
        }
        if (f === 'split') { if (pausedForDual()) { return; } hidePlayerBar(); enterSideBySide(); return; }
        if (f === 'more') { openActions(); return; }
        if (f === 'set') { openSettings(); }
    }

    // A still bar: the programme from start to end. Grey = kept (you can move within it),
    // yellow = kept and behind the play head, red tick = live, hollow ring = where a seek will land.
    function renderPlayerBar() {
        var c = state.current;
        if (!c) { hidePlayerBar(); return; }
        var tl = timeline(), sc = barScale(tl.head), len = sc.b - sc.a;
        var bc = state.barCache || (state.barCache = {});
        function frac(t) { return Math.max(0, Math.min(1, (t - sc.a) / len)); }
        var h = frac(tl.head), lv = frac(tl.now);
        setLogoSlot($('pbar-logo'), c);
        var chKey = c.GuideNumber + '|' + (c.GuideName || '') + '|' + (sc.prog ? '1' : '0');
        if (bc.ch !== chKey) {
            bc.ch = chKey;
            var pch = $('pbar-ch');
            pch.innerHTML = '';
            pch.appendChild(node('span', 'pbar-num', c.GuideNumber));
            pch.appendChild(node('span', null, c.GuideName || ''));
            if (sc.prog && sc.prog.Title) { pch.appendChild(node('span', 'pbar-sep', '·')); }
        }
        var titleKey = sc.prog ? (sc.prog.Title || '') + '|' + (sc.prog.Rating || '') : '';
        if (bc.title !== titleKey) {
            bc.title = titleKey;
            var pt = $('pbar-title');
            pt.textContent = sc.prog ? (sc.prog.Title || '') : '';
            if (sc.prog && sc.prog.Rating) { pt.insertBefore(ratingBadge(sc.prog.Rating, true), pt.firstChild); }
        }
        var isLive = !state.paused && tl.behind <= 0;
        var behindTxt = !isLive && tl.behind >= 2 ? fmtDur(tl.behind) : '';
        var stateKey = (state.paused ? 'P' : isLive ? 'L' : 'B') + '|' + behindTxt;
        if (bc.st !== stateKey) {
            bc.st = stateKey;
            // How far behind live goes with the state, as video players show it by their LIVE badge.
            var pst = $('pbar-state');
            pst.textContent = state.paused ? 'Paused' : (isLive ? 'Live' : 'Behind live');
            if (behindTxt) { pst.appendChild(node('span', 'st-t', '\u2212' + behindTxt)); }
            pst.className = 'pbar-state' + (isLive ? ' live' : '');
        }
        if (bc.pp !== !!state.paused) {
            bc.pp = !!state.paused;
            $('pbar-pp').innerHTML = state.paused ? '&#9654;' : '&#10074;&#10074;';
        }
        var past = $('pbar-past'), buf = $('pbar-buf'), fill = $('pbar-fill');
        if (tl.bufStart !== null) {
            var bs = frac(tl.bufStart);
            past.style.width = (bs * 100) + '%'; show(past);
            buf.style.left = (bs * 100) + '%'; buf.style.width = (Math.max(0, lv - bs) * 100) + '%'; show(buf);
            fill.style.left = (bs * 100) + '%'; fill.style.width = (Math.max(0, h - bs) * 100) + '%'; show(fill);
        } else {
            past.style.width = (h * 100) + '%'; show(past);
            hide(buf); hide(fill);
        }
        $('pbar-head').style.left = (h * 100) + '%';
        var sm = $('pbar-scrub'), stx = $('pbar-scrubt');
        if (state.scrub && tl.liveT !== undefined) {
            var lg = mainLag(), mo = mainOff();
            var at = state.scrub.t + lg + (mo !== undefined ? mo : tl.now - tl.liveT), back = Math.max(0, tl.liveT - state.scrub.t - lg);   // as the dot
            var sp = frac(at);
            // Moved with transform (drawn by the TV's graphics chip), not 'left' (re-lays out the bar).
            var tw = $('pbar-track').clientWidth || 1640, px = Math.round(sp * tw), fresh = sm.classList.contains('hidden');
            stx.textContent = back < TS_CATCHUP_S ? 'Live' : hhmm(at) + '  ·  −' + fmtDur(back);
            if (state.scrub.manual) { stx.appendChild(node('b', 'ok', 'OK')); }      // nothing happens until OK
            if (fresh) { sm.style.transition = stx.style.transition = 'none'; }      // appears in place, no glide from the edge
            show(sm); show(stx);
            var half = Math.ceil((stx.offsetWidth || 160) / 2);
            var tx = Math.max(half, Math.min(tw - half, px));                         // keep tooltip inside the bar edges
            sm.style.transform = 'translateX(' + px + 'px)';
            stx.style.transform = 'translateX(' + tx + 'px) translateX(-50%)';
            if (fresh) { void sm.offsetWidth; sm.style.transition = stx.style.transition = ''; }
        } else { hide(sm); hide(stx); }
        // Start, up-next preview, and end of the programme (or of a half-hour without guide data).
        var minsLeft = Math.max(0, Math.ceil((sc.b - tl.head) / 60));
        var nnBar = nowNext(c.GuideNumber), nxt = nnBar && nnBar.next;
        var nxtKey = nxt ? (nxt.StartTime + '|' + (nxt.Title || '')) : '';
        var timesKey = (sc.prog ? '1' : '0') + '|' + sc.a + '|' + sc.b + '|' + minsLeft + '|' + (tl.now > sc.b ? '1' : '0') + '|' + nxtKey;
        if (bc.times !== timesKey) {
            bc.times = timesKey;
            var pl = $('pbar-left'), pm = $('pbar-mid'), pr = $('pbar-right');
            pl.innerHTML = ''; pm.innerHTML = ''; pr.innerHTML = '';
            if (sc.prog) {
                pl.appendChild(document.createTextNode('Started ')); pl.appendChild(node('b', null, hhmm(sc.a)));
                pr.appendChild(document.createTextNode(minsLeft + ' min left  ·  Ends ')); pr.appendChild(node('b', null, hhmm(sc.b)));
            } else {
                pl.textContent = hhmm(sc.a);
                pr.textContent = hhmm(sc.b);
            }
            if (nxt && nxt.Title) {
                pm.appendChild(document.createTextNode('Up next '));
                pm.appendChild(node('b', null, hhmm(nxt.StartTime)));
                pm.appendChild(document.createTextNode('  ·  ' + nxt.Title));
            }
            if (tl.now > sc.b) { pr.appendChild(document.createTextNode('  ·  Live is further on \u25B8')); }
        }
        $('pbar-k-rw').classList.toggle('off', !tl.canRewind);
        $('pbar-k-replay').classList.toggle('off', !tl.canRewind);
        $('pbar-k-ff').classList.toggle('off', !tl.canForward);
        $('pbar-k-live').classList.toggle('off', !tl.canForward && !state.paused);
        $('pbar-k-subs').classList.toggle('on', !!settings.subs);
        $('pbar-k-subs').lastChild.textContent = settings.subs ? 'Subtitles on' : 'Subtitles off';
        $('pbar-k-pip').classList.toggle('hidden', !dualSupported());
        $('pbar-k-pip').classList.toggle('on', !!state.dual);
        $('pbar-k-pip').lastChild.textContent = state.dual ? 'Close picture' : 'Picture in picture';
        $('pbar-k-split').classList.toggle('hidden', !dualSupported());
        var dualOff = !!state.paused && !state.dual;         // a second picture can't start while paused
        $('pbar-k-pip').classList.toggle('off', dualOff);
        $('pbar-k-split').classList.toggle('off', dualOff);
        $('pbar-k-split').lastChild.textContent = dualOff ? 'Side by side (press play first)' : 'Side by side';
        if (dualOff) { $('pbar-k-pip').lastChild.textContent = 'Picture in picture (press play first)'; }
        $('pbar-pp-l').textContent = state.paused ? 'Play' : 'Pause';
        var f = state.barFocus || 'track';
        $('pbar-track').classList.toggle('focus', f === 'track');
        for (var i = 0; i < BAR_KEYS.length; i++) { $('pbar-k-' + BAR_KEYS[i]).classList.toggle('focus', f === BAR_KEYS[i]); }
    }

    // OK while watching (short press): pause or play, and show the bar for a moment.
    // OK while watching: the player bar (pausing is its ⏯ button, or the remote's play/pause key).
    function onWatchEnter() {
        if (!state.current) { openPanel(); return; }
        showPlayerBar();
    }

    function stopPlayback() {
        if (state.barVisible) { hidePlayerBar(); }
        clearPause();
        stopSubPoll();
        hideSubText();
        clearInterval(state.watchdog);
        state.watchdog = null;
        if (!av) { return; }
        try { av.stop(); } catch (e) { }
        try { av.close(); } catch (e2) { }   // close() releases the HTTP connection, freeing the tuner
    }

    // Why the player was reopened on this channel (Stream info).
    function noteRestart(why) {
        state.restarts = (state.restarts || []).concat(why + ' +' + ((Date.now() - (state.ts.lastSwitch ? state.ts.lastSwitch.t0 : Date.now())) / 1000).toFixed(0) + ' s').slice(-6);
    }

    function retry(reason) {
        var ch = state.current;
        if (!ch) { return; }
        state.playToken++;                      // the failed player's other callbacks (error + completed) don't count twice
        clearInterval(state.ts.pollTimer);
        if (reason !== 'stalled') { noteRestart(String(reason)); }
        if (state.dual) { noteDual('main: ' + reason); }
        var lsw = state.ts.lastSwitch;
        stopPlayback();
        // Blame quick start only if it failed starting up (before, or soon after, the picture moved).
        if (lsw && lsw.ramp && !state.ts.noRamp && (!lsw.moving || Date.now() - lsw.moving < 10000)) {
            // The slow-motion start test made a stream this TV won't play: without it from now on.
            state.ts.noRamp = true;
            toast('Quick start didn\'t work on this channel (' + reason + '): switched off for now');
            state.retries = 0;
            startPlayback(ch);
            return;
        }
        var limit = state.wakeGrace ? MAX_RETRIES + 2 : MAX_RETRIES;
        if (state.retries < limit) {
            state.retries++;
            startLoader();
            var token = state.playToken;
            var delay = (state.wakeGrace ? 2000 : 1200) * state.retries;
            setTimeout(function () {
                var cur = state.current;
                if (token === state.playToken && cur && cur.GuideNumber === ch.GuideNumber) { startPlayback(cur); }
            }, delay);
            return;
        }
        if (state.wakeGrace) {
            state.wakeGrace = false;
            wakeRediscover(ch, reason);
            return;
        }
        giveUp();
        diagnoseFailure(ch, reason);
    }

    // After TV standby, Wi-Fi may take longer or DHCP may have given the tuner a new IP.
    // Check if the tuner moved before giving up.
    function wakeRediscover(ch, reason) {
        var dev = state.device, curToken = state.playToken;
        if (!dev) { giveUp(); diagnoseFailure(ch, reason); return; }
        getJSON(dev.baseURL + '/status.json', 3000, function (err) {
            if (curToken !== state.playToken) { return; }
            if (!err) { giveUp(); diagnoseFailure(ch, reason); return; }
            getJSON(CLOUD_DISCOVER, 6000, function (err2, list) {
                if (curToken !== state.playToken) { return; }
                var found = null;
                if (!err2 && list && list.length) {
                    var priv = [];
                    for (var i = 0; i < list.length; i++) {
                        if (list[i].DeviceID && isPrivateHost(list[i].BaseURL || list[i].LocalIP)) {
                            priv.push(list[i]);
                            if (dev.DeviceID && list[i].DeviceID === dev.DeviceID) { found = list[i]; break; }
                        }
                    }
                    if (!found && priv.length === 1) { found = priv[0]; }
                }
                var newBase = found ? normaliseBase(found.BaseURL || found.LocalIP) : '';
                if (newBase && newBase !== dev.baseURL) {
                    toast('Tuner moved to ' + newBase.replace(/^https?:\/\//, '') + ', reconnecting…');
                    connect(newBase, function (e) {
                        if (e) { giveUp(); diagnoseFailure(ch, reason); }
                    });
                    return;
                }
                giveUp();
                diagnoseFailure(ch, reason);
            });
        });
    }

    // AVPlay can't see HTTP status headers, so ask the tuner directly why it failed.
    function diagnoseFailure(ch, reason) {
        if (!state.device) { toast('Could not play ' + ch.GuideName + ' (' + reason + ')', true); return; }
        getJSON(state.device.baseURL + '/status.json', 3000, function (err, tuners) {
            if (!err && tuners && tuners.length) {
                var busy = 0;
                for (var i = 0; i < tuners.length; i++) { if (tuners[i].VctNumber || tuners[i].TargetIP) { busy++; } }
                if (busy >= tuners.length) {
                    toast('All ' + tuners.length + ' tuners are in use by other devices.', true);
                    return;
                }
            }
            if (settings.transcode) {
                toast('Could not play ' + ch.GuideName + '. Transcoding only works on EXTEND tuners — switch Stream to Original (Red button).', true);
            } else {
                toast('Could not play ' + ch.GuideName + ' (' + (reason || 'unknown error') + '). Weak signal or unsupported format.', true);
            }
        });
    }

    // Restart the stream if the play position stops advancing (e.g. Wi-Fi drop).
    function startWatchdog(token) {
        clearInterval(state.watchdog);
        state.lastTime = -1;
        state.stallTicks = 0;
        state.movingSince = 0;
        state.watchdog = setInterval(function () {
            if (token !== state.playToken || !av) { return; }
            var st, t;
            try { st = av.getState(); t = av.getCurrentTime(); } catch (e) { return; }
            if (st !== 'PLAYING') { return; }
            if (t === state.lastTime) {
                state.stallTicks++;
                if (state.stallTicks >= STALL_LIMIT) {
                    state.stallTicks = 0;
                    state.retries = 0;
                    // A picture that keeps freezing after reloads won't be fixed by more of them.
                    state.stalls = (state.stalls || 0) + 1;
                    noteRestart('stalled');
                    if (state.stalls > MAX_STALLS) {
                        giveUp();
                        toast(state.current.GuideName + ' keeps freezing on this TV: stopped after ' + MAX_STALLS + ' reloads. Try another channel or Rewind settings.', true);
                        return;
                    }
                    retry('stalled');
                }
            } else {
                state.stallTicks = 0;
                // Picture moving: after 10 s the stream is proven, so retries start again from 0;
                // after 10 min of clean play, earlier freezes are forgiven too.
                var now = Date.now();
                if (!state.movingSince) { state.movingSince = now; }
                if (now - state.movingSince > 10000) { state.retries = 0; state.wakeGrace = false; }
                if (now - state.movingSince > 600000) { state.stalls = 0; }
            }
            if (t === state.lastTime) { state.movingSince = 0; }
            state.lastTime = t;
        }, WATCHDOG_MS);
    }

    // Stop trying: let go of the stream, the rewind service's session and its status poll.
    function giveUp() {
        state.failed = true;                    // choosing this channel again tunes it afresh
        state.playToken++;
        stopPlayback();
        clearInterval(state.ts.pollTimer);
        tsStop();
        hide($('spinner'));
        endLoaderCard();
    }

    function autoPlay() {
        if (state.current || !state.lineup.length) { return; }
        var i = indexOfGN(state.lineup, settings.lastChannel);
        if (i >= 0) {
            tune(state.lineup[i]);
            i = indexOfGN(state.lineup, state.current.GuideNumber);
            state.previous = lineupCh(settings.recent[1]);      // PRE-CH works straight after launch
            state.focus = Math.max(0, indexOfGN(state.view, state.lineup[i].GuideNumber));
            renderList();
            closePanel();
            // Once per launch: open the TV guide over it, the channel playing in the preview.
            if (!state.guideCacheRead && state.cacheDev) { readGuideCache(); }   // after tune(): the stream is already on its way
            if (!state.bootGuide) { state.bootGuide = true; if (settings.startGuide && state.mode === 'list') { openGuide(); } }
        }
        // No remembered channel: leave the list open so the user picks one.
    }

    function cycleAudio() {
        if (!av || !state.current) { return; }
        try {
            var all = av.getTotalTrackInfo();
            var audio = [];
            for (var i = 0; i < all.length; i++) { if (all[i].type === 'AUDIO') { audio.push(all[i]); } }
            if (audio.length < 2) { toast('Only one audio track on this channel'); return; }
            var currentIdx = -1;
            var info = av.getCurrentStreamInfo();
            for (var j = 0; j < info.length; j++) { if (info[j].type === 'AUDIO') { currentIdx = info[j].index; } }
            var pos = 0;
            for (var k = 0; k < audio.length; k++) { if (audio[k].index === currentIdx) { pos = k; } }
            var nextTrack = audio[(pos + 1) % audio.length];
            av.setSelectTrack('AUDIO', nextTrack.index);
            var lang = '';
            try { lang = JSON.parse(nextTrack.extra_info).language || ''; } catch (e) { }
            toast('Audio track ' + ((pos + 1) % audio.length + 1) + ' of ' + audio.length + (lang ? ' (' + lang + ')' : ''));
        } catch (e2) {
            toast('Audio track switching not supported on this TV', true);
        }
    }

    function onVisibility() {
        if (document.hidden) {
            // Free the tuner when the user leaves the app.
            clearTimeout(state.zapTimer);
            state.zapTimer = null;
            stopDual(true, true);                       // the main player is going too: don't reopen it
            if (state.pair) { stopPhoneSetup(); }       // the phone page exists only while its code is on screen
            state.playToken++;
            stopPlayback();
            tsStop();
            closeTsEvents();
            syncRadio();                                // the wall light's GPU memory goes too
        } else if (state.current && state.mode !== 'setup' && !(state.scan && state.scan.running)) {
            state.retries = 0;
            state.wakeGrace = true;
            startPlayback(state.current);
        }
    }

    // ------------------------------------------------------------------
    // Banner + direct number entry
    // ------------------------------------------------------------------
    function showBanner() {
        if (splitActive()) { renderDualTags(); flashSel(); return; }
        closeMini();
        updateBanner();
        show($('banner'));
        clearTimeout(state.bannerTimer);
        state.bannerTimer = setTimeout(function () { hide($('banner')); }, BANNER_MS);
    }

    // ---- Compact Mini-Guide surf strip (Up/Down while watching full screen).
    function openMini(delta) {
        if (!state.view.length || !state.current) { return; }
        hide($('banner'));
        var cur = indexOfGN(state.view, state.current.GuideNumber);
        var idx = cur >= 0 ? cur : state.focus;
        state.miniIdx = (idx + delta + state.view.length) % state.view.length;
        layers.push('mini', onMiniKey);
        show($('mini'));
        renderMini();
        placeDvbSub();
    }

    function closeMini() {
        clearTimeout(state.miniTimer);
        state.miniTimer = null;
        if (!layers.has('mini')) { return; }
        hide($('mini'));
        layers.pop('mini');
        placeDvbSub();
    }

    function renderMini() {
        var c = state.view[state.miniIdx];
        if (!c) { closeMini(); return; }
        $('mini-num').textContent = c.GuideNumber;
        setLogoSlot($('mini-logo'), c);
        $('mini-ch').textContent = (c.GuideName || '') + (isPlayingCh(c) ? '  ·  Watching' : '');
        var nn = nowNext(c.GuideNumber), t = nowSec();
        if (nn && nn.now) {
            var left = Math.max(1, Math.round((nn.now.EndTime - t) / 60));
            $('mini-meta').textContent = hhmm(nn.now.StartTime) + '–' + hhmm(nn.now.EndTime) + '  ·  ' + left + ' min left';
            $('mini-now').textContent = nn.now.Title || '';
            $('mini-fill').style.width = progPct(nn.now, t) + '%';
            $('mini-fill').parentNode.classList.remove('hidden');
            $('mini-next').textContent = nn.next ? 'Up next ' + hhmm(nn.next.StartTime) + '  ·  ' + (nn.next.Title || '') : '';
        } else {
            $('mini-meta').textContent = isRadio(c) ? 'Radio' : '';
            $('mini-now').textContent = 'No programme information';
            $('mini-fill').parentNode.classList.add('hidden');
            $('mini-next').textContent = '';
        }
        clearTimeout(state.miniTimer);
        state.miniTimer = setTimeout(closeMini, 6000);
    }

    function onMiniKey(e) {
        var k = e.keyCode, n = state.view.length;
        if (!n) { closeMini(); return; }
        switch (k) {
            case KEY.UP: case KEY.CH_UP:
                state.miniIdx = (state.miniIdx + 1) % n; renderMini(); break;
            case KEY.DOWN: case KEY.CH_DOWN:
                state.miniIdx = (state.miniIdx - 1 + n) % n; renderMini(); break;
            case KEY.ENTER:
                var ch = state.view[state.miniIdx];
                closeMini();
                if (ch && !isPlayingCh(ch)) { tune(ch); state.focus = state.miniIdx; }
                break;
            case KEY.LEFT:
                var gIdx = state.miniIdx;
                closeMini();
                state.focus = gIdx;
                openGuide();
                state.epg.row = gIdx;
                state.epg.top = Math.max(0, Math.min(gIdx - 3, state.view.length - EPG.rows));
                renderGuide();
                break;
            case KEY.RIGHT:
                closeMini();
                showPlayerBar();
                break;
            case KEY.RETURN: case KEY.ESC: case KEY.BACKSPACE:
                closeMini(); break;
            case KEY.EXIT:
                exitApp(); break;
            default: return;
        }
        e.preventDefault();
    }

    // Radio: a now-playing screen instead of a black picture. It drifts a little every few
    // minutes so nothing stays burnt into the same pixels.
    function syncRadio() {
        var c = state.current, el = $('radio');
        var on = !!(c && isRadio(c) && state.mode !== 'guide' && !state.lock && !state.dual);
        $('epg-novideo').textContent = c && isRadio(c) ? 'Radio  ·  ' + (c.GuideName || '') : 'Nothing playing';
        if (!on) {
            if (!el.classList.contains('hidden')) { hide(el); clearInterval(state.radioTimer); }
            if (state.radioWall) { state.radioWall.stop(); state.radioWall = null; }
            return;
        }
        if (el.classList.contains('hidden')) {
            show(el);
            clearInterval(state.radioTimer);
            state.radioTimer = setInterval(renderRadio, 20000);
        }
        // Lamplight: a slow light on the wall.
        var lamp = document.hidden ? null : themeRgb('--lamp'), wallC = lamp && themeRgb('--wall');
        if (state.radioWall && !wallC) { state.radioWall.stop(); state.radioWall = null; }
        else if (!state.radioWall && wallC && window.SetteeGlow) { state.radioWall = window.SetteeGlow.wall(el, wallC, lamp); }
        renderRadio();
    }

    function renderRadio() {
        var c = state.current;
        if (!c) { return; }
        var t = nowSec(), d = new Date(t * 1000);
        $('radio-clock').textContent = hhmm(t);
        $('radio-day').textContent = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][d.getDay()] + ' ' + d.getDate() + ' ' +
            ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][d.getMonth()];
        setLogoSlot($('radio-logo'), c);
        $('radio-name').textContent = c.GuideName || '';
        var nn = nowNext(c.GuideNumber);
        $('radio-title').textContent = nn ? nn.now.Title || '' : '';
        $('radio-time').textContent = nn ? hhmm(nn.now.StartTime) + '–' + hhmm(nn.now.EndTime) : 'Radio ' + c.GuideNumber;
        $('radio-desc').textContent = nn ? nn.now.Synopsis || '' : '';
        $('radio-next').textContent = nn && nn.next ? 'Next  ' + hhmm(nn.next.StartTime) + '  ' + (nn.next.Title || '') : '';
        var f = $('radio-prog');
        f.style.width = nn ? progPct(nn.now, t) + '%' : '0';
        f.parentNode.style.visibility = nn ? '' : 'hidden';
        var card = $('radio-card');
        if (!state.radioMoved || Date.now() - state.radioMoved > 180000) {    // drift every 3 minutes
            state.radioMoved = Date.now();
            card.style.transform = 'translate(' + Math.round(Math.random() * 160 - 80) + 'px,' + Math.round(Math.random() * 120 - 60) + 'px)';
        }
    }

    function updateBanner() {
        var c = state.current;
        if (!c) { return; }
        $('banner-num').textContent = c.GuideNumber;
        setLogoSlot($('banner-logo'), c);
        $('banner-name').textContent = c.GuideName || '';
        var nn = nowNext(c.GuideNumber);
        var nowEl = $('banner-now');
        nowEl.innerHTML = '';
        if (nn) {
            nowEl.textContent = hhmm(nn.now.StartTime) + '  ' + (nn.now.Title || '') + (nn.now.EpisodeTitle ? ' — ' + nn.now.EpisodeTitle : '');
            if (!nn.now.Rating && window.SetteeRatings) { window.SetteeRatings.want(nn.now, true); }
            if (nn.now.Rating) { nowEl.insertBefore(ratingBadge(nn.now.Rating, true), nowEl.firstChild); }
            var bar = document.createElement('div'); bar.className = 'progress';
            var fill = document.createElement('div');
            var pct = (Date.now() / 1000 - nn.now.StartTime) / (nn.now.EndTime - nn.now.StartTime);
            fill.style.width = Math.max(0, Math.min(100, pct * 100)) + '%';
            bar.appendChild(fill);
            nowEl.appendChild(bar);
            $('banner-next').textContent = nn.next ? 'Next  ' + hhmm(nn.next.StartTime) + '  ' + (nn.next.Title || '') : '';
        } else {
            $('banner-next').textContent = '';
        }
        var tags = $('banner-tags');
        tags.innerHTML = '';
        var bits = [], sc = src(c);
        if (sc.HD) { bits.push('HD'); } else if (hdPartner(c)) { bits.push('SD'); }
        if (isRadio(c)) { bits.push('Radio'); }
        if (sc.VideoCodec) { bits.push(sc.VideoCodec); }
        if (sc.AudioCodec) { bits.push(sc.AudioCodec); }
        bits.push(currentAspect().id === 'auto' ? 'Auto' : currentAspect().id);
        if (settings.transcode) { bits.push('Transcode: ' + settings.transcode); }
        var now = new Date(); bits.push(pad2(now.getHours()) + ':' + pad2(now.getMinutes()));
        for (var i = 0; i < bits.length; i++) {
            var s = document.createElement('span'); s.textContent = bits[i]; tags.appendChild(s);
        }
    }

    function onDigit(d) {
        state.digitBuffer = (state.digitBuffer + d).slice(-4);
        var el = $('digits');
        el.textContent = state.digitBuffer;
        show(el);
        clearTimeout(state.digitTimer);
        state.digitTimer = setTimeout(commitDigits, DIGIT_TIMEOUT_MS);
    }

    function commitDigits() {
        clearTimeout(state.digitTimer);
        var num = state.digitBuffer;
        state.digitBuffer = '';
        hide($('digits'));
        if (!num) { return; }
        var i = indexOfGN(state.lineup, num);
        if (i < 0) { i = indexOfGN(state.lineup, String(parseInt(num, 10))); }
        if (i < 0) { toast('No channel ' + num); return; }
        tune(state.lineup[i]);
        closePanel();
    }

    // ------------------------------------------------------------------
    // Setup screen (tuner choice, manual IP, stream quality)
    // ------------------------------------------------------------------
    function setupSetupScreen() {
        $('btn-connect').onclick = function () { manualConnect(); };
        $('btn-rescan').onclick = function () { closeSetup(); cloudDiscover(); };
        $('btn-quality').onclick = function () { cycleTranscode(); };
        updateQualityButton();
    }

    function updateQualityButton() {
        $('btn-quality').classList.toggle('hidden', !state.canTranscode);
        $('btn-quality').textContent = 'Stream: ' + (settings.transcode ? 'Transcode ' + settings.transcode : 'Original');
    }

    function cycleTranscode() {
        var i = TRANSCODE_OPTIONS.indexOf(settings.transcode);
        settings.transcode = TRANSCODE_OPTIONS[(i + 1) % TRANSCODE_OPTIONS.length];
        saveSettings();
        updateQualityButton();
    }

    function openSetup(msg, tuners) {
        // Nothing else stays open behind it: closing it goes back to the channel list.
        state.setReturn = null;
        closeDialog();
        closeOptions();
        if (!$('epg').classList.contains('hidden')) { closeGuide(); }
        closePin(false);
        hideLock();
        clearTimeout(state.zapTimer);
        state.zapTimer = null;
        stopDual(true, true);
        endReplay();
        layers.clear();
        layers.push('setup', onSetupKey);
        stopPlayback();
        tsStop();
        state.playToken++;
        $('setup-msg').textContent = msg || 'Choose a tuner or enter its IP address.';
        var ip = $('ip-input');
        if (settings.deviceBase && !ip.value) { ip.value = settings.deviceBase.replace(/^https?:\/\//, ''); }

        var ul = $('device-choices');
        ul.innerHTML = '';
        var items = [ip, $('btn-connect'), $('btn-rescan')];
        if (state.canTranscode) { items.push($('btn-quality')); }
        var firstTuner = items.length;
        (tuners || []).forEach(function (t) {
            var li = document.createElement('li');
            li.textContent = (t.DeviceID || 'Tuner') + '  ·  ' + (t.LocalIP || t.BaseURL);
            li.onclick = function () {
                connect(t.BaseURL || normaliseBase(t.LocalIP), function (e) { if (e) { toast('Could not reach ' + (t.LocalIP || t.BaseURL), true); } });
            };
            ul.appendChild(li);
            items.push(li);
        });
        state.setupItems = items;
        state.setupFocus = tuners && tuners.length ? firstTuner : 0;
        show($('setup'));
        paintSetupFocus();
    }

    function closeSetup() {
        if ($('setup').classList.contains('hidden')) { return; }   // not open (e.g. connected after a quick start)
        layers.pop('setup');
        try { $('ip-input').blur(); } catch (e) { }
        hide($('setup'));
        if (state.current) { startPlayback(state.current); }
    }

    function paintSetupFocus() {
        for (var i = 0; i < state.setupItems.length; i++) {
            state.setupItems[i].classList.toggle('focused', i === state.setupFocus);
        }
    }

    function manualConnect() {
        var ip = $('ip-input');
        try { ip.blur(); } catch (e) { }
        var base = normaliseBase(ip.value);
        if (!base) { toast('Enter an IP address first', true); return; }
        connect(base, function (err) {
            if (err) { toast('Could not reach a tuner at ' + ip.value + ' (' + err.message + ')', true); }
        });
    }

    function onSetupKey(e) {
        var ip = $('ip-input');
        var typing = document.activeElement === ip;
        if (typing) {
            // Let the on-screen keyboard handle everything except "done/cancel/back".
            if (e.keyCode === KEY.IME_DONE || e.keyCode === KEY.ENTER) {
                ip.blur(); state.setupFocus = 1; paintSetupFocus(); e.preventDefault();
            } else if (e.keyCode === KEY.IME_CANCEL || e.keyCode === KEY.RETURN || e.keyCode === KEY.ESC) {
                ip.blur(); e.preventDefault();
            }
            return;
        }
        switch (e.keyCode) {
            case KEY.UP: case KEY.LEFT:
                state.setupFocus = Math.max(0, state.setupFocus - 1); paintSetupFocus(); break;
            case KEY.DOWN: case KEY.RIGHT:
                state.setupFocus = Math.min(state.setupItems.length - 1, state.setupFocus + 1); paintSetupFocus(); break;
            case KEY.ENTER:
                var el = state.setupItems[state.setupFocus];
                if (el === ip) { ip.focus(); } else if (el && el.onclick) { el.onclick(); }
                break;
            case KEY.RETURN: case KEY.ESC: case KEY.BACKSPACE: case KEY.RED:
                if (state.device) { closeSetup(); } else { exitApp(); }
                break;
            case KEY.EXIT:
                exitApp(); break;
        }
        e.preventDefault();
    }

    // ------------------------------------------------------------------
    // Subtitles. Uses whatever subtitle (TEXT) tracks Samsung's player exposes and
    // draws the text it reports. Freeview's DVB subtitles are bitmaps; whether a given
    // TV's player exposes them to apps is not documented, hence the Stream info screen.
    // ------------------------------------------------------------------
    function textTracks() {
        var out = [];
        if (!av) { return out; }
        try {
            var all = av.getTotalTrackInfo();
            for (var i = 0; i < all.length; i++) { if (all[i].type === 'TEXT') { out.push(all[i]); } }
        } catch (e) { }
        return out;
    }

    function trackLang(t) {
        try { return (JSON.parse(t.extra_info).language || '').toLowerCase(); } catch (e) { return ''; }
    }

    // ---- Freeview (DVB) subtitles: images decoded by the rewind service, drawn over the video.
    function dvbSubsActive() {
        return mainSubsWanted() && !!state.ts.session && state.ts.mode === 'relay' && !(state.ts.slowK > 1) && !state.lock;   // nothing over the lock screen
    }

    // Side by side: the picture without sound always gets subtitles.
    function mainSubsWanted() { return settings.subs || !!(state.dual && state.dual.mode === 'split' && state.dual.audio === 'sub'); }

    function startSubPoll() {
        clearInterval(state.subPoll);
        state.subPoll = setInterval(subTick, 300);
        subTick();
    }

    function stopSubPoll() {
        clearInterval(state.subPoll);
        state.subPoll = null;
        clearSubTimers(state.subTimers);
        state.dvbSubId = null;
        state.dvbSubRect = null;
        state.subsAvailable = null;
        state.subNextAt = 0;
        hideDvbSub();
    }

    function subTick() {
        if (!dvbSubsActive() || state.mode === 'guide') { hideDvbSub(); return; }
        if (sseLive() && state.ts.atLive && !state.paused && state.ts.sseSubSeen === state.ts.session) { return; }
        if (state.subNextAt && Date.now() < state.subNextAt) { return; }
        var t = playPos();
        if (t === null) {
            if (!state.subStatusBusy) {
                state.subStatusBusy = true;
                getJSON(TS_BASE + '/status', 2000, function (e, st) { state.subStatusBusy = false; if (!e) { state.ts.status = st; state.ts.statusAt = Date.now(); } });
            }
            return;
        }
        if (state.subBusy) { return; }
        state.subBusy = true;
        var tok = state.playToken;
        getJSON(TS_BASE + '/subs/at?t=' + t.toFixed(2), 1500, function (e, r) {
            state.subBusy = false;
            if (e || !r || !dvbSubsActive() || tok !== state.playToken) { return; }   // not for a channel since left
            state.subsAvailable = r.available;
            if (r.available) { noteSubs(state.current); }
            state.subNextAt = r.available === false ? Date.now() + 3000 : 0;   // no subtitle stream: re-check slowly
            if (!r.id) { state.dvbSubId = null; hideDvbSub(); return; }
            if (r.id !== state.dvbSubId) {
                state.dvbSubId = r.id;
                swapSubImg('dvbsub', TS_BASE + '/subs/' + r.id + '.png?s=' + encodeURIComponent(state.ts.session || ''),
                    function () { return state.dvbSubId === r.id; }, function (pad) { state.dvbSubRect = padRect(r, pad); placeDvbSub(); });
            } else { placeDvbSub(); }
        });
    }

    // Scale from the broadcaster's page (720x576 SD, 1920x1080 HD) to the picture's
    // rectangle on screen, and keep clear of the player bar and banner.
    function dockSubInBox(r, box) {
        var scale = Math.min((box[2] - 16) / r.w, (box[3] - 16) / r.h, 1.0);
        var w = Math.max(40, Math.round(r.w * scale * subScale()));
        var h = Math.max(20, Math.round(r.h * scale * subScale()));
        if (w > box[2] - 16) { var f = (box[2] - 16) / w; w = Math.round(w * f); h = Math.round(h * f); }
        if (h > box[3] - 12) { var f2 = (box[3] - 12) / h; w = Math.round(w * f2); h = Math.round(h * f2); }
        return { left: box[0] + Math.round((box[2] - w) / 2), top: box[1] + Math.round((box[3] - h) / 2), w: w, h: h };
    }

    function placeDvbSub() {
        var r = state.dvbSubRect, img = $('dvbsub');
        if (!r) { return; }
        if (!dvbSubsActive() || state.mode === 'guide' || previewShowsSub()) { hideDvbSub(); return; }
        var pv = state.mode === 'options' ? SET_VIDEO : null;
        var z;
        if (pv) {
            var psx = pv.w / r.dw, psy = pv.h / r.dh;
            z = sized(pv.x + r.x * psx, pv.y + r.y * psy, r.w * psx, r.h * psy);
            if (z.left + z.w > pv.x + pv.w) { z.left = pv.x + pv.w - z.w; }
            if (z.top + z.h > pv.y + pv.h) { z.top = pv.y + pv.h - z.h; }
        } else if (splitActive() && state.dual.audio === 'sub' && !state.bar2) {
            var ms = state.dual.mainSide;
            if (splitLay() === 'hero' && ms === 'right') {
                z = dockSubInBox(r, HERO_CARD);
            } else if (settings.splitLayout !== 'hero') {
                var mr = sideRect(ms, 'equal');
                z = dockSubInBox(r, [mr[0] + 12, mr[1] + mr[3] + 68, mr[2] - 24, 118]);
            }
        }
        if (!z) {
            var a = splitActive() ? mainRect() : currentAspect().rect;
            var sx = a[2] / r.dw, sy = a[3] / r.dh;
            z = sized(a[0] + r.x * sx, a[1] + r.y * sy, r.w * sx, r.h * sy);
            var limit = 1080, over = state.barVisible ? $('pbar') : !$('mini').classList.contains('hidden') ? $('mini') : !$('banner').classList.contains('hidden') ? $('banner') : null;
            if (over) { limit = Math.min(over.getBoundingClientRect().top || 800, 1080) - 12; }
            if (z.top + z.h > limit) { z.top = Math.max(0, limit - z.h); }
        }
        if (subElReady(img)) {
            img.style.left = Math.round(z.left) + 'px';
            img.style.top = Math.round(z.top) + 'px';
            img.style.width = Math.round(z.w) + 'px';
            img.style.height = Math.round(z.h) + 'px';
            show(img);
        } else { hide(img); }
    }

    function hideDvbSub() { var img = $('dvbsub'); if (img) { hide(img); } }

    var Subs = window.SetteeSubs;
    var subElReady = Subs.subElReady, padRect = Subs.padRect, restyleSubCanvas = Subs.restyleSubCanvas, restyleSub = Subs.restyleSub;

    function swapSubImg(id, url, isCurrent, ready) {
        Subs.swapSubImg(id, url, settings.subStyle !== 'original', isCurrent, ready);
    }

    function subScale() { return settings.subSize === 'small' ? 0.85 : settings.subSize === 'large' ? 1.2 : 1; }
    function sized(left, top, w, h) { return Subs.sized(left, top, w, h, subScale()); }

    function resetSubs() {
        state.dvbSubId = null;
        if (state.dual) { state.dual.subId = null; }
    }

    function applySubtitles(quiet) {
        hideSubText();
        if (!av || !state.current || state.lock) { return; }   // nothing over the lock screen
        if (state.ts.session && state.ts.mode === 'relay') {
            try { av.setSilentSubtitle(true); } catch (e0) { }
            if (!mainSubsWanted()) { stopSubPoll(); return; }
            startSubPoll();
            if (!quiet) { toast('Subtitles on'); }
            // Tell the viewer if this channel carries none (checked once the stream is known).
            var gn = state.current.GuideNumber;
            setTimeout(function () {
                if (dvbSubsActive() && state.subsAvailable === false && state.current && state.current.GuideNumber === gn && state.subsNotedFor !== gn) {
                    state.subsNotedFor = gn;
                    toast('No subtitles on ' + state.current.GuideName);
                }
            }, 4000);
            return;
        }
        stopSubPoll();
        if (!settings.subs) {
            try { av.setSilentSubtitle(true); } catch (e) { }
            return;
        }
        var tracks = textTracks();
        if (!tracks.length) {
            if (!quiet) { toast('Freeview subtitles need Rewind set to Smart or Always (Settings → Rewind & replay → Mode)'); }
            return;
        }
        var pick = tracks[0];
        for (var i = 0; i < tracks.length; i++) { if (/^en/.test(trackLang(tracks[i]))) { pick = tracks[i]; break; } }
        try { av.setSilentSubtitle(false); } catch (e1) { }
        try {
            // Samsung only allows switching TEXT tracks while paused.
            if (av.getState() === 'PLAYING') { av.pause(); av.setSelectTrack('TEXT', pick.index); av.play(); }
            else { av.setSelectTrack('TEXT', pick.index); }
            if (!quiet) { toast('Subtitles on' + (trackLang(pick) ? ' (' + trackLang(pick) + ')' : '')); }
        } catch (e2) {
            try { if (av.getState() === 'PAUSED' && !state.paused) { av.play(); } } catch (e3) { }   // not if the user paused
            toast('Could not switch subtitles on (' + (e2.name || e2.message) + ')', true);
        }
    }

    function toggleSubs() {
        settings.subs = !settings.subs;
        saveSettings();
        toast(settings.subs ? 'Subtitles on' : 'Subtitles off');   // always say the new state; a more specific message may follow
        applySubtitles(false);
    }

    function showSubText(text, durationMs) {
        var clean = String(text || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').trim();
        var el = $('subs');
        clearTimeout(state.subTimer);
        if (!clean) { hide(el); return; }
        el.textContent = clean;
        show(el);
        var d = parseInt(durationMs, 10);
        if (d > 0) { state.subTimer = setTimeout(function () { hide(el); }, d); }
    }

    function hideSubText() {
        hideDvbSub();
        clearTimeout(state.subTimer);
        var el = $('subs');
        if (el) { hide(el); }
    }

    // ------------------------------------------------------------------
    // Stream info: what the TV's player reports. Useful for diagnosing subtitles/audio.
    // ------------------------------------------------------------------
    function openDialog(title, body) {
        state.dialogTok = (state.dialogTok || 0) + 1;
        $('dialog-title').textContent = title;
        $('dialog-body').textContent = body;
        $('dialog-body').classList.remove('prose');
        show($('dialog-body'));
        hide($('dialog-rich'));
        $('dialog-foot').textContent = 'Press Back to close';
        state.dialogKind = '';
        layers.push('dialog', onDialogKey);
        show($('dialog'));
        $('dialog-body').scrollTop = 0;
        dialogScroll(0);
    }

    function onDialogKey(e) {
        var pg = $('dialog-body').clientHeight - 60;
        if (e.keyCode === KEY.EXIT) { exitApp(); }
        else if (e.keyCode === KEY.UP || e.keyCode === KEY.DOWN) { dialogScroll(e.keyCode === KEY.UP ? -100 : 100); }
        else if (e.keyCode === KEY.CH_UP || e.keyCode === KEY.CH_DOWN) { dialogScroll(e.keyCode === KEY.CH_UP ? -pg : pg); }
        else if (e.keyCode === KEY.ENTER && state.dialogKind === 'scan' && !state.scan.running && state.scan.done < 0) { startScan(); }
        else if (e.keyCode === KEY.RETURN || e.keyCode === KEY.ESC || e.keyCode === KEY.BACKSPACE || e.keyCode === KEY.ENTER) {
            closeDialog();
            if (state.mode === 'list') { backToSettings(); }
        }
        e.preventDefault();
    }

    // Up/Down (and CH +/-, a page) scroll a text dialog that is taller than the box.
    function dialogScroll(dy) {
        var b = $('dialog-body');
        if (b.classList.contains('hidden')) { return; }
        var max = b.scrollHeight - b.clientHeight;
        b.scrollTop = Math.max(0, Math.min(max, b.scrollTop + dy));
        b.classList.toggle('more-above', b.scrollTop > 2);
        b.classList.toggle('more-below', b.scrollTop < max - 2);
        if (state.dialogKind === '') { $('dialog-foot').textContent = max > 2 ? 'Up/Down to scroll    Back to close' : 'Press Back to close'; }
    }

    // Settings → About & legal: the licence, credits and disclaimer, on the TV itself.
    function showAbout() {
        var v = '';
        try { v = window.tizen.application.getCurrentApplication().appInfo.version; } catch (e) { /* not on a TV */ }
        openDialog('About Settee', [
            'Settee' + (v ? ' ' + v : '') + '. Copyright 2026 Nav Roudsari.',
            'Free, open-source software under the Apache License 2.0. Source, licence and notices: github.com/navroudsari/settee',
            '',
            'Unofficial. Not made, endorsed or supported by SiliconDust, Samsung, Freeview, TMDB or any broadcaster. HDHomeRun is a registered trademark of Silicondust USA, Inc.; Samsung is a trademark of Samsung Electronics Co., Ltd.; Tizen is a trademark of The Linux Foundation; Freeview is a trademark of DTV Services Ltd; other names and channel logos belong to their owners. Age ratings are shown for information, as given by the guide or TMDB; Settee is not connected with the BBFC or any ratings body.',
            '',
            'No warranty. Provided as is; you use it at your own risk, including any wear to the TV or USB stick. The last 30 s kept for rewinding are held in RAM, which doesn\'t wear. Longer pauses and rewinds write video to a USB stick, or to the TV\'s own storage only if you choose it (Settings → Rewind & replay → Save to); flash storage wears with writing, and the limits that reduce this are best-effort. The parental lock is best-effort and can miss things. You are responsible for any TV licence and for lawful, private use.',
            '',
            'Credits: guide data and channel logos via SiliconDust; portions of the guide data are copyright Gracenote or its providers. This application uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB. Logo generated with Grok (xAI). QR code encoder by Kazuhiko Arase (MIT). "QR Code" is a registered trademark of DENSO WAVE INCORPORATED.'
        ].join('\n'));
        $('dialog-body').classList.add('prose');
        var logo = document.createElement('img');         // TMDB's terms: their logo with the credit
        logo.src = 'img/tmdb.svg';
        logo.alt = 'TMDB';
        logo.className = 'tmdb-logo';
        $('dialog-body').appendChild(logo);
        dialogScroll(0);                                  // re-measure in the larger type
    }

    function closeDialog() {
        clearTimeout(state.sigTimer);
        state.dialogKind = '';
        hide($('dialog'));
        layers.pop('dialog');
    }

    function showStreamInfo() {
        var L = [], evs = [];
        var c = state.current;
        var d = state.device || {};
        L.push('Tuner:     ' + (d.FriendlyName || '?') + ' ' + (d.ModelNumber || '') + '  firmware ' + (d.FirmwareVersion || '?'));
        var cs = c && src(c);
        L.push('Channel:   ' + (c ? c.GuideNumber + ' ' + c.GuideName + (cs !== c ? '  playing ' + cs.GuideNumber + ' ' + cs.GuideName : '') + '  (' + [cs.VideoCodec, cs.AudioCodec].join(' / ') + ')' : 'nothing playing'));
        L.push('Picture:   ' + currentAspect().label + '     Subtitles: ' + (settings.subs ? 'on' : 'off'));
        // What this TV runs: decides the oldest TVs Settee can support (see config.xml / README).
        // Samsung's TV browser gives its engine as "… 120.0.6099.5/9.0 TV Safari…", without "Chrome/".
        var ua = navigator.userAgent, chv = (/Chrome\/([\d.]+)/.exec(ua) || /\s(\d+\.\d+\.\d+\.\d+)\/[\d.]+\s+TV/.exec(ua) || [])[1] || '?', tzv = '?';
        try { tzv = window.tizen.systeminfo.getCapability('http://tizen.org/feature/platform.version'); } catch (eV) { }
        var nodeV = state.ts.status && state.ts.status.node;
        L.push('TV:        Tizen ' + tzv + ', web engine Chromium ' + chv + ', rewind service ' + (nodeV ? 'Node ' + nodeV : 'not running'));
        if (av && c) {
            try { L.push('Player:    ' + av.getState()); } catch (e) { }
            L.push('');
            L.push('Tracks the TV\'s player sees:');
            try {
                var all = av.getTotalTrackInfo();
                for (var i = 0; i < all.length; i++) { L.push('  ' + all[i].type + ' #' + all[i].index + '  ' + (all[i].extra_info || '')); }
                if (!all.length) { L.push('  (none)'); }
            } catch (e2) { L.push('  (unavailable: ' + (e2.name || e2.message) + ')'); }
            try {
                var cur = av.getCurrentStreamInfo();
                var sel = [];
                for (var j = 0; j < cur.length; j++) { sel.push(cur[j].type + ' #' + cur[j].index); }
                L.push('Selected:  ' + (sel.join(', ') || '-'));
            } catch (e3) { }
        } else if (!av) {
            L.push('');
            L.push('(Preview mode: no TV player)');
        }
        L.push('');
        var gEnd = guideCoverageEnd();
        var gr = state.guideRatings;
        if (gr && gr.total) { L.push('Age ratings: ' + gr.rated + ' of ' + gr.total + ' programmes in the guide data' + (gr.rated ? ' (' + gr.systems.join(', ') + ')' : '')); }
        if (window.SetteeRatings) {
            var ri = window.SetteeRatings.info();
            L.push('  TMDB:    ' + (tmdbKey() ? 'key set' : 'no key (Settings → Parental lock → Better age ratings)') + ', ' + ri.cached + ' titles known, ' + ri.found + ' of ' + ri.looked + ' looked up this session had a rating' +
                (ri.queued ? ', ' + ri.queued + ' waiting' : '') + (ri.errors ? ', ' + ri.errors + ' errors (' + ri.lastError + ')' : ''));
        }
        L.push('Guide:     ' + (state.guideSource || 'none') + (gEnd ? ', until ' + dayLabel(gEnd) + ' ' + hhmm(gEnd) : '') +
            (state.guideError ? '  — ' + state.guideError : ''));
        L.push('');
        L.push('Rewind:    ' + REWIND_LABELS[settings.rewind] + ', now ' + state.ts.mode +
            (state.ts.ready === false ? ' (service unavailable: ' + state.ts.lastError + ')' : ''));
        var lsw = state.ts.lastSwitch;
        if (state.dualLog && state.dualLog.length) { L.push('  two pictures: ' + state.dualLog.join('; ')); }
        if (state.restarts && state.restarts.length) { L.push('  reloads on this channel: ' + state.restarts.join(', ')); }
        if (lsw && lsw.report) { L.push('  last channel change: ' + lsw.report); }
        L.push('  app start: ' + bootText());
        if (lsw && lsw.bufErr) { L.push('  player refused buffer settings: ' + lsw.bufErr); }
        if (lsw && lsw.playing && !lsw.report) {
            L.push('  last start (' + lsw.mode + '): opened in ' + ((lsw.prepared - lsw.t0) / 1000).toFixed(1) + ' s' +
                (lsw.seeked > lsw.prepared + 50 ? ', moved to the moment in ' + ((lsw.seeked - lsw.prepared) / 1000).toFixed(1) + ' s' : '') +
                ', playing after ' + ((lsw.playing - lsw.t0) / 1000).toFixed(1) + ' s');
        }
        var tss = state.ts.status;
        if (tss) {
            var se = tss.session;
            if (se) {
                L.push('  session: ' + se.status + (se.error ? ' (' + se.error + ')' : '') + ', ' + se.kbps + ' kbit/s, window ' + fmtDur(se.windowSec) +
                    ', recording to ' + (se.persist && se.store ? (se.store.kind === 'usb' ? 'USB' : 'TV storage') + ' (' + se.store.freeMB + ' MB free)' : 'nothing (last 30 s held only)') +
                    ', keeps up to ' + fmtDur(se.budgetSec) + (se.note ? ' — ' + se.note : ''));
                if (se.picture && se.picture.form) {
                    var pc = se.picture;
                    L.push('  picture: ' + pc.form + ', changed ' + pc.changes + (pc.changes === 1 ? ' time' : ' times') + ' since this opened' +
                        (pc.fixing === undefined ? (pc.fields ? ', ' + Math.round(100 * pc.fields / pc.pictures) + '% sent as fields' : '') : ', smoothing ' + (pc.fixing ? 'on' : 'off')) +
                        (pc.lastError ? ' (left as broadcast ' + pc.errors + ' times: ' + pc.lastError + ')' : ''));
                    evs = evs.concat((pc.events || []).map(function (x) { return { at: x.at, text: 'broadcast ' + x.text }; }));
                }
                if (se.audioFix) {
                    for (var ap in se.audioFix) {
                        var af = se.audioFix[ap];
                        L.push('  HD sound: rewrapped for this TV (' + (af.ok ? 'working' : 'waiting for sound') + (af.errors ? ', ' + af.errors + ' frames skipped: ' + af.lastError : '') + ')');
                    }
                }
            }
            L.push('  USB: ' + (tss.usb && tss.usb.length ? tss.usb.join(', ') : 'none') + '   TV storage written today: ' + tss.internalDailyMB + ' MB' +
                '   wear: ' + (tss.wear && tss.wear.readable ? tss.wear.lifeTime + (tss.wear.ok ? ' ok' : ' HIGH') : 'not readable'));
        }
        // One timeline of what could disturb the picture: note the time of a jump, then look here.
        evs = evs.concat(state.picLog || []).sort(function (a, b) { return a.at - b.at; }).slice(-14);
        if (evs.length) { L.push('  picture events (now ' + clockS(Date.now()) + '; the screen runs a few seconds behind the broadcast): ' + evs.map(function (x) { return clockS(x.at) + ' ' + x.text; }).join('; ')); }
        // Facts that decide how live-TV rewind can be built on this TV.
        L.push('');
        L.push('Rewind checks:');
        var types = ['video/mp4; codecs="avc1.640028, mp4a.40.2"', 'video/mp2t; codecs="avc1.640028, mp4a.40.2"'];
        for (var t = 0; t < types.length; t++) {
            var r = 'n/a';
            try { r = window.MediaSource ? String(window.MediaSource.isTypeSupported(types[t])) : 'no MediaSource'; } catch (e4) { r = 'error'; }
            L.push('  MSE ' + types[t] + ': ' + r);
        }
        try { L.push('  Memory: ' + Math.round(tizen.systeminfo.getAvailableMemory() / 1048576) + ' MB free of ' + Math.round(tizen.systeminfo.getTotalMemory() / 1048576) + ' MB'); } catch (e5) { }
        openDialog('Stream info', L.join('\n'));
        var infoTok = state.dialogTok;                   // a later dialog (About…) mustn't be overwritten
        try {
            tizen.systeminfo.getPropertyValue('STORAGE', function (st) {
                if (state.mode !== 'dialog' || state.dialogTok !== infoTok) { return; }
                for (var u = 0; u < st.units.length; u++) {
                    var x = st.units[u];
                    L.push('  Storage ' + x.type + (x.isRemovable ? ' (USB)' : '') + ': ' + Math.round(x.availableCapacity / 1048576) + ' MB free of ' + Math.round(x.capacity / 1048576) + ' MB');
                }
                $('dialog-body').textContent = L.join('\n');
            }, function () { });
        } catch (e6) { }
    }

    // ------------------------------------------------------------------
    // TV guide grid
    // ------------------------------------------------------------------
    var dayLabel = Epg.dayLabel, whenLabel = Epg.whenLabel, inLabel = Epg.inLabel;
    var progPct = Epg.progPct, hasCat = Epg.hasCat, genreOf = Epg.genreOf;
    var EPG_TABS = Epg.EPG_TABS, FILM_RE = Epg.FILM_RE, SPORT_RE = Epg.SPORT_RE, GENRES = Epg.GENRES;
    var epgTimeSlots = Epg.epgTimeSlots, tonightEnd = Epg.tonightEnd;

    function floorNow() { return Math.floor(nowSec() / EPG.step) * EPG.step; }

    // Programme on channel gn at time t, or a "No information" gap filler. Guide only: the
    // player bar's progAt() returns null instead.
    function guideProgAt(gn, t) {
        var a = state.guide[gn] || [], i = progSearch(a, t);
        if (i >= 0 && a[i].EndTime > t) { return a[i]; }
        var prevEnd = i >= 0 ? a[i].EndTime : 0;
        var nextStart = i + 1 < a.length ? a[i + 1].StartTime : 0;
        return {
            gap: true, Title: 'No information',
            StartTime: prevEnd || Math.min(t, floorNow()),
            EndTime: nextStart || 0      // 0 = open-ended
        };
    }

    function openGuide() {
        if (!state.view.length) { toast('No channels yet'); return; }
        closeDrawer();
        endPick();
        closeOptions(true);
        hide($('banner'));
        closeMini();
        hideSubText();
        var e = state.epg, t0 = nowSec();
        e.tab = settings.listFilter === 'favs' ? 'favs' : 'channels';   // the guide shows what the list shows
        e.items = [];
        var visRows = settings.guideMode === 'grid' ? EPG.gridRows : EPG.rows;
        var i = state.current ? indexOfGN(state.view, state.current.GuideNumber) : -1;
        e.row = i >= 0 ? i : Math.min(state.focus, state.view.length - 1);
        e.top = Math.max(0, Math.min(e.row - Math.floor(visRows / 3), Math.max(0, state.view.length - visRows)));
        e.lastTop = null;                                     // opens in place, no glide
        e.chRow = null; e.chTop = null;                        // the Channels tab's place, kept while switching tabs
        state.preFavFilter = settings.listFilter === 'favs' ? null : settings.listFilter;   // where Channels goes back to
        e.moved = false;                                      // opened on your channel: Back closes
        e.pane = 'list';
        e.sel = 0;
        e.timeAt = 0;
        e.timeLabel = '';
        e.gridStart = Math.floor(t0 / 1800) * 1800;
        e.gridAt = t0;
        e.recentIdx = 0;
        e.clockKey = e.tabsKey = e.timeKey = e.genreKey = e.rowsKey = '';
        layers.push('guide', onGuideKey);
        if (state.loadCard) { placeCard(); }          // still loading: the channel card moves into the preview
        show($('epg'));
        syncRadio();
        renderGuide();
        movePicture(null);
        clearInterval(state.epgTimer);
        state.epgTimer = setInterval(function () { if (!isChTab(state.epg.tab)) { rebuildTab(); } renderGuide(); }, 30000);
        if (!state.guideSource && !state.guideBusy) { loadGuide(true); }
    }

    function closeGuide() {
        clearInterval(state.epgTimer);
        clearTimeout(state.detailTimer);
        stopMarquee();
        try { $('epg-q').blur(); } catch (e) { }
        layers.pop('guide');
        if (state.current) { closePanel(); }          // leaving the guide goes back to the programme, not the list
        if (!$('rampcard').classList.contains('hidden')) { placeCard(); }   // still loading: back to the middle of the screen
        syncRadio();
        movePicture(function () { hide($('epg')); });
    }

    // The TV's player moves the picture at once, but the page is drawn a moment later: opening the
    // guide or settings, the full-size picture showed round the new small one. So the preview box is covered,
    // the page drawn, then the picture moved behind it, then the box uncovered.
    function movePicture(after, boxSel) {
        var box = document.querySelector(boxSel || '.epg-video'), tok = state.picMove = (state.picMove || 0) + 1;
        var raf = window.requestAnimationFrame || function (f) { return setTimeout(f, 16); };
        if (box) { box.classList.add('cover'); }
        raf(function () {
            raf(function () {
                if (tok !== state.picMove) { return; }
                applyAspect();
                placeDvbSub();
                placeDvbSub2();
                setTimeout(function () {
                    if (tok !== state.picMove) { return; }
                    if (after) { after(); }
                    if (box) { box.classList.remove('cover'); }
                }, 200);
            });
        });
    }

    function node(tag, cls, text) {
        var n = document.createElement(tag);
        if (cls) { n.className = cls; }
        if (text !== undefined && text !== null) { n.textContent = text; }
        return n;
    }

    var BELL_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="4" r="1.6" fill="currentColor"/><path d="M5.6 17V11.400a6.4 6.4 0 0 1 12.8 0V17l1.4 1.600H4.200z" fill="currentColor"/><path d="M9.6 20.100h4.800a2.4 2.4 0 0 1-4.8 0z" fill="currentColor"/></svg>';
    function bell() { var b = node('span', 'bell'); b.innerHTML = BELL_SVG; return b; }
    var PLAY_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.6" y="8.6" width="6" height="6.8" rx="1.4" fill="currentColor"/><path d="M7.4 9.2 13 4.6v14.8l-5.6-4.600z" fill="currentColor" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M16.4 9A4.3 4.3 0 0 1 16.4 15M18.9 6.500A7.8 7.8 0 0 1 18.9 17.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>';
    // The channel you're watching: a speaker, in every list.
    function playIcon() { var b = node('span', 'onair'); b.innerHTML = PLAY_SVG; return b; }
    var SEARCH_SVG = '<svg class="find-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5 21 21"/></svg>';

    // A picture to pause or play: a channel on, not stopped by an error, not behind the lock
    // screen, not mid channel change.
    function watching() { return !!state.current && !state.failed && !state.lock && !state.zapTimer; }

    function isPlayingCh(ch) { ch = canonical(ch); return !!(ch && state.current && !state.failed && state.current.GuideNumber === ch.GuideNumber); }

    function scheduleFor(gn, t, max) { return Epg.scheduleFor(state.guide, gn, t, max, floorNow()); }

    function guideAll(fromT, toT, includeRadio) {
        return Epg.guideAll(state.lineup, state.guide, fromT, toT, { includeRadio: !!includeRadio, isRadio: isRadio, isHidden: isHiddenCh });
    }

    function epgViewTime(now) {
        var e = state.epg;
        if (!e.timeAt || e.timeAt <= now) {
            e.timeAt = 0;
            e.timeLabel = '';
            return now;
        }
        return e.timeAt;
    }

    function stepGuideTime(dir) {
        var now = nowSec(), e = state.epg, slots = epgTimeSlots(now), cur = 0;
        if (e.timeAt > now) {
            for (var i = 1; i < slots.length; i++) {
                if (Math.abs(slots[i].t - e.timeAt) < 900) { cur = i; break; }
            }
            if (cur === 0) {
                for (var j = 1; j < slots.length; j++) {
                    if (slots[j].t > e.timeAt) { cur = dir > 0 ? j - 1 : j; break; }
                }
            }
        }
        var next = Math.max(0, Math.min(slots.length - 1, cur + dir));
        if (next === cur) { return; }
        e.timeAt = slots[next].t;
        e.timeLabel = next === 0 ? '' : (slots[next].shortLabel || slots[next].label);
        e.sel = 0;
        e.selStart = 0;
        e.rowsKey = '';
        e.timeKey = '';
        renderGuide();
    }

    function shiftGuideTime(deltaSec) {
        var now = nowSec(), e = state.epg;
        var base = e.timeAt > now ? e.timeAt : Math.floor(now / 1800) * 1800;
        var next = base + deltaSec;
        if (next <= now + 300) { e.timeAt = 0; e.timeLabel = ''; }
        else {
            next = Math.min(now + GUIDE_HORIZON_S - 1800, next);
            e.timeAt = next;
            e.timeLabel = dayLabel(next) === 'Today' ? hhmm(next) : dayLabel(next) + ' ' + hhmm(next);
        }
        e.sel = 0;
        e.selStart = 0;
        e.rowsKey = '';
        e.timeKey = '';
        renderGuide();
    }

    function otherAirings(ch, p) {
        return Epg.otherAirings(state.lineup, state.guide, ch, p, nowSec(), { isHidden: isHiddenCh, cmpNum: cmpNum });
    }

    function showProgDetails(ch, p) {
        if (!ch || !p || p.gap) { return; }
        var now = nowSec(), onNow = p.StartTime <= now && p.EndTime > now;
        var info = window.SetteeRatings && window.SetteeRatings.details ? window.SetteeRatings.details(p, null, true) : null;
        var L = [];
        var head = ch.GuideNumber + ' ' + (ch.GuideName || '') + '   ·   ' + whenLabel(p.StartTime) + '–' + hhmm(p.EndTime);
        if (onNow) { head += '   ·   ' + Math.max(1, Math.round((p.EndTime - now) / 60)) + ' min left'; }
        else if (p.StartTime > now) { head += '   ·   starts ' + inLabel(p.StartTime - now); }
        L.push(head);
        var tags = [];
        if (p.Rating) { tags.push('Rated ' + p.Rating); }
        if (p.New) { tags.push('New'); }
        if (p.Subtitled) { tags.push('Subtitled'); }
        if (p.AD) { tags.push('Audio described'); }
        if (hasReminder(ch, p)) { tags.push('Reminder set'); }
        if (tags.length) { L.push(tags.join('   ·   ')); }
        var ep = [p.Episode, p.EpisodeTitle].filter(function (x) { return x; }).join('  ·  ');
        if (ep) { L.push(''); L.push(ep); }
        var syn = p.Synopsis || (info && info.overview) || '';
        L.push('');
        L.push(syn || 'No description available.');
        if (info) {
            var bits = [];
            if (info.score) { bits.push('★ ' + info.score.toFixed(1) + ' on TMDB'); }
            if (info.year) { bits.push(String(info.year)); }
            if (info.runtime) { bits.push(info.runtime >= 60 ? Math.floor(info.runtime / 60) + ' h' + (info.runtime % 60 ? ' ' + (info.runtime % 60) + ' min' : '') : info.runtime + ' min'); }
            if (info.genres && info.genres.length) { bits.push(info.genres.join(', ')); }
            if (bits.length) { L.push(''); L.push(bits.join('   ·   ')); }
            if (info.cast && info.cast.length) { L.push('With ' + info.cast.join(', ')); }
            if (info.by && info.by.length) { L.push((info.film ? 'Directed by ' : 'Created by ') + info.by.join(', ')); }
        }
        var others = otherAirings(ch, p);
        if (others.length) {
            L.push('');
            L.push('Other airings in the guide:');
            for (var oi = 0; oi < others.length; oi++) {
                var o = others[oi], op = o.p, oc = o.ch;
                var oLine = '  ' + whenLabel(op.StartTime) + '–' + hhmm(op.EndTime) + '   ' + oc.GuideNumber + ' ' + (oc.GuideName || '');
                if (op.Episode) { oLine += '   (' + op.Episode + ')'; }
                L.push(oLine);
            }
        }
        openDialog(p.Title || 'Programme details', L.join('\n'));
        $('dialog-body').classList.add('prose');
        dialogScroll(0);
    }

    // "Tonight" runs until 4 am, and always at least 3 hours ahead.
    function buildTonight() { var t = nowSec(); return Epg.buildTonight(guideAll(t, tonightEnd(t)), t); }
    function buildGenre(id) { var t = nowSec(); return Epg.buildGenre(guideAll(t, t + GUIDE_HORIZON_S), id, t); }
    function buildTab(id) { return id === 'tonight' ? buildTonight() : id === 'genres' ? buildGenre(state.epg.genre) : buildSearch(state.epg.q); }
    function buildSearch(q) { var t = nowSec(); return Epg.buildSearch(guideAll(t, t + GUIDE_HORIZON_S, true), q, t); }

    function rememberSearch(q) {
        q = String(q || '').trim();
        if (q.length < 2) { return; }
        var lo = q.toLowerCase(), list = settings.recentSearches || [];
        var next = [q];
        for (var i = 0; i < list.length && next.length < 6; i++) {
            if (String(list[i]).toLowerCase() !== lo) { next.push(list[i]); }
        }
        settings.recentSearches = next;
        saveSettings();
    }

    function epgHasRecent() {
        var e = state.epg;
        return e.tab === 'search' && String(e.q || '').trim().length < 2 && (settings.recentSearches || []).length > 0;
    }

    function firstItem(items) {
        for (var i = 0; i < items.length; i++) { if (!items[i].head) { return i; } }
        return -1;
    }

    function epgVisible() { var ton = state.epg.tab === 'tonight'; return isGridFrame() ? (ton ? 6 : 5) : ton ? 11 : EPG.rows; }

    // Channels and Favourites list channels (the same list as the channel list, which follows);
    // the others list programmes.
    function isChTab(id) { return id === 'channels' || id === 'favs'; }

    // The next tab along, passing over Favourites while there are none.
    function guideTabStep(ti, d) {
        for (var j = ti + d; j >= 0 && j < EPG_TABS.length; j += d) {
            if (EPG_TABS[j].id === 'favs' && filterEmpty('favs')) { continue; }
            return EPG_TABS[j].id;
        }
        return null;
    }

    function setGuideTab(id) {
        var e = state.epg;
        if (e.tab === id) { return; }
        if (e.tab === 'channels') { e.chRow = e.row; e.chTop = e.top; }
        e.moved = false;
        e.tab = id;
        e.sel = 0;
        e.lastTop = null;                              // another list: no glide from the old one
        if (id === 'favs') {
            if (filterEmpty('favs')) { e.tab = 'channels'; toast('No favourites yet. Press Yellow on a channel to add it.'); renderGuide(); return; }
            if (settings.listFilter !== 'favs') { state.preFavFilter = settings.listFilter; setFilter('favs', true); }
            var fi = state.current ? indexOfGN(state.view, state.current.GuideNumber) : -1;
            e.row = Math.max(0, fi);
            e.top = Math.max(0, Math.min(e.row - 3, state.view.length - EPG.rows));
        } else if (id === 'channels') {
            if (settings.listFilter === 'favs') { setFilter(state.preFavFilter && state.preFavFilter !== 'favs' ? state.preFavFilter : 'tv', true); }
            if (e.chRow === undefined || e.chRow === null) {      // not been on Channels this time: start on this channel
                var ci = state.current ? indexOfGN(state.view, state.current.GuideNumber) : -1;
                e.chRow = Math.max(0, ci); e.chTop = Math.max(0, e.chRow - 3);
            }
            e.row = Math.min(e.chRow, state.view.length - 1);
            e.top = e.chTop || 0;
        } else {
            e.items = buildTab(id);
            e.row = Math.max(0, firstItem(e.items));
            e.top = 0;
        }
        renderGuide();
    }

    function setGenre(delta) {
        var e = state.epg, i = 0;
        for (var j = 0; j < GENRES.length; j++) { if (GENRES[j].id === e.genre) { i = j; } }
        i = Math.max(0, Math.min(GENRES.length - 1, i + delta));
        if (GENRES[i].id === e.genre) { return; }
        e.genre = GENRES[i].id;
        e.items = buildGenre(e.genre);
        e.row = Math.max(0, firstItem(e.items));
        e.top = 0;
        renderGuide();
    }

    // The guide data changed while a programme tab is open.
    function refreshGuideTab() {
        if (!isChTab(state.epg.tab)) { rebuildTab(); }
    }

    // Build a programme tab again (ended programmes drop off), staying on the same programme.
    function rebuildTab() {
        var e = state.epg, old = (e.items || [])[e.row];
        var key = old && !old.head ? old.ch.GuideNumber + '|' + old.p.StartTime : null, at = -1;
        e.items = buildTab(e.tab);
        for (var i = 0; key && i < e.items.length; i++) {
            var it = e.items[i];
            if (!it.head && it.ch.GuideNumber + '|' + it.p.StartTime === key) { at = i; break; }
        }
        if (at < 0) { e.row = Math.max(0, firstItem(e.items)); e.top = 0; return; }
        e.row = at;
        var vis = epgVisible();
        e.top = Math.max(0, Math.min(e.top, at, Math.max(0, e.items.length - vis)));
        if (at >= e.top + vis) { e.top = at - vis + 1; }
    }

    function runSearch(save) {
        var e = state.epg;
        e.q = $('epg-q').value;
        e.items = buildSearch(e.q);
        if (save && firstItem(e.items) >= 0) { rememberSearch(e.q); }
        e.row = Math.max(0, firstItem(e.items));
        e.top = 0;
        renderGuide();
    }

    // The Grid view's frame (details top left, picture top right, listings below) holds for every
    // tab, so moving along the tabs never moves the picture; only Channels and Favourites draw the grid in it.
    function isGridFrame() { return settings.guideMode === 'grid'; }
    function isGridActive() { return settings.guideMode === 'grid' && isChTab(state.epg.tab); }

    function toggleGuideMode() {
        var e = state.epg, t = nowSec();
        settings.guideMode = isGridFrame() ? 'now' : 'grid';
        saveSettings();
        e.gridStart = Math.floor((e.timeAt > t ? e.timeAt : t) / 1800) * 1800;
        e.gridAt = e.timeAt > t ? e.timeAt : t;
        e.rowsKey = '';
        e.tabsKey = '';
        var chs = isChTab(e.tab), vis = !chs ? epgVisible() : isGridActive() ? EPG.gridRows : EPG.rows, len = chs ? state.view.length : (e.items || []).length;
        e.top = Math.max(0, Math.min(e.row - Math.floor(vis / 3), Math.max(0, len - vis)));
        renderGuide();
        movePicture(null);
    }

    function gridRowProgs(ch, winStart, winEnd) {
        var list = (state.guide[ch.GuideNumber] || []), out = [], cur = winStart;
        var idx = progSearch(list, winStart);
        if (idx < 0) { idx = 0; }
        for (var i = idx; i < list.length; i++) {
            var p = list[i];
            if (p.EndTime <= winStart) { continue; }
            if (p.StartTime >= winEnd) { break; }
            if (p.StartTime > cur + 60) {
                out.push({ gap: true, Title: 'No information', StartTime: cur, EndTime: p.StartTime });
            }
            out.push(p);
            cur = Math.max(cur, p.EndTime);
        }
        if (cur < winEnd - 60) {
            out.push({ gap: true, Title: 'No information', StartTime: cur, EndTime: winEnd });
        }
        if (!out.length) {
            out.push({ gap: true, Title: 'No information', StartTime: winStart, EndTime: winEnd });
        }
        return out;
    }

    function gridFocusedProg(ch, winStart, winEnd, targetAt) {
        var progs = gridRowProgs(ch, winStart, winEnd), best = progs[0], i;
        for (i = 0; i < progs.length; i++) {
            if (progs[i].StartTime <= targetAt && progs[i].EndTime > targetAt) { return { progs: progs, idx: i, prog: progs[i] }; }
            if (Math.abs(progs[i].StartTime - targetAt) < Math.abs(best.StartTime - targetAt)) { best = progs[i]; }
        }
        var bi = progs.indexOf(best);
        return { progs: progs, idx: bi >= 0 ? bi : 0, prog: best };
    }

    function renderGuideGrid(t) {
        var e = state.epg, n = state.view.length, vis = EPG.gridRows;
        var minStart = Math.floor(t / 1800) * 1800;
        if (!e.gridStart || e.gridStart < minStart) { e.gridStart = minStart; }
        var winStart = e.gridStart, winEnd = winStart + 7200;
        if (!e.gridAt || e.gridAt < winStart || e.gridAt >= winEnd) { e.gridAt = Math.max(winStart, Math.min(winEnd - 60, t)); }
        if (e.row >= n) { e.row = Math.max(0, n - 1); }
        e.top = Math.max(0, Math.min(e.top, e.row, Math.max(0, n - vis)));
        if (e.row >= e.top + vis) { e.top = e.row - vis + 1; }

        var head = $('epg-grid-head');
        head.innerHTML = '';
        head.appendChild(node('div', 'epg-grid-day', dayLabel(winStart) + '  ·  ' + hhmm(t)));
        var slotsWrap = node('div', 'epg-grid-slots');
        for (var s = 0; s < 4; s++) {
            var st = winStart + s * 1800;
            var isNowSlot = t >= st && t < st + 1800;
            slotsWrap.appendChild(node('div', 'epg-grid-slot' + (isNowSlot ? ' now' : ''), hhmm(st)));
        }
        head.appendChild(slotsWrap);

        var body = $('epg-grid-rows');
        body.innerHTML = '';
        var frag = document.createDocumentFragment();
        var focusedCh = state.view[e.row], focusedProg = null, plate = null;
        // A new page of times or channels slides in from the side it came from (not while a key is held).
        var was = e.drawn, slide = '';
        if (was && was.tab === e.tab && !holding()) { slide = was.start !== winStart ? (winStart > was.start ? ' in-r' : ' in-l') : was.top !== e.top ? (e.top > was.top ? ' in-d' : ' in-u') : ''; }
        e.drawn = { tab: e.tab, start: winStart, top: e.top };
        body.className = 'epg-grid-rows' + slide;
        for (var r = 0; r < vis; r++) {
            var idx = e.top + r, ch = state.view[idx];
            if (!ch) { break; }
            var grow = node('div', 'epg-grow');
            var gch = node('div', 'epg-gch' + (isPlayingCh(ch) ? ' playing' : ''));
            gch.appendChild(node('span', 'n' + numSize(ch.GuideNumber), ch.GuideNumber));
            gch.appendChild(chanCell(ch));
            if (isPlayingCh(ch)) { gch.appendChild(playIcon()); }
            if (settings.favs[ch.GuideNumber] && e.tab !== 'favs') { gch.appendChild(node('span', 'fav', '★')); }
            grow.appendChild(gch);

            var cells = node('div', 'epg-gcells');
            var pick = gridFocusedProg(ch, winStart, winEnd, e.gridAt);
            var progs = pick.progs;
            if (idx === e.row) { focusedProg = pick.prog; }
            for (var pi = 0; pi < progs.length; pi++) {
                var p = progs[pi];
                var a = Math.max(winStart, p.StartTime), b = Math.min(winEnd, p.EndTime || winEnd);
                var span = b - a, onNow = p.StartTime <= t && p.EndTime > t;
                var isFoc = e.pane === 'list' && idx === e.row && pi === pick.idx;
                var cell = node('div', 'epg-gcell' + (p.gap ? ' gap' : onNow ? ' on' : '') + (isFoc ? ' focused' : ''));
                cell.style.left = ((a - winStart) / 72).toFixed(3) + '%';
                cell.style.width = 'calc(' + ((b - a) / 72).toFixed(3) + '% - 8px)';
                if (span < 600) { cell.classList.add('tiny'); }
                // The title only: its times are the header above, and spelled out beside the picture.
                if (!p.gap && hasReminder(ch, p)) { cell.appendChild(bell()); }
                if (span >= 600) { cell.appendChild(node('div', 'gt', p.gap ? 'No information' : p.Title || '')); }   // shorter: no room for a word
                if (isFoc) { plate = [a, b, r]; }
                cells.appendChild(cell);
            }
            grow.appendChild(cells);
            frag.appendChild(grow);
        }
        if (t >= winStart && t < winEnd) {              // the present, down every row
            var nl = node('div', 'epg-now');
            nl.style.left = 'calc(284px + (100% - 284px) * ' + ((t - winStart) / 7200).toFixed(5) + ')';
            frag.appendChild(nl);
            var tip = node('div', 'epg-now-tip');
            tip.style.left = nl.style.left;
            head.appendChild(tip);
        }
        body.appendChild(frag);
        if (plate) { movePlate(plate[0], plate[1], plate[2]); } else { movePlate(null); }
        e.gridProg = focusedProg;
        if (focusedCh) { renderGuideDetail(focusedCh, t, focusedProg, e.gridAt); }
        else { $('epg-detail').innerHTML = ''; }
    }

    // The theme's lamp (--lamp: "r, g, b"; none in most themes), or null.
    function themeRgb(name) {
        var m = /^\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*$/.exec(window.getComputedStyle(document.body).getPropertyValue(name) || '');
        return m ? [+m[1], +m[2], +m[3]] : null;
    }

    // The grid's highlight: one plate that glides from programme to programme, under their titles.
    // Placed from the times alone, so moving it never has to measure the page.
    function movePlate(a, b, row) {
        var pl = $('epg-plate');
        if (a === null) { pl.style.opacity = '0'; return; }
        var W = 1492, x = 284 + (a - state.epg.gridStart) / 7200 * W, w = Math.max(24, (b - a) / 7200 * W - 8);
        // Appearing, or a held key: straight there. Otherwise it glides.
        pl.classList.toggle('still', pl.style.opacity !== '1' || holding());
        pl.style.transform = 'translate(' + (x - 5).toFixed(1) + 'px,' + (row * 84 - 5) + 'px)';
        pl.style.width = (w + 10).toFixed(1) + 'px';
        pl.style.opacity = '1';
    }

    function renderGuide() {
        var e = state.epg, t = nowSec(), min = Math.floor(t / 60);
        var gridOn = isGridActive();
        var prevGrid = $('epg').classList.contains('grid-mode');
        var frameOn = isGridFrame();
        $('epg').classList.toggle('grid-mode', frameOn);
        $('epg').classList.toggle('progs', frameOn && !gridOn);
        $('epg-grid').classList.toggle('hidden', !gridOn);
        if (prevGrid !== frameOn && state.mode === 'guide') { movePicture(null); }

        // The time sits on the preview, like the TV's own clock; the tab row keeps only the tabs.
        if (e.clockKey !== min) {
            e.clockKey = min;
            var d = new Date(t * 1000), clock = $('epg-clock');
            clock.innerHTML = '';
            clock.appendChild(node('span', 'ck-t', hhmm(t)));
            clock.appendChild(node('span', 'ck-d', ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()] + ' ' + d.getDate() + ' ' +
                ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()]));
        }

        var viewT = isChTab(e.tab) ? epgViewTime(t) : t;
        var tabsKey = e.tab + '|' + e.pane + '|' + (frameOn ? 'G' : 'N');
        if (e.tabsKey !== tabsKey) {
            e.tabsKey = tabsKey;
            var tabs = $('epg-tabs');
            tabs.innerHTML = '';
            for (var ti = 0; ti < EPG_TABS.length; ti++) {
                if (EPG_TABS[ti].id === 'search') { continue; }      // drawn as the search pill instead
                var cur = EPG_TABS[ti].id === e.tab;
                tabs.appendChild(node('span', 'tab' + (cur ? ' cur' : '') + (cur && e.pane === 'tabs' ? ' focused' : ''), EPG_TABS[ti].label));
            }
            var vbtn = $('epg-view-btn');
            vbtn.className = 'epg-view-btn' + (frameOn ? ' cur' : '') + (e.pane === 'viewbtn' ? ' focused' : '');
            vbtn.textContent = frameOn ? '\u2630 Now' : '\u229E Grid';
            // Search: a pill at the end of the tab row, reached with Right from any tab.
            var find = $('epg-find'), inSearch = e.tab === 'search';
            find.className = 'epg-find' + (inSearch ? ' cur' : '') + (inSearch && e.pane === 'tabs' ? ' focused' : '');
            if (!find.firstChild) { find.innerHTML = SEARCH_SVG + '<span>Search</span>'; }
        }
        var tsBox = $('epg-times');
        tsBox.classList.toggle('hidden', !isChTab(e.tab) || gridOn);
        if (isChTab(e.tab) && !gridOn) {
            var slots = epgTimeSlots(t), activeSlot = 0;
            if (viewT > t) {
                for (var si = 1; si < slots.length; si++) {
                    if (Math.abs(slots[si].t - viewT) < 900) { activeSlot = si; break; }
                }
            }
            var timeKey = activeSlot + '|' + (viewT > t ? Math.floor(viewT / 60) : 0) + '|' + (e.pane === 'time' ? '1' : '0') + '|' + Math.floor(t / 300);
            if (e.timeKey !== timeKey) {
                e.timeKey = timeKey;
                var tStrip = $('epg-time-strip');
                tStrip.innerHTML = '';
                for (var sj = 0; sj < slots.length; sj++) {
                    var onT = sj === activeSlot;
                    var lbl = sj === 0 ? 'Now' : (slots[sj].shortLabel || slots[sj].label);
                    tStrip.appendChild(node('span', 'chip' + (onT ? ' cur' : '') + (onT && e.pane === 'time' ? ' focused' : ''), lbl));
                }
            }
        } else { e.timeKey = ''; }
        var sf = $('epg-search');
        sf.classList.toggle('hidden', e.tab !== 'search');
        sf.classList.toggle('focused', e.tab === 'search' && e.pane === 'field');
        var rc = $('epg-recent'), showRecent = epgHasRecent();
        rc.classList.toggle('hidden', !showRecent);
        if (showRecent) {
            var rList = settings.recentSearches || [];
            e.recentIdx = Math.max(0, Math.min(rList.length - 1, e.recentIdx || 0));
            rc.innerHTML = '';
            rc.appendChild(node('span', 'epg-recent-lbl', 'Recent:'));
            for (var ri = 0; ri < rList.length; ri++) {
                rc.appendChild(node('span', 'chip' + (e.pane === 'recent' && ri === e.recentIdx ? ' focused' : ''), rList[ri]));
            }
        }
        var gs = $('epg-genres');
        gs.classList.toggle('hidden', e.tab !== 'genres');
        if (e.tab === 'genres') {
            var genreKey = e.genre + '|' + (e.pane === 'field' ? '1' : '0');
            if (e.genreKey !== genreKey) {
                e.genreKey = genreKey;
                var strip = $('epg-genre-strip');
                strip.innerHTML = '';
                var curEl = null;
                for (var gi = 0; gi < GENRES.length; gi++) {
                    var on = GENRES[gi].id === e.genre;
                    var chip = node('span', 'chip' + (on ? ' cur' : '') + (on && e.pane === 'field' ? ' focused' : ''), GENRES[gi].label);
                    if (on) { curEl = chip; }
                    strip.appendChild(chip);
                }
                // Keep the chosen chip in view (the strip is wider than the list).
                var x = 0;
                if (curEl) {
                    var left = curEl.offsetLeft, right = left + curEl.offsetWidth, w = gs.clientWidth || 856;
                    x = Math.max(0, Math.min(right - w + 60, left - 60));
                    x = Math.min(x, Math.max(0, strip.scrollWidth - w));
                }
                strip.style.transform = 'translateX(' + (-x) + 'px)';
                gs.classList.toggle('more-l', x > 0);                                  // fade the edges hiding chips
                gs.classList.toggle('more-r', strip.scrollWidth - x > (gs.clientWidth || 856) - 20);
            }
        } else { e.genreKey = ''; }

        var rows = $('epg-rows');
        if (!isChTab(e.tab)) { e.lastTop = null; e.rowsKey = ''; }
        if (gridOn) { renderGuideGrid(t); }
        else if (isChTab(e.tab)) { renderChannelRows(rows, t); }
        else { rows.innerHTML = ''; rows.classList.remove('glide', 'more-t', 'more-b'); renderProgRows(rows, t); }
        $('epg-novideo').classList.toggle('hidden', !!state.current);
        startMarquee($('epg'), '.epg-row.focused .tt, .epg-row.focused .sub2, .epg-gcell.focused .gt, .d-title');
    }

    // Channel name cell: the logo, or the name if there's none (or it fails to load).
    function chanCell(ch) {
        var box = node('span', 'nm'), src = state.logos[ch.GuideNumber], name = ch.GuideName || '';
        if (src) { box.appendChild(logoTile(src, function () { box.textContent = name; })); }
        else { box.textContent = name; }
        return box;
    }

    function rowClass(here) {
        var e = state.epg;
        return here ? (e.pane === 'list' ? ' focused' : ' active') : '';
    }

    function renderChannelRows(rows, t) {
        var e = state.epg, n = state.view.length, RH = 78;
        var viewT = epgViewTime(t), shifted = viewT > t;
        if (e.row >= n) { e.row = Math.max(0, n - 1); }
        e.top = Math.max(0, Math.min(e.top, e.row, n - EPG.rows));          // the focused row always in view
        if (e.row >= e.top + EPG.rows) { e.top = e.row - EPG.rows + 1; }
        var curGN = state.current && !state.failed ? state.current.GuideNumber : '';
        var rowsKey = e.tab + '|' + e.top + '|' + Math.floor(t / 60) + '|' + Math.floor(viewT / 60) + '|' + curGN + '|' + (state.guideFetchedAt || 0) + '|' + (state.guideRev || 0);
        var lastVis = Math.min(n, e.top + EPG.rows) - 1;
        // Same window & data: only move the focus/active class instead of rebuilding all 13 rows and logos.
        if (e.rowsKey === rowsKey && rows.firstChild && rows.firstChild.className === 'epg-rows-in') {
            var kids = rows.firstChild.children;
            var prevEl = e.renderedRow !== undefined ? kids[e.renderedRow - e.top + 1] : null;
            if (prevEl) { prevEl.classList.remove('focused', 'active'); }
            var nextEl = kids[e.row - e.top + 1];
            if (nextEl) { nextEl.classList.add(e.pane === 'list' ? 'focused' : 'active'); }
            e.renderedRow = e.row;
            rows.classList.toggle('more-t', e.top > 0 && e.row > e.top);
            rows.classList.toggle('more-b', lastVis < n - 1 && e.row < lastVis);
            renderGuideDetail(state.view[e.row], t, null, viewT);
            return;
        }
        e.rowsKey = rowsKey;
        e.renderedRow = e.row;
        rows.innerHTML = '';
        rows.classList.remove('glide', 'more-t', 'more-b');
        // One spare row above and below the eleven: when the list moves by a row, it glides there
        // from where it was instead of jumping. Bigger moves (pages, a fast hold) just jump.
        rows.classList.add('glide');
        var inner = node('div', 'epg-rows-in');
        var frag = document.createDocumentFragment();
        for (var r = -1; r <= EPG.rows; r++) {
            var idx = e.top + r, ch = state.view[idx];
            if (!ch) { if (r < 0) { frag.appendChild(node('div', 'epg-row')); continue; } break; }   // keeps the spare row's place
            var row = node('div', 'epg-row' + rowClass(idx === e.row) + (isPlayingCh(ch) ? ' playing' : ''));
            row.appendChild(node('span', 'n' + numSize(ch.GuideNumber), ch.GuideNumber));
            row.appendChild(chanCell(ch));
            var p = guideProgAt(ch.GuideNumber, viewT);
            var info = node('div', 'now');
            var line = node('div', 'line' + (p.gap ? ' gap' : ''));
            if (!p.gap && shifted) { line.appendChild(node('span', 'at', hhmm(p.StartTime))); }
            if (!p.gap && !p.Rating && window.SetteeRatings) { window.SetteeRatings.want(p, false); }
            if (!p.gap && p.Rating) { line.appendChild(ratingBadge(p.Rating, true)); }
            line.appendChild(node('span', 'tt', p.Title || ''));
            info.appendChild(line);
            if (!p.gap && p.StartTime <= t && p.EndTime > t) { var bar = node('div', 'bar'), f = node('div'); f.style.width = progPct(p, t) + '%'; bar.appendChild(f); info.appendChild(bar); }
            row.appendChild(info);
            if (isPlayingCh(ch)) { row.appendChild(playIcon()); }
            if (settings.favs[ch.GuideNumber]) { row.appendChild(node('span', 'fav', '★')); }
            frag.appendChild(row);
        }
        inner.appendChild(frag);
        rows.appendChild(inner);
        var d = e.lastTop === null || e.lastTop === undefined ? 0 : e.top - e.lastTop;
        e.lastTop = e.top;
        inner.style.transform = 'translateY(' + (-RH + (Math.abs(d) === 1 ? d * RH : 0)) + 'px)';
        if (Math.abs(d) === 1) {
            void inner.offsetHeight;                          // start from the old place...
            inner.style.transition = 'transform ' + (holding() ? '.09s linear' : '.18s cubic-bezier(.25, .8, .25, 1)');
            inner.style.transform = 'translateY(' + (-RH) + 'px)';   // ...and glide to the new
        }
        rows.classList.toggle('more-t', e.top > 0 && e.row > e.top);
        rows.classList.toggle('more-b', lastVis < n - 1 && e.row < lastVis);
        renderGuideDetail(state.view[e.row], t, null, viewT);
    }

    function renderProgRows(rows, t) {
        var e = state.epg, items = e.items || [], vis = epgVisible();
        if (firstItem(items) < 0) {
            var msg = state.guideBusy ? 'Loading the guide…' : !state.guideSource ? (state.guideError || 'Guide not loaded yet.') :
                e.tab === 'tonight' ? 'Nothing to pick out for tonight.' :
                e.tab === 'genres' ? 'Nothing in ' + genreOf(e.genre).label.toLowerCase() + ' in the guide right now. Press ▲ and pick another genre.' :
                String(e.q || '').trim().length < 2 ? 'Press OK on the box above and type part of a programme name.' :
                'Nothing in the guide matches “' + String(e.q).trim() + '”.';
            rows.appendChild(node('div', 'epg-empty', msg));
            $('epg-detail').innerHTML = '';
            return;
        }
        var frag = document.createDocumentFragment();
        for (var r = 0; r < vis; r++) {
            var idx = e.top + r, it = items[idx];
            if (!it) { break; }
            if (it.head) { frag.appendChild(node('div', 'epg-sec', it.head)); continue; }
            var p = it.p, on = p.StartTime <= t;
            var row = node('div', 'epg-row prog' + rowClass(idx === e.row) + (on && isPlayingCh(it.ch) ? ' playing' : ''));
            row.appendChild(node('span', 'n' + (on ? ' on' : ''), on ? 'Now' : hhmm(p.StartTime)));
            row.appendChild(chanCell(it.ch));
            var info = node('div', 'now');
            var line = node('div', 'line');
            if (!p.Rating && window.SetteeRatings) { window.SetteeRatings.want(p, false); }
            if (p.Rating) { line.appendChild(ratingBadge(p.Rating, true)); }
            line.appendChild(node('span', 'tt', p.Title || ''));
            info.appendChild(line);
            var sub = [p.Episode, p.EpisodeTitle].filter(function (x) { return x; }).join('  ·  ') ||
                (p.Year ? String(p.Year) : '') || (p.Categories && p.Categories[0]) || '';
            info.appendChild(node('div', 'sub2', (it.ch.GuideName || '') + (isRadio(it.ch) ? '  ·  Radio' : '') + (sub ? '  ·  ' + sub : '')));
            row.appendChild(info);
            if (hasReminder(it.ch, p)) { row.appendChild(bell()); }
            frag.appendChild(row);
        }
        rows.appendChild(frag);
        var lastP = Math.min(items.length, e.top + vis) - 1;
        rows.classList.toggle('more-t', e.top > 0 && e.row > e.top + 1);
        rows.classList.toggle('more-b', lastP < items.length - 1 && e.row < lastP);
        var cur = items[e.row];
        if (cur && !cur.head) { renderGuideDetail(cur.ch, t, cur.p); } else { $('epg-detail').innerHTML = ''; }
    }

    // Right pane: a programme of the highlighted channel, then its schedule. On the Channels tab
    // the programme is the schedule's selection; on the other tabs it's the one picked in the list.
    // One shared callback, so a lookup waited on by many redraws redraws once.
    function guideDetailsArrived() { if (state.mode === 'guide') { renderGuideSoon(); } }

    function renderGuideDetail(ch, t, fixedP, viewT) {
        var e = state.epg, box = $('epg-detail');
        box.innerHTML = '';
        if (!ch) { return; }
        var baseT = viewT || t;
        var items, p;
        if (fixedP) {
            items = scheduleFor(ch.GuideNumber, Math.max(t, fixedP.StartTime), 13).slice(1);
            p = fixedP;
        } else {
            items = scheduleFor(ch.GuideNumber, baseT, 60);
            // Stay on the same programme when the one before it ends.
            if (e.schedGN === ch.GuideNumber && e.selStart) {
                for (var si = 0; si < items.length; si++) { if (items[si].StartTime === e.selStart) { e.sel = si; break; } }
            }
            if (e.sel >= items.length) { e.sel = items.length - 1; }
            p = items[e.sel];
            e.sched = items;                                  // what OK and Up/Down act on
            e.schedGN = ch.GuideNumber;
            e.selStart = e.sel > 0 ? p.StartTime : 0;
        }
        var onNow = !p.gap && p.StartTime <= t && p.EndTime > t;
        // Cached details (and rating) synchronously; uncached fetches wait until focus settles.
        clearTimeout(state.detailTimer);
        var info = !p.gap && window.SetteeRatings && window.SetteeRatings.details ?
            window.SetteeRatings.details(p, null, true) : false;
        if (!p.gap && window.SetteeRatings) {
            if (info === null) {
                state.detailTimer = setTimeout(function () {
                    if (state.mode === 'guide') { window.SetteeRatings.details(p, guideDetailsArrived); }
                }, 300);
            } else if (!p.Rating) {
                window.SetteeRatings.want(p, true);
            }
        }

        var chHead = node('div', 'd-ch');
        chHead.appendChild(node('span', null, ch.GuideNumber + '  ' + (ch.GuideName || '')));
        if (onNow && (/^live\b/i.test(p.Title || '') || hasCat(p, SPORT_RE) || hasCat(p, /^news/i))) {
            chHead.appendChild(node('span', 'd-live', '● LIVE'));
        }
        box.appendChild(chHead);
        box.appendChild(node('div', 'd-title', p.gap ? 'No information' : (p.Title || '')));
        var meta = node('div', 'd-meta');
        if (!p.gap) {
            meta.appendChild(node('span', null, whenLabel(p.StartTime) + '–' + hhmm(p.EndTime) + '   ·   ' +
                (onNow ? Math.max(1, Math.round((p.EndTime - t) / 60)) + ' min left' : 'starts ' + inLabel(p.StartTime - t))));
            if (p.Rating) { meta.appendChild(ratingBadge(p.Rating)); }
            if (hasReminder(ch, p)) { var rb = node('span', 'tag rem'); rb.appendChild(bell()); rb.appendChild(document.createTextNode('Reminder')); meta.appendChild(rb); }
            var tags = [];                                  // the genre is left out: the card has enough to read
            if (p.New) { tags.push({ t: 'New', c: 'tag new' }); }
            if (p.Subtitled) { tags.push({ t: 'S', c: 'tag' }); }
            if (p.AD) { tags.push({ t: 'AD', c: 'tag' }); }
            for (var i = 0; i < tags.length; i++) { meta.appendChild(node('span', tags[i].c, tags[i].t)); }
        }
        box.appendChild(meta);
        if (onNow && p.EndTime > p.StartTime) {
            var dProg = node('div', 'd-prog'), dFill = node('div');
            dFill.style.width = progPct(p, t) + '%';
            dProg.appendChild(dFill);
            box.appendChild(dProg);
        }
        var desc = node('div', 'd-desc');
        if (p.gap) {
            desc.textContent = state.guideBusy ? 'Loading the guide…' :
                (state.guideError || (state.guideSource ? 'No listings for this time.' : 'Guide not loaded yet.'));
        } else {
            var ep = [p.Episode, p.EpisodeTitle].filter(function (x) { return x; }).join('  ·  ');
            if (ep) { desc.appendChild(node('span', 'ep', ep)); }
            if (p.Synopsis) { desc.appendChild(document.createTextNode(p.Synopsis)); }
        }
        // Film or series details from TMDB (with a key): poster, score, length, genres, cast.
        if (info) {
            if (!p.Synopsis && info.overview) { desc.appendChild(document.createTextNode(info.overview)); }
            var rich = node('div', 'd-rich'), facts = node('div', 'd-facts');
            if (info.poster) {
                var im = node('img', 'd-poster');
                im.alt = '';
                im.onerror = function () { if (im.parentNode) { im.parentNode.removeChild(im); } };
                im.src = info.poster;
                rich.appendChild(im);
            }
            var f1 = node('div', 'd-f1');
            if (info.score) { f1.appendChild(node('span', 'score', '★ ' + info.score.toFixed(1))); }
            var bits = [];
            if (info.year && !/\b(19|20)\d\d\b/.test(p.Title || '')) { bits.push(String(info.year)); }
            if (info.runtime) { bits.push(info.runtime >= 60 ? Math.floor(info.runtime / 60) + ' h' + (info.runtime % 60 ? ' ' + info.runtime % 60 + ' min' : '') : info.runtime + ' min'); }
            if (info.genres && info.genres.length) { bits.push(info.genres.join(', ')); }
            if (bits.length) { f1.appendChild(document.createTextNode(bits.join('   ·   '))); }
            facts.appendChild(f1);
            facts.appendChild(desc);
            var who = [];
            if (info.cast && info.cast.length) { who.push('With ' + info.cast.join(', ')); }
            if (info.by && info.by.length) { who.push((info.film ? 'Directed by ' : 'Created by ') + info.by.join(', ')); }
            if (who.length) { facts.appendChild(node('div', 'd-who', who.join('.   '))); }
            rich.appendChild(facts);
            box.appendChild(rich);
        } else {
            box.appendChild(desc);
        }

        // Schedule as a timeline: a dot per programme on a rail, the rail filling as the one on
        // now runs. What OK and the arrows do here sits at its top right.
        var sh = node('div', 'd-sched-h');
        var hints = node('span', 'd-hints');
        function hint(key, text) { var s = node('span', 'd-hint'); s.appendChild(node('b', 'k arrow', key)); s.appendChild(document.createTextNode(text)); hints.appendChild(s); }
        var acting = fixedP ? e.pane === 'list' : (e.pane === 'sched' || (e.pane === 'list' && baseT > t));
        if (acting && !p.gap && p.StartTime > t) { hint('OK', hasReminder(ch, p) ? 'Cancel reminder' : 'Remind me'); }
        else if (acting && onNow) { hint('OK', 'Watch'); }
        if (!p.gap && (e.pane === 'list' || e.pane === 'sched')) { hint('⏯', 'Details'); }
        if (!fixedP && e.pane === 'list') { hint('◀', 'Time'); }
        if (!fixedP) { hint(e.pane === 'sched' ? '◀' : '▶', e.pane === 'sched' ? 'Channels' : 'Later'); }
        sh.appendChild(hints);
        box.appendChild(sh);

        // Schedule: as many programmes as fit under the details (more when the synopsis is
        // short), in a window that keeps the selection in view.
        var list = node('div', 'd-sched');
        box.appendChild(list);
        var fit = Math.floor((list.clientHeight - 6) / 42) || EPG.sched;   // 42 = one row (.si), 6 = top padding
        var nS = Math.max(1, Math.min(12, fit));
        var first = fixedP ? 0 : Math.max(0, Math.min(e.sel - (nS > 1 ? 1 : 0), items.length - nS));   // the selection always drawn
        var last = Math.min(items.length, first + nS);
        for (var k = first; k < last; k++) {
            var q = items[k], qNow = !q.gap && q.StartTime <= t && q.EndTime > t;
            var it = node('div', 'si' + (!fixedP && e.pane === 'sched' && k === e.sel ? ' focused' : '') + (q.gap ? ' gap' : '') + (qNow ? ' now' : ''));
            var dot = node('span', 'tl');                    // the dot, and the rail down to the next one
            if (k < last - 1) {
                var rail = node('i', 'rail');
                if (qNow) { var fill = node('b'); fill.style.height = progPct(q, t) + '%'; rail.appendChild(fill); }
                dot.appendChild(rail);
            }
            it.appendChild(dot);
            it.appendChild(node('span', 'st', qNow ? 'Now' : whenLabel(q.StartTime)));
            it.appendChild(node('span', 'sn', q.Title || ''));
            if (hasReminder(ch, q)) { it.appendChild(bell()); }
            if (!q.gap && !q.Rating && window.SetteeRatings) { window.SetteeRatings.want(q, false); }
            list.appendChild(it);
        }
        list.style.flex = '0 0 ' + ((last - first) * 42 + 6) + 'px';   // just its rows: the fade lands on the last one
        var selK = !fixedP && e.pane === 'sched' ? e.sel : -1;
        list.classList.toggle('more-t', first > 0 && selK !== first);
        list.classList.toggle('more-b', last < items.length && selK !== last - 1);
    }

    // Age rating badge, coloured like UK film certificates (US TV/film ratings mapped to the nearest).
    function ratingBadge(v, small) {
        return node('span', 'rating' + (small ? ' small' : ''), String(v).trim().toUpperCase());
    }

    function epgMoveRow(delta, soon) {
        var e = state.epg, n = state.view.length, vis = isGridActive() ? EPG.gridRows : EPG.rows;
        if (!n) { return; }
        e.row = Math.max(0, Math.min(n - 1, e.row + delta));
        if (e.row < e.top) { e.top = e.row; }
        if (e.row >= e.top + vis) { e.top = e.row - vis + 1; }
        e.sel = 0;
        e.moved = true;
        if (soon) { renderGuideSoon(); } else { renderGuide(); }
    }

    function gridStepTime(dir) {
        var g = state.epg, t = nowSec(), minStart = Math.floor(t / 1800) * 1800;
        var maxStart = minStart + GUIDE_HORIZON_S - 7200;
        var winStart = g.gridStart || minStart, winEnd = winStart + 7200;
        var ch = state.view[g.row];
        if (!ch) { return; }
        var pick = gridFocusedProg(ch, winStart, winEnd, g.gridAt || t);
        var nextIdx = pick.idx + dir;
        if (nextIdx >= 0 && nextIdx < pick.progs.length) {
            g.gridAt = Math.max(winStart, pick.progs[nextIdx].StartTime + 60);
            renderGuide();
            return;
        }
        var ns = Math.max(minStart, Math.min(maxStart, winStart + dir * 1800));
        if (ns === winStart) { return; }
        g.gridStart = ns;
        g.gridAt = dir > 0 ? Math.max(ns, Math.min(ns + 7140, (pick.prog.EndTime || winEnd) + 60)) : Math.max(ns, winStart - 60);
        renderGuide();
    }

    // Back after scrolling: to the top of the list first (as TV apps do); Back again closes.
    function epgToTop() {
        var e = state.epg;
        e.row = isChTab(e.tab) ? 0 : Math.max(0, firstItem(e.items || []));
        e.top = 0;
        e.sel = 0;
        e.moved = false;
        renderGuide();
    }

    // While a key is held the remote repeats faster than the guide can be drawn: draw once a frame.
    var guideFrame = 0;
    function renderGuideSoon() {
        if (guideFrame) { return; }
        var raf = window.requestAnimationFrame || function (f) { return setTimeout(f, 16); };
        guideFrame = raf(function () { guideFrame = 0; if (state.mode === 'guide') { renderGuide(); } });
    }

    // Programme tabs: move over |delta| programmes (skipping section headings). False at the end.
    function epgMoveItem(delta) {
        var e = state.epg, items = e.items || [], step = delta > 0 ? 1 : -1, target = e.row, moved = 0;
        for (var k = e.row + step; k >= 0 && k < items.length && moved < Math.abs(delta); k += step) {
            if (!items[k].head) { target = k; moved++; }
        }
        if (target === e.row) { return false; }
        e.row = target;
        e.moved = true;
        var vis = epgVisible(), topNeeded = items[e.row - 1] && items[e.row - 1].head ? e.row - 1 : e.row;   // keep its heading in view
        if (firstItem(items) === e.row) { topNeeded = 0; }
        if (topNeeded < e.top) { e.top = topNeeded; }
        if (e.row >= e.top + vis) { e.top = e.row - vis + 1; }
        renderGuide();
        return true;
    }

    function epgMoveSel(delta) {
        var e = state.epg, ch = state.view[e.row];
        if (!ch) { return; }
        var list = e.schedGN === ch.GuideNumber && e.sched ? e.sched : scheduleFor(ch.GuideNumber, epgViewTime(nowSec()), 60);
        e.sel = Math.max(0, Math.min(list.length - 1, e.sel + delta));
        e.selStart = e.sel > 0 ? list[e.sel].StartTime : 0;
        renderGuide();
    }

    function epgPane(pane) {
        var e = state.epg;
        e.pane = pane;
        e.sel = 0;                             // start at what's on now
        e.selStart = 0;
        renderGuide();
    }

    function epgHasItems() { var e = state.epg; return isChTab(e.tab) ? state.view.length > 0 : firstItem(e.items || []) >= 0; }

    // Down from the tabs: into the time strip, genre strip, search box, or list/grid.
    function epgEnterBody(skipTime) {
        var e = state.epg;
        if (isChTab(e.tab) && !isGridActive() && !skipTime) { epgPane('time'); }
        else if (e.tab === 'search' || e.tab === 'genres') { epgPane('field'); }
        else if (epgHasItems()) { epgPane('list'); }
    }

    // OK on a programme: watch it if it's on, set or remove a reminder if it's later.
    function epgActOn(ch, p) {
        var t = nowSec();
        if (!ch) { return; }
        if (p && !p.gap && p.StartTime > t) { toggleReminder(ch, p); renderGuide(); return; }
        if (p && p.gap && p.StartTime > t) { return; }   // a later slot with no listing: nothing to do
        closeGuide();
        if (!isPlayingCh(ch)) { tune(ch); }
        state.focus = Math.max(0, indexOfGN(state.view, ch.GuideNumber));
        closePanel();
    }

    function onGuideKey(e) {
        var g = state.epg, k = e.keyCode, inp = $('epg-q'), gridOn = isGridActive();
        if (document.activeElement === inp) {              // typing a search: the TV's keyboard has the keys
            if (k === KEY.IME_DONE || k === KEY.ENTER) {
                inp.blur(); runSearch(true);
                if (epgHasItems()) { epgPane('list'); }
                e.preventDefault();
            } else if (k === KEY.IME_CANCEL || k === KEY.RETURN || k === KEY.ESC) { inp.blur(); e.preventDefault(); }
            return;
        }
        var progTab = !isChTab(g.tab), it = progTab ? (g.items || [])[g.row] : null;
        var ti = 0;
        for (var i = 0; i < EPG_TABS.length; i++) { if (EPG_TABS[i].id === g.tab) { ti = i; } }
        switch (k) {
            case KEY.UP:
                if (g.pane === 'sched') { epgMoveSel(-1); }
                else if (g.pane === 'recent') { epgPane('field'); }
                else if (g.pane === 'field' || g.pane === 'time') { epgPane('tabs'); }
                else if (g.pane === 'list') {
                    var stU = holdStep(e), heldU = !!e.repeat;
                    if (progTab) { if (!epgMoveItem(-stU) && !heldU) { g.top = 0; epgPane(g.tab === 'tonight' ? 'tabs' : 'field'); } }
                    else if (g.row === 0) { if (!heldU) { epgPane(gridOn ? 'tabs' : 'time'); } }
                    else { epgMoveRow(-stU, holding()); }
                }
                break;
            case KEY.DOWN:
                if (g.pane === 'tabs' || g.pane === 'viewbtn') { epgEnterBody(false); }
                else if (g.pane === 'time') { if (epgHasItems()) { epgPane('list'); } }
                else if (g.pane === 'field') {
                    if (epgHasItems()) { epgPane('list'); }
                    else if (epgHasRecent()) { g.recentIdx = 0; epgPane('recent'); }
                }
                else if (g.pane === 'recent') { if (epgHasItems()) { epgPane('list'); } }
                else if (g.pane === 'sched') { epgMoveSel(1); }
                else { var stD = holdStep(e); if (progTab) { epgMoveItem(stD); } else { epgMoveRow(stD, holding()); } }
                break;
            case KEY.CH_UP: case KEY.PAGE_UP:
                if (!epgHasItems()) { break; }
                g.pane = 'list';
                if (progTab) { if (!epgMoveItem(-epgVisible())) { renderGuide(); } } else { epgMoveRow(-(gridOn ? EPG.gridRows : EPG.rows)); }
                break;
            case KEY.CH_DOWN: case KEY.PAGE_DOWN:
                if (!epgHasItems()) { break; }
                g.pane = 'list';
                if (progTab) { if (!epgMoveItem(epgVisible())) { renderGuide(); } } else { epgMoveRow(gridOn ? EPG.gridRows : EPG.rows); }
                break;
            case KEY.RIGHT:
                if (g.pane === 'viewbtn') { setGuideTab('search'); epgPane('tabs'); }
                else if (g.pane === 'tabs') {
                    var tn = guideTabStep(ti, 1);
                    if (tn === 'search') { epgPane('viewbtn'); }
                    else if (tn) { setGuideTab(tn); }
                }
                else if (g.pane === 'time') { stepGuideTime(1); }
                else if (g.pane === 'recent') { g.recentIdx = Math.min((settings.recentSearches || []).length - 1, (g.recentIdx || 0) + 1); renderGuide(); }
                else if (g.pane === 'field' && g.tab === 'genres') { setGenre(1); }
                else if (g.pane === 'sched') { epgMoveSel(1); }
                else if (g.pane === 'list' && gridOn) { gridStepTime(1); }
                else if (g.pane === 'list' && !progTab) { epgPane('sched'); }
                break;
            case KEY.LEFT:
                if (g.pane === 'viewbtn') { if (g.tab === 'search') { setGuideTab('genres'); } epgPane('tabs'); }
                else if (g.pane === 'tabs') {
                    if (g.tab === 'search') { epgPane('viewbtn'); }
                    else { var tp = guideTabStep(ti, -1); if (tp) { setGuideTab(tp); } }
                }
                else if (g.pane === 'time') { stepGuideTime(-1); }
                else if (g.pane === 'recent') { g.recentIdx = Math.max(0, (g.recentIdx || 0) - 1); renderGuide(); }
                else if (g.pane === 'field' && g.tab === 'genres') { setGenre(-1); }
                else if (g.pane === 'sched') { epgPane('list'); }
                else if (g.pane === 'list' && gridOn) { gridStepTime(-1); }
                else if (g.pane === 'list' && !progTab) { epgPane('time'); }
                break;
            case KEY.FF: case KEY.REWIND:
                if (gridOn) {
                    var nowF = nowSec(), minS = Math.floor(nowF / 1800) * 1800;
                    var nextS = Math.max(minS, Math.min(minS + GUIDE_HORIZON_S - 7200, (g.gridStart || minS) + (k === KEY.FF ? 3600 : -3600)));
                    g.gridStart = nextS; g.gridAt = nextS; renderGuide();
                } else if (!progTab) { shiftGuideTime(k === KEY.FF ? 1800 : -1800); }
                break;
            case KEY.BLUE:
                toggleGuideMode();
                break;
            case KEY.INFO: case KEY.PLAY_PAUSE: case KEY.PLAY:
                if (progTab) { if (it && !it.head) { showProgDetails(it.ch, it.p); } }
                else if (g.pane === 'list' || g.pane === 'sched') {
                    var dch = state.view[g.row];
                    if (dch) {
                        var dp = gridOn ? g.gridProg : (g.pane === 'sched' ?
                            (g.schedGN === dch.GuideNumber && g.sched ? g.sched : scheduleFor(dch.GuideNumber, epgViewTime(nowSec()), 60))[g.sel] :
                            guideProgAt(dch.GuideNumber, epgViewTime(nowSec())));
                        showProgDetails(dch, dp);
                    }
                }
                break;
            case KEY.RETURN: case KEY.ESC: case KEY.BACKSPACE:
                if (g.pane === 'sched') { epgPane('list'); }
                else if (g.pane === 'viewbtn') { epgPane('list'); }
                else if (g.pane === 'recent') { epgPane('field'); }
                else if (g.pane === 'time') {
                    if (g.timeAt > nowSec()) { g.timeAt = 0; g.timeLabel = ''; g.rowsKey = ''; }
                    epgPane('list');
                }
                else if (gridOn && g.gridStart > Math.floor(nowSec() / 1800) * 1800) {
                    var tNow = nowSec();
                    g.gridStart = Math.floor(tNow / 1800) * 1800;
                    g.gridAt = tNow;
                    renderGuide();
                }
                else if (g.pane === 'list' && g.moved && g.row > (progTab ? firstItem(g.items || []) : 0)) { epgToTop(); }
                else { closeGuide(); }
                break;
            case KEY.GUIDE:
                closeGuide(); break;
            case KEY.ENTER:
                if (g.pane === 'viewbtn') { toggleGuideMode(); }
                else if (g.pane === 'tabs') { epgEnterBody(true); }
                else if (g.pane === 'time') { if (epgHasItems()) { epgPane('list'); } }
                else if (g.pane === 'recent') {
                    var rq = (settings.recentSearches || [])[g.recentIdx];
                    if (rq) {
                        inp.value = rq;
                        runSearch(true);
                        if (epgHasItems()) { epgPane('list'); } else { epgPane('field'); }
                    }
                }
                else if (g.pane === 'field') { if (g.tab === 'genres') { if (epgHasItems()) { epgPane('list'); } } else { inp.focus(); } }
                else if (progTab) { if (it && !it.head) { epgActOn(it.ch, it.p); } }
                else if (gridOn) { epgActOn(state.view[g.row], g.gridProg); }
                else if (g.pane === 'sched') { var sch = state.view[g.row]; epgActOn(sch, (g.schedGN === sch.GuideNumber && g.sched ? g.sched : scheduleFor(sch.GuideNumber, epgViewTime(nowSec()), 60))[g.sel]); }
                else {
                    var lch = state.view[g.row], nowT = nowSec(), vT = epgViewTime(nowT);
                    epgActOn(lch, vT > nowT && lch ? guideProgAt(lch.GuideNumber, vT) : null);
                }
                break;
            case KEY.YELLOW:
                var c2 = progTab ? (it && it.ch) : state.view[g.row];
                if (c2) { setFavourite(c2, !settings.favs[c2.GuideNumber]); renderGuide(); }
                break;
            case KEY.EXIT:
                exitApp(); break;
            default: return;
        }
        e.preventDefault();
    }

    // ------------------------------------------------------------------
    // Second picture: picture-in-picture, or side by side (left: this channel, right: the other).
    // Samsung's in-app multiview (Tizen 7.0, 2023 TVs on): a second AVPlay instance on the TV's
    // secondary video decoder. It plays through the rewind service's second, live-only session so
    // its Freeview subtitles can be shown too; the picture without sound gets subtitles.
    // Uses the tuner's other tuner.
    // ------------------------------------------------------------------
    var Dual = window.SetteeDual;
    var PIP_CORNERS = Dual.PIP_CORNERS, PIP_CORNER_LABELS = Dual.PIP_CORNER_LABELS;
    var SPLIT_L = Dual.SPLIT_L, SPLIT_R = Dual.SPLIT_R;
    function pipRect() { return Dual.pipRect(settings.pipCorner, settings.pipSize); }
    var sideRect = Dual.sideRect, otherSide = Dual.otherSide;

    function cyclePipCorner() {
        var i = PIP_CORNERS.indexOf(settings.pipCorner);
        settings.pipCorner = PIP_CORNERS[(i + 1) % PIP_CORNERS.length];
        saveSettings();
        placeSub();
        renderDualTags(true);
    }

    function togglePipSize() {
        settings.pipSize = settings.pipSize === 'large' ? 'standard' : 'large';
        saveSettings();
        placeSub();
        renderDualTags(true);
    }

    var DualCoord = Dual.createCoordinator({
        getDual: function () { return state.dual; },
        getPlayToken: function () { return state.playToken; },
        isMainPlaying: function () { return !!(state.ts.lastSwitch && state.ts.lastSwitch.playing); },
        reopenSub: function (d) { reopenSub(d); }
    });

    function tizenMajor() {
        try { return parseInt(window.tizen.systeminfo.getCapability('http://tizen.org/feature/platform.version'), 10) || 0; } catch (e) { return 0; }
    }

    function dualSupported() {
        // Tizen 7.0+ (2023 TVs on). If the version can't be read, let the TV itself decide when it's tried.
        if (state.dualOK === undefined) { var tv = tizenMajor(); state.dualOK = !!(av && window.webapis.avplaystore && window.webapis.avplaystore.getPlayer) && (tv >= 7 || tv === 0); }
        return state.dualOK;
    }

    function splitActive() { return !!(state.dual && state.dual.mode === 'split'); }
    var HERO_CARD = [1196, 712, 672, 134];       // subtitles in 70/30: the card under the right picture
    function splitLay() { return settings.splitLayout; }
    function mainRect() { return sideRect(state.dual.mainSide, splitLay()); }
    function subRect() { return splitActive() ? sideRect(otherSide(state.dual.mainSide), splitLay()) : pipRect(); }

    function toggleSplitLayout() {
        settings.splitLayout = settings.splitLayout === 'hero' ? 'equal' : 'hero';
        saveSettings();
        if (splitActive()) {
            applyAspect();
            placeDvbSub();
            placeDvbSub2();
            renderDualTags(true);
            if (state.bar2) { renderBar2(); }
            flashSel();
        }
        toast('Side by side: ' + (settings.splitLayout === 'hero' ? '70/30 Hero' : '50/50 Equal'));
    }

    // Active preview box when Guide or Settings is open (null during full-screen watching).
    function previewBox() {
        if (state.mode === 'guide') { return isGridFrame() ? EPG.gridVideo : EPG.video; }
        if (state.mode === 'options') { return SET_VIDEO; }
        return null;
    }

    // In Guide or Settings, the preview shows the picture you hear: side by side with the sound on the
    // second picture, that one (the main picture waits hidden behind the screen).
    function previewShowsSub() { return !!previewBox() && !!state.dual && state.dual.audio === 'sub'; }
    function guideShowsSub() { return state.mode === 'guide' && !!state.dual && state.dual.audio === 'sub'; }

    function placeSub() {
        if (!av2 || !state.dual) { return; }
        showSpinner2(state.dual.loading);
        var pv = previewBox();
        var r = previewShowsSub() ? [pv.x, pv.y, pv.w, pv.h] : pv ? [0, 0, 160, 90] : subRect();
        try { av2.setDisplayRect(r[0], r[1], r[2], r[3]); } catch (e) { }
        placeDvbSub2();
        renderDualTags();
    }

    function dualMenuItems(items) {
        var d = state.dual;
        if (!dualSupported()) {
            items.push({ label: 'Picture in picture', sub: 'Needs a 2023 or newer Samsung TV with Multi View', kind: 'action', disabled: true });
            return;
        }
        if (!d) {
            var p0 = !!state.paused;                       // can't start while paused (see pausedForDual)
            items.push({ label: 'Picture in picture', sub: p0 ? 'Press play first' : 'Another channel in a corner, without sound', kind: 'action', disabled: p0, fn: function () { openPicker('pip'); } });
            items.push({ label: 'Side by side', value: settings.splitLayout === 'hero' ? '70/30 Hero' : '50/50 Equal', sub: p0 ? 'Press play first' : 'Two channels: primary has sound, secondary shows subtitles', kind: 'action', disabled: p0, fn: function () { openPicker('split'); } });
            return;
        }
        if (d.mode === 'split') {
            var sndSide = d.audio === 'main' ? d.mainSide : otherSide(d.mainSide);
            items.push({ label: 'Layout', value: settings.splitLayout === 'hero' ? '70/30 Hero' : '50/50 Equal', sub: 'Hero gives 70% to the main stream and docks subtitles below the second', kind: 'toggle', fn: toggleSplitLayout });
            items.push({ label: 'Primary picture', value: sndSide === 'left' ? 'Left' : 'Right', sub: 'The one with sound; the secondary shows subtitles. Green swaps them', kind: 'toggle', fn: swapDualSound });
            items.push({ label: 'Swap sides', kind: 'toggle', fn: swapSides });
            items.push({ label: 'Switch to picture in picture', kind: 'action', fn: function () { setDualMode('pip'); } });
        } else {
            items.push({ label: 'Corner', value: PIP_CORNER_LABELS[settings.pipCorner || 'br'], sub: 'Move the small picture to avoid scoreboards or tickers', kind: 'toggle', fn: cyclePipCorner });
            items.push({ label: 'Size', value: settings.pipSize === 'large' ? 'Large' : 'Standard', kind: 'toggle', fn: togglePipSize });
            items.push({ label: 'Switch to side by side', kind: 'action', fn: function () { setDualMode('split'); } });
        }
        items.push({ label: 'Swap pictures', sub: d.mode === 'pip' ? 'Green' : '', kind: 'action', fn: swapPictures });
        items.push({ label: 'Change second channel', value: d.ch.GuideNumber + '  ' + (d.ch.GuideName || ''), kind: 'action', fn: function () { openPicker(d.mode); } });
        items.push({ label: 'Close second picture', sub: 'Back does the same', kind: 'action', fn: function () { stopDual(); } });
    }

    // A second picture can't start while this one is paused: started then, on a 2024 Frame (Tizen 8) its
    // picture went (subtitles stayed) once this one moved again.
    function pausedForDual() {
        if (!state.paused || state.dual) { return false; }
        toast('Press play first: a second picture can\'t start while this one is paused');
        return true;
    }

    // The player bar's side-by-side icon: the second picture starts on the previous channel (or
    // the next one), with the channel row open at the top to change it.
    function enterSideBySide() {
        if (!state.current) { return; }
        if (state.dual) { if (state.dual.mode !== 'split') { hidePlayerBar(); setDualMode('split'); } return; }
        if (pausedForDual()) { return; }
        var pv = canonical(state.previous), mainGN = state.current.GuideNumber;   // (not isPlayingCh: false after a failure)
        var ch = pv && pv.GuideNumber !== mainGN && !isRadio(pv) ? pv : null;
        if (!ch) {
            var list = pictureList(), i = indexOfGN(list, mainGN);
            for (var n = 1; n < list.length && !ch; n++) { var c = list[(i + n) % list.length]; if (c.GuideNumber !== mainGN && !isRadio(c)) { ch = c; } }
        }
        if (!ch) { return; }
        hidePlayerBar();
        startDual('split', ch);
        if (!state.dual) { return; }
        state.dual.sel = 'sub';
        openDrawer('channels');
    }

    function openPicker(mode) {
        if (!state.current) { toast('Start watching a channel first'); return; }
        if (pausedForDual()) { return; }
        state.pick = mode;
        if (state.barVisible) { hidePlayerBar(); }
        openPanel();
        buildView();
        toast(mode === 'pip' ? 'Choose a channel for the small picture' : 'Choose a channel for the right-hand side');
    }

    function endPick() { if (state.pick) { state.pick = null; buildView(); } }

    function startDual(mode, ch, waitForMainToken) {
        ch = canonical(ch);
        bar2CancelScrub();                              // a marker on a side bar belongs to the old channel
        if (!dualSupported()) { toast('This TV can\'t show two pictures at once (needs a 2023 or newer Samsung TV)', true); return; }
        if (!state.current) { toast('Start watching a channel first'); return; }
        if (ch.GuideNumber === state.current.GuideNumber) { toast('Choose a different channel from the one you\'re watching'); return; }
        if (isRadio(ch)) { toast(ch.GuideName + ' is radio: it has no picture to show'); return; }
        if (pausedForDual()) { return; }
        if (lockedProg(ch)) { toast(ch.GuideName + ' is locked by the parental lock'); return; }
        if (!av2) {
            try { av2 = window.webapis.avplaystore.getPlayer(); }
            catch (e) { toast('This TV can\'t play a second picture (' + (e.name || e.message) + ')', true); return; }
        }
        var prev = state.dual;
        DualCoord.clear();
        if (prev) { clearInterval(prev.watch); clearInterval(prev.poll); clearInterval(prev.subPoll); clearInterval(prev.quick); }
        // The old second picture's session goes (named, so a stop arriving late can't end the new one).
        if (prev && prev.sess) { getText(TS_BASE + '/session/stop?slot=2&s=' + encodeURIComponent(prev.sess), 2000, function () { }); }
        stopDualPlayer();
        var splitKick = !prev && mode === 'split' && state.ts.mode === 'relay' && (!state.ts.atLive || !!state.paused);
        var d = state.dual = { mode: mode, ch: ch, audio: prev && mode === 'split' ? prev.audio : 'main', token: ++state.dualToken, sess: null, t0: null, subId: null, subRect: null, tries: 0,
            kickMain: splitKick, waitForMain: mode === 'pip' ? (waitForMainToken || 0) : 0, layeredAfterToken: 0,
            mainSide: prev ? prev.mainSide : 'left', sel: prev ? prev.sel : 'main', paused: false, pausePos: null, edgeT: null, edgeAt: 0, atLive: true };
        endReplay();
        applyAspect();
        applySubtitles(true);
        syncRadio();
        renderDualTags(true);
        function launchSub(url) {
            if (state.dual !== d) { return; }
            if (d.waitForMain) {
                var tok = d.waitForMain;
                DualCoord.waitForMain(d, tok, function () {
                    if (state.dual === d) { d.waitForMain = 0; openSub(d, url); }
                });
            } else {
                openSub(d, url);
            }
        }
        ensureService(function (ok) {
            if (state.dual !== d) { return; }
            if (!ok) { launchSub(streamURL(ch)); return; }
            getJSON(TS_BASE + '/session/start?slot=2' + tvStorageQ() + steadyQ() + '&ch=' + encodeURIComponent(ch.GuideNumber) + '&url=' + encodeURIComponent(streamURL(ch)), 5000, function (e, r) {
                if (state.dual !== d) {                                           // closed meanwhile: free its tuner
                    if (!e && r && r.ok && r.id) { getText(TS_BASE + '/session/stop?slot=2&s=' + encodeURIComponent(r.id), 2000, function () { }); }
                    return;
                }
                if (e || !r || !r.ok) { launchSub(streamURL(ch)); return; }      // straight from the tuner: no subtitles
                d.sess = r.id;
                launchSub(TS_BASE + '/s/relay.ts?s=' + r.id + '&t=' + Date.now());
            });
        }, true);
    }

    function openSub(d, url) {
        var tok = d.openTok = (d.openTok || 0) + 1;    // a later open replaces this one
        noteDual('second opened: ' + d.ch.GuideNumber + ' ' + (d.ch.GuideName || ''));
        stopDualPlayer();
        clearTimeout(d.bufTimer);
        d.played = false;                  // a newly opened picture shows its loading straight away
        d.loading = true;
        showSpinner2(true);
        function noop() { }
        try {
            av2.open(url);
            av2.setListener({
                onbufferingstart: function () {
                    if (state.dual !== d) { return; }
                    clearTimeout(d.bufTimer);
                    if (!d.played) { d.loading = true; showSpinner2(true); return; }
                    d.bufTimer = setTimeout(function () { if (state.dual === d) { d.loading = true; showSpinner2(true); } }, BUF_SHOW_MS);   // as for the main picture
                },
                onbufferingcomplete: function () { if (state.dual === d) { clearTimeout(d.bufTimer); d.played = true; d.loading = false; showSpinner2(false); } },
                onbufferingprogress: noop, oncurrentplaytime: noop,
                onevent: noop, onsubtitlechange: noop, ondrmevent: noop,
                onstreamcompleted: function () { if (state.dual === d) { dualFailed(d, 'the stream ended', url); } },
                onerror: function (type) { if (state.dual === d) { dualFailed(d, type, url); } }
            });
            placeSub();
            try { av2.setDisplayMethod('PLAYER_DISPLAY_MODE_FULL_SCREEN'); } catch (e1) { }
            if (d.audio === 'main') { try { av2.disableAudioStream(); } catch (e2) { } }
            else { try { av2.enableAudioStream(); } catch (e2b) { } }
            try { av2.setStreamingProperty('IN_APP_MULTIVIEW', 'VIDEO_VIEW_RESOURCE_SUB'); }
            catch (e3) { stopDual(true); state.dualOK = false; toast('This TV can\'t show two pictures at once (' + (e3.name || e3.message) + ')', true); return; }
            setBuffers(av2, null);
            av2.prepareAsync(function () {
                if (state.dual !== d || d.openTok !== tok) { return; }
                try { av2.setSilentSubtitle(true); } catch (e5) { }   // its subtitles are drawn by the app
                try { av2.play(); } catch (e6) { dualFailed(d, e6.name || e6.message, url); return; }
                d.playing = true;
                if (d.paused) {
                    // Meant to be paused (a preview, or it was paused): let the first picture show,
                    // then hold it, unless Play came meanwhile.
                    setTimeout(function () {
                        if (state.dual !== d || !d.paused || d.openTok !== tok) { return; }
                        try { av2.pause(); } catch (e7) { }
                        if (state.bar2) { renderBar2(); }
                    }, 350);
                }
                d.loading = false;
                d.layeredAfterToken = state.playToken;
                noteDual('second playing');
                watchSub(d);
                showSpinner2(false);
                startDualPoll(d);
                // Side by side while main is behind live: restart main AFTER av2 plays so Tizen's
                // multi-view switch doesn't blank the main stream (split rects do not overlap).
                if (d.kickMain) { d.kickMain = false; kickMain(); }
            }, function (err) { if (state.dual === d) { dualFailed(d, err && (err.name || err.message), url); } });
        } catch (e) { dualFailed(d, e.name || e.message, url); }
    }

    // Opening side by side while the main picture plays from the recording (behind live or
    // paused): on a 2024 Frame one picture went blank. So once the second picture is up, the main
    // one is restarted at the same moment (only then: seeking either picture later restarts just
    // that one).
    function kickMain() {
        var pos = playPos();
        if (pos === null || !state.dual) { return; }
        openAt(pos, state.paused, 0, true, state.ts.atLive && !state.paused);   // where it was; live only if it was
    }

    // What the two players did, for Stream info: a picture that stops can then be explained.
    function noteDual(what) {
        state.dualLog = (state.dualLog || []).concat(hhmm(nowSec()) + ':' + ('0' + new Date().getSeconds()).slice(-2) + ' ' + what).slice(-14);
    }

    // The second picture frozen (its clock stopped while it says it is playing): opened again, a
    // few times at most. The main picture has its own watchdog.
    function watchSub(d) {
        clearInterval(d.watch);
        var last = -1, still = 0;
        d.watch = setInterval(function () {
            if (state.dual !== d) { clearInterval(d.watch); return; }
            if (!d.playing || d.paused || d.loading) { still = 0; return; }
            var t = -1;
            try { t = av2.getCurrentTime(); } catch (e) { }
            if (t !== last) { last = t; still = 0; return; }
            if (++still < 8) { return; }
            still = 0;
            d.stuck = (d.stuck || 0) + 1;
            noteDual('second frozen' + (d.stuck > 3 ? ', left' : ', reopened'));
            if (d.stuck > 3) { clearInterval(d.watch); return; }
            reopenSub(d);
        }, 1000);
    }

    function dualFailed(d, why, url) {
        noteDual('second failed: ' + (why || 'error'));
        if (d.tries < 1) {
            d.tries++;
            setTimeout(function () {
                if (state.dual !== d) { return; }
                // Again from where it was (paused stays paused; live stays live), not the old address.
                var pos = subPos(d);
                if (d.sess && pos !== null && (d.paused || subBehind(d) >= 2)) { d.retrying = true; subOpenAt(d, d.paused ? d.pausePos : pos, d.paused); }
                else { openSub(d, url); }
            }, 1500);
            return;
        }
        stopDual(true);
        toast('The second picture stopped (' + (why || 'error') + ')', true);
    }

    function applyDualStatus(d, st) {
        if (state.dual !== d || !st) { return; }
        var sd = st.side;
        if (!sd || sd.id !== d.sess) { return; }
        if (sd.relayStartT !== null && sd.relayStartT !== undefined) { d.t0 = sd.relayStartT; }
        d.edgeT = sd.edgeT; d.edgeAt = Date.now();
        if (sd.windowStartT !== undefined) { d.winStart = sd.windowStartT; }
        d.saving = !!sd.persist;                 // saved to storage: the oldest moment stays put
        d.svcHold = !!sd.hold;
        noteStream(d.ch, sd);
        // As the main picture: held (saved where Save to says) while paused or behind live;
        // let go once it has been back near live for 30 s.
        if (d.paused || subBehind(d) >= TS_CATCHUP_S) { d.nearLiveSince = 0; if (!sd.hold) { subHold(d, true); } }
        else if (sd.hold) {
            if (!d.nearLiveSince) { d.nearLiveSince = Date.now(); }
            else if (Date.now() - d.nearLiveSince > 30000) { d.nearLiveSince = 0; subHold(d, false); }
        }
        if (sd.status === 'error') {
            noteDual('second stream: ' + sd.error);
            stopDual(true);
            toast(/805|in use|503/i.test(sd.error || '') ? 'No free tuner for a second picture: both are in use' : 'The second picture stopped (' + sd.error + ')', true);
        }
    }

    // The second session's status (its start time for subtitles; tuner errors) and its subtitles.
    function startDualPoll(d) {
        clearInterval(d.poll);
        clearInterval(d.subPoll);
        clearInterval(d.quick);
        clearSubTimers(d.subTimers);
        if (!d.sess) { return; }
        connectTsEvents();
        var tries = 0;
        function poll() {
            if (sseLive() && d.t0 !== null) { return; }
            getJSON(TS_BASE + '/status?s=' + encodeURIComponent(d.sess), 2500, function (e, st) {   // naming it keeps it alive
                if (state.dual !== d || e || !st) { return; }
                applyDualStatus(d, st);
            });
        }
        poll();
        d.poll = setInterval(poll, 3000);
        // Quicker until the picture's start time is known (at most 20 s).
        d.quick = setInterval(function () { if (state.dual !== d || d.t0 !== null || ++tries > 28) { clearInterval(d.quick); return; } poll(); }, 700);
        d.subPoll = setInterval(function () { subTick2(d); }, 400);
    }

    function subSubsWanted(d) { return d.mode === 'pip' || d.audio === 'main' || settings.subs; }

    // Channels found to carry subtitles: side by side's labels only promise them on these.
    function noteSubs(ch) {
        if (!ch) { return; }
        if (!state.subSeen) { state.subSeen = {}; }
        if (state.subSeen[ch.GuideNumber]) { return; }
        state.subSeen[ch.GuideNumber] = true;
        if (splitActive()) { renderDualTags(); }
    }
    // From the service's status: a few seconds in, it knows whether the stream has subtitles.
    function noteStream(ch, st) { if (ch && st.subtitles && st.subtitles.stream) { noteSubs(ch); } }
    function hasSubs(ch) { return !!(ch && state.subSeen && state.subSeen[ch.GuideNumber]); }

    function subTick2(d) {
        var img = $('dvbsub2');
        if (state.dual !== d || !d.sess || d.t0 === null || !subSubsWanted(d) || state.mode === 'guide' || state.lock) { hide(img); d.subId = null; return; }
        if (sseLive() && !d.paused && subBehind(d) < 2 && d.sseSubSeen === d.sess) { return; }
        if (d.subNextAt && Date.now() < d.subNextAt) { return; }
        if (d.subBusy) { return; }
        var t = subPos(d);
        d.subBusy = true;
        getJSON(TS_BASE + '/subs/at?s=' + encodeURIComponent(d.sess) + '&t=' + t.toFixed(2), 1500, function (e, r) {
            d.subBusy = false;
            if (state.dual !== d || e || !r) { return; }
            d.subNextAt = r.available === false ? Date.now() + 3000 : 0;
            if (r.available) { noteSubs(d.ch); }
            if (!r.id) { d.subId = null; hide(img); return; }
            if (r.id !== d.subId) {
                d.subId = r.id;
                swapSubImg('dvbsub2', TS_BASE + '/subs/' + r.id + '.png?s=' + encodeURIComponent(d.sess),
                    function () { return state.dual === d && d.subId === r.id; }, function (pad) { d.subRect = padRect(r, pad); placeDvbSub2(); });
            } else { placeDvbSub2(); }
        });
    }

    function placeDvbSub2() {
        var d = state.dual, img = $('dvbsub2'), r = d && d.subRect;
        if (!r || !d.subId || state.mode === 'guide' || (state.mode === 'options' && !previewShowsSub()) || !subSubsWanted(d)) { hide(img); return; }
        if (!subElReady(img)) { hide(img); return; }
        var z;
        if (state.mode === 'options' && previewShowsSub()) {
            var psx = SET_VIDEO.w / r.dw, psy = SET_VIDEO.h / r.dh;
            z = sized(SET_VIDEO.x + r.x * psx, SET_VIDEO.y + r.y * psy, r.w * psx, r.h * psy);
            if (z.left + z.w > SET_VIDEO.x + SET_VIDEO.w) { z.left = SET_VIDEO.x + SET_VIDEO.w - z.w; }
            if (z.top + z.h > SET_VIDEO.y + SET_VIDEO.h) { z.top = SET_VIDEO.y + SET_VIDEO.h - z.h; }
        } else if (splitActive() && d.audio === 'main' && !state.bar2) {
            var ss = otherSide(d.mainSide);
            if (splitLay() === 'hero' && ss === 'right') {
                z = dockSubInBox(r, HERO_CARD);
            } else if (settings.splitLayout !== 'hero') {
                var sr = sideRect(ss, 'equal');
                z = dockSubInBox(r, [sr[0] + 12, sr[1] + sr[3] + 68, sr[2] - 24, 118]);
            }
        }
        if (!z) {
            var a = subRect(), sx = a[2] / r.dw, sy = a[3] / r.dh;
            z = sized(a[0] + r.x * sx, a[1] + r.y * sy, r.w * sx, r.h * sy);
        }
        img.style.left = Math.round(z.left) + 'px';
        img.style.top = Math.round(z.top) + 'px';
        img.style.width = Math.round(z.w) + 'px';
        img.style.height = Math.round(z.h) + 'px';
        show(img);
    }


    // Restart the main picture where it is (a few seconds back if live), from what the rewind
    // service already holds, so the player's buffer fills at once. Used when its sound is switched
    // on or off: changing that mid-play stalls the TV's player.
    function reopenMain() {
        if (!state.current) { return; }
        if (state.ts.mode !== 'relay' || !state.ts.session) { state.retries = 0; startPlayback(state.current); return; }
        var live = liveNowT(), pos = state.paused ? state.ts.pausePos : playPos();
        if (pos === null || pos === undefined || live === null) { goLive(true); return; }
        var wasLive = state.ts.atLive && !state.paused;
        if (wasLive) { pos = live - 5; }
        // Reopened where it was (never sent on to live); counted as live only if it was live.
        openAt(Math.max(0, Math.min(pos, live - 5)), state.paused, 0, true, wasLive);
    }

    function reopenSub(d) {
        var pos = subPos(d);
        if (!d.sess || pos === null) { openSub(d, streamURL(d.ch)); return; }
        if (d.paused) { subOpenAt(d, d.pausePos, true); return; }                   // stays paused there
        subOpenAt(d, subBehind(d) < 2 ? null : Math.max(0, pos - 0.5));              // live stays live
    }

    function swapDualSound() {
        var d = state.dual;
        if (!d || d.mode !== 'split') { return; }
        d.audio = d.audio === 'main' ? 'sub' : 'main';
        // Both pictures restart (from what's held, so quickly), each with its sound already set:
        // switching sound on or off while a picture plays stalls the TV's player.
        reopenMain();
        reopenSub(d);
        applySubtitles(true);
        d.subId = null;
        renderDualTags(true);
        toast('Primary: ' + (d.audio === 'main' ? state.current.GuideName : d.ch.GuideName) + ' (sound)');
        if (state.bar2) { renderBar2(); }
    }

    function setDualMode(mode) {
        var d = state.dual;
        if (!d || d.mode === mode) { return; }
        d.mode = mode;
        if (mode === 'pip' && d.audio === 'sub') {
            d.audio = 'main';
            // Reopen main first; DualCoord.onMainPlaying() automatically re-layers av2 on top.
            reopenMain();
        } else if (mode === 'split' && state.ts.mode === 'relay' && (!state.ts.atLive || !!state.paused)) {
            kickMain();
        }
        d.subId = null;
        applyAspect();
        applySubtitles(true);
        renderDualTags(true);
    }

    // The small picture becomes the main one and the other way round.
    function swapPictures() {
        var d = state.dual, main = state.current;
        if (!d || !main) { return; }
        var other = d.ch;
        if (lockedProg(main)) { stopDual(true); tune(other); return; }   // the locked one can't go small: just watch the other
        state.swapping = true;
        try { tune(other); } finally { state.swapping = false; }
        startDual(d.mode, main, state.playToken);
    }

    var EQ_HTML = '<span class="eq-bars"><i class="eq1"></i><i class="eq2"></i><i class="eq3"></i></span><span>Audio</span>';

    // Side by side: aligned channel captions, animated audio badges, and the docked subtitle card.
    // Picture-in-picture: the name briefly after it changes.
    function renderDualTags(flash) {
        var d = state.dual, L = $('dual-main'), R = $('dual-sub');
        var aL = $('dual-audio-l'), aR = $('dual-audio-r'), card = $('dual-card');
        clearTimeout(state.dualTagTimer);
        if (!d || state.mode === 'guide' || state.mode === 'options' || !state.current) {
            hide(L); hide(R); hide(aL); hide(aR); hide(card); hide($('dual-sel')); hideBar2(); return;
        }
        function fillTag(el, ch, showTitle) {
            el.innerHTML = '';
            var src = state.logos[ch.GuideNumber];
            if (src) { el.appendChild(logoTile(src, function (tl) { if (tl.parentNode) { tl.parentNode.removeChild(tl); } })); }
            el.appendChild(node('span', 'dn', ch.GuideNumber + '  ' + (ch.GuideName || '')));
            if (showTitle) {
                var nn = nowNext(ch.GuideNumber);
                if (nn && nn.now && nn.now.Title) { el.appendChild(node('span', 'dt', '·  ' + nn.now.Title)); }
            }
        }
        function fillAudio(el, rect, sound, ch) {
            el.className = 'dual-audio' + (sound ? ' on' : '');
            el.innerHTML = sound ? EQ_HTML : hasSubs(ch) ? '<span>CC · Muted</span>' : '<span>Muted</span>';
            el.style.left = (rect[0] + 18) + 'px';
            el.style.top = (rect[1] + 18) + 'px';
            show(el);
        }
        if (d.mode === 'split') {
            var leftIsMain = d.mainSide === 'left', lay = splitLay(), big = lay !== 'equal';
            var chL = leftIsMain ? state.current : d.ch, chR = leftIsMain ? d.ch : state.current;
            var sndL = leftIsMain ? d.audio === 'main' : d.audio === 'sub';
            var sndR = !sndL;
            var rL = sideRect('left', lay), rR = sideRect('right', lay);
            fillTag(L, chL, true);
            fillTag(R, chR, true);
            L.style.left = rL[0] + 'px'; L.style.top = (rL[1] + rL[3] + 14) + 'px'; L.style.maxWidth = rL[2] + 'px';
            R.style.left = rR[0] + 'px'; R.style.top = (rR[1] + rR[3] + 14) + 'px'; R.style.maxWidth = rR[2] + 'px';
            var hideTags = !!(state.bar2 || state.barVisible);
            L.className = 'dual-tag split' + (hideTags && !big ? ' hidden' : '');
            R.className = 'dual-tag split' + (hideTags && !big ? ' hidden' : '');
            fillAudio(aL, rL, sndL, chL);
            fillAudio(aR, rR, sndR, chR);
            if (lay === 'hero' && !sndR && hasSubs(chR) && !state.bar2 && !state.barVisible) {
                $('dual-card-lbl').textContent = 'Live subtitles';
                show(card);
            } else { hide(card); }
            renderSel();
            return;
        }
        hide(L); hide(aL); hide(aR); hide(card);
        if (!flash && R.classList.contains('hidden')) { return; }
        fillTag(R, d.ch, false);
        var pr = pipRect();
        R.style.left = pr[0] + 'px';
        R.style.top = (pr[1] >= 120 ? pr[1] - 64 : pr[1] + pr[3] + 14) + 'px';
        R.style.maxWidth = '';
        R.className = 'dual-tag pip';
        state.dualTagTimer = setTimeout(function () { hide(R); }, 4000);
    }

    // ---- Side by side: select a picture (Left/Right; outlined), and give each its own small
    // player bar underneath. CH, play/pause and the channel list act on the selected picture.
    var BAR2_HIDE_MS = 5000;

    // Which picture (side by side) shows this channel: 'left', 'right' or null.
    function picSideOf(ch) {
        var d = state.dual;
        if (!d || d.mode !== 'split' || !ch) { return null; }
        var gn = ch.GuideNumber, onMain = state.current && (isPlayingCh(ch) || state.current.GuideNumber === gn);
        var onSub = d.ch && (d.ch.GuideNumber === gn || canonical(d.ch).GuideNumber === gn);
        if (onMain) { return d.mainSide; }
        if (onSub) { return otherSide(d.mainSide); }
        return null;
    }

    function selSide() { var d = state.dual; return d.sel === 'main' ? d.mainSide : otherSide(d.mainSide); }
    function whichAt(side) { var d = state.dual; return side === d.mainSide ? 'main' : 'sub'; }
    function selCh() { var d = state.dual; return d.sel === 'main' ? state.current : d.ch; }

    // Outline round the selected picture: shown while its bar or a top row is open, and for a
    // moment after each key.
    function renderSel() {
        var el = $('dual-sel'), dr = state.drawer, dim = $('dual-dim'), lay = splitLay();
        if (splitActive() && dr && dr.kind === 'leave' && state.mode !== 'guide' && state.mode !== 'options') {
            var dr2 = sideRect(otherSide(selSide()), lay);           // the picture that would close
            dim.style.left = dr2[0] + 'px'; dim.style.top = dr2[1] + 'px'; dim.style.width = dr2[2] + 'px'; dim.style.height = dr2[3] + 'px';
            show(dim);
        } else { hide(dim); }
        if (!splitActive() || state.mode === 'guide' || state.mode === 'options' || !(state.bar2 || dr || Date.now() < (state.selUntil || 0))) { hide(el); return; }
        function put(e, side) {
            var r = sideRect(side, lay), m = 8;
            e.style.left = (r[0] - m) + 'px'; e.style.top = (r[1] - m) + 'px';
            e.style.width = (r[2] + 2 * m) + 'px'; e.style.height = (r[3] + 2 * m) + 'px';
            show(e);
        }
        el.className = 'dual-sel hidden';
        put(el, selSide());
    }

    function flashSel() {
        state.selUntil = Date.now() + 2500;
        renderSel();
        clearTimeout(state.selTimer);
        state.selTimer = setTimeout(renderSel, 2600);
    }

    function selectSide(side) {
        state.dual.sel = whichAt(side);
        if (state.bar2) { state.bar2.side = side; state.bar2.focus = null; renderBar2(); scheduleBar2Hide(); }
        renderDualTags();
        flashSel();
    }

    // The second picture's own position (seconds on its session timeline) and controls.
    function subPos(d) {
        if (d.paused && d.pausePos !== null) { return d.pausePos; }
        if (d.t0 === null) { return d.seekT === undefined ? null : d.seekT; }   // opening somewhere: that's where it is
        var ct = 0;
        try { ct = av2.getCurrentTime(); } catch (e) { }
        return d.t0 + ct / 1000;
    }

    // How far behind live. As for the main picture, the gap the TV's player always keeps at live
    // (a few seconds) is measured while it's live and not counted, so live reads as live.
    function subBehind(d) {
        var pos = subPos(d);
        if (pos === null || d.edgeT === null || d.edgeT === undefined) { return 0; }
        var raw = d.edgeT + (Date.now() - d.edgeAt) / 1000 - pos;
        if (d.atLive && !d.paused && raw > 0 && raw < 15) { d.lag = d.lag === undefined ? raw : d.lag + (raw - d.lag) * 0.1; }
        return Math.max(0, raw - (d.lag || 0));
    }

    // t null: live. paused: open there and hold still (a scrub preview, or it was paused).
    function subOpenAt(d, t, paused, again) {
        if (!d.sess) { return; }
        var live = t === null;
        var lp = live || !d.ch ? null : lockedAtT(d.ch, subToClock(d, t));
        if (lp) { toast('Can\'t rewind into ' + lp.Title + ': it needs the PIN.', true); return; }
        // Paused from the start (the bar says so at once); the picture pauses once its first frame shows.
        d.paused = !!paused && !live;
        d.pausePos = d.paused ? t : null;
        d.atLive = live;
        d.t0 = null;
        d.subId = null;
        d.seekT = live ? null : t;
        var seekTok = d.seekTok = (d.seekTok || 0) + 1;
        d.openTok = (d.openTok || 0) + 1;                    // an open still under way is out of date now
        if (!live && !d.svcHold) { subHold(d, true); }       // behind live: keep it from here
        else if (live && d.svcHold) { d.nearLiveSince = 0; subHold(d, false); }
        d.kickMain = false;                                  // only this picture restarts (see kickMain)
        getJSON(TS_BASE + '/s/seek?s=' + encodeURIComponent(d.sess) + (live ? '&live=1' : '&t=' + t.toFixed(2)), 3000, function (e, r) {
            if (state.dual !== d || d.seekTok !== seekTok) { return; }   // a later jump replaced this one
            var seq = !e && r && r.ok && r.seq !== null && r.seq !== undefined ? r.seq : null;
            // Snapped back into a locked programme (t just after it): the next segment, once.
            if (seq !== null && !live && r.startT < t - 0.05 && d.ch && lockedAtT(d.ch, subToClock(d, r.startT))) {
                if (!again) { subOpenAt(d, t + 2.05, paused, true); return; }
                seq = null;                                  // still locked there: play live instead
            }
            if (seq !== null) { d.t0 = r.startT; d.seekT = null; }
            else if (!live) { d.seekT = null; d.paused = false; d.pausePos = null; d.atLive = true; live = true; }   // couldn't go there: it plays live
            if (!d.retrying) { d.tries = 0; }                // a jump starts afresh; a retry counts
            d.retrying = false;
            openSub(d, TS_BASE + '/s/relay.ts?s=' + d.sess + (seq !== null && !live ? '&seq=' + seq : '') + '&t=' + Date.now());
        });
    }

    // The second picture's session: keep everything from now on (paused or behind live), saved
    // where Save to says, or let it go back to the last 30 s in memory.
    function subHold(d, on) {
        if (!d || !d.sess) { return; }
        d.svcHold = on;
        getJSON(TS_BASE + '/session/hold?slot=2&on=' + (on ? 1 : 0) + tvStorageQ(), 3000, function (e, r) {
            if (state.dual !== d || e || !r || !r.ok) { return; }
            d.saving = !!r.persist;
            if (r.windowStartT !== undefined) { d.winStart = r.windowStartT; }
        });
    }

    function subTogglePause(d) {
        if (!d.paused) {
            var pos = subPos(d);
            try { av2.pause(); } catch (e) { return; }
            d.paused = true;
            d.pausePos = pos;
            d.atLive = false;
            subHold(d, true);
        } else {
            d.paused = false;
            try { av2.play(); } catch (e2) { subOpenAt(d, d.pausePos); }
            d.pausePos = null;
        }
    }

    // The oldest moment the second picture's session still has: fixed while it's being saved,
    // otherwise the last ~30 s in memory, moving on.
    function subOldest(d) {
        if (d.winStart === null || d.winStart === undefined) { return 0; }
        return d.winStart + (d.saving ? 0 : Math.max(0, (Date.now() - d.edgeAt) / 1000)) + 1.5;   // a margin
    }

    // One picture's place in what's kept, for its side-by-side bar: oldest, live edge, where it is.
    function picTimeline(which) {
        var d = state.dual;
        if (which === 'main') {
            var tl = timeline(), live = liveNowT();
            return { ok: state.ts.mode === 'relay' && tl.posT !== undefined && live !== null, oldest: tl.oldestT + 0.5, live: live, pos: tl.posT, paused: !!state.paused, behind: tl.behind || 0 };
        }
        var pos = subPos(d), edge = d.edgeT === null || d.edgeT === undefined ? null : d.edgeT + (Date.now() - d.edgeAt) / 1000;
        var oldest = pos === null ? subOldest(d) : Math.min(subOldest(d), pos);   // as the main bar: where it is counts as kept
        return { ok: !!d.sess && pos !== null && edge !== null && d.winStart !== undefined && d.winStart !== null && edge - oldest > 3,
            oldest: oldest, live: edge, pos: pos, paused: !!d.paused, behind: subBehind(d) };
    }

    // A picture's place on the clock, for its side-by-side bar (as the main bar draws it):
    // head = where it is, bufStart = oldest kept, now = live; toClock turns a recording time into
    // clock time. The second picture's offset is smoothed like the main one's, so a paused dot
    // stays still.
    function picClock(which, pt) {
        var now = Date.now() / 1000;
        if (which === 'main') {
            var tl = timeline(), lg = mainLag(), off = mainOff() !== undefined ? mainOff() : now - pt.live;
            return { now: tl.now, head: tl.head, bufStart: tl.bufStart, toClock: function (t) { return t + lg + off; } };
        }
        var d = state.dual, o = now - pt.live, dt = d.offAt ? Math.max(0, now - d.offAt) : 0;
        if (d.offS === undefined || Math.abs(o - d.offS) > 5) { d.offS = o; } else { d.offS += (o - d.offS) * Math.min(1, dt / 10); }
        d.offAt = now;
        var off2 = d.offS, live = !pt.paused && pt.behind < 2;
        return { now: now, head: live ? now : Math.min(now, pt.pos + off2), bufStart: pt.oldest + off2, toClock: function (t) { return t + off2; } };
    }

    // The line on a side-by-side bar, as on the main bar: the programme from start to end, the
    // part kept (lighter), the part watched up to the dot, and a marker while moving along it.
    function renderBar2Track(b, pt) {
        var tr = $('pbar2-track'), sc = b.scrub, d = state.dual, which = whichAt(b.side);
        var ch = which === 'main' ? state.current : d.ch;
        tr.className = 'pbar-track pbar2-track' + (b.focus === 'track' ? ' focus' : '');
        var past = $('pbar2-past'), buf = $('pbar2-buf'), fill = $('pbar2-fill'), head = $('pbar2-head'), sm = $('pbar2-scrub'), stx = $('pbar2-scrubt');
        var now = Date.now() / 1000;
        if (!pt.ok) {
            var s0 = barScale(now, ch), h0 = Math.max(0, Math.min(1, (now - s0.a) / (s0.b - s0.a)));
            past.style.width = (h0 * 100) + '%'; show(past);
            head.style.left = (h0 * 100) + '%';
            hide(buf); hide(fill); hide(sm); hide(stx); return;
        }
        var c = picClock(which, pt), s1 = barScale(c.head, ch), len = s1.b - s1.a;
        function frac(t) { return Math.max(0, Math.min(1, (t - s1.a) / len)); }
        var h = frac(c.head), lv = frac(c.now), bs = frac(c.bufStart);
        past.style.width = (bs * 100) + '%'; show(past);
        buf.style.left = (bs * 100) + '%'; buf.style.width = (Math.max(0, lv - bs) * 100) + '%'; show(buf);
        fill.style.left = (bs * 100) + '%'; fill.style.width = (Math.max(0, h - bs) * 100) + '%'; show(fill);
        head.style.left = (h * 100) + '%';
        if (!sc) { hide(sm); hide(stx); return; }
        var at = c.toClock(sc.t), tw = tr.clientWidth || 860, px = Math.round(frac(at) * tw), fresh = sm.classList.contains('hidden');
        var back = pt.live - sc.t;
        stx.textContent = back < TS_CATCHUP_S ? 'Live' : hhmm(at) + '  ·  −' + fmtDur(back);
        if (fresh) { sm.style.transition = stx.style.transition = 'none'; }
        show(sm); show(stx);
        var half = Math.ceil((stx.offsetWidth || 150) / 2);
        var tx = Math.max(half, Math.min(tw - half, px));
        sm.style.transform = 'translateX(' + px + 'px)';
        stx.style.transform = 'translateX(' + tx + 'px) translateX(-50%)';
        if (fresh) { void sm.offsetWidth; sm.style.transition = stx.style.transition = ''; }
    }

    // Moving along a side-by-side bar's line: as on the full-screen bar, the picture shows the
    // moment once the marker rests (held still); OK plays from it; Back goes back.
    function bar2Scrub(delta) {
        var b = state.bar2, which = whichAt(b.side), pt = picTimeline(which);
        if (!pt.ok) { toast('Nothing recorded yet'); return; }
        var sc = b.scrub;
        if (!sc) { sc = b.scrub = { which: which, t: pt.pos, orig: { t: pt.pos, live: !pt.paused && pt.behind < 2, paused: pt.paused } }; }
        sc.t = Math.max(pt.oldest, Math.min(pt.live, sc.t + delta));
        clearTimeout(sc.timer);
        sc.timer = setTimeout(bar2Preview, SCRUB_PREVIEW_MS);
        renderBar2();
        scheduleBar2Hide();
    }

    function bar2Preview() {
        var b = state.bar2, sc = b && b.scrub, d = state.dual;
        if (!sc || !d) { return; }
        var pt = picTimeline(sc.which);
        if (!pt.ok || sc.t >= pt.live - TS_CATCHUP_S) { return; }      // live: OK just goes there
        if (sc.which === 'main') {
            if (lockedAtT(state.current, svcToClock(sc.t))) { return; }
            if (!state.paused) {
                state.paused = true;
                state.pausedAt = nowSec();
                clearInterval(state.pauseTimer);
                state.pauseTimer = setInterval(updatePausedBadge, 1000);
            }
            openAt(sc.t, true);
        } else {
            subOpenAt(d, sc.t, true);
        }
        sc.previewT = sc.t;
    }

    function bar2Commit() {
        var b = state.bar2, sc = b && b.scrub, d = state.dual;
        if (!sc || !d) { return; }
        clearTimeout(sc.timer);
        b.scrub = null;
        var pt = picTimeline(sc.which), atLive = pt.live !== null && sc.t >= pt.live - TS_CATCHUP_S;
        if (sc.which === 'main') {
            if (atLive) { if (!(state.ts.atLive && !state.paused)) { backToLiveNow(); } }
            else if (sc.previewT === sc.t && state.paused) { resumeTV(); }
            else if (!lockRefuses(sc.t)) { if (state.paused) { clearPause(); } openAt(sc.t, false); }
        } else {
            if (atLive) { if (d.paused || pt.behind >= 2) { subOpenAt(d, null); } }
            else if (sc.previewT === sc.t && d.paused) { subTogglePause(d); }
            else { subOpenAt(d, sc.t); }
        }
        renderBar2();
        scheduleBar2Hide();
    }

    // restore: if the picture already moved to preview, put it back where it was.
    function bar2CancelScrub(restore) {
        var b = state.bar2, sc = b && b.scrub, d = state.dual;
        if (!sc) { return; }
        clearTimeout(sc.timer);
        b.scrub = null;
        if (!restore || sc.previewT === undefined || !d) { return; }
        var o = sc.orig;
        if (sc.which === 'main') {
            if (o.live) { goLive(); } else if (o.paused) { openAt(o.t, true); } else { clearPause(); openAt(o.t, false); }
        } else {
            subOpenAt(d, o.live ? null : o.t, o.paused);
        }
    }

    // Top right: subtitles (or make primary), layout (70/30 vs 50/50), channels, swap sides, settings.
    var BAR2_MID = ['rw', 'pp', 'ff', 'live'];
    function bar2Top(which) {
        var d = state.dual, primary = d.audio === which;
        return [primary ? 'cc' : 'sound', 'layout', 'chans', 'swap', 'set'];
    }

    function openBar2(focus) {
        if (!splitActive()) { return; }
        if (state.barVisible) { hidePlayerBar(); }
        hide($('banner'));
        state.bar2 = { side: selSide(), focus: focus || null };
        show($('pbar2'));
        renderBar2();
        renderDualTags();
        placeDvbSub();
        placeDvbSub2();
        clearInterval(state.bar2Timer);
        state.bar2Timer = setInterval(renderBar2, 500);
        scheduleBar2Hide();
    }

    function hideBar2() {
        if (!state.bar2) { return; }
        bar2CancelScrub(true);
        state.bar2 = null;
        clearInterval(state.bar2Timer);
        clearTimeout(state.bar2HideTimer);
        hide($('pbar2'));
        renderDualTags();
        placeDvbSub();
        placeDvbSub2();
    }

    // Hides after a while, but stays while its picture is paused (as the main bar does); Back
    // still closes it.
    function scheduleBar2Hide() {
        clearTimeout(state.bar2HideTimer);
        state.bar2HideTimer = setTimeout(function () {
            var b = state.bar2, d = state.dual;
            if (b && d && (b.scrub || (whichAt(b.side) === 'main' ? state.paused : d.paused))) { scheduleBar2Hide(); return; }   // moving along it, or paused
            hideBar2();
        }, BAR2_HIDE_MS);
    }

    var BAR2_ICONS = { rw: '&#9664;&#9664;', ff: '&#9654;&#9654;', live: '&#9679;', cc: 'CC', swap: '&#8644;', chans: '&#9776;',
        layout: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="5" width="12" height="14" rx="2" fill="currentColor"/><rect x="16.5" y="5" width="5" height="8" rx="1.5" fill="none" stroke="currentColor" stroke-width="2"/></svg>',
        set: '<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor"><circle cx="12" cy="12" r="5.4" stroke-width="2.6"/><g stroke-width="3.6"><path d="M12 2.2v3.6" transform="rotate(0 12 12)"/><path d="M12 2.2v3.6" transform="rotate(45 12 12)"/><path d="M12 2.2v3.6" transform="rotate(90 12 12)"/><path d="M12 2.2v3.6" transform="rotate(135 12 12)"/><path d="M12 2.2v3.6" transform="rotate(180 12 12)"/><path d="M12 2.2v3.6" transform="rotate(225 12 12)"/><path d="M12 2.2v3.6" transform="rotate(270 12 12)"/><path d="M12 2.2v3.6" transform="rotate(315 12 12)"/></g></g></svg>',
        sound: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.6" y="8.6" width="6" height="6.8" rx="1.4" fill="currentColor"/><path d="M7.4 9.2 13 4.6v14.8l-5.6-4.600z" fill="currentColor" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M16.4 9A4.3 4.3 0 0 1 16.4 15M18.9 6.500A7.8 7.8 0 0 1 18.9 17.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>' };

    function renderBar2() {
        var b = state.bar2, d = state.dual;
        if (!b || !d) { return; }
        var which = whichAt(b.side), ch = which === 'main' ? state.current : d.ch, lay = settings.splitLayout;
        var el = $('pbar2');
        if (lay === 'hero') {
            el.className = 'pbar2 hero-dock';
            el.style.left = '';
        } else {
            var r = sideRect(b.side, 'equal');
            el.className = 'pbar2';
            el.style.left = r[0] + 'px';
        }
        var paused = which === 'main' ? state.paused : d.paused;
        var behind = which === 'main' ? timeline().behind : subBehind(d);
        var nn = ch ? nowNext(ch.GuideNumber) : null;
        $('pbar2-ch').textContent = ch ? ch.GuideNumber + '  ' + (ch.GuideName || '') : '';
        $('pbar2-title').textContent = nn ? nn.now.Title || '' : '';
        var stEl = $('pbar2-state');
        stEl.textContent = paused ? 'Paused' + (behind >= 2 ? '  \u2212' + fmtDur(behind) : '') : behind >= 2 ? fmtDur(behind) + ' behind' : 'Live';   // as the main bar
        stEl.className = 'pbar-state' + (!paused && behind < 2 ? ' live' : '');
        var pt = picTimeline(which), canSeek = pt.ok;
        renderBar2Track(b, pt);
        var top = bar2Top(which), keys = top.concat(BAR2_MID);
        if (b.focus && b.focus !== 'track' && keys.indexOf(b.focus) < 0) { b.focus = b.focus === 'sound' ? 'cc' : b.focus === 'cc' ? 'sound' : 'pp'; }   // same place
        $('pbar2-hint').textContent = b.focus ? '' : '▲  channels     ▼  controls';
        if (b.focus === 'track' && !canSeek && !b.scrub) { b.focus = 'pp'; }
        // As the main bar: icons at the top right, play controls in the middle, names on the
        // selected one only. Rebuilt only when button states or focus change (not every 500 ms tick).
        var keysSig = top.join(',') + '|' + lay + '|' + (paused ? 1 : 0) + '|' + (canSeek ? 1 : 0) + '|' + (behind < 2 ? 1 : 0) + '|' + (settings.subs ? 1 : 0) + '|' + (b.focus || '');
        if (b.keysSig !== keysSig) {
            b.keysSig = keysSig;
            var fill = function (row, list) {
                row.innerHTML = '';
                for (var i = 0; i < list.length; i++) {
                    var k = list[i], off = (k === 'rw' && !canSeek) || ((k === 'live' || k === 'ff') && (!canSeek || (!paused && behind < 2)));
                    var label = k === 'pp' ? (paused ? 'Play' : 'Pause') : k === 'rw' ? '−10 s' : k === 'ff' ? '+30 s' : k === 'live' ? 'Live' :
                        k === 'cc' ? (settings.subs ? 'Subtitles on' : 'Subtitles off') : k === 'sound' ? 'Audio here' :
                        k === 'layout' ? (lay === 'hero' ? '50/50 Equal' : '70/30 Hero') : k === 'swap' ? 'Swap sides' :
                        k === 'chans' ? 'Channels' : 'Settings';
                    var item = node('span', 'pk' + (k === 'pp' ? ' main' : '') + (b.focus === k ? ' focus' : '') + (off ? ' off' : '') + (k === 'cc' && settings.subs ? ' on' : ''));
                    var ic = node('b', k === 'live' ? 'dot' : k === 'cc' ? 'cc' : '');
                    ic.innerHTML = k === 'pp' ? (paused ? '&#9654;' : '&#10074;&#10074;') : BAR2_ICONS[k];
                    item.appendChild(ic);
                    item.appendChild(node('i', null, label));
                    row.appendChild(item);
                }
            };
            fill($('pbar2-icons'), top);
            fill($('pbar2-keys'), BAR2_MID);
        }
        renderSel();
    }

    function bar2Action(f) {
        var d = state.dual, which = whichAt(state.bar2.side);
        // Greyed buttons do nothing (Live when already live would only reload the picture).
        var p2 = which === 'main' ? state.paused : d.paused, b2 = which === 'main' ? timeline().behind : subBehind(d);
        var seek2 = picTimeline(which).ok;
        if ((f === 'rw' && !seek2) || ((f === 'live' || f === 'ff') && (!seek2 || (!p2 && b2 < 2)))) { return; }
        if (f === 'pp') { if (which === 'main') { togglePause(); } else { subTogglePause(d); } }
        else if (f === 'rw') {
            if (which === 'main') {
                var tl = timeline();
                if (state.ts.mode === 'relay' && tl.posT !== undefined) { openAt(Math.max(tl.oldestT + 0.5, tl.posT - REWIND_STEP_S), state.paused); }
                else { toast('Rewind isn\'t available right now'); }
            } else {
                var pos = subPos(d);
                if (d.sess && pos !== null) { subOpenAt(d, Math.max(subOldest(d), pos - REWIND_STEP_S), d.paused); } else { toast('Rewind isn\'t available for this picture'); }
            }
        }
        else if (f === 'ff') {
            var pf = picTimeline(which), to = pf.pos + FORWARD_STEP_S;
            if (to >= pf.live - TS_CATCHUP_S) { if (which === 'main') { backToLiveNow(); } else { subOpenAt(d, null); } }
            else if (which === 'main') { openAt(to, state.paused); }
            else { subOpenAt(d, to, d.paused); }
        }
        else if (f === 'live') { if (which === 'main') { backToLiveNow(); } else { subOpenAt(d, null); } }
        else if (f === 'cc') { toggleSubs(); }
        else if (f === 'sound') { swapDualSound(); }
        else if (f === 'layout') { toggleSplitLayout(); }
        else if (f === 'swap') { swapSides(); }
        else if (f === 'chans') { hideBar2(); openDrawer('channels'); if (state.drawer) { state.drawer.fromButton = true; } return; }
        else if (f === 'set') { hideBar2(); openDrawer('settings'); return; }
        renderBar2();
        scheduleBar2Hide();
    }

    function swapSides() {
        var d = state.dual;
        if (!d || d.mode !== 'split') { return; }
        d.mainSide = otherSide(d.mainSide);
        d.subId = null;
        if (state.bar2) { state.bar2.side = selSide(); }
        applyAspect();
        placeDvbSub();
        renderDualTags();
        flashSel();
    }

    // Close one of the two pictures; the other one carries on full screen.
    function closeDualPicture(which) {
        var d = state.dual;
        if (!d) { return; }
        if (which === 'sub') { stopDual(); return; }
        var keep = d.ch;
        // Channel changes still waiting on either picture are dropped: the kept picture wins.
        clearTimeout(state.zapTimer); state.zapTimer = null;
        clearTimeout(state.subZapTimer); state.subZapTimer = null; d.zapTo = null;
        // Locked there now: tune it properly so the lock screen asks for the PIN.
        if (!d.sess || !state.ts.ready || subLocked(d)) { stopDual(true); tune(keep); return; }
        // The second picture's session becomes the main one: no tuning again, and the seconds it
        // already holds fill the main player's buffer at once.
        getJSON(TS_BASE + '/session/promote?mode=' + settings.rewind + tvStorageQ(), 3000, function (e, r) {
            if (state.dual !== d) { return; }
            if (e || !r || !r.ok) { stopDual(true); tune(keep); return; }
            // Where the kept picture was: paused or behind live, it carries on from there (its
            // session kept what it saved).
            var kpos = subPos(d), kpaused = !!d.paused, kBehind = (kpaused || subBehind(d) >= 2) && kpos !== null;
            // Its clock offset goes with it, so lock checks behind live use the right programme.
            var kOff = d.offS !== undefined || (d.edgeT !== null && d.edgeT !== undefined) ? subToClock(d, 0) : undefined;
            d.sess = null;                         // now the main session: don't stop it
            d.audio = 'main';
            if (state.current && state.current.GuideNumber !== keep.GuideNumber) { state.previous = state.current; }
            state.current = keep;
            state.failed = false;                    // the kept picture is playing (the old main may have failed)
            settings.lastChannel = keep.GuideNumber;
            noteRecent(keep.GuideNumber);
            saveSettings();
            stopDual(true, true);
            state.playToken++;
            stopPlayback();                          // (clears the old main picture's pause too)
            state.ts.pausePos = null;
            state.ts.session = r.id;
            state.ts.offS = kOff; state.ts.offSess = kOff === undefined ? null : r.id;
            state.ts.lag = d.lag || 0; state.ts.lagSess = r.id;
            state.ts.status = null;
            state.ts.relayT0 = null;
            state.ts.slowK = 1;
            state.ts.hold = kBehind ? { ok: true, persist: !!r.persist } : null;
            state.ts.atLive = !kBehind;
            state.ts.mode = 'relay';
            var token = state.playToken;
            getJSON(TS_BASE + '/status', 2000, function (e2, st) {
                if (token !== state.playToken) { return; }
                if (!e2 && st) { state.ts.status = st; state.ts.statusAt = Date.now(); }
                if (kBehind) {
                    if (kpaused) {
                        state.paused = true;
                        state.pausedAt = nowSec();
                        clearInterval(state.pauseTimer);
                        state.pauseTimer = setInterval(updatePausedBadge, 1000);
                        updatePausedBadge();
                        if (!state.barVisible) { show($('paused')); }
                    }
                    openAt(kpos, kpaused, 0, true, false);
                } else { reopenMain(); }
                startTsPoll(state.playToken);
            });
            renderList();
        });
    }

    // CH on the selected picture. The second picture waits for the presses to stop.
    function subZap(delta) {
        var d = state.dual, list = pictureList();
        bar2CancelScrub();                              // a marker on a side bar belongs to the old channel
        if (!list.length) { return; }
        var base = d.zapTo ? indexOfGN(list, d.zapTo.GuideNumber) : indexOfGN(list, d.ch.GuideNumber), next = null;
        var mainGN = state.current && state.current.GuideNumber;
        for (var n = 1; n <= list.length; n++) {
            var c = list[(base + delta * n + list.length * n) % list.length];
            if (c.GuideNumber !== mainGN && !isRadio(c)) { next = c; break; }   // not the main picture's; radio has no picture
        }
        if (!next) { return; }
        d.zapTo = next;
        toast(next.GuideNumber + '  ' + (next.GuideName || ''));
        flashSel();
        clearTimeout(state.subZapTimer);
        state.subZapTimer = setTimeout(function () { if (state.dual === d) { startDual(d.mode, next); } }, ZAP_DEBOUNCE_MS);
    }

    // Keys while watching side by side. True if used. Left/Right select a picture; OK, Up or Down
    // open its bar; CH, play/pause and ⏪/⏩ act on it; Back asks whether to leave side by side.
    function dualKey(k) {
        var d = state.dual, b = state.bar2, which = d.sel, back = k === KEY.RETURN || k === KEY.ESC || k === KEY.BACKSPACE;
        if (state.drawer) { return drawerKey(k); }
        if (b && !b.focus) {
            // The bar is showing but not in use: Left/Right still pick a picture; Down (or OK) goes
            // into its buttons; Up opens the channel row for this picture; Back closes it.
            if (k === KEY.LEFT || k === KEY.RIGHT) { selectSide(k === KEY.LEFT ? 'left' : 'right'); return true; }
            if (k === KEY.DOWN || k === KEY.ENTER) { b.focus = 'pp'; renderBar2(); scheduleBar2Hide(); return true; }
            if (k === KEY.UP) { openDrawer('channels'); return true; }
            if (back) { hideBar2(); return true; }
        } else if (b && b.focus === 'track') {
            // On the line: Left/Right move the marker (5 s steps, faster when held), OK plays from
            // there, Back puts it back; Up leaves the bar's controls, Down goes to the buttons.
            if (k === KEY.LEFT || k === KEY.RIGHT) { var dir = k === KEY.LEFT ? -1 : 1; bar2Scrub(dir * trackStep(dir)); return true; }
            if (k === KEY.ENTER) { if (b.scrub) { bar2Commit(); } return true; }
            if (back) { if (b.scrub) { bar2CancelScrub(true); renderBar2(); scheduleBar2Hide(); } else { hideBar2(); } return true; }
            if (k === KEY.UP || k === KEY.DOWN) {
                bar2CancelScrub(true);
                b.focus = k === KEY.UP ? bar2Top(whichAt(b.side))[0] : 'pp';   // up: the icons, from the first
                renderBar2(); scheduleBar2Hide(); return true;
            }
        } else if (b) {
            // Play controls (middle) or icons (top right): Left/Right along the row; Up from the
            // controls to the line, then the icons; Up from the icons leaves the controls.
            var top = bar2Top(whichAt(b.side)), inTop = top.indexOf(b.focus) >= 0, keys = inTop ? top : BAR2_MID, i = keys.indexOf(b.focus);
            var lineOk = picTimeline(whichAt(b.side)).ok;
            if (k === KEY.LEFT || k === KEY.RIGHT) {
                b.focus = keys[Math.max(0, Math.min(keys.length - 1, i + (k === KEY.LEFT ? -1 : 1)))];
                renderBar2(); scheduleBar2Hide(); return true;
            }
            if (k === KEY.ENTER) { bar2Action(b.focus); return true; }
            if (k === KEY.UP) { b.focus = inTop ? null : lineOk ? 'track' : top[0]; renderBar2(); scheduleBar2Hide(); return true; }
            if (k === KEY.DOWN) { if (inTop) { b.focus = lineOk ? 'track' : 'pp'; renderBar2(); scheduleBar2Hide(); } return true; }
            if (back) { hideBar2(); return true; }
        } else {
            if (k === KEY.LEFT || k === KEY.RIGHT) { selectSide(k === KEY.LEFT ? 'left' : 'right'); return true; }
            if (k === KEY.UP) { openDrawer('channels'); if (state.drawer) { state.drawer.fromPicture = true; } return true; }   // straight to its channels
            if (k === KEY.ENTER || k === KEY.DOWN) { openBar2(); return true; }
            if (back) {
                if (!$('banner').classList.contains('hidden')) { return false; }
                openDrawer('leave');
                return true;
            }
        }
        if (k === KEY.CH_UP || k === KEY.PAGE_UP || k === KEY.CH_DOWN || k === KEY.PAGE_DOWN) {
            var delta = k === KEY.CH_UP || k === KEY.PAGE_UP ? 1 : -1;
            if (which === 'main') { zap(delta); flashSel(); } else { subZap(delta); }
            return true;
        }
        if (k === KEY.PLAY_PAUSE || k === KEY.PLAY || k === KEY.PAUSE) {
            bar2CancelScrub();                               // a marker being moved is dropped; the picture stays put
            if (which === 'main') { if (k === KEY.PLAY_PAUSE || (k === KEY.PLAY) === state.paused) { togglePause(); } }
            else if (k === KEY.PLAY_PAUSE || (k === KEY.PLAY) === d.paused) { subTogglePause(d); }
            if (!state.bar2) { openBar2(); } else { renderBar2(); }
            return true;
        }
        if (k === KEY.REWIND || k === KEY.FF) {
            bar2CancelScrub();
            if (!state.bar2) { openBar2(); }
            bar2Action(k === KEY.REWIND ? 'rw' : 'ff');
            return true;
        }
        return false;
    }

    // ---- Top row (side by side): channels for the selected picture, its settings, or "leave
    // side by side?". Tiles in the blank space above the pictures; Left/Right and OK; Back closes.
    function openDrawer(kind) {
        var d = state.dual, items = [], focus = 0, title = '', i;
        if (!d) { return; }
        var side = selSide(), which = d.sel, ch = selCh();
        if (kind === 'channels') {
            title = 'Channel for the ' + side + ' picture';
            var list = pictureList();
            for (i = 0; i < list.length; i++) {
                if (isRadio(list[i])) { continue; }              // no picture to show
                (function (c) {
                    var nn = nowNext(c.GuideNumber);
                    items.push({ ch: c, label: c.GuideName || '', sub: nn ? nn.now.Title || '' : '', fn: function (from) { pickForPicture(which, c); if (from && from.fromPicture) { flashSel(); } else { openBar2('chans'); } } });
                })(list[i]);
                if (ch && list[i].GuideNumber === ch.GuideNumber) { focus = items.length - 1; }
            }
        } else if (kind === 'settings') {
            title = 'Side by side';
            items.push({ label: 'Layout', value: settings.splitLayout === 'hero' ? '70/30 Hero' : '50/50 Equal', sub: 'Hero enlarges the main stream & docks subtitles below', keep: true, fn: toggleSplitLayout });
            items.push({ label: 'Subtitles', value: settings.subs ? 'On' : 'Off', sub: 'On the primary picture', keep: true, fn: function () { toggleSubs(); } });
            items.push({ label: 'Subtitle style', value: settings.subStyle === 'original' ? 'Original' : 'Restyled', keep: true,
                fn: function () { settings.subStyle = settings.subStyle === 'original' ? 'restyled' : 'original'; saveSettings(); resetSubs(); } });
            items.push({ label: 'Subtitle size', value: settings.subSize === 'small' ? 'Smaller' : settings.subSize === 'large' ? 'Larger' : 'Standard', keep: true,
                fn: function () { settings.subSize = settings.subSize === 'standard' ? 'large' : settings.subSize === 'large' ? 'small' : 'standard'; saveSettings(); placeDvbSub(); placeDvbSub2(); } });
            items.push({ label: 'Audio track', sub: 'Of the primary picture', keep: true, fn: function () { if (d.audio === 'main') { cycleAudio(); } else { toast('Audio tracks can be changed on ' + state.current.GuideName + ' only: make it primary first'); } } });
            items.push({ label: 'Swap sides', keep: true, fn: swapSides });
            items.push({ label: 'Picture-in-picture', sub: 'Small picture in the corner instead', fn: function () { setDualMode('pip'); } });
            items.push({ label: 'All settings', fn: openSettings });
        } else {
            // One choice over each picture: Left/Right point at the one to keep, the other dims.
            // Back stays side by side.
            title = 'Leave side by side';
            var left = whichAt('left') === 'main' ? state.current : d.ch, right = whichAt('right') === 'main' ? state.current : d.ch;
            items.push({ side: 'left', keepCh: left, label: 'Keep ' + (left.GuideName || left.GuideNumber), sub: 'Full screen', fn: function () { closeDualPicture(whichAt('right')); } });
            items.push({ side: 'right', keepCh: right, label: 'Keep ' + (right.GuideName || right.GuideNumber), sub: 'Full screen', fn: function () { closeDualPicture(whichAt('left')); } });
            focus = side === 'left' ? 0 : 1;
        }
        hideBar2();
        state.drawer = { kind: kind, title: title, items: items, focus: focus };
        show($('drawer'));
        renderDrawer();
        renderSel();
    }

    function closeDrawer() {
        if (!state.drawer) { return; }
        state.drawer = null;
        hide($('drawer'));
        renderSel();
    }

    function pickForPicture(which, c) {
        var d = state.dual;
        if (!d) { return; }
        var other = which === 'main' ? d.ch : state.current;
        if (other && other.GuideNumber === c.GuideNumber) { toast(c.GuideName + ' is already on the other side'); return; }
        if (which === 'main') { if (!isPlayingCh(c)) { tune(c); } }
        else if (c.GuideNumber !== d.ch.GuideNumber) { startDual('split', c); }
    }

    function drawerKey(k) {
        var dr = state.drawer, n = dr.items.length;
        if (!n) { if (k === KEY.RETURN || k === KEY.ESC || k === KEY.BACKSPACE || k === KEY.UP || k === KEY.DOWN) { closeDrawer(); } return true; }
        if (k === KEY.LEFT || k === KEY.RIGHT) {
            dr.focus = Math.max(0, Math.min(n - 1, dr.focus + (k === KEY.LEFT ? -1 : 1)));
            var fs = dr.items[dr.focus].side;          // leave: outline the picture this choice keeps
            if (fs) { state.dual.sel = whichAt(fs); flashSel(); }
            renderDrawer();
            renderSel();
        }
        else if (k === KEY.CH_UP || k === KEY.PAGE_UP || k === KEY.CH_DOWN || k === KEY.PAGE_DOWN) {
            if (dr.kind === 'leave') { return true; }     // two choices: Left/Right only (they move the dimming too)
            dr.focus = Math.max(0, Math.min(n - 1, dr.focus + (k === KEY.CH_DOWN || k === KEY.PAGE_DOWN ? 6 : -6))); renderDrawer();
        }
        else if (k === KEY.ENTER) {
            var it = dr.items[dr.focus];
            if (!it.keep) { closeDrawer(); }
            it.fn(dr);
            if (it.keep && state.drawer === dr) { openDrawerKeep(dr); }
        }
        else if (k === KEY.DOWN && dr.kind !== 'leave' && dr.fromPicture) { closeDrawer(); flashSel(); }   // back to the pictures, as it came
        else if (k === KEY.DOWN && dr.kind !== 'leave') { closeDrawer(); openBar2(dr.kind === 'channels' && !dr.fromButton ? null : dr.kind === 'channels' ? 'chans' : 'set'); }
        else if (k === KEY.RETURN || k === KEY.ESC || k === KEY.BACKSPACE || k === KEY.UP || k === KEY.DOWN) { closeDrawer(); }
        else { return false; }
        return true;
    }

    // Refresh a settings row in place (values changed), keeping the focus.
    function openDrawerKeep(dr) {
        var f = dr.focus;
        openDrawer(dr.kind);
        if (state.drawer) { state.drawer.focus = f; renderDrawer(); }
    }

    function renderDrawer() {
        var dr = state.drawer;
        if (!dr) { return; }
        $('drawer-title').textContent = dr.title;
        var row = $('drawer-row'), leave = dr.kind === 'leave';
        row.innerHTML = '';
        $('drawer').classList.toggle('leave', leave);
        row.className = 'drawer-row' + (leave ? ' leave' : '');
        $('drawer-hint').classList.toggle('hidden', !leave);
        if (leave) {
            for (var li = 0; li < dr.items.length; li++) {
                var lt = dr.items[li], tile = node('div', 'dtile leave pic-' + lt.side + (li === dr.focus ? ' focused' : '')), lsrc = state.logos[lt.keepCh.GuideNumber];
            tile.appendChild(node('span', 'dt-side', lt.side === 'left' ? 'Left' : 'Right'));
                if (lsrc) { tile.appendChild(logoTile(lsrc, function (tl) { if (tl.parentNode) { tl.parentNode.removeChild(tl); } })); }
                var txt = node('div', 'dt-text');
                txt.appendChild(node('div', 'dt-label', lt.label));
                txt.appendChild(node('div', 'dt-sub', lt.sub));
                tile.appendChild(txt);
                row.appendChild(tile);
            }
            hide($('drawer-more-l')); hide($('drawer-more-r'));
            return;
        }
        // Only the tiles near the focus are drawn (the channel row can hold 200).
        var from = Math.max(0, Math.min(dr.focus - 3, dr.items.length - 7)), to = Math.min(dr.items.length, from + 7);
        for (var i = from; i < to; i++) {
            var it = dr.items[i], t = node('div', 'dtile' + (i === dr.focus ? ' focused' : '') + (it.ch ? ' ch' : ''));
            if (it.ch) {
                var top = node('div', 'dt-top');
                top.appendChild(node('span', 'dt-num', it.ch.GuideNumber));
                var src = state.logos[it.ch.GuideNumber];
                if (src) { top.appendChild(logoTile(src, function (tile) { if (tile.parentNode) { tile.parentNode.removeChild(tile); } })); }
                t.appendChild(top);
                var ps = picSideOf(it.ch);
                if (ps) { t.className += ' pic-' + ps; top.appendChild(node('span', 'dt-side', ps === 'left' ? 'Left' : 'Right')); }
                else if (isPlayingCh(it.ch)) { t.className += ' on'; }
            }
            t.appendChild(node('div', 'dt-label', it.label));
            if (it.value) { t.appendChild(node('div', 'dt-value', it.value)); }
            if (it.sub) { t.appendChild(node('div', 'dt-sub', it.sub)); }
            row.appendChild(t);
        }
        $('drawer-more-l').classList.toggle('hidden', from === 0);
        $('drawer-more-r').classList.toggle('hidden', to >= dr.items.length);
    }

    function stopDualPlayer() {
        if (!av2) { return; }
        try { av2.stop(); } catch (e) { }
        try { av2.close(); } catch (e2) { }
    }

    function stopDual(quiet, keepMain) {
        var d = state.dual;
        if (!d) { return; }
        DualCoord.clear();
        var mainSilent = d.audio === 'sub';
        state.dual = null;
        state.dualToken++;
        clearInterval(d.poll);
        clearInterval(d.subPoll);
        clearInterval(d.quick);
        clearInterval(d.watch);
        clearSubTimers(d.subTimers);
        noteDual('second closed');
        stopDualPlayer();
        if (d.sess) { getText(TS_BASE + '/session/stop?slot=2&s=' + encodeURIComponent(d.sess), 2000, function () { }); }
        hide($('dvbsub2'));
        hide($('spinner2'));
        hideBar2();
        closeDrawer();
        renderDualTags();
        applyAspect();
        if (mainSilent && !keepMain && state.current) { reopenMain(); }   // it was playing without sound
        if (state.current) { applySubtitles(true); }
        syncRadio();                                  // no toast: the picture going is message enough
    }

    // ------------------------------------------------------------------
    // Instant replay: the last 10 seconds again, then back to live (or on from where you were).
    // Slow motion (default): the TV's player has none for live streams, so the rewind service
    // stretches the replay's timestamps (service/retime.js) and leaves out the sound.
    // ------------------------------------------------------------------
    function instantReplay() {
        if (!state.current) { return; }
        if (state.ts.mode !== 'relay' || !state.ts.session) {
            toast(settings.rewind === 'off' ? 'Instant replay needs Rewind on (Settings → Rewind & replay → Mode)' : 'Instant replay isn\'t available right now');
            return;
        }
        var tl = timeline(), live = liveNowT();
        if (tl.posT === undefined || live === null) { toast('Nothing recorded yet'); return; }
        var from = tl.posT, start = Math.max(tl.oldestT + 0.5, from - REPLAY_S);
        if (start >= live - TS_CATCHUP_S) { start = live - TS_CATCHUP_S - 1; }   // closer than that counts as live
        if (from - start < 3 || start < tl.oldestT) { toast('Nothing recorded yet'); return; }
        if (lockRefuses(start)) { return; }
        var toLive = state.ts.atLive && !state.paused;
        endReplay();
        cancelScrub();
        clearPause();
        var k = settings.replaySlow === false ? 0 : (settings.replaySpeed === 4 ? 4 : 2);
        var r = state.replay = { start: start, endT: from, toLive: toLive, slow: k, focus: 'speed' };
        replayOpen(r, start);
        $('replay').classList.remove('hidden');
        renderReplay();
        r.timer = setInterval(function () {
            if (state.replay !== r) { return; }
            if (r.token !== state.playToken) { endReplay(); return; }   // something else took over
            var pos = playPos(), now = Date.now();
            if (state.paused && r.at) { r.until += now - r.at; }       // paused: the safety stop waits too
            r.at = now;
            renderReplay();
            if ((pos !== null && pos >= r.endT - 0.3) || now > r.until) { leaveReplay(r.toLive); }
        }, 400);
        if (state.barVisible) { hidePlayerBar(); }
    }

    // Play the replay from t at its current speed.
    function replayOpen(r, t) {
        openAt(t, false, r.slow);
        r.token = state.playToken;
        r.until = Date.now() + ((r.endT - t) * (r.slow || 1) + 10) * 1000;
    }

    var REPLAY_SPEEDS = [2, 4, 0];           // ½, ¼, normal (with sound)
    function speedLabel(k) { return k === 2 ? '½ speed' : k === 4 ? '¼ speed' : 'Normal speed'; }

    // Out of the replay: to live, or on from where you were (at normal speed).
    function leaveReplay(toLive) {
        var r = state.replay;
        if (!r) { return; }
        endReplay();
        if (toLive) { goLive(true); }
        else { openAt(r.endT, false); }
    }

    function replayAction(f) {
        var r = state.replay;
        if (f === 'again') { replayOpen(r, r.start); }
        else if (f === 'speed') {
            var pos = playPos();
            r.slow = REPLAY_SPEEDS[(REPLAY_SPEEDS.indexOf(r.slow) + 1) % REPLAY_SPEEDS.length];
            settings.replaySlow = r.slow !== 0;
            if (r.slow) { settings.replaySpeed = r.slow; }
            saveSettings();
            replayOpen(r, pos !== null && pos < r.endT - 1 ? pos : r.start);
        }
        else if (f === 'live') { leaveReplay(true); return; }
        else if (f === 'exit') { leaveReplay(r.toLive); return; }
        renderReplay();
    }

    // The replay card: progress, and Again / speed / Live / Exit. Back exits.
    function replayKey(e) {
        var r = state.replay, k = e.keyCode;
        if (!r || state.mode !== 'list' || state.panelOpen) { return false; }
        var keys = ['again', 'speed', 'live', 'exit'], i = keys.indexOf(r.focus);
        if (k === KEY.LEFT || k === KEY.RIGHT) { r.focus = keys[Math.max(0, Math.min(keys.length - 1, i + (k === KEY.LEFT ? -1 : 1)))]; renderReplay(); }
        else if (k === KEY.ENTER) { replayAction(r.focus); }
        else if (k === KEY.RETURN || k === KEY.ESC || k === KEY.BACKSPACE) { replayAction('exit'); }
        else if (k === KEY.RED || k === KEY.REWIND) { replayAction('again'); }
        else if (k === KEY.FF) { replayAction('live'); }
        else if (k === KEY.UP || k === KEY.DOWN) { }
        else { return false; }                 // CH, numbers, guide...: carry on as normal (the replay ends)
        e.preventDefault();
        return true;
    }

    function renderReplay() {
        var r = state.replay;
        if (!r) { return; }
        var pos = playPos(), f = pos === null ? 0 : Math.max(0, Math.min(1, (pos - r.start) / (r.endT - r.start)));
        $('replay-fill').style.width = (f * 100) + '%';
        var keysSig = r.slow + '|' + r.focus;
        if (r.keysSig === keysSig) { return; }
        r.keysSig = keysSig;
        $('replay-speed').textContent = speedLabel(r.slow) + (r.slow ? ', no sound' : '');
        var row = $('replay-keys');
        row.innerHTML = '';
        var defs = [['again', '&#8634;', 'Again'], ['speed', r.slow === 4 ? '&#188;' : r.slow === 2 ? '&#189;' : '1&times;', speedLabel(REPLAY_SPEEDS[(REPLAY_SPEEDS.indexOf(r.slow) + 1) % REPLAY_SPEEDS.length])],
            ['live', '&#9679;', 'Live'], ['exit', '&#10005;', 'Exit replay']];
        for (var i = 0; i < defs.length; i++) {
            var it = node('span', 'pk2' + (r.focus === defs[i][0] ? ' focus' : ''));
            var b = node('b', defs[i][0] === 'live' ? 'dot' : '');
            b.innerHTML = defs[i][1];
            it.appendChild(b);
            it.appendChild(node('i', null, defs[i][0] === 'speed' ? 'Change to ' + defs[i][2].toLowerCase() : defs[i][2]));
            row.appendChild(it);
        }
    }

    function endReplay() {
        var r = state.replay;
        if (!r) { return; }
        clearInterval(r.timer);
        state.replay = null;
        hide($('replay'));
    }

    // ------------------------------------------------------------------
    // Parental lock: programmes rated at or above the chosen level need a 4-digit PIN.
    // Ratings come from the guide or TMDB; programmes with no rating are not blocked.
    // Once opened with the PIN, a programme stays open until it ends.
    // ------------------------------------------------------------------
    function ratingLevel(v) {
        var t = String(v || '').trim().toUpperCase().replace(/^(TV-[A-Z0-9]+)-[A-Z]+$/, '$1');   // TV-14-V → TV-14
        if (/^(U|UC|G|TV-Y|TV-G|E)$/.test(t)) { return 0; }
        if (/^(PG|TV-Y7|TV-Y7-FV|TV-PG)$/.test(t)) { return 1; }
        if (/^(12A|PG-13|TV-14)$/.test(t)) { return 2; }
        if (/^(R18\+?|R|NC-17|TV-MA|X|X18\+?|MA ?15\+?)$/.test(t)) { return /^MA/.test(t) ? 3 : 4; }
        // Plain ages: 12, 16+, 18+, DVB minimum ages…
        var m = /^(\d{1,2})\+?$/.exec(t);
        if (m) {
            var age = +m[1];
            return age >= 18 ? 4 : age >= 15 ? 3 : age >= 12 ? 2 : age >= 7 ? 1 : 0;
        }
        return -1;
    }

    function lockLabel() {
        for (var i = 0; i < LOCK_LEVELS.length; i++) { if (LOCK_LEVELS[i].level === settings.lockLevel) { return LOCK_LEVELS[i].label; } }
        return 'Off';
    }

    // The programme on now if the lock keeps it from this channel, else null.
    function lockedProg(ch) {
        var nn = ch && nowNext(ch.GuideNumber), s = ch && src(ch), hn = s && s !== ch ? nowNext(s.GuideNumber) : null;
        return lockedAt(ch, nn && nn.now) || lockedAt(ch, hn && hn.now);   // the HD copy playing may list it differently
    }

    // The same at clock time t (for rewinding), by either copy's listings.
    function lockedAtT(ch, t) {
        if (!ch) { return null; }
        var s = src(ch);
        return lockedAt(ch, progAt(ch.GuideNumber, t)) || (s && s !== ch ? lockedAt(ch, progAt(s.GuideNumber, t)) : null);
    }

    // p if the lock keeps it from this channel. A PIN opens a programme while it is on, and for
    // as long as the rewind it was opened in lasts ('*': opened with no rewind yet, bound to the
    // next one). A new channel's rewind starts afresh.
    function lockedAt(ch, p) {
        if (!settings.lockLevel || !ch || !p || ratingLevel(p.Rating) < settings.lockLevel) { return null; }
        var u = state.unlocked[ch.GuideNumber + '|' + p.StartTime];
        return u && (p.EndTime > nowSec() || (u !== '*' && u === state.ts.session)) ? null : p;
    }

    // A new main rewind: programmes opened just before it belong to it.
    function bindUnlocks(id) {
        for (var k in state.unlocked) { if (state.unlocked.hasOwnProperty(k) && state.unlocked[k] === '*') { state.unlocked[k] = id; } }
    }

    // Behind live (paused, rewound, replaying): the main picture's moment on screen, on the
    // service timeline. Null at live.
    function mainBehindPos() {
        if (state.ts.mode !== 'relay' || !state.ts.session || state.ts.atLive) { return null; }
        return playPos();
    }

    // The locked programme on screen in the main picture: behind live, the one being watched
    // there, not the one on live.
    function mainLocked(c) {
        var pos = mainBehindPos();
        return pos !== null ? lockedAtT(c, svcToClock(pos)) : lockedProg(c);
    }

    // The same for the second picture.
    function subLocked(d) {
        var pos = d.ch && (d.paused || subBehind(d) >= 2) ? subPos(d) : null;
        return pos !== null && pos !== undefined ? lockedAtT(d.ch, subToClock(d, pos)) : lockedProg(d.ch);
    }

    function sameProg(a, b) { return !!a && !!b && a.StartTime === b.StartTime && a.Title === b.Title; }

    // pos: the lock came up behind live, at that moment of the main recording. The rewind is
    // kept (for up to 10 minutes) so the PIN carries on from there.
    function showLock(ch, p, pos) {
        if (state.lock && state.lock.ch.GuideNumber === ch.GuideNumber && sameProg(state.lock.p, p)) { return; }
        closeDrawer();                                  // side by side's rows can't be used over the lock screen
        bar2CancelScrub();                              // a preview is dropped, not restored (that would play under the lock)
        hideBar2();
        endLockKeep();
        clearTimeout(state.bannerTimer);
        hide($('banner'));                              // it only repeats the lock card's title and rating
        state.lock = { ch: ch, p: p, entered: '', msg: '', pos: pos === undefined ? null : pos };
        if (state.lock.pos !== null) { startLockKeep(); }
        hide($('spinner'));
        endLoaderCard();
        endReplay();
        renderPin();
        syncRadio();
    }

    function hideLock() {
        endLockKeep();
        if (!state.lock) { return; }
        state.lock = null;
        renderPin();
    }

    // While a behind-live lock is up, keep its rewind session (the service frees an idle one).
    function startLockKeep() {
        var sid = state.ts.session, until = Date.now() + 600000;
        tsHold(true);
        state.lockKeep = setInterval(function () {
            var L = state.lock;
            if (!L || L.pos === null || state.ts.session !== sid) { endLockKeep(); return; }
            if (Date.now() > until) { lockToLive(); return; }   // left for long: let the tuner go
            getJSON(TS_BASE + '/status?s=' + encodeURIComponent(sid), 3000, function () { });
        }, 15000);
    }
    function endLockKeep() { clearInterval(state.lockKeep); state.lockKeep = null; }

    // A behind-live lock becomes an ordinary one: the rewind is dropped and the PIN opens live.
    function lockToLive() {
        var L = state.lock;
        endLockKeep();
        if (!L) { return; }
        L.pos = null;
        state.playToken++;
        tsStop();
        var lp = lockedProg(L.ch);
        if (lp && !sameProg(lp, L.p)) { state.lock = null; showLock(L.ch, lp); }
        else if (lp) { renderPin(); }
        else { hideLock(); state.retries = 0; startPlayback(L.ch); syncRadio(); }
    }

    // Unlocked or no longer locked: carry on where the lock came up (live, or behind it).
    function leaveLock(c) {
        var pos = state.lock && state.lock.pos;
        hideLock();
        state.retries = 0;
        if (pos !== null && pos !== undefined && state.ts.session && state.ts.mode === 'relay') { openAt(pos, false); }
        else { startPlayback(c); }
        syncRadio();
    }

    // Every 15 s, and when guide data or ratings change: lock or unlock the channel on screen.
    function checkLock() {
        var c = state.current;
        lockEdge();
        // The second picture too: a locked programme reached there closes it.
        if (state.dual && state.dual.ch && subLocked(state.dual)) {
            var dn = state.dual.ch.GuideName;
            stopDual(true);
            toast(dn + ': this programme needs the PIN. Watch it full screen to enter it.');
        }
        if (state.lock) {
            var L = state.lock;
            if (!c || c.GuideNumber !== L.ch.GuideNumber) { hideLock(); return; }
            var p = L.pos !== null ? lockedAtT(c, svcToClock(L.pos)) : lockedProg(c);
            if (!p) { leaveLock(c); }
            else if (!sameProg(p, L.p)) { var lpos = L.pos; state.lock = null; showLock(c, p, lpos === null ? undefined : lpos); }
            return;
        }
        if (!c || state.zapTimer) { return; }
        var pos = mainBehindPos();
        var lp = mainLocked(c);
        if (!lp) { return; }
        state.playToken++;
        if (pos !== null) { stopPlayback(); showLock(c, lp, pos); }   // behind live: keep the rewind
        else { stopPlayback(); tsStop(); showLock(c, lp); }
    }

    // Check again the moment the programme on screen ends, not up to 15 s later.
    function lockEdge() {
        clearTimeout(state.lockEdgeTimer);
        if (!settings.lockLevel) { return; }
        var now = nowSec(), ends = [], pos = state.lock ? null : mainBehindPos();
        if (pos !== null && !state.paused) {
            // Behind live: when the programme being watched there ends (slow motion runs k times slower).
            var cl = svcToClock(pos), pa = state.current && progAt(state.current.GuideNumber, cl);
            if (pa && pa.EndTime > cl) { ends.push(now + (pa.EndTime - cl) * (state.ts.slowK || 1)); }
        } else if (pos === null) {
            var nm = state.current && nowNext(state.current.GuideNumber);
            if (nm && nm.now) { ends.push(nm.now.EndTime); }
        }
        var nd = state.dual && state.dual.ch && nowNext(state.dual.ch.GuideNumber);
        if (nd && nd.now) { ends.push(nd.now.EndTime); }
        if (!ends.length) { return; }
        var ms = (Math.min.apply(null, ends) - now) * 1000 + 500;
        if (ms > 0 && ms < 15000) { state.lockEdgeTimer = setTimeout(checkLock, ms); }
    }

    // After 5 wrong PINs in a row, each further try waits: 1 min, then 2, 4… (up to an hour).
    function pinFailsLoad() {
        if (state.pinLoaded) { return; }
        state.pinLoaded = true;
        try { var p = JSON.parse(window.localStorage.getItem('settee.pinwait') || 'null'); if (p) { state.pinFails = +p.f || 0; state.pinBlockUntil = +p.u || 0; } } catch (e) { }
    }
    function pinWait() {
        pinFailsLoad();
        var left = Math.ceil(((state.pinBlockUntil || 0) - Date.now()) / 1000);
        return left > 0 ? 'Too many wrong PINs. Try again in ' + (left > 90 ? Math.ceil(left / 60) + ' min.' : left + ' s.') : '';
    }
    // Kept on the TV, so closing and reopening the app doesn't give fresh tries.
    function pinResult(ok) {
        pinFailsLoad();
        if (ok) { state.pinFails = 0; state.pinBlockUntil = 0; }
        else {
            state.pinFails = (state.pinFails || 0) + 1;
            if (state.pinFails >= 5) { state.pinBlockUntil = Date.now() + Math.min(3600000, 60000 * Math.pow(2, state.pinFails - 5)); }
        }
        try { window.localStorage.setItem('settee.pinwait', JSON.stringify({ f: state.pinFails, u: state.pinBlockUntil || 0 })); } catch (e) { }
    }

    function lockDigit(d) {
        var L = state.lock;
        var wait = pinWait();
        if (wait) { L.entered = ''; L.msg = wait; renderPin(); return; }
        L.entered += d;
        L.msg = '';
        if (L.entered.length === 4) {
            pinResult(L.entered === settings.pin);
            if (L.entered === settings.pin) {
                // Open it by both copies' listings (the HD copy may list it with another start).
                var u = L.pos !== null && state.ts.session ? state.ts.session : '*';
                var t = L.pos !== null ? svcToClock(L.pos) : nowSec(), s = src(L.ch);
                var ps = [L.p, progAt(L.ch.GuideNumber, t), s && s !== L.ch ? progAt(s.GuideNumber, t) : null];
                for (var i = 0; i < ps.length; i++) { if (ps[i]) { state.unlocked[L.ch.GuideNumber + '|' + ps[i].StartTime] = u; } }
                leaveLock(L.ch);
                return;
            }
            L.entered = '';
            L.msg = pinWait() || 'Wrong PIN. Try again.';
        }
        renderPin();
    }

    var PIN_PAD = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'del'];

    function pinDigit(P, d) {
        var wait = pinWait();
        if (wait) { P.entered = ''; P.err = wait; renderPin(); return; }
        P.entered += d;
        P.err = '';
        if (P.entered.length === 4) {
            var pin = P.entered, r = P.cb(pin);
            pinResult(r === true);
            if (state.pin === P) {
                if (r === true) { closePin(false); }
                else { P.entered = ''; P.err = pinWait() || (typeof r === 'string' ? r : 'Try again.'); renderPin(); }
            }
            return;
        }
        renderPin();
    }

    // PIN prompt (Settings). cb(pin) returns true to close, or a message to show and ask again.
    function askPin(title, msg, cb, onBack) {
        state.pin = { title: title, msg: msg, err: '', entered: '', pad: 0, cb: cb, back: onBack };
        layers.push('pin', onPinKey);
        renderPin();
    }

    function closePin(cancelled) {
        var P = state.pin;
        if (!P) { return; }
        state.pin = null;
        layers.pop('pin');
        renderPin();
        if (cancelled && P.back) { P.back(); }
    }

    function onPinKey(e) {
        var P = state.pin, k = e.keyCode;
        if (k >= 48 && k <= 57) { pinDigit(P, String(k - 48)); }
        else if (k === KEY.LEFT) { P.pad = (P.pad + PIN_PAD.length - 1) % PIN_PAD.length; renderPin(); }
        else if (k === KEY.RIGHT) { P.pad = (P.pad + 1) % PIN_PAD.length; renderPin(); }
        else if (k === KEY.ENTER) {
            var v = PIN_PAD[P.pad];
            if (v === 'del') { P.entered = P.entered.slice(0, -1); P.err = ''; renderPin(); }
            else { pinDigit(P, v); }
        }
        else if (k === KEY.RETURN || k === KEY.ESC || k === KEY.BACKSPACE) { closePin(true); }
        else if (k === KEY.EXIT) { exitApp(); }
        else { return; }
        e.preventDefault();
    }

    var LOCK_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4.8" y="10.4" width="14.4" height="10.8" rx="2.6" fill="currentColor"/><path d="M7.9 10.4V7.7a4.1 4.1 0 0 1 8.2 0v2.7" fill="none" stroke="currentColor" stroke-width="2.4"/></svg>';

    // The lock screen sits behind the panels (#lock); a PIN prompt from Settings is on top (#pin).
    // Includes an on-screen 0-9 keypad for SolarCell (D-pad only) remotes; physical 0-9 still work.
    function pinCard(el, titleNodes, msg, isErr, foot, n, padIdx, withChannels) {
        el.innerHTML = '';
        var ic = node('div', 'pin-icon'); ic.innerHTML = LOCK_SVG; el.appendChild(ic);
        var t = node('div', 'pin-title');
        for (var i = 0; i < titleNodes.length; i++) { t.appendChild(typeof titleNodes[i] === 'string' ? document.createTextNode(titleNodes[i]) : titleNodes[i]); }
        el.appendChild(t);
        el.appendChild(node('div', 'pin-msg' + (isErr ? ' err' : ''), msg));
        var dots = node('div', 'pin-dots');
        for (var j = 0; j < 4; j++) { dots.appendChild(node('span', j < n ? 'on' : '')); }
        el.appendChild(dots);
        var pad = node('div', 'pin-pad');
        for (var d = 0; d < PIN_PAD.length; d++) {
            var pv = PIN_PAD[d];
            pad.appendChild(node('span', (pv === 'del' ? 'del' : '') + (padIdx === d ? ' focused' : ''), pv === 'del' ? '\u232B' : pv));
        }
        el.appendChild(pad);
        if (withChannels) { el.appendChild(node('div', 'pin-alt' + (padIdx === PIN_PAD.length ? ' focused' : ''), 'Channel list')); }
        el.appendChild(node('div', 'pin-foot', foot));
    }

    function renderPin() {
        var P = state.pin, L = state.lock;
        if (P) { pinCard($('pin-card'), [P.title], P.err || P.msg, !!P.err, '\u25C0 \u25B6 choose digit    OK enter    0\u20139 direct    \u21A9 cancel', P.entered.length, P.pad || 0, false); show($('pin')); }
        else { hide($('pin')); }
        if (L) {
            if (L.pad === undefined) { L.pad = 0; }
            pinCard($('lock-card'), [ratingBadge(L.p.Rating), L.p.Title || ''],
                L.msg || L.ch.GuideNumber + '  ' + (L.ch.GuideName || '') + '   \u00B7   Locked: enter your PIN to watch', !!L.msg,
                '\u25C0 \u25B6 choose digit    OK enter    ' + (L.pos !== null ? '\u21A9 live    ' : '') + 'CH change channel', L.entered.length, L.pad, true);
            show($('lock'));
        } else { hide($('lock')); }
    }

    // Settings → Parental lock. Changing anything there needs the PIN.
    function openLockMenu() {
        function go() {
            if (state.mode !== 'options') { openSettings(); }
            var f = 0;
            for (var i = 0; i < LOCK_LEVELS.length; i++) { if (LOCK_LEVELS[i].level === settings.lockLevel) { f = i; } }
            state.setPane = 'rows';
            state.set = [{ id: 'lock', focus: f }];
            renderSettings();
        }
        if (!settings.pin) { go(); return; }
        askPin('Parental lock', 'Enter your PIN', function (pin) { if (pin !== settings.pin) { return 'Wrong PIN. Try again.'; } setTimeout(go, 0); return true; });
    }

    // New PIN, typed twice. done() once saved.
    function choosePin(done, again0) {
        askPin('Choose a PIN', again0 ? 'Those didn\'t match. Choose four digits again' : 'Four digits you\'ll remember', function (first) {
            setTimeout(function () {
                askPin('Choose a PIN', 'Enter it again', function (again) {
                    if (again !== first) { setTimeout(function () { choosePin(done, true); }, 0); return true; }
                    settings.pin = first;
                    saveSettings();
                    if (done) { setTimeout(done, 0); }
                    return true;
                });
            }, 0);
            return true;
        });
    }

    function setLockLevel(level) {
        function apply() {
            settings.lockLevel = level;
            if (!level) { state.unlocked = {}; }          // keep the PIN so turning lock back on doesn't re-create it
            saveSettings();
            toast('Parental lock: ' + lockLabel());
            if (state.mode === 'options') { renderSettings(); }
            checkLock();
        }
        if (level && !settings.pin) { choosePin(apply); } else { apply(); }
    }

    // ------------------------------------------------------------------
    // Reminders: set from the TV guide on a later programme. A minute before it starts a card
    // offers to switch to it (or, if chosen in Settings, the app switches straight away).
    // Kept with the settings, so they survive a restart: one whose programme started while the
    // app was closed shows when it opens, if the programme is still on. Only while the app runs.
    // ------------------------------------------------------------------
    function reminderIndex(gn, start) {
        for (var i = 0; i < settings.reminders.length; i++) {
            if (settings.reminders[i].gn === gn && settings.reminders[i].start === start) { return i; }
        }
        return -1;
    }

    function hasReminder(ch, p) { return !!(ch && p && !p.gap && reminderIndex(ch.GuideNumber, p.StartTime) >= 0); }

    function pruneReminders() {
        var t = nowSec(), keep = [];
        for (var i = 0; i < settings.reminders.length; i++) { if (settings.reminders[i].end > t) { keep.push(settings.reminders[i]); } }
        if (keep.length !== settings.reminders.length) { settings.reminders = keep; saveSettings(); }
    }

    function toggleReminder(ch, p) {
        if (!ch || !p || p.gap) { return; }
        var i = reminderIndex(ch.GuideNumber, p.StartTime);
        if (i >= 0) {
            settings.reminders.splice(i, 1);
            toast('Reminder removed: ' + p.Title);
        } else {
            pruneReminders();
            if (settings.reminders.length >= 50) { toast('That\'s 50 reminders. Remove some in Settings → Channels & guide → Reminders.', true); return; }
            settings.reminders.push({ gn: ch.GuideNumber, start: p.StartTime, end: p.EndTime, title: p.Title || '' });
            settings.reminders.sort(function (a, b) { return a.start - b.start; });
            toast('Reminder set: ' + p.Title + ', ' + whenLabel(p.StartTime) + ' on ' + ch.GuideName);
        }
        saveSettings();
    }

    function removeReminder(gn, start) {
        var i = reminderIndex(gn, start);
        if (i >= 0) { settings.reminders.splice(i, 1); saveSettings(); }
    }

    function checkReminders() {
        if (!state.lineup.length || state.scan.running) { return; }   // a scan has the tuners: remind after it
        pruneReminders();
        var t = nowSec(), fired = false;
        for (var i = 0; i < settings.reminders.length; i++) {
            var r = settings.reminders[i];
            if (r.fired || r.start - REMIND_EARLY_S > t) { continue; }
            r.fired = fired = true;
            var ch = lineupCh(r.gn);
            if (ch && !isPlayingCh(ch)) { state.remindQueue.push({ r: r, ch: ch }); }
        }
        if (!fired) { return; }
        saveSettings();
        if (!state.remind) { nextReminder(); }
    }

    // Show the next due reminder, or switch to it if that's the setting (not while typing).
    function nextReminder(noAuto) {
        clearTimeout(state.remindTimer);
        var it = state.remind = state.remindQueue.shift() || null, box = $('remind');
        if (!it) { hide(box); return; }
        // During a scan, or a PIN / key / setup screen that takes the keys: hold it until that's done.
        if (state.scan.running || state.mode === 'pin' || state.mode === 'keys' || state.mode === 'setup') {
            state.remindQueue.unshift(it); state.remind = null; hide(box);
            clearTimeout(state.remindRetry);
            state.remindRetry = setTimeout(function () { if (!state.remind && state.remindQueue.length) { nextReminder(); } }, 5000);
            return;
        }
        if (settings.remindAuto && !noAuto && state.mode !== 'setup' && state.mode !== 'keys' && state.mode !== 'pin') { watchReminder(it, true); return; }
        var t = nowSec();
        $('remind-when').textContent = it.r.start > t ? 'Starts at ' + hhmm(it.r.start) : 'Started at ' + hhmm(it.r.start);
        $('remind-title').textContent = it.r.title;
        $('remind-ch').textContent = it.ch.GuideNumber + '  ' + (it.ch.GuideName || '');
        setLogoSlot($('remind-logo'), it.ch);
        show(box);
        state.remindTimer = setTimeout(function () { nextReminder(true); }, REMIND_SHOW_MS);
    }

    function watchReminder(it, auto) {
        hide($('remind'));
        state.remind = null;
        if (state.mode === 'guide') { closeGuide(); }
        else if (state.mode === 'options') { closeOptions(); }
        else if (state.mode === 'dialog') { closeDialog(); }
        if (!isPlayingCh(it.ch)) { tune(it.ch); }
        state.focus = Math.max(0, indexOfGN(state.view, it.ch.GuideNumber));
        closePanel();
        if (auto) { toast('Switched to ' + it.ch.GuideName + ' for ' + it.r.title); }
        nextReminder(true);
    }

    // OK / Back while a reminder card is up. True if the key was used.
    function onRemindKey(e) {
        // Only over the picture: in the guide, Settings or a dialog, OK and Back keep their jobs.
        if (!state.remind || state.mode !== 'list' || state.panelOpen || state.scan.running || (document.activeElement && document.activeElement.tagName === 'INPUT')) { return false; }
        if (e.keyCode === KEY.ENTER) { watchReminder(state.remind, false); }
        else if (e.keyCode === KEY.RETURN || e.keyCode === KEY.ESC || e.keyCode === KEY.BACKSPACE) { nextReminder(true); }
        else { return false; }
        e.preventDefault();
        return true;
    }

    // ------------------------------------------------------------------
    // Signal & tuners: the tuner's status.json, read every 2 seconds while open.
    // Percentages as HDHomeRun reports them; quality matters more than strength, and symbol
    // quality below 100 means data was lost in the last second (the picture breaks up).
    // ------------------------------------------------------------------
    function openSignal() {
        openDialog('Signal & tuners', '');
        state.dialogKind = 'signal';
        state.sigTok = (state.sigTok || 0) + 1;
        hide($('dialog-body'));
        var box = $('dialog-rich');
        box.innerHTML = '';
        box.appendChild(node('div', 'sig-msg', 'Reading the tuner…'));
        show(box);
        $('dialog-foot').textContent = 'Updates every 2 seconds  ·  Press Back to close';
        signalTick();
    }

    function signalTick() {
        clearTimeout(state.sigTimer);
        if (state.mode !== 'dialog' || state.dialogKind !== 'signal') { return; }
        if (!state.device) { renderSignal(null, 'Not connected to a tuner.'); return; }
        var tok = state.sigTok;                          // a reopened Signal screen has its own loop
        getJSON(state.device.baseURL + '/status.json', 3000, function (err, tuners) {
            if (state.mode !== 'dialog' || state.dialogKind !== 'signal' || tok !== state.sigTok) { return; }
            renderSignal(err ? null : tuners, err ? 'Could not read the tuner (' + err.message + ').' : '');
            state.sigTimer = setTimeout(signalTick, 2000);
        });
    }

    // ------------------------------------------------------------------
    // Channel scan, run by the tuner itself (HDHomeRun HTTP API): POST /lineup.post?scan=start,
    // progress from /lineup_status.json. When it ends, the channel list and guide are reloaded.
    // The scan keeps running if this window is closed.
    // ------------------------------------------------------------------
    function openScan() {
        if (!state.device) { toast('Not connected to a tuner', true); return; }
        if (!state.scan.running) { state.scan.done = -1; state.scan.error = ''; }
        openDialog('Scan for channels', '');
        state.dialogKind = 'scan';
        hide($('dialog-body'));
        show($('dialog-rich'));
        renderScan();
        if (!state.scan.running) { scanPoll(true); }      // picks up a scan started elsewhere
    }

    function renderScan() {
        if (state.mode !== 'dialog' || state.dialogKind !== 'scan') { return; }
        var sc = state.scan, box = $('dialog-rich');
        box.innerHTML = '';
        if (sc.running) {
            box.appendChild(node('div', 'scan-big', 'Scanning… ' + sc.progress + '%'));
            var bar = node('div', 'scan-bar'), f = node('i');
            f.style.width = Math.max(0, Math.min(100, sc.progress)) + '%';
            bar.appendChild(f);
            box.appendChild(bar);
            box.appendChild(node('div', 'scan-p', sc.found + ' channels found so far.'));
            $('dialog-foot').textContent = 'Back closes this window; the scan carries on and the list updates when it ends';
        } else if (sc.done >= 0) {
            box.appendChild(node('div', 'scan-big', 'Scan finished'));
            box.appendChild(node('div', 'scan-p', sc.done + ' channels. The channel list and guide have been updated.'));
            $('dialog-foot').textContent = 'Press Back to close';
        } else {
            box.appendChild(node('p', 'scan-p', 'The tuner searches every frequency again and rebuilds its channel list. Use it after a Freeview retune, or if channels are missing.'));
            box.appendChild(node('p', 'scan-p', 'It takes a few minutes. This TV stops playing while it runs, and other devices using the tuner may be interrupted. Favourites are kept.'));
            if (sc.error) { box.appendChild(node('p', 'scan-p err', sc.error)); }
            $('dialog-foot').textContent = 'OK  Start scan     ·     Back  Cancel';
        }
    }

    function startScan() {
        var sc = state.scan, base = state.device && state.device.baseURL;
        if (!base || sc.running || sc.starting) { return; }   // asked already: one scan at a time
        sc.error = '';
        sc.starting = true;
        getJSON(base + '/lineup_status.json', 3000, function (e0, st) {
            if (!e0 && st && st.ScanPossible === 0) { sc.starting = false; sc.error = 'The tuner says a scan isn\'t possible right now.'; renderScan(); return; }
            var source = (!e0 && st && st.Source) || 'Antenna';
            var xhr = new XMLHttpRequest();
            xhr.open('POST', base + '/lineup.post?scan=start&source=' + encodeURIComponent(source), true);
            xhr.timeout = 5000;
            xhr.onload = function () {
                sc.starting = false;
                if (xhr.status < 200 || xhr.status >= 300) { sc.error = 'The tuner refused the scan (HTTP ' + xhr.status + ').'; renderScan(); return; }
                // Let go of the tuner; carry on with the same channel afterwards. The channel list
                // is there behind the scan's window, so closing it doesn't leave a blank screen.
                sc.resumeGN = state.current ? state.current.GuideNumber : '';
                releaseTuner();
                openPanel();
                sc.running = true;
                sc.seen = false;                       // until the tuner reports the scan under way
                sc.startedAt = Date.now();
                sc.progress = 0;
                sc.found = 0;
                renderScan();
                clearTimeout(sc.timer);
                sc.timer = setTimeout(function () { scanPoll(false); }, 1500);
            };
            xhr.onerror = xhr.ontimeout = function () { sc.starting = false; sc.error = 'Could not reach the tuner.'; renderScan(); };
            xhr.send();
        });
    }

    function scanPoll(once) {
        var sc = state.scan;
        clearTimeout(sc.timer);
        if (!state.device) { return; }
        getJSON(state.device.baseURL + '/lineup_status.json', 3000, function (e, st) {
            if (!e) { sc.lastOk = Date.now(); }
            else if (sc.running && Date.now() - (sc.lastOk || sc.startedAt || Date.now()) > 15 * 60000) {
                // No answer from the tuner for 15 minutes: stop waiting, so channels can be changed again.
                sc.running = false;
                sc.error = 'Lost touch with the tuner during the scan. Check it, then try again.';
                renderScan();
                toast(sc.error, true);
                return;
            }
            if (!e && st && st.ScanInProgress) {
                sc.running = true;
                sc.seen = true;
                sc.progress = +st.Progress || 0;
                sc.found = +st.Found || 0;
            } else if (!e && sc.running && (sc.seen || Date.now() - (sc.startedAt || 0) > 15000)) {
                sc.running = false;
                finishScan();
                return;
            }
            renderScan();
            if (sc.running) { sc.timer = setTimeout(function () { scanPoll(false); }, 1500); }
            else if (!once && e) { sc.timer = setTimeout(function () { scanPoll(false); }, 3000); }   // tuner busy answering: keep trying
        });
    }

    function finishScan() {
        var sc = state.scan, dev = state.device;
        if (!state.remind && state.remindQueue.length) { setTimeout(function () { nextReminder(); }, 1500); }   // held during the scan
        getJSON(dev.LineupURL || (dev.baseURL + '/lineup.json'), 8000, function (e, lineup) {
            if (e || !lineup) { sc.done = 0; toast('Scan finished, but the new channel list could not be read. Restart the app.', true); renderScan(); return; }
            state.lineup = cleanLineup(lineup);
            updateHdPairs();
            sc.done = state.lineup.length;
            saveSettings();
            buildView();
            state.guideNextRefresh = 0;
            loadGuide(true);                               // channels may have moved: map the guide again
            toast('Channel scan finished: ' + sc.done + ' channels');
            renderScan();
            var ch = lineupCh(sc.resumeGN);
            sc.resumeGN = '';
            if (ch && !state.current && state.mode !== 'setup' && state.mode !== 'keys') { tune(ch); closePanel(); }
        });
    }

    function sigLevel(v) { return v >= 80 ? 'good' : v >= 60 ? 'fair' : 'poor'; }

    function renderSignal(tuners, msg) {
        var box = $('dialog-rich');
        box.innerHTML = '';
        var list = [];
        for (var i = 0; tuners && i < tuners.length; i++) { if (/^tuner/i.test(tuners[i].Resource || '')) { list.push(tuners[i]); } }
        if (!list.length) { box.appendChild(node('div', 'sig-msg', msg || 'The tuner gave no status.')); return; }
        var free = 0, mine = null, grid = node('div', 'sig-grid');
        for (var j = 0; j < list.length; j++) {
            var u = list[j], busy = !!(u.VctNumber || u.TargetIP || u.Frequency);
            var here = busy && !!state.current && String(u.VctNumber) === String(src(state.current).GuideNumber);   // the HD (or SD) copy actually streamed
            var here2 = busy && !here && !!state.dual && String(u.VctNumber) === String(src(state.dual.ch).GuideNumber);   // the second picture
            if (!busy) { free++; }
            if (here && !mine) { mine = u; }
            var card = node('div', 'sig-t' + (here ? ' here' : '') + (busy ? '' : ' free'));
            var head = node('div', 'sig-h');
            head.appendChild(node('span', 'sig-n', 'Tuner ' + (j + 1)));
            head.appendChild(node('span', 'sig-s', !busy ? 'Free' : here ? 'This TV' : here2 ? 'This TV (second picture)' : 'In use' + (u.TargetIP ? ' by ' + u.TargetIP : '')));
            card.appendChild(head);
            if (busy) {
                card.appendChild(node('div', 'sig-ch', [u.VctNumber, u.VctName].filter(function (x) { return x; }).join('  ') ||
                    (u.Frequency ? (u.Frequency / 1e6).toFixed(1) + ' MHz' : '')));
                var m = [['Strength', u.SignalStrengthPercent], ['Quality', u.SignalQualityPercent], ['Symbol quality', u.SymbolQualityPercent]];
                for (var q = 0; q < m.length; q++) {
                    if (typeof m[q][1] !== 'number') { continue; }
                    var v = Math.max(0, Math.min(100, m[q][1]));
                    var row = node('div', 'sig-m ' + sigLevel(q === 2 && v < 100 ? Math.min(v, 59) : v));
                    row.appendChild(node('span', 'ml', m[q][0]));
                    var bar = node('span', 'mb'), fill = node('i');
                    fill.style.width = v + '%';
                    bar.appendChild(fill);
                    row.appendChild(bar);
                    row.appendChild(node('span', 'mv', Math.round(v) + '%'));
                    card.appendChild(row);
                }
            }
            grid.appendChild(card);
        }
        var sum = node('div', 'sig-sum'), say = node('span');
        sum.appendChild(say);
        if (mine && typeof mine.SignalQualityPercent === 'number') {
            var sq = mine.SignalQualityPercent, sy = typeof mine.SymbolQualityPercent === 'number' ? mine.SymbolQualityPercent : 100;
            var lvl = sy < 100 || sq < 60 ? 'poor' : sq < 80 ? 'fair' : 'good';
            sum.className += ' ' + lvl;
            say.appendChild(node('b', null, lvl === 'good' ? 'Good signal' : lvl === 'fair' ? 'Usable signal' : 'Weak signal'));
            say.appendChild(document.createTextNode(lvl === 'good' ? ' on ' + state.current.GuideName + '.' :
                lvl === 'fair' ? ': ' + state.current.GuideName + ' may break up now and then.' :
                ': the picture may break up. Check the aerial, its cable and connections.'));
        } else {
            say.appendChild(node('b', null, state.current ? 'Signal' : 'Nothing playing'));
            say.appendChild(document.createTextNode(state.current ? ': couldn\'t tell which tuner this TV is using.' : '. Pick a channel to see its signal.'));
        }
        sum.appendChild(node('span', 'sig-free', free + ' of ' + list.length + ' tuners free'));
        box.appendChild(sum);
        box.appendChild(grid);
    }

    // ------------------------------------------------------------------
    // Settings: a panel docked to the right edge, organised like TV settings. The top level shows
    // each setting with its current value; OK or Right opens a section or a list of choices (the
    // current one ticked). Left or Back goes up a level; Back at the top closes.
    // Opens with the player bar's Settings button.
    // ------------------------------------------------------------------
    var ASPECT_SHORT = { '16:9': '16:9', auto: 'Auto', '4:3': '4:3' };
    var REWIND_HELP = {
        smart: 'Go back up to 30 s any time (held briefly, never saved). Pausing longer and going back further use Save to',
        always: 'Records everything to a USB stick, up to 2 hours',
        off: 'No rewind: nothing is saved (HD channels pass through the app for their sound)'
    };

    function settingsCategories() {
        var cats = [];
        if (state.current) {
            cats.push({ id: 'watch', label: 'Now watching', desc: 'Restart, favourites, PiP, Side by Side, sleep timer & channel actions' });
        }
        cats.push({ id: 'appearance', label: 'Appearance', val: themeInfo(settings.theme).label, desc: 'Theme, side by side layout and guide view' });
        cats.push({ id: 'subs', label: 'Subtitles', val: settings.subs ? 'On' : 'Off', desc: 'Toggle Freeview subtitles and preview style & size on live video' });
        cats.push({ id: 'av', label: 'Picture & sound', val: ASPECT_SHORT[currentAspect().id], desc: 'Aspect ratio, audio tracks, Quick start & HD channel preference' });
        cats.push({ id: 'rewind', label: 'Rewind & replay', val: REWIND_LABELS[settings.rewind], desc: 'USB stick buffer, recording mode & slow-motion instant replay' });
        cats.push({ id: 'channels', label: 'Channels & guide', desc: 'TV guide layout, channel lists, start view, reminders & hidden channels' });
        cats.push({ id: 'lockgate', label: 'Parental lock', val: lockLabel(), desc: 'Age rating limit, D-pad PIN & TMDB ratings key' });
        cats.push({ id: 'app', label: 'Tuner & advanced', desc: 'Signal quality, channel scan, stream diagnostics & about Settee' });
        return cats;
    }

    function firstFocusable(items) {
        for (var i = 0; i < items.length; i++) { if (!items[i].disabled) { return i; } }
        return 0;
    }

    function openSettings(startCat, startPane) {
        if (state.mode === 'options') { return; }
        hidePlayerBar();
        hide($('banner'));
        closeMini();
        var cats = settingsCategories(), ci = 0;
        if (startCat) {
            for (var i = 0; i < cats.length; i++) { if (cats[i].id === startCat) { ci = i; break; } }
        } else if (state.current && cats.length > 1) {
            ci = 1;   // Settings button opens on Appearance (first preference), with Now watching just above
        }
        state.setCat = ci;
        state.setPane = startPane || 'cats';
        var cid = cats[ci].id;
        state.set = [{ id: cid, focus: firstFocusable(settingsMenu(cid).items) }];
        layers.push('options', onOptionsKey);
        show($('options'));
        if (state.panelOpen) { $('panel').classList.add('behind'); }
        renderSettings();
        movePicture(null, '#set-video');
        renderDualTags();
    }

    // More (player bar): jumps directly into Now watching rows so actions are 1 click away.
    function openActions() {
        if (!state.current) { return; }
        openSettings('watch', 'rows');
    }

    function closeOptions(immediate) {
        if (state.mode !== 'options' && $('options').classList.contains('hidden')) { return; }
        $('panel').classList.remove('behind');
        layers.pop('options');
        renderDualTags();
        if (immediate || state.mode === 'guide') {
            hide($('options'));
            applyAspect();
            placeDvbSub();
            placeDvbSub2();
        } else {
            movePicture(function () { hide($('options')); }, '#set-video');
        }
    }

    function audioTrackList() {
        var out = [];
        if (!av || !state.current) { return out; }
        try {
            var all = av.getTotalTrackInfo(), info = av.getCurrentStreamInfo(), cur = -1;
            for (var j = 0; j < info.length; j++) { if (info[j].type === 'AUDIO') { cur = info[j].index; } }
            for (var i = 0; i < all.length; i++) {
                if (all[i].type !== 'AUDIO') { continue; }
                var lang = '';
                try { lang = JSON.parse(all[i].extra_info).language || ''; } catch (e) { }
                out.push({ index: all[i].index, label: 'Track ' + (out.length + 1) + (lang ? ' (' + lang + ')' : ''), current: all[i].index === cur });
            }
        } catch (e2) { }
        return out;
    }

    function setAudioTrack(index) {
        try { av.setSelectTrack('AUDIO', index); } catch (e) { toast('Audio track switching not supported on this TV', true); }
    }

    function backToLiveNow() { if (state.ts.mode === 'relay') { goLive(); } else { backToLive(); } }

    // ---- Sleep timer: frees the tuner after a chosen time (or at the end of the current programme).
    function clearSleepTimer(quiet) {
        var sl = state.sleep;
        if (!sl) { return; }
        clearTimeout(sl.warnTimer);
        clearTimeout(sl.stopTimer);
        state.sleep = null;
        if (!quiet) { toast('Sleep timer cancelled'); }
    }

    function setSleepTimer(mins, label) {
        clearSleepTimer(true);
        if (!mins || mins <= 0) { toast('Sleep timer off'); return; }
        var ms = Math.max(5000, Math.round(mins * 60 * 1000));
        var sl = { until: Date.now() + ms, label: label || (Math.round(mins) + ' min'), warned: false, warnTimer: null, stopTimer: null };
        state.sleep = sl;
        if (ms > 65000) {
            sl.warnTimer = setTimeout(function () {
                if (state.sleep !== sl) { return; }
                sl.warned = true;
                toast('Sleep timer: stopping in 1 minute. Press any key to cancel');
            }, ms - 60000);
        }
        sl.stopTimer = setTimeout(function () {
            if (state.sleep !== sl) { return; }
            state.sleep = null;
            releaseTuner();
            openPanel();
            toast('Sleep timer finished: tuner freed');
        }, ms);
        toast('Sleep timer set: ' + sl.label);
    }

    function sleepLabel() {
        if (!state.sleep) { return 'Off'; }
        var rem = Math.max(1, Math.ceil((state.sleep.until - Date.now()) / 60000));
        return rem + ' min left';
    }

    // ---- Restart programme: jump to the start of the current programme if it is still in the buffer.
    function canRestartProgramme() {
        if (!state.current || state.ts.mode !== 'relay') { return null; }
        var tl = timeline();
        if (tl.bufStart === null || tl.oldestT === undefined || tl.liveT === undefined) { return null; }
        var sc = barScale(tl.head, state.current);
        if (!sc.prog || tl.bufStart > sc.a + 60 || tl.head <= sc.a + 15) { return null; }
        return { tl: tl, sc: sc };
    }

    function restartProgramme() {
        var r = canRestartProgramme();
        if (!r) { toast('Start of programme isn\'t in the buffer'); return; }
        var off = mainOff();
        if (off === undefined) { off = r.tl.now - r.tl.liveT; }
        var targetT = Math.max(r.tl.oldestT + 0.5, r.sc.a - off - mainLag());
        if (lockRefuses(targetT)) { return; }
        endReplay();
        if (state.paused) { clearPause(); }
        openAt(targetT, false);
        toast('Restarted ' + (r.sc.prog.Title || 'programme'));
    }

    // Each section: { title, items: [{ label, sub, value, kind: 'menu'|'choice'|'action'|'toggle', menu, checked, disabled, fn }] }
    function settingsMenu(id) {
        var c = state.current, items = [], i;
        if (id === 'appearance') {
            var curTh = themeInfo(settings.theme);
            items.push({ label: 'Theme', value: curTh.label, swatches: curTh.swatches, sub: curTh.sub, kind: 'menu', menu: 'theme' });
            items.push({ label: 'Side by side layout', value: settings.splitLayout === 'hero' ? '70/30 Hero' : '50/50 Equal',
                sub: 'Hero enlarges the main picture and puts the other one\'s subtitles underneath it', kind: 'toggle', fn: toggleSplitLayout });
            items.push({ label: 'TV guide view', value: settings.guideMode === 'grid' ? 'Multi-channel grid' : 'Now list',
                sub: 'Choose the default guide layout (you can also switch inside the Guide)', kind: 'toggle',
                fn: function () { settings.guideMode = settings.guideMode === 'grid' ? 'now' : 'grid'; saveSettings(); } });
            return { title: 'Appearance', items: items };
        }
        if (id === 'theme') {
            for (i = 0; i < THEMES.length; i++) {
                (function (th) {
                    items.push({ label: th.label, sub: th.sub, swatches: th.swatches, kind: 'choice', stayHere: true,
                        checked: settings.theme === th.id, fn: function () { settings.theme = th.id; saveSettings(); applyTheme(); } });
                })(THEMES[i]);
            }
            return { title: 'Theme', items: items };
        }
        if (id === 'lockgate') {
            if (!settings.pin) { return settingsMenu('lock'); }
            items.push({ label: 'Unlock parental lock settings', value: lockLabel(), sub: 'Enter your 4-digit PIN to change the age limit or PIN', kind: 'toggle', more: true, fn: openLockMenu });
            items.push({ label: 'Better age ratings (TMDB)', sub: 'A free TMDB key fills in ratings the guide lacks, plus posters, scores and cast', value: tmdbKey() ? 'Set' : 'Not set', kind: 'action', fn: openKeys });
            return { title: 'Parental lock', items: items };
        }
        if (id === 'root') {
            items.push({ label: 'Appearance', value: themeInfo(settings.theme).label, kind: 'menu', menu: 'appearance' });
            items.push({ label: 'Picture & sound', value: ASPECT_SHORT[currentAspect().id], kind: 'menu', menu: 'av' });
            items.push({ label: 'Subtitles', value: settings.subs ? 'On' : 'Off', kind: 'menu', menu: 'subs' });
            items.push({ label: 'Rewind & replay', value: REWIND_LABELS[settings.rewind], kind: 'menu', menu: 'rewind' });
            items.push({ label: 'Channels & guide', kind: 'menu', menu: 'channels' });
            items.push({ label: 'Parental lock', value: lockLabel(), kind: 'toggle', more: true, fn: openLockMenu });
            items.push({ label: 'Advanced', sub: 'Tuner, signal, channel scan, stream info', kind: 'menu', menu: 'app' });
            items.push({ label: 'About & legal', sub: 'Version, licence, credits and disclaimer', kind: 'action', fn: showAbout });
            return { title: 'Settings', items: items };
        }
        if (id === 'av') {
            items.push({ label: 'Picture shape', value: ASPECT_SHORT[currentAspect().id], kind: 'menu', menu: 'aspect' });
            if (c) {
                var tr = audioTrackList(), curT = '';
                for (i = 0; i < tr.length; i++) { if (tr[i].current) { curT = tr[i].label; } }
                var silentMain = state.dual && state.dual.audio === 'sub';   // side by side, the sound on the other picture
                items.push({ label: 'Audio track', value: curT || (tr.length ? 'Track 1' : '–'), kind: 'menu', menu: 'audio', disabled: !!silentMain,
                    sub: silentMain ? 'Make this picture primary first (it has no sound now)' : undefined });
            }
            items.push({ label: 'Quick start', value: settings.quickStart ? 'On' : 'Off',
                sub: 'SD channels move after about a second, gently slowed with no sound at first, then normal', kind: 'toggle',
                fn: function () { settings.quickStart = !settings.quickStart; state.ts.noRamp = false; saveSettings(); toast('Quick start ' + (settings.quickStart ? 'on' : 'off') + ', from the next channel change'); } });
            items.push({ label: 'Steady HD picture', value: settings.steadyPic === false ? 'Off' : 'On',
                sub: 'Stops the picture jumping when an HD channel switches between 1080i and 1080p', kind: 'toggle',
                fn: function () {
                    settings.steadyPic = settings.steadyPic === false;
                    saveSettings();
                    if (watching() && !state.paused && state.ts.mode === 'relay' && state.ts.atLive) { state.retries = 0; startPlayback(state.current); }
                    else { toast('Steady HD picture ' + (settings.steadyPic ? 'on' : 'off') + ', from the next channel change'); }
                } });
            items.push({ label: 'HD channels', value: HD_LABELS[settings.hdMode], kind: 'menu', menu: 'hd',
                sub: 'Channels with an HD copy are listed once, in the SD channel\'s place' });
            return { title: 'Picture & sound', items: items };
        }
        if (id === 'hd') {
            var hdHelp = { hd: 'BBC One and the rest play in HD. More (\u22EF) on the player bar switches one channel to SD',
                sd: 'Plays the SD copies: they start sooner and use less of the tuner. More (\u22EF) switches one channel to HD',
                both: 'Lists the SD and HD copies separately (101 BBC One HD and so on)' };
            for (i = 0; i < HD_MODES.length; i++) {
                (function (m) { items.push({ label: HD_LABELS[m], sub: hdHelp[m], kind: 'choice', checked: settings.hdMode === m, fn: function () { setHdMode(m); } }); })(HD_MODES[i]);
            }
            return { title: 'HD channels', items: items };
        }
        if (id === 'watch') {
            if (!c) { return { title: 'Now watching', items: [{ label: 'Nothing playing', kind: 'action', disabled: true }] }; }
            // Pause, replay and back to live are on the player bar itself; these are the rest.
            var rst = canRestartProgramme();
            if (rst) {
                items.push({ label: 'Restart programme', value: hhmm(rst.sc.a), sub: 'Jump back to the start of ' + (rst.sc.prog.Title || 'this programme'),
                    kind: 'action', fn: restartProgramme });
            }
            items.push({ label: settings.favs[c.GuideNumber] ? 'Remove from favourites' : 'Add to favourites', kind: 'toggle', fn: toggleFavourite });
            if (state.previous) { items.push({ label: 'Previous channel', value: state.previous.GuideNumber + '  ' + (state.previous.GuideName || ''), sub: 'Also the PRE-CH key', kind: 'action', fn: goPrevious }); }
            if (grouping() && hdPartner(c)) {
                var inHd = src(c) !== c;
                items.push({ label: inHd ? 'Watch in SD' : 'Watch in HD', value: inHd ? 'Now HD' : 'Now SD', kind: 'toggle',
                    sub: (inHd ? 'Starts sooner, uses less of the tuner' : 'Sharper picture') + '; remembered for this channel',
                    fn: function () { setChannelHd(c, !inHd); } });
            }
            dualMenuItems(items);
            items.push({ label: 'Sleep timer', value: sleepLabel(), sub: 'Stops playback and frees the tuner automatically', kind: 'menu', menu: 'sleep' });
            items.push({ label: 'Hide this channel', sub: 'Removes it from the list and guide. Restore in Settings → Channels & guide', kind: 'action', fn: function () { hideChannel(c); } });
            return { title: c.GuideNumber + '  ' + (c.GuideName || ''), items: items };
        }
        if (id === 'aspect') {
            for (i = 0; i < ASPECTS.length; i++) {
                (function (a) { items.push({ label: a.label, kind: 'choice', checked: a === currentAspect(), fn: function () { setAspect(a.id); } }); })(ASPECTS[i]);
            }
            return { title: 'Picture shape', items: items };
        }
        if (id === 'audio') {
            var tracks = audioTrackList();
            if (tracks.length < 2) { items.push({ label: tracks.length ? 'Only one audio track on this channel' : 'No audio track information', kind: 'action', disabled: true }); }
            else {
                for (i = 0; i < tracks.length; i++) {
                    (function (t) { items.push({ label: t.label, kind: 'choice', checked: t.current, fn: function () { setAudioTrack(t.index); } }); })(tracks[i]);
                }
            }
            return { title: 'Audio track', items: items };
        }
        if (id === 'subs') {
            items.push({ label: 'Freeview subtitles', value: settings.subs ? 'On' : 'Off',
                sub: 'Toggle live on the preview above (needs Rewind on Smart or Always)', kind: 'toggle', fn: toggleSubs });
            items.push({ label: 'Style', value: settings.subStyle === 'original' ? 'Original' : 'Restyled',
                sub: settings.subStyle === 'original' ? 'Exactly as broadcast' : 'Softer rounded boxes and smoothed text; speaker colours kept',
                kind: 'toggle', fn: function () { settings.subStyle = settings.subStyle === 'original' ? 'restyled' : 'original'; saveSettings(); resetSubs(); } });
            items.push({ label: 'Size', value: settings.subSize === 'small' ? 'Smaller' : settings.subSize === 'large' ? 'Larger' : 'Standard', kind: 'toggle',
                fn: function () { settings.subSize = settings.subSize === 'standard' ? 'large' : settings.subSize === 'large' ? 'small' : 'standard'; saveSettings(); placeDvbSub(); placeDvbSub2(); } });
            return { title: 'Subtitles', items: items };
        }
        if (id === 'rewind') {
            // Where saved pauses go: shown first, chosen under Save to.
            var si = storageInfo(), ub = si.usb, tv = si.tv, recTo, recSub;
            var where = settings.saveTo;
            if (where === 'usb' && ub && ub.usable) { recTo = 'USB stick'; recSub = 'Detected, ' + (ub.freeMB / 1024).toFixed(1) + ' GB free. Pause and rewind are kept on it; nothing is written to the TV'; }
            else if (where === 'tv' && !(tv && !tv.available)) { recTo = 'TV storage'; recSub = 'Pause and rewind are kept on the TV\'s own storage (flash wears with use; limits apply)'; }
            else {
                recTo = 'Nothing saved';
                recSub = (where === 'none' ? 'Saving is off' : where === 'tv' ? 'The TV\'s storage can\'t be used now' :
                    ub && ub.found ? 'The USB stick can\'t be written to' : ub ? 'No USB stick found' : 'USB stick not checked yet') +
                    ': only the last 30 s, held briefly and never saved (no wear)';
            }
            items.unshift({ label: 'Recording to', value: recTo, sub: recSub, kind: 'action', disabled: true });
            items.push({ label: 'Mode', value: REWIND_LABELS[settings.rewind], kind: 'menu', menu: 'rmode', sub: REWIND_HELP[settings.rewind] });
            items.push({ label: 'Save to', value: SAVE_LABELS[where], kind: 'menu', menu: 'saveto',
                sub: 'Where pauses longer than 30 s and longer rewinds are kept' });
            items.push({ label: 'Replay in slow motion', sub: 'Instant replay at half speed, without sound', value: settings.replaySlow === false ? 'Off' : 'On', kind: 'toggle',
                fn: function () { settings.replaySlow = settings.replaySlow === false; saveSettings(); } });
            return { title: 'Rewind & replay', items: items };
        }
        if (id === 'rmode') {
            for (i = 0; i < REWIND_MODES.length; i++) {
                (function (m) {
                    var needsUsb = m === 'always' && settings.saveTo !== 'usb';   // Always records continuously: only to a stick
                    items.push({ label: REWIND_LABELS[m], sub: needsUsb ? 'Needs Save to: USB stick' : REWIND_HELP[m], kind: 'choice', checked: settings.rewind === m,
                        disabled: needsUsb && settings.rewind !== m, fn: function () { setRewind(m); } });
                })(REWIND_MODES[i]);
            }
            return { title: 'Mode', items: items };
        }
        if (id === 'saveto') {
            var si2 = storageInfo(), u2 = si2.usb, t2 = si2.tv;
            var t2Blocked = t2 && !t2.available;
            items.push({ label: 'USB stick', kind: 'choice', checked: settings.saveTo === 'usb', fn: function () { setSaveTo('usb'); },
                sub: u2 && u2.usable ? 'Detected, ' + (u2.freeMB / 1024).toFixed(1) + ' GB free. Nothing is written to the TV' :
                    u2 && u2.found ? 'Found, but it can\'t be written to. Until one can, nothing is saved' :
                    'No USB stick found. Plug one in: until then nothing is saved (only the last 30 s)' });
            items.push({ label: 'TV storage', kind: 'choice', stay: !t2Blocked, checked: settings.saveTo === 'tv', disabled: t2Blocked && settings.saveTo !== 'tv', fn: function () { setSaveTo('tv'); },
                sub: t2Blocked ? (t2.why ? 'Not available: ' + t2.why : t2.freeMB !== undefined ? 'Not available: only ' + (t2.freeMB / 1024).toFixed(1) + ' GB free on the TV (it keeps 2 GB spare)' : 'Not available') :
                    'The TV\'s own storage. Flash wears with writing: limits apply (daily cap, free-space reserve, wear check), but use at your own risk' +
                    (t2 && t2.freeMB !== undefined ? '. ' + (t2.freeMB / 1024).toFixed(1) + ' GB free on the TV' : '') });
            if (settings.saveTo === 'tv' && !t2Blocked) {
                // How much may be kept there (about 3.5 GB an hour for HD, 1.8 GB for SD): sizes that fit only.
                var tvHelp = { 1: 'About 15 min of HD, 30 min of SD', 2: 'About 30 min of HD, 1 hour of SD', 4: 'About 1 hour of HD, 2 hours of SD' };
                var fits = [1, 2, 4].filter(function (g) { return !t2 || t2.usableMB === undefined || g * 1024 <= t2.usableMB; });
                if (!fits.length) { fits = [1]; }
                var gbNow = fits.indexOf(settings.tvStorageGB) >= 0 ? settings.tvStorageGB : fits[fits.length - 1];
                items.push({ label: 'Most kept on the TV', value: gbNow + ' GB', kind: 'toggle',
                    sub: tvHelp[gbNow] + (fits.length < 3 ? '. Larger sizes don\'t fit in the free space' : '') + (t2 && t2.usableMB < gbNow * 1024 ? '. Less while space is short' : ''),
                    fn: function () { settings.tvStorageGB = fits[(fits.indexOf(gbNow) + 1) % fits.length]; saveSettings(); } });
            }
            items.push({ label: 'Don\'t save', kind: 'choice', checked: settings.saveTo === 'none', fn: function () { setSaveTo('none'); },
                sub: 'Only the last 30 s, held briefly and never saved (no wear). A longer pause picks up 30 s behind live' });
            return { title: 'Save to', items: items };
        }
        if (id === 'channels') {
            items.push({ label: 'TV guide', sub: 'Also: Left from the channel list', kind: 'action', fn: openGuide });
            items.push({ label: 'Channel list shows', value: FILTER_LABELS[settings.listFilter], kind: 'menu', menu: 'filter' });
            items.push({ label: 'When the app opens', value: settings.startGuide ? 'TV guide' : 'Full screen', kind: 'toggle',
                sub: 'The last channel plays either way; Back from the guide goes full screen',
                fn: function () { settings.startGuide = !settings.startGuide; saveSettings(); } });
            pruneReminders();
            items.push({ label: 'Reminders', value: settings.reminders.length ? String(settings.reminders.length) : 'None', kind: 'menu', menu: 'reminders' });
            var hc = hiddenChannels();
            items.push({ label: 'Hidden channels', value: hc.length ? String(hc.length) : 'None', kind: 'menu', menu: 'hidden' });
            return { title: 'Channels & guide', items: items };
        }
        if (id === 'hidden') {
            var hList = hiddenChannels();
            if (!hList.length) {
                items.push({ label: 'No hidden channels', sub: 'Use More (⋯) on the player bar to hide a channel', kind: 'action', disabled: true });
            } else {
                if (hList.length > 1) {
                    items.push({ label: 'Show all hidden channels', value: String(hList.length), kind: 'toggle', fn: unhideAllChannels });
                }
                for (i = 0; i < hList.length; i++) {
                    (function (ch) {
                        items.push({ label: ch.GuideNumber + '  ' + (ch.GuideName || ''), sub: 'OK restores this channel', kind: 'toggle',
                            fn: function () { unhideChannel(ch.GuideNumber); toast('Restored ' + (ch.GuideName || ch.GuideNumber)); } });
                    })(hList[i]);
                }
            }
            return { title: 'Hidden channels', items: items };
        }
        if (id === 'sleep') {
            items.push({ label: 'Off', kind: 'choice', checked: !state.sleep, fn: function () { setSleepTimer(0); } });
            var slOpts = [30, 60, 90];
            for (i = 0; i < slOpts.length; i++) {
                (function (m) {
                    items.push({ label: m + ' minutes', kind: 'choice', checked: !!(state.sleep && state.sleep.label === m + ' min'),
                        fn: function () { setSleepTimer(m, m + ' min'); } });
                })(slOpts[i]);
            }
            var curProg = c ? nowNext(c.GuideNumber).now : null;
            if (curProg && curProg.EndTime > nowSec() + 60) {
                var remM = (curProg.EndTime - nowSec()) / 60;
                items.push({ label: 'End of programme', value: hhmm(curProg.EndTime),
                    sub: (curProg.Title || 'Current programme') + ' (' + Math.max(1, Math.round(remM)) + ' min)',
                    kind: 'choice', checked: !!(state.sleep && state.sleep.label.indexOf('end of ') === 0),
                    fn: function () { setSleepTimer(remM, 'end of ' + (curProg.Title || 'programme')); } });
            }
            return { title: 'Sleep timer', items: items };
        }
        if (id === 'lock') {
            for (i = 0; i < LOCK_LEVELS.length; i++) {
                (function (lv) {
                    items.push({ label: lv.level ? 'Block ' + lv.label.replace(/^18 only$/, '18') : 'Off', kind: 'choice', checked: settings.lockLevel === lv.level,
                        sub: lv.level === 1 ? 'Everything but U-rated needs the PIN' : '', fn: function () { setLockLevel(lv.level); } });
                })(LOCK_LEVELS[i]);
            }
            if (settings.pin) { items.push({ label: 'Change PIN', kind: 'toggle', fn: function () { choosePin(function () { toast('PIN changed'); }); } }); }
            if (settings.pin && !settings.lockLevel) {
                items.push({ label: 'Remove PIN', sub: 'Clears the saved PIN (Parental lock is off)', kind: 'toggle',
                    fn: function () { settings.pin = ''; saveSettings(); toast('PIN removed'); } });
            }
            items.push({ label: 'Better age ratings (TMDB)', sub: 'A free TMDB key fills in ratings the guide lacks, plus posters, scores and cast', value: tmdbKey() ? 'Set' : 'Not set', kind: 'action', fn: openKeys });
            items.push({ label: 'How it works', sub: 'Uses the guide\'s or TMDB\'s age ratings; unrated programmes aren\'t blocked. Forgot the PIN? Reinstall the app.', kind: 'action', disabled: true });
            return { title: 'Parental lock', items: items };
        }
        if (id === 'filter') {
            for (i = 0; i < LIST_FILTERS.length; i++) {
                (function (f) {
                    items.push({ label: FILTER_LABELS[f], sub: f === 'recent' ? 'The last ' + RECENT_MAX + ' channels you watched' : f === 'favs' ? 'Yellow adds or removes a channel' : f === 'radio' ? 'Radio stations only' : 'Every channel with a picture',
                        kind: 'choice', checked: settings.listFilter === f, fn: function () { setFilter(f, true); } });
                })(LIST_FILTERS[i]);
            }
            return { title: 'Channel list shows', items: items };
        }
        if (id === 'reminders') {
            items.push({ label: 'When a programme starts', value: settings.remindAuto ? 'Switch to it' : 'Ask me', kind: 'toggle',
                fn: function () { settings.remindAuto = !settings.remindAuto; saveSettings(); } });
            if (!settings.reminders.length) {
                items.push({ label: 'No reminders', sub: 'In the TV guide, pick a later programme and press OK', kind: 'action', disabled: true });
            }
            for (i = 0; i < settings.reminders.length; i++) {
                (function (r) {
                    var ch = lineupCh(r.gn);
                    items.push({ label: r.title, sub: whenLabel(r.start) + '  ·  ' + (ch ? ch.GuideNumber + ' ' + ch.GuideName : r.gn) + '  ·  OK removes it',
                        kind: 'toggle', fn: function () { removeReminder(r.gn, r.start); } });
                })(settings.reminders[i]);
            }
            return { title: 'Reminders', items: items };
        }
        if (id === 'app') {
            items.push({ label: 'Sleep timer', value: sleepLabel(), sub: 'Stops playback and frees the tuner automatically', kind: 'menu', menu: 'sleep' });
            items.push({ label: 'Signal & tuners', sub: 'Signal strength and quality, and which tuners are in use', kind: 'action', fn: openSignal });
            items.push({ label: 'Scan for channels', sub: state.scan.running ? 'Scanning… ' + state.scan.progress + '%' : 'After a Freeview retune, or if channels are missing', kind: 'action', fn: openScan });
            items.push({ label: 'Tuner settings', kind: 'action', fn: openTunerSettings });
            items.push({ label: 'Stream info', sub: 'Technical details for the channel playing', kind: 'action', fn: showStreamInfo });
            if (c) { items.push({ label: 'Stop watching', sub: 'Stops ' + (c.GuideName || 'this channel') + ' and frees its tuner for other devices', kind: 'action', fn: stopWatching }); }
            items.push({ label: 'About & legal', sub: 'Version, licence, credits and disclaimer', kind: 'action', fn: showAbout });
            return { title: 'Tuner & advanced', items: items };
        }
        return { title: '', items: [] };
    }

    function renderSettings() {
        var cats = settingsCategories();
        if (state.setCat >= cats.length) { state.setCat = Math.max(0, cats.length - 1); }
        var curCat = cats[state.setCat];
        var catUl = $('set-cats');
        catUl.innerHTML = '';
        for (var ci = 0; ci < cats.length; ci++) {
            var isCur = ci === state.setCat;
            var cli = node('li', isCur ? (state.setPane === 'cats' ? 'focused' : 'active') : '');
            cli.appendChild(node('span', 'cat-lbl', cats[ci].label));
            if (cats[ci].val) { cli.appendChild(node('span', 'cat-val', cats[ci].val)); }
            catUl.appendChild(cli);
        }

        var top = state.set[state.set.length - 1];
        var m = settingsMenu(top.id);
        state.setItems = m.items;
        if (top.focus >= m.items.length) { top.focus = Math.max(0, m.items.length - 1); }
        $('options-title').textContent = m.title;
        $('options-back').classList.toggle('hidden', state.set.length < 2);
        $('set-desc').textContent = curCat ? curCat.desc : '';
        var pvCh = previewShowsSub() && state.dual ? state.dual.ch : state.current;
        var nn = pvCh ? nowNext(pvCh.GuideNumber) : null;
        $('set-playing').textContent = pvCh ? 'Playing: ' + pvCh.GuideNumber + ' ' + (pvCh.GuideName || '') + (nn && nn.now && nn.now.Title ? '  ·  ' + nn.now.Title : '') : 'No channel playing';
        $('set-novideo').classList.toggle('hidden', !!pvCh);

        var ul = $('options-list');
        ul.innerHTML = '';
        for (var i = 0; i < m.items.length; i++) {
            var it = m.items[i];
            var rowFocused = state.setPane === 'rows' && i === top.focus;
            var li = node('li', (rowFocused ? 'focused' : '') + (it.disabled ? ' disabled' : '') + (it.checked ? ' checked' : ''));
            var lbl = node('span', 'lbl', it.label);
            if (it.sub) { lbl.appendChild(node('span', 'sub', it.sub)); }
            li.appendChild(lbl);
            if (it.swatches && it.swatches.length) {
                var swWrap = node('span', 'swatches');
                for (var si = 0; si < it.swatches.length; si++) {
                    var dot = node('span', 'sw');
                    dot.style.background = it.swatches[si];
                    swWrap.appendChild(dot);
                }
                li.appendChild(swWrap);
            }
            if (it.value) { li.appendChild(node('span', 'val', it.value)); }
            li.appendChild(node('span', 'go', it.kind === 'menu' || it.more ? '›' : it.kind === 'choice' ? (it.checked ? '✓' : '') : ''));
            ul.appendChild(li);
        }
        if (state.setPane === 'rows') {
            var f = ul.children[top.focus];
            if (f && ul.firstChild) {
                var y = f.offsetTop - ul.firstChild.offsetTop;
                if (y + f.offsetHeight > ul.scrollTop + ul.clientHeight) { ul.scrollTop = y + f.offsetHeight - ul.clientHeight; }
                else if (y < ul.scrollTop) { ul.scrollTop = y; }
            }
        } else { ul.scrollTop = 0; }
        var hint = $('options-hint');
        hint.innerHTML = '';
        if (state.setPane === 'cats') {
            hint.appendChild(node('b', 'k arrow', '\u25B6'));
            hint.appendChild(document.createTextNode('Options'));
        } else {
            hint.appendChild(node('b', 'k arrow', '\u21A9'));
            hint.appendChild(document.createTextNode(state.set.length > 1 ? 'Back' : 'Categories'));
        }
    }

    function settingsActivate() {
        var top = state.set[state.set.length - 1], it = state.setItems[top.focus];
        if (!it || it.disabled) { return; }
        if (it.kind === 'menu') {
            state.set.push({ id: it.menu, focus: 0 });
            var sub = settingsMenu(it.menu);
            var f0 = -1;
            for (var i = 0; i < sub.items.length; i++) {
                if (sub.items[i].checked) { state.set[state.set.length - 1].focus = i; f0 = -2; }
                else if (f0 === -1 && !sub.items[i].disabled) { f0 = i; }
            }
            if (f0 >= 0) { state.set[state.set.length - 1].focus = f0; }
            renderSettings();
        } else if (it.kind === 'choice') {
            it.fn();
            if (state.mode !== 'options') { return; }
            if (it.stayHere) { renderSettings(); return; }
            if (it.stay) { top.focus = Math.min(top.focus + 1, settingsMenu(top.id).items.length - 1); renderSettings(); return; }
            if (state.set.length > 1) { state.set.pop(); }
            renderSettings();
        } else if (it.kind === 'toggle') {
            it.fn();
            if (state.mode === 'options') { renderSettings(); }
        } else {
            var from = { cat: state.setCat, pane: state.setPane, stack: state.set.map(function (x) { return { id: x.id, focus: x.focus }; }) };
            closeOptions(true);
            it.fn();
            state.setReturn = state.mode === 'dialog' || state.mode === 'keys' ? from : null;
        }
    }

    // Back from a screen opened from Settings: Settings again, where it was.
    function backToSettings() {
        var r = state.setReturn;
        state.setReturn = null;
        if (!r || state.mode !== 'list') { return; }
        openSettings();
        if (r.stack) { state.setCat = r.cat || 0; state.setPane = r.pane || 'rows'; state.set = r.stack; }
        else { state.set = r; state.setPane = 'rows'; }
        renderSettings();
    }

    function settingsBack(fromLeft) {
        if (state.setPane === 'cats') {
            if (!fromLeft) { closeOptions(); }
            return;
        }
        if (state.set.length > 1) { state.set.pop(); renderSettings(); }
        else if (fromLeft) { state.setPane = 'cats'; renderSettings(); }
        else { state.setPane = 'cats'; renderSettings(); }
    }

    function moveSetCat(d) {
        var cats = settingsCategories(), next = Math.max(0, Math.min(cats.length - 1, state.setCat + d));
        if (next === state.setCat) { return; }
        state.setCat = next;
        var cid = cats[next].id;
        state.set = [{ id: cid, focus: firstFocusable(settingsMenu(cid).items) }];
        renderSettings();
    }

    // Up/Down pass over greyed-out rows (they can't be chosen; their reason shows underneath).
    function moveSetFocus(top, d) {
        var items = state.setItems, f = top.focus + d;
        while (f >= 0 && f < items.length && items[f].disabled) { f += d; }
        if (f >= 0 && f < items.length) { top.focus = f; renderSettings(); }
    }

    function onOptionsKey(e) {
        var top = state.set[state.set.length - 1], k = e.keyCode;
        if (state.setPane === 'cats') {
            switch (k) {
                case KEY.UP: moveSetCat(-1); break;
                case KEY.DOWN: moveSetCat(1); break;
                case KEY.ENTER: case KEY.RIGHT:
                    state.setPane = 'rows';
                    top.focus = firstFocusable(settingsMenu(top.id).items);
                    renderSettings();
                    break;
                case KEY.RETURN: case KEY.ESC: case KEY.BACKSPACE: case KEY.LEFT: closeOptions(); break;
                case KEY.PLAY_PAUSE: if (watching()) { togglePause(); renderSettings(); } break;
                case KEY.PLAY: if (watching() && state.paused) { resumeTV(); renderSettings(); } break;
                case KEY.PAUSE: if (watching() && !state.paused) { pauseTV(); renderSettings(); } break;
                case KEY.EXIT: exitApp(); break;
                default: return;
            }
            e.preventDefault();
            return;
        }
        switch (k) {
            case KEY.UP: moveSetFocus(top, -1); break;
            case KEY.DOWN: moveSetFocus(top, 1); break;
            case KEY.ENTER: case KEY.RIGHT: settingsActivate(); break;
            case KEY.LEFT: settingsBack(true); break;
            case KEY.RETURN: case KEY.ESC: case KEY.BACKSPACE:
                if (state.set.length > 1) { state.set.pop(); renderSettings(); }
                else { closeOptions(); }
                break;
            case KEY.PLAY_PAUSE: if (watching()) { togglePause(); renderSettings(); } break;
            case KEY.PLAY: if (watching() && state.paused) { resumeTV(); renderSettings(); } break;
            case KEY.PAUSE: if (watching() && !state.paused) { pauseTV(); renderSettings(); } break;
            case KEY.EXIT: exitApp(); break;
            default: return;
        }
        e.preventDefault();
    }

    function setFilter(f, stayClosed) {
        settings.listFilter = f;
        saveSettings();
        buildView();
        if (!state.panelOpen && !stayClosed) { openPanel(); }
    }

    function cycleFilter() {
        stepFilter(1);
        if (!state.panelOpen) { openPanel(); }
    }

    function stopWatching() {
        releaseTuner();
        openPanel();
    }

    // Nothing on screen any more: both pictures, the rewind session, replay and lock screen go.
    function releaseTuner() {
        clearSleepTimer(true);
        state.playToken++;
        clearTimeout(state.zapTimer);
        state.zapTimer = null;
        stopPlayback();
        tsStop();
        state.current = null;
        endLoaderCard();
        stopDual(true);
        endReplay();
        hideLock();
        syncRadio();
        hide($('spinner'));
        hide($('banner'));
        closeMini();
        document.body.classList.add('idle');
    }

    // ---- Age ratings key (TMDB)
    function tmdbKey() { return settings.tmdbKey || (window.SETTEE_KEYS && window.SETTEE_KEYS.tmdb) || ''; }

    function ratingsUpdated() {
        window.SetteeRatings.applyGuide(state.guide);   // copy new results onto the guide's programmes
        state.guideRev = (state.guideRev || 0) + 1;
        checkLock();
        if (state.mode === 'guide') { renderGuide(); }
        if (!$('banner').classList.contains('hidden')) { updateBanner(); }
        if (state.barVisible) { renderPlayerBar(); }
    }

    // ---- Keys screen: the TMDB key (age ratings), typed in or set from a phone via QR code.

    function openKeys() {
        if (state.mode === 'options') { closeOptions(); }
        layers.push('keys', onKeysKey);
        var inp = $('tmdb-input');
        inp.value = settings.tmdbKey || '';
        state.keysItems = [$('btn-keys-qr'), inp, $('btn-keys-save'), $('btn-keys-clear'), $('btn-keys-back')];
        state.keysFocus = 0;
        $('btn-keys-qr').onclick = function () { if (state.pair) { stopPhoneSetup(); } else { startPhoneSetup(); } };
        $('btn-keys-save').onclick = function () {
            try { inp.blur(); } catch (e) { }
            var v = inp.value.replace(/\s+/g, '');
            if (!v) { toast('Type a key first', true); return; }
            useTmdbKey(v);
        };
        $('btn-keys-clear').onclick = function () { settings.tmdbKey = ''; inp.value = ''; saveSettings(); if (window.SetteeRatings) { window.SetteeRatings.forget(); } toast('TMDB key and saved details removed'); renderKeys(); };
        $('btn-keys-back').onclick = function () { closeKeys(); backToSettings(); };
        show($('keys'));
        renderKeys();
        paintKeysFocus();
    }

    function renderKeys() {
        $('keys-status').textContent = 'Age ratings (TMDB):  ' + (tmdbKey() ? 'key set ✓' : 'no key yet');
        $('btn-keys-qr').textContent = state.pair ? 'Close phone setup' : 'Set up with your phone';
    }

    function useTmdbKey(v, done) {
        v = String(v || '').replace(/[\s\u200b-\u200d\u2060\ufeff]/g, '');   // spaces and invisible marks from pasting
        if (!/^[\x21-\x7e]+$/.test(v)) {
            toast('That doesn\'t look like a TMDB key. Check it and try again.', true);
            if (done) { done(false); }
            return;
        }
        var old = settings.tmdbKey;
        settings.tmdbKey = v;
        toast('Checking the TMDB key…');
        window.SetteeRatings.check(function (err) {
            if (err) {
                settings.tmdbKey = old;
                toast(err.message === 'TMDB key not accepted' ? 'TMDB didn\'t accept that key. Check it and try again.' : 'Could not reach TMDB (' + err.message + ')', true);
            } else {
                saveSettings();
                window.SetteeRatings.clearMisses();
                window.SetteeRatings.applyGuide(state.guide);
                toast('TMDB key works. Ratings will fill in over the next few minutes.');
            }
            renderKeys();
            if (done) { done(!err); }
        });
    }

    // The service opens a one-page form on the home network for 5 minutes; the QR code points to it.
    function startPhoneSetup() {
        ensureService(function (ok) {
            if (!ok) { toast('Phone setup needs the app\'s background service' + (state.ts.lastError ? ' (' + state.ts.lastError + ')' : ''), true); return; }
            getJSON(TS_BASE + '/pair/start', 3000, function (e, r) {
                if (e || !r || !r.ok) { toast('Could not start phone setup' + (r && r.error ? ': ' + r.error : ''), true); return; }
                if (state.mode !== 'keys') { getText(TS_BASE + '/pair/stop?token=' + r.token, 2000, function () { }); return; }   // left the screen meanwhile
                state.pair = { token: r.token, until: Date.now() + r.expiresIn * 1000 };
                try { window.SetteeQR($('qr-canvas'), r.url, 8); } catch (e2) { toast('Could not draw the QR code', true); }
                $('qr-url').textContent = r.url.replace(/\/k\/.*$/, '/k/…');
                show($('keys-qr'));
                clearInterval(state.pairTimer);
                state.pairTimer = setInterval(pairPoll, 1000);
                pairPoll();
                renderKeys();
            });
        }, true);
    }

    function pairPoll() {
        var p = state.pair;
        if (!p) { return; }
        var left = Math.max(0, Math.round((p.until - Date.now()) / 1000));
        $('qr-left').textContent = 'Paste your key on the page that opens.   Closes in ' + Math.floor(left / 60) + ':' + pad2(left % 60);
        getJSON(TS_BASE + '/pair/result?token=' + p.token, 2000, function (e, r) {
            if (state.pair !== p || e || !r) { return; }
            if (r.keys) { stopPhoneSetup(true); applyPhoneKeys(r.keys); return; }
            if (r.expired || r.error || left <= 0) { stopPhoneSetup(); toast(r.error ? 'Phone setup: ' + r.error : 'Phone setup closed', !!r.error); }
        });
    }

    function stopPhoneSetup(done) {
        clearInterval(state.pairTimer);
        if (state.pair && !done) { getText(TS_BASE + '/pair/stop?token=' + state.pair.token, 2000, function () { }); }
        state.pair = null;
        hide($('keys-qr'));
        if (state.mode === 'keys') { renderKeys(); }
    }

    function applyPhoneKeys(k) {
        if (k.tmdb) { useTmdbKey(k.tmdb); }
    }

    function closeKeys() {
        stopPhoneSetup();
        try { $('tmdb-input').blur(); } catch (e) { }
        hide($('keys'));
        layers.pop('keys');
    }

    function paintKeysFocus() {
        for (var i = 0; i < state.keysItems.length; i++) { state.keysItems[i].classList.toggle('focused', i === state.keysFocus); }
    }

    function onKeysKey(e) {
        var inp = $('tmdb-input');
        if (document.activeElement === inp) {
            if (e.keyCode === KEY.IME_DONE || e.keyCode === KEY.ENTER) { inp.blur(); state.keysFocus = state.keysItems.indexOf($('btn-keys-save')); paintKeysFocus(); e.preventDefault(); }
            else if (e.keyCode === KEY.IME_CANCEL || e.keyCode === KEY.RETURN || e.keyCode === KEY.ESC) { inp.blur(); e.preventDefault(); }
            return;
        }
        switch (e.keyCode) {
            case KEY.UP: case KEY.LEFT: state.keysFocus = Math.max(0, state.keysFocus - 1); paintKeysFocus(); break;
            case KEY.DOWN: case KEY.RIGHT: state.keysFocus = Math.min(state.keysItems.length - 1, state.keysFocus + 1); paintKeysFocus(); break;
            case KEY.ENTER:
                var el = state.keysItems[state.keysFocus];
                if (el === inp) { inp.focus(); } else if (el && el.onclick) { el.onclick(); }
                break;
            case KEY.RETURN: case KEY.ESC: case KEY.BACKSPACE: closeKeys(); backToSettings(); break;
            case KEY.EXIT: exitApp(); break;
            default: return;
        }
        e.preventDefault();
    }

    function openTunerSettings() {
        openSetup('Current tuner: ' + (settings.deviceBase || 'none').replace(/^https?:\/\//, '') + '. Change it or search again.', []);
    }

    // ------------------------------------------------------------------
    // Key handling
    // ------------------------------------------------------------------
    // OK while watching: a short press acts when released; held, it opens the guide.
    var LONG_PRESS_MS = 700;
    function okShort() {
        if (state.panelOpen || !state.current) { return; }
        if (state.barVisible) { barKey(KEY.ENTER); } else { onWatchEnter(); }
    }

    function onKeyUp(e) {
        if (state.hold && state.hold.key === e.keyCode) { state.hold = null; }   // let go: the next press starts slow
        if (e.keyCode === KEY.RETURN || e.keyCode === KEY.ESC || e.keyCode === KEY.BACKSPACE) { state.backUpSeen = true; }
        if (e.keyCode !== KEY.ENTER) { return; }
        state.okKeyupSeen = true;
        if (state.okSwallow) {                 // release of an OK that already did its job
            state.okSwallow = null;
            if (state.okDown) { clearTimeout(state.okDown.timer); state.okDown = null; }
            e.preventDefault();
            return;
        }
        var od = state.okDown;
        if (!od) { return; }
        clearTimeout(od.timer);
        state.okDown = null;
        if (!od.long) { okShort(); }
        e.preventDefault();
    }

    // An OK press that did something on keydown (chose a channel, a menu item, opened the guide...)
    // must not act again: its auto-repeats and its release are ignored, so they don't reach the
    // next screen (e.g. pause the channel just chosen, or tune a guide row). Remotes that report
    // releases end this on key-up; for those that don't, only quick repeats count as the same press.
    function okSwallowing(e) {
        var sw = state.okSwallow;
        if (e.keyCode !== KEY.ENTER || !sw) { return false; }
        var gap = Date.now() - sw.lastAt;
        if (gap < (state.okKeyupSeen ? 1500 : (sw.repeats ? 450 : 600))) {
            sw.lastAt = Date.now();
            sw.repeats++;
            return true;
        }
        state.okSwallow = null;
        return false;
    }

    function onKey(e) {
        // A key during the splash just skips it: nothing happens on a screen you can't see yet.
        var sp = $('splash');
        if (sp && !sp.classList.contains('out')) { e.preventDefault(); hideSplash(); return; }
        if (state.sleep && state.sleep.warned) { clearSleepTimer(false); e.preventDefault(); return; }
        if (okSwallowing(e)) { e.preventDefault(); return; }
        // Back held (or repeated by the remote) is one press: otherwise closing the guide would also
        // close the channel list under it. A release, or 0.7 s, ends the press.
        var kb = e.keyCode;
        if (kb === KEY.RETURN || kb === KEY.ESC || kb === KEY.BACKSPACE) {
            var nowB = Date.now();
            if (state.backDownAt && !state.backUpSeen && nowB - state.backDownAt < 700) { state.backDownAt = nowB; e.preventDefault(); return; }   // still held: the window slides
            state.backDownAt = nowB;
            state.backUpSeen = false;
        }
        // A fresh OK that wasn't part of the watch-screen press-and-hold (which handles its own repeats).
        if (onKeyDispatch(e) !== 'held' && e.keyCode === KEY.ENTER) {
            state.okSwallow = { lastAt: Date.now(), repeats: 0 };
        }
    }

    function onKeyDispatch(e) {
        // Swallow the repeats of an OK that is being held down.
        if (e.keyCode === KEY.ENTER && state.okDown && Date.now() - state.okDown.lastAt < 450) {
            state.okDown.lastAt = Date.now();
            state.okDown.repeats++;
            e.preventDefault();
            return 'held';
        }
        if (onRemindKey(e)) { return; }
        if (replayKey(e)) { return; }
        if (layers.dispatch(e)) { return; }
        var k = e.keyCode;

        if (state.lock && !state.panelOpen) {
            var LK = state.lock;
            if (LK.pad === undefined) { LK.pad = 0; }
            if (k >= 48 && k <= 57) { lockDigit(String(k - 48)); e.preventDefault(); return; }
            if (k === KEY.LEFT || k === KEY.RIGHT) {
                if (LK.pad < PIN_PAD.length) { LK.pad = (LK.pad + (k === KEY.LEFT ? PIN_PAD.length - 1 : 1)) % PIN_PAD.length; }
                else { LK.pad = LK.lastPad || 0; }
                renderPin(); e.preventDefault(); return;
            }
            if (k === KEY.DOWN) { if (LK.pad < PIN_PAD.length) { LK.lastPad = LK.pad; LK.pad = PIN_PAD.length; renderPin(); } e.preventDefault(); return; }
            if (k === KEY.UP) { if (LK.pad === PIN_PAD.length) { LK.pad = LK.lastPad || 0; renderPin(); } e.preventDefault(); return; }
            if (k === KEY.ENTER) {
                if (LK.pad === PIN_PAD.length) { openPanel(); }
                else if (PIN_PAD[LK.pad] === 'del') { LK.entered = LK.entered.slice(0, -1); LK.msg = ''; renderPin(); }
                else { lockDigit(PIN_PAD[LK.pad]); }
                e.preventDefault(); return;
            }
            // Behind live: Back goes to live instead (locked there too, the lock stays).
            if (LK.pos !== null && (k === KEY.RETURN || k === KEY.ESC || k === KEY.BACKSPACE)) {
                if (lockedProg(LK.ch)) { lockToLive(); } else { hideLock(); goLive(); }
                e.preventDefault();
                return;
            }
            // Nothing plays under the lock screen.
            if (k === KEY.PLAY || k === KEY.PAUSE || k === KEY.PLAY_PAUSE || k === KEY.REWIND || k === KEY.FF || k === KEY.STOP ||
                k === KEY.RED) { e.preventDefault(); return; }
        }
        if (k >= 48 && k <= 57) { onDigit(String(k - 48)); e.preventDefault(); return; }
        if (state.digitBuffer && k === KEY.ENTER) { commitDigits(); e.preventDefault(); return; }
        if (splitActive() && !state.panelOpen && !state.lock && dualKey(k)) { e.preventDefault(); return; }

        if (k === KEY.ENTER && !state.panelOpen && state.current) {
            var od = state.okDown = { at: Date.now(), lastAt: Date.now(), long: false, repeats: 0 };
            od.timer = setTimeout(function () {
                if (state.okDown !== od) { return; }
                // Held: repeats arrived, or this remote sends key-ups and none came. Otherwise the
                // remote may not report releases at all, so treat it as an ordinary press.
                if (od.repeats > 0 || state.okKeyupSeen) {
                    od.long = true;
                    od.lastAt = Date.now();
                    cancelScrub(true);                       // a previewed point: back to where you were
                    if (state.barVisible) { hidePlayerBar(); }
                    openGuide();
                } else { state.okDown = null; okShort(); }
            }, LONG_PRESS_MS);
            e.preventDefault();
            return 'held';
        }
        var watchingBar = !state.panelOpen && state.current && state.barVisible;
        var pausedNoBar = !state.panelOpen && state.current && state.paused && !state.barVisible;

        switch (k) {
            case KEY.UP:
                if (state.panelOpen) {
                    var su = holdStep(e);
                    if (state.filterFocus) { /* already at the heading */ }
                    else if (state.focus === 0 && !state.pick && !holding()) { setFilterFocus(true); }   // up to the heading: switch lists
                    else { moveFocus(-su, holding()); }
                }
                else if (watchingBar) { barKey(k); }
                else if (state.current && !state.panelOpen && !splitActive() && state.view.length > 1) { openMini(1); }
                else if (state.current && !state.panelOpen) { showPlayerBar(); }
                else { zap(1); }
                break;
            case KEY.DOWN:
                if (state.panelOpen && state.filterFocus) { setFilterFocus(false); }
                else if (state.panelOpen) { var sd = holdStep(e); moveFocus(sd, holding()); }
                else if (watchingBar) { barKey(k); }
                else if (state.current && !state.panelOpen && !splitActive() && state.view.length > 1) { openMini(-1); }
                else if (state.current && !state.panelOpen) { showPlayerBar(); }
                else { zap(-1); }
                break;
            case KEY.REWIND:                            // not while a channel change is pending
                if (!state.panelOpen && state.current && !state.zapTimer) { scrubBy(-REWIND_STEP_S); }
                break;
            case KEY.FF:
                if (!state.panelOpen && state.current && !state.zapTimer) { scrubBy(FORWARD_STEP_S); }
                break;
            case KEY.CH_UP: case KEY.PAGE_UP:
                if (state.panelOpen) { if (state.filterFocus) { setFilterFocus(false); } moveFocus(-8); } else { zap(1); }
                break;
            case KEY.CH_DOWN: case KEY.PAGE_DOWN:
                if (state.panelOpen) { if (state.filterFocus) { setFilterFocus(false); } moveFocus(8); } else { zap(-1); }
                break;
            case KEY.ENTER:
                if (state.panelOpen && state.filterFocus) {
                    setFilterFocus(false);
                } else if (state.panelOpen && state.pick) {
                    var pm = state.pick, pch = state.view[state.focus];
                    endPick();
                    if (pch) { startDual(pm, pch); }
                    closePanel();
                } else if (state.panelOpen) {
                    var ch = state.view[state.focus];
                    if (ch && !isPlayingCh(ch)) { tune(ch); }
                    closePanel();
                } else {
                    onWatchEnter();
                }
                break;
            case KEY.LEFT:
                if (state.panelOpen && state.filterFocus) { stepFilter(-1); }
                else if (state.panelOpen) { if (state.pick) { endPick(); } openGuide(); }
                else if (watchingBar) { barKey(k); }
                else if (pausedNoBar) { showPlayerBar(); }
                else { openPanel(); }
                break;
            case KEY.RIGHT:
                if (state.panelOpen && state.filterFocus) { stepFilter(1); }
                else if (state.panelOpen) { if (state.current) { closePanel(); } }
                else if (watchingBar) { barKey(k); }
                else if (pausedNoBar) { showPlayerBar(); }
                else if (state.current) { showPlayerBar(); }   // Right: the player bar (Settings is its ⚙)
                break;
            case KEY.GUIDE:
                openGuide();
                break;
            case KEY.CAPTION:
                toggleSubs();
                break;
            case KEY.INFO:
                if ($('banner').classList.contains('hidden')) { showBanner(); } else { hide($('banner')); }
                break;
            case KEY.PREV_CH:
                goPrevious();
                break;
            case KEY.RETURN: case KEY.ESC: case KEY.BACKSPACE:
                if (state.panelOpen && state.filterFocus) { setFilterFocus(false); }
                else if (state.panelOpen && state.pick) { endPick(); closePanel(); }
                else if (state.panelOpen && state.listMoved && state.focus > 0) { moveFocus(-state.focus, true); state.listMoved = false; }   // scrolled: to the top first
                else if (state.panelOpen && state.current) { closePanel(); }
                else if (state.barVisible && state.scrub && state.scrub.manual) { cancelScrub(true); renderPlayerBar(); scheduleBarHide(); }   // Back: not there after all
                else if (state.barVisible) { hidePlayerBar(); }
                else if (pausedNoBar) { showPlayerBar(); }
                else if (!$('banner').classList.contains('hidden')) { hide($('banner')); }
                else if (state.dual) { stopDual(); }
                else if (Date.now() < state.exitArmedUntil) { exitApp(); }
                else { state.exitArmedUntil = Date.now() + 3000; toast('Press Back again to exit'); }
                break;
            case KEY.EXIT:
                exitApp();
                break;
            case KEY.RED:
                if (state.current && !state.panelOpen) { instantReplay(); } else { openTunerSettings(); }
                break;
            case KEY.GREEN:
                if (state.dual) { if (state.dual.mode === 'split') { swapDualSound(); } else { swapPictures(); } }
                else { cycleAudio(); }
                break;
            case KEY.YELLOW:
                toggleFavourite();
                break;
            case KEY.BLUE:
                cycleFilter();
                break;
            case KEY.STOP:
                stopWatching();
                break;
            case KEY.PLAY_PAUSE:
                if (watching()) { cancelScrub(); togglePause(); showPlayerBar('pp'); }
                else if (state.current && state.failed) { tune(state.current); }          // stopped after an error: try again
                else if (!state.current && state.view[state.focus]) { tune(state.view[state.focus]); closePanel(); }
                break;
            case KEY.PLAY:
                if (watching() && state.paused) { cancelScrub(); resumeTV(); showPlayerBar('pp'); }   // a previewed point: play from it
                else if (state.current && state.failed) { tune(state.current); }
                else if (!state.current && state.view[state.focus]) { tune(state.view[state.focus]); closePanel(); }
                break;
            case KEY.PAUSE:
                if (watching()) { cancelScrub(); pauseTV(); showPlayerBar('pp'); }
                break;
            default:
                return;   // let unhandled keys (volume etc.) through
        }
        e.preventDefault();
    }

    function toggleFavourite() {
        var ch = state.panelOpen ? state.view[state.focus] : state.current;
        if (ch) { setFavourite(ch, !settings.favs[ch.GuideNumber]); }
    }

    function setFavourite(ch, on) {
        settings.favs[ch.GuideNumber] = on;
        state.guideRev = (state.guideRev || 0) + 1;
        toast((on ? 'Added ' : 'Removed ') + ch.GuideName + (on ? ' to' : ' from') + ' favourites');
        saveSettings();
        if (settings.listFilter === 'favs') { buildView(); } else { renderList(); }
    }

    // ------------------------------------------------------------------
    document.body.classList.add('idle');
    if (!av) { hide($('av-player')); }   // desktop preview: no video plane
    renderList();
    document.addEventListener('DOMContentLoaded', start);   // not 'load': no need to wait for images

    // Exposed for automated testing in a desktop browser, only when asked for. Never includes
    // settings: they hold the API keys.
    if (window.SETTEE_DEBUG) { window.__settee = { state: state, connect: connect, onKey: onKey, placeDvbSub: placeDvbSub, playPos: playPos, checkLock: checkLock, renderGuide: renderGuide, renderReplay: renderReplay, restyleSub: restyleSub }; }
})();
