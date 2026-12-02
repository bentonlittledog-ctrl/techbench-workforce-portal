// signatures.js - every account saves a signature (drawn or typed) the first time they sign in after this update.
// It is kept as a small PNG image and printed on the Claimant Signature line of that person's payroll claim forms.
// Until it is saved, every page sends the person to the signature page (like the forced password change).
// People can redo it from My profile; a district administrator can clear one so the person has to sign again.

const MAX_BYTES = 150 * 1024, MAX_W = 1000, MAX_H = 400;
const PREFIX = 'data:image/png;base64,';

let ready = null;
async function ensure(db) {
    if (!ready) ready = db.exec(`CREATE TABLE IF NOT EXISTS employee_signature (employee_id INTEGER PRIMARY KEY, image TEXT NOT NULL, kind TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT DEFAULT CURRENT_TIMESTAMP, actor_id INTEGER, actor_name TEXT, target_id INTEGER, target_name TEXT, action TEXT NOT NULL, details TEXT, reason TEXT);`)
        .catch(e => { ready = null; throw e; });
    return ready;
}

// Accepts only a real, small PNG; returns the data URI or null.
function cleanImage(s) {
    s = String(s || '');
    if (!s.startsWith(PREFIX) || s.length > MAX_BYTES * 1.4) return null;
    const b64 = s.slice(PREFIX.length);
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
    const buf = Buffer.from(b64, 'base64');
    if (buf.length < 100 || buf.length > MAX_BYTES) return null;
    if (buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a || buf.toString('ascii', 12, 16) !== 'IHDR') return null;
    const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
    if (w < 20 || h < 10 || w > MAX_W || h > MAX_H) return null;
    return PREFIX + b64;
}

async function getImage(db, id) {
    await ensure(db);
    const r = await db.get('SELECT image FROM employee_signature WHERE employee_id = ?', [id]);
    return r ? r.image : null;
}

function force(getDb) {
    const open = p => p === '/profile/signature' || p === '/profile/password' || p === '/logout' || p === '/health' || p.startsWith('/status/');
    return async (req, res, next) => {
        try {
            if (!req.session || !req.session.userID || open(req.path) || req.session.sigOK === true) return next();
            const db = getDb(); await ensure(db);
            const r = await db.get('SELECT 1 AS x FROM employee_signature WHERE employee_id = ?', [req.session.userID]);
            if (r) { req.session.sigOK = true; return next(); }
            return res.redirect('/profile/signature?first=1');
        } catch (e) { next(e); }
    };
}

function mount(app, getDb, wrap) {
    app.get('/profile/signature', wrap(async (req, res) => {
        if (!req.session.userID) return res.redirect('/');
        const db = getDb(); await ensure(db);
        const has = !!(await db.get('SELECT 1 AS x FROM employee_signature WHERE employee_id = ?', [req.session.userID]));
        res.render('signature', { first: !has, has, error: null, name: req.session.name || '' });
    }));

    app.get('/profile/signature/image', wrap(async (req, res) => {
        if (!req.session.userID) return res.status(401).end();
        const img = await getImage(getDb(), req.session.userID);
        if (!img) return res.status(404).end();
        res.set({ 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store' }).send(Buffer.from(img.slice(PREFIX.length), 'base64'));
    }));

    app.post('/profile/signature', wrap(async (req, res) => {
        if (!req.session.userID) return res.redirect('/');
        const db = getDb(); await ensure(db);
        const b = req.body || {};
        const had = !!(await db.get('SELECT 1 AS x FROM employee_signature WHERE employee_id = ?', [req.session.userID]));
        const fail = msg => res.status(400).render('signature', { first: !had, has: had, error: msg, name: req.session.name || '' });
        if (b.confirm !== 'yes') return fail('Tick the box to confirm this is your signature.');
        const img = cleanImage(b.image);
        if (!img) return fail('That signature could not be saved. Draw or type it again.');
        const kind = b.kind === 'typed' ? 'typed' : 'drawn';
        await db.run('INSERT OR REPLACE INTO employee_signature (employee_id, image, kind, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)', [req.session.userID, img, kind]);
        await db.run('INSERT INTO audit_log (actor_id, actor_name, target_id, target_name, action, details, reason) VALUES (?,?,?,?,?,?,?)',
            [req.session.userID, req.session.name || '', req.session.userID, req.session.name || '', had ? 'SIGNATURE_CHANGED' : 'SIGNATURE_SAVED', (had ? 'Changed' : 'Saved') + ' their own signature (' + kind + ')', '']);
        req.session.sigOK = true;
        res.redirect(had ? '/profile' : '/dashboard');
    }));

    // A district administrator can clear someone's signature; they sign again at their next page load.
    app.post('/admin/accounts/signature-reset', wrap(async (req, res) => {
        if (!req.session.userID || req.session.admin !== 1 || req.session.district !== 1) return res.redirect('/dashboard');
        const db = getDb(); await ensure(db);
        const id = parseInt((req.body || {}).id, 10);
        const t = await db.get('SELECT id, name FROM employees WHERE id = ?', [id]);
        if (!t) return res.redirect('/admin/accounts');
        await db.run('DELETE FROM employee_signature WHERE employee_id = ?', [id]);
        await db.run('INSERT INTO audit_log (actor_id, actor_name, target_id, target_name, action, details, reason) VALUES (?,?,?,?,?,?,?)',
            [req.session.userID, req.session.name || '', t.id, t.name, 'SIGNATURE_RESET', 'Cleared the saved signature. They must sign again.', '']);
        if (t.id === req.session.userID) req.session.sigOK = false;
        res.redirect('/admin/accounts/edit?id=' + id);
    }));
}

module.exports = { mount, force, ensure, getImage, cleanImage };
