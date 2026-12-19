//! HTTP and WebSocket proxying to the DSH upstream.
//!
//! HTTP requests are buffered (with a cap) and forwarded on a fresh loopback
//! connection; responses stream straight through so SSE and token streams are
//! not delayed. WebSockets are spliced at the raw TCP layer after the
//! handshake so frames are relayed byte-for-byte.
use crate::request::{forwarded_headers, full_body, empty_body, header_str, is_navigation, refresh_device_cookie, rewrite_location_for_scheme, server_error, text_response, upstream_request_uri};
use crate::{with_ticket, BoxBodyType, BoxError, App, Upstream, MAX_REQUEST_BODY};
use bytes::Bytes;
use http::header::{CONNECTION, COOKIE, HOST, ORIGIN, SET_COOKIE, UPGRADE};
use http::{HeaderMap, HeaderName, HeaderValue, Request, Response, StatusCode, Version};
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Incoming;
use hyper::upgrade;
use hyper_util::rt::TokioIo;
use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

pub(crate) async fn connect_upstream(app: &Arc<App>) -> std::io::Result<TcpStream> {
    let stream = tokio::time::timeout(
        Duration::from_secs(10),
        TcpStream::connect((app.upstream.hostname.as_str(), app.upstream.port)),
    )
    .await
    .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "connect timeout"))??;
    Ok(stream)
}

pub(crate) async fn proxy_http(req: Request<Incoming>, app: Arc<App>) -> Response<BoxBodyType> {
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

pub(crate) fn forwarded_ws_headers(app: &App, source: &HeaderMap, cookie: &str) -> HeaderMap {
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

pub(crate) async fn read_http_head(stream: &mut TcpStream) -> Result<(Vec<u8>, Vec<u8>), String> {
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

pub(crate) fn header_map_from_lines(lines: &str, skip: &[&str]) -> HeaderMap {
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

pub(crate) async fn proxy_ws(mut req: Request<Incoming>, app: Arc<App>) -> Response<BoxBodyType> {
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

