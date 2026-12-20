import { useEffect, useState } from "react";
import Button from "./Button";
import Modal from "./Modal";
import ProgressBar from "./ProgressBar";
import Spinner from "./Spinner";
import TruncatedText from "./TruncatedText";
import { useActivity } from "../lib/activity";
import { formatDate } from "../lib/format";
import { cancelPurge, checkPurge, getPurgeSummary, runPurge } from "../lib/invoke";
import type {
  BackupPlan,
  PurgeCheck,
  PurgeOutcome,
  PurgeSummary,
  Repository,
  SkippedRule,
  TouchedSnapshot,
} from "../lib/types";

/** Nothing here outlives the dialog: closing it drops the dry run's report. */
type Stage =
  | { s: "loading" }
  | { s: "ready" }
  | { s: "checking" }
  | { s: "report"; check: PurgeCheck }
  | { s: "purging" }
  | { s: "done"; outcome: PurgeOutcome }
  | { s: "error"; message: string };

const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;

function Warnings() {
  return (
    <ul className="list-disc pl-5 space-y-1 text-sm text-gray-400">
      <li>This can't be undone.</li>
      <li>It may take a long time, and the app stays on this dialog until it's done.</li>
      <li>Backups to this repository will fail while files are being removed.</li>
      <li>Copies and mirrors in other repositories keep the data.</li>
      <li>If this is a leaked secret, rotate it as well.</li>
    </ul>
  );
}

function SkippedRules({ title, rules }: { title: string; rules: SkippedRule[] }) {
  if (rules.length === 0) return null;
  return (
    <div>
      <p className="text-sm text-amber-300 mb-1">{title}</p>
      <ul className="space-y-1 text-xs text-gray-500">
        {rules.map((r, i) => (
          <li key={i} className="break-all">
            <span className="text-gray-300">{r.rule}</span> — {r.reason}
          </li>
        ))}
      </ul>
    </div>
  );
}

// By instant, not by string: restic's times can carry different offsets.
const byNewest = (a: TouchedSnapshot, b: TouchedSnapshot) =>
  (Date.parse(b.time) || 0) - (Date.parse(a.time) || 0);

function TouchedSnapshots({ snapshots, total }: { snapshots: TouchedSnapshot[]; total: number }) {
  const more = total - snapshots.length;
  return (
    <div>
      <p className="text-sm text-gray-200 mb-1">Snapshots that would change</p>
      <ul className="max-h-40 overflow-y-auto rounded-md border border-gray-700 px-3 py-2 text-xs space-y-2">
        {[...snapshots].sort(byNewest).map((s) => (
          <li key={s.id} className="min-w-0">
            <div className="flex items-baseline gap-2 min-w-0">
              <span className="font-mono text-gray-300 flex-shrink-0">{s.shortId}</span>
              {s.time && <span className="text-gray-400 flex-shrink-0 whitespace-nowrap">{formatDate(s.time)}</span>}
              <TruncatedText as="span" className="truncate min-w-0 text-gray-400" text={s.hostname} />
              {s.emptied && (
                <span className="ml-auto flex-shrink-0 whitespace-nowrap text-amber-300">would be deleted</span>
              )}
            </div>
            <TruncatedText
              className="truncate text-gray-500"
              text={[s.paths.join(", "), s.tags.length ? `tags: ${s.tags.join(", ")}` : ""].filter(Boolean).join(" · ")}
            />
          </li>
        ))}
        {more > 0 && <li className="text-gray-500">and {more.toLocaleString()} more</li>}
      </ul>
    </div>
  );
}

