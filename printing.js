// printing.js - prints a completed timecard on the district's Miscellaneous Payroll Claim Form.
//
//   /timecards/print   preview the form for a date range; the Print button opens the browser's
//                      print window, where "Save as PDF" makes a PDF.
//
// Filled in automatically: printed name, work description, hourly rate, date, hours, amount, totals.
// Left blank for people to complete: claimant signature, address, approved by, date, and the
// Assistant Superintendent budget-code columns.
const fs = require('fs');
const path = require('path');
const { manageableAccounts, canManage } = require('./scope');

// The supervisor's signature image (assets/approver-signature.png) is stamped on the APPROVED BY line of every sheet, with the
// last business day (Mon-Fri) of the month the pay period ends in as the date. Remove the file to leave the line blank again.
let signatureUri = null;
try { signatureUri = 'data:image/png;base64,' + fs.readFileSync(path.join(__dirname, 'assets', 'approver-signature.png')).toString('base64'); } catch (e) { signatureUri = null; }
function lastBusinessDay(dateStr) {      // dateStr YYYY-MM-DD: any day in the month
    const [y, m] = dateStr.split('-').map(Number);
    const d = new Date(Date.UTC(y, m, 0));   // last day of that month
    while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() - 1);
    return (d.getUTCMonth() + 1) + '/' + d.getUTCDate() + '/' + d.getUTCFullYear();
}

// Short names used in the "Work-Describe" column. Anything not listed prints as stored.
const SITE_SHORT = {
    'Glacier High School': 'GHS',
    'Flathead High School': 'FHS',
    'Linderman Education Center': 'Linderman'
};
const PROGRAM_SHORT = {
    'Student Tech Work Bench': 'Student Tech Bench'
};

const ROWS_PER_SHEET = 10;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const pad = n => String(n).padStart(2, '0');
const esc = s => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const money = n => '$' + n.toFixed(2);
const fmtDate = s => { const [y, m, d] = s.slice(0, 10).split('-').map(Number); return m + '/' + d + '/' + y; };
const msBetween = (a, b) => Date.parse(b.replace(' ', 'T') + 'Z') - Date.parse(a.replace(' ', 'T') + 'Z');
const cents = n => Math.round(n * 100) / 100;

function describeFor(site, program) {
    if (!site && !program) return '';
    return [SITE_SHORT[site] || site || '', PROGRAM_SHORT[program] || program || ''].filter(Boolean).join(' ');
}

// Turn clock punches into completed shifts. Hours are rounded to 2 decimals first, and the
// amount is worked out from those hours, so every printed row can be checked by hand.
function buildShifts(logs, rate) {
    const shifts = [];
    for (let i = 0; i < logs.length; i++) {
        if (logs[i].action === 'CLOCK_IN' && logs[i + 1] && logs[i + 1].action === 'CLOCK_OUT') {
            const hours = cents(msBetween(logs[i].timestamp, logs[i + 1].timestamp) / 3600000);
            shifts.push({ date: fmtDate(logs[i].local), hours, amount: cents(hours * rate),
                inId: logs[i].id, outId: logs[i + 1].id, inUtc: logs[i].timestamp, outUtc: logs[i + 1].timestamp, inLocal: logs[i].local, outLocal: logs[i + 1].local });
            i++;
        }
    }
    return shifts;
}

