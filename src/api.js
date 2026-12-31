import { randomUUID } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';

import { CliError, EXPLAIN, fromApi } from './errors.js';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const RETRY = new Set(['network_error', 'idempotency_request_in_progress']);
const RENEW_EARLY_MS = 60_000;
const USER_AGENT = `cloudploy-cli/${VERSION} node/${process.versions.node}`;

export async function reach(base, path, { method = 'GET', headers, body, signal }) {
  let res;
  try {
    res = await fetch(`${base}${path}`, { method, headers: { Accept: 'application/json', 'User-Agent': USER_AGENT, ...headers }, body, signal });
  } catch (e) {
    throw new CliError('network_error', `Could not reach ${base} (${e.cause?.code ?? e.name}). Check the connection, or --api / CLOUDPLOY_API.`);
  }
  if (res.ok) return res;
  const retry = Number(res.headers.get('retry-after')) || undefined;
  const err = fromApi(res.status, json(await res.text()), retry);
  if (retry) err.retryAfter = retry;
  throw err;
}

export function json(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

export class Api {
  constructor({ base, token, retryMs = 1000, quietMs = 45_000, renew, expiresAt }) {
    this.base = base;
    this.token = token;
    this.retryMs = retryMs;
    this.quietMs = quietMs;
    this.renew = renew;
    this.expiresAt = expiresAt;
  }

  async renewToken() {
    const config = await this.renew(this.token);
    this.token = config.token;
    this.expiresAt = config.oauth.expires_at;
  }

  async request(method, path, body) {
    if (method !== 'POST') return this.send(method, path, body);
    const key = randomUUID();
    for (let tries = 1; ; tries += 1) {
      try {
        return await this.send(method, path, body, key);
      } catch (e) {
        if (tries === 3 || !RETRY.has(e.code)) throw e;
        await new Promise((r) => setTimeout(r, this.retryMs * tries));
      }
    }
  }

  async send(method, path, body, key) {
    const res = await this.open(method, path, { body, headers: key ? { 'Idempotency-Key': key } : {}, signal: AbortSignal.timeout(60_000) });
    return json(await res.text());
  }

  async open(method, path, { body, headers, signal } = {}, renewed = false) {
    if (!this.token) throw new CliError('not_logged_in', EXPLAIN.not_logged_in);
    if (this.renew && Date.now() > this.expiresAt - RENEW_EARLY_MS) await this.renewToken();
    try {
      return await reach(this.base, path, {
        method,
        headers: { Authorization: `Bearer ${this.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
    } catch (e) {
      if (e.status !== 401 || !this.renew || renewed) throw e;
      await this.renewToken();
      return this.open(method, path, { body, headers, signal }, true);
    }
  }

  get(path) {
    return this.request('GET', path);
  }

  async account() {
    try {
      return await this.get('/v1/account');
    } catch (e) {
      if (e.code === 'not_found') e.message = EXPLAIN.api_off;
      throw e;
    }
  }

  async pages(path) {
    const out = [];
    let cursor;
    do {
      const q = new URLSearchParams({ limit: '100' });
      if (cursor) q.set('cursor', cursor);
      const page = await this.get(`${path}?${q}`);
      out.push(...(page.data ?? []));
      cursor = page.next_cursor;
    } while (cursor);
    return out;
  }

  apps() {
    return this.pages('/v1/apps');
  }

  servers() {
    return this.pages('/v1/servers');
  }

  app(uuid) {
    return this.get(`/v1/apps/${enc(uuid)}`);
  }

  deleteApp(uuid) {
    return this.request('DELETE', `/v1/apps/${enc(uuid)}?confirm=true`);
  }

  createApp(input) {
    return this.request('POST', '/v1/apps', input);
  }

  createUpload(uuid, size) {
    return this.request('POST', `/v1/apps/${enc(uuid)}/uploads`, { size });
  }

  deploy(uuid, uploadId, image) {
    const body = image !== undefined ? { image } : uploadId !== undefined ? { upload_id: uploadId } : undefined;
    return this.request('POST', `/v1/apps/${enc(uuid)}/deploy`, body);
  }

  async deployments(uuid, limit) {
    const page = await this.get(`/v1/apps/${enc(uuid)}/deployments?limit=${limit}`);
    return page.data ?? [];
  }

  async latestDeployment(uuid) {
    return (await this.deployments(uuid, 1))[0] ?? null;
  }

  deployment(uuid) {
    return this.get(`/v1/deployments/${enc(uuid)}`);
  }

  cancelDeployment(app, deployment) {
    return this.request('POST', `/v1/apps/${enc(app)}/deployments/${enc(deployment)}/cancel`);
  }

  runCommand(uuid, body) {
    return this.request('POST', `/v1/apps/${enc(uuid)}/commands`, body);
  }

  command(uuid, id) {
    return this.get(`/v1/apps/${enc(uuid)}/commands/${enc(id)}`);
  }

  cancelCommand(uuid, id) {
    return this.request('POST', `/v1/apps/${enc(uuid)}/commands/${enc(id)}/cancel`);
  }

  rollback(uuid) {
    return this.request('POST', `/v1/apps/${enc(uuid)}/rollback`);
  }

  deployLogs(app, deployment, after) {
    return this.get(`/v1/apps/${enc(app)}/deployments/${enc(deployment)}/logs?after=${after}&limit=1000`);
  }

  scale(uuid, body) {
    return this.request('POST', `/v1/apps/${enc(uuid)}/scale`, body);
  }

  runtimeLogs(app, params) {
    return this.get(`/v1/apps/${enc(app)}/runtime-logs${query(params)}`);
  }

  async *runtimeLogStream(app, params, lastEventId, alive) {
    const silent = new AbortController();
    let missed = 0;
    const watch = setInterval(() => {
      missed += 1;
      if (missed === 3) silent.abort();
    }, this.quietMs / 3);
    const heard = () => {
      missed = 0;
      watch.refresh();
      alive();
    };
    try {
      const res = await this.open('GET', `/v1/apps/${enc(app)}/runtime-logs/stream${query(params)}`, {
        headers: { Accept: 'text/event-stream', ...(lastEventId ? { 'Last-Event-ID': lastEventId } : {}) },
        signal: silent.signal,
      });
      yield* events(res.body, heard);
    } catch (e) {
      if (e instanceof CliError) throw e;
      throw new CliError('network_error', `The log stream from ${this.base} broke (${e.cause?.code ?? e.name}).`);
    } finally {
      clearInterval(watch);
    }
  }

  power(uuid, action) {
    return this.request('POST', `/v1/apps/${enc(uuid)}/${action}`);
  }

  envKeys(uuid) {
    return this.get(`/v1/apps/${enc(uuid)}/env`);
  }

  domains(uuid) {
    return this.get(`/v1/apps/${enc(uuid)}/domains`);
  }

  addDomain(uuid, body) {
    return this.request('POST', `/v1/apps/${enc(uuid)}/domains`, body);
  }

  verifyDomain(uuid, domain) {
    return this.request('POST', `/v1/apps/${enc(uuid)}/domains/${enc(domain)}/verify`);
  }

  removeDomain(uuid, domain) {
    return this.request('DELETE', `/v1/apps/${enc(uuid)}/domains/${enc(domain)}`);
  }

  setEnv(uuid, variables, remove = []) {
    return this.request('PATCH', `/v1/apps/${enc(uuid)}/env`, { variables, remove });
  }

  async databases() {
    return (await this.get('/v1/databases')).data ?? [];
  }

  createDatabase(body) {
    return this.request('POST', '/v1/databases', body);
  }

  backups(id) {
    return this.get(`/v1/databases/${enc(id)}/backups`);
  }

  backupNow(id) {
    return this.request('POST', `/v1/databases/${enc(id)}/backups`);
  }

  restoreBackup(id, backup, name, from = 'backups') {
    return this.request('POST', `/v1/databases/${enc(id)}/${from}/${enc(backup)}/restore`, { confirm_name: name });
  }

  database(id) {
    return this.get(`/v1/databases/${enc(id)}`);
  }

  startImport(id, size) {
    return this.request('POST', `/v1/databases/${enc(id)}/imports`, { size });
  }

  deleteDatabase(id, name, unlink) {
    const q = new URLSearchParams({ confirm_name: name });
    if (unlink) q.set('unlink_apps', 'true');
    return this.request('DELETE', `/v1/databases/${enc(id)}?${q}`);
  }

  databaseAction(id, action) {
    return this.request('POST', `/v1/databases/${enc(id)}/${action}`);
  }

  registries() {
    return this.get('/v1/registries');
  }

  addRegistry(body) {
    return this.request('POST', '/v1/registries', body);
  }

  removeRegistry(id) {
    return this.request('DELETE', `/v1/registries/${enc(id)}`);
  }

  serverPower(id, action) {
    return this.request('POST', `/v1/servers/${enc(id)}/${action}`);
  }

  metrics(uuid, minutes) {
    return this.get(`/v1/apps/${enc(uuid)}/metrics${minutes === undefined ? '' : `?minutes=${enc(minutes)}`}`);
  }

  previews(uuid) {
    return this.get(`/v1/apps/${enc(uuid)}/previews`);
  }

  primaryDomain(uuid, domain) {
    return this.request('POST', `/v1/apps/${enc(uuid)}/domains/${enc(domain)}/primary`);
  }

  alertChannels() {
    return this.get('/v1/alert-channels');
  }

  addAlertChannel(body) {
    return this.request('POST', '/v1/alert-channels', body);
  }

  testAlertChannel(id) {
    return this.request('POST', `/v1/alert-channels/${enc(id)}/test`);
  }

  removeAlertChannel(id) {
    return this.request('DELETE', `/v1/alert-channels/${enc(id)}`);
  }

  otelExport(app, body) {
    const path = app ? `/v1/apps/${enc(app)}/otel-export` : '/v1/otel-export';
    return body ? this.request('PUT', path, body) : this.get(path);
  }

  linkDatabase(id, body) {
    return this.request('POST', `/v1/databases/${enc(id)}/links`, body);
  }
}

function enc(s) {
  return encodeURIComponent(s);
}

function query(params = {}) {
  const q = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) if (value) q.set(name, String(value));
  return q.size ? `?${q}` : '';
}

async function* events(body, heard) {
  const decoder = new TextDecoder();
  let rest = '';
  let event = {};
  for await (const chunk of body) {
    heard();
    const lines = (rest + decoder.decode(chunk, { stream: true })).split(/\r?\n/);
    rest = lines.pop();
    for (const line of lines) {
      const [, field, value = ''] = /^([^:]*)(?:: ?(.*))?$/s.exec(line);
      if (field === 'data') event.data = event.data === undefined ? value : `${event.data}\n${value}`;
      else if (field === 'event' || field === 'id') event[field] = value;
      else if (line === '') {
        if (event.data !== undefined) yield event;
        event = {};
      }
    }
  }
}

function put(url, file, size, what, sent) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.request(u, {
      method: 'PUT',
      headers: { 'Content-Length': String(size) },
      timeout: 15 * 60_000,
    });
    const body = createReadStream(file);
    const failed = (e, again) => reject({ why: `Sending the ${what} failed (${e.code ?? e.message}).`, again });
    let status;
    req.on('response', (res) => {
      status = res.statusCode;
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      if (status >= 200 && status < 300) {
        resolve();
        return;
      }
      res.on('close', () => {
        const code = /<Code>([^<]+)<\/Code>/.exec(Buffer.concat(chunks).toString('utf8'))?.[1];
        reject({ why: `Storage refused the ${what} (${status}${code ? ` ${code}` : ''}).`, again: status >= 500 || (status === 400 && code === 'RequestTimeout'), status });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', (e) => {
      if (!status) failed(e, true);
    });
    req.on('close', () => body.destroy());
    body.on('error', (e) => {
      failed(e, false);
      req.destroy();
    });
    let bytes = 0;
    if (sent) body.on('data', (chunk) => sent(bytes += chunk.length));
    body.pipe(req);
  });
}

export async function putFile(url, file, size, { what = 'archive', again = 'Run `cloudploy up` again.', sent, warn, retryMs = 2000 } = {}) {
  const expires = Date.now() + (Number(new URL(url).searchParams.get('X-Amz-Expires')) * 1000 || Infinity);
  for (let tries = 1; ; tries += 1) {
    try {
      return await put(url, file, size, what, sent);
    } catch (e) {
      const pause = retryMs * 4 ** (tries - 1);
      if (tries === 3 || !e.again || Date.now() + pause >= expires) throw new CliError('upload_failed', `${e.why} ${again}`, { status: e.status });
      warn?.(`${e.why} Sending it again from the start (try ${tries + 1} of 3).`);
      await new Promise((r) => setTimeout(r, pause));
    }
  }
}
