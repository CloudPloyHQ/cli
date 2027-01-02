import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, open, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { main } from '../src/cli.js';
import { EXPLAIN } from '../src/errors.js';
import { startMock, TOKEN } from './mock-server.js';
import { run, sink } from './helpers.js';

const CHUNK = 64 * 1024;
const DUMP = Buffer.alloc(10 * CHUNK, 'PGDMP dump ');
const TENTHS = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];

let mock;
let env;
let cwd;
before(async () => {
  mock = await startMock();
  cwd = await realpath(await mkdtemp(join(tmpdir(), 'cloudploy-cfg-')));
  env = { CLOUDPLOY_API: mock.url, CLOUDPLOY_TOKEN: TOKEN, CLOUDPLOY_CONFIG_DIR: cwd };
  await writeFile(join(cwd, 'dump.sql.gz'), DUMP);
  await writeFile(join(cwd, 'empty.sql'), '');
  const big = await open(join(cwd, 'big.dump'), 'w');
  await big.truncate(5 * 1024 ** 3 + 1);
  await big.close();
});
after(() => mock.close());

const database = (public_id, name, kind = 'postgres', status = 'running') => {
  const d = { public_id, name, kind, version: '17', status, operation: null, server_name: 'CloudPloy Cloud', last_error: null, links: [] };
  mock.state.databases.set(public_id, d);
  return d;
};
const posts = () => mock.state.requests.filter((q) => q.method !== 'GET').map((q) => `${q.method} ${q.path.replace(/[0-9a-f-]{36}/, '{id}')}`);
const imported = (...args) => run(['db', 'import', ...args], { cwd, env });

test('db import: uploads the dump with progress, starts the import and waits for it', async () => {
  const d = database('ab12cd34', 'main');
  const from = mock.state.requests.length;
  const r = await imported('main', 'dump.sql.gz', '--confirm', 'main');
  assert.equal(r.code, 0, r.stdout + r.stderr);

  assert.deepEqual(mock.state.importBodies.at(-1), { size: DUMP.length });
  const put = mock.state.puts.at(-1);
  assert.equal(put.size, DUMP.length);
  assert.deepEqual(put.extraHeaders, [], 'the signature covers host and content-length only');
  assert.ok(mock.state.uploads.get(put.id).body.equals(DUMP));
  assert.deepEqual(mock.state.restoreBodies.at(-1), { confirm_name: 'main' });
  const sent = mock.state.requests.slice(from);
  assert.deepEqual(posts().slice(-3), ['POST /v1/databases/ab12cd34/imports', 'PUT /s3/{id}', 'POST /v1/databases/ab12cd34/imports/{id}/restore']);
  assert.equal(sent.findLast((x) => x.method === 'POST').path, `/v1/databases/ab12cd34/imports/${put.id}/restore`);
  for (const q of sent.filter((x) => x.method === 'POST')) assert.match(q.headers['idempotency-key'], /^[0-9a-f-]{36}$/);
  assert.deepEqual(sent.slice(-2).map((x) => `${x.method} ${x.path}`), ['GET /v1/databases/ab12cd34', 'GET /v1/databases/ab12cd34'], 'read until the restore is over');

  const logs = r.json.slice(0, -1);
  assert.deepEqual(logs, TENTHS.map((percent) => ({ type: 'log', line: `Uploaded ${percent}%`, percent })));
  assert.deepEqual(r.last, { ok: true, database: { ...d, status: 'running', operation: null, last_error: null }, import: put.id, size: DUMP.length });
  assert.equal(d.status, 'running');
});

test('db import: what a person reads, by id and with a path', async () => {
  database('ab12cd34', 'main');
  const out = sink(true);
  const err = sink(true);
  assert.equal(await main(['db', 'import', 'ab12cd34', join(cwd, 'dump.sql.gz'), '--confirm', 'main'], { env, cwd: tmpdir(), stdout: out, stderr: err, pollMs: 5 }), 0);
  assert.deepEqual(err.text.split('\n'), [
    'Uploading dump.sql.gz (640 KB) for main...',
    ...TENTHS.map((p) => `Uploaded ${p}%`),
    'Import started. The data as it is now is backed up first and put back if the import fails. Linked apps lose their connection while it runs.',
    '',
  ]);
  assert.equal(out.text, 'Imported dump.sql.gz into main.\n');
});

