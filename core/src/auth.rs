//! Pairing, authentication, tickets and the loopback admin API.
//!
//! This is the remote-facing front door: the one-time pair token and the
//! access-code path (with its per-IP lockout), the device cookie that proves a
//! device is paired, the DSH ticket exchange that lets a paired device into the
//! web UI, and the loopback-only admin surface. `handle_remote_request` is the
//! single entry point every remote request goes through.

use crate::config::{hash_secret, iso_from_ms, iso_now, now_ms, parse_iso_ms, random_b64url, safe_equal, Config, Device};
use crate::proxy::{proxy_http, proxy_ws};
use crate::request::{
    append_token, client_ip, has_current_dsh_cookie, header_str, html_for_error, html_response,
    is_cross_site, is_cross_site_pair, is_navigation, is_websocket_upgrade, json_response, pair_page_options,
    parse_cookie_header, query_param, redirect, text_response, token_valid,
};
use crate::pages::{negotiate_lang, pair_page, ErrorCode, PairMessage, PairPageOptions};
use crate::state::{rotate_pair_token, save_state_file};
use crate::{App, BoxBodyType, FailEntry, MAX_PAIR_BODY, NS, PIN_LOCK_WINDOW_MS, PIN_MAX_FAILURES, DEVICE_COOKIE};
use http::header::{CONTENT_TYPE, HeaderValue};
use http::{HeaderMap, Method, Request, Response, StatusCode};
use http_body_util::{BodyExt, Limited};
use hyper::body::Incoming;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;

pub(crate) fn describe_user_agent(ua: &str) -> String {
    let device = if ua.contains("iPhone") {
        "iPhone"
    } else if ua.contains("iPad") {
        "iPad"
    } else if ua.contains("Android") {
        "Android"
    } else if ua.contains("Windows") {
        "Windows"
    } else if ua.contains("Mac OS X") || ua.contains("Macintosh") {
        "Mac"
    } else if ua.contains("Linux") {
        "Linux"
    } else {
        ""
    };
    let browser = if ua.contains("Edg/") {
        "Edge"
    } else if ua.contains("CriOS") || ua.contains("Chrome/") {
        "Chrome"
    } else if ua.contains("FxiOS") || ua.contains("Firefox/") {
        "Firefox"
    } else if ua.contains("Safari/") {
        "Safari"
    } else {
        ""
    };
    match (device.is_empty(), browser.is_empty()) {
        // Unknown user agents store an empty name; the panel shows a localized
        // fallback instead of persisting a language-specific default.
        (true, true) => String::new(),
        (true, false) => browser.to_string(),
        (false, true) => device.to_string(),
        (false, false) => format!("{device} · {browser}"),
    }
}

pub(crate) fn pair_url_for(_app: &App, base: &str, token: &str) -> String {
    format!("{base}{NS}/pair#t={token}")
}

pub(crate) fn lan_pair_url(app: &App, address: &str, token: &str) -> String {
    let host = if address.contains(':') && !address.starts_with('[') {
        format!("[{address}]")
    } else {
        address.to_string()
    };
    format!("http://{host}:{}{NS}/pair#t={token}", app.bound_port)
}

pub(crate) struct AuthDevice {
    pub id: String,
    pub panel_access: bool,
}

pub(crate) fn authenticate(app: &App, headers: &HeaderMap) -> Option<AuthDevice> {
    let raw = parse_cookie_header(header_str(headers, "cookie"), DEVICE_COOKIE)?;
    let at = raw.find('.')?;
    if at == 0 || at + 1 >= raw.len() {
        return None;
    }
    let id = raw[..at].to_string();
    let secret = &raw[at + 1..];
    let mut state = app.state.lock().unwrap();
    let idx = state.devices.iter().position(|d| d.id == id)?;
    if !safe_equal(&hash_secret(secret), &state.devices[idx].token_hash) {
        return None;
    }
    let panel_access = state.devices[idx].panel_access;
    let seen = parse_iso_ms(&state.devices[idx].last_seen_at)
        .or_else(|| parse_iso_ms(&state.devices[idx].created_at));
    let now = now_ms();
    let mut changed = false;
    if seen.map(|t| now - t > 60_000).unwrap_or(true) {
        state.devices[idx].last_seen_at = iso_now();
        changed = true;
    }
    if changed {
        save_state_file(app, &state);
    }
    Some(AuthDevice { id, panel_access })
}

pub(crate) fn rotate_pair_token_and_save(app: &App) {
    let snap = app.runtime_snapshot();
    let mut state = app.state.lock().unwrap();
    rotate_pair_token(&snap.config, &mut state);
    save_state_file(app, &state);
}

fn next_panel_stamp(state: &crate::config::State) -> i64 {
    let max_device = state.devices.iter().map(|d| d.panel_access_updated_at).max().unwrap_or(0);
    let max_revoked = state.revoked.values().copied().max().unwrap_or(0);
    now_ms().max(max_device.max(max_revoked).saturating_add(1))
}

pub(crate) fn revoke_device(app: &App, id: &str) {
    let mut state = app.state.lock().unwrap();
    let Some(device) = state.devices.iter().find(|d| d.id == id).cloned() else {
        return;
    };
    state.devices.retain(|d| d.id != id);
    // The tombstone must post-date everything about the record it removes,
    // otherwise a future-dated createdAt could let the device survive a merge.
    let created = parse_iso_ms(&device.created_at).unwrap_or(0);
    let stamp = next_panel_stamp(&state)
        .max(created.saturating_add(1))
        .max(device.panel_access_updated_at.saturating_add(1));
    state.revoked.insert(id.to_string(), stamp);
    save_state_file(app, &state);
}

pub(crate) enum PanelWrite {
    Updated,
    Unknown,
    Unpersisted,
}

pub(crate) fn set_device_panel(app: &App, id: &str, panel_access: bool) -> PanelWrite {
    let mut state = app.state.lock().unwrap();
    // Stay ahead of every panel switch already recorded, so a wall clock that
    // jumps backwards cannot make a later revoke lose to an older enabling.
    let next_stamp = next_panel_stamp(&state);
    let Some(device) = state.devices.iter_mut().find(|d| d.id == id) else {
        return PanelWrite::Unknown;
    };
    device.panel_access = panel_access;
    device.panel_access_updated_at = next_stamp;
    let saved = crate::state::try_save_state_file(app, &state);
    // Still an `Err` for the caller's 503, but the failure also has to outlive
    // this response in `/status.warnings`.
    crate::state::report_state_save(app, &saved);
    if saved.is_err() {
        return PanelWrite::Unpersisted;
    }
    PanelWrite::Updated
}

pub(crate) fn complete_pairing(app: &App, headers: &HeaderMap, cfg: &Config) -> Response<BoxBodyType> {
    let ua = header_str(headers, "user-agent").chars().take(512).collect::<String>();
    let id = random_b64url(9);
    let secret = random_b64url(32);
    let now = iso_now();
    let device = Device {
        id: id.clone(),
        token_hash: hash_secret(&secret),
        name: describe_user_agent(&ua),
        user_agent: ua,
        created_at: now.clone(),
        last_seen_at: now,
        panel_access: false,
        panel_access_updated_at: 0,
    };
    {
        let mut state = app.state.lock().unwrap();
        state.devices.push(device);
        rotate_pair_token(cfg, &mut state);
        save_state_file(app, &state);
    }
    let seconds = cfg.device_max_age_days as u64 * 24 * 60 * 60;
    let expires = (chrono::Utc::now() + chrono::Duration::seconds(seconds as i64))
        .format("%a, %d %b %Y %H:%M:%S GMT")
        .to_string();
    let cookie = format!(
        "{DEVICE_COOKIE}={id}.{secret}; Path=/; HttpOnly; SameSite=Lax; Max-Age={seconds}; Expires={expires}"
    );
    redirect("/", &[("set-cookie", cookie), ("referrer-policy", "no-referrer".to_string())])
}

