#!/usr/bin/env node
// Command-line client for the tracker's HTTP API (/v1). Its commands follow task.py's, so a
// script written for task.py needs little more than the program name changed.
//
//   delta list VEO [--state open|closed|all] [--due today|overdue|week|none]
//   delta add VEO "COM: Reply to Swathi" --due 2026-12-15 --priority High --duration 45m [--force]
//   delta update VEO 441 --status Blocked --waiting-on Enviri
//   delta done VEO 441,442 --comment "Sent EM-741"
//   delta comment VEO 441 "Sent the corrections to Vanessa"
//   delta show VEO 441             (or: delta show VEO-441)
//
// Settings come from DELTA_URL, DELTA_TOKEN and DELTA_ACTOR, or from ~/.config/delta/config.json
// ({"url": ..., "token": ..., "actor": ...}). Exit status: 0 done, 1 refused or failed, 2 bad usage.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const HELP = `delta: the task tracker from the command line

  delta list <project> [--state open|closed|all] [--status S] [--due overdue|today|week|none]
                       [--include-blocked] [--waiting-on NAME] [--link ID] [--label L] [--limit N]
  delta show <project> <number>          delta show <ID>
  delta add <project> <title> [--body TEXT] [--status S] [--priority P] [--due DATE]
                       [--duration 45m] [--label L]... [--link kind:id]... [--waiting-on NAME]
                       [--parent ID] [--force]
  delta update <project> <number>[,<number>...] [--title T] [--body TEXT] [--status S]
                       [--priority P] [--due DATE] [--duration D] [--label L]... [--link kind:id]...
                       [--unlink kind:id]... [--waiting-on NAME] [--waiting-since DATE]
                       [--comment TEXT] [--allow-mirror-edit]
  delta done <project> <number>[,...] [--comment TEXT]
  delta comment <project> <number>[,...] <text>
  delta search <text> [--project P] [--open]
  delta links <record-id>... [--project P] [--open] [--text]
                                        exits 3 when an id has no task
  delta day [<project>] [--date DATE] [--capacity 8h]
  delta overview
  delta activity [<project>] [--since DATE] [--actor NAME]
  delta export [<project>] [--comments] [--ndjson]
  delta projects
  delta settings <project> '<json>'     e.g. '{"require_due_date": true}'
  delta call <tool> ['<json>']          any tool, raw

