//! Keeps the computer awake while the remote control core is running.
//!
//! A Windows Power Request (PowerCreateRequest + PowerSetRequest) is held by
//! the core process itself. It blocks idle sleep and, with
//! PowerRequestExecutionRequired, Modern Standby's process suspension; the
//! display is deliberately not requested, so the screen still turns off on
//! the user's schedule. No administrator rights, power-plan edits, services
//! or drivers are involved. The request lives on an OS handle: normal drop
//! clears it, and if the process dies (including taskkill /F) Windows closes
//! the handle and drops the request.
//!
//! A request is a hint the OS may revoke: on Modern Standby on battery it is
//! terminated about five minutes after the sleep timeout, and any
//! user-initiated sleep (lid close, power button, Sleep menu) cancels it.
//! `active` below is therefore bookkeeping ("we acquired and have not
//! released"), not a guarantee that the system is still being held.

use std::path::PathBuf;
use std::sync::Mutex;

use crate::config::{persist_keep_awake, Config};

/// What the panel shows. `enabled` is the persisted intent (config
/// keepAwake); `active` is whether this process currently holds a lease.
pub(crate) fn status_json(power: &PowerManager) -> serde_json::Value {
    let snap = power.snapshot();
    serde_json::json!({
        "supported": snap.supported,
        "enabled": snap.enabled,
        "active": snap.active,
        "error": snap.error,
        "acLine": snap.ac_line,
    })
}

#[derive(Clone, Debug)]
pub(crate) struct PowerSnapshot {
    pub(crate) supported: bool,
    pub(crate) enabled: bool,
    pub(crate) active: bool,
    pub(crate) error: String,
    pub(crate) ac_line: &'static str,
}

/// A backend owns the platform request. `acquire` returns a guard whose Drop
/// releases it. Implementations must be safe to call under the manager lock.
pub(crate) trait Backend: Send + Sync {
    fn supported(&self) -> bool;
    fn acquire(&self) -> Result<Box<dyn Lease>, String>;
    fn ac_line(&self) -> &'static str {
        "unknown"
    }
}

pub(crate) trait Lease: Send {}

pub(crate) struct PowerManager {
    inner: Mutex<Inner>,
    backend: Box<dyn Backend>,
    /// The config file in effect (read at startup); the toggle patches this
    /// file when it is writable.
    config_path: PathBuf,
    /// Writable-data-dir fallback used when the config file is read-only
    /// (sandboxed DSH launches); `main` applies it at startup.
    override_path: PathBuf,
    /// Snapshot of the in-memory config, used as a fallback when the on-disk
    /// file cannot be read or parsed.
    fallback: Config,
}

struct Inner {
    enabled: bool,
    lease: Option<Box<dyn Lease>>,
    error: String,
}

impl PowerManager {
    /// Create a manager without acquiring anything. `fallback` is the config
    /// the manager may serialize if the on-disk file is unreadable.
    pub(crate) fn new(config_path: PathBuf, override_path: PathBuf, fallback: Config) -> Self {
        let enabled = fallback.keep_awake;
        Self::with_backend(config_path, override_path, fallback, platform_backend(), enabled)
    }

    fn with_backend(config_path: PathBuf, override_path: PathBuf, fallback: Config, backend: Box<dyn Backend>, enabled: bool) -> Self {
        Self {
            inner: Mutex::new(Inner { enabled, lease: None, error: String::new() }),
            backend,
            config_path,
            override_path,
            fallback,
        }
    }

    #[cfg(test)]
    fn for_test(config_path: PathBuf, override_path: PathBuf, fallback: Config, backend: Box<dyn Backend>) -> Self {
        let enabled = fallback.keep_awake;
        Self::with_backend(config_path, override_path, fallback, backend, enabled)
    }

    pub(crate) fn snapshot(&self) -> PowerSnapshot {
        let inner = self.inner.lock().unwrap();
        PowerSnapshot {
            supported: self.backend.supported(),
            enabled: inner.enabled,
            active: inner.lease.is_some(),
            error: inner.error.clone(),
            ac_line: self.backend.ac_line(),
        }
    }

