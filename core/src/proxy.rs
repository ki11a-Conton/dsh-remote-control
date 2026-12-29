//! HTTP and WebSocket proxying to the DSH upstream.
//!
//! HTTP requests are buffered (with a cap) and forwarded on a fresh loopback
//! connection; responses stream straight through so SSE and token streams are
//! not delayed. WebSockets are spliced at the raw TCP layer after the
//! handshake so frames are relayed byte-for-byte.
use crate::request::{forwarded_headers, full_body, empty_body, header_str, is_navigation, patch_pdf_preview_chunk, refresh_device_cookie, rewrite_location_for_scheme, server_error, text_response, upstream_request_uri};
use crate::pages::{negotiate_lang, ErrorCode};
use crate::{with_ticket, BoxBodyType, BoxError, App, MAX_REQUEST_BODY};
use bytes::Bytes;
use http::header::{ACCEPT_ENCODING, CONNECTION, CONTENT_LENGTH, COOKIE, HOST, ORIGIN, SET_COOKIE, UPGRADE};
use http::{HeaderMap, HeaderName, HeaderValue, Request, Response, StatusCode, Version};
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Incoming;
use hyper::upgrade;
use hyper_util::rt::TokioIo;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

/// Upper bound for buffering the document-preview chunk while its PDF canvas budget is patched.
const MAX_PDF_CHUNK_BODY: usize = 64 * 1024 * 1024;

/// Upper bound for buffering DSH's sign-in page when it answers a document
/// request with 401 before the core retries with a forced ticket.
const MAX_SIGN_IN_PAGE: usize = 1024 * 1024;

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
    // One snapshot per request so the sliding cookie refresh always uses one
    // applied `deviceMaxAgeDays` value.
    let snap = app.runtime_snapshot();
    let (parts, body) = req.into_parts();
    let raw_path = parts
        .uri
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());
    let headers = parts.headers.clone();
    let cookie = header_str(&headers, "cookie").to_string();
    let host_for_redirects = header_str(&headers, "host").trim().to_string();
    let lang = negotiate_lang(header_str(&headers, "accept-language"));
    let navigation = is_navigation(&method, &headers, parts.uri.path());
    // The document-preview chunk is buffered so its PDF canvas budget can be raised.
    let pdf_chunk_path = parts.uri.path().ends_with("/dsh-client-ui-sidebar-documentpreview/client.pdf.js");

    // Request bodies are buffered with a generous cap. Responses remain fully
    // streaming, which is what the DSH UI needs for SSE/token streams.
    let bytes = match Limited::new(body, MAX_REQUEST_BODY).collect().await {
        Ok(collected) => collected.to_bytes(),
        Err(_) => return text_response(StatusCode::PAYLOAD_TOO_LARGE, "Payload Too Large\n"),
    };

    let mut attempt = 0;
    // A document request that reaches DSH without a valid session gets 401 plus
    // the sign-in page. The core retries once with a freshly forced ticket,
    // which exchanges for a new dsh-auth cookie. Every attempt uses its own
    // loopback connection: an HTTP/1.1 connection cannot be reused after a
    // response body was dropped, and dropping the 401 body used to turn the
    // retry into a 502 page instead of either the app or DSH's sign-in page.
    let mut sign_in_page: Option<Response<BoxBodyType>> = None;
    let final_res: Response<Incoming> = loop {
        let force = attempt > 0;
        let target = with_ticket(&app, &raw_path, &cookie, force).await;
        let uri = match upstream_request_uri(&target) {
            Some(uri) => uri,
            None => return server_error(ErrorCode::UpstreamUnavailable, lang, &raw_path),
        };
        let stream = match connect_upstream(&app).await {
            Ok(s) => s,
            Err(err) => {
                if let Some(page) = sign_in_page {
                    return page;
                }
                eprintln!("[core] upstream connect failed: {err}");
                return server_error(ErrorCode::UpstreamUnavailable, lang, &raw_path);
            }
        };
        let io = TokioIo::new(stream);
        let (mut sender, conn) = match hyper::client::conn::http1::handshake::<_, Full<Bytes>>(io).await {
            Ok(pair) => pair,
            Err(err) => {
                if let Some(page) = sign_in_page {
                    return page;
                }
                eprintln!("[core] upstream handshake failed: {err}");
                return server_error(ErrorCode::UpstreamUnavailable, lang, &raw_path);
            }
        };
        tokio::spawn(async move {
            let _ = conn.await;
        });
        let mut fwd = forwarded_headers(&app.upstream, &headers, &cookie);
        if pdf_chunk_path {
            // Ask for the JS uncompressed: it is rewritten in place below.
            fwd.remove(ACCEPT_ENCODING);
        }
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
                if let Some(page) = sign_in_page {
                    return page;
                }
                eprintln!("[core] upstream request failed: {err}");
                return server_error(ErrorCode::UpstreamUnavailable, lang, &raw_path);
            }
        };
        if res.status() == StatusCode::UNAUTHORIZED && navigation && attempt == 0 {
            // Buffer the sign-in page so it can still be served when the
            // forced-ticket retry cannot reach DSH for any reason.
            let (sign_in_parts, sign_in_body) = res.into_parts();
            let body = match Limited::new(sign_in_body, MAX_SIGN_IN_PAGE).collect().await {
                Ok(collected) => collected.to_bytes(),
                Err(_) => Bytes::new(),
            };
            let mut page = Response::new(full_body(body));
            *page.status_mut() = sign_in_parts.status;
            let mut page_headers = HeaderMap::new();
            for (name, value) in sign_in_parts.headers.iter() {
                let lower = name.as_str().to_lowercase();
                if ["connection", "keep-alive", "transfer-encoding", "te", "trailer"].contains(&lower.as_str()) {
                    continue;
                }
                page_headers.append(name.clone(), value.clone());
            }
            *page.headers_mut() = page_headers;
            sign_in_page = Some(page);
            attempt += 1;
            continue;
        }
        break res;
    };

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
        if let Some(cookie_header) = refresh_device_cookie(&headers, snap.config.device_max_age_days) {
            if let Ok(v) = HeaderValue::from_str(&cookie_header) {
                out_headers.append(SET_COOKIE, v);
            }
        }
    }

    // The document-preview chunk carries DSH's fixed 16,777,216-pixel canvas
    // cap for PDF pages. Buffer just this one JS response, rewrite the cap to
    // read the engine budget the page sets (patch_pdf_preview_chunk), and
    // serve the patched bytes with a corrected length. A chunk that has no
    // such pattern (a future DSH) is returned unchanged. Every other response
    // still streams.
    if pdf_chunk_path && up_parts.status == StatusCode::OK {
        let bytes = match Limited::new(up_body, MAX_PDF_CHUNK_BODY).collect().await {
            Ok(collected) => collected.to_bytes(),
            Err(_) => return server_error(ErrorCode::PdfPreviewReadFailed, lang, &raw_path),
        };
        if let Some(patched) = patch_pdf_preview_chunk(&bytes) {
            let len = patched.len();
            let mut res = Response::new(full_body(Bytes::from(patched)));
            *res.status_mut() = up_parts.status;
            if let Ok(value) = HeaderValue::from_str(&len.to_string()) {
                out_headers.insert(CONTENT_LENGTH, value);
            }
            *res.headers_mut() = out_headers;
            return res;
        }
        let mut res = Response::new(full_body(bytes));
        *res.status_mut() = up_parts.status;
        *res.headers_mut() = out_headers;
        return res;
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
