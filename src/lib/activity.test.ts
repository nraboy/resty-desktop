import { describe, it, expect } from "vitest";
import { reduceStatsOps, initialStatsOpsState, reduceIndexBatches, reduceSnapshotIndexes, applyQueueSnapshot, findPlanRun, addRunResult, initialBackupQueue, MAX_RUN_RESULTS, reducePrune, reduceCleanup, reduceMirror, reduceRetentions, addRetentionOutcome, retentionModalView, reducePurge, activeTaskCount, standaloneSnapshotIndexes, type StatsOpsState, type ActiveTaskCountState } from "./activity";
import type { TaskEvent } from "./types";

function taskEvent(overrides: Partial<TaskEvent>): TaskEvent {
  return {
    operationId: "op1",
    kind: "stats",
    phase: "started",
    repoId: "repoA",
    origin: "manual",
    at: 0,
    ...overrides,
  };
}

describe("reduceStatsOps", () => {
  it("adds an operation on started", () => {
    const state = reduceStatsOps(initialStatsOpsState, taskEvent({ operationId: "op1", repoId: "repoA", phase: "started" }));
    expect(state.inFlight.get("op1")).toBe("repoA");
  });

  it("removes the operation on finished and clears any failure marker", () => {
    let state = reduceStatsOps(initialStatsOpsState, taskEvent({ operationId: "op1", repoId: "repoA", phase: "started" }));
    state = reduceStatsOps(state, taskEvent({ operationId: "op1", repoId: "repoA", phase: "failed" }));
    expect(state.failed.has("repoA")).toBe(true);

    // A later successful attempt clears the prior failure marker.
    state = reduceStatsOps(state, taskEvent({ operationId: "op2", repoId: "repoA", phase: "started" }));
    state = reduceStatsOps(state, taskEvent({ operationId: "op2", repoId: "repoA", phase: "finished" }));
    expect(state.inFlight.has("op2")).toBe(false);
    expect(state.failed.has("repoA")).toBe(false);
  });

  it("removes the operation and sets the failure marker on failed", () => {
    let state = reduceStatsOps(initialStatsOpsState, taskEvent({ operationId: "op1", repoId: "repoA", phase: "started" }));
    state = reduceStatsOps(state, taskEvent({ operationId: "op1", repoId: "repoA", phase: "failed" }));
    expect(state.inFlight.has("op1")).toBe(false);
    expect(state.failed.has("repoA")).toBe(true);
  });

  it("a new attempt starting clears the prior failure marker even before it resolves", () => {
    let state = reduceStatsOps(initialStatsOpsState, taskEvent({ operationId: "op1", repoId: "repoA", phase: "started" }));
    state = reduceStatsOps(state, taskEvent({ operationId: "op1", repoId: "repoA", phase: "failed" }));
    expect(state.failed.has("repoA")).toBe(true);

    state = reduceStatsOps(state, taskEvent({ operationId: "op2", repoId: "repoA", phase: "started" }));
    expect(state.failed.has("repoA")).toBe(false);
  });

  it("removes the operation on cancelled without touching the failure marker", () => {
    const state = reduceStatsOps(initialStatsOpsState, taskEvent({ operationId: "op1", repoId: "repoA", phase: "started" }));
    const cancelled = reduceStatsOps(state, taskEvent({ operationId: "op1", repoId: "repoA", phase: "cancelled" }));
    expect(cancelled.inFlight.has("op1")).toBe(false);
    expect(cancelled.failed.has("repoA")).toBe(false);
  });

  it("ignores non-stats task kinds", () => {
    const state = reduceStatsOps(initialStatsOpsState, taskEvent({ kind: "backup", phase: "started" }));
    expect(state.inFlight.size).toBe(0);
    expect(state.failed.size).toBe(0);
  });

  it("ignores snapshot-scoped stats events (targetId set)", () => {
    // get_snapshot_stats emits kind "stats" with the snapshot id as targetId; it must neither
    // spin the repo row nor mark the whole repo's refresh as failed.
    let state = reduceStatsOps(initialStatsOpsState, taskEvent({ operationId: "op1", repoId: "repoA", targetId: "abc12345", phase: "started" }));
    expect(state.inFlight.size).toBe(0);
    state = reduceStatsOps(state, taskEvent({ operationId: "op1", repoId: "repoA", targetId: "abc12345", phase: "failed" }));
    expect(state.inFlight.size).toBe(0);
    expect(state.failed.has("repoA")).toBe(false);
  });

  it("is a no-op removing an unknown operationId", () => {
    const state = reduceStatsOps(initialStatsOpsState, taskEvent({ operationId: "op1", repoId: "repoA", phase: "started" }));
    const result = reduceStatsOps(state, taskEvent({ operationId: "unknown", phase: "finished" }));
    expect(result.inFlight.get("op1")).toBe("repoA");
    expect(result.inFlight.size).toBe(1);
  });

  it("dedups two concurrent operations against the same repo", () => {
    let state: StatsOpsState = reduceStatsOps(initialStatsOpsState, taskEvent({ operationId: "op1", repoId: "repoA", phase: "started" }));
    state = reduceStatsOps(state, taskEvent({ operationId: "op2", repoId: "repoA", phase: "started" }));
    expect([...new Set(state.inFlight.values())]).toEqual(["repoA"]);

    // Finishing op1 alone must not clear repoA from the derived set — op2 is still running.
    state = reduceStatsOps(state, taskEvent({ operationId: "op1", repoId: "repoA", phase: "finished" }));
    expect([...new Set(state.inFlight.values())]).toEqual(["repoA"]);

    state = reduceStatsOps(state, taskEvent({ operationId: "op2", repoId: "repoA", phase: "finished" }));
    expect(state.inFlight.size).toBe(0);
  });

  it("tracks two different repos independently", () => {
    let state: StatsOpsState = reduceStatsOps(initialStatsOpsState, taskEvent({ operationId: "op1", repoId: "repoA", phase: "started" }));
    state = reduceStatsOps(state, taskEvent({ operationId: "op2", repoId: "repoB", phase: "started" }));
    expect(new Set(state.inFlight.values())).toEqual(new Set(["repoA", "repoB"]));

    state = reduceStatsOps(state, taskEvent({ operationId: "op1", repoId: "repoA", phase: "finished" }));
    expect([...state.inFlight.values()]).toEqual(["repoB"]);
  });
});

