import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

import { Api, putFile } from './api.js';
import { browserLogin, renew, revoke } from './auth.js';
import {
  apiBase,
  configPath,
  findLink,
  locked,
  readConfig,
  readLink,
  removeConfig,
  removeLink,
  token as storedToken,
  webBase,
  writeConfig,
  writeLink,
} from './config.js';
import { loadEnv } from './envfile.js';
import { CliError, UsageError, EXPLAIN } from './errors.js';
import { Output, columns } from './output.js';
import { collect, mb, pack } from './pack.js';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const HELP = `cloudploy ${VERSION}: deploy a local folder or a ready image to CloudPloy, no Git needed.

Usage: cloudploy <command> [options]

Commands:
  login                    Sign in through the browser: approve the CLI for one team there.
      --no-browser         Print the address instead of opening it. Needed without a terminal
                           and with JSON output; the address is then a log line with a url.
      --read-only          Ask for read access only (default: reading and changes).
      --timeout <seconds>  How long to wait for the approval (default 300).
      --token              Store an API token instead (made under Settings > API tokens in the
                           console). Reads it from stdin when stdin is not a terminal, which
                           also works without --token; asks for it only on a terminal without
                           --json.
  logout                   Forget the stored sign-in or token; a browser sign-in is also ended
                           on CloudPloy.
  whoami                   Show the token's user and team.
  apps                     List the team's apps.
  apps delete              Delete the linked app for good: its containers, files, custom
                           domains and DNS records. On a terminal it asks for the app's name.
      -y, --yes            Do not ask. Needed when there is no terminal.
  app delete               Short for \`apps delete\`.
  servers                  The team's servers and their ids (for --server).
  link [app]               Link this folder to an app (uuid or name); lists apps on a terminal.
  up [dir]                 Pack the folder, upload it and deploy it; creates and links an app
                           on first use. Streams the deploy log; exits 1 if the deploy fails.
      --cloud              New app on CloudPloy Cloud (the default).
      --server <id>        New app on one of the team's servers.
      --name <name>        New app's name (default: the folder's name).
      -d, --detach         Return once the deploy is queued; do not stream the log.
                           Agents and CI: use --detach, then poll \`cloudploy status\`.
      --timeout <seconds>  Stop following after this long and exit 1. The deploy keeps running.
      --dry-run            List what would be uploaded; upload nothing.
      --image <ref>        Run a public registry image (nginx:1.27, ghcr.io/o/app:v2) instead
                           of uploading the folder; a linked image app switches to it.
      --port <n>           With --image on a new app: the port it listens on (default 80).
  rollback                 Go back to the release that ran before the last deploy; nothing is
                           built or uploaded. Streams the log; exits 1 if it fails. For an app
                           whose first deploy failed, removes what that deploy left behind.
      -d, --detach         Return once the rollback is queued; do not stream the log.
  redeploy                 Deploy the linked app again with nothing uploaded: its Git branch, or
                           for an app without one its last uploaded folder (kept 7 days), with
                           the current variables. Streams the deploy log; exits 1 if it fails.
      -d, --detach         Return once the deploy is queued; do not stream the log.
                           Agents and CI: use --detach, then poll \`cloudploy status\`.
      --timeout <seconds>  Stop following after this long and exit 1. The deploy keeps running.
  run <command>            Run a one-off command in a new container of the app's current release
                           (apps on the team's own servers): \`cloudploy run php artisan migrate\`.
                           Prints its output and exits with its exit code. Put -- before a
                           command with options of its own: \`cloudploy run -- ls -la\`.
      --timeout <seconds>  Stop the command after this long: 1 to 1800 (default 300).
  logs                     The app's runtime log (latest lines).
      --build              The latest deploy's build log instead (--deployment <uuid> for another).
      -f, --follow         Keep printing new lines: a live stream where the app's log can be
                           followed, else a read every few seconds.
      -n, --lines <n>      Runtime lines to show first (1 to 500, default 100).
      --since <time>       Runtime lines after this time only: 30s, 10m, 2h or 1d ago, or a
                           time such as 2026-12-09T13:00:00Z.
      --search <text>      Only the runtime lines that contain this text, ignoring case (1 to
                           200 characters), newest -n lines. Not with --follow.
      --cursor <cursor>    With --search: the matches before a page, from its next_cursor.
  restart                  Restart the app's running copies.
  stop                     Stop the app. It keeps its data and settings; its addresses answer
                           503 until it is started.
  start                    Start a stopped app.
  status                   The app's state, address, copies and latest deploy; the autoscale
                           range when it is on, and why the last scale failed.
  deployments              The app's deploys, newest first.
      -n, --limit <n>      How many to show (1 to 100, default 20).
  deployments cancel <uuid>  Cancel a deployment that has not started (still queued). One that
                           started runs to its end.
  open                     Open the app's address in the browser (--console: its console page).
                           In JSON mode the URL is printed, not opened.
  scale [copies]           Run this many copies of the app (1 to 10, within the plan). Fixed
                           copies turn autoscaling off.
      --size <size>        CloudPloy Cloud: tiny, small, medium or large.
      --autoscale <min>-<max>  Run between min and max copies (1 to 3), by CPU use: on CloudPloy
                           Cloud, and on the team's own servers for an app without a worker, cron
                           jobs, a volume or a template.
      --sleep on|off       Stop the app when idle, start it on the next request: on CloudPloy Cloud,
                           and on the team's own servers for an app without a worker, cron jobs, a
                           volume or a template.
  env list                 Variable names (values are never shown).
  env set [KEY=VALUE...]   Add or change variables (--secret stores them encrypted). Values may
                           reference a variable of another app or database in the same
                           environment as \${{name.VAR}}, resolved at each deploy; single-quote
                           them in the shell ('DATABASE_URL=\${{db.DATABASE_URL}}').
                           Run \`cloudploy redeploy\` (or \`up\`) to deploy with them.
      --from-file <path>   Take the variables of a .env file too: KEY=VALUE lines, quotes,
                           # comments. A KEY=VALUE argument wins over the file. Values are
                           never printed.
  env import <file>        Set the variables of a .env file: short for
                           \`env set --from-file <file>\` (--secret stores them encrypted).
  env unset KEY...         Remove variables.
  env ls, env rm           Short for \`env list\` and \`env unset\`.

  domains ls               The app's custom domains, their state and the DNS records to create.
  domains add <domain>     Add a custom domain and print the DNS records to create for it
                           (--primary: make it the primary domain once verified).
  domains verify <domain>  Check the domain's DNS now. Exits 1 until it is verified.
  domains rm <domain>      Remove a custom domain.
  domains primary <domain>  Make a verified domain the app's address.

  db ls                    The team's databases.
  db create <name>         Create a database. It starts in creating; \`db ls\` shows when it runs.
      --kind <kind>        postgres, mysql or redis.
      --cloud              On CloudPloy Cloud.
      --server <id>        On one of the team's servers. Give --cloud or --server.
      --version <v>        Engine version (default: the newest).
      --memory <mb>        Memory in MB: 256, 512 (default), 1024 or 2048.
  db link <database>       Link the app to a database (its id or name). The next deploy gets
                           the connection URL in DATABASE_URL, or REDIS_URL for Redis.
      --var <NAME>         Put the URL in this variable instead.
  db backups ls <database>   The database's backups, newest first, and its daily schedule.
  db backups run <database>  Back the database up now.
  db backups restore <database> <backup>
                           Replace the database's data with a finished backup (its id from
                           \`db backups ls\`). The data as it is now is backed up first.
      --confirm <name>     The database's exact name. Needed; there is no prompt.
  db import <database> <file>
                           Replace the database's data with a dump file: a pg_dump custom or
                           plain SQL file for Postgres (made with --no-owner --no-acl), a
                           mysqldump SQL file for MySQL, as it is or gzipped, at most 5 GB.
                           Uploads it and shows the progress, then starts the import and
                           waits for it. Exits 1 if it fails. The data as it is now is backed
                           up first and put back if the import fails. One of the team's own servers
                           needs twice the file's size free on its disk, plus up to 2 GB.
      --confirm <name>     The database's exact name. Needed; there is no prompt.
      -d, --detach         Return once the import is started; do not wait for it.
      --timeout <seconds>  Stop waiting after this long and exit 1. The import keeps running.
  db stop <database>       Stop a database. It keeps its data.
  db start <database>      Start a stopped database.
  db password rotate <database>
                           Give the database a new password. Linked apps that were deployed
                           are redeployed with it. The password is never shown.
  db delete <database>     Delete a database with its data, for good.
      --confirm <name>     The database's exact name. Needed; there is no prompt.
      --unlink             Also remove its links to apps (needed while apps are linked).

  servers start <id>       Start a stopped server (ids: \`cloudploy servers\`).
  servers stop <id>        Stop a running server. Its apps and databases are down until it
                           is started.
  registries               The team's private registry logins, without their passwords.
  registries add <host>    Save a login for a private registry (ghcr.io, docker.io, your own)
                           after CloudPloy signed in to it once; image apps on that host are
                           pulled with it. The password or access token is read from stdin
                           (\`printf %s "$PASSWORD" | cloudploy registries add ghcr.io -u me\`)
                           or asked for on a terminal; it is never an argument.
      -u, --username <name>  The registry user name (AWS for Amazon ECR).
  registries remove <id>   Remove a login, by its id or host.
  metrics                  CPU and memory of a CloudPloy Cloud app, as percent of its size.
      --minutes <n>        The window, 15 to 1440 minutes (default 60).
  previews                 The app's pull request previews and its preview settings.
  alerts channels          The team's alert channels: Slack, Discord and webhook endpoints that
                           get the alerts the team's email gets.
  alerts channels add <kind> <url>
                           Add a channel: slack, discord or webhook, with its https:// address.
                           A webhook's signing secret is printed once.
      --name <name>        Shown in lists and emails (default: Slack, Discord or Webhook).
      --types <a,b>        Only these alert types: deploy_failed, app_down, server_unreachable,
                           backup_failed, certificate_failed, disk_nearly_full (default: all).
  alerts channels test <id>    Send a test message. Exits 1 when it does not arrive.
  alerts channels remove <id>  Remove a channel. Email alerts are not affected.
  otel                     The app's OpenTelemetry export: where its own traces, metrics and
                           logs go, from the app's setting or the team's default. Header
                           values are never shown.
  otel set <endpoint>      Send them to your OpenTelemetry (OTLP) collector or vendor: an
                           https:// address such as https://otlp.example.com:4318. The app
                           gets it as OTEL_EXPORTER_OTLP_ENDPOINT and needs an OpenTelemetry
                           SDK or agent that reads it. A set replaces the setting.
                           Run \`cloudploy redeploy\` to apply.
      --protocol <p>       http/protobuf (the default) or grpc.
      --header <NAME=VALUE>  A header sent with every export, such as Authorization; repeat it
                           for more (at most 10). Stored encrypted, never printed. Without
                           it the stored headers stay while the endpoint is the same.
      --no-headers         Remove the stored headers.
      --attribute <NAME=VALUE>  A resource attribute; repeat it for more (at most 20). Those
                           not given again are removed.
  otel off                 Turn the export off for this app, even when the team has a default.
  otel remove              Remove the app's own setting; it follows the team's default again.
      --team               With otel, otel set and otel remove: the team's default, for every
                           app without its own setting (team owners and admins).

Global options:
  --json                   JSON output (the default when stdout is not a terminal): one object
                           per result, log lines as NDJSON ({"type":"log",...}).
  --api <url>              API base URL (or CLOUDPLOY_API; default https://brain.cloudploy.com).
  --app <uuid>             Use this app instead of the folder's .cloudploy.json.
  -h, --help               This help.   -v, --version   The version.

Environment:
  CLOUDPLOY_TOKEN          An API token; overrides the stored one.
  CLOUDPLOY_API            API base URL (same as --api).
  CLOUDPLOY_CONFIG_DIR     Folder for config.json (default ~/.config/cloudploy).
  CLOUDPLOY_WEB            The console's address in the links the CLI prints
                           (default https://cloudploy.com).

Files: config.json in the config folder (the token, mode 0600) and .cloudploy.json in a linked
folder (app uuid and team, safe to commit).
Uploads honour .gitignore (nested ones too) and .cloudployignore, and always leave out .git.
node_modules is left out when CloudPloy installs it from your lockfile; !node_modules in .cloudployignore uploads it.`;

