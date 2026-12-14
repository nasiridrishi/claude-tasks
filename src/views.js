// Read-only views over the tasks: what needs attention, how a day fits its hours, a whole
// project in one call, which tasks cover a record, and what changed in a project.

import { CLOSED, DEFAULT_CAPACITY, STATUSES, fail, findProject, listTasks, marks, normDate, normTime, parseEstimate, readSettings, splitRef } from './tasks.js';
import { startOfDay, today } from './util.js';

// What is on the plate right now, in one call. Blocked tasks are kept apart from the work that can be done.
export async function overview(db, env) {
  const pick = async (f) => (await listTasks(db, env, Object.assign({ limit: 25 }, f))).tasks;
  const counts = await db.prepare('SELECT p.key, t.status, COUNT(*) AS n FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.status NOT IN ' + CLOSED + ' GROUP BY p.key, t.status').all();
  const open = {};
  for (const r of counts.results) (open[r.key] = open[r.key] || {})[r.status] = r.n;
  return {
    today: today(env),
    open_by_project: open,
    overdue: await pick({ due: 'overdue', sort: 'due' }),
    overdue_waiting: await pick({ due: 'overdue', status: 'blocked', sort: 'due' }),
    due_today: await pick({ due: 'today' }),
    due_in_7_days: await pick({ due: 'week', sort: 'due' }),
    in_progress: await pick({ status: 'in_progress,in_review' }),
    blocked: await pick({ status: 'blocked', sort: 'due' }),
  };
}

const brief = (t) => {
  const o = { id: t.id, title: t.title, status: t.status, priority: t.priority, due_date: t.due_date, estimate: t.estimate };
  for (const k in o) if (o[k] == null) delete o[k];
  return o;
};

// The open work due on a day (and everything overdue by then) against the hours the day holds,
// in priority order: what fits, what does not, what has no estimate, and what is waiting.
export async function planDay(db, env, f) {
  const date = f.date ? normDate(f.date, 'date') : today(env);
  const p = f.project ? await findProject(db, f.project) : null;
  const settings = p ? readSettings(p.settings) : {};
  const capacity = f.capacity != null && f.capacity !== '' ? parseEstimate(f.capacity) : settings.day_capacity || DEFAULT_CAPACITY;
  const open = (await listTasks(db, env, { project: f.project, due_before: date, include_blocked: true, sort: 'priority', limit: 5000 })).tasks;

  const fits = [], over = [], unestimated = [], waiting = [], overdue = {};
  let planned = 0;
  for (const t of open) {
    if (t.due_date < date) overdue[t.status] = (overdue[t.status] || 0) + 1;
    if (t.status === 'blocked') {
      waiting.push(Object.assign(brief(t), { waiting_on: t.waiting_on, waiting_days: t.waiting_days }));
      continue;
    }
    const b = Object.assign(brief(t), t.due_date < date ? { overdue: true } : null);
    if (t.estimate == null) { unestimated.push(b); continue; }
    planned += t.estimate;
    b.running_total = planned;
    (planned <= capacity ? fits : over).push(b);
  }
  const byStatus = {};
  for (const s of STATUSES) if (overdue[s]) byStatus[s] = overdue[s];
  return {
    date, project: p ? p.key : undefined, capacity_minutes: capacity,
    planned_minutes: planned, free_minutes: Math.max(capacity - planned, 0), over_by_minutes: Math.max(planned - capacity, 0),
    fits, does_not_fit: over, unestimated, waiting,
    overdue_by_status: byStatus,
  };
}

// Every task in a project (or in all of them), closed ones included, in one answer.
export async function exportTasks(db, env, f) {
  const p = f.project ? await findProject(db, f.project) : null;
  const tasks = [], page = 1000;
  let first = null;
  for (let offset = 0; ; offset += page) {
    const r = await listTasks(db, env, { project: f.project, status: f.status || 'all', sort: 'number', limit: page, offset, full: true });
    if (!first) first = r;
    tasks.push(...r.tasks);
    if (r.tasks.length < page) break;
  }
  if (f.include_comments === true || f.include_comments === 'true') {
    const rows = (await db.prepare('SELECT t.identifier, c.author, c.body, c.created_at FROM comments c JOIN tasks t ON t.id = c.task_id' + (p ? ' WHERE t.project_id = ?' : '') + ' ORDER BY c.created_at, c.id').bind(...(p ? [p.id] : [])).all()).results;
    const byTask = {};
    for (const r of rows) (byTask[r.identifier] = byTask[r.identifier] || []).push({ author: r.author, body: r.body, created_at: r.created_at });
    for (const t of tasks) if (byTask[t.id]) t.comments = byTask[t.id];
  }
  return { project: p ? p.key : 'all', exported_at: new Date().toISOString(), total: tasks.length, by_status: first.by_status, scope: first.scope, tasks };
}