describe("reduceIndexBatches", () => {
  const empty = new Map();

  it("starts a batch with zeroed progress and status running", () => {
    const state = reduceIndexBatches(empty, taskEvent({ kind: "index", operationId: "batch1", repoId: "repoA", phase: "started" }));
    expect(state.get("batch1")).toEqual({ operationId: "batch1", repoId: "repoA", itemsDone: 0, itemsTotal: 0, status: "running" });
  });

  it("updates itemsDone/itemsTotal from a matching progress event", () => {
    let state = reduceIndexBatches(empty, taskEvent({ kind: "index", operationId: "batch1", repoId: "repoA", phase: "started" }));
    state = reduceIndexBatches(state, taskEvent({
      kind: "index", operationId: "batch1", repoId: "repoA", phase: "progress",
      progress: { itemsDone: 3, itemsTotal: 10 },
    }));
    expect(state.get("batch1")).toEqual({ operationId: "batch1", repoId: "repoA", itemsDone: 3, itemsTotal: 10, status: "running" });
  });

  it("queues a batch with status queued on a pending event", () => {
    const state = reduceIndexBatches(empty, taskEvent({ kind: "index", operationId: "batch1", repoId: "repoA", phase: "pending" }));
    expect(state.get("batch1")).toEqual({ operationId: "batch1", repoId: "repoA", itemsDone: 0, itemsTotal: 0, status: "queued" });
  });

  it("promotes a queued batch to running on started", () => {
    let state = reduceIndexBatches(empty, taskEvent({ kind: "index", operationId: "batch1", repoId: "repoA", phase: "pending" }));
    state = reduceIndexBatches(state, taskEvent({ kind: "index", operationId: "batch1", repoId: "repoA", phase: "started" }));
    expect(state.get("batch1")).toEqual({ operationId: "batch1", repoId: "repoA", itemsDone: 0, itemsTotal: 0, status: "running" });
  });

  it("cancelling a still-queued batch removes it without ever seeing started", () => {
    let state = reduceIndexBatches(empty, taskEvent({ kind: "index", operationId: "batch1", repoId: "repoA", phase: "pending" }));
    state = reduceIndexBatches(state, taskEvent({ kind: "index", operationId: "batch1", repoId: "repoA", phase: "cancelled" }));
    expect(state.has("batch1")).toBe(false);
  });

  it("clears the matching operationId on finished/failed/cancelled", () => {
    for (const phase of ["finished", "failed", "cancelled"] as const) {
      const started = reduceIndexBatches(empty, taskEvent({ kind: "index", operationId: "batch1", repoId: "repoA", phase: "started" }));
      const cleared = reduceIndexBatches(started, taskEvent({ kind: "index", operationId: "batch1", repoId: "repoA", phase }));
      expect(cleared.has("batch1")).toBe(false);
    }
  });

  it("ignores a per-snapshot index event (targetId set)", () => {
    const state = reduceIndexBatches(empty, taskEvent({
      kind: "index", operationId: "op1", repoId: "repoA", phase: "finished", targetId: "snap1",
    }));
    expect(state.size).toBe(0);
  });

  it("a running batch is untouched by a concurrent per-snapshot event", () => {
    const started = reduceIndexBatches(empty, taskEvent({ kind: "index", operationId: "batch1", repoId: "repoA", phase: "started" }));
    const result = reduceIndexBatches(started, taskEvent({
      kind: "index", operationId: "op1", repoId: "repoA", phase: "finished", targetId: "snap1",
    }));
    expect(result).toBe(started);
  });

  it("ignores the background auto-indexer's index events", () => {
    const state = reduceIndexBatches(empty, taskEvent({
      kind: "index", operationId: "op1", repoId: "repoA", phase: "started", origin: "background", targetId: "snap1",
    }));
    expect(state.size).toBe(0);
  });

  it("ignores non-index task kinds", () => {
    const state = reduceIndexBatches(empty, taskEvent({ kind: "stats", phase: "started" }));
    expect(state.size).toBe(0);
  });

  it("a terminal event for an unknown operationId is a no-op", () => {
    const started = reduceIndexBatches(empty, taskEvent({ kind: "index", operationId: "batch2", repoId: "repoA", phase: "started" }));
    const result = reduceIndexBatches(started, taskEvent({ kind: "index", operationId: "batch1", repoId: "repoA", phase: "finished" }));
    expect(result).toBe(started);
  });

  it("a progress event for an unknown operationId is a no-op", () => {
    const started = reduceIndexBatches(empty, taskEvent({ kind: "index", operationId: "batch2", repoId: "repoA", phase: "started" }));
    const result = reduceIndexBatches(started, taskEvent({
      kind: "index", operationId: "batch1", repoId: "repoA", phase: "progress",
      progress: { itemsDone: 5, itemsTotal: 10 },
    }));
    expect(result).toBe(started);
  });

  it("tracks two concurrent batches (different repos) independently", () => {
    let state = reduceIndexBatches(empty, taskEvent({ kind: "index", operationId: "batchA", repoId: "repoA", phase: "started" }));
    state = reduceIndexBatches(state, taskEvent({ kind: "index", operationId: "batchB", repoId: "repoB", phase: "started" }));
    expect(state.size).toBe(2);

    state = reduceIndexBatches(state, taskEvent({
      kind: "index", operationId: "batchA", repoId: "repoA", phase: "progress",
      progress: { itemsDone: 4, itemsTotal: 9 },
    }));
    // Updating batchA's progress must not touch batchB's entry.
    expect(state.get("batchA")).toEqual({ operationId: "batchA", repoId: "repoA", itemsDone: 4, itemsTotal: 9, status: "running" });
    expect(state.get("batchB")).toEqual({ operationId: "batchB", repoId: "repoB", itemsDone: 0, itemsTotal: 0, status: "running" });

    // Finishing batchA alone must not remove batchB.
    state = reduceIndexBatches(state, taskEvent({ kind: "index", operationId: "batchA", repoId: "repoA", phase: "finished" }));
    expect(state.has("batchA")).toBe(false);
    expect(state.has("batchB")).toBe(true);
  });
});

