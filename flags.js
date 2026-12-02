// flags.js - flags shifts that run longer than the person's shift limit.
//
// A shift is flagged when it is longer than that person's shift limit (plus the 5-minute grace the portal already allows).
// It is NOT flagged when it was approved through an administrative channel:
//   * an overtime request a supervisor approved,
//   * a missed-hours request a supervisor approved,
//   * a shift a supervisor added, changed or completed by hand on Edit timecards (these are written to the audit log).
// The limit used is the person's limit today (their own, or the district default).

const TOLERANCE_MIN = 5;
const pad = n => String(n).padStart(2, '0');
const fmtDate = s => { const [y, m, d] = s.slice(0, 10).split('-').map(Number); return m + '/' + d + '/' + y; };
const fmtTime = s => { let h = parseInt(s.slice(11, 13), 10); const m = s.slice(14, 16); const ap = h >= 12 ? 'PM' : 'AM'; h = h % 12 || 12; return h + ':' + m + ' ' + ap; };   // same wording the audit log uses
const fmtStamp = s => fmtDate(s) + ' ' + fmtTime(s);
const human = min => { const h = Math.floor(min / 60), m = Math.round(min % 60); return h ? h + (h === 1 ? ' hour' : ' hours') + (m ? ' ' + m + ' minutes' : '') : m + ' minutes'; };
const utcMs = s => Date.parse(String(s).replace(' ', 'T') + 'Z');

async function safe(p, fallback) { try { return await p; } catch (e) { return fallback; } }

// shifts: [{ empId, inId, outId, inUtc, outUtc, inLocal, outLocal }]  ->  Map(outId -> { text, worked, limit, over })
async function flagsFor(db, shifts) {
    const out = new Map();
    if (!shifts || !shifts.length) return out;
    const limitFor = require('./autoclock').limitFor;
    const limits = new Map();
    for (const id of new Set(shifts.map(s => s.empId))) limits.set(id, await safe(limitFor(db, id), null));

    const candidates = shifts.filter(s => {
        const lim = limits.get(s.empId); if (lim == null) return false;
        const worked = (utcMs(s.outUtc) - utcMs(s.inUtc)) / 60000;
        return worked > lim * 60 + TOLERANCE_MIN;
    });
    if (!candidates.length) return out;

    const ids = [...new Set(candidates.map(s => s.empId))], marks = ids.map(() => '?').join(',');
    const ot = await safe(db.all("SELECT in_log_id, out_log_id FROM overtime_requests WHERE status = 'APPROVED' AND employee_id IN (" + marks + ')', ids), []);
    const otIds = new Set(); ot.forEach(r => { if (r.in_log_id) otIds.add('i' + r.in_log_id); if (r.out_log_id) otIds.add('o' + r.out_log_id); });
    const tr = await safe(db.all("SELECT employee_id, work_date, start_time, end_time FROM time_requests WHERE status = 'APPROVED' AND employee_id IN (" + marks + ')', ids), []);
    const trKeys = new Set(tr.map(r => r.employee_id + '|' + r.work_date + '|' + r.start_time + '|' + r.end_time));
    const au = await safe(db.all("SELECT target_id, details FROM audit_log WHERE action IN ('ADD_SHIFT','EDIT_SHIFT','COMPLETE_SHIFT') AND target_id IN (" + marks + ')', ids), []);
    const auBy = new Map(); au.forEach(r => { if (!auBy.has(r.target_id)) auBy.set(r.target_id, []); auBy.get(r.target_id).push(String(r.details || '')); });

    for (const s of candidates) {
        if (otIds.has('o' + s.outId) || otIds.has('i' + s.inId)) continue;
        if (trKeys.has(s.empId + '|' + s.inLocal.slice(0, 10) + '|' + s.inLocal.slice(11, 16) + '|' + s.outLocal.slice(11, 16))) continue;
        const span = fmtStamp(s.inLocal) + ' to ' + fmtTime(s.outLocal);
        const outAt = 'clock-out at ' + fmtStamp(s.outLocal), inAt = 'clock-in at ' + fmtStamp(s.inLocal);
        const hand = (auBy.get(s.empId) || []).some(d => d.includes(span) || d.includes(outAt) || d.includes(inAt));
        if (hand) continue;
        const lim = limits.get(s.empId), worked = Math.round((utcMs(s.outUtc) - utcMs(s.inUtc)) / 60000), over = Math.round(worked - lim * 60);
        out.set(s.outId, {
            worked: human(worked), limit: human(Math.round(lim * 60)), over: human(over),
            text: 'Flagged: violates the allocated time policy. Worked ' + human(worked) + ', limit ' + human(Math.round(lim * 60)) + ' (' + human(over) + ' over).'
        });
    }
    return out;
}

module.exports = { flagsFor, TOLERANCE_MIN };