    /// Acquire the request at startup when the persisted `keepAwake` is on.
    /// Never writes the config; a failure is reported through `error`.
    pub(crate) fn acquire_startup(&self) {
        let mut inner = self.inner.lock().unwrap();
        if !inner.enabled || inner.lease.is_some() {
            return;
        }
        match self.backend.acquire() {
            Ok(lease) => {
                inner.lease = Some(lease);
                inner.error.clear();
            }
            Err(err) => inner.error = err,
        }
    }

    /// Apply a user toggle: acquire/release the request, then persist the
    /// intent. If persistence fails the request state is rolled back on a
    /// best-effort basis; a failed restore is itself reported in `error`, so
    /// disk and runtime never disagree silently. Idempotent: repeating the
    /// current state does no OS call and no write.
    pub(crate) fn set_keep_awake(&self, want: bool) -> Result<(), PowerError> {
        let mut inner = self.inner.lock().unwrap();

        if want && inner.enabled && inner.lease.is_some() {
            inner.error.clear();
            return Ok(());
        }
        if !want && !inner.enabled && inner.lease.is_none() {
            inner.error.clear();
            return Ok(());
        }
        if want && !self.backend.supported() {
            inner.error = "unsupported-platform".to_string();
            return Err(PowerError::Unsupported);
        }

        let had_lease = inner.lease.is_some();
        // Move the request first, then write the intent; roll back on failure.
        if want {
            if inner.lease.is_none() {
                match self.backend.acquire() {
                    Ok(lease) => inner.lease = Some(lease),
                    Err(err) => {
                        inner.error = err;
                        return Err(PowerError::RequestFailed);
                    }
                }
            }
        } else {
            inner.lease = None;
        }

        match persist_keep_awake(&self.config_path, &self.override_path, &self.fallback, want) {
            Ok(()) => {
                inner.enabled = want;
                inner.error.clear();
                Ok(())
            }
            Err(err) => {
                // Roll back the request to what matched the persisted intent.
                if want {
                    inner.lease = None;
                } else if had_lease {
                    inner.lease = self.backend.acquire().ok();
                    if inner.lease.is_none() {
                        inner.error = format!("{err}; restoring the power request also failed");
                        return Err(PowerError::PersistFailed);
                    }
                }
                inner.error = err;
                Err(PowerError::PersistFailed)
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PowerError {
    Unsupported,
    RequestFailed,
    PersistFailed,
}

impl PowerError {
    pub(crate) fn code(self) -> &'static str {
        match self {
            PowerError::Unsupported => "keep-awake-unsupported",
            PowerError::RequestFailed | PowerError::PersistFailed => "keep-awake-failed",
        }
    }
    pub(crate) fn detail(self) -> &'static str {
        match self {
            PowerError::Unsupported => "unsupported-platform",
            PowerError::RequestFailed => "request-failed",
            PowerError::PersistFailed => "persist-failed",
        }
    }
}

/// Windows holds a Power Request; Linux holds a systemd inhibitor lock through
/// `systemd-inhibit`. Other targets report unsupported and never fail.
fn platform_backend() -> Box<dyn Backend> {
    Box::new(PlatformBackend)
}

struct PlatformBackend;

impl Backend for PlatformBackend {
    fn supported(&self) -> bool {
        imp::supported()
    }
    fn acquire(&self) -> Result<Box<dyn Lease>, String> {
        imp::acquire()
    }
    fn ac_line(&self) -> &'static str {
        imp::ac_line()
    }
}

#[cfg(windows)]
mod imp {
    use super::Lease;
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Power::{
        GetSystemPowerStatus, PowerClearRequest, PowerCreateRequest, PowerRequestExecutionRequired,
        PowerRequestSystemRequired, PowerSetRequest, SYSTEM_POWER_STATUS,
    };
    use windows_sys::Win32::System::SystemServices::POWER_REQUEST_CONTEXT_VERSION;
    use windows_sys::Win32::System::Threading::{
        POWER_REQUEST_CONTEXT_SIMPLE_STRING, REASON_CONTEXT, REASON_CONTEXT_0,
    };

