export class CliError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.status = extra.status;
    this.details = extra.details;
    this.exitCode = extra.exitCode ?? 1;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      ...(this.status ? { status: this.status } : {}),
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export class UsageError extends CliError {
  constructor(message) {
    super('usage', message, { exitCode: 2 });
  }
}

const TOKENS = 'Settings > API tokens in the CloudPloy console';

export const EXPLAIN = {
  invalid_token: `The token is not valid, expired or was revoked. Make a new one under ${TOKENS} and run \`cloudploy login\` (or set CLOUDPLOY_TOKEN).`,
  insufficient_scope: `This token may only read. Make one with "Allow changes" under ${TOKENS}, then run \`cloudploy login\`.`,
  sso_required: 'This team requires single sign-on. Sign in to the CloudPloy console with SSO, make a new token under Settings > API tokens, then run `cloudploy login`.',
  forbidden: 'Your role on this team does not allow this. A team owner or admin can do it, or give you another role.',
  not_found: 'No such app on the token\'s team. Run `cloudploy link` to pick one, or check that the token is for the right team.',
  rate_limited: 'Too many requests. Wait a little, then try again.',
  engine_not_enabled: 'This is not available for this team or app through the API yet. Use the CloudPloy console.',
  db_unavailable: 'CloudPloy could not do this right now. Try again in a minute.',
  unavailable: 'CloudPloy could not do this right now. Try again in a minute.',
  internal_error: 'CloudPloy could not do this right now. Try again in a minute.',
  invalid_input: 'CloudPloy did not accept the request. Update the CLI (`npm i -g cloudploy@latest`) and try again.',
  invalid_cursor: 'CloudPloy did not accept the page of the list. Run the command again.',
  project_not_found: 'No project with that id on this team. Check the id in the console.',
  environment_not_found: 'No environment with that id on this team. Check the id in the console.',
  invalid_request: 'CloudPloy did not accept the request. Update the CLI (`npm i -g cloudploy@latest`) and try again.',
  invalid_idempotency_key: 'CloudPloy did not accept the request\'s retry key. Update the CLI (`npm i -g cloudploy@latest`) and try again.',
  idempotency_key_reused: 'CloudPloy saw this retry key with another request. Run the command again.',
  idempotency_request_in_progress: 'The first try of this request is still running. Wait a minute, check `cloudploy status`, then run the command again if it did not go through.',
  request_too_large: 'The request is larger than 1 MB. Send fewer variables at a time.',
  invalid_image: 'The image is not a valid registry reference, such as nginx:1.27 or ghcr.io/owner/app:v2.',
  not_an_image_app: 'The linked app deploys from Git or a folder, not an image. Drop --image, or run `cloudploy up --image` in a new folder.',
  name_required: 'An app without a Git repository needs a name. Pass --name.',
  invalid_repository: 'This CloudPloy API cannot make an app without a Git repository (folder uploads are not set up there).',
  cloud_unavailable: 'This team cannot use CloudPloy Cloud right now. Use --server <id> with one of your servers.',
  server_required: 'Pass --cloud, or --server <id> with one of the team\'s servers.',
  server_not_found: 'No server with that id on this team. `cloudploy servers` lists them.',
  server_unavailable: 'The server is not running or cannot be reached.',
  invalid_target: 'Pass either --cloud or --server <id>, not both.',
  size_not_allowed: 'This team cannot use that CloudPloy Cloud size. Use the default size.',
  limit_reached: 'This team cannot add more to CloudPloy Cloud right now.',
  plan_limit: 'The team\'s plan allows no more apps. Delete an app or change the plan in the console.',
  card_required: 'CloudPloy Cloud needs a card on file or a paid plan. A team owner can add one under Billing in the console. Or use --server <id> to deploy to one of your servers.',
  card_already_used: 'This card already started a CloudPloy Cloud trial on another team. A team owner can pick a plan under Billing in the console. Or use --server <id>.',
  billing_unavailable: 'CloudPloy could not check the team\'s card right now. Try again in a minute.',
  cloud_not_supported: 'This app cannot run on CloudPloy Cloud. Use --server <id> to deploy to one of your servers.',
  cloud_host_full: 'CloudPloy Cloud has no room for that size or that many copies right now. Ask for fewer or smaller copies, or try again later.',
  server_memory_low: 'That server does not have enough free memory. Pick another server, resize it in the console, or free memory first.',
  cloudploy_server_needed: 'This app needs a database on a CloudPloy server and the team has none with room. Start one in the console, then try again.',
  managed_unavailable: 'CloudPloy servers are not available for this team right now. Use --server <id> with one of your own servers.',
  servers_unavailable: 'This team cannot launch or run servers right now. A team owner can see why in the console.',
  any_git_url_needs_server: 'An app from that Git host deploys to one of the team\'s servers. Pass --server <id>.',
  image_with_repository: 'An app takes an image or a Git repository, not both.',
  invalid_port: 'The port is a number from 1 to 65535.',
  invalid_branch: 'That branch name is not valid.',
  repository_not_found: 'CloudPloy could not read the repository. Check the URL and the Git connection in the console.',
  git_provider_not_found: 'No Git connection with that id on this team. Check Git connections in the console.',
  git_provider_mismatch: 'That Git connection is for another provider than the repository. Pick the matching one in the console.',
  git_reconnect_required: 'The Git connection expired. Reconnect it in the console, then try again.',
  git_provider_unavailable: 'The Git provider did not answer. Try again in a minute.',
  target_required: 'Say where the app goes: a project or an environment.',
  same_environment: 'The app is already in that environment.',
  settings_not_enabled: 'Build settings are not available for this team yet. Leave them out.',
  settings_unsupported: 'This app takes no build settings. Leave them out.',
  database_offer_not_enabled: 'Creating a database with the app is not available for this team yet. Create the app first, then the database in the console.',
  databases_not_enabled: 'Databases are not available for this team yet. The console says more.',
  backups_not_enabled: 'Backups are not available for this team yet. The console says more.',
  invalid_name: 'A database name is 1 to 64 characters.',
  name_taken: 'Another database in that environment has this name. Pick another name.',
  invalid_kind: 'A database is postgres, mysql or redis.',
  invalid_version: 'That engine version is not offered. Leave --version out for the newest.',
  invalid_memory: 'That memory size is not offered. A database takes 256, 512, 1024 or 2048 MB; on CloudPloy Cloud 512, 1024 or 2048.',
  server_id_required: 'Say where the database runs: --cloud, or --server <id>.',
  cloud_full: 'CloudPloy Cloud has no room for it right now. Try again later, or use --server <id>.',
  database_not_running: 'The database is not running. `cloudploy db ls` shows its state.',
  database_operation_in_progress: 'Another operation on this database is running. Wait for it; `cloudploy db ls` shows its state.',
  too_many_backups_today: 'This database took its 3 manual backups for today. The next one can run after midnight UTC.',
  database_linked: 'Apps are linked to this database. Pass --unlink to remove the links too; those apps lose the variables on their next deploy.',
  used_by_app: 'This database belongs to an app made from a template. Delete that app instead.',
  database_busy: 'The database is busy with another operation. Wait for it; `cloudploy db ls` shows its state.',
  database_already_stopped: 'The database is already stopped. Start it with `cloudploy db start`.',
  database_stopped: 'The database is stopped. Start it with `cloudploy db start`, then try again.',
  database_not_stopped: 'The database is not stopped, so there is nothing to start. `cloudploy db ls` shows its state.',
  rotate_not_enabled: 'Password rotation is not available for this team yet. The console says more.',
  server_provisioning: 'The server is still being set up. `cloudploy servers` shows when it is running.',
  operation_in_progress: 'Another operation on this server is running. Wait for it; `cloudploy servers` shows its state.',
  server_terminated: 'The server was removed.',
  not_running: 'The server is not running, so there is nothing to stop. `cloudploy servers` shows its state.',
  unsupported_server: 'CloudPloy cannot start or stop this server: it was connected, not launched by CloudPloy. Use the provider\'s own console.',
  invalid_registry: 'That is not a registry host. Give the host name without a port or path, such as ghcr.io, docker.io or registry.gitlab.com.',
  invalid_username: 'The registry user name is 1 to 255 characters (AWS for Amazon ECR).',
  invalid_password: 'The registry password or access token is 6 to 8192 characters.',
  registry_auth_failed: 'The registry refused that user name and password. Nothing was saved. Check them (many registries want an access token, not the account password), then add the login again.',
  registry_unreachable: 'CloudPloy could not reach that registry. Nothing was saved. Check the host name, then try again.',
  too_many_registries: 'A team keeps up to 20 registry logins. Remove one with `cloudploy registries remove`, then add this one.',
  insufficient_credits: 'The team cannot start this server right now. A team owner or admin can review this under Settings > Billing in the console.',
  provisioning_credits_disabled: 'CloudPloy cannot start servers right now. Try again later.',
  not_cloud: 'The app runs on a server; metrics here are for CloudPloy Cloud apps. The console shows the server\'s metrics.',
  metrics_unavailable: 'Metrics cannot be read right now. Try again in a minute.',
  previews_not_enabled: 'Pull request previews are not available for this team yet. The console says more.',
  alert_channels_not_enabled: 'Alert channels are not available for this team yet. The console says more.',
  alert_channel_limit: 'A team has at most 10 alert channels. Remove one with `cloudploy alerts channels remove <id>`, then add this one.',
  invalid_alert_channel_kind: 'An alert channel is slack, discord or webhook.',
  invalid_alert_channel_url: 'That address cannot get alerts. It is an https:// address of at most 500 characters on the default port, without a user name or password; slack takes a hooks.slack.com address and discord a discord.com/api/webhooks/ one.',
  invalid_alert_channel_name: 'A channel name is at most 60 characters.',
  unknown_type: 'An alert type is deploy_failed, app_down, server_unreachable, backup_failed, certificate_failed or disk_nearly_full.',
  recently_checked: 'This channel sent or failed in the last 10 seconds. Wait a moment, then test it again.',
  domain_not_verified: 'The domain is not verified yet. Run `cloudploy domains verify <domain>` first.',
  backup_not_found: 'No backup with that id for this database. `cloudploy db backups ls` lists them.',
  backup_not_ready: 'That backup is not finished or it failed. Pick one with status done from `cloudploy db backups ls`.',
  confirm_name_required: 'Pass the database\'s exact name with --confirm.',
  database_limit_reached: 'The team has as many databases as it may have. Delete one first.',
  server_database_limit_reached: 'That server runs as many databases as it may. Pick another server or delete one.',
  invalid_type: 'That app type is not supported. Leave the type out to detect it.',
  invalid_subdomain: 'A subdomain is 8 to 24 of a-z, 0-9 and -.',
  subdomain_reserved: 'That subdomain is not available.',
  subdomain_taken: 'That subdomain is not available.',
  unsupported_app: 'This app cannot be managed through the API. Use the CloudPloy console.',
  confirm_required: 'CloudPloy needs the delete confirmed. Update the CLI (`npm i -g cloudploy@latest`) and try again.',
  app_deleting: 'The app is being deleted.',
  teardown_in_progress: 'The app is being deleted.',
  app_stopped: 'The app is stopped. Start it with `cloudploy start`, then try again.',
  already_stopped: 'The app is already stopped. Start it with `cloudploy start`.',
  not_stopped: 'The app is not stopped, so there is nothing to start. `cloudploy status` shows its state.',
  restart_in_progress: 'A restart, stop or start of this app is running. Wait a minute, check `cloudploy status`, then try again.',
  scale_in_progress: 'A scale of this app is running. Wait a minute, check `cloudploy status`, then try again.',
  app_commands_not_enabled: 'One-off commands are not available for this team yet. The console says more.',
  commands_unavailable_on_cloud: 'One-off commands run only in apps on the team\'s own servers. This app runs on CloudPloy Cloud.',
  app_not_deployed: 'The app has no finished deploy to run a command in. Deploy it with `cloudploy up` first.',
  command_in_progress: 'Another command of this app is queued or running. One runs at a time; wait for it, then try again.',
  command_not_running: 'The command already ended, so there is nothing to stop.',
  invalid_command: 'The command is 1 to 4096 bytes and does not start with -. Wrap it: `cloudploy run -- sh -c \'...\'`.',
  invalid_timeout: 'The time limit is 1 to 1800 seconds.',
  not_queued: 'The deployment already started or ended, so it cannot be cancelled. One that started runs to its end; `cloudploy deployments` shows its state.',
  not_cancellable: 'A resize or a move cannot be cancelled. It runs to its end.',
  no_previous_image: 'There is no earlier release to roll back to. Deploy again with `cloudploy up` or `cloudploy redeploy`.',
  nothing_to_roll_back: 'There is no earlier release to roll back to. Deploy again with `cloudploy up` or `cloudploy redeploy`.',
  rollback_unavailable: 'There is no earlier release to roll back to. Deploy again with `cloudploy up` or `cloudploy redeploy`.',
  already_deployed: 'The app has deployed before, so its first deploy cannot be undone. Run `cloudploy rollback` again once a deploy has failed, or deploy again.',
  invalid_replicas: 'Copies are a whole number from 1 to 10, within the team\'s limit.',
  invalid_autoscale: 'Autoscale takes whole numbers with 1 <= min <= max <= 3.',
  autoscale_cloud_only: 'Autoscaling is for CloudPloy Cloud apps only. Give an app on a server a fixed number of copies.',
  autoscale_unavailable: 'Autoscaling is not available for this app. Give it a fixed number of copies.',
  autoscale_changed: 'The app\'s copies changed meanwhile. Check `cloudploy status`, then try again.',
  sleep_unavailable: 'This app cannot sleep when idle. Leave sleep off.',
  one_copy: 'An app that keeps its files on a volume runs as one copy.',
  invalid_domain: 'That is not a valid domain. Use one like example.com or blog.example.com.',
  reserved_domain: 'That domain is reserved and cannot be a custom domain.',
  domain_in_use: 'That domain is already used by another app. Remove it there first.',
  domain_not_found: 'That domain is not on this app. `cloudploy domains ls` lists them, `cloudploy domains add` adds one.',
  primary_domain: 'That is the app\'s primary domain. Make another domain primary in the console, then remove it.',
  no_server: 'The app\'s server is gone, so the domain cannot be checked.',
  app_not_found: 'No app with that uuid on this team. `cloudploy apps` lists them.',
  database_deleting: 'The database is being deleted.',
  already_linked: 'The app is already linked to this database.',
  invalid_var_name: 'The variable name is 1 to 64 of A-Z, 0-9 and _, starting with a letter, and not COMPOSE_ or DOCKER_.',
  var_name_taken: 'The app already gets a database URL in that variable. Pass another name with --var.',
  different_environment: 'The app is in another environment than the database. Link an app of the same environment.',
  different_server: 'The app runs on another server than the database. A database is reachable only from apps on its own server.',
  database_managed: 'This app uses only the database made with it. No other database can be linked.',
  private_network_required: 'The app runs on another host than the database. Turn the team\'s private network on in the console, then link again.',
  deploy_in_progress: 'A deploy of this app is running. Follow it with `cloudploy logs --build --follow`, then try again.',
  spend_cap_reached: 'The team is over its monthly spend limit, so CloudPloy Cloud apps and CloudPloy servers cannot be deployed, started or created. A team owner can raise the limit in the console\'s billing settings.',
  upload_required: 'This app has no Git repository and no uploaded folder from the last 7 days to deploy again. Run `cloudploy up`.',
  no_repository: 'This app has no Git repository; it deploys only folder uploads. Run `cloudploy up`.',
  empty_secrets: 'Some variables the app needs are empty. Set them with `cloudploy env set KEY=VALUE`, then deploy again.',
  upload_not_found: 'No such upload for this app. Run `cloudploy up` again.',
  upload_incomplete: 'The archive did not reach storage. Run `cloudploy up` again.',
  upload_expired: 'Uploads are kept 7 days. Run `cloudploy up` again.',
  upload_too_large: 'The archive is over 200 MB. Leave large files out with .cloudployignore and run again.',
  uploads_unavailable: 'Folder uploads are not available on CloudPloy right now. Try again later, or deploy from Git.',
  invalid_size: 'That size is not accepted. An archive cannot be empty, and an app size must be one CloudPloy offers.',
  invalid_variables: 'Some variables are not valid; nothing was saved.',
  managed_variable: 'CloudPloy manages that variable for this app; it cannot be changed here.',
  protected_key: 'CloudPloy sets that variable itself; choose another name.',
  dangerous_key: 'That variable name would break the container; choose another name.',
  logs_unavailable: 'Logs cannot be read right now. Try again in a minute.',
  stream_unavailable: 'This app\'s log cannot be followed as a stream. `cloudploy logs --follow` reads it every few seconds instead.',
  too_many_streams: 'Too many log streams are open for this app, team or server. `cloudploy logs --follow` reads the log every few seconds instead.',
  not_deployed: 'The app has not been deployed yet. Run `cloudploy up`.',
  network_error: 'Could not reach the CloudPloy API. Check the connection (or --api / CLOUDPLOY_API) and try again.',
  api_off: 'CloudPloy answered 404 for the account. The API may not be turned on for the token\'s team. Check the team under Settings > API tokens in the console, or ask CloudPloy support to turn the API on.',
  not_logged_in: 'Not logged in. Run `cloudploy login`, or set CLOUDPLOY_TOKEN to an API token.',
  access_denied: 'The sign-in was denied in the browser. Nothing was stored.',
  login_failed: 'The browser came back without a sign-in code. Run `cloudploy login` again.',
  login_off: 'This CloudPloy address does not offer sign-in through the browser. Use `cloudploy login --token` with an API token.',
  login_ended: 'The sign-in has ended: it expired, was removed, or its refresh token was used elsewhere. Run `cloudploy login`.',
  not_linked: 'This folder is not linked to an app. Run `cloudploy link`, or `cloudploy up` to create one.',
};

