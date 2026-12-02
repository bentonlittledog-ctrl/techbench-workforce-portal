// Schedule windows: when each site's students are expected to clock in.
// Two modes per site: "flag" lets the punch through and records it as outside the schedule for managers to review,
// "block" refuses the clock-in. Clocking OUT is never blocked. Managers and district accounts are never restricted.
// Sites with no schedule (and no built-in preset) are unrestricted. Times are Mountain time.
const TZ = 'America/Denver';
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const WEEKDAY = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const validTime = v => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || ''));
const toMin = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const fmt12 = t => { const [h, m] = t.split(':').map(Number); return ((h + 11) % 12 + 1) + ':' + String(m).padStart(2, '0') + (h < 12 ? ' AM' : ' PM'); };

// Built-in starting points, matched on the site name. A saved schedule always wins over these.
const PRESETS = {
    glacier_flathead: { label: 'Glacier / Flathead bell schedule (before school to after school; shorter on early-release days)', days: { 1: ['07:30', '15:35'], 2: ['07:30', '15:35'], 3: ['07:30', '15:35'], 4: ['07:30', '15:35'], 5: ['07:30', '15:35'] }, er: ['07:15', '14:15'] },
    linderman: { label: 'Linderman bell schedule (shorter on early-dismissal days)', days: { 1: ['08:15', '15:15'], 2: ['08:15', '15:15'], 3: ['08:15', '15:15'], 4: ['08:15', '15:15'], 5: ['08:15', '15:15'] }, er: ['08:15', '13:45'] }
};
const presetFor = name => /linderman/i.test(name || '') ? 'linderman' : /glacier|flathead/i.test(name || '') ? 'glacier_flathead' : null;

let ensured = null;
async function ensure(db) {
    if (!ensured) ensured = db.exec(`CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_by TEXT DEFAULT '');
        CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT DEFAULT CURRENT_TIMESTAMP, actor_id INTEGER, actor_name TEXT, target_id INTEGER, target_name TEXT, action TEXT NOT NULL, details TEXT, reason TEXT);`).catch(e => { ensured = null; throw e; });
    return ensured;
}
const getVal = async (db, k) => { const r = await db.get('SELECT value FROM app_settings WHERE key = ?', [k]); return r ? r.value : null; };
const setVal = (db, k, v, who) => db.run('INSERT OR REPLACE INTO app_settings (key, value, updated_at, updated_by) VALUES (?,?,CURRENT_TIMESTAMP,?)', [k, String(v), who || '']);

// A site's schedule: { mode: 'off'|'flag'|'block', grace: minutes, days: { 0-6: [start, end] }, preset: bool }
function cleanConfig(c) {
    const out = { mode: ['off', 'flag', 'block'].includes(c && c.mode) ? c.mode : 'flag', grace: 10, days: {} };
    const g = parseInt(c && c.grace, 10); if (g >= 0 && g <= 120) out.grace = g;
    for (let d = 0; d < 7; d++) { const w = c && c.days && c.days[d]; if (w && validTime(w[0]) && validTime(w[1]) && toMin(w[0]) < toMin(w[1])) out.days[d] = [w[0], w[1]]; }
    const e = c && c.er; if (e && validTime(e[0]) && validTime(e[1]) && toMin(e[0]) < toMin(e[1])) out.er = [e[0], e[1]];
    return out;
}
async function getSiteConfig(db, site) {
    await ensure(db);
    const raw = await getVal(db, 'sched_' + site.id);
    if (raw) { try { return Object.assign(cleanConfig(JSON.parse(raw)), { preset: false }); } catch (e) { /* fall through to preset */ } }
    const p = presetFor(site.name);
    return p ? Object.assign(cleanConfig({ mode: 'flag', grace: 10, days: PRESETS[p].days, er: PRESETS[p].er }), { preset: true }) : null;
}
async function saveSiteConfig(db, who, siteId, cfg) { await ensure(db); await setVal(db, 'sched_' + siteId, JSON.stringify(cleanConfig(cfg)), who); }

const noSchoolDays = async db => { await ensure(db); return String(await getVal(db, 'sched_noschool') || '').split(',').map(s => s.trim()).filter(s => /^\d{4}-\d{2}-\d{2}$/.test(s)); };
const saveNoSchool = async (db, who, list) => { await ensure(db); await setVal(db, 'sched_noschool', [...new Set(list.filter(s => /^\d{4}-\d{2}-\d{2}$/.test(s)))].sort().join(','), who); };

// Mountain-time pieces of a moment.
function localParts(now = new Date()) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).map(x => [x.type, x.value]));
    return { dow: WEEKDAY[p.weekday], date: p.year + '-' + p.month + '-' + p.day, min: parseInt(p.hour, 10) * 60 + parseInt(p.minute, 10) };
}


// ---------- The district calendar (no school, early release, ...) ----------
// Kinds: ER early release, NS no school, PIR no school (staff day), TR trade-off day (no school), MF music festival (no school), FIRST first day.
const NO_SCHOOL = new Set(['NS', 'PIR', 'TR', 'MF']);
const KIND_NAMES = { ER: 'Early release', NS: 'No school', PIR: 'No school (staff day)', TR: 'No school (trade-off day)', MF: 'No school (music festival)', FIRST: 'First day of school' };
const SCHOOL_YEAR = { first: '2026-08-26', last: '2027-06-09', from: '2026-07-01', to: '2027-06-30' };   // the range the seeded calendar covers
async function ensureCalendar(db) {
    await ensure(db);
    await db.exec('CREATE TABLE IF NOT EXISTS school_calendar (date TEXT PRIMARY KEY, kind TEXT NOT NULL, note TEXT DEFAULT \'\')');
    const n = await db.get('SELECT COUNT(*) AS n FROM school_calendar');
    if (!n || !n.n) {
        let rows = []; try { rows = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, 'calendar_2026_27.json'), 'utf8')); } catch (e) { /* no seed file: the calendar starts empty */ }
        for (const [d, k, note] of rows) await db.run('INSERT OR IGNORE INTO school_calendar (date, kind, note) VALUES (?,?,?)', [d, k, note || '']);
        for (const [k, v] of [['cal_first', SCHOOL_YEAR.first], ['cal_last', SCHOOL_YEAR.last]]) await db.run('INSERT OR IGNORE INTO app_settings (key, value) VALUES (?,?)', [k, v]);
    }
}
async function calendarMap(db) { await ensureCalendar(db); const m = new Map(); (await db.all('SELECT date, kind, note FROM school_calendar')).forEach(r => m.set(r.date, r)); return m; }
async function schoolYear(db) { await ensureCalendar(db); return { first: (await getVal(db, 'cal_first')) || SCHOOL_YEAR.first, last: (await getVal(db, 'cal_last')) || SCHOOL_YEAR.last }; }