const GLOBAL = {
  json: { type: 'boolean' },
  api: { type: 'string' },
  app: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
};

const YES = { yes: { type: 'boolean', short: 'y' } };

const COMMANDS = {
  login: { token: { type: 'boolean' }, 'no-browser': { type: 'boolean' }, 'read-only': { type: 'boolean' }, timeout: { type: 'string' } },
  logout: {},
  db: {
    var: { type: 'string' },
    kind: { type: 'string' },
    cloud: { type: 'boolean' },
    server: { type: 'string' },
    version: { type: 'string' },
    memory: { type: 'string' },
    confirm: { type: 'string' },
    unlink: { type: 'boolean' },
    detach: { type: 'boolean', short: 'd' },
    timeout: { type: 'string' },
  },
  whoami: {},
  app: YES,
  apps: YES,
  servers: {},
  link: {},
  rollback: { detach: { type: 'boolean', short: 'd' } },
  up: {
    cloud: { type: 'boolean' },
    server: { type: 'string' },
    name: { type: 'string' },
    detach: { type: 'boolean', short: 'd' },
    timeout: { type: 'string' },
    'dry-run': { type: 'boolean' },
    image: { type: 'string' },
    port: { type: 'string' },
  },
  redeploy: { detach: { type: 'boolean', short: 'd' }, timeout: { type: 'string' } },
  run: { timeout: { type: 'string' } },
  logs: {
    build: { type: 'boolean' },
    deployment: { type: 'string' },
    follow: { type: 'boolean', short: 'f' },
    lines: { type: 'string', short: 'n' },
    since: { type: 'string' },
    search: { type: 'string' },
    cursor: { type: 'string' },
  },
  restart: {},
  stop: {},
  start: {},
  status: {},
  deployments: { limit: { type: 'string', short: 'n' } },
  metrics: { minutes: { type: 'string' } },
  previews: {},
  registries: { username: { type: 'string', short: 'u' } },
  open: { console: { type: 'boolean' } },
  domains: { primary: { type: 'boolean' } },
  env: { secret: { type: 'boolean' }, 'from-file': { type: 'string' } },
  scale: { size: { type: 'string' }, autoscale: { type: 'string' }, sleep: { type: 'string' } },
  alerts: { name: { type: 'string' }, types: { type: 'string' } },
  otel: {
    team: { type: 'boolean' },
    protocol: { type: 'string' },
    header: { type: 'string', multiple: true },
    'no-headers': { type: 'boolean' },
    attribute: { type: 'string', multiple: true },
  },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function main(argv, io = {}) {
  const env = io.env ?? process.env;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const stdin = io.stdin ?? process.stdin;
  const cwd = io.cwd ?? process.cwd();
  const pollMs = io.pollMs ?? (Number(env.CLOUDPLOY_POLL_MS) || 2000);

  const all = Object.assign({}, GLOBAL, ...Object.values(COMMANDS));
  let cmd;
  try {
    cmd = parseArgs({ args: argv, options: all, allowPositionals: true, strict: false }).positionals[0];
  } catch {
    cmd = undefined;
  }
  const own = argv.includes('--') ? argv.slice(0, argv.indexOf('--')) : argv;
  const wantsJson = own.includes('--json') || !stdout.isTTY;
  const out = new Output({ json: wantsJson, stdout, stderr });

  try {
    if (!cmd || !(cmd in COMMANDS)) {
      if (argv.includes('-v') || argv.includes('--version')) {
        out.result({ version: VERSION }, VERSION);
        return 0;
      }
      const known = !cmd || cmd === 'help';
      if (known || (!out.json && (argv.includes('-h') || argv.includes('--help')))) {
        out.result({ help: HELP }, HELP);
        return known ? 0 : 2;
      }
      throw new UsageError(`Unknown command "${cmd}". Run \`cloudploy --help\`.`);
    }
    let parsed;
    try {
      parsed = parseArgs({
        args: argv,
        options: { ...GLOBAL, ...COMMANDS[cmd] },
        allowPositionals: true,
        strict: true,
      });
    } catch (e) {
      throw new UsageError(`${e.message}. Run \`cloudploy --help\`.`);
    }
    const opts = parsed.values;
    if (opts.help) {
      out.result({ help: HELP }, HELP);
      return 0;
    }
    const tok = await storedToken(env);
    const base = await apiBase(opts.api, env);
    if (tok.oauth && tok.oauth.issuer !== base && cmd !== 'login' && cmd !== 'logout') {
      throw new CliError('wrong_server', `This sign-in is for ${tok.oauth.issuer}, not ${base}. Run \`cloudploy login\` for that server, or leave out --api and CLOUDPLOY_API.`);
    }
    const api = new Api({
      base,
      token: tok.token,
      retryMs: pollMs,
      quietMs: Number(env.CLOUDPLOY_QUIET_MS) || undefined,
      renew: tok.oauth && ((used) => renew(used, env)),
      expiresAt: tok.oauth?.expires_at,
    });
    const ctx = { api, out, opts, args: parsed.positionals.slice(1), env, cwd, stdin, stderr, pollMs, tokenSource: tok.source, launch: io.launch ?? launch };
    const run = {
      login,
      logout,
      db,
      whoami,
      app: apps,
      apps,
      servers,
      link,
      up,
      scale,
      redeploy,
      run: runCommand,
      rollback,
      logs,
      restart: (c) => power(c, 'restart'),
      stop: (c) => power(c, 'stop'),
      start: (c) => power(c, 'start'),
      status,
      deployments,
      metrics,
      previews,
      registries,
      open,
      domains,
      env: envCmd,
      alerts,
      otel,
    }[cmd];
    return (await run(ctx)) ?? 0;
  } catch (e) {
    if (e instanceof CliError) {
      out.error(e);
      return e.exitCode;
    }
    out.error(new CliError('internal', e?.message ?? String(e)));
    return 1;
  }
}

async function readAll(stream) {
  const chunks = [];
  for await (const c of stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks).toString('utf8');
}

function ask(question, { stdin, stderr, hidden = false }) {
  return new Promise((done) => {
    const rl = createInterface({ input: stdin, output: stderr, terminal: true });
    if (hidden) {
      rl._writeToOutput = (s) => {
        if (s.startsWith(question) || s === '\r\n' || s === '\n') stderr.write(s.startsWith(question) ? question : s);
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) stderr.write('\n');
      done(answer.trim());
    });
  });
}

async function secret(ctx, question) {
  const { out, stdin, stderr } = ctx;
  if (!stdin.isTTY) return (await readAll(stdin)).trim();
  return out.json ? '' : ask(question, { stdin, stderr, hidden: true });
}

function pair(kv, refusal) {
  const i = kv.indexOf('=');
  if (i <= 0) throw new UsageError(refusal);
  return [kv.slice(0, i), kv.slice(i + 1)];
}

async function linkedApp(ctx) {
  if (ctx.opts.app) return { app: ctx.opts.app };
  const link = await findLink(ctx.cwd);
  if (!link) throw new CliError('not_linked', EXPLAIN.not_linked);
  return link;
}

function checkTimeout(opts) {
  if (opts.timeout === undefined) return;
  if (!/^[1-9]\d*$/.test(opts.timeout)) throw new UsageError('--timeout takes whole seconds, 1 or more.');
  if (opts.detach) throw new UsageError('--timeout does not apply with --detach; nothing is followed.');
}

function appUrl(view) {
  return view.primary_url ?? view.default_url ?? view.url ?? null;
}

function consoleUrl(env, team, uuid) {
  return team ? `${webBase(env)}/t/${team}/apps/${uuid}` : null;
}

function brief(app) {
  return { uuid: app.uuid, name: app.name, status: app.status, url: appUrl(app) };
}

