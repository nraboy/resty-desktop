use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager, State};

use crate::backup_queue::{
    pending_ctx, BackupQueue, Cancelled, QueueSnapshot, RunControl, RunInfo, RunResult,
    RUN_FINISHED_EVENT,
};
use super::cache::{AppDb, BackupPlan, CopyHandle, ExcludeFile, FullRepository, MasterKey, MirrorEntry, MirrorHandle, RetentionPolicy};
use super::repo::{
    explain_lock_failure, is_lock_error, lock_retry_step, run_restic_blocking, run_restic_with_path,
    unlock_quietly, LockRetry, LOCK_RETRIES,
};
use super::repo_locks::RepoLocks;
use super::NoConsole;
use crate::tasks::{emit_cancelling, new_operation_id, new_task_slot, OperationCtx, TaskKind, TaskOrigin, TaskProgress};

/// Sentinel `backup_history.error` value for a genuinely cancelled backup, distinguishing it
/// from a real failure so Recent Logs / LogsPage can render it neutrally instead of as an
/// error (see the frontend's matching CANCELLED_BACKUP_ERROR in lib/types.ts).
pub(crate) const CANCELLED_BACKUP_ERROR: &str = "Cancelled";

/// Prefix of the `backup_history.error` value `log_retention_failure` writes. Shared with
/// `AppDb::list_plan_last_runs`, which must skip these rows — they carry the plan's id but
/// aren't backup attempts, and would otherwise shadow the backup that preceded them.
pub(crate) const RETENTION_FAILED_PREFIX: &str = "Retention failed:";

/// Sentinel error string returned by `mirror_repo` when the exact same `(src, dest)` repo
/// pair already has a queued or running mirror — matches the frontend's
/// `MIRROR_ALREADY_ACTIVE_ERROR` (lib/types.ts) exactly, same pattern as
/// `INDEX_BATCH_ALREADY_ACTIVE_ERROR` (browse.rs). A different source or a different
/// destination is not a duplicate and queues normally — see `mirror_repo`'s doc comment.
pub(crate) const MIRROR_ALREADY_ACTIVE_ERROR: &str = "MirrorAlreadyActive";

/// Deregisters a mirror run's entry from `MirrorHandle::mirrors` on every exit path, mirroring
/// `BatchDeregisterGuard` (browse.rs) — so `cancel_mirror` can never target a run that has
/// already finished, and so a finished run's `(src, dest)` pair stops blocking a fresh mirror
/// between the same two repos.
struct MirrorDeregisterGuard {
    registry: std::sync::Arc<std::sync::Mutex<std::collections::HashMap<String, MirrorEntry>>>,
    operation_id: String,
}
impl Drop for MirrorDeregisterGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = self.registry.lock() {
            map.remove(&self.operation_id);
        }
    }
}

/// Testable core of `mirror_repo`'s `(src, dest)` duplicate-request guard, split out as a pure
/// predicate so it can be exercised in a unit test without constructing a `tauri::State` —
/// mirrors browse.rs's `batch_matches_repo` pattern. `mirror_repo` itself checks this under the
/// same lock acquisition it registers the new entry under (see its body), so the check and the
/// registration are atomic; this function only expresses the per-entry comparison.
fn mirror_pair_matches(entry: &MirrorEntry, src_id: &str, dest_id: &str) -> bool {
    entry.src_id == src_id && entry.dest_id == dest_id
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Snapshot {
    pub id: String,
    pub short_id: String,
    pub time: String,
    pub hostname: String,
    pub username: Option<String>,
    pub paths: Vec<String>,
    pub tags: Option<Vec<String>>,
    /// Logical size in bytes, from the backup summary restic >=0.17 embeds in
    /// `snapshots --json` (`summary.total_bytes_processed`). `None` for a snapshot
    /// recorded without a summary (older restic, or some `copy` operations). Only ever
    /// populated from the cache (`get_snapshots_vec`), never parsed from raw restic
    /// output into this struct directly — see `refresh_snapshots`.
    #[serde(default)]
    pub size: Option<u64>,
}

#[tauri::command]
pub async fn list_snapshots(
    db: State<'_, AppDb>,
    repo_id: String,
) -> Result<Vec<Snapshot>, String> {
    db.get_snapshots_vec(&repo_id)
}

#[tauri::command]
pub async fn refresh_snapshots(
    db: State<'_, AppDb>,
    master_key: State<'_, MasterKey>,
    repo_locks: State<'_, RepoLocks>,
    repo_id: String,
) -> Result<Vec<Snapshot>, String> {
    let key = master_key.get()?;
    let repo = db.get_full_repo(&repo_id, &key)?;
    let restic_path = super::get_restic_path(&db);
    let _rg = repo_locks.read(&repo.path);
    let stdout = run_restic_blocking(repo, vec!["snapshots".into(), "--json".into()], restic_path).await?;
    // Propagated (not `let _ =`) now that the return value is read back from the cache: a
    // write or parse failure must still surface as a failed refresh rather than silently
    // returning the previous, stale cached rows. `set_snapshots` and a direct
    // `Vec<Snapshot>` deserialize fail under the same conditions (same required fields), so
    // this keeps the pre-change error surface.
    db.set_snapshots(&repo_id, &stdout)?;
    // Return the freshly-cached rows rather than re-parsing `stdout` — `Snapshot.size` is
    // derived from restic's nested `summary` object during caching (`parse_snapshot_rows`)
    // and isn't a top-level field a direct deserialize would pick up, so reading it back
    // keeps the returned list identical to what a reload via `list_snapshots` shows.
    db.get_snapshots_vec(&repo_id)
}

/// Runs `run_restic_blocking`, retrying up to `LOCK_RETRIES` times if the failure is restic's
/// own "already locked" error. The first retry is preceded by a stale-lock `restic unlock`
/// (see `lock_retry_step`) — the common cause is a lock left by a dead process on this very
/// machine, which never clears on its own. Anything still locked after that is a *live*
/// lock, `RepoLocks` (this process's own in-memory coordination — see CLAUDE.md's
/// Concurrency section) has no visibility into, so the remaining retries just wait, and a
/// final lock error gets `LOCK_FAILURE_PREFIX`. Matches `apply_retention`'s retry pattern
/// exactly, just async (`tokio::time::sleep`) instead of sync (`std::thread::sleep`) since
/// every caller here is an async `#[tauri::command]`. Any other error surfaces immediately.
async fn run_restic_blocking_retrying_on_lock(
    repo: FullRepository,
    args: Vec<String>,
    restic_path: String,
) -> Result<String, String> {
    let mut result = run_restic_blocking(repo.clone(), args.clone(), restic_path.clone()).await;
    let mut retries = 0;
    loop {
        let is_lock = matches!(&result, Err(e) if is_lock_error(e));
        match lock_retry_step(retries, is_lock, LOCK_RETRIES) {
            LockRetry::GiveUp => break,
            LockRetry::UnlockStaleThenRetry => {
                let _ = run_restic_blocking(repo.clone(), vec!["unlock".into()], restic_path.clone()).await;
                // Still wait: a live external lock is likelier than a stale one, and the old
                // loop always slept before its first retry.
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            }
            LockRetry::WaitThenRetry => tokio::time::sleep(std::time::Duration::from_secs(2)).await,
        }
        retries += 1;
        result = run_restic_blocking(repo.clone(), args.clone(), restic_path.clone()).await;
    }
    result.map_err(|e| if is_lock_error(&e) { explain_lock_failure(&e) } else { e })
}

#[tauri::command]
#[allow(clippy::too_many_arguments)] // injected State handles + IPC parameters
pub async fn delete_snapshot(
    app: tauri::AppHandle,
    db: State<'_, AppDb>,
    master_key: State<'_, MasterKey>,
    repo_locks: State<'_, RepoLocks>,
    diff_cache: State<'_, DiffCache>,
    repo_id: String,
    snapshot_ids: Vec<String>,
    prune: bool,
) -> Result<(), String> {
    if snapshot_ids.is_empty() {
        return Err("No snapshots selected.".to_string());
    }
    for id in &snapshot_ids {
        validate_snapshot_id(id)?;
    }
    let key = master_key.get()?;
    let repo = db.get_full_repo(&repo_id, &key)?;
    let restic_path = super::get_restic_path(&db);
    let task_ctx = OperationCtx::new(
        app,
        TaskKind::Forget,
        repo_id.clone(),
        // A batch has no single target; only the one-snapshot case names it.
        match snapshot_ids.as_slice() {
            [only] => Some(only.clone()),
            _ => None,
        },
        TaskOrigin::Manual,
        None,
    );
    // Created before this check so a read-only rejection is still reported through the
    // task bus (matches apply_retention's/execute_backup's identical treatment).
    if let Err(e) = super::repo::ensure_can_delete(&repo) {
        task_ctx.failed(e.clone());
        return Err(e);
    }
    // One `forget id1 id2 …` for the whole selection, so `--prune` runs once, not once per id.
    let args = build_forget_args(&snapshot_ids, prune);
    // `forget` (with or without --prune) takes restic's exclusive lock — wait for the
    // repo to go idle first (see CLAUDE.md's Concurrency section / repo_locks.rs).
    let _wg = repo_locks.write(&repo.path).await;
    let result = run_restic_blocking_retrying_on_lock(repo, args, restic_path).await;
    match &result {
        Ok(_) => task_ctx.finished(),
        Err(e) => task_ctx.failed(e.clone()),
    }
    result?;
    if prune {
        let _ = db.record_pruned(&repo_id);
    }
    // Keeps the repo's cached snapshot list accurate immediately, without an unbounded
    // browse_cache_files delete or wiping the rest of the repo's cache — see
    // remove_snapshot_from_cache's doc comment (cache.rs) and docs/decisions.md.
    for id in &snapshot_ids {
        let _ = db.remove_snapshot_from_cache(&repo_id, id);
    }
    diff_cache.clear();
    Ok(())
}

/// `restic forget <ids…> [--prune]`. Recent restic validates every id before deleting any, so a
/// bad id fails the whole batch; 0.17 skips the unknown id and removes the others (see
/// `restic_live.rs`). Either way nothing outside the list is removed.
pub(crate) fn build_forget_args(snapshot_ids: &[String], prune: bool) -> Vec<String> {
    let mut args = vec!["forget".to_string()];
    args.extend(snapshot_ids.iter().cloned());
    if prune {
        args.push("--prune".to_string());
    }
    args
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn tag_snapshot(
    app: tauri::AppHandle,
    db: State<'_, AppDb>,
    master_key: State<'_, MasterKey>,
    repo_locks: State<'_, RepoLocks>,
    repo_id: String,
    snapshot_id: String,
    add_tags: Vec<String>,
    remove_tags: Vec<String>,
) -> Result<(), String> {
    validate_snapshot_id(&snapshot_id)?;
    let key = master_key.get()?;
    let repo = db.get_full_repo(&repo_id, &key)?;
    let restic_path = super::get_restic_path(&db);
    let task_ctx = OperationCtx::new(
        app,
        TaskKind::Tag,
        repo_id,
        Some(snapshot_id.clone()),
        TaskOrigin::Manual,
        None,
    );
    // Created before this check so a read-only rejection is still reported through the
    // task bus (matches apply_retention's/execute_backup's identical treatment).
    if let Err(e) = super::repo::ensure_can_delete(&repo) {
        task_ctx.failed(e.clone());
        return Err(e);
    }
    // `tag` modifies snapshot metadata — exclusive lock, same as forget/prune.
    let _wg = repo_locks.write(&repo.path).await;

    let result: Result<(), String> = async {
        if !add_tags.is_empty() {
            let tag_str = add_tags.join(",");
            run_restic_blocking_retrying_on_lock(
                repo.clone(),
                vec!["tag".into(), "--add".into(), tag_str, snapshot_id.clone()],
                restic_path.clone(),
            )
            .await?;
        }
        if !remove_tags.is_empty() {
            let tag_str = remove_tags.join(",");
            run_restic_blocking_retrying_on_lock(
                repo,
                vec!["tag".into(), "--remove".into(), tag_str, snapshot_id.clone()],
                restic_path,
            )
            .await?;
        }
        Ok(())
    }
    .await;

    match &result {
        Ok(_) => task_ctx.finished(),
        Err(e) => task_ctx.failed(e.clone()),
    }
    result
}

pub(crate) fn validate_snapshot_id(id: &str) -> Result<(), String> {
    if id.len() < 8 || id.len() > 64 || !id.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(format!("Invalid snapshot ID: '{id}'"));
    }
    Ok(())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotStats {
    pub total_size: u64,
    pub total_file_count: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DiffChange {
    Added,
    Removed,
    Modified,
    /// A directory whose changed entries don't all share one change type.
    Mixed,
}

#[derive(Debug)]
struct DiffEntry {
    path: String,
    change: DiffChange,
}

/// Most diff entries kept for browsing (~135 MB per million paths). Above it only the totals
/// are kept, and DiffPage shows a "too large to browse" notice instead of a partial tree, with a
/// "Browse anyway" that re-runs the diff with `uncapped`.
const DIFF_ENTRY_CAP: usize = 5_000_000;

/// A whole `restic diff`, parsed once. `entries` is sorted by path, so everything under one
/// directory is a single contiguous range that `listing` binary-searches to. Empty when
/// `too_large`, which leaves only the totals.
#[derive(Debug)]
pub struct ParsedDiff {
    entries: Vec<DiffEntry>,
    too_large: bool,
    total_added: u32,
    total_removed: u32,
    total_modified: u32,
}

/// One direct child of the directory DiffPage is showing.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffNode {
    pub name: String,
    pub full_path: String,
    pub is_dir: bool,
    pub change: DiffChange,
}

/// `diff_snapshots`' result: the whole diff's totals plus one page of one directory's
/// children — never the full path list, which can run to millions of entries.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffListing {
    pub total_added: u32,
    pub total_removed: u32,
    pub total_modified: u32,
    pub children: Vec<DiffNode>,
    pub total_children: u32,
    /// More than `DIFF_ENTRY_CAP` entries: totals only, no children.
    pub too_large: bool,
}

/// Parses `restic diff`'s plain-text output — a modifier column (`+`, `-`, or a mix of
/// `M`/`T`/`U`/`?`, e.g. `M?` for suspected bitrot) then the path, directories ending in `/` —
/// into a `ParsedDiff`, keeping at most `cap` entries (totals are always complete). Anything
/// else (the header, the trailing stats block) is skipped. Pure — no restic call — so it's
/// tested on captured stdout instead of a real restic binary.
pub(crate) fn parse_diff_output_capped(stdout: &str, cap: usize) -> ParsedDiff {
    let mut too_large = false;
    let mut entries: Vec<DiffEntry> = Vec::new();
    let mut total_added = 0u32;
    let mut total_removed = 0u32;
    let mut total_modified = 0u32;

    for line in stdout.lines() {
        let Some((mode, path)) = line.split_once(char::is_whitespace) else { continue };
        let path = path.trim();
        if path.is_empty() {
            continue;
        }
        let change = match mode {
            "+" => DiffChange::Added,
            "-" => DiffChange::Removed,
            m if m.contains(['M', 'T', 'U']) && m.chars().all(|c| matches!(c, 'M' | 'T' | 'U' | '?')) => {
                DiffChange::Modified
            }
            _ => continue,
        };
        match change {
            DiffChange::Added => total_added += 1,
            DiffChange::Removed => total_removed += 1,
            _ => total_modified += 1,
        }
        if too_large {
            continue;
        }
        if entries.len() == cap {
            too_large = true;
            entries = Vec::new();
            continue;
        }
        entries.push(DiffEntry { path: path.to_string(), change });
    }

    entries.sort_unstable_by(|a, b| a.path.cmp(&b.path));
    ParsedDiff { entries, too_large, total_added, total_removed, total_modified }
}

impl ParsedDiff {
    /// The direct children of `dir` (`""` or `"/"` is the root), directories first then by
    /// name, paged by `offset`/`limit`. A child is a directory when restic printed it with a
    /// trailing `/` or something deeper sits under it; a directory's change is the one type
    /// all its entries share, otherwise `Mixed`.
    pub(crate) fn listing(&self, dir: &str, offset: usize, limit: usize) -> DiffListing {
        let prefix = format!("{}/", dir.trim_end_matches('/'));
        let start = self.entries.partition_point(|e| e.path.as_str() < prefix.as_str());
        let mut children: Vec<DiffNode> = Vec::new();
        let mut index: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
        // Folders restic printed a `-` line for themselves: the only ones that are really gone.
        let mut gone: std::collections::HashSet<&str> = std::collections::HashSet::new();
        for entry in self.entries[start..].iter().take_while(|e| e.path.starts_with(&prefix)) {
            let rest = &entry.path[prefix.len()..];
            let (name, is_dir) = match rest.split_once('/') {
                Some((name, _)) => (name, true),
                None => (rest, false),
            };
            if name.is_empty() {
                continue;
            }
            if entry.change == DiffChange::Removed && rest.strip_suffix('/') == Some(name) {
                gone.insert(name);
            }
            if let Some(&i) = index.get(name) {
                let node = &mut children[i];
                node.is_dir |= is_dir;
                if node.change != entry.change {
                    node.change = DiffChange::Mixed;
                }
            } else {
                index.insert(name, children.len());
                children.push(DiffNode {
                    name: name.to_string(),
                    full_path: format!("{prefix}{name}"),
                    is_dir,
                    change: entry.change,
                });
            }
        }
        // Deletions inside a folder don't remove it. Without its own `-` line it's still in the newer
        // snapshot, so Restore must not take it from the older one.
        for node in &mut children {
            if node.is_dir && node.change == DiffChange::Removed && !gone.contains(node.name.as_str()) {
                node.change = DiffChange::Modified;
            }
        }
        children.sort_by_cached_key(|n| (!n.is_dir, n.name.to_lowercase(), n.name.clone()));

        DiffListing {
            total_added: self.total_added,
            total_removed: self.total_removed,
            total_modified: self.total_modified,
            total_children: children.len() as u32,
            children: children.into_iter().skip(offset).take(limit).collect(),
            too_large: self.too_large,
        }
    }
}

/// Held while one `restic diff` runs, then carries its result to the requests waiting on it.
type DiffGate = std::sync::Arc<tokio::sync::Mutex<Option<std::sync::Arc<ParsedDiff>>>>;

/// The most recent `diff_snapshots` result, so opening directories and "Show more" don't
/// re-run `restic diff`. Keyed by repo id + its current path + both snapshot ids — snapshot ids
/// are content hashes, so a cached diff can't go stale; `diff_snapshots` additionally re-resolves
/// the repo and requires both snapshots still listed before reusing it. Holds one diff only: a
/// huge one is hundreds of MB of paths, and DiffPage shows one pair at a time. Dropped on lock,
/// reset, repo edit/removal, snapshot delete, Clear All Cache and leaving DiffPage.
#[derive(Default)]
pub struct DiffCache {
    inner: std::sync::Mutex<DiffCacheInner>,
    /// One gate per epoch + cache key with a miss in progress, so a second request for the same
    /// pair waits and takes the first's result instead of running `restic diff` again. That holds
    /// when the page was left in between (the result can't be stored, but it's still right), not
    /// across a `clear`. Other pairs don't wait: a huge diff the user gave up on can't be cancelled.
    in_flight: std::sync::Mutex<std::collections::HashMap<String, DiffGate>>,
}

#[derive(Default)]
struct DiffCacheInner {
    /// Bumped by every `clear` and `release`. A miss captures it before checking the master key
    /// and `put` only stores if it's unchanged, so a diff started before a lock can't repopulate
    /// the cache after it.
    generation: u64,
    /// Bumped by `clear` but not by `release`: results are only shared within one epoch.
    epoch: u64,
    entry: Option<(String, std::sync::Arc<ParsedDiff>)>,
}

impl DiffCache {
    fn generation(&self) -> u64 {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).generation
    }

    fn get(&self, key: &str) -> Option<std::sync::Arc<ParsedDiff>> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.entry.as_ref().filter(|(k, _)| k == key).map(|(_, diff)| diff.clone())
    }

    fn put(&self, generation: u64, key: String, diff: std::sync::Arc<ParsedDiff>) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.generation == generation {
            guard.entry = Some((key, diff));
        }
    }

    fn epoch(&self) -> u64 {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).epoch
    }

    /// Frees the stored diff when DiffPage is left. A run still in progress can't store its result.
    fn release(&self) {
        self.retire(false);
    }

    /// Like `release`, for when earlier results must not be reused: lock, reset, a repo edit or
    /// removal, a snapshot delete, Clear All Cache.
    pub fn clear(&self) {
        self.retire(true);
    }

    fn retire(&self, new_epoch: bool) {
        let old = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.generation = guard.generation.wrapping_add(1);
            if new_epoch {
                guard.epoch = guard.epoch.wrapping_add(1);
            }
            guard.entry.take()
        };
        // Freeing millions of paths takes a noticeable moment, and `clear_diff_cache` and
        // `reset_app` run on the main thread.
        if let Some(old) = old {
            std::thread::spawn(move || drop(old));
        }
    }

    /// Waits for any miss already in progress for `key`, then holds the gate until dropped.
    async fn fill_turn(&self, key: &str) -> FillTurn<'_> {
        let gate = self
            .in_flight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(key.to_string())
            .or_default()
            .clone();
        let guard = gate.clone().lock_owned().await;
        FillTurn { cache: self, key: key.to_string(), gate, guard: Some(guard) }
    }
}

