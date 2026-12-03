use crate::{content, err, Result};
use chrono::{Local, Utc};
use rusqlite::Connection;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use uuid::Uuid;

const IDENTITY: &str = "workspace.json";
const DATABASE: &str = "data/knowledge.db";
const SETTINGS: &str = "config/settings.json";
const THEME: &str = "config/theme.json";
const THEME_SETTINGS: &str = "workspaceSettings";
const STATE: &str = "state/session.json";
const FILES: [&str; 5] = [DATABASE, IDENTITY, SETTINGS, THEME, STATE];
const LOCK: &str = ".workspace.lock";
const RECOVERY: &str = ".recovery";
const MARKER: &str = ".recovery/transaction.json";
const MANIFEST: &str = "manifest.json";
const OWNER: &str = ".owner";
const REPLACEMENT: &str = ".pending-write";
const SQLITE_SIDECARS: [&str; 3] = [
    "data/knowledge.db-wal",
    "data/knowledge.db-shm",
    "data/knowledge.db-journal",
];

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    #[default]
    Json,
    Markdown,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Identity {
    id: Uuid,
    name: String,
    data_version: u32,
    created_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    snapshot_id: Uuid,
    workspace_id: Uuid,
    data_version: u32,
    revision: String,
    created_at: String,
    kind: String,
    files: BTreeMap<String, String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Marker {
    phase: Phase,
    staged: Uuid,
    old: Option<Uuid>,
    target_manifest: Manifest,
    old_manifest: Option<Manifest>,
}

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "UPPERCASE")]
enum Phase {
    Prepared,
    Committed,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    identity: Identity,
    path: String,
    token: String,
    content: content::Content,
    revision: String,
    settings: Value,
    theme: Value,
    view: Value,
    warning: Option<String>,
}

pub struct Workspace {
    conn: Option<Connection>,
    data: content::Content,
    _lock: File,
    pub root: PathBuf,
    pub token: String,
    identity: Identity,
    last_auto_day: Option<String>,
    last_covered: Option<String>,
    retry_at: Option<Instant>,
}

