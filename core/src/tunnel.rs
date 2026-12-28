use serde_json::json;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// On Unix a supervisor script is run directly when it is executable (or via
/// /bin/bash when it is not). PowerShell is only used on Windows.
#[cfg(unix)]
fn unix_script_runner(script: &std::path::Path) -> Option<std::path::PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    match std::fs::metadata(script) {
        Ok(meta) if meta.permissions().mode() & 0o111 != 0 => None,
        Ok(_) => {
            let bash = std::path::Path::new("/bin/bash");
            if bash.exists() { Some(bash.to_path_buf()) } else { Some(std::path::PathBuf::from("/bin/sh")) }
        }
        Err(_) => None,
    }
}

#[derive(Clone, Debug)]
struct LastExit {
    code: Option<i32>,
    at: String,
}

struct Inner {
    name: String,
    script: PathBuf,
    pwsh: String,
    /// Actual listening port (may differ from the requested `config.port`
    /// after a fallback) and the config file really in effect, handed to the
    /// supervisor so scripts never have to guess the port from the file.
    effective_port: u16,
    config_path: PathBuf,
    direct: bool,
    child: Mutex<Option<Child>>,
    current_pid: AtomicU32,
    spawn_count: AtomicU64,
    last_exit: Mutex<Option<LastExit>>,
    last_error: Mutex<String>,
    missing_logged: AtomicBool,
    stop: AtomicBool,
    managed: AtomicBool,
}

#[derive(Clone)]
pub struct TunnelManager {
    inner: Arc<Inner>,
}

impl TunnelManager {
    pub fn new(name: impl Into<String>, script: String, pwsh: String, effective_port: u16, config_path: PathBuf) -> Self {
        let name = name.into();
        let name = if name.trim().is_empty() { "tunnel".to_string() } else { name.trim().to_string() };
        let pwsh_trimmed = pwsh.trim().to_string();
        // On Unix an explicit existing PowerShell means "run the script under
        // PowerShell" (PowerShell 7 can be installed on Linux). Otherwise run
        // the script directly so bash/sh tunnel supervisors need no PowerShell.
        let direct = if cfg!(unix) {
            if pwsh_trimmed.is_empty() {
                true
            } else {
                !std::path::Path::new(&pwsh_trimmed).exists()
            }
        } else {
            false
        };
        let pwsh = if !pwsh_trimmed.is_empty() {
            pwsh_trimmed
        } else {
            std::env::var("DSH_REMOTE_PWSH").unwrap_or_else(|_| "pwsh.exe".to_string())
        };
        Self {
            inner: Arc::new(Inner {
                name,
                script: PathBuf::from(script),
                pwsh,
                effective_port,
                config_path,
                direct,
                child: Mutex::new(None),
                current_pid: AtomicU32::new(0),
                spawn_count: AtomicU64::new(0),
                last_exit: Mutex::new(None),
                last_error: Mutex::new(String::new()),
                missing_logged: AtomicBool::new(false),
                stop: AtomicBool::new(false),
                managed: AtomicBool::new(false),
            }),
        }
    }

    pub fn configured(&self) -> bool {
        !self.inner.script.as_os_str().is_empty()
    }

    /// Start the background supervisor. It keeps one PowerShell supervisor
    /// alive; the supervisor itself reconnects SSH and follows port changes.
    pub fn start(&self) {
        if !self.configured() || self.inner.managed.swap(true, Ordering::SeqCst) {
            return;
        }
        let this = self.clone();
        tokio::spawn(async move {
            loop {
                if this.inner.stop.load(Ordering::SeqCst) {
                    break;
                }
                this.ensure_child();
                tokio::time::sleep(Duration::from_millis(3000)).await;
            }
        });
    }

