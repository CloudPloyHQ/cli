import { execFile } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { lstat, readFile, readdir, readlink, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import ignore from 'ignore';

import { entryHeader, padding, end } from './tar.js';
import { CliError } from './errors.js';

const MAX_BYTES = 200 * 1024 * 1024;
const MAX_EXTRACTED = 1024 * 1024 * 1024;
const MAX_ENTRIES = 100_000;
const MAX_PATH = 4096;
const MAX_HOPS = 40;

const ALWAYS = new Set(['.git']);
const IGNORE_FILES = ['.gitignore', '.cloudployignore'];
const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];
const OTHER_BUILD = new RegExp([
  'dockerfile|containerfile|^(docker-)?compose(\\..*)?\\.ya?ml$|^(nixpacks|railpack)\\.(toml|json)$|^staticfile$',
  '^(composer\\.json|gemfile|manage\\.py|requirements\\.txt|pyproject\\.toml|pipfile|go\\.mod|mix\\.exs|cargo\\.toml|pom\\.xml|build\\.gradle(\\.kts)?|deno\\.jsonc?)$',
  '\\.(php|csproj|fsproj|vbproj|sln)$',
].join('|'), 'i');
const VENDORED = /"bundled?Dependencies"|"(file|link|portal):(\.\/)?node_modules/;
const REINSTALLED = 'CloudPloy installs the packages from your lockfile. To upload the folder too, add the line !node_modules to .cloudployignore';

async function matcherFor(root, rel) {
  let text = '';
  for (const f of IGNORE_FILES) {
    try {
      text += `${await readFile(join(root, rel, f), 'utf8')}\n`;
    } catch {
    }
  }
  return text.trim() ? { base: rel, ig: ignore().add(text), text } : null;
}

function ignored(matchers, rel, isDir) {
  let out = false;
  for (const m of matchers) {
    const sub = m.base ? rel.slice(m.base.length + 1) : rel;
    const r = m.ig.test(isDir ? `${sub}/` : sub);
    if (r.ignored) out = true;
    else if (r.unignored) out = false;
  }
  return out;
}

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

function tracked(root) {
  let dir = resolve(root);
  while (!existsSync(join(dir, '.git'))) {
    if (dir === dirname(dir)) return false;
    dir = dirname(dir);
  }
  return new Promise((done) => {
    execFile('git', ['-c', 'core.fsmonitor=false', 'ls-files', '--', 'node_modules'], { cwd: root }, (e, stdout) => done(Boolean(e || stdout)));
  });
}

async function reinstalled(root, names) {
  if (!names.some((n) => LOCKFILES.includes(n)) || names.some((n) => OTHER_BUILD.test(n))) return false;
  try {
    const text = await readFile(join(root, 'package.json'), 'utf8');
    const { dependencies, devDependencies } = JSON.parse(text);
    if (VENDORED.test(text) || !Object.keys({ ...dependencies, ...devDependencies }).length) return false;
  } catch {
    return false;
  }
  return !(await tracked(root));
}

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
        continue;
      }
      const isDir = st.isDirectory();
      if (ignored(here, path, isDir)) continue;
      if (isDir && path === 'node_modules' && !m?.text.includes('node_modules') && (await reinstalled(root, names))) {
        skipped.unshift({ path, reason: REINSTALLED });
        continue;
      }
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

function largest(entries, n = 5) {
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
