import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import test from 'node:test';

import { launch, main } from '../src/cli.js';
import { locked } from '../src/config.js';
import { run, sink } from './helpers.js';
import { startMock, TOKEN } from './mock-server.js';

const cfg = () => mkdtemp(join(tmpdir(), 'cloudploy-cfg-'));
const keyboard = () => Object.assign(new PassThrough(), { isTTY: true });
const stored = async (dir) => JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'));
const missing = (dir) => stat(join(dir, 'config.json')).then(() => false, (e) => e.code === 'ENOENT');

async function world(t) {
  const mock = await startMock();
  t.after(() => mock.close());
  const dir = await cfg();
  return { mock, dir, env: { CLOUDPLOY_CONFIG_DIR: dir, CLOUDPLOY_API: mock.url } };
}

function browser() {
  const b = { urls: [], pages: [] };
  b.open = (url) => {
    b.urls.push(url);
    b.done = fetch(url).then(async (r) => b.pages.push({ status: r.status, url: r.url, text: await r.text() }), () => {});
    return true;
  };
  return b;
}

async function signIn(env, args = [], { tty = true } = {}) {
  const b = browser();
  const out = sink(tty);
  const err = sink(tty);
  const code = await main(['login', ...args], { env, stdin: keyboard(), stdout: out, stderr: err, launch: b.open });
  await b.done;
  return { code, out, err, b };
}

function secrets(mock) {
  const o = mock.state.oauth;
  return [...o.grants.flatMap((g) => [g.access, g.refresh, g.prev]), ...o.tokenBodies.flatMap((f) => [f.code, f.code_verifier, f.refresh_token])].filter(Boolean);
}

function assertNoSecret(mock, ...texts) {
  for (const s of secrets(mock)) for (const t of texts) assert.ok(!t.includes(s), 'a secret was printed');
}

