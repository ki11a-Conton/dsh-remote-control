//! Every path this plugin owns, and how an older install moves onto it.
//!
//! The plugin keeps its files in one directory of its own — the *base* —
//! instead of dropping a `remote-control-*` file per derived document into the
//! user's DSH home root: one plugin, one directory. Choosing that directory and
//! moving a pre-layout install into it are the same job, so both live here, and
//! no other module spells a file name out.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// The base inside the DSH home. The home belongs to DSH; the other layers are
/// already ours end to end, so only this one needs a name inside it.
pub(crate) const BASE_DIR: &str = "remote-control";
pub(crate) const CONFIG_FILE: &str = "config.json";
pub(crate) const STATE_FILE: &str = "state.json";
pub(crate) const KEEP_AWAKE_FILE: &str = "keep-awake.json";
pub(crate) const URL_FILE: &str = "url.txt";
/// Rolling backups, corrupt copies and pre-layout snapshots, all inside the base
/// so the base itself stays a short, readable list.
pub(crate) const BACKUPS_DIR: &str = "backups";

/// Names the pre-layout install used. The plugin had no directory then, so each
/// name carried its own prefix in whatever directory it landed in. Only the
/// migration reads this table.
const LEGACY_CONFIG: &str = "remote-control-config.json";
const LEGACY_STATE: &str = "remote-control-state.json";
const LEGACY_KEEP_AWAKE: &str = "remote-control-keep-awake.json";
const LEGACY_URL: &str = "remote-control-url.txt";

const LEGACY_FILES: [(&str, &str); 4] = [
    (LEGACY_CONFIG, CONFIG_FILE),
    (LEGACY_STATE, STATE_FILE),
    (LEGACY_KEEP_AWAKE, KEEP_AWAKE_FILE),
    (LEGACY_URL, URL_FILE),
];

/// The old layout wrote each derived file beside the config, with the config's
/// name as its prefix; the base puts them in `backups/` instead.
const LEGACY_BACKUP_PREFIX: &str = "remote-control-config.json.bak-";
const LEGACY_CORRUPT_PREFIX: &str = "remote-control-config.corrupt-";
const LEGACY_REJECTED_PREFIX: &str = "remote-control-config.rejected-";

/// Which derived document an old prefixed name is.
#[derive(Clone, Copy, Debug)]
enum Derived {
    Backup,
    Corrupt,
    Rejected,
}

const LEGACY_DERIVED: [(&str, Derived); 3] = [
    (LEGACY_BACKUP_PREFIX, Derived::Backup),
    (LEGACY_CORRUPT_PREFIX, Derived::Corrupt),
    (LEGACY_REJECTED_PREFIX, Derived::Rejected),
];

// ---------------------------------------------------------------------------
// file names inside the base
// ---------------------------------------------------------------------------

pub(crate) fn config_in(dir: &Path) -> PathBuf {
    dir.join(CONFIG_FILE)
}

pub(crate) fn state_in(dir: &Path) -> PathBuf {
    dir.join(STATE_FILE)
}

pub(crate) fn keep_awake_in(dir: &Path) -> PathBuf {
    dir.join(KEEP_AWAKE_FILE)
}

pub(crate) fn url_in(dir: &Path) -> PathBuf {
    dir.join(URL_FILE)
}

pub(crate) fn backups_in(dir: &Path) -> PathBuf {
    dir.join(BACKUPS_DIR)
}

/// The base a DSH home maps to, whether or not this run ends up using it.
pub(crate) fn home_base(home: &Path) -> PathBuf {
    home.join(BASE_DIR)
}

/// The config of a home layer, whether or not this run ends up using it.
pub(crate) fn home_config(home: &Path) -> PathBuf {
    config_in(&home_base(home))
}

/// An old-layout config that a home too locked down to migrate still holds; it
/// is read as a seed only, never written.
pub(crate) fn legacy_home_config(home: &Path) -> PathBuf {
    home.join(LEGACY_CONFIG)
}

/// The pre-layout state file inside a directory that is now a base.
pub(crate) fn legacy_state_in(dir: &Path) -> PathBuf {
    dir.join(LEGACY_STATE)
}

