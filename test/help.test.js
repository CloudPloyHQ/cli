import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { main } from '../src/cli.js';
import { startMock, TOKEN } from './mock-server.js';
import { run, sink } from './helpers.js';

async function onTerminal(args) {
  const out = sink(true);
  const err = sink(true);
  const code = await main(args, { env: {}, stdout: out, stderr: err });
  return { code, out: out.text, err: err.text };
}

test('on a terminal: help for the CLI or a known command exits 0 with the usage text', async () => {
  for (const args of [['--help'], ['-h'], ['help'], [], ['up', '--help'], ['logs', '-h'], ['env', 'list', '--help'], ['env', '--help'], ['up', 'dir', '-h']]) {
    const r = await onTerminal(args);
    assert.equal(r.code, 0, args.join(' '));
    assert.match(r.out, /^cloudploy \d+\.\d+\.\d+: /, args.join(' '));
    assert.match(r.out, /Usage: cloudploy <command> \[options\]/);
    assert.equal(r.err, '');
  }
});

test('on a terminal: help for an unknown command exits 2 with the usage text', async () => {
  for (const args of [['nope', '--help'], ['--help', 'nope'], ['nope', '-h']]) {
    const r = await onTerminal(args);
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.out, /Usage: cloudploy <command> \[options\]/);
  }
  const bare = await onTerminal(['nope']);
  assert.equal(bare.code, 2);
  assert.equal(bare.out, '');
  assert.match(bare.err, /^error: Unknown command "nope"\. Run `cloudploy --help`\.\n$/);
});

test('JSON mode: help is one JSON object on stdout', async () => {
  for (const args of [['--help'], ['up', '--help'], ['env', 'ls', '-h'], ['help'], []]) {
    const r = await run(args);
    assert.equal(r.code, 0, args.join(' '));
    assert.equal(r.json.length, 1, args.join(' '));
    assert.deepEqual(Object.keys(r.last), ['ok', 'help']);
    assert.equal(r.last.ok, true);
    assert.match(r.last.help, /Usage: cloudploy <command> \[options\]/);
  }
  const forced = sink(true);
  assert.equal(await main(['--help', '--json'], { env: {}, stdout: forced, stderr: sink(true) }), 0);
  assert.match(JSON.parse(forced.text).help, /^cloudploy /);
});

test('JSON mode: help for an unknown command is a usage error object, exit 2', async () => {
  for (const args of [['nope', '--help'], ['--help', 'nope'], ['nope']]) {
    const r = await run(args);
    assert.equal(r.code, 2, args.join(' '));
    assert.equal(r.json.length, 1);
    assert.deepEqual(r.last, { ok: false, error: { code: 'usage', message: 'Unknown command "nope". Run `cloudploy --help`.' } });
  }
});

test('help and README name the env aliases and every environment variable a user may set', async () => {
  const help = (await onTerminal(['--help'])).out;
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(help, /env list +Variable names.*\(also `env ls`\)/);
  assert.match(help, /env unset KEY\.\.\. +Remove variables \(also `env rm`\)/);
  assert.match(readme, /`env ls`/);
  assert.match(readme, /`env rm`/);
  for (const name of ['CLOUDPLOY_TOKEN', 'CLOUDPLOY_API', 'CLOUDPLOY_CONFIG_DIR', 'CLOUDPLOY_WEB']) {
    assert.ok(help.includes(name), `help: ${name}`);
    assert.ok(readme.includes(name), `README: ${name}`);
  }
  assert.ok(!help.includes('\u2014') && !readme.includes('\u2014'));
});

test('CLOUDPLOY_WEB is the console address in the links the CLI prints', async () => {
  const mock = await startMock();
  try {
    const dir = await mkdtemp(join(tmpdir(), 'cloudploy-cfg-'));
    const env = { CLOUDPLOY_API: mock.url, CLOUDPLOY_TOKEN: TOKEN, CLOUDPLOY_CONFIG_DIR: dir };
    const uuid = '00000000-0000-4000-8000-000000000001';
    const std = await run(['open', '--console', '--app', uuid], { cwd: dir, env });
    assert.equal(std.last.url, `https://cloudploy.com/t/test-team/apps/${uuid}`);
    const own = await run(['open', '--console', '--app', uuid], { cwd: dir, env: { ...env, CLOUDPLOY_WEB: 'https://console.example/' } });
    assert.equal(own.last.url, `https://console.example/t/test-team/apps/${uuid}`);
  } finally {
    await mock.close();
  }
});