const CSS = `
@page { size: letter landscape; margin: 0.3in; }
* { box-sizing: border-box; }
body { font-family: Arial, Helvetica, sans-serif; color: #000; background: #fff; margin: 0; }
.controls { background: #0d1624; color: #c6d0e0; padding: 14px 20px; font: 14px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
.controls a { color: #9fb0cc; text-decoration: none; }
.controls a:hover { color: #fff; }
.controls form { display: flex; flex-wrap: wrap; gap: 10px 14px; align-items: flex-end; }
.controls label { display: block; font-size: 12px; color: #8fa0ba; margin-bottom: 3px; }
.controls .f { display: flex; flex-direction: column; }
.controls input, .controls select { padding: 8px 10px; font-size: 14px; background: #16233a; color: #fff; border: 1px solid #2a3b5a; border-radius: 6px; color-scheme: dark; min-height: 36px; }
.controls button { padding: 9px 16px; font-size: 14px; cursor: pointer; border-radius: 6px; border: 1px solid #2a3b5a; background: #16233a; color: #fff; min-height: 36px; }
.controls button.go { background: #2a5bff; border-color: #2a5bff; font-weight: 500; }
.controls a.allbtn { padding: 9px 16px; font-size: 14px; border-radius: 6px; border: 1px solid #2a5bff; color: #fff; min-height: 36px; display: inline-flex; align-items: center; }
.controls .hint { font-size: 12px; color: #8fa0ba; margin-top: 10px; }
.sheet { width: 10.3in; margin: 0 auto; padding: 8px 0; page-break-after: always; }
.sheet:last-child { page-break-after: auto; }
table { border-collapse: collapse; }
.head { width: 100%; }
.head td { vertical-align: top; }
.title { font-size: 17px; font-weight: bold; text-align: center; line-height: 1.25; }
.district { font-size: 12.5px; text-align: center; line-height: 1.5; margin-top: 8px; }
.cert { font-size: 11.5px; margin-bottom: 0; }
.lines { width: 100%; font-size: 14px; }
.lines td { padding: 0.27in 0 0; vertical-align: bottom; white-space: nowrap; }
.lines td:first-child { padding-right: 10px; }
.lines td.fill { width: 100%; border-bottom: 1px solid #000; padding-left: 8px; font-size: 15px; }
.lines td.sm { width: 1.1in; font-size: 14px; border-bottom: 1px solid #000; }
.lines tr.appr td { padding-top: 0.04in; }
.lines img.sig { height: 0.42in; max-width: 3.4in; object-fit: contain; object-position: left bottom; vertical-align: bottom; margin-bottom: -3px; }
.lines td.lbl { text-align: center; font-size: 12px; padding-top: 2px; }
.law { font-size: 8.5px; line-height: 1.5; margin: 6px 0 4px; }
.law td { vertical-align: top; padding: 0 6px 0 0; }
.grid { width: 100%; table-layout: fixed; border: 2px solid #000; }
.grid th, .grid td { border: 1px solid #000; text-align: center; padding: 1px 3px; font-size: 11px; overflow: hidden; }
.grid th { font-size: 11.5px; height: 0.3in; }
.grid td.big { height: 0.35in; }
.grid td.half { height: 0.175in; }
.grid td.left { text-align: left; padding-left: 5px; }
.grid th.sup { font-weight: normal; font-size: 10px; text-align: left; padding-left: 4px; height: 0.2in; }
.grid td.nob { border: none; }
.grid td.tot { height: 0.2in; font-weight: bold; font-size: 11px; }
.grid td.totlbl { font-weight: bold; font-style: italic; font-size: 12px; }
.foot { width: 100%; font-size: 8.5px; margin-top: 3px; }
.foot td { padding: 0; }
@media print { .controls, .fix { display: none; } .sheet { padding: 0; } }
.controls .msgline { background: #16233a; border: 1px solid #2a3b5a; border-left: 3px solid #2a5bff; border-radius: 6px; padding: 9px 12px; margin: 10px 0 0; font-size: 13px; }
.controls a.fixbtn { padding: 9px 16px; font-size: 14px; border-radius: 6px; border: 1px solid #d9822b; background: #3a2610; color: #ffd9a8; min-height: 36px; display: inline-flex; align-items: center; }
.fix { width: 10.3in; max-width: 100%; margin: 18px auto; font: 14px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
.fix table { width: 100%; background: #fff; border: 1px solid #c9d1de; }
.fix th, .fix td { border: 1px solid #dde3ee; padding: 7px 10px; text-align: left; }
.fix th { background: #f1f4f9; font-size: 12px; text-transform: uppercase; letter-spacing: .03em; color: #4a5568; }
.fix td.num { text-align: right; font-variant-numeric: tabular-nums; }
.fix tr.bad td { background: #fff3e6; }
.fix input[type=datetime-local] { font: inherit; padding: 5px 7px; border: 1px solid #b8c2d4; border-radius: 5px; background: #fff; color: #000; }
.fix tr.bad input { border-color: #d9822b; }
.fix .flag { font-size: 12px; color: #a34f00; font-weight: 600; }
.fix .bar { display: flex; gap: 10px; margin-top: 12px; }
.fix button, .fix a.cancel { padding: 9px 18px; font-size: 14px; border-radius: 6px; border: 1px solid #2a5bff; background: #2a5bff; color: #fff; cursor: pointer; text-decoration: none; display: inline-block; }
.fix a.cancel { background: #fff; color: #2a5bff; }
`;

