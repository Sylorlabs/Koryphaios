// Native chrome: the macOS menu bar, the system tray, the fn/Globe key
// monitor, Dock/Finder icon installation, the file-drop relay, and the Linux
// AppImage launcher registration.

use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Listener, Manager, WebviewWindow,
};

use crate::config::AppConfig;
use crate::desktop_lifecycle;
use crate::error::{log_error, AppError, AppResult};

#[cfg(target_os = "macos")]
use objc2::rc::Retained;
#[cfg(target_os = "macos")]
use objc2_app_kit::{NSEvent, NSImage};
#[cfg(target_os = "macos")]
use objc2_foundation::MainThreadMarker;
#[cfg(target_os = "macos")]
use tauri::menu::Submenu;
#[cfg(target_os = "macos")]
use crate::bundle_icon;

// File drop payload
#[derive(serde::Serialize, Clone)]
struct FileDropPayload {
    paths: Vec<String>,
    position: Option<(f64, f64)>,
}

#[cfg(target_os = "macos")]
pub(crate) fn create_native_menu(app: &tauri::AppHandle) -> AppResult<Menu<tauri::Wry>> {
    let config = AppConfig::get();
    // File menu
    let new_session =
        MenuItem::with_id(app, "new_session", "New Session", true, Some("CmdOrCtrl+N"))
            .map_err(|e| AppError::Menu(e.to_string()))?;
    let close_window = MenuItem::with_id(
        app,
        "close_window",
        "Close Window",
        true,
        Some("CmdOrCtrl+W"),
    )
    .map_err(|e| AppError::Menu(e.to_string()))?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, Some("CmdOrCtrl+Q"))
        .map_err(|e| AppError::Menu(e.to_string()))?;

    let file_menu = Submenu::with_items(
        app,
        "File",
        true,
        &[
            &new_session,
            &PredefinedMenuItem::separator(app).map_err(|e| AppError::Menu(e.to_string()))?,
            &close_window,
            &PredefinedMenuItem::separator(app).map_err(|e| AppError::Menu(e.to_string()))?,
            &quit,
        ],
    )
    .map_err(|e| AppError::Menu(e.to_string()))?;

    // Edit menu
    let undo =
        PredefinedMenuItem::undo(app, Some("Undo")).map_err(|e| AppError::Menu(e.to_string()))?;
    let redo =
        PredefinedMenuItem::redo(app, Some("Redo")).map_err(|e| AppError::Menu(e.to_string()))?;
    let cut =
        PredefinedMenuItem::cut(app, Some("Cut")).map_err(|e| AppError::Menu(e.to_string()))?;
    let copy =
        PredefinedMenuItem::copy(app, Some("Copy")).map_err(|e| AppError::Menu(e.to_string()))?;
    let paste =
        PredefinedMenuItem::paste(app, Some("Paste")).map_err(|e| AppError::Menu(e.to_string()))?;
    let select_all = PredefinedMenuItem::select_all(app, Some("Select All"))
        .map_err(|e| AppError::Menu(e.to_string()))?;

    let edit_menu = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &undo,
            &redo,
            &PredefinedMenuItem::separator(app).map_err(|e| AppError::Menu(e.to_string()))?,
            &cut,
            &copy,
            &paste,
            &PredefinedMenuItem::separator(app).map_err(|e| AppError::Menu(e.to_string()))?,
            &select_all,
        ],
    )
    .map_err(|e| AppError::Menu(e.to_string()))?;

    // View menu
    let reload = MenuItem::with_id(app, "reload", "Reload", true, Some("CmdOrCtrl+R"))
        .map_err(|e| AppError::Menu(e.to_string()))?;
    let toggle_devtools = MenuItem::with_id(
        app,
        "toggle_devtools",
        "Toggle Developer Tools",
        true,
        Some("F12"),
    )
    .map_err(|e| AppError::Menu(e.to_string()))?;

    let view_menu = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &reload,
            &PredefinedMenuItem::separator(app).map_err(|e| AppError::Menu(e.to_string()))?,
            &toggle_devtools,
        ],
    )
    .map_err(|e| AppError::Menu(e.to_string()))?;

    // Window menu
    let minimize = MenuItem::with_id(app, "minimize", "Minimize", true, Some("CmdOrCtrl+M"))
        .map_err(|e| AppError::Menu(e.to_string()))?;
    let zoom = MenuItem::with_id(app, "zoom", "Zoom", true, None::<&str>)
        .map_err(|e| AppError::Menu(e.to_string()))?;

    let window_menu = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &minimize,
            &zoom,
            &PredefinedMenuItem::separator(app).map_err(|e| AppError::Menu(e.to_string()))?,
            &PredefinedMenuItem::close_window(app, Some("Close"))
                .map_err(|e| AppError::Menu(e.to_string()))?,
        ],
    )
    .map_err(|e| AppError::Menu(e.to_string()))?;

    // Help menu
    let about = MenuItem::with_id(
        app,
        "about",
        format!("About {}", config.app.name),
        true,
        None::<&str>,
    )
    .map_err(|e| AppError::Menu(e.to_string()))?;

    let help_menu = Submenu::with_items(app, "Help", true, &[&about])
        .map_err(|e| AppError::Menu(e.to_string()))?;

    // Main menu bar
    let menu = Menu::with_items(
        app,
        &[&file_menu, &edit_menu, &view_menu, &window_menu, &help_menu],
    )
    .map_err(|e| AppError::Menu(e.to_string()))?;

    Ok(menu)
}