test('login on a terminal: opens the browser, checks state, swaps the code with PKCE and stores the tokens 0600', async (t) => {
  const { mock, dir, env } = await world(t);
  const before = Date.now();
  const { code, out, err, b } = await signIn(env);
  assert.equal(code, 0, out.text + err.text);
  const o = mock.state.oauth;

  assert.equal(b.urls.length, 1);
  const asked = new URL(b.urls[0]);
  assert.equal(asked.origin + asked.pathname, `${mock.url}/oauth/authorize`);
  const q = o.authorizeQueries[0];
  assert.deepEqual(Object.keys(q).sort(), ['client_id', 'code_challenge', 'code_challenge_method', 'redirect_uri', 'response_type', 'scope', 'state']);
  assert.equal(q.response_type, 'code');
  assert.equal(q.code_challenge_method, 'S256');
  assert.equal(q.scope, 'read write');
  assert.match(q.redirect_uri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  assert.ok(q.state.length >= 22);
  const [client] = [...o.clients.values()];
  assert.deepEqual(client.redirect_uris, ['http://127.0.0.1/callback']);
  assert.equal(client.client_name, 'Command line tool (CLI)');

  assert.equal(o.tokenBodies.length, 1);
  assert.deepEqual(Object.keys(o.tokenBodies[0]).sort(), ['client_id', 'code', 'code_verifier', 'grant_type', 'redirect_uri']);
  assert.equal(o.tokenBodies[0].redirect_uri, q.redirect_uri);
  assert.equal(o.grants.length, 1);

  assert.equal(b.pages[0].status, 200);
  assert.match(b.pages[0].text, /Signed in\. You can close this tab and go back to the terminal\./);
  assert.ok(!b.pages[0].text.includes(o.tokenBodies[0].code));

  const file = join(dir, 'config.json');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const c = await stored(dir);
  assert.deepEqual(Object.keys(c).sort(), ['oauth', 'token']);
  assert.equal(c.token, o.grants[0].access);
  assert.deepEqual(Object.keys(c.oauth).sort(), ['client_id', 'expires_at', 'issuer', 'refresh_token']);
  assert.equal(c.oauth.issuer, mock.url);
  assert.deepEqual((await readdir(dir)).filter((f) => f.endsWith('.tmp')), []);
  assert.equal(c.oauth.refresh_token, o.grants[0].refresh);
  assert.equal(c.oauth.client_id, client.client_id);
  assert.ok(c.oauth.expires_at >= before + 3600_000 && c.oauth.expires_at <= Date.now() + 3600_000);

  assert.equal(out.text, `Opening the browser to sign in. If it does not open, go to:\n${b.urls[0]}\nLogged in as test@example.com on team Test team (test-team), changes allowed. Token stored in ${file}.\n`);
  assert.equal(err.text, '');
  assertNoSecret(mock, out.text, err.text);

  const w = await run(['whoami'], { cwd: dir, env });
  assert.equal(w.last.user.email, 'test@example.com');
  assert.equal(w.last.token_source, 'config');
  assertNoSecret(mock, w.stdout, w.stderr);
});

test('login --no-browser and JSON output: the address is printed, never opened; --read-only asks for read access', async (t) => {
  for (const [args, tty] of [[['--no-browser', '--read-only'], false], [['--json', '--no-browser'], true], [['--no-browser'], true]]) {
    const { mock, dir, env } = await world(t);
    const out = sink(tty);
    const err = sink(tty);
    let opened = 0;
    const done = main(['login', ...args], { env, stdin: tty ? keyboard() : Readable.from([]), stdout: out, stderr: err, launch: () => { opened += 1; return true; } });
    let url;
    while (!url) {
      await new Promise((r) => setTimeout(r, 10));
      url = /http:\/\/127\.0\.0\.1:\d+\/oauth\/authorize\?[^\s"]+/.exec(out.text)?.[0];
    }
    const page = await fetch(url);
    assert.equal(page.status, 200);
    assert.equal(await done, 0, out.text + err.text);
    assert.equal(opened, 0);
    const readOnly = args.includes('--read-only');
    assert.equal(mock.state.oauth.authorizeQueries[0].scope, readOnly ? 'read' : 'read write');
    assert.deepEqual(mock.state.oauth.grants[0].scopes, readOnly ? ['read'] : ['read', 'write']);
    const json = args.includes('--json') || !tty;
    if (json) {
      const lines = out.text.trim().split('\n').map((l) => JSON.parse(l));
      assert.deepEqual(lines[0], { type: 'log', line: `Open this address in a browser to sign in: ${url}`, url });
      assert.deepEqual(lines[1], {
        ok: true,
        user: { name: 'Test', email: 'test@example.com' },
        team: { id: 'tm_1', name: 'Test team', slug: 'test-team' },
        config: join(dir, 'config.json'),
        access: readOnly ? 'read' : 'write',
      });
      assert.equal(lines.length, 2);
    } else {
      assert.match(out.text, /^Open this address in a browser to sign in:\nhttp:\/\/127[^\n]+\nLogged in as test@example\.com on team Test team \(test-team\), changes allowed\. /);
    }
    assert.equal(err.text, '');
    assertNoSecret(mock, out.text, err.text);
    assert.equal((await stored(dir)).token, mock.state.oauth.grants[0].access);
  }
});

test('login: a callback with another state gets an error page and the sign-in keeps waiting for the real one', async (t) => {
  const { mock, dir, env } = await world(t);
  const o = mock.state.oauth;
  o.decision = 'wrong_state';
  const pages = [];
  const visit = async (url) => {
    const r = await fetch(url);
    pages.push({ status: r.status, text: await r.text() });
  };
  let finished;
  const out = sink(true);
  const err = sink(true);
  const code = await main(['login'], {
    env,
    stdin: keyboard(),
    stdout: out,
    stderr: err,
    launch: (url) => {
      finished = (async () => {
        await visit(url);
        assert.equal(o.tokenBodies.length, 0);
        const port = new URL(new URL(url).searchParams.get('redirect_uri')).port;
        await visit(`http://127.0.0.1:${port}/callback?code=cpc_forged`);
        o.decision = 'approve';
        await visit(url);
      })();
      return true;
    },
  });
  await finished;
  assert.equal(code, 0, out.text + err.text);
  assert.deepEqual(pages.map((p) => p.status), [400, 400, 200]);
  assert.match(pages[0].text, /Sign-in did not finish\. Go back to the terminal and run cloudploy login again\./);
  assert.equal(o.tokenBodies.length, 1);
  assert.equal(o.grants.length, 1);
  assert.equal((await stored(dir)).token, o.grants[0].access);
});

test('login: denied in the browser', async (t) => {
  const { mock, dir, env } = await world(t);
  mock.state.oauth.decision = 'deny';
  const { code, out, err, b } = await signIn(env);
  assert.equal(code, 1);
  assert.equal(err.text, 'error [access_denied]: The sign-in was denied in the browser. Nothing was stored.\n');
  assert.ok(!out.text.includes('Logged in'));
  assert.equal(b.pages[0].status, 400);
  assert.equal(mock.state.oauth.tokenBodies.length, 0);
  assert.ok(await missing(dir));
});

test('login --timeout: gives up when nobody approves, and frees the port', async (t) => {
  const { mock, dir, env } = await world(t);
  const out = sink(false);
  const started = Date.now();
  const code = await main(['login', '--no-browser', '--timeout', '1'], { env, stdin: Readable.from([]), stdout: out, stderr: sink() });
  assert.equal(code, 1);
  assert.ok(Date.now() - started >= 1000 && Date.now() - started < 5000);
  const lines = out.text.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines[1].error, { code: 'login_timeout', message: 'Nobody approved the sign-in within 1 s. Run `cloudploy login` again.' });
  const port = new URL(new URL(lines[0].url).searchParams.get('redirect_uri')).port;
  await assert.rejects(fetch(`http://127.0.0.1:${port}/callback`));
  assert.equal(mock.state.oauth.tokenBodies.length, 0);
  assert.ok(await missing(dir));

  for (const bad of ['0', 'soon']) {
    const o = sink(false);
    assert.equal(await main(['login', '--no-browser', '--timeout', bad], { env, stdin: Readable.from([]), stdout: o, stderr: sink() }), 2);
    assert.equal(JSON.parse(o.text).error.message, '--timeout takes whole seconds, 1 or more.');
  }
});

test('login --token keeps the paste flow; browser options do not mix with it', async (t) => {
  const { mock, dir, env } = await world(t);
  await signIn(env);
  assert.ok((await stored(dir)).oauth);

  for (const [stdout, args] of [[sink(false), ['login', '--token']], [sink(true), ['login', '--token', '--json']], [sink(true), ['login', '--json']], [sink(false), ['login']]]) {
    const err = sink(true);
    assert.equal(await main(args, { env, stdin: keyboard(), stdout, stderr: err, launch: () => assert.fail('opened a browser') }), 2);
    assert.equal(JSON.parse(stdout.text).error.message, 'No token on stdin. Pipe one: `printf %s "$TOKEN" | cloudploy login`. Or set CLOUDPLOY_TOKEN and skip `cloudploy login`.');
    assert.equal(err.text, '');
  }
  for (const args of [['--token', '--no-browser'], ['--token', '--read-only'], ['--read-only'], ['--timeout', '5']]) {
    const r = await run(['login', ...args], { cwd: dir, env, input: `${TOKEN}\n` });
    assert.equal(r.code, 2, args.join(' '));
    assert.equal(r.last.error.message, '--no-browser, --read-only and --timeout are for signing in through the browser. Without a terminal, or with JSON output, add --no-browser; with --token leave them out.');
  }

  const requests = mock.state.requests.length;
  const r = await run(['login', '--token'], { cwd: dir, env, input: `${TOKEN}\n` });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.last, { ok: true, user: { name: 'Test', email: 'test@example.com' }, team: { id: 'tm_1', name: 'Test team', slug: 'test-team' }, config: join(dir, 'config.json') });
  assert.deepEqual(await stored(dir), { token: TOKEN });
  assert.deepEqual(mock.state.requests.slice(requests).map((q) => q.path), ['/v1/account', '/oauth/revoke']);
  assert.equal(mock.state.oauth.grants[0].revoked, true);

  const revokes = () => mock.state.requests.filter((q) => q.path === '/oauth/revoke').length;
  const before = revokes();
  const o = await run(['logout'], { cwd: dir, env });
  assert.deepEqual(o.last, { ok: true, logged_out: true });
  assert.equal(revokes(), before);
});

