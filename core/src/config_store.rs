//! Single-writer config store: lenient reads, strict validated writes.
//!
//! Every write goes through `commit_patch`, which re-reads the raw document,
//! patches only the named fields on top of the original JSON keys (keeping
//! unknown keys), round-trip validates, writes a rolling `.bak-<ts>` backup,
//! atomically replaces the file and verifies it by reading it back. Missing
//! documents can be rebuilt from the resident `active_raw_bytes` snapshot.

use crate::config::{iso_now, random_digits6, Config};
use crate::App;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;

pub const CONFIG_FILE_NAME: &str = "remote-control-config.json";
pub const MAX_CONFIG_BODY: usize = 32 * 1024;
pub const MAX_BACKUPS: usize = 5;

/// Every persisted config field, compared (normalized) for change/pending
/// detection. `upstream` is the persisted value, never the env fallback.
pub const ALL_FIELDS: [&str; 17] = [
    "enabled",
    "port",
    "bind",
    "accessCodeEnabled",
    "accessCode",
    "pairTtlMinutes",
    "deviceMaxAgeDays",
    "logLevel",
    "upstream",
    "publicBaseUrl",
    "publicBaseUrls",
    "allowPublicAccessCode",
    "tunnelScript",
    "tunnelPwsh",
    "tunnels",
    "publicLabels",
    "keepAwake",
];

/// Fields that only take effect after the core process restarts.
pub const RESTART_FIELDS: [&str; 7] = [
    "bind",
    "port",
    "enabled",
    "upstream",
    "tunnelScript",
    "tunnelPwsh",
    "tunnels",
];

/// `POST /config` writable keys (`accessCode` has its own endpoint).
pub const EDITABLE_FIELDS: [&str; 7] = [
    "lanAccess",
    "port",
    "accessCodeEnabled",
    "pairTtlMinutes",
    "deviceMaxAgeDays",
    "publicBaseUrls",
    "publicLabels",
];

/// Canonical config keys plus the two legacy aliases kept readable forever.
const KNOWN_CONFIG_KEYS: [&str; 19] = [
    "enabled",
    "port",
    "bind",
    "accessCodeEnabled",
    "accessCode",
    "pairTtlMinutes",
    "deviceMaxAgeDays",
    "logLevel",
    "upstream",
    "publicBaseUrl",
    "publicBaseUrls",
    "allowPublicAccessCode",
    "tunnelScript",
    "tunnelPwsh",
    "tunnels",
    "publicLabels",
    "keepAwake",
    "hkTunnelScript",
    "hkTunnelPwsh",
];

const ALIASES: [(&str, &str); 2] = [("hkTunnelScript", "tunnelScript"), ("hkTunnelPwsh", "tunnelPwsh")];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParseError {
    pub line: usize,
    pub column: usize,
    pub message: String,
}

#[derive(Clone, Debug)]
pub struct Doc {
    pub raw_bytes: Vec<u8>,
    pub had_bom: bool,
    pub had_alias: bool,
    pub root: Value,
    pub nested: bool,
    /// Normalized persisted config (no env-derived upstream).
    pub config: Config,
    pub revision: String,
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug)]
pub enum DiskKind {
    Missing,
    Invalid(ParseError),
    Valid(Doc),
}

#[derive(Clone, Debug)]
pub struct DiskRead {
    pub kind: DiskKind,
    pub mtime_ms: i64,
    pub size: u64,
    pub raw: Option<Vec<u8>>,
}

impl DiskRead {
    pub fn revision(&self) -> String {
        match &self.kind {
            DiskKind::Valid(doc) => doc.revision.clone(),
            DiskKind::Invalid(_) => self
                .raw
                .as_ref()
                .map(|r| revision_of(r))
                .unwrap_or_else(|| "missing".to_string()),
            DiskKind::Missing => "missing".to_string(),
        }
    }
}

/// Base for a write: the parsed disk document, or the resident raw bytes used
/// to rebuild a deleted file.
#[derive(Clone, Debug)]
pub enum DocBase {
    Existing(Doc),
    Missing(Vec<u8>),
}

impl DocBase {
    pub fn base_config(&self) -> Result<Config, StoreError> {
        match self {
            DocBase::Existing(doc) => Ok(doc.config.clone()),
            DocBase::Missing(raw) => parse_doc_bytes(raw.clone()).map(|d| d.config).map_err(StoreError::Invalid),
        }
    }
}

#[derive(Clone, Debug)]
pub enum StoreError {
    Invalid(ParseError),
    Semantic(SemanticError),
    /// Disk bytes changed between the read and the write (CAS failure).
    Conflict { revision: String },
    Missing,
    ReadOnly,
    WriteFailed(String),
}

#[derive(Clone, Debug)]
pub struct SemanticError {
    pub field: &'static str,
    pub message: String,
}

impl StoreError {
    pub fn code(&self) -> &'static str {
        match self {
            StoreError::Invalid(_) | StoreError::Semantic(_) => "config-invalid",
            StoreError::Conflict { .. } => "config-conflict",
            StoreError::Missing => "config-missing",
            StoreError::ReadOnly => "config-readonly",
            StoreError::WriteFailed(_) => "write-failed",
        }
    }
    pub fn message(&self) -> String {
        match self {
            StoreError::Invalid(pe) => format!("line {} column {}: {}", pe.line, pe.column, pe.message),
            StoreError::Semantic(e) => format!("{}: {}", e.field, e.message),
            StoreError::Conflict { revision } => format!("config changed on disk (revision {revision})"),
            StoreError::Missing => "config file is missing".to_string(),
            StoreError::ReadOnly => "config directory is not writable".to_string(),
            StoreError::WriteFailed(msg) => msg.clone(),
        }
    }
}

/// Semantic checks shared by every write transaction (startup write-back,
/// keep-awake, /config, /access-code, apply): the candidate must be loadable
/// by the same binary without exiting at startup.
pub fn validate_effective(config: &Config) -> Result<(), SemanticError> {
    if !config.upstream.trim().is_empty() {
        if let Err(err) = crate::request::parse_upstream(&config.upstream) {
            return Err(SemanticError {
                field: "upstream",
                message: err,
            });
        }
    }
    if config.bind.is_empty() || config.bind.len() > 16 {
        return Err(SemanticError {
            field: "bind",
            message: "bind 必须包含 1–16 项".to_string(),
        });
    }
    for entry in &config.bind {
        let trimmed = entry.trim();
        let literal = trimmed == "auto"
            || trimmed == "0.0.0.0"
            || trimmed == "::"
            || trimmed
                .trim_matches(|c| c == '[' || c == ']')
                .parse::<std::net::IpAddr>()
                .is_ok();
        if !literal {
            return Err(SemanticError {
                field: "bind",
                message: format!("bind 含非法地址: {trimmed}"),
            });
        }
    }
    Ok(())
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message())
    }
}

#[derive(Clone, Debug)]
pub struct CommitResult {
    pub changed: bool,
    pub revision: String,
    pub raw_bytes: Vec<u8>,
    pub config: Config,
    #[cfg_attr(not(test), allow(dead_code))]
    pub backup_path: Option<PathBuf>,
}

#[derive(Clone)]
pub struct RuntimeConfig {
    pub config: Config,
    pub public_entries: Vec<crate::PublicEntry>,
    pub active_revision: String,
    pub active_raw_bytes: Arc<Vec<u8>>,
}

pub fn runtime_snapshot(app: &App) -> RuntimeConfig {
    app.runtime.read().unwrap().clone()
}

/// Replace the running snapshot atomically (config + derived public entries
/// together) so no request sees a new config with stale public entries.
pub fn install_runtime(app: &App, config: Config, active_revision: String, active_raw_bytes: Arc<Vec<u8>>) {
    let public_entries = crate::request::build_public_entries(&config);
    let mut guard = app.runtime.write().unwrap();
    *guard = RuntimeConfig {
        config,
        public_entries,
        active_revision,
        active_raw_bytes,
    };
}

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

pub fn revision_of(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(7 + 64);
    out.push_str("sha256:");
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn strip_bom(bytes: &[u8]) -> (&[u8], bool) {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        (&bytes[3..], true)
    } else {
        (bytes, false)
    }
}

/// Remove location suffixes and any echoed field value from serde messages so
/// a broken file (or a secret in the wrong type position) never leaks through
/// `parseError`.
fn clean_json_error(err: &serde_json::Error) -> String {
    let raw = err.to_string();
    let text = raw.split(" at line ").next().unwrap_or(&raw).trim();
    let cleaned = if text.starts_with("invalid type:") {
        match text.split_once(", expected ") {
            Some((_, expected)) => format!("invalid field type (expected {expected})"),
            None => "invalid field type".to_string(),
        }
    } else if text.starts_with("invalid value:") {
        match text.split_once(", expected ") {
            Some((_, expected)) => format!("invalid field value (expected {expected})"),
            None => "invalid field value".to_string(),
        }
    } else {
        text.to_string()
    };
    let cleaned: String = cleaned.chars().take(160).collect();
    if cleaned.is_empty() {
        "invalid config value".to_string()
    } else {
        cleaned
    }
}

pub fn is_digits6(value: &str) -> bool {
    value.len() == 6 && value.bytes().all(|b| b.is_ascii_digit())
}

// ---------------------------------------------------------------------------
// reading
// ---------------------------------------------------------------------------

fn unknown_key_values(root: &Value, nested: bool) -> BTreeMap<String, Value> {
    let mut out = BTreeMap::new();
    let Some(obj) = root.as_object() else { return out };
    if nested {
        for (k, v) in obj {
            if k != "version" && k != "updatedAt" && k != "config" {
                out.insert(format!("top.{k}"), v.clone());
            }
        }
        if let Some(cfg) = obj.get("config").and_then(|v| v.as_object()) {
            for (k, v) in cfg {
                if !KNOWN_CONFIG_KEYS.contains(&k.as_str()) {
                    out.insert(format!("config.{k}"), v.clone());
                }
            }
        }
    } else {
        for (k, v) in obj {
            if k != "version" && k != "updatedAt" && k != "config" && !KNOWN_CONFIG_KEYS.contains(&k.as_str()) {
                out.insert(format!("config.{k}"), v.clone());
            }
        }
    }
    out
}

