use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::{DateTime, SecondsFormat, Utc};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{self, Write};
use std::path::Path;

pub const DEFAULT_PORT: u16 = 18765;
pub const DEFAULT_DEVICE_MAX_AGE_DAYS: u32 = 30;
pub const PAIR_TTL_MINUTES: u32 = 30;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    pub enabled: bool,
    pub port: u16,
    pub bind: Vec<String>,
    pub access_code_enabled: bool,
    pub access_code: String,
    pub pair_ttl_minutes: u32,
    pub device_max_age_days: u32,
    pub log_level: String,
    pub upstream: String,
    pub public_base_url: String,
    pub public_base_urls: Vec<String>,
    pub allow_public_access_code: bool,
    #[serde(alias = "hkTunnelScript")]
    pub tunnel_script: String,
    #[serde(alias = "hkTunnelPwsh")]
    pub tunnel_pwsh: String,
    /// Additional independent tunnel supervisors (for example Cloudflare
    /// Tunnel) started alongside the primary one. Each entry is optional;
    /// entries without a script are ignored.
    pub tunnels: Vec<TunnelConfig>,
    /// Optional display labels for public origins, keyed by hostname.
    pub public_labels: std::collections::HashMap<String, String>,
    /// Keep the computer awake (prevent idle sleep) while remote control is
    /// running. Default off; only consulted on Windows. The display still
    /// turns off on its own schedule.
    pub keep_awake: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct TunnelConfig {
    pub name: String,
    pub script: String,
    pub pwsh: String,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            enabled: true,
            port: DEFAULT_PORT,
            bind: vec!["auto".to_string()],
            access_code_enabled: true,
            access_code: String::new(),
            pair_ttl_minutes: PAIR_TTL_MINUTES,
            device_max_age_days: DEFAULT_DEVICE_MAX_AGE_DAYS,
            log_level: "info".to_string(),
            upstream: String::new(),
            public_base_url: String::new(),
            public_base_urls: Vec::new(),
            allow_public_access_code: false,
            tunnel_script: String::new(),
            tunnel_pwsh: String::new(),
            tunnels: Vec::new(),
            public_labels: std::collections::HashMap::new(),
            keep_awake: false,
        }
    }
}

impl Config {
    pub fn normalize(mut self) -> Self {
        if !(1..=10080).contains(&self.pair_ttl_minutes) {
            self.pair_ttl_minutes = PAIR_TTL_MINUTES;
        }
        if !(1..=3650).contains(&self.device_max_age_days) {
            self.device_max_age_days = DEFAULT_DEVICE_MAX_AGE_DAYS;
        }
        let levels = ["silent", "error", "warn", "info", "debug"];
        if !levels.contains(&self.log_level.as_str()) {
            self.log_level = "info".to_string();
        }
        let mut bind: Vec<String> = self
            .bind
            .iter()
            .map(|s| s.trim().chars().take(128).collect::<String>())
            .filter(|s| !s.is_empty())
            .collect();
        if bind.is_empty() {
            bind.push("auto".to_string());
        }
        self.bind = bind;
        self.access_code = self.access_code.trim().chars().take(64).collect();
        self.upstream = self.upstream.trim().to_string();
        // `DSH_REMOTE_UPSTREAM` is an environment fact, never merged into the
        // persisted value: `effective_upstream()` resolves it at runtime only.
        self.public_base_url = normalize_public_base_url(&self.public_base_url).unwrap_or_default();
        let mut urls: Vec<String> = Vec::new();
        for raw in &self.public_base_urls {
            if let Some(normalized) = normalize_public_base_url(raw) {
                if !urls.contains(&normalized) {
                    urls.push(normalized);
                }
            }
        }
        self.public_base_urls = urls;
        self.tunnel_script = self.tunnel_script.trim().chars().take(1024).collect();
        self.tunnel_pwsh = self.tunnel_pwsh.trim().chars().take(1024).collect();
        let mut tunnels: Vec<TunnelConfig> = Vec::new();
        for entry in std::mem::take(&mut self.tunnels) {
            let script: String = entry.script.trim().chars().take(1024).collect();
            if script.is_empty() {
                continue;
            }
            let name: String = entry.name.trim().chars().take(64).collect();
            let pwsh: String = entry.pwsh.trim().chars().take(1024).collect();
            tunnels.push(TunnelConfig {
                name: if name.is_empty() { format!("tunnel-{}", tunnels.len() + 1) } else { name },
                script,
                pwsh,
            });
        }
        self.tunnels = tunnels;
        let mut labels = std::collections::HashMap::new();
        for (key, value) in std::mem::take(&mut self.public_labels) {
            let host = normalize_public_label_key(&key);
            let label: String = value.trim().chars().take(64).collect();
            if !host.is_empty() && !label.is_empty() {
                labels.insert(host, label);
            }
        }
        self.public_labels = labels;
        self
    }

