// claude-tasks: a small task tracker on Cloudflare Workers and D1.
// Routes: /mcp (MCP server, OAuth protected), the OAuth endpoints, and a web page behind a password.

import APP from './app.html';
import * as A from './auth.js';
import { handleMcp } from './mcp.js';
import * as T from './tasks.js';
import { CORS, html, json, randomToken, today } from './util.js';

export default {
  async fetch(request, env) {
    try {
      return await route(request, env, new URL(request.url));
    } catch (e) {
      if (e instanceof T.UserError) return json({ error: e.message }, 400);
      console.error(e && e.stack || e);
      return json({ error: 'Internal error' }, 500);
    }
  },
};

async function route(request, env, url) {
  const path = url.pathname, method = request.method;

  // Endpoints that MCP clients call. Access is by bearer token, never by cookie, so CORS is open.
  if (method === 'OPTIONS' && (path === '/mcp' || path === '/token' || path === '/register' || path.startsWith('/.well-known/'))) return new Response(null, { status: 204, headers: CORS });
  if (path.startsWith('/.well-known/oauth-protected-resource')) return A.metadata(url, 'resource');
  if (path.startsWith('/.well-known/oauth-authorization-server')) return A.metadata(url, 'server');
  if (path === '/register' && method === 'POST') return A.register(request, env);
  if (path === '/token' && method === 'POST') return A.token(request, env);
  if (path === '/authorize' && (method === 'GET' || method === 'POST')) return A.authorize(request, env, url);
  if (path === '/mcp') {
    const who = await A.bearer(request, env);
    if (who) return handleMcp(request, env, who.name);
    return json({ error: 'unauthorized' }, 401, Object.assign({ 'www-authenticate': 'Bearer realm="tasks", resource_metadata="' + url.origin + '/.well-known/oauth-protected-resource"' }, CORS));
  }

  // The web page and its API, by session cookie.
  if (path === '/login' && (method === 'GET' || method === 'POST')) return A.login(request, env, url);
  const user = await A.session(request, env);
  if (path === '/' && method === 'GET') {
    if (!user) return new Response(null, { status: 302, headers: { location: '/login' } });
    const nonce = randomToken(16);
    return html(APP.split('__NONCE__').join(nonce), 200, null, nonce);
  }
  if ((path === '/logout' || path === '/revoke-all') && method === 'POST') {
    if (!A.sameOrigin(request, url, true)) return json({ error: 'Bad origin' }, 403);
    return A.logout(env, user, !!user && path === '/revoke-all');
  }
  if (path.startsWith('/api/')) {
    if (!user) return json({ error: 'Not signed in' }, 401);
    if (method !== 'GET' && !A.sameOrigin(request, url, true)) return json({ error: 'Bad origin' }, 403);
    if (path === '/api/state' && method === 'GET') {
      const since = new Date(Date.now() - 30 * 86400000).toISOString();
      const open = await T.listTasks(env.DB, env, { limit: 2000 });
      const closed = await T.listTasks(env.DB, env, { status: 'done,canceled', updated_since: since, sort: 'updated', limit: 500 });
      return json({ today: today(env), week: today(env, 7), projects: await T.listProjects(env.DB), tasks: open.tasks.concat(closed.tasks) });
    }
    const id = decodeURIComponent(path.slice('/api/tasks/'.length));
    if (path.startsWith('/api/tasks/') && id && method === 'GET') return json(await T.getTask(env.DB, id));
    if (path.startsWith('/api/tasks/') && id && method === 'PATCH') {
      const b = await request.json(), change = {};
      for (const k of ['status', 'priority', 'due_date']) if (b[k] !== undefined) change[k] = b[k];
      return json(await T.updateTask(env.DB, id, change, 'web'));
    }
  }
  return json({ error: 'Not found' }, 404);
}
