// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nav Roudsari. See LICENSE and NOTICE.
/*
 * Settee rewind service. Runs as a Tizen web service on the TV (Node 18).
 *
 * One tuner session at a time. The service owns the tuner connection and:
 *   - streams to the TV player from any point of the recording (/s/relay.ts), following live:
 *     each connection has its own position, so a paused player just stops reading and
 *     carries on from the same byte when it plays again (instant pause/resume);
 *   - cuts it into keyframe-aligned segments (tsseg.js);
 *   - keeps the last RAM_SEC seconds in memory (instant replay, no storage writes);
 *   - writes to storage while "held" (paused/behind live) or always (Always mode), only where
 *       the user chose (Save to, the store= parameter): a USB stick (default), the TV's internal
 *       storage (pause/rewind only, never Always), or nowhere ('none', also sent for Rewind Off).
 *       Internal storage has a user cap (1/2/4 GB), a 2 GB reserve, a 50% cap, a daily write cap
 *       (checked while recording too) and an eMMC wear check;
 *
 * Phone setup: on request from the app, a one-page form opens on the home network for 5 minutes
 * (random one-time code in the address, private-network callers only, closes after one save),
 * so a TMDB key can be pasted from a phone instead of typed with the remote.
 *
 * Safety: otherwise listens on 127.0.0.1 only (Host, Origin, launch-secret and session-id checks: see allowed()),
 * makes no internet connections, only connects to
 * private-network tuner addresses, deletes its recording on channel change/stop, and
 * stops itself (freeing the tuner) if the app goes quiet.
 */
'use strict';

// Node does file work (and zlib, for subtitle images) on 4 worker threads by default. A hung USB
// stick can tie several up at once (a delete, a write per picture, a free-space look), which
// would stall the TV-storage recording and subtitles too: more threads leave room. Read by libuv
// when it first needs a worker, so it only helps if this runs before that (it does when the
// service is started on its own; harmless otherwise).
if (!process.env.UV_THREADPOOL_SIZE) { process.env.UV_THREADPOOL_SIZE = '12'; }

const http = require('http');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const path = require('path');
const { Segmenter, ptsDiff } = require('./tsseg.js');
const { DvbSubDecoder, composite } = require('./dvbsub.js');
const { encodeRGBA } = require('./png.js');
const { Retimer, RampRetimer } = require('./retime.js');
const { LatmToAdts } = require('./latm.js');
const { Steady, MpegWatch } = require('./steady.js');

const VERSION = 'ts1';
const PORT = +(process.env.SETTEE_PORT || 9124);
const ENV = process.env;
const RAM_SEC = +(ENV.SETTEE_RAM_SEC || 30);
const MIN_BUDGET_SEC = +(ENV.SETTEE_MIN_BUDGET_SEC || 300);   // less than 5 minutes of room: don't record
const INTERNAL_RESERVE = 2 * 1024 ** 3;     // never leave the TV with less than this
const USB_RESERVE = 300 * 1024 ** 2;
const INTERNAL_DAILY_CAP = 4 * 1024 ** 3;   // wear guard for the TV's own flash
const SAVE_TO = ['usb', 'tv', 'none'];
const TV_MAX_DEFAULT = 2 * 1024 ** 3;       // the most kept on the TV's own storage (the user picks 1, 2 or 4 GB)
function tvMaxOf(q) { const g = +q.tvmax; return g >= 1 && g <= 4 ? g * 1024 ** 3 : TV_MAX_DEFAULT; }
const CAP_SEC = +(ENV.SETTEE_CAP_SEC || 7200);   // the most kept on storage in any mode (2 hours)
const IDLE_MS = +(ENV.SETTEE_IDLE_MS || 45000);   // no app contact for this long: stop and free the tuner
const RELAY_HIGH = 512 * 1024;   // keep at most this much queued per player; a paused player just stops reading
const BUF_DIR = '.settee-buffer';
const PAIR_PORT = +(ENV.SETTEE_PAIR_PORT || 9125);
const PAIR_MS = 5 * 60 * 1000;
const NODATA_MS = +(ENV.SETTEE_NODATA_MS || 10000);   // tuner sent nothing for this long: reconnect
const BUSY_RETRIES = 2, BUSY_RETRY_MS = +(ENV.SETTEE_BUSY_RETRY_MS || 800);   // tuner busy (5xx) on a first try

const BUSY_FREED_MS = +(ENV.SETTEE_BUSY_FREED_MS || 9000);   // how long, when we've only just freed one ourselves
let freedAt = 0;

const CFG = {
    mediaRoot: process.env.SETTEE_MEDIA || '/opt/media',
    internalCandidates: (process.env.SETTEE_INTERNAL ? [process.env.SETTEE_INTERNAL] : [])
        .concat(['/opt/usr/home/owner/apps_rw/SetteeTV01/data', path.resolve(__dirname, '../../../data')]),
    wearPaths: ENV.SETTEE_WEAR ? [ENV.SETTEE_WEAR] : ['/sys/block/mmcblk0/device/life_time', '/sys/class/mmc_host/mmc0/mmc0:0001/life_time'],
    eolPaths: ['/sys/block/mmcblk0/device/pre_eol_info'],
    // SETTEE_TEST: running off the TV (a stream on this machine, a plain folder standing in for a stick)
    allowLoopbackTuner: !!process.env.SETTEE_TEST,
    anyDevUsb: !!process.env.SETTEE_TEST
};

let server = null;
let S = null;               // the current session
let S2 = null;              // a second picture (picture-in-picture / side by side): like S, but never Always (saved only while held)
const alive = sess => sess === S || sess === S2;
let idleTimer = null;

const log = (...a) => { if (process.env.SETTEE_DEBUG) { console.log('[ts]', ...a); } };

// ---------------------------------------------------------------- storage

// A storage device that stops answering (a failing stick) leaves each request to it waiting for
// good, and each one holds one of Node's few worker threads (file access and subtitle images share
// them). So every request to a device is noted, a device with one waiting over HUNG_MS counts as
// hung, and nothing more is asked of it until that one answers: it isn't picked for recording, its
// files are skipped when playing, and free space and the like keep their last answer.
const HUNG_MS = +(ENV.SETTEE_HUNG_MS || 10000);
const ops = new Map();   // device (storage base) -> Map(op number -> started at)
let opSeq = 0;
function opStart(base) {
    if (!base) { return () => { /* nothing noted */ }; }
    const id = ++opSeq;
    let m = ops.get(base);
    if (!m) { m = new Map(); ops.set(base, m); }
    m.set(id, Date.now());
    return () => { m.delete(id); if (!m.size && ops.get(base) === m) { ops.delete(base); } };
}
function hung(base) {
    const m = base && ops.get(base);
    if (!m) { return false; }
    const now = Date.now();
    for (const t of m.values()) { if (now - t > HUNG_MS) { return true; } }
    return false;
}
// The device a file or folder of ours is on: the stick or TV-storage folder it's under.
function baseOf(d) { return path.basename(d) === BUF_DIR ? path.dirname(d) : d; }

// fs.statfsSync is Node 18.15+. Without it free space can't be checked, so nothing is recorded.
const HAS_STATFS = typeof fs.statfsSync === 'function';
const NO_STATFS_NOTE = 'this TV\'s service runtime (Node ' + process.version + ') can\'t check free space, so recording to storage is off';