struct FillTurn<'a> {
    cache: &'a DiffCache,
    key: String,
    gate: DiffGate,
    guard: Option<tokio::sync::OwnedMutexGuard<Option<std::sync::Arc<ParsedDiff>>>>,
}

impl FillTurn<'_> {
    /// What the run this turn waited on produced, if it succeeded.
    fn result(&self) -> Option<std::sync::Arc<ParsedDiff>> {
        self.guard.as_ref().and_then(|g| (**g).clone())
    }

    fn set_result(&mut self, diff: std::sync::Arc<ParsedDiff>) {
        if let Some(guard) = self.guard.as_mut() {
            **guard = Some(diff);
        }
    }
}

impl Drop for FillTurn<'_> {
    fn drop(&mut self) {
        drop(self.guard.take());
        let mut map = self.cache.in_flight.lock().unwrap_or_else(|e| e.into_inner());
        // Only the map and this turn hold the gate: nobody is waiting, so retire it. Waiters
        // clone it under this same lock, so the count can't rise while it's checked.
        if map.get(&self.key).is_some_and(|g| std::sync::Arc::ptr_eq(g, &self.gate) && std::sync::Arc::strong_count(g) == 2) {
            map.remove(&self.key);
        }
    }
}

/// Most children one `diff_snapshots` call returns, whatever `limit` asks for (DiffPage asks for 500).
const DIFF_PAGE_MAX: u32 = 1_000;

/// DiffPage calls this on unmount, so a diff (possibly hundreds of MB) isn't kept after leaving
/// the page; a `restic diff` still running then can't store its result either.
// Deliberately not `(async)`: a sync command runs in arrival order, so this can't land after the
// next comparison has started and get that one's result refused.
#[tauri::command]
pub fn clear_diff_cache(diff_cache: State<'_, DiffCache>) {
    diff_cache.release();
}

/// Returns one page of `path`'s direct children in the diff between two snapshots, plus the
/// whole diff's totals. DiffPage calls it again for every directory it opens and every "Show
/// more"; only a `DiffCache` miss runs `restic diff`, takes the repo read guard, or emits a
/// `diff` task.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // injected State handles + IPC parameters
pub async fn diff_snapshots(
    app: tauri::AppHandle,
    db: State<'_, AppDb>,
    master_key: State<'_, MasterKey>,
    repo_locks: State<'_, RepoLocks>,
    diff_cache: State<'_, DiffCache>,
    repo_id: String,
    snapshot_a: String,
    snapshot_b: String,
    path: String,
    offset: u32,
    limit: u32,
    uncapped: bool,
) -> Result<DiffListing, String> {
    validate_snapshot_id(&snapshot_a)?;
    validate_snapshot_id(&snapshot_b)?;
    // Captured before the master-key check: a lock that lands after this point bumps it, so
    // this call's `put` is refused even if the restic run below completes.
    let generation = diff_cache.generation();
    let epoch = diff_cache.epoch();
    let key = master_key.get()?;
    // Resolved on every call, hit or miss: a removed repo fails here, and a changed path
    // changes the key.
    let repo = db.get_full_repo(&repo_id, &key)?;
    let cache_key = format!("{repo_id}\n{}\n{snapshot_a}\n{snapshot_b}", repo.path);
    // A capped diff that hit the cap can't answer "Browse anyway"; anything else is complete.
    // Either way, never reuse a diff of a snapshot that's gone.
    let usable = |found: Option<std::sync::Arc<ParsedDiff>>| -> Result<Option<std::sync::Arc<ParsedDiff>>, String> {
        Ok(match found {
            Some(diff) if !(uncapped && diff.too_large) && db.snapshots_listed(&repo_id, &[&snapshot_a, &snapshot_b])? => {
                Some(diff)
            }
            _ => None,
        })
    };

    let mut turn = None;
    let mut cached = usable(diff_cache.get(&cache_key))?;
    if cached.is_none() {
        // A request for the same pair may already be running restic: wait for it, then look again.
        let waited = diff_cache.fill_turn(&format!("{epoch}\n{cache_key}")).await;
        // The wait may have spanned a Lock Now.
        master_key.get()?;
        cached = usable(diff_cache.get(&cache_key))?;
        if cached.is_none() {
            cached = usable(waited.result())?;
            // That run couldn't store it because the page was left, so store it for this visit.
            if let Some(diff) = &cached {
                diff_cache.put(generation, cache_key.clone(), diff.clone());
            }
        }
        turn = Some(waited);
    }

    let diff = match cached {
        Some(diff) => diff,
        None => {
            let restic_path = super::get_restic_path(&db);
            let task_ctx = OperationCtx::new(
                app,
                TaskKind::Diff,
                repo_id,
                Some(format!("{snapshot_a}..{snapshot_b}")),
                TaskOrigin::Manual,
                None,
            );
            let read_guard = repo_locks.read(&repo.path);
            let result = run_restic_blocking(
                repo,
                vec!["diff".into(), snapshot_a.clone(), snapshot_b.clone()],
                restic_path,
            )
            .await;
            // restic is done with the repo; parsing below needn't hold up a forget or retention.
            drop(read_guard);

            match &result {
                Ok(_) => task_ctx.finished(),
                Err(e) => task_ctx.failed(e.clone()),
            }
            let stdout = result?;

            // Parsing and sorting a multi-million-line diff is real CPU time — keep it off the
            // shared async workers, like the restic call itself.
            let diff = tauri::async_runtime::spawn_blocking(move || {
                let cap = if uncapped { usize::MAX } else { DIFF_ENTRY_CAP };
                std::sync::Arc::new(parse_diff_output_capped(&stdout, cap))
            })
                .await
                .map_err(|e| e.to_string())?;
            diff_cache.put(generation, cache_key, diff.clone());
            if let Some(turn) = turn.as_mut() {
                turn.set_result(diff.clone());
            }
            diff
        }
    };
    drop(turn);

    let limit = limit.min(DIFF_PAGE_MAX);
    tauri::async_runtime::spawn_blocking(move || diff.listing(&path, offset as usize, limit as usize))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_snapshot_stats(
    app: tauri::AppHandle,
    db: State<'_, AppDb>,
    master_key: State<'_, MasterKey>,
    repo_locks: State<'_, RepoLocks>,
    repo_id: String,
    snapshot_id: String,
) -> Result<SnapshotStats, String> {
    validate_snapshot_id(&snapshot_id)?;
    let key = master_key.get()?;
    let repo = db.get_full_repo(&repo_id, &key)?;
    let restic_path = super::get_restic_path(&db);
    let task_ctx = OperationCtx::new(
        app,
        TaskKind::Stats,
        repo_id,
        Some(snapshot_id.clone()),
        TaskOrigin::Manual,
        None,
    );
    let _rg = repo_locks.read(&repo.path);
    let result = run_restic_blocking(
        repo,
        vec!["stats".into(), "--json".into(), snapshot_id.clone()],
        restic_path,
    )
    .await;
    match &result {
        Ok(_) => task_ctx.finished(),
        Err(e) => task_ctx.failed(e.clone()),
    }
    let stdout = result?;
    let last_line = super::repo::last_nonblank_line(&stdout)
        .ok_or_else(|| "No output from restic stats".to_string())?;
    let v: serde_json::Value = serde_json::from_str(last_line).map_err(|e| e.to_string())?;
    Ok(SnapshotStats {
        total_size: v["total_size"].as_u64().unwrap_or(0),
        total_file_count: v["total_file_count"].as_u64().unwrap_or(0),
    })
}

/// Builds the `--exclude` / `--exclude-if-present` / `--exclude-caches` args for a
/// `restic backup` invocation. `excludes` and `exclude_if_present` entries are trimmed,
/// with blank lines and `#`-comments dropped — Rust is the authoritative filter here since
/// Expert-mode exclude-pattern text on the frontend can carry both.
pub(crate) fn build_exclude_args(
    excludes: &[String],
    exclude_if_present: &[String],
    exclude_caches: bool,
) -> Vec<String> {
    let mut args = Vec::new();
    for pattern in excludes {
        let trimmed = pattern.trim();
        if !trimmed.is_empty() && !trimmed.starts_with('#') {
            args.push("--exclude".to_string());
            args.push(trimmed.to_string());
        }
    }
    for marker in exclude_if_present {
        let trimmed = marker.trim();
        if !trimmed.is_empty() && !trimmed.starts_with('#') {
            args.push("--exclude-if-present".to_string());
            args.push(trimmed.to_string());
        }
    }
    if exclude_caches {
        args.push("--exclude-caches".to_string());
    }
    args
}

/// `--exclude-file` / `--iexclude-file` / `--files-from` args. Entries are trimmed and
/// blanks skipped (a `#` prefix is *not* treated as a comment here — these are file
/// paths, not patterns). All three flags are repeatable and predate restic 0.17, so
/// unlike the Windows-only flags they need no platform/version gate.
pub(crate) fn build_list_file_args(
    files_from: &[String],
    exclude_files: &[ExcludeFile],
) -> Vec<String> {
    let mut args = Vec::new();
    for f in exclude_files {
        let p = f.path.trim();
        if !p.is_empty() {
            args.push(if f.ignore_case { "--iexclude-file" } else { "--exclude-file" }.to_string());
            args.push(p.to_string());
        }
    }
    for p in files_from {
        let p = p.trim();
        if !p.is_empty() {
            args.push("--files-from".to_string());
            args.push(p.to_string());
        }
    }
    args
}

/// `restic backup --pack-size` bounds, in MiB. restic fails the whole backup outside this
/// range ("pack size larger than limit of 128 MiB" / "smaller than minimum of 4 MiB"), so
/// anything outside it is refused here instead of surfacing as a failed backup later. Mirrored by `MIN_PACK_SIZE_MIB`/`MAX_PACK_SIZE_MIB` in
/// `src/lib/config.ts`.
pub const MIN_PACK_SIZE_MIB: u32 = 4;
pub const MAX_PACK_SIZE_MIB: u32 = 128;

/// Validates a plan's pack size. `None`/`Some(0)` mean "restic's default" (same "0 = unset"
/// convention as the `limit_*` fields); `4..=128` is kept; anything else is an error.
pub(crate) fn normalize_pack_size(v: Option<u32>) -> Result<Option<u32>, String> {
    match v {
        None | Some(0) => Ok(None),
        Some(n) if (MIN_PACK_SIZE_MIB..=MAX_PACK_SIZE_MIB).contains(&n) => Ok(Some(n)),
        Some(_) => Err(format!(
            "Pack size must be between {MIN_PACK_SIZE_MIB} and {MAX_PACK_SIZE_MIB} MiB"
        )),
    }
}

/// Every per-plan knob `execute_backup` turns into `restic backup` flags, grouped so the
/// two callers (manual run, scheduler tick) can't transpose adjacent
/// positional bools. Plan callers build it with `BackupOptions::from(&plan)` — the one
/// plan→options mapping.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupOptions {
    #[serde(default)]
    pub excludes: Vec<String>,
    #[serde(default)]
    pub exclude_if_present: Vec<String>,
    #[serde(default)]
    pub exclude_caches: bool,
    #[serde(default)]
    pub limit_upload: Option<u32>,
    #[serde(default)]
    pub limit_download: Option<u32>,
    #[serde(default)]
    pub pack_size: Option<u32>,
    /// Windows-only; ignored (not passed to restic) on every other OS.
    #[serde(default)]
    pub exclude_cloud_files: bool,
    /// Windows-only; ignored (not passed to restic) on every other OS.
    #[serde(default)]
    pub use_fs_snapshot: bool,
    /// `--files-from` list files; combined with the plan's `paths`.
    #[serde(default)]
    pub files_from: Vec<String>,
    /// `--exclude-file` / `--iexclude-file` pattern files.
    #[serde(default)]
    pub exclude_files: Vec<ExcludeFile>,
}

impl From<&BackupPlan> for BackupOptions {
    // Deliberately a full struct literal with no `..Default::default()`: a field added to
    // `BackupOptions` becomes a compile error here instead of silently defaulting.
    fn from(plan: &BackupPlan) -> Self {
        BackupOptions {
            excludes: plan.excludes.clone(),
            exclude_if_present: plan.exclude_if_present.clone(),
            exclude_caches: plan.exclude_caches,
            limit_upload: plan.limit_upload,
            limit_download: plan.limit_download,
            pack_size: plan.pack_size,
            exclude_cloud_files: plan.exclude_cloud_files,
            use_fs_snapshot: plan.use_fs_snapshot,
            files_from: plan.files_from.clone(),
            exclude_files: plan.exclude_files.clone(),
        }
    }
}

/// A source path as a positional argument. restic reads anything starting with `-` as a flag
/// (`--password-command=…` runs a program), and paths can come from an imported file.
/// `./-name` is the same file and can't be a flag.
fn path_argument(path: &str) -> String {
    if path.starts_with('-') {
        format!("./{path}")
    } else {
        path.to_string()
    }
}

/// Builds the full `restic backup` argument list (everything after the binary name).
///
/// `--exclude-cloud-files` / `--use-fs-snapshot` are emitted only on Windows: restic
/// doesn't accept them elsewhere, and a plan imported from a Windows export must still run
/// on macOS/Linux. `--pack-size` is re-checked against the valid range here as defense in
/// depth for a hand-edited DB row. Order: tags → excludes/markers/caches →
/// exclude-files/files-from → limits → pack size → Windows flags → paths (always last; may
/// be empty when `--files-from` supplies the sources).
pub(crate) fn build_backup_args(
    tags: &[String],
    paths: &[String],
    opts: &BackupOptions,
) -> Vec<String> {
    let mut args: Vec<String> = vec!["backup".to_string(), "--json".to_string()];
    for tag in non_blank_tags(tags) {
        args.push("--tag".to_string());
        args.push(tag);
    }
    args.extend(build_exclude_args(
        &opts.excludes,
        &opts.exclude_if_present,
        opts.exclude_caches,
    ));
    args.extend(build_list_file_args(&opts.files_from, &opts.exclude_files));
    if let Some(kib) = opts.limit_upload.filter(|&v| v > 0) {
        args.push("--limit-upload".to_string());
        args.push(kib.to_string());
    }
    if let Some(kib) = opts.limit_download.filter(|&v| v > 0) {
        args.push("--limit-download".to_string());
        args.push(kib.to_string());
    }
    if let Some(mib) = opts
        .pack_size
        .filter(|v| (MIN_PACK_SIZE_MIB..=MAX_PACK_SIZE_MIB).contains(v))
    {
        args.push("--pack-size".to_string());
        args.push(mib.to_string());
    }
    if cfg!(target_os = "windows") {
        if opts.exclude_cloud_files {
            args.push("--exclude-cloud-files".to_string());
        }
        if opts.use_fs_snapshot {
            args.push("--use-fs-snapshot".to_string());
        }
    }
    args.extend(paths.iter().map(|p| path_argument(p)));
    args
}

// ── backup outcome classification (restic exit codes) ────────────────────────

