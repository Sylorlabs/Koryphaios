// Bundled backend runtime — resource staging, login-service registration,
// readiness supervision, and the private log/payload rules around them.
//
// This module owns the packaged-backend contract: the resource stamp, the
// fail-closed missing-payload path, CORS origin narrowing to the exact Tauri
// origins, and the health proof that the live backend matches the frontend's
// bundle hash. Dev-mode supervision of a launcher-owned backend lives in
// `dev_backend`.

include!(concat!(env!("OUT_DIR"), "/embedded_backend.rs"));

use std::io::Read;
use std::sync::Arc;
use std::sync::Mutex;
use tauri::{Emitter, Manager};

use crate::config::AppConfig;
use crate::{background_service, lifecycle_platform};

// The backend writes through stdout/stderr for both normal diagnostics and
// crash reports. Keep a broken/restarting service from growing its private log
// files without bound and turning disk cache into another resource problem.
const MAX_BACKEND_LOG_BYTES: u64 = 32 * 1024 * 1024;

// Tauri's production WebView origin is application-owned rather than the
// dev server's loopback HTTP origin. Different WebView implementations use
// one of these exact origins, so the bundled backend gets all known forms
// explicitly. Never replace this with a wildcard: the backend may be bound
// beyond loopback by an operator configuration.
const PACKAGED_TAURI_CORS_ORIGINS: &[&str] = &[
    "http://tauri.localhost",
    "https://tauri.localhost",
    "tauri://localhost",
];

// Global backend process handle
pub(crate) static BACKEND_PROCESS: Mutex<Option<Arc<std::sync::Mutex<std::process::Child>>>> =
    Mutex::new(None);

/// Merge the exact Tauri application origins into a packaged backend's CORS
/// environment without widening it to a wildcard. Config-file origins are
/// still loaded by the backend itself; this only covers origins that are
/// inherent to the native shell.
fn merge_packaged_cors_origins(existing: Option<&str>) -> Result<String, String> {
    let mut origins = Vec::new();
    if let Some(value) = existing {
        for origin in value
            .split(',')
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            if origin == "*" {
                return Err(
                    "Refusing to launch bundled backend with wildcard CORS_ORIGINS".to_string(),
                );
            }
            if !origins.iter().any(|known| known == origin) {
                origins.push(origin.to_string());
            }
        }
    }
    for origin in PACKAGED_TAURI_CORS_ORIGINS {
        if !origins.iter().any(|known| known == origin) {
            origins.push((*origin).to_string());
        }
    }
    Ok(origins.join(","))
}
/// Resolve the bundled backend binary from the app's resource directory.
///
/// The backend ships as a Tauri resource (`bundle.resources` → `backend/`)
/// rather than being embedded in the Rust binary via `include_bytes!`.
/// This decouples Rust compilation from backend builds: most releases
/// swap the backend binary in the resources directory without recompiling
/// the Tauri shell.
///
/// In dev mode (no resource directory), returns None so the launcher
/// owns the backend separately.
fn resolve_bundled_backend(
    app_handle: &tauri::AppHandle,
) -> Result<Option<std::path::PathBuf>, String> {
    // Dev mode: the launch-desktop.ts script sets KORYPHAIOS_PORT before
    // spawning Tauri, meaning the dev backend is already running on that
    // port. Skip the bundled backend entirely to avoid a port conflict.
    // Release builds always own their backend: an inherited KORYPHAIOS_PORT
    // from the user's shell (eval scripts export one) must not silently
    // attach the packaged app to a foreign dev/eval backend.
    if cfg!(debug_assertions) && std::env::var("KORYPHAIOS_PORT").is_ok() {
        println!("[Koryphaios] Dev mode: launcher owns the backend (KORYPHAIOS_PORT set)");
        return Ok(None);
    }

    // Look for `backend/` in the resource directory.
    let backend_dir = app_handle
        .path()
        .resolve("backend", tauri::path::BaseDirectory::Resource)
        .map_err(|e| format!("Failed to resolve backend resource directory: {e}"))?;

    if !backend_dir.exists() {
        // Dev mode: no bundled backend, launcher owns the process. A release
        // build without its payload is a broken install — fail, don't fall
        // into dev-supervisor mode.
        if cfg!(debug_assertions) {
            return Ok(None);
        }
        return Err("Bundled backend resource is missing".to_string());
    }

    // The backend binary is named `koryphaios-backend-{target_triple}{suffix}`.
    // Fall back to any executable in the directory if the exact name isn't found.
    let target = std::env::consts::ARCH;
    let os_suffix = if cfg!(target_os = "windows") {
        ".exe"
    } else {
        ""
    };

    // Try exact target match first (e.g. koryphaios-backend-x86_64-pc-windows-msvc.exe)
    let target_triple = if cfg!(target_os = "windows") {
        format!("{}-pc-windows-msvc", target)
    } else if cfg!(target_os = "macos") {
        format!("{}-apple-darwin", target)
    } else {
        format!("{}-unknown-linux-gnu", target)
    };

    let exact_name = format!("koryphaios-backend-{}{}", target_triple, os_suffix);
    let exact_paths = [
        backend_dir.join(&exact_name),
        backend_dir.join(format!("{exact_name}.gz")),
    ];
    for exact_path in exact_paths {
        if exact_path.is_file() {
            return copy_backend_to_runtime(app_handle, &exact_path);
        }
    }

    // Fall back: look for any koryphaios-backend-* executable in the directory
    if let Ok(entries) = std::fs::read_dir(&backend_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if name.starts_with("koryphaios-backend-") {
                if cfg!(target_os = "windows")
                    && !name.ends_with(".exe")
                    && !name.ends_with(".exe.gz")
                {
                    continue;
                }
                return copy_backend_to_runtime(app_handle, &path);
            }
        }
    }

    // No backend found in resources — dev mode. Release fails closed.
    if cfg!(debug_assertions) {
        Ok(None)
    } else {
        Err("Bundled backend resource is missing".to_string())
    }
}
/// The cached backend's name stamps everything that identifies the payload:
/// app version, resource id, build hash, and the resource's own size + mtime.
/// A rebuilt package therefore always yields a new executable path, which
/// changes the service manifest — and a changed manifest restarts the running
/// service on every OS (launchd bootout/bootstrap, systemctl restart, schtasks
/// /End+/Create). Without the stamp, `ensure_running` saw an unchanged spec
/// and left the previous build's backend serving.
fn runtime_backend_name(
    version: &str,
    backend_id: &str,
    bundle_hash: &str,
    source_size: u64,
    source_mtime_nanos: u128,
    suffix: &str,
) -> String {
    format!(
        "koryphaios-service-{version}-{backend_id}-{bundle_hash}-{source_size:x}{source_mtime_nanos:x}{suffix}"
    )
}

/// Copy the backend binary from the resource directory to the data/runtime
/// directory with executable permissions. This avoids permission issues on
/// macOS where the .app bundle's Resources directory may be read-only after
/// signing, and ensures a consistent executable path across platforms.
fn copy_backend_to_runtime(
    app_handle: &tauri::AppHandle,
    source: &std::path::Path,
) -> Result<Option<std::path::PathBuf>, String> {
    let runtime_dir = app_handle
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data directory: {e}"))?
        .join("runtime");
    std::fs::create_dir_all(&runtime_dir)
        .map_err(|e| format!("Failed to create backend runtime directory: {e}"))?;

    const MAX_BACKEND_BYTES: u64 = 512 * 1024 * 1024;
    let source_metadata =
        std::fs::metadata(source).map_err(|e| format!("Failed to inspect bundled backend: {e}"))?;
    let source_size = source_metadata.len();
    let source_mtime_nanos = source_metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();

    let destination = runtime_dir.join(runtime_backend_name(
        env!("CARGO_PKG_VERSION"),
        EMBEDDED_BACKEND_ID,
        EMBEDDED_BUNDLE_HASH,
        source_size,
        source_mtime_nanos,
        if cfg!(target_os = "windows") {
            ".exe"
        } else {
            ""
        },
    ));

    // The name carries the resource's identity, so presence is the whole check.
    if !destination.is_file() {
        let temporary = destination.with_extension("new");
        if let Err(error) = copy_backend_resource(source, &temporary, MAX_BACKEND_BYTES) {
            let _ = std::fs::remove_file(&temporary);
            return Err(error);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&temporary, std::fs::Permissions::from_mode(0o700))
                .map_err(|e| format!("Failed to make backend executable: {e}"))?;
        }
        std::fs::rename(&temporary, &destination)
            .map_err(|e| format!("Failed to activate backend: {e}"))?;
    }
    Ok(Some(destination))
}