// Free space is looked up for every segment (trim) and every status poll. A slow or hung stick
// (NTFS, a failing one) must not block the streams, so the answer is kept and refreshed in the
// background every few seconds; only the very first look at a storage waits for it.
const STATFS_MS = +(ENV.SETTEE_STATFS_MS || 3000);
const statCache = new Map();   // dir -> { at, v (null: failed), own, busy }
// Between looks, our own writes and deletes there are allowed for, so trimming doesn't count a
// deleted file twice (once as free, once as ours) and spiral down. A file whose delete is still
// under way counts as free: it's neither ours any more nor freed yet.
function statfs(dir) {
    if (!HAS_STATFS) { return null; }
    const hit = statCache.get(dir), now = Date.now();
    if (hit) {
        if (now - hit.at >= STATFS_MS) { statfsRefresh(dir); }
        if (!hit.v) { return null; }
        return { free: Math.max(0, hit.v.free + hit.own - ownOn(dir)), total: hit.v.total };
    }
    let v = null;
    const own = ownOn(dir) + pendingOn(dir);
    if (hung(dir)) { statCache.set(dir, { at: 0, v: null, own }); return null; }   // asked in the background
    try {
        const s = fs.statfsSync(dir);
        v = { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
    } catch (e) { v = null; }
    statCache.set(dir, { at: now, v, own });                // a failure is asked again, in the background
    return v && { free: v.free + pendingOn(dir), total: v.total };
}
// busy: a look under way (since busy ms). One that never answers doesn't block looks for good:
// after HUNG_MS another may go, unless the device is hung (then it would only wait too).
function stillBusy(hit) { return !!hit.busy && Date.now() - hit.busy < HUNG_MS; }
function statfsRefresh(dir) {
    const hit = statCache.get(dir);
    if (!hit || stillBusy(hit) || hung(dir)) { return; }
    if (typeof fs.statfs !== 'function') { statCache.delete(dir); return; }   // next look asks again (at once)
    hit.busy = Date.now();
    const own = ownOn(dir) + pendingOn(dir), done = opStart(dir);
    fs.statfs(dir, (err, s) => {
        done();
        if (statCache.get(dir) !== hit) { return; }          // forgotten meanwhile
        statCache.set(dir, { at: Date.now(), v: err ? null : { free: s.bavail * s.bsize, total: s.blocks * s.bsize }, own });
    });
}
// Looked at ahead of need (start, then every tick, in the background once known), so a pause
// finds the answers ready rather than waiting on a slow stick.
function warmStorage() {
    for (const u of usbDirs()) { if (!hung(u)) { statfs(u); writable(u); } }
    const b = internalBase();
    if (b) { statfs(b); }
}
// Both pictures' files on the storage at base (or under it: a stick's own folder).
function ownOn(base) { return baseBytes(S, base) + baseBytes(S2, base); }

// Deleting files: a few at a time, in the background. Thousands at once (a channel change after a
// long recording) would take every worker thread Node has for files, and the new recording's
// writes, the player's reads and subtitle images would all wait behind them. Each storage device
// has its own queue, so deletes stuck on a hung stick don't hold up those on the TV's storage.
const DELETE_AT_ONCE = 2;    // per device
const delQueues = new Map(); // device (storage base) -> { q: [{ file, base, size }], running }
const pending = new Map();   // storage base -> bytes waiting to be deleted there
function pendingOn(base) { return pending.get(base) || 0; }
function pendingAdd(base, n) {
    if (!base) { return; }
    const v = pendingOn(base) + n;
    if (v > 0) { pending.set(base, v); } else { pending.delete(base); }
}
// base: the storage the file is on (null: a leftover from an earlier run, <base>/<BUF_DIR>/<file>).
function unlinkLater(file, base, size) {
    pendingAdd(base, size);
    const key = base || path.dirname(path.dirname(file));
    let d = delQueues.get(key);
    if (!d) { d = { q: [], running: 0 }; delQueues.set(key, d); }
    d.q.push({ file, base, size });
    delPump(key, d);
}
function delPump(key, d) {
    while (d.running < DELETE_AT_ONCE && d.q.length && !hung(key)) {   // hung: they wait (see delKick)
        const j = d.q.shift();
        d.running++;
        const done = opStart(key);
        fs.unlink(j.file, () => {
            done();
            d.running--;
            pendingAdd(j.base, -j.size);
            if (d.q.length) { delPump(key, d); } else if (!d.running && delQueues.get(key) === d) { delQueues.delete(key); }
        });
    }
}
// Deletes held back on a device that was hung carry on once it answers again (every tick).
function delKick() { for (const [key, d] of delQueues) { delPump(key, d); } }
// Shutting down: what's still waiting is deleted now (in the background it might never finish).
function unlinkAllNow() {
    for (const [key, d] of delQueues) {
        if (hung(key)) { continue; }                     // it would block the shutdown: left for next time
        while (d.q.length) {
            const j = d.q.shift();
            try { fs.unlinkSync(j.file); } catch (e) { /* already gone */ }
            pendingAdd(j.base, -j.size);
        }
    }
}

function readFirst(paths) {
    for (const p of paths) {
        try { return fs.readFileSync(p, 'utf8').trim(); } catch (e) { /* not readable here */ }
    }
    return null;
}

// eMMC life time estimate: "0xAA 0xBB", each 0x01 = 0-10% used ... 0x0B = exceeded.
// Changes over years in 10% bands, so cached for 10 min rather than read from sysfs every poll.
const WEAR_MS = 10 * 60 * 1000;
let wearCache = null;
function wearInfo() {
    const key = CFG.wearPaths.join('|') + '||' + CFG.eolPaths.join('|');
    const now = Date.now();
    if (wearCache && wearCache.key === key && now - wearCache.at < WEAR_MS) { return wearCache.v; }
    const lt = readFirst(CFG.wearPaths), eol = readFirst(CFG.eolPaths);
    const out = { readable: !!lt, lifeTime: lt, preEol: eol, usedPct: null, ok: true };
    if (lt) {
        const v = lt.split(/\s+/).map(x => parseInt(x, 16)).filter(x => !isNaN(x));
        if (v.length) {
            const worst = Math.max(...v);
            out.usedPct = worst >= 0x0b ? 100 : worst * 10;   // upper bound of the band
            if (worst >= 0x05) { out.ok = false; }            // over ~40% used: stop using internal storage
        }
    }
    if (eol && parseInt(eol, 16) >= 0x02) { out.ok = false; } // reserved blocks running low
    wearCache = { key, at: now, v: out };
    return out;
}

// Mounted sticks only: a USB folder left behind unmounted is on the TV's own storage (same device
// as the media root), and writing there would break the user's "nothing on the TV" choice.
// Reused for a few seconds like free space (the status poll asks several times each go).
// After the first look, refreshed in the background (a hung stick's folder can block a stat).
let usbCache = null, usbBusy = false;
function usbDirs() {
    const now = Date.now();
    if (usbCache) {
        if (now - usbCache.at >= STATFS_MS && !(usbBusy && now - usbBusy < 2 * HUNG_MS)) { usbRefresh(); }
        return usbCache.v.slice();
    }
    let v = [];
    try {
        const rootDev = fs.statSync(CFG.mediaRoot).dev;
        v = fs.readdirSync(CFG.mediaRoot).filter(n => /^usb/i.test(n)).map(n => path.join(CFG.mediaRoot, n)).filter(d => {
            try { const st = fs.statSync(d); return st.isDirectory() && (CFG.anyDevUsb || st.dev !== rootDev); } catch (e) { return false; }
        });
    } catch (e) { v = []; }
    usbCache = { at: now, v };
    return v.slice();
}
function usbRefresh() {
    usbBusy = Date.now();
    const fsp = fs.promises, was = usbCache ? usbCache.v : [];
    // A stick that doesn't answer within HUNG_MS (or is hung already) keeps its place in the list:
    // it is skipped where it matters (pickStore), and the look carries on to the others.
    const statOf = d => {
        if (hung(d)) { return Promise.resolve(null); }
        const done = opStart(d);
        const p = fsp.stat(d).then(st => { done(); return st; }, e => { done(); throw e; });
        return Promise.race([p, new Promise(r => setTimeout(() => r(null), HUNG_MS).unref())]);
    };
    (async () => {
        let v = [];
        try {
            const rootDev = (await fsp.stat(CFG.mediaRoot)).dev;
            const names = (await fsp.readdir(CFG.mediaRoot)).filter(n => /^usb/i.test(n));
            for (const n of names) {
                const d = path.join(CFG.mediaRoot, n);
                try {
                    const st = await statOf(d);
                    if (!st) { if (was.indexOf(d) >= 0) { v.push(d); } continue; }
                    if (st.isDirectory() && (CFG.anyDevUsb || st.dev !== rootDev)) { v.push(d); }
                } catch (e) { /* gone */ }
            }
        } catch (e) { v = []; }
        return v;
    })().then(v => { usbBusy = 0; if (usbCache) { usbCache = { at: Date.now(), v }; } }, () => { usbBusy = 0; });
}

// Can we write there: as free space, kept and refreshed in the background after the first look.
const writableCache = new Map();
function writable(d) {
    const hit = writableCache.get(d), now = Date.now();
    if (hit) {
        if (now - hit.at >= STATFS_MS && !stillBusy(hit) && !hung(d)) {
            hit.busy = now;
            const done = opStart(d);
            fs.access(d, fs.constants.W_OK, err => { done(); if (writableCache.get(d) === hit) { writableCache.set(d, { at: Date.now(), v: !err }); } });
        }
        return hit.v;
    }
    if (hung(d)) { writableCache.set(d, { at: 0, v: false }); return false; }   // asked in the background
    let v = false;
    try { fs.accessSync(d, fs.constants.W_OK); v = true; } catch (e) { v = false; }
    writableCache.set(d, { at: now, v });
    return v;
}

// A store that failed: look again now rather than trust what was seen a moment ago. In the
// background, like every look after the first: a blocking one on a device that has just failed
// could hang the whole service.
function forgetStorage(base) {
    for (const [m, k] of [[statCache, base], [writableCache, base], [bufDirCache, path.join(base, BUF_DIR)]]) {
        const hit = m.get(k);
        if (hit) { hit.at = 0; }
    }
    if (usbCache) { usbCache.at = 0; }
}

// Our buffer folder on a store: made if missing, and only ever a real folder. A link (a crafted
// stick could point it anywhere the app can write) is refused, never followed. Like free space,
// only the first look waits (every pause and tick asks); after that the answer is kept and
// looked at again in the background.
const bufDirCache = new Map();   // dir -> { at, v, busy }
function ensureBufDir(d) {
    const hit = bufDirCache.get(d);
    if (hit) {
        if (!stillBusy(hit) && !hung(baseOf(d)) && Date.now() - hit.at >= STATFS_MS) { bufDirRefresh(d, hit); }
        return hit.v;
    }
    if (hung(baseOf(d))) { bufDirCache.set(d, { at: 0, v: false, busy: 0 }); return false; }   // asked in the background
    let v = false;
    try { fs.mkdirSync(d); } catch (e) { if (e.code !== 'EEXIST') { v = null; } }
    if (v !== null) {
        try {
            const st = fs.lstatSync(d);
            fs.accessSync(d, fs.constants.W_OK);
            v = !st.isSymbolicLink() && st.isDirectory();
        } catch (e) { v = false; }
    }
    bufDirCache.set(d, { at: Date.now(), v: !!v, busy: 0 });
    return !!v;
}
function bufDirRefresh(d, hit) {
    hit.busy = Date.now();
    const opDone = opStart(baseOf(d));
    const done = v => {
        opDone();
        if (bufDirCache.get(d) !== hit) { return; }          // forgotten meanwhile
        bufDirCache.set(d, { at: Date.now(), v, busy: 0 });
        // Usable again (stick fixed, folder back): a recording waiting for it can start now.
        if (v && !hit.v) { for (const x of [S, S2]) { if (x && !x.persist && (x.mode === 'always' || x.hold)) { refreshPersist(x); } } }
    };
    fs.mkdir(d, e => {
        if (e && e.code !== 'EEXIST') { return done(false); }
        fs.lstat(d, (e2, st) => {
            if (e2 || st.isSymbolicLink() || !st.isDirectory()) { return done(false); }
            fs.access(d, fs.constants.W_OK, e3 => done(!e3));
        });
    });
}

// The names this service gives its files: <16 hex session id>-<segment number>-<write number>.ts
// (each write its own name: a file deleted later can never be one written again since).
// Without the write number: from an earlier version, cleared the same way.
const SEG_FILE = /^([0-9a-f]{16})-\d+(?:-\d+)?\.ts$/;

function internalBase() {
    for (const d of CFG.internalCandidates) {
        try { if (fs.statSync(d).isDirectory()) { return d; } } catch (e) { /* next */ }
    }
    return null;
}

// USB sticks, for Settings: found at all, usable (writable, free space known), free space.
function usbInfo() {
    const all = usbDirs();
    for (const u of all) {
        const st = statfs(u);
        if (st && writable(u)) { return { found: true, usable: true, freeMB: Math.round(st.free / 1048576) }; }   // checked without writing to it
    }
    return { found: all.length > 0, usable: false };
}

// The TV's own storage, for Settings: free space, how much a recording may use (half the free
// space, leaving 2 GB; our own files count as free), and whether its wear allows it at all.
function tvStorageInfo() {
    const base = internalBase(), st = base ? statfs(base) : null, wear = wearInfo();
    if (!st) { return { available: false, why: base ? 'free space unknown' : 'no TV storage found' }; }
    const internal = x => !!x && x.kind === 'internal';
    const own = (S ? bytesOn(S, internal) : 0) + (S2 ? bytesOn(S2, internal) : 0), free = st.free + own;
    const usable = Math.max(0, Math.min(free * 0.5, free - INTERNAL_RESERVE));   // what fits (Settings offers sizes up to this)
    const capped = dailyRead() >= INTERNAL_DAILY_CAP;
    return { available: wear.ok && !capped && usable >= 512 * 1024 ** 2,
        why: !wear.ok ? 'storage reports heavy wear' : capped ? 'today\'s write limit for TV storage is reached' : null,
        freeMB: Math.round(free / 1048576), usableMB: Math.round(usable / 1048576), wearPct: wear.usedPct };
}

function dailyFile() { const b = internalBase(); return b ? path.join(b, '.settee-writes.json') : null; }
function today() { return new Date().toISOString().slice(0, 10); }
// Kept in memory and written at most once a minute (a write for every 2 s segment would itself
// wear the flash it guards).
let daily = null, dailyFlushAt = 0;
function dailyState() {
    const day = today();
    if (!daily || daily.day !== day) {
        let bytes = 0;
        try { const d = JSON.parse(fs.readFileSync(dailyFile(), 'utf8')); if (d.day === day) { bytes = +d.bytes || 0; } } catch (e) { /* none yet */ }
        daily = { day, bytes, dirty: false };
    }
    return daily;
}
function dailyRead() { return dailyFile() ? dailyState().bytes : 0; }
function dailyAdd(n) {
    if (!dailyFile()) { return; }
    const d = dailyState();
    d.bytes += n;
    d.dirty = true;
    if (Date.now() - dailyFlushAt > 60000) { dailyFlush(); }
}
function dailyFlush() {
    const f = dailyFile();
    if (!daily || !daily.dirty || !f) { return; }
    dailyFlushAt = Date.now();
    daily.dirty = false;
    try { fs.writeFileSync(f, JSON.stringify({ day: daily.day, bytes: daily.bytes })); } catch (e) { /* best effort */ }
}

// Where to record: USB if present and writable, else the TV's storage when the rules allow.
// The user's choice (Settings → Rewind & replay → Save to) is followed exactly: 'usb' (the
// default) never falls back to the TV's own storage, 'tv' never uses a stick, 'none' saves nothing.
function saveTo(sess) { return SAVE_TO.indexOf(sess.saveTo) >= 0 ? sess.saveTo : 'usb'; }
function storeMatches(sess) {
    const w = saveTo(sess);
    return !!sess.store && ((w === 'usb' && sess.store.kind === 'usb') || (w === 'tv' && sess.store.kind === 'internal'));
}

// A store that failed or couldn't keep up rests for 5 minutes; others can still be used.
function backedOff(sess, base) { return sess.slowBase === base && Date.now() < sess.slowUntil; }
function clearBackoff(sess) { sess.slowBase = null; sess.slowUntil = 0; }
// A new Save to choice: what was failing before may not apply any more.
function setSaveTo(sess, store) { if (store !== sess.saveTo) { clearBackoff(sess); } sess.saveTo = store; }

// Our files on a store (or the stores a check picks), wherever they were written.
function bytesOn(sess, test) {
    let n = 0;
    for (const seg of sess.segs) { if (seg.file && test(seg.fileStore)) { n += seg.size; } }
    return n;
}

// Our files on one storage device, from whichever store (current or retired) wrote them.
function baseBytes(sess, base) { return sess ? bytesOn(sess, x => !!x && x.base === base) : 0; }
function otherSession(sess) { return sess === S ? S2 : sess === S2 ? S : null; }

// Room one recording could take on a store (as budgetBytes): free space with our own files (and
// those of the other picture recording there) counted as free, less the reserve; on the TV also
// at most half the free space and at most "Most kept on the TV"; halved when the other picture
// records there too. So a recording that has filled a stick doesn't shut the other picture out:
// once that one starts, the first is trimmed to its half.
function roomOn(sess, kind, base, st) {
    const o = otherSession(sess);
    const shared = !!(o && !o.stopped && o.persist && o.store && o.store.base === base);
    const free = st.free + baseBytes(sess, base) + (shared ? baseBytes(o, base) : 0);
    let room = kind === 'usb' ? free - USB_RESERVE :
        Math.min(free * 0.5, free - INTERNAL_RESERVE, sess.tvMax || TV_MAX_DEFAULT);
    if (shared) { room /= 2; }
    return room;
}

function pickStore(sess) {
    const want = saveTo(sess);
    if (want === 'none') { sess.storeNote = 'saving is off'; return null; }
    const need = MIN_BUDGET_SEC * sess.byteRate;            // room for at least 5 minutes
    if (want === 'usb') {
        const sticks = usbDirs();
        let why = sticks.length ? 'the USB stick can\'t be written to' : 'no USB stick';
        for (const u of sticks) {                        // the first stick that can take a recording
            if (hung(u)) { why = 'the USB stick isn\'t responding'; continue; }
            const st = statfs(u);
            if (!st || !writable(u)) { continue; }
            if (backedOff(sess, u)) { why = sess.storeNote || 'storage too slow; recording paused'; continue; }
            if (roomOn(sess, 'usb', u, st) < need) { why = 'the USB stick is full'; continue; }
            const dir = path.join(u, BUF_DIR);
            if (ensureBufDir(dir)) { cleanDir(dir); sess.storeNote = null; return { kind: 'usb', base: u, dir, bytes: 0 }; }
        }
        sess.storeNote = why;
        return null;
    }
    // The TV's own storage: pause/rewind only (never Always), within its limits; the folder is
    // only made once a recording will really start there.
    if (!sess.hold) { return null; }
    const base = internalBase();
    if (!base) { sess.storeNote = 'no TV storage found'; return null; }
    if (backedOff(sess, base)) { return null; }                  // the note from the failure stays
    if (hung(base)) { sess.storeNote = 'TV storage isn\'t responding'; return null; }
    if (!wearInfo().ok) { sess.storeNote = 'TV storage wear indicator is high; not recording to it'; return null; }
    if (dailyRead() >= INTERNAL_DAILY_CAP) { sess.storeNote = 'daily limit for TV storage reached'; return null; }
    const st = statfs(base);
    if (!st) { sess.storeNote = 'free space on the TV unknown'; return null; }
    if (roomOn(sess, 'internal', base, st) < need) { sess.storeNote = 'not enough free space on the TV'; return null; }
    const dir = path.join(base, BUF_DIR);
    if (!ensureBufDir(dir)) { sess.storeNote = 'TV storage can\'t be written to'; return null; }
    cleanDir(dir);
    sess.storeNote = null;
    return { kind: 'internal', base, dir, bytes: 0 };
}

// Recording, but the room left (our own files counted as free) is less than the memory window:
// nothing would be kept on storage beyond what memory holds anyway. Only on a known free space.
// Never above the room needed to start (MIN_BUDGET_SEC), or it would stop and start again.
function roomGone(sess) {
    const st = sess.store && statfs(sess.store.base);
    return !!st && roomOn(sess, sess.store.kind, sess.store.base, st) < Math.min(RAM_SEC, MIN_BUDGET_SEC / 2) * sess.byteRate;
}

// The other session recording to the same storage, if any.
function sharer(sess) {
    const o = sess === S ? S2 : sess === S2 ? S : null;
    return o && !o.stopped && o.persist && o.store && sess.store && o.store.base === sess.store.base ? o : null;
}

// Room for this session's files. When both pictures record to the same storage, what one
// recording could have (free space less the reserve; on the TV also at most half the free space
// and at most "Most kept on the TV") is split evenly between them, so neither can crowd the other
// out and together they never take more than one would alone.
function budgetBytes(sess) {
    if (!sess.store) { return 0; }
    const st = statfs(sess.store.base);
    if (!st) { return sess.lastBudget || 0; }              // a passing hiccup mustn't throw the recording away
    // Our files there count as free, including any kept from an earlier store on the same device
    // (Save to switched while paused): they count against the room too (see trim).
    const room = roomOn(sess, sess.store.kind, sess.store.base, st);
    const cap = CAP_SEC * sess.byteRate;
    const b = Math.max(0, Math.min(room, cap));
    sess.lastBudget = b;
    return b;
}

// Files left by an earlier run (the service killed before it could delete them): cleared once per
// folder per run, in the background (thousands of files on a slow stick must not stall the
// streams). Only our own segment files are touched, never those of a session still running,
// and a folder that is a link is left alone.
const cleaned = new Set();
function cleanDir(d) {
    if (cleaned.has(d)) { return; }
    cleaned.add(d);
    fs.lstat(d, (err, st) => {
        if (err) { cleaned.delete(d); return; }                // not there yet (stick plugged in later): look again then
        if (st.isSymbolicLink() || !st.isDirectory()) { return; }
        fs.readdir(d, (err2, names) => {
            if (err2) { return; }
            for (const f of names) {
                const m = SEG_FILE.exec(f);
                if (!m || (S && m[1] === S.id) || (S2 && m[1] === S2.id)) { continue; }   // not ours, or still in use
                unlinkLater(path.join(d, f), null, 0);
            }
        });
    });
}

// Every USB folder, mounted or not: one left behind on the TV's own storage may hold old files.
function cleanLeftovers() {
    let usb = [];
    try { usb = fs.readdirSync(CFG.mediaRoot).filter(n => /^usb/i.test(n)).map(n => path.join(CFG.mediaRoot, n)); } catch (e) { /* none */ }
    const dirs = usb.map(u => path.join(u, BUF_DIR));
    const b = internalBase();
    if (b) { dirs.push(path.join(b, BUF_DIR)); }
    dirs.forEach(cleanDir);
}

// ---------------------------------------------------------------- tuner URL safety

function isPrivateIPv4(h) {
    const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
    if (!m) { return false; }
    const a = +m[1], b = +m[2], c = +m[3], d = +m[4];
    if (a > 255 || b > 255 || c > 255 || d > 255) { return false; }
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

function checkTunerUrl(u) {
    let url;
    try { url = new URL(u); } catch (e) { return 'bad tuner URL'; }
    if (url.protocol !== 'http:') { return 'tuner URL must be http'; }
    const loop = url.hostname === '127.0.0.1' && CFG.allowLoopbackTuner;
    if (!isPrivateIPv4(url.hostname) && !loop) { return 'tuner must be on the home network'; }
    if (url.port && url.port !== '5004' && !loop) { return 'not a tuner port'; }   // HDHomeRun streams on 80 or 5004
    if (!/^\/(auto|tuner\d+)\/v[\w.\-]+$/.test(url.pathname)) { return 'not a tuner stream URL'; }
    return null;
}

// ---------------------------------------------------------------- session

function startSession(q) {
    const err = checkTunerUrl(q.url);
    if (err) { return { ok: false, error: err }; }
    const side = q.slot === '2';
    const cur = side ? S2 : S;
    if (cur && cur.url === q.url && cur.status !== 'error' && cur.status !== 'ended') {
        cur.mode = !side && q.mode === 'always' ? 'always' : 'smart';
        setSaveTo(cur, q.store);     // the storage choice may have changed (refreshPersist follows it)
        cur.tvMax = tvMaxOf(q);
        cur.steadyOn = q.steady !== '0';
        cur.hold = false;            // the player restarts at live
        touch(cur);
        refreshPersist(cur);
        return { ok: true, id: cur.id, reused: true };
    }
    stopSession(side);
    const sess = {
        id: crypto.randomBytes(8).toString('hex'), url: q.url, ch: q.ch || '', mode: !side && q.mode === 'always' ? 'always' : 'smart', side,
        saveTo: q.store, tvMax: tvMaxOf(q), lastBudget: 0, steadyOn: q.steady !== '0', steady: null,
        seg: new Segmenter({ targetSec: 2 }), segs: [], tNext: 0, slowUntil: 0, slowBase: null,
        byteRate: 600 * 1024, hold: false, persist: false, store: null, storeNote: null,
        diskBytes: 0, writeQueue: [], relays: new Set(), relayStartT: null,
        status: 'connecting', error: null, retries: 0, conns: new Set(), info: null, bytesIn: 0, stopped: false,
        busyUntil: Date.now() - freedAt < 3000 ? Date.now() + BUSY_FREED_MS : 0,
        seen: Date.now(),                   // see touch() and the idle check
        at: { start: Date.now(), firstData: 0, firstPicture: 0 }   // channel-change timing (epoch ms, same clock as the app)
    };
    sess.subs = { dec: null, list: [], byId: new Map(), stream: null, bytes: 0 };
    sess.seg.on('info', i => {
        sess.info = i;
        const key = i.subtitle ? i.subtitle.pid + ':' + i.subtitle.compositionPage : null;
        if (key !== sess.subs.stream) {
            sess.subs.stream = key;
            sess.subs.dec = i.subtitle ? new DvbSubDecoder(i.subtitle) : null;
        }
    });
    sess.seg.on('subpes', p => onSubtitle(sess, p));
    sess.seg.on('segment', s => {
        const t0 = sess.tNext;
        onSegment(sess, s);
        if (sess.subs.pending && sess.subs.dec && alive(sess)) { const q = sess.subs.pending; sess.subs.pending = null; q.forEach(x => decodeSub(sess, x, s.startPts, t0)); }
    });
    sess.seg.on('aligned', () => onAligned(sess));
    if (side) { S2 = sess; } else { S = sess; }
    connect(sess);
    refreshPersist(sess);                  // Always mode records from the start (a second picture only once held)
    return { ok: true, id: sess.id };
}

// One tuner connection. Each ends exactly once (a reset fires both req and res errors), and only
// the newest is kept, so a reconnect can never leave a second stream (and tuner) open.
function endConn(sess, c) {
    if (c.done) { return false; }
    c.done = true;
    clearInterval(c.watch);
    sess.conns.delete(c);
    try { c.req.destroy(); } catch (e) { /* ignore */ }
    return true;
}

function connect(sess) {
    if (sess.stopped) { return; }
    for (const o of sess.conns) { endConn(sess, o); }
    const c = { done: false, last: Date.now(), req: null, watch: null };
    const fail = why => { if (endConn(sess, c)) { reconnect(sess, why); } };
    c.req = http.get(sess.url, res => {
        if (c.done) { res.resume(); return; }
        if (res.statusCode !== 200) {
            res.resume();
            const why = 'Tuner said HTTP ' + res.statusCode + (res.headers['x-hdhomerun-error'] ? ': ' + res.headers['x-hdhomerun-error'] : '');
            // Reconnecting after a silent drop, the tuner may still be holding the old stream for
            // a moment (all tuners busy): tried again like any other drop.
            if (sess.retries > 0 && res.statusCode >= 500) { fail(why); return; }
            // The same on a first try: a channel change has only just let go of the old stream
            // (or the other picture's), and the tuner may not have freed it yet.
            // When we let go of a tuner moments ago it is most likely that one, and boxes can take
            // seconds to free it: asked again for longer then (see busyUntil in startSession).
            if (res.statusCode >= 500 && ((sess.busyTries || 0) < BUSY_RETRIES || Date.now() < sess.busyUntil)) {
                sess.busyTries = (sess.busyTries || 0) + 1;
                endConn(sess, c);
                sess.error = why;
                setTimeout(() => { if (!sess.stopped && alive(sess)) { connect(sess); } }, BUSY_RETRY_MS);
                return;
            }
            endConn(sess, c);
            sess.status = 'error';
            sess.error = why;
            return;
        }
        res.on('data', d => {
            if (c.done) { return; }
            c.last = Date.now();
            if (!sess.at.firstData) { sess.at.firstData = c.last; }
            sess.bytesIn += d.length;
            sess.status = 'live';
            sess.retries = 0;
            try { sess.seg.write(d); } catch (e) { sess.error = 'segmenter: ' + e.message; }
        });
        res.on('end', () => fail('tuner closed the stream'));
        res.on('error', e => fail(e.message));
    });
    c.req.on('error', e => fail(e.code || e.message));
    // A silent drop (no reset, e.g. Wi-Fi gone) would otherwise hold the session forever.
    c.watch = setInterval(() => { if (Date.now() - c.last > NODATA_MS) { fail('no data from the tuner'); } }, Math.min(2000, NODATA_MS));
    sess.conns.add(c);
}

function reconnect(sess, why) {
    if (sess.stopped || !alive(sess)) { return; }
    if (sess.retries >= 3) { sess.status = 'error'; sess.error = why; return; }
    sess.retries++;
    sess.status = 'reconnecting';
    sess.error = why;
    // Restart cleanly on the next keyframe; the timestamp jump is flagged as a discontinuity.
    sess.seg.leftover = null;
    sess.seg.discard();
    setTimeout(() => connect(sess), 1000 * sess.retries);
}

// sync: the service is shutting down; deleting in the background might never finish.
function stopSession(side, sync) {
    const sess = side ? S2 : S;
    if (!sess) { return; }
    if (side) { S2 = null; } else { S = null; }
    sess.stopped = true;
    sess.persist = false;
    clearQueue(sess);                                    // queued writes would only be deleted again
    if (sess.conns.size) { freedAt = Date.now(); }
    for (const c of sess.conns) { endConn(sess, c); }
    for (const c of sess.relays) { try { c.res.end(); } catch (e) { /* ignore */ } }
    sess.relays.clear();
    deleteFiles(sess, () => true, sync);
    if (sync && sess.writingFile && !hung(sess.writingBase)) { try { fs.unlinkSync(sess.writingFile); } catch (e) { /* not made yet */ } }   // a write still under way
}

// Contact from the app keeps a session (and its tuner) going; see the idle check in start().
function touch(sess) { if (sess) { sess.seen = Date.now(); } }

// Leaving side by side for the second picture: its session (and tuner, and the seconds it holds)
// becomes the main one, so the main player can carry on from it without tuning again.
function promote(q) {
    if (!S2 || S2.status === 'error') { return { ok: false, error: 'no second picture' }; }
    stopSession(false);
    S = S2;
    S2 = null;
    S.side = false;
    touch(S);
    S.mode = q.mode === 'always' ? 'always' : 'smart';
    setSaveTo(S, q.store);
    S.tvMax = tvMaxOf(q);
    // Still held (paused or behind live): it keeps what it saved, and the main player carries on
    // from where it was.
    refreshPersist(S);
    return { ok: true, id: S.id, ch: S.ch, hold: S.hold, persist: S.persist };
}

function onSegment(sess, s) {
    if (!alive(sess)) { return; }
    const seg = { seq: s.seq, dur: s.duration, t: sess.tNext, size: s.data.length, data: s.data, file: null, fileStore: null, meta: s.meta || streamMeta(sess.seg) };
    sess.tNext += s.duration;
    // A segment cut short of its data (see Segmenter._restart) says nothing about the bitrate.
    if (!s.forced) { sess.byteRate = sess.byteRate * 0.9 + (s.data.length / Math.max(0.2, s.duration)) * 0.1; }
    sess.segs.push(seg);
    if (sess.persist) { queueWrite(sess, seg); }
    trim(sess);
}

// The stream's layout (PIDs and types) when a segment was cut: replaying older content after a PMT
// change uses the layout it was recorded with (sound fix, slow motion).
function streamMeta(g) {
    return { videoPid: g.videoPid, pmtPid: g.pmtPid, audioPids: g.audioPids, audioTypes: g.audioTypes, videoType: g.videoType };
}

let subSeq = 0;   // ids are unique across sessions so the app's image cache never shows a stale one

// DVB subtitles: decode each display set to a PNG placed on the session timeline (same as segments).
function onSubtitle(sess, p) {
    const sb = sess.subs;
    if (!sb.dec) { return; }
    // Subtitles often arrive just before the first picture: keep them until the timeline starts.
    if (p.segPts < 0 || !(sess.seg.segStartPts >= 0)) {
        sb.pending = (sb.pending || []).concat([p]).slice(-20);
        return;
    }
    if (sb.pending) { const q = sb.pending; sb.pending = null; q.forEach(x => decodeSub(sess, x, sess.seg.segStartPts, sess.tNext)); }
    decodeSub(sess, p, sess.seg.segStartPts, sess.tNext);
}

// Place a display set on the timeline relative to a known point (a segment's first PTS and its time).
function decodeSub(sess, p, basePts, baseT) {
    const sb = sess.subs;
    const stats = sb.dec && sb.dec.stats;
    try { decodeSets(sess, sb, p, basePts, baseT); } catch (err) { if (stats) { stats.errors++; stats.lastError = err.message; } }
    pruneSubs(sess);
}

// Subtitles are kept as far back as the video (and at most SUB_MAX_BYTES of images, oldest going
// first): also when what's kept shrinks (back to the memory window), not only as new ones arrive.
const SUB_MAX_BYTES = 8 * 1024 * 1024;
function pruneSubs(sess) {
    if (sess.subs) { pruneSubsOf(sess.subs, sess.segs.length ? sess.segs[0].t - 5 : 0); }
}
function pruneSubsOf(sb, oldest) {
    while (sb.list.length && (sb.list[0].end < oldest || sb.list.length > 4000 || (sb.bytes > SUB_MAX_BYTES && sb.list.length > 1))) {
        const e = sb.list.shift();
        sb.byId.delete(e.id);
        e.gone = true;
        if (e.png) { sb.bytes -= e.png.length; e.png = null; }
    }
}

// Broken subtitle data (no CRC; a weak signal is enough) must never take the stream down with it.
function decodeSets(sess, sb, p, basePts, baseT) {
    for (const set of sb.dec.decode(p.data, p.pts)) {
        const t = baseT + ptsDiff(set.pts, basePts) / 90000;
        const last = sb.list[sb.list.length - 1];
        const c = cropAlpha(composite(set));
        const e = { id: ++subSeq, t, end: t + (set.timeout || 10), dw: set.width, dh: set.height, img: false, png: null, wait: null };
        if (c) {
            e.img = true; e.x = c.x; e.y = c.y; e.w = c.w; e.h = c.h;
            e.key = crypto.createHash('sha1').update(c.rgba).digest('hex');   // to spot a re-sent picture
        }
        // Broadcasters re-send the same page every so often: the same picture in the same place
        // just keeps the one on screen (a new id would make the app reload and blink it).
        if (last && last.end >= t - 0.5 && sameSub(last, e)) { last.end = Math.max(last.end, e.end); subSeq--; continue; }
        if (last && last.end > t) { last.end = t; }                 // a new set replaces the previous one
        sb.list.push(e);
        sb.byId.set(e.id, e);
        if (c) { encodeSub(sb, e, c); }
        sseBroadcastSub(sess, e);
    }
}

// The PNG is made in the background; a request for it before then waits (see subPng).
// A few at a time (each holds its image and a worker thread); in a burst (damaged data, both
// pictures) the oldest still waiting are given up: newer ones replace them on screen anyway.
const PNG_AT_ONCE = 2, PNG_QUEUE_MAX = 6;
const pngQueue = [];
let pngRunning = 0;
function encodeSub(sb, e, c) {
    pngQueue.push({ sb, e, c });
    while (pngQueue.length > PNG_QUEUE_MAX) { subGiveUp(pngQueue.shift().e); }
    pngPump();
}
function pngPump() {
    while (pngRunning < PNG_AT_ONCE && pngQueue.length) {
        const j = pngQueue.shift();
        if (j.e.gone) { subGiveUp(j.e); continue; }
        pngRunning++;
        encodeOne(j.sb, j.e, j.c, () => { pngRunning--; pngPump(); });
    }
}
function subGiveUp(e) {
    e.img = false;
    const w = e.wait; e.wait = null;
    if (w) { w.forEach(f => { try { f(null); } catch (x) { onCrash(x); } }); }
}
// The decoder may have been replaced by the time the PNG is ready (subtitle stream changed), so
// its stats are taken now, and waiting requests are answered before anything else.
function encodeOne(sb, e, c, next) {
    const stats = sb.dec && sb.dec.stats;
    encodeRGBA(c.w, c.h, c.rgba, (err, png) => {
        next();
        if (err) { e.img = false; } else { e.png = png; }
        const w = e.wait; e.wait = null;
        if (w) { w.forEach(f => { try { f(e.png); } catch (x) { onCrash(x); } }); }
        if (err && stats) { stats.lastError = err.message; }
        if (e.png) {
            if (e.gone) { e.png = null; } else { sb.bytes = (sb.bytes || 0) + e.png.length; if (sb.bytes > SUB_MAX_BYTES) { pruneSubsOf(sb, -Infinity); } }
        }
    });
}

function subPng(e, cb) {
    if (e && e.img && !e.png) { (e.wait || (e.wait = [])).push(cb); return; }
    cb(e && e.png);
}

function sameSub(a, b) {
    if (!a.img || !b.img) { return !a.img && !b.img; }            // two clears
    return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h && a.dw === b.dw && a.key === b.key;
}

// Trim fully transparent margins (regions are often full-width; the text is not).
function cropAlpha(c) {
    if (!c) { return c; }
    let x0 = c.w, y0 = c.h, x1 = -1, y1 = -1;
    for (let y = 0; y < c.h; y++) {
        const row = y * c.w * 4;
        for (let x = 0; x < c.w; x++) {
            if (c.rgba[row + x * 4 + 3]) { if (x < x0) { x0 = x; } if (x > x1) { x1 = x; } if (y < y0) { y0 = y; } y1 = y; }
        }
    }
    if (x1 < 0) { return null; }                         // nothing visible: a clear
    if (x0 === 0 && y0 === 0 && x1 === c.w - 1 && y1 === c.h - 1) { return c; }
    const w = x1 - x0 + 1, h = y1 - y0 + 1, out = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) { out.set(c.rgba.subarray(((y + y0) * c.w + x0) * 4, ((y + y0) * c.w + x0 + w) * 4), y * w * 4); }
    return { x: c.x + x0, y: c.y + y0, w, h, rgba: out };
}

function subtitleAt(sess, t) {
    const list = sess.subs ? sess.subs.list : [];
    if (!list.length) { return { id: null }; }
    let lo = 0, hi = list.length - 1, hit = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (list[mid].t <= t) { hit = mid; lo = mid + 1; } else { hi = mid - 1; }
    }
    if (hit < 0) { return { id: null }; }
    const e = list[hit];
    return (t < e.end && e.img) ? { id: e.id, t: e.t, end: e.end, x: e.x, y: e.y, w: e.w, h: e.h, dw: e.dw, dh: e.dh } : { id: null };
}

