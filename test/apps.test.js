import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { main } from '../src/cli.js';
import { startMock, TOKEN } from './mock-server.js';
import { run, sink, tree } from './helpers.js';

let mock;
let env;
before(async () => {
  mock = await startMock();
  env = { CLOUDPLOY_API: mock.url, CLOUDPLOY_TOKEN: TOKEN, CLOUDPLOY_CONFIG_DIR: await mkdtemp(join(tmpdir(), 'cloudploy-cfg-')) };
});
after(() => mock.close());

test('apps: an empty team is an empty list, and a person is told how to make one', async () => {
  const r = await run(['apps'], { env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.last, { ok: true, apps: [] });
  const out = sink(true);
  assert.equal(await main(['apps'], { env, stdout: out, stderr: sink(true) }), 0);
  assert.equal(out.text, 'No apps yet. Run `cloudploy up` in a folder to create one.\n');
});

test('apps: lists every app of the team across pages, needs no linked folder', async () => {
  const dir = await tree({ 'index.html': 'hi' });
  const web = await run(['up', '--name', 'web', '--detach'], { cwd: dir, env });
  const api = await run(['up', '--name', 'api', '--server', '7', '--detach'], { cwd: await tree({ 'index.html': 'hi' }), env });
  const img = await run(['up', '--image', 'nginx:1.27', '--detach'], { cwd: await tree({ 'a.txt': 'a' }), env });
  mock.state.requests.length = 0;
  mock.state.pageSize = 2;

  const r = await run(['apps'], { cwd: await tree({ 'a.txt': 'a' }), env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.length, 1);
  assert.deepEqual(r.last.apps, [
    { uuid: web.last.app.uuid, name: 'web', type: 'custom', status: 'deploying', url: null, target: 'cloud', server_id: null, last_deployed_at: null },
    { uuid: api.last.app.uuid, name: 'api', type: 'custom', status: 'deploying', url: null, target: 'server', server_id: 7, last_deployed_at: null },
    { uuid: img.last.app.uuid, name: 'nginx', type: 'custom', status: 'deploying', url: null, target: 'cloud', server_id: null, last_deployed_at: null },
  ]);
  const lists = mock.state.requests.filter((q) => q.path === '/v1/apps');
  assert.equal(lists.length, 2);
  assert.deepEqual(mock.state.requests.map((q) => q.method), ['GET', 'GET']);

  const out = sink(true);
  assert.equal(await main(['apps'], { env, stdout: out, stderr: sink(true) }), 0);
  const lines = out.text.trimEnd().split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], new RegExp(`^web +deploying +CloudPloy Cloud +${web.last.app.uuid}$`));
  assert.match(lines[1], new RegExp(`^api +deploying +server 7 +${api.last.app.uuid}$`));
  mock.state.pageSize = 100;
});

test('apps: takes no argument; a read-only failure passes brain\'s code through', async () => {
  const extra = await run(['apps', 'web'], { env });
  assert.equal(extra.code, 2);
  assert.equal(extra.last.error.code, 'usage');
  const bad = await run(['apps'], { env: { ...env, CLOUDPLOY_TOKEN: 'cp_wrong' } });
  assert.equal(bad.code, 1);
  assert.equal(bad.last.error.code, 'invalid_token');
});

test('apps is in the help and the README', async () => {
  const out = sink(true);
  await main(['--help'], { env: {}, stdout: out, stderr: sink(true) });
  assert.match(out.text, /\n  apps +List the team's apps\./);
  assert.match(await readFile(new URL('../README.md', import.meta.url), 'utf8'), /\| `cloudploy apps` \|/);
});
