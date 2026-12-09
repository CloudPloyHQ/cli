import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, symlink, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'cloudploy.js');

/**
 * Makes a folder from a spec: `{ 'a/b.txt': 'text', 'link': { symlink: 'a/b.txt' },
 * 'run.sh': { content: '#!/bin/sh', mode: 0o755 }, 'empty/': null }`.
 */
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

/** Runs the real bin with stdout piped (so JSON mode is on), in `cwd`. */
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

/** A writable that collects text; `isTTY` makes the CLI print for people. */
export function sink(isTTY = false) {
  const s = { isTTY, text: '', write(c) { s.text += c; return true; } };
  return s;
}