test('db import --detach returns once the import is started; --timeout stops waiting and leaves it running', async () => {
  const d = database('ab12cd34', 'main');
  let r = await imported('main', 'dump.sql.gz', '--confirm', 'main', '--detach');
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const next = '`cloudploy db ls --json` shows its status, and last_error if the import failed.';
  assert.deepEqual(r.last, { ok: true, database: { ...d, status: 'restoring', operation: 'restore' }, import: mock.state.puts.at(-1).id, size: DUMP.length, next });
  assert.equal(mock.state.requests.at(-1).method, 'POST', 'nothing is read after the start');

  r = await imported('main', 'dump.sql.gz', '--confirm', 'main');
  assert.equal(r.code, 1);
  assert.equal(r.last.error.code, 'database_not_running');
  assert.equal(mock.state.requests.at(-1).method, 'GET', 'refused before anything is uploaded');

  Object.assign(d, { status: 'running', operation: null });
  mock.state.importReads = 1000;
  r = await imported('main', 'dump.sql.gz', '--confirm', 'main', '--timeout', '1');
  mock.state.importReads = 2;
  assert.equal(r.code, 1);
  assert.equal(r.last.error.code, 'import_timeout');
  assert.equal(r.last.error.message, 'The import is still running after 1 s. It was not stopped. `cloudploy db ls --json` shows its status, and last_error if the import failed.');
  assert.equal(r.last.error.details.database.operation, 'restore');
  assert.equal(r.last.error.details.import, mock.state.puts.at(-1).id);
});

test('db import: a dump the database refuses fails with brain\'s own sentence, exit 1', async () => {
  const d = database('ab12cd34', 'main');
  const why = 'The uploaded file is not a dump this database can import: a pg_dump custom or plain SQL file for Postgres, a mysqldump SQL file for MySQL, as it is or gzipped. Nothing was changed.';
  mock.state.importError = why;
  const r = await imported('main', 'dump.sql.gz', '--confirm', 'main');
  mock.state.importError = null;
  assert.equal(r.code, 1);
  assert.deepEqual(r.last, { ok: false, error: { code: 'import_failed', message: why, details: { database: { ...d, last_error: why }, import: mock.state.puts.at(-1).id } } });
});

test('db import: refused before anything is uploaded', async () => {
  database('ab12cd34', 'main');
  database('cafe0001', 'cache', 'redis');
  database('cafe0002', 'asleep', 'mysql', 'stopped');
  const puts = mock.state.puts.length;
  const before = mock.state.requests.filter((q) => q.method !== 'GET').length;

  let r = await imported('main', 'dump.sql.gz', '--confirm', 'Main');
  assert.equal(r.code, 1);
  assert.equal(r.last.error.code, 'confirm_name_required');
  assert.equal(r.last.error.message, 'Pass the database\'s exact name: --confirm main.');
  r = await imported('asleep', 'dump.sql.gz', '--confirm', 'asleep');
  assert.equal(r.last.error.code, 'database_not_running');
  assert.equal(r.last.error.message, EXPLAIN.database_not_running);
  r = await imported('nope', 'dump.sql.gz', '--confirm', 'nope');
  assert.equal(r.last.error.message, 'No database "nope" on this team. `cloudploy db ls` lists them.');
  r = await imported('main', 'big.dump', '--confirm', 'main');
  assert.equal(r.code, 1);
  assert.deepEqual(r.last.error, { code: 'import_too_large', message: 'A dump is at most 5 GB. Compress it with gzip, or load a larger one with your own database client.' });
  assert.equal(mock.state.requests.filter((q) => q.method !== 'GET').length, before, 'none of these sent a change');

  r = await imported('cache', 'dump.sql.gz', '--confirm', 'cache');
  assert.equal(r.code, 1);
  assert.deepEqual(r.last.error, { code: 'import_not_supported', message: 'Only Postgres and MySQL databases can import a dump.', status: 422 });
  mock.state.importsOff = 'database_import_not_enabled';
  r = await imported('main', 'dump.sql.gz', '--confirm', 'main');
  assert.deepEqual(r.last.error, { code: 'database_import_not_enabled', message: 'Importing a dump is not available for this team yet. The console says more.', status: 409 });
  mock.state.importsOff = 'uploads_unavailable';
  r = await imported('main', 'dump.sql.gz', '--confirm', 'main');
  assert.deepEqual(r.last.error, { code: 'uploads_unavailable', message: 'CloudPloy cannot take uploads right now. Try again in a few minutes.', status: 503 });
  mock.state.importsOff = 'rate_limited';
  r = await imported('main', 'dump.sql.gz', '--confirm', 'main');
  assert.deepEqual(r.last.error, { code: 'rate_limited', message: 'Too many requests. Try again in 3600 s.', status: 429 });
  mock.state.importsOff = null;
  assert.equal(mock.state.puts.length, puts);
});