async function login(ctx) {
  const { out, stdin, stderr, opts } = ctx;
  const browser = !opts.token && (opts['no-browser'] || (stdin.isTTY && !out.json));
  if (browser) return signIn(ctx);
  if (opts['no-browser'] || opts['read-only'] || opts.timeout !== undefined) {
    throw new UsageError('--no-browser, --read-only and --timeout are for signing in through the browser. Without a terminal, or with JSON output, add --no-browser; with --token leave them out.');
  }
  if (stdin.isTTY && !out.json) {
    stderr.write(`Make an API token in the CloudPloy console under Settings > API tokens\n(${webBase(ctx.env)}; tick "Allow changes" so it can deploy), then paste it here.\n`);
  }
  const token = await secret(ctx, 'Token: ');
  if (!token) throw new UsageError('No token on stdin. Pipe one: `printf %s "$TOKEN" | cloudploy login`. Or set CLOUDPLOY_TOKEN and skip `cloudploy login`.');
  if (!/^cpo?_\S+$/.test(token)) {
    throw new CliError('invalid_token', 'That is not a CloudPloy API token (they start with cp_). Make one under Settings > API tokens.');
  }
  await remember(ctx, { token });
}

async function signIn(ctx) {
  const { out, opts, api } = ctx;
  checkTimeout(opts);
  const show = (url) => {
    const opened = !opts['no-browser'] && ctx.launch(url);
    const lead = opened ? 'Opening the browser to sign in. If it does not open, go to:' : 'Open this address in a browser to sign in:';
    out.log({ line: `${lead.slice(0, -1)}: ${url}`, url }, `${lead}\n${url}`);
  };
  const { scope, ...creds } = await browserLogin({
    base: api.base,
    scope: opts['read-only'] ? 'read' : 'read write',
    seconds: Number(opts.timeout ?? 300),
    show,
  });
  await remember(ctx, creds, scope.split(' ').includes('write') ? 'write' : 'read');
}

async function remember(ctx, { token, oauth }, access) {
  const { out, api } = ctx;
  Object.assign(api, { token, renew: undefined });
  const account = await api.account();
  const path = await locked(ctx.env, async () => {
    const config = await readConfig(ctx.env);
    if (config.oauth) await revoke(config.oauth);
    Object.assign(config, { token, oauth });
    if (ctx.opts.api) config.api = api.base;
    return writeConfig(config, ctx.env);
  });
  if (ctx.env.CLOUDPLOY_TOKEN) out.warn('CLOUDPLOY_TOKEN is set and takes precedence over the stored token.');
  out.result(
    { user: account.user, team: account.team, config: path, ...(access ? { access } : {}) },
    `Logged in as ${account.user.email} on team ${account.team.name} (${account.team.slug})${access ? `, ${access === 'write' ? 'changes allowed' : 'read only'}` : ''}. Token stored in ${path}.`,
  );
}

async function logout(ctx) {
  const { token, oauth, revoked } = await locked(ctx.env, async () => {
    const { token, oauth, ...rest } = await readConfig(ctx.env);
    const revoked = oauth && (await revoke(oauth));
    if (Object.keys(rest).length) await writeConfig(rest, ctx.env);
    else await removeConfig(ctx.env);
    return { token, oauth, revoked };
  });
  if (ctx.env.CLOUDPLOY_TOKEN) ctx.out.warn('CLOUDPLOY_TOKEN is still set in the environment.');
  if (revoked === false) ctx.out.warn(`The sign-in could not be ended on CloudPloy. Remove it under Connected apps: ${webBase(ctx.env)}/account/connected-apps`);
  ctx.out.result({ logged_out: Boolean(token), ...(oauth ? { revoked } : {}) }, token ? `Logged out (${configPath(ctx.env)}).` : 'No stored token.');
}

async function whoami(ctx) {
  const a = await ctx.api.account();
  ctx.out.result(
    { user: a.user, team: a.team, token_source: ctx.tokenSource, api: ctx.api.base },
    `${a.user.email} on team ${a.team.name} (${a.team.slug}), token from ${ctx.tokenSource === 'env' ? 'CLOUDPLOY_TOKEN' : 'the config file'}.`,
  );
}

async function apps(ctx) {
  if (ctx.args.join(' ') === 'delete') return deleteApp(ctx);
  if (ctx.args.length || ctx.opts.yes) throw new UsageError('Use `cloudploy apps`, or `cloudploy apps delete` for the linked app (or --app <uuid>).');
  const list = await ctx.api.apps();
  ctx.out.result(
    {
      apps: list.map((a) => ({
        uuid: a.uuid,
        name: a.name,
        type: a.type,
        status: a.status,
        url: appUrl(a),
        target: a.target,
        server_id: a.server_id ?? null,
        last_deployed_at: a.last_deployed_at ?? null,
      })),
    },
    list.length
      ? columns(list.map((a) => [a.name, a.status, a.target === 'server' ? `server ${a.server_id}` : 'CloudPloy Cloud', appUrl(a) ?? '', a.uuid]))
      : 'No apps yet. Run `cloudploy up` in a folder to create one.',
  );
}

const SERVER_POWER = {
  start: 'Starting server {id}. `cloudploy servers` shows when it is running.',
  stop: 'Stopping server {id}. Its apps and databases are down until `cloudploy servers start {id}`.',
};
const SERVER_REFUSED = {
  not_found: EXPLAIN.server_not_found,
  not_stopped: 'The server is not stopped, so there is nothing to start. `cloudploy servers` shows its state.',
};

async function servers(ctx) {
  const [sub, id, ...rest] = ctx.args;
  if (sub === 'start' || sub === 'stop') {
    if (!/^\d+$/.test(id ?? '') || rest.length) throw new UsageError(`\`cloudploy servers ${sub}\` takes one server id, a number from \`cloudploy servers\`.`);
    try {
      ctx.out.result(await ctx.api.serverPower(id, sub), SERVER_POWER[sub].replaceAll('{id}', id));
    } catch (e) {
      e.message = SERVER_REFUSED[e.code] ?? e.message;
      throw e;
    }
    return;
  }
  if (ctx.args.length && ctx.args.join(' ') !== 'ls') throw new UsageError('Use `cloudploy servers`, `servers start <id>` or `servers stop <id>`.');
  const list = await ctx.api.servers();
  ctx.out.result(
    { servers: list },
    list.length
      ? columns(list.map((s) => [String(s.id), s.name, s.status, [s.provider, s.region].filter(Boolean).join(' '), s.instance_type ?? '', s.ip_address ?? '']))
      : 'No servers. Add one on the Servers page of the console, or deploy to CloudPloy Cloud with `cloudploy up`.',
  );
}

const REGISTRIES = {
  ls: { args: 0, usage: '`cloudploy registries` takes no argument.' },
  add: {
    args: 1,
    usage: '`cloudploy registries add <host> --username <name>` takes the registry\'s host, such as ghcr.io. The password is read from stdin or asked for, never an argument.',
  },
  remove: { args: 1, usage: '`cloudploy registries remove` takes one login: its id or its host.' },
};

async function registries(ctx) {
  const { api, out, opts, args } = ctx;
  const sub = { list: 'ls', rm: 'remove' }[args[0]] ?? args[0] ?? 'ls';
  const rest = args.slice(1);
  if (!Object.hasOwn(REGISTRIES, sub)) {
    throw new UsageError('Use `cloudploy registries`, `registries add <host> --username <name>` or `registries remove <id or host>`. A login is checked when it is added; there is no separate verify.');
  }
  if (rest.length !== REGISTRIES[sub].args || (opts.username === undefined) === (sub === 'add')) throw new UsageError(REGISTRIES[sub].usage);
  const table = (r) =>
    r.registries.length
      ? columns(r.registries.map((x) => [String(x.id), x.host, x.username ?? '(unreadable)', x.verified ? 'verified' : 'not verified', x.created_at ?? '']))
      : ['No registry logins. Add one with `cloudploy registries add <host> --username <name>`.'];
  try {
    if (sub === 'ls') {
      const r = await api.registries();
      out.result(r, table(r));
    } else if (sub === 'add') {
      const password = await secret(ctx, `Password or access token for ${opts.username} at ${rest[0]}: `);
      if (!password) throw new UsageError('No password on stdin. Pipe it: `printf %s "$PASSWORD" | cloudploy registries add <host> --username <name>`.');
      const r = await api.addRegistry({ host: rest[0], username: opts.username, password });
      out.result(r, [`Saved the login for ${rest[0]}. The next deploy of an image from it uses it.`, ...table(r)]);
    } else {
      const want = rest[0].toLowerCase();
      const found = (await api.registries()).registries.find((x) => String(x.id) === want || x.host === want);
      if (!found) throw new CliError('not_found', `No registry login "${rest[0]}" on this team. \`cloudploy registries\` lists them.`);
      const r = await api.removeRegistry(found.id);
      out.result(r, [`Removed the login for ${found.host}. Images already pulled keep running; the next pull from it is anonymous.`, ...table(r)]);
    }
  } catch (e) {
    if (e.status === 404) e.message = 'Private registries are not available for this team yet. The console says more.';
    throw e;
  }
}

async function deleteApp(ctx) {
  const { api, out, opts, stdin, stderr } = ctx;
  if (!opts.yes && (out.json || !stdin.isTTY)) {
    throw new UsageError('Deleting an app removes its containers, files, custom domains and DNS records for good. Pass --yes to delete it.');
  }
  const link = await linkedApp(ctx);
  const app = await api.app(link.app);
  if (!opts.yes) {
    stderr.write(`This deletes ${app.name} for good: its containers, files, custom domains and DNS records.\n`);
    if ((await ask('Type the app\'s name to delete it: ', { stdin, stderr })) !== app.name) {
      throw new CliError('aborted', 'Not deleted: the name did not match.');
    }
  }
  const r = await api.deleteApp(app.uuid);
  const unlinked = Boolean(link.dir);
  if (unlinked) await removeLink(link.dir);
  out.result({ app: { uuid: app.uuid, name: app.name }, status: r.status, unlinked }, `Deleting ${app.name}.${unlinked ? ' Removed its .cloudploy.json.' : ''}`);
}

