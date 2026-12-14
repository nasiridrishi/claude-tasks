// Sign-in with one password, web sessions, and a small OAuth 2.1 server (PKCE, dynamic client
// registration) so MCP clients such as Claude can connect. Tokens are random and stored hashed.

import PAGE from './auth.html';
import { CORS, esc, html, json, randomToken, safeEqual, sec, sha256 } from './util.js';

const TTL = { code: 300, access: 3600, refresh: 90 * 86400, session: 30 * 86400 };
const COOKIE = '__Host-tasks_session';
const PARAMS = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'];

async function issue(db, kind, data) {
  const token = randomToken(32), t = sec();
  await db.prepare('INSERT INTO auth_tokens (hash, kind, client_id, grant_id, data, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(await sha256(token), kind, data.client_id || null, data.grant_id || null, JSON.stringify(data), t + TTL[kind], t).run();
  return token;
}

async function lookup(db, kind, token) {
  if (!token) return null;
  const r = await db.prepare('SELECT hash, data FROM auth_tokens WHERE hash = ? AND kind = ? AND expires_at > ?').bind(await sha256(token), kind, sec()).first();
  return r ? Object.assign(JSON.parse(r.data), { hash: r.hash }) : null;
}

// Returns an error message, or '' when the password is right. Failed tries are rate limited.
async function checkPassword(env, request, given) {
  const password = env.ADMIN_PASSWORD || '', t = sec();
  if (password.length < 12) return 'Sign-in is not set up yet. Add a secret named ADMIN_PASSWORD (12 characters or more) to this Worker in the Cloudflare dashboard.';
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const f = await env.DB.prepare('SELECT COALESCE(SUM(ip = ?1), 0) AS mine, COUNT(*) AS everyone FROM login_failures WHERE at > ?2').bind(ip, t - 900).first();
  if (f.mine >= 5 || f.everyone >= 30) return 'Too many wrong tries. Wait 15 minutes and try again.';
  if (await safeEqual(String(given || ''), password)) return '';
  await env.DB.batch([
    env.DB.prepare('INSERT INTO login_failures (ip, at) VALUES (?, ?)').bind(ip, t),
    env.DB.prepare('DELETE FROM login_failures WHERE at < ?').bind(t - 86400),
  ]);
  return 'Wrong password.';
}

export function sameOrigin(request, url, strict) {
  const origin = request.headers.get('origin');
  return origin ? origin === url.origin : !strict;
}

function authPage(o, status) {
  const form = o.action ? '<form method="post" action="' + o.action + '">' + (o.fields || '') +
    '<label>Password<input type="password" name="password" autocomplete="current-password" required autofocus></label>' + o.buttons + '</form>' : '';
  let out = PAGE;
  for (const k of ['title', 'intro', 'error']) out = out.split('{{' + k + '}}').join(o[k] || '');
  return html(out.split('{{form}}').join(form), status, o.formAction);
}

// ---- web sign-in ----

export function session(request, env) {
  const m = new RegExp('(?:^|;\\s*)' + COOKIE + '=([A-Za-z0-9_-]+)').exec(request.headers.get('cookie') || '');
  return lookup(env.DB, 'session', m && m[1]);
}

const cookie = (value, maxAge) => COOKIE + '=' + value + '; Path=/; Max-Age=' + maxAge + '; HttpOnly; Secure; SameSite=Lax';

export async function login(request, env, url) {
  let error = '';
  if (request.method === 'POST') {
    if (!sameOrigin(request, url)) return authPage({ title: 'Sign in', error: 'This request came from another site.' }, 403);
    error = await checkPassword(env, request, (await request.formData()).get('password'));
    if (!error) return new Response(null, { status: 303, headers: { location: '/', 'set-cookie': cookie(await issue(env.DB, 'session', {}), TTL.session) } });
  }
  return authPage({ title: 'Sign in to your tasks', error, action: '/login', buttons: '<button>Sign in</button>' }, error ? 401 : 200);
}

// Signs this browser out. With everything set, also disconnects every app and every other browser.
export async function logout(env, user, everything) {
  if (everything) await env.DB.prepare('DELETE FROM auth_tokens').run();
  else if (user) await env.DB.prepare('DELETE FROM auth_tokens WHERE hash = ?').bind(user.hash).run();
  return new Response(null, { status: 303, headers: { location: '/login', 'set-cookie': cookie('', 0) } });
}

// ---- API access ----

export async function bearer(request, env) {
  const m = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') || '');
  if (!m) return null;
  // Optional static token for clients that cannot do OAuth. Off unless the API_TOKEN secret is set.
  if ((env.API_TOKEN || '').length >= 32 && await safeEqual(m[1], env.API_TOKEN)) return { name: 'api-token' };
  const t = await lookup(env.DB, 'access', m[1]);
  return t ? { name: t.client_name || 'mcp-client' } : null;
}

// ---- OAuth ----

export function metadata(url, kind) {
  const o = url.origin;
  if (kind === 'resource') return json({ resource: o + '/mcp', authorization_servers: [o], bearer_methods_supported: ['header'], scopes_supported: ['tasks'] }, 200, CORS);
  return json({
    issuer: o,
    authorization_endpoint: o + '/authorize',
    token_endpoint: o + '/token',
    registration_endpoint: o + '/register',
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['tasks'],
  }, 200, CORS);
}

// A redirect target must be https, or http on this machine (native apps such as Claude Code).
function parseRedirect(uri) {
  try {
    const u = new URL(uri), local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    return !u.hash && (u.protocol === 'https:' || (u.protocol === 'http:' && local)) ? { u, local } : null;
  } catch (e) {
    return null;
  }
}

function redirectAllowed(client, uri) {
  const want = parseRedirect(uri);
  return !!want && JSON.parse(client.redirect_uris).some((r) => {
    if (r === uri) return true;
    const have = parseRedirect(r); // on this machine any port is fine (RFC 8252)
    return have && have.local && want.local && have.u.protocol === want.u.protocol && have.u.hostname === want.u.hostname && have.u.pathname === want.u.pathname;
  });
}

export async function register(request, env) {
  const b = await request.json().catch(() => null);
  const uris = b && Array.isArray(b.redirect_uris) ? b.redirect_uris.map(String) : [];
  if (!uris.length || uris.length > 10 || !uris.every(parseRedirect)) return json({ error: 'invalid_redirect_uri', error_description: 'redirect_uris must be https URLs, or http on localhost' }, 400, CORS);
  const method = ['client_secret_post', 'client_secret_basic'].includes(b.token_endpoint_auth_method) ? b.token_endpoint_auth_method : 'none';
  const id = randomToken(16), secret = method === 'none' ? null : randomToken(32), t = sec();
  const name = String(b.client_name || 'MCP client').slice(0, 80);
  await env.DB.batch([
    // Forget clients that registered but were never approved.
    env.DB.prepare('DELETE FROM oauth_clients WHERE authorized_at IS NULL AND created_at < ?').bind(t - 86400),
    env.DB.prepare('INSERT INTO oauth_clients (client_id, secret_hash, name, redirect_uris, created_at) VALUES (?, ?, ?, ?, ?)').bind(id, secret ? await sha256(secret) : null, name, JSON.stringify(uris), t),
  ]);
  const out = { client_id: id, client_name: name, redirect_uris: uris, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: method, client_id_issued_at: t };
  if (secret) Object.assign(out, { client_secret: secret, client_secret_expires_at: 0 });
  return json(out, 201, CORS);
}

// GET shows the approval page. POST checks the password and sends the browser back with a code.
export async function authorize(request, env, url) {
  const post = request.method === 'POST';
  const q = post ? await request.formData() : url.searchParams, v = {};
  for (const k of PARAMS) v[k] = String(q.get(k) || '');
  const client = v.client_id ? await env.DB.prepare('SELECT * FROM oauth_clients WHERE client_id = ?').bind(v.client_id).first() : null;
  if (!client || !redirectAllowed(client, v.redirect_uri)) return authPage({ title: 'Cannot connect', error: 'This connection request is not valid: the app or its return address is unknown. Remove the connector and add it again.' }, 400);

  const back = (params) => {
    const u = new URL(v.redirect_uri);
    for (const k in params) if (params[k]) u.searchParams.set(k, params[k]);
    return new Response(null, { status: 302, headers: { location: u.toString(), 'cache-control': 'no-store' } });
  };
  if (v.response_type !== 'code' || v.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(v.code_challenge)) return back({ error: 'invalid_request', error_description: 'response_type=code and PKCE with S256 are required', state: v.state });

  let error = '';
  if (post) {
    if (!sameOrigin(request, url)) return authPage({ title: 'Cannot connect', error: 'This request came from another site.' }, 403);
    if (q.get('decision') !== 'approve') return back({ error: 'access_denied', state: v.state });
    error = await checkPassword(env, request, q.get('password'));
    if (!error) {
      const code = await issue(env.DB, 'code', { client_id: client.client_id, client_name: client.name, redirect_uri: v.redirect_uri, challenge: v.code_challenge });
      await env.DB.prepare('UPDATE oauth_clients SET authorized_at = ? WHERE client_id = ?').bind(sec(), client.client_id).run();
      return back({ code, state: v.state });
    }
  }
  const dest = new URL(v.redirect_uri);
  return authPage({
    title: 'Connect to your tasks',
    intro: '<b>' + esc(client.name) + '</b> wants to read and change your tasks. After you approve, you go back to <b>' + esc(dest.host) + '</b>.',
    error,
    action: '/authorize',
    fields: PARAMS.map((k) => '<input type="hidden" name="' + k + '" value="' + esc(v[k]) + '">').join(''),
    buttons: '<button name="decision" value="approve">Approve</button> <button name="decision" value="deny" formnovalidate>Cancel</button>',
    formAction: dest.origin,
  }, error ? 401 : 200);
}

export async function token(request, env) {
  const db = env.DB, type = request.headers.get('content-type') || '';
  const b = type.includes('json') ? await request.json().catch(() => ({})) : Object.fromEntries(await request.formData().catch(() => new FormData()));
  const fail = (error, status) => json({ error }, status || 400, CORS);

  let id = b.client_id, secret = b.client_secret;
  const basic = /^Basic\s+(\S+)$/i.exec(request.headers.get('authorization') || '');
  if (basic) {
    try { const pair = atob(basic[1]).split(':'); id = decodeURIComponent(pair[0]); secret = decodeURIComponent(pair[1] || ''); } catch (e) { return fail('invalid_client', 401); }
  }
  const client = id ? await db.prepare('SELECT * FROM oauth_clients WHERE client_id = ?').bind(String(id)).first() : null;
  if (!client || (client.secret_hash && !(await safeEqual(await sha256(String(secret || '')), client.secret_hash)))) return fail('invalid_client', 401);

  const grant = { client_id: client.client_id, client_name: client.name };
  let refresh;
  if (b.grant_type === 'authorization_code') {
    // Deleting while reading makes a code single-use.
    const row = await db.prepare("DELETE FROM auth_tokens WHERE hash = ? AND kind = 'code' AND expires_at > ? RETURNING data").bind(await sha256(String(b.code || '')), sec()).first();
    const d = row ? JSON.parse(row.data) : null;
    if (!d || d.client_id !== client.client_id || (b.redirect_uri && b.redirect_uri !== d.redirect_uri) || (await sha256(String(b.code_verifier || ''))) !== d.challenge) return fail('invalid_grant');
    grant.grant_id = randomToken(9);
    refresh = await issue(db, 'refresh', grant);
  } else if (b.grant_type === 'refresh_token') {
    const d = await lookup(db, 'refresh', String(b.refresh_token || ''));
    if (!d || d.client_id !== client.client_id) return fail('invalid_grant');
    grant.grant_id = d.grant_id;
    refresh = String(b.refresh_token);
    await db.prepare('UPDATE auth_tokens SET expires_at = ? WHERE hash = ?').bind(sec() + TTL.refresh, d.hash).run();
  } else {
    return fail('unsupported_grant_type');
  }
  await db.prepare('DELETE FROM auth_tokens WHERE expires_at < ?').bind(sec()).run();
  return json({ access_token: await issue(db, 'access', grant), token_type: 'Bearer', expires_in: TTL.access, refresh_token: refresh, scope: 'tasks' }, 200, CORS);
}