/// An old-layout state file the same way: a rollback release writes it into the
/// home root, so a re-upgrade has to merge it instead of leaving it behind.
pub(crate) fn legacy_home_state(home: &Path) -> PathBuf {
    home.join(LEGACY_STATE)
}

/// A base already resolves to a directory, so a config path is all its owner
/// holds: the base of a file is the directory that file lives in — including
/// the read-only home file a seed may come from.
pub(crate) fn backups_of(config_path: &Path) -> PathBuf {
    let base = config_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    backups_in(base)
}

/// One derived document in `backups/`. `stamp` is the raw text after the kind's
/// prefix, so a name carried over from the old layout keeps its timestamp.
fn derived_name(kind: Derived, stamp: &str, seq: u32) -> String {
    let prefix = match kind {
        Derived::Backup => "config",
        Derived::Corrupt => "config.corrupt",
        Derived::Rejected => "config.rejected",
    };
    match seq {
        0 => format!("{prefix}-{stamp}.json"),
        seq => format!("{prefix}-{stamp}-{seq}.json"),
    }
}

/// `config-<YYYYMMDD-HHMMSS>.json`, the rolling config backup.
pub(crate) fn backup_name(stamp: &str, seq: u32) -> String {
    derived_name(Derived::Backup, stamp, seq)
}

/// The stamp and duplicate index of a rolling backup name, `None` for anything
/// else in `backups/` (corrupt, rejected and legacy copies are not backups).
pub(crate) fn backup_stamp(name: &str) -> Option<(String, u32)> {
    let rest = name.strip_prefix("config-")?.strip_suffix(".json")?;
    let (stamp, seq) = match rest.rsplit_once('-') {
        Some((stamp, seq)) if seq.len() != 6 && seq.parse::<u32>().is_ok() => {
            (stamp.to_string(), seq.parse::<u32>().unwrap_or(0))
        }
        _ => (rest.to_string(), 0),
    };
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    let mut parts = stamp.split('-');
    let date = parts.next().unwrap_or("");
    let time = parts.next().unwrap_or("");
    if digits(date) && digits(time) && parts.next().is_none() {
        Some((stamp, seq))
    } else {
        None
    }
}

pub(crate) fn corrupt_name(stamp: &str, seq: u32) -> String {
    derived_name(Derived::Corrupt, stamp, seq)
}

/// The snapshot directory a migration copies the old bytes to first.
pub(crate) fn pre_layout_name(stamp: &str) -> String {
    format!("pre-layout-{stamp}")
}

/// A distinguishable name for an old file whose new place is already taken: the
/// base keeps both, and the name says which one came from the old layout.
pub(crate) fn legacy_name(new_name: &str, stamp: &str) -> String {
    match new_name.rsplit_once('.') {
        Some((stem, ext)) => format!("{stem}.legacy-{stamp}.{ext}"),
        None => format!("{new_name}.legacy-{stamp}"),
    }
}

fn stamp_now() -> String {
    chrono::Utc::now().format("%Y%m%d-%H%M%S").to_string()
}