// Player streams. A stream is the segments in order (the one still being built included), so
// a connection is just a position: (segment seq, byte offset). Segments start with PAT, PMT and a
// keyframe and are made of 188-byte packets, so the offset into the segment being built is
// offset / 188 packets. New data or a drained socket moves each connection on.
function onAligned(sess) {
    for (const c of sess.relays) { relayPump(sess, c); }
}

function segIndex(sess, seq) {
    if (!sess.segs.length) { return -1; }
    const i = seq - sess.segs[0].seq;
    return i >= 0 && i < sess.segs.length && sess.segs[i].seq === seq ? i : sess.segs.findIndex(x => x.seq === seq);
}

function relayWrite(c, buf, meta) {
    let out = buf;
    // A stream the rewriters can't follow (damaged tables, say) must never take the service down:
    // that connection carries on with the stream as it is.
    try { out = relayTransform(c, buf, meta || streamMeta(c.sess.seg)); }
    catch (e) { relayFail(c, e, 'all'); out = buf; }
    if (out.length) { c.res.write(out); }
    c.movedAt = Date.now();                              // see the idle check in start()
}

// A rewriter failed on some data (that data goes out as it came). The sound fix is made again
// from the next PES (one damaged header mustn't leave HD sound silent until the next channel
// change), unless it keeps failing; a retimer (quick start, slow motion) can't pick up its
// timeline again, so that connection carries on at normal speed.
function relayFail(c, e, part) {
    log('relay rewrite failed (' + part + '):', e && e.stack || e);
    c.sess.relayError = String(e && e.message || e);
    if (part === 'steady') { c.steady = null; c.noSteady = true; return; }
    if (part === 'all') { c.steady = null; c.noSteady = true; }
    if (part !== 'latm') { c.retime = null; c.ramp = false; c.noRetime = true; }
    if (part !== 'retime') {
        const now = Date.now();
        c.latmFails = (c.latmFails || []).filter(t => now - t < 60000);   // 3 within any 60 s: give up
        c.latmFails.push(now);
        c.latm = null; c.latmKey = null;
        if (part === 'all' || c.latmFails.length >= 3) { c.noLatm = true; }
    }
}

