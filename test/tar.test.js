import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';

import { inside, pack } from '../src/pack.js';
import { entryHeader, list, end } from '../src/tar.js';
import { tree } from './helpers.js';

const LONG = `${'deep/'.repeat(30)}file-with-a-long-name.txt`; // 175 bytes: ustar prefix/name
const LONGER = `${'x'.repeat(120)}/${'y'.repeat(150)}.txt`; // no ustar split: PAX path

async function packed(spec, opts) {
  const root = await tree(spec);
  const p = await pack(root, opts);
  const buf = await readFile(p.file);
  return { root, p, buf, entries: list(gunzipSync(buf)) };
}

test('paths are relative, folders come first, contents and exec bits survive', async () => {
  const { p, buf, entries } = await packed({
    'index.js': 'console.log(1)\n',
    'bin/run.sh': { content: '#!/bin/sh\necho hi\n', mode: 0o755 },
    'empty/': null,
    [LONG]: 'long',
    [LONGER]: 'longer',
    'ünïcödé/naïve.txt': 'utf8',
  });
  assert.equal(p.size, buf.length);
  assert.equal((await stat(p.file)).mode & 0o777, 0o600);
  for (const e of entries) {
    assert.ok(!e.path.startsWith('/'), e.path);
    assert.ok(!e.path.split('/').includes('..'), e.path);
  }
  const by = Object.fromEntries(entries.map((e) => [e.path, e]));
  assert.equal(by['index.js'].data.toString(), 'console.log(1)\n');
  assert.equal(by['bin/run.sh'].mode, 0o755);
  assert.equal(by['index.js'].mode, 0o644);
  assert.equal(by['empty/'].type, 'dir');
  assert.equal(by[LONG].data.toString(), 'long');
  assert.equal(by[LONGER].data.toString(), 'longer');
  assert.equal(by['ünïcödé/naïve.txt'].data.toString(), 'utf8');
  assert.ok(entries.findIndex((e) => e.path === 'bin/') < entries.findIndex((e) => e.path === 'bin/run.sh'));
  await p.cleanup();
});

test('symlinks inside the folder are stored as links; escaping ones are left out', async () => {
  const { p, entries } = await packed({
    'storage/app/public/logo.png': 'png',
    'public/storage': { symlink: '../storage/app/public' },
    'current': { symlink: 'public' },
    'up': { symlink: '..' },
    'abs': { symlink: '/etc/passwd' },
    'sneaky': { symlink: 'current/../..' },
    'via': { symlink: 'up/etc' },
    'dangling': { symlink: 'not-there' },
  });
  const links = Object.fromEntries(entries.filter((e) => e.type === 'symlink').map((e) => [e.path, e.linkname]));
  // `via` went through `up`; with `up` left out it names a path that is not there (as brain sees it).
  assert.deepEqual(links, { current: 'public', dangling: 'not-there', 'public/storage': '../storage/app/public', via: 'up/etc' });
  assert.deepEqual(p.skipped.map((s) => s.path).sort(), ['abs', 'sneaky', 'up']);
  // Nothing is stored under a link (brain refuses that).
  assert.ok(!entries.some((e) => e.path.startsWith('public/storage/')));
  await p.cleanup();
});

test('inside() matches brain: links resolve through the archive\'s own links', () => {
  const links = new Map([['a', '..'], ['b', 'c'], ['loop1', 'loop2'], ['loop2', 'loop1']]);
  assert.equal(inside([], 'x/y', links), true);
  assert.equal(inside(['d'], '../x', links), true);
  assert.equal(inside(['d'], '../../x', links), false);
  assert.equal(inside([], '/x', links), false);
  assert.equal(inside([], 'a/x', links), false);
  assert.equal(inside([], 'b/x', links), true);
  assert.equal(inside([], 'loop1', links), false);
  assert.equal(inside([], '', links), false);
});

test('over the size limit: refused with the largest entries named', async () => {
  const root = await tree({ 'media/big.bin': randomBytes(64 * 1024), 'small.txt': 'x' });
  await assert.rejects(pack(root, { maxBytes: 16 * 1024 }), (e) => {
    assert.equal(e.code, 'upload_too_large');
    assert.match(e.message, /\.cloudployignore/);
    assert.match(e.message, /media \(64 KB\)/);
    return true;
  });
});

test('the system tar reads the archive', async (t) => {
  const { p } = await packed({ 'a.txt': 'a', [LONGER]: 'l', 'l': { symlink: 'a.txt' } });
  let listing;
  try {
    listing = execFileSync('tar', ['-tzf', p.file], { encoding: 'utf8' });
  } catch {
    t.skip('no tar');
    return;
  }
  const names = listing.split('\n').filter(Boolean).map((n) => n.replace(/\/$/, ''));
  assert.ok(names.includes('a.txt'));
  assert.ok(names.includes('l'));
  assert.ok(names.includes(LONGER));
  await p.cleanup();
});

test('headers: ustar magic, valid checksum, PAX only when needed', () => {
  const h = entryHeader({ path: 'a.txt', type: 'file', size: 3, mode: 0o644, mtime: 0 });
  assert.equal(h.length, 512);
  assert.equal(h.subarray(257, 263).toString(), 'ustar\0');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
  assert.equal(parseInt(h.subarray(148, 154).toString(), 8), sum);
  assert.equal(entryHeader({ path: LONGER, type: 'file', size: 1 }).length, 512 * 3);
  assert.equal(entryHeader({ path: 'l', type: 'symlink', linkname: 'z'.repeat(150) }).length, 512 * 3);
  assert.equal(end().length, 1024);
});