describe("reduceSnapshotIndexes", () => {
  it("adds a standalone single-snapshot index on started", () => {
    const state = reduceSnapshotIndexes(new Map(), taskEvent({
      kind: "index", operationId: "op1", repoId: "repoA", targetId: "snap1", phase: "started",
    }));
    expect(state.get("op1")).toEqual({ operationId: "op1", repoId: "repoA", snapshotId: "snap1" });
  });

  it.each(["finished", "failed", "cancelled"] as const)("removes the entry on %s", (phase) => {
    const started = reduceSnapshotIndexes(new Map(), taskEvent({
      kind: "index", operationId: "op1", repoId: "repoA", targetId: "snap1", phase: "started",
    }));
    const cleared = reduceSnapshotIndexes(started, taskEvent({
      kind: "index", operationId: "op1", repoId: "repoA", targetId: "snap1", phase,
    }));
    expect(cleared.has("op1")).toBe(false);
  });

  it("ignores an event with no targetId (batch-level op)", () => {
    const state = reduceSnapshotIndexes(new Map(), taskEvent({
      kind: "index", operationId: "batch1", repoId: "repoA", phase: "started",
    }));
    expect(state.size).toBe(0);
  });

  it("ignores a background-origin event (cache-warmer auto-indexer)", () => {
    const state = reduceSnapshotIndexes(new Map(), taskEvent({
      kind: "index", operationId: "op1", repoId: "repoA", targetId: "snap1", origin: "background", phase: "started",
    }));
    expect(state.size).toBe(0);
  });

  it("ignores a non-index kind", () => {
    const state = reduceSnapshotIndexes(new Map(), taskEvent({
      kind: "stats", operationId: "op1", repoId: "repoA", targetId: "snap1", phase: "started",
    }));
    expect(state.size).toBe(0);
  });

  it("returns the same reference when nothing changes", () => {
    const empty = new Map();
    const result = reduceSnapshotIndexes(empty, taskEvent({
      kind: "index", operationId: "op1", repoId: "repoA", targetId: "snap1", phase: "cancelling",
    }));
    expect(result).toBe(empty);
  });

  it("tracks two concurrent standalone indexes independently", () => {
    let state = reduceSnapshotIndexes(new Map(), taskEvent({
      kind: "index", operationId: "op1", repoId: "repoA", targetId: "snap1", phase: "started",
    }));
    state = reduceSnapshotIndexes(state, taskEvent({
      kind: "index", operationId: "op2", repoId: "repoB", targetId: "snap2", phase: "started",
    }));
    expect(state.size).toBe(2);

    state = reduceSnapshotIndexes(state, taskEvent({
      kind: "index", operationId: "op1", repoId: "repoA", targetId: "snap1", phase: "finished",
    }));
    expect(state.has("op1")).toBe(false);
    expect(state.has("op2")).toBe(true);
  });
});