// g: the layout of the data being sent (see streamMeta), not necessarily today's.
function relayTransform(c, buf, g) {
    // Quick start: only where the sound can be filled with silence (MPEG audio, Freeview SD).
    // relayRamp tells the app whether it happened, so it times the picture right.
    if (c.ramp && !c.retime && !c.noRetime && g.videoPid >= 0) {
        if (RampRetimer.usable(g.audioTypes, g.videoType)) { c.retime = new RampRetimer(4, 1, { videoPid: g.videoPid, audioTypes: g.audioTypes }); }
        else { c.ramp = false; }
        c.sess.relayRamp = !!c.retime;
    }
    // Slow-motion replay: made on the first data, and pointed at new PIDs if the layout changes
    // (the same retimer, so its timeline carries on).
    if (c.slowK && !c.noRetime && g.videoPid >= 0) {
        if (!c.retime) { c.retime = new Retimer(c.slowK, { videoPid: g.videoPid, pmtPid: g.pmtPid }); }
        else if (c.retime.videoPid !== g.videoPid || c.retime.pmtPid !== g.pmtPid) { c.retime.videoPid = g.videoPid; c.retime.pmtPid = g.pmtPid; }
    }
    // Freeview HD sound (AAC in LATM) plays silently on newer Samsung TVs: rewrapped as ADTS.
    // Set up again if the PMT moves the sound (or the PMT itself) somewhere else.
    if (!c.noLatm && g.videoPid >= 0) {
        const key = g.pmtPid + ':' + LatmToAdts.pids(g.audioPids, g.audioTypes).join(',');
        if (c.latmKey !== key) {
            c.latmKey = key;
            c.latm = LatmToAdts.usable(g.audioPids, g.audioTypes) ? new LatmToAdts({ pmtPid: g.pmtPid, audioPids: g.audioPids, audioTypes: g.audioTypes }) : null;
            c.sess.audioFix = c.latm;
        }
    }
    if (c.latm && buf.length) {
        try { buf = c.latm.run(buf); } catch (e) { relayFail(c, e, 'latm'); }
    }
    // Freeview HD's switches between 1080i and 1080p, smoothed over (see steady.js). Counted even
    // when that's turned off, for Stream info.
    if (!c.noSteady && (g.videoType === 'h264' || g.videoType === 'mpeg2') && g.videoPid >= 0) {
        if (!c.steady || c.steady.pid !== g.videoPid) {
            c.steady = c.sess.steady = g.videoType === 'h264' ? new Steady({ videoPid: g.videoPid, fix: c.sess.steadyOn }) : new MpegWatch({ videoPid: g.videoPid });
        }
        try { buf = c.steady.run(buf); } catch (e) { relayFail(c, e, 'steady'); }
    }
    if (c.retime && buf.length) {                        // quick start, or instant replay in slow motion
        try { buf = c.retime.run(buf); } catch (e) { relayFail(c, e, 'retime'); }
    }
    return buf;
}

