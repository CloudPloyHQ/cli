import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EXPLAIN, fromApi } from '../src/errors.js';
import { startMock, TOKEN } from './mock-server.js';
import { run } from './helpers.js';

const EVERY = ['invalid_token', 'sso_required', 'not_found', 'rate_limited', 'db_unavailable', 'internal_error', 'invalid_request'];
const WRITE = ['insufficient_scope', 'forbidden', 'engine_not_enabled'];
const BUSY = ['app_deleting', 'teardown_in_progress', 'deploy_in_progress'];

const ROUTES = {
  'GET /v1/account': [],
  'GET /v1/registries': ['insufficient_scope', 'forbidden', 'unavailable'],
  'POST /v1/registries': [
    'insufficient_scope', 'forbidden', 'invalid_registry', 'invalid_username', 'invalid_password', 'registry_auth_failed', 'registry_unreachable',
    'too_many_registries', 'unavailable',
  ],
  'DELETE /v1/registries/{id}': ['insufficient_scope', 'forbidden', 'unavailable'],
  'GET /v1/apps': ['invalid_cursor', 'project_not_found', 'environment_not_found'],
  'POST /v1/apps': [
    ...WRITE, 'server_not_found', 'git_provider_not_found', 'repository_not_found', 'git_reconnect_required',
    'database_offer_not_enabled', 'databases_not_enabled', 'database_limit_reached', 'server_database_limit_reached',
    'invalid_repository', 'name_required', 'invalid_branch', 'invalid_type', 'unsupported_app', 'invalid_subdomain',
    'subdomain_reserved', 'subdomain_taken', 'server_unavailable', 'git_provider_mismatch', 'plan_limit',
    'cloud_not_supported', 'server_memory_low', 'cloud_unavailable', 'spend_cap_reached', 'limit_reached',
    'invalid_target', 'cloudploy_server_needed', 'card_required', 'card_already_used', 'billing_unavailable',
    'size_not_allowed', 'invalid_size', 'server_required', 'any_git_url_needs_server', 'image_with_repository',
    'invalid_image', 'invalid_port', 'invalid_input', 'target_required', 'same_environment', 'project_not_found',
    'environment_not_found', 'settings_not_enabled', 'settings_unsupported', 'git_provider_unavailable',
    'uploads_unavailable', 'managed_unavailable', 'servers_unavailable',
  ],
  'GET /v1/apps/{uuid}': [],
  'DELETE /v1/apps/{uuid}': [...WRITE, 'app_deleting', 'deploy_in_progress', 'teardown_in_progress', 'confirm_required'],
  'POST /v1/apps/{uuid}/uploads': [...WRITE, 'app_deleting', 'spend_cap_reached', 'upload_too_large', 'invalid_size', 'uploads_unavailable'],
  'POST /v1/apps/{uuid}/deploy': [
    ...WRITE, ...BUSY, 'upload_not_found', 'upload_incomplete', 'spend_cap_reached', 'upload_expired', 'invalid_image',
    'not_an_image_app', 'empty_secrets', 'upload_required', 'server_unavailable', 'unsupported_app', 'upload_too_large',
    'uploads_unavailable', 'scale_in_progress',
  ],
  'GET /v1/apps/{uuid}/deployments': ['invalid_cursor'],
  'GET /v1/apps/{uuid}/deployments/{deployment}/logs': [],
  'POST /v1/apps/{uuid}/deployments/{deployment}/cancel': [...WRITE, 'not_queued', 'not_cancellable'],
  'GET /v1/deployments/{uuid}': [],
  'POST /v1/apps/{uuid}/commands': [
    ...WRITE, 'app_commands_not_enabled', 'app_not_deployed', 'deploy_in_progress', 'command_in_progress', 'invalid_command', 'invalid_timeout',
    'commands_unavailable_on_cloud', 'unavailable',
  ],
  'GET /v1/apps/{uuid}/commands/{command_id}': [...WRITE, 'app_commands_not_enabled'],
  'POST /v1/apps/{uuid}/commands/{command_id}/cancel': [...WRITE, 'app_commands_not_enabled', 'command_not_running'],
  'GET /v1/apps/{uuid}/runtime-logs': ['forbidden', 'server_unavailable', 'logs_unavailable'],
  'GET /v1/apps/{uuid}/runtime-logs/stream': ['forbidden', 'server_unavailable', 'logs_unavailable', 'stream_unavailable', 'too_many_streams'],
  'GET /v1/apps/{uuid}/env': [],
  'PATCH /v1/apps/{uuid}/env': [...WRITE, 'app_deleting', 'invalid_variables', 'managed_variable', 'unavailable'],
  'POST /v1/apps/{uuid}/restart': [...WRITE, ...BUSY, 'not_deployed', 'app_stopped', 'restart_in_progress'],
  'POST /v1/apps/{uuid}/stop': [...WRITE, ...BUSY, 'not_deployed', 'scale_in_progress', 'already_stopped', 'restart_in_progress'],
  'POST /v1/apps/{uuid}/start': [...WRITE, ...BUSY, 'scale_in_progress', 'not_stopped', 'restart_in_progress', 'spend_cap_reached'],
  'POST /v1/apps/{uuid}/rollback': [
    ...WRITE, ...BUSY, 'scale_in_progress', 'no_previous_image', 'nothing_to_roll_back', 'rollback_unavailable',
    'already_deployed', 'server_unavailable', 'unsupported_app', 'empty_secrets', 'spend_cap_reached',
  ],
  'POST /v1/apps/{uuid}/scale': [
    ...WRITE, ...BUSY, 'not_deployed', 'restart_in_progress', 'app_stopped', 'scale_in_progress', 'invalid_replicas',
    'invalid_size', 'one_copy', 'plan_limit', 'cloud_unavailable', 'size_not_allowed', 'limit_reached', 'invalid_autoscale',
    'autoscale_cloud_only', 'autoscale_unavailable', 'sleep_unavailable', 'server_memory_low', 'cloud_host_full',
    'autoscale_changed', 'spend_cap_reached', 'command_in_progress',
  ],
  'GET /v1/apps/{uuid}/domains': [],
  'POST /v1/apps/{uuid}/domains': [...WRITE, 'teardown_in_progress', 'invalid_domain', 'reserved_domain', 'domain_in_use', 'cloudflare_token_rejected', 'cloudflare_unavailable', 'wildcard_needs_cloudflare', 'wildcard_not_on_cloud', 'wildcard_not_primary', 'wildcard_with_waf'],
  'POST /v1/apps/{uuid}/domains/{domain}/verify': [...WRITE, 'teardown_in_progress', 'domain_not_found', 'no_server'],
  'DELETE /v1/apps/{uuid}/domains/{domain}': [...WRITE, 'teardown_in_progress', 'domain_not_found', 'primary_domain'],
  'GET /v1/databases': ['project_not_found', 'environment_not_found', 'databases_not_enabled'],
  'GET /v1/servers': ['invalid_cursor'],
  'POST /v1/servers/{id}/start': [
    ...WRITE, 'insufficient_credits', 'server_provisioning', 'operation_in_progress', 'server_terminated', 'not_stopped',
    'spend_cap_reached', 'unsupported_server', 'provisioning_credits_disabled',
  ],
  'POST /v1/servers/{id}/stop': [...WRITE, 'server_provisioning', 'operation_in_progress', 'server_terminated', 'not_running', 'unsupported_server'],
  'GET /v1/apps/{uuid}/metrics': ['not_cloud', 'metrics_unavailable'],
  'GET /v1/apps/{uuid}/previews': ['previews_not_enabled'],
  'POST /v1/apps/{uuid}/domains/{domain}/primary': [...WRITE, 'domain_not_found', 'teardown_in_progress', 'domain_not_verified', 'wildcard_not_primary'],
  'DELETE /v1/databases/{id}': [...WRITE, 'databases_not_enabled', 'database_linked', 'used_by_app', 'database_operation_in_progress', 'confirm_name_required'],
  'POST /v1/databases/{id}/stop|start': [
    ...WRITE, 'databases_not_enabled', 'database_busy', 'database_already_stopped', 'database_stopped', 'database_not_stopped',
    'server_unavailable', 'database_operation_in_progress', 'spend_cap_reached',
  ],
  'POST /v1/databases/{id}/rotate-password': [
    ...WRITE, 'databases_not_enabled', 'rotate_not_enabled', 'database_not_running', 'server_unavailable', 'database_operation_in_progress', 'unavailable',
  ],
  'POST /v1/databases': [
    ...WRITE, 'server_not_found', 'project_not_found', 'environment_not_found', 'databases_not_enabled', 'database_limit_reached',
    'server_database_limit_reached', 'spend_cap_reached', 'invalid_name', 'name_taken', 'invalid_kind', 'invalid_version',
    'invalid_memory', 'invalid_target', 'server_id_required', 'server_unavailable', 'cloud_unavailable', 'limit_reached',
    'cloud_full', 'unavailable',
  ],
  'GET /v1/databases/{id}/backups': ['databases_not_enabled', 'backups_not_enabled'],
  'POST /v1/databases/{id}/backups': [
    ...WRITE, 'databases_not_enabled', 'backups_not_enabled', 'database_not_running', 'server_unavailable',
    'database_operation_in_progress', 'too_many_backups_today',
  ],
  'POST /v1/databases/{id}/backups/{backup}/restore': [
    ...WRITE, 'backup_not_found', 'databases_not_enabled', 'backups_not_enabled', 'database_not_running', 'backup_not_ready',
    'server_unavailable', 'database_operation_in_progress', 'confirm_name_required',
  ],
  'GET /v1/databases/{id}': ['databases_not_enabled'],
  'POST /v1/databases/{id}/imports': [
    ...WRITE, 'databases_not_enabled', 'database_import_not_enabled', 'backups_not_enabled', 'import_too_large', 'import_not_supported',
    'invalid_size', 'uploads_unavailable',
  ],
  'POST /v1/databases/{id}/imports/{import}/restore': [
    ...WRITE, 'import_not_found', 'databases_not_enabled', 'database_import_not_enabled', 'backups_not_enabled', 'database_not_running',
    'server_unavailable', 'high_availability_busy', 'database_operation_in_progress', 'import_not_supported', 'confirm_name_required',
    'uploads_unavailable',
  ],
  'POST /v1/databases/{id}/links': [
    ...WRITE, 'app_not_found', 'databases_not_enabled', 'database_deleting', 'already_linked', 'invalid_var_name',
    'var_name_taken', 'different_environment', 'different_server', 'database_managed', 'private_network_required',
  ],
  'GET /v1/alert-channels': ['forbidden', 'alert_channels_not_enabled'],
  'POST /v1/alert-channels': [
    'insufficient_scope', 'forbidden', 'alert_channels_not_enabled', 'alert_channel_limit', 'invalid_alert_channel_kind',
    'invalid_alert_channel_url', 'invalid_alert_channel_name', 'unknown_type', 'unavailable',
  ],
  'POST /v1/alert-channels/{id}/test': ['insufficient_scope', 'forbidden', 'alert_channels_not_enabled', 'recently_checked', 'unavailable'],
  'DELETE /v1/alert-channels/{id}': ['insufficient_scope', 'forbidden', 'alert_channels_not_enabled'],
  'GET /v1/apps/{uuid}/otel-export': [...WRITE, 'otel_export_not_enabled'],
  'PUT /v1/apps/{uuid}/otel-export': [
    ...WRITE, 'otel_export_not_enabled', 'invalid_otel_endpoint', 'invalid_otel_protocol', 'invalid_otel_headers',
    'invalid_otel_resource_attributes', 'invalid_input', 'unavailable',
  ],
  'GET /v1/otel-export': ['forbidden', 'otel_export_not_enabled'],
  'PUT /v1/otel-export': [
    'insufficient_scope', 'forbidden', 'otel_export_not_enabled', 'invalid_otel_endpoint', 'invalid_otel_protocol', 'invalid_otel_headers',
    'invalid_otel_resource_attributes', 'invalid_input', 'unavailable',
  ],
};

