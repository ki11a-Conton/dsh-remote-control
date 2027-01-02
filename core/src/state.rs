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
    resolve_data_dir_from(home, &platform_layers())
}

/// A writable directory is not automatically ours. The runtime and fallback
/// layers live in paths other local accounts can pre-create, so each one must
/// also pass the directory gate before this run writes state into it.
fn resolve_data_dir_from(home: &Path, layers: &StateLayers) -> PathBuf {
    // The resolved home, not the spelling the caller passed: state then lands in
    // the directory whose facts were checked instead of being written through a
    // link that can be repointed afterwards.
    if let Some(real) = trusted_home_dir(home) {
        if probe_writable_dir(&real) {
            return real;
        }
    }
    if ensure_trusted_dir(&layers.runtime) && probe_writable_dir(&layers.runtime) {
        return layers.runtime.clone();
    }
    if let Some(fallback) = layers.private_fallback() {
        if create_private_dir(fallback) && probe_writable_dir(fallback) {
            return fallback.to_path_buf();
        }
    }
    // Nothing writable and trustworthy is left, so no state can be saved: keep
    // the caller's home as a stable path and let `state_dir_is_trusted` stop
    // the write rather than persisting a pairing token where another account
    // can read it.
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

/// Every directory a run may take state from besides the home, resolved once
/// from the platform. Tests inject a scratch base instead, so no case can read,
/// write or delete a real user directory.
pub(crate) struct StateLayers {
    /// Where a home this process cannot write falls back to: the data directory
    /// this build runs from.
    pub(crate) runtime: PathBuf,
    /// Last resort, absent where the platform offers no private location.
    pub(crate) fallback: Option<PathBuf>,
    /// The pre-migration shared `<tmp>/dsh-remote-control`. It is named here
    /// only to be refused: every local account can write it, so a state file
    /// found there belongs to nobody in particular.
    pub(crate) legacy_shared: PathBuf,
}

impl StateLayers {
    /// The fallback this run may use. Naming the legacy shared directory there
    /// (the obvious slip when restoring an old code path) yields nothing.
    fn private_fallback(&self) -> Option<&Path> {
        self.fallback
            .as_deref()
            .filter(|dir| *dir != self.legacy_shared.as_path())
    }
}

fn platform_layers() -> StateLayers {
    StateLayers {
        runtime: data_base().join(".runtime"),
        fallback: fallback_dir(),
        legacy_shared: legacy_shared_dir(),
    }
}

/// The name of the old shared temp directory. It is derived in one place so
/// that one place can refuse it, instead of every layer quietly knowing it.
fn legacy_shared_dir() -> PathBuf {
    std::env::temp_dir().join("dsh-remote-control")
}

/// Everything the platform can say about a candidate directory. Collecting it
/// is platform-specific, deciding on it is not: `dir_is_trusted` is pure so
/// each rule has a test that runs on every platform, including the ownership
/// and mode rules that cannot be staged on a machine with one account.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct DirFacts {
    pub(crate) is_dir: bool,
    pub(crate) is_symlink: bool,
    /// Owning uid, or `None` where the platform has no uid (Windows keeps the
    /// user's own profile paths, so there is nothing to compare against).
    pub(crate) owner: Option<u32>,
    pub(crate) group_writable: bool,
    pub(crate) other_writable: bool,
}

/// A directory may hold or supply this process's state only when it is a real
/// directory (a file holds nothing, and a link can be repointed after the
/// check), owned by this user, and not writable by group or other.
pub(crate) fn dir_is_trusted(facts: &DirFacts, me: u32) -> bool {
    facts.is_dir
        && !facts.is_symlink
        && !facts.owner.is_some_and(|owner| owner != me)
        && !facts.group_writable
        && !facts.other_writable
}

fn dir_facts(path: &Path) -> DirFacts {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        // Missing or unreadable is indistinguishable from "not ours".
        return DirFacts::default();
    };
    let (owner, group_writable, other_writable) = platform_facts(&meta);
    DirFacts {
        is_dir: meta.is_dir(),
        is_symlink: meta.file_type().is_symlink(),
        owner,
        group_writable,
        other_writable,
    }
}

#[cfg(unix)]
fn platform_facts(meta: &std::fs::Metadata) -> (Option<u32>, bool, bool) {
    use std::os::unix::fs::MetadataExt;
    (Some(meta.uid()), meta.mode() & 0o020 != 0, meta.mode() & 0o002 != 0)
}

/// Windows carries no uid or mode bits: the directories this build uses live
/// inside the account and inherit its ACLs, so only the platform-neutral rules
/// apply there. A path explicitly pointed at a shared directory is still
/// covered by nothing more than these.
#[cfg(not(unix))]
fn platform_facts(_meta: &std::fs::Metadata) -> (Option<u32>, bool, bool) {
    (None, false, false)
}

/// Whether an existing directory may hold or supply this process's state. A
/// file, a symlink, another account's directory, or one that group/other may
/// write is a place someone else could have planted a state file.
pub(crate) fn trusted_dir_nofollow(path: &Path) -> bool {
    dir_is_trusted(&dir_facts(path), effective_uid())
}

/// The DSH home, resolved to the directory it really names and then judged by
/// the same facts. A home is commonly a link or junction onto another volume,
/// and that is still this user's home: refusing it would seed no configuration
/// from it and would make a fresh access code and a lost device list look like
/// ordinary first-run behaviour. Only the home may be reached through a link:
/// the runtime and fallback names are predictable, so any local account can
/// point one somewhere before this process starts.
pub(crate) fn trusted_home_dir(path: &Path) -> Option<PathBuf> {
    let real = plain_path(&std::fs::canonicalize(path).ok()?);
    trusted_dir_nofollow(&real).then_some(real)
}