function sheetHtml(sheet, ctx) {
    const rows = [];
    for (let i = 0; i < ROWS_PER_SHEET; i++) {
        const s = sheet.rows[i];
        rows.push(
            '<tr>' +
            '<td class="big" rowspan="2">' + (s ? esc(ctx.describe) : '') + '</td>' +
            '<td class="big" rowspan="2">' + (s ? money(ctx.rate) : '') + '</td>' +
            '<td class="big" rowspan="2">' + (s ? esc(s.date) : '') + '</td>' +
            '<td class="big" rowspan="2">' + (s ? s.hours.toFixed(2) : '') + '</td>' +
            '<td class="big" rowspan="2">' + (s ? money(s.amount) : '') + '</td>' +
            '<td class="half">&nbsp;</td><td class="half">&nbsp;</td><td class="half">&nbsp;</td></tr>' +
            '<tr><td class="half">&nbsp;</td><td class="half">&nbsp;</td><td class="half">&nbsp;</td></tr>'
        );
    }
    const multi = ctx.totalPages > 1;
    return `
<div class="sheet">
  <table class="head"><tr>
    <td style="width:3.6in; padding-right:0.3in;">
      <div class="title">MISCELLANEOUS<br>PAYROLL CLAIM FORM</div>
      <div class="district">KALISPELL SCHOOL DISTRICT NO. 5<br>233 First Avenue East<br>Kalispell, MT&nbsp; 59901<br>(406) 751-3441</div>
    </td>
    <td>
      <div class="cert">I certify that this claim is correct and just in all respects and that payment has not been received.</div>
      <table class="lines">
        <tr class="appr"><td>Claimant Signature</td><td class="fill" colspan="3">${ctx.claimantSig ? '<img class="sig" src="' + ctx.claimantSig + '" alt="">' : '&nbsp;'}</td></tr>
        <tr><td>Printed Name</td><td class="fill" colspan="3">${esc(ctx.name)}</td></tr>
        <tr><td>Address</td><td class="fill" colspan="3">&nbsp;</td></tr>
        <tr class="appr"><td>APPROVED BY:</td><td class="fill">${signatureUri ? '<img class="sig" src="' + signatureUri + '" alt="">' : '&nbsp;'}</td><td style="width:0.2in"></td><td class="sm" style="text-align:center">${signatureUri && ctx.to ? esc(lastBusinessDay(ctx.to)) : '&nbsp;'}</td></tr>
        <tr><td></td><td class="lbl">Supervisor</td><td></td><td class="lbl">Date</td></tr>
      </table>
    </td>
  </tr></table>

  <table class="law">
    <tr><td colspan="2">Section 20-9-207 Montana Code Annotated states:</td></tr>
    <tr><td style="width:0.3in">(1)</td><td>The expenditure of district moneys, other than employee contract payments may be authorized when:</td></tr>
    <tr><td>a.</td><td>Payee signed claims, wherein the payee attests to the accuracy of the claim and that the claimant has not received the claim amount, or:</td></tr>
    <tr><td>b.</td><td>The payee has provided the District with an invoice or other document identifying the quantity and the total cost per item on the invoice.</td></tr>
    <tr><td>(2)</td><td>The intention of this section is to provide sufficient documentation for each expenditure of District moneys.</td></tr>
  </table>

  <table class="grid">
    <colgroup>
      <col style="width:19%"><col style="width:8%"><col style="width:9.5%"><col style="width:8%"><col style="width:10.5%">
      <col style="width:17%"><col style="width:19%"><col style="width:9%">
    </colgroup>
    <thead>
      <tr>
        <th rowspan="2">Work-Describe</th><th rowspan="2">Hourly<br>Rate</th><th rowspan="2">Date</th>
        <th rowspan="2">HOURS</th><th rowspan="2">AMOUNT</th>
        <th class="sup" colspan="3">Assistant Superintendent Review Budget Codes &ndash;</th>
      </tr>
      <tr><th>Account Code</th><th>Code Description</th><th>Amount</th></tr>
    </thead>
    <tbody>
      ${rows.join('\n')}
      <tr>
        <td class="nob" colspan="3" rowspan="2"></td>
        <td class="tot">${sheet.rows.length ? sheet.hours.toFixed(2) : '&nbsp;'}</td>
        <td class="tot" rowspan="2">${sheet.rows.length ? money(sheet.amount) : '&nbsp;'}</td>
        <td colspan="2" rowspan="2">&nbsp;</td><td rowspan="2">&nbsp;</td>
      </tr>
      <tr><td class="totlbl">TOTAL</td></tr>
    </tbody>
  </table>
  <table class="foot"><tr>
    <td>${multi ? 'Sheet ' + sheet.number + ' of ' + ctx.totalPages + ' &nbsp;|&nbsp; ' + esc(ctx.rangeLabel) + ' &nbsp;|&nbsp; All sheets: ' +
        ctx.allHours.toFixed(2) + ' hrs, ' + money(ctx.allAmount) : esc(ctx.rangeLabel)}</td>
    <td style="text-align:right">Rev 5/04/16</td>
  </tr></table>
</div>`;
}