function relayPump(sess, c) {
    if (c.busy || c.res.destroyed || c.res.writableEnded || !alive(sess)) { return; }
    const g = sess.seg;
    for (let guard = 0; guard < 200 && c.res.writableLength < RELAY_HIGH; guard++) {
        if (c.seq === null) {                                // live start: from the segment being built
            if (!g.parts || g.partBytes <= 376) { return; }
            c.seq = g.seq; c.off = 0; c.partIdx = 0; sess.relayStartT = sess.tNext; sess.relayRamp = null;
            if (!sess.at.firstPicture) { sess.at.firstPicture = Date.now(); }   // first keyframe on its way to the player
        }
        const first = sess.segs.length ? sess.segs[0].seq : g.seq;
        if (c.seq < first) { c.seq = first; c.off = 0; c.partIdx = 0; }     // fell out of what's kept: skip ahead
        const i = segIndex(sess, c.seq);
        if (i < 0) {
            if (c.seq === g.seq && g.parts) {                // the segment still being built
                if (c.parts !== g.parts) { c.parts = g.parts; c.off = 0; c.partIdx = 0; }   // restarted after a glitch
                const n = g.parts.length, k = c.partIdx || 0;
                if (k >= n) { return; }                      // caught up with live: wait for more
                const chunk = n - k === 1 ? g.parts[k] : Buffer.concat(g.parts.slice(k, n));
                relayWrite(c, chunk, g.segMeta || streamMeta(g));
                c.partIdx = n;
                c.off = g.partBytes;
                continue;
            }
            if (c.seq < g.seq) { c.seq++; c.off = 0; c.partIdx = 0; continue; }   // a gap (stream glitch)
            return;                                          // waiting for the next segment to begin
        }
        const seg = sess.segs[i];
        if (c.off >= seg.size) { c.seq++; c.off = 0; c.partIdx = 0; continue; }
        if (seg.data) {
            relayWrite(c, c.off ? seg.data.subarray(c.off) : seg.data, seg.meta);
            c.seq++; c.off = 0; c.partIdx = 0;
            continue;
        }
        if (seg.file) {
            // On a device that has stopped answering: skipped, like a gap (the player carries on).
            const base = seg.fileStore && seg.fileStore.base;
            if (hung(base)) { c.seq++; c.off = 0; c.partIdx = 0; continue; }
            c.busy = true;
            const done = opStart(base);
            let over = false;
            const finish = (err, buf) => {
                if (over) { return; }
                over = true;
                clearTimeout(timer);
                c.busy = false;
                if (!alive(sess) || c.res.destroyed) { return; }
                if (!err && buf && buf.length) { relayWrite(c, c.off ? buf.subarray(c.off) : buf, seg.meta); }
                c.seq++; c.off = 0; c.partIdx = 0;
                relayPump(sess, c);
            };
            // No answer: given up on (its thread stays waiting; the device now counts as hung).
            const timer = setTimeout(() => finish(new Error('read timed out')), HUNG_MS + 500);
            fs.readFile(seg.file, (err, buf) => { done(); finish(err, buf); });
            return;
        }
        c.seq++; c.off = 0; c.partIdx = 0;
    }
}

// Where a player opened at time t would start: the segment holding t (each starts on a keyframe).
function seekPoint(sess, t, live) {
    const g = sess.seg;
    if (live || !sess.segs.length || t >= sess.tNext) {
        if (g.parts && g.partBytes > 376) { return { seq: g.seq, startT: sess.tNext }; }
        const last = sess.segs[sess.segs.length - 1];
        return last ? { seq: last.seq, startT: last.t } : { seq: null, startT: null };
    }
    let pick = sess.segs[0];
    for (const x of sess.segs) { if (x.t <= t + 0.05) { pick = x; } else { break; } }
    return { seq: pick.seq, startT: pick.t };
}

// Files on a store no longer written to are kept only while the player is behind live (held).
function keepFiles(sess) { return sess.hold; }

