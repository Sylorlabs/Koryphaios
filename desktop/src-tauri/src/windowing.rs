// Window and display handling: launch placement, the frameless "zoom" that
// AppKit cannot do for us, work-area tracking across display changes, window
// state persistence, and the window commands invoked from the frontend.

use std::sync::Mutex;

use tauri::{AppHandle, Manager, WebviewWindow};

use crate::error::{AppError, AppResult};

#[cfg(target_os = "macos")]
use objc2::rc::Retained;
#[cfg(target_os = "macos")]
use objc2_app_kit::{
    NSEvent, NSScreen, NSWindow, NSWindowButton, NSWindowCollectionBehavior, NSWindowStyleMask,
    NSWindowTitleVisibility,
};
#[cfg(target_os = "macos")]
use objc2_foundation::{MainThreadMarker, NSPoint, NSRect, NSSize};

// Window state for persistence
#[derive(Default, serde::Serialize, serde::Deserialize)]
pub(crate) struct WindowState {
    width: u32,
    height: u32,
    x: i32,
    y: i32,
    maximized: bool,
}

/// Place the main window at launch on the display the cursor is on, filling
/// that display's usable work area. Used before and after the window is shown
/// so the first frame is already in place on any monitor layout, instead of
/// the window opening centred on the primary display at its default size.
///
/// macOS uses `zoom_to_work_area` (AppKit frame); this covers the rest. Every
/// value is physical pixels so mixed-DPI displays line up.
#[cfg(not(target_os = "macos"))]
fn place_on_launch_display(window: &WebviewWindow) {
    if window.is_fullscreen().unwrap_or(false) || window.is_maximized().unwrap_or(false) {
        return;
    }
    let Ok(monitors) = window.available_monitors() else {
        return;
    };
    if monitors.is_empty() {
        return;
    }
    let frame_of = |position: &tauri::PhysicalPosition<i32>, size: &tauri::PhysicalSize<u32>| {
        [
            position.x as f64,
            position.y as f64,
            size.width as f64,
            size.height as f64,
        ]
    };
    let frames: Vec<[f64; 4]> = monitors
        .iter()
        .map(|monitor| frame_of(monitor.position(), monitor.size()))
        .collect();
    let work_areas: Vec<[f64; 4]> = monitors
        .iter()
        .map(|monitor| {
            let area = monitor.work_area();
            frame_of(&area.position, &area.size)
        })
        .collect();
    // The window is still hidden, so its own position says nothing about the
    // display the user is on: go by the cursor, then the primary display.
    let mouse = window
        .cursor_position()
        .map(|p| [p.x, p.y])
        .unwrap_or([f64::NAN, f64::NAN]);
    let main_frame = window
        .primary_monitor()
        .ok()
        .flatten()
        .map(|monitor| frame_of(monitor.position(), monitor.size()));
    let Some((_, target)) =
        pick_launch_work_area(None, &frames, &work_areas, mouse, main_frame)
    else {
        return;
    };
    // Select the launch display, then let the window manager own maximization
    // and taskbar/work-area changes. A manually filled frame has no native
    // maximized state and will not grow when the work area grows.
    let _ = window.set_position(tauri::PhysicalPosition::new(
        target[0].round() as i32,
        target[1].round() as i32,
    ));
    let _ = window.maximize();
}

/// Launch placement for the main window, applied before and after it is shown.
pub(crate) fn fit_main_window_at_launch(window: &WebviewWindow) {
    #[cfg(target_os = "macos")]
    zoom_to_work_area(window);
    #[cfg(not(target_os = "macos"))]
    place_on_launch_display(window);
}

/// Best-effort zoom for the frameless main window: macOS `zoom:` (which backs
/// `maximize()`) is a silent no-op without a native title bar, so on macOS the
/// window frame is enforced directly with a synchronous AppKit
/// `setFrame:display:` to the work area of the display the window belongs on
/// (its own display, else the cursor display, else main). That yields the full
/// work-area frame — full width and height, unmagnified, never fullscreen —
/// below the menu bar and above the Dock, like the native green-button zoom,
/// on any resolution or display arrangement.
#[cfg(target_os = "macos")]
fn zoom_to_work_area(window: &WebviewWindow) {
    let w = window.clone();
    let apply = move || {
        if native_fullscreen_state(&w) {
            return;
        }
        // Keep the original restore frame across the two launch passes even
        // when AppKit relocates the fitted window while showing it. A manual
        // resize releases the fitted state before the next explicit zoom.
        if fitted_frame().is_none() {
            capture_pre_zoom_frame(&w);
        }
        set_visible_frame(&w);
    };
    if MainThreadMarker::new().is_some() {
        apply();
    } else {
        let _ = window.run_on_main_thread(apply);
    }
}

#[cfg(target_os = "macos")]
static PRE_ZOOM_FRAME: std::sync::Mutex<Option<(f64, f64, f64, f64)>> = std::sync::Mutex::new(None);

/// Retain the window's NSWindow as a strong reference. Must be on the main
/// thread; the raw pointer stays valid because Tauri keeps the window alive.
#[cfg(target_os = "macos")]
fn retain_ns_window(window: &WebviewWindow) -> Option<Retained<NSWindow>> {
    let ptr = window.ns_window().ok()?;
    unsafe { Retained::retain(ptr as *mut NSWindow) }
}