/// Materialize a bundled backend resource while keeping the resource opaque
/// to ELF scanners. Both raw and gzip resources are streamed through the same
/// hard ceiling so a corrupted or hostile bundle cannot exhaust memory/disk.
fn copy_backend_resource(
    source: &std::path::Path,
    destination: &std::path::Path,
    max_bytes: u64,
) -> Result<u64, String> {
    let input =
        std::fs::File::open(source).map_err(|e| format!("Failed to open bundled backend: {e}"))?;
    let source_is_compressed = source.extension().and_then(|ext| ext.to_str()) == Some("gz");
    let reader: Box<dyn Read> = if source_is_compressed {
        Box::new(flate2::read::GzDecoder::new(input))
    } else {
        Box::new(input)
    };
    let mut limited = reader.take(max_bytes.saturating_add(1));
    let mut output = std::fs::File::create(destination)
        .map_err(|e| format!("Failed to stage bundled backend: {e}"))?;
    let bytes = std::io::copy(&mut limited, &mut output)
        .map_err(|e| format!("Failed to materialize bundled backend: {e}"))?;
    if bytes == 0 || bytes > max_bytes {
        return Err(format!(
            "Bundled backend decompressed size {bytes} is outside the safe limit"
        ));
    }
    Ok(bytes)
}
// ─── Supervisor events (consumed by the frontend backend-health sentinel) ────
// These give the UI a sub-second signal alongside its own /api/health polling.
// `backend://down` flips the frontend to its halted "Backend unavailable"
// overlay; `backend://ready` triggers an immediate health re-check that, if
// healthy + contract-matched, lifts the overlay.

#[derive(serde::Serialize, Clone)]
struct BackendDownEvent {
    reason: &'static str,
    pid: Option<u32>,
    message: String,
}

#[derive(serde::Serialize, Clone)]
struct BackendReadyEvent {
    pid: Option<u32>,
    host: String,
    port: u16,
}

/// Emitted while a not-yet-listening backend reports startup progress through
/// `.startup-status.json` — the frontend renders this as "starting", not
/// "down". Serialized as { phase, detail, elapsedMs }.
#[derive(serde::Serialize, Clone)]
struct BackendStartingEvent {
    phase: String,
    detail: Option<String>,
    #[serde(rename = "elapsedMs")]
    elapsed_ms: u64,
}

/// What the backend's startup marker tells the readiness wait this iteration.
#[derive(Debug, PartialEq)]
pub(crate) enum StartupWait {
    /// A live backend is mid-boot: keep polling and reset the no-signal clock.
    KeepWaiting {
        phase: String,
        detail: Option<String>,
    },
    /// The backend recorded a startup failure: fail fast with its detail.
    Failed(String),
    /// The marker says nothing actionable — health polling decides the outcome
    /// against the ordinary no-signal deadline.
    NoSignal,
}

/// Decide what `.startup-status.json` means for the readiness wait.
/// `pid_alive` is `process_alive(status.pid)`; `launched_at_ms` is the epoch-ms
/// moment this wait began, so a marker written before it belongs to a previous
/// process instance. A stale marker still counts when its pid is alive: a
/// phase that writes nothing for minutes (a long VACUUM) looks stale while the
/// process is very much at work.
pub(crate) fn classify_startup(
    status: Option<&crate::config::StartupStatus>,
    pid_alive: bool,
    launched_at_ms: u64,
) -> StartupWait {
    let Some(status) = status else {
        return StartupWait::NoSignal;
    };
    let stale = status.updated_at.saturating_add(5_000) < launched_at_ms;
    if status.phase == "failed" && (pid_alive || !stale) {
        return StartupWait::Failed(
            status
                .detail
                .clone()
                .unwrap_or_else(|| "Backend reported a startup failure".to_string()),
        );
    }
    // `ready` means the port is bound or binding — the health probe decides.
    // A dead pid means the marker's writer is gone; either way the marker is
    // not a reason to keep waiting.
    if status.ready || !pid_alive {
        return StartupWait::NoSignal;
    }
    StartupWait::KeepWaiting {
        phase: status.phase.clone(),
        detail: status.detail.clone(),
    }
}

pub(crate) fn emit_backend_down(
    app: &tauri::AppHandle,
    reason: &'static str,
    message: String,
    pid: Option<u32>,
) {
    let _ = app.emit(
        "backend://down",
        BackendDownEvent {
            reason,
            pid,
            message,
        },
    );
}

pub(crate) fn emit_backend_ready(app: &tauri::AppHandle, pid: Option<u32>, host: String, port: u16) {
    let _ = app.emit("backend://ready", BackendReadyEvent { pid, host, port });
}

fn validate_log_file_name(name: &str) -> std::io::Result<()> {
    let mut components = std::path::Path::new(name).components();
    match (components.next(), components.next()) {
        (Some(std::path::Component::Normal(_)), None) => Ok(()),
        _ => Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "backend log names must be a single path component",
        )),
    }
}

/// Open the backend's append-only logs without allowing either filename to
/// escape (or symlink out of) the private log directory. Existing logs are
/// retained and their permissions are healed on every launch.
#[cfg(unix)]
pub(crate) fn open_private_backend_logs(
    log_dir: &std::path::Path,
    stdout_name: &str,
    stderr_name: &str,
) -> std::io::Result<(std::fs::File, std::fs::File)> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

    validate_log_file_name(stdout_name)?;
    validate_log_file_name(stderr_name)?;

    let mut directory_builder = std::fs::DirBuilder::new();
    directory_builder.recursive(true).mode(0o700);
    directory_builder.create(log_dir)?;

    let directory_path = CString::new(log_dir.as_os_str().as_bytes()).map_err(|_| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "backend log directory contains a NUL byte",
        )
    })?;
    // Keep a descriptor for the verified directory while opening both files.
    // O_NOFOLLOW rejects a final `logs` symlink, and openat below remains bound
    // to this exact directory even if its pathname is concurrently replaced.
    let directory_fd = unsafe {
        libc::open(
            directory_path.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
        )
    };
    if directory_fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: a successful libc::open returned an owned descriptor.
    let directory = unsafe { std::fs::File::from_raw_fd(directory_fd) };
    if !directory.metadata()?.is_dir() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "backend log path is not a directory",
        ));
    }
    directory.set_permissions(std::fs::Permissions::from_mode(0o700))?;

    let open_log = |name: &str| -> std::io::Result<std::fs::File> {
        let name = CString::new(name).map_err(|_| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "backend log name contains a NUL byte",
            )
        })?;
        let file_fd = unsafe {
            libc::openat(
                directory.as_raw_fd(),
                name.as_ptr(),
                libc::O_WRONLY
                    | libc::O_CREAT
                    | libc::O_APPEND
                    | libc::O_CLOEXEC
                    | libc::O_NOFOLLOW
                    | libc::O_NONBLOCK,
                0o600,
            )
        };
        if file_fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: a successful libc::openat returned an owned descriptor.
        let file = unsafe { std::fs::File::from_raw_fd(file_fd) };
        if !file.metadata()?.is_file() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "backend log path is not a regular file",
            ));
        }
        if file.metadata()?.len() > MAX_BACKEND_LOG_BYTES {
            file.set_len(0)?;
        }
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        Ok(file)
    };

    Ok((open_log(stdout_name)?, open_log(stderr_name)?))
}

#[cfg(not(unix))]
pub(crate) fn open_private_backend_logs(
    log_dir: &std::path::Path,
    stdout_name: &str,
    stderr_name: &str,
) -> std::io::Result<(std::fs::File, std::fs::File)> {
    validate_log_file_name(stdout_name)?;
    validate_log_file_name(stderr_name)?;
    std::fs::create_dir_all(log_dir)?;

    let metadata = std::fs::symlink_metadata(log_dir)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "backend log path is not a real directory",
        ));
    }

    let open_log = |name: &str| -> std::io::Result<std::fs::File> {
        let path = log_dir.join(name);
        if let Ok(metadata) = std::fs::symlink_metadata(&path) {
            if metadata.file_type().is_symlink() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "backend log path is a symlink",
                ));
            }
        }
        let file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)?;
        if !file.metadata()?.is_file() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "backend log path is not a regular file",
            ));
        }
        if file.metadata()?.len() > MAX_BACKEND_LOG_BYTES {
            file.set_len(0)?;
        }
        Ok(file)
    };

    Ok((open_log(stdout_name)?, open_log(stderr_name)?))
}
/// Why `start_bundled_backend` failed. `MissingResource` is a broken install —
/// a release without its backend payload is not a functioning app, so it stays
/// fatal. `Service` is a service-manager failure on an intact payload: the app
/// keeps running and the overlay reports the backend as down.
#[derive(Debug)]
pub(crate) enum BundledBackendError {
    MissingResource(String),
    Service(String),
}

impl std::fmt::Display for BundledBackendError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::MissingResource(message) | Self::Service(message) => {
                f.write_str(message)
            }
        }
    }
}

impl std::error::Error for BundledBackendError {}

/// The service-start outcome plus the frontend payload identity the shell
/// validated before allowing the backend to start. Dev mode has no packaged
/// frontend contract and therefore carries no expected hash.
#[derive(Debug, Clone)]
pub(crate) struct BundledBackendStart {
    pub(crate) owned: bool,
    pub(crate) frontend_bundle_hash: Option<String>,
}

