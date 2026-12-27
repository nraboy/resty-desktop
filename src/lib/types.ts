export interface Repository {
  id: string;
  name: string;
  path: string;
  /** When true, every restic call for this repo carries --no-lock and every
   * write-type command (backup, forget/retention, prune, tag, delete, unlock,
   * being a mirror/copy destination) is refused — see CLAUDE.md's Restic
   * Integration section. A read-only repo may still be a mirror/copy *source*. */
  readOnly: boolean;
  /** The `rest:` server runs `rest-server --append-only`: it refuses deleting or modifying
   * existing data, so forget / prune / tag / retention are disabled for this repo (backups,
   * restores and copying into it still work). Set by the user or by the connection test's
   * detection — see AppendOnlyField, repo.rs's ensure_can_delete and docs/restic.md. */
  appendOnly: boolean;
  /** `--insecure-tls`: restic skips TLS certificate verification for this repo (a
   * `rest:https://` server with a self-signed certificate, say). The user's explicit
   * acknowledgement — see InsecureTlsField and docs/restic.md. */
  insecureTls: boolean;
  /** When true, retention runs plain `forget` (no `--prune`) for this repo; storage is
   * reclaimed only by an explicit prune. Lives on the repo because early-deletion fees
   * depend on where it is stored. Prune All still prunes it. */
  deferPrune: boolean;
  /** Unix seconds of the last successful prune the app ran, or null if never. */
  lastPrunedAt: number | null;
}

// Result of an auto-unlock attempt at startup (try_auto_unlock, auth.rs). `reason` is a
// machine-readable code ("" | "denied" | "stale") — AuthPage.tsx owns the actual display copy,
// see App.tsx's mapping.
export interface AutoUnlockResult {
  unlocked: boolean;
  reason: string;
}

const REMOTE_PREFIXES = ["s3:", "sftp:", "rest:", "azure:", "gs:", "b2:", "rclone:"];
export function isRemoteRepo(path: string): boolean {
  return REMOTE_PREFIXES.some((p) => path.startsWith(p));
}

// Input for creating a repository (addRepo/initRepo) — mirrors src-tauri's
// NewRepoInput struct (repo.rs) field-for-field, camelCase over the wire.
// `credentials` is a list of (envVarName, value) pairs, e.g.
// [["B2_ACCOUNT_ID", "…"], ["B2_ACCOUNT_KEY", "…"]] — empty means "use restic's own
// credential chain" (ambient mode; see lib/backends.ts and CLAUDE.md).
export interface NewRepoInput {
  id: string;
  name: string;
  path: string;
  password: string;
  readOnly?: boolean;
  insecureTls?: boolean;
  appendOnly?: boolean;
  credentials?: [string, string][];
}

export interface Snapshot {
  id: string;
  short_id: string;
  time: string;
  hostname: string;
  username?: string;
  paths: string[];
  tags?: string[];
  /** Logical size in bytes, from the backup summary restic ≥0.17 embeds in
   *  `snapshots --json`. `null`/`undefined` for a snapshot recorded without a summary
   *  (older restic, or some `copy` operations) — rendered as an em dash. */
  size?: number | null;
}

export interface FileEntry {
  name: string;
  path: string;
  type: "file" | "dir" | "symlink" | "other";
  size?: number;
  mtime?: string;
  mode?: number;
}

// A file match from a repo-wide search, attributed to the (newest) snapshot
// containing it so the frontend can open the correct BrowsePage.
export interface RepoFileHit {
  name: string;
  path: string;
  type: "file" | "dir" | "symlink" | "other";
  size?: number;
  mtime?: string;
  mode?: number;
  snapshotId: string;
  snapshotShortId: string;
}

export interface ResticStats {
  total_size: number;
  total_file_count: number;
  snapshots_count: number;
  /** Bytes actually stored (post-dedup, post-compression), from a second `restic stats
   *  --mode raw-data` call. `null`/`undefined` for a legacy cache row, or when the raw-data
   *  call failed on the most recent refresh — that failure is non-fatal, so the rest of the
   *  stats still populate. See `formatRepoSize` in `lib/format.ts`. */
  raw_size?: number | null;
  /** Unix-seconds timestamp of when this value was cached. Stats are manual-refresh-only
   *  (no background eviction) — this powers the "Refreshed …" label on RepositoriesPage. */
  cached_at?: number | null;
}

