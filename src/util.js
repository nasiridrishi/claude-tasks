// Small shared helpers. No dependencies.

export const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id',
  'access-control-expose-headers': 'www-authenticate',
  'access-control-max-age': '86400',
};

export const sec = () => Math.floor(Date.now() / 1000);
export const now = () => new Date().toISOString();

// Today's date (YYYY-MM-DD) in the configured time zone, so "overdue" follows the owner's day.
export function today(env, addDays) {
  const d = new Date(Date.now() + (addDays || 0) * 86400000);
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: env.TIMEZONE || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  } catch (e) {
    return d.toISOString().slice(0, 10);
  }
}

export function json(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, headers),
  });
}

export function html(body, status, formAction, nonce) {
  const csp = "default-src 'none'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" +
    (formAction ? ' ' + formAction : '') + (nonce ? "; script-src 'nonce-" + nonce + "'" : '');
  return new Response(body, {
    status: status || 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': csp,
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'same-origin',
    },
  });
}

export function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');
}

export function b64url(buf) {
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export const randomToken = (bytes) => b64url(crypto.getRandomValues(new Uint8Array(bytes || 32)));

export async function sha256(text) {
  return b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

// Compares two strings without leaking where they differ: both are hashed first.
export async function safeEqual(a, b) {
  const x = await sha256(a), y = await sha256(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

// The moment a day starts in the configured time zone, as a UTC ISO time, so that "since today"
// matches the stored UTC timestamps.
export function startOfDay(env, date) {
  const zone = env.TIMEZONE || 'UTC', guess = Date.parse(date + 'T00:00:00Z');
  const offset = (ms) => {
    try {
      const p = {};
      for (const x of new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms))) p[x.type] = Number(x.value);
      return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms;
    } catch (e) {
      return 0;
    }
  };
  // Twice, so a day on which the clocks change still lands on its own midnight.
  const first = guess - offset(guess);
  return new Date(guess - offset(first)).toISOString();
}