/// Configure the actual AppKit window for fullscreen before asking AppKit to
/// create a fullscreen Space. The webview is borderless, but AppKit can still
/// reserve a titlebar/content-layout strip during its fullscreen transition
/// unless the native window explicitly opts into full-size content.
#[cfg(target_os = "macos")]
fn prepare_native_fullscreen(window: &WebviewWindow) -> bool {
    let Some(ns_window) = retain_ns_window(window) else {
        return false;
    };
    let mut behavior = ns_window.collectionBehavior();
    behavior.remove(NSWindowCollectionBehavior::FullScreenNone);
    behavior.insert(NSWindowCollectionBehavior::FullScreenPrimary);
    ns_window.setCollectionBehavior(behavior);

    let mut style = ns_window.styleMask();
    // Keep the Tauri-created window style intact except for the native titled
    // frame. This preserves the WebView window's normal accessibility and
    // interaction while preventing AppKit from drawing its titlebar band.
    style.remove(NSWindowStyleMask::Titled);
    style.insert(NSWindowStyleMask::FullSizeContentView);
    ns_window.setStyleMask(style);
    ns_window.setTitlebarAppearsTransparent(true);
    ns_window.setTitleVisibility(NSWindowTitleVisibility::Hidden);
    ns_window.setHasShadow(false);
    for button in [
        NSWindowButton::CloseButton,
        NSWindowButton::MiniaturizeButton,
        NSWindowButton::ZoomButton,
    ] {
        if let Some(native_button) = ns_window.standardWindowButton(button) {
            native_button.setHidden(true);
        }
    }
    (style.0 & NSWindowStyleMask::FullScreen.0) != 0
}

#[cfg(target_os = "macos")]
fn native_fullscreen_state(window: &WebviewWindow) -> bool {
    let Some(ns_window) = retain_ns_window(window) else {
        return false;
    };
    (ns_window.styleMask().0 & NSWindowStyleMask::FullScreen.0) != 0
}

/// Whether the window still sits on the work-area frame we last applied.
#[cfg(target_os = "macos")]
fn already_fitted(window: &WebviewWindow) -> bool {
    let Some(ns_window) = retain_ns_window(window) else {
        return false;
    };
    fitted_frame().is_some_and(|fitted| frames_match(&fitted, &frame_values(ns_window.frame())))
}

/// Record the window's current AppKit frame so the zoom can be undone to the
/// exact pre-zoom geometry (native un-zoom semantics).
#[cfg(target_os = "macos")]
fn capture_pre_zoom_frame(window: &WebviewWindow) {
    let Some(ns_window) = retain_ns_window(window) else {
        return;
    };
    let frame = ns_window.frame();
    if let Ok(mut slot) = PRE_ZOOM_FRAME.lock() {
        *slot = Some((
            frame.origin.x,
            frame.origin.y,
            frame.size.width,
            frame.size.height,
        ));
    }
}

/// Synchronously set the window frame to the work area of the display it
/// belongs on — full width and height between the menu bar and the Dock, like
/// the native green-button zoom, on whatever resolution or arrangement that
/// display uses. `setFrame:display:` applies immediately (no animation, no
/// async race). The applied frame is read back and *that* is recorded, so a
/// later display change compares against reality rather than the request.
#[cfg(target_os = "macos")]
fn set_visible_frame(window: &WebviewWindow) {
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let Some(ns_window) = retain_ns_window(window) else {
        return;
    };
    let screens = NSScreen::screens(mtm);
    let frames: Vec<[f64; 4]> = screens
        .iter()
        .map(|screen| frame_values(screen.frame()))
        .collect();
    let work_areas: Vec<[f64; 4]> = screens
        .iter()
        .map(|screen| frame_values(screen.visibleFrame()))
        .collect();
    // Tauri has already created and centered the hidden window before setup
    // runs. Its frame is the reliable startup display choice; using the cursor
    // here can select a Retina screen with a negative origin, then AppKit
    // constrains that frame onto the primary display during orderFront and
    // leaves the app offset. After show, the second pass follows the window's
    // actual display if the window manager moved it.
    let placed_frame = Some(frame_values(ns_window.frame()));
    let mouse = NSEvent::mouseLocation();
    let main_frame = NSScreen::mainScreen(mtm).map(|screen| frame_values(screen.frame()));
    let Some((index, target)) = pick_launch_work_area(
        placed_frame,
        &frames,
        &work_areas,
        [mouse.x, mouse.y],
        main_frame,
    ) else {
        println!("[Koryphaios] Work-area zoom skipped: no screen available");
        return;
    };
    println!(
        "[Koryphaios] Work-area zoom: screen {} of {} (frame=({},{}) {}x{}, work_area=({},{}) {}x{})",
        index,
        frames.len(),
        frames[index][0],
        frames[index][1],
        frames[index][2],
        frames[index][3],
        target[0],
        target[1],
        target[2],
        target[3]
    );
    ns_window.setFrame_display(
        NSRect::new(
            NSPoint::new(target[0], target[1]),
            NSSize::new(target[2], target[3]),
        ),
        false,
    );
    let applied = frame_values(ns_window.frame());
    if !frames_match(&applied, &target) {
        println!(
            "[Koryphaios] Work-area zoom adjusted by AppKit: requested ({},{}) {}x{}, applied ({},{}) {}x{}",
            target[0], target[1], target[2], target[3], applied[0], applied[1], applied[2],
            applied[3]
        );
    }
    // Record it so a later display change can tell a zoomed window apart from
    // one the user sized by hand and re-fill only the former.
    record_fitted_frame(target, applied);
}