async function link(ctx) {
  const { api, out, args, cwd, stdin, stderr } = ctx;
  const want = args[0] ?? ctx.opts.app;
  const [account, apps] = await Promise.all([api.account(), api.apps()]);
  let app;
  if (want) {
    const w = want.toLowerCase();
    const byId = apps.find((a) => a.uuid.toLowerCase() === w);
    const byName = apps.filter((a) => a.name.toLowerCase() === w);
    if (byId) app = byId;
    else if (byName.length === 1) app = byName[0];
    else if (byName.length > 1) {
      throw new CliError('ambiguous_app', `${byName.length} apps are named "${want}". Pass the uuid: ${byName.map((a) => a.uuid).join(', ')}.`);
    } else {
      throw new CliError('not_found', `No app "${want}" on team ${account.team.slug}. \`cloudploy link\` on a terminal lists them.`);
    }
  } else if (out.json || !stdin.isTTY) {
    throw new UsageError(
      `Pass the app: \`cloudploy link <uuid or name>\`. Apps on team ${account.team.slug}: ${apps.map((a) => `${a.name} (${a.uuid})`).join(', ') || 'none'}.`,
    );
  } else {
    if (!apps.length) throw new CliError('no_apps', 'The team has no apps yet. Run `cloudploy up` to create one from this folder.');
    apps.forEach((a, i) => stderr.write(`${String(i + 1).padStart(3)}. ${a.name}  ${a.status}  ${a.uuid}\n`));
    const n = Number(await ask(`App (1-${apps.length}): `, { stdin, stderr }));
    if (!Number.isInteger(n) || n < 1 || n > apps.length) throw new UsageError('No app picked.');
    app = apps[n - 1];
  }
  const path = await writeLink(cwd, { app: app.uuid, name: app.name, team: account.team.slug });
  out.result({ app: { uuid: app.uuid, name: app.name }, team: account.team.slug, file: path }, `Linked ${cwd} to ${app.name} (${app.uuid}).`);
}

async function up(ctx) {
  const { api, out, opts, args, env, pollMs } = ctx;
  if (args.length > 1) throw new UsageError('`cloudploy up` takes one folder.');
  const dir = resolve(ctx.cwd, args[0] ?? '.');
  const st = await stat(dir).catch(() => null);
  if (!st?.isDirectory()) throw new UsageError(`${dir} is not a folder.`);
  if (opts.cloud && opts.server) throw new CliError('invalid_target', EXPLAIN.invalid_target, { exitCode: 2 });
  if (opts.server !== undefined && !/^\d+$/.test(opts.server)) throw new UsageError('--server takes a server id (a number).');
  const image = opts.image?.trim();
  if (opts.image !== undefined && !image) throw new UsageError('--image takes an image reference, such as nginx:1.27.');
  if (opts.port !== undefined) {
    if (!image) throw new UsageError('--port applies only with --image.');
    const n = Number(opts.port);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new UsageError('--port takes a number from 1 to 65535.');
  }
  if (image && opts['dry-run']) throw new UsageError('--dry-run lists a folder upload; --image uploads nothing.');
  checkTimeout(opts);

  if (opts['dry-run']) {
    const { entries, skipped, bytes } = await collect(dir);
    for (const s of skipped) out.warn(`left out ${s.path}: ${s.reason}`);
    const paths = entries.map((e) => (e.type === 'dir' ? `${e.path}/` : e.path));
    out.result(
      { dir, entries: entries.length, bytes, paths, skipped },
      [...paths, `${entries.length} entries, ${mb(bytes)} unpacked.`],
    );
    return 0;
  }

  const account = await api.account();
  const team = account.team.slug;
  let link = opts.app ? { app: opts.app } : await readLink(dir);
  if (link?.team && link.team !== team) {
    throw new CliError(
      'team_mismatch',
      `This folder is linked to an app on team ${link.team}, but the token is for team ${team}. Use a token of team ${link.team}, or run \`cloudploy link\`.`,
    );
  }

  let app;
  let created = false;
  if (link) {
    if (opts.cloud || opts.server || opts.name || opts.port) {
      out.warn('--cloud, --server, --name and --port only apply to a new app; this folder is already linked.');
    }
    try {
      app = await api.app(link.app);
    } catch (e) {
      if (e.code === 'not_found') {
        e.message = `The linked app ${link.app} is not on team ${team} (deleted, or another team). Remove .cloudploy.json to create a new app, or run \`cloudploy link\`.`;
      }
      throw e;
    }
  } else {
    const name = (opts.name ?? (image ? '' : basename(dir))).trim();
    const input = opts.server ? { target: 'server', server_id: Number(opts.server) } : { target: 'cloud' };
    if (name) input.name = name;
    if (image) {
      input.image = image;
      if (opts.port !== undefined) input.port = Number(opts.port);
    }
    out.info(`Creating app ${name || image} on ${opts.server ? `server ${opts.server}` : 'CloudPloy Cloud'}...`);
    const res = await api.createApp(input);
    app = res.app;
    created = true;
    await writeLink(dir, { app: app.uuid, name: app.name, team });
    out.info(`Created ${app.name} (${app.uuid}); linked in .cloudploy.json.`);
    try {
      app = await api.app(app.uuid);
    } catch {
    }
  }

  if (image) {
    const deployment = await api.deploy(app.uuid, undefined, image);
    const cUrl = consoleUrl(env, team, app.uuid);
    out.info(`Deploying ${app.name} from ${image} (deployment ${deployment.uuid})${cUrl ? `: ${cUrl}` : ''}`);
    return finishDeploy(ctx, app, deployment, { app: brief(app), created, image, console_url: cUrl });
  }

  out.info(`Packing ${dir}...`);
  const packed = await pack(dir, { maxBytes: Number(env.CLOUDPLOY_MAX_UPLOAD_BYTES) || undefined });
  const onInt = () => {
    packed.cleanup().finally(() => {
      ctx.stderr.write('\nStopped. A deploy that was queued keeps running; `cloudploy logs --build --follow` follows it.\n');
      process.exit(130);
    });
  };
  process.once('SIGINT', onInt);
  try {
    for (const s of packed.skipped.slice(0, 20)) out.warn(`left out ${s.path}: ${s.reason}`);
    if (packed.skipped.length > 20) out.warn(`and ${packed.skipped.length - 20} more left out.`);
    if (packed.paths.some((p) => p === '.env' || p.endsWith('/.env'))) {
      out.warn('.env is uploaded with the folder. Add it to .cloudployignore to keep it out, and use `cloudploy env set` for secrets.');
    }
    out.info(`Packed ${packed.files} files (${mb(packed.bytes)}) into ${mb(packed.size)}.`);

    const upload = await api.createUpload(app.uuid, packed.size);
    out.info(`Uploading ${mb(packed.size)}...`);
    await putFile(upload.put_url, packed.file, packed.size, { warn: (m) => out.warn(m), retryMs: pollMs });
    const deployment = await api.deploy(app.uuid, upload.upload_id);
    const cUrl = consoleUrl(env, team, app.uuid);
    out.info(`Deploying ${app.name} (deployment ${deployment.uuid})${cUrl ? `: ${cUrl}` : ''}`);

    const base = {
      app: brief(app),
      created,
      upload: { id: upload.upload_id, size: packed.size, files: packed.files },
      console_url: cUrl,
    };
    return await finishDeploy(ctx, app, deployment, base);
  } finally {
    process.removeListener('SIGINT', onInt);
    await packed.cleanup();
  }
}

async function finishDeploy(ctx, app, deployment, base) {
  const { api, out, opts } = ctx;
  if (opts.detach) {
    out.result(
      { ...base, deployment: { uuid: deployment.uuid, status: deployment.status } },
      'Deploy queued. Follow it with `cloudploy logs --build --follow`.',
    );
    return 0;
  }
  const deadline = opts.timeout === undefined ? Infinity : Date.now() + Number(opts.timeout) * 1000;
  const final = await followDeploy(ctx, app.uuid, deployment.uuid, { deadline });
  if (!final) {
    throw new CliError(
      'deploy_timeout',
      `The deploy is still running after ${opts.timeout} s. It was not stopped. Check it with \`cloudploy status\`, or follow it with \`cloudploy logs --build --follow\`.`,
      { details: { ...base, deployment: { uuid: deployment.uuid } } },
    );
  }
  const view = await api.app(app.uuid).catch(() => app);
  const result = { ...base, app: brief(view), deployment: { uuid: final.uuid, status: final.status, duration: final.duration } };
  if (final.status !== 'success') {
    throw new CliError('deploy_failed', `The deploy ${final.status === 'cancelled' ? 'was cancelled' : 'failed'}. The log above says why; \`cloudploy logs --build\` shows it again.`, {
      details: result,
    });
  }
  const url = appUrl(view);
  out.result(result, `Deployed ${view.name}${url ? `: ${url}` : '.'}`);
  return 0;
}

async function rollback(ctx) {
  const { api, out, args, env } = ctx;
  if (args.length) throw new UsageError('`cloudploy rollback` takes no argument; it goes back one release. Run it in a linked folder, or pass --app.');
  const link = await linkedApp(ctx);
  const app = await api.app(link.app);
  const r = await api.rollback(app.uuid);
  const base = { app: brief(app), rollback: true, console_url: consoleUrl(env, link.team, app.uuid) };
  if (!r.deployment) {
    out.result(
      { ...base, status: r.status, deployment: null },
      `Rolling back ${app.name}: CloudPloy is removing what its failed first deploy left behind. Check it with \`cloudploy status\`.`,
    );
    return 0;
  }
  out.info(`Rolling back ${app.name} (deployment ${r.deployment})`);
  return finishDeploy(ctx, app, await api.deployment(r.deployment), base);
}

async function redeploy(ctx) {
  const { api, out, args, env } = ctx;
  if (args.length) throw new UsageError('`cloudploy redeploy` takes no folder; it uploads nothing. Run it in a linked folder, or pass --app.');
  checkTimeout(ctx.opts);
  const link = await linkedApp(ctx);
  const app = await api.app(link.app);
  const deployment = await api.deploy(app.uuid);
  const cUrl = consoleUrl(env, link.team, app.uuid);
  out.info(`Redeploying ${app.name} (deployment ${deployment.uuid})${cUrl ? `: ${cUrl}` : ''}`);
  const source = deployment.upload_id ? { upload_id: deployment.upload_id } : { branch: deployment.branch ?? null };
  return finishDeploy(ctx, app, deployment, { app: brief(app), source, console_url: cUrl });
}

