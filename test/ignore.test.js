import { test } from 'node:test';
import assert from 'node:assert/strict';

import { collect } from '../src/pack.js';
import { tree } from './helpers.js';

const paths = async (root) => (await collect(root)).entries.map((e) => (e.type === 'dir' ? `${e.path}/` : e.path));

test('.git is always left out; node_modules is kept unless ignored', async () => {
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
