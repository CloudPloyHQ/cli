import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { main } from '../src/cli.js';
import { EXPLAIN } from '../src/errors.js';
import { startMock, TOKEN } from './mock-server.js';
import { run, sink } from './helpers.js';

let mock;
let env;
let cwd;
before(async () => {
  mock = await startMock();
  cwd = await mkdtemp(join(tmpdir(), 'cloudploy-cfg-'));
  env = { CLOUDPLOY_API: mock.url, CLOUDPLOY_TOKEN: TOKEN, CLOUDPLOY_CONFIG_DIR: cwd };
});
after(() => mock.close());

const last = () => mock.state.requests.at(-1);
const SLACK = 'https://hooks.slack.com/services/T0/B0/s3cr3tpath';
const channel = (id, kind, name, url, kinds = []) => ({
  id, kind, name, url, kinds, enabled: true, consecutive_failures: 0, created_at: '2026-12-24T10:00:00Z',
  last_delivered_at: null, last_failed_at: null, last_error: null,
});

test('alerts channels: none, then add a Slack channel and a signed webhook', async () => {
  const none = await run(['alerts', 'channels'], { cwd, env });
  assert.equal(none.code, 0, none.stdout + none.stderr);
  assert.deepEqual(none.json, [{ ok: true, channels: [] }]);

  const slack = await run(['alerts', 'channels', 'add', 'slack', SLACK], { cwd, env });
  assert.equal(slack.code, 0, slack.stdout + slack.stderr);
  assert.deepEqual(mock.state.channelBodies, [{ kind: 'slack', url: SLACK }]);
  assert.equal(`${last().method} ${last().path}`, 'POST /v1/alert-channels');
  assert.deepEqual(slack.json, [{
    ok: true,
    channel: channel('ch_000000000001', 'slack', 'Slack', 'https://hooks.slack.com/***'),
    secret: null,
    next: 'Send a test message with `cloudploy alerts channels test ch_000000000001`.',
  }]);
  assert.ok(!slack.stdout.includes('s3cr3tpath'));

  const hook = await run(['alerts', 'channels', 'add', 'webhook', 'https://ops.example.com/hooks/cloudploy', '--name', 'Ops pager', '--types', 'deploy_failed, app_down'], { cwd, env });
  assert.deepEqual(mock.state.channelBodies.at(-1), { kind: 'webhook', url: 'https://ops.example.com/hooks/cloudploy', name: 'Ops pager', kinds: ['deploy_failed', 'app_down'] });
  assert.deepEqual(hook.last.channel, channel('ch_000000000002', 'webhook', 'Ops pager', 'https://ops.example.com/***', ['deploy_failed', 'app_down']));
  assert.match(hook.last.secret, /^whsec_[0-9a-f]{64}$/);

  for (const args of [['alerts', 'channels'], ['alerts', 'channels', 'ls'], ['alerts', 'channels', 'list']]) {
    const listed = await run(args, { cwd, env });
    assert.deepEqual(Object.keys(listed.last), ['ok', 'channels']);
    assert.deepEqual(listed.last.channels.map((c) => c.id), ['ch_000000000001', 'ch_000000000002']);
    assert.ok(!listed.stdout.includes('whsec_'));
    assert.equal(`${last().method} ${last().path}`, 'GET /v1/alert-channels');
  }
});

test('alerts channels on a terminal: a table, and a webhook\'s secret once', async () => {
  let out = sink(true);
  assert.equal(await main(['alerts', 'channels'], { env, cwd, stdout: out, stderr: sink(true) }), 0);
  assert.deepEqual(out.text.trimEnd().split('\n').map((l) => l.split(/ {2,}/)), [
    ['ch_000000000001', 'slack', 'Slack', 'https://hooks.slack.com/***', 'on', 'every type'],
    ['ch_000000000002', 'webhook', 'Ops pager', 'https://ops.example.com/***', 'on', 'deploy_failed,app_down'],
  ]);
  out = sink(true);
  assert.equal(await main(['alerts', 'channels', 'add', 'webhook', 'https://b.example.com/h'], { env, cwd, stdout: out, stderr: sink(true) }), 0);
  assert.match(out.text, /^Added Webhook \(ch_000000000003\)\.\nSigning secret, shown this once: whsec_[0-9a-f]{64}\nSend a test message with `cloudploy alerts channels test ch_000000000003`\.\n$/);
  out = sink(true);
  assert.equal(await main(['alerts', 'channels', 'add', 'discord', 'https://discord.com/api/webhooks/1/abc'], { env, cwd, stdout: out, stderr: sink(true) }), 0);
  assert.equal(out.text, 'Added Discord (ch_000000000004).\nSend a test message with `cloudploy alerts channels test ch_000000000004`.\n');
});

test('alerts channels test: says whether the message arrived; exit 1 when it did not', async () => {
  const ok = await run(['alerts', 'channels', 'test', 'ch_000000000001'], { cwd, env });
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  assert.equal(`${last().method} ${last().path}`, 'POST /v1/alert-channels/ch_000000000001/test');
  assert.deepEqual(ok.json, [{ ok: true, channel: 'ch_000000000001', delivered: true, error: null }]);

  mock.state.channelFails = 'The endpoint answered 500.';
  const bad = await run(['alerts', 'channels', 'test', 'ch_000000000002'], { cwd, env });
  assert.equal(bad.code, 1);
  assert.deepEqual(bad.json, [{
    ok: false,
    error: {
      code: 'alert_not_delivered',
      message: 'The test message did not arrive: The endpoint answered 500.',
      details: { channel: 'ch_000000000002', delivered: false, error: 'The endpoint answered 500.' },
    },
  }]);
  const soon = await run(['alerts', 'channels', 'test', 'ch_000000000002'], { cwd, env });
  assert.deepEqual(soon.json, [{ ok: false, error: { code: 'recently_checked', message: EXPLAIN.recently_checked, status: 429 } }]);
  mock.state.channelFails = null;

  const out = sink(true);
  assert.equal(await main(['alerts', 'channels', 'test', 'ch_000000000003'], { env, cwd, stdout: out, stderr: sink(true) }), 0);
  assert.equal(out.text, 'The test message arrived.\n');
});

