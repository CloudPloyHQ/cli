import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { main } from '../src/cli.js';
import { EXPLAIN } from '../src/errors.js';
import { startMock, TOKEN } from './mock-server.js';
import { run, signIn, sink, tree } from './helpers.js';

const BIN = new URL('../bin/cloudploy.js', import.meta.url).pathname;
const T = (n) => `2026-12-09T13:${String(n).padStart(2, '0')}:00Z`;
const line = (n, text) => `event: line\nid: ${T(n)}\ndata: ${JSON.stringify({ at: T(n), line: text })}\n\n`;
const end = (reason) => `event: end\ndata: {"reason":"${reason}"}\n\n`;

let mock;
let env;
let dir;
let uuid;
before(async () => {
  mock = await startMock();
  env = { CLOUDPLOY_API: mock.url, CLOUDPLOY_TOKEN: TOKEN, CLOUDPLOY_CONFIG_DIR: await mkdtemp(join(tmpdir(), 'cloudploy-cfg-')) };
  dir = await tree({ 'index.html': 'hi' });
  uuid = (await run(['up', '--name', 'talk'], { cwd: dir, env })).last.app.uuid;
});
after(() => mock.close());

function follow(args, until, at = { mock, env, dir }) {
  const { mock, env, dir } = at;
  mock.state.requests.length = 0;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, 'logs', '--follow', ...args], {
      cwd: dir, env: { PATH: process.env.PATH, HOME: process.env.HOME, CLOUDPLOY_POLL_MS: '20', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const r = { stdout: '', stderr: '' };
    const lines = () => r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    child.stdout.on('data', (c) => {
      r.stdout += c;
      if (until(lines().map((l) => l.line))) child.kill('SIGTERM');
    });
    child.stderr.on('data', (c) => { r.stderr += c; });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (signal === 'SIGKILL') reject(new Error(`still following after 15 s: ${r.stdout}${r.stderr}`));
      else resolve({ ...r, code, json: lines(), requests: mock.state.requests.filter((q) => q.path.includes('/runtime-logs')) });
    });
  });
}

const streams = (r) => r.requests.filter((q) => q.path === `/v1/apps/${uuid}/runtime-logs/stream`);
const polls = (r) => r.requests.filter((q) => q.path === `/v1/apps/${uuid}/runtime-logs`);
const has = (text) => (lines) => lines.includes(text);

test('logs --follow: reads the event stream, reconnects with Last-Event-ID, and polls when no stream is left', async () => {
  const first = line(1, 'boot') + ': ping\n\n' + line(2, 'listening');
  mock.state.streams = [
    { chunks: [first.slice(0, 40), first.slice(40) + line(3, 'GET / 200').replaceAll('\n', '\r\n'), end('ended')] },
    { chunks: ['event: gap\ndata: {"lines":500}\n\n' + line(4, 'GET /a 200'), end('max_duration')] },
    { error: [429, 'too_many_streams'] },
  ];
  mock.state.runtime = [{ at: T(3), line: 'GET / 200' }, { at: T(4), line: 'GET /a 200' }, { at: T(5), line: 'from the poll' }];
  const r = await follow([], has('from the poll'));
  assert.deepEqual(r.json, [
    { type: 'log', at: T(1), line: 'boot' },
    { type: 'log', at: T(2), line: 'listening' },
    { type: 'log', at: T(3), line: 'GET / 200' },
    { type: 'log', at: T(4), line: 'GET /a 200' },
    { type: 'log', at: T(5), line: 'from the poll' },
  ]);
  const opened = streams(r);
  assert.equal(opened.length, 3);
  assert.deepEqual(opened.map((q) => q.query), ['?lines=100', '?lines=100', '?lines=100']);
  assert.deepEqual(opened.map((q) => q.headers['last-event-id']), [undefined, T(3), T(4)]);
  assert.ok(opened.every((q) => q.headers.accept === 'text/event-stream' && q.headers.authorization === `Bearer ${TOKEN}`));
  assert.equal(polls(r)[0].query, `?lines=500&since=${encodeURIComponent(T(4))}`);
  assert.match(r.stderr, /^warning: More than 500 lines were printed while the stream was away; the older ones are not shown\. Read them with `cloudploy logs --since` or `--search`\.\n$/);
});

