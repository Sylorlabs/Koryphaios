// Koryphaios desktop shell — the Tauri crate root.
//
// The library is split by duty:
//   backend_runtime  — bundled backend staging, login-service registration,
//                        readiness supervision, private logs, CORS narrowing
//   dev_backend      — dev-mode supervisor for a launcher-owned backend
//   updater          — self-update check/install and restart handoff
//   windowing        — launch placement, frameless zoom, display refit,
//                        window state, window commands
//   shell_commands   — Tauri commands: status reads, dialogs, fs commands
//   menu_tray        — macOS menu bar, system tray, icons,
//                        AppImage launcher
//   desktop_lifecycle / background_service / config / local_voice / the
//   voice runtimes / indexer / capture — pre-existing sibling modules
//
// `run()` below only wires those pieces together at app setup.

use tauri::{Manager, WindowEvent};

use config::{browser_host, AppConfig};
use error::log_error;

mod background_service;
mod backend_runtime;
#[cfg(any(target_os = "macos", test))]
mod bundle_icon;
mod config;
mod dev_backend;
mod desktop_lifecycle;
mod error;
mod indexer;
mod installed_browsers;
mod kory_capture;
mod lifecycle_platform;
mod local_voice;
mod menu_tray;
mod shell_commands;
mod updater;
mod voice_python;
mod webview_magnification;
mod windowing;
mod workspace_browser;
mod workspace_app_window;
mod workspace_app_window_fit;
mod workspace_simulators;

// Sibling modules reach these through the crate root (desktop_lifecycle calls
// kill_backend; the Windows background service opens the private log files).
#[allow(unused_imports)]
pub(crate) use backend_runtime::{kill_backend, open_private_backend_logs};

// Parakeet TDT runs on ONNX Runtime, which is not linked on Windows or on
// x86_64 macOS (ort-sys publishes no prebuilt binary for that target; see
// Cargo.toml). Everywhere else it is the real runtime.
#[cfg(not(any(target_os = "windows", all(target_os = "macos", target_arch = "x86_64"))))]
mod parakeet;
#[cfg(any(target_os = "windows", all(target_os = "macos", target_arch = "x86_64")))]
mod parakeet {
    use std::path::Path;

    pub fn validate(_primary: &Path) -> Result<(), String> {
        Err("Parakeet voice models need ONNX Runtime, which is not available on this platform.".to_string())
    }

    pub fn transcribe(_primary: &Path, _samples: &[f32], _sample_rate: usize) -> Result<String, String> {
        Err("Parakeet voice models need ONNX Runtime, which is not available on this platform.".to_string())
    }

    pub fn model_dir(primary: &Path) -> std::path::PathBuf {
        if primary.is_dir() {
            primary.to_path_buf()
        } else {
            primary.parent().map(std::path::Path::to_path_buf).unwrap_or_else(|| primary.to_path_buf())
        }
    }
}

// ONNX speech-to-text needs ONNX Runtime, which is not linked on Windows or
// on x86_64 macOS (see Cargo.toml). Everywhere else it is the real runtime.
#[cfg(not(any(target_os = "windows", all(target_os = "macos", target_arch = "x86_64"))))]
mod whisper_onnx;
#[cfg(any(target_os = "windows", all(target_os = "macos", target_arch = "x86_64")))]
mod whisper_onnx {
    //! Windows stand-in for the ONNX speech-to-text runtime.
    //!
    //! ONNX Runtime ships only execution-provider builds for Windows, and none of
    //! them has been verified here, so this build says so plainly instead of
    //! failing mid-recording. ggml and PyTorch voice models are unaffected.

    use std::path::{Path, PathBuf};

    use crate::local_voice::InstalledVoiceModel;

    const UNAVAILABLE: &str =
        "ONNX voice models are not available in this build of Koryphaios. Use a ggml or PyTorch voice model instead.";

    pub fn validate_onnx_model(_primary: &Path, _tokenizer: Option<PathBuf>) -> Result<(), String> {
        Err(UNAVAILABLE.to_string())
    }

    pub fn transcribe(
        _model: &InstalledVoiceModel,
        _samples: &[f32],
        _language: &str,
    ) -> Result<String, String> {
        Err(UNAVAILABLE.to_string())
    }
}

/// Called before initializing the desktop UI. Windows Task Scheduler invokes
/// this windowless supervisor after login; other OSes supervise the backend.
/// A one shot screen capture requested by the command line.
pub fn run_capture_if_requested() -> bool {
    kory_capture::run_if_requested()
}

pub fn run_background_service_if_requested() -> bool {
    background_service::run_if_requested()
}

