//! The single backup lane (issue #60). Manual and scheduled backups share it, one run at a
//! time, each holding it through backup *and* retention. This module is the bookkeeping only —
//! `scheduler.rs` is the runner that drives it.
//!
//! Only manual runs and the plans of the one schedule already started live here. Every other
//! due schedule stays "due" in the database until the lane is free, so it survives a quit.
//!
//! `QueueState` is generic over the per-run task context so the ordering and merge rules can be
//! unit-tested without an `AppHandle`.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::commands::cache::BackupPlan;
use crate::commands::snapshot::BackupOutcome;
use crate::tasks::{new_operation_id, new_task_slot, OperationCtx, TaskKind, TaskOrigin, TaskSlot};

pub const QUEUE_EVENT: &str = "backup:queue";
pub const RUN_FINISHED_EVENT: &str = "backup:run-finished";

/// Cancel flag, child process and task slot of one run.
pub struct RunControl {
    pub child: Arc<Mutex<Option<std::process::Child>>>,
    pub cancelled: Arc<AtomicBool>,
    /// Identity of this run on the `task` bus — read by `cancel_backup` to emit `Cancelling`.
    pub current_task: TaskSlot,
}

impl RunControl {
    pub fn new() -> Self {
        Self {
            child: Arc::new(Mutex::new(None)),
            cancelled: Arc::new(AtomicBool::new(false)),
            current_task: new_task_slot(),
        }
    }
}

/// What a run is, without any secrets: the plan is re-read from the DB when the run starts.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunInfo {
    pub operation_id: String,
    pub plan_id: String,
    pub plan_name: String,
    pub repo_id: String,
    pub origin: TaskOrigin,
    pub schedule_id: Option<String>,
}

