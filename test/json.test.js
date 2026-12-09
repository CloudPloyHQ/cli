import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, stat, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { main } from '../src/cli.js';
import { startMock, TOKEN } from './mock-server.js';
import { run, sink } from './helpers.js';

const cfg = () => mkdtemp(join(tmpdir(), 'cloudploy-cfg-'));

test('stdout not a terminal: one JSON object per result', async () => {
  const r = await run(['--version']);
  assert.equal(r.code, 0);
  assert.equal(r.json.length, 1);
  assert.equal(r.last.ok, true);
  assert.match(r.last.version, /^\d+\.\d+\.\d+/);
});

test('errors are JSON with the code, and a non-zero exit', async () => {
  const dir = await cfg();
  const r = await run(['status'], { cwd: dir, env: { CLOUDPLOY_CONFIG_DIR: dir } });
  assert.equal(r.code, 1);
  assert.deepEqual(Object.keys(r.last), ['ok', 'error']);
  assert.equal(r.last.ok, false);
  assert.equal(r.last.error.code, 'not_linked');
  const u = await run(['up', '--nope'], { cwd: dir, env: { CLOUDPLOY_CONFIG_DIR: dir } });
  assert.equal(u.code, 2);
  assert.equal(u.last.error.code, 'usage');
});

test('a terminal gets text; --json forces JSON on a terminal', async () => {
  const dir = await cfg();
  const env = { CLOUDPLOY_CONFIG_DIR: dir };
  let out = sink(true);
  let err = sink(true);
  assert.equal(await main(['--version'], { env, stdout: out, stderr: err }), 0);
  assert.match(out.text, /^\d+\.\d+\.\d+\n$/);
  out = sink(true);
  assert.equal(await main(['--version', '--json'], { env, stdout: out, stderr: err }), 0);
  assert.equal(JSON.parse(out.text).ok, true);
  out = sink(true);
  err = sink(true);
  assert.equal(await main(['env', 'list'], { env, cwd: dir, stdout: out, stderr: err }), 1);
  assert.equal(out.text, '');
  assert.match(err.text, /^error \[not_linked\]: /);
});

test('brain error codes pass through with their sentence', async () => {
  const mock = await startMock();
  try {
    const dir = await cfg();
    const r = await run(['whoami', '--api', mock.url], { cwd: dir, env: { CLOUDPLOY_CONFIG_DIR: dir, CLOUDPLOY_TOKEN: 'cp_wrong' } });
    assert.equal(r.code, 1);
    assert.equal(r.last.error.code, 'invalid_token');
    assert.equal(r.last.error.status, 401);
    assert.match(r.last.error.message, /API tokens/);
  } finally {
    await mock.close();
  }
});

test('login: validates, stores the token 0600, never prints it', async () => {
  const mock = await startMock();
  try {
    const dir = await cfg();
    const env = { CLOUDPLOY_CONFIG_DIR: dir, CLOUDPLOY_API: mock.url };
    const r = await run(['login'], { cwd: dir, env, input: `${TOKEN}\n` });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.last.team.slug, 'test-team');
    assert.ok(!r.stdout.includes(TOKEN) && !r.stderr.includes(TOKEN));
    const file = join(dir, 'config.json');
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).token, TOKEN);
    const w = await run(['whoami'], { cwd: dir, env });
    assert.equal(w.last.user.email, 'test@example.com');
    assert.equal(w.last.token_source, 'config');
    assert.ok(!w.stdout.includes(TOKEN));
    const bad = await run(['login'], { cwd: dir, env, input: 'cp_nope\n' });
    assert.equal(bad.last.error.code, 'invalid_token');
    const o = await run(['logout'], { cwd: dir, env });
    assert.equal(o.last.logged_out, true);
    assert.equal((await run(['whoami'], { cwd: dir, env })).last.error.code, 'not_logged_in');
  } finally {
    await mock.close();
  }
});

test('login reads a piped token through main() too', async () => {
  const mock = await startMock();
  try {
    const dir = await cfg();
    const out = sink(false);
    const code = await main(['login'], {
      env: { CLOUDPLOY_CONFIG_DIR: dir, CLOUDPLOY_API: mock.url },
      stdin: Readable.from([Buffer.from(TOKEN)]),
      stdout: out,
      stderr: sink(),
    });
    assert.equal(code, 0);
    assert.ok(!out.text.includes(TOKEN));
  } finally {
    await mock.close();
  }
});