pub fn run() {
    let mut context = tauri::generate_context!();
    if desktop_lifecycle::starts_in_background() {
        for window in &mut context.config_mut().app.windows {
            window.visible = false;
            window.focus = false;
        }
    }
    #[cfg(target_os = "linux")]
    {
        // Force X11 backend on Linux to ensure custom titlebar dragging works correctly
        // This is a known workaround for Tauri v2 / GTK issues on certain window managers
        if std::env::var("GDK_BACKEND").is_err() {
            std::env::set_var("GDK_BACKEND", "x11");
        }
        if let Err(error) = menu_tray::register_appimage_launcher() {
            eprintln!("[Koryphaios] Could not register AppImage launcher: {error}");
        }
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if !args.iter().any(|arg| arg == "--background") {
                if let Some(window) = app.get_window("main") {
                    // FOCUS-AUDIT (temporary): names the caller that raised the window.
                    eprintln!("[Koryphaios][focus-audit] single-instance show/focus args={args:?}");
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }
        }))
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            if let Some(webview) = app.get_webview("main") {
                webview_magnification::enable(&webview);
            }

            // Start the bundled backend service (resource-based, not embedded).
            let config = AppConfig::get();
            let app_handle = app.handle().clone();

            match backend_runtime::start_bundled_backend(&app_handle) {
                Ok(start) if start.owned => {
                    // Login-item registration is best-effort: a failure here
                    // must never abort the app launch.
                    if let Err(error) = lifecycle_platform::enable_login_guard(&app_handle) {
                        eprintln!("[Koryphaios] Warning: login guard registration failed: {error}");
                    }
                    let host = browser_host(&config.server.host).to_string();
                    let port = config.server.port;
                    let nav_handle = app_handle.clone();
                    let nav_host = host.clone();
                    let ready_handle = app_handle.clone();
                    let expected_bundle_hash = start.frontend_bundle_hash.clone();
                    tauri::async_runtime::spawn(async move {
                        let ready_result = backend_runtime::wait_for_backend_ready(
                            &nav_host,
                            port,
                            120_000,
                            None,
                            None,
                            expected_bundle_hash.clone(),
                            Some(&nav_handle),
                        )
                        .await;
                        match ready_result {
                            Err(e) => {
                                eprintln!("[Koryphaios] Warning: {}", e);
                                // Surface the initial readiness failure to the UI so
                                // the user sees the BackendDownOverlay instead of a
                                // blank WebView waiting for a navigation that never
                                // arrives.
                                backend_runtime::emit_backend_down(
                                    &nav_handle,
                                    "initial-timeout",
                                    format!("Backend did not become ready: {e}"),
                                    None,
                                );
                            }
                            Ok(actual_port) => {
                                // Keep the packaged UI on Tauri's local app origin.
                                // Navigating a native app to localhost makes macOS
                                // Screen Time treat it as a web site, so web limits
                                // can block Koryphaios rather than the app appearing
                                // under its own name. The frontend already obtains the
                                // local API/WS URLs through Tauri commands.
                                let pid = crate::config::read_service_endpoint().map(|(_, _, pid)| pid);
                                backend_runtime::emit_backend_ready(&ready_handle, pid, nav_host.clone(), actual_port);
                            }
                        }
                    });

                    // The OS supervises the service even after the UI quits.
                    // The frontend health sentinel reconnects after recovery.
                }
                Ok(_) => {
                    // Dev mode: the launcher owns the backend. But the Tauri
                    // app can outlive the launcher — when the terminal that ran
                    // `bun run dev` closes, the launcher dies and SIGTERMs its
                    // backend, while this process (detached, reparented to
                    // init/systemd) survives. Without a supervisor the app is
                    // left showing a dead UI over a dead port with no recovery.
                    //
                    // Start a dev-mode supervisor that polls /api/health and
                    // spawns `bun run src/server.ts` itself if the backend stays
                    // unreachable. While the launcher's backend is healthy it
                    // does nothing, so there's no conflict with a live launcher.
                    if let Some(backend_dir) = dev_backend::resolve_dev_backend_dir() {
                        let sup_handle = app_handle.clone();
                        let sup_host = browser_host(&config.server.host).to_string();
                        let sup_port = config.server.port;
                        tauri::async_runtime::spawn(async move {
                            dev_backend::dev_backend_supervisor(sup_handle, backend_dir, sup_host, sup_port)
                                .await;
                        });
                    } else {
                        println!(
                            "[Koryphaios] Dev mode: no bundled backend and no source tree found — launcher owns the backend"
                        );
                    }
                }
                Err(e) => match e {
                    backend_runtime::BundledBackendError::MissingResource(message) => {
                        // A release without its backend is not a functioning
                        // app. Fail startup instead of showing a frontend that
                        // can never authenticate, load data, or recover.
                        return Err(std::io::Error::other(format!(
                            "Failed to start bundled backend: {message}"
                        ))
                        .into());
                    }
                    backend_runtime::BundledBackendError::Service(message) => {
                        // The payload is intact but the service manager could
                        // not (re)start it — often a transient teardown race.
                        // Keep the app alive so the BackendDownOverlay reports
                        // it and the sentinel can recover later.
                        eprintln!(
                            "[Koryphaios] Warning: backend service did not start: {message}"
                        );
                        backend_runtime::emit_backend_down(
                            &app_handle,
                            "service-start-failed",
                            format!("Backend service did not start: {message}"),
                            None,
                        );
                    }
                },
            }

            // NOTE: Native menu bar is disabled for frameless window mode.
            // Koryphaios provides its own custom menu bar in the frontend.
            // The native menu is only created on macOS where it's expected,
            // but hidden on Linux/Windows for a cleaner frameless experience.
            #[cfg(target_os = "macos")]
            menu_tray::install_native_menu(app);

            // Set up system tray
            if let Err(e) = menu_tray::setup_system_tray(app.handle()) {
                log_error("system tray setup", &e);
                eprintln!("[Koryphaios] Warning: Failed to create system tray: {}", e);
                eprintln!("[Koryphaios] The app will continue without system tray support.");
            }

            // Get main window and ensure visibility
            if let Some(window) = app.get_window("main") {
                // Login startup keeps the session guard/tray available without
                // opening a window. A manual launch fills the current display's
                // usable work area without entering macOS fullscreen mode.
                if !desktop_lifecycle::starts_in_background() {
                    // Position while still hidden (the window starts hidden via
                    // `visible: false` in tauri.conf.json) so the first painted
                    // frame is already the work-area frame: no flash of the
                    // small centered window, and display selection cannot depend
                    // on a half-shown window.
                    windowing::fit_main_window_at_launch(&window);
                    // FOCUS-AUDIT (temporary): names the caller that raised the window.
                    eprintln!("[Koryphaios][focus-audit] launch show/focus");
                    let _ = window.show();
                    let _ = window.set_focus();
                    let _ = window.unminimize();
                    // Window managers and AppKit can still move a window as it
                    // maps, so confirm the frame now that it is on screen.
                    windowing::fit_main_window_at_launch(&window);
                }

                // Unplugging or re-arranging a display moves the window but
                // never resizes it, so the frame has to be repaired whenever
                // the layout changes underneath it.
                windowing::watch_display_changes(app.handle().clone());

                // The main view receives HTML file drops (dragDropEnabled: false).
                // Its workspace, Notes and composer decide which one owns a drop.

                // Relay fn/Globe key edges to the composer: macOS swallows
                // them before the webview, so voice push-to-talk needs this.
                #[cfg(target_os = "macos")]
                menu_tray::install_fn_key_monitor(&app.handle());
                #[cfg(target_os = "macos")]
                menu_tray::install_dock_icon();
                #[cfg(target_os = "macos")]
                menu_tray::install_bundle_icon();

                // On Linux/WebKitGTK, getUserMedia (microphone) is denied by
                // default unless the app handles the webview's permission-request
                // signal. Tauri 2.10 does not yet expose the wry permission
                // handler API, so connect directly to the WebKitGTK signal and
                // allow media permission requests. This unblocks the composer
                // microphone / voice input feature on Linux.
                #[cfg(target_os = "linux")]
                if let Some(webview_window) = app.get_webview("main") {
                    let _ = webview_window.with_webview(|webview| {
                        use webkit2gtk::{PermissionRequestExt, WebViewExt};
                        let webkit_webview = webview.inner();
                        webkit_webview.connect_permission_request(
                            |_wv, request: &webkit2gtk::PermissionRequest| {
                                // Allow all permission requests (microphone, camera,
                                // notifications, clipboard, etc.). The frontend
                                // already gates sensitive features behind explicit
                                // user toggles (e.g. Voice settings), so granting at
                                // the platform level only lifts the WebKitGTK
                                // default denial.
                                request.allow();
                                // Returning true means we handled the request.
                                true
                            },
                        );
                    });
                }

                // Persisting geometry on macOS queries `is_maximized()` from a
                // resize callback. On current macOS releases that query can
                // itself trigger another resize/style update, creating a tight
                // AppKit event loop before the WebView gets a chance to load.
                // Keep persistence on the other platforms; macOS can safely
                // use its normal initial window geometry until this is fixed
                // upstream in tao/wry.
                #[cfg(not(target_os = "macos"))]
                {
                    let app_handle = app.handle().clone();
                    window.on_window_event(move |event| {
                        match event {
                            WindowEvent::Resized(_) | WindowEvent::Moved(_) => {
                                if let Some(window) = app_handle.get_window("main") {
                                    // Don't save state if maximized
                                    if let Ok(false) = window.is_maximized() {
                                        if let Ok(state) = windowing::window_state(&window) {
                                            let _ = windowing::save_window_state(&app_handle, state);
                                        }
                                    }
                                }
                            }
                            _ => {}
                        }
                    });
                }
            }

            if let Err(error) = lifecycle_platform::install(app.handle()) {
                eprintln!("[Koryphaios] OS session confirmation is unavailable: {error}");
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // FOCUS-AUDIT (temporary): every OS focus transition of the main
            // window, so a stolen focus can be attributed to a caller above.
            if let WindowEvent::Focused(focused) = event {
                eprintln!(
                    "[Koryphaios][focus-audit] window Focused({focused}) active={:?}",
                    window.is_focused()
                );
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                if !desktop_lifecycle::exit_approved() {
                    api.prevent_close();
                    desktop_lifecycle::quit_requested(
                        window.app_handle(),
                        desktop_lifecycle::QuitEntry::WindowClose,
                    );
                }
            }
            if let WindowEvent::Destroyed = event {
                // Only development children belong to the window. The
                // installed login service remains available after UI exit.
                kill_backend();
            }
        })
        .invoke_handler(workspace_browser::main_only(tauri::generate_handler![
            workspace_browser::workspace_browser,
            workspace_browser::workspace_browser_action,
            installed_browsers::list_installed_browsers,
            installed_browsers::open_in_installed_browser,
            workspace_simulators::list_workspace_simulators,
            workspace_simulators::list_workspace_simulator_tools,
            workspace_simulators::check_workspace_simulator_toolchain,
            workspace_simulators::workspace_simulator_frame,
            workspace_simulators::workspace_simulator_frame_bin,
            workspace_simulators::workspace_simulator_input,
            workspace_simulators::list_workspace_simulator_create_options,
            workspace_simulators::create_workspace_simulator,
            workspace_simulators::boot_workspace_simulator,
            workspace_simulators::open_workspace_simulator_url,
            workspace_app_window::list_workspace_app_windows,
            workspace_app_window::begin_workspace_app_window_session,
            workspace_app_window::resize_workspace_app_window,
            workspace_app_window::end_workspace_app_window_session,
            workspace_app_window::workspace_app_window_frame,
            workspace_app_window::workspace_app_window_input,
            desktop_lifecycle::get_desktop_exit_request,
            desktop_lifecycle::resolve_desktop_exit,
            desktop_lifecycle::acknowledge_desktop_exit,
            shell_commands::get_backend_url,
            shell_commands::get_backend_startup_status,
            shell_commands::get_websocket_url,
            shell_commands::get_app_version,
            updater::should_auto_update_at_launch,
            windowing::show_main_window,
            windowing::is_window_expanded,
            #[cfg(target_os = "macos")]
            windowing::toggle_native_fullscreen,
            windowing::minimize_to_tray,
            windowing::minimize_window_cmd,
            windowing::toggle_maximize,
            windowing::close_window_cmd,
            shell_commands::select_folder_dialog,
            shell_commands::select_files_dialog,
            shell_commands::select_voice_model_dialog,
            local_voice::local_voice_model_status,
            local_voice::download_local_voice_model,
            local_voice::delete_local_voice_model,
            local_voice::attach_local_voice_model,
            local_voice::transcribe_local_voice,
            shell_commands::create_project_folder,
            shell_commands::read_folder_contents,
            shell_commands::path_exists,
            indexer::search_codebase,
            updater::check_for_updates,
            updater::install_update,
        ]))
        .on_page_load(|view, page| {
            if view.label() == "main" && matches!(page.event(), tauri::webview::PageLoadEvent::Started) {
                workspace_browser::close_children(view);
                workspace_app_window::end_all_sessions();
            }
        })
        .build(context)
        .expect("error while building Koryphaios desktop app")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                // App updates use Tauri's reserved restart code, not an OS
                // reboot. Their already-confirmed installation must complete.
                if code != Some(tauri::RESTART_EXIT_CODE) && !desktop_lifecycle::exit_approved() {
                    api.prevent_exit();
                    desktop_lifecycle::quit_requested(app, desktop_lifecycle::QuitEntry::AppleEvent);
                }
            }
        });
}
