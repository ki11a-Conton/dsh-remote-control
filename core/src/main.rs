mod config;
mod pages;
mod tunnel;

use bytes::Bytes;
use config::{
    b64url_sha256, hash_secret, iso_from_ms, iso_now, now_ms, parse_iso_ms, random_b64url,
    random_digits6, safe_equal, write_atomic, Config, Device, State,
};
use http::header::{
    ACCEPT, CONNECTION, CONTENT_TYPE, COOKIE, HOST, LOCATION, ORIGIN, REFERER, SET_COOKIE, UPGRADE,
};
use http::{HeaderMap, HeaderName, HeaderValue, Method, Request, Response, StatusCode, Uri, Version};
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Incoming;
use hyper::server::conn::http1 as server_http1;
use hyper::service::service_fn;
use hyper::upgrade;
use hyper_util::rt::TokioIo;
use pages::{error_page, pair_page, PairPageOptions};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tunnel::TunnelManager;

const NS: &str = "/__remote_control__";
const DEVICE_COOKIE: &str = "dsh_rc_device";
const MAX_PAIR_BODY: usize = 16 * 1024;
const MAX_REQUEST_BODY: usize = 128 * 1024 * 1024;
const PIN_MAX_FAILURES: u32 = 5;
const PIN_LOCK_WINDOW_MS: i64 = 10 * 60 * 1000;

type BoxError = Box<dyn std::error::Error + Send + Sync>;
type BoxBodyType = BoxBody<Bytes, BoxError>;

struct Upstream {
    origin: String,
    host: String,
    hostname: String,
    port: u16,
    authority: String,
}

#[derive(Clone, Debug)]
struct PublicEntry {
    base: String,
    host: String,
    label: String,
}

#[derive(Clone, Debug)]
struct AddrEntry {
    address: String,
    kind: String,
    label: String,
}

#[derive(Clone, Debug)]
struct FailEntry {
    count: u32,
    first_ms: i64,
    until_ms: i64,
}

struct App {
    home: PathBuf,
    data_dir: PathBuf,
    config_path: PathBuf,
    config_write_path: PathBuf,
    state_path: PathBuf,
    config: Config,
    upstream: Upstream,
    state: Mutex<State>,
    failures: Mutex<HashMap<String, FailEntry>>,
    ticket_url: String,
    ticket_secret: String,
    ticket_cache: Mutex<Option<String>>,
    admin_secret: String,
    public_entries: Vec<PublicEntry>,
    advertised: Vec<AddrEntry>,
    bound_port: u16,
    running: bool,
    errors: Vec<String>,
    warnings: Vec<String>,
    tunnels: Vec<TunnelManager>,
    config_root: Mutex<Value>,
}

// ---------------------------------------------------------------------------
// small HTTP helpers
// ---------------------------------------------------------------------------

fn full_body(data: impl Into<Bytes>) -> BoxBodyType {
    Full::new(data.into())
        .map_err(|never| -> BoxError { match never {} })
        .boxed()
}

fn empty_body() -> BoxBodyType {
    full_body(Bytes::new())
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> &'a str {
    headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or("")
}

fn has_header(headers: &HeaderMap, name: &str) -> bool {
    headers.contains_key(name)
}

fn json_response(status: StatusCode, value: &Value) -> Response<BoxBodyType> {
    let body = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    let mut res = Response::new(full_body(body));
    *res.status_mut() = status;
    res.headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8"));
    res.headers_mut()
        .insert("cache-control", HeaderValue::from_static("no-store"));
    res
}

fn text_response(status: StatusCode, text: impl Into<Bytes>) -> Response<BoxBodyType> {
    let mut res = Response::new(full_body(text));
    *res.status_mut() = status;
    res.headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    res.headers_mut()
        .insert("cache-control", HeaderValue::from_static("no-store"));
    res
}

fn html_response(status: StatusCode, html: String, same_origin_referrer: bool) -> Response<BoxBodyType> {
    let mut res = Response::new(full_body(html));
    *res.status_mut() = status;
    res.headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    res.headers_mut()
        .insert("cache-control", HeaderValue::from_static("no-store"));
    res.headers_mut()
        .insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    res.headers_mut().insert(
        "referrer-policy",
        HeaderValue::from_static(if same_origin_referrer { "same-origin" } else { "no-referrer" }),
    );
    res
}

fn redirect(location: &str, extra: &[(&str, String)]) -> Response<BoxBodyType> {
    let mut res = Response::new(empty_body());
    *res.status_mut() = StatusCode::SEE_OTHER;
    res.headers_mut()
        .insert(LOCATION, HeaderValue::from_str(location).unwrap_or(HeaderValue::from_static("/")));
    res.headers_mut()
        .insert("cache-control", HeaderValue::from_static("no-store"));
    for (name, value) in extra {
        if let (Ok(n), Ok(v)) = (HeaderName::from_bytes(name.as_bytes()), HeaderValue::from_str(value)) {
            res.headers_mut().append(n, v);
        }
    }
    res
}

fn html_for_error(title: &str, message: &str, hint: &str) -> String {
    error_page(title, message, hint)
}

fn server_error(title: &str, message: &str) -> Response<BoxBodyType> {
    html_response(StatusCode::BAD_GATEWAY, html_for_error(title, message, ""), false)
}

// ---------------------------------------------------------------------------
// request metadata helpers
// ---------------------------------------------------------------------------

fn normalize_ip(value: &str) -> String {
    let trimmed = value.trim();
    trimmed.strip_prefix("::ffff:").unwrap_or(trimmed).to_string()
}

fn client_ip(headers: &HeaderMap, peer: std::net::SocketAddr) -> String {
    if let Some(xff) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
        if let Some(last) = xff.split(',').map(|s| s.trim()).filter(|s| !s.is_empty()).last() {
            return normalize_ip(last);
        }
    }
    if let Some(cf) = headers.get("cf-connecting-ip").and_then(|v| v.to_str().ok()) {
        if !cf.trim().is_empty() {
            return normalize_ip(cf);
        }
    }
    normalize_ip(&peer.ip().to_string())
}

fn is_loopback_peer(peer: std::net::SocketAddr) -> bool {
    peer.ip().is_loopback()
}

/// Whether the request arrived through a public entry. Tunnelled requests come
/// from the loopback proxy with forwarding headers; direct requests are matched
/// on their Host header against the configured public origins.
fn is_public_request(public_entries: &[PublicEntry], headers: &HeaderMap, peer: std::net::SocketAddr) -> bool {
    let forwarded = !header_str(headers, "x-forwarded-for").trim().is_empty()
        || !header_str(headers, "cf-connecting-ip").trim().is_empty();
    if is_loopback_peer(peer) && forwarded {
        return true;
    }
    let host = header_str(headers, "host").trim().to_lowercase();
    if host.is_empty() {
        return false;
    }
    let host_no_port = host.split(':').next().unwrap_or(&host).to_string();
    public_entries.iter().any(|entry| {
        let pub_host = entry.host.to_lowercase();
        let pub_no_port = pub_host.split(':').next().unwrap_or(&pub_host).to_string();
        host == pub_host || host_no_port == pub_no_port
    })
}

/// (access_code_enabled, public_only)
fn pair_page_options(public_entries: &[PublicEntry], config: &Config, headers: &HeaderMap, peer: std::net::SocketAddr) -> (bool, bool) {
    let public = is_public_request(public_entries, headers, peer);
    let code_enabled = config.access_code_enabled && (!public || config.allow_public_access_code);
    let public_only = public && config.access_code_enabled && !config.allow_public_access_code;
    (code_enabled, public_only)
}

fn is_cross_site(headers: &HeaderMap) -> bool {
    let fetch_site = header_str(headers, "sec-fetch-site").to_lowercase();
    if fetch_site == "cross-site" {
        return true;
    }
    let origin = headers.get(ORIGIN).and_then(|v| v.to_str().ok()).unwrap_or("");
    if origin.is_empty() {
        return false;
    }
    if origin.trim().eq_ignore_ascii_case("null") {
        // Chromium sends Origin: null for same-origin form POSTs from pages with
        // Referrer-Policy: no-referrer. Only trust it with same-origin metadata.
        return fetch_site != "same-origin";
    }
    match url::Url::parse(origin) {
        Ok(parsed) => {
            if parsed.scheme() != "http" && parsed.scheme() != "https" {
                return true;
            }
            let host = match (parsed.host_str(), parsed.port()) {
                (Some(h), Some(p)) => format!("{h}:{p}"),
                (Some(h), None) => h.to_string(),
                _ => return true,
            };
            host.to_lowercase() != header_str(headers, "host").trim().to_lowercase()
        }
        Err(_) => true,
    }
}