Anywhere a <project> <number> pair goes, a full id such as VEO-441 works too.
--workstream is taken as a label. --json prints the answer as JSON.
Settings: DELTA_URL, DELTA_TOKEN, DELTA_ACTOR or ~/.config/delta/config.json.`;

const BOOLEAN = new Set(['force', 'json', 'open', 'include-blocked', 'allow-mirror-edit', 'text', 'comments', 'ndjson', 'help']);
const REPEATED = new Set(['label', 'workstream', 'link', 'unlink']);

function parseArgs(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { pos.push(...argv.slice(i + 1)); break; }
    if (!a.startsWith('--') || a === '-') { pos.push(a); continue; }
    let [k, v] = a.slice(2).split(/=(.*)/s);
    if (BOOLEAN.has(k)) { opt[k] = v === undefined ? true : v !== 'false'; continue; }
    if (v === undefined) {
      if (i + 1 >= argv.length) usage('--' + k + ' needs a value');
      v = argv[++i];
    }
    if (REPEATED.has(k)) (opt[k] = opt[k] || []).push(v);
    else opt[k] = v;
  }
  return { pos, opt };
}

function usage(why) {
  process.stderr.write((why ? 'delta: ' + why + '\n\n' : '') + HELP + '\n');
  process.exit(2);
}

function config() {
  let file = {};
  const path = process.env.DELTA_CONFIG || join(homedir(), '.config', 'delta', 'config.json');
  try { file = JSON.parse(readFileSync(path, 'utf8')); } catch (e) { /* no config file */ }
  const url = (process.env.DELTA_URL || file.url || '').replace(/\/+$/, '');
  const token = process.env.DELTA_TOKEN || file.token || '';
  if (!url || !token) {
    process.stderr.write('delta: set DELTA_URL and DELTA_TOKEN, or write ' + path + ' as {"url": "https://...", "token": "..."}\n');
    process.exit(2);
  }
  return { url, token, actor: process.env.DELTA_ACTOR || file.actor || 'cli' };
}

let CFG;
async function call(tool, args, query) {
  const read = query !== undefined;
  const target = CFG.url + '/v1/' + tool + (read && query ? '?' + query : '');
  let res;
  try {
    res = await fetch(target, {
      method: read ? 'GET' : 'POST',
      headers: Object.assign({ authorization: 'Bearer ' + CFG.token, 'x-actor': CFG.actor }, read ? {} : { 'content-type': 'application/json' }),
      body: read ? undefined : JSON.stringify(args || {}),
      signal: AbortSignal.timeout(Number(process.env.DELTA_TIMEOUT_MS) || 20000),
    });
  } catch (e) {
    die('could not reach ' + CFG.url + ': ' + (e && e.name === 'TimeoutError' ? 'timed out' : e && e.message));
  }
  const text = await res.text();
  if (!res.ok) {
    let why = text;
    try { const j = JSON.parse(text); why = j.error + (j.detail ? ' ' + j.detail : ''); } catch (e) { /* not JSON */ }
    die(why || 'HTTP ' + res.status);
  }
  return /^application\/json/.test(res.headers.get('content-type') || '') ? JSON.parse(text) : text;
}

function die(message) {
  process.stderr.write('delta: ' + message + '\n');
  process.exit(1);
}

const ID = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
let projectKeys = null;

// "VEO 441" or "VEO-441" or "VEO 441,442" -> ["VEO-441", ...]. A project given by name is looked up for its key.
async function resolveIds(project, list) {
  const parts = String(list).split(',').map((x) => x.trim()).filter(Boolean);
  const out = [];
  for (const p of parts) {
    if (ID.test(p) || !/^\d+$/.test(p)) { out.push(p); continue; }
    out.push((await keyOf(project)) + '-' + p);
  }
  return out;
}

async function keyOf(project) {
  if (!project) usage('give the project and the number, or a full id such as VEO-441');
  if (!projectKeys) projectKeys = await call('list_projects', {}, '');
  const v = String(project).toLowerCase();
  const p = projectKeys.find((x) => x.key.toLowerCase() === v || x.name.toLowerCase() === v);
  return p ? p.key : String(project).toUpperCase();
}

// Commands take "<project> <number>" or a lone full id: returns the ids and the arguments after them.
async function target(pos) {
  if (pos[0] && pos[0].split(',').every((x) => ID.test(x.trim()))) return { ids: await resolveIds(null, pos[0]), rest: pos.slice(1) };
  if (!pos[1]) usage('give the project and the number, or a full id such as VEO-441');
  return { ids: await resolveIds(pos[0], pos[1]), rest: pos.slice(2) };
}

function fields(opt) {
  const a = {};
  if (opt.title !== undefined) a.title = opt.title;
  if (opt.body !== undefined) a.description = opt.body;
  if (opt.status !== undefined) a.status = opt.status;
  if (opt.priority !== undefined) a.priority = opt.priority;
  if (opt.due !== undefined) a.due_date = opt.due;
  const est = opt.duration !== undefined ? opt.duration : opt.estimate;
  if (est !== undefined) a.estimate = est;
  if (opt['waiting-on'] !== undefined) a.waiting_on = opt['waiting-on'];
  if (opt['waiting-since'] !== undefined) a.waiting_since = opt['waiting-since'];
  if (opt.parent !== undefined) a.parent = opt.parent;
  if (opt.url !== undefined) a.url = opt.url;
  if (opt.link) a.links = opt.link;
  return a;
}

const labelsOf = (opt) => [].concat(opt.label || [], opt.workstream || []);
const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== false && v !== '').map(([k, v]) => [k, String(v)])).toString();
const mins = (m) => (m == null ? '' : m >= 60 ? Math.floor(m / 60) + 'h' + (m % 60 ? m % 60 + 'm' : '') : m + 'm');
const pad = (s, n) => String(s == null ? '' : s).slice(0, n).padEnd(n);

function row(t) {
  const wait = t.waiting_on ? '  [waiting on ' + t.waiting_on + (t.waiting_days != null ? ', ' + t.waiting_days + 'd' : '') + ']' : '';
  return '  ' + pad(t.id, 10) + pad(t.status, 12) + pad(t.priority || '', 8) + pad(t.due_date || '-', 12) + pad(mins(t.estimate), 7) + t.title.slice(0, 70) + wait;
}

function printTask(t) {
  const lines = ['# ' + t.id + ': ' + t.title, '', '**Status:** ' + t.status + (t.record ? '   (record: ' + t.record + (t.linear_synced_at ? ', synced ' + t.linear_synced_at.slice(0, 10) : '') + ')' : ''),
    '**Priority:** ' + (t.priority || '-'), '**Due:** ' + (t.due_date || '-'), '**Estimate:** ' + (mins(t.estimate) || '-'), '**Labels:** ' + ((t.labels || []).join(', ') || '-'), '**Project:** ' + t.project];
  if (t.waiting_on) lines.push('**Waiting on:** ' + t.waiting_on + (t.waiting_since ? ' since ' + t.waiting_since : '') + (t.waiting_days != null ? ' (' + t.waiting_days + ' days)' : ''));
  if (t.links) lines.push('**Links:** ' + t.links.map((l) => l.kind + ':' + l.id).join(', '));
  if (t.linear_identifier) lines.push('**Linear:** ' + t.linear_identifier + (t.url ? '  ' + t.url : ''));
  else if (t.url) lines.push('**URL:** ' + t.url);
  if (t.description) lines.push('', '## Description', t.description);
  if (t.comments && t.comments.length) {
    lines.push('', '## Notes (' + t.comments.length + ')');
    for (const c of t.comments) lines.push('', '--- ' + c.created_at.slice(0, 10) + ' ' + c.author, c.body);
  }
  return lines.join('\n');
}

async function main() {
  const { pos, opt } = parseArgs(process.argv.slice(2));
  const cmd = pos.shift();
  if (!cmd || opt.help || cmd === 'help') usage();
  CFG = config();
  const out = (data, text) => process.stdout.write((opt.json || text === undefined ? JSON.stringify(data, null, 2) : text) + '\n');

  switch (cmd) {
    case 'list': {
      if (!pos[0]) usage('list needs a project');
      const state = opt.state || 'open';
      if (!['open', 'closed', 'all'].includes(state)) usage('--state is open, closed or all');
      const status = opt.status || (state === 'closed' ? 'done,canceled' : state);
      const r = await call('list_tasks', null, qs({ project: pos[0], status, due: opt.due, include_blocked: opt['include-blocked'], waiting_on: opt['waiting-on'], link: opt.link && opt.link[0], label: opt.label && opt.label[0], sort: opt.sort || 'number', limit: opt.limit || 200 }));
      return out(r, r.tasks.map(row).join('\n') + '\n\n' + r.total + ' task(s), ' + r.scope + (r.total > r.tasks.length ? '. Showing ' + r.tasks.length + ': use --limit, or export' : ''));
    }
    case 'show': {
      const { ids } = await target(pos);
      const t = await call('get_task', null, qs({ id: ids[0] }));
      return out(t, printTask(t));
    }
    case 'add': {
      if (pos.length < 2) usage('add needs a project and a title');
      const a = Object.assign({ project: pos[0], title: pos.slice(1).join(' ') }, fields(opt));
      const labels = labelsOf(opt);
      if (labels.length) a.labels = labels;
      if (opt.force) a.force = true;
      const t = await call('create_task', a);
      return out(t, 'created ' + t.id + ': ' + t.title);
    }
    case 'update':
    case 'done': {
      const { ids } = await target(pos);
      const a = fields(opt);
      if (cmd === 'done') a.status = 'done';
      if (opt.unlink) a.unlink = opt.unlink;
      if (opt.comment !== undefined) a.comment = opt.comment;
      if (opt['allow-mirror-edit']) a.allow_mirror_edit = true;
      const labels = labelsOf(opt);
      if (labels.length) {
        // Labels are added to what the task has: fetch it first.
        if (ids.length > 1) die('--label works on one task at a time');
        const cur = await call('get_task', null, qs({ id: ids[0] }));
        a.labels = [...new Set((cur.labels || []).concat(labels))];
      }
      if (!Object.keys(a).length) usage('nothing to change: pass a field such as --status or --due');
      const r = await call('update_task', ids.length > 1 ? Object.assign({ ids }, a) : Object.assign({ id: ids[0] }, a));
      const done = r.tasks ? r.tasks.map((t) => t.id) : [r.id];
      return out(r, done.map((id) => (cmd === 'done' ? id + ' done' : 'updated ' + id)).join('\n'));
    }
    case 'comment': {
      const { ids, rest } = await target(pos);
      const body = rest.join(' ');
      if (!body) usage('comment needs the text');
      const r = await call('add_comment', ids.length > 1 ? { ids, body } : { id: ids[0], body });
      return out(r, (r.ids || [r.id]).map((id) => id + ' note added').join('\n'));
    }
    case 'search': {
      if (!pos.length) usage('search needs text');
      const r = await call('search_tasks', null, qs({ query: pos.join(' '), project: opt.project, open_only: opt.open, limit: opt.limit || 50 }));
      return out(r, r.tasks.map(row).join('\n') + '\n\n' + r.total + ' match(es) ' + JSON.stringify(r.by_status) + ', ' + r.scope);
    }
    case 'links': {
      if (!pos.length) usage('links needs one or more record ids, such as EM-741');
      const r = await call('lookup_links', null, qs({ ids: pos.join(','), project: opt.project, open_only: opt.open, text_fallback: opt.text }));
      const text = Object.entries(r.links).map(([id, hits]) => id + ': ' + (hits.length ? hits.map((h) => h.task + ' (' + h.status + (h.via ? ', text' : '') + ')').join(', ') : 'no task')).join('\n');
      out(r, text);
      return process.exit(r.missing.length ? 3 : 0);
    }
    case 'day': {
      const r = await call('plan_day', null, qs({ project: pos[0], date: opt.date, capacity: opt.capacity }));
      const part = (title, list) => (list.length ? '\n' + title + '\n' + list.map((t) => row(t) + (t.overdue ? '  (overdue)' : '')).join('\n') + '\n' : '');
      const text = r.date + (r.project ? ' ' + r.project : '') + ': ' + mins(r.planned_minutes) + ' planned of ' + mins(r.capacity_minutes) +
        (r.over_by_minutes ? ', over by ' + mins(r.over_by_minutes) : ', ' + mins(r.free_minutes) + ' free') + '\n' +
        part('Fits', r.fits) + part('Does not fit', r.does_not_fit) + part('No estimate', r.unestimated) + part('Waiting', r.waiting) +
        (Object.keys(r.overdue_by_status).length ? '\nOverdue by status: ' + Object.entries(r.overdue_by_status).map(([k, v]) => k + ' ' + v).join(', ') : '');
      return out(r, text);
    }
    case 'overview': return out(await call('overview', null, ''));
    case 'activity': {
      const r = await call('project_activity', null, qs({ project: pos[0], since: opt.since, actor: opt.actor, limit: opt.limit }));
      const text = r.events.map((e) => e.at.slice(0, 16).replace('T', ' ') + '  ' + pad(e.actor, 14) + pad(e.task, 10) + e.action + (e.changes ? ' ' + JSON.stringify(e.changes) : e.comment ? ': ' + e.comment.split('\n')[0].slice(0, 80) : '')).join('\n');
      return out(r, text + '\n\n' + r.count + ' change(s) since ' + r.since);
    }
    case 'export': {
      const q = qs({ project: pos[0], include_comments: opt.comments, status: opt.status, format: opt.ndjson ? 'ndjson' : '' });
      const r = await call('export_tasks', null, q);
      return process.stdout.write(typeof r === 'string' ? r : JSON.stringify(r, null, 2) + '\n');
    }
    case 'projects': {
      const r = await call('list_projects', null, '');
      return out(r, r.map((p) => '  ' + pad(p.key, 8) + pad(p.open_tasks + ' open', 10) + pad(p.total_tasks + ' total', 11) + p.name + (p.archived ? ' (archived)' : '') + (p.settings ? '  ' + JSON.stringify(p.settings) : '')).join('\n'));
    }
    case 'settings': {
      if (pos.length < 2) usage('settings needs a project key and a JSON object');
      let settings;
      try { settings = JSON.parse(pos[1]); } catch (e) { usage('settings must be JSON, such as \'{"require_due_date": true}\''); }
      const r = await call('save_project', { key: await keyOf(pos[0]), settings });
      return out(r, r.key + ' settings: ' + JSON.stringify(r.settings || {}));
    }
    case 'call': {
      if (!pos[0]) usage('call needs a tool name');
      let args = {};
      try { args = pos[1] ? JSON.parse(pos[1]) : {}; } catch (e) { usage('the arguments must be a JSON object'); }
      return out(await call(pos[0], args));
    }
    default: usage('unknown command "' + cmd + '"');
  }
}

main();
