// Data layer: projects, tasks, comments, links, project rules and the activity log, on D1.
// Documents are in docs.js; the read-only views (overview, day plan, export, feed) in views.js.

import { now, today } from './util.js';

export const STATUSES = ['backlog', 'todo', 'in_progress', 'in_review', 'blocked', 'done', 'canceled'];
// The index is the stored value (Linear's numbering).
export const PRIORITIES = ['none', 'urgent', 'high', 'medium', 'low'];

export const CLOSED = "('done','canceled')";
const STATUS_ALIASES = { to_do: 'todo', unstarted: 'todo', triage: 'backlog', started: 'in_progress', doing: 'in_progress', review: 'in_review', completed: 'done', complete: 'done', closed: 'done', cancelled: 'canceled', duplicate: 'canceled', waiting: 'blocked' };
const PRIORITY_ALIASES = { no_priority: 'none', normal: 'medium' };
export const PRIORITY_RANK = 'CASE t.priority WHEN 0 THEN 5 ELSE t.priority END';
const LINKS = "(SELECT json_group_array(json_object('kind', kind, 'id', ref, 'url', url)) FROM (SELECT l.kind, l.ref, l.url FROM task_links l WHERE l.task_id = t.id ORDER BY l.id)) AS links_json";
export const SELECT = 'SELECT t.*, p.key AS project_key, p.settings AS project_settings, (SELECT x.identifier FROM tasks x WHERE x.id = t.parent_id) AS parent, ' + LINKS + ' FROM tasks t JOIN projects p ON p.id = t.project_id';
// One week, in minutes: more than any single task should be estimated at.
const MAX_ESTIMATE = 10080;
const MAX_IDS = 50;

// Errors the caller can fix. Their message is shown as it is.
export class UserError extends Error {}
export const fail = (message) => { throw new UserError(message); };

const slug = (v) => String(v).trim().toLowerCase().replace(/[\s-]+/g, '_');
export const marks = (list) => list.map(() => '?').join(', ');
const many = (v) => (v == null || v === '' ? [] : Array.isArray(v) ? v : String(v).split(','));

// Absent and null mean the same: "leave this field alone". An empty string clears a field.
const given = (a) => Object.fromEntries(Object.entries(a || {}).filter(([, v]) => v !== null && v !== undefined));

export function normStatus(v) {
  const s = slug(v), r = STATUS_ALIASES[s] || s;
  return STATUSES.includes(r) ? r : fail('Unknown status "' + v + '". Use one of: ' + STATUSES.join(', '));
}

export function normPriority(v) {
  if (/^[0-4]$/.test(String(v))) return Number(v);
  const s = slug(v), i = PRIORITIES.indexOf(PRIORITY_ALIASES[s] || s);
  return i >= 0 ? i : fail('Unknown priority "' + v + '". Use one of: ' + PRIORITIES.join(', '));
}

export function normDate(v, field) {
  if (v == null || v === '') return null;
  const m = /^(\d{4}-\d{2}-\d{2})(T.*)?$/.exec(String(v).trim());
  return m && !isNaN(Date.parse(m[1])) ? m[1] : fail(field + ' must be a date like 2026-01-31');
}

export function normTime(v) {
  const d = v ? new Date(v) : null;
  return d && !isNaN(d) ? d.toISOString() : null;
}

export function text(v, field, max, required) {
  const s = v == null ? '' : String(v).trim();
  if (!s && required) fail(field + ' is required');
  if (s.length > max) fail(field + ' is too long (max ' + max + ' characters)');
  return s;
}

// Minutes from a number or a duration such as 15m, 1h, 1h30m or 1.5h. With strict, a bare
// number is not taken and nothing fails: that is how duration labels are read.
export function parseEstimate(v, strict) {
  if (v == null || v === '') return null;
  let minutes = null;
  if (typeof v === 'number') minutes = isFinite(v) && v >= 0 ? Math.round(v) : null;
  else {
    const s = String(v).trim().toLowerCase().replace(/\s+/g, ''), m = /^(?:(\d+(?:\.\d+)?)h(?:ours?|rs?)?)?(?:(\d+)m(?:in(?:utes?)?)?)?$/.exec(s);
    if (!strict && /^\d+$/.test(s)) minutes = Number(s);
    else if (m && (m[1] || m[2])) minutes = Math.round((m[1] ? parseFloat(m[1]) * 60 : 0) + (m[2] ? Number(m[2]) : 0));
  }
  if (minutes != null && minutes <= MAX_ESTIMATE) return minutes;
  return strict ? null : fail('estimate must be minutes, or a duration like 15m, 1h or 1h30m, up to a week');
}

// ---- project settings ----

export const SETTINGS = {
  require_due_date: 'true: every task needs a due date, and an update cannot clear it',
  title_prefixes: 'a list of type codes, or an object of code to meaning: titles start with one of them and a colon, as in "COM: Reply to Swathi"',
  duplicate_check: 'true: a new task whose title is close to an open task in the project is refused unless force is passed',
  no_dashes: 'true: em and en dashes are refused in titles, descriptions, comments and waiting_on',
  blocked_needs_waiting_on: 'true: a task set to blocked must say who it waits on (waiting_on)',
  day_capacity: 'minutes of work one day holds, or a duration like 8h. plan_day uses it. Default 480',
  mirror: '"linear" while Linear is the record for the imported tasks: changes to their status or due date are refused unless allow_mirror_edit is passed. null ends mirror mode',
};
export const DEFAULT_CAPACITY = 480;