    /// Shown by `powercfg /requests` as the reason the system stays awake.
    const REASON: &str = "DSH Remote Control: keeping this computer awake while remote control is running";

    pub(super) fn supported() -> bool {
        true
    }

    struct WindowsLease {
        handle: HANDLE,
        // Defensive: keeps the UTF-16 reason buffer alive while the lease
        // exists; PowerCreateRequest reads it only during that call.
        _reason: Vec<u16>,
        // Which request types were actually set: Drop clears only those, so a
        // partial acquire never decrements a count that was never incremented.
        system_set: bool,
        execution_set: bool,
    }

    // SAFETY: a kernel HANDLE is not thread-affine; CloseHandle may run on any
    // thread. Access is serialized by PowerManager's Mutex, and the lease is
    // never shared or cloned.
    unsafe impl Send for WindowsLease {}

    impl Lease for WindowsLease {}

    impl Drop for WindowsLease {
        fn drop(&mut self) {
            unsafe {
                // Each PowerSetRequest is a reference-counted increment; clear
                // exactly what this lease set. Closing the handle also cleans
                // up even if a clear fails (for example after the OS already
                // revoked it).
                if self.system_set {
                    PowerClearRequest(self.handle, PowerRequestSystemRequired);
                }
                if self.execution_set {
                    PowerClearRequest(self.handle, PowerRequestExecutionRequired);
                }
                CloseHandle(self.handle);
            }
        }
    }

    pub(super) fn acquire() -> Result<Box<dyn Lease>, String> {
        let mut reason: Vec<u16> = REASON.encode_utf16().chain(std::iter::once(0)).collect();
        let ctx = REASON_CONTEXT {
            Version: POWER_REQUEST_CONTEXT_VERSION,
            Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
            Reason: REASON_CONTEXT_0 { SimpleReasonString: reason.as_mut_ptr() },
        };
        let handle = unsafe { PowerCreateRequest(&ctx) };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return Err(last_error("PowerCreateRequest"));
        }
        let mut lease = WindowsLease { handle, _reason: reason, system_set: false, execution_set: false };
        if unsafe { PowerSetRequest(handle, PowerRequestSystemRequired) } == 0 {
            let err = last_error("PowerSetRequest(SystemRequired)");
            drop(lease);
            return Err(err);
        }
        lease.system_set = true;
        if unsafe { PowerSetRequest(handle, PowerRequestExecutionRequired) } == 0 {
            let err = last_error("PowerSetRequest(ExecutionRequired)");
            // Drop clears only the SystemRequired count that was set.
            drop(lease);
            return Err(err);
        }
        lease.execution_set = true;
        Ok(Box::new(lease))
    }

    fn last_error(what: &str) -> String {
        let code = unsafe { GetLastError() } as i32;
        let text = std::io::Error::from_raw_os_error(code).to_string();
        format!("{what}: Win32 error {code} ({text})")
    }