/// Append `-<n>` before the extension until the name is free: two files of the
/// same kind in the same second must not overwrite each other.
fn unique(path: PathBuf) -> PathBuf {
    if !path.exists() {
        return path;
    }
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let (stem, ext) = match name.rsplit_once('.') {
        Some((stem, ext)) => (stem.to_string(), format!(".{ext}")),
        None => (name, String::new()),
    };
    for seq in 1..100u32 {
        let candidate = path.with_file_name(format!("{stem}-{seq}{ext}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    path
}

// ---------------------------------------------------------------------------
// base layers
// ---------------------------------------------------------------------------

/// Every directory a run may keep its files in, resolved once from the
/// platform. Tests inject a scratch list instead, so no case can read, write or
/// delete a real user directory.
pub(crate) struct Layers {
    /// The home, already resolved through a link and judged by the directory
    /// gate; `None` when the home is not this user's own.
    pub(crate) home: Option<PathBuf>,
    /// Where a home this process cannot write falls back to: the data directory
    /// this build runs from.
    pub(crate) runtime: PathBuf,
    /// Last resort, absent where the platform offers no private location.
    pub(crate) fallback: Option<PathBuf>,
    /// The pre-layout shared `<tmp>/dsh-remote-control`. It is named here only to
    /// be refused: every local account can write it, so nothing found there is
    /// attributable to us.
    pub(crate) legacy_shared: PathBuf,
}

impl Layers {
    /// The fallback this run may use. Naming the legacy shared directory there
    /// (the obvious slip when restoring an old code path) yields nothing.
    pub(crate) fn private_fallback(&self) -> Option<&Path> {
        self.fallback
            .as_deref()
            .filter(|dir| *dir != self.legacy_shared.as_path())
    }
}

pub(crate) fn layers(home: &Path) -> Layers {
    Layers {
        home: crate::state::trusted_home_dir(home),
        runtime: plugin_dir().join(".runtime"),
        fallback: fallback_dir(),
        legacy_shared: legacy_shared_dir(),
    }
}

/// The plugin directory from the environment, or the one this binary runs from.
fn plugin_dir() -> PathBuf {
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

/// The name of the old shared temp directory: derived in one place so that one
/// place can refuse it, instead of every layer quietly knowing it.
fn legacy_shared_dir() -> PathBuf {
    std::env::temp_dir().join("dsh-remote-control")
}

/// Last-resort writable location for one user's files. The old
/// `<tmp>/dsh-remote-control` is writable by every local account, so nothing
/// found there can be attributed to us: on Unix the euid belongs in the name,
/// and on Windows the directory sits in the account's own local application
/// data instead of the temp directory.
fn fallback_dir() -> Option<PathBuf> {
    #[cfg(unix)]
    {
        Some(std::env::temp_dir().join(format!("dsh-remote-control-{}", crate::state::effective_uid())))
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

/// Each layer as (base, the directory its pre-layout files sit in). The home
/// keeps them in the home root, the other layers are their own base.
fn layer_pairs(layers: &Layers) -> Vec<(PathBuf, PathBuf)> {
    let mut pairs: Vec<(PathBuf, PathBuf)> = Vec::new();
    if let Some(real) = layers.home.as_deref() {
        pairs.push((home_base(real), real.to_path_buf()));
    }
    pairs.push((layers.runtime.clone(), layers.runtime.clone()));
    if let Some(fallback) = layers.private_fallback() {
        pairs.push((fallback.to_path_buf(), fallback.to_path_buf()));
    }
    pairs
}

/// Where state may already exist for this run, most authoritative first. The
/// caller still applies the directory gate to each one: this list says where to
/// look, not what may be read.
pub(crate) fn state_layer_dirs(layers: &Layers) -> Vec<PathBuf> {
    layer_pairs(layers).into_iter().map(|(base, _)| base).collect()
}

// ---------------------------------------------------------------------------
// selection
// ---------------------------------------------------------------------------

/// Which layer the base came from. The startup log names it, and a run that
/// could not use the home says so; `Unusable` means no state can be saved.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Layer {
    Home,
    Runtime,
    Fallback,
    Unusable,
}

/// The directory this run keeps its files in, and which layer it is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Paths {
    base: PathBuf,
    layer: Layer,
}

impl Paths {
    /// Resolve the base for this run: migrate every layer that may still hold
    /// the old layout first (nothing reads before this), then take the first
    /// directory this user controls and can write.
    pub(crate) fn resolve(home: &Path) -> Paths {
        Self::resolve_with(home, &layers(home))
    }

    /// The same resolution against an explicit layer list (tests, and callers
    /// that already hold one).
    pub(crate) fn resolve_with(home: &Path, layers: &Layers) -> Paths {
        for (base, dir) in layer_pairs(layers) {
            if let Err(err) = migrate_layer(&base, &dir) {
                // The old files stay exactly where they are; the run continues
                // on whatever layer still answers, so nothing is half-moved and
                // nothing is lost.
                eprintln!("[core] layout migration in {} failed: {err}", dir.display());
            }
        }
        select(home, layers)
    }

    /// An explicit base, for tests that already hold the directory.
    #[cfg(test)]
    pub(crate) fn at(base: PathBuf) -> Paths {
        Paths { base, layer: Layer::Home }
    }

    pub(crate) fn base(&self) -> &Path {
        &self.base
    }

    pub(crate) fn layer(&self) -> Layer {
        self.layer
    }

    pub(crate) fn config(&self) -> PathBuf {
        config_in(&self.base)
    }

    pub(crate) fn state(&self) -> PathBuf {
        state_in(&self.base)
    }

    pub(crate) fn keep_awake(&self) -> PathBuf {
        keep_awake_in(&self.base)
    }

    pub(crate) fn url(&self) -> PathBuf {
        url_in(&self.base)
    }
}

fn select(home: &Path, layers: &Layers) -> Paths {
    if let Some(real) = layers.home.as_deref() {
        let base = home_base(real);
        if create_base(&base) && probe_writable_dir(&base) {
            return Paths { base, layer: Layer::Home };
        }
    }
    if ensure_trusted_dir(&layers.runtime) && probe_writable_dir(&layers.runtime) {
        return Paths {
            base: layers.runtime.clone(),
            layer: Layer::Runtime,
        };
    }
    if let Some(fallback) = layers.private_fallback() {
        if create_base(fallback) && probe_writable_dir(fallback) {
            return Paths {
                base: fallback.to_path_buf(),
                layer: Layer::Fallback,
            };
        }
    }
    // Nothing writable and trustworthy is left, so no state can be saved: keep
    // the home as a stable path and let `state_dir_is_trusted` stop the write
    // rather than persisting a pairing token where another account can read it.
    let anchor = layers.home.as_deref().unwrap_or(home);
    Paths {
        base: home_base(anchor),
        layer: Layer::Unusable,
    }
}

// ---------------------------------------------------------------------------
// writability
// ---------------------------------------------------------------------------

/// Some sandboxed DSH launches give plugin children a token that can read the
/// user's DSH home but not write it. Probe with a real write so state and
/// pairing tokens survive core restarts there too.
pub(crate) fn probe_writable_dir(dir: &Path) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(
        ".remote-control-write-probe-{}-{}",
        std::process::id(),
        crate::config::random_b64url(3).replace(['-', '_'], "x")
    ));
    match fs::write(&probe, b"ok") {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// Create the base owner-only, then let the directory gate decide. A writable
/// directory is not automatically ours: the name is predictable, so another
/// account may have created it — or a link there — before this process started.
fn create_base(base: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        let _ = fs::DirBuilder::new().mode(0o700).create(base);
    }
    #[cfg(not(unix))]
    let _ = fs::create_dir_all(base);
    crate::state::trusted_dir_nofollow(base)
}

/// Create a shared layer when it is missing, then require that it is ours.
/// Every caller probes writability afterwards, and that probe writes a file: it
/// must never land inside another account's directory or through a symlink.
fn ensure_trusted_dir(dir: &Path) -> bool {
    let _ = fs::create_dir_all(dir);
    crate::state::trusted_dir_nofollow(dir)
}

// ---------------------------------------------------------------------------
// migration
// ---------------------------------------------------------------------------

/// Move one layer's old-layout files into its base, before anything reads them.
///
/// The bytes of the old config and state are copied to `backups/pre-layout-*`
/// first: a user who rolls back to the previous release needs the document that
/// release wrote, and it cannot read the base layout. Every step moves one
/// file, so a failure leaves the rest where they were rather than half-migrated.
fn migrate_layer(base: &Path, dir: &Path) -> Result<(), String> {
    let docs = legacy_docs(dir);
    let derived = legacy_derived(dir);
    if docs.is_empty() && derived.is_empty() {
        return Ok(());
    }
    if !create_base(base) {
        return Err(format!("cannot use {}", base.display()));
    }
    snapshot_pre_layout(base, &docs)?;
    for (old, new_name) in &docs {
        let wanted = base.join(new_name);
        // A rollback release keeps writing the old state name into the home
        // root, so a re-upgrade can find state on both sides of the move. Leave
        // that file where it is: the state merge folds both and deletes it once
        // the base holds the result.
        if *new_name == STATE_FILE && wanted.exists() {
            continue;
        }
        place(old, &wanted, base).map_err(|err| format!("{}: {err}", old.display()))?;
    }
    if !derived.is_empty() {
        let dest = backups_in(base);
        fs::create_dir_all(&dest).map_err(|err| format!("{}: {err}", dest.display()))?;
        for (old, name) in &derived {
            place(old, &dest.join(name), base).map_err(|err| format!("{}: {err}", old.display()))?;
        }
    }
    Ok(())
}

/// The four documents of the old layout that exist in `dir`. A link is not one
/// of them: a file planted as a link must never be followed out of its layer.
fn legacy_docs(dir: &Path) -> Vec<(PathBuf, &'static str)> {
    LEGACY_FILES
        .iter()
        .map(|(old, new)| (dir.join(old), *new))
        .filter(|(path, _)| is_plain_file(path))
        .collect()
}

/// The old layout's backups and reference copies, with the name each takes in
/// `backups/`.
fn legacy_derived(dir: &Path) -> Vec<(PathBuf, String)> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            let (kind, rest) = legacy_derived_kind(&name)?;
            let stamp = rest.strip_suffix(".json").unwrap_or(rest);
            is_plain_file(&path).then(|| (path, derived_name(kind, stamp, 0)))
        })
        .collect()
}

