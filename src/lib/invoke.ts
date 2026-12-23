import { invoke } from "@tauri-apps/api/core";
import type { ActiveIndexBatchStatus, AppendOnlyProbe, AutoUnlockResult, BackupHistoryEntry, BackupPlan, BackupQueueSnapshot, BackupWarning, CheckResult, DbSize, DefaultRetention, DiffListing, ExportSummary, FileEntry, ImportPreview, IndexProgress, NewRepoInput, NotificationSettings, PlanLastRun, PurgeCheck, PurgeOutcome, PurgeSummary, Repository, RepoFileHit, ResticStats, RetentionPolicy, Schedule, Snapshot, SnapshotStats, WebhookPreview, WebhookProvider } from "./types";

// ── auth ──────────────────────────────────────────────────────────────────

export const isAppSetup = (): Promise<boolean> =>
  invoke("is_app_setup");

export const setMenuAuthState = (unlocked: boolean): Promise<void> =>
  invoke("set_menu_auth_state", { unlocked });

export const activateTray = (unlocked: boolean): Promise<void> =>
  invoke("activate_tray", { unlocked });

export const deactivateTray = (): Promise<void> =>
  invoke("deactivate_tray");

export const showMainWindow = (): Promise<void> =>
  invoke("show_main_window");

export const setupMasterPassword = (password: string): Promise<void> =>
  invoke("setup_master_password", { password });

export const unlockApp = (password: string): Promise<void> =>
  invoke("unlock_app", { password });

export const lockApp = (): Promise<void> =>
  invoke("lock_app");

export const changeMasterPassword = (oldPassword: string, newPassword: string): Promise<void> =>
  invoke("change_master_password", { oldPassword, newPassword });

export const resetApp = (): Promise<void> =>
  invoke("reset_app");

export const tryAutoUnlock = (): Promise<AutoUnlockResult> =>
  invoke("try_auto_unlock");

export const getAutoUnlock = (): Promise<boolean> =>
  invoke("get_auto_unlock");

export const setAutoUnlock = (value: boolean): Promise<void> =>
  invoke("set_auto_unlock", { value });

export const getAutoUnlockSupported = (): Promise<boolean> =>
  invoke("get_auto_unlock_supported");

export const autoUnlockNeedsPromptWarning = (): Promise<boolean> =>
  invoke("auto_unlock_needs_prompt_warning");

// ── repos ─────────────────────────────────────────────────────────────────

export const listRepos = (): Promise<Repository[]> =>
  invoke("list_repos");

export const addRepo = (input: NewRepoInput): Promise<void> =>
  invoke("add_repo", { input });

export const removeRepo = (repoId: string): Promise<void> =>
  invoke("remove_repo", { repoId });

export const renameRepo = (repoId: string, newName: string): Promise<void> =>
  invoke("rename_repo", { repoId, newName });

export const updateRepoPath = (repoId: string, newPath: string): Promise<void> =>
  invoke("update_repo_path", { repoId, newPath });

export const updateRepoDeferPrune = (repoId: string, deferPrune: boolean): Promise<void> =>
  invoke("update_repo_defer_prune", { repoId, deferPrune });

export const updateRepoReadOnly = (repoId: string, readOnly: boolean): Promise<void> =>
  invoke("update_repo_read_only", { repoId, readOnly });

export const updateRepoInsecureTls = (repoId: string, insecureTls: boolean): Promise<void> =>
  invoke("update_repo_insecure_tls", { repoId, insecureTls });

export const updateRepoAppendOnly = (repoId: string, appendOnly: boolean): Promise<void> =>
  invoke("update_repo_append_only", { repoId, appendOnly });

// Asks a rest: server whether it runs --append-only (rest_probe.rs). Only meaningful after a
// successful testRepoConnection — a 401/404 comes back "undetermined".
export const detectAppendOnly = (
  path: string,
  insecureTls: boolean,
  credentials: [string, string][],
): Promise<AppendOnlyProbe> =>
  invoke("detect_append_only", { path, insecureTls, credentials });

export const getRepoPassword = (repoId: string): Promise<string> =>
  invoke("get_repo_password", { repoId });

// Returns each stored credential's key and value — same threat model as getRepoPassword
// (see CLAUDE.md's "Backend credentials" section). Used to populate the edit modal's
// credential rows so Test Connection reflects the saved repo's actual credentials.
export const getRepoCredentials = (repoId: string): Promise<[string, string][]> =>
  invoke("get_repo_credentials", { repoId });

