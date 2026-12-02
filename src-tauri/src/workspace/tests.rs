use super::*;
use std::{
    process::{Child, Command, Stdio},
    thread,
};

fn edit(workspace: &mut Workspace, name: &str) {
    let item = Uuid::new_v4();
    let root = Uuid::new_v4();
    let now = Utc::now().to_rfc3339();
    let revision = workspace.session().unwrap().revision;
    workspace
        .save(
            content::Content {
                items: vec![content::Item {
                    id: item,
                    parent_id: None,
                    root_id: Some(root),
                    kind: "tree".into(),
                    name: name.into(),
                    order: 0,
                    created_at: now.clone(),
                    updated_at: now.clone(),
                }],
                nodes: vec![content::Node {
                    id: root,
                    tree_id: item,
                    parent_id: None,
                    name: name.into(),
                    description: "公式 $a^2$\n第二行".into(),
                    tags: vec!["标签".into()],
                    order: 0,
                    created_at: now.clone(),
                    updated_at: now,
                }],
            },
            &revision,
        )
        .unwrap();
    workspace
        .preferences("theme", json!({ "name": name }))
        .unwrap();
    workspace
        .preferences("settings", json!({ "layout": name }))
        .unwrap();
    workspace
        .preferences("view", json!({ "scroll": name }))
        .unwrap();
}

fn compare(root: &Path, backup: &Path) {
    for file in FILES {
        assert_eq!(
            checksum(&root.join(file)).unwrap(),
            checksum(&backup.join(file)).unwrap(),
            "{file}"
        );
    }
}

fn kill_at(root: &Path, source: &Path, ready: &Path, mode: &str, point: &str) {
    struct Worker(Child);
    impl Drop for Worker {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    let mut worker = Worker(
        Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "workspace::tests::recovery_worker",
                "--nocapture",
            ])
            .env("KNOWATLAS_TEST_ROOT", root)
            .env("KNOWATLAS_TEST_SOURCE", source)
            .env("KNOWATLAS_TEST_SIGNAL", ready)
            .env("KNOWATLAS_TEST_MODE", mode)
            .env("KNOWATLAS_TEST_CUT", point)
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let deadline = Instant::now() + Duration::from_secs(20);
    while !ready.is_file() && Instant::now() < deadline {
        assert!(
            worker.0.try_wait().unwrap().is_none(),
            "worker exited before reaching {point}"
        );
        thread::sleep(Duration::from_millis(10));
    }
    assert!(ready.is_file(), "did not reach {point}");
    assert!(
        root_lock(root).is_err(),
        "a second instance acquired the same lock"
    );
    assert!(
        root_lock(&root.join(".")).is_err(),
        "an alias bypassed the original lock"
    );
    worker.0.kill().unwrap();
    worker.0.wait().unwrap();
    fs::remove_file(ready).unwrap();
}

#[test]
fn recovery_worker() {
    let Some(root) = std::env::var_os("KNOWATLAS_TEST_ROOT").map(PathBuf::from) else {
        return;
    };
    let source = PathBuf::from(std::env::var_os("KNOWATLAS_TEST_SOURCE").unwrap());
    let signal = PathBuf::from(std::env::var_os("KNOWATLAS_TEST_SIGNAL").unwrap());
    let mode = std::env::var("KNOWATLAS_TEST_MODE").unwrap();
    let cut = std::env::var("KNOWATLAS_TEST_CUT").unwrap();
    let signal_and_wait = |point: &str| {
        if point == cut {
            atomic_file(&signal, b"ready", false).unwrap();
            thread::sleep(Duration::from_secs(60));
        }
    };

    if mode == "rollback" {
        let (root, _lock) = root_lock(&root).unwrap();
        settle_steps(&root, signal_and_wait).unwrap();
        return;
    }
    let manifest = verify_snapshot(&source).unwrap();
    let (root, _lock, old) = if mode == "standalone" {
        let (root, lock) = root_lock(&root).unwrap();
        require_empty(&root).unwrap();
        (root, lock, None)
    } else {
        let workspace = Workspace::open(root).unwrap();
        let (_, old) = workspace.snapshot("protected").unwrap();
        let Workspace {
            root, _lock, conn, ..
        } = workspace;
        drop(conn);
        (root, _lock, Some(old))
    };
    let (stage_id, stage) = prepare_stage(&root).unwrap();
    copy_managed(&source, &stage).unwrap();
    write_json(&stage.join(MANIFEST), &manifest).unwrap();
    publish_steps(&root, stage_id, manifest, old, signal_and_wait).unwrap();
}

