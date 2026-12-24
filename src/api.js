import { randomUUID } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';

import { CliError, EXPLAIN, fromApi } from './errors.js';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const RETRY = new Set(['network_error', 'idempotency_request_in_progress']);
const RENEW_EARLY_MS = 60_000;
export const USER_AGENT = `cloudploy-cli/${VERSION} node/${process.versions.node}`;

export function unreachable(base, e) {
  return new CliError('network_error', `Could not reach ${base} (${e.cause?.code ?? e.name}). Check the connection, or --api / CLOUDPLOY_API.`);
}

export class Api {
  constructor({ base, token, retryMs = 1000, renew, expiresAt }) {
    this.base = base;
    this.token = token;
    this.retryMs = retryMs;
    this.renew = renew;
    this.expiresAt = expiresAt;
  }

  async renewToken() {
    const config = await this.renew(this.base, this.token);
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

  async send(method, path, body, key, renewed = false) {
    if (!this.token) throw new CliError('not_logged_in', EXPLAIN.not_logged_in);
    if (this.renew && Date.now() > this.expiresAt - RENEW_EARLY_MS) await this.renewToken();
    const headers = {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (key) headers['Idempotency-Key'] = key;
    let res;
    try {
      res = await fetch(`${this.base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (e) {
      throw unreachable(this.base, e);
    }
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (res.status === 401 && this.renew && !renewed) {
      await this.renewToken();
      return this.send(method, path, body, key, true);
    }
    if (!res.ok) {
      const retry = Number(res.headers.get('retry-after')) || undefined;
      const err = fromApi(res.status, data, retry);
      if (retry) err.retryAfter = retry;
      throw err;
    }
    return data;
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

  runtimeLogs(app, { lines, since } = {}) {
    const q = new URLSearchParams();
    if (lines) q.set('lines', String(lines));
    if (since) q.set('since', since);
    return this.get(`/v1/apps/${enc(app)}/runtime-logs${q.size ? `?${q}` : ''}`);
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

  restoreBackup(id, backup, name) {
    return this.request('POST', `/v1/databases/${enc(id)}/backups/${enc(backup)}/restore`, { confirm_name: name });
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

  linkDatabase(id, body) {
    return this.request('POST', `/v1/databases/${enc(id)}/links`, body);
  }
}

function enc(s) {
  return encodeURIComponent(s);
}

export function putFile(url, file, size) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.request(u, {
      method: 'PUT',
      headers: { 'Content-Length': String(size) },
      timeout: 15 * 60_000,
    });
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve();
          return;
        }
        const body = Buffer.concat(chunks).toString('utf8');
        const code = /<Code>([^<]+)<\/Code>/.exec(body)?.[1];
        reject(
          new CliError(
            'upload_failed',
            `Storage refused the archive (${res.statusCode}${code ? ` ${code}` : ''}). Run \`cloudploy up\` again.`,
            { status: res.statusCode },
          ),
        );
      });
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', (e) => reject(new CliError('upload_failed', `Sending the archive failed (${e.code ?? e.message}). Run \`cloudploy up\` again.`)));
    createReadStream(file).on('error', (e) => req.destroy(e)).pipe(req);
  });
}
