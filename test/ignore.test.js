import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

import { collect } from '../src/pack.js';
import { tree } from './helpers.js';

const paths = async (root) => (await collect(root)).entries.map((e) => (e.type === 'dir' ? `${e.path}/` : e.path));

test('.git is always left out; node_modules without a package.json is kept', async () => {
  const root = await tree({
    '.git/config': '[core]',
    'sub/.git': 'gitdir: ../.git/modules/sub',
    'node_modules/x/index.js': 'x',
    'index.js': 'y',
  });
  assert.deepEqual(await paths(root), ['index.js', 'node_modules/', 'node_modules/x/', 'node_modules/x/index.js', 'sub/']);
});

test('root .gitignore: globs, folder-only and anchored patterns', async () => {
  const root = await tree({
    '.gitignore': 'node_modules/\n*.log\n/top.txt\nbuild/\n',
    'node_modules/x.js': 'x',
    'a.log': 'l',
    'top.txt': 't',
    'sub/top.txt': 't',
    'sub/b.log': 'l',
    'build/out.js': 'o',
    'src/build': 'a file named build is kept',
  });
  assert.deepEqual(await paths(root), ['.gitignore', 'src/', 'src/build', 'sub/', 'sub/top.txt']);
});

test('nested .gitignore files apply below their folder and can re-include', async () => {
  const root = await tree({
    '.gitignore': '*.tmp\n',
    'a.tmp': '1',
    'pkg/.gitignore': '!keep.tmp\ndist/\n',
    'pkg/keep.tmp': '2',
    'pkg/drop.tmp': '3',
    'pkg/dist/x.js': '4',
    'other/dist/y.js': '5',
  });
  assert.deepEqual(await paths(root), [
    '.gitignore',
    'other/',
    'other/dist/',
    'other/dist/y.js',
    'pkg/',
    'pkg/.gitignore',
    'pkg/keep.tmp',
  ]);
});

test('.cloudployignore adds rules and its ! lines override .gitignore', async () => {
  const root = await tree({
    '.gitignore': 'dist/\n.env\n',
    '.cloudployignore': 'videos/\n!dist/\n',
    'dist/app.js': 'built',
    'videos/big.mp4': 'v',
    '.env': 'SECRET=1',
    'app.js': 'a',
  });
  assert.deepEqual(await paths(root), ['.cloudployignore', '.gitignore', 'app.js', 'dist/', 'dist/app.js']);
});

test('a folder left out by a parent cannot be re-included from inside it', async () => {
  const root = await tree({
    '.gitignore': 'vendor/\n',
    'vendor/.gitignore': '!*\n',
    'vendor/lib.php': 'x',
  });
  assert.deepEqual(await paths(root), ['.gitignore']);
});

const REASON = 'CloudPloy installs the packages from your lockfile. To upload the folder too, add the line !node_modules to .cloudployignore';
const app = (more = {}) => tree({
  'package.json': '{"dependencies":{"dep":"1.0.0"}}',
  'package-lock.json': '{}',
  'node_modules/dep/index.js': 'x',
  'node_modules/dep/vendor/lib.js': 'x',
  'index.js': 'y',
  ...more,
});
const sent = async (root) => (await paths(root)).filter((p) => p.startsWith('node_modules/'));
const WHOLE = ['node_modules/', 'node_modules/dep/', 'node_modules/dep/index.js', 'node_modules/dep/vendor/', 'node_modules/dep/vendor/lib.js'];

test('node_modules next to a package.json and a lockfile is left out, and the reason says how to include it', async () => {
  const { entries, skipped, bytes } = await collect(await app());
  assert.deepEqual(entries.map((e) => e.path), ['index.js', 'package-lock.json', 'package.json']);
  assert.deepEqual(skipped, [{ path: 'node_modules', reason: REASON }]);
  assert.equal(bytes, 35);
  for (const lock of ['npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']) {
    const root = await tree({ 'package.json': '{"devDependencies":{"dep":"1"}}', [lock]: '', 'node_modules/dep/i.js': 'x' });
    assert.deepEqual(await sent(root), [], lock);
  }
});

test('node_modules: any line about it in an ignore file decides instead', async () => {
  for (const file of ['.gitignore', '.cloudployignore']) {
    assert.deepEqual(await sent(await app({ [file]: '!node_modules\n' })), WHOLE, file);
    assert.deepEqual(await sent(await app({ [file]: 'node_modules/*\n!node_modules/mine\n', 'node_modules/mine/i.js': 'x' })), ['node_modules/', 'node_modules/mine/', 'node_modules/mine/i.js'], file);
    const ignored = await collect(await app({ [file]: 'node_modules/\n' }));
    assert.deepEqual(ignored.skipped, [], file);
    assert.ok(!ignored.entries.some((e) => e.path.startsWith('node_modules')), file);
    assert.deepEqual(await sent(await app({ [file]: '*.log\n' })), [], file);
  }
});

