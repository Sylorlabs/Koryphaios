//! Native app window discovery, live capture, and interactive input for the
//! workspace "App window" tab.

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkspaceAppWindowInfo {
    pub(crate) window_id: u32,
    pub(crate) pid: i32,
    pub(crate) incarnation: String,
    pub(crate) app_name: String,
    pub(crate) title: String,
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) on_screen: bool,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum AppWindowInputAction {
    Click {
        x: f64,
        y: f64,
        #[serde(default)]
        button: Option<String>,
        #[serde(default)]
        clicks: Option<u32>,
    },
    PointerDown {
        x: f64,
        y: f64,
        #[serde(default)]
        button: Option<String>,
    },
    PointerMove {
        x: f64,
        y: f64,
        #[serde(default)]
        button: Option<String>,
    },
    PointerUp {
        x: f64,
        y: f64,
        #[serde(default)]
        button: Option<String>,
    },
    Scroll {
        x: f64,
        y: f64,
        dx: f64,
        dy: f64,
    },
    Text {
        text: String,
    },
    Key {
        key: String,
        #[serde(default)]
        modifiers: Vec<String>,
    },
    Focus,
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{AppWindowInputAction, WorkspaceAppWindowInfo};
    use block2::RcBlock;
    use objc2::{
        msg_send,
        rc::Retained,
        runtime::{AnyClass, AnyObject, Bool},
    };
    use objc2_foundation::{NSError, NSRect};
    use std::{
        collections::HashMap,
        ffi::{c_char, c_void, CStr, CString},
        ptr,
        sync::{Mutex, OnceLock},
        thread,
        time::Duration,
    };
    use tokio::sync::oneshot;

    type CFTypeRef = *const c_void;
    type CFArrayRef = *const c_void;
    type CFDictionaryRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFNumberRef = *const c_void;
    type CFDataRef = *const c_void;
    type CFMutableDataRef = *mut c_void;
    type CGImageRef = *mut c_void;
    type CGImageDestinationRef = *mut c_void;
    type CGEventRef = *mut c_void;
    type CGEventSourceRef = *const c_void;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CGPoint {
        x: f64,
        y: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CGSize {
        width: f64,
        height: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CGRect {
        origin: CGPoint,
        size: CGSize,
    }

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const K_CF_NUMBER_SINT32_TYPE: i32 = 3;
    const K_CF_NUMBER_SINT64_TYPE: i32 = 4;

    const K_CG_WINDOW_LIST_OPTION_ALL: u32 = 0;
    const K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY: u32 = 1 << 0;
    const K_CG_WINDOW_LIST_OPTION_INCLUDING_WINDOW: u32 = 1 << 3;
    const K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS: u32 = 1 << 4;

    const K_CG_EVENT_LEFT_MOUSE_DOWN: u32 = 1;
    const K_CG_EVENT_LEFT_MOUSE_UP: u32 = 2;
    const K_CG_EVENT_RIGHT_MOUSE_DOWN: u32 = 3;
    const K_CG_EVENT_RIGHT_MOUSE_UP: u32 = 4;
    const K_CG_EVENT_MOUSE_MOVED: u32 = 5;
    const K_CG_EVENT_LEFT_MOUSE_DRAGGED: u32 = 6;
    const K_CG_EVENT_RIGHT_MOUSE_DRAGGED: u32 = 7;
    const K_CG_EVENT_OTHER_MOUSE_DOWN: u32 = 25;
    const K_CG_EVENT_OTHER_MOUSE_UP: u32 = 26;
    const K_CG_EVENT_OTHER_MOUSE_DRAGGED: u32 = 27;

    const K_CG_MOUSE_BUTTON_LEFT: u32 = 0;
    const K_CG_MOUSE_BUTTON_RIGHT: u32 = 1;
    const K_CG_MOUSE_BUTTON_CENTER: u32 = 2;

    const K_CG_SCROLL_EVENT_UNIT_PIXEL: u32 = 0;
    const K_CG_MOUSE_EVENT_CLICK_STATE: u32 = 1;
    const K_CG_MOUSE_EVENT_WINDOW_UNDER_POINTER: u32 = 91;
    const K_CG_MOUSE_EVENT_WINDOW_UNDER_POINTER_CAN_HANDLE: u32 = 92;

    const K_CG_EVENT_FLAG_SHIFT: u64 = 0x0002_0000;
    const K_CG_EVENT_FLAG_CONTROL: u64 = 0x0004_0000;
    const K_CG_EVENT_FLAG_ALTERNATE: u64 = 0x0008_0000;
    const K_CG_EVENT_FLAG_COMMAND: u64 = 0x0010_0000;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: CFTypeRef);
        fn CFArrayGetCount(array: CFArrayRef) -> isize;
        fn CFArrayGetValueAtIndex(array: CFArrayRef, idx: isize) -> *const c_void;
        fn CFDictionaryGetValue(dict: CFDictionaryRef, key: *const c_void) -> *const c_void;
        fn CFStringCreateWithCString(
            alloc: CFTypeRef,
            c_str: *const c_char,
            encoding: u32,
        ) -> CFStringRef;
        fn CFStringGetCString(
            the_string: CFStringRef,
            buffer: *mut c_char,
            buffer_size: isize,
            encoding: u32,
        ) -> bool;
        fn CFNumberGetValue(
            number: CFNumberRef,
            the_type: i32,
            value_ptr: *mut c_void,
        ) -> bool;
        fn CFBooleanGetValue(boolean: CFTypeRef) -> bool;
        fn CFDataCreateMutable(alloc: CFTypeRef, capacity: isize) -> CFMutableDataRef;
        fn CFDataGetLength(data: CFDataRef) -> isize;
        fn CFDataGetBytePtr(data: CFDataRef) -> *const u8;
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGWindowListCopyWindowInfo(option: u32, relative_to: u32) -> CFArrayRef;
        fn CGRectMakeWithDictionaryRepresentation(
            dict: CFDictionaryRef,
            rect: *mut CGRect,
        ) -> bool;
        fn CGPreflightScreenCaptureAccess() -> bool;
        fn CGRequestScreenCaptureAccess() -> bool;
        fn CGEventCreateMouseEvent(
            source: CGEventSourceRef,
            mouse_type: u32,
            mouse_cursor_position: CGPoint,
            mouse_button: u32,
        ) -> CGEventRef;
        fn CGEventCreateScrollWheelEvent2(
            source: CGEventSourceRef,
            units: u32,
            wheel_count: u32,
            wheel1: i32,
            wheel2: i32,
            wheel3: i32,
        ) -> CGEventRef;
        fn CGEventCreateKeyboardEvent(
            source: CGEventSourceRef,
            virtual_key: u16,
            key_down: bool,
        ) -> CGEventRef;
        fn CGEventKeyboardSetUnicodeString(
            event: CGEventRef,
            string_length: usize,
            unicode_string: *const u16,
        );
        fn CGEventSetIntegerValueField(event: CGEventRef, field: u32, value: i64);
        fn CGEventSetFlags(event: CGEventRef, flags: u64);
        fn CGEventPostToPid(pid: i32, event: CGEventRef);
    }

    #[link(name = "ImageIO", kind = "framework")]
    extern "C" {
        fn CGImageDestinationCreateWithData(
            data: CFMutableDataRef,
            type_id: CFStringRef,
            count: usize,
            options: CFDictionaryRef,
        ) -> CGImageDestinationRef;
        fn CGImageDestinationAddImage(
            idst: CGImageDestinationRef,
            image: CGImageRef,
            properties: CFDictionaryRef,
        );
        fn CGImageDestinationFinalize(idst: CGImageDestinationRef) -> bool;
    }

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> bool;
    }

    // Cached SCContentFilter (retained raw pointer) + frame size per window ID.
    struct CachedFilter {
        filter_ptr: usize,
        width: usize,
        height: usize,
    }

    static SCK_LOADED: OnceLock<bool> = OnceLock::new();
    static FILTER_CACHE: OnceLock<Mutex<HashMap<u32, CachedFilter>>> = OnceLock::new();
    static SCREEN_ACCESS_REQUESTED: OnceLock<()> = OnceLock::new();

    fn ensure_sck_loaded() -> bool {
        *SCK_LOADED.get_or_init(|| {
            let path = CString::new(
                "/System/Library/Frameworks/ScreenCaptureKit.framework/ScreenCaptureKit",
            )
            .expect("valid framework path");
            let handle =
                unsafe { libc::dlopen(path.as_ptr(), libc::RTLD_LAZY | libc::RTLD_GLOBAL) };
            !handle.is_null()
        })
    }

    unsafe fn cf_string(s: &str) -> CFStringRef {
        let c = CString::new(s).unwrap_or_else(|_| CString::new("").unwrap());
        CFStringCreateWithCString(ptr::null(), c.as_ptr(), K_CF_STRING_ENCODING_UTF8)
    }

    unsafe fn read_cf_string(value: *const c_void) -> Option<String> {
        if value.is_null() {
            return None;
        }
        let mut buf = [0i8; 1024];
        if CFStringGetCString(
            value,
            buf.as_mut_ptr(),
            buf.len() as isize,
            K_CF_STRING_ENCODING_UTF8,
        ) {
            let text = CStr::from_ptr(buf.as_ptr()).to_string_lossy().into_owned();
            Some(text)
        } else {
            None
        }
    }

    unsafe fn read_cf_i32(dict: CFDictionaryRef, key: CFStringRef) -> Option<i32> {
        let val = CFDictionaryGetValue(dict, key);
        if val.is_null() {
            return None;
        }
        let mut out = 0i32;
        if CFNumberGetValue(val, K_CF_NUMBER_SINT32_TYPE, &mut out as *mut i32 as *mut c_void) {
            return Some(out);
        }
        let mut wide = 0i64;
        if CFNumberGetValue(val, K_CF_NUMBER_SINT64_TYPE, &mut wide as *mut i64 as *mut c_void) {
            return Some(wide as i32);
        }
        None
    }

    unsafe fn read_cf_u32(dict: CFDictionaryRef, key: CFStringRef) -> Option<u32> {
        let val = CFDictionaryGetValue(dict, key);
        if val.is_null() {
            return None;
        }
        let mut wide = 0i64;
        if CFNumberGetValue(val, K_CF_NUMBER_SINT64_TYPE, &mut wide as *mut i64 as *mut c_void)
            && wide >= 0
        {
            return Some(wide as u32);
        }
        let mut narrow = 0i32;
        if CFNumberGetValue(val, K_CF_NUMBER_SINT32_TYPE, &mut narrow as *mut i32 as *mut c_void)
            && narrow >= 0
        {
            return Some(narrow as u32);
        }
        None
    }

    unsafe fn read_cf_bool(dict: CFDictionaryRef, key: CFStringRef) -> bool {
        let val = CFDictionaryGetValue(dict, key);
        if val.is_null() {
            return false;
        }
        CFBooleanGetValue(val)
    }

    #[derive(Clone)]
    pub(super) struct WindowLookup {
        pub(super) pid: i32,
        pub(super) title: String,
        bounds: CGRect,
    }
    impl WindowLookup {
        pub(super) fn geometry(&self) -> (f64, f64, f64, f64) {
            (self.bounds.origin.x, self.bounds.origin.y, self.bounds.size.width, self.bounds.size.height)
        }
    }

    // AX permission alone does not establish actual delivery to a selected
    // AppKit window. Real fixture events reached its process with windowNumber
    // 0 and never reached its NSResponder. Fail closed until a public,
    // selected-window pointer route is verified end to end.
    pub(super) fn control_available() -> bool { false }

    // Identity is not a PID alone: bind the session to the process incarnation.
    pub(super) fn process_incarnation(pid: i32) -> Option<u64> {
        let cls=AnyClass::get(c"NSRunningApplication")?;
        unsafe {
            let app: Option<Retained<AnyObject>>=msg_send![cls,runningApplicationWithProcessIdentifier:pid];
            let app=app?;
            let date: Option<Retained<AnyObject>>=msg_send![&*app,launchDate];
            let date=date?;
            let stamp:f64=msg_send![&*date,timeIntervalSince1970];
            if stamp.is_finite() { Some(stamp.to_bits()) } else { None }
        }
    }

    pub(super) fn lookup_window_bounds(window_id: u32) -> Option<WindowLookup> {
        unsafe {
            let list = CGWindowListCopyWindowInfo(
                K_CG_WINDOW_LIST_OPTION_INCLUDING_WINDOW,
                window_id,
            );
            if list.is_null() {
                return None;
            }
            let key_pid = cf_string("kCGWindowOwnerPID");
            let key_id = cf_string("kCGWindowNumber");
            let key_title = cf_string("kCGWindowName");
            let key_bounds = cf_string("kCGWindowBounds");
            let mut found = None;
            if CFArrayGetCount(list) > 0 {
                let dict = CFArrayGetValueAtIndex(list, 0);
                if !dict.is_null() && read_cf_u32(dict, key_id) == Some(window_id) {
                    if let Some(pid) = read_cf_i32(dict, key_pid) {
                        let bounds_val = CFDictionaryGetValue(dict, key_bounds);
                        let mut rect = CGRect::default();
                        if !bounds_val.is_null()
                            && CGRectMakeWithDictionaryRepresentation(bounds_val, &mut rect)
                            && rect.size.width > 1.0
                            && rect.size.height > 1.0
                        {
                            let title = read_cf_string(CFDictionaryGetValue(dict, key_title)).unwrap_or_default().trim().to_owned();
                            found = Some(WindowLookup { pid, title, bounds: rect });
                        }
                    }
                }
            }
            CFRelease(key_pid);
            CFRelease(key_id);
            CFRelease(key_title);
            CFRelease(key_bounds);
            CFRelease(list);
            found
        }
    }

    pub(super) fn list_windows() -> Result<Vec<WorkspaceAppWindowInfo>, String> {
        let own_pid = std::process::id() as i32;
        let mut results = Vec::new();
        let mut seen = std::collections::HashSet::new();
        let mut incarnations = HashMap::<i32,Option<u64>>::new();
        unsafe {
            let key_number = cf_string("kCGWindowNumber");
            let key_pid = cf_string("kCGWindowOwnerPID");
            let key_owner = cf_string("kCGWindowOwnerName");
            let key_name = cf_string("kCGWindowName");
            let key_layer = cf_string("kCGWindowLayer");
            let key_bounds = cf_string("kCGWindowBounds");
            let key_onscreen = cf_string("kCGWindowIsOnscreen");

            for option in [
                K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY | K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS,
                K_CG_WINDOW_LIST_OPTION_ALL | K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS,
            ] {
                let list = CGWindowListCopyWindowInfo(option, 0);
                if list.is_null() {
                    continue;
                }
                let count = CFArrayGetCount(list);
                for idx in 0..count {
                    let dict = CFArrayGetValueAtIndex(list, idx);
                    if dict.is_null() {
                        continue;
                    }
                    let Some(window_id) = read_cf_u32(dict, key_number) else {
                        continue;
                    };
                    if !seen.insert(window_id) {
                        continue;
                    }
                    let Some(pid) = read_cf_i32(dict, key_pid) else {
                        continue;
                    };
                    if pid <= 0 || pid == own_pid {
                        continue;
                    }
                    let Some(incarnation)=*incarnations.entry(pid).or_insert_with(|| process_incarnation(pid)) else { continue; };
                    let layer = read_cf_i32(dict, key_layer).unwrap_or(-1);
                    if layer != 0 {
                        continue;
                    }
                    let bounds_val = CFDictionaryGetValue(dict, key_bounds);
                    let mut rect = CGRect::default();
                    if bounds_val.is_null()
                        || !CGRectMakeWithDictionaryRepresentation(bounds_val, &mut rect)
                    {
                        continue;
                    }
                    if rect.size.width < 60.0 || rect.size.height < 60.0 {
                        continue;
                    }
                    let app_name = read_cf_string(CFDictionaryGetValue(dict, key_owner))
                        .unwrap_or_default()
                        .trim()
                        .to_owned();
                    if app_name.is_empty()
                        || matches!(
                            app_name.as_str(),
                            "Window Server"
                                | "Dock"
                                | "Notification Center"
                                | "Control Center"
                                | "SystemUIServer"
                                | "Spotlight"
                        )
                    {
                        continue;
                    }
                    let title = read_cf_string(CFDictionaryGetValue(dict, key_name))
                        .unwrap_or_default()
                        .trim()
                        .to_owned();
                    let on_screen = read_cf_bool(dict, key_onscreen);
                    results.push(WorkspaceAppWindowInfo {
                        window_id,
                        pid,
                        incarnation: format!("{incarnation:016x}"),
                        app_name,
                        title,
                        width: rect.size.width.round() as u32,
                        height: rect.size.height.round() as u32,
                        on_screen,
                    });
                }
                CFRelease(list);
            }

            CFRelease(key_number);
            CFRelease(key_pid);
            CFRelease(key_owner);
            CFRelease(key_name);
            CFRelease(key_layer);
            CFRelease(key_bounds);
            CFRelease(key_onscreen);
        }
        // Prefer on-screen windows first, then sort by app name & title.
        results.sort_by(|a, b| {
            b.on_screen
                .cmp(&a.on_screen)
                .then_with(|| a.app_name.cmp(&b.app_name))
                .then_with(|| a.title.cmp(&b.title))
        });
        Ok(results)
    }

    unsafe fn encode_cgimage_jpeg(image: CGImageRef) -> Result<Vec<u8>, String> {
        if image.is_null() {
            return Err("Window capture returned an empty image.".into());
        }
        let data = CFDataCreateMutable(ptr::null(), 0);
        if data.is_null() {
            return Err("Could not allocate image buffer.".into());
        }
        let jpeg_uti = cf_string("public.jpeg");
        let dest = CGImageDestinationCreateWithData(data, jpeg_uti, 1, ptr::null());
        CFRelease(jpeg_uti);
        if dest.is_null() {
            CFRelease(data);
            return Err("Could not initialize JPEG encoder.".into());
        }
        CGImageDestinationAddImage(dest, image, ptr::null());
        let ok = CGImageDestinationFinalize(dest);
        CFRelease(dest);
        if !ok {
            CFRelease(data);
            return Err("Could not encode captured window frame.".into());
        }
        let len = CFDataGetLength(data);
        let bytes = if len > 0 {
            let ptr = CFDataGetBytePtr(data);
            std::slice::from_raw_parts(ptr, len as usize).to_vec()
        } else {
            Vec::new()
        };
        CFRelease(data);
        if bytes.is_empty() {
            return Err("Window frame was empty.".into());
        }
        Ok(bytes)
    }

    pub(super) fn invalidate_filter(window_id: u32) {
        let cache = FILTER_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
        if let Ok(mut guard) = cache.lock() {
            if let Some(old) = guard.remove(&window_id) {
                unsafe {
                    let _ = Retained::<AnyObject>::from_raw(old.filter_ptr as *mut AnyObject);
                }
            }
        }
    }

    async fn resolve_filter(window_id: u32) -> Result<(usize, usize, usize), String> {
        let cache = FILTER_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
        if let Ok(guard) = cache.lock() {
            if let Some(entry) = guard.get(&window_id) {
                let (w, h) = lookup_window_bounds(window_id)
                    .map(|l| (l.bounds.size.width.round() as usize, l.bounds.size.height.round() as usize))
                    .unwrap_or((entry.width, entry.height));
                let (w, h) = crate::workspace_app_window_fit::proportional_capture_size(w, h)
                    .ok_or("Window dimensions invalid.")?;
                return Ok((entry.filter_ptr, w, h));
            }
        }

        let sc_content_cls = AnyClass::get(c"SCShareableContent")
            .ok_or("ScreenCaptureKit SCShareableContent is unavailable on this macOS version.")?;
        let filter_cls = AnyClass::get(c"SCContentFilter")
            .ok_or("ScreenCaptureKit SCContentFilter is unavailable.")?;

        let (tx, rx) = oneshot::channel::<Result<(usize, usize, usize), String>>();
        {
            let sender = Mutex::new(Some(tx));
            let done = RcBlock::new(move |content: *mut AnyObject, error: *mut NSError| {
                let Some(tx) = sender.lock().ok().and_then(|mut g| g.take()) else {
                    return;
                };
                if !error.is_null() || content.is_null() {
                    let _ = tx.send(Err(
                        "Grant Screen Recording permission to Koryphaios in System Settings → Privacy & Security → Screen & System Audio Recording.".into(),
                    ));
                    return;
                }
                let result: Result<(usize, usize, usize), String> = unsafe {
                    let windows: Option<Retained<AnyObject>> = msg_send![content, windows];
                    let Some(windows) = windows else {
                        let _ = tx.send(Err("Could not read shareable windows.".into()));
                        return;
                    };
                    let count: usize = msg_send![&*windows, count];
                    let mut matched: Option<(usize, usize, usize)> = None;
                    for i in 0..count {
                        let win: *mut AnyObject = msg_send![&*windows, objectAtIndex: i];
                        if win.is_null() {
                            continue;
                        }
                        let wid: u32 = msg_send![win, windowID];
                        if wid == window_id {
                            let frame: NSRect = msg_send![win, frame];
                            let raw_filter: *mut AnyObject = {
                                let alloc: *mut AnyObject = msg_send![filter_cls, alloc];
                                msg_send![alloc, initWithDesktopIndependentWindow: win]
                            };
                            if let Some(retained) = Retained::from_raw(raw_filter) {
                                let ptr_val = Retained::into_raw(retained) as usize;
                                if let Some((w,h)) = crate::workspace_app_window_fit::proportional_capture_size(
                                    frame.size.width.round() as usize, frame.size.height.round() as usize) {
                                    matched = Some((ptr_val, w, h));
                                } else {
                                    let _ = Retained::<AnyObject>::from_raw(ptr_val as *mut AnyObject);
                                }
                            }
                            break;
                        }
                    }
                    matched.ok_or_else(|| "The selected app window is no longer open.".into())
                };
                let _ = tx.send(result);
            });

            unsafe {
                let _: () = msg_send![
                    sc_content_cls,
                    getShareableContentExcludingDesktopWindows: Bool::YES,
                    onScreenWindowsOnly: Bool::NO,
                    completionHandler: &*done
                ];
            }
        }

        let (filter_ptr, w, h) = tokio::time::timeout(Duration::from_secs(4), rx)
            .await
            .map_err(|_| "Timed out looking up the selected app window.".to_string())?
            .map_err(|_| "Window lookup was interrupted.".to_string())??;

        if let Ok(mut guard) = cache.lock() {
            if let Some(old) = guard.insert(
                window_id,
                CachedFilter {
                    filter_ptr,
                    width: w,
                    height: h,
                },
            ) {
                unsafe {
                    let _ = Retained::<AnyObject>::from_raw(old.filter_ptr as *mut AnyObject);
                }
            }
        }
        Ok((filter_ptr, w, h))
    }

    async fn capture_with_filter(
        filter_ptr: usize,
        width: usize,
        height: usize,
    ) -> Result<Vec<u8>, String> {
        let mgr_cls = AnyClass::get(c"SCScreenshotManager")
            .ok_or("ScreenCaptureKit SCScreenshotManager requires macOS 14 or newer.")?;
        let cfg_cls = AnyClass::get(c"SCStreamConfiguration")
            .ok_or("ScreenCaptureKit SCStreamConfiguration is unavailable.")?;

        let (tx, rx) = oneshot::channel::<Result<Vec<u8>, String>>();
        {
            let sender = Mutex::new(Some(tx));
            let done = RcBlock::new(move |image: CGImageRef, error: *mut NSError| {
                let Some(tx) = sender.lock().ok().and_then(|mut g| g.take()) else {
                    return;
                };
                if !error.is_null() || image.is_null() {
                    let _ = tx.send(Err("Could not capture the selected window frame.".into()));
                    return;
                }
                let encoded = unsafe { encode_cgimage_jpeg(image) };
                let _ = tx.send(encoded);
            });

            unsafe {
                let raw_cfg: *mut AnyObject = {
                    let alloc: *mut AnyObject = msg_send![cfg_cls, alloc];
                    msg_send![alloc, init]
                };
                let cfg = Retained::from_raw(raw_cfg)
                    .ok_or("Could not allocate SCStreamConfiguration.")?;
                let _: () = msg_send![&*cfg, setWidth: width];
                let _: () = msg_send![&*cfg, setHeight: height];
                let _: () = msg_send![&*cfg, setShowsCursor: Bool::NO];
                let _: () = msg_send![&*cfg, setIgnoreShadowsSingleWindow: Bool::YES];
                let filter_obj = filter_ptr as *mut AnyObject;
                let _: () = msg_send![
                    mgr_cls,
                    captureImageWithFilter: filter_obj,
                    configuration: &*cfg,
                    completionHandler: &*done
                ];
            }
        }

        tokio::time::timeout(Duration::from_secs(3), rx)
            .await
            .map_err(|_| "Timed out capturing the selected app window.".to_string())?
            .map_err(|_| "Window capture was interrupted.".to_string())?
    }

    pub(super) async fn capture_frame(window_id: u32) -> Result<Vec<u8>, String> {
        if window_id == 0 {
            return Err("Invalid window ID.".into());
        }
        if !unsafe { CGPreflightScreenCaptureAccess() } {
            SCREEN_ACCESS_REQUESTED.get_or_init(|| unsafe {
                let _ = CGRequestScreenCaptureAccess();
            });
            return Err(
                "Grant Screen Recording permission to Koryphaios in System Settings → Privacy & Security → Screen & System Audio Recording, then try again.".into(),
            );
        }
        if !ensure_sck_loaded() {
            return Err("ScreenCaptureKit is unavailable on this macOS version.".into());
        }

        let (filter_ptr, w, h) = resolve_filter(window_id).await?;
        match capture_with_filter(filter_ptr, w, h).await {
            Ok(bytes) => Ok(bytes),
            Err(_) => {
                // Retry once after refreshing the cached SCContentFilter (window may have resized/recreated).
                invalidate_filter(window_id);
                let (fresh_ptr, fw, fh) = resolve_filter(window_id).await?;
                capture_with_filter(fresh_ptr, fw, fh).await
            }
        }
    }

    fn clamp_unit(value: f64) -> f64 {
        if !value.is_finite() {
            return 0.5;
        }
        value.clamp(0.0, 1.0)
    }

    fn macos_keycode(key: &str) -> Option<u16> {
        match key.to_ascii_lowercase().as_str() {
            "a" => Some(0),
            "s" => Some(1),
            "d" => Some(2),
            "f" => Some(3),
            "h" => Some(4),
            "g" => Some(5),
            "z" => Some(6),
            "x" => Some(7),
            "c" => Some(8),
            "v" => Some(9),
            "b" => Some(11),
            "q" => Some(12),
            "w" => Some(13),
            "e" => Some(14),
            "r" => Some(15),
            "y" => Some(16),
            "t" => Some(17),
            "1" => Some(18),
            "2" => Some(19),
            "3" => Some(20),
            "4" => Some(21),
            "6" => Some(22),
            "5" => Some(23),
            "=" => Some(24),
            "9" => Some(25),
            "7" => Some(26),
            "-" => Some(27),
            "8" => Some(28),
            "0" => Some(29),
            "]" => Some(30),
            "o" => Some(31),
            "u" => Some(32),
            "[" => Some(33),
            "i" => Some(34),
            "p" => Some(35),
            "enter" | "return" => Some(36),
            "l" => Some(37),
            "j" => Some(38),
            "'" => Some(39),
            "k" => Some(40),
            ";" => Some(41),
            "\\" => Some(42),
            "," => Some(43),
            "/" => Some(44),
            "n" => Some(45),
            "m" => Some(46),
            "." => Some(47),
            "tab" => Some(48),
            "space" | " " => Some(49),
            "`" => Some(50),
            "backspace" => Some(51),
            "escape" | "esc" => Some(53),
            "delete" => Some(117),
            "home" => Some(115),
            "end" => Some(119),
            "pageup" => Some(116),
            "pagedown" => Some(121),
            "arrowleft" | "left" => Some(123),
            "arrowright" | "right" => Some(124),
            "arrowdown" | "down" => Some(125),
            "arrowup" | "up" => Some(126),
            "f1" => Some(122),
            "f2" => Some(120),
            "f3" => Some(99),
            "f4" => Some(118),
            "f5" => Some(96),
            "f6" => Some(97),
            "f7" => Some(98),
            "f8" => Some(100),
            "f9" => Some(101),
            "f10" => Some(109),
            "f11" => Some(103),
            "f12" => Some(111),
            _ => None,
        }
    }

    fn modifier_flags(modifiers: &[String]) -> u64 {
        let mut flags = 0u64;
        for item in modifiers {
            match item.to_ascii_lowercase().as_str() {
                "shift" => flags |= K_CG_EVENT_FLAG_SHIFT,
                "ctrl" | "control" => flags |= K_CG_EVENT_FLAG_CONTROL,
                "alt" | "option" => flags |= K_CG_EVENT_FLAG_ALTERNATE,
                "meta" | "cmd" | "command" => flags |= K_CG_EVENT_FLAG_COMMAND,
                _ => {}
            }
        }
        flags
    }

    fn mouse_button_spec(button: Option<&str>) -> (u32, u32, u32, u32) {
        match button.unwrap_or("left") {
            "right" => (
                K_CG_MOUSE_BUTTON_RIGHT,
                K_CG_EVENT_RIGHT_MOUSE_DOWN,
                K_CG_EVENT_RIGHT_MOUSE_DRAGGED,
                K_CG_EVENT_RIGHT_MOUSE_UP,
            ),
            "middle" => (
                K_CG_MOUSE_BUTTON_CENTER,
                K_CG_EVENT_OTHER_MOUSE_DOWN,
                K_CG_EVENT_OTHER_MOUSE_DRAGGED,
                K_CG_EVENT_OTHER_MOUSE_UP,
            ),
            _ => (
                K_CG_MOUSE_BUTTON_LEFT,
                K_CG_EVENT_LEFT_MOUSE_DOWN,
                K_CG_EVENT_LEFT_MOUSE_DRAGGED,
                K_CG_EVENT_LEFT_MOUSE_UP,
            ),
        }
    }

    unsafe fn post_mouse(
        pid: i32,
        window_id: u32,
        event_type: u32,
        point: CGPoint,
        button: u32,
        click_state: i64,
    ) {
        let event = CGEventCreateMouseEvent(ptr::null(), event_type, point, button);
        if event.is_null() {
            return;
        }
        CGEventSetIntegerValueField(event, K_CG_MOUSE_EVENT_CLICK_STATE, click_state);
        CGEventSetIntegerValueField(event, K_CG_MOUSE_EVENT_WINDOW_UNDER_POINTER, window_id as i64);
        CGEventSetIntegerValueField(
            event,
            K_CG_MOUSE_EVENT_WINDOW_UNDER_POINTER_CAN_HANDLE,
            window_id as i64,
        );
        CGEventPostToPid(pid, event);
        CFRelease(event);
    }

    pub(super) fn deliver_input(window_id: u32, identity: &crate::workspace_app_window_fit::Selection, action: AppWindowInputAction) -> Result<(), String> {
        if !unsafe { AXIsProcessTrusted() } {
            return Err(
                "Grant Accessibility permission to Koryphaios in System Settings → Privacy & Security → Accessibility to control this window.".into(),
            );
        }
        let target = lookup_window_bounds(window_id)
            .ok_or("The selected app window is no longer available.")?;
        if target.pid != identity.pid || target.title != identity.title || window_id != identity.window_id {
            return Err("The selected window changed. Select it again.".into());
        }
        let to_point = |nx: f64, ny: f64| CGPoint {
            x: target.bounds.origin.x + clamp_unit(nx) * target.bounds.size.width,
            y: target.bounds.origin.y + clamp_unit(ny) * target.bounds.size.height,
        };

        unsafe {
            match action {
                AppWindowInputAction::Focus => {
                    if let Some(cls) = AnyClass::get(c"NSRunningApplication") {
                        let app: Option<Retained<AnyObject>> = msg_send![
                            cls,
                            runningApplicationWithProcessIdentifier: target.pid
                        ];
                        if let Some(app) = app {
                            let _: bool = msg_send![&*app, activateWithOptions: 1usize << 1];
                        }
                    }
                }
                AppWindowInputAction::Click {
                    x,
                    y,
                    button,
                    clicks,
                } => {
                    let pt = to_point(x, y);
                    let (btn, down, _, up) = mouse_button_spec(button.as_deref());
                    let count = clicks.unwrap_or(1).clamp(1, 3);
                    for click in 1..=count {
                        post_mouse(target.pid, window_id, down, pt, btn, click as i64);
                        thread::sleep(Duration::from_millis(12));
                        post_mouse(target.pid, window_id, up, pt, btn, click as i64);
                        if click < count {
                            thread::sleep(Duration::from_millis(25));
                        }
                    }
                }
                AppWindowInputAction::PointerDown { x, y, button } => {
                    let pt = to_point(x, y);
                    let (btn, down, _, _) = mouse_button_spec(button.as_deref());
                    post_mouse(target.pid, window_id, down, pt, btn, 1);
                }
                AppWindowInputAction::PointerMove { x, y, button } => {
                    let pt = to_point(x, y);
                    if let Some(btn_name) = button.as_deref() {
                        let (btn, _, drag, _) = mouse_button_spec(Some(btn_name));
                        post_mouse(target.pid, window_id, drag, pt, btn, 0);
                    } else {
                        post_mouse(
                            target.pid,
                            window_id,
                            K_CG_EVENT_MOUSE_MOVED,
                            pt,
                            K_CG_MOUSE_BUTTON_LEFT,
                            0,
                        );
                    }
                }
                AppWindowInputAction::PointerUp { x, y, button } => {
                    let pt = to_point(x, y);
                    let (btn, _, _, up) = mouse_button_spec(button.as_deref());
                    post_mouse(target.pid, window_id, up, pt, btn, 1);
                }
                AppWindowInputAction::Scroll { x, y, dx, dy } => {
                    let pt = to_point(x, y);
                    // Position the window pointer context before posting the scroll wheel event.
                    post_mouse(
                        target.pid,
                        window_id,
                        K_CG_EVENT_MOUSE_MOVED,
                        pt,
                        K_CG_MOUSE_BUTTON_LEFT,
                        0,
                    );
                    let wy = (-dy.round()).clamp(-600.0, 600.0) as i32;
                    let wx = (-dx.round()).clamp(-600.0, 600.0) as i32;
                    let event = CGEventCreateScrollWheelEvent2(
                        ptr::null(),
                        K_CG_SCROLL_EVENT_UNIT_PIXEL,
                        2,
                        wy,
                        wx,
                        0,
                    );
                    if !event.is_null() {
                        CGEventSetIntegerValueField(
                            event,
                            K_CG_MOUSE_EVENT_WINDOW_UNDER_POINTER,
                            window_id as i64,
                        );
                        CGEventSetIntegerValueField(
                            event,
                            K_CG_MOUSE_EVENT_WINDOW_UNDER_POINTER_CAN_HANDLE,
                            window_id as i64,
                        );
                        CGEventPostToPid(target.pid, event);
                        CFRelease(event);
                    }
                }
                AppWindowInputAction::Text { text } => {
                    let utf16: Vec<u16> = text.encode_utf16().collect();
                    if utf16.is_empty() {
                        return Ok(());
                    }
                    // Deliver in small chunks so CGEventKeyboardSetUnicodeString stays within OS limits.
                    for chunk in utf16.chunks(20) {
                        let down = CGEventCreateKeyboardEvent(ptr::null(), 0, true);
                        if !down.is_null() {
                            CGEventKeyboardSetUnicodeString(down, chunk.len(), chunk.as_ptr());
                            CGEventPostToPid(target.pid, down);
                            CFRelease(down);
                        }
                        let up = CGEventCreateKeyboardEvent(ptr::null(), 0, false);
                        if !up.is_null() {
                            CGEventKeyboardSetUnicodeString(up, chunk.len(), chunk.as_ptr());
                            CGEventPostToPid(target.pid, up);
                            CFRelease(up);
                        }
                    }
                }
                AppWindowInputAction::Key { key, modifiers } => {
                    let Some(code) = macos_keycode(&key) else {
                        return Ok(());
                    };
                    let flags = modifier_flags(&modifiers);
                    let down = CGEventCreateKeyboardEvent(ptr::null(), code, true);
                    if !down.is_null() {
                        if flags != 0 {
                            CGEventSetFlags(down, flags);
                        }
                        CGEventPostToPid(target.pid, down);
                        CFRelease(down);
                    }
                    thread::sleep(Duration::from_millis(8));
                    let up = CGEventCreateKeyboardEvent(ptr::null(), code, false);
                    if !up.is_null() {
                        if flags != 0 {
                            CGEventSetFlags(up, flags);
                        }
                        CGEventPostToPid(target.pid, up);
                        CFRelease(up);
                    }
                }
            }
        }
        Ok(())
    }
}