/// Undo the work-area zoom by restoring the exact pre-zoom frame.
#[cfg(target_os = "macos")]
fn restore_pre_zoom_frame(window: &WebviewWindow) {
    let saved = PRE_ZOOM_FRAME.lock().ok().and_then(|slot| *slot);
    let Some((x, y, width, height)) = saved else {
        // Nothing captured (e.g. first run after an external resize): fall
        // back to tao's un-zoom path.
        let _ = window.unmaximize();
        return;
    };
    let Some(ns_window) = retain_ns_window(window) else {
        return;
    };
    let frame = NSRect::new(NSPoint::new(x, y), NSSize::new(width, height));
    println!(
        "[Koryphaios] Work-area un-zoom: setFrame origin=({},{}) size={}x{}",
        x, y, width, height
    );
    ns_window.setFrame_display(frame, false);
    if let Ok(mut slot) = PRE_ZOOM_FRAME.lock() {
        *slot = None;
    }
    // The window is no longer filled to a work area, so a display change must
    // not treat it as zoomed and snap it back out to full size.
    if let Ok(mut state) = DISPLAY_FIT.lock() {
        state.fitted = None;
    }
}

/// Track the OS work area separately from the applied frame. Reconcile only
/// when the work area changes, not on every poll of a manually sized window.
/// AppKit uses global logical points; the other platforms use physical pixels.
#[derive(Default)]
struct DisplayFit {
    work: Option<[f64; 4]>,
    fitted: Option<[f64; 4]>,
}

impl DisplayFit {
    fn reconcile(
        &mut self,
        work: [f64; 4],
        frame: [f64; 4],
        live_resize: bool,
    ) -> Option<[f64; 4]> {
        if !valid_frame(&work) || !valid_frame(&frame) {
            return None;
        }
        if live_resize {
            self.fitted = None;
            // Keep the previous work area so a pending display change can be
            // handled once AppKit has finished the user's drag.
            return None;
        }
        let changed = self
            .work
            .is_none_or(|previous| !frames_match(&previous, &work));
        self.work = Some(work);
        self.fitted = self.fitted.and_then(|previous| {
            // AppKit can relocate or constrain a zoomed window before our poll
            // after a Dock/display change. Recognize only unchanged size or the
            // expected work-area clamp, not an arbitrary user-selected size.
            let relocated = changed
                && (previous[2] - frame[2]).abs() < 1.0
                && (previous[3] - frame[3]).abs() < 1.0;
            let constrained = changed
                && frame_for_display_change(&work, &previous, None)
                    .is_some_and(|clamped| frames_match(&clamped, &frame));
            (frames_match(&previous, &frame) || relocated || constrained).then_some(frame)
        });
        if !changed {
            return None;
        }
        frame_for_display_change(&work, &frame, self.fitted)
    }
}

static DISPLAY_FIT: Mutex<DisplayFit> = Mutex::new(DisplayFit {
    work: None,
    fitted: None,
});

#[cfg(target_os = "macos")]
fn fitted_frame() -> Option<[f64; 4]> {
    DISPLAY_FIT.lock().ok().and_then(|state| state.fitted)
}

#[cfg(target_os = "macos")]
fn record_fitted_frame(work: [f64; 4], frame: [f64; 4]) {
    if let Ok(mut state) = DISPLAY_FIT.lock() {
        state.work = Some(work);
        state.fitted = Some(frame);
    }
}

#[cfg(target_os = "macos")]
fn frame_values(rect: NSRect) -> [f64; 4] {
    [
        rect.origin.x,
        rect.origin.y,
        rect.size.width,
        rect.size.height,
    ]
}

/// Whether two frames describe the same rectangle. The one-pixel slack keeps
/// floating-point scaling noise from reading as a change.
fn frames_match(a: &[f64; 4], b: &[f64; 4]) -> bool {
    a.iter().zip(b.iter()).all(|(l, r)| (l - r).abs() < 1.0)
}

fn valid_frame(frame: &[f64; 4]) -> bool {
    frame.iter().all(|value| value.is_finite()) && frame[2] > 0.0 && frame[3] > 0.0
}

/// Index of the display whose frame contains `point`, in AppKit global points
/// (bottom-left origin — negative on stacked or side-by-side arrangements).
/// Used to open on the display the user is actually looking at instead of
/// pinning every launch to the main display.
fn screen_index_for_point(frames: &[[f64; 4]], point: [f64; 2]) -> Option<usize> {
    frames.iter().position(|frame| {
        let [x, y, width, height] = *frame;
        point[0] >= x && point[0] < x + width && point[1] >= y && point[1] < y + height
    })
}

/// Pick the work area a window should be zoomed to fill, as
/// `(screen_index, work_area)`.
///
/// The preference order is what makes this work on every resolution and
/// arrangement instead of only the main display:
/// 1. the display holding the window already, by window center (a manual
///    re-zoom must stay where the window is — a freshly created window has no
///    display yet, so launch falls through),
/// 2. the display holding the mouse cursor (`center` in tauri.conf.json would
///    otherwise pin every launch to the main display even when the user is
///    working on another one),
/// 3. the main display,
/// 4. the first display.
///
/// Every frame is `(x, y, width, height)` in logical points. A candidate is
/// only usable when its work area has positive size, so a stale or
/// half-measured display can never strand the window off-screen.
fn pick_launch_work_area(
    window_frame: Option<[f64; 4]>,
    frames: &[[f64; 4]],
    work_areas: &[[f64; 4]],
    mouse: [f64; 2],
    main_frame: Option<[f64; 4]>,
) -> Option<(usize, [f64; 4])> {
    if frames.len() != work_areas.len() || frames.is_empty() {
        return None;
    }
    let usable = |index: usize| {
        let area = work_areas[index];
        (area[2] > 0.0 && area[3] > 0.0).then_some((index, area))
    };
    if let Some(frame) = window_frame {
        let center = [frame[0] + frame[2] / 2.0, frame[1] + frame[3] / 2.0];
        if let Some(index) = screen_index_for_point(frames, center) {
            if let Some(pick) = usable(index) {
                return Some(pick);
            }
        }
    }
    if let Some(index) = screen_index_for_point(frames, mouse) {
        if let Some(pick) = usable(index) {
            return Some(pick);
        }
    }
    if let Some(main) = main_frame {
        if let Some(index) = frames.iter().position(|frame| frames_match(frame, &main)) {
            if let Some(pick) = usable(index) {
                return Some(pick);
            }
        }
    }
    usable(0)
}

