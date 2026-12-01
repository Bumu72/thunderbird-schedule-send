const assert = require('assert');
const T = require(require('path').resolve(__dirname, '..', '..', 'shared', 'time.js'));
const at = (h, m = 0, d = 19) => new Date(2026, 10, d, h, m, 0, 0);
const fmt = d => d.toString().slice(0, 24);
const rnd = v => () => v;
let n = 0;
const check = (name, cond) => { assert.ok(cond, name); n++; };

// Today, early morning: window 10:00-10:30
for (const r of [0, 0.5, 0.9999]) {
  const t = T.today(at(7, 15), rnd(r));
  check(`today early r=${r} ${fmt(t)}`, t >= at(10) && t < at(10, 30));
}
// Today at 10:10 -> remaining window from 10:12 to 10:30
for (const r of [0, 0.9999]) {
  const t = T.today(at(10, 10), rnd(r));
  check(`today 10:10 r=${r} ${fmt(t)}`, t >= at(10, 12) && t < at(10, 30));
}
// Today at 10:29 -> past -> current hour (10) + 2 = 12:00-12:30
{ const t = T.today(at(10, 29), rnd(0.5)); check(`today 10:29 ${fmt(t)}`, t >= at(12) && t < at(12, 30)); }
// Today at 14:47 -> 16:00-16:30
for (const r of [0, 0.9999]) { const t = T.today(at(14, 47), rnd(r)); check(`today 14:47 ${fmt(t)}`, t >= at(16) && t < at(16, 30)); }
// Today at 22:40 -> 00:00-00:30 next day
{ const t = T.today(at(22, 40), rnd(0.1)); check(`today 22:40 ${fmt(t)}`, t >= at(0, 0, 20) && t < at(0, 30, 20)); }
// Tomorrow
for (const r of [0, 0.9999]) { const t = T.tomorrow(at(23, 50), rnd(r)); check(`tomorrow ${fmt(t)}`, t >= at(10, 0, 20) && t < at(10, 30, 20)); }
// Tomorrow at month end
{ const t = T.tomorrow(new Date(2026, 10, 30, 9), rnd(0)); check(`tomorrow month end ${fmt(t)}`, t.getMonth() === 11 && t.getDate() === 1 && t.getHours() === 10); }
// Picked exact
{ const t = T.picked('2026-12-03', '14:45', false); check('picked exact', +t === +new Date(2026, 11, 3, 14, 45)); }
// Picked randomized
for (const r of [0, 0.9999]) { const t = T.picked('2026-12-03', '09:00', true, rnd(r), at(8)); check(`picked random ${fmt(t)}`, t >= new Date(2026, 11, 3, 9) && t < new Date(2026, 11, 3, 9, 30)); }
// Picked randomized, window partly passed (now 10:10, picked 10:00 today) -> 10:12..10:30
{ const t = T.picked('2026-11-19', '10:00', true, rnd(0), at(10, 10)); check(`picked partly past ${fmt(t)}`, t >= at(10, 12) && t < at(10, 30)); }
// Picked fully past -> returns start (caller rejects)
{ const t = T.picked('2026-11-19', '08:00', true, rnd(0.5), at(10, 10)); check('picked past', +t === +at(8) && !T.isFarEnoughAhead(t, at(10, 10))); }
// Bad input
check('picked invalid', T.picked('', '10:00', true) === null);
// Formatting
check('toDateInput', T.toDateInput(at(9, 0, 5)) === '2026-11-05');
// Email Date header (written into scheduled drafts)
{
  const ms = +at(10, 17) + 42 * 1000 + 999;
  const header = T.mailDate(ms);
  check(`mailDate format ${header}`, /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{1,2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d\d:\d\d:\d\d [+-]\d{4}$/.test(header));
  check('mailDate is the same moment, to the second', Date.parse(header) === ms - 999);
}
console.log(`all ${n} checks passed`);
console.log('sample formatWhen:', T.formatWhen(at(10, 14), at(8)), '|', T.formatWhen(at(10, 22, 20), at(8)), '|', T.formatWhen(at(10, 5, 24), at(8)));

// parseTime
const P = s => JSON.stringify(T.parseTime(s));
const cases = {
  "14:30": {hour:14,minute:30}, "14.30": {hour:14,minute:30}, "1430": {hour:14,minute:30}, "930": {hour:9,minute:30},
  "9": {hour:9,minute:0}, "2pm": {hour:14,minute:0}, "2:30 pm": {hour:14,minute:30}, "2:30 P.M.": {hour:14,minute:30},
  "12am": {hour:0,minute:0}, "12pm": {hour:12,minute:0}, "10:00 AM": {hour:10,minute:0}, "0:05": {hour:0,minute:5},
  "23:59": {hour:23,minute:59}, " 7h15 ": {hour:7,minute:15},
};
for (const [input, want] of Object.entries(cases)) {
  assert.strictEqual(P(input), JSON.stringify(want), `parseTime(${JSON.stringify(input)}) = ${P(input)}`);
}
for (const bad of ["", "24:00", "13pm", "10:60", "abc", "10:5", "0am"]) {
  assert.strictEqual(T.parseTime(bad), null, `parseTime(${JSON.stringify(bad)}) should be null`);
}
// formatting helpers
assert.strictEqual(T.toTimeValue(9, 5), "09:05");
console.log("parseTime + helpers ok;", "formatHM(14,30):", T.formatHM(14, 30), "| formatDayDate:", T.formatDayDate(new Date(2026, 10, 20), new Date(2026, 10, 19)), "| firstDayOfWeek:", T.firstDayOfWeek(), T.firstDayOfWeek("en-US"), T.firstDayOfWeek("en-GB"), T.firstDayOfWeek("de-DE"));

// windows + date formats
{
  const w = T.todayWindow(at(7, 15));
  assert.ok(!w.later && !w.trimmed && +w.start === +at(10) && +w.end === +at(10, 30), 'morning window');
  const w2 = T.todayWindow(at(10, 10));
  assert.ok(!w2.later && w2.trimmed && +w2.start === +at(10, 12), 'trimmed window');
  const w3 = T.todayWindow(at(14, 47));
  assert.ok(w3.later && +w3.start === +at(16) && +w3.end === +at(16, 30), 'later window');
  const tw = T.tomorrowWindow(at(23, 0));
  assert.ok(+tw.start === +at(10, 0, 20), 'tomorrow window');
}
{
  const d = new Date(2026, 10, 20), now = new Date(2026, 10, 19), next = new Date(2027, 0, 5);
  const out = Object.fromEntries(T.DATE_FORMATS.map(f => [f, T.formatDayDate(d, now, f)]));
  console.log('formats:', JSON.stringify(out));
  assert.strictEqual(out['dd.mm.yyyy'], 'Fri 20.11.2026');
  assert.strictEqual(out['dd/mm/yyyy'], 'Fri 20/11/2026');
  assert.strictEqual(out['mm/dd/yyyy'], 'Fri 11/20/2026');
  assert.strictEqual(out['yyyy-mm-dd'], 'Fri 2026-11-20');
  assert.strictEqual(out['d-mon'], 'Fri 20 Nov');
  assert.strictEqual(out['mon-d'], 'Fri, Nov 20');
  assert.strictEqual(T.formatDayDate(next, now, 'd-mon'), 'Tue 5 Jan 2027', 'other year adds year');
  T.setDateFormat('dd.mm.yyyy');
  assert.strictEqual(T.formatWhen(new Date(2026, 10, 24, 10, 5), now).startsWith('Tue 24.11.2026, '), true, 'formatWhen uses the format');
  T.setDateFormat('bogus'); assert.strictEqual(T.getDateFormat(), 'mon-d', 'en-US default');
  assert.strictEqual(T.formatDayDate(d, now), 'Fri, Nov 20');
}
console.log('windows + formats ok');
