import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const DEFAULT_API = 'https://brain.cloudploy.com';
const DEFAULT_WEB = 'https://cloudploy.com';
const LINK_FILE = '.cloudploy.json';

function configDir(env = process.env) {
  if (env.CLOUDPLOY_CONFIG_DIR) return env.CLOUDPLOY_CONFIG_DIR;
  const base = env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'cloudploy');
}

export function configPath(env = process.env) {
  return join(configDir(env), 'config.json');
}

export async function readConfig(env = process.env) {
  try {
    const c = JSON.parse(await readFile(configPath(env), 'utf8'));
    return c && typeof c === 'object' ? c : {};
  } catch {
    return {};
  }
}

export async function writeConfig(config, env = process.env) {
  const dir = configDir(env);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = configPath(env);
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}

export async function removeConfig(env = process.env) {
  await rm(configPath(env), { force: true });
}

export async function token(env = process.env) {
  if (env.CLOUDPLOY_TOKEN) return { token: env.CLOUDPLOY_TOKEN.trim(), source: 'env' };
  const c = await readConfig(env);
  return c.token ? { token: c.token, source: 'config', oauth: c.oauth } : { token: undefined, source: undefined };
}

export async function apiBase(flag, env = process.env) {
  const c = await readConfig(env);
  return (flag || env.CLOUDPLOY_API || c.api || DEFAULT_API).replace(/\/+$/, '');
}

export function webBase(env = process.env) {
  return (env.CLOUDPLOY_WEB || DEFAULT_WEB).replace(/\/+$/, '');
}

export async function findLink(dir) {
  let cur = resolve(dir);
  for (;;) {
    try {
      const link = JSON.parse(await readFile(join(cur, LINK_FILE), 'utf8'));
      if (link && typeof link.app === 'string') return { ...link, dir: cur };
    } catch {
    }
    const up = dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

export async function readLink(dir) {
  try {
    const link = JSON.parse(await readFile(join(dir, LINK_FILE), 'utf8'));
    return link && typeof link.app === 'string' ? { ...link, dir } : null;
  } catch {
    return null;
  }
}

export async function removeLink(dir) {
  await rm(join(dir, LINK_FILE), { force: true });
}

export async function writeLink(dir, link) {
  const path = join(dir, LINK_FILE);
  await writeFile(path, `${JSON.stringify(link, null, 2)}\n`);
  return path;
}
