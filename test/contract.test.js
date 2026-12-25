import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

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
  await run(['domains', 'add', 'example.com'], { cwd: dir, env });
});
after(() => mock.close());

const readme = () => readFile(new URL('../README.md', import.meta.url), 'utf8');
const ticked = (cell) => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
const NESTED = { metrics: (r) => r.points[0], previews: (r) => r.previews[0], servers: (r) => r.servers[0], apps: (r) => r.apps[0], status: (r) => r.app, deployments: (r) => r.deployments[0], 'env list': (r) => r.variables[0] };

test('every read command prints the fields the README promises, with --json on a terminal and without one', async () => {
  mock.state.databases.set('ab12cd34', { public_id: 'ab12cd34', name: 'main', kind: 'postgres', version: '17', status: 'running', server_name: 'CloudPloy Cloud', links: [] });
  await run(['env', 'set', 'A=1'], { cwd: dir, env });
  mock.state.metrics = [{ at: '2026-12-09T13:00:00Z', cpu_percent: 12.5, memory_percent: 40 }];
  mock.state.previews = [{
    of: uuid, pr_number: 7, app_uuid: null, name: 'shop-pr-7', url: null, status: 'waiting', deployment_status: null, branch: 'fix', commit: 'abc1234',
    fork: true, approved_commit: null, title: 'Fix', database_id: null, created_at: '2026-12-09T13:00:00Z',
  }];
  mock.state.servers = [{
    id: 7, name: 'box', hostname: 'box.example.com', provider: 'aws', region: 'us-east-2', instance_type: 't4g.small', status: 'running',
    ip_address: '203.0.113.7', ipv6_address: null, created_at: '2026-12-09T13:00:00Z', provisioned_at: '2026-12-09T13:05:00Z',
  }];
  const section = (await readme()).split('## JSON output')[1].split('\n## ')[0];
  const rows = section.split('\n').filter((l) => l.startsWith('| `cloudploy ')).map((l) => l.split(' | ').map((c) => c.replace(/^\| | \|$/g, '')));
  assert.deepEqual(rows.map((r) => ticked(r[0])[0]), [
    'cloudploy whoami', 'cloudploy apps', 'cloudploy status', 'cloudploy deployments', 'cloudploy logs', 'cloudploy logs --build',
    'cloudploy env list', 'cloudploy domains ls', 'cloudploy db ls', 'cloudploy db backups ls main', 'cloudploy servers', 'cloudploy metrics',
    'cloudploy previews', 'cloudploy open', 'cloudploy --version',
    'cloudploy otel',
  ]);
  for (const [command, fields, item] of rows) {
    const name = ticked(command)[0].replace('cloudploy ', '');
    const piped = await run(name.split(' '), { cwd: dir, env });
    assert.equal(piped.code, 0, name);
    const out = sink(true);
    const err = sink(true);
    assert.equal(await main([...name.split(' '), '--json'], { env, cwd: dir, stdout: out, stderr: err }), 0, name);
    assert.equal(err.text, '', name);
    const lines = out.text.trimEnd().split('\n').map((l) => JSON.parse(l));
    for (const last of [piped.last, lines.at(-1)]) {
      assert.deepEqual(Object.keys(last), ['ok', ...ticked(fields)], name);
      assert.equal(last.ok, true);
      if (NESTED[name]) assert.deepEqual(Object.keys(NESTED[name](last)), ticked(item), `${name}: each`);
    }
    for (const l of lines.slice(0, -1)) assert.deepEqual(Object.keys(l), ['type', ...ticked(item)], `${name}: log line`);
    assert.equal(lines.length > 1, name.startsWith('logs'), name);
  }
});

const COMMANDS = [
  ['registries'], ['registries', 'remove', '1'],
  ['whoami'], ['apps'], ['up'], ['up', '--image', 'nginx:1.27'], ['redeploy'], ['rollback'], ['logs'], ['logs', '--build'], ['restart'], ['stop'], ['start'],
  ['run', 'ls'],
  ['status'], ['deployments'], ['open'], ['open', '--console'], ['scale', '2'], ['env', 'list'], ['env', 'set', 'A=1'], ['env', 'unset', 'A'],
  ['domains', 'ls'], ['domains', 'add', 'a.example.com'], ['domains', 'verify', 'example.com'], ['domains', 'rm', 'example.com'], ['db', 'ls'], ['db', 'link', 'main'],
  ['domains', 'primary', 'example.com'], ['db', 'delete', 'main', '--confirm', 'main'], ['db', 'stop', 'main'], ['db', 'start', 'main'],
  ['db', 'import', 'main', 'index.html', '--confirm', 'main'],
  ['db', 'password', 'rotate', 'main'], ['servers'], ['servers', 'start', '7'], ['servers', 'stop', '7'], ['metrics'], ['previews'],
  ['alerts', 'channels'], ['alerts', 'channels', 'add', 'slack', 'https://hooks.slack.com/services/a'], ['alerts', 'channels', 'test', 'ch_1'],
  ['alerts', 'channels', 'remove', 'ch_1'],
  ['otel'], ['otel', '--team'], ['otel', 'set', 'https://otlp.example.com'], ['otel', 'off'], ['otel', 'remove'],
];

