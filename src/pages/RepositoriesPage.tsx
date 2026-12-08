import { useEffect, useRef, useState, type MouseEvent, type FormEvent } from "react";
import ContextMenu, { type ContextMenuItemDef } from "../components/ContextMenu";
import { useNavigate, useSearchParams } from "react-router-dom";
import { open } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";
import { useActivity } from "../lib/activity";
import {
  addRepo,
  cancelIndexBatch,
  cancelMirror,
  cancelPrune,
  checkRepo,
  getActiveIndexBatch,
  getRepoCredentials,
  getRepoPassword,
  getRepoStats,
  getSnapshotIndexStatus,
  indexSnapshotsBatch,
  initRepo,
  listRepos,
  listSnapshots,
  mirrorRepo,
  pruneRepo,
  refreshRepoStats,
  refreshSnapshots,
  removeRepo,
  renameRepo,
  updateRepoSecrets,
  updateRepoPath,
  updateRepoDeferPrune,
  updateRepoReadOnly,
  updateRepoInsecureTls,
  updateRepoAppendOnly,
  detectAppendOnly,
  testRepoConnection,
} from "../lib/invoke";
import type { ActiveIndexBatchStatus, CheckResult, Repository, ResticStats, TaskEvent } from "../lib/types";
import { INDEX_BATCH_ALREADY_ACTIVE_ERROR, MIRROR_ALREADY_ACTIVE_ERROR, isRemoteRepo } from "../lib/types";
import {
  commonCredentialKeys,
  detectBackend,
  hasBrokenRestUserinfo,
  applyAppendOnlyProbe,
  hasInlineRestUserinfo,
  insecureTlsConflict,
  isRestLoginKey,
  supportsAppendOnly,
  supportsInsecureTls,
} from "../lib/backends";
import { formatRelative, formatRepoSize, formatTimestamp } from "../lib/format";
import { uniqueCopyName, isSelectingText, isWindows, localPathError, localPathExample } from "../lib/utils";
import Button from "../components/Button";
import ActionButton from "../components/ActionButton";
import Input from "../components/Input";
import Modal from "../components/Modal";
import EmptyState from "../components/EmptyState";
import Spinner from "../components/Spinner";
import ProgressBar from "../components/ProgressBar";
import Tooltip from "../components/Tooltip";
import InsecureTlsField from "../components/InsecureTlsField";
import AppendOnlyField from "../components/AppendOnlyField";
import RestServerLogin from "../components/RestServerLogin";
import TruncatedText from "../components/TruncatedText";
import { TrashIcon, PencilIcon, CheckCircleIcon, XCircleIcon, ChevronDownIcon, SearchIcon } from "../components/icons";
import { CLICKABLE_CARD_HOVER } from "../lib/styles";

type ModalMode = "add" | "init" | null;

