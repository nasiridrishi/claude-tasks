# claude-tasks

A small task tracker that an AI assistant runs for one person. It is a Cloudflare Worker with a D1 database, a remote MCP server so Claude (chat, Claude Code, or any MCP client) can read and update tasks, and a plain web page for the owner to look at them.

It fits the Cloudflare free plan and has no runtime dependencies.

## Design

### Why this shape

- The assistant is the main user. Tools are few, take plain names (`WEB-12`, `in progress`, `high`) and return compact JSON.
- One Worker serves everything, so there is one URL, one database and nothing to keep running at home.
- Auth is one password that only the owner knows. MCP clients never see it: they get tokens through OAuth after the owner approves them in the browser.

### Data model (D1)

| Table | Holds |
| --- | --- |
| `projects` | `key` (prefix for task ids), `name`, `description`, `archived`, `next_number` |
| `tasks` | `identifier` (`KEY-number`), `title`, `description`, `status`, `priority`, `due_date`, `url`, `labels`, `parent_id`, timestamps, plus `linear_id`, `linear_identifier` and `meta` for imports |
| `comments` | notes on a task, with author and time |
| `activity` | who changed what and when (`field: [old, new]`) |
| `oauth_clients`, `auth_tokens`, `login_failures` | sign-in state. Tokens are stored as SHA-256 hashes only |

Statuses: `backlog`, `todo`, `in_progress`, `in_review`, `blocked`, `done`, `canceled`.
Priorities: `urgent`, `high`, `medium`, `low`, `none`, stored with Linear's numbers (1 to 4, and 0 for none).

The full schema is in [`schema.sql`](schema.sql).

### Routes

| Route | Purpose |
| --- | --- |
| `POST /mcp` | MCP server (streamable HTTP, stateless, JSON responses). Needs a bearer token |
| `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server` | OAuth discovery |
| `POST /register` | Dynamic client registration |
| `GET, POST /authorize` | Approval page: shows the app and asks for the password |
| `POST /token` | Code exchange (PKCE S256) and refresh |
| `/`, `/login`, `/logout`, `/revoke-all` | Web page and its session |
| `/api/state`, `/api/tasks/:id` | JSON for the web page (session cookie) |

### MCP tools

| Tool | What it does |
| --- | --- |
| `overview` | Open counts per project, overdue, due in 7 days, in progress, blocked |
| `list_projects`, `save_project` | See projects, add one, rename or archive |
| `list_tasks` | Filter by project, status, priority, due (`overdue`, `today`, `week`, `none`, or a date range), label, parent, text. Sort and page |
| `search_tasks` | Text search over titles, descriptions, ids and comments |
| `get_task` | One task with comments, sub-tasks and activity |
| `create_task`, `update_task`, `add_comment`, `delete_task` | Changes. Each takes an optional `actor` for the activity log |
| `import_tasks` | Bulk create or update, up to 25 per call, made for a Linear migration |

### Auth choices

- **MCP endpoint:** OAuth 2.1 authorization code flow with PKCE and dynamic client registration, which is what Claude custom connectors and Claude Code use. Access tokens last 1 hour, refresh tokens 90 days from last use.
- **Web page:** the same password, then a session cookie (`HttpOnly`, `Secure`, `SameSite=Lax`) for 30 days.
- **The password** is a Worker secret named `ADMIN_PASSWORD`. Until it is set (12 characters or more) nobody can sign in or connect. Wrong tries are limited to 5 per address and 30 in total per 15 minutes.
- **Optional:** a secret named `API_TOKEN` (32 characters or more) is accepted as a static bearer token, for a client that cannot do OAuth. It is off unless you set it.
- "Sign out everywhere" at the bottom of the web page removes every session and token. Do that after changing the password.

The OAuth server is written by hand to keep the Worker free of dependencies. Known simplifications: refresh tokens are not rotated, and there is one scope.

## Set up your own

You need a Cloudflare account and Node 20 or newer.

```sh
npm install
npx wrangler d1 create claude-tasks          # copy the database_id into wrangler.jsonc
npx wrangler d1 execute claude-tasks --remote --file schema.sql
npx wrangler d1 execute claude-tasks --remote --file seed.example.sql   # optional, edit it first
npx wrangler deploy
npx wrangler secret put ADMIN_PASSWORD        # pick a long passphrase
```

To keep your database id out of a public repo, copy `wrangler.jsonc` to `wrangler.local.jsonc` (ignored by git), put the id there and add `-c wrangler.local.jsonc` to each command.

Set `TIMEZONE` in your config to your own zone (for example `Europe/Berlin`) so that "today" and "overdue" follow your day.

### Connect Claude

- **Claude apps:** Settings, Connectors, Add custom connector, and enter `https://<your-worker-host>/mcp`. Claude opens the approval page, you enter the password and approve.
- **Claude Code:** `claude mcp add --transport http tasks https://<your-worker-host>/mcp`, then `/mcp` to sign in.

### Web page

Open `https://<your-worker-host>/` and sign in. It shows a board or a list, per project, with filters for status, priority, due date and text. Clicking a task shows its details, comments and activity, and lets you change its status.

## Importing from Linear

`import_tasks` takes Linear's fields almost as they are:

| Linear | Here |
| --- | --- |
| `id` (UUID) | `linear_id` |
| `identifier` (`ENG-123`) | `linear_identifier`. `get_task` finds the task by it afterwards |
| `url` | `url` |
| state type or name (`unstarted`, `started`, `completed`, `In Review`, ...) | `status`, mapped |
| `priority` 0 to 4 | `priority`, same numbers |
| `dueDate` | `due_date` |
| `labels` | `labels` |
| parent issue identifier | `parent` |
| `createdAt`, `updatedAt`, `startedAt`, `completedAt` | kept |
| comments | `comments` with author, body, time and Linear comment id |
| anything else (assignee, estimate, cycle, Linear project) | `meta` |

Running the same import again updates the tasks instead of duplicating them. Import parents before their sub-tasks, or run the import twice.

## Tests

```sh
npm test
```

This starts `wrangler dev` with a fresh local database and runs [`test/suite.js`](test/suite.js): OAuth discovery, registration, approval, PKCE, token refresh, the MCP protocol, every tool, and the web sign-in and API.

[`test/smoke-worker.js`](test/smoke-worker.js) runs the same suite against a live deployment from inside Cloudflare, through a service binding. Deploy it only for the length of the check.

## Limits

- One user. There are no accounts or sharing.
- Text search is a plain substring match, which is fine for a few thousand tasks.
- The free plan allows 100,000 requests a day and 5 GB in D1, far more than one person's tasks need.