/// Pick the frame the window should take now that the display it sits on
/// changed, or `None` when it is already correctly placed inside `work`.
///
/// `work` is the new display's work area and `frame` the window's current
/// frame, both `(x, y, width, height)` in logical points with a bottom-left
/// origin. A window that had been filled to a work area (`fitted`) is
/// re-filled to the new one, which is what a natively zoomed window does when
/// the display it was on is unplugged. Otherwise an over-sized window is
/// shrunk back inside the work area, never grown, so a size the user picked is
/// never overridden.
fn frame_for_display_change(
    work: &[f64; 4],
    frame: &[f64; 4],
    fitted: Option<[f64; 4]>,
) -> Option<[f64; 4]> {
    let [wx, wy, ww, wh] = *work;
    let [fx, fy, fw, fh] = *frame;
    if !valid_frame(work) || !valid_frame(frame) {
        return None;
    }
    if fitted.is_some_and(|previous| frames_match(&previous, frame)) {
        let target = *work;
        return (!frames_match(&target, frame)).then_some(target);
    }
    let width = fw.min(ww);
    let height = fh.min(wh);
    if width == fw && height == fh {
        // The window already fits, so its position is the user's business.
        // Only repair an oversized frame after a work-area change; this helper
        // is not a size constraint to enforce during normal manual resizing.
        return None;
    }
    let target = [
        fx.clamp(wx, wx + ww - width),
        fy.clamp(wy, wy + wh - height),
        width,
        height,
    ];
    (!frames_match(&target, frame)).then_some(target)
}

/// A normal (un-zoomed) frame on `work`: 85% of it, centered. Used after a
/// display change so un-zoom lands on a sensible window on the new display
/// instead of the stale frame captured on the display that went away.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn restore_frame_for_work_area(work: &[f64; 4]) -> [f64; 4] {
    let [wx, wy, ww, wh] = *work;
    let width = (ww * 0.85).round();
    let height = (wh * 0.85).round();
    [
        wx + (ww - width) / 2.0,
        wy + (wh - height) / 2.0,
        width,
        height,
    ]
}

/// Re-fit the main window to the display it currently lives on.
///
/// macOS moves a window onto the built-in panel when an external display is
/// unplugged but keeps the window's old size, so a window that was 2560px
/// wide on the external monitor lands with its right third past the edge of a
/// 1512px screen and — unlike every native app — it never shrinks back. A
/// frameless window makes this worse, because the shell enforces its own frame
/// instead of letting AppKit keep a per-display zoom rectangle.
#[cfg(target_os = "macos")]
fn refit_window_to_display(window: &WebviewWindow) {
    let target_window = window.clone();
    let apply = move || {
        // Built here rather than captured: MainThreadMarker is not Send, and
        // this closure has to cross to the main thread from the watcher.
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let Some(ns_window) = retain_ns_window(&target_window) else {
            return;
        };
        // Read fullscreen from the style mask rather than Tauri so this whole
        // repair runs inside a single main-thread hop.
        if (ns_window.styleMask().0 & NSWindowStyleMask::FullScreen.0) != 0 {
            return;
        }
        if !ns_window.isVisible() || ns_window.isMiniaturized() {
            return;
        }
        let Some(screen) = ns_window.screen().or_else(|| NSScreen::mainScreen(mtm)) else {
            return;
        };
        let work = frame_values(screen.visibleFrame());
        let frame = frame_values(ns_window.frame());
        let target = DISPLAY_FIT
            .lock()
            .ok()
            .and_then(|mut state| state.reconcile(work, frame, ns_window.inLiveResize()));
        let Some(target) = target else {
            return;
        };
        let was_fitted = fitted_frame().is_some();
        println!(
            "[Koryphaios] Display changed: refitting window to ({},{}) {}x{}",
            target[0], target[1], target[2], target[3]
        );
        ns_window.setFrame_display(
            NSRect::new(
                NSPoint::new(target[0], target[1]),
                NSSize::new(target[2], target[3]),
            ),
            false,
        );
        if was_fitted {
            record_fitted_frame(work, frame_values(ns_window.frame()));
            // The captured un-zoom frame points at the display that just went
            // away, so replace it with a normal frame on the new work area.
            if let Ok(mut slot) = PRE_ZOOM_FRAME.lock() {
                let restore = restore_frame_for_work_area(&work);
                *slot = Some((restore[0], restore[1], restore[2], restore[3]));
            }
        }
    };
    if MainThreadMarker::new().is_some() {
        apply();
    } else {
        let _ = window.run_on_main_thread(apply);
    }
}

