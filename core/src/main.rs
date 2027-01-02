mod config;
mod config_api;
mod config_store;
mod pages;
mod paths;
mod power;
mod proxy;
mod request;
mod state;
mod tunnel;
// Keep `auth` declared LAST. Module declaration order affects codegen-unit
// layout, and with this toolchain (rust-lld on x86_64-pc-windows-gnu) declaring
// `auth` before the other modules produced a binary that died with
// STATUS_ACCESS_VIOLATION before `main` ran. Verified 3x both ways with an
// otherwise identical tree; moving only this one line fixes it.
mod auth;

use bytes::Bytes;
use config::{iso_now, now_ms, parse_iso_ms, write_atomic, Config, State};
use config_store::RuntimeConfig;
use http::Request;
use http_body_util::combinators::BoxBody;
use hyper::body::Incoming;
use hyper::server::conn::http1 as server_http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;
use tokio::net::TcpListener;
use tunnel::TunnelManager;
use auth::*;
use request::*;
use state::*;

pub(crate) const NS: &str = "/__remote_control__";
pub(crate) const DEVICE_COOKIE: &str = "dsh_rc_device";
pub(crate) const MAX_PAIR_BODY: usize = 16 * 1024;
pub(crate) const MAX_REQUEST_BODY: usize = 128 * 1024 * 1024;
pub(crate) const PIN_MAX_FAILURES: u32 = 5;
pub(crate) const PIN_LOCK_WINDOW_MS: i64 = 10 * 60 * 1000;

pub(crate) type BoxError = Box<dyn std::error::Error + Send + Sync>;
pub(crate) type BoxBodyType = BoxBody<Bytes, BoxError>;

#[derive(Clone, Debug)]
pub(crate) struct Upstream {
    pub(crate) origin: String,
    pub(crate) host: String,
    pub(crate) hostname: String,
    pub(crate) port: u16,
    pub(crate) authority: String,
}

#[derive(Clone, Debug)]
pub(crate) struct PublicEntry {
    pub(crate) base: String,
    pub(crate) host: String,
    pub(crate) label: String,
}

#[derive(Clone, Debug)]
pub(crate) struct AddrEntry {
    pub(crate) address: String,
    pub(crate) kind: String,
    pub(crate) label: String,
}

#[derive(Clone, Debug)]
pub(crate) struct FailEntry {
    pub(crate) count: u32,
    pub(crate) first_ms: i64,
    pub(crate) until_ms: i64,
}

/// Shared runtime state for the core. The modules under `core/src/` each own
/// one concern and reach into this through `&Arc<App>`:
/// `request` (classification + forwarding), `auth` (pairing, tickets, admin),
/// `proxy` (HTTP + WebSocket), `state` (persistence, address discovery),
/// `config_store` / `config_api` (single-writer config transactions + views).
pub(crate) struct App {
    /// Every file this run writes is a name inside this directory.
    pub(crate) paths: paths::Paths,
    pub(crate) config_path: PathBuf,
    pub(crate) override_path: PathBuf,
    pub(crate) state_path: PathBuf,
    /// Live snapshot: config + derived public entries + active bytes, swapped
    /// together under `config_lock` so requests never see a torn mix.
    pub(crate) runtime: RwLock<RuntimeConfig>,
    pub(crate) power: power::PowerManager,
    pub(crate) upstream: Upstream,
    /// "config" | "env" | "default" (env fallback is never persisted).
    pub(crate) upstream_source: String,
    pub(crate) state: Mutex<State>,
    pub(crate) failures: Mutex<HashMap<String, FailEntry>>,
    pub(crate) ticket_url: String,
    pub(crate) ticket_secret: String,
    pub(crate) ticket_cache: Mutex<Option<String>>,
    pub(crate) admin_secret: String,
    pub(crate) advertised: Vec<AddrEntry>,
    pub(crate) bound_port: u16,
    pub(crate) running: bool,
    pub(crate) errors: Vec<String>,
    /// Mutable after startup: a state write that fails later must reach
    /// `/status` without a restart. One list, one place.
    pub(crate) warnings: Mutex<Vec<String>>,
    /// Structured startup issues (currently listen-failed) merged into /status.
    pub(crate) startup_issues: Vec<Value>,
    pub(crate) tunnels: Vec<TunnelManager>,
    /// Serializes every config write, keep-awake write and state rotation.
    /// Lock order: `power.inner -> config_lock -> runtime(RwLock)`.
    pub(crate) config_lock: Mutex<()>,
    /// Cached create-delete write probe; refreshed on the next write failure.
    pub(crate) writable: AtomicBool,
    /// Whole-document invalid at startup: admin-only safe mode (no remote
    /// listener, no tunnels, no access code, no keep-awake request).
    pub(crate) invalid_mode: bool,
    /// Read-only home keeps the keep-awake override file effective.
    pub(crate) keep_awake_override_active: AtomicBool,
}

