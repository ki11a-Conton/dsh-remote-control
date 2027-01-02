use super::*;
use crate::test_support::temp_dir;

fn write(path: &Path, body: &str) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, body).unwrap();
}

/// A home that cannot exist because a regular file sits where the directory
/// belongs, so every writability probe fails on both platforms.
fn unwritable_home(dir: &Path) -> PathBuf {
    let home = dir.join("home-is-a-file");
    write(&home, "x");
    home
}

fn names(dir: &Path) -> Vec<String> {
    let mut found: Vec<String> = fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .map(|entry| entry.file_name().to_string_lossy().to_string())
                .collect()
        })
        .unwrap_or_default();
    found.sort();
    found
}

fn pre_layout_dirs(base: &Path) -> Vec<PathBuf> {
    let prefix = pre_layout_name("");
    names(&backups_in(base))
        .into_iter()
        .filter(|name| name.starts_with(&prefix))
        .map(|name| backups_in(base).join(name))
        .collect()
}

fn plant_old_layout(home: &Path, config: &str, state: &str) {
    write(&home.join(LEGACY_CONFIG), config);
    write(&home.join(LEGACY_STATE), state);
    write(&home.join(LEGACY_KEEP_AWAKE), r#"{"enabled":true}"#);
    write(&home.join(LEGACY_URL), "status\n");
}

/// Resolve against layers inside this case's own scratch directory. The
/// platform layers point at the real runtime and fallback directories, which no
/// case may read, write or migrate.
fn resolve(home: &Path) -> Paths {
    let dir = home.parent().expect("a case always gives its home a parent").to_path_buf();
    let layers = Layers {
        home: crate::state::trusted_home_dir(home),
        runtime: dir.join("runtime"),
        fallback: None,
        legacy_shared: dir.join("legacy"),
    };
    Paths::resolve_with(home, &layers)
}

/// Every retry of a failed migration writes another snapshot, and each holds an
/// access code, so only the newest few stay.
#[test]
fn old_layout_snapshots_are_capped() {
    let dir = temp_dir("pre-layout-cap");
    let home = dir.join("home");
    fs::create_dir_all(&home).unwrap();
    let old = home.join(LEGACY_CONFIG);
    write(&old, "{}");
    let base = home_base(&home);
    fs::create_dir_all(backups_in(&base)).unwrap();
    let docs = vec![(old, CONFIG_FILE)];

    for _ in 0..(MAX_PRE_LAYOUT + 2) {
        snapshot_pre_layout(&base, &docs).unwrap();
    }

    let snapshots = pre_layout_dirs(&base);
    assert_eq!(snapshots.len(), MAX_PRE_LAYOUT, "newest only: {snapshots:?}");
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn a_fresh_home_gets_one_base_and_no_loose_file() {
    let dir = temp_dir("fresh");
    let home = dir.join("home");
    fs::create_dir_all(&home).unwrap();

    let paths = resolve(&home);

    assert_eq!(paths.layer(), Layer::Home);
    assert_eq!(paths.base(), home_base(&home));
    assert_eq!(names(&home), vec![BASE_DIR.to_string()], "one directory, nothing loose");
    assert_eq!(paths.config(), home_base(&home).join(CONFIG_FILE));
    assert_eq!(paths.state(), home_base(&home).join(STATE_FILE));
    assert_eq!(paths.keep_awake(), home_base(&home).join(KEEP_AWAKE_FILE));
    assert_eq!(paths.url(), home_base(&home).join(URL_FILE));
    assert_eq!(names(&backups_in(paths.base())), Vec::<String>::new(), "and it is empty");
    fs::remove_dir_all(&dir).ok();
}

#[cfg(unix)]
#[test]
fn the_base_is_created_owner_only() {
    use std::os::unix::fs::PermissionsExt;
    let dir = temp_dir("base-mode");
    let home = dir.join("home");
    fs::create_dir_all(&home).unwrap();

    let paths = resolve(&home);

    let mode = fs::metadata(paths.base()).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o700, "other accounts must not be able to write the base");
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn the_old_layout_moves_into_the_base_with_its_backups() {
    let dir = temp_dir("migrate-home");
    let home = dir.join("home");
    fs::create_dir_all(&home).unwrap();
    let config = r#"{"version":1,"config":{"accessCode":"123456"}}"#;
    let state = r#"{"version":1,"devices":[]}"#;
    plant_old_layout(&home, config, state);
    write(&home.join(format!("{LEGACY_BACKUP_PREFIX}20260101-120000")), "rolling");
    write(&home.join(format!("{LEGACY_CORRUPT_PREFIX}20260101-130000.json")), "corrupt");
    write(&home.join(format!("{LEGACY_REJECTED_PREFIX}20260101-140000.json")), "rejected");

    let paths = resolve(&home);

    assert_eq!(fs::read(paths.config()).unwrap(), config.as_bytes());
    assert_eq!(fs::read(paths.state()).unwrap(), state.as_bytes());
    assert!(paths.keep_awake().exists());
    assert_eq!(fs::read(paths.url()).unwrap(), b"status\n");
    assert_eq!(names(&home), vec![BASE_DIR.to_string()], "the home root is clean again");
    let backups = backups_in(paths.base());
    assert_eq!(fs::read(backups.join("config-20260101-120000.json")).unwrap(), b"rolling");
    assert_eq!(
        fs::read(backups.join("config.corrupt-20260101-130000.json")).unwrap(),
        b"corrupt"
    );
    assert_eq!(
        fs::read(backups.join("config.rejected-20260101-140000.json")).unwrap(),
        b"rejected"
    );
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn the_old_bytes_are_kept_beside_the_new_layout_for_a_rollback() {
    let dir = temp_dir("pre-layout");
    let home = dir.join("home");
    fs::create_dir_all(&home).unwrap();
    let config = r#"{"version":1,"config":{"accessCode":"654321"}}"#;
    let state = r#"{"version":1,"devices":[{"id":"d1"}]}"#;
    plant_old_layout(&home, config, state);

    let resolved = resolve(&home);

    let snapshots = pre_layout_dirs(resolved.base());
    assert_eq!(snapshots.len(), 1, "one snapshot per migration: {snapshots:?}");
    let snapshot = &snapshots[0];
    assert_eq!(
        fs::read(snapshot.join(LEGACY_CONFIG)).unwrap(),
        config.as_bytes(),
        "the previous release reads its own names, so a downgrade is a copy back"
    );
    assert_eq!(fs::read(snapshot.join(LEGACY_STATE)).unwrap(), state.as_bytes());
    assert!(!snapshot.join(LEGACY_URL).exists(), "derived files need no snapshot");
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn running_again_moves_nothing_and_keeps_every_byte() {
    let dir = temp_dir("migrate-twice");
    let home = dir.join("home");
    fs::create_dir_all(&home).unwrap();
    plant_old_layout(&home, r#"{"version":1}"#, r#"{"version":1}"#);

    let first = resolve(&home);
    let config = fs::read(first.config()).unwrap();
    let snapshots = pre_layout_dirs(&home_base(&home)).len();

    let second = resolve(&home);

    assert_eq!(first, second);
    assert_eq!(fs::read(second.config()).unwrap(), config);
    assert_eq!(pre_layout_dirs(&home_base(&home)).len(), snapshots, "nothing to migrate twice");
    assert_eq!(names(&home), vec![BASE_DIR.to_string()]);
    fs::remove_dir_all(&dir).ok();
}

/// A rollback release writes state into the home root again. Upgrading a second
/// time must fold both documents together, or the devices paired while rolled
/// back disappear.
#[test]
fn a_rollback_install_keeps_its_pairings_when_it_upgrades_again() {
    let dir = temp_dir("rollback-round-trip");
    let home = dir.join("home");
    fs::create_dir_all(&home).unwrap();
    plant_old_layout(
        &home,
        r#"{"version":1,"config":{"accessCode":"123456"}}"#,
        r#"{"version":1,"devices":[{"id":"before-rollback"}]}"#,
    );
    let first = resolve(&home);
    assert!(first.state().exists(), "the first upgrade migrates the state");

    write(&home.join(LEGACY_STATE), r#"{"version":1,"devices":[{"id":"while-rolled-back"}]}"#);

    let second = resolve(&home);
    let candidates = crate::state::state_candidates(&home, &second.state());
    let (merged, consumed) =
        crate::state::load_merged_state(&second.state(), &candidates, &crate::state::state_home_tag(&home));
    let ids: Vec<&str> = merged.devices.iter().map(|device| device.id.as_str()).collect();
    assert!(
        ids.contains(&"before-rollback") && ids.contains(&"while-rolled-back"),
        "both pairings survive the round trip: {ids:?}"
    );
    assert_eq!(consumed, vec![home.join(LEGACY_STATE)], "the rolled-back file is folded in");
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn an_old_file_never_overwrites_the_one_already_in_the_base() {
    let dir = temp_dir("migrate-conflict");
    let home = dir.join("home");
    fs::create_dir_all(&home).unwrap();
    let kept = r#"{"version":1,"config":{"accessCode":"999999"}}"#;
    write(&home_config(&home), kept);
    plant_old_layout(&home, r#"{"version":1,"config":{"accessCode":"111111"}}"#, r#"{"version":1}"#);

    let paths = resolve(&home);

    assert_eq!(fs::read(paths.config()).unwrap(), kept.as_bytes(), "the new file wins");
    let aside: Vec<PathBuf> = names(&backups_in(paths.base()))
        .into_iter()
        .filter(|name| name.contains(".legacy-"))
        .map(|name| backups_in(paths.base()).join(name))
        .collect();
    let old = br#"{"version":1,"config":{"accessCode":"111111"}}"#;
    let preserved = aside.iter().any(|path| fs::read(path).unwrap() == old);
    assert!(preserved, "the old document is kept, not dropped: {aside:?}");
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn the_runtime_layer_migrates_in_place() {
    let dir = temp_dir("migrate-runtime");
    let home = unwritable_home(&dir);
    let runtime = dir.join("runtime");
    fs::create_dir_all(&runtime).unwrap();
    let config = r#"{"version":1,"config":{"accessCode":"222222"}}"#;
    write(&runtime.join(LEGACY_CONFIG), config);
    write(&runtime.join(format!("{LEGACY_BACKUP_PREFIX}20260101-120000")), "rolling");
    let layers = Layers {
        home: None,
        runtime: runtime.clone(),
        fallback: None,
        legacy_shared: dir.join("legacy"),
    };

    let paths = Paths::resolve_with(&home, &layers);

    assert_eq!(paths.layer(), Layer::Runtime);
    assert_eq!(fs::read(runtime.join(CONFIG_FILE)).unwrap(), config.as_bytes());
    assert!(!runtime.join(LEGACY_CONFIG).exists());
    assert!(runtime.join(BACKUPS_DIR).join("config-20260101-120000.json").exists());
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn the_private_fallback_layer_migrates_in_place() {
    let dir = temp_dir("migrate-fallback");
    let home = unwritable_home(&dir);
    let fallback = dir.join("local-app-data").join("dsh-remote-control");
    fs::create_dir_all(&fallback).unwrap();
    let state = r#"{"version":1,"devices":[]}"#;
    write(&fallback.join(LEGACY_STATE), state);
    // A regular file where the runtime directory belongs: every probe on it
    // fails, so only the last layer can answer.
    write(&dir.join("runtime"), "x");
    let layers = Layers {
        home: None,
        runtime: dir.join("runtime"),
        fallback: Some(fallback.clone()),
        legacy_shared: dir.join("legacy"),
    };

    let paths = Paths::resolve_with(&home, &layers);

    assert_eq!(paths.layer(), Layer::Fallback);
    assert_eq!(fs::read(fallback.join(STATE_FILE)).unwrap(), state.as_bytes());
    assert!(!fallback.join(LEGACY_STATE).exists());
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn a_migration_that_cannot_move_anything_keeps_every_old_byte() {
    let dir = temp_dir("migrate-blocked");
    let home = dir.join("home");
    fs::create_dir_all(&home).unwrap();
    // The base name is occupied by a regular file, so the base cannot be used.
    write(&home.join(BASE_DIR), "not a directory");
    let config = r#"{"version":1,"config":{"accessCode":"333333"}}"#;
    write(&home.join(LEGACY_CONFIG), config);
    let runtime = dir.join("runtime");
    let layers = Layers {
        home: crate::state::trusted_home_dir(&home),
        runtime: runtime.clone(),
        fallback: None,
        legacy_shared: dir.join("legacy"),
    };

    let paths = Paths::resolve_with(&home, &layers);

    assert_eq!(paths.layer(), Layer::Runtime, "the run continues on a layer that works");
    let old = home.join(LEGACY_CONFIG);
    assert!(old.exists(), "the file stays exactly where it was");
    assert_eq!(fs::read(&old).unwrap(), config.as_bytes());
    assert!(
        !runtime.join(CONFIG_FILE).exists(),
        "the migration copies nothing; later readers still read it where it is"
    );
    assert!(
        fs::metadata(home_base(&home)).unwrap().is_file(),
        "the blocker that stopped the migration is left alone too"
    );
    fs::remove_dir_all(&dir).ok();
}

#[cfg(unix)]
#[test]
fn an_old_file_that_is_a_link_is_left_alone() {
    let dir = temp_dir("migrate-link");
    let home = dir.join("home");
    fs::create_dir_all(&home).unwrap();
    let planted = dir.join("planted.json");
    write(&planted, "planted");
    std::os::unix::fs::symlink(&planted, home.join(LEGACY_CONFIG)).unwrap();

    let paths = resolve(&home);

    assert!(!paths.config().exists(), "a link is never followed into the base");
    assert_eq!(fs::read(&planted).unwrap(), b"planted");
    assert!(home.join(LEGACY_CONFIG).exists(), "nor moved away from its owner");
    fs::remove_dir_all(&dir).ok();
}

#[test]
fn only_rolling_backups_parse_as_backups() {
    assert_eq!(
        backup_stamp(&backup_name("20260101-120000", 0)),
        Some(("20260101-120000".to_string(), 0))
    );
    assert_eq!(
        backup_stamp(&backup_name("20260101-120000", 3)),
        Some(("20260101-120000".to_string(), 3))
    );
    assert_eq!(backup_stamp(&corrupt_name("20260101-120000", 0)), None);
    assert_eq!(backup_stamp(&derived_name(Derived::Rejected, "20260101-120000", 0)), None);
    assert_eq!(backup_stamp(&legacy_name(CONFIG_FILE, "20260101-120000")), None);
    assert_eq!(backup_stamp(CONFIG_FILE), None);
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
        format!("dsh-remote-control-{}", crate::state::effective_uid())
    );
    let home = temp_dir("layer-list");
    let layers = layers(&home);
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
    std::fs::remove_dir_all(&home).ok();
}

/// A missing `%LOCALAPPDATA%` must not fall back to the temp directory, and the
/// real layer list must carry the per-account directory the run does get: a
/// layer that silently disappears would look exactly like this one.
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
    let home = temp_dir("layer-list-win");
    assert_eq!(
        layers(&home).fallback.as_deref(),
        Some(fallback.as_path()),
        "the layer list must carry it, not an empty slot"
    );
    std::fs::remove_dir_all(&home).ok();
}