/// Non-macOS counterpart of [`refit_window_to_display`]. There is no frameless
/// zoom rectangle to restore, so a display change only has to stop the window
/// from hanging off the edge of a smaller display.
#[cfg(not(target_os = "macos"))]
fn refit_window_to_display(window: &WebviewWindow) {
    // A maximized window belongs to the window manager, which re-zooms it
    // itself when the display layout changes.
    if window.is_fullscreen().unwrap_or(false)
        || window.is_maximized().unwrap_or(false)
        || window.is_minimized().unwrap_or(false)
        || !window.is_visible().unwrap_or(false)
    {
        return;
    }
    let Ok(Some(monitor)) = window.current_monitor() else {
        return;
    };
    let area = monitor.work_area();
    let work = [
        area.position.x as f64,
        area.position.y as f64,
        area.size.width as f64,
        area.size.height as f64,
    ];
    let (Ok(position), Ok(size)) = (window.outer_position(), window.inner_size()) else {
        return;
    };
    let frame = [
        position.x as f64,
        position.y as f64,
        size.width as f64,
        size.height as f64,
    ];
    let target = DISPLAY_FIT
        .lock()
        .ok()
        .and_then(|mut state| state.reconcile(work, frame, false));
    let Some(target) = target else {
        return;
    };
    println!(
        "[Koryphaios] Display changed: refitting window to ({},{}) {}x{}",
        target[0], target[1], target[2], target[3]
    );
    let _ = window.set_size(tauri::PhysicalSize::new(
        target[2].round() as u32,
        target[3].round() as u32,
    ));
    let _ = window.set_position(tauri::PhysicalPosition::new(
        target[0].round() as i32,
        target[1].round() as i32,
    ));
}

/// Repair the main window whenever the display layout changes under it.
///
/// Polling rather than subscribing to AppKit's screen notifications keeps the
/// platform-specific code down to the one frame read/write above, and covers
/// monitor unplug, resolution changes, and scale-factor changes the same way.
/// 800ms is far below the time it takes to notice a window hanging off the
/// edge of a screen, and the read is two float compares when nothing moved.
pub(crate) fn watch_display_changes(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(800));
        let Some(window) = app.get_webview_window("main") else {
            continue;
        };
        refit_window_to_display(&window);
    });
}
#[tauri::command]
pub(crate) fn show_main_window(window: WebviewWindow) {
    // FOCUS-AUDIT (temporary): names the caller that raised the window.
    eprintln!("[Koryphaios][focus-audit] command show_main_window");
    let _ = window.show();
    let _ = window.set_focus();
    let _ = window.unminimize();
}

#[tauri::command]
pub(crate) fn is_window_expanded(window: WebviewWindow) -> bool {
    #[cfg(target_os = "macos")]
    {
        return native_fullscreen_state(&window);
    }
    #[cfg(not(target_os = "macos"))]
    {
        window.is_maximized().unwrap_or(false)
    }
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) fn toggle_native_fullscreen(window: WebviewWindow) -> Result<bool, String> {
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    let target = window.clone();
    window
        .run_on_main_thread(move || {
            let result = if let Some(ns_window) = retain_ns_window(&target) {
                let is_fullscreen = prepare_native_fullscreen(&target);
                ns_window.toggleFullScreen(None);
                Ok(!is_fullscreen)
            } else {
                Err("Unable to access the native macOS window".to_string())
            };
            let _ = sender.send(result);
        })
        .map_err(|error| error.to_string())?;
    receiver
        .recv_timeout(std::time::Duration::from_secs(2))
        .map_err(|_| "Timed out waiting for AppKit fullscreen".to_string())?
}

#[tauri::command]
pub(crate) fn minimize_to_tray(window: WebviewWindow, app_handle: tauri::AppHandle) {
    // Save window state before hiding
    if let Ok(state) = window_state(&window) {
        let _ = save_window_state(&app_handle, state);
    }
    let _ = window.hide();
}

#[tauri::command]
pub(crate) async fn minimize_window_cmd(window: WebviewWindow) {
    let _ = window.minimize();
}

#[tauri::command]
pub(crate) async fn toggle_maximize(window: WebviewWindow) -> bool {
    #[cfg(target_os = "macos")]
    {
        // Decide and apply in the same AppKit turn. A stale saved frame is not
        // evidence that the window is still zoomed after a manual resize, and
        // concurrent commands must not both decide from the pre-toggle state.
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let w = window.clone();
        if window
            .run_on_main_thread(move || {
                if native_fullscreen_state(&w) {
                    let _ = sender.send(true);
                    return;
                }
                refit_window_to_display(&w);
                let is_expanded = already_fitted(&w);
                if is_expanded {
                    restore_pre_zoom_frame(&w);
                } else {
                    zoom_to_work_area(&w);
                }
                let _ = sender.send(already_fitted(&w));
            })
            .is_err()
        {
            return false;
        }
        receiver.await.unwrap_or(false)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let is_expanded = window.is_maximized().unwrap_or(false);
        if is_expanded {
            let _ = window.unmaximize();
        } else {
            let _ = window.maximize();
        }
        !is_expanded
    }
}

#[tauri::command]
pub(crate) async fn close_window_cmd(window: WebviewWindow) {
    let _ = window.close();
}

pub(crate) fn window_state(window: &WebviewWindow) -> AppResult<WindowState> {
    let scale_factor = window
        .scale_factor()
        .map_err(|e| AppError::Window(e.to_string()))?;
    let size = window
        .inner_size()
        .map_err(|e| AppError::Window(e.to_string()))?;
    let position = window
        .outer_position()
        .map_err(|e| AppError::Window(e.to_string()))?;
    let maximized = window
        .is_maximized()
        .map_err(|e| AppError::Window(e.to_string()))?;

    Ok(WindowState {
        width: (size.width as f64 / scale_factor) as u32,
        height: (size.height as f64 / scale_factor) as u32,
        x: position.x,
        y: position.y,
        maximized,
    })
}