#[tauri::command]
pub(crate) async fn list_workspace_app_windows() -> Result<Vec<WorkspaceAppWindowInfo>, String> {
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(macos::list_windows)
            .await
            .map_err(|error| format!("Could not list app windows: {error}"))?
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("Native interactive app window streaming is currently available on macOS.".into())
    }
}

#[cfg(target_os = "macos")]
mod sessions {
    use super::{macos, AppWindowInputAction};
    use crate::workspace_app_window_fit::{self as fit, Selection, Size};
    use std::{collections::HashMap, io::Read, sync::{Arc, Mutex, OnceLock, atomic::{AtomicBool, AtomicU64, Ordering}}};
    use tokio::sync::Mutex as AsyncMutex;

    #[derive(Clone)]
    struct Pressed { x: f64, y: f64, button: Option<String> }

    pub(super) struct Session {
        selection: Selection,
        geometry: (f64, f64, f64, f64),
        incarnation: u64,
        original: fit::OriginalSize,
        revision: u32,
        frame_ready: bool,
        pressed: Option<Pressed>,
        can_resize: bool,
        control: bool,
    }
    pub(super) struct Handle { window_id:u32, pid:i32, revoked: AtomicBool, state: AsyncMutex<Session> }
    type Registry = HashMap<String, Arc<Handle>>;
    static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();
    static EPOCH: AtomicU64 = AtomicU64::new(0);
    pub(super) fn epoch()->u64 { EPOCH.load(Ordering::Acquire) }
    fn registry() -> &'static Mutex<Registry> { REGISTRY.get_or_init(|| Mutex::new(HashMap::new())) }