const run = (operationId: string, planId: string) => ({
  operationId, planId, planName: planId, repoId: "repoA", origin: "manual" as const,
});
const runningRun = { ...run("op1", "planA"), phase: "backup" as const, startedAt: 0 };
const queuedRun = { ...run("op2", "planB"), priority: true };

describe("applyQueueSnapshot", () => {
  const newer = { revision: 3, running: runningRun, queued: [] };

  it("takes the first real snapshot, including revision 0", () => {
    const first = { revision: 0, running: null, queued: [] };
    expect(applyQueueSnapshot(initialBackupQueue, first)).toBe(first);
  });

  it("ignores an older snapshot that arrives late", () => {
    expect(applyQueueSnapshot(newer, { revision: 2, running: null, queued: [] })).toBe(newer);
  });

  it("ignores a missing snapshot", () => {
    expect(applyQueueSnapshot(newer, null)).toBe(newer);
  });
});

describe("findPlanRun", () => {
  const queue = { revision: 1, running: runningRun, queued: [queuedRun] };

  it("finds the running and the queued run of a plan", () => {
    expect(findPlanRun(queue, "planA")).toBe(runningRun);
    expect(findPlanRun(queue, "planB")).toBe(queuedRun);
    expect(findPlanRun(queue, "planC")).toBeUndefined();
  });
});

describe("addRunResult", () => {
  it("keeps only the most recent results", () => {
    let results = {};
    for (let i = 0; i <= MAX_RUN_RESULTS; i++) {
      results = addRunResult(results, { operationId: `op${i}`, planId: "p", status: "completed" });
    }
    const ids = Object.keys(results);
    expect(ids).toHaveLength(MAX_RUN_RESULTS);
    expect(ids).not.toContain("op0");
    expect(ids).toContain(`op${MAX_RUN_RESULTS}`);
  });
});

describe("reducePrune", () => {
  it("starts a row with zeroed progress and no repo label", () => {
    const state = reducePrune(null, taskEvent({ kind: "prune", operationId: "op1", phase: "started" }));
    expect(state).toEqual({ operationId: "op1", itemsDone: 0, itemsTotal: 0, repoLabel: null });
  });

  it("updates itemsDone/itemsTotal/repoLabel on a matching progress event", () => {
    let state = reducePrune(null, taskEvent({ kind: "prune", operationId: "op1", phase: "started" }));
    state = reducePrune(state, taskEvent({
      kind: "prune", operationId: "op1", phase: "progress",
      progress: { itemsDone: 2, itemsTotal: 5, label: "My Repo" },
    }));
    expect(state).toEqual({ operationId: "op1", itemsDone: 2, itemsTotal: 5, repoLabel: "My Repo" });
  });

  it("ignores a progress event for a different (stale) operationId", () => {
    const state = reducePrune(null, taskEvent({ kind: "prune", operationId: "op1", phase: "started" }));
    const result = reducePrune(state, taskEvent({
      kind: "prune", operationId: "opStale", phase: "progress",
      progress: { itemsDone: 9, itemsTotal: 9, label: "Other Repo" },
    }));
    expect(result).toBe(state);
  });

  it.each(["finished", "failed", "cancelled"] as const)("clears on a matching %s event", (phase) => {
    const state = reducePrune(null, taskEvent({ kind: "prune", operationId: "op1", phase: "started" }));
    const result = reducePrune(state, taskEvent({ kind: "prune", operationId: "op1", phase }));
    expect(result).toBeNull();
  });

  it("ignores a terminal event for a different (stale) operationId", () => {
    const state = reducePrune(null, taskEvent({ kind: "prune", operationId: "op1", phase: "started" }));
    const result = reducePrune(state, taskEvent({ kind: "prune", operationId: "opStale", phase: "finished" }));
    expect(result).toBe(state);
  });

  it("ignores non-prune task kinds", () => {
    const result = reducePrune(null, taskEvent({ kind: "backup", phase: "started" }));
    expect(result).toBeNull();
  });

  it("a single-repo prune (no progress events) still starts and clears cleanly", () => {
    let state = reducePrune(null, taskEvent({ kind: "prune", operationId: "op1", phase: "started" }));
    expect(state).toEqual({ operationId: "op1", itemsDone: 0, itemsTotal: 0, repoLabel: null });
    state = reducePrune(state, taskEvent({ kind: "prune", operationId: "op1", phase: "finished" }));
    expect(state).toBeNull();
  });
});