/// Max `BackupWarning`s kept per backup run (the uncapped total is still counted). A backup of
/// `/` as a normal user can produce tens of thousands of unreadable-file errors, and every one
/// would otherwise land in `backup_history.warnings_json`.
const WARNING_CAP: usize = 100;
/// Max chars kept of one warning's message; longer ones are truncated with an ellipsis.
const WARNING_MSG_MAX: usize = 500;
/// Max candidate paths `find_missing_sources` will `stat` (positional paths + list-file entries).
const MISSING_SOURCE_SCAN_CAP: usize = 10_000;

/// One thing restic reported while still completing the backup (an unreadable file), or a
/// source path that no longer exists. Serialized to the frontend and stored as JSON in
/// `backup_history.warnings_json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupWarning {
    pub item: String,
    pub message: String,
    /// True for a plan source path (or `--files-from` entry) that doesn't exist at all — a
    /// stronger condition than one unreadable file, and the one that suppresses retention.
    pub missing_source: bool,
}

/// Why retention won't follow a completed backup. `AppendOnly` wins over `MissingSource`: it
/// is permanent, while a missing source is transient ("runs after the next complete
/// backup"), so the transient explanation would be wrong for an append-only repo.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RetentionSkipReason {
    MissingSource,
    AppendOnly,
}

pub(crate) fn retention_skip_reason(missing_source_count: u64, append_only: bool) -> Option<RetentionSkipReason> {
    if append_only {
        Some(RetentionSkipReason::AppendOnly)
    } else if missing_source_count > 0 {
        Some(RetentionSkipReason::MissingSource)
    } else {
        None
    }
}

/// What a *completed* backup (restic exit 0 or 3) returns. `Err` is reserved for runs that
/// produced no usable snapshot.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupOutcome {
    pub snapshot_id: Option<String>,
    /// Total issues: unreadable files restic reported (uncapped) plus missing source paths.
    pub warning_count: u64,
    pub missing_source_count: u64,
    /// Capped detail list, missing sources first.
    pub warnings: Vec<BackupWarning>,
    /// Decided once, here: retention must not run after a backup that skipped a whole source
    /// path (its snapshot is missing data the older ones have, so `keep-*` would prune the
    /// complete ones). Unreadable *files* alone do not set this. The queue runner and the
    /// backup modal read this flag rather than re-deriving it.
    /// Also true, permanently, for an append-only repo (`retention_skip_reason`): the server
    /// would refuse the `forget`, so retention never runs there.
    pub retention_skipped: bool,
    /// Why `retention_skipped` is set, for the one place that explains it to the user.
    pub retention_skipped_reason: Option<RetentionSkipReason>,
    #[serde(skip)]
    pub summary_line: String,
}

/// How a finished `restic backup` process is treated.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum BackupExit {
    Success,
    /// Exit 3: the snapshot was saved but some source data couldn't be read.
    Warnings,
    /// `prefix` is a friendlier line placed *in front of* restic's own stderr (never replacing
    /// it — retry-on-"already locked" logic elsewhere matches on that text).
    Failure { prefix: Option<&'static str> },
}

/// Maps restic's documented exit codes. 10/11/12 were added in restic 0.17, this app's minimum.
/// Exit 3 only counts as completed when the summary carried a snapshot id — otherwise we'd log
/// a success with no snapshot. 130 (interrupt) and a signal kill (`None`) are plain failures
/// here; a genuine cancel is recognised by the caller's `cancelled` flag, not the code.
pub(crate) fn classify_backup_exit(code: Option<i32>, has_snapshot: bool) -> BackupExit {
    match code {
        Some(0) => BackupExit::Success,
        Some(3) if has_snapshot => BackupExit::Warnings,
        Some(3) => BackupExit::Failure {
            prefix: Some("restic reported an incomplete backup but no snapshot was recorded."),
        },
        Some(10) => BackupExit::Failure {
            prefix: Some("Repository not found. Check the repository path."),
        },
        Some(11) => BackupExit::Failure {
            prefix: Some(super::repo::LOCK_FAILURE_PREFIX),
        },
        Some(12) => BackupExit::Failure { prefix: Some("Wrong repository password.") },
        _ => BackupExit::Failure { prefix: None },
    }
}

/// `(item, message)` from a restic `error` JSON message, or `None` for any other line. Tolerant
/// of missing fields: a quirk in restic's format degrades to a plainer warning, never a panic.
pub(crate) fn backup_error_fields(v: &serde_json::Value) -> Option<(String, String)> {
    if v.get("message_type").and_then(|t| t.as_str()) != Some("error") {
        return None;
    }
    let item = v.get("item").and_then(|i| i.as_str()).unwrap_or("").to_string();
    let message = match v.get("error") {
        Some(e) => e
            .get("message")
            .and_then(|m| m.as_str())
            .map(str::to_string)
            .or_else(|| e.as_str().map(str::to_string)),
        None => None,
    }
    .unwrap_or_else(|| v.to_string());
    Some((item, message))
}

pub(crate) fn parse_backup_error_line(line: &str) -> Option<(String, String)> {
    let v = serde_json::from_str::<serde_json::Value>(line).ok()?;
    backup_error_fields(&v)
}

/// Collects restic's per-file errors: always counts, stores only the first `WARNING_CAP`.
#[derive(Debug, Default)]
pub(crate) struct WarningCollector {
    pub total: u64,
    pub entries: Vec<(String, String)>,
}

impl WarningCollector {
    pub fn push(&mut self, item: String, message: String) {
        self.total += 1;
        if self.entries.len() < WARNING_CAP {
            self.entries.push((item, truncate_chars(&message, WARNING_MSG_MAX)));
        }
    }
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max).collect();
    out.push('…');
    out
}

/// Entries of a `--files-from` list: trimmed, blanks and `#` comments skipped (restic's own
/// rules), plus anything containing a glob character, which restic expands and we can't `stat`.
pub(crate) fn files_from_entries(contents: &str) -> Vec<String> {
    contents
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#') && !l.contains(['*', '?', '[']))
        .map(str::to_string)
        .collect()
}

/// Comparison key for matching restic's reported `item` against one of our own paths: trimmed,
/// `\` → `/`, trailing `/` dropped (a lone root kept), lowercased on Windows.
pub(crate) fn normalize_source(p: &str, windows: bool) -> String {
    let mut s = p.trim().replace('\\', "/");
    while s.len() > 1 && s.ends_with('/') {
        s.pop();
    }
    if windows {
        s = s.to_lowercase();
    }
    s
}

/// Source paths (positional paths plus non-glob `--files-from` entries) that don't exist.
/// Only `NotFound` counts — a permission error is an ordinary warning. Deterministic across
/// OSes and restic versions, unlike matching restic's error text. Blocking `stat`s: call from
/// `spawn_blocking` only (a hung network mount can stall one indefinitely).
pub(crate) fn find_missing_sources(paths: &[String], files_from: &[String]) -> Vec<String> {
    // Positional paths are not trimmed: restic gets them as they are.
    let mut candidates: Vec<String> = paths
        .iter()
        .filter(|p| !p.trim().is_empty())
        .cloned()
        .collect();
    for file in files_from {
        // Best-effort: an unreadable list file fails the backup on its own, not here.
        if let Ok(contents) = std::fs::read_to_string(file.trim()) {
            candidates.extend(files_from_entries(&contents));
        }
        if candidates.len() >= MISSING_SOURCE_SCAN_CAP {
            break;
        }
    }
    candidates.truncate(MISSING_SOURCE_SCAN_CAP);
    let mut missing: Vec<String> = Vec::new();
    for p in candidates {
        let not_found = matches!(
            std::fs::symlink_metadata(&p),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound
        );
        if not_found && !missing.contains(&p) {
            missing.push(p);
        }
    }
    missing
}

/// Builds the final warning list for an exit-3 run: missing sources first (stronger wording),
/// then restic's own entries, dropping any whose `item` is a missing source we already report.
/// Returns `(list, warning_count, missing_source_count)`.
pub(crate) fn assemble_warnings(
    missing: &[String],
    restic: WarningCollector,
    windows: bool,
) -> (Vec<BackupWarning>, u64, u64) {
    let missing_keys: Vec<String> = missing.iter().map(|m| normalize_source(m, windows)).collect();
    let mut list: Vec<BackupWarning> = missing
        .iter()
        .take(WARNING_CAP)
        .map(|m| BackupWarning {
            item: m.clone(),
            message: "Source path not found".to_string(),
            missing_source: true,
        })
        .collect();
    let mut dropped: u64 = 0;
    for (item, message) in restic.entries {
        if missing_keys.contains(&normalize_source(&item, windows)) {
            dropped += 1;
            continue;
        }
        if list.len() < WARNING_CAP * 2 {
            list.push(BackupWarning { item, message, missing_source: false });
        }
    }
    let missing_count = missing.len() as u64;
    let warning_count = restic.total.saturating_sub(dropped) + missing_count;
    (list, warning_count, missing_count)
}

/// The outcome of a run that saved its snapshot (`Success` or `Warnings`). Blocking `stat`s:
/// call from `spawn_blocking` only.
pub(crate) fn completed_outcome(
    exit: &BackupExit,
    snapshot_id: Option<String>,
    summary_line: String,
    paths: &[String],
    files_from: &[String],
    restic_warns: WarningCollector,
    append_only: bool,
) -> BackupOutcome {
    // Checked on exit 0 too: restic before 0.19 exits 0 when a source is missing.
    // Stat after the run (not before): it can't misreport a path that was there when restic
    // read it.
    let missing = find_missing_sources(paths, files_from);
    let restic_warns = match exit {
        BackupExit::Warnings => restic_warns,
        _ => WarningCollector::default(),
    };
    let (warnings, warning_count, missing_source_count) =
        assemble_warnings(&missing, restic_warns, cfg!(target_os = "windows"));
    let reason = retention_skip_reason(missing_source_count, append_only);
    BackupOutcome {
        snapshot_id,
        warning_count,
        missing_source_count,
        warnings,
        retention_skipped: reason.is_some(),
        retention_skipped_reason: reason,
        summary_line,
    }
}