test('a new login ends the sign-in it replaces on CloudPloy', async (t) => {
  const { mock, dir, env } = await world(t);
  await signIn(env);
  const { code } = await signIn(env);
  assert.equal(code, 0);
  const o = mock.state.oauth;
  assert.deepEqual(o.grants.map((g) => g.revoked), [true, false]);
  assert.equal((await stored(dir)).token, o.grants[1].access);

  o.revokeOff = true;
  const again = await signIn(env);
  assert.equal(again.code, 0, again.out.text + again.err.text);
  assert.equal(again.err.text, '');
  assert.equal((await stored(dir)).token, o.grants[2].access);
});

test('an expired access token is renewed once, the refresh token rotates and the command still runs', async (t) => {
  const { mock, dir, env } = await world(t);
  await signIn(env);
  const o = mock.state.oauth;
  const first = await stored(dir);

  o.grants[0].expired = true;
  const w = await run(['whoami'], { cwd: dir, env });
  assert.equal(w.code, 0, w.stdout + w.stderr);
  assert.equal(w.last.user.email, 'test@example.com');
  const second = await stored(dir);
  assert.notEqual(second.token, first.token);
  assert.notEqual(second.oauth.refresh_token, first.oauth.refresh_token);
  assert.equal(second.token, o.grants[0].access);
  assert.equal(second.oauth.refresh_token, o.grants[0].refresh);
  assert.equal(second.oauth.client_id, first.oauth.client_id);
  assert.equal((await stat(join(dir, 'config.json'))).mode & 0o777, 0o600);
  assert.deepEqual(o.tokenBodies.at(-1), { grant_type: 'refresh_token', refresh_token: first.oauth.refresh_token, client_id: first.oauth.client_id });
  assert.equal(o.tokenBodies.length, 2);
  assertNoSecret(mock, w.stdout, w.stderr);

  await writeFile(join(dir, 'config.json'), JSON.stringify({ ...second, oauth: { ...second.oauth, expires_at: Date.now() + 30_000 } }), { mode: 0o600 });
  const from = mock.state.requests.length;
  const early = await run(['whoami'], { cwd: dir, env });
  assert.equal(early.code, 0, early.stdout + early.stderr);
  assert.deepEqual(mock.state.requests.slice(from).map((q) => q.path), ['/oauth/token', '/v1/account']);
  assert.equal(o.tokenBodies.length, 3);
  assert.equal(o.grants[0].revoked, false);
});