impl App {
    pub(crate) fn runtime_snapshot(&self) -> RuntimeConfig {
        config_store::runtime_snapshot(self)
    }

    pub(crate) fn warnings(&self) -> Vec<String> {
        self.warnings.lock().unwrap().clone()
    }

    /// Replace every warning carrying `code` (the part before `:`) with this
    /// one, so a condition that repeats or clears never piles up duplicates.
    pub(crate) fn set_warning(&self, code: &str, message: &str) {
        let mut warnings = self.warnings.lock().unwrap();
        warnings.retain(|w| warning_code(w) != code);
        warnings.push(format!("{code}: {message}"));
    }

    pub(crate) fn clear_warning(&self, code: &str) {
        let mut warnings = self.warnings.lock().unwrap();
        warnings.retain(|w| warning_code(w) != code);
    }

    /// `/keep-awake` handler: acquire/release the OS request, then persist
    /// through the ConfigStore transaction. Lock order: power.inner ->
    /// config_lock -> runtime.
    pub(crate) fn set_keep_awake(&self, want: bool) -> Result<(), power::PowerError> {
        self.power
            .set_keep_awake_with(want, |value| config_api::persist_keep_awake(self, value))
    }
}

/// Warning codes are the prefix before the first `:`, so the message after it
/// can stay a full sentence in the user's language.
fn warning_code(warning: &str) -> &str {
    warning.split(':').next().unwrap_or(warning)
}

// ---------------------------------------------------------------------------
// config / state persistence
// ---------------------------------------------------------------------------








// ---------------------------------------------------------------------------
// pair / auth helpers
// ---------------------------------------------------------------------------









// ---------------------------------------------------------------------------
// ticket callback
// ---------------------------------------------------------------------------



// ---------------------------------------------------------------------------
// status / admin API
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// pair pages / pairing flow
// ---------------------------------------------------------------------------








// ---------------------------------------------------------------------------
// HTTP proxy
// ---------------------------------------------------------------------------







// ---------------------------------------------------------------------------
// WebSocket proxy (raw TCP splice to preserve frames exactly)
// ---------------------------------------------------------------------------





// ---------------------------------------------------------------------------
// bootstrap
// ---------------------------------------------------------------------------

async fn serve_listener(listener: TcpListener, app: Arc<App>, admin: bool) {
    loop {
        let (stream, peer) = match listener.accept().await {
            Ok(v) => v,
            Err(err) => {
                eprintln!("[core] accept failed: {err}");
                tokio::time::sleep(Duration::from_millis(200)).await;
                continue;
            }
        };
        let app = app.clone();
        tokio::spawn(async move {
            let io = TokioIo::new(stream);
            let service = service_fn(move |req: Request<Incoming>| {
                let app = app.clone();
                async move {
                    let response = if admin {
                        handle_admin(req, app).await
                    } else {
                        handle_remote_request(req, peer, app).await
                    };
                    Ok::<_, Infallible>(response)
                }
            });
            if let Err(err) = server_http1::Builder::new()
                .serve_connection(io, service)
                .with_upgrades()
                .await
            {
                let text = err.to_string();
                if !text.contains("closed") && !text.contains("reset") && !text.contains("gone") {
                    eprintln!("[core] connection error: {text}");
                }
            }
        });
    }
}