// What a given date looks like: { school: bool, kind, note, early: bool }.
function dayInfo(date, dow, cal, year, extraNoSchool) {
    const e = cal.get(date);
    if (e && NO_SCHOOL.has(e.kind)) return { school: false, kind: e.kind, note: e.note };
    if (extraNoSchool && extraNoSchool.includes(date)) return { school: false, kind: 'NS', note: 'No school' };
    if (dow === 0 || dow === 6) return { school: false, kind: 'WEEKEND', note: '' };
    if (date >= SCHOOL_YEAR.from && date <= SCHOOL_YEAR.to) {            // the calendar covers this date: trust it
        if (date < year.first || date > year.last) return { school: false, kind: 'SUMMER', note: 'Summer break' };
        return { school: true, kind: e ? e.kind : '', note: e ? e.note : '', early: !!(e && e.kind === 'ER') };
    }
    return { school: true, kind: e ? e.kind : '', note: e ? e.note : '', early: e ? e.kind === 'ER' : dow === 3 };   // outside the seeded calendar: Wednesdays are early release
}
const windowFor = (cfg, dow, info) => (info.early && cfg.er) ? cfg.er : (cfg.days[dow] || null);
const windowText = w => w ? fmt12(w[0]) + ' to ' + fmt12(w[1]) : null;

