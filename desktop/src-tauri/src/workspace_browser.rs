//! Workspace pages are children of the main window, never the main webview.
//! Keep plugin grants scoped to the main *webview* in capabilities/default.json.
//! The application command dispatcher in lib.rs checks the same boundary.
use serde::Deserialize;
use tauri::{
    webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder},
    Emitter, EventTarget, LogicalPosition, LogicalSize, Manager, Rect, Url, Webview, WebviewUrl,
};

#[cfg(target_os = "macos")]
#[path = "workspace_browser_macos.rs"]
mod macos;

#[cfg(target_os = "macos")]
#[path = "workspace_browser_action_macos.rs"]
mod tab_action;

const PREFIX: &str = "workspace-browser-";

#[derive(Deserialize)]
pub(crate) struct Bounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Bounds {
    fn rect(self) -> Result<Rect, String> {
        if ![self.x, self.y, self.width, self.height]
            .iter()
            .all(|n| (0.0..=65536.0).contains(n))
            || self.width < 1.0
            || self.height < 1.0
        {
            return Err("Invalid browser bounds".into());
        }
        Ok(Rect {
            position: LogicalPosition::new(self.x, self.y).into(),
            size: LogicalSize::new(self.width, self.height).into(),
        })
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub(crate) enum Action {
    Navigate { url: String, bounds: Bounds },
    Layout { bounds: Bounds },
    Back,
    Forward,
    Reload,
    Hide,
    Close,
}

fn allowed(url: &Url, backend: &Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.trim_end_matches('.');
    let local = host == "localhost"
        || host.ends_with(".localhost")
        || host.starts_with("127.")
        || matches!(host, "0.0.0.0" | "[::1]" | "[::]");
    matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none()
        && !matches!(
            host,
            "ipc.localhost" | "tauri.localhost" | "asset.localhost"
        )
        && url.origin() != backend.origin()
        && !(local
            && (url.port() == Some(3003)
                || url.port_or_known_default() == backend.port_or_known_default()))
}

fn label(id: &str) -> Result<String, String> {
    if id.is_empty() || id.len() > 96 || !id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
    {
        return Err("Invalid browser id".into());
    }
    Ok(format!("{PREFIX}{id}"))
}

// A reload of the shell does not unmount Svelte components.
pub(crate) fn close_children(main: &Webview) {
    for child in main.window().webviews() {
        if child.label().starts_with(PREFIX) {
            let _ = child.close();
        }
    }
}

#[tauri::command]
pub(crate) async fn workspace_browser(
    webview: Webview,
    id: String,
    action: Action,
) -> Result<(), String> {
    let name = label(&id)?;
    let child = webview.get_webview(&name);
    let result = match action {
        Action::Navigate { url, bounds } => {
            let bounds = bounds.rect()?;
            let backend =
                Url::parse(&crate::AppConfig::get().backend_url()).map_err(|e| e.to_string())?;
            let url = Url::parse(&url)
                .ok()
                .filter(|url| allowed(url, &backend))
                .ok_or("Enter an HTTP or HTTPS address outside the app.")?;
            if let Some(child) = child {
                child
                    .set_bounds(bounds)
                    .and_then(|_| child.show())
                    .and_then(|_| child.navigate(url))
            } else {
                // Wry installs its own delegate during creation. On macOS
                // defer loading the site until the child has our media policy.
                #[cfg(target_os = "macos")]
                let initial = Url::parse("about:blank").expect("valid blank URL");
                #[cfg(not(target_os = "macos"))]
                let initial = url;
                let builder = WebviewBuilder::new(name, WebviewUrl::External(initial))
                    .incognito(true)
                    .focused(false)
                    .devtools(false)
                    .disable_drag_drop_handler()
                    .on_navigation(move |url| allowed(url, &backend))
                    .on_download(|_, _| false)
                    .on_new_window(|_, _| NewWindowResponse::Deny)
                    .on_page_load(move |view, page| {
                        let _ = view.emit_to(
                            EventTarget::webview("main"),
                            "workspace-browser-page",
                            serde_json::json!({"id": id, "url": page.url().as_str(),
                                "loading": matches!(page.event(), PageLoadEvent::Started)}),
                        );
                    });
                let child = webview
                    .window()
                    .add_child(builder, bounds.position, bounds.size)
                    .map_err(|error| error.to_string())?;
                #[cfg(target_os = "macos")]
                if let Err(error) = macos::install(&child)
                    .await
                    .and_then(|()| child.navigate(url).map_err(|error| error.to_string()))
                {
                    let _ = child.close();
                    return Err(error);
                }
                #[cfg(not(target_os = "macos"))]
                drop(child); // The window owns the child after add_child.
                Ok(())
            }
        }
        Action::Close => child.map_or(Ok(()), |v| v.close()),
        Action::Hide => child.map_or(Ok(()), |v| v.hide()),
        other => {
            let view = child.ok_or("Browser tab is closed.")?;
            match other {
                Action::Layout { bounds } => {
                    view.set_bounds(bounds.rect()?).and_then(|_| view.show())
                }
                Action::Back => view.eval("history.back()"),
                Action::Forward => view.eval("history.forward()"),
                Action::Reload => view.reload(),
                _ => unreachable!(),
            }
        }
    };
    result.map_err(|error| error.to_string())
}

/// Only a previously created browser child can receive a document action.
/// Never fall back to page-world evaluation or foreground desktop input.
#[tauri::command]
pub(crate) async fn workspace_browser_action(
    webview: Webview,
    id: String,
    command: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let child = webview
        .get_webview(&label(&id)?)
        .ok_or("Browser tab is closed.")?;
    #[cfg(target_os = "macos")]
    {
        tab_action::run(child, command).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (child, command);
        Err("Isolated browser actions are unavailable on this platform.".into())
    }
}

// App commands may be granted implicitly to local origins. A child must
// never invoke them, even while previewing a localhost site.
pub(crate) fn main_only(
    commands: impl Fn(tauri::ipc::Invoke) -> bool,
) -> impl Fn(tauri::ipc::Invoke) -> bool {
    move |invoke| {
        if invoke.message.webview_ref().label() != "main" {
            invoke
                .resolver
                .reject("Only the app webview may run commands");
            return true;
        }
        commands(invoke)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_external_http_pages_can_navigate() {
        let backend = Url::parse("http://127.0.0.1:43812").unwrap();
        for url in [
            "file:///etc/hosts",
            "data:text/html,hi",
            "tauri://localhost",
            "http://ipc.localhost/",
            "https://user@example.org",
            "http://localhost:43812",
            "http://127.0.0.1:43812",
            "http://localhost:3003",
        ] {
            assert!(!allowed(&Url::parse(url).unwrap(), &backend), "{url}");
        }
        for url in ["https://example.org", "http://localhost:5173"] {
            assert!(allowed(&Url::parse(url).unwrap(), &backend));
        }
    }

    #[test]
    fn browser_cannot_address_main_or_inherit_its_plugin_grants() {
        assert_ne!(label("main").unwrap(), "main");
        assert!(label("../main").is_err());
        let grants: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        assert!(grants.get("windows").is_none());
        assert_eq!(grants["webviews"], serde_json::json!(["main"]));
    }
}
