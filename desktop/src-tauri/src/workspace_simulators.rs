//! Local simulator discovery, previews, and explicit simulator actions.

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    env,
    io::ErrorKind,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{io::AsyncReadExt, process::Command, time::timeout};

const TOOL_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_LIST: u64 = 1024 * 1024;
const MAX_FRAME: u64 = 32 * 1024 * 1024;
const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
const JPEG_SIGNATURE: &[u8] = b"\xff\xd8";
const RAW_RGBA_MAGIC: &[u8; 4] = b"KRGA";
const ADB_SETUP: &str =
    "Install Android SDK Platform-Tools and set ANDROID_HOME to the Android SDK directory.";
const XCODE_SETUP: &str =
    "Install Xcode with an iOS simulator runtime, or choose an existing Xcode installation.";

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum SimulatorPlatform {
    Ios,
    Android,
}

#[derive(Serialize)]
pub(crate) struct SimulatorDevice {
    id: String,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    runtime: Option<String>,
    #[serde(rename = "avdName", skip_serializing_if = "Option::is_none")]
    avd_name: Option<String>,
    state: SimulatorState,
}
#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum SimulatorState {
    Booted,
    Shutdown,
}
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SimulatorOptions {
    tool_path: Option<PathBuf>,
    device_set_path: Option<PathBuf>,
    #[serde(default)]
    refresh: bool,
}
#[derive(Serialize)]
pub(crate) struct SimulatorTool {
    path: PathBuf,
    name: String,
}
#[derive(Clone)]
struct Tool {
    executable: PathBuf,
    developer: Option<PathBuf>,
    device_set: Option<PathBuf>,
    emulator: Option<PathBuf>,
}

impl Tool {
    fn emulator_command(&self) -> Option<Command> {
        let emulator = self.emulator.as_ref()?;
        let sdk = emulator.parent()?.parent()?;
        let mut command = Command::new(emulator);
        command
            .env("ANDROID_HOME", sdk)
            .env("ANDROID_SDK_ROOT", sdk);
        Some(command)
    }
}

#[cfg(target_os = "macos")]
static AUTO_XCODE: std::sync::Mutex<Option<PathBuf>> = std::sync::Mutex::new(None);
static AUTO_ANDROID: std::sync::Mutex<Option<Tool>> = std::sync::Mutex::new(None);

impl SimulatorPlatform {
    fn setup(self) -> &'static str {
        match self {
            Self::Ios => XCODE_SETUP,
            Self::Android => ADB_SETUP,
        }
    }

    fn valid_id(self, id: &str) -> bool {
        match self {
            Self::Ios => {
                id.len() == 36
                    && id.bytes().enumerate().all(|(index, byte)| {
                        if matches!(index, 8 | 13 | 18 | 23) {
                            byte == b'-'
                        } else {
                            byte.is_ascii_hexdigit()
                        }
                    })
            }
            Self::Android => id.strip_prefix("emulator-").is_some_and(|port| {
                port.bytes().all(|byte| byte.is_ascii_digit())
                    && port.parse::<u16>().is_ok_and(|port| port > 0)
            }),
        }
    }
}

async fn directory(path: &Path) -> Option<PathBuf> {
    if !path.is_absolute() {
        return None;
    }
    let path = tokio::fs::canonicalize(path).await.ok()?;
    tokio::fs::metadata(&path)
        .await
        .ok()?
        .is_dir()
        .then_some(path)
}

async fn executable(path: &Path) -> bool {
    let Ok(metadata) = tokio::fs::metadata(path).await else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    metadata.is_file()
}

#[cfg(target_os = "windows")]
const ADB: &str = "adb.exe";
#[cfg(not(target_os = "windows"))]
const ADB: &str = "adb";
#[cfg(target_os = "windows")]
const EMULATOR: &str = "emulator.exe";
#[cfg(not(target_os = "windows"))]
const EMULATOR: &str = "emulator";

async fn android_sdk_dir(path: &Path) -> Option<PathBuf> {
    let sdk = directory(path).await?;
    executable(&sdk.join("platform-tools").join(ADB))
        .await
        .then_some(sdk)
}

async fn android_sdk_paths() -> Vec<PathBuf> {
    let mut candidates: Vec<_> = ["ANDROID_HOME", "ANDROID_SDK_ROOT"]
        .into_iter()
        .filter_map(env::var_os)
        .map(PathBuf::from)
        .collect();
    if let Some(home) = env::var_os("HOME") {
        #[cfg(target_os = "macos")]
        let default = "Library/Android/sdk";
        #[cfg(not(target_os = "macos"))]
        let default = "Android/Sdk";
        candidates.push(PathBuf::from(home).join(default));
    }
    if let Some(data) = env::var_os("LOCALAPPDATA") {
        candidates.push(PathBuf::from(data).join("Android/Sdk"));
    }
    if let Some(path) = env::var_os("PATH") {
        for entry in env::split_paths(&path).filter(|entry| entry.is_absolute()) {
            if let Ok(adb) = tokio::fs::canonicalize(entry.join(ADB)).await {
                if let Some(root) = adb
                    .parent()
                    .filter(|bin| bin.ends_with("platform-tools"))
                    .and_then(Path::parent)
                {
                    candidates.push(root.to_owned());
                }
            }
        }
    }
    let mut paths = Vec::new();
    let mut seen = HashSet::new();
    for candidate in candidates {
        if let Some(path) = android_sdk_dir(&candidate).await {
            if seen.insert(path.clone()) {
                paths.push(path);
            }
        }
    }
    paths
}

#[cfg(target_os = "macos")]
async fn xcode_dir(path: &Path) -> Option<PathBuf> {
    let path = if path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
    {
        path.join("Contents/Developer")
    } else {
        path.to_owned()
    };
    let path = directory(&path).await?;
    if !executable(&path.join("usr/bin/simctl")).await
        || !executable(&path.join("usr/bin/xcodebuild")).await
        || directory(&path.join("Platforms/iPhoneSimulator.platform"))
            .await
            .is_none()
    {
        return None;
    }
    Some(path)
}

#[cfg(target_os = "macos")]
async fn core_simulator_device_set(path: &Path) -> Option<PathBuf> {
    let path = directory(path).await?;
    if tokio::fs::symlink_metadata(path.join("device_set.plist"))
        .await
        .is_ok_and(|metadata| metadata.is_file())
    {
        return Some(path);
    }
    // A device set created with simctl --set can contain per-device metadata
    // without a device_set.plist at its root.
    let mut entries = tokio::fs::read_dir(&path).await.ok()?;
    while let Some(entry) = entries.next_entry().await.ok()? {
        if entry
            .file_name()
            .to_str()
            .is_some_and(|id| SimulatorPlatform::Ios.valid_id(id))
            && entry.file_type().await.is_ok_and(|kind| kind.is_dir())
            && tokio::fs::symlink_metadata(entry.path().join("device.plist"))
                .await
                .is_ok_and(|metadata| metadata.is_file())
        {
            return Some(path);
        }
    }
    None
}

#[cfg(target_os = "macos")]
async fn xcode_paths() -> Vec<PathBuf> {
    use std::{ffi::OsString, os::unix::ffi::OsStringExt};

    let mut candidates: Vec<_> = ["KORY_IOS_EVAL_DEVELOPER_DIR", "DEVELOPER_DIR"]
        .into_iter()
        .filter_map(env::var_os)
        .map(PathBuf::from)
        .collect();
    let mut command = Command::new("/usr/bin/xcode-select");
    command.arg("-p").env_remove("DEVELOPER_DIR");
    if let Ok(selected) = command_output(
        command,
        MAX_LIST,
        TOOL_TIMEOUT,
        "read the selected Xcode",
        XCODE_SETUP,
    )
    .await
    {
        let selected = selected.strip_suffix(b"\n").unwrap_or(&selected);
        candidates.push(PathBuf::from(OsString::from_vec(selected.to_vec())));
    }
    let application_dirs = [
        Some(PathBuf::from("/Applications")),
        env::var_os("HOME").map(|home| PathBuf::from(home).join("Applications")),
    ];
    for root in application_dirs.into_iter().flatten() {
        let Ok(mut entries) = tokio::fs::read_dir(root).await else {
            continue;
        };
        let mut local = Vec::new();
        while let Ok(Some(entry)) = entries.next_entry().await {
            if entry.file_name().to_string_lossy().starts_with("Xcode") {
                local.push(entry.path());
            }
        }
        local.sort();
        candidates.extend(local);
    }
    let mut command = Command::new("/usr/bin/mdfind");
    command.args([
        "-0",
        r#"kMDItemCFBundleIdentifier == "com.apple.dt.Xcode*""#,
    ]);
    if let Ok(output) = command_output(
        command,
        MAX_LIST,
        TOOL_TIMEOUT,
        "discover Xcode installations",
        XCODE_SETUP,
    )
    .await
    {
        candidates.extend(
            output
                .split(|&byte| byte == 0)
                .filter(|path| !path.is_empty())
                .map(|path| PathBuf::from(OsString::from_vec(path.to_vec()))),
        );
    }
    let mut paths = Vec::new();
    let mut seen = HashSet::new();
    for candidate in candidates {
        if let Some(path) = xcode_dir(&candidate).await {
            if seen.insert(path.clone()) {
                paths.push(path);
            }
        }
    }
    paths
}

async fn resolve_tool(
    platform: SimulatorPlatform,
    options: Option<SimulatorOptions>,
) -> Result<Tool, String> {
    let options = options.unwrap_or_default();
    match platform {
        #[cfg(target_os = "macos")]
        SimulatorPlatform::Ios => {
            let developer = if let Some(path) = options.tool_path {
                xcode_dir(&path)
                    .await
                    .ok_or("Choose Xcode.app or its Contents/Developer folder.")?
            } else {
                automatic_xcode(options.refresh).await?
            };
            let device_set = if let Some(path) = options.device_set_path {
                Some(
                    core_simulator_device_set(&path)
                        .await
                        .ok_or("Choose an existing CoreSimulator device set.")?,
                )
            } else {
                None
            };
            Ok(Tool {
                executable: "/usr/bin/xcrun".into(),
                developer: Some(developer),
                device_set,
                emulator: None,
            })
        }
        #[cfg(not(target_os = "macos"))]
        SimulatorPlatform::Ios => Err("The iOS Simulator requires macOS and Xcode.".into()),
        SimulatorPlatform::Android => {
            if options.device_set_path.is_some() {
                return Err("Custom CoreSimulator device sets apply to iOS only.".into());
            }
            if let Some(path) = options.tool_path {
                let sdk = android_sdk_dir(&path).await.ok_or(
                    "Choose an Android SDK directory containing executable platform-tools adb.",
                )?;
                return Ok(android_tool(sdk).await);
            }
            automatic_android(options.refresh).await
        }
    }
}

#[cfg(target_os = "macos")]
async fn automatic_xcode(refresh: bool) -> Result<PathBuf, String> {
    let cached = AUTO_XCODE.lock().ok().and_then(|path| path.clone());
    if !refresh {
        if let Some(path) = cached {
            if xcode_dir(&path).await.as_ref() == Some(&path) {
                return Ok(path);
            }
        }
    }
    let path = xcode_paths().await.into_iter().next();
    if let Ok(mut cached) = AUTO_XCODE.lock() {
        *cached = path.clone();
    }
    path.ok_or_else(|| XCODE_SETUP.into())
}

