//! The app's restic command builders and parsers, run against a **real** restic binary.
//!
//! Unit tests pin which arguments we build; these pin what restic *does* with them, which is
//! the only way to catch a change that deletes the wrong snapshots while every argument test
//! still passes. CI runs them on the minimum supported restic and the latest one.
//!
//! Ignored by default. To run: `cargo test restic_live -- --ignored`
//! (`RESTIC=/path/to/restic` picks a binary; otherwise `restic` on `PATH`).

use crate::commands::cache::{AppDb, BackupPlan, ExcludeFile, FullRepository, RetentionPolicy};
use crate::commands::purge::build_scope_args;
use crate::commands::repo::{
    is_lock_error, one_shot_command, parse_raw_data_size, parse_stats_json,
};
use crate::commands::snapshot::{
    build_backup_args, build_forget_args, build_retention_args, classify_backup_exit,
    completed_outcome, parse_diff_output_capped, summary_snapshot_id, BackupExit, BackupOptions,
    DiffChange, Snapshot,
};
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicU32, Ordering};

struct Fixture {
    dir: PathBuf,
    repo: FullRepository,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

impl Fixture {
    fn new() -> Self {
        Self::with_password("pw")
    }

    fn with_password(password: &str) -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("resty-live-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let repo = FullRepository {
            path: dir.join("repo").to_string_lossy().into_owned(),
            password: password.into(),
            read_only: false,
            insecure_tls: false,
            append_only: false,
            credentials: vec![],
        };
        let fixture = Fixture { dir, repo };
        fixture.ok(&["init"]);
        fixture
    }

    /// Writes a file below the fixture directory and returns its full path.
    fn write(&self, relative: &str, contents: &str) -> String {
        let path = self.dir.join(relative);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, contents).unwrap();
        path.to_string_lossy().into_owned()
    }

    fn path(&self, relative: &str) -> String {
        self.dir.join(relative).to_string_lossy().into_owned()
    }

    /// The app's own one-shot command, isolated from the developer's restic environment.
    fn command(&self, args: &[String]) -> Command {
        let restic = std::env::var("RESTIC").unwrap_or_else(|_| "restic".into());
        let args = args.iter().map(String::as_str).collect();
        let mut cmd = one_shot_command(&self.repo, args, &restic);
        for var in [
            "RESTIC_REPOSITORY_FILE",
            "RESTIC_PASSWORD_FILE",
            "RESTIC_PASSWORD_COMMAND",
            "RESTIC_HOST",
        ] {
            cmd.env_remove(var);
        }
        if self.repo.password.is_empty() {
            cmd.env_remove("RESTIC_PASSWORD");
        }
        cmd.env("RESTIC_CACHE_DIR", self.dir.join("cache"));
        cmd
    }

    fn output(&self, args: &[String]) -> Output {
        self.command(args)
            .output()
            .expect("restic must be installed (or set RESTIC)")
    }

    fn run(&self, args: &[String]) -> String {
        let out = self.output(args);
        assert!(
            out.status.success(),
            "restic {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    fn ok(&self, args: &[&str]) -> String {
        self.run(&strings(args))
    }

    /// Backs up through `build_backup_args` and returns the new snapshot's id.
    fn backup(&self, tags: &[&str], paths: &[&str]) -> String {
        let args = build_backup_args(&strings(tags), &strings(paths), &no_options());
        snapshot_id(&self.run(&args))
    }

    /// Lists through the app's real parser and cache, oldest first.
    fn snapshots(&self) -> Vec<Snapshot> {
        let json = self.ok(&["snapshots", "--json"]);
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        AppDb::init_schema(&conn).unwrap();
        let db = AppDb::new(conn, PathBuf::new());
        db.set_snapshots("repo", &json).unwrap();
        db.get_snapshots_vec("repo").unwrap()
    }

    fn ids(&self) -> Vec<String> {
        sorted(self.snapshots().into_iter().map(|s| s.id).collect())
    }

    fn retain(&self, tags: &[&str], paths: &[&str], policy: serde_json::Value) {
        let policy: RetentionPolicy = serde_json::from_value(policy).unwrap();
        self.run(&build_retention_args(
            &strings(tags),
            &strings(paths),
            &policy,
            true,
        ));
    }

    /// Paths of every entry in a snapshot.
    fn files_in(&self, id: &str) -> Vec<String> {
        self.ok(&["ls", id])
            .lines()
            .map(str::to_string)
            .collect()
    }
}

