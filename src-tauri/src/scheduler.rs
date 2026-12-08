//! The runner for the single backup lane (`backup_queue.rs`). It picks the next run — a queued
//! manual run, else the rest of the schedule already started, else the most overdue schedule —
//! and carries it through backup and retention before picking another.

use std::sync::atomic::Ordering;

use tauri::{AppHandle, Emitter, Manager};

use crate::backup_queue::{
    pending_ctx, BackupQueue, Ctx, Entry, RunControl, RunInfo, RunPhase, RunResult,
    RUN_FINISHED_EVENT,
};
use crate::commands::cache::{AppDb, BackupPlan, MasterKey};
use crate::commands::repo_locks::RepoLocks;
use crate::commands::schedule::next_fire_time;
use crate::commands::snapshot::{
    apply_retention, execute_backup, has_effective_retention, log_cancelled_before_start,
    log_retention_failure, log_schedule_failure, BackupOptions, RetentionWait,
};
use crate::tasks::{TaskKind, TaskOrigin};

const RETENTION_STOPPED_ERROR: &str = "Skipped because Stop was pressed";

// Seconds to sleep until the next wall-clock minute boundary (:00).
// Returns 60 when already exactly on a boundary so we never busy-spin.
fn secs_until_next_minute(now_secs: u64) -> u64 {
    60 - (now_secs % 60)
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn spawn(app: AppHandle) {
    // The minute tick only wakes the runner; the runner itself decides what is due.
    let tick_app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            let wait = secs_until_next_minute(now_secs().max(0) as u64);
            tokio::time::sleep(tokio::time::Duration::from_secs(wait)).await;
            let queue = tick_app.state::<BackupQueue>();
            queue.lock().clear_skips();
            queue.wake.notify_one();
        }
    });

    tauri::async_runtime::spawn(async move {
        loop {
            while let Some(entry) = next_run(&app) {
                let info = entry.info.clone();
                // Its own task per run: a panic must not take the only runner down with it.
                let result = tauri::async_runtime::spawn(run_job(app.clone(), entry))
                    .await
                    .unwrap_or_else(|_| RunResult::failed(&info, "The backup stopped unexpectedly"));
                let queue = app.state::<BackupQueue>();
                queue.lock().finish(result.covers_schedule());
                // Result first: the other order shows a run that is in neither the queue nor
                // the results for a moment.
                let _ = app.emit(RUN_FINISHED_EVENT, &result);
                queue.publish(&app);
            }
            app.state::<BackupQueue>().wake.notified().await;
        }
    });
}

fn next_run(app: &AppHandle) -> Option<Entry<Ctx>> {
    // Nothing new starts while locked.
    if app.state::<MasterKey>().get().is_err() {
        cancel_all_queued(app);
        return None;
    }
    let queue = app.state::<BackupQueue>();
    let mut next = queue.lock().start_next(now_secs());
    if next.is_none() {
        claim_due(app);
        next = queue.lock().start_next(now_secs());
    }
    if next.is_some() {
        queue.publish(app);
    }
    next
}

/// Moves the most overdue schedule's plans into the queue.
fn claim_due(app: &AppHandle) {
    let db = app.state::<AppDb>();
    let queue = app.state::<BackupQueue>();
    let now = now_secs();

    let Ok(due) = db.list_due_schedules(now) else { return };
    for sched in due {
        if queue.lock().is_skipped(&sched.id) {
            continue;
        }
        let Ok(plans) = db.get_plans_for_ids(&sched.plan_ids) else { continue };

        // Advanced up front, before the first plan starts, so Upcoming Tasks doesn't show a
        // stale past time for the whole run.
        //
        // A cron-parse failure deliberately still nulls next_run_at — list_due_schedules filters
        // on next_run_at IS NOT NULL, so keeping the past value would re-fire it forever. Both it
        // and a failed write are logged to backup_history so neither is silent.
        let next = match next_fire_time(&sched.cron_expr) {
            Ok(n) => Some(n),
            Err(e) => {
                log_schedule_failure(app, &db, &sched.name, &format!("invalid cron expression: {e}"));
                None
            }
        };
        if let Err(e) = db.record_schedule_run(&sched.id, now, next) {
            // Still due in the DB: without this the runner would re-claim it in a hot loop.
            queue.lock().skip(&sched.id);
            log_schedule_failure(app, &db, &sched.name, &format!("failed to record run: {e}"));
        }
        let _ = app.emit("schedules:changed", ());

        let due_at = sched.next_run_at.unwrap_or(now);
        let mut added = false;
        for plan in plans {
            let info = RunInfo::new(&plan, TaskOrigin::Scheduler, Some(sched.id.clone()));
            added |= queue.lock().push_scheduled(info, due_at, pending_ctx(app));
        }
        if added {
            return;
        }
    }
}