describe("reduceCleanup", () => {
  it("starts a row with zeroed progress — the backend's Started event never carries progress", () => {
    // OperationCtx::new's initial event always sends progress: None (see tasks.rs's
    // build_event) — even though mark_orphans/pending_orphan_row_count already know the
    // total by the time clean_cache constructs the OperationCtx. A started event carrying
    // progress inline would be a different backend design; it isn't this one.
    const state = reduceCleanup(null, taskEvent({
      kind: "cleanup", operationId: "op1", phase: "started",
      progress: { itemsDone: 42, itemsTotal: 12000 },
    }));
    expect(state).toEqual({ operationId: "op1", itemsDone: 0, itemsTotal: 0 });
  });

  it("picks up the real total from the progress event clean_cache emits immediately after Started", () => {
    // clean_cache (cache.rs) emits one progress event right after constructing the
    // OperationCtx, before the drain loop's first batch, specifically so the row isn't
    // visibly stuck at itemsTotal: 0 — this is that event.
    let state = reduceCleanup(null, taskEvent({ kind: "cleanup", operationId: "op1", phase: "started" }));
    state = reduceCleanup(state, taskEvent({
      kind: "cleanup", operationId: "op1", phase: "progress",
      progress: { itemsDone: 0, itemsTotal: 12000 },
    }));
    expect(state).toEqual({ operationId: "op1", itemsDone: 0, itemsTotal: 12000 });
  });

  it("updates itemsDone/itemsTotal on a later matching progress event", () => {
    let state = reduceCleanup(null, taskEvent({ kind: "cleanup", operationId: "op1", phase: "started" }));
    state = reduceCleanup(state, taskEvent({
      kind: "cleanup", operationId: "op1", phase: "progress",
      progress: { itemsDone: 0, itemsTotal: 12000 },
    }));
    state = reduceCleanup(state, taskEvent({
      kind: "cleanup", operationId: "op1", phase: "progress",
      progress: { itemsDone: 5000, itemsTotal: 12000 },
    }));
    expect(state).toEqual({ operationId: "op1", itemsDone: 5000, itemsTotal: 12000 });
  });

  it("ignores a progress event for a different (stale) operationId", () => {
    const state = reduceCleanup(null, taskEvent({ kind: "cleanup", operationId: "op1", phase: "started" }));
    const result = reduceCleanup(state, taskEvent({
      kind: "cleanup", operationId: "opStale", phase: "progress",
      progress: { itemsDone: 9999, itemsTotal: 9999 },
    }));
    expect(result).toBe(state);
  });

  it.each(["finished", "failed", "cancelled"] as const)("clears on a matching %s event", (phase) => {
    const state = reduceCleanup(null, taskEvent({ kind: "cleanup", operationId: "op1", phase: "started" }));
    const result = reduceCleanup(state, taskEvent({ kind: "cleanup", operationId: "op1", phase }));
    expect(result).toBeNull();
  });

  it("ignores a terminal event for a different (stale) operationId", () => {
    const state = reduceCleanup(null, taskEvent({ kind: "cleanup", operationId: "op1", phase: "started" }));
    const result = reduceCleanup(state, taskEvent({ kind: "cleanup", operationId: "opStale", phase: "finished" }));
    expect(result).toBe(state);
  });

  it("ignores non-cleanup task kinds", () => {
    const result = reduceCleanup(null, taskEvent({ kind: "backup", phase: "started" }));
    expect(result).toBeNull();
  });
});