export interface SnapshotStats {
  totalSize: number;
  totalFileCount: number;
}

/** Global notification toggles, gating the `.show()` sites in execute_backup (Rust) —
 * see notify.rs. Applies to manual and scheduled backups alike; muting a category only hides
 * the desktop notification, never the Recent Logs entry or Activity panel event. */
export interface NotificationSettings {
  started: boolean;
  successChanged: boolean;
  successUnchanged: boolean;
  failures: boolean;
  /** Backup saved its snapshot but couldn't read some files, or skipped a missing source. */
  warnings: boolean;
}

export interface DbSize {
  totalBytes: number;
  reclaimableBytes: number;
}

export interface BackupHistoryEntry {
  id: string;
  repoId: string;
  repoName?: string;
  planId?: string;
  planName?: string;
  snapshotId?: string;
  startedAt: number;
  durationSeconds: number;
  filesNew: number;
  filesChanged: number;
  bytesAdded: number;
  error?: string;
  /** Issues on a run that still saved its snapshot (restic exit 3); 0 on a clean run. The
   *  detail list is fetched on demand with `getBackupWarnings`. */
  warningCount: number;
  /** Subset of `warningCount`: plan source paths that no longer exist. */
  missingSourceCount: number;
}

/** Newest backup attempt for one plan (manual or scheduled) — see list_plan_last_runs. */
export interface PlanLastRun {
  planId: string;
  startedAt: number;
  error?: string;
  warningCount: number;
  missingSourceCount: number;
}

/** One unreadable file restic reported, or a plan source path that doesn't exist. */
export interface BackupWarning {
  item: string;
  message: string;
  missingSource: boolean;
}

/** What a completed backup (restic exit 0 or 3) reports, carried on its BackupRunResult. */
export interface BackupOutcome {
  snapshotId?: string;
  warningCount: number;
  missingSourceCount: number;
  warnings: BackupWarning[];
  /** True when retention must not follow (see `retentionSkippedReason`). */
  retentionSkipped: boolean;
  /** Why: a whole source path was missing (transient — retention resumes after the next
   * complete backup) or the repo is append-only (permanent). */
  retentionSkippedReason?: RetentionSkipReason | null;
}

export type RetentionSkipReason = "missingSource" | "appendOnly";

/** Result of `detectAppendOnly` (rest_probe.rs): what the server's answer to a harmless
 * DELETE of a nonexistent blob says about `--append-only`. */
export interface AppendOnlyProbe {
  status: "appendOnly" | "notAppendOnly" | "undetermined";
  detail: string;
}

/** Sentinel `error` value for a genuinely cancelled backup — see snapshot.rs's
 *  execute_backup Err branch, the only writer of this field. Distinguishes a
 *  cancellation from a real failure so Recent Logs / LogsPage can render it
 *  neutrally rather than as an error. */
export const CANCELLED_BACKUP_ERROR = "Cancelled";

/** One run in the backup queue (backup_queue.rs). */
export interface BackupRun {
  operationId: string;
  planId: string;
  planName: string;
  repoId: string;
  origin: TaskOrigin;
  scheduleId?: string | null;
}

export type BackupRunPhase = "backup" | "retention" | "waitingForRepo";

export interface RunningBackupRun extends BackupRun {
  phase: BackupRunPhase;
  /** Unix seconds. */
  startedAt: number;
}

export interface QueuedBackupRun extends BackupRun {
  /** Ahead of every waiting scheduled run. */
  priority: boolean;
}

export interface BackupQueueSnapshot {
  revision: number;
  running: RunningBackupRun | null;
  queued: QueuedBackupRun[];
}

/** Emitted as `backup:run-finished` once for every run that leaves the queue. */
export interface BackupRunResult {
  operationId: string;
  planId: string;
  status: "completed" | "failed" | "cancelled";
  outcome?: BackupOutcome | null;
  error?: string | null;
  retentionError?: string | null;
}

export interface RestoreProgress {
  repoId: string;
  snapshotId: string;
  percentDone: number;
  filesRestored: number;
  totalFiles: number;
  bytesRestored: number;
  totalBytes: number;
  secondsElapsed: number;
}

export interface IndexProgress {
  cached: number;
  total: number;
}

/** Returned by `get_active_index_batch` — whether a repo already has an "Index All" batch
 *  queued or running, so a page that just (re)mounted can restore state it may have missed
 *  live `task` events for. See browse.rs's ActiveIndexBatchStatus. */