// ---------- Period bell times and each student's own clock-in window ----------
// A district administrator enters the start and end of each class period for a school (regular days and, optionally, early-release days).
// A student's "Assigned periods" (set on the account) then become that student's own window: clock-in is allowed from the start of
// the first assigned period up to the end of the last one, and never outside it. Back-to-back periods (0 and 1) form one window;
// separate periods (2, 4, 6) form separate windows. Until a school has period times saved, nothing changes for that school.
// The school day, in order. Lunch sits between 4th and 5th period. Keys are what is stored on an account ("0", "1", ... "L", ... "8").
const SLOTS = [
    { k: '0', label: 'Before School (Period 0)', short: 'Before School' },
    { k: '1', label: '1st Period', short: '1st Period' },
    { k: '2', label: '2nd Period', short: '2nd Period' },
    { k: '3', label: '3rd Period', short: '3rd Period' },
    { k: '4', label: '4th Period', short: '4th Period' },
    { k: 'L', label: 'Lunch', short: 'Lunch' },
    { k: '5', label: '5th Period', short: '5th Period' },
    { k: '6', label: '6th Period', short: '6th Period' },
    { k: '7', label: '7th Period', short: '7th Period' },
    { k: '8', label: 'After School (8th Period)', short: 'After School' }
];
const ORDER = Object.fromEntries(SLOTS.map((x, i) => [x.k, i]));
const SLOT = Object.fromEntries(SLOTS.map(x => [x.k, x]));
const sortKeys = keys => [...new Set(keys)].sort((a, b) => ORDER[a] - ORDER[b]);
// Reads what is on an account ("0-1", "2, 4, lunch", "Before School, 1st") into slot keys in school-day order.
function parsePeriods(text) {
    const s = String(text == null ? '' : text).toLowerCase();
    const out = new Set();
    const tok = x => { x = String(x || '').trim(); if (x === 'l' || x === 'lunch') return 'L'; const n = parseInt(x, 10); return ORDER[String(n)] !== undefined ? String(n) : null; };
    // words first: "before school" is 0, "after school" is 8
    let rest = s.replace(/before\s*school/g, ' 0 ').replace(/after\s*school/g, ' 8 ');
    const re = /(\d{1,2}|\blunch\b|\bl\b)\s*(?:-|–|—|\bto\b|through|thru)\s*(\d{1,2}|\blunch\b|\bl\b)|(\d{1,2}|\blunch\b|\bl\b)/g;
    let m;
    while ((m = re.exec(rest))) {
        if (m[3] !== undefined) { const k = tok(m[3]); if (k) out.add(k); }
        else { const a = tok(m[1]), b = tok(m[2]); if (!a || !b) continue; let i = ORDER[a], j = ORDER[b]; if (i > j) [i, j] = [j, i]; for (let x = i; x <= j; x++) out.add(SLOTS[x].k); }
    }
    return sortKeys([...out]);
}
function cleanBell(b) {
    const out = { reg: {}, er: {} };
    for (const k of ['reg', 'er']) {
        for (const sl of SLOTS) { const w = b && b[k] && b[k][sl.k]; if (w && validTime(w[0]) && validTime(w[1]) && toMin(w[0]) < toMin(w[1])) out[k][sl.k] = [w[0], w[1]]; }
    }
    return out;
}
// Which schools share one set of period times. Glacier and Flathead run the same bell schedule, so they share one.
// District Activities has no bell schedule at all, so nobody there is held to a period window.
const NO_BELL = /district activities/i, SHARED_BELL = /glacier|flathead/i;
async function bellGroup(db, siteId) {
    const site = await db.get('SELECT id, name FROM sites WHERE id = ?', [siteId]);
    if (!site) return null;
    if (NO_BELL.test(site.name)) return { key: null, none: true, siteIds: [site.id], title: site.name };
    if (SHARED_BELL.test(site.name)) {
        const all = (await db.all('SELECT id, name FROM sites')).filter(x => SHARED_BELL.test(x.name));
        return { key: 'gf', none: false, siteIds: all.map(x => x.id), title: 'Glacier / Flathead High Schools' };
    }
    return { key: String(site.id), none: false, siteIds: [site.id], title: site.name };
}
async function getBell(db, siteId) {
    await ensure(db);
    const g = await bellGroup(db, siteId);
    if (!g || g.none) return { reg: {}, er: {} };
    const raw = await getVal(db, 'bell_' + g.key);
    if (!raw) return { reg: {}, er: {} };
    try { return cleanBell(JSON.parse(raw)); } catch (e) { return { reg: {}, er: {} }; }
}
async function saveBell(db, who, siteId, bell) {
    await ensure(db);
    const g = await bellGroup(db, siteId);
    if (!g || g.none) return;
    await setVal(db, 'bell_' + g.key, JSON.stringify(cleanBell(bell)), who);
}
const periodLabel = (a, b) => a === b ? SLOT[a].short : SLOT[a].short + ' to ' + SLOT[b].short;
// Windows for a list of slot keys against one bell table: [{ start, end, label }]. Slots next to each other in the school day make one window.
function periodWindows(periods, table) {
    const have = sortKeys(periods).filter(k => table[k]);
    const defined = SLOTS.map(x => x.k).filter(k => table[k]);   // a slot with no time saved is skipped when judging "next to each other"
    const pos = k => defined.indexOf(k), out = [];
    let i = 0;
    while (i < have.length) {
        let j = i;
        while (j + 1 < have.length && pos(have[j + 1]) === pos(have[j]) + 1) j++;
        out.push({ start: table[have[i]][0], end: table[have[j]][1], label: periodLabel(have[i], have[j]) });
        i = j + 1;
    }
    return out;
}
// This student's clock-in windows for a school day, or null when the rules do not apply (managers, no periods on the account,
// no period times saved for the school yet, a day off). { windows: [{ start, end, label }], site }
async function personalWindows(db, employeeId, info, opts = {}) {
    if (!info || !info.school) return null;
    const cache = opts.cache || null;
    let emp = cache ? cache.emp.get(employeeId) : undefined;
    if (emp === undefined) { emp = (await db.get('SELECT is_admin, is_district, periods FROM employees WHERE id = ?', [employeeId])) || false; if (cache) cache.emp.set(employeeId, emp); }
    if (!emp || emp.is_district || (emp.is_admin && !opts.includeAdmins)) return null;
    const periods = parsePeriods(emp.periods);
    if (!periods.length) return null;
    let sites = cache ? cache.sites.get(employeeId) : undefined;
    if (sites === undefined) {
        const a = await getAssignment(db, employeeId);
        if (a === 'none') sites = [];
        else {
            const m = /^site:(\d+)$/.exec(a);
            sites = m ? await db.all('SELECT id, name FROM sites WHERE id = ?', [parseInt(m[1], 10)])
                : await db.all('SELECT DISTINCT s.id, s.name FROM memberships x JOIN sites s ON s.id = x.site_id WHERE x.employee_id = ?', [employeeId]);
        }
        if (cache) cache.sites.set(employeeId, sites);
    }
    const windows = [], names = [], slots = [], siteIds = [];
    for (const st of sites) {
        let bell = cache ? cache.bell.get(st.id) : undefined;
        if (!bell) { bell = await getBell(db, st.id); if (cache) cache.bell.set(st.id, bell); }
        const table = (info.early && Object.keys(bell.er).length) ? bell.er : bell.reg;
        const w = periodWindows(periods, table);
        if (w.length) {
            windows.push(...w); names.push(st.name); siteIds.push(st.id);
            for (const k of sortKeys(periods)) if (table[k] && !slots.some(x => x.k === k)) slots.push({ k, start: table[k][0], end: table[k][1] });
        }
    }
    if (!windows.length) return null;
    windows.sort((x, y) => toMin(x.start) - toMin(y.start));
    return { windows, site: names.join(', '), slots, siteIds };
}
const personalCache = () => ({ emp: new Map(), sites: new Map(), bell: new Map() });
const compressPeriods = keys => {
    const a = sortKeys(keys), out = [];
    for (let i = 0; i < a.length;) { let j = i; while (j + 1 < a.length && ORDER[a[j + 1]] === ORDER[a[j]] + 1) j++; out.push(j > i ? a[i] + '-' + a[j] : a[i]); i = j + 1; }
    return out.join(', ');
};
// The period choices shown for one account: [{ k, label, start, end, site }] from the schools it works at, in school-day order.
async function periodOptionsFor(db, employeeId) {
    const a = await getAssignment(db, employeeId);
    const m = /^site:(\d+)$/.exec(a);
    const sites = m ? await db.all('SELECT id, name FROM sites WHERE id = ?', [parseInt(m[1], 10)])
        : await db.all('SELECT DISTINCT s.id, s.name FROM memberships x JOIN sites s ON s.id = x.site_id WHERE x.employee_id = ?', [employeeId]);
    const out = [];
    const seen = new Set();
    for (const st of sites) { const b = await getBell(db, st.id); for (const sl of SLOTS) if (b.reg[sl.k] && !seen.has(sl.k)) { seen.add(sl.k); out.push({ k: sl.k, label: sl.label, short: sl.short, start12: fmt12(b.reg[sl.k][0]), end12: fmt12(b.reg[sl.k][1]), site: st.name }); } }
    return out;
}
// Weekend: a student whose school has period times saved has no periods to clock in during. Returns the school name(s) or null.
async function weekendBlock(db, employeeId) {
    const emp = await db.get('SELECT is_admin, is_district, periods FROM employees WHERE id = ?', [employeeId]);
    if (!emp || emp.is_admin || emp.is_district || !parsePeriods(emp.periods).length) return null;
    const a = await getAssignment(db, employeeId);
    if (a === 'none') return null;
    const m = /^site:(\d+)$/.exec(a);
    const sites = m ? await db.all('SELECT id, name FROM sites WHERE id = ?', [parseInt(m[1], 10)])
        : await db.all('SELECT DISTINCT s.id, s.name FROM memberships x JOIN sites s ON s.id = x.site_id WHERE x.employee_id = ?', [employeeId]);
    const names = [];
    for (const st of sites) { const b = await getBell(db, st.id); if (Object.keys(b.reg).length) names.push(st.name); }
    return names.length ? names.join(', ') : null;
}
const personalText = pw => pw.windows.map(w => w.label + ' (' + fmt12(w.start) + ' to ' + fmt12(w.end) + ')').join(' and ');
const personalSpan = pw => pw.windows.map(w => fmt12(w.start) + ' to ' + fmt12(w.end)).join(', ');