function refreshPersist(sess) {
    const want = (sess.mode === 'always' || sess.hold) && saveTo(sess) !== 'none';
    // A store that no longer matches the user's choice is no longer written to: the choice
    // applies at once, not at the next channel. What it already holds stays readable while
    // paused (the player may be reading it) until trimmed. A store whose folder has gone (stick
    // pulled) is dropped with its files; a passing free-space hiccup isn't a reason to drop
    // anything (a pulled stick also shows up as a write error).
    if (sess.store && sess.store.gone) {
        const gone = sess.store;
        retireStore(sess);
        deleteFiles(sess, seg => seg.fileStore === gone);
    } else if (sess.store && !storeMatches(sess)) {
        retireStore(sess);
    }
    if (!want) { sess.storeNote = saveTo(sess) === 'none' && (sess.mode === 'always' || sess.hold) ? 'saving is off' : sess.storeNote; }
    if (want && !sess.store) { sess.store = pickStore(sess); sess.lastBudget = 0; }
    let ok = want && !!sess.store;
    // The TV's own storage is only for pause/rewind, never Always.
    if (ok && sess.store.kind === 'internal' && !sess.hold) { ok = false; }
    if (ok && backedOff(sess, sess.store.base)) { ok = false; }   // storage couldn't keep up: wait before trying again
    if (ok && !HAS_STATFS) { ok = false; sess.storeNote = NO_STATFS_NOTE; }
    // Room for 5 minutes is needed to start. A recording already going (the player may be in it)
    // isn't thrown away when room shrinks (the other picture starts saving there, the stick fills):
    // it is trimmed to what fits instead.
    if (ok && !sess.persist && budgetBytes(sess) < MIN_BUDGET_SEC * sess.byteRate) { ok = false; sess.storeNote = 'not enough free space to record'; }
    if (ok && sess.persist) { trim(sess); }
    if (ok && !sess.persist) {
        sess.persist = true;
        sess.storeNote = null;
        for (const seg of sess.segs) { if (!seg.file && seg.data) { queueWrite(sess, seg); } }   // the memory window too
        const o = sharer(sess);
        if (o) { trim(o); }                                   // its share of the room has just halved
    } else if (!ok && sess.persist) {
        stopPersist(sess);
    }
    // Not recording: let go of the store, so the next recording checks the choice, the stick and
    // the TV-storage rules (wear, daily cap) again.
    if (!sess.persist && sess.store) { sess.store = null; sess.lastBudget = 0; }
    if (!keepFiles(sess)) { deleteFiles(sess, seg => seg.fileStore !== sess.store); }   // at live: old stores' files aren't needed
    checkStoreDir(sess);
}

// Is the store's folder still there (stick pulled)? Looked at in the background (a hung stick
// mustn't block); if it has gone, the next look at the recording drops it (see refreshPersist).
function checkStoreDir(sess) {
    const st = sess.store;
    if (!st || st.gone) { return; }
    storeDirGone(st, () => { if (sess.store === st && alive(sess)) { refreshPersist(sess); } });
}

// Looks (in the background) whether a store's folder is still there; gone() if it isn't. One look
// at a time per device (each store made after a back-off is a new object, but the same device),
// none on a hung one.
const dirChecks = new Set();   // devices being looked at
function storeDirGone(st, gone) {
    if (st.gone) { gone(); return; }
    if (dirChecks.has(st.base) || hung(st.base)) { return; }
    dirChecks.add(st.base);
    const done = opStart(st.base);
    fs.stat(st.dir, err => {
        done();
        dirChecks.delete(st.base);
        if (err && err.code === 'ENOENT') { st.gone = true; gone(); }
    });
}

// Stop writing to the current store, keeping what it holds (see refreshPersist).
function retireStore(sess) {
    sess.persist = false;
    clearQueue(sess);
    sess.store = null;
    sess.lastBudget = 0;
}

// Stop writing for a reason of the storage's own (full, too slow, today's limit, wear): while
// paused or behind live what it holds stays readable (the player may be in it) until trimmed; at
// live it isn't needed.
function stopWriting(sess) {
    if (keepFiles(sess)) { retireStore(sess); trim(sess); } else { stopPersist(sess); sess.store = null; sess.lastBudget = 0; }
}

// Stop recording to storage: the files go, the last RAM_SEC seconds stay (they are still in memory).
function stopPersist(sess) {
    sess.persist = false;
    clearQueue(sess);
    deleteFiles(sess, () => true);
}

// Segments taken off the queue must be writable again later, or a later recording skips them.
function clearQueue(sess) {
    for (const seg of sess.writeQueue) { seg.queued = false; }
    sess.writeQueue = [];
}

// How far writing may fall behind: segments waiting to be written stay in memory, so beyond the
// memory window this is what a slow stick can cost in RAM (about 24 MB, or 12 s, a session).
const QUEUE_LAG_SEC = 12;
const QUEUE_MAX_BYTES = 24 * 1024 * 1024;

function queueWrite(sess, seg) {
    if (seg.queued || seg.dropped || seg.file || !sess.persist) { return; }
    seg.queued = true;
    sess.writeQueue.push(seg);
    // Only what has left the memory window counts (starting to record queues all of that at once).
    let oldest = Infinity;
    for (const x of sess.writeQueue) { if (x.t < oldest) { oldest = x.t; } }
    const ramFrom = sess.tNext - RAM_SEC;
    let behind = 0;
    for (const x of sess.writeQueue) { if (x.t + x.dur < ramFrom) { behind += x.size; } }
    if (sess.writeQueue.length > 60 || ramFrom - oldest > QUEUE_LAG_SEC || behind > QUEUE_MAX_BYTES) {
        // Storage can't keep up. Stop writing (the memory window stays), and give that store 5
        // minutes before trying it again. While paused or behind live, what it already holds stays
        // readable (the player may be in it) until trimmed; at live it isn't needed.
        // The device to blame is the one the write under way is stuck on: it may be an earlier
        // store's (Save to switched while it hung), which holds up every write after it.
        sess.storeNote = 'storage too slow; recording paused';
        const slow = sess.store && sess.store.base;
        if (slow) { sess.slowBase = slow; sess.slowUntil = Date.now() + 5 * 60 * 1000; }
        stopWriting(sess);
        return;
    }
    pump(sess);
}

// One write at a time per store, to the store chosen when it started: if the store changes (or
// recording stops) meanwhile, the file is discarded and nothing about the new store is touched.
// A hung write times out after HUNG_MS so switching storage is never deadlocked by a stuck stick.
function pump(sess) {
    const store = sess.store;
    if (!store || store.writing || !sess.writeQueue.length) { return; }
    if (sess.stopped || !sess.persist) { clearQueue(sess); return; }
    const seg = sess.writeQueue.shift();
    if (!seg.data || seg.dropped || seg.file) { seg.queued = false; return pump(sess); }
    store.writing = true;
    // Its own name for every write (see SEG_FILE): a segment written again (paused again soon
    // after going live, Save to switched back) must not be removed by the earlier copy's delete,
    // still waiting in the queue.
    sess.writes = (sess.writes || 0) + 1;
    const file = path.join(store.dir, sess.id + '-' + seg.seq + '-' + sess.writes + '.ts');
    sess.writingFile = file;
    sess.writingBase = store.base;
    const done = opStart(store.base);
    let over = false;
    const finish = (err, timedOut) => {
        if (over) {
            // The OS write eventually returned after we timed out: note flash wear and clean up.
            if (!err && store.kind === 'internal') { dailyAdd(seg.size); }
            unlinkLater(file, store.base, err ? 0 : seg.size);
            return;
        }
        over = true;
        clearTimeout(timer);
        store.writing = false;
        if (sess.writingFile === file) { sess.writingFile = null; sess.writingBase = null; }
        seg.queued = false;
        if (!err && store.kind === 'internal') { dailyAdd(seg.size); }   // the flash was written, kept or not
        const current = !sess.stopped && sess.persist && sess.store === store;
        if (!timedOut && (err || !current || seg.dropped)) { unlinkLater(file, store.base, err ? 0 : seg.size); }
        if (err && current) { storeFailed(sess, store, err); return; }
        if (!err && current && !seg.dropped) {
            seg.file = file;
            seg.fileStore = store;
            store.bytes += seg.size;
            sess.diskBytes += seg.size;
            // The daily limit holds while recording too (a long pause keeps writing as it trims).
            if (store.kind === 'internal' && dailyRead() >= INTERNAL_DAILY_CAP) { sess.storeNote = 'daily limit for TV storage reached'; stopWriting(sess); return; }
            trim(sess);
        } else if (!seg.dropped && !seg.file && seg.data && !sess.stopped) {
            queueWrite(sess, seg);                       // meant for an old store: the new one needs it too
        }
        pump(sess);
    };
    const timer = setTimeout(() => finish(new Error('write timed out'), true), HUNG_MS + 500);
    if (timer.unref) { timer.unref(); }
    fs.writeFile(file, seg.data, err => { done(); finish(err, false); });
}

// A write failed (stick full or pulled out, a one-off I/O error): stop recording, keep the memory
// window (and anything on another store), and leave that store alone for 5 minutes. While paused
// what it already holds stays readable (one bad write says nothing about the files before it);
// only if its folder has really gone are they dropped. At live they aren't needed.
function storeFailed(sess, store, err) {
    sess.storeNote = 'write failed: ' + (err.code || err.message);
    sess.slowBase = store.base;
    sess.slowUntil = Date.now() + 5 * 60 * 1000;
    forgetStorage(store.base);
    retireStore(sess);
    if (!keepFiles(sess)) { deleteFiles(sess, seg => seg.fileStore === store); return; }   // best effort: free the space
    trim(sess);
    storeDirGone(store, () => { if (alive(sess)) { deleteFiles(sess, seg => seg.fileStore === store); } });
}

function trim(sess) {
    const ramFrom = sess.tNext - RAM_SEC;
    for (const seg of sess.segs) {
        if (seg.t + seg.dur >= ramFrom) { break; }
        // On storage, or never going to be (not recording, older files kept from another store
        // ahead of it): drop the memory copy.
        if (seg.file || !sess.persist) { seg.data = null; }
    }
    // Drop from the front: anything that is neither in memory nor on storage, or over budget.
    const budget = sess.persist ? budgetBytes(sess) : 0;
    const capFrom = sess.tNext - CAP_SEC;
    const base = sess.store ? sess.store.base : null;
    let onBase = base ? baseBytes(sess, base) : 0;
    const here = f => !!f.file && !!f.fileStore && f.fileStore.base === base;
    while (sess.segs.length > 2) {
        const f = sess.segs[0];
        const old = f.t + f.dur < ramFrom;
        const gone = old && !f.file && !(sess.persist && f.data);
        // Over budget: drop the oldest on this storage, even one still waiting to be written (so
        // it can't hold back trimming of everything after it). Files on another device (kept from
        // before Save to changed) free nothing here, so they aren't dropped for it.
        const over = base && onBase > budget && (here(f) || (old && !f.file));
        // From a store no longer written to: kept while paused, within the 2-hour ceiling.
        const stale = f.file && f.fileStore !== sess.store && (!keepFiles(sess) || f.t + f.dur < capFrom);
        if (!gone && !over && !stale) { break; }
        sess.segs.shift();
        if (here(f)) { onBase -= f.size; }
        dropSeg(sess, f);
    }
    // Still over budget, with older files from another device in front: this storage's own
    // oldest go instead, leaving a gap in what's kept rather than losing the older part.
    for (let i = 1; base && onBase > budget && i < sess.segs.length - 2;) {
        const f = sess.segs[i];
        if (!here(f)) { i++; continue; }
        sess.segs.splice(i, 1);
        onBase -= f.size;
        dropSeg(sess, f);
    }
    pruneSubs(sess);
}

function dropSeg(sess, f) {
    f.dropped = true;                                    // a write still in flight is discarded
    if (f.file) { dropFile(sess, f); } else { f.data = null; }
}