/// Read the machine-readable identity of the frontend resource. A production
/// shell must not launch application JavaScript merely to discover whether it
/// is allowed to run; missing, malformed, or explicitly `dev` metadata is a
/// broken packaged payload, not a fallback to permissive mode.
fn bundled_frontend_bundle_hash(app_handle: &tauri::AppHandle) -> Result<String, String> {
    let frontend_dir = app_handle
        .path()
        .resolve("frontend", tauri::path::BaseDirectory::Resource)
        .map_err(|e| format!("Failed to resolve frontend resource directory: {e}"))?;
    let manifest_path = frontend_dir.join("kory-bundle.json");
    let raw = std::fs::read_to_string(&manifest_path).map_err(|e| {
        format!(
            "Bundled frontend compatibility manifest is missing or unreadable ({}): {e}",
            manifest_path.display()
        )
    })?;
    parse_frontend_bundle_hash(&raw)
}

fn parse_frontend_bundle_hash(raw: &str) -> Result<String, String> {
    let manifest: serde_json::Value = serde_json::from_str(raw)
        .map_err(|e| format!("Bundled frontend compatibility manifest is invalid JSON: {e}"))?;
    if manifest.get("schemaVersion").and_then(|v| v.as_u64()) != Some(1)
        || manifest.get("kind").and_then(|v| v.as_str()) != Some("koryphaios-frontend-bundle")
    {
        return Err("Bundled frontend compatibility manifest has an unsupported schema".into());
    }
    let hash = manifest
        .get("bundleHash")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("");
    if hash.is_empty() || hash == "dev" {
        return Err(
            "Bundled frontend compatibility manifest does not pin a production bundle hash".into(),
        );
    }
    Ok(hash.to_string())
}

/// Register and start the backend in the signed-in user's login manager.
/// Returns `owned: false` only when the development launcher owns the backend.
pub(crate) fn start_bundled_backend(
    app_handle: &tauri::AppHandle,
) -> Result<BundledBackendStart, BundledBackendError> {
    let backend_path = match resolve_bundled_backend(app_handle)
        .map_err(BundledBackendError::MissingResource)?
    {
        Some(path) => path,
        None => {
            println!("[Koryphaios] Dev mode: launcher owns the backend");
            return Ok(BundledBackendStart {
                owned: false,
                frontend_bundle_hash: None,
            });
        }
    };

    let frontend_bundle_hash =
        bundled_frontend_bundle_hash(app_handle).map_err(BundledBackendError::MissingResource)?;

    println!("[Koryphaios] Starting background login service");
    start_backend_login_service(app_handle, &backend_path, &frontend_bundle_hash)
        .map_err(BundledBackendError::Service)?;
    Ok(BundledBackendStart {
        owned: true,
        frontend_bundle_hash: Some(frontend_bundle_hash),
    })
}

fn start_backend_login_service(
    app_handle: &tauri::AppHandle,
    backend_path: &std::path::Path,
    frontend_bundle_hash: &str,
) -> Result<bool, String> {
    let mut cmd = std::process::Command::new(backend_path);
    // NEVER pipe without a reader: the backend logs heavily and a full 64KB
    // pipe buffer blocks its writes — the whole backend freezes mid-session.
    // Log to files in the data dir instead (also gives users a crash log).
    let data_dir = app_handle
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?;
    crate::config::set_backend_data_dir(data_dir.clone());
    let logs = data_dir.join("logs");
    // Precreate and validate the files before the OS manager opens them.
    let _ = open_private_backend_logs(&logs, "backend.log", "backend.err.log")
        .map_err(|error| format!("Cannot prepare private service logs: {error}"))?;

    // Set environment variables for the backend
    let config = AppConfig::get();
    cmd.env("KORYPHAIOS_PORT", config.server.port.to_string());
    cmd.env("KORYPHAIOS_HOST", &config.server.host);
    cmd.env("NODE_ENV", "production");
    let packaged_cors_origins =
        merge_packaged_cors_origins(std::env::var("CORS_ORIGINS").ok().as_deref())?;
    cmd.env("CORS_ORIGINS", packaged_cors_origins);

    // Collaboration relay config. RELAY_URL is baked into the backend at build
    // time (so shipped clients can join out of the box), but the host secret and
    // TURN creds are runtime-only — forward them from this process's environment
    // when present so a host can enable hosting from an installed build without
    // editing files. Never logged.
    for key in [
        "RELAY_URL",
        "RELAY_HOST_SECRET",
        "TURN_URL",
        "TURN_USERNAME",
        "TURN_CREDENTIAL",
    ] {
        if let Ok(val) = std::env::var(key) {
            if !val.is_empty() {
                cmd.env(key, val);
            }
        }
    }

    // Pin the frontend payload's validated manifest hash. Rebuilt backends
    // also carry their own compiled-in hash, which takes precedence inside the
    // backend; this env var keeps older/unstamped binary shapes honest and
    // gives the runtime service one explicit contract value.
    cmd.env("KORYPHAIOS_FRONTEND_BUNDLE_HASH", frontend_bundle_hash);

    // Set data directory — also the service's cwd so relative paths (SQLite
    // dbs, koryphaios.json) never land in whatever dir launched the AppImage.
    std::fs::create_dir_all(&data_dir).map_err(|e| e.to_string())?;
    cmd.env("KORYPHAIOS_DATA_DIR", &data_dir);
    cmd.current_dir(&data_dir);

    // Authored skill resources are distinct from writable state. Never inherit
    // a launch-shell location or fall back to the data directory's skills-v1.
    // Linux AppImage mounts disappear with the GUI; its background backend
    // needs the exact versioned resource generation preserved in runtime/.
    let skill_resources = app_handle
        .path()
        .resolve("skills-v1", tauri::path::BaseDirectory::Resource)
        .map_err(|_| "Packaged authored skill resource directory is unavailable".to_string())?;
    let skill_pack = prepare_bundled_skill_pack(
        &skill_resources,
        &data_dir.join("runtime"),
        cfg!(target_os = "linux"),
    )?;
    cmd.env("KORYPHAIOS_BUNDLED_SKILLS_ROOT", skill_pack);

    // AppImage resource mounts disappear when the GUI exits. Materialize the
    // frontend alongside the cached backend so the service can serve it later.
    // The directory name carries the resource's identity (index.html size +
    // mtime) for the same reason the backend executable does: a new build
    // must never keep serving the previous generation's frontend.
    let mut current_frontend: Option<std::path::PathBuf> = None;
    if let Ok(frontend_dir) = app_handle
        .path()
        .resolve("frontend", tauri::path::BaseDirectory::Resource)
    {
        if frontend_dir.exists() {
            let frontend_stamp = std::fs::metadata(frontend_dir.join("index.html"))
                .ok()
                .map(|meta| {
                    let nanos = meta
                        .modified()
                        .ok()
                        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|duration| duration.as_nanos())
                        .unwrap_or_default();
                    format!("{:x}{:x}", meta.len(), nanos)
                })
                .unwrap_or_default();
            let persistent_frontend = data_dir.join("runtime").join(format!(
                "frontend-{}-{}-{}",
                env!("CARGO_PKG_VERSION"),
                frontend_bundle_hash,
                frontend_stamp
            ));
            if !persistent_frontend.is_dir() {
                let staging =
                    persistent_frontend.with_extension(format!("{}.new", std::process::id()));
                copy_frontend_tree(&frontend_dir, &staging)?;
                std::fs::rename(&staging, &persistent_frontend).map_err(|e| e.to_string())?;
            }
            cmd.env("KORYPHAIOS_FRONTEND_DIST", &persistent_frontend);
            current_frontend = Some(persistent_frontend);
        }
    }

    let mut environment = cmd
        .get_envs()
        .filter_map(|(key, value)| {
            value.map(|value| {
                (
                    key.to_string_lossy().into_owned(),
                    value.to_string_lossy().into_owned(),
                )
            })
        })
        .collect::<std::collections::BTreeMap<_, _>>();
    // Login managers do not inherit the GUI's environment. Retain discovery
    // paths so already-configured native CLI providers keep resolving.
    for key in [
        "HOME",
        "SHELL",
        "USER",
        "LOGNAME",
        "LANG",
        "LC_CTYPE",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
    ] {
        if let Ok(value) = std::env::var(key) {
            environment.insert(key.to_string(), value);
        }
    }
    // PATH comes from the login shell so the manifest — and the service it
    // launches — is identical whether the app was opened from the Dock or a
    // terminal; a manifest that flips with launch context would restart the
    // service and kill in-flight turns.
    if let Some(path) = background_service::service_path() {
        environment.insert("PATH".to_string(), path);
    }
    background_service::ensure_running(&background_service::ServiceSpec {
        executable: backend_path.to_path_buf(),
        working_directory: data_dir.clone(),
        environment,
        stdout: logs.join("backend.log"),
        stderr: logs.join("backend.err.log"),
    })?;
    // Stamped payload names leave a generation behind on every update. Drop
    // the stale copies once the new service is registered.
    cleanup_runtime_dir(
        &data_dir.join("runtime"),
        backend_path,
        current_frontend.as_deref(),
    );
    Ok(true)
}

