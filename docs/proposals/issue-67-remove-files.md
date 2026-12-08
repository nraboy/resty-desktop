# Proposal: Remove a file or folder from snapshots (issue #67)

> **Status: parked (2026-12-08).** Not started. **Next step:** Phase 0, the filename-escaping
> test against real restic on macOS and Windows. It decides whether the feature is safe to build.
> The TL;DR at the end summarizes the decisions and risks.

## Context

Issue #67 asks to delete paths from existing snapshots: client data at the end of a contract,
or a secret backed up by mistake. The same action covers a large folder backed up by mistake.

We settled on the smallest safe version:

- A **Remove** action on a file or folder in the snapshot file tree (BrowsePage).
- A required choice between **This snapshot** and **All snapshots in this repository**, with
  neither preselected.
- A **Reclaim space** checkbox that runs `restic prune --max-unused 0` afterwards.
- No dry run, no pattern box, no plan integration and no Search-page action. Search still works
  as a way in, because clicking a result opens the file tree.

Restic does the work with `restic rewrite --forget --exclude <escaped exact path> [<snapshot id>]`.
The two scopes share one code path; "all" just leaves out the snapshot ID.

Backups are **not** delayed. One that starts during a removal fails on restic's lock, as it does
during a prune today. The confirmation says so. This keeps the settled `RepoLocks` and backup-lane
design unchanged.

## Phase 0: Spike before writing UI (go/no-go)

Run real restic (0.17.x, 0.18.x, current) in a throwaway repo on macOS/Linux **and Windows**.
Record the results in docs/restic.md. Check:

1. **Escaping.** Back up a folder holding awkward names: `photo[1].jpg`, `a*b`, `what?`,
   `back\slash` (Unix only), `!leading`, `#hash`, `$HOME`, `trailing space `, `  leading space`,
   `**`, unicode, and look-alike siblings (`photo1.jpg`, `photo[1].jpgx`, `photo[1].jpg ` and the
   reverse). For each name, rewrite with the escaped exact path, then use `restic ls` to confirm
   **only** that node is gone.
2. **Windows paths.** On Windows, the tree shows `/C/Users/...`. Confirm `--exclude /C/Users/...`
   (escaped) matches on Windows restic. **If it can't be made to match reliably, hide the action
   on Windows and refuse it there in the backend.** Ship the rest.
3. **Folders.** Excluding a directory removes its whole subtree, and nothing else.
4. **Stop.** Kill restic midway through a 20-snapshot rewrite. Record what remains: completed
   snapshots, a possible duplicate where the new snapshot was saved but the old one not yet
   forgotten, and a stale lock. Re-run and confirm it finishes cleanly.
5. **Output.** Confirm restic prints one `snapshot <id> of [...]` line per snapshot on stdout in
   every version. Progress counting uses this line, but correctness never depends on it.
6. **Empty result.** Removing a snapshot's own source path creates an empty snapshot. This is why
   the backend guards against it.

Escaping approach to verify. Restic matches each path component with Go's `filepath.Match`, which
has no backslash escaping on Windows, so use bracket classes, which work everywhere:

- `*` becomes `[*]`, `?` becomes `[?]` and `[` becomes `[[]`.
- On Unix, `\` becomes `[\\]`.
- Leading and trailing spaces become `[ ]`, in case restic trims patterns.
- `]` and `!` need no change. A leading `!` is only special at the start of the whole pattern, and
  ours always starts with `/`.

Always pass the path as an `--exclude` **argument**, never through an exclude file. Restic expands
`$VARS` and treats `#` lines as comments in exclude files.

## Backend (`src-tauri/src/commands/`)

### New command `remove_path_from_snapshots` in `snapshot.rs`

Signature, in the `delete_snapshot` style:
`(app, db, master_key, repo_locks, rewrite_handle, repo_id, snapshot_id, path, scope: RemoveScope, prune: bool) -> Result<RemoveOutcome, String>`

- `snapshot_id` is always required: it's the snapshot being browsed, used for guards and
  verification. `scope` is `"snapshot" | "all"` as an enum, never a boolean or an optional ID.
- **Never build a `rewrite` with no snapshot ID unless `scope == All`.** Restic treats a missing ID
  as *all snapshots*, so this is the single most important invariant. A pure
  `build_rewrite_args(scope, snapshot_id, pattern) -> Vec<String>` gets unit tests asserting
  `Snapshot` always includes the ID.

