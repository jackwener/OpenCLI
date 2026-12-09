use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeSet,
    fs,
    fs::OpenOptions,
    io::{self, Read},
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};

const APP_SUPPORT_DIR: &str = "Library/Application Support/BrowserBridge";
const CONFIG_FILENAME: &str = "keep-awake-config.json";
const SYSTEM_SUPPORT_DIR: &str = "/Library/Application Support/BrowserBridge";
const STATE_PATH: &str = "/Library/Application Support/BrowserBridge/keep-awake-state.json";
const POLL_INTERVAL: Duration = Duration::from_secs(2);
const PMSET_REAPPLY_INTERVAL: Duration = Duration::from_secs(30);
const MAX_CONFIG_BYTES: u64 = 16 * 1024;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeepAwakeConfig {
    #[serde(default)]
    enabled: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeepAwakeState {
    schema_version: u32,
    enabled: bool,
    since: Option<String>,
    active_users: Vec<u32>,
    last_error: Option<String>,
    last_helper_write: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct KeepAwakeDecision {
    enabled: bool,
    active_users: Vec<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ConfigReadError {
    NotFound,
    UnsafePath,
    TooLarge,
    InvalidData,
    Io(io::ErrorKind),
}

impl ConfigReadError {
    fn safe_message(self) -> &'static str {
        match self {
            Self::NotFound => "config not found",
            Self::UnsafePath => "unsafe config path",
            Self::TooLarge => "config too large",
            Self::InvalidData => "invalid config data",
            Self::Io(_) => "config read failed",
        }
    }
}

#[derive(Debug)]
struct AppliedPowerState {
    enabled: bool,
    since: Option<String>,
    last_apply: Option<SystemTime>,
    last_clamshell_closed: Option<bool>,
}

impl AppliedPowerState {
    fn from_state(state: Option<KeepAwakeState>) -> Self {
        let state = state.unwrap_or_default();
        Self {
            enabled: state.enabled,
            since: state.since,
            last_apply: None,
            last_clamshell_closed: None,
        }
    }
}

fn now_timestamp() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default();
    format!("@{secs}")
}

fn log(message: &str) {
    eprintln!("[{}] {message}", now_timestamp());
}

fn user_config_path(home: &Path) -> PathBuf {
    home.join(APP_SUPPORT_DIR).join(CONFIG_FILENAME)
}

fn user_id_for_config(path: &Path) -> io::Result<u32> {
    #[cfg(unix)]
    {
        return fs::metadata(path).map(|metadata| metadata.uid());
    }

    #[cfg(not(unix))]
    {
        let _ = path;
        Ok(0)
    }
}

fn classify_io_error(error: io::Error) -> ConfigReadError {
    if error.kind() == io::ErrorKind::NotFound {
        ConfigReadError::NotFound
    } else {
        ConfigReadError::Io(error.kind())
    }
}

fn open_user_config(home: &Path, path: &Path) -> Result<fs::File, ConfigReadError> {
    let metadata = fs::symlink_metadata(path).map_err(classify_io_error)?;
    if metadata.file_type().is_symlink() || !metadata.file_type().is_file() {
        return Err(ConfigReadError::UnsafePath);
    }

    let canonical_home = fs::canonicalize(home).map_err(classify_io_error)?;
    let canonical_parent = path
        .parent()
        .ok_or(ConfigReadError::UnsafePath)
        .and_then(|parent| fs::canonicalize(parent).map_err(classify_io_error))?;
    if !canonical_parent.starts_with(&canonical_home) {
        return Err(ConfigReadError::UnsafePath);
    }

    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(libc::O_NOFOLLOW);
    let file = options.open(path).map_err(classify_io_error)?;

    let opened_metadata = file.metadata().map_err(classify_io_error)?;
    if !opened_metadata.file_type().is_file() {
        return Err(ConfigReadError::UnsafePath);
    }
    Ok(file)
}

fn read_enabled_config(home: &Path, path: &Path) -> Result<Option<u32>, ConfigReadError> {
    let mut file = open_user_config(home, path)?;
    let mut content = Vec::new();
    let bytes_read = file
        .by_ref()
        .take(MAX_CONFIG_BYTES + 1)
        .read_to_end(&mut content)
        .map_err(classify_io_error)?;
    if bytes_read as u64 > MAX_CONFIG_BYTES {
        return Err(ConfigReadError::TooLarge);
    }

    let config: KeepAwakeConfig =
        serde_json::from_slice(&content).map_err(|_| ConfigReadError::InvalidData)?;
    if config.enabled {
        Ok(Some(user_id_for_config(path).map_err(classify_io_error)?))
    } else {
        Ok(None)
    }
}

fn home_dirs(users_root: &Path) -> io::Result<Vec<PathBuf>> {
    let mut homes = Vec::new();
    for entry in fs::read_dir(users_root)? {
        let entry = entry?;
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if name.starts_with('.') || matches!(name, "Shared" | "Guest") {
            continue;
        }
        homes.push(path);
    }
    homes.sort();
    Ok(homes)
}

fn keep_awake_decision(users_root: &Path) -> (KeepAwakeDecision, Option<String>) {
    let mut active_users = BTreeSet::new();
    let mut errors = Vec::new();

    match home_dirs(users_root) {
        Ok(homes) => {
            for home in homes {
                let config_path = user_config_path(&home);
                match read_enabled_config(&home, &config_path) {
                    Ok(Some(uid)) => {
                        active_users.insert(uid);
                    }
                    Ok(None) => {}
                    Err(ConfigReadError::NotFound) => {}
                    Err(error) => {
                        errors.push(format!(
                            "{}: {}",
                            config_path.display(),
                            error.safe_message()
                        ));
                    }
                }
            }
        }
        Err(error) => {
            errors.push(format!("{}: {error}", users_root.display()));
        }
    }

    let active_users: Vec<u32> = active_users.into_iter().collect();
    (
        KeepAwakeDecision {
            enabled: !active_users.is_empty(),
            active_users,
        },
        if errors.is_empty() {
            None
        } else {
            Some(errors.join("; "))
        },
    )
}

fn read_state() -> Option<KeepAwakeState> {
    let content = fs::read_to_string(STATE_PATH).ok()?;
    serde_json::from_str(&content).ok()
}

fn write_state(state: &KeepAwakeState) -> io::Result<()> {
    fs::create_dir_all(SYSTEM_SUPPORT_DIR)?;
    let tmp = format!("{STATE_PATH}.tmp");
    let data = serde_json::to_vec_pretty(state)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    fs::write(&tmp, data)?;
    #[cfg(unix)]
    fs::set_permissions(&tmp, fs::Permissions::from_mode(0o644))?;
    fs::rename(&tmp, STATE_PATH)?;
    Ok(())
}

fn run_pmset(disable_sleep: bool) -> io::Result<()> {
    let value = if disable_sleep { "1" } else { "0" };
    let output = Command::new("/usr/bin/pmset")
        .args(["-a", "disablesleep", value])
        .output()?;
    if output.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let message = if stderr.is_empty() { stdout } else { stderr };
        Err(io::Error::new(
            io::ErrorKind::Other,
            if message.is_empty() {
                format!("pmset exited with {}", output.status)
            } else {
                message
            },
        ))
    }
}