describe("reduceMirror", () => {
  const empty = new Map();

  it("queues a mirror with status queued on a pending event", () => {
    const state = reduceMirror(empty, taskEvent({ kind: "mirror", operationId: "op1", repoId: "repoB", phase: "pending" }));
    expect(state.get("op1")).toEqual({ operationId: "op1", repoId: "repoB", status: "queued" });
  });

  it("promotes a queued mirror to running on started", () => {
    let state = reduceMirror(empty, taskEvent({ kind: "mirror", operationId: "op1", repoId: "repoB", phase: "pending" }));
    state = reduceMirror(state, taskEvent({ kind: "mirror", operationId: "op1", repoId: "repoB", phase: "started" }));
    expect(state.get("op1")).toEqual({ operationId: "op1", repoId: "repoB", status: "running" });
  });

  it("a mirror can also start running directly (nothing ahead in the queue)", () => {
    const state = reduceMirror(empty, taskEvent({ kind: "mirror", operationId: "op1", repoId: "repoB", phase: "started" }));
    expect(state.get("op1")).toEqual({ operationId: "op1", repoId: "repoB", status: "running" });
  });

  it("cancelling a still-queued mirror removes it without ever seeing started", () => {
    let state = reduceMirror(empty, taskEvent({ kind: "mirror", operationId: "op1", repoId: "repoB", phase: "pending" }));
    state = reduceMirror(state, taskEvent({ kind: "mirror", operationId: "op1", repoId: "repoB", phase: "cancelled" }));
    expect(state.has("op1")).toBe(false);
  });

  it("clears the matching operationId on finished/failed/cancelled", () => {
    for (const phase of ["finished", "failed", "cancelled"] as const) {
      const started = reduceMirror(empty, taskEvent({ kind: "mirror", operationId: "op1", repoId: "repoB", phase: "started" }));
      const cleared = reduceMirror(started, taskEvent({ kind: "mirror", operationId: "op1", repoId: "repoB", phase }));
      expect(cleared.has("op1")).toBe(false);
    }
  });

  it("ignores non-mirror task kinds", () => {
    const state = reduceMirror(empty, taskEvent({ kind: "prune", operationId: "op1", phase: "started" }));
    expect(state.size).toBe(0);
  });

  it("a terminal event for an unknown operationId is a no-op", () => {
    const started = reduceMirror(empty, taskEvent({ kind: "mirror", operationId: "op2", repoId: "repoB", phase: "started" }));
    const result = reduceMirror(started, taskEvent({ kind: "mirror", operationId: "op1", repoId: "repoB", phase: "finished" }));
    expect(result).toBe(started);
  });

  it("returns the same reference for a phase mirror never emits (progress/cancelling)", () => {
    const started = reduceMirror(empty, taskEvent({ kind: "mirror", operationId: "op1", repoId: "repoB", phase: "started" }));
    const result = reduceMirror(started, taskEvent({ kind: "mirror", operationId: "op1", repoId: "repoB", phase: "cancelling" }));
    expect(result).toBe(started);
  });

  it("tracks two concurrent mirrors into the same destination (different sources) independently", () => {
    // This is the exact scenario the operationId-based attribution guards against: two mirrors
    // sharing a repoId (the destination) must not be conflated — see ActiveMirror's doc comment.
    let state = reduceMirror(empty, taskEvent({ kind: "mirror", operationId: "opA", repoId: "repoB", phase: "started" }));
    state = reduceMirror(state, taskEvent({ kind: "mirror", operationId: "opC", repoId: "repoB", phase: "pending" }));
    expect(state.size).toBe(2);
    expect(state.get("opA")).toEqual({ operationId: "opA", repoId: "repoB", status: "running" });
    expect(state.get("opC")).toEqual({ operationId: "opC", repoId: "repoB", status: "queued" });

    // Finishing opA (A -> B) must not affect opC (C -> B), even though both share repoId "repoB".
    state = reduceMirror(state, taskEvent({ kind: "mirror", operationId: "opA", repoId: "repoB", phase: "finished" }));
    expect(state.has("opA")).toBe(false);
    expect(state.has("opC")).toBe(true);
    expect(state.get("opC")).toEqual({ operationId: "opC", repoId: "repoB", status: "queued" });
  });
});

describe("reducePurge", () => {
  const start = (kind: "purge" | "purgeCheck") =>
    reducePurge(null, taskEvent({ kind, operationId: "op1", phase: "started", targetId: "p1", repoId: "r1" }));

  it("tracks a check and a purge for their plan", () => {
    expect(start("purgeCheck")).toMatchObject({ mode: "check", planId: "p1", repoId: "r1" });
    expect(start("purge")).toMatchObject({ mode: "purge", pruning: false });
  });

  it("follows snapshot counts, then the prune step", () => {
    let state = reducePurge(start("purge"), taskEvent({
      kind: "purge", operationId: "op1", phase: "progress", progress: { itemsDone: 2, itemsTotal: 5 },
    }));
    expect(state).toMatchObject({ itemsDone: 2, itemsTotal: 5, pruning: false });
    state = reducePurge(state, taskEvent({
      kind: "purge", operationId: "op1", phase: "progress", progress: { label: "prune" },
    }));
    expect(state).toMatchObject({ itemsDone: 2, pruning: true });
  });

  it.each(["finished", "failed", "cancelled"] as const)("clears on %s", (phase) => {
    expect(reducePurge(start("purge"), taskEvent({ kind: "purge", operationId: "op1", phase }))).toBeNull();
  });

  it("ignores other operations and kinds", () => {
    const state = start("purge");
    expect(reducePurge(state, taskEvent({ kind: "purge", operationId: "stale", phase: "finished" }))).toBe(state);
    expect(reducePurge(state, taskEvent({ kind: "prune", operationId: "op1", phase: "finished" }))).toBe(state);
  });
});

