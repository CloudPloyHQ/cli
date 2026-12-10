// brain's public API (https://brain.cloudploy.com, `Authorization: Bearer <token>`).

import { createReadStream, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';

import { CliError, fromApi } from './errors.js';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
export const USER_AGENT = `cloudploy-cli/${VERSION} node/${process.versions.node}`;

export class Api {
  /** @param {{base: string, token?: string}} o */
  constructor({ base, token }) {
    this.base = base;
    this.token = token;
  }

  requireToken() {
    if (!this.token) {
      throw new CliError('not_logged_in', 'Not logged in. Run `cloudploy login`, or set CLOUDPLOY_TOKEN to an API token.');
    }
  }

  /**
   * One JSON request; a non-2xx answer throws a CliError with brain's code.
   * @param {string} method @param {string} path @param {unknown} [body]
   */
  async request(method, path, body) {
    this.requireToken();
    const headers = {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let res;
    try {
      res = await fetch(`${this.base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (e) {
      throw new CliError('network_error', `Could not reach ${this.base} (${e.cause?.code ?? e.name}). Check the connection, or --api / CLOUDPLOY_API.`);
    }
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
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

  account() {
    return this.get('/v1/account');
  }

  /** Every app of the token's team (follows `next_cursor`). */
  async apps() {
    const out = [];
    let cursor;
    do {
      const q = new URLSearchParams({ limit: '100' });
      if (cursor) q.set('cursor', cursor);
      const page = await this.get(`/v1/apps?${q}`);
      out.push(...(page.data ?? []));
      cursor = page.next_cursor;
    } while (cursor);
    return out;
  }

  app(uuid) {
    return this.get(`/v1/apps/${enc(uuid)}`);
  }

  createApp(input) {
    return this.request('POST', '/v1/apps', input);
  }

  createUpload(uuid, size) {
    return this.request('POST', `/v1/apps/${enc(uuid)}/uploads`, { size });
  }

  /** Deploys `uploadId`; without it (no body) the app's branch, or its last deployed upload. */
  deploy(uuid, uploadId, image) {
    const body = image !== undefined ? { image } : uploadId !== undefined ? { upload_id: uploadId } : undefined;
    return this.request('POST', `/v1/apps/${enc(uuid)}/deploy`, body);
  }

  async latestDeployment(uuid) {
    const page = await this.get(`/v1/apps/${enc(uuid)}/deployments?limit=1`);
    return page.data?.[0] ?? null;
  }

  deployment(uuid) {
    return this.get(`/v1/deployments/${enc(uuid)}`);
  }

  deployLogs(app, deployment, after) {
    return this.get(`/v1/apps/${enc(app)}/deployments/${enc(deployment)}/logs?after=${after}&limit=1000`);
  }

  runtimeLogs(app, { lines, since } = {}) {
    const q = new URLSearchParams();
    if (lines) q.set('lines', String(lines));
    if (since) q.set('since', since);
    return this.get(`/v1/apps/${enc(app)}/runtime-logs${q.size ? `?${q}` : ''}`);
  }

  envKeys(uuid) {
    return this.get(`/v1/apps/${enc(uuid)}/env`);
  }

  setEnv(uuid, variables, remove = []) {
    return this.request('PATCH', `/v1/apps/${enc(uuid)}/env`, { variables, remove });
  }
}

function enc(s) {
  return encodeURIComponent(s);
}

/**
 * PUTs a file to a presigned URL with exactly `Content-Length: size` and no other header: the
 * URL's signature covers `host` and `content-length` only.
 * @param {string} url @param {string} file @param {number} size
 */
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
