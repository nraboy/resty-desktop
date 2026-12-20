//! "Purge Excluded Files…" (issue #67): applies a backup plan's exclude rules to that plan's
//! existing snapshots with `restic rewrite --forget`. See docs/restic.md "Purging excluded files".

use std::collections::{BTreeSet, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::State;

use super::cache::{AppDb, BackupPlan, FullRepository, MasterKey, PurgeHandle};
use super::repo::{
    ensure_can_delete, run_cancellable_retrying_on_lock, run_restic_unfiltered_blocking, LineSink,
    ResticAttempt, APPEND_ONLY_REPO_ERROR, READ_ONLY_REPO_ERROR,
};
use super::repo_locks::RepoLocks;
use super::snapshot::{build_exclude_args, build_list_file_args, check_retention_scope, non_blank_tags};
use crate::tasks::{emit_cancelling, OperationCtx, TaskKind, TaskOrigin, TaskProgress};

/// At most this many snapshot IDs per `rewrite` process: keeps the command line under Windows'
/// 32K limit and gives Stop a clean point between processes.
const PURGE_CHUNK: usize = 100;
/// How many removed paths the report carries to the frontend.
const REPORT_PATH_CAP: usize = 2000;
/// How many touched snapshots the report carries to the frontend.
const REPORT_SNAPSHOT_CAP: usize = 1000;
/// restic waits this long for another process's lock before failing with "already locked" (the
/// app's own unlock-and-retry still follows). Covers the app's own background reads (a snapshot
/// refresh, an index run's `ls`) landing between chunks or before the prune.
const RETRY_LOCK: [&str; 2] = ["--retry-lock", "1m"];
/// `--max-unused 0`: the default 5% would leave removed data behind in partly-used packs.
const PURGE_PRUNE_ARGS: [&str; 5] = ["prune", "--max-unused", "0", RETRY_LOCK[0], RETRY_LOCK[1]];

const NO_RULES_ERROR: &str = "This plan has no exclude rules that can be applied to existing snapshots.";
const BUSY_ERROR: &str = "A purge is already in progress";
const CANCELLED: &str = "Cancelled";
const RULES_CHANGED_ERROR: &str =
    "This plan's exclude rules changed since the check. Run the check again.";
const UNREADABLE_OUTPUT_ERROR: &str = "Couldn't read restic's output, so no report can be shown. \
    Please report this along with your restic version.";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedRule {
    pub rule: String,
    pub reason: String,
    /// The rest of the rule is still applied (an exclude file with some lines that can't match).
    pub partial: bool,
}

/// What `rewrite` can apply, in the form `backup` passes it (built by the backup's own arg
/// builders so the two can't disagree).
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct PurgeRules {
    pub args: Vec<String>,
    pub skipped: Vec<SkippedRule>,
}

/// `C:\a\b` → `/C/a/b` on Windows. Backup matches such a pattern against the real path, but
/// inside a snapshot the same file is stored as `/C/a/b`, so `rewrite` needs that form.
fn to_tree_pattern(pattern: &str, windows: bool) -> String {
    if !windows {
        return pattern.to_string();
    }
    let (negation, body) = match pattern.strip_prefix('!') {
        Some(rest) => ("!", rest),
        None => ("", pattern),
    };
    let b = body.as_bytes();
    if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b.len() == 2 || b[2] == b'\\' || b[2] == b'/') {
        let drive = (b[0] as char).to_ascii_uppercase();
        let rest = body[2..].replace('\\', "/");
        format!("{negation}/{drive}{rest}")
    } else {
        pattern.to_string()
    }
}

