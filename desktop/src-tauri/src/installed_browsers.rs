use serde::Serialize;
use tauri::{AppHandle, Url};
use tokio::sync::oneshot;

const SCHEMES: [&str; 2] = ["https", "http"];
const BROWSER_UNAVAILABLE: &str = "The selected browser is no longer registered for this URL";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InstalledBrowser {
    id: String,
    name: String,
    is_default: bool,
}

impl InstalledBrowser {
    fn new(id: String, name: String, default_id: Option<&str>) -> Self {
        let is_default = Some(id.as_str()) == default_id;
        Self {
            id,
            name,
            is_default,
        }
    }
}

#[tauri::command]
pub(crate) async fn list_installed_browsers(
    app: AppHandle,
) -> Result<Vec<InstalledBrowser>, String> {
    let (sender, receiver) = oneshot::channel();
    app.run_on_main_thread(move || {
        let mut browsers = platform::list();
        browsers.sort_by(|left, right| {
            right
                .is_default
                .cmp(&left.is_default)
                .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
                .then_with(|| left.id.cmp(&right.id))
        });
        let _ = sender.send(browsers);
    })
    .map_err(|error| error.to_string())?;
    receiver
        .await
        .map_err(|_| "Unable to read installed browsers".to_string())
}

#[tauri::command]
pub(crate) async fn open_in_installed_browser(
    app: AppHandle,
    browser_id: String,
    url: String,
) -> Result<(), String> {
    let url = browser_url(&url)?;
    let (sender, receiver) = oneshot::channel();
    app.run_on_main_thread(move || platform::open(&browser_id, &url, sender))
        .map_err(|error| error.to_string())?;
    receiver
        .await
        .map_err(|_| "Unable to open the selected browser".to_string())?
}

fn browser_url(input: &str) -> Result<Url, String> {
    if input.chars().any(char::is_control)
        || !input.split_once("://").is_some_and(|(scheme, _)| {
            SCHEMES
                .iter()
                .any(|candidate| scheme.eq_ignore_ascii_case(candidate))
        })
    {
        return Err("Expected an absolute HTTP or HTTPS URL".to_string());
    }
    let url = Url::parse(input).map_err(|_| "Expected an absolute HTTP or HTTPS URL")?;
    if !SCHEMES.contains(&url.scheme()) || url.host_str().is_none() {
        return Err("Expected an absolute HTTP or HTTPS URL".to_string());
    }
    Ok(url)
}

type LaunchResult = oneshot::Sender<Result<(), String>>;

#[cfg(target_os = "macos")]
mod platform {
    use super::*;
    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2_app_kit::{NSRunningApplication, NSWorkspace, NSWorkspaceOpenConfiguration};
    use objc2_foundation::{NSArray, NSError, NSFileManager, NSString, NSURL};
    use std::collections::HashSet;
    use std::sync::Mutex;

    fn probe(scheme: &str) -> Retained<NSURL> {
        NSURL::URLWithString(&NSString::from_str(&format!("{scheme}://example.com/")))
            .expect("the browser probe is a valid URL")
    }

    fn app_id(app: &NSURL) -> Option<String> {
        app.absoluteString().map(|id| id.to_string())
    }

    pub(super) fn list() -> Vec<InstalledBrowser> {
        let workspace = NSWorkspace::sharedWorkspace();
        let file_manager = NSFileManager::defaultManager();
        let default_id = SCHEMES.into_iter().find_map(|scheme| {
            let app = workspace.URLForApplicationToOpenURL(&probe(scheme))?;
            app_id(&app)
        });
        let mut seen = HashSet::new();
        let mut browsers = Vec::new();
        for scheme in SCHEMES {
            for app in workspace.URLsForApplicationsToOpenURL(&probe(scheme)) {
                let Some((id, path)) = app_id(&app).zip(app.path()) else {
                    continue;
                };
                if seen.insert(id.clone()) {
                    let name = file_manager.displayNameAtPath(&path).to_string();
                    let name = name.strip_suffix(".app").unwrap_or(&name).to_owned();
                    browsers.push(InstalledBrowser::new(id, name, default_id.as_deref()));
                }
            }
        }
        browsers
    }

