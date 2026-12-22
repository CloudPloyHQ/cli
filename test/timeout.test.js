import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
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

test('up --timeout: a deploy that outlasts it exits 1 with deploy_timeout and says how to check it', async () => {
  const dir = await tree({ 'index.html': '<h1>hi</h1>' });
  mock.state.finishAfter = Infinity;
  const started = Date.now();
  const r = await run(['up', '--name', 'slow', '--timeout', '1'], { cwd: dir, env });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.ok(Date.now() - started >= 1000 && Date.now() - started < 5000);
  assert.equal(r.last.ok, false);
  assert.equal(r.last.error.code, 'deploy_timeout');
  assert.match(r.last.error.message, /still running after 1 s/);
  assert.match(r.last.error.message, /cloudploy status/);
  const dep = [...mock.state.deployments.values()].at(-1);
  assert.equal(r.last.error.details.deployment.uuid, dep.uuid);
  assert.equal(r.last.error.details.app.name, 'slow');
  assert.equal(dep.status, 'queued', 'the deploy is left running');
  assert.deepEqual(r.json.filter((o) => o.type === 'log').map((l) => l.line), ['Folder upload: 2 entries', 'Building image']);

  const again = await run(['redeploy', '--timeout', '1'], { cwd: dir, env });
  assert.equal(again.code, 1);
  assert.equal(again.last.error.code, 'deploy_timeout');
  assert.notEqual(again.last.error.details.deployment.uuid, dep.uuid);

  mock.state.finishAfter = 2;
  const ok = await run(['redeploy', '--timeout', '30'], { cwd: dir, env });
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  assert.equal(ok.last.deployment.status, 'success');
});

test('--timeout takes whole seconds from 1 up, and is checked before anything is sent', async () => {
  const dir = await tree({ 'index.html': '<h1>hi</h1>' });
  const sent = mock.state.requests.length;
  for (const bad of ['0', '-5', '1.5', 'soon', '']) {
    for (const cmd of ['up', 'redeploy']) {
      const r = await run([cmd, `--timeout=${bad}`], { cwd: dir, env });
      assert.equal(r.code, 2, `${cmd} ${bad}`);
      assert.equal(r.last.error.code, 'usage');
      assert.match(r.last.error.message, /--timeout takes whole seconds/);
    }
  }
  assert.equal(mock.state.requests.length, sent);
  const both = await run(['up', '--detach', '--timeout', '5'], { cwd: dir, env });
  assert.equal(both.code, 2);
  assert.match(both.last.error.message, /--timeout does not apply with --detach/);
});

test('help tells agents and CI to use --detach, then status', async () => {
  const out = sink(true);
  assert.equal(await main(['--help'], { env: {}, stdout: out, stderr: sink(true) }), 0);
  assert.match(out.text, /--timeout <seconds>/);
  assert.match(out.text, /-d, --detach/);
  assert.match(out.text, /Agents and CI: use --detach, then poll `cloudploy status`/);
});
