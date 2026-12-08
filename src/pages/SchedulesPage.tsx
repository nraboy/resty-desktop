import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { listen } from "@tauri-apps/api/event";
import { getTrayEnabled, listBackupPlans, listRepos, listSchedules, removeSchedule, toggleSchedule } from "../lib/invoke";
import type { BackupPlan, Repository, Schedule } from "../lib/types";
import { formatTimestamp, isOverdue } from "../lib/format";
import Button from "../components/Button";
import ActionButton from "../components/ActionButton";
import Modal from "../components/Modal";
import EmptyState from "../components/EmptyState";
import TruncatedText from "../components/TruncatedText";
import { TrashIcon, PencilIcon, WarningIcon } from "../components/icons";
import { CLICKABLE_CARD_HOVER } from "../lib/styles";
import { isSelectingText } from "../lib/utils";

export default function SchedulesPage() {
  const navigate = useNavigate();
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [loading, setLoading] = useState(true);
  const [trayEnabled, setTrayEnabled] = useState(true);
  const [error, setError] = useState("");
  // Loaded solely to detect a schedule whose plans target a now-read-only repo — a
  // scheduled backup against one will fail (execute_backup's ensure_writable guard), so
  // it's surfaced here the same way the tray-disabled warning is.
  const [plans, setPlans] = useState<BackupPlan[]>([]);
  const [repos, setRepos] = useState<Repository[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<Schedule | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [toggling, setToggling] = useState<string | null>(null);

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
      setSchedules(await listSchedules());
    } catch (err: any) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    getTrayEnabled().then(setTrayEnabled).catch(() => {});
    listBackupPlans().then(setPlans).catch(() => {});
    listRepos().then(setRepos).catch(() => {});
  }, []);

  // Auto-refresh when the scheduler advances next_run_at (e.g., a catch-up tick
  // picking up an overdue schedule) so the page doesn't show a stale time until
  // the user navigates away and back.
  useEffect(() => {
    const unlisten = listen("schedules:changed", () => { load(); });
    return () => { unlisten.then((fn) => fn()); };
  }, []);

  // True if any of this schedule's plans target a repo that's currently marked read-only.
  const scheduleHasReadOnlyRepo = (sched: Schedule) =>
    sched.planIds.some((planId) => {
      const plan = plans.find((p) => p.id === planId);
      if (!plan) return false;
      return repos.find((r) => r.id === plan.repoId)?.readOnly ?? false;
    });

  const handleToggle = async (sched: Schedule) => {
    setToggling(sched.id);
    try {
      await toggleSchedule(sched.id, !sched.enabled);
      await load();
    } catch (err: any) {
      setError(String(err));
    } finally {
      setToggling(null);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await removeSchedule(deleteTarget.id);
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

  const allSelected = schedules.length > 0 && schedules.every((s) => selectedIds.has(s.id));
  const someSelected = schedules.some((s) => selectedIds.has(s.id));

  useEffect(() => {
    if (selectAllCheckboxRef.current) {
      selectAllCheckboxRef.current.indeterminate = someSelected && !allSelected;
    }
  });

  const toggleSelectAll = () => {
    if (allSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(schedules.map((s) => s.id)));
    }
  };

  const handleMultiDelete = async () => {
    const ids = Array.from(selectedIds);
    setMultiDeleting(true);
    setMultiDeleteError("");
    setMultiDeleteProgress({ current: 0, total: ids.length });
    for (let i = 0; i < ids.length; i++) {
      setMultiDeleteProgress({ current: i, total: ids.length });
      try {
        await removeSchedule(ids[i]);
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

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full">
        <p className="text-gray-500 text-sm">Loading schedules…</p>
      </div>
    );
  }

  return (
    <div className="p-6">
      <div className="flex items-center justify-between mb-6 max-xl:flex-wrap max-xl:gap-y-3">
        <div>
          <h1 className="text-xl font-semibold text-gray-100">Schedules</h1>
          <p className="text-sm text-gray-500 mt-0.5">
            Automate backup plans on a recurring schedule.
          </p>
        </div>
        <div className="flex items-center gap-3">
          {selectMode ? (
            <Button variant="secondary" onClick={exitSelectMode}>
              Cancel select
            </Button>
          ) : (
            <>
              {schedules.length > 0 && (
                <Button variant="secondary" onClick={() => setSelectMode(true)}>
                  Select Multiple
                </Button>
              )}
              <Button onClick={() => navigate("/schedules/new")}>New Schedule</Button>
            </>
          )}
        </div>
      </div>

      {error && (
        <div className="mb-4 p-3 bg-red-900/30 border border-red-700 rounded-lg text-sm text-red-300">
          {error}
        </div>
      )}

      {!trayEnabled && (
        <div className="mb-4 p-3 bg-amber-900/30 border border-amber-700 rounded-lg text-sm text-amber-300 flex items-start gap-2">
          <WarningIcon className="w-4 h-4 mt-0.5 flex-shrink-0" />
          <span>
            System tray is disabled. Schedules will not run while the app window is closed.{" "}
            <button
              className="underline hover:text-gray-50"
              onClick={() => navigate("/settings")}
            >
              Enable it in Settings.
            </button>
          </span>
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
              className="rounded bg-gray-700 border-gray-600"
            />
            <span>
              {selectedIds.size > 0
                ? `${selectedIds.size} schedule${selectedIds.size !== 1 ? "s" : ""} selected`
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

      {schedules.length === 0 ? (
        <EmptyState
          title="No schedules"
          description="Create a schedule to automatically run backup plans at set times."
          action={<Button onClick={() => navigate("/schedules/new")}>Create a Schedule</Button>}
        />
      ) : (
        <div className="space-y-3">
          {schedules.map((sched) => (
            <div
              key={sched.id}
              className={`bg-gray-900 border border-gray-800 rounded-xl px-5 py-4 flex items-center gap-4 ${CLICKABLE_CARD_HOVER} ${selectMode && selectedIds.has(sched.id) ? "ring-1 ring-blue-500/50" : ""}`}
              onClick={(e) => {
                if (isSelectingText(e.currentTarget)) return;
                if (selectMode) toggleSelectOne(sched.id);
                else navigate(`/schedules/${sched.id}`);
              }}
            >
              {selectMode && (
                <input
                  type="checkbox"
                  checked={selectedIds.has(sched.id)}
                  onChange={() => toggleSelectOne(sched.id)}
                  onClick={(e) => e.stopPropagation()}
                  className="rounded bg-gray-700 border-gray-600 flex-shrink-0"
                />
              )}
              <div className="flex-1 min-w-0">
                <TruncatedText as="p" text={sched.name} className="text-sm font-medium text-gray-100 truncate" />
                <p className="text-xs text-gray-500 mt-0.5">
                  {sched.cronExpr}
                  {" · "}
                  {sched.planIds.length} {sched.planIds.length === 1 ? "plan" : "plans"}
                </p>
                <div className="flex gap-4 mt-1 text-xs text-gray-500">
                  <span>Last run: {formatTimestamp(sched.lastRunAt)}</span>
                  <span>Next run: {sched.enabled
                    ? (isOverdue(sched.nextRunAt)
                      ? <span className="text-amber-400">Overdue — running soon</span>
                      : formatTimestamp(sched.nextRunAt))
                    : "—"}</span>
                </div>
                {scheduleHasReadOnlyRepo(sched) && (
                  <p className="text-xs text-amber-400 mt-1">
                    One of this schedule's plans targets a read-only repository — that backup will fail.
                  </p>
                )}
              </div>

              {!selectMode && (
                <div className="flex items-center gap-2 flex-shrink-0" onClick={(e) => e.stopPropagation()}>
                  <ActionButton
                    label="Delete"
                    title="Delete schedule"
                    tone="red"
                    onClick={() => setDeleteTarget(sched)}
                    icon={<TrashIcon className="w-4 h-4" />}
                  />
                  <ActionButton
                    label="Edit"
                    title="Edit schedule"
                    tone="blue"
                    onClick={() => navigate(`/schedules/${sched.id}`)}
                    icon={<PencilIcon className="w-4 h-4" />}
                  />
                  <button
                    onClick={() => handleToggle(sched)}
                    disabled={toggling === sched.id}
                    className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus:outline-none disabled:opacity-50 ml-2 ${
                      sched.enabled ? "bg-blue-600" : "bg-gray-700"
                    }`}
                  >
                    <span
                      className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                        sched.enabled ? "translate-x-4" : "translate-x-1"
                      }`}
                    />
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      <Modal
        title="Delete Schedule"
        open={!!deleteTarget}
        onClose={() => !deleting && setDeleteTarget(null)}
      >
        <p className="text-sm text-gray-300 mb-5">
          Are you sure you want to delete{" "}
          <span className="font-semibold text-gray-50">{deleteTarget?.name}</span>?
          This removes the schedule only — backup plans are not affected.
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={() => setDeleteTarget(null)} disabled={deleting}>
            Cancel
          </Button>
          <Button variant="danger" loading={deleting} onClick={handleDelete}>
            Delete
          </Button>
        </div>
      </Modal>

      {/* Multi-delete modal */}
      <Modal
        title="Delete Schedules"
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
              Delete {selectedIds.size} schedule{selectedIds.size !== 1 ? "s" : ""}?
              This removes the schedules only — backup plans are not affected.
            </p>
            {multiDeleting && (
              <div className="mb-4">
                <div className="flex justify-between text-xs text-gray-400 mb-1">
                  <span>Deleting schedule {multiDeleteProgress.current + 1} of {multiDeleteProgress.total}…</span>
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
                Delete {selectedIds.size} schedule{selectedIds.size !== 1 ? "s" : ""}
              </Button>
            </div>
          </>
        )}
      </Modal>
    </div>
  );
}
