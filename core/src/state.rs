//! Config/state persistence and address discovery.
//!
//! Where the core keeps its files (with a writable fallback when the DSH home
//! is read-only for this process), how state is loaded, merged and saved
//! atomically, and which local addresses a remote device can actually reach.

use crate::config::{now_ms, random_b64url, write_atomic, Config, State};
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
    let base = data_base();
    let runtime = base.join(".runtime");
    if probe_writable_dir(&runtime) {
        return runtime;
    }
    let fallback = std::env::temp_dir().join("dsh-remote-control");
    if probe_writable_dir(&fallback) {
        return fallback;
    }
    home.to_path_buf()
}

pub(crate) const STATE_FILE: &str = "remote-control-state.json";

fn data_base() -> PathBuf {
    std::env::var("DSH_REMOTE_DATA_DIR")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::current_exe()
                .ok()
                .and_then(|exe| exe.parent().map(|p| p.to_path_buf()))
                .unwrap_or_else(|| PathBuf::from("."))
        })
}

/// Every place an earlier run may have written state, wherever this run
/// writes. The active path is excluded; the caller merges what still exists.
pub(crate) fn state_candidates(home: &Path, active: &Path) -> Vec<PathBuf> {
    let mut paths = vec![
        home.join(STATE_FILE),
        data_base().join(".runtime").join(STATE_FILE),
        std::env::temp_dir().join("dsh-remote-control").join(STATE_FILE),
    ];
    paths.retain(|path| path != active);
    paths.dedup();
    paths
}

/// Stable owner marker for a home directory: canonical when possible, without a
/// trailing separator, case-folded on Windows. A different spelling of the same
/// home must never make our own leftovers look foreign.
pub(crate) fn state_home_tag(home: &Path) -> String {
    let canonical = std::fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    let mut text = canonical.to_string_lossy().to_string();
    while text.len() > 1 && (text.ends_with('/') || text.ends_with('\\')) {
        text.pop();
    }
    if cfg!(windows) {
        text = text.to_lowercase();
    }
    text
}

/// Fold leftover state files into the active one and report which were
/// consumed, so the caller can rewrite the authoritative file and drop them.
pub(crate) fn load_merged_state(active: &Path, leftovers: &[PathBuf], current_home: &str) -> (State, Vec<PathBuf>) {
    let mut state = load_state_at(active).unwrap_or_default();
    let mut consumed = Vec::new();
    for path in leftovers {
        if let Some(other) = load_state_at(path) {
            // Fallback directories can be shared by several DSH homes; a file
            // that names another home is not ours to import or delete.
            // Normalize the stored marker too: an older build, or a run whose
            // canonicalize failed, may have written another spelling of ours.
            if !other.home.is_empty() && state_home_tag(Path::new(&other.home)) != current_home {
                continue;
            }
            state = merge_states(state, other);
            consumed.push(path.clone());
        }
    }
    (state, consumed)
}

pub(crate) fn load_state_at(path: &Path) -> Option<State> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<State>(&text).ok())
}

/// Merge two state files by device id and keep the pair token with the later
/// expiry. Device facts follow `lastSeenAt`, but the role follows its own
/// timestamp: whichever file recorded the role last wins, and an exact tie
/// keeps the role only when both agree, so a stale file cannot re-grant
/// within this merge.
pub(crate) fn merge_states(mut a: State, b: State) -> State {
    for (id, stamp) in b.revoked.iter() {
        let latest = a.revoked.get(id).copied().unwrap_or(0).max(*stamp);
        a.revoked.insert(id.clone(), latest);
    }
    for device in b.devices {
        match a.devices.iter_mut().find(|d| d.id == device.id) {
            Some(existing) => {
                let (admin, admin_updated_at) = if device.admin_updated_at > existing.admin_updated_at {
                    (device.admin, device.admin_updated_at)
                } else if device.admin_updated_at < existing.admin_updated_at {
                    (existing.admin, existing.admin_updated_at)
                } else {
                    (existing.admin && device.admin, existing.admin_updated_at)
                };
                if device.last_seen_at > existing.last_seen_at {
                    *existing = device;
                }
                existing.admin = admin;
                existing.admin_updated_at = admin_updated_at;
            }
            None => a.devices.push(device),
        }
    }
    let revoked = a.revoked.clone();
    a.devices.retain(|device| !revoked_after(device, &revoked));
    if b.pair_expires_at > a.pair_expires_at && !b.pair_token.is_empty() {
        a.pair_token = b.pair_token;
        a.pair_expires_at = b.pair_expires_at;
    }
    a.version = 1;
    a
}