/// `canonicalize` answers with a verbatim path on Windows, and a trailing
/// separator makes one directory look like two. Both spellings reach the shell,
/// the tunnel scripts and `/status`, so they are normalized in one place: the
/// data directory, its state path and the home tag must agree.
fn plain_path(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    let mut text = match text.strip_prefix(r"\\?\UNC\") {
        Some(rest) => format!(r"\\{rest}"),
        None => text.strip_prefix(r"\\?\").unwrap_or(&text).to_string(),
    };
    while text.len() > 1 && (text.ends_with('/') || text.ends_with('\\')) {
        text.pop();
    }
    PathBuf::from(text)
}

#[cfg(unix)]
fn effective_uid() -> u32 {
    // SAFETY: geteuid takes no arguments, has no preconditions and cannot fail.
    unsafe { libc::geteuid() }
}

/// Off Unix there is no uid to compare, and `DirFacts::owner` is always `None`
/// there, so this value is never consulted.
#[cfg(not(unix))]
fn effective_uid() -> u32 {
    0
}

/// Last-resort writable location for one user's state. The old
/// `<tmp>/dsh-remote-control` is writable by every local account, so nothing
/// found there can be attributed to us: on Unix the euid belongs in the name,
/// and on Windows the directory sits in the account's own local application
/// data instead of the temp directory.
fn fallback_dir() -> Option<PathBuf> {
    #[cfg(unix)]
    {
        Some(std::env::temp_dir().join(format!("dsh-remote-control-{}", effective_uid())))
    }
    #[cfg(not(unix))]
    {
        private_app_dir(std::env::var_os("LOCALAPPDATA"))
    }
}

/// The Windows fallback is per-account application data, which is only per-user
/// when the OS supplies it. `%TEMP%` is not a substitute: service accounts and
/// redirected profiles point it at shared directories and network drives, whose
/// contents any other local account may write, so a missing `%LOCALAPPDATA%`
/// means this layer does not exist rather than that a weaker one applies.
#[cfg(not(unix))]
fn private_app_dir(base: Option<std::ffi::OsString>) -> Option<PathBuf> {
    base.filter(|base| !base.is_empty())
        .map(|base| PathBuf::from(base).join("dsh-remote-control"))
}

/// Create the fallback directory owner-only on Unix, then let the directory
/// gate decide. Creation alone proves nothing: the name is predictable, so
/// another account may have created it first.
fn create_private_dir(dir: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        let _ = std::fs::DirBuilder::new().mode(0o700).create(dir);
    }
    #[cfg(not(unix))]
    let _ = std::fs::create_dir_all(dir);
    trusted_dir_nofollow(dir)
}

/// Create a shared layer when it is missing, then require that it is ours.
/// Every caller probes writability afterwards, and that probe writes a file:
/// it must never land inside another account's directory or through a symlink.
fn ensure_trusted_dir(dir: &Path) -> bool {
    let _ = std::fs::create_dir_all(dir);
    trusted_dir_nofollow(dir)
}

/// The directory holding a state file must itself pass the directory gate
/// before the file is adopted or replaced: whoever can write that directory can
/// plant a paired device there, and can read the pairing token we write into it.
/// No link is followed here, which is safe because the home is already resolved
/// before it becomes a data directory.
pub(crate) fn state_dir_is_trusted(path: &Path) -> bool {
    path.parent().is_some_and(trusted_dir_nofollow)
}

/// Every place an earlier run may have written state, wherever this run
/// writes. The active path is excluded; the caller merges what still exists.
/// This is the gate for the enumeration itself: a state file planted in a
/// shared writable directory is never imported nor deleted. `load_merged_state`
/// repeats the check on each path, because that is the code reading the bytes.
pub(crate) fn state_candidates(home: &Path, active: &Path) -> Vec<PathBuf> {
    state_candidates_from(home, active, &platform_layers())
}

fn state_candidates_from(home: &Path, active: &Path, layers: &StateLayers) -> Vec<PathBuf> {
    // The resolved home again: a candidate named through a link would be dropped
    // by the gate below, and the state file there would never be merged.
    let mut dirs: Vec<PathBuf> = trusted_home_dir(home).into_iter().collect();
    dirs.push(layers.runtime.clone());
    dirs.extend(layers.private_fallback().map(Path::to_path_buf));
    let mut seen = std::collections::HashSet::new();
    dirs.into_iter()
        .filter(|dir| trusted_dir_nofollow(dir))
        .map(|dir| dir.join(STATE_FILE))
        .filter(|path| path != active && seen.insert(path.clone()))
        .collect()
}

/// Stable owner marker for a home directory: canonical when possible, without a
/// verbatim prefix or trailing separator, case-folded on Windows. A different
/// spelling of the same home must never make our own leftovers look foreign.
pub(crate) fn state_home_tag(home: &Path) -> String {
    // A run that could not canonicalize (missing directory, denied access)
    // answers from the caller's spelling, and the two spellings must still
    // recognize each other as the same home.
    let resolved = std::fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    let mut text = plain_path(&resolved).to_string_lossy().into_owned();
    if cfg!(windows) {
        text = text.to_lowercase();
    }
    text
}

