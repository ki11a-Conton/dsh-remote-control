//! Request classification and forwarding.
//!
//! The pure decisions that guard every phone request: which requests count as
//! cross-site, which entries are "public" (and therefore refuse the access
//! code), what the lockout is keyed on, whether a pair token is live, and
//! exactly which headers and redirects may reach the upstream.
//!
//! Everything here is free of I/O and of `App` so it can be unit-tested
//! directly; see the `tests` module at the bottom of this file.

use crate::config::{b64url_sha256, normalize_public_base_url, now_ms, safe_equal, Config};
use crate::{BoxBodyType, BoxError, PublicEntry, State, Upstream, DEVICE_COOKIE};
use bytes::Bytes;
use http::header::{CONTENT_TYPE, COOKIE, HOST, LOCATION, ORIGIN, UPGRADE};
use http::{HeaderMap, HeaderName, HeaderValue, Method, Response, StatusCode, Uri};
use http_body_util::{BodyExt, Full};
use crate::pages::{error_page, ErrorCode};
use serde_json::Value;
use std::sync::Mutex;

// ---------------------------------------------------------------------------
// small HTTP helpers
// ---------------------------------------------------------------------------

pub(crate) fn full_body(data: impl Into<Bytes>) -> BoxBodyType {
    Full::new(data.into())
        .map_err(|never| -> BoxError { match never {} })
        .boxed()
}

pub(crate) fn empty_body() -> BoxBodyType {
    full_body(Bytes::new())
}

pub(crate) fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> &'a str {
    headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or("")
}

pub(crate) fn json_response(status: StatusCode, value: &Value) -> Response<BoxBodyType> {
    let body = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    let mut res = Response::new(full_body(body));
    *res.status_mut() = status;
    res.headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static("application/json; charset=utf-8"));
    res.headers_mut()
        .insert("cache-control", HeaderValue::from_static("no-store"));
    res
}

pub(crate) fn text_response(status: StatusCode, text: impl Into<Bytes>) -> Response<BoxBodyType> {
    let mut res = Response::new(full_body(text));
    *res.status_mut() = status;
    res.headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    res.headers_mut()
        .insert("cache-control", HeaderValue::from_static("no-store"));
    res
}