pub(crate) fn save_window_state(app: &tauri::AppHandle, state: WindowState) -> AppResult<()> {
    let app_config_dir = app
        .path()
        .app_config_dir()
        .map_err(|e| AppError::Io(e.to_string()))?;

    std::fs::create_dir_all(&app_config_dir).map_err(|e| AppError::Io(e.to_string()))?;

    let state_path = app_config_dir.join("window-state.json");
    let json = serde_json::to_string(&state).map_err(|e| AppError::Serialization(e.to_string()))?;

    std::fs::write(&state_path, json).map_err(|e| AppError::Io(e.to_string()))?;

    Ok(())
}

// Kept for potential per-window restore; startup now always maximizes.
#[allow(dead_code)]
fn load_window_state(app: &tauri::AppHandle) -> Option<WindowState> {
    let app_config_dir = app.path().app_config_dir().ok()?;
    let state_path = app_config_dir.join("window-state.json");

    let json = std::fs::read_to_string(&state_path).ok()?;
    serde_json::from_str(&json).ok()
}

#[cfg(test)]
mod tests {
    use super::{
        frame_for_display_change, pick_launch_work_area, restore_frame_for_work_area,
        screen_index_for_point, DisplayFit,
    };

    use std::time::{SystemTime, UNIX_EPOCH};

    /// A 2560x1410 window on an external display, unplugged onto a 1512x945
    /// built-in panel: the exact case where macOS relocates the window but
    /// leaves it wider than the screen it moved to.
    const EXTERNAL_WORK_AREA: [f64; 4] = [0.0, 0.0, 2560.0, 1410.0];
    const BUILT_IN_WORK_AREA: [f64; 4] = [0.0, 25.0, 1512.0, 945.0];

    #[test]
    fn unplugging_a_display_refills_a_work_area_window() {
        let target = frame_for_display_change(
            &BUILT_IN_WORK_AREA,
            &EXTERNAL_WORK_AREA,
            Some(EXTERNAL_WORK_AREA),
        );
        assert_eq!(target, Some(BUILT_IN_WORK_AREA));
    }

    #[test]
    fn work_area_growth_does_not_leave_a_small_bottom_gap() {
        let old = [0.0, 28.0, 1512.0, 942.0];
        assert_eq!(
            frame_for_display_change(&BUILT_IN_WORK_AREA, &old, Some(old)),
            Some(BUILT_IN_WORK_AREA)
        );
    }

    fn fitted_to(work: [f64; 4]) -> DisplayFit {
        DisplayFit {
            work: Some(work),
            fitted: Some(work),
        }
    }

    #[test]
    fn dock_changes_refill_both_axes_without_fixed_insets() {
        let bottom_dock = [0.0, 80.0, 1512.0, 890.0];
        let hidden_dock = [0.0, 0.0, 1512.0, 970.0];
        let left_dock = [90.0, 0.0, 1422.0, 970.0];
        let right_dock = [0.0, 0.0, 1422.0, 970.0];
        let mut state = fitted_to(bottom_dock);
        let mut frame = bottom_dock;
        for work in [hidden_dock, left_dock, right_dock, bottom_dock] {
            assert_eq!(state.reconcile(work, frame, false), Some(work));
            // Model the synchronous AppKit read-back after applying the frame.
            state.fitted = Some(work);
            frame = work;
            assert_eq!(state.reconcile(work, frame, false), None);
        }
    }

    #[test]
    fn os_relocation_before_the_poll_keeps_zoom_on_the_new_work_area() {
        let mut state = fitted_to(EXTERNAL_WORK_AREA);
        let relocated = [417.0, -1081.0, 2560.0, 1410.0];
        assert_eq!(
            state.reconcile(LAPTOP_WORK_AREA, relocated, false),
            Some(LAPTOP_WORK_AREA)
        );
        assert!(state.fitted.is_some());
    }

    #[test]
    fn os_clamping_before_the_poll_does_not_lose_the_next_expansion() {
        let mut state = fitted_to(EXTERNAL_WORK_AREA);
        assert_eq!(
            state.reconcile(BUILT_IN_WORK_AREA, BUILT_IN_WORK_AREA, false),
            None
        );
        assert_eq!(
            state.reconcile(EXTERNAL_WORK_AREA, BUILT_IN_WORK_AREA, false),
            Some(EXTERNAL_WORK_AREA)
        );
    }

    #[test]
    fn manual_resize_releases_zoom_even_before_a_work_area_change() {
        let mut state = fitted_to(BUILT_IN_WORK_AREA);
        // Even a small deliberate resize must not be snapped back by polling.
        let manual = [0.0, 28.0, 1512.0, 942.0];
        assert_eq!(state.reconcile(BUILT_IN_WORK_AREA, manual, false), None);
        assert!(
            state.fitted.is_none(),
            "the next zoom must expand, not restore"
        );
        assert_eq!(state.reconcile(EXTERNAL_WORK_AREA, manual, false), None);
    }

    #[test]
    fn manual_move_on_an_unchanged_display_releases_zoom() {
        let mut state = fitted_to(BUILT_IN_WORK_AREA);
        let moved = [200.0, 125.0, 1512.0, 945.0];
        assert_eq!(state.reconcile(BUILT_IN_WORK_AREA, moved, false), None);
        assert!(state.fitted.is_none());
        assert_eq!(state.reconcile(EXTERNAL_WORK_AREA, moved, false), None);
    }