#[test]
fn process_exit_at_each_restore_boundary() {
    for mode in ["inplace", "standalone"] {
        for point in [
            "before-prepared",
            "database-replaced",
            "before-committed",
            "after-committed",
        ] {
            let base = tempfile::tempdir().unwrap();
            let original = base.path().join("original");
            let target = base.path().join("target");
            fs::create_dir_all(&original).unwrap();
            fs::create_dir_all(&target).unwrap();
            let mut ws = Workspace::create(original.clone(), "恢复测试").unwrap();
            edit(&mut ws, "备份版本");
            let (snapshot, _) = ws.snapshot("manual").unwrap();
            edit(&mut ws, "当前版本");
            let (old, _) = ws.snapshot("manual").unwrap();
            let workdir = if mode == "standalone" {
                &target
            } else {
                &original
            };
            if mode == "inplace" {
                fs::write(workdir.join("user.txt"), b"preserve").unwrap();
            }
            drop(ws);

            let ready = base.path().join("ready");
            kill_at(workdir, &snapshot, &ready, mode, point);
            if point == "database-replaced" {
                kill_at(workdir, &snapshot, &ready, "rollback", "rollback-database");
            }
            if point == "after-committed" || mode == "inplace" {
                let reopened = Workspace::open(workdir.to_owned()).unwrap();
                let expected = if point == "after-committed" {
                    &snapshot
                } else {
                    &old
                };
                compare(workdir, expected);
                assert_eq!(reopened.session_for_test(), identity(expected).unwrap().id);
            } else {
                assert!(
                    Workspace::open(target.clone()).is_err(),
                    "interrupted copy became visible"
                );
                assert!(!target.join(IDENTITY).exists());
                Workspace::standalone(target.clone(), snapshot.clone()).unwrap();
                compare(&target, &snapshot);
            }
            if mode == "inplace" {
                assert_eq!(fs::read(workdir.join("user.txt")).unwrap(), b"preserve");
            }
            assert!(verify_snapshot(&snapshot).is_ok());
            assert!(verify_snapshot(&old).is_ok());
        }
    }
}

impl Workspace {
    fn session_for_test(&self) -> Uuid {
        self.identity.id
    }
}

#[test]
fn snapshots_track_revisions_and_never_accept_other_workspaces() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let mut workspace = Workspace::create(a.path().into(), "甲").unwrap();
    let mut unrelated = Workspace::create(b.path().into(), "乙").unwrap();
    assert!(workspace.auto().unwrap().is_null());
    edit(&mut workspace, "修订 A");
    let first = workspace.session().unwrap().revision;
    assert!(workspace.auto().unwrap().is_string());
    edit(&mut workspace, "修订 B");
    let second = workspace.session().unwrap().revision;
    assert_ne!(first, second);
    assert!(workspace.auto().unwrap().is_null());
    let (external, _) = unrelated.snapshot("manual").unwrap();
    assert!(workspace.restore(external).is_err());
    assert_eq!(workspace.session().unwrap().revision, second);
    edit(&mut unrelated, "其他数据");

    drop(workspace);
    let mut reopened = Workspace::open(a.path().into()).unwrap();
    assert!(reopened.auto().unwrap().is_string());
    assert!(auto_covered(&reopened.root, reopened.identity.id, &second).unwrap());
    let stale = reopened.session().unwrap().content;
    assert!(reopened.save(stale, &first).is_err());
    assert_eq!(reopened.session().unwrap().revision, second);
}