const OUTAGE_MS = 7 * 60_000;

async function steady(pollMs, read) {
  let failures = 0;
  let heardAt;
  const alive = () => {
    failures = 0;
    heardAt = Date.now();
  };
  for (;;) {
    try {
      return await read(alive);
    } catch (e) {
      if (e.code === 'rate_limited') await sleep((e.retryAfter ?? 5) * 1000);
      else if ((e.code === 'network_error' || (e.status ?? 0) >= 500) && (++failures <= 5 || Date.now() - heardAt < OUTAGE_MS)) await sleep(pollMs * Math.min(failures, 5));
      else throw e;
    }
  }
}

async function followDeploy(ctx, appUuid, depUuid, { follow = true, deadline = Infinity } = {}) {
  const { api, out, pollMs } = ctx;
  let after = 0;
  let step = null;
  let page;
  for (;;) {
    page = await steady(pollMs, () => api.deployLogs(appUuid, depUuid, after));
    for (const l of page.lines ?? []) {
      if (!out.json && l.step !== step) {
        step = l.step;
        out.stdout.write(`--- ${step}\n`);
      }
      out.log({ deployment: depUuid, seq: l.seq, step: l.step, stream: l.stream, at: l.at, line: l.line }, l.line);
      after = l.seq;
    }
    if (page.next_after) continue;
    if (page.finished || !follow) break;
    if (Date.now() >= deadline) return null;
    await sleep(pollMs);
  }
  if (page.log_removed) out.info('This log is no longer stored. Logs are kept for at most 90 days.');
  return { ...await api.deployment(depUuid), log_removed: page.log_removed };
}

const COMMAND_ENDED = {
  failed: (c) => (c.exit_code === null ? `The command did not run: ${c.error}` : `The command exited with code ${c.exit_code}.`),
  timed_out: (c) => `The command was stopped after ${c.timeout_seconds} s, its time limit. Give it longer with --timeout (at most 1800).`,
  cancelled: () => 'The command was cancelled.',
};

async function runCommand(ctx) {
  const { api, out, opts, pollMs } = ctx;
  const command = ctx.args.join(' ').trim();
  if (!command) throw new UsageError('Say what to run: `cloudploy run php artisan migrate`, or `cloudploy run -- ls -la` for a command with options.');
  const body = { command };
  if (opts.timeout !== undefined) {
    body.timeout_seconds = Number(opts.timeout);
    if (!/^[1-9]\d*$/.test(opts.timeout) || body.timeout_seconds > 1800) throw new UsageError('--timeout takes whole seconds, 1 to 1800.');
  }
  const { app } = await linkedApp(ctx);
  let cmd = await api.runCommand(app, body);
  out.info(`Running \`${cmd.command}\` in a new container of the app (command ${cmd.id}). Ctrl-C stops it.`);
  const onInt = () => {
    api.cancelCommand(app, cmd.id).catch(() => {}).finally(() => {
      ctx.stderr.write('\nStopped the command.\n');
      process.exit(130);
    });
  };
  process.once('SIGINT', onInt);
  try {
    for (let shown = 0; ; cmd = await steady(pollMs, () => api.command(app, cmd.id))) {
      const ended = cmd.status !== 'queued' && cmd.status !== 'running';
      const text = cmd.output ?? '';
      const upTo = ended ? text.length : text.lastIndexOf('\n') + 1;
      if (upTo > shown) {
        for (const line of text.slice(shown, upTo).replace(/\n$/, '').split('\n')) out.log({ command: cmd.id, line }, line);
        shown = upTo;
      }
      if (ended) break;
      await sleep(pollMs);
    }
  } finally {
    process.removeListener('SIGINT', onInt);
  }
  const { output: _output, ...rest } = cmd;
  const result = { app, command: rest };
  if (cmd.status !== 'succeeded') {
    throw new CliError('command_failed', COMMAND_ENDED[cmd.status]?.(cmd) ?? `The command ended as ${cmd.status}.`, { details: result, exitCode: cmd.exit_code || 1 });
  }
  out.result(result, undefined);
}

const KINDS = ['postgres', 'mysql', 'redis'];
const DB = {
  ls: { args: 0, opts: [], usage: '`cloudploy db ls` takes no argument.' },
  create: { args: 1, opts: ['kind', 'cloud', 'server', 'version', 'memory'], usage: '`cloudploy db create` takes one name.' },
  link: { args: 1, opts: ['var'], usage: '`cloudploy db link` takes one database: its id or name.' },
  'backups ls': { args: 1, opts: [], usage: '`cloudploy db backups ls` takes one database: its id or name.' },
  'backups run': { args: 1, opts: [], usage: '`cloudploy db backups run` takes one database: its id or name.' },
  'backups restore': { args: 2, opts: ['confirm'], usage: '`cloudploy db backups restore` takes a database (its id or name) and a backup id.' },
  import: { args: 2, opts: ['confirm', 'detach', 'timeout'], usage: '`cloudploy db import` takes a database (its id or name) and a dump file.' },
  stop: { args: 1, opts: [], usage: '`cloudploy db stop` takes one database: its id or name.' },
  start: { args: 1, opts: [], usage: '`cloudploy db start` takes one database: its id or name.' },
  'password rotate': { args: 1, opts: [], usage: '`cloudploy db password rotate` takes one database: its id or name.' },
  delete: { args: 1, opts: ['confirm', 'unlink'], usage: '`cloudploy db delete` takes one database: its id or name.' },
};
const DB_ACTION = {
  stop: ['stop', 'Stopping {name}. Linked apps cannot reach it until `cloudploy db start {name}`.'],
  start: ['start', 'Starting {name}. Check `cloudploy db ls` until its status is running.'],
  'password rotate': ['rotate-password', 'Rotating the password of {name}. Linked apps that were deployed are redeployed with the new one. The password is never shown.'],
};

async function named(found, call) {
  try {
    return await call();
  } catch (e) {
    if (e.code === 'confirm_name_required') e.message = `Pass the database's exact name: --confirm ${found.name}.`;
    throw e;
  }
}

async function findDatabase(api, want) {
  const w = want.toLowerCase();
  const all = await api.databases();
  const found = all.filter((d) => d.public_id === w);
  if (!found.length) found.push(...all.filter((d) => d.name.toLowerCase() === w));
  if (!found.length) throw new CliError('not_found', `No database "${want}" on this team. \`cloudploy db ls\` lists them.`);
  if (found.length > 1) {
    throw new CliError('ambiguous_database', `${found.length} databases are named "${want}". Pass the id: ${found.map((d) => d.public_id).join(', ')}.`);
  }
  return found[0];
}

async function db(ctx) {
  const { api, out, opts, args } = ctx;
  const words = args[0] === 'backups' || args[0] === 'password' ? 2 : 1;
  const sub = args.slice(0, words).join(' ').replace(/^list$/, 'ls');
  const rest = args.slice(words);
  if (!Object.hasOwn(DB, sub)) {
    throw new UsageError('Use `cloudploy db ls`, `db create <name>`, `db link`, `db import`, `db stop`, `db start`, `db password rotate`, `db delete` or `db backups ls|run|restore`, each with a database.');
  }
  if (rest.length !== DB[sub].args) throw new UsageError(DB[sub].usage);
  const stray = Object.keys(COMMANDS.db).find((o) => opts[o] !== undefined && !DB[sub].opts.includes(o));
  if (stray) throw new UsageError(`--${stray} does not apply to \`cloudploy db ${sub}\`.`);
  if (sub === 'ls') {
    const all = await api.databases();
    out.result(
      { databases: all },
      all.length
        ? columns(all.map((d) => [d.name, `${d.kind} ${d.version}`, d.status, d.server_name ?? '', d.public_id]))
        : 'No databases. Create one with `cloudploy db create`.',
    );
    return;
  }
  if (sub === 'create') {
    if (!KINDS.includes(opts.kind)) throw new UsageError(`--kind is ${KINDS.join(', ')}.`);
    if (Boolean(opts.cloud) === (opts.server !== undefined)) {
      throw new UsageError('Say where the database runs: --cloud, or --server <id> with one of the team\'s servers (`cloudploy servers` lists them).');
    }
    if (opts.server !== undefined && !/^\d+$/.test(opts.server)) throw new UsageError('--server takes a server id (a number).');
    if (opts.memory !== undefined && !/^\d+$/.test(opts.memory)) throw new UsageError('--memory takes megabytes: 256, 512, 1024 or 2048.');
    const body = { name: rest[0], kind: opts.kind, ...(opts.cloud ? { target: 'cloud' } : { target: 'server', server_id: Number(opts.server) }) };
    if (opts.version !== undefined) body.version = opts.version;
    if (opts.memory !== undefined) body.memory_mb = Number(opts.memory);
    const database = await api.createDatabase(body);
    const next = `Run \`cloudploy db ls\` until its status is running, then \`cloudploy db link ${database.name}\` in the app's folder.`;
    out.result({ database, next }, `Creating ${database.name} (${database.kind} ${database.version}) on ${database.server_name}. ${next}`);
    return;
  }
  if (sub === 'link') {
    const { app } = await linkedApp(ctx);
    const found = await findDatabase(api, rest[0]);
    const { database } = await api.linkDatabase(found.public_id, opts.var ? { app, var_name: opts.var } : { app });
    const varName = database.links.find((l) => l.app_uuid === app)?.var_name ?? null;
    out.result(
      { app, database, var_name: varName, next: 'Run `cloudploy redeploy` to apply: the next deploy adds the variables and joins the database\'s network.' },
      `Linked the app to ${database.name} (${database.kind}); its URL comes in ${varName}. Run \`cloudploy redeploy\` to apply.`,
    );
    return;
  }
  if (sub === 'backups restore') {
    if (!/^\d+$/.test(rest[1])) throw new UsageError('The backup is its id, a number from `cloudploy db backups ls`.');
    if (!opts.confirm) throw new UsageError('A restore replaces the database\'s data with the backup. Pass --confirm <the database\'s name> to go ahead.');
  }
  if (sub === 'import') return importDump(ctx, rest);
  if (sub === 'delete' && !opts.confirm) throw new UsageError('A delete removes the database and its data for good. Pass --confirm <the database\'s name> to go ahead.');
  const found = await findDatabase(api, rest[0]);
  if (sub === 'delete') {
    const database = await named(found, () => api.deleteDatabase(found.public_id, opts.confirm, opts.unlink));
    out.result({ database }, `Deleting ${database.name} with its data.`);
    return;
  }
  if (DB_ACTION[sub]) {
    const [action, says] = DB_ACTION[sub];
    out.result({ database: await api.databaseAction(found.public_id, action) }, says.replaceAll('{name}', found.name));
    return;
  }
  if (sub === 'backups restore') {
    const database = await named(found, () => api.restoreBackup(found.public_id, rest[1], opts.confirm));
    const next = 'A backup of the data as it is now is taken first. Check `cloudploy db ls` until its status is running.';
    out.result({ database, backup: Number(rest[1]), next }, `Restoring ${database.name} from backup ${rest[1]}. ${next}`);
    return;
  }
  const { data, ...settings } = await (sub === 'backups run' ? api.backupNow(found.public_id) : api.backups(found.public_id));
  const daily = settings.enabled && settings.hour !== null
    ? `A backup runs daily at ${String(settings.hour).padStart(2, '0')}:00 UTC and is kept ${settings.retention_days} days.`
    : 'Daily backups are off.';
  out.result(
    { database: found.public_id, backups: data, ...settings },
    sub === 'backups run'
      ? `Backup queued. \`cloudploy db backups ls ${found.name}\` shows when it is done.`
      : data.length
        ? columns(data.map((b) => [String(b.id), b.started_at, b.trigger, b.status, b.size_bytes ? mb(b.size_bytes) : b.error ?? '']))
        : `No backups yet. ${daily} Run one now with \`cloudploy db backups run ${found.name}\`.`,
  );
}