Order of operations, using `prune_repo`'s labelled-block `'body` pattern so the task terminal
event fires exactly once:

1. `validate_snapshot_id`, then `validate_remove_path(path)`, a pure, tested function. It requires
   an absolute path starting with `/`, refuses `/` itself, and refuses empty, `.` and `..`
   components, NUL and newline characters.
2. Use `RewriteHandle.busy` `compare_exchange` to refuse a second concurrent run app-wide ("A
   removal is already in progress"), then reset `cancelled`.
3. Create `OperationCtx` with the new `TaskKind::Rewrite`, the repo ID and target `snapshot_id`,
   `Manual`, and the handle's `current_task`.
4. `master_key.get()` and `get_full_repo`, then **`ensure_can_delete`**, which refuses read-only
   and append-only repos. Append-only is essential: rewrite saves new snapshots and deletes the
   old ones, so a refused delete would leave duplicates.
5. For a remote repo (`crate::cache_warmer::is_remote(&repo.path)`), run `check_reachable` with
   `REACHABILITY_TIMEOUT` **before** the write guard, exactly as `apply_retention` does
   (snapshot.rs ~2080), so an unreachable backend fails in 60 seconds instead of retrying for many
   minutes. Its error text currently says "so retention was not run". Give it a caller-supplied
   prefix, or map the message, so this feature doesn't show retention wording.
6. Take `repo_locks.write(&repo.path).await`, then **re-check `cancelled`**, as `prune_repo` does,
   so a Stop during the wait never orphans a process. Hold this one guard through rewrite, refresh
   and prune.
7. **Before-listing:** fresh `snapshots --json`, not the cache. Parse IDs and each snapshot's
   `paths`. If `snapshot_id` isn't in it, fail with "This snapshot no longer exists. Refresh the
   snapshot list."
8. **Source-path guard:** `is_source_or_ancestor(path, target_snapshot.paths)`, a pure, tested
   function. It refuses when the path equals, or is an ancestor of, one of the snapshot's source
   paths: "This is a backed-up folder itself; delete the snapshot instead." It normalizes Windows
   source paths (`C:\Users\x` to `/C/Users/x`), and anything unrecognized skips the guard.
9. Run `restic rewrite --forget --exclude <escape_restic_pattern(path)> [<id>]` through the
   cancellable runner below, with lock retry (`lock_retry_step`, `LOCK_RETRIES`). Retrying is safe:
   a lock failure happens before restic changes anything. Progress counts the `snapshot … of` lines
   against `items_total`, which is 1, or the before-listing's length for "all". With no such lines,
   `items_total` stays 0 and the row is indeterminate.
10. **Always** (success, failure or Stop): take an after-listing with `snapshots --json`. If that
    succeeds, call `db.set_snapshots(repo_id, json)`, which is diff-based. If it fails, leave the
    cache alone, per the settled "never wipe without a listing" rule.
11. **Verify from the listings, not restic's text:** `replaced = before − after`.
    - Success but `snapshot_id` still present means the path didn't match. Return the error
      "Nothing was removed: the path wasn't matched. Please report this." This backstops an
      escaping miss.
    - Stopped or failed means report "Changed N of M snapshots before stopping. Run it again to
      finish; one snapshot may appear twice."
12. If `prune` was ticked and the rewrite succeeded, run `prune --max-unused 0` through the same
    cancellable runner and lock retry, then call `db.record_pruned` on success. A prune failure or
    Stop is reported **separately** ("Removed from N snapshots, but space wasn't reclaimed:
    <error>") and never turns the rewrite into a reported failure.
13. On any outcome where `replaced` isn't empty, spawn `run_cleanup(app, TaskOrigin::Background)`
    detached (as `maybe_run_cleanup` does) so old filenames leave the local search index promptly.
    `CleanupHandle.busy` already serializes it, and `run_cleanup` handles the locked app.
14. Task terminal: `finished`, `cancelled` (if `cancelled` is set) or `failed(e)`.

Return `RemoveOutcome { snapshots_changed: u32, pruned: bool, prune_error: Option<String> }`.

### Cancellable runner: extract from prune, don't duplicate

`run_one_prune_attempt`/`run_prune_retrying_on_lock` (`repo.rs:1082-1232`) already handle spawn,
store the child, poll `try_wait`, kill and reap on cancel, unlock after cancel, retry on lock, and
capture stderr. Generalize them **without changing prune's behavior**:

- `run_cancellable_restic(restic_path, full, args: &[&str], child_slot: &Arc<Mutex<Option<Child>>>,
  cancelled: &AtomicBool, on_stdout_line: Option<&(dyn Fn(&str) + Sync)>) -> Result<Attempt, String>`
  plus a `_retrying_on_lock` wrapper. With no callback, stdout stays `Stdio::null()`, exactly as
  prune has it today.
- Prune calls it with `&["prune"]`, `&prune_handle.child`, `&prune_handle.cancelled` and `None`.
- The command setup adds `env_remove("RESTIC_HOST")`. Without it, a `RESTIC_HOST` in the
  environment silently narrows `rewrite`'s and `snapshots`' scope. It's harmless for prune, which
  has no host filter.
- Keep every existing comment about the kill/reap/unlock race with the code it describes.
- The stdout reader reads raw bytes per line with `from_utf8_lossy`, like `run_restic_bounded`'s
  stderr reader, so a non-UTF-8 path can't break the pipe.
- The before/after listings also need `RESTIC_HOST` removed. Add a small
  `run_restic_unfiltered_blocking`, or a flag on `one_shot_command`, used only by this command.
  Don't change the app-wide listing behavior in this feature.

### New handle and task kind

- `RewriteHandle` in `cache.rs`, mirroring `PruneHandle`: `child`, `cancelled`, `busy` and
  `current_task`. Register it in `lib.rs` `setup()`.
- `cancel_remove_path` mirrors `cancel_prune`: `emit_cancelling`, set `cancelled`, and kill the
  child if present.
- Add `TaskKind::Rewrite` in `tasks.rs`, serialized as `"rewrite"`. Keep it separate from `Forget`
  and `Prune` so their existing reducers don't pick it up.
- Register both commands in `invoke_handler!`.
- Lock and quit: like prune, a running removal **continues** after Lock (the repo is already
  decrypted) and isn't killed on quit. That's deliberate, since killing mid-run creates the partial
  state. Document it.

## Frontend

- **`src/lib/invoke.ts`:** `removePathFromSnapshots(repoId, snapshotId, path, scope, prune)` and
  `cancelRemovePath()`. **`types.ts`:** add `"rewrite"` to the task-kind union and a
  `RemoveOutcome` type.
- **`src/lib/activity.tsx`:** add `reduceRewrite`, modeled on `reducePrune` (single slot guarded by
  `operationId`).
  - On a terminal event it moves the summary into `lastRewriteOutcome` instead of only clearing,
    so the result survives the user leaving the page.
  - Expose `activeRewrite` and `lastRewriteOutcome`. Only `activeRewrite` counts in
    `activeTaskCount`.
  - Tests go in `activity.test.ts`, mirroring the `reducePrune` cases, plus the outcome slot.
- **`ActivityPanel.tsx`:** a "Removing files from snapshots" row with "N of M snapshots" or
  indeterminate progress, and a Stop button. Copy the prune row's `stoppingPrune` pattern.
- **`BrowsePage.tsx`:**
  - A row `ActionButton` with label "Remove", `tone="red"` and `TrashIcon`, next to Restore. Add a
    `ContextMenu` item "Remove from snapshots…" with `variant: "danger"`.
  - Disable both on read-only or append-only repos, with the existing tooltip text
    (`APPEND_ONLY_TITLE`, matching the tag buttons). If Phase 0 fails on Windows, hide both on
    Windows.
  - **Confirmation modal:**
    - Show the full path. Scope is two radio buttons, neither selected, and Remove stays disabled
      until one is picked.
    - "All snapshots" adds: "including snapshots from other computers that back up the same path."
    - The Reclaim space checkbox defaults to `scope === "all" && !repo.deferPrune` and re-defaults
      on each scope change until the user touches it. A note says that without it the data stays
      in the repository, and that pruning can be slow or cost money on cloud storage.
    - Warnings:
      - This can't be undone.
      - It may take a long time on large repositories.
      - Backups to this repository will fail while it runs.
      - Future backups, or a copy or mirror from another repository, will bring the file back
        unless it's excluded.
      - If this is a leaked secret, also rotate it.
  - While running, the modal shows progress and Stop, and can be closed, like the backup modal.
    The Activity panel row carries on.
  - On completion, show the result (`snapshots_changed`, and the prune result or error), then
    `navigate(`/snapshots/${repoId}`, { replace: true })`. `replace` keeps Back from landing on the
    now-missing snapshot or on stale search results.
- No change to SearchPage or RepoSearchPage.
- **Layout tests:** add `remove_path_from_snapshots`/`cancel_remove_path` to `tests/layout/mock.js`
  and the new modal to `modals.html`. Run `npm run test:layout` to confirm the extra row action
  doesn't clip the Actions column (`w-24`) at compact widths. If it does, fall back to the context
  menu plus a selection-mode toolbar button rather than widening the column.
- Follow the theming rules: only mapped red/amber shades for bare warning text, and no
  `cursor-pointer`.

## Tests

Rust unit tests, which need no restic binary:

- `escape_restic_pattern`: every special character, leading and trailing spaces, Windows vs Unix
  backslash, and plain names unchanged.
- `validate_remove_path`: rejects `/`, relative paths, `..`, empty components and NUL.
- `build_rewrite_args`: `Snapshot` scope always includes the ID, and `All` never does. Include
  `--forget`.
- `is_source_or_ancestor`: equal path, ancestor, sibling with a shared prefix (`/a/b` vs `/a/bc`
  must **not** match), and Windows source normalization.
- `replaced_ids(before, after)` and the "target still present" verdict.
- The prune refactor: existing repo.rs tests still pass. Add an args-builder test asserting prune
  still runs exactly `["prune"]`.

Frontend: `reduceRewrite` cases in `activity.test.ts`, and `activeTaskCount` including it.

Phase 0 doubles as an integration test. Turn its escaping matrix into a script under
`tests/rewrite/`, run manually or skipped without restic, like the layout tests, so it can be
re-run against new restic versions.

## Docs to update

- **CLAUDE.md:**
  - Project-structure lines for snapshot.rs and BrowsePage.
  - `TaskKind::Rewrite` in the Operation Event Bus section.
  - A Settled-decisions entry: exact path only, no patterns or dry run, backups not delayed, no
    single-scope default, ID-less rewrite only for `All`, bracket escaping, verification by listing
    diff.
- **docs/restic.md:** the rewrite call, escaping, `RESTIC_HOST` removal, the Phase 0 results and
  version notes.
- **docs/concurrency.md:** `RewriteHandle`, the guard held across rewrite and prune, and
  continuing through Lock and quit.
- **docs/frontend.md:** the BrowsePage action and modal.
- **docs/decisions.md:** why not patterns or a preview, why backups aren't delayed, and why there's
  no default scope.

## Code-level implementation details

The sketches below follow existing conventions. Names are proposals; the comments carry the
invariants.

### Pure helpers (`snapshot.rs`, all unit-tested)

```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RemoveScope { Snapshot, All }

