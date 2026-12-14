// HTTP API for scripts and hooks: every MCP tool at /v1/<tool>, with the same arguments, the same
// rules and the same messages. Bearer token: the API_TOKEN secret, or an OAuth access token.
//
//   GET  /v1                     the tools and their arguments
//   GET  /v1/<tool>?arg=value    read-only tools, arguments in the query string
//   POST /v1/<tool>              any tool, arguments as a JSON object
//
// A refusal is a 400 with {"error": "..."}. A tool that changes data takes its actor from the
// X-Actor header unless the arguments name one.

import { READ, TOOLS, explain, runTool } from './mcp.js';
import { CORS, json } from './util.js';

const BY_NAME = Object.fromEntries(TOOLS.map((t) => [t.name, t]));
const API_CORS = Object.assign({}, CORS, { 'access-control-allow-headers': CORS['access-control-allow-headers'] + ', x-actor' });

// Query strings carry text only: turn each value into what the tool's schema expects.
function fromQuery(tool, params) {
  const props = tool.inputSchema.properties, a = {};
  for (const [k, v] of params) {
    if (k === 'format') continue;
    const type = props[k] && props[k].type;
    if (type === 'array') a[k] = (a[k] || []).concat(v.split(',').map((x) => x.trim()).filter(Boolean));
    else if (type === 'boolean') a[k] = v === '' || v === 'true' || v === '1';
    else if (type === 'integer') a[k] = parseInt(v, 10);
    else a[k] = v;
  }
  return a;
}

export async function handleApi(request, env, url, who) {
  const method = request.method, name = url.pathname.replace(/^\/v1\/?/, '').replace(/\/$/, '');
  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: API_CORS });
  if (!name) {
    if (method !== 'GET') return json({ error: 'Use GET' }, 405, API_CORS);
    return json({
      usage: 'GET /v1/<tool>?arg=value for read-only tools, POST /v1/<tool> with a JSON object for any tool. Send Authorization: Bearer <token>, and X-Actor: <name> or an actor argument so the activity log shows who made a change.',
      tools: TOOLS.map((t) => ({ name: t.name, read_only: !!t.annotations.readOnlyHint, description: t.description, arguments: t.inputSchema.properties, required: t.inputSchema.required })),
    }, 200, API_CORS);
  }
  const tool = BY_NAME[name];
  if (!tool) return json({ error: 'No tool "' + name + '". GET /v1 lists them.' }, 404, API_CORS);

  let args;
  if (method === 'GET') {
    if (tool.annotations.readOnlyHint !== READ.readOnlyHint) return json({ error: name + ' changes data: use POST with a JSON body.' }, 405, Object.assign({ allow: 'POST' }, API_CORS));
    args = fromQuery(tool, url.searchParams);
  } else if (method === 'POST') {
    const body = await request.text();
    try { args = body.trim() ? JSON.parse(body) : {}; } catch (e) { return json({ error: 'The body must be a JSON object of arguments' }, 400, API_CORS); }
    if (!args || typeof args !== 'object' || Array.isArray(args)) return json({ error: 'The body must be a JSON object of arguments' }, 400, API_CORS);
  } else {
    return json({ error: 'Use GET or POST' }, 405, API_CORS);
  }

  // X-Actor names who makes a change. A read-only tool records nothing, and in project_activity
  // actor is a filter, so the header is not applied there.
  const actor = (request.headers.get('x-actor') || '').trim();
  if (!args.actor && actor && tool.annotations.readOnlyHint !== READ.readOnlyHint) args.actor = actor;
  let data;
  try {
    data = await runTool(env, name, args, who);
  } catch (e) {
    const why = explain(e);
    if (!why) {
      console.error(e && e.stack || e);
      return json({ error: 'Internal error. See the Worker logs.' }, 500, API_CORS);
    }
    return json({ error: why }, /already exists/.test(why) ? 409 : 400, API_CORS);
  }

  // One task per line, for a script that reads an export as a stream.
  if (name === 'export_tasks' && url.searchParams.get('format') === 'ndjson') {
    return new Response(data.tasks.map((t) => JSON.stringify(t)).join('\n') + (data.tasks.length ? '\n' : ''), {
      headers: Object.assign({ 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-total': String(data.total) }, API_CORS),
    });
  }
  return json(data, 200, API_CORS);
}
