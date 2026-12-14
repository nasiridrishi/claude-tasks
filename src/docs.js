// Documents: Markdown pages that belong to a project and can be linked to tasks.

import { fail, findProject, findTask, text } from './tasks.js';
import { now } from './util.js';

const MAX = 200000; // characters in one document
const SELECT = 'SELECT d.id, d.title, d.created_by, d.updated_by, d.created_at, d.updated_at, length(d.content) AS size, p.key AS project_key, ' +
  '(SELECT json_group_array(identifier) FROM (SELECT t.identifier FROM document_tasks x JOIN tasks t ON t.id = x.task_id WHERE x.document_id = d.id ORDER BY t.project_id, t.number)) AS tasks';
const FROM = ' FROM documents d JOIN projects p ON p.id = d.project_id';

function shape(r) {
  const o = { id: 'DOC-' + r.id, project: r.project_key, title: r.title, tasks: JSON.parse(r.tasks || '[]'), size: r.size, created_by: r.created_by, updated_by: r.updated_by, created_at: r.created_at, updated_at: r.updated_at };
  if (r.content !== undefined) o.content = r.content;
  if (!o.tasks.length) delete o.tasks;
  return o;
}

async function findDoc(db, ref) {
  const m = /^(?:DOC-)?(\d{1,15})$/i.exec(String(ref == null ? '' : ref).trim());
  const r = m && await db.prepare(SELECT + ', d.content, d.project_id' + FROM + ' WHERE d.id = ?').bind(Number(m[1])).first();
  return r || fail('No document found for "' + ref + '". Use list_documents to see them.');
}

// Markdown is kept as written, apart from line endings and space at the very end.
function body(v, field) {
  const s = v == null ? '' : String(v).replace(/\r\n?/g, '\n').replace(/\s+$/, '');
  if (s.length > MAX) fail(field + ' is too long (max ' + MAX + ' characters)');
  return s;
}

async function taskIds(db, list) {
  const refs = Array.isArray(list) ? list : String(list == null ? '' : list).split(',');
  const ids = [];
  for (const ref of refs.map((x) => String(x).trim()).filter(Boolean).slice(0, 50)) {
    const t = await findTask(db, ref);
    if (!ids.includes(t.id)) ids.push(t.id);
  }
  return ids;
}

// The list leaves the text out. Read one document with getDocument.
export async function listDocuments(db, f) {
  const where = [], args = [];
  if (f.project) { where.push('d.project_id = ?'); args.push((await findProject(db, f.project)).id); }
  if (f.task) { where.push('EXISTS (SELECT 1 FROM document_tasks x WHERE x.document_id = d.id AND x.task_id = ?)'); args.push((await findTask(db, f.task)).id); }
  if (f.query) {
    const q = String(f.query).trim().toLowerCase();
    where.push('(instr(lower(d.title), ?) OR instr(lower(d.content), ?))');
    args.push(q, q);
  }
  const limit = Math.min(Math.max(parseInt(f.limit, 10) || 50, 1), 500);
  const cond = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const [count, rows] = await db.batch([
    db.prepare('SELECT COUNT(*) AS n FROM documents d' + cond).bind(...args),
    db.prepare(SELECT + FROM + cond + ' ORDER BY d.updated_at DESC, d.id DESC LIMIT ?').bind(...args, limit),
  ]);
  return { total: count.results[0].n, documents: rows.results.map(shape) };
}

export async function getDocument(db, ref) {
  return shape(await findDoc(db, ref));
}

// Creates a document when no id is given, otherwise changes the fields that were given.
export async function saveDocument(db, a, actor) {
  const t = now(), stmts = [];
  let id;
  if (a.content != null && a.append != null) fail('Send content to replace the text or append to add to it, not both');
  if (a.id == null || a.id === '') {
    const p = await findProject(db, a.project);
    const links = a.tasks === undefined ? [] : await taskIds(db, a.tasks);
    const made = await db.prepare('INSERT INTO documents (project_id, title, content, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id')
      .bind(p.id, text(a.title, 'title', 300, true), body(a.content != null ? a.content : a.append, 'content'), actor, actor, t, t).first();
    id = made.id;
    for (const task of links) stmts.push(db.prepare('INSERT OR IGNORE INTO document_tasks (document_id, task_id) VALUES (?, ?)').bind(id, task));
  } else {
    const cur = await findDoc(db, a.id), c = {};
    id = cur.id;
    if (a.title !== undefined) c.title = text(a.title, 'title', 300, true);
    if (a.content != null) c.content = body(a.content, 'content');
    else if (a.append != null && String(a.append).trim()) c.content = body(cur.content + (cur.content ? '\n\n' : '') + String(a.append).replace(/^\n+/, ''), 'content');
    if (a.project !== undefined) c.project_id = (await findProject(db, a.project)).id;
    for (const k of Object.keys(c)) if (c[k] === cur[k]) delete c[k];
    let relinked = false;
    if (a.tasks !== undefined) {
      const links = await taskIds(db, a.tasks);
      const had = (await db.prepare('SELECT task_id FROM document_tasks WHERE document_id = ? ORDER BY task_id').bind(id).all()).results.map((x) => x.task_id);
      if (had.join() !== links.slice().sort((x, y) => x - y).join()) {
        relinked = true;
        stmts.push(db.prepare('DELETE FROM document_tasks WHERE document_id = ?').bind(id));
        for (const task of links) stmts.push(db.prepare('INSERT OR IGNORE INTO document_tasks (document_id, task_id) VALUES (?, ?)').bind(id, task));
      }
    }
    if (Object.keys(c).length || relinked) {
      Object.assign(c, { updated_by: actor, updated_at: t });
      const cols = Object.keys(c);
      stmts.unshift(db.prepare('UPDATE documents SET ' + cols.map((k) => k + ' = ?').join(', ') + ' WHERE id = ?').bind(...cols.map((k) => c[k]), id));
    }
  }
  if (stmts.length) await db.batch(stmts);
  return shape(await findDoc(db, id));
}

export async function deleteDocument(db, ref) {
  const cur = await findDoc(db, ref);
  await db.prepare('DELETE FROM documents WHERE id = ?').bind(cur.id).run();
  return { deleted: 'DOC-' + cur.id, title: cur.title };
}
