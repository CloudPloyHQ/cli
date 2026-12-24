import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { main } from '../src/cli.js';
import { EXPLAIN } from '../src/errors.js';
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
  uuid = (await run(['up', '--name', 'api', '--server', '7'], { cwd: dir, env })).last.app.uuid;
});
after(() => mock.close());

const sent = (method, tail) => mock.state.requests.filter((q) => q.method === method && q.path === `/v1/apps/${uuid}/commands${tail}`);
const logs = (r) => r.json.filter((o) => o.type === 'log');

test('run: starts the command, prints its output as it grows, and exits 0 when it succeeded', async () => {
  mock.state.commandRun = { chunks: ['Migration table created.\nRunn', 'ing migrations\n', '\n  done', ''] };
  mock.state.requests.length = 0;
  const r = await run(['run', 'php', 'artisan', 'migrate:status'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(mock.state.commandBodies.at(-1), { command: 'php artisan migrate:status' });
  assert.equal(sent('POST', '').length, 1);
  const id = [...mock.state.commands.keys()].at(-1);
  assert.equal(sent('GET', `/${id}`).length, 4);
  assert.deepEqual(logs(r), ['Migration table created.', 'Running migrations', '', '  done'].map((line) => ({ type: 'log', command: id, line })));
  assert.deepEqual(r.last, {
    ok: true,
    app: uuid,
    command: {
      id, status: 'succeeded', command: 'php artisan migrate:status', timeout_seconds: 300, exit_code: 0, truncated: false, error: null,
      ran_by: 'Test', created_at: '2026-12-24T10:00:00Z', started_at: '2026-12-24T10:00:01Z', finished_at: '2026-12-24T10:00:05Z',
    },
  });
  assert.equal(r.json.length, 5);
  assert.equal(r.stderr, '');
});

test('run: exits with the command\'s own exit code, and 1 when it has none', async () => {
  mock.state.commandRun = { chunks: ['boom\n'], status: 'failed', exit_code: 3 };
  const failed = await run(['run', '--timeout', '60', '--', 'sh', '-c', 'exit 3'], { cwd: dir, env });
  assert.equal(failed.code, 3, failed.stdout + failed.stderr);
  assert.deepEqual(mock.state.commandBodies.at(-1), { command: 'sh -c exit 3', timeout_seconds: 60 });
  assert.deepEqual(logs(failed).map((l) => l.line), ['boom']);
  assert.equal(failed.last.ok, false);
  assert.equal(failed.last.error.code, 'command_failed');
  assert.equal(failed.last.error.message, 'The command exited with code 3.');
  assert.equal(failed.last.error.details.command.exit_code, 3);
  assert.equal(failed.last.error.details.app, uuid);
  assert.ok(!('output' in failed.last.error.details.command));

  for (const [script, code, says] of [
    [{ chunks: ['slow\n'], status: 'timed_out', exit_code: null }, 1, 'The command was stopped after 300 s, its time limit. Give it longer with --timeout (at most 1800).'],
    [{ chunks: [''], status: 'cancelled', exit_code: null }, 1, 'The command was cancelled.'],
    [{ chunks: [''], status: 'failed', exit_code: null, error: 'The app has no image to run.' }, 1, 'The command did not run: The app has no image to run.'],
    [{ chunks: ['x\n'], status: 'failed', exit_code: 137 }, 137, 'The command exited with code 137.'],
  ]) {
    mock.state.commandRun = script;
    const r = await run(['run', 'true'], { cwd: dir, env });
    assert.equal(r.code, code, says);
    assert.equal(r.last.error.code, 'command_failed');
    assert.equal(r.last.error.message, says);
  }
});

test('run on a terminal: the output goes to stdout as it is, notes and the failure to stderr', async () => {
  mock.state.commandRun = { chunks: ['one\n', 'two'] };
  let out = sink(true);
  let err = sink(true);
  assert.equal(await main(['run', 'ls'], { env, cwd: dir, stdout: out, stderr: err, pollMs: 5 }), 0);
  assert.equal(out.text, 'one\ntwo\n');
  assert.match(err.text, /^Running `ls` in a new container of the app \(command [0-9a-f-]{36}\)\. Ctrl-C stops it\.\n$/);

  mock.state.commandRun = { chunks: ['bad\n'], status: 'failed', exit_code: 2 };
  out = sink(true);
  err = sink(true);
  assert.equal(await main(['run', '--', 'ls', '--json'], { env, cwd: dir, stdout: out, stderr: err, pollMs: 5 }), 2);
  assert.equal(out.text, 'bad\n');
  assert.match(err.text, /error \[command_failed\]: The command exited with code 2\.\n$/);
  assert.equal(mock.state.commandBodies.at(-1).command, 'ls --json');
});

test('run: a read that fails for a moment is tried again; the command is started once', async () => {
  mock.state.commandRun = { chunks: ['a\n', 'b\n'], failReads: [503, 429] };
  mock.state.requests.length = 0;
  const r = await run(['run', 'ls'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(logs(r).map((l) => l.line), ['a', 'b']);
  assert.equal(sent('POST', '').length, 1);
});

test('run: brain\'s refusals come through with a sentence; nothing is polled', async () => {
  const cloud = await tree({ 'index.html': 'hi' });
  await run(['up', '--name', 'web'], { cwd: cloud, env });
  const fresh = await tree({ 'index.html': 'hi' });
  await run(['up', '--name', 'new', '--server', '7', '--detach'], { cwd: fresh, env });
  mock.state.commandRun = { chunks: [''] };
  for (const [cwd, args, status, code] of [
    [cloud, ['ls'], 422, 'commands_unavailable_on_cloud'],
    [fresh, ['ls'], 409, 'app_not_deployed'],
    [dir, ['--', '-rf'], 422, 'invalid_command'],
    [dir, ['x'.repeat(4097)], 422, 'invalid_command'],
  ]) {
    const r = await run(['run', ...args], { cwd, env });
    assert.equal(r.code, 1, code);
    assert.deepEqual(r.json, [{ ok: false, error: { code, message: EXPLAIN[code], status } }]);
  }
  mock.state.commandsOff = true;
  const off = await run(['run', 'ls'], { cwd: dir, env });
  mock.state.commandsOff = false;
  assert.equal(off.code, 1);
  assert.deepEqual(off.json, [{ ok: false, error: { code: 'app_commands_not_enabled', message: EXPLAIN.app_commands_not_enabled, status: 409 } }]);

  mock.state.commandRun = { chunks: ['', '', '', '', '', '', '', ''], hold: true };
  const had = mock.state.commands.size;
  const first = run(['run', 'sleep', '5'], { cwd: dir, env });
  while (mock.state.commands.size === had || [...mock.state.commands.values()].at(-1).polls < 1) await new Promise((r) => setTimeout(r, 10));
  const second = await run(['run', 'ls'], { cwd: dir, env });
  assert.equal(second.last.error.code, 'command_in_progress');
  assert.equal(second.last.error.message, EXPLAIN.command_in_progress);
  mock.state.commandRun.hold = false;
  assert.equal((await first).code, 0);
  for (const code of ['app_commands_not_enabled', 'app_not_deployed', 'command_in_progress', 'invalid_command', 'invalid_timeout', 'commands_unavailable_on_cloud', 'command_not_running']) {
    assert.match(EXPLAIN[code], /^[A-Z].*\.$/s, code);
  }
});

test('run: no command or a bad --timeout is a usage error that sends nothing', async () => {
  const before = mock.state.requests.length;
  for (const args of [[], ['  '], ['--timeout', '0', 'ls'], ['--timeout', '1801', 'ls'], ['--timeout', 'soon', 'ls'], ['ls', '--nope']]) {
    const r = await run(['run', ...args], { cwd: dir, env });
    assert.equal(r.code, 2, args.join(' '));
    assert.equal(r.last.error.code, 'usage');
  }
  assert.equal(mock.state.requests.length, before);
  assert.equal((await run(['run', 'ls'], { cwd: await tree({ 'a.txt': 'a' }), env })).last.error.code, 'not_linked');
});

test('run: Ctrl-C cancels the command and exits 130', async () => {
  mock.state.commandRun = { chunks: ['started\n'], hold: true };
  mock.state.requests.length = 0;
  const child = spawn(process.execPath, [new URL('../bin/cloudploy.js', import.meta.url).pathname, 'run', 'sleep', '600'], {
    cwd: dir, env: { PATH: process.env.PATH, HOME: process.env.HOME, CLOUDPLOY_POLL_MS: '20', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = new Promise((r) => child.on('close', r));
  child.stdout.on('data', (c) => c.includes('started') && child.kill('SIGINT'));
  assert.equal(await closed, 130);
  const id = [...mock.state.commands.keys()].at(-1);
  assert.equal(sent('POST', `/${id}/cancel`).length, 1);
  assert.equal(mock.state.commands.get(id).status, 'cancelled');
});

test('run is in the help and the README', async () => {
  const help = sink(true);
  await main(['--help'], { env: {}, stdout: help, stderr: sink(true) });
  assert.match(help.text, /\n  run <command> +Run a one-off command in a new container of the app/);
  assert.match(help.text, /\n +--timeout <seconds> +Stop the command after this long: 1 to 1800/);
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  assert.ok(readme.includes('| `cloudploy run [--timeout s] [--] <command>` |'));
  assert.ok(readme.includes('`command_failed`'));
  assert.match(readme, /\| 130 \| Stopped with Ctrl-C during `up` or `run`\. \|/);
});
