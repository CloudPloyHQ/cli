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
before(async () => {
  mock = await startMock();
  env = { CLOUDPLOY_API: mock.url, CLOUDPLOY_TOKEN: TOKEN, CLOUDPLOY_CONFIG_DIR: await mkdtemp(join(tmpdir(), 'cloudploy-cfg-')) };
});
after(() => mock.close());

const docs = async () => {
  const out = sink(true);
  await main(['--help'], { env: {}, stdout: out, stderr: sink(true) });
  return { help: out.text, readme: await readFile(new URL('../README.md', import.meta.url), 'utf8') };
};

const database = (public_id, name, over = {}) => ({
  id: 1,
  public_id,
  name,
  kind: 'postgres',
  version: '17',
  status: 'running',
  operation: null,
  memory_mb: 512,
  target: 'cloud',
  server_id: null,
  server_name: 'CloudPloy Cloud',
  cloud: true,
  host: `db-${public_id}`,
  port: 5432,
  links: [],
  created_at: '2026-12-09T13:00:00Z',
  ...over,
});

test('db ls: the team\'s databases, with no linked folder', async () => {
  let r = await run(['db', 'ls'], { env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, [{ ok: true, databases: [] }]);
  const empty = sink(true);
  assert.equal(await main(['db', 'ls'], { env, stdout: empty, stderr: sink(true) }), 0);
  assert.equal(empty.text, 'No databases. Create one in the CloudPloy console.\n');

  mock.state.databases.set('ab12cd34', database('ab12cd34', 'main'));
  mock.state.databases.set('ee55ff66', database('ee55ff66', 'cache', { kind: 'redis', version: '8', target: 'server', server_id: 7, server_name: 'box', cloud: false, status: 'stopped' }));
  r = await run(['db', 'list'], { cwd: await tree({ 'a.txt': 'a' }), env });
  assert.equal(r.json.length, 1);
  assert.deepEqual(r.last.databases, [...mock.state.databases.values()]);
  assert.equal(mock.state.requests.at(-1).path, '/v1/databases');

  const out = sink(true);
  assert.equal(await main(['db', 'ls'], { env, stdout: out, stderr: sink(true) }), 0);
  assert.deepEqual(out.text.trimEnd().split('\n'), [
    'main   postgres 17  running  CloudPloy Cloud  ab12cd34',
    'cache  redis 8      stopped  box              ee55ff66',
  ]);
});

test('db link: links the app to a database by id or name; the next deploy gets the URL', async () => {
  const dir = await tree({ 'index.html': 'hi' });
  assert.equal((await run(['db', 'link', 'main'], { cwd: dir, env })).last.error.code, 'not_linked');
  const up = await run(['up', '--name', 'shop', '--detach'], { cwd: dir, env });
  const uuid = up.last.app.uuid;

  let r = await run(['db', 'link', 'Main'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.length, 1);
  assert.deepEqual(mock.state.linkBodies.at(-1), { app: uuid });
  assert.equal(mock.state.requests.filter((q) => q.method === 'POST').at(-1).path, '/v1/databases/ab12cd34/links');
  assert.equal(r.last.app, uuid);
  assert.equal(r.last.database.public_id, 'ab12cd34');
  assert.equal(r.last.var_name, 'DATABASE_URL');
  assert.deepEqual(r.last.database.links, [{ app_uuid: uuid, app_name: 'shop', var_name: 'DATABASE_URL' }]);
  assert.equal(r.last.next, 'Run `cloudploy redeploy` to apply: the next deploy adds the variables and joins the database\'s network.');

  r = await run(['db', 'link', 'ab12cd34'], { cwd: dir, env });
  assert.equal(r.code, 1);
  assert.equal(r.last.error.code, 'already_linked');
  assert.equal(r.last.error.status, 409);

  const other = await tree({ 'a.txt': 'a' });
  const out = sink(true);
  const up2 = await run(['up', '--name', 'worker', '--detach'], { cwd: other, env });
  r = await run(['db', 'link', 'main', '--var', '1BAD'], { cwd: other, env });
  assert.equal(r.last.error.code, 'invalid_var_name');
  assert.equal(await main(['db', 'link', 'ab12cd34', '--var', 'PRIMARY_URL'], { env, cwd: other, stdout: out, stderr: sink(true) }), 0);
  assert.deepEqual(mock.state.linkBodies.at(-1), { app: up2.last.app.uuid, var_name: 'PRIMARY_URL' });
  assert.equal(out.text, 'Linked the app to main (postgres); its URL comes in PRIMARY_URL. Run `cloudploy redeploy` to apply.\n');

  r = await run(['db', 'link', 'cache', '--app', uuid], { cwd: other, env });
  assert.equal(r.last.error.code, 'different_server');
  assert.equal(r.last.error.status, 422);
  r = await run(['db', 'link', 'main', '--app', '00000000-0000-4000-8000-000000000000'], { cwd: other, env });
  assert.equal(r.last.error.code, 'app_not_found');
});

test('db link: an unknown or ambiguous database is refused before anything is changed', async () => {
  const dir = await tree({ 'index.html': 'hi' });
  await run(['up', '--name', 'pick', '--detach'], { cwd: dir, env });
  mock.state.databases.set('0a0a0a0a', database('0a0a0a0a', 'MAIN'));
  const links = mock.state.linkBodies.length;
  let r = await run(['db', 'link', 'nope'], { cwd: dir, env });
  assert.equal(r.code, 1);
  assert.equal(r.last.error.code, 'not_found');
  assert.equal(r.last.error.message, 'No database "nope" on this team. `cloudploy db ls` lists them.');
  r = await run(['db', 'link', 'main'], { cwd: dir, env });
  assert.equal(r.code, 1);
  assert.equal(r.last.error.code, 'ambiguous_database');
  assert.equal(r.last.error.message, '2 databases are named "main". Pass the id: ab12cd34, 0a0a0a0a.');
  assert.equal(mock.state.linkBodies.length, links);
  r = await run(['db', 'link', '0a0a0a0a'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.last.database.public_id, '0a0a0a0a');
});

test('db: usage errors send nothing; help and README', async () => {
  const dir = await tree({ 'a.txt': 'a' });
  const before = mock.state.requests.length;
  for (const args of [[], ['show'], ['ls', 'main'], ['link'], ['link', 'a', 'b'], ['ls', '--var', 'X']]) {
    const bad = await run(['db', ...args], { cwd: dir, env });
    assert.equal(bad.code, 2, args.join(' '));
    assert.equal(bad.last.error.code, 'usage', args.join(' '));
  }
  assert.equal(mock.state.requests.length, before);
  const off = await run(['db', 'ls'], { cwd: dir, env: { ...env, CLOUDPLOY_TOKEN: 'cp_wrong' } });
  assert.equal(off.last.error.code, 'invalid_token');
  const { help, readme } = await docs();
  assert.match(help, /\n  db ls +The team's databases\./);
  assert.match(help, /\n  db link <database> +/);
  assert.ok(help.includes('--var <NAME>'));
  assert.ok(readme.includes('| `cloudploy db ls` |'));
  assert.ok(readme.includes('| `cloudploy db link <database> [--var NAME]` |'));
});