test('logs --follow: when brain has no stream for the app it polls as before', async () => {
  for (const refusal of [null, [409, 'stream_unavailable'], [429, 'too_many_streams']]) {
    mock.state.streams = refusal ? [{ error: refusal }] : [];
    mock.state.runtime = [{ at: T(1), line: 'boot' }, { at: T(2), line: 'listening' }];
    const r = await follow(['-n', '7', '--since', T(0)], has('listening'));
    assert.deepEqual(r.json.map((l) => l.line), ['boot', 'listening'], String(refusal));
    assert.equal(streams(r).length, 1);
    assert.equal(streams(r)[0].query, `?lines=7&since=${encodeURIComponent('2026-12-09T13:00:00.000Z')}`);
    assert.equal(polls(r)[0].query, `?lines=7&since=${encodeURIComponent('2026-12-09T13:00:00.000Z')}`);
    assert.equal(r.stderr, '');
  }
});

test('logs --follow: a stream that breaks or is rate limited is opened again from the last line', async () => {
  mock.state.streams = [
    { chunks: [line(1, 'boot'), 'event: line\nid: x\ndata: {"at"'], drop: true },
    { error: [429, 'rate_limited'] },
    { error: [503, 'logs_unavailable'] },
    { chunks: [line(2, 'back'), end('restarting')] },
    { chunks: [line(3, 'again')], hold: true },
  ];
  const r = await follow([], has('again'));
  assert.deepEqual(r.json.map((l) => l.line), ['boot', 'back', 'again']);
  assert.deepEqual(streams(r).map((q) => q.headers['last-event-id']), [undefined, T(1), T(1), T(1), T(2)]);
  assert.equal(polls(r).length, 0);
});

test('logs --follow: a stream that goes silent is opened again from the last line; pings keep one open', async () => {
  const quiet = { mock, dir, env: { ...env, CLOUDPLOY_QUIET_MS: '600' } };
  mock.state.streams = [
    { chunks: [line(1, 'boot'), 'event: line\nid: x\ndata: {"at"'], hold: true },
    { chunks: [line(2, 'back')], pings: 20, after: line(3, 'still the same stream'), hold: true },
  ];
  let r = await follow([], has('still the same stream'), quiet);
  assert.deepEqual(r.json.map((l) => l.line), ['boot', 'back', 'still the same stream']);
  assert.deepEqual(streams(r).map((q) => q.headers['last-event-id']), [undefined, T(1)]);
  assert.equal(polls(r).length, 0);

  mock.state.streams = [{ chunks: [line(1, 'boot')], hold: true }];
  mock.state.runtime = [{ at: T(1), line: 'boot' }, { at: T(2), line: 'polled' }];
  r = await follow([], has('polled'), quiet);
  assert.deepEqual(r.json.map((l) => l.line), ['boot', 'polled'], 'the stream was switched off meanwhile');
  assert.equal(streams(r).length, 2);
  assert.equal(polls(r)[0].query, `?lines=500&since=${encodeURIComponent(T(1))}`);
});

test('logs --follow: more than five breaks in a row do not end it once lines came', async () => {
  mock.state.streams = [{ chunks: [line(1, 'boot')], drop: true }, ...Array(7).fill({ error: [503, 'logs_unavailable'] }), { chunks: [line(2, 'back')], hold: true }];
  const r = await follow([], has('back'));
  assert.deepEqual(r.json.map((l) => l.line), ['boot', 'back']);
  mock.state.streams = Array(9).fill({ error: [503, 'logs_unavailable'] });
  const never = await run(['logs', '--follow'], { cwd: dir, env });
  assert.equal(never.last.error.code, 'logs_unavailable');
  assert.equal(mock.state.streams.length, 3);
  mock.state.streams = [];
});