// The sheet HTML for one person (one or more pages)
function sheetsFor(ctx) {
    const sheets = [];
    const pages = Math.max(1, Math.ceil(ctx.shifts.length / ROWS_PER_SHEET));
    for (let p = 0; p < pages; p++) {
        const rows = ctx.shifts.slice(p * ROWS_PER_SHEET, (p + 1) * ROWS_PER_SHEET);
        sheets.push({
            number: p + 1,
            rows,
            hours: cents(rows.reduce((t, r) => t + r.hours, 0)),
            amount: cents(rows.reduce((t, r) => t + r.amount, 0))
        });
    }
    const full = Object.assign({}, ctx, {
        totalPages: pages,
        allHours: cents(ctx.shifts.reduce((t, r) => t + r.hours, 0)),
        allAmount: cents(ctx.shifts.reduce((t, r) => t + r.amount, 0))
    });
    return sheets.map(s => sheetHtml(s, full)).join('\n');
}

// Build the complete page (controls + one or more sheets)
function pageHtml(ctx) {
    const people = ctx.people.length
        ? '<label for="employeeId">Employee</label><select id="employeeId" name="employeeId">' +
          ctx.people.map(p => '<option value="' + p.id + '"' + (p.id === ctx.empId ? ' selected' : '') + '>' + esc(p.name) + '</option>').join('') +
          '</select>'
        : '';

    return '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">' +
        '<meta name="viewport" content="width=device-width, initial-scale=1.0">' +
        '<title>Payroll Claim Form - ' + esc(ctx.name) + '</title><style>' + CSS + '</style></head><body>' +
        '<div class="controls">' +
        '<a href="/dashboard">&larr; Back to dashboard</a>' +
        '<form action="/timecards/print" method="GET" style="margin-top:10px;">' +
        (people ? '<div class="f">' + people + '</div>' : '') +
        '<div class="f"><label for="from">From</label><input type="date" id="from" name="from" value="' + esc(ctx.from) + '"></div>' +
        '<div class="f"><label for="to">To</label><input type="date" id="to" name="to" value="' + esc(ctx.to) + '"></div>' +
        '<div class="f"><label for="describe">Work description</label><input type="text" id="describe" name="describe" maxlength="80" value="' + esc(ctx.describe) + '" style="width:210px;"></div>' +
        '<button type="submit">Update</button>' +
        '<button type="button" class="go" onclick="window.print()">Print / Save as PDF</button>' +
        (ctx.canFix && ctx.issues > 0 && !ctx.fix ? '<a class="fixbtn" href="' + esc(ctx.fixUrl) + '">Address issues (' + ctx.issues + ')</a>' : '') +
        (ctx.canAll ? '<a class="allbtn" href="/timecards/print/all?from=' + esc(ctx.from) + '&to=' + esc(ctx.to) + '">Print all student timecards</a>' : '') +
        '</form>' +
        (ctx.message ? '<div class="msgline" role="status">' + esc(ctx.message) + '</div>' : '') +
        '<div class="hint">In the print window, choose <strong>Save as PDF</strong> as the destination to make a PDF. The address stays blank to be filled in by hand' + (signatureUri ? '. The claimant signature (from the person\'s saved signature), the supervisor signature and the approval date are filled in automatically.' : ', along with the approval line.') + '</div>' +
        '</div>' +
        (ctx.fix ? fixHtml(ctx) : sheetsFor(ctx)) +
        '</body></html>';
}