/// Fold leftover state files into the active one and report which were
/// consumed, so the caller can rewrite the authoritative file and drop them.
pub(crate) fn load_merged_state(active: &Path, leftovers: &[PathBuf], current_home: &str) -> (State, Vec<PathBuf>) {
    // A state file in a directory this user does not control may have been
    // written by another account, so its devices are dropped and must pair
    // again rather than being adopted as ours.
    let mut state = if state_dir_is_trusted(active) {
        load_state_at(active).unwrap_or_default()
    } else {
        eprintln!("[core] ignoring state in untrusted directory: {}", active.display());
        State::default()
    };
    let mut consumed = Vec::new();
    for path in leftovers {
        // The same gate as the active file, applied here rather than left to
        // the caller's filter: no path reaches `load_state_at` ungated.
        if !state_dir_is_trusted(path) {
            eprintln!("[core] ignoring leftover in untrusted directory: {}", path.display());
            continue;
        }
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

/// Rename the pre-rename panel keys before deserialising, so a file that
/// carries both spellings still loads and the canonical key wins.
fn adopt_old_keys(value: &mut serde_json::Value) {
    let Some(devices) = value.get_mut("devices").and_then(|devices| devices.as_array_mut()) else {
        return;
    };
    for device in devices.iter_mut() {
        let Some(record) = device.as_object_mut() else { continue };
        for (old, canonical) in [("admin", "panelAccess"), ("adminUpdatedAt", "panelAccessUpdatedAt")] {
            if let Some(legacy) = record.remove(old) {
                record.entry(canonical.to_string()).or_insert(legacy);
            }
        }
    }
}

pub(crate) fn load_state_at(path: &Path) -> Option<State> {
    let text = read_state_text(path)?;
    let mut value: serde_json::Value = match serde_json::from_str(&text) {
        Ok(value) => value,
        Err(err) => {
            eprintln!("[core] unreadable state {}: {err}", path.display());
            return None;
        }
    };
    adopt_old_keys(&mut value);
    match serde_json::from_value(value) {
        Ok(state) => Some(state),
        Err(err) => {
            eprintln!("[core] invalid state {}: {err}", path.display());
            None
        }
    }
}

/// Read a state file whose directory already passed the directory gate. The
/// leaf needs its own gate because the path was checked earlier: a link planted
/// at the file name in between would otherwise be followed, and a file another
/// account may rewrite could change after the check. Opening with `O_NOFOLLOW`
/// and taking the facts from that same handle (fstat) leaves no window for a
/// swap at the leaf.
fn read_state_text(path: &Path) -> Option<String> {
    #[cfg(unix)]
    {
        use std::io::Read;
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        let mut file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)
            .ok()?;
        let meta = file.metadata().ok()?;
        if !meta.is_file() || meta.uid() != effective_uid() || meta.mode() & 0o022 != 0 {
            eprintln!("[core] ignoring state that is not this user's own regular file: {}", path.display());
            return None;
        }
        let mut text = String::new();
        file.read_to_string(&mut text).ok()?;
        Some(text)
    }
    #[cfg(not(unix))]
    {
        // No uid or mode bits on Windows, so the leaf rule there is the file
        // type alone: a link or a non-file is never read.
        let meta = std::fs::symlink_metadata(path).ok()?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            eprintln!("[core] ignoring state that is not a regular file: {}", path.display());
            return None;
        }
        std::fs::read_to_string(path).ok()
    }
}

