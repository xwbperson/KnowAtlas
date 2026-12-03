use super::*;
use std::{
    process::{Child, Command, Stdio},
    thread,
};

fn edit(workspace: &mut Workspace, name: &str) {
    let item = Uuid::new_v4();
    let root = Uuid::new_v4();
    let now = Utc::now().to_rfc3339();
    let before = workspace.session().unwrap();
    workspace
        .save(
            content::ContentPatch {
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
                    mastery: Some(3),
                    order: 0,
                    created_at: now.clone(),
                    updated_at: now,
                }],
                remove_items: before.content.items.into_iter().map(|row| row.id).collect(),
                remove_nodes: before.content.nodes.into_iter().map(|row| row.id).collect(),
            },
            &before.revision,
        )
        .unwrap();
    workspace
        .preferences(
            "configuration",
            json!({ "theme": { "name": name }, "settings": { "layout": name } }),
        )
        .unwrap();
    workspace
        .preferences("view", json!({ "scroll": name }))
        .unwrap();
}

#[test]
fn configuration_is_committed_as_one_record() {
    let directory = tempfile::tempdir().unwrap();
    let mut workspace = Workspace::create(directory.path().into(), "配置").unwrap();
    let root = workspace.root.clone();
    let legacy = json!({"layout": "right"});
    write_json(&root.join(SETTINGS), &legacy).unwrap();
    assert_eq!(workspace.session().unwrap().settings, legacy);
    let (old_snapshot, _) = workspace.snapshot("manual").unwrap();

    let theme = json!({"name": "新主题"});
    let settings = json!({"appearance": "dark", "layout": "left"});
    let chosen = json!({"theme": theme, "settings": settings});
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_SHARE_READ allows readers but blocks replacing the active file.
        let _locked = OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(root.join(THEME))
            .unwrap();
        assert!(workspace
            .preferences("configuration", chosen.clone())
            .is_err());
        assert_eq!(configuration(&root).unwrap(), (json!({}), legacy.clone()));
    }
    workspace.preferences("configuration", chosen).unwrap();
    let (saved_snapshot, _) = workspace.snapshot("manual").unwrap();
    assert_eq!(
        configuration(&saved_snapshot).unwrap(),
        (theme.clone(), settings.clone())
    );
    assert_eq!(configuration(&old_snapshot).unwrap(), (json!({}), legacy));
    drop(workspace);
    let mut workspace = Workspace::open(root).unwrap();
    let reopened = workspace.session().unwrap();
    assert_eq!(
        (reopened.theme, reopened.settings),
        (theme, settings.clone())
    );

    let imported = json!({"name": "导入的主题"});
    workspace.preferences("theme", imported.clone()).unwrap();
    let after_import = workspace.session().unwrap();
    assert_eq!(
        (after_import.theme, after_import.settings),
        (imported, settings)
    );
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
    if cut == "preparing-copy-pending" {
        recovery_copy(
            &stage,
            &source.join(DATABASE),
            &stage.join(DATABASE),
            || signal_and_wait("preparing-copy-pending"),
        )
        .unwrap();
    }
    copy_managed(&stage, &source, &stage).unwrap();
    recovery_json(&stage, &stage.join(MANIFEST), &manifest).unwrap();
    publish_steps(&root, stage_id, manifest, old, signal_and_wait).unwrap();
}