/// `snapshot_id` from a restic `summary` line, if present and non-empty.
pub(crate) fn summary_snapshot_id(summary_line: Option<&str>) -> Option<String> {
    let v = serde_json::from_str::<serde_json::Value>(summary_line?).ok()?;
    v.get("snapshot_id")
        .and_then(|s| s.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Records a run that was cancelled while still waiting in the backup queue (app locked or
/// quit), so it shows in Logs instead of just never happening.
pub(crate) fn log_cancelled_before_start(app: &tauri::AppHandle, db: &AppDb, repo_id: &str, plan_id: &str) {
    let _ = db.log_backup(
        &new_operation_id(), repo_id, Some(plan_id), None, unix_now(), 0.0, 0, 0, 0,
        Some(CANCELLED_BACKUP_ERROR), None,
    );
    let _ = app.emit("backup:history-updated", ());
}

fn unix_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// A backup refused before restic ever ran: reported through the same task-bus, history,
/// notification and webhook path as a restic-level failure, so it is never silent.
fn fail_before_start(
    app: &tauri::AppHandle,
    db: &AppDb,
    task_ctx: OperationCtx<tauri::AppHandle>,
    repo_id: &str,
    plan_id: Option<&str>,
    error: String,
) -> String {
    task_ctx.failed(error.clone());
    let started_at = unix_now();
    let _ = db.log_backup(
        &new_operation_id(), repo_id, plan_id, None, started_at, 0.0, 0, 0, 0, Some(error.as_str()), None,
    );
    let _ = app.emit("backup:history-updated", ());
    super::notify::notify(app, db, super::notify::NotifyCategory::Failures, "Backup failed", &error);
    // The repo's *name*, never its path — see the note in execute_backup.
    let repo_display = db.get_repo_name(repo_id).unwrap_or_else(|_| repo_id.to_string());
    super::webhook::fire_webhooks(db, plan_id, super::webhook::WebhookEvent {
        stage: super::cache::WebhookStage::Failed,
        repo_name: &repo_display,
        duration_secs: Some(0.0),
        files_new: None,
        files_changed: None,
        bytes_added: None,
        snapshot_id: None,
        error: Some(&error),
        started_at: Some(started_at),
        warning_count: None,
        missing_source_count: None,
    });
    error
}

/// Runs one `restic backup`. Only the backup queue's runner calls this, which is what keeps
/// backups to one at a time; `control` and `task_ctx` belong to this run alone.
#[allow(clippy::too_many_arguments)]
pub async fn execute_backup(
    app: &tauri::AppHandle,
    db: &AppDb,
    master_key: &MasterKey,
    control: &RunControl,
    repo_locks: &RepoLocks,
    repo_id: &str,
    plan_id: Option<&str>,
    paths: Vec<String>,
    tags: Vec<String>,
    opts: BackupOptions,
    task_ctx: OperationCtx<tauri::AppHandle>,
) -> Result<BackupOutcome, String> {
    let repo = match master_key.get().and_then(|key| db.get_full_repo(repo_id, &key)) {
        Ok(repo) => repo,
        Err(e) => return Err(fail_before_start(app, db, task_ctx, repo_id, plan_id, e)),
    };
    if let Err(e) = super::repo::ensure_writable(&repo) {
        return Err(fail_before_start(app, db, task_ctx, repo_id, plan_id, e));
    }
    let task_progress = task_ctx.progress_emitter();

    // Deliberately the repo's *name*, not `repo.path` — a REST repo's path can carry inline
    // userinfo credentials (`rest:https://user:PASS@host/repo`), which must never land in an
    // OS notification or webhook payload. Falls back to repo_id (opaque, never secret) if
    // the lookup fails.
    let repo_display = db.get_repo_name(repo_id).unwrap_or_else(|_| repo_id.to_string());

    // Computed before the Started webhook below so every fire site and history row shares one
    // backup-start timestamp — including the started event itself, where `{startedAt}` is
    // otherwise always 0.
    let started_at = unix_now();

    let restic_path = super::get_restic_path(db);
    let compression = db.get_setting("compression", "auto").unwrap_or_else(|_| "auto".to_string());

    super::notify::notify(app, db, super::notify::NotifyCategory::Started, "Backup started", &repo_display);
    super::webhook::fire_webhooks(db, plan_id, super::webhook::WebhookEvent {
        stage: super::cache::WebhookStage::Started,
        repo_name: &repo_display,
        duration_secs: None,
        files_new: None,
        files_changed: None,
        bytes_added: None,
        snapshot_id: None,
        error: None,
        started_at: Some(started_at),
        warning_count: None,
        missing_source_count: None,
    });

    let args = build_backup_args(&tags, &paths, &opts);

    // Touch each path so macOS TCC prompts appear upfront, attributed to
    // "Resty Desktop", before restic is spawned. Child processes inherit the
    // grants so restic won't re-trigger them. Not needed on other platforms.
    // List/exclude files are read by restic too, so touch them as well.
    #[cfg(target_os = "macos")]
    for path in paths
        .iter()
        .chain(opts.files_from.iter())
        .chain(opts.exclude_files.iter().map(|f| &f.path))
    {
        let _ = std::fs::metadata(path.trim());
    }

    let started = std::time::Instant::now();

    // Clone the whole repo (not path/password field-by-field) so backend credentials
    // ride along automatically — see repo::unlock_quietly's doc comment for why a
    // hand-rebuilt FullRepository literal is the wrong pattern here.
    let repo_for_spawn = repo.clone();
    let repo_for_unlock = repo.clone();
    let restic_path_inner = restic_path.clone();
    let restic_path_for_unlock = restic_path.clone();
    let compression_inner = compression.clone();
    let paths_inner = paths.clone();
    let files_from_inner = opts.files_from.clone();
    let task_progress_inner = task_progress.clone();

    // `backup` takes restic's shared lock — register as a reader so an exclusive
    // op (forget/prune/tag) on this repo knows to wait for us. Held across the
    // spawn_blocking below so it stays claimed for the whole child-process
    // lifetime, not just this setup.
    let _rg = repo_locks.read(&repo.path);

    // Never reset here: a Stop that arrived before this point must still stop the run.
    let child_arc = std::sync::Arc::clone(&control.child);
    let cancelled_arc = std::sync::Arc::clone(&control.cancelled);

    let result: Result<BackupOutcome, String> = tauri::async_runtime::spawn_blocking(move || {
        use std::io::{BufRead, BufReader};
        use std::process::Stdio;

        // One stale-lock unlock + one re-run if restic reports the repo locked (issue #43) —
        // see `lock_retry_step`. Every other exit leaves via `return`, so this loops at most
        // twice. The "started" notification/webhook already fired once, before this closure.
        let mut lock_retries = 0u32;
        loop {
            let mut cmd = std::process::Command::new(&restic_path_inner);
            cmd.args(&args)
                .env("RESTIC_REPOSITORY", &repo_for_spawn.path)
                .env("RESTIC_COMPRESSION", &compression_inner)
                // With --json, restic otherwise writes ~60 status lines a second, and each one
                // re-renders every useActivity() consumer. Only progress lines are throttled;
                // summary and error lines are unaffected.
                .env("RESTIC_PROGRESS_FPS", "2");
            // ensure_writable above already refuses a read-only repo before this closure is
            // ever built, so plain apply_repo_password (no --no-lock) is correct here.
            super::repo::apply_backend_env(&mut cmd, &repo_for_spawn.credentials);
            super::repo::apply_repo_password(&mut cmd, &repo_for_spawn.password);
            super::repo::apply_tls_flags(&mut cmd, &repo_for_spawn);
            if cancelled_arc.load(std::sync::atomic::Ordering::SeqCst) {
                return Err("cancelled".to_string());
            }
            let mut child = cmd
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .no_console()
                .augment_path()
                .spawn()
                .map_err(|e| super::restic_spawn_error(&restic_path_inner, &e))?;

            let stderr = child.stderr.take().ok_or("failed to capture restic stderr")?;
            // Read line by line (lossy UTF-8, so an odd byte can't discard the whole capture) while
            // rebuilding the identical raw stderr text failure messages use; JSON `error` lines
            // are also parsed in case restic reports per-file errors on this stream.
            let stderr_thread = std::thread::spawn(move || {
                let mut raw = String::new();
                let mut warns = WarningCollector::default();
                let mut reader = BufReader::new(stderr);
                let mut buf: Vec<u8> = Vec::new();
                loop {
                    buf.clear();
                    match reader.read_until(b'\n', &mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            let line = String::from_utf8_lossy(&buf);
                            if let Some((item, message)) = parse_backup_error_line(line.trim()) {
                                warns.push(item, message);
                            }
                            raw.push_str(&line);
                        }
                    }
                }
                (raw, warns)
            });

            let stdout = child.stdout.take().ok_or("failed to capture restic stdout")?;

            // Store child so cancel_backup can reach it. A Stop between the check above and this
            // store found no child to kill, so look at the flag again.
            {
                let mut slot = child_arc.lock().map_err(|e| e.to_string())?;
                let child = slot.insert(child);
                if cancelled_arc.load(std::sync::atomic::Ordering::SeqCst) {
                    let _ = child.kill();
                }
            }

            let reader = BufReader::new(stdout);
            let mut summary_line: Option<String> = None;
            let mut stdout_warns = WarningCollector::default();

            // Drain to EOF unconditionally, even after a cancel is requested — the killed
            // process closes stdout quickly on its own, and breaking early here risks missing
            // the trailing `summary` line if the process happens to finish successfully in the
            // same instant Stop is clicked (the reordered check below then needs summary_line
            // to be complete for the success case, exactly like copy_snapshot/mirror_repo drain
            // unconditionally).
            for line in reader.lines() {
                let line = line.map_err(|e| e.to_string())?;
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                    match v["message_type"].as_str() {
                        Some("status") => {
                            task_progress_inner.emit(TaskProgress {
                                percent_done: Some(v["percent_done"].as_f64().unwrap_or(0.0).clamp(0.0, 1.0)),
                                items_done: Some(v["files_done"].as_u64().unwrap_or(0)),
                                items_total: Some(v["total_files"].as_u64().unwrap_or(0)),
                                bytes_done: Some(v["bytes_done"].as_u64().unwrap_or(0)),
                                bytes_total: Some(v["total_bytes"].as_u64().unwrap_or(0)),
                                label: None,
                                seconds_elapsed: Some(v["seconds_elapsed"].as_u64().unwrap_or(0)),
                                seconds_remaining: v["seconds_remaining"].as_u64(),
                                current_files: Some(
                                    v["current_files"]
                                        .as_array()
                                        .map(|a| a.iter().filter_map(|f| f.as_str().map(str::to_string)).collect())
                                        .unwrap_or_default(),
                                ),
                                repo_id: None,
                            });
                        }
                        Some("summary") => summary_line = Some(line),
                        Some("error") => {
                            if let Some((item, message)) = backup_error_fields(&v) {
                                stdout_warns.push(item, message);
                            }
                        }
                        _ => {}
                    }
                }
            }

            let status = match child_arc.lock().map_err(|e| e.to_string())?.take() {
                Some(mut c) => c.wait().map_err(|e| e.to_string())?,
                None => return Err("cancelled".to_string()),
            };
            let (stderr_str, stderr_warns) = stderr_thread.join().unwrap_or_default();

            let snapshot_id = summary_snapshot_id(summary_line.as_deref());
            let exit = classify_backup_exit(status.code(), snapshot_id.is_some());

            // A completed exit (0, or 3 with a saved snapshot) always wins, even if `cancelled` got
            // set in a race (e.g. Stop clicked just as restic finished) — the backup genuinely
            // completed and must not be reported as cancelled (which would also discard a valid
            // summary_line).
            if !matches!(exit, BackupExit::Failure { .. }) {
                // Prefer the structured stdout stream; stderr is the fallback, never summed
                // with it (restic reports each error once, so summing could only double-count).
                let restic_warns = if stdout_warns.total > 0 { stdout_warns } else { stderr_warns };
                return Ok(completed_outcome(
                    &exit,
                    snapshot_id,
                    summary_line.unwrap_or_default(),
                    &paths_inner,
                    &files_from_inner,
                    restic_warns,
                    repo_for_spawn.append_only,
                ));
            }

            if cancelled_arc.load(std::sync::atomic::Ordering::SeqCst) {
                return Err("cancelled".to_string());
            }

            // Exit 11 only (restic >= 0.17, this app's minimum): matching stderr text could re-run an
            // hour-long backup that failed late for an unrelated reason.
            let is_lock = status.code() == Some(11);
            if lock_retry_step(lock_retries, is_lock, 1) == LockRetry::UnlockStaleThenRetry {
                lock_retries += 1;
                // `ensure_writable` already refused a read-only repo above, so this never runs
                // against one.
                unlock_quietly(&repo_for_spawn, &restic_path_inner);
                // A Stop during the unlock can't reach a child (none is running between
                // attempts) — it only sets the flag, so check it before re-spawning.
                if cancelled_arc.load(std::sync::atomic::Ordering::SeqCst) {
                    return Err("cancelled".to_string());
                }
                continue;
            }

            let msg = stderr_str.trim();
            let base = if msg.is_empty() { "restic backup failed".to_string() } else { msg.to_string() };
            let base = super::backends::append_rest_hint(&repo_for_spawn.path, repo_for_spawn.insecure_tls, base);
            let base = match exit {
                BackupExit::Failure { prefix: Some(p) } => format!("{p}\n\n{base}"),
                _ => base,
            };
            #[cfg(target_os = "macos")]
            if base.to_lowercase().contains("permission denied") || base.to_lowercase().contains("operation not permitted") {
                return Err(format!("{base}\n\nSome paths require Full Disk Access. Go to System Settings → Privacy & Security → Full Disk Access and add Resty Desktop."));
            }
            return Err(base);
        }
    })
    .await
    .map_err(|e| e.to_string())?;

    // Mirrors the "successful exit always wins over a raced cancel" rule just
    // below: report `Finished` even if `cancelled` got set in the same race.
    match &result {
        Ok(o) => task_ctx.finished_backup(o.retention_skipped),
        Err(_) if control.cancelled.load(std::sync::atomic::Ordering::SeqCst) => task_ctx.cancelled(),
        Err(e) => task_ctx.failed(e.clone()),
    }

    // Only unlock on a genuine cancel-kill: since a raced success now wins over the
    // cancelled flag (see the reordering above), `cancelled` can be true even when
    // `result` is `Ok` — that repo was never left locked, so skip the needless unlock.
    if result.is_err() && control.cancelled.load(std::sync::atomic::Ordering::SeqCst) {
        // Deliberately fire-and-forget: unlock is a best-effort cleanup, not something
        // the caller needs to await (see the "restic unlock calls are exempt" note in
        // CLAUDE.md's Concurrency section).
        #[allow(clippy::let_underscore_future)]
        let _ = tauri::async_runtime::spawn_blocking(move || {
            super::repo::unlock_quietly(&repo_for_unlock, &restic_path_for_unlock);
        });
    }

    let duration = started.elapsed().as_secs_f64();

    use rand::Rng;
    let history_id: String = rand::thread_rng()
        .sample_iter(&rand::distributions::Alphanumeric)
        .take(16)
        .map(char::from)
        .collect();

    match result {
        Ok(ref outcome) => {
            // Stats cache is intentionally left alone here — it only refreshes via the
            // manual Refresh button/Refresh All now (see repo.rs's refresh_repo_stats).
            let summary = outcome
                .summary_line
                .lines()
                .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
                .find(|v| v.get("message_type").and_then(|t| t.as_str()) == Some("summary"));

            let snapshot_id = summary.as_ref()
                .and_then(|v| v["snapshot_id"].as_str().map(str::to_string));
            let files_new = summary.as_ref().and_then(|v| v["files_new"].as_u64()).unwrap_or(0);
            let files_changed = summary.as_ref().and_then(|v| v["files_changed"].as_u64()).unwrap_or(0);
            let bytes_added = summary.as_ref().and_then(|v| v["data_added"].as_u64()).unwrap_or(0);

            if let Some(ref id) = snapshot_id {
                // A failed re-fetch leaves the cache exactly as it was — one tick or one
                // manual refresh stale, never wiped. See docs/decisions.md.
                if let Ok(new_json) = run_restic_blocking(
                    repo.clone(),
                    vec!["snapshots".into(), "--json".into(), id.clone()],
                    restic_path.clone(),
                )
                .await
                {
                    let _ = db.append_snapshots(repo_id, &new_json);
                }
            }

            let has_warnings = outcome.warning_count > 0 || outcome.missing_source_count > 0;
            let history_warnings = has_warnings.then(|| super::cache::HistoryWarnings {
                count: outcome.warning_count,
                missing_count: outcome.missing_source_count,
                list: &outcome.warnings,
            });
            let _ = db.log_backup(
                &history_id, repo_id, plan_id, snapshot_id.as_deref(),
                started_at, duration, files_new, files_changed, bytes_added, None,
                history_warnings.as_ref(),
            );
            // Fires for every backup (manual or scheduled) — the Activity panel's Recent
            // Logs section and BackupPlansPage's "Last run" line listen for this to refresh.
            let _ = app.emit("backup:history-updated", ());

            if has_warnings {
                let first_missing = outcome.warnings.iter().find(|w| w.missing_source).map(|w| w.item.as_str());
                let (title, body) = super::notify::warning_message(
                    outcome.warning_count,
                    outcome.missing_source_count,
                    first_missing,
                );
                super::notify::notify(app, db, super::notify::NotifyCategory::Warnings, title, &body);
            } else {
                let category = super::notify::classify_success(files_new, files_changed);
                let body = format!("{} new, {} changed · {:.1}s", files_new, files_changed, duration);
                super::notify::notify(app, db, category, "Backup completed", &body);
            }
            // Webhooks fire for BOTH success variants — a "completed" trigger is not
            // split into changed/unchanged like the OS notification categories are.
            super::webhook::fire_webhooks(db, plan_id, super::webhook::WebhookEvent {
                stage: super::cache::WebhookStage::Completed,
                repo_name: &repo_display,
                duration_secs: Some(duration),
                files_new: Some(files_new),
                files_changed: Some(files_changed),
                bytes_added: Some(bytes_added),
                snapshot_id: snapshot_id.as_deref(),
                error: None,
                started_at: Some(started_at),
                warning_count: (outcome.warning_count > 0).then_some(outcome.warning_count),
                missing_source_count: (outcome.missing_source_count > 0).then_some(outcome.missing_source_count),
            });

            Ok(outcome.clone())
        }
        Err(ref err) => {
            // A genuine cancellation is not a failure — log/notify it distinctly instead of
            // the raw internal "cancelled" control-flow string, which would otherwise always
            // log/notify as "Backup failed" regardless of was_cancelled.
            let was_cancelled = control.cancelled.load(std::sync::atomic::Ordering::SeqCst);
            let log_error = if was_cancelled { CANCELLED_BACKUP_ERROR.to_string() } else { err.clone() };
            let _ = db.log_backup(
                &history_id, repo_id, plan_id, None,
                started_at, duration, 0, 0, 0, Some(log_error.as_str()), None,
            );
            let _ = app.emit("backup:history-updated", ());

            if was_cancelled {
                super::notify::notify(
                    app, db, super::notify::NotifyCategory::Failures,
                    "Backup cancelled", "The backup was cancelled before it finished.",
                );
            } else {
                super::notify::notify(app, db, super::notify::NotifyCategory::Failures, "Backup failed", err);
                // A user-initiated cancellation is not a failure — no webhook for it
                // (the was_cancelled branch above deliberately fires none).
                super::webhook::fire_webhooks(db, plan_id, super::webhook::WebhookEvent {
                    stage: super::cache::WebhookStage::Failed,
                    repo_name: &repo_display,
                    duration_secs: Some(duration),
                    files_new: None,
                    files_changed: None,
                    bytes_added: None,
                    snapshot_id: None,
                    error: Some(err),
                    started_at: Some(started_at),
                    warning_count: None,
                    missing_source_count: None,
                });
            }

            Err(err.clone())
        }
    }
}

/// Queues a plan's backup and returns the run's `operationId` straight away. A plan that is
/// already waiting or transferring returns that run's id instead (see
/// `QueueState::enqueue_manual`).
// `(async)`: a plain sync command runs on the main thread, and this one waits on the AppDb mutex.
#[tauri::command(async)]
pub fn run_backup(
    app: tauri::AppHandle,
    db: State<'_, AppDb>,
    master_key: State<'_, MasterKey>,
    queue: State<'_, BackupQueue>,
    plan_id: String,
) -> Result<String, String> {
    master_key.get()?;
    let plan = db
        .get_plans_for_ids(&[plan_id])?
        .pop()
        .ok_or("Backup plan not found")?;
    let info = RunInfo::new(&plan, TaskOrigin::Manual, None);
    let operation_id = queue.lock().enqueue_manual(info, pending_ctx(&app));
    queue.publish(&app);
    queue.wake.notify_one();
    Ok(operation_id)
}

/// Removes a waiting run, or stops the running one. During retention this only abandons a wait
/// for the repository; a `forget` already running is never killed.
#[tauri::command(async)]
pub fn cancel_backup(app: tauri::AppHandle, queue: State<'_, BackupQueue>, operation_id: String) {
    let hit = queue.lock().cancel(&operation_id);
    match hit {
        Cancelled::Queued(entry) => {
            entry.ctx.cancelled();
            let _ = app.emit(RUN_FINISHED_EVENT, RunResult::cancelled(&entry.info));
        }
        Cancelled::Running(control) => {
            emit_cancelling(&app, &control.current_task);
            control.cancelled.store(true, std::sync::atomic::Ordering::SeqCst);
            if let Ok(mut guard) = control.child.lock() {
                if let Some(child) = guard.as_mut() {
                    let _ = child.kill();
                }
            }
        }
        Cancelled::NotFound => {}
    }
    queue.publish(&app);
}

#[tauri::command]
pub fn get_backup_queue(queue: State<'_, BackupQueue>) -> QueueSnapshot {
    queue.lock().snapshot()
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn copy_snapshot(
    app: tauri::AppHandle,
    db: State<'_, AppDb>,
    master_key: State<'_, MasterKey>,
    copy_handle: State<'_, CopyHandle>,
    repo_locks: State<'_, RepoLocks>,
    src_repo_id: String,
    dest_repo_id: String,
    snapshot_id: String,
) -> Result<(), String> {
    validate_snapshot_id(&snapshot_id)?;

    use std::sync::atomic::{AtomicBool, Ordering};

    // Serialize copies: only one may run at a time — this handle previously had no busy
    // guard, so a second concurrent copy could clobber the first run's child/cancelled state.
    if copy_handle
        .busy
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("A copy is already in progress".to_string());
    }
    struct BusyGuard<'a>(&'a AtomicBool);
    impl Drop for BusyGuard<'_> {
        fn drop(&mut self) {
            self.0.store(false, Ordering::SeqCst);
        }
    }
    let _busy = BusyGuard(&copy_handle.busy);

    let key = master_key.get()?;
    let src_repo = db.get_full_repo(&src_repo_id, &key)?;
    let dest_repo = db.get_full_repo(&dest_repo_id, &key)?;
    let restic_path = super::get_restic_path(&db);

    // `repoId` is the destination (where data lands / cache is evicted below);
    // the source repo isn't separately representable in the single-repoId envelope.
    let task_ctx = OperationCtx::new(
        app,
        TaskKind::Copy,
        dest_repo_id.clone(),
        Some(snapshot_id.clone()),
        TaskOrigin::Manual,
        Some(copy_handle.current_task.clone()),
    );
    // A read-only repo may be a copy *source* (restic honors --no-lock on --from-repo —
    // see apply_from_repo_flags), but never a *destination*. Created after task_ctx so
    // the rejection is still reported through the task bus.
    if let Err(e) = super::repo::ensure_writable(&dest_repo) {
        task_ctx.failed(e.clone());
        return Err(e);
    }
    // Backend credentials are process-wide env, and restic has no --from- counterpart
    // for them (unlike the password) — so a conflicting value for the same key between
    // src and dest can't be represented in one restic process. Checked before spawning,
    // and before either repo takes a RepoLocks guard, so a doomed copy never holds one.
    if let Err(e) = super::repo::merge_credentials(&dest_repo.credentials, &src_repo.credentials)
        .and_then(|_| super::repo::check_tls_compat(&dest_repo, &src_repo))
    {
        task_ctx.failed(e.clone());
        return Err(e);
    }

    copy_handle.cancelled.store(false, std::sync::atomic::Ordering::SeqCst);
    let child_arc = std::sync::Arc::clone(&copy_handle.child);
    let cancelled_arc = std::sync::Arc::clone(&copy_handle.cancelled);

    // Clone whole repos (not field-by-field) so backend credentials ride along into the
    // post-cancel unlock — see repo::unlock_quietly's doc comment.
    let src_read_only_for_unlock = src_repo.read_only;
    let src_repo_for_unlock = src_repo.clone();
    let dest_repo_for_unlock = dest_repo.clone();
    let restic_path_for_unlock = restic_path.clone();
    // Also clone for a post-success re-fetch (below) — dest_repo/restic_path are moved
    // wholesale into the spawn_blocking closure just below, so these have to be taken first.
    let dest_repo_for_refresh = dest_repo.clone();
    let restic_path_for_refresh = restic_path.clone();

    // `copy` reads from src and writes new blobs into dest, both under restic's shared
    // lock — register as a reader on both so an exclusive op (forget/prune/tag) on
    // either repo knows to wait for us. Held across the spawn_blocking below.
    let _src_rg = repo_locks.read(&src_repo.path);
    let _dst_rg = repo_locks.read(&dest_repo.path);

    let result: Result<(), String> = tauri::async_runtime::spawn_blocking(move || {
        use std::io::{BufRead, BufReader, Read};
        use std::process::Stdio;

        let mut cmd = std::process::Command::new(&restic_path);
        cmd.args(["copy", &snapshot_id])
            .env("RESTIC_REPOSITORY", &dest_repo.path)
            .env("RESTIC_FROM_REPOSITORY", &src_repo.path);
        // ensure_writable above already refused a read-only dest, so plain
        // apply_repo_password is correct for it; the source may be read-only.
        // merge_credentials above already confirmed dest's and src's credentials don't
        // conflict on a shared key, so applying both independently here is safe.
        super::repo::apply_backend_env(&mut cmd, &dest_repo.credentials);
        super::repo::apply_repo_password(&mut cmd, &dest_repo.password);
        super::repo::apply_tls_flags(&mut cmd, &dest_repo);
        super::repo::apply_from_repo_flags(&mut cmd, &src_repo);
        let mut child = cmd
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .no_console()
            .augment_path()
            .spawn()
            .map_err(|e| super::restic_spawn_error(&restic_path, &e))?;

        let stderr = child.stderr.take().ok_or("failed to capture restic stderr")?;
        let stdout = child.stdout.take().ok_or("failed to capture restic stdout")?;

        let stderr_thread = std::thread::spawn(move || {
            let mut s = String::new();
            BufReader::new(stderr).read_to_string(&mut s).ok();
            s
        });

        // Store child so cancel_copy can reach it.
        *child_arc.lock().map_err(|e| e.to_string())? = Some(child);

        // Drain stdout so the process isn't blocked on a full pipe buffer.
        for _ in BufReader::new(stdout).lines() {}

        // stdout exhausted (process ended or was killed); take child back to call wait().
        let status = match child_arc.lock().map_err(|e| e.to_string())?.take() {
            Some(mut c) => c.wait().map_err(|e| e.to_string())?,
            None => return Err("cancelled".to_string()),
        };

        let stderr_str = stderr_thread.join().unwrap_or_default();

        // A successful exit always wins, even if `cancelled` got set in a race (e.g. Stop
        // clicked just as restic finished) — the copy genuinely completed and must not be
        // reported as cancelled.
        if status.success() {
            return Ok(());
        }

        if cancelled_arc.load(std::sync::atomic::Ordering::SeqCst) {
            return Err("cancelled".to_string());
        }

        let msg = stderr_str.trim();
        Err(if msg.is_empty() { "restic copy failed".to_string() } else { msg.to_string() })
    })
    .await
    .map_err(|e| e.to_string())?;

    match &result {
        Ok(_) => task_ctx.finished(),
        Err(_) if copy_handle.cancelled.load(std::sync::atomic::Ordering::SeqCst) => task_ctx.cancelled(),
        Err(e) => task_ctx.failed(e.clone()),
    }

    if result.is_ok() {
        // Fetch the destination's real snapshot list rather than wiping the cache and
        // waiting on the next tick — see docs/decisions.md. A failed re-fetch leaves the
        // cache exactly as it was.
        if let Ok(json) = super::repo::run_restic_blocking(
            dest_repo_for_refresh,
            vec!["snapshots".to_string(), "--json".to_string()],
            restic_path_for_refresh,
        )
        .await
        {
            let _ = db.set_snapshots(&dest_repo_id, &json);
        }
    } else if copy_handle.cancelled.load(std::sync::atomic::Ordering::SeqCst) {
        // The process was killed via SIGKILL and left stale locks on both repos.
        // spawn_blocking already called wait(), so the PIDs are gone — unlock is safe now.
        // The dest is never read-only (ensure_writable above), but the source might be —
        // it was opened with --no-lock and so was never locked; skip its unlock.
        let _ = tauri::async_runtime::spawn_blocking(move || {
            if !src_read_only_for_unlock {
                super::repo::unlock_quietly(&src_repo_for_unlock, &restic_path_for_unlock);
            }
            super::repo::unlock_quietly(&dest_repo_for_unlock, &restic_path_for_unlock);
        })
        .await;
    }
    result
}

