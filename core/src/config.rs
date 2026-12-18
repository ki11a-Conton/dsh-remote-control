use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::{DateTime, SecondsFormat, Utc};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io;
use std::path::Path;

pub const DEFAULT_PORT: u16 = 18765;
pub const DEFAULT_DEVICE_MAX_AGE_DAYS: u32 = 30;
pub const PAIR_TTL_MINUTES: u32 = 30;

#[derive(Clone, Debug, Serialize, Deserialize)]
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
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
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
        }
    }
}

impl Config {
    pub fn normalize(mut self, fallback_upstream: &str) -> Self {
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
        if self.upstream.is_empty() {
            self.upstream = fallback_upstream.trim().to_string();
        }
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
            let host = key
                .trim()
                .trim_start_matches("*.")
                .trim_end_matches('.')
                .to_lowercase()
                .chars()
                .take(253)
                .collect::<String>();
            let label: String = value.trim().chars().take(64).collect();
            if !host.is_empty() && !label.is_empty() {
                labels.insert(host, label);
            }
        }
        self.public_labels = labels;
        self
    }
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
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct State {
    pub version: u32,
    pub pair_token: String,
    pub pair_expires_at: i64,
    pub devices: Vec<Device>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            version: 1,
            pair_token: String::new(),
            pair_expires_at: 0,
            devices: Vec::new(),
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
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_file_name(format!(
        ".{}.tmp-{}-{}",
        path.file_name().and_then(|s| s.to_str()).unwrap_or("file"),
        std::process::id(),
        random_b64url(4).replace(['-', '_'], "x")
    ));
    fs::write(&tmp, content)?;
    match fs::rename(&tmp, path) {
        Ok(()) => Ok(()),
        Err(_) => {
            let _ = fs::remove_file(path);
            let result = fs::rename(&tmp, path);
            if result.is_err() {
                let _ = fs::remove_file(&tmp);
            }
            result
        }
    }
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
        .normalize("http://127.0.0.1:5173");
        assert_eq!(c.pair_ttl_minutes, 30);
        assert_eq!(c.device_max_age_days, 30);
        assert_eq!(c.public_base_url, "https://dsh.example.test");
        assert_eq!(c.public_base_urls, vec!["https://remote.example.test".to_string()]);
        assert_eq!(c.upstream, "http://127.0.0.1:5173");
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
        .normalize("");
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
        .normalize("");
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
}