test('node_modules is kept where a build could read it', async () => {
  for (const file of [
    'Dockerfile', 'dockerfile', 'Dockerfile.prod', 'web.Dockerfile', 'Containerfile', 'docker-compose.yml', 'compose.yaml', 'compose.prod.yml',
    'nixpacks.toml', 'railpack.json', 'composer.json', 'index.php', 'Gemfile', 'manage.py', 'requirements.txt', 'pyproject.toml', 'Pipfile',
    'go.mod', 'mix.exs', 'Cargo.toml', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'deno.json', 'Web.csproj', 'Staticfile',
  ]) assert.deepEqual(await sent(await app({ [file]: '' })), WHOLE, file);
  for (const pkg of [
    '{}', '{"dependencies":{}}', 'not json', 'null', '{"dependencies":{"dep":"file:./node_modules/dep"}}', '{"dependencies":{"dep":"link:node_modules/dep"}}',
    '{"dependencies":{"dep":"1.0.0"},"bundledDependencies":["dep"]}', '{"dependencies":{"dep":"1.0.0"},"bundleDependencies":["dep"]}',
  ]) assert.deepEqual(await sent(await app({ 'package.json': pkg })), WHOLE, pkg);
  const unlocked = await tree({ 'package.json': '{"dependencies":{"dep":"1"}}', 'node_modules/dep/i.js': 'x' });
  assert.deepEqual(await sent(unlocked), ['node_modules/', 'node_modules/dep/', 'node_modules/dep/i.js']);
});

test('node_modules that git tracks, even one file of it, is kept', async () => {
  const root = await app();
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  git('init', '-q');
  git('add', 'index.js');
  assert.deepEqual(await sent(root), []);
  const { PATH } = process.env;
  process.env.PATH = '';
  assert.deepEqual(await sent(root), WHOLE, 'git cannot say');
  process.env.PATH = PATH;
  git('add', '-f', 'node_modules/dep/vendor/lib.js');
  assert.deepEqual(await sent(root), WHOLE);
  const sub = await app({ 'apps/web/package.json': '{"dependencies":{"dep":"1"}}', 'apps/web/yarn.lock': '', 'apps/web/node_modules/dep/i.js': 'x' });
  execFileSync('git', ['-C', sub, 'init', '-q']);
  execFileSync('git', ['-C', sub, 'add', '-f', 'apps/web/node_modules']);
  assert.deepEqual(await sent(`${sub}/apps/web`), ['node_modules/', 'node_modules/dep/', 'node_modules/dep/i.js']);
});

test('monorepo: only the top node_modules is left out; the ones in packages, links and Yarn caches stay', async () => {
  const root = await app({
    'package.json': '{"workspaces":["packages/*"],"devDependencies":{"dep":"1.0.0"}}',
    'packages/a/package.json': '{"dependencies":{"dep":"2.0.0"}}',
    'packages/a/package-lock.json': '{}',
    'packages/a/node_modules/dep/index.js': 'x',
    'packages/b/node_modules/dep': { symlink: '../../../node_modules/dep' },
    '.yarn/cache/dep.zip': 'z',
    '.pnp.cjs': '',
    'shared': { symlink: 'node_modules/dep' },
  });
  const { entries, skipped } = await collect(root);
  assert.deepEqual(entries.filter((e) => e.type !== 'dir').map((e) => e.path), [
    '.pnp.cjs', '.yarn/cache/dep.zip', 'index.js', 'package-lock.json', 'package.json',
    'packages/a/node_modules/dep/index.js', 'packages/a/package-lock.json', 'packages/a/package.json', 'packages/b/node_modules/dep', 'shared',
  ]);
  assert.deepEqual(skipped, [{ path: 'node_modules', reason: REASON }]);
});

test('a node_modules that is itself a link is handled as any link', async () => {
  const root = await tree({ 'package.json': '{"dependencies":{"dep":"1"}}', 'yarn.lock': '', 'deps/dep/i.js': 'x', node_modules: { symlink: 'deps' } });
  const { entries, skipped } = await collect(root);
  assert.equal(entries.find((e) => e.path === 'node_modules').type, 'symlink');
  assert.deepEqual(skipped, []);
});