function dropFile(sess, seg, sync) {
    if (sync && !hung(seg.fileStore && seg.fileStore.base)) { try { fs.unlinkSync(seg.file); } catch (e) { /* already gone */ } }
    else { unlinkLater(seg.file, seg.fileStore && seg.fileStore.base, seg.size); }
    sess.diskBytes = Math.max(0, sess.diskBytes - seg.size);
    if (seg.fileStore) { seg.fileStore.bytes = Math.max(0, seg.fileStore.bytes - seg.size); }
    seg.file = null;
    seg.fileStore = null;
}

function deleteFiles(sess, which, sync) {
    for (const seg of sess.segs) { if (seg.file && which(seg)) { dropFile(sess, seg, sync); } }
    if (!sess.stopped) { trim(sess); }
}

// Paused or behind live (side: the second picture): keep everything from here, saved where Save to says.
function hold(on, store, tvmax, side) {
    const sess = side ? S2 : S;
    if (!sess) { return { ok: false, error: 'no session' }; }
    sess.hold = on;
    if (store !== undefined) { setSaveTo(sess, store); }   // the setting may have changed since the start
    if (tvmax !== undefined) { sess.tvMax = tvMaxOf({ tvmax }); }
    refreshPersist(sess);
    const other = sharer(sess);
    if (other) { trim(other); }                             // its share of the room may have halved
    return { ok: true, persist: sess.persist, windowStartT: sess.segs.length ? sess.segs[0].t : 0, liveT: sess.tNext, relayStartT: sess.relayStartT, store: sess.store && sess.store.kind, note: sess.storeNote };
}

// The newest moment received (the segment still being built included): what "live" is right now.
function edgeT(sess) {
    const g = sess.seg;
    if (!(g.segStartPts >= 0) || !(g.lastVideoPts >= 0)) { return sess.tNext; }
    const d = ptsDiff(g.lastVideoPts, g.segStartPts) / 90000;
    return sess.tNext + (d > 0 && d < 30 ? d : 0);
}

function status() {
    const out = { version: VERSION, node: process.version, wear: wearInfo(), internalDailyMB: Math.round(dailyRead() / 1048576), usb: usbDirs(),
        storage: HAS_STATFS ? null : NO_STATFS_NOTE, tv: tvStorageInfo(), usbInfo: usbInfo(), lastCrash, listenError };
    if (S) {
        const st = S.store ? statfs(S.store.base) : null;
        out.session = {
            id: S.id, ch: S.ch, mode: S.mode, status: S.status, error: S.error, hold: S.hold, persist: S.persist,
            store: S.store ? { kind: S.store.kind, freeMB: st ? Math.round(st.free / 1048576) : null } : null, note: S.storeNote,
            windowStartT: S.segs.length ? S.segs[0].t : 0, liveT: S.tNext, edgeT: edgeT(S), windowSec: S.segs.length ? S.tNext - S.segs[0].t : 0,
            budgetSec: S.persist ? Math.round(budgetBytes(S) / S.byteRate) : RAM_SEC, kbps: Math.round(S.byteRate * 8 / 1000),
            relayStartT: S.relayStartT, relayRamp: S.relayRamp, audioFix: S.audioFix ? S.audioFix.stats() : null, picture: S.steady ? S.steady.stats() : null, relayError: S.relayError || null, relays: S.relays.size, diskMB: Math.round(S.diskBytes / 1048576), info: S.info,
            writeQueue: S.writeQueue.length, at: S.at,
            subtitles: S.subs ? { stream: S.info && S.info.subtitle, decoded: S.subs.dec ? S.subs.dec.stats : null, kept: S.subs.list.length } : null
        };
    }
    if (S2) {
        out.side = {
            id: S2.id, ch: S2.ch, status: S2.status, error: S2.error, liveT: S2.tNext, edgeT: edgeT(S2), relayStartT: S2.relayStartT,
            windowStartT: S2.segs.length ? S2.segs[0].t : 0, hold: S2.hold, persist: S2.persist,
            store: S2.store ? { kind: S2.store.kind } : null, note: S2.storeNote, diskMB: Math.round(S2.diskBytes / 1048576),
            budgetSec: S2.persist ? Math.round(budgetBytes(S2) / S2.byteRate) : RAM_SEC,
            relays: S2.relays.size, kbps: Math.round(S2.byteRate * 8 / 1000), at: S2.at,
            subtitles: S2.subs ? { stream: S2.info && S2.info.subtitle, kept: S2.subs.list.length } : null
        };
    }
    return out;
}

// ---------------------------------------------------------------- HTTP

function query(url) {
    const q = {};
    const i = url.indexOf('?');
    if (i >= 0) { for (const [k, v] of new URLSearchParams(url.slice(i + 1))) { q[k] = v; } }
    return q;
}

// ---------------------------------------------------------------- phone setup (keys)

let pair = null;   // { code, token, server, timer, result, fails, url }

function lanIPv4() {
    if (ENV.SETTEE_PAIR_IP) { return ENV.SETTEE_PAIR_IP; }
    const ifs = os.networkInterfaces();
    let linkLocal = null;
    for (const name of Object.keys(ifs)) {
        for (const a of ifs[name] || []) {
            if ((a.family === 'IPv4' || a.family === 4) && !a.internal && isPrivateIPv4(a.address)) {
                if (!a.address.startsWith('169.254.')) { return a.address; }
                if (!linkLocal) { linkLocal = a.address; }
            }
        }
    }
    return linkLocal;
}

function closePairServer(srv) {
    if (!srv) { return; }
    try { srv.close(); } catch (e) { /* ignore */ }
    try { if (typeof srv.closeAllConnections === 'function') { srv.closeAllConnections(); } } catch (e) { /* ignore */ }
}

function pairStop() {
    if (!pair) { return; }
    clearTimeout(pair.timer);
    closePairServer(pair.server);
    pair = null;
}

function pairStart(cb) {
    pairStop();
    const ip = lanIPv4();
    if (!ip) { return cb({ ok: false, error: 'the TV has no home-network address' }); }
    const code = crypto.randomBytes(9).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 10).padEnd(10, 'k');
    const token = crypto.randomBytes(16).toString('hex');
    const p = { code, token, result: null, fails: 0, url: 'http://' + ip + ':' + PAIR_PORT + '/k/' + code };
    p.server = http.createServer((rq, rs) => pairHandle(p, rq, rs));
    let settled = false;
    p.server.on('error', err => {
        p.error = err.code || err.message;
        if (!settled) {
            settled = true;
            if (pair === p) { pairStop(); }
            cb({ ok: false, error: 'could not open the setup page (' + p.error + ')' });
        }
    });
    p.server.once('listening', () => {
        if (settled) { return; }
        settled = true;
        cb({ ok: true, url: p.url, token, expiresIn: PAIR_MS / 1000 });
    });
    p.server.once('close', () => {
        if (!settled) { settled = true; cb({ ok: false, error: 'phone setup cancelled' }); }
    });
    p.timer = setTimeout(() => { if (pair === p) { pairStop(); } }, PAIR_MS);
    pair = p;
    p.server.listen(PAIR_PORT, ip);
}

const PAIR_CSS = 'body{font:17px/1.45 -apple-system,system-ui,sans-serif;margin:0;padding:24px;background:#0b0d12;color:#e8eaf0}' +
    'h1{font-size:22px;margin:0 0 12px}p{color:#aab2c2}label{display:block;margin:20px 0 6px;font-weight:600}' +
    'input{width:100%;box-sizing:border-box;padding:12px;font:15px ui-monospace,monospace;border-radius:10px;border:1px solid #3a4152;background:#161a22;color:#fff}' +
    'button{margin-top:24px;width:100%;padding:14px;font-size:17px;font-weight:700;border:0;border-radius:12px;background:#f5b83d;color:#111}' +
    '.err{color:#ff8a80}.ok{font-size:20px;color:#7ee2a8}';

function pairPage(res, status, body) {
    res.writeHead(status, {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Connection': 'close', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'"
    });
    res.end('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<title>Settee setup</title><style>' + PAIR_CSS + '</style></head><body>' + body + '</body></html>');
}

function pairForm(err) {
    return '<h1>Settee: TMDB key</h1><p>Paste your TMDB key (for age ratings) and tap Save. It goes straight to your TV and this page closes.</p>' +
        (err ? '<p class="err">' + err + '</p>' : '') +
        '<form method="post"><label for="t">TMDB key (age ratings)</label>' +
        '<input id="t" name="tmdb" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="API key or read access token">' +
        '<button type="submit">Save to TV</button></form>';
}

function pairHandle(p, req, res) {
    const ra = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    if (!isPrivateIPv4(ra) && !(CFG.allowLoopbackTuner && ra === '127.0.0.1')) { res.statusCode = 403; return res.end(); }
    const m = /^\/k\/([A-Za-z0-9]+)\/?$/.exec(req.url.split('?')[0]);
    if (!m || m[1] !== p.code || pair !== p) {
        // Someone guessing codes: close. Other misses (a phone's /favicon.ico) don't count.
        if (m && ++p.fails >= 20 && pair === p) { pairStop(); }
        res.statusCode = 404; return res.end();
    }
    if (p.result) { return pairPage(res, 200, '<p class="ok">Saved. You can close this page.</p>'); }
    if (req.method === 'GET') { return pairPage(res, 200, pairForm()); }
    if (req.method !== 'POST') { res.statusCode = 405; return res.end(); }
    let body = '';
    req.on('data', d => { body += d; if (body.length > 8192) { req.destroy(); } });
    req.on('end', () => {
        if (p.result || pair !== p) { return pairPage(res, 409, '<p class="ok">Already saved, or this page has closed. You can close it.</p>'); }   // a second form sent at the same time
        const f = new URLSearchParams(body);
        const t = String(f.get('tmdb') || '').replace(/\s+/g, '');
        if (!t) { return pairPage(res, 400, pairForm('Paste your TMDB key.')); }
        if (!/^[A-Za-z0-9._-]{16,600}$/.test(t)) { return pairPage(res, 400, pairForm('That doesn\'t look like a TMDB key.')); }
        p.result = { tmdb: t };
        pairPage(res, 200, '<p class="ok">Saved to your TV.</p><p>The TV is checking the key now. You can close this page.</p>');
        setTimeout(() => { closePairServer(p.server); }, 1000);   // stop listening; result waits for the app
    });
}

// The app's secret for this launch. The app makes a random one each time it starts and hands it
// over in the launch request (app control data 'token'); every control call must carry it in the
// X-Settee header. Until it has arrived, nothing but media for an existing session is answered.
let appToken = ENV.SETTEE_TOKEN || '';

function readToken() {
    try {
        const tz = typeof tizen !== 'undefined' ? tizen : global.tizen;   // eslint-disable-line no-undef
        const req = tz && tz.application && tz.application.getCurrentApplication().getRequestedAppControl();
        const data = (req && req.appControl && req.appControl.data) || [];
        for (const d of data) {
            const v = d && d.key === 'token' && d.value && String(d.value[0] || '');
            if (v && /^[A-Za-z0-9_-]{16,128}$/.test(v)) { appToken = v; }
        }
    } catch (e) { log('no launch token:', e.message); }
}