    pub(super) fn open(browser_id: &str, url: &Url, sender: LaunchResult) {
        let workspace = NSWorkspace::sharedWorkspace();
        let Some(url) = NSURL::URLWithString(&NSString::from_str(url.as_str())) else {
            let _ = sender.send(Err("Could not convert the URL for macOS".to_string()));
            return;
        };
        let app = workspace
            .URLsForApplicationsToOpenURL(&url)
            .into_iter()
            .find(|app| app_id(app).as_deref() == Some(browser_id));
        let Some(app) = app else {
            let _ = sender.send(Err(BROWSER_UNAVAILABLE.to_string()));
            return;
        };
        let sender = Mutex::new(Some(sender));
        let completion = RcBlock::new(move |_: *mut NSRunningApplication, error: *mut NSError| {
            if let Some(sender) = sender.lock().ok().and_then(|mut sender| sender.take()) {
                // NSWorkspace keeps the callback arguments alive for this call.
                let result = unsafe { error.as_ref() }.map_or(Ok(()), |error| {
                    Err(error.localizedDescription().to_string())
                });
                let _ = sender.send(result);
            }
        });
        workspace.openURLs_withApplicationAtURL_configuration_completionHandler(
            &NSArray::<NSURL>::from_slice(&[&url]),
            &app,
            &NSWorkspaceOpenConfiguration::configuration(),
            Some(&completion),
        );
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::*;
    use gio::{prelude::AppInfoExt, AppInfo};
    use std::collections::HashSet;

    fn handlers(scheme: &str) -> impl Iterator<Item = AppInfo> {
        AppInfo::all_for_type(&format!("x-scheme-handler/{scheme}"))
            .into_iter()
            .chain(AppInfo::default_for_uri_scheme(scheme))
    }

    pub(super) fn list() -> Vec<InstalledBrowser> {
        let default_id = SCHEMES
            .into_iter()
            .find_map(|scheme| AppInfo::default_for_uri_scheme(scheme)?.id());
        let mut seen = HashSet::new();
        SCHEMES
            .into_iter()
            .flat_map(handlers)
            .filter_map(|app| {
                let id = app.id()?.to_string();
                seen.insert(id.clone()).then(|| {
                    InstalledBrowser::new(id, app.display_name().to_string(), default_id.as_deref())
                })
            })
            .collect()
    }

    pub(super) fn open(browser_id: &str, url: &Url, sender: LaunchResult) {
        let result = handlers(url.scheme())
            .find(|app| app.id().as_deref() == Some(browser_id))
            .ok_or_else(|| BROWSER_UNAVAILABLE.to_string())
            .and_then(|app| {
                app.launch_uris(&[url.as_str()], None::<&gio::AppLaunchContext>)
                    .map_err(|error| error.to_string())
            });
        let _ = sender.send(result);
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use super::*;
    use std::{collections::HashSet, mem::size_of, ptr};
    use windows::{
        core::{Interface, PCWSTR, PWSTR},
        Win32::{
            System::Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_INPROC_SERVER},
            UI::Shell::{
                ApplicationAssociationRegistration, IApplicationAssociationRegistration,
                IEnumAssocHandlers, IObjectWithProgID, SHAssocEnumHandlersForProtocolByApplication,
                AL_EFFECTIVE, AT_URLPROTOCOL,
            },
        },
    };
    use windows_sys::Win32::{
        Foundation::RPC_E_CHANGED_MODE,
        System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED},
        UI::{
            Shell::{
                AssocQueryStringW, SHLoadIndirectString, ShellExecuteExW, ASSOCF_INIT_FIXED_PROGID,
                ASSOCSTR_FRIENDLYAPPNAME, SEE_MASK_CLASSNAME, SEE_MASK_FLAG_NO_UI,
                SEE_MASK_NOASYNC, SHELLEXECUTEINFOW,
            },
            WindowsAndMessaging::SW_SHOWNORMAL,
        },
    };
    use winreg::{enums::*, RegKey, HKEY};

    struct ComApartment(bool);

    impl ComApartment {
        fn initialize() -> Result<Self, String> {
            // Shell extension handlers may require a COM apartment. A caller with
            // an existing apartment keeps ownership of that initialization.
            let status = unsafe { CoInitializeEx(ptr::null(), COINIT_APARTMENTTHREADED as u32) };
            if status < 0 && status != RPC_E_CHANGED_MODE {
                return Err(format!(
                    "Could not initialize Windows Shell (0x{:08x})",
                    status as u32
                ));
            }
            Ok(Self(status >= 0))
        }
    }

    impl Drop for ComApartment {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    struct Handler {
        id: String,
        name: String,
        protocols: [Option<String>; SCHEMES.len()],
    }

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn read_task_string(value: PWSTR) -> Option<String> {
        if value.0.is_null() {
            return None;
        }
        // The Shell returns a NUL-terminated string allocated with CoTaskMemAlloc.
        let result = unsafe { value.to_string() }.ok();
        unsafe { CoTaskMemFree(Some(value.0.cast())) };
        result
    }