/// Cross-site check for the pairing POST. Pairing always requires an
/// unguessable one-time token or the 6-digit access code, so a cross-site
/// form cannot succeed without knowing the secret. WebKit (iOS Safari /
/// Chrome on iOS) sends `Origin: null` for no-referrer form posts and may omit
/// Sec-Fetch metadata, which must not be mistaken for a cross-site attack.
fn is_cross_site_pair(headers: &HeaderMap) -> bool {
    let fetch_site = header_str(headers, "sec-fetch-site").to_lowercase();
    if fetch_site == "cross-site" {
        return true;
    }
    let origin = headers.get(ORIGIN).and_then(|v| v.to_str().ok()).unwrap_or("");
    if origin.trim().eq_ignore_ascii_case("null") {
        return false;
    }
    is_cross_site(headers)
}

fn is_navigation(method: &Method, headers: &HeaderMap, path: &str) -> bool {
    if method != Method::GET && method != Method::HEAD {
        return false;
    }
    let accept = header_str(headers, "accept");
    accept.contains("text/html") || path == "/" || path == "/index.html"
}

fn is_websocket_upgrade(headers: &HeaderMap) -> bool {
    let upgrade_ok = headers
        .get(UPGRADE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.eq_ignore_ascii_case("websocket"))
        .unwrap_or(false);
    upgrade_ok && headers.contains_key("sec-websocket-key")
}

fn parse_cookie_header(cookie: &str, name: &str) -> Option<String> {
    for piece in cookie.split(';') {
        if let Some((key, value)) = piece.split_once('=') {
            if key.trim() == name {
                return Some(value.trim().to_string());
            }
        }
    }
    None
}

fn query_param(query: Option<&str>, key: &str) -> Option<String> {
    let query = query?;
    url::form_urlencoded::parse(query.as_bytes())
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
}

// ---------------------------------------------------------------------------
// config / state persistence
// ---------------------------------------------------------------------------

/// Some sandboxed DSH launches give plugin children a token that can read the
/// user's DSH home but not write it. Probe with a real write so state and
/// pairing tokens survive core restarts there too.
fn probe_writable_dir(dir: &Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(
        ".remote-control-write-probe-{}-{}",
        std::process::id(),
        random_b64url(3).replace(['-', '_'], "x")
    ));
    match std::fs::write(&probe, b"ok") {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn resolve_data_dir(home: &Path) -> PathBuf {
    if probe_writable_dir(home) {
        return home.to_path_buf();
    }
    let base = std::env::var("DSH_PHONE_DATA_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::current_exe()
                .ok()
                .and_then(|exe| exe.parent().map(|p| p.to_path_buf()))
                .unwrap_or_else(|| PathBuf::from("."))
        });
    let runtime = base.join(".runtime");
    if probe_writable_dir(&runtime) {
        return runtime;
    }
    let fallback = std::env::temp_dir().join("dsh-plugin-phone-remote");
    if probe_writable_dir(&fallback) {
        return fallback;
    }
    home.to_path_buf()
}

fn load_state_at(path: &Path) -> Option<State> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<State>(&text).ok())
}

/// Merge two state files by device id (newest lastSeen wins) and keep the
/// pair token with the later expiry. Used when the primary file still has
/// older devices but the writable fallback has newer pairings.
fn merge_states(mut a: State, b: State) -> State {
    for device in b.devices {
        match a.devices.iter_mut().find(|d| d.id == device.id) {
            Some(existing) => {
                if device.last_seen_at > existing.last_seen_at {
                    *existing = device;
                }
            }
            None => a.devices.push(device),
        }
    }
    if b.pair_expires_at > a.pair_expires_at && !b.pair_token.is_empty() {
        a.pair_token = b.pair_token;
        a.pair_expires_at = b.pair_expires_at;
    }
    a.version = 1;
    a
}

fn save_config(app: &App) {
    let mut root = app.config_root.lock().unwrap().clone();
    if !root.is_object() {
        root = json!({});
    }
    if let Some(obj) = root.as_object_mut() {
        obj.insert("version".to_string(), json!(1));
        obj.insert("updatedAt".to_string(), json!(iso_now()));
        obj.insert("config".to_string(), serde_json::to_value(&app.config).unwrap_or(json!({})));
    }
    let text = format!("{}\n", serde_json::to_string_pretty(&root).unwrap_or_else(|_| "{}".to_string()));
    if let Err(err) = write_atomic(&app.config_write_path, &text) {
        eprintln!("[core] write config failed: {err}");
    }
    *app.config_root.lock().unwrap() = root;
}