fn write_status_file(app: &App) {
    let s = status_value(app);
    let snap = app.runtime_snapshot();
    let token_len = app.state.lock().unwrap().pair_token.len();
    let device_count = app.state.lock().unwrap().devices.len();
    let public_lines: Vec<String> = snap
        .public_entries
        .iter()
        .map(|e| format!("  [外网] {}/", e.base))
        .collect();
    let lan_lines: Vec<String> = app
        .advertised
        .iter()
        .map(|e| {
            format!(
                "  [{}] http://{}:{}/",
                if e.kind == "tailscale" { "Tailscale" } else { "局域网" },
                e.address,
                app.bound_port
            )
        })
        .collect();
    let mut lines = vec![
        "# dsh-remote-control 状态（本文件含访问入口地址，别外传）".to_string(),
        format!("# 更新时间: {}", iso_now()),
        String::new(),
        format!("电脑管理页（仅本机）: {}{NS}/admin", app.upstream.origin),
        format!("上游: {}", app.upstream.origin),
        format!("已监听端口: {}", app.bound_port),
        "访问入口:".to_string(),
    ];
    lines.extend(public_lines);
    lines.extend(lan_lines);
    if lines.last().map(|l| l == "访问入口:").unwrap_or(false) {
        lines.push("  (没有可用的访问地址; 检查 config.json 的 bind/publicBaseUrl)".to_string());
    }
    lines.push(format!(
        "已配对设备: {}",
        s.get("devices").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0)
    ));
    lines.push(format!("配置文件: {}", app.config_path.display()));
    lines.push(format!("状态文件: {}", app.state_path.display()));
    lines.push(String::new());
    lines.push("--- 诊断 ---".to_string());
    for e in &app.errors {
        lines.push(format!("[error] {e}"));
    }
    for w in app.warnings() {
        lines.push(format!("[warn] {w}"));
    }
    lines.push(format!(
        "[info] rust-core pairTokenLength={} devices={} port={}",
        token_len, device_count, app.bound_port
    ));
    let path = app.paths.url();
    if let Err(err) = write_atomic(&path, &format!("{}\n", lines.join("\n"))) {
        eprintln!("[core] write status file failed: {err}");
    }
}

/// Say where this run keeps its files when that is not the home's own base: a
/// read-only home and a home this user does not own have different fixes.
fn report_base_layer(home: &Path, paths: &paths::Paths) {
    match paths.layer() {
        paths::Layer::Home => {}
        paths::Layer::Unusable => eprintln!(
            "[core] no state directory is private to this user; state updates will not be saved ({})",
            home.display()
        ),
        _ => {
            // A home this user can write still falls back when the plugin
            // directory name is taken by a file or a link; calling that "not
            // writable" sends the user hunting for a permission problem.
            let base = paths::home_base(home);
            let why = if base.exists() {
                format!("{} is not a usable directory", base.display())
            } else {
                format!("home {} is not writable", home.display())
            };
            eprintln!("[core] {why}; using data directory {} for state", paths.base().display());
        }
    }
}