// ---------- Which schedule an account follows ----------
// '' = its own school's schedule (default), 'none' = never restricted, 'site:<id>' = another school's schedule.
async function getAssignment(db, id) { await ensure(db); return (await getVal(db, 'sched_emp_' + id)) || ''; }
async function setAssignment(db, who, id, v) { await ensure(db); if (!v) await db.run('DELETE FROM app_settings WHERE key = ?', ['sched_emp_' + id]); else await setVal(db, 'sched_emp_' + id, v, who); }
// The schedules that apply to this account: [{ site, cfg }]. Empty means unrestricted.
async function configsFor(db, id) {
    const a = await getAssignment(db, id);
    if (a === 'none') return [];
    let sites;
    const m = /^site:(\d+)$/.exec(a);
    if (m) sites = await db.all('SELECT id, name FROM sites WHERE id = ?', [parseInt(m[1], 10)]);
    else sites = await db.all('SELECT DISTINCT s.id, s.name FROM memberships m JOIN sites s ON s.id = m.site_id WHERE m.employee_id = ?', [id]);
    const out = [];
    for (const s of sites) { const c = await getSiteConfig(db, s); if (c && c.mode !== 'off') out.push({ site: s, cfg: c }); }
    return out;
}

// Is this clock-in inside the account's schedule? Returns { ok, mode, text }.
async function check(db, employeeId, now = new Date()) {
    await ensure(db);
    const emp = await db.get('SELECT is_admin, is_district FROM employees WHERE id = ?', [employeeId]);
    if (!emp) return { ok: true };
    const t = localParts(now);
    const info = dayInfo(t.date, t.dow, await calendarMap(db), await schoolYear(db), await noSchoolDays(db));
    if (!info.school && info.kind !== 'WEEKEND' && info.kind !== 'SUMMER') return { ok: true, reason: 'no school' };
    if (info.kind === 'SUMMER') return { ok: true, reason: 'summer' };
    if ((await getVal(db, 'sched_allow_' + employeeId)) === t.date) return { ok: true, reason: 'allowed today' };
    // A student with assigned periods can only clock in during those periods (from the start of the first to the end of the last).
    const pw = await personalWindows(db, employeeId, info);
    if (pw) {
        if (pw.windows.some(w => t.min >= toMin(w.start) && t.min <= toMin(w.end))) return { ok: true };
        return { ok: false, mode: 'block', personal: true, site: pw.site, text: personalText(pw), day: DAYS[t.dow] };
    }
    if (info.kind === 'WEEKEND') { const wb = await weekendBlock(db, employeeId); if (wb) return { ok: false, mode: 'block', personal: true, site: wb, text: 'weekdays during your assigned periods', day: DAYS[t.dow] }; }
    const configs = await configsFor(db, employeeId);
    if (!configs.length) return { ok: true };
    for (const { cfg } of configs) { const w = windowFor(cfg, t.dow, info); if (w && t.min >= toMin(w[0]) - cfg.grace && t.min <= toMin(w[1]) + cfg.grace) return { ok: true }; }
    const first = configs[0];
    return { ok: false, mode: first.cfg.mode, site: first.site.name, text: windowText(windowFor(first.cfg, t.dow, info)) || 'no clock-ins today', day: DAYS[t.dow] };
}

// The next days for one account: [{ date, day, kind, label, window }]
async function upcoming(db, employeeId, days = 14, now = new Date()) {
    const configs = await configsFor(db, employeeId), cal = await calendarMap(db), year = await schoolYear(db), extra = await noSchoolDays(db);
    const t0 = localParts(now), out = [];
    const base = new Date(t0.date + 'T12:00:00Z');
    for (let i = 0; i < days; i++) {
        const d = new Date(base.getTime() + i * 86400000), date = d.toISOString().slice(0, 10), dow = d.getUTCDay();
        const info = dayInfo(date, dow, cal, year, extra);
        let label = '', window = null;
        if (!info.school) label = info.kind === 'WEEKEND' ? 'Weekend' : (info.note || KIND_NAMES[info.kind] || 'No school');
        else {
            label = info.early ? 'Early release day' : 'Regular day';
            if (info.note && !/^(Early release)/i.test(info.note)) label += ' · ' + info.note;
            const pw = await personalWindows(db, employeeId, info);
            if (pw) { window = personalSpan(pw); label += ' · ' + pw.windows.map(w => w.label).join(', '); }
            else if (configs.length) { const ws = configs.map(c => windowFor(c.cfg, dow, info)).filter(Boolean); if (ws.length) window = windowText([ws.map(w => w[0]).sort()[0], ws.map(w => w[1]).sort().slice(-1)[0]]); else label += ' · no clock-ins'; }
        }
        out.push({ date, day: DAYS[dow], today: i === 0, school: info.school, early: !!info.early, label, window });
    }
    return out;
}


// ---------- Month calendar ----------
const HIDDEN_NAME = /^\s*john\s+doe\b/i;     // placeholder/test accounts never appear on the calendar
// Accounts to show for a viewer: every employee and manager at the schools they can see, never district administrators.
async function calendarPeople(db, session) {
    const scope = require('./scope');
    const all = (await scope.manageableAccounts(db, session)).filter(a => !a.is_district && !HIDDEN_NAME.test(a.name || ''));
    const viewerSites = session.district === 1 ? null : new Set((await db.all('SELECT DISTINCT site_id FROM scopes WHERE employee_id = ?', [session.userID])).map(r => r.site_id));
    const people = [];
    for (const a of all) {
        const sites = await db.all(a.is_admin
            ? 'SELECT DISTINCT s.id, s.name FROM scopes x JOIN sites s ON s.id = x.site_id WHERE x.employee_id = ?'
            : 'SELECT DISTINCT s.id, s.name FROM memberships x JOIN sites s ON s.id = x.site_id WHERE x.employee_id = ?', [a.id]);
        const shown = viewerSites ? sites.filter(st => viewerSites.has(st.id)) : sites;
        const asg = await getAssignment(db, a.id);
        let cfgSites = sites;
        const m = /^site:(\d+)$/.exec(asg);
        if (m) cfgSites = await db.all('SELECT id, name FROM sites WHERE id = ?', [parseInt(m[1], 10)]);
        const cfgs = [];
        if (asg !== 'none') for (const st of cfgSites) { const c = await getSiteConfig(db, st); if (c && c.mode !== 'off') cfgs.push(c); }
        if (viewerSites && !shown.length) continue;
        people.push({ id: a.id, name: a.name, manager: !!a.is_admin, sites: shown.length ? shown : [{ id: 0, name: 'No school assigned' }], cfgs });
    }
    return people;
}
const spanOf = ws => ws.length ? [ws.map(w => w[0]).sort()[0], ws.map(w => w[1]).sort().slice(-1)[0]] : null;
const short = w => w ? fmt12(w[0]).replace(':00', '').replace(' AM', 'a').replace(' PM', 'p') + '–' + fmt12(w[1]).replace(':00', '').replace(' AM', 'a').replace(' PM', 'p') : '';

