// Brings a database made from an older schema.sql up to date. SQLite has no
// "ADD COLUMN IF NOT EXISTS", so schema.sql cannot add columns to a table that already exists;
// this checks once per Worker instance and adds what is missing, keeping the data.

import { parseEstimate } from './tasks.js';

const COLUMNS = {
  projects: { settings: "TEXT NOT NULL DEFAULT '{}'" },
  tasks: { estimate: 'INTEGER', waiting_on: 'TEXT', waiting_since: 'TEXT', synced_at: 'TEXT' },
};

let ready = null;

export function ensureSchema(db) {
  if (!ready) ready = migrate(db).catch((e) => { ready = null; throw e; });
  return ready;
}

async function migrate(db) {
  const added = [];
  for (const table of Object.keys(COLUMNS)) {
    const have = (await db.prepare('SELECT name FROM pragma_table_info(?)').bind(table).all()).results.map((r) => r.name);
    // A database with no tables yet is left to schema.sql.
    if (!have.length) return;
    for (const [col, type] of Object.entries(COLUMNS[table])) {
      if (have.includes(col)) continue;
      try {
        await db.prepare('ALTER TABLE ' + table + ' ADD COLUMN ' + col + ' ' + type).run();
        added.push(table + '.' + col);
      } catch (e) {
        // Another Worker instance added it a moment earlier, and ran the backfill with it.
        if (!/duplicate column/i.test(String(e && e.message))) throw e;
      }
    }
  }
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS task_links (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, kind TEXT NOT NULL, ref TEXT NOT NULL, ref_key TEXT NOT NULL, url TEXT, created_at TEXT NOT NULL, UNIQUE (task_id, kind, ref_key))"),
    db.prepare('CREATE INDEX IF NOT EXISTS task_links_ref ON task_links(ref_key)'),
  ]);

  // Tasks imported before synced_at existed were last synced when their latest import ran.
  if (added.includes('tasks.synced_at')) {
    await db.prepare("UPDATE tasks SET synced_at = (SELECT MAX(a.at) FROM activity a WHERE a.task_id = tasks.id AND a.action = 'imported') WHERE linear_id IS NOT NULL OR linear_identifier IS NOT NULL").run();
  }
  // Durations used to be kept as labels (15m, 1h). They become the estimate; the labels stay.
  if (added.includes('tasks.estimate')) {
    const rows = (await db.prepare("SELECT id, labels FROM tasks WHERE labels <> '[]'").all()).results;
    const stmts = [];
    for (const r of rows) {
      const minutes = JSON.parse(r.labels || '[]').map((l) => parseEstimate(l, true)).find((m) => m != null);
      if (minutes != null) stmts.push(db.prepare('UPDATE tasks SET estimate = ? WHERE id = ?').bind(minutes, r.id));
    }
    for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  }
}
