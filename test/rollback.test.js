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

const docs = async () => {
  const out = sink(true);
  await main(['--help'], { env: {}, stdout: out, stderr: sink(true) });
  return { help: out.text, readme: await readFile(new URL('../README.md', import.meta.url), 'utf8') };
};

test('rollback: back to the release before the last deploy, following the rollback deployment', async () => {
  const dir = await tree({ 'index.html': 'v1' });
  const none = await run(['rollback'], { cwd: dir, env });
  assert.equal(none.code, 1);
  assert.equal(none.last.error.code, 'not_linked');

  const first = await run(['up', '--name', 'shop'], { cwd: dir, env });
  const uuid = first.last.app.uuid;
  const early = await run(['rollback'], { cwd: dir, env });
  assert.equal(early.code, 1);
  assert.equal(early.last.error.code, 'no_previous_image');
  assert.equal(early.last.error.status, 409);

  await run(['up'], { cwd: dir, env });
  const before = mock.state.deployments.size;
  const puts = mock.state.puts.length;
  const r = await run(['rollback'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(mock.state.deployments.size, before + 1);
  assert.equal(mock.state.puts.length, puts, 'nothing uploaded');
  const dep = [...mock.state.deployments.values()].at(-1);
  assert.equal(dep.type, 'rollback');
  assert.deepEqual(r.last.deployment, { uuid: dep.uuid, status: 'success', duration: 12 });
  assert.equal(r.last.app.uuid, uuid);
  assert.equal(r.last.app.status, 'running');
  assert.equal(r.last.rollback, true);
  assert.match(r.last.console_url, new RegExp(`/t/test-team/apps/${uuid}$`));
  assert.ok(r.json.some((o) => o.type === 'log' && o.line === 'Live' && o.deployment === dep.uuid));
  const post = mock.state.requests.filter((q) => q.method === 'POST').at(-1);
  assert.equal(post.path, `/v1/apps/${uuid}/rollback`);
  assert.equal(post.headers['content-type'], undefined, 'no body');
});

test('rollback --detach returns once it is queued; a failed rollback exits 1', async () => {
  const dir = await tree({ 'index.html': 'v1' });
  const first = await run(['up', '--name', 'api'], { cwd: dir, env });
  await run(['up'], { cwd: dir, env });
  const r = await run(['rollback', '-d', '--app', first.last.app.uuid], { cwd: await tree({ 'a.txt': 'a' }), env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.length, 1);
  assert.equal(r.last.deployment.status, 'queued');
  assert.equal(mock.state.deployments.get(r.last.deployment.uuid).type, 'rollback');

  const busy = await run(['rollback'], { cwd: dir, env });
  assert.equal(busy.code, 1);
  assert.equal(busy.last.error.code, 'deploy_in_progress');

  await run(['logs', '--build', '--follow'], { cwd: dir, env });
  mock.state.failNext = true;
  const failed = await run(['rollback'], { cwd: dir, env });
  assert.equal(failed.code, 1);
  assert.equal(failed.last.error.code, 'deploy_failed');
  assert.equal(failed.last.error.details.deployment.status, 'failed');
});

test('rollback of an app whose first deploy failed: no deployment, CloudPloy cleans up', async () => {
  const dir = await tree({ 'index.html': 'v1' });
  mock.state.failNext = true;
  const first = await run(['up', '--name', 'broken'], { cwd: dir, env });
  assert.equal(first.last.error.code, 'deploy_failed');
  const r = await run(['rollback'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.length, 1);
  assert.equal(r.last.status, 'rolling_back');
  assert.equal(r.last.deployment, null);
  assert.equal(r.last.app.name, 'broken');

  const out = sink(true);
  const err = sink(true);
  assert.equal(await main(['rollback'], { env, cwd: dir, stdout: out, stderr: err }), 0);
  assert.equal(out.text, 'Rolling back broken: CloudPloy is removing what its failed first deploy left behind. Check it with `cloudploy status`.\n');
});

test('rollback: usage, a missing app, and the docs', async () => {
  const dir = await tree({ 'a.txt': 'a' });
  const extra = await run(['rollback', 'v1'], { cwd: dir, env });
  assert.equal(extra.code, 2);
  assert.equal(extra.last.error.code, 'usage');
  const gone = await run(['rollback', '--app', '00000000-0000-4000-8000-000000000000'], { cwd: dir, env });
  assert.equal(gone.code, 1);
  assert.equal(gone.last.error.code, 'not_found');
  const { help, readme } = await docs();
  assert.match(help, /\n  rollback +Go back to the release that ran before the last deploy/);
  assert.match(help, /rollback[^\n]*\n(?: {20,}[^\n]*\n)* +-d, --detach /);
  assert.match(readme, /\| `cloudploy rollback \[-d, --detach\]` \|/);
});