fn strings(values: &[&str]) -> Vec<String> {
    values.iter().map(|v| v.to_string()).collect()
}

fn sorted(mut values: Vec<String>) -> Vec<String> {
    values.sort();
    values
}

fn no_options() -> BackupOptions {
    serde_json::from_value(serde_json::json!({})).unwrap()
}

fn summary_line(stdout: &str) -> Option<&str> {
    stdout
        .lines()
        .find(|line| line.contains("\"message_type\":\"summary\""))
}

fn snapshot_id(stdout: &str) -> String {
    summary_snapshot_id(summary_line(stdout)).expect("backup summary carries a snapshot id")
}

/// `restic ls` spells full paths differently per platform, so match on the tail.
fn has_file(files: &[String], tail: &str) -> bool {
    files.iter().any(|f| f.ends_with(tail))
}

#[test]
#[ignore = "needs a real restic binary"]
fn retention_only_removes_the_plans_own_snapshots() {
    let f = Fixture::new();
    let src = f.path("src");
    f.write("src/a", "a");
    let mine: Vec<String> = (0..4).map(|_| f.backup(&["mine"], &[&src])).collect();
    // Two of each, so a forget that lost its filter would thin these groups as well.
    let other = [f.backup(&["other"], &[&src]), f.backup(&["other"], &[&src])];
    let untagged = [f.backup(&[], &[&src]), f.backup(&[], &[&src])];

    f.retain(&["mine"], &[&src], serde_json::json!({ "keepLast": 1 }));

    let mut expected = vec![mine[3].clone()];
    expected.extend(other);
    expected.extend(untagged);
    assert_eq!(f.ids(), sorted(expected));
}

#[test]
#[ignore = "needs a real restic binary"]
fn retention_with_several_tags_needs_all_of_them() {
    let f = Fixture::new();
    let src = f.path("src");
    f.write("src/a", "a");
    let one_tag = [f.backup(&["a"], &[&src]), f.backup(&["a"], &[&src])];
    let _old = f.backup(&["a", "b"], &[&src]);
    let new = f.backup(&["a", "b"], &[&src]);

    f.retain(&["a", "b"], &[&src], serde_json::json!({ "keepLast": 1 }));

    let expected = vec![one_tag[0].clone(), one_tag[1].clone(), new];
    assert_eq!(f.ids(), sorted(expected));
}

#[test]
#[ignore = "needs a real restic binary"]
fn retention_without_tags_is_scoped_to_the_source_paths() {
    let f = Fixture::new();
    let (one, two) = (f.path("one"), f.path("two"));
    f.write("one/a", "a");
    f.write("two/b", "b");
    let _old = f.backup(&[], &[&one]);
    let elsewhere = [f.backup(&[], &[&two]), f.backup(&[], &[&two])];
    let new = f.backup(&[], &[&one]);

    // A blank tag must fall back to the paths, not become `--tag ""` (untagged snapshots).
    f.retain(&["  "], &[&one], serde_json::json!({ "keepLast": 1 }));

    let expected = vec![elsewhere[0].clone(), elsewhere[1].clone(), new];
    assert_eq!(f.ids(), sorted(expected));
}

/// restic stores `/x` for a source given as `/x/` but matches `--path` exactly (issue #67).
#[test]
#[ignore = "needs a real restic binary"]
fn a_source_with_a_trailing_slash_still_finds_its_snapshots() {
    let f = Fixture::new();
    f.write("src/a", "a");
    f.write("other/b", "b");
    let src = format!("{}/", f.path("src"));
    let _old = f.backup(&[], &[&src]);
    let new = f.backup(&[], &[&src]);
    let elsewhere = f.backup(&[], &[&f.path("other")]);

    let plan: BackupPlan = serde_json::from_value(serde_json::json!({
        "id": "p", "name": "n", "repoId": "r", "paths": [&src], "tags": [], "excludes": []
    }))
    .unwrap();
    let mut args = strings(&["snapshots", "--json"]);
    args.extend(build_scope_args(&plan).unwrap());
    let listed: Vec<serde_json::Value> = serde_json::from_str(&f.run(&args)).unwrap();
    assert_eq!(listed.len(), 2, "purge scope");

    f.retain(&[], &[&src], serde_json::json!({ "keepLast": 1 }));
    assert_eq!(f.ids(), sorted(vec![new, elsewhere]), "retention scope");
}