/// Decide which entries of the backend runtime directory are stale: every
/// `koryphaios-service-*` payload and `frontend-*` tree except the ones this
/// launch materialized, plus interrupted `*.new` staging files and `*.source`
/// sidecars from the pre-stamp naming scheme.
fn stale_runtime_entry_names<I>(
    names: I,
    keep: &std::collections::HashSet<String>,
) -> Vec<String>
where
    I: IntoIterator<Item = String>,
{
    names
        .into_iter()
        .filter(|name| {
            !keep.contains(name)
                && (name.starts_with("koryphaios-service-")
                    || name.starts_with("frontend-")
                    || name.ends_with(".new")
                    || name.ends_with(".source"))
        })
        .collect()
}

/// Best-effort removal of stale payload generations from the runtime cache.
/// A still-running previous backend may be file-locked (Windows), so any
/// failure simply leaves the entry for the next cleanup.
fn cleanup_runtime_dir(
    runtime_dir: &std::path::Path,
    backend_path: &std::path::Path,
    frontend_dir: Option<&std::path::Path>,
) {
    let mut keep = std::collections::HashSet::new();
    if let Some(name) = backend_path.file_name().and_then(|n| n.to_str()) {
        keep.insert(name.to_string());
    }
    if let Some(name) = frontend_dir
        .and_then(|dir| dir.file_name())
        .and_then(|n| n.to_str())
    {
        keep.insert(name.to_string());
    }
    let Ok(entries) = std::fs::read_dir(runtime_dir) else {
        return;
    };
    let names = entries
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok());
    for name in stale_runtime_entry_names(names, &keep) {
        let path = runtime_dir.join(&name);
        if path.is_dir() {
            let _ = std::fs::remove_dir_all(&path);
        } else {
            let _ = std::fs::remove_file(&path);
        }
    }
}

const SKILL_PACK_MANIFEST: &str = "kory-skill-pack.json";
const MAX_SKILL_PACK_FILE: u64 = 2 * 1024 * 1024;
const MAX_SKILL_PACK_TOTAL: u64 = 32 * 1024 * 1024;
const MAX_SKILL_PACK_FILES: usize = 8192;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SkillPackManifest {
    schema_version: u32,
    pack_id: String,
    packages: Vec<serde_json::Value>,
    files: Vec<SkillPackFile>,
}

#[derive(serde::Deserialize)]
struct SkillPackFile {
    path: String,
    size: u64,
}

fn safe_skill_pack_part(value: &str) -> bool {
    !value.is_empty()
        && value != "."
        && value != ".."
        && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
}

fn skill_pack_resource_path(path: &str) -> bool {
    if path.len() > 512 { return false; }
    let parts: Vec<&str> = path.split('/').collect();
    if parts.len() < 2 || parts.len() > 8 || parts.iter().any(|part| !safe_skill_pack_part(part)) {
        return false;
    }
    let name = parts[0];
    if name.len() > 64 || !name.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        || name.starts_with('-') || name.ends_with('-') {
        return false;
    }
    if parts.len() == 2 {
        matches!(parts[1], "SKILL.md" | "kory.json")
    } else {
        matches!(parts[1], "references" | "scripts" | "assets" | "evals")
    }
}

fn skill_pack_regular_file(metadata: &std::fs::Metadata) -> bool {
    if !metadata.file_type().is_file() || metadata.file_type().is_symlink() { return false; }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.nlink() != 1 { return false; }
    }
    true
}

fn skill_pack_file(root: &std::path::Path, spelling: &str, bound: u64) -> Result<Vec<u8>, String> {
    let parts: Vec<&str> = spelling.split('/').collect();
    if parts.is_empty() || parts.iter().any(|part| !safe_skill_pack_part(part)) {
        return Err("Invalid packaged skill resource path".into());
    }
    let mut path = root.to_path_buf();
    for (index, part) in parts.iter().enumerate() {
        path.push(part);
        let metadata = std::fs::symlink_metadata(&path)
            .map_err(|_| "Packaged skill resource missing".to_string())?;
        if index + 1 == parts.len() {
            if !skill_pack_regular_file(&metadata) || metadata.len() > bound {
                return Err("Packaged skill resource is not a bounded regular file".into());
            }
        } else if !metadata.file_type().is_dir() || metadata.file_type().is_symlink() {
            return Err("Packaged skill resource traverses a nonregular directory".into());
        }
    }
    let expected=std::fs::symlink_metadata(&path).map_err(|_| "Packaged skill resource unreadable".to_string())?;
    if std::fs::canonicalize(&path).map_err(|error| error.to_string())?!=path || !skill_pack_regular_file(&expected) || expected.len()>bound {return Err("Packaged skill resource path changed".into());}
    let mut options=std::fs::OpenOptions::new(); options.read(true);
    #[cfg(unix)] { use std::os::unix::fs::OpenOptionsExt; options.custom_flags(libc::O_NOFOLLOW); }
    let mut file=options.open(&path).map_err(|_| "Packaged skill resource unreadable".to_string())?;
    let opened=file.metadata().map_err(|error| error.to_string())?;
    if !skill_pack_regular_file(&opened)||opened.len()!=expected.len(){return Err("Packaged skill resource changed".into());}
    #[cfg(unix)] { use std::os::unix::fs::MetadataExt; if opened.dev()!=expected.dev()||opened.ino()!=expected.ino(){return Err("Packaged skill resource changed".into());} }
    let mut bytes=Vec::new();
    (&mut file).take(bound+1).read_to_end(&mut bytes).map_err(|_| "Packaged skill resource unreadable".to_string())?;
    let after=file.metadata().map_err(|error| error.to_string())?;
    if bytes.len() as u64!=opened.len()||!skill_pack_regular_file(&after)||after.len()!=opened.len()||after.modified().ok()!=opened.modified().ok()||std::fs::canonicalize(&path).map_err(|error| error.to_string())?!=path {return Err("Packaged skill resource changed while reading".into());}
    Ok(bytes)
}

fn skill_pack_manifest(root: &std::path::Path) -> Result<(SkillPackManifest, Vec<u8>), String> {
    let bytes = skill_pack_file(root, SKILL_PACK_MANIFEST, MAX_SKILL_PACK_FILE)?;
    let manifest: SkillPackManifest = serde_json::from_slice(&bytes)
        .map_err(|_| "Packaged authored skill manifest is invalid".to_string())?;
    if manifest.schema_version != 1 || manifest.pack_id.len() != 64 ||
       !manifest.pack_id.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)) ||
       manifest.packages.is_empty() || manifest.packages.len() > 512 ||
       manifest.files.len() < manifest.packages.len() * 2 || manifest.files.len() > MAX_SKILL_PACK_FILES {
        return Err("Packaged authored skill manifest identity or bounds are invalid".into());
    }
    let mut seen = std::collections::HashSet::new();
    let mut total = 0u64;
    for file in &manifest.files {
        if !skill_pack_resource_path(&file.path) || file.size > MAX_SKILL_PACK_FILE ||
            !seen.insert(file.path.to_ascii_lowercase()) {
            return Err("Packaged authored skill manifest contains an invalid resource".into());
        }
        total = total.checked_add(file.size).ok_or("Packaged skill resource size overflow")?;
        if total > MAX_SKILL_PACK_TOTAL { return Err("Packaged skill resources exceed total bound".into()); }
    }
    Ok((manifest, bytes))
}

fn verify_skill_pack_tree(root: &std::path::Path, manifest: &SkillPackManifest) -> Result<(), String> {
    let mut files = std::collections::HashMap::new();
    let mut dirs = std::collections::HashSet::new();
    for file in &manifest.files {
        files.insert(file.path.clone(), file.size);
        let parts: Vec<&str> = file.path.split('/').collect();
        for index in 1..parts.len() { dirs.insert(parts[..index].join("/")); }
    }
    fn walk(
        root: &std::path::Path, prefix: &str,
        files: &mut std::collections::HashMap<String,u64>,
        dirs: &mut std::collections::HashSet<String>,
        count: &mut usize,
    ) -> Result<(),String> {
        for entry in std::fs::read_dir(root).map_err(|_| "Packaged skill tree unreadable".to_string())? {
            let entry = entry.map_err(|_| "Packaged skill tree unreadable".to_string())?;
            *count += 1;
            let name=entry.file_name().into_string().map_err(|_| "Invalid packaged skill name".to_string())?;
            if *count > MAX_SKILL_PACK_FILES*2 || !safe_skill_pack_part(&name) {
                return Err("Packaged skill tree is outside its manifest bounds".into());
            }
            let spelling=if prefix.is_empty(){name.clone()}else{format!("{}/{}",prefix,name)};
            let meta=std::fs::symlink_metadata(entry.path()).map_err(|_| "Packaged skill entry unreadable".to_string())?;
            if meta.file_type().is_dir() && !meta.file_type().is_symlink() {
                if !dirs.remove(&spelling) { return Err("Unexpected packaged skill directory".into()); }
                walk(&entry.path(),&spelling,files,dirs,count)?;
            } else if skill_pack_regular_file(&meta) {
                if spelling==SKILL_PACK_MANIFEST { continue; }
                if files.remove(&spelling)!=Some(meta.len()) { return Err("Unexpected packaged skill file or size".into()); }
            } else { return Err("Packaged skill tree contains a link or nonregular file".into()); }
        }
        Ok(())
    }
    let mut count=0usize;
    walk(root,"",&mut files,&mut dirs,&mut count)?;
    if !files.is_empty()||!dirs.is_empty() { return Err("Packaged skill tree is incomplete".into()); }
    Ok(())
}