const IMPORT_MAX = 5 * 1024 ** 3;
const IMPORT_CHECK = '`cloudploy db ls --json` shows its status, and last_error if the import failed.';

async function importDump(ctx, [want, path]) {
  const { api, out, opts, pollMs } = ctx;
  if (!opts.confirm) throw new UsageError('An import replaces the database\'s data with the dump. Pass --confirm <the database\'s name> to go ahead.');
  checkTimeout(opts);
  const file = resolve(ctx.cwd, path);
  const size = (await stat(file).then((st) => st.isFile() && st, () => null))?.size;
  if (size === undefined) throw new UsageError(`${file} is not a file.`);
  if (!size) throw new UsageError(`${file} is empty. Pick the dump file.`);
  if (size > IMPORT_MAX) throw new CliError('import_too_large', EXPLAIN.import_too_large);
  const found = await findDatabase(api, want);
  const note = (line, more) => (out.json ? out.log({ line, ...more }) : out.info(line));
  let id;
  let database = await named(found, async () => {
    if (opts.confirm !== found.name) throw new CliError('confirm_name_required');
    if (found.status !== 'running') throw new CliError('database_not_running', EXPLAIN.database_not_running);
    try {
      const upload = await api.startImport(found.public_id, size);
      id = upload.import_id;
      out.info(`Uploading ${basename(file)} (${mb(size)}) for ${found.name}...`);
      let tenths = 0;
      await putFile(upload.put_url, file, size, {
        what: 'dump',
        again: 'Run `cloudploy db import` again.',
        warn: (m) => out.warn(m),
        retryMs: pollMs,
        sent: (bytes) => {
          if (Math.floor((bytes * 10) / size) === tenths) return;
          tenths = Math.floor((bytes * 10) / size);
          note(`Uploaded ${tenths * 10}%`, { percent: tenths * 10 });
        },
      });
      return await api.restoreBackup(found.public_id, id, opts.confirm, 'imports');
    } catch (e) {
      if (e.code === 'uploads_unavailable') e.message = 'CloudPloy cannot take uploads right now. Try again in a few minutes.';
      throw e;
    }
  });
  const state = () => ({ database, import: id });
  if (opts.detach) {
    out.result({ ...state(), size, next: IMPORT_CHECK }, `Import started. ${IMPORT_CHECK}`);
    return;
  }
  out.info('Import started. The data as it is now is backed up first and put back if the import fails. Linked apps lose their connection while it runs.');
  const deadline = opts.timeout === undefined ? Infinity : Date.now() + Number(opts.timeout) * 1000;
  while (database.operation === 'restore') {
    if (Date.now() >= deadline) {
      throw new CliError('import_timeout', `The import is still running after ${opts.timeout} s. It was not stopped. ${IMPORT_CHECK}`, { details: state() });
    }
    await sleep(pollMs);
    database = await steady(pollMs, () => api.database(found.public_id));
  }
  if (database.last_error) throw new CliError('import_failed', database.last_error, { details: state() });
  out.result({ ...state(), size }, `Imported ${basename(file)} into ${database.name}.`);
}

const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

function sinceTime(given) {
  const [, n, unit] = /^([1-9]\d*)([smhd])$/.exec(given) ?? [];
  const at = n ? Date.now() - Number(n) * UNIT_MS[unit] : /^\d{4}-\d\d-\d\d/.test(given) ? Date.parse(given) : NaN;
  if (Number.isNaN(at)) throw new UsageError('--since takes 30s, 10m, 2h or 1d, or a time such as 2026-12-09T13:00:00Z.');
  return new Date(at).toISOString();
}

const POLL_INSTEAD = ['stream_unavailable', 'too_many_streams', 'not_found'];

async function streamLogs(ctx, app, params, print) {
  const { api, out, pollMs } = ctx;
  let last;
  const read = async (alive) => {
    for await (const event of api.runtimeLogStream(app, params, last, alive)) {
      const data = JSON.parse(event.data);
      if (event.event === 'line') {
        print(data);
        last = event.id;
      } else if (event.event === 'gap') {
        out.warn(`More than ${data.lines} lines were printed while the stream was away; the older ones are not shown. Read them with \`cloudploy logs --since\` or \`--search\`.`);
      } else if (event.event === 'end') return data.reason;
    }
  };
  try {
    while ((await steady(pollMs, read)) !== 'not_running') await sleep(pollMs);
  } catch (e) {
    if (!POLL_INSTEAD.includes(e.code)) throw e;
  }
}

async function logs(ctx) {
  const { api, out, opts, pollMs } = ctx;
  const build = opts.build || opts.deployment;
  const search = opts.search !== undefined;
  if (build && opts.since !== undefined) throw new UsageError('--since applies to the runtime log, not with --build or --deployment.');
  if (search && (build || opts.follow)) throw new UsageError('--search reads the runtime log once; it does not apply with --build, --deployment or --follow.');
  if (search && (!opts.search || [...opts.search].length > 200)) throw new UsageError('--search takes 1 to 200 characters.');
  if (opts.cursor !== undefined && !search) throw new UsageError('--cursor applies only with --search.');
  let since = opts.since === undefined ? undefined : sinceTime(opts.since);
  const { app } = await linkedApp(ctx);
  if (build) {
    const dep = opts.deployment ? { uuid: opts.deployment } : await api.latestDeployment(app);
    if (!dep) throw new CliError('not_deployed', EXPLAIN.not_deployed);
    const final = await followDeploy(ctx, app, dep.uuid, { follow: Boolean(opts.follow) });
    out.result({ deployment: { uuid: final.uuid, status: final.status }, log_removed: final.log_removed }, `Deployment ${final.uuid}: ${final.status}.`);
    return 0;
  }
  let lines = 100;
  if (opts.lines !== undefined) {
    lines = Number(opts.lines);
    if (!Number.isInteger(lines) || lines < 1 || lines > 500) throw new UsageError('--lines is 1 to 500.');
  }
  let seenAt = new Set();
  const print = (l) => {
    const key = `${l.at}\n${l.line}`;
    if (l.at === since && seenAt.has(key)) return;
    if (l.at !== since) {
      since = l.at;
      seenAt = new Set();
    }
    seenAt.add(key);
    out.log({ at: l.at, line: l.line }, l.line);
  };
  if (opts.follow) await streamLogs(ctx, app, { lines, since }, print);
  let first = !seenAt.size;
  let page;
  for (;;) {
    const read = () => api.runtimeLogs(app, { lines: first ? lines : 500, since, q: opts.search, cursor: opts.cursor });
    page = await (opts.follow ? steady(pollMs, read) : read());
    if (first && !page.running) out.warn('No copy of the app is running now.');
    (page.lines ?? []).forEach(print);
    first = false;
    if (!opts.follow) break;
    await sleep(Math.max(pollMs, 2500));
  }
  if (!search) {
    out.result({ app, running: page.running }, undefined);
    return 0;
  }
  if (page.scan_capped) out.warn('The search stopped at its cap (the newest 20,000 lines or 4 MB of each copy), so older lines were not searched.');
  if (page.next_cursor) out.info(`Older matches: run it again with --cursor ${page.next_cursor}.`);
  else if (!page.lines?.length) out.info(`No line contains "${opts.search}".`);
  out.result({ app, running: page.running, next_cursor: page.next_cursor ?? null, scan_capped: Boolean(page.scan_capped) }, undefined);
  return 0;
}

const POWER = {
  restart: 'Restart queued. Check it with `cloudploy status`.',
  stop: 'Stop queued. The app keeps its data and settings and answers 503 until `cloudploy start`.',
  start: 'Start queued. Check it with `cloudploy status`.',
};

async function power(ctx, action) {
  if (ctx.args.length) throw new UsageError(`\`cloudploy ${action}\` takes no argument. Run it in a linked folder, or pass --app.`);
  const { app } = await linkedApp(ctx);
  const r = await ctx.api.power(app, action);
  ctx.out.result({ app, status: r.status }, POWER[action]);
}

