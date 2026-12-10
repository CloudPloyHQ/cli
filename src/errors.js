// Errors carry brain's code as is, with one line saying what it means and what to do.

export class CliError extends Error {
  /**
   * @param {string} code brain's error code, or one of the CLI's own
   * @param {string} message one line for a person or an agent
   * @param {{status?: number, details?: object, exitCode?: number}} [extra]
   */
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

/** One line per code brain can return on the routes the CLI calls. */
export const EXPLAIN = {
  invalid_token: `The token is not valid, expired or was revoked. Make a new one under ${TOKENS} and run \`cloudploy login\` (or set CLOUDPLOY_TOKEN).`,
  insufficient_scope: `This token may only read. Make one with "Allow changes" under ${TOKENS}, then run \`cloudploy login\`.`,
  forbidden: 'Your role on this team does not allow this. A team owner or admin can do it, or give you another role.',
  not_found: 'No such app on the token\'s team. Run `cloudploy link` to pick one, or check that the token is for the right team.',
  rate_limited: 'Too many requests. Wait a little, then try again.',
  engine_not_enabled: 'This is not available for this team or app through the API yet. Use the CloudPloy console.',
  db_unavailable: 'CloudPloy could not do this right now. Try again in a minute.',
  unavailable: 'CloudPloy could not do this right now. Try again in a minute.',
  internal_error: 'CloudPloy could not do this right now. Try again in a minute.',
  invalid_request: 'CloudPloy did not accept the request. Update the CLI (`npm i -g cloudploy@latest`) and try again.',
  // Apps
  invalid_image: 'The image is not a valid registry reference, such as nginx:1.27 or ghcr.io/owner/app:v2.',
  not_an_image_app: 'The linked app deploys from Git or a folder, not an image. Drop --image, or run `cloudploy up --image` in a new folder.',
  name_required: 'An app without a Git repository needs a name. Pass --name.',
  invalid_repository: 'This CloudPloy API cannot make an app without a Git repository (folder uploads are not set up there).',
  cloud_unavailable: 'This team cannot run apps on CloudPloy Cloud right now. Use --server <id> to deploy to one of your servers.',
  server_required: 'Pass --cloud, or --server <id> with one of the team\'s servers.',
  server_not_found: 'No server with that id on this team. Server ids are on the Servers page of the console.',
  server_unavailable: 'The app\'s server is not running or cannot be reached.',
  invalid_target: 'Pass either --cloud or --server <id>, not both.',
  size_not_allowed: 'This team cannot use that CloudPloy Cloud size. Use the default size.',
  limit_reached: 'This team cannot add another CloudPloy Cloud app right now.',
  plan_limit: 'The team\'s plan allows no more apps. Delete an app or change the plan in the console.',
  invalid_type: 'That app type is not supported. Leave the type out to detect it.',
  invalid_subdomain: 'A subdomain is 8 to 24 of a-z, 0-9 and -.',
  subdomain_reserved: 'That subdomain is not available.',
  subdomain_taken: 'That subdomain is not available.',
  unsupported_app: 'This app cannot be managed through the API. Use the CloudPloy console.',
  app_deleting: 'The app is being deleted.',
  teardown_in_progress: 'The app is being deleted.',
  // Deploys and uploads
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
  invalid_size: 'The archive is empty.',
  // Env
  invalid_variables: 'Some variables are not valid; nothing was saved.',
  managed_variable: 'CloudPloy manages that variable for this app; it cannot be changed here.',
  protected_key: 'CloudPloy sets that variable itself; choose another name.',
  dangerous_key: 'That variable name would break the container; choose another name.',
  // Logs
  logs_unavailable: 'Logs cannot be read right now. Try again in a minute.',
  not_deployed: 'The app has not been deployed yet. Run `cloudploy up`.',
  // The CLI's own
  network_error: 'Could not reach the CloudPloy API. Check the connection (or --api / CLOUDPLOY_API) and try again.',
  not_logged_in: 'Not logged in. Run `cloudploy login`, or set CLOUDPLOY_TOKEN to an API token.',
  not_linked: 'This folder is not linked to an app. Run `cloudploy link`, or `cloudploy up` to create one.',
};

/** The sentence for an env issue code (`EnvIssue.code`). */
export const ENV_ISSUES = {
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

/** A CliError from an API error body. */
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