/// Merge two state files by device id and keep the pair token with the later
/// expiry. Device facts follow `lastSeenAt`, but panel access follows its own
/// timestamp: whichever file recorded the panel switch last wins, and an exact
/// tie keeps panel access only when both agree, so a stale file cannot switch
/// the panel back on within this merge.
pub(crate) fn merge_states(mut a: State, b: State) -> State {
    for (id, stamp) in b.revoked.iter() {
        let latest = a.revoked.get(id).copied().unwrap_or(0).max(*stamp);
        a.revoked.insert(id.clone(), latest);
    }
    for device in b.devices {
        match a.devices.iter_mut().find(|d| d.id == device.id) {
            Some(existing) => {
                let tie_keeps = existing.panel_access && device.panel_access;
                let (panel_access, panel_access_updated_at) =
                    if device.panel_access_updated_at > existing.panel_access_updated_at {
                        (device.panel_access, device.panel_access_updated_at)
                    } else if device.panel_access_updated_at < existing.panel_access_updated_at {
                        (existing.panel_access, existing.panel_access_updated_at)
                    } else {
                        (tie_keeps, existing.panel_access_updated_at)
                    };
                if device.last_seen_at > existing.last_seen_at {
                    *existing = device;
                }
                existing.panel_access = panel_access;
                existing.panel_access_updated_at = panel_access_updated_at;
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
    // Callers that must report a panel switch check invalid_mode first, so this
    // Ok(()) is never mistaken for a saved panel switch.
    if app.invalid_mode {
        return Ok(());
    }
    // Writing the pairing token into a directory another account can read would
    // hand out this instance's credentials, so an untrusted directory is never
    // written to.
    if !state_dir_is_trusted(&app.state_path) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            format!("state directory is not private to this user: {}", app.state_path.display()),
        ));
    }
    let value = serde_json::to_value(state).unwrap_or_else(|_| json!({}));
    let text = format!("{}\n", serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".to_string()));
    write_atomic(&app.state_path, &text)
}

pub(crate) const STATE_NOT_SAVED: &str = "state-not-saved";

/// Persist state and report the outcome in `/status.warnings`. A pairing or a
/// revoke the user watched succeed must not vanish on the next restart without
/// saying so; a later successful write clears the note again.
pub(crate) fn save_state_file(app: &App, state: &State) {
    let result = try_save_state_file(app, state);
    report_state_save(app, &result);
}

/// The single place a state write outcome becomes user-visible, so every
/// caller that had to keep the `Err` for its own answer reports it too.
pub(crate) fn report_state_save(app: &App, result: &std::io::Result<()>) {
    if app.invalid_mode {
        // Admin-only safe mode never writes state by design and is already
        // described in `/status.errors`; it must not clear a real failure.
        return;
    }
    match result {
        Ok(()) => app.clear_warning(STATE_NOT_SAVED),
        Err(err) => {
            eprintln!("[core] write state failed: {err}");
            app.set_warning(STATE_NOT_SAVED, "状态未能写入磁盘，重启后这次设备变更会丢失");
        }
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
    use std::sync::Arc;

    fn device(id: &str, last_seen: &str, panel_access: bool, panel_access_updated_at: i64) -> Device {
        Device {
            id: id.to_string(),
            token_hash: "hash".to_string(),
            name: "phone".to_string(),
            user_agent: String::new(),
            created_at: last_seen.to_string(),
            last_seen_at: last_seen.to_string(),
            panel_access,
            panel_access_updated_at,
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
    fn panel_access_from_the_later_write_survives_an_equal_last_seen() {
        let primary = state(vec![device("d1", "2026-01-01T00:00:00.000Z", false, 0)]);
        let fallback = state(vec![device("d1", "2026-01-01T00:00:00.000Z", true, 10)]);
        let merged = merge_states(primary, fallback);
        assert!(merged.devices[0].panel_access);
        assert_eq!(merged.devices[0].panel_access_updated_at, 10);
    }

    #[test]
    fn a_newer_revoke_beats_a_stale_enabling() {
        let primary = state(vec![device("d1", "2026-01-02T00:00:00.000Z", true, 20)]);
        let fallback = state(vec![device("d1", "2026-01-01T00:00:00.000Z", false, 30)]);
        let merged = merge_states(primary, fallback);
        assert!(!merged.devices[0].panel_access, "a device switched off must not come back on");
        assert_eq!(merged.devices[0].panel_access_updated_at, 30);
    }

    #[test]
    fn an_exact_panel_tie_keeps_no_panel_access() {
        let primary = state(vec![device("d1", "2026-01-01T00:00:00.000Z", true, 7)]);
        let fallback = state(vec![device("d1", "2026-01-01T00:00:00.000Z", false, 7)]);
        let merged = merge_states(primary, fallback);
        assert!(!merged.devices[0].panel_access);
    }

    #[test]
    fn an_exact_panel_tie_keeps_a_panel_both_files_agree_on() {
        let primary = state(vec![device("d1", "2026-01-01T00:00:00.000Z", true, 7)]);
        let fallback = state(vec![device("d1", "2026-01-01T00:00:00.000Z", true, 7)]);
        let merged = merge_states(primary, fallback);
        assert!(merged.devices[0].panel_access, "agreement is what a tie keeps");
    }

    #[test]
    fn a_later_enabling_in_the_primary_survives() {
        let primary = state(vec![device("d1", "2026-01-02T00:00:00.000Z", true, 40)]);
        let fallback = state(vec![device("d1", "2026-01-03T00:00:00.000Z", false, 10)]);
        let merged = merge_states(primary, fallback);
        assert!(
            merged.devices[0].panel_access,
            "the later panel switch wins regardless of which file it sits in"
        );
        assert_eq!(merged.devices[0].panel_access_updated_at, 40);
    }

    #[test]
    fn devices_that_exist_in_only_one_file_are_kept() {
        let primary = state(vec![device("d1", "2026-01-01T00:00:00.000Z", false, 0)]);
        let fallback = state(vec![device("d2", "2026-01-01T00:00:00.000Z", true, 5)]);
        let merged = merge_states(primary, fallback);
        assert_eq!(merged.devices.len(), 2);
        assert!(merged.devices.iter().any(|d| d.id == "d2" && d.panel_access));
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
    fn the_home_tag_drops_a_verbatim_prefix() {
        assert!(!state_home_tag(Path::new(r"\\?\C:\dsh-home")).starts_with(r"\\?\"));
        assert!(!state_home_tag(Path::new(r"\\?\UNC\server\share")).starts_with(r"\\?\"));
        assert_eq!(state_home_tag(Path::new(r"\\?\C:\dsh-home")), state_home_tag(Path::new(r"C:\dsh-home")));
    }

    #[test]
    fn a_state_file_carrying_both_key_spellings_still_loads() {
        let dir = std::env::temp_dir().join(format!(
            "dsh-rc-both-keys-{}-{}",
            std::process::id(),
            random_b64url(3)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(STATE_FILE);
        let raw = r#"{"version":1,"pairToken":"","pairExpiresAt":0,"devices":[{"id":"d1","tokenHash":"h","name":"n","userAgent":"","createdAt":"2026-01-01T00:00:00.000Z","lastSeenAt":"2026-01-01T00:00:00.000Z","admin":false,"panelAccess":true,"adminUpdatedAt":1,"panelAccessUpdatedAt":2}]}"#;
        std::fs::write(&path, raw).unwrap();
        let loaded = load_state_at(&path).expect("a file with both spellings must load");
        assert!(loaded.devices[0].panel_access, "the canonical key wins");
        assert_eq!(loaded.devices[0].panel_access_updated_at, 2);
        std::fs::remove_dir_all(&dir).ok();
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
        assert!(!merged.devices[0].panel_access, "our own file under another spelling still merges");
        assert_eq!(consumed.len(), 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dsh-rc-{name}-{}-{}",
            std::process::id(),
            random_b64url(3)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// The layer list of a case, with every path inside its own scratch
    /// directory: no case may read, write or delete a real user directory, so
    /// the injected base stands in for `<tmp>`, `%LOCALAPPDATA%` and the
    /// executable's directory.
    fn scratch_layers(dir: &Path) -> StateLayers {
        let fallback = dir.join("local-app-data").join("dsh-remote-control");
        std::fs::create_dir_all(fallback.parent().unwrap()).unwrap();
        std::fs::create_dir_all(dir.join("tmp")).unwrap();
        StateLayers {
            runtime: dir.join("runtime"),
            fallback: Some(fallback),
            legacy_shared: dir.join("tmp").join("dsh-remote-control"),
        }
    }

    #[cfg(unix)]
    fn set_mode(path: &Path, mode: u32) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    /// A home that cannot exist because a regular file sits where the directory
    /// belongs, so every writability probe fails on both platforms.
    fn unwritable_home(dir: &Path) -> PathBuf {
        let home = dir.join("home-is-a-file");
        std::fs::write(&home, b"x").unwrap();
        home
    }

    fn plant_state(path: &Path, id: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let planted = state(vec![device(id, "2026-01-01T00:00:00.000Z", true, 10)]);
        std::fs::write(path, serde_json::to_string(&planted).unwrap()).unwrap();
    }

    /// Every rule of `dir_is_trusted` on its own, on any platform: the
    /// ownership and mode rules cannot be staged on a machine with one account.
    #[test]
    fn one_bad_fact_is_enough_to_distrust_a_directory() {
        let me = 1000;
        let ours = DirFacts {
            is_dir: true,
            is_symlink: false,
            owner: Some(me),
            group_writable: false,
            other_writable: false,
        };
        assert!(dir_is_trusted(&ours, me), "every fact satisfied");
        let theirs = DirFacts { owner: Some(me + 1), ..ours };
        assert!(!dir_is_trusted(&theirs, me), "another account's directory");
        let group = DirFacts { group_writable: true, ..ours };
        assert!(!dir_is_trusted(&group, me), "group writable");
        let other = DirFacts { other_writable: true, ..ours };
        assert!(!dir_is_trusted(&other, me), "world writable");
        let link = DirFacts { is_symlink: true, ..ours };
        assert!(!dir_is_trusted(&link, me), "a link can be repointed after the check");
        let file = DirFacts { is_dir: false, ..ours };
        assert!(!dir_is_trusted(&file, me), "a file holds no state");
        assert!(!dir_is_trusted(&DirFacts::default(), me), "nothing found is not ours");
    }

    #[test]
    fn a_state_file_reached_through_a_directory_alias_is_not_adopted() {
        let dir = scratch("gate-active");
        // Below a regular file no state file can be read at all: that must be
        // dropped quietly rather than panicking on the unusable path.
        let blocker = dir.join("blocker");
        std::fs::write(&blocker, b"x").unwrap();
        let blocked = blocker.join(STATE_FILE);
        let (quiet, consumed) = load_merged_state(&blocked, &[blocked.clone()], "tag");
        assert!(quiet.devices.is_empty());
        assert!(consumed.is_empty());

        let real = dir.join("real");
        std::fs::create_dir_all(&real).unwrap();
        plant_state(&real.join(STATE_FILE), "planted");
        let Some(link) = crate::test_support::alias_to(&real) else {
            eprintln!("[core] skipped: this account cannot create a directory alias");
            std::fs::remove_dir_all(&dir).ok();
            return;
        };
        let (merged, consumed) = load_merged_state(&link.join(STATE_FILE), &[], "tag");
        assert!(merged.devices.is_empty(), "an alias can be repointed after the check");
        assert!(consumed.is_empty());
        assert!(real.join(STATE_FILE).exists(), "and the file is left in place");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_leftover_file_behind_a_directory_alias_is_not_imported() {
        let dir = scratch("gate-leftover");
        let real = dir.join("real");
        std::fs::create_dir_all(&real).unwrap();
        plant_state(&real.join(STATE_FILE), "planted");
        let Some(link) = crate::test_support::alias_to(&real) else {
            eprintln!("[core] skipped: this account cannot create a directory alias");
            std::fs::remove_dir_all(&dir).ok();
            return;
        };
        let (merged, consumed) = load_merged_state(&dir.join("active.json"), &[link.join(STATE_FILE)], "tag");
        assert!(merged.devices.is_empty(), "a directory we do not control supplies nothing");
        assert!(consumed.is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn state_is_never_written_below_a_file_or_a_directory_alias() {
        let dir = scratch("gate-write");
        let home = dir.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let mut app = crate::test_support::test_app(&home, Config::default(), None);
        let blocker = dir.join("blocker");
        std::fs::write(&blocker, b"x").unwrap();
        Arc::get_mut(&mut app).unwrap().state_path = blocker.join(STATE_FILE);
        let err = try_save_state_file(&app, &State::default()).unwrap_err();
        assert_eq!(
            err.kind(),
            std::io::ErrorKind::PermissionDenied,
            "the gate answers before the write can fail on its own terms"
        );

        let real = dir.join("real");
        std::fs::create_dir_all(&real).unwrap();
        let Some(link) = crate::test_support::alias_to(&real) else {
            eprintln!("[core] skipped: this account cannot create a directory alias");
            std::fs::remove_dir_all(&dir).ok();
            return;
        };
        Arc::get_mut(&mut app).unwrap().state_path = link.join(STATE_FILE);
        let err = try_save_state_file(&app, &State::default()).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied);
        assert!(!real.join(STATE_FILE).exists(), "nothing may be written through an alias");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_state_write_that_fails_is_reported_and_cleared_again() {
        let dir = scratch("state-warning");
        let home = dir.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let mut app = crate::test_support::test_app(&home, Config::default(), None);
        let real = dir.join("real");
        std::fs::create_dir_all(&real).unwrap();
        let Some(link) = crate::test_support::alias_to(&real) else {
            eprintln!("[core] skipped: this account cannot create a directory alias");
            std::fs::remove_dir_all(&dir).ok();
            return;
        };
        Arc::get_mut(&mut app).unwrap().state_path = link.join(STATE_FILE);
        save_state_file(&app, &State::default());
        assert!(
            app.warnings().iter().any(|w| w.starts_with(STATE_NOT_SAVED)),
            "a pairing that cannot be saved must be visible in /status: {:?}",
            app.warnings()
        );
        Arc::get_mut(&mut app).unwrap().state_path = home.join(STATE_FILE);
        save_state_file(&app, &State::default());
        assert!(app.warnings().is_empty(), "a later success clears the note: {:?}", app.warnings());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_regular_file_or_missing_path_is_never_a_trusted_directory() {
        let dir = scratch("trust-file");
        let file = dir.join("not-a-dir");
        std::fs::write(&file, b"x").unwrap();
        assert!(!trusted_dir_nofollow(&file));
        assert!(!trusted_dir_nofollow(&dir.join("missing")));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn an_owner_only_directory_stays_a_state_source() {
        let dir = scratch("trust-ok");
        let layers = scratch_layers(&dir);
        std::fs::create_dir_all(&layers.runtime).unwrap();
        #[cfg(unix)]
        set_mode(&layers.runtime, 0o755);
        assert!(trusted_dir_nofollow(&layers.runtime));
        let home = unwritable_home(&dir);
        assert_eq!(
            resolve_data_dir_from(&home, &layers),
            layers.runtime,
            "an owner-only directory is usable"
        );
        let candidates = state_candidates_from(&home, &dir.join("active.json"), &layers);
        assert!(candidates.contains(&layers.runtime.join(STATE_FILE)));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn a_group_or_other_writable_directory_is_never_a_state_source() {
        let dir = scratch("trust-mode");
        let layers = scratch_layers(&dir);
        let shared = layers.runtime.clone();
        let state_file = shared.join(STATE_FILE);
        plant_state(&state_file, "planted");
        set_mode(&shared, 0o777);
        assert!(!trusted_dir_nofollow(&shared), "a directory any account can write is not ours");
        let home = unwritable_home(&dir);
        let active = dir.join("active.json");
        let candidates = state_candidates_from(&home, &active, &layers);
        assert!(!candidates.contains(&state_file));
        assert_eq!(
            resolve_data_dir_from(&home, &layers),
            layers.fallback.clone().unwrap(),
            "the private fallback is the layer that still works"
        );
        let (merged, consumed) = load_merged_state(&active, &candidates, "tag");
        assert!(merged.devices.iter().all(|d| d.id != "planted"), "nothing may be imported from it");
        assert!(consumed.is_empty());
        assert!(state_file.exists(), "nor deleted");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_directory_is_never_a_state_source() {
        let dir = scratch("trust-link");
        let real = dir.join("real");
        std::fs::create_dir_all(&real).unwrap();
        set_mode(&real, 0o700);
        let link = dir.join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        assert!(trusted_dir_nofollow(&real));
        assert!(!trusted_dir_nofollow(&link), "a link can be repointed after the check");
        let state_file = real.join(STATE_FILE);
        plant_state(&state_file, "planted");
        let home = unwritable_home(&dir);
        let active = dir.join("active.json");
        let layers = StateLayers {
            runtime: link.clone(),
            fallback: None,
            legacy_shared: dir.join("legacy"),
        };
        assert!(!state_candidates_from(&home, &active, &layers).contains(&state_file));
        assert_ne!(resolve_data_dir_from(&home, &layers), link);
        assert!(state_file.exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn an_untrusted_home_is_not_a_state_source() {
        let dir = scratch("trust-home");
        let home = dir.join("home");
        let home_state = home.join(STATE_FILE);
        plant_state(&home_state, "planted");
        set_mode(&home, 0o777);
        let layers = scratch_layers(&dir);
        std::fs::create_dir_all(&layers.runtime).unwrap();
        let active = layers.runtime.join(STATE_FILE);
        let candidates = state_candidates_from(&home, &active, &layers);
        assert!(!candidates.contains(&home_state), "a home others can write is not attributable to us");
        let (merged, consumed) = load_merged_state(&active, &candidates, "tag");
        assert!(merged.devices.iter().all(|d| d.id != "planted"));
        assert!(consumed.is_empty());
        assert!(home_state.exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn a_state_file_in_an_untrusted_directory_is_not_adopted() {
        let dir = scratch("trust-active");
        let shared = dir.join("shared");
        let active = shared.join(STATE_FILE);
        plant_state(&active, "planted");
        set_mode(&shared, 0o777);
        let (merged, consumed) = load_merged_state(&active, &[], "tag");
        assert!(merged.devices.is_empty(), "the active file's devices are not ours to adopt");
        assert!(consumed.is_empty());
        assert!(active.exists(), "and the file is left in place");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn state_is_not_written_into_an_untrusted_directory() {
        let dir = scratch("trust-write");
        let home = dir.join("home");
        std::fs::create_dir_all(&home).unwrap();
        set_mode(&home, 0o777);
        let app = crate::test_support::test_app(&home, Config::default(), None);
        let err = try_save_state_file(&app, &State::default()).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied);
        assert!(!home.join(STATE_FILE).exists(), "no pairing token may land there");
        set_mode(&home, 0o700);
        try_save_state_file(&app, &State::default()).unwrap();
        assert!(home.join(STATE_FILE).exists(), "an owner-only directory still saves");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn the_private_directory_is_created_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch("private-create");
        let target = dir.join("private");
        assert!(create_private_dir(&target));
        let mode = std::fs::metadata(&target).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700, "other accounts must not be able to write the fallback");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn the_fallback_directory_belongs_to_this_user_only() {
        let fallback = fallback_dir().expect("unix always has a temp fallback");
        assert_ne!(
            fallback,
            legacy_shared_dir(),
            "the shared temp name cannot be attributed to one user"
        );
        assert_eq!(
            fallback.file_name().unwrap().to_string_lossy(),
            format!("dsh-remote-control-{}", effective_uid())
        );
        let layers = platform_layers();
        assert_eq!(
            layers.fallback.as_deref(),
            Some(fallback.as_path()),
            "the layer list must carry the real fallback, not an empty slot"
        );
        assert_eq!(
            layers.legacy_shared,
            std::env::temp_dir().join("dsh-remote-control"),
            "the refused name must be the directory the old build used"
        );
        assert!(layers.runtime.ends_with(".runtime"));
    }

    /// The old shared `<tmp>/dsh-remote-control` was writable by every local
    /// account, so a state file there belongs to nobody in particular: reading
    /// it would adopt another account's devices and its pairing token, and
    /// deleting it would destroy their devices. It is therefore not a candidate
    /// on either platform. The planted file carries no home marker, so nothing
    /// but the candidate rule can keep its device out of the merge. Every path
    /// here is a stand-in under this case's scratch directory: the real temp
    /// directory may be in use by this very machine.
    #[test]
    fn the_old_shared_temp_directory_is_never_a_candidate() {
        let dir = scratch("old-shared");
        let legacy = dir.join("tmp").join("dsh-remote-control");
        let planted = legacy.join(STATE_FILE);
        plant_state(&planted, "planted");
        // Offered as the fallback on purpose: restoring the old code path is how
        // this directory would come back, and it must still be refused there.
        let layers = StateLayers {
            runtime: dir.join("runtime"),
            fallback: Some(legacy.clone()),
            legacy_shared: legacy.clone(),
        };
        let home = unwritable_home(&dir);
        let active = dir.join("active.json");

        let candidates = state_candidates_from(&home, &active, &layers);
        assert!(
            !candidates.contains(&planted),
            "the shared temp directory must never be read: {candidates:?}"
        );
        assert_ne!(resolve_data_dir_from(&home, &layers), legacy, "nor written");
        let (merged, consumed) = load_merged_state(&active, &candidates, "tag");
        assert!(
            merged.devices.iter().all(|d| d.id != "planted"),
            "a device planted in the shared temp directory is not ours"
        );
        assert!(consumed.is_empty(), "and the file is not consumed: {consumed:?}");
        assert!(planted.exists(), "so it is left where its owner put it");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// The last-resort layer is a real layer, not a comment: with no usable home
    /// and no usable runtime directory, both the resolution and the write itself
    /// must land inside the injected fallback base.
    #[test]
    fn the_private_fallback_layer_is_actually_used() {
        let dir = scratch("fallback-used");
        let base = dir.join("local-app-data");
        std::fs::create_dir_all(&base).unwrap();
        let fallback = base.join("dsh-remote-control");
        let layers = StateLayers {
            runtime: dir.join("runtime"),
            fallback: Some(fallback.clone()),
            legacy_shared: dir.join("legacy"),
        };
        let home = unwritable_home(&dir);
        // A regular file where the runtime directory belongs: every probe on it
        // fails, so only the last layer can answer.
        std::fs::write(dir.join("runtime"), b"x").unwrap();

        let resolved = resolve_data_dir_from(&home, &layers);
        assert_eq!(resolved, fallback, "the fallback is the layer that still works");
        assert!(resolved.starts_with(&base), "and it sits inside the injected base");
        let app = crate::test_support::test_app(&resolved, Config::default(), None);
        try_save_state_file(&app, &State::default()).unwrap();
        assert!(fallback.join(STATE_FILE).exists(), "the state file really lands there");
        let candidates = state_candidates_from(&home, &dir.join("active.json"), &layers);
        assert_eq!(
            candidates,
            vec![fallback.join(STATE_FILE)],
            "and it is the only place state is read back from: {candidates:?}"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    /// A home that is a directory link to a directory this user controls is the
    /// same home: refusing it would seed no configuration, look like a fresh
    /// install and mint a new access code, dropping every paired device.
    #[test]
    fn a_symlinked_home_with_a_trusted_target_is_still_a_state_source() {
        let dir = scratch("home-link");
        let real_home = dir.join("real-home");
        std::fs::create_dir_all(&real_home).unwrap();
        #[cfg(unix)]
        set_mode(&real_home, 0o700);
        let Some(link) = crate::test_support::alias_to(&real_home) else {
            eprintln!("[core] skipped: this account cannot create a directory alias");
            std::fs::remove_dir_all(&dir).ok();
            return;
        };
        assert!(!trusted_dir_nofollow(&link), "a layer name is judged without following it");
        let resolved = trusted_home_dir(&link).expect("a home link to a trusted directory is ours");
        assert_eq!(
            resolved,
            plain_path(&std::fs::canonicalize(&real_home).unwrap()),
            "the link resolves to the directory it names"
        );
        let layers = StateLayers {
            runtime: dir.join("runtime"),
            fallback: None,
            legacy_shared: dir.join("legacy"),
        };
        assert_eq!(resolve_data_dir_from(&link, &layers), resolved, "state goes to the resolved home");
        let planted = resolved.join(STATE_FILE);
        plant_state(&planted, "mine");
        let active = dir.join("active.json");
        let candidates = state_candidates_from(&link, &active, &layers);
        assert!(candidates.contains(&planted), "and its leftovers are adopted: {candidates:?}");
        let (merged, _) = load_merged_state(&active, &candidates, "tag");
        assert!(merged.devices.iter().any(|d| d.id == "mine"));
        std::fs::remove_dir_all(&dir).ok();
    }

    /// The fallback name is predictable, so a link there is refused even when
    /// its target is trusted: another local account can point that name
    /// anywhere before this process starts. Only the home may be resolved.
    #[test]
    fn a_symlinked_fallback_directory_is_refused() {
        let dir = scratch("fallback-link");
        let real = dir.join("real-fallback");
        std::fs::create_dir_all(&real).unwrap();
        let Some(link) = crate::test_support::alias_to(&real) else {
            eprintln!("[core] skipped: this account cannot create a directory alias");
            std::fs::remove_dir_all(&dir).ok();
            return;
        };
        assert!(trusted_home_dir(&link).is_some(), "only the home rule resolves a link");
        assert!(!trusted_dir_nofollow(&link));
        std::fs::write(dir.join("runtime"), b"x").unwrap();
        let layers = StateLayers {
            runtime: dir.join("runtime"),
            fallback: Some(link.clone()),
            legacy_shared: dir.join("legacy"),
        };
        let home = unwritable_home(&dir);
        assert_ne!(resolve_data_dir_from(&home, &layers), link, "nothing is written through it");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// A missing `%LOCALAPPDATA%` must not fall back to the temp directory, and
    /// the real layer list must carry the per-account directory the run does get:
    /// a layer that silently disappears would look exactly like this one.
    #[cfg(not(unix))]
    #[test]
    fn the_windows_fallback_needs_local_app_data_and_never_the_temp_directory() {
        assert_eq!(private_app_dir(None), None);
        assert_eq!(private_app_dir(Some(std::ffi::OsString::from(""))), None);
        let base = r"C:\Users\someone\AppData\Local";
        assert_eq!(
            private_app_dir(Some(std::ffi::OsString::from(base))),
            Some(PathBuf::from(base).join("dsh-remote-control"))
        );
        let fallback = fallback_dir().expect("a Windows run always has %LOCALAPPDATA%");
        assert!(
            !fallback.starts_with(std::env::temp_dir()),
            "the temp directory is never a fallback: {}",
            fallback.display()
        );
        assert_eq!(
            platform_layers().fallback.as_deref(),
            Some(fallback.as_path()),
            "the layer list must carry it, not an empty slot"
        );
    }

    /// A state file reached through a link at its own name is not read: the
    /// directory gate ran on the parent, so the leaf has to refuse the link
    /// rather than follow it.
    #[test]
    fn a_state_file_that_is_itself_a_link_is_not_read() {
        let dir = scratch("state-link");
        let real = dir.join("real.json");
        plant_state(&real, "planted");
        let link = dir.join(STATE_FILE);
        if !link_to_file(&real, &link) {
            eprintln!("[core] skipped: this account cannot create a file alias");
            std::fs::remove_dir_all(&dir).ok();
            return;
        }
        assert!(load_state_at(&real).is_some(), "the file itself still loads");
        assert!(load_state_at(&link).is_none(), "a link can be repointed before the read");
        std::fs::remove_dir_all(&dir).ok();
    }

    fn link_to_file(target: &Path, link: &Path) -> bool {
        #[cfg(unix)]
        {
            if std::os::unix::fs::symlink(target, link).is_ok() {
                return true;
            }
        }
        #[cfg(windows)]
        {
            if std::os::windows::fs::symlink_file(target, link).is_ok() {
                return true;
            }
        }
        false
    }

    /// A state file another account may rewrite is not adopted: its content can
    /// change between the directory check and the read.
    #[cfg(unix)]
    #[test]
    fn a_group_writable_state_file_is_not_read() {
        let dir = scratch("state-mode");
        let path = dir.join(STATE_FILE);
        plant_state(&path, "planted");
        set_mode(&path, 0o600);
        assert!(load_state_at(&path).is_some(), "an owner-only file still loads");
        set_mode(&path, 0o660);
        assert!(load_state_at(&path).is_none(), "a file the group may write is not ours");
        std::fs::remove_dir_all(&dir).ok();
    }
}
