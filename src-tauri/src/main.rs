#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod content;
mod workspace;

use std::{error::Error, path::PathBuf, sync::Mutex};
use workspace::Workspace;

type Result<T> = std::result::Result<T, Box<dyn Error + Send + Sync>>;
fn err(message: impl Into<String>) -> Box<dyn Error + Send + Sync> {
    message.into().into()
}

#[derive(Default)]
struct App(Mutex<Option<Workspace>>);
type Reply<T> = std::result::Result<T, String>;

async fn blocking<T: Send + 'static>(job: impl FnOnce() -> Result<T> + Send + 'static) -> Reply<T> {
    tauri::async_runtime::spawn_blocking(job)
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn pick(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    kind: String,
    suggested: Option<String>,
) -> Reply<Option<PathBuf>> {
    blocking(move || {
        use tauri::Manager;
        let state = app.state::<App>();
        let root = state
            .0
            .lock()
            .map_err(|_| err("工作区服务已停止"))?
            .as_ref()
            .map(|workspace| workspace.root.clone());
        let mut dialog = rfd::FileDialog::new().set_parent(&window);
        if let Some(root) = root {
            let start = if kind == "backupDirectory" {
                root.parent().unwrap_or(&root)
            } else {
                &root
            };
            dialog = dialog.set_directory(start);
        }
        let path = match kind.as_str() {
            "directory" => dialog.set_title("选择 KnowAtlas 目录").pick_folder(),
            "backupDirectory" => dialog.set_title("选择备份副本的存放目录").pick_folder(),
            "import" => dialog
                .set_title("导入 KnowAtlas JSON")
                .add_filter("KnowAtlas JSON", &["json"])
                .pick_file(),
            "export" => dialog
                .set_title("导出 KnowAtlas JSON")
                .add_filter("KnowAtlas JSON", &["json"])
                .set_file_name(suggested.unwrap_or_else(|| "KnowAtlas.json".into()))
                .save_file(),
            "markdown" => dialog
                .set_title("导出 Markdown 大纲")
                .add_filter("Markdown", &["md"])
                .set_file_name(suggested.unwrap_or_else(|| "KnowAtlas.md".into()))
                .save_file(),
            _ => return Err(err("无效的选择器")),
        };
        Ok(path)
    })
    .await
}

#[tauri::command]
async fn session(
    app: tauri::AppHandle,
    action: String,
    path: Option<PathBuf>,
    name: Option<String>,
    source: Option<PathBuf>,
    patch: Option<content::ContentPatch>,
) -> Reply<Option<workspace::Session>> {
    use tauri::Manager;
    blocking(move || {
        let app = app.state::<App>();
        let mut current = app.0.lock().map_err(|_| err("工作区服务已停止"))?;
        if action == "close" {
            *current = None;
            return Ok(None);
        }
        let path = path.ok_or_else(|| err("请选择目录"))?;
        if action == "open" {
            if let Some(existing) = current.as_mut() {
                if std::fs::canonicalize(&path)? == existing.root {
                    return Ok(Some(existing.session()?));
                }
            }
        }
        let mut workspace = match action.as_str() {
            "open" => Workspace::open(path)?,
            "create" => {
                let name = name.ok_or_else(|| err("请输入名称"))?;
                match patch {
                    Some(patch) => Workspace::create_imported(path, &name, patch)?,
                    None => Workspace::create(path, &name)?,
                }
            }
            "standalone" => {
                Workspace::standalone(path, source.ok_or_else(|| err("请选择备份目录"))?)?
            }
            _ => return Err(err("无效的工作区操作")),
        };
        let value = workspace.session()?;
        *current = Some(workspace);
        Ok(Some(value))
    })
    .await
}

async fn with_workspace<T: Send + 'static>(
    app: tauri::AppHandle,
    token: String,
    job: impl FnOnce(&mut Workspace) -> Result<T> + Send + 'static,
) -> Reply<T> {
    use tauri::Manager;
    blocking(move || {
        let state = app.state::<App>();
        let mut current = state.0.lock().map_err(|_| err("工作区服务已停止"))?;
        let workspace = current
            .as_mut()
            .filter(|w| w.token == token)
            .ok_or_else(|| err("工作区已切换"))?;
        job(workspace)
    })
    .await
}

#[tauri::command]
async fn save_content(
    app: tauri::AppHandle,
    token: String,
    patch: content::ContentPatch,
    revision: String,
) -> Reply<String> {
    with_workspace(app, token, move |workspace| {
        workspace.save(patch, &revision)
    })
    .await
}

#[tauri::command]
async fn save_preferences(
    app: tauri::AppHandle,
    token: String,
    kind: String,
    data: serde_json::Value,
) -> Reply<()> {
    with_workspace(app, token, move |workspace| {
        workspace.preferences(&kind, data)
    })
    .await
}

#[tauri::command]
async fn backups(
    app: tauri::AppHandle,
    token: String,
    kind: String,
    source: Option<PathBuf>,
) -> Reply<serde_json::Value> {
    with_workspace(app, token, move |workspace| {
        workspace.backups(&kind, source)
    })
    .await
}

#[tauri::command]
async fn copy_backup(
    app: tauri::AppHandle,
    token: String,
    source: PathBuf,
    directory: PathBuf,
) -> Reply<PathBuf> {
    with_workspace(app, token, move |workspace| {
        workspace.copy_backup(source, directory)
    })
    .await
}

#[tauri::command]
async fn check_backup(source: PathBuf) -> Reply<serde_json::Value> {
    blocking(move || workspace::check_backup(source)).await
}

#[tauri::command]
async fn read_exchange(path: PathBuf) -> Reply<String> {
    use std::io::Read;
    blocking(move || {
        let mut bytes = Vec::new();
        std::fs::File::open(path)?
            .take(32 * 1024 * 1024 + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() > 32 * 1024 * 1024 {
            return Err(err("JSON 超出 32 MiB。请选择较小的文件"));
        }
        String::from_utf8(bytes).map_err(|_| err("JSON 必须使用 UTF-8 编码"))
    })
    .await
}

#[tauri::command]
async fn write_exchange(
    app: tauri::AppHandle,
    token: String,
    path: PathBuf,
    data: String,
    overwrite: bool,
    format: Option<workspace::ExportFormat>,
) -> Reply<()> {
    with_workspace(app, token, move |workspace| {
        workspace.export(
            &path,
            data.as_bytes(),
            overwrite,
            format.unwrap_or_default(),
        )
    })
    .await
}

fn main() {
    tauri::Builder::default()
        .manage(App::default())
        .invoke_handler(tauri::generate_handler![
            pick,
            session,
            save_content,
            save_preferences,
            backups,
            copy_backup,
            check_backup,
            read_exchange,
            write_exchange
        ])
        .run(tauri::generate_context!())
        .expect("KnowAtlas could not start");
}