#[test]
fn process_exit_at_each_restore_boundary() {
    for mode in ["inplace", "standalone"] {
        for point in [
            "preparing-copy-pending",
            "before-prepared",
            "replacement-copy-pending",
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
                if mode == "inplace" {
                    kill_at(
                        workdir,
                        &snapshot,
                        &ready,
                        "rollback",
                        "rollback-copy-pending",
                    );
                }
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
                if point == "database-replaced" || point == "before-committed" {
                    assert!(
                        Workspace::open(target.clone()).is_err(),
                        "interrupted copy became visible"
                    );
                    assert!(!target.join(IDENTITY).exists());
                }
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
fn external_copy_preserves_the_selected_snapshot_and_checks_existing_destinations() {
    let folder = tempfile::tempdir().unwrap();
    let disk = tempfile::tempdir().unwrap();
    let mut ws = Workspace::create(folder.path().into(), "外部备份").unwrap();
    assert!(ws.backups("latest", None).unwrap().is_null());
    edit(&mut ws, "第一版");
    let (first, original) = ws.snapshot("manual").unwrap();
    edit(&mut ws, "第二版");
    let (second, newer) = ws.snapshot("manual").unwrap();
    assert_eq!(
        ws.backups("latest", None).unwrap()["revision"],
        newer.revision
    );
    let target = ws.copy_backup(first.clone(), disk.path().into()).unwrap();
    assert_eq!(verify_published_snapshot(&target).unwrap(), original);
    compare(&first, &target);
    assert_eq!(
        ws.copy_backup(first.clone(), disk.path().into()).unwrap(),
        target
    );
    assert!(ws.copy_backup(first.clone(), target.clone()).is_err());
    assert!(ws.copy_backup(first.clone(), first.clone()).is_err());

    fs::write(target.join(STATE), b"damaged copy").unwrap();
    assert!(ws.copy_backup(first.clone(), disk.path().into()).is_err());
    assert_eq!(fs::read(target.join(STATE)).unwrap(), b"damaged copy");
    assert_eq!(verify_published_snapshot(&first).unwrap(), original);
    fs::write(second.join(STATE), b"damaged source").unwrap();
    assert!(ws.copy_backup(second, disk.path().into()).is_err());
    assert_eq!(
        ws.backups("latest", None).unwrap()["revision"],
        original.revision
    );
    assert_eq!(fs::read_dir(disk.path()).unwrap().count(), 1);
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
    let stale = content::ContentPatch {
        items: vec![],
        nodes: vec![],
        remove_items: vec![],
        remove_nodes: vec![],
    };
    assert!(reopened.save(stale, &first).is_err());
    assert_eq!(reopened.session().unwrap().revision, second);
}

#[test]
fn validates_database_changes_before_commit() {
    let a = tempfile::tempdir().unwrap();
    let mut workspace = Workspace::create(a.path().into(), "原子性").unwrap();
    edit(&mut workspace, "有效");
    let before = workspace.session().unwrap();
    let mut invalid = before.content.nodes[0].clone();
    invalid.parent_id = Some(invalid.id);
    let patch = content::ContentPatch {
        items: vec![],
        nodes: vec![invalid],
        remove_items: vec![],
        remove_nodes: vec![],
    };
    assert!(workspace.save(patch, &before.revision).is_err());
    assert_eq!(workspace.session().unwrap().revision, before.revision);
    assert_eq!(
        workspace.session().unwrap().content.nodes[0].parent_id,
        None
    );
    for value in [0, 5] {
        let mut invalid = before.content.nodes[0].clone();
        invalid.mastery = Some(value);
        let patch = content::ContentPatch {
            items: vec![],
            nodes: vec![invalid],
            remove_items: vec![],
            remove_nodes: vec![],
        };
        assert!(workspace.save(patch, &before.revision).is_err());
        let unchanged = workspace.session().unwrap();
        assert_eq!(unchanged.revision, before.revision);
        assert_eq!(unchanged.content.nodes[0].mastery, Some(3));
    }
}

#[test]
fn failure_after_replacing_rows_rolls_back_sqlite_and_session_cache() {
    let folder = tempfile::tempdir().unwrap();
    let mut workspace = Workspace::create(folder.path().into(), "写入回滚").unwrap();
    edit(&mut workspace, "提交基线");
    let before = workspace.session().unwrap();
    let conn = workspace.conn.as_ref().unwrap();
    conn.execute_batch("CREATE TEMP TRIGGER fail_link BEFORE INSERT ON node_tag BEGIN SELECT RAISE(ABORT, 'injected link failure'); END;").unwrap();
    let mut update = before.content.nodes[0].clone();
    update.description = "更新后准备提交".into();
    let patch = content::ContentPatch {
        items: vec![],
        nodes: vec![update],
        remove_items: vec![],
        remove_nodes: vec![],
    };
    assert!(workspace
        .save(patch, &before.revision)
        .unwrap_err()
        .to_string()
        .contains("injected link failure"));
    assert_eq!(workspace.session().unwrap().revision, before.revision);
    assert_eq!(
        workspace.session().unwrap().content.nodes[0].description,
        before.content.nodes[0].description
    );
    let conn = workspace.conn.as_ref().unwrap();
    assert_eq!(content::revision(conn).unwrap(), before.revision);
    assert_eq!(
        content::read(conn).unwrap().nodes[0].description,
        before.content.nodes[0].description
    );
    assert_eq!(
        conn.query_row::<u32, _, _>("SELECT count(*) FROM node_tag", [], |r| r.get(0))
            .unwrap(),
        1
    );
}

#[test]
fn invalid_initial_import_never_publishes_a_partial_workspace_and_can_be_retried() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path().to_owned();
    let invalid = content::ContentPatch {
        items: vec![],
        nodes: vec![],
        remove_items: vec![Uuid::new_v4()],
        remove_nodes: vec![],
    };
    assert!(Workspace::create_imported(root.clone(), "拒绝导入", invalid).is_err());
    assert!(!root.join(IDENTITY).exists() && !root.join(DATABASE).exists());
    assert!(Workspace::create(root, "可以安全重试").is_ok());
}

#[test]
fn committed_standalone_repairs_damaged_owned_file_and_preserves_other_files() {
    let folder = tempfile::tempdir().unwrap();
    let original = folder.path().join("original");
    let target = folder.path().join("target");
    fs::create_dir(&original).unwrap();
    fs::create_dir(&target).unwrap();
    let mut workspace = Workspace::create(original, "独立恢复").unwrap();
    edit(&mut workspace, "一致的版本");
    let (backup, _) = workspace.snapshot("manual").unwrap();
    kill_at(
        &target,
        &backup,
        &folder.path().join("ready"),
        "standalone",
        "after-committed",
    );
    fs::write(target.join(THEME), b"damaged while closed").unwrap();
    fs::write(target.join("说明.txt"), b"keep local file").unwrap();
    let mut recovered = Workspace::open(target.clone()).unwrap();
    assert_eq!(
        recovered.session().unwrap().content.nodes[0].name,
        "一致的版本"
    );
    compare(&target, &backup);
    assert_eq!(
        fs::read(target.join("说明.txt")).unwrap(),
        b"keep local file"
    );
    assert!(verify_snapshot(&backup).is_ok());
}

#[test]
fn missing_protection_blocks_partial_open_until_the_snapshot_is_returned() {
    let folder = tempfile::tempdir().unwrap();
    let original = folder.path().join("original");
    fs::create_dir(&original).unwrap();
    let mut workspace = Workspace::create(original.clone(), "恢复保护").unwrap();
    edit(&mut workspace, "恢复目标");
    let (target, _) = workspace.snapshot("manual").unwrap();
    edit(&mut workspace, "恢复前原始内容");
    let (before, _) = workspace.snapshot("manual").unwrap();
    drop(workspace);
    kill_at(
        &original,
        &target,
        &folder.path().join("ready"),
        "inplace",
        "database-replaced",
    );
    let marker: Marker = read_json(&original.join(MARKER)).unwrap();
    let protected = original
        .join("backups")
        .join("manual")
        .join(marker.old.unwrap().to_string());
    let temporary = folder.path().join("held-protection");
    fs::rename(&protected, &temporary).unwrap();
    assert!(Workspace::open(original.clone()).is_err());
    assert!(original.join(MARKER).is_file() && verify_snapshot(&target).is_ok());
    fs::rename(temporary, protected).unwrap();
    let _recovered = Workspace::open(original.clone()).unwrap();
    compare(&original, &before);
}

#[test]
fn json_export_preserves_live_and_external_backup_metadata() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path().join("workspace");
    fs::create_dir(&root).unwrap();
    let mut workspace = Workspace::create(root.clone(), "导出保护").unwrap();
    edit(&mut workspace, "已提交");
    let (backup, _) = workspace.snapshot("manual").unwrap();
    for managed in [
        root.join(IDENTITY),
        root.join(THEME),
        backup.join(MANIFEST),
        backup.join(STATE),
    ] {
        let prior = fs::read(&managed).unwrap();
        assert!(workspace
            .export(&managed, b"{}", true, ExportFormat::Json)
            .is_err());
        assert_eq!(fs::read(managed).unwrap(), prior);
    }
    let outside = folder.path().join("workspace.json");
    workspace
        .export(&outside, b"{}", false, ExportFormat::Json)
        .unwrap();
    assert_eq!(fs::read(outside).unwrap(), b"{}");
}

#[test]
fn incompatible_active_version_leaves_content_and_settings_unchanged() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path().to_owned();
    let mut workspace = Workspace::create(root.clone(), "兼容检查").unwrap();
    edit(&mut workspace, "已保存内容");
    drop(workspace);
    let mut header: Identity = read_json(&root.join(IDENTITY)).unwrap();
    header.data_version = 7;
    write_json(&root.join(IDENTITY), &header).unwrap();
    let before: Vec<_> = FILES
        .iter()
        .map(|file| fs::read(root.join(file)).unwrap())
        .collect();
    let error = Workspace::open(root.clone()).err().unwrap();
    assert!(error.to_string().contains("工作区数据版本 7 不兼容"));
    for (file, expected) in FILES.iter().zip(before) {
        assert_eq!(fs::read(root.join(file)).unwrap(), expected);
    }
}