pub(crate) fn setup_system_tray(app: &tauri::AppHandle) -> AppResult<()> {
    let show = MenuItem::with_id(app, "show", "Show Window", true, None::<&str>)
        .map_err(|e| AppError::Tray(e.to_string()))?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)
        .map_err(|e| AppError::Tray(e.to_string()))?;
    let separator =
        PredefinedMenuItem::separator(app).map_err(|e| AppError::Tray(e.to_string()))?;

    let menu = Menu::with_items(app, &[&show, &separator, &quit])
        .map_err(|e| AppError::Tray(e.to_string()))?;

    let tray_icon = app
        .default_window_icon()
        .cloned()
        .ok_or_else(|| AppError::Tray("No default icon found".to_string()))?;

    TrayIconBuilder::with_id("main-tray")
        .tooltip("Koryphaios")
        .icon(tray_icon)
        .menu(&menu)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => {
                if let Some(window) = app.get_webview_window("main") {
                    // FOCUS-AUDIT (temporary): names the caller that raised the window.
                    eprintln!("[Koryphaios][focus-audit] tray menu show");
                    let _ = window.show();
                    let _ = window.set_focus();
                    let _ = window.unminimize();
                }
            }
            "quit" => {
                desktop_lifecycle::quit_requested(app, desktop_lifecycle::QuitEntry::Tray);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Some(window) = app.get_webview_window("main") {
                    // FOCUS-AUDIT (temporary): names the caller that raised the window.
                    eprintln!("[Koryphaios][focus-audit] tray icon click show");
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
        })
        .build(app)
        .map_err(|e| AppError::Tray(e.to_string()))?;

    Ok(())
}

/// macOS never delivers the fn/Globe key to a webview — the system keeps it
/// for dictation — so a `Fn` voice binding would silently never fire. Watch
/// `NSEvent` flags-changed events for the function modifier and relay them to
/// the frontend, which can then treat them like the binding's key event.
#[cfg(target_os = "macos")]
pub(crate) fn install_fn_key_monitor(app: &tauri::AppHandle) {
    use block2::RcBlock;
    use core::ptr::NonNull;
    use objc2_app_kit::{NSEventMask, NSEventModifierFlags};
    let app_handle = app.clone();
    let block = RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
        let event_ref = unsafe { event.as_ref() };
        // Arrow/function keys can carry the Function flag too. Only the
        // physical Fn/Globe key (kVK_Function) may start a voice hold.
        if event_ref.keyCode() != 63 {
            return event.as_ptr();
        }
        let down = event_ref
            .modifierFlags()
            .contains(NSEventModifierFlags::Function);
        // Each flagsChanged event for this physical key is an edge. Do not
        // cache its state: a release outside the app may not reach this local
        // monitor, and must not prevent the next focused hold from starting.
        let name = if down {
            "voice://fn-down"
        } else {
            "voice://fn-up"
        };
        let _ = app_handle.emit(name, ());
        event.as_ptr() // keep the event alive for the next responder
    });

    unsafe {
        // The frontend also offers the standard voice chord when the native
        // monitor or the keyboard cannot expose Fn.
        let _ = NSEvent::addLocalMonitorForEventsMatchingMask_handler(
            NSEventMask::FlagsChanged,
            &block,
        );
        // Leak the block and the monitor: they must live as long as the app.
        std::mem::forget(block);
    }
}

#[cfg(target_os = "macos")]
fn hexagon_icon_image() -> Option<Retained<NSImage>> {
    use objc2::AllocAnyThread;
    use objc2_app_kit::NSImage;
    use objc2_foundation::NSData;
    let data = NSData::with_bytes(bundle_icon::ICON_ART_PNG);
    NSImage::initWithData(NSImage::alloc(), &data)
}

/// macOS 26 places any bundle icon that is not a full-bleed squircle on a gray
/// platter. Setting the application icon image at runtime (as `tauri dev` does)
/// shows the hexagon as drawn in the Dock and app switcher while the app runs.
#[cfg(target_os = "macos")]
pub(crate) fn install_dock_icon() {
    use objc2_app_kit::NSApplication;
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    if let Some(image) = hexagon_icon_image() {
        unsafe { NSApplication::sharedApplication(mtm).setApplicationIconImage(Some(&image)) };
    }
}