test('every code brain returns on the CLI\'s routes has a sentence that says what to do', () => {
  for (const [route, codes] of Object.entries(ROUTES)) {
    for (const code of [...EVERY, ...codes]) {
      const sentence = EXPLAIN[code];
      assert.equal(typeof sentence, 'string', `${route}: no sentence for ${code}`);
      assert.match(sentence, /^[A-Z`].*\.$/s, `${code}: a full sentence`);
      assert.ok(!sentence.includes('\u2014'), `${code}: no em dash`);
      const e = fromApi(422, { error: code });
      assert.equal(e.code, code);
      assert.ok(!e.message.startsWith('CloudPloy answered'), `${route}: ${code} falls back`);
    }
  }
});

test('a code without a sentence still names the status and the code', () => {
  const e = fromApi(418, { error: 'brand_new_code' });
  assert.equal(e.code, 'brand_new_code');
  assert.equal(e.message, 'CloudPloy answered 418 (brand_new_code).');
  assert.equal(e.exitCode, 1);
});

test('autoscale refusals do not say an app on a server can never autoscale', () => {
  assert.equal(EXPLAIN.autoscale_cloud_only, 'Autoscaling on the team\'s own servers is not available for this team yet. Give the app a fixed number of copies.');
  assert.equal(EXPLAIN.autoscale_unavailable, 'Autoscaling is not available for this app. Give it a fixed number of copies.');
  assert.equal(EXPLAIN.command_in_progress, 'A one-off command of this app is queued or running. Wait for it to end, then try again.');
});

test('billing refusals say where to fix them', () => {
  assert.match(EXPLAIN.card_required, /card/);
  assert.match(EXPLAIN.card_required, /--server/);
  assert.match(EXPLAIN.card_already_used, /plan/);
  assert.match(EXPLAIN.app_stopped, /cloudploy start/);
  assert.match(EXPLAIN.sso_required, /single sign-on/);
});

test('whoami and login: a 404 on the account says the API may be off for the team, not "No such app"', async () => {
  const mock = await startMock();
  mock.state.apiOff = true;
  try {
    const dir = await mkdtemp(join(tmpdir(), 'cloudploy-cfg-'));
    const env = { CLOUDPLOY_CONFIG_DIR: dir, CLOUDPLOY_API: mock.url };
    const w = await run(['whoami'], { cwd: dir, env: { ...env, CLOUDPLOY_TOKEN: TOKEN } });
    assert.equal(w.code, 1);
    assert.equal(w.last.error.code, 'not_found');
    assert.equal(w.last.error.status, 404);
    assert.match(w.last.error.message, /API may not be turned on for the token's team/);
    assert.doesNotMatch(w.last.error.message, /No such app/);
    const l = await run(['login'], { cwd: dir, env, input: `${TOKEN}\n` });
    assert.equal(l.code, 1);
    assert.equal(l.last.error.code, 'not_found');
    assert.match(l.last.error.message, /API may not be turned on for the token's team/);
    mock.state.apiOff = false;
    const s = await run(['status', '--app', '00000000-0000-4000-8000-000000000000'], { cwd: dir, env: { ...env, CLOUDPLOY_TOKEN: TOKEN } });
    assert.equal(s.last.error.code, 'not_found');
    assert.match(s.last.error.message, /No such app/);
  } finally {
    await mock.close();
  }
});
