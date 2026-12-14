// MCP server over streamable HTTP: stateless, JSON responses, tools only.

import * as T from './tasks.js';
import { CORS, json } from './util.js';

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const INSTRUCTIONS = 'Task tracker for one person, organised by project. Start with overview or list_projects. ' +
  'Task ids look like KEY-12. Dates are YYYY-MM-DD. Statuses: ' + T.STATUSES.join(', ') + '. Priorities: ' + T.PRIORITIES.join(', ') + '. ' +
  'Pass actor on changes so the activity log shows who made them.';

const str = (description) => ({ type: 'string', description });
const F = {
  id: str('Task id like WEB-12. The Linear identifier of an imported task also works.'),
  project: str('Project key or name'),
  title: str('Short title'),
  description: str('Details or notes, Markdown'),
  status: { type: 'string', enum: T.STATUSES },
  priority: { type: 'string', enum: T.PRIORITIES },
  due_date: str('YYYY-MM-DD. An empty string clears it.'),
  url: str('External link, such as the Linear issue URL'),
  labels: { type: 'array', items: { type: 'string' } },
  parent: str('Id of the parent task, to make this a sub-task. An empty string clears it.'),
  actor: str('Who is making the change, e.g. claude or claude-code/web. Shown in the activity log.'),
  limit: { type: 'integer', description: 'Default 50, max 200' },
};
const TASK_FIELDS = { title: F.title, description: F.description, status: F.status, priority: F.priority, due_date: F.due_date, url: F.url, labels: F.labels, parent: F.parent };
const READ = { readOnlyHint: true }, WRITE = { readOnlyHint: false, destructiveHint: false };

function tool(name, title, description, properties, required, hints) {
  return { name, title, description, inputSchema: { type: 'object', properties: properties || {}, required: required || [] }, annotations: Object.assign({ title, openWorldHint: false }, hints) };
}

const TOOLS = [
  tool('overview', 'Overview', 'What needs attention now: open counts per project, overdue tasks, tasks due in the next 7 days, and what is in progress or blocked.', {}, [], READ),
  tool('list_projects', 'List projects', 'All projects with their key and open task count.', {}, [], READ),
  tool('save_project', 'Create or update a project', 'Creates a project when the key is new, otherwise updates the given fields. The key prefixes task ids and cannot change later.',
    { key: str('2 to 10 letters or digits, e.g. WEB'), name: str('Display name'), description: F.description, archived: { type: 'boolean' } }, ['key'], WRITE),
  tool('list_tasks', 'List tasks', 'Lists tasks with filters. Without a status filter only open tasks are returned.', {
    project: F.project,
    status: str('One or more of ' + T.STATUSES.join(', ') + ', comma separated. Or "open" (default) or "all".'),
    priority: str('One or more of ' + T.PRIORITIES.join(', ') + ', comma separated'),
    due: { type: 'string', enum: ['overdue', 'today', 'week', 'none'], description: 'week means due within the next 7 days' },
    due_before: str('YYYY-MM-DD, inclusive'), due_after: str('YYYY-MM-DD, inclusive'),
    label: str('Only tasks with this label'), parent: str('Only sub-tasks of this task id'),
    updated_since: str('Only tasks changed at or after this date or time'),
    query: str('Text to find in the title, description, id or comments'),
    sort: { type: 'string', enum: ['priority', 'due', 'updated', 'created'], description: 'Default priority' },
    limit: F.limit, offset: { type: 'integer' },
  }, [], READ),
  tool('search_tasks', 'Search tasks', 'Finds tasks whose title, description, id or comments contain the text. Includes done and canceled tasks unless open_only is true.',
    { query: str('Text to look for'), project: F.project, open_only: { type: 'boolean' }, limit: F.limit }, ['query'], READ),
  tool('get_task', 'Get a task', 'One task in full, with its description, comments, sub-tasks and activity log.', { id: F.id }, ['id'], READ),
  tool('create_task', 'Create a task', 'Adds a task to a project. Status defaults to todo and priority to none.',
    Object.assign({ project: F.project }, TASK_FIELDS, { actor: F.actor }), ['project', 'title'], WRITE),
  tool('update_task', 'Update a task', 'Changes the given fields of a task. Pass comment to add a note with the change, such as why it is blocked. Pass project to move it, which gives it a new id.',
    Object.assign({ id: F.id }, TASK_FIELDS, { project: str('Move the task to this project'), comment: str('Note to add to the task'), actor: F.actor }), ['id'], WRITE),
  tool('add_comment', 'Add a comment', 'Adds a comment or progress note to a task.', { id: F.id, body: str('The comment, Markdown'), actor: F.actor }, ['id', 'body'], WRITE),
  tool('delete_task', 'Delete a task', 'Deletes a task for good, with its comments and activity. To keep the record, set the status to canceled instead.', { id: F.id }, ['id'], { readOnlyHint: false, destructiveHint: true }),
  tool('import_tasks', 'Import tasks', 'Bulk create or update, made for migrating from Linear. Up to 25 tasks per call. A task whose linear_id or linear_identifier is already stored is updated, so an import can be repeated safely. Original timestamps and comments are kept.', {
    tasks: {
      type: 'array', maxItems: 25,
      items: {
        type: 'object', required: ['project', 'title'],
        properties: Object.assign({ project: F.project }, TASK_FIELDS, {
          status: str('A status name. Linear state types (unstarted, started, completed, canceled, triage) are mapped too.'),
          priority: str('A priority name, or the Linear number 0 to 4'),
          parent: str('Task id or Linear identifier of the parent task'),
          linear_id: str('Linear issue UUID'), linear_identifier: str('Linear issue key, e.g. ENG-123'),
          created_at: str('ISO time'), updated_at: str('ISO time'), started_at: str('ISO time'), completed_at: str('ISO time'),
          comments: { type: 'array', items: { type: 'object', required: ['body'], properties: { author: str('Name'), body: str('Text'), created_at: str('ISO time'), linear_id: str('Linear comment UUID') } } },
          meta: { type: 'object', description: 'Anything else worth keeping, e.g. assignee, estimate, cycle, Linear project' },
        }),
      },
    },
    actor: F.actor,
  }, ['tasks'], WRITE),
];

