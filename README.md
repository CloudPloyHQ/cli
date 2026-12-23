# cloudploy

Deploy a local folder to [CloudPloy](https://cloudploy.com) with no Git: `cloudploy up` packs the
folder, uploads it and deploys it, and streams the deploy log. Made for coding agents as much as
for people: when stdout is not a terminal every command prints JSON.

```bash
npm i -g cloudploy
cloudploy login          # paste an API token from Settings > API tokens (tick "Allow changes")
cd my-app
cloudploy up             # first run creates an app on CloudPloy Cloud and links the folder
```

Node.js 20 or newer.

## Commands

| Command | What it does |
|---|---|
| `cloudploy login` | Stores an API token in `~/.config/cloudploy/config.json` (mode 0600) after checking it. Reads the token from stdin when piped: `printf %s "$TOKEN" \| cloudploy login`. |
| `cloudploy logout` | Forgets the stored token. |
| `cloudploy whoami` | The token's user and team. |
| `cloudploy apps` | Lists the team's apps: name, state, where each runs, address and uuid. Needs no linked folder. |
| `cloudploy servers` | Lists the team's servers: id, name, state, provider and region, size and address. The id is what `--server` takes. Needs no linked folder. |
| `cloudploy link [app]` | Links the folder to an app (uuid or name) in `.cloudploy.json`; on a terminal it lists the team's apps. |
| `cloudploy up [dir] [--cloud \| --server <id>] [--name n] [-d, --detach] [--timeout s] [--dry-run]` | Packs the folder (honouring `.gitignore`, nested ones too, and `.cloudployignore`; `.git` is always left out), creates and links an app on first use (CloudPloy Cloud by default), uploads, deploys and streams the log. Exits 1 if the deploy fails. At most 200 MB packed. |
| `cloudploy up --image <ref> [--port n]` | Runs a public registry image (`nginx:1.27`, `ghcr.io/owner/app:v2`) instead of uploading: creates and links an image app on first use (named after the image, port 80 by default); in a linked image app folder it switches to the new image. Nothing is uploaded. |
| `cloudploy redeploy [-d, --detach] [--timeout s]` | Deploys the linked app again, uploading nothing: its Git branch, or for an app without one its last uploaded folder (uploads are kept 7 days; after that brain answers `upload_required` and `cloudploy up` uploads it again). Use it after `env set`. Streams the log; exits 1 if the deploy fails. |
| `cloudploy rollback [-d, --detach]` | Goes back to the release that ran before the last deploy, with no build and no upload. Streams the log; exits 1 if it fails. For an app whose first deploy failed it removes what that deploy left behind. |
| `cloudploy logs [--build] [--deployment <uuid>] [-f] [-n <lines>]` | Runtime log, or with `--build` the latest deploy's log. |
| `cloudploy restart` | Restarts the app's running copies. |
| `cloudploy stop` | Stops the app. It keeps its data and settings, and its addresses answer 503 until it is started. |
| `cloudploy start` | Starts a stopped app. |
| `cloudploy status` | State, address and latest deploy. |
| `cloudploy deployments [-n <count>]` | The app's deploys, newest first: time, state, kind, uuid and message (20 by default, at most 100). |
| `cloudploy open [--console]` | Opens the app (or its console page). |
| `cloudploy domains ls` | The app's custom domains, their state and the DNS records still to create. |
| `cloudploy domains add <domain> [--primary]` | Adds a custom domain and prints the DNS records to create for it. With a Cloudflare connection CloudPloy creates the record itself. |
| `cloudploy domains verify <domain>` | Checks the domain's DNS now. Exits 1 with `domain_not_verified` until it passes. |
| `cloudploy domains rm <domain>` | Removes a custom domain. |
| `cloudploy db ls` | The team's databases: name, engine, state, where each runs and its id. Needs no linked folder. |
| `cloudploy db link <database> [--var NAME]` | Links the app to a database, by id or name. The next deploy gets the connection URL in `DATABASE_URL` (`REDIS_URL` for Redis), or in `--var NAME`, and joins the database's network. Run `cloudploy redeploy` to apply. |
| `cloudploy db create <name> --kind <kind> (--cloud \| --server <id>) [--version v] [--memory mb]` | Creates a database: `postgres`, `mysql` or `redis`, on CloudPloy Cloud or on one of the team's servers (one of the two is needed). It starts in `creating`; `db ls` shows when it is `running`. Its password is never printed; `db link` gives the app the URL. Needs no linked folder. |
| `cloudploy db backups ls <database>` | The database's backups, newest first: id, start, trigger, state and size. JSON adds the daily schedule (`enabled`, `hour`, `retention_days`) and the `bucket`. |
| `cloudploy db backups run <database>` | Backs the database up now. `db backups ls` shows when it is `done`. |
| `cloudploy db backups restore <database> <backup> --confirm <name>` | Replaces the database's data with a finished backup, in place; the data as it is now is backed up first. `--confirm` takes the database's exact name and is always needed: there is no prompt. Team owners and admins only. |
| `cloudploy env list` | Variable names and flags; values are never shown. |
| `cloudploy env set KEY=VALUE... [--secret]` | Adds or changes variables. `${{name.VAR}}` references another app's or database's variable in the same environment. |
| `cloudploy env unset KEY...` | Removes variables. |
| `cloudploy scale [copies] [--size s] [--autoscale min-max] [--sleep on\|off]` | Runs this many copies of the app (1 to 10, within the plan). On CloudPloy Cloud `--size` is tiny, small, medium or large, `--autoscale 1-3` runs between two counts, and `--sleep` stops an idle app until its next request. Fixed copies turn autoscaling off. |

Global: `--json`, `--api <url>` (or `CLOUDPLOY_API`), `--app <uuid>` (instead of `.cloudploy.json`).
`cloudploy --help`, or `--help` after a command, prints the usage. `env ls` and `env rm` are short for
`env list` and `env unset`.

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

## JSON output

With `--json`, or whenever stdout is not a terminal:

- each command prints one result object: `{"ok": true, ...}`; `--help` prints `{"ok": true, "help": "..."}`;
- log lines come first, one per line: `{"type": "log", "line": "...", ...}`;
- an error is `{"ok": false, "error": {"code": "spend_cap_reached", "message": "...", "status": 409}}`
  with a non-zero exit (1, or 2 for a usage error). `code` is brain's own error code.

Progress notes and warnings go to stderr.

## Retries

A request that creates or deploys is tried up to three times when the network fails. Each one carries an
`Idempotency-Key`, so a retry gets the first answer back and never makes a second app or deploy.

## What gets uploaded

The folder as a gzip tar, built the way CloudPloy checks it: relative paths only, files, folders
and symbolic links. Links are stored as links (never followed); a link that points outside the
folder is left out with a warning. Everything `.gitignore` leaves out stays out, and
`.cloudployignore` (same syntax) can add rules or bring files back with `!`. `node_modules` is
uploaded unless an ignore file leaves it out. `cloudploy up --dry-run` lists what would go.

## Licence

MIT. See [LICENSE](LICENSE).