/// Absolute, `/`-separated snapshot-internal path as `restic ls --json` reports it
/// (Windows snapshots look like `/C/Users/...`).
pub(crate) fn validate_remove_path(path: &str) -> Result<(), String> {
    if !path.starts_with('/') || path == "/" {
        return Err("Choose a file or folder inside the snapshot.".into());
    }
    if path.contains('\0') || path.contains('\n') || path.contains('\r') {
        return Err("This name contains characters that can't be removed safely.".into());
    }
    if path[1..].split('/').any(|c| c.is_empty() || c == "." || c == "..") {
        return Err("Invalid path.".into());
    }
    // Windows restic reads `\` as a separator, so a Unix-made name containing it can't be matched.
    if cfg!(windows) && path.contains('\\') {
        return Err("This name contains a backslash and can't be removed on Windows.".into());
    }
    Ok(())
}

/// Exact-match restic exclude pattern for one path. Each component is escaped with bracket
/// classes, because Go's filepath.Match has no backslash escaping on Windows. Leading and
/// trailing spaces are bracketed in case restic trims patterns (Phase 0 confirms).
pub(crate) fn escape_restic_pattern(path: &str) -> String {
    let esc = |comp: &str| -> String {
        let n = comp.chars().count();
        comp.chars().enumerate().map(|(i, c)| match c {
            '*' => "[*]".to_string(),
            '?' => "[?]".to_string(),
            '[' => "[[]".to_string(),
            '\\' if !cfg!(windows) => "[\\\\]".to_string(),
            ' ' if i == 0 || i + 1 == n => "[ ]".to_string(),
            other => other.to_string(),
        }).collect()
    };
    let mut out = String::new();
    for comp in path[1..].split('/') { out.push('/'); out.push_str(&esc(comp)); }
    out
}