function tokenOk(h) {
    if (!appToken || typeof h !== 'string') { return false; }
    const a = Buffer.from(h, 'utf8'), b = Buffer.from(appToken, 'utf8');   // compared as bytes: any header can't throw
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Who may use this port. Any web page open in the TV's browser, and any other app on the TV, can
// reach 127.0.0.1 too, so: the Host must be us (no DNS rebinding), no http(s) page may call it (its
// Origin or Referer gives it away), control calls need this launch's secret, and media needs the
// current session's random id.
const MEDIA = /^\/(s\/relay\.ts|subs\/\d+\.png)$/;

function allowed(req, res, p, q) {
    const host = req.headers.host || '';
    if (host !== '127.0.0.1:' + PORT && host !== 'localhost:' + PORT) { return 403; }
    if (/^https?:/i.test(req.headers.origin || '') || /^https?:/i.test(req.headers.referer || '')) { return 403; }
    if (req.method === 'OPTIONS') {
        res.writeHead(204, {
            'Access-Control-Allow-Origin': req.headers.origin === 'null' ? 'null' : '*',
            'Access-Control-Allow-Headers': 'X-Settee, Content-Type, Range',
            'Access-Control-Allow-Methods': 'GET, POST',
            'Access-Control-Max-Age': '600'
        });
        res.end();
        return 0;
    }
    if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'HEAD') { return 405; }   // HEAD: players probe media
    if (MEDIA.test(p)) { return (S && q.s === S.id) || (S2 && q.s === S2.id) ? 200 : 404; }
    if (p === '/events') { return tokenOk(req.headers['x-settee'] || q.tok) ? 200 : 403; }
    return tokenOk(req.headers['x-settee']) ? 200 : 403;
}

// Server-Sent Events push stream: eliminates high-frequency /status and live /subs/at polling.
const sseClients = new Set();
let sseTimer = null;

function sseSend(event, payload) {
    if (!sseClients.size) { return; }
    const msg = 'event: ' + event + '\ndata: ' + JSON.stringify(payload) + '\n\n';
    for (const c of sseClients) {
        try { c.res.write(msg); } catch (e) { sseClients.delete(c); }
    }
    if (!sseClients.size && sseTimer) { clearInterval(sseTimer); sseTimer = null; }
}

function sseBroadcastSub(sess, e) {
    if (!sseClients.size || !sess) { return; }
    sseSend('sub', {
        s: sess.id,
        id: e.img ? e.id : 0,
        t: e.t, end: e.end,
        x: e.x || 0, y: e.y || 0, w: e.w || 0, h: e.h || 0,
        dw: e.dw || 720, dh: e.dh || 576,
        available: true
    });
}

function openEvents(req, res) {
    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        'Connection': 'keep-alive',
        'Access-Control-Allow-Origin': '*'
    });
    const client = { res };
    sseClients.add(client);
    try { res.write('event: status\ndata: ' + JSON.stringify(status()) + '\n\n'); } catch (e) { sseClients.delete(client); return; }
    if (!sseTimer) {
        sseTimer = setInterval(() => {
            if (!sseClients.size) { clearInterval(sseTimer); sseTimer = null; return; }
            touch(S);
            if (S2) { touch(S2); }
            sseSend('status', status());
        }, 2000);
    }
    req.on('close', () => {
        sseClients.delete(client);
        if (!sseClients.size && sseTimer) { clearInterval(sseTimer); sseTimer = null; }
    });
}

function handle(req, res) {
    const p = req.url.split('?')[0];
    let q;
    try { q = query(req.url); } catch (e) { q = {}; }
    const ok = allowed(req, res, p, q);
    if (ok === 0) { return; }
    if (ok !== 200) { res.statusCode = ok; return res.end(); }
    // Only the app's own calls keep sessions alive. The second picture's only by calls that name
    // it (s=<its id>, or slot=2; the app's poll for it sends s) or a player streaming from it: one
    // the app has lost track of (start answer dropped, stop lost) frees its tuner after IDLE_MS.
    if (p !== '/ping') {
        touch(S);
        if (S2 && (q.s === S2.id || q.slot === '2')) { touch(S2); }
    }
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');
    const json = o => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };

    if (p === '/ping') { res.setHeader('Content-Type', 'text/plain'); return res.end('ok ' + VERSION + ' ' + process.version); }
    if (p === '/events') { return openEvents(req, res); }
    if (p === '/status') { return json(status()); }
    if (p === '/session/start') { const r = startSession(q); sseSend('status', status()); return json(r); }
    if (p === '/session/stop') {
        // s (optional): the session meant. A stop that arrives after a newer start for that
        // picture names an older session, and is ignored.
        const side = q.slot === '2', cur = side ? S2 : S;
        if (q.all === '1') { stopSession(false); stopSession(true); }
        else if (!q.s || (cur && cur.id === q.s)) { stopSession(side); }
        sseSend('status', status());
        return json({ ok: true });
    }
    if (p === '/session/hold') { return json(hold(q.on === '1', q.store, q.tvmax, q.slot === '2')); }
    if (p === '/session/promote') { return json(promote(q)); }
    if (p === '/pair/start') { return pairStart(json); }
    if (p === '/pair/result') {
        if (!pair || q.token !== pair.token) { return json({ ok: false, expired: true }); }
        if (pair.error) { const e = pair.error; pairStop(); return json({ ok: false, error: 'could not open the setup page (' + e + ')' }); }
        if (!pair.result) { return json({ ok: true, waiting: true }); }
        const r = pair.result;
        pairStop();                                   // hand over once, then forget
        return json({ ok: true, keys: r });
    }
    if (p === '/pair/stop') { if (pair && q.token === pair.token) { pairStop(); } return json({ ok: true }); }
    if (p === '/quit') {
        res.end('bye');
        for (const c of sseClients) { try { c.res.end(); } catch (e) { /* */ } }
        sseClients.clear();
        if (sseTimer) { clearInterval(sseTimer); sseTimer = null; }
        shutdownFiles();
        setTimeout(() => { try { server.close(); } catch (e) { /* */ } try { process.exit(0); } catch (e) { /* */ } }, 100);
        return;
    }

    const sess = S2 && q.s === S2.id ? S2 : S;   // the second picture's requests name its session
    if (!sess) { res.statusCode = 404; return res.end('no session'); }
    if (p === '/subs/at') { return json(Object.assign(subtitleAt(sess, +q.t), { available: !!(sess.subs && sess.subs.dec) })); }
    const sm = /^\/subs\/(\d+)\.png$/.exec(p);
    if (sm) {
        const e = sess.subs && sess.subs.byId.get(+sm[1]);
        return subPng(e, img => {
            if (!img) { res.statusCode = 404; return res.end(); }
            res.setHeader('Content-Type', 'image/png');
            res.setHeader('Cache-Control', 'max-age=3600');
            res.end(img);
        });
    }
    if (p === '/s/seek') { return json(Object.assign({ ok: true }, seekPoint(sess, +q.t, q.live === '1'))); }
    if (p === '/s/relay.ts') {
        res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Access-Control-Allow-Origin': '*' });
        if (req.method === 'HEAD') { return res.end(); }   // a probe: headers only, nothing to stream or keep
        const c = { res, sess, seq: null, off: 0, parts: null, busy: false, ramp: q.ramp === '1', movedAt: Date.now() };
        const k = +q.slow;
        if (k >= 2 && k <= 4) { c.slowK = k; c.ramp = false; }   // the retimer is made from the data's own layout
        const want = q.seq === undefined || q.seq === '' ? NaN : Number(q.seq);
        if (Number.isInteger(want) && want >= 0) {      // anything else: from live
            c.seq = want;
            const i = segIndex(sess, c.seq);
            sess.relayStartT = i >= 0 ? sess.segs[i].t : sess.tNext;
            sess.relayRamp = null;
        }
        sess.relays.add(c);
        res.on('drain', () => relayPump(sess, c));
        req.on('close', () => { sess.relays.delete(c); touch(sess); });
        relayPump(sess, c);
        return;
    }
    res.statusCode = 404;
    res.end('not found');
}

// Last resort: an unexpected error is noted (see /status) and the service keeps serving, rather
// than exiting and taking rewind and the HD sound fix with it until the app is restarted.
let lastCrash = null, crashHook = false;
function onCrash(e) {
    lastCrash = { at: Date.now(), error: String(e && e.stack || e).slice(0, 800) };
    try { console.error('[ts] uncaught:', e); } catch (e2) { /* ignore */ }
}

let running = false, listenError = null, listenRetry = null;

// The port can be busy for a moment (a previous instance still closing): try again shortly.
function listen() {
    listenRetry = null;
    if (!running || server) { return; }
    const srv = http.createServer(handle);
    srv.on('error', e => {
        listenError = e.code || e.message;
        log('server error:', listenError);
        try { srv.close(); } catch (e2) { /* ignore */ }
        if (server === srv) { server = null; }
        if (running && !listenRetry) { listenRetry = setTimeout(listen, 2000); }
    });
    srv.listen(PORT, '127.0.0.1', () => { listenError = null; });
    server = srv;
}

function start() {
    readToken();                                         // every launch request may bring a new one
    if (running) { return; }
    running = true;
    if (!crashHook) { crashHook = true; process.on('uncaughtException', onCrash); }
    cleanLeftovers();
    listen();
    idleTimer = setInterval(() => {
        // A player streaming from it counts as contact; one only holding its connection open (paused,
        // or an app that has stopped responding) doesn't: the app's own calls keep that alive.
        const now = Date.now();
        for (const x of [S, S2]) {
            if (!x) { continue; }
            for (const c of x.relays) { if (now - c.movedAt < IDLE_MS) { touch(x); break; } }
        }
        if (S && Date.now() - S.seen > IDLE_MS) { log('idle: stopping'); stopSession(false); }
        if (S2 && Date.now() - S2.seen > IDLE_MS) { log('idle: stopping second picture'); stopSession(true); }
        for (const x of [S, S2]) {
            if (!x) { continue; }
            if (x.persist) { trim(x); }                     // budget follows free space
            if (x.persist && roomGone(x)) {
                // The storage has filled up (something else wrote to it) past what our own files
                // free: writing on would only delete each segment again at the next trim. Stopped
                // (what it holds stays while paused); started again once there's room for 5 minutes.
                x.storeNote = (x.store.kind === 'usb' ? 'the USB stick' : 'TV storage') + ' is full; recording paused';
                stopWriting(x);
            }
            if (x.persist && x.store && x.store.kind === 'internal' && !wearInfo().ok) {   // wear can change while recording
                x.storeNote = 'TV storage wear indicator is high; not recording to it'; stopWriting(x);
            }
            if (!x.persist && (x.mode === 'always' || x.hold)) { refreshPersist(x); }   // e.g. a stick plugged in
        }
        if (daily && daily.dirty && Date.now() - dailyFlushAt > 60000) { dailyFlush(); }
        delKick();
        warmStorage();
    }, +(ENV.SETTEE_TICK_MS || 5000));
    warmStorage();
}

// Shutting down: both recordings' files, and any still waiting to be deleted, go now; the day's
// count of writes to the TV's storage is saved.
function shutdownFiles() {
    stopSession(false, true);
    stopSession(true, true);
    unlinkAllNow();
    dailyFlush();
}

function stop() {
    running = false;
    for (const c of sseClients) { try { c.res.end(); } catch (e) { /* */ } }
    sseClients.clear();
    if (sseTimer) { clearInterval(sseTimer); sseTimer = null; }
    shutdownFiles();
    pairStop();
    clearInterval(idleTimer);
    clearTimeout(listenRetry);
    listenRetry = null;
    try { server && server.close(); } catch (e) { /* ignore */ }
    server = null;
}

module.exports.onStart = start;
module.exports.onRequest = start;
module.exports.onStop = stop;
module.exports.onExit = stop;
module.exports._test = { checkTunerUrl, isPrivateIPv4, wearInfo, CFG, status: () => status(), stop };

if (require.main === module) { start(); }
