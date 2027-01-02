//! Wry 0.55.1's WKUIDelegate grants media capture. Replace it only on the
//! browser child, before the first HTTP request. The main view retains Wry's
//! normal voice behavior. The media decision callback is available on macOS 12+.
use block2::DynBlock;
use objc2::{
    define_class, ffi, msg_send, rc::Retained, runtime::ProtocolObject, DefinedClass,
    MainThreadMarker, MainThreadOnly,
};
use objc2_foundation::{NSArray, NSObject, NSObjectProtocol, NSURL};
use objc2_web_kit::{
    WKFrameInfo, WKMediaCaptureType, WKOpenPanelParameters, WKPermissionDecision, WKSecurityOrigin,
    WKUIDelegate, WKWebView,
};

type Previous = Retained<ProtocolObject<dyn WKUIDelegate>>;

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[ivars = Previous]
    struct KoryBrowserUIDelegate;

    unsafe impl NSObjectProtocol for KoryBrowserUIDelegate {}

    // WebKit cancels new windows by default when the creation callback is
    // absent. Preserve Wry's file chooser for explicit user-selected uploads.
    unsafe impl WKUIDelegate for KoryBrowserUIDelegate {
        #[unsafe(method(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:))]
        fn media_permission(
            &self,
            _view: &WKWebView,
            _origin: &WKSecurityOrigin,
            _frame: &WKFrameInfo,
            _kind: WKMediaCaptureType,
            decision: &DynBlock<dyn Fn(WKPermissionDecision)>,
        ) {
            decision.call((WKPermissionDecision::Deny,));
        }

        #[unsafe(method(webView:runOpenPanelWithParameters:initiatedByFrame:completionHandler:))]
        fn choose_files(
            &self,
            view: &WKWebView,
            parameters: &WKOpenPanelParameters,
            frame: &WKFrameInfo,
            completion: &DynBlock<dyn Fn(*mut NSArray<NSURL>)>,
        ) {
            if !self.ivars().respondsToSelector(
                objc2::sel!(webView:runOpenPanelWithParameters:initiatedByFrame:completionHandler:),
            ) {
                completion.call((std::ptr::null_mut(),));
                return;
            }
            // SAFETY: Forward WebKit's unchanged arguments to the same view's
            // original Wry delegate after checking the optional selector.
            unsafe {
                self.ivars()
                    .webView_runOpenPanelWithParameters_initiatedByFrame_completionHandler(
                        view, parameters, frame, completion,
                    );
            }
        }
    }
);

fn set_delegate(platform: tauri::webview::PlatformWebview) -> Option<()> {
    static KEY: u8 = 0;
    let mtm = MainThreadMarker::new()?;
    // SAFETY: Tauri provides the live WKWebView in this main-thread callback.
    // UIDelegate is weak. Associate a strong owner with this WKWebView only,
    // for exactly its lifetime. No pointer to the view is kept in the delegate.
    unsafe {
        let view = platform.inner().cast::<WKWebView>().as_ref()?;
        let alloc = mtm
            .alloc::<KoryBrowserUIDelegate>()
            .set_ivars(view.UIDelegate()?);
        let delegate: Retained<KoryBrowserUIDelegate> = msg_send![super(alloc), init];
        ffi::objc_setAssociatedObject(
            platform.inner().cast(),
            std::ptr::addr_of!(KEY).cast(),
            Retained::as_ptr(&delegate).cast_mut().cast(),
            ffi::OBJC_ASSOCIATION_RETAIN_NONATOMIC,
        );
        view.setUIDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        std::ptr::eq(
            Retained::as_ptr(&view.UIDelegate()?).cast::<()>(),
            Retained::as_ptr(&delegate).cast::<()>(),
        )
        .then_some(())
    }
}

pub(super) async fn install(child: &tauri::Webview) -> Result<(), String> {
    if !child.label().starts_with(super::PREFIX) {
        return Err("Expected a workspace browser tab".into());
    }
    let (send, receive) = tokio::sync::oneshot::channel();
    child
        .with_webview(move |platform| {
            let _ = send.send(set_delegate(platform));
        })
        .map_err(|e| e.to_string())?;
    receive
        .await
        .ok()
        .flatten()
        .ok_or_else(|| "Could not apply browser media permissions".into())
}