test('every command: a refusal is one JSON error with brain\'s code and exit 1, with no terminal and nothing asked', async () => {
  const cwd = await tree({ 'index.html': 'hi' });
  for (const args of COMMANDS) {
    const r = await run([...args, '--app', uuid], { cwd, env: { ...env, CLOUDPLOY_TOKEN: 'cp_wrong' } });
    assert.equal(r.code, 1, args.join(' '));
    assert.equal(r.json.length, 1, args.join(' '));
    assert.deepEqual(Object.keys(r.last), ['ok', 'error'], args.join(' '));
    assert.equal(r.last.error.code, 'invalid_token', args.join(' '));
    assert.equal(r.last.error.status, 401);
    assert.equal(r.stderr, '', args.join(' '));
    const none = await run([...args, '--app', uuid], { cwd, env: { CLOUDPLOY_API: mock.url, CLOUDPLOY_CONFIG_DIR: env.CLOUDPLOY_CONFIG_DIR } });
    assert.equal(none.code, 1, args.join(' '));
    assert.equal(none.last.error.code, 'not_logged_in', args.join(' '));
    const usage = await run([...args, '--nope'], { cwd, env });
    assert.equal(usage.code, 2, args.join(' '));
    assert.equal(usage.last.error.code, 'usage');
  }
});

test('no terminal: link and login name what to pass and never wait for an answer', async () => {
  const cwd = await tree({ 'a.txt': 'a' });
  const link = await run(['link'], { cwd, env });
  assert.equal(link.code, 2);
  assert.match(link.last.error.message, /^Pass the app: `cloudploy link <uuid or name>`\./);
  const login = await run(['login'], { cwd, env, input: '' });
  assert.equal(login.code, 2);
  assert.equal(login.last.error.message, 'No token on stdin. Pipe one: `printf %s "$TOKEN" | cloudploy login`. Or set CLOUDPLOY_TOKEN and skip `cloudploy login`.');

  const keyboard = Object.assign(new PassThrough(), { isTTY: true });
  for (const [stdout, args] of [[sink(false), ['login']], [sink(true), ['login', '--json']]]) {
    const err = sink(true);
    assert.equal(await main(args, { env, cwd, stdin: keyboard, stdout, stderr: err }), 2, args.join(' '));
    assert.equal(JSON.parse(stdout.text).error.message, 'No token on stdin. Pipe one: `printf %s "$TOKEN" | cloudploy login`. Or set CLOUDPLOY_TOKEN and skip `cloudploy login`.');
    assert.equal(err.text, '');
  }
});

test('CLOUDPLOY_TOKEN alone is enough: no login, no config file, no terminal', async () => {
  const cfg = await mkdtemp(join(tmpdir(), 'cloudploy-cfg-'));
  const r = await run(['whoami'], { cwd: cfg, env: { CLOUDPLOY_API: mock.url, CLOUDPLOY_TOKEN: `${TOKEN}\n`, CLOUDPLOY_CONFIG_DIR: cfg } });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.last.token_source, 'env');
  assert.ok(!r.stdout.includes(TOKEN));
});

test('no colour or cursor codes on a terminal, with or without NO_COLOR', async () => {
  for (const extra of [{}, { NO_COLOR: '1' }]) {
    for (const args of [['--help'], ['apps'], ['status'], ['deployments'], ['domains', 'ls'], ['db', 'ls'], ['env', 'list'], ['logs'], ['logs', '--build'], ['status', '--app', 'nope'], ['nope']]) {
      const out = sink(true);
      const err = sink(true);
      await main(args, { env: { ...env, ...extra }, cwd: dir, stdout: out, stderr: err });
      assert.ok((out.text + err.text).length > 0, args.join(' '));
      assert.doesNotMatch(out.text + err.text, /[\x00-\x08\x0b-\x1f\x7f]/, args.join(' '));
    }
  }
  const text = await readme();
  assert.match(text, /`NO_COLOR`/);
  assert.match(text.split('## Exit codes')[1] ?? '', /\| 0 \|[^]*\| 1 \|[^]*\| 2 \|[^]*\| 130 \|/);
});