test('db import: a dropped upload starts again, its progress too, and the whole dump arrives', async () => {
  database('ab12cd34', 'main');
  mock.state.putFaults = ['drop'];
  const r = await imported('main', 'dump.sql.gz', '--confirm', 'main');
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(mock.state.uploads.get(mock.state.puts.at(-1).id).body.equals(DUMP));
  const percents = r.json.filter((l) => l.percent !== undefined).map((l) => l.percent);
  assert.deepEqual(percents.slice(-TENTHS.length), TENTHS);
  assert.equal(Math.max(...percents), 100);
  assert.match(r.stderr, /^warning: Sending the dump failed \(\w+\)\. Sending it again from the start \(try 2 of 3\)\.\n$/);
});

test('db import: an upload storage refuses, or one that is gone at the restore, changes nothing', async () => {
  const d = database('ab12cd34', 'main');
  mock.state.importPutSize = 1;
  let r = await imported('main', 'dump.sql.gz', '--confirm', 'main');
  mock.state.importPutSize = null;
  assert.equal(r.code, 1);
  assert.deepEqual(r.last.error, { code: 'upload_failed', message: 'Storage refused the dump (403 SignatureDoesNotMatch). Run `cloudploy db import` again.', status: 403 });
  assert.equal(d.operation, null);

  mock.state.importGone = true;
  r = await imported('main', 'dump.sql.gz', '--confirm', 'main');
  mock.state.importGone = false;
  assert.deepEqual(r.last.error, { code: 'import_not_found', message: 'That upload is gone: nothing was uploaded for it, or it is older than 7 days. Run `cloudploy db import` again.', status: 404 });
  assert.equal(d.operation, null);

  const up = await run(['up', '--name', 'site', '--detach'], { cwd: await mkdtemp(join(tmpdir(), 'cloudploy-up-')), env });
  assert.equal(up.code, 0, 'an app upload still goes through the same PUT');
});

test('db import: usage errors send nothing; help and README', async () => {
  const before = mock.state.requests.length;
  for (const args of [
    [], ['main'], ['main', 'dump.sql.gz'], ['main', 'dump.sql.gz', 'more', '--confirm', 'main'], ['main', 'dump.sql.gz', '--confirm', ''],
    ['main', 'missing.sql', '--confirm', 'main'], ['main', '.', '--confirm', 'main'], ['main', 'empty.sql', '--confirm', 'main'],
    ['main', 'dump.sql.gz', '--confirm', 'main', '--timeout', '0'], ['main', 'dump.sql.gz', '--confirm', 'main', '--timeout', '5', '--detach'],
    ['main', 'dump.sql.gz', '--confirm', 'main', '--unlink'], ['main', 'dump.sql.gz', '--confirm', 'main', '--kind', 'postgres'],
  ]) {
    const bad = await imported(...args);
    assert.equal(bad.code, 2, args.join(' '));
    assert.equal(bad.last.error.code, 'usage', args.join(' '));
  }
  for (const args of [['ls', '--detach'], ['backups', 'restore', 'main', '100', '--confirm', 'main', '--timeout', '5'], ['delete', 'main', '--confirm', 'main', '--detach']]) {
    const bad = await run(['db', ...args], { cwd, env });
    assert.equal(bad.code, 2, args.join(' '));
  }
  assert.equal(mock.state.requests.length, before);
  assert.equal((await imported('main', 'dump.sql.gz')).last.error.message, 'An import replaces the database\'s data with the dump. Pass --confirm <the database\'s name> to go ahead.');
  assert.equal((await imported('main', 'empty.sql', '--confirm', 'main')).last.error.message, `${join(cwd, 'empty.sql')} is empty. Pick the dump file.`);
  assert.equal((await imported('main', 'missing.sql', '--confirm', 'main')).last.error.message, `${join(cwd, 'missing.sql')} is not a file.`);

  const out = sink(true);
  await main(['--help'], { env: {}, stdout: out, stderr: sink(true) });
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(out.text, /\n  db import <database> <file>\n +Replace the database's data with a dump file/);
  for (const words of ['pg_dump', 'mysqldump', 'gzipped', 'at most 5 GB', 'Return once the import is started', 'The import keeps running', "twice the file's size free on its disk"]) assert.ok(out.text.includes(words), words);
  const row = readme.split('\n').find((l) => l.startsWith('| `cloudploy db import <database> <file> --confirm <name> [-d, --detach] [--timeout s]` |'));
  for (const words of ['pg_dump', 'mysqldump', '5 GB', '50 GB', '`import_failed`', '`import_timeout`', '10 imports an hour', "twice the file's size free on its disk, plus up to 2 GB"]) assert.ok(row.includes(words), words);
  assert.match(readme.split('## Exit codes')[1], /`import_failed`, `import_timeout`/);
});