pub(crate) fn locked_until(app: &App, ip: &str) -> Option<i64> {
    let map = app.failures.lock().unwrap();
    map.get(ip).and_then(|e| if e.until_ms > now_ms() { Some(e.until_ms) } else { None })
}

pub(crate) fn record_pin_failure(app: &App, ip: &str) -> FailEntry {
    let mut map = app.failures.lock().unwrap();
    let now = now_ms();
    let entry = map.entry(ip.to_string()).or_insert(FailEntry {
        count: 0,
        first_ms: now,
        until_ms: 0,
    });
    if entry.until_ms > 0 && entry.until_ms <= now {
        entry.count = 0;
        entry.first_ms = now;
        entry.until_ms = 0;
    }
    if entry.first_ms == 0 || now - entry.first_ms > PIN_LOCK_WINDOW_MS {
        entry.count = 0;
        entry.first_ms = now;
        entry.until_ms = 0;
    }
    entry.count += 1;
    if entry.count >= PIN_MAX_FAILURES {
        entry.until_ms = now + PIN_LOCK_WINDOW_MS;
    }
    entry.clone()
}

/// Turn a recorded access-code failure into the pairing-page message. The
/// wording (and its language) is chosen when the page is rendered, so a
/// Chinese message can never leak into an English page.
pub(crate) fn pin_failure_message(entry: &FailEntry) -> PairMessage {
    if entry.until_ms > now_ms() {
        PairMessage::Locked
    } else {
        PairMessage::WrongCode {
            remaining: PIN_MAX_FAILURES.saturating_sub(entry.count),
        }
    }
}

pub(crate) fn dechunk_http_body(body: &str) -> String {
    let mut out = String::new();
    let mut rest = body;
    loop {
        let Some(line_end) = rest.find("\r\n") else { break };
        let size_text = rest[..line_end].trim().split(';').next().unwrap_or("").trim();
        let Ok(size) = usize::from_str_radix(size_text, 16) else { break };
        rest = &rest[line_end + 2..];
        if size == 0 {
            break;
        }
        if rest.len() < size {
            out.push_str(rest);
            break;
        }
        out.push_str(&rest[..size]);
        rest = &rest[size..];
        if let Some(stripped) = rest.strip_prefix("\r\n") {
            rest = stripped;
        }
    }
    out
}

pub(crate) fn fetch_ticket_blocking(url: &str, secret: &str) -> Result<String, String> {
    if url.is_empty() {
        return Err("ticket callback URL 未配置".to_string());
    }
    let parsed = url::Url::parse(url).map_err(|e| e.to_string())?;
    if parsed.scheme() != "http" {
        return Err("ticket callback 必须是本机 http".to_string());
    }
    let host = parsed.host_str().ok_or("ticket callback 缺少 host")?;
    let port = parsed.port_or_known_default().unwrap_or(80);
    let path = if parsed.path().is_empty() { "/ticket" } else { parsed.path() };
    let addr = format!("{host}:{port}");
    let mut stream = std::net::TcpStream::connect(&addr).map_err(|e| e.to_string())?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nx-dsh-core-secret: {secret}\r\nAccept: application/json\r\n\r\n"
    );
    use std::io::{Read, Write};
    stream.write_all(request.as_bytes()).map_err(|e| e.to_string())?;
    let mut response = Vec::new();
    stream.read_to_end(&mut response).map_err(|e| e.to_string())?;
    let response = String::from_utf8_lossy(&response);
    let (head, raw_body) = response.split_once("\r\n\r\n").unwrap_or((&response, ""));
    let chunked = head.to_lowercase().contains("transfer-encoding: chunked");
    let body = if chunked { dechunk_http_body(raw_body) } else { raw_body.to_string() };
    let value: Value = serde_json::from_str(&body).map_err(|e| format!("ticket 响应不是 JSON: {e}"))?;
    if let Some(err) = value.get("error").and_then(|v| v.as_str()) {
        return Err(err.to_string());
    }
    let authenticated = value.get("url").and_then(|v| v.as_str()).unwrap_or("");
    let parsed = url::Url::parse(authenticated).map_err(|e| e.to_string())?;
    let token = parsed
        .query_pairs()
        .find(|(k, _)| k == "token")
        .map(|(_, v)| v.into_owned())
        .unwrap_or_default();
    if token.is_empty() {
        return Err("ticket 响应里没有 token".to_string());
    }
    Ok(token)
}

pub(crate) async fn get_ticket(app: &Arc<App>, force: bool) -> String {
    if !force {
        if let Some(cached) = app.ticket_cache.lock().unwrap().clone() {
            if !cached.is_empty() {
                return cached;
            }
        }
    }
    let url = app.ticket_url.clone();
    let secret = app.ticket_secret.clone();
    let result = tokio::task::spawn_blocking(move || fetch_ticket_blocking(&url, &secret)).await;
    match result {
        Ok(Ok(token)) => {
            *app.ticket_cache.lock().unwrap() = Some(token.clone());
            token
        }
        Ok(Err(err)) => {
            eprintln!("[core] 取 DSH 启动票据失败: {err}");
            if !force {
                if let Some(cached) = app.ticket_cache.lock().unwrap().clone() {
                    if !cached.is_empty() {
                        return cached;
                    }
                }
            }
            String::new()
        }
        Err(err) => {
            eprintln!("[core] ticket task failed: {err}");
            String::new()
        }
    }
}

pub(crate) async fn with_ticket(app: &Arc<App>, raw: &str, cookie: &str, force: bool) -> String {
    if !force && has_current_dsh_cookie(&app.upstream.authority, cookie) {
        return raw.to_string();
    }
    let token = get_ticket(app, force).await;
    if token.is_empty() {
        raw.to_string()
    } else {
        append_token(raw, &token)
    }
}

fn status_issues(
    app: &App,
    snap: &crate::config_store::RuntimeConfig,
    host_running: bool,
    addresses: &[Value],
    config_state: &Value,
) -> Vec<Value> {
    let mut issues: Vec<Value> = Vec::new();
    let disk_invalid = config_state.get("state").and_then(|v| v.as_str()) == Some("invalid");
    if app.invalid_mode || disk_invalid {
        issues.push(json!({"code": "config-invalid", "level": "error", "params": {}}));
    }
    issues.extend(app.startup_issues.iter().cloned());
    if !app.invalid_mode && !snap.config.enabled {
        issues.push(json!({"code": "disabled", "level": "error", "params": {}}));
    }
    if !app.invalid_mode && snap.config.access_code_enabled && snap.config.access_code.trim().is_empty() {
        let reason = if app.writable.load(std::sync::atomic::Ordering::SeqCst) {
            "no-code"
        } else {
            "read-only"
        };
        issues.push(json!({"code": "access-code-unavailable", "level": "warn", "params": {"reason": reason}}));
    }
    if host_running {
        if addresses.is_empty() {
            issues.push(json!({"code": "no-addresses", "level": "warn", "params": {}}));
        }
        for tunnel in &app.tunnels {
            let status = tunnel.status();
            let configured = status.get("configured").and_then(|v| v.as_bool()).unwrap_or(false);
            let active = status.get("active").and_then(|v| v.as_bool()).unwrap_or(false);
            if configured && !active {
                let name = status.get("name").cloned().unwrap_or(Value::Null);
                issues.push(json!({"code": "tunnel-stopped", "level": "warn", "params": {"name": name}}));
            }
        }
        let tunnels_configured = app.tunnels.iter().any(|t| t.configured());
        let has_public_origin =
            !snap.config.public_base_urls.is_empty() || !snap.config.public_base_url.is_empty();
        if tunnels_configured && !has_public_origin {
            issues.push(json!({"code": "public-missing", "level": "warn", "params": {}}));
        }
    }
    issues
}