    fn display_name(prog_id: &str) -> Option<String> {
        let association = wide(prog_id);
        let mut output = [0; 1024];
        let mut len = output.len() as u32;
        let status = unsafe {
            AssocQueryStringW(
                ASSOCF_INIT_FIXED_PROGID,
                ASSOCSTR_FRIENDLYAPPNAME,
                association.as_ptr(),
                ptr::null(),
                output.as_mut_ptr(),
                &mut len,
            )
        };
        (status == 0 && len > 1).then(|| String::from_utf16_lossy(&output[..len as usize - 1]))
    }

    fn localized_name(name: String) -> Option<String> {
        if name.trim().is_empty() {
            return None;
        }
        if !name.starts_with('@') {
            return Some(name);
        }

        let name = wide(&name);
        let mut output = [0; 1024];
        let status = unsafe {
            SHLoadIndirectString(
                name.as_ptr(),
                output.as_mut_ptr(),
                output.len() as u32,
                ptr::null(),
            )
        };
        let len = output.iter().position(|&unit| unit == 0)?;
        (status == 0 && len > 0).then(|| String::from_utf16_lossy(&output[..len]))
    }

    fn default_protocols() -> [Option<String>; SCHEMES.len()] {
        let registration: Result<IApplicationAssociationRegistration, _> = unsafe {
            CoCreateInstance(
                &ApplicationAssociationRegistration,
                None,
                CLSCTX_INPROC_SERVER,
            )
        };
        SCHEMES.map(|scheme| {
            let scheme = wide(scheme);
            let value = unsafe {
                registration
                    .as_ref()
                    .ok()?
                    .QueryCurrentDefault(PCWSTR(scheme.as_ptr()), AT_URLPROTOCOL, AL_EFFECTIVE)
                    .ok()?
            };
            read_task_string(value)
        })
    }

    fn launchable_prog_id(prog_id: &str) -> bool {
        !prog_id.is_empty()
            && !prog_id.contains(['\\', '/', '\0'])
            && RegKey::predef(HKEY_CLASSES_ROOT)
                .open_subkey(format!(r"{prog_id}\shell\open"))
                .is_ok()
    }

    fn registered_handlers(root: HKEY, view: u32) -> Vec<Handler> {
        let root = RegKey::predef(root);
        let Ok(applications) =
            root.open_subkey_with_flags("RegisteredApplications", KEY_READ | view)
        else {
            return Vec::new();
        };

        // Default Programs stores the display name and its per-protocol ProgIDs
        // in the application's Capabilities key.
        applications
            .enum_values()
            .filter_map(Result::ok)
            .filter_map(|(id, path)| {
                use winreg::types::FromRegValue;
                let path = String::from_reg_value(&path).ok()?;
                let capabilities = root.open_subkey_with_flags(path, KEY_READ | view).ok()?;
                let associations = capabilities
                    .open_subkey_with_flags("URLAssociations", KEY_READ | view)
                    .ok()?;
                let protocols = SCHEMES.map(|scheme| {
                    let prog_id: String = associations.get_value(scheme).ok()?;
                    launchable_prog_id(&prog_id).then_some(prog_id)
                });
                let first = protocols.iter().flatten().next()?;
                let name = capabilities
                    .get_value("ApplicationName")
                    .ok()
                    .and_then(localized_name)
                    .or_else(|| display_name(first))
                    .unwrap_or_else(|| id.clone());
                Some(Handler {
                    id: format!("registered:{}", id.to_lowercase()),
                    name,
                    protocols,
                })
            })
            .collect()
    }

    fn shell_handlers(scheme: &str) -> Vec<(String, String)> {
        let scheme = wide(scheme);
        let enumeration: Result<IEnumAssocHandlers, _> =
            unsafe { SHAssocEnumHandlersForProtocolByApplication(PCWSTR(scheme.as_ptr())) };
        let Ok(enumeration) = enumeration else {
            return Vec::new();
        };
        let mut handlers = Vec::new();
        loop {
            let mut next = [None];
            if unsafe { enumeration.Next(&mut next, None) }.is_err() {
                break;
            }
            let [Some(handler)] = next else { break };
            let Some(prog_id) = handler
                .cast::<IObjectWithProgID>()
                .ok()
                .and_then(|handler| unsafe { handler.GetProgID() }.ok())
                .and_then(read_task_string)
                .filter(|id| launchable_prog_id(id))
            else {
                continue;
            };
            let name = unsafe { handler.GetUIName() }
                .ok()
                .and_then(read_task_string)
                .or_else(|| display_name(&prog_id));
            if let Some(name) = name {
                handlers.push((prog_id, name));
            }
        }
        handlers
    }

