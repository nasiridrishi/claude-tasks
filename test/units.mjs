// Checks for the helpers that need no server: durations, link ids and the start of a local day.
// Run with "node test/units.mjs". "npm test" runs it too.
import { normLinks, parseEstimate, splitRef } from '../src/tasks.js';
import { startOfDay } from '../src/util.js';

const failed = [];
let passed = 0;
function check(name, got, want) {
  if (JSON.stringify(got) === JSON.stringify(want)) passed++;
  else failed.push(name + ': got ' + JSON.stringify(got) + ', wanted ' + JSON.stringify(want));
}
function refused(name, fn) {
  try { fn(); failed.push(name + ': was accepted'); } catch (e) { passed++; }
}

check('durations', ['15m', '1h', '1h30m', '1.5h', '2 h 15 m', '45min', 90, '90', '', null].map((v) => parseEstimate(v)), [15, 60, 90, 90, 135, 45, 90, 90, null, null]);
check('labels: only durations count, a bare number does not', ['30m', '2h', 'urgent', '3'].map((v) => parseEstimate(v, true)), [30, 120, null, null]);
refused('a duration that is not one', () => parseEstimate('soon'));
refused('more than a week', () => parseEstimate('200h'));

check('kind and id', splitRef('email:EM-741'), { kind: 'email', ref: 'EM-741' });
check('an id alone', splitRef('EM-741'), { kind: null, ref: 'EM-741' });
check('a web address is not a kind', splitRef('https://x.example/a'), { kind: null, ref: 'https://x.example/a' });
check('links from strings and objects', normLinks(['jira:VCE-118', { kind: 'Meeting', id: 'MTG-080', url: 'https://m.example/80' }], 'links', true),
  [{ kind: 'jira', ref: 'VCE-118', key: 'VCE-118', url: null }, { kind: 'meeting', ref: 'MTG-080', key: 'MTG-080', url: 'https://m.example/80' }]);
refused('a link needs a kind', () => normLinks(['EM-741'], 'links', true));
refused('a link url must be a web address', () => normLinks([{ kind: 'email', id: 'EM-1', url: 'javascript:alert(1)' }], 'links', true));

// Colombo is UTC+05:30 all year; New York is UTC-05:00 in December and UTC-04:00 in July.
check('start of a day in Colombo', startOfDay({ TIMEZONE: 'Asia/Colombo' }, '2026-12-14'), '2026-12-13T18:30:00.000Z');
check('start of a winter day in New York', startOfDay({ TIMEZONE: 'America/New_York' }, '2026-12-14'), '2026-12-14T05:00:00.000Z');
check('start of a summer day in New York', startOfDay({ TIMEZONE: 'America/New_York' }, '2026-07-01'), '2026-07-01T04:00:00.000Z');
check('start of the day the clocks go forward in New York', startOfDay({ TIMEZONE: 'America/New_York' }, '2026-03-08'), '2026-03-08T05:00:00.000Z');
check('no zone means UTC', startOfDay({}, '2026-12-14'), '2026-12-14T00:00:00.000Z');

console.log(JSON.stringify({ ok: !failed.length, passed, failed }, null, 2));
process.exit(failed.length ? 1 : 0);
