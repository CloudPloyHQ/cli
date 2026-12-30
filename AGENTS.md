# AGENTS.md: cloudploy CLI

The `cloudploy` npm package: `cloudploy up` deploys a local folder to CloudPloy with no Git
(Railway's `railway up` for us). Coding agents are the main users, so JSON output when stdout is
not a terminal is part of the contract.

## Layout

- `bin/cloudploy.js`: the executable (checks Node >= 20, calls `src/cli.js`).
- `src/cli.js`: argument parsing and every command.
- `src/api.js`: brain's public API client and the presigned S3 PUT (`putFile`).
- `src/auth.js`: browser sign-in as an OAuth public client of brain (`/oauth/register`, `/oauth/authorize`,
  `/oauth/token`, `/oauth/revoke`): PKCE, the loopback callback, refresh rotation under the config lock.
- `src/pack.js`: folder walk, `.gitignore`/`.cloudployignore` matching, symlink check, gzip tar.
- `src/tar.js`: the ustar/PAX writer (and a reader the tests use).
- `src/envfile.js`: the `.env` reader for `env set --from-file`.
- `src/errors.js`: brain error codes with their one-line explanations.
- `src/config.js`: `~/.config/cloudploy/config.json` (token, 0600, written by rename) and `.cloudploy.json` links.
  `locked` is the lock every config change takes: a `config.json.lock.<n>` file, where a waiter takes over a
  free or dead lock by creating `<n+1>` exclusively, so nothing live is ever removed. One such file stays behind.
- `test/`: `node:test` suites; `test/mock-server.js` fakes brain and S3 for the end-to-end tests.

Plain ESM JavaScript, no build step. One dependency (`ignore`). Keep it that way unless a
dependency saves real code.

A read command's JSON fields are a contract: the table under "JSON output" in the README lists them and
`test/contract.test.js` checks every row, with `--json` on a terminal and without one. A new read
command gets a row. No command may wait for an answer when stdin is not a terminal or the output
is JSON: fail with a usage error (exit 2) that names the argument or flag to pass.

## Dev commands

Use the native Node (`PATH=~/.local/t3-bin:$PATH`), not `/usr/local/bin/node`.

```bash
npm ci
npm test                         # all tests
node --test test/e2e.test.js     # one suite
node bin/cloudploy.js --help
npm pack --dry-run               # what would be published
```

Against a real brain: `CLOUDPLOY_API=http://127.0.0.1:<port> CLOUDPLOY_TOKEN=cp_... node bin/cloudploy.js up`.

## API contract

The CLI follows brain's public API (`brain/src/public`): `GET /v1/account`, `GET/POST /v1/apps`,
`POST /v1/apps/{uuid}/restart`, `/stop` and `/start` (no body; 202 with `status`),
`GET /v1/apps/{uuid}`, `DELETE /v1/apps/{uuid}?confirm=true` (202 `deleting`), `POST /v1/apps/{uuid}/uploads` (`{size}` → `{upload_id, put_url}`), a `PUT`
to `put_url` with exactly `Content-Length: size` and no other header (the signature covers
`host;content-length`), `POST /v1/apps/{uuid}/deploy` (`{upload_id}`; no body redeploys the branch, or an app without
one its last deployed upload of the past 7 days, else `upload_required`),
`POST /v1/apps/{uuid}/rollback` (no body; `deployment` in the answer is the rollback deployment to follow, absent for an app whose first deploy failed),
`GET /v1/apps/{uuid}/deployments[/{d}/logs]` (`log_removed: true` when the log is no longer stored, absent otherwise; logs are kept for at most 90 days), `POST /v1/apps/{uuid}/deployments/{d}/cancel` (no body; queued only, else `not_queued`), `GET /v1/deployments/{uuid}`,
`GET /v1/apps/{uuid}/runtime-logs` (`lines`, `since` as RFC 3339), `GET/PATCH /v1/apps/{uuid}/env`. Every `POST` carries an `Idempotency-Key` (one per operation, kept across its retries after a
network error or `idempotency_request_in_progress`; three tries). Error bodies are
`{"error": "<code>"}`; pass the code through and add its sentence in `src/errors.js`.
Scale: `POST /v1/apps/{uuid}/scale` (`{replicas, size?, autoscale?: {min, max}, sleep_when_idle?}`; `replicas` is needed unless
`autoscale` is given or only `sleep_when_idle` is sent; 202 `scaling`, or 200 `saved` for sleep alone). `autoscale` works for Cloud apps and,
with brain #770, for an app on the team's own server (`autoscale_cloud_only` while that is off for the team; `autoscale_unavailable` for an app with a
worker, cron, volume or template, or a team without metrics history). A server app's answer has `autoscale` only when the setting changed, and no `size`.