    pub(super) fn ac_line() -> &'static str {
        let mut status = SYSTEM_POWER_STATUS::default();
        if unsafe { GetSystemPowerStatus(&mut status) } == 0 {
            return "unknown";
        }
        match status.ACLineStatus {
            0 => "dc",
            1 => "ac",
            _ => "unknown",
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::Lease;
    use std::process::{Child, Command, Stdio};

    /// Linux uses systemd-inhibit: the inhibitor lock lives exactly as long as
    /// the helper child, so dropping the lease (or the process dying) releases
    /// it without any persistent change.
    pub(super) fn supported() -> bool {
        if !cfg!(target_os = "linux") {
            return false;
        }
        std::process::Command::new("systemd-inhibit")
            .arg("--version")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }

    pub(super) fn acquire() -> Result<Box<dyn Lease>, String> {
        if !supported() {
            return Err("unsupported-platform".to_string());
        }
        let child = Command::new("systemd-inhibit")
            .args([
                "--what=idle",
                "--who=DSH Remote Control",
                "--why=Remote control is running",
                "--mode=block",
                "sleep",
                "infinity",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|err| format!("systemd-inhibit: {err}"))?;
        Ok(Box::new(ChildLease { child: Some(child) }))
    }

    /// AC state from sysfs: every mains adapter reports its own online flag.
    pub(super) fn ac_line() -> &'static str {
        let dir = std::path::Path::new("/sys/class/power_supply");
        let mut saw_battery = false;
        if let Ok(entries) = std::fs::read_dir(dir) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_uppercase();
                let online = std::fs::read_to_string(entry.path().join("online")).ok();
                if name.starts_with("AC") || name.starts_with("ADP") || name.starts_with("MAINS") {
                    match online.as_deref().map(str::trim) {
                        Some("1") => return "ac",
                        Some("0") => saw_battery = true,
                        _ => {}
                    }
                } else if name.starts_with("BAT") {
                    saw_battery = true;
                }
            }
        }
        if saw_battery {
            "dc"
        } else {
            "unknown"
        }
    }

    struct ChildLease {
        child: Option<Child>,
    }

    impl Lease for ChildLease {}

    impl Drop for ChildLease {
        fn drop(&mut self) {
            if let Some(mut child) = self.child.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

// ---------------------------------------------------------------------------
// tests (fake backend; never touches a real power request)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;

    struct FakeLease(Arc<Counters>);
    impl Lease for FakeLease {}
    impl Drop for FakeLease {
        fn drop(&mut self) {
            self.0.live.fetch_sub(1, Ordering::SeqCst);
        }
    }

    #[derive(Default)]
    struct Counters {
        acquires: AtomicUsize,
        live: AtomicUsize,
        fail_next: AtomicBool,
        supported: AtomicBool,
    }

    struct FakeBackend(Arc<Counters>);
    impl Backend for FakeBackend {
        fn supported(&self) -> bool {
            self.0.supported.load(Ordering::SeqCst)
        }
        fn acquire(&self) -> Result<Box<dyn Lease>, String> {
            self.0.acquires.fetch_add(1, Ordering::SeqCst);
            if self.0.fail_next.load(Ordering::SeqCst) {
                return Err("injected acquire failure".to_string());
            }
            self.0.live.fetch_add(1, Ordering::SeqCst);
            Ok(Box::new(FakeLease(self.0.clone())))
        }
    }

    fn temp_paths(tag: &str) -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "dsh-remote-power-test-{}-{}-{}",
            std::process::id(),
            tag,
            crate::config::random_b64url(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("remote-control-config.json");
        // Startup always writes the config before the UI can toggle; mirror
        // that here so persist_keep_awake has a real document to patch.
        std::fs::write(&path, r#"{"version":1,"config":{"keepAwake":false}}"#).unwrap();
        let override_path = dir.join(crate::config::KEEP_AWAKE_OVERRIDE_FILE);
        (path, override_path)
    }

    fn counters(supported: bool) -> Arc<Counters> {
        Arc::new(Counters { supported: AtomicBool::new(supported), ..Default::default() })
    }

    fn manager(tag: &str, c: &Arc<Counters>) -> PowerManager {
        let cfg = Config { keep_awake: false, ..Default::default() };
        let (path, override_path) = temp_paths(tag);
        PowerManager::for_test(path, override_path, cfg, Box::new(FakeBackend(c.clone())))
    }

    /// Remove the per-test temp directory created by `temp_paths`.
    fn cleanup(m: &PowerManager) {
        if let Some(dir) = m.config_path.parent() {
            std::fs::remove_dir_all(dir).ok();
        }
    }

    #[test]
    fn toggle_is_idempotent_and_releases_once() {
        let c = counters(true);
        let m = manager("idem", &c);
        assert_eq!(c.acquires.load(Ordering::SeqCst), 0);
        m.set_keep_awake(true).unwrap();
        assert_eq!(c.acquires.load(Ordering::SeqCst), 1);
        assert_eq!(c.live.load(Ordering::SeqCst), 1);
        let snap = m.snapshot();
        assert!(snap.enabled && snap.active && snap.supported && snap.error.is_empty());
        // Repeating the same state does not call the OS again.
        m.set_keep_awake(true).unwrap();
        assert_eq!(c.acquires.load(Ordering::SeqCst), 1);
        m.set_keep_awake(false).unwrap();
        assert_eq!(c.live.load(Ordering::SeqCst), 0);
        let snap = m.snapshot();
        assert!(!snap.enabled && !snap.active);
        m.set_keep_awake(false).unwrap();
        assert_eq!(c.live.load(Ordering::SeqCst), 0);
        cleanup(&m);
    }

    #[test]
    fn acquire_failure_is_reported_and_leaves_intent_off() {
        let c = counters(true);
        let m = manager("fail", &c);
        c.fail_next.store(true, Ordering::SeqCst);
        assert_eq!(m.set_keep_awake(true), Err(PowerError::RequestFailed));
        let snap = m.snapshot();
        assert!(!snap.enabled && !snap.active && !snap.error.is_empty());
        c.fail_next.store(false, Ordering::SeqCst);
        m.set_keep_awake(true).unwrap();
        let snap = m.snapshot();
        assert!(snap.enabled && snap.active && snap.error.is_empty());
        cleanup(&m);
    }

    #[test]
    fn persist_failure_rolls_back_request_state() {
        let c = counters(true);
        let m = manager("rollback", &c);
        m.set_keep_awake(true).unwrap();
        // Make the write path unwritable: a directory where the file must go.
        let dir = m.config_path.parent().unwrap().to_path_buf();
        std::fs::remove_file(&m.config_path).ok();
        std::fs::create_dir(&m.config_path).unwrap();
        // Turning off cannot persist -> the old request must be restored.
        assert_eq!(m.set_keep_awake(false), Err(PowerError::PersistFailed));
        let snap = m.snapshot();
        assert!(snap.enabled, "persisted intent remains on");
        assert!(snap.active, "request restored after failed write");
        assert!(!snap.error.is_empty());
        // Clean up.
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn persist_failure_on_enable_drops_the_new_request() {
        let c = counters(true);
        let m = manager("rollback-enable", &c);
        let dir = m.config_path.parent().unwrap().to_path_buf();
        // A directory where the file must go makes the persisted write fail.
        std::fs::remove_file(&m.config_path).ok();
        std::fs::create_dir(&m.config_path).unwrap();
        assert_eq!(m.set_keep_awake(true), Err(PowerError::PersistFailed));
        let snap = m.snapshot();
        assert!(!snap.enabled, "persisted intent stays off");
        assert!(!snap.active, "the newly acquired request must be released");
        assert_eq!(c.live.load(Ordering::SeqCst), 0);
        assert!(!snap.error.is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn unsupported_platform_reports_and_does_not_write() {
        let c = counters(false);
        let m = manager("unsupported", &c);
        assert_eq!(m.set_keep_awake(true), Err(PowerError::Unsupported));
        let snap = m.snapshot();
        assert!(!snap.supported && !snap.enabled && !snap.active && !snap.error.is_empty());
        cleanup(&m);
    }

    #[test]
    fn startup_acquires_only_when_persisted_on() {
        let c = counters(true);
        let cfg = Config { keep_awake: true, ..Default::default() };
        let (path, override_path) = temp_paths("startup");
        let m = PowerManager::for_test(path, override_path, cfg, Box::new(FakeBackend(c.clone())));
        m.acquire_startup();
        let snap = m.snapshot();
        assert!(snap.enabled && snap.active);
        // A second startup call does not duplicate the request.
        m.acquire_startup();
        assert_eq!(c.acquires.load(Ordering::SeqCst), 1);
        assert_eq!(c.live.load(Ordering::SeqCst), 1);
        cleanup(&m);
    }
}