#[test]
fn validates_database_changes_before_commit() {
    let a = tempfile::tempdir().unwrap();
    let mut workspace = Workspace::create(a.path().into(), "原子性").unwrap();
    edit(&mut workspace, "有效");
    let before = workspace.session().unwrap();
    let mut invalid = before.content.clone();
    invalid.nodes[0].parent_id = Some(invalid.nodes[0].id);
    assert!(workspace.save(invalid, &before.revision).is_err());
    assert_eq!(workspace.session().unwrap().revision, before.revision);
    assert_eq!(
        workspace.session().unwrap().content.nodes[0].parent_id,
        None
    );
}

#[test]
fn auto_failure_preserves_coverage_and_rotation_keeps_manual_snapshots() {
    let folder = tempfile::tempdir().unwrap();
    let mut workspace = Workspace::create(folder.path().into(), "备份轮换").unwrap();
    edit(&mut workspace, "修订 A");
    assert!(workspace.auto().unwrap().is_string());
    let prior = workspace.last_covered.clone();
    let (manual, _) = workspace.snapshot("manual").unwrap();
    let (protected, _) = workspace.snapshot("protected").unwrap();

    let auto = workspace.root.join("backups").join("auto");
    let stored = workspace.root.join("backups").join("auto-for-test");
    fs::rename(&auto, &stored).unwrap();
    fs::write(&auto, b"simulate directory failure").unwrap();
    edit(&mut workspace, "修订 B");
    workspace.last_auto_day = None;
    assert!(workspace.auto().is_err());
    assert_eq!(workspace.last_covered, prior);
    assert!(workspace.last_auto_day.is_none());
    fs::remove_file(&auto).unwrap();
    fs::rename(&stored, &auto).unwrap();
    assert!(
        workspace.auto().unwrap().is_null(),
        "must respect the failure backoff"
    );
    assert_eq!(backup_entries(&workspace.root, "auto").unwrap().len(), 1);

    workspace.retry_at = Some(Instant::now() - Duration::from_secs(1));
    assert!(workspace.auto().unwrap().is_string());
    for i in 0..10 {
        edit(&mut workspace, &format!("后续修订 {i}"));
        workspace.last_auto_day = None;
        assert!(workspace.auto().unwrap().is_string());
    }
    let entries = backup_entries(&workspace.root, "auto").unwrap();
    assert_eq!(entries.len(), 10);
    assert!(entries.iter().all(|(_, result)| result.is_ok()));
    assert!(verify_snapshot(&manual).is_ok() && verify_snapshot(&protected).is_ok());
}

#[test]
fn opening_compatible_data_backfills_missing_revision_and_preserves_content() {
    let folder = tempfile::tempdir().unwrap();
    let mut workspace = Workspace::create(folder.path().into(), "兼容工作区").unwrap();
    edit(&mut workspace, "原有知识");
    let before = workspace.session().unwrap();
    workspace
        .conn
        .as_ref()
        .unwrap()
        .execute("DELETE FROM meta WHERE key='revision'", [])
        .unwrap();
    drop(workspace);
    let mut reopened = Workspace::open(folder.path().into()).unwrap();
    let after = reopened.session().unwrap();
    assert_eq!(after.content.nodes[0].id, before.content.nodes[0].id);
    assert_ne!(after.revision, before.revision);
    assert!(reopened.auto().unwrap().is_string());
}

#[test]
fn damaged_marker_and_backup_never_publish_changes() {
    let a = tempfile::tempdir().unwrap();
    let mut workspace = Workspace::create(a.path().into(), "校验").unwrap();
    edit(&mut workspace, "当前版本");
    let (backup, _) = workspace.snapshot("manual").unwrap();
    let revision = workspace.session().unwrap().revision;
    fs::write(backup.join(THEME), b"{}").unwrap();
    assert!(workspace.restore(backup.clone()).is_err());
    assert_eq!(workspace.session().unwrap().revision, revision);
    drop(workspace);

    let recovery = a.path().join(RECOVERY);
    fs::create_dir(&recovery).unwrap();
    fs::write(a.path().join(MARKER), b"broken").unwrap();
    assert!(Workspace::open(a.path().into()).is_err());
    assert!(a.path().join(MARKER).is_file() && backup.join(DATABASE).is_file());
}
