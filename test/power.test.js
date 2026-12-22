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

const lastPost = () => mock.state.requests.filter((q) => q.method === 'POST').at(-1);

test('restart, stop and start queue the change for the linked app and say what was queued', async () => {
  const dir = await tree({ 'index.html': 'hi' });
  for (const cmd of ['restart', 'stop', 'start']) {
    const r = await run([cmd], { cwd: dir, env });
    assert.equal(r.code, 1, cmd);
    assert.equal(r.last.error.code, 'not_linked');
  }
  const up = await run(['up', '--name', 'shop'], { cwd: dir, env });
  const uuid = up.last.app.uuid;

  let r = await run(['restart'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, [{ ok: true, app: uuid, status: 'restarting' }]);
  assert.equal(lastPost().path, `/v1/apps/${uuid}/restart`);
  assert.equal(lastPost().headers['content-type'], undefined, 'no body');
  assert.equal(mock.state.apps.get(uuid).status, 'maintenance');

  r = await run(['stop'], { cwd: dir, env });
  assert.deepEqual(r.json, [{ ok: true, app: uuid, status: 'stopping' }]);
  assert.equal(lastPost().path, `/v1/apps/${uuid}/stop`);
  assert.equal(mock.state.apps.get(uuid).status, 'stopped');

  r = await run(['stop'], { cwd: dir, env });
  assert.equal(r.code, 1);
  assert.equal(r.last.error.code, 'already_stopped');
  assert.equal(r.last.error.status, 409);
  r = await run(['restart'], { cwd: dir, env });
  assert.equal(r.code, 1);
  assert.equal(r.last.error.code, 'app_stopped');

  r = await run(['start', '--app', uuid], { cwd: await tree({ 'a.txt': 'a' }), env });
  assert.deepEqual(r.json, [{ ok: true, app: uuid, status: 'starting' }]);
  assert.equal(lastPost().path, `/v1/apps/${uuid}/start`);
  assert.equal(mock.state.apps.get(uuid).status, 'running');
  r = await run(['start'], { cwd: dir, env });
  assert.equal(r.code, 1);
  assert.equal(r.last.error.code, 'not_stopped');
});

test('restart, stop and start: what a person reads', async () => {
  const dir = await tree({ 'index.html': 'hi' });
  await run(['up', '--name', 'site'], { cwd: dir, env });
  const say = async (cmd) => {
    const out = sink(true);
    assert.equal(await main([cmd], { env, cwd: dir, stdout: out, stderr: sink(true) }), 0);
    return out.text;
  };
  assert.equal(await say('restart'), 'Restart queued. Check it with `cloudploy status`.\n');
  assert.equal(await say('stop'), 'Stop queued. The app keeps its data and settings and answers 503 until `cloudploy start`.\n');
  assert.equal(await say('start'), 'Start queued. Check it with `cloudploy status`.\n');
});

test('restart, stop and start: brain\'s refusals, usage and the docs', async () => {
  const dir = await tree({ 'a.txt': 'a' });
  mock.state.uploadError = 'uploads_unavailable';
  await run(['up', '--name', 'fresh'], { cwd: dir, env });
  for (const cmd of ['restart', 'stop']) {
    const r = await run([cmd], { cwd: dir, env });
    assert.equal(r.code, 1);
    assert.equal(r.last.error.code, 'not_deployed');
  }
  const sent = mock.state.requests.length;
  for (const cmd of ['restart', 'stop', 'start']) {
    const extra = await run([cmd, 'now'], { cwd: dir, env });
    assert.equal(extra.code, 2);
    assert.equal(extra.last.error.code, 'usage');
  }
  assert.equal(mock.state.requests.length, sent);
  const gone = await run(['restart', '--app', '00000000-0000-4000-8000-000000000000'], { cwd: dir, env });
  assert.equal(gone.last.error.code, 'not_found');

  const { help, readme } = await docs();
  assert.match(help, /\n  restart +Restart the app's running copies\./);
  assert.match(help, /\n  stop +Stop the app\./);
  assert.match(help, /\n  start +Start a stopped app\./);
  for (const cmd of ['restart', 'stop', 'start']) assert.ok(readme.includes(`| \`cloudploy ${cmd}\` |`), cmd);
});