async fn automatic_android(refresh: bool) -> Result<Tool, String> {
    let cached = AUTO_ANDROID.lock().ok().and_then(|tool| tool.clone());
    if !refresh {
        if let Some(tool) = cached {
            if let Some(root) = android_sdk_from_tool(&tool) {
                if let Some(root) = android_sdk_dir(&root).await {
                    // Newly installed/removed emulator tools must not inherit
                    // the old cached presence flag.
                    let current=android_tool(root).await;
                    if let Ok(mut cached)=AUTO_ANDROID.lock() { *cached=Some(current.clone()); }
                    return Ok(current);
                }
            } else if executable(&tool.executable).await {
                return Ok(tool);
            }
        }
    }
    let detected = discover_android().await;
    if let Ok(mut cached) = AUTO_ANDROID.lock() {
        *cached = detected.clone();
    }
    detected.ok_or_else(|| ADB_SETUP.into())
}

async fn discover_android() -> Option<Tool> {
    if let Some(sdk) = android_sdk_paths().await.into_iter().next() {
        return Some(android_tool(sdk).await);
    }
    // Package-manager adb builds can work independently of a full SDK.
    let path = env::var_os("PATH")?;
    for entry in env::split_paths(&path).filter(|path| path.is_absolute()) {
        let adb = entry.join(ADB);
        if executable(&adb).await {
            let adb = tokio::fs::canonicalize(&adb).await.ok()?;
            return Some(Tool {
                executable: adb,
                developer: None,
                device_set: None,
                emulator: None,
            });
        }
    }
    None
}

async fn android_tool(sdk: PathBuf) -> Tool {
    let adb = sdk.join("platform-tools").join(ADB);
    let emulator = sdk.join("emulator").join(EMULATOR);
    Tool {
        executable: adb,
        developer: None,
        device_set: None,
        emulator: executable(&emulator).await.then_some(emulator),
    }
}

async fn tool_output(
    platform: SimulatorPlatform,
    tool: &Tool,
    args: &[&str],
    limit: u64,
    operation: &str,
) -> Result<Vec<u8>, String> {
    let mut command = Command::new(&tool.executable);
    if let Some(developer) = &tool.developer {
        command.env("DEVELOPER_DIR", developer).arg("simctl");
        if let Some(path) = &tool.device_set {
            command.arg("--set").arg(path);
        }
    }
    command.args(args);
    if matches!(platform, SimulatorPlatform::Android) {
        // Preview local emulators even when the login shell configures a
        // separate remote adb server for another workflow.
        for name in [
            "ADB_SERVER_SOCKET",
            "ANDROID_ADB_SERVER_ADDRESS",
            "ANDROID_ADB_SERVER_PORT",
        ] {
            command.env_remove(name);
        }
    }
    let duration = match args.first().copied() {
        Some("bootstatus") => Duration::from_secs(90),
        Some("boot" | "openurl") => Duration::from_secs(25),
        _ => TOOL_TIMEOUT,
    };
    command_output(command, limit, duration, operation, platform.setup()).await
}

async fn command_output(
    mut command: Command,
    limit: u64,
    duration: Duration,
    operation: &str,
    setup: &str,
) -> Result<Vec<u8>, String> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(target_os = "windows")]
    command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);

    let mut child = command.spawn().map_err(|error| {
        if error.kind() == ErrorKind::NotFound {
            setup.to_owned()
        } else {
            format!("Could not {operation}: {error}. {setup}")
        }
    })?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or("Could not read simulator output")?
        .take(limit + 1);
    timeout(duration, async {
        let mut output = Vec::new();
        stdout
            .read_to_end(&mut output)
            .await
            .map_err(|error| format!("Could not read simulator output: {error}"))?;
        if output.len() as u64 > limit {
            return Err("Simulator output exceeded the size limit.".to_string());
        }
        let status = child
            .wait()
            .await
            .map_err(|error| format!("Could not {operation}: {error}"))?;
        if !status.success() {
            return Err(format!("Could not {operation}. {setup}"));
        }
        Ok(output)
    })
    .await
    .map_err(|_| format!("Timed out while trying to {operation}."))?
}

#[derive(Deserialize)]
struct SimctlList {
    devices: BTreeMap<String, Vec<SimctlDevice>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SimctlDevice {
    udid: String,
    name: String,
    state: String,
    #[serde(default)]
    is_available: bool,
}

fn parse_simctl(output: &[u8]) -> Result<Vec<SimulatorDevice>, String> {
    let list: SimctlList = serde_json::from_slice(output)
        .map_err(|_| "Xcode returned an invalid simulator list.".to_string())?;
    Ok(list
        .devices
        .into_iter()
        .filter_map(|(runtime, devices)| {
            let version = runtime.strip_prefix("com.apple.CoreSimulator.SimRuntime.iOS-")?;
            Some((format!("iOS {}", version.replace('-', ".")), devices))
        })
        .flat_map(|(runtime, devices)| {
            devices
                .into_iter()
                .map(move |device| (runtime.clone(), device))
        })
        .filter_map(|(runtime, device)| {
            if !device.is_available || !SimulatorPlatform::Ios.valid_id(&device.udid) {
                return None;
            }
            let state = match device.state.as_str() {
                "Booted" => SimulatorState::Booted,
                "Shutdown" => SimulatorState::Shutdown,
                _ => return None,
            };
            Some(SimulatorDevice {
                id: device.udid,
                name: device.name,
                runtime: Some(runtime),
                avd_name: None,
                state,
            })
        })
        .collect())
}

fn parse_adb(output: &[u8]) -> Vec<SimulatorDevice> {
    String::from_utf8_lossy(output)
        .lines()
        .filter_map(|line| {
            let mut fields = line.split_ascii_whitespace();
            let id = fields.next()?;
            if fields.next()? != "device" || !SimulatorPlatform::Android.valid_id(id) {
                return None;
            }
            let mut model = None;
            for field in fields {
                if field.starts_with("usb:") {
                    return None;
                }
                if let Some(value) = field.strip_prefix("model:").filter(|name| !name.is_empty()) {
                    model = Some(value);
                }
            }
            let name = model
                .map(|name| name.replace('_', " "))
                .unwrap_or_else(|| id.to_string());
            Some(SimulatorDevice {
                id: id.to_string(),
                name,
                runtime: None,
                avd_name: None,
                state: SimulatorState::Booted,
            })
        })
        .collect()
}

async fn list_devices(
    platform: SimulatorPlatform,
    tool: &Tool,
) -> Result<Vec<SimulatorDevice>, String> {
    let args: &[&str] = match platform {
        SimulatorPlatform::Ios => &["list", "devices", "available", "-j"],
        SimulatorPlatform::Android => &["devices", "-l"],
    };
    let output = tool_output(platform, tool, args, MAX_LIST, "list simulators").await?;
    match platform {
        SimulatorPlatform::Ios => parse_simctl(&output),
        SimulatorPlatform::Android => Ok(parse_adb(&output)),
    }
}

fn valid_avd_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with(['-', '.'])
        && name.len() <= 128
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
}

async fn configured_avds(tool: &Tool) -> Vec<String> {
    let Some(mut command) = tool.emulator_command() else {
        return Vec::new();
    };
    command.arg("-list-avds");
    let Ok(output) = command_output(
        command,
        MAX_LIST,
        TOOL_TIMEOUT,
        "list Android virtual devices",
        ADB_SETUP,
    )
    .await
    else {
        return Vec::new();
    };
    String::from_utf8_lossy(&output)
        .lines()
        .map(str::trim)
        .filter(|line| valid_avd_name(line))
        .map(str::to_owned)
        .collect()
}

async fn android_devices(tool: &Tool, mut running: Vec<SimulatorDevice>) -> Vec<SimulatorDevice> {
    let avds = configured_avds(tool).await;
    // Even a package-manager adb without the emulator executable can ask a
    // running local emulator for its AVD name. No display-name guessing.
    let mut booted = HashSet::new();
    for device in &mut running {
        let args = ["-s", &device.id, "emu", "avd", "name"];
        if let Ok(output) = tool_output(
            SimulatorPlatform::Android,
            tool,
            &args,
            4096,
            "identify the running emulator",
        )
        .await
        {
            if let Some(name) = String::from_utf8_lossy(&output)
                .lines()
                .map(str::trim)
                .next()
                .filter(|name| valid_avd_name(name))
            {
                device.name = name.to_owned();
                device.avd_name = Some(name.to_owned());
                booted.insert(name.to_owned());
            }
        }
    }
    running.extend(
        avds.into_iter()
            .filter(|name| !booted.contains(name))
            .map(|name| SimulatorDevice {
                id: format!("avd:{name}"),
                avd_name: Some(name.clone()),
                name,
                runtime: None,
                state: SimulatorState::Shutdown,
            }),
    );
    running
}

async fn selected_device(
    platform: SimulatorPlatform,
    id: &str,
    options: Option<SimulatorOptions>,
) -> Result<(Tool, SimulatorDevice), String> {
    if !platform.valid_id(id) {
        return Err("Invalid simulator ID.".into());
    }
    let tool = resolve_tool(platform, options).await?;
    let device = list_devices(platform, &tool)
        .await?
        .into_iter()
        .find(|device| device.id.eq_ignore_ascii_case(id))
        .ok_or("The selected simulator is no longer available.")?;
    Ok((tool, device))
}

