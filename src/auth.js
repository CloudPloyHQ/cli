import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';

import { USER_AGENT, unreachable } from './api.js';
import { locked, readConfig, writeConfig } from './config.js';
import { CliError, EXPLAIN, fromApi } from './errors.js';

const CLIENT_NAME = 'Command line tool (CLI)';

async function call(base, path, body, type) {
  let res;
  try {
    res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': type, 'User-Agent': USER_AGENT },
      body,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    throw unreachable(base, e);
  }
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = fromApi(res.status, data && { error: data.error });
    if (err.code === 'not_found') err.message = EXPLAIN.login_off;
    throw err;
  }
  return data;
}

async function tokens(base, client, fields) {
  const pair = await call(base, '/oauth/token', new URLSearchParams({ ...fields, client_id: client }), 'application/x-www-form-urlencoded');
  return {
    token: pair.access_token,
    scope: pair.scope,
    oauth: { issuer: base, client_id: client, refresh_token: pair.refresh_token, expires_at: Date.now() + pair.expires_in * 1000 },
  };
}

function page(ok) {
  const text = ok ? 'Signed in. You can close this tab and go back to the terminal.' : 'Sign-in did not finish. Go back to the terminal and run cloudploy login again.';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>CloudPloy CLI</title></head><body style="font-family:system-ui,sans-serif;max-width:420px;margin:96px auto;padding:0 16px"><p>${text}</p></body></html>`;
}

function refusal(query) {
  if (query.get('error') === 'access_denied') return new CliError('access_denied', EXPLAIN.access_denied);
  if (!query.get('code')) return new CliError('login_failed', EXPLAIN.login_failed);
  return null;
}

function listen(state, seconds) {
  return new Promise((ready, fail) => {
    let settle;
    const answer = new Promise((ok, no) => {
      settle = { ok, no };
    });
    answer.catch(() => {});
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method !== 'GET' || url.pathname !== '/callback') {
        res.writeHead(404, { connection: 'close' }).end();
        return;
      }
      const ours = url.searchParams.get('state') === state;
      const refused = ours && refusal(url.searchParams);
      res.writeHead(ours && !refused ? 200 : 400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' });
      res.end(page(ours && !refused));
      if (!ours) return;
      if (refused) settle.no(refused);
      else settle.ok(url.searchParams.get('code'));
    });
    server.on('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const timer = setTimeout(() => settle.no(new CliError('login_timeout', `Nobody approved the sign-in within ${seconds} s. Run \`cloudploy login\` again.`)), seconds * 1000);
      const close = () => {
        clearTimeout(timer);
        server.close();
        server.closeAllConnections();
      };
      ready({ redirect: `http://127.0.0.1:${server.address().port}/callback`, answer, close });
    });
  });
}

export async function browserLogin({ base, scope, seconds, show }) {
  const client = (await call(base, '/oauth/register', JSON.stringify({ client_name: CLIENT_NAME, redirect_uris: ['http://127.0.0.1/callback'] }), 'application/json')).client_id;
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(24).toString('base64url');
  const { redirect, answer, close } = await listen(state, seconds);
  try {
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: client,
      redirect_uri: redirect,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state,
      scope,
    });
    show(`${base}/oauth/authorize?${query}`);
    const code = await answer;
    return await tokens(base, client, { grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: verifier });
  } finally {
    close();
  }
}

export function renew(used, env) {
  return locked(env, async () => {
    const config = await readConfig(env);
    if (!config.oauth) throw new CliError('not_logged_in', EXPLAIN.not_logged_in);
    if (config.token !== used) return config;
    const { issuer, client_id: client, refresh_token: refresh } = config.oauth;
    let fresh;
    try {
      fresh = await tokens(issuer, client, { grant_type: 'refresh_token', refresh_token: refresh });
    } catch (e) {
      if (e.code === 'invalid_grant') throw new CliError('invalid_token', EXPLAIN.login_ended, { status: e.status });
      throw e;
    }
    Object.assign(config, { token: fresh.token, oauth: fresh.oauth });
    await writeConfig(config, env);
    return config;
  });
}

export async function revoke(oauth) {
  try {
    await call(oauth.issuer, '/oauth/revoke', new URLSearchParams({ token: oauth.refresh_token }), 'application/x-www-form-urlencoded');
    return true;
  } catch {
    return false;
  }
}