fn run_display_sleep_now() -> io::Result<()> {
    let output = Command::new("/usr/bin/pmset")
        .arg("displaysleepnow")
        .output()?;
    if output.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let message = if stderr.is_empty() { stdout } else { stderr };
        Err(io::Error::new(
            io::ErrorKind::Other,
            if message.is_empty() {
                format!("pmset displaysleepnow exited with {}", output.status)
            } else {
                message
            },
        ))
    }
}

fn parse_clamshell_state(output: &str) -> Option<bool> {
    output.lines().find_map(|line| {
        if !line.contains("AppleClamshellState") {
            return None;
        }
        let value = line.rsplit('=').next()?.trim();
        if value.eq_ignore_ascii_case("yes") || value.eq_ignore_ascii_case("true") {
            Some(true)
        } else if value.eq_ignore_ascii_case("no") || value.eq_ignore_ascii_case("false") {
            Some(false)
        } else {
            None
        }
    })
}

fn read_clamshell_closed() -> io::Result<Option<bool>> {
    let output = Command::new("/usr/sbin/ioreg")
        .args(["-r", "-k", "AppleClamshellState", "-d", "1"])
        .output()?;
    if output.status.success() {
        Ok(parse_clamshell_state(&String::from_utf8_lossy(
            &output.stdout,
        )))
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        Err(io::Error::new(
            io::ErrorKind::Other,
            if stderr.is_empty() {
                format!("ioreg exited with {}", output.status)
            } else {
                stderr
            },
        ))
    }
}

fn should_sleep_display_for_clamshell(
    desired_keep_awake: bool,
    previous_closed: Option<bool>,
    current_closed: Option<bool>,
) -> bool {
    desired_keep_awake && current_closed == Some(true) && previous_closed != Some(true)
}

fn should_reapply(applied: &AppliedPowerState, desired: bool) -> bool {
    if applied.enabled != desired {
        return true;
    }
    if !desired {
        return false;
    }
    applied
        .last_apply
        .and_then(|last| SystemTime::now().duration_since(last).ok())
        .map(|elapsed| elapsed >= PMSET_REAPPLY_INTERVAL)
        .unwrap_or(true)
}