    #[test]
    fn live_resize_defers_display_repair_and_releases_zoom() {
        let mut state = fitted_to(EXTERNAL_WORK_AREA);
        let manual = [200.0, 100.0, 1200.0, 800.0];
        assert_eq!(state.reconcile(BUILT_IN_WORK_AREA, manual, true), None);
        assert!(state.fitted.is_none());
        assert_eq!(state.work, Some(EXTERNAL_WORK_AREA));
        assert_eq!(state.reconcile(BUILT_IN_WORK_AREA, manual, false), None);
        assert_eq!(state.work, Some(BUILT_IN_WORK_AREA));
    }

    #[test]
    fn polling_does_not_enforce_a_size_limit_or_adopt_manual_windows_as_zoomed() {
        let mut state = DisplayFit {
            work: Some(EXTERNAL_WORK_AREA),
            fitted: None,
        };
        let oversized = [0.0, 0.0, 2800.0, 1600.0];
        assert_eq!(state.reconcile(EXTERNAL_WORK_AREA, oversized, false), None);
        assert_eq!(
            state.reconcile(BUILT_IN_WORK_AREA, oversized, false),
            Some(BUILT_IN_WORK_AREA)
        );
        assert!(state.fitted.is_none());
        assert_eq!(
            state.reconcile(EXTERNAL_WORK_AREA, BUILT_IN_WORK_AREA, false),
            None
        );
    }

    #[test]
    fn appkit_adjusted_readback_is_not_retried_on_every_poll() {
        let applied = [0.0, 30.0, 1512.0, 940.0];
        let mut state = DisplayFit {
            work: Some(BUILT_IN_WORK_AREA),
            fitted: Some(applied),
        };
        for _ in 0..3 {
            assert_eq!(state.reconcile(BUILT_IN_WORK_AREA, applied, false), None);
        }
        assert_eq!(
            state.reconcile(EXTERNAL_WORK_AREA, applied, false),
            Some(EXTERNAL_WORK_AREA)
        );
    }

    #[test]
    fn invalid_work_area_does_not_poison_fit_tracking() {
        let mut state = fitted_to(EXTERNAL_WORK_AREA);
        for invalid in [
            [0.0; 4],
            [0.0, f64::NAN, 1512.0, 945.0],
            [0.0, 0.0, f64::INFINITY, 945.0],
        ] {
            assert_eq!(state.reconcile(invalid, EXTERNAL_WORK_AREA, false), None);
            assert_eq!(state.work, Some(EXTERNAL_WORK_AREA));
            assert_eq!(state.fitted, Some(EXTERNAL_WORK_AREA));
        }
    }

    #[test]
    fn unplugging_a_display_shrinks_a_user_sized_window_without_growing_it() {
        let user_sized = [200.0, 100.0, 1200.0, 800.0];
        assert_eq!(
            frame_for_display_change(&BUILT_IN_WORK_AREA, &user_sized, Some(EXTERNAL_WORK_AREA)),
            None,
            "a window the user sized must be left alone when it still fits"
        );
    }

    #[test]
    fn an_oversized_user_sized_window_is_shrunk_and_slid_inside_the_work_area() {
        let oversized = [900.0, 100.0, 2200.0, 1200.0];
        let target =
            frame_for_display_change(&BUILT_IN_WORK_AREA, &oversized, Some(EXTERNAL_WORK_AREA))
                .expect("a window wider than the new display must be repaired");
        assert_eq!(target[2], 1512.0, "shrunk to the new display width");
        assert_eq!(target[3], 945.0, "shrunk to the new display height");
        assert_eq!(target[0], 0.0, "flush with the left of the work area");
        assert_eq!(target[1], 25.0, "flush with the bottom of the work area");
    }

    #[test]
    fn a_window_hanging_off_the_new_display_is_left_where_the_user_put_it() {
        // Dragging a window partly off-screen to see what is behind it is a
        // normal thing to do. The window fits, so only its size could ever be
        // a bug.
        let dragged = [1600.0, 400.0, 800.0, 600.0];
        assert_eq!(
            frame_for_display_change(&BUILT_IN_WORK_AREA, &dragged, None),
            None
        );
    }

    #[test]
    fn an_oversized_window_off_the_edge_of_the_new_display_is_shrunk_and_pulled_back() {
        // The external display sat to the right of the built-in one, so
        // unplugging it leaves an over-sized window's origin past the new
        // display's right edge.
        let offscreen = [1600.0, 400.0, 2200.0, 1200.0];
        let target =
            frame_for_display_change(&BUILT_IN_WORK_AREA, &offscreen, None).expect("must repair");
        assert_eq!(target[2], 1512.0);
        assert_eq!(target[3], 945.0);
        assert!(target[0] + target[2] <= BUILT_IN_WORK_AREA[0] + BUILT_IN_WORK_AREA[2]);
        assert!(target[1] + target[3] <= BUILT_IN_WORK_AREA[1] + BUILT_IN_WORK_AREA[3]);
    }

    #[test]
    fn a_window_already_inside_the_new_display_is_left_untouched() {
        let settled = [100.0, 100.0, 1200.0, 800.0];
        assert_eq!(
            frame_for_display_change(&BUILT_IN_WORK_AREA, &settled, None),
            None
        );
    }

    #[test]
    fn degenerate_geometry_is_rejected_rather_than_applied() {
        assert_eq!(
            frame_for_display_change(&[0.0, 0.0, 0.0, 0.0], &EXTERNAL_WORK_AREA, None),
            None
        );
        assert_eq!(
            frame_for_display_change(&BUILT_IN_WORK_AREA, &[0.0, 0.0, 0.0, 0.0], None),
            None
        );
    }

