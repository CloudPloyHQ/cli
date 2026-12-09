// Packs a folder as a gzip tar the way brain's upload check accepts it: relative paths only,
// files, folders and symbolic links that stay inside the folder (links are stored, never
// followed), honouring .gitignore and .cloudployignore at every level and always leaving
// out .git.

import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, readFile, readdir, readlink, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import ignore from 'ignore';

import { entryHeader, padding, end } from './tar.js';
import { CliError } from './errors.js';

/** brain's limits (`deploy::upload`). */
export const MAX_BYTES = 200 * 1024 * 1024;
export const MAX_EXTRACTED = 1024 * 1024 * 1024;
export const MAX_ENTRIES = 100_000;
const MAX_PATH = 4096;
const MAX_HOPS = 40;

/** Never uploaded, whatever the ignore files say. */
const ALWAYS = new Set(['.git']);
const IGNORE_FILES = ['.gitignore', '.cloudployignore'];

/**
 * The ignore rules of one folder: its .gitignore, then its .cloudployignore (so a `!` line in
 * .cloudployignore can bring back what .gitignore leaves out).
 */
async function matcherFor(root, rel) {
  let text = '';
  for (const f of IGNORE_FILES) {
    try {
      text += `${await readFile(join(root, rel, f), 'utf8')}\n`;
    } catch {
      // none here
    }
  }
  return text.trim() ? { base: rel, ig: ignore().add(text) } : null;
}

/** Whether `rel` is ignored, asking every matcher from the root down; the deepest decides. */
export function ignored(matchers, rel, isDir) {
  let out = false;
  for (const m of matchers) {
    const sub = m.base ? rel.slice(m.base.length + 1) : rel;
    const r = m.ig.test(isDir ? `${sub}/` : sub);
    if (r.ignored) out = true;
    else if (r.unignored) out = false;
  }
  return out;
}

/**
 * brain's `inside`: resolves a symlink target from the link's folder through the archive's own
 * links; false when it is absolute, climbs above the root or loops.
 * @param {string[]} dir @param {string} target @param {Map<string,string>} links
 */
export function inside(dir, target, links) {
  if (!target || target.startsWith('/') || target.includes('\0')) return false;
  const cur = [...dir];
  const todo = target.split('/');
  let hops = 0;
  while (todo.length) {
    const c = todo.shift();
    if (c === '' || c === '.') continue;
    if (c === '..') {
      if (cur.pop() === undefined) return false;
      continue;
    }
    cur.push(c);
    const t = links.get(cur.join('/'));
    if (t !== undefined) {
      hops += 1;
      if (hops > MAX_HOPS || t.startsWith('/')) return false;
      cur.pop();
      todo.unshift(...t.split('/'));
    }
  }
  return true;
}

/**
 * Lists what would be uploaded, in archive order (each folder before what is in it).
 * @param {string} root
 * @returns {Promise<{entries: Array<{path: string, type: 'file'|'dir'|'symlink', size: number,
 *   mode: number, mtime: number, linkname?: string}>, skipped: Array<{path: string, reason: string}>,
 *   bytes: number}>}
 */
export async function collect(root) {
  const entries = [];
  const skipped = [];
  let bytes = 0;

  async function walk(rel, matchers) {
    const m = await matcherFor(root, rel);
    const here = m ? [...matchers, m] : matchers;
    const names = (await readdir(join(root, rel))).sort();
    for (const name of names) {
      const path = rel ? `${rel}/${name}` : name;
      if (ALWAYS.has(name)) continue;
      let st;
      try {
        st = await lstat(join(root, path));
      } catch {
        continue; // removed meanwhile
      }
      const isDir = st.isDirectory();
      if (ignored(here, path, isDir)) continue;
      if (name.includes('\\') || Buffer.byteLength(path) > MAX_PATH) {
        skipped.push({ path, reason: 'name not accepted (a backslash, or longer than 4096 bytes)' });
        continue;
      }
      const mtime = Math.floor(st.mtimeMs / 1000);
      if (isDir) {
        entries.push({ path, type: 'dir', size: 0, mode: 0o755, mtime });
        await walk(path, here);
      } else if (st.isFile()) {
        const mode = st.mode & 0o111 ? 0o755 : 0o644;
        entries.push({ path, type: 'file', size: st.size, mode, mtime });
        bytes += st.size;
      } else if (st.isSymbolicLink()) {
        const linkname = await readlink(join(root, path));
        entries.push({ path, type: 'symlink', size: 0, mode: 0o777, mtime, linkname });
      } else {
        skipped.push({ path, reason: 'not a file, folder or link (a socket, pipe or device)' });
      }
    }
  }
  await walk('', []);

  // Leave out links that point outside the folder; repeat, as one link may resolve through another.
  for (;;) {
    const links = new Map(entries.filter((e) => e.type === 'symlink').map((e) => [e.path, e.linkname]));
    const bad = entries.find(
      (e) =>
        e.type === 'symlink' &&
        (Buffer.byteLength(e.linkname) > MAX_PATH || !inside(e.path.split('/').slice(0, -1), e.linkname, links)),
    );
    if (!bad) break;
    entries.splice(entries.indexOf(bad), 1);
    skipped.push({ path: bad.path, reason: `link points outside the folder (${bad.linkname})` });
  }
  return { entries, skipped, bytes };
}

