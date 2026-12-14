// Data layer: projects, tasks, comments and the activity log, on D1.

import { now, today } from './util.js';

export const STATUSES = ['backlog', 'todo', 'in_progress', 'in_review', 'blocked', 'done', 'canceled'];
export const PRIORITIES = ['none', 'urgent', 'high', 'medium', 'low']; // index is the stored value (Linear's numbering)

const CLOSED = "('done','canceled')";
const STATUS_ALIASES = { to_do: 'todo', unstarted: 'todo', triage: 'backlog', started: 'in_progress', doing: 'in_progress', review: 'in_review', completed: 'done', complete: 'done', closed: 'done', cancelled: 'canceled', duplicate: 'canceled' };
const PRIORITY_ALIASES = { no_priority: 'none', normal: 'medium' };
const PRIORITY_RANK = 'CASE t.priority WHEN 0 THEN 5 ELSE t.priority END';
const SELECT = 'SELECT t.*, p.key AS project_key, (SELECT x.identifier FROM tasks x WHERE x.id = t.parent_id) AS parent FROM tasks t JOIN projects p ON p.id = t.project_id';

// Errors the caller can fix. Their message is shown as it is.
export class UserError extends Error {}
const fail = (message) => { throw new UserError(message); };

const slug = (v) => String(v).trim().toLowerCase().replace(/[\s-]+/g, '_');
const marks = (list) => list.map(() => '?').join(', ');
const many = (v) => (v == null || v === '' ? [] : Array.isArray(v) ? v : String(v).split(','));

export function normStatus(v) {
  const s = slug(v), r = STATUS_ALIASES[s] || s;
  return STATUSES.includes(r) ? r : fail('Unknown status "' + v + '". Use one of: ' + STATUSES.join(', '));
}

export function normPriority(v) {
  if (/^[0-4]$/.test(String(v))) return Number(v);
  const s = slug(v), i = PRIORITIES.indexOf(PRIORITY_ALIASES[s] || s);
  return i >= 0 ? i : fail('Unknown priority "' + v + '". Use one of: ' + PRIORITIES.join(', '));
}

function normDate(v, field) {
  if (v == null || v === '') return null;
  const m = /^(\d{4}-\d{2}-\d{2})(T.*)?$/.exec(String(v).trim());
  return m && !isNaN(Date.parse(m[1])) ? m[1] : fail(field + ' must be a date like 2026-01-31');
}

function normTime(v) {
  const d = v ? new Date(v) : null;
  return d && !isNaN(d) ? d.toISOString() : null;
}

function text(v, field, max, required) {
  const s = v == null ? '' : String(v).trim();
  if (!s && required) fail(field + ' is required');
  if (s.length > max) fail(field + ' is too long (max ' + max + ' characters)');
  return s;
}

function shape(r, full) {
  const o = {
    id: r.identifier, project: r.project_key, title: r.title, status: r.status, priority: PRIORITIES[r.priority],
    due_date: r.due_date, url: r.url, labels: JSON.parse(r.labels || '[]'), parent: r.parent,
    linear_identifier: r.linear_identifier, updated_at: r.updated_at,
  };
  if (full) Object.assign(o, { description: r.description, created_at: r.created_at, started_at: r.started_at, completed_at: r.completed_at, linear_id: r.linear_id, meta: r.meta ? JSON.parse(r.meta) : null });
  for (const k in o) if (o[k] == null || o[k] === '' || (Array.isArray(o[k]) && !o[k].length)) delete o[k];
  return o;
}

// ---- projects ----

export async function listProjects(db) {
  const { results } = await db.prepare("SELECT p.key, p.name, p.description, p.archived, COUNT(t.id) AS total_tasks, COALESCE(SUM(t.status NOT IN ('done','canceled')), 0) AS open_tasks FROM projects p LEFT JOIN tasks t ON t.project_id = p.id GROUP BY p.id ORDER BY p.archived, p.name").all();
  return results.map((p) => Object.assign(p, { archived: !!p.archived }));
}

