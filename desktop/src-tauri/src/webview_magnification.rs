//! Enable native visual viewport magnification for trackpad pinch gestures.

#[cfg(target_os = "macos")]
pub(crate) fn enable(webview: &tauri::Webview) {
    use objc2_web_kit::WKWebView;

    if let Err(error) = webview.with_webview(|platform| {
        // SAFETY: Tauri supplies the live WKWebView on the main thread.
        unsafe {
            let view = &*platform.inner().cast::<WKWebView>();
            view.setAllowsMagnification(true);
        }
    }) {
        eprintln!("[Koryphaios] Could not enable webview magnification: {error}");
    }
}

#[cfg(target_os = "windows")]
pub(crate) fn enable(webview: &tauri::Webview) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings5;
    use windows::core::Interface;

    if let Err(error) = webview.with_webview(|platform| {
        // SAFETY: Tauri runs this callback on the WebView2 controller's thread.
        let result = unsafe {
            platform
                .controller()
                .CoreWebView2()
                .and_then(|view| view.Settings())
                .and_then(|settings| settings.cast::<ICoreWebView2Settings5>())
                .and_then(|settings| settings.SetIsPinchZoomEnabled(true))
        };
        if let Err(error) = result {
            eprintln!("[Koryphaios] Could not enable WebView2 pinch zoom: {error}");
        }
    }) {
        eprintln!("[Koryphaios] Could not access WebView2 for pinch zoom: {error}");
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub(crate) fn enable(_webview: &tauri::Webview) {
    // WebKitGTK handles pinch gestures by default.
}