/// A tombstone wins only over a device that existed when it was written; a
/// later pairing mints a new id, so comparing against `createdAt` is enough.
fn revoked_after(device: &crate::config::Device, revoked: &std::collections::BTreeMap<String, i64>) -> bool {
    let Some(stamp) = revoked.get(&device.id) else {
        return false;
    };
    let created = crate::config::parse_iso_ms(&device.created_at).unwrap_or(0);
    *stamp > created
}

pub(crate) fn try_save_state_file(app: &App, state: &State) -> std::io::Result<()> {
    // Admin-only safe mode must not write state (including /refresh and
    // /revoke); the in-memory state still updates for the current process.
    // Callers that must report a role write check invalid_mode first, so this
    // Ok(()) is never mistaken for a saved role.
    if app.invalid_mode {
        return Ok(());
    }
    let value = serde_json::to_value(state).unwrap_or_else(|_| json!({}));
    let text = format!("{}\n", serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".to_string()));
    write_atomic(&app.state_path, &text)
}

pub(crate) fn save_state_file(app: &App, state: &State) {
    if let Err(err) = try_save_state_file(app, state) {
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
        warnings.push("没有找到可用的局域网/Tailscale 地址；当前只监听本机回环。".to_string());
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Device;

    fn device(id: &str, last_seen: &str, admin: bool, admin_updated_at: i64) -> Device {
        Device {
            id: id.to_string(),
            token_hash: "hash".to_string(),
            name: "phone".to_string(),
            user_agent: String::new(),
            created_at: last_seen.to_string(),
            last_seen_at: last_seen.to_string(),
            admin,
            admin_updated_at,
        }
    }

    fn state(devices: Vec<Device>) -> State {
        State {
            version: 1,
            pair_token: String::new(),
            pair_expires_at: 0,
            devices,
            revoked: std::collections::BTreeMap::new(),
            home: String::new(),
        }
    }

    #[test]
    fn role_from_the_later_write_survives_an_equal_last_seen() {
        let primary = state(vec![device("d1", "2026-01-01T00:00:00.000Z", false, 0)]);
        let fallback = state(vec![device("d1", "2026-01-01T00:00:00.000Z", true, 10)]);
        let merged = merge_states(primary, fallback);
        assert!(merged.devices[0].admin);
        assert_eq!(merged.devices[0].admin_updated_at, 10);
    }

    #[test]
    fn a_newer_revoke_beats_a_stale_grant() {
        let primary = state(vec![device("d1", "2026-01-02T00:00:00.000Z", true, 20)]);
        let fallback = state(vec![device("d1", "2026-01-01T00:00:00.000Z", false, 30)]);
        let merged = merge_states(primary, fallback);
        assert!(!merged.devices[0].admin, "a revoked admin must not come back");
        assert_eq!(merged.devices[0].admin_updated_at, 30);
    }

    #[test]
    fn an_exact_role_tie_never_grants() {
        let primary = state(vec![device("d1", "2026-01-01T00:00:00.000Z", true, 7)]);
        let fallback = state(vec![device("d1", "2026-01-01T00:00:00.000Z", false, 7)]);
        let merged = merge_states(primary, fallback);
        assert!(!merged.devices[0].admin);
    }

    #[test]
    fn a_later_grant_in_the_primary_survives() {
        let primary = state(vec![device("d1", "2026-01-02T00:00:00.000Z", true, 40)]);
        let fallback = state(vec![device("d1", "2026-01-03T00:00:00.000Z", false, 10)]);
        let merged = merge_states(primary, fallback);
        assert!(merged.devices[0].admin, "the later role wins regardless of which file it sits in");
        assert_eq!(merged.devices[0].admin_updated_at, 40);
    }

    #[test]
    fn devices_that_exist_in_only_one_file_are_kept() {
        let primary = state(vec![device("d1", "2026-01-01T00:00:00.000Z", false, 0)]);
        let fallback = state(vec![device("d2", "2026-01-01T00:00:00.000Z", true, 5)]);
        let merged = merge_states(primary, fallback);
        assert_eq!(merged.devices.len(), 2);
        assert!(merged.devices.iter().any(|d| d.id == "d2" && d.admin));
    }

    #[test]
    fn a_tombstone_removes_the_device_from_the_other_file() {
        let primary = state(vec![device("d1", "2026-01-01T00:00:00.000Z", true, 10)]);
        let mut fallback = state(vec![]);
        fallback
            .revoked
            .insert("d1".to_string(), crate::config::parse_iso_ms("2026-01-02T00:00:00.000Z").unwrap());

        let merged = merge_states(primary, fallback);
        assert!(merged.devices.is_empty(), "a revoked device must not come back");
        assert!(merged.revoked.contains_key("d1"));
    }

    #[test]
    fn a_leftover_from_another_home_is_not_imported() {
        let dir = std::env::temp_dir().join(format!(
            "dsh-rc-home-filter-{}-{}",
            std::process::id(),
            random_b64url(3)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let active = dir.join("active.json");
        let foreign = dir.join("foreign.json");
        let mut mine = state(vec![device("d1", "2026-01-01T00:00:00.000Z", false, 0)]);
        mine.home = "/home/a".to_string();
        std::fs::write(&active, serde_json::to_string(&mine).unwrap()).unwrap();
        let mut other = state(vec![device("d2", "2026-01-01T00:00:00.000Z", true, 5)]);
        other.home = "/home/b".to_string();
        std::fs::write(&foreign, serde_json::to_string(&other).unwrap()).unwrap();

        let (merged, consumed) = load_merged_state(&active, &[foreign.clone()], "/home/a");
        assert_eq!(merged.devices.len(), 1);
        assert!(consumed.is_empty(), "another home's file is not ours to consume");
        assert!(foreign.exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn the_home_tag_ignores_a_trailing_separator() {
        assert_eq!(
            state_home_tag(Path::new("/tmp/dsh-home/")),
            state_home_tag(Path::new("/tmp/dsh-home"))
        );
    }

    #[test]
    fn a_leftover_with_another_spelling_of_our_home_is_merged() {
        let dir = std::env::temp_dir().join(format!(
            "dsh-rc-home-spelling-{}-{}",
            std::process::id(),
            random_b64url(3)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let active = dir.join("active.json");
        let leftover = dir.join("leftover.json");
        let mut mine = state(vec![device("d1", "2026-01-01T00:00:00.000Z", true, 10)]);
        mine.home = "/home/a".to_string();
        std::fs::write(&active, serde_json::to_string(&mine).unwrap()).unwrap();
        let mut other = state(vec![device("d1", "2026-01-01T00:00:00.000Z", false, 20)]);
        other.home = "/home/a/".to_string();
        std::fs::write(&leftover, serde_json::to_string(&other).unwrap()).unwrap();

        let (merged, consumed) = load_merged_state(&active, &[leftover], &state_home_tag(Path::new("/home/a")));
        assert!(!merged.devices[0].admin, "our own file under another spelling still merges");
        assert_eq!(consumed.len(), 1);
        std::fs::remove_dir_all(&dir).ok();
    }
}