// `password`/`credentials` of `undefined` leaves that field unchanged (the edit
// modal's "leave blank to keep current" behavior); `credentials: []` clears stored
// credentials back to ambient mode (use restic's own credential chain).
export const updateRepoSecrets = (
  repoId: string,
  password?: string,
  credentials?: [string, string][],
): Promise<void> =>
  invoke("update_repo_secrets", { repoId, password, credentials });

export const initRepo = (input: NewRepoInput): Promise<void> =>
  invoke("init_repo", { input });

export const testRepoConnection = (
  path: string,
  password: string,
  readOnly: boolean,
  insecureTls: boolean,
  credentials: [string, string][],
): Promise<void> =>
  invoke("test_repo_connection", { path, password, readOnly, insecureTls, credentials });

export const testWebhook = (
  url: string,
  provider: WebhookProvider,
  template?: string,
): Promise<void> =>
  invoke("test_webhook", { url, provider, template: template ?? null });

export const previewWebhook = (
  provider: WebhookProvider,
  template?: string,
): Promise<WebhookPreview> =>
  invoke("preview_webhook", { provider, template: template ?? null });

export const getRepoStats = (repoId: string): Promise<ResticStats> =>
  invoke("get_repo_stats", { repoId });

export const refreshRepoStats = (repoId: string): Promise<ResticStats> =>
  invoke("refresh_repo_stats", { repoId });

export const getResticPath = (): Promise<string> =>
  invoke("get_restic_path");

export const setResticPath = (path: string): Promise<void> =>
  invoke("set_restic_path", { path });

export const getResticVersion = (): Promise<string> =>
  invoke("get_restic_version");

// AppImage only — always false for .deb/.rpm/macOS/Windows. See commands/portal.rs.
export const filePortalMissing = (): Promise<boolean> =>
  invoke("file_portal_missing");

export const getCompression = (): Promise<string> =>
  invoke("get_compression");

export const setCompression = (value: string): Promise<void> =>
  invoke("set_compression", { value });

/** This app's own data/cache folders, as exclude patterns pre-filled into a new backup plan. */
export const getAppDataExcludes = (): Promise<string[]> =>
  invoke("get_app_data_excludes");

export const getRestorePath = (): Promise<string> =>
  invoke("get_restore_path");

export const setRestorePath = (path: string): Promise<void> =>
  invoke("set_restore_path", { path });

export const getTrayEnabled = (): Promise<boolean> =>
  invoke("get_tray_enabled");

export const setTrayEnabled = (value: boolean): Promise<void> =>
  invoke("set_tray_enabled", { value });

export const getTrayWarning = (): Promise<string> =>
  invoke("get_tray_warning");

export const getLaunchAtLogin = (): Promise<boolean> =>
  invoke("get_launch_at_login");

export const setLaunchAtLogin = (value: boolean): Promise<void> =>
  invoke("set_launch_at_login", { value });

export const getLaunchAtLoginWarning = (): Promise<string> =>
  invoke("get_launch_at_login_warning");

export const getRemoteAutoRefresh = (): Promise<boolean> =>
  invoke("get_remote_auto_refresh");

export const setRemoteAutoRefresh = (value: boolean): Promise<void> =>
  invoke("set_remote_auto_refresh", { value });

export const getAutoIndexing = (): Promise<boolean> =>
  invoke("get_auto_indexing");

export const setAutoIndexing = (value: boolean): Promise<void> =>
  invoke("set_auto_indexing", { value });

export const getNotificationSettings = (): Promise<NotificationSettings> =>
  invoke("get_notification_settings");

export const setNotificationSettings = (value: NotificationSettings): Promise<void> =>
  invoke("set_notification_settings", { value });

export const getDefaultRetention = (): Promise<DefaultRetention> =>
  invoke("get_default_retention");

export const setDefaultRetention = (value: DefaultRetention): Promise<void> =>
  invoke("set_default_retention", { value });

export const checkRepo = (repoId: string): Promise<CheckResult> =>
  invoke("check_repo", { repoId });

export const pruneAllRepos = (): Promise<void> =>
  invoke("prune_all_repos");

export const pruneRepo = (repoId: string): Promise<void> =>
  invoke("prune_repo", { repoId });

export const cancelPrune = (): Promise<void> =>
  invoke("cancel_prune");

export interface FullDiskAccessStatus { supported: boolean; granted: boolean }
export const checkFullDiskAccess = (): Promise<FullDiskAccessStatus> =>
  invoke("check_full_disk_access");
export const openFullDiskAccessSettings = (): Promise<void> =>
  invoke("open_full_disk_access_settings");

// ── snapshots ─────────────────────────────────────────────────────────────

export const listSnapshots = (repoId: string): Promise<Snapshot[]> =>
  invoke("list_snapshots", { repoId });

