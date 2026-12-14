# claude-tasks

A small task tracker that an AI assistant runs for one person. It is a Cloudflare Worker with a D1 database, a remote MCP server so Claude (chat, Claude Code, or any MCP client) can read and update tasks, the same tools over plain HTTP with a command-line client for scripts and hooks, and a plain web page for the owner to look at them.

It fits the Cloudflare free plan and has no runtime dependencies.

## Design

### Why this shape

- The assistant is the main user. Tools are few, take plain names (`WEB-12`, `in progress`, `high`) and return compact JSON.
- One Worker serves everything, so there is one URL, one database and nothing to keep running at home.
- Auth is one password that only the owner knows. MCP clients never see it: they get tokens through OAuth after the owner approves them in the browser.

### Data model (D1)

| Table | Holds |
| --- | --- |
| `projects` | `key` (prefix for task ids), `name`, `description`, `archived`, `next_number`, `settings` (the project's rules, day capacity and Linear mirror mode, as JSON) |
| `tasks` | `identifier` (`KEY-number`), `title`, `description`, `status`, `priority`, `due_date`, `estimate` (minutes), `waiting_on` and `waiting_since`, `url`, `labels`, `parent_id`, timestamps, plus `linear_id`, `linear_identifier`, `synced_at` and `meta` for imports |
| `task_links` | records a task points at: `kind` (email, chat, jira, gitlab, meeting, fact, ...), the record's id and an optional URL. Looked up by id in either direction |
| `comments` | notes on a task, with author and time |
| `documents` | Markdown documents per project: `number` (shown as `DOC-number`), `title`, `content`, who created and last changed it |
| `document_tasks` | links between documents and tasks |
| `activity` | who changed what and when (`field: [old, new]`) |
| `oauth_clients`, `auth_tokens`, `login_failures` | sign-in state. Tokens are stored as SHA-256 hashes only |

Statuses: `backlog`, `todo`, `in_progress`, `in_review`, `blocked`, `done`, `canceled`.
Priorities: `urgent`, `high`, `medium`, `low`, `none`, stored with Linear's numbers (1 to 4, and 0 for none).

The full schema is in [`schema.sql`](schema.sql).

### Routes

| Route | Purpose |
| --- | --- |
| `POST /mcp` | MCP server (streamable HTTP, stateless, JSON responses). Needs a bearer token |
| `GET /v1`, `GET, POST /v1/<tool>` | The MCP tools over plain HTTP, for scripts. Needs a bearer token: see [Scripts and hooks](#scripts-and-hooks) |
| `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server` | OAuth discovery |
| `POST /register` | Dynamic client registration |
| `GET, POST /authorize` | Approval page: shows the app and asks for the password |
| `POST /token` | Code exchange (PKCE S256) and refresh |
| `/`, `/login`, `/logout`, `/revoke-all` | Web page and its session |
| `/api/state`, `/api/tasks/:id`, `/api/docs`, `/api/docs/:id` | JSON for the web page (session cookie) |

### MCP tools

| Tool | What it does |
| --- | --- |
| `overview` | Open counts per project, overdue work, overdue tasks that are blocked (kept apart), due today, due in 7 days, in progress, blocked |
| `list_projects`, `save_project` | See projects, add one, rename or archive, set its [rules](#project-rules) |
| `list_tasks` | Filter by project, status, priority, due (`overdue`, `today`, `week`, `none`, or a date range), label, parent, who it waits on, linked record, text. Sort and page. A due filter leaves blocked tasks out unless `include_blocked` is set. The answer counts matches by status and says what it covered |
| `search_tasks` | Text search over titles, descriptions, ids, Linear ids, comments and link ids, closed tasks included unless `open_only` |
| `get_task` | One task with comments, links, sub-tasks and activity |
| `create_task`, `update_task`, `add_comment`, `delete_task` | Changes. Each takes an optional `actor` for the activity log. `update_task` changes only the fields passed. `update_task` and `add_comment` take `ids` to do the same to several tasks, all or none |
| `import_tasks` | Bulk create or update, up to 25 per call, made for a Linear migration |
| `plan_day` | A day's open work (overdue included) against the hours it holds, in priority order: what fits, what does not, what has no estimate, what is waiting. Also overdue counts by status |
| `export_tasks` | Every task in a project, closed ones included, in one answer, optionally with comments |
| `lookup_links` | For each record id (`EM-741`, `jira:VCE-118`), the tasks that link to it, and the ids no task covers |
| `project_activity` | What changed in a project since a day or time, and who changed it: task changes and comments |
| `list_documents`, `get_document` | Documents by project, linked task or text, and one document in full |
| `save_document`, `delete_document` | Create or change a Markdown document (replace the text or append to it, set its project and linked tasks), or remove one. Each takes an optional `actor` |

### Auth choices

- **MCP endpoint:** OAuth 2.1 authorization code flow with PKCE and dynamic client registration, which is what Claude custom connectors and Claude Code use. Access tokens last 1 hour, refresh tokens 90 days from last use.
- **Web page:** the same password, then a session cookie (`HttpOnly`, `Secure`, `SameSite=Lax`) for 30 days.
- **The password** is a Worker secret named `ADMIN_PASSWORD`. Until it is set (12 characters or more) nobody can sign in or connect. Wrong tries are limited to 5 per address and 30 in total per 15 minutes.
- **Optional:** a secret named `API_TOKEN` (32 characters or more) is accepted as a static bearer token, for a client that cannot do OAuth. It is off unless you set it.
- The web page has a plain "Sign out" only. To sign out everywhere and disconnect every app, for example after changing the password, clear the tokens from a terminal: `npx wrangler d1 execute claude-tasks --remote --command "DELETE FROM auth_tokens"`. The `/revoke-all` route does the same for a signed-in session, but no button on the page calls it.

The OAuth server is written by hand to keep the Worker free of dependencies. Known simplifications: refresh tokens are not rotated, and there is one scope.

## Project rules

A project can refuse bad input, so that every client (Claude, the web page, a script) gets the same refusal with the same message. Set them with `save_project` and a `settings` object; it is merged into what is there, and `null` or `false` removes a setting.

| Setting | Effect |
| --- | --- |
| `require_due_date: true` | A new task needs a due date, and an update cannot clear one |
| `title_prefixes` | A list such as `["COM", "DOC"]`, or an object of code to meaning. Titles start with one of them and a colon, as in `COM: Reply to Swathi`. The refusal lists the codes and their meanings |
| `duplicate_check: true` | A new task whose title shares at least half of its meaningful words with an open task in the project is refused, naming the similar tasks. `force: true` creates it anyway |
| `no_dashes: true` | Em and en dashes are refused in titles, descriptions, comments and `waiting_on` |
| `blocked_needs_waiting_on: true` | A task set to blocked must say who it waits on |
| `day_capacity` | Minutes, or a duration like `8h`, that `plan_day` fills. Default 8 hours |
| `mirror: "linear"` | Linear is the record for the imported tasks: see [below](#linear-mirror-mode) |

`import_tasks` skips the rules, since it copies what Linear holds.

```json
{"key": "VEO", "settings": {"require_due_date": true, "title_prefixes": ["COM", "DOC", "CHG", "INV", "REV", "ACC"], "duplicate_check": true, "no_dashes": true}}
```

### Estimates, waiting and links

- `estimate` is stored in minutes. It takes a number of minutes or a duration such as `15m`, `1h` or `1h30m`. A task created or imported with a duration label (`30m`) and no estimate gets the label's value.
- `waiting_on` names who a blocked task waits on. `waiting_since` is set to today the first time a blocked task has someone to wait on, or when that person changes; a blocked task also shows `waiting_days`. Leaving blocked clears both, unless the same change sets them.
- `links` are `{kind, id, url}` objects or `"kind:id"` strings: `email:EM-741`, `jira:VCE-118`, `gitlab:#27`, `meeting:MTG-080`. `update_task` adds with `links` and removes with `unlink`. `get_task` shows what a task links to; `lookup_links` and `list_tasks` with `link` find the tasks for a record. `lookup_links` with `text_fallback` also searches titles, descriptions and comments, for tasks written before links existed.

## Linear mirror mode

Imported tasks keep `linear_identifier`, and `get_task` finds them by it (`MON-12`). Each import stamps the task with the time of that sync (`linear_synced_at`).

While a project has `"mirror": "linear"`, each of its tasks says which system is its record: `record: "linear"` for a task that came from Linear, `record: "delta"` for one created here. A change to the status or due date of a Linear-record task is refused with a message that names its Linear id and last sync, unless `allow_mirror_edit: true` is passed; other fields can change. The web page shows such a task as "Mirrored from Linear". Setting `mirror` to `null` ends mirror mode.

## Scripts and hooks

Every MCP tool is also at `/v1/<tool>`, with the same arguments, rules and messages:

- `GET /v1` lists the tools and their arguments.
- `GET /v1/<tool>?arg=value` runs a read-only tool. A list argument takes commas: `?ids=EM-741,EM-742`.
- `POST /v1/<tool>` with a JSON object runs any tool.
- A refusal is a `400` with `{"error": "..."}`. Send `X-Actor: <name>` (or an `actor` argument) so the activity log says which script made a change.
- `GET /v1/export_tasks?project=VEO&format=ndjson` streams one task per line.

The bearer token is the `API_TOKEN` secret (32 characters or more), or an OAuth access token. To set one:

```sh
openssl rand -hex 32                     # copy the output
npx wrangler secret put API_TOKEN        # paste it
mkdir -p ~/.config/delta && chmod 700 ~/.config/delta
printf '{"url": "https://<your-worker-host>", "token": "<the token>", "actor": "scripts"}\n' > ~/.config/delta/config.json
chmod 600 ~/.config/delta/config.json
```

```sh
curl -s -H "Authorization: Bearer $TOKEN" "https://<your-worker-host>/v1/lookup_links?ids=EM-741"
curl -s -H "Authorization: Bearer $TOKEN" -H "X-Actor: emails.py" -H "content-type: application/json" \
  -d '{"ids": ["VEO-441", "VEO-442"], "status": "done", "comment": "Sent EM-741"}' https://<your-worker-host>/v1/update_task
```

### The `delta` command

[`bin/delta.mjs`](bin/delta.mjs) is a client for `/v1` with no dependencies (Node 18 or newer). `npm link` in this folder puts `delta` on the path. It reads `DELTA_URL`, `DELTA_TOKEN` and `DELTA_ACTOR`, or `~/.config/delta/config.json`. Its commands follow `task.py`'s, so a `task.py` command line works with `delta` in its place: the project key or name where `task.py` takes the repo, and the task number after it (or a full id such as `VEO-441`).

```sh
delta list VEO [--state open|closed|all] [--due today]
delta add VEO "COM: Reply to Swathi" --due 2026-12-15 --priority High --duration 45m --link email:EM-741
delta update VEO 441 --status Blocked --waiting-on Enviri
delta done VEO 441,442 --comment "Sent EM-741"
delta comment VEO 441 "Sent the corrections to Vanessa"
delta show VEO 441
delta links EM-741 EM-742      # exits 3 when an id has no task
delta day VEO                  # today's work against the day's capacity
delta activity VEO --since 2026-12-14
delta export VEO --comments > veo.json
delta call <tool> '<json>'     # any tool
```

`--workstream` is taken as a label, and `--label` adds to the task's labels. A refusal prints `delta: <the message>` and exits 1, as `task.py` does. `--json` prints the answer as JSON.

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

Open `https://<your-worker-host>/` and sign in. The page is modeled on Linear's dark app: projects in a sidebar, tasks as dense rows grouped by status (or as a board), with status and priority icons, labels on every row, and filters for status, priority, due date, label and text. Click a status or priority icon to change it in place. The list puts work in progress first and blocked tasks last among the open groups. A due date one day either side of today reads Yesterday, Today or Tomorrow, worked out in your `TIMEZONE`. Opening a task shows its description, sub-tasks, linked documents, comments and activity.

Keyboard: `J` and `K` move, `Enter` opens, `S` and `P` change status and priority, `/` filters, `Ctrl K` (or `Cmd K`) opens a command palette that finds tasks, documents, projects and actions, and `Esc` closes.

The Docs view lists the Markdown documents of each project. A document can be linked to tasks, and it then shows on each of those tasks. Task ids written in the text open the task when clicked. Documents can be written and edited on the page (`E` edits, `Ctrl Enter` saves) and by any MCP client through the document tools.

### Updating an older install

Documents need two tables that older installs do not have. Run the schema once more before you deploy. It only adds what is missing and keeps your data.

```sh
npx wrangler d1 execute claude-tasks --remote --file schema.sql
npx wrangler deploy
```

The columns for settings, estimates, waiting and Linear sync, and the links table, are added by the Worker itself on its first request after the deploy, since SQLite cannot add a column only when it is missing. At that point tasks imported earlier get the time of their last import as `linear_synced_at`, and tasks with a duration label get it as their estimate. Their labels stay.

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

This first runs [`test/dates.mjs`](test/dates.mjs), which checks the day and the due words around midnight in a few time zones, and [`test/units.mjs`](test/units.mjs), which checks durations, link ids and the start of a local day. It then starts `wrangler dev` with a fresh local database and runs [`test/suite.js`](test/suite.js): OAuth discovery, registration, approval, PKCE, token refresh, the MCP protocol, every tool, the project rules, mirror mode, the HTTP API, and the web sign-in and API.

[`test/smoke-worker.js`](test/smoke-worker.js) runs the same suite against a live deployment from inside Cloudflare, through a service binding. Deploy it only for the length of the check.

## Limits

- One user. There are no accounts or sharing. There is one `API_TOKEN`: scripts tell themselves apart by their actor, not by their token.
- Deleting a task deletes its history, so `project_activity` does not show deletions.
- Text search is a plain substring match, which is fine for a few thousand tasks.
- The free plan allows 100,000 requests a day and 5 GB in D1, far more than one person's tasks need.