fn save_state_file(app: &App, state: &State) {
    let value = serde_json::to_value(state).unwrap_or_else(|_| json!({}));
    let text = format!("{}\n", serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".to_string()));
    if let Err(err) = write_atomic(&app.state_path, &text) {
        eprintln!("[core] write state failed: {err}");
    }
}

fn rotate_pair_token(config: &Config, state: &mut State) {
    state.pair_token = random_b64url(32);
    state.pair_expires_at = now_ms() + (config.pair_ttl_minutes as i64) * 60_000;
}

fn describe_user_agent(ua: &str) -> String {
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

fn build_public_entries(config: &Config) -> Vec<PublicEntry> {
    let mut bases: Vec<String> = Vec::new();
    for base in config.public_base_urls.iter().chain(std::iter::once(&config.public_base_url)) {
        if let Some(normalized) = config::normalize_public_base_url(base) {
            if !bases.contains(&normalized) {
                bases.push(normalized);
            }
        }
    }
    bases
        .into_iter()
        .filter_map(|base| {
            let url = url::Url::parse(&base).ok()?;
            let host = url.host_str()?.to_string();
            let host_with_port = match url.port() {
                Some(port) => format!("{host}:{port}"),
                None => host.clone(),
            };
            let label = if let Some(custom) = config.public_labels.get(&host.to_lowercase()) {
                format!("外网入口 · {custom}")
            } else if host.ends_with(".ts.net") {
                "外网入口 · Tailscale Funnel".to_string()
            } else if host.ends_with(".sslip.io") {
                "外网入口 · 自建服务器".to_string()
            } else {
                format!("外网入口 · {host}")
            };
            Some(PublicEntry {
                base,
                host: host_with_port,
                label,
            })
        })
        .collect()
}

fn is_private_v4(ip: std::net::Ipv4Addr) -> bool {
    let octets = ip.octets();
    octets[0] == 10
        || (octets[0] == 172 && (16..=31).contains(&octets[1]))
        || (octets[0] == 192 && octets[1] == 168)
        || (octets[0] == 100 && (64..=127).contains(&octets[1]))
}

fn classify_address(ip: std::net::Ipv4Addr) -> &'static str {
    let o = ip.octets();
    if o[0] == 100 && (64..=127).contains(&o[1]) {
        "tailscale"
    } else {
        "lan"
    }
}

fn discover_addresses() -> Vec<AddrEntry> {
    let mut found = Vec::new();
    if let Ok(interfaces) = if_addrs::get_if_addrs() {
        for iface in interfaces {
            if let if_addrs::IfAddr::V4(if_v4) = iface.addr {
                let v4 = if_v4.ip;
                if v4.is_loopback() {
                    continue;
                }
                let name_lower = iface.name.to_lowercase();
                if !is_private_v4(v4) && !name_lower.contains("tailscale") {
                    continue;
                }
                let kind = classify_address(v4);
                let label = if kind == "tailscale" {
                    format!("Tailscale · {}", iface.name)
                } else {
                    format!("局域网 · {}", iface.name)
                };
                found.push(AddrEntry {
                    address: v4.to_string(),
                    kind: kind.to_string(),
                    label,
                });
            }
        }
    }
    found.sort_by(|a, b| {
        if a.kind != b.kind {
            if a.kind == "tailscale" { std::cmp::Ordering::Less } else { std::cmp::Ordering::Greater }
        } else {
            a.address.cmp(&b.address)
        }
    });
    found.dedup_by(|a, b| a.address == b.address);
    found
}

/// Returns (listen addrs, advertised entries, warnings).
fn resolve_address_plan(config: &Config) -> (Vec<std::net::IpAddr>, Vec<AddrEntry>, Vec<String>) {
    let mut warnings = Vec::new();
    let auto = discover_addresses();
    let bind_list: Vec<String> = if config.bind.is_empty() { vec!["auto".to_string()] } else { config.bind.clone() };
    let use_auto = bind_list.iter().any(|b| b == "auto");
    let mut explicit: Vec<AddrEntry> = Vec::new();
    let mut wildcard: Option<std::net::IpAddr> = None;
    for raw in &bind_list {
        if raw == "auto" {
            continue;
        }
        let address = raw.trim().trim_matches(|c| c == '[' || c == ']').to_string();
        if address.is_empty() {
            continue;
        }
        if address == "0.0.0.0" || address == "::" {
            if let Ok(ip) = address.parse::<std::net::IpAddr>() {
                wildcard = Some(ip);
            }
            continue;
        }
        if let Ok(ip) = address.parse::<std::net::IpAddr>() {
            if ip.is_loopback() {
                continue;
            }
            let kind = match ip {
                std::net::IpAddr::V4(v4) => classify_address(v4),
                _ => "lan",
            };
            explicit.push(AddrEntry {
                address: ip.to_string(),
                kind: kind.to_string(),
                label: if kind == "tailscale" { "Tailscale".to_string() } else { "局域网".to_string() },
            });
        }
    }
    let mut advertised: Vec<AddrEntry> = Vec::new();
    if use_auto || (wildcard.is_some() && explicit.is_empty()) {
        advertised.extend(auto);
    }
    advertised.extend(explicit);
    let mut seen = std::collections::HashSet::new();
    advertised.retain(|a| seen.insert(a.address.clone()));

    let mut listen: Vec<std::net::IpAddr> = Vec::new();
    if let Some(wild) = wildcard {
        listen.push(wild);
    } else {
        listen.push(std::net::IpAddr::V4(std::net::Ipv4Addr::new(127, 0, 0, 1)));
        for entry in &advertised {
            if let Ok(ip) = entry.address.parse::<std::net::IpAddr>() {
                if !listen.contains(&ip) && !ip.is_loopback() {
                    listen.push(ip);
                }
            }
        }
    }
    if advertised.is_empty() && config.public_base_urls.is_empty() && config.public_base_url.is_empty() {
        warnings.push("没有找到手机可达的局域网/Tailscale 地址；当前只监听本机回环。".to_string());
    }
    (listen, advertised, warnings)
}

async fn free_port() -> Option<u16> {
    TcpListener::bind(("127.0.0.1", 0))
        .await
        .ok()
        .and_then(|l| l.local_addr().ok())
        .map(|a| a.port())
}

fn parse_upstream(raw: &str) -> Result<Upstream, String> {
    let url = url::Url::parse(raw.trim()).map_err(|e| format!("upstream URL 无效: {e}"))?;
    if url.scheme() != "http" {
        return Err(format!("Rust 内核目前只支持本机 http 上游，收到: {}", url.scheme()));
    }
    let hostname = url.host_str().ok_or_else(|| "upstream 缺少主机名".to_string())?.to_string();
    let port = url.port().unwrap_or(80);
    let authority = if port == 80 { hostname.clone() } else { format!("{hostname}:{port}") };
    Ok(Upstream {
        origin: format!("http://{authority}"),
        host: authority.clone(),
        hostname,
        port,
        authority,
    })
}

// ---------------------------------------------------------------------------
// pair / auth helpers
// ---------------------------------------------------------------------------

fn pair_url_for(app: &App, base: &str, token: &str) -> String {
    format!("{base}{NS}/pair#t={token}")
}

fn lan_pair_url(app: &App, address: &str, token: &str) -> String {
    let host = if address.contains(':') && !address.starts_with('[') {
        format!("[{address}]")
    } else {
        address.to_string()
    };
    format!("http://{host}:{}{NS}/pair#t={token}", app.bound_port)
}

fn has_current_dsh_cookie(upstream_authority: &str, cookie: &str) -> bool {
    let name = format!("dsh-auth-{}", b64url_sha256(upstream_authority));
    cookie.split(';').any(|piece| piece.trim().starts_with(&format!("{name}=")))
}

fn append_token(raw: &str, token: &str) -> String {
    let (base, hash) = match raw.find('#') {
        Some(i) => (&raw[..i], &raw[i..]),
        None => (raw, ""),
    };
    let (pathname, query) = match base.find('?') {
        Some(i) => (&base[..i], &base[i + 1..]),
        None => (base, ""),
    };
    let mut params: Vec<(String, String)> = url::form_urlencoded::parse(query.as_bytes())
        .filter(|(k, _)| k != "token")
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    params.push(("token".to_string(), token.to_string()));
    let encoded: String = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(params.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .finish();
    format!("{pathname}?{encoded}{hash}")
}

fn refresh_device_cookie(headers: &HeaderMap, max_age_days: u32) -> Option<String> {
    let raw = header_str(headers, "cookie");
    let value = parse_cookie_header(raw, DEVICE_COOKIE)?;
    Some(format!(
        "{DEVICE_COOKIE}={value}; Path=/; HttpOnly; SameSite=Lax; Max-Age={}",
        max_age_days as u64 * 24 * 60 * 60
    ))
}

fn authenticate(app: &App, headers: &HeaderMap) -> Option<String> {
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

fn rotate_pair_token_and_save(app: &App) {
    let mut state = app.state.lock().unwrap();
    rotate_pair_token(&app.config, &mut state);
    save_state_file(app, &state);
}

fn revoke_device(app: &App, id: &str) {
    let mut state = app.state.lock().unwrap();
    let before = state.devices.len();
    state.devices.retain(|d| d.id != id);
    if state.devices.len() != before {
        save_state_file(app, &state);
    }
}

fn complete_pairing(app: &App, headers: &HeaderMap) -> Response<BoxBodyType> {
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

fn locked_until(app: &App, ip: &str) -> Option<i64> {
    let map = app.failures.lock().unwrap();
    map.get(ip).and_then(|e| if e.until_ms > now_ms() { Some(e.until_ms) } else { None })
}

fn record_pin_failure(app: &App, ip: &str) -> FailEntry {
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

// ---------------------------------------------------------------------------
// ticket callback
// ---------------------------------------------------------------------------

fn dechunk_http_body(body: &str) -> String {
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

fn fetch_ticket_blocking(url: &str, secret: &str) -> Result<String, String> {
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

async fn get_ticket(app: &Arc<App>, force: bool) -> String {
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

async fn with_ticket(app: &Arc<App>, raw: &str, cookie: &str, force: bool) -> String {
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

// ---------------------------------------------------------------------------
// status / admin API
// ---------------------------------------------------------------------------

fn status_value(app: &App) -> Value {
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
        errors.push("没有找到手机可达的地址（请检查 bind / 网络接口）".to_string());
    }
    let running = app.running && app.config.enabled;
    json!({
        "version": "3.2.1",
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
    })
}

async fn handle_admin(req: Request<Incoming>, app: Arc<App>) -> Response<BoxBodyType> {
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
        (_, "/status") | (_, "/refresh") | (_, "/revoke") => {
            json_response(StatusCode::METHOD_NOT_ALLOWED, &json!({"error": "method-not-allowed"}))
        }
        _ => json_response(StatusCode::NOT_FOUND, &json!({"error": "not-found"})),
    }
}

// ---------------------------------------------------------------------------
// pair pages / pairing flow
// ---------------------------------------------------------------------------

fn pair_page_response(app: &App, headers: &HeaderMap, peer: std::net::SocketAddr, message: Option<&str>, locked: bool, status: StatusCode) -> Response<BoxBodyType> {
    let (access_code_enabled, public_only) = pair_page_options(&app.public_entries, &app.config, headers, peer);
    let opts = PairPageOptions {
        access_code_enabled,
        public_only,
        message: message.unwrap_or("").to_string(),
        message_kind: "bad".to_string(),
        locked,
    };
    html_response(status, pair_page(&opts), true)
}

/// A pair token is valid while it is non-empty, unexpired and matches in
/// constant time. Expired or already-rotated tokens are rejected.
fn token_valid(state: &Mutex<State>, token: &str) -> bool {
    let state = state.lock().unwrap();
    !state.pair_token.is_empty() && state.pair_expires_at > now_ms() && safe_equal(token, &state.pair_token)
}

fn parse_pair_body(content_type: &str, body: &[u8]) -> (String, String) {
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

enum PairRouteAction {
    Complete(Response<BoxBodyType>),
    Response(Response<BoxBodyType>),
}

async fn handle_pair_route(mut req: Request<Incoming>, peer: std::net::SocketAddr, app: Arc<App>) -> Response<BoxBodyType> {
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
                "请在电脑上刷新二维码，然后用手机相机扫码。",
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
        let message = if locked {
            "尝试次数过多，这个地址已被暂时锁定 10 分钟。".to_string()
        } else {
            format!("访问码不对，还可以再试 {} 次。", PIN_MAX_FAILURES.saturating_sub(entry.count))
        };
        let opts = PairPageOptions {
            access_code_enabled: true,
            public_only: false,
            message,
            message_kind: "bad".to_string(),
            locked,
        };
        return html_response(StatusCode::UNAUTHORIZED, pair_page(&opts), true);
    }
    app.failures.lock().unwrap().remove(&ip);
    complete_pairing(&app, &headers)
}

/// Unauthenticated route handling (pairing pages / 401). Returns None when the
/// request is an authenticated proxy request and should continue.
async fn handle_phone(mut req: Request<Incoming>, peer: std::net::SocketAddr, app: Arc<App>) -> Response<BoxBodyType> {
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

// ---------------------------------------------------------------------------
// HTTP proxy
// ---------------------------------------------------------------------------

fn forwarded_headers(upstream: &Upstream, source: &HeaderMap, cookie: &str) -> HeaderMap {
    let mut out = HeaderMap::new();
    let had_origin = source.contains_key(ORIGIN);
    let hop = [
        "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
        "te", "trailer", "transfer-encoding", "upgrade", "proxy-connection",
    ];
    for (name, value) in source.iter() {
        let lower = name.as_str().to_lowercase();
        if lower == "host" || lower == "origin" || lower == "cookie" || lower == "referer" || hop.contains(&lower.as_str()) {
            continue;
        }
        out.append(name.clone(), value.clone());
    }
    if let Ok(v) = HeaderValue::from_str(&upstream.host) {
        out.insert(HOST, v);
    }
    if !cookie.is_empty() {
        if let Ok(v) = HeaderValue::from_str(cookie) {
            out.insert(COOKIE, v);
        }
    }
    if had_origin {
        if let Ok(v) = HeaderValue::from_str(&upstream.origin) {
            out.insert(ORIGIN, v);
        }
    }
    out
}

fn rewrite_location(value: &str, request_host: &str, upstream_origin: &str) -> String {
    if let Some(rest) = value.strip_prefix(upstream_origin) {
        if rest.is_empty() || rest.starts_with('/') || rest.starts_with('?') || rest.starts_with('#') {
            return format!("http://{request_host}{rest}");
        }
    }
    value.to_string()
}

/// Rewrite an upstream absolute redirect to the public origin, preserving
/// https when the public entry terminates TLS (nginx / Cloudflare Tunnel).
fn rewrite_location_for_scheme(value: &str, request_host: &str, upstream_origin: &str, scheme: &str) -> String {
    let rewritten = rewrite_location(value, request_host, upstream_origin);
    if let Some(rest) = rewritten.strip_prefix("http://") {
        if scheme.eq_ignore_ascii_case("https") {
            return format!("https://{rest}");
        }
    }
    rewritten
}

fn upstream_request_uri(target: &str) -> Option<Uri> {
    let cleaned = target.split('#').next().unwrap_or("/");
    if cleaned.is_empty() {
        return Some(Uri::from_static("/"));
    }
    cleaned.parse::<Uri>().ok().or_else(|| Some(Uri::from_static("/")))
}

async fn connect_upstream(app: &Arc<App>) -> std::io::Result<TcpStream> {
    let stream = tokio::time::timeout(
        Duration::from_secs(10),
        TcpStream::connect((app.upstream.hostname.as_str(), app.upstream.port)),
    )
    .await
    .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "connect timeout"))??;
    Ok(stream)
}

async fn proxy_http(req: Request<Incoming>, app: Arc<App>) -> Response<BoxBodyType> {
    let method = req.method().clone();
    let (parts, body) = req.into_parts();
    let raw_path = parts
        .uri
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());
    let headers = parts.headers.clone();
    let cookie = header_str(&headers, "cookie").to_string();
    let host_for_redirects = header_str(&headers, "host").trim().to_string();
    let navigation = is_navigation(&method, &headers, parts.uri.path());

    // Request bodies are buffered with a generous cap. Responses remain fully
    // streaming, which is what the DSH UI needs for SSE/token streams.
    let bytes = match Limited::new(body, MAX_REQUEST_BODY).collect().await {
        Ok(collected) => collected.to_bytes(),
        Err(_) => return text_response(StatusCode::PAYLOAD_TOO_LARGE, "Payload Too Large\n"),
    };

    let stream = match connect_upstream(&app).await {
        Ok(s) => s,
        Err(err) => {
            eprintln!("[core] upstream connect failed: {err}");
            return server_error("DSH 上游不可用", "电脑上的 DSH 网页服务没有响应，请确认 DSH 仍在运行。");
        }
    };
    let io = TokioIo::new(stream);
    let (mut sender, conn) = match hyper::client::conn::http1::handshake::<_, Full<Bytes>>(io).await {
        Ok(pair) => pair,
        Err(err) => {
            eprintln!("[core] upstream handshake failed: {err}");
            return server_error("DSH 上游不可用", "电脑上的 DSH 网页服务没有响应，请确认 DSH 仍在运行。");
        }
    };
    let conn_task = tokio::spawn(async move {
        let _ = conn.await;
    });

    let mut attempt = 0;
    let final_res: Response<Incoming> = loop {
        let force = attempt > 0;
        let target = with_ticket(&app, &raw_path, &cookie, force).await;
        let uri = match upstream_request_uri(&target) {
            Some(uri) => uri,
            None => return server_error("DSH 上游不可用", "请求路径无效。"),
        };
        let fwd = forwarded_headers(&app.upstream, &headers, &cookie);
        let mut up_req = Request::builder()
            .method(method.clone())
            .uri(uri)
            .version(Version::HTTP_11)
            .body(Full::new(bytes.clone()))
            .expect("valid upstream request");
        *up_req.headers_mut() = fwd;
        let res = match sender.send_request(up_req).await {
            Ok(res) => res,
            Err(err) => {
                eprintln!("[core] upstream request failed: {err}");
                return server_error("DSH 上游不可用", "电脑上的 DSH 网页服务没有响应，请确认 DSH 仍在运行。");
            }
        };
        if res.status() == StatusCode::UNAUTHORIZED && navigation && attempt == 0 {
            attempt += 1;
            drop(res);
            continue;
        }
        break res;
    };
    drop(conn_task);

    let (up_parts, up_body) = final_res.into_parts();
    let mut out_headers = HeaderMap::new();
    let public_scheme = {
        let proto = header_str(&headers, "x-forwarded-proto")
            .split(',')
            .next()
            .unwrap_or("")
            .trim()
            .to_lowercase();
        if proto.is_empty() { "http".to_string() } else { proto }
    };
    let hop = [
        "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
        "te", "trailer", "transfer-encoding", "upgrade", "proxy-connection",
    ];
    for (name, value) in up_parts.headers.iter() {
        let lower = name.as_str().to_lowercase();
        if hop.contains(&lower.as_str()) {
            continue;
        }
        if lower == "location" {
            if let Ok(text) = value.to_str() {
                if let Ok(v) = HeaderValue::from_str(&rewrite_location_for_scheme(
                    text,
                    &host_for_redirects,
                    &app.upstream.origin,
                    &public_scheme,
                )) {
                    out_headers.append(name.clone(), v);
                }
                continue;
            }
        }
        if lower == "set-cookie" {
            if let Ok(text) = value.to_str() {
                // DSH sets its browser session cookie with SameSite=Strict.
                // When a phone arrives from another app (QR scanner, chat),
                // Strict cookies are dropped during the ticket-exchange
                // redirect chain, which makes the core retry forever. Lax
                // still withholds the cookie from cross-site subrequests and
                // POSTs, and the core additionally enforces CSRF checks.
                if text.starts_with("dsh-auth-") && text.contains("SameSite=Strict") {
                    let fixed = text.replacen("SameSite=Strict", "SameSite=Lax", 1);
                    if let Ok(v) = HeaderValue::from_str(&fixed) {
                        out_headers.append(name.clone(), v);
                        continue;
                    }
                }
            }
        }
        out_headers.append(name.clone(), value.clone());
    }
    if navigation || parts.uri.path().starts_with("/api/") {
        if let Some(cookie_header) = refresh_device_cookie(&headers, app.config.device_max_age_days) {
            if let Ok(v) = HeaderValue::from_str(&cookie_header) {
                out_headers.append(SET_COOKIE, v);
            }
        }
    }

    let mut res = Response::new(up_body.map_err(|e| -> BoxError { Box::new(e) }).boxed());
    *res.status_mut() = up_parts.status;
    *res.headers_mut() = out_headers;
    res
}

// ---------------------------------------------------------------------------
// WebSocket proxy (raw TCP splice to preserve frames exactly)
// ---------------------------------------------------------------------------

fn forwarded_ws_headers(app: &App, source: &HeaderMap, cookie: &str) -> HeaderMap {
    let mut out = HeaderMap::new();
    let had_origin = source.contains_key(ORIGIN);
    let hop = [
        "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
        "te", "trailer", "transfer-encoding", "upgrade", "proxy-connection",
        "host", "origin", "cookie", "referer",
    ];
    for (name, value) in source.iter() {
        let lower = name.as_str().to_lowercase();
        if hop.contains(&lower.as_str()) {
            continue;
        }
        out.append(name.clone(), value.clone());
    }
    if let Ok(v) = HeaderValue::from_str(&app.upstream.host) {
        out.insert(HOST, v);
    }
    if had_origin {
        if let Ok(v) = HeaderValue::from_str(&app.upstream.origin) {
            out.insert(ORIGIN, v);
        }
    }
    if !cookie.is_empty() {
        if let Ok(v) = HeaderValue::from_str(cookie) {
            out.insert(COOKIE, v);
        }
    }
    out.insert(CONNECTION, HeaderValue::from_static("Upgrade"));
    out.insert(
        UPGRADE,
        source.get(UPGRADE).cloned().unwrap_or_else(|| HeaderValue::from_static("websocket")),
    );
    out
}

async fn read_http_head(stream: &mut TcpStream) -> Result<(Vec<u8>, Vec<u8>), String> {
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let n = tokio::time::timeout(Duration::from_secs(20), stream.read(&mut chunk))
            .await
            .map_err(|_| "timeout".to_string())?
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("upstream closed before headers".to_string());
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = buf[..pos + 4].to_vec();
            let rest = buf[pos + 4..].to_vec();
            return Ok((head, rest));
        }
        if buf.len() > 128 * 1024 {
            return Err("upstream headers too large".to_string());
        }
    }
}

fn header_map_from_lines(lines: &str, skip: &[&str]) -> HeaderMap {
    let mut headers = HeaderMap::new();
    for line in lines.split("\r\n").skip(1) {
        if line.is_empty() {
            continue;
        }
        if let Some((name, value)) = line.split_once(':') {
            let lower = name.trim().to_lowercase();
            if skip.contains(&lower.as_str()) {
                continue;
            }
            if let (Ok(n), Ok(v)) = (HeaderName::from_bytes(lower.as_bytes()), HeaderValue::from_str(value.trim())) {
                headers.append(n, v);
            }
        }
    }
    headers
}

async fn proxy_ws(mut req: Request<Incoming>, app: Arc<App>) -> Response<BoxBodyType> {
    let on_upgrade = upgrade::on(&mut req);
    let (parts, _body) = req.into_parts();
    let raw_path = parts
        .uri
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());
    let headers = parts.headers.clone();
    let cookie = header_str(&headers, "cookie").to_string();
    let target = with_ticket(&app, &raw_path, &cookie, false).await;
    let ws_headers = forwarded_ws_headers(&app, &headers, &cookie);
    let mut upstream = match connect_upstream(&app).await {
        Ok(stream) => stream,
        Err(err) => {
            eprintln!("[core] upstream ws connect failed: {err}");
            return text_response(StatusCode::BAD_GATEWAY, "Bad Gateway\n");
        }
    };

    let mut request_head = format!("GET {target} HTTP/1.1\r\n").into_bytes();
    for (name, value) in ws_headers.iter() {
        request_head.extend_from_slice(name.as_str().as_bytes());
        request_head.extend_from_slice(b": ");
        request_head.extend_from_slice(value.as_bytes());
        request_head.extend_from_slice(b"\r\n");
    }
    request_head.extend_from_slice(b"\r\n");
    if let Err(err) = upstream.write_all(&request_head).await {
        eprintln!("[core] upstream ws write failed: {err}");
        return text_response(StatusCode::BAD_GATEWAY, "Bad Gateway\n");
    }

    let (head_bytes, leftover) = match read_http_head(&mut upstream).await {
        Ok(v) => v,
        Err(err) => {
            eprintln!("[core] upstream ws response failed: {err}");
            return text_response(StatusCode::BAD_GATEWAY, "Bad Gateway\n");
        }
    };
    let head_text = String::from_utf8_lossy(&head_bytes).to_string();
    let status_line = head_text.split("\r\n").next().unwrap_or("");
    let status_code: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(502);

    if status_code != 101 {
        // Upgrade refused upstream: forward the status and body as a plain HTTP
        // response so the browser fails the WebSocket cleanly.
        let mut body = leftover;
        let mut more = [0u8; 8192];
        loop {
            match tokio::time::timeout(Duration::from_secs(5), upstream.read(&mut more)).await {
                Ok(Ok(0)) | Err(_) => break,
                Ok(Ok(n)) => body.extend_from_slice(&more[..n]),
                Ok(Err(_)) => break,
            }
        }
        let headers_out = header_map_from_lines(&head_text, &["content-length", "transfer-encoding", "connection", "upgrade"]);
        let mut res = Response::new(full_body(body));
        *res.status_mut() = StatusCode::from_u16(status_code).unwrap_or(StatusCode::BAD_GATEWAY);
        *res.headers_mut() = headers_out;
        return res;
    }

    let mut out_headers = header_map_from_lines(&head_text, &["content-length", "transfer-encoding"]);
    if !out_headers.contains_key(CONNECTION) {
        out_headers.insert(CONNECTION, HeaderValue::from_static("Upgrade"));
    }
    if !out_headers.contains_key(UPGRADE) {
        out_headers.insert(UPGRADE, HeaderValue::from_static("websocket"));
    }

    tokio::spawn(async move {
        match on_upgrade.await {
            Ok(upgraded) => {
                let mut downstream = TokioIo::new(upgraded);
                if !leftover.is_empty() {
                    if downstream.write_all(&leftover).await.is_err() {
                        return;
                    }
                }
                let _ = tokio::io::copy_bidirectional(&mut downstream, &mut upstream).await;
            }
            Err(err) => {
                eprintln!("[core] downstream ws upgrade failed: {err}");
            }
        }
    });

    let mut res = Response::new(empty_body());
    *res.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
    *res.headers_mut() = out_headers;
    res
}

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
                        handle_phone(req, peer, app).await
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
        "# dsh-plugin-phone-remote 状态（本文件含访问入口地址，别外传）".to_string(),
        format!("# 更新时间: {}", iso_now()),
        String::new(),
        format!("电脑管理页（仅本机）: {}{NS}/admin", app.upstream.origin),
        format!("上游: {}", app.upstream.origin),
        format!("已监听端口: {}", app.bound_port),
        "手机入口:".to_string(),
    ];
    lines.extend(public_lines);
    lines.extend(lan_lines);
    if lines.last().map(|l| l == "手机入口:").unwrap_or(false) {
        lines.push("  (没有可用的手机地址; 检查 remote-control-config.json 的 bind/publicBaseUrl)".to_string());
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
    // Bind phone listeners first using only config and upstream.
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

    let mut phone_listeners: Vec<TcpListener> = Vec::new();
    let mut bound_port: u16 = 0;
    let mut running = false;
    let mut errors = errors;

    if !config.enabled {
        // No phone listener, no tunnel; admin surface remains available.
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
            phone_listeners = listeners;
            bound_port = phone_listeners[0].local_addr().map(|a| a.port()).unwrap_or(wanted);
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
        config_root = root;
    }
    if state_dirty {
        let value = serde_json::to_value(&*state_mutex.lock().unwrap()).unwrap_or_else(|_| json!({}));
        let text = format!("{}\n", serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".to_string()));
        if let Err(err) = write_atomic(&state_path, &text) {
            eprintln!("[core] write state failed: {err}");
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
        home: home.clone(),
        data_dir,
        config_path,
        config_write_path,
        state_path,
        config,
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
        config_root: Mutex::new(config_root),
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
    for listener in phone_listeners {
        let app_phone = app.clone();
        tokio::spawn(async move {
            serve_listener(listener, app_phone, false).await;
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
// ---------------------------------------------------------------------------
// Unit tests for the request-classification and forwarding logic.
//
// These functions decide who may pair, which requests count as "public"
// (access code refused), and what reaches the upstream. They were previously
// covered only end-to-end through a real socket by the Node integration
// tests; these tests pin the security decisions directly.
// ---------------------------------------------------------------------------
#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in pairs {
            map.append(*name, HeaderValue::from_str(value).unwrap());
        }
        map
    }

    fn public_entries(urls: &[&str]) -> Vec<PublicEntry> {
        build_public_entries(&Config {
            public_base_urls: urls.iter().map(|s| s.to_string()).collect(),
            ..Config::default()
        })
    }

    fn peer(ip: [u8; 4]) -> std::net::SocketAddr {
        std::net::SocketAddr::from((std::net::Ipv4Addr::from(ip), 40000))
    }

    // --- is_cross_site: the CSRF fence for state-changing requests ---------

    #[test]
    fn cross_site_rejects_cross_site_fetch_metadata() {
        assert!(is_cross_site(&headers(&[("sec-fetch-site", "cross-site")])));
        // Case-insensitive like the Fetch spec.
        assert!(is_cross_site(&headers(&[("sec-fetch-site", "Cross-Site")])));
    }

    #[test]
    fn cross_site_accepts_missing_and_same_origin_metadata() {
        // No Sec-Fetch-Site and no Origin: an old client, not an attack.
        assert!(!is_cross_site(&headers(&[])));
        assert!(!is_cross_site(&headers(&[("sec-fetch-site", "same-origin")])));
        assert!(!is_cross_site(&headers(&[("sec-fetch-site", "none")])));
    }

    #[test]
    fn cross_site_compares_origin_host_and_port_against_host_header() {
        let same = headers(&[("host", "example.com"), ("origin", "https://example.com")]);
        assert!(!is_cross_site(&same));
        let other_host = headers(&[("host", "example.com"), ("origin", "https://evil.example")]);
        assert!(is_cross_site(&other_host));
        // A different port is a different origin.
        let other_port = headers(&[("host", "example.com:8443"), ("origin", "https://example.com:9443")]);
        assert!(is_cross_site(&other_port));
        // Host comparison is case-insensitive.
        let case = headers(&[("host", "EXAMPLE.com:8443"), ("origin", "https://example.com:8443")]);
        assert!(!is_cross_site(&case));
    }

    // `is_cross_site` must also refuse non-http(s) schemes and unparseable
    // origins rather than treat them as same-origin.
    #[test]
    fn cross_site_rejects_non_http_schemes_and_garbage_origins() {
        assert!(is_cross_site(&headers(&[("host", "a.test"), ("origin", "chrome-extension://abc")])));
        assert!(is_cross_site(&headers(&[("host", "a.test"), ("origin", "not a url")])));
    }

    /// `Origin: null` is what Chromium sends for a no-referrer same-origin
    /// form POST, but a genuinely cross-site sandboxed page sends it too, so it
    /// is only trusted alongside explicit same-origin metadata.
    #[test]
    fn cross_site_null_origin_is_trusted_only_with_same_origin_metadata() {
        assert!(!is_cross_site(&headers(&[("sec-fetch-site", "same-origin"), ("origin", "null")])));
        assert!(is_cross_site(&headers(&[("origin", "null")])));
        assert!(is_cross_site(&headers(&[("sec-fetch-site", "cross-site"), ("origin", "null")])));
    }

    /// The pairing POST is deliberately more permissive: WebKit (iOS) sends
    /// `Origin: null` and omits Sec-Fetch metadata for its form post. Pairing
    /// is still safe because it requires the one-time token or the access code.
    #[test]
    fn pair_cross_site_allows_webkit_null_origin_but_keeps_explicit_cross_site() {
        assert!(!is_cross_site_pair(&headers(&[("origin", "null")])));
        assert!(!is_cross_site_pair(&headers(&[("sec-fetch-site", "same-origin"), ("origin", "null")])));
        assert!(is_cross_site_pair(&headers(&[("sec-fetch-site", "cross-site")])));
        let other = headers(&[("host", "a.test"), ("origin", "https://evil.example")]);
        assert!(is_cross_site_pair(&other));
    }

    // --- is_navigation: which unauthenticated requests get the pair page ---

    #[test]
    fn navigation_is_get_or_head_that_looks_like_a_document() {
        let html = headers(&[("accept", "text/html,application/xhtml+xml")]);
        assert!(is_navigation(&Method::GET, &html, "/"));
        assert!(is_navigation(&Method::HEAD, &html, "/"));
        assert!(is_navigation(&Method::GET, &html, "/some/deep/link"));
        assert!(is_navigation(&Method::GET, &headers(&[]), "/"));
        assert!(is_navigation(&Method::GET, &headers(&[]), "/index.html"));
        // API calls, static assets and writes are not navigation.
        assert!(!is_navigation(&Method::GET, &headers(&[("accept", "application/json")]), "/api/session/list"));
        assert!(!is_navigation(&Method::GET, &headers(&[("accept", "*/*")]), "/assets/app.js"));
        assert!(!is_navigation(&Method::POST, &html, "/"));
        assert!(!is_navigation(&Method::DELETE, &html, "/"));
    }

    #[test]
    fn websocket_upgrade_requires_both_upgrade_header_and_key() {
        assert!(is_websocket_upgrade(&headers(&[("upgrade", "websocket"), ("sec-websocket-key", "x")])));
        assert!(is_websocket_upgrade(&headers(&[("upgrade", "WebSocket"), ("sec-websocket-key", "x")])));
        assert!(!is_websocket_upgrade(&headers(&[("upgrade", "websocket")])));
        assert!(!is_websocket_upgrade(&headers(&[("sec-websocket-key", "x")])));
        assert!(!is_websocket_upgrade(&headers(&[("upgrade", "h2c"), ("sec-websocket-key", "x")])));
    }

    // --- is_public_request / pair_page_options: access-code gate ----------
    //
    // A public entry must never accept the 6-digit access code. "Public" is
    // decided by (a) a loopback proxy peer that forwarded client headers, or
    // (b) a Host header naming a configured public origin.

    #[test]
    fn public_request_detects_tunnelled_loopback_with_forwarding_headers() {
        let entries = public_entries(&["https://remote.example.com"]);
        let xff = headers(&[("x-forwarded-for", "203.0.113.9")]);
        let cf = headers(&[("cf-connecting-ip", "203.0.113.9")]);
        assert!(is_public_request(&entries, &xff, peer([127, 0, 0, 1])));
        assert!(is_public_request(&entries, &cf, peer([127, 0, 0, 1])));
        // Loopback WITHOUT forwarding headers is a local client (the desktop).
        assert!(!is_public_request(&entries, &headers(&[]), peer([127, 0, 0, 1])));
    }

    #[test]
    fn public_request_matches_configured_host_even_from_a_lan_peer() {
        let entries = public_entries(&["https://remote.example.com", "https://host.withport.example:8443"]);
        let lan = peer([192, 168, 1, 50]);
        assert!(is_public_request(&entries, &headers(&[("host", "remote.example.com")]), lan));
        // Host comparison is case-insensitive and tolerates a default port.
        assert!(is_public_request(&entries, &headers(&[("host", "REMOTE.EXAMPLE.COM")]), lan));
        // A non-default port must match the configured one.
        assert!(is_public_request(&entries, &headers(&[("host", "host.withport.example:8443")]), lan));
        // Unrelated hosts (the LAN IP, another site) are not public.
        assert!(!is_public_request(&entries, &headers(&[("host", "192.168.1.50:18765")]), lan));
        assert!(!is_public_request(&entries, &headers(&[("host", "other.example.com")]), lan));
        assert!(!is_public_request(&entries, &headers(&[]), lan));
    }

    /// Forwarding headers alone must NOT make a non-loopback peer "public":
    /// a phone on the LAN can send `X-Forwarded-For` itself, and that must not
    /// let it dodge (or be pushed into) the access-code path.
    #[test]
    fn public_request_ignores_forwarding_headers_from_a_non_loopback_peer() {
        let entries = public_entries(&["https://remote.example.com"]);
        let lan = peer([192, 168, 1, 50]);
        let spoofed = headers(&[("host", "192.168.1.50:18765"), ("x-forwarded-for", "203.0.113.9")]);
        assert!(!is_public_request(&entries, &spoofed, lan));
    }

    #[test]
    fn pair_page_options_gate_the_access_code_on_public_entries() {
        let entries = public_entries(&["https://remote.example.com"]);
        let public_h = headers(&[("host", "remote.example.com")]);
        let lan_h = headers(&[("host", "192.168.1.50:18765")]);
        let any = peer([192, 168, 1, 50]);

        // Default config: code enabled, not allowed on public entries.
        let cfg = Config::default();
        assert_eq!(pair_page_options(&entries, &cfg, &lan_h, any), (true, false));
        assert_eq!(pair_page_options(&entries, &cfg, &public_h, any), (false, true));

        // Opt-in: code accepted everywhere.
        let opt_in = Config { allow_public_access_code: true, ..Config::default() };
        assert_eq!(pair_page_options(&entries, &opt_in, &public_h, any), (true, false));

        // Code disabled entirely: nothing is offered anywhere.
        let off = Config { access_code_enabled: false, ..Config::default() };
        assert_eq!(pair_page_options(&entries, &off, &lan_h, any), (false, false));
        assert_eq!(pair_page_options(&entries, &off, &public_h, any), (false, false));
    }

    // --- client_ip: what the lockout is keyed on ---------------------------

    #[test]
    fn client_ip_prefers_forwarded_headers_and_normalises_ipv4_mapped_v6() {
        let loopback = std::net::SocketAddr::from(([127, 0, 0, 1], 1));
        assert_eq!(client_ip(&headers(&[]), loopback), "127.0.0.1");
        assert_eq!(client_ip(&headers(&[("x-forwarded-for", "203.0.113.9")]), loopback), "203.0.113.9");
        // The last hop is the one our own proxy added: that is the client.
        assert_eq!(
            client_ip(&headers(&[("x-forwarded-for", "10.0.0.1, 203.0.113.9")]), loopback),
            "203.0.113.9"
        );
        assert_eq!(client_ip(&headers(&[("cf-connecting-ip", "198.51.100.7")]), loopback), "198.51.100.7");
        // X-Forwarded-For wins over CF-Connecting-IP when both are present.
        assert_eq!(
            client_ip(&headers(&[("x-forwarded-for", "203.0.113.9"), ("cf-connecting-ip", "198.51.100.7")]), loopback),
            "203.0.113.9"
        );
        // Empty / whitespace-only forwarding headers fall back to the peer.
        assert_eq!(client_ip(&headers(&[("x-forwarded-for", "  ")], ), loopback), "127.0.0.1");
        // IPv4-mapped IPv6 peers are reported as plain IPv4 so lockout keys match.
        // `SocketAddr` wants the mapped address bracketed; the IP itself is v4-mapped v6.
        let mapped: std::net::SocketAddr = "[::ffff:192.0.2.10]:5000".parse().unwrap();
        assert_eq!(client_ip(&headers(&[]), mapped), "192.0.2.10");
    }

    // --- parse_cookie_header / refresh_device_cookie -----------------------

    #[test]
    fn cookie_parsing_matches_the_exact_name_and_keeps_the_value_intact() {
        let raw = "a=1; dsh_rc_device=abc.def-_123; other=dsh_rc_device=fake; ";
        assert_eq!(parse_cookie_header(raw, "dsh_rc_device").as_deref(), Some("abc.def-_123"));
        assert_eq!(parse_cookie_header("dsh_rc_device=x", "dsh_rc_device").as_deref(), Some("x"));
        assert_eq!(parse_cookie_header("dsh_rc_deviceX=y", "dsh_rc_device"), None);
        assert_eq!(parse_cookie_header("other=1", "dsh_rc_device"), None);
        assert_eq!(parse_cookie_header("", "dsh_rc_device"), None);
        // The first occurrence wins, as browsers send the most specific path first.
        assert_eq!(parse_cookie_header("dsh_rc_device=one; dsh_rc_device=two", "dsh_rc_device").as_deref(), Some("one"));
    }

    #[test]
    fn device_cookie_is_reissued_httponly_lax_with_the_configured_max_age() {
        let h = headers(&[("cookie", "dsh_rc_device=id.secret")]);
        let set = refresh_device_cookie(&h, 30).unwrap();
        assert!(set.starts_with("dsh_rc_device=id.secret; Path=/; HttpOnly; SameSite=Lax; Max-Age="));
        assert!(set.ends_with(&2592000u64.to_string()));
        // No device cookie present: nothing to reissue.
        assert!(refresh_device_cookie(&headers(&[]), 30).is_none());
        assert!(refresh_device_cookie(&headers(&[("cookie", "other=1")]), 30).is_none());
    }

    // --- has_current_dsh_cookie / append_token: ticket exchange -----------

    #[test]
    fn dsh_auth_cookie_is_matched_by_the_upstream_authority_hash() {
        let authority = "127.0.0.1:5433";
        let name = format!("dsh-auth-{}", b64url_sha256(authority));
        assert!(has_current_dsh_cookie(authority, &format!("dsh_rc_device=a.b; {name}=cookievalue")));
        // A cookie minted for a different upstream port is not "current".
        assert!(!has_current_dsh_cookie("127.0.0.1:9999", &format!("{name}=cookievalue")));
        assert!(!has_current_dsh_cookie(authority, "dsh_rc_device=a.b"));
        // A different authority yields a different cookie name.
        assert_ne!(b64url_sha256("127.0.0.1:5433"), b64url_sha256("127.0.0.1:5434"));
    }

    #[test]
    fn append_token_replaces_any_existing_token_and_preserves_the_fragment() {
        assert_eq!(append_token("/x", "T"), "/x?token=T");
        assert_eq!(append_token("/x?a=1&b=2", "T"), "/x?a=1&b=2&token=T");
        // An old token in the URL never survives.
        assert_eq!(append_token("/x?token=OLD&a=1", "T"), "/x?a=1&token=T");
        assert_eq!(append_token("/x?token=OLD", "T"), "/x?token=T");
        // The fragment is not part of the query and is kept at the end.
        assert_eq!(append_token("/x?a=1#frag", "T"), "/x?a=1&token=T#frag");
        assert_eq!(append_token("/x#frag", "T"), "/x?token=T#frag");
        // Tokens are percent-encoded like any other query value.
        assert_eq!(append_token("/x", "a&b=c d"), "/x?token=a%26b%3Dc+d");
    }

    // --- token_valid: one-time pair token ----------------------------------

    #[test]
    fn pair_token_is_valid_only_when_present_unexpired_and_equal() {
        let live = now_ms() + 60_000;
        let state = State { pair_token: "tok-123".to_string(), pair_expires_at: live, ..State::default() };
        assert!(token_valid(&Mutex::new(state.clone()), "tok-123"));
        assert!(!token_valid(&Mutex::new(state.clone()), "tok-124"));
        assert!(!token_valid(&Mutex::new(state.clone()), ""));
        assert!(!token_valid(&Mutex::new(state.clone()), "TOK-123"));
        // An expired token is rejected even though it matches.
        let expired = State { pair_token: "tok-123".to_string(), pair_expires_at: now_ms() - 1, ..State::default() };
        assert!(!token_valid(&Mutex::new(expired), "tok-123"));
        // An empty stored token matches nothing, including an empty guess.
        let empty = State::default();
        assert!(!token_valid(&Mutex::new(empty), ""));
    }

    // --- parse_upstream: the only host we will proxy to --------------------

    #[test]
    fn upstream_must_be_plain_http_and_defaults_to_port_80() {
        let u = parse_upstream("http://127.0.0.1:5433").unwrap();
        assert_eq!((u.origin.as_str(), u.host.as_str(), u.hostname.as_str(), u.port), ("http://127.0.0.1:5433", "127.0.0.1:5433", "127.0.0.1", 5433));
        let d = parse_upstream("  http://localhost ").unwrap();
        assert_eq!((d.origin.as_str(), d.host.as_str(), d.authority.as_str(), d.port), ("http://localhost", "localhost", "localhost", 80));
        assert!(parse_upstream("https://127.0.0.1:5433").is_err());
        assert!(parse_upstream("file:///etc/passwd").is_err());
        assert!(parse_upstream("not a url").is_err());
        assert!(parse_upstream("").is_err());
    }

    // --- rewrite_location: redirects must not leak the upstream origin -----
    //
    // The phone must never be redirected to the upstream's loopback address,
    // which it cannot reach; absolute upstream redirects are rewritten to the
    // public entry the phone is already on.

    #[test]
    fn rewrite_location_maps_the_upstream_origin_to_the_request_host() {
        let up = "http://127.0.0.1:5433";
        assert_eq!(rewrite_location("http://127.0.0.1:5433/", "phone.example", up), "http://phone.example/");
        assert_eq!(rewrite_location("http://127.0.0.1:5433/a/b?x=1", "phone.example", up), "http://phone.example/a/b?x=1");
        assert_eq!(rewrite_location(&format!("{up}?ticket=t"), "phone.example", up), "http://phone.example?ticket=t");
        // Relative redirects pass through untouched.
        assert_eq!(rewrite_location("./", "phone.example", up), "./");
        assert_eq!(rewrite_location("/next", "phone.example", up), "/next");
    }

    /// A prefix that merely looks like the upstream origin (e.g. a longer
    /// hostname, or a different port) must NOT be rewritten.
    #[test]
    fn rewrite_location_does_not_rewrite_lookalike_origins() {
        let up = "http://127.0.0.1:5433";
        assert_eq!(rewrite_location("http://127.0.0.1:54331/x", "phone.example", up), "http://127.0.0.1:54331/x");
        assert_eq!(rewrite_location("http://127.0.0.1:5434/x", "phone.example", up), "http://127.0.0.1:5434/x");
        // An absolute URL to some other site is left alone.
        assert_eq!(rewrite_location("https://cdn.example/x", "phone.example", up), "https://cdn.example/x");
        // `http://upstream.evil` must not match origin `http://upstream`.
        let short = "http://upstream";
        assert_eq!(rewrite_location("http://upstream.evil/x", "phone.example", short), "http://upstream.evil/x");
    }

    #[test]
    fn rewrite_location_for_scheme_keeps_https_for_tls_entries() {
        let up = "http://127.0.0.1:5433";
        let r = rewrite_location_for_scheme("http://127.0.0.1:5433/a", "remote.example.com", up, "https");
        assert_eq!(r, "https://remote.example.com/a");
        let h = rewrite_location_for_scheme("http://127.0.0.1:5433/a", "192.168.1.50:18765", up, "http");
        assert_eq!(h, "http://192.168.1.50:18765/a");
        // Scheme matching is case-insensitive.
        assert_eq!(rewrite_location_for_scheme("http://127.0.0.1:5433/", "remote.example.com", up, "HTTPS"), "https://remote.example.com/");
        // A redirect that was not rewritten keeps its own scheme.
        assert_eq!(rewrite_location_for_scheme("https://cdn.example/x", "phone.example", up, "https"), "https://cdn.example/x");
    }

    // --- forwarded_headers: what actually reaches DSH ----------------------

    fn upstream() -> Upstream {
        parse_upstream("http://127.0.0.1:5433").unwrap()
    }

    #[test]
    fn forwarded_headers_strip_hop_by_hop_and_client_identity_headers() {
        let src = headers(&[
            ("host", "phone.example"),
            ("connection", "keep-alive"),
            ("upgrade", "websocket"),
            ("transfer-encoding", "chunked"),
            ("te", "trailers"),
            ("keep-alive", "timeout=5"),
            ("proxy-authorization", "Basic xyz"),
            ("proxy-connection", "keep-alive"),
            ("x-trailer", "x"),
            ("accept", "text/html"),
        ]);
        let out = forwarded_headers(&upstream(), &src, "");
        for gone in ["connection", "upgrade", "transfer-encoding", "te", "keep-alive", "proxy-authorization", "proxy-connection", "trailer"] {
            assert!(!out.contains_key(gone), "{gone} must not reach the upstream");
        }
        // End-to-end headers are preserved. `x-trailer` is NOT the hop-by-hop
        // `Trailer` header; only the exact RFC 7230 names are stripped.
        assert_eq!(out.get("accept").unwrap(), "text/html");
        assert_eq!(out.get("x-trailer").unwrap(), "x");
        // ...and Host is replaced with the upstream's, never the phone's.
        assert_eq!(out.get(HOST).unwrap(), "127.0.0.1:5433");
        assert!(!out.contains_key(COOKIE));
        assert!(!out.contains_key(ORIGIN));
    }

    /// The phone's cookies and Origin must never be forwarded as-is: the
    /// device cookie is plugin-internal, and Origin must appear to come from
    /// the upstream itself so DSH's own CSRF checks accept the request.
    #[test]
    fn forwarded_headers_replace_cookie_referer_and_origin() {
        let src = headers(&[
            ("host", "phone.example"),
            ("cookie", "dsh_rc_device=id.secret; dsh-auth-abc=1"),
            ("origin", "https://phone.example"),
            ("referer", "https://phone.example/some/page"),
        ]);
        let out = forwarded_headers(&upstream(), &src, "dsh-auth-abc=1");
        assert_eq!(out.get(COOKIE).unwrap(), "dsh-auth-abc=1");
        assert_eq!(out.get(ORIGIN).unwrap(), "http://127.0.0.1:5433");
        assert!(!out.contains_key("referer"), "the phone's Referer leaks the public entry URL");
        assert_eq!(out.get(HOST).unwrap(), "127.0.0.1:5433");
    }

    #[test]
    fn forwarded_headers_omit_origin_and_cookie_when_the_request_had_none() {
        let out = forwarded_headers(&upstream(), &headers(&[("host", "phone.example")]), "");
        assert!(!out.contains_key(ORIGIN));
        assert!(!out.contains_key(COOKIE));
    }

    #[test]
    fn upstream_request_uri_strips_the_fragment_and_never_forwards_it() {
        // The pair token lives in the fragment; it must not reach the upstream.
        assert_eq!(upstream_request_uri("/__remote_control__/pair#t=secret").unwrap().to_string(), "/__remote_control__/pair");
        assert_eq!(upstream_request_uri("/a/b?x=1#t=secret").unwrap().to_string(), "/a/b?x=1");
        assert_eq!(upstream_request_uri("/").unwrap().to_string(), "/");
        assert_eq!(upstream_request_uri("").unwrap().to_string(), "/");
        // A target the parser rejects degrades to "/" rather than failing the request.
        assert_eq!(upstream_request_uri("%zz").unwrap().to_string(), "/");
        // Note: `http::Uri` is lenient and accepts some malformed targets
        // (e.g. "://bad" parses as the path "://bad/"). That is harmless here
        // because a real request line cannot produce such a target, but it
        // means the "/" fallback only applies to targets the parser rejects.
        assert_eq!(upstream_request_uri("://bad").unwrap().to_string(), "://bad/");
    }
}