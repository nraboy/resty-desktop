# Issue #55: Command hooks (Backrest parity)

- **Status:** Parked (not scheduled), 2026-12-20
- **Issue:** https://github.com/nraboy/resty-desktop/issues/55
- **Scope:** per-plan shell commands run at backup lifecycle events

Read this before picking up issue #55. Nothing here has been built. Code references are from
when this was written, so check them again first.

## The ticket

Paraphrased from the issue:

- johntdyer wants hooks like Backrest's: a command or text template run at backup events. Their
  examples are a `curl` keepalive to Uptime Kuma, a Discord status post and MQTT via
  `mosquitto_pub`.
- They clarified that this isn't an API, and that fixed webhooks aren't enough.
- They confirmed (Dec 8) that it means Backrest's `BACKUP_STARTED` / `ENDED` / `ERROR`.
- The maintainer has the same use case in Backrest: stopping and restarting Docker containers
  around a backup.

## Feasibility and permissions

There is no permission problem. The app already spawns restic from Rust with
`std::process::Command`. Tauri capabilities only restrict what the webview's JavaScript can call,
and the app isn't sandboxed (no Mac App Store entitlements). `docker`, `curl`, `mosquitto_pub`
and user scripts can run the same way restic does.

The real gotchas are about the environment:

- **Minimal PATH.** Finder, autostart and `.desktop` launches load no shell profile, so there is
  no `DOCKER_HOST` or nvm. Reuse `NoConsole::augment_path` (`src-tauri/src/commands/mod.rs`) and
  tell users to use absolute paths.
- **AppImage.** The AppRun environment variables leak into child processes. Strip them, in the
  same spirit as `gpu_compat::apply_appimage_fixups`.
- **Windows.** Run through `cmd /C` with `.no_console()` and `.stdin(Stdio::null())`.
- **macOS.** Hooks inherit the app's Full Disk Access status, the same as restic.
- **Docker.** Group membership (Linux) and a running Docker Desktop (macOS) are up to the user.

## Is it worth it?

Yes, as a power-user feature, though not right now.

Other desktop backup tools offer it. This list is from memory and worth checking again:

| Tool | Feature |
|---|---|
| Vorta | Pre- and post-backup commands |
| Kopia UI | Before and after snapshot actions |
| Duplicati | `--run-script-before` / `--run-script-after` |
| Carbon Copy Cloner | Preflight and postflight scripts |
| Arq | Possibly (least certain) |

So it is a gap compared to Backrest, not an unusual idea. It also covers what webhooks can't:
blocking before a backup starts, MQTT, GET-only pings and local scripts.

The main cost is support. Expect "it works in Terminal but not from the app" reports caused by
PATH and environment differences.

## Concerns

| Concern | Severity | Mitigation |
|---|---|---|
| An imported bundle runs commands | Low to moderate | Imported hooks arrive disabled, as schedules do |
| A hanging hook stalls the single backup lane (issue #60) | Low | Timeout, and Stop kills the hook |
| A failure goes unnoticed (webhooks are fire-and-forget) | Design point | Log the exit code and output |
| Shell injection through names or error text | Low | Pass data in `RESTY_*` variables, never insert it into the command |

## Rough design

### First version

Per-plan `before` and `after` hooks:

| Field | Meaning |
|---|---|
| `command` | Shell text, run with `sh -c` (Unix) or `cmd /C` (Windows) |
| `stage` | `before`, or `after` (always runs: success, warnings, failure or cancel) |
| `on_error` | `before` only. `abort` (default) fails the backup, and `after` hooks still run. `continue` carries on |
| `timeout_secs` | Default 300. A timeout kills the command and counts as a failure |
| `enabled` | `false` for imported hooks |

- **Variables:** `RESTY_EVENT`, `RESTY_PLAN_NAME`, `RESTY_PLAN_ID`, `RESTY_REPO_NAME`,
  `RESTY_SNAPSHOT_ID`, `RESTY_ERROR`, `RESTY_DURATION_SECS`, `RESTY_FILES_NEW`,
  `RESTY_FILES_CHANGED`, `RESTY_BYTES_ADDED`, `RESTY_WARNING_COUNT`. Repository passwords and
  credentials are never passed.
- **Order:** before hooks, restic backup, after hooks, retention. Containers come back before
  retention runs.
- **Execution:** one at a time, inside `execute_backup`'s `spawn_blocking`. The backup holds the
  lane but no `RepoLocks` guard while a hook runs.
- **Logging:** exit code and the last 4 KB or so of output on the `backup_history` row, shown in
  the expanded row on the Logs page. An aborted run is a normal failed backup, so its
  notification and webhook fire.

### Later

- `success`-only and `failure`-only stages
- Importing Backrest `actionCommand` hooks (disabled on import)
- A "Run now" test button, like the webhook test

## Implementation sketch

- **Schema:** `backup_plans.hooks_json` and `backup_history.hooks_json`, added with
  `add_column_ignoring_duplicates`.
- **New `commands/hooks.rs`:** a pure `build_hook_env` (from the `WebhookEvent` data),
  `run_hook` (timeout and cancel) and `run_stage`.
- **`snapshot.rs`:** call from `execute_backup` at the same places that call `fire_webhooks`. The
  scheduler needs no change.
- **Activity:** a progress label on the existing `backup` task. No new `TaskKind`.
- **`transfer.rs`:** export hooks, import them disabled, and update the plaintext warning.
- **Frontend:** a `PlanHook` type, a Hooks card in `BackupPlanEditPage` and hook results on
  `LogsPage`.
- **Docs:** `docs/backend.md`, an entry in `docs/decisions.md` and a line in `CLAUDE.md`.

## Testing when built

- Unit tests for the variables, timeout and cancel kills, abort versus continue, `after` hooks
  running on failure, and imports arriving disabled.
- A marker-file test in `src-tauri/src/restic_live.rs`.
- A manual `docker stop` / `docker start` run with the app launched from Finder.
- Spot checks on Windows and in a Linux AppImage.