fn set_phase(app: &AppHandle, phase: RunPhase) {
    let queue = app.state::<BackupQueue>();
    queue.lock().set_phase(phase);
    queue.publish(app);
}

async fn run_job(app: AppHandle, entry: Entry<Ctx>) -> RunResult {
    let Entry { info, control, ctx } = entry;
    let db = app.state::<AppDb>();
    let master_key = app.state::<MasterKey>();
    let repo_locks = app.state::<RepoLocks>();

    // Read at start time so edits made while it waited apply.
    let plan = match db.get_plans_for_ids(std::slice::from_ref(&info.plan_id)) {
        Ok(mut plans) => plans.pop(),
        Err(e) => {
            ctx.failed(e.clone());
            return RunResult::failed(&info, &e);
        }
    };
    // Deleted while it waited.
    let Some(plan) = plan else {
        ctx.cancelled();
        return RunResult::cancelled(&info);
    };
    ctx.activate();

    let outcome = match execute_backup(
        &app,
        &db,
        &master_key,
        &control,
        &repo_locks,
        &plan.repo_id,
        Some(plan.id.as_str()),
        plan.paths.clone(),
        plan.tags.clone(),
        BackupOptions::from(&plan),
        ctx,
    )
    .await
    {
        Ok(o) => o,
        Err(_) if control.cancelled.load(Ordering::SeqCst) => return RunResult::cancelled(&info),
        Err(e) => return RunResult::failed(&info, &e),
    };

    // Retention follows a completed backup unless the backend flagged it skipped (a whole source
    // path was missing, or an append-only repo — see BackupOutcome::retention_skipped).
    let mut retention_error = None;
    if !outcome.retention_skipped && plan.retention.as_ref().is_some_and(has_effective_retention) {
        if control.cancelled.load(Ordering::SeqCst) {
            // Stop arrived after restic had finished: the snapshot is kept, but nothing may be
            // deleted after the user asked to stop.
            log_retention_failure(&app, &db, &plan.repo_id, Some(&plan.id), RETENTION_STOPPED_ERROR);
            retention_error = Some(RETENTION_STOPPED_ERROR.to_string());
        } else {
            set_phase(&app, RunPhase::Retention);
            // spawn_blocking: the wait for the repository and the `forget` can both take hours.
            let app_bg = app.clone();
            let origin = info.origin;
            retention_error = tauri::async_runtime::spawn_blocking(move || {
                run_retention(&app_bg, &plan, &control, origin)
            })
            .await
            .unwrap_or_else(|e| Some(e.to_string()));
        }
    }
    RunResult::completed(&info, outcome, retention_error)
}

/// Applies the plan's retention, returning the error (already logged) if it didn't happen.
fn run_retention(
    app: &AppHandle,
    plan: &BackupPlan,
    control: &RunControl,
    origin: TaskOrigin,
) -> Option<String> {
    let retention = plan.retention.as_ref()?;
    let db = app.state::<AppDb>();
    let on_wait = |waiting: bool| {
        set_phase(app, if waiting { RunPhase::WaitingForRepo } else { RunPhase::Retention })
    };
    let wait = RetentionWait { abort: &control.cancelled, on_wait: &on_wait };
    let error = apply_retention(
        app,
        &db,
        &app.state::<MasterKey>(),
        &app.state::<RepoLocks>(),
        &plan.repo_id,
        Some(&plan.id),
        &plan.tags,
        &plan.paths,
        retention,
        origin,
        TaskKind::Forget,
        Some(&wait),
    )
    .err()?;
    log_retention_failure(app, &db, &plan.repo_id, Some(&plan.id), &error);
    Some(error)
}

/// Cancels every waiting run (the running one finishes) and records each in the history, so a
/// lock or quit never drops a backup silently.
pub fn cancel_all_queued(app: &AppHandle) {
    // `try_state`: the exit hook can run for a process that quit before setup managed these.
    let (Some(queue), Some(db)) = (app.try_state::<BackupQueue>(), app.try_state::<AppDb>()) else {
        return;
    };
    let entries = queue.lock().drain();
    if entries.is_empty() {
        return;
    }
    for Entry { info, ctx, .. } in entries {
        ctx.cancelled();
        log_cancelled_before_start(app, &db, &info.repo_id, &info.plan_id);
        let _ = app.emit(RUN_FINISHED_EVENT, RunResult::cancelled(&info));
    }
    queue.publish(app);
}

#[cfg(test)]
mod tests {
    use super::secs_until_next_minute;

    #[test]
    fn secs_until_next_minute_at_boundary() {
        assert_eq!(secs_until_next_minute(0), 60);
        assert_eq!(secs_until_next_minute(120), 60);
    }

    #[test]
    fn secs_until_next_minute_mid_minute() {
        assert_eq!(secs_until_next_minute(1), 59);
        assert_eq!(secs_until_next_minute(59), 1);
        assert_eq!(secs_until_next_minute(150), 30);
    }
}