#[test]
#[ignore = "needs a real restic binary"]
fn retention_keep_tags_exempt_a_snapshot() {
    let f = Fixture::new();
    let src = f.path("src");
    f.write("src/a", "a");
    let protected = f.backup(&["mine", "pinned"], &[&src]);
    let _old = f.backup(&["mine"], &[&src]);
    let new = f.backup(&["mine"], &[&src]);

    f.retain(
        &["mine"],
        &[&src],
        serde_json::json!({ "keepLast": 1, "keepTags": ["pinned"] }),
    );

    assert_eq!(f.ids(), sorted(vec![protected, new]));
}

#[test]
#[ignore = "needs a real restic binary"]
fn delete_removes_exactly_the_given_snapshots() {
    let f = Fixture::new();
    let src = f.path("src");
    f.write("src/a", "a");
    let ids: Vec<String> = (0..4).map(|_| f.backup(&[], &[&src])).collect();

    f.run(&build_forget_args(&[ids[0].clone(), ids[2].clone()], true));

    assert_eq!(f.ids(), sorted(vec![ids[1].clone(), ids[3].clone()]));
}

#[test]
#[ignore = "needs a real restic binary"]
fn delete_with_an_unknown_id_never_removes_an_unlisted_snapshot() {
    let f = Fixture::new();
    let src = f.path("src");
    f.write("src/a", "a");
    let named = f.backup(&[], &[&src]);
    let unlisted = f.backup(&[], &[&src]);

    // restic 0.17 skips the unknown id and deletes `named`; newer releases delete nothing.
    f.output(&build_forget_args(&[named, "0".repeat(64)], false));

    assert!(f.ids().contains(&unlisted));
}

#[test]
#[ignore = "needs a real restic binary"]
fn backup_applies_excludes_and_list_files() {
    let f = Fixture::new();
    f.write("src/keep.txt", "k");
    f.write("src/skip.log", "s");
    f.write("src/skip.tmp", "s");
    f.write("src/marked/.nobackup", "");
    f.write("src/marked/inside", "i");
    f.write("listed/from-list.txt", "l");
    let exclude_file = f.write("excludes.txt", "*.tmp\n");
    let list_file = f.write("sources.txt", &format!("{}\n", f.path("listed")));
    let mut opts = no_options();
    opts.excludes = strings(&["*.log", "# a comment", "  "]);
    opts.exclude_if_present = strings(&[".nobackup"]);
    opts.exclude_files = vec![ExcludeFile {
        path: exclude_file,
        ignore_case: false,
    }];
    opts.files_from = vec![list_file];

    let id = snapshot_id(&f.run(&build_backup_args(&[], &[f.path("src")], &opts)));
    let files = f.files_in(&id);

    assert!(has_file(&files, "/src/keep.txt"), "{files:?}");
    assert!(has_file(&files, "/listed/from-list.txt"), "{files:?}");
    for excluded in ["skip.log", "skip.tmp", "marked/inside"] {
        assert!(!has_file(&files, excluded), "{excluded} in {files:?}");
    }
}

#[cfg(unix)]
#[test]
#[ignore = "needs a real restic binary"]
fn a_source_path_that_looks_like_a_flag_runs_nothing() {
    let f = Fixture::new();
    f.write("src/a", "a");
    let marker = f.path("ran");
    let hostile = format!("--password-command=touch '{marker}'");

    let _ = f.output(&build_backup_args(&[], &[hostile, f.path("src")], &no_options()));

    assert!(!Path::new(&marker).exists(), "restic ran a command taken from a source path");
}

#[test]
#[ignore = "needs a real restic binary"]
fn diff_marks_only_a_deleted_folder_as_removed() {
    let f = Fixture::new();
    let old = f.write("src/kept/old.txt", "old");
    f.write("src/kept/stays.txt", "stays");
    f.write("src/gone/x.txt", "x");
    let src = f.path("src");
    let a = f.backup(&[], &[&src]);
    std::fs::remove_file(old).unwrap();
    std::fs::remove_dir_all(f.path("src/gone")).unwrap();
    let b = f.backup(&[], &[&src]);

    let stdout = f.ok(&["diff", &a, &b]);
    // Paths are as the snapshot stores them, so take the source folder from restic's own line.
    let line = stdout.lines().find_map(|l| l.strip_suffix("/kept/old.txt")).unwrap();
    let root = line.split_once(char::is_whitespace).unwrap().1.trim();
    let listing = parse_diff_output_capped(&stdout, usize::MAX).listing(root, 0, 100);
    let change = |name: &str| listing.children.iter().find(|n| n.name == name).map(|n| n.change);
    assert_eq!(change("gone"), Some(DiffChange::Removed));
    assert_eq!(change("kept"), Some(DiffChange::Modified));
}