#[tauri::command]
pub(crate) async fn list_workspace_simulator_tools(
    platform: SimulatorPlatform,
) -> Result<Vec<SimulatorTool>, String> {
    let paths = match platform {
        #[cfg(target_os = "macos")]
        SimulatorPlatform::Ios => xcode_paths().await,
        #[cfg(not(target_os = "macos"))]
        SimulatorPlatform::Ios => Vec::new(),
        SimulatorPlatform::Android => android_sdk_paths().await,
    };
    Ok(paths
        .into_iter()
        .map(|path| {
            let name = match platform {
                SimulatorPlatform::Ios => path
                    .ancestors()
                    .find(|part| {
                        part.extension()
                            .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
                    })
                    .and_then(Path::file_stem)
                    .unwrap_or_else(|| path.as_os_str())
                    .to_string_lossy()
                    .into_owned(),
                SimulatorPlatform::Android => "Android SDK".to_string(),
            };
            SimulatorTool { path, name }
        })
        .collect())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SimulatorToolchainCheck {
    location: PathBuf,
    version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    sdk_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    emulator_present: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    emulator_version: Option<String>,
}

fn numeric_version(text: &str) -> bool {
    !text.is_empty() && text.len()<=48 &&
        text.split('.').all(|part| !part.is_empty() && part.bytes().all(|byte|byte.is_ascii_digit()))
}

fn toolchain_version_line(output: &[u8], prefix: &str) -> Result<String, String> {
    let text = std::str::from_utf8(output).map_err(|_| "Invalid toolchain version output.")?;
    let mut values=HashSet::new();
    for line in text.lines().map(str::trim) {
        if line.chars().count()>160 || line.chars().any(char::is_control) { continue; }
        let Some(rest)=line.strip_prefix(prefix) else { continue; };
        let Some(token)=rest.split_ascii_whitespace().next() else { continue; };
        if prefix.is_empty() {
            if !numeric_version(line) { continue; }
        } else {
            let (base,suffix)=token.split_once('-').unwrap_or((token,""));
            if !numeric_version(base) || (!suffix.is_empty() &&
                !suffix.bytes().all(|byte|byte.is_ascii_alphanumeric()||matches!(byte,b'.'|b'-'|b'_'))) { continue; }
        }
        values.insert(line);
    }
    if values.len()!=1 { return Err("No unique recognized toolchain version was reported.".into()); }
    Ok(values.into_iter().next().unwrap().to_owned())
}

#[tauri::command]
pub(crate) async fn check_workspace_simulator_toolchain(
    platform: SimulatorPlatform,
    options: Option<SimulatorOptions>,
) -> Result<SimulatorToolchainCheck, String> {
    let tool = resolve_tool(platform, options).await?;
    if let Some(developer) = tool.developer {
        let mut xcode = Command::new(developer.join("usr/bin/xcodebuild"));
        xcode.env("DEVELOPER_DIR", &developer).arg("-version");
        let xcode = command_output(xcode, 4096, TOOL_TIMEOUT, "check Xcode version", XCODE_SETUP)
            .await?;
        let mut sdk = Command::new(&tool.executable);
        sdk.env("DEVELOPER_DIR", &developer)
            .args(["--sdk", "iphonesimulator", "--show-sdk-version"]);
        let sdk = command_output(sdk, 4096, TOOL_TIMEOUT, "check iOS Simulator SDK", XCODE_SETUP)
            .await?;
        let sdk_version = toolchain_version_line(&sdk, "")?;
        if !sdk_version.bytes().all(|byte| byte.is_ascii_digit() || byte == b'.')
            || !sdk_version.bytes().any(|byte| byte.is_ascii_digit())
        {
            return Err("No recognized iOS Simulator SDK version was reported.".into());
        }
        return Ok(SimulatorToolchainCheck {
            location: developer,
            version: toolchain_version_line(&xcode, "Xcode ")?,
            sdk_version: Some(sdk_version),
            emulator_present: None,
            emulator_version: None,
        });
    }
    // adb version is local executable metadata; unlike "devices", it
    // does not connect to or start the adb server. No emulator is booted.
    let mut adb = Command::new(&tool.executable);
    adb.arg("version");
    let version = command_output(adb, 4096, TOOL_TIMEOUT, "check Android platform-tools", ADB_SETUP)
        .await?;
    let version = toolchain_version_line(&version, "Version ")
        .or_else(|_| toolchain_version_line(&version, "Android Debug Bridge version "))?;
    let emulator_present=tool.emulator.is_some();
    // Version command is explicit Check-toolchain metadata, not an emulator launch.
    // A found executable without a recognized version remains unverified.
    let emulator_version=if let Some(mut emulator)=tool.emulator_command() {
        emulator.arg("-version");
        command_output(emulator,4096,TOOL_TIMEOUT,"check Android Emulator version",ADB_SETUP)
            .await.ok().and_then(|bytes|toolchain_version_line(&bytes,"Android emulator version ").ok())
    } else { None };
    let location=android_sdk_from_tool(&tool).unwrap_or_else(||tool.executable.clone());
    Ok(SimulatorToolchainCheck {
        location,
        version,
        sdk_version: None,
        emulator_present: Some(emulator_present),
        emulator_version,
    })
}

#[tauri::command]
pub(crate) async fn list_workspace_simulators(
    platform: SimulatorPlatform,
    options: Option<SimulatorOptions>,
) -> Result<Vec<SimulatorDevice>, String> {
    let tool = resolve_tool(platform, options).await?;
    let mut devices = list_devices(platform, &tool).await?;
    if matches!(platform, SimulatorPlatform::Android) {
        devices = android_devices(&tool, devices).await;
    }
    devices.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
    Ok(devices)
}

#[tauri::command]
pub(crate) async fn boot_workspace_simulator(
    platform: SimulatorPlatform,
    id: String,
    options: Option<SimulatorOptions>,
) -> Result<(), String> {
    if matches!(platform, SimulatorPlatform::Android) {
        let name = id
            .strip_prefix("avd:")
            .filter(|name| valid_avd_name(name))
            .ok_or("Invalid Android virtual device ID.")?;
        let tool = resolve_tool(platform, options).await?;
        let devices = android_devices(&tool, list_devices(platform, &tool).await?).await;
        let running=devices.iter().filter(|device|device.state==SimulatorState::Booted &&
            device.avd_name.as_deref()==Some(name)).count();
        if running==1 { return Ok(()); }
        if running>1 { return Err("Multiple running emulators match the selected AVD; choose a unique target.".into()); }
        if !devices.iter().any(|device| device.id == id) {
            return Err("The selected Android virtual device is no longer configured.".into());
        }
        let mut emulator = tool
            .emulator_command()
            .ok_or("Install Android Emulator using Android Studio SDK Manager.")?;
        emulator
            .args([
                "-avd",
                name,
                "-no-window",
                "-no-audio",
                "-no-boot-anim",
                "-gpu",
                "auto",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|error| format!("Could not start the Android emulator: {error}"))?;
        return Ok(());
    }
    let (tool, device) = selected_device(platform, &id, options).await?;
    if device.state == SimulatorState::Shutdown {
        tool_output(
            platform,
            &tool,
            &["boot", &device.id],
            MAX_LIST,
            "boot the simulator",
        )
        .await?;
        // On a cold boot simctl lists the device as Booted before Safari
        // can receive openurl. Wait for system services in this same set.
        tool_output(
            platform,
            &tool,
            &["bootstatus", &device.id],
            MAX_LIST,
            "wait for simulator startup",
        )
        .await?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn workspace_simulator_frame(
    platform: SimulatorPlatform,
    id: String,
    options: Option<SimulatorOptions>,
) -> Result<String, String> {
    let (tool, device) = selected_device(platform, &id, options).await?;
    if device.state != SimulatorState::Booted {
        return Err("The selected simulator is no longer booted.".into());
    }
    let output = match platform {
        SimulatorPlatform::Ios => ios_frame(&tool, &device.id).await?,
        SimulatorPlatform::Android => {
            let args = ["-s", &device.id, "exec-out", "screencap", "-p"];
            tool_output(
                platform,
                &tool,
                &args,
                MAX_FRAME,
                "capture a simulator preview",
            )
            .await?
        }
    };
    if !output.starts_with(PNG_SIGNATURE) {
        return Err("The simulator did not return a PNG preview.".into());
    }
    Ok(STANDARD.encode(output))
}

#[cfg(target_os = "macos")]
async fn ios_frame(tool: &Tool, id: &str) -> Result<Vec<u8>, String> {
    // Some Xcode versions treat a lone "-" as a literal output filename.
    let temp = tempfile::Builder::new()
        .prefix("kory-simulator-")
        .tempdir()
        .map_err(|error| {
            format!("Could not create a private simulator preview directory: {error}")
        })?;
    let image = temp.path().join("preview.png");
    let args = [
        "io",
        id,
        "screenshot",
        "--type=png",
        image.to_str().ok_or("Invalid preview output path.")?,
    ];
    tool_output(
        SimulatorPlatform::Ios,
        tool,
        &args,
        MAX_LIST,
        "capture a simulator preview",
    )
    .await?;
    let file = tokio::fs::File::open(image)
        .await
        .map_err(|error| format!("Could not open the simulator preview: {error}"))?;
    if file
        .metadata()
        .await
        .map_err(|error| error.to_string())?
        .len()
        > MAX_FRAME
    {
        return Err("Simulator output exceeded the size limit.".into());
    }
    let mut data = Vec::new();
    file.take(MAX_FRAME + 1)
        .read_to_end(&mut data)
        .await
        .map_err(|error| format!("Could not read the simulator preview: {error}"))?;
    if data.len() as u64 > MAX_FRAME {
        return Err("Simulator output exceeded the size limit.".into());
    }
    Ok(data)
}

#[cfg(not(target_os = "macos"))]
async fn ios_frame(_tool: &Tool, _id: &str) -> Result<Vec<u8>, String> {
    Err("The iOS Simulator requires macOS and Xcode.".into())
}

fn simulator_url(input: &str) -> Result<tauri::Url, String> {
    let message = "Enter an absolute HTTP or HTTPS URL without credentials.";
    let url = tauri::Url::parse(input).map_err(|_| message)?;
    if input.chars().any(char::is_control)
        || !input
            .split_once("://")
            .is_some_and(|(scheme, _)| scheme.eq_ignore_ascii_case(url.scheme()))
        || !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(message.into());
    }
    Ok(url)
}

fn android_shell_argument(value: &str) -> String {
    // ADB joins the arguments into a command string for the Android shell.
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

#[tauri::command]
pub(crate) async fn open_workspace_simulator_url(
    platform: SimulatorPlatform,
    id: String,
    url: String,
    options: Option<SimulatorOptions>,
) -> Result<(), String> {
    let url = simulator_url(&url)?;
    let (tool, device) = selected_device(platform, &id, options).await?;
    if device.state != SimulatorState::Booted {
        return Err("Boot the simulator before opening a URL.".into());
    }
    let quoted;
    let args: &[&str] = match platform {
        SimulatorPlatform::Ios => &["openurl", &device.id, url.as_str()],
        SimulatorPlatform::Android => {
            quoted = android_shell_argument(url.as_str());
            &[
                "-s",
                &device.id,
                "shell",
                "am",
                "start",
                "-a",
                "android.intent.action.VIEW",
                "-d",
                &quoted,
            ]
        }
    };
    tool_output(
        platform,
        &tool,
        args,
        MAX_LIST,
        "open the URL in the simulator",
    )
    .await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Fast binary frame capture (zero base64/JSON overhead, no per-frame listing)
// ---------------------------------------------------------------------------

fn encode_android_raw_rgba(raw: &[u8]) -> Option<Vec<u8>> {
    if raw.len() < 16 {
        return None;
    }
    let width = u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]);
    let height = u32::from_le_bytes([raw[4], raw[5], raw[6], raw[7]]);
    let format = u32::from_le_bytes([raw[8], raw[9], raw[10], raw[11]]);
    if width == 0 || height == 0 || width > 8192 || height > 8192 || format != 1 {
        return None;
    }
    let pixel_bytes = (width as usize).checked_mul(height as usize)?.checked_mul(4)?;
    let header_len = if raw.len() == 16 + pixel_bytes {
        16
    } else if raw.len() == 12 + pixel_bytes {
        12
    } else {
        return None;
    };
    let mut out = Vec::with_capacity(12 + pixel_bytes);
    out.extend_from_slice(RAW_RGBA_MAGIC);
    out.extend_from_slice(&width.to_le_bytes());
    out.extend_from_slice(&height.to_le_bytes());
    out.extend_from_slice(&raw[header_len..header_len + pixel_bytes]);
    Some(out)
}

#[cfg(target_os = "macos")]
async fn ios_frame_jpeg(tool: &Tool, id: &str) -> Result<Vec<u8>, String> {
    let temp = tempfile::Builder::new()
        .prefix("kory-sim-jpg-")
        .tempdir()
        .map_err(|error| {
            format!("Could not create a private simulator preview directory: {error}")
        })?;
    let image = temp.path().join("preview.jpg");
    let args = [
        "io",
        id,
        "screenshot",
        "--type=jpeg",
        image.to_str().ok_or("Invalid preview output path.")?,
    ];
    tool_output(
        SimulatorPlatform::Ios,
        tool,
        &args,
        MAX_LIST,
        "capture a simulator preview",
    )
    .await?;
    let file = tokio::fs::File::open(image)
        .await
        .map_err(|error| format!("Could not open the simulator preview: {error}"))?;
    if file
        .metadata()
        .await
        .map_err(|error| error.to_string())?
        .len()
        > MAX_FRAME
    {
        return Err("Simulator output exceeded the size limit.".into());
    }
    let mut data = Vec::new();
    file.take(MAX_FRAME + 1)
        .read_to_end(&mut data)
        .await
        .map_err(|error| format!("Could not read the simulator preview: {error}"))?;
    if data.len() as u64 > MAX_FRAME {
        return Err("Simulator output exceeded the size limit.".into());
    }
    if !data.starts_with(JPEG_SIGNATURE) && !data.starts_with(PNG_SIGNATURE) {
        return Err("The simulator did not return a valid image preview.".into());
    }
    Ok(data)
}

#[cfg(not(target_os = "macos"))]
async fn ios_frame_jpeg(_tool: &Tool, _id: &str) -> Result<Vec<u8>, String> {
    Err("The iOS Simulator requires macOS and Xcode.".into())
}

#[tauri::command]
pub(crate) async fn workspace_simulator_frame_bin(
    platform: SimulatorPlatform,
    id: String,
    options: Option<SimulatorOptions>,
) -> Result<tauri::ipc::Response, String> {
    if !platform.valid_id(&id) {
        return Err("Invalid simulator ID.".into());
    }
    let tool = resolve_tool(platform, options).await?;
    let bytes = match platform {
        SimulatorPlatform::Ios => ios_frame_jpeg(&tool, &id).await?,
        SimulatorPlatform::Android => {
            // Raw uncompressed RGBA avoids slow software PNG compression on the emulator CPU.
            let raw_args = ["-s", &id, "exec-out", "screencap"];
            match tool_output(
                platform,
                &tool,
                &raw_args,
                MAX_FRAME,
                "capture a simulator preview",
            )
            .await
            {
                Ok(raw) => {
                    if let Some(packed) = encode_android_raw_rgba(&raw) {
                        packed
                    } else {
                        let png_args = ["-s", &id, "exec-out", "screencap", "-p"];
                        let png = tool_output(
                            platform,
                            &tool,
                            &png_args,
                            MAX_FRAME,
                            "capture a simulator preview",
                        )
                        .await?;
                        if !png.starts_with(PNG_SIGNATURE) {
                            return Err("The simulator did not return a valid image preview.".into());
                        }
                        png
                    }
                }
                Err(err) => return Err(err),
            }
        }
    };
    Ok(tauri::ipc::Response::new(bytes))
}

// ---------------------------------------------------------------------------
// Interactive simulator input (touch, drag, scroll, keyboard, hardware keys)
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum SimulatorInputAction {
    Tap {
        x: f64,
        y: f64,
    },
    PointerDown {
        x: f64,
        y: f64,
    },
    PointerMove {
        x: f64,
        y: f64,
    },
    PointerUp {
        x: f64,
        y: f64,
    },
    Drag {
        x1: f64,
        y1: f64,
        x2: f64,
        y2: f64,
        duration_ms: Option<u32>,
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
    },
}

static ANDROID_SIZES: std::sync::OnceLock<std::sync::Mutex<HashMap<String, (u32, u32)>>> =
    std::sync::OnceLock::new();

fn parse_android_wm_size(output: &[u8]) -> Option<(u32, u32)> {
    let text = String::from_utf8_lossy(output);
    let mut physical = None;
    let mut override_size = None;
    for line in text.lines() {
        let trimmed = line.trim();
        let value = if let Some(rest) = trimmed.strip_prefix("Override size:") {
            Some((true, rest.trim()))
        } else if let Some(rest) = trimmed.strip_prefix("Physical size:") {
            Some((false, rest.trim()))
        } else {
            None
        };
        if let Some((is_override, dims)) = value {
            if let Some((w_str, h_str)) = dims.split_once('x') {
                if let (Ok(w), Ok(h)) = (w_str.trim().parse::<u32>(), h_str.trim().parse::<u32>()) {
                    if w > 0 && h > 0 {
                        if is_override {
                            override_size = Some((w, h));
                        } else {
                            physical = Some((w, h));
                        }
                    }
                }
            }
        }
    }
    override_size.or(physical)
}

async fn android_screen_size(tool: &Tool, id: &str) -> (u32, u32) {
    let cache = ANDROID_SIZES.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(&size) = guard.get(id) {
            return size;
        }
    }
    let size = tool_output(
        SimulatorPlatform::Android,
        tool,
        &["-s", id, "shell", "wm", "size"],
        4096,
        "read emulator screen size",
    )
    .await
    .ok()
    .and_then(|out| parse_android_wm_size(&out))
    .unwrap_or((1080, 2400));
    if let Ok(mut guard) = cache.lock() {
        guard.insert(id.to_owned(), size);
    }
    size
}

fn clamp_unit(value: f64) -> f64 {
    if !value.is_finite() {
        return 0.5;
    }
    value.clamp(0.0, 1.0)
}

fn android_input_text_escape(text: &str) -> String {
    // Android `input text` treats `%s` as space; shell-escape characters interpreted by sh.
    let mut escaped = String::with_capacity(text.len() + 8);
    for ch in text.chars() {
        match ch {
            ' ' => escaped.push_str("%s"),
            '\\' | '"' | '\'' | '$' | '`' | '&' | '|' | ';' | '(' | ')' | '<' | '>' | '*' | '?'
            | '[' | ']' | '{' | '}' | '#' | '~' | '!' => {
                escaped.push('\\');
                escaped.push(ch);
            }
            c if c.is_ascii_graphic() => escaped.push(c),
            _ => {}
        }
    }
    escaped
}

fn android_keycode(key: &str) -> Option<&'static str> {
    match key {
        "Home" => Some("3"),
        "Back" => Some("4"),
        "Enter" => Some("66"),
        "Backspace" => Some("67"),
        "Delete" => Some("112"),
        "Escape" => Some("111"),
        "Tab" => Some("61"),
        "Space" | " " => Some("62"),
        "ArrowUp" => Some("19"),
        "ArrowDown" => Some("20"),
        "ArrowLeft" => Some("21"),
        "ArrowRight" => Some("22"),
        "VolumeUp" => Some("24"),
        "VolumeDown" => Some("25"),
        "Lock" => Some("26"),
        "AppSwitch" => Some("187"),
        _ => None,
    }
}

async fn android_input(tool: &Tool, id: &str, action: SimulatorInputAction) -> Result<(), String> {
    let (w, h) = android_screen_size(tool, id).await;
    let to_px = |nx: f64, ny: f64| -> (u32, u32) {
        let px = (clamp_unit(nx) * (w.saturating_sub(1) as f64)).round() as u32;
        let py = (clamp_unit(ny) * (h.saturating_sub(1) as f64)).round() as u32;
        (px, py)
    };
    match action {
        SimulatorInputAction::Tap { x, y } => {
            let (px, py) = to_px(x, y);
            let xs = px.to_string();
            let ys = py.to_string();
            tool_output(
                SimulatorPlatform::Android,
                tool,
                &["-s", id, "shell", "input", "tap", &xs, &ys],
                4096,
                "tap the emulator",
            )
            .await?;
        }
        SimulatorInputAction::Drag {
            x1,
            y1,
            x2,
            y2,
            duration_ms,
        } => {
            let (px1, py1) = to_px(x1, y1);
            let (px2, py2) = to_px(x2, y2);
            let dur = duration_ms.unwrap_or(180).clamp(40, 1500).to_string();
            let (s1, s2, s3, s4) = (
                px1.to_string(),
                py1.to_string(),
                px2.to_string(),
                py2.to_string(),
            );
            tool_output(
                SimulatorPlatform::Android,
                tool,
                &["-s", id, "shell", "input", "swipe", &s1, &s2, &s3, &s4, &dur],
                4096,
                "drag on the emulator",
            )
            .await?;
        }
        SimulatorInputAction::Scroll { x, y, dx, dy } => {
            // Translate wheel deltas into a natural touch swipe opposite the scroll direction.
            let sx = clamp_unit(x);
            let sy = clamp_unit(y);
            let ex = clamp_unit(sx - dx.clamp(-0.6, 0.6));
            let ey = clamp_unit(sy - dy.clamp(-0.6, 0.6));
            let (px1, py1) = to_px(sx, sy);
            let (px2, py2) = to_px(ex, ey);
            if px1 == px2 && py1 == py2 {
                return Ok(());
            }
            let (s1, s2, s3, s4) = (
                px1.to_string(),
                py1.to_string(),
                px2.to_string(),
                py2.to_string(),
            );
            tool_output(
                SimulatorPlatform::Android,
                tool,
                &["-s", id, "shell", "input", "swipe", &s1, &s2, &s3, &s4, "110"],
                4096,
                "scroll on the emulator",
            )
            .await?;
        }
        SimulatorInputAction::Text { text } => {
            let escaped = android_input_text_escape(&text);
            if escaped.is_empty() {
                return Ok(());
            }
            tool_output(
                SimulatorPlatform::Android,
                tool,
                &["-s", id, "shell", "input", "text", &escaped],
                4096,
                "type into the emulator",
            )
            .await?;
        }
        SimulatorInputAction::Key { key } => {
            let Some(code) = android_keycode(&key) else {
                return Ok(());
            };
            tool_output(
                SimulatorPlatform::Android,
                tool,
                &["-s", id, "shell", "input", "keyevent", code],
                4096,
                "send a key to the emulator",
            )
            .await?;
        }
        SimulatorInputAction::PointerDown { .. }
        | SimulatorInputAction::PointerMove { .. }
        | SimulatorInputAction::PointerUp { .. } => {
            // Android uses completed Tap / Drag / Scroll gestures via `adb shell input`.
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
mod ios_hid {
    use super::{clamp_unit, SimulatorInputAction};
    use objc2::{
        msg_send,
        rc::Retained,
        runtime::{AnyClass, AnyObject, Bool},
    };
    use objc2_foundation::NSString;
    use std::{
        collections::HashMap,
        ffi::{c_void, CString},
        path::{Path, PathBuf},
        ptr,
        sync::{Mutex, OnceLock},
        thread,
        time::Duration,
    };

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CGPoint {
        x: f64,
        y: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CGSize {
        width: f64,
        height: f64,
    }

    type FnMouseNSEvent = unsafe extern "C" fn(
        point0: *const CGPoint,
        point1: *const CGPoint,
        screen_size: CGSize,
        target: u32,
        event_type: u64,
        edge: u32,
    ) -> *mut c_void;

    type FnButton =
        unsafe extern "C" fn(source: u32, event_type: u32, target: u32) -> *mut c_void;

    type FnKeyboardArbitrary =
        unsafe extern "C" fn(key_code: u32, event_type: u32) -> *mut c_void;

    struct Symbols {
        mouse: FnMouseNSEvent,
        button: FnButton,
        keyboard: FnKeyboardArbitrary,
    }

    // Function pointers loaded from process-lifetime frameworks are safe to share across threads.
    unsafe impl Send for Symbols {}
    unsafe impl Sync for Symbols {}

    static SYMBOLS: OnceLock<Mutex<Option<Symbols>>> = OnceLock::new();
    // Retained `SimDeviceLegacyHIDClient` pointers keyed by (developer, device_set, udid).
    static CLIENTS: OnceLock<Mutex<HashMap<String, usize>>> = OnceLock::new();

    const INDIGO_TARGET_SCREEN: u32 = 0x32;
    const NSEVENT_LEFT_MOUSE_DOWN: u64 = 1;
    const NSEVENT_LEFT_MOUSE_UP: u64 = 2;
    const NSEVENT_LEFT_MOUSE_DRAGGED: u64 = 6;
    const INDIGO_EDGE_NONE: u32 = 0;

    fn dlopen_path(path: &Path) -> Result<*mut c_void, String> {
        let cstr = CString::new(path.to_string_lossy().as_bytes())
            .map_err(|_| "Invalid framework path.")?;
        let handle = unsafe { libc::dlopen(cstr.as_ptr(), libc::RTLD_LAZY | libc::RTLD_GLOBAL) };
        if handle.is_null() {
            return Err(format!("Could not load {}", path.display()));
        }
        Ok(handle)
    }

    fn dlsym_ptr(handle: *mut c_void, name: &str) -> Result<*mut c_void, String> {
        let cstr = CString::new(name).map_err(|_| "Invalid symbol name.")?;
        let sym = unsafe { libc::dlsym(handle, cstr.as_ptr()) };
        if sym.is_null() {
            return Err(format!("Missing SimulatorKit symbol {name}."));
        }
        Ok(sym)
    }

    fn ensure_symbols(developer_dir: &Path) -> Result<(FnMouseNSEvent, FnButton, FnKeyboardArbitrary), String> {
        let cell = SYMBOLS.get_or_init(|| Mutex::new(None));
        let mut guard = cell.lock().map_err(|_| "Simulator HID lock poisoned.")?;
        if let Some(ref sym) = *guard {
            return Ok((sym.mouse, sym.button, sym.keyboard));
        }

        // CoreSimulator lives in /Library/Developer/PrivateFrameworks.
        let cs_path = Path::new("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator");
        dlopen_path(cs_path)?;

        // SimulatorKit lives inside the selected Xcode bundle.
        let mut sk_candidates: Vec<PathBuf> = Vec::new();
        if let Some(contents) = developer_dir.parent() {
            sk_candidates.push(contents.join("SharedFrameworks/SimulatorKit.framework/SimulatorKit"));
        }
        sk_candidates.push(PathBuf::from(
            "/Library/Developer/PrivateFrameworks/SimulatorKit.framework/SimulatorKit",
        ));

        let mut sk_handle = ptr::null_mut();
        for candidate in &sk_candidates {
            if candidate.exists() {
                if let Ok(handle) = dlopen_path(candidate) {
                    sk_handle = handle;
                    break;
                }
            }
        }
        if sk_handle.is_null() {
            return Err("Could not locate SimulatorKit.framework inside Xcode.".into());
        }

        let mouse: FnMouseNSEvent = unsafe {
            std::mem::transmute(dlsym_ptr(sk_handle, "IndigoHIDMessageForMouseNSEvent")?)
        };
        let button: FnButton =
            unsafe { std::mem::transmute(dlsym_ptr(sk_handle, "IndigoHIDMessageForButton")?) };
        let keyboard: FnKeyboardArbitrary = unsafe {
            std::mem::transmute(dlsym_ptr(
                sk_handle,
                "IndigoHIDMessageForKeyboardArbitrary",
            )?)
        };

        *guard = Some(Symbols {
            mouse,
            button,
            keyboard,
        });
        Ok((mouse, button, keyboard))
    }

    fn get_or_create_client(
        developer_dir: &Path,
        device_set: Option<&Path>,
        udid: &str,
    ) -> Result<*mut AnyObject, String> {
        let key = format!(
            "{}|{}|{}",
            developer_dir.display(),
            device_set.map(|p| p.display().to_string()).unwrap_or_default(),
            udid.to_ascii_uppercase()
        );
        let cache = CLIENTS.get_or_init(|| Mutex::new(HashMap::new()));
        if let Ok(guard) = cache.lock() {
            if let Some(&ptr_val) = guard.get(&key) {
                return Ok(ptr_val as *mut AnyObject);
            }
        }

        let ctx_cls = AnyClass::get(c"SimServiceContext")
            .ok_or("CoreSimulator SimServiceContext class is unavailable.")?;
        let hid_cls = AnyClass::get(c"_TtC12SimulatorKit24SimDeviceLegacyHIDClient")
            .or_else(|| AnyClass::get(c"SimDeviceLegacyHIDClient"))
            .ok_or("SimulatorKit SimDeviceLegacyHIDClient class is unavailable.")?;
        let uuid_cls = AnyClass::get(c"NSUUID").ok_or("Foundation NSUUID class is unavailable.")?;

        let dev_ns = NSString::from_str(&developer_dir.to_string_lossy());
        let mut err: *mut AnyObject = ptr::null_mut();
        let ctx: Option<Retained<AnyObject>> = unsafe {
            msg_send![ctx_cls, sharedServiceContextForDeveloperDir: &*dev_ns, error: &mut err]
        };
        let ctx = ctx.ok_or("Could not connect to CoreSimulator service context.")?;

        let mut set_err: *mut AnyObject = ptr::null_mut();
        let set: Option<Retained<AnyObject>> = if let Some(set_path) = device_set {
            let set_ns = NSString::from_str(&set_path.to_string_lossy());
            unsafe { msg_send![&*ctx, deviceSetWithPath: &*set_ns, error: &mut set_err] }
        } else {
            unsafe { msg_send![&*ctx, defaultDeviceSetWithError: &mut set_err] }
        };
        let set = set.ok_or("Could not open CoreSimulator device set.")?;

        let devices_dict: Option<Retained<AnyObject>> = unsafe { msg_send![&*set, devicesByUDID] };
        let devices_dict = devices_dict.ok_or("Could not read CoreSimulator devices.")?;

        let udid_ns = NSString::from_str(udid);
        let raw_uuid: *mut AnyObject = unsafe {
            let alloc: *mut AnyObject = msg_send![uuid_cls, alloc];
            msg_send![alloc, initWithUUIDString: &*udid_ns]
        };
        let uuid = unsafe { Retained::from_raw(raw_uuid) }.ok_or("Invalid simulator UDID.")?;

        let sim_device: Option<Retained<AnyObject>> =
            unsafe { msg_send![&*devices_dict, objectForKey: &*uuid] };
        let sim_device = sim_device.ok_or("The selected iOS Simulator device was not found.")?;

        let mut hid_err: *mut AnyObject = ptr::null_mut();
        let raw_client: *mut AnyObject = unsafe {
            let alloc: *mut AnyObject = msg_send![hid_cls, alloc];
            msg_send![alloc, initWithDevice: &*sim_device, error: &mut hid_err]
        };
        let client = unsafe { Retained::from_raw(raw_client) }
            .ok_or("Could not attach to the iOS Simulator HID input channel. Ensure the device is booted.")?;

        let raw_ptr = Retained::into_raw(client);
        if let Ok(mut guard) = cache.lock() {
            guard.insert(key, raw_ptr as usize);
        }
        Ok(raw_ptr)
    }

    unsafe fn send_hid(client: *mut AnyObject, msg: *mut c_void) {
        if msg.is_null() {
            return;
        }
        let _: () = msg_send![
            client,
            sendWithMessage: msg,
            freeWhenDone: Bool::YES,
            completionQueue: ptr::null_mut::<AnyObject>(),
            completion: ptr::null_mut::<c_void>()
        ];
    }

    fn usb_hid_for_char(ch: char) -> Option<(u32, bool)> {
        match ch {
            'a'..='z' => Some((0x04 + (ch as u32 - 'a' as u32), false)),
            'A'..='Z' => Some((0x04 + (ch as u32 - 'A' as u32), true)),
            '1' => Some((0x1E, false)),
            '!' => Some((0x1E, true)),
            '2' => Some((0x1F, false)),
            '@' => Some((0x1F, true)),
            '3' => Some((0x20, false)),
            '#' => Some((0x20, true)),
            '4' => Some((0x21, false)),
            '$' => Some((0x21, true)),
            '5' => Some((0x22, false)),
            '%' => Some((0x22, true)),
            '6' => Some((0x23, false)),
            '^' => Some((0x23, true)),
            '7' => Some((0x24, false)),
            '&' => Some((0x24, true)),
            '8' => Some((0x25, false)),
            '*' => Some((0x25, true)),
            '9' => Some((0x26, false)),
            '(' => Some((0x26, true)),
            '0' => Some((0x27, false)),
            ')' => Some((0x27, true)),
            '\n' | '\r' => Some((0x28, false)),
            '\t' => Some((0x2B, false)),
            ' ' => Some((0x2C, false)),
            '-' => Some((0x2D, false)),
            '_' => Some((0x2D, true)),
            '=' => Some((0x2E, false)),
            '+' => Some((0x2E, true)),
            '[' => Some((0x2F, false)),
            '{' => Some((0x2F, true)),
            ']' => Some((0x30, false)),
            '}' => Some((0x30, true)),
            '\\' => Some((0x31, false)),
            '|' => Some((0x31, true)),
            ';' => Some((0x33, false)),
            ':' => Some((0x33, true)),
            '\'' => Some((0x34, false)),
            '"' => Some((0x34, true)),
            '`' => Some((0x35, false)),
            '~' => Some((0x35, true)),
            ',' => Some((0x36, false)),
            '<' => Some((0x36, true)),
            '.' => Some((0x37, false)),
            '>' => Some((0x37, true)),
            '/' => Some((0x38, false)),
            '?' => Some((0x38, true)),
            _ => None,
        }
    }

    fn usb_hid_for_key(key: &str) -> Option<u32> {
        match key {
            "Enter" => Some(0x28),
            "Escape" | "Back" => Some(0x29),
            "Backspace" => Some(0x2A),
            "Tab" => Some(0x2B),
            "Space" | " " => Some(0x2C),
            "Delete" => Some(0x4C),
            "ArrowRight" => Some(0x4F),
            "ArrowLeft" => Some(0x50),
            "ArrowDown" => Some(0x51),
            "ArrowUp" => Some(0x52),
            _ => None,
        }
    }

    pub(super) fn send_action(
        developer_dir: &Path,
        device_set: Option<&Path>,
        udid: &str,
        action: SimulatorInputAction,
    ) -> Result<(), String> {
        let (mouse_fn, button_fn, kbd_fn) = ensure_symbols(developer_dir)?;
        let client = get_or_create_client(developer_dir, device_set, udid)?;
        let unit = CGSize {
            width: 1.0,
            height: 1.0,
        };

        unsafe {
            match action {
                SimulatorInputAction::PointerDown { x, y } => {
                    let pt = CGPoint {
                        x: clamp_unit(x),
                        y: clamp_unit(y),
                    };
                    let msg = mouse_fn(
                        &pt,
                        ptr::null(),
                        unit,
                        INDIGO_TARGET_SCREEN,
                        NSEVENT_LEFT_MOUSE_DOWN,
                        INDIGO_EDGE_NONE,
                    );
                    send_hid(client, msg);
                }
                SimulatorInputAction::PointerMove { x, y } => {
                    let pt = CGPoint {
                        x: clamp_unit(x),
                        y: clamp_unit(y),
                    };
                    let msg = mouse_fn(
                        &pt,
                        ptr::null(),
                        unit,
                        INDIGO_TARGET_SCREEN,
                        NSEVENT_LEFT_MOUSE_DRAGGED,
                        INDIGO_EDGE_NONE,
                    );
                    send_hid(client, msg);
                }
                SimulatorInputAction::PointerUp { x, y } => {
                    let pt = CGPoint {
                        x: clamp_unit(x),
                        y: clamp_unit(y),
                    };
                    let msg = mouse_fn(
                        &pt,
                        ptr::null(),
                        unit,
                        INDIGO_TARGET_SCREEN,
                        NSEVENT_LEFT_MOUSE_UP,
                        INDIGO_EDGE_NONE,
                    );
                    send_hid(client, msg);
                }
                SimulatorInputAction::Tap { x, y } => {
                    let pt = CGPoint {
                        x: clamp_unit(x),
                        y: clamp_unit(y),
                    };
                    send_hid(
                        client,
                        mouse_fn(
                            &pt,
                            ptr::null(),
                            unit,
                            INDIGO_TARGET_SCREEN,
                            NSEVENT_LEFT_MOUSE_DOWN,
                            INDIGO_EDGE_NONE,
                        ),
                    );
                    thread::sleep(Duration::from_millis(25));
                    send_hid(
                        client,
                        mouse_fn(
                            &pt,
                            ptr::null(),
                            unit,
                            INDIGO_TARGET_SCREEN,
                            NSEVENT_LEFT_MOUSE_UP,
                            INDIGO_EDGE_NONE,
                        ),
                    );
                }
                SimulatorInputAction::Drag {
                    x1,
                    y1,
                    x2,
                    y2,
                    duration_ms,
                } => {
                    let sx = clamp_unit(x1);
                    let sy = clamp_unit(y1);
                    let ex = clamp_unit(x2);
                    let ey = clamp_unit(y2);
                    let start = CGPoint { x: sx, y: sy };
                    send_hid(
                        client,
                        mouse_fn(
                            &start,
                            ptr::null(),
                            unit,
                            INDIGO_TARGET_SCREEN,
                            NSEVENT_LEFT_MOUSE_DOWN,
                            INDIGO_EDGE_NONE,
                        ),
                    );
                    let steps = 8u32;
                    let step_ms = (duration_ms.unwrap_or(140).clamp(50, 1200) / steps).max(6);
                    for step in 1..=steps {
                        thread::sleep(Duration::from_millis(step_ms as u64));
                        let t = (step as f64) / (steps as f64);
                        let pt = CGPoint {
                            x: sx + (ex - sx) * t,
                            y: sy + (ey - sy) * t,
                        };
                        send_hid(
                            client,
                            mouse_fn(
                                &pt,
                                ptr::null(),
                                unit,
                                INDIGO_TARGET_SCREEN,
                                NSEVENT_LEFT_MOUSE_DRAGGED,
                                INDIGO_EDGE_NONE,
                            ),
                        );
                    }
                    let end = CGPoint { x: ex, y: ey };
                    send_hid(
                        client,
                        mouse_fn(
                            &end,
                            ptr::null(),
                            unit,
                            INDIGO_TARGET_SCREEN,
                            NSEVENT_LEFT_MOUSE_UP,
                            INDIGO_EDGE_NONE,
                        ),
                    );
                }
                SimulatorInputAction::Scroll { x, y, dx, dy } => {
                    let sx = clamp_unit(x);
                    let sy = clamp_unit(y);
                    let ex = clamp_unit(sx - dx.clamp(-0.55, 0.55));
                    let ey = clamp_unit(sy - dy.clamp(-0.55, 0.55));
                    let start = CGPoint { x: sx, y: sy };
                    send_hid(
                        client,
                        mouse_fn(
                            &start,
                            ptr::null(),
                            unit,
                            INDIGO_TARGET_SCREEN,
                            NSEVENT_LEFT_MOUSE_DOWN,
                            INDIGO_EDGE_NONE,
                        ),
                    );
                    let steps = 6u32;
                    for step in 1..=steps {
                        thread::sleep(Duration::from_millis(12));
                        let t = (step as f64) / (steps as f64);
                        let pt = CGPoint {
                            x: sx + (ex - sx) * t,
                            y: sy + (ey - sy) * t,
                        };
                        send_hid(
                            client,
                            mouse_fn(
                                &pt,
                                ptr::null(),
                                unit,
                                INDIGO_TARGET_SCREEN,
                                NSEVENT_LEFT_MOUSE_DRAGGED,
                                INDIGO_EDGE_NONE,
                            ),
                        );
                    }
                    let end = CGPoint { x: ex, y: ey };
                    send_hid(
                        client,
                        mouse_fn(
                            &end,
                            ptr::null(),
                            unit,
                            INDIGO_TARGET_SCREEN,
                            NSEVENT_LEFT_MOUSE_UP,
                            INDIGO_EDGE_NONE,
                        ),
                    );
                }
                SimulatorInputAction::Key { key } => {
                    let hw_button = match key.as_str() {
                        "Home" => Some(0u32),
                        "Lock" => Some(1u32),
                        "VolumeUp" => Some(2u32),
                        "VolumeDown" => Some(3u32),
                        _ => None,
                    };
                    if let Some(source) = hw_button {
                        send_hid(client, button_fn(source, 1, INDIGO_TARGET_SCREEN));
                        thread::sleep(Duration::from_millis(30));
                        send_hid(client, button_fn(source, 2, INDIGO_TARGET_SCREEN));
                    } else if let Some(code) = usb_hid_for_key(&key) {
                        send_hid(client, kbd_fn(code, 1));
                        thread::sleep(Duration::from_millis(10));
                        send_hid(client, kbd_fn(code, 2));
                    }
                }
                SimulatorInputAction::Text { text } => {
                    for ch in text.chars() {
                        if let Some((code, shift)) = usb_hid_for_char(ch) {
                            if shift {
                                send_hid(client, kbd_fn(0xE1, 1));
                            }
                            send_hid(client, kbd_fn(code, 1));
                            thread::sleep(Duration::from_millis(6));
                            send_hid(client, kbd_fn(code, 2));
                            if shift {
                                send_hid(client, kbd_fn(0xE1, 2));
                            }
                        }
                    }
                }
            }
        }
        Ok(())
    }
}

#[tauri::command]
pub(crate) async fn workspace_simulator_input(
    platform: SimulatorPlatform,
    id: String,
    action: SimulatorInputAction,
    options: Option<SimulatorOptions>,
) -> Result<(), String> {
    if !platform.valid_id(&id) {
        return Err("Invalid simulator ID.".into());
    }
    let tool = resolve_tool(platform, options).await?;
    match platform {
        SimulatorPlatform::Android => android_input(&tool, &id, action).await,
        #[cfg(target_os = "macos")]
        SimulatorPlatform::Ios => {
            let developer = tool
                .developer
                .clone()
                .ok_or_else(|| XCODE_SETUP.to_string())?;
            let device_set = tool.device_set.clone();
            tauri::async_runtime::spawn_blocking(move || {
                ios_hid::send_action(&developer, device_set.as_deref(), &id, action)
            })
            .await
            .map_err(|error| format!("Could not deliver simulator input: {error}"))?
        }
        #[cfg(not(target_os = "macos"))]
        SimulatorPlatform::Ios => Err("The iOS Simulator requires macOS and Xcode.".into()),
    }
}

// ---------------------------------------------------------------------------
// Creating new iOS Simulators & Android Virtual Devices (AVDs)
// ---------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SimulatorOptionItem {
    id: String,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SimulatorCreateOptions {
    device_types: Vec<SimulatorOptionItem>,
    runtimes: Vec<SimulatorOptionItem>,
}

#[derive(Deserialize)]
struct SimctlDeviceTypes {
    devicetypes: Vec<SimctlDeviceType>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SimctlDeviceType {
    identifier: String,
    name: String,
    #[serde(default)]
    product_family: String,
}

#[derive(Deserialize)]
struct SimctlRuntimes {
    runtimes: Vec<SimctlRuntime>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SimctlRuntime {
    identifier: String,
    name: String,
    #[serde(default)]
    is_available: bool,
}

fn parse_ios_create_options(
    devicetypes_json: &[u8],
    runtimes_json: &[u8],
) -> Result<SimulatorCreateOptions, String> {
    let dt: SimctlDeviceTypes = serde_json::from_slice(devicetypes_json)
        .map_err(|_| "Xcode returned an invalid device type list.".to_string())?;
    let rt: SimctlRuntimes = serde_json::from_slice(runtimes_json)
        .map_err(|_| "Xcode returned an invalid runtime list.".to_string())?;

    let mut device_types: Vec<SimulatorOptionItem> = dt
        .devicetypes
        .into_iter()
        .filter(|item| {
            let fam = item.product_family.as_str();
            fam.is_empty()
                || fam.eq_ignore_ascii_case("iPhone")
                || fam.eq_ignore_ascii_case("iPad")
                || item.name.starts_with("iPhone")
                || item.name.starts_with("iPad")
        })
        .map(|item| SimulatorOptionItem {
            id: item.identifier,
            name: item.name,
            description: (!item.product_family.is_empty()).then_some(item.product_family),
        })
        .collect();
    // Show newer models first by reversing simctl's chronological list.
    device_types.reverse();

    let mut runtimes: Vec<SimulatorOptionItem> = rt
        .runtimes
        .into_iter()
        .filter(|item| {
            item.is_available
                && item
                    .identifier
                    .starts_with("com.apple.CoreSimulator.SimRuntime.iOS-")
        })
        .map(|item| SimulatorOptionItem {
            id: item.identifier,
            name: item.name,
            description: None,
        })
        .collect();
    runtimes.reverse();

    Ok(SimulatorCreateOptions {
        device_types,
        runtimes,
    })
}

struct AndroidDeviceSpec {
    id: &'static str,
    name: &'static str,
    description: &'static str,
    width: u32,
    height: u32,
    density: u32,
    ram_mb: u32,
    tablet: bool,
}

const ANDROID_DEVICE_SPECS: &[AndroidDeviceSpec] = &[
    AndroidDeviceSpec {
        id: "pixel_9",
        name: "Pixel 9",
        description: "1080 × 2424 · 420 dpi · Phone",
        width: 1080,
        height: 2424,
        density: 420,
        ram_mb: 4096,
        tablet: false,
    },
    AndroidDeviceSpec {
        id: "pixel_9_pro_xl",
        name: "Pixel 9 Pro XL",
        description: "1344 × 2992 · 480 dpi · Large phone",
        width: 1344,
        height: 2992,
        density: 480,
        ram_mb: 4096,
        tablet: false,
    },
    AndroidDeviceSpec {
        id: "pixel_8a",
        name: "Pixel 8a",
        description: "1080 × 2400 · 420 dpi · Phone",
        width: 1080,
        height: 2400,
        density: 420,
        ram_mb: 3072,
        tablet: false,
    },
    AndroidDeviceSpec {
        id: "pixel_tablet",
        name: "Pixel Tablet",
        description: "2560 × 1600 · 320 dpi · Tablet",
        width: 2560,
        height: 1600,
        density: 320,
        ram_mb: 4096,
        tablet: true,
    },
    AndroidDeviceSpec {
        id: "pixel_fold",
        name: "Pixel Fold",
        description: "2208 × 1840 · 420 dpi · Foldable",
        width: 2208,
        height: 1840,
        density: 420,
        ram_mb: 4096,
        tablet: true,
    },
    AndroidDeviceSpec {
        id: "medium_phone",
        name: "Medium Phone",
        description: "1080 × 2400 · 420 dpi · Phone",
        width: 1080,
        height: 2400,
        density: 420,
        ram_mb: 3072,
        tablet: false,
    },
    AndroidDeviceSpec {
        id: "small_phone",
        name: "Small Phone",
        description: "720 × 1280 · 320 dpi · Compact phone",
        width: 720,
        height: 1280,
        density: 320,
        ram_mb: 2048,
        tablet: false,
    },
];

fn android_sdk_from_tool(tool: &Tool) -> Option<PathBuf> {
    if let Some(emulator) = &tool.emulator {
        if let Some(sdk) = emulator.parent().and_then(Path::parent) {
            return Some(sdk.to_owned());
        }
    }
    tool.executable
        .parent()
        .filter(|dir| dir.ends_with("platform-tools"))
        .and_then(Path::parent)
        .map(Path::to_owned)
}

fn format_android_tag(tag: &str) -> String {
    match tag {
        "google_apis_playstore" => "Google Play".into(),
        "google_apis" => "Google APIs".into(),
        "default" => "AOSP".into(),
        other => other.replace('_', " "),
    }
}

fn image_component(value: &str) -> bool {
    !value.is_empty() && value.len()<=128 && !value.starts_with(['.','-']) &&
        value.bytes().all(|byte|byte.is_ascii_alphanumeric()||matches!(byte,b'_'|b'-'|b'.'))
}
async fn image_directory(root:&Path,path:&Path)->Option<PathBuf> {
    let canonical=tokio::fs::canonicalize(path).await.ok()?;
    if !canonical.starts_with(root) { return None; }
    tokio::fs::metadata(&canonical).await.ok()?.is_dir().then_some(canonical)
}
async fn system_image_file(root:&Path,path:&Path)->bool {
    let Ok(canonical)=tokio::fs::canonicalize(path).await else { return false; };
    if !canonical.starts_with(root) { return false; }
    tokio::fs::metadata(&canonical).await.is_ok_and(|metadata|metadata.is_file()&&metadata.len()>0)
}
async fn discover_android_system_images(sdk: &Path) -> Vec<SimulatorOptionItem> {
    let root = sdk.join("system-images");
    let Ok(root)=tokio::fs::canonicalize(&root).await else { return Vec::new(); };
    if !root.starts_with(sdk) { return Vec::new(); }
    let Ok(mut apis) = tokio::fs::read_dir(&root).await else {
        return Vec::new();
    };
    let mut images = Vec::new();
    while let Ok(Some(api_entry)) = apis.next_entry().await {
        let api_name = api_entry.file_name().to_string_lossy().into_owned();
        if !api_name.starts_with("android-") || !image_component(&api_name) {
            continue;
        }
        let Some(api_path)=image_directory(&root,&api_entry.path()).await else { continue; };
        let Ok(mut tags) = tokio::fs::read_dir(api_path).await else {
            continue;
        };
        while let Ok(Some(tag_entry)) = tags.next_entry().await {
            let tag_name = tag_entry.file_name().to_string_lossy().into_owned();
            if !image_component(&tag_name) { continue; }
            let Some(tag_path)=image_directory(&root,&tag_entry.path()).await else { continue; };
            let Ok(mut abis) = tokio::fs::read_dir(tag_path).await else {
                continue;
            };
            while let Ok(Some(abi_entry)) = abis.next_entry().await {
                let abi_name = abi_entry.file_name().to_string_lossy().into_owned();
                let Some(abi_path)=image_directory(&root,&abi_entry.path()).await else { continue; };
                if image_component(&abi_name) &&
                    system_image_file(&root,&abi_path.join("source.properties")).await &&
                    system_image_file(&root,&abi_path.join("system.img")).await
                {
                    let rel = format!("system-images/{api_name}/{tag_name}/{abi_name}/");
                    let api_display = api_name
                        .strip_prefix("android-")
                        .map(|v| format!("Android {v}"))
                        .unwrap_or_else(|| api_name.clone());
                    images.push(SimulatorOptionItem {
                        id: rel,
                        name: format!("{api_display} · {}", format_android_tag(&tag_name)),
                        description: Some(abi_name),
                    });
                }
            }
        }
    }
    images.sort_by(|a, b| b.id.cmp(&a.id));
    images
}

fn sanitize_avd_name(input: &str) -> String {
    let mut out = String::new();
    for ch in input.trim().chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '.') {
            out.push(ch);
        } else if ch.is_whitespace() && !out.ends_with('_') {
            out.push('_');
        }
    }
    let trimmed = out.trim_matches(|c| c == '-' || c == '.' || c == '_');
    trimmed.chars().take(64).collect()
}

fn android_avd_home() -> Result<PathBuf, String> {
    if let Some(avd_home) = env::var_os("ANDROID_AVD_HOME") {
        return Ok(PathBuf::from(avd_home));
    }
    if let Some(user_home) = env::var_os("ANDROID_USER_HOME") {
        return Ok(PathBuf::from(user_home).join("avd"));
    }
    let home = env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .ok_or("Could not determine the user home directory for Android AVDs.")?;
    Ok(PathBuf::from(home).join(".android").join("avd"))
}

fn build_avd_config_ini(
    avd_name: &str,
    spec: &AndroidDeviceSpec,
    sysdir_rel: &str,
    api_target: &str,
    tag: &str,
    abi: &str,
) -> String {
    let arch = if abi.starts_with("arm64") {
        "arm64"
    } else if abi.starts_with("armeabi") {
        "arm"
    } else if abi.starts_with("x86_64") {
        "x86_64"
    } else {
        "x86"
    };
    let play_store = if tag == "google_apis_playstore" {
        "yes"
    } else {
        "no"
    };
    let tag_display = format_android_tag(tag);
    let orientation = if spec.tablet { "landscape" } else { "portrait" };
    let sysdir = if sysdir_rel.ends_with('/') {
        sysdir_rel.to_owned()
    } else {
        format!("{sysdir_rel}/")
    };
    format!(
        "AvdId={avd_name}\n\
         PlayStore.enabled={play_store}\n\
         abi.type={abi}\n\
         avd.ini.displayname={avd_name}\n\
         avd.ini.encoding=UTF-8\n\
         disk.dataPartition.size=8G\n\
         fastboot.forceColdBoot=no\n\
         fastboot.forceFastBoot=yes\n\
         hw.accelerometer=yes\n\
         hw.audioInput=yes\n\
         hw.battery=yes\n\
         hw.camera.back=emulated\n\
         hw.camera.front=emulated\n\
         hw.cpu.arch={arch}\n\
         hw.cpu.ncore=4\n\
         hw.dPad=no\n\
         hw.gps=yes\n\
         hw.gpu.enabled=yes\n\
         hw.gpu.mode=auto\n\
         hw.initialOrientation={orientation}\n\
         hw.keyboard=yes\n\
         hw.lcd.density={density}\n\
         hw.lcd.height={height}\n\
         hw.lcd.width={width}\n\
         hw.mainKeys=no\n\
         hw.ramSize={ram}M\n\
         hw.sdCard=yes\n\
         hw.sensors.orientation=yes\n\
         hw.sensors.proximity=yes\n\
         image.sysdir.1={sysdir}\n\
         runtime.network.latency=none\n\
         runtime.network.speed=full\n\
         sdcard.size=512M\n\
         showDeviceFrame=no\n\
         tag.display={tag_display}\n\
         tag.id={tag}\n\
         target={api_target}\n\
         vm.heapSize=256M\n",
        density = spec.density,
        height = spec.height,
        width = spec.width,
        ram = spec.ram_mb,
    )
}

#[tauri::command]
pub(crate) async fn list_workspace_simulator_create_options(
    platform: SimulatorPlatform,
    options: Option<SimulatorOptions>,
) -> Result<SimulatorCreateOptions, String> {
    let tool = resolve_tool(platform, options).await?;
    match platform {
        SimulatorPlatform::Ios => {
            let dt_out = tool_output(
                platform,
                &tool,
                &["list", "devicetypes", "-j"],
                MAX_LIST,
                "list iOS device types",
            )
            .await?;
            let rt_out = tool_output(
                platform,
                &tool,
                &["list", "runtimes", "-j"],
                MAX_LIST,
                "list iOS runtimes",
            )
            .await?;
            parse_ios_create_options(&dt_out, &rt_out)
        }
        SimulatorPlatform::Android => {
            let sdk = android_sdk_from_tool(&tool)
                .ok_or("Configure an Android SDK directory to create new virtual devices.")?;
            let runtimes = discover_android_system_images(&sdk).await;
            let device_types = ANDROID_DEVICE_SPECS
                .iter()
                .map(|spec| SimulatorOptionItem {
                    id: spec.id.to_owned(),
                    name: spec.name.to_owned(),
                    description: Some(spec.description.to_owned()),
                })
                .collect();
            Ok(SimulatorCreateOptions {
                device_types,
                runtimes,
            })
        }
    }
}

#[tauri::command]
pub(crate) async fn create_workspace_simulator(
    platform: SimulatorPlatform,
    name: String,
    device_type: String,
    runtime: String,
    options: Option<SimulatorOptions>,
) -> Result<SimulatorDevice, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.len() > 80 {
        return Err("Enter a device name between 1 and 80 characters.".into());
    }
    let tool = resolve_tool(platform, options).await?;
    match platform {
        SimulatorPlatform::Ios => {
            if !device_type.starts_with("com.apple.CoreSimulator.SimDeviceType.")
                || device_type.chars().any(char::is_control)
            {
                return Err("Choose a valid iOS device model.".into());
            }
            if !runtime.starts_with("com.apple.CoreSimulator.SimRuntime.iOS-")
                || runtime.chars().any(char::is_control)
            {
                return Err("Choose a valid iOS runtime.".into());
            }
            let out = tool_output(
                platform,
                &tool,
                &["create", trimmed, &device_type, &runtime],
                4096,
                "create the iOS simulator",
            )
            .await?;
            let udid = String::from_utf8_lossy(&out).trim().to_owned();
            if !SimulatorPlatform::Ios.valid_id(&udid) {
                return Err("Xcode did not return a valid simulator UDID.".into());
            }
            let runtime_label = runtime
                .strip_prefix("com.apple.CoreSimulator.SimRuntime.iOS-")
                .map(|v| format!("iOS {}", v.replace('-', ".")));
            Ok(SimulatorDevice {
                id: udid,
                name: trimmed.to_owned(),
                runtime: runtime_label,
                avd_name: None,
                state: SimulatorState::Shutdown,
            })
        }
        SimulatorPlatform::Android => {
            let avd_name = sanitize_avd_name(trimmed);
            if !valid_avd_name(&avd_name) {
                return Err(
                    "Use letters, numbers, spaces, hyphens, or underscores for the AVD name."
                        .into(),
                );
            }
            let spec = ANDROID_DEVICE_SPECS
                .iter()
                .find(|item| item.id == device_type)
                .ok_or("Choose a valid Android device profile.")?;
            let sdk = android_sdk_from_tool(&tool)
                .ok_or("Configure an Android SDK directory to create new virtual devices.")?;

            // Validate the system image path strictly against discovered images under `<sdk>/system-images/`.
            let available_images = discover_android_system_images(&sdk).await;
            let image = available_images
                .into_iter()
                .find(|item| item.id == runtime)
                .ok_or("Choose an installed Android system image.")?;

            let parts: Vec<&str> = image.id.trim_end_matches('/').split('/').collect();
            if parts.len() != 4 || parts[0] != "system-images" {
                return Err("Invalid Android system image path.".into());
            }
            let (api_target, tag, abi) = (parts[1], parts[2], parts[3]);

            let avd_home = android_avd_home()?;
            tokio::fs::create_dir_all(&avd_home)
                .await
                .map_err(|error| format!("Could not create Android AVD directory: {error}"))?;
            let ini_path = avd_home.join(format!("{avd_name}.ini"));
            let avd_dir = avd_home.join(format!("{avd_name}.avd"));
            if tokio::fs::metadata(&ini_path).await.is_ok()
                || tokio::fs::metadata(&avd_dir).await.is_ok()
            {
                return Err(format!("An Android virtual device named “{avd_name}” already exists."));
            }
            tokio::fs::create_dir_all(&avd_dir)
                .await
                .map_err(|error| format!("Could not create AVD folder: {error}"))?;

            let root_ini = format!(
                "avd.ini.encoding=UTF-8\npath={}\npath.rel=avd/{avd_name}.avd\ntarget={api_target}\n",
                avd_dir.display()
            );
            let config_ini = build_avd_config_ini(&avd_name, spec, &image.id, api_target, tag, abi);

            tokio::fs::write(&ini_path, root_ini)
                .await
                .map_err(|error| format!("Could not write AVD descriptor: {error}"))?;
            tokio::fs::write(avd_dir.join("config.ini"), config_ini)
                .await
                .map_err(|error| format!("Could not write AVD configuration: {error}"))?;

            Ok(SimulatorDevice {
                id: format!("avd:{avd_name}"),
                avd_name: Some(avd_name.clone()),
                name: avd_name,
                runtime: Some(image.name),
                state: SimulatorState::Shutdown,
            })
        }
    }
}

#[cfg(test)]
mod tests {

    #[test]
    fn simulator_toolchain_version_prefers_named_bounded_lines() {
        assert_eq!(toolchain_version_line(b"warning\nXcode 27.0\nBuild version 1A2B\n", "Xcode ").unwrap(), "Xcode 27.0");
        assert_eq!(toolchain_version_line(b"Android Debug Bridge version 1.0.41\nVersion 37.0.0-1\n", "Version ").unwrap(), "Version 37.0.0-1");
        assert!(toolchain_version_line(b"Xcode \x1b[31m27\n", "Xcode ").is_err());
        assert!(toolchain_version_line(b"\xff", "").is_err());
        assert_eq!(toolchain_version_line(b"warning: SDK cache
27.0
", "").unwrap(),"27.0");
        assert!(toolchain_version_line(b"27.0
28.0
","").is_err());
        assert!(toolchain_version_line(b"Xcode not-installed
","Xcode ").is_err());
        assert_eq!(toolchain_version_line(b"Android emulator version 36.4.9.0 (build_id 123)
","Android emulator version ").unwrap(),
            "Android emulator version 36.4.9.0 (build_id 123)");
        assert!(toolchain_version_line(format!("Xcode {}", "x".repeat(160)).as_bytes(), "Xcode ").is_err());
    }

    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn android_metadata_check_uses_exact_selected_sdk_and_distinguishes_missing_emulator() {
        use std::os::unix::fs::PermissionsExt;
        let temp=tempfile::tempdir().unwrap();
        let root=std::fs::canonicalize(temp.path()).unwrap();
        let tools=root.join("platform-tools");
        let emu=root.join("emulator");
        std::fs::create_dir(&tools).unwrap();
        std::fs::create_dir(&emu).unwrap();
        let adb=tools.join(ADB);
        let emulator=emu.join(EMULATOR);
        for (path,body) in [
            (&adb,r#"#!/bin/sh
[ "$#" = 1 ] && [ "$1" = version ] || exit 7
printf 'Android Debug Bridge version 1.0.41\nVersion 37.0.1-1\n'
"#),
            (&emulator,r#"#!/bin/sh
[ "$#" = 1 ] && [ "$1" = -version ] || exit 7
printf 'Android emulator version 36.4.9.0 (fixture)\n'
"#),
        ] {
            std::fs::write(path,body).unwrap();
            std::fs::set_permissions(path,std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let options=||Some(SimulatorOptions{tool_path:Some(root.clone()),..Default::default()});
        let check=check_workspace_simulator_toolchain(SimulatorPlatform::Android,options()).await.unwrap();
        assert_eq!(check.location,root);
        assert_eq!(check.version,"Version 37.0.1-1");
        assert_eq!(check.emulator_present,Some(true));
        assert_eq!(check.emulator_version.as_deref(),Some("Android emulator version 36.4.9.0 (fixture)"));
        std::fs::write(&emulator,"#!/bin/sh
printf 'unrecognized metadata\n'
").unwrap();
        let check=check_workspace_simulator_toolchain(SimulatorPlatform::Android,options()).await.unwrap();
        assert_eq!(check.emulator_present,Some(true));
        assert!(check.emulator_version.is_none());
        std::fs::remove_file(&emulator).unwrap();
        let check=check_workspace_simulator_toolchain(SimulatorPlatform::Android,options()).await.unwrap();
        assert_eq!(check.emulator_present,Some(false));
        assert!(check.emulator_version.is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn only_complete_contained_android_image_candidates_are_listed() {
        use std::os::unix::fs::symlink;
        let temp=tempfile::tempdir().unwrap();
        let root=std::fs::canonicalize(temp.path()).unwrap();
        let sdk=root.join("sdk");
        let complete=sdk.join("system-images/android-36/google_apis/arm64-v8a");
        let partial=sdk.join("system-images/android-37/google_apis/arm64-v8a");
        std::fs::create_dir_all(&complete).unwrap();
        std::fs::create_dir_all(&partial).unwrap();
        std::fs::write(complete.join("source.properties"),"fixture").unwrap();
        std::fs::write(complete.join("system.img"),"fixture—not bootable").unwrap();
        std::fs::write(partial.join("source.properties"),"fixture").unwrap();
        let outside=root.join("other");
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("system.img"),"fixture").unwrap();
        symlink(outside.join("system.img"),partial.join("system.img")).unwrap();
        let result=discover_android_system_images(&sdk).await;
        assert_eq!(result.len(),1);
        assert_eq!(result[0].id,"system-images/android-36/google_apis/arm64-v8a/");
    }

    #[test]
    fn ios_list_includes_available_booted_and_shutdown_ios_devices() {
        let result = parse_simctl(br#"{
            "devices": {
                "com.apple.CoreSimulator.SimRuntime.iOS-26-0": [
                    {"udid":"12345678-1234-1234-1234-1234567890AB","name":"iPhone","state":"Booted","isAvailable":true},
                    {"udid":"12345678-1234-1234-1234-1234567890AC","name":"iPad","state":"Shutdown","isAvailable":true},
                    {"udid":"12345678-1234-1234-1234-1234567890AD","name":"Stale","state":"Booted","isAvailable":false}
                ],
                "com.apple.CoreSimulator.SimRuntime.watchOS-26-0": [
                    {"udid":"12345678-1234-1234-1234-1234567890AE","name":"Watch","state":"Booted","isAvailable":true}
                ]
            }
        }"#).unwrap();
        assert_eq!(result.len(), 2);
        assert_eq!(result[0].name, "iPhone");
        assert_eq!(result[0].runtime.as_deref(), Some("iOS 26.0"));
        assert!(result[0].state == SimulatorState::Booted);
        assert!(result[1].state == SimulatorState::Shutdown);
    }

    #[test]
    fn android_list_excludes_physical_and_unready_devices() {
        let result = parse_adb(b"List of devices attached\nemulator-5554 device model:Pixel_10 transport_id:1\r\nemulator-5556 offline\nemulator-5558 device usb:5-2 model:Physical_Pixel\nactual-phone device model:Physical_Pixel\n192.0.2.1:5555 device model:Network_Device\n");
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].id, "emulator-5554");
        assert_eq!(result[0].name, "Pixel 10");
    }

    #[test]
    fn ids_reject_device_aliases_and_non_emulator_serials() {
        for id in ["booted", "-h", "12345678-1234-1234-1234-1234567890AG"] {
            assert!(!SimulatorPlatform::Ios.valid_id(id));
        }
        for id in [
            "emulator-+5554",
            "emulator-65536",
            "emulator-0",
            "emulator-5554 ",
        ] {
            assert!(!SimulatorPlatform::Android.valid_id(id));
        }
    }

    #[test]
    fn only_web_urls_are_passed_to_native_openers() {
        for url in [
            "javascript:alert(1)",
            "https:example.test",
            "https://user:password@example.test",
            "https://example.test/\n",
        ] {
            assert!(simulator_url(url).is_err());
        }
        let url = simulator_url("https://example.test/?a=1&b='test'").unwrap();
        assert_eq!(url.host_str(), Some("example.test"));
        assert_eq!(android_shell_argument("a'&b"), "'a'\"'\"'&b'");
    }

    #[test]
    fn avd_names_cannot_be_command_switches_or_paths() {
        for name in ["", "../test", "Pixel 9", "a;command", "-list-avds"] {
            assert!(!valid_avd_name(name), "{name}");
        }
        assert!(valid_avd_name("Pixel_9.API_36"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn accepts_a_simctl_device_set_without_a_root_manifest() {
        tauri::async_runtime::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let device = root.path().join("12345678-1234-1234-1234-1234567890AB");
            tokio::fs::create_dir(&device).await.unwrap();
            assert!(core_simulator_device_set(root.path()).await.is_none());
            tokio::fs::write(device.join("device.plist"), b"fixture")
                .await
                .unwrap();
            let path = core_simulator_device_set(root.path()).await.unwrap();
            assert_eq!(path, root.path().canonicalize().unwrap());
        });
    }

    #[test]
    fn encodes_android_raw_rgba_with_12_and_16_byte_headers() {
        let mut raw16 = Vec::new();
        raw16.extend_from_slice(&2u32.to_le_bytes());
        raw16.extend_from_slice(&1u32.to_le_bytes());
        raw16.extend_from_slice(&1u32.to_le_bytes());
        raw16.extend_from_slice(&0u32.to_le_bytes());
        raw16.extend_from_slice(&[255, 0, 0, 255, 0, 255, 0, 255]);
        let packed = encode_android_raw_rgba(&raw16).expect("valid 16-byte header");
        assert_eq!(&packed[0..4], RAW_RGBA_MAGIC);
        assert_eq!(u32::from_le_bytes([packed[4], packed[5], packed[6], packed[7]]), 2);
        assert_eq!(u32::from_le_bytes([packed[8], packed[9], packed[10], packed[11]]), 1);
        assert_eq!(&packed[12..], &[255, 0, 0, 255, 0, 255, 0, 255]);

        let mut raw12 = Vec::new();
        raw12.extend_from_slice(&1u32.to_le_bytes());
        raw12.extend_from_slice(&1u32.to_le_bytes());
        raw12.extend_from_slice(&1u32.to_le_bytes());
        raw12.extend_from_slice(&[1, 2, 3, 4]);
        let packed12 = encode_android_raw_rgba(&raw12).expect("valid 12-byte header");
        assert_eq!(&packed12[12..], &[1, 2, 3, 4]);
    }

    #[test]
    fn parses_android_wm_size_and_sanitizes_avd_names() {
        assert_eq!(
            parse_android_wm_size(b"Physical size: 1080x2400\nOverride size: 1440x3120\n"),
            Some((1440, 3120))
        );
        assert_eq!(
            parse_android_wm_size(b"Physical size: 1080x2400\n"),
            Some((1080, 2400))
        );
        assert_eq!(sanitize_avd_name("  Pixel Tablet 11! "), "Pixel_Tablet_11");
        assert!(valid_avd_name(&sanitize_avd_name("iPad-like Tablet")));
    }

    #[test]
    fn parses_ios_create_options_and_builds_avd_config() {
        let dt = br#"{"devicetypes":[
            {"identifier":"com.apple.CoreSimulator.SimDeviceType.iPhone-16","name":"iPhone 16","productFamily":"iPhone"},
            {"identifier":"com.apple.CoreSimulator.SimDeviceType.iPad-mini-A17-Pro","name":"iPad mini (A17 Pro)","productFamily":"iPad"},
            {"identifier":"com.apple.CoreSimulator.SimDeviceType.Apple-Watch-10","name":"Apple Watch","productFamily":"Apple Watch"}
        ]}"#;
        let rt = br#"{"runtimes":[
            {"identifier":"com.apple.CoreSimulator.SimRuntime.iOS-26-0","name":"iOS 26.0","isAvailable":true},
            {"identifier":"com.apple.CoreSimulator.SimRuntime.watchOS-26-0","name":"watchOS 26.0","isAvailable":true}
        ]}"#;
        let opts = parse_ios_create_options(dt, rt).unwrap();
        assert_eq!(opts.device_types.len(), 2);
        assert_eq!(opts.device_types[0].name, "iPad mini (A17 Pro)");
        assert_eq!(opts.runtimes.len(), 1);
        assert_eq!(opts.runtimes[0].name, "iOS 26.0");

        let cfg = build_avd_config_ini(
            "Pixel_Tablet",
            &ANDROID_DEVICE_SPECS[3],
            "system-images/android-37.0/google_apis_playstore/arm64-v8a/",
            "android-37.0",
            "google_apis_playstore",
            "arm64-v8a",
        );
        assert!(cfg.contains("hw.lcd.width=2560"));
        assert!(cfg.contains("hw.lcd.height=1600"));
        assert!(cfg.contains("PlayStore.enabled=yes"));
        assert!(cfg.contains("hw.cpu.arch=arm64"));
    }
}