/// macOS 26 also puts non-squircle bundle icons on a gray platter in Finder,
/// Launchpad and the non-running Dock tile; a custom Finder icon is shown as
/// drawn. It fails strict codesign verification, so it is applied at launch
/// rather than shipped, and rewritten whenever it is missing or stale. See
/// `bundle_icon` for the decision and the Dock/Finder refresh.
#[cfg(target_os = "macos")]
pub(crate) fn install_bundle_icon() {
    use objc2_foundation::NSBundle;
    let Some(image) = hexagon_icon_image() else {
        return;
    };
    bundle_icon::install(&image, &NSBundle::mainBundle().bundlePath());
}

pub(crate) fn setup_file_drop_handler(window: &WebviewWindow) {
    let window_clone = window.clone();
    // Handle file drop events
    window.listen("tauri://drag-drop", move |event| {
        if let Ok(payload) = serde_json::from_str::<serde_json::Value>(event.payload()) {
            if let Some(paths) = payload.get("paths").and_then(|p| p.as_array()) {
                let file_paths: Vec<String> = paths
                    .iter()
                    .filter_map(|p| p.as_str().map(|s| s.to_string()))
                    .collect();

                if !file_paths.is_empty() {
                    let drop_payload = FileDropPayload {
                        paths: file_paths,
                        position: payload.get("position").and_then(|p| {
                            let x = p.get("x")?.as_f64()?;
                            let y = p.get("y")?.as_f64()?;
                            Some((x, y))
                        }),
                    };

                    let _ = window_clone.emit("file-drop", drop_payload);
                }
            }
        }
    });
}

/// A downloaded AppImage is a portable executable, not a system package, so a
/// browser download alone cannot add it to GNOME/KDE search. Register a user
/// launcher on every AppImage launch; if the user later moves the AppImage and
/// runs it again, the launcher follows the new location.
#[cfg(target_os = "linux")]
pub(crate) fn register_appimage_launcher() -> Result<(), String> {
    let appimage = match std::env::var("APPIMAGE") {
        Ok(path) if !path.is_empty() => std::path::PathBuf::from(path),
        _ => return Ok(()),
    };

    if !appimage.is_file() {
        return Ok(());
    }

    let data_home = std::env::var_os("XDG_DATA_HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME").map(|home| std::path::PathBuf::from(home).join(".local/share"))
        })
        .ok_or_else(|| {
            "Could not determine the user data directory for the app launcher".to_string()
        })?;
    let applications_dir = data_home.join("applications");
    std::fs::create_dir_all(&applications_dir)
        .map_err(|error| format!("Could not create the app launcher directory: {error}"))?;

    let executable = appimage
        .to_string_lossy()
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('%', "%%");
    let desktop_entry = format!(
        "[Desktop Entry]\nType=Application\nName=Koryphaios\nGenericName=AI workspace\nComment=Coordinate AI agents and providers in a local desktop workspace\nExec=\"{executable}\"\nTerminal=false\nCategories=Development;Utility;\nStartupNotify=true\n"
    );
    std::fs::write(
        applications_dir.join("com.sylorlabs.koryphaios.desktop"),
        desktop_entry,
    )
    .map_err(|error| format!("Could not write the Koryphaios app launcher: {error}"))?;

    Ok(())
}

/// Create the macOS menu bar, install it, and wire its event routing.
/// Native menu bar is disabled for frameless window mode — Koryphaios
/// provides its own custom menu bar in the frontend — but macOS still
/// expects one, so it exists there only. Menu setup failure is logged and
/// never aborts the launch.
#[cfg(target_os = "macos")]
pub(crate) fn install_native_menu(app: &tauri::App) {
    match create_native_menu(app.handle()) {
        Ok(menu) => {
            if let Err(e) = app.set_menu(menu) {
                log_error("menu setup", &e);
            }
        }
        Err(e) => {
            log_error("menu creation", &e);
            eprintln!("[Koryphaios] Warning: Failed to create native menu: {}", e);
        }
    }

    app.on_menu_event(|app, event| match event.id.as_ref() {
        "new_session" => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.emit("menu-action", "new_session");
            }
        }
        "close_window" => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.close();
            }
        }
        "quit" => {
            desktop_lifecycle::quit_requested(app, desktop_lifecycle::QuitEntry::Menu);
        }
        "reload" => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.eval("window.location.reload()");
            }
        }
        "toggle_devtools" => {
            if let Some(window) = app.get_webview_window("main") {
                // Enable devtools in all builds for debugging
                window.open_devtools();
            }
        }
        "minimize" => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.minimize();
            }
        }
        "about" => {
            // Use a simple message dialog via tauri-plugin-dialog
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.emit("show-about", ());
            }
        }
        _ => {}
    });
}
