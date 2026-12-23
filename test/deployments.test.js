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

test('deployments: the linked app\'s deploys, newest first, with brain\'s fields', async () => {
  const dir = await tree({ 'index.html': 'hi' });
  const none = await run(['deployments'], { cwd: dir, env });
  assert.equal(none.code, 1);
  assert.equal(none.last.error.code, 'not_linked');

  const first = await run(['up', '--name', 'shop'], { cwd: dir, env });
  mock.state.failNext = true;
  const second = await run(['up'], { cwd: dir, env });
  const third = await run(['up', '--detach'], { cwd: dir, env });
  const uuid = first.last.app.uuid;

  const r = await run(['deployments'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.length, 1);
  assert.equal(r.last.app, uuid);
  assert.deepEqual(r.last.deployments.map((d) => [d.uuid, d.status]), [
    [third.last.deployment.uuid, 'queued'],
    [second.last.error.details.deployment.uuid, 'failed'],
    [first.last.deployment.uuid, 'success'],
  ]);
  assert.deepEqual(Object.keys(r.last.deployments[2]).sort(), [
    'app_uuid', 'author', 'branch', 'commit_hash', 'commit_message', 'created_at', 'duration', 'finished_at', 'started_at', 'status', 'type', 'upload_id', 'uuid',
  ]);
  assert.equal(r.last.deployments[2].upload_id, first.last.upload.id);

  const one = await run(['deployments', '--limit', '1'], { cwd: dir, env });
  assert.deepEqual(one.last.deployments.map((d) => d.uuid), [third.last.deployment.uuid]);
  assert.equal(mock.state.requests.at(-1).path, `/v1/apps/${uuid}/deployments`);

  const byApp = await run(['deployments', '--app', uuid, '-n', '2'], { cwd: await tree({ 'a.txt': 'a' }), env });
  assert.equal(byApp.last.deployments.length, 2);

  const out = sink(true);
  assert.equal(await main(['deployments', '--app', uuid], { env, stdout: out, stderr: sink(true) }), 0);
  const lines = out.text.trimEnd().split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], new RegExp(`^2026-12-09T13:00:00Z +queued +deploy +${third.last.deployment.uuid} +Folder upload$`));
  assert.match(lines[2], /success/);
});

test('deployments: an app that never deployed, a missing app, and bad arguments', async () => {
  const dir = await tree({ 'a.txt': 'a' });
  mock.state.uploadError = 'uploads_unavailable';
  const made = await run(['up', '--name', 'fresh'], { cwd: dir, env });
  assert.equal(made.last.error.code, 'uploads_unavailable');
  const r = await run(['deployments'], { cwd: dir, env });
  assert.equal(r.code, 0);
  assert.deepEqual(r.last.deployments, []);
  const out = sink(true);
  assert.equal(await main(['deployments'], { env, cwd: dir, stdout: out, stderr: sink(true) }), 0);
  assert.equal(out.text, 'No deployments yet. Run `cloudploy up`.\n');

  const gone = await run(['deployments', '--app', '00000000-0000-4000-8000-000000000000'], { cwd: dir, env });
  assert.equal(gone.code, 1);
  assert.equal(gone.last.error.code, 'not_found');

  const sent = mock.state.requests.length;
  for (const args of [['--limit', '0'], ['--limit', '101'], ['--limit', 'x'], ['--limit', '1.5'], ['extra']]) {
    const bad = await run(['deployments', ...args], { cwd: dir, env });
    assert.equal(bad.code, 2, args.join(' '));
    assert.equal(bad.last.error.code, 'usage');
  }
  assert.equal(mock.state.requests.length, sent);
});

test('deployments is in the help and the README', async () => {
  const { help, readme } = await docs();
  assert.match(help, /\n  deployments +The app's deploys, newest first\.\n +-n, --limit <n> /);
  assert.match(readme, /\| `cloudploy deployments \[-n <count>\]` \|/);
});

test('deployments cancel: cancels a queued deployment and prints brain\'s deployment', async () => {
  const dir = await tree({ 'index.html': 'hi' });
  const up = await run(['up', '--name', 'queue', '--detach'], { cwd: dir, env });
  const app = up.last.app.uuid;
  const dep = up.last.deployment.uuid;

  const r = await run(['deployments', 'cancel', dep], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.length, 1);
  assert.equal(r.last.app, app);
  assert.equal(r.last.deployment.uuid, dep);
  assert.equal(r.last.deployment.status, 'cancelled');
  const sent = mock.state.requests.at(-1);
  assert.equal(`${sent.method} ${sent.path}`, `POST /v1/apps/${app}/deployments/${dep}/cancel`);
  assert.ok(sent.headers['idempotency-key']);

  const again = await run(['deployments', 'cancel', dep], { cwd: dir, env });
  assert.equal(again.code, 1);
  assert.equal(again.last.error.code, 'not_queued');
  assert.equal(again.last.error.status, 409);
  assert.match(again.last.error.message, /already started or ended/);

  const next = await run(['up', '--detach'], { cwd: dir, env });
  const out = sink(true);
  assert.equal(await main(['deployments', 'cancel', next.last.deployment.uuid], { env, cwd: dir, stdout: out, stderr: sink(true) }), 0);
  assert.equal(out.text, `Cancelled deployment ${next.last.deployment.uuid}.\n`);

  const gone = await run(['deployments', 'cancel', '00000000-0000-4000-8000-000000000000'], { cwd: dir, env });
  assert.equal(gone.code, 1);
  assert.equal(gone.last.error.code, 'not_found');
  assert.equal(gone.last.error.message, 'No deployment 00000000-0000-4000-8000-000000000000 on this app. `cloudploy deployments` lists them.');

  const move = await run(['up', '--detach'], { cwd: dir, env });
  mock.state.deployments.get(move.last.deployment.uuid).type = 'resize';
  const fixed = await run(['deployments', 'cancel', move.last.deployment.uuid, '--app', app], { cwd: await tree({ 'a.txt': 'a' }), env });
  assert.equal(fixed.code, 1);
  assert.equal(fixed.last.error.code, 'not_cancellable');
});

test('deployments cancel: usage errors send nothing; help and README', async () => {
  const dir = await tree({ 'a.txt': 'a' });
  const sent = mock.state.requests.length;
  for (const args of [['cancel'], ['cancel', 'a', 'b'], ['cancel', 'a', '--limit', '2'], ['stop', 'a']]) {
    const bad = await run(['deployments', ...args], { cwd: dir, env });
    assert.equal(bad.code, 2, args.join(' '));
    assert.equal(bad.last.error.code, 'usage');
  }
  assert.equal(mock.state.requests.length, sent);
  assert.equal((await run(['deployments', 'cancel', 'x'], { cwd: dir, env })).last.error.code, 'not_linked');
  const { help, readme } = await docs();
  assert.match(help, /\n  deployments cancel <uuid> +Cancel a deployment that has not started/);
  assert.ok(readme.includes('| `cloudploy deployments cancel <uuid>` |'));
});
