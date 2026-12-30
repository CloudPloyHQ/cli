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
before(async () => {
  mock = await startMock();
  env = { CLOUDPLOY_API: mock.url, CLOUDPLOY_TOKEN: TOKEN, CLOUDPLOY_CONFIG_DIR: await mkdtemp(join(tmpdir(), 'cloudploy-cfg-')) };
  dir = await tree({ 'index.html': 'hi' });
  await run(['up', '--name', 'talk'], { cwd: dir, env });
  mock.state.runtime = [
    { at: '2026-12-09T13:00:00Z', line: 'boot' },
    { at: '2026-12-09T13:05:00Z', line: 'listening on :8080' },
    { at: '2026-12-09T13:10:00Z', line: 'GET / 200' },
  ];
});
after(() => mock.close());

const query = () => new URLSearchParams(mock.state.requests.at(-1).query);

test('logs --since <time>: only lines after that time', async () => {
  const r = await run(['logs', '--since', '2026-12-09T13:05:00Z'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json.filter((o) => o.type === 'log').map((l) => l.line), ['GET / 200']);
  assert.deepEqual(Object.keys(r.last), ['ok', 'app', 'running']);
  assert.equal(query().get('since'), '2026-12-09T13:05:00.000Z');
  assert.equal(query().get('lines'), '100');

  const zone = await run(['logs', '--since', '2026-12-09T14:00:00+01:00', '-n', '5'], { cwd: dir, env });
  assert.deepEqual(zone.json.filter((o) => o.type === 'log').map((l) => l.line), ['listening on :8080', 'GET / 200']);
  assert.equal(query().get('since'), '2026-12-09T13:00:00.000Z');
  assert.equal(query().get('lines'), '5');

  const all = await run(['logs'], { cwd: dir, env });
  assert.equal(all.json.filter((o) => o.type === 'log').length, 3);
  assert.equal(query().get('since'), null);
});

test('logs --since <duration>: 30s, 10m, 2h or 1d back from now', async () => {
  for (const [given, ms] of [['30s', 30_000], ['10m', 600_000], ['2h', 7_200_000], ['1d', 86_400_000]]) {
    const from = Date.now();
    const out = sink(true);
    assert.equal(await main(['logs', '--since', given], { env, cwd: dir, stdout: out, stderr: sink(true) }), 0, given);
    const sent = Date.parse(query().get('since'));
    assert.ok(sent >= from - ms && sent <= Date.now() - ms, given);
    assert.equal(out.text, '');
  }
});

test('logs --since: bad values and --build are usage errors that send nothing; help and README', async () => {
  const sent = mock.state.requests.length;
  for (const args of [['--since', 'yesterday'], ['--since', '10'], ['--since', '0m'], ['--since', ''], ['--since', '10m', '--build'], ['--since', '10m', '--deployment', 'x']]) {
    const bad = await run(['logs', ...args], { cwd: dir, env });
    assert.equal(bad.code, 2, args.join(' '));
    assert.equal(bad.last.error.code, 'usage');
  }
  assert.equal(mock.state.requests.length, sent);
  const out = sink(true);
  await main(['--help'], { env: {}, stdout: out, stderr: sink(true) });
  assert.match(out.text, /\n +--since <time> +Runtime lines after this time only/);
  assert.ok((await readFile(new URL('../README.md', import.meta.url), 'utf8')).includes('[--since <time>]'));
});

test('logs --deployment: a log no longer stored is said in one line, and as log_removed in JSON', async () => {
  const old = [...mock.state.deployments.values()].at(-1);
  const read = async (tty) => {
    const out = sink(tty);
    const err = sink(tty);
    assert.equal(await main(['logs', '--deployment', old.uuid], { env, cwd: dir, stdout: out, stderr: err }), 0);
    return { out: out.text, err: err.text };
  };
  const ended = `Deployment ${old.uuid}: success.\n`;
  const deployment = { uuid: old.uuid, status: 'success' };

  const kept = await read(true);
  assert.ok(kept.out.includes('Building image') && kept.out.endsWith(ended));
  assert.equal(kept.err, '');
  assert.deepEqual(JSON.parse((await read(false)).out.trimEnd().split('\n').at(-1)), { ok: true, deployment });

  old.logRemoved = true;
  assert.deepEqual(await read(true), { out: ended, err: 'This log is no longer stored. Logs are kept for at most 90 days.\n' });
  const json = await read(false);
  assert.deepEqual(json.out.trimEnd().split('\n').map((l) => JSON.parse(l)), [{ ok: true, deployment, log_removed: true }]);
  assert.equal(json.err, '');
  assert.match(await readFile(new URL('../README.md', import.meta.url), 'utf8'), /`log_removed: true`/);
});
