import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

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

const typing = (text) => {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.end(text);
  return stdin;
};
const screen = (to) => Object.assign(new PassThrough(), { isTTY: true, write: to.write });
const last = () => mock.state.requests.at(-1);
const PASSWORD = 'ghp_s3cr3t-pass';

test('registries: an empty team, then add reads the password from stdin and never prints it', async () => {
  const none = await run(['registries'], { cwd, env });
  assert.equal(none.code, 0, none.stdout + none.stderr);
  assert.deepEqual(none.json, [{ ok: true, registries: [], can_manage: true }]);

  const r = await run(['registries', 'add', 'GHCR.io', '--username', 'octo'], { cwd, env, input: `${PASSWORD}\n` });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(mock.state.registryBodies, [{ host: 'GHCR.io', username: 'octo', password: PASSWORD }]);
  assert.equal(`${last().method} ${last().path}${last().query}`, 'POST /v1/registries');
  assert.deepEqual(r.json, [{
    ok: true,
    registries: [{ id: 1, host: 'ghcr.io', username: 'octo', verified: true, created_at: '2026-12-24T10:00:00Z' }],
    can_manage: true,
  }]);
  assert.ok(!(r.stdout + r.stderr).includes(PASSWORD));

  const again = await run(['registries', 'add', 'registry.example.com', '-u', 'me'], { cwd, env, input: 'open-registry-pass' });
  assert.equal(again.last.registries.length, 2);
  assert.equal(again.last.registries[1].verified, false);
  for (const args of [['registries'], ['registries', 'ls'], ['registries', 'list']]) {
    const listed = await run(args, { cwd, env });
    assert.deepEqual(listed.last.registries.map((x) => [x.id, x.host, x.username, x.verified]), [[1, 'ghcr.io', 'octo', true], [2, 'registry.example.com', 'me', false]]);
    assert.equal(`${last().method} ${last().path}`, 'GET /v1/registries');
  }
});

test('registries on a terminal: a table, and add asks for the password without showing it', async () => {
  let out = sink(true);
  assert.equal(await main(['registries'], { env, cwd, stdout: out, stderr: sink(true) }), 0);
  assert.deepEqual(out.text.trimEnd().split('\n').map((l) => l.split(/ {2,}/)), [
    ['1', 'ghcr.io', 'octo', 'verified', '2026-12-24T10:00:00Z'],
    ['2', 'registry.example.com', 'me', 'not verified', '2026-12-24T10:00:00Z'],
  ]);

  out = sink(true);
  const err = sink(true);
  assert.equal(await main(['registries', 'add', 'docker.io', '--username', 'whale'], { env, cwd, stdin: typing(`${PASSWORD}\n`), stdout: out, stderr: screen(err) }), 0);
  assert.equal(mock.state.registryBodies.at(-1).password, PASSWORD);
  assert.ok(err.text.includes('Password or access token for whale at docker.io: '));
  assert.match(out.text, /^Saved the login for docker\.io\. The next deploy of an image from it uses it\.\n1 +ghcr\.io/);
  assert.ok(!(out.text + err.text).includes(PASSWORD));

  const asked = sink(true);
  const json = sink(true);
  const before = mock.state.requests.length;
  assert.equal(await main(['registries', 'add', 'docker.io', '--username', 'whale', '--json'], { env, cwd, stdin: typing(''), stdout: json, stderr: asked }), 2);
  assert.equal(JSON.parse(json.text).error.message, 'No password on stdin. Pipe it: `printf %s "$PASSWORD" | cloudploy registries add <host> --username <name>`.');
  assert.equal(asked.text, '');
  assert.equal(mock.state.requests.length, before);
});