impl RunInfo {
    pub fn new(plan: &BackupPlan, origin: TaskOrigin, schedule_id: Option<String>) -> Self {
        Self {
            operation_id: new_operation_id(),
            plan_id: plan.id.clone(),
            plan_name: plan.name.clone(),
            repo_id: plan.repo_id.clone(),
            origin,
            schedule_id,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RunPhase {
    Backup,
    Retention,
    /// Retention is waiting for another operation to release the repository.
    WaitingForRepo,
}

pub struct Entry<C> {
    pub info: RunInfo,
    pub control: Arc<RunControl>,
    pub ctx: C,
}

struct Current {
    info: RunInfo,
    phase: RunPhase,
    started_at: i64,
    control: Arc<RunControl>,
}

pub enum Cancelled<C> {
    Queued(Entry<C>),
    Running(Arc<RunControl>),
    NotFound,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningView {
    #[serde(flatten)]
    pub info: RunInfo,
    pub phase: RunPhase,
    pub started_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedView {
    #[serde(flatten)]
    pub info: RunInfo,
    /// In the manual lane, i.e. ahead of every waiting scheduled run. `origin` can't say this: a
    /// scheduled run promoted by a manual click keeps `origin: scheduler`.
    pub priority: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueSnapshot {
    /// Lets the frontend drop a snapshot that arrives after a newer one.
    pub revision: u64,
    pub running: Option<RunningView>,
    pub queued: Vec<QueuedView>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RunStatus {
    Completed,
    Failed,
    Cancelled,
}

/// Emitted once for every run that leaves the queue, however it leaves.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunResult {
    pub operation_id: String,
    pub plan_id: String,
    pub status: RunStatus,
    pub outcome: Option<BackupOutcome>,
    pub error: Option<String>,
    pub retention_error: Option<String>,
}

impl RunResult {
    fn new(info: &RunInfo, status: RunStatus) -> Self {
        Self {
            operation_id: info.operation_id.clone(),
            plan_id: info.plan_id.clone(),
            status,
            outcome: None,
            error: None,
            retention_error: None,
        }
    }

    pub fn completed(info: &RunInfo, outcome: BackupOutcome, retention_error: Option<String>) -> Self {
        Self { outcome: Some(outcome), retention_error, ..Self::new(info, RunStatus::Completed) }
    }

    pub fn failed(info: &RunInfo, error: &str) -> Self {
        Self { error: Some(error.to_string()), ..Self::new(info, RunStatus::Failed) }
    }

    pub fn cancelled(info: &RunInfo) -> Self {
        Self::new(info, RunStatus::Cancelled)
    }

    /// Whether this run can stand in for a scheduled one. A snapshot that is missing a whole
    /// source path can't.
    pub fn covers_schedule(&self) -> bool {
        self.status == RunStatus::Completed
            && self.outcome.as_ref().is_some_and(|o| o.missing_source_count == 0)
    }
}

pub struct QueueState<C> {
    manual: VecDeque<Entry<C>>,
    scheduled: VecDeque<Entry<C>>,
    current: Option<Current>,
    /// plan id -> (when its last successful run *started*, which schedule ran it).
    covered: HashMap<String, (i64, Option<String>)>,
    /// Schedules whose run couldn't be recorded; not re-claimed until the next minute tick.
    skip_claim: HashSet<String>,
    revision: u64,
}

impl<C> QueueState<C> {
    pub fn new() -> Self {
        Self {
            manual: VecDeque::new(),
            scheduled: VecDeque::new(),
            current: None,
            covered: HashMap::new(),
            skip_claim: HashSet::new(),
            revision: 0,
        }
    }

    /// Queues a manual run, or returns the id of the run that already covers this plan: one
    /// still transferring, one already in the manual lane, or a waiting scheduled run (which is
    /// moved into the manual lane).
    pub fn enqueue_manual(
        &mut self,
        info: RunInfo,
        make: impl FnOnce(&RunInfo, &RunControl) -> C,
    ) -> String {
        if let Some(c) = &self.current {
            if c.info.plan_id == info.plan_id
                && c.phase == RunPhase::Backup
                && !c.control.cancelled.load(Ordering::SeqCst)
            {
                return c.info.operation_id.clone();
            }
        }
        if let Some(e) = self.manual.iter().find(|e| e.info.plan_id == info.plan_id) {
            return e.info.operation_id.clone();
        }
        self.revision += 1;
        if let Some(i) = self.scheduled.iter().position(|e| e.info.plan_id == info.plan_id) {
            if let Some(e) = self.scheduled.remove(i) {
                let id = e.info.operation_id.clone();
                self.manual.push_back(e);
                return id;
            }
        }
        let id = info.operation_id.clone();
        let control = Arc::new(RunControl::new());
        let ctx = make(&info, &control);
        self.manual.push_back(Entry { info, control, ctx });
        id
    }

    /// Queues one plan of a schedule that came due at `due_at`. Skipped when the plan is already
    /// waiting, or when a successful run from *another* source started since then — one that
    /// started earlier may have read files before they changed. A schedule that overran its own
    /// next firing still runs it.
    pub fn push_scheduled(
        &mut self,
        info: RunInfo,
        due_at: i64,
        make: impl FnOnce(&RunInfo, &RunControl) -> C,
    ) -> bool {
        let queued = self
            .manual
            .iter()
            .chain(&self.scheduled)
            .any(|e| e.info.plan_id == info.plan_id);
        let covered = self
            .covered
            .get(&info.plan_id)
            .is_some_and(|(at, schedule)| *at >= due_at && *schedule != info.schedule_id);
        if queued || covered {
            return false;
        }
        let control = Arc::new(RunControl::new());
        let ctx = make(&info, &control);
        self.scheduled.push_back(Entry { info, control, ctx });
        self.revision += 1;
        true
    }

    /// Pops the next run and marks it current under one lock, so a run is never in neither place.
    pub fn start_next(&mut self, now: i64) -> Option<Entry<C>> {
        if self.current.is_some() {
            return None;
        }
        let entry = self.manual.pop_front().or_else(|| self.scheduled.pop_front())?;
        self.current = Some(Current {
            info: entry.info.clone(),
            phase: RunPhase::Backup,
            started_at: now,
            control: Arc::clone(&entry.control),
        });
        self.revision += 1;
        Some(entry)
    }

    pub fn set_phase(&mut self, phase: RunPhase) {
        if let Some(c) = &mut self.current {
            c.phase = phase;
            self.revision += 1;
        }
    }

    pub fn finish(&mut self, succeeded: bool) {
        if let Some(c) = self.current.take() {
            if succeeded {
                self.covered.insert(c.info.plan_id, (c.started_at, c.info.schedule_id));
            }
            self.revision += 1;
        }
    }

    /// Removes a waiting run, or hands back the running one's control for the caller to kill.
    pub fn cancel(&mut self, operation_id: &str) -> Cancelled<C> {
        for queue in [&mut self.manual, &mut self.scheduled] {
            if let Some(i) = queue.iter().position(|e| e.info.operation_id == operation_id) {
                if let Some(entry) = queue.remove(i) {
                    self.revision += 1;
                    return Cancelled::Queued(entry);
                }
            }
        }
        match &self.current {
            Some(c) if c.info.operation_id == operation_id => {
                Cancelled::Running(Arc::clone(&c.control))
            }
            _ => Cancelled::NotFound,
        }
    }

    /// Empties both lanes. The running backup is left alone.
    pub fn drain(&mut self) -> Vec<Entry<C>> {
        if self.manual.is_empty() && self.scheduled.is_empty() {
            return Vec::new();
        }
        self.revision += 1;
        self.manual.drain(..).chain(self.scheduled.drain(..)).collect()
    }

    pub fn snapshot(&self) -> QueueSnapshot {
        let view = |priority: bool| {
            move |e: &Entry<C>| QueuedView { info: e.info.clone(), priority }
        };
        QueueSnapshot {
            revision: self.revision,
            running: self.current.as_ref().map(|c| RunningView {
                info: c.info.clone(),
                phase: c.phase,
                started_at: c.started_at,
            }),
            queued: self
                .manual
                .iter()
                .map(view(true))
                .chain(self.scheduled.iter().map(view(false)))
                .collect(),
        }
    }

    pub fn skip(&mut self, schedule_id: &str) {
        self.skip_claim.insert(schedule_id.to_string());
    }

    pub fn is_skipped(&self, schedule_id: &str) -> bool {
        self.skip_claim.contains(schedule_id)
    }

    pub fn clear_skips(&mut self) {
        self.skip_claim.clear();
    }
}

pub type Ctx = OperationCtx<AppHandle>;

/// Managed Tauri state.
pub struct BackupQueue {
    state: Mutex<QueueState<Ctx>>,
    /// Wakes the runner. `notify_one` stores a permit, so a wake sent mid-run isn't lost.
    pub wake: tokio::sync::Notify,
}

impl BackupQueue {
    pub fn new() -> Self {
        Self { state: Mutex::new(QueueState::new()), wake: tokio::sync::Notify::new() }
    }

    pub fn lock(&self) -> MutexGuard<'_, QueueState<Ctx>> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn publish(&self, app: &AppHandle) {
        let snapshot = self.lock().snapshot();
        let _ = app.emit(QUEUE_EVENT, snapshot);
    }
}

/// Builds a waiting run's `task` context, which emits `pending`.
pub fn pending_ctx(app: &AppHandle) -> impl FnOnce(&RunInfo, &RunControl) -> Ctx {
    let app = app.clone();
    move |info, control| {
        OperationCtx::new_pending_with_id(
            app,
            TaskKind::Backup,
            info.repo_id.clone(),
            Some(info.plan_id.clone()),
            info.origin,
            Some(Arc::clone(&control.current_task)),
            info.operation_id.clone(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info(plan: &str, id: &str, schedule: Option<&str>) -> RunInfo {
        RunInfo {
            operation_id: id.into(),
            plan_id: plan.into(),
            plan_name: plan.into(),
            repo_id: "repo".into(),
            origin: if schedule.is_some() { TaskOrigin::Scheduler } else { TaskOrigin::Manual },
            schedule_id: schedule.map(str::to_string),
        }
    }

    fn manual(q: &mut QueueState<()>, plan: &str, id: &str) -> String {
        q.enqueue_manual(info(plan, id, None), |_, _| ())
    }

    fn scheduled(q: &mut QueueState<()>, plan: &str, id: &str, schedule: &str, due: i64) -> bool {
        q.push_scheduled(info(plan, id, Some(schedule)), due, |_, _| ())
    }

    fn next_plan(q: &mut QueueState<()>) -> Option<String> {
        let plan = q.start_next(0).map(|e| e.info.plan_id);
        q.finish(false);
        plan
    }

    #[test]
    fn manual_runs_go_first_in_click_order() {
        let mut q = QueueState::new();
        scheduled(&mut q, "s1", "1", "a", 0);
        scheduled(&mut q, "s2", "2", "a", 0);
        manual(&mut q, "m1", "3");
        manual(&mut q, "m2", "4");
        let order: Vec<_> = std::iter::from_fn(|| next_plan(&mut q)).collect();
        assert_eq!(order, ["m1", "m2", "s1", "s2"]);
    }

    #[test]
    fn nothing_starts_while_a_run_is_current() {
        let mut q = QueueState::new();
        manual(&mut q, "a", "1");
        manual(&mut q, "b", "2");
        assert!(q.start_next(0).is_some());
        assert!(q.start_next(0).is_none());
    }

    #[test]
    fn repeat_manual_run_joins_queued_and_transferring_runs() {
        let mut q = QueueState::new();
        assert_eq!(manual(&mut q, "a", "1"), "1");
        assert_eq!(manual(&mut q, "a", "2"), "1");
        q.start_next(0);
        assert_eq!(manual(&mut q, "a", "3"), "1");
        assert!(q.snapshot().queued.is_empty());
    }

    #[test]
    fn manual_run_during_retention_or_after_stop_queues_again() {
        let mut q = QueueState::new();
        manual(&mut q, "a", "1");
        q.start_next(0);
        q.set_phase(RunPhase::Retention);
        assert_eq!(manual(&mut q, "a", "2"), "2");

        let mut q = QueueState::new();
        manual(&mut q, "a", "1");
        let entry = q.start_next(0).unwrap();
        entry.control.cancelled.store(true, Ordering::SeqCst);
        assert_eq!(manual(&mut q, "a", "2"), "2");
    }

    #[test]
    fn manual_run_promotes_a_waiting_scheduled_run() {
        let mut q = QueueState::new();
        scheduled(&mut q, "x", "1", "a", 0);
        scheduled(&mut q, "y", "2", "a", 0);
        assert!(!q.snapshot().queued[1].priority);

        assert_eq!(manual(&mut q, "y", "3"), "2");
        let queued = q.snapshot().queued;
        assert_eq!(queued[0].info.plan_id, "y");
        assert!(queued[0].priority);
        assert_eq!(queued[0].info.origin, TaskOrigin::Scheduler);
        assert_eq!(queued.len(), 2);
    }

    #[test]
    fn a_manual_success_started_since_the_due_time_covers_the_schedule() {
        let mut q = QueueState::new();
        manual(&mut q, "a", "1");
        q.start_next(150);
        q.finish(true);
        assert!(!scheduled(&mut q, "a", "2", "s", 100));
        // Due after that run started, even if it was still going: not covered.
        assert!(scheduled(&mut q, "a", "3", "s", 200));
    }

    #[test]
    fn only_a_run_with_every_source_present_covers_a_schedule() {
        let run = info("a", "1", None);
        let outcome = |missing: u64| BackupOutcome {
            snapshot_id: Some("s".into()),
            warning_count: missing,
            missing_source_count: missing,
            warnings: Vec::new(),
            retention_skipped: missing > 0,
            retention_skipped_reason: None,
            summary_line: String::new(),
        };
        assert!(RunResult::completed(&run, outcome(0), None).covers_schedule());
        assert!(!RunResult::completed(&run, outcome(1), None).covers_schedule());
        assert!(!RunResult::failed(&run, "x").covers_schedule());
        assert!(!RunResult::cancelled(&run).covers_schedule());
    }

    #[test]
    fn a_failed_run_covers_nothing() {
        let mut q = QueueState::new();
        manual(&mut q, "a", "1");
        q.start_next(150);
        q.finish(false);
        assert!(scheduled(&mut q, "a", "2", "s", 100));
    }

    #[test]
    fn a_schedule_that_overran_itself_still_runs_its_next_firing() {
        let mut q = QueueState::new();
        scheduled(&mut q, "a", "1", "s", 100);
        // Held in the queue until after the schedule's next firing at 400.
        q.start_next(450);
        q.finish(true);
        assert!(scheduled(&mut q, "a", "2", "s", 400));
        q.drain();
        assert!(!scheduled(&mut q, "a", "3", "other", 400));
    }

    #[test]
    fn cancel_removes_a_waiting_run_and_hands_back_a_running_one() {
        let mut q = QueueState::new();
        manual(&mut q, "a", "1");
        manual(&mut q, "b", "2");
        q.start_next(0);
        assert!(matches!(q.cancel("2"), Cancelled::Queued(_)));
        assert!(matches!(q.cancel("1"), Cancelled::Running(_)));
        assert!(matches!(q.cancel("nope"), Cancelled::NotFound));
        assert!(q.snapshot().queued.is_empty());
        assert!(q.snapshot().running.is_some());
    }

    #[test]
    fn drain_empties_both_lanes_but_keeps_the_running_backup() {
        let mut q = QueueState::new();
        manual(&mut q, "a", "1");
        q.start_next(0);
        manual(&mut q, "b", "2");
        scheduled(&mut q, "c", "3", "s", 0);
        assert_eq!(q.drain().len(), 2);
        assert!(q.snapshot().running.is_some());

        let revision = q.snapshot().revision;
        assert!(q.drain().is_empty());
        assert_eq!(q.snapshot().revision, revision);
    }

    #[test]
    fn every_change_raises_the_revision() {
        let mut q = QueueState::new();
        let mut last = q.snapshot().revision;
        let mut step = |q: &QueueState<()>| {
            let now = q.snapshot().revision;
            assert!(now > last);
            last = now;
        };
        manual(&mut q, "a", "1");
        step(&q);
        q.start_next(0);
        step(&q);
        q.set_phase(RunPhase::Retention);
        step(&q);
        q.finish(true);
        step(&q);
    }
}