export const getSnapshotStats = (repoId: string, snapshotId: string): Promise<SnapshotStats> =>
  invoke("get_snapshot_stats", { repoId, snapshotId });

export const refreshSnapshots = (repoId: string): Promise<Snapshot[]> =>
  invoke("refresh_snapshots", { repoId });

export const deleteSnapshot = (repoId: string, snapshotId: string, prune: boolean): Promise<void> =>
  deleteSnapshots(repoId, [snapshotId], prune);

/** One `restic forget id1 id2 …`, so `prune` runs once for the whole batch. */
export const deleteSnapshots = (repoId: string, snapshotIds: string[], prune: boolean): Promise<void> =>
  invoke("delete_snapshot", { repoId, snapshotIds, prune });

export const tagSnapshot = (
  repoId: string,
  snapshotId: string,
  addTags: string[],
  removeTags: string[]
): Promise<void> =>
  invoke("tag_snapshot", { repoId, snapshotId, addTags, removeTags });

// Queues the plan's backup and returns the run's operationId immediately. A plan that is
// already waiting or transferring returns that run's id. Follow it through the
// `backup:queue` and `backup:run-finished` events.
export const runBackup = (planId: string): Promise<string> =>
  invoke("run_backup", { planId });

export const getBackupQueue = (): Promise<BackupQueueSnapshot> =>
  invoke("get_backup_queue");

export const unlockRepo = (repoId: string): Promise<void> =>
  invoke("unlock_repo", { repoId });

export const copySnapshot = (
  srcRepoId: string,
  destRepoId: string,
  snapshotId: string
): Promise<void> =>
  invoke("copy_snapshot", { srcRepoId, destRepoId, snapshotId });

export const cancelCopy = (): Promise<void> =>
  invoke("cancel_copy");

// Returns the mirror's operationId immediately — the actual copy runs in a detached
// backend task (queued behind any other mirror already running). Use the returned id to
// correlate `task` events (kind "mirror") and to target cancelMirror precisely; a rejected
// promise with message MIRROR_ALREADY_ACTIVE_ERROR means this exact (srcRepoId, destRepoId)
// pair already has a mirror queued or running.
export const mirrorRepo = (srcRepoId: string, destRepoId: string): Promise<string> =>
  invoke("mirror_repo", { srcRepoId, destRepoId });

export const cancelMirror = (operationId: string): Promise<void> =>
  invoke("cancel_mirror", { operationId });

export const cancelBackup = (operationId: string): Promise<void> =>
  invoke("cancel_backup", { operationId });

/** One page of `path`'s direct children in the A→B diff. Only the first call for a pair runs
 *  `restic diff`; the backend keeps the parsed result for the following directories/pages. */
export const diffSnapshots = (
  repoId: string, snapshotA: string, snapshotB: string, path: string, offset: number, limit: number,
  uncapped = false,
): Promise<DiffListing> =>
  invoke("diff_snapshots", { repoId, snapshotA, snapshotB, path, offset, limit, uncapped });

export const clearDiffCache = (): Promise<void> => invoke("clear_diff_cache");

export const forgetByPlan = (
  repoId: string,
  tags: string[],
  paths: string[],
  retention: RetentionPolicy,
  planId?: string
): Promise<string> =>
  invoke("forget_by_plan", { repoId, tags, paths, retention, planId: planId ?? null });

// ── browse ────────────────────────────────────────────────────────────────

export const listFiles = (repoId: string, snapshotId: string, path?: string): Promise<FileEntry[]> =>
  invoke("list_files", { repoId, snapshotId, path });

// Mirrors src-tauri/src/commands/browse.rs's IndexStartOutcome. "started"/"already_running"
// both mean a terminal `task` bus event is still coming; "already_indexed"/"not_listed" mean
// none is, and the caller must resolve UI state itself.
export type IndexStartOutcome = "started" | "already_indexed" | "already_running" | "not_listed";

export const indexSnapshot = (repoId: string, snapshotId: string): Promise<IndexStartOutcome> =>
  invoke("index_snapshot", { repoId, snapshotId });

export const indexSnapshotsBatch = (repoId: string, snapshotIds: string[]): Promise<void> =>
  invoke("index_snapshots_batch", { repoId, snapshotIds });

export const cancelIndexBatch = (operationId: string): Promise<void> =>
  invoke("cancel_index_batch", { operationId });

export const getActiveIndexBatch = (repoId: string): Promise<ActiveIndexBatchStatus | null> =>
  invoke("get_active_index_batch", { repoId });

export const searchSnapshotFiles = (repoId: string, snapshotId: string, query: string): Promise<FileEntry[]> =>
  invoke("search_snapshot_files", { repoId, snapshotId, query });