    fn token() -> Result<String,String> {
        let mut bytes=[0u8;16];
        std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut bytes))
            .map_err(|_| "Could not create local share session.")?;
        Ok(bytes.iter().map(|b|format!("{b:02x}")).collect())
    }
    fn session(id: &str) -> Result<Arc<Handle>,String> {
        let list=registry().lock().map_err(|_| "Window session unavailable.")?;
        list.get(id).cloned().ok_or("Window sharing session ended.".into())
    }
    fn live(handle: &Handle) -> Result<(),String> {
        if handle.revoked.load(Ordering::Acquire) { Err("Window sharing session ended.".into()) } else { Ok(()) }
    }
    fn checked_geometry(selection:&Selection,incarnation:u64)->Result<(f64,f64,f64,f64),String> {
        if macos::process_incarnation(selection.pid)!=Some(incarnation) {
            return Err("Selected app process changed. Select it again.".into());
        }
        let window=macos::lookup_window_bounds(selection.window_id).ok_or("Selected window is closed.")?;
        if window.pid != selection.pid || window.title != selection.title {
            return Err("Selected window identity changed. Select it again.".into());
        }
        Ok(window.geometry())
    }
    fn same_geometry(a:(f64,f64,f64,f64),b:(f64,f64,f64,f64))->bool {
        [a.0-b.0,a.1-b.1,a.2-b.2,a.3-b.3].iter().all(|n|n.is_finite() && n.abs()<=1.0)
    }
    fn next_revision(s:&mut Session)->Result<(),String> {
        s.revision=s.revision.checked_add(1).ok_or("Window sharing revision expired.")?;
        s.frame_ready=false;
        Ok(())
    }
    pub(super) fn begin(window_id:u32,pid:i32,title:String,incarnation:u64,expected_epoch:u64)->Result<super::WindowSessionInfo,String> {
        if window_id==0 || pid<=0 || pid==std::process::id() as i32 { return Err("Invalid selected window.".into()); }
        let selection=Selection{window_id,pid,title};
        let geometry=checked_geometry(&selection,incarnation)?;
        // Recheck that the window is from the actual current picker list, not
        // an arbitrary system window, our own UI, or another webview.
        if !macos::list_windows()?.iter().any(|w|w.window_id==window_id && w.pid==pid && w.title==selection.title && w.incarnation==format!("{incarnation:016x}")) {
            return Err("Selected window no longer appears in the picker.".into());
        }
        let min=Size{width:60.0,height:60.0};
        let max=Size{width:3840.0,height:2160.0};
        let original=fit::OriginalSize::new(Size{width:geometry.2,height:geometry.3},min,max);
        let capability=fit::capability(&selection).and_then(|rect| if original.supported() {
            Ok(rect)
        } else { Err("The original window dimensions cannot be safely restored; preview Fit only.".into()) });
        let control=macos::control_available();
        let can_resize=capability.is_ok();
        let revision=1;
        let id=token()?;
        let mut list=registry().lock().map_err(|_| "Window sharing session unavailable.")?;
        if epoch()!=expected_epoch { return Err("App shell reloaded during selection.".into()); }
        if list.values().any(|h| h.window_id==window_id && h.pid==pid) { return Err("This app window already has a local preview.".into()); }
        if list.len()>=16 { return Err("Too many local window previews; close one first.".into()); }
        list.insert(id.clone(),Arc::new(Handle{window_id,pid,revoked:AtomicBool::new(false),state:AsyncMutex::new(Session{
            selection,geometry,incarnation,original,revision,frame_ready:false,pressed:None,can_resize,control
        })}));
        Ok(super::WindowSessionInfo {
            session_id:id, revision, control, can_resize,
            control_reason:Some("Direct app-window pointer control is not available on this macOS route. Viewing and supported physical Fit remain available.".into()),
            resize_reason:capability.err(), width:geometry.2, height:geometry.3,
            min_width:60.0,min_height:60.0,max_width:3840.0,max_height:2160.0,
        })
    }
    pub(super) async fn frame(id:&str)->Result<Vec<u8>,String> {
        let handle=session(id)?;
        let mut state=handle.state.lock().await;
        live(&handle)?;
        let before=checked_geometry(&state.selection,state.incarnation)?;
        if !same_geometry(state.geometry,before) {
            state.original.drift();
            next_revision(&mut state)?;
            state.geometry=before;
        }
        let bytes=macos::capture_frame(state.selection.window_id).await?;
        live(&handle)?;
        let after=checked_geometry(&state.selection,state.incarnation)?;
        if !same_geometry(before,after) {
            // Never admit a frame taken across a resize boundary.
            state.original.drift();
            next_revision(&mut state)?;
            state.geometry=after;
            return Ok(Vec::new());
        }
        let mut payload=Vec::with_capacity(bytes.len()+16);
        payload.extend_from_slice(b"KFW1");
        payload.extend_from_slice(&state.revision.to_le_bytes());
        payload.extend_from_slice(&(after.2.round() as u32).to_le_bytes());
        payload.extend_from_slice(&(after.3.round() as u32).to_le_bytes());
        payload.extend_from_slice(&bytes);
        state.frame_ready=true;
        Ok(payload)
    }
    async fn deliver(selection:Selection, action:AppWindowInputAction)->Result<(),String> {
        tauri::async_runtime::spawn_blocking(move || macos::deliver_input(selection.window_id,&selection,action))
            .await.map_err(|e|format!("Window input interrupted: {e}"))?
    }
    async fn release(state:&mut Session) {
        if let Some(p)=state.pressed.take() {
            // Release only against the original still-verified local selection.
            if checked_geometry(&state.selection,state.incarnation).is_ok() {
                let _=deliver(state.selection.clone(),AppWindowInputAction::PointerUp{x:p.x,y:p.y,button:p.button}).await;
            }
        }
    }
    pub(super) async fn input(id:&str, revision:u32, action:AppWindowInputAction)->Result<(),String> {
        let handle=session(id)?;
        let mut state=handle.state.lock().await;
        live(&handle)?;
        if !state.control {
            return Err("Direct app-window input is unavailable on this platform.".into());
        }
        let now=checked_geometry(&state.selection,state.incarnation)?;
        if matches!(action,AppWindowInputAction::PointerUp{..}) {
            if state.pressed.is_none() { return Ok(()); }
            if revision!=state.revision || !same_geometry(state.geometry,now) {
                release(&mut state).await;
                return Ok(());
            }
        }
        if !state.frame_ready || revision!=state.revision || !same_geometry(state.geometry,now) {
            return Err("Window layout updated; wait for the next frame.".into());
        }
        let action = match action {
            AppWindowInputAction::PointerUp{x,y,..} => {
                let Some(p)=state.pressed.as_ref() else { return Ok(()); };
                AppWindowInputAction::PointerUp{x,y,button:p.button.clone()}
            }
            AppWindowInputAction::PointerMove{x,y,..}=>AppWindowInputAction::PointerMove{x,y,button:state.pressed.as_ref().and_then(|p|p.button.clone())},
            other=>other,
        };
        let pressed=match &action {
            AppWindowInputAction::PointerDown{x,y,button} => {
                if state.pressed.is_some() { return Err("Pointer is already pressed.".into()); }
                Some(Pressed{x:*x,y:*y,button:button.clone()})
            },
            AppWindowInputAction::PointerMove{x,y,..} => state.pressed.as_ref().map(|p|Pressed{x:*x,y:*y,button:p.button.clone()}),
            AppWindowInputAction::PointerUp{..} => None,
            _ => state.pressed.clone(),
        };
        // First successful delivery, then commit tracked pointer state.
        deliver(state.selection.clone(),action).await?;
        state.pressed=pressed;
        Ok(())
    }
    pub(super) async fn resize(id:&str, revision:u32, width:f64,height:f64, restore_original:bool)->Result<super::WindowResizeInfo,String> {
        let handle=session(id)?;
        let mut state=handle.state.lock().await;
        live(&handle)?;
        if !state.can_resize || !state.frame_ready || revision!=state.revision || state.pressed.is_some() {
            return Err("Resize unavailable while window selection or input is changing.".into());
        }
        let before=checked_geometry(&state.selection,state.incarnation)?;
        if !same_geometry(before,state.geometry) {
            state.original.drift();
            return Err("Wait for the current window frame.".into());
        }
        let size=if restore_original {
            state.original.restore(revision).ok_or("Original size no longer belongs to the current acknowledged Fit. Select the window again.")?
        } else { Size{width,height} };
        let min=Size{width:60.0,height:60.0};
        let max=Size{width:3840.0,height:2160.0};
        if !fit::permitted_size(size,min,max) { return Err("Requested window size is outside supported bounds.".into()); }
        next_revision(&mut state)?;
        let selection=state.selection.clone();
        let incarnation=state.incarnation;
        let still_live=handle.clone();
        let result=tauri::async_runtime::spawn_blocking(move||{
            live(&still_live)?;
            if !same_geometry(checked_geometry(&selection,incarnation)?,before) {
                return Err("Selected window geometry changed before resizing.".into());
            }
            fit::resize(&selection,size,min,max,|| {
                live(&still_live)?;
                if !same_geometry(checked_geometry(&selection,incarnation)?,before) {
                    return Err("Selected window geometry changed before resize write.".into());
                }
                live(&still_live)
            })
        }).await.map_err(|e|format!("Window resize interrupted: {e}"))?;
        live(&handle)?;
        let geometry=checked_geometry(&state.selection,state.incarnation)?;
        state.geometry=geometry;
        let revision=state.revision;
        let applied=result.is_ok() && (geometry.2-size.width).abs()<=1.0 && (geometry.3-size.height).abs()<=1.0;
        if applied {
            if restore_original { state.original.restored(); } else { state.original.fitted(revision); }
        } else { state.original.drift(); }
        let can_restore_original=state.original.restore(revision).is_some();
        Ok(super::WindowResizeInfo{revision,width:geometry.2,height:geometry.3,
            applied,can_restore_original,reason:result.err().or_else(|| if applied { None } else { Some("Window geometry changed after resize.".into()) })})
    }
    async fn close_handle(id:String,handle:Arc<Handle>) {
        let mut state=handle.state.lock().await;
        release(&mut state).await;
        if let Ok(mut list)=registry().lock() {
            if list.get(&id).is_some_and(|h|Arc::ptr_eq(h,&handle)) {
                macos::invalidate_filter(handle.window_id);
                list.remove(&id);
            }
        }
    }
    pub(super) async fn end(id:&str) {
        let handle=registry().lock().ok().and_then(|list|list.get(id).cloned());
        if let Some(handle)=handle {
            handle.revoked.store(true,Ordering::Release);
            close_handle(id.to_owned(),handle).await;
        }
    }
    pub(super) fn end_all() {
        let handles=registry().lock().map(|list| {
            EPOCH.fetch_add(1,Ordering::AcqRel);
            list.iter().map(|(id,handle)| {
                handle.revoked.store(true,Ordering::Release);
                (id.clone(),handle.clone())
            }).collect::<Vec<_>>()
        }).unwrap_or_default();
        for (id,handle) in handles { tauri::async_runtime::spawn(close_handle(id,handle)); }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WindowSessionInfo {
    session_id:String, revision:u32, control:bool, can_resize:bool, control_reason:Option<String>, resize_reason:Option<String>,
    width:f64,height:f64,min_width:f64,min_height:f64,max_width:f64,max_height:f64,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WindowResizeInfo { revision:u32,width:f64,height:f64,applied:bool,can_restore_original:bool,reason:Option<String> }

fn require_main(webview:&tauri::Webview)->Result<(),String> {
    if webview.label()=="main" { Ok(()) } else { Err("Window sharing is available only in the local app shell.".into()) }
}

#[tauri::command]
pub(crate) async fn begin_workspace_app_window_session(webview:tauri::Webview, window_id:u32,pid:i32,title:String,incarnation:String)->Result<WindowSessionInfo,String> {
    require_main(&webview)?;
    #[cfg(target_os="macos")]
    { let epoch=sessions::epoch(); let incarnation=u64::from_str_radix(&incarnation,16).map_err(|_| "Selected process identity is invalid.")?; tauri::async_runtime::spawn_blocking(move||sessions::begin(window_id,pid,title,incarnation,epoch)).await.map_err(|e|format!("Could not start window session: {e}"))? }
    #[cfg(not(target_os="macos"))]
    { let _=(window_id,pid,title,incarnation); Err("Native app window sharing is currently available on macOS.".into()) }
}
#[tauri::command]
pub(crate) async fn workspace_app_window_frame(webview:tauri::Webview,session_id:String)->Result<tauri::ipc::Response,String> {
    require_main(&webview)?;
    #[cfg(target_os="macos")]
    { Ok(tauri::ipc::Response::new(sessions::frame(&session_id).await?)) }
    #[cfg(not(target_os="macos"))]
    { let _=session_id; Err("Native app window sharing is currently available on macOS.".into()) }
}
#[tauri::command]
pub(crate) async fn workspace_app_window_input(webview:tauri::Webview,session_id:String,revision:u32,action:AppWindowInputAction)->Result<(),String> {
    require_main(&webview)?;
    #[cfg(target_os="macos")]
    { sessions::input(&session_id,revision,action).await }
    #[cfg(not(target_os="macos"))]
    { let _=(session_id,revision,action); Err("Native app window control is currently available on macOS.".into()) }
}
#[tauri::command]
pub(crate) async fn resize_workspace_app_window(webview:tauri::Webview,session_id:String,revision:u32,width:f64,height:f64,restore_original:Option<bool>)->Result<WindowResizeInfo,String> {
    require_main(&webview)?;
    #[cfg(target_os="macos")]
    { sessions::resize(&session_id,revision,width,height,restore_original.unwrap_or(false)).await }
    #[cfg(not(target_os="macos"))]
    { let _=(session_id,revision,width,height,restore_original); Err("Native app window resize is currently available on macOS.".into()) }
}
#[tauri::command]
pub(crate) async fn end_workspace_app_window_session(webview:tauri::Webview,session_id:String)->Result<(),String> {
    require_main(&webview)?;
    #[cfg(target_os="macos")]
    { sessions::end(&session_id).await; }
    #[cfg(not(target_os="macos"))]
    { let _=session_id; }
    Ok(())
}
pub(crate) fn end_all_sessions() {
    #[cfg(target_os="macos")]
    { sessions::end_all(); }
}

#[cfg(all(test, target_os = "macos"))]
mod selected_session_fixture {
    use super::*;
    use std::{path::{Path,PathBuf},process::{Child,Command},thread,time::Duration};

    struct Fixture { child:Child, ready:PathBuf }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _=self.child.kill(); let _=self.child.wait();
            let _=std::fs::remove_file(&self.ready);
        }
    }

    /// Explicit opt-in test; never runs against an existing user's window.
    /// The fixture binary must be the disposable AppKit fixture from native-fit.
    #[test]
    #[ignore = "requires explicit disposable macOS AppKit fixture and Accessibility/Screen Recording permission"]
    fn selected_session_capture_resize_release_and_revoke() {
        let fixture=std::env::var_os("KORY_DISPOSABLE_WINDOW_FIXTURE").expect("set fixture path");
        let scratch=std::env::var_os("KORY_DISPOSABLE_WINDOW_SCRATCH").expect("set scratch path");
        let ready=Path::new(&scratch).join("selected-session-fixture.json");
        let _=std::fs::remove_file(&ready);
        let child=Command::new(fixture).arg(&ready).spawn().expect("launch disposable child");
        let child=Fixture{child,ready};
        let body=(0..80).find_map(|_|{
            thread::sleep(Duration::from_millis(50)); std::fs::read_to_string(&child.ready).ok()
        }).expect("fixture ready");
        let info:serde_json::Value=serde_json::from_str(&body).expect("fixture metadata");
        let pid=info["pid"].as_i64().unwrap() as i32;
        let id=info["id"].as_u64().unwrap() as u32;
        let title=info["title"].as_str().unwrap().to_owned();
        assert_eq!(pid,child.child.id() as i32);
        assert!(title.starts_with("Koryphaios disposable Fit fixture "));
        tauri::async_runtime::block_on(async {
            let epoch=sessions::epoch();
            let incarnation=macos::process_incarnation(pid).expect("fixture process identity");
            assert!(sessions::begin(id,pid+1,title.clone(),incarnation,epoch).is_err());
            assert!(sessions::begin(id,pid,title.clone(),incarnation^1,epoch).is_err());
            let session=sessions::begin(id,pid,title.clone(),incarnation,epoch).expect("start fixture session");
            assert!(session.can_resize && !session.control);
            assert!(session.control_reason.is_some());
            let token=session.session_id.clone();
            assert!(sessions::begin(id,pid,title.clone(),incarnation,epoch).is_err());
            let click=||AppWindowInputAction::PointerDown{x:0.5,y:0.5,button:Some("left".into())};
            assert!(sessions::input(&token,session.revision,click()).await.is_err());
            let first=sessions::frame(&token).await.expect("capture selected fixture");
            assert_eq!(&first[..4],b"KFW1");
            let read=|frame:&[u8],offset:usize|u32::from_le_bytes(frame[offset..offset+4].try_into().unwrap());
            let initial=read(&first,4);
            assert_eq!(initial,session.revision);
            assert!(first.len()>16);
            assert!(sessions::input(&token,initial,click()).await.unwrap_err().contains("unavailable"));
            assert!(sessions::input(&token,initial,AppWindowInputAction::Focus).await.unwrap_err().contains("unavailable"));
            let ack=sessions::resize(&token,initial,520.0,380.0,false).await.expect("resize fixture");
            assert!(ack.applied,"{:?}",ack.reason);
            assert!(ack.revision>initial);
            assert!(sessions::input(&token,initial,click()).await.is_err());
            assert!(sessions::input(&token,ack.revision,click()).await.is_err());
            let resized=sessions::frame(&token).await.expect("capture resized fixture");
            assert_eq!(read(&resized,4),ack.revision);
            assert_eq!((read(&resized,8),read(&resized,12)),(520,380));
            assert!(sessions::input(&token,ack.revision,click()).await.unwrap_err().contains("unavailable"));
            assert!(ack.can_restore_original);
            assert!(sessions::resize(&token,initial,0.0,0.0,true).await.is_err());
            let restored=sessions::resize(&token,ack.revision,0.0,0.0,true).await.expect("restore selected fixture original size");
            assert!(restored.applied && !restored.can_restore_original);
            let original=sessions::frame(&token).await.expect("capture restored fixture");
            assert_eq!((read(&original,8),read(&original,12)),(read(&first,8),read(&first,12)));
            assert!(sessions::resize(&token,restored.revision,0.0,0.0,true).await.is_err());
            sessions::end(&token).await;
            assert!(sessions::frame(&token).await.is_err());
            assert!(sessions::input(&token,ack.revision,click()).await.is_err());
            sessions::end_all();
            assert!(sessions::begin(id,pid,title,incarnation,epoch).is_err());
        });
        println!("PASS native view-only selected-session capture/resize/revision/input-refusal/revoke fixture");
    }
}
