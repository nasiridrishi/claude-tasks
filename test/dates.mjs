// Checks for the day words on due dates ("Yesterday", "Today", "Tomorrow") and the order of the list groups.
// Needs no server: run with "node test/dates.mjs". "npm test" runs it first.
import { readFileSync } from 'node:fs';
import { today } from '../src/util.js';

const failed = [];
let passed = 0;
function check(name, got, want) {
  if (JSON.stringify(got) === JSON.stringify(want)) passed++;
  else failed.push(name + ': got ' + JSON.stringify(got) + ', wanted ' + JSON.stringify(want));
}

// 1. The server's day follows the configured time zone, so it turns over at local midnight, not at UTC midnight.
const realNow = Date.now;
function dayAt(iso, zone) {
  Date.now = () => new Date(iso).getTime();
  try { return today({ TIMEZONE: zone }); } finally { Date.now = realNow; }
}
// Asia/Colombo is UTC+05:30, so its midnight is 18:30 UTC.
check('one second before midnight in Colombo', dayAt('2026-12-14T18:29:59Z', 'Asia/Colombo'), '2026-12-14');
check('midnight in Colombo', dayAt('2026-12-14T18:30:00Z', 'Asia/Colombo'), '2026-12-15');
check('UTC midnight does not turn the day in Colombo', [dayAt('2026-12-14T23:59:59Z', 'Asia/Colombo'), dayAt('2026-12-15T00:00:00Z', 'Asia/Colombo')], ['2026-12-15', '2026-12-15']);
// America/New_York is UTC-05:00 in December, so its midnight is 05:00 UTC.
check('one second before midnight in New York', dayAt('2026-12-15T04:59:59Z', 'America/New_York'), '2026-12-14');
check('midnight in New York', dayAt('2026-12-15T05:00:00Z', 'America/New_York'), '2026-12-15');
check('no zone set means UTC', [dayAt('2026-12-14T23:59:59Z'), dayAt('2026-12-15T00:00:00Z')], ['2026-12-14', '2026-12-15']);

// 2. The page's own helpers, taken from the page source between its markers.
const page = readFileSync(new URL('../src/app.html', import.meta.url), 'utf8');
function between(name) {
  const a = page.indexOf('// ' + name + ':start'), b = page.indexOf('// ' + name + ':end');
  if (a < 0 || b < a) throw new Error('marker ' + name + ' is missing from src/app.html');
  return page.slice(a, b);
}
const make = new Function('S', 'isOpen', between('due-words') + '\nreturn { shiftDay: shiftDay, dueWord: dueWord };');
const S = { today: '' };
const { shiftDay, dueWord } = make(S, (t) => t.status !== 'done' && t.status !== 'canceled');
const word = (due, status) => dueWord({ due_date: due, status: status || 'todo' });

check('day before', shiftDay('2026-12-14', -1), '2026-12-13');
check('day after', shiftDay('2026-12-14', 1), '2026-12-15');
check('across a month', [shiftDay('2026-12-01', -1), shiftDay('2026-11-30', 1)], ['2026-11-30', '2026-12-01']);
check('across a year', [shiftDay('2027-01-01', -1), shiftDay('2026-12-31', 1)], ['2026-12-31', '2027-01-01']);
check('leap day', [shiftDay('2028-02-28', 1), shiftDay('2028-03-01', -1), shiftDay('2027-02-28', 1)], ['2028-02-29', '2028-02-29', '2027-03-01']);
check('not a date', shiftDay('soon', 1), '');

S.today = '2026-12-14';
check('words around today', ['2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16'].map((d) => word(d)), ['', 'Yesterday', 'Today', 'Tomorrow', '']);
check('finished tasks keep the plain date', [word('2026-12-13', 'done'), word('2026-12-14', 'done'), word('2026-12-15', 'canceled')], ['', '', '']);
check('every open status gets the word', ['backlog', 'todo', 'in_progress', 'in_review', 'blocked'].map((s) => word('2026-12-15', s)), ['Tomorrow', 'Tomorrow', 'Tomorrow', 'Tomorrow', 'Tomorrow']);

// The same task before and after midnight in Colombo: the words move one day, at 18:30 UTC and not at 00:00 UTC.
S.today = dayAt('2026-12-14T18:29:59Z', 'Asia/Colombo');
check('before midnight', ['2026-12-13', '2026-12-14', '2026-12-15'].map((d) => word(d)), ['Yesterday', 'Today', 'Tomorrow']);
S.today = dayAt('2026-12-14T18:30:00Z', 'Asia/Colombo');
check('after midnight', ['2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16'].map((d) => word(d)), ['', 'Yesterday', 'Today', 'Tomorrow']);
S.today = dayAt('2026-12-31T18:30:00Z', 'Asia/Colombo');
check('new year', ['2026-12-31', '2027-01-01', '2027-01-02'].map((d) => word(d)), ['Yesterday', 'Today', 'Tomorrow']);
S.today = '';
check('no day from the server yet', word('2026-12-14'), '');

// 3. List groups: in progress on top, to do after the active work, blocked below every other open group.
const GROUPS = new Function(between('list-groups') + '\nreturn GROUPS;')();
check('all seven statuses, once each', GROUPS.slice().sort(), ['backlog', 'blocked', 'canceled', 'done', 'in_progress', 'in_review', 'todo']);
check('group order', GROUPS, ['in_progress', 'in_review', 'todo', 'backlog', 'blocked', 'done', 'canceled']);
check('in progress is first', GROUPS[0], 'in_progress');
check('to do comes before blocked', GROUPS.indexOf('todo') < GROUPS.indexOf('blocked'), true);
check('blocked is the last open group', GROUPS.filter((s) => s !== 'done' && s !== 'canceled').pop(), 'blocked');

console.log(JSON.stringify({ ok: failed.length === 0, passed, failed }, null, 2));
process.exit(failed.length ? 1 : 0);