export const searchRepoFiles = (repoId: string, query: string): Promise<RepoFileHit[]> =>
  invoke("search_repo_files", { repoId, query });

export const getSnapshotIndexStatus = (repoId: string): Promise<Record<string, string>> =>
  invoke("get_snapshot_index_status", { repoId });

export const clearSnapshotIndex = (repoId: string, snapshotId: string): Promise<void> =>
  invoke("clear_snapshot_index", { repoId, snapshotId });

export const getIndexProgress = (): Promise<IndexProgress> => invoke("get_index_progress");

export const restorePath = (
  repoId: string,
  snapshotId: string,
  includePath: string,
  targetDir: string,
  stripLeadingPath: boolean
): Promise<void> =>
  invoke("restore_path", { repoId, snapshotId, includePath, targetDir, stripLeadingPath });

export const restoreSnapshot = (
  repoId: string,
  snapshotId: string,
  targetDir: string
): Promise<void> =>
  invoke("restore_snapshot", { repoId, snapshotId, targetDir });

export const cancelRestore = (): Promise<void> => invoke("cancel_restore");

// ── backup plans ──────────────────────────────────────────────────────────

export const listBackupPlans = (): Promise<BackupPlan[]> =>
  invoke("list_backup_plans");

export const saveBackupPlan = (plan: BackupPlan): Promise<void> =>
  invoke("save_backup_plan", { plan });

export const removeBackupPlan = (planId: string): Promise<void> =>
  invoke("remove_backup_plan", { planId });

// ── schedules ─────────────────────────────────────────────────────────────

export const listSchedules = (): Promise<Schedule[]> =>
  invoke("list_schedules");

export const saveSchedule = (schedule: Schedule): Promise<void> =>
  invoke("save_schedule", { schedule });

export const removeSchedule = (scheduleId: string): Promise<void> =>
  invoke("remove_schedule", { scheduleId });

export const toggleSchedule = (scheduleId: string, enabled: boolean): Promise<void> =>
  invoke("toggle_schedule", { scheduleId, enabled });

export const describeCronExpr = (cronExpr: string): Promise<string> =>
  invoke("describe_cron_expr", { cronExpr });

// ── cache ─────────────────────────────────────────────────────────────────

export const clearBrowseCache = (): Promise<DbSize> =>
  invoke("clear_browse_cache");

export const cleanCache = (): Promise<[number, DbSize]> =>
  invoke("clean_cache");

export const stopCleanup = (): Promise<void> => invoke("stop_cleanup");

export const compressDatabase = (): Promise<DbSize> =>
  invoke("compress_database");

export const getDbSize = (): Promise<DbSize> =>
  invoke("get_db_size");

export const listBackupHistory = (): Promise<BackupHistoryEntry[]> =>
  invoke("list_backup_history");

/** Deletes history rows started before `before` (unix seconds); omit it to delete them all. */
export const deleteBackupHistory = (before?: number): Promise<number> =>
  invoke("delete_backup_history", { before });

export const listPlanLastRuns = (): Promise<PlanLastRun[]> =>
  invoke("list_plan_last_runs");

export const getBackupWarnings = (historyId: string): Promise<BackupWarning[]> =>
  invoke("get_backup_warnings", { historyId });

// ── import / export ─────────────────────────────────────────────────────────

export const exportData = (outPath: string, exportPassword?: string): Promise<ExportSummary> =>
  invoke("export_data", { outPath, exportPassword: exportPassword ?? null });

export const previewImport = (filePath: string, exportPassword?: string): Promise<ImportPreview> =>
  invoke("preview_import", { filePath, exportPassword: exportPassword ?? null });

export const importData = (filePath: string, exportPassword?: string): Promise<ExportSummary> =>
  invoke("import_data", { filePath, exportPassword: exportPassword ?? null });

export const previewBackrestImport = (filePath: string): Promise<ImportPreview> =>
  invoke("preview_backrest_import", { filePath });

export const importBackrestConfig = (filePath: string): Promise<ExportSummary> =>
  invoke("import_backrest_config", { filePath });

// ── purge excluded files ────────────────────────────────────────────────────

export const getPurgeSummary = (planId: string): Promise<PurgeSummary> =>
  invoke("get_purge_summary", { planId });

export const checkPurge = (planId: string): Promise<PurgeCheck> =>
  invoke("check_purge", { planId });

/** `checked` is the reviewed dry run, or null when it was skipped. */
export const runPurge = (
  planId: string,
  checked: { snapshotIds: string[]; fingerprint: string } | null,
  prune: boolean
): Promise<PurgeOutcome> => invoke("run_purge", { planId, checked, prune });

export const cancelPurge = (): Promise<void> => invoke("cancel_purge");
