// MCP server over streamable HTTP: stateless, JSON responses, tools only.

import * as D from './docs.js';
import * as T from './tasks.js';
import { CORS, json } from './util.js';
import * as V from './views.js';

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const INSTRUCTIONS = 'Task tracker for one person, organised by project. Start with overview or list_projects. ' +
  'Task ids look like KEY-12. Dates are YYYY-MM-DD. Statuses: ' + T.STATUSES.join(', ') + '. Priorities: ' + T.PRIORITIES.join(', ') + '. ' +
  'Pass actor on changes so the activity log shows who made them. Updates change only the fields you pass. ' +
  'Projects can set rules (save_project settings) that refuse a task without a due date, without a title prefix, or too like an open one; the refusal says what to fix. ' +
  'Tasks link to other records (emails, chats, Jira, meetings) by kind and id; lookup_links finds the tasks for a record. ' +
  'Documents are Markdown pages that belong to a project, for notes, plans and handovers. Their ids look like DOC-3.';

const str = (description) => ({ type: 'string', description });
const F = {
  id: str('Task id like WEB-12. The Linear identifier of an imported task also works.'),
  project: str('Project key or name'),
  title: str('Short title'),
  description: str('Details or notes, Markdown'),
  status: { type: 'string', enum: T.STATUSES },
  priority: { type: 'string', enum: T.PRIORITIES },
  due_date: str('YYYY-MM-DD. An empty string clears it, unless the project requires due dates.'),
  estimate: str('Minutes as a number, or a duration like 15m, 1h or 1h30m. Stored and returned as minutes. An empty string clears it.'),
  waiting_on: str('Who a blocked task waits on, e.g. Enviri. waiting_since is set to today when it is first set on a blocked task. Leaving blocked clears both. An empty string clears it.'),
  waiting_since: str('YYYY-MM-DD the wait started, when it was not today'),
  links: {
    type: 'array', maxItems: 50,
    description: 'Records this task points at, as {kind, id, url} or "kind:id", e.g. "email:EM-741", "jira:VCE-118", "gitlab:#27", "meeting:MTG-080". kind is one lowercase word.',
    items: { anyOf: [{ type: 'string' }, { type: 'object', required: ['kind', 'id'], properties: { kind: str('email, chat, jira, gitlab, meeting, fact, ...'), id: str('The record id'), url: str('Optional link') } }] },
  },
  url: str('External link, such as the Linear issue URL'),
  labels: { type: 'array', items: { type: 'string' } },
  parent: str('Id of the parent task, to make this a sub-task. An empty string clears it.'),
  actor: str('Who is making the change, e.g. claude or claude-code/web. Shown in the activity log.'),
  limit: { type: 'integer', description: 'Default 50, max 200' },
};
const TASK_FIELDS = { title: F.title, description: F.description, status: F.status, priority: F.priority, due_date: F.due_date, estimate: F.estimate, waiting_on: F.waiting_on, waiting_since: F.waiting_since, url: F.url, labels: F.labels, parent: F.parent, links: F.links };
const IDS = { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'Several task ids, to apply the same thing to each. All of them change, or none do.' };
export const READ = { readOnlyHint: true }, WRITE = { readOnlyHint: false, destructiveHint: false };

function tool(name, title, description, properties, required, hints) {
  return { name, title, description, inputSchema: { type: 'object', properties: properties || {}, required: required || [] }, annotations: Object.assign({ title, openWorldHint: false }, hints) };
}