async function status(ctx) {
  const { api, out } = ctx;
  const link = await linkedApp(ctx);
  const [view, latest] = await Promise.all([api.app(link.app), api.latestDeployment(link.app)]);
  const url = appUrl(view);
  const where = view.server_id === null || view.server_id === undefined ? 'CloudPloy Cloud' : `server ${view.server_id}`;
  const replicas = view.scale?.replicas;
  const range = view.scale?.autoscale;
  const scaleError = view.scale?.last_error;
  out.result(
    {
      app: {
        uuid: view.uuid,
        name: view.name,
        type: view.type,
        status: view.status,
        url,
        server_id: view.server_id ?? null,
        replicas: replicas ?? null,
        ...(range === undefined ? {} : { autoscale: range }),
        ...(scaleError === undefined ? {} : { scale_error: scaleError }),
        last_deployed_at: view.last_deployed_at ?? null,
      },
      latest_deployment: latest
        ? { uuid: latest.uuid, status: latest.status, created_at: latest.created_at, finished_at: latest.finished_at, commit_message: latest.commit_message }
        : null,
      console_url: consoleUrl(ctx.env, link.team, view.uuid),
    },
    [
      `${view.name} (${view.uuid})`,
      `  status:   ${view.status}`,
      `  type:     ${view.type}`,
      `  runs on:  ${where}${replicas ? `, ${replicas} cop${replicas === 1 ? 'y' : 'ies'}` : ''}${range ? `, autoscaling from ${range.min} to ${range.max}` : ''}`,
      ...(scaleError ? [`  scale:    last scale failed: ${scaleError}`] : []),
      `  url:      ${url ?? '(none yet)'}`,
      `  deploy:   ${latest ? `${latest.status} ${latest.uuid} (${latest.created_at ?? ''})` : 'none yet'}`,
    ],
  );
}

async function deployments(ctx) {
  const { api, out, opts, args } = ctx;
  if (args[0] === 'cancel') {
    if (args.length !== 2 || opts.limit !== undefined) throw new UsageError('`cloudploy deployments cancel` takes one deployment uuid.');
    const { app } = await linkedApp(ctx);
    try {
      const deployment = await api.cancelDeployment(app, args[1]);
      out.result({ app, deployment }, `Cancelled deployment ${deployment.uuid}.`);
    } catch (e) {
      if (e.code === 'not_found') e.message = `No deployment ${args[1]} on this app. \`cloudploy deployments\` lists them.`;
      throw e;
    }
    return;
  }
  if (args.length) throw new UsageError('Use `cloudploy deployments` or `cloudploy deployments cancel <uuid>`.');
  const limit = Number(opts.limit ?? 20);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new UsageError('--limit is 1 to 100.');
  const { app } = await linkedApp(ctx);
  const list = await api.deployments(app, limit);
  out.result(
    { app, deployments: list },
    list.length
      ? columns(list.map((d) => [d.created_at ?? '', d.status, d.type, d.uuid, d.commit_message ?? '']))
      : 'No deployments yet. Run `cloudploy up`.',
  );
}

async function metrics(ctx) {
  const { api, out, opts, args } = ctx;
  const minutes = Number(opts.minutes ?? 60);
  if (args.length) throw new UsageError('`cloudploy metrics` takes no argument.');
  if (!Number.isInteger(minutes) || minutes < 15 || minutes > 1440) throw new UsageError('--minutes is 15 to 1440.');
  const { app } = await linkedApp(ctx);
  const r = await api.metrics(app, opts.minutes);
  const pct = (n) => (n === null ? '-' : `${n.toFixed(1)}%`);
  out.result(
    { app, ...r },
    r.points.length
      ? columns(r.points.map((p) => [p.at, `cpu ${pct(p.cpu_percent)}`, `memory ${pct(p.memory_percent)}`]))
      : `No metrics yet for the last ${r.minutes} minutes.`,
  );
}

async function previews(ctx) {
  if (ctx.args.length && ctx.args.join(' ') !== 'ls') throw new UsageError('`cloudploy previews` takes no argument.');
  const { app } = await linkedApp(ctx);
  const { settings, data } = await ctx.api.previews(app);
  ctx.out.result(
    { app, settings, previews: data },
    data.length
      ? columns(data.map((p) => [`#${p.pr_number}`, p.status, p.url ?? '', p.branch ?? '', p.title ?? '']))
      : `No previews. Pull request previews are ${settings.enabled ? 'on' : 'off'} for this app.`,
  );
}

const CHANNELS = {
  ls: { args: 0, usage: '`cloudploy alerts channels` takes no argument.' },
  add: { args: 2, usage: '`cloudploy alerts channels add <kind> <url>` takes slack, discord or webhook and the https:// address that gets the alerts.' },
  test: { args: 1, usage: '`cloudploy alerts channels test` takes one channel id from `cloudploy alerts channels`.' },
  remove: { args: 1, usage: '`cloudploy alerts channels remove` takes one channel id from `cloudploy alerts channels`.' },
};

async function alerts(ctx) {
  const { api, out, opts, args } = ctx;
  const [group, word = 'ls', ...rest] = args;
  const sub = { list: 'ls', rm: 'remove' }[word] ?? word;
  if (group !== 'channels' || !Object.hasOwn(CHANNELS, sub)) {
    throw new UsageError('Use `cloudploy alerts channels`, `alerts channels add <kind> <url>`, `alerts channels test <id>` or `alerts channels remove <id>`.');
  }
  if (rest.length !== CHANNELS[sub].args || (sub !== 'add' && (opts.name ?? opts.types) !== undefined)) throw new UsageError(CHANNELS[sub].usage);
  const [id] = rest;
  try {
    if (sub === 'ls') {
      const { channels } = await api.alertChannels();
      out.result(
        { channels },
        channels.length
          ? columns(channels.map((c) => [c.id, c.kind, c.name, c.url, c.enabled ? 'on' : 'off', c.kinds.join(',') || 'every type', c.last_error ?? '']))
          : 'No alert channels. Add one with `cloudploy alerts channels add slack <webhook address>`.',
      );
    } else if (sub === 'add') {
      const body = { kind: rest[0], url: rest[1] };
      if (opts.name !== undefined) body.name = opts.name;
      if (opts.types !== undefined) body.kinds = opts.types.split(',').map((t) => t.trim()).filter(Boolean);
      const { secret = null, ...channel } = await api.addAlertChannel(body);
      const next = `Send a test message with \`cloudploy alerts channels test ${channel.id}\`.`;
      out.result({ channel, secret, next }, [`Added ${channel.name} (${channel.id}).`, ...(secret ? [`Signing secret, shown this once: ${secret}`] : []), next]);
    } else if (sub === 'test') {
      const sent = { channel: id, ...(await api.testAlertChannel(id)) };
      if (!sent.delivered) throw new CliError('alert_not_delivered', `The test message did not arrive: ${sent.error}`, { details: sent });
      out.result(sent, 'The test message arrived.');
    } else {
      await api.removeAlertChannel(id);
      out.result({ channel: id, removed: true }, `Removed ${id}. Email alerts are not affected.`);
    }
  } catch (e) {
    if (e.code === 'not_found' && CHANNELS[sub].args === 1) e.message = `No alert channel "${id}" on this team. \`cloudploy alerts channels\` lists them.`;
    throw e;
  }
}

const PROTOCOLS = ['http/protobuf', 'grpc'];
const OTEL = {
  show: { args: 0, opts: ['team'] },
  set: { args: 1, opts: ['team', 'protocol', 'header', 'no-headers', 'attribute'] },
  off: { args: 0, opts: [] },
  remove: { args: 0, opts: ['team'] },
};
const OTEL_FROM = { app: 'the app\'s own setting', team: 'the team\'s default' };

function otelLines(r, team) {
  const more = team ? ' --team' : '';
  if (r.source === 'none') return [`No OpenTelemetry export is set${team ? ' for the team' : ''}. Set one with \`cloudploy otel set <endpoint>${more}\`.`];
  if (!r.enabled) return ['OpenTelemetry export is off for this app, whatever the team\'s default.'];
  const attributes = Object.entries(r.resource_attributes).map(([k, v]) => `${k}=${v}`);
  return [
    `OpenTelemetry export is on (${OTEL_FROM[r.source]}${team ? ', for apps without their own setting' : ''}).`,
    `  endpoint:    ${r.endpoint}`,
    `  protocol:    ${r.protocol}`,
    `  headers:     ${r.header_names.length ? `${r.header_names.join(', ')} (values are never shown)` : 'none'}`,
    `  attributes:  ${attributes.join(', ') || 'none'}`,
  ];
}

async function otel(ctx) {
  const { api, out, opts, args } = ctx;
  const sub = { rm: 'remove' }[args[0]] ?? args[0] ?? 'show';
  const rest = args.slice(1);
  if (!Object.hasOwn(OTEL, sub) || rest.length !== OTEL[sub].args) {
    throw new UsageError('Use `cloudploy otel`, `otel set <endpoint>`, `otel off` or `otel remove`. Add --team for the team\'s default.');
  }
  const stray = Object.keys(COMMANDS.otel).find((o) => opts[o] !== undefined && !OTEL[sub].opts.includes(o));
  if (stray) {
    throw new UsageError(`--${stray} does not apply to \`cloudploy otel ${sub}\`.${sub === 'off' && stray === 'team' ? ' To remove the team\'s default, run `cloudploy otel remove --team`.' : ''}`);
  }
  const body = { set: { endpoint: rest[0] }, off: { enabled: false }, remove: {} }[sub];
  if (sub === 'set') {
    if (!/^https:\/\/\S+$/.test(rest[0])) throw new UsageError('The endpoint is an https:// address, such as https://otlp.example.com:4318.');
    if (opts.protocol !== undefined && !PROTOCOLS.includes(opts.protocol)) throw new UsageError(`--protocol is ${PROTOCOLS.join(' or ')}.`);
    if (opts.header && opts['no-headers']) throw new UsageError('Give --header or --no-headers, not both.');
    const pairs = (list) => Object.fromEntries(list.map((kv) => pair(kv, '--header and --attribute take NAME=VALUE.')));
    if (opts.protocol) body.protocol = opts.protocol;
    if (opts.header || opts['no-headers']) body.headers = pairs(opts.header ?? []);
    if (opts.attribute) body.resource_attributes = pairs(opts.attribute);
  }
  const app = opts.team ? null : (await linkedApp(ctx)).app;
  let r;
  try {
    r = await api.otelExport(app, body);
  } catch (e) {
    if (e.code === 'invalid_input') e.message = 'The endpoint holds ***, a masked secret as `cloudploy otel` shows it. Give the full endpoint; the stored one is kept.';
    throw e;
  }
  const next = body && (app ? 'Run `cloudploy redeploy` to apply.' : 'Redeploy the team\'s apps to apply: `cloudploy redeploy` in each app\'s folder.');
  out.result({ app, ...r, ...(next ? { next } : {}) }, [...otelLines(r, opts.team), ...(next ? [next] : [])]);
}

