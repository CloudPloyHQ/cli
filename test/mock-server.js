import http from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

import { list } from '../src/tar.js';

export const TOKEN = 'cp_test_0123456789abcdef';

export async function startMock() {
  const state = {
    apps: new Map(),
    pageSize: 100,
    uploads: new Map(),
    deployments: new Map(),
    databases: new Map(),
    databaseBodies: [],
    backups: new Map(),
    restoreBodies: [],
    importBodies: [],
    importsOff: null,
    importPutSize: null,
    importGone: false,
    importReads: 2,
    importError: null,
    importing: new Map(),
    servers: [],
    metrics: [],
    previews: [],
    registries: [],
    registryBodies: [],
    registriesOff: false,
    linkBodies: [],
    channels: [],
    channelBodies: [],
    channelsOff: false,
    channelFails: null,
    otel: { team: null, apps: new Map(), bodies: [] },
    otelOff: false,
    lastUpload: new Map(),
    env: new Map(),
    domains: new Map(),
    domainBodies: [],
    dnsOk: false,
    requests: [],
    idempotent: new Map(),
    dropAnswer: null,
    dropForever: false,
    busyOnce: null,
    puts: [],
    putFaults: [],
    putTries: 0,
    scaleBodies: [],
    maxReplicas: 3,
    ownAutoscale: false,
    metricsHistory: false,
    commands: new Map(),
    commandBodies: [],
    commandRun: { chunks: [''] },
    commandsOff: false,
    uploadError: null,
    failNext: false,
    finishAfter: 2,
    uploadsOff: false,
    apiOff: false,
    runtime: [{ at: '2026-12-09T13:01:00Z', line: 'listening on :8080' }],
    streams: [],
    scanCapped: false,
    oauth: {
      clients: new Map(),
      requests: new Map(),
      codes: new Map(),
      grants: [],
      authorizeQueries: [],
      tokenBodies: [],
      decision: 'approve',
      revokeOff: false,
    },
  };
  const secret = (prefix) => `${prefix}${randomBytes(32).toString('base64url')}`;
  const loopback = (uri) => {
    try {
      const u = new URL(uri);
      if (u.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return null;
      u.port = '';
      return u.href;
    } catch {
      return null;
    }
  };

  const server = http.createServer(async (req, res) => {
    const fault = req.method === 'PUT' && req.url.startsWith('/s3/') && (state.putTries += 1) && state.putFaults.shift();
    if (fault === 'drop') return req.once('data', () => req.socket.destroy());
    if (fault) {
      req.resume();
      const [status, code] = [fault, 'Fault'].flat();
      res.writeHead(status, { 'content-type': 'application/xml' });
      return res.end(`<Error><Code>${code}</Code></Error>`);
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    state.requests.push({ method: req.method, path, query: url.search, headers: req.headers });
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

    const o = state.oauth;
    const form = () => Object.fromEntries(new URLSearchParams(raw.toString('utf8')));
    if (req.method === 'POST' && path === '/oauth/register') {
      let reg;
      try {
        reg = JSON.parse(raw.toString('utf8'));
      } catch {
        return err(400, 'invalid_redirect_uri');
      }
      if (!Array.isArray(reg.redirect_uris) || !reg.redirect_uris.length || !reg.redirect_uris.every(loopback)) return err(400, 'invalid_redirect_uri');
      if (/cloudploy/i.test(String(reg.client_name).replace(/[^a-z]/gi, ''))) return err(400, 'invalid_client_metadata');
      const client = { client_id: secret('cpcl_'), client_name: reg.client_name ?? 'Unnamed client', redirect_uris: reg.redirect_uris };
      o.clients.set(client.client_id, client);
      return write(201, { ...client, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' });
    }
    if (req.method === 'GET' && path === '/oauth/authorize') {
      const q = Object.fromEntries(url.searchParams);
      o.authorizeQueries.push(q);
      const client = o.clients.get(q.client_id);
      if (!client) return err(400, 'invalid_client');
      if (!q.redirect_uri || !client.redirect_uris.some((u) => loopback(u) === loopback(q.redirect_uri))) return err(400, 'invalid_request');
      if (q.response_type !== 'code') return err(400, 'unsupported_response_type');
      if (!/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge ?? '') || q.code_challenge_method !== 'S256') return err(400, 'invalid_request');
      const words = (q.scope ?? 'read').split(' ').filter(Boolean);
      if (!words.includes('read') && !words.includes('write')) return err(400, 'invalid_scope');
      const id = secret('');
      o.requests.set(id, { ...q, scopes: words.includes('write') ? ['read', 'write'] : ['read'] });
      res.writeHead(302, { location: `http://127.0.0.1:${server.address().port}/oauth/consent?request=${id}` });
      return res.end();
    }
    if (req.method === 'GET' && path === '/oauth/consent') {
      const id = url.searchParams.get('request');
      const r = o.requests.get(id);
      if (!r) return err(404, 'not_found');
      o.requests.delete(id);
      const back = new URL(r.redirect_uri);
      if (o.decision === 'deny') back.searchParams.set('error', 'access_denied');
      else {
        const code = secret('cpc_');
        o.codes.set(code, r);
        back.searchParams.set('code', code);
      }
      if (r.state !== undefined) back.searchParams.set('state', o.decision === 'wrong_state' ? 'not-the-state' : r.state);
      back.searchParams.set('iss', `http://127.0.0.1:${server.address().port}`);
      res.writeHead(302, { location: back.href });
      return res.end();
    }
    if (req.method === 'POST' && path === '/oauth/token') {
      const f = form();
      o.tokenBodies.push(f);
      const pair = (g) => {
        Object.assign(g, { access: secret('cpo_'), refresh: secret('cpr_'), expired: false });
        return write(200, { access_token: g.access, token_type: 'Bearer', expires_in: 3600, refresh_token: g.refresh, scope: g.scopes.join(' ') });
      };
      if (f.grant_type === 'authorization_code') {
        const r = o.codes.get(f.code);
        o.codes.delete(f.code);
        const challenge = createHash('sha256').update(f.code_verifier ?? '').digest('base64url');
        if (!r || r.client_id !== f.client_id || r.redirect_uri !== f.redirect_uri || r.code_challenge !== challenge) {
          return write(400, { error: 'invalid_grant', error_description: 'The authorization code is unknown, already used or expired.' });
        }
        const g = { client_id: r.client_id, scopes: r.scopes, revoked: false };
        o.grants.push(g);
        return pair(g);
      }
      if (f.grant_type === 'refresh_token') {
        const g = o.grants.find((x) => !x.revoked && x.refresh === f.refresh_token && x.client_id === f.client_id);
        if (g) {
          g.prev = g.refresh;
          return pair(g);
        }
        for (const x of o.grants) if (x.prev === f.refresh_token) x.revoked = true;
        return write(400, { error: 'invalid_grant', error_description: 'The refresh token is unknown, expired, already used or revoked.' });
      }
      return err(400, 'unsupported_grant_type');
    }
    if (req.method === 'POST' && path === '/oauth/revoke') {
      if (o.revokeOff) return err(404, 'not_found');
      const { token } = form();
      if (token === undefined) return err(400, 'invalid_request');
      for (const g of o.grants) if (g.access === token || g.refresh === token) g.revoked = true;
      res.writeHead(200);
      return res.end();
    }
    const bearer = req.headers.authorization;
    if (bearer !== `Bearer ${TOKEN}` && !o.grants.some((g) => !g.revoked && !g.expired && bearer === `Bearer ${g.access}`)) return err(401, 'invalid_token');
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
      return send(200, { ...app, default_url: `https://${sub}.cloudploy.app`, primary_url: `https://${sub}.cloudploy.app`, custom_domains: [], scale: {
        replicas: app.replicas ?? 1,
        last_error: app.scaleError ?? null,
        ...(app.server_id === null || state.ownAutoscale ? { autoscale: app.autoscale ?? null } : {}),
      } });
    }
    if ((p = m(/^\/v1\/apps\/([^/]+)$/)) && req.method === 'DELETE') {
      if (!state.apps.has(p[1])) return err(404, 'not_found');
      if (url.searchParams.get('confirm') !== 'true') return err(422, 'confirm_required');
      if ([...state.deployments.values()].some((d) => d.app_uuid === p[1] && d.status === 'queued')) return err(409, 'deploy_in_progress');
      state.apps.delete(p[1]);
      return send(202, { app_uuid: p[1], status: 'deleting' });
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
    if ((p = m(/^\/v1\/apps\/([^/]+)\/rollback$/)) && req.method === 'POST') {
      const app = state.apps.get(p[1]);
      if (!app) return err(404, 'not_found');
      const deps = [...state.deployments.values()].filter((d) => d.app_uuid === p[1]);
      if (deps.some((d) => d.status === 'queued')) return err(409, 'deploy_in_progress');
      const good = deps.filter((d) => d.status === 'success');
      if (!good.length) {
        if (app.status !== 'failed') return err(409, 'rollback_unavailable');
        return send(202, { app_uuid: p[1], status: 'rolling_back' });
      }
      if (good.length < 2) return err(409, 'no_previous_image');
      const uuid = randomUUID();
      const fail = state.failNext;
      state.failNext = false;
      state.deployments.set(uuid, { uuid, app_uuid: p[1], upload_id: null, status: 'queued', type: 'rollback', branch: null,
        commit_hash: null, commit_message: good.at(-2).commit_message, created_at: '2026-12-09T13:00:00Z', polls: 0, fail, entries: [] });
      app.status = 'deploying';
      return send(202, { app_uuid: p[1], status: 'rolling_back', deployment: uuid });
    }
    if ((p = m(/^\/v1\/apps\/([^/]+)\/deployments$/)) && req.method === 'GET') {
      if (!state.apps.has(p[1])) return err(404, 'not_found');
      const deps = [...state.deployments.values()].filter((d) => d.app_uuid === p[1]).reverse();
      return send(200, { data: deps.slice(0, Number(url.searchParams.get('limit') ?? 50)).map(pub), next_cursor: null });
    }
    if ((p = m(/^\/v1\/apps\/([^/]+)\/deployments\/([^/]+)\/logs$/)) && req.method === 'GET') {
      const dep = state.deployments.get(p[2]);
      if (!dep || dep.app_uuid !== p[1]) return err(404, 'not_found');
      if (dep.logRemoved) return send(200, { lines: [], next_after: null, finished: true, log_removed: true });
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
    if ((p = m(/^\/v1\/apps\/([^/]+)\/deployments\/([^/]+)\/cancel$/)) && req.method === 'POST') {
      const dep = state.deployments.get(p[2]);
      if (!dep || dep.app_uuid !== p[1]) return err(404, 'not_found');
      if (dep.status !== 'queued') return err(409, 'not_queued');
      if (dep.type === 'resize') return err(409, 'not_cancellable');
      dep.status = 'cancelled';
      return send(200, pub(dep));
    }
    if ((p = m(/^\/v1\/apps\/([^/]+)\/scale$/)) && req.method === 'POST') {
      const app = state.apps.get(p[1]);
      if (!app) return err(404, 'not_found');
      state.scaleBodies.push(body);
      const cloud = app.server_id === null;
      const had = Boolean(app.autoscale);
      const shape = () => ({
        app_uuid: p[1],
        replicas: app.replicas ?? 1,
        max_replicas: state.maxReplicas,
        ...(cloud ? { size: app.size ?? 'tiny', autoscale: app.autoscale ?? null, sleep_when_idle: app.sleep ?? true } : {}),
        ...(!cloud && state.ownAutoscale && (had || app.autoscale) ? { autoscale: app.autoscale ?? null } : {}),
      });
      if (body.sleep_when_idle !== undefined) app.sleep = body.sleep_when_idle;
      if (body.sleep_when_idle !== undefined && body.replicas === undefined && !body.size && !body.autoscale) {
        return send(200, { ...shape(), status: 'saved' });
      }
      if (body.autoscale && !cloud && !state.ownAutoscale) return err(422, 'autoscale_cloud_only');
      if (body.autoscale && (cloud ? app.ownService : app.shared)) return err(422, 'autoscale_unavailable');
      if (body.replicas === undefined && !body.autoscale) return err(422, 'invalid_replicas');
      if (![...state.deployments.values()].some((d) => d.app_uuid === p[1])) return err(409, 'not_deployed');
      if (body.size && !cloud) return err(422, 'invalid_size');
      if (body.autoscale && !cloud && !state.metricsHistory) return err(422, 'autoscale_unavailable');
      const n = body.replicas ?? Math.min(Math.max(app.replicas ?? 1, body.autoscale.min), body.autoscale.max);
      if ((!cloud && body.autoscale ? body.autoscale.max : n) > state.maxReplicas) return send(422, { error: 'plan_limit', limit: state.maxReplicas });
      Object.assign(app, { replicas: n, size: body.size ?? app.size, autoscale: body.autoscale ?? null });
      return send(202, { ...shape(), status: 'scaling' });
    }
    if ((p = m(/^\/v1\/deployments\/([^/]+)$/)) && req.method === 'GET') {
      const dep = state.deployments.get(p[1]);
      if (!dep) return err(404, 'not_found');
      return send(200, pub(dep));
    }
    if ((p = m(/^\/v1\/apps\/([^/]+)\/commands(?:\/([^/]+)(\/cancel)?)?$/))) {
      const app = state.apps.get(p[1]);
      if (!app) return err(404, 'not_found');
      if (state.commandsOff) return err(409, 'app_commands_not_enabled');
      const open = (c) => c.status === 'queued' || c.status === 'running';
      const view = (c) => {
        if (open(c) && c.polls >= c.script.chunks.length && !c.script.hold) {
          Object.assign(c, { status: c.script.status ?? 'succeeded', exit_code: c.script.exit_code === undefined ? 0 : c.script.exit_code, error: c.script.error ?? null });
        } else if (c.status === 'queued' && c.polls) c.status = 'running';
        const { polls, script, app: _a, ...rest } = c;
        return {
          ...rest,
          output: script.chunks.slice(0, polls).join(''),
          started_at: polls ? '2026-12-24T10:00:01Z' : null,
          finished_at: open(c) ? null : '2026-12-24T10:00:05Z',
        };
      };
      if (!p[2] && req.method === 'POST') {
        state.commandBodies.push(body);
        const text = String(body.command ?? '').trim();
        const secs = body.timeout_seconds ?? 300;
        const deps = [...state.deployments.values()].filter((d) => d.app_uuid === p[1]);
        if (!text || text.length > 4096 || text.startsWith('-')) return err(422, 'invalid_command');
        if (!Number.isInteger(secs) || secs < 1 || secs > 1800) return err(422, 'invalid_timeout');
        if (app.server_id === null) return err(422, 'commands_unavailable_on_cloud');
        if (!deps.some((d) => d.status === 'success')) return err(409, 'app_not_deployed');
        if (deps.some((d) => d.status === 'queued')) return err(409, 'deploy_in_progress');
        if ([...state.commands.values()].some((c) => c.app === p[1] && open(c))) return err(409, 'command_in_progress');
        const c = {
          id: randomUUID(), app: p[1], status: 'queued', command: text, timeout_seconds: secs, exit_code: null, truncated: false, error: null,
          ran_by: 'Test', created_at: '2026-12-24T10:00:00Z', polls: 0, script: state.commandRun,
        };
        state.commands.set(c.id, c);
        return send(202, view(c));
      }
      const c = state.commands.get(p[2]);
      if (!c || c.app !== p[1]) return err(404, 'not_found');
      if (!p[3] && req.method === 'GET') {
        const fail = c.script.failReads?.shift();
        if (fail) return send(fail, { error: fail === 429 ? 'rate_limited' : 'unavailable' }, { 'retry-after': '1' });
        c.polls += 1;
        return send(200, view(c));
      }
      if (p[3] && req.method === 'POST') {
        if (!open(c)) return err(409, 'command_not_running');
        c.status = 'cancelled';
        return send(202, view(c));
      }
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
      const since = url.searchParams.get('since');
      const q = url.searchParams.get('q');
      const cursor = url.searchParams.get('cursor');
      if (q !== null && (!q.length || [...q].length > 200)) return err(400, 'invalid_request');
      const lines = state.runtime.filter((l) => (!since || Date.parse(l.at) > Date.parse(since)) && (q === null || l.line.toLowerCase().includes(q.toLowerCase())));
      const to = cursor === null ? lines.length : Number(cursor);
      const from = Math.max(0, to - Number(url.searchParams.get('lines') ?? 100));
      const searched = q === null && cursor === null ? {} : { ...(from > 0 ? { next_cursor: String(from) } : {}), scan_capped: state.scanCapped };
      return send(200, { running: true, lines: lines.slice(from, to), ...searched });
    }
    if ((p = m(/^\/v1\/apps\/([^/]+)\/runtime-logs\/stream$/)) && req.method === 'GET') {
      const next = state.streams.shift();
      if (!state.apps.has(p[1]) || !next) return err(404, 'not_found');
      if (next.error) return send(next.error[0], { error: next.error[1] }, { 'retry-after': '1' });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const chunk of next.chunks) {
        res.write(chunk);
        await new Promise((r) => setTimeout(r, 5));
      }
      if (next.drop) return req.socket.destroy();
      if (next.pings) {
        for (let i = 0; i < next.pings; i += 1) {
          await new Promise((r) => setTimeout(r, 50));
          res.write(': ping\n\n');
        }
        res.write(next.after);
      }
      if (!next.hold) res.end();
      return;
    }
    if ((p = m(/^\/v1\/apps\/([^/]+)\/domains(?:\/([^/]+)(\/verify|\/primary)?)?$/))) {
      const app = state.apps.get(p[1]);
      if (!app) return err(404, 'not_found');
      const host = `${app.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-abc123.cloudploy-apps.link`;
      const mine = () => [...state.domains.values()].filter((d) => d.app === p[1]);
      const view = ({ app: _a, ...d }) => ({
        ...d,
        ssl_enabled: d.status === 'active',
        dns_verified: d.status === 'active',
        error: null,
        ssl_expires_at: null,
        cdn: null,
        ownership: d.status === 'active' ? 'proven' : 'waiting_for_txt',
        txt_record: d.status === 'active' ? null : { name: `_cloudploy-verify.${d.domain}`, value: 'cloudploy-verify=t1' },
      });
      const records = (d) =>
        d.status === 'active'
          ? []
          : d.type === 'root'
            ? [
                { type: 'CNAME', name: '@', value: host, description: 'Recommended for most DNS providers.' },
                { type: 'A', name: '@', value: '203.0.113.7', description: 'For providers without CNAME at the apex.' },
              ]
            : [{ type: 'CNAME', name: d.domain.split('.')[0], value: host, description: 'Point the subdomain at the app.' }];
      if (!p[2] && req.method === 'GET') {
        return send(200, {
          domains: mine().map(view),
          instructions: mine().filter((d) => d.status !== 'active').map((d) => ({ domain: d.domain, records: records(d), in_cloudflare: false })),
          expected_a_record: '203.0.113.7',
          expected_cname: host,
          cloudflare_connected: false,
          cloudflare_reconnect: false,
          cloudflare_reconnect_url: null,
          redirect_default_to_custom: false,
          busy: false,
          domain_error: null,
          can_manage: true,
        });
      }
      if (!p[2] && req.method === 'POST') {
        state.domainBodies.push(body);
        const name = String(body.domain ?? '').trim().toLowerCase();
        if (!/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(name)) return err(422, 'invalid_domain');
        const had = state.domains.get(name);
        if (had && had.app !== p[1]) return err(422, 'domain_in_use');
        const d = had ?? { app: p[1], domain: name, status: 'pending', is_primary: Boolean(body.is_primary), type: name.split('.').length > 2 ? 'subdomain' : 'root' };
        state.domains.set(name, d);
        return send(had ? 200 : 201, {
          domain: view(d),
          cloudflare_dns: null,
          cloudflare_connect_url: null,
          records: records(d),
          next: 'Create both DNS records shown in records, then call verify_domain.',
        });
      }
      const d = state.domains.get(decodeURIComponent(p[2] ?? ''));
      if (!d || d.app !== p[1]) return err(404, 'domain_not_found');
      if (p[3] === '/primary' && req.method === 'POST') {
        if (d.status !== 'active') return err(422, 'domain_not_verified');
        for (const x of mine()) x.is_primary = x === d;
        return send(202);
      }
      if (p[3] && req.method === 'POST') {
        if (state.dnsOk) d.status = 'active';
        return send(200, {
          domain: d.domain,
          status: state.dnsOk ? 'verified' : 'failed',
          message: state.dnsOk ? 'The domain points at the app.' : `No CNAME record for ${d.domain} yet.`,
          domain_status: d.status,
          expected_a_record: '203.0.113.7',
          expected_cname: host,
          ownership: view(d).ownership,
          txt_record: view(d).txt_record,
          next: state.dnsOk ? 'Verified. Call list_domains until ssl_enabled is true.' : 'Not live yet: call verify_domain again in a few minutes.',
        });
      }
      if (!p[3] && req.method === 'DELETE') {
        if (d.is_primary) return err(422, 'primary_domain');
        state.domains.delete(d.domain);
        return send(200, { domain: d.domain, cloudflare_record: 'elsewhere', message: 'Removed.' });
      }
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
    if (req.method === 'GET' && path === '/v1/databases') return send(200, { data: [...state.databases.values()] });
    if (req.method === 'POST' && path === '/v1/databases') {
      state.databaseBodies.push(body);
      const versions = { postgres: ['17', '16'], mysql: ['8.4'], redis: ['8'] }[body.kind];
      if (!versions) return err(422, 'invalid_kind');
      if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/.test(body.name ?? '')) return err(422, 'invalid_name');
      if ([...state.databases.values()].some((d) => d.name.toLowerCase() === body.name.toLowerCase())) return err(422, 'name_taken');
      if (!versions.includes(body.version ?? versions[0])) return err(422, 'invalid_version');
      if (![256, 512, 1024, 2048].includes(body.memory_mb ?? 512)) return err(422, 'invalid_memory');
      const cloud = body.target === 'cloud';
      if (cloud ? body.server_id !== undefined : body.target && body.target !== 'server') return err(422, 'invalid_target');
      if (!cloud && body.server_id === undefined) return err(422, 'server_id_required');
      if (!cloud && body.server_id !== 7) return err(404, 'server_not_found');
      const public_id = randomUUID().slice(0, 8);
      const d = {
        id: state.databases.size + 1, public_id, name: body.name, kind: body.kind, version: body.version ?? versions[0], status: 'creating',
        operation: 'create', memory_mb: body.memory_mb ?? 512, target: cloud ? 'cloud' : 'server', server_id: cloud ? null : 7,
        server_name: cloud ? 'CloudPloy Cloud' : 'box', cloud, host: `db-${public_id}`, port: 5432, links: [], created_at: '2026-12-09T13:00:00Z',
      };
      state.databases.set(public_id, d);
      return send(202, d);
    }
    if ((p = m(/^\/v1\/databases\/([^/]+)$/)) && req.method === 'GET') {
      const d = state.databases.get(p[1]);
      if (!d) return err(404, 'not_found');
      const left = state.importing.get(p[1]);
      if (left !== undefined) state.importing.set(p[1], left - 1);
      if (left === 1) {
        state.importing.delete(p[1]);
        Object.assign(d, { status: 'running', operation: null, last_error: state.importError });
      }
      return send(200, d);
    }
    if ((p = m(/^\/v1\/databases\/([^/]+)\/imports(?:\/([^/]+)\/restore)?$/)) && req.method === 'POST') {
      const d = state.databases.get(p[1]);
      if (!d) return err(404, 'not_found');
      const off = state.importsOff;
      if (off === 'rate_limited') return send(429, { error: off }, { 'retry-after': '3600' });
      if (off) return err(off === 'uploads_unavailable' ? 503 : 409, off);
      if (!['postgres', 'mysql'].includes(d.kind)) return err(422, 'import_not_supported');
      if (!p[2]) {
        state.importBodies.push(body);
        if (!Number.isInteger(body.size) || body.size <= 0) return err(422, 'invalid_size');
        if (body.size > 5 * 1024 ** 3) return err(413, 'import_too_large');
        const id = randomUUID();
        state.uploads.set(id, { database: p[1], size: state.importPutSize ?? body.size, body: null });
        return send(201, {
          import_id: id,
          put_url: `${base}/s3/${id}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-SignedHeaders=content-length%3Bhost&X-Amz-Signature=sig`,
          method: 'PUT',
          size: body.size,
          put_expires_at: '2026-12-09T14:00:00Z',
        });
      }
      state.restoreBodies.push(body);
      if (body.confirm_name !== d.name) return err(422, 'confirm_name_required');
      if (d.status !== 'running') return err(409, 'database_not_running');
      const up = state.uploads.get(p[2]);
      if (state.importGone || up?.database !== p[1] || !up.body) return err(404, 'import_not_found');
      Object.assign(d, { status: 'restoring', operation: 'restore' });
      state.importing.set(p[1], state.importReads);
      return send(202, d);
    }
    if ((p = m(/^\/v1\/databases\/([^/]+)\/backups(?:\/([^/]+)\/restore)?$/))) {
      const d = state.databases.get(p[1]);
      if (!d) return err(404, 'not_found');
      const mine = state.backups.get(p[1]) ?? [];
      const listed = () => ({ data: [...mine].reverse(), bucket: mine.length ? 'cloudploy-backups-test' : null, enabled: true, hour: 3, retention_days: 7 });
      if (!p[2] && req.method === 'GET') return send(200, listed());
      if (req.method === 'POST' && d.status !== 'running') return err(409, 'database_not_running');
      if (!p[2] && req.method === 'POST') {
        if (mine.filter((b) => b.trigger === 'manual').length >= 3) return send(429, { error: 'too_many_backups_today' }, { 'retry-after': '3600' });
        mine.push({ id: 100 + mine.length, trigger: 'manual', format: 'dump', status: 'running', size_bytes: null, files_size_bytes: null,
          started_at: '2026-12-09T13:00:00Z', finished_at: null, expires_at: null, error: null });
        state.backups.set(p[1], mine);
        return send(202, listed());
      }
      if (p[2] && req.method === 'POST') {
        state.restoreBodies.push(body);
        if (!/^\d+$/.test(p[2])) return err(400, 'invalid_request');
        if (body.confirm_name !== d.name) return err(422, 'confirm_name_required');
        const b = mine.find((x) => String(x.id) === p[2]);
        if (!b) return err(404, 'backup_not_found');
        if (b.status !== 'done') return err(409, 'backup_not_ready');
        return send(202, { ...d, operation: 'restore' });
      }
    }
    if ((p = m(/^\/v1\/registries(?:\/([^/]+))?$/))) {
      if (state.registriesOff) return err(404, 'not_found');
      const listed = () => ({ registries: state.registries, can_manage: true });
      if (!p[1] && req.method === 'GET') return send(200, listed());
      if (!p[1] && req.method === 'POST') {
        state.registryBodies.push(body);
        const host = String(body.host ?? '').trim().toLowerCase();
        if (!/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(host)) return err(422, 'invalid_registry');
        if (!body.username || body.username.length > 255) return err(422, 'invalid_username');
        if (String(body.password ?? '').length < 6) return err(422, 'invalid_password');
        if (body.password === 'wrong-password') return err(422, 'registry_auth_failed');
        if (host === 'down.example.com') return err(422, 'registry_unreachable');
        const had = state.registries.find((r) => r.host === host);
        if (!had && state.registries.length >= 20) return err(422, 'too_many_registries');
        const saved = { id: had?.id ?? (state.registrySeq = (state.registrySeq ?? 0) + 1), host, username: body.username, verified: host !== 'registry.example.com', created_at: '2026-12-24T10:00:00Z' };
        state.registries = [...state.registries.filter((r) => r !== had), saved];
        return send(200, listed());
      }
      const at = state.registries.findIndex((r) => String(r.id) === p[1]);
      if (p[1] && req.method === 'DELETE') {
        if (at < 0) return err(404, 'not_found');
        state.registries.splice(at, 1);
        return send(200, listed());
      }
    }
    if (req.method === 'GET' && path === '/v1/servers') {
      const from = Number(url.searchParams.get('cursor') ?? 0);
      const to = from + Math.min(state.pageSize, Number(url.searchParams.get('limit') ?? 50));
      return send(200, { data: state.servers.slice(from, to), next_cursor: to < state.servers.length ? String(to) : null });
    }
    if ((p = m(/^\/v1\/databases\/([^/]+)$/)) && req.method === 'DELETE') {
      const d = state.databases.get(p[1]);
      if (!d) return err(404, 'not_found');
      if (url.searchParams.get('confirm_name') !== d.name) return err(422, 'confirm_name_required');
      if (d.links.length && url.searchParams.get('unlink_apps') !== 'true') return err(409, 'database_linked');
      Object.assign(d, { status: 'deleting', links: [] });
      return send(202, d);
    }
    if ((p = m(/^\/v1\/databases\/([^/]+)\/(stop|start|rotate-password)$/)) && req.method === 'POST') {
      const d = state.databases.get(p[1]);
      if (!d) return err(404, 'not_found');
      if (p[2] === 'stop' && d.status === 'stopped') return err(409, 'database_already_stopped');
      if (p[2] === 'start' && d.status !== 'stopped') return err(409, 'database_not_stopped');
      if (p[2] === 'rotate-password' && d.status !== 'running') return err(409, 'database_not_running');
      if (p[2] !== 'rotate-password') d.status = p[2] === 'stop' ? 'stopped' : 'running';
      return send(202, { ...d, operation: p[2].replace('-', '_') });
    }
    if ((p = m(/^\/v1\/servers\/([^/]+)\/(start|stop)$/)) && req.method === 'POST') {
      const s = state.servers.find((x) => String(x.id) === p[1]);
      if (!s) return err(404, 'not_found');
      if (!s.provider) return err(422, 'unsupported_server');
      if (p[2] === 'start' && s.status !== 'stopped') return err(409, 'not_stopped');
      if (p[2] === 'stop' && s.status !== 'running') return err(409, 'not_running');
      s.status = p[2] === 'start' ? 'running' : 'stopped';
      return send(202, { server_id: s.id, status: p[2] === 'start' ? 'starting' : 'stopping' });
    }
    if ((p = m(/^\/v1\/apps\/([^/]+)\/metrics$/)) && req.method === 'GET') {
      const app = state.apps.get(p[1]);
      if (!app) return err(404, 'not_found');
      if (app.server_id !== null) return err(409, 'not_cloud');
      const minutes = Number(url.searchParams.get('minutes') ?? 60);
      return send(200, { minutes, period_seconds: minutes <= 180 ? 60 : 300, points: state.metrics });
    }
    if ((p = m(/^\/v1\/apps\/([^/]+)\/previews$/)) && req.method === 'GET') {
      if (!state.apps.has(p[1])) return err(404, 'not_found');
      return send(200, {
        settings: { enabled: state.previews.length > 0, database: 'none', variables: [], per_app: 5, per_team: 20 },
        data: state.previews.filter((v) => v.of === p[1]).map(({ of: _of, ...v }) => v),
      });
    }
    if ((p = m(/^\/v1\/alert-channels(?:\/([^/]+)(\/test)?)?$/))) {
      if (state.channelsOff) return err(409, 'alert_channels_not_enabled');
      if (!p[1] && req.method === 'GET') return send(200, { channels: state.channels });
      if (!p[1] && req.method === 'POST') {
        state.channelBodies.push(body);
        const hosts = { slack: 'https://hooks.slack.com/', discord: 'https://discord.com/api/webhooks/', webhook: 'https://' };
        const types = ['deploy_failed', 'app_down', 'server_unreachable', 'backup_failed', 'certificate_failed', 'disk_nearly_full'];
        if (!Object.hasOwn(hosts, body.kind)) return err(422, 'invalid_alert_channel_kind');
        if (!String(body.url ?? '').startsWith(hosts[body.kind])) return err(422, 'invalid_alert_channel_url');
        if ((body.kinds ?? []).some((k) => !types.includes(k))) return err(422, 'unknown_type');
        if ((body.name ?? '').length > 60) return err(422, 'invalid_alert_channel_name');
        if (state.channels.length >= 10) return err(409, 'alert_channel_limit');
        state.channelSeq = (state.channelSeq ?? 0) + 1;
        const c = {
          id: `ch_${String(state.channelSeq).padStart(12, '0')}`, kind: body.kind, name: body.name || body.kind[0].toUpperCase() + body.kind.slice(1),
          url: `${new URL(body.url).origin}/***`, kinds: body.kinds ?? [], enabled: true, consecutive_failures: 0, created_at: '2026-12-24T10:00:00Z',
          last_delivered_at: null, last_failed_at: null, last_error: null,
        };
        state.channels.push(c);
        return send(201, { ...c, ...(c.kind === 'webhook' ? { secret: `whsec_${(randomUUID() + randomUUID()).replaceAll('-', '')}` } : {}) });
      }
      const at = state.channels.findIndex((c) => c.id === p[1]);
      if (at < 0) return err(404, 'not_found');
      if (p[2] && req.method === 'POST') {
        const c = state.channels[at];
        if (state.channelFails && c.last_failed_at) return err(429, 'recently_checked');
        if (state.channelFails) c.last_failed_at = '2026-12-24T10:01:00Z';
        return send(200, { delivered: !state.channelFails, error: state.channelFails });
      }
      if (!p[2] && req.method === 'DELETE') {
        state.channels.splice(at, 1);
        return send(204);
      }
    }
    if ((p = m(/^\/v1(?:\/apps\/([^/]+))?\/otel-export$/)) && ['GET', 'PUT'].includes(req.method)) {
      if (p[1] && !state.apps.has(p[1])) return err(404, 'not_found');
      if (state.otelOff) return err(409, 'otel_export_not_enabled');
      const o = state.otel;
      if (req.method === 'PUT') {
        o.bodies.push(body);
        const endpoint = (body.endpoint ?? '').trim().replace(/\/+$/, '');
        const old = p[1] ? o.apps.get(p[1]) : o.team;
        let saved = body.enabled === false && p[1] ? { endpoint: null } : null;
        if (endpoint && body.enabled !== false) {
          if (endpoint.includes('***')) return err(422, 'invalid_input');
          if (!/^https:\/\/(?=[^/:]*[a-z])[a-z0-9.-]+(:\d+)?(\/[^&|()<>*`;\s]*)?$/i.test(endpoint)) return err(422, 'invalid_otel_endpoint');
          const protocol = body.protocol ?? 'http/protobuf';
          if (!['http/protobuf', 'grpc'].includes(protocol)) return err(422, 'invalid_otel_protocol');
          const ok = (pairs, max) => Object.keys(pairs).length <= max && Object.entries(pairs).every(([k, v]) => /^[A-Za-z0-9._-]{1,100}$/.test(k) && v.length >= 1 && v.length <= 2000);
          if (body.headers && !ok(body.headers, 10)) return err(422, 'invalid_otel_headers');
          const resource_attributes = body.resource_attributes ?? {};
          if (!ok(resource_attributes, 20)) return err(422, 'invalid_otel_resource_attributes');
          const header_names = body.headers ? Object.keys(body.headers).sort() : old?.endpoint === endpoint ? old.header_names : [];
          saved = { endpoint, protocol, header_names, resource_attributes };
        }
        if (!p[1]) o.team = saved;
        else if (saved) o.apps.set(p[1], saved);
        else o.apps.delete(p[1]);
      }
      const own = p[1] && o.apps.get(p[1]);
      const s = own || o.team || {};
      return send(200, {
        source: own ? 'app' : o.team ? 'team' : 'none',
        enabled: Boolean(s.endpoint),
        endpoint: s.endpoint?.replace(/[A-Za-z0-9_-]{24,}/g, '***') ?? null,
        protocol: s.protocol ?? null,
        header_names: s.header_names ?? [],
        resource_attributes: s.resource_attributes ?? {},
      });
    }
    if ((p = m(/^\/v1\/databases\/([^/]+)\/links$/)) && req.method === 'POST') {
      const d = state.databases.get(p[1]);
      if (!d) return err(404, 'not_found');
      state.linkBodies.push(body);
      const app = state.apps.get(body.app);
      if (!app) return err(404, 'app_not_found');
      if (d.links.some((l) => l.app_uuid === body.app)) return err(409, 'already_linked');
      const name = body.var_name ?? (d.kind === 'redis' ? 'REDIS_URL' : 'DATABASE_URL');
      if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(name)) return err(422, 'invalid_var_name');
      if (d.server_id !== app.server_id) return err(422, 'different_server');
      d.links.push({ app_uuid: body.app, app_name: app.name, var_name: name });
      return send(200, { database: d, next: 'Deploy the app to apply.' });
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
