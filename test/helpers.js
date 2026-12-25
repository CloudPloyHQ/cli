import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, symlink, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { main } from '../src/cli.js';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'cloudploy.js');

export async function tree(spec) {
  const root = await mkdtemp(join(tmpdir(), 'cloudploy-test-'));
  for (const [path, v] of Object.entries(spec)) {
    const full = join(root, path);
    if (path.endsWith('/')) {
      await mkdir(full, { recursive: true });
      continue;
    }
    await mkdir(dirname(full), { recursive: true });
    if (v && typeof v === 'object' && 'symlink' in v) await symlink(v.symlink, full);
    else if (v && typeof v === 'object' && !Buffer.isBuffer(v)) {
      await writeFile(full, v.content);
      if (v.mode) await chmod(full, v.mode);
    } else await writeFile(full, v);
  }
  return root;
}

export function run(args, { cwd, env = {}, input } = {}) {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [BIN, ...args], {
      cwd,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, CLOUDPLOY_POLL_MS: '20', ...env },
      maxBuffer: 16 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      const json = stdout.split('\n').filter(Boolean).map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return { unparsed: l };
        }
      });
      resolve({ code: error ? error.code ?? 1 : 0, stdout, stderr, json, last: json.at(-1) });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

export function sink(isTTY = false) {
  const s = { isTTY, text: '', write(c) { s.text += c; return true; } };
  return s;
}

export const keyboard = () => Object.assign(new PassThrough(), { isTTY: true });

export function browser() {
  const b = { urls: [], pages: [] };
  b.open = (url) => {
    b.urls.push(url);
    b.done = fetch(url).then(async (r) => b.pages.push({ status: r.status, url: r.url, text: await r.text() }), () => {});
    return true;
  };
  return b;
}

export async function signIn(env, args = [], { tty = true } = {}) {
  const b = browser();
  const out = sink(tty);
  const err = sink(tty);
  const code = await main(['login', ...args], { env, stdin: keyboard(), stdout: out, stderr: err, launch: b.open });
  await b.done;
  return { code, out, err, b };
}
