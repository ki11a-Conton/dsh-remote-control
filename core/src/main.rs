mod config;
mod pages;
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
use config::{iso_now, now_ms, parse_iso_ms, random_digits6, read_keep_awake_override, write_atomic, Config, State};
use http::Request;
use http_body_util::combinators::BoxBody;
use hyper::body::Incoming;
use hyper::server::conn::http1 as server_http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::convert::Infallible;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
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
/// `proxy` (HTTP + WebSocket), `state` (persistence, address discovery).
pub(crate) struct App {
    pub(crate) data_dir: PathBuf,
    pub(crate) config_path: PathBuf,
    pub(crate) state_path: PathBuf,
    pub(crate) config: Config,
    pub(crate) power: power::PowerManager,
    pub(crate) upstream: Upstream,
    pub(crate) state: Mutex<State>,
    pub(crate) failures: Mutex<HashMap<String, FailEntry>>,
    pub(crate) ticket_url: String,
    pub(crate) ticket_secret: String,
    pub(crate) ticket_cache: Mutex<Option<String>>,
    pub(crate) admin_secret: String,
    pub(crate) public_entries: Vec<PublicEntry>,
    pub(crate) advertised: Vec<AddrEntry>,
    pub(crate) bound_port: u16,
    pub(crate) running: bool,
    pub(crate) errors: Vec<String>,
    pub(crate) warnings: Vec<String>,
    pub(crate) tunnels: Vec<TunnelManager>,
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
    let token = app.state.lock().unwrap().pair_token.clone();
    let public_lines: Vec<String> = app
        .public_entries
        .iter()
        .map(|e| format!("  [外网] {}/", e.base))
        .collect();
    let lan_lines: Vec<String> = app
        .advertised
        .iter()
        .map(|e| format!("  [{}] http://{}:{}/", if e.kind == "tailscale" { "Tailscale" } else { "局域网" }, e.address, app.bound_port))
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
        lines.push("  (没有可用的访问地址; 检查 remote-control-config.json 的 bind/publicBaseUrl)".to_string());
    }
    lines.push(format!("已配对设备: {}", s.get("devices").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0)));
    lines.push(format!("配置文件: {}", app.config_path.display()));
    lines.push(format!("状态文件: {}", app.state_path.display()));
    lines.push(String::new());
    lines.push("--- 诊断 ---".to_string());
    for e in &app.errors {
        lines.push(format!("[error] {e}"));
    }
    for w in &app.warnings {
        lines.push(format!("[warn] {w}"));
    }
    lines.push(format!(
        "[info] rust-core pairTokenLength={} devices={} port={}",
        token.len(),
        app.state.lock().unwrap().devices.len(),
        app.bound_port
    ));
    let path = app.data_dir.join("remote-control-url.txt");
    if let Err(err) = write_atomic(&path, &format!("{}\n", lines.join("\n"))) {
        eprintln!("[core] write status file failed: {err}");
    }
}