pub fn preserved_unknown_keys(doc: &Doc) -> Vec<String> {
    unknown_key_values(&doc.root, doc.nested).into_keys().collect()
}

fn canonicalize_aliases(cfg: &mut Map<String, Value>) -> Result<bool, ParseError> {
    let mut touched = false;
    for (alias, canonical) in ALIASES {
        match (cfg.get(alias).cloned(), cfg.get(canonical).cloned()) {
            (Some(a), Some(c)) => {
                if a == c {
                    cfg.remove(alias);
                    touched = true;
                } else {
                    return Err(ParseError {
                        line: 1,
                        column: 1,
                        message: format!("conflicting alias fields: {alias} and {canonical} have different values"),
                    });
                }
            }
            (Some(a), None) => {
                cfg.remove(alias);
                cfg.insert(canonical.to_string(), a);
                touched = true;
            }
            _ => {}
        }
    }
    Ok(touched)
}

/// Parse a raw document the lenient way: strip one BOM, require an object root
/// and (if present) an object `config`, normalize legacy aliases, deserialize
/// strictly into `Config` (type errors are whole-document invalid) and apply
/// the pure `normalize()`.
pub fn parse_doc_bytes(raw: Vec<u8>) -> Result<Doc, ParseError> {
    let (body, had_bom) = strip_bom(&raw);
    let text = std::str::from_utf8(body).map_err(|_| ParseError {
        line: 1,
        column: 1,
        message: "config file is not valid UTF-8".to_string(),
    })?;
    let root: Value = serde_json::from_str(text).map_err(|e| ParseError {
        line: e.line().max(1),
        column: e.column().max(1),
        message: clean_json_error(&e),
    })?;
    if !root.is_object() {
        return Err(ParseError {
            line: 1,
            column: 1,
            message: "config root is not a JSON object".to_string(),
        });
    }
    let nested = root.get("config").is_some();
    if nested && !root.get("config").map(|v| v.is_object()).unwrap_or(false) {
        return Err(ParseError {
            line: 1,
            column: 1,
            message: "config must be a JSON object".to_string(),
        });
    }
    let mut cfg_map = if nested {
        root.get("config").and_then(|v| v.as_object()).cloned().unwrap_or_default()
    } else {
        let mut map = root.as_object().cloned().unwrap_or_default();
        map.remove("version");
        map.remove("updatedAt");
        map
    };
    let had_alias = canonicalize_aliases(&mut cfg_map)?;
    let raw_config: Config = match serde_json::from_value::<Config>(Value::Object(cfg_map.clone())) {
        Ok(c) => c,
        Err(err) => {
            let (line, column, message) = serde_json::to_string_pretty(&Value::Object(cfg_map))
                .ok()
                .and_then(|pretty| serde_json::from_str::<Config>(&pretty).err())
                .map(|e| (e.line().max(1), e.column().max(1), clean_json_error(&e)))
                .unwrap_or((1, 1, clean_json_error(&err)));
            return Err(ParseError { line, column, message });
        }
    };
    let config = raw_config.clone().normalize();
    let mut warnings = Vec::new();
    if raw_config != config {
        warnings.push("config-normalized".to_string());
    }
    Ok(Doc {
        revision: revision_of(&raw),
        raw_bytes: raw,
        had_bom,
        had_alias,
        root,
        nested,
        config,
        warnings,
    })
}

pub fn read_disk(path: &Path) -> DiskRead {
    let meta = fs::metadata(path).ok();
    let mtime_ms = meta
        .as_ref()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    match fs::read(path) {
        Ok(raw) => {
            let size = raw.len() as u64;
            match parse_doc_bytes(raw.clone()) {
                Ok(doc) => DiskRead {
                    kind: DiskKind::Valid(doc),
                    mtime_ms,
                    size,
                    raw: Some(raw),
                },
                Err(pe) => DiskRead {
                    kind: DiskKind::Invalid(pe),
                    mtime_ms,
                    size,
                    raw: Some(raw),
                },
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => DiskRead {
            kind: DiskKind::Missing,
            mtime_ms: 0,
            size: 0,
            raw: None,
        },
        Err(err) => DiskRead {
            kind: DiskKind::Invalid(ParseError {
                line: 1,
                column: 1,
                message: format!("config file is unreadable: {}", err.kind()),
            }),
            mtime_ms,
            size: 0,
            raw: None,
        },
    }
}

// ---------------------------------------------------------------------------
// field comparison / derivation
// ---------------------------------------------------------------------------

pub fn field_eq(a: &Config, b: &Config, field: &str) -> bool {
    match field {
        "enabled" => a.enabled == b.enabled,
        "port" => a.port == b.port,
        "bind" => a.bind == b.bind,
        "accessCodeEnabled" => a.access_code_enabled == b.access_code_enabled,
        "accessCode" => a.access_code == b.access_code,
        "pairTtlMinutes" => a.pair_ttl_minutes == b.pair_ttl_minutes,
        "deviceMaxAgeDays" => a.device_max_age_days == b.device_max_age_days,
        "logLevel" => a.log_level == b.log_level,
        "upstream" => a.upstream == b.upstream,
        "publicBaseUrl" => a.public_base_url == b.public_base_url,
        "publicBaseUrls" => a.public_base_urls == b.public_base_urls,
        "allowPublicAccessCode" => a.allow_public_access_code == b.allow_public_access_code,
        "tunnelScript" => a.tunnel_script == b.tunnel_script,
        "tunnelPwsh" => a.tunnel_pwsh == b.tunnel_pwsh,
        "tunnels" => a.tunnels == b.tunnels,
        "publicLabels" => a.public_labels == b.public_labels,
        "keepAwake" => a.keep_awake == b.keep_awake,
        _ => true,
    }
}

pub fn changed_fields(a: &Config, b: &Config) -> Vec<&'static str> {
    ALL_FIELDS.iter().copied().filter(|f| !field_eq(a, b, f)).collect()
}

/// All-field normalized comparison between the disk config and the running
/// snapshot. `upstream` is compared as persisted values (env fallback never
/// enters either side). When a read-only home keeps the keep-awake override
/// active, `keepAwake` is excluded because the disk value cannot be updated.
pub fn pending_fields(disk: &Config, active: &Config, keep_awake_override_active: bool) -> Vec<String> {
    ALL_FIELDS
        .iter()
        .copied()
        .filter(|f| !(keep_awake_override_active && *f == "keepAwake"))
        .filter(|f| !field_eq(disk, active, f))
        .map(String::from)
        .collect()
}

pub fn restart_field_diff(old: &Config, new: &Config) -> Vec<String> {
    RESTART_FIELDS
        .iter()
        .copied()
        .filter(|f| !field_eq(old, new, f))
        .map(String::from)
        .collect()
}

/// Derived LAN switch state: `["auto"]` -> auto, all-loopback binds ->
/// loopback, anything else (wildcard/LAN IP/mixed) -> custom.
pub fn lan_access(config: &Config) -> &'static str {
    if config.bind.len() == 1 && config.bind[0] == "auto" {
        "auto"
    } else if !config.bind.is_empty()
        && config
            .bind
            .iter()
            .all(|b| b.parse::<std::net::IpAddr>().map(|ip| ip.is_loopback()).unwrap_or(false))
    {
        "loopback"
    } else {
        "custom"
    }
}

// ---------------------------------------------------------------------------
// backups / corrupt copies
// ---------------------------------------------------------------------------

fn backup_prefix(path: &Path) -> String {
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(CONFIG_FILE_NAME);
    format!("{name}.bak-")
}

fn backup_sort_key(rest: &str) -> (String, u32) {
    let mut parts = rest.splitn(3, '-');
    let date = parts.next().unwrap_or("");
    let time = parts.next();
    let suffix = parts.next();
    match (time, suffix) {
        (Some(time), Some(suffix)) => (format!("{date}-{time}"), suffix.parse().unwrap_or(0)),
        _ => (rest.to_string(), 0),
    }
}

/// `.bak-<YYYYMMDD-HHMMSS>` files for `path`, oldest first.
pub fn list_backups(path: &Path) -> Vec<PathBuf> {
    let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or_else(|| Path::new("."));
    let prefix = backup_prefix(path);
    let mut found: Vec<(String, u32, PathBuf)> = Vec::new();
    if let Ok(entries) = fs::read_dir(parent) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if let Some(rest) = name.strip_prefix(&prefix) {
                let (stamp, suffix) = backup_sort_key(rest);
                found.push((stamp, suffix, entry.path()));
            }
        }
    }
    found.sort_by(|a, b| (a.0.as_str(), a.1).cmp(&(b.0.as_str(), b.1)));
    found.into_iter().map(|(_, _, p)| p).collect()
}

pub fn latest_backup(path: &Path) -> Option<PathBuf> {
    list_backups(path).pop()
}

fn write_backup(path: &Path, raw: &[u8]) -> std::io::Result<PathBuf> {
    let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or_else(|| Path::new("."));
    let prefix = backup_prefix(path);
    let stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S").to_string();
    let base_name = format!("{prefix}{stamp}");
    let mut target = parent.join(&base_name);
    let base_prefix = format!("{base_name}-");
    let mut highest: Option<u32> = if target.exists() { Some(0) } else { None };
    if let Ok(entries) = fs::read_dir(parent) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if let Some(rest) = name.strip_prefix(&base_prefix) {
                if let Ok(n) = rest.parse::<u32>() {
                    highest = Some(highest.map_or(n, |h| h.max(n)));
                }
            }
        }
    }
    if let Some(h) = highest {
        target = parent.join(format!("{base_name}-{}", h + 1));
    }
    crate::config::write_atomic_bytes(&target, raw)?;
    Ok(target)
}

fn prune_backups(path: &Path) {
    let backups = list_backups(path);
    if backups.len() > MAX_BACKUPS {
        for old in backups.iter().take(backups.len() - MAX_BACKUPS) {
            let _ = fs::remove_file(old);
        }
    }
}

