// End-to-end checks against a running instance: OAuth, the MCP endpoint, every tool and the web
// sign-in. Runs in Node (test/run-local.mjs) and inside a Worker (test/smoke-worker.js).
// send(url, init) is fetch that does not follow redirects. Everything it creates lives in a
// project with the key ZZTEST, and its tasks are deleted again at the end.

export async function runSuite(send, base, password) {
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
    const expected = ['overview', 'list_projects', 'save_project', 'list_tasks', 'search_tasks', 'get_task', 'create_task', 'update_task', 'add_comment', 'delete_task', 'import_tasks'];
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
    r = await send(base + '/logout', { method: 'POST', headers: { cookie, origin: base } });
    await r.text();
    r = await send(base + '/api/state', { headers: { cookie } });
    await r.text();
    check('sign-out ends the session', r.status === 401, r.status);

    // ---- clean up ----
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