#[tokio::main]
async fn main() {
    let home = std::env::var("DSH_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from(std::env::var("USERPROFILE").unwrap_or_else(|_| ".".to_string())).join(".dsh"));
    let _ = std::fs::create_dir_all(&home);
    let data_dir = resolve_data_dir(&home);
    if data_dir != home {
        eprintln!(
            "[core] home {} is not writable; using data directory {} for state",
            home.display(),
            data_dir.display()
        );
    }
    let mut config_path = home.join("remote-control-config.json");
    let config_write_path = if data_dir == home {
        config_path.clone()
    } else {
        data_dir.join("remote-control-config.json")
    };
    if !config_path.exists() && config_write_path.exists() {
        config_path = config_write_path.clone();
    }
    let primary_state_path = home.join("remote-control-state.json");
    let state_path = if data_dir == home {
        primary_state_path.clone()
    } else {
        data_dir.join("remote-control-state.json")
    };
    let fallback_upstream = std::env::var("DSH_REMOTE_UPSTREAM").unwrap_or_default();

    // ---- config ---------------------------------------------------------
    let mut config_root: Value = std::fs::read_to_string(&config_path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or_else(|| json!({}));
    let mut config_existed = config_path.exists();
    let config_value = if config_root.is_object() && config_root.get("config").is_some() {
        config_root.get("config").cloned().unwrap_or_else(|| json!({}))
    } else {
        config_root.clone()
    };
    let mut config: Config = serde_json::from_value(config_value).unwrap_or_default();
    config = config.normalize(&fallback_upstream);
    // Sandboxed DSH launches may give the core read-only access to the home
    // config file; in that case the panel toggle is stored in the writable
    // data directory and applied over the config here.
    let keep_awake_override_path = data_dir.join(config::KEEP_AWAKE_OVERRIDE_FILE);
    if let Some(enabled) = read_keep_awake_override(&keep_awake_override_path) {
        config.keep_awake = enabled;
    }
    if !config_root.is_object() || config_root.get("config").is_none() {
        config_root = json!({});
        config_existed = false;
    }
    let mut config_dirty = !config_existed;
    if config.access_code_enabled && config.access_code.is_empty() {
        config.access_code = random_digits6();
        config_dirty = true;
    }

    // ---- state ----------------------------------------------------------
    let primary_state = load_state_at(&primary_state_path);
    let mut state: State = if data_dir == home {
        primary_state.unwrap_or_default()
    } else {
        match (primary_state, load_state_at(&state_path)) {
            (Some(primary), Some(fallback)) => merge_states(primary, fallback),
            (Some(primary), None) => primary,
            (None, Some(fallback)) => fallback,
            (None, None) => State::default(),
        }
    };
    let mut state_dirty = data_dir != home;
    state.version = 1;
    state.devices.retain(|d| !d.id.is_empty() && !d.token_hash.is_empty() && !d.created_at.is_empty());
    if state.devices.iter().any(|d| d.last_seen_at.is_empty()) {
        for d in state.devices.iter_mut() {
            if d.last_seen_at.is_empty() {
                d.last_seen_at = d.created_at.clone();
            }
        }
        state_dirty = true;
    }
    let max_age_ms = (config.device_max_age_days as i64) * 24 * 60 * 60 * 1000;
    let now = now_ms();
    let before = state.devices.len();
    state.devices.retain(|d| {
        parse_iso_ms(&d.last_seen_at).or_else(|| parse_iso_ms(&d.created_at)).map(|t| now - t <= max_age_ms).unwrap_or(false)
    });
    if state.devices.len() != before {
        state_dirty = true;
    }
    if state.pair_token.is_empty() || state.pair_expires_at <= now {
        rotate_pair_token(&config, &mut state);
        state_dirty = true;
    }

    // ---- upstream -------------------------------------------------------
    let upstream_raw = if config.upstream.is_empty() { fallback_upstream.clone() } else { config.upstream.clone() };
    let upstream = match parse_upstream(&upstream_raw) {
        Ok(u) => u,
        Err(err) => {
            eprintln!("[core] {err} (DSH_REMOTE_UPSTREAM={upstream_raw:?})");
            std::process::exit(2);
        }
    };

    let public_entries = build_public_entries(&config);
    let state_mutex = Mutex::new(state);
    let errors: Vec<String> = Vec::new();

    // We need an App to save configs; build a provisional tunnel-independent
    // piece first, then fill binding state. Simpler: create the tunnel and App
    // after binding, but save config with a temporary helper if needed.
    // Bind remote listeners first using only config and upstream.
    let (listen_ips, mut advertised, mut warnings) = resolve_address_plan(&config);
    let ticket_url = std::env::var("DSH_REMOTE_TICKET_URL").unwrap_or_default();
    let ticket_secret = std::env::var("DSH_REMOTE_TICKET_SECRET").unwrap_or_default();
    let admin_secret = std::env::var("DSH_REMOTE_ADMIN_SECRET").unwrap_or_default();
    let parent_pid: u32 = std::env::var("DSH_REMOTE_PARENT_PID").ok().and_then(|s| s.parse().ok()).unwrap_or(0);
    let mut tunnel_managers: Vec<TunnelManager> = Vec::new();
    let primary_script = config.tunnel_script.clone();
    if !primary_script.trim().is_empty() {
        tunnel_managers.push(TunnelManager::new("primary", primary_script, config.tunnel_pwsh.clone()));
    }
    for entry in &config.tunnels {
        tunnel_managers.push(TunnelManager::new(entry.name.clone(), entry.script.clone(), entry.pwsh.clone()));
    }

    let mut remote_listeners: Vec<TcpListener> = Vec::new();
    let mut bound_port: u16 = 0;
    let mut running = false;
    let mut errors = errors;

    if !config.enabled {
        // No remote listener, no tunnel; admin surface remains available.
    } else {
        let mut wanted = if config.port == 0 {
            free_port().await.unwrap_or(config::DEFAULT_PORT)
        } else {
            config.port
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
                        config.port = next;
                        config_dirty = true;
                        continue;
                    }
                }
                errors.push(format!("监听失败：{}", last_err.map(|e| e.to_string()).unwrap_or_else(|| "address in use".to_string())));
                break;
            }
            if listeners.is_empty() {
                errors.push(format!("监听失败：{}", last_err.map(|e| e.to_string()).unwrap_or_else(|| "no address could be bound".to_string())));
                break;
            }
            remote_listeners = listeners;
            bound_port = remote_listeners[0].local_addr().map(|a| a.port()).unwrap_or(wanted);
            // Only advertise addresses that actually bound (wildcard binds all).
            let wildcard = listen_ips.iter().any(|ip| ip.is_unspecified());
            if !wildcard {
                advertised.retain(|a| a.address.parse::<std::net::IpAddr>().ok().map(|ip| bound_ips.contains(&ip)).unwrap_or(false));
            }
            if config.port != bound_port {
                config.port = bound_port;
                config_dirty = true;
            }
            running = true;
            bound = true;
            break;
        }
        if !bound && bound_port == 0 {
            advertised.clear();
        }
    }

    if config_dirty {
        let mut root = config_root.clone();
        if !root.is_object() {
            root = json!({});
        }
        if let Some(obj) = root.as_object_mut() {
            obj.insert("version".to_string(), json!(1));
            obj.insert("updatedAt".to_string(), json!(iso_now()));
            obj.insert("config".to_string(), serde_json::to_value(&config).unwrap_or(json!({})));
        }
        let text = format!("{}\n", serde_json::to_string_pretty(&root).unwrap_or_else(|_| "{}".to_string()));
        if let Err(err) = write_atomic(&config_write_path, &text) {
            eprintln!("[core] write config failed: {err}");
        }
    }
    if state_dirty {
        let value = serde_json::to_value(&*state_mutex.lock().unwrap()).unwrap_or_else(|_| json!({}));
        let text = format!("{}\n", serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".to_string()));
        if let Err(err) = write_atomic(&state_path, &text) {
            eprintln!("[core] write state failed: {err}");
        }
    }

    // Resolve the config file actually in effect: when the DSH home is
    // read-only and had no config, startup just wrote it to the data dir.
    if !config_path.exists() && config_write_path.exists() {
        config_path = config_write_path.clone();
    }
    let power = power::PowerManager::new(config_path.clone(), keep_awake_override_path.clone(), config.clone());

    // Apply the persisted keep-awake intent once the listeners and the
    // config are final. Never writes the config and never blocks startup.
    if config.enabled && running && config.keep_awake {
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
        data_dir,
        config_path,
        state_path,
        config,
        power,
        upstream,
        state: state_mutex,
        failures: Mutex::new(HashMap::new()),
        ticket_url,
        ticket_secret,
        ticket_cache: Mutex::new(None),
        admin_secret,
        public_entries,
        advertised,
        bound_port,
        running,
        errors,
        warnings,
        tunnels: tunnel_managers.clone(),
    });

    if app.config.enabled && running {
        for tunnel in &tunnel_managers {
            tunnel.start();
        }
        tunnel::watch_parent(parent_pid, tunnel_managers.clone());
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

    write_status_file(&app);
    // Ready line: Node wrapper reads this from stdout to learn the internal
    // admin port. Do not print anything else to stdout.
    println!(
        "{}",
        json!({
            "ready": true,
            "adminPort": admin_port,
            "proxyPort": app.bound_port,
            "running": app.running,
            "upstream": app.upstream.origin,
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