const RUN = {
  overview: (env) => T.overview(env.DB, env),
  list_projects: (env) => T.listProjects(env.DB),
  save_project: (env, a) => T.saveProject(env.DB, a),
  list_tasks: (env, a) => T.listTasks(env.DB, env, Object.assign({}, a, { limit: Math.min(parseInt(a.limit, 10) || 50, 200) })),
  search_tasks: (env, a) => T.listTasks(env.DB, env, { query: String(a.query || '').trim() || bad('query is required'), project: a.project, status: a.open_only ? 'open' : 'all', sort: 'updated', limit: Math.min(parseInt(a.limit, 10) || 50, 200) }),
  get_task: (env, a) => T.getTask(env.DB, a.id),
  create_task: (env, a, who) => T.createTask(env.DB, a, who),
  update_task: (env, a, who) => T.updateTask(env.DB, a.id, a, who),
  add_comment: (env, a, who) => T.addComment(env.DB, a.id, a.body, who),
  delete_task: (env, a) => T.deleteTask(env.DB, a.id),
  import_tasks: (env, a, who) => T.importTasks(env.DB, a.tasks, who),
};

function bad(message) { throw new T.UserError(message); }
const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } });
const content = (data, isError) => ({ content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data) }], isError: !!isError });

async function callTool(p, env, who) {
  const fn = RUN[p.name], a = p.arguments || {};
  if (!fn) return content('Unknown tool: ' + p.name, true);
  try {
    return content(await fn(env, a, String(a.actor || who).slice(0, 60)));
  } catch (e) {
    if (e instanceof T.UserError) return content(e.message, true);
    if (/UNIQUE constraint/.test(String(e && e.message))) return content('That already exists: a duplicate key, name or Linear id.', true);
    console.error(e && e.stack || e);
    return content('Internal error. See the Worker logs.', true);
  }
}

async function handle(m, env, who) {
  if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return rpcError(m && m.id, -32600, 'Invalid request');
  if (m.id === undefined || m.id === null) return null; // a notification: nothing to answer
  const p = m.params || {};
  switch (m.method) {
    case 'initialize':
      return ok(m.id, {
        protocolVersion: VERSIONS.includes(p.protocolVersion) ? p.protocolVersion : VERSIONS[1],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'claude-tasks', title: 'Tasks', version: '1.0.0' },
        instructions: INSTRUCTIONS,
      });
    case 'ping': return ok(m.id, {});
    case 'tools/list': return ok(m.id, { tools: TOOLS });
    case 'tools/call': return ok(m.id, await callTool(p, env, who));
    default: return rpcError(m.id, -32601, 'Method not found: ' + m.method);
  }
}

export async function handleMcp(request, env, who) {
  if (request.method !== 'POST') return new Response('Use POST', { status: 405, headers: Object.assign({ allow: 'POST' }, CORS) });
  let body;
  try { body = await request.json(); } catch (e) { return json(rpcError(null, -32700, 'Parse error'), 400, CORS); }
  const batch = Array.isArray(body), out = [];
  for (const m of batch ? body : [body]) {
    const r = await handle(m, env, who);
    if (r) out.push(r);
  }
  if (!out.length) return new Response(null, { status: 202, headers: CORS });
  return json(batch ? out : out[0], 200, CORS);
}