test('logs --follow: an app that is not running is polled until it prints again', async () => {
  mock.state.streams = [{ chunks: [end('not_running')] }, { chunks: [line(9, 'never read')] }];
  mock.state.runtime = [{ at: T(6), line: 'up again' }];
  const r = await follow([], has('up again'));
  assert.deepEqual(r.json.map((l) => l.line), ['up again']);
  assert.equal(streams(r).length, 1);
  mock.state.streams = [];
});

test('logs --follow: a refusal that is not about streaming ends the command with brain\'s code', async () => {
  mock.state.streams = [{ error: [403, 'forbidden'] }];
  const r = await run(['logs', '--follow'], { cwd: dir, env });
  assert.equal(r.code, 1);
  assert.deepEqual(r.json, [{ ok: false, error: { code: 'forbidden', message: EXPLAIN.forbidden, status: 403 } }]);
  for (const code of ['stream_unavailable', 'too_many_streams']) assert.match(EXPLAIN[code], /^[A-Z].*\.$/s, code);
});

test('logs --follow with a browser sign-in: the stream renews the token and stays on the server that issued it', async (t) => {
  const own = await startMock();
  const other = await startMock();
  t.after(() => Promise.all([own.close(), other.close()]));
  const cfg = await mkdtemp(join(tmpdir(), 'cloudploy-cfg-'));
  const signed = { CLOUDPLOY_API: own.url, CLOUDPLOY_CONFIG_DIR: cfg };
  const app = (await run(['up', '--name', 'talk', '--detach'], { cwd: await tree({ 'index.html': 'hi' }), env: { ...signed, CLOUDPLOY_TOKEN: TOKEN } })).last.app.uuid;
  await signIn(signed);
  const grant = own.state.oauth.grants[0];
  const first = grant.access;
  const at = { mock: own, env: signed, dir: cfg };
  const path = `/v1/apps/${app}/runtime-logs/stream`;
  const sent = () => own.state.requests.filter((q) => q.path === path || q.path === '/oauth/token').map((q) => [q.path, q.headers.authorization]);

  grant.expired = true;
  own.state.streams = [{ chunks: [line(1, 'refused then renewed')], hold: true }];
  let r = await follow(['--app', app], has('refused then renewed'), at);
  assert.deepEqual(r.json.map((l) => l.line), ['refused then renewed']);
  assert.notEqual(grant.access, first);
  assert.deepEqual(sent(), [[path, `Bearer ${first}`], ['/oauth/token', undefined], [path, `Bearer ${grant.access}`]]);

  const config = JSON.parse(await readFile(join(cfg, 'config.json'), 'utf8'));
  await writeFile(join(cfg, 'config.json'), JSON.stringify({ ...config, oauth: { ...config.oauth, expires_at: Date.now() + 30_000 } }), { mode: 0o600 });
  own.state.streams = [{ chunks: [line(2, 'renewed early')], hold: true }];
  r = await follow(['--app', app], has('renewed early'), at);
  assert.deepEqual(sent(), [['/oauth/token', undefined], [path, `Bearer ${grant.access}`]]);
  assert.notEqual(grant.access, config.token);
  assert.equal(own.state.oauth.tokenBodies.filter((f) => f.grant_type === 'refresh_token').length, 2);

  const wrong = await run(['logs', '--follow', '--app', app, '--api', other.url], { cwd: cfg, env: signed });
  assert.equal(wrong.code, 1);
  assert.deepEqual(wrong.json, [{
    ok: false,
    error: { code: 'wrong_server', message: `This sign-in is for ${own.url}, not ${other.url}. Run \`cloudploy login\` for that server, or leave out --api and CLOUDPLOY_API.` },
  }]);
  assert.equal(other.state.requests.length, 0);
});