export const TOOLS = [
  tool('overview', 'Overview', 'What needs attention now: open counts per project, overdue work, overdue tasks that are blocked (overdue_waiting), what is due today and in the next 7 days, and what is in progress or blocked. Blocked tasks are kept out of the due lists.', {}, [], READ),
  tool('list_projects', 'List projects', 'All projects with their key and open task count.', {}, [], READ),
  tool('save_project', 'Create or update a project', 'Creates a project when the key is new, otherwise updates the given fields. The key prefixes task ids and cannot change later. settings are merged into the current ones; null or false removes one.',
    { key: str('2 to 10 letters or digits, e.g. WEB'), name: str('Display name'), description: F.description, archived: { type: 'boolean' },
      settings: { type: 'object', description: 'Rules every client gets the same refusal from, and project options:\n' + Object.entries(T.SETTINGS).map(([k, v]) => k + ': ' + v).join('\n') } }, ['key'], WRITE),
  tool('list_tasks', 'List tasks', 'Lists tasks with filters. Without a status filter only open tasks are returned. A due filter leaves blocked tasks out, since they cannot be worked, unless include_blocked is true or status names blocked. The answer counts the matches by status and says what it covered (scope).', {
    project: F.project,
    status: str('One or more of ' + T.STATUSES.join(', ') + ', comma separated. Or "open" (default) or "all".'),
    priority: str('One or more of ' + T.PRIORITIES.join(', ') + ', comma separated'),
    due: { type: 'string', enum: ['overdue', 'today', 'week', 'none'], description: 'week means due within the next 7 days' },
    due_before: str('YYYY-MM-DD, inclusive'), due_after: str('YYYY-MM-DD, inclusive'),
    include_blocked: { type: 'boolean', description: 'Keep blocked tasks in a due list' },
    label: str('Only tasks with this label'), parent: str('Only sub-tasks of this task id'),
    waiting_on: str('Only tasks waiting on someone whose name contains this'),
    link: str('Only tasks that link to this record, e.g. EM-741 or email:EM-741'),
    updated_since: str('Only tasks changed at or after this date or time'),
    query: str('Text to find in the title, description, id, comments or link ids'),
    sort: { type: 'string', enum: ['priority', 'due', 'updated', 'created', 'number'], description: 'Default priority' },
    limit: F.limit, offset: { type: 'integer' },
  }, [], READ),
  tool('search_tasks', 'Search tasks', 'Finds tasks whose title, description, id, Linear id, comments or link ids contain the text. Covers done and canceled tasks too unless open_only is true; the answer counts the matches by status.',
    { query: str('Text to look for'), project: F.project, open_only: { type: 'boolean' }, limit: F.limit }, ['query'], READ),
  tool('get_task', 'Get a task', 'One task in full, with its description, comments, sub-tasks and activity log.', { id: F.id }, ['id'], READ),
  tool('create_task', 'Create a task', 'Adds a task to a project. Status defaults to todo and priority to none. The project\'s rules apply: a refusal says which rule and how to meet it.',
    Object.assign({ project: F.project }, TASK_FIELDS, { force: { type: 'boolean', description: 'Create it even though an open task in the project has a similar title' }, actor: F.actor }), ['project', 'title'], WRITE),
  tool('update_task', 'Update a task', 'Changes only the fields you pass; everything else stays as it is, so there is no need to send the whole task. Pass comment to add a note with the change, such as why it is blocked. Pass ids to make the same change to several tasks at once, such as closing every task an email settles. Pass project to move a task, which gives it a new id.',
    Object.assign({ id: F.id, ids: IDS }, TASK_FIELDS, {
      links: Object.assign({}, F.links, { description: 'Links to add. Existing links stay. ' + F.links.description }),
      unlink: { type: 'array', items: { type: 'string' }, description: 'Links to remove, as "kind:id", or an id alone to remove it under any kind' },
      project: str('Move the task to this project'), comment: str('Note to add to the task'),
      allow_mirror_edit: { type: 'boolean', description: 'Change the status or due date of a task mirrored from Linear while its project is in mirror mode' },
      actor: F.actor,
    }), [], WRITE),
  tool('add_comment', 'Add a comment', 'Adds a comment or progress note to a task, or the same note to several tasks with ids.', { id: F.id, ids: IDS, body: str('The comment, Markdown'), actor: F.actor }, ['body'], WRITE),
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
          estimate: str('Minutes, or a duration like 1h. Not Linear\'s estimate points: keep those in meta. A duration label such as 30m is read as the estimate when this is left out.'),
          linear_id: str('Linear issue UUID'), linear_identifier: str('Linear issue key, e.g. ENG-123'),
          created_at: str('ISO time'), updated_at: str('ISO time'), started_at: str('ISO time'), completed_at: str('ISO time'),
          comments: { type: 'array', items: { type: 'object', required: ['body'], properties: { author: str('Name'), body: str('Text'), created_at: str('ISO time'), linear_id: str('Linear comment UUID') } } },
          meta: { type: 'object', description: 'Anything else worth keeping, e.g. assignee, estimate, cycle, Linear project' },
        }),
      },
    },
    actor: F.actor,
  }, ['tasks'], WRITE),
  tool('plan_day', 'Plan a day', 'The open work due on a day, overdue work included, set against the hours the day holds, in priority order: what fits, what does not fit, what has no estimate, and what is waiting (blocked, with who and for how many days). Also counts the overdue tasks by status.',
    { date: str('YYYY-MM-DD, default today'), project: F.project, capacity: str('Minutes or a duration like 8h. Default: the project\'s day_capacity setting, else 480') }, [], READ),
  tool('export_tasks', 'Export tasks', 'Every task in a project, or in all projects, closed ones included, in one answer with no paging. Each task comes in full with its links.',
    { project: F.project, status: str('Default all. Same values as list_tasks.'), include_comments: { type: 'boolean' } }, [], READ),
  tool('lookup_links', 'Find tasks by linked record', 'For each record id (an email, chat, Jira, GitLab or meeting id), the tasks that link to it, and the ids no task covers (missing).',
    { ids: { type: 'array', items: { type: 'string' }, maxItems: 200, description: 'Record ids, e.g. ["EM-741", "jira:VCE-118"]. With a kind, only links of that kind count.' },
      project: F.project, open_only: { type: 'boolean', description: 'Only count open tasks' },
      text_fallback: { type: 'boolean', description: 'For an id no link names, also look for it in titles, descriptions and comments (tasks written before links existed). Those matches say via: text.' } }, ['ids'], READ),
  tool('project_activity', 'Project activity', 'What changed and who changed it, newest first: task changes and comments in a project, or in all projects.',
    { project: F.project, since: str('Date (YYYY-MM-DD, from the start of that day in the owner\'s time zone) or time. Default today.'), actor: str('Only changes by this actor'), limit: { type: 'integer', description: 'Default 100, max 1000' } }, [], READ),
  tool('list_documents', 'List documents', 'Documents with their project, linked tasks, size and who changed them last, newest first. The text is left out: read one with get_document.',
    { project: F.project, task: str('Only documents linked to this task id'), query: str('Text to find in the title or the text'), limit: F.limit }, [], READ),
  tool('get_document', 'Get a document', 'One document in full, with its Markdown text.', { id: str('Document id like DOC-3') }, ['id'], READ),
  tool('save_document', 'Create or update a document', 'Without id, creates a document in a project (project and title are needed). With id, changes the given fields. content replaces the whole text, so read the document first; append adds to its end and keeps the rest.', {
    id: str('Document id like DOC-3. Leave it out to create a document.'),
    project: F.project, title: F.title,
    content: str('The whole text, Markdown. Replaces what is there.'),
    append: str('Markdown to add at the end, for a log or a running handover. Not together with content.'),
    tasks: { type: 'array', items: { type: 'string' }, description: 'Ids of the tasks this document is linked to. Replaces the current links; an empty list clears them.' },
    actor: F.actor,
  }, [], WRITE),
  tool('delete_document', 'Delete a document', 'Deletes a document for good.', { id: str('Document id like DOC-3') }, ['id'], { readOnlyHint: false, destructiveHint: true }),
];