/// The only place `rewrite` args are built. `Snapshot` scope ALWAYS carries the ID:
/// an ID-less rewrite means every snapshot in the repo.
pub(crate) fn build_rewrite_args(scope: RemoveScope, snapshot_id: &str, pattern: &str) -> Vec<String> {
    let mut args = vec!["rewrite".into(), "--forget".into(), "--exclude".into(), pattern.into()];
    if scope == RemoveScope::Snapshot { args.push(snapshot_id.into()); }
    args
}

/// `C:\Users\x` or `C:/Users/x` becomes `/C/Users/x`. Unix paths are returned unchanged.
/// `None` means not understood, so the caller skips the guard.
fn to_tree_path(source: &str) -> Option<String> { /* drive-letter + separator normalize; trim trailing '/' */ }

/// True when `path` is one of `sources` or an ancestor of one. Compares components, so
/// `/a/b` is not an ancestor of `/a/bc`.
pub(crate) fn is_source_or_ancestor(path: &str, sources: &[String]) -> bool {
    sources.iter().filter_map(|s| to_tree_path(s)).any(|s| s == path || s.starts_with(&format!("{path}/")))
}

/// Full IDs present in `before` and gone from `after`.
pub(crate) fn replaced_ids(before: &[String], after: &[String]) -> Vec<String> { ... }

