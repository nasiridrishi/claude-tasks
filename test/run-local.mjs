// Runs the end-to-end suite against a local wrangler dev server with a fresh local database.
// Usage: npm test

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite } from './suite.js';

const port = 8799, base = 'http://localhost:' + port, password = 'local-test-password';
const apiToken = 'local-test-api-token-0123456789abcdef';
const state = mkdtempSync(join(tmpdir(), 'claude-tasks-'));
const wrangler = join('node_modules', '.bin', 'wrangler');

const setup = spawnSync(wrangler, ['d1', 'execute', 'claude-tasks', '--local', '--persist-to', state, '--file', 'schema.sql'], { encoding: 'utf8' });
if (setup.status !== 0) { console.error(setup.stdout, setup.stderr); process.exit(1); }

const dev = spawn(wrangler, ['dev', '--port', String(port), '--persist-to', state, '--var', 'ADMIN_PASSWORD:' + password, '--var', 'API_TOKEN:' + apiToken], { stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
dev.stdout.on('data', (d) => { log += d; });
dev.stderr.on('data', (d) => { log += d; });

let code = 1;
try {
  let up = false;
  for (let i = 0; i < 120 && !up; i++) {
    await new Promise((r) => setTimeout(r, 500));
    up = await fetch(base + '/login').then((r) => r.ok, () => false);
  }
  if (!up) throw new Error('wrangler dev did not start\n' + log);
  const result = await runSuite((url, init) => fetch(url, Object.assign({ redirect: 'manual' }, init)), base, password, apiToken);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) console.error(log.slice(-3000));
  code = result.ok ? 0 : 1;
} catch (e) {
  console.error(e);
} finally {
  dev.kill();
  rmSync(state, { recursive: true, force: true });
}
process.exit(code);