// "Address issues": the pay sheet as an editable spreadsheet. Changed rows are saved and written to the audit log automatically.
function fixHtml(ctx) {
    const toInput = s => esc(String(s).slice(0, 16).replace(' ', 'T'));
    const rows = ctx.shifts.map((sh, i) => {
        const f = ctx.flags && ctx.flags[sh.outId];
        return '<tr class="' + (f ? 'bad' : '') + '" data-i="' + i + '">' +
            '<td>' + esc(sh.date) + '</td>' +
            '<td><input type="datetime-local" name="rows[' + i + '][start]" value="' + toInput(sh.inLocal) + '" required>' +
              '<input type="hidden" name="rows[' + i + '][inId]" value="' + sh.inId + '"><input type="hidden" name="rows[' + i + '][outId]" value="' + sh.outId + '"></td>' +
            '<td><input type="datetime-local" name="rows[' + i + '][end]" value="' + toInput(sh.outLocal) + '" required></td>' +
            '<td class="num h">' + sh.hours.toFixed(2) + '</td><td class="num a">' + money(sh.amount) + '</td>' +
            '<td>' + (f ? '<span class="flag">' + esc(f.over) + ' over the ' + esc(f.limit) + ' limit</span>' : '') + '</td></tr>';
    }).join('');
    return '<div class="fix"><form action="/admin/shifts/fix" method="POST">' +
        '<input type="hidden" name="employeeId" value="' + ctx.empId + '"><input type="hidden" name="from" value="' + esc(ctx.from) + '"><input type="hidden" name="to" value="' + esc(ctx.to) + '">' +
        '<input type="hidden" name="describe" value="' + esc(ctx.describe) + '">' +
        '<table><thead><tr><th>Date</th><th>Clock in</th><th>Clock out</th><th class="num">Hours</th><th class="num">Amount</th><th></th></tr></thead><tbody>' + rows + '</tbody></table>' +
        '<div class="bar"><button type="submit">Save changes</button><a class="cancel" href="' + esc(ctx.backUrl) + '">Cancel</a></div></form>' +
        '<script>(function(){var rate=' + Number(ctx.rate || 0) + ';document.querySelectorAll(".fix tbody tr").forEach(function(tr){var i=tr.querySelectorAll("input[type=datetime-local]");function u(){var a=Date.parse(i[0].value),b=Date.parse(i[1].value);if(!(b>a)){tr.querySelector(".h").textContent="-";tr.querySelector(".a").textContent="-";return}var h=Math.round((b-a)/36000)/100;tr.querySelector(".h").textContent=h.toFixed(2);tr.querySelector(".a").textContent="$"+(Math.round(h*rate*100)/100).toFixed(2)}i[0].oninput=u;i[1].oninput=u})})();</script></div>';
}

