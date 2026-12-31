import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startMock, TOKEN } from './mock-server.js';
import { run, tree } from './helpers.js';

let mock;
let env;
before(async () => {
  mock = await startMock();
  env = { CLOUDPLOY_API: mock.url, CLOUDPLOY_TOKEN: TOKEN, CLOUDPLOY_CONFIG_DIR: await mkdtemp(join(tmpdir(), 'cloudploy-cfg-')) };
});
after(() => mock.close());

const project = () =>
  tree({
    '.gitignore': 'node_modules/\n.env\n',
    '.cloudployignore': 'docs/\n',
    'package.json': '{"name":"shop","scripts":{"start":"node index.js"}}',
    'index.js': 'require("http").createServer((q,s)=>s.end("hi")).listen(process.env.PORT)\n',
    'node_modules/dep/index.js': 'x',
    'docs/guide.md': '# guide',
    '.env': 'SECRET=1',
    '.git/HEAD': 'ref: refs/heads/main',
  });

test('up: creates and links a Cloud app, uploads with the signed Content-Length, streams the log', async () => {
  const dir = await project();
  const r = await run(['up', '--name', 'shop'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);

  const logs = r.json.filter((o) => o.type === 'log');
  assert.deepEqual(logs.map((l) => l.line), ['Folder upload: 5 entries', 'Building image', 'Live']);
  assert.equal(r.last.ok, true);
  assert.equal(r.last.created, true);
  assert.equal(r.last.deployment.status, 'success');
  assert.equal(r.last.app.name, 'shop');
  assert.match(r.last.app.url, /^https:\/\/shop-abc123\.cloudploy\.app$/);
  assert.match(r.last.console_url, /\/t\/test-team\/apps\//);
  assert.ok(!r.stdout.includes(TOKEN) && !r.stderr.includes(TOKEN));

  const create = mock.state.requests.find((q) => q.method === 'POST' && q.path === '/v1/apps');
  assert.ok(create);
  const link = JSON.parse(await readFile(join(dir, '.cloudploy.json'), 'utf8'));
  assert.equal(link.app, r.last.app.uuid);
  assert.equal(link.team, 'test-team');

  assert.equal(mock.state.puts.length, 1);
  assert.equal(mock.state.puts[0].size, r.last.upload.size);
  assert.deepEqual(mock.state.puts[0].extraHeaders, []);
  const put = mock.state.requests.find((q) => q.method === 'PUT');
  assert.equal(put.headers.authorization, undefined, 'the token never goes to storage');

  const dep = [...mock.state.deployments.values()][0];
  assert.deepEqual(dep.entries.map((e) => e.path).sort(), ['.cloudploy.json', '.cloudployignore', '.gitignore', 'index.js', 'package.json']);
});

test('up again: reuses the link, no second app', async () => {
  const dir = await project();
  const first = await run(['up'], { cwd: dir, env });
  assert.equal(first.code, 0);
  const apps = mock.state.apps.size;
  const second = await run(['up', '--detach'], { cwd: dir, env });
  assert.equal(second.code, 0, second.stdout + second.stderr);
  assert.equal(second.last.created, false);
  assert.equal(second.last.app.uuid, first.last.app.uuid);
  assert.equal(second.last.deployment.status, 'queued');
  assert.equal(second.json.filter((o) => o.type === 'log').length, 0);
  assert.equal(mock.state.apps.size, apps);
});

test('a failed deploy exits 1 with deploy_failed and the deployment', async () => {
  const dir = await project();
  mock.state.failNext = true;
  const r = await run(['up'], { cwd: dir, env });
  assert.equal(r.code, 1);
  assert.equal(r.last.ok, false);
  assert.equal(r.last.error.code, 'deploy_failed');
  assert.equal(r.last.error.details.deployment.status, 'failed');
  assert.ok(r.json.some((o) => o.type === 'log' && o.line === 'error: build failed'));
});

test('spend_cap_reached and uploads_unavailable pass through', async () => {
  const dir = await project();
  mock.state.uploadError = 'spend_cap_reached';
  let r = await run(['up'], { cwd: dir, env });
  assert.equal(r.code, 1);
  assert.equal(r.last.error.code, 'spend_cap_reached');
  assert.equal(r.last.error.status, 409);
  assert.match(r.last.error.message, /spend limit/);
  mock.state.uploadError = 'uploads_unavailable';
  r = await run(['up'], { cwd: dir, env });
  assert.equal(r.last.error.code, 'uploads_unavailable');
  assert.equal(r.last.error.status, 503);
});

test('up --server makes the app on a server; a bad id is brain\'s server_not_found', async () => {
  const dir = await project();
  let r = await run(['up', '--server', '9', '--name', 'api'], { cwd: dir, env });
  assert.equal(r.last.error.code, 'server_not_found');
  r = await run(['up', '--server', '7', '--name', 'api', '--detach'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(mock.state.apps.get(r.last.app.uuid).server_id, 7);
  r = await run(['up', '--cloud', '--server', '7'], { cwd: dir, env });
  assert.equal(r.code, 2);
});

test('up --dry-run lists the upload without a token', async () => {
  const dir = await project();
  const r = await run(['up', '--dry-run'], { cwd: dir, env: { CLOUDPLOY_CONFIG_DIR: env.CLOUDPLOY_CONFIG_DIR } });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.last.paths.sort(), ['.cloudployignore', '.gitignore', 'index.js', 'package.json'].sort());
});

test('up and up --dry-run say once that node_modules is left out and how to include it', async () => {
  const files = { 'package.json': '{"dependencies":{"dep":"1"}}', 'yarn.lock': '', 'index.js': 'x', 'node_modules/dep/i.js': 'x' };
  const line = 'warning: left out node_modules: CloudPloy installs the packages from your lockfile. To upload the folder too, add the line !node_modules to .cloudployignore\n';
  const dir = await tree(files);
  let r = await run(['up', '--dry-run'], { cwd: dir, env });
  assert.equal(r.stderr, line);
  assert.deepEqual(r.last.paths, ['index.js', 'package.json', 'yarn.lock']);
  assert.equal(r.last.skipped[0].path, 'node_modules');
  r = await run(['up', '--name', 'lean', '--detach'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.stderr, line);
  assert.equal(r.last.upload.files, 4);
  r = await run(['up', '--dry-run'], { cwd: await tree({ ...files, '.cloudployignore': '!node_modules\n' }), env });
  assert.equal(r.stderr, '');
  assert.ok(r.last.paths.includes('node_modules/dep/i.js'));
});

test('link, status, logs, env and open on a linked folder', async () => {
  const made = await run(['up', '--detach', '--name', 'linked'], { cwd: await project(), env });
  const uuid = made.last.app.uuid;
  const dir = await tree({ 'README.md': 'x' });

  let r = await run(['link', 'linked'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.last.app.uuid, uuid);
  assert.equal((await run(['link'], { cwd: dir, env })).last.error.code, 'usage');

  r = await run(['status'], { cwd: dir, env });
  assert.equal(r.last.app.uuid, uuid);
  assert.equal(r.last.latest_deployment.status, 'queued');

  r = await run(['logs', '--build'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(r.json.some((o) => o.type === 'log' && o.line === 'Building image'));

  r = await run(['logs'], { cwd: dir, env });
  assert.deepEqual(r.json[0], { type: 'log', at: '2026-12-09T13:01:00Z', line: 'listening on :8080' });

  r = await run(['env', 'set', 'A=1', 'DB_URL=${{db.DATABASE_URL}}', 'S=x=y', '--secret'], { cwd: dir, env });
  assert.deepEqual(r.last.created, ['A', 'DB_URL', 'S']);
  assert.equal(mock.state.env.get(uuid).get('S').value, 'x=y');
  assert.equal(mock.state.env.get(uuid).get('DB_URL').value, '${{db.DATABASE_URL}}');
  r = await run(['env', 'set', '1BAD=x'], { cwd: dir, env });
  assert.equal(r.last.error.code, 'invalid_variables');
  assert.match(r.last.error.message, /#1: keys are/);
  r = await run(['env', 'unset', 'A'], { cwd: dir, env });
  assert.deepEqual(r.last.removed, ['A']);
  r = await run(['env', 'list'], { cwd: dir, env });
  assert.deepEqual(r.last.variables.map((v) => v.key), ['DB_URL', 'S']);
  assert.ok(r.last.variables.every((v) => v.secret && !('value' in v)));

  r = await run(['open'], { cwd: dir, env });
  assert.equal(r.last.opened, false);
  assert.match(r.last.url, /^https:\/\//);
  r = await run(['open', '--console'], { cwd: dir, env });
  assert.match(r.last.url, new RegExp(`/t/test-team/apps/${uuid}$`));
});

test('redeploy: the last uploaded folder again, nothing uploaded; upload_required once it is gone', async () => {
  const dir = await project();
  let r = await run(['redeploy'], { cwd: dir, env });
  assert.equal(r.code, 1);
  assert.equal(r.last.error.code, 'not_linked');

  const first = await run(['up', '--name', 'again'], { cwd: dir, env });
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const uuid = first.last.app.uuid;
  const puts = mock.state.puts.length;
  r = await run(['redeploy'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(mock.state.puts.length, puts, 'nothing uploaded');
  assert.deepEqual(r.last.source, { upload_id: first.last.upload.id });
  assert.equal(r.last.deployment.status, 'success');
  assert.ok(r.json.some((o) => o.type === 'log' && o.line === 'Live'));
  const post = mock.state.requests.filter((q) => q.method === 'POST' && q.path === `/v1/apps/${uuid}/deploy`).at(-1);
  assert.equal(post.headers['content-type'], undefined, 'no body');

  r = await run(['redeploy', '--detach', '--app', uuid], { cwd: await tree({ 'a.txt': 'a' }), env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.last.deployment.status, 'queued');
  assert.equal(r.json.filter((o) => o.type === 'log').length, 0);
  assert.equal((await run(['redeploy', 'x'], { cwd: dir, env })).code, 2);

  mock.state.uploads.get(first.last.upload.id).expired = true;
  r = await run(['redeploy'], { cwd: dir, env });
  assert.equal(r.code, 1);
  assert.equal(r.last.error.code, 'upload_required');
  assert.equal(r.last.error.status, 422);
  assert.match(r.last.error.message, /cloudploy up/);
});

test('a new app while folder uploads are off is uploads_unavailable', async () => {
  mock.state.uploadsOff = true;
  try {
    const r = await run(['up', '--name', 'off'], { cwd: await project(), env });
    assert.equal(r.code, 1);
    assert.equal(r.last.error.code, 'uploads_unavailable');
    assert.equal(r.last.error.status, 503);
  } finally {
    mock.state.uploadsOff = false;
  }
});

test('a folder linked to another team is refused before anything is uploaded', async () => {
  const dir = await tree({ '.cloudploy.json': '{"app":"00000000-0000-0000-0000-000000000000","team":"other"}', 'a.txt': 'a' });
  const puts = mock.state.puts.length;
  const r = await run(['up'], { cwd: dir, env });
  assert.equal(r.last.error.code, 'team_mismatch');
  assert.equal(mock.state.puts.length, puts);
});

test('up --image: makes an image app named after the image, uploads nothing; again switches the image', async () => {
  const dir = await tree({ 'README.md': '# nothing to upload' });
  const puts = mock.state.puts.length;
  const r = await run(['up', '--image', 'traefik/whoami:v1.10', '--port', '8080'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.last.created, true);
  assert.equal(r.last.image, 'traefik/whoami:v1.10');
  assert.equal(r.last.deployment.status, 'success');
  assert.equal(r.last.app.name, 'whoami');
  const made = mock.state.apps.get(r.last.app.uuid);
  assert.equal(made.image, 'traefik/whoami:v1.10');
  assert.equal(made.port, 8080);
  assert.equal(mock.state.puts.length, puts, 'nothing uploaded');

  const again = await run(['up', '--image', 'traefik/whoami:v1.11', '--detach'], { cwd: dir, env });
  assert.equal(again.code, 0, again.stdout + again.stderr);
  assert.equal(again.last.created, false);
  assert.equal(mock.state.apps.get(r.last.app.uuid).image, 'traefik/whoami:v1.11');

  const bad = await run(['up', '--image', 'x', '--port', 'abc'], { cwd: dir, env });
  assert.equal(bad.code, 2);
  const lone = await run(['up', '--port', '80'], { cwd: dir, env });
  assert.equal(lone.code, 2);
});