test('login again over an expired sign-in stores the new one and never renews the old', async (t) => {
  const { mock, dir, env } = await world(t);
  await signIn(env);
  const old = await stored(dir);
  await writeFile(join(dir, 'config.json'), JSON.stringify({ ...old, oauth: { ...old.oauth, expires_at: Date.now() - 1000 } }), { mode: 0o600 });
  const o = mock.state.oauth;
  o.grants[0].revoked = true;
  const { code, out, err } = await signIn(env, ['--read-only']);
  assert.equal(code, 0, out.text + err.text);
  assert.deepEqual(o.tokenBodies.map((f) => f.grant_type), ['authorization_code', 'authorization_code']);
  const now = await stored(dir);
  assert.equal(now.token, o.grants[1].access);
  assert.equal(now.oauth.refresh_token, o.grants[1].refresh);
  assert.ok(now.oauth.expires_at > Date.now());
  assert.match(out.text, /\(test-team\), read only\. Token stored in /);
});

test('commands that renew at the same time share one renewal, so the single-use refresh token is not spent twice', async (t) => {
  const { mock, dir, env } = await world(t);
  await signIn(env);
  const o = mock.state.oauth;
  const c = await stored(dir);
  await writeFile(join(dir, 'config.json'), JSON.stringify({ ...c, oauth: { ...c.oauth, expires_at: Date.now() - 1000 } }), { mode: 0o600 });
  const all = await Promise.all([1, 2, 3, 4].map(() => run(['whoami'], { cwd: dir, env })));
  for (const r of all) assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(o.tokenBodies.length, 2);
  assert.equal(o.grants[0].revoked, false);
  assert.equal((await stored(dir)).oauth.refresh_token, o.grants[0].refresh);
});