#[tokio::main]
async fn main() {
    let home = std::env::var("DSH_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from(std::env::var("USERPROFILE").unwrap_or_else(|_| ".".to_string())).join(".dsh"));
    let _ = std::fs::create_dir_all(&home);
    // A home reached through a link or junction resolves to the directory it
    // really names, and that directory is still this run's home: compare the
    // resolved form, or a linked home would be reported as unwritable and its
    // state rewritten on every start.
    let home_dir = trusted_home_dir(&home);
    let known_home = home_dir.clone().unwrap_or_else(|| home.clone());
    // Resolving the base also moves an older install onto it, so every read
    // below already sees the one layout this build uses.
    let paths = paths::Paths::resolve(&home);
    report_base_layer(&known_home, &paths);
    let fallback_upstream = std::env::var("DSH_REMOTE_UPSTREAM").unwrap_or_default();

    // The base inside a writable home holds the config; when the base had to be
    // another layer (read-only home), a valid home config is seeded into it once
    // so panel saves continue to work there.
    let config_path = config_store::resolve_effective_config_path(&paths, &known_home);
    let keep_awake_override_path = paths.keep_awake();
    let writable_initial = config_store::probe_writable(&config_path);

    // ---- config ---------------------------------------------------------
    // Startup performs only first creation / empty-access-code generation /
    // override adoption (when writable), never a port fallback write-back and
    // never an overwrite of an invalid file.
    let mut startup = config_store::load_startup_config(
        &config_path,
        &keep_awake_override_path,
        &paths.backups(),
        writable_initial,
    );
    if let Some(pe) = &startup.parse_error {
        eprintln!("[core] config invalid (line {} column {}): {}", pe.line, pe.column, pe.message);
    }
    if let Some(copy) = &startup.corrupt_copy {
        eprintln!("[core] saved corrupt config copy: {}", copy.display());
    }
    let config_file_path = config_path.clone();
    let mut warnings: Vec<String> = std::mem::take(&mut startup.warnings);
    let invalid_mode = startup.invalid_mode;
    let mut startup_issues: Vec<Value> = Vec::new();
    let config: Config = startup.config;
    let active_raw_bytes = std::mem::take(&mut startup.active_raw_bytes);
    let active_revision = std::mem::take(&mut startup.active_revision);
    let keep_awake_override_active = startup.keep_awake_override_active;

    // ---- state ----------------------------------------------------------
    let state_path = paths.state();
    // Any leftover state from an earlier run is folded in on every start, not
    // only while the home is unwritable; otherwise a revoke written to the
    // fallback would be ignored once the home becomes writable again.
    let leftovers = state_candidates(&home, &state_path);
    let home_tag = state_home_tag(&home);
    let (mut state, consumed) = load_merged_state(&state_path, &leftovers, &home_tag);
    let mut state_dirty = (paths.layer() != paths::Layer::Home || !consumed.is_empty()) && !invalid_mode;
    if state.home != home_tag {
        state.home = home_tag;
        state_dirty = state_dirty || !invalid_mode;
    }
    state.version = 1;
    if invalid_mode {
        // Safe mode: admin-only, no config-derived state cleanup or token write.
        state_dirty = false;
    } else {
        state.devices.retain(|d| !d.id.is_empty() && !d.token_hash.is_empty() && !d.created_at.is_empty());
        if state.devices.iter().any(|d| d.last_seen_at.is_empty()) {
            for d in state.devices.iter_mut() {
                if d.last_seen_at.is_empty() {
                    d.last_seen_at = d.created_at.clone();
                }
            }
            state_dirty = true;
        }
        // Server-side device cleanup still happens only at kernel startup.
        let max_age_ms = (config.device_max_age_days as i64) * 24 * 60 * 60 * 1000;
        let now = now_ms();
        let before = state.devices.len();
        state.devices.retain(|d| {
            parse_iso_ms(&d.last_seen_at)
                .or_else(|| parse_iso_ms(&d.created_at))
                .map(|t| now - t <= max_age_ms)
                .unwrap_or(false)
        });
        if state.devices.len() != before {
            state_dirty = true;
        }
        let before_revoked = state.revoked.len();
        // A tombstone must outlive any device record it may still meet.
        let revoked_retention_ms = (90i64 * 24 * 60 * 60 * 1000).max(max_age_ms);
        state.revoked.retain(|_, stamp| now - *stamp <= revoked_retention_ms);
        if state.revoked.len() != before_revoked {
            state_dirty = true;
        }
        if state.pair_token.is_empty() || state.pair_expires_at <= now {
            rotate_pair_token(&config, &mut state);
            state_dirty = true;
        }
    }

    // ---- upstream -------------------------------------------------------
    // config.upstream is the persisted explicit value; DSH_REMOTE_UPSTREAM is
    // only an in-memory fallback and is never written back to the file.
    let (upstream_raw, upstream_source) = config.effective_upstream(&fallback_upstream);
    let upstream = match parse_upstream(&upstream_raw) {
        Ok(u) => u,
        Err(err) => {
            if invalid_mode {
                // Admin-only safe mode must always come up even without a
                // usable upstream (no remote listener exists to proxy).
                warnings.push("upstream-unavailable".to_string());
                Upstream {
                    origin: String::new(),
                    host: String::new(),
                    hostname: String::new(),
                    port: 0,
                    authority: String::new(),
                }
            } else {
                eprintln!(
                    "[core] {err} (DSH_REMOTE_UPSTREAM set={})",
                    !fallback_upstream.trim().is_empty()
                );
                std::process::exit(2);
            }
        }
    };

    let mut advertised: Vec<AddrEntry> = Vec::new();
    let ticket_url = std::env::var("DSH_REMOTE_TICKET_URL").unwrap_or_default();
    let ticket_secret = std::env::var("DSH_REMOTE_TICKET_SECRET").unwrap_or_default();
    let admin_secret = std::env::var("DSH_REMOTE_ADMIN_SECRET").unwrap_or_default();
    let parent_pid: u32 = std::env::var("DSH_REMOTE_PARENT_PID")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);

    // ---- remote listeners (startup only; no port write-back) ------------
    let mut remote_listeners: Vec<TcpListener> = Vec::new();
    let mut bound_port: u16 = 0;
    let mut running = false;
    let mut errors: Vec<String> = Vec::new();
    if config.enabled && !invalid_mode {
        let (listen_ips, mut plan_advertised, plan_warnings) = resolve_address_plan(&config);
        warnings.extend(plan_warnings);
        let requested = config.port;
        let mut wanted = if requested == 0 {
            free_port().await.unwrap_or(config::DEFAULT_PORT)
        } else {
            requested
        };
        let mut bound = false;
        for attempt in 0..4 {
            let mut listeners = Vec::new();
            let mut bound_ips: Vec<std::net::IpAddr> = Vec::new();
            let mut addr_in_use = false;
            let mut last_err: Option<std::io::Error> = None;
            for ip in &listen_ips {
                match TcpListener::bind((*ip, wanted)).await {
                    Ok(l) => {
                        listeners.push(l);
                        bound_ips.push(*ip);
                    }
                    Err(err) => {
                        let kind = err.kind();
                        if kind == std::io::ErrorKind::AddrInUse {
                            addr_in_use = true;
                            last_err = Some(err);
                            break;
                        }
                        warnings.push(format!("监听 {ip}:{wanted} 失败：{err}"));
                        last_err = Some(err);
                    }
                }
            }
            if addr_in_use {
                if attempt < 3 {
                    if let Some(next) = free_port().await {
                        wanted = next;
                        continue;
                    }
                }
                errors.push(format!(
                    "监听失败：{}",
                    last_err.map(|e| e.to_string()).unwrap_or_else(|| "address in use".to_string())
                ));
                break;
            }
            if listeners.is_empty() {
                errors.push(format!(
                    "监听失败：{}",
                    last_err
                        .map(|e| e.to_string())
                        .unwrap_or_else(|| "no address could be bound".to_string())
                ));
                break;
            }
            remote_listeners = listeners;
            bound_port = remote_listeners[0].local_addr().map(|a| a.port()).unwrap_or(wanted);
            // Only advertise addresses that actually bound (wildcard binds all).
            let wildcard = listen_ips.iter().any(|ip| ip.is_unspecified());
            if !wildcard {
                plan_advertised.retain(|a| {
                    a.address
                        .parse::<std::net::IpAddr>()
                        .ok()
                        .map(|ip| bound_ips.contains(&ip))
                        .unwrap_or(false)
                });
            }
            advertised = plan_advertised;
            running = true;
            bound = true;
            break;
        }
        if !bound {
            advertised.clear();
            startup_issues.push(json!({"code": "listen-failed", "level": "error", "params": {}}));
        }
    }

    // The same gate every later write passes: a directory another account can
    // write is never handed the pairing token, not even at startup.
    if state_dirty && !state_dir_is_trusted(&state_path) {
        warnings.push(format!("{STATE_NOT_SAVED}: 状态目录不可信，本次运行不会保存设备状态"));
    } else if state_dirty {
        let value = serde_json::to_value(&state).unwrap_or_else(|_| json!({}));
        let text = format!(
            "{}\n",
            serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".to_string())
        );
        match write_atomic(&state_path, &text) {
            Ok(()) => {
                // Once the authoritative file holds the merge, the leftovers
                // are stale copies that could otherwise resurrect deletions.
                if paths.layer() == paths::Layer::Home {
                    for path in &consumed {
                        if let Err(err) = std::fs::remove_file(path) {
                            eprintln!("[core] remove stale state failed {}: {err}", path.display());
                        }
                    }
                }
            }
            Err(err) => eprintln!("[core] write state failed: {err}"),
        }
    }

    // ---- tunnels (env carries the effective port and config path) -------
    let mut tunnel_managers: Vec<TunnelManager> = Vec::new();
    if !config.tunnel_script.trim().is_empty() {
        tunnel_managers.push(TunnelManager::new(
            "primary",
            config.tunnel_script.clone(),
            config.tunnel_pwsh.clone(),
            bound_port,
            config_file_path.clone(),
        ));
    }
    for entry in &config.tunnels {
        tunnel_managers.push(TunnelManager::new(
            entry.name.clone(),
            entry.script.clone(),
            entry.pwsh.clone(),
            bound_port,
            config_file_path.clone(),
        ));
    }

    let public_entries = build_public_entries(&config);
    let runtime = RuntimeConfig {
        config: config.clone(),
        public_entries,
        active_revision,
        active_raw_bytes: Arc::new(active_raw_bytes),
    };
    let power = power::PowerManager::new(
        config_file_path.clone(),
        keep_awake_override_path.clone(),
        paths.backups(),
        config.clone(),
    );

    // Apply the persisted keep-awake intent once the listeners and config are
    // final. Never writes the config and never blocks startup; skipped in the
    // invalid safe mode.
    if config.enabled && running && config.keep_awake && !invalid_mode {
        power.acquire_startup();
        let err = power.snapshot().error;
        if !err.is_empty() {
            eprintln!("[core] keep-awake unavailable: {err}");
        }
    }

    // ---- admin listener (loopback only) ---------------------------------
    let admin_listener = match TcpListener::bind(("127.0.0.1", 0)).await {
        Ok(l) => l,
        Err(err) => {
            eprintln!("[core] bind admin listener failed: {err}");
            std::process::exit(3);
        }
    };
    let admin_port = admin_listener.local_addr().map(|a| a.port()).unwrap_or(0);

    let app = Arc::new(App {
        paths,
        config_path,
        override_path: keep_awake_override_path,
        state_path,
        runtime: RwLock::new(runtime),
        power,
        upstream,
        upstream_source: upstream_source.to_string(),
        state: Mutex::new(state),
        failures: Mutex::new(HashMap::new()),
        ticket_url,
        ticket_secret,
        ticket_cache: Mutex::new(None),
        admin_secret,
        advertised,
        bound_port,
        running,
        errors,
        warnings: Mutex::new(warnings),
        startup_issues,
        tunnels: tunnel_managers.clone(),
        config_lock: Mutex::new(()),
        writable: AtomicBool::new(writable_initial),
        invalid_mode,
        keep_awake_override_active: AtomicBool::new(keep_awake_override_active),
    });

    if app.running {
        for tunnel in &tunnel_managers {
            tunnel.start();
        }
        #[cfg(unix)]
        {
            // DSH / the Node wrapper stop the core with SIGTERM on Unix.
            // Close every tunnel supervisor explicitly so nothing lingers.
            let signal_tunnels = tunnel_managers.clone();
            tokio::spawn(async move {
                use tokio::signal::unix::{signal, SignalKind};
                let mut term = match signal(SignalKind::terminate()) {
                    Ok(s) => s,
                    Err(_) => return,
                };
                let mut int = match signal(SignalKind::interrupt()) {
                    Ok(s) => s,
                    Err(_) => return,
                };
                tokio::select! {
                    _ = term.recv() => {}
                    _ = int.recv() => {}
                }
                eprintln!("[core] shutdown signal received; closing tunnels");
                for tunnel in &signal_tunnels {
                    tunnel.kill_now();
                }
                std::process::exit(0);
            });
        }
    }
    // Watch the parent even when no remote listener/tunnel is running: an
    // admin-only safe-mode or disabled core must not outlive DSH as an orphan.
    tunnel::watch_parent(parent_pid, tunnel_managers.clone());

    // stdin EOF is a convenient shutdown signal for the Node wrapper, but the
    // wrapper also kills our process tree. A parent watcher is the crash net.
    let app_admin = app.clone();
    tokio::spawn(async move {
        serve_listener(admin_listener, app_admin, true).await;
    });
    for listener in remote_listeners {
        let app_remote = app.clone();
        tokio::spawn(async move {
            serve_listener(listener, app_remote, false).await;
        });
    }

    if !app.invalid_mode {
        write_status_file(&app);
    }
    // Ready line: emitted only after every startup transaction finished and
    // activeRevision is final. Node wrapper reads this from stdout. Do not
    // print anything else to stdout.
    let snap = app.runtime_snapshot();
    println!(
        "{}",
        json!({
            "ready": true,
            "adminPort": admin_port,
            "proxyPort": app.bound_port,
            "requestedPort": snap.config.port,
            "effectivePort": app.bound_port,
            "running": app.running,
            "upstream": app.upstream.origin,
            "upstreamSource": app.upstream_source,
            "tunnelManaged": app.tunnels.iter().any(|t| t.status().get("managed").and_then(|v| v.as_bool()).unwrap_or(false)),
        })
    );
    use std::io::Write;
    let _ = std::io::stdout().flush();

    // Keep the process alive. The listener tasks and tunnel task do the work.
    loop {
        tokio::time::sleep(Duration::from_secs(3600)).await;
    }
}