const ENV_ISSUES = {
  empty_key: 'the key is empty',
  invalid_key: 'keys are letters, digits and _, not starting with a digit',
  dangerous_key: 'that name would break the container',
  protected_key: 'CloudPloy sets that variable itself',
  value_too_long: 'the value is over 32768 characters',
  masked_new_variable: '******** keeps a stored secret; this key has none',
  duplicate_key: 'the key is given twice',
  required_secret: 'the app needs this variable, so it cannot be removed',
  total_size_exceeded: 'all variables together are too large',
};

export function fromApi(status, body, retryAfter) {
  const code = (body && typeof body.error === 'string' && body.error) || `http_${status}`;
  let message = EXPLAIN[code] ?? (body && body.message) ?? `CloudPloy answered ${status} (${code}).`;
  const details = {};
  if (body && typeof body === 'object') {
    for (const [k, v] of Object.entries(body)) if (k !== 'error') details[k] = v;
  }
  const wait = retryAfter ?? body?.retry_after;
  if (code === 'rate_limited' && wait) message = `Too many requests. Try again in ${wait} s.`;
  if (code === 'plan_limit' && body?.limit !== undefined) {
    message = `The team's plan allows ${body.limit} apps. Delete an app or change the plan in the console.`;
  }
  if (code === 'invalid_variables' && Array.isArray(body?.issues)) {
    const lines = body.issues.map((i) => `${i.key ?? (i.index !== null && i.index !== undefined ? `#${i.index + 1}` : '(all)')}: ${ENV_ISSUES[i.code] ?? i.code}`);
    message = `${EXPLAIN.invalid_variables} ${lines.join('; ')}.`;
  }
  return new CliError(code, message, { status, details: Object.keys(details).length ? details : undefined });
}
