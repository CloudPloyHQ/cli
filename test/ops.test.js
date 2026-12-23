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
let dir;
let uuid;
before(async () => {
  mock = await startMock();
  env = { CLOUDPLOY_API: mock.url, CLOUDPLOY_TOKEN: TOKEN, CLOUDPLOY_CONFIG_DIR: await mkdtemp(join(tmpdir(), 'cloudploy-cfg-')) };
  dir = await tree({ 'index.html': 'hi' });
  uuid = (await run(['up', '--name', 'shop'], { cwd: dir, env })).last.app.uuid;
});
after(() => mock.close());

const text = async (args, cwd = dir) => {
  const out = sink(true);
  const code = await main(args, { env, cwd, stdout: out, stderr: sink(true) });
  return { code, out: out.text };
};
const sent = () => {
  const q = mock.state.requests.at(-1);
  return `${q.method} ${q.path}${q.query}`;
};
const database = (public_id, name, status = 'running') => {
  const d = { id: mock.state.databases.size + 1, public_id, name, kind: 'postgres', version: '17', status, operation: null, server_id: null, server_name: 'CloudPloy Cloud', links: [] };
  mock.state.databases.set(public_id, d);
  return d;
};

test('db stop, start and password rotate: brain\'s database back, and never a password', async () => {
  database('aa11bb22', 'ledger');
  let r = await run(['db', 'stop', 'ledger'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(sent(), 'POST /v1/databases/aa11bb22/stop');
  assert.deepEqual(Object.keys(r.last), ['ok', 'database']);
  assert.equal(r.last.database.operation, 'stop');
  r = await run(['db', 'stop', 'aa11bb22'], { cwd: dir, env });
  assert.equal(r.code, 1);
  assert.equal(r.last.error.code, 'database_already_stopped');
  r = await run(['db', 'password', 'rotate', 'ledger'], { cwd: dir, env });
  assert.equal(r.last.error.code, 'database_not_running');
  assert.equal((await text(['db', 'start', 'ledger'])).out, 'Starting ledger. Check `cloudploy db ls` until its status is running.\n');
  assert.equal((await run(['db', 'start', 'ledger'], { cwd: dir, env })).last.error.code, 'database_not_stopped');
  assert.equal((await text(['db', 'stop', 'ledger'])).out, 'Stopping ledger. Linked apps cannot reach it until `cloudploy db start ledger`.\n');
  await run(['db', 'start', 'ledger'], { cwd: dir, env });

  r = await run(['db', 'password', 'rotate', 'ledger'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(sent(), 'POST /v1/databases/aa11bb22/rotate-password');
  assert.equal(r.last.database.operation, 'rotate_password');
  assert.doesNotMatch(r.stdout, /"password"/);
  assert.equal((await text(['db', 'password', 'rotate', 'aa11bb22'])).out,
    'Rotating the password of ledger. Linked apps that were deployed are redeployed with the new one. The password is never shown.\n');
});

test('db delete: needs --confirm with the exact name, and --unlink while apps are linked', async () => {
  const d = database('cc33dd44', 'old');
  await run(['db', 'link', 'old'], { cwd: dir, env });
  const before = mock.state.requests.length;
  for (const args of [['delete'], ['delete', 'old'], ['delete', 'old', '--confirm', ''], ['delete', 'a', 'b', '--confirm', 'a'], ['stop'], ['stop', 'old', '--confirm', 'old'],
    ['start', 'old', '--unlink'], ['password'], ['password', 'show', 'old'], ['password', 'rotate'], ['ls', '--unlink']]) {
    const bad = await run(['db', ...args], { cwd: dir, env });
    assert.equal(bad.code, 2, args.join(' '));
    assert.equal(bad.last.error.code, 'usage');
  }
  assert.equal(mock.state.requests.length, before);
  assert.match((await run(['db', 'delete', 'old'], { cwd: dir, env })).last.error.message, /Pass --confirm <the database's name>/);

  let r = await run(['db', 'delete', 'old', '--confirm', 'Old'], { cwd: dir, env });
  assert.equal(r.code, 1);
  assert.equal(r.last.error.code, 'confirm_name_required');
  assert.match(r.last.error.message, /--confirm old/);
  r = await run(['db', 'delete', 'old', '--confirm', 'old'], { cwd: dir, env });
  assert.equal(r.last.error.code, 'database_linked');
  assert.match(r.last.error.message, /--unlink/);
  assert.equal(d.status, 'running');

  r = await run(['db', 'delete', 'cc33dd44', '--confirm', 'old', '--unlink'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(sent(), 'DELETE /v1/databases/cc33dd44?confirm_name=old&unlink_apps=true');
  assert.deepEqual(Object.keys(r.last), ['ok', 'database']);
  assert.equal(r.last.database.status, 'deleting');
  database('ee55ff66', 'tmp db');
  assert.equal((await text(['db', 'delete', 'tmp db', '--confirm', 'tmp db'])).out, 'Deleting tmp db with its data.\n');
  assert.equal(sent(), 'DELETE /v1/databases/ee55ff66?confirm_name=tmp+db');
});

test('servers start and stop', async () => {
  mock.state.servers = [{ id: 7, name: 'box', provider: 'aws', status: 'running' }, { id: 8, name: 'own', provider: null, status: 'running' }];
  let r = await run(['servers', 'stop', '7'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(sent(), 'POST /v1/servers/7/stop');
  assert.deepEqual(r.json, [{ ok: true, server_id: 7, status: 'stopping' }]);
  r = await run(['servers', 'stop', '7'], { cwd: dir, env });
  assert.equal(r.code, 1);
  assert.equal(r.last.error.code, 'not_running');
  assert.equal((await text(['servers', 'start', '7'])).out, 'Starting server 7. `cloudploy servers` shows when it is running.\n');
  r = await run(['servers', 'start', '7'], { cwd: dir, env });
  assert.equal(r.last.error.code, 'not_stopped');
  assert.match(r.last.error.message, /^The server is not stopped/);
  assert.equal((await text(['servers', 'stop', '7'])).out, 'Stopping server 7. Its apps and databases are down until `cloudploy servers start 7`.\n');
  r = await run(['servers', 'stop', '8'], { cwd: dir, env });
  assert.equal(r.last.error.code, 'unsupported_server');
  assert.equal(r.last.error.status, 422);
  r = await run(['servers', 'start', '9'], { cwd: dir, env });
  assert.equal(r.last.error.code, 'not_found');
  assert.match(r.last.error.message, /`cloudploy servers` lists them/);
  const before = mock.state.requests.length;
  for (const args of [['start'], ['stop', 'box'], ['start', '7', '8'], ['restart', '7']]) {
    const bad = await run(['servers', ...args], { cwd: dir, env });
    assert.equal(bad.code, 2, args.join(' '));
  }
  assert.equal(mock.state.requests.length, before);
});

test('metrics: CPU and memory of a CloudPloy Cloud app', async () => {
  let r = await run(['metrics'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, [{ ok: true, app: uuid, minutes: 60, period_seconds: 60, points: [] }]);
  assert.equal(sent(), `GET /v1/apps/${uuid}/metrics`);
  assert.equal((await text(['metrics'])).out, 'No metrics yet for the last 60 minutes.\n');
  mock.state.metrics = [
    { at: '2026-12-09T13:00:00Z', cpu_percent: 12.34, memory_percent: 40 },
    { at: '2026-12-09T13:05:00Z', cpu_percent: null, memory_percent: null },
  ];
  r = await run(['metrics', '--minutes', '360'], { cwd: dir, env });
  assert.equal(sent(), `GET /v1/apps/${uuid}/metrics?minutes=360`);
  assert.equal(r.last.period_seconds, 300);
  assert.deepEqual(r.last.points, mock.state.metrics);
  assert.deepEqual((await text(['metrics'])).out.trimEnd().split('\n'), [
    '2026-12-09T13:00:00Z  cpu 12.3%  memory 40.0%',
    '2026-12-09T13:05:00Z  cpu -      memory -',
  ]);
  const other = await tree({ 'a.txt': 'a' });
  await run(['up', '--name', 'onbox', '--server', '7', '--detach'], { cwd: other, env });
  r = await run(['metrics'], { cwd: other, env });
  assert.equal(r.code, 1);
  assert.equal(r.last.error.code, 'not_cloud');
  const before = mock.state.requests.length;
  for (const args of [['--minutes', '14'], ['--minutes', '1441'], ['--minutes', 'x'], ['cpu']]) assert.equal((await run(['metrics', ...args], { cwd: dir, env })).code, 2, args.join(' '));
  assert.equal(mock.state.requests.length, before);
});

test('previews: the app\'s pull request previews and settings', async () => {
  let r = await run(['previews'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, [{ ok: true, app: uuid, settings: { enabled: false, database: 'none', variables: [], per_app: 5, per_team: 20 }, previews: [] }]);
  assert.equal((await text(['previews', 'ls'])).out, 'No previews. Pull request previews are off for this app.\n');
  const pr = { pr_number: 7, app_uuid: '00000000-0000-4000-8000-000000000007', name: 'shop-pr-7', url: 'https://shop-pr-7.cloudploy.app', status: 'running',
    deployment_status: 'success', branch: 'fix', commit: 'abc1234', fork: false, approved_commit: null, title: 'Fix the cart', database_id: null, created_at: '2026-12-09T13:00:00Z' };
  mock.state.previews = [{ of: uuid, ...pr }, { of: uuid, ...pr, pr_number: 12, url: null, status: 'waiting', title: null }];
  r = await run(['previews', 'ls'], { cwd: dir, env });
  assert.deepEqual(r.last.previews[0], pr);
  assert.equal(r.last.settings.enabled, true);
  assert.deepEqual((await text(['previews'])).out.trimEnd().split('\n'), [
    '#7   running  https://shop-pr-7.cloudploy.app  fix  Fix the cart',
    '#12  waiting                                   fix',
  ]);
  assert.equal((await run(['previews', 'deploy', '7'], { cwd: dir, env })).code, 2);
});

test('domains primary: a verified domain becomes the app\'s address', async () => {
  await run(['domains', 'add', 'shop.example.com'], { cwd: dir, env });
  let r = await run(['domains', 'primary', 'shop.example.com'], { cwd: dir, env });
  assert.equal(r.code, 1);
  assert.equal(r.last.error.code, 'domain_not_verified');
  assert.match(r.last.error.message, /cloudploy domains verify/);
  mock.state.dnsOk = true;
  await run(['domains', 'verify', 'shop.example.com'], { cwd: dir, env });
  r = await run(['domains', 'primary', 'shop.example.com'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(sent(), `POST /v1/apps/${uuid}/domains/shop.example.com/primary`);
  assert.deepEqual(r.json, [{ ok: true, app: uuid, domain: 'shop.example.com', primary: true }]);
  assert.equal((await text(['domains', 'primary', 'shop.example.com'])).out, 'shop.example.com is now the primary domain. CloudPloy applies it in a minute or two.\n');
  assert.equal((await run(['domains', 'primary', 'nope.example.com'], { cwd: dir, env })).last.error.code, 'domain_not_found');
  assert.equal((await run(['domains', 'primary'], { cwd: dir, env })).code, 2);
  assert.equal((await run(['domains', 'primary', 'shop.example.com', '--primary'], { cwd: dir, env })).code, 2);
});

test('help and README have every new command', async () => {
  const help = (await text(['--help'])).out;
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  for (const [line, row] of [
    ['db delete <database>', '| `cloudploy db delete <database> --confirm <name> [--unlink]` |'],
    ['db stop <database>', '| `cloudploy db stop <database>`, `db start <database>` |'],
    ['db password rotate <database>', '| `cloudploy db password rotate <database>` |'],
    ['servers start <id>', '| `cloudploy servers start <id>`, `servers stop <id>` |'],
    ['metrics', '| `cloudploy metrics [--minutes n]` |'],
    ['previews', '| `cloudploy previews` |'],
    ['domains primary <domain>', '| `cloudploy domains primary <domain>` |'],
  ]) {
    assert.ok(help.includes(`\n  ${line}`), line);
    assert.ok(readme.includes(row), row);
  }
});