fn starts_with_drive(line: &str) -> bool {
    let line = line.trim().trim_start_matches('!');
    let b = line.as_bytes();
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

pub(crate) fn build_purge_rules(
    plan: &BackupPlan,
    windows: bool,
    read: impl Fn(&str) -> Option<Vec<u8>>,
) -> PurgeRules {
    let mut rules = PurgeRules::default();
    let patterns = build_exclude_args(&plan.excludes, &[], false);
    for pair in patterns.chunks(2) {
        rules.args.push(pair[0].clone());
        rules.args.push(to_tree_pattern(&pair[1], windows));
    }
    let files = build_list_file_args(&[], &plan.exclude_files);
    if windows {
        for pair in files.chunks(2) {
            let has_drive = read(&pair[1])
                .is_some_and(|bytes| String::from_utf8_lossy(&bytes).lines().any(starts_with_drive));
            if has_drive {
                rules.skipped.push(SkippedRule {
                    rule: pair[1].clone(),
                    reason: "Lines starting with a drive letter in this file won't match inside snapshots"
                        .into(),
                    partial: true,
                });
            }
        }
    }
    rules.args.extend(files);
    for marker in plan.exclude_if_present.iter().map(|m| m.trim()) {
        if !marker.is_empty() && !marker.starts_with('#') {
            rules.skipped.push(SkippedRule {
                rule: format!("Exclude if present: {marker}"),
                reason: "Only works during a backup".into(),
                partial: false,
            });
        }
    }
    if plan.exclude_caches {
        rules.skipped.push(SkippedRule {
            rule: "Exclude cache directories".into(),
            reason: "Only works during a backup".into(),
            partial: false,
        });
    }
    rules
}

fn describe_rules(args: &[String]) -> Vec<String> {
    args.chunks(2)
        .map(|pair| match pair[0].as_str() {
            "--exclude-file" => format!("Exclude file: {}", pair[1]),
            "--iexclude-file" => format!("Exclude file (ignoring case): {}", pair[1]),
            _ => pair[1].clone(),
        })
        .collect()
}

/// Selects the plan's snapshots the way retention does (`build_retention_args`): the non-blank
/// tags comma-joined (all of them), else one `--path` per source. A plan with neither would
/// select the whole repository and is refused.
pub(crate) fn build_scope_args(plan: &BackupPlan) -> Result<Vec<String>, String> {
    check_retention_scope(&plan.tags, &plan.paths).map_err(|_| {
        "This plan has no tags or source paths to identify its snapshots. Add a tag to the plan."
            .to_string()
    })?;
    let tags = non_blank_tags(&plan.tags);
    if !tags.is_empty() {
        return Ok(vec!["--tag".into(), tags.join(",")]);
    }
    Ok(plan.paths.iter().flat_map(|p| ["--path".to_string(), p.clone()]).collect())
}

/// The only place `rewrite` args are built. It always carries explicit snapshot IDs, because a
/// `rewrite` with no ID and no filter rewrites **every** snapshot in the repository.
pub(crate) fn build_rewrite_args(rules: &[String], ids: &[String], dry_run: bool) -> Result<Vec<String>, String> {
    if ids.is_empty() || ids.iter().any(|id| id.trim().is_empty()) {
        return Err("No snapshots to purge.".into());
    }
    if rules.is_empty() {
        return Err(NO_RULES_ERROR.into());
    }
    // -vv: restic 0.20 prints the excluded paths only at this level.
    let mut args = vec!["rewrite".to_string(), "--forget".into(), "-vv".into()];
    if dry_run {
        args.push("--dry-run".into());
    } else {
        // A dry run takes no lock, so only the real run has one to wait for.
        args.extend(RETRY_LOCK.iter().map(|s| s.to_string()));
    }
    args.extend(rules.iter().cloned());
    args.extend(ids.iter().cloned());
    Ok(args)
}

/// `snapshot 1a2b3c4d of [...] at ...` — printed as restic starts each snapshot.
fn header_id(line: &str) -> Option<&str> {
    let rest = line.strip_prefix("snapshot ")?;
    let (id, tail) = rest.split_once(' ')?;
    (id.len() >= 8 && id.bytes().all(|b| b.is_ascii_hexdigit()) && tail.starts_with("of [")).then_some(id)
}

/// restic 0.20 prints excluded paths as Go-quoted strings; 0.17/0.18 print them raw. A raw
/// path always starts with `/`, so a leading quote is unambiguous.
fn unquote_path(s: &str) -> String {
    let Some(inner) = s.strip_prefix('"').and_then(|s| s.strip_suffix('"')) else {
        return s.to_string();
    };
    let mut out: Vec<u8> = Vec::with_capacity(inner.len());
    let mut chars = inner.chars();
    let push = |out: &mut Vec<u8>, c: char| {
        let mut buf = [0u8; 4];
        out.extend_from_slice(c.encode_utf8(&mut buf).as_bytes());
    };
    let hex = |chars: &mut std::str::Chars, n: usize| {
        let digits: String = chars.take(n).collect();
        u32::from_str_radix(&digits, 16).ok()
    };
    while let Some(c) = chars.next() {
        if c != '\\' {
            push(&mut out, c);
            continue;
        }
        match chars.next() {
            Some('n') => out.push(b'\n'),
            Some('t') => out.push(b'\t'),
            Some('r') => out.push(b'\r'),
            Some('a') => out.push(7),
            Some('b') => out.push(8),
            Some('f') => out.push(12),
            Some('v') => out.push(11),
            Some('x') => {
                if let Some(v) = hex(&mut chars, 2) {
                    out.push(v as u8);
                }
            }
            Some(u @ ('u' | 'U')) => {
                if let Some(c) = hex(&mut chars, if u == 'u' { 4 } else { 8 }).and_then(char::from_u32) {
                    push(&mut out, c);
                }
            }
            Some(other) => push(&mut out, other),
            None => {}
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// What the `-vv` output of one or more `rewrite` runs says. Unknown lines are ignored.
#[derive(Debug, Default)]
pub(crate) struct RewriteLog {
    pub seen: u32,
    pub changed: HashSet<String>,
    pub emptied: HashSet<String>,
    pub removed: BTreeSet<String>,
    current: Option<String>,
}

impl RewriteLog {
    /// Returns true for a snapshot header line.
    pub(crate) fn line(&mut self, line: &str) -> bool {
        if let Some(id) = header_id(line) {
            self.seen += 1;
            self.current = Some(id.to_string());
            return true;
        }
        let Some(current) = self.current.clone() else { return false };
        if let Some(path) = line.strip_prefix("excluding ") {
            self.removed.insert(unquote_path(path));
        } else if line == "would delete empty snapshot" || line.starts_with("removed empty snapshot") {
            self.changed.insert(current.clone());
            self.emptied.insert(current);
        } else if line == "would save new snapshot" || line.starts_with("saved new snapshot") {
            self.changed.insert(current);
        }
        false
    }
}

/// Change detector for "the rules changed since the check": the rule args plus the contents of
/// each exclude file. Change detection, not security.
pub(crate) fn rules_fingerprint(rules: &PurgeRules, read: impl Fn(&str) -> Option<Vec<u8>>) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    rules.args.hash(&mut h);
    for pair in rules.args.chunks(2) {
        if pair[0].ends_with("exclude-file") {
            read(&pair[1]).hash(&mut h);
        }
    }
    format!("{:016x}", h.finish())
}

/// The checked snapshots that had a match, as full IDs (restic's headers print the short form).
/// The real run rewrites only these: a snapshot never changes, so under the same rules (pinned
/// by the fingerprint) one without a match in the check can't gain one.
pub(crate) fn matching_ids(ids: &[String], changed: &HashSet<String>) -> Vec<String> {
    ids.iter()
        .filter(|id| changed.iter().any(|short| id.starts_with(short.as_str())))
        .cloned()
        .collect()
}

/// What a real run that didn't finish reports. `started` is how many snapshots restic began on:
/// with none, nothing can have changed, so the plain error is shown.
fn stopped_message(error: String, changed: u32, scanned: u32, started: u32) -> String {
    if started == 0 {
        return error;
    }
    let cancelled = error == CANCELLED;
    let progress = if changed == 0 {
        format!("{} before any snapshot was replaced.", if cancelled { "Stopped" } else { "Failed" })
    } else {
        format!("Changed {changed} of {scanned} snapshots before stopping.")
    };
    // restic may have saved a new snapshot without removing the old one. Running again rewrites
    // the old one into a second copy with a different ID, which nothing collapses.
    let message = format!(
        "{progress} Run the purge again to finish. If one snapshot then appears twice, the two \
         are identical and you can delete either one."
    );
    if cancelled {
        message
    } else {
        format!("{error}\n\n{message}")
    }
}

/// IDs present before and gone after: the snapshots that were actually rewritten or removed.
pub(crate) fn replaced_ids(before: &[String], after: &[String]) -> Vec<String> {
    let after: HashSet<&String> = after.iter().collect();
    before.iter().filter(|id| !after.contains(id)).cloned().collect()
}

/// One entry of `snapshots --json`. Only `id` is required: every other field is optional so an
/// odd or older restic output can never fail a listing that would otherwise work.
#[derive(Debug, Clone, Deserialize)]
pub(crate) struct ListedSnapshot {
    id: String,
    #[serde(default)]
    time: Option<String>,
    #[serde(default)]
    hostname: Option<String>,
    #[serde(default)]
    paths: Option<Vec<String>>,
    #[serde(default)]
    tags: Option<Vec<String>>,
}

fn ids_of(listed: &[ListedSnapshot]) -> Vec<String> {
    listed.iter().map(|s| s.id.clone()).collect()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TouchedSnapshot {
    pub id: String,
    pub short_id: String,
    pub time: String,
    pub hostname: String,
    pub paths: Vec<String>,
    pub tags: Vec<String>,
    /// The rewrite would leave it empty, so restic would delete it.
    pub emptied: bool,
}

/// The listed snapshots the dry run matched, in listing order (the frontend sorts).
pub(crate) fn touched_snapshots(
    listed: &[ListedSnapshot],
    changed_ids: &[String],
    emptied: &HashSet<String>,
) -> Vec<TouchedSnapshot> {
    let changed: HashSet<&str> = changed_ids.iter().map(String::as_str).collect();
    listed
        .iter()
        .filter(|s| changed.contains(s.id.as_str()))
        .take(REPORT_SNAPSHOT_CAP)
        .map(|s| TouchedSnapshot {
            id: s.id.clone(),
            short_id: s.id.chars().take(8).collect(),
            time: s.time.clone().unwrap_or_default(),
            hostname: s.hostname.clone().unwrap_or_default(),
            paths: s.paths.clone().unwrap_or_default(),
            tags: s.tags.clone().unwrap_or_default(),
            emptied: emptied.iter().any(|short| s.id.starts_with(short.as_str())),
        })
        .collect()
}

fn read_file(path: &str) -> Option<Vec<u8>> {
    std::fs::read(path).ok()
}

async fn list_snapshots(
    repo: &FullRepository,
    restic_path: &str,
    scope: &[String],
) -> Result<(Vec<ListedSnapshot>, String), String> {
    let mut args = vec!["snapshots".to_string(), "--json".to_string()];
    args.extend(scope.iter().cloned());
    let json = run_restic_unfiltered_blocking(repo.clone(), args, restic_path.to_string()).await?;
    let listed: Option<Vec<ListedSnapshot>> =
        serde_json::from_str(&json).map_err(|e| format!("Couldn't read the snapshot list: {e}"))?;
    Ok((listed.unwrap_or_default(), json))
}

fn load_plan(db: &AppDb, plan_id: &str) -> Result<BackupPlan, String> {
    db.list_backup_plans()?
        .into_iter()
        .find(|p| p.id == plan_id)
        .ok_or_else(|| "This backup plan no longer exists.".to_string())
}

async fn ensure_reachable(repo: &FullRepository, restic_path: &str) -> Result<(), String> {
    if !crate::cache_warmer::is_remote(&repo.path) {
        return Ok(());
    }
    let (repo, restic_path) = (repo.clone(), restic_path.to_string());
    tauri::async_runtime::spawn_blocking(move || {
        super::repo::check_reachable(&repo, &restic_path, super::repo::REACHABILITY_TIMEOUT, "the purge")
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Holds the app-wide "a check or purge is running" flag.
struct BusyGuard<'a>(&'a AtomicBool);

impl<'a> BusyGuard<'a> {
    fn claim(flag: &'a AtomicBool) -> Result<Self, String> {
        flag.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .map_err(|_| BUSY_ERROR.to_string())?;
        Ok(Self(flag))
    }
}

impl Drop for BusyGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

async fn wait_for_cancel(cancelled: &AtomicBool) {
    while !cancelled.load(Ordering::SeqCst) {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
}

/// Lets Stop abandon a step that can't be killed (the reachability check, a snapshot listing).
/// The restic process behind it ends by itself. Never use it for the listing after a rewrite:
/// the cache is updated from that one.
async fn unless_cancelled<T>(
    cancelled: &AtomicBool,
    step: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
    tokio::select! {
        result = step => result,
        _ = wait_for_cancel(cancelled) => Err(CANCELLED.to_string()),
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PurgeSummary {
    pub rules: Vec<String>,
    pub skipped: Vec<SkippedRule>,
    /// "tags" or "paths".
    pub scope_kind: String,
    pub scoped_count: u32,
    pub total_count: u32,
    pub blocked_reason: Option<String>,
}

/// What the dialog shows before anything runs. The plan comes from the database, never from the
/// frontend, so unsaved editor changes can't be applied.
#[tauri::command]
pub async fn get_purge_summary(
    db: State<'_, AppDb>,
    master_key: State<'_, MasterKey>,
    repo_locks: State<'_, RepoLocks>,
    plan_id: String,
) -> Result<PurgeSummary, String> {
    let plan = load_plan(&db, &plan_id)?;
    let key = master_key.get()?;
    let repo = db.get_full_repo(&plan.repo_id, &key)?;
    let rules = build_purge_rules(&plan, cfg!(windows), read_file);
    let scope = build_scope_args(&plan);
    let mut summary = PurgeSummary {
        rules: describe_rules(&rules.args),
        skipped: rules.skipped,
        scope_kind: if non_blank_tags(&plan.tags).is_empty() { "paths" } else { "tags" }.to_string(),
        scoped_count: 0,
        total_count: db.get_snapshots_vec(&plan.repo_id)?.len() as u32,
        blocked_reason: None,
    };
    summary.blocked_reason = if repo.read_only {
        Some(READ_ONLY_REPO_ERROR.to_string())
    } else if repo.append_only {
        Some(APPEND_ONLY_REPO_ERROR.to_string())
    } else if rules.args.is_empty() {
        Some(NO_RULES_ERROR.to_string())
    } else {
        scope.clone().err()
    };
    if summary.blocked_reason.is_some() {
        return Ok(summary);
    }
    let restic_path = super::get_restic_path(&db);
    ensure_reachable(&repo, &restic_path).await?;
    let _rg = repo_locks.read(&repo.path);
    let (listed, _) = list_snapshots(&repo, &restic_path, &scope?).await?;
    summary.scoped_count = listed.len() as u32;
    Ok(summary)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PurgeCheck {
    /// How many snapshots the check read.
    pub scanned: u32,
    /// The ones with a match, which are all the purge needs to rewrite.
    pub changed_ids: Vec<String>,
    /// Details of the changed ones for the report (capped).
    pub changed_snapshots: Vec<TouchedSnapshot>,
    pub fingerprint: String,
    pub emptied: u32,
    pub removed_paths: Vec<String>,
    pub removed_total: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckedSet {
    pub snapshot_ids: Vec<String>,
    pub fingerprint: String,
}

/// Runs `rewrite` over `ids` in chunks, feeding `log` and reporting "N of M snapshots".
#[allow(clippy::too_many_arguments)]
async fn rewrite_chunks(
    restic_path: &str,
    repo: &FullRepository,
    handle: &PurgeHandle,
    rules: &[String],
    ids: &[String],
    dry_run: bool,
    log: &Arc<Mutex<RewriteLog>>,
    progress: &crate::tasks::TaskProgressEmitter<tauri::AppHandle>,
) -> Result<(), String> {
    let total = ids.len() as u64;
    let emit = |done: u64| TaskProgress { items_done: Some(done), items_total: Some(total), ..Default::default() };
    progress.emit(emit(0));
    for chunk in ids.chunks(PURGE_CHUNK) {
        if handle.cancelled.load(Ordering::SeqCst) {
            return Err(CANCELLED.to_string());
        }
        let args = build_rewrite_args(rules, chunk, dry_run)?;
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let (sink_log, sink_progress) = (Arc::clone(log), progress.clone());
        let sink: LineSink = Arc::new(move |line: &str| {
            let mut log = sink_log.lock().unwrap_or_else(|e| e.into_inner());
            if log.line(line) {
                sink_progress.emit(TaskProgress {
                    items_done: Some(u64::from(log.seen).saturating_sub(1)),
                    items_total: Some(total),
                    ..Default::default()
                });
            }
        });
        let attempt = run_cancellable_retrying_on_lock(
            restic_path,
            repo,
            &arg_refs,
            &handle.child,
            &handle.cancelled,
            Some(sink),
            "Purge",
        )
        .await?;
        match attempt {
            ResticAttempt::Success => {}
            ResticAttempt::Cancelled => return Err(CANCELLED.to_string()),
            ResticAttempt::Failed(e) => return Err(e),
        }
    }
    progress.emit(emit(total));
    Ok(())
}

fn finish<T>(ctx: OperationCtx<tauri::AppHandle>, handle: &PurgeHandle, result: &Result<T, String>) {
    match result {
        Ok(_) => ctx.finished(),
        Err(_) if handle.cancelled.load(Ordering::SeqCst) => ctx.cancelled(),
        Err(e) => ctx.failed(e.clone()),
    }
}

/// The dry run: what `run_purge` would remove, from restic's own matching. Takes no restic lock,
/// so backups carry on meanwhile.
#[tauri::command]
pub async fn check_purge(
    app: tauri::AppHandle,
    db: State<'_, AppDb>,
    master_key: State<'_, MasterKey>,
    repo_locks: State<'_, RepoLocks>,
    handle: State<'_, PurgeHandle>,
    plan_id: String,
) -> Result<PurgeCheck, String> {
    let _busy = BusyGuard::claim(&handle.busy)?;
    handle.cancelled.store(false, Ordering::SeqCst);
    let plan = load_plan(&db, &plan_id)?;
    let ctx = OperationCtx::new(
        app,
        TaskKind::PurgeCheck,
        plan.repo_id.clone(),
        Some(plan.id.clone()),
        TaskOrigin::Manual,
        Some(handle.current_task.clone()),
    );
    let progress = ctx.progress_emitter();

    let result: Result<PurgeCheck, String> = async {
        let key = master_key.get()?;
        let repo = db.get_full_repo(&plan.repo_id, &key)?;
        ensure_can_delete(&repo)?;
        let rules = build_purge_rules(&plan, cfg!(windows), read_file);
        let scope = build_scope_args(&plan)?;
        let restic_path = super::get_restic_path(&db);
        unless_cancelled(&handle.cancelled, ensure_reachable(&repo, &restic_path)).await?;
        let _rg = repo_locks.read(&repo.path);
        let fingerprint = rules_fingerprint(&rules, read_file);
        let (listed, _) =
            unless_cancelled(&handle.cancelled, list_snapshots(&repo, &restic_path, &scope)).await?;
        let ids = ids_of(&listed);
        let log = Arc::new(Mutex::new(RewriteLog::default()));
        if !ids.is_empty() {
            rewrite_chunks(&restic_path, &repo, &handle, &rules.args, &ids, true, &log, &progress).await?;
        }
        let log = log.lock().unwrap_or_else(|e| e.into_inner());
        // Never show an empty report because the output changed shape under us.
        if log.seen as usize != ids.len() {
            return Err(UNREADABLE_OUTPUT_ERROR.to_string());
        }
        let changed_ids = matching_ids(&ids, &log.changed);
        Ok(PurgeCheck {
            scanned: ids.len() as u32,
            changed_snapshots: touched_snapshots(&listed, &changed_ids, &log.emptied),
            changed_ids,
            fingerprint,
            emptied: log.emptied.len() as u32,
            removed_total: log.removed.len() as u64,
            removed_paths: log.removed.iter().take(REPORT_PATH_CAP).cloned().collect(),
        })
    }
    .await;

    finish(ctx, &handle, &result);
    result
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PurgeOutcome {
    pub changed: u32,
    pub emptied: u32,
    pub scanned: u32,
    /// Checked snapshots that no longer existed when the purge ran.
    pub skipped_missing: u32,
    pub pruned: bool,
    pub prune_error: Option<String>,
}

/// The real run. `checked` is what the dry run reviewed, or `None` when it was skipped.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // matches the other many-param commands
pub async fn run_purge(
    app: tauri::AppHandle,
    db: State<'_, AppDb>,
    master_key: State<'_, MasterKey>,
    repo_locks: State<'_, RepoLocks>,
    handle: State<'_, PurgeHandle>,
    plan_id: String,
    checked: Option<CheckedSet>,
    prune: bool,
) -> Result<PurgeOutcome, String> {
    let _busy = BusyGuard::claim(&handle.busy)?;
    handle.cancelled.store(false, Ordering::SeqCst);
    let plan = load_plan(&db, &plan_id)?;
    let ctx = OperationCtx::new(
        app.clone(),
        TaskKind::Purge,
        plan.repo_id.clone(),
        Some(plan.id.clone()),
        TaskOrigin::Manual,
        Some(handle.current_task.clone()),
    );
    let progress = ctx.progress_emitter();
    let mut changed = 0u32;

    let result: Result<PurgeOutcome, String> = async {
        let key = master_key.get()?;
        let repo = db.get_full_repo(&plan.repo_id, &key)?;
        ensure_can_delete(&repo)?;
        let scope = build_scope_args(&plan)?;
        let restic_path = super::get_restic_path(&db);
        unless_cancelled(&handle.cancelled, ensure_reachable(&repo, &restic_path)).await?;

        // Raced against Stop: a long backup can hold the repository, and the dialog must not be
        // stuck behind it. `write` claims nothing until it succeeds, so dropping it is safe.
        let _wg = tokio::select! {
            guard = repo_locks.write(&repo.path) => guard,
            _ = wait_for_cancel(&handle.cancelled) => return Err(CANCELLED.to_string()),
        };
        if handle.cancelled.load(Ordering::SeqCst) {
            return Err(CANCELLED.to_string());
        }

        let rules = build_purge_rules(&plan, cfg!(windows), read_file);
        if checked.as_ref().is_some_and(|c| c.fingerprint != rules_fingerprint(&rules, read_file)) {
            return Err(RULES_CHANGED_ERROR.to_string());
        }
        let (listed, _) =
            unless_cancelled(&handle.cancelled, list_snapshots(&repo, &restic_path, &scope)).await?;
        let scoped = ids_of(&listed);
        // Never act on an ID from the frontend that isn't one of this plan's snapshots now.
        let (ids, skipped_missing) = match &checked {
            None => (scoped, 0),
            Some(c) => {
                let current: HashSet<&String> = scoped.iter().collect();
                let ids: Vec<String> =
                    c.snapshot_ids.iter().filter(|id| current.contains(id)).cloned().collect();
                let missing = c.snapshot_ids.len() - ids.len();
                (ids, missing as u32)
            }
        };
        let scanned = ids.len() as u32;

        let log = Arc::new(Mutex::new(RewriteLog::default()));
        let rewrite = if ids.is_empty() {
            Ok(())
        } else {
            rewrite_chunks(&restic_path, &repo, &handle, &rules.args, &ids, false, &log, &progress).await
        };
        let (emptied, started) = {
            let log = log.lock().unwrap_or_else(|e| e.into_inner());
            (log.emptied.len() as u32, log.seen)
        };

        // Always re-list, whatever happened. A failed listing leaves the cache exactly as it
        // was — see docs/decisions.md on never clearing it without a real listing.
        match list_snapshots(&repo, &restic_path, &[]).await {
            Ok((after, json)) => {
                let _ = db.set_snapshots(&plan.repo_id, &json);
                changed = replaced_ids(&ids, &ids_of(&after)).len() as u32;
            }
            Err(_) => changed = log.lock().unwrap_or_else(|e| e.into_inner()).changed.len() as u32,
        }

        if let Err(e) = rewrite {
            return Err(stopped_message(e, changed, scanned, started));
        }

        let mut pruned = false;
        let mut prune_error = None;
        if prune && changed > 0 && handle.cancelled.load(Ordering::SeqCst) {
            prune_error = Some("Stopped before it finished.".into());
        } else if prune && changed > 0 {
            progress.emit(TaskProgress { label: Some("prune".into()), ..Default::default() });
            let attempt = run_cancellable_retrying_on_lock(
                &restic_path,
                &repo,
                &PURGE_PRUNE_ARGS,
                &handle.child,
                &handle.cancelled,
                None,
                "Prune",
            )
            .await;
            match attempt {
                Ok(ResticAttempt::Success) => {
                    let _ = db.record_pruned(&plan.repo_id);
                    pruned = true;
                }
                Ok(ResticAttempt::Cancelled) => prune_error = Some("Stopped before it finished.".into()),
                Ok(ResticAttempt::Failed(e)) => prune_error = Some(e),
                Err(e) => prune_error = Some(e),
            }
        }
        // A prune failure is reported in the outcome, never as a failed purge: the files were
        // removed, and running it again would mislead.
        Ok(PurgeOutcome { changed, emptied, scanned, skipped_missing, pruned, prune_error })
    }
    .await;

    if changed > 0 {
        // Old snapshots' file names leave the local search index now rather than at the next tick.
        let cleanup_app = app.clone();
        tauri::async_runtime::spawn(async move {
            let _ = super::cache::run_cleanup(cleanup_app, TaskOrigin::Background).await;
        });
    }
    // A Stop during the prune leaves `cancelled` set, but the result is Ok: finished.
    finish(ctx, &handle, &result);
    result
}

#[tauri::command]
pub async fn cancel_purge(app: tauri::AppHandle, handle: State<'_, PurgeHandle>) -> Result<(), String> {
    emit_cancelling(&app, &handle.current_task);
    handle.cancelled.store(true, Ordering::SeqCst);
    if let Ok(mut guard) = handle.child.lock() {
        if let Some(child) = guard.as_mut() {
            let _ = child.kill();
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::cache::ExcludeFile;

    fn plan() -> BackupPlan {
        BackupPlan {
            id: "p".into(),
            name: "Plan".into(),
            repo_id: "r".into(),
            paths: vec!["/data".into(), "/etc".into()],
            tags: vec![],
            excludes: vec![],
            exclude_if_present: vec![],
            exclude_caches: false,
            retention: None,
            limit_upload: None,
            limit_download: None,
            webhooks: vec![],
            pack_size: None,
            exclude_cloud_files: false,
            use_fs_snapshot: false,
            files_from: vec![],
            exclude_files: vec![],
        }
    }

    fn strings(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    fn no_file(_: &str) -> Option<Vec<u8>> {
        None
    }

    #[test]
    fn rules_match_what_backup_passes_and_report_what_cannot_apply() {
        let mut p = plan();
        p.excludes = strings(&["  node_modules  ", "# comment", "", "*.log"]);
        p.exclude_if_present = strings(&[".nobackup"]);
        p.exclude_caches = true;
        p.files_from = strings(&["/list.txt"]);
        p.exclude_files = vec![
            ExcludeFile { path: "/a.txt".into(), ignore_case: false },
            ExcludeFile { path: "/b.txt".into(), ignore_case: true },
        ];
        let rules = build_purge_rules(&p, false, no_file);
        assert_eq!(
            rules.args,
            strings(&[
                "--exclude", "node_modules", "--exclude", "*.log",
                "--exclude-file", "/a.txt", "--iexclude-file", "/b.txt",
            ])
        );
        assert_eq!(rules.skipped.len(), 2);
    }

    #[test]
    fn a_plan_with_only_disk_dependent_excludes_has_no_rules() {
        let mut p = plan();
        p.exclude_caches = true;
        assert!(build_purge_rules(&p, false, no_file).args.is_empty());
    }

    #[test]
    fn windows_drive_patterns_use_the_snapshot_form() {
        assert_eq!(to_tree_pattern(r"C:\Users\x\Temp", true), "/C/Users/x/Temp");
        assert_eq!(to_tree_pattern("d:/cache", true), "/D/cache");
        assert_eq!(to_tree_pattern(r"!C:\keep", true), "!/C/keep");
        assert_eq!(to_tree_pattern(r"AppData\Local", true), r"AppData\Local");
        assert_eq!(to_tree_pattern(r"C:\Users", false), r"C:\Users");
    }

    #[test]
    fn windows_flags_an_exclude_file_holding_drive_paths() {
        let mut p = plan();
        p.exclude_files = vec![ExcludeFile { path: "/a.txt".into(), ignore_case: false }];
        let read = |_: &str| Some(b"# x\nC:\\Temp\n".to_vec());
        let rules = build_purge_rules(&p, true, read);
        assert_eq!(rules.skipped.len(), 1);
        assert!(rules.skipped[0].partial);
        assert!(rules.args.contains(&"/a.txt".to_string()), "the file is still passed to restic");
        assert!(build_purge_rules(&p, false, read).skipped.is_empty());
    }

    #[test]
    fn scope_is_the_tags_together_else_each_source_path() {
        let mut p = plan();
        assert_eq!(build_scope_args(&p).unwrap(), strings(&["--path", "/data", "--path", "/etc"]));
        p.tags = strings(&["a", "  ", "b"]);
        assert_eq!(build_scope_args(&p).unwrap(), strings(&["--tag", "a,b"]));
        p.tags = strings(&["  "]);
        p.paths = vec![];
        assert!(build_scope_args(&p).is_err());
    }

    #[test]
    fn rewrite_args_refuse_to_run_without_ids_or_rules() {
        let rules = strings(&["--exclude", "x"]);
        assert!(build_rewrite_args(&rules, &[], false).is_err());
        assert!(build_rewrite_args(&rules, &strings(&[""]), false).is_err());
        assert!(build_rewrite_args(&[], &strings(&["abc"]), false).is_err());
    }

    #[test]
    fn rewrite_args_put_ids_last_and_dry_run_only_when_asked() {
        let rules = strings(&["--exclude", "x"]);
        let ids = strings(&["abc", "def"]);
        assert_eq!(
            build_rewrite_args(&rules, &ids, false).unwrap(),
            strings(&["rewrite", "--forget", "-vv", "--retry-lock", "1m", "--exclude", "x", "abc", "def"])
        );
        assert_eq!(
            build_rewrite_args(&rules, &ids, true).unwrap(),
            strings(&["rewrite", "--forget", "-vv", "--dry-run", "--exclude", "x", "abc", "def"])
        );
    }

    #[test]
    fn purge_prune_reclaims_everything_and_waits_for_locks() {
        assert_eq!(PURGE_PRUNE_ARGS, ["prune", "--max-unused", "0", "--retry-lock", "1m"]);
    }

    fn listed(json: &str) -> Vec<ListedSnapshot> {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn a_listing_with_missing_or_null_fields_still_parses() {
        let l = listed(r#"[{"id":"aa"},{"id":"bb","tags":null,"paths":null,"hostname":null,"time":null}]"#);
        assert_eq!(ids_of(&l), strings(&["aa", "bb"]));
    }

    #[test]
    fn touched_snapshots_are_the_matched_ones_with_their_emptied_flag() {
        let l = listed(
            r#"[
          {"id":"d88eb474aaaa","time":"2026-12-19T14:32:57-08:00","hostname":"h","paths":["/x"],"tags":["t"]},
          {"id":"05566136bbbb","time":"2026-12-19T14:32:58-08:00","hostname":"h","paths":["/x"]},
          {"id":"b0b185fccccc","time":"2026-12-19T14:32:59-08:00","hostname":"h","paths":["/y"]}]"#,
        );
        let changed = strings(&["d88eb474aaaa", "05566136bbbb"]);
        let emptied: HashSet<String> = ["05566136".to_string()].into();
        let t = touched_snapshots(&l, &changed, &emptied);
        assert_eq!(t.iter().map(|s| s.short_id.as_str()).collect::<Vec<_>>(), ["d88eb474", "05566136"]);
        assert_eq!((t[0].emptied, t[1].emptied), (false, true));
        assert_eq!(t[0].tags, strings(&["t"]));
        assert!(t[1].tags.is_empty());
    }

    fn parse(output: &str) -> RewriteLog {
        let mut log = RewriteLog::default();
        for line in output.lines() {
            log.line(line);
        }
        log
    }

    // Captured from `rewrite --forget -vv --dry-run` with restic 0.20.0.
    const DRY_RUN: &str = r#"create exclusive lock for repository

snapshot d88eb474 of [/private/tmp/src] at 2026-12-19 14:32:57.320195 -0800 PST by me@host
excluding "/src/proj/app/x.log"
excluding "/src/proj/node_modules"
would save new snapshot
would remove old snapshot

snapshot 05566136 of [/private/tmp/src] at 2026-12-19 14:32:58.175017 -0800 PST by me@host
excluding "/src/proj/node_modules"
would save new snapshot
would remove old snapshot

snapshot b0b185fc of [/private/tmp/other] at 2026-12-19 14:32:59.793459 -0800 PST by me@host

would modify 2 snapshots"#;

    #[test]
    fn parses_a_dry_run() {
        let log = parse(DRY_RUN);
        assert_eq!(log.seen, 3);
        assert_eq!(log.changed.len(), 2);
        assert!(log.emptied.is_empty());
        assert_eq!(
            log.removed.into_iter().collect::<Vec<_>>(),
            strings(&["/src/proj/app/x.log", "/src/proj/node_modules"])
        );
    }

    #[test]
    fn parses_the_unquoted_paths_and_empty_snapshots_of_older_restic() {
        let log = parse(
            "snapshot aaaaaaaa of [/x] at now by me\nexcluding /x/a b\nwould delete empty snapshot\n\
             snapshot bbbbbbbb of [/x] at now by me\nremoved empty snapshot bbbbbbbb",
        );
        assert_eq!(log.changed.len(), 2);
        assert_eq!(log.emptied.len(), 2);
        assert!(log.removed.contains("/x/a b"));
    }

    #[test]
    fn unquotes_restic_path_quoting() {
        assert_eq!(unquote_path(r#""/a/back\\slash\"q\ttab\nnl""#), "/a/back\\slash\"q\ttab\nnl");
        assert_eq!(unquote_path(r#""/a/é 日本\x01\u00e9""#), "/a/é 日本\u{1}é");
        assert_eq!(unquote_path("/plain/path"), "/plain/path");
    }

    #[test]
    fn a_path_that_looks_like_a_header_is_not_one() {
        assert!(header_id("snapshot of my things").is_none());
        assert!(header_id("excluding /snapshot 12345678 of [x]").is_none());
    }

    #[test]
    fn fingerprint_tracks_rules_and_exclude_file_contents() {
        let rules = PurgeRules { args: strings(&["--exclude-file", "/a"]), skipped: vec![] };
        let one = rules_fingerprint(&rules, |_| Some(b"x".to_vec()));
        assert_eq!(one, rules_fingerprint(&rules, |_| Some(b"x".to_vec())));
        assert_ne!(one, rules_fingerprint(&rules, |_| Some(b"y".to_vec())));
        let other = PurgeRules { args: strings(&["--exclude", "x"]), skipped: vec![] };
        assert_ne!(one, rules_fingerprint(&other, no_file));
    }

    #[test]
    fn only_snapshots_with_a_match_are_handed_to_the_real_run() {
        let ids = strings(&["d88eb474aaaa", "05566136bbbb", "b0b185fccccc"]);
        assert_eq!(matching_ids(&ids, &parse(DRY_RUN).changed), strings(&["d88eb474aaaa", "05566136bbbb"]));
    }

    #[test]
    fn a_stop_before_restic_started_on_a_snapshot_is_just_cancelled() {
        assert_eq!(stopped_message(CANCELLED.into(), 0, 5, 0), CANCELLED);
        assert_eq!(stopped_message("boom".into(), 0, 5, 0), "boom");
    }

    #[test]
    fn a_stop_or_failure_with_nothing_replaced_still_warns_of_a_duplicate() {
        let stopped = stopped_message(CANCELLED.into(), 0, 5, 1);
        assert!(stopped.starts_with("Stopped before any snapshot"));
        assert!(stopped.contains("delete either one"));
        assert!(stopped_message("boom".into(), 0, 5, 1).starts_with("boom\n\nFailed before"));
    }

    #[test]
    fn a_partial_run_reports_how_far_it_got() {
        assert!(stopped_message(CANCELLED.into(), 2, 5, 3).starts_with("Changed 2 of 5"));
        assert!(stopped_message("boom".into(), 2, 5, 3).starts_with("boom\n\nChanged 2 of 5"));
    }

    #[test]
    fn replaced_ids_are_those_gone_afterwards() {
        assert_eq!(replaced_ids(&strings(&["a", "b"]), &strings(&["b", "c"])), strings(&["a"]));
    }

    /// The argument builder and parser against a real restic:
    /// `cargo test live_purge -- --ignored` (skips nothing; needs `restic` on PATH).
    #[cfg(unix)]
    #[test]
    #[ignore = "needs a real restic binary"]
    fn live_purge_round_trip() {
        let dir = std::env::temp_dir().join(format!("resty-purge-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let src = dir.join("src");
        std::fs::create_dir_all(src.join("node_modules")).unwrap();
        std::fs::write(src.join("node_modules/m.js"), "m").unwrap();
        std::fs::write(src.join("odd \"name\" é\\x.log"), "l").unwrap();
        std::fs::write(src.join("keep"), "k").unwrap();
        let restic = |args: &[String]| {
            let out = std::process::Command::new("restic")
                .args(args)
                .env("RESTIC_REPOSITORY", dir.join("repo"))
                .env("RESTIC_PASSWORD", "x")
                .env("RESTIC_CACHE_DIR", dir.join("cache"))
                .env_remove("RESTIC_HOST")
                .output()
                .unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8_lossy(&out.stdout).into_owned()
        };
        restic(&strings(&["init"]));
        let source = src.to_string_lossy().into_owned();
        restic(&["backup".to_string(), source.clone()]);
        restic(&["backup".to_string(), source.clone()]);
        let ids = || -> Vec<String> {
            let listed: Vec<ListedSnapshot> =
                serde_json::from_str(&restic(&strings(&["snapshots", "--json"]))).unwrap();
            listed.into_iter().map(|s| s.id).collect()
        };
        let before = ids();
        let rules = strings(&["--exclude", "node_modules", "--exclude", "*.log"]);
        let expected = [format!("{source}/node_modules"), format!("{source}/odd \"name\" é\\x.log")];

        for dry_run in [true, false] {
            let log = parse(&restic(&build_rewrite_args(&rules, &before, dry_run).unwrap()));
            assert_eq!((log.seen, log.changed.len()), (2, 2), "dry_run={dry_run}");
            assert_eq!(log.removed.iter().cloned().collect::<Vec<_>>(), expected);
            assert_eq!(replaced_ids(&before, &ids()).len(), if dry_run { 0 } else { 2 });
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn stop_abandons_a_step_that_is_still_waiting() {
        let cancelled = AtomicBool::new(true);
        let step = std::future::pending::<Result<(), String>>();
        assert_eq!(unless_cancelled(&cancelled, step).await, Err(CANCELLED.to_string()));
    }

    #[test]
    fn only_one_check_or_purge_at_a_time() {
        let flag = AtomicBool::new(false);
        let first = BusyGuard::claim(&flag).unwrap();
        assert!(BusyGuard::claim(&flag).is_err());
        drop(first);
        assert!(BusyGuard::claim(&flag).is_ok());
    }
}
