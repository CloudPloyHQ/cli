import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile } from 'node:fs/promises';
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

const exists = (path) => access(path).then(() => true, () => false);

test('app delete is apps delete: it needs --yes without a terminal, then deletes and unlinks', async () => {
  const dir = await tree({ 'index.html': 'hi' });
  const up = await run(['up', '--name', 'old', '--detach'], { cwd: dir, env });
  const uuid = up.last.app.uuid;
  mock.state.deployments.get(up.last.deployment.uuid).status = 'success';
  const sent = mock.state.requests.length;
  const no = await run(['app', 'delete'], { cwd: dir, env });
  assert.equal(no.code, 2);
  assert.match(no.last.error.message, /Pass --yes/);
  assert.equal(mock.state.requests.length, sent);

  const r = await run(['app', 'delete', '--yes'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, [{ ok: true, app: { uuid, name: 'old' }, status: 'deleting', unlinked: true }]);
  const last = mock.state.requests.at(-1);
  assert.equal(`${last.method} ${last.path}${last.query}`, `DELETE /v1/apps/${uuid}?confirm=true`);
  assert.ok(!mock.state.apps.has(uuid));
  assert.ok(!(await exists(join(dir, '.cloudploy.json'))));
});

test('env import <file>: sets the file\'s variables like env set --from-file, values never printed', async () => {
  const dir = await tree({ 'index.html': 'hi', '.env': 'TOKEN=s3cr3t-value\nexport PLAIN="two words"\n' });
  const up = await run(['up', '--name', 'cfg', '--detach'], { cwd: dir, env });
  const stored = () => mock.state.env.get(up.last.app.uuid);

  const r = await run(['env', 'import', '.env'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, [{ ok: true, app_uuid: up.last.app.uuid, created: ['TOKEN', 'PLAIN'], updated: [], removed: [] }]);
  assert.deepEqual([...stored()], [['TOKEN', { value: 's3cr3t-value', secret: false }], ['PLAIN', { value: 'two words', secret: false }]]);
  const sentBody = mock.state.requests.at(-1);
  assert.equal(`${sentBody.method} ${sentBody.path}`, `PATCH /v1/apps/${up.last.app.uuid}/env`);

  const out = sink(true);
  const err = sink(true);
  assert.equal(await main(['env', 'import', '.env', '--secret'], { env, cwd: dir, stdout: out, stderr: err }), 0);
  assert.equal(out.text, 'Saved (TOKEN, PLAIN). Run `cloudploy redeploy` to deploy with them.\n');
  assert.ok(!(out.text + err.text + r.stdout).includes('s3cr3t-value'));
  assert.equal(stored().get('TOKEN').secret, true);
});

test('env import: one readable file, or a usage error that sends nothing; help and README', async () => {
  const dir = await tree({ 'index.html': 'hi', '.env': 'A=1\n', 'bad.env': 'PASSWORD hunter2\n' });
  await run(['up', '--name', 'cfg2', '--detach'], { cwd: dir, env });
  const sent = mock.state.requests.length;
  for (const [args, says] of [
    [['import'], /^`cloudploy env import <file>` takes one \.env file\.$/],
    [['import', '.env', 'B=2'], /^`cloudploy env import <file>` takes one \.env file\.$/],
    [['import', '.env', '--from-file', '.env'], /--from-file applies only to `cloudploy env set`/],
    [['import', 'nope.env'], /^Cannot read nope\.env \(ENOENT\)\.$/],
    [['import', 'bad.env'], /^bad\.env: line 1 is not KEY=VALUE\.$/],
  ]) {
    const bad = await run(['env', ...args], { cwd: dir, env });
    assert.equal(bad.code, 2, args.join(' '));
    assert.match(bad.last.error.message, says);
    assert.ok(!bad.stdout.includes('hunter2'));
  }
  assert.equal(mock.state.requests.length, sent);
  const help = sink(true);
  await main(['--help'], { env: {}, stdout: help, stderr: sink(true) });
  assert.match(help.text, /\n  env import <file> +Set the variables of a \.env file/);
  assert.match(help.text, /\n  app delete +Short for `apps delete`\./);
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  assert.ok(readme.includes('| `cloudploy env import <file> [--secret]` |'));
  assert.ok(readme.includes('`app delete` is short for `apps delete`'));
});
