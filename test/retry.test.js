import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EXPLAIN } from '../src/errors.js';
import { startMock, TOKEN } from './mock-server.js';
import { putFile } from '../src/api.js';
import { run, tree } from './helpers.js';

let mock;
let env;
before(async () => {
  mock = await startMock();
  env = { CLOUDPLOY_API: mock.url, CLOUDPLOY_TOKEN: TOKEN, CLOUDPLOY_CONFIG_DIR: await mkdtemp(join(tmpdir(), 'cloudploy-cfg-')) };
});
after(() => mock.close());
beforeEach(() => {
  mock.state.requests.length = 0;
});

const posts = (path) => mock.state.requests.filter((q) => q.method === 'POST' && path.test(q.path));
const key = (q) => q.headers['idempotency-key'];

test('every POST carries its own Idempotency-Key; reads carry none', async () => {
  const dir = await tree({ 'index.html': '<h1>hi</h1>' });
  const r = await run(['up', '--name', 'keys'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const sent = mock.state.requests.filter((q) => q.method === 'POST');
  assert.deepEqual(sent.map((q) => q.path.replace(/[0-9a-f-]{36}/, ':uuid')), ['/v1/apps', '/v1/apps/:uuid/uploads', '/v1/apps/:uuid/deploy']);
  for (const q of sent) assert.match(key(q), /^[\x21-\x7e]{16,255}$/);
  assert.equal(new Set(sent.map(key)).size, 3);
  for (const q of mock.state.requests.filter((q) => q.method !== 'POST')) assert.equal(key(q), undefined);
});

test('the answer to create is lost: the retry sends the same key and no second app is made', async () => {
  const dir = await tree({ 'index.html': '<h1>hi</h1>' });
  const before = mock.state.apps.size;
  mock.state.dropAnswer = /^\/v1\/apps$/;
  const r = await run(['up', '--name', 'once'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(mock.state.apps.size, before + 1);
  const creates = posts(/^\/v1\/apps$/);
  assert.equal(creates.length, 2);
  assert.equal(key(creates[0]), key(creates[1]));
  assert.equal(r.last.created, true);
  assert.equal(r.last.deployment.status, 'success');
});

test('the answer to deploy is lost: the retry gets the first deployment, not a second one', async () => {
  const dir = await tree({ 'index.html': '<h1>hi</h1>' });
  assert.equal((await run(['up', '--name', 'twice', '--detach'], { cwd: dir, env })).code, 0);
  const before = mock.state.deployments.size;
  mock.state.requests.length = 0;
  mock.state.dropAnswer = /\/deploy$/;
  const r = await run(['redeploy', '--detach'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(mock.state.deployments.size, before + 1);
  const deploys = posts(/\/deploy$/);
  assert.equal(deploys.length, 2);
  assert.equal(key(deploys[0]), key(deploys[1]));
  assert.equal(r.last.deployment.uuid, [...mock.state.deployments.keys()].at(-1));
});

test('the first request is still running: the CLI waits and asks again with the same key', async () => {
  const dir = await tree({ 'index.html': '<h1>hi</h1>' });
  mock.state.busyOnce = /^\/v1\/apps$/;
  const before = mock.state.apps.size;
  const r = await run(['up', '--name', 'busy', '--detach'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(mock.state.apps.size, before + 1);
  const creates = posts(/^\/v1\/apps$/);
  assert.equal(creates.length, 2);
  assert.equal(key(creates[0]), key(creates[1]));
});

test('a network that stays down ends after three tries with network_error', async () => {
  const dir = await tree({ 'index.html': '<h1>hi</h1>' });
  const before = mock.state.apps.size;
  mock.state.dropAnswer = /^\/v1\/apps$/;
  mock.state.dropForever = true;
  try {
    const r = await run(['up', '--name', 'down'], { cwd: dir, env });
    assert.equal(r.code, 1);
    assert.equal(r.last.error.code, 'network_error');
    const creates = posts(/^\/v1\/apps$/);
    assert.equal(creates.length, 3);
    assert.equal(new Set(creates.map(key)).size, 1);
    assert.equal(mock.state.apps.size, before + 1);
  } finally {
    mock.state.dropAnswer = null;
    mock.state.dropForever = false;
  }
});

test('a refusal is not retried', async () => {
  const dir = await tree({ 'index.html': '<h1>hi</h1>' });
  const r = await run(['up', '--server', '9'], { cwd: dir, env });
  assert.equal(r.last.error.code, 'server_not_found');
  assert.equal(posts(/^\/v1\/apps$/).length, 1);
});

test('the idempotency codes have sentences', () => {
  for (const code of ['invalid_idempotency_key', 'idempotency_key_reused', 'idempotency_request_in_progress', 'request_too_large']) {
    assert.match(EXPLAIN[code], /^[A-Z].*\.$/, code);
  }
});

const upload = async (name, ...faults) => {
  Object.assign(mock.state, { putFaults: faults, putTries: 0 });
  const puts = mock.state.puts.length;
  const r = await run(['up', '--name', name, '--detach'], { cwd: await tree({ 'index.html': '<h1>hi</h1>' }), env });
  return { ...r, tries: mock.state.putTries, stored: mock.state.puts.length - puts, uploads: posts(/\/uploads$/).length };
};

test('an upload the network drops is sent again from the start to the same address, and says so', async () => {
  const r = await upload('dropped', 'drop', 'drop');
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual([r.tries, r.stored, r.uploads], [3, 1, 1]);
  assert.equal(r.last.upload.size, mock.state.puts.at(-1).size);
  assert.match(r.stderr, /^warning: Sending the archive failed \(\w+\)\. Sending it again from the start \(try 2 of 3\)\.\nwarning: Sending the archive failed \(\w+\)\. Sending it again from the start \(try 3 of 3\)\.\n$/);
});

test('an upload that is dropped three times ends with upload_failed, and nothing is deployed', async () => {
  const r = await upload('gone', 'drop', 'drop', 'drop', 'drop');
  mock.state.putFaults = [];
  assert.equal(r.code, 1);
  assert.equal(r.tries, 3);
  assert.equal(r.last.error.code, 'upload_failed');
  assert.match(r.last.error.message, /^Sending the archive failed \(\w+\)\. Run `cloudploy up` again\.$/);
  assert.equal(posts(/\/deploy$/).length, 0);
});

test('storage that is down is asked again; a refusal is not', async () => {
  const busy = await upload('busy', 503, 500);
  assert.equal(busy.code, 0, busy.stdout + busy.stderr);
  assert.deepEqual([busy.tries, busy.stored], [3, 1]);
  assert.match(busy.stderr, /^warning: Storage refused the archive \(503 Fault\)\. Sending it again/);
  for (const status of [400, 403, 404]) {
    const r = await upload(`no${status}`, status);
    assert.equal(r.tries, 1);
    assert.deepEqual(r.last.error, { code: 'upload_failed', message: `Storage refused the archive (${status} Fault). Run \`cloudploy up\` again.`, status });
    assert.equal(r.stderr, '');
  }
});

test('an upload that stalled (400 RequestTimeout) is sent again', async () => {
  const r = await upload('stalled', [400, 'RequestTimeout']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual([r.tries, r.stored, r.uploads], [2, 1, 1]);
  assert.equal(r.stderr, 'warning: Storage refused the archive (400 RequestTimeout). Sending it again from the start (try 2 of 3).\n');
});

test('any other 400, and RequestTimeout with another status, fails at once', async () => {
  for (const [status, code] of [[400, 'BadDigest'], [403, 'RequestTimeout']]) {
    const r = await upload(`bad${status}`, [status, code]);
    assert.equal(r.code, 1);
    assert.equal(r.tries, 1);
    assert.deepEqual(r.last.error, { code: 'upload_failed', message: `Storage refused the archive (${status} ${code}). Run \`cloudploy up\` again.`, status });
  }
});

test('putFile: no second try once the signed address has expired, or when the file cannot be read', async () => {
  const dir = await tree({});
  await writeFile(`${dir}/f`, 'x');
  const put = (query, file = `${dir}/f`) => {
    Object.assign(mock.state, { putFaults: ['drop'], putTries: 0 });
    return putFile(`${mock.url}/s3/none?${query}`, file, 1, { retryMs: 1100 });
  };
  await assert.rejects(put('X-Amz-Expires=1'), { code: 'upload_failed', message: /^Sending the archive failed/ });
  assert.equal(mock.state.putTries, 1);
  await assert.rejects(put('X-Amz-Expires=60'), { status: 403 });
  assert.equal(mock.state.putTries, 2);
  const at = Date.now();
  await assert.rejects(put('X-Amz-Expires=60', `${dir}/missing`), { message: /ENOENT/ });
  assert.ok(Date.now() - at < 1000);
  mock.state.putFaults = [];
});