pub(crate) fn status_value(app: &App) -> Value {
    // Read the running snapshot and the disk summary under the config lock so
    // /status never observes a half-applied write (new disk, old snapshot).
    let (snap, config_state) = {
        let _guard = app.config_lock.lock().unwrap();
        let snap = app.runtime_snapshot();
        let summary = crate::config_store::config_state_summary(app);
        (snap, summary)
    };
    if !app.invalid_mode {
        let mut state = app.state.lock().unwrap();
        if state.pair_token.is_empty() || state.pair_expires_at <= now_ms() {
            rotate_pair_token(&snap.config, &mut state);
            save_state_file(app, &state);
        }
    }
    let (token, pair_expires_at, devices_json) = {
        let state = app.state.lock().unwrap();
        let mut devices: Vec<&Device> = state.devices.iter().collect();
        devices.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        let devices_json: Vec<Value> = devices
            .iter()
            .map(|d| {
                json!({
                    "id": d.id,
                    "name": d.name,
                    "createdAt": d.created_at,
                    "lastSeenAt": d.last_seen_at,
                    "panelAccess": d.panel_access,
                })
            })
            .collect();
        (state.pair_token.clone(), state.pair_expires_at, devices_json)
    };
    let host_running = app.running && snap.config.enabled && !app.invalid_mode;
    let mut addresses = Vec::new();
    if host_running {
        for entry in &snap.public_entries {
            let url = pair_url_for(app, &entry.base, &token);
            addresses.push(json!({
                "address": entry.host,
                "kind": "public",
                "label": entry.label,
                "url": url,
            }));
        }
        for entry in &app.advertised {
            addresses.push(json!({
                "address": entry.address,
                "kind": entry.kind,
                "label": entry.label,
                "url": lan_pair_url(app, &entry.address, &token),
            }));
        }
    }
    let requested_port = snap.config.port;
    let effective_port = if host_running { app.bound_port } else { 0 };
    let port_fallback = host_running && requested_port != 0 && effective_port != requested_port;
    let allow_public = snap.config.allow_public_access_code;
    let access_code_usable = snap.config.access_code_enabled
        && !snap.config.access_code.trim().is_empty()
        && host_running
        && addresses.iter().any(|a| {
            let kind = a.get("kind").and_then(|v| v.as_str()).unwrap_or("");
            kind != "public" || allow_public
        });
    let access_code_public = allow_public && !snap.public_entries.is_empty();
    let issues = status_issues(app, &snap, host_running, &addresses, &config_state);
    let mut errors = app.errors.clone();
    if app.invalid_mode {
        errors.insert(0, "配置文件无法解析，已进入仅本机安全模式".to_string());
    } else if !snap.config.enabled {
        errors.insert(0, "插件在配置中已禁用（enabled=false）".to_string());
    } else if host_running && addresses.is_empty() {
        errors.push("没有找到可访问的地址（请检查 bind / 网络接口）".to_string());
    }
    // Take the power snapshot last, without holding state or config locks.
    let keep_awake = crate::power::status_json(&app.power);
    json!({
        "version": env!("CARGO_PKG_VERSION"),
        "running": host_running,
        "enabled": snap.config.enabled,
        "upstream": app.upstream.origin,
        "upstreamSource": app.upstream_source,
        "port": if host_running { effective_port } else { requested_port },
        "requestedPort": requested_port,
        "effectivePort": effective_port,
        "portFallback": port_fallback,
        "lanAccess": crate::config_store::lan_access(&snap.config),
        "deviceMaxAgeDays": snap.config.device_max_age_days,
        "pairExpiresAt": iso_from_ms(pair_expires_at),
        "accessCodeEnabled": snap.config.access_code_enabled,
        "accessCode": if snap.config.access_code_enabled { snap.config.access_code.clone() } else { String::new() },
        "accessCodeUsable": access_code_usable,
        "accessCodePublic": access_code_public,
        "allowPublicAccessCode": allow_public,
        "addresses": addresses,
        "devices": devices_json,
        "warnings": app.warnings(),
        "errors": errors,
        "issues": issues,
        "configState": config_state,
        "configPath": app.config_path.to_string_lossy(),
        "statePath": app.state_path.to_string_lossy(),
        "adminPath": format!("{NS}/admin"),
        "qrDiagnostic": "",
        "tunnel": app.tunnels.first().map(|t| t.status()).unwrap_or(json!({
            "configured": false, "managed": false, "active": false, "pid": 0,
            "parentPid": std::process::id(), "spawnCount": 0, "lastExit": null, "lastError": ""
        })),
        "tunnels": app.tunnels.iter().map(|t| t.status()).collect::<Vec<_>>(),
        "keepAwake": keep_awake,
    })
}

async fn read_admin_body(req: Request<Incoming>, limit: usize) -> Result<Vec<u8>, Response<BoxBodyType>> {
    let (_parts, body) = req.into_parts();
    match Limited::new(body, limit).collect().await {
        Ok(collected) => Ok(collected.to_bytes().to_vec()),
        Err(_) => {
            let (_, value) = crate::config_api::api_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload-too-large",
                "请求体过大",
                None,
                None,
                None,
                None,
            );
            Err(json_response(StatusCode::PAYLOAD_TOO_LARGE, &value))
        }
    }
}