/// Resolves the route's (possibly short) ID to exactly one full ID from the fresh listing.
fn resolve_full_id(id: &str, listed: &[ListedSnapshot]) -> Result<String, String> { /* 0 or >1 prefix matches is Err */ }

#[derive(Deserialize)]
struct ListedSnapshot { id: String, #[serde(default)] paths: Vec<String> }
```

Use the minimal `ListedSnapshot` rather than `Snapshot`, so the guard doesn't depend on fields
it doesn't need.

### The shared cancellable runner (`repo.rs`)

Replace `run_one_prune_attempt`/`run_prune_retrying_on_lock` with a generalized pair. Prune's
call becomes `run_cancellable_retrying_on_lock(path, full, &["prune"], &h.child, &h.cancelled, None)`.

```rust
pub(crate) enum ResticAttempt { Success, Cancelled, Failed(String) }   // was PruneAttempt

pub(crate) struct LineProgress<'a> {
    pub matches: fn(&str) -> bool,          // e.g. is_rewrite_snapshot_line
    pub on_count: &'a (dyn Fn(u64) + Sync),  // called from the poll loop (async side) when the count changes
}

pub(crate) async fn run_cancellable_attempt(
    restic_path: &str,
    full: &FullRepository,
    args: &[&str],
    child_slot: &Arc<Mutex<Option<std::process::Child>>>,
    cancelled: &AtomicBool,
    progress: Option<&LineProgress<'_>>,
) -> Result<ResticAttempt, String>
```

The body is today's `run_one_prune_attempt`, with these changes only:

- `cmd.args(args)` instead of `cmd.arg("prune")`, plus `cmd.env_remove("RESTIC_HOST")`.
- When `progress` is `Some`, stdout is piped. A reader thread reads `read_until(b'\n')` with
  `from_utf8_lossy`, and increments an `Arc<AtomicU64>` when `matches(line)`. The existing poll
  loop compares it to the last value it saw and calls `on_count`, so emission stays on the async
  side and the emitter needs no `Send`.
- When `progress` is `None`, stdout stays `Stdio::null()`, byte-for-byte prune's current behavior.
- The stdout reader is joined with the same bounded wait as `run_restic_bounded`
  (`READER_DRAIN_TIMEOUT`), not an unbounded `join()`, so an `rclone:` helper holding the pipe
  can't hang us. Leave the existing stderr join as it is for prune.
- Failure message: `"Prune failed"` becomes a caller-supplied fallback, or a generic
  `"restic failed"` with prune passing its own text, so prune's errors don't change.
- Every existing comment about the cancel race, reaping and unlock stays attached to its code.

Prune behavior pin: extract `fn build_cancellable_command(restic_path, full, args) -> Command` and
test that for `["prune"]` the args are exactly `["prune"]` (plus `--insecure-tls` when set), and
that `RESTIC_REPOSITORY` is set. `Command::get_args()` and `get_envs()` make this testable without
spawning.

### The command (`snapshot.rs`)

```rust
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveOutcome { pub snapshots_changed: u32, pub pruned: bool, pub prune_error: Option<String> }