export default function RepositoriesPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [repos, setRepos] = useState<Repository[]>([]);
  const [statsMap, setStatsMap] = useState<Record<string, ResticStats | null>>({});
  // Per-row spinner (statsRefreshing) and failure marker (statsFailed) are both bus-driven
  // rather than local state, so they reflect a refresh that's still running/failed even if
  // the user navigated away and back. No error text is tracked — see activity.tsx's module
  // doc comment for why a plain boolean marker is the deliberate choice.
  // statsRefreshAllProgress/setStatsRefreshAllProgress live in ActivityProvider (not local
  // state) so the Activity panel can show this button's batch progress too, and so it survives
  // navigating away from this page mid-refresh — see activity.tsx's doc comment on that field
  // for why it's tracked separately from statsRefreshing (which is always 1 throughout this
  // operation, since it refreshes repos one at a time, not in parallel — see handleRefreshAll).
  const { statsRefreshing, statsFailed, activeMirrors, statsRefreshAllProgress, setStatsRefreshAllProgress } = useActivity();
  // Deliberately no local `refreshingAll` state — an earlier version had one, gating the
  // buttons below via `disabled={refreshingAll}`. It reset to `false` on every remount
  // (plain useState), while `statsRefreshAllProgress` lives in ActivityProvider specifically
  // so the batch survives navigating away and back — so after a remount mid-refresh, the
  // button correctly showed live progress but was clickable again, letting a second
  // concurrent `handleRefreshAll` loop start. `statsRefreshAllProgress != null` is the same
  // "is a refresh-all running" fact, sourced from state that's actually accurate no matter
  // when this component (re)mounted.
  const refreshingAll = statsRefreshAllProgress != null;
  const [modalMode, setModalMode] = useState<ModalMode>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [form, setForm] = useState({ name: "", path: "", password: "" });
  const [noPassword, setNoPassword] = useState(false);
  // Which required fields the last Open/Create/Test attempt found empty — each is marked on its
  // field, and cleared as soon as the user edits it.
  const nameInputRef = useRef<HTMLInputElement>(null);
  const localPathInputRef = useRef<HTMLInputElement>(null);
  const [fieldErrors, setFieldErrors] = useState<{ name?: string; path?: string; password?: string }>({});
  const [readOnly, setReadOnly] = useState(false);
  const [insecureTls, setInsecureTls] = useState(false);
  const [appendOnly, setAppendOnly] = useState(false);
  const [pathMode, setPathMode] = useState<"local" | "remote">("local");
  // Optional backend credentials for the add/open modal — a flat key/value list
  // (e.g. ["B2_ACCOUNT_ID", "..."]) shown under the Remote URL field for any
  // remote path, not gated on a specific backend kind. Left empty, a repo uses
  // restic's own credential chain (env, ~/.aws/credentials, an IAM role) exactly
  // as it always has — see CLAUDE.md's "Backend credentials" section. Rust's
  // validate_credentials (backends.rs) is the authority on required/allowed keys
  // per detected kind; this form does no client-side validation of its own.
  const [credentialRows, setCredentialRows] = useState<[string, string][]>([]);
  // Non-null only while the add modal is open in "duplicate" flavor — drives the modal
  // title, the submit label, and the secrets-load guard below. modalMode stays "add" so
  // every mode-gated control (Test Connection, Read-only, No Password) comes along
  // unchanged.
  const [duplicateSource, setDuplicateSource] = useState<Repository | null>(null);
  // Same both-or-neither guard as the edit modal's editSecretsLoading/editSecretsError
  // (see openDuplicateModal for why a partial load is unsafe here too).
  const [duplicateSecretsLoading, setDuplicateSecretsLoading] = useState(false);
  const [duplicateSecretsError, setDuplicateSecretsError] = useState(false);
  const [editTarget, setEditTarget] = useState<Repository | null>(null);
  const [editName, setEditName] = useState("");
  const [editPath, setEditPath] = useState("");
  const [editPassword, setEditPassword] = useState("");
  const [editNoPassword, setEditNoPassword] = useState(false);
  const [editReadOnly, setEditReadOnly] = useState(false);
  const [editInsecureTls, setEditInsecureTls] = useState(false);
  const [editAppendOnly, setEditAppendOnly] = useState(false);
  const [editDeferPrune, setEditDeferPrune] = useState(false);
  // Populated with stored credential values when the edit modal opens (see
  // getRepoCredentials — values DO round-trip, same threat model as getRepoPassword).
  // Save sends whatever rows are present (blank-key rows are dropped); "Clear stored
  // credentials" empties the list, which saves an empty list → ambient mode.
  const [editCredentialRows, setEditCredentialRows] = useState<[string, string][]>([]);
  // Snapshot of credentials as loaded from the server, for dirty-checking on save
  // (skip the re-write if nothing changed — matches the password field's pattern).
  const [editLoadedCredentials, setEditLoadedCredentials] = useState<[string, string][]>([]);
  // Guards the save path against acting on partially-loaded secret state — see
  // openEditModal. `editSecretsError` latches until the modal is reopened. Without
  // this, a failed/slow getRepoCredentials left editCredentialRows at its initial `[]`,
  // and a password-only save would then send credentials: [] — which
  // update_repo_secrets reads as "clear stored credentials" — silently destroying them.
  const [editSecretsLoading, setEditSecretsLoading] = useState(false);
  const [editSecretsError, setEditSecretsError] = useState(false);
  const [editTestResult, setEditTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [editTesting, setEditTesting] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Repository | null>(null);
  const [deleteError, setDeleteError] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  // Mirror is queued/fire-and-forget (mirror_repo returns its operationId immediately — see
  // snapshot.rs), so this modal is a small state machine rather than a single blocking await
  // like prune's below: mirrorSource/mirrorDestId control the destination-picker phase;
  // mirrorOpId (set once mirrorRepo's promise resolves) switches to the queued/running phase,
  // whose live state (queued vs running) is read directly from ActivityProvider's
  // activeMirrors — never duplicated into page-local state — and attributed strictly by
  // operationId (not repoId), since multiple mirrors can target the same destination at once
  // (see activity.tsx's ActiveMirror doc comment). mirrorOutcome is set by this page's own
  // `task` listener below once that operationId reaches a terminal phase. There is
  // deliberately no re-adoption path (unlike "Index All"'s getActiveIndexBatch) — a
  // backgrounded mirror stays fully visible/cancellable via the Activity panel, so reopening
  // this modal for a repo always starts a fresh picker; the (src, dest) dedup guard on the
  // backend rejects an exact accidental repeat.
  const [mirrorSource, setMirrorSource] = useState<Repository | null>(null);
  const [mirrorDestId, setMirrorDestId] = useState("");
  const [mirrorStarting, setMirrorStarting] = useState(false);
  const [mirrorOpId, setMirrorOpId] = useState<string | null>(null);
  // Shown inline on the destination-picker phase only — a rejected mirrorRepo() call (e.g. the
  // (src, dest) dedup guard) before anything was ever queued, so the user stays on the picker
  // and can adjust the destination or retry.
  const [mirrorPickerError, setMirrorPickerError] = useState("");
  const [mirrorOutcome, setMirrorOutcome] = useState<"done" | "cancelled" | "failed" | null>(null);
  // Only populated when mirrorOutcome === "failed", from the terminal task event's error field.
  const [mirrorFailureError, setMirrorFailureError] = useState("");
  // Set the first time the current mirrorOpId is actually observed in activeMirrors — see the
  // backstop effect below. Reset alongside every setMirrorOpId(null).
  const mirrorSeenRef = useRef(false);
  const [contextMenu, setContextMenu] = useState<{ repo: Repository; x: number; y: number } | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkResult, setCheckResult] = useState<CheckResult | null>(null);
  const [checkRepoName, setCheckRepoName] = useState("");
  const [pruneTarget, setPruneTarget] = useState<Repository | null>(null);
  // Decoupled from pruneTarget so the modal can be hidden while a prune keeps running in the
  // background (see closePruneModal) — pruneTarget stays set so reopening shows the same
  // repo's live progress instead of a blank state. Mirrors SettingsPage's "Prune All" modal.
  const [pruneModalOpen, setPruneModalOpen] = useState(false);
  const [pruning, setPruning] = useState(false);
  const [pruneDone, setPruneDone] = useState(false);
  const [pruneCancelled, setPruneCancelled] = useState(false);
  const [pruneError, setPruneError] = useState("");
  const [pruneElapsed, setPruneElapsed] = useState(0);
  const pruneStartRef = useRef<number>(0);
  // "Index All Snapshots" modal — mirrors RepoSearchPage.tsx's own batch-tracking state
  // (deliberate duplication, see CLAUDE.md's "Known, deferred frontend duplication"), scoped to
  // whichever repo the context menu most recently targeted rather than a whole page, since this
  // page can trigger a batch for any repo. `indexAllRepo` persists independently of
  // `indexAllOpen` so the modal can be dismissed while its batch keeps running (progress is
  // still visible via ActivityPanel's activeIndexBatches in the meantime), and reopening the
  // context menu for the same repo resumes tracking instead of restarting.
  const [indexAllRepo, setIndexAllRepo] = useState<Repository | null>(null);
  const [indexAllOpen, setIndexAllOpen] = useState(false);
  const [indexAllError, setIndexAllError] = useState("");
  // True when handleIndexAll's fetch found nothing left to index (repo fully indexed, or has no
  // snapshots at all) — lets the modal explain that instead of silently closing right after it
  // opened, which otherwise reads as an unexplained flash.
  const [indexAllNothingToDo, setIndexAllNothingToDo] = useState(false);
  const [indexAllTargets, setIndexAllTargets] = useState<string[]>([]);
  const [indexAllCompleted, setIndexAllCompleted] = useState<Set<string>>(new Set());
  const [indexAllFailedSet, setIndexAllFailedSet] = useState<Set<string>>(new Set());
  const [indexAllStopped, setIndexAllStopped] = useState(false);
  const indexAllTargetsRef = useRef<string[]>([]);
  type IndexAllBatchState =
    | { kind: "idle" }
    | { kind: "starting" }
    | { kind: "queued"; operationId: string }
    | { kind: "running"; operationId: string };
  const [indexAllBatchState, setIndexAllBatchState] = useState<IndexAllBatchState>({ kind: "idle" });
  const indexAllBatchActive = indexAllBatchState.kind !== "idle";
  const indexAllQueued = indexAllBatchState.kind === "queued";
  const indexAllOperationId =
    indexAllBatchState.kind === "queued" || indexAllBatchState.kind === "running" ? indexAllBatchState.operationId : null;
  const indexAllTotal = indexAllTargets.length;
  const indexAllDoneCount = indexAllCompleted.size + indexAllFailedSet.size;
  const indexAllFailedCount = indexAllFailedSet.size;
  // Whether each repo has at least one snapshot that isn't fully indexed — drives the "Index All
  // Snapshots" context-menu item's disabled state. Missing key = not yet checked; treated as
  // enabled (fail open) rather than blocking the menu item until this loads, since clicking it
  // with nothing to do just shows the "already indexed" modal branch.
  const [repoNeedsIndexing, setRepoNeedsIndexing] = useState<Record<string, boolean>>({});

  const load = () =>
    listRepos()
      .then((r) => { setRepos(r); return r; })
      .catch(() => [] as Repository[]);

  const fetchStatsForLocal = (repoList: Repository[]) => {
    for (const repo of repoList) {
      getRepoStats(repo.id)
        .then((s) => setStatsMap((prev) => ({ ...prev, [repo.id]: s })))
        .catch(() => setStatsMap((prev) => ({ ...prev, [repo.id]: null })));
    }
  };

  useEffect(() => {
    load().then(fetchStatsForLocal);
  }, []);

  // Populates repoNeedsIndexing for every currently-known repo — cache-only reads (no restic
  // calls, see CLAUDE.md's Restic Integration section on list_snapshots/get_snapshot_index_status),
  // so it's cheap to recompute whenever the repo list changes (add/edit/delete), not just on mount.
  useEffect(() => {
    let cancelled = false;
    for (const repo of repos) {
      Promise.all([listSnapshots(repo.id), getSnapshotIndexStatus(repo.id)])
        .then(([snaps, statusMap]) => {
          if (cancelled) return;
          const needsIndexing = snaps.some((s) => statusMap[s.id] !== "complete");
          setRepoNeedsIndexing((prev) => ({ ...prev, [repo.id]: needsIndexing }));
        })
        .catch(() => {});
    }
    return () => { cancelled = true; };
  }, [repos]);

  // Keeps repoNeedsIndexing live once loaded: a per-snapshot index finishing (whether from this
  // page's own "Index All", RepoSearchPage's, or the background auto-indexer) can flip a repo
  // to fully indexed, and a fresh snapshots:refreshed (new backup picked up by the cache warmer)
  // can flip it back to needing indexing.
  useEffect(() => {
    let cancelled = false;
    let unlistenTask: (() => void) | undefined;
    let unlistenSnapshots: (() => void) | undefined;

    const refresh = (repoId: string) => {
      Promise.all([listSnapshots(repoId), getSnapshotIndexStatus(repoId)])
        .then(([snaps, statusMap]) => {
          if (cancelled) return;
          const needsIndexing = snaps.some((s) => statusMap[s.id] !== "complete");
          setRepoNeedsIndexing((prev) => ({ ...prev, [repoId]: needsIndexing }));
        })
        .catch(() => {});
    };

    listen<TaskEvent>("task", (e) => {
      const t = e.payload;
      if (t.kind === "index" && t.phase === "finished") refresh(t.repoId);
    }).then((u) => {
      if (cancelled) { u(); return; }
      unlistenTask = u;
    });

    listen<{ repoId: string }>("snapshots:refreshed", (e) => {
      refresh(e.payload.repoId);
    }).then((u) => {
      if (cancelled) { u(); return; }
      unlistenSnapshots = u;
    });

    return () => { cancelled = true; unlistenTask?.(); unlistenSnapshots?.(); };
  }, []);

  useEffect(() => {
    if (searchParams.get("action") === "new-repo") {
      openModal("init");
      setSearchParams({}, { replace: true });
    }
    // setSearchParams is a stable react-router reference
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  // Owns row-data updates (the numbers) for both the per-row and "Refresh All" buttons below.
  // Only "finished" is handled here — the failure marker (statsFailed) and spinner
  // (statsRefreshing) are both already derived by ActivityProvider from the same bus, so this
  // page doesn't need its own "failed" branch. refreshRepoStats already writes repo_stats_cache
  // before it emits "finished" (see repo.rs's fetch_and_cache_stats), so re-reading here is a
  // guaranteed cache hit — it never re-triggers a restic call or another task event.
  useEffect(() => {
    const unlistenTask = listen<TaskEvent>("task", (e) => {
      const t = e.payload;
      if (t.kind !== "stats" || t.targetId || t.phase !== "finished") return;
      getRepoStats(t.repoId)
        .then((s) => setStatsMap((prev) => ({ ...prev, [t.repoId]: s })))
        .catch(() => {});
    });
    return () => { unlistenTask.then((fn) => fn()); };
  }, []);

  // Fire-and-forget: display updates (spinner via statsRefreshing, data via the task listener
  // above) are entirely event-driven now, not chained off this promise.
  const refreshRow = (repo: Repository) => {
    refreshRepoStats(repo.id).catch(() => {});
  };

  useEffect(() => {
    indexAllTargetsRef.current = indexAllTargets;
  }, [indexAllTargets]);

  // Adopts a batch reported by getActiveIndexBatch as this modal's tracked state — shared by
  // handleIndexAll's "already running" paths (a fresh call rejected because one exists, or a
  // repo we're re-opening the modal for that already has one). `statusMap` is passed in rather
  // than read from state to avoid racing a just-fetched local value.
  const adoptIndexAllBatch = (status: ActiveIndexBatchStatus, statusMap: Record<string, string>) => {
    const completed = new Set(status.targetIds.filter((id) => statusMap[id] === "complete"));
    setIndexAllTargets(status.targetIds);
    setIndexAllCompleted(completed);
    setIndexAllFailedSet(new Set());
    setIndexAllBatchState({ kind: status.started ? "running" : "queued", operationId: status.operationId });
  };

  // Live progress while a batch is tracked — mirrors RepoSearchPage.tsx's own `task` listener,
  // scoped to whichever repo the modal currently targets.
  useEffect(() => {
    const repoId = indexAllRepo?.id;
    if (!repoId) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    listen<TaskEvent>("task", (e) => {
      const t = e.payload;
      if (t.kind !== "index" || t.repoId !== repoId) return;
      // The batch-level op (no targetId) — tracks queued/running/idle for the Stop button and
      // progress header. Per-snapshot ops (targetId set) update the completed/failed sets below.
      if (!t.targetId) {
        if (t.origin !== "manual") return;
        if (t.phase === "pending") {
          setIndexAllBatchState({ kind: "queued", operationId: t.operationId });
        } else if (t.phase === "started") {
          setIndexAllBatchState({ kind: "running", operationId: t.operationId });
        } else if (t.phase === "finished" || t.phase === "failed" || t.phase === "cancelled") {
          setIndexAllBatchState({ kind: "idle" });
        }
        return;
      }
      if (t.phase !== "finished" && t.phase !== "failed") return;
      const snapshotId = t.targetId;
      if (!indexAllTargetsRef.current.includes(snapshotId)) return;
      if (t.phase === "finished") {
        setIndexAllCompleted((prev) => {
          if (prev.has(snapshotId)) return prev;
          const next = new Set(prev);
          next.add(snapshotId);
          return next;
        });
      } else {
        setIndexAllFailedSet((prev) => {
          if (prev.has(snapshotId)) return prev;
          const next = new Set(prev);
          next.add(snapshotId);
          return next;
        });
      }
    }).then((u) => {
      if (cancelled) { u(); return; }
      unlisten = u;
    });
    return () => { cancelled = true; unlisten?.(); };
  }, [indexAllRepo?.id]);

  const handleIndexAll = async (repo: Repository) => {
    // Already tracking a running/queued batch for this exact repo — just reopen the modal
    // rather than restarting (index_snapshots_batch would reject a duplicate call anyway).
    if (indexAllRepo?.id === repo.id && indexAllBatchActive) {
      setIndexAllOpen(true);
      return;
    }
    setIndexAllRepo(repo);
    setIndexAllError("");
    setIndexAllStopped(false);
    setIndexAllNothingToDo(false);
    setIndexAllTargets([]);
    setIndexAllCompleted(new Set());
    setIndexAllFailedSet(new Set());
    setIndexAllOpen(true);
    setIndexAllBatchState({ kind: "starting" });
    try {
      const [snaps, statusMap] = await Promise.all([listSnapshots(repo.id), getSnapshotIndexStatus(repo.id)]);
      // A batch might already be running for this repo from elsewhere (e.g. its Search page) —
      // adopt it instead of starting a duplicate.
      const active = await getActiveIndexBatch(repo.id).catch(() => null);
      if (active) {
        adoptIndexAllBatch(active, statusMap);
        return;
      }
      const targets = snaps
        .filter((s) => statusMap[s.id] !== "complete" && statusMap[s.id] !== "in_progress")
        .map((s) => s.id);
      if (targets.length === 0) {
        setIndexAllBatchState({ kind: "idle" });
        setIndexAllNothingToDo(true);
        return;
      }
      setIndexAllTargets(targets);
      // Indexed sequentially, one snapshot at a time, by the backend — progress arrives via
      // the task listener above.
      await indexSnapshotsBatch(repo.id, targets);
    } catch (err) {
      if (String(err) === INDEX_BATCH_ALREADY_ACTIVE_ERROR) {
        try {
          const [status, statusMap] = await Promise.all([getActiveIndexBatch(repo.id), getSnapshotIndexStatus(repo.id)]);
          if (status) {
            adoptIndexAllBatch(status, statusMap);
            return;
          }
        } catch {
          // fall through to idle below
        }
        setIndexAllBatchState({ kind: "idle" });
        return;
      }
      setIndexAllError("Failed to start indexing.");
      setIndexAllBatchState({ kind: "idle" });
    }
  };

  const handleStopIndexAll = async () => {
    if (!indexAllOperationId) return;
    try {
      await cancelIndexBatch(indexAllOperationId);
      setIndexAllStopped(true);
    } catch {
      // best-effort; batch will keep running if this fails
    }
  };

  const handleRefreshRow = (e: MouseEvent, repo: Repository) => {
    e.stopPropagation();
    refreshRow(repo);
  };

  const handleRefreshAll = async () => {
    // Includes remote repos unconditionally — this is a manual, user-initiated action, and
    // stats never refresh on their own anymore, so there's no surprise-bandwidth risk to guard
    // against with remote_auto_refresh here (that setting still gates every *automatic* remote
    // activity: the cache warmer's snapshot/index sweep, SnapshotsPage's background refresh,
    // and Index All — see CLAUDE.md's Restic Integration section).
    // One repo at a time, not Promise.allSettled/parallel (as this was originally, and stayed,
    // since 67e48f4) — each `restic stats` call is a real subprocess with no cap, unlike
    // indexing (IndexHandle::gate limits that to one process app-wide after a prior RAM
    // incident — see CLAUDE.md's Intentional Designs). Firing one per repo simultaneously could
    // spike CPU/disk/network noticeably with several repos, especially alongside an "Index All"
    // batch also running. Each call's outcome is still picked up by the bus regardless of
    // ordering (finished → the page's own "task" listener refreshes statsMap; failed → sets
    // statsFailed via ActivityProvider), same as a single row refresh — the `.catch` here only
    // keeps the loop moving to the next repo if one call rejects, it doesn't drive any UI state.
    //
    // `current` is 0-indexed (the completed-so-far count, matching SnapshotsPage's
    // multiDeleteProgress/multiCopyProgress convention exactly — set to the loop index
    // *before* that item starts, with the render adding +1 to show "working on item N").
    // Wrapped in try/finally so this is guaranteed to clear even if something in the loop
    // throws unexpectedly (every awaited call already has its own `.catch`, so this is a
    // backstop, not the primary path) — the Activity panel has no other way to notice a
    // stuck batch the way a backend task would via OperationCtx's Drop.
    try {
      for (let i = 0; i < repos.length; i++) {
        setStatsRefreshAllProgress({ current: i, total: repos.length });
        await refreshRepoStats(repos[i].id).catch(() => {});
      }
    } finally {
      setStatsRefreshAllProgress(null);
    }
  };

  // Trims a credential row's value before submit — except RESTIC_REST_PASSWORD,
  // where leading/trailing whitespace can be a real part of the password and
  // trimming it would produce a silently wrong value (a confusing 401) rather than
  // a helpful cleanup. Every other credential (AWS_*, B2_*, arbitrary Other keys)
  // keeps the existing trim-on-submit behavior.
  const credentialValue = (key: string, value: string) =>
    key === "RESTIC_REST_PASSWORD" ? value : value.trim();

  // Assembles the repository path for the add/open modal: s3/b2 build it from
  // their own bucket/endpoint fields rather than a freely-typed path, matching
  // detectBackend's total prefix logic on the Rust side (backends.rs).
  // Backend credentials to submit for the add/open modal — a flat key/value list,
  // same shape for every backend (matches restic's own env-var interface). Blank
  // keys are dropped; a value left blank is sent as-is (Rust skips empty-valued
  // credentials — see apply_backend_env — and validate_credentials reports a
  // clear "missing required credential" error if that leaves a required key unset).
  const buildAddCredentials = (): [string, string][] =>
    credentialRows
      .map(([k, v]): [string, string] => [k.trim(), credentialValue(k.trim(), v)])
      .filter(([k]) => k !== "");

  const resetAddForm = () => {
    setForm({ name: "", path: "", password: "" });
    setFieldErrors({});
    setNoPassword(false);
    setReadOnly(false);
    setInsecureTls(false);
    setAppendOnly(false);
    setPathMode("local");
    setCredentialRows([]);
    setTestResult(null);
    setDuplicateSource(null);
    setDuplicateSecretsLoading(false);
    setDuplicateSecretsError(false);
  };

  // The path the add dialog submits and tests. A duplicate's untouched path is the source's,
  // passed through as stored (see resolveEditPath).
  const addPath = () => (form.path === duplicateSource?.path ? form.path : form.path.trim());

  // The required fields of the add/open/create dialog that are still empty, with the message
  // to show on each. `needName` is false for Test Connection, which doesn't need a name.
  const requiredFieldErrors = (needName: boolean) => {
    const errs: { name?: string; path?: string; password?: string } = {};
    if (needName && !form.name.trim()) errs.name = "Enter a name for this repository.";
    const path = form.path.trim();
    if (!path) errs.path = pathMode === "local" ? "Enter or choose a folder." : "Enter the repository URL.";
    else if (pathMode === "local" && form.path !== duplicateSource?.path) {
      const invalid = localPathError(path, isWindows());
      if (invalid) errs.path = invalid;
    }
    if (!noPassword && !form.password) errs.password = "Enter the repository password.";
    return errs;
  };

  // The same missing fields, named in one line beside the buttons: the fields themselves are
  // marked too, but Name sits at the top of the dialog and is out of view when the user has
  // scrolled down to click Open.
  const missingFieldLabels = [
    fieldErrors.name && "Name",
    // A malformed path isn't a missing one; it has its own message under the field.
    fieldErrors.path && !form.path.trim() && (pathMode === "local" ? "Folder" : "Repository URL"),
    fieldErrors.password && "Repository password",
  ].filter((l): l is string => !!l);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (duplicateSecretsLoading || duplicateSecretsError) return;
    const missing = requiredFieldErrors(true);
    if (Object.keys(missing).length > 0) {
      setFieldErrors(missing);
      // Name is the first field and scrolls out of view in a short window; bring it back so the
      // marker on it is actually seen. (The summary beside the buttons names every missing field.)
      if (missing.name) nameInputRef.current?.focus();
      else if (missing.path) localPathInputRef.current?.focus();
      return;
    }
    setLoading(true);
    setError("");
    const id = crypto.randomUUID();
    // Trimmed because both kinds are free text that can carry paste whitespace: an
    // untrimmed remote path (e.g. " rest:https://…") would detect as "local" and
    // silently skip credential validation entirely.
    const path = addPath();
    const credentials = buildAddCredentials();
    try {
      if (modalMode === "init") {
        await initRepo({ id, name: form.name, path, password: form.password, insecureTls: supportsInsecureTls(path) && insecureTls, credentials });
      } else {
        await addRepo({ id, name: form.name, path, password: noPassword ? "" : form.password, readOnly, insecureTls: supportsInsecureTls(path) && insecureTls, appendOnly: supportsAppendOnly(path) && appendOnly, credentials });
        // A duplicate keeps the source's "prune after retention" choice (add has no checkbox for
        // it). Best-effort: the repo already exists, so a failure here must not read as a failed
        // add and invite a second, duplicate-of-the-duplicate submit.
        if (duplicateSource?.deferPrune) {
          await updateRepoDeferPrune(id, true).catch(() => {});
        }
      }
      await load();
      setModalMode(null);
      resetAddForm();
      if (!isRemoteRepo(path)) {
        refreshSnapshots(id).catch(() => {});
        refreshRepoStats(id)
          .then((s) => setStatsMap((prev) => ({ ...prev, [id]: s })))
          .catch(() => {});
      }
    } catch (err: any) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleRemove = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    setDeleteError("");
    try {
      await removeRepo(deleteTarget.id);
      setDeleteTarget(null);
      await load();
    } catch (err: any) {
      setDeleteError(String(err));
    } finally {
      setDeleting(false);
    }
  };

  // The path the edit dialog would save or test, and what's wrong with it. An untouched local
  // path is passed through as stored (not trimmed or validated), so a repo saved with an
  // unusual path can still be renamed or tested.
  const resolveEditPath = (target: Repository): { path: string; error: string | null } => {
    if (isRemoteRepo(target.path)) return { path: editPath.trim(), error: null };
    if (editPath === target.path) return { path: editPath, error: null };
    const path = editPath.trim();
    return { path, error: path === target.path ? null : localPathError(path, isWindows()) };
  };

  const handleRename = async (e: FormEvent) => {
    e.preventDefault();
    if (!editTarget || !editName.trim() || (!editNoPassword && !editPassword.trim())) return;
    if (!editPath.trim()) {
      setEditTestResult({ ok: false, message: "Enter a repository path." });
      return;
    }
    // Never save from a modal whose stored secrets didn't load — editCredentialRows
    // would still be at its unpopulated initial state, and sending that as
    // `credentials` would be read by update_repo_secrets as "clear stored
    // credentials". Save is also disabled in this state (see the Save button below);
    // this is the belt to that braces.
    if (editSecretsLoading || editSecretsError) return;
    const { path: newPath, error: pathError } = resolveEditPath(editTarget);
    if (pathError) {
      setEditTestResult({ ok: false, message: pathError });
      return;
    }
    const originalKind = detectBackend(editTarget.path);
    const newKind = detectBackend(newPath);
    // Backend kind is derived from the path (never stored — see CLAUDE.md), so a
    // path edit that changes the backend while credentials are already *stored*
    // would silently leave those credentials pointed at the wrong kind of backend.
    // Checked against editLoadedCredentials (what's actually stored), not the form's
    // editCredentialRows — a repo with nothing stored yet may legitimately change
    // path and enter new credentials for the new backend in the same save.
    if (newKind !== originalKind && editLoadedCredentials.length > 0) {
      setEditTestResult({
        ok: false,
        message: "This path looks like a different kind of backend than the one this repo's stored credentials were entered for. Clear the stored credentials first, or create a new repository entry instead.",
      });
      return;
    }

    // Trim and drop rows with a blank key. A row with a key but blank value is
    // valid (will be skipped by apply_backend_env, same as the add modal) — that's
    // an explicit user intent, not "I didn't type one yet".
    const newCredentials = editCredentialRows
      .map(([k, v]): [string, string] => [k.trim(), credentialValue(k.trim(), v)])
      .filter(([k]) => k !== "");

    setRenaming(true);
    try {
      if (editName.trim() !== editTarget.name) {
        await renameRepo(editTarget.id, editName.trim());
      }
      if (newPath !== editTarget.path) {
        await updateRepoPath(editTarget.id, newPath);
      }
      const newPassword = editNoPassword ? "" : editPassword.trim();
      const originalPassword = await getRepoPassword(editTarget.id);
      const passwordChanged = newPassword !== originalPassword;
      const credentialsChanged =
        newCredentials.length !== editLoadedCredentials.length ||
        newCredentials.some(([k, v], i) => k !== editLoadedCredentials[i][0] || v !== editLoadedCredentials[i][1]);
      if (passwordChanged || credentialsChanged) {
        await updateRepoSecrets(
          editTarget.id,
          passwordChanged ? newPassword : undefined,
          credentialsChanged ? newCredentials : undefined
        );
      }
      if (editReadOnly !== editTarget.readOnly) {
        await updateRepoReadOnly(editTarget.id, editReadOnly);
      }
      const newInsecureTls = supportsInsecureTls(newPath) && editInsecureTls;
      if (newInsecureTls !== editTarget.insecureTls) {
        await updateRepoInsecureTls(editTarget.id, newInsecureTls);
      }
      const newAppendOnly = supportsAppendOnly(newPath) && editAppendOnly;
      if (newAppendOnly !== editTarget.appendOnly) {
        await updateRepoAppendOnly(editTarget.id, newAppendOnly);
      }
      // The checkbox is disabled while read-only, so its stored value is left alone rather than
      // reset — unticking read-only later brings the same choice back.
      if (!editReadOnly && editDeferPrune !== editTarget.deferPrune) {
        await updateRepoDeferPrune(editTarget.id, editDeferPrune);
      }
      await load();
      setEditTarget(null);
    } catch (err: any) {
      // The steps above run sequentially and each can independently fail — a failure partway
      // through leaves earlier steps already committed. Reload the list so it reflects what
      // actually landed rather than the pre-edit state, and surface the error inline (reusing
      // editTestResult, the modal's existing status slot) instead of failing silently. The
      // modal stays open so the user can retry the remaining steps.
      await load().catch(() => {});
      setEditTestResult({ ok: false, message: String(err) });
    } finally {
      setRenaming(false);
    }
  };

  const openModal = (mode: ModalMode) => {
    resetAddForm();
    setError("");
    setModalMode(mode);
  };

  // Opens the edit modal for `repo` and loads its stored password + credentials
  // together, not as two independent promises: the save path (handleRename)
  // dirty-checks password and credentials against each other, so partially-loaded
  // secret state is never safe to save from — either both are trustworthy or
  // neither is (see editSecretsLoading/editSecretsError, and the Save button's
  // disabled prop below).
  const openEditModal = (repo: Repository) => {
    setEditTarget(repo);
    setEditName(repo.name);
    setEditPath(repo.path);
    setEditPassword("");
    setEditNoPassword(false);
    setEditReadOnly(repo.readOnly);
    setEditInsecureTls(repo.insecureTls);
    setEditAppendOnly(repo.appendOnly);
    setEditDeferPrune(repo.deferPrune);
    setEditTestResult(null);
    setEditCredentialRows([]);
    setEditLoadedCredentials([]);
    setEditSecretsError(false);
    setEditSecretsLoading(true);
    Promise.all([getRepoPassword(repo.id), getRepoCredentials(repo.id)])
      .then(([pw, creds]) => {
        setEditPassword(pw);
        setEditNoPassword(pw === "");
        const rows = creds.map(([k, v]): [string, string] => [k, v]);
        setEditCredentialRows(rows);
        setEditLoadedCredentials(rows);
      })
      .catch(() => {
        setEditSecretsError(true);
        setEditTestResult({
          ok: false,
          message:
            "Couldn't load this repository's saved password and credentials. Close and " +
            "reopen this dialog before saving — saving now could overwrite them.",
        });
      })
      .finally(() => setEditSecretsLoading(false));
  };

  // Opens the add modal prefilled from `repo`. Loads password + credentials together,
  // not as two independent promises, for the same reason openEditModal does: a partial
  // load is never safe to submit from. The failure mode differs from the edit modal's
  // (which could overwrite stored secrets) but is just as silent — credentialRows sitting
  // at its initial [] would create a repo in ambient mode instead of with the source's
  // credentials, and restic would fail later with an opaque auth error.
  const openDuplicateModal = (repo: Repository) => {
    resetAddForm(); // must run FIRST — it clears duplicate state
    setError("");
    const remote = isRemoteRepo(repo.path);
    setDuplicateSource(repo);
    setForm({ name: uniqueCopyName(repo.name, repos.map((r) => r.name)), path: repo.path, password: "" });
    setPathMode(remote ? "remote" : "local");
    setReadOnly(repo.readOnly);
    setInsecureTls(repo.insecureTls);
    setAppendOnly(repo.appendOnly);
    setModalMode("add");
    setDuplicateSecretsError(false);
    setDuplicateSecretsLoading(true);
    Promise.all([getRepoPassword(repo.id), getRepoCredentials(repo.id)])
      .then(([pw, creds]) => {
        setForm((f) => ({ ...f, password: pw }));
        setNoPassword(pw === "");
        // Only prefill credentials for a remote path. The credential row list renders
        // exclusively in remote mode, so prefilling a local repo's stored credentials
        // would submit rows the user can't see or edit.
        if (remote) setCredentialRows(creds.map(([k, v]): [string, string] => [k, v]));
      })
      .catch(() => {
        setDuplicateSecretsError(true);
        setTestResult({
          ok: false,
          message:
            "Couldn't load the source repository's saved password and credentials. " +
            "Close and reopen this dialog before duplicating.",
        });
      })
      .finally(() => setDuplicateSecretsLoading(false));
  };

  const handleTest = async () => {
    const missing = requiredFieldErrors(false);
    if (Object.keys(missing).length > 0) {
      setFieldErrors(missing);
      if (missing.path) localPathInputRef.current?.focus();
      return;
    }
    setTesting(true);
    setTestResult(null);
    const testPath = addPath();
    try {
      const useInsecureTls = supportsInsecureTls(testPath) && insecureTls;
      const credentials = buildAddCredentials();
      await testRepoConnection(testPath, noPassword ? "" : form.password, readOnly, useInsecureTls, credentials);
      let message = "Connection successful — repository is accessible.";
      // Only now that the connection works is a 403 to the probe unambiguous (auth and path
      // problems would have failed above) — see rest_probe.rs. A probe failure never fails
      // the test. Skipped for a read-only repo: the probe sends a DELETE, which a repo the
      // user marked read-only should never receive, and the flag is moot there anyway.
      if (!readOnly && supportsAppendOnly(testPath)) {
        const probe = await detectAppendOnly(testPath, useInsecureTls, credentials).catch(() => null);
        if (probe) {
          const { appendOnly: detected, note } = applyAppendOnlyProbe(probe, appendOnly);
          setAppendOnly(detected);
          if (note) message += "\n" + note;
        }
      }
      setTestResult({ ok: true, message });
    } catch (err: any) {
      setTestResult({ ok: false, message: String(err) });
    } finally {
      setTesting(false);
    }
  };

  const pickFolder = async () => {
    const selected = await open({ directory: true, multiple: false });
    if (selected) {
      setForm((f) => ({ ...f, path: selected as string }));
      setTestResult(null);
      setFieldErrors((f) => ({ ...f, path: undefined }));
    }
  };

  useEffect(() => {
    if (!pruning) return;
    pruneStartRef.current = Date.now();
    setPruneElapsed(0);
    const id = setInterval(() => {
      setPruneElapsed(Math.floor((Date.now() - pruneStartRef.current) / 1000));
    }, 1000);
    return () => clearInterval(id);
  }, [pruning]);

  // Listens for this modal's own tracked mirror (once mirrorOpId is set) reaching a terminal
  // phase. Strictly filtered by operationId, not repoId — the envelope's repoId is the
  // *destination*, and mirror_repo deliberately allows multiple mirrors into the same
  // destination from different sources to be queued at once, so repoId alone can't tell two
  // such runs apart (see activity.tsx's ActiveMirror doc comment). The queued/running phase
  // itself isn't tracked here — it's read live from ActivityProvider's activeMirrors below —
  // this effect only needs to catch the terminal event.
  useEffect(() => {
    if (!mirrorOpId) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    listen<TaskEvent>("task", (e) => {
      const t = e.payload;
      if (t.kind !== "mirror" || t.operationId !== mirrorOpId) return;
      if (t.phase === "finished") {
        // Deliberately does not touch statsMap or call refreshRepoStats — the stats cache is
        // never auto-evicted/refreshed, mirror included (see CLAUDE.md's Restic Integration
        // section); populating it after a mirror is exclusively the Refresh row/Refresh All
        // buttons' job, same as after backup/forget/copy/snapshot delete.
        setMirrorOutcome("done");
      } else if (t.phase === "cancelled") {
        setMirrorOutcome("cancelled");
      } else if (t.phase === "failed") {
        setMirrorOutcome("failed");
        setMirrorFailureError(t.error || "Mirror failed.");
      }
    }).then((u) => {
      if (cancelled) { u(); return; }
      unlisten = u;
    });
    return () => { cancelled = true; unlisten?.(); };
  }, [mirrorOpId, mirrorDestId]);

  // Backstop for the narrow race where the listener above (registered only after mirrorOpId is
  // set, itself only after mirrorRepo()'s IPC round-trip already resolved) misses the terminal
  // task event for an unusually fast mirror (e.g. destination already fully in sync — restic
  // copy can exit almost immediately). ActivityProvider's activeMirrors is not subject to that
  // race — it's been listening since app launch — so its entry disappearing while we're still
  // waiting is proof the operation reached some terminal phase we missed.
  //
  // Absence in activeMirrors is ambiguous on its own: mirror_repo emits its "pending" task event
  // from *inside* the spawned task (see snapshot.rs's mirror_repo), which lands strictly after
  // the operationId has already been returned to us here — so activeMirrors provably does not
  // contain a just-started run for at least one render. Concluding "done" from bare absence, as
  // this effect used to, reads that startup gap as a finish and reports success on a mirror that
  // hasn't even begun. mirrorSeenRef closes that: the backstop only fires once the op has been
  // *observed* running and then disappeared, never on absence alone. Accepted trade-off: a
  // mirror fast enough to never be observed at all now leaves the modal on "Copying
  // snapshots…" instead of resolving — worse than an instant close, but still strictly better
  // than a false "complete", and the modal has a Hide button plus the Activity panel tracks the
  // run independently regardless.
  useEffect(() => {
    if (!mirrorOpId) return;
    if (activeMirrors.some((m) => m.operationId === mirrorOpId)) {
      mirrorSeenRef.current = true;
    }
  }, [mirrorOpId, activeMirrors]);

  useEffect(() => {
    if (!mirrorOpId || mirrorOutcome) return;
    if (!mirrorSeenRef.current) return;
    const stillActive = activeMirrors.some((m) => m.operationId === mirrorOpId);
    if (!stillActive) {
      setMirrorOutcome("done");
    }
  }, [mirrorOpId, mirrorOutcome, activeMirrors]);

  const handleMirror = async () => {
    if (!mirrorSource || !mirrorDestId) return;
    setMirrorStarting(true);
    setMirrorPickerError("");
    try {
      const opId = await mirrorRepo(mirrorSource.id, mirrorDestId);
      setMirrorOpId(opId);
    } catch (err) {
      const msg = String(err);
      setMirrorPickerError(
        msg === MIRROR_ALREADY_ACTIVE_ERROR
          ? "This source is already mirroring to that destination."
          : "Failed to start mirror."
      );
    } finally {
      setMirrorStarting(false);
    }
  };

  const handleCancelMirror = async () => {
    if (!mirrorOpId) return;
    try { await cancelMirror(mirrorOpId); } catch {}
  };

  // Hides the modal only — a queued or running mirror keeps going in the background and stays
  // visible/cancellable via the Activity panel's activeMirrors rows (see activity.tsx).
  // Deliberately does not reset mirrorOpId/mirrorOutcome — there is no re-adoption path (see the
  // mirror state declarations above), so those only ever get reset by the "Mirror to another
  // repository" button starting a fresh picker, never by closing this modal.
  const closeMirrorModal = () => {
    setMirrorSource(null);
  };

  const handlePrune = async () => {
    if (!pruneTarget) return;
    setPruning(true);
    setPruneDone(false);
    setPruneCancelled(false);
    setPruneError("");
    try {
      await pruneRepo(pruneTarget.id);
      setPruneDone(true);
      // Pick up the new lastPrunedAt for the row's "Pruned …" line.
      load().catch(() => {});
    } catch (err: any) {
      const msg = String(err);
      if (msg === "Cancelled") {
        setPruneCancelled(true);
      } else {
        setPruneError(msg);
      }
    } finally {
      setPruning(false);
    }
  };

  const handleCancelPrune = async () => {
    try { await cancelPrune(); } catch {}
  };

  // Hides the modal only — a still-running prune keeps going in the background and stays
  // visible/cancellable via the Activity panel's activePrune row (see activity.tsx). Reopening
  // via the "Prune…" context-menu item (below) shows the same repo's live progress rather than
  // a blank state, since pruneTarget is left untouched here. Mirrors SettingsPage's
  // closePruneModal for "Prune All Repositories".
  const closePruneModal = () => {
    setPruneModalOpen(false);
  };

  return (
    <div className="p-6">
      <div className="flex items-center justify-between mb-6 max-xl:flex-wrap max-xl:gap-y-3">
        <div>
          <h1 className="text-xl font-semibold text-gray-100">Repositories</h1>
          <p className="text-sm text-gray-500 mt-0.5">Manage your Restic backup repositories</p>
        </div>
        <div className="flex gap-2">
          {repos.length > 0 && (
            <Button
              variant="secondary"
              disabled={refreshingAll}
              onClick={handleRefreshAll}
            >
              {statsRefreshAllProgress
                ? `Refreshing… (${statsRefreshAllProgress.current + 1}/${statsRefreshAllProgress.total})`
                : "Refresh Stats"}
            </Button>
          )}
          <Button variant="secondary" onClick={() => openModal("add")}>
            Open Existing
          </Button>
          <Button onClick={() => openModal("init")}>
            + New Repository
          </Button>
        </div>
      </div>

      {repos.length === 0 ? (
        <EmptyState
          title="No repositories yet"
          description="Create a new repository or open an existing one."
          action={<Button onClick={() => openModal("init")}>+ New Repository</Button>}
          icon={
            <svg className="w-12 h-12" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1}
                d="M3 7a2 2 0 012-2h14a2 2 0 012 2v10a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" />
            </svg>
          }
        />
      ) : (
        <div className="grid grid-cols-1 gap-3">
          {repos.map((repo) => (
            <div
              key={repo.id}
              className={`flex items-center justify-between p-4 rounded-xl border bg-gray-900 border-gray-800 gap-4 ${CLICKABLE_CARD_HOVER}`}
              onClick={(e) => { if (!isSelectingText(e.currentTarget)) navigate(`/snapshots/${repo.id}`); }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setContextMenu({ repo, x: e.clientX, y: e.clientY });
              }}
            >
              <div className="flex items-center gap-3 flex-1 min-w-0">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 min-w-0">
                    <TruncatedText as="p" text={repo.name} className="text-sm font-medium text-gray-100 truncate" />
                    {repo.readOnly && (
                      <span
                        className="text-[10px] uppercase tracking-wide font-medium px-1.5 py-0.5 rounded bg-gray-800 border border-gray-700 text-gray-400 flex-shrink-0"
                        title="Every restic call uses --no-lock; writing operations are disabled."
                      >
                        Read-only
                      </span>
                    )}
                    {repo.appendOnly && (
                      <span
                        className="text-[10px] uppercase tracking-wide font-medium px-1.5 py-0.5 rounded bg-gray-800 border border-gray-700 text-gray-400"
                        title="The server is append-only: deleting or modifying existing snapshots (forget, prune, tag, retention) is disabled."
                      >
                        Append-only
                      </span>
                    )}
                    {repo.insecureTls && (
                      <span
                        className="text-[10px] uppercase tracking-wide font-medium px-1.5 py-0.5 rounded bg-gray-800 border border-amber-500 text-amber-400 flex-shrink-0 whitespace-nowrap"
                        title="TLS certificate verification is turned off for this repository (--insecure-tls)."
                      >
                        Insecure TLS
                      </span>
                    )}
                    {repo.deferPrune && !repo.readOnly && (
                      <span
                        className="text-[10px] uppercase tracking-wide font-medium px-1.5 py-0.5 rounded bg-gray-800 border border-gray-700 text-gray-400 flex-shrink-0 whitespace-nowrap"
                        title="Retention only forgets snapshots; run Prune… to reclaim storage."
                      >
                        Prune deferred
                      </span>
                    )}
                  </div>
                  <TruncatedText as="p" text={repo.path} className="text-xs text-gray-500 mt-0.5 font-mono truncate" />
                </div>
              </div>
              <div className="flex items-center gap-2 flex-shrink-0">
                <div className="flex items-center gap-4">
                  <div className="text-right min-w-[150px]">
                    {repo.id in statsMap ? (
                      statsMap[repo.id] ? (
                        <>
                          {(() => {
                            const { primary, secondary, tooltip } = formatRepoSize(statsMap[repo.id]!);
                            const primaryLine = (
                              <p
                                className={`text-sm font-medium text-gray-300${tooltip ? " cursor-help underline decoration-dotted underline-offset-2 w-fit ml-auto" : ""}`}
                              >
                                {primary}
                              </p>
                            );
                            return (
                              <>
                                {tooltip ? <Tooltip content={tooltip}>{primaryLine}</Tooltip> : primaryLine}
                                <p className="text-xs text-gray-500">{secondary}</p>
                              </>
                            );
                          })()}
                          {statsMap[repo.id]!.cached_at != null && (
                            <p
                              className="text-xs text-gray-500"
                              title={formatTimestamp(statsMap[repo.id]!.cached_at!)}
                            >
                              Refreshed {formatRelative(statsMap[repo.id]!.cached_at!)}
                            </p>
                          )}
                          {statsFailed.includes(repo.id) && (
                            <p className="text-xs text-red-400">refresh failed</p>
                          )}
                        </>
                      ) : (
                        <p className="text-xs text-gray-500">unavailable</p>
                      )
                    ) : isRemoteRepo(repo.path) ? (
                      <p className="text-xs text-gray-500">—</p>
                    ) : (
                      <p className="text-xs text-gray-500 animate-pulse">loading…</p>
                    )}
                    {repo.deferPrune && !repo.readOnly && (
                      <p
                        className="text-xs text-gray-500"
                        title={repo.lastPrunedAt != null ? formatTimestamp(repo.lastPrunedAt) : undefined}
                      >
                        {repo.lastPrunedAt != null ? `Pruned ${formatRelative(repo.lastPrunedAt)}` : "Not pruned yet"}
                      </p>
                    )}
                  </div>
                  <ActionButton
                    label="Refresh"
                    title="Refresh stats"
                    tone="blue"
                    disabled={refreshingAll || statsRefreshing.includes(repo.id)}
                    onClick={(e) => handleRefreshRow(e, repo)}
                    icon={
                      <svg
                        className={`w-4 h-4 ${statsRefreshing.includes(repo.id) ? "animate-spin" : ""}`}
                        fill="none" stroke="currentColor" viewBox="0 0 24 24"
                      >
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                          d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                      </svg>
                    }
                  />
                </div>
                <div className="flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
                  <ActionButton
                    label="Search"
                    title="Search Files…"
                    tone="blue"
                    onClick={(e) => {
                      e.stopPropagation();
                      navigate(`/snapshots/${repo.id}/search`);
                    }}
                    icon={<SearchIcon className="w-4 h-4" />}
                  />
                  <ActionButton
                    label="Rename"
                    tone="blue"
                    onClick={(e) => {
                      e.stopPropagation();
                      openEditModal(repo);
                    }}
                    icon={<PencilIcon className="w-4 h-4" />}
                  />
                  <ActionButton
                    label="Mirror"
                    title={repos.every((r) => r.id === repo.id || r.readOnly) ? "No writable destination repository available" : "Mirror to another repository"}
                    tone="purple"
                    disabled={repos.every((r) => r.id === repo.id || r.readOnly)}
                    onClick={(e) => {
                      e.stopPropagation();
                      // Always starts a fresh picker — no re-adoption of an already-running
                      // mirror for this repo (see the mirror state declarations above); it
                      // stays visible/cancellable in the Activity panel regardless.
                      setMirrorSource(repo);
                      setMirrorDestId("");
                      setMirrorOpId(null);
                      mirrorSeenRef.current = false;
                      setMirrorPickerError("");
                      setMirrorOutcome(null);
                      setMirrorFailureError("");
                    }}
                    icon={
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                          d="M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4" />
                      </svg>
                    }
                  />
                  <ActionButton
                    label="Remove"
                    tone="red"
                    onClick={(e) => {
                      e.stopPropagation();
                      setDeleteTarget(repo);
                      setDeleteError("");
                    }}
                    icon={<TrashIcon className="w-4 h-4" />}
                  />
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      <Modal
        title={`Check: ${checkRepoName}`}
        open={checking || checkResult !== null}
        onClose={() => { if (!checking) setCheckResult(null); }}
      >
        {checking ? (
          <div className="flex flex-col items-center justify-center py-10 gap-3 text-sm text-gray-400">
            <Spinner className="w-6 h-6 text-blue-400" />
            Checking repository…
          </div>
        ) : checkResult && (
          <>
            {checkResult.errors.length === 0 ? (
              <div className={`flex flex-col items-center justify-center py-8 gap-2 text-sm font-medium ${checkResult.success ? "text-green-400" : "text-red-300"}`}>
                {checkResult.success ? (
                  <>
                    <CheckCircleIcon className="w-8 h-8 shrink-0" />
                    No errors found
                  </>
                ) : (
                  <>
                    <XCircleIcon className="w-8 h-8 shrink-0" />
                    Errors found
                  </>
                )}
              </div>
            ) : (
              <>
                <div className={`flex items-center gap-2 mb-4 text-sm font-medium ${checkResult.success ? "text-green-400" : "text-red-300"}`}>
                  <XCircleIcon className="w-5 h-5 shrink-0" />
                  Errors found
                </div>
                <div className="mb-4 space-y-2">
                  {checkResult.errors.map((err, i) => (
                    <div key={i} className="text-xs font-mono bg-red-900/30 border border-red-700 rounded p-2 text-red-300 whitespace-pre-wrap break-all">
                      {err}
                    </div>
                  ))}
                </div>
              </>
            )}
            <div className="flex items-center justify-between mt-4">
              <span className="text-xs text-gray-500">Completed in {checkResult.duration_seconds.toFixed(1)}s</span>
              <Button variant="secondary" onClick={() => setCheckResult(null)}>Close</Button>
            </div>
          </>
        )}
      </Modal>

      <Modal
        title="Remove Repository"
        open={!!deleteTarget}
        onClose={() => { if (!deleting) { setDeleteTarget(null); setDeleteError(""); } }}
      >
        <p className="text-sm text-gray-300 mb-5">
          Are you sure you want to remove{" "}
          <span className="font-semibold text-gray-50">{deleteTarget?.name}</span>?
          This only removes it from the list — the repository data on disk is not deleted.
        </p>
        {deleteError && (
          <div className="text-sm rounded-lg px-3 py-2 mb-4 bg-red-900/40 text-red-300 border border-red-700">
            {deleteError}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => { setDeleteTarget(null); setDeleteError(""); }} disabled={deleting}>
            Cancel
          </Button>
          <Button variant="danger" loading={deleting} onClick={handleRemove}>
            Remove
          </Button>
        </div>
      </Modal>

      <Modal
        title="Edit Repository"
        open={editTarget !== null}
        onClose={() => setEditTarget(null)}
      >
        <form onSubmit={handleRename} className="space-y-4">
          <Input
            label="Name"
            placeholder="e.g. Home Backup"
            value={editName}
            onChange={(e) => setEditName(e.target.value)}
            autoFocus
          />
          <div>
            <label className="block text-sm font-medium text-gray-300 mb-2">Path</label>
            {editTarget && isRemoteRepo(editTarget.path) ? (
              <div className="space-y-3">
                <Input
                  className="font-mono"
                  aria-label="Repository URL"
                  value={editPath}
                  onChange={(e) => { setEditPath(e.target.value); setEditTestResult(null); }}
                  onClear={() => { setEditPath(""); setEditTestResult(null); }}
                />
                {hasBrokenRestUserinfo(editPath.trim() || editTarget.path) ? (
                  <p className="text-xs text-amber-400">
                    A /, @, ?, or # in the username or password breaks restic&rsquo;s URL parsing.
                    Remove them from the URL and enter them as Server username / Server password
                    below instead (or percent-encode them — / → %2F).
                  </p>
                ) : hasInlineRestUserinfo(editPath.trim() || editTarget.path) &&
                  editCredentialRows.some(([k]) => k.trim() !== "") ? (
                  <p className="text-xs text-gray-500">
                    This URL already contains a username/password, so restic will use those and
                    ignore the credentials below.
                  </p>
                ) : null}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="block text-xs font-medium text-gray-400">Credentials (optional)</label>
                    {editCredentialRows.length > 0 && (
                      <button
                        type="button"
                        className="text-xs text-gray-500 hover:text-red-300"
                        onClick={() => {
                          // Empties the rows; on save, an empty list clears stored
                          // credentials back to ambient mode (same as leaving the
                          // add-modal credential list empty).
                          setEditCredentialRows([]);
                          setEditTestResult(null);
                        }}
                      >
                        Clear stored credentials
                      </button>
                    )}
                  </div>
                  {detectBackend(editPath.trim() || editTarget.path) === "rest" ? (
                    <RestServerLogin
                      rows={editCredentialRows}
                      onChange={(rows) => { setEditCredentialRows(rows); setEditTestResult(null); }}
                    />
                  ) : (
                    commonCredentialKeys(editPath.trim() || editTarget.path) && (
                      <p className="text-xs text-gray-500">
                        {commonCredentialKeys(editPath.trim() || editTarget.path)}
                      </p>
                    )
                  )}
                  {editCredentialRows.map(([k, v], i) => detectBackend(editPath.trim() || editTarget.path) === "rest" && isRestLoginKey(k) ? null : (
                    <div key={i} className="flex items-center gap-2">
                      <input
                        type="text"
                        className="flex-1 min-w-0 px-3 py-2 rounded-lg bg-gray-800 border border-gray-700 text-sm font-mono text-gray-300 focus:outline-none focus:border-blue-500"
                        placeholder="ENV_VAR_NAME"
                        value={k}
                        onChange={(e) => { setEditCredentialRows((rows) => rows.map((r, idx) => idx === i ? [e.target.value, r[1]] : r)); setEditTestResult(null); }}
                      />
                      <input
                        type="password"
                        className="flex-1 min-w-0 px-3 py-2 rounded-lg bg-gray-800 border border-gray-700 text-sm text-gray-300 focus:outline-none focus:border-blue-500"
                        placeholder="value"
                        value={v}
                        onChange={(e) => { setEditCredentialRows((rows) => rows.map((r, idx) => idx === i ? [r[0], e.target.value] : r)); setEditTestResult(null); }}
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setEditCredentialRows((rows) => rows.filter((_, idx) => idx !== i))}
                      >
                        ×
                      </Button>
                    </div>
                  ))}
                  {detectBackend(editPath.trim() || editTarget.path) !== "rest" && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => setEditCredentialRows((rows) => [...rows, ["", ""]])}
                    >
                      + Add credential
                    </Button>
                  )}
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <Input
                  className="flex-1 min-w-0 font-mono"
                  aria-label="Folder path"
                  value={editPath}
                  onChange={(e) => { setEditPath(e.target.value); setEditTestResult(null); }}
                  onClear={() => { setEditPath(""); setEditTestResult(null); }}
                  placeholder={localPathExample(isWindows())}
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={async () => {
                    const selected = await open({ directory: true, multiple: false });
                    if (selected) {
                      setEditPath(selected as string);
                      setEditTestResult(null);
                    }
                  }}
                >
                  Browse…
                </Button>
              </div>
            )}
          </div>
          {editNoPassword ? (
            // Passwordless repo: read-only indicator. The password/passwordless
            // boundary can't be crossed here — converting a repo requires
            // re-init (not supported), and flipping a password repo to
            // passwordless would just store "" and brick it.
            <div className="flex flex-col gap-1">
              <label className="text-sm text-gray-400 font-medium">Repository password</label>
              <div className="w-full bg-gray-800 border border-gray-700 rounded-md px-3 py-2 text-sm italic text-gray-500">
                No Password (--insecure-no-password)
              </div>
            </div>
          ) : (
            <Input
              label="Repository password"
              type="password"
              value={editPassword}
              onChange={(e) => { setEditPassword(e.target.value); setEditTestResult(null); }}
            />
          )}
          <label className="flex items-center gap-2 text-sm text-gray-400">
            <input
              type="checkbox"
              checked={editReadOnly}
              onChange={(e) => {
                setEditReadOnly(e.target.checked);
                setEditTestResult(null);
              }}
            />
            Read-only repository (--no-lock)
          </label>
          <InsecureTlsField
            path={editPath}
            checked={editInsecureTls}
            onChange={(v) => { setEditInsecureTls(v); setEditTestResult(null); }}
          />
          <AppendOnlyField
            path={editPath}
            checked={editAppendOnly}
            onChange={(v) => { setEditAppendOnly(v); setEditTestResult(null); }}
          />
          <label className={`flex items-center gap-2 text-sm ${editReadOnly ? "text-gray-500" : "text-gray-400"}`}>
            <input
              type="checkbox"
              checked={!editDeferPrune}
              disabled={editReadOnly}
              onChange={(e) => setEditDeferPrune(!e.target.checked)}
            />
            Prune after retention (forget --prune)
          </label>
          {editTestResult && (
            <div className={`text-sm rounded-lg px-3 py-2 whitespace-pre-wrap break-words ${editTestResult.ok ? "bg-green-900/40 text-green-300 border border-green-700" : "bg-red-900/40 text-red-300 border border-red-700"}`}>
              {editTestResult.message}
            </div>
          )}
          <div className="flex items-center justify-between pt-2">
            <Button
              type="button"
              variant="secondary"
              loading={editTesting}
              onClick={async () => {
                if (!editPath.trim() || (!editNoPassword && !editPassword.trim())) {
                  setEditTestResult({ ok: false, message: "Path and password are required to test." });
                  return;
                }
                if (!editTarget) return;
                const { path: testPath, error: pathError } = resolveEditPath(editTarget);
                if (pathError) {
                  setEditTestResult({ ok: false, message: pathError });
                  return;
                }
                setEditTesting(true);
                setEditTestResult(null);
                try {
                  // Values are populated from the saved repo (see getRepoCredentials),
                  // so Test reflects the repo's actual credentials. A blank value is
                  // a real "send empty" intent (will be skipped by apply_backend_env,
                  // same as the add modal), not "I didn't type one yet".
                  const credentials = editCredentialRows
                    .map(([k, v]): [string, string] => [k.trim(), credentialValue(k.trim(), v)])
                    .filter(([k]) => k !== "");
                  const useInsecureTls = supportsInsecureTls(testPath) && editInsecureTls;
                  await testRepoConnection(testPath, editNoPassword ? "" : editPassword.trim(), editReadOnly, useInsecureTls, credentials);
                  let message = "Connection successful — repository is accessible.";
                  // Skipped for a read-only repo — see the add dialog's handleTest.
                  if (!editReadOnly && supportsAppendOnly(testPath)) {
                    const probe = await detectAppendOnly(testPath, useInsecureTls, credentials).catch(() => null);
                    if (probe) {
                      const { appendOnly: detected, note } = applyAppendOnlyProbe(probe, editAppendOnly);
                      setEditAppendOnly(detected);
                      if (note) message += "\n" + note;
                    }
                  }
                  setEditTestResult({ ok: true, message });
                } catch (err: any) {
                  setEditTestResult({ ok: false, message: String(err) });
                } finally {
                  setEditTesting(false);
                }
              }}
            >
              Test Connection
            </Button>
            <div className="flex gap-2">
              <Button variant="secondary" type="button" onClick={() => setEditTarget(null)}>
                Cancel
              </Button>
              <Button type="submit" loading={renaming} disabled={editSecretsLoading || editSecretsError}>
                Save
              </Button>
            </div>
          </div>
        </form>
      </Modal>

      <Modal
        title="Mirror Repository"
        open={mirrorSource !== null}
        onClose={closeMirrorModal}
      >
        {mirrorOutcome === "done" ? (
          <>
            <div className="flex items-center gap-2 mb-4 text-sm font-medium text-green-400">
              <CheckCircleIcon className="w-5 h-5 shrink-0" />
              Mirror complete
            </div>
            <p className="text-sm text-gray-400 mb-4">
              All snapshots from <span className="font-semibold text-gray-50">{mirrorSource?.name}</span> have been copied to{" "}
              <span className="font-semibold text-gray-50">{repos.find((r) => r.id === mirrorDestId)?.name}</span>.
            </p>
            <div className="flex justify-end">
              <Button variant="secondary" onClick={closeMirrorModal}>Close</Button>
            </div>
          </>
        ) : mirrorOutcome === "cancelled" ? (
          <>
            <p className="text-sm text-gray-400 mb-4">Mirror was cancelled.</p>
            <div className="flex justify-end">
              <Button variant="secondary" onClick={closeMirrorModal}>Close</Button>
            </div>
          </>
        ) : mirrorOutcome === "failed" ? (
          <>
            <p className="text-sm text-red-300 mb-4">{mirrorFailureError || "Mirror failed."}</p>
            <div className="flex justify-end">
              <Button variant="secondary" onClick={closeMirrorModal}>Close</Button>
            </div>
          </>
        ) : mirrorOpId ? (
          // Queued or running phase, driven live by ActivityProvider's activeMirrors (matched
          // by operationId) rather than page-local state — see the mirror state declarations
          // above for why. `activeMirror` can be briefly undefined for one render right after
          // Start (before the provider's own "task" listener has processed the "pending"
          // event) — treated the same as "running" in that case, since the common case (no
          // mirror ahead of this one) resolves to running immediately anyway.
          (() => {
            const activeMirror = activeMirrors.find((m) => m.operationId === mirrorOpId);
            const queued = activeMirror?.status === "queued";
            return (
              <>
                <p className="text-sm text-gray-300 mb-4">
                  Copying all snapshots from <span className="font-semibold text-gray-50">{mirrorSource?.name}</span> to{" "}
                  <span className="font-semibold text-gray-50">{repos.find((r) => r.id === mirrorDestId)?.name}</span>.
                </p>
                <div className="mb-4">
                  <p className="text-xs text-gray-400 mb-1">
                    {queued ? "Waiting in queue…" : "Copying snapshots…"}
                  </p>
                  <ProgressBar indeterminate colorClass="bg-purple-500" heightClass="h-2" />
                </div>
                <div className="flex justify-end gap-2">
                  <Button variant="secondary" onClick={closeMirrorModal} title="Keep mirroring in the background">
                    Hide
                  </Button>
                  <Button variant="secondary" onClick={handleCancelMirror}>Cancel</Button>
                </div>
              </>
            );
          })()
        ) : (
          <>
            <p className="text-sm text-gray-300 mb-4">
              Copy all snapshots from <span className="font-semibold text-gray-50">{mirrorSource?.name}</span> into another
              repository. Snapshots that already exist in the destination are skipped.
            </p>
            <div className="mb-4">
              <label className="block text-sm font-medium text-gray-300 mb-2">Destination Repository</label>
              <div className="relative">
                <select
                  className="w-full appearance-none px-3 py-2 pr-8 rounded-lg bg-gray-800 border border-gray-700 text-sm text-gray-300 focus:outline-none focus:border-blue-500"
                  value={mirrorDestId}
                  onChange={(e) => setMirrorDestId(e.target.value)}
                  disabled={mirrorStarting}
                >
                  <option value="">Select a repository…</option>
                  {repos
                    // A read-only repo may be a mirror source (already filtered out via
                    // mirrorSource above) but never a destination.
                    .filter((r) => r.id !== mirrorSource?.id && !r.readOnly)
                    .map((r) => {
                      // restic's --insecure-tls is process-wide, so the backend refuses a
                      // pair where it would silently weaken the other side (repo.rs's
                      // check_tls_compat) — grey those out rather than fail after the click.
                      const tlsConflict = !!mirrorSource && insecureTlsConflict(mirrorSource, r);
                      return (
                        <option key={r.id} value={r.id} disabled={tlsConflict}>
                          {r.name} — {r.path}{tlsConflict ? " (TLS verification differs)" : ""}
                        </option>
                      );
                    })}
                </select>
                <div className="pointer-events-none absolute inset-y-0 right-2 flex items-center text-gray-500"><ChevronDownIcon className="w-4 h-4" /></div>
              </div>
            </div>
            {mirrorPickerError && (
              <p className="text-sm text-red-300 mb-3">{mirrorPickerError}</p>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={closeMirrorModal}>Cancel</Button>
              <Button
                onClick={handleMirror}
                disabled={!mirrorDestId || mirrorStarting}
                className="bg-purple-600 hover:bg-purple-500"
              >
                Mirror
              </Button>
            </div>
          </>
        )}
      </Modal>

      <Modal
        title={`Prune: ${pruneTarget?.name ?? ""}`}
        open={pruneModalOpen}
        onClose={closePruneModal}
      >
        {pruneDone ? (
          <>
            <div className="flex items-center gap-2 mb-4 text-sm font-medium text-green-400">
              <CheckCircleIcon className="w-5 h-5 shrink-0" />
              Prune complete
            </div>
            <p className="text-sm text-gray-400 mb-4">
              Unreferenced data has been removed from{" "}
              <span className="font-semibold text-gray-50">{pruneTarget?.name}</span>.
            </p>
            <div className="flex justify-end">
              <Button variant="secondary" onClick={closePruneModal}>Close</Button>
            </div>
          </>
        ) : pruneCancelled ? (
          <>
            <p className="text-sm text-gray-400 mb-4">Prune was cancelled.</p>
            <div className="flex justify-end">
              <Button variant="secondary" onClick={closePruneModal}>Close</Button>
            </div>
          </>
        ) : pruning ? (
          <>
            <p className="text-xs text-gray-400 mb-1">Pruning repository…</p>
            <ProgressBar indeterminate heightClass="h-2" className="mb-4" />
            {pruneError && <p className="text-sm text-red-300 mb-3">{pruneError}</p>}
            <div className="flex items-center justify-between">
              <span className="text-xs text-gray-500">
                {pruneElapsed < 60
                  ? `${pruneElapsed}s elapsed`
                  : `${Math.floor(pruneElapsed / 60)}m ${pruneElapsed % 60}s elapsed`}
              </span>
              <div className="flex gap-2">
                <Button variant="secondary" onClick={closePruneModal} title="Keep pruning in the background">
                  Hide
                </Button>
                <Button variant="secondary" onClick={handleCancelPrune}>Cancel</Button>
              </div>
            </div>
          </>
        ) : (
          <>
            <p className="text-sm text-gray-300 mb-5">
              Remove unreferenced data from{" "}
              <span className="font-semibold text-gray-50">{pruneTarget?.name}</span>? This frees disk space
              by deleting pack files that are no longer referenced by any snapshot.
            </p>
            {pruneError && <p className="text-sm text-red-300 mb-3">{pruneError}</p>}
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={closePruneModal}>Cancel</Button>
              <Button onClick={handlePrune}>Prune</Button>
            </div>
          </>
        )}
      </Modal>

      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          onClose={() => setContextMenu(null)}
          items={[
            {
              label: "Open Snapshots",
              onClick: () => navigate(`/snapshots/${contextMenu.repo.id}`),
            },
            {
              label: "Search Files…",
              onClick: () => navigate(`/snapshots/${contextMenu.repo.id}/search`),
            },
            {
              label: "Index All Snapshots",
              disabled: repoNeedsIndexing[contextMenu.repo.id] === false,
              onClick: () => handleIndexAll(contextMenu.repo),
            },
            { separator: true },
            {
              label: "Refresh Stats",
              disabled: refreshingAll || statsRefreshing.includes(contextMenu.repo.id),
              onClick: () => refreshRow(contextMenu.repo),
            },
            {
              label: "Check Repository",
              onClick: () => {
                const repo = contextMenu.repo;
                setCheckRepoName(repo.name);
                setCheckResult(null);
                setChecking(true);
                checkRepo(repo.id)
                  .then(setCheckResult)
                  .catch((err) => setCheckResult({ success: false, errors: [String(err)], duration_seconds: 0 }))
                  .finally(() => setChecking(false));
              },
            },
            {
              label: "Edit",
              onClick: () => {
                openEditModal(contextMenu.repo);
              },
            },
            {
              label: "Duplicate Configuration…",
              onClick: () => openDuplicateModal(contextMenu.repo),
            },
            {
              label: "Mirror…",
              // A read-only repo may still be a mirror *source* — but only if some other,
              // writable repo exists to be the destination.
              disabled: repos.every((r) => r.id === contextMenu.repo.id || r.readOnly),
              onClick: () => {
                // Always starts a fresh picker — see the row button's identical reset above
                // for why (no re-adoption; the panel covers a backgrounded mirror already).
                setMirrorSource(contextMenu.repo);
                setMirrorDestId("");
                setMirrorOpId(null);
                mirrorSeenRef.current = false;
                setMirrorPickerError("");
                setMirrorOutcome(null);
                setMirrorFailureError("");
              },
            },
            {
              label: "Prune…",
              // Prune is a write, so it's unavailable for a read-only repo. Otherwise: prune is
              // single-in-flight app-wide (PruneHandle's busy guard) — disable this for every
              // repo except the one currently pruning, so a click on a *different* repo can't
              // silently reopen the modal onto the wrong repo's live progress (the
              // reset-on-open logic below only skips resetting pruneTarget for that same repo).
              disabled: contextMenu.repo.readOnly || contextMenu.repo.appendOnly || (pruning && pruneTarget?.id !== contextMenu.repo.id),
              onClick: () => {
                // Only reset to a fresh confirm screen when nothing is running — a
                // still-running prune (survived a prior Hide) should reopen into its live
                // progress instead of a blank confirm screen.
                if (!pruning) {
                  setPruneTarget(contextMenu.repo);
                  setPruneDone(false);
                  setPruneCancelled(false);
                  setPruneError("");
                }
                setPruneModalOpen(true);
              },
            },
            { separator: true },
            {
              label: "Delete",
              variant: "danger",
              onClick: () => { setDeleteTarget(contextMenu.repo); setDeleteError(""); },
            },
          ] satisfies ContextMenuItemDef[]}
        />
      )}

      <Modal
        title={duplicateSource ? "Duplicate Repository Configuration" : modalMode === "init" ? "Create New Repository" : "Open Existing Repository"}
        open={modalMode !== null}
        onClose={() => { setModalMode(null); resetAddForm(); }}
      >
        <form onSubmit={handleSubmit} className="space-y-4">
          <Input
            ref={nameInputRef}
            label="Name"
            placeholder="e.g. Home Backup"
            value={form.name}
            error={fieldErrors.name}
            onChange={(e) => { setForm({ ...form, name: e.target.value }); setFieldErrors((f) => ({ ...f, name: undefined })); }}
            onClear={() => setForm({ ...form, name: "" })}
          />
          <div>
            <label className="block text-sm font-medium text-gray-300 mb-2">
              Repository Location
            </label>
            <div className="flex rounded-lg overflow-hidden border border-gray-700 mb-3">
              <button
                type="button"
                onClick={() => { if (pathMode !== "local") { setPathMode("local"); setForm((f) => ({ ...f, path: "" })); setCredentialRows([]); setTestResult(null); setFieldErrors((f) => ({ ...f, path: undefined })); } }}
                className={`flex-1 py-1.5 text-sm font-medium transition-colors ${pathMode === "local" ? "bg-gray-700 text-gray-100" : "bg-gray-800 text-gray-500 hover:text-gray-300"}`}
              >
                Local Path
              </button>
              <button
                type="button"
                onClick={() => { if (pathMode !== "remote") { setPathMode("remote"); setForm((f) => ({ ...f, path: "" })); setCredentialRows([]); setTestResult(null); setFieldErrors((f) => ({ ...f, path: undefined })); } }}
                className={`flex-1 py-1.5 text-sm font-medium transition-colors ${pathMode === "remote" ? "bg-gray-700 text-gray-100" : "bg-gray-800 text-gray-500 hover:text-gray-300"}`}
              >
                Remote URL
              </button>
            </div>
            {pathMode === "local" ? (
              <div className="flex items-center gap-2">
                <Input
                  ref={localPathInputRef}
                  className="flex-1 min-w-0 font-mono"
                  aria-label="Folder path"
                  invalid={!!fieldErrors.path}
                  value={form.path}
                  onChange={(e) => { setForm({ ...form, path: e.target.value }); setTestResult(null); setFieldErrors((f) => ({ ...f, path: undefined })); }}
                  onClear={() => { setForm((f) => ({ ...f, path: "" })); setTestResult(null); setFieldErrors((f) => ({ ...f, path: undefined })); }}
                  placeholder={localPathExample(isWindows())}
                />
                <Button type="button" variant="secondary" size="sm" onClick={pickFolder}>
                  Browse…
                </Button>
              </div>
            ) : (
              <div className="space-y-3">
                <Input
                  className="font-mono"
                  aria-label="Repository URL"
                  invalid={!!fieldErrors.path}
                  value={form.path}
                  onChange={(e) => { setForm({ ...form, path: e.target.value }); setTestResult(null); setFieldErrors((f) => ({ ...f, path: undefined })); }}
                  onClear={() => { setForm((f) => ({ ...f, path: "" })); setTestResult(null); setFieldErrors((f) => ({ ...f, path: undefined })); }}
                  placeholder="s3:s3.amazonaws.com/bucket, sftp:user@host:/path or rest:https://host:8000/repo"
                  autoFocus
                />
                {hasBrokenRestUserinfo(form.path) ? (
                  <p className="text-xs text-amber-400">
                    A /, @, ?, or # in the username or password breaks restic&rsquo;s URL parsing.
                    Remove them from the URL and enter them as Server username / Server password
                    below instead (or percent-encode them — / → %2F).
                  </p>
                ) : hasInlineRestUserinfo(form.path) && credentialRows.some(([k]) => k.trim() !== "") ? (
                  <p className="text-xs text-gray-500">
                    This URL already contains a username/password, so restic will use those and
                    ignore the credentials below.
                  </p>
                ) : null}
                <div className="space-y-2">
                  <label className="block text-xs font-medium text-gray-400">
                    Credentials (optional)
                  </label>
                  {detectBackend(form.path) === "rest" ? (
                    <RestServerLogin
                      rows={credentialRows}
                      onChange={(rows) => { setCredentialRows(rows); setTestResult(null); }}
                    />
                  ) : (
                    commonCredentialKeys(form.path) && (
                      <p className="text-xs text-gray-500">
                        {commonCredentialKeys(form.path)}
                      </p>
                    )
                  )}
                  {credentialRows.map(([k, v], i) => detectBackend(form.path) === "rest" && isRestLoginKey(k) ? null : (
                    <div key={i} className="flex items-center gap-2">
                      <input
                        type="text"
                        className="flex-1 min-w-0 px-3 py-2 rounded-lg bg-gray-800 border border-gray-700 text-sm font-mono text-gray-300 focus:outline-none focus:border-blue-500"
                        placeholder="ENV_VAR_NAME"
                        value={k}
                        onChange={(e) => setCredentialRows((rows) => rows.map((r, idx) => idx === i ? [e.target.value, r[1]] : r))}
                      />
                      <input
                        type="password"
                        className="flex-1 min-w-0 px-3 py-2 rounded-lg bg-gray-800 border border-gray-700 text-sm text-gray-300 focus:outline-none focus:border-blue-500"
                        placeholder="value"
                        value={v}
                        onChange={(e) => setCredentialRows((rows) => rows.map((r, idx) => idx === i ? [r[0], e.target.value] : r))}
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setCredentialRows((rows) => rows.filter((_, idx) => idx !== i))}
                      >
                        ×
                      </Button>
                    </div>
                  ))}
                  {/* A rest: URL has its two dedicated fields above; the generic "add a variable"
                      button stays for every other backend. Other rows already stored on a rest:
                      repo still show in the list (nothing is hidden or lost). */}
                  {detectBackend(form.path) !== "rest" && (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => setCredentialRows((rows) => [...rows, ["", ""]])}
                    >
                      + Add credential
                    </Button>
                  )}
                </div>
              </div>
            )}
            {fieldErrors.path && <p className="text-xs text-red-300 mt-1">{fieldErrors.path}</p>}
          </div>
          <Input
            label="Repository password"
            type="password"
            value={form.password}
            error={fieldErrors.password}
            onChange={(e) => { setForm({ ...form, password: e.target.value }); setTestResult(null); setFieldErrors((f) => ({ ...f, password: undefined })); }}
            disabled={modalMode === "add" && noPassword}
          />
          {modalMode === "add" && (
            <label className="flex items-center gap-2 text-sm text-gray-400">
              <input
                type="checkbox"
                checked={noPassword}
                onChange={(e) => {
                  setNoPassword(e.target.checked);
                  setForm((f) => ({ ...f, password: "" }));
                  setTestResult(null);
                }}
              />
              No Password (--insecure-no-password)
            </label>
          )}
          {modalMode === "add" && (
            <label className="flex items-center gap-2 text-sm text-gray-400">
              <input
                type="checkbox"
                checked={readOnly}
                onChange={(e) => {
                  setReadOnly(e.target.checked);
                  setTestResult(null);
                }}
              />
              Read-only repository (--no-lock)
            </label>
          )}
          <InsecureTlsField
            path={form.path}
            checked={insecureTls}
            onChange={(v) => { setInsecureTls(v); setTestResult(null); }}
          />
          {/* Not offered when creating a repository (init): a brand-new repo can't be known to be
              append-only yet — set it later from Edit, or let Test Connection detect it. */}
          {modalMode === "add" && (
            <AppendOnlyField
              path={form.path}
              checked={appendOnly}
              onChange={(v) => { setAppendOnly(v); setTestResult(null); }}
            />
          )}
          {testResult && (
            <div className={`text-sm rounded-lg px-3 py-2 whitespace-pre-wrap break-words ${testResult.ok ? "bg-green-900/40 text-green-300 border border-green-700" : "bg-red-900/40 text-red-300 border border-red-700"}`}>
              {testResult.message}
            </div>
          )}
          {missingFieldLabels.length > 0 && (
            <p className="text-sm text-red-300">
              Missing required {missingFieldLabels.length === 1 ? "field" : "fields"}: {missingFieldLabels.join(", ")}.
            </p>
          )}
          {error && <p className="text-sm text-red-300">{error}</p>}
          <div className="flex items-center justify-between pt-2">
            {modalMode === "add" && (
              <Button type="button" variant="secondary" loading={testing} onClick={handleTest}>
                Test Connection
              </Button>
            )}
            <div className="flex gap-2 ml-auto">
              <Button variant="secondary" type="button" onClick={() => { setModalMode(null); resetAddForm(); }}>
                Cancel
              </Button>
              <Button type="submit" loading={loading} disabled={duplicateSecretsLoading || duplicateSecretsError}>
                {duplicateSource ? "Duplicate" : modalMode === "init" ? "Create" : "Open"}
              </Button>
            </div>
          </div>
        </form>
      </Modal>

      <Modal
        title="Index All Snapshots"
        open={indexAllOpen}
        onClose={() => setIndexAllOpen(false)}
      >
        {indexAllError ? (
          <div className="py-2">
            <p className="text-sm text-red-300 mb-4">{indexAllError}</p>
            <div className="flex justify-end">
              <Button variant="secondary" onClick={() => setIndexAllOpen(false)}>Close</Button>
            </div>
          </div>
        ) : indexAllNothingToDo ? (
          <div className="py-2">
            <p className="text-sm text-gray-300 mb-4">All snapshots are already indexed.</p>
            <div className="flex justify-end">
              <Button variant="secondary" onClick={() => setIndexAllOpen(false)}>Close</Button>
            </div>
          </div>
        ) : indexAllStopped && indexAllDoneCount < indexAllTotal ? (
          <div className="py-2">
            <p className="text-sm text-gray-300 mb-3">
              Stopped after {indexAllDoneCount} of {indexAllTotal} snapshots.
            </p>
            <p className="text-xs text-gray-500 mb-4">
              The remaining snapshots were not indexed. You can resume later from this repository.
            </p>
            <div className="flex justify-end">
              <Button variant="secondary" onClick={() => setIndexAllOpen(false)}>Close</Button>
            </div>
          </div>
        ) : indexAllDoneCount < indexAllTotal || indexAllTotal === 0 ? (
          <div className="py-2">
            {indexAllQueued || indexAllTotal === 0 ? (
              <>
                <p className="text-sm text-gray-300 mb-3">
                  {indexAllQueued ? "Queued — waiting for other indexing to finish…" : "Starting…"}
                </p>
                <p className="text-xs text-gray-500 mb-4">
                  Only one repository is indexed at a time. This batch will start automatically
                  as soon as the one ahead of it finishes.
                </p>
              </>
            ) : (
              <>
                <p className="text-sm text-gray-300 mb-3">
                  Indexing {indexAllDoneCount} of {indexAllTotal} snapshots…
                </p>
                <div className="w-full bg-gray-800 rounded-full h-1.5 mb-4">
                  <div
                    className="bg-blue-500 h-1.5 rounded-full transition-all"
                    style={{ width: `${(indexAllDoneCount / indexAllTotal) * 100}%` }}
                  />
                </div>
                <p className="text-xs text-gray-500 mb-4">
                  Snapshots are indexed one at a time. You can close this and keep browsing —
                  indexing continues in the background.
                </p>
              </>
            )}
            <div className="flex justify-end gap-2">
              <Button
                variant="secondary"
                onClick={handleStopIndexAll}
                disabled={!indexAllOperationId}
                title={indexAllOperationId ? undefined : "Starting…"}
              >
                Stop
              </Button>
              <Button variant="secondary" onClick={() => setIndexAllOpen(false)}>Close</Button>
            </div>
          </div>
        ) : (
          <div className="py-2">
            <div className="flex items-center gap-2 mb-4 text-sm font-medium text-green-400">
              <CheckCircleIcon className="w-5 h-5 shrink-0" />
              Indexing complete
            </div>
            <p className="text-sm text-gray-400 mb-4">
              Indexed {indexAllTotal - indexAllFailedCount} of {indexAllTotal} snapshot{indexAllTotal !== 1 ? "s" : ""}.
              {indexAllFailedCount > 0 && ` ${indexAllFailedCount} failed and can be retried individually from the Snapshots page.`}
            </p>
            <div className="flex justify-end">
              <Button variant="secondary" onClick={() => setIndexAllOpen(false)}>Close</Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