describe("activeTaskCount", () => {
  const empty: ActiveTaskCountState = {
    indexing: null,
    backupQueue: initialBackupQueue,
    activePrune: null,
    activeCleanup: null,
    statsRefreshing: [],
    activeIndexBatches: [],
    activeSnapshotIndexes: [],
    activeMirrors: [],
    activeRetentions: [],
    activePurge: null,
    statsRefreshAllProgress: null,
  };
  const buildState = (overrides: Partial<ActiveTaskCountState>): ActiveTaskCountState => ({ ...empty, ...overrides });

  it("counts zero when nothing is in flight", () => {
    expect(activeTaskCount(buildState({}))).toBe(0);
  });

  it("counts a purge", () => {
    const activePurge = reducePurge(null, taskEvent({ kind: "purge", operationId: "op1", phase: "started" }));
    expect(activeTaskCount(buildState({ activePurge }))).toBe(1);
  });

  it("counts standalone retention runs", () => {
    expect(activeTaskCount(buildState({
      activeRetentions: [{ operationId: "op1", planId: "p1", repoId: "r1" }],
    }))).toBe(1);
  });

  it("counts indexing as one task", () => {
    expect(activeTaskCount(buildState({ indexing: { cached: 3, total: 10 } }))).toBe(1);
  });

  it("counts the running backup and each queued one", () => {
    expect(activeTaskCount(buildState({
      backupQueue: { revision: 1, running: runningRun, queued: [queuedRun] },
    }))).toBe(2);
  });

  it("counts a prune as one task", () => {
    expect(activeTaskCount(buildState({
      activePrune: { operationId: "op1", itemsDone: 0, itemsTotal: 3, repoLabel: "repoA" },
    }))).toBe(1);
  });

  it("counts a cleanup run as one task", () => {
    expect(activeTaskCount(buildState({
      activeCleanup: { operationId: "op1", itemsDone: 100, itemsTotal: 5000 },
    }))).toBe(1);
  });

  it("counts a running index batch as one task", () => {
    expect(activeTaskCount(buildState({
      activeIndexBatches: [{ operationId: "op1", repoId: "repoA", itemsDone: 2, itemsTotal: 5, status: "running" }],
    }))).toBe(1);
  });

  it("counts a queued index batch too — queued work is still work the user started", () => {
    expect(activeTaskCount(buildState({
      activeIndexBatches: [{ operationId: "op1", repoId: "repoA", itemsDone: 0, itemsTotal: 0, status: "queued" }],
    }))).toBe(1);
  });

  it("counts a mirror as one task", () => {
    expect(activeTaskCount(buildState({
      activeMirrors: [{ operationId: "op1", repoId: "repoB", status: "queued" }],
    }))).toBe(1);
  });

  it("counts a standalone snapshot index as one task", () => {
    expect(activeTaskCount(buildState({
      activeSnapshotIndexes: [{ operationId: "op1", repoId: "repoA", snapshotId: "abc12345" }],
    }))).toBe(1);
  });

  it("counts one per refreshing repoId", () => {
    expect(activeTaskCount(buildState({ statsRefreshing: ["repoA", "repoB"] }))).toBe(2);
  });

  it("counts an all-repos stats refresh as exactly one task", () => {
    expect(activeTaskCount(buildState({ statsRefreshAllProgress: { current: 1, total: 4 } }))).toBe(1);
  });

  it("never double-counts stats: batch progress supersedes the in-flight repoId", () => {
    // RepositoriesPage's Refresh All loop leaves the current repo's id in statsRefreshing while
    // statsRefreshAllProgress is set — the panel renders these exclusively, so the count must too.
    expect(activeTaskCount(buildState({
      statsRefreshing: ["repoA"],
      statsRefreshAllProgress: { current: 1, total: 4 },
    }))).toBe(1);
  });

  it("sums independent contributors", () => {
    expect(activeTaskCount(buildState({
      indexing: { cached: 1, total: 9 },
      activePrune: { operationId: "opP", itemsDone: 0, itemsTotal: 0, repoLabel: null },
      activeMirrors: [
        { operationId: "opM1", repoId: "repoB", status: "running" },
        { operationId: "opM2", repoId: "repoC", status: "queued" },
      ],
      statsRefreshing: ["repoA"],
    }))).toBe(5);
  });

  it("suppresses a standalone snapshot index whose repo has a running batch, counting the batch only", () => {
    expect(activeTaskCount(buildState({
      activeIndexBatches: [{ operationId: "opB", repoId: "repoA", itemsDone: 1, itemsTotal: 4, status: "running" }],
      activeSnapshotIndexes: [{ operationId: "opS", repoId: "repoA", snapshotId: "abc12345" }],
    }))).toBe(1);
  });

  it("suppresses a standalone snapshot index against a queued batch as well", () => {
    expect(activeTaskCount(buildState({
      activeIndexBatches: [{ operationId: "opB", repoId: "repoA", itemsDone: 0, itemsTotal: 0, status: "queued" }],
      activeSnapshotIndexes: [{ operationId: "opS", repoId: "repoA", snapshotId: "abc12345" }],
    }))).toBe(1);
  });

  it("keeps a standalone snapshot index whose repo has no batch", () => {
    expect(activeTaskCount(buildState({
      activeIndexBatches: [{ operationId: "opB", repoId: "repoB", itemsDone: 1, itemsTotal: 4, status: "running" }],
      activeSnapshotIndexes: [{ operationId: "opS", repoId: "repoA", snapshotId: "abc12345" }],
    }))).toBe(2);
  });
});