fn apply_once(
    users_root: &Path,
    applied: &mut AppliedPowerState,
) -> (KeepAwakeDecision, Option<String>) {
    let (decision, scan_error) = keep_awake_decision(users_root);
    let desired = decision.enabled;
    let mut last_error = scan_error;

    if should_reapply(applied, desired) {
        // Avoid clobbering another tool's global pmset setting on first launch
        // when OpenCLI has never enabled disablesleep.
        let should_call_pmset = desired || applied.enabled;
        if should_call_pmset {
            match run_pmset(desired) {
                Ok(()) => {
                    applied.enabled = desired;
                    applied.last_apply = Some(SystemTime::now());
                    if desired && applied.since.is_none() {
                        applied.since = Some(now_timestamp());
                    }
                    if !desired {
                        applied.since = None;
                    }
                    log(&format!(
                        "pmset disablesleep {}",
                        if desired { 1 } else { 0 }
                    ));
                }
                Err(error) => {
                    last_error = Some(format!("pmset: {error}"));
                    log(last_error.as_deref().unwrap_or("pmset failed"));
                }
            }
        }
    }

    if desired {
        match read_clamshell_closed() {
            Ok(current_closed) => {
                if should_sleep_display_for_clamshell(
                    desired,
                    applied.last_clamshell_closed,
                    current_closed,
                ) {
                    match run_display_sleep_now() {
                        Ok(()) => log("pmset displaysleepnow for closed lid"),
                        Err(error) => {
                            last_error = Some(format!("display sleep: {error}"));
                            log(last_error.as_deref().unwrap_or("display sleep failed"));
                        }
                    }
                }
                applied.last_clamshell_closed = current_closed;
            }
            Err(error) => {
                last_error = Some(format!("clamshell state: {error}"));
                log(last_error.as_deref().unwrap_or("clamshell state failed"));
                applied.last_clamshell_closed = None;
            }
        }
    } else {
        applied.last_clamshell_closed = None;
    }

    let state = KeepAwakeState {
        schema_version: 1,
        enabled: applied.enabled,
        since: applied.since.clone(),
        active_users: decision.active_users.clone(),
        last_error,
        last_helper_write: Some(now_timestamp()),
    };
    if let Err(error) = write_state(&state) {
        log(&format!("state write failed: {error}"));
    }
    (decision, state.last_error)
}

fn run_daemon(users_root: PathBuf) -> ! {
    log("OpenCLI keep-awake helper started");
    let mut applied = AppliedPowerState::from_state(read_state());
    loop {
        let _ = apply_once(&users_root, &mut applied);
        thread::sleep(POLL_INTERVAL);
    }
}

