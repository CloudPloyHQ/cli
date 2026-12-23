import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { main } from '../src/cli.js';
import { parseEnv } from '../src/envfile.js';
import { startMock, TOKEN } from './mock-server.js';
import { run, sink, tree } from './helpers.js';

let mock;
let env;
before(async () => {
  mock = await startMock();
  env = { CLOUDPLOY_API: mock.url, CLOUDPLOY_TOKEN: TOKEN, CLOUDPLOY_CONFIG_DIR: await mkdtemp(join(tmpdir(), 'cloudploy-cfg-')) };
});
after(() => mock.close());

const FILE = [
  '\uFEFF# settings',
  '',
  'PLAIN=one',
  '  SPACED = two words  ',
  'export EXPORTED=three',
  'EMPTY=',
  'HASH=a#b # a comment',
  'ONLY_COMMENT= # nothing',
  'URL=postgres://u:p@h/db?sslmode=require',
  'DOUBLE="quoted # kept \\"q\\" \\n next \\\\ end" # after',
  "SINGLE='raw \\n $X # kept'",
  'MULTI="line 1',
  'line 2"',
  'PLAIN=last wins',
  '',
].join('\r\n');

test('parseEnv: KEY=VALUE lines, quotes, comments, export, the last of a repeated key', () => {
  assert.deepEqual(parseEnv(FILE), [
    ['PLAIN', 'last wins'],
    ['SPACED', 'two words'],
    ['EXPORTED', 'three'],
    ['EMPTY', ''],
    ['HASH', 'a#b'],
    ['ONLY_COMMENT', ''],
    ['URL', 'postgres://u:p@h/db?sslmode=require'],
    ['DOUBLE', 'quoted # kept "q" \n next \\ end'],
    ['SINGLE', 'raw \\n $X # kept'],
    ['MULTI', 'line 1\nline 2'],
  ]);
  assert.deepEqual(parseEnv(''), []);
  for (const [text, line] of [['A=1\nnot a pair\n', 2], ['1BAD=x', 1], ['A="open\nB=2', 1], ['OK=1\n\nA=\'x\' y', 3], ['my-key=1', 1]]) {
    assert.throws(() => parseEnv(text), (e) => e.code === 'usage' && e.message.startsWith(`line ${line}`) && !/open|not a pair/.test(e.message), text);
  }
});

test('env set --from-file: sends the file\'s variables and never prints a value', async () => {
  const dir = await tree({ 'index.html': 'hi', '.env': FILE, 'conf/prod.env': 'TOKEN=s3cr3t-value\nPLAIN=from file\n' });
  const up = await run(['up', '--name', 'cfg', '--detach'], { cwd: dir, env });
  const stored = () => Object.fromEntries([...mock.state.env.get(up.last.app.uuid)].map(([k, v]) => [k, v.value]));

  let r = await run(['env', 'set', '--from-file', '.env'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.length, 1);
  assert.deepEqual(r.last.created, ['PLAIN', 'SPACED', 'EXPORTED', 'EMPTY', 'HASH', 'ONLY_COMMENT', 'URL', 'DOUBLE', 'SINGLE', 'MULTI']);
  assert.deepEqual(stored(), Object.fromEntries(parseEnv(FILE)));
  for (const secret of ['last wins', 'two words', 'sslmode', 'line 2']) assert.ok(!(r.stdout + r.stderr).includes(secret), secret);

  const out = sink(true);
  const err = sink(true);
  assert.equal(await main(['env', 'set', '--from-file', 'conf/prod.env', 'PLAIN=from flag', 'EXTRA=1', '--secret'], { env, cwd: dir, stdout: out, stderr: err }), 0);
  assert.equal(out.text, 'Saved (TOKEN, EXTRA, PLAIN). Run `cloudploy redeploy` to deploy with them.\n');
  assert.ok(!(out.text + err.text).includes('s3cr3t-value'));
  assert.equal(stored().TOKEN, 's3cr3t-value');
  assert.equal(stored().PLAIN, 'from flag');
  assert.equal(mock.state.env.get(up.last.app.uuid).get('TOKEN').secret, true);
});

test('env set --from-file: a missing, empty or broken file is a usage error that sends nothing', async () => {
  const dir = await tree({ 'index.html': 'hi', 'empty.env': '# nothing\n', 'bad.env': 'GOOD=1\nPASSWORD hunter2\n' });
  await run(['up', '--name', 'cfg2', '--detach'], { cwd: dir, env });
  const sent = mock.state.requests.length;
  for (const [args, says] of [
    [['set', '--from-file', 'nope.env'], /^Cannot read nope\.env \(ENOENT\)\.$/],
    [['set', '--from-file', 'empty.env'], /^empty\.env has no variables\.$/],
    [['set', '--from-file', 'bad.env'], /^bad\.env: line 2 is not KEY=VALUE\.$/],
    [['list', '--from-file', '.env'], /--from-file applies only to `cloudploy env set`/],
    [['unset', 'A', '--from-file', '.env'], /--from-file applies only to `cloudploy env set`/],
    [['set'], /KEY=VALUE/],
  ]) {
    const bad = await run(['env', ...args], { cwd: dir, env });
    assert.equal(bad.code, 2, args.join(' '));
    assert.equal(bad.last.error.code, 'usage');
    assert.match(bad.last.error.message, says);
    assert.ok(!bad.stdout.includes('hunter2'));
  }
  assert.equal(mock.state.requests.length, sent);
  const help = sink(true);
  await main(['--help'], { env: {}, stdout: help, stderr: sink(true) });
  assert.match(help.text, /\n +--from-file <path> +/);
  assert.ok((await readFile(new URL('../README.md', import.meta.url), 'utf8')).includes('| `cloudploy env set [KEY=VALUE...] [--from-file <path>] [--secret]` |'));
});
