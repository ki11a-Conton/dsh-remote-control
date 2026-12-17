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

#[derive(Clone, Debug)]
struct LastExit {
    code: Option<i32>,
    at: String,
}

struct Inner {
    name: String,
    script: PathBuf,
    pwsh: String,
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
    pub fn new(name: impl Into<String>, script: String, pwsh: String) -> Self {
        let name = name.into();
        let name = if name.trim().is_empty() { "tunnel".to_string() } else { name.trim().to_string() };
        let pwsh = if !pwsh.trim().is_empty() {
            pwsh
        } else {
            std::env::var("DSH_PHONE_REMOTE_PWSH").unwrap_or_else(|_| "pwsh.exe".to_string())
        };
        Self {
            inner: Arc::new(Inner {
                name,
                script: PathBuf::from(script),
                pwsh,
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

        let mut cmd = Command::new(&self.inner.pwsh);
        cmd.arg("-NoProfile")
            .arg("-ExecutionPolicy")
            .arg("Bypass")
            .arg("-WindowStyle")
            .arg("Hidden")
            .arg("-File")
            .arg(&self.inner.script)
            .arg("-ParentPid")
            .arg(std::process::id().to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);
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

    pub async fn stop(&self) {
        self.inner.stop.store(true, Ordering::SeqCst);
        self.kill_now();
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

pub fn kill_pid_tree(pid: u32) {
    let mut cmd = Command::new("taskkill");
    cmd.arg("/PID")
        .arg(pid.to_string())
        .arg("/T")
        .arg("/F")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let _ = cmd.status();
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
    });
}