const RUN = {
  overview: (env) => V.overview(env.DB, env),
  list_projects: (env) => T.listProjects(env.DB),
  save_project: (env, a) => T.saveProject(env.DB, a),
  list_tasks: (env, a) => T.listTasks(env.DB, env, Object.assign({}, a, { limit: Math.min(parseInt(a.limit, 10) || 50, 200) })),
  search_tasks: (env, a) => T.listTasks(env.DB, env, { query: String(a.query || '').trim() || bad('query is required'), project: a.project, status: a.open_only === true || a.open_only === 'true' ? 'open' : 'all', sort: 'updated', limit: Math.min(parseInt(a.limit, 10) || 50, 200) }),
  get_task: (env, a) => T.getTask(env.DB, a.id, env),
  create_task: (env, a, who) => T.createTask(env.DB, a, who, env),
  update_task: (env, a, who) => T.updateTask(env.DB, targets(a), a, who, env),
  add_comment: (env, a, who) => T.addComment(env.DB, targets(a), a.body, who),
  delete_task: (env, a) => T.deleteTask(env.DB, a.id),
  import_tasks: (env, a, who) => T.importTasks(env.DB, a.tasks, who),
  plan_day: (env, a) => V.planDay(env.DB, env, a),
  export_tasks: (env, a) => V.exportTasks(env.DB, env, a),
  lookup_links: (env, a) => V.lookupLinks(env.DB, a),
  project_activity: (env, a) => V.projectActivity(env.DB, env, a),
  list_documents: (env, a) => D.listDocuments(env.DB, Object.assign({}, a, { limit: Math.min(parseInt(a.limit, 10) || 50, 200) })),
  get_document: (env, a) => D.getDocument(env.DB, a.id),
  save_document: (env, a, who) => D.saveDocument(env.DB, a, who),
  delete_document: (env, a) => D.deleteDocument(env.DB, a.id),
};

function bad(message) { throw new T.UserError(message); }
const targets = (a) => (a.ids != null && a.ids !== '' && !(Array.isArray(a.ids) && !a.ids.length) ? a.ids : a.id != null && a.id !== '' ? a.id : bad('id is required, or ids for several tasks'));

// Runs one tool for MCP or the HTTP API. Throws on a bad call; see explain().
export async function runTool(env, name, args, who) {
  const fn = RUN[name];
  if (!fn) throw new T.UserError('Unknown tool: ' + name);
  const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  return fn(env, a, String(a.actor || who).slice(0, 60));
}

// The message a caller sees for an error, or null for a fault of ours.
export function explain(e) {
  const m = String(e && e.message);
  if (e instanceof T.UserError) return m;
  if (/UNIQUE constraint/.test(m)) return 'That already exists: a duplicate key, name or Linear id.';
  if (/no such table: document/.test(m)) return 'Documents are not set up in the database yet. Run schema.sql on it once (see the README), then try again.';
  return null;
}
const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } });
const content = (data, isError) => ({ content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data) }], isError: !!isError });

async function callTool(p, env, who) {
  try {
    return content(await runTool(env, p.name, p.arguments, who));
  } catch (e) {
    const why = explain(e);
    if (why) return content(why, true);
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
        serverInfo: { name: 'claude-tasks', title: 'Tasks', version: '1.1.0' },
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