test('alerts channels remove: by id; an unknown id says so', async () => {
  const r = await run(['alerts', 'channels', 'remove', 'ch_000000000003'], { cwd, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(`${last().method} ${last().path}`, 'DELETE /v1/alert-channels/ch_000000000003');
  assert.deepEqual(r.json, [{ ok: true, channel: 'ch_000000000003', removed: true }]);
  const out = sink(true);
  assert.equal(await main(['alerts', 'channels', 'rm', 'ch_000000000004'], { env, cwd, stdout: out, stderr: sink(true) }), 0);
  assert.equal(out.text, 'Removed ch_000000000004. Email alerts are not affected.\n');
  assert.deepEqual(mock.state.channels.map((c) => c.id), ['ch_000000000001', 'ch_000000000002']);

  for (const sub of ['remove', 'test']) {
    const gone = await run(['alerts', 'channels', sub, 'ch_nope'], { cwd, env });
    assert.equal(gone.code, 1);
    assert.deepEqual(gone.json, [{
      ok: false,
      error: { code: 'not_found', message: 'No alert channel "ch_nope" on this team. `cloudploy alerts channels` lists them.', status: 404 },
    }]);
  }
});

test('alerts channels: brain\'s refusals come through; with the flag off it says so', async () => {
  for (const [args, status, code] of [
    [['add', 'email', 'https://a.example.com/h'], 422, 'invalid_alert_channel_kind'],
    [['add', 'slack', 'https://a.example.com/h'], 422, 'invalid_alert_channel_url'],
    [['add', 'webhook', 'http://a.example.com/h'], 422, 'invalid_alert_channel_url'],
    [['add', 'webhook', 'https://a.example.com/h', '--name', 'x'.repeat(61)], 422, 'invalid_alert_channel_name'],
    [['add', 'webhook', 'https://a.example.com/h', '--types', 'deploy_failed,nope'], 422, 'unknown_type'],
  ]) {
    const r = await run(['alerts', 'channels', ...args], { cwd, env });
    assert.equal(r.code, 1, code);
    assert.deepEqual(r.json, [{ ok: false, error: { code, message: EXPLAIN[code], status } }]);
  }
  assert.equal(mock.state.channels.length, 2);
  for (let i = 3; i <= 10; i += 1) await run(['alerts', 'channels', 'add', 'webhook', `https://h${i}.example.com/h`], { cwd, env });
  const full = await run(['alerts', 'channels', 'add', 'webhook', 'https://h11.example.com/h'], { cwd, env });
  assert.deepEqual(full.json, [{ ok: false, error: { code: 'alert_channel_limit', message: EXPLAIN.alert_channel_limit, status: 409 } }]);

  mock.state.channelsOff = true;
  for (const args of [['channels'], ['channels', 'add', 'slack', SLACK], ['channels', 'test', 'ch_000000000001'], ['channels', 'remove', 'ch_000000000001']]) {
    const off = await run(['alerts', ...args], { cwd, env });
    assert.equal(off.code, 1, args.join(' '));
    assert.deepEqual(off.json, [{ ok: false, error: { code: 'alert_channels_not_enabled', message: EXPLAIN.alert_channels_not_enabled, status: 409 } }]);
  }
  mock.state.channelsOff = false;
});

test('alerts channels: usage errors send nothing; help and README', async () => {
  const before = mock.state.requests.length;
  for (const args of [
    [], ['nope'], ['channels', 'nope'], ['channels', 'ls', 'x'], ['channels', 'add'], ['channels', 'add', 'slack'], ['channels', 'add', 'slack', SLACK, 'more'],
    ['channels', 'test'], ['channels', 'remove'], ['channels', 'remove', 'a', 'b'], ['channels', 'ls', '--name', 'x'], ['channels', 'test', 'ch_1', '--types', 'app_down'],
    ['channels', 'add', 'slack', SLACK, '--secret', 'x'],
  ]) {
    const bad = await run(['alerts', ...args], { cwd, env });
    assert.equal(bad.code, 2, args.join(' '));
    assert.equal(bad.last.error.code, 'usage');
  }
  assert.equal(mock.state.requests.length, before);
  const help = sink(true);
  await main(['--help'], { env: {}, stdout: help, stderr: sink(true) });
  assert.match(help.text, /\n  alerts channels +The team's alert channels/);
  assert.match(help.text, /\n  alerts channels add <kind> <url>\n/);
  assert.match(help.text, /\n  alerts channels test <id> +/);
  assert.match(help.text, /\n  alerts channels remove <id> +/);
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  for (const row of ['| `cloudploy alerts channels` |', '| `cloudploy alerts channels add <kind> <url> [--name n] [--types a,b]` |', '| `cloudploy alerts channels test <id>` |', '| `cloudploy alerts channels remove <id>` |']) {
    assert.ok(readme.includes(row), row);
  }
  assert.ok(readme.includes('`alert_not_delivered`'));
});