// Which tasks point at each of the given records. With text_fallback, an id that no link names is
// also looked for in titles, descriptions and comments, for tasks written before links existed.
export async function lookupLinks(db, f) {
  const asked = (Array.isArray(f.ids) ? f.ids : String(f.ids || '').split(',')).map((x) => String(x).trim()).filter(Boolean);
  if (!asked.length) fail('ids is required: the record ids to look up, such as ["EM-741", "jira:VCE-118"]');
  if (asked.length > 200) fail('At most 200 ids in one call');
  const refs = asked.map(splitRef), keys = [...new Set(refs.map((r) => r.ref.toUpperCase()))];
  const p = f.project ? await findProject(db, f.project) : null;
  const openOnly = f.open_only === true || f.open_only === 'true';
  const extra = (p ? ' AND t.project_id = ' + p.id : '') + (openOnly ? ' AND t.status NOT IN ' + CLOSED : '');
  const rows = (await db.prepare('SELECT l.kind, l.ref_key, t.identifier, t.title, t.status, t.due_date FROM task_links l JOIN tasks t ON t.id = l.task_id WHERE l.ref_key IN (' + marks(keys) + ')' + extra + ' ORDER BY t.project_id, t.number').bind(...keys).all()).results;
  const out = {}, missing = [];
  for (let i = 0; i < asked.length; i++) {
    const r = refs[i], hits = rows.filter((x) => x.ref_key === r.ref.toUpperCase() && (!r.kind || x.kind === r.kind));
    out[asked[i]] = hits.map((x) => ({ task: x.identifier, kind: x.kind, title: x.title, status: x.status, due_date: x.due_date || undefined }));
    if (!hits.length && (f.text_fallback === true || f.text_fallback === 'true')) {
      const q = r.ref.toLowerCase();
      const found = (await db.prepare("SELECT t.identifier, t.title, t.status, t.due_date FROM tasks t WHERE (instr(lower(t.title), ?1) OR instr(lower(t.description), ?1) OR EXISTS (SELECT 1 FROM comments c WHERE c.task_id = t.id AND instr(lower(c.body), ?1)))" + extra + ' ORDER BY t.project_id, t.number LIMIT 20').bind(q).all()).results;
      out[asked[i]] = found.map((x) => ({ task: x.identifier, via: 'text', title: x.title, status: x.status, due_date: x.due_date || undefined }));
    }
    if (!out[asked[i]].length) missing.push(asked[i]);
  }
  return { links: out, missing, scope: (openOnly ? 'open tasks' : 'all tasks, closed included') + (p ? ' in ' + p.key : '') };
}

// What changed and who changed it: task changes and comments, newest first.
export async function projectActivity(db, env, f) {
  const p = f.project ? await findProject(db, f.project) : null;
  const sinceText = f.since ? String(f.since).trim() : today(env);
  const since = /^\d{4}-\d{2}-\d{2}$/.test(sinceText) ? startOfDay(env, normDate(sinceText, 'since')) : normTime(sinceText) || fail('since must be a date or a time');
  const limit = Math.min(Math.max(parseInt(f.limit, 10) || 100, 1), 1000);
  const where = (col, who) => ' WHERE ' + col + ' >= ?' + (p ? ' AND t.project_id = ?' : '') + (f.actor ? ' AND ' + who + ' = ?' : '');
  const args = [since].concat(p ? [p.id] : [], f.actor ? [String(f.actor)] : []);
  const rows = (await db.prepare(
    'SELECT a.at, a.actor, a.action, a.detail, t.identifier AS task, t.title, pr.key AS project FROM activity a JOIN tasks t ON t.id = a.task_id JOIN projects pr ON pr.id = t.project_id' + where('a.at', 'a.actor') +
    " UNION ALL SELECT c.created_at, c.author, 'commented', substr(c.body, 1, 300), t.identifier, t.title, pr.key FROM comments c JOIN tasks t ON t.id = c.task_id JOIN projects pr ON pr.id = t.project_id" + where('c.created_at', 'c.author') +
    ' ORDER BY 1 DESC LIMIT ?',
  ).bind(...args, ...args, limit).all()).results;
  const byActor = {};
  const events = rows.map((r) => {
    byActor[r.actor] = (byActor[r.actor] || 0) + 1;
    const e = { at: r.at, actor: r.actor, action: r.action, task: r.task, title: r.title };
    if (!p) e.project = r.project;
    if (r.action === 'commented') e.comment = r.detail;
    else if (r.detail) e.changes = JSON.parse(r.detail);
    return e;
  });
  return { project: p ? p.key : 'all', since, count: events.length, by_actor: byActor, events, note: 'Deleted tasks take their history with them.' };
}