pub(crate) async fn handle_admin(req: Request<Incoming>, app: Arc<App>) -> Response<BoxBodyType> {
    let provided = header_str(req.headers(), "x-dsh-core-secret");
    if app.admin_secret.is_empty() || !safe_equal(provided, &app.admin_secret) {
        return json_response(StatusCode::FORBIDDEN, &json!({"error": "forbidden"}));
    }
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    match (method, path.as_str()) {
        (Method::GET, "/status") => json_response(StatusCode::OK, &status_value(&app)),
        (Method::GET, "/config") => {
            let (status, value) = crate::config_api::get_config(&app);
            json_response(status, &value)
        }
        (Method::POST, "/config") => match read_admin_body(req, crate::config_store::MAX_CONFIG_BODY).await {
            Ok(bytes) => {
                let (status, value) = crate::config_api::post_config(&app, &bytes);
                json_response(status, &value)
            }
            Err(res) => res,
        },
        (Method::POST, "/config/apply") => match read_admin_body(req, crate::config_store::MAX_CONFIG_BODY).await {
            Ok(bytes) => {
                let (status, value) = crate::config_api::post_config_apply(&app, &bytes);
                json_response(status, &value)
            }
            Err(res) => res,
        },
        (Method::POST, "/access-code") => match read_admin_body(req, crate::config_store::MAX_CONFIG_BODY).await {
            Ok(bytes) => {
                let (status, value) = crate::config_api::post_access_code(&app, &bytes);
                json_response(status, &value)
            }
            Err(res) => res,
        },
        (Method::POST, "/refresh") => {
            let _guard = app.config_lock.lock().unwrap();
            rotate_pair_token_and_save(&app);
            drop(_guard);
            json_response(StatusCode::OK, &status_value(&app))
        }
        (Method::POST, "/revoke") => {
            let (_parts, body) = req.into_parts();
            let bytes = match Limited::new(body, MAX_PAIR_BODY).collect().await {
                Ok(collected) => collected.to_bytes(),
                Err(_) => return json_response(StatusCode::BAD_REQUEST, &json!({"error": "bad-body"})),
            };
            let value: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
            let id = value.get("id").and_then(|v| v.as_str()).unwrap_or("");
            if id.is_empty() {
                return json_response(StatusCode::BAD_REQUEST, &json!({"error": "missing-id"}));
            }
            {
                let _guard = app.config_lock.lock().unwrap();
                revoke_device(&app, id);
            }
            json_response(StatusCode::OK, &status_value(&app))
        }
        (Method::POST, "/device-panel") => match read_admin_body(req, MAX_PAIR_BODY).await {
            Ok(bytes) => device_panel_response(&app, &bytes),
            Err(res) => res,
        },
        (Method::POST, "/keep-awake") => {
            let (_parts, body) = req.into_parts();
            let bytes = match Limited::new(body, MAX_PAIR_BODY).collect().await {
                Ok(collected) => collected.to_bytes(),
                Err(_) => return json_response(StatusCode::BAD_REQUEST, &json!({"error": "bad-body"})),
            };
            let value: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
            let enabled = match value.get("enabled").and_then(|v| v.as_bool()) {
                Some(v) => v,
                None => return json_response(StatusCode::BAD_REQUEST, &json!({"error": "missing-enabled"})),
            };
            match app.set_keep_awake(enabled) {
                Ok(()) => json_response(StatusCode::OK, &status_value(&app)),
                Err(err) => {
                    let status = match err {
                        crate::power::PowerError::Unsupported => StatusCode::NOT_IMPLEMENTED,
                        crate::power::PowerError::InvalidConfig => StatusCode::UNPROCESSABLE_ENTITY,
                        _ => StatusCode::INTERNAL_SERVER_ERROR,
                    };
                    let snap = app.power.snapshot();
                    json_response(status, &json!({
                        "error": err.code(),
                        "detail": err.detail(),
                        "message": snap.error,
                        "keepAwake": crate::power::status_json(&app.power),
                    }))
                }
            }
        }
        (_, "/status") | (_, "/refresh") | (_, "/revoke") | (_, "/device-panel") | (_, "/keep-awake") => {
            json_response(StatusCode::METHOD_NOT_ALLOWED, &json!({"error": "method-not-allowed"}))
        }
        (_, "/config") | (_, "/config/apply") | (_, "/access-code") => {
            let (status, value) = crate::config_api::api_error(
                StatusCode::METHOD_NOT_ALLOWED,
                "method-not-allowed",
                "Method Not Allowed",
                None,
                None,
                None,
                None,
            );
            json_response(status, &value)
        }
        _ => json_response(StatusCode::NOT_FOUND, &json!({"error": "not-found"})),
    }
}

fn pair_page_href() -> String {
    format!("{NS}/")
}

fn device_panel_response(app: &App, bytes: &[u8]) -> Response<BoxBodyType> {
    let value: Value = serde_json::from_slice(bytes).unwrap_or(Value::Null);
    let id = value.get("id").and_then(|v| v.as_str()).unwrap_or("");
    if id.is_empty() {
        return json_response(StatusCode::BAD_REQUEST, &json!({"error": "missing-id"}));
    }
    let Some(panel_access) = value.get("panelAccess").and_then(|v| v.as_bool()) else {
        return json_response(StatusCode::BAD_REQUEST, &json!({"error": "missing-panel-access"}));
    };
    if app.invalid_mode {
        return json_response(StatusCode::SERVICE_UNAVAILABLE, &json!({"error": "state-readonly"}));
    }
    {
        let _guard = app.config_lock.lock().unwrap();
        match set_device_panel(app, id, panel_access) {
            PanelWrite::Updated => {}
            PanelWrite::Unknown => {
                return json_response(StatusCode::NOT_FOUND, &json!({"error": "unknown-device"}));
            }
            PanelWrite::Unpersisted => {
                // The panel switch already applies in this process; say so
                // instead of pretending the write succeeded.
                return json_response(
                    StatusCode::SERVICE_UNAVAILABLE,
                    &json!({"error": "state-write-failed", "applied": true}),
                );
            }
        }
    }
    json_response(StatusCode::OK, &status_value(app))
}

pub(crate) fn pair_page_response(app: &App, headers: &HeaderMap, peer: std::net::SocketAddr, message: PairMessage, status: StatusCode) -> Response<BoxBodyType> {
    let snap = app.runtime_snapshot();
    let flags = pair_page_options(&snap.public_entries, &snap.config, headers, peer);
    let lang = negotiate_lang(header_str(headers, "accept-language"));
    let opts = PairPageOptions {
        access_code_enabled: flags.access_code_enabled,
        public_only: flags.public_only,
        allow_public_access_code: flags.allow_public_access_code,
        message,
        locked: matches!(message, PairMessage::Locked),
        lang: lang.to_string(),
    };
    html_response(status, pair_page(&opts), true)
}

pub(crate) fn parse_pair_body(content_type: &str, body: &[u8]) -> (String, String) {
    let mut token = String::new();
    let mut code = String::new();
    if content_type.to_lowercase().contains("application/json") {
        if let Ok(value) = serde_json::from_slice::<Value>(body) {
            token = value.get("t").or_else(|| value.get("token")).and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
            code = value.get("code").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        }
    } else {
        for (k, v) in url::form_urlencoded::parse(body) {
            match k.as_ref() {
                "t" => token = v.trim().to_string(),
                "code" => code = v.trim().to_string(),
                _ => {}
            }
        }
    }
    (token, code)
}

pub(crate) async fn handle_pair_route(req: Request<Incoming>, peer: std::net::SocketAddr, app: Arc<App>) -> Response<BoxBodyType> {
    let method = req.method().clone();
    let lang = negotiate_lang(header_str(req.headers(), "accept-language"));
    // One snapshot for the whole pairing request: the public-entry gate and
    // the access-code check must never mix two config versions.
    let snap = app.runtime_snapshot();
    // Already-paired browsers clicking an old pair link go straight to the app.
    if authenticate(&app, req.headers()).is_some() {
        return redirect("/", &[]);
    }
    let query = req.uri().query().map(|q| q.to_string());
    if method == Method::GET || method == Method::HEAD {
        let token = query_param(query.as_deref(), "t").unwrap_or_default();
        if token.is_empty() {
            return pair_page_response(&app, req.headers(), peer, PairMessage::None, StatusCode::OK);
        }
        if !token_valid(&app.state, &token) {
            return html_response(
                StatusCode::GONE,
                html_for_error(lang, ErrorCode::QrExpired, &pair_page_href()),
                false,
            );
        }
        return complete_pairing(&app, req.headers(), &snap.config);
    }
    if method != Method::POST {
        let mut res = text_response(StatusCode::METHOD_NOT_ALLOWED, "Method Not Allowed\n");
        res.headers_mut().insert("allow", HeaderValue::from_static("GET, POST"));
        return res;
    }
    if is_cross_site_pair(req.headers()) {
        return text_response(StatusCode::FORBIDDEN, "Forbidden\n");
    }
    let (_parts, body) = req.into_parts();
    let bytes = match Limited::new(body, MAX_PAIR_BODY).collect().await {
        Ok(collected) => collected.to_bytes(),
        Err(_) => return text_response(StatusCode::PAYLOAD_TOO_LARGE, "Payload Too Large\n"),
    };
    let content_type = _parts.headers.get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let headers = _parts.headers.clone();
    let (token, code) = parse_pair_body(&content_type, &bytes);

    if !token.is_empty() {
        if !token_valid(&app.state, &token) {
            return html_response(
                StatusCode::GONE,
                html_for_error(lang, ErrorCode::LinkExpired, &pair_page_href()),
                false,
            );
        }
        let ip = client_ip(&headers, peer);
        app.failures.lock().unwrap().remove(&ip);
            return complete_pairing(&app, &headers, &snap.config);
    }

    let flags = pair_page_options(&snap.public_entries, &snap.config, &headers, peer);
    let ip = client_ip(&headers, peer);
    if locked_until(&app, &ip).is_some() {
        return pair_page_response(
            &app,
            &headers,
            peer,
            PairMessage::Locked,
            StatusCode::TOO_MANY_REQUESTS,
        );
    }
    if !snap.config.access_code_enabled {
        return html_response(
            StatusCode::FORBIDDEN,
            html_for_error(lang, ErrorCode::AccessCodeOff, &pair_page_href()),
            false,
        );
    }
    if !flags.access_code_enabled || flags.public_only {
        return html_response(
            StatusCode::FORBIDDEN,
            html_for_error(lang, ErrorCode::PublicEntryNeedsPairing, &pair_page_href()),
            false,
        );
    }
    if code.is_empty() || !safe_equal(&code, &snap.config.access_code) {
        let entry = record_pin_failure(&app, &ip);
        let message = pin_failure_message(&entry);
        let opts = PairPageOptions {
            access_code_enabled: flags.access_code_enabled,
            public_only: flags.public_only,
            allow_public_access_code: flags.allow_public_access_code,
            message,
            locked: matches!(message, PairMessage::Locked),
            lang: lang.to_string(),
        };
        return html_response(StatusCode::UNAUTHORIZED, pair_page(&opts), true);
    }
    app.failures.lock().unwrap().remove(&ip);
    complete_pairing(&app, &headers, &snap.config)
}