/// Copy an unparseable config aside for the user. Never overwrites an
/// existing copy, prefers the config directory and falls back to the writable
/// data directory.
pub fn save_corrupt_copy(config_path: &Path, data_dir: &Path, raw: &[u8]) -> Option<PathBuf> {
    let parent = config_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(data_dir);
    let stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S").to_string();
    for dir in [parent, data_dir] {
        if !crate::state::probe_writable_dir(dir) {
            continue;
        }
        let mut target = dir.join(format!("remote-control-config.corrupt-{stamp}.json"));
        let mut n = 1;
        while target.exists() {
            target = dir.join(format!("remote-control-config.corrupt-{stamp}-{n}.json"));
            n += 1;
        }
        if crate::config::write_atomic_bytes(&target, raw).is_ok() {
            return Some(target);
        }
    }
    None
}

pub fn probe_writable(config_path: &Path) -> bool {
    let dir = config_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    crate::state::probe_writable_dir(dir)
}

/// Pick the config file in effect. With a writable home this is always the
/// home file. When the DSH home is read-only for this process (`data_dir`
/// differs), a config already in the writable data directory wins; otherwise
/// an existing valid home config is copied there once as the seed so panel
/// saves keep working. Invalid home configs are left in place as the
/// effective read-only path (admin-only safe mode) so the user can repair the
/// original. The home file itself is never modified.
pub fn resolve_effective_config_path(home: &Path, data_dir: &Path) -> PathBuf {
    let home_config = home.join(CONFIG_FILE_NAME);
    if data_dir == home {
        return home_config;
    }
    let data_config = data_dir.join(CONFIG_FILE_NAME);
    if data_config.exists() {
        return data_config;
    }
    match read_disk(&home_config).kind {
        DiskKind::Valid(doc) => match create_new_file(&data_config, &doc.raw_bytes) {
            Ok(()) => data_config,
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => data_config,
            Err(_) => home_config,
        },
        DiskKind::Missing => data_config,
        DiskKind::Invalid(_) => home_config,
    }
}

// ---------------------------------------------------------------------------
// views
// ---------------------------------------------------------------------------

pub fn access_meta(config: &Config) -> Value {
    let code = config.access_code.trim();
    json!({
        "configured": !code.is_empty(),
        "length": code.chars().count(),
        "format": if is_digits6(code) { "digits6" } else { "custom" },
    })
}

/// Minimal `/status.configState` summary (no values).
pub fn config_state_summary(app: &App) -> Value {
    let snap = runtime_snapshot(app);
    let disk = read_disk(&app.config_path);
    let writable = app.writable.load(Ordering::SeqCst);
    let override_active = app.keep_awake_override_active.load(Ordering::SeqCst);
    let safe_mode = app.invalid_mode;
    match &disk.kind {
        DiskKind::Missing => json!({
            "state": "missing",
            "pendingFields": [],
            "revision": "missing",
            "mtimeMs": 0,
            "parseError": Value::Null,
            "writable": writable,
            "safeMode": safe_mode,
        }),
        DiskKind::Invalid(pe) => json!({
            "state": "invalid",
            "pendingFields": [],
            "revision": disk.revision(),
            "mtimeMs": disk.mtime_ms,
            "parseError": pe,
            "writable": writable,
            "safeMode": safe_mode,
        }),
        DiskKind::Valid(doc) => {
            let pending = pending_fields(&doc.config, &snap.config, override_active);
            let state = if pending.is_empty() { "in-sync" } else { "external-change" };
            json!({
                "state": state,
                "pendingFields": pending,
                "revision": doc.revision,
                "mtimeMs": disk.mtime_ms,
                "parseError": Value::Null,
                "writable": writable,
                "safeMode": safe_mode,
            })
        }
    }
}

