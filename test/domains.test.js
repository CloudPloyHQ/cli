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

const say = async (args, cwd) => {
  const out = sink(true);
  const err = sink(true);
  const code = await main(args, { env, cwd, stdout: out, stderr: err });
  return { code, out: out.text, err: err.text };
};

test('domains add, ls, verify and rm on the linked app', async () => {
  const dir = await tree({ 'index.html': 'hi' });
  const unlinked = await run(['domains', 'ls'], { cwd: dir, env });
  assert.equal(unlinked.last.error.code, 'not_linked');
  const up = await run(['up', '--name', 'shop', '--detach'], { cwd: dir, env });
  const uuid = up.last.app.uuid;

  let r = await run(['domains', 'ls'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.last.app, uuid);
  assert.deepEqual(r.last.domains, []);
  assert.equal(r.last.expected_cname, 'shop-abc123.cloudploy-apps.link');

  r = await run(['domains', 'add', 'Blog.Example.com'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.length, 1);
  assert.equal(r.last.app, uuid);
  assert.equal(r.last.domain.domain, 'blog.example.com');
  assert.equal(r.last.domain.status, 'pending');
  assert.deepEqual(r.last.records, [{ type: 'CNAME', name: 'blog', value: 'shop-abc123.cloudploy-apps.link', description: 'Point the subdomain at the app.' }]);
  assert.deepEqual(r.last.domain.txt_record, { name: '_cloudploy-verify.blog.example.com', value: 'cloudploy-verify=t1' });
  assert.equal(r.last.next, 'Create the DNS records at the domain\'s DNS provider, then run `cloudploy domains verify blog.example.com`.');
  const post = mock.state.requests.filter((q) => q.method === 'POST').at(-1);
  assert.equal(post.path, `/v1/apps/${uuid}/domains`);
  assert.deepEqual(mock.state.domainBodies.at(-1), { domain: 'Blog.Example.com' });

  r = await run(['domains', 'verify', 'blog.example.com'], { cwd: dir, env });
  assert.equal(r.code, 1);
  assert.equal(r.last.error.code, 'domain_not_verified');
  assert.match(r.last.error.message, /^No CNAME record for blog\.example\.com yet\. Fix the DNS records, wait a few minutes, then run `cloudploy domains verify blog\.example\.com` again\.$/);
  assert.equal(r.last.error.details.domain_status, 'pending');
  assert.deepEqual(r.last.error.details.txt_record, { name: '_cloudploy-verify.blog.example.com', value: 'cloudploy-verify=t1' });

  mock.state.dnsOk = true;
  r = await run(['domains', 'verify', 'blog.example.com'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.last.status, 'verified');
  assert.equal(r.last.domain_status, 'active');
  assert.equal(mock.state.requests.at(-1).path, `/v1/apps/${uuid}/domains/blog.example.com/verify`);

  r = await run(['domains', 'add', 'example.com', '--primary'], { cwd: dir, env });
  assert.equal(r.code, 0);
  assert.deepEqual(mock.state.domainBodies.at(-1), { domain: 'example.com', is_primary: true });
  assert.equal(r.last.records.length, 2);

  r = await run(['domains', 'list', '--app', uuid], { cwd: await tree({ 'a.txt': 'a' }), env });
  assert.deepEqual(r.last.domains.map((d) => [d.domain, d.status, d.is_primary]), [['blog.example.com', 'active', false], ['example.com', 'pending', true]]);
  assert.deepEqual(r.last.instructions.map((i) => i.domain), ['example.com']);

  r = await run(['domains', 'rm', 'example.com'], { cwd: dir, env });
  assert.equal(r.code, 1);
  assert.equal(r.last.error.code, 'primary_domain');
  assert.equal(r.last.error.status, 422);
  r = await run(['domains', 'rm', 'blog.example.com'], { cwd: dir, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, [{ ok: true, app: uuid, domain: 'blog.example.com', cloudflare_record: 'elsewhere', message: 'Removed.' }]);
  const del = mock.state.requests.at(-1);
  assert.equal(`${del.method} ${del.path}`, `DELETE /v1/apps/${uuid}/domains/blog.example.com`);
  r = await run(['domains', 'remove', 'blog.example.com'], { cwd: dir, env });
  assert.equal(r.last.error.code, 'domain_not_found');
  assert.equal(r.last.error.status, 404);
});

test('domains: what a person reads', async () => {
  const dir = await tree({ 'index.html': 'hi' });
  await run(['up', '--name', 'site', '--detach'], { cwd: dir, env });
  mock.state.dnsOk = false;
  assert.equal((await say(['domains', 'ls'], dir)).out, 'No custom domains. Add one with `cloudploy domains add <domain>`.\n');

  const added = await say(['domains', 'add', 'site.test'], dir);
  assert.equal(added.code, 0);
  assert.equal(added.out, [
    'Added site.test (pending).',
    '  CNAME  @  site-abc123.cloudploy-apps.link',
    '  A  @  203.0.113.7',
    '  (create one of these two, not both)',
    '  TXT  _cloudploy-verify.site.test  cloudploy-verify=t1',
    'Create the DNS records at the domain\'s DNS provider, then run `cloudploy domains verify site.test`.',
    '',
  ].join('\n'));

  const failed = await say(['domains', 'verify', 'site.test'], dir);
  assert.equal(failed.code, 1);
  assert.equal(failed.out, '');
  assert.match(failed.err, /^error \[domain_not_verified\]: No CNAME record for site\.test yet\. /);

  const listed = await say(['domains', 'ls'], dir);
  assert.equal(listed.out, [
    'site.test  pending',
    '  CNAME  @  site-abc123.cloudploy-apps.link',
    '  A  @  203.0.113.7',
    '  (create one of these two, not both)',
    '  TXT  _cloudploy-verify.site.test  cloudploy-verify=t1',
    '',
  ].join('\n'));

  mock.state.dnsOk = true;
  const ok = await say(['domains', 'verify', 'site.test'], dir);
  assert.equal(ok.code, 0);
  assert.equal(ok.out, 'site.test is verified. CloudPloy routes it and orders its certificate in a few minutes. Check `cloudploy domains ls`.\n');
  assert.equal((await say(['domains', 'ls'], dir)).out, 'site.test  active  ssl\n');
  assert.equal((await say(['domains', 'add', 'site.test'], dir)).out, 'Added site.test (active).\nThe domain is already active on this app.\n');
  assert.equal((await say(['domains', 'rm', 'site.test'], dir)).out, 'Removed site.test. Removed.\n');
});

test('domains: brain\'s refusals, usage with nothing sent, and the docs', async () => {
  const dir = await tree({ 'index.html': 'hi' });
  await run(['up', '--name', 'one', '--detach'], { cwd: dir, env });
  const other = await tree({ 'index.html': 'hi' });
  await run(['up', '--name', 'two', '--detach'], { cwd: other, env });
  await run(['domains', 'add', 'taken.test'], { cwd: dir, env });
  let r = await run(['domains', 'add', 'taken.test'], { cwd: other, env });
  assert.equal(r.code, 1);
  assert.equal(r.last.error.code, 'domain_in_use');
  r = await run(['domains', 'add', 'not a domain'], { cwd: dir, env });
  assert.equal(r.last.error.code, 'invalid_domain');
  r = await run(['domains', 'verify', 'nope.test'], { cwd: dir, env });
  assert.equal(r.last.error.code, 'domain_not_found');

  const sent = mock.state.requests.length;
  for (const args of [[], ['show'], ['add'], ['verify'], ['rm'], ['add', 'a.test', 'b.test'], ['ls', 'a.test'], ['ls', '--primary']]) {
    const bad = await run(['domains', ...args], { cwd: dir, env });
    assert.equal(bad.code, 2, args.join(' '));
    assert.equal(bad.last.error.code, 'usage');
  }
  assert.equal(mock.state.requests.length, sent);

  const { help, readme } = await docs();
  for (const line of [/\n  domains ls +/, /\n  domains add <domain> +/, /\n  domains verify <domain> +/, /\n  domains rm <domain> +/]) assert.match(help, line);
  for (const row of ['`cloudploy domains ls`', '`cloudploy domains add <domain> [--primary]`', '`cloudploy domains verify <domain>`', '`cloudploy domains rm <domain>`']) {
    assert.ok(readme.includes(`| ${row} |`), row);
  }
});
