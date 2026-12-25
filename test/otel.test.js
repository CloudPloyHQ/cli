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
  uuid = (await run(['up', '--name', 'shop', '--detach'], { cwd: dir, env })).last.app.uuid;
});
after(() => mock.close());

const last = () => mock.state.requests.at(-1);
const sent = () => mock.state.otel.bodies.at(-1);
const ENDPOINT = 'https://otlp.example.com:4318';
const KEY = 'Bearer s3cr3t-otel-key';
const NONE = { source: 'none', enabled: false, endpoint: null, protocol: null, header_names: [], resource_attributes: {} };
const APP_NEXT = 'Run `cloudploy redeploy` to apply.';
const TEAM_NEXT = 'Redeploy the team\'s apps to apply: `cloudploy redeploy` in each app\'s folder.';

const say = async (...args) => {
  const out = sink(true);
  const err = sink(true);
  const code = await main(['otel', ...args], { env, cwd: dir, stdout: out, stderr: err });
  return code === 0 ? out.text : err.text;
};

test('otel: show, set, keep or drop the headers, turn off and remove an app\'s export', async () => {
  for (const args of [['otel'], ['otel', 'show']]) {
    const none = await run(args, { cwd: dir, env });
    assert.equal(none.code, 0, none.stdout + none.stderr);
    assert.deepEqual(none.json, [{ ok: true, app: uuid, ...NONE }]);
    assert.equal(`${last().method} ${last().path}`, `GET /v1/apps/${uuid}/otel-export`);
  }

  let r = await run(['otel', 'set', ENDPOINT, '--protocol', 'grpc', '--header', `Authorization=${KEY}`, '--header', 'x-team=a=b', '--attribute', 'team=shop', '--attribute', 'tier=web'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(`${last().method} ${last().path}`, `PUT /v1/apps/${uuid}/otel-export`);
  assert.deepEqual(sent(), { endpoint: ENDPOINT, protocol: 'grpc', headers: { Authorization: KEY, 'x-team': 'a=b' }, resource_attributes: { team: 'shop', tier: 'web' } });
  const on = { source: 'app', enabled: true, endpoint: ENDPOINT, protocol: 'grpc', header_names: ['Authorization', 'x-team'], resource_attributes: { team: 'shop', tier: 'web' } };
  assert.deepEqual(r.json, [{ ok: true, app: uuid, ...on, next: APP_NEXT }]);
  assert.ok(!(r.stdout + r.stderr).includes('s3cr3t'), 'a header value is never printed');

  r = await run(['otel'], { cwd: dir, env });
  assert.deepEqual(r.json, [{ ok: true, app: uuid, ...on }]);
  assert.ok(!r.stdout.includes('s3cr3t'));

  r = await run(['otel', 'set', ENDPOINT], { cwd: dir, env });
  assert.deepEqual(sent(), { endpoint: ENDPOINT }, 'no headers key: brain keeps the stored ones');
  assert.deepEqual(r.last.header_names, ['Authorization', 'x-team']);
  assert.equal(r.last.protocol, 'http/protobuf');
  assert.deepEqual(r.last.resource_attributes, {});

  r = await run(['otel', 'set', ENDPOINT, '--no-headers'], { cwd: dir, env });
  assert.deepEqual(sent(), { endpoint: ENDPOINT, headers: {} });
  assert.deepEqual(r.last.header_names, []);

  r = await run(['otel', 'off'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(sent(), { enabled: false });
  assert.deepEqual(r.json, [{ ok: true, app: uuid, ...NONE, source: 'app', next: APP_NEXT }]);

  for (const word of ['remove', 'rm']) {
    r = await run(['otel', word, '--app', uuid], { cwd: await tree({ 'a.txt': 'a' }), env });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(sent(), {});
    assert.equal(`${last().method} ${last().path}`, `PUT /v1/apps/${uuid}/otel-export`);
    assert.deepEqual(r.json, [{ ok: true, app: uuid, ...NONE, next: APP_NEXT }]);
  }
});

test('otel --team: the team\'s default needs no linked folder, and an app without its own setting follows it', async () => {
  const cwd = await tree({ 'a.txt': 'a' });
  let r = await run(['otel', '--team'], { cwd, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, [{ ok: true, app: null, ...NONE }]);
  assert.equal(`${last().method} ${last().path}`, 'GET /v1/otel-export');

  r = await run(['otel', 'set', `${ENDPOINT}/`, '--team', '--header', `Authorization=${KEY}`], { cwd, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(`${last().method} ${last().path}`, 'PUT /v1/otel-export');
  assert.deepEqual(sent(), { endpoint: `${ENDPOINT}/`, headers: { Authorization: KEY } });
  const team = { source: 'team', enabled: true, endpoint: ENDPOINT, protocol: 'http/protobuf', header_names: ['Authorization'], resource_attributes: {} };
  assert.deepEqual(r.json, [{ ok: true, app: null, ...team, next: TEAM_NEXT }]);
  assert.ok(!r.stdout.includes('s3cr3t'));

  assert.deepEqual((await run(['otel'], { cwd: dir, env })).json, [{ ok: true, app: uuid, ...team }]);
  r = await run(['otel', 'off'], { cwd: dir, env });
  assert.deepEqual(r.json, [{ ok: true, app: uuid, ...NONE, source: 'app', next: APP_NEXT }]);
  r = await run(['otel', 'remove'], { cwd: dir, env });
  assert.deepEqual(r.json, [{ ok: true, app: uuid, ...team, next: APP_NEXT }]);

  r = await run(['otel', 'remove', '--team'], { cwd, env });
  assert.deepEqual(sent(), {});
  assert.deepEqual(r.json, [{ ok: true, app: null, ...NONE, next: TEAM_NEXT }]);
});

test('otel: what a person reads', async () => {
  assert.equal(await say(), 'No OpenTelemetry export is set. Set one with `cloudploy otel set <endpoint>`.\n');
  assert.equal(await say('--team'), 'No OpenTelemetry export is set for the team. Set one with `cloudploy otel set <endpoint> --team`.\n');
  assert.equal(
    await say('set', ENDPOINT, '--header', `Authorization=${KEY}`, '--header', 'X-Scope=1', '--attribute', 'team=shop'),
    [
      'OpenTelemetry export is on (the app\'s own setting).',
      `  endpoint:    ${ENDPOINT}`,
      '  protocol:    http/protobuf',
      '  headers:     Authorization, X-Scope (values are never shown)',
      '  attributes:  team=shop',
      APP_NEXT,
      '',
    ].join('\n'),
  );
  assert.equal(await say('off'), `OpenTelemetry export is off for this app, whatever the team's default.\n${APP_NEXT}\n`);
  assert.equal(
    await say('set', ENDPOINT, '--team', '--protocol', 'grpc'),
    [
      'OpenTelemetry export is on (the team\'s default, for apps without their own setting).',
      `  endpoint:    ${ENDPOINT}`,
      '  protocol:    grpc',
      '  headers:     none',
      '  attributes:  none',
      TEAM_NEXT,
      '',
    ].join('\n'),
  );
  assert.equal(
    await say('remove'),
    ['OpenTelemetry export is on (the team\'s default).', `  endpoint:    ${ENDPOINT}`, '  protocol:    grpc', '  headers:     none', '  attributes:  none', APP_NEXT, ''].join('\n'),
  );
  assert.equal(await say('remove', '--team'), `No OpenTelemetry export is set for the team. Set one with \`cloudploy otel set <endpoint> --team\`.\n${TEAM_NEXT}\n`);
});

test('otel: brain\'s refusals come with a sentence, and a refused set changes nothing', async () => {
  await run(['otel', 'set', 'https://otlp.example.com/v1/0123456789abcdef0123456789abcdef'], { cwd: dir, env });
  const shown = (await run(['otel'], { cwd: dir, env })).last.endpoint;
  assert.equal(shown, 'https://otlp.example.com/v1/***');
  for (const [args, code, message] of [
    [['set', shown], 'invalid_input', 'The endpoint holds ***, a masked secret as `cloudploy otel` shows it. Give the full endpoint; the stored one is kept.'],
    [['set', 'https://10.0.0.7:4318'], 'invalid_otel_endpoint', /^The endpoint is not accepted\. .*host name.*https:\/\/otlp\.example\.com:4318\.$/],
    [['set', 'https://otlp.example.com/a?b=1&c=2'], 'invalid_otel_endpoint', /&/],
    [['set', ENDPOINT, '--header', 'bad name=x'], 'invalid_otel_headers', /^The headers are not accepted\. .*at most 10/],
    [['set', ENDPOINT, '--header', 'Authorization='], 'invalid_otel_headers', /2000/],
    [['set', ENDPOINT, '--attribute', 'bad name=x'], 'invalid_otel_resource_attributes', /^The resource attributes are not accepted\. .*at most 20/],
  ]) {
    const r = await run(['otel', ...args], { cwd: dir, env });
    assert.equal(r.code, 1, args.join(' '));
    assert.equal(r.last.error.code, code, args.join(' '));
    assert.equal(r.last.error.status, 422);
    if (typeof message === 'string') assert.equal(r.last.error.message, message);
    else assert.match(r.last.error.message, message);
    assert.equal((await run(['otel'], { cwd: dir, env })).last.endpoint, shown, args.join(' '));
  }
  assert.equal(await say('set', 'https://10.0.0.7'), `error [invalid_otel_endpoint]: ${(await run(['otel', 'set', 'https://10.0.0.7'], { cwd: dir, env })).last.error.message}\n`);

  mock.state.otelOff = true;
  for (const args of [[], ['--team'], ['set', ENDPOINT], ['remove', '--team']]) {
    const r = await run(['otel', ...args], { cwd: dir, env });
    assert.equal(r.code, 1, args.join(' '));
    assert.equal(r.last.error.code, 'otel_export_not_enabled');
    assert.equal(r.last.error.status, 409);
    assert.equal(r.last.error.message, 'OpenTelemetry export is not available for this team yet. The console says more.');
  }
  mock.state.otelOff = false;

  const cwd = await tree({ 'a.txt': 'a' });
  assert.equal((await run(['otel'], { cwd, env })).last.error.code, 'not_linked');
  assert.equal((await run(['otel', 'set', ENDPOINT], { cwd, env })).last.error.code, 'not_linked');
  const gone = await run(['otel', '--app', '00000000-0000-4000-8000-000000000000'], { cwd, env });
  assert.equal(gone.last.error.code, 'not_found');
  assert.equal(gone.last.error.status, 404);
});

test('otel: usage errors send nothing; help and README', async () => {
  const before = mock.state.requests.length;
  for (const args of [
    ['status'], ['show', 'x'], ['set'], ['set', ENDPOINT, 'more'], ['set', 'http://otlp.example.com'], ['set', 'otlp.example.com:4318'], ['set', 'https://'],
    ['set', ENDPOINT, '--protocol', 'http'], ['set', ENDPOINT, '--protocol', ''], ['set', ENDPOINT, '--header', 'Authorization'], ['set', ENDPOINT, '--header', '=x'],
    ['set', ENDPOINT, '--attribute', 'team'], ['set', ENDPOINT, '--header', 'A=b', '--no-headers'], ['off', 'x'], ['off', '--team'], ['remove', 'x'],
    ['--protocol', 'grpc'], ['--header', 'A=b'], ['remove', '--no-headers'], ['off', '--attribute', 'a=b'], ['show', '--protocol', 'grpc'],
  ]) {
    const bad = await run(['otel', ...args], { cwd: dir, env });
    assert.equal(bad.code, 2, args.join(' '));
    assert.equal(bad.last.error.code, 'usage', args.join(' '));
  }
  assert.equal(mock.state.requests.length, before);
  assert.equal((await run(['otel', 'off', '--team'], { cwd: dir, env })).last.error.message, '--team does not apply to `cloudploy otel off`. To remove the team\'s default, run `cloudploy otel remove --team`.');
  const unnamed = await run(['otel', 'set', ENDPOINT, '--header', KEY], { cwd: dir, env });
  assert.equal(unnamed.last.error.message, '--header and --attribute take NAME=VALUE.');
  assert.ok(!unnamed.stdout.includes('s3cr3t'), 'a value given without a name is not printed back');
  assert.equal((await run(['env', 'set', 'A'], { cwd: dir, env })).last.error.message, '"A" is not KEY=VALUE.');

  const out = sink(true);
  await main(['--help'], { env: {}, stdout: out, stderr: sink(true) });
  const help = out.text;
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(help, /\n  otel +The app's OpenTelemetry export/);
  assert.match(help, /\n  otel set <endpoint> +/);
  assert.match(help, /\n  otel off +/);
  assert.match(help, /\n  otel remove +/);
  for (const flag of ['--protocol <p>', '--header <NAME=VALUE>', '--no-headers', '--attribute <NAME=VALUE>', '--team']) assert.ok(help.includes(flag), flag);
  for (const row of [
    '| `cloudploy otel [--team]` |',
    '| `cloudploy otel set <endpoint> [--protocol p] [--header NAME=VALUE]... [--no-headers] [--attribute NAME=VALUE]... [--team]` |',
    '| `cloudploy otel off` |',
    '| `cloudploy otel remove [--team]` |',
    '| `cloudploy otel` | `app`, `source`, `enabled`, `endpoint`, `protocol`, `header_names`, `resource_attributes` |',
  ]) assert.ok(readme.includes(row), row);
});