/// Sanitized ConfigView (never contains the access code value). Values come
/// from the normalized disk config; missing/invalid fall back to the running
/// snapshot so the UI can still describe what is in effect.
pub fn config_view(app: &App) -> Value {
    let snap = runtime_snapshot(app);
    let disk = read_disk(&app.config_path);
    let writable = app.writable.load(Ordering::SeqCst);
    let override_active = app.keep_awake_override_active.load(Ordering::SeqCst);
    let mut warnings: Vec<String> = app.warnings.clone();
    let (state, pending, parse_error, cfg, revision, exists, mtime_ms, size, preserved) = match &disk.kind {
        DiskKind::Missing => {
            let preserved = parse_doc_bytes(snap.active_raw_bytes.as_ref().clone())
                .map(|d| preserved_unknown_keys(&d))
                .unwrap_or_default();
            (
                "missing",
                Vec::new(),
                None,
                snap.config.clone(),
                "missing".to_string(),
                false,
                0,
                0,
                preserved,
            )
        }
        DiskKind::Invalid(pe) => (
            "invalid",
            Vec::new(),
            Some(pe.clone()),
            snap.config.clone(),
            disk.revision(),
            true,
            disk.mtime_ms,
            disk.size,
            Vec::new(),
        ),
        DiskKind::Valid(doc) => {
            let pending = pending_fields(&doc.config, &snap.config, override_active);
            let state = if pending.is_empty() { "in-sync" } else { "external-change" };
            for warning in &doc.warnings {
                if !warnings.contains(warning) {
                    warnings.push(warning.clone());
                }
            }
            (
                state,
                pending,
                None,
                doc.config.clone(),
                doc.revision.clone(),
                true,
                disk.mtime_ms,
                disk.size,
                preserved_unknown_keys(doc),
            )
        }
    };
    let mut restart_fields = if state == "in-sync" || state == "external-change" {
        restart_field_diff(&snap.config, &cfg)
    } else {
        Vec::new()
    };
    if app.invalid_mode && !restart_fields.iter().any(|f| f == "enabled") {
        // A kernel that booted in admin-only safe mode needs a restart even
        // after the file is repaired to the defaults.
        restart_fields.push("enabled".to_string());
    }
    let backup_path = latest_backup(&app.config_path).map(|p| p.to_string_lossy().to_string());
    let parse_error_value = match &parse_error {
        Some(pe) => json!({"line": pe.line, "column": pe.column, "message": pe.message}),
        None => Value::Null,
    };
    let access_code = access_meta(&cfg);
    let effective_keep_awake = if override_active { snap.config.keep_awake } else { cfg.keep_awake };
    json!({
        "ok": true,
        "apiVersion": 1,
        "pluginVersion": env!("CARGO_PKG_VERSION"),
        "safeMode": app.invalid_mode,
        "configPath": app.config_path.to_string_lossy(),
        "writePath": app.config_path.to_string_lossy(),
        "backupPath": backup_path,
        "exists": exists,
        "writable": writable,
        "state": state,
        "revision": revision,
        "activeRevision": snap.active_revision,
        "mtimeMs": mtime_ms,
        "size": size,
        "parseError": parse_error_value,
        "pendingFields": pending,
        "restartRequired": !restart_fields.is_empty(),
        "restartFields": restart_fields,
        "warnings": warnings,
        "values": {
            "lanAccess": lan_access(&cfg),
            "port": cfg.port,
            "accessCodeEnabled": cfg.access_code_enabled,
            "pairTtlMinutes": cfg.pair_ttl_minutes,
            "deviceMaxAgeDays": cfg.device_max_age_days,
            "publicBaseUrls": &cfg.public_base_urls,
            "publicLabels": &cfg.public_labels,
        },
        "readOnly": {
            "bind": &cfg.bind,
            "enabled": cfg.enabled,
            "allowPublicAccessCode": cfg.allow_public_access_code,
            "upstream": app.upstream.origin,
            "publicBaseUrl": cfg.public_base_url,
            "logLevel": cfg.log_level,
            "tunnelScript": cfg.tunnel_script,
            "tunnelPwsh": cfg.tunnel_pwsh,
            "tunnels": &cfg.tunnels,
            "keepAwake": effective_keep_awake,
        },
        "accessCode": access_code,
        "preservedUnknownKeys": preserved,
        "upstreamSource": app.upstream_source,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::random_b64url;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dsh-remote-store-{}-{}-{}",
            tag,
            std::process::id(),
            random_b64url(4)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_doc(dir: &Path, text: &str) -> PathBuf {
        let path = dir.join(CONFIG_FILE_NAME);
        fs::write(&path, text).unwrap();
        path
    }

    fn valid_doc(port: u16, ttl: u32) -> String {
        serde_json::to_string(&json!({
            "version": 1,
            "updatedAt": "2020-01-01T00:00:00.000Z",
            "config": {
                "enabled": true,
                "port": port,
                "bind": ["auto"],
                "accessCodeEnabled": true,
                "accessCode": "123456",
                "pairTtlMinutes": ttl,
                "deviceMaxAgeDays": 30,
                "logLevel": "info",
                "upstream": "",
                "publicBaseUrl": "",
                "publicBaseUrls": [],
                "allowPublicAccessCode": false,
                "tunnelScript": "",
                "tunnelPwsh": "",
                "tunnels": [],
                "publicLabels": {},
                "keepAwake": false
            }
        }))
        .unwrap()
    }

    #[test]
    fn revision_is_prefixed_sha256_hex_of_raw_bytes() {
        assert_eq!(
            revision_of(b"abc"),
            "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn bom_is_tolerated_on_read_and_dropped_only_on_write() {
        let dir = temp_dir("bom");
        let raw = format!(
            "\u{feff}{}",
            serde_json::to_string(&json!({
                "version": 1,
                "config": { "port": 18765, "accessCode": "123456", "note": {"keep": [1, 2]} }
            }))
            .unwrap()
        );
        let path = write_doc(&dir, &raw);
        let disk = read_disk(&path);
        let doc = match disk.kind {
            DiskKind::Valid(doc) => doc,
            other => panic!("expected valid BOM doc, got {other:?}"),
        };
        assert!(doc.had_bom);
        assert_eq!(doc.config.port, 18765);
        assert_eq!(doc.revision, revision_of(raw.as_bytes()));
        assert_eq!(preserved_unknown_keys(&doc), vec!["config.note".to_string()]);

        // Reading/startup with no auto changes never rewrites the BOM file.
        let ov = dir.join("remote-control-keep-awake.json");
        let started = load_startup_config(&path, &ov, true);
        assert!(!started.invalid_mode);
        assert_eq!(started.active_revision, revision_of(raw.as_bytes()));
        assert_eq!(fs::read(&path).unwrap(), raw.as_bytes());

        // A real write emits UTF-8 without BOM; the backup keeps the original.
        let res = commit_patch(
            &path,
            DocBase::Existing(doc),
            &[("pairTtlMinutes".to_string(), json!(45))],
           )
        .unwrap();
        assert!(res.changed);
        let new_raw = fs::read(&path).unwrap();
        assert!(!new_raw.starts_with(&[0xEF, 0xBB, 0xBF]));
        let reparsed = parse_doc_bytes(new_raw).unwrap();
        assert!(!reparsed.had_bom);
        assert_eq!(reparsed.config.pair_ttl_minutes, 45);
        let backup = res.backup_path.unwrap();
        assert_eq!(fs::read(&backup).unwrap(), raw.as_bytes());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn invalid_document_is_never_overwritten_and_enters_safe_mode() {
        let dir = temp_dir("invalid");
        let raw = "{\n  \"config\": {\n    \"port\": 18765,\n  }\n}\n";
        let path = write_doc(&dir, raw);
        let ov = dir.join("remote-control-keep-awake.json");
        fs::write(&ov, "{\"enabled\":true}").unwrap();

        let disk = read_disk(&path);
        match &disk.kind {
            DiskKind::Invalid(pe) => {
                assert!(pe.line >= 4, "line = {}", pe.line);
                assert!(pe.column >= 1);
                assert!(!pe.message.contains("18765"));
            }
            other => panic!("expected invalid, got {other:?}"),
        }
        let started = load_startup_config(&path, &ov, true);
        assert!(started.invalid_mode);
        assert!(started.parse_error.is_some());
        assert!(started.config.access_code.is_empty(), "safe mode must not generate an access code");
        assert!(!started.config.keep_awake, "safe mode must not adopt the override");
        assert!(!started.keep_awake_override_active);
        assert_eq!(fs::read(&path).unwrap(), raw.as_bytes(), "invalid file must stay byte-identical");
        let copy = started.corrupt_copy.expect("corrupt copy");
        assert_eq!(fs::read(&copy).unwrap(), raw.as_bytes());
        let name = copy.file_name().unwrap().to_string_lossy().to_string();
        assert!(name.starts_with("remote-control-config.corrupt-"));
        assert!(name.ends_with(".json"));
        assert!(list_backups(&path).is_empty());

        // Writes are refused and never fall back to an override for bad JSON.
        assert!(persist_keep_awake_standalone(&path, &ov, true).is_err());
        assert_eq!(fs::read(&path).unwrap(), raw.as_bytes());
        assert!(!ov.exists() || fs::read_to_string(&ov).unwrap().contains("true"));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn structural_errors_and_alias_conflicts_are_invalid_without_leaking_values() {
        let dir = temp_dir("invalid-shapes");
        let ov = dir.join("remote-control-keep-awake.json");
        let path = write_doc(&dir, "[1, 2, 3]");
        assert!(matches!(read_disk(&path).kind, DiskKind::Invalid(_)));
        fs::write(&path, r#"{"version":1,"config":"nope"}"#).unwrap();
        assert!(matches!(read_disk(&path).kind, DiskKind::Invalid(_)));
        fs::write(
            &path,
            r#"{"version":1,"config":{"accessCode":123456789,"port":18765}}"#,
        )
        .unwrap();
        let started = load_startup_config(&path, &ov, true);
        assert!(started.invalid_mode);
        let pe = started.parse_error.unwrap();
        assert!(!pe.message.contains("123456789"), "type errors must not echo the value");
        assert!(!pe.message.contains("18765"));

        // Same alias value is tolerated; conflicting alias values are invalid.
        fs::write(
            &path,
            r#"{"version":1,"config":{"hkTunnelScript":"C:\\a.ps1","tunnelScript":"C:\\a.ps1"}}"#,
        )
        .unwrap();
        let doc = match read_disk(&path).kind {
            DiskKind::Valid(doc) => doc,
            other => panic!("same-value alias must be valid, got {other:?}"),
        };
        assert!(doc.had_alias);
        assert_eq!(doc.config.tunnel_script, "C:\\a.ps1");
        fs::write(
            &path,
            r#"{"version":1,"config":{"hkTunnelScript":"C:\\a.ps1","tunnelScript":"C:\\b.ps1"}}"#,
        )
        .unwrap();
        match read_disk(&path).kind {
            DiskKind::Invalid(pe) => assert!(pe.message.contains("hkTunnelScript")),
            other => panic!("conflicting aliases must be invalid, got {other:?}"),
        }
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn unknown_keys_survive_patch_roundtrip_and_same_value_is_noop() {
        let dir = temp_dir("unknown");
        let raw = serde_json::to_string(&json!({
            "version": 0,
            "updatedAt": "2020-01-01T00:00:00.000Z",
            "customTop": {"keepMe": true},
            "config": {
                "port": 18765,
                "accessCode": "123456",
                "customNote": "keep me",
                "customObj": {"a": [1, 2, 3]},
                "keepAwake": false
            }
        }))
        .unwrap();
        let path = write_doc(&dir, &raw);
        let doc = match read_disk(&path).kind {
            DiskKind::Valid(d) => d,
            other => panic!("expected valid, got {other:?}"),
        };
        assert_eq!(
            preserved_unknown_keys(&doc),
            vec![
                "config.customNote".to_string(),
                "config.customObj".to_string(),
                "top.customTop".to_string()
            ]
        );
        let res = commit_patch(
            &path,
            DocBase::Existing(doc),
            &[("pairTtlMinutes".to_string(), json!(45))],
               )
        .unwrap();
        assert!(res.changed);
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["version"], 1);
        assert!(saved["updatedAt"].is_string());
        assert_eq!(saved["customTop"]["keepMe"], true);
        assert_eq!(saved["config"]["customNote"], "keep me");
        assert_eq!(saved["config"]["customObj"]["a"], json!([1, 2, 3]));
        assert_eq!(saved["config"]["port"], 18765);
        assert_eq!(saved["config"]["pairTtlMinutes"], 45);
        // Round-trip: the written bytes re-parse to exactly the returned config.
        let reparsed = parse_doc_bytes(fs::read(&path).unwrap()).unwrap();
        assert_eq!(reparsed.config, res.config);
        assert_eq!(res.revision, revision_of(&fs::read(&path).unwrap()));

        // Same value again: byte-idempotent no-op, no new backup.
        let backups_before = list_backups(&path).len();
        let bytes_before = fs::read(&path).unwrap();
        let again = match read_disk(&path).kind {
            DiskKind::Valid(d) => d,
            other => panic!("expected valid, got {other:?}"),
        };
        let noop = commit_patch(
            &path,
            DocBase::Existing(again),
            &[("pairTtlMinutes".to_string(), json!(45))],
        )
        .unwrap();
        assert!(!noop.changed);
        assert_eq!(fs::read(&path).unwrap(), bytes_before);
        assert_eq!(list_backups(&path).len(), backups_before);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn flat_document_wraps_original_disk_keys_and_normalizes_aliases() {
        let dir = temp_dir("flat");
        let raw = serde_json::to_string(&json!({
            "version": 1,
            "port": 19000,
            "accessCode": "654321",
            "bind": [" auto "],
            "hkTunnelScript": "C:\\old\\start-tunnel.ps1",
            "hkTunnelPwsh": "pwsh.exe",
            "customFlat": {"x": 1}
        }))
        .unwrap();
        let path = write_doc(&dir, &raw);
        let doc = match read_disk(&path).kind {
            DiskKind::Valid(d) => d,
            other => panic!("expected valid, got {other:?}"),
        };
        assert!(!doc.nested);
        assert_eq!(doc.config.tunnel_script, "C:\\old\\start-tunnel.ps1");
        assert_eq!(doc.config.tunnel_pwsh, "pwsh.exe");
        assert_eq!(preserved_unknown_keys(&doc), vec!["config.customFlat".to_string()]);
        let res = commit_patch(
            &path,
            DocBase::Existing(doc),
            &[("pairTtlMinutes".to_string(), json!(45))],
        )
        .unwrap();
        assert!(res.changed);
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert!(saved.get("port").is_none());
        assert!(saved.get("hkTunnelScript").is_none());
        assert!(saved.get("customFlat").is_none());
        let cfg = saved["config"].as_object().unwrap();
        assert_eq!(cfg["port"], 19000);
        assert_eq!(cfg["accessCode"], "654321");
        // Untouched disk values stay as originally written; patched fields
        // are written normalized, and reading always normalizes.
        assert_eq!(cfg["bind"], json!([" auto "]));
        assert_eq!(res.config.bind, vec!["auto".to_string()]);
        assert_eq!(cfg["tunnelScript"], "C:\\old\\start-tunnel.ps1");
        assert_eq!(cfg["tunnelPwsh"], "pwsh.exe");
        assert!(cfg.get("hkTunnelScript").is_none());
        assert!(cfg.get("hkTunnelPwsh").is_none());
        assert_eq!(cfg["customFlat"], json!({"x": 1}));
        // Flat wrapping uses only original disk keys: absent defaults (such as
        // upstream) are not injected from memory or the environment.
        assert!(cfg.get("upstream").is_none());
        assert_eq!(cfg["pairTtlMinutes"], 45);
        let backup = res.backup_path.unwrap();
        assert_eq!(fs::read(&backup).unwrap(), raw.as_bytes());

        // Duplicate same-value alias: canonical wins and alias is dropped.
        fs::write(
            &path,
            r#"{"version":1,"config":{"hkTunnelPwsh":"pwsh.exe","tunnelPwsh":"pwsh.exe","accessCode":"123456"}}"#,
        )
        .unwrap();
        let doc = match read_disk(&path).kind {
            DiskKind::Valid(d) => d,
            other => panic!("expected valid, got {other:?}"),
        };
        commit_patch(
            &path,
            DocBase::Existing(doc),
            &[("pairTtlMinutes".to_string(), json!(45))],
        )
        .unwrap();
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert!(saved["config"].get("hkTunnelPwsh").is_none());
        assert_eq!(saved["config"]["tunnelPwsh"], "pwsh.exe");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn backups_keep_the_five_newest() {
        let dir = temp_dir("backups");
        let path = write_doc(&dir, &valid_doc(18765, 10));
        let mut backup_paths: Vec<PathBuf> = Vec::new();
        for i in 1..=8u32 {
            let doc = match read_disk(&path).kind {
                DiskKind::Valid(d) => d,
                other => panic!("expected valid, got {other:?}"),
            };
            let res = commit_patch(
                &path,
                DocBase::Existing(doc),
                &[("pairTtlMinutes".to_string(), json!(10 + i))],
            )
            .unwrap();
            backup_paths.push(res.backup_path.unwrap());
        }
        let remaining = list_backups(&path);
        assert_eq!(remaining.len(), MAX_BACKUPS);
        assert_eq!(remaining.last().unwrap(), backup_paths.last().unwrap());
        assert!(!backup_paths[0].exists(), "oldest backup must be pruned");
        assert!(!backup_paths[2].exists());
        assert!(backup_paths[3].exists());
        let newest: Value = serde_json::from_slice(&fs::read(remaining.last().unwrap()).unwrap()).unwrap();
        assert_eq!(newest["config"]["pairTtlMinutes"], 17);
        let current: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(current["config"]["pairTtlMinutes"], 18);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn missing_base_rebuilds_document_without_backup() {
        let dir = temp_dir("missing");
        let path = dir.join(CONFIG_FILE_NAME);
        let active_raw = serde_json::to_vec(&json!({
            "version": 1,
            "config": {
                "port": 18765,
                "accessCode": "123456",
                "customNote": "keep me"
            }
        }))
        .unwrap();
        assert!(!path.exists());
        let res = commit_patch(
            &path,
            DocBase::Missing(active_raw),
            &[("port".to_string(), json!(19001))],
        )
        .unwrap();
        assert!(res.changed);
        assert!(path.exists());
        assert!(res.backup_path.is_none());
        assert!(list_backups(&path).is_empty());
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["config"]["port"], 19001);
        assert_eq!(saved["config"]["customNote"], "keep me");
        assert_eq!(saved["config"]["accessCode"], "123456");
        assert_eq!(res.config.port, 19001);
        assert_eq!(res.revision, revision_of(&fs::read(&path).unwrap()));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn startup_missing_creates_file_with_empty_upstream() {
        let dir = temp_dir("startup-missing");
        let path = dir.join(CONFIG_FILE_NAME);
        let ov = dir.join("remote-control-keep-awake.json");
        let started = load_startup_config(&path, &ov, true);
        assert!(!started.invalid_mode);
        assert!(path.exists());
        assert!(started.config.upstream.is_empty());
        assert!(is_digits6(&started.config.access_code));
        assert_eq!(started.active_revision, revision_of(&fs::read(&path).unwrap()));
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["version"], 1);
        assert_eq!(saved["config"]["upstream"], "");
        assert_eq!(saved["config"]["accessCode"], started.config.access_code);
        assert!(saved["updatedAt"].is_string());
        assert_eq!(saved["config"]["port"], 18765);
        assert!(list_backups(&path).is_empty());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn startup_generates_empty_access_code_without_touching_upstream() {
        let dir = temp_dir("startup-code");
        let raw = r#"{"version":1,"config":{"port":18765,"accessCodeEnabled":true,"accessCode":"","customNote":1}}"#;
        let path = write_doc(&dir, raw);
        let ov = dir.join("remote-control-keep-awake.json");
        let started = load_startup_config(&path, &ov, true);
        assert!(!started.invalid_mode);
        assert!(is_digits6(&started.config.access_code), "missing code is generated");
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["config"]["accessCode"], started.config.access_code);
        assert!(saved["config"].get("upstream").is_none(), "upstream must not be introduced");
        assert_eq!(saved["config"]["customNote"], 1);
        let backup = list_backups(&path).pop().unwrap();
        assert_eq!(fs::read(&backup).unwrap(), raw.as_bytes());
        assert_eq!(started.active_revision, revision_of(&fs::read(&path).unwrap()));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn startup_readonly_keeps_override_and_writable_adopts_it() {
        let dir = temp_dir("startup-override");
        let raw = valid_doc(18765, 30);
        let path = write_doc(&dir, &raw);
        let ov = dir.join("remote-control-keep-awake.json");
        fs::write(&ov, "{\"enabled\":true}").unwrap();

        // Read-only home: override stays the effective keepAwake, no writes.
        let ro = load_startup_config(&path, &ov, false);
        assert!(ro.config.keep_awake);
        assert!(ro.keep_awake_override_active);
        assert_eq!(fs::read(&path).unwrap(), raw.as_bytes());
        assert_eq!(crate::config::read_keep_awake_override(&ov), Some(true));
        assert!(list_backups(&path).is_empty());

        // Writable: one transaction adopts it and removes the override.
        let rw = load_startup_config(&path, &ov, true);
        assert!(rw.config.keep_awake);
        assert!(!rw.keep_awake_override_active);
        assert!(!ov.exists());
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["config"]["keepAwake"], true);
        assert_eq!(saved["config"]["port"], 18765);
        assert!(!list_backups(&path).is_empty());
        assert_eq!(rw.active_revision, revision_of(&fs::read(&path).unwrap()));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn port_zero_is_not_rewritten_by_startup_and_pending_fields_are_normalized() {
        let dir = temp_dir("port-zero");
        let raw = r#"{"version":1,"config":{"port":0,"accessCode":"123456","bind":[" auto "],"publicBaseUrls":["https://x.test/path"],"publicLabels":{"*.Example.COM.":"Label"},"pairTtlMinutes":30,"keepAwake":false}}"#;
        let path = write_doc(&dir, raw);
        let ov = dir.join("remote-control-keep-awake.json");
        let started = load_startup_config(&path, &ov, true);
        assert!(!started.invalid_mode);
        assert_eq!(started.config.port, 0, "requested port must not be rewritten");
        assert_eq!(fs::read(&path).unwrap(), raw.as_bytes());
        assert!(list_backups(&path).is_empty());

        let doc = match read_disk(&path).kind {
            DiskKind::Valid(d) => d,
            other => panic!("expected valid, got {other:?}"),
        };
        // A legal old file with un-normalized spellings is already in sync.
        let active = doc.config.clone();
        assert!(pending_fields(&doc.config, &active, false).is_empty());
        assert_eq!(lan_access(&doc.config), "auto");

        // Any single live or restart field difference is reported.
        let mut live_changed = active.clone();
        live_changed.pair_ttl_minutes = 60;
        assert_eq!(pending_fields(&doc.config, &live_changed, false), vec!["pairTtlMinutes"]);
        let mut restart_changed = active.clone();
        restart_changed.port = 19000;
        assert_eq!(pending_fields(&doc.config, &restart_changed, false), vec!["port"]);
        assert_eq!(restart_field_diff(&active, &restart_changed), vec!["port"]);

        // keepAwake is excluded while a read-only override is effective.
        let mut override_changed = active.clone();
        override_changed.keep_awake = !active.keep_awake;
        assert_eq!(pending_fields(&doc.config, &override_changed, false), vec!["keepAwake"]);
        assert!(pending_fields(&doc.config, &override_changed, true).is_empty());

        // persisted upstream values compare directly (env fallback never enters).
        let mut upstream_changed = active.clone();
        upstream_changed.upstream = "http://127.0.0.1:9".to_string();
        assert_eq!(pending_fields(&doc.config, &upstream_changed, false), vec!["upstream"]);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn canonicalize_for_apply_migrates_flat_doc_only_once() {
        let dir = temp_dir("apply-flat");
        let raw = r#"{"version":1,"port":19000,"accessCode":"123456","hkTunnelScript":"C:\\a.ps1","customFlat":7,"pairTtlMinutes":40}"#;
        let path = write_doc(&dir, raw);
        let doc = match read_disk(&path).kind {
            DiskKind::Valid(d) => d,
            other => panic!("expected valid, got {other:?}"),
        };
        let res = canonicalize_for_apply(&path, &doc).unwrap().expect("flat doc is migrated");
        assert!(res.changed);
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert!(saved.get("port").is_none());
        assert_eq!(saved["config"]["port"], 19000);
        assert_eq!(saved["config"]["tunnelScript"], "C:\\a.ps1");
        assert_eq!(saved["config"]["customFlat"], 7);
        assert_eq!(saved["config"]["pairTtlMinutes"], 40);
        let backup = res.backup_path.unwrap();
        assert_eq!(fs::read(&backup).unwrap(), raw.as_bytes());

        let doc2 = match read_disk(&path).kind {
            DiskKind::Valid(d) => d,
            other => panic!("expected valid, got {other:?}"),
        };
        assert!(canonicalize_for_apply(&path, &doc2).unwrap().is_none(), "second run is a no-op");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn write_atomic_replaces_cleans_up_and_fails_safely() {
        let dir = temp_dir("atomic");
        let path = dir.join("file.json");
        crate::config::write_atomic_bytes(&path, b"one").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"one");
        crate::config::write_atomic_bytes(&path, b"two").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"two");
        let leftovers: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.contains(".tmp-"))
            .collect();
        assert!(leftovers.is_empty(), "temp files left behind: {leftovers:?}");

        // A target that cannot be replaced must fail without leaving temp files
        // or touching the existing directory.
        let dir_target = dir.join("as-dir");
        fs::create_dir(&dir_target).unwrap();
        assert!(crate::config::write_atomic_bytes(&dir_target, b"x").is_err());
        assert!(dir_target.is_dir());
        let leftovers: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.contains(".tmp-"))
            .collect();
        assert!(leftovers.is_empty(), "temp files left behind: {leftovers:?}");
        fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn unix_writes_are_mode_0600() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("mode");
        let path = dir.join("file.json");
        crate::config::write_atomic_bytes(&path, b"secret").unwrap();
        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn keep_awake_falls_back_to_override_and_refuses_bad_files() {
        let dir = temp_dir("keep-awake");
        let path = write_doc(&dir, &valid_doc(18765, 30));
        let ov = dir.join("remote-control-keep-awake.json");
        let before = fs::read(&path).unwrap();
        persist_keep_awake_with_failing_commit(&path, &ov, true).unwrap();
        assert_eq!(fs::read(&path).unwrap(), before, "failed write must not touch the file");
        assert_eq!(crate::config::read_keep_awake_override(&ov), Some(true));

        // A later successful toggle writes the config and clears the override.
        persist_keep_awake_standalone(&path, &ov, true).unwrap();
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["config"]["keepAwake"], true);
        assert_eq!(crate::config::read_keep_awake_override(&ov), None);

        // Corrupt/missing configs refuse without writing an override.
        let corrupt = "{ \"config\": { \"keepAwake\": false, } }";
        fs::write(&path, corrupt).unwrap();
        assert!(persist_keep_awake_standalone(&path, &ov, true).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), corrupt);
        assert!(!ov.exists());
        assert!(persist_keep_awake_standalone(&dir.join("missing.json"), &ov, true).is_err());
        assert!(!ov.exists());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn field_derivations_lan_access_labels_and_digits() {
        let cfg = |bind: &[&str]| Config {
            bind: bind.iter().map(|s| s.to_string()).collect(),
            ..Config::default()
        };
        assert_eq!(lan_access(&cfg(&["auto"])), "auto");
        assert_eq!(lan_access(&cfg(&["127.0.0.1"])), "loopback");
        assert_eq!(lan_access(&cfg(&["::1"])), "loopback");
        assert_eq!(lan_access(&cfg(&["0.0.0.0"])), "custom");
        assert_eq!(lan_access(&cfg(&["127.0.0.1", "::1"])), "loopback");
        assert_eq!(lan_access(&cfg(&["auto", "127.0.0.1"])), "custom");
        assert_eq!(lan_access(&cfg(&["192.168.1.10"])), "custom");
        assert!(is_digits6("012345"));
        assert!(!is_digits6("12345"));
        assert!(!is_digits6("12345a"));
        assert!(!is_digits6("１２３４５６"));
        let meta = access_meta(&Config { access_code: "123456".into(), ..Config::default() });
        assert_eq!(meta["configured"], true);
        assert_eq!(meta["length"], 6);
        assert_eq!(meta["format"], "digits6");
        let custom = access_meta(&Config { access_code: "abc".into(), ..Config::default() });
        assert_eq!(custom["format"], "custom");
        assert_eq!(custom["length"], 3);
        let empty = access_meta(&Config::default());
        assert_eq!(empty["configured"], false);
        assert_eq!(empty["length"], 0);
    }

    #[test]
    fn semantic_validation_rejects_bad_upstream_and_bind() {
        let mut cfg = Config::default().normalize();
        cfg.upstream = "https://bad.example".to_string();
        assert_eq!(validate_effective(&cfg).unwrap_err().field, "upstream");
        cfg.upstream = "http://127.0.0.1:5433".to_string();
        assert!(validate_effective(&cfg).is_ok());
        cfg.upstream = "not a url".to_string();
        assert_eq!(validate_effective(&cfg).unwrap_err().field, "upstream");

        let mut cfg = Config::default().normalize();
        cfg.bind = vec!["bad.host".to_string()];
        assert_eq!(validate_effective(&cfg).unwrap_err().field, "bind");
        cfg.bind = vec!["127.0.0.1".into(), "::1".into(), "0.0.0.0".into(), "auto".into()];
        assert!(validate_effective(&cfg).is_ok());
        cfg.bind = (0..17).map(|_| "auto".to_string()).collect();
        assert_eq!(validate_effective(&cfg).unwrap_err().field, "bind");
        cfg.bind = vec![];
        assert_eq!(validate_effective(&cfg).unwrap_err().field, "bind");

        // Transaction validation refuses to write while an invalid field is on disk.
        let dir = temp_dir("semantic");
        let ov = dir.join("remote-control-keep-awake.json");
        let raw = serde_json::to_string(&json!({
            "version": 1,
            "config": {"port": 18765, "accessCode": "123456", "upstream": "https://bad.example"}
        }))
        .unwrap();
        let path = write_doc(&dir, &raw);
        let doc = match read_disk(&path).kind {
            DiskKind::Valid(d) => d,
            other => panic!("{other:?}"),
        };
        let err = commit_patch(&path, DocBase::Existing(doc), &[("pairTtlMinutes".to_string(), json!(45))]).unwrap_err();
        assert!(matches!(err, StoreError::Semantic(ref e) if e.field == "upstream"), "{err:?}");
        assert_eq!(fs::read(&path).unwrap(), raw.as_bytes());
        assert!(list_backups(&path).is_empty());
        assert!(persist_keep_awake_standalone(&path, &ov, true).is_err());
        assert_eq!(fs::read(&path).unwrap(), raw.as_bytes());
        assert!(!ov.exists());

        fs::write(&path, r#"{"version":1,"config":{"bind":["bad.host"],"accessCode":"123456"}}"#).unwrap();
        let doc = match read_disk(&path).kind {
            DiskKind::Valid(d) => d,
            other => panic!("{other:?}"),
        };
        let err = commit_patch(&path, DocBase::Existing(doc), &[("pairTtlMinutes".to_string(), json!(45))]).unwrap_err();
        assert!(matches!(err, StoreError::Semantic(ref e) if e.field == "bind"), "{err:?}");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn commit_patch_cas_rejects_external_changes_and_missing_clobber() {
        let dir = temp_dir("cas");
        let path = write_doc(&dir, &valid_doc(18765, 30));
        let doc = match read_disk(&path).kind {
            DiskKind::Valid(d) => d,
            other => panic!("{other:?}"),
        };
        let external = valid_doc(18765, 77);
        fs::write(&path, &external).unwrap();
        let err = commit_patch(&path, DocBase::Existing(doc), &[("pairTtlMinutes".to_string(), json!(45))]).unwrap_err();
        assert!(matches!(err, StoreError::Conflict { .. }), "{err:?}");
        assert_eq!(fs::read(&path).unwrap(), external.as_bytes());
        assert!(list_backups(&path).is_empty(), "CAS happens before any backup");

        // Missing rebuild uses create_new: a concurrently recreated file wins.
        let rebuilt_path = dir.join("rebuilt.json");
        let active_raw =
            serde_json::to_vec(&json!({"version": 1, "config": {"port": 18765, "accessCode": "123456"}})).unwrap();
        let external_missing = br#"{"version":1,"config":{"port":20000,"accessCode":"999999"}}"#.to_vec();
        fs::write(&rebuilt_path, &external_missing).unwrap();
        let err =
            commit_patch(&rebuilt_path, DocBase::Missing(active_raw), &[("port".to_string(), json!(19001))]).unwrap_err();
        match err {
            StoreError::Conflict { revision } => assert_eq!(revision, revision_of(&external_missing)),
            other => panic!("expected conflict, got {other:?}"),
        }
        assert_eq!(fs::read(&rebuilt_path).unwrap(), external_missing);
        let err = write_new_document(&rebuilt_path, &Config::default().normalize()).unwrap_err();
        assert!(matches!(err, StoreError::Conflict { .. }), "{err:?}");
        assert_eq!(fs::read(&rebuilt_path).unwrap(), external_missing);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn startup_readonly_empty_access_code_stays_empty_and_writable_generates() {
        let dir = temp_dir("startup-ro-code");
        let raw = r#"{"version":1,"config":{"port":18765,"accessCodeEnabled":true,"accessCode":"","customNote":1}}"#;
        let path = write_doc(&dir, raw);
        let ov = dir.join("remote-control-keep-awake.json");
        let ro = load_startup_config(&path, &ov, false);
        assert!(!ro.invalid_mode);
        assert_eq!(ro.config.access_code, "", "read-only home must not invent an in-memory code");
        assert!(ro.config.access_code_enabled);
        assert_eq!(fs::read(&path).unwrap(), raw.as_bytes());
        assert!(list_backups(&path).is_empty());
        assert!(ro.warnings.iter().any(|w| w.contains("access-code-unavailable")));
        let doc = match read_disk(&path).kind {
            DiskKind::Valid(d) => d,
            other => panic!("{other:?}"),
        };
        assert!(
            pending_fields(&doc.config, &ro.config, false).is_empty(),
            "empty code must not show up as permanent external-change"
        );

        let rw = load_startup_config(&path, &ov, true);
        assert!(is_digits6(&rw.config.access_code), "writable home generates and persists a code");
        let saved: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["config"]["accessCode"], rw.config.access_code);
        assert_eq!(saved["config"]["customNote"], 1);
        let backup = list_backups(&path).pop().unwrap();
        assert_eq!(fs::read(&backup).unwrap(), raw.as_bytes());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn effective_config_path_seeds_writable_data_dir_from_valid_home() {
        let root = temp_dir("cfg-seed");
        let home = root.join("home");
        let data = root.join("data");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&data).unwrap();
        let raw = valid_doc(18888, 45);
        let home_config = write_doc(&home, &raw);
        let data_config = data.join(CONFIG_FILE_NAME);

        let picked = resolve_effective_config_path(&home, &data);

        assert_eq!(picked, data_config);
        assert_eq!(fs::read(&picked).unwrap(), raw.as_bytes());
        assert_eq!(fs::read(&home_config).unwrap(), raw.as_bytes(), "home seed must not be modified");
        assert!(probe_writable(&picked));

        // The migrated copy is a normal writable startup config: a prior
        // read-only keepAwake override is adopted and then removed.
        let override_path = data.join(crate::config::KEEP_AWAKE_OVERRIDE_FILE);
        crate::config::write_keep_awake_override(&override_path, true).unwrap();
        let startup = load_startup_config(&picked, &override_path, probe_writable(&picked));
        assert!(startup.config.keep_awake);
        assert!(!startup.keep_awake_override_active);
        assert!(!override_path.exists());
        assert!(startup.warnings.is_empty(), "{:?}", startup.warnings);
        let saved: Value = serde_json::from_slice(&fs::read(&picked).unwrap()).unwrap();
        assert_eq!(saved["config"]["keepAwake"], true);
        assert_eq!(saved["config"]["accessCode"], "123456");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn effective_config_path_prefers_existing_data_copy_and_leaves_home_alone() {
        let root = temp_dir("cfg-keep-data");
        let home = root.join("home");
        let data = root.join("data");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&data).unwrap();
        let home_raw = valid_doc(18888, 45);
        let data_raw = valid_doc(19999, 60);
        write_doc(&home, &home_raw);
        let data_config = write_doc(&data, &data_raw);

        let picked = resolve_effective_config_path(&home, &data);

        assert_eq!(picked, data_config);
        assert_eq!(fs::read(&data_config).unwrap(), data_raw.as_bytes());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn effective_config_path_does_not_seed_invalid_or_missing_home() {
        let root = temp_dir("cfg-no-seed");
        let home = root.join("home");
        let data = root.join("data");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&data).unwrap();
        let home_config = write_doc(&home, "{ not json");

        let picked = resolve_effective_config_path(&home, &data);
        assert_eq!(picked, home_config, "invalid home config stays the effective path");
        assert!(!data.join(CONFIG_FILE_NAME).exists());

        fs::remove_file(&home_config).unwrap();
        let picked = resolve_effective_config_path(&home, &data);
        assert_eq!(picked, data.join(CONFIG_FILE_NAME));
        assert!(!picked.exists(), "missing config is created by startup in the data dir");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn effective_config_path_uses_home_when_data_dir_is_home() {
        let root = temp_dir("cfg-same-home");
        let home = root.join("home");
        fs::create_dir_all(&home).unwrap();
        let raw = valid_doc(18765, 30);
        let home_config = write_doc(&home, &raw);

        assert_eq!(resolve_effective_config_path(&home, &home), home_config);
        assert_eq!(fs::read(&home_config).unwrap(), raw.as_bytes());
        fs::remove_dir_all(&root).ok();
    }
}

// ---------------------------------------------------------------------------
// building & writing documents
// ---------------------------------------------------------------------------

fn root_map_from_doc_root(root: &Value, nested: bool) -> Map<String, Value> {
    let mut out = Map::new();
    let Some(obj) = root.as_object() else {
        out.insert("config".to_string(), Value::Object(Map::new()));
        return out;
    };
    if nested {
        for (k, v) in obj {
            if k != "config" {
                out.insert(k.clone(), v.clone());
            }
        }
        let cfg = obj
            .get("config")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        out.insert("config".to_string(), Value::Object(cfg));
    } else {
        // Flat legacy document: every non-bookkeeping root key is a config
        // field (known or unknown) and moves into `config` untouched.
        let mut cfg = Map::new();
        for (k, v) in obj {
            if k != "version" && k != "updatedAt" && k != "config" {
                cfg.insert(k.clone(), v.clone());
            }
        }
        out.insert("config".to_string(), Value::Object(cfg));
    }
    out
}

struct BuiltDoc {
    bytes: Vec<u8>,
    config: Config,
}

/// Build a canonical nested document from the original disk keys plus
/// `patches` (canonical camelCase keys with already-normalized JSON values).
/// Flat documents are wrapped using only keys present on disk (no in-memory
/// defaults, never the env-derived upstream). Legacy aliases are folded into
/// their canonical key. The result is round-trip validated and unknown keys
/// are proven to survive before anything is written.
fn build_document_from_root(root: &Value, nested: bool, patches: &[(String, Value)]) -> Result<BuiltDoc, StoreError> {
    let before_unknown = unknown_key_values(root, nested);
    let mut root_map = root_map_from_doc_root(root, nested);
    let mut cfg = root_map
        .remove("config")
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    canonicalize_aliases(&mut cfg).map_err(StoreError::Invalid)?;
    for (field, value) in patches {
        cfg.insert(field.clone(), value.clone());
    }
    let mut model: Config = serde_json::from_value(Value::Object(cfg.clone())).map_err(|e| {
        StoreError::Invalid(ParseError {
            line: 1,
            column: 1,
            message: clean_json_error(&e),
        })
    })?;
    model = model.normalize();
    validate_effective(&model).map_err(StoreError::Semantic)?;
    root_map.insert("version".to_string(), json!(1));
    root_map.insert("updatedAt".to_string(), Value::String(iso_now()));
    root_map.insert("config".to_string(), Value::Object(cfg));
    let value = Value::Object(root_map);
    let mut text = serde_json::to_string_pretty(&value).map_err(|e| StoreError::WriteFailed(e.to_string()))?;
    text.push('\n');
    let bytes = text.into_bytes();
    let reparsed = parse_doc_bytes(bytes.clone()).map_err(|pe| {
        StoreError::WriteFailed(format!(
            "round-trip validation failed: {}: {}",
            pe.line, pe.message
        ))
    })?;
    if !reparsed.nested || reparsed.config != model {
        return Err(StoreError::WriteFailed("round-trip validation failed".to_string()));
    }
    let after_unknown = unknown_key_values(&reparsed.root, true);
    if before_unknown != after_unknown {
        return Err(StoreError::WriteFailed(
            "unknown-key preservation check failed".to_string(),
        ));
    }
    Ok(BuiltDoc { bytes, config: model })
}

fn map_io_error(err: std::io::Error) -> StoreError {
    match err.kind() {
        std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::ReadOnlyFilesystem => StoreError::ReadOnly,
        _ => StoreError::WriteFailed(format!("config write failed: {err}")),
    }
}

/// First-creation document: `{version:1, updatedAt, config:{...full defaults...}}`
/// with `upstream: ""` even if `DSH_REMOTE_UPSTREAM` is set.
pub fn first_document_bytes(config: &Config) -> Vec<u8> {
    let value = json!({
        "version": 1,
        "updatedAt": iso_now(),
        "config": serde_json::to_value(config).unwrap_or_else(|_| json!({})),
    });
    let mut text = serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".to_string());
    text.push('\n');
    text.into_bytes()
}

/// Atomically create a file that must not exist yet (create_new). Closes the
/// missing-file rebuild TOCTOU: an externally created file is never clobbered.
fn create_new_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    #[cfg(not(windows))]
    if let Ok(dir) = fs::File::open(parent) {
        let _ = dir.sync_all();
    }
    Ok(())
}

fn map_create_error(path: &Path, err: std::io::Error) -> StoreError {
    if err.kind() == std::io::ErrorKind::AlreadyExists {
        StoreError::Conflict {
            revision: read_disk(path).revision(),
        }
    } else {
        map_io_error(err)
    }
}

/// Create a brand new config file (no previous file, so no backup).
pub fn write_new_document(path: &Path, config: &Config) -> Result<CommitResult, StoreError> {
    let bytes = first_document_bytes(config);
    create_new_file(path, &bytes).map_err(|err| map_create_error(path, err))?;
    let readback = fs::read(path).map_err(map_io_error)?;
    if readback != bytes {
        return Err(StoreError::WriteFailed("read-back verification failed".to_string()));
    }
    let parsed = parse_doc_bytes(readback.clone()).map_err(StoreError::Invalid)?;
    Ok(CommitResult {
        changed: true,
        revision: revision_of(&readback),
        raw_bytes: readback,
        config: parsed.config,
        backup_path: None,
    })
}

fn restore_original(path: &Path, old_raw: &[u8]) {
    let _ = crate::config::write_atomic_bytes(path, old_raw);
}

/// Backup + atomic replace + read-back verify. Before touching anything the
/// current disk bytes are compared with `old_raw`; if an external writer
/// changed the file since it was read, the transaction aborts with
/// `StoreError::Conflict` and the newer disk content is left untouched.
fn write_verified_with_backup(
    path: &Path,
    old_raw: &[u8],
    new_bytes: &[u8],
    new_config: Config,
) -> Result<CommitResult, StoreError> {
    match fs::read(path) {
        Ok(current) if current == old_raw => {}
        Ok(_) => {
            return Err(StoreError::Conflict {
                revision: read_disk(path).revision(),
            })
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(StoreError::Conflict {
                revision: "missing".to_string(),
            })
        }
        Err(err) => return Err(map_io_error(err)),
    }
    let backup_path = Some(write_backup(path, old_raw).map_err(map_io_error)?);
    if let Err(err) = crate::config::write_atomic_bytes(path, new_bytes) {
        // The remove+rename fallback may have removed the target before
        // failing; put the original bytes back from the backup.
        if fs::read(path).map(|current| current != old_raw).unwrap_or(true) {
            restore_original(path, old_raw);
        }
        return Err(map_io_error(err));
    }
    let readback = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(err) => {
            restore_original(path, old_raw);
            return Err(map_io_error(err));
        }
    };
    if readback != new_bytes {
        restore_original(path, old_raw);
        return Err(StoreError::WriteFailed("read-back verification failed".to_string()));
    }
    prune_backups(path);
    Ok(CommitResult {
        changed: true,
        revision: revision_of(&readback),
        raw_bytes: readback,
        config: new_config,
        backup_path,
    })
}

/// Apply a field-level patch to the document and persist it. A patch that
/// produces no semantic change is a byte-idempotent no-op. A missing base
/// rebuilds the file from `active_raw_bytes` without a backup, using atomic
/// create-new so a concurrently recreated file is never overwritten.
pub fn commit_patch(path: &Path, base: DocBase, patches: &[(String, Value)]) -> Result<CommitResult, StoreError> {
    let existed = matches!(base, DocBase::Existing(_));
    let base_doc = match &base {
        DocBase::Existing(doc) => doc.clone(),
        DocBase::Missing(raw) => parse_doc_bytes(raw.clone()).map_err(StoreError::Invalid)?,
    };
    let built = build_document_from_root(&base_doc.root, base_doc.nested, patches)?;
    if existed && built.config == base_doc.config {
        return Ok(CommitResult {
            changed: false,
            revision: base_doc.revision,
            raw_bytes: base_doc.raw_bytes,
            config: base_doc.config,
            backup_path: None,
        });
    }
    if existed {
        write_verified_with_backup(path, &base_doc.raw_bytes, &built.bytes, built.config)
    } else {
        create_new_file(path, &built.bytes).map_err(|err| map_create_error(path, err))?;
        let readback = fs::read(path).map_err(map_io_error)?;
        if readback != built.bytes {
            return Err(StoreError::WriteFailed("read-back verification failed".to_string()));
        }
        Ok(CommitResult {
            changed: true,
            revision: revision_of(&readback),
            raw_bytes: readback,
            config: built.config,
            backup_path: None,
        })
    }
}

/// First explicit apply of a legacy flat / aliased / BOM document wraps it
/// into the canonical nested form (backup kept). Returns `None` when the file
/// is already canonical and untouched.
pub fn canonicalize_for_apply(path: &Path, doc: &Doc) -> Result<Option<CommitResult>, StoreError> {
    if doc.nested && !doc.had_alias && !doc.had_bom {
        return Ok(None);
    }
    let built = build_document_from_root(&doc.root, doc.nested, &[])?;
    if built.bytes == doc.raw_bytes {
        return Ok(None);
    }
    write_verified_with_backup(path, &doc.raw_bytes, &built.bytes, built.config).map(Some)
}

// ---------------------------------------------------------------------------
// keep-awake persistence
// ---------------------------------------------------------------------------

fn persist_keep_awake_attempt<F>(
    path: &Path,
    override_path: &Path,
    enabled: bool,
    commit: &mut F,
) -> Result<(), StoreError>
where
    F: FnMut(&Path, Doc, bool) -> Result<CommitResult, StoreError>,
{
    match read_disk(path).kind {
        DiskKind::Missing => Err(StoreError::Missing),
        DiskKind::Invalid(pe) => Err(StoreError::Invalid(pe)),
        DiskKind::Valid(doc) => {
            if doc.config.keep_awake == enabled {
                let _ = fs::remove_file(override_path);
                return Ok(());
            }
            match commit(path, doc, enabled) {
                Ok(_) => {
                    let _ = fs::remove_file(override_path);
                    Ok(())
                }
                Err(StoreError::ReadOnly) | Err(StoreError::WriteFailed(_)) => {
                    crate::config::write_keep_awake_override(override_path, enabled)
                        .map_err(|e| StoreError::WriteFailed(e.to_string()))
                }
                Err(e) => Err(e),
            }
        }
    }
}

pub fn persist_keep_awake_standalone(path: &Path, override_path: &Path, enabled: bool) -> Result<(), StoreError> {
    let mut commit = |path: &Path, doc: Doc, want: bool| {
        commit_patch(
            path,
            DocBase::Existing(doc),
            &[("keepAwake".to_string(), Value::Bool(want))],
        )
    };
    for attempt in 0..3 {
        match persist_keep_awake_attempt(path, override_path, enabled, &mut commit) {
            Err(StoreError::Conflict { .. }) if attempt < 2 => continue,
            other => return other,
        }
    }
    Err(StoreError::Conflict { revision: String::new() })
}

#[cfg(test)]
pub(crate) fn persist_keep_awake_with_failing_commit(
    path: &Path,
    override_path: &Path,
    enabled: bool,
) -> Result<(), StoreError> {
    let mut commit = |_: &Path, _: Doc, _: bool| {
        Err(StoreError::WriteFailed("injected write failure".to_string()))
    };
    persist_keep_awake_attempt(path, override_path, enabled, &mut commit)
}

// ---------------------------------------------------------------------------
// startup preparation
// ---------------------------------------------------------------------------

pub struct StartupConfig {
    pub config: Config,
    pub active_raw_bytes: Vec<u8>,
    pub active_revision: String,
    pub invalid_mode: bool,
    pub keep_awake_override_active: bool,
    pub warnings: Vec<String>,
    pub corrupt_copy: Option<PathBuf>,
    pub parse_error: Option<ParseError>,
}

impl StartupConfig {
    fn healthy(
        config: Config,
        active_raw_bytes: Vec<u8>,
        active_revision: String,
        keep_awake_override_active: bool,
        warnings: Vec<String>,
    ) -> Self {
        StartupConfig {
            config,
            active_raw_bytes,
            active_revision,
            invalid_mode: false,
            keep_awake_override_active,
            warnings,
            corrupt_copy: None,
            parse_error: None,
        }
    }

    /// Effective config after a failed/skipped startup write: the disk config
    /// (never a generated access code that could not be persisted) with a
    /// keep-awake override applied in memory.
    fn fallback_after_failed_write(
        doc: &Doc,
        override_value: Option<bool>,
        override_path: &Path,
        warnings: Vec<String>,
    ) -> Self {
        let mut config = doc.config.clone();
        if let Some(ov) = override_value {
            config.keep_awake = ov;
        }
        Self::healthy(
            config,
            doc.raw_bytes.clone(),
            doc.revision.clone(),
            crate::config::read_keep_awake_override(override_path).is_some(),
            warnings,
        )
    }
}

/// Decide the effective startup config and perform the only startup writes
/// that are allowed: first creation, generating an empty access code (only
/// when the file is writable), and adopting the read-only-home keep-awake
/// override. A present valid file is never rewritten for any other reason; a
/// write that races an external edit re-reads the newest bytes and retries, or
/// skips the write. An invalid file is never touched (admin-only safe mode
/// with a corrupt copy).
pub fn load_startup_config(config_path: &Path, override_path: &Path, writable: bool) -> StartupConfig {
    let disk = read_disk(config_path);
    let override_value = crate::config::read_keep_awake_override(override_path);
    let override_active_after = |path: &Path| crate::config::read_keep_awake_override(path).is_some();
    let mut warnings: Vec<String> = Vec::new();
    match disk.kind.clone() {
        DiskKind::Valid(first_doc) => {
            let mut doc = first_doc;
            for attempt in 0..3 {
                let mut config = doc.config.clone();
                let mut patches: Vec<(String, Value)> = Vec::new();
                // A read-only home must not invent an unpersistable in-memory
                // access code: keep the disk value (empty = code login off).
                if writable && config.access_code_enabled && config.access_code.trim().is_empty() {
                    let code = random_digits6();
                    config.access_code = code.clone();
                    patches.push(("accessCode".to_string(), Value::String(code)));
                }
                let mut adopt_override = false;
                if let Some(ov) = override_value {
                    if writable {
                        adopt_override = true;
                        if config.keep_awake != ov {
                            config.keep_awake = ov;
                            patches.push(("keepAwake".to_string(), Value::Bool(ov)));
                        }
                    } else {
                        // Read-only home: the override stays the effective value.
                        config.keep_awake = ov;
                    }
                }
                if !writable && config.access_code_enabled && config.access_code.trim().is_empty() {
                    warnings.push("access-code-unavailable: read-only".to_string());
                }
                if patches.is_empty() {
                    if adopt_override {
                        let _ = fs::remove_file(override_path);
                    }
                    return StartupConfig::healthy(
                        config,
                        doc.raw_bytes,
                        doc.revision,
                        override_active_after(override_path),
                        warnings,
                    );
                }
                match commit_patch(config_path, DocBase::Existing(doc.clone()), &patches) {
                    Ok(res) => {
                        if adopt_override {
                            let _ = fs::remove_file(override_path);
                        }
                        return StartupConfig::healthy(
                            res.config,
                            res.raw_bytes,
                            res.revision,
                            override_active_after(override_path),
                            warnings,
                        );
                    }
                    Err(StoreError::Conflict { .. }) if attempt < 2 => {
                        // External writer won the race: re-read and merge the
                        // startup patch onto the newest disk bytes.
                        match read_disk(config_path).kind {
                            DiskKind::Valid(next) => {
                                doc = next;
                                continue;
                            }
                            _ => {
                                warnings.push("startup-config-write-skipped: config-conflict".to_string());
                                return StartupConfig::fallback_after_failed_write(
                                    &doc,
                                    override_value,
                                    override_path,
                                    warnings,
                                );
                            }
                        }
                    }
                    Err(err) => {
                        warnings.push(format!("startup-config-write-skipped: {}", err.code()));
                        return StartupConfig::fallback_after_failed_write(
                            &doc,
                            override_value,
                            override_path,
                            warnings,
                        );
                    }
                }
            }
            warnings.push("startup-config-write-skipped: config-conflict".to_string());
            match read_disk(config_path).kind {
                DiskKind::Valid(latest) => StartupConfig::fallback_after_failed_write(
                    &latest,
                    override_value,
                    override_path,
                    warnings,
                ),
                _ => StartupConfig::fallback_after_failed_write(&doc, override_value, override_path, warnings),
            }
        }
        DiskKind::Missing => {
            let mut config = Config::default().normalize();
            if writable && config.access_code_enabled {
                config.access_code = random_digits6();
            }
            let mut adopt_override = false;
            if let Some(ov) = override_value {
                config.keep_awake = ov;
                adopt_override = writable;
            }
            if !writable {
                warnings.push("config-readonly".to_string());
                if config.access_code_enabled && config.access_code.trim().is_empty() {
                    warnings.push("access-code-unavailable: read-only".to_string());
                }
            }
            let bytes = first_document_bytes(&config);
            let revision = revision_of(&bytes);
            if writable {
                match write_new_document(config_path, &config) {
                    Ok(res) => {
                        if adopt_override {
                            let _ = fs::remove_file(override_path);
                        }
                        return StartupConfig::healthy(
                            res.config,
                            res.raw_bytes,
                            res.revision,
                            override_active_after(override_path),
                            warnings,
                        );
                    }
                    Err(StoreError::Conflict { .. }) => {
                        warnings.push("startup-config-create-failed: config-conflict".to_string());
                        if let DiskKind::Valid(next) = read_disk(config_path).kind {
                            return StartupConfig::healthy(
                                next.config,
                                next.raw_bytes,
                                next.revision,
                                override_active_after(override_path),
                                warnings,
                            );
                        }
                    }
                    Err(err) => warnings.push(format!("startup-config-create-failed: {}", err.code())),
                }
            }
            StartupConfig::healthy(
                config,
                bytes,
                revision,
                override_active_after(override_path),
                warnings,
            )
        }
        DiskKind::Invalid(pe) => {
            // Whole-document invalid: admin-only safe mode. Never overwrite,
            // never generate an access code, never adopt an override.
            let config = Config::default().normalize();
            let bytes = first_document_bytes(&config);
            let revision = revision_of(&bytes);
            let data_dir = override_path
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .or_else(|| config_path.parent().filter(|p| !p.as_os_str().is_empty()))
                .unwrap_or_else(|| Path::new("."));
            let corrupt_copy = disk
                .raw
                .as_ref()
                .and_then(|raw| save_corrupt_copy(config_path, data_dir, raw));
            warnings.push("config-invalid".to_string());
            if corrupt_copy.is_some() {
                warnings.push("corrupt-copy-saved".to_string());
            }
            StartupConfig {
                config,
                active_raw_bytes: bytes,
                active_revision: revision,
                invalid_mode: true,
                keep_awake_override_active: false,
                warnings,
                corrupt_copy,
                parse_error: Some(pe),
            }
        }
    }
}
