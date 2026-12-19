import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { listen } from "@tauri-apps/api/event";
import { cancelBackup, checkFullDiskAccess, forgetByPlan, listBackupPlans, listPlanLastRuns, listRepos, removeBackupPlan, runBackup } from "../lib/invoke";
import type { FullDiskAccessStatus } from "../lib/invoke";
import type { BackupPlan, PlanLastRun, Repository } from "../lib/types";
import { CANCELLED_BACKUP_ERROR } from "../lib/types";
import { formatDuration, formatPlanSources, formatRelative, formatTimestamp } from "../lib/format";
import { findPlanRun, useActivity, retentionModalView } from "../lib/activity";
import { isPermissionWarning, isWindows, needsFullDiskAccess, planMatchesFilter, planReadPaths, isSelectingText } from "../lib/utils";
import { APPEND_ONLY_TITLE } from "../lib/backends";
import Button from "../components/Button";
import ActionButton from "../components/ActionButton";
import Modal from "../components/Modal";
import Input from "../components/Input";
import EmptyState from "../components/EmptyState";
import TruncatedText from "../components/TruncatedText";
import ContextMenu, { type ContextMenuItemDef } from "../components/ContextMenu";
import { hasPurgeRules, usePurge } from "../lib/purge";
import Spinner from "../components/Spinner";
import BackupWarningsList from "../components/BackupWarningsList";
import { TrashIcon, PencilIcon, WarningIcon } from "../components/icons";
import { CLICKABLE_CARD_HOVER } from "../lib/styles";