/// Control-plane paths a device with panel access may reach. Everything else
/// under the namespace stays local-only, so an unknown path can never widen
/// what a device reaches.
const PANEL_PATHS: &[&str] = &[
    "access-code",
    "config",
    "config/apply",
    "device-panel",
    "doctor",
    "keep-awake",
    "refresh",
    "revoke",
    "status",
];

fn panel_path_allowed(rest: &str, ws: bool, device: Option<&AuthDevice>) -> bool {
    !ws && PANEL_PATHS.contains(&rest) && matches!(device, Some(d) if d.panel_access)
}

/// The upstream URL parser treats a backslash as a separator and collapses dot
/// segments (raw, encoded or backslash form). A path that only looks harmless
/// here would reach a host route there, so it is refused before any gate.
fn is_unnormalized_path(path: &str) -> bool {
    let lowered = path.to_ascii_lowercase();
    path.contains('\\')
        || lowered.contains("%2e")
        || lowered.contains("%5c")
        || path.split('/').any(|part| part == "." || part == "..")
}

fn whoami_response(method: &Method, device: Option<&AuthDevice>) -> Response<BoxBodyType> {
    if *method != Method::GET && *method != Method::HEAD {
        return text_response(StatusCode::METHOD_NOT_ALLOWED, "Method Not Allowed\n");
    }
    match device {
        Some(device) => json_response(
            StatusCode::OK,
            &json!({"ok": true, "local": false, "panelAccess": device.panel_access, "deviceId": device.id}),
        ),
        None => json_response(StatusCode::UNAUTHORIZED, &json!({"ok": false, "error": "pairing-required"})),
    }
}