fn legacy_derived_kind(name: &str) -> Option<(Derived, &str)> {
    LEGACY_DERIVED
        .iter()
        .find_map(|(prefix, kind)| name.strip_prefix(prefix).map(|rest| (*kind, rest)))
}

pub(crate) fn is_plain_file(path: &Path) -> bool {
    fs::symlink_metadata(path).map(|meta| meta.is_file()).unwrap_or(false)
}

/// Snapshots a downgrade can be restored from, newest kept. Each holds the
/// access code and the pairing token, so a machine that retries a failed
/// migration on every start must not accumulate them.
const MAX_PRE_LAYOUT: usize = 5;

/// Copy the documents a downgrade would need, under the names that release knew
/// them by, so restoring them is a copy back into the directory it read.
fn snapshot_pre_layout(base: &Path, docs: &[(PathBuf, &'static str)]) -> Result<(), String> {
    let keep: Vec<&PathBuf> = docs
        .iter()
        .filter(|(_, new)| *new == CONFIG_FILE || *new == STATE_FILE)
        .map(|(path, _)| path)
        .collect();
    if keep.is_empty() {
        return Ok(());
    }
    let root = unique(backups_in(base).join(pre_layout_name(&stamp_now())));
    fs::create_dir_all(&root).map_err(|err| format!("{}: {err}", root.display()))?;
    for path in keep {
        let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        let target = root.join(name);
        fs::copy(path, &target).map_err(|err| format!("{}: {err}", path.display()))?;
    }
    prune_pre_layout(&backups_in(base));
    Ok(())
}

fn prune_pre_layout(backups: &Path) {
    let Ok(entries) = fs::read_dir(backups) else {
        return;
    };
    let prefix = pre_layout_name("");
    let mut found: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .map(|name| name.to_string_lossy().starts_with(&prefix))
                .unwrap_or(false)
        })
        .collect();
    if found.len() <= MAX_PRE_LAYOUT {
        return;
    }
    found.sort();
    let excess = found.len() - MAX_PRE_LAYOUT;
    for path in found.into_iter().take(excess) {
        let _ = fs::remove_dir_all(path);
    }
}

/// Move an old file to where the base keeps it, or — when the base already
/// holds one — into `backups/` under a name that says it came from the old
/// layout. A new file is never overwritten by an old one.
fn place(old: &Path, wanted: &Path, base: &Path) -> io::Result<()> {
    if !wanted.exists() {
        return move_plain(old, wanted);
    }
    let backups = backups_in(base);
    fs::create_dir_all(&backups)?;
    let name = wanted
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    move_plain(old, &unique(backups.join(legacy_name(&name, &stamp_now()))))
}

/// Rename one regular file; a copy and delete only when the layers sit on
/// different filesystems, and only for a file this function has just checked.
/// The copy lands under a temporary name first: a half-written `config.json`
/// would otherwise be read as the live document on the next start.
fn move_plain(from: &Path, to: &Path) -> io::Result<()> {
    if !is_plain_file(from) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "not a regular file"));
    }
    if fs::rename(from, to).is_ok() {
        return Ok(());
    }
    let temp = unique(to.with_extension("moving"));
    fs::copy(from, &temp)?;
    fs::rename(&temp, to)?;
    fs::remove_file(from)
}

#[cfg(test)]
mod tests;
