import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

import { list } from '../src/tar.js';

export const TOKEN = 'cp_test_0123456789abcdef';

export async function startMock() {
  const state = {
    apps: new Map(),
    pageSize: 100,
    uploads: new Map(),
    deployments: new Map(),
    lastUpload: new Map(),
    env: new Map(),
    requests: [],
    idempotent: new Map(),
    dropAnswer: null,
    dropForever: false,
    busyOnce: null,
    puts: [],
    uploadError: null,
    failNext: false,
    finishAfter: 2,
    uploadsOff: false,
    apiOff: false,
  };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    state.requests.push({ method: req.method, path, headers: req.headers });
    const key = req.method === 'POST' ? req.headers['idempotency-key'] : undefined;
    const write = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    const send = (status, body, headers = {}) => {
      if (key && ![401, 405, 429].includes(status) && status < 500) state.idempotent.set(key, { hash: `${path}\n${raw}`, status, body });
      if (req.method === 'POST' && state.dropAnswer?.test(path)) {
        if (!state.dropForever) state.dropAnswer = null;
        return req.socket.destroy();
      }
      write(status, body, headers);
    };
    const err = (status, code, extra = {}) => send(status, { error: code, ...extra });

    if (path.startsWith('/s3/')) {
      if (req.method !== 'PUT') return err(405, 'method_not_allowed');
      const id = path.slice(4);
      const up = state.uploads.get(id);
      if (!up || url.searchParams.get('X-Amz-Signature') !== 'sig') return err(403, 'SignatureDoesNotMatch');
      const extra = Object.keys(req.headers).filter((h) => !['host', 'content-length', 'connection'].includes(h));
      if (req.headers['transfer-encoding'] || Number(req.headers['content-length']) !== up.size || raw.length !== up.size) {
        res.writeHead(403, { 'content-type': 'application/xml' });
        res.end('<Error><Code>SignatureDoesNotMatch</Code></Error>');
        return;
      }
      up.body = raw;
      state.puts.push({ id, size: raw.length, extraHeaders: extra });
      res.writeHead(200);
      res.end();
      return;
    }

    if (req.headers.authorization !== `Bearer ${TOKEN}`) return err(401, 'invalid_token');
    if (state.apiOff) return err(404, 'not_found');
    let body = {};
    if (raw.length) {
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        return err(400, 'invalid_request');
      }
    }
    if (key !== undefined) {
      if (!/^[\x21-\x7e]{1,255}$/.test(key)) return write(400, { error: 'invalid_idempotency_key' });
      if (state.busyOnce?.test(path)) {
        state.busyOnce = null;
        return write(409, { error: 'idempotency_request_in_progress' });
      }
      const kept = state.idempotent.get(key);
      if (kept && kept.hash !== `${path}\n${raw}`) return write(422, { error: 'idempotency_key_reused' });
      if (kept && state.dropAnswer?.test(path)) return req.socket.destroy();
      if (kept) return write(kept.status, kept.body, { 'idempotent-replayed': 'true' });
    }
    const base = `http://127.0.0.1:${server.address().port}`;
    const m = (re) => re.exec(path);
    let p;

    if (req.method === 'GET' && path === '/v1/account') {
      return send(200, { user: { name: 'Test', email: 'test@example.com' }, team: { id: 'tm_1', name: 'Test team', slug: 'test-team' } });
    }
    if (req.method === 'GET' && path === '/v1/apps') {
      const all = [...state.apps.values()];
      const from = Number(url.searchParams.get('cursor') ?? 0);
      const to = from + Math.min(state.pageSize, Number(url.searchParams.get('limit') ?? 50));
      return send(200, { data: all.slice(from, to), next_cursor: to < all.length ? String(to) : null });
    }
    if (req.method === 'POST' && path === '/v1/apps') {
      if (body.git_repository) return err(422, 'invalid_repository');
      if (body.image !== undefined && !/^[a-z0-9][a-z0-9./:_@-]*$/.test(body.image)) return err(422, 'invalid_image');
      if (state.uploadsOff && !body.image) return err(503, 'uploads_unavailable');
      if (body.image && !body.name) body.name = body.image.split('/').pop().split(':')[0];
      if (!body.name) return err(422, 'name_required');
      if (body.target === 'server' && body.server_id !== 7) return err(404, 'server_not_found');
      const uuid = randomUUID();
      const app = {
        uuid,
        name: body.name.slice(0, 24),
        type: 'custom',
        status: 'creating',
        domain: null,
        url: null,
        server_id: body.target === 'server' ? body.server_id : null,
        target: body.target === 'server' ? 'server' : 'cloud',
        last_deployed_at: null,
        git_repository: null,
        git_branch: null,
        image: body.image ?? null,
        port: body.port ?? null,
      };
      state.apps.set(uuid, app);
      state.env.set(uuid, new Map());
      return send(201, { app, detection: null, deployment: null, deploy_error: null });
    }
    if ((p = m(/^\/v1\/apps\/([^/]+)$/)) && req.method === 'GET') {
      const app = state.apps.get(p[1]);
      if (!app) return err(404, 'not_found');
      const sub = `${app.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-abc123`;
      return send(200, { ...app, default_url: `https://${sub}.cloudploy.app`, primary_url: `https://${sub}.cloudploy.app`, custom_domains: [], scale: { replicas: 1 } });
    }
    if ((p = m(/^\/v1\/apps\/([^/]+)\/uploads$/)) && req.method === 'POST') {
      if (!state.apps.has(p[1])) return err(404, 'not_found');
      if (state.uploadError) {
        const code = state.uploadError;
        state.uploadError = null;
        return err(code === 'uploads_unavailable' ? 503 : 409, code);
      }
      if (!Number.isInteger(body.size) || body.size <= 0) return err(422, 'invalid_size');
      if (body.size > 200 * 1024 * 1024) return err(413, 'upload_too_large');
      const id = randomUUID();
      state.uploads.set(id, { app: p[1], size: body.size, body: null });
      return send(201, {
        upload_id: id,
        put_url: `${base}/s3/${id}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-SignedHeaders=content-length%3Bhost&X-Amz-Signature=sig`,
        method: 'PUT',
        size: body.size,
        put_expires_at: '2026-12-09T14:00:00Z',
        expires_at: '2026-12-16T13:00:00Z',
      });
    }
    if ((p = m(/^\/v1\/apps\/([^/]+)\/deploy$/)) && req.method === 'POST') {
      const app = state.apps.get(p[1]);
      if (!app) return err(404, 'not_found');
      if (body.image !== undefined && !app.image) return err(422, 'not_an_image_app');
      if (app.image) {
        if (body.image !== undefined) {
          if (!/^[a-z0-9][a-z0-9./:_@-]*$/.test(body.image)) return err(422, 'invalid_image');
          app.image = body.image;
        }
        const uuid = randomUUID();
        const dep = { uuid, app_uuid: p[1], upload_id: null, image: app.image, status: 'queued', type: 'deploy', branch: null,
          commit_hash: null, commit_message: `Image ${app.image}`, created_at: '2026-12-09T13:00:00Z', polls: 0, fail: false, entries: [] };
        state.deployments.set(uuid, dep);
        app.status = 'deploying';
        return send(202, pub(dep));
      }
      const uploadId = body.upload_id ?? state.lastUpload.get(p[1]);
      if (!uploadId) return err(422, 'upload_required');
      const up = state.uploads.get(uploadId);
      if (!body.upload_id && (!up || up.expired)) return err(422, 'upload_required');
      if (!up || up.app !== p[1]) return err(404, 'upload_not_found');
      if (!up.body) return err(409, 'upload_incomplete');
      let entries;
      try {
        entries = list(gunzipSync(up.body));
      } catch {
        return err(422, 'not_a_tarball');
      }
      if (entries.some((e) => e.path.startsWith('/') || e.path.split('/').includes('..'))) return err(422, 'unsafe');
      const uuid = randomUUID();
      const fail = state.failNext;
      state.failNext = false;
      state.lastUpload.set(p[1], uploadId);
      const dep = {
        uuid,
        app_uuid: p[1],
        upload_id: uploadId,
        status: 'queued',
        type: 'deploy',
        branch: null,
        commit_hash: null,
        commit_message: 'Folder upload',
        created_at: '2026-12-09T13:00:00Z',
        polls: 0,
        fail,
        entries,
      };
      state.deployments.set(uuid, dep);
      app.status = 'deploying';
      return send(202, pub(dep));
    }
    if ((p = m(/^\/v1\/apps\/([^/]+)\/deployments$/)) && req.method === 'GET') {
      const deps = [...state.deployments.values()].filter((d) => d.app_uuid === p[1]).reverse();
      return send(200, { data: deps.slice(0, Number(url.searchParams.get('limit') ?? 50)).map(pub), next_cursor: null });
    }
    if ((p = m(/^\/v1\/apps\/([^/]+)\/deployments\/([^/]+)\/logs$/)) && req.method === 'GET') {
      const dep = state.deployments.get(p[2]);
      if (!dep || dep.app_uuid !== p[1]) return err(404, 'not_found');
      const after = Number(url.searchParams.get('after') ?? 0);
      dep.polls += 1;
      const all = [
        { seq: 1, step: 'fetch', stream: 'info', line: `Folder upload: ${dep.entries.length} entries`, at: '2026-12-09T13:00:01Z' },
        { seq: 2, step: 'build', stream: 'out', line: 'Building image', at: '2026-12-09T13:00:02Z' },
      ];
      if (dep.polls >= state.finishAfter) {
        all.push(dep.fail
          ? { seq: 3, step: 'build', stream: 'err', line: 'error: build failed', at: '2026-12-09T13:00:03Z' }
          : { seq: 3, step: 'release', stream: 'info', line: 'Live', at: '2026-12-09T13:00:03Z' });
        dep.status = dep.fail ? 'failed' : 'success';
        state.apps.get(dep.app_uuid).status = dep.fail ? 'failed' : 'running';
      }
      return send(200, { lines: all.filter((l) => l.seq > after), next_after: null, finished: dep.polls >= state.finishAfter });
    }
    if ((p = m(/^\/v1\/deployments\/([^/]+)$/)) && req.method === 'GET') {
      const dep = state.deployments.get(p[1]);
      if (!dep) return err(404, 'not_found');
      return send(200, pub(dep));
    }
    if ((p = m(/^\/v1\/apps\/([^/]+)\/(restart|stop|start)$/)) && req.method === 'POST') {
      const app = state.apps.get(p[1]);
      if (!app) return err(404, 'not_found');
      const deps = [...state.deployments.values()].filter((d) => d.app_uuid === p[1]);
      if (p[2] === 'start') {
        if (app.status !== 'stopped') return err(409, 'not_stopped');
        app.status = 'running';
        return send(202, { app_uuid: p[1], status: 'starting' });
      }
      if (app.status === 'stopped') return err(409, p[2] === 'stop' ? 'already_stopped' : 'app_stopped');
      if (!deps.length) return err(409, 'not_deployed');
      if (deps.some((d) => d.status === 'queued')) return err(409, 'deploy_in_progress');
      app.status = p[2] === 'stop' ? 'stopped' : 'maintenance';
      return send(202, { app_uuid: p[1], status: p[2] === 'stop' ? 'stopping' : 'restarting' });
    }
    if ((p = m(/^\/v1\/apps\/([^/]+)\/runtime-logs$/)) && req.method === 'GET') {
      if (!state.apps.has(p[1])) return err(404, 'not_found');
      return send(200, { running: true, lines: [{ at: '2026-12-09T13:01:00Z', line: 'listening on :8080' }] });
    }
    if ((p = m(/^\/v1\/apps\/([^/]+)\/env$/))) {
      const env = state.env.get(p[1]);
      if (!env) return err(404, 'not_found');
      if (req.method === 'GET') {
        const variables = [...env.entries()].sort().map(([key, v]) => ({ key, secret: v.secret, empty: v.value === '', required: false }));
        return send(200, { app_uuid: p[1], variables, database_keys: [] });
      }
      if (req.method === 'PATCH') {
        const issues = [];
        (body.variables ?? []).forEach((v, index) => {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(v.key)) issues.push({ index, key: null, code: 'invalid_key' });
        });
        if (issues.length) return send(422, { error: 'invalid_variables', issues });
        const out = { app_uuid: p[1], created: [], updated: [], removed: [] };
        for (const v of body.variables ?? []) {
          (env.has(v.key) ? out.updated : out.created).push(v.key);
          env.set(v.key, { value: v.value, secret: Boolean(v.is_encrypted) });
        }
        for (const k of body.remove ?? []) if (env.delete(k)) out.removed.push(k);
        return send(200, out);
      }
    }
    return err(404, 'not_found');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => server.close(r)),
  };
}

function pub(d) {
  const { polls: _p, fail: _f, entries: _e, ...rest } = d;
  return { ...rest, started_at: null, finished_at: null, duration: d.status === 'success' ? 12 : null, author: 'Test' };
}
