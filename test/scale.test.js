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

const sent = () => mock.state.scaleBodies.at(-1);

test('scale: copies, size, autoscale and sleep for the linked app', async () => {
  const dir = await tree({ 'index.html': 'hi' });
  assert.equal((await run(['scale', '2'], { cwd: dir, env })).last.error.code, 'not_linked');
  const up = await run(['up', '--name', 'shop'], { cwd: dir, env });
  const uuid = up.last.app.uuid;

  let r = await run(['scale', '2'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(sent(), { replicas: 2 });
  assert.deepEqual(r.json, [{ ok: true, app: uuid, status: 'scaling', replicas: 2, max_replicas: 3, size: 'tiny', autoscale: null, sleep_when_idle: true }]);
  assert.equal(mock.state.requests.filter((q) => q.method === 'POST').at(-1).path, `/v1/apps/${uuid}/scale`);

  r = await run(['scale', '--size', 'small'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(sent(), { replicas: 2, size: 'small' }, 'the copies it runs now are kept');
  assert.equal(r.last.size, 'small');

  r = await run(['scale', '1', '--size', 'medium', '--sleep', 'off'], { cwd: dir, env });
  assert.deepEqual(sent(), { replicas: 1, size: 'medium', sleep_when_idle: false });
  assert.equal(r.last.sleep_when_idle, false);

  r = await run(['scale', '--autoscale', '1-3'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(sent(), { autoscale: { min: 1, max: 3 } });
  assert.deepEqual(r.last.autoscale, { min: 1, max: 3 });

  const gets = mock.state.requests.length;
  r = await run(['scale', '--sleep', 'on', '--app', uuid], { cwd: await tree({ 'a.txt': 'a' }), env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(sent(), { sleep_when_idle: true });
  assert.equal(r.last.status, 'saved');
  assert.equal(mock.state.requests.length, gets + 1, 'one request');

  r = await run(['status'], { cwd: dir, env });
  assert.equal(r.last.app.replicas, 1);
});

test('scale: what a person reads', async () => {
  const dir = await tree({ 'index.html': 'hi' });
  await run(['up', '--name', 'site'], { cwd: dir, env });
  const say = async (...args) => {
    const out = sink(true);
    const err = sink(true);
    const code = await main(['scale', ...args], { env, cwd: dir, stdout: out, stderr: err });
    return code === 0 ? out.text : err.text;
  };
  assert.equal(await say('3'), 'Scaling to 3 copies at size tiny. Check it with `cloudploy status`.\n');
  assert.equal(await say('1', '--size', 'small'), 'Scaling to 1 copy at size small. Check it with `cloudploy status`.\n');
  assert.equal(await say('--autoscale', '1-2'), 'Scaling to 1 copy at size small, autoscaling from 1 to 2. Check it with `cloudploy status`.\n');
  assert.equal(await say('--sleep', 'off'), 'Saved. The app stays awake when idle.\n');
  assert.equal(await say('--sleep', 'on'), 'Saved. The app sleeps when idle and starts on the next request.\n');
  assert.equal(await say('4'), 'error [plan_limit]: The team\'s plan allows 3 copies of an app. Ask for fewer, or change the plan in the console.\n');
});

test('scale: brain\'s refusals pass through', async () => {
  const dir = await tree({ 'a.txt': 'a' });
  mock.state.uploadError = 'uploads_unavailable';
  await run(['up', '--name', 'fresh'], { cwd: dir, env });
  let r = await run(['scale', '2'], { cwd: dir, env });
  assert.equal(r.code, 1);
  assert.equal(r.last.error.code, 'not_deployed');
  assert.equal(r.last.error.status, 409);

  const srv = await tree({ 'index.html': 'hi' });
  await run(['up', '--name', 'onserver', '--server', '7'], { cwd: srv, env });
  r = await run(['scale', '--autoscale', '1-2'], { cwd: srv, env });
  assert.equal(r.last.error.code, 'autoscale_cloud_only');
  r = await run(['scale', '2', '--size', 'small'], { cwd: srv, env });
  assert.equal(r.last.error.code, 'invalid_size');
  r = await run(['scale', '4'], { cwd: srv, env });
  assert.equal(r.last.error.code, 'plan_limit');
  assert.equal(r.last.error.details.limit, 3);
  r = await run(['scale', '2', '--app', '00000000-0000-4000-8000-000000000000'], { cwd: srv, env });
  assert.equal(r.last.error.code, 'not_found');
});

const ON_SERVER = 'This app cannot autoscale on its server. An app with a worker, cron jobs, a volume or a template runs a fixed number of copies, and so does every app of a team that keeps no metrics history. Give it a fixed number of copies: `cloudploy scale <copies>`.';

test('scale --autoscale: an app on one of the team\'s own servers', async () => {
  const dir = await tree({ 'index.html': 'hi' });
  const uuid = (await run(['up', '--name', 'box-app', '--server', '7'], { cwd: dir, env })).last.app.uuid;
  const app = mock.state.apps.get(uuid);
  const auto = () => run(['scale', '--autoscale', '2-3'], { cwd: dir, env });
  const say = async (...args) => {
    const out = sink(true);
    const err = sink(true);
    const code = await main(['scale', ...args], { env, cwd: dir, stdout: out, stderr: err });
    return code === 0 ? out.text : err.text;
  };

  let r = await auto();
  assert.equal(r.code, 1);
  assert.deepEqual(r.last.error, { code: 'autoscale_cloud_only', message: 'Autoscaling on the team\'s own servers is not available for this team yet. Give the app a fixed number of copies.', status: 422 });

  mock.state.ownAutoscale = true;
  r = await auto();
  assert.deepEqual(r.last.error, { code: 'autoscale_unavailable', message: ON_SERVER, status: 422 }, 'the team keeps no metrics history');

  mock.state.metricsHistory = true;
  app.shared = true;
  r = await auto();
  assert.equal(r.code, 1);
  assert.deepEqual(r.last.error, { code: 'autoscale_unavailable', message: ON_SERVER, status: 422 }, 'a worker, cron, volume or template');
  assert.equal(await say('--autoscale', '1-2'), `error [autoscale_unavailable]: ${ON_SERVER}\n`);
  assert.equal(app.autoscale, undefined);
  app.shared = false;

  r = await run(['scale', '--size', 'small', '--autoscale', '1-2'], { cwd: dir, env });
  assert.equal(r.last.error.code, 'invalid_size');
  mock.state.maxReplicas = 2;
  r = await auto();
  assert.equal(r.last.error.code, 'plan_limit');
  assert.equal(r.last.error.message, 'The team\'s plan allows 2 copies of an app. Ask for fewer, or change the plan in the console.');
  mock.state.maxReplicas = 3;

  r = await auto();
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(sent(), { autoscale: { min: 2, max: 3 } });
  assert.deepEqual(r.json, [{ ok: true, app: uuid, status: 'scaling', replicas: 2, max_replicas: 3, autoscale: { min: 2, max: 3 } }]);
  assert.equal(await say('--autoscale', '1-3'), 'Scaling to 2 copies, autoscaling from 1 to 3. Check it with `cloudploy status`.\n');

  r = await run(['scale', '1'], { cwd: dir, env });
  assert.deepEqual(sent(), { replicas: 1 });
  assert.deepEqual(r.json, [{ ok: true, app: uuid, status: 'scaling', replicas: 1, max_replicas: 3, autoscale: null }], 'fixed copies turn autoscaling off');
  assert.equal(await say('2'), 'Scaling to 2 copies. Check it with `cloudploy status`.\n');
  mock.state.ownAutoscale = false;
});

test('scale --autoscale: a Cloud app that cannot autoscale is not told about servers', async () => {
  const dir = await tree({ 'index.html': 'hi' });
  const uuid = (await run(['up', '--name', 'own-service'], { cwd: dir, env })).last.app.uuid;
  mock.state.apps.get(uuid).ownService = true;
  const r = await run(['scale', '--autoscale', '1-2'], { cwd: dir, env });
  assert.equal(r.code, 1);
  assert.deepEqual(r.last.error, { code: 'autoscale_unavailable', message: 'Autoscaling is not available for this app. Give it a fixed number of copies.', status: 422 });
});

test('status shows the autoscale range and why the last scale failed, when brain returns them', async () => {
  const dir = await tree({ 'index.html': 'hi' });
  const uuid = (await run(['up', '--name', 'ranged'], { cwd: dir, env })).last.app.uuid;
  const app = mock.state.apps.get(uuid);
  const read = async () => {
    const out = sink(true);
    assert.equal(await main(['status'], { env, cwd: dir, stdout: out, stderr: sink(true) }), 0);
    return out.text.split('\n').filter((l) => /^  (runs on|scale):/.test(l));
  };
  const fields = async (cwd = dir) => (await run(['status'], { cwd, env })).last.app;

  assert.deepEqual([(await fields()).autoscale, (await fields()).scale_error], [null, null]);
  assert.deepEqual(await read(), ['  runs on:  CloudPloy Cloud, 1 copy']);

  await run(['scale', '--autoscale', '1-3'], { cwd: dir, env });
  app.scaleError = 'The server does not have enough free memory for another copy.';
  const now = await fields();
  assert.deepEqual(now.autoscale, { min: 1, max: 3 });
  assert.equal(now.scale_error, app.scaleError);
  assert.deepEqual(await read(), ['  runs on:  CloudPloy Cloud, 1 copy, autoscaling from 1 to 3', `  scale:    last scale failed: ${app.scaleError}`]);

  const srv = await tree({ 'index.html': 'hi' });
  await run(['up', '--name', 'plain-box', '--server', '7'], { cwd: srv, env });
  const plain = await fields(srv);
  assert.ok(!('autoscale' in plain), 'brain sends no range for an app on a server without own-server autoscaling');
  assert.equal(plain.scale_error, null);
  mock.state.ownAutoscale = true;
  assert.equal((await fields(srv)).autoscale, null);
  mock.state.ownAutoscale = false;

  const readme = (await docs()).readme;
  assert.ok(readme.includes('`uuid`, `name`, `type`, `status`, `url`, `server_id`, `replicas`, `autoscale`, `scale_error`, `last_deployed_at`'));
});

test('scale: usage errors send nothing; help and README', async () => {
  const dir = await tree({ 'index.html': 'hi' });
  await run(['up', '--name', 'use', '--detach'], { cwd: dir, env });
  const before = mock.state.requests.length;
  for (const args of [[], ['0'], ['11'], ['two'], ['1.5'], ['2', '3'], ['--size', 'huge'], ['--autoscale', '3'], ['--autoscale', '2-1'], ['--autoscale', '0-2'], ['--autoscale', '1-4'], ['--sleep', 'maybe']]) {
    const bad = await run(['scale', ...args], { cwd: dir, env });
    assert.equal(bad.code, 2, args.join(' '));
    assert.equal(bad.last.error.code, 'usage', args.join(' '));
  }
  assert.equal(mock.state.requests.length, before);
  const { help, readme } = await docs();
  assert.match(help, /\n  scale \[copies\] +/);
  for (const flag of ['--size <size>', '--autoscale <min>-<max>', '--sleep on|off']) assert.ok(help.includes(flag), flag);
  assert.ok(readme.includes('| `cloudploy scale [copies] [--size s] [--autoscale min-max] [--sleep on\\|off]` |'));
  assert.match(help, /--autoscale <min>-<max>  Run between min and max copies \(1 to 3\), by CPU use: on CloudPloy\n +Cloud, and on the team's own servers for an app without a worker, cron\n +jobs, a volume or a template\.\n/);
  assert.ok(!help.includes('--autoscale <min>-<max>  CloudPloy Cloud:'));
  assert.match(help, /--sleep on\|off       Stop the app when idle, start it on the next request: on CloudPloy Cloud,\n +and on the team's own servers for an app without a worker, cron jobs, a\n +volume or a template\.\n/);
  const row = readme.split('\n').find((l) => l.startsWith('| `cloudploy scale '));
  assert.match(row, /`--autoscale 1-3` runs between two counts by CPU use, on CloudPloy Cloud and on the team's own servers/);
  assert.match(row, /An app on a server with a worker, cron jobs, a volume or a template cannot autoscale \(`autoscale_unavailable`\)/);
  assert.match(row, /`--sleep on` stops an idle app until its next request, on CloudPloy Cloud and on the team's own servers/);
  assert.match(row, /with a worker, cron jobs, a volume or a template cannot sleep \(`sleep_unavailable`\)/);
});