test('a sign-in that ended on CloudPloy says to log in again', async (t) => {
  const { mock, dir, env } = await world(t);
  await signIn(env);
  mock.state.oauth.grants[0].revoked = true;
  const w = await run(['whoami'], { cwd: dir, env });
  assert.equal(w.code, 1);
  assert.deepEqual(w.last.error, { code: 'invalid_token', message: 'The sign-in has ended: it expired, was removed, or its refresh token was used elsewhere. Run `cloudploy login`.', status: 400 });
  assertNoSecret(mock, w.stdout, w.stderr);

  const env2 = { ...env, CLOUDPLOY_TOKEN: 'cp_wrong' };
  const from = mock.state.requests.length;
  const e = await run(['whoami'], { cwd: dir, env: env2 });
  assert.equal(e.last.error.code, 'invalid_token');
  assert.deepEqual(mock.state.requests.slice(from).map((q) => q.path), ['/v1/account']);
});

test('logout revokes a browser sign-in on CloudPloy and forgets it here', async (t) => {
  const { mock, dir, env } = await world(t);
  await signIn(env);
  const { refresh_token: refresh } = (await stored(dir)).oauth;
  const r = await run(['logout'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.last, { ok: true, logged_out: true, revoked: true });
  assert.equal(mock.state.oauth.grants[0].revoked, true);
  const call = mock.state.requests.find((q) => q.path === '/oauth/revoke');
  assert.equal(call.method, 'POST');
  assert.equal(call.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.equal(call.headers.authorization, undefined);
  assert.ok(await missing(dir));
  assert.ok(!r.stdout.includes(refresh) && !r.stderr.includes(refresh));
  assert.deepEqual((await run(['logout'], { cwd: dir, env })).last, { ok: true, logged_out: false });
});

test('logout still forgets the sign-in when CloudPloy cannot revoke it, and says where to remove it', async (t) => {
  for (const down of [false, true]) {
    const { mock, dir, env } = await world(t);
    await signIn(env);
    mock.state.oauth.revokeOff = true;
    if (down) await mock.close();
    const out = sink(true);
    const err = sink(true);
    assert.equal(await main(['logout'], { env, stdin: keyboard(), stdout: out, stderr: err }), 0);
    assert.equal(out.text, `Logged out (${join(dir, 'config.json')}).\n`);
    assert.equal(err.text, 'warning: The sign-in could not be ended on CloudPloy. Remove it under Connected apps: https://cloudploy.com/account/connected-apps\n');
    assert.equal(mock.state.oauth.grants[0].revoked, false);
    assert.ok(await missing(dir));
  }
});

test('a browser sign-in is used, renewed and revoked only on the server that issued it', async (t) => {
  const { mock, dir, env } = await world(t);
  const other = await startMock();
  t.after(() => other.close());
  await signIn(env);
  const c = await stored(dir);
  const elsewhere = { ...env, CLOUDPLOY_API: other.url };
  const wrong = { code: 'wrong_server', message: `This sign-in is for ${mock.url}, not ${other.url}. Run \`cloudploy login\` for that server, or leave out --api and CLOUDPLOY_API.` };

  for (const expires_at of [c.oauth.expires_at, Date.now() - 1000]) {
    await writeFile(join(dir, 'config.json'), JSON.stringify({ ...c, oauth: { ...c.oauth, expires_at } }), { mode: 0o600 });
    const w = await run(['whoami'], { cwd: dir, env: elsewhere });
    assert.equal(w.code, 1);
    assert.deepEqual(w.last.error, wrong);
    const flag = await run(['apps', '--api', other.url], { cwd: dir, env });
    assert.deepEqual(flag.last.error, wrong);
  }
  assert.equal(other.state.requests.length, 0);
  assert.equal(mock.state.oauth.tokenBodies.length, 1);

  const o = await run(['logout'], { cwd: dir, env: elsewhere });
  assert.deepEqual(o.last, { ok: true, logged_out: true, revoked: true });
  assert.equal(mock.state.oauth.grants[0].revoked, true);
  assert.equal(other.state.requests.length, 0);
});

test('a stale lock left by a dead command is taken over by exactly one of the commands waiting on it', async (t) => {
  const { mock, dir, env } = await world(t);
  await signIn(env);
  const c = await stored(dir);
  await writeFile(join(dir, 'config.json'), JSON.stringify({ ...c, oauth: { ...c.oauth, expires_at: Date.now() - 1000 } }), { mode: 0o600 });
  for (const f of await readdir(dir)) assert.ok(f === 'config.json' || /^config\.json\.lock\.\d+$/.test(f), f);
  const dead = join(dir, 'config.json.lock.41');
  await writeFile(dead, '');
  const old = new Date(Date.now() - 60_000);
  await utimes(dead, old, old);
  const all = await Promise.all([1, 2].map(() => run(['whoami'], { cwd: dir, env })));
  for (const r of all) assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(mock.state.oauth.tokenBodies.filter((f) => f.grant_type === 'refresh_token').length, 1);
  assert.equal(mock.state.oauth.grants[0].revoked, false);
  assert.deepEqual((await readdir(dir)).filter((f) => f.includes('.lock.')).length, 1);
});

test('the lock: never two holders, whether it is free, stale or held', async () => {
  const dir = await cfg();
  const env = { CLOUDPLOY_CONFIG_DIR: dir };
  const dead = join(dir, 'config.json.lock.3');
  await writeFile(dead, '');
  const old = new Date(Date.now() - 60_000);
  await utimes(dead, old, old);
  let inside = 0;
  let most = 0;
  let ran = 0;
  const work = () => locked(env, async () => {
    inside += 1;
    most = Math.max(most, inside);
    await new Promise((r) => setTimeout(r, Math.random() * 5));
    inside -= 1;
    ran += 1;
  });
  await Promise.all(Array.from({ length: 40 }, work));
  assert.equal(ran, 40);
  assert.equal(most, 1);
  await assert.rejects(locked(env, async () => { throw new Error('boom'); }), /boom/);
  await work();
  assert.equal(ran, 41);
});

test('login and logout wait for the lock that renewal holds', async (t) => {
  const { mock, dir, env } = await world(t);
  let release;
  const held = locked(env, () => new Promise((r) => { release = r; }));
  while (!release) await new Promise((r) => setTimeout(r, 5));
  const login = signIn(env);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(mock.state.oauth.grants.length, 1);
  assert.ok(await missing(dir));
  release();
  await held;
  assert.equal((await login).code, 0);
  assert.equal((await stored(dir)).token, mock.state.oauth.grants[0].access);

  const again = locked(env, () => new Promise((r) => { release = r; }));
  await new Promise((r) => setTimeout(r, 50));
  const logout = run(['logout'], { cwd: dir, env });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal((await stored(dir)).token, mock.state.oauth.grants[0].access);
  assert.equal(mock.state.oauth.grants[0].revoked, false);
  release();
  await again;
  assert.deepEqual((await logout).last, { ok: true, logged_out: true, revoked: true });
  assert.ok(await missing(dir));
});

test('the browser launcher gets the address as one argument, never through a shell, and only for http(s)', () => {
  const url = 'https://brain.cloudploy.com/oauth/authorize?a=1&b=%22x%22&c=$(id)';
  const want = { darwin: ['open', [url]], linux: ['xdg-open', [url]], win32: ['rundll32', ['url.dll,FileProtocolHandler', url]] };
  for (const [platform, [cmd, argv]] of Object.entries(want)) {
    const calls = [];
    const spawned = (c, a, o) => {
      calls.push([c, a, o]);
      return { on() {}, unref() {} };
    };
    assert.equal(launch(url, { platform, run: spawned }), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], cmd);
    assert.deepEqual(calls[0][1], argv);
    assert.equal(calls[0][1].filter((a) => a === url).length, 1);
    assert.ok(!calls[0][2].shell);
    assert.ok(!/^(cmd|sh|bash|powershell|pwsh)(\.exe)?$/i.test(calls[0][0]));
    for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'ftp://x/y', ' https://x', 'calc.exe']) {
      assert.equal(launch(bad, { platform, run: () => assert.fail('launched') }), false, bad);
    }
    assert.equal(launch(url, { platform, run: () => { throw new Error('no such program'); } }), false);
  }
});