export function readSettings(json) {
  try { return JSON.parse(json || '{}') || {}; } catch (e) { return {}; }
}

// Merges a change into the stored settings. null or false removes a setting.
function mergeSettings(cur, input) {
  if (typeof input !== 'object' || Array.isArray(input)) fail('settings must be an object, such as {"require_due_date": true}');
  const out = Object.assign({}, cur);
  for (const [k, v] of Object.entries(input)) {
    if (!(k in SETTINGS)) fail('Unknown setting "' + k + '". Settings are:\n' + Object.entries(SETTINGS).map(([n, d]) => '  ' + n + ': ' + d).join('\n'));
    if (v == null || v === false || v === '') { delete out[k]; continue; }
    if (k === 'title_prefixes') {
      const codes = Array.isArray(v) ? v.map(String) : typeof v === 'object' ? Object.keys(v) : fail('title_prefixes must be a list such as ["COM", "DOC"] or an object such as {"COM": "a message to send"}');
      if (!codes.length) { delete out[k]; continue; }
      for (const c of codes) if (!/^[A-Za-z][A-Za-z0-9]{0,9}$/.test(c)) fail('title_prefixes: "' + c + '" must be 1 to 10 letters or digits');
      out[k] = Array.isArray(v) ? codes : Object.fromEntries(codes.map((c) => [c, text(v[c], 'title_prefixes.' + c, 200)]));
    } else if (k === 'day_capacity') {
      const m = parseEstimate(v);
      if (!m || m > 1440) fail('day_capacity must be between 1 minute and 24h');
      out[k] = m;
    } else if (k === 'mirror') {
      if (String(v).toLowerCase() !== 'linear') fail('mirror must be "linear", or null to end mirror mode');
      out[k] = 'linear';
    } else if (v === true) out[k] = true;
    else fail(k + ' must be true or false');
  }
  return out;
}

// ---- rules ----

// Words that say little about what a task is: two titles sharing only these are not duplicates.
const STOPWORDS = new Set(['the', 'a', 'an', 'to', 'for', 'of', 'on', 'in', 'and', 'or', 'with', 'from', 'by', 'at', 'is', 'it', 'its', 'send', 'ask', 'check', 'confirm', 'review', 'reply']);

function words(title, extra) {
  return new Set(String(title).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2 && !STOPWORDS.has(w) && !extra.has(w)));
}

// Open tasks whose title shares at least half of the shorter title's meaningful words. Most
// duplicates came from an action list turned into tasks without a look at what was open.
export async function similarOpen(db, project, settings, title, exceptId) {
  const codes = new Set(prefixCodes(settings).map((c) => c.toLowerCase()));
  const mine = words(title, codes);
  if (!mine.size) return [];
  const rows = (await db.prepare('SELECT id, identifier, title, status FROM tasks WHERE project_id = ? AND status NOT IN ' + CLOSED).bind(project.id).all()).results;
  const hits = [];
  for (const r of rows) {
    if (r.id === exceptId) continue;
    const theirs = words(r.title, codes);
    if (!theirs.size) continue;
    let shared = 0;
    for (const w of mine) if (theirs.has(w)) shared++;
    const overlap = shared / Math.min(mine.size, theirs.size);
    if (overlap >= 0.5) hits.push({ overlap, id: r.identifier, status: r.status, title: r.title });
  }
  return hits.sort((x, y) => y.overlap - x.overlap);
}

const prefixCodes = (s) => (!s.title_prefixes ? [] : Array.isArray(s.title_prefixes) ? s.title_prefixes : Object.keys(s.title_prefixes));

function checkTitle(s, key, title) {
  const codes = prefixCodes(s);
  if (!codes.length || title == null) return;
  const m = /^([^:\s]{1,10}):/.exec(title);
  if (m && codes.includes(m[1])) return;
  const list = codes.map((c) => '  ' + c + (Array.isArray(s.title_prefixes) || !s.title_prefixes[c] ? '' : ': ' + s.title_prefixes[c])).join('\n');
  fail(key + ' titles start with a type and a colon, as in "' + codes[0] + ': Reply to ...". Use one of:\n' + list);
}

function checkDashes(s, key, fields) {
  if (!s.no_dashes) return;
  for (const [name, v] of fields) {
    const m = v && /[—–]/.exec(v);
    if (m) fail(key + ' does not allow ' + (m[0] === '—' ? 'em' : 'en') + ' dashes, and the ' + name + ' has one. Use a comma, a colon or a plain hyphen.');
  }
}

async function checkDuplicates(db, p, s, title, force) {
  if (!s.duplicate_check || force) return;
  const hits = await similarOpen(db, p, s, title);
  if (!hits.length) return;
  fail(p.key + ' already has open tasks like this one:\n' + hits.slice(0, 5).map((h) => '  ' + h.id + '  ' + h.status + '  ' + h.title.slice(0, 80)).join('\n') +
    '\nComment on or retitle the existing one, or pass force: true (--force on the command line) if this is separate work.');
}

