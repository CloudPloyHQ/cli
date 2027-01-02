# cloudploy

[![CloudPloy MCP connector](https://glama.ai/mcp/connectors/com.cloudploy/cloudploy/badges/score.svg)](https://glama.ai/mcp/connectors/com.cloudploy/cloudploy)

Deploy a local folder to [CloudPloy](https://cloudploy.com) with no Git: `cloudploy up` packs the
folder, uploads it and deploys it, and streams the deploy log. Made for coding agents as much as
for people: when stdout is not a terminal every command prints JSON.

```bash
npm i -g cloudploy
cloudploy login          # opens the browser: approve the CLI for one team
cd my-app
cloudploy up             # first run creates an app on CloudPloy Cloud and links the folder
```

Node.js 20 or newer.

## Commands

| Command | What it does |
|---|---|
| `cloudploy login [--no-browser] [--read-only] [--timeout s]` | Signs in through the browser. It opens CloudPloy's approval page, where you pick the team and see what the CLI may do: read only with `--read-only`, otherwise reading and changes. It then waits up to 300 seconds (`--timeout`) on a local port for the answer and stores the sign-in in `~/.config/cloudploy/config.json` (mode 0600). The approval page shows the CLI as an unverified app at `127.0.0.1` that calls itself "Command line tool (CLI)". `--no-browser` prints the address instead of opening it; without a terminal, or with JSON output, browser sign-in needs it, and the address then comes as a log line with a `url` field. A new sign-in ends the one it replaces. The access token lasts an hour; the CLI renews it on its own. The sign-in belongs to the server that issued it: with another `--api` or `CLOUDPLOY_API` the CLI stops with `wrong_server` and sends nothing. |
| `cloudploy login --token` | Stores an API token (made under Settings > API tokens; tick "Allow changes" so it can deploy) after checking it. Reads the token from stdin when piped, with or without `--token`: `printf %s "$TOKEN" \| cloudploy login`. |
| `cloudploy logout` | Forgets the stored sign-in or token. A browser sign-in is also ended on CloudPloy; if that fails, the CLI says so and names the Connected apps page where you can remove it. |
| `cloudploy whoami` | The token's user and team. |
| `cloudploy apps` | Lists the team's apps: name, state, where each runs, address and uuid. Needs no linked folder. |
| `cloudploy apps delete [-y, --yes]` | Deletes the linked app (or `--app <uuid>`) for good: its containers, files, custom domains and DNS records. On a terminal it asks for the app's name; with no terminal, or with `--json`, it needs `--yes`. It also removes the folder's `.cloudploy.json`. Team owners and admins only. |
| `cloudploy servers` | Lists the team's servers: id, name, state, provider and region, size and address. The id is what `--server` takes. Needs no linked folder. |
| `cloudploy link [app]` | Links the folder to an app (uuid or name) in `.cloudploy.json`; on a terminal it lists the team's apps. |
| `cloudploy up [dir] [--cloud \| --server <id>] [--name n] [-d, --detach] [--timeout s] [--dry-run]` | Packs the folder (honouring `.gitignore`, nested ones too, and `.cloudployignore`; `.git` is always left out, and `node_modules` when CloudPloy installs it itself), creates and links an app on first use (CloudPloy Cloud by default), uploads, deploys and streams the log. Exits 1 if the deploy fails. At most 200 MB packed. |
| `cloudploy up --image <ref> [--port n]` | Runs a public registry image (`nginx:1.27`, `ghcr.io/owner/app:v2`) instead of uploading: creates and links an image app on first use (named after the image, port 80 by default); in a linked image app folder it switches to the new image. Nothing is uploaded. |
| `cloudploy redeploy [-d, --detach] [--timeout s]` | Deploys the linked app again, uploading nothing: its Git branch, or for an app without one its last uploaded folder (uploads are kept 7 days; after that brain answers `upload_required` and `cloudploy up` uploads it again). Use it after `env set`. Streams the log; exits 1 if the deploy fails. |
| `cloudploy run [--timeout s] [--] <command>` | Runs a one-off command (`cloudploy run php artisan migrate:status`, `cloudploy run -- ls -la`) as one `sh -c` line in a new container of the app's current release, with its variables and volume, never in the container that serves traffic. Prints the output as it grows and exits with the command's exit code. `--timeout` stops it after 1 to 1800 seconds (300 by default). One command at a time per app; Ctrl-C cancels it. For apps on the team's own servers (`commands_unavailable_on_cloud` on CloudPloy Cloud). JSON: each output line as `{"type": "log", "command": "<id>", "line": "..."}`, then `{"ok": true, "app", "command"}` with the command's `id`, `status`, `exit_code` and times. |
| `cloudploy rollback [-d, --detach]` | Goes back to the release that ran before the last deploy, with no build and no upload. Streams the log; exits 1 if it fails. For an app whose first deploy failed it removes what that deploy left behind. |
| `cloudploy logs [--build] [--deployment <uuid>] [-f] [-n <lines>] [--since <time>] [--search <text> [--cursor <cursor>]]` | Runtime log, or with `--build` the latest deploy's log. `--since` keeps the runtime lines after a time: `30s`, `10m`, `2h` or `1d` ago, or a time such as `2026-12-09T13:00:00Z`. `-f` follows the runtime log as a live stream and opens it again from the last line when it ends (a stream lasts 30 minutes at most); where CloudPloy cannot stream an app's log (`stream_unavailable`, `too_many_streams`, or streams are off for the team) it reads the log every few seconds instead. `--search` keeps the lines that contain a text, ignoring case, newest `-n` of them; its JSON result adds `next_cursor` (pass it as `--cursor` for the matches before these, null on the last page) and `scan_capped` (true when the search stopped at its cap, the newest 20,000 lines or 4 MB of each copy). |
| `cloudploy restart` | Restarts the app's running copies. |
| `cloudploy stop` | Stops the app. It keeps its data and settings, and its addresses answer 503 until it is started. |
| `cloudploy start` | Starts a stopped app. |
| `cloudploy status` | State, address, copies and latest deploy. With autoscaling on it shows the range, and when the last scale failed it says why (for example a copy that did not fit the server's free memory). JSON: `autoscale` is `{min, max}` or null, and is left out for an app on a server whose team has no autoscaling there; `scale_error` is null when the last scale worked. |
| `cloudploy deployments [-n <count>]` | The app's deploys, newest first: time, state, kind, uuid and message (20 by default, at most 100). |
| `cloudploy deployments cancel <uuid>` | Cancels a deployment that has not started (still queued, for example behind another deploy). One that started runs to its end: `not_queued`. |
| `cloudploy open [--console]` | Opens the app (or its console page). |
| `cloudploy domains ls` | The app's custom domains, their state and the DNS records still to create. |
| `cloudploy domains add <domain> [--primary]` | Adds a custom domain and prints the DNS records to create for it. With a Cloudflare connection CloudPloy creates the record itself. |
| `cloudploy domains verify <domain>` | Checks the domain's DNS now. Exits 1 with `domain_not_verified` until it passes. |
| `cloudploy domains rm <domain>` | Removes a custom domain. |
| `cloudploy domains primary <domain>` | Makes a verified domain the app's address. Before it is verified: `domain_not_verified`. |
| `cloudploy db ls` | The team's databases: name, engine, state, where each runs and its id. Needs no linked folder. |
| `cloudploy db link <database> [--var NAME]` | Links the app to a database, by id or name. The next deploy gets the connection URL in `DATABASE_URL` (`REDIS_URL` for Redis), or in `--var NAME`, and joins the database's network. Run `cloudploy redeploy` to apply. |
| `cloudploy db create <name> --kind <kind> (--cloud \| --server <id>) [--version v] [--memory mb]` | Creates a database: `postgres`, `mysql` or `redis`, on CloudPloy Cloud or on one of the team's servers (one of the two is needed). It starts in `creating`; `db ls` shows when it is `running`. Its password is never printed; `db link` gives the app the URL. Needs no linked folder. |
| `cloudploy db backups ls <database>` | The database's backups, newest first: id, start, trigger, state and size. JSON adds the daily schedule (`enabled`, `hour`, `retention_days`) and the `bucket`. |
| `cloudploy db backups run <database>` | Backs the database up now. `db backups ls` shows when it is `done`. |
| `cloudploy db backups restore <database> <backup> --confirm <name>` | Replaces the database's data with a finished backup, in place; the data as it is now is backed up first. `--confirm` takes the database's exact name and is always needed: there is no prompt. Team owners and admins only. |
| `cloudploy db import <database> <file> --confirm <name> [-d, --detach] [--timeout s]` | Replaces a Postgres or MySQL database's data with your own dump: a `pg_dump` custom-format or plain SQL file (make it with `--no-owner --no-acl`), or a `mysqldump` SQL file (`--set-gtid-purged=OFF`), as it is or gzipped, at most 5 GB, and at most 50 GB unpacked. The CLI uploads the file straight to storage and shows the progress (JSON: log lines with `percent`). Then it starts the import and waits until it ends. CloudPloy first backs up the data as it is now and puts it back if the import fails; linked apps lose their connection while it runs. A dump the database refuses exits 1 with `import_failed` and CloudPloy's reason. `--detach` returns once the import is started; `--timeout` stops waiting with `import_timeout`, and the import keeps running. `--confirm` takes the database's exact name and is always needed: there is no prompt. The database must be running. A database on one of the team's own servers needs twice the file's size free on its disk, plus up to 2 GB. A team can start 10 imports an hour and 20 in 7 days (`rate_limited`). Team owners and admins only. Needs no linked folder. JSON: `database`, `import` (the upload's id) and `size`. |
| `cloudploy db stop <database>`, `db start <database>` | Stops a database (it keeps its data) or starts a stopped one. |
| `cloudploy db password rotate <database>` | Gives the database a new password. Linked apps that were deployed are redeployed with it. The API never returns the password, so it is never shown. Team owners and admins only. |
| `cloudploy db delete <database> --confirm <name> [--unlink]` | Deletes a database with its data, for good. `--confirm` takes the database's exact name and is always needed: there is no prompt. While apps are linked it also needs `--unlink`; those apps lose the variables on their next deploy. Team owners and admins only. |
| `cloudploy servers start <id>`, `servers stop <id>` | Starts a stopped server, or stops a running one; its apps and databases are down until it is started. Only for servers CloudPloy launched (`unsupported_server` for a connected one). |
| `cloudploy registries` | The team's private registry logins: id, host, user name, whether the registry accepted the login when it was saved, and when. Never a password. JSON: `registries` (`id`, `host`, `username`, `verified`, `created_at`) and `can_manage`. Team owners and admins only. Needs no linked folder. |
| `cloudploy registries add <host> -u, --username <name>` | Saves a login for a private registry (`ghcr.io`, `docker.io`, `registry.gitlab.com`, an ECR host, your own). CloudPloy signs in to the registry once before it saves; a refused login is `registry_auth_failed` and nothing is stored. A host that already has a login gets the new one. The password or access token is read from stdin when piped (`printf %s "$PASSWORD" \| cloudploy registries add ghcr.io -u me`) and asked for on a terminal; it is never an argument and never printed. The next deploy of an image app on that host is pulled with it. |
| `cloudploy registries remove <id or host>` | Removes a login. Images already pulled keep running; the next pull from that host is anonymous. |
| `cloudploy metrics [--minutes n]` | CPU and memory of a CloudPloy Cloud app as percent of its size, oldest first, for the last 15 to 1440 minutes (60 by default). An app on a server: `not_cloud`. |
| `cloudploy previews` | The app's pull request previews: number, state, address, branch and title. JSON adds the app's preview `settings`. |
| `cloudploy alerts channels` | The team's alert channels: Slack, Discord and webhook endpoints that get the alerts the team's email gets (deploy failed, app or database down, server unreachable, backup failed, certificate not issued, disk nearly full). Each with its id, kind, name, address (scheme and host only), whether it is on, its alert types and its last error. JSON: `channels`, each as the API returns it. Team owners and admins only. Needs no linked folder. |
| `cloudploy alerts channels add <kind> <url> [--name n] [--types a,b]` | Adds a channel: `slack` (a `hooks.slack.com` incoming webhook), `discord` (a `discord.com/api/webhooks/` address) or `webhook` (a JSON POST to your own `https://` endpoint). `--types` keeps it to some alert types, comma-separated; without it every type is sent. A team has at most 10. For a `webhook` the answer carries its signing `secret` (`whsec_...`), shown this once: each request has `X-CloudPloy-Signature: t=<unix seconds>,v1=<hex>`, an HMAC-SHA256 with the secret over `<t>.<request body>`. JSON: `channel`, `secret` (null for Slack and Discord) and `next`. |
| `cloudploy alerts channels test <id>` | Sends one test message and says whether it arrived. Exits 1 with `alert_not_delivered` and the reason when it did not. A channel takes one test in 10 seconds (`recently_checked`). A test that arrives turns a channel that was turned off back on. |
| `cloudploy alerts channels remove <id>` | Removes a channel. Email alerts are not affected. |
| `cloudploy otel [--team]` | The app's OpenTelemetry export: whether it is on, where the setting comes from (the app's own, or the team's default), the endpoint, the protocol, the names of the stored headers and the resource attributes. Header values are never returned, and a key-like part of the endpoint shows as `***`. `--team` shows the team's default and needs no linked folder (team owners and admins). |
| `cloudploy otel set <endpoint> [--protocol p] [--header NAME=VALUE]... [--no-headers] [--attribute NAME=VALUE]... [--team]` | Sends the app's own traces, metrics and logs to your OpenTelemetry (OTLP) collector or vendor; CloudPloy stores none of them. The endpoint is an `https://` address with a host name, such as `https://otlp.example.com:4318`. From its next deploy the app gets `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_PROTOCOL` (`http/protobuf` by default, or `grpc`), `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME` and `OTEL_RESOURCE_ATTRIBUTES`, and needs an OpenTelemetry SDK or agent that reads them. `--header` (at most 10) is stored encrypted and never printed; as an argument it does show in the shell's history. A set replaces the setting: attributes (at most 20) not given again are removed, and the stored headers stay only while the endpoint is the same and no `--header` or `--no-headers` is given. `--team` sets the default for every app without its own setting; its headers then reach each of those apps' environment. Run `cloudploy redeploy` to apply. |
| `cloudploy otel off` | Turns the export off for this app, even when the team has a default. |
| `cloudploy otel remove [--team]` | Removes the app's own setting, so it follows the team's default again; with `--team`, removes the default. |
| `cloudploy env list` | Variable names and flags; values are never shown. |
| `cloudploy env set [KEY=VALUE...] [--from-file <path>] [--secret]` | Adds or changes variables. `${{name.VAR}}` references another app's or database's variable in the same environment. `--from-file .env` takes the file's `KEY=VALUE` lines too: single and double quotes (a quoted value may span lines; `\n` in double quotes is a new line), `# comments`, `export KEY=`, and the last of a repeated key. An argument wins over the file. Values are never printed. |
| `cloudploy env import <file> [--secret]` | Sets the variables of a `.env` file: short for `env set --from-file <file>`. |
| `cloudploy env unset KEY...` | Removes variables. |
| `cloudploy scale [copies] [--size s] [--autoscale min-max] [--sleep on\|off]` | Runs this many copies of the app (1 to 10, within the plan). On CloudPloy Cloud `--size` is tiny, small, medium or large. `--sleep on` stops an idle app until its next request, on CloudPloy Cloud and on the team's own servers; `--sleep off` keeps it awake. `--autoscale 1-3` runs between two counts by CPU use, on CloudPloy Cloud and on the team's own servers: one more copy while the CPU is over 60% of a copy's limit (one core on a server), one fewer after 15 minutes under 30%. On a server every copy runs on the app's own server and the largest count stays within the plan. A copy that does not fit the server's free memory is not started; `cloudploy status` then says why. An app on a server with a worker, cron jobs, a volume or a template cannot autoscale (`autoscale_unavailable`), and neither can any app of a team that keeps no metrics history. An app on a server with a worker, cron jobs, a volume or a template cannot sleep (`sleep_unavailable`). Fixed copies turn autoscaling off. |

Global: `--json`, `--api <url>` (or `CLOUDPLOY_API`), `--app <uuid>` (instead of `.cloudploy.json`).
`cloudploy --help`, or `--help` after a command, prints the usage. `env ls` and `env rm` are short for
`env list` and `env unset`, and `app delete` is short for `apps delete`.

| Variable | What it sets |
|---|---|
| `CLOUDPLOY_TOKEN` | An API token; overrides the stored one. |
| `CLOUDPLOY_API` | API base URL, same as `--api`. |
| `CLOUDPLOY_CONFIG_DIR` | Folder for `config.json` (default `~/.config/cloudploy`). |
| `CLOUDPLOY_WEB` | The console's address in the links the CLI prints (default `https://cloudploy.com`). |

## Agents and CI

`up` and `redeploy` follow the deploy log until the deploy ends, however long that takes. In a
script, use `--detach` and then poll `cloudploy status` until `latest_deployment.status` is `success`,
`failed` or `cancelled`. Or pass `--timeout <seconds>`: when the deploy outlasts it the command exits 1
with `deploy_timeout` and the deployment's uuid. The deploy keeps running.

No command waits for an answer when stdin is not a terminal or the output is JSON. `link` takes the
app as an argument, and `login` reads the token from stdin (`login --no-browser` prints a sign-in
address for a person to open and waits for the approval, up to `--timeout` seconds). With `CLOUDPLOY_TOKEN` set there is no
need for `login` or a config file at all. The CLI prints no colours, so `NO_COLOR` needs no setting.

## JSON output

With `--json`, or whenever stdout is not a terminal:

- each command prints one result object: `{"ok": true, ...}`; `--help` prints `{"ok": true, "help": "..."}`;
- log lines come first, one per line: `{"type": "log", "line": "...", ...}`;
- an error is `{"ok": false, "error": {"code": "spend_cap_reached", "message": "...", "status": 409}}`
  with a non-zero exit (1, or 2 for a usage error). `code` is brain's own error code.

Progress notes and warnings go to stderr.

The read commands print these fields after `ok`. The CLI's tests hold the names.

| Command | Result fields | Fields of each item (`status`: of `app`; `logs`: of each log line) |
|---|---|---|
| `cloudploy whoami` | `user`, `team`, `token_source`, `api` | The user's name and email; the team's id, name and slug. |
| `cloudploy apps` | `apps` | `uuid`, `name`, `type`, `status`, `url`, `target`, `server_id`, `last_deployed_at` |
| `cloudploy status` | `app`, `latest_deployment`, `console_url` | `uuid`, `name`, `type`, `status`, `url`, `server_id`, `replicas`, `autoscale`, `scale_error`, `last_deployed_at` |
| `cloudploy deployments` | `app`, `deployments` | `uuid`, `app_uuid`, `upload_id`, `status`, `type`, `branch`, `commit_hash`, `commit_message`, `created_at`, `started_at`, `finished_at`, `duration`, `author` |
| `cloudploy logs` | `app`, `running` | `at`, `line` |
| `cloudploy logs --build` | `deployment` | `deployment`, `seq`, `step`, `stream`, `at`, `line` |
| `cloudploy env list` | `app`, `variables`, `database_keys` | `key`, `secret`, `empty`, `required` |
| `cloudploy domains ls` | `app`, `domains`, `instructions`, `expected_a_record`, `expected_cname`, `cloudflare_connected`, `cloudflare_reconnect`, `cloudflare_reconnect_url`, `redirect_default_to_custom`, `busy`, `domain_error`, `can_manage` | Each domain and each instruction as the API returns it. |
| `cloudploy db ls` | `databases` | Each database as the API returns it: id in public_id, name, kind, version, status and more. Never a password. |
| `cloudploy db backups ls main` | `database`, `backups`, `bucket`, `enabled`, `hour`, `retention_days` | Each backup as the API returns it: id, trigger, format, status, sizes, times and error. |
| `cloudploy servers` | `servers` | `id`, `name`, `hostname`, `provider`, `region`, `instance_type`, `status`, `ip_address`, `ipv6_address`, `created_at`, `provisioned_at` |
| `cloudploy metrics` | `app`, `minutes`, `period_seconds`, `points` | `at`, `cpu_percent`, `memory_percent` |
| `cloudploy previews` | `app`, `settings`, `previews` | `pr_number`, `app_uuid`, `name`, `url`, `status`, `deployment_status`, `branch`, `commit`, `fork`, `approved_commit`, `title`, `database_id`, `created_at` |
| `cloudploy open` | `url`, `opened` | |
| `cloudploy --version` | `version` | |
| `cloudploy otel` | `app`, `source`, `enabled`, `endpoint`, `protocol`, `header_names`, `resource_attributes` | |

`app` is the app's uuid, except in `status`; in `otel --team` it is null. `latest_deployment` in `status` has `uuid`, `status`,
`created_at`, `finished_at` and `commit_message`, or is null before the first deploy. A deployment's
`status` is `queued`, `running`, `success`, `failed` or `cancelled`. Logs are kept for at most 90 days;
for a log that is no longer stored, `logs --build` and `logs --deployment` print no log lines and add `log_removed: true` to the result.

## Exit codes

| Code | When |
|---|---|
| 0 | The command did what was asked. |
| 1 | CloudPloy refused, or the work failed. `error.code` is the API's code (`invalid_token`, `forbidden`, `deploy_in_progress`, ...) or one of the CLI's: `not_logged_in`, `not_linked`, `network_error`, `upload_failed`, `deploy_failed`, `deploy_timeout`, `domain_not_verified`, `command_failed`, `import_failed`, `import_timeout`. |
| 2 | The command line is wrong (`usage`): an unknown option, a missing argument, or an answer the CLI would have to ask for with no terminal. Nothing was changed. |
| 1 to 255 | `cloudploy run`: the command's own exit code when it ended with one other than 0 (`error.code` is `command_failed`; 1 when it timed out, was cancelled or never ran). |
| 130 | Stopped with Ctrl-C during `up` or `run`. |

## Retries

A request that creates or deploys is tried up to three times when the network fails. Each one carries an
`Idempotency-Key`, so a retry gets the first answer back and never makes a second app or deploy.

An upload (`up`, `db import`) that the network drops, or that storage answers with a 5xx or with
`400 RequestTimeout` (the connection stalled), is sent again from the start, up to three times in all,
with a warning each time. Any other refusal (4xx) is not tried again.

`logs --follow` opens the stream again when nothing, not even CloudPloy's 15-second ping, arrived for
45 seconds, and goes on after the last line it printed. It gives up after 7 minutes without a byte.

## What gets uploaded

The folder as a gzip tar, built the way CloudPloy checks it: relative paths only, files, folders
and symbolic links. Links are stored as links (never followed); a link that points outside the
folder is left out with a warning. Everything `.gitignore` leaves out stays out, and
`.cloudployignore` (same syntax) can add rules or bring files back with `!`. `cloudploy up --dry-run` lists what
would go.

`node_modules` at the top of the folder is left out when CloudPloy installs those packages itself:
`package.json` lists dependencies and a lockfile is beside it. The command says so in one line. To
upload it anyway, add the line `!node_modules` to `.cloudployignore`. It is always uploaded when Git
tracks any file in it, when an ignore file has any other line about it, when `package.json` bundles
packages or points into it, and when the top of the folder has a Dockerfile, a Compose file, a
Nixpacks, Railpack or Staticfile config, or another language's project file (such as `composer.json`,
`requirements.txt` or `go.mod`). A `node_modules` in a subfolder, such as a monorepo package, is
uploaded unless an ignore file leaves it out.

## Licence

MIT. See [LICENSE](LICENSE).