export function launch(url, { platform = process.platform, run = spawn } = {}) {
  if (!/^https?:\/\//i.test(url)) return false;
  const [cmd, ...argv] = platform === 'darwin' ? ['open', url] : platform === 'win32' ? ['rundll32', 'url.dll,FileProtocolHandler', url] : ['xdg-open', url];
  try {
    const child = run(cmd, argv, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

const SIZES = ['tiny', 'small', 'medium', 'large'];
const NO_AUTOSCALE_ON_SERVER = 'This app cannot autoscale on its server. An app with a worker, cron jobs, a volume or a template runs a fixed number of copies, and so does every app of a team that keeps no metrics history. Give it a fixed number of copies: `cloudploy scale <copies>`.';

async function scale(ctx) {
  const { api, out, opts, args } = ctx;
  const body = {};
  if (args.length > 1) throw new UsageError('`cloudploy scale` takes one number of copies.');
  if (args.length) {
    body.replicas = Number(args[0]);
    if (!Number.isInteger(body.replicas) || body.replicas < 1 || body.replicas > 10) throw new UsageError('Copies are a whole number from 1 to 10.');
  }
  if (opts.size !== undefined) {
    if (!SIZES.includes(opts.size)) throw new UsageError(`--size is ${SIZES.join(', ')}.`);
    body.size = opts.size;
  }
  if (opts.autoscale !== undefined) {
    const [, min, max] = /^([1-3])-([1-3])$/.exec(opts.autoscale) ?? [];
    if (!min || Number(min) > Number(max)) throw new UsageError('--autoscale takes <min>-<max> with 1 <= min <= max <= 3, such as 1-3.');
    body.autoscale = { min: Number(min), max: Number(max) };
  }
  if (opts.sleep !== undefined) {
    if (opts.sleep !== 'on' && opts.sleep !== 'off') throw new UsageError('--sleep takes on or off.');
    body.sleep_when_idle = opts.sleep === 'on';
  }
  if (!Object.keys(body).length) throw new UsageError('Say what to change: `cloudploy scale <copies>`, --size, --autoscale or --sleep.');
  const { app } = await linkedApp(ctx);
  if (body.size && body.replicas === undefined && !body.autoscale) {
    body.replicas = (await api.app(app)).scale.replicas;
  }
  let r;
  try {
    r = await api.scale(app, body);
  } catch (e) {
    if (e.code === 'plan_limit' && e.details?.limit !== undefined) {
      e.message = `The team's plan allows ${e.details.limit} copies of an app. Ask for fewer, or change the plan in the console.`;
    }
    if (e.code === 'autoscale_unavailable' && (await api.app(app).catch(() => null))?.target === 'server') e.message = NO_AUTOSCALE_ON_SERVER;
    throw e;
  }
  const { app_uuid: _uuid, ...rest } = r;
  out.result(
    { app, ...rest },
    r.status === 'saved'
      ? `Saved. The app ${r.sleep_when_idle ? 'sleeps when idle and starts on the next request' : 'stays awake when idle'}.`
      : `Scaling to ${r.replicas} cop${r.replicas === 1 ? 'y' : 'ies'}${r.size ? ` at size ${r.size}` : ''}${r.autoscale ? `, autoscaling from ${r.autoscale.min} to ${r.autoscale.max}` : ''}. Check it with \`cloudploy status\`.`,
  );
}

async function open(ctx) {
  const { api, out, opts } = ctx;
  const link = await linkedApp(ctx);
  let url;
  if (opts.console) {
    const team = link.team ?? (await api.account()).team.slug;
    url = consoleUrl(ctx.env, team, link.app);
  } else {
    url = appUrl(await api.app(link.app));
    if (!url) throw new CliError('no_address', 'The app has no address yet. Deploy it with `cloudploy up`.');
  }
  if (!out.json) ctx.launch(url);
  out.result({ url, opened: !out.json }, url);
}

function dnsLines(records, txt) {
  return [
    ...records.map((r) => `  ${r.type}  ${r.name}  ${r.value}`),
    ...(records.length > 1 ? ['  (create one of these two, not both)'] : []),
    ...(txt ? [`  TXT  ${txt.name}  ${txt.value}`] : []),
  ];
}

async function domains(ctx) {
  const { api, out, opts, args } = ctx;
  const [sub, domain, ...rest] = args;
  const lists = sub === 'ls' || sub === 'list';
  const removes = sub === 'rm' || sub === 'remove';
  if (!lists && !removes && !['add', 'verify', 'primary'].includes(sub)) {
    throw new UsageError('Use `cloudploy domains ls`, `domains add <domain>`, `domains verify <domain>`, `domains primary <domain>` or `domains rm <domain>`.');
  }
  if (lists ? domain !== undefined : !domain || rest.length) {
    throw new UsageError(lists ? '`cloudploy domains ls` takes no argument.' : `\`cloudploy domains ${sub}\` takes one domain.`);
  }
  if (opts.primary && sub !== 'add') throw new UsageError('--primary applies only to `cloudploy domains add`.');
  const { app } = await linkedApp(ctx);
  if (lists) {
    const list = await api.domains(app);
    out.result(
      { app, ...list },
      list.domains.length
        ? list.domains.flatMap((d) => [
            [d.domain, d.status, d.is_primary && 'primary', d.ssl_enabled && 'ssl'].filter(Boolean).join('  '),
            ...dnsLines(list.instructions.find((i) => i.domain === d.domain)?.records ?? [], d.txt_record),
          ])
        : 'No custom domains. Add one with `cloudploy domains add <domain>`.',
    );
    return;
  }
  if (sub === 'add') {
    const r = await api.addDomain(app, opts.primary ? { domain, is_primary: true } : { domain });
    const name = r.domain.domain;
    const next =
      r.domain.status === 'active'
        ? 'The domain is already active on this app.'
        : r.records.length || r.domain.txt_record
          ? `Create the DNS records at the domain's DNS provider, then run \`cloudploy domains verify ${name}\`.`
          : 'CloudPloy created the DNS record in the team\'s Cloudflare. Check `cloudploy domains ls` in a minute or two.';
    out.result({ app, ...r, next }, [`Added ${name} (${r.domain.status}).`, ...dnsLines(r.records, r.domain.txt_record), next]);
    return;
  }
  if (sub === 'verify') {
    const r = await api.verifyDomain(app, domain);
    if (r.status !== 'verified') {
      throw new CliError(
        'domain_not_verified',
        `${r.message} Fix the DNS records, wait a few minutes, then run \`cloudploy domains verify ${r.domain}\` again.`,
        { details: r },
      );
    }
    const next = `${r.domain} is verified. CloudPloy routes it and orders its certificate in a few minutes. Check \`cloudploy domains ls\`.`;
    out.result({ app, ...r, next }, next);
    return;
  }
  if (sub === 'primary') {
    await api.primaryDomain(app, domain);
    out.result({ app, domain, primary: true }, `${domain} is now the primary domain. CloudPloy applies it in a minute or two.`);
    return;
  }
  const r = await api.removeDomain(app, domain);
  out.result({ app, ...r }, `Removed ${r.domain}. ${r.message}`);
}

async function envCmd(ctx) {
  const { api, out, opts, args } = ctx;
  const [sub, ...rest] = args;
  if (!['list', 'ls', 'set', 'import', 'unset', 'rm'].includes(sub)) {
    throw new UsageError('Use `cloudploy env list`, `env set KEY=VALUE...`, `env import <file>` or `env unset KEY...`.');
  }
  if (opts['from-file'] !== undefined && sub !== 'set') throw new UsageError('--from-file applies only to `cloudploy env set`.');
  const { app } = await linkedApp(ctx);
  if (sub === 'list' || sub === 'ls') {
    const keys = await api.envKeys(app);
    const flags = (v) => [v.secret && 'secret', v.empty && 'empty', v.required && 'required'].filter(Boolean).join(', ');
    out.result(
      { app, variables: keys.variables, database_keys: keys.database_keys ?? [] },
      [
        ...(keys.variables.length ? keys.variables.map((v) => `${v.key}${flags(v) ? `  (${flags(v)})` : ''}`) : ['No variables.']),
        ...(keys.database_keys ?? []).map((d) => `${d.key}  (from database ${d.database})`),
      ],
    );
    return 0;
  }
  if (sub === 'set' || sub === 'import') {
    const file = sub === 'import' ? rest.shift() : opts['from-file'];
    if (sub === 'import' && (!file || rest.length)) throw new UsageError('`cloudploy env import <file>` takes one .env file.');
    const pairs = file === undefined ? [] : await loadEnv(ctx.cwd, file);
    pairs.push(...rest.map((kv) => pair(kv, `"${kv.split('=')[0]}" is not KEY=VALUE.`)));
    if (!pairs.length) throw new UsageError('`cloudploy env set KEY=VALUE...`, or --from-file <path>.');
    const variables = [...new Map(pairs)].map(([key, value]) => ({ key, value, is_encrypted: Boolean(opts.secret) }));
    const r = await api.setEnv(app, variables);
    out.result(r, `Saved (${[...r.created, ...r.updated].join(', ')}). Run \`cloudploy redeploy\` to deploy with them.`);
    return 0;
  }
  if (!rest.length) throw new UsageError('`cloudploy env unset KEY...`');
  const r = await api.setEnv(app, [], rest);
  out.result(r, r.removed.length ? `Removed ${r.removed.join(', ')}. Run \`cloudploy redeploy\` to deploy without them.` : 'Nothing to remove.');
  return 0;
}