test('logs --search <text>: the matching lines, newest page first, and a cursor for older ones', async () => {
  mock.state.runtime = [
    { at: T(1), line: 'GET / 200' }, { at: T(2), line: 'Error: no such user' }, { at: T(3), line: 'GET /a 200' },
    { at: T(4), line: 'error: timeout' }, { at: T(5), line: 'ERROR again' },
  ];
  mock.state.requests.length = 0;
  const r = await run(['logs', '--search', 'error', '-n', '2'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, [
    { type: 'log', at: T(4), line: 'error: timeout' },
    { type: 'log', at: T(5), line: 'ERROR again' },
    { ok: true, app: uuid, running: true, next_cursor: '1', scan_capped: false },
  ]);
  assert.equal(mock.state.requests.at(-1).query, '?lines=2&q=error');
  assert.equal(mock.state.requests.length, 1);

  mock.state.scanCapped = true;
  const older = await run(['logs', '--search', 'error', '-n', '2', '--cursor', '1', '--since', T(0)], { cwd: dir, env });
  assert.deepEqual(older.json, [
    { type: 'log', at: T(2), line: 'Error: no such user' },
    { ok: true, app: uuid, running: true, next_cursor: null, scan_capped: true },
  ]);
  assert.equal(mock.state.requests.at(-1).query, `?lines=2&since=${encodeURIComponent('2026-12-09T13:00:00.000Z')}&q=error&cursor=1`);

  const out = sink(true);
  const err = sink(true);
  assert.equal(await main(['logs', '--search', 'a 200'], { env, cwd: dir, stdout: out, stderr: err }), 0);
  assert.equal(out.text, 'GET /a 200\n');
  assert.equal(err.text, 'warning: The search stopped at its cap (the newest 20,000 lines or 4 MB of each copy), so older lines were not searched.\n');
  mock.state.scanCapped = false;

  const page = sink(true);
  const note = sink(true);
  assert.equal(await main(['logs', '--search', 'ERROR', '-n', '1'], { env, cwd: dir, stdout: page, stderr: note }), 0);
  assert.equal(page.text, 'ERROR again\n');
  assert.equal(note.text, 'Older matches: run it again with --cursor 2.\n');
  const none = sink(true);
  const said = sink(true);
  assert.equal(await main(['logs', '--search', 'nothing like it'], { env, cwd: dir, stdout: none, stderr: said }), 0);
  assert.equal(none.text, '');
  assert.equal(said.text, 'No line contains "nothing like it".\n');
});

test('logs --search: usage errors send nothing; help and README', async () => {
  const sent = mock.state.requests.length;
  for (const args of [
    ['--search', ''], ['--search', 'x'.repeat(201)], ['--search', 'a', '--follow'], ['--search', 'a', '--build'],
    ['--search', 'a', '--deployment', 'x'], ['--cursor', '1'], ['--cursor', '1', '--follow'],
  ]) {
    const bad = await run(['logs', ...args], { cwd: dir, env });
    assert.equal(bad.code, 2, args.join(' '));
    assert.equal(bad.last.error.code, 'usage');
  }
  assert.equal(mock.state.requests.length, sent);
  assert.equal((await run(['logs', '--search', 'é'.repeat(200)], { cwd: dir, env })).code, 0);
  const help = sink(true);
  await main(['--help'], { env: {}, stdout: help, stderr: sink(true) });
  assert.match(help.text, /\n +--search <text> +Only the runtime lines that contain this text/);
  assert.match(help.text, /\n +--cursor <cursor> +/);
  assert.match(help.text, /-f, --follow +Keep printing new lines: a live stream/);
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  assert.ok(readme.includes('[--search <text> [--cursor <cursor>]]'));
  assert.ok(readme.includes('`next_cursor`'));
});