    #[test]
    fn a_restored_frame_stays_inside_the_new_work_area() {
        let restore = restore_frame_for_work_area(&BUILT_IN_WORK_AREA);
        assert!(restore[0] >= BUILT_IN_WORK_AREA[0]);
        assert!(restore[1] >= BUILT_IN_WORK_AREA[1]);
        assert!(restore[0] + restore[2] <= BUILT_IN_WORK_AREA[0] + BUILT_IN_WORK_AREA[2] + 1.0);
        assert!(restore[1] + restore[3] <= BUILT_IN_WORK_AREA[1] + BUILT_IN_WORK_AREA[3] + 1.0);
    }

    /// A main external display with a scaled built-in panel stacked below it
    /// (negative global origin): launches must be able to target either one.
    const MAIN_FRAME: [f64; 4] = [0.0, 0.0, 2560.0, 1440.0];
    const MAIN_WORK_AREA: [f64; 4] = [0.0, 0.0, 2560.0, 1410.0];
    const LAPTOP_FRAME: [f64; 4] = [417.0, -1169.0, 1800.0, 1169.0];
    const LAPTOP_WORK_AREA: [f64; 4] = [417.0, -1081.0, 1800.0, 1043.0];

    fn two_display_layout() -> (Vec<[f64; 4]>, Vec<[f64; 4]>) {
        (
            vec![MAIN_FRAME, LAPTOP_FRAME],
            vec![MAIN_WORK_AREA, LAPTOP_WORK_AREA],
        )
    }

    #[test]
    fn launch_stays_on_the_display_holding_the_window() {
        let (frames, work_areas) = two_display_layout();
        // A re-zoom of a window living on the lower panel must not teleport it
        // to the main display, even when the cursor sits on main.
        let window = [500.0, -900.0, 1200.0, 800.0];
        let pick = pick_launch_work_area(
            Some(window),
            &frames,
            &work_areas,
            [1280.0, 700.0],
            Some(MAIN_FRAME),
        );
        assert_eq!(pick, Some((1, LAPTOP_WORK_AREA)));
    }

    #[test]
    fn launch_follows_the_cursor_when_the_window_has_no_display_yet() {
        let (frames, work_areas) = two_display_layout();
        // Every launch positions a hidden, unplaced window: the cursor display
        // wins over `center`, which would otherwise pin it to main.
        let pick = pick_launch_work_area(
            None,
            &frames,
            &work_areas,
            [900.0, -500.0],
            Some(MAIN_FRAME),
        );
        assert_eq!(pick, Some((1, LAPTOP_WORK_AREA)));
        let pick = pick_launch_work_area(
            None,
            &frames,
            &work_areas,
            [1280.0, 700.0],
            Some(MAIN_FRAME),
        );
        assert_eq!(pick, Some((0, MAIN_WORK_AREA)));
    }

    #[test]
    fn hidden_launch_window_stays_on_its_configured_display_not_the_cursor_display() {
        let (frames, work_areas) = two_display_layout();
        let centered_launch_window = [640.0, 300.0, 1280.0, 800.0];
        let pick = pick_launch_work_area(
            Some(centered_launch_window),
            &frames,
            &work_areas,
            [900.0, -500.0],
            Some(MAIN_FRAME),
        );
        assert_eq!(pick, Some((0, MAIN_WORK_AREA)));
    }

    #[test]
    fn launch_falls_back_to_main_when_the_cursor_is_outside_every_display() {
        let (frames, work_areas) = two_display_layout();
        let pick = pick_launch_work_area(
            None,
            &frames,
            &work_areas,
            [99_999.0, 99_999.0],
            Some(MAIN_FRAME),
        );
        assert_eq!(pick, Some((0, MAIN_WORK_AREA)));
    }

    #[test]
    fn launch_uses_the_only_display_it_has() {
        let pick = pick_launch_work_area(
            None,
            &[LAPTOP_FRAME],
            &[LAPTOP_WORK_AREA],
            [0.0, 2000.0],
            None,
        );
        assert_eq!(pick, Some((0, LAPTOP_WORK_AREA)));
        assert_eq!(
            pick_launch_work_area(None, &[], &[], [0.0, 0.0], None),
            None,
            "no displays means no pick, never a stranded window"
        );
    }

    #[test]
    fn launch_skips_a_degenerate_work_area_for_the_next_candidate() {
        let (frames, mut work_areas) = two_display_layout();
        work_areas[1] = [417.0, -1081.0, 0.0, 0.0];
        // Cursor and window both sit on the broken panel: main must win over a
        // zero-size work area.
        let pick = pick_launch_work_area(
            Some([500.0, -900.0, 800.0, 600.0]),
            &frames,
            &work_areas,
            [900.0, -500.0],
            Some(MAIN_FRAME),
        );
        assert_eq!(pick, Some((0, MAIN_WORK_AREA)));
    }

    #[test]
    fn point_lookup_handles_negative_stacked_origins() {
        let (frames, _) = two_display_layout();
        assert_eq!(screen_index_for_point(&frames, [100.0, 100.0]), Some(0));
        assert_eq!(screen_index_for_point(&frames, [900.0, -500.0]), Some(1));
        // The shared edge belongs to the upper display; the lower one is
        // half-open there, so a straddling pick is deterministic.
        assert_eq!(screen_index_for_point(&frames, [900.0, 0.0]), Some(0));
        assert_eq!(screen_index_for_point(&frames, [99_999.0, 99_999.0]), None);
    }
}