fn write_skill_pack_file(path: &std::path::Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(path)
        .map_err(|error| error.to_string())?;
    file.write_all(bytes).map_err(|error| error.to_string())?;
    file.sync_all().map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o444))
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// macOS/Windows stage the immutable bundle resource location directly.
/// AppImage needs a bounded persistent generation. The manifest's pack id
/// only selects a managed directory here; it is NOT a trust decision. The
/// compiled backend verifies the expected embedded manifest digest and every
/// exact resource before skill seeding. No writable CWD/source fallback.
fn prepare_bundled_skill_pack(
    source: &std::path::Path, runtime: &std::path::Path, persistent: bool,
) -> Result<std::path::PathBuf, String> {
    let source_parent=source.parent().ok_or("Packaged skill resource has no parent")?;
    let source_parent_info=std::fs::symlink_metadata(source_parent).map_err(|error| error.to_string())?;
    if !source_parent_info.is_dir()||source_parent_info.file_type().is_symlink(){return Err("Packaged skill resource base is not regular".into());}
    let source_info = std::fs::symlink_metadata(source)
        .map_err(|_| "Packaged authored skill resources are missing".to_string())?;
    if !source_info.file_type().is_dir() || source_info.file_type().is_symlink() {
        return Err("Packaged authored skill resource root is not a regular directory".into());
    }
    let root = std::fs::canonicalize(source).map_err(|error| error.to_string())?;
    let (manifest, manifest_bytes) = skill_pack_manifest(&root)?;
    verify_skill_pack_tree(&root,&manifest)?;
    if !persistent { return Ok(root); }

    // Only the pre-existing app-managed runtime directory is writable.
    let parent=runtime.parent().ok_or("Packaged skill runtime has no parent")?;
    let parent_info=std::fs::symlink_metadata(parent).map_err(|error| error.to_string())?;
    if !parent_info.is_dir()||parent_info.file_type().is_symlink(){return Err("Packaged skill runtime base is not regular".into());}
    let parent=std::fs::canonicalize(parent).map_err(|error| error.to_string())?;
    let runtime=parent.join(runtime.file_name().ok_or("Packaged skill runtime name is missing")?);
    match std::fs::symlink_metadata(&runtime){
      Ok(info) if info.is_dir()&&!info.file_type().is_symlink()=>{},
      Err(error) if error.kind()==std::io::ErrorKind::NotFound=>std::fs::create_dir(&runtime).map_err(|error| error.to_string())?,
      _=>return Err("Packaged skill runtime directory is not regular".into()),
    };
    let info = std::fs::symlink_metadata(&runtime).map_err(|error| error.to_string())?;
    if !info.file_type().is_dir() || info.file_type().is_symlink() {
        return Err("Packaged skill runtime directory is not regular".into());
    }
    let runtime = std::fs::canonicalize(runtime).map_err(|error| error.to_string())?;
    let cached = runtime.join(format!("bundled-skills-{}", manifest.pack_id));
    match std::fs::symlink_metadata(&cached) {
        Ok(metadata) => {
            if !metadata.file_type().is_dir() || metadata.file_type().is_symlink() ||
                skill_pack_file(&cached, SKILL_PACK_MANIFEST, MAX_SKILL_PACK_FILE)? != manifest_bytes {
                return Err("Existing packaged skill generation has an unexpected identity".into());
            }
            // Match the actual package resource tree, not merely an old cache
            // with the same stamp. The backend then verifies its compiled pin.
            verify_skill_pack_tree(&cached,&manifest)?;
            for file in &manifest.files {
                if skill_pack_file(&root,&file.path,file.size)? != skill_pack_file(&cached,&file.path,file.size)? {
                    return Err("Packaged skill generation differs from the supplied resource".into());
                }
            }
            return std::fs::canonicalize(cached).map_err(|error| error.to_string());
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.to_string()),
    };
    let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map_err(|error| error.to_string())?.as_nanos();
    let staging = runtime.join(format!(".bundled-skills-{}-{}-{}.new", manifest.pack_id, std::process::id(), nonce));
    std::fs::create_dir(&staging).map_err(|error| error.to_string())?;
    let copied = (|| -> Result<(),String> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&staging,std::fs::Permissions::from_mode(0o700))
                .map_err(|error| error.to_string())?;
        }
        // Copy only this manifest's exact bounded resource paths, never the
        // whole source/data tree. The backend performs digest/tree validation.
        for file in &manifest.files {
            let bytes = skill_pack_file(&root, &file.path, file.size)?;
            if bytes.len() as u64 != file.size {
                return Err("Packaged skill resource size differs".into());
            }
            let destination = staging.join(&file.path);
            std::fs::create_dir_all(destination.parent().ok_or("Invalid skill pack destination")?)
                .map_err(|error| error.to_string())?;
            write_skill_pack_file(&destination,&bytes)?;
        }
        write_skill_pack_file(&staging.join(SKILL_PACK_MANIFEST),&manifest_bytes)?;
        verify_skill_pack_tree(&staging,&manifest)?;
        if std::fs::symlink_metadata(&cached).is_ok() {
            return Err("Packaged skill generation appeared during staging; retry safely".into());
        }
        std::fs::rename(&staging,&cached).map_err(|error| error.to_string())?;
        Ok(())
    })();
    if copied.is_err() { let _=std::fs::remove_dir_all(&staging); }
    copied?;
    std::fs::canonicalize(cached).map_err(|error| error.to_string())
}