#[test]
fn ordinary_nonempty_directory_is_rejected_without_creating_a_lock() {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("existing.txt");
    fs::write(&file, b"keep").unwrap();
    assert!(Workspace::create(folder.path().into(), "拒绝覆盖").is_err());
    assert!(Workspace::open(folder.path().into()).is_err());
    assert!(!folder.path().join(LOCK).exists());
    assert_eq!(fs::read(file).unwrap(), b"keep");
}

#[test]
fn protection_failure_never_starts_replacing_the_active_snapshot() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path().join("active");
    fs::create_dir(&root).unwrap();
    let mut workspace = Workspace::create(root.clone(), "保护前置条件").unwrap();
    edit(&mut workspace, "备份版本");
    let (snapshot, manifest) = workspace.snapshot("manual").unwrap();
    let external = folder.path().join("moved-manual");
    fs::rename(root.join("backups").join("manual"), &external).unwrap();
    let source = external.join(snapshot.file_name().unwrap());
    fs::write(
        root.join("backups").join("manual"),
        b"unwritable backup directory",
    )
    .unwrap();
    edit(&mut workspace, "当前版本");
    let before: Vec<_> = FILES
        .iter()
        .map(|file| fs::read(root.join(file)).unwrap())
        .collect();
    assert!(workspace.restore(source.clone()).is_err());
    assert!(!root.join(MARKER).exists());
    for (file, expected) in FILES.iter().zip(before) {
        assert_eq!(fs::read(root.join(file)).unwrap(), expected);
    }
    assert_eq!(verify_snapshot(&source).unwrap(), manifest);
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
