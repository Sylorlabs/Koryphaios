// Self-update machinery: manifest check, download progress, install, and the
// restart handoff. The cached Update is shared between `check_for_updates`
// and `install_update` so the install click does not re-fetch the manifest.

use std::sync::Mutex;
use tauri::Emitter;

use crate::backend_runtime::kill_backend;
use crate::{background_service, desktop_lifecycle};

// Cached updater so install_update doesn't re-fetch the manifest every click.
// tauri_plugin_updater::Update is not Clone, so we hold it behind a Mutex.
static CACHED_UPDATE: Mutex<Option<tauri_plugin_updater::Update>> = Mutex::new(None);

// Download timeout: 137 MB at 1 Mbps takes roughly 18 minutes; allow 30
// minutes while still preventing a stalled download from hanging forever
// (tauri-plugin-updater hardcodes Update.timeout = None on check()).
const UPDATE_DOWNLOAD_TIMEOUT_SECS: u64 = 30 * 60;

#[derive(serde::Serialize)]
pub(crate) struct UpdateCheckResult {
    available: bool,
    version: Option<String>,
    notes: Option<String>,
    pub_date: Option<String>,
}
fn prepare_desktop_update() {
    // Installation was already approved in the update dialog. In particular,
    // Windows installers exit with code 0 rather than Tauri's restart code.
    desktop_lifecycle::approve_exit(true);
    kill_backend();
    background_service::prepare_for_update();
}

/// Launch-time auto-install is allowed only for an interactive packaged launch.
/// Background/login-item launches, development builds, and the explicit
/// `KORY_DISABLE_AUTO_UPDATE=1` opt-out must never restart underneath a user.
#[tauri::command]
pub(crate) fn should_auto_update_at_launch() -> bool {
    if cfg!(debug_assertions) || desktop_lifecycle::starts_in_background() {
        return false;
    }
    !matches!(std::env::var("KORY_DISABLE_AUTO_UPDATE").as_deref(), Ok("1"))
}

#[tauri::command]
pub(crate) async fn check_for_updates(app: tauri::AppHandle) -> Result<UpdateCheckResult, String> {
    if cfg!(debug_assertions) {
        return Err("updates are disabled in development builds".to_string());
    }
    use tauri_plugin_updater::UpdaterExt;
    let updater = app
        .updater_builder()
        .on_before_exit(prepare_desktop_update)
        .build()
        .map_err(|e| e.to_string())?;
    let update = updater.check().await.map_err(|e| e.to_string())?;
    if let Some(update) = update {
        // Cache the Update so install_update can use it without re-fetching
        // the manifest (saves ~0.5–2s and a network round-trip per install click).
        if let Ok(mut cache) = CACHED_UPDATE.lock() {
            *cache = Some(update);
        }
        // Re-acquire to read version/notes/date for the response.
        let cache = CACHED_UPDATE.lock().map_err(|e| e.to_string())?;
        let cached = cache.as_ref().ok_or("update vanished from cache")?;
        Ok(UpdateCheckResult {
            available: true,
            version: Some(cached.version.clone()),
            notes: cached.body.clone(),
            pub_date: cached.date.as_ref().map(|d| d.to_string()),
        })
    } else {
        // No update — clear any stale cache.
        if let Ok(mut cache) = CACHED_UPDATE.lock() {
            *cache = None;
        }
        Ok(UpdateCheckResult {
            available: false,
            version: None,
            notes: None,
            pub_date: None,
        })
    }
}

#[tauri::command]
pub(crate) async fn install_update(app: tauri::AppHandle) -> Result<(), String> {
    if cfg!(debug_assertions) {
        return Err("updates are disabled in development builds".to_string());
    }
    use tauri_plugin_updater::UpdaterExt;

    // Try the cached Update from check_for_updates first; only re-fetch if the
    // cache is empty (e.g. the user clicked Install without a prior check, or
    // the app was restarted and the static was cleared).
    let update_opt = CACHED_UPDATE.lock().ok().and_then(|mut c| c.take());
    let mut update = match update_opt {
        Some(u) => u,
        None => {
            let updater = app
                .updater_builder()
                .on_before_exit(prepare_desktop_update)
                .build()
                .map_err(|e| e.to_string())?;
            updater
                .check()
                .await
                .map_err(|e| e.to_string())?
                .ok_or("no update available")?
        }
    };

    // tauri-plugin-updater 2.10.1 hardcodes `Update.timeout = None` when it
    // builds the Update in check(). The field is pub, so we set it here to
    // prevent a stalled download from blocking forever (the root cause of
    // "updates take a decade").
    update.timeout = Some(std::time::Duration::from_secs(UPDATE_DOWNLOAD_TIMEOUT_SECS));

    // Wire the on_chunk callback to emit real progress events to the frontend.
    // The plugin does NOT auto-emit these from download_and_install — without
    // this, the UI shows a spinner with no progress bar for the whole download.
    let app_handle = app.clone();
    update
        .download_and_install(
            move |chunk_length, content_length| {
                let _ = app_handle.emit(
                    "tauri://update-download-progress",
                    serde_json::json!({
                        "chunkLength": chunk_length,
                        "contentLength": content_length,
                    }),
                );
            },
            || {
                // on_download_finish: the plugin verifies the signature and
                // installs the bytes. On Linux it replaces the AppImage file
                // in place; on macOS it swaps the .app bundle; on Windows it
                // shells out to the NSIS/MSI installer.
            },
        )
        .await
        .map_err(|e| e.to_string())?;

    // download_and_install has already installed the update. On Windows the
    // NSIS/MSI installer relaunches the app itself (we must NOT call restart
    // there or we race the installer). On Linux/macOS the file is replaced
    // and we need to restart into the new binary. request_restart() triggers
    // a clean ExitRequested → Exit → restart cycle via the event loop, which
    // is the safe path (app.restart() can skip cleanup when called off the
    // main thread).
    // The updater swapped in a bundle without the custom Finder icon. Put it
    // back before the restart so the Dock tile never shows the platter icon
    // in between; the relaunched app re-checks it either way.
    #[cfg(target_os = "macos")]
    let _ = app.run_on_main_thread(crate::menu_tray::install_bundle_icon);
    #[cfg(not(target_os = "windows"))]
    app.request_restart();

    Ok(())
}