#[cfg(test)]
pub(crate) mod test_support {
    use super::*;
    use crate::config::random_b64url;
    use std::path::Path;
    use std::sync::atomic::AtomicBool;

    pub(crate) fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dsh-remote-core-{}-{}-{}",
            tag,
            std::process::id(),
            random_b64url(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A directory that resolves to `target` but is not itself a real one: the
    /// only untrusted-but-readable location a one-account machine can stage
    /// without chmod or uid. Directory junctions need no privilege on Windows,
    /// so they back up a symlink that needs Developer Mode there.
    pub(crate) fn alias_to(target: &Path) -> Option<PathBuf> {
        let name = format!("alias-{}", crate::config::random_b64url(4).replace(['-', '_'], "x"));
        let link = target.with_file_name(name);
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, &link).ok()?;
        #[cfg(windows)]
        {
            if std::os::windows::fs::symlink_dir(target, &link).is_err() {
                let created = std::process::Command::new("cmd")
                    .args(["/C", "mklink", "/J"])
                    .arg(&link)
                    .arg(target)
                    .output()
                    .map(|out| out.status.success())
                    .unwrap_or(false);
                if !created {
                    return None;
                }
            }
        }
        Some(link)
    }

    /// Write the app's on-disk document and answer the bytes the live snapshot
    /// must act on: exactly what the file now holds.
    fn test_app_document(config_path: &Path, config: &Config, raw: Option<&[u8]>) -> Vec<u8> {
        let bytes = raw.map(|raw| raw.to_vec()).unwrap_or_else(|| {
            crate::config_store::first_document_bytes(config)
        });
        std::fs::write(config_path, &bytes).unwrap();
        bytes
    }

