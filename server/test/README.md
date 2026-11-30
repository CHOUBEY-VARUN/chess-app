# Isolated PostgreSQL integration tests

The supported entry points are the npm scripts below. They use the existing `pg`
and `tsx` dependencies and Node's test runner. No production connection settings
are used. Normal application database configuration and schema are unchanged by
the hardening work.

## Later local execution (PowerShell)

Prerequisites: Node 24, the server's installed dependencies, Docker Desktop with
Linux containers, and Docker Compose v2 supporting `up --wait`. Start Docker
Desktop yourself and select its local context before running these commands.
The scripts refuse TCP/SSH Docker contexts, including TCP on localhost, and
refuse inherited `DOCKER_HOST` or `DOCKER_CONTEXT` overrides.

```powershell
Set-Location D:\AntiG_Workspace\chess-app\server

# Remove overrides only from this PowerShell session.
Remove-Item Env:DOCKER_HOST, Env:DOCKER_CONTEXT, Env:NODE_OPTIONS -ErrorAction SilentlyContinue
$env:CHESS_TEST_DATABASE_URL = 'postgresql://chess_test:chess_test_only@127.0.0.1:55432/chess_app_test'

npm.cmd run test:integration:safety
if ($LASTEXITCODE -ne 0) { throw 'Offline safety checks failed' }
npm.cmd run test:db:up
if ($LASTEXITCODE -ne 0) { throw 'Integration PostgreSQL startup failed' }
try {
    npm.cmd run test:db:setup
    if ($LASTEXITCODE -ne 0) { throw 'Test schema setup failed' }
    npm.cmd run test:integration
    if ($LASTEXITCODE -ne 0) { throw 'PostgreSQL integration tests failed' }
} finally {
    npm.cmd run test:db:down
    if ($LASTEXITCODE -ne 0) { Write-Error 'Integration shutdown failed; inspect the dedicated project' }
}
```

`npm.cmd` works without changing PowerShell execution policy. The `.env.integration.example`
file documents the one accepted URL; setup/tests require it explicitly in the
environment and never fall back to `DATABASE_URL`. Setup reapplies the existing
`db/schema.sql` to the verified disposable database. There is no database drop,
truncate, or reset command. Shutdown retains the dedicated data volume.

## Isolation and identity

- Both Compose actions explicitly pass `-p chess-app-integration-test`, the
  absolute `-f compose.integration.yml`, the project directory, and the dedicated
  `--env-file`. Inherited `COMPOSE_*` values and the normal `.env` cannot select
  another project or configuration.
- The wrapper inspects the active context before any daemon operation. Only
  recognized local Windows Docker named pipes (or a local Unix socket on Unix)
  are accepted. Every subsequent command pins that validated endpoint with
  `--host`, rather than resolving the context name again.
- Container discovery uses the fixed Compose project label and full container
  IDs. The wrapper requires exactly the expected service, image, configuration
  file, working directory, test label, database credentials, dedicated volume,
  network and single `127.0.0.1:55432 -> 5432` binding. Unexpected existing
  resources or attached containers cause refusal. Shutdown uses only `down` on
  this project; it never prunes, removes volumes, or removes unrelated orphans.
- Before opening a host PostgreSQL connection, setup/runner execute `psql` inside
  that verified container ID, with an empty environment and an explicit local
  Unix socket. They obtain `pg_catalog.pg_control_system().system_identifier`.
  Every new `pg` connection must match this value, database `chess_app_test`, user
  `chess_test`, server port `5432`, and PostgreSQL major version 17. A mismatch
  closes the connection before schema, fixture, service or cleanup SQL is issued.
  The awaited `pg-pool` `onConnect` hook also checks replacement connections.
- No custom GUC is used as proof of identity. All inherited `PG*` variables,
  including `PGOPTIONS`, are removed before setup/runner connections. The test
  child receives only PATH/PATHEXT, SystemRoot/WINDIR, TEMP/TMP when present, and
  explicit test settings. Both database URL variables are set to the verified
  URL; the JWT secret is a fixed test-only value. `NODE_OPTIONS`, `NODE_PATH`,
  cloud/API secrets and inherited database credentials are excluded.
