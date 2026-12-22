import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EXPLAIN } from '../src/errors.js';
import { startMock, TOKEN } from './mock-server.js';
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