    /// Build an App backed by a temp directory and a fake power backend.
    /// `config` is the running snapshot; the disk file holds `raw` when given,
    /// otherwise the canonical first document of `config` (so state is
    /// in-sync out of the box).
    pub(crate) fn test_app(home: &Path, config: Config, raw: Option<&[u8]>) -> Arc<App> {
        let paths = crate::paths::Paths::at(home.to_path_buf());
        let config_path = paths.config();
        let active_bytes = test_app_document(&config_path, &config, raw);
        let revision = crate::config_store::revision_of(&active_bytes);
        let override_path = paths.keep_awake();
        let state_path = paths.state();
        let power = power::PowerManager::for_app_test(
            config_path.clone(),
            override_path.clone(),
            paths.backups(),
            config.clone(),
        );
        let runtime = RuntimeConfig {
            config: config.clone(),
            public_entries: build_public_entries(&config),
            active_revision: revision,
            active_raw_bytes: Arc::new(active_bytes),
        };
        Arc::new(App {
            paths,
            config_path,
            override_path,
            state_path,
            runtime: RwLock::new(runtime),
            power,
            upstream: parse_upstream("http://127.0.0.1:5433").unwrap(),
            upstream_source: "env".to_string(),
            state: Mutex::new(State {
                version: 1,
                pair_token: "test-pair-token".to_string(),
                pair_expires_at: now_ms() + 600_000,
                devices: Vec::new(),
                revoked: Default::default(),
                home: String::new(),
            }),
            failures: Mutex::new(HashMap::new()),
            ticket_url: String::new(),
            ticket_secret: String::new(),
            ticket_cache: Mutex::new(None),
            admin_secret: "test-admin-secret".to_string(),
            advertised: Vec::new(),
            bound_port: config.port,
            running: true,
            errors: Vec::new(),
            warnings: Mutex::new(Vec::new()),
            startup_issues: Vec::new(),
            tunnels: Vec::new(),
            config_lock: Mutex::new(()),
            writable: AtomicBool::new(true),
            invalid_mode: false,
            keep_awake_override_active: AtomicBool::new(false),
        })
    }

}