/// Single entry point for remote traffic: pair pages, the device whoami probe,
/// the panel namespace (panel access only), then the proxied DSH page.
pub(crate) async fn handle_remote_request(req: Request<Incoming>, peer: std::net::SocketAddr, app: Arc<App>) -> Response<BoxBodyType> {
    let method = req.method().clone();
    let lang = negotiate_lang(header_str(req.headers(), "accept-language"));
    let path = req.uri().path().to_string();
    let query = req.uri().query().map(|q| q.to_string());

    if is_unnormalized_path(&path) {
        return text_response(StatusCode::BAD_REQUEST, "Bad Request\n");
    }

    if path == NS || path == format!("{NS}/") {
        if method != Method::GET && method != Method::HEAD {
            let mut res = text_response(StatusCode::METHOD_NOT_ALLOWED, "Method Not Allowed\n");
            res.headers_mut().insert("allow", HeaderValue::from_static("GET, HEAD"));
            return res;
        }
        if authenticate(&app, req.headers()).is_some() {
            return redirect("/", &[]);
        }
        let token = query_param(query.as_deref(), "t").unwrap_or_default();
        if !token.is_empty() {
            if !token_valid(&app.state, &token) {
                return html_response(
                    StatusCode::GONE,
                    html_for_error(lang, ErrorCode::QrExpired, &pair_page_href()),
                    false,
                );
            }
            return complete_pairing(&app, req.headers(), &app.runtime_snapshot().config);
        }
        return pair_page_response(&app, req.headers(), peer, PairMessage::None, StatusCode::OK);
    }
    if path == format!("{NS}/pair") {
        return handle_pair_route(req, peer, app).await;
    }

    let ws = is_websocket_upgrade(req.headers());
    let device = authenticate(&app, req.headers());
    if let Some(rest) = path.strip_prefix(&format!("{NS}/")) {
        if rest == "whoami" {
            return whoami_response(&method, device.as_ref());
        }
        if !panel_path_allowed(rest, ws, device.as_ref()) {
            return text_response(StatusCode::NOT_FOUND, "Not Found\n");
        }
    }
    if device.is_none() {
        if ws {
            return text_response(StatusCode::UNAUTHORIZED, "Unauthorized\n");
        }
        if is_navigation(&method, req.headers(), &path) {
            return pair_page_response(&app, req.headers(), peer, PairMessage::None, StatusCode::OK);
        }
        if path.starts_with("/api/") {
            return json_response(
                StatusCode::UNAUTHORIZED,
                &json!({"error": "pairing-required", "message": "Pair this device from the DSH remote control panel first."}),
            );
        }
        return text_response(StatusCode::UNAUTHORIZED, "DSH remote control: pairing required\n");
    }
    // Cross-site top-level document navigation is normal when the user opens
    // the site from another app (QR scanner, chat); only state-changing
    // requests and websocket handshakes need the strict same-origin fence.
    let navigation = is_navigation(&method, req.headers(), &path);
    if is_cross_site(req.headers()) && (ws || !navigation) {
        return text_response(StatusCode::FORBIDDEN, "Forbidden\n");
    }
    if ws {
        return proxy_ws(req, app).await;
    }
    proxy_http(req, app).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{temp_dir, test_app};
    use crate::AddrEntry;

    fn cfg() -> Config {
        let mut c = Config::default().normalize();
        c.access_code = "123456".to_string();
        c
    }

    #[test]
    fn status_keeps_legacy_fields_and_adds_derived_ones() {
        let dir = temp_dir("status-legacy");
        let mut app = test_app(&dir, cfg(), None);
        {
            let m = Arc::get_mut(&mut app).unwrap();
            m.advertised = vec![AddrEntry {
                address: "192.168.1.10".into(),
                kind: "lan".into(),
                label: "局域网 · WLAN".into(),
            }];
        }
        let status = status_value(&app);
        // Legacy fields.
        assert_eq!(status["running"], true);
        assert_eq!(status["enabled"], true);
        assert_eq!(status["upstream"], "http://127.0.0.1:5433");
        assert_eq!(status["port"], 18765);
        assert!(status["pairExpiresAt"].is_string());
        assert_eq!(status["accessCodeEnabled"], true);
        assert_eq!(status["accessCode"], "123456");
        assert_eq!(status["addresses"].as_array().unwrap().len(), 1);
        assert!(status["addresses"][0]["url"]
            .as_str()
            .unwrap()
            .starts_with("http://192.168.1.10:18765/__remote_control__/pair#t="));
        assert!(status["devices"].is_array());
        assert!(status["warnings"].is_array());
        assert!(status["errors"].is_array());
        assert_eq!(
            status["configPath"].as_str().unwrap(),
            app.config_path.to_string_lossy()
        );
        assert_eq!(status["statePath"].as_str().unwrap(), app.state_path.to_string_lossy());
        assert_eq!(status["adminPath"], "/__remote_control__/admin");
        assert!(status["tunnel"].is_object());
        assert!(status["tunnels"].is_array());
        assert!(status["keepAwake"].is_object());
        assert_eq!(status["keepAwake"]["supported"], true);
        // New fields.
        assert_eq!(status["upstreamSource"], "env");
        assert_eq!(status["requestedPort"], 18765);
        assert_eq!(status["effectivePort"], 18765);
        assert_eq!(status["portFallback"], false);
        assert_eq!(status["allowPublicAccessCode"], false);
        assert_eq!(status["accessCodeUsable"], true);
        assert_eq!(status["accessCodePublic"], false);
        assert_eq!(status["issues"], json!([]));
        assert_eq!(status["configState"]["state"], "in-sync");
        assert_eq!(status["configState"]["pendingFields"], json!([]));
        assert_eq!(status["configState"]["writable"], true);
        assert_eq!(status["configState"]["parseError"], Value::Null);
        let rev = status["configState"]["revision"].as_str().unwrap();
        assert!(rev.starts_with("sha256:"));
        assert!(status["configState"]["mtimeMs"].is_number());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn status_reports_port_fallback_and_empty_addresses_when_disabled() {
        let dir = temp_dir("status-port");
        let mut app = test_app(&dir, cfg(), None);
        {
            let m = Arc::get_mut(&mut app).unwrap();
            m.bound_port = 18999;
            m.advertised = vec![AddrEntry {
                address: "192.168.1.10".into(),
                kind: "lan".into(),
                label: "局域网 · WLAN".into(),
            }];
        }
        let status = status_value(&app);
        assert_eq!(status["requestedPort"], 18765);
        assert_eq!(status["effectivePort"], 18999);
        assert_eq!(status["portFallback"], true);
        assert_eq!(status["port"], 18999, "running status.port is the effective port");
        assert!(status["addresses"][0]["url"].as_str().unwrap().contains(":18999/"));

        // enabled=false: no addresses, no port-0 pseudo entries, disabled issue.
        {
            let mut rt = app.runtime.write().unwrap();
            rt.config.enabled = false;
            rt.public_entries = crate::request::build_public_entries(&rt.config);
        }
        let status = status_value(&app);
        assert_eq!(status["running"], false);
        assert_eq!(status["enabled"], false);
        assert_eq!(status["addresses"], json!([]));
        assert_eq!(status["port"], 18765, "not running → status.port is the requested port");
        assert_eq!(status["effectivePort"], 0);
        assert_eq!(status["portFallback"], false);
        assert_eq!(status["accessCodeUsable"], false);
        let issues = status["issues"].as_array().unwrap();
        assert!(issues.iter().any(|i| i["code"] == "disabled"));
        assert!(status["errors"][0].as_str().unwrap().contains("enabled=false"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn status_access_code_live_combinations() {
        let dir = temp_dir("status-access");
        let mut c = cfg();
        c.public_base_urls = vec!["https://pub.example.test".into()];
        let mut app = test_app(&dir, c, None);
        // Public entry only, public access code not allowed → not usable.
        let status = status_value(&app);
        assert_eq!(status["addresses"].as_array().unwrap().len(), 1);
        assert_eq!(status["addresses"][0]["kind"], "public");
        assert_eq!(status["accessCodeUsable"], false);
        assert_eq!(status["accessCodePublic"], false);
        assert!(!status["errors"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e.as_str().unwrap().contains("没有找到可访问的地址")));

        // Allowing the code on public entries makes it usable and public.
        {
            let mut rt = app.runtime.write().unwrap();
            rt.config.allow_public_access_code = true;
        }
        let status = status_value(&app);
        assert_eq!(status["allowPublicAccessCode"], true);
        assert_eq!(status["accessCodeUsable"], true);
        assert_eq!(status["accessCodePublic"], true);

        // Disabling code login wins over everything.
        {
            let mut rt = app.runtime.write().unwrap();
            rt.config.access_code_enabled = false;
        }
        let status = status_value(&app);
        assert_eq!(status["accessCode"], "");
        assert_eq!(status["accessCodeUsable"], false);

        // LAN entry + code enabled + public code off → usable, not public.
        {
            let mut rt = app.runtime.write().unwrap();
            rt.config.access_code_enabled = true;
            rt.config.allow_public_access_code = false;
        }
        Arc::get_mut(&mut app).unwrap().advertised = vec![AddrEntry {
            address: "192.168.1.10".into(),
            kind: "lan".into(),
            label: "局域网".into(),
        }];
        let status = status_value(&app);
        assert_eq!(status["addresses"].as_array().unwrap().len(), 2);
        assert_eq!(status["accessCodeUsable"], true);
        assert_eq!(status["accessCodePublic"], false);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn status_rotates_expired_token_when_healthy_but_safe_mode_writes_nothing() {
        let dir = temp_dir("status-token");
        let app = test_app(&dir, cfg(), None);
        {
            let mut st = app.state.lock().unwrap();
            st.pair_token.clear();
            st.pair_expires_at = 0;
        }
        let _ = status_value(&app);
        assert!(!app.state.lock().unwrap().pair_token.is_empty(), "expired token rotates on /status");
        assert!(app.state_path.exists());

        // Safe mode (whole-document invalid at startup): no rotation, no writes.
        let dir2 = temp_dir("status-token-safe");
        let raw = b"{\n  \"config\": {\n    \"port\": 18765,\n  }\n}\n";
        let mut safe = test_app(&dir2, Config::default().normalize(), Some(raw));
        {
            let m = Arc::get_mut(&mut safe).unwrap();
            m.invalid_mode = true;
            m.running = false;
            m.bound_port = 0;
            m.state.lock().unwrap().pair_token.clear();
            m.state.lock().unwrap().pair_expires_at = 0;
        }
        let status = status_value(&safe);
        assert_eq!(status["running"], false);
        assert_eq!(status["addresses"], json!([]));
        assert_eq!(status["effectivePort"], 0);
        assert_eq!(status["portFallback"], false);
        assert_eq!(status["accessCode"], "");
        assert_eq!(status["accessCodeUsable"], false);
        assert_eq!(status["configState"]["state"], "invalid");
        assert!(status["configState"]["parseError"]["line"].as_u64().unwrap() >= 1);
        assert!(status["issues"].as_array().unwrap().iter().any(|i| i["code"] == "config-invalid"));
        assert!(status["errors"][0].as_str().unwrap().contains("安全模式"));
        assert!(safe.state.lock().unwrap().pair_token.is_empty(), "safe mode must not rotate the pair token");
        assert!(!safe.state_path.exists(), "safe mode must not write state");
        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&dir2).ok();
    }

    #[test]
    fn status_issues_cover_listen_failure_and_tunnel_state() {
        let dir = temp_dir("status-issues");
        let mut app = test_app(&dir, cfg(), None);
        {
            let m = Arc::get_mut(&mut app).unwrap();
            m.startup_issues = vec![json!({"code": "listen-failed", "level": "error", "params": {}})];
        }
        let status = status_value(&app);
        assert!(status["issues"].as_array().unwrap().iter().any(|i| i["code"] == "listen-failed"));

        // Configured tunnel that is not active → tunnel-stopped + public-missing.
        let config_path = app.config_path.clone();
        Arc::get_mut(&mut app).unwrap().tunnels = vec![crate::tunnel::TunnelManager::new(
            "primary",
            "C:\\definitely\\missing\\tunnel.ps1".to_string(),
            String::new(),
            18765,
            config_path,
        )];
        let status = status_value(&app);
        let issues = status["issues"].as_array().unwrap();
        assert!(issues
            .iter()
            .any(|i| i["code"] == "tunnel-stopped" && i["params"]["name"] == "primary"));
        assert!(issues.iter().any(|i| i["code"] == "public-missing"));
        assert_eq!(status["tunnels"].as_array().unwrap().len(), 1);
        assert_eq!(status["tunnels"][0]["configured"], true);
        assert_eq!(status["tunnels"][0]["active"], false);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn runtime_invalid_config_reports_config_invalid_issue() {
        let dir = temp_dir("status-runtime-invalid");
        let app = test_app(&dir, cfg(), None);
        std::fs::write(&app.config_path, "{\n  \"config\": {\n    \"port\": 18765,\n  }\n}\n").unwrap();
        let status = status_value(&app);
        assert_eq!(status["configState"]["state"], "invalid");
        assert_eq!(status["configState"]["safeMode"], false);
        assert!(status["configState"]["parseError"]["line"].as_u64().unwrap() >= 1);
        let issues = status["issues"].as_array().unwrap();
        assert!(issues.iter().any(|i| i["code"] == "config-invalid"), "{issues:?}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn readonly_empty_access_code_reports_unavailable_issue() {
        let dir = temp_dir("status-ro-code");
        let mut c = cfg();
        c.access_code.clear();
        let app = test_app(&dir, c, None);
        app.writable.store(false, std::sync::atomic::Ordering::SeqCst);
        let status = status_value(&app);
        assert_eq!(status["accessCode"], "");
        assert_eq!(status["accessCodeUsable"], false);
        let issues = status["issues"].as_array().unwrap();
        assert!(
            issues
                .iter()
                .any(|i| i["code"] == "access-code-unavailable" && i["params"]["reason"] == "read-only"),
            "{issues:?}"
        );
        app.writable.store(true, std::sync::atomic::Ordering::SeqCst);
        let status = status_value(&app);
        let issues = status["issues"].as_array().unwrap();
        assert!(
            issues
                .iter()
                .any(|i| i["code"] == "access-code-unavailable" && i["params"]["reason"] == "no-code"),
            "{issues:?}"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn safe_mode_refresh_and_revoke_do_not_write_state() {
        let dir = temp_dir("status-safe-state");
        let mut app = test_app(&dir, cfg(), None);
        {
            let m = Arc::get_mut(&mut app).unwrap();
            m.invalid_mode = true;
            m.running = false;
            m.bound_port = 0;
            m.state.lock().unwrap().pair_token.clear();
            m.state.lock().unwrap().pair_expires_at = 0;
        }
        rotate_pair_token_and_save(&app);
        assert!(
            !app.state.lock().unwrap().pair_token.is_empty(),
            "in-memory rotation still happens"
        );
        revoke_device(&app, "no-such-device");
        let state = app.state.lock().unwrap().clone();
        crate::state::save_state_file(&app, &state);
        assert!(!app.state_path.exists(), "safe mode must not write the state file");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// A revoke the user was told succeeded must not simply vanish when the
    /// next start finds no record of it: an unwritable state directory says so
    /// in `/status.warnings`, and saving again takes the note back.
    #[test]
    fn a_revoke_that_cannot_be_saved_is_reported_in_status() {
        let dir = temp_dir("status-state-warning");
        let mut app = test_app(&dir, cfg(), None);
        let real = dir.join("real");
        std::fs::create_dir_all(&real).unwrap();
        let Some(alias) = crate::test_support::alias_to(&real) else {
            eprintln!("[core] skipped: this account cannot create a directory alias");
            std::fs::remove_dir_all(&dir).ok();
            return;
        };
        let usable = dir.join(crate::state::STATE_FILE);
        app.state.lock().unwrap().devices.push(device("d1", "s1", false));
        Arc::get_mut(&mut app).unwrap().state_path = alias.join(crate::state::STATE_FILE);

        revoke_device(&app, "d1");

        let reported = status_value(&app);
        let warnings = reported["warnings"].as_array().cloned().unwrap_or_default();
        assert!(
            warnings
                .iter()
                .any(|w| w.as_str().unwrap_or("").starts_with(crate::state::STATE_NOT_SAVED)),
            "{warnings:?}"
        );
        app.state.lock().unwrap().devices.push(device("d2", "s2", false));
        Arc::get_mut(&mut app).unwrap().state_path = usable;

        revoke_device(&app, "d2");

        assert!(
            status_value(&app)["warnings"].as_array().unwrap().is_empty(),
            "a state write that succeeds clears the note"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    fn has_cjk(text: &str) -> bool {
        text.chars().any(|c| {
            ('\u{3000}'..='\u{303f}').contains(&c)
                || ('\u{3400}'..='\u{4dbf}').contains(&c)
                || ('\u{4e00}'..='\u{9fff}').contains(&c)
        })
    }

    #[test]
    fn unknown_user_agent_stores_no_localized_default_name() {
        assert_eq!(describe_user_agent("curl/8.4.0"), "");
        assert_eq!(describe_user_agent("SomeBot/1.0"), "");
        assert_eq!(
            describe_user_agent("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1"),
            "iPhone · Safari"
        );
        assert_eq!(
            describe_user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36"),
            "Windows · Chrome"
        );
        // A recognized browser on an unrecognized platform keeps the browser
        // name and never falls back to a Chinese default.
        let name = describe_user_agent(
            "Mozilla/5.0 (X11; CrOS x86_64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36",
        );
        assert_eq!(name, "Chrome");
        assert!(!name.contains("设备"));
    }

    #[test]
    fn pin_failure_messages_render_in_the_negotiated_language() {
        let first = FailEntry { count: 1, first_ms: now_ms(), until_ms: 0 };
        let message = pin_failure_message(&first);
        assert_eq!(message, PairMessage::WrongCode { remaining: 4 });
        let en = pair_page(&PairPageOptions {
            lang: negotiate_lang("en-US,en;q=0.9").to_string(),
            message,
            ..Default::default()
        });
        assert!(en.contains("lang=\"en\""));
        assert!(en.contains("Incorrect access code. Attempts remaining: 4."));
        assert!(!has_cjk(&en), "English wrong-code page must not contain CJK: {en}");
        let zh = pair_page(&PairPageOptions { message, ..Default::default() });
        assert!(zh.contains("访问码不正确。还可尝试 4 次。"));

        // The fifth failure locks the address. The page no longer promises a
        // fixed 10-minute window; it asks the user to try again later.
        let locked = FailEntry {
            count: PIN_MAX_FAILURES,
            first_ms: now_ms(),
            until_ms: now_ms() + PIN_LOCK_WINDOW_MS,
        };
        let message = pin_failure_message(&locked);
        assert_eq!(message, PairMessage::Locked);
        let en = pair_page(&PairPageOptions {
            lang: negotiate_lang("en-GB").to_string(),
            message,
            locked: true,
            ..Default::default()
        });
        assert!(en.contains("Too many attempts. Try again later."));
        assert!(!en.contains("10 min"));
        assert!(!has_cjk(&en), "English locked page must not contain CJK: {en}");
        let zh = pair_page(&PairPageOptions { message, locked: true, ..Default::default() });
        assert!(zh.contains("尝试次数过多，请稍后再试。"));
    }

    fn device(id: &str, secret: &str, panel_access: bool) -> Device {
        let now = iso_now();
        Device {
            id: id.to_string(),
            token_hash: hash_secret(secret),
            name: "phone".to_string(),
            user_agent: String::new(),
            created_at: now.clone(),
            last_seen_at: now,
            panel_access,
            panel_access_updated_at: if panel_access { now_ms() } else { 0 },
        }
    }

    #[test]
    fn panel_paths_require_panel_access_and_reject_websockets() {
        let with_panel = AuthDevice { id: "a".to_string(), panel_access: true };
        let without_panel = AuthDevice { id: "u".to_string(), panel_access: false };
        assert!(panel_path_allowed("status", false, Some(&with_panel)));
        assert!(panel_path_allowed("config/apply", false, Some(&with_panel)));
        assert!(panel_path_allowed("device-panel", false, Some(&with_panel)));
        for rest in ["admin", "pair", "whoami", "status/", ""] {
            assert!(!panel_path_allowed(rest, false, Some(&with_panel)), "{rest}");
        }
        assert!(!panel_path_allowed("status", true, Some(&with_panel)));
        assert!(!panel_path_allowed("status", false, Some(&without_panel)));
        assert!(!panel_path_allowed("status", false, None));
    }

    #[test]
    fn unnormalized_paths_are_rejected_before_the_gate() {
        assert!(is_unnormalized_path("/a/../__remote_control__/status"));
        assert!(is_unnormalized_path("/a/%2e%2e/__remote_control__/status"));
        assert!(is_unnormalized_path("/a/%2E/__remote_control__/status"));
        assert!(is_unnormalized_path("\\..\\__remote_control__\\status"));
        assert!(is_unnormalized_path(r"/__remote_control__\status"));
        assert!(is_unnormalized_path("/__remote_control__/%5cstatus"));
        assert!(!is_unnormalized_path("/__remote_control__/status"));
        assert!(!is_unnormalized_path("/api/echo"));
    }

    #[test]
    fn authenticate_reports_the_panel_access_flag() {
        let dir = temp_dir("auth-panel");
        let app = test_app(&dir, cfg(), None);
        app.state.lock().unwrap().devices.push(device("d1", "secret", true));
        let mut headers = HeaderMap::new();
        headers.insert(
            "cookie",
            HeaderValue::from_str(&format!("{DEVICE_COOKIE}=d1.secret")).unwrap(),
        );
        let auth = authenticate(&app, &headers).expect("paired device");
        assert_eq!(auth.id, "d1");
        assert!(auth.panel_access);

        app.state.lock().unwrap().devices[0].panel_access = false;
        assert!(!authenticate(&app, &headers).expect("paired device").panel_access);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn set_device_panel_persists_and_projects_to_status() {
        let dir = temp_dir("auth-set-panel");
        let app = test_app(&dir, cfg(), None);
        app.state.lock().unwrap().devices.push(device("d1", "secret", false));
        assert!(matches!(set_device_panel(&app, "d1", true), PanelWrite::Updated));
        assert!(app.state.lock().unwrap().devices[0].panel_access);
        let saved: Value = serde_json::from_slice(&std::fs::read(&app.state_path).unwrap()).unwrap();
        assert_eq!(saved["devices"][0]["panelAccess"], true);
        assert!(saved["devices"][0]["panelAccessUpdatedAt"].as_i64().unwrap() > 0);
        assert_eq!(saved["devices"][0]["admin"], Value::Null, "writes only emit the new key");
        assert_eq!(status_value(&app)["devices"][0]["panelAccess"], true);
        assert!(matches!(set_device_panel(&app, "missing", true), PanelWrite::Unknown));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn set_device_panel_reports_an_unwritten_switch_instead_of_success() {
        let dir = temp_dir("auth-panel-readonly");
        let app = test_app(&dir, cfg(), None);
        app.state.lock().unwrap().devices.push(device("d1", "secret", true));
        std::fs::remove_file(&app.state_path).ok();
        std::fs::create_dir(&app.state_path).unwrap();

        assert!(matches!(set_device_panel(&app, "d1", false), PanelWrite::Unpersisted));
        assert!(
            !app.state.lock().unwrap().devices[0].panel_access,
            "turning the panel off still applies in this process"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn device_panel_write_failure_answers_503() {
        let dir = temp_dir("auth-panel-503");
        let app = test_app(&dir, cfg(), None);
        app.state.lock().unwrap().devices.push(device("d1", "secret", true));
        std::fs::remove_file(&app.state_path).ok();
        std::fs::create_dir(&app.state_path).unwrap();

        let res = device_panel_response(&app, br#"{"id":"d1","panelAccess":false}"#);
        assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(
            !app.state.lock().unwrap().devices[0].panel_access,
            "turning the panel off still applies in this process"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn panel_stamps_stay_ahead_of_existing_ones() {
        let dir = temp_dir("auth-panel-stamp");
        let app = test_app(&dir, cfg(), None);
        let future = now_ms() + 1_000_000;
        let mut existing = device("d1", "secret", true);
        existing.panel_access_updated_at = future;
        app.state.lock().unwrap().devices.push(existing);

        assert!(matches!(set_device_panel(&app, "d1", false), PanelWrite::Updated));
        assert_eq!(
            app.state.lock().unwrap().devices[0].panel_access_updated_at,
            future + 1,
            "a clock that jumps back must not reuse or pass an older stamp"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_revoke_tombstone_post_dates_a_future_device() {
        let dir = temp_dir("auth-revoke-stamp");
        let app = test_app(&dir, cfg(), None);
        let future = iso_from_ms(now_ms() + 1_000_000);
        let mut existing = device("d1", "secret", true);
        existing.created_at = future.clone();
        existing.panel_access_updated_at = now_ms() + 1_000_000;
        app.state.lock().unwrap().devices.push(existing);

        revoke_device(&app, "d1");
        let state = app.state.lock().unwrap();
        assert!(state.devices.is_empty());
        assert!(
            state.revoked["d1"] > parse_iso_ms(&future).unwrap(),
            "a tombstone must outlive the record it removes"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn device_records_written_before_the_panel_field_have_no_panel_access() {
        let raw = r#"{"version":1,"pairToken":"","pairExpiresAt":0,"devices":[{"id":"d1","tokenHash":"h","name":"n","userAgent":"","createdAt":"2026-01-01T00:00:00.000Z","lastSeenAt":"2026-01-01T00:00:00.000Z"}]}"#;
        let state: crate::config::State = serde_json::from_str(raw).unwrap();
        assert!(!state.devices[0].panel_access);
    }

    #[test]
    fn state_files_written_with_the_old_key_names_still_load() {
        let dir = temp_dir("auth-legacy-keys");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(crate::state::STATE_FILE);
        let raw = r#"{"version":1,"pairToken":"","pairExpiresAt":0,"devices":[{"id":"d1","tokenHash":"h","name":"n","userAgent":"","createdAt":"2026-01-01T00:00:00.000Z","lastSeenAt":"2026-01-01T00:00:00.000Z","admin":true,"adminUpdatedAt":1234}]}"#;
        std::fs::write(&path, raw).unwrap();
        let state = crate::state::load_state_at(&path).expect("an older file still loads");
        assert!(state.devices[0].panel_access, "an older record keeps its panel access");
        assert_eq!(state.devices[0].panel_access_updated_at, 1234);
        let written = serde_json::to_value(&state).unwrap();
        assert_eq!(written["devices"][0]["panelAccess"], true);
        assert_eq!(written["devices"][0]["panelAccessUpdatedAt"], 1234);
        assert_eq!(written["devices"][0]["admin"], Value::Null, "the old key is never written");
        std::fs::remove_dir_all(&dir).ok();
    }
}