#[tauri::command]
#[allow(clippy::too_many_arguments)] // matches the other many-param commands
pub async fn remove_path_from_snapshots(
    app: tauri::AppHandle, db: State<'_, AppDb>, master_key: State<'_, MasterKey>,
    repo_locks: State<'_, RepoLocks>, handle: State<'_, RewriteHandle>,
    repo_id: String, snapshot_id: String, path: String, scope: RemoveScope, prune: bool,
) -> Result<RemoveOutcome, String> {
    validate_snapshot_id(&snapshot_id)?;
    validate_remove_path(&path)?;
    // busy compare_exchange + BusyGuard, exactly as prune_repo; reset `cancelled`
    let task_ctx = OperationCtx::new(app.clone(), TaskKind::Rewrite, repo_id.clone(),
        Some(snapshot_id.clone()), TaskOrigin::Manual, Some(handle.current_task.clone()));
    let progress = task_ctx.progress_emitter();
    let mut changed = 0u32;
    let result: Result<RemoveOutcome, String> = 'body: {
        // key -> get_full_repo -> ensure_can_delete               (break 'body Err on each)
        // if is_remote: spawn_blocking(check_reachable(..))       (sync fn: never call inline in async)
        // let _wg = repo_locks.write(&repo.path).await;  then re-check cancelled
        // before = list_unfiltered(&repo).await?  (Vec<ListedSnapshot>)
        // full_id = resolve_full_id(&snapshot_id, &before)?
        // if is_source_or_ancestor(&path, &target.paths) -> Err("...delete the snapshot instead.")
        // total = if scope == All { before.len() } else { 1 };  emit items 0/total
        // args = build_rewrite_args(scope, &full_id, &escape_restic_pattern(&path))
        // rw = run_cancellable_retrying_on_lock(.., Some(&LineProgress{..emit items n/total..})).await
        // ALWAYS: after = list_unfiltered(&repo).await; if Ok -> db.set_snapshots(&repo_id, &json)
        //         changed = replaced_ids(before, after).len()   (0 if `after` failed: say "unknown")
        // match rw:
        //   Success if after still contains full_id -> Err(NOT_MATCHED_ERROR)
        //   Cancelled -> Err(format!("Stopped after changing {changed} of {total} snapshots…"))
        //   Failed(e) -> Err(format!("{e}\n\n{changed} of {total} snapshots were changed before the error."))
        //   Success  -> continue
        // if prune && !cancelled: run_cancellable_retrying_on_lock(["prune","--max-unused","0"], None)
        //   Success -> db.record_pruned; pruned = true
        //   Cancelled/Failed -> prune_error = Some(..)     (rewrite still reported as success)
        Ok(RemoveOutcome { snapshots_changed: changed, pruned, prune_error })
    };
    if changed > 0 { tauri::async_runtime::spawn(run_cleanup(app.clone(), TaskOrigin::Background)); }
    match &result {
        Ok(_) => task_ctx.finished(),
        Err(_) if handle.cancelled.load(SeqCst) => task_ctx.cancelled(),
        Err(e) => task_ctx.failed(e.clone()),
    }
    result
}
```

Notes on the sketch:

- `list_unfiltered` runs `snapshots --json` through `run_restic_blocking` with an `unset_host` flag
  on `one_shot_command` (default `false`, so other callers are unchanged).
- The task stays `Finished` when only the prune failed or was stopped: the files *were* removed.
  The modal shows `prune_error`. A Stop during the prune therefore reads as "Removed from N
  snapshots; space not reclaimed (stopped)".
- `is_rewrite_snapshot_line(l) = l.starts_with("snapshot ") && l.contains(" of [")`. It's only
  used for progress.
- `NOT_MATCHED_ERROR`: "Nothing was removed: restic didn't match this path. No snapshots were
  changed. Please report this with the file name."

### Handle (`cache.rs`) and registration

```rust
pub struct RewriteHandle {
    pub child: Arc<Mutex<Option<std::process::Child>>>,
    pub cancelled: Arc<AtomicBool>,
    pub busy: AtomicBool,
    pub current_task: TaskSlot,
}
// new() like PruneHandle::new(); app.manage(cache::RewriteHandle::new()) in lib.rs setup()

#[tauri::command]
pub async fn cancel_remove_path(app: tauri::AppHandle, handle: State<'_, RewriteHandle>) -> Result<(), String> {
    emit_cancelling(&app, &handle.current_task);
    handle.cancelled.store(true, SeqCst);
    if let Ok(mut g) = handle.child.lock() { if let Some(c) = g.as_mut() { let _ = c.kill(); } }
    Ok(())
}
```

`tasks.rs`: add `Rewrite` to `TaskKind` with a doc comment. It's always per-repo, so `repoId`
is real. Note it in the frontend `TaskKind` union too.

### Frontend sketches

`invoke.ts`:

```ts
export type RemoveScope = "snapshot" | "all";
export interface RemoveOutcome { snapshotsChanged: number; pruned: boolean; pruneError: string | null }
export const removePathFromSnapshots = (repoId: string, snapshotId: string, path: string,
  scope: RemoveScope, prune: boolean): Promise<RemoveOutcome> =>
  invoke("remove_path_from_snapshots", { repoId, snapshotId, path, scope, prune });