export interface ActiveIndexBatchStatus {
  operationId: string;
  started: boolean;
  /** The exact snapshot ids this batch covers — lets a page that just (re)mounted
   *  cross-reference against its own already-fetched index-status map to restore accurate
   *  local progress instead of only knowing "a batch exists." See browse.rs's
   *  ActiveIndexBatchStatus/BatchCancel::target_ids. */
  targetIds: string[];
}

/** Sentinel error returned by `index_snapshots_batch` when the repo already has a batch
 *  queued or running — matches browse.rs's `INDEX_BATCH_ALREADY_ACTIVE_ERROR` exactly, same
 *  pattern as `CANCELLED_BACKUP_ERROR` below. Lets a caller resync (re-adopt the real batch's
 *  state) instead of treating this as a genuine failure. */
export const INDEX_BATCH_ALREADY_ACTIVE_ERROR = "IndexBatchAlreadyActive";

/** Sentinel error returned by `mirror_repo` when the exact same `(srcRepoId, destRepoId)`
 *  pair already has a mirror queued or running — matches snapshot.rs's
 *  `MIRROR_ALREADY_ACTIVE_ERROR` exactly, same pattern as `INDEX_BATCH_ALREADY_ACTIVE_ERROR`
 *  above. A different source or a different destination is not a duplicate and queues
 *  normally — see `mirror_repo`'s doc comment. */
export const MIRROR_ALREADY_ACTIVE_ERROR = "MirrorAlreadyActive";

// Unified operation lifecycle event bus (Tauri event name "task") — see
// tasks.rs and CLAUDE.md's "Operation Event Bus" section. Emitted by every
// covered restic operation alongside — not instead of — its existing detailed
// feed (RestoreProgress, etc). Several frontend consumers now subscribe to this
// (see activity.tsx: stats refreshes, index lifecycle/batch progress, and backup
// progress) via a uniform, operationId-correlatable contract.
export type TaskKind =
  | "backup" | "restore" | "restorePath" | "copy" | "mirror" | "prune"
  | "forget" | "retention" | "tag" | "check" | "diff" | "index" | "unlock" | "stats"
  | "testConnection" | "browse" | "init" | "cleanup" | "purgeCheck" | "purge";
export type TaskPhase =
  | "pending" | "started" | "progress" | "cancelling" | "cancelled" | "finished" | "failed";
// "pending" (queued, not yet running) is emitted by "Index All" batches waiting
// their turn on the backend's batch_turn mutex, and by mirror runs waiting
// their turn on MirrorHandle::turn — see tasks.rs's TaskPhase::Pending doc
// comment. Followed by "started" once the operation actually begins.
export type TaskOrigin = "manual" | "scheduler" | "background";

export interface TaskProgress {
  percentDone?: number;
  itemsDone?: number;
  itemsTotal?: number;
  bytesDone?: number;
  bytesTotal?: number;
  label?: string;
  // Per-kind detail; the backup views read secondsRemaining and currentFiles.
  secondsElapsed?: number;
  secondsRemaining?: number;
  currentFiles?: string[];
  repoId?: string;
}

export interface TaskEvent {
  operationId: string;
  kind: TaskKind;
  phase: TaskPhase;
  repoId: string;
  targetId?: string;
  origin: TaskOrigin;
  progress?: TaskProgress;
  error?: string;
  /** Only on a finished `backup`: true when no post-backup `forget` op will follow. */
  retentionSkipped?: boolean;
  at: number;
}

export interface SkippedRule {
  rule: string;
  reason: string;
  /** The rest of the rule is still applied. */
  partial: boolean;
}

/** What the purge dialog shows before anything runs (`get_purge_summary`). */
export interface PurgeSummary {
  rules: string[];
  skipped: SkippedRule[];
  scopeKind: "tags" | "paths";
  scopedCount: number;
  totalCount: number;
  blockedReason: string | null;
}

/** A snapshot the dry run would rewrite (or delete, when `emptied`). */
export interface TouchedSnapshot {
  id: string;
  shortId: string;
  /** RFC 3339 from restic; "" if restic didn't report it. */
  time: string;
  emptied: boolean;
}

