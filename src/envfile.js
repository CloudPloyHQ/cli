import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { UsageError } from './errors.js';

const ESCAPES = { n: '\n', r: '\r', t: '\t' };
const CLOSED = { '"': /^"((?:\\.|[^"\\])*)"\s*(?:#.*)?$/s, "'": /^'([^']*)'\s*(?:#.*)?$/s };

export function parseEnv(text) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const out = new Map();
  for (let i = 0; i < lines.length; i += 1) {
    const at = i + 1;
    const pair = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*)$/.exec(lines[i]);
    if (!pair) {
      if (/^\s*(#|$)/.test(lines[i])) continue;
      throw new UsageError(`line ${at} is not KEY=VALUE.`);
    }
    const key = pair[1];
    let raw = pair[2];
    const closed = CLOSED[raw[0]];
    if (!closed) {
      out.set(key, raw.replace(/(^|\s+)#.*$/, '').trim());
      continue;
    }
    let quoted = closed.exec(raw);
    while (!quoted && i + 1 < lines.length) {
      i += 1;
      raw += `\n${lines[i]}`;
      quoted = closed.exec(raw);
    }
    if (!quoted) throw new UsageError(`line ${at}: the quoted value of ${key} has no closing quote, or text follows it.`);
    out.set(key, raw[0] === '"' ? quoted[1].replace(/\\(.)/gs, (_, c) => ESCAPES[c] ?? c) : quoted[1]);
  }
  return [...out];
}

export async function loadEnv(cwd, file) {
  let text;
  try {
    text = await readFile(resolve(cwd, file), 'utf8');
  } catch (e) {
    throw new UsageError(`Cannot read ${file} (${e.code}).`);
  }
  let pairs;
  try {
    pairs = parseEnv(text);
  } catch (e) {
    throw new UsageError(`${file}: ${e.message}`);
  }
  if (!pairs.length) throw new UsageError(`${file} has no variables.`);
  return pairs;
}