fn copy_frontend_tree(
    source: &std::path::Path,
    destination: &std::path::Path,
) -> Result<(), String> {
    std::fs::create_dir_all(destination).map_err(|e| e.to_string())?;
    for entry in std::fs::read_dir(source).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let target = destination.join(entry.file_name());
        let kind = entry.file_type().map_err(|e| e.to_string())?;
        if kind.is_dir() {
            copy_frontend_tree(&entry.path(), &target)?;
        } else if kind.is_file() {
            std::fs::copy(entry.path(), target).map_err(|e| e.to_string())?;
        } else {
            return Err("Bundled frontend contains a non-regular resource".into());
        }
    }
    Ok(())
}
/// Does a health response prove that the live backend is the exact coherent
/// payload paired with this frontend? The shell requires both the hash itself
/// and the backend's enforcement bit. A stale backend that omits the compat
/// block — or an unpinned backend that merely happens to answer health — is
/// not compatible with a production frontend.
pub(crate) fn backend_health_matches_frontend(body: &serde_json::Value, expected_hash: &str) -> bool {
    let compat = body.get("data").and_then(|data| data.get("compat"));
    compat
        .and_then(|value| value.get("bundleHash"))
        .and_then(|value| value.as_str())
        == Some(expected_hash)
        && compat
            .and_then(|value| value.get("bundleHashEnforced"))
            .and_then(|value| value.as_bool())
            == Some(true)
}
/// Wait for backend to be ready by polling health endpoint.
///
/// The backend may bind to a different port than `port` if the requested
/// port was already in use (EADDRINUSE fallback). In that case it writes
/// the actual port to `.koryphaios/.active-port.json`. We check that file
/// on every poll iteration and switch to the discovered port if it differs.
pub(crate) async fn wait_for_backend_ready(
    host: &str,
    port: u16,
    max_wait_ms: u64,
    expected_pid: Option<u32>,
    process: Option<Arc<std::sync::Mutex<std::process::Child>>>,
    expected_bundle_hash: Option<String>,
    app: Option<&tauri::AppHandle>,
) -> Result<u16, String> {
    let start = std::time::Instant::now();
    // `max_wait_ms` bounds silence, not startup: a live backend reporting
    // phases through .startup-status.json resets the no-signal clock each
    // poll, so a slow one-time migration or VACUUM reads as progress rather
    // than a dead process. The absolute ceiling still bounds a stuck marker.
    const ABSOLUTE_MAX_WAIT_MS: u64 = 30 * 60 * 1000;
    let mut no_signal_since = std::time::Instant::now();
    let launched_at_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let mut last_reported: Option<(String, Option<String>)> = None;
    let mut last_report_at = std::time::Instant::now()
        .checked_sub(std::time::Duration::from_secs(5))
        .unwrap_or_else(std::time::Instant::now);
    let mut current_port = port;
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(2))
        .timeout(std::time::Duration::from_secs(3))
        .build()
        .map_err(|e| format!("Failed to create backend health client: {e}"))?;

    loop {
        if (start.elapsed().as_millis() as u64) >= ABSOLUTE_MAX_WAIT_MS {
            return Err(format!(
                "Backend failed to become ready within {}ms absolute ceiling (last port: {})",
                ABSOLUTE_MAX_WAIT_MS, current_port
            ));
        }
        if (no_signal_since.elapsed().as_millis() as u64) >= max_wait_ms {
            return Err(format!(
                "Backend failed to become ready within {}ms (last port: {})",
                max_wait_ms, current_port
            ));
        }
        if let Some(process) = &process {
            if let Ok(mut child) = process.lock() {
                if let Ok(Some(status)) = child.try_wait() {
                    return Err(format!(
                        "Bundled backend exited before becoming ready ({status})"
                    ));
                }
            }
        }

        // The backend writes .startup-status.json while it boots but before it
        // can answer /api/health. A live pid plus a progress marker means
        // "still starting", so the no-signal deadline does not apply — the
        // desktop reports the phase to the UI instead of declaring the
        // backend down. Only the background-service layout has a known data
        // dir to read the marker from.
        if crate::config::uses_background_service() {
            if let Some(status) = crate::config::read_startup_status() {
                let pid_alive = lifecycle_platform::process_alive(status.pid);
                match classify_startup(Some(&status), pid_alive, launched_at_ms) {
                    StartupWait::KeepWaiting { phase, detail } => {
                        no_signal_since = std::time::Instant::now();
                        if let Some(app) = app {
                            let signature = (phase.clone(), detail.clone());
                            // Re-emit on every phase change, and at most every
                            // 5s otherwise just to refresh the elapsed clock.
                            if last_reported.as_ref() != Some(&signature)
                                || last_report_at.elapsed()
                                    >= std::time::Duration::from_secs(5)
                            {
                                let now_ms = std::time::SystemTime::now()
                                    .duration_since(std::time::UNIX_EPOCH)
                                    .unwrap_or_default()
                                    .as_millis() as u64;
                                let _ = app.emit(
                                    "backend://starting",
                                    BackendStartingEvent {
                                        phase,
                                        detail,
                                        elapsed_ms: now_ms.saturating_sub(status.started_at),
                                    },
                                );
                                last_reported = Some(signature);
                                last_report_at = std::time::Instant::now();
                            }
                        }
                    }
                    StartupWait::Failed(detail) => {
                        return Err(format!("Backend startup failed: {detail}"));
                    }
                    StartupWait::NoSignal => {}
                }
            }
        }

        // Check if the backend wrote a different port to .active-port.json
        // (EADDRINUSE fallback). The function is in config.rs.
        if let Some((_, discovered_port)) = crate::config::read_active_port_public() {
            if discovered_port != current_port {
                eprintln!(
                    "[Koryphaios] Backend fell back from port {} to {}",
                    current_port, discovered_port
                );
                current_port = discovered_port;
            }
        }

        let health_url = format!("http://{}:{}/api/health", host, current_port);
        if let Ok(response) = client.get(&health_url).send().await {
            if response.status().is_success() {
                if let Ok(body) = response.json::<serde_json::Value>().await {
                    let healthy = body.get("ok").and_then(|value| value.as_bool()) == Some(true);
                    let responding_pid = body
                        .get("data")
                        .and_then(|data| data.get("pid"))
                        .and_then(|value| value.as_u64())
                        .and_then(|value| u32::try_from(value).ok());
                    let correct_process = if crate::config::uses_background_service() {
                        crate::config::read_service_endpoint().is_some_and(
                            |(_, marker_port, marker_pid)| {
                                marker_port == current_port && responding_pid == Some(marker_pid)
                            },
                        )
                    } else {
                        expected_pid.is_none() || responding_pid == expected_pid
                    };
                    if healthy && correct_process {
                        if let Some(expected_hash) = expected_bundle_hash.as_deref() {
                            if !backend_health_matches_frontend(&body, expected_hash) {
                                return Err(format!(
                                    "Frontend and backend are incompatible. Restart Koryphaios. Backend health does not prove the expected bundle hash {expected_hash}."
                                ));
                            }
                        }
                        println!("[Koryphaios] Backend is ready on port {}!", current_port);
                        return Ok(current_port);
                    }
                }
            }
        }

        tokio::time::sleep(tokio::time::Duration::from_millis(500)).await;
    }
}
/// Stop only a development backend owned by this UI. Installed services are
/// owned by the OS and never stored in BACKEND_PROCESS.
pub(crate) fn kill_backend() {
    if let Ok(mut guard) = BACKEND_PROCESS.lock() {
        if let Some(process_arc) = guard.take() {
            if let Ok(mut process) = process_arc.lock() {
                println!("[Koryphaios] Stopping UI-owned development backend...");
                let _ = process.kill();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        backend_health_matches_frontend, classify_startup, copy_backend_resource,
        merge_packaged_cors_origins, open_private_backend_logs, parse_frontend_bundle_hash,
        runtime_backend_name, stale_runtime_entry_names, validate_log_file_name,
        StartupWait, MAX_BACKEND_LOG_BYTES,
    };
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::io::Write;
    use std::path::{Path, PathBuf};
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn packaged_cors_origins_include_exact_tauri_application_origins() {
        let origins = merge_packaged_cors_origins(Some(
            "https://app.example.test,http://tauri.localhost,https://app.example.test",
        ))
        .expect("explicit origins should be accepted");
        assert_eq!(
            origins,
            "https://app.example.test,http://tauri.localhost,https://tauri.localhost,tauri://localhost"
        );
        assert!(!origins.split(',').any(|origin| origin == "*"));
    }

    #[test]
    fn packaged_cors_origins_reject_wildcard_configuration() {
        let error = merge_packaged_cors_origins(Some("*,http://tauri.localhost"))
            .expect_err("wildcard configuration must fail closed");
        assert!(error.contains("wildcard CORS_ORIGINS"));
    }


    struct TestDirectory(PathBuf);

    impl TestDirectory {
        fn new(label: &str) -> Self {
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("system clock should be after the Unix epoch")
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "koryphaios-log-permissions-{label}-{}-{nonce}",
                std::process::id()
            ));
            std::fs::create_dir(&path).expect("unique test directory should be creatable");
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn synthetic_skill_pack(root: &Path) {
        std::fs::create_dir_all(root.join("fixture")).unwrap();
        std::fs::write(root.join("fixture/SKILL.md"), b"authored").unwrap();
        std::fs::write(root.join("fixture/kory.json"), b"sidecar").unwrap();
        std::fs::write(root.join(super::SKILL_PACK_MANIFEST), serde_json::to_vec(&serde_json::json!({
            "schemaVersion":1,"packId":"a".repeat(64),"packages":[{"name":"fixture"}],
            "files":[{"path":"fixture/SKILL.md","size":8},{"path":"fixture/kory.json","size":7}]
        })).unwrap()).unwrap();
    }

    #[test]
    fn packaged_skill_resources_use_explicit_root_and_persist_only_exact_generation() {
        let directory=TestDirectory::new("skills-pack");
        let root=directory.path().join("bundle-skills");
        let runtime=directory.path().join("runtime");
        synthetic_skill_pack(&root);
        let direct=super::prepare_bundled_skill_pack(&root,&runtime,false).unwrap();
        assert_eq!(direct,std::fs::canonicalize(&root).unwrap());
        assert!(!runtime.exists());
        let cached=super::prepare_bundled_skill_pack(&root,&runtime,true).unwrap();
        assert_eq!(cached.file_name().unwrap().to_string_lossy(),format!("bundled-skills-{}","a".repeat(64)));
        assert_eq!(std::fs::read(cached.join("fixture/SKILL.md")).unwrap(),b"authored");
        assert_eq!(super::prepare_bundled_skill_pack(&root,&runtime,true).unwrap(),cached);
        // Same-length source modification cannot silently reuse an old cache.
        std::fs::write(root.join("fixture/SKILL.md"),b"LEGACY!!").unwrap();
        assert!(super::prepare_bundled_skill_pack(&root,&runtime,true).is_err());
        assert_eq!(std::fs::read(cached.join("fixture/SKILL.md")).unwrap(),b"authored");
        // Existing persistent generation survives removal of the transient mount.
        std::fs::remove_dir_all(root).unwrap();
        assert_eq!(std::fs::read(cached.join("fixture/SKILL.md")).unwrap(),b"authored");
    }

    #[test]
    fn packaged_skill_resource_tree_refuses_extra_and_traversal() {
        let directory=TestDirectory::new("skills-pack-invalid");
        let root=directory.path().join("bundle-skills");
        let runtime=directory.path().join("runtime");
        synthetic_skill_pack(&root);
        std::fs::write(root.join("fixture/extra.md"),b"extra").unwrap();
        assert!(super::prepare_bundled_skill_pack(&root,&runtime,true).is_err());
        assert!(!runtime.exists());
        assert!(!super::skill_pack_resource_path("fixture/../../escape"));
        assert!(!super::skill_pack_resource_path("fixture\\SKILL.md"));
    }

    #[test]
    fn compressed_backend_resource_is_materialized_with_a_hard_limit() {
        let directory = TestDirectory::new("backend-resource");
        let source = directory.path().join("backend.gz");
        let destination = directory.path().join("backend");
        let payload = b"opaque backend payload";
        let file = std::fs::File::create(&source).expect("compressed source should be writable");
        let mut encoder = GzEncoder::new(file, Compression::default());
        encoder.write_all(payload).expect("payload should compress");
        encoder.finish().expect("gzip stream should finish");

        let bytes = copy_backend_resource(&source, &destination, 1024)
            .expect("compressed resource should materialize");
        assert_eq!(bytes, payload.len() as u64);
        assert_eq!(
            std::fs::read(&destination).expect("destination should be readable"),
            payload
        );
    }

    #[test]
    fn backend_resource_limit_rejects_oversized_raw_and_compressed_payloads() {
        let directory = TestDirectory::new("backend-resource-limit");
        let raw = directory.path().join("backend");
        let compressed = directory.path().join("backend.gz");
        let raw_destination = directory.path().join("raw-out");
        let compressed_destination = directory.path().join("compressed-out");
        let payload = vec![b'x'; 65];
        std::fs::write(&raw, &payload).expect("raw source should be writable");
        let file =
            std::fs::File::create(&compressed).expect("compressed source should be writable");
        let mut encoder = GzEncoder::new(file, Compression::default());
        encoder
            .write_all(&payload)
            .expect("payload should compress");
        encoder.finish().expect("gzip stream should finish");

        assert!(copy_backend_resource(&raw, &raw_destination, 64).is_err());
        assert!(copy_backend_resource(&compressed, &compressed_destination, 64).is_err());
    }

    #[test]
    fn private_backend_logs_reject_path_components() {
        for invalid in ["", ".", "..", "../escape", "nested/backend.log"] {
            assert!(
                validate_log_file_name(invalid).is_err(),
                "accepted {invalid:?}"
            );
        }
        assert!(validate_log_file_name("backend.log").is_ok());
    }

    #[test]
    fn private_backend_logs_preserve_existing_content() {
        let root = TestDirectory::new("preserve");
        let logs = root.path().join("logs");
        std::fs::create_dir(&logs).expect("logs directory should be creatable");
        std::fs::write(logs.join("backend.log"), b"existing\n")
            .expect("existing log should be writable");
        std::fs::write(logs.join("backend.err.log"), b"existing error\n")
            .expect("existing error log should be writable");

        let (mut stdout, mut stderr) =
            open_private_backend_logs(&logs, "backend.log", "backend.err.log")
                .expect("private logs should open");
        stdout.write_all(b"next\n").expect("stdout should append");
        stderr
            .write_all(b"next error\n")
            .expect("stderr should append");
        drop((stdout, stderr));

        assert_eq!(
            std::fs::read(logs.join("backend.log")).expect("stdout log should be readable"),
            b"existing\nnext\n"
        );
        assert_eq!(
            std::fs::read(logs.join("backend.err.log")).expect("stderr log should be readable"),
            b"existing error\nnext error\n"
        );
    }

    #[test]
    fn private_backend_logs_bound_existing_files() {
        let root = TestDirectory::new("bounded");
        let logs = root.path().join("logs");
        std::fs::create_dir(&logs).expect("logs directory should be creatable");
        for name in ["backend.log", "backend.err.log"] {
            let file = std::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .open(logs.join(name))
                .expect("log should be writable");
            file.set_len(MAX_BACKEND_LOG_BYTES + 1)
                .expect("log should be extendable for the test");
        }

        drop(
            open_private_backend_logs(&logs, "backend.log", "backend.err.log")
                .expect("private logs should open"),
        );

        for name in ["backend.log", "backend.err.log"] {
            assert_eq!(
                std::fs::metadata(logs.join(name))
                    .expect("bounded log metadata should be available")
                    .len(),
                0
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn private_backend_logs_create_and_heal_unix_modes() {
        use std::os::unix::fs::PermissionsExt;

        let root = TestDirectory::new("modes");
        let logs = root.path().join("logs");

        drop(
            open_private_backend_logs(&logs, "backend.log", "backend.err.log")
                .expect("missing private logs should be created"),
        );
        assert_eq!(
            std::fs::metadata(&logs)
                .expect("created logs metadata should be available")
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        for name in ["backend.log", "backend.err.log"] {
            assert_eq!(
                std::fs::metadata(logs.join(name))
                    .expect("created log metadata should be available")
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }

        std::fs::set_permissions(&logs, std::fs::Permissions::from_mode(0o777))
            .expect("directory mode should be adjustable");
        for name in ["backend.log", "backend.err.log"] {
            let path = logs.join(name);
            std::fs::write(&path, b"sentinel\n").expect("log should be writable");
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o666))
                .expect("file mode should be adjustable");
        }

        drop(
            open_private_backend_logs(&logs, "backend.log", "backend.err.log")
                .expect("private logs should open"),
        );

        assert_eq!(
            std::fs::metadata(&logs)
                .expect("logs metadata should be available")
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        for name in ["backend.log", "backend.err.log"] {
            let path = logs.join(name);
            assert_eq!(
                std::fs::metadata(&path)
                    .expect("log metadata should be available")
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
            assert_eq!(
                std::fs::read(&path).expect("log should remain readable"),
                b"sentinel\n"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn private_backend_logs_reject_directory_and_file_symlinks() {
        use std::os::unix::fs::symlink;

        let root = TestDirectory::new("symlinks");
        let real_logs = root.path().join("real-logs");
        std::fs::create_dir(&real_logs).expect("real logs directory should be creatable");
        let linked_logs = root.path().join("logs");
        symlink(&real_logs, &linked_logs).expect("directory symlink should be creatable");
        assert!(
            open_private_backend_logs(&linked_logs, "backend.log", "backend.err.log").is_err(),
            "a symlinked log directory must be rejected"
        );

        std::fs::remove_file(&linked_logs).expect("directory symlink should be removable");
        std::fs::create_dir(&linked_logs).expect("logs directory should be creatable");
        let outside = root.path().join("outside.log");
        std::fs::write(&outside, b"do not touch\n").expect("outside file should be writable");
        symlink(&outside, linked_logs.join("backend.log"))
            .expect("file symlink should be creatable");
        assert!(
            open_private_backend_logs(&linked_logs, "backend.log", "backend.err.log").is_err(),
            "a symlinked log file must be rejected"
        );
        assert_eq!(
            std::fs::read(&outside).expect("outside file should remain readable"),
            b"do not touch\n"
        );

        std::fs::remove_file(linked_logs.join("backend.log"))
            .expect("stdout symlink should be removable");
        symlink(&outside, linked_logs.join("backend.err.log"))
            .expect("stderr symlink should be creatable");
        assert!(
            open_private_backend_logs(&linked_logs, "backend.log", "backend.err.log").is_err(),
            "a symlinked stderr log must be rejected"
        );
        assert_eq!(
            std::fs::read(&outside).expect("outside file should remain readable"),
            b"do not touch\n"
        );
    }

    #[test]
    fn frontend_bundle_manifest_requires_a_pinned_production_hash() {
        let valid = r#"{
            "schemaVersion": 1,
            "kind": "koryphaios-frontend-bundle",
            "version": "0.5.0",
            "bundleHash": "abc123"
        }"#;
        assert_eq!(super::parse_frontend_bundle_hash(valid).as_deref(), Ok("abc123"));

        for raw in [
            r#"{"schemaVersion":1,"kind":"koryphaios-frontend-bundle","version":"0.5.0","bundleHash":"dev"}"#,
            r#"{"schemaVersion":1,"kind":"koryphaios-frontend-bundle","version":"0.5.0","bundleHash":""}"#,
            r#"{"schemaVersion":2,"kind":"koryphaios-frontend-bundle","version":"0.5.0","bundleHash":"abc123"}"#,
            r#"not json"#,
        ] {
            assert!(super::parse_frontend_bundle_hash(raw).is_err(), "{raw}");
        }
    }

    #[test]
    fn backend_health_must_prove_the_exact_enforced_bundle_hash() {
        let matching = serde_json::json!({
            "ok": true,
            "data": {
                "compat": {
                    "bundleHash": "abc123",
                    "bundleHashEnforced": true
                }
            }
        });
        assert!(super::backend_health_matches_frontend(&matching, "abc123"));
        assert!(!super::backend_health_matches_frontend(&matching, "def456"));

        for body in [
            serde_json::json!({"ok":true,"data":{}}),
            serde_json::json!({"ok":true,"data":{"compat":{"bundleHash":"abc123"}}}),
            serde_json::json!({"ok":true,"data":{"compat":{"bundleHash":"abc123","bundleHashEnforced":false}}}),
            serde_json::json!({"ok":true,"data":{"compat":{"bundleHash":"def456","bundleHashEnforced":true}}}),
        ] {
            assert!(!super::backend_health_matches_frontend(&body, "abc123"));
        }
    }

    #[test]
    fn runtime_backend_name_stamps_the_payload_identity() {
        let name = super::runtime_backend_name("0.5.0", "resource", "abc123", 100, 0x20, "");
        assert_eq!(name, "koryphaios-service-0.5.0-resource-abc123-6420");
        // Any payload change — size or mtime — yields a different path, so the
        // service manifest changes and the running service is replaced.
        assert_ne!(
            super::runtime_backend_name("0.5.0", "resource", "abc123", 101, 0x20, ""),
            name
        );
        assert_ne!(
            super::runtime_backend_name("0.5.0", "resource", "abc123", 100, 0x21, ""),
            name
        );
        assert_ne!(
            super::runtime_backend_name("0.5.0", "resource", "def456", 100, 0x20, ""),
            name
        );
        assert!(super::runtime_backend_name("0.5.0", "resource", "abc123", 100, 0x20, ".exe")
            .ends_with(".exe"));
    }

    #[test]
    fn stale_runtime_entries_keep_the_current_payload_and_remove_the_rest() {
        let keep = std::collections::HashSet::from([
            "koryphaios-service-0.5.0-resource-new-6420".to_string(),
            "frontend-0.5.0-new-9f".to_string(),
        ]);
        let entries = vec![
            // Previous generations of both payloads.
            "koryphaios-service-0.5.0-resource-old-ff".to_string(),
            "koryphaios-service-0.4.9-resource-older".to_string(),
            "frontend-0.5.0-old-aa".to_string(),
            "frontend-0.4.9-older".to_string(),
            // Interrupted staging + the retired sidecar scheme.
            "koryphaios-service-0.5.new".to_string(),
            "frontend-0.5.1234.new".to_string(),
            "koryphaios-service-0.5.0-resource-old.source".to_string(),
            // The live payload and unrelated files must survive.
            "koryphaios-service-0.5.0-resource-new-6420".to_string(),
            "frontend-0.5.0-new-9f".to_string(),
            "backend.log".to_string(),
            "something-else".to_string(),
        ];
        let mut stale = super::stale_runtime_entry_names(entries, &keep);
        stale.sort();
        assert_eq!(
            stale,
            vec![
                "frontend-0.4.9-older",
                "frontend-0.5.0-old-aa",
                "frontend-0.5.1234.new",
                "koryphaios-service-0.4.9-resource-older",
                "koryphaios-service-0.5.0-resource-old-ff",
                "koryphaios-service-0.5.0-resource-old.source",
                "koryphaios-service-0.5.new",
            ]
        );
    }

    // ─── Startup-status marker classification ────────────────────────────────

    fn startup_status(phase: &str, updated_at: u64) -> crate::config::StartupStatus {
        crate::config::StartupStatus {
            pid: 4242,
            phase: phase.to_string(),
            detail: Some(format!("working on {phase}")),
            started_at: updated_at.saturating_sub(1_000),
            phase_started_at: updated_at,
            updated_at,
            ready: false,
        }
    }

    #[test]
    fn startup_marker_parses_the_backend_json_shape() {
        let status: crate::config::StartupStatus = serde_json::from_str(
            r#"{"pid":900,"phase":"database-vacuum","detail":"Compacting the database (one-time)","startedAt":1000,"phaseStartedAt":2000,"updatedAt":2000,"ready":false}"#,
        )
        .expect("marker JSON must parse");
        assert_eq!(status.pid, 900);
        assert_eq!(status.phase, "database-vacuum");
        assert_eq!(
            status.detail.as_deref(),
            Some("Compacting the database (one-time)")
        );
        assert_eq!(status.started_at, 1000);
        assert_eq!(status.updated_at, 2000);
        assert!(!status.ready);
        // A missing detail is normal for phases with no description.
        let bare: crate::config::StartupStatus = serde_json::from_str(
            r#"{"pid":900,"phase":"encryption","detail":null,"startedAt":1,"phaseStartedAt":1,"updatedAt":1,"ready":false}"#,
        )
        .expect("marker JSON must parse");
        assert_eq!(bare.detail, None);
    }

    #[test]
    fn classify_startup_no_marker_is_no_signal() {
        assert_eq!(
            super::classify_startup(None, true, 1_000_000),
            super::StartupWait::NoSignal
        );
    }

    #[test]
    fn classify_startup_live_process_mid_boot_keeps_waiting() {
        let status = startup_status("database-migrations", 1_000_000);
        assert_eq!(
            super::classify_startup(Some(&status), true, 1_000_000),
            super::StartupWait::KeepWaiting {
                phase: "database-migrations".to_string(),
                detail: Some("working on database-migrations".to_string()),
            }
        );
    }

    #[test]
    fn classify_startup_dead_pid_is_no_signal() {
        let status = startup_status("database-migrations", 1_000_000);
        assert_eq!(
            super::classify_startup(Some(&status), false, 1_000_000),
            super::StartupWait::NoSignal
        );
    }

    #[test]
    fn classify_startup_ready_defers_to_health_polling() {
        let mut status = startup_status("ready", 1_000_000);
        status.ready = true;
        assert_eq!(
            super::classify_startup(Some(&status), true, 1_000_000),
            super::StartupWait::NoSignal
        );
    }

    #[test]
    fn classify_startup_failed_marker_fails_fast() {
        let status = startup_status("failed", 1_000_000);
        // The writer may already have exited by the time we read the marker —
        // the failure still counts because the marker is fresh.
        assert_eq!(
            super::classify_startup(Some(&status), false, 1_000_000),
            super::StartupWait::Failed("working on failed".to_string())
        );
        assert_eq!(
            super::classify_startup(Some(&status), true, 1_000_000),
            super::StartupWait::Failed("working on failed".to_string())
        );
    }

    #[test]
    fn classify_startup_stale_marker_from_dead_process_is_no_signal() {
        // Marker last touched 60s before this wait began, writer is gone.
        let status = startup_status("failed", 940_000);
        assert_eq!(
            super::classify_startup(Some(&status), false, 1_000_000),
            super::StartupWait::NoSignal
        );
    }

    #[test]
    fn classify_startup_stale_marker_with_live_pid_still_waits() {
        // A multi-minute phase (VACUUM) writes nothing: the marker looks stale
        // while the process is genuinely still working.
        let status = startup_status("database-vacuum", 940_000);
        assert_eq!(
            super::classify_startup(Some(&status), true, 1_000_000),
            super::StartupWait::KeepWaiting {
                phase: "database-vacuum".to_string(),
                detail: Some("working on database-vacuum".to_string()),
            }
        );
    }

    /// A real compiled backend is asked for a port another program holds, and
    /// the shell's own readiness wait and URL lookup have to follow it.
    ///
    /// `KORY_TEST_BACKEND=/path/to/backend cargo test --lib
    /// live_shell_finds_a_backend -- --ignored --nocapture`
    #[test]
    #[ignore = "needs a compiled backend in KORY_TEST_BACKEND; run on its own"]
    fn live_shell_finds_a_backend_that_moved_off_a_taken_port() {
        let backend = PathBuf::from(
            std::env::var_os("KORY_TEST_BACKEND")
                .expect("Set KORY_TEST_BACKEND to a compiled backend"),
        );
        let directory =
            std::env::temp_dir().join(format!("kory-port-live-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        crate::config::set_backend_data_dir(directory.clone());

        // Some other program, holding the requested port for the whole test.
        let other = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let requested = other.local_addr().unwrap().port();

        let log = std::fs::File::create(directory.join("backend.log")).unwrap();
        let mut child = std::process::Command::new(backend)
            .current_dir(&directory)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", &directory)
            .env("KORYPHAIOS_DATA_DIR", &directory)
            .env("KORYPHAIOS_HOST", "127.0.0.1")
            .env("KORYPHAIOS_PORT", requested.to_string())
            .env("KORY_DISABLE_CLI_AUTODETECT", "1")
            .env("NODE_ENV", "production")
            .stdout(log.try_clone().unwrap())
            .stderr(log)
            .spawn()
            .unwrap();

        let ready = tauri::async_runtime::block_on(super::wait_for_backend_ready(
            "127.0.0.1",
            requested,
            60_000,
            None,
            None,
            None,
            None,
        ));
        let url = crate::config::AppConfig::get().backend_url();
        let _ = child.kill();
        let _ = child.wait();
        let _ = std::fs::remove_dir_all(&directory);

        let actual = ready.expect("the shell should find the backend");
        println!("requested {requested}, found on {actual}, UI is told {url}");
        assert_ne!(actual, requested);
        assert_eq!(url, format!("http://127.0.0.1:{actual}"));
    }
}