// ---- links ----

const KIND = /^[a-z][a-z0-9_]{0,19}$/;

// "email:EM-741" -> { kind: 'email', ref: 'EM-741' }. Without a known-looking kind the whole text is the id.
export function splitRef(v) {
  const s = String(v == null ? '' : v).trim(), i = s.indexOf(':');
  if (i > 0 && KIND.test(s.slice(0, i).toLowerCase()) && !s.slice(i + 1).startsWith('//')) return { kind: s.slice(0, i).toLowerCase(), ref: s.slice(i + 1).trim() };
  return { kind: null, ref: s };
}

// Links as given to a tool: {kind, id, url} objects or "kind:id" strings.
export function normLinks(list, field, needKind) {
  const arr = list == null || list === '' ? [] : Array.isArray(list) ? list : [list];
  if (arr.length > MAX_IDS) fail(field + ': at most ' + MAX_IDS + ' at a time');
  return arr.map((x) => {
    const o = x && typeof x === 'object'
      ? { kind: x.kind == null || x.kind === '' ? null : String(x.kind).trim().toLowerCase(), ref: String(x.id != null ? x.id : x.ref != null ? x.ref : '').trim(), url: x.url }
      : splitRef(x);
    if (!o.ref) fail(field + ': each link needs an id, as in {"kind": "email", "id": "EM-741"} or "email:EM-741"');
    if (o.ref.length > 200) fail(field + ': "' + o.ref.slice(0, 40) + '..." is too long for an id (max 200 characters)');
    if (needKind && !o.kind) fail(field + ': "' + o.ref + '" needs a kind, as in "email:' + o.ref + '" or {"kind": "email", "id": "' + o.ref + '"}');
    if (o.kind && !KIND.test(o.kind)) fail(field + ': the kind "' + o.kind + '" must be one short lowercase word, such as email, chat, jira, gitlab, meeting or fact');
    const url = o.url == null || o.url === '' ? null : String(o.url).trim();
    if (url && !/^https?:\/\//i.test(url)) fail(field + ': url must start with http:// or https://');
    if (url && url.length > 2000) fail(field + ': url is too long');
    return { kind: o.kind, ref: o.ref, key: o.ref.toUpperCase(), url };
  });
}

const linkName = (l) => l.kind + ':' + l.ref;

// ---- shaping ----

function daysBetween(from, to) {
  return Math.round((Date.parse(to) - Date.parse(from)) / 86400000);
}

export function shape(r, full, day) {
  const s = readSettings(r.project_settings);
  const o = {
    id: r.identifier, project: r.project_key, title: r.title, status: r.status, priority: PRIORITIES[r.priority],
    due_date: r.due_date, estimate: r.estimate, waiting_on: r.waiting_on, waiting_since: r.waiting_since,
    url: r.url, labels: JSON.parse(r.labels || '[]'), parent: r.parent,
    links: r.links_json ? JSON.parse(r.links_json).map((l) => (l.url ? l : { kind: l.kind, id: l.id })) : [],
    linear_identifier: r.linear_identifier, linear_synced_at: r.synced_at, updated_at: r.updated_at,
  };
  if (r.status === 'blocked' && r.waiting_since) o.waiting_days = daysBetween(r.waiting_since, day || new Date().toISOString().slice(0, 10));
  // Says which system holds the truth for this task while its project mirrors Linear.
  if (s.mirror === 'linear') o.record = r.synced_at ? 'linear' : 'delta';
  if (full) Object.assign(o, { description: r.description, created_at: r.created_at, started_at: r.started_at, completed_at: r.completed_at, linear_id: r.linear_id, meta: r.meta ? JSON.parse(r.meta) : null });
  for (const k in o) if (o[k] == null || o[k] === '' || (Array.isArray(o[k]) && !o[k].length)) delete o[k];
  return o;
}

// ---- projects ----

export async function listProjects(db) {
  const { results } = await db.prepare("SELECT p.key, p.name, p.description, p.archived, p.settings, COUNT(t.id) AS total_tasks, COALESCE(SUM(t.status NOT IN ('done','canceled')), 0) AS open_tasks FROM projects p LEFT JOIN tasks t ON t.project_id = p.id GROUP BY p.id ORDER BY p.archived, p.name").all();
  return results.map((p) => {
    const s = readSettings(p.settings);
    delete p.settings;
    return Object.assign(p, { archived: !!p.archived }, Object.keys(s).length ? { settings: s } : null);
  });
}

export async function findProject(db, ref) {
  const v = String(ref || '').trim();
  const p = v && await db.prepare('SELECT * FROM projects WHERE key = upper(?1) OR name = ?1').bind(v).first();
  return p || fail('No project "' + v + '". Use list_projects to see them, or save_project to add one.');
}

// Creates the project when the key is new, otherwise updates the fields that were given.
export async function saveProject(db, a) {
  const key = String(a.key || '').trim().toUpperCase(), t = now();
  if (!/^[A-Z][A-Z0-9]{1,9}$/.test(key)) fail('key must be 2 to 10 letters or digits and start with a letter, like WEB');
  const cur = await db.prepare('SELECT * FROM projects WHERE key = ?').bind(key).first();
  const name = a.name == null && cur ? cur.name : text(a.name, 'name', 100, true);
  const description = a.description == null && cur ? cur.description : text(a.description, 'description', 2000);
  const archived = a.archived == null && cur ? cur.archived : a.archived ? 1 : 0;
  const settings = JSON.stringify(a.settings == null ? readSettings(cur && cur.settings) : mergeSettings(readSettings(cur && cur.settings), a.settings));
  if (cur) await db.prepare('UPDATE projects SET name = ?, description = ?, archived = ?, settings = ?, updated_at = ? WHERE id = ?').bind(name, description, archived, settings, t, cur.id).run();
  else await db.prepare('INSERT INTO projects (key, name, description, archived, settings, linear_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(key, name, description, archived, settings, a.linear_id ? String(a.linear_id) : null, t, t).run();
  return (await listProjects(db)).find((p) => p.key === key);
}

// ---- tasks ----

export async function findTask(db, ref) {
  const r = typeof ref === 'number'
    ? await db.prepare(SELECT + ' WHERE t.id = ?').bind(ref).first()
    : await db.prepare(SELECT + ' WHERE t.identifier = upper(?1) OR upper(t.linear_identifier) = upper(?1) OR t.linear_id = ?1').bind(String(ref || '').trim()).first();
  return r || fail('No task found for "' + ref + '"');
}

// Ids from one id, a list, or a comma-separated string. Every one must exist.
async function findTasks(db, refs) {
  const list = many(refs).map((x) => String(x).trim()).filter(Boolean);
  if (!list.length) fail('Give the id of a task, or ids for several');
  if (list.length > MAX_IDS) fail('At most ' + MAX_IDS + ' tasks in one call');
  const out = [];
  for (const ref of list) {
    const r = await findTask(db, ref);
    if (!out.some((x) => x.id === r.id)) out.push(r);
  }
  return out;
}

export async function getTask(db, ref, env) {
  const r = await findTask(db, ref);
  const [comments, activity, subs] = await db.batch([
    db.prepare('SELECT author, body, created_at FROM comments WHERE task_id = ? ORDER BY created_at, id').bind(r.id),
    db.prepare('SELECT at, actor, action, detail FROM activity WHERE task_id = ? ORDER BY at DESC, id DESC LIMIT 50').bind(r.id),
    db.prepare('SELECT identifier AS id, title, status FROM tasks WHERE parent_id = ? ORDER BY number').bind(r.id),
  ]);
  const o = shape(r, true, env && today(env));
  o.comments = comments.results;
  o.activity = activity.results.map((x) => ({ at: x.at, actor: x.actor, action: x.action, changes: x.detail ? JSON.parse(x.detail) : undefined }));
  if (subs.results.length) o.subtasks = subs.results;
  try {
    // Kept apart from the batch above, so a database without the documents tables still returns the task.
    const docs = await db.prepare('SELECT d.id, d.title FROM document_tasks x JOIN documents d ON d.id = x.document_id WHERE x.task_id = ? ORDER BY d.updated_at DESC').bind(r.id).all();
    if (docs.results.length) o.documents = docs.results.map((d) => ({ id: 'DOC-' + d.id, title: d.title }));
  } catch (e) { /* documents are not set up yet */ }
  return o;
}

export async function listTasks(db, env, f) {
  const where = [], args = [], day = today(env);
  const add = (sql, ...values) => { where.push(sql); args.push(...values); };

  if (f.project) add('t.project_id = ?', (await findProject(db, f.project)).id);

  const statuses = many(f.status).map(slug);
  const named = statuses.includes('all') || statuses.includes('open') ? [] : statuses.map(normStatus);
  let scope;
  if (statuses.includes('all')) scope = 'every status, done and canceled included';
  else if (!statuses.length || statuses.includes('open')) {
    add('t.status NOT IN ' + CLOSED);
    scope = 'open tasks only: pass status "all" to include done and canceled';
  } else {
    add('t.status IN (' + marks(named) + ')', ...named);
    scope = 'status ' + named.join(', ');
  }

  const priorities = many(f.priority).map(normPriority);
  if (priorities.length) add('t.priority IN (' + marks(priorities) + ')', ...priorities);

  const due = f.due ? slug(f.due) : '';
  if (due === 'overdue') add('t.due_date < ? AND t.status NOT IN ' + CLOSED, day);
  else if (due === 'today') add('t.due_date = ?', day);
  else if (due === 'week') add('t.due_date BETWEEN ? AND ?', day, today(env, 7));
  else if (due === 'none') add('t.due_date IS NULL');
  else if (due) fail('due must be overdue, today, week or none');
  if (f.due_before) add('t.due_date <= ?', normDate(f.due_before, 'due_before'));
  if (f.due_after) add('t.due_date >= ?', normDate(f.due_after, 'due_after'));
  // A blocked task cannot be worked, so a due list leaves it out unless it is asked for.
  const datesAsked = due === 'overdue' || due === 'today' || due === 'week' || f.due_before || f.due_after;
  if (datesAsked && !(f.include_blocked === true || f.include_blocked === 'true') && !named.includes('blocked')) {
    add("t.status <> 'blocked'");
    scope += '; blocked tasks left out (include_blocked: true shows them)';
  }

  if (f.label) add('EXISTS (SELECT 1 FROM json_each(t.labels) WHERE lower(value) = lower(?))', String(f.label));
  if (f.parent) add('t.parent_id = ?', (await findTask(db, f.parent)).id);
  if (f.waiting_on) add("instr(lower(COALESCE(t.waiting_on, '')), lower(?))", String(f.waiting_on).trim());
  if (f.link) {
    const l = splitRef(f.link);
    if (l.kind) add('EXISTS (SELECT 1 FROM task_links l WHERE l.task_id = t.id AND l.ref_key = upper(?) AND l.kind = ?)', l.ref, l.kind);
    else add('EXISTS (SELECT 1 FROM task_links l WHERE l.task_id = t.id AND l.ref_key = upper(?))', l.ref);
  }
  if (f.updated_since) add('t.updated_at >= ?', normTime(f.updated_since) || fail('updated_since must be a date or time'));
  if (f.query) {
    const q = String(f.query).trim().toLowerCase();
    add("(instr(lower(t.title), ?) OR instr(lower(t.description), ?) OR instr(lower(t.identifier), ?) OR instr(lower(COALESCE(t.linear_identifier, '')), ?) OR EXISTS (SELECT 1 FROM comments c WHERE c.task_id = t.id AND instr(lower(c.body), ?)) OR EXISTS (SELECT 1 FROM task_links l WHERE l.task_id = t.id AND instr(lower(l.ref), ?)))", q, q, q, q, q, q);
  }

  const order = {
    priority: PRIORITY_RANK + ', t.due_date IS NULL, t.due_date, t.updated_at DESC',
    due: 't.due_date IS NULL, t.due_date, ' + PRIORITY_RANK,
    updated: 't.updated_at DESC',
    created: 't.created_at DESC',
    number: 't.project_id, t.number',
  }[f.sort || 'priority'] || fail('sort must be priority, due, updated, created or number');
  const limit = Math.min(Math.max(parseInt(f.limit, 10) || 50, 1), 5000), offset = Math.max(parseInt(f.offset, 10) || 0, 0);
  const cond = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const [count, rows] = await db.batch([
    db.prepare('SELECT t.status, COUNT(*) AS n FROM tasks t' + cond + ' GROUP BY t.status').bind(...args),
    db.prepare(SELECT + cond + ' ORDER BY ' + order + ' LIMIT ? OFFSET ?').bind(...args, limit, offset),
  ]);
  const byStatus = {};
  for (const s of STATUSES) for (const r of count.results) if (r.status === s) byStatus[s] = r.n;
  const total = count.results.reduce((n, r) => n + r.n, 0);
  return { total, by_status: byStatus, scope, offset, tasks: rows.results.map((r) => shape(r, f.full, day)) };
}

// Turns tool or API input into column values. Only the fields that were given are returned.
async function parse(db, a) {
  const c = {};
  if (a.title !== undefined) c.title = text(a.title, 'title', 500, true);
  if (a.description !== undefined) c.description = text(a.description, 'description', 50000);
  if (a.status !== undefined) c.status = normStatus(a.status);
  if (a.priority !== undefined) c.priority = normPriority(a.priority === '' ? 'none' : a.priority);
  if (a.due_date !== undefined) c.due_date = normDate(a.due_date, 'due_date');
  if (a.estimate !== undefined) c.estimate = parseEstimate(a.estimate);
  if (a.waiting_on !== undefined) c.waiting_on = text(a.waiting_on, 'waiting_on', 200) || null;
  if (a.waiting_since !== undefined) c.waiting_since = normDate(a.waiting_since, 'waiting_since');
  if (a.url !== undefined) {
    c.url = text(a.url, 'url', 2000) || null;
    if (c.url && !/^https?:\/\//i.test(c.url)) fail('url must start with http:// or https://');
  }
  if (a.labels !== undefined) c.labels = JSON.stringify([...new Set(many(a.labels).map((x) => String(x).trim()).filter(Boolean))].slice(0, 20));
  if (a.parent !== undefined) c.parent_id = a.parent ? (await findTask(db, a.parent)).id : null;
  return c;
}

const linkInsert = (db, taskSql, taskArgs, l, t) =>
  db.prepare('INSERT OR IGNORE INTO task_links (task_id, kind, ref, ref_key, url, created_at) SELECT (' + taskSql + '), ?, ?, ?, ?, ?').bind(...taskArgs, l.kind, l.ref, l.key, l.url, t);

export async function createTask(db, input, actor, env) {
  const a = given(input), p = await findProject(db, a.project), s = readSettings(p.settings), t = now();
  const c = Object.assign({ status: 'todo' }, await parse(db, a));
  if (!c.title) fail('title is required');
  const links = normLinks(a.links, 'links', true);
  checkTitle(s, p.key, c.title);
  checkDashes(s, p.key, [['title', c.title], ['description', c.description], ['waiting_on', c.waiting_on]]);
  if (s.require_due_date && !c.due_date) fail('Every ' + p.key + ' task needs a due date: pass due_date as YYYY-MM-DD (--due on the command line).');
  if (c.status === 'blocked' && c.waiting_on && !c.waiting_since) c.waiting_since = today(env);
  if (s.blocked_needs_waiting_on && c.status === 'blocked' && !c.waiting_on) fail(p.key + ' tasks that are blocked say who they wait on: pass waiting_on.');
  if (c.estimate == null && c.labels) {
    const fromLabel = JSON.parse(c.labels).map((l) => parseEstimate(l, true)).find((m) => m != null);
    if (fromLabel != null) c.estimate = fromLabel;
  }
  await checkDuplicates(db, p, s, c.title, a.force === true || a.force === 'true');

  Object.assign(c, { created_at: t, updated_at: t });
  if (c.status === 'in_progress' || c.status === 'in_review') c.started_at = t;
  if (c.status === 'done' || c.status === 'canceled') c.completed_at = t;
  const cols = Object.keys(c);
  // Once the counter has moved on, the new task is the one numbered next_number - 1.
  const newTask = 'SELECT id FROM tasks WHERE project_id = ? AND number = (SELECT next_number - 1 FROM projects WHERE id = ?)';
  const stmts = [
    db.prepare('INSERT INTO tasks (project_id, number, identifier, ' + cols.join(', ') + ") SELECT id, next_number, key || '-' || next_number, " + marks(cols) + ' FROM projects WHERE id = ?').bind(...cols.map((k) => c[k]), p.id),
    db.prepare('UPDATE projects SET next_number = next_number + 1 WHERE id = ?').bind(p.id),
    db.prepare('INSERT INTO activity (task_id, actor, action, detail, at) SELECT (' + newTask + "), ?, 'created', ?, ?").bind(p.id, p.id, actor, links.length ? JSON.stringify({ links: { added: links.map(linkName) } }) : null, t),
  ];
  for (const l of links) stmts.push(linkInsert(db, newTask, [p.id, p.id], l, t));
  await db.batch(stmts);
  const made = await db.prepare(newTask).bind(p.id, p.id).first();
  return shape(await findTask(db, made.id), true, today(env));
}

function commentStmts(db, cur, body, actor, t) {
  return [
    db.prepare('INSERT INTO comments (task_id, author, body, created_at) VALUES (?, ?, ?, ?)').bind(cur.id, actor, body, t),
    db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').bind(t, cur.id),
  ];
}

// Adds one comment to one task or to several, all or none.
export async function addComment(db, refs, body, actor) {
  const list = await findTasks(db, refs), t = now(), note = text(body, 'comment', 20000, true), stmts = [];
  for (const cur of list) {
    checkDashes(readSettings(cur.project_settings), cur.project_key, [['comment', note]]);
    stmts.push(...commentStmts(db, cur, note, actor, t));
  }
  await db.batch(stmts);
  return list.length === 1 && !Array.isArray(refs) && !String(refs).includes(',') ? { id: list[0].identifier, commented_at: t } : { ids: list.map((x) => x.identifier), commented_at: t };
}

// Works out the statements for one task's change without running them, so that a change to
// several tasks either goes through for all of them or for none.
async function planUpdate(db, cur, a, actor, t, env) {
  const c = await parse(db, a), diff = {}, stmts = [];
  const move = a.project !== undefined ? await findProject(db, a.project) : null;
  const target = move && move.id !== cur.project_id ? move : null;
  const key = target ? target.key : cur.project_key, s = readSettings(target ? target.settings : cur.project_settings);
  const own = readSettings(cur.project_settings);
  const next = (k) => (c[k] !== undefined ? c[k] : cur[k]);
  const status = next('status');

  // Who a task waits on belongs to its blocked spell: a new person or a new block starts the clock,
  // and leaving blocked ends it, unless the same change says otherwise.
  if (status === 'blocked' && c.waiting_since === undefined && next('waiting_on')) {
    const newPerson = c.waiting_on !== undefined && c.waiting_on !== cur.waiting_on;
    if (newPerson || !cur.waiting_since || cur.status !== 'blocked') c.waiting_since = today(env);
  }
  if (cur.status === 'blocked' && c.status && c.status !== 'blocked' && c.waiting_on === undefined && c.waiting_since === undefined) {
    c.waiting_on = null;
    c.waiting_since = null;
  }
  if (c.waiting_on === null && c.waiting_since === undefined) c.waiting_since = null;

  if (c.title !== undefined && c.title !== cur.title) checkTitle(s, key, c.title);
  checkDashes(s, key, [['title', c.title], ['description', c.description], ['waiting_on', c.waiting_on], ['comment', a.comment]]);
  if (s.require_due_date && c.due_date === null && cur.due_date) fail(key + ' tasks keep their due date: it cannot be cleared. Set a new date instead.');
  if (s.require_due_date && target && !next('due_date')) fail('Every ' + key + ' task needs a due date: pass due_date with the move.');
  if (s.blocked_needs_waiting_on && status === 'blocked' && (cur.status !== 'blocked' || c.waiting_on === null) && !next('waiting_on')) fail(key + ' tasks that are blocked say who they wait on: pass waiting_on.');
  if (c.parent_id === cur.id) fail('A task cannot be its own parent');

  for (const k of Object.keys(c)) {
    if (c[k] === cur[k]) delete c[k];
    else diff[k] = k === 'description' ? 'edited' : k === 'priority' ? [PRIORITIES[cur[k]], PRIORITIES[c[k]]] : k === 'parent_id' ? a.parent || null : [cur[k], c[k]];
  }

  // While Linear is the record, a mirrored task's status and due date stay as Linear has them.
  if (own.mirror === 'linear' && cur.synced_at && (diff.status || diff.due_date) && !(a.allow_mirror_edit === true || a.allow_mirror_edit === 'true')) {
    fail(cur.identifier + ' is mirrored from Linear (' + (cur.linear_identifier || 'imported') + ', last synced ' + String(cur.synced_at).slice(0, 10) + ') and ' + cur.project_key +
      ' is in mirror mode, so its ' + (diff.status && diff.due_date ? 'status and due date stay' : diff.status ? 'status stays' : 'due date stays') + ' as Linear has it. Change it in Linear, or pass allow_mirror_edit: true if the owner has said to.');
  }

  if (c.status) {
    if ((c.status === 'in_progress' || c.status === 'in_review') && !cur.started_at) c.started_at = t;
    c.completed_at = c.status === 'done' || c.status === 'canceled' ? t : null;
  }

  // Links: links adds, unlink removes. An unlink with no kind removes that id under any kind.
  const had = cur.links_json ? JSON.parse(cur.links_json) : [];
  const unlink = normLinks(a.unlink, 'unlink', false);
  const added = normLinks(a.links, 'links', true).filter((l, i, all) => !had.some((h) => h.kind === l.kind && h.id.toUpperCase() === l.key) && all.findIndex((x) => x.kind === l.kind && x.key === l.key) === i);
  const removed = had.filter((h) => unlink.some((u) => u.key === h.id.toUpperCase() && (!u.kind || u.kind === h.kind)));
  for (const l of added) stmts.push(linkInsert(db, '?', [cur.id], l, t));
  for (const l of removed) stmts.push(db.prepare('DELETE FROM task_links WHERE task_id = ? AND kind = ? AND ref_key = ?').bind(cur.id, l.kind, l.id.toUpperCase()));
  if (added.length || removed.length) {
    diff.links = {};
    if (added.length) diff.links.added = added.map(linkName);
    if (removed.length) diff.links.removed = removed.map((l) => l.kind + ':' + l.id);
  }

  if (target) {
    // Moving to another project gives the task a new id in that project.
    diff.project = [cur.project_key, target.key];
    stmts.push(
      db.prepare("UPDATE tasks SET project_id = ?1, number = (SELECT next_number FROM projects WHERE id = ?1), identifier = (SELECT key || '-' || next_number FROM projects WHERE id = ?1) WHERE id = ?2").bind(target.id, cur.id),
      db.prepare('UPDATE projects SET next_number = next_number + 1 WHERE id = ?').bind(target.id),
    );
  }
  if (Object.keys(diff).length) {
    c.updated_at = t;
    const cols = Object.keys(c);
    stmts.unshift(db.prepare('UPDATE tasks SET ' + cols.map((k) => k + ' = ?').join(', ') + ' WHERE id = ?').bind(...cols.map((k) => c[k]), cur.id));
    stmts.push(db.prepare("INSERT INTO activity (task_id, actor, action, detail, at) VALUES (?, ?, 'updated', ?, ?)").bind(cur.id, actor, JSON.stringify(diff), t));
  }
  if (a.comment !== undefined && String(a.comment).trim()) stmts.push(...commentStmts(db, cur, text(a.comment, 'comment', 20000, true), actor, t));
  return stmts;
}

// Changes only the fields that are given. With ids, the same change goes to every task listed,
// all or none.
export async function updateTask(db, refs, input, actor, env) {
  const a = given(input), list = await findTasks(db, refs), t = now(), stmts = [];
  for (const cur of list) stmts.push(...await planUpdate(db, cur, a, actor, t, env));
  if (stmts.length) await db.batch(stmts);
  const out = [];
  for (const cur of list) out.push(shape(await findTask(db, cur.id), true, today(env)));
  return list.length === 1 && !Array.isArray(refs) && !String(refs).includes(',') ? out[0] : { tasks: out };
}

export async function deleteTask(db, ref) {
  const cur = await findTask(db, ref);
  await db.prepare('DELETE FROM tasks WHERE id = ?').bind(cur.id).run();
  return { deleted: cur.identifier, title: cur.title };
}

// Bulk create or update, made for the Linear migration. A task that carries a linear_id or
// linear_identifier already in the database is updated in place, so an import can be run again.
// Project rules do not apply: an import copies what Linear holds.
export async function importTasks(db, items, actor) {
  if (!Array.isArray(items) || !items.length) fail('tasks must be a non-empty array');
  if (items.length > 25) fail('Send at most 25 tasks per call, then call again with the next batch.');
  const t = now(), byRef = {}, byId = {}, stmts = [], comments = [], parents = [], ids = [], links = [];
  let created = 0, updated = 0;
  const known = (await db.prepare('SELECT id, identifier, linear_id, linear_identifier FROM tasks WHERE linear_id IN (SELECT value FROM json_each(?1)) OR linear_identifier IN (SELECT value FROM json_each(?2))')
    .bind(JSON.stringify(items.map((x) => String(x.linear_id || ''))), JSON.stringify(items.map((x) => String(x.linear_identifier || '')))).all()).results;

  for (const it of items) {
    const ref = String(it.project || '');
    const found = byRef[ref] || (byRef[ref] = await findProject(db, ref));
    const p = byId[found.id] || (byId[found.id] = found);
    const c = await parse(db, Object.assign({}, it, { parent: undefined }));
    if (!c.title) fail('Every task needs a title');
    if (it.linear_id) c.linear_id = String(it.linear_id);
    if (it.linear_identifier) c.linear_identifier = String(it.linear_identifier);
    if (c.linear_id || c.linear_identifier) c.synced_at = t;
    if (c.estimate === undefined && c.labels) {
      const fromLabel = JSON.parse(c.labels).map((l) => parseEstimate(l, true)).find((m) => m != null);
      if (fromLabel != null) c.estimate = fromLabel;
    }
    if (it.meta !== undefined) c.meta = it.meta == null ? null : JSON.stringify(it.meta);
    c.updated_at = normTime(it.updated_at) || t;
    if (it.started_at !== undefined) c.started_at = normTime(it.started_at);
    if (it.completed_at !== undefined) c.completed_at = normTime(it.completed_at);
    const old = known.find((k) => (c.linear_id && k.linear_id === c.linear_id) || (c.linear_identifier && k.linear_identifier === c.linear_identifier));
    let identifier;
    if (old) {
      identifier = old.identifier;
      updated++;
      const cols = Object.keys(c);
      stmts.push(db.prepare('UPDATE tasks SET ' + cols.map((k) => k + ' = ?').join(', ') + ' WHERE id = ?').bind(...cols.map((k) => c[k]), old.id));
    } else {
      identifier = p.key + '-' + p.next_number;
      created++;
      Object.assign(c, { project_id: p.id, number: p.next_number++, identifier, created_at: normTime(it.created_at) || t });
      if ((c.status === 'done' || c.status === 'canceled') && !c.completed_at) c.completed_at = c.updated_at;
      const cols = Object.keys(c);
      stmts.push(db.prepare('INSERT INTO tasks (' + cols.join(', ') + ') VALUES (' + marks(cols) + ')').bind(...cols.map((k) => c[k])));
    }
    ids.push(identifier);
    for (const l of normLinks(it.links, 'links', true)) links.push({ identifier, l });
    for (const cm of it.comments || []) {
      if (cm && cm.body) comments.push({ task: identifier, author: String(cm.author || 'import'), body: String(cm.body), created_at: normTime(cm.created_at) || t, linear_id: cm.linear_id ? String(cm.linear_id) : null });
    }
    if (it.parent) parents.push({ c: identifier, p: String(it.parent) });
  }

  for (const id in byId) stmts.push(db.prepare('UPDATE projects SET next_number = MAX(next_number, ?) WHERE id = ?').bind(byId[id].next_number, byId[id].id));
  for (const x of links) stmts.push(linkInsert(db, 'SELECT id FROM tasks WHERE identifier = ?', [x.identifier], x.l, t));
  if (comments.length) {
    stmts.push(db.prepare("INSERT INTO comments (task_id, author, body, created_at, linear_id) SELECT t.id, json_extract(j.value, '$.author'), json_extract(j.value, '$.body'), json_extract(j.value, '$.created_at'), json_extract(j.value, '$.linear_id') FROM json_each(?1) j JOIN tasks t ON t.identifier = json_extract(j.value, '$.task') WHERE NOT EXISTS (SELECT 1 FROM comments c WHERE c.linear_id = json_extract(j.value, '$.linear_id') OR (c.task_id = t.id AND c.body = json_extract(j.value, '$.body') AND c.created_at = json_extract(j.value, '$.created_at')))").bind(JSON.stringify(comments)));
  }
  if (parents.length) {
    stmts.push(db.prepare("UPDATE tasks SET parent_id = (SELECT x.id FROM json_each(?1) j JOIN tasks x ON x.identifier = upper(json_extract(j.value, '$.p')) OR x.linear_identifier = json_extract(j.value, '$.p') WHERE json_extract(j.value, '$.c') = tasks.identifier AND x.id <> tasks.id LIMIT 1) WHERE identifier IN (SELECT json_extract(value, '$.c') FROM json_each(?1))").bind(JSON.stringify(parents)));
  }
  stmts.push(db.prepare("INSERT INTO activity (task_id, actor, action, at) SELECT id, ?2, 'imported', ?3 FROM tasks WHERE identifier IN (SELECT value FROM json_each(?1))").bind(JSON.stringify(ids), actor, t));
  await db.batch(stmts);

  const out = { created, updated, ids };
  if (parents.length) {
    const orphans = (await db.prepare('SELECT identifier FROM tasks WHERE parent_id IS NULL AND identifier IN (SELECT value FROM json_each(?))').bind(JSON.stringify(parents.map((x) => x.c))).all()).results;
    if (orphans.length) out.parent_not_found = orphans.map((r) => r.identifier);
  }
  return out;
}
