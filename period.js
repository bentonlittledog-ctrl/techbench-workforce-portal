// period.js - start a new pay period.
// "Closing" a period marks everyone's finished shifts up to a chosen date as archived. Nothing is deleted: archived shifts leave the
// dashboard totals (so hours and pay start again at zero) but stay in Past timecards, Print timecard, Edit timecards and the employee's
// "Archived pay periods". A shift that is still open (someone is clocked in), or that straddles the chosen date, is left in the new period.
// The last close can be undone. Only district administrators can do this.

const pad = n => String(n).padStart(2, '0');
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !isNaN(Date.parse(s + 'T00:00:00Z'));
const nextDay = s => { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1); return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) + ' 00:00:00'; };

async function ensure(db) {
    await db.exec(`CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_by TEXT DEFAULT '');
        CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT DEFAULT CURRENT_TIMESTAMP, actor_id INTEGER, actor_name TEXT, target_id INTEGER, target_name TEXT, action TEXT NOT NULL, details TEXT, reason TEXT);`);
    const cols = (await db.all('PRAGMA table_info(logs)')).map(c => c.name);
    if (!cols.includes('archived')) await db.run('ALTER TABLE logs ADD COLUMN archived INTEGER DEFAULT 0');
}

// Which unarchived punches finish on or before the end of `through` (YYYY-MM-DD, local time)?
async function idsToClose(db, through) {
    const end = nextDay(through);
    const rows = await db.all(`SELECT id, employee_id, action, datetime(timestamp, 'localtime') AS ts FROM logs
        WHERE COALESCE(archived, 0) = 0 ORDER BY employee_id ASC, timestamp ASC, id ASC`);
    const ids = [], people = new Set();
    for (let i = 0; i < rows.length; i++) {
        const a = rows[i], b = rows[i + 1];
        if (a.action === 'CLOCK_IN' && b && b.employee_id === a.employee_id && b.action === 'CLOCK_OUT') {
            if (b.ts < end) { ids.push(a.id, b.id); people.add(a.employee_id); }
            i++;
        } else if (a.action === 'CLOCK_IN') {
            // still clocked in (or followed by another clock-in): leave it in the new period
        } else if (a.ts < end) {
            ids.push(a.id);   // a stray clock-out with no clock-in
        }
    }
    return { ids, people: people.size };
}

async function setArchived(db, ids, value) {
    for (let i = 0; i < ids.length; i += 400) {
        const part = ids.slice(i, i + 400);
        await db.run('UPDATE logs SET archived = ? WHERE id IN (' + part.map(() => '?').join(',') + ')', [value, ...part]);
    }
}

async function lastClose(db) {
    const r = await db.get("SELECT value FROM app_settings WHERE key = 'period_last_close'");
    if (!r) return null;
    try { const j = JSON.parse(r.value); return j && Array.isArray(j.ids) ? j : null; } catch (e) { return null; }
}

function mount(app, getDb, wrap) {
    const district = (req, res, next) => (req.session && req.session.userID && req.session.admin === 1 && req.session.district === 1)
        ? next() : res.status(403).type('html').send('<p style="font-family:sans-serif;padding:24px">Only a district administrator can start a new pay period. <a href="/dashboard">Back</a></p>');

    app.post('/admin/period/close', district, wrap(async (req, res) => {
        const db = getDb(); await ensure(db);
        const through = String(req.body.through || '');
        if (!isDate(through)) { req.session.periodMsg = { bad: true, text: 'Pick the last day of the pay period that is ending.' }; return res.redirect('/dashboard'); }
        if (req.body.confirm !== 'yes') { req.session.periodMsg = { bad: true, text: 'Tick the box to confirm.' }; return res.redirect('/dashboard'); }
        const { ids, people } = await idsToClose(db, through);
        if (!ids.length) { req.session.periodMsg = { bad: true, text: 'There are no finished shifts up to ' + through + ' to close.' }; return res.redirect('/dashboard'); }
        await setArchived(db, ids, 1);
        const who = req.session.name || '';
        await db.run("INSERT OR REPLACE INTO app_settings (key, value, updated_at, updated_by) VALUES ('period_last_close', ?, CURRENT_TIMESTAMP, ?)",
            [JSON.stringify({ ids, through, at: new Date().toISOString(), by: who, people }), who]);
        await db.run('INSERT INTO audit_log (actor_id, actor_name, action, details) VALUES (?, ?, ?, ?)',
            [req.session.userID, who, 'PAY_PERIOD_CLOSED', 'Closed the pay period through ' + through + ': ' + ids.length + ' punches for ' + people + ' people archived']);
        req.session.periodMsg = { text: 'New pay period started. ' + people + ' people\'s shifts through ' + through + ' were archived; hours and pay now start from zero. They are still in Past timecards and Print timecard.' };
        res.redirect('/dashboard');
    }));

    app.post('/admin/period/undo', district, wrap(async (req, res) => {
        const db = getDb(); await ensure(db);
        const last = await lastClose(db);
        if (!last) { req.session.periodMsg = { bad: true, text: 'There is no pay period close to undo.' }; return res.redirect('/dashboard'); }
        await setArchived(db, last.ids, 0);
        await db.run("DELETE FROM app_settings WHERE key = 'period_last_close'");
        await db.run('INSERT INTO audit_log (actor_id, actor_name, action, details) VALUES (?, ?, ?, ?)',
            [req.session.userID, req.session.name || '', 'PAY_PERIOD_REOPENED', 'Undid the close through ' + last.through + ': ' + last.ids.length + ' punches restored']);
        req.session.periodMsg = { text: 'Undone. The pay period through ' + last.through + ' is open again.' };
        res.redirect('/dashboard');
    }));
}

// What the dashboard panel needs
async function panelInfo(db) {
    await ensure(db);
    const last = await lastClose(db);
    return last ? { through: last.through, by: last.by, at: last.at, count: last.ids.length } : null;
}

module.exports = { mount, idsToClose, panelInfo, isDate, nextDay };
