//! Pairing, authentication, tickets and the admin API.
//!
//! This is the remote-facing front door: the one-time pair token and the
//! access-code path (with its per-IP lockout), the device cookie that proves a
//! device is paired, the DSH ticket exchange that lets a paired device into the
//! web UI, and the loopback-only admin surface. `handle_remote_request` is the single
//! entry point every remote request goes through.

use crate::config::{hash_secret, iso_from_ms, iso_now, now_ms, parse_iso_ms, random_b64url, safe_equal, Device};
use crate::proxy::{proxy_http, proxy_ws};
use crate::request::{
    append_token, client_ip, has_current_dsh_cookie, header_str, html_for_error, html_response,
    is_cross_site, is_cross_site_pair, is_navigation, is_websocket_upgrade, json_response, pair_page_options,
    parse_cookie_header, query_param, redirect, text_response, token_valid,
};
use crate::pages::{PairPageOptions, pair_page};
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
        "设备"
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
    if browser.is_empty() {
        device.to_string()
    } else {
        format!("{device} · {browser}")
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

pub(crate) fn authenticate(app: &App, headers: &HeaderMap) -> Option<String> {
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
    Some(id)
}

pub(crate) fn rotate_pair_token_and_save(app: &App) {
    let mut state = app.state.lock().unwrap();
    rotate_pair_token(&app.config, &mut state);
    save_state_file(app, &state);
}

pub(crate) fn revoke_device(app: &App, id: &str) {
    let mut state = app.state.lock().unwrap();
    let before = state.devices.len();
    state.devices.retain(|d| d.id != id);
    if state.devices.len() != before {
        save_state_file(app, &state);
    }
}

pub(crate) fn complete_pairing(app: &App, headers: &HeaderMap) -> Response<BoxBodyType> {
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
    };
    {
        let mut state = app.state.lock().unwrap();
        state.devices.push(device);
        rotate_pair_token(&app.config, &mut state);
        save_state_file(app, &state);
    }
    let cookie = format!(
        "{DEVICE_COOKIE}={id}.{secret}; Path=/; HttpOnly; SameSite=Lax; Max-Age={}",
        app.config.device_max_age_days as u64 * 24 * 60 * 60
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

pub(crate) fn status_value(app: &App) -> Value {
    {
        let mut state = app.state.lock().unwrap();
        if state.pair_token.is_empty() || state.pair_expires_at <= now_ms() {
            rotate_pair_token(&app.config, &mut state);
            save_state_file(app, &state);
        }
    }
    let state = app.state.lock().unwrap();
    let token = state.pair_token.clone();
    let mut addresses = Vec::new();
    for entry in &app.public_entries {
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
    let mut devices: Vec<&Device> = state.devices.iter().collect();
    devices.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    let devices_json: Vec<Value> = devices
        .iter()
        .map(|d| json!({
            "id": d.id,
            "name": d.name,
            "createdAt": d.created_at,
            "lastSeenAt": d.last_seen_at,
        }))
        .collect();
    let mut errors = app.errors.clone();
    if !app.config.enabled {
        errors.insert(0, "插件在配置中已禁用（enabled=false）".to_string());
    }
    if app.config.enabled && addresses.is_empty() {
        errors.push("没有找到可访问的地址（请检查 bind / 网络接口）".to_string());
    }
    let running = app.running && app.config.enabled;
    json!({
        "version": "3.6.1",
        "running": running,
        "enabled": app.config.enabled,
        "upstream": app.upstream.origin,
        "port": if app.bound_port != 0 { app.bound_port } else { app.config.port },
        "pairExpiresAt": iso_from_ms(state.pair_expires_at),
        "accessCodeEnabled": app.config.access_code_enabled,
        "accessCode": if app.config.access_code_enabled { app.config.access_code.clone() } else { String::new() },
        "addresses": addresses,
        "devices": devices_json,
        "warnings": app.warnings,
        "errors": errors,
        "configPath": app.config_path.to_string_lossy(),
        "statePath": app.state_path.to_string_lossy(),
        "adminPath": format!("{NS}/admin"),
        "qrDiagnostic": "",
        "tunnel": app.tunnels.first().map(|t| t.status()).unwrap_or(json!({
            "configured": false, "managed": false, "active": false, "pid": 0,
            "parentPid": std::process::id(), "spawnCount": 0, "lastExit": null, "lastError": ""
        })),
        "tunnels": app.tunnels.iter().map(|t| t.status()).collect::<Vec<_>>(),
        "keepAwake": crate::power::status_json(&app.power),
    })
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
        (Method::POST, "/refresh") => {
            rotate_pair_token_and_save(&app);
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
            revoke_device(&app, id);
            json_response(StatusCode::OK, &status_value(&app))
        }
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
            match app.power.set_keep_awake(enabled) {
                Ok(()) => json_response(StatusCode::OK, &status_value(&app)),
                Err(err) => {
                    let status = match err {
                        crate::power::PowerError::Unsupported => StatusCode::NOT_IMPLEMENTED,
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
        (_, "/status") | (_, "/refresh") | (_, "/revoke") | (_, "/keep-awake") => {
            json_response(StatusCode::METHOD_NOT_ALLOWED, &json!({"error": "method-not-allowed"}))
        }
        _ => json_response(StatusCode::NOT_FOUND, &json!({"error": "not-found"})),
    }
}

pub(crate) fn pair_page_response(app: &App, headers: &HeaderMap, peer: std::net::SocketAddr, message: Option<&str>, locked: bool, status: StatusCode) -> Response<BoxBodyType> {
    let (access_code_enabled, public_only) = pair_page_options(&app.public_entries, &app.config, headers, peer);
    let lang = if header_str(headers, "accept-language").to_ascii_lowercase().trim_start().starts_with("en") {
        "en"
    } else {
        "zh-CN"
    };
    let opts = PairPageOptions {
        access_code_enabled,
        public_only,
        message: message.unwrap_or("").to_string(),
        message_kind: "bad".to_string(),
        locked,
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
    // Already-paired browsers clicking an old pair link go straight to the app.
    if authenticate(&app, req.headers()).is_some() {
        return redirect("/", &[]);
    }
    let query = req.uri().query().map(|q| q.to_string());
    if method == Method::GET || method == Method::HEAD {
        let token = query_param(query.as_deref(), "t").unwrap_or_default();
        if token.is_empty() {
            return pair_page_response(&app, req.headers(), peer, None, false, StatusCode::OK);
        }
        if !token_valid(&app.state, &token) {
            return html_response(
                StatusCode::GONE,
                html_for_error(
                    "二维码已失效",
                    "这张二维码已经过期或已经用过。",
                    "回到电脑上的 DSH「设置 → 远程控制」，刷新二维码后重新扫描。",
                ),
                false,
            );
        }
        return complete_pairing(&app, req.headers());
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
                html_for_error(
                    "配对链接已失效",
                    "这条配对链接已经过期或已经用过。",
                    "回到电脑上的 DSH「设置 → 远程控制」，刷新二维码后重新扫描或复制新链接。",
                ),
                false,
            );
        }
        let ip = client_ip(&headers, peer);
        app.failures.lock().unwrap().remove(&ip);
        return complete_pairing(&app, &headers);
    }

    let (access_code_enabled, public_only) = pair_page_options(&app.public_entries, &app.config, &headers, peer);
    let ip = client_ip(&headers, peer);
    if locked_until(&app, &ip).is_some() {
        return pair_page_response(
            &app,
            &headers,
            peer,
            Some("尝试次数过多，这个地址已被暂时锁定，请 10 分钟后再试。"),
            true,
            StatusCode::TOO_MANY_REQUESTS,
        );
    }
    if !app.config.access_code_enabled {
        return html_response(
            StatusCode::FORBIDDEN,
            html_for_error(
                "访问码登录已关闭",
                "访问码登录已关闭。",
                "请在电脑上刷新二维码，然后用当前设备扫码。",
            ),
            false,
        );
    }
    if !access_code_enabled || public_only {
        return html_response(
            StatusCode::FORBIDDEN,
            html_for_error(
                "公网入口仅支持一次性配对",
                "这个入口不接受访问码登录。",
                "请使用带一次性配对 token 的链接或二维码；访问码只在局域网/本机入口可用。",
            ),
            false,
        );
    }
    if code.is_empty() || !safe_equal(&code, &app.config.access_code) {
        let entry = record_pin_failure(&app, &ip);
        let locked = entry.until_ms > now_ms();
        let en = header_str(&headers, "accept-language").to_ascii_lowercase().trim_start().starts_with("en");
        let message = if locked {
            if en {
                "Too many attempts. This address is locked for 10 minutes.".to_string()
            } else {
                "尝试次数过多，这个地址已被暂时锁定 10 分钟。".to_string()
            }
        } else if en {
            format!("Wrong access code. {} attempts left.", PIN_MAX_FAILURES.saturating_sub(entry.count))
        } else {
            format!("访问码不对，还可以再试 {} 次。", PIN_MAX_FAILURES.saturating_sub(entry.count))
        };
        let opts = PairPageOptions {
            access_code_enabled: true,
            public_only: false,
            message,
            message_kind: "bad".to_string(),
            locked,
            lang: if en { "en".to_string() } else { "zh-CN".to_string() },
        };
        return html_response(StatusCode::UNAUTHORIZED, pair_page(&opts), true);
    }
    app.failures.lock().unwrap().remove(&ip);
    complete_pairing(&app, &headers)
}

/// Unauthenticated route handling (pairing pages / 401). Returns None when the
/// request is an authenticated proxy request and should continue.
pub(crate) async fn handle_remote_request(req: Request<Incoming>, peer: std::net::SocketAddr, app: Arc<App>) -> Response<BoxBodyType> {
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let query = req.uri().query().map(|q| q.to_string());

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
                    html_for_error(
                        "二维码已失效",
                        "这张二维码已经过期或已经用过。",
                        "回到电脑上的 DSH「设置 → 远程控制」，刷新二维码后重新扫描。",
                    ),
                    false,
                );
            }
            return complete_pairing(&app, req.headers());
        }
        return pair_page_response(&app, req.headers(), peer, None, false, StatusCode::OK);
    }
    if path == format!("{NS}/pair") {
        return handle_pair_route(req, peer, app).await;
    }
    // Paired devices may ask for the diagnostics document. The host route runs
    // the end-to-end checks; the core only lets an authenticated device through
    // and proxies it like any other page.
    if path == format!("{NS}/doctor") {
        if authenticate(&app, req.headers()).is_none() {
            return text_response(StatusCode::UNAUTHORIZED, "Unauthorized\n");
        }
        return proxy_http(req, app).await;
    }
    if path.starts_with(&format!("{NS}/")) {
        return text_response(StatusCode::NOT_FOUND, "Not Found\n");
    }

    let ws = is_websocket_upgrade(req.headers());
    if authenticate(&app, req.headers()).is_none() {
        if ws {
            return text_response(StatusCode::UNAUTHORIZED, "Unauthorized\n");
        }
        if is_navigation(&method, req.headers(), &path) {
            return pair_page_response(&app, req.headers(), peer, None, false, StatusCode::OK);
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