#[tauri::command]
pub async fn cancel_copy(app: tauri::AppHandle, copy_handle: State<'_, CopyHandle>) -> Result<(), String> {
    emit_cancelling(&app, &copy_handle.current_task);
    copy_handle.cancelled.store(true, std::sync::atomic::Ordering::SeqCst);
    // Best-effort, matching cancel_backup: by this point `cancelled` is already set and
    // `emit_cancelling` has already fired, so the operation is genuinely cancelling regardless
    // of what happens here. A poisoned lock or a kill() on an already-reaped child would
    // otherwise surface as an `Err` to the frontend at exactly the moment the cancel is
    // succeeding.
    if let Ok(mut guard) = copy_handle.child.lock() {
        if let Some(ref mut child) = *guard {
            let _ = child.kill();
        }
    }
    Ok(())
}

/// Queues a mirror run and returns immediately with its `operationId` — the run itself
/// (waiting its turn, then copying) happens in a detached `spawn`ed task, the same
/// fire-and-forget shape as `index_snapshots_batch` (browse.rs). The frontend uses the
/// returned id to correlate every subsequent `task` event and to target `cancel_mirror`
/// precisely, rather than by `repoId` — the envelope's `repoId` is the *destination*, and
/// this command deliberately allows multiple mirrors into the same destination from
/// different sources (or the same source into different destinations) to be queued at
/// once, so `repoId` alone can't tell two such runs apart (see this module's design notes
/// in CLAUDE.md's Operation Event Bus section).
///
/// Only an exact `(src_repo_id, dest_repo_id)` repeat — one already queued or running — is
/// rejected with `MIRROR_ALREADY_ACTIVE_ERROR`; a different source or a different
/// destination queues normally. The check and the registration happen under one
/// `mirrors` lock acquisition, so there's no window between "checked" and "registered"
/// where two identical requests could both slip through (tighter than
/// `index_snapshots_batch`'s analogous check, which tolerates that narrow race as
/// acceptable for human-paced clicks).
#[tauri::command]
pub async fn mirror_repo(
    app: tauri::AppHandle,
    db: State<'_, AppDb>,
    master_key: State<'_, MasterKey>,
    mirror_handle: State<'_, MirrorHandle>,
    src_repo_id: String,
    dest_repo_id: String,
) -> Result<String, String> {
    use std::sync::atomic::Ordering;

    let key = master_key.get()?;
    let src_repo = db.get_full_repo(&src_repo_id, &key)?;
    let dest_repo = db.get_full_repo(&dest_repo_id, &key)?;
    // A read-only repo may be a mirror *source* (restic honors --no-lock on --from-repo —
    // see apply_from_repo_flags), but never a *destination*.
    super::repo::ensure_writable(&dest_repo)?;
    // Checked before this run is queued/registered (see the mirror_credentials pre-flight
    // in copy_snapshot for the same reasoning) — a doomed mirror must not occupy
    // MirrorHandle::turn's FIFO lane or leave a `mirrors` entry that later needs
    // deregistering.
    super::repo::merge_credentials(&dest_repo.credentials, &src_repo.credentials)?;
    super::repo::check_tls_compat(&dest_repo, &src_repo)?;
    let restic_path = super::get_restic_path(&db);

    let operation_id = new_operation_id();
    let entry = MirrorEntry {
        cancel: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        task_slot: new_task_slot(),
        cancel_notify: std::sync::Arc::new(tokio::sync::Notify::new()),
        started: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        child: std::sync::Arc::new(std::sync::Mutex::new(None)),
        src_id: src_repo_id.clone(),
        dest_id: dest_repo_id.clone(),
    };

    {
        let mut map = mirror_handle.mirrors.lock().map_err(|e| e.to_string())?;
        if map.values().any(|e| mirror_pair_matches(e, &src_repo_id, &dest_repo_id)) {
            return Err(MIRROR_ALREADY_ACTIVE_ERROR.to_string());
        }
        map.insert(operation_id.clone(), entry.clone());
    }

    // Stash whole repos (not path/password field-by-field) so the task can run
    // `restic unlock` after a cancel-kill with backend credentials intact, and so it
    // doesn't need to re-resolve the master key (which may since have locked) or
    // re-fetch from `db` after the outer command has already returned.
    let src_read_only_for_unlock = src_repo.read_only;
    let src_repo_for_unlock = src_repo.clone();
    let dest_repo_for_unlock = dest_repo.clone();
    let restic_path_for_unlock = restic_path.clone();

    let registry = std::sync::Arc::clone(&mirror_handle.mirrors);
    let turn = std::sync::Arc::clone(&mirror_handle.turn);
    let op_id_for_task = operation_id.clone();
    let app_for_task = app.clone();

    tauri::async_runtime::spawn(async move {
        // Removes this run's entry from `mirrors` on every exit path below (including the
        // early `return` in the cancelled-while-queued branch), mirroring
        // `BatchDeregisterGuard` — see its doc comment.
        let _dereg = MirrorDeregisterGuard { registry, operation_id: op_id_for_task.clone() };

        let task_ctx = OperationCtx::new_pending_with_id(
            app_for_task.clone(),
            TaskKind::Mirror,
            dest_repo_id.clone(),
            None,
            TaskOrigin::Manual,
            Some(entry.task_slot.clone()),
            op_id_for_task,
        );

        // Wait for this run's turn so only one mirror ever has a live child at once (see
        // MirrorHandle::turn's doc comment). Cancellable while queued: a run parked here
        // (already registered above, so its Stop button works) bails the moment
        // cancel_mirror fires cancel_notify, instead of waiting for the run ahead of it to
        // finish. `biased` + `notify_one`'s stored-permit semantics make this race-free even
        // if cancel arrives before this select! starts polling — same reasoning as
        // index_snapshots_batch's identical pattern (browse.rs).
        let _turn = tokio::select! {
            biased;
            _ = entry.cancel_notify.notified() => {
                task_ctx.cancelled();
                return;
            }
            permit = turn.lock() => permit,
        };
        // Won the turn — this run is now actually executing. Promotes it from the Activity
        // panel's "Up Next" area into Active Tasks.
        task_ctx.activate();
        entry.started.store(true, Ordering::SeqCst);

        // Acquired here (inside the task), not in the outer command — the command already
        // returned once this run was queued, so a guard taken in the outer scope would have
        // dropped before the copy ever ran. `ReadGuard` owns an `Arc` internally (see
        // repo_locks.rs), so it's safe to hold across this whole async block.
        let repo_locks = app_for_task.state::<RepoLocks>();
        let _src_rg = repo_locks.read(&src_repo.path);
        let _dst_rg = repo_locks.read(&dest_repo.path);

        let child_arc = std::sync::Arc::clone(&entry.child);
        let cancel_arc = std::sync::Arc::clone(&entry.cancel);
        let src_repo_inner = src_repo.clone();
        let dest_repo_inner = dest_repo.clone();
        let restic_path_inner = restic_path.clone();

        let result: Result<(), String> = tauri::async_runtime::spawn_blocking(move || {
            use std::io::{BufRead, BufReader, Read};
            use std::process::Stdio;

            let mut cmd = std::process::Command::new(&restic_path_inner);
            cmd.args(["copy"])
                .env("RESTIC_REPOSITORY", &dest_repo_inner.path)
                .env("RESTIC_FROM_REPOSITORY", &src_repo_inner.path);
            // ensure_writable above already refused a read-only dest, so plain
            // apply_repo_password is correct for it; the source may be read-only.
            // merge_credentials above already confirmed dest's and src's credentials
            // don't conflict on a shared key, so applying both independently is safe.
            super::repo::apply_backend_env(&mut cmd, &dest_repo_inner.credentials);
            super::repo::apply_repo_password(&mut cmd, &dest_repo_inner.password);
            super::repo::apply_tls_flags(&mut cmd, &dest_repo_inner);
            super::repo::apply_from_repo_flags(&mut cmd, &src_repo_inner);
            let mut child = cmd
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .no_console()
                .augment_path()
                .spawn()
                .map_err(|e| super::restic_spawn_error(&restic_path_inner, &e))?;

            let stderr = child.stderr.take().ok_or("failed to capture restic stderr")?;
            let stdout = child.stdout.take().ok_or("failed to capture restic stdout")?;

            let stderr_thread = std::thread::spawn(move || {
                let mut s = String::new();
                BufReader::new(stderr).read_to_string(&mut s).ok();
                s
            });

            *child_arc.lock().map_err(|e| e.to_string())? = Some(child);

            // Drain stdout to avoid blocking the process on a full pipe buffer.
            for _ in BufReader::new(stdout).lines() {}

            let status = match child_arc.lock().map_err(|e| e.to_string())?.take() {
                Some(mut c) => c.wait().map_err(|e| e.to_string())?,
                None => return Err("cancelled".to_string()),
            };

            let stderr_str = stderr_thread.join().unwrap_or_default();

            // A successful exit always wins, even if `cancel` got set in a race (e.g. Stop
            // clicked just as restic finished) — the mirror genuinely completed and must
            // not be reported as cancelled.
            if status.success() {
                return Ok(());
            }

            if cancel_arc.load(Ordering::SeqCst) {
                return Err("cancelled".to_string());
            }

            let msg = stderr_str.trim();
            Err(if msg.is_empty() { "restic mirror failed".to_string() } else { msg.to_string() })
        })
        .await
        .map_err(|e| e.to_string())
        .and_then(|r| r);

        let cancelled = entry.cancel.load(Ordering::SeqCst);
        match &result {
            Ok(_) => task_ctx.finished(),
            Err(_) if cancelled => task_ctx.cancelled(),
            Err(e) => task_ctx.failed(e.clone()),
        }

        if result.is_ok() {
            // Fetch the destination's real snapshot list rather than wiping the cache and
            // waiting on the next tick — see docs/decisions.md. A failed re-fetch leaves the
            // cache exactly as it was.
            if let Ok(json) = super::repo::run_restic_blocking(
                dest_repo.clone(),
                vec!["snapshots".to_string(), "--json".to_string()],
                restic_path.clone(),
            )
            .await
            {
                let _ = app_for_task.state::<AppDb>().set_snapshots(&dest_repo_id, &json);
            }
        } else if cancelled {
            // The process was killed via SIGKILL and left stale locks on both repos.
            // spawn_blocking already called wait(), so the PIDs are gone — unlock is safe now.
            // The dest is never read-only (ensure_writable above), but the source might be —
            // it was opened with --no-lock and so was never locked; skip its unlock.
            let _ = tauri::async_runtime::spawn_blocking(move || {
                if !src_read_only_for_unlock {
                    super::repo::unlock_quietly(&src_repo_for_unlock, &restic_path_for_unlock);
                }
                super::repo::unlock_quietly(&dest_repo_for_unlock, &restic_path_for_unlock);
            })
            .await;
        }
    });

    Ok(operation_id)
}