Custom domains: `GET/POST /v1/apps/{uuid}/domains` (`{domain, is_primary?}`), `POST /v1/apps/{uuid}/domains/{domain}/verify`
(200 either way; `status` is `verified` or `failed`) and `DELETE /v1/apps/{uuid}/domains/{domain}`.

Servers: `GET /v1/servers` (paged like apps), `POST /v1/servers/{id}/start` and `/stop` (no body; 202 `{server_id, status}`).

Also: `GET /v1/apps/{uuid}/metrics?minutes=` (Cloud apps; `{minutes, period_seconds, points}`), `GET /v1/apps/{uuid}/previews` (`{settings, data}`),
`POST /v1/apps/{uuid}/domains/{domain}/primary` (202, no body), `DELETE /v1/databases/{public_id}?confirm_name=&unlink_apps=true`,
`POST /v1/databases/{public_id}/stop`, `/start` and `/rotate-password` (no body; 202, the database; never a password).

Databases: `GET /v1/databases` (`{data}`, no paging), `POST /v1/databases` (`{name, kind, target, server_id?, version?, memory_mb?}` → 202, the database in `creating`),
`GET/POST /v1/databases/{public_id}/backups` (`{data, bucket, enabled, hour, retention_days}`; POST with no body backs up now),
`POST /v1/databases/{public_id}/backups/{backup}/restore` (`{confirm_name}` → 202, the database) and `POST /v1/databases/{public_id}/links` (`{app, var_name?}` → `{database, next}`).
Import: `POST /v1/databases/{public_id}/imports` (`{size}`, at most 5 GB → 201 `{import_id, put_url}`), the same `PUT` as an app upload (`putFile`), then
`POST /v1/databases/{public_id}/imports/{import_id}/restore` (`{confirm_name}` → 202, the database with `operation: restore`). `db import` reads
`GET /v1/databases/{public_id}` until `operation` is no longer `restore`; a `last_error` then means the import failed (`import_failed`).

OpenTelemetry export: `GET/PUT /v1/apps/{uuid}/otel-export` and `GET/PUT /v1/otel-export` (the team's default). The body is
`{endpoint?, protocol?, headers?, resource_attributes?, enabled?}`: no `endpoint` removes the setting, `enabled: false` turns an app's export off,
no `headers` keeps the stored ones while the endpoint is the same, `{}` drops them. The answer is `{source, enabled, endpoint, protocol, header_names, resource_attributes}`, never a header value.

The tar must pass brain's `deploy::upload::check`: no absolute paths or `..`, only files, folders
and symlinks, symlinks resolved through the archive's own links stay inside, nothing under a link,
at most 100k entries, 1 GB unpacked, 200 MB packed. `pack.inside` mirrors brain's `inside`.
When brain's API or limits change, update `test/mock-server.js` with it.

## Release

Publishing runs from GitHub Actions with npm trusted publishing (no token, provenance on by default):

1. Bump `version` in `package.json` (semver), commit and merge to `main`.
2. Tag the merge commit `vX.Y.Z` and push the tag. `.github/workflows/publish.yml` runs the checks, requires the tag to match `package.json`, and runs `npm publish`.
3. `npm view cloudploy version` shows the new version.

One-time setup on npmjs.com (package `cloudploy` > Settings > Trusted Publisher): GitHub Actions, organization `CloudPloyHQ`, repository `cli`, workflow `publish.yml`, no environment.

Never commit tokens; `.cloudploy.json` holds only the app uuid, name and team slug.
