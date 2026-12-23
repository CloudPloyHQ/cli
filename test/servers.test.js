import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { main } from '../src/cli.js';
import { EXPLAIN } from '../src/errors.js';
import { startMock, TOKEN } from './mock-server.js';
import { run, sink } from './helpers.js';

let mock;
let env;
before(async () => {
  mock = await startMock();
  env = { CLOUDPLOY_API: mock.url, CLOUDPLOY_TOKEN: TOKEN, CLOUDPLOY_CONFIG_DIR: await mkdtemp(join(tmpdir(), 'cloudploy-cfg-')) };
});
after(() => mock.close());

const server = (id, name, over = {}) => ({
  id,
  name,
  hostname: `${name}.example.com`,
  provider: 'aws',
  region: 'us-east-2',
  instance_type: 't4g.small',
  status: 'running',
  ip_address: `203.0.113.${id}`,
  ipv6_address: null,
  created_at: '2026-12-09T13:00:00Z',
  provisioned_at: '2026-12-09T13:05:00Z',
  ...over,
});

test('servers: the team\'s servers with brain\'s fields, every page, no linked folder', async () => {
  let r = await run(['servers'], { env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, [{ ok: true, servers: [] }]);
  const empty = sink(true);
  assert.equal(await main(['servers'], { env, stdout: empty, stderr: sink(true) }), 0);
  assert.equal(empty.text, 'No servers. Add one on the Servers page of the console, or deploy to CloudPloy Cloud with `cloudploy up`.\n');

  mock.state.servers = [server(7, 'box'), server(8, 'spare', { provider: null, region: null, instance_type: null, status: 'stopped', ip_address: null })];
  mock.state.pageSize = 1;
  r = await run(['servers', 'ls'], { env });
  mock.state.pageSize = 100;
  assert.equal(r.json.length, 1);
  assert.deepEqual(r.last.servers, mock.state.servers);
  assert.deepEqual(mock.state.requests.slice(-2).map((q) => q.path + q.query), ['/v1/servers?limit=100', '/v1/servers?limit=100&cursor=1']);

  const out = sink(true);
  assert.equal(await main(['servers'], { env, stdout: out, stderr: sink(true) }), 0);
  assert.deepEqual(out.text.trimEnd().split('\n'), [
    '7  box    running  aws us-east-2  t4g.small  203.0.113.7',
    '8  spare  stopped',
  ]);
});

test('servers: usage, a bad token, help and README', async () => {
  const sent = mock.state.requests.length;
  for (const args of [['add'], ['ls', 'x']]) {
    const bad = await run(['servers', ...args], { env });
    assert.equal(bad.code, 2, args.join(' '));
    assert.equal(bad.last.error.code, 'usage');
  }
  assert.equal(mock.state.requests.length, sent);
  assert.equal((await run(['servers'], { env: { ...env, CLOUDPLOY_TOKEN: 'cp_wrong' } })).last.error.code, 'invalid_token');
  assert.match(EXPLAIN.server_not_found, /`cloudploy servers`/);
  const help = sink(true);
  await main(['--help'], { env: {}, stdout: help, stderr: sink(true) });
  assert.match(help.text, /\n  servers +The team's servers and their ids/);
  assert.ok((await readFile(new URL('../README.md', import.meta.url), 'utf8')).includes('| `cloudploy servers` |'));
});
