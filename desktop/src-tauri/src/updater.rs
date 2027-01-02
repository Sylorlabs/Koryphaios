// Self-update machinery: manifest check, download progress, install, and the
// restart handoff. Discovery is advisory; installation rechecks the configured
// official manifest and confirms it still offers the exact displayed version.

use tauri::Emitter;

use crate::backend_runtime::kill_backend;
use crate::{background_service, desktop_lifecycle};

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
        Ok(UpdateCheckResult {
            available: true,
            version: Some(update.version.clone()),
            notes: update.body.clone(),
            pub_date: update.date.as_ref().map(|d| d.to_string()),
        })
    } else {
        Ok(UpdateCheckResult {
            available: false,
            version: None,
            notes: None,
            pub_date: None,
        })
    }
}

fn require_expected_update_version(expected: &str, offered: &str) -> Result<(), String> {
    if expected.is_empty() || expected != offered {
        return Err("Update offer changed. Check for updates again before installing.".to_string());
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn install_update(
    app: tauri::AppHandle,
    expected_version: String,
) -> Result<(), String> {
    if cfg!(debug_assertions) {
        return Err("updates are disabled in development builds".to_string());
    }
    use tauri_plugin_updater::UpdaterExt;

    // The official offer may have changed or been withdrawn since discovery.
    // Never install an older cached offer or silently substitute a new version.
    let updater = app
        .updater_builder()
        .on_before_exit(prepare_desktop_update)
        .build()
        .map_err(|e| e.to_string())?;
    let mut update = updater
        .check()
        .await
        .map_err(|e| e.to_string())?
        .ok_or("no update available")?;
    require_expected_update_version(&expected_version, &update.version)?;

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

#[cfg(test)]
mod tests {
    use super::require_expected_update_version;

    #[test]
    fn installation_requires_the_exact_offered_version() {
        assert!(require_expected_update_version("0.5.0", "0.5.0").is_ok());
        assert!(require_expected_update_version("0.5.0", "0.5.1").is_err());
        assert!(require_expected_update_version("0.5.1", "0.5.0").is_err());
        assert!(require_expected_update_version("", "0.5.0").is_err());
    }
}