fn special(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

/// All managed paths are fixed by the application, and must stay on the workspace volume.
fn safe_path(root: &Path, relative: &str) -> Result<PathBuf> {
    let mut path = root.to_owned();
    for part in Path::new(relative).components() {
        match part {
            std::path::Component::Normal(part) => path.push(part),
            _ => return Err(err("备份含有非受管路径")),
        }
        match fs::symlink_metadata(&path) {
            Ok(meta) if special(&meta) => {
                return Err(err(format!("受管路径不能是链接：{}", path.display())))
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(path)
}

fn root_lock(path: &Path) -> Result<(PathBuf, File)> {
    let root = fs::canonicalize(path)?;
    if !root.is_dir() {
        return Err(err("请选择工作区目录"));
    }
    let lock_path = safe_path(&root, LOCK)?;
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(lock_path)?;
    lock.try_lock().map_err(|error| {
        err(format!(
            "无法锁定工作区。关闭占用此目录的实例后重试。{error}"
        ))
    })?;
    Ok((root, lock))
}

fn read_json<T: DeserializeOwned>(path: &Path) -> Result<T> {
    let mut bytes = Vec::new();
    File::open(path)?
        .take(32 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > 32 * 1024 * 1024 {
        return Err(err("配置或清单过大"));
    }
    Ok(serde_json::from_slice(&bytes)?)
}

fn object(root: &Path, relative: &str) -> Result<Value> {
    let value: Value = read_json(&safe_path(root, relative)?)?;
    if !value.is_object() {
        return Err(err(format!("配置必须是 JSON 对象：{relative}")));
    }
    Ok(value)
}

fn configuration(root: &Path) -> Result<(Value, Value)> {
    let mut theme = object(root, THEME)?;
    let legacy_settings = object(root, SETTINGS)?;
    let settings = theme
        .as_object_mut()
        .unwrap()
        .remove(THEME_SETTINGS)
        .unwrap_or(legacy_settings);
    if !settings.is_object() {
        return Err(err("工作区偏好必须是 JSON 对象"));
    }
    Ok((theme, settings))
}

fn atomic_file(path: &Path, bytes: &[u8], replace: bool) -> Result<()> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    temp.write_all(bytes)?;
    persist(temp, path, replace)
}

fn persist(temp: tempfile::NamedTempFile, path: &Path, replace: bool) -> Result<()> {
    temp.as_file().sync_all()?;
    if replace {
        temp.persist(path)?;
    } else {
        temp.persist_noclobber(path)?;
    }
    #[cfg(unix)]
    if let Some(parent) = path.parent() {
        File::open(parent)?.sync_all()?;
    }
    Ok(())
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<()> {
    atomic_file(path, &serde_json::to_vec_pretty(value)?, true)
}

fn atomic_copy(from: &Path, to: &Path) -> Result<()> {
    let parent = to.parent().ok_or_else(|| err("文件缺少父目录"))?;
    fs::create_dir_all(parent)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    std::io::copy(&mut File::open(from)?, &mut temp)?;
    persist(temp, to, true)
}

fn recovery_write(
    stage: &Path,
    to: &Path,
    write: impl FnOnce(&mut File) -> Result<()>,
) -> Result<()> {
    let pending = safe_path(stage, REPLACEMENT)?;
    remove_file(&pending)?;
    let parent = to.parent().ok_or_else(|| err("文件缺少父目录"))?;
    fs::create_dir_all(parent)?;
    let mut file = File::create_new(&pending)?;
    write(&mut file)?;
    file.sync_all()?;
    drop(file);
    fs::rename(pending, to).map_err(|error| err(format!("无法替换 {}。{error}", to.display())))?;
    #[cfg(unix)]
    File::open(parent)?.sync_all()?;
    Ok(())
}

fn recovery_copy(stage: &Path, from: &Path, to: &Path, copied: impl FnOnce()) -> Result<()> {
    recovery_write(stage, to, |file| {
        std::io::copy(&mut File::open(from)?, file)?;
        copied();
        Ok(())
    })
}

fn recovery_json<T: Serialize>(stage: &Path, to: &Path, value: &T) -> Result<()> {
    recovery_write(stage, to, |file| {
        serde_json::to_writer_pretty(file, value)?;
        Ok(())
    })
}

fn checksum(path: &Path) -> Result<String> {
    if !fs::metadata(path)?.is_file() {
        return Err(err("快照存在非普通文件"));
    }
    let mut hash = Sha256::new();
    std::io::copy(&mut File::open(path)?, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()))
}

fn identity(root: &Path) -> Result<Identity> {
    let id: Identity = read_json(&safe_path(root, IDENTITY)?)
        .map_err(|e| err(format!("无法读取工作区标识。{e}")))?;
    if id.data_version != content::DATA_VERSION {
        return Err(err(format!("工作区数据版本 {} 不兼容", id.data_version)));
    }
    if content::name(&id.name)? != id.name {
        return Err(err("工作区名称无效"));
    }
    Ok(id)
}

fn verify_snapshot(root: &Path) -> Result<Manifest> {
    let manifest: Manifest = read_json(&safe_path(root, MANIFEST)?)?;
    verify_files(root, &manifest)?;
    Ok(manifest)
}

fn verify_files(root: &Path, manifest: &Manifest) -> Result<()> {
    if manifest.data_version != content::DATA_VERSION
        || manifest.files.len() != FILES.len()
        || !matches!(
            manifest.kind.as_str(),
            "auto" | "manual" | "protected" | "initialize"
        )
    {
        return Err(err("备份清单或版本不兼容"));
    }
    for file in FILES {
        if manifest.files.get(file) != Some(&checksum(&safe_path(root, file)?)?) {
            return Err(err(format!("备份文件校验失败：{file}")));
        }
    }
    for sidecar in SQLITE_SIDECARS {
        if safe_path(root, sidecar)?.exists() {
            return Err(err("备份数据库存在未预期的 SQLite 日志"));
        }
    }
    let identity = identity(root)?;
    let revision = content::verify(&safe_path(root, DATABASE)?, identity.id)?;
    if identity.id != manifest.workspace_id || revision != manifest.revision {
        return Err(err("备份工作区身份或内容修订不符"));
    }
    configuration(root)?;
    object(root, STATE)?;
    Ok(())
}

fn fresh_manifest(root: &Path, id: Uuid, kind: &str, snapshot_id: Uuid) -> Result<Manifest> {
    let files = FILES
        .into_iter()
        .map(|file| Ok((file.to_owned(), checksum(&safe_path(root, file)?)?)))
        .collect::<Result<_>>()?;
    Ok(Manifest {
        snapshot_id,
        workspace_id: id,
        data_version: content::DATA_VERSION,
        revision: content::verify(&safe_path(root, DATABASE)?, id)?,
        created_at: Utc::now().to_rfc3339(),
        kind: kind.into(),
        files,
    })
}

fn staged(root: &Path, id: Uuid) -> Result<PathBuf> {
    safe_path(root, &format!("{RECOVERY}/stage-{id}"))
}

fn copy_managed(stage: &Path, from: &Path, to: &Path) -> Result<()> {
    for file in FILES {
        recovery_copy(stage, &safe_path(from, file)?, &safe_path(to, file)?, || {})?;
    }
    Ok(())
}

fn remove_file(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

fn remove_empty(path: &Path) {
    let _ = fs::remove_dir(path);
}

fn clear_stage(root: &Path, path: &Path) -> Result<()> {
    // The directory name and owner file together identify staging created by this application.
    let Some(id) = path
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(|name| name.strip_prefix("stage-"))
        .and_then(|name| Uuid::parse_str(name).ok())
    else {
        return Ok(());
    };
    let folder = staged(root, id)?;
    if !stage_owned(&folder, id)? {
        // A crash can occur between creating the empty directory and stamping ownership.
        remove_empty(&folder);
        return Ok(());
    }
    for file in FILES
        .into_iter()
        .chain(SQLITE_SIDECARS)
        .chain([MANIFEST, REPLACEMENT])
    {
        remove_file(&safe_path(&folder, file)?)?;
    }
    for dir in ["config", "state", "data"] {
        remove_empty(&safe_path(&folder, dir)?);
    }
    remove_file(&safe_path(&folder, OWNER)?)?;
    remove_empty(&folder);
    Ok(())
}

fn stage_owned(folder: &Path, id: Uuid) -> Result<bool> {
    let owner = safe_path(folder, OWNER)?;
    match fs::metadata(&owner) {
        Ok(meta) => {
            Ok(meta.is_file() && (meta.len() == 0 || read_json::<Uuid>(&owner).ok() == Some(id)))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

fn owned_stage(root: &Path, id: Uuid) -> Result<PathBuf> {
    let stage = staged(root, id)?;
    if !stage_owned(&stage, id)? {
        return Err(err("恢复暂存所有权无法确认，已保留恢复材料"));
    }
    Ok(stage)
}

fn clear_stages(root: &Path) -> Result<()> {
    let recovery = safe_path(root, RECOVERY)?;
    if recovery.exists() {
        for entry in fs::read_dir(&recovery)? {
            clear_stage(root, &entry?.path())?;
        }
        remove_empty(&recovery);
    }
    Ok(())
}

fn check_untouched_target(root: &Path, manifest: &Manifest) -> Result<()> {
    for path in FILES {
        let path_on_disk = safe_path(root, path)?;
        if path_on_disk.exists() && manifest.files.get(path) != Some(&checksum(&path_on_disk)?) {
            return Err(err(format!("恢复目标中的文件已被另外修改，已保留：{path}")));
        }
    }
    Ok(())
}

fn settle(root: &Path) -> Result<()> {
    settle_steps(root, |_| {}).map(|_| ())
}

fn settle_steps(root: &Path, after: impl Fn(&str)) -> Result<Option<Phase>> {
    let path = safe_path(root, MARKER)?;
    if !path.exists() {
        // Unreferenced staging cannot affect active data. Leave anything whose
        // ownership or permissions prevent safe cleanup isolated in .recovery.
        let _ = clear_stages(root);
        return Ok(None);
    }
    let marker: Marker =
        read_json(&path).map_err(|e| err(format!("恢复事务标记损坏，已保留恢复材料。{e}")))?;
    if marker.old.is_some() != marker.old_manifest.is_some()
        || marker.old_manifest.as_ref().is_some_and(|old| {
            old.workspace_id != marker.target_manifest.workspace_id
                || Some(old.snapshot_id) != marker.old
        })
    {
        return Err(err("恢复事务引用不一致，已保留恢复材料"));
    }

    if marker.phase == Phase::Prepared {
        let stage = owned_stage(root, marker.staged)?;
        if let (Some(old), Some(expected)) = (marker.old, &marker.old_manifest) {
            let backup = safe_path(root, &format!("backups/manual/{old}"))?;
            if verify_snapshot(&backup)? != *expected {
                return Err(err("恢复前保护快照校验失败"));
            }
            for file in FILES {
                recovery_copy(
                    &stage,
                    &safe_path(&backup, file)?,
                    &safe_path(root, file)?,
                    || {
                        if file == DATABASE {
                            after("rollback-copy-pending");
                        }
                    },
                )?;
                if file == DATABASE {
                    after("rollback-database");
                }
            }
            verify_files(root, expected)?;
        } else {
            if verify_snapshot(&stage)? != marker.target_manifest {
                return Err(err("初始化恢复暂存无法校验，已保留恢复材料"));
            }
            check_untouched_target(root, &marker.target_manifest)?;
            for file in FILES {
                remove_file(&safe_path(root, file)?)?;
                if file == DATABASE {
                    after("rollback-database");
                }
            }
            for dir in ["data", "config", "state"] {
                remove_empty(&safe_path(root, dir)?);
            }
        }
    } else if verify_files(root, &marker.target_manifest).is_err() {
        let stage = owned_stage(root, marker.staged)?;
        if verify_snapshot(&stage)? != marker.target_manifest {
            return Err(err("已提交的恢复副本及暂存快照无法确认"));
        }
        if identity(root).is_ok_and(|active| active.id != marker.target_manifest.workspace_id) {
            return Err(err("恢复目标现在属于另一工作区，已保留原文件和恢复材料"));
        }
        copy_managed(&stage, &stage, root)?;
        verify_files(root, &marker.target_manifest)?;
    }
    remove_file(&path)?;
    let _ = clear_stages(root);
    Ok(Some(marker.phase))
}

fn prepare_stage(root: &Path) -> Result<(Uuid, PathBuf)> {
    fs::create_dir_all(safe_path(root, RECOVERY)?)?;
    let id = Uuid::new_v4();
    let path = staged(root, id)?;
    fs::create_dir(&path)?;
    File::create_new(safe_path(&path, OWNER)?)?.sync_all()?;
    Ok((id, path))
}

fn publish(root: &Path, stage_id: Uuid, manifest: Manifest, old: Option<Manifest>) -> Result<()> {
    publish_steps(root, stage_id, manifest, old, |_| {})
}

fn publish_steps(
    root: &Path,
    stage_id: Uuid,
    manifest: Manifest,
    old: Option<Manifest>,
    after: impl Fn(&str),
) -> Result<()> {
    let path = safe_path(root, MARKER)?;
    let stage = owned_stage(root, stage_id)?;
    let mut marker = Marker {
        phase: Phase::Prepared,
        staged: stage_id,
        old: old.as_ref().map(|m| m.snapshot_id),
        target_manifest: manifest,
        old_manifest: old,
    };
    after("before-prepared");
    recovery_json(&stage, &path, &marker)?;
    let replacement = (|| {
        for file in FILES {
            recovery_copy(
                &stage,
                &safe_path(&stage, file)?,
                &safe_path(root, file)?,
                || {
                    if file == DATABASE {
                        after("replacement-copy-pending");
                    }
                },
            )?;
            if file == DATABASE {
                after("database-replaced");
            }
        }
        verify_files(root, &marker.target_manifest)?;
        after("before-committed");
        marker.phase = Phase::Committed;
        recovery_json(&stage, &path, &marker)?;
        after("after-committed");
        Ok(())
    })();
    // On either outcome the on-disk marker, not a speculative in-memory phase,
    // decides whether to complete or roll back the recovery.
    match settle_steps(root, |_| {})
        .map_err(|e| err(format!("无法安全开放恢复后的工作区，已保留恢复材料。{e}")))?
    {
        Some(Phase::Committed) => Ok(()),
        _ => replacement,
    }
}

fn require_empty(root: &Path) -> Result<()> {
    for entry in fs::read_dir(root)? {
        if entry?.file_name() != LOCK {
            return Err(err("目标须为空目录。请选择其他目录或打开已恢复的工作区"));
        }
    }
    Ok(())
}

fn lock_empty_target(root: &Path) -> Result<(PathBuf, File)> {
    // Plain nonempty directories can be rejected without leaving a lock behind.
    // Candidate workspaces still settle recovery and check emptiness under lock.
    if !root.join(LOCK).try_exists()? && !root.join(RECOVERY).try_exists()? {
        require_empty(root)?;
    }
    root_lock(root)
}

fn protected_exchange_path(path: &Path, active: &Path) -> bool {
    path.ancestors().skip(1).any(|root| {
        let Ok(relative) = path.strip_prefix(root) else {
            return false;
        };
        let parts: Vec<_> = relative.iter().map(|part| part.to_string_lossy()).collect();
        let first = parts[0].as_ref();
        let name = parts.join("/");
        let reserved = FILES
            .iter()
            .chain([LOCK, MANIFEST].iter())
            .any(|file| name.eq_ignore_ascii_case(file))
            || first.eq_ignore_ascii_case(RECOVERY)
            || first.eq_ignore_ascii_case("backups");
        if !reserved {
            return false;
        }
        root == active
            || (root.join(DATABASE).is_file()
                && [IDENTITY, LOCK, MANIFEST]
                    .into_iter()
                    .any(|marker| root.join(marker).exists()))
    })
}

pub fn check_backup(source: PathBuf) -> Result<Value> {
    let source = fs::canonicalize(source)?;
    let manifest = verify_published_snapshot(&source)?;
    let identity = identity(&source)?;
    Ok(
        json!({ "name": identity.name, "createdAt": manifest.created_at,
        "workspaceId": identity.id, "dataVersion": identity.data_version }),
    )
}

fn verify_published_snapshot(source: &Path) -> Result<Manifest> {
    if safe_path(source, OWNER)?.exists()
        || source
            .file_name()
            .is_some_and(|name| name.to_string_lossy().starts_with(".pending-"))
    {
        return Err(err("所选目录仍是暂存文件，无法作为完整备份使用"));
    }
    let manifest = verify_snapshot(source)?;
    if manifest.kind == "initialize" {
        return Err(err("所选目录不是已发布的备份"));
    }
    Ok(manifest)
}

impl Workspace {
    pub fn open(path: PathBuf) -> Result<Self> {
        let root = fs::canonicalize(path)?;
        if ![IDENTITY, LOCK, RECOVERY]
            .into_iter()
            .any(|marker| root.join(marker).exists())
        {
            return Err(err("所选目录尚未初始化为 KnowAtlas 工作区"));
        }
        let (root, lock) = root_lock(&root)?;
        settle(&root)?;
        Self::load(root, lock)
    }

    pub fn create(path: PathBuf, name: &str) -> Result<Self> {
        Self::initialize(path, name, None)
    }

    pub fn create_imported(
        path: PathBuf,
        name: &str,
        patch: content::ContentPatch,
    ) -> Result<Self> {
        Self::initialize(path, name, Some(patch))
    }

    fn initialize(path: PathBuf, name: &str, patch: Option<content::ContentPatch>) -> Result<Self> {
        let name = content::name(name)?;
        let (root, lock) = lock_empty_target(&fs::canonicalize(path)?)?;
        settle(&root)?;
        require_empty(&root)?;
        let (stage_id, stage) = prepare_stage(&root)?;
        for dir in ["data", "config", "state"] {
            fs::create_dir(safe_path(&stage, dir)?)?;
        }
        let identity = Identity {
            id: Uuid::new_v4(),
            name,
            data_version: content::DATA_VERSION,
            created_at: Utc::now().to_rfc3339(),
        };
        let mut conn = content::create(&safe_path(&stage, DATABASE)?, identity.id)?;
        if let Some(patch) = patch {
            let revision = content::revision(&conn)?;
            content::write(
                &mut conn,
                &mut content::Content::default(),
                patch,
                &revision,
            )?;
        }
        drop(conn);
        recovery_json(&stage, &safe_path(&stage, IDENTITY)?, &identity)?;
        for file in [SETTINGS, THEME, STATE] {
            recovery_json(&stage, &safe_path(&stage, file)?, &json!({}))?;
        }
        let manifest = fresh_manifest(&stage, identity.id, "initialize", Uuid::new_v4())?;
        recovery_json(&stage, &safe_path(&stage, MANIFEST)?, &manifest)?;
        publish(&root, stage_id, manifest, None)?;
        Self::load(root, lock)
    }

    pub fn standalone(path: PathBuf, source: PathBuf) -> Result<Self> {
        let source = fs::canonicalize(source)?;
        let manifest = verify_published_snapshot(&source)?;
        let root = fs::canonicalize(path)?;
        if root.starts_with(&source) || source.starts_with(&root) {
            return Err(err("请选择与源备份独立的目标目录"));
        }
        if let Some(backup_root) = source.parent().and_then(Path::parent) {
            if backup_root
                .file_name()
                .is_some_and(|name| name == "backups")
                && backup_root
                    .parent()
                    .is_some_and(|original| root.starts_with(original))
            {
                return Err(err("目标不能位于原工作区内"));
            }
        }
        let (root, lock) = lock_empty_target(&root)?;
        settle(&root)?;
        require_empty(&root)?;
        let (stage_id, stage) = prepare_stage(&root)?;
        copy_managed(&stage, &source, &stage)?;
        recovery_json(&stage, &safe_path(&stage, MANIFEST)?, &manifest)?;
        verify_snapshot(&stage)?;
        publish(&root, stage_id, manifest, None)?;
        Self::load(root, lock)
    }

    fn load(root: PathBuf, lock: File) -> Result<Self> {
        let identity = identity(&root)?;
        let database = safe_path(&root, DATABASE)?;
        // A crashed SQLite write may leave a hot rollback journal. Allow SQLite to
        // roll it back before read-only verification, only after settling file recovery.
        let journal = safe_path(&root, "data/knowledge.db-journal")?;
        if journal.exists() {
            let check = content::open(&database)?;
            let _: i64 = check.query_row("PRAGMA schema_version", [], |row| row.get(0))?;
        }
        configuration(&root)?;
        safe_path(&root, STATE)?;
        let (revision, data) = content::prepare_active(&database, identity.id)?;
        let conn = content::open(&database)?;
        let covered = auto_covered(&root, identity.id, &revision).unwrap_or(false);
        Ok(Self {
            conn: Some(conn),
            data,
            _lock: lock,
            root,
            token: Uuid::new_v4().to_string(),
            identity,
            last_auto_day: None,
            last_covered: covered.then_some(revision),
            retry_at: None,
        })
    }

    pub fn session(&mut self) -> Result<Session> {
        let conn = self
            .conn
            .as_ref()
            .ok_or_else(|| err("请关闭并重新打开工作区，检查恢复事务"))?;
        let (theme, settings) = configuration(&self.root)?;
        let (view, warning) = match object(&self.root, STATE) {
            Ok(view) => (view, None),
            Err(error) => (
                json!({}),
                Some(format!("无法读取浏览状态，已使用默认视图。{error}")),
            ),
        };
        Ok(Session {
            path: self.root.display().to_string(),
            identity: self.identity.clone(),
            token: self.token.clone(),
            content: self.data.clone(),
            revision: content::revision(conn)?,
            theme,
            settings,
            view,
            warning,
        })
    }

    pub fn save(&mut self, patch: content::ContentPatch, expected: &str) -> Result<String> {
        let conn = self
            .conn
            .as_mut()
            .ok_or_else(|| err("请重新打开工作区，检查恢复事务"))?;
        content::write(conn, &mut self.data, patch, expected)
    }

    pub fn preferences(&mut self, kind: &str, mut data: Value) -> Result<()> {
        if self.conn.is_none() {
            return Err(err("工作区暂不可写"));
        }
        if !data.is_object() {
            return Err(err("配置必须是 JSON 对象"));
        }
        let (mut theme, settings) = match kind {
            "view" => return write_json(&safe_path(&self.root, STATE)?, &data),
            "theme" => (data, configuration(&self.root)?.1),
            "configuration" => (data["theme"].take(), data["settings"].take()),
            _ => return Err(err("未知配置类别")),
        };
        if !theme.is_object() || !settings.is_object() {
            return Err(err("主题和工作区偏好必须是 JSON 对象"));
        }
        // Commit the effective pair with one atomic replacement. Keep the
        // separate settings file as the fallback for existing v2 snapshots.
        theme[THEME_SETTINGS] = settings;
        write_json(&safe_path(&self.root, THEME)?, &theme)
    }

    pub fn export(
        &self,
        path: &Path,
        data: &[u8],
        overwrite: bool,
        format: ExportFormat,
    ) -> Result<()> {
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .ok_or_else(|| err("请选择导出位置"))?;
        let file = path.file_name().ok_or_else(|| err("请输入导出文件名"))?;
        let extension = match format {
            ExportFormat::Json => "json",
            ExportFormat::Markdown => "md",
        };
        if file.to_string_lossy().contains(':')
            || !path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case(extension))
        {
            return Err(err(format!("请选择 .{extension} 导出文件")));
        }
        let destination = fs::canonicalize(parent)?.join(file);
        if protected_exchange_path(&destination, &self.root)
            || fs::canonicalize(&destination)
                .is_ok_and(|existing| protected_exchange_path(&existing, &self.root))
        {
            return Err(err("请选择其他导出位置。工作区和备份的受管文件受保护"));
        }
        atomic_file(&destination, data, overwrite)
    }

    fn snapshot(&self, kind: &str) -> Result<(PathBuf, Manifest)> {
        if self.conn.is_none() {
            return Err(err("工作区暂不可用"));
        }
        let group = if kind == "auto" { "auto" } else { "manual" };
        let parent = safe_path(&self.root, &format!("backups/{group}"))?;
        fs::create_dir_all(&parent)?;
        let temporary = tempfile::Builder::new()
            .prefix(".pending-")
            .tempdir_in(&parent)?;
        let candidate = temporary.path();
        let id = Uuid::new_v4();
        for path in FILES {
            if path == STATE && object(&self.root, STATE).is_err() {
                let path = safe_path(candidate, STATE)?;
                fs::create_dir_all(path.parent().unwrap())?;
                write_json(&path, &json!({}))?;
            } else {
                atomic_copy(&safe_path(&self.root, path)?, &safe_path(candidate, path)?)?;
            }
        }
        let manifest = fresh_manifest(candidate, self.identity.id, kind, id)?;
        write_json(&safe_path(candidate, MANIFEST)?, &manifest)?;
        verify_snapshot(candidate)?;
        let final_path = parent.join(id.to_string());
        fs::rename(candidate, &final_path)?;
        Ok((final_path, manifest))
    }

    pub fn copy_backup(&self, source: PathBuf, directory: PathBuf) -> Result<PathBuf> {
        let source = fs::canonicalize(source)?;
        let manifest = verify_published_snapshot(&source)?;
        let group = if manifest.kind == "auto" {
            "auto"
        } else {
            "manual"
        };
        let relative = format!("backups/{group}/{}", manifest.snapshot_id);
        if manifest.workspace_id != self.identity.id
            || source != fs::canonicalize(safe_path(&self.root, &relative)?)?
        {
            return Err(err("请选择当前工作区备份列表中的快照"));
        }
        let directory = fs::canonicalize(directory)?;
        let target = safe_path(&directory, &format!("KnowAtlas-{}", manifest.snapshot_id))?;
        if protected_exchange_path(&target, &self.root)
            || directory
                .ancestors()
                .any(|p| p.join(MANIFEST).is_file() && p.join(IDENTITY).is_file())
        {
            return Err(err("请选择备份快照及工作区受管目录以外的存放位置"));
        }
        let check_existing = || -> Result<PathBuf> {
            if verify_published_snapshot(&target).is_ok_and(|existing| existing == manifest) {
                return Ok(target.clone());
            }
            Err(err("目标已存在同名文件或不同的副本，请选择其他目录"))
        };
        if target.try_exists()? {
            return check_existing();
        }
        let temp = tempfile::Builder::new()
            .prefix(".pending-")
            .tempdir_in(&directory)?;
        for file in FILES.into_iter().chain([MANIFEST]) {
            atomic_copy(&safe_path(&source, file)?, &safe_path(temp.path(), file)?)?;
        }
        if verify_snapshot(temp.path())? != manifest {
            return Err(err("备份副本与所选快照不一致"));
        }
        match fs::rename(temp.path(), &target) {
            Ok(()) => Ok(target),
            Err(_) if target.exists() => check_existing(),
            Err(error) => Err(error.into()),
        }
    }

    fn auto(&mut self) -> Result<Value> {
        let conn = self.conn.as_ref().ok_or_else(|| err("工作区暂不可用"))?;
        let revision = content::revision(conn)?;
        let day = Local::now().format("%Y-%m-%d").to_string();
        if !content::has_commits(conn, &revision)?
            || self.last_covered.as_ref() == Some(&revision)
            || self.last_auto_day.as_ref() == Some(&day)
            || self.retry_at.is_some_and(|retry| Instant::now() < retry)
        {
            return Ok(Value::Null);
        }
        match self.snapshot("auto") {
            Ok((_, manifest)) => {
                self.last_auto_day = Some(day);
                self.last_covered = Some(manifest.revision);
                self.retry_at = None;
                rotate(&self.root);
                Ok(json!("自动备份已完成"))
            }
            Err(e) => {
                self.retry_at = Some(Instant::now() + Duration::from_secs(300));
                Err(err(format!("自动备份失败。{e}")))
            }
        }
    }

    fn restore(&mut self, source: PathBuf) -> Result<Value> {
        let source = fs::canonicalize(source)?;
        let manifest = verify_published_snapshot(&source)?;
        if manifest.workspace_id != self.identity.id {
            return Err(err("备份不属于当前工作区"));
        }
        let (_, protected) = self.snapshot("protected")?;
        let (stage_id, stage) = prepare_stage(&self.root)?;
        copy_managed(&stage, &source, &stage)?;
        recovery_json(&stage, &safe_path(&stage, MANIFEST)?, &manifest)?;
        verify_snapshot(&stage)?;
        drop(self.conn.take());
        let result = publish(&self.root, stage_id, manifest, Some(protected));
        if !safe_path(&self.root, MARKER)?.exists() {
            let path = safe_path(&self.root, DATABASE)?;
            let (_, data) = content::prepare_active(&path, self.identity.id)?;
            self.conn = Some(content::open(&path)?);
            self.data = data;
        }
        result?;
        self.identity = identity(&self.root)?;
        self.token = Uuid::new_v4().to_string();
        self.last_auto_day = None;
        let conn = self
            .conn
            .as_ref()
            .ok_or_else(|| err("无法重新打开恢复后的工作区"))?;
        self.last_covered = content::revision(conn).ok().filter(|revision| {
            auto_covered(&self.root, self.identity.id, revision).unwrap_or(false)
        });
        self.retry_at = None;
        Ok(serde_json::to_value(self.session()?)?)
    }

    pub fn backups(&mut self, kind: &str, source: Option<PathBuf>) -> Result<Value> {
        match kind {
            "auto" => self.auto(),
            "manual" | "protected" => Ok(json!(self.snapshot(kind)?.0)),
            "latest" => {
                let mut candidates = backup_headers(&self.root, "manual")?;
                candidates.extend(backup_headers(&self.root, "auto")?);
                let mut valid: Vec<_> = candidates
                    .into_iter()
                    .filter_map(|(path, entry)| {
                        let manifest = entry.ok()?;
                        (manifest.workspace_id == self.identity.id).then_some((path, manifest))
                    })
                    .collect();
                valid.sort_by(|a, b| b.1.created_at.cmp(&a.1.created_at));
                for (path, manifest) in valid {
                    if verify_files(&path, &manifest).is_ok() {
                        return Ok(
                            json!({ "createdAt": manifest.created_at, "revision": manifest.revision }),
                        );
                    }
                }
                Ok(Value::Null)
            }
            "list" => {
                let mut rows = Vec::new();
                for group in ["auto", "manual"] {
                    for (path, result) in backup_entries(&self.root, group)? {
                        rows.push(match result {
                            Ok(m) => json!({ "path": path, "createdAt": m.created_at, "kind": m.kind,
                                "dataVersion": m.data_version, "revision": m.revision, "valid": m.workspace_id == self.identity.id }),
                            Err(error) => json!({ "path": path, "kind": group, "valid": false, "error": error.to_string() }),
                        });
                    }
                }
                rows.sort_by(|a, b| b["createdAt"].as_str().cmp(&a["createdAt"].as_str()));
                Ok(json!(rows))
            }
            "restore" => self.restore(source.ok_or_else(|| err("请选择备份"))?),
            _ => Err(err("未知备份操作")),
        }
    }
}

fn auto_covered(root: &Path, workspace: Uuid, revision: &str) -> Result<bool> {
    let parent = safe_path(root, "backups/auto")?;
    if !parent.exists() {
        return Ok(false);
    }
    for entry in fs::read_dir(parent)? {
        let entry = entry?;
        let Ok(id) = Uuid::parse_str(&entry.file_name().to_string_lossy()) else {
            continue;
        };
        let relative = format!("backups/auto/{id}/{MANIFEST}");
        let Ok(candidate) =
            safe_path(root, &relative).and_then(|path| read_json::<Manifest>(&path))
        else {
            continue;
        };
        if candidate.snapshot_id == id
            && candidate.workspace_id == workspace
            && candidate.revision == revision
            && candidate.kind == "auto"
            && verify_snapshot(&entry.path()).is_ok()
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn backup_entries(root: &Path, group: &str) -> Result<Vec<(PathBuf, Result<Manifest>)>> {
    Ok(backup_headers(root, group)?
        .into_iter()
        .map(|(path, header)| {
            let checked = header.and_then(|manifest| {
                verify_files(&path, &manifest)?;
                Ok(manifest)
            });
            (path, checked)
        })
        .collect())
}

fn backup_headers(root: &Path, group: &str) -> Result<Vec<(PathBuf, Result<Manifest>)>> {
    let path = safe_path(root, &format!("backups/{group}"))?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let mut found = Vec::new();
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let Ok(id) = Uuid::parse_str(&entry.file_name().to_string_lossy()) else {
            continue;
        };
        let checked = safe_path(root, &format!("backups/{group}/{id}"));
        let result = checked
            .and_then(|path| read_json::<Manifest>(&safe_path(&path, MANIFEST)?))
            .and_then(|m| {
                if m.snapshot_id == id
                    && (m.kind == group || (group == "manual" && m.kind == "protected"))
                {
                    Ok(m)
                } else {
                    Err(err("快照标识或类型与所在目录不一致"))
                }
            });
        found.push((entry.path(), result));
    }
    Ok(found)
}

fn rotate(root: &Path) {
    let Ok(entries) = backup_entries(root, "auto") else {
        return;
    };
    let mut auto: Vec<_> = entries
        .into_iter()
        .filter_map(|(p, m)| m.ok().map(|m| (p, m)))
        .filter(|(_, m)| m.kind == "auto")
        .collect();
    auto.sort_by(|a, b| b.1.created_at.cmp(&a.1.created_at));
    for (path, _) in auto.into_iter().skip(10) {
        // Retire the manifest first so an interrupted removal won't appear as a valid snapshot.
        if remove_file(&path.join(MANIFEST)).is_err() {
            continue;
        }
        for file in FILES {
            let _ = safe_path(&path, file).and_then(|p| remove_file(&p));
        }
        for dir in ["data", "config", "state"] {
            remove_empty(&path.join(dir));
        }
        remove_empty(&path);
    }
}

#[cfg(test)]
mod tests;