    /// The upstream actually used for proxying and where it came from:
    /// an explicit file value wins, then `DSH_REMOTE_UPSTREAM`, else default.
    pub fn effective_upstream(&self, env_fallback: &str) -> (String, &'static str) {
        let env = env_fallback.trim();
        if !self.upstream.trim().is_empty() {
            (self.upstream.trim().to_string(), "config")
        } else if !env.is_empty() {
            (env.to_string(), "env")
        } else {
            (String::new(), "default")
        }
    }
}

/// Canonical key for `publicLabels`: trimmed, leading `*.` and trailing dots
/// stripped, lowercased and capped at 253 characters.
pub fn normalize_public_label_key(raw: &str) -> String {
    raw.trim()
        .trim_start_matches("*.")
        .trim_end_matches('.')
        .to_lowercase()
        .chars()
        .take(253)
        .collect()
}

/// Public origins are reduced to scheme://host[:port]; paths/query/fragment are ignored.
pub fn normalize_public_base_url(value: &str) -> Option<String> {
    let raw = value.trim();
    if raw.is_empty() {
        return None;
    }
    let url = url::Url::parse(raw).ok()?;
    match url.scheme() {
        "http" | "https" => Some(url.origin().ascii_serialization()),
        _ => None,
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Device {
    pub id: String,
    #[serde(rename = "tokenHash")]
    pub token_hash: String,
    pub name: String,
    #[serde(rename = "userAgent")]
    pub user_agent: String,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "lastSeenAt")]
    pub last_seen_at: String,
    /// Whether this device may open the panel. The local machine always can.
    /// Older files wrote this as `admin`; state loading renames the key first.
    #[serde(rename = "panelAccess", default)]
    pub panel_access: bool,
    #[serde(rename = "panelAccessUpdatedAt")]
    pub panel_access_updated_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct State {
    pub version: u32,
    pub pair_token: String,
    pub pair_expires_at: i64,
    pub devices: Vec<Device>,
    pub revoked: BTreeMap<String, i64>,
    pub home: String,
}

impl Default for State {
    fn default() -> Self {
        Self {
            version: 1,
            pair_token: String::new(),
            pair_expires_at: 0,
            devices: Vec::new(),
            revoked: BTreeMap::new(),
            home: String::new(),
        }
    }
}

pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

pub fn iso_now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn iso_from_ms(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .unwrap_or_else(Utc::now)
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn parse_iso_ms(value: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(value).ok().map(|d| d.timestamp_millis())
}

pub fn random_b64url(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::rngs::OsRng.fill_bytes(&mut buf);
    URL_SAFE_NO_PAD.encode(buf)
}

pub fn random_digits6() -> String {
    use rand::Rng;
    format!("{:06}", rand::thread_rng().gen_range(0..1_000_000u32))
}

pub fn hash_secret(secret: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(secret.as_bytes()))
}

pub fn b64url_sha256(value: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(value.as_bytes()))
}