export const cancelRemovePath = (): Promise<void> => invoke("cancel_remove_path");
```

`activity.tsx`:

```ts
export interface ActiveRewrite { operationId: string; repoId: string; itemsDone: number; itemsTotal: number }
export function reduceRewrite(state: ActiveRewrite | null, event: TaskEvent): ActiveRewrite | null {
  if (event.kind !== "rewrite") return state;
  // started -> new slot; progress/terminal guarded by operationId; same shape as reducePrune
}
// activeTaskCount: + (state.activeRewrite != null ? 1 : 0); add "activeRewrite" to the Pick type
```

`BrowsePage.tsx` state:

```ts
const [removeTarget, setRemoveTarget] = useState<FileEntry | null>(null);
const [removeScope, setRemoveScope] = useState<RemoveScope | null>(null);   // never preselected
const [removePrune, setRemovePrune] = useState(false);
const [pruneTouched, setPruneTouched] = useState(false);
const [removing, setRemoving] = useState(false);
const [removeResult, setRemoveResult] = useState<RemoveOutcome | null>(null);
const [removeError, setRemoveError] = useState("");
const canRemove = !!repo && !repo.readOnly && !repo.appendOnly && removeSupported; // removeSupported: Windows gate from Phase 0
// Picking a scope: setRemoveScope(s); if (!pruneTouched) setRemovePrune(s === "all" && !repo.deferPrune)
```

- **Remove button:** disabled until `removeScope !== null`; while running, the modal shows Stop
  instead.
- **Closing while running:** closes the modal only, and the Activity row continues. If the user
  leaves the page, the invoke result is lost, so the outcome must also reach the Activity panel:
  - Just before the terminal event, the backend emits a last `progress` whose `label` is the
    human summary, for example "Removed from 14 snapshots. Space reclaimed." or "Removed from
    14 snapshots. Space not reclaimed: <error>". A failure or Stop carries its message in the
    event's `error`.
  - `reduceRewrite` keeps that terminal summary in a `lastRewriteOutcome` slot instead of
    dropping to `null`. The panel shows it with a dismiss button, modeled on the existing
    retention-outcome handling (`addRetentionOutcome`).
- **After the result:** a "Done" button calls `navigate(`/snapshots/${repoId}`, { replace: true })`.
- **When the backend refuses** (`removeError`): stay on the page, since nothing changed.

## Known limitations (documented, not fixed)

- No wildcards. A moved or renamed file must be removed once per path.
- Snapshot source paths and tags aren't rewritten, so a client name in a source path survives.
- Other repositories and mirrors aren't touched.
- `backup_history` rows and Logs links still point at the old snapshot IDs, the same as after a
  delete or retention.
- In "all" scope, a snapshot whose *source* is the removed path becomes empty. Only the browsed
  snapshot is guarded.
- Storage versioning or object lock on the bucket can keep the data even after a prune.

## Review against the codebase and our discussion

Holes found while checking this plan, now addressed above:

1. **Stop-during-wait orphan** (`prune_repo` precedent): re-check `cancelled` after the write
   guard (step 6).
2. **ID-less rewrite means all snapshots:** enforced by the `RemoveScope` enum and a test.
3. **`RESTIC_HOST` narrows scope silently:** removed for rewrite and listings.
4. **Append-only would leave duplicates:** `ensure_can_delete`, the same reason `tag` uses it.
5. **Remote hangs:** `check_reachable` first (60s), as retention does.
6. **Cache wipe rule:** the after-listing only updates through diff-based `set_snapshots`, and
   nothing happens if it fails.
7. **Escaping miss would report false success:** the listing diff catches "target still present".
8. **Stale search and Back navigation:** `navigate(..., { replace: true })` and the cleanup kick.
9. **Prune behavior regression from the refactor:** no-callback path keeps `stdout` null and
   identical args, and is pinned by a test.
10. **Removing a source folder empties the snapshot:** guarded via the fresh listing's `paths`,
    with no reliance on router state, which deep links lack.
11. **Reclaim-space default vs deferred prune:** defaults off when `defer_prune` is set,
    respecting the per-repo cost choice, but an explicit tick still prunes, consistent with
    "explicit prunes still prune".
12. **Retention and next backups:** rewrite keeps time, host, tags and paths, so tag- and
    path-based retention and parent selection are unaffected.

Second review, after adding code-level detail:

13. **`check_reachable` is synchronous.** `apply_retention` is a sync fn, so it calls it inline.
    The new command is `async`, so it must use `spawn_blocking`, per the CLAUDE.md rule that async
    commands never run `Command` inline. Reflected in the sketch.
14. **Short vs full snapshot IDs.** The route ID may be a prefix, and a set diff on mismatched forms
    would wrongly report "not matched". `resolve_full_id` resolves against the fresh listing, and an
    ambiguous prefix is an error.
15. **Results lost on navigation.** The modal is closable and runs can take hours, so the outcome is
    also delivered through the task bus and kept as `lastRewriteOutcome` (see the frontend
    sketches).
16. **A backslash in a name on Windows.** A snapshot made on Unix can hold `a\b` as one name, and
    Windows restic would read the `\` as a separator. `validate_remove_path` refuses a `\` in a
    component on Windows ("can't be removed on Windows; use the app on macOS or Linux").
17. **The stdout reader could hang** behind an `rclone:` helper holding the pipe. Use a bounded
    drain (`READER_DRAIN_TIMEOUT`), as `run_restic_bounded` does. Prune's stderr join is left
    unchanged so its behavior doesn't move.
18. **Prune's error text must not change** after the refactor. The fallback message becomes a
    parameter, and prune passes "Prune failed".
19. **Reporting when only the prune fails.** The task ends `Finished`, not `Failed`, because the
    files were removed. Otherwise the user might re-run a removal that already succeeded. The prune
    error is shown in the outcome text.
20. **The cleanup kick may find `CleanupHandle` busy.** `run_cleanup` returns Err, which is ignored,
    and the five-minute tick picks it up. No queueing is added.
21. **Doc counts:** docs/concurrency.md's "nine stateful frontend consumers" becomes ten.
    CLAUDE.md's Rust-test module list is unchanged, since the tests stay in existing modules.

Items still open until Phase 0: Windows matching, the exact Stop leftovers, and whether restic
trims pattern whitespace. Each has a defined fallback above.

## Verification

1. Phase 0 matrix on restic 0.17, 0.18 and current, on macOS and Windows (and ideally Linux).
2. `npm run typecheck && npm run lint:all && npm run test:all`, including layout.
3. Manual, by the user, since I don't launch the dev app:
   - Remove a file from one snapshot. The count shows 1, the list refreshes, and the old ID is
     gone.
   - Remove a folder from all snapshots with Reclaim space on. The stored size drops after a stats
     refresh.
   - Try an awkward-name file (`photo[1].jpg` beside `photo1.jpg`). Only the former goes.
   - Stop midway on a many-snapshot repo. The message gives the partial count, and a re-run
     completes.
   - Start a backup during a removal. It fails with the lock message, and the next one succeeds.
   - Read-only and append-only repos: the button is disabled and the backend refuses.
   - Prune / Prune All still work and Stop still works (refactor regression check).

## TL;DR

**What we're building:** a **Remove** button on any file or folder in the snapshot file tree. You
choose **this snapshot** or **all snapshots**, then whether to reclaim the space. Restic's
`rewrite` does the removal, and `prune` frees the space. Search still works as a way in: find the
file, click it, remove it.

**What we're not building:** wildcard patterns, a preview, plan integration, a Search-page button,
or anything that delays backups. A backup that starts during a removal fails with a lock error, as
it does during a prune today, and the confirmation says so.

**Biggest risk:** removing the wrong file through an escaping mistake in a name like
`photo[1].jpg`. There's no preview to catch it, so:
- **First, before any UI:** a short test with real restic on macOS and Windows, against a list of
  awkward filenames. If Windows can't match reliably, we hide the feature on Windows and ship it
  elsewhere.
- The app checks the result itself: if the snapshot wasn't actually changed, it reports that
  instead of claiming success.

**Second biggest risk:** breaking prune, because I'd reuse prune's existing Stop/kill code rather
than copy it. The refactor keeps prune's behavior identical and is pinned by a test, and we
manually re-check Prune and Stop.

**Other safety rails:**
- Read-only and append-only repos are refused.
- The "this snapshot" scope can never accidentally become "all snapshots".
- You can't remove a snapshot's own backed-up folder; delete the snapshot instead.
- Stop is always available and reports how far it got. Running it again finishes the job.

**Size:** roughly 800 to 1,100 lines including tests and docs. It's mostly backend:
- one new command
- a small refactor of prune's runner
- a confirmation modal
- an Activity panel row

**My take:** worth doing. It's a cautious, understandable feature that covers the real cases: a
leaked secret, client data at a known path, or a huge folder backed up by mistake. The one thing
I'd insist on is the escaping test first. If that comes back clean, the rest follows patterns the
app already uses.
