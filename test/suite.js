// End-to-end checks against a running instance: OAuth, the MCP endpoint, every tool and the web
// sign-in. Runs in Node (test/run-local.mjs) and inside a Worker (test/smoke-worker.js).
// send(url, init) is fetch that does not follow redirects. Everything it creates lives in the
// projects ZZTEST and ZZRULES, and their tasks are deleted again at the end. apiToken, when given,
// is the Worker's API_TOKEN secret, and the HTTP API is tried with it too.

export async function runSuite(send, base, password, apiToken) {
  const passed = [], failed = [];
  const check = (name, ok, info) => {
    if (ok) passed.push(name);
    else failed.push(name + (info === undefined ? '' : ' :: ' + (typeof info === 'string' ? info : JSON.stringify(info)).slice(0, 400)));
    return ok;
  };
  const form = (o) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base }, body: new URLSearchParams(o).toString() });
  const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  let token = 'none', rpcId = 0;
  const mcp = async (body, useToken) => {
    const r = await send(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + (useToken || token) }, body: JSON.stringify(body) });
    const text = await r.text();
    let data = text;
    try { data = JSON.parse(text); } catch (e) { /* not JSON */ }
    return { status: r.status, headers: r.headers, body: data };
  };
  const rpc = (method, params) => ({ jsonrpc: '2.0', id: ++rpcId, method, params });
  const toolCall = (name, args) => rpc('tools/call', { name, arguments: args || {} });
  const unwrap = (res) => {
    const text = res.result.content[0].text;
    let data = text;
    try { data = JSON.parse(text); } catch (e) { /* plain text */ }
    return { error: res.result.isError, data };
  };
  const call = async (name, args) => unwrap((await mcp(toolCall(name, args))).body);
  // Several tool calls in one JSON-RPC batch, answered in order.
  const calls = async (list) => {
    const res = await mcp(list.map((x) => toolCall(x[0], x[1])));
    return res.status === 200 && Array.isArray(res.body) ? res.body.map(unwrap) : list.map(() => ({ error: true, data: res.body }));
  };

  try {
    // ---- discovery and protection ----
    let r = await send(base + '/.well-known/oauth-protected-resource');
    let j = await r.json();
    check('resource metadata names the MCP endpoint', r.status === 200 && j.resource === base + '/mcp' && j.authorization_servers[0] === base, j);
    r = await send(base + '/.well-known/oauth-authorization-server');
    const meta = await r.json();
    check('authorization server metadata', r.status === 200 && meta.token_endpoint === base + '/token' && meta.registration_endpoint === base + '/register' && meta.code_challenge_methods_supported.includes('S256'), meta);
    r = await mcp(rpc('tools/list'), 'none');
    check('MCP without a token is refused with a pointer to the metadata', r.status === 401 && /resource_metadata=/.test(r.headers.get('www-authenticate') || ''), r.status);
    r = await mcp(rpc('tools/list'), 'made-up-token');
    check('MCP with a made-up token is refused', r.status === 401, r.status);

    // ---- OAuth: register, approve with the password, exchange the code ----
    const redirect = 'https://client.example/callback';
    r = await send(base + '/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Suite client', redirect_uris: [redirect], token_endpoint_auth_method: 'none' }) });
    const client = await r.json();
    check('client registration', r.status === 201 && !!client.client_id, client);
    r = await send(base + '/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['http://evil.example/cb'] }) });
    check('registration refuses a plain http redirect', r.status === 400, r.status);

    const verifier = b64(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = b64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    const params = { response_type: 'code', client_id: client.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state: 'st4te', scope: 'tasks', resource: base + '/mcp' };
    r = await send(base + '/authorize?' + new URLSearchParams(params));
    let text = await r.text();
    check('approval page shows the app and where it returns to', r.status === 200 && text.includes('Suite client') && text.includes('client.example') && text.includes('type="password"'), r.status);
    r = await send(base + '/authorize?' + new URLSearchParams(Object.assign({}, params, { redirect_uri: 'https://other.example/cb' })));
    await r.text();
    check('approval refuses an unregistered return address', r.status === 400, r.status);
    r = await send(base + '/authorize', form(Object.assign({}, params, { decision: 'approve', password: 'definitely-not-the-password' })));
    text = await r.text();
    check('approval with a wrong password is refused', r.status === 401 && text.includes('Wrong password') && !r.headers.get('location'), r.status + ' ' + text.slice(0, 200));

    const approve = async () => {
      const res = await send(base + '/authorize', form(Object.assign({}, params, { decision: 'approve', password })));
      await res.text();
      const loc = new URL(res.headers.get('location') || 'https://missing.example/');
      return { status: res.status, loc, code: loc.searchParams.get('code') };
    };
    const exchange = async (o) => {
      const res = await send(base + '/token', form(Object.assign({ client_id: client.client_id }, o)));
      return { status: res.status, body: await res.json() };
    };
    let a = await approve();
    check('approval with the password redirects back with a code and the state', a.status === 302 && a.loc.origin === 'https://client.example' && !!a.code && a.loc.searchParams.get('state') === 'st4te', a.status);
    let t = await exchange({ grant_type: 'authorization_code', code: a.code, redirect_uri: redirect, code_verifier: 'wrong-verifier-wrong-verifier-wrong-verifier-123' });
    check('code exchange with a wrong PKCE verifier is refused', t.status === 400 && t.body.error === 'invalid_grant', t);
    a = await approve();
    t = await exchange({ grant_type: 'authorization_code', code: a.code, redirect_uri: redirect, code_verifier: verifier });
    check('code exchange returns access and refresh tokens', t.status === 200 && !!t.body.access_token && !!t.body.refresh_token && t.body.token_type === 'Bearer', t.status);
    const refresh = t.body.refresh_token;
    token = t.body.access_token;
    t = await exchange({ grant_type: 'authorization_code', code: a.code, redirect_uri: redirect, code_verifier: verifier });
    check('a code cannot be used twice', t.status === 400, t);

    // ---- MCP protocol ----
    r = await mcp(rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'suite', version: '1' } }));
    check('initialize', r.status === 200 && r.body.result.protocolVersion === '2025-06-18' && r.body.result.serverInfo.name === 'claude-tasks' && !!r.body.result.capabilities.tools, r.body);
    r = await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' });
    check('a notification is accepted with no body', r.status === 202, r.status);
    r = await mcp(rpc('tools/list'));
    const names = r.status === 200 ? r.body.result.tools.map((x) => x.name) : [];
    const expected = ['overview', 'list_projects', 'save_project', 'list_tasks', 'search_tasks', 'get_task', 'create_task', 'update_task', 'add_comment', 'delete_task', 'import_tasks', 'plan_day', 'export_tasks', 'lookup_links', 'project_activity', 'list_documents', 'get_document', 'save_document', 'delete_document'];
    check('tools/list has every tool with an input schema', expected.every((n) => names.includes(n)) && r.body.result.tools.every((x) => x.inputSchema && x.inputSchema.type === 'object'), names);
    r = await mcp(rpc('no/such/method'));
    check('an unknown method gets a JSON-RPC error', r.status === 200 && r.body.error && r.body.error.code === -32601, r.body);

    // ---- tools ----
    let c = await call('save_project', { key: 'ZZTEST', name: 'Suite test project', description: 'Temporary', archived: false });
    check('save_project creates a project', !c.error && c.data.key === 'ZZTEST', c.data);
    const made = await calls([
      ['create_task', { project: 'ZZTEST', title: 'Overdue urgent thing', priority: 'urgent', due_date: '2020-01-01', labels: ['alpha'], actor: 'suite' }],
      ['create_task', { project: 'zztest', title: 'Low thing', priority: 'low', status: 'backlog', url: 'https://example.com/x' }],
      ['create_task', { project: 'Suite test project', title: 'Plain thing', description: 'needle-in-description' }],
      ['create_task', { project: 'ZZTEST', title: 'Bad', status: 'nonsense' }],
      ['create_task', { project: 'NOPE', title: 'No project' }],
    ]);
    check('create_task works by key or name, in a batch', made.length === 5 && !made[0].error && !made[1].error && !made[2].error && /^ZZTEST-\d+$/.test(made[0].data.id) && made[0].data.priority === 'urgent' && made[1].data.status === 'backlog' && made[2].data.status === 'todo', made);
    check('create_task refuses a bad status and an unknown project', made.length === 5 && made[3].error && made[4].error, made.slice(3));
    const id1 = made[0].data.id, id2 = made[1].data.id, id3 = made[2].data.id;

    let m = await calls([
      ['list_tasks', { project: 'ZZTEST' }],
      ['list_tasks', { project: 'ZZTEST', status: 'backlog' }],
      ['list_tasks', { project: 'ZZTEST', priority: 'urgent,low', sort: 'created' }],
      ['list_tasks', { project: 'ZZTEST', due: 'overdue' }],
      ['list_tasks', { project: 'ZZTEST', label: 'ALPHA', due_before: '2020-12-31' }],
    ]);
    check('list_tasks by project, urgent first', !m[0].error && m[0].data.total === 3 && m[0].data.tasks[0].id === id1, m[0].data);
    check('list_tasks by status', !m[1].error && m[1].data.total === 1 && m[1].data.tasks[0].id === id2, m[1].data);
    check('list_tasks by priority', !m[2].error && m[2].data.total === 2, m[2].data);
    check('list_tasks overdue', !m[3].error && m[3].data.total === 1 && m[3].data.tasks[0].id === id1, m[3].data);
    check('list_tasks by label and due_before', !m[4].error && m[4].data.total === 1 && m[4].data.tasks[0].id === id1, m[4].data);

    c = await call('update_task', { id: id3, status: 'in progress', priority: 'high', due_date: '2031-05-06', comment: 'started with a zebra-note', actor: 'suite' });
    check('update_task changes fields and stamps started_at', !c.error && c.data.status === 'in_progress' && c.data.priority === 'high' && c.data.due_date === '2031-05-06' && !!c.data.started_at, c.data);
    m = await calls([
      ['update_task', { id: id3, status: 'done', parent: id1 }],
      ['add_comment', { id: id3, body: 'second note', actor: 'suite-commenter' }],
      ['get_task', { id: id3.toLowerCase() }],
      ['get_task', { id: id1 }],
      ['search_tasks', { query: 'ZEBRA-note' }],
      ['list_tasks', { project: 'ZZTEST' }],
    ]);
    check('update_task to done stamps completed_at and sets a parent', !m[0].error && m[0].data.status === 'done' && !!m[0].data.completed_at && m[0].data.parent === id1, m[0].data);
    check('add_comment', !m[1].error && m[1].data.id === id3, m[1].data);
    c = m[2];
    check('get_task returns comments and the activity log', !c.error && c.data.comments.length === 2 && c.data.comments[1].author === 'suite-commenter' && c.data.activity.length === 3 && c.data.activity.some((x) => x.changes && x.changes.status && x.changes.status[1] === 'done') && c.data.description === 'needle-in-description', c.data);
    check('get_task lists sub-tasks', !m[3].error && m[3].data.subtasks && m[3].data.subtasks[0].id === id3, m[3].data);
    check('search_tasks finds text in a comment, including done tasks', !m[4].error && m[4].data.total === 1 && m[4].data.tasks[0].id === id3, m[4].data);
    check('done tasks leave the default list', !m[5].error && m[5].data.total === 2, m[5].data);

    const batch = [
      { project: 'ZZTEST', title: 'Imported parent', status: 'started', priority: 2, linear_id: 'suite-uuid-1', linear_identifier: 'SUITE-1', url: 'https://linear.app/x/issue/SUITE-1', created_at: '2024-03-01T10:00:00Z', updated_at: '2024-03-02T10:00:00Z', comments: [{ author: 'Someone', body: 'old comment', created_at: '2024-03-01T12:00:00Z', linear_id: 'suite-c-1' }], meta: { estimate: 3 } },
      { project: 'ZZTEST', title: 'Imported child', status: 'completed', priority: 0, linear_id: 'suite-uuid-2', linear_identifier: 'SUITE-2', parent: 'SUITE-1', completed_at: '2024-03-05T10:00:00Z' },
    ];
    c = await call('import_tasks', { tasks: batch, actor: 'suite-import' });
    check('import_tasks creates tasks', !c.error && c.data.created === 2 && c.data.updated === 0 && !c.data.parent_not_found, c.data);
    batch[0].title = 'Imported parent, renamed';
    c = await call('import_tasks', { tasks: batch });
    check('import_tasks again updates instead of duplicating', !c.error && c.data.created === 0 && c.data.updated === 2, c.data);
    const id4 = c.error ? '' : c.data.ids[0], id5 = c.error ? '' : c.data.ids[1];
    c = await call('get_task', { id: 'suite-1' });
    check('an imported task keeps its Linear id, times, comments and mapping', !c.error && c.data.id === id4 && c.data.title === 'Imported parent, renamed' && c.data.status === 'in_progress' && c.data.priority === 'high' && c.data.created_at === '2024-03-01T10:00:00.000Z' && c.data.comments.length === 1 && c.data.subtasks[0].id === id5 && c.data.meta.estimate === 3, c.data);
    c = await call('overview');
    check('overview', !c.error && c.data.open_by_project.ZZTEST && c.data.overdue.some((x) => x.id === id1) && c.data.in_progress.some((x) => x.id === id4), c.data);
    c = await call('list_projects');
    const proj = c.error ? null : c.data.find((p) => p.key === 'ZZTEST');
    check('list_projects counts open and total tasks', !!proj && proj.total_tasks === 5 && proj.open_tasks === 3, c.data);

    // ---- documents ----
    c = await call('save_document', { project: 'ZZTEST', title: 'Suite handover', content: '# Plan\n\nSee ' + id1 + ' first.', tasks: [id1, 'suite-1'], actor: 'suite-docs' });
    const doc = c.error ? '' : c.data.id;
    check('save_document creates a document linked to tasks', !c.error && /^DOC-\d+$/.test(doc) && c.data.project === 'ZZTEST' && c.data.created_by === 'suite-docs' && c.data.tasks.length === 2 && c.data.tasks.includes(id1) && c.data.tasks.includes(id4) && c.data.content.startsWith('# Plan'), c.data);
    c = await call('save_document', { title: 'No project' });
    check('save_document needs a project for a new document', c.error === true, c.data);
    c = await call('save_document', { id: doc, append: 'Second part.', actor: 'suite-two' });
    check('save_document appends and records who changed it', !c.error && c.data.content === '# Plan\n\nSee ' + id1 + ' first.\n\nSecond part.' && c.data.updated_by === 'suite-two' && c.data.created_by === 'suite-docs' && c.data.tasks.length === 2, c.data);
    c = await call('save_document', { id: doc, title: 'Suite handover, renamed', tasks: [id1] });
    check('save_document renames and replaces the linked tasks', !c.error && c.data.title === 'Suite handover, renamed' && c.data.tasks.length === 1 && c.data.tasks[0] === id1 && c.data.content.endsWith('Second part.'), c.data);
    c = await call('save_document', { id: doc, tasks: ['ZZTEST-99999'] });
    check('save_document refuses a task that does not exist', c.error === true, c.data);
    c = await call('list_documents', { project: 'ZZTEST', query: 'second part' });
    check('list_documents finds by text and leaves the text out', !c.error && c.data.total === 1 && c.data.documents[0].id === doc && c.data.documents[0].content === undefined && c.data.documents[0].size > 10, c.data);
    c = await call('list_documents', { task: id4 });
    check('list_documents filters by linked task', !c.error && c.data.total === 0, c.data);
    c = await call('get_document', { id: doc.toLowerCase() });
    check('get_document returns the text', !c.error && c.data.id === doc && c.data.content.includes('Second part.'), c.data);
    c = await call('get_task', { id: id1 });
    check('get_task lists the documents linked to it', !c.error && Array.isArray(c.data.documents) && c.data.documents[0].id === doc && c.data.documents[0].title === 'Suite handover, renamed', c.data);
    c = await call('get_document', { id: 'DOC-99999999' });
    check('get_document says when a document does not exist', c.error === true && /No document/.test(String(c.data)), c.data);

    // ---- project rules, links, estimates, waiting, views, bulk changes, Linear mirror ----
    const D = '2030-01-10';
    c = await call('save_project', { key: 'ZZRULES', name: 'Suite rules project', settings: { require_due_date: true, title_prefixes: { COM: 'a message to send', DOC: 'a document' }, duplicate_check: true, no_dashes: true, blocked_needs_waiting_on: true, day_capacity: '2h', mirror: 'linear' } });
    check('save_project stores settings', !c.error && c.data.settings && c.data.settings.day_capacity === 120 && c.data.settings.mirror === 'linear' && c.data.settings.title_prefixes.COM === 'a message to send', c.data);
    c = await call('save_project', { key: 'ZZRULES', settings: { no_such_rule: true } });
    check('save_project refuses an unknown setting and lists the known ones', c.error === true && /require_due_date/.test(String(c.data)), c.data);
    m = await calls([
      ['create_task', { project: 'ZZRULES', title: 'COM: Reply to Enviri about the firewall rows' }],
      ['create_task', { project: 'ZZRULES', title: 'Reply to Enviri about the firewall rows', due_date: D }],
      ['create_task', { project: 'ZZRULES', title: 'COM: Reply to Enviri \u2014 firewall rows', due_date: D }],
      ['create_task', { project: 'ZZRULES', title: 'COM: Reply to Enviri about the firewall rows', due_date: D, priority: 'high', estimate: '1h', links: ['email:EM-741', { kind: 'jira', id: 'VCE-118', url: 'https://jira.example/VCE-118' }], actor: 'suite' }],
    ]);
    check('a project that requires due dates refuses a task without one', m[0].error === true && /due date/.test(String(m[0].data)), m[0].data);
    check('a project with title prefixes refuses a title without one', m[1].error === true && /COM: a message to send/.test(String(m[1].data)), m[1].data);
    check('a project with no_dashes refuses an em dash', m[2].error === true && /em dash/.test(String(m[2].data)), m[2].data);
    check('create_task takes an estimate and links', !m[3].error && m[3].data.estimate === 60 && m[3].data.links.length === 2 && m[3].data.links[1].url === 'https://jira.example/VCE-118' && m[3].data.record === 'delta', m[3].data);
    const rA = m[3].error ? '' : m[3].data.id;
    c = await call('create_task', { project: 'ZZRULES', title: 'COM: Reply to Enviri on firewall rows', due_date: D });
    check('a near-duplicate of an open task is refused, naming it', c.error === true && String(c.data).includes(rA) && /force/.test(String(c.data)), c.data);
    m = await calls([
      ['create_task', { project: 'ZZRULES', title: 'COM: Reply to Enviri on firewall rows', due_date: D, priority: 'low', estimate: 90, force: true }],
      ['create_task', { project: 'ZZRULES', title: 'DOC: Write the cutover runbook', due_date: D, status: 'blocked' }],
      ['create_task', { project: 'ZZRULES', title: 'DOC: Write the cutover runbook', due_date: D, status: 'blocked', waiting_on: 'Enviri' }],
      ['create_task', { project: 'ZZRULES', title: 'DOC: Draft the network diagram', due_date: D, priority: 'medium' }],
    ]);
    check('force creates it anyway', !m[0].error && m[0].data.estimate === 90, m[0].data);
    check('a blocked task without waiting_on is refused when the project asks for it', m[1].error === true && /waiting_on/.test(String(m[1].data)), m[1].data);
    check('a blocked task records who it waits on and since when', !m[2].error && m[2].data.waiting_on === 'Enviri' && /^\d{4}-\d{2}-\d{2}$/.test(m[2].data.waiting_since) && m[2].data.waiting_days === 0, m[2].data);
    const rB = m[0].data.id, rC = m[2].data.id, rE = m[3].data.id;

    m = await calls([
      ['update_task', { id: rA, due_date: '' }],
      ['update_task', { id: rA, estimate: '1h30m', title: null, due_date: null, priority: null }],
      ['update_task', { id: rA, links: ['meeting:MTG-080', 'jira:VCE-118'], unlink: ['EM-741'], actor: 'suite' }],
      ['update_task', { id: rA, title: 'Reply to Enviri, renamed' }],
    ]);
    check('a due date cannot be cleared when the project requires one', m[0].error === true && /cannot be cleared/.test(String(m[0].data)), m[0].data);
    check('update_task with one field leaves the rest alone, and null means leave it', !m[1].error && m[1].data.estimate === 90 && m[1].data.due_date === D && m[1].data.priority === 'high' && m[1].data.title === 'COM: Reply to Enviri about the firewall rows' && m[1].data.links.length === 2, m[1].data);
    check('update_task adds and removes links', !m[2].error && m[2].data.links.map((l) => l.kind + ':' + l.id).sort().join() === 'jira:VCE-118,meeting:MTG-080', m[2].data);
    check('the title prefix rule applies to a new title', m[3].error === true, m[3].data);
    m = await calls([
      ['lookup_links', { ids: ['VCE-118', 'jira:vce-118', 'email:VCE-118', 'EM-999'] }],
      ['list_tasks', { project: 'ZZRULES', link: 'mtg-080' }],
      ['get_task', { id: rA }],
      ['lookup_links', { ids: ['firewall rows'], project: 'ZZRULES', text_fallback: true }],
    ]);
    check('lookup_links finds the task for a record, with and without a kind', !m[0].error && m[0].data.links['VCE-118'][0].task === rA && m[0].data.links['jira:vce-118'][0].task === rA && m[0].data.links['email:VCE-118'].length === 0 && m[0].data.missing.join() === 'email:VCE-118,EM-999', m[0].data);
    check('list_tasks filters by a linked record', !m[1].error && m[1].data.total === 1 && m[1].data.tasks[0].id === rA, m[1].data);
    check('the activity log records link changes', !m[2].error && m[2].data.activity.some((x) => x.changes && x.changes.links && x.changes.links.removed && x.changes.links.removed[0] === 'email:EM-741'), m[2].data.activity);
    check('lookup_links can fall back to text for tasks written before links', !m[3].error && m[3].data.links['firewall rows'].length === 2 && m[3].data.links['firewall rows'][0].via === 'text', m[3].data);

    m = await calls([
      ['plan_day', { project: 'ZZRULES', date: D }],
      ['list_tasks', { project: 'ZZRULES', due_before: D }],
      ['list_tasks', { project: 'ZZRULES', due_before: D, include_blocked: true }],
      ['list_tasks', { project: 'ZZRULES', waiting_on: 'enviri', status: 'blocked' }],
    ]);
    const plan = m[0].data;
    check('plan_day fits work into the day in priority order', !m[0].error && plan.capacity_minutes === 120 && plan.planned_minutes === 180 && plan.over_by_minutes === 60 && plan.fits.map((t) => t.id).join() === rA && plan.does_not_fit.map((t) => t.id).join() === rB && plan.unestimated.map((t) => t.id).join() === rE && plan.waiting[0].id === rC && plan.waiting[0].waiting_on === 'Enviri', plan);
    check('a due list leaves blocked tasks out and says so', !m[1].error && m[1].data.total === 3 && !m[1].data.tasks.some((t) => t.id === rC) && /blocked/.test(m[1].data.scope), m[1].data);
    check('include_blocked keeps them, and the answer counts by status', !m[2].error && m[2].data.total === 4 && m[2].data.by_status.blocked === 1 && m[2].data.by_status.todo === 3, m[2].data);
    check('list_tasks finds what waits on someone', !m[3].error && m[3].data.total === 1 && m[3].data.tasks[0].id === rC, m[3].data);

    c = await call('update_task', { ids: [rA, rB], status: 'done', comment: 'Sent EM-741', actor: 'suite-bulk' });
    check('update_task with ids changes several tasks and comments on each', !c.error && c.data.tasks.length === 2 && c.data.tasks.every((t) => t.status === 'done'), c.data);
    c = await call('update_task', { ids: [rE, rC], status: 'done', title: 'No prefix here' });
    check('a change to several tasks is all or nothing', c.error === true, c.data);
    c = await call('get_task', { id: rE });
    check('nothing changed after the refusal', !c.error && c.data.status === 'todo', c.data);
    c = await call('add_comment', { ids: [rA, rB, rE], body: 'Covered by EM-742', actor: 'suite-bulk' });
    check('add_comment with ids comments on every task', !c.error && c.data.ids.length === 3, c.data);
    c = await call('add_comment', { ids: [rA, 'ZZRULES-99999'], body: 'never' });
    check('add_comment with an unknown id changes nothing', c.error === true, c.data);
    c = await call('update_task', { id: rC, status: 'todo' });
    check('leaving blocked clears who it waited on', !c.error && c.data.status === 'todo' && c.data.waiting_on === undefined && c.data.waiting_since === undefined, c.data);

    c = await call('import_tasks', { tasks: [{ project: 'ZZRULES', title: 'Mirrored from Linear', status: 'unstarted', due_date: D, labels: ['30m'], linear_id: 'suite-r-uuid', linear_identifier: 'SUITER-1' }], actor: 'suite-import' });
    const rM = c.error ? '' : c.data.ids[0];
    check('an import skips the project rules', !c.error && c.data.created === 1, c.data);
    m = await calls([
      ['get_task', { id: 'suiter-1' }],
      ['update_task', { id: rM, status: 'in progress' }],
      ['update_task', { id: rM, due_date: '2030-02-01' }],
      ['update_task', { id: rM, priority: 'urgent', estimate: '45m' }],
      ['update_task', { id: rM, status: 'in progress', allow_mirror_edit: true }],
    ]);
    check('an imported task in a mirror project says Linear is its record', !m[0].error && m[0].data.record === 'linear' && !!m[0].data.linear_synced_at && m[0].data.estimate === 30, m[0].data);
    check('mirror mode refuses a status change to a mirrored task', m[1].error === true && /mirror/.test(String(m[1].data)) && /SUITER-1/.test(String(m[1].data)), m[1].data);
    check('mirror mode refuses a due date change to a mirrored task', m[2].error === true && /due date/.test(String(m[2].data)), m[2].data);
    check('mirror mode lets other fields change', !m[3].error && m[3].data.priority === 'urgent' && m[3].data.estimate === 45, m[3].data);
    check('allow_mirror_edit lets the change through', !m[4].error && m[4].data.status === 'in_progress', m[4].data);

    m = await calls([
      ['project_activity', { project: 'ZZRULES' }],
      ['export_tasks', { project: 'ZZRULES', include_comments: true }],
      ['search_tasks', { query: 'vce-118' }],
      ['overview', {}],
    ]);
    check('project_activity shows changes and comments, and who made them', !m[0].error && m[0].data.events.some((e) => e.action === 'commented' && e.task === rA) && m[0].data.events.some((e) => e.action === 'created' && e.actor === 'suite') && m[0].data.by_actor['suite-bulk'] >= 3, m[0].data);
    check('export_tasks returns every task, closed ones and comments included', !m[1].error && m[1].data.total === 5 && m[1].data.by_status.done === 2 && m[1].data.tasks.find((t) => t.id === rA).comments.length === 2 && m[1].data.tasks.find((t) => t.id === rA).links.length === 2, m[1].data.total);
    check('search_tasks finds link ids and says what it covered', !m[2].error && m[2].data.tasks.some((t) => t.id === rA) && m[2].data.by_status.done >= 1 && /done and canceled included/.test(m[2].data.scope), m[2].data);
    check('overview keeps blocked overdue tasks apart', !m[3].error && Array.isArray(m[3].data.overdue_waiting) && Array.isArray(m[3].data.due_today) && !m[3].data.overdue.some((t) => t.status === 'blocked'), Object.keys(m[3].data));

    // ---- HTTP API for scripts ----
    const http = async (path, init, useToken) => {
      const res = await send(base + path, Object.assign({}, init, { headers: Object.assign({ authorization: 'Bearer ' + (useToken || token) }, init && init.headers) }));
      const raw = await res.text();
      let body = raw;
      try { body = JSON.parse(raw); } catch (e) { /* not JSON */ }
      return { status: res.status, body, type: res.headers.get('content-type') || '' };
    };
    r = await http('/v1/list_projects', {}, 'made-up-token');
    check('the HTTP API refuses a made-up token', r.status === 401, r.status);
    r = await http('/v1');
    check('GET /v1 lists the tools', r.status === 200 && r.body.tools.some((x) => x.name === 'lookup_links' && x.read_only), r.status);
    r = await http('/v1/get_task?id=' + rA);
    check('a read-only tool answers GET with query arguments', r.status === 200 && r.body.id === rA && r.body.links.length === 2, r.body);
    r = await http('/v1/lookup_links?ids=VCE-118,EM-999&open_only=false');
    check('query lists become arrays', r.status === 200 && r.body.links['VCE-118'][0].task === rA && r.body.missing[0] === 'EM-999', r.body);
    r = await http('/v1/create_task?project=ZZRULES&title=x');
    check('a tool that changes data refuses GET', r.status === 405, r.status);
    r = await http('/v1/create_task', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ project: 'ZZRULES', title: 'COM: Something new entirely' }) });
    check('the HTTP API gives the same refusal as MCP', r.status === 400 && /^Every ZZRULES task needs a due date/.test(r.body.error), r.body);
    r = await http('/v1/update_task', { method: 'POST', headers: { 'content-type': 'application/json', 'x-actor': 'suite-hook' }, body: JSON.stringify({ id: rE, estimate: '20m' }) });
    check('POST changes a task, with the actor from X-Actor', r.status === 200 && r.body.estimate === 20, r.body);
    r = await http('/v1/project_activity?project=ZZRULES&actor=suite-hook');
    check('the activity feed filters by actor', r.status === 200 && r.body.count === 1 && r.body.events[0].task === rE, r.body);
    r = await http('/v1/project_activity?project=ZZRULES', { headers: { 'x-actor': 'someone-else' } });
    check('X-Actor does not filter a read', r.status === 200 && r.body.count > 1 && !r.body.by_actor['someone-else'], r.body);
    r = await http('/v1/export_tasks?project=ZZRULES&format=ndjson');
    check('export streams one task per line', r.status === 200 && /ndjson/.test(r.type) && String(r.body).trim().split('\n').length === 5, r.type);
    r = await http('/v1/no_such_tool');
    check('an unknown tool is a 404', r.status === 404, r.status);
    if (apiToken) {
      r = await http('/v1/list_projects', {}, apiToken);
      check('the HTTP API takes the API_TOKEN secret', r.status === 200 && Array.isArray(r.body), r.status);
    }

    const goneRules = await calls([rA, rB, rC, rE, rM].map((id) => ['delete_task', { id }]));
    check('the rules project is empty again', goneRules.every((x) => !x.error), goneRules);
    c = await call('save_project', { key: 'ZZRULES', archived: true, settings: { mirror: null } });
    check('save_project removes a setting with null', !c.error && c.data.archived === true && !c.data.settings.mirror && c.data.settings.require_due_date === true, c.data);

    // ---- token refresh ----
    t = await exchange({ grant_type: 'refresh_token', refresh_token: refresh });
    check('refresh returns a new access token', t.status === 200 && !!t.body.access_token && t.body.access_token !== token, t.status);
    if (t.status === 200) token = t.body.access_token;

    // ---- web sign-in and API ----
    r = await send(base + '/');
    await r.text();
    check('the web page sends a visitor to the sign-in page', r.status === 302 && r.headers.get('location') === '/login', r.status);
    r = await send(base + '/api/state');
    await r.text();
    check('the web API refuses a visitor', r.status === 401, r.status);
    r = await send(base + '/login', form({ password }));
    await r.text();
    const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
    check('sign-in sets a session cookie', r.status === 303 && cookie.includes('='), r.status);
    r = await send(base + '/', { headers: { cookie } });
    text = await r.text();
    check('the web page loads when signed in, with a strict content policy', r.status === 200 && text.includes('<h1>Tasks</h1>') && /script-src 'nonce-/.test(r.headers.get('content-security-policy') || ''), r.status);
    r = await send(base + '/api/state', { headers: { cookie } });
    j = r.status === 200 ? await r.json() : {};
    check('the web API returns projects and tasks', r.status === 200 && j.projects.some((p) => p.key === 'ZZTEST') && j.tasks.some((x) => x.id === id1) && j.tasks.some((x) => x.id === id3), r.status);
    r = await send(base + '/api/tasks/' + id2, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json', origin: 'https://evil.example' }, body: JSON.stringify({ status: 'done' }) });
    await r.text();
    check('the web API refuses a change from another site', r.status === 403, r.status);
    r = await send(base + '/api/tasks/' + id2, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json', origin: base }, body: JSON.stringify({ status: 'blocked' }) });
    j = await r.json();
    check('the web API changes a status', r.status === 200 && j.status === 'blocked', j);
    r = await send(base + '/api/state', { headers: { cookie } });
    j = r.status === 200 ? await r.json() : {};
    check('the web API lists documents without their text', r.status === 200 && j.docs_ready === true && j.docs.some((d) => d.id === doc && d.content === undefined && d.tasks[0] === id1), j.docs);
    r = await send(base + '/api/docs', { method: 'POST', headers: { cookie, 'content-type': 'application/json', origin: 'https://evil.example' }, body: JSON.stringify({ project: 'ZZTEST', title: 'From elsewhere' }) });
    await r.text();
    check('the web API refuses a new document from another site', r.status === 403, r.status);
    r = await send(base + '/api/docs', { method: 'POST', headers: { cookie, 'content-type': 'application/json', origin: base }, body: JSON.stringify({ project: 'ZZTEST', title: 'Web note', content: 'Written on the page.', tasks: [id2], id: doc }) });
    j = await r.json();
    const doc2 = j.id || '';
    check('the web API creates a document', r.status === 201 && /^DOC-\d+$/.test(doc2) && doc2 !== doc && j.created_by === 'web' && j.tasks[0] === id2, j);
    r = await send(base + '/api/docs/' + doc2, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json', origin: base }, body: JSON.stringify({ title: 'Web note 2', content: 'Edited on the page.', tasks: [] }) });
    j = await r.json();
    check('the web API edits a document', r.status === 200 && j.title === 'Web note 2' && j.content === 'Edited on the page.' && !j.tasks, j);
    r = await send(base + '/api/docs/' + doc2, { headers: { cookie } });
    j = await r.json();
    check('the web API reads a document', r.status === 200 && j.content === 'Edited on the page.' && j.updated_by === 'web', j);
    r = await send(base + '/api/docs/' + doc2, { method: 'DELETE', headers: { cookie, origin: base } });
    j = await r.json();
    check('the web API deletes a document', r.status === 200 && j.deleted === doc2, j);
    r = await send(base + '/api/docs/' + doc2, { headers: { cookie } });
    await r.text();
    check('a deleted document is gone', r.status === 400, r.status);
    r = await send(base + '/logout', { method: 'POST', headers: { cookie, origin: base } });
    await r.text();
    r = await send(base + '/api/state', { headers: { cookie } });
    await r.text();
    check('sign-out ends the session', r.status === 401, r.status);

    // ---- clean up ----
    c = await call('delete_document', { id: doc });
    check('delete_document', !c.error && c.data.deleted === doc, c.data);
    c = await call('list_documents', { project: 'ZZTEST' });
    check('the test project has no documents left', !c.error && c.data.total === 0, c.data);
    const gone = await calls([id3, id5, id4, id2, id1].map((id) => ['delete_task', { id }]));
    check('delete_task', gone.length === 5 && gone.every((x) => !x.error), gone);
    c = await call('list_tasks', { project: 'ZZTEST', status: 'all' });
    check('the test project is empty again', !c.error && c.data.total === 0, c.data);
    c = await call('save_project', { key: 'ZZTEST', archived: true });
    check('save_project archives', !c.error && c.data.archived === true, c.data);
  } catch (e) {
    check('the suite ran to the end', false, String(e && e.stack || e));
  }
  return { ok: !failed.length, passed: passed.length, failed };
}