fn status() -> i32 {
    match read_state() {
        Some(state) => match serde_json::to_string_pretty(&state) {
            Ok(json) => {
                println!("{json}");
                0
            }
            Err(error) => {
                eprintln!("failed to encode state: {error}");
                1
            }
        },
        None => {
            eprintln!("no keep-awake state at {STATE_PATH}");
            1
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("status") => std::process::exit(status()),
        Some("apply-once") => {
            let users_root = args
                .get(2)
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("/Users"));
            let mut applied = AppliedPowerState::from_state(read_state());
            let _ = apply_once(&users_root, &mut applied);
        }
        Some("daemon") | None => {
            run_daemon(PathBuf::from("/Users"));
        }
        Some(other) => {
            eprintln!("unknown command: {other}");
            std::process::exit(64);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unique_temp_dir(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "opencli-keepawake-{name}-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn write_user_config(users_root: &Path, user: &str, enabled: bool) -> PathBuf {
        let home = users_root.join(user);
        let config_path = user_config_path(&home);
        fs::create_dir_all(config_path.parent().unwrap()).unwrap();
        fs::write(
            &config_path,
            format!("{{\"schemaVersion\":1,\"enabled\":{enabled}}}\n"),
        )
        .unwrap();
        config_path
    }

    #[test]
    fn decision_is_disabled_when_no_user_config_exists() {
        let users = unique_temp_dir("empty");
        let (decision, error) = keep_awake_decision(&users);
        assert!(!decision.enabled);
        assert!(decision.active_users.is_empty());
        assert!(error.is_none());
    }

    #[test]
    fn decision_enables_when_any_user_config_is_true() {
        let users = unique_temp_dir("enabled");
        write_user_config(&users, "alice", false);
        let enabled_path = write_user_config(&users, "bob", true);
        let expected_uid = user_id_for_config(&enabled_path).unwrap();

        let (decision, error) = keep_awake_decision(&users);
        assert!(decision.enabled);
        assert_eq!(decision.active_users, vec![expected_uid]);
        assert!(error.is_none());
    }

    #[test]
    fn malformed_config_is_fail_safe_but_reported() {
        let users = unique_temp_dir("malformed");
        let home = users.join("alice");
        let config_path = user_config_path(&home);
        fs::create_dir_all(config_path.parent().unwrap()).unwrap();
        fs::write(&config_path, b"{bad json").unwrap();

        let (decision, error) = keep_awake_decision(&users);
        assert!(!decision.enabled);
        assert!(decision.active_users.is_empty());
        assert!(error.unwrap().contains("keep-awake-config.json"));
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_config_is_rejected_without_target_leak() {
        use std::os::unix::fs::symlink;

        let users = unique_temp_dir("symlink-config");
        let home = users.join("alice");
        let config_path = user_config_path(&home);
        fs::create_dir_all(config_path.parent().unwrap()).unwrap();
        let secret_path = users.join("secret-root-only.txt");
        fs::write(&secret_path, "TOP_SECRET_CONTENT").unwrap();
        symlink(&secret_path, &config_path).unwrap();

        let (decision, error) = keep_awake_decision(&users);
        assert!(!decision.enabled);
        assert!(decision.active_users.is_empty());
        let error = error.unwrap();
        assert!(error.contains("unsafe config path"));
        assert!(error.contains("keep-awake-config.json"));
        assert!(!error.contains("TOP_SECRET_CONTENT"));
        assert!(!error.contains("secret-root-only"));
    }

    #[cfg(unix)]
    #[test]
    fn config_parent_must_resolve_inside_home() {
        use std::os::unix::fs::symlink;

        let users = unique_temp_dir("parent-symlink");
        let home = users.join("alice");
        fs::create_dir_all(&home).unwrap();
        let external_library = users.join("external-library");
        let external_config_dir = external_library.join("Application Support/BrowserBridge");
        fs::create_dir_all(&external_config_dir).unwrap();
        symlink(&external_library, home.join("Library")).unwrap();
        fs::write(
            external_config_dir.join(CONFIG_FILENAME),
            "{\"schemaVersion\":1,\"enabled\":true}\n",
        )
        .unwrap();

        let (decision, error) = keep_awake_decision(&users);
        assert!(!decision.enabled);
        assert!(decision.active_users.is_empty());
        assert!(error.unwrap().contains("unsafe config path"));
    }

    #[test]
    fn state_serializes_last_helper_write_for_app_heartbeat() {
        let state = KeepAwakeState {
            schema_version: 1,
            enabled: true,
            since: Some("@1".to_string()),
            active_users: vec![501],
            last_error: None,
            last_helper_write: Some("@2".to_string()),
        };
        let json = serde_json::to_string(&state).unwrap();
        assert!(json.contains("\"lastHelperWrite\":\"@2\""));
    }

    #[test]
    fn disabled_reapply_does_not_clobber_external_pmset_on_first_launch() {
        let applied = AppliedPowerState {
            enabled: false,
            since: None,
            last_apply: None,
            last_clamshell_closed: None,
        };
        assert!(!should_reapply(&applied, false));
        assert!(should_reapply(&applied, true));
    }

    #[test]
    fn enabled_state_reapplies_periodically_for_drift_repair() {
        let applied = AppliedPowerState {
            enabled: true,
            since: Some("@1".to_string()),
            last_apply: Some(SystemTime::now() - PMSET_REAPPLY_INTERVAL - Duration::from_secs(1)),
            last_clamshell_closed: None,
        };
        assert!(should_reapply(&applied, true));
    }

    #[test]
    fn parses_ioreg_clamshell_state() {
        assert_eq!(
            parse_clamshell_state(r#"    |   "AppleClamshellState" = Yes"#),
            Some(true)
        );
        assert_eq!(
            parse_clamshell_state(r#"    |   "AppleClamshellState" = No"#),
            Some(false)
        );
        assert_eq!(parse_clamshell_state(""), None);
    }

    #[test]
    fn display_sleep_only_runs_on_enabled_lid_close_edge() {
        assert!(should_sleep_display_for_clamshell(true, None, Some(true)));
        assert!(should_sleep_display_for_clamshell(
            true,
            Some(false),
            Some(true)
        ));
        assert!(!should_sleep_display_for_clamshell(
            true,
            Some(true),
            Some(true)
        ));
        assert!(!should_sleep_display_for_clamshell(
            true,
            Some(false),
            Some(false)
        ));
        assert!(!should_sleep_display_for_clamshell(
            false,
            Some(false),
            Some(true)
        ));
        assert!(!should_sleep_display_for_clamshell(true, Some(false), None));
    }
}