test('registries add: the password is never an argument; usage errors send nothing', async () => {
  const before = mock.state.requests.length;
  for (const [args, input] of [
    [['add', 'ghcr.io', '--username', 'octo', '--password', PASSWORD], undefined],
    [['add', 'ghcr.io', '--username', 'octo', PASSWORD], PASSWORD],
    [['add', 'ghcr.io'], PASSWORD],
    [['add', '--username', 'octo'], PASSWORD],
    [['add', 'ghcr.io', '--username', 'octo'], ''],
    [['add', 'ghcr.io', '--username', 'octo'], '\n'],
    [['ls', 'ghcr.io'], undefined],
    [['ls', '--username', 'octo'], undefined],
    [['remove'], undefined],
    [['remove', '1', '2'], undefined],
    [['verify', '1'], undefined],
    [['nope'], undefined],
  ]) {
    const bad = await run(['registries', ...args], { cwd, env, input });
    assert.equal(bad.code, 2, args.join(' '));
    assert.equal(bad.last.error.code, 'usage');
    assert.ok(!bad.stdout.includes(PASSWORD), args.join(' '));
  }
  assert.equal(mock.state.requests.length, before);
});

test('registries remove: by id or by host', async () => {
  const byId = await run(['registries', 'remove', '2'], { cwd, env });
  assert.equal(byId.code, 0, byId.stdout + byId.stderr);
  assert.equal(`${last().method} ${last().path}`, 'DELETE /v1/registries/2');
  assert.deepEqual(byId.last.registries.map((x) => x.host), ['ghcr.io', 'docker.io']);
  assert.deepEqual(Object.keys(byId.last), ['ok', 'registries', 'can_manage']);

  const out = sink(true);
  assert.equal(await main(['registries', 'rm', 'GHCR.io'], { env, cwd, stdout: out, stderr: sink(true) }), 0);
  assert.equal(`${last().method} ${last().path}`, 'DELETE /v1/registries/1');
  assert.match(out.text, /^Removed the login for ghcr\.io\. Images already pulled keep running; the next pull from it is anonymous\.\n3 +docker\.io/);

  for (const want of ['77', 'nope.example.com']) {
    const gone = await run(['registries', 'remove', want], { cwd, env });
    assert.equal(gone.code, 1);
    assert.equal(gone.last.error.code, 'not_found');
    assert.equal(gone.last.error.message, `No registry login "${want}" on this team. \`cloudploy registries\` lists them.`);
  }
});

test('registries: brain\'s refusals come through; with the flag off it says so', async () => {
  for (const [host, user, pass, code] of [
    ['ghcr.io/owner', 'octo', PASSWORD, 'invalid_registry'],
    ['ghcr.io', '', PASSWORD, 'invalid_username'],
    ['ghcr.io', 'octo', 'short', 'invalid_password'],
    ['ghcr.io', 'octo', 'wrong-password', 'registry_auth_failed'],
    ['down.example.com', 'octo', PASSWORD, 'registry_unreachable'],
  ]) {
    const r = await run(['registries', 'add', host, '--username', user], { cwd, env, input: pass });
    assert.equal(r.code, 1, code);
    assert.deepEqual(r.json, [{ ok: false, error: { code, message: EXPLAIN[code], status: 422 } }]);
  }
  assert.match(EXPLAIN.too_many_registries, /^A team keeps up to 20 registry logins\./);
  assert.equal(mock.state.registries.length, 1);

  mock.state.registriesOff = true;
  for (const [args, input] of [[['registries'], undefined], [['registries', 'add', 'ghcr.io', '--username', 'octo'], PASSWORD], [['registries', 'remove', '3'], undefined]]) {
    const off = await run(args, { cwd, env, input });
    assert.equal(off.code, 1, args.join(' '));
    assert.deepEqual(off.json, [{
      ok: false,
      error: { code: 'not_found', message: 'Private registries are not available for this team yet. The console says more.', status: 404 },
    }]);
  }
  mock.state.registriesOff = false;
});

test('registries is in the help and the README', async () => {
  const help = sink(true);
  await main(['--help'], { env: {}, stdout: help, stderr: sink(true) });
  assert.match(help.text, /\n  registries +The team's private registry logins/);
  assert.match(help.text, /\n  registries add <host> +Save a login for a private registry/);
  assert.match(help.text, /\n +-u, --username <name> +/);
  assert.match(help.text, /\n  registries remove <id> +/);
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  for (const row of ['| `cloudploy registries` |', '| `cloudploy registries add <host> -u, --username <name>` |', '| `cloudploy registries remove <id or host>` |']) {
    assert.ok(readme.includes(row), row);
  }
});