// "Work-Describe" text: the person's school and assignment
async function describeOf(db, empId) {
    let place = await db.get(
        'SELECT s.name AS site, p.name AS program FROM memberships m JOIN sites s ON s.id = m.site_id JOIN programs p ON p.id = m.program_id WHERE m.employee_id = ? ORDER BY m.id LIMIT 1',
        [empId]
    );
    if (!place) {
        place = await db.get(
            'SELECT s.name AS site, p.name AS program FROM scopes sc JOIN sites s ON s.id = sc.site_id LEFT JOIN programs p ON p.id = sc.program_id WHERE sc.employee_id = ? ORDER BY sc.id LIMIT 1',
            [empId]
        );
    }
    return place ? describeFor(place.site, place.program) : '';
}

async function shiftsFor(db, empId, rate, from, to) {
    const logs = await db.all(`
        SELECT id, action, timestamp, datetime(timestamp, 'localtime') AS local
        FROM logs
        WHERE employee_id = ?
          AND datetime(timestamp, 'localtime') >= ?
          AND datetime(timestamp, 'localtime') < datetime(?, '+1 day')
        ORDER BY timestamp ASC, id ASC
    `, [empId, from + ' 00:00:00', to + ' 00:00:00']);
    return buildShifts(logs, rate);
}

function monthRange(q) {
    const now = new Date();
    const first = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-01';
    const last = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate());
    let from = DATE_RE.test(q.from || '') ? q.from : first;
    let to = DATE_RE.test(q.to || '') ? q.to : last;
    if (to < from) { const t = from; from = to; to = t; }
    return { from, to };
}

// Who "all student timecards" covers: employee accounts (no supervisor/administrator role) the person may see,
// never the student managers (Benton Little Dog, Enzo Virdurri) even if one of them has an employee account.
const EXCLUDED = /^(benton\s+little\s*dog|enzo\s+vird\w*)$/i;
const isStudentPerson = p => !p.is_admin && !p.is_district && !EXCLUDED.test(String(p.name || '').trim());