export default function BackupPlansPage() {
  const navigate = useNavigate();
  const openPurge = usePurge();
  const [plans, setPlans] = useState<BackupPlan[]>([]);
  const [repos, setRepos] = useState<Repository[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  // null until the first successful fetch, so a row never claims "Never" while the answer is
  // still in flight (or if it failed) — the line is simply omitted in that case.
  const [lastRuns, setLastRuns] = useState<Record<string, PlanLastRun> | null>(null);
  // Subscribing to clockTick (bumps every 60s) re-renders the page so the relative
  // "Last run" labels stay fresh without a refetch.
  const { clockTick, backupQueue, backupProgress, runResults, activeRetentions, retentionOutcomes } = useActivity();
  void clockTick;

  const [deleteTarget, setDeleteTarget] = useState<BackupPlan | null>(null);
  const [deleting, setDeleting] = useState(false);

  // The modal only watches a run in the backend's queue; closing it never stops anything.
  const [backupPlan, setBackupPlan] = useState<BackupPlan | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // A failure to queue or cancel; a failed *run* is reported by its result.
  const [requestError, setRequestError] = useState("");
  // `${operationId}:${phase}` of the Stop/Skip already clicked.
  const [stoppingKey, setStoppingKey] = useState("");
  const [now, setNow] = useState(() => Date.now());

  const [contextMenu, setContextMenu] = useState<{ plan: BackupPlan; x: number; y: number } | null>(null);

  const [retentionPlan, setRetentionPlan] = useState<BackupPlan | null>(null);
  // Keyed by plan id: the dialog can be hidden and another plan's opened while a call is in flight.
  const [retentionStarting, setRetentionStarting] = useState<Set<string>>(new Set());
  const [retentionCallResults, setRetentionCallResults] = useState<Record<string, { error: string | null }>>({});
  const [retentionBaseline, setRetentionBaseline] = useState<string | null>(null);

  const [fdaStatus, setFdaStatus] = useState<FullDiskAccessStatus | null>(null);
  const [fdaWarningPlan, setFdaWarningPlan] = useState<BackupPlan | null>(null);

  const [filter, setFilter] = useState("");

  // Multi-select state
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  // Multi-delete state
  const [multiDeleteOpen, setMultiDeleteOpen] = useState(false);
  const [multiDeleting, setMultiDeleting] = useState(false);
  const [multiDeleteProgress, setMultiDeleteProgress] = useState({ current: 0, total: 0 });
  const [multiDeleteError, setMultiDeleteError] = useState("");

  const selectAllCheckboxRef = useRef<HTMLInputElement>(null);

  const load = async () => {
    setLoading(true);
    try {
      const [p, r] = await Promise.all([listBackupPlans(), listRepos()]);
      setPlans(p);
      setRepos(r);
    } catch (err: any) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    checkFullDiskAccess().then(setFdaStatus).catch(() => {});
  }, []);

  // Fetched apart from load() so a failure here can never blank the plan list or raise the
  // page-level error banner — it's a cosmetic line. Refreshed on every history write (manual
  // modal run, scheduler tick, cancel), so it stays live while the page is open.
  useEffect(() => {
    let seq = 0;
    const refresh = () => {
      const mine = ++seq;
      listPlanLastRuns()
        .then((rows) => {
          if (mine !== seq) return; // out-of-order response
          setLastRuns(Object.fromEntries(rows.map((r) => [r.planId, r])));
        })
        .catch(() => {});
    };
    refresh();
    const unlisten = listen("backup:history-updated", refresh);
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  const repoName = (repoId: string) =>
    repos.find((r) => r.id === repoId)?.name ?? "Unknown repository";

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await removeBackupPlan(deleteTarget.id);
      setDeleteTarget(null);
      await load();
    } catch (err: any) {
      setError(String(err));
    } finally {
      setDeleting(false);
    }
  };

  const exitSelectMode = () => {
    setSelectMode(false);
    setSelectedIds(new Set());
  };

  const toggleSelectOne = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const filtered = plans.filter((p) => planMatchesFilter(p, repoName(p.repoId), filter));
  const allSelected = filtered.length > 0 && filtered.every((p) => selectedIds.has(p.id));
  const someSelected = filtered.some((p) => selectedIds.has(p.id));
  // Selection survives filter changes (as on SnapshotsPage), so say how much of it is out of view.
  // Counted against the loaded list, so an id already deleted isn't reported as hidden.
  const hiddenSelected =
    plans.filter((p) => selectedIds.has(p.id)).length - filtered.filter((p) => selectedIds.has(p.id)).length;

  useEffect(() => {
    if (selectAllCheckboxRef.current) {
      selectAllCheckboxRef.current.indeterminate = someSelected && !allSelected;
    }
  }, [someSelected, allSelected]);

  // Only ever adds or removes the plans currently shown; hidden selections are left alone.
  const toggleSelectAll = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      filtered.forEach((p) => (allSelected ? next.delete(p.id) : next.add(p.id)));
      return next;
    });
  };

  const handleMultiDelete = async () => {
    const ids = Array.from(selectedIds);
    setMultiDeleting(true);
    setMultiDeleteError("");
    setMultiDeleteProgress({ current: 0, total: ids.length });
    for (let i = 0; i < ids.length; i++) {
      setMultiDeleteProgress({ current: i, total: ids.length });
      try {
        await removeBackupPlan(ids[i]);
      } catch (err: any) {
        setMultiDeleteError(String(err));
        setMultiDeleting(false);
        await load();
        return;
      }
    }
    setMultiDeleting(false);
    setMultiDeleteOpen(false);
    exitSelectMode();
    await load();
  };

  const hasRetentionRules = (plan: BackupPlan) => {
    const r = plan.retention;
    // 0 means unset (matches the backend's has_effective_retention).
    return r && ((r.keepLast ?? 0) > 0 || (r.keepDaily ?? 0) > 0 || (r.keepWeekly ?? 0) > 0 || (r.keepMonthly ?? 0) > 0 || (r.keepYearly ?? 0) > 0);
  };

  // Backup and retention both write to the repo — unavailable once it's read-only
  // (or was deleted out from under the plan, matching the existing "no valid repo" case).
  const planRepoReadOnly = (plan: BackupPlan) => repos.find((r) => r.id === plan.repoId)?.readOnly ?? false;
  // Retention deletes snapshots, which an append-only server refuses — backups still run there.
  const planRepoAppendOnly = (plan: BackupPlan) => repos.find((r) => r.id === plan.repoId)?.appendOnly ?? false;
  const retentionDisabled = (plan: BackupPlan) => planRepoReadOnly(plan) || planRepoAppendOnly(plan);
  const retentionDeferred = retentionPlan
    ? repos.find((r) => r.id === retentionPlan.repoId)?.deferPrune ?? false
    : false;

  const retentionRunningFor = (planId: string) => activeRetentions.some((r) => r.planId === planId);
  const retentionView = retentionPlan
    ? retentionModalView({
        starting: retentionStarting.has(retentionPlan.id),
        callResult: retentionCallResults[retentionPlan.id],
        running: retentionRunningFor(retentionPlan.id),
        outcome: retentionOutcomes[retentionPlan.id],
        baselineOpId: retentionBaseline,
      })
    : null;

  const openRetentionModal = (plan: BackupPlan) => {
    setRetentionPlan(plan);
    setRetentionBaseline(retentionOutcomes[plan.id]?.operationId ?? null);
    setRetentionCallResults((prev) => {
      const next = { ...prev };
      delete next[plan.id];
      return next;
    });
  };

  // Closing while a run is in progress only hides the dialog; the run continues.
  const closeRetentionModal = () => setRetentionPlan(null);

  const startRetention = async () => {
    const plan = retentionPlan;
    if (!plan || !plan.retention) return;
    setRetentionStarting((prev) => new Set(prev).add(plan.id));
    const record = (error: string | null) =>
      setRetentionCallResults((prev) => ({ ...prev, [plan.id]: { error } }));
    try {
      await forgetByPlan(plan.repoId, plan.tags, plan.paths, plan.retention, plan.id);
      record(null);
    } catch (err: any) {
      record(String(err));
    } finally {
      setRetentionStarting((prev) => {
        const next = new Set(prev);
        next.delete(plan.id);
        return next;
      });
    }
  };

  const openBackupModal = (plan: BackupPlan) => {
    if (
      fdaStatus?.supported &&
      !fdaStatus.granted &&
      planReadPaths(plan).some(needsFullDiskAccess)
    ) {
      setFdaWarningPlan(plan);
      return;
    }
    showBackupModal(plan);
  };

  // Which plan the modal shows right now, for replies that arrive after it was closed.
  const openPlanIdRef = useRef<string | null>(null);

  const showBackupModal = (plan: BackupPlan) => {
    openPlanIdRef.current = plan.id;
    setBackupPlan(plan);
    setRunId(findPlanRun(backupQueue, plan.id)?.operationId ?? null);
    setRequestError("");
    setStoppingKey("");
  };

  const proceedAfterFdaWarning = () => {
    const plan = fdaWarningPlan;
    setFdaWarningPlan(null);
    if (plan) showBackupModal(plan);
  };

  const closeBackupModal = () => {
    openPlanIdRef.current = null;
    setBackupPlan(null);
  };

  // Attach if a run of this plan appears while the modal is still waiting for a click.
  const attachedRunId = backupPlan ? findPlanRun(backupQueue, backupPlan.id)?.operationId : undefined;
  useEffect(() => {
    if (!runId && attachedRunId) setRunId(attachedRunId);
  }, [runId, attachedRunId]);

  // Also "Run next": for a plan waiting as a scheduled run, the backend moves it ahead and
  // returns the same id.
  const startBackup = async () => {
    if (!backupPlan) return;
    const planId = backupPlan.id;
    setSubmitting(true);
    setRequestError("");
    try {
      const id = await runBackup(planId);
      if (openPlanIdRef.current === planId) setRunId(id);
    } catch (err: any) {
      if (openPlanIdRef.current === planId) setRequestError(String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const stopRun = async (operationId: string, key: string) => {
    setStoppingKey(key);
    try {
      await cancelBackup(operationId);
    } catch (err: any) {
      // The run is untouched, so allow a retry.
      setStoppingKey("");
      setRequestError(String(err));
    }
  };

  const result = runId ? runResults[runId] : undefined;
  const running = !result && backupQueue.running?.operationId === runId ? backupQueue.running : null;
  const position = backupQueue.queued.findIndex((r) => r.operationId === runId);
  const queued = !result && position >= 0 ? backupQueue.queued[position] : null;
  const ahead = position + (backupQueue.running ? 1 : 0);
  const laneBusy = !!backupQueue.running || backupQueue.queued.length > 0;
  const progress =
    running && backupProgress?.operationId === running.operationId ? backupProgress.progress : null;
  const fromSchedule = (running ?? queued)?.origin === "scheduler";
  const backupOutcome = result?.outcome ?? null;
  const isStopping = !!running && stoppingKey === `${running.operationId}:${running.phase}`;

  // Wall-clock elapsed time: restic's own secondsElapsed freezes once status lines stop.
  const runningSince = running?.startedAt;
  useEffect(() => {
    if (runningSince == null) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [runningSince]);
  const elapsedSeconds = running ? Math.max(0, Math.floor(now / 1000) - running.startedAt) : 0;

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full">
        <p className="text-gray-500 text-sm">Loading backup plans…</p>
      </div>
    );
  }

  return (
    <div className="p-6">
      <div className="flex items-center justify-between mb-6 max-xl:flex-wrap max-xl:gap-y-3">
        <div>
          <h1 className="text-xl font-semibold text-gray-100">Backup Plans</h1>
          <p className="text-sm text-gray-500 mt-0.5">Define and run backup configurations.</p>
        </div>
        <div className="flex items-center gap-3">
          {plans.length > 0 && (
            <Input
              placeholder="Filter plans…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              onClear={() => setFilter("")}
              className="w-56 max-xl:w-44"
            />
          )}
          {selectMode ? (
            <Button variant="secondary" onClick={exitSelectMode}>
              Cancel select
            </Button>
          ) : (
            <>
              {plans.length > 0 && (
                <Button variant="secondary" onClick={() => setSelectMode(true)}>
                  Select Multiple
                </Button>
              )}
              <Button onClick={() => navigate("/backup-plans/new")}>New Plan</Button>
            </>
          )}
        </div>
      </div>

      {error && (
        <div className="mb-4 p-3 bg-red-900/30 border border-red-700 rounded-lg text-sm text-red-300">
          {error}
        </div>
      )}

      {selectMode && (
        <div className="mb-4 p-3 bg-amber-900/20 border border-amber-700/50 rounded-lg text-sm text-amber-300 flex items-center justify-between gap-2">
          <label className="flex items-center gap-2">
            <input
              ref={selectAllCheckboxRef}
              type="checkbox"
              checked={allSelected}
              onChange={toggleSelectAll}
              disabled={filtered.length === 0}
              className="rounded bg-gray-700 border-gray-600"
            />
            <span>
              {selectedIds.size > 0
                ? `${selectedIds.size} plan${selectedIds.size !== 1 ? "s" : ""} selected${hiddenSelected > 0 ? ` (${hiddenSelected} hidden by filter)` : ""}`
                : "Select all"}
            </span>
          </label>
          <Button
            variant="danger"
            disabled={selectedIds.size === 0}
            onClick={() => { setMultiDeleteOpen(true); setMultiDeleteError(""); }}
          >
            Delete selected
          </Button>
        </div>
      )}

      {plans.length === 0 ? (
        <EmptyState
          title="No backup plans"
          description="Create a backup plan to define what to back up and where."
          action={<Button onClick={() => navigate("/backup-plans/new")}>Create a Plan</Button>}
        />
      ) : filtered.length === 0 ? (
        <EmptyState title="No matching plans" description="No backup plans match your filter." />
      ) : (
        <div className="space-y-3">
          {filtered.map((plan) => (
            <div
              key={plan.id}
              className={`bg-gray-900 border border-gray-800 rounded-xl px-5 py-4 flex items-center gap-4 ${CLICKABLE_CARD_HOVER} ${selectMode && selectedIds.has(plan.id) ? "ring-1 ring-blue-500/50" : ""}`}
              onClick={(e) => {
                if (isSelectingText(e.currentTarget)) return;
                if (selectMode) toggleSelectOne(plan.id);
                else navigate(`/backup-plans/${plan.id}`);
              }}
              onContextMenu={(e) => {
                if (selectMode) return;
                e.preventDefault();
                e.stopPropagation();
                setContextMenu({ plan, x: e.clientX, y: e.clientY });
              }}
            >
              {selectMode && (
                <input
                  type="checkbox"
                  checked={selectedIds.has(plan.id)}
                  onChange={() => toggleSelectOne(plan.id)}
                  onClick={(e) => e.stopPropagation()}
                  className="rounded bg-gray-700 border-gray-600 flex-shrink-0"
                />
              )}
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 min-w-0">
                  <TruncatedText as="p" text={plan.name} className="text-sm font-medium text-gray-100 truncate" />
                  {findPlanRun(backupQueue, plan.id) && (
                    <span className="text-[10px] uppercase tracking-wide font-medium px-1.5 py-0.5 rounded bg-blue-900/40 border border-blue-700/50 text-blue-300 flex-shrink-0 whitespace-nowrap">
                      {backupQueue.running?.planId === plan.id ? "Running" : "Queued"}
                    </span>
                  )}
                  {retentionRunningFor(plan.id) && (
                    <span className="text-[10px] uppercase tracking-wide font-medium px-1.5 py-0.5 rounded bg-blue-900/40 border border-blue-700/50 text-blue-300 flex-shrink-0 whitespace-nowrap">
                      Applying retention
                    </span>
                  )}
                </div>
                <p className="text-xs text-gray-500 mt-0.5 truncate">
                  {repoName(plan.repoId)} &middot;{" "}
                  {formatPlanSources(plan)}
                  {(() => {
                    const excCount = plan.excludes.filter(e => e.trim() && !e.trim().startsWith('#')).length;
                    const markerCount = plan.excludeIfPresent.filter(e => e.trim() && !e.trim().startsWith('#')).length + (plan.excludeCaches ? 1 : 0);
                    const excFileCount = plan.excludeFiles.length;
                    const parts: string[] = [];
                    if (excCount > 0) parts.push(`${excCount} ${excCount === 1 ? "exclusion" : "exclusions"}`);
                    if (excFileCount > 0) parts.push(`${excFileCount} ${excFileCount === 1 ? "exclude file" : "exclude files"}`);
                    if (markerCount > 0) parts.push(`${markerCount} ${markerCount === 1 ? "marker file" : "marker files"}`);
                    return parts.length > 0 ? ` · ${parts.join(", ")}` : null;
                  })()}
                  {plan.tags.length > 0 && ` · ${plan.tags.join(", ")}`}
                </p>
                {plan.retention && (() => {
                  const r = plan.retention;
                  const parts: string[] = [];
                  if (r.keepLast != null) parts.push(`last ${r.keepLast}`);
                  if (r.keepDaily != null) parts.push(`${r.keepDaily}d`);
                  if (r.keepWeekly != null) parts.push(`${r.keepWeekly}w`);
                  if (r.keepMonthly != null) parts.push(`${r.keepMonthly}mo`);
                  if (r.keepYearly != null) parts.push(`${r.keepYearly}y`);
                  if (r.keepTags?.length) parts.push(`always keep ${r.keepTags.join(", ")}`);
                  return parts.length > 0 ? (
                    <p className="text-xs text-gray-500 mt-0.5 truncate">
                      Retention: {parts.join(" · ")}
                    </p>
                  ) : null;
                })()}
                {(() => {
                  if (!lastRuns) return null;
                  const run = lastRuns[plan.id];
                  if (!run) return <p className="text-xs text-gray-500 mt-0.5 truncate">Last run: Never</p>;
                  return (
                    <p
                      className="text-xs text-gray-500 mt-0.5 truncate"
                      title={formatTimestamp(run.startedAt)}
                    >
                      Last run: {formatRelative(run.startedAt)}
                      {run.error === CANCELLED_BACKUP_ERROR
                        ? " · Cancelled"
                        : run.error
                          ? <> · <span className="text-red-400">Failed</span></>
                          : run.warningCount > 0
                            ? <> · <span className="text-amber-400">{run.missingSourceCount > 0 ? "Incomplete" : "Warnings"}</span></>
                            : null}
                    </p>
                  );
                })()}
              </div>
              {!selectMode && (
              <div className="flex items-center gap-2 flex-shrink-0" onClick={(e) => e.stopPropagation()}>
                <ActionButton
                  label="Edit"
                  title="Edit plan"
                  tone="blue"
                  onClick={() => navigate(`/backup-plans/${plan.id}`)}
                  icon={<PencilIcon className="w-4 h-4" />}
                />
                {hasRetentionRules(plan) && (
                  <ActionButton
                    label="Retention"
                    title={planRepoReadOnly(plan) ? "This plan's repository is read-only" : planRepoAppendOnly(plan) ? APPEND_ONLY_TITLE : "Apply retention policy"}
                    tone="yellow"
                    disabled={retentionDisabled(plan)}
                    onClick={() => openRetentionModal(plan)}
                    icon={
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                          d="M3 4a1 1 0 011-1h16a1 1 0 011 1v2.586a1 1 0 01-.293.707l-6.414 6.414a1 1 0 00-.293.707V17l-4 4v-6.586a1 1 0 00-.293-.707L3.293 7.293A1 1 0 013 6.586V4z" />
                      </svg>
                    }
                  />
                )}
                <ActionButton
                  label="Run"
                  title={planRepoReadOnly(plan) ? "This plan's repository is read-only" : "Run backup now"}
                  tone="green"
                  disabled={planRepoReadOnly(plan)}
                  onClick={() => openBackupModal(plan)}
                  icon={
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                        d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664zM21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                  }
                />
                <ActionButton
                  label="Delete"
                  title="Delete plan"
                  tone="red"
                  onClick={() => setDeleteTarget(plan)}
                  icon={<TrashIcon className="w-4 h-4" />}
                />
              </div>
              )}
            </div>
          ))}
        </div>
      )}

      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          onClose={() => setContextMenu(null)}
          items={[
            {
              label: "Edit Plan",
              onClick: () => navigate(`/backup-plans/${contextMenu.plan.id}`),
            },
            {
              label: "Duplicate Plan…",
              onClick: () => navigate(`/backup-plans/new?from=${encodeURIComponent(contextMenu.plan.id)}`),
            },
            { separator: true },
            {
              label: "Run Backup",
              disabled: planRepoReadOnly(contextMenu.plan),
              onClick: () => openBackupModal(contextMenu.plan),
            },
            ...(hasRetentionRules(contextMenu.plan)
              ? [{ label: "Apply Retention Rules", disabled: retentionDisabled(contextMenu.plan), onClick: () => openRetentionModal(contextMenu.plan) }]
              : []),
            {
              label: "Purge Excluded Files…",
              variant: "danger" as const,
              disabled: retentionDisabled(contextMenu.plan) || !hasPurgeRules(contextMenu.plan)
                || !repos.some((r) => r.id === contextMenu.plan.repoId),
              onClick: () => {
                const repo = repos.find((r) => r.id === contextMenu.plan.repoId);
                if (repo) openPurge(contextMenu.plan, repo);
              },
            },
            { separator: true },
            {
              label: "Delete",
              variant: "danger" as const,
              onClick: () => setDeleteTarget(contextMenu.plan),
            },
          ] satisfies ContextMenuItemDef[]}
        />
      )}

      <Modal
        title={retentionPlan ? `Apply Retention: ${retentionPlan.name}` : "Apply Retention"}
        open={!!retentionPlan}
        onClose={closeRetentionModal}
      >
        {retentionPlan && (
          <div className="space-y-3">
            <div className="text-sm space-y-1">
              <div className="flex justify-between">
                <span className="text-gray-500">Repository</span>
                <span className="text-gray-200">{repoName(retentionPlan.repoId)}</span>
              </div>
              {retentionPlan.retention && (
                <div className="flex justify-between items-start pt-1 border-t border-gray-800 mt-1">
                  <span className="text-gray-500">Retention</span>
                  <span className="text-gray-200 text-right space-y-0.5">
                    {retentionPlan.retention.keepLast != null && <div>keep last {retentionPlan.retention.keepLast}</div>}
                    {retentionPlan.retention.keepDaily != null && <div>keep {retentionPlan.retention.keepDaily} daily</div>}
                    {retentionPlan.retention.keepWeekly != null && <div>keep {retentionPlan.retention.keepWeekly} weekly</div>}
                    {retentionPlan.retention.keepMonthly != null && <div>keep {retentionPlan.retention.keepMonthly} monthly</div>}
                    {retentionPlan.retention.keepYearly != null && <div>keep {retentionPlan.retention.keepYearly} yearly</div>}
                    {!!retentionPlan.retention.keepTags?.length && <div className="break-all">always keep tagged {retentionPlan.retention.keepTags.join(", ")}</div>}
                  </span>
                </div>
              )}
            </div>

            <p className="text-xs text-gray-500">
              Runs <code className="text-gray-400">restic forget{retentionDeferred ? "" : " --prune"}</code> with the plan's retention rules.
              Snapshots outside the policy will be permanently removed.
              {retentionDeferred && " Pruning is deferred for this repository; storage is reclaimed the next time you prune it."}
            </p>

            <div className="min-h-[48px] flex flex-col justify-center">
              {retentionView?.status === "running" && (
                <div className="space-y-1">
                  <div className="flex items-center gap-2 text-sm text-gray-400">
                    <Spinner className="w-4 h-4 text-blue-400 flex-shrink-0" />
                    Applying retention policy…
                  </div>
                  <p className="text-xs text-gray-500">
                    You can close this window. Retention keeps running and appears in the Activity panel.
                  </p>
                </div>
              )}
              {retentionView?.status === "failed" && (
                <div className="p-3 bg-red-900/30 border border-red-700 rounded-lg text-sm text-red-300 font-mono whitespace-pre-wrap break-all">
                  {retentionView.error}
                </div>
              )}
              {retentionView?.status === "done" && (
                <div className="p-3 bg-green-900/30 border border-green-700 rounded-lg text-sm text-green-300">
                  Retention policy applied successfully.
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-1">
              {retentionView?.status === "idle" ? (
                <>
                  <Button variant="secondary" onClick={closeRetentionModal}>Cancel</Button>
                  <Button onClick={startRetention}>Apply Retention</Button>
                </>
              ) : (
                <Button variant="secondary" onClick={closeRetentionModal}>
                  {retentionView?.status === "running" ? "Hide" : "Close"}
                </Button>
              )}
            </div>
          </div>
        )}
      </Modal>

      <Modal
        title="Delete Backup Plan"
        open={!!deleteTarget}
        onClose={() => !deleting && setDeleteTarget(null)}
      >
        <p className="text-sm text-gray-300 mb-5">
          Are you sure you want to delete{" "}
          <span className="font-semibold text-gray-50">{deleteTarget?.name}</span>?
          This only removes the plan definition — existing snapshots are not affected.
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => setDeleteTarget(null)} disabled={deleting}>Cancel</Button>
          <Button variant="danger" loading={deleting} onClick={handleDelete}>Delete</Button>
        </div>
      </Modal>

      {/* Multi-delete modal */}
      <Modal
        title="Delete Backup Plans"
        open={multiDeleteOpen}
        onClose={() => { if (!multiDeleting) { setMultiDeleteOpen(false); setMultiDeleteError(""); } }}
      >
        {multiDeleteError ? (
          <>
            <p className="text-sm text-red-300 mb-4">{multiDeleteError}</p>
            <div className="flex justify-end">
              <Button variant="secondary" onClick={() => { setMultiDeleteOpen(false); setMultiDeleteError(""); }}>Close</Button>
            </div>
          </>
        ) : (
          <>
            <p className="text-sm text-gray-300 mb-4">
              Delete {selectedIds.size} backup plan{selectedIds.size !== 1 ? "s" : ""}?
              This only removes the plan definitions — existing snapshots are not affected.
            </p>
            {hiddenSelected > 0 && (
              <p className="text-sm text-amber-300 mb-4">
                {hiddenSelected} of these {hiddenSelected === 1 ? "is" : "are"} hidden by your filter.
              </p>
            )}
            {multiDeleting && (
              <div className="mb-4">
                <div className="flex justify-between text-xs text-gray-400 mb-1">
                  <span>Deleting plan {multiDeleteProgress.current + 1} of {multiDeleteProgress.total}…</span>
                </div>
                <div className="w-full bg-gray-800 rounded-full h-2">
                  <div
                    className="bg-red-500 h-2 rounded-full transition-all duration-300"
                    style={{ width: `${Math.round((multiDeleteProgress.current / multiDeleteProgress.total) * 100)}%` }}
                  />
                </div>
              </div>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setMultiDeleteOpen(false)} disabled={multiDeleting}>Cancel</Button>
              <Button variant="danger" loading={multiDeleting} onClick={handleMultiDelete}>
                Delete {selectedIds.size} plan{selectedIds.size !== 1 ? "s" : ""}
              </Button>
            </div>
          </>
        )}
      </Modal>

      <Modal
        title="Full Disk Access Not Detected"
        open={!!fdaWarningPlan}
        onClose={() => setFdaWarningPlan(null)}
      >
        <div className="space-y-4">
          <div className="flex items-start gap-3 p-3 bg-amber-900/40 border border-amber-700/50 rounded-lg">
            <WarningIcon className="w-5 h-5 text-amber-400 flex-shrink-0 mt-0.5" />
            <p className="text-sm text-amber-300">
              This plan includes protected paths (e.g. <code className="text-amber-100">~/Library</code>), but Full Disk Access isn't granted — the backup may skip or fail on those paths.
            </p>
          </div>
          <p className="text-sm text-gray-400">
            To fix this, grant Full Disk Access to Resty Desktop in{" "}
            <span className="text-gray-200 font-medium">System Settings → Privacy &amp; Security → Full Disk Access</span>,
            then relaunch the app. macOS requires a relaunch for the new permission to take effect.
          </p>
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="secondary" onClick={() => setFdaWarningPlan(null)}>Cancel</Button>
            <Button variant="secondary" onClick={proceedAfterFdaWarning}>Run Anyway</Button>
          </div>
        </div>
      </Modal>

      <Modal
        title={backupPlan ? `Backup: ${backupPlan.name}` : "Backup"}
        open={!!backupPlan}
        onClose={closeBackupModal}
      >
        {backupPlan && (
          <div className="space-y-3">
            <div className="text-sm space-y-1">
              <div className="flex justify-between">
                <span className="text-gray-500">Repository</span>
                <span className="text-gray-200">{repoName(backupPlan.repoId)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-500">Sources</span>
                <span className="text-gray-200">{formatPlanSources(backupPlan)}</span>
              </div>
              {backupPlan.excludes.filter(e => e.trim() && !e.trim().startsWith('#')).length > 0 && (
                <div className="flex justify-between">
                  <span className="text-gray-500">Exclusions</span>
                  <span className="text-gray-200">{backupPlan.excludes.filter(e => e.trim() && !e.trim().startsWith('#')).length} rules</span>
                </div>
              )}
              {(backupPlan.excludeIfPresent.filter(e => e.trim() && !e.trim().startsWith('#')).length > 0 || backupPlan.excludeCaches) && (
                <div className="flex justify-between">
                  <span className="text-gray-500">Marker files</span>
                  <span className="text-gray-200">
                    {backupPlan.excludeIfPresent.filter(e => e.trim() && !e.trim().startsWith('#')).length + (backupPlan.excludeCaches ? 1 : 0)}
                  </span>
                </div>
              )}
              {backupPlan.packSize != null && (
                <div className="flex justify-between">
                  <span className="text-gray-500">Pack size</span>
                  <span className="text-gray-200">{backupPlan.packSize} MiB</span>
                </div>
              )}
              {isWindows() && backupPlan.excludeCloudFiles && (
                <div className="flex justify-between">
                  <span className="text-gray-500">Cloud-only files</span>
                  <span className="text-gray-200">Skipped</span>
                </div>
              )}
              {isWindows() && backupPlan.useFsSnapshot && (
                <div className="flex justify-between">
                  <span className="text-gray-500">VSS snapshot</span>
                  <span className="text-gray-200">On</span>
                </div>
              )}
              {backupPlan.retention && (
                <div className="flex justify-between items-start pt-1 border-t border-gray-800 mt-1">
                  <span className="text-gray-500">Retention</span>
                  <span className="text-gray-200 text-right space-y-0.5">
                    {backupPlan.retention.keepLast != null && <div>keep last {backupPlan.retention.keepLast}</div>}
                    {backupPlan.retention.keepDaily != null && <div>keep {backupPlan.retention.keepDaily} daily</div>}
                    {backupPlan.retention.keepWeekly != null && <div>keep {backupPlan.retention.keepWeekly} weekly</div>}
                    {backupPlan.retention.keepMonthly != null && <div>keep {backupPlan.retention.keepMonthly} monthly</div>}
                    {backupPlan.retention.keepYearly != null && <div>keep {backupPlan.retention.keepYearly} yearly</div>}
                    {!!backupPlan.retention.keepTags?.length && <div className="break-all">always keep tagged {backupPlan.retention.keepTags.join(", ")}</div>}
                  </span>
                </div>
              )}
            </div>

            <div className="min-h-[76px] flex flex-col justify-center">
              {!runId && laneBusy && (
                <p className="text-sm text-gray-400 break-words">
                  {backupQueue.running ? `${backupQueue.running.planName} is backing up.` : "Other backups are waiting."}
                  {" "}This one will be added to the queue.
                </p>
              )}
              {runId && !result && !running && !queued && (
                <p className="text-sm text-gray-400">Starting…</p>
              )}
              {queued && (
                <p className="text-sm text-gray-400">
                  This plan is already queued{queued.priority ? "" : " by a schedule"}. {ahead} ahead.
                </p>
              )}
              {running && (
                <div className="space-y-2">
                  {fromSchedule && (
                    <p className="text-sm text-gray-400">This plan is already running from a schedule.</p>
                  )}
                  <div className="flex justify-between text-xs text-gray-400">
                    <span>
                      {progress
                        ? `${(progress.itemsDone ?? 0).toLocaleString()} / ${(progress.itemsTotal ?? 0).toLocaleString()} files`
                        : running.phase === "backup" ? "Starting…" : "Backup saved"}
                    </span>
                    <span>
                      {running.phase === "backup" && progress?.secondsRemaining != null
                        ? `~${formatDuration(progress.secondsRemaining)} remaining`
                        : `${formatDuration(elapsedSeconds)} elapsed`}
                    </span>
                  </div>
                  <div className="w-full bg-gray-800 rounded-full h-2 overflow-hidden">
                    <div
                      className="bg-blue-500 h-2 rounded-full transition-all duration-500"
                      style={{ width: `${((progress?.percentDone ?? (running.phase === "backup" ? 0 : 1)) * 100).toFixed(1)}%` }}
                    />
                  </div>
                  {running.phase === "retention" ? (
                    <p className="text-xs text-gray-400">Applying retention rules…</p>
                  ) : running.phase === "waitingForRepo" ? (
                    <p className="text-xs text-gray-400">Waiting for the repository to be free…</p>
                  ) : (
                    <p className="text-xs text-gray-500 font-mono truncate" title={progress?.currentFiles?.[0] ?? ""}>
                      {progress?.currentFiles?.[0] ?? "Backing up…"}
                    </p>
                  )}
                </div>
              )}

              {(requestError || result?.error || result?.retentionError) && (
                <div className="p-3 bg-red-900/30 border border-red-700 rounded-lg text-sm text-red-300 font-mono whitespace-pre-wrap break-all">
                  {requestError ||
                    result?.error ||
                    `Backup succeeded, but retention was not applied: ${result?.retentionError}`}
                </div>
              )}
              {result?.status === "cancelled" && (
                <p className="text-sm text-gray-400">Backup cancelled.</p>
              )}
              {backupOutcome && backupOutcome.warningCount > 0 && (
                <div className="p-3 bg-amber-900/20 border border-amber-700/50 rounded-lg text-sm space-y-2 max-h-72 overflow-auto">
                  <p className="text-amber-300 font-medium">
                    {backupOutcome.missingSourceCount > 0
                      ? "Backup incomplete: source path missing."
                      : "Backup completed with warnings."}
                    {" "}A snapshot was saved.
                  </p>
                  <BackupWarningsList
                    warnings={backupOutcome.warnings}
                    warningCount={backupOutcome.warningCount}
                    missingSourceCount={backupOutcome.missingSourceCount}
                    retentionSkippedReason={!!backupPlan?.retention && hasRetentionRules(backupPlan) ? backupOutcome.retentionSkippedReason : null}
                    fdaHint={!!fdaStatus?.supported && !fdaStatus.granted && backupOutcome.warnings.some((w) => isPermissionWarning(w.message))}
                  />
                </div>
              )}
              {backupOutcome && backupOutcome.warningCount === 0 && !result?.retentionError && (
                <div className="p-3 bg-green-900/30 border border-green-700 rounded-lg text-sm text-green-300">
                  Backup completed successfully.
                  {backupOutcome.retentionSkippedReason === "appendOnly" && !!backupPlan?.retention && hasRetentionRules(backupPlan) && (
                    <span className="block text-amber-300 mt-1">
                      Retention was not applied: this repository is on an append-only server, which
                      refuses to delete snapshots.
                    </span>
                  )}
                </div>
              )}
            </div>

            <div className="flex flex-wrap justify-end gap-2 pt-1">
              <Button variant="secondary" onClick={closeBackupModal}>
                {runId ? "Close" : "Cancel"}
              </Button>
              {running?.phase === "backup" && (
                <Button
                  variant="danger"
                  disabled={isStopping}
                  onClick={() => stopRun(running.operationId, `${running.operationId}:${running.phase}`)}
                >
                  {isStopping ? "Stopping…" : fromSchedule ? "Stop scheduled backup" : "Stop Backup"}
                </Button>
              )}
              {running?.phase === "waitingForRepo" && (
                <Button
                  variant="danger"
                  disabled={isStopping}
                  onClick={() => stopRun(running.operationId, `${running.operationId}:${running.phase}`)}
                >
                  Skip retention
                </Button>
              )}
              {queued && (
                <Button
                  variant="danger"
                  disabled={stoppingKey === `${queued.operationId}:queued`}
                  onClick={() => stopRun(queued.operationId, `${queued.operationId}:queued`)}
                >
                  Remove from queue
                </Button>
              )}
              {queued && !queued.priority && (
                <Button onClick={startBackup} loading={submitting} disabled={submitting}>
                  Run next
                </Button>
              )}
              {!runId && (
                <Button onClick={startBackup} loading={submitting} disabled={submitting}>
                  {laneBusy ? "Add to Queue" : "Start Backup"}
                </Button>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