/** A dry run's report. `changedIds` + `fingerprint` go back to `run_purge`. */
export interface PurgeCheck {
  /** How many snapshots were read. */
  scanned: number;
  /** The ones with a match — all the purge rewrites. */
  changedIds: string[];
  /** Details for the report. Capped, so it can be shorter than `changedIds`. */
  changedSnapshots: TouchedSnapshot[];
  fingerprint: string;
  emptied: number;
  removedPaths: string[];
  removedTotal: number;
}

export interface PurgeOutcome {
  changed: number;
  emptied: number;
  scanned: number;
  skippedMissing: number;
  pruned: boolean;
  pruneError: string | null;
}

export interface CheckResult {
  success: boolean;
  errors: string[];
  duration_seconds: number;
}

export type DiffChange = "added" | "removed" | "modified" | "mixed";

/** One direct child of the directory DiffPage is showing (snapshot.rs's DiffNode). */
export interface DiffNode {
  name: string;
  fullPath: string;
  isDir: boolean;
  change: DiffChange;
}

/** The whole diff's totals plus one page of one directory's children (snapshot.rs's DiffListing). */
export interface DiffListing {
  totalAdded: number;
  totalRemoved: number;
  totalModified: number;
  children: DiffNode[];
  totalChildren: number;
  /** Over the backend's entry cap: totals only, no children. */
  tooLarge: boolean;
}

export interface RetentionPolicy {
  keepLast?: number;
  keepDaily?: number;
  keepWeekly?: number;
  keepMonthly?: number;
  keepYearly?: number;
  /** `--keep-tag`: snapshots with any of these are never removed by this policy. */
  keepTags?: string[];
}

/** Settings' default retention: a template copied into new plans, never applied at backup time. */
export interface DefaultRetention {
  enabled: boolean;
  policy: RetentionPolicy;
}

export type WebhookProvider = "generic" | "discord" | "slack" | "teams" | "custom";

/** Which backup lifecycle stages fire a webhook. `completed` deliberately has no
 *  changed/unchanged split — that distinction belongs to the OS notification
 *  categories, not webhooks. */
export interface WebhookStages {
  started: boolean;
  completed: boolean;
  failed: boolean;
}

export interface PlanWebhook {
  id: string;
  url: string;
  provider: WebhookProvider;
  stages: WebhookStages;
  /** Custom-provider JSON body template with {placeholders}; ignored by the presets. */
  template?: string;
}

/** Preview-rendered request body per stage, from the backend's own `build_body` —
 *  the single source of truth, so the preview can never drift from what's POSTed. */
export interface WebhookPreview {
  started: string;
  completed: string;
  failed: string;
  /** Custom templates only: `{tokens}` matching no known placeholder (typos) —
   *  they're sent literally at fire time, so the UI warns before that happens. */
  unknownPlaceholders: string[];
}

export interface BackupPlan {
  id: string;
  name: string;
  repoId: string;
  paths: string[];
  tags: string[];
  excludes: string[];
  excludeIfPresent: string[];
  excludeCaches: boolean;
  retention?: RetentionPolicy;
  limitUpload?: number;
  limitDownload?: number;
  webhooks?: PlanWebhook[];
  /** `restic backup --pack-size` in MiB (4–128); unset = restic's default (16). */
  packSize?: number | null;
  /** Windows-only (`--exclude-cloud-files`); stored on every OS, only passed to restic on Windows. */
  excludeCloudFiles: boolean;
  /** Windows-only (`--use-fs-snapshot`, VSS); stored on every OS, only passed to restic on Windows. */
  useFsSnapshot: boolean;
  /** `--files-from` text files, combined with `paths`; a plan needs at least one of the two. */
  filesFrom: string[];
  /** `--exclude-file` / `--iexclude-file` pattern files. */
  excludeFiles: ExcludeFile[];
}

/** One `--exclude-file` (or `--iexclude-file` when `ignoreCase`) entry. */
export interface ExcludeFile {
  path: string;
  ignoreCase: boolean;
}

export interface Schedule {
  id: string;
  name: string;
  planIds: string[];
  cronExpr: string;
  enabled: boolean;
  lastRunAt?: number;
  nextRunAt?: number;
  createdAt: number;
}

export type ScheduleFrequency = "hourly" | "daily" | "weekly" | "monthly" | "custom";

export interface ExportSummary {
  repos: number;
  plans: number;
  schedules: number;
}

export interface ImportPreview {
  repos: number;
  plans: number;
  schedules: number;
  requiresPassword: boolean;
}