async function monthView(db, session, monthStr, dateStr) {
    await ensureCalendar(db);
    const nowParts = localParts();
    const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(monthStr || '') ? monthStr : nowParts.date.slice(0, 7);
    const [Y, M] = month.split('-').map(Number);
    const first = new Date(Date.UTC(Y, M - 1, 1)), nDays = new Date(Date.UTC(Y, M, 0)).getUTCDate();
    const cal = await calendarMap(db), year = await schoolYear(db), extra = await noSchoolDays(db);
    const isMgr = session.admin === 1;
    const people = isMgr ? await calendarPeople(db, session) : null;
    const mine = isMgr ? null : await configsFor(db, session.userID);
    const cache = personalCache();
    const cells = [];
    for (let i = 0; i < first.getUTCDay(); i++) cells.push(null);
    for (let d = 1; d <= nDays; d++) {
        const date = month + '-' + String(d).padStart(2, '0'), dow = new Date(Date.UTC(Y, M - 1, d)).getUTCDay();
        const info = dayInfo(date, dow, cal, year, extra);
        const c = { date, d, dow, school: info.school, early: !!info.early, note: info.note || '', label: info.school ? (info.early ? 'Early release' : '') : (info.kind === 'WEEKEND' ? '' : (info.note || KIND_NAMES[info.kind] || 'No school')), today: date === nowParts.date, weekend: dow === 0 || dow === 6, bySchool: [], window: '' };
        c.blocks = []; c.count = 0;
        if (info.school) {
            if (isMgr) {
                const blocks = new Map(), who = new Set();
                for (const p of people) {
                    const pw = await personalWindows(db, p.id, info, { cache, includeAdmins: true });
                    if (!pw) continue;
                    who.add(p.id);
                    for (const w of pw.windows) { const k = w.start + '|' + w.end; blocks.set(k, (blocks.get(k) || 0) + 1); }
                }
                c.count = who.size;
                c.blocks = [...blocks].map(([k, n]) => { const [a, z] = k.split('|'); return { a, z, text: short([a, z]), n }; }).sort((x, y) => toMin(x.a) - toMin(y.a) || toMin(x.z) - toMin(y.z));
            } else {
                const pw = await personalWindows(db, session.userID, info, { cache, includeAdmins: true });
                if (pw) c.window = pw.windows.map(w => short([w.start, w.end])).join(', ');
                else { const w = spanOf(mine.map(x => windowFor(x.cfg, dow, info)).filter(Boolean)); c.window = short(w); }
            }
        }
        cells.push(c);
    }
    while (cells.length % 7) cells.push(null);
    const prev = new Date(Date.UTC(Y, M - 2, 1)).toISOString().slice(0, 7), next = new Date(Date.UTC(Y, M, 1)).toISOString().slice(0, 7);
    let detail = null;
    if (isMgr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr || '') && dateStr.slice(0, 7) === month) {
        const dow = new Date(dateStr + 'T12:00:00Z').getUTCDay(), info = dayInfo(dateStr, dow, cal, year, extra);
        const groups = new Map(), unscheduled = [];
        if (info.school) {
            for (const p of people) {
                const pw = await personalWindows(db, p.id, info, { cache, includeAdmins: true });
                if (!pw) { if (!p.manager) unscheduled.push({ name: p.name, sites: p.sites.map(x => x.name).join(', ') }); continue; }
                const g = await bellGroup(db, pw.siteIds[0]);
                const key = g ? g.title : pw.site;
                if (!groups.has(key)) groups.set(key, { title: key, people: [] });
                groups.get(key).people.push({ name: p.name, manager: p.manager, pw });
            }
        }
        const out = [];
        for (const g of [...groups.values()].sort((x, y) => x.title.localeCompare(y.title))) {
            // by time: each part of the day that has someone on it
            const bySlot = SLOTS.map(sl => {
                const here = g.people.filter(x => x.pw.slots.some(z => z.k === sl.k));
                if (!here.length) return null;
                const t = here[0].pw.slots.find(z => z.k === sl.k);
                return { label: sl.label, time: fmt12(t.start) + ' to ' + fmt12(t.end), _a: toMin(t.start), people: here.map(x => x.name + (x.manager ? ' (manager)' : '')).sort() };
            }).filter(Boolean).sort((x, y) => x._a - y._a);
            // timeline: one bar per window
            let lo = 24 * 60, hi = 0;
            g.people.forEach(x => x.pw.windows.forEach(w => { lo = Math.min(lo, toMin(w.start)); hi = Math.max(hi, toMin(w.end)); }));
            lo = Math.floor(lo / 60) * 60; hi = Math.ceil(hi / 60) * 60; const span = Math.max(hi - lo, 60);
            const ticks = []; for (let m = lo; m <= hi; m += 60) ticks.push({ label: fmt12(String(Math.floor(m / 60)).padStart(2, '0') + ':00').replace(':00', ''), left: ((m - lo) / span * 100).toFixed(2) });
            const rows = g.people.sort((x, y) => (toMin(x.pw.windows[0].start) - toMin(y.pw.windows[0].start)) || x.name.localeCompare(y.name)).map(x => ({
                name: x.name, manager: x.manager,
                text: x.pw.windows.map(w => fmt12(w.start) + ' to ' + fmt12(w.end)).join(' and '),
                bars: x.pw.windows.map(w => ({ left: ((toMin(w.start) - lo) / span * 100).toFixed(2), width: ((toMin(w.end) - toMin(w.start)) / span * 100).toFixed(2), tip: w.label + ' (' + fmt12(w.start) + ' to ' + fmt12(w.end) + ')' }))
            }));
            out.push({ title: g.title, count: g.people.length, bySlot, rows, ticks });
        }
        detail = { date: dateStr, day: DAYS[dow], school: info.school, early: !!info.early, note: info.note || (info.school ? '' : (info.kind === 'WEEKEND' ? 'Weekend' : KIND_NAMES[info.kind] || '')), groups: out, unscheduled };
    }
    const title = new Date(Date.UTC(Y, M - 1, 1)).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    return { month, title, prev, next, cells, isMgr, detail, DAYS };
}