pub(crate) fn html_response(status: StatusCode, html: String, same_origin_referrer: bool) -> Response<BoxBodyType> {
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

pub(crate) fn redirect(location: &str, extra: &[(&str, String)]) -> Response<BoxBodyType> {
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

pub(crate) fn html_for_error(lang: &str, code: ErrorCode, action_href: &str) -> String {
    error_page(lang, code, action_href)
}

pub(crate) fn server_error(code: ErrorCode, lang: &str, retry_href: &str) -> Response<BoxBodyType> {
    html_response(StatusCode::BAD_GATEWAY, error_page(lang, code, retry_href), false)
}

// ---------------------------------------------------------------------------
// request metadata helpers
// ---------------------------------------------------------------------------

pub(crate) fn normalize_ip(value: &str) -> String {
    let trimmed = value.trim();
    trimmed.strip_prefix("::ffff:").unwrap_or(trimmed).to_string()
}

pub(crate) fn client_ip(headers: &HeaderMap, peer: std::net::SocketAddr) -> String {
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

pub(crate) fn is_loopback_peer(peer: std::net::SocketAddr) -> bool {
    peer.ip().is_loopback()
}

/// Whether the request arrived through a public entry. Tunnelled requests come
/// from the loopback proxy with forwarding headers; direct requests are matched
/// on their Host header against the configured public origins.
pub(crate) fn is_public_request(public_entries: &[PublicEntry], headers: &HeaderMap, peer: std::net::SocketAddr) -> bool {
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

/// What the pairing page may offer on this entry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct PairPageFlags {
    /// Access-code sign-in is usable on this entry.
    pub access_code_enabled: bool,
    /// Public entry where the access code is refused; show the public-only page.
    pub public_only: bool,
    /// Computer-wide setting: the access code is also accepted on public entries.
    pub allow_public_access_code: bool,
}

pub(crate) fn pair_page_options(public_entries: &[PublicEntry], config: &Config, headers: &HeaderMap, peer: std::net::SocketAddr) -> PairPageFlags {
    let public = is_public_request(public_entries, headers, peer);
    let code_enabled = config.access_code_enabled && (!public || config.allow_public_access_code);
    let public_only = public && config.access_code_enabled && !config.allow_public_access_code;
    PairPageFlags {
        access_code_enabled: code_enabled,
        public_only,
        allow_public_access_code: config.allow_public_access_code,
    }
}

pub(crate) fn is_cross_site(headers: &HeaderMap) -> bool {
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
pub(crate) fn is_cross_site_pair(headers: &HeaderMap) -> bool {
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

pub(crate) fn is_navigation(method: &Method, headers: &HeaderMap, path: &str) -> bool {
    if method != Method::GET && method != Method::HEAD {
        return false;
    }
    let accept = header_str(headers, "accept");
    accept.contains("text/html") || path == "/" || path == "/index.html"
}

pub(crate) fn is_websocket_upgrade(headers: &HeaderMap) -> bool {
    let upgrade_ok = headers
        .get(UPGRADE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.eq_ignore_ascii_case("websocket"))
        .unwrap_or(false);
    upgrade_ok && headers.contains_key("sec-websocket-key")
}

pub(crate) fn parse_cookie_header(cookie: &str, name: &str) -> Option<String> {
    for piece in cookie.split(';') {
        if let Some((key, value)) = piece.split_once('=') {
            if key.trim() == name {
                return Some(value.trim().to_string());
            }
        }
    }
    None
}

pub(crate) fn query_param(query: Option<&str>, key: &str) -> Option<String> {
    let query = query?;
    url::form_urlencoded::parse(query.as_bytes())
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
}


// ---------------------------------------------------------------------------
// Unit tests for the request-classification and forwarding logic.
//
// These functions decide who may pair, which requests count as "public"
// (access code refused), and what reaches the upstream. They were previously
// covered only end-to-end through a real socket by the Node integration
// tests; these tests pin the security decisions directly.
// ---------------------------------------------------------------------------

pub(crate) fn parse_upstream(raw: &str) -> Result<Upstream, String> {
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

pub(crate) fn has_current_dsh_cookie(upstream_authority: &str, cookie: &str) -> bool {
    let name = format!("dsh-auth-{}", b64url_sha256(upstream_authority));
    cookie.split(';').any(|piece| piece.trim().starts_with(&format!("{name}=")))
}

pub(crate) fn append_token(raw: &str, token: &str) -> String {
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

pub(crate) fn refresh_device_cookie(headers: &HeaderMap, max_age_days: u32) -> Option<String> {
    let raw = header_str(headers, "cookie");
    let value = parse_cookie_header(raw, DEVICE_COOKIE)?;
    // Send Expires as well as Max-Age: some older Safari builds only keep a
    // cookie across a browser restart when the absolute date is present.
    let seconds = max_age_days as u64 * 24 * 60 * 60;
    let expires = (chrono::Utc::now() + chrono::Duration::seconds(seconds as i64))
        .format("%a, %d %b %Y %H:%M:%S GMT")
        .to_string();
    Some(format!(
        "{DEVICE_COOKIE}={value}; Path=/; HttpOnly; SameSite=Lax; Max-Age={seconds}; Expires={expires}"
    ))
}

pub(crate) fn forwarded_headers(upstream: &Upstream, source: &HeaderMap, cookie: &str) -> HeaderMap {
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

pub(crate) fn rewrite_location(value: &str, request_host: &str, upstream_origin: &str) -> String {
    if let Some(rest) = value.strip_prefix(upstream_origin) {
        if rest.is_empty() || rest.starts_with('/') || rest.starts_with('?') || rest.starts_with('#') {
            return format!("http://{request_host}{rest}");
        }
    }
    value.to_string()
}

/// Rewrite an upstream absolute redirect to the public origin, preserving
/// https when the public entry terminates TLS (nginx / Cloudflare Tunnel).
pub(crate) fn rewrite_location_for_scheme(value: &str, request_host: &str, upstream_origin: &str, scheme: &str) -> String {
    let rewritten = rewrite_location(value, request_host, upstream_origin);
    if let Some(rest) = rewritten.strip_prefix("http://") {
        if scheme.eq_ignore_ascii_case("https") {
            return format!("https://{rest}");
        }
    }
    rewritten
}

pub(crate) fn upstream_request_uri(target: &str) -> Option<Uri> {
    let cleaned = target.split('#').next().unwrap_or("/");
    if cleaned.is_empty() {
        return Some(Uri::from_static("/"));
    }
    cleaned.parse::<Uri>().ok().or_else(|| Some(Uri::from_static("/")))
}

/// A pair token is valid while it is non-empty, unexpired and matches in
/// constant time. Expired or already-rotated tokens are rejected.
pub(crate) fn token_valid(state: &Mutex<State>, token: &str) -> bool {
    let state = state.lock().unwrap();
    !state.pair_token.is_empty() && state.pair_expires_at > now_ms() && safe_equal(token, &state.pair_token)
}

pub(crate) fn build_public_entries(config: &Config) -> Vec<PublicEntry> {
    let mut bases: Vec<String> = Vec::new();
    for base in config.public_base_urls.iter().chain(std::iter::once(&config.public_base_url)) {
        if let Some(normalized) = normalize_public_base_url(base) {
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
                format!("公网入口 · {custom}")
            } else if host.ends_with(".ts.net") {
                "公网入口 · Tailscale Funnel".to_string()
            } else if host.ends_with(".sslip.io") {
                "公网入口 · 自建服务器".to_string()
            } else {
                format!("公网入口 · {host}")
            };
            Some(PublicEntry {
                base,
                host: host_with_port,
                label,
            })
        })
        .collect()
}

/// DSH's document-preview chunk hard-codes the PDF page canvas cap at
/// 16,777,216 pixels (the pre-iOS-18 WebKit canvas area limit). A 3x phone
/// hits that cap once the viewer zooms past ~145%: the page is upscaled from
/// a smaller bitmap and looks blurry. The plugin's browser module writes the
/// engine's real canvas budget to these globals, so the proxy rewrites the
/// single threshold expression to read them (original number stays fallback).
/// A chunk without the pattern (a future DSH) is returned untouched.
pub(crate) const PDF_CHUNK_CAP: &str = "Math.sqrt(16777216 / (viewport.width * viewport.height))";
pub(crate) const PDF_CHUNK_BUDGETED: &str = "Math.min(Math.sqrt((globalThis.__DSH_PDF_MAX_AREA__ || 16777216) / (viewport.width * viewport.height)), (globalThis.__DSH_PDF_MAX_DIM__ || 4096) / Math.max(viewport.width, viewport.height))";

/// Rewrite the PDF page canvas cap in the document-preview chunk, if present.
pub(crate) fn patch_pdf_preview_chunk(body: &Bytes) -> Option<Vec<u8>> {
    let text = std::str::from_utf8(body).ok()?;
    if !text.contains(PDF_CHUNK_CAP) {
        return None;
    }
    Some(text.replace(PDF_CHUNK_CAP, PDF_CHUNK_BUDGETED).into_bytes())
}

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
        assert_eq!(
            pair_page_options(&entries, &cfg, &lan_h, any),
            PairPageFlags { access_code_enabled: true, public_only: false, allow_public_access_code: false }
        );
        assert_eq!(
            pair_page_options(&entries, &cfg, &public_h, any),
            PairPageFlags { access_code_enabled: false, public_only: true, allow_public_access_code: false }
        );

        // Opt-in: code accepted everywhere.
        let opt_in = Config { allow_public_access_code: true, ..Config::default() };
        assert_eq!(
            pair_page_options(&entries, &opt_in, &public_h, any),
            PairPageFlags { access_code_enabled: true, public_only: false, allow_public_access_code: true }
        );

        // Code disabled entirely: nothing is offered anywhere.
        let off = Config { access_code_enabled: false, ..Config::default() };
        assert_eq!(
            pair_page_options(&entries, &off, &lan_h, any),
            PairPageFlags { access_code_enabled: false, public_only: false, allow_public_access_code: false }
        );
        assert_eq!(
            pair_page_options(&entries, &off, &public_h, any),
            PairPageFlags { access_code_enabled: false, public_only: false, allow_public_access_code: false }
        );
    }

    #[test]
    fn build_public_entries_labels_use_public_entry_wording() {
        let entries = build_public_entries(&Config {
            public_base_urls: vec![
                "https://remote.example.com".to_string(),
                "https://machine.tail1234.ts.net".to_string(),
                "https://machine.sslip.io".to_string(),
                "https://plain.example.net".to_string(),
            ],
            public_labels: std::collections::HashMap::from([(
                "remote.example.com".to_string(),
                "Cloudflare Tunnel".to_string(),
            )]),
            ..Config::default()
        });
        let labels: Vec<&str> = entries.iter().map(|entry| entry.label.as_str()).collect();
        assert_eq!(
            labels,
            vec![
                "公网入口 · Cloudflare Tunnel",
                "公网入口 · Tailscale Funnel",
                "公网入口 · 自建服务器",
                "公网入口 · plain.example.net",
            ]
        );
        assert!(labels.iter().all(|label| label.starts_with("公网入口 · ")));
        assert!(labels.iter().all(|label| !label.contains("外网入口")));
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
        assert!(set.contains("Max-Age=2592000"));
        assert!(set.contains("Expires="));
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
        assert_eq!(rewrite_location("http://127.0.0.1:5433/", "remote.example", up), "http://remote.example/");
        assert_eq!(rewrite_location("http://127.0.0.1:5433/a/b?x=1", "remote.example", up), "http://remote.example/a/b?x=1");
        assert_eq!(rewrite_location(&format!("{up}?ticket=t"), "remote.example", up), "http://remote.example?ticket=t");
        // Relative redirects pass through untouched.
        assert_eq!(rewrite_location("./", "remote.example", up), "./");
        assert_eq!(rewrite_location("/next", "remote.example", up), "/next");
    }

    /// A prefix that merely looks like the upstream origin (e.g. a longer
    /// hostname, or a different port) must NOT be rewritten.
    #[test]
    fn rewrite_location_does_not_rewrite_lookalike_origins() {
        let up = "http://127.0.0.1:5433";
        assert_eq!(rewrite_location("http://127.0.0.1:54331/x", "remote.example", up), "http://127.0.0.1:54331/x");
        assert_eq!(rewrite_location("http://127.0.0.1:5434/x", "remote.example", up), "http://127.0.0.1:5434/x");
        // An absolute URL to some other site is left alone.
        assert_eq!(rewrite_location("https://cdn.example/x", "remote.example", up), "https://cdn.example/x");
        // `http://upstream.evil` must not match origin `http://upstream`.
        let short = "http://upstream";
        assert_eq!(rewrite_location("http://upstream.evil/x", "remote.example", short), "http://upstream.evil/x");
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
        assert_eq!(rewrite_location_for_scheme("https://cdn.example/x", "remote.example", up, "https"), "https://cdn.example/x");
    }

    // --- forwarded_headers: what actually reaches DSH ----------------------

    fn upstream() -> Upstream {
        parse_upstream("http://127.0.0.1:5433").unwrap()
    }

    #[test]
    fn forwarded_headers_strip_hop_by_hop_and_client_identity_headers() {
        let src = headers(&[
            ("host", "remote.example"),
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
            ("host", "remote.example"),
            ("cookie", "dsh_rc_device=id.secret; dsh-auth-abc=1"),
            ("origin", "https://remote.example"),
            ("referer", "https://remote.example/some/page"),
        ]);
        let out = forwarded_headers(&upstream(), &src, "dsh-auth-abc=1");
        assert_eq!(out.get(COOKIE).unwrap(), "dsh-auth-abc=1");
        assert_eq!(out.get(ORIGIN).unwrap(), "http://127.0.0.1:5433");
        assert!(!out.contains_key("referer"), "the phone's Referer leaks the public entry URL");
        assert_eq!(out.get(HOST).unwrap(), "127.0.0.1:5433");
    }

    #[test]
    fn forwarded_headers_omit_origin_and_cookie_when_the_request_had_none() {
        let out = forwarded_headers(&upstream(), &headers(&[("host", "remote.example")]), "");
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

    #[test]
    fn pdf_preview_chunk_cap_becomes_engine_budgeted() {
        let source = Bytes::from_static(
            b"const ratio = Math.min(pixelRatio, Math.sqrt(16777216 / (viewport.width * viewport.height)));\nconst unrelated = 16777216;",
        );
        let patched = patch_pdf_preview_chunk(&source).expect("pattern present");
        let text = String::from_utf8(patched).unwrap();
        assert!(text.contains("globalThis.__DSH_PDF_MAX_AREA__"));
        assert!(text.contains("globalThis.__DSH_PDF_MAX_DIM__"));
        assert!(!text.contains("Math.sqrt(16777216 / (viewport.width"));
        // Only the cap expression is touched; other 16777216 constants stay.
        assert!(text.ends_with("const unrelated = 16777216;"));
        // A chunk without the cap expression, or a non-text body, passes through.
        assert!(patch_pdf_preview_chunk(&Bytes::from_static(b"console.log('x');")).is_none());
        assert!(patch_pdf_preview_chunk(&Bytes::from_static(&[0xffu8, 0xfe, 0x00])).is_none());
    }
}