- The child starts in a newly created empty temporary directory, so the actual
  production `dotenv.config()` call cannot load `server/.env` and reintroduce
  secrets. The tsx loader and test paths are absolute. Only that empty directory
  is removed afterward, with a non-recursive removal.

The system identifier comes from PostgreSQL control data, not a client setting;
see the [PostgreSQL control-data documentation](https://www.postgresql.org/docs/17/functions-info.html#FUNCTIONS-CONTROLDATA).
Explicit project/file selection follows the [Compose CLI documentation](https://docs.docker.com/reference/cli/docker/compose/).

## Bounds and cleanup

All test-only pools (setup, observer/fixtures/cleanup and the actual imported
service pool) use these options:

| Limit | Value |
| --- | --- |
| Connection / pool acquisition | 5 seconds |
| PostgreSQL statement timeout | 20 seconds |
| PostgreSQL lock timeout | 15 seconds |
| PostgreSQL idle-in-transaction timeout | 20 seconds |
| Client query timeout | 25 seconds |

The harness configures the lazy service pool before its first checkout. Normal
production pool options remain unchanged. Each race test has a 30-second Node
timeout; hooks and polling also have bounds. The child process has a 120-second
watchdog. Docker inspection/exec commands have a 30-second bound, startup five
minutes (including image download, plus a 60-second health wait), shutdown one
minute. Container identity SQL has a five-second statement timeout and
three-second lock timeout.

Tests release every lock holder in `finally`, destroy a holder if rollback fails,
settle pending requests, and attempt fixture cleanup in `afterEach`. Cleanup
deletes only fixture IDs, with foreign-key cascades removing their sessions.
Both user deletion and room deletion are attempted even if one fails. Idle pool
errors are recorded and fail the check after cleanup, rather than aborting the
process immediately. Server failure, forced process termination or the watchdog
can still leave test rows; cleanup errors are failures, never silently ignored.

## What the two PostgreSQL tests establish when run

1. Two real socket-handler calls pass the production snapshot/validation phase
   and block inside the actual CAS while the fixture is unchanged. After release,
   one persists and one reports the stale error. The test checks revision +1,
   persisted FEN/last move, no early broadcast, and one matching broadcast per
   participant. Only the Socket.IO transport is represented by an event recorder.
2. Separate connections hold the room and session row locks. The actual move CAS
   and timeout finalizer must both be blocked through the room holder, without
   waiting on the session holder. Blocking chains include queued waiters.
   The clock starts with 10 seconds; the test explicitly checks it is still live
   after both requests are blocked. It polls `clock_timestamp()` until elapsed
   milliseconds reach the balance, confirms both are still blocked, then releases
   the locks. It checks unchanged FEN/last move, one revision increment, the one
   timeout outcome, completed room/session, matching broadcasts if CAS won, and
   an inactive retry that cannot increment again.

Reversing room/session acquisition would block on the independently held session
row and fail the room-blocker assertion. This is evidence for the exercised plan
and paths, not a proof about every PostgreSQL plan or every application lock path.
Ten-millisecond polling delays reduce observer load; database observations, not
the delay itself, establish contention and expiry. An unusually stalled host
fails the live-clock assertion instead of producing a false pass.

## Validation and remaining limits

`test:integration:safety` runs offline checks for canonical URL rejection,
environment isolation (including an actual no-connection service-module import),
identity comparison and timeout options, subprocess exit status, and simulated
Docker command/metadata guards. It does not validate database concurrency.

The hardening task did not start Docker, connect to PostgreSQL, apply schema or
run the two integration tests. These still require the disposable local run.
No dependencies or lockfile versions were changed by the hardening task.

This protects against accidental misconfiguration, not a hostile administrator
or modified local toolchain. The launching Node/npm/Docker binaries, local Docker
socket, repository and installed modules must be trusted. A preload executed by
Node before the guard script starts cannot be undone by that script; the test
child itself never inherits preloads. PostgreSQL physical clones can share a
system identifier, and a privileged proxy or forged Docker metadata cannot be
ruled out by this check. Ordinary unrelated databases, remote endpoints and local
port forwards to another cluster fail identity verification. Only use this
Compose stack for disposable tests, and do not restore non-test data into it.
Existing resources from the older unlabelled setup fail closed; the scripts do
not automatically delete or relabel them.