async function audit(db, session, targetId, targetName, action, details) {
    await db.run('INSERT INTO audit_log (actor_id, actor_name, target_id, target_name, action, details, reason) VALUES (?,?,?,?,?,?,?)',
        [session ? session.userID : null, session ? session.name || '' : 'System', targetId || null, targetName || '', action, details, '']);
}

// Called by /punch before a clock-in. Returns { allow, message } and records flags/blocks.
async function gate(db, session, now = new Date()) {
    const r = await check(db, session.userID, now);
    if (r.ok) return { allow: true };
    const when = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(now);
    if (r.personal) {
        await audit(db, null, session.userID, session.name, 'PUNCH_BLOCKED', 'Clock-in refused at ' + when + ' on ' + r.day + ' (assigned ' + r.text + ').');
        return { allow: false, message: 'You can only clock in ' + (r.text.startsWith('weekdays') ? '' : 'during your scheduled periods: ') + r.text + '. You can clock out at any time. If you need to work at another time, ask a manager to allow it.' };
    }
    if (r.mode === 'block') {
        await audit(db, null, session.userID, session.name, 'PUNCH_BLOCKED', 'Clock-in refused at ' + when + ' on ' + r.day + ' (' + r.site + ' allows ' + r.text + ').');
        return { allow: false, message: 'You can not clock in right now. ' + r.site + ' clock-ins are allowed ' + r.text + ' on ' + r.day + 's. If you are working outside those hours, ask a manager to allow it.' };
    }
    await audit(db, null, session.userID, session.name, 'OFF_SCHEDULE_PUNCH', 'Clocked in at ' + when + ' on ' + r.day + ', outside the ' + r.site + ' schedule (' + r.text + ').');
    return { allow: true, message: 'You are clocked in, but this is outside your usual schedule (' + r.text + '), so your manager will see it flagged.' };
}