/** The largest top-level entries by unpacked size, for the over-the-limit message. */
export function largest(entries, n = 5) {
  const by = new Map();
  for (const e of entries) {
    const top = e.path.split('/')[0];
    by.set(top, (by.get(top) ?? 0) + e.size);
  }
  return [...by.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
}

export function mb(n) {
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function tooLarge(what, entries) {
  const top = largest(entries)
    .map(([p, s]) => `${p} (${mb(s)})`)
    .join(', ');
  return new CliError(
    'upload_too_large',
    `${what} Leave large files out with .cloudployignore (same syntax as .gitignore). Largest: ${top}.`,
  );
}

/**
 * Packs `root` into a gzip tar in a temporary folder.
 * @param {string} root
 * @param {{maxBytes?: number}} [opts]
 * @returns {Promise<{file: string, size: number, files: number, entries: number, bytes: number,
 *   skipped: Array<{path: string, reason: string}>, paths: string[], cleanup: () => Promise<void>}>}
 */
export async function pack(root, opts = {}) {
  const maxBytes = opts.maxBytes ?? MAX_BYTES;
  const { entries, skipped, bytes } = await collect(root);
  if (entries.length > MAX_ENTRIES) {
    throw new CliError(
      'upload_too_large',
      `The folder has ${entries.length} files and folders to upload; CloudPloy takes at most ${MAX_ENTRIES}. Leave some out with .cloudployignore.`,
    );
  }
  if (bytes > MAX_EXTRACTED) {
    throw tooLarge(`The folder is ${mb(bytes)} unpacked; CloudPloy takes at most ${mb(MAX_EXTRACTED)}.`, entries);
  }
  const dir = await mkdtemp(join(tmpdir(), 'cloudploy-'));
  const file = join(dir, 'upload.tgz');
  const cleanup = () => rm(dir, { recursive: true, force: true });

  async function* tarStream() {
    for (const e of entries) {
      yield entryHeader(e);
      if (e.type !== 'file') continue;
      let n = 0;
      if (e.size > 0) {
        for await (const chunk of createReadStream(join(root, e.path), { end: e.size - 1 })) {
          n += chunk.length;
          yield chunk;
        }
      }
      if (n !== e.size) throw new CliError('file_changed', `${e.path} changed while it was packed. Run again.`);
      yield padding(e.size);
    }
    yield end();
  }

  let size = 0;
  const count = new Transform({
    transform(chunk, _enc, cb) {
      size += chunk.length;
      if (size > maxBytes) {
        cb(tooLarge(`The packed folder is over ${mb(maxBytes)}, the most CloudPloy takes.`, entries));
        return;
      }
      cb(null, chunk);
    },
  });
  try {
    await pipeline(Readable.from(tarStream()), createGzip({ level: 6 }), count, createWriteStream(file, { mode: 0o600 }));
  } catch (e) {
    await cleanup();
    throw e;
  }
  return {
    file,
    size,
    files: entries.filter((e) => e.type === 'file').length,
    entries: entries.length,
    bytes,
    skipped,
    paths: entries.map((e) => e.path),
    cleanup,
  };
}
