//! Config/state persistence and address discovery.
//!
//! Where the core keeps its files (with a writable fallback when the DSH home
//! is read-only for this process), how state is loaded, merged and saved
//! atomically, and which local addresses a phone can actually reach.

use crate::config::{iso_now, now_ms, random_b64url, write_atomic, Config, State};
use crate::{AddrEntry, App};
use serde_json::json;
use std::path::{Path, PathBuf};
use tokio::net::TcpListener;

// ---------------------------------------------------------------------------
// persistence
// ---------------------------------------------------------------------------

/// Some sandboxed DSH launches give plugin children a token that can read the
/// user's DSH home but not write it. Probe with a real write so state and
/// pairing tokens survive core restarts there too.
pub(crate) fn probe_writable_dir(dir: &Path) -> bool {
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

pub(crate) fn resolve_data_dir(home: &Path) -> PathBuf {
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

pub(crate) fn load_state_at(path: &Path) -> Option<State> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<State>(&text).ok())
}

/// Merge two state files by device id (newest lastSeen wins) and keep the
/// pair token with the later expiry. Used when the primary file still has
/// older devices but the writable fallback has newer pairings.
pub(crate) fn merge_states(mut a: State, b: State) -> State {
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

pub(crate) fn save_config(app: &App) {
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

pub(crate) fn save_state_file(app: &App, state: &State) {
    let value = serde_json::to_value(state).unwrap_or_else(|_| json!({}));
    let text = format!("{}\n", serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".to_string()));
    if let Err(err) = write_atomic(&app.state_path, &text) {
        eprintln!("[core] write state failed: {err}");
    }
}

pub(crate) fn rotate_pair_token(config: &Config, state: &mut State) {
    state.pair_token = random_b64url(32);
    state.pair_expires_at = now_ms() + (config.pair_ttl_minutes as i64) * 60_000;
}

pub(crate) fn is_private_v4(ip: std::net::Ipv4Addr) -> bool {
    let octets = ip.octets();
    octets[0] == 10
        || (octets[0] == 172 && (16..=31).contains(&octets[1]))
        || (octets[0] == 192 && octets[1] == 168)
        || (octets[0] == 100 && (64..=127).contains(&octets[1]))
}

pub(crate) fn classify_address(ip: std::net::Ipv4Addr) -> &'static str {
    let o = ip.octets();
    if o[0] == 100 && (64..=127).contains(&o[1]) {
        "tailscale"
    } else {
        "lan"
    }
}

pub(crate) fn discover_addresses() -> Vec<AddrEntry> {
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
pub(crate) fn resolve_address_plan(config: &Config) -> (Vec<std::net::IpAddr>, Vec<AddrEntry>, Vec<String>) {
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

pub(crate) async fn free_port() -> Option<u16> {
    TcpListener::bind(("127.0.0.1", 0))
        .await
        .ok()
        .and_then(|l| l.local_addr().ok())
        .map(|a| a.port())
}

