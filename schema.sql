-- claude-tasks schema (Cloudflare D1 / SQLite). Safe to run more than once.

CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,                  -- short prefix for task ids, e.g. WEB
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  description TEXT NOT NULL DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0,
  next_number INTEGER NOT NULL DEFAULT 1,    -- next task number in this project
  linear_id TEXT UNIQUE,                     -- Linear team or project this maps to, if any
  -- JSON: the project's rules, day capacity and Linear mirror mode
  settings TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  number INTEGER NOT NULL,
  identifier TEXT NOT NULL UNIQUE,           -- KEY-number, e.g. WEB-12
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'todo',       -- backlog, todo, in_progress, in_review, blocked, done, canceled
  priority INTEGER NOT NULL DEFAULT 0,       -- 0 none, 1 urgent, 2 high, 3 medium, 4 low (Linear's numbering)
  due_date TEXT,                             -- YYYY-MM-DD
  url TEXT,                                  -- external link, e.g. the Linear issue
  labels TEXT NOT NULL DEFAULT '[]',         -- JSON array of strings
  parent_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  linear_id TEXT UNIQUE,                     -- Linear issue UUID
  linear_identifier TEXT UNIQUE,             -- Linear issue key, e.g. ENG-123
  meta TEXT,                                 -- JSON: anything else kept from an import
  -- Minutes.
  estimate INTEGER,
  -- Who a blocked task waits on, and since when (YYYY-MM-DD).
  waiting_on TEXT,
  waiting_since TEXT,
  -- The last time import_tasks wrote this task from Linear.
  synced_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS tasks_project_status ON tasks(project_id, status);
CREATE INDEX IF NOT EXISTS tasks_status_due ON tasks(status, due_date);
CREATE INDEX IF NOT EXISTS tasks_parent ON tasks(parent_id);

CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  author TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  linear_id TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS comments_task ON comments(task_id);

CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,                      -- created, updated, imported
  detail TEXT,                               -- JSON: field -> [old, new]
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS activity_task ON activity(task_id);

-- Records a task points at: emails, chats, Jira or GitLab items, meetings, facts.
-- ref_key is the id in upper case, so a lookup by id ignores case.
CREATE TABLE IF NOT EXISTS task_links (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  -- email, chat, jira, gitlab, meeting, fact, ...
  kind TEXT NOT NULL,
  -- The id as written, e.g. EM-741.
  ref TEXT NOT NULL,
  ref_key TEXT NOT NULL,
  url TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (task_id, kind, ref_key)
);
CREATE INDEX IF NOT EXISTS task_links_ref ON task_links(ref_key);

-- Documents: Markdown pages that belong to a project. Their ids are shown as DOC-<id>.
CREATE TABLE IF NOT EXISTS documents (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',          -- Markdown
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS documents_project ON documents(project_id, updated_at);

-- Which tasks a document is linked to.
CREATE TABLE IF NOT EXISTS document_tasks (
  document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  PRIMARY KEY (document_id, task_id)
);
CREATE INDEX IF NOT EXISTS document_tasks_task ON document_tasks(task_id);

-- OAuth clients that registered themselves (dynamic client registration).
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  secret_hash TEXT,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,               -- JSON array
  created_at INTEGER NOT NULL,
  authorized_at INTEGER                      -- set the first time the owner approves this client
);

-- Authorization codes, access tokens, refresh tokens and web sessions. Only SHA-256 hashes are stored.
CREATE TABLE IF NOT EXISTS auth_tokens (
  hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                        -- code, access, refresh, session
  client_id TEXT,
  grant_id TEXT,
  data TEXT NOT NULL,                        -- JSON
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_tokens_expiry ON auth_tokens(expires_at);

CREATE TABLE IF NOT EXISTS login_failures (
  id INTEGER PRIMARY KEY,
  ip TEXT NOT NULL,
  at INTEGER NOT NULL
);