/// Signals a specific queued or running mirror (identified by its operationId — see
/// `mirror_repo`'s doc comment) to stop. A no-op, not an error, if that id doesn't match any
/// tracked run (already finished, or never existed) — mirrors `cancel_index_batch`'s
/// (browse.rs) same-shaped no-op behavior, now scoped per-run instead of app-wide.
#[tauri::command]
pub fn cancel_mirror(
    app: tauri::AppHandle,
    mirror_handle: State<'_, MirrorHandle>,
    operation_id: String,
) -> Result<(), String> {
    let entry = mirror_handle
        .mirrors
        .lock()
        .map_err(|e| e.to_string())?
        .get(&operation_id)
        .cloned();
    if let Some(entry) = entry {
        emit_cancelling(&app, &entry.task_slot);
        entry.cancel.store(true, std::sync::atomic::Ordering::SeqCst);
        // Wakes the run if it's currently parked waiting for its turn on
        // MirrorHandle::turn, so a queued mirror cancels immediately instead of waiting for
        // the run ahead of it to finish. A harmless no-op if the run has already won its
        // turn and is executing (in which case the kill below handles it) — see
        // MirrorEntry::cancel_notify's doc comment.
        entry.cancel_notify.notify_one();
        // Best-effort, matching cancel_backup: `cancel`/`cancel_notify` above already mark this
        // run as cancelling, so the operation is genuinely stopping regardless of what happens
        // here. A poisoned lock or a kill() on an already-reaped child would otherwise surface
        // as an `Err` to the frontend at exactly the moment the cancel is succeeding. The outer
        // `mirrors.lock()` above is left as `?` — a failure to even look up the run means the
        // cancel genuinely could not be dispatched, unlike this inner kill.
        if let Ok(mut guard) = entry.child.lock() {
            if let Some(ref mut child) = *guard {
                let _ = child.kill();
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn unlock_repo(
    app: tauri::AppHandle,
    db: State<'_, AppDb>,
    master_key: State<'_, MasterKey>,
    repo_id: String,
) -> Result<(), String> {
    let key = master_key.get()?;
    let repo = db.get_full_repo(&repo_id, &key)?;
    let restic_path = super::get_restic_path(&db);
    let task_ctx = OperationCtx::new(app, TaskKind::Unlock, repo_id, None, TaskOrigin::Manual, None);
    // A read-only repo is opened with --no-lock, so it never takes a lock to begin
    // with — there's nothing for `unlock` to remove, and the delete it would need to
    // perform would fail against a genuinely read-only backing store anyway. Created
    // before this check so the rejection is still reported through the task bus.
    if let Err(e) = super::repo::ensure_writable(&repo) {
        task_ctx.failed(e.clone());
        return Err(e);
    }
    let result = run_restic_blocking(repo, vec!["unlock".into()], restic_path).await;
    match &result {
        Ok(_) => task_ctx.finished(),
        Err(e) => task_ctx.failed(e.clone()),
    }
    result?;
    Ok(())
}

/// A `forget` with neither `--tag` nor `--path` would group and prune every snapshot in
/// the repo — not just this plan's. Possible once a plan can source everything from
/// `--files-from` with no explicit paths.
pub(crate) fn check_retention_scope(tags: &[String], paths: &[String]) -> Result<(), String> {
    if non_blank_tags(tags).is_empty() && paths.is_empty() {
        return Err("This plan has no tags or source paths to identify its snapshots, so \
                    retention would apply to every snapshot in the repository. Add a tag to \
                    the plan."
            .to_string());
    }
    Ok(())
}

/// Tags with whitespace-only entries dropped (non-blank tags kept verbatim, not trimmed, so
/// backup and forget always agree on the exact tag string). A blank tag must never reach
/// restic: `--tag ""` matches *untagged* snapshots.
pub(crate) fn non_blank_tags(tags: &[String]) -> Vec<String> {
    tags.iter().filter(|t| !t.trim().is_empty()).cloned().collect()
}

/// A source path the way restic records it in a snapshot (Go's `filepath.Abs`: no trailing or
/// repeated separators, `.` and `..` resolved without touching the disk). `--path` is compared
/// as an exact string, so `/home/me/` would match none of the snapshots stored as `/home/me`.
/// Not trimmed (spaces can be part of a name); a relative path is returned as it is.
fn clean_source_path(path: &str) -> String {
    use std::path::{Component, Path, PathBuf};
    let path_ref = Path::new(path);
    if !path_ref.is_absolute() {
        return path.to_string();
    }
    let mut cleaned = PathBuf::new();
    for component in path_ref.components() {
        if component == Component::ParentDir {
            cleaned.pop();
        } else {
            cleaned.push(component);
        }
    }
    cleaned.to_string_lossy().into_owned()
}

/// One `--path` per source, for `forget` and `snapshots`. Never drops an entry: fewer filters
/// match more snapshots, and none at all matches the whole repository.
pub(crate) fn build_path_scope_args(paths: &[String]) -> Vec<String> {
    paths.iter().flat_map(|p| ["--path".to_string(), clean_source_path(p)]).collect()
}

/// `prune` appends `--prune`; a repo with `defer_prune` set passes `false` so retention only
/// forgets and storage is reclaimed by an explicit prune (issue #49).
pub(crate) fn build_retention_args(
    tags: &[String],
    paths: &[String],
    retention: &RetentionPolicy,
    prune: bool,
) -> Vec<String> {
    let tags = non_blank_tags(tags);
    let mut args: Vec<String> = vec!["forget".to_string()];
    if prune {
        args.push("--prune".to_string());
    }
    args.push("--json".to_string());

    if !tags.is_empty() {
        args.push("--group-by".to_string());
        args.push("tags".to_string());
        args.push("--tag".to_string());
        args.push(tags.join(","));
    } else {
        args.extend(build_path_scope_args(paths));
    }

    // "0 means unset", like limit_upload/limit_download/pack_size — a zero never reaches restic.
    let keep = |n: Option<u32>| n.filter(|&v| v > 0);
    if let Some(n) = keep(retention.keep_last) {
        args.push("--keep-last".to_string());
        args.push(n.to_string());
    }
    if let Some(n) = keep(retention.keep_daily) {
        args.push("--keep-daily".to_string());
        args.push(n.to_string());
    }
    if let Some(n) = keep(retention.keep_weekly) {
        args.push("--keep-weekly".to_string());
        args.push(n.to_string());
    }
    if let Some(n) = keep(retention.keep_monthly) {
        args.push("--keep-monthly".to_string());
        args.push(n.to_string());
    }
    if let Some(n) = keep(retention.keep_yearly) {
        args.push("--keep-yearly".to_string());
        args.push(n.to_string());
    }
    // One flag per tag = "any of these". restic reads a comma inside one flag as "all of these",
    // which would protect fewer snapshots, so a comma (only possible via import) splits too. A
    // blank is dropped: `--keep-tag ""` matches untagged snapshots.
    for tag in retention.keep_tags.iter().flat_map(|t| t.split(',')) {
        let tag = tag.trim();
        if !tag.is_empty() {
            args.push("--keep-tag".to_string());
            args.push(tag.to_string());
        }
    }

    args
}

/// True when at least one `keep_*` value is a real (non-zero) count. `Some(0)` is treated as
/// unset — `build_retention_args` never emits it, and restic itself rejects a `forget` with
/// no effective policy ("no policy was specified"), so every retention call site gates on
/// this rather than `is_some()`.
pub(crate) fn has_effective_retention(r: &RetentionPolicy) -> bool {
    [r.keep_last, r.keep_daily, r.keep_weekly, r.keep_monthly, r.keep_yearly]
        .iter()
        .any(|n| n.unwrap_or(0) > 0)
}

/// Lets the backup queue show that retention is waiting for the repository, and lets the user
/// give up on that wait — see `RepoLocks::write_blocking_unless`.
pub struct RetentionWait<'a> {
    pub abort: &'a std::sync::atomic::AtomicBool,
    pub on_wait: &'a dyn Fn(bool),
}

pub(crate) const RETENTION_ABANDONED_ERROR: &str =
    "Skipped on request while the repository was busy";

#[allow(clippy::too_many_arguments)]
pub fn apply_retention(
    app: &tauri::AppHandle,
    db: &AppDb,
    master_key: &MasterKey,
    repo_locks: &RepoLocks,
    repo_id: &str,
    plan_id: Option<&str>,
    tags: &[String],
    paths: &[String],
    retention: &RetentionPolicy,
    // As the tail of a backup, the same origin the triggering execute_backup call used (see
    // execute_backup's `origin` param); the manual button passes `Manual`.
    origin: TaskOrigin,
    // `Retention` from the manual button (forget_by_plan), `Forget` from the backup lane, whose
    // retention shows on the backup's own row. See TaskKind::Retention.
    task_kind: TaskKind,
    // `None` waits for the repository unconditionally.
    wait: Option<&RetentionWait>,
) -> Result<String, String> {
    // OperationCtx is created before the fallible key/repo lookups below (with each
    // explicitly calling task_ctx.failed() instead of relying on `?`), same pattern as
    // fetch_and_cache_stats (repo.rs) — this is a scheduled backup's *retention* step,
    // so a lookup that fails early via `?` would otherwise leave no event on the bus at all.
    debug_assert!(matches!(task_kind, TaskKind::Forget | TaskKind::Retention));
    let task_ctx = OperationCtx::new(
        app.clone(),
        task_kind,
        repo_id,
        plan_id.map(str::to_string),
        origin,
        None,
    );

    if let Err(e) = check_retention_scope(tags, paths) {
        task_ctx.failed(e.clone());
        return Err(e);
    }

    // Every call site gates on has_effective_retention already; this is the backstop for the
    // manual path. It fails (rather than silently returning Ok) so the op still emits its
    // lifecycle events like every other exit here, and a `forget` with no keep flags — which
    // restic refuses anyway — is never spawned.
    if !has_effective_retention(retention) {
        let e = "No retention rule is set — enter a value of 1 or more for at least one \
                 keep option (0 is treated as unset)."
            .to_string();
        task_ctx.failed(e.clone());
        return Err(e);
    }

    let key = match master_key.get() {
        Ok(k) => k,
        Err(e) => {
            task_ctx.failed(e.clone());
            return Err(e);
        }
    };
    let repo = match db.get_full_repo(repo_id, &key) {
        Ok(r) => r,
        Err(e) => {
            task_ctx.failed(e.clone());
            return Err(e);
        }
    };
    // Defense-in-depth: a read-only repo never reaches here in practice (retention only
    // ever runs after a successful backup, and execute_backup already refuses one), but
    // guard explicitly so this fn is safe to call from any future call site too.
    if let Err(e) = super::repo::ensure_can_delete(&repo) {
        task_ctx.failed(e.clone());
        return Err(e);
    }
    let restic_path = super::get_restic_path(db);

    // Before the write guard: a dead remote must not hold the repository while restic retries
    // it. No deadline on `forget` itself — a real prune can take hours.
    if crate::cache_warmer::is_remote(&repo.path) {
        if let Err(e) = super::repo::check_reachable(&repo, &restic_path, super::repo::REACHABILITY_TIMEOUT, "retention") {
            task_ctx.failed(e.clone());
            return Err(e);
        }
    }

    // A failed lookup fails closed (no prune): skipping a prune is recoverable with a manual
    // Prune…, while pruning against a repo that opted out can incur early-deletion fees.
    let prune = !db.get_repo_defer_prune(repo_id).unwrap_or(true);
    let args = build_retention_args(tags, paths, retention, prune);
    let args_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();

    // `forget` takes restic's exclusive lock — wait for the repo to go idle first (see
    // CLAUDE.md's Concurrency section / repo_locks.rs). This is the primary fix for the
    // "repository is already locked" race (e.g. the user navigating to SnapshotsPage
    // right as this backup's retention kicks in, colliding with its background
    // `refreshSnapshots`); the retry below is for anything not routed through RepoLocks:
    // first it clears *stale* locks (a dead process's, e.g. issue #43), then it waits out a
    // live external restic/cron process.
    let _wg = match wait {
        None => repo_locks.write_blocking(&repo.path),
        Some(w) => match repo_locks.write_blocking_unless(&repo.path, w.abort, w.on_wait) {
            Some(guard) => guard,
            None => {
                task_ctx.failed(RETENTION_ABANDONED_ERROR);
                return Err(RETENTION_ABANDONED_ERROR.to_string());
            }
        },
    };
    let mut result = run_restic_with_path(&repo, args_refs.clone(), &restic_path);
    let mut retries = 0;
    loop {
        let is_lock = matches!(&result, Err(e) if is_lock_error(e));
        match lock_retry_step(retries, is_lock, LOCK_RETRIES) {
            LockRetry::GiveUp => break,
            // Already past `ensure_writable` above, and `unlock` takes no `RepoLocks` guard.
            LockRetry::UnlockStaleThenRetry => {
                unlock_quietly(&repo, &restic_path);
                std::thread::sleep(std::time::Duration::from_secs(2));
            }
            LockRetry::WaitThenRetry => std::thread::sleep(std::time::Duration::from_secs(2)),
        }
        retries += 1;
        result = run_restic_with_path(&repo, args_refs.clone(), &restic_path);
    }
    let result = result.map_err(|e| if is_lock_error(&e) { explain_lock_failure(&e) } else { e });

    match &result {
        Ok(_) => task_ctx.finished(),
        Err(e) => task_ctx.failed(e.clone()),
    }

    if result.is_ok() {
        if prune {
            let _ = db.record_pruned(repo_id);
        }
        // A failed re-fetch leaves the cache exactly as it was — see docs/decisions.md.
        if let Ok(json) =
            run_restic_with_path(&repo, vec!["snapshots", "--json"], &restic_path)
        {
            let _ = db.set_snapshots(repo_id, &json);
        }
    }
    result
}

/// Records a failed retention application as its own `backup_history` row so it's visible in
/// Recent Logs / LogsPage even though `apply_retention` has no history entry of its own.
/// Called by every retention call site (manual `forget_by_plan`, the 60s scheduler tick)
/// whenever `apply_retention` returns `Err` — otherwise both would silently discard that
/// error, so a backup could succeed while its retention prune failed with the failure
/// visible nowhere.
pub(crate) fn log_retention_failure(
    app: &tauri::AppHandle,
    db: &AppDb,
    repo_id: &str,
    plan_id: Option<&str>,
    error: &str,
) {
    let _ = db.log_backup(
        &uuid::Uuid::new_v4().to_string(),
        repo_id,
        plan_id,
        None,
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0),
        0.0,
        0,
        0,
        0,
        Some(&format!("{RETENTION_FAILED_PREFIX} {error}")),
        None,
    );
    // Same event Recent Logs already listens for on every backup outcome — see
    // execute_backup's log_backup call sites above.
    let _ = app.emit("backup:history-updated", ());
}

/// Records a schedule that failed to advance to its next run — either because its cron
/// expression could no longer be parsed, or because the DB write recording the run itself
/// failed — as its own `backup_history` row, the same "make it visible" treatment
/// `log_retention_failure` gives a failed retention. Without this, `scheduler.rs`'s tick used
/// to discard both failures via `.ok()`/`let _ =`: a cron failure nulls `next_run_at`
/// (`list_due_schedules` filters `next_run_at IS NOT NULL`), permanently and silently retiring
/// the schedule with nothing surfaced anywhere. A schedule has no single `repo_id` (it can span
/// several plans across several repos), so this logs with `repo_id: ""` — the LEFT JOIN in
/// `list_backup_history` just leaves the repo column blank for this row rather than failing;
/// the schedule's own name is already in the error text.
pub(crate) fn log_schedule_failure(app: &tauri::AppHandle, db: &AppDb, schedule_name: &str, error: &str) {
    let _ = db.log_backup(
        &uuid::Uuid::new_v4().to_string(),
        "",
        None,
        None,
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0),
        0.0,
        0,
        0,
        0,
        Some(&format!("Schedule '{schedule_name}' could not be advanced: {error}")),
        None,
    );
    let _ = app.emit("backup:history-updated", ());
}

#[tauri::command]
pub async fn forget_by_plan(
    app: tauri::AppHandle,
    repo_id: String,
    plan_id: Option<String>,
    tags: Vec<String>,
    paths: Vec<String>,
    retention: RetentionPolicy,
) -> Result<String, String> {
    let app_for_blocking = app.clone();
    let repo_id_for_blocking = repo_id.clone();
    let plan_id_for_blocking = plan_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let db = app_for_blocking.state::<AppDb>();
        let master_key = app_for_blocking.state::<MasterKey>();
        let repo_locks = app_for_blocking.state::<RepoLocks>();
        apply_retention(
            &app_for_blocking,
            db.inner(),
            master_key.inner(),
            repo_locks.inner(),
            &repo_id_for_blocking,
            plan_id_for_blocking.as_deref(),
            &tags,
            &paths,
            &retention,
            // forget_by_plan is the manual "Apply Retention" button (BackupPlansPage).
            TaskOrigin::Manual,
            TaskKind::Retention,
            None,
        )
    })
    .await
    .map_err(|e| e.to_string())?;

    if let Err(ref e) = result {
        let db = app.state::<AppDb>();
        log_retention_failure(&app, db.inner(), &repo_id, plan_id.as_deref(), e);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::{
        build_backup_args, build_exclude_args, build_list_file_args, build_retention_args,
        check_retention_scope, has_effective_retention, non_blank_tags, normalize_pack_size,
        parse_diff_output_capped, validate_snapshot_id, BackupOptions, ParsedDiff, DIFF_ENTRY_CAP,
        assemble_warnings, backup_error_fields, classify_backup_exit, files_from_entries,
        completed_outcome, find_missing_sources, normalize_source, parse_backup_error_line, BackupExit,
        WarningCollector, WARNING_CAP, WARNING_MSG_MAX, build_path_scope_args,
    };
    use crate::commands::cache::{BackupPlan, ExcludeFile, RetentionPolicy};

    fn parse_diff_output(stdout: &str) -> ParsedDiff {
        parse_diff_output_capped(stdout, DIFF_ENTRY_CAP)
    }

    fn strs(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn backup_args_match_legacy_output_when_new_options_unset() {
        // Guards the build_backup_args refactor: this is byte-for-byte what the old inline
        // code in execute_backup produced (tags → excludes/markers/caches → limits → paths).
        let opts = BackupOptions {
            excludes: strs(&["*.log"]),
            exclude_if_present: strs(&[".nobackup"]),
            exclude_caches: true,
            limit_upload: Some(100),
            limit_download: Some(200),
            ..Default::default()
        };
        let args = build_backup_args(&strs(&["t1", "t2"]), &strs(&["/a", "/b"]), &opts);
        assert_eq!(
            args,
            strs(&[
                "backup", "--json",
                "--tag", "t1", "--tag", "t2",
                "--exclude", "*.log",
                "--exclude-if-present", ".nobackup",
                "--exclude-caches",
                "--limit-upload", "100",
                "--limit-download", "200",
                "/a", "/b",
            ])
        );
    }

    #[test]
    fn backup_args_zero_limits_are_omitted() {
        let opts = BackupOptions { limit_upload: Some(0), limit_download: Some(0), ..Default::default() };
        assert_eq!(build_backup_args(&[], &strs(&["/a"]), &opts), strs(&["backup", "--json", "/a"]));
    }

    #[test]
    fn pack_size_emitted_only_in_range() {
        for v in [None, Some(0), Some(3), Some(129), Some(u32::MAX)] {
            let opts = BackupOptions { pack_size: v, ..Default::default() };
            let args = build_backup_args(&[], &strs(&["/a"]), &opts);
            assert!(!args.iter().any(|a| a == "--pack-size"), "{v:?} must not emit --pack-size");
        }
        for v in [4u32, 64, 128] {
            let opts = BackupOptions { pack_size: Some(v), ..Default::default() };
            let args = build_backup_args(&[], &strs(&["/a"]), &opts);
            let i = args.iter().position(|a| a == "--pack-size").expect("flag present");
            assert_eq!(args[i + 1], v.to_string());
        }
    }

    #[test]
    fn a_source_path_starting_with_a_dash_is_never_a_flag() {
        let paths = strs(&["--password-command=x", "-n", "/a", "rel"]);
        let args = build_backup_args(&[], &paths, &BackupOptions::default());
        assert_eq!(args, strs(&["backup", "--json", "./--password-command=x", "./-n", "/a", "rel"]));
    }

    #[test]
    fn backup_args_paths_are_always_last() {
        let opts = BackupOptions {
            excludes: strs(&["x"]),
            exclude_caches: true,
            limit_upload: Some(1),
            pack_size: Some(64),
            exclude_cloud_files: true,
            use_fs_snapshot: true,
            files_from: strs(&["/list.txt"]),
            exclude_files: vec![ExcludeFile { path: "/ex.txt".into(), ignore_case: true }],
            ..Default::default()
        };
        let args = build_backup_args(&strs(&["t"]), &strs(&["/a", "/b"]), &opts);
        assert_eq!(&args[args.len() - 2..], &strs(&["/a", "/b"])[..]);
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn windows_flags_never_emitted_off_windows() {
        // A plan imported from a Windows export must still run on macOS/Linux, where
        // restic doesn't accept these flags.
        let opts = BackupOptions { exclude_cloud_files: true, use_fs_snapshot: true, ..Default::default() };
        let args = build_backup_args(&[], &strs(&["/a"]), &opts);
        assert!(!args.iter().any(|a| a == "--exclude-cloud-files" || a == "--use-fs-snapshot"));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_flags_emitted_on_windows() {
        let only_cloud = BackupOptions { exclude_cloud_files: true, ..Default::default() };
        let args = build_backup_args(&[], &strs(&["C:\\a"]), &only_cloud);
        assert!(args.iter().any(|a| a == "--exclude-cloud-files"));
        assert!(!args.iter().any(|a| a == "--use-fs-snapshot"));

        let only_vss = BackupOptions { use_fs_snapshot: true, ..Default::default() };
        let args = build_backup_args(&[], &strs(&["C:\\a"]), &only_vss);
        assert!(args.iter().any(|a| a == "--use-fs-snapshot"));
        assert!(!args.iter().any(|a| a == "--exclude-cloud-files"));

        let both = BackupOptions { exclude_cloud_files: true, use_fs_snapshot: true, ..Default::default() };
        let args = build_backup_args(&[], &strs(&["C:\\a"]), &both);
        assert!(args.iter().any(|a| a == "--exclude-cloud-files"));
        assert!(args.iter().any(|a| a == "--use-fs-snapshot"));
    }

    #[test]
    fn backup_options_from_plan_copies_every_field() {
        let plan = BackupPlan {
            id: "p".into(),
            name: "n".into(),
            repo_id: "r".into(),
            paths: vec![],
            tags: vec![],
            excludes: strs(&["e"]),
            exclude_if_present: strs(&["m"]),
            exclude_caches: true,
            retention: None,
            limit_upload: Some(11),
            limit_download: Some(22),
            webhooks: vec![],
            pack_size: Some(33),
            exclude_cloud_files: true,
            use_fs_snapshot: true,
            files_from: strs(&["/l"]),
            exclude_files: vec![ExcludeFile { path: "/x".into(), ignore_case: true }],
        };
        let o = BackupOptions::from(&plan);
        assert_eq!(o.excludes, strs(&["e"]));
        assert_eq!(o.exclude_if_present, strs(&["m"]));
        assert!(o.exclude_caches);
        assert_eq!(o.limit_upload, Some(11));
        assert_eq!(o.limit_download, Some(22));
        assert_eq!(o.pack_size, Some(33));
        assert!(o.exclude_cloud_files);
        assert!(o.use_fs_snapshot);
        assert_eq!(o.files_from, strs(&["/l"]));
        assert_eq!(o.exclude_files, vec![ExcludeFile { path: "/x".into(), ignore_case: true }]);
    }

    #[test]
    fn backup_options_deserializes_missing_keys_to_defaults() {
        let o: BackupOptions = serde_json::from_str("{}").unwrap();
        assert!(o.excludes.is_empty() && !o.exclude_caches);
        assert_eq!(o.pack_size, None);
        assert!(!o.exclude_cloud_files && !o.use_fs_snapshot);
        assert!(o.files_from.is_empty() && o.exclude_files.is_empty());

        // An exclude file without `ignoreCase` is case-sensitive.
        let o: BackupOptions =
            serde_json::from_str(r#"{"excludeFiles":[{"path":"/x"}]}"#).unwrap();
        assert_eq!(o.exclude_files.len(), 1);
        assert!(!o.exclude_files[0].ignore_case);

        // Explicit nulls (what the frontend sends for unset optionals) also work.
        let o: BackupOptions =
            serde_json::from_str(r#"{"limitUpload":null,"packSize":null}"#).unwrap();
        assert_eq!(o.limit_upload, None);
        assert_eq!(o.pack_size, None);
    }

    #[test]
    fn list_file_args_emit_in_order_and_skip_blanks() {
        let exclude_files = vec![
            ExcludeFile { path: "/a.txt".into(), ignore_case: false },
            ExcludeFile { path: "  ".into(), ignore_case: true },
            ExcludeFile { path: "/b.txt".into(), ignore_case: true },
        ];
        let args = build_list_file_args(&strs(&["/l1", "", " /l2 "]), &exclude_files);
        assert_eq!(
            args,
            strs(&[
                "--exclude-file", "/a.txt",
                "--iexclude-file", "/b.txt",
                "--files-from", "/l1",
                "--files-from", "/l2",
            ])
        );
    }

    #[test]
    fn backup_args_with_files_from_and_no_paths() {
        let opts = BackupOptions { files_from: strs(&["/list.txt"]), ..Default::default() };
        let args = build_backup_args(&[], &[], &opts);
        assert_eq!(args, strs(&["backup", "--json", "--files-from", "/list.txt"]));
    }

    #[test]
    fn retention_scope_refuses_unscoped() {
        assert!(check_retention_scope(&[], &[]).is_err());
        assert!(check_retention_scope(&strs(&["t"]), &[]).is_ok());
        assert!(check_retention_scope(&[], &strs(&["/a"])).is_ok());
        // Blank tags don't count as scope (restic's `--tag ""` matches untagged snapshots).
        assert!(check_retention_scope(&strs(&[""]), &[]).is_err());
        assert!(check_retention_scope(&strs(&["  ", ""]), &[]).is_err());
        assert!(check_retention_scope(&strs(&[""]), &strs(&["/a"])).is_ok());
    }

    #[test]
    fn non_blank_tags_keeps_non_blank_verbatim() {
        assert_eq!(non_blank_tags(&strs(&[" foo", "", "bar "])), strs(&[" foo", "bar "]));
    }

    #[test]
    fn backup_args_skip_blank_tags() {
        let args = build_backup_args(&strs(&["t", "", "  "]), &strs(&["/a"]), &BackupOptions::default());
        assert_eq!(args, strs(&["backup", "--json", "--tag", "t", "/a"]));
    }

    #[cfg(unix)]
    #[test]
    fn source_paths_are_cleaned_the_way_restic_stores_them() {
        for (given, stored) in [
            ("/a/b", "/a/b"),
            ("/a/b/", "/a/b"),
            ("/a//b/./", "/a/b"),
            ("/a/../b", "/b"),
            ("/../a", "/a"),
            ("/", "/"),
            ("/a/name ", "/a/name "),
            ("rel/", "rel/"),
            ("", ""),
        ] {
            assert_eq!(super::clean_source_path(given), stored, "{given:?}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn source_paths_are_cleaned_the_way_restic_stores_them() {
        assert_eq!(super::clean_source_path(r"C:\Users\x\"), r"C:\Users\x");
        assert_eq!(super::clean_source_path("C:/Users/x/"), r"C:\Users\x");
        assert_eq!(super::clean_source_path(r"C:\"), r"C:\");
    }

    #[test]
    fn path_scope_never_drops_an_entry() {
        assert_eq!(build_path_scope_args(&strs(&["", "/"])), strs(&["--path", "", "--path", "/"]));
    }

    #[cfg(unix)]
    #[test]
    fn retention_args_clean_a_trailing_slash() {
        let args = build_retention_args(&[], &strs(&["/home/user/"]), &all_retention(), true);
        let i = args.iter().position(|a| a == "--path").expect("--path present");
        assert_eq!(args[i + 1], "/home/user");
    }

    #[test]
    fn retention_args_blank_tags_fall_back_to_paths() {
        let args = build_retention_args(&strs(&["", "  "]), &strs(&["/a"]), &all_retention(), true);
        assert!(!args.contains(&"--tag".to_string()));
        assert!(!args.contains(&"--group-by".to_string()));
        let i = args.iter().position(|a| a == "--path").expect("--path present");
        assert_eq!(args[i + 1], "/a");
    }

    #[test]
    fn retention_args_drops_blank_tags_among_real_ones() {
        let args = build_retention_args(&strs(&["home", " ", "work"]), &[], &all_retention(), true);
        assert!(args.contains(&"home,work".to_string()));
        assert!(!args.iter().any(|a| a.trim().is_empty()));
    }

    #[test]
    fn normalize_pack_size_bounds() {
        assert_eq!(normalize_pack_size(None), Ok(None));
        assert_eq!(normalize_pack_size(Some(0)), Ok(None));
        assert!(normalize_pack_size(Some(3)).is_err());
        assert_eq!(normalize_pack_size(Some(4)), Ok(Some(4)));
        assert_eq!(normalize_pack_size(Some(128)), Ok(Some(128)));
        assert!(normalize_pack_size(Some(129)).is_err());
        assert!(normalize_pack_size(Some(u32::MAX)).is_err());
    }

    #[test]
    fn exclude_args_emits_repeated_exclude_if_present() {
        let args = build_exclude_args(&[], &[".nobackup".to_string(), "CACHEDIR.TAG".to_string()], false);
        assert_eq!(
            args,
            vec![
                "--exclude-if-present", ".nobackup",
                "--exclude-if-present", "CACHEDIR.TAG",
            ]
        );
    }

    #[test]
    fn exclude_args_drops_blank_and_comment_markers() {
        let args = build_exclude_args(
            &[],
            &["  ".to_string(), "# a comment".to_string(), ".nobackup".to_string()],
            false,
        );
        assert_eq!(args, vec!["--exclude-if-present", ".nobackup"]);
    }

    #[test]
    fn exclude_args_emits_exclude_caches_once() {
        let args = build_exclude_args(&[], &[], true);
        assert_eq!(args, vec!["--exclude-caches"]);
    }

    #[test]
    fn exclude_args_combines_all_three_kinds() {
        let args = build_exclude_args(
            &["*.log".to_string()],
            &[".nobackup".to_string()],
            true,
        );
        assert_eq!(
            args,
            vec![
                "--exclude", "*.log",
                "--exclude-if-present", ".nobackup",
                "--exclude-caches",
            ]
        );
    }

    #[test]
    fn exclude_args_empty_when_nothing_set() {
        assert!(build_exclude_args(&[], &[], false).is_empty());
    }

    #[test]
    fn accepts_8_char_hex_id() {
        assert!(validate_snapshot_id("abcdef01").is_ok());
    }

    #[test]
    fn accepts_64_char_hex_id() {
        let id = "a".repeat(64);
        assert!(validate_snapshot_id(&id).is_ok());
    }

    #[test]
    fn accepts_mixed_case_hex() {
        assert!(validate_snapshot_id("AbCdEf01").is_ok());
    }

    #[test]
    fn rejects_id_shorter_than_8_chars() {
        assert!(validate_snapshot_id("abcdef0").is_err());
        assert!(validate_snapshot_id("").is_err());
    }

    #[test]
    fn rejects_id_longer_than_64_chars() {
        let id = "a".repeat(65);
        assert!(validate_snapshot_id(&id).is_err());
    }

    #[test]
    fn rejects_non_hex_characters() {
        assert!(validate_snapshot_id("abcdefgh").is_err());
        assert!(validate_snapshot_id("abcdef0!").is_err());
        assert!(validate_snapshot_id("abcdef0 ").is_err());
    }

    #[test]
    fn rejects_path_traversal_attempt() {
        assert!(validate_snapshot_id("../../etc/p").is_err());
    }

    // ── build_retention_args ────────────────────────────────────────────────

    fn all_retention() -> RetentionPolicy {
        RetentionPolicy {
            keep_last: Some(3),
            keep_daily: Some(7),
            keep_weekly: Some(4),
            keep_monthly: Some(12),
            keep_yearly: Some(2),
            keep_tags: Vec::new(),
        }
    }

    #[test]
    fn retention_args_always_starts_with_forget_prune_json() {
        let args = build_retention_args(&[], &[], &all_retention(), true);
        assert_eq!(&args[..3], &["forget", "--prune", "--json"]);
    }

    #[test]
    fn forget_args_single_and_batch() {
        assert_eq!(super::build_forget_args(&strs(&["abc"]), false), vec!["forget", "abc"]);
        assert_eq!(
            super::build_forget_args(&strs(&["abc", "123", "xyz"]), true),
            vec!["forget", "abc", "123", "xyz", "--prune"]
        );
    }

    #[test]
    fn retention_args_without_prune_omits_the_flag_and_keeps_the_rest() {
        let with = build_retention_args(&[], &[], &all_retention(), true);
        let without = build_retention_args(&[], &[], &all_retention(), false);
        assert_eq!(&without[..2], &["forget", "--json"]);
        assert!(!without.iter().any(|a| a == "--prune"));
        let mut expected = with.clone();
        expected.retain(|a| a != "--prune");
        assert_eq!(without, expected);
    }

    #[test]
    fn retention_args_with_tags_uses_group_by_not_path() {
        let tags = vec!["home".to_string(), "work".to_string()];
        let paths = vec!["/some/path".to_string()];
        let args = build_retention_args(&tags, &paths, &all_retention(), true);
        assert!(args.contains(&"--group-by".to_string()));
        assert!(args.contains(&"tags".to_string()));
        assert!(args.contains(&"--tag".to_string()));
        assert!(args.contains(&"home,work".to_string()));
        assert!(!args.contains(&"--path".to_string()));
    }

    #[test]
    fn retention_args_without_tags_uses_paths() {
        let paths = vec!["/home/user".to_string(), "/etc".to_string()];
        let args = build_retention_args(&[], &paths, &all_retention(), true);
        assert!(!args.contains(&"--group-by".to_string()));
        assert!(!args.contains(&"--tag".to_string()));
        let path_positions: Vec<usize> = args
            .windows(2)
            .enumerate()
            .filter_map(|(i, w)| if w[0] == "--path" { Some(i) } else { None })
            .collect();
        assert_eq!(path_positions.len(), 2);
        assert_eq!(args[path_positions[0] + 1], "/home/user");
        assert_eq!(args[path_positions[1] + 1], "/etc");
    }

    #[test]
    fn retention_args_emits_all_keep_flags_when_set() {
        let args = build_retention_args(&[], &[], &all_retention(), true);
        let pairs: Vec<(&str, &str)> = args
            .windows(2)
            .map(|w| (w[0].as_str(), w[1].as_str()))
            .collect();
        assert!(pairs.contains(&("--keep-last", "3")));
        assert!(pairs.contains(&("--keep-daily", "7")));
        assert!(pairs.contains(&("--keep-weekly", "4")));
        assert!(pairs.contains(&("--keep-monthly", "12")));
        assert!(pairs.contains(&("--keep-yearly", "2")));
    }

    #[test]
    fn retention_args_omits_none_fields() {
        let policy = RetentionPolicy {
            keep_last: Some(5),
            keep_daily: None,
            keep_weekly: None,
            keep_monthly: None,
            keep_yearly: None,
            keep_tags: Vec::new(),
        };
        let args = build_retention_args(&[], &[], &policy, true);
        assert!(args.contains(&"--keep-last".to_string()));
        assert!(!args.contains(&"--keep-daily".to_string()));
        assert!(!args.contains(&"--keep-weekly".to_string()));
        assert!(!args.contains(&"--keep-monthly".to_string()));
        assert!(!args.contains(&"--keep-yearly".to_string()));
    }

    #[test]
    fn retention_args_empty_retention_produces_no_keep_flags() {
        let policy = RetentionPolicy {
            keep_last: None,
            keep_daily: None,
            keep_weekly: None,
            keep_monthly: None,
            keep_yearly: None,
            keep_tags: Vec::new(),
        };
        let args = build_retention_args(&[], &[], &policy, true);
        assert_eq!(args, vec!["forget", "--prune", "--json"]);
    }

    fn retention(last: Option<u32>, daily: Option<u32>) -> RetentionPolicy {
        RetentionPolicy {
            keep_last: last,
            keep_daily: daily,
            keep_weekly: None,
            keep_monthly: None,
            keep_yearly: None,
            keep_tags: Vec::new(),
        }
    }

    #[test]
    fn zero_retention_values_are_omitted() {
        let args = build_retention_args(&[], &[], &retention(Some(0), Some(7)), true);
        let pairs: Vec<(&str, &str)> =
            args.windows(2).map(|w| (w[0].as_str(), w[1].as_str())).collect();
        assert!(pairs.contains(&("--keep-daily", "7")));
        assert!(!args.contains(&"--keep-last".to_string()));
    }

    #[test]
    fn all_zero_retention_produces_no_keep_flags() {
        let zero = Some(0);
        let policy = RetentionPolicy {
            keep_last: zero,
            keep_daily: zero,
            keep_weekly: zero,
            keep_monthly: zero,
            keep_yearly: zero,
            keep_tags: Vec::new(),
        };
        assert_eq!(build_retention_args(&[], &[], &policy, true), vec!["forget", "--prune", "--json"]);
    }

    #[test]
    fn retention_args_emit_one_keep_tag_flag_per_tag() {
        let policy = RetentionPolicy {
            keep_tags: strs(&["pinned", " ", "a, b"]),
            ..retention(Some(1), None)
        };
        let args = build_retention_args(&[], &[], &policy, false);
        assert_eq!(
            args,
            strs(&["forget", "--json", "--keep-last", "1", "--keep-tag", "pinned", "--keep-tag", "a", "--keep-tag", "b"])
        );
    }

    #[test]
    fn keep_tags_alone_are_not_an_effective_retention_policy() {
        let policy = RetentionPolicy { keep_tags: strs(&["pinned"]), ..retention(None, None) };
        assert!(!has_effective_retention(&policy));
    }

    #[test]
    fn has_effective_retention_treats_zero_as_unset() {
        assert!(!has_effective_retention(&retention(None, None)));
        assert!(!has_effective_retention(&retention(Some(0), Some(0))));
        assert!(has_effective_retention(&retention(Some(1), None)));
        assert!(has_effective_retention(&retention(Some(0), Some(7))));
        let yearly_only = RetentionPolicy { keep_yearly: Some(2), ..retention(None, None) };
        assert!(has_effective_retention(&yearly_only));
    }

    // ── parse_diff_output / ParsedDiff::listing ──────────────────────────────

    use super::{DiffChange, DiffNode};

    fn node(name: &str, full_path: &str, is_dir: bool, change: DiffChange) -> DiffNode {
        DiffNode { name: name.into(), full_path: full_path.into(), is_dir, change }
    }

    #[test]
    fn parse_diff_output_maps_each_modifier_to_its_change_type() {
        // Real restic layout: the modifier left-aligned in a 5-wide column.
        let stdout = "+    /home/new.txt\n-    /home/gone.txt\nM    /home/changed.txt\nT    /home/retyped.txt\nM?   /home/bitrot.txt\nU    /home/meta.txt\n";
        let diff = parse_diff_output(stdout);
        assert_eq!((diff.total_added, diff.total_removed, diff.total_modified), (1, 1, 4));
        let listing = diff.listing("/home", 0, 100);
        let change_of = |name: &str| listing.children.iter().find(|n| n.name == name).unwrap().change;
        assert_eq!(change_of("new.txt"), DiffChange::Added);
        assert_eq!(change_of("gone.txt"), DiffChange::Removed);
        assert_eq!(change_of("changed.txt"), DiffChange::Modified);
        assert_eq!(change_of("retyped.txt"), DiffChange::Modified);
        assert_eq!(change_of("bitrot.txt"), DiffChange::Modified);
        assert_eq!(change_of("meta.txt"), DiffChange::Modified);
    }

    #[test]
    fn parse_diff_output_skips_header_stats_and_unrecognized_lines() {
        let stdout = "comparing snapshot aaaa to bbbb:\n\n+    /home/new.txt\n?    /home/unknown.txt\n\nFiles:           1 new,     0 removed,     0 changed\nAdded:   12 B\n";
        let diff = parse_diff_output(stdout);
        assert_eq!((diff.total_added, diff.total_removed, diff.total_modified), (1, 0, 0));
        assert_eq!(diff.entries.len(), 1);
    }

    #[test]
    fn parse_diff_output_trims_path_whitespace() {
        let diff = parse_diff_output("+   /home/padded.txt  \n");
        assert_eq!(diff.entries[0].path, "/home/padded.txt");
    }

    #[test]
    fn parse_diff_output_keeps_every_entry_past_the_old_500_cap() {
        let stdout = (0..2000).map(|i| format!("+    /home/file{i}.txt\n")).collect::<String>();
        let diff = parse_diff_output(&stdout);
        assert_eq!(diff.total_added, 2000);
        assert_eq!(diff.listing("/home", 0, usize::MAX).total_children, 2000);
    }

    #[test]
    fn listing_returns_only_direct_children_of_the_requested_dir() {
        let diff = parse_diff_output("+    /dir/a.txt\n-    /other/b.txt\n+    /dir-sibling.txt\n");
        assert_eq!(diff.listing("/dir", 0, 100).children, vec![node("a.txt", "/dir/a.txt", false, DiffChange::Added)]);
        assert!(diff.listing("/nope", 0, 100).children.is_empty());
    }

    #[test]
    fn listing_treats_root_as_empty_or_slash() {
        let diff = parse_diff_output("+    /a.txt\n");
        assert_eq!(diff.listing("", 0, 100).children, diff.listing("/", 0, 100).children);
    }

    #[test]
    fn listing_marks_a_dir_from_deeper_entries_or_restics_trailing_slash() {
        // `/empty/` has nothing under it — only the trailing slash says it's a directory.
        let diff = parse_diff_output("+    /dir/nested/file.txt\n+    /empty/\n-    /file.txt\n");
        assert_eq!(
            diff.listing("", 0, 100).children,
            vec![
                node("dir", "/dir", true, DiffChange::Added),
                node("empty", "/empty", true, DiffChange::Added),
                node("file.txt", "/file.txt", false, DiffChange::Removed),
            ]
        );
    }

    #[test]
    fn listing_rolls_a_dir_up_to_one_shared_change_or_mixed() {
        let diff = parse_diff_output("+    /same/a\n+    /same/b\n+    /mixed/a\n-    /mixed/b\n");
        let children = diff.listing("", 0, 100).children;
        assert_eq!(children[0], node("mixed", "/mixed", true, DiffChange::Mixed));
        assert_eq!(children[1], node("same", "/same", true, DiffChange::Added));
    }

    #[test]
    fn listing_calls_a_dir_removed_only_when_restic_removed_the_dir_itself() {
        let diff = parse_diff_output("-    /kept/old.txt\n-    /gone/\n-    /gone/x.txt\n");
        assert_eq!(
            diff.listing("", 0, 100).children,
            vec![
                node("gone", "/gone", true, DiffChange::Removed),
                node("kept", "/kept", true, DiffChange::Modified),
            ]
        );
    }

    #[test]
    fn listing_sorts_dirs_first_then_case_insensitively_by_name() {
        let diff = parse_diff_output("+    /zfile\n+    /Afile\n+    /zdir/x\n+    /Adir/x\n+    /bfile\n");
        let names: Vec<_> = diff.listing("", 0, 100).children.into_iter().map(|n| n.name).collect();
        assert_eq!(names, ["Adir", "zdir", "Afile", "bfile", "zfile"]);
    }

    #[test]
    fn listing_pages_with_offset_and_limit_but_reports_the_full_count_and_totals() {
        let diff = parse_diff_output("+    /a\n+    /b\n-    /c\nM    /d\n");
        let page = diff.listing("", 1, 2);
        assert_eq!(page.total_children, 4);
        assert_eq!(page.children.iter().map(|n| n.name.as_str()).collect::<Vec<_>>(), ["b", "c"]);
        assert_eq!((page.total_added, page.total_removed, page.total_modified), (2, 1, 1));
        assert!(diff.listing("", 10, 2).children.is_empty());
    }

    #[test]
    fn a_diff_over_the_cap_keeps_totals_but_no_entries() {
        let stdout = "+    /a\n-    /b\nM    /c\n";
        let at_cap = parse_diff_output_capped(stdout, 3).listing("", 0, 10);
        assert!(!at_cap.too_large);
        assert_eq!(at_cap.total_children, 3);

        let over = parse_diff_output_capped(stdout, 2).listing("", 0, 10);
        assert!(over.too_large);
        assert!(over.children.is_empty());
        assert_eq!((over.total_added, over.total_removed, over.total_modified), (1, 1, 1));
    }

    #[test]
    fn diff_cache_refuses_a_put_from_before_a_clear() {
        let cache = super::DiffCache::default();
        let stale = cache.generation();
        cache.clear();
        cache.put(stale, "k".into(), std::sync::Arc::new(parse_diff_output("+    /a\n")));
        assert!(cache.get("k").is_none());

        let current = cache.generation();
        cache.put(current, "k".into(), std::sync::Arc::new(parse_diff_output("+    /a\n")));
        assert!(cache.get("k").is_some());
    }

    #[tokio::test]
    async fn a_second_miss_for_the_same_pair_waits_and_the_gate_is_retired() {
        let cache = super::DiffCache::default();
        let first = cache.fill_turn("pair").await;
        let same = tokio::time::timeout(std::time::Duration::from_millis(50), cache.fill_turn("pair")).await;
        assert!(same.is_err(), "the same pair must wait for the miss in progress");
        drop(cache.fill_turn("other").await); // a different pair doesn't wait
        drop(first);
        drop(cache.fill_turn("pair").await);
        assert!(cache.in_flight.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_waiter_gets_the_result_of_the_run_it_waited_on() {
        let cache = super::DiffCache::default();
        let mut first = cache.fill_turn("pair").await;
        let waiter = async { cache.fill_turn("pair").await.result() };
        let finish = async {
            first.set_result(std::sync::Arc::new(parse_diff_output("+    /a\n")));
            drop(first);
        };
        let (got, ()) = tokio::join!(waiter, finish); // `waiter` is polled first, so it waits
        assert_eq!(got.expect("the waiter must get the result").total_added, 1);
        assert!(cache.in_flight.lock().unwrap().is_empty());
    }

    #[test]
    fn leaving_the_page_keeps_the_epoch_but_a_clear_starts_a_new_one() {
        let cache = super::DiffCache::default();
        let (generation, epoch) = (cache.generation(), cache.epoch());
        cache.release();
        assert_ne!(cache.generation(), generation);
        assert_eq!(cache.epoch(), epoch);
        cache.clear();
        assert_ne!(cache.epoch(), epoch);
    }

    // ── mirror queue ─────────────────────────────────────────────────────────

    use super::mirror_pair_matches;
    use crate::commands::cache::MirrorEntry;
    use crate::tasks::new_task_slot;

    fn test_mirror_entry(src_id: &str, dest_id: &str) -> MirrorEntry {
        MirrorEntry {
            cancel: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            task_slot: new_task_slot(),
            cancel_notify: std::sync::Arc::new(tokio::sync::Notify::new()),
            started: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            child: std::sync::Arc::new(std::sync::Mutex::new(None)),
            src_id: src_id.to_string(),
            dest_id: dest_id.to_string(),
        }
    }

    #[test]
    fn mirror_pair_matches_rejects_only_exact_src_and_dest_repeat() {
        let entry = test_mirror_entry("repo-a", "repo-b");
        // Exact repeat — this is the case mirror_repo rejects with
        // MIRROR_ALREADY_ACTIVE_ERROR.
        assert!(mirror_pair_matches(&entry, "repo-a", "repo-b"));
        // Same source, different destination — a distinct mirror, must queue.
        assert!(!mirror_pair_matches(&entry, "repo-a", "repo-c"));
        // Different source, same destination — also a distinct mirror, must queue.
        assert!(!mirror_pair_matches(&entry, "repo-d", "repo-b"));
        // Neither matches.
        assert!(!mirror_pair_matches(&entry, "repo-x", "repo-y"));
    }

    /// `notify_one`'s stored-permit semantics, exercised directly against the same
    /// `tokio::select! { biased; cancel_notify.notified() ; turn.lock() }` shape
    /// `mirror_repo`'s spawned task uses to wait its turn — mirrors browse.rs's
    /// `queued_batch_cancel_notify_before_wait_is_not_lost` test for the identical
    /// index-batch pattern. Proves a mirror cancelled while still queued reliably
    /// bails out of the wait rather than risking a lost wakeup.
    #[tokio::test]
    async fn queued_mirror_cancel_notify_before_wait_is_not_lost() {
        let cancel_notify = std::sync::Arc::new(tokio::sync::Notify::new());
        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));

        // Cancel arrives before anyone is waiting.
        cancel.store(true, std::sync::atomic::Ordering::SeqCst);
        cancel_notify.notify_one();

        let turn = std::sync::Arc::new(tokio::sync::Mutex::new(()));
        let _held = turn.lock().await; // turn stays held for the whole test

        let result = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            tokio::select! {
                biased;
                _ = cancel_notify.notified() => "cancelled",
                _permit = turn.lock() => "acquired",
            }
        })
        .await
        .expect("a notify sent before .notified() is awaited must not be lost");
        assert_eq!(result, "cancelled");
    }

    /// A mirror parked waiting for its turn must cancel immediately once notified,
    /// without waiting for the run ahead of it to release the turn — mirrors
    /// browse.rs's equivalent queued-batch-cancel test.
    #[tokio::test]
    async fn queued_mirror_cancels_immediately_without_waiting_for_turn_release() {
        let turn = std::sync::Arc::new(tokio::sync::Mutex::new(()));
        let _held_turn = turn.lock().await; // simulates another mirror currently running

        let cancel_notify = std::sync::Arc::new(tokio::sync::Notify::new());
        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));

        let turn2 = std::sync::Arc::clone(&turn);
        let notify2 = std::sync::Arc::clone(&cancel_notify);
        let waiter = tokio::spawn(async move {
            tokio::select! {
                biased;
                _ = notify2.notified() => "cancelled",
                _permit = turn2.lock() => "acquired",
            }
        });

        // Give the waiter a moment to reach the select!, then cancel it while the
        // turn is still held elsewhere — it must not have to wait for release.
        tokio::task::yield_now().await;
        cancel.store(true, std::sync::atomic::Ordering::SeqCst);
        cancel_notify.notify_one();

        let result = tokio::time::timeout(std::time::Duration::from_secs(2), waiter)
            .await
            .expect("waiter must resolve promptly, not wait for the held turn to release")
            .unwrap();
        assert_eq!(result, "cancelled");
    }

    // ── backup exit classification / warnings ────────────────────────────────

    #[test]
    fn classify_exit_codes() {
        assert_eq!(classify_backup_exit(Some(0), true), BackupExit::Success);
        assert_eq!(classify_backup_exit(Some(0), false), BackupExit::Success);
        assert_eq!(classify_backup_exit(Some(3), true), BackupExit::Warnings);
        for (code, needle) in [(10, "not found"), (11, "lock"), (12, "password")] {
            match classify_backup_exit(Some(code), true) {
                BackupExit::Failure { prefix: Some(p) } => {
                    assert!(p.to_lowercase().contains(needle), "code {code}: {p}");
                    assert!(!p.to_lowercase().contains("cancelled"));
                }
                other => panic!("code {code}: {other:?}"),
            }
        }
        for code in [Some(1), Some(130), Some(2), None] {
            assert_eq!(classify_backup_exit(code, true), BackupExit::Failure { prefix: None });
        }
    }

    #[test]
    fn exit_3_without_snapshot_is_a_failure() {
        match classify_backup_exit(Some(3), false) {
            BackupExit::Failure { prefix: Some(p) } => assert!(p.contains("no snapshot")),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn parse_error_line_variants() {
        let full = r#"{"message_type":"error","error":{"message":"open /etc/shadow: permission denied"},"during":"archival","item":"/etc/shadow"}"#;
        assert_eq!(
            parse_backup_error_line(full),
            Some(("/etc/shadow".to_string(), "open /etc/shadow: permission denied".to_string()))
        );
        // error as a bare string
        let s = r#"{"message_type":"error","error":"boom","item":"/x"}"#;
        assert_eq!(parse_backup_error_line(s), Some(("/x".to_string(), "boom".to_string())));
        // missing item and error: falls back to the raw JSON, never panics
        let bare = r#"{"message_type":"error"}"#;
        let (item, msg) = parse_backup_error_line(bare).unwrap();
        assert_eq!(item, "");
        assert!(msg.contains("message_type"));
        // other message types and non-JSON are ignored
        assert_eq!(parse_backup_error_line(r#"{"message_type":"status"}"#), None);
        assert_eq!(parse_backup_error_line(r#"{"message_type":"exit_error","code":3}"#), None);
        assert_eq!(parse_backup_error_line("Warning: at least one source file could not be read"), None);
        assert!(backup_error_fields(&serde_json::json!({"message_type": "summary"})).is_none());
    }

    #[test]
    fn collector_caps_entries_but_counts_all() {
        let mut c = WarningCollector::default();
        for i in 0..(WARNING_CAP + 50) {
            c.push(format!("/f{i}"), "denied".to_string());
        }
        assert_eq!(c.total as usize, WARNING_CAP + 50);
        assert_eq!(c.entries.len(), WARNING_CAP);
        assert_eq!(c.entries[0].0, "/f0");
    }

    #[test]
    fn collector_truncates_long_messages_on_char_boundaries() {
        let mut c = WarningCollector::default();
        c.push("/x".into(), "é".repeat(WARNING_MSG_MAX + 10));
        let m = &c.entries[0].1;
        assert_eq!(m.chars().count(), WARNING_MSG_MAX + 1);
        assert!(m.ends_with('…'));
        c.push("/y".into(), "short".into());
        assert_eq!(c.entries[1].1, "short");
    }

    #[test]
    fn files_from_entries_skips_blanks_comments_and_globs() {
        let txt = "/a\n  /b  \n\n# comment\n/c/*.log\n/d?\n/e[1]\n/f";
        assert_eq!(files_from_entries(txt), strs(&["/a", "/b", "/f"]));
    }

    #[test]
    fn normalize_source_handles_slashes_and_case() {
        assert_eq!(normalize_source(" /mnt/x/ ", false), "/mnt/x");
        assert_eq!(normalize_source("/", false), "/");
        assert_eq!(normalize_source("C:\\Data\\", true), "c:/data");
        assert_eq!(normalize_source("C:\\Data", false), "C:/Data");
    }

    #[test]
    fn find_missing_sources_only_reports_not_found() {
        let dir = std::env::temp_dir().join(format!("resty-missing-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let present = dir.join("present");
        std::fs::write(&present, "x").unwrap();
        let gone = dir.join("gone");
        let gone_in_list = dir.join("gone-in-list");
        let list = dir.join("list.txt");
        std::fs::write(
            &list,
            format!("{}\n{}\n# {}\n", present.display(), gone_in_list.display(), dir.join("commented").display()),
        )
        .unwrap();

        let paths = vec![present.display().to_string(), gone.display().to_string(), gone.display().to_string()];
        let missing = find_missing_sources(&paths, &[list.display().to_string(), "/nonexistent-list-file".to_string()]);
        std::fs::remove_dir_all(&dir).ok();

        assert_eq!(missing, vec![gone.display().to_string(), gone_in_list.display().to_string()]);
    }

    /// restic before 0.19 exits 0 when a source is missing.
    #[test]
    fn a_missing_source_on_a_clean_exit_warns_and_skips_retention() {
        let here = std::env::temp_dir().display().to_string();
        let gone = std::env::temp_dir().join("resty-never-created").display().to_string();
        let run = |paths: &[String]| {
            completed_outcome(&BackupExit::Success, Some("id".into()), String::new(), paths, &[], WarningCollector::default(), false)
        };

        let outcome = run(&[here.clone(), gone]);
        assert_eq!((outcome.warning_count, outcome.missing_source_count), (1, 1));
        assert!(outcome.retention_skipped && outcome.warnings[0].missing_source);

        let clean = run(&[here]);
        assert_eq!((clean.warning_count, clean.missing_source_count), (0, 0));
        assert!(!clean.retention_skipped);
    }

    #[test]
    fn assemble_warnings_orders_missing_first_and_drops_duplicates() {
        let mut c = WarningCollector::default();
        c.push("/etc/shadow".into(), "permission denied".into());
        c.push("/mnt/x/".into(), "lstat /mnt/x: no such file or directory".into());
        c.push("/etc/gshadow".into(), "permission denied".into());
        let (list, count, missing) = assemble_warnings(&strs(&["/mnt/x"]), c, false);
        assert_eq!(missing, 1);
        assert_eq!(count, 3); // 2 unreadable files + 1 missing source; restic's /mnt/x line dropped
        assert_eq!(list.len(), 3);
        assert!(list[0].missing_source && list[0].item == "/mnt/x");
        assert!(list[1..].iter().all(|w| !w.missing_source));
    }

    #[test]
    fn assemble_warnings_without_missing_keeps_uncapped_count() {
        let mut c = WarningCollector::default();
        for i in 0..(WARNING_CAP + 5) {
            c.push(format!("/f{i}"), "denied".into());
        }
        let (list, count, missing) = assemble_warnings(&[], c, false);
        assert_eq!(missing, 0);
        assert_eq!(count as usize, WARNING_CAP + 5);
        assert_eq!(list.len(), WARNING_CAP);
    }

    #[test]
    fn retention_skip_reason_prefers_append_only_over_a_missing_source() {
        use super::{retention_skip_reason, RetentionSkipReason};
        assert_eq!(retention_skip_reason(0, false), None);
        assert_eq!(retention_skip_reason(2, false), Some(RetentionSkipReason::MissingSource));
        assert_eq!(retention_skip_reason(0, true), Some(RetentionSkipReason::AppendOnly));
        // Permanent beats transient: "runs after the next complete backup" would be false here.
        assert_eq!(retention_skip_reason(2, true), Some(RetentionSkipReason::AppendOnly));
        let json = serde_json::to_string(&RetentionSkipReason::AppendOnly).unwrap();
        assert_eq!(json, "\"appendOnly\"");
    }
}