export default function PurgeDialog({
  plan,
  repo,
  onClose,
}: {
  plan: BackupPlan;
  repo: Repository;
  onClose: () => void;
}) {
  const { activePurge } = useActivity();
  const [stage, setStage] = useState<Stage>({ s: "loading" });
  const [summary, setSummary] = useState<PurgeSummary | null>(null);
  const [prune, setPrune] = useState(!repo.deferPrune);
  // Never remembered: skipping the preview is a choice made each time.
  const [skipCheck, setSkipCheck] = useState(false);
  const [stopping, setStopping] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getPurgeSummary(plan.id)
      .then((s) => {
        if (cancelled) return;
        setSummary(s);
        setStage({ s: "ready" });
      })
      .catch((e) => !cancelled && setStage({ s: "error", message: String(e) }));
    return () => {
      cancelled = true;
    };
  }, [plan.id]);

  const running = stage.s === "checking" || stage.s === "purging";
  const progress = activePurge?.planId === plan.id ? activePurge : null;

  const startCheck = async () => {
    setStopping(false);
    setStage({ s: "checking" });
    try {
      setStage({ s: "report", check: await checkPurge(plan.id) });
    } catch (e) {
      // A stopped check changed nothing, so just go back.
      setStage(String(e) === "Cancelled" ? { s: "ready" } : { s: "error", message: String(e) });
    }
  };

  const startPurge = async (check: PurgeCheck | null) => {
    setStopping(false);
    setStage({ s: "purging" });
    try {
      const checked = check && { snapshotIds: check.changedIds, fingerprint: check.fingerprint };
      setStage({ s: "done", outcome: await runPurge(plan.id, checked, prune) });
    } catch (e) {
      const message = String(e) === "Cancelled" ? "Stopped before anything was changed." : String(e);
      setStage({ s: "error", message });
    }
  };

  const stop = () => {
    setStopping(true);
    cancelPurge().catch(() => setStopping(false));
  };

  const reclaimCheckbox = (
    <label className="flex items-start gap-2 text-sm text-gray-200">
      <input type="checkbox" className="mt-1" checked={prune} onChange={(e) => setPrune(e.target.checked)} />
      <span className="min-w-0">
        Reclaim space
        <span className="block text-xs text-gray-500">
          Without this, the removed data stays in the repository until the next prune. Needed to truly erase a
          leaked secret. May be slow and cost money on cloud storage.
        </span>
      </span>
    </label>
  );

  const body = () => {
    switch (stage.s) {
      case "loading":
        return (
          <div className="flex items-center gap-2 text-sm text-gray-400">
            <Spinner className="h-4 w-4" /> Reading the plan's snapshots…
          </div>
        );

      case "ready": {
        if (!summary) return null;
        return (
          <div className="space-y-4">
            <p className="text-sm text-gray-400">
              Removes files matching this plan's exclude rules from the snapshots it has already made in{" "}
              <span className="text-gray-200">{repo.name}</span>.
            </p>
            {summary.rules.length > 0 && (
              <div>
                <p className="text-sm text-gray-200 mb-1">Rules to apply</p>
                <ul className="max-h-32 overflow-y-auto rounded-md border border-gray-700 px-3 py-2 font-mono text-xs text-gray-300 space-y-1">
                  {summary.rules.map((rule, i) => (
                    <li key={i} className="break-all">{rule}</li>
                  ))}
                </ul>
              </div>
            )}
            <SkippedRules title="Partly applied" rules={summary.skipped.filter((r) => r.partial)} />
            <SkippedRules title="Not applied" rules={summary.skipped.filter((r) => !r.partial)} />
            {summary.blockedReason ? (
              <p className="text-sm text-red-300">{summary.blockedReason}</p>
            ) : (
              <>
                <p className="text-sm text-gray-200">
                  {plural(summary.scopedCount, "snapshot")} of this plan (of {summary.totalCount.toLocaleString()} in
                  the repository).
                  {summary.scopeKind === "paths" && (
                    <span className="block text-xs text-gray-500">
                      Matched by source folders, so snapshots taken before this plan's folders changed aren't
                      included.
                    </span>
                  )}
                </p>
                <Warnings />
                {reclaimCheckbox}
                <label className="flex items-start gap-2 text-sm text-gray-200">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={skipCheck}
                    onChange={(e) => setSkipCheck(e.target.checked)}
                  />
                  <span>Skip dry run</span>
                </label>
                {skipCheck && (
                  <p className="text-sm text-amber-300">
                    Files matching these rules will be permanently removed from{" "}
                    {plural(summary.scopedCount, "snapshot")} without a preview.
                  </p>
                )}
              </>
            )}
          </div>
        );
      }

      case "checking":
      case "purging": {
        const pruning = !!progress?.pruning;
        const total = progress?.itemsTotal ?? 0;
        const verb = stage.s === "checking" ? "Checked" : "Purged";
        return (
          <div className="space-y-3">
            <ProgressBar
              indeterminate={pruning || total === 0}
              percent={((progress?.itemsDone ?? 0) / Math.max(1, total)) * 100}
            />
            <p className="text-sm text-gray-400">
              {stopping
                ? "Stopping…"
                : pruning
                ? "Reclaiming space…"
                : total > 0
                ? `${verb} ${progress?.itemsDone ?? 0} of ${plural(total, "snapshot")}`
                : stage.s === "purging"
                ? "Waiting for the repository…"
                : "Preparing…"}
            </p>
          </div>
        );
      }

      case "report": {
        const { check } = stage;
        const changed = check.changedIds.length;
        const more = check.removedTotal - check.removedPaths.length;
        return (
          <div className="space-y-4">
            {changed === 0 ? (
              <p className="text-sm text-gray-200">
                Nothing in {plural(check.scanned, "snapshot")} matches these rules.
              </p>
            ) : (
              <>
                <p className="text-sm text-gray-200">
                  {changed.toLocaleString()} of {plural(check.scanned, "snapshot")} would change.
                </p>
                <TouchedSnapshots snapshots={check.changedSnapshots} total={changed} />
                {check.emptied > 0 && (
                  <p className="text-sm text-amber-300">
                    {plural(check.emptied, "snapshot")} would become empty and be deleted.
                  </p>
                )}
                <p className="text-sm text-gray-200">Files that would be removed</p>
                <ul className="max-h-60 overflow-y-auto rounded-md border border-gray-700 px-3 py-2 font-mono text-xs text-gray-300 space-y-1">
                  {check.removedPaths.map((path) => (
                    <li key={path} className="break-all">{path}</li>
                  ))}
                  {more > 0 && <li className="text-gray-500">and {more.toLocaleString()} more</li>}
                </ul>
                {reclaimCheckbox}
                <p className="text-sm text-gray-400">This can't be undone.</p>
              </>
            )}
          </div>
        );
      }

      case "done": {
        const { outcome } = stage;
        return (
          <div className="space-y-3">
            <p className="text-sm text-gray-200">
              {outcome.changed === 0
                ? "Nothing matched, so no snapshots were changed."
                : `Removed from ${plural(outcome.changed, "snapshot")}.`}
              {outcome.pruned && " Space reclaimed."}
            </p>
            {outcome.emptied > 0 && (
              <p className="text-sm text-amber-300">
                {plural(outcome.emptied, "snapshot")} became empty and {outcome.emptied === 1 ? "was" : "were"} deleted.
              </p>
            )}
            {outcome.skippedMissing > 0 && (
              <p className="text-sm text-gray-500">
                {plural(outcome.skippedMissing, "checked snapshot")} no longer existed.
              </p>
            )}
            {outcome.pruneError && (
              <>
                <p className="text-sm text-red-300 whitespace-pre-wrap break-words">
                  Space not reclaimed: {outcome.pruneError}
                </p>
                <p className="text-sm text-gray-400">
                  Purging again won't retry this. Use Prune on the Repositories page. A normal prune may leave
                  a little removed data behind; <code>restic prune --max-unused 0</code> removes all of it.
                </p>
              </>
            )}
          </div>
        );
      }

      case "error":
        return (
          <div className="space-y-3">
            <p className="text-sm text-red-300 whitespace-pre-wrap break-words">{stage.message}</p>
          </div>
        );
    }
  };

  const footer = () => {
    switch (stage.s) {
      case "loading":
        return undefined;
      case "ready":
        return (
          summary && (
            <>
              <Button variant="secondary" onClick={onClose}>Cancel</Button>
              {!summary.blockedReason && (
                <Button
                  variant={skipCheck ? "danger" : "primary"}
                  disabled={summary.scopedCount === 0}
                  onClick={() => (skipCheck ? startPurge(null) : startCheck())}
                >
                  {skipCheck ? "Purge Now" : "Check"}
                </Button>
              )}
            </>
          )
        );
      case "checking":
      case "purging":
        return <Button variant="secondary" disabled={stopping} onClick={stop}>Stop</Button>;
      case "report": {
        const { check } = stage;
        const changed = check.changedIds.length;
        return (
          <>
            <Button variant="secondary" onClick={onClose}>{changed === 0 ? "Close" : "Cancel"}</Button>
            {changed > 0 && <Button variant="danger" onClick={() => startPurge(check)}>Purge</Button>}
          </>
        );
      }
      case "done":
        return <Button onClick={onClose}>Done</Button>;
      case "error":
        return <Button variant="secondary" onClick={onClose}>Close</Button>;
    }
  };

  return (
    <Modal
      footer={footer()}
      title={`Purge excluded files: ${plan.name}`}
      open
      dismissible={!running}
      onClose={() => {
        if (!running) onClose();
      }}
      maxWidth="max-w-lg"
    >
      {body()}
    </Modal>
  );
}
