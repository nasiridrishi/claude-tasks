// Temporary Worker that runs the end-to-end suite against a live deployment from inside
// Cloudflare. Bindings: TASKS (service binding to the deployed Worker), BASE (its public origin),
// PASSWORD (the same value as its ADMIN_PASSWORD) and RUN_KEY (a random path that starts the run).
// Deploy it, open /<RUN_KEY> once, read the JSON, then delete it.

import { runSuite } from './suite.js';

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== '/' + env.RUN_KEY) return new Response('Not found', { status: 404 });
    const send = (url, init) => env.TASKS.fetch(new Request(url, Object.assign({ redirect: 'manual' }, init)));
    return Response.json(await runSuite(send, env.BASE, env.PASSWORD));
  },
};