#[test]
#[ignore = "needs a real restic binary"]
fn backup_with_a_missing_source_still_saves_a_snapshot() {
    let f = Fixture::new();
    f.write("src/a", "a");
    // A missing source rather than a chmod-000 file: CI containers often run as root.
    let paths = [f.path("src"), f.path("gone")];

    let out = f.output(&build_backup_args(&[], &paths, &no_options()));
    let stdout = String::from_utf8_lossy(&out.stdout);
    let id = summary_snapshot_id(summary_line(&stdout));

    // restic before 0.19 exits 0 here and later releases exit 3; the app must not care.
    let exit = classify_backup_exit(out.status.code(), id.is_some());
    assert!(
        !matches!(exit, BackupExit::Failure { .. }),
        "exit {:?}: {}",
        out.status.code(),
        String::from_utf8_lossy(&out.stderr)
    );
    let outcome = completed_outcome(
        &exit,
        id.clone(),
        String::new(),
        &paths,
        &[],
        Default::default(),
        false,
    );
    assert_eq!(outcome.missing_source_count, 1);
    assert!(outcome.retention_skipped);
    assert_eq!(f.ids(), vec![id.unwrap()]);
}

#[test]
#[ignore = "needs a real restic binary"]
fn listing_and_stats_output_still_parse() {
    let f = Fixture::new();
    f.write("src/a", "hello");
    let id = f.backup(&["t"], &[&f.path("src")]);

    let snapshots = f.snapshots();
    assert_eq!(snapshots.len(), 1);
    assert_eq!(snapshots[0].id, id);
    assert_eq!(snapshots[0].tags, Some(strings(&["t"])));
    assert_eq!(snapshots[0].size, Some(5));

    let stats = parse_stats_json(&f.ok(&["stats", "--json"])).unwrap();
    assert_eq!((stats.total_size, stats.snapshots_count), (5, 1));
    let raw = parse_raw_data_size(&f.ok(&["stats", "--mode", "raw-data", "--json"])).unwrap();
    assert!(raw > 0);
}

#[test]
#[ignore = "needs a real restic binary"]
fn a_held_lock_is_still_recognised() {
    let f = Fixture::new();
    f.write("src/a", "a");
    let id = f.backup(&[], &[&f.path("src")]);

    // `backup --stdin` holds a lock for as long as its input stays open.
    let mut holder = f
        .command(&strings(&["backup", "--stdin"]))
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let locks = Path::new(&f.repo.path).join("locks");
    for _ in 0..600 {
        if std::fs::read_dir(&locks).unwrap().next().is_some() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }

    let out = f.output(&build_forget_args(&[id], false));
    let _ = holder.kill();
    let _ = holder.wait();

    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(!out.status.success());
    assert!(is_lock_error(&stderr), "{stderr}");
}

#[test]
#[ignore = "needs a real restic binary"]
fn a_read_only_repo_is_read_without_writing_a_lock() {
    let mut f = Fixture::new();
    // With `locks` replaced by a file, anything that tries to lock fails (even as root).
    let locks = Path::new(&f.repo.path).join("locks");
    std::fs::remove_dir_all(&locks).unwrap();
    std::fs::write(&locks, "").unwrap();
    // Some restic versions retry instead of failing, so this control gets a deadline.
    let mut locking = f
        .command(&strings(&["snapshots", "--json"]))
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    std::thread::sleep(std::time::Duration::from_secs(5));
    let finished = locking.try_wait().unwrap();
    let _ = locking.kill();
    let _ = locking.wait();
    assert!(!finished.is_some_and(|status| status.success()));

    f.repo.read_only = true;

    assert!(f.snapshots().is_empty());
}

#[test]
#[ignore = "needs a real restic binary"]
fn a_repo_with_an_empty_password_works() {
    let f = Fixture::with_password("");
    f.write("src/a", "a");

    let id = f.backup(&[], &[&f.path("src")]);

    assert_eq!(f.ids(), vec![id]);
}
