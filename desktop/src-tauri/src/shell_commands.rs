// Tauri commands exposed to the frontend: backend/app status reads, file
// dialogs, and the small filesystem commands behind project creation and
// import.

use tauri_plugin_dialog::DialogExt;

use crate::backend_runtime::{classify_startup, StartupWait};
use crate::config::AppConfig;
use crate::{lifecycle_platform, local_voice};

#[tauri::command]
pub(crate) fn get_backend_url() -> String {
    AppConfig::get().backend_url()
}

/// The frontend health sentinel's second signal when /api/health is
/// unanswered: Some(startup progress) while the background-service backend is
/// alive mid-boot, None when there is no live startup to wait on. Browser and
/// dev mode always get None (no known data dir, no marker).
#[tauri::command]
pub(crate) fn get_backend_startup_status() -> Option<serde_json::Value> {
    let status = crate::config::read_startup_status()?;
    let pid_alive = lifecycle_platform::process_alive(status.pid);
    // Staleness is only meaningful relative to a launch; for this on-demand
    // query the marker just has to name a live process.
    let launched_at_ms = status.updated_at.saturating_add(5_000);
    match classify_startup(Some(&status), pid_alive, launched_at_ms) {
        StartupWait::KeepWaiting { phase, detail } => {
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            Some(serde_json::json!({
                "phase": phase,
                "detail": detail,
                "elapsedMs": now_ms.saturating_sub(status.started_at),
                "startedAt": status.started_at,
            }))
        }
        _ => None,
    }
}

#[tauri::command]
pub(crate) fn get_websocket_url() -> String {
    AppConfig::get().websocket_url()
}

#[tauri::command]
pub(crate) fn get_app_version() -> String {
    AppConfig::get().app.version.clone()
}
// Open folder dialog to select a directory for new project
#[tauri::command]
pub(crate) async fn select_folder_dialog(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let result = app
        .dialog()
        .file()
        .set_title("Select Folder Location")
        .blocking_pick_folder();

    Ok(result.map(|p| p.to_string()))
}

// Pick one or more files to reference in the composer (@path)
#[tauri::command]
pub(crate) async fn select_files_dialog(app: tauri::AppHandle) -> Result<Option<Vec<String>>, String> {
    let result = app
        .dialog()
        .file()
        .set_title("Select files to reference")
        .blocking_pick_files();

    Ok(result.map(|paths| paths.into_iter().map(|p| p.to_string()).collect()))
}

// Pick a voice model. The filter names the formats the local runtimes can load
// rather than one vendor's layout, and the picker stays open on rejection so a
// wrong file can be replaced without starting over.
#[tauri::command]
pub(crate) async fn select_voice_model_dialog(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let picked = app
        .dialog()
        .file()
        .set_title("Select a voice model")
        .add_filter(
            "Voice models",
            &[
                "bin",
                "onnx",
                "pt",
                "pth",
                "ckpt",
                "safetensors",
                "gguf",
                "npz",
            ],
        )
        .blocking_pick_file();
    let Some(path) = picked else {
        return Ok(None);
    };
    let path = std::path::PathBuf::from(path.to_string());
    let format = local_voice::detect_format(&path);
    if format == local_voice::VoiceModelFormat::Unknown {
        return Err(local_voice::unknown_format_message(&path));
    }
    Ok(Some(path.to_string_lossy().into_owned()))
}

// Create a new project folder at the specified path
#[tauri::command]
pub(crate) fn create_project_folder(parent_path: String, project_name: String) -> Result<String, String> {
    use std::fs;
    use std::path::PathBuf;

    let parent = PathBuf::from(&parent_path);
    if !parent.exists() {
        return Err("Parent directory does not exist".to_string());
    }

    if !parent.is_dir() {
        return Err("Parent path is not a directory".to_string());
    }

    // Sanitize project name for filesystem
    let sanitized_name: String = project_name
        .chars()
        .filter(|c| c.is_alphanumeric() || *c == ' ' || *c == '-' || *c == '_')
        .collect::<String>()
        .trim()
        .replace(' ', "_");

    if sanitized_name.is_empty() {
        return Err("Invalid project name".to_string());
    }

    let project_path = parent.join(&sanitized_name);

    if project_path.exists() {
        return Err("A folder with this name already exists".to_string());
    }

    fs::create_dir_all(&project_path).map_err(|e| format!("Failed to create folder: {}", e))?;

    Ok(project_path.to_string_lossy().to_string())
}

// Read folder contents for project import
#[derive(serde::Serialize)]
pub(crate) struct FileEntry {
    path: String,
    content: Option<String>,
}

#[derive(serde::Serialize)]
pub(crate) struct FolderContents {
    folder_name: String,
    files: Vec<FileEntry>,
}

#[tauri::command]
pub(crate) fn read_folder_contents(folder_path: String) -> Result<FolderContents, String> {
    use std::fs;
    use std::path::Path;

    let path = Path::new(&folder_path);
    if !path.exists() {
        return Err("Folder does not exist".to_string());
    }
    if !path.is_dir() {
        return Err("Path is not a directory".to_string());
    }

    let folder_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("Project")
        .to_string();

    // Key files to read content from
    let key_files: &[&str] = &[
        "README.md",
        "readme.md",
        "Readme.md",
        "README.txt",
        "readme.txt",
        "package.json",
        "Cargo.toml",
        "pyproject.toml",
        "go.mod",
        ".env.example",
        "main.py",
        "main.js",
        "index.js",
    ];

    let mut files = Vec::new();

    fn visit_dir(
        dir: &Path,
        base: &Path,
        files: &mut Vec<FileEntry>,
        key_files: &[&str],
    ) -> Result<(), String> {
        let entries = fs::read_dir(dir).map_err(|e| format!("Failed to read directory: {}", e))?;

        for entry in entries {
            let entry = entry.map_err(|e| format!("Failed to read entry: {}", e))?;
            let path = entry.path();
            let relative_path = path.strip_prefix(base).unwrap_or(&path);
            let relative_str = relative_path.to_string_lossy().to_string();

            if path.is_dir() {
                // Recursively visit subdirectories (limit depth by checking path components)
                if relative_path.components().count() < 3 {
                    visit_dir(&path, base, files, key_files)?;
                }
            } else {
                let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");

                // Check if this is a key file we want to read
                let is_key_file = key_files.iter().any(|k| file_name.eq_ignore_ascii_case(k));

                let content = if is_key_file {
                    // Read content for key files (limit size)
                    match fs::read_to_string(&path) {
                        Ok(text) => {
                            let max_len = 8000;
                            if text.len() > max_len {
                                // Truncate by CHAR boundary, not byte boundary —
                                // slicing at an arbitrary byte index panics if
                                // it lands inside a multi-byte UTF-8 sequence.
                                let truncated: String = text.chars().take(max_len).collect();
                                Some(truncated + "\n... (truncated)")
                            } else {
                                Some(text)
                            }
                        }
                        Err(_) => None,
                    }
                } else {
                    None
                };

                files.push(FileEntry {
                    path: relative_str,
                    content,
                });
            }
        }

        Ok(())
    }

    visit_dir(path, path, &mut files, key_files)?;

    // Limit total files to prevent overwhelming the UI
    if files.len() > 1000 {
        files.truncate(1000);
    }

    Ok(FolderContents { folder_name, files })
}

/// Check whether a filesystem path exists (file or directory). Used by the
/// frontend to prune recent-project entries whose folder has been moved or
/// deleted outside Koryphaios.
#[tauri::command]
pub(crate) fn path_exists(path: String) -> bool {
    std::path::Path::new(&path).exists()
}