    fn ensure_child(&self) {
        if self.inner.stop.load(Ordering::SeqCst) || !self.configured() {
            return;
        }
        {
            let mut guard = self.inner.child.lock().unwrap();
            if let Some(child) = guard.as_mut() {
                match child.try_wait() {
                    Ok(Some(status)) => {
                        let code = status.code();
                        eprintln!("[tunnel] supervisor exited (code={code:?}); retrying in 3s");
                        *self.inner.last_exit.lock().unwrap() = Some(LastExit {
                            code,
                            at: crate::config::iso_now(),
                        });
                        *guard = None;
                        self.inner.current_pid.store(0, Ordering::SeqCst);
                    }
                    Ok(None) => return,
                    Err(err) => {
                        eprintln!("[tunnel] try_wait failed: {err}");
                        return;
                    }
                }
            }
        }

        if !self.inner.script.exists() {
            *self.inner.last_error.lock().unwrap() =
                format!("隧道监督脚本不存在: {}", self.inner.script.display());
            if !self.inner.missing_logged.swap(true, Ordering::SeqCst) {
                eprintln!("[tunnel] {}", self.inner.last_error.lock().unwrap());
            }
            return;
        }
        self.inner.missing_logged.store(false, Ordering::SeqCst);

        let mut cmd = if self.inner.direct {
            #[cfg(unix)]
            {
                match unix_script_runner(&self.inner.script) {
                    Some(interpreter) => {
                        let mut c = Command::new(interpreter);
                        c.arg(&self.inner.script).arg("-ParentPid").arg(std::process::id().to_string());
                        c
                    }
                    None => {
                        let mut c = Command::new(&self.inner.script);
                        c.arg("-ParentPid").arg(std::process::id().to_string());
                        c
                    }
                }
            }
            #[cfg(not(unix))]
            {
                Command::new(&self.inner.script)
            }
        } else {
            let mut c = Command::new(&self.inner.pwsh);
            c.arg("-NoProfile")
                .arg("-ExecutionPolicy")
                .arg("Bypass")
                .arg("-WindowStyle")
                .arg("Hidden")
                .arg("-File")
                .arg(&self.inner.script)
                .arg("-ParentPid")
                .arg(std::process::id().to_string());
            c
        };
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        cmd.env("DSH_REMOTE_EFFECTIVE_PORT", self.inner.effective_port.to_string());
        cmd.env("DSH_REMOTE_CONFIG_PATH", &self.inner.config_path);
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);
        // On Unix put the supervisor in its own process group so the whole
        // tree (bash -> ssh / cloudflared) can be signalled together.
        #[cfg(unix)]
        unsafe {
            use std::os::unix::process::CommandExt;
            cmd.pre_exec(|| {
                if libc::setpgid(0, 0) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        match cmd.spawn() {
            Ok(child) => {
                self.inner.current_pid.store(child.id(), Ordering::SeqCst);
                self.inner.spawn_count.fetch_add(1, Ordering::SeqCst);
                *self.inner.last_error.lock().unwrap() = String::new();
                eprintln!(
                    "[tunnel] spawned supervisor pid={} script={}",
                    child.id(),
                    self.inner.script.display()
                );
                *self.inner.child.lock().unwrap() = Some(child);
            }
            Err(err) => {
                *self.inner.last_error.lock().unwrap() = format!("启动隧道监督器失败: {err}");
                eprintln!("[tunnel] spawn failed: {err}");
            }
        }
    }

    /// Kill the PowerShell supervisor and its ssh.exe child (process tree).
    pub fn kill_now(&self) {
        let pid = self.inner.current_pid.swap(0, Ordering::SeqCst);
        if pid != 0 {
            kill_pid_tree(pid);
        }
        if let Some(mut child) = self.inner.child.lock().unwrap().take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    pub fn status(&self) -> serde_json::Value {
        let active = self.inner.current_pid.load(Ordering::SeqCst) != 0;
        let last_exit = self.inner.last_exit.lock().unwrap().clone();
        json!({
            "name": self.inner.name,
            "configured": self.configured(),
            "script": self.inner.script.to_string_lossy(),
            "managed": self.inner.managed.load(Ordering::SeqCst),
            "active": active,
            "pid": if active { self.inner.current_pid.load(Ordering::SeqCst) } else { 0 },
            "parentPid": std::process::id(),
            "spawnCount": self.inner.spawn_count.load(Ordering::SeqCst),
            "lastExit": last_exit.map(|e| json!({"code": e.code, "at": e.at})),
            "lastError": self.inner.last_error.lock().unwrap().clone(),
        })
    }
}

/// Kill the supervisor and its children. Windows uses taskkill /T; Unix
/// signals the supervisor's process group (created with setpgid above), then
/// falls back to plain signals if the group is gone.
pub fn kill_pid_tree(pid: u32) {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("taskkill");
        cmd.arg("/PID")
            .arg(pid.to_string())
            .arg("/T")
            .arg("/F")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        cmd.creation_flags(CREATE_NO_WINDOW);
        let _ = cmd.status();
    }
    #[cfg(unix)]
    unsafe {
        let target = -(pid as i32);
        if libc::kill(target, libc::SIGTERM) != 0 {
            libc::kill(pid as i32, libc::SIGTERM);
        }
        for _ in 0..20 {
            if libc::kill(target, 0) != 0 && libc::kill(pid as i32, 0) != 0 {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        if libc::kill(target, libc::SIGKILL) != 0 {
            libc::kill(pid as i32, libc::SIGKILL);
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
    }
}

/// Watch the DSH/plugin parent process. If it disappears without disposing the
/// core (crash/force quit), close every tunnel supervisor and exit so remote
/// access does not linger after DSH is gone.
pub fn watch_parent(parent_pid: u32, tunnels: Vec<TunnelManager>) {
    if parent_pid == 0 {
        return;
    }
    std::thread::spawn(move || {
        #[cfg(windows)]
        {
            use windows_sys::Win32::Foundation::CloseHandle;
            use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject};
            const SYNCHRONIZE: u32 = 0x0010_0000;
            let handle = unsafe { OpenProcess(SYNCHRONIZE, 0, parent_pid) };
            if handle.is_null() {
                eprintln!("[core] parent process {parent_pid} not found; shutting down");
                for tunnel in &tunnels {
                    tunnel.kill_now();
                }
                std::process::exit(0);
            }
            unsafe {
                WaitForSingleObject(handle, u32::MAX);
                CloseHandle(handle);
            }
            eprintln!("[core] parent process {parent_pid} exited; closing tunnels and shutting down");
            for tunnel in &tunnels {
                tunnel.kill_now();
            }
            std::process::exit(0);
        }
        #[cfg(unix)]
        {
            // On Unix the parent typically dies before we notice; poll and
            // verify the pid still refers to our parent (avoid pid reuse).
            let parent = parent_pid as i32;
            let mut checks = 0u64;
            loop {
                std::thread::sleep(Duration::from_millis(500));
                checks += 1;
                let alive = unsafe { libc::kill(parent, 0) == 0 }
                    || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM);
                if !alive {
                    break;
                }
                // Linux: confirm /proc/<pid>/stat still exists (zombie counts as dead only after reaped;
                // reparenting makes getppid() != parent anyway).
                if checks >= 2 {
                    let ppid = unsafe { libc::getppid() };
                    if ppid != parent && parent != 1 {
                        // We have been reparented: our original parent is gone.
                        break;
                    }
                }
            }
            eprintln!("[core] parent process {parent_pid} exited; closing tunnels and shutting down");
            for tunnel in &tunnels {
                tunnel.kill_now();
            }
            std::process::exit(0);
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = (parent_pid, tunnels);
        }
    });
}