function mount(app, getDb, wrap) {
    const scope = require('./scope');
    const flash = (req, msg, bad) => { req.session.flash = { msg, bad: !!bad }; };
    const takeFlash = req => { const f = req.session.flash || null; delete req.session.flash; return f; };
    const needAdmin = (req, res) => { if (req.session.admin !== 1) { res.redirect(req.session.userID ? '/dashboard' : '/'); return false; } return true; };
    const needDistrict = (req, res) => { if (req.session.district !== 1) { res.redirect(req.session.userID ? '/dashboard' : '/'); return false; } return true; };

    app.get('/admin/schedules', wrap(async (req, res) => {
        if (!needAdmin(req, res)) return;
        const db = getDb(); await ensure(db);
        const sites = await db.all('SELECT id, name FROM sites ORDER BY name');
        const rows = [];
        for (const s of sites) rows.push({ site: s, cfg: await getSiteConfig(db, s) });
        const bellRows = [];
        {
            const mine = (await scope.manageableAccounts(db, req.session)).filter(a => !a.is_admin && !a.is_district && !HIDDEN_NAME.test(a.name || ''));
            await require('./profile').ensure(db);
            const per = new Map((await db.all('SELECT id, periods FROM employees')).map(e => [e.id, e.periods || '']));
            const mem = await db.all('SELECT DISTINCT employee_id, site_id FROM memberships');
            const seen = new Set();
            for (const st of sites) {
                const g = await bellGroup(db, st.id);
                if (!g || g.none || seen.has(g.key)) continue;
                seen.add(g.key);
                const bell = await getBell(db, st.id);
                bellRows.push({
                    title: g.title, repId: st.id, bell, slots: SLOTS, noteSites: g.siteIds.length > 1,
                    cols: SLOTS.filter(sl => bell.reg[sl.k]).map(sl => ({ k: sl.k, label: sl.label, start: fmt12(bell.reg[sl.k][0]), end: fmt12(bell.reg[sl.k][1]) })),
                    students: mine.filter(a => mem.some(m => m.employee_id === a.id && g.siteIds.includes(m.site_id))).sort((x, y) => String(x.name).localeCompare(String(y.name)))
                        .map(a => ({ id: a.id, name: a.name, set: parsePeriods(per.get(a.id)) }))
                });
            }
        }
        const t = localParts();
        const people = (await scope.manageableAccounts(db, req.session)).filter(a => !a.is_admin && !a.is_district);
        for (const p of people) p.allowed = (await getVal(db, 'sched_allow_' + p.id)) === t.date;
        const recent = await db.all("SELECT datetime(at, 'localtime') AS at, target_name, action, details FROM audit_log WHERE action IN ('OFF_SCHEDULE_PUNCH','PUNCH_BLOCKED') ORDER BY id DESC LIMIT 40");
        await ensureCalendar(db);
        const calendar = await db.all("SELECT date, kind, note FROM school_calendar WHERE date >= ? ORDER BY date", [t.date]);
        res.render('admin_schedules', { flash: takeFlash(req), calendar, KIND_NAMES, rows, DAYS, isDistrict: req.session.district === 1, bellRows, noSchool: (await noSchoolDays(db)).join('\n'), people, recent, today: t.date, PRESETS });
    }));

    app.post('/admin/schedules', wrap(async (req, res) => {
        if (!needDistrict(req, res)) return;
        const db = getDb(), b = req.body || {};
        const site = await db.get('SELECT id, name FROM sites WHERE id = ?', [parseInt(b.site_id, 10)]);
        if (!site) { flash(req, 'That site was not found.', true); return res.redirect('/admin/schedules'); }
        const days = {};
        for (let d = 0; d < 7; d++) {
            const a = String(b['start_' + d] || '').trim(), z = String(b['end_' + d] || '').trim();
            if (!a && !z) continue;
            if (!validTime(a) || !validTime(z) || toMin(a) >= toMin(z)) { flash(req, DAYS[d] + ': enter a start time before the end time, or leave both blank.', true); return res.redirect('/admin/schedules'); }
            days[d] = [a, z];
        }
        const ea = String(b.er_start || '').trim(), ez = String(b.er_end || '').trim();
        if ((ea || ez) && (!validTime(ea) || !validTime(ez) || toMin(ea) >= toMin(ez))) { flash(req, 'Early release: enter a start time before the end time, or leave both blank.', true); return res.redirect('/admin/schedules'); }
        const cfg = cleanConfig({ mode: b.mode, grace: b.grace, days, er: ea ? [ea, ez] : null });
        await saveSiteConfig(db, req.session.name, site.id, cfg);
        await audit(db, req.session, null, '', 'SCHEDULE_SETTINGS', site.name + ': ' + cfg.mode + ', ' + cfg.grace + ' minute grace, ' + Object.keys(cfg.days).length + ' day(s) set' + (cfg.er ? ', early release ' + cfg.er.join('-') : ''));
        flash(req, 'Saved the ' + site.name + ' schedule.');
        res.redirect('/admin/schedules');
    }));

    // Period times for one school (district only): what time each class period starts and ends.
    app.post('/admin/schedules/bell', wrap(async (req, res) => {
        if (!needDistrict(req, res)) return;
        const db = getDb(), b = req.body || {};
        const site = await db.get('SELECT id, name FROM sites WHERE id = ?', [parseInt(b.site_id, 10)]);
        if (!site) { flash(req, 'That site was not found.', true); return res.redirect('/admin/schedules'); }
        const bell = { reg: {}, er: {} };
        for (const [k, pa, pz] of [['reg', 's_', 'e_'], ['er', 'es_', 'ee_']]) {
            for (const sl of SLOTS) {
                const a = String(b[pa + sl.k] || '').trim(), z = String(b[pz + sl.k] || '').trim();
                if (!a && !z) continue;
                if (!validTime(a) || !validTime(z) || toMin(a) >= toMin(z)) { flash(req, sl.short + (k === 'er' ? ' (early release)' : '') + ': enter a start time before the end time, or leave both blank.', true); return res.redirect('/admin/schedules'); }
                bell[k][sl.k] = [a, z];
            }
        }
        await saveBell(db, req.session.name, site.id, bell);
        const title = (await bellGroup(db, site.id)).title;
        const cnt = Object.keys(bell.reg).length;
        await audit(db, req.session, null, '', 'BELL_SETTINGS', title + ': ' + cnt + ' period time(s) saved' + (Object.keys(bell.er).length ? ', ' + Object.keys(bell.er).length + ' early-release' : ''));
        flash(req, 'Saved the ' + title + ' period times.' + (cnt ? ' Students there can now clock in only during their assigned periods.' : ' With no times saved, students are not held to their periods.'));
        res.redirect('/admin/schedules');
    }));

    // Assign students to periods from the school grid. Only the periods shown for that school are changed.
    app.post('/admin/schedules/assign', wrap(async (req, res) => {
        if (!needAdmin(req, res)) return;
        const db = getDb(), b = req.body || {};
        const site = await db.get('SELECT id, name FROM sites WHERE id = ?', [parseInt(b.site_id, 10)]);
        if (!site) { flash(req, 'That site was not found.', true); return res.redirect('/admin/schedules'); }
        await require('./profile').ensure(db);
        const bell = await getBell(db, site.id), shown = Object.keys(bell.reg);
        const ids = [].concat(b.ids || []).map(x => parseInt(x, 10)).filter(Boolean);
        let changed = 0;
        for (const id of ids) {
            const emp = await db.get('SELECT id, name, is_admin, is_district, periods FROM employees WHERE id = ?', [id]);
            if (!emp || emp.is_admin || emp.is_district || !(await scope.canManage(db, req.session, id))) continue;
            const grp = await bellGroup(db, site.id);
            const ok = await db.get('SELECT 1 AS x FROM memberships WHERE employee_id = ? AND site_id IN (' + grp.siteIds.map(() => '?').join(',') + ')', [id, ...grp.siteIds]);
            if (!ok) continue;
            const picked = [].concat(b['p_' + id] || []).map(x => String(x)).filter(k => shown.includes(k));
            const keep = parsePeriods(emp.periods).filter(k => !shown.includes(k));
            const next = compressPeriods(keep.concat(picked));
            if (next === (emp.periods || '')) continue;
            await db.run('UPDATE employees SET periods = ? WHERE id = ?', [next, id]);
            await audit(db, req.session, id, emp.name, 'PERIODS_ASSIGNED', 'Periods "' + (emp.periods || '') + '" to "' + next + '"');
            changed++;
        }
        flash(req, changed ? 'Saved periods for ' + changed + ' student' + (changed === 1 ? '' : 's') + '.' : 'Nothing was changed.');
        res.redirect('/admin/schedules');
    }));

    app.post('/admin/schedules/noschool', wrap(async (req, res) => {
        if (!needDistrict(req, res)) return;
        const db = getDb();
        const list = String((req.body || {}).dates || '').split(/[\s,;]+/).filter(Boolean);
        await saveNoSchool(db, req.session.name, list);
        await audit(db, req.session, null, '', 'SCHEDULE_NOSCHOOL', list.length + ' no-school date(s) saved');
        flash(req, 'Saved the no-school dates.');
        res.redirect('/admin/schedules');
    }));

    // District edits to the calendar: add or remove a special day.
    app.post('/admin/schedules/calendar', wrap(async (req, res) => {
        if (!needDistrict(req, res)) return;
        const db = getDb(), b = req.body || {}; await ensureCalendar(db);
        const date = String(b.date || '').trim();
        if (b.remove === '1') { await db.run('DELETE FROM school_calendar WHERE date = ?', [date]); await audit(db, req.session, null, '', 'CALENDAR_CHANGE', 'Removed ' + date + ' from the calendar'); flash(req, 'Removed ' + date + '.'); return res.redirect('/admin/schedules'); }
        const kind = String(b.kind || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date)) || !Object.keys(KIND_NAMES).includes(kind)) { flash(req, 'Enter a date and pick what kind of day it is.', true); return res.redirect('/admin/schedules'); }
        const note = String(b.note || '').trim().slice(0, 60);
        await db.run('INSERT OR REPLACE INTO school_calendar (date, kind, note) VALUES (?,?,?)', [date, kind, note]);
        await audit(db, req.session, null, '', 'CALENDAR_CHANGE', date + ': ' + KIND_NAMES[kind] + (note ? ' (' + note + ')' : ''));
        flash(req, 'Saved ' + date + ' as ' + KIND_NAMES[kind].toLowerCase() + '.');
        res.redirect('/admin/schedules');
    }));

    // Which schedule one account follows (set from the account's edit page).
    app.post('/admin/accounts/schedule', wrap(async (req, res) => {
        if (!needAdmin(req, res)) return;
        const db = getDb(), id = parseInt((req.body || {}).id, 10), v = String((req.body || {}).schedule || '');
        const back = () => res.redirect('/admin/accounts/edit?id=' + id);
        if (!id || !(await scope.canManage(db, req.session, id))) return res.redirect('/admin/accounts');
        const emp = await db.get('SELECT name FROM employees WHERE id = ?', [id]);
        let label = 'its own school\'s schedule';
        if (v === 'none') label = 'no schedule (never restricted)';
        else if (/^site:\d+$/.test(v)) { const s = await db.get('SELECT name FROM sites WHERE id = ?', [parseInt(v.slice(5), 10)]); if (!s) { flash(req, 'That school was not found.', true); return back(); } label = s.name + ' schedule'; }
        else if (v !== '') { flash(req, 'Pick a schedule from the list.', true); return back(); }
        await setAssignment(db, req.session.name, id, v);
        await audit(db, req.session, id, emp.name, 'SCHEDULE_ASSIGN', 'Now follows ' + label);
        flash(req, 'Saved. ' + emp.name + ' follows ' + label + '.');
        back();
    }));

    // Everyone's schedule tab: their own coming days; managers also see the whole group for any day.
    app.get('/schedule', wrap(async (req, res) => {
        if (!req.session.userID) return res.redirect('/');
        const db = getDb(); await ensureCalendar(db);
        const days = await upcoming(db, req.session.userID, 21);
        const me = await db.get('SELECT is_admin, is_district FROM employees WHERE id = ?', [req.session.userID]);
        const sites = await db.all('SELECT DISTINCT s.name FROM memberships m JOIN sites s ON s.id = m.site_id WHERE m.employee_id = ?', [req.session.userID]);
        const asg = await getAssignment(db, req.session.userID);
        let roster = null, rosterDay = null;
        if (req.session.admin === 1) {
            const q = String((req.query || {}).date || '');
            const t = localParts().date;
            rosterDay = /^\d{4}-\d{2}-\d{2}$/.test(q) && !isNaN(Date.parse(q)) ? q : t;
            const people = (await scope.manageableAccounts(db, req.session)).filter(a => !a.is_admin && !a.is_district && !HIDDEN_NAME.test(a.name || ''));
            const cal = await calendarMap(db), year = await schoolYear(db), extra = await noSchoolDays(db);
            const dow = new Date(rosterDay + 'T12:00:00Z').getUTCDay(), info = dayInfo(rosterDay, dow, cal, year, extra);
            roster = { info, rows: [] };
            for (const p of people) {
                const cfgs = await configsFor(db, p.id);
                const ws = info.school ? cfgs.map(c => windowFor(c.cfg, dow, info)).filter(Boolean) : [];
                const pw = await personalWindows(db, p.id, info);
                const sn = pw ? pw.site : cfgs.map(c => c.site.name).join(', ');
                if (pw) { roster.rows.push({ name: p.name, site: sn, window: personalSpan(pw) + ' (' + pw.windows.map(w => w.label).join(', ') + ')' }); continue; }
                roster.rows.push({ name: p.name, site: sn, window: ws.length ? windowText([ws.map(w => w[0]).sort()[0], ws.map(w => w[1]).sort().slice(-1)[0]]) : (info.school ? (cfgs.length ? 'Not scheduled' : 'No schedule set') : 'Off') });
            }
        }
        res.render('schedule', { days, siteNames: sites.map(s => s.name), assignment: asg, roster, rosterDay, isMgr: req.session.admin === 1 });
    }));

    app.get('/schedule/calendar', wrap(async (req, res) => {
        if (!req.session.userID) return res.redirect('/');
        const q = req.query || {};
        res.render('schedule_calendar', await monthView(getDb(), req.session, String(q.month || ''), String(q.date || '')));
    }));

    // A manager lets one account clock in at any time today.
    app.post('/admin/schedules/allow', wrap(async (req, res) => {
        if (!needAdmin(req, res)) return;
        const db = getDb(), id = parseInt((req.body || {}).employee_id, 10);
        if (!(await scope.canManage(db, req.session, id))) { flash(req, 'You can not change that account.', true); return res.redirect('/admin/schedules'); }
        const emp = await db.get('SELECT name FROM employees WHERE id = ?', [id]);
        await ensure(db);
        if ((req.body || {}).undo === '1') { await db.run('DELETE FROM app_settings WHERE key = ?', ['sched_allow_' + id]); flash(req, 'Removed today\'s exception for ' + emp.name + '.'); }
        else { await setVal(db, 'sched_allow_' + id, localParts().date, req.session.name); await audit(db, req.session, id, emp.name, 'SCHEDULE_ALLOW_TODAY', 'Allowed to clock in at any time today'); flash(req, emp.name + ' can clock in at any time today.'); }
        res.redirect('/admin/schedules');
    }));
}

module.exports = mount;
Object.assign(module.exports, { bellGroup, SLOTS, compressPeriods, periodOptionsFor, parsePeriods, periodWindows, personalWindows, getBell, saveBell, monthView, calendarPeople, ensureCalendar, calendarMap, dayInfo, upcoming, getAssignment, setAssignment, configsFor, KIND_NAMES, ensure, check, gate, getSiteConfig, saveSiteConfig, saveNoSchool, noSchoolDays, localParts, presetFor, PRESETS, DAYS });