/// Constant-time string comparison for secrets (hash both sides).
pub fn safe_equal(a: &str, b: &str) -> bool {
    let ha = Sha256::digest(a.as_bytes());
    let hb = Sha256::digest(b.as_bytes());
    let mut diff = 0u8;
    for (x, y) in ha.iter().zip(hb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn write_atomic(path: &Path, content: &str) -> io::Result<()> {
    write_atomic_bytes(path, content.as_bytes())
}

/// Atomic replacement used by every persisted file (config, state, status,
/// keep-awake override): temp file in the same directory, fsync, then replace.
/// Unix uses rename + fsync of the directory; Windows uses ReplaceFileW /
/// MoveFileExW and retries a few times to ride out transient sharing
/// violations (antivirus/indexer) before falling back to remove + rename.
pub fn write_atomic_bytes(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("file");
    let tmp = parent.join(format!(
        ".{name}.tmp-{}-{}",
        std::process::id(),
        random_b64url(5).replace(['-', '_'], "x")
    ));
    let written = (|| -> io::Result<()> {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()
    })();
    if let Err(err) = written {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    let mut last_err: Option<io::Error> = None;
    for attempt in 0..3u64 {
        match replace_path(&tmp, path) {
            Ok(()) => {
                sync_parent_dir(parent);
                return Ok(());
            }
            Err(err) => {
                last_err = Some(err);
                if attempt < 2 {
                    std::thread::sleep(std::time::Duration::from_millis(25 * (attempt + 1)));
                }
            }
        }
    }
    // Last resort for a target that stays locked: remove + rename. Callers
    // writing a config hold a backup copy in `backups/`, so no data is lost here.
    let fallback = (|| -> io::Result<()> {
        if path.exists() {
            fs::remove_file(path)?;
        }
        fs::rename(&tmp, path)
    })();
    match fallback {
        Ok(()) => {
            sync_parent_dir(parent);
            Ok(())
        }
        Err(fallback_err) => {
            let _ = fs::remove_file(&tmp);
            Err(last_err.unwrap_or(fallback_err))
        }
    }
}

#[cfg(not(windows))]
fn replace_path(tmp: &Path, path: &Path) -> io::Result<()> {
    fs::rename(tmp, path)
}

#[cfg(windows)]
fn replace_path(tmp: &Path, path: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::GetLastError;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, ReplaceFileW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, REPLACEFILE_WRITE_THROUGH,
    };
    fn wide(p: &Path) -> Vec<u16> {
        p.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
    }
    let target = wide(path);
    let temp = wide(tmp);
    unsafe {
        if path.exists()
            && ReplaceFileW(
                target.as_ptr(),
                temp.as_ptr(),
                std::ptr::null(),
                REPLACEFILE_WRITE_THROUGH,
                std::ptr::null(),
                std::ptr::null(),
            ) != 0
        {
            return Ok(());
        }
        if MoveFileExW(
            temp.as_ptr(),
            target.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        ) != 0
        {
            return Ok(());
        }
        Err(io::Error::from_raw_os_error(GetLastError() as i32))
    }
}

#[cfg(not(windows))]
fn sync_parent_dir(parent: &Path) {
    if let Ok(dir) = fs::File::open(parent) {
        let _ = dir.sync_all();
    }
}

#[cfg(windows)]
fn sync_parent_dir(_parent: &Path) {}

/// Persist a keepAwake toggle: re-read the file so edits made after startup
/// survive, patch only this field, and write atomically. If the file cannot
/// be read or parsed, return an error and leave it untouched: a toggle must
/// never overwrite a config the user is still editing (for example a
/// temporary syntax error or a UTF-8 BOM from Notepad).
///
/// Sandboxed DSH launches can give the core read-only access to the DSH home
/// (the writable data directory is then the plugin's `.runtime`). If the
/// config file cannot be written, the intent is stored in `override_path`
/// inside that writable data directory instead; `main` applies it on top of
/// the config at startup. A later successful config write removes the override.
  pub fn persist_keep_awake(
      backups: &Path,
      path: &Path,
      override_path: &Path,
      _fallback: &Config,
      enabled: bool,
  ) -> Result<(), String> {
      crate::config_store::persist_keep_awake_standalone(backups, path, override_path, enabled)
          .map_err(|e| e.to_string())
  }

/// Read the keepAwake override written by [`persist_keep_awake`] when the
/// config file was read-only. Missing, malformed or non-boolean files are ignored.
pub fn read_keep_awake_override(path: &Path) -> Option<bool> {
    let text = fs::read_to_string(path).ok()?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let value: Value = serde_json::from_str(text).ok()?;
    value.get("enabled").and_then(|v| v.as_bool())
}

pub(crate) fn write_keep_awake_override(path: &Path, enabled: bool) -> io::Result<()> {
    let body = serde_json::json!({ "enabled": enabled });
    write_atomic(path, &format!("{body}\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_base_url_is_normalized_to_origin() {
        assert_eq!(
            normalize_public_base_url(" https://remote.example.test/path?x=1#y ").as_deref(),
            Some("https://remote.example.test")
        );
        assert_eq!(normalize_public_base_url("not a url"), None);
        assert_eq!(normalize_public_base_url("javascript:alert(1)"), None);
    }

    #[test]
    fn config_normalization_clamps_and_dedupes() {
        let c = Config {
            pair_ttl_minutes: 0,
            device_max_age_days: 99999,
            public_base_url: " https://dsh.example.test/some/path ".into(),
            public_base_urls: vec![
                "https://remote.example.test/a".into(),
                "https://remote.example.test/b".into(),
                "bad".into(),
            ],
            access_code: " 123456 ".into(),
            tunnel_script: "  C:\\scripts\\start-tunnel.ps1  ".into(),
            tunnel_pwsh: "  C:\\Program Files\\PowerShell\\7\\pwsh.exe  ".into(),
            ..Config::default()
        }
        .normalize();
        assert_eq!(c.pair_ttl_minutes, 30);
        assert_eq!(c.device_max_age_days, 30);
        assert_eq!(c.public_base_url, "https://dsh.example.test");
        assert_eq!(c.public_base_urls, vec!["https://remote.example.test".to_string()]);
        // The env fallback is never merged into the persisted value.
        assert_eq!(c.upstream, "");
        assert_eq!(
            c.effective_upstream(" http://127.0.0.1:5173 "),
            ("http://127.0.0.1:5173".to_string(), "env")
        );
        let with_explicit = Config { upstream: " http://127.0.0.1:9999 ".into(), ..Config::default() }.normalize();
        assert_eq!(
            with_explicit.effective_upstream("http://127.0.0.1:5173"),
            ("http://127.0.0.1:9999".to_string(), "config")
        );
        assert_eq!(Config::default().effective_upstream("  "), (String::new(), "default"));
        assert_eq!(c.access_code, "123456");
        assert_eq!(c.tunnel_script, "C:\\scripts\\start-tunnel.ps1");
        assert_eq!(c.tunnel_pwsh, "C:\\Program Files\\PowerShell\\7\\pwsh.exe");
    }

    #[test]
    fn tunnel_config_accepts_legacy_aliases_and_serializes_new_names() {
        // Old config files used hk-prefixed keys. They must keep working.
        let legacy = serde_json::from_value::<Config>(serde_json::json!({
            "hkTunnelScript": " C:\\old\\start-tunnel.ps1 ",
            "hkTunnelPwsh": " C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe ",
        }))
        .unwrap()
        .normalize();
        assert_eq!(legacy.tunnel_script, "C:\\old\\start-tunnel.ps1");
        assert_eq!(legacy.tunnel_pwsh, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");

        // New config files use the generic names; serialization writes only
        // those generic names (so a rewritten config migrates automatically).
        let current = serde_json::from_value::<Config>(serde_json::json!({
            "tunnelScript": "C:\\new\\start-tunnel.ps1",
            "tunnelPwsh": "pwsh.exe",
        }))
        .unwrap();
        assert_eq!(current.tunnel_script, "C:\\new\\start-tunnel.ps1");
        assert_eq!(current.tunnel_pwsh, "pwsh.exe");
        let saved = serde_json::to_value(&current).unwrap();
        assert_eq!(saved["tunnelScript"], "C:\\new\\start-tunnel.ps1");
        assert_eq!(saved["tunnelPwsh"], "pwsh.exe");
        assert!(saved.get("hkTunnelScript").is_none());
        assert!(saved.get("hkTunnelPwsh").is_none());
    }

    #[test]
    fn additional_tunnels_and_public_labels_normalize() {
        let c = serde_json::from_value::<Config>(serde_json::json!({
            "tunnels": [
                { "name": "cloudflare", "script": " C:\\scripts\\start-cf.ps1 ", "pwsh": " pwsh.exe " },
                { "name": "", "script": "  ", "pwsh": "pwsh.exe" },
                { "script": "C:\\scripts\\other.ps1" }
            ],
            "publicLabels": {
                "DSH-Remote-Control.Example.TEST.": " Cloudflare Tunnel ",
                "*.tail.example.test": "Tailnet",
                " ": "ignored"
            }
        }))
        .unwrap()
        .normalize();
        assert_eq!(c.tunnels.len(), 2);
        assert_eq!(c.tunnels[0].name, "cloudflare");
        assert_eq!(c.tunnels[0].script, "C:\\scripts\\start-cf.ps1");
        assert_eq!(c.tunnels[0].pwsh, "pwsh.exe");
        assert_eq!(c.tunnels[1].name, "tunnel-2");
        assert_eq!(c.tunnels[1].pwsh, "");
        assert_eq!(c.public_labels.get("dsh-remote-control.example.test").map(String::as_str), Some("Cloudflare Tunnel"));
        assert_eq!(c.public_labels.get("tail.example.test").map(String::as_str), Some("Tailnet"));
        assert_eq!(c.public_labels.len(), 2);
    }

    #[test]
    fn secret_hash_is_stable_and_base64url() {
        let h = hash_secret("secret-value");
        assert_eq!(h, hash_secret("secret-value"));
        assert_ne!(h, hash_secret("secret-value2"));
        assert!(!h.contains('=') && !h.contains('+') && !h.contains('/'));
        assert!(safe_equal("abc", "abc"));
        assert!(!safe_equal("abc", "abd"));
    }

    #[test]
    fn keep_awake_defaults_off_and_serializes_camel_case() {
        let missing = serde_json::from_value::<Config>(serde_json::json!({})).unwrap();
        assert!(!missing.keep_awake);
        let on = serde_json::from_value::<Config>(serde_json::json!({ "keepAwake": true })).unwrap();
        assert!(on.keep_awake);
        let saved = serde_json::to_value(&on).unwrap();
        assert_eq!(saved["keepAwake"], true);
        assert!(saved.get("keep_awake").is_none());
        assert!(!Config::default().keep_awake);
    }

    #[test]
    fn persist_keep_awake_round_trips_and_keeps_unknown_fields() {
        let dir = std::env::temp_dir().join(format!("dsh-remote-cfg-test-{}-{}", std::process::id(), random_b64url(4)));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(crate::paths::CONFIG_FILE);
        std::fs::write(&path, serde_json::to_string(&serde_json::json!({
            "version": 1,
            "config": { "port": 18765, "accessCode": "111111", "keepAwake": false, "note": "manual" }
        })).unwrap()).unwrap();
        let cfg = Config::default();
        let ovr = dir.join(crate::paths::KEEP_AWAKE_FILE);
        persist_keep_awake(&crate::paths::backups_in(&dir), &path, &ovr, &cfg, true).unwrap();
        let first: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(first["config"]["keepAwake"], true);
        assert_eq!(first["config"]["note"], "manual");
        assert_eq!(first["config"]["accessCode"], "111111");
        assert_eq!(first["config"]["port"], 18765);
        persist_keep_awake(&crate::paths::backups_in(&dir), &path, &ovr, &cfg, false).unwrap();
        let second: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(second["config"]["keepAwake"], false);
        assert_eq!(second["config"]["note"], "manual");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn persist_keep_awake_refuses_corrupt_or_unreadable_config() {
        let dir = std::env::temp_dir().join(format!("dsh-remote-cfg-bad-{}-{}", std::process::id(), random_b64url(4)));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(crate::paths::CONFIG_FILE);
        // Trailing comma: what a user mid-edit might leave behind.
        let corrupt = "{ \"config\": { \"port\": 18765, \"keepAwake\": false, }, \"note\": \"manual\" }";
        std::fs::write(&path, corrupt).unwrap();
        let cfg = Config::default();
        let ovr = dir.join(crate::paths::KEEP_AWAKE_FILE);
        assert!(persist_keep_awake(&crate::paths::backups_in(&dir), &path, &ovr, &cfg, true).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), corrupt, "a failed toggle must not rewrite the file");
        assert!(!ovr.exists(), "a parse error must not fall back to an override");
        assert!(persist_keep_awake(&crate::paths::backups_in(&dir), &dir.join("missing.json"), &ovr, &cfg, true).is_err());
        assert!(!ovr.exists(), "a missing config must not fall back to an override");
        // A UTF-8 BOM (Notepad) is tolerated and preserved as parseable JSON.
        std::fs::write(&path, "\u{feff}{ \"config\": { \"port\": 18765, \"keepAwake\": false } }").unwrap();
        persist_keep_awake(&crate::paths::backups_in(&dir), &path, &ovr, &cfg, true).unwrap();
        let after: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(after["config"]["keepAwake"], true);
        assert_eq!(after["config"]["port"], 18765);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn persist_keep_awake_falls_back_to_override_and_clears_it() {
        let dir = std::env::temp_dir().join(format!("dsh-remote-cfg-ovr-{}-{}", std::process::id(), random_b64url(4)));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(crate::paths::CONFIG_FILE);
        let ovr = dir.join(crate::paths::KEEP_AWAKE_FILE);
        let doc = serde_json::json!({ "version": 1, "config": { "port": 18765, "keepAwake": false } });
        std::fs::write(&path, serde_json::to_string(&doc).unwrap()).unwrap();
        let cfg = Config::default();
        // Simulate a config file the core can read but not write (read-only home).
        let res = crate::config_store::persist_keep_awake_with_failing_commit(&path, &ovr, true);
        assert!(res.is_ok(), "{res:?}");
        let on_disk: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(on_disk["config"]["keepAwake"], false, "config must stay untouched when the write fails");
        assert_eq!(read_keep_awake_override(&ovr), Some(true));
        // A later successful config write clears the stale override.
        persist_keep_awake(&crate::paths::backups_in(&dir), &path, &ovr, &cfg, true).unwrap();
        let on_disk: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(on_disk["config"]["keepAwake"], true);
        assert_eq!(read_keep_awake_override(&ovr), None);
        // Missing or malformed override files are ignored at startup.
        assert_eq!(read_keep_awake_override(&dir.join("missing.json")), None);
        std::fs::write(&ovr, "{not json").unwrap();
        assert_eq!(read_keep_awake_override(&ovr), None);
        std::fs::remove_dir_all(&dir).ok();
    }
}