function mount(app, getDb, wrap) {
    app.get('/timecards/print', wrap(async (req, res) => {
        if (!req.session.userID) return res.redirect('/');
        const db = getDb();

        // Who can be printed: yourself, plus anyone an admin manages
        let people = [];
        let empId = req.session.userID;
        if (req.session.admin === 1) {
            people = await manageableAccounts(db, req.session);
            if (!people.some(p => p.id === req.session.userID)) {
                const me = await db.get('SELECT id, name FROM employees WHERE id = ?', [req.session.userID]);
                if (me) people.push(me);
            }
            if (req.sup && !req.sup.can('pay_view')) people = people.filter(p => p.id === req.session.userID);   // pay claims show rates, so only your own
            people.sort((a, b) => a.name.localeCompare(b.name));
            const wanted = parseInt(req.query.employeeId, 10);
            if (people.some(p => p.id === wanted)) empId = wanted;
        }

        const emp = await db.get('SELECT id, name, hourly_rate FROM employees WHERE id = ?', [empId]);
        if (!emp) return res.redirect('/dashboard');

        const { from, to } = monthRange(req.query);
        const describe = String(req.query.describe || '').trim().slice(0, 80) || await describeOf(db, empId);

        const shifts = await shiftsFor(db, empId, emp.hourly_rate, from, to);
        const canFix = req.session.admin === 1 && (!req.sup || req.sup.can('timecards_edit')) && empId !== req.session.userID && await canManage(db, req.session, empId);
        let flags = {};
        if (canFix && shifts.length) {
            const fm = await require('./flags').flagsFor(db, shifts.map(x => ({ empId, inId: x.inId, outId: x.outId, inUtc: x.inUtc, outUtc: x.outUtc, inLocal: x.inLocal, outLocal: x.outLocal }))).catch(() => new Map());
            fm.forEach((v, k) => { flags[k] = v; });
        }
        const q = '?employeeId=' + empId + '&from=' + from + '&to=' + to + (describe ? '&describe=' + encodeURIComponent(describe) : '');
        const message = req.session.printMsg || null; delete req.session.printMsg;
        res.send(pageHtml({
            people, empId, name: emp.name, rate: emp.hourly_rate, describe, from, to,
            canFix, flags, issues: Object.keys(flags).length, fix: canFix && req.query.fix === '1', message,
            fixUrl: '/timecards/print' + q + '&fix=1', backUrl: '/timecards/print' + q,
            claimantSig: await require('./signatures').getImage(db, empId).catch(() => null),
            canAll: req.session.admin === 1 && (!req.sup || req.sup.can('pay_view')),
            rangeLabel: 'Pay period: ' + fmtDate(from) + ' - ' + fmtDate(to),
            shifts
        }));
    }));

    // Every student's timecard for the pay period in one print run
    app.get('/timecards/print/all', wrap(async (req, res) => {
        if (!req.session.userID) return res.redirect('/');
        if (req.session.admin !== 1 || (req.sup && !req.sup.can('pay_view'))) return res.redirect('/timecards/print');
        const db = getDb();
        const { from, to } = monthRange(req.query);
        const skipEmpty = req.query.skipEmpty !== '0';

        const everyone = (await manageableAccounts(db, req.session)).filter(isStudentPerson);
        const sheets = [], printed = [], skipped = [];
        for (const p of everyone) {
            const emp = await db.get('SELECT id, name, hourly_rate FROM employees WHERE id = ?', [p.id]);
            if (!emp) continue;
            const shifts = await shiftsFor(db, emp.id, emp.hourly_rate, from, to);
            if (!shifts.length && skipEmpty) { skipped.push(emp.name); continue; }
            printed.push(emp.name);
            sheets.push(sheetsFor({
                name: emp.name, rate: emp.hourly_rate, describe: await describeOf(db, emp.id), from, to,
                claimantSig: await require('./signatures').getImage(db, emp.id).catch(() => null),
                rangeLabel: 'Pay period: ' + fmtDate(from) + ' - ' + fmtDate(to), shifts
            }));
        }
        res.send(allPageHtml({ from, to, skipEmpty, sheets, printed, skipped }));
    }));
}

function allPageHtml(c) {
    return '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">' +
        '<title>Payroll Claim Forms - all students</title><style>' + CSS + '</style></head><body>' +
        '<div class="controls"><a href="/timecards/print?from=' + esc(c.from) + '&to=' + esc(c.to) + '">&larr; Back to one timecard</a>' +
        '<form action="/timecards/print/all" method="GET" style="margin-top:10px;">' +
        '<div class="f"><label for="from">From</label><input type="date" id="from" name="from" value="' + esc(c.from) + '"></div>' +
        '<div class="f"><label for="to">To</label><input type="date" id="to" name="to" value="' + esc(c.to) + '"></div>' +
        '<div class="f"><label for="skipEmpty">People with no hours</label><select id="skipEmpty" name="skipEmpty"><option value="1"' + (c.skipEmpty ? ' selected' : '') + '>Leave out</option><option value="0"' + (c.skipEmpty ? '' : ' selected') + '>Print a blank form</option></select></div>' +
        '<button type="submit">Update</button>' +
        '<button type="button" class="go" onclick="window.print()">Print / Save as PDF</button></form>' +
        '<div class="hint">' + c.printed.length + ' student timecard' + (c.printed.length === 1 ? '' : 's') + ': ' + esc(c.printed.join(', ') || 'none') +
        (c.skipped.length ? ' &nbsp;|&nbsp; left out (no hours): ' + esc(c.skipped.join(', ')) : '') +
        '. Accounts with a supervisor or administrator role (including the student managers) are not included. In the print window, choose <strong>Save as PDF</strong> to make one PDF with every form.</div></div>' +
        c.sheets.join('\n') + (c.sheets.length ? '' : '<p style="font:15px system-ui;padding:24px">No student timecards have hours in this date range.</p>') +
        '</body></html>';
}

module.exports = { mount, pageHtml, buildShifts, describeFor, lastBusinessDay };
