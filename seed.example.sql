-- Example projects. Edit the keys and names, then run:
--   npx wrangler d1 execute claude-tasks --remote --file seed.example.sql
INSERT OR IGNORE INTO projects (key, name, description, created_at, updated_at) VALUES
  ('WORK', 'Work', 'Client and day-job tasks', datetime('now'), datetime('now')),
  ('HOME', 'Personal', 'Everything else', datetime('now'), datetime('now'));