describe("standaloneSnapshotIndexes", () => {
  it("filters entries whose repoId matches any batch, running or queued", () => {
    const batches = [
      { operationId: "op1", repoId: "repoA", itemsDone: 0, itemsTotal: 0, status: "running" as const },
      { operationId: "op2", repoId: "repoB", itemsDone: 0, itemsTotal: 0, status: "queued" as const },
    ];
    const standalone = [
      { operationId: "opS1", repoId: "repoA", snapshotId: "aaaa1111" }, // suppressed (running batch)
      { operationId: "opS2", repoId: "repoB", snapshotId: "bbbb2222" }, // suppressed (queued batch)
      { operationId: "opS3", repoId: "repoC", snapshotId: "cccc3333" }, // kept
    ];
    expect(standaloneSnapshotIndexes(batches, standalone)).toEqual([
      { operationId: "opS3", repoId: "repoC", snapshotId: "cccc3333" },
    ]);
  });
});

describe("reduceRetentions", () => {
  const ev = (o: Partial<TaskEvent>) => taskEvent({ kind: "retention", targetId: "plan1", ...o });
  const started = () => reduceRetentions(new Map(), ev({ phase: "started" }));

  it("adds a run on started", () => {
    expect(started().get("op1")).toEqual({ operationId: "op1", planId: "plan1", repoId: "repoA" });
  });

  it.each(["finished", "failed", "cancelled"] as const)("removes the run on %s", (phase) => {
    expect(reduceRetentions(started(), ev({ phase })).size).toBe(0);
  });

  it("returns the same reference for a terminal event of an unknown run", () => {
    const state = started();
    expect(reduceRetentions(state, ev({ operationId: "other", phase: "finished" }))).toBe(state);
  });

  // A backup's own retention emits `forget`; it must never get a second row.
  it.each(["forget", "backup"] as const)("ignores %s events", (kind) => {
    const state = new Map();
    expect(reduceRetentions(state, ev({ kind, phase: "started" }))).toBe(state);
  });
});

describe("addRetentionOutcome", () => {
  const ev = (o: Partial<TaskEvent>) => taskEvent({ kind: "retention", targetId: "plan1", ...o });

  it("records success and failure by plan", () => {
    expect(addRetentionOutcome({}, ev({ phase: "finished" }))).toEqual({ plan1: { operationId: "op1", error: null } });
    expect(addRetentionOutcome({}, ev({ phase: "failed", error: "boom" }))).toEqual({ plan1: { operationId: "op1", error: "boom" } });
  });

  it("returns the same reference for anything else", () => {
    const prev = {};
    expect(addRetentionOutcome(prev, ev({ phase: "started" }))).toBe(prev);
    expect(addRetentionOutcome(prev, ev({ phase: "finished", targetId: undefined }))).toBe(prev);
    expect(addRetentionOutcome(prev, ev({ phase: "finished", kind: "forget" }))).toBe(prev);
  });
});

describe("retentionModalView", () => {
  const base = { starting: false, callResult: undefined, running: false, outcome: undefined, baselineOpId: null };

  it("is idle with nothing in flight", () => {
    expect(retentionModalView(base)).toEqual({ status: "idle" });
  });

  it("is running from this page's call or from the provider after a reopen", () => {
    expect(retentionModalView({ ...base, starting: true })).toEqual({ status: "running" });
    expect(retentionModalView({ ...base, running: true })).toEqual({ status: "running" });
  });

  it("is done when the call returns before the terminal event arrives", () => {
    expect(retentionModalView({ ...base, running: true, callResult: { error: null } })).toEqual({ status: "done" });
  });

  it("takes the result from the event when there was no call (reopened)", () => {
    expect(retentionModalView({ ...base, outcome: { operationId: "op2", error: null } })).toEqual({ status: "done" });
    expect(retentionModalView({ ...base, outcome: { operationId: "op2", error: "boom" } })).toEqual({ status: "failed", error: "boom" });
  });

  it("ignores the outcome of a run that ended before the dialog opened", () => {
    expect(retentionModalView({ ...base, outcome: { operationId: "op1", error: "old" }, baselineOpId: "op1" })).toEqual({ status: "idle" });
  });

  it("shows a failed call that never produced an event", () => {
    expect(retentionModalView({ ...base, callResult: { error: "boom" } })).toEqual({ status: "failed", error: "boom" });
  });
});
