//! The web page never receives a native message handler. WebKit evaluates one
//! bundled function in a private world and returns its result to us directly.
use block2::RcBlock;
use objc2::{rc::Retained, runtime::AnyObject, MainThreadMarker};
use objc2_foundation::{NSDictionary, NSError, NSString};
use objc2_web_kit::{WKContentWorld, WKWebView};
use serde_json::Value;
use std::{
    cell::{OnceCell, RefCell},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{Url, Webview};
use tokio::sync::oneshot;

const SCRIPT: &str = concat!(
    include_str!("workspace_browser_action.js"),
    "\nreturn workspaceBrowserAction(requestJSON);"
);
type Reply = Result<Value, String>;

// WebKit forgets a named world once its last strong reference goes away.
// Keep the world (not a view or document) on its owning main thread. Globals
// and element handles still belong exclusively to each individual document.
thread_local! {
    static WORLD: OnceCell<Retained<WKContentWorld>> = const { OnceCell::new() };
}

fn deadline(command: &Value) -> Result<Duration, String> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?;
    command["expiresAt"]
        .as_u64()
        .map(Duration::from_millis)
        .and_then(|expiry| expiry.checked_sub(now))
        .filter(|remaining| !remaining.is_zero() && *remaining <= Duration::from_secs(5))
        .ok_or_else(|| "Browser action expired or invalid.".into())
}

fn evaluate(
    platform: tauri::webview::PlatformWebview,
    command: &Value,
    sender: &mut Option<oneshot::Sender<Reply>>,
) -> Result<(), String> {
    let mtm = MainThreadMarker::new().ok_or("Browser action requires the main thread.")?;
    if !objc2::available!(macos = 11.0) {
        return Err("Isolated browser actions require macOS 11 or later.".into());
    }
    deadline(command)?;
    let backend = Url::parse(&crate::AppConfig::get().backend_url()).map_err(|e| e.to_string())?;
    // SAFETY: with_webview supplies the live WKWebView on the main thread.
    // No view or borrowed ObjC value is moved into the asynchronous completion.
    unsafe {
        let view = platform
            .inner()
            .cast::<WKWebView>()
            .as_ref()
            .ok_or("Browser tab closed.")?;
        let url = view
            .URL()
            .and_then(|url| url.absoluteString())
            .and_then(|s| Url::parse(&s.to_string()).ok())
            .ok_or("Browser tab has no document.")?;
        if view.isLoading()
            || !super::allowed(&url, &backend)
            || command["origin"] != url.origin().ascii_serialization()
        {
            return Err("Browser tab changed. Observe the tab again.".into());
        }
        let world = WORLD.with(|slot| {
            slot.get_or_init(|| {
                WKContentWorld::worldWithName(&NSString::from_str("Koryphaios.TabActions"), mtm)
            })
            .clone()
        });
        let data = NSString::from_str(&command.to_string());
        let key = NSString::from_str("requestJSON");
        let args = NSDictionary::<NSString, AnyObject>::from_slices(&[&*key], &[&*data]);
        let reply = RefCell::new(sender.take());
        let done = RcBlock::new(move |result: *mut AnyObject, error: *mut NSError| {
            let Some(send) = reply.take() else { return };
            // WebKit owns the result for the duration of this callback.
            let output = if error.is_null() {
                result
                    .as_ref()
                    .and_then(|object| object.downcast_ref::<NSString>())
                    .and_then(|text| serde_json::from_str::<Value>(&text.to_string()).ok())
                    .ok_or_else(|| "Invalid browser action result.".to_owned())
                    .and_then(|value| match value["error"].as_str() {
                        Some(error) => Err(error.to_owned()),
                        None => Ok(value),
                    })
            } else {
                Err("Browser action failed. Observe the tab again.".into())
            };
            let _ = send.send(output);
        });
        view.callAsyncJavaScript_arguments_inFrame_inContentWorld_completionHandler(
            &NSString::from_str(SCRIPT),
            Some(&args),
            None,
            &world,
            Some(&done),
        );
    }
    Ok(())
}

pub(super) async fn run(child: Webview, command: Value) -> Reply {
    let remaining = deadline(&command)?;
    if command["action"]["target"]["appId"] != "koryphaios.workspace-browser"
        || command["action"]["target"]["scope"] != "browser-tab"
    {
        return Err("Expected a workspace browser target.".into());
    }
    let (send, receive) = oneshot::channel();
    child
        .with_webview(move |platform| {
            let mut sender = Some(send);
            if let Err(error) = evaluate(platform, &command, &mut sender) {
                if let Some(send) = sender {
                    let _ = send.send(Err(error));
                }
            }
        })
        .map_err(|e| e.to_string())?;
    tokio::time::timeout(remaining, receive)
        .await
        .map_err(|_| "Browser action timed out.")?
        .map_err(|_| "Browser tab closed.")?
}