async function findProject(db, ref) {
  const v = String(ref || '').trim();
  const p = v && await db.prepare('SELECT * FROM projects WHERE key = upper(?1) OR name = ?1').bind(v).first();
  return p || fail('No project "' + v + '". Use list_projects to see them, or save_project to add one.');
}

// Creates the project when the key is new, otherwise updates the fields that were given.
export async function saveProject(db, a) {
  const key = String(a.key || '').trim().toUpperCase(), t = now();
  if (!/^[A-Z][A-Z0-9]{1,9}$/.test(key)) fail('key must be 2 to 10 letters or digits and start with a letter, like WEB');
  const cur = await db.prepare('SELECT * FROM projects WHERE key = ?').bind(key).first();
  const name = a.name === undefined && cur ? cur.name : text(a.name, 'name', 100, true);
  const description = a.description === undefined && cur ? cur.description : text(a.description, 'description', 2000);
  const archived = a.archived === undefined && cur ? cur.archived : a.archived ? 1 : 0;
  if (cur) await db.prepare('UPDATE projects SET name = ?, description = ?, archived = ?, updated_at = ? WHERE id = ?').bind(name, description, archived, t, cur.id).run();
  else await db.prepare('INSERT INTO projects (key, name, description, archived, linear_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(key, name, description, archived, a.linear_id ? String(a.linear_id) : null, t, t).run();
  return (await listProjects(db)).find((p) => p.key === key);
}

// ---- tasks ----

async function findTask(db, ref) {
  const r = typeof ref === 'number'
    ? await db.prepare(SELECT + ' WHERE t.id = ?').bind(ref).first()
    : await db.prepare(SELECT + ' WHERE t.identifier = upper(?1) OR upper(t.linear_identifier) = upper(?1) OR t.linear_id = ?1').bind(String(ref || '').trim()).first();
  return r || fail('No task found for "' + ref + '"');
}

export async function getTask(db, ref) {
  const r = await findTask(db, ref);
  const [comments, activity, subs] = await db.batch([
    db.prepare('SELECT author, body, created_at FROM comments WHERE task_id = ? ORDER BY created_at, id').bind(r.id),
    db.prepare('SELECT at, actor, action, detail FROM activity WHERE task_id = ? ORDER BY at DESC, id DESC LIMIT 50').bind(r.id),
    db.prepare('SELECT identifier AS id, title, status FROM tasks WHERE parent_id = ? ORDER BY number').bind(r.id),
  ]);
  const o = shape(r, true);
  o.comments = comments.results;
  o.activity = activity.results.map((x) => ({ at: x.at, actor: x.actor, action: x.action, changes: x.detail ? JSON.parse(x.detail) : undefined }));
  if (subs.results.length) o.subtasks = subs.results;
  return o;
}

export async function listTasks(db, env, f) {
  const where = [], args = [], day = today(env);
  const add = (sql, ...values) => { where.push(sql); args.push(...values); };

  if (f.project) add('t.project_id = ?', (await findProject(db, f.project)).id);

  const statuses = many(f.status).map(slug);
  if (statuses.includes('all')) { /* no status filter */ }
  else if (!statuses.length || statuses.includes('open')) add('t.status NOT IN ' + CLOSED);
  else add('t.status IN (' + marks(statuses) + ')', ...statuses.map(normStatus));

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

  if (f.label) add('EXISTS (SELECT 1 FROM json_each(t.labels) WHERE lower(value) = lower(?))', String(f.label));
  if (f.parent) add('t.parent_id = ?', (await findTask(db, f.parent)).id);
  if (f.updated_since) add('t.updated_at >= ?', normTime(f.updated_since) || fail('updated_since must be a date or time'));
  if (f.query) {
    const q = String(f.query).trim().toLowerCase();
    add("(instr(lower(t.title), ?) OR instr(lower(t.description), ?) OR instr(lower(t.identifier), ?) OR instr(lower(COALESCE(t.linear_identifier, '')), ?) OR EXISTS (SELECT 1 FROM comments c WHERE c.task_id = t.id AND instr(lower(c.body), ?)))", q, q, q, q, q);
  }

  const order = {
    priority: PRIORITY_RANK + ', t.due_date IS NULL, t.due_date, t.updated_at DESC',
    due: 't.due_date IS NULL, t.due_date, ' + PRIORITY_RANK,
    updated: 't.updated_at DESC',
    created: 't.created_at DESC',
  }[f.sort || 'priority'] || fail('sort must be priority, due, updated or created');
  const limit = Math.min(Math.max(parseInt(f.limit, 10) || 50, 1), 2000), offset = Math.max(parseInt(f.offset, 10) || 0, 0);
  const cond = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const [count, rows] = await db.batch([
    db.prepare('SELECT COUNT(*) AS n FROM tasks t' + cond).bind(...args),
    db.prepare(SELECT + cond + ' ORDER BY ' + order + ' LIMIT ? OFFSET ?').bind(...args, limit, offset),
  ]);
  return { total: count.results[0].n, offset, tasks: rows.results.map((r) => shape(r)) };
}

// What is on the plate right now, in one call.
export async function overview(db, env) {
  const pick = async (f) => (await listTasks(db, env, Object.assign({ limit: 25 }, f))).tasks;
  const counts = await db.prepare('SELECT p.key, t.status, COUNT(*) AS n FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.status NOT IN ' + CLOSED + ' GROUP BY p.key, t.status').all();
  const open = {};
  for (const r of counts.results) (open[r.key] = open[r.key] || {})[r.status] = r.n;
  return {
    today: today(env),
    open_by_project: open,
    overdue: await pick({ due: 'overdue', sort: 'due' }),
    due_in_7_days: await pick({ due: 'week', sort: 'due' }),
    in_progress: await pick({ status: 'in_progress,in_review' }),
    blocked: await pick({ status: 'blocked' }),
  };
}

// Turns tool or API input into column values. Only the fields that were given are returned.
async function parse(db, a) {
  const c = {};
  if (a.title !== undefined) c.title = text(a.title, 'title', 500, true);
  if (a.description !== undefined) c.description = text(a.description, 'description', 50000);
  if (a.status != null) c.status = normStatus(a.status);
  if (a.priority !== undefined) c.priority = normPriority(a.priority == null ? 'none' : a.priority);
  if (a.due_date !== undefined) c.due_date = normDate(a.due_date, 'due_date');
  if (a.url !== undefined) {
    c.url = text(a.url, 'url', 2000) || null;
    if (c.url && !/^https?:\/\//i.test(c.url)) fail('url must start with http:// or https://');
  }
  if (a.labels !== undefined) c.labels = JSON.stringify([...new Set(many(a.labels).map((x) => String(x).trim()).filter(Boolean))].slice(0, 20));
  if (a.parent !== undefined) c.parent_id = a.parent ? (await findTask(db, a.parent)).id : null;
  return c;
}

export async function createTask(db, a, actor) {
  const p = await findProject(db, a.project), t = now();
  const c = Object.assign({ status: 'todo' }, await parse(db, a), { created_at: t, updated_at: t });
  if (!c.title) fail('title is required');
  if (c.status === 'in_progress' || c.status === 'in_review') c.started_at = t;
  if (c.status === 'done' || c.status === 'canceled') c.completed_at = t;
  const cols = Object.keys(c);
  const [inserted] = await db.batch([
    db.prepare('INSERT INTO tasks (project_id, number, identifier, ' + cols.join(', ') + ") SELECT id, next_number, key || '-' || next_number, " + marks(cols) + ' FROM projects WHERE id = ? RETURNING id').bind(...cols.map((k) => c[k]), p.id),
    db.prepare('UPDATE projects SET next_number = next_number + 1 WHERE id = ?').bind(p.id),
  ]);
  const id = inserted.results[0].id;
  await db.prepare("INSERT INTO activity (task_id, actor, action, at) VALUES (?, ?, 'created', ?)").bind(id, actor, t).run();
  return shape(await findTask(db, id), true);
}

export async function addComment(db, ref, body, actor) {
  const cur = typeof ref === 'object' ? ref : await findTask(db, ref), t = now();
  await db.batch([
    db.prepare('INSERT INTO comments (task_id, author, body, created_at) VALUES (?, ?, ?, ?)').bind(cur.id, actor, text(body, 'comment', 20000, true), t),
    db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').bind(t, cur.id),
  ]);
  return { id: cur.identifier, commented_at: t };
}

export async function updateTask(db, ref, a, actor) {
  const cur = await findTask(db, ref), c = await parse(db, a), t = now(), diff = {}, stmts = [];
  for (const k of Object.keys(c)) {
    if (c[k] === cur[k]) delete c[k];
    else diff[k] = k === 'description' ? 'edited' : k === 'priority' ? [PRIORITIES[cur[k]], PRIORITIES[c[k]]] : k === 'parent_id' ? a.parent || null : [cur[k], c[k]];
  }
  if (c.parent_id === cur.id) fail('A task cannot be its own parent');
  if (c.status) {
    if ((c.status === 'in_progress' || c.status === 'in_review') && !cur.started_at) c.started_at = t;
    c.completed_at = c.status === 'done' || c.status === 'canceled' ? t : null;
  }
  const move = a.project !== undefined ? await findProject(db, a.project) : null;
  if (move && move.id !== cur.project_id) {
    // Moving to another project gives the task a new id in that project.
    diff.project = [cur.project_key, move.key];
    stmts.push(
      db.prepare("UPDATE tasks SET project_id = ?1, number = (SELECT next_number FROM projects WHERE id = ?1), identifier = (SELECT key || '-' || next_number FROM projects WHERE id = ?1) WHERE id = ?2").bind(move.id, cur.id),
      db.prepare('UPDATE projects SET next_number = next_number + 1 WHERE id = ?').bind(move.id),
    );
  }
  if (Object.keys(diff).length) {
    c.updated_at = t;
    const cols = Object.keys(c);
    stmts.unshift(db.prepare('UPDATE tasks SET ' + cols.map((k) => k + ' = ?').join(', ') + ' WHERE id = ?').bind(...cols.map((k) => c[k]), cur.id));
    stmts.push(db.prepare("INSERT INTO activity (task_id, actor, action, detail, at) VALUES (?, ?, 'updated', ?, ?)").bind(cur.id, actor, JSON.stringify(diff), t));
    await db.batch(stmts);
  }
  if (a.comment) await addComment(db, cur, a.comment, actor);
  return shape(await findTask(db, cur.id), true);
}

export async function deleteTask(db, ref) {
  const cur = await findTask(db, ref);
  await db.prepare('DELETE FROM tasks WHERE id = ?').bind(cur.id).run();
  return { deleted: cur.identifier, title: cur.title };
}

// Bulk create or update, made for the Linear migration. A task that carries a linear_id or
// linear_identifier already in the database is updated in place, so an import can be run again.
export async function importTasks(db, items, actor) {
  if (!Array.isArray(items) || !items.length) fail('tasks must be a non-empty array');
  if (items.length > 25) fail('Send at most 25 tasks per call, then call again with the next batch.');
  const t = now(), byRef = {}, byId = {}, stmts = [], comments = [], parents = [], ids = [];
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
    for (const cm of it.comments || []) {
      if (cm && cm.body) comments.push({ task: identifier, author: String(cm.author || 'import'), body: String(cm.body), created_at: normTime(cm.created_at) || t, linear_id: cm.linear_id ? String(cm.linear_id) : null });
    }
    if (it.parent) parents.push({ c: identifier, p: String(it.parent) });
  }

  for (const id in byId) stmts.push(db.prepare('UPDATE projects SET next_number = MAX(next_number, ?) WHERE id = ?').bind(byId[id].next_number, byId[id].id));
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