    fn handlers(defaults: &[Option<String>; SCHEMES.len()]) -> Vec<Handler> {
        let mut seen = HashSet::new();
        let mut handlers: Vec<_> = [
            (HKEY_CURRENT_USER, 0),
            (HKEY_LOCAL_MACHINE, 0),
            (HKEY_LOCAL_MACHINE, KEY_WOW64_32KEY),
        ]
        .into_iter()
        .flat_map(|(root, view)| registered_handlers(root, view))
        .filter(|handler| seen.insert(handler.id.clone()))
        .collect();

        // Include Shell protocol handlers outside Default Programs, such as
        // packaged apps. A verified ProgID lets the Shell launch the handler.
        for (index, scheme) in SCHEMES.into_iter().enumerate() {
            let default = defaults[index]
                .as_ref()
                .filter(|id| launchable_prog_id(id))
                .and_then(|id| Some((id.clone(), display_name(id)?)));
            for (prog_id, name) in shell_handlers(scheme).into_iter().chain(default) {
                if handlers.iter().any(|handler| {
                    handler.protocols[index]
                        .as_ref()
                        .is_some_and(|id| id.eq_ignore_ascii_case(&prog_id))
                }) {
                    continue;
                }
                let id = format!("progid:{}", prog_id.to_lowercase());
                if let Some(handler) = handlers.iter_mut().find(|handler| handler.id == id) {
                    handler.protocols[index] = Some(prog_id);
                } else {
                    let mut protocols = [None, None];
                    protocols[index] = Some(prog_id);
                    handlers.push(Handler {
                        id,
                        name,
                        protocols,
                    });
                }
            }
        }
        handlers
    }

    pub(super) fn list() -> Vec<InstalledBrowser> {
        let Ok(_apartment) = ComApartment::initialize() else {
            return Vec::new();
        };
        let defaults = default_protocols();
        let handlers = handlers(&defaults);
        let default_id = defaults.iter().enumerate().find_map(|(index, prog_id)| {
            let prog_id = prog_id.as_ref()?;
            handlers
                .iter()
                .find(|handler| {
                    handler.protocols[index]
                        .as_ref()
                        .is_some_and(|id| id.eq_ignore_ascii_case(prog_id))
                })
                .map(|handler| handler.id.clone())
        });
        handlers
            .into_iter()
            .map(|handler| InstalledBrowser::new(handler.id, handler.name, default_id.as_deref()))
            .collect()
    }

    pub(super) fn open(browser_id: &str, url: &Url, sender: LaunchResult) {
        let _ = sender.send(launch(browser_id, url));
    }

    fn launch(browser_id: &str, url: &Url) -> Result<(), String> {
        let _apartment = ComApartment::initialize()?;
        let index = SCHEMES
            .iter()
            .position(|&scheme| scheme == url.scheme())
            .ok_or_else(|| BROWSER_UNAVAILABLE.to_string())?;
        let prog_id = handlers(&default_protocols())
            .into_iter()
            .find(|handler| handler.id == browser_id)
            .and_then(|handler| handler.protocols.into_iter().nth(index).flatten())
            .ok_or_else(|| BROWSER_UNAVAILABLE.to_string())?;

        let url = wide(url.as_str());
        let prog_id = wide(&prog_id);
        let mut execution = SHELLEXECUTEINFOW {
            cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_CLASSNAME | SEE_MASK_FLAG_NO_UI | SEE_MASK_NOASYNC,
            lpFile: url.as_ptr(),
            lpClass: prog_id.as_ptr(),
            nShow: SW_SHOWNORMAL,
            ..Default::default()
        };
        if unsafe { ShellExecuteExW(&mut execution) } == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        Ok(())
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
mod platform {
    use super::*;

    pub(super) fn list() -> Vec<InstalledBrowser> {
        Vec::new()
    }

    pub(super) fn open(_browser_id: &str, _url: &Url, sender: LaunchResult) {
        let _ = sender.send(Err(BROWSER_UNAVAILABLE.to_string()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_web_urls() {
        for input in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/plain,test",
            "ftp://example.com",
            "/relative/path",
            "--flag",
            "https://",
            "https:example.com",
            "https://example.com/\n",
        ] {
            assert!(browser_url(input).is_err(), "{input}");
        }
        for input in [
            "https://example.com/a?q=1&b=2#test",
            "http://127.0.0.1:8080/",
        ] {
            assert_eq!(browser_url(input).unwrap().as_str(), input);
        }
    }
}
