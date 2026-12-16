mod browsers;
mod path_lookup;

use browsers::{
    detect_supported_browsers_cached, read_browser_preferences, select_active_browser,
    write_browser_preferences, BrowserPreferences, DetectedBrowser,
};
use path_lookup::{find_in_path_all, find_in_path_first};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
#[cfg(windows)]
use std::net::TcpListener;
use std::net::{SocketAddr, TcpStream};
#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
#[cfg(target_os = "macos")]
use tauri::ActivationPolicy;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, PhysicalPosition, RunEvent, WindowEvent,
};
use tauri_plugin_updater::{Error as UpdaterError, UpdaterExt};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[cfg(windows)]
fn hide_windows_console(command: &mut Command) -> &mut Command {
    use std::os::windows::process::CommandExt;
    command.creation_flags(CREATE_NO_WINDOW)
}

#[cfg(not(windows))]
fn hide_windows_console(command: &mut Command) -> &mut Command {
    command
}

#[cfg(not(windows))]
const MACOS_EXPECTED_CLI_PATH: &str = "/usr/local/bin/opencli";
#[cfg(windows)]
const WINDOWS_CLI_SHIM_FILE: &str = "opencli.cmd";
const SERVER_HOST: &str = "127.0.0.1";
#[cfg(windows)]
const APP_SERVER_PORT_START: u16 = 19826;
#[cfg(windows)]
const APP_SERVER_PORT_END: u16 = 19835;
const OPENCLI_DAEMON_PORT: u16 = 19825;
const APP_NAME: &str = "OpenCLIApp";
// Keep the historical support directory stable so existing settings,
// receipts, logs, and CLI backups survive the product rename.
const SUPPORT_DIR_NAME: &str = "BrowserBridge";
const CONTROL_SOCKET_FILE: &str = "browserbridge.sock";
#[cfg(windows)]
const CONTROL_PORT_FILE: &str = "server-port";
#[cfg(windows)]
const CONTROL_TOKEN_FILE: &str = "server-token";
const MAX_HTTP_RESPONSE_BYTES: usize = 256 * 1024;
const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
const SHIM_MARKER: &str = "OPENCLIAPP_MANAGED_SHIM";
const LEGACY_SHIM_MARKER: &str = "BROWSERBRIDGE_MANAGED_SHIM";
const COMMAND_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const MAX_COMMAND_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const NPM_UNINSTALL_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_SERVER_CONNECTIONS: usize = 32;
const MAX_OPENCLI_COMMAND_RUNS: usize = 2;
const OPENCLI_COMMAND_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_OPENCLI_COMMAND_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const ACCOUNT_ARCHIVE_SYNC_DEFAULT_LIMIT: u32 = 200;
const ACCOUNT_ARCHIVE_SYNC_MAX_LIMIT: u32 = 10_000;
const ACCOUNT_ARCHIVE_SYNC_PAGE_SIZE: u32 = 100;
const ACCOUNT_ARCHIVE_SYNC_PAGE_DELAY_SECONDS: u32 = 2;
const ACCOUNT_ARCHIVE_SYNC_BASE_TIMEOUT_MS: u64 = 120_000;
const ACCOUNT_ARCHIVE_SYNC_MAX_TIMEOUT_MS: u64 = 60 * 60 * 1000;
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
const REQUEST_READ_TIMEOUT: Duration = Duration::from_secs(15);
const AUTH_REFRESH_LOOP_INTERVAL: Duration = Duration::from_secs(60);
const EXTENSION_WEB_STORE_URL: &str =
    "https://chromewebstore.google.com/detail/opencli/ildkmabpimmkaediidaifkhjpohdnifk";
const OPENCLI_RELEASES_URL: &str = "https://github.com/jackwener/opencli/releases";
const BROWSERBRIDGE_DOWNLOAD_URL: &str = "https://opencli.info/download";
const CHROME_EXTENSIONS_URL: &str = "chrome://extensions";
const OPENCLI_COMMAND_OUTPUT_EVENT: &str = "opencli-command://output";
const OPENCLI_COMMAND_DONE_EVENT: &str = "opencli-command://done";
const WEB_MARKDOWN_OUTPUT_EVENT: &str = "web-markdown://output";
const WEB_MARKDOWN_DONE_EVENT: &str = "web-markdown://done";
#[cfg(not(windows))]
const AUTOSTART_LABEL: &str = "com.opencli.browserbridge.login";

#[derive(Debug, Clone)]
struct ServerState {
    status: String,
    endpoint: String,
    pid: Option<u32>,
    last_error: Option<String>,
}

static SERVER_STATE: OnceLock<Mutex<ServerState>> = OnceLock::new();
static ACTIVE_CHILDREN: OnceLock<Mutex<Vec<u32>>> = OnceLock::new();
static OPENCLI_COMMAND_RUNS: OnceLock<Mutex<HashMap<String, OpenCliCommandProcess>>> =
    OnceLock::new();
static OPENCLI_COMMAND_RUN_COUNT: AtomicUsize = AtomicUsize::new(0);
static BROWSER_BRIDGE_STATE: OnceLock<Mutex<BrowserBridgeStatus>> = OnceLock::new();
static DAEMON_START_ERROR: OnceLock<Mutex<Option<String>>> = OnceLock::new();
static SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);
static UNINSTALL_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
// Atomic state machine for initial settings window reveal:
// 0 = Idle, 1 = Pending (setup waiting for frontend_ready), 2 = Ready (frontend_ready arrived early), 3 = Shown.
const SETTINGS_REVEAL_IDLE: u8 = 0;
const SETTINGS_REVEAL_PENDING: u8 = 1;
const SETTINGS_REVEAL_READY: u8 = 2;
const SETTINGS_REVEAL_SHOWN: u8 = 3;
static INITIAL_SETTINGS_STATE: AtomicU8 = AtomicU8::new(SETTINGS_REVEAL_IDLE);
static APP_LOG_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static DAEMON_ENSURE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static SKILL_INSTALL_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static AUTH_REFRESH_IO_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static ATOMIC_WRITE_SEQ: AtomicU64 = AtomicU64::new(1);
static ARCHIVE_SNAPSHOT_SEQ: AtomicU64 = AtomicU64::new(1);
static SYSTEM_LOCALE_CACHE: OnceLock<String> = OnceLock::new();
static ACCOUNT_ARCHIVE_MIGRATION_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
const ACCOUNT_ARCHIVE_SCHEMA_VERSION: i64 = 1;
static LIVE_CATALOG_CACHE: OnceLock<Mutex<Option<(String, Vec<OpenCliCommandManifestEntry>)>>> =
    OnceLock::new();
static ACTIVE_SERVER_CONNECTIONS: AtomicUsize = AtomicUsize::new(0);
const POPOVER_BLUR_GRACE_MS: u64 = 250;
const UPDATE_INITIAL_DELAY: Duration = Duration::from_secs(3);
const UPDATE_POLL_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
const UPDATE_PROGRESS_EVENT: &str = "update:progress";
static LAST_POPOVER_SHOW_MS: AtomicU64 = AtomicU64::new(0);
static UPDATE_STATE: OnceLock<Mutex<Option<UpdateCheckResult>>> = OnceLock::new();

#[cfg(unix)]
type ControlStream = UnixStream;
#[cfg(windows)]
type ControlStream = TcpStream;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AppStatus {
    app_version: String,
    environment: AppEnvironment,
    server: ServerStatus,
    cli: CliStatus,
    runtime: RuntimeStatus,
    browser_bridge: BrowserBridgeStatus,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ServerStatus {
    status: String,
    endpoint: String,
    pid: Option<u32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CliStatus {
    expected_path: String,
    active_path: Option<String>,
    duplicate_paths: Vec<String>,
    expected_kind: String,
    active_kind: String,
    backup_dir: String,
    installed: bool,
    managed: bool,
    needs_refresh: bool,
    takeover_required: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeStatus {
    available: bool,
    runtime_kind: String,
    node_path: Option<String>,
    opencli_entry: Option<String>,
    opencli_version: Option<String>,
    last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BrowserBridgeStatus {
    chrome_detected: bool,
    chrome_path: Option<String>,
    chrome_version: Option<String>,
    #[serde(default)]
    detected_browsers: Vec<DetectedBrowser>,
    #[serde(default)]
    selected_browser_id: Option<String>,
    #[serde(default)]
    custom_browser_path: Option<String>,
    #[serde(default)]
    active_browser_id: Option<String>,
    #[serde(default)]
    active_browser_name: Option<String>,
    #[serde(default)]
    active_extensions_url: Option<String>,
    daemon_running: bool,
    daemon_version: Option<String>,
    daemon_port: u16,
    #[serde(default)]
    daemon_start_error: Option<String>,
    extension_connected: bool,
    extension_version: Option<String>,
    profiles_connected: u32,
    last_error: Option<String>,
}

/// install_cli_shim's success channel. Failures throw on the Tauri Result::Err
/// side (frontend `catch` block) — the UI only sees this struct for the three
/// non-failure outcomes: "installed", "alreadyInstalled", "takeoverConfirmationRequired".
/// (Previously this struct also carried `requires_elevation` and `error` as
/// status strings — the frontend had to pattern-match a string to tell success
/// from failure, which made adding a new failure mode risk silently slipping
/// through to a "success" UX. Splitting Ok and Err makes that impossible.)
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct InstallCliOutcome {
    kind: String,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    existing_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    existing_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    backup_dir: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct UninstallNpmOpencliOutcome {
    kind: String,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    removed_path: Option<String>,
}

/// uninstall_browserbridge's success channel — currently only "uninstalling"
/// (the app exits 250ms later). Failures throw on the Result::Err side.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct UninstallOutcome {
    kind: String,
    message: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenTargetResult {
    status: String,
    message: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SkillInstallResult {
    status: String,
    message: String,
    installed: Vec<String>,
    skipped: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SkillTargetReport {
    target: String,
    path: String,
    installed: Vec<String>,
    linked: Vec<String>,
    unmanaged: Vec<String>,
    missing: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SkillsStatus {
    available_skills: Vec<String>,
    targets: Vec<SkillTargetReport>,
    any_installed: bool,
    all_installed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateCheckResult {
    status: String,
    current_version: String,
    target_version: Option<String>,
    message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateDownloadProgress {
    status: String,
    downloaded: u64,
    total: Option<u64>,
    percent: Option<f64>,
    target_version: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AppCapabilities {
    keep_awake: bool,
    privileged_uninstall: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SkillTargetPaths {
    claude: String,
    agents: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AppEnvironment {
    platform: String,
    system_locale: String,
    capabilities: AppCapabilities,
    skill_targets: SkillTargetPaths,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AutostartStatus {
    enabled: bool,
    loaded: bool,
    label: String,
    plist_path: String,
    app_path: String,
    status: String,
    message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallReceipt {
    schema_version: u32,
    installed_at: String,
    installed_by: String,
    pkg_version: Option<String>,
    shim_path: String,
    managed_shim_marker: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct InstallInfo {
    method: String,
    receipt: Option<InstallReceipt>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct StateSnapshot {
    schema_version: u32,
    written_at: String,
    app_version: String,
    environment: AppEnvironment,
    install: InstallInfo,
    cli: CliStatus,
    server: ServerStatus,
    runtime: RuntimeStatus,
    browser_bridge: BrowserBridgeStatus,
    auth_refresh: AuthRefreshSnapshot,
    keep_awake: KeepAwakeSnapshot,
    settings: SettingsSnapshot,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthRefreshConfig {
    enabled: bool,
    /// Local clock target in "HH:MM" 24h format. Default is 12:00 (noon).
    /// The runner reads this every loop tick, so user changes via
    /// `auth_refresh_set_schedule_time` take effect on the next sweep
    /// without a restart.
    schedule_time: String,
    /// Per-site overrides. Missing entries inherit the global `enabled` flag.
    #[serde(default)]
    per_site_enabled: std::collections::BTreeMap<String, bool>,
}

impl Default for AuthRefreshConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            schedule_time: "12:00".to_string(),
            per_site_enabled: std::collections::BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthRefreshSiteEntry {
    /// Most recent attempt timestamp (`@<unix-seconds>`).
    #[serde(default)]
    last_attempt: Option<String>,
    /// Most recent timestamp where the session was successfully touched/refreshed.
    #[serde(default)]
    last_touched: Option<String>,
    /// touched | refreshed | not_logged_in | error | unsupported | pending
    #[serde(default)]
    status: Option<String>,
    /// Short human-readable note from the core runner (e.g. "rate limited", error code).
    #[serde(default)]
    message: Option<String>,
    /// Consecutive failures since the last success; resets to 0 on touched/refreshed.
    #[serde(default)]
    consecutive_failures: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthRefreshRunState {
    /// Most recent end-to-end run (start timestamp).
    #[serde(default)]
    last_full_run: Option<String>,
    /// Most recent run summary (e.g. "12 touched, 3 unsupported, 1 error").
    #[serde(default)]
    last_full_run_summary: Option<String>,
    /// Per-site result rows. Keyed by adapter site id.
    #[serde(default)]
    per_site: std::collections::BTreeMap<String, AuthRefreshSiteEntry>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthLoggedInSite {
    site: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    identity: Option<String>,
    #[serde(default)]
    checked: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct AuthRefreshCommandRow {
    site: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    error: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeepAwakeConfig {
    enabled: bool,
}

impl Default for KeepAwakeConfig {
    fn default() -> Self {
        Self { enabled: false }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeepAwakeState {
    #[serde(default = "default_keep_awake_schema_version")]
    schema_version: u32,
    #[serde(default)]
    enabled: bool,
    /// `@<unix-seconds>` of when the helper last switched the disablesleep
    /// pin to its current value.
    #[serde(default)]
    since: Option<String>,
    /// UIDs whose config currently asks for keep-awake. Helper aggregates.
    #[serde(default)]
    active_users: Vec<u32>,
    /// Short, human-readable note from the helper (e.g. last pmset failure).
    #[serde(default)]
    last_error: Option<String>,
    /// `@<unix-seconds>` of the most recent helper write. Helps the UI tell
    /// "helper alive" from "helper hung" without a real heartbeat.
    #[serde(default)]
    last_helper_write: Option<String>,
}

fn default_keep_awake_schema_version() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct KeepAwakeSnapshot {
    schema_version: u32,
    /// This user's config (what they wrote).
    config: KeepAwakeConfig,
    /// System-wide rollup written by the helper. `None` if the helper isn't
    /// installed or hasn't written yet.
    state: Option<KeepAwakeState>,
    helper_installed: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthRefreshSnapshot {
    /// Schema version for the authRefresh block specifically. Bumps need a
    /// migration note in docs/STATE_SCHEMA.md.
    #[serde(default = "default_auth_refresh_schema_version")]
    schema_version: u32,
    #[serde(default)]
    config: AuthRefreshConfig,
    #[serde(default)]
    run_state: AuthRefreshRunState,
}

fn default_auth_refresh_schema_version() -> u32 {
    1
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SettingsSnapshot {
    cli_backup_dir: String,
    runtime_resources_dir: String,
    server_endpoint: String,
    server_socket_path: String,
    state_path: String,
    install_receipt_path: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommandRunResponse {
    exit_code: i32,
    stdout: String,
    stderr: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommandRunRequest {
    args: Vec<String>,
    cwd: String,
    stdin: Vec<u8>,
    #[serde(default)]
    timeout_ms: Option<u64>,
    #[serde(default)]
    env: BTreeMap<String, String>,
}

#[derive(Debug, Clone)]
struct OpenCliCommandProcess {
    pid: u32,
    canceled: Arc<AtomicBool>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct OpenCliCommandArg {
    name: String,
    #[serde(default, rename = "type")]
    arg_type: Option<String>,
    #[serde(default)]
    default: Option<serde_json::Value>,
    #[serde(default)]
    required: Option<bool>,
    #[serde(default)]
    value_required: Option<bool>,
    #[serde(default)]
    positional: Option<bool>,
    #[serde(default)]
    help: Option<String>,
    #[serde(default)]
    choices: Option<Vec<String>>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct OpenCliCommandManifestEntry {
    site: String,
    name: String,
    description: String,
    access: String,
    #[serde(default)]
    aliases: Option<Vec<String>>,
    #[serde(default)]
    example: Option<String>,
    #[serde(default)]
    domain: Option<String>,
    #[serde(default)]
    strategy: Option<String>,
    #[serde(default)]
    browser: Option<bool>,
    #[serde(default)]
    args: Vec<OpenCliCommandArg>,
    #[serde(default)]
    columns: Option<Vec<String>>,
    #[serde(default)]
    default_format: Option<String>,
    #[serde(default)]
    site_session: Option<String>,
    #[serde(default)]
    default_window_mode: Option<String>,
    #[serde(default)]
    origin: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenCliCommandCatalogEntry {
    site: String,
    name: String,
    description: String,
    access: String,
    browser: bool,
    domain: Option<String>,
    strategy: Option<String>,
    args: Vec<OpenCliCommandArg>,
    command_template: String,
    default_format: Option<String>,
    origin: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenCliCommandCatalog {
    commands: Vec<OpenCliCommandCatalogEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenCliCommandStartRequest {
    site: String,
    command: String,
    #[serde(default)]
    args: Vec<String>,
    run_id: String,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenCliCommandStartResponse {
    run_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WebMarkdownConvertRequest {
    run_id: String,
    url: String,
    #[serde(default)]
    wait: Option<u64>,
    #[serde(default)]
    wait_for: Option<String>,
    #[serde(default)]
    frames: Option<bool>,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct OpenCliCommandOutputEvent {
    run_id: String,
    stream: String,
    chunk: String,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct OpenCliCommandDoneEvent {
    run_id: String,
    exit_code: i32,
    duration_ms: u64,
    timed_out: bool,
    canceled: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountArchiveSyncTwitterRequest {
    handle: String,
    #[serde(default)]
    limit: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountArchiveQueryRequest {
    #[serde(default)]
    account: Option<String>,
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    limit: Option<u32>,
    #[serde(default)]
    offset: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AccountArchiveExportRequest {
    #[serde(default)]
    account: Option<String>,
    #[serde(default)]
    query: Option<String>,
    format: String,
    #[serde(default)]
    limit: Option<u32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountArchiveAccount {
    platform: String,
    handle: String,
    display_name: String,
    profile_url: String,
    total_posts: i64,
    first_post_at: Option<String>,
    latest_post_at: Option<String>,
    last_sync_at: Option<i64>,
    last_synced_post_id: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountArchiveListResult {
    db_path: String,
    accounts: Vec<AccountArchiveAccount>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountArchiveDbSnapshotResult {
    path: String,
    source_path: String,
    read_only: bool,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ArchivedPost {
    id: String,
    platform: String,
    author: String,
    created_at: String,
    text: String,
    url: String,
    likes: i64,
    retweets: i64,
    replies: i64,
    views: i64,
    has_media: bool,
    media_urls: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountArchiveSyncResult {
    account: String,
    fetched: usize,
    inserted: usize,
    updated: usize,
    total_posts: i64,
    latest_posts: Vec<ArchivedPost>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountArchiveQueryResult {
    posts: Vec<ArchivedPost>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountArchiveExportResult {
    format: String,
    content: String,
    count: usize,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(default)]
struct TwitterTweetRow {
    id: serde_json::Value,
    author: String,
    created_at: String,
    text: String,
    url: String,
    likes: i64,
    retweets: i64,
    replies: i64,
    views: i64,
    has_media: bool,
    media_urls: serde_json::Value,
    quoted_tweet: serde_json::Value,
}

impl Default for TwitterTweetRow {
    fn default() -> Self {
        Self {
            id: serde_json::Value::Null,
            author: String::new(),
            created_at: String::new(),
            text: String::new(),
            url: String::new(),
            likes: 0,
            retweets: 0,
            replies: 0,
            views: 0,
            has_media: false,
            media_urls: serde_json::Value::Null,
            quoted_tweet: serde_json::Value::Null,
        }
    }
}

#[derive(Debug, Deserialize)]
struct ProtocolRequest {
    v: u32,
    id: String,
    kind: String,
    target: String,
    method: String,
    #[serde(default)]
    params: serde_json::Value,
    #[cfg_attr(not(windows), allow(dead_code))]
    #[serde(default, rename = "authToken")]
    auth_token: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct ProtocolError {
    code: String,
    message: String,
    retryable: bool,
}

#[derive(Debug, Serialize, Deserialize)]
struct ProtocolResponse {
    v: u32,
    id: String,
    kind: String,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<ProtocolError>,
}

#[derive(Debug, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
struct DaemonStatusResponse {
    daemon_version: Option<String>,
    extension_connected: bool,
    extension_version: Option<String>,
    profiles: Option<Vec<DaemonProfileStatus>>,
}

impl Default for DaemonStatusResponse {
    fn default() -> Self {
        Self {
            daemon_version: None,
            extension_connected: false,
            extension_version: None,
            profiles: None,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(default)]
#[serde(rename_all = "camelCase")]
struct DaemonProfileStatus {
    extension_connected: bool,
}

impl Default for DaemonProfileStatus {
    fn default() -> Self {
        Self {
            extension_connected: false,
        }
    }
}

// Legacy ChromeInstall struct removed in favor of browsers::DetectedBrowser.

struct ConnectionSlot<'a> {
    counter: &'a AtomicUsize,
}

impl Drop for ConnectionSlot<'_> {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::AcqRel);
    }
}

fn try_acquire_connection_slot(counter: &AtomicUsize, limit: usize) -> Option<ConnectionSlot<'_>> {
    let mut current = counter.load(Ordering::Acquire);
    loop {
        if current >= limit {
            return None;
        }
        match counter.compare_exchange_weak(
            current,
            current + 1,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) {
            Ok(_) => return Some(ConnectionSlot { counter }),
            Err(next) => current = next,
        }
    }
}

fn active_children() -> &'static Mutex<Vec<u32>> {
    ACTIVE_CHILDREN.get_or_init(|| Mutex::new(Vec::new()))
}

fn is_shutting_down() -> bool {
    SHUTTING_DOWN.load(Ordering::Acquire)
}

fn mark_shutting_down() {
    SHUTTING_DOWN.store(true, Ordering::Release);
}

fn is_uninstall_in_progress() -> bool {
    UNINSTALL_IN_PROGRESS.load(Ordering::Acquire)
}

#[cfg(target_os = "macos")]
fn set_uninstall_in_progress(active: bool) {
    UNINSTALL_IN_PROGRESS.store(active, Ordering::Release);
}

fn cleanup_windows_control_files() {
    #[cfg(windows)]
    {
        let _ = fs::remove_file(control_port_path());
        let _ = fs::remove_file(control_token_path());
    }
}

fn daemon_start_error_state() -> &'static Mutex<Option<String>> {
    DAEMON_START_ERROR.get_or_init(|| Mutex::new(None))
}

fn read_daemon_start_error() -> Option<String> {
    daemon_start_error_state()
        .lock()
        .ok()
        .and_then(|err| err.clone())
}

fn write_daemon_start_error(error: Option<String>) {
    if let Ok(mut slot) = daemon_start_error_state().lock() {
        *slot = error;
    }
}

fn browser_preferences_path() -> PathBuf {
    support_dir().join("browser-preferences.json")
}

fn current_browser_preferences() -> BrowserPreferences {
    read_browser_preferences(&browser_preferences_path())
}

fn atomic_write_bytes(path: &Path, payload: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let seq = ATOMIC_WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let tmp = path.with_file_name(format!(".{file_name}.{}.{seq}.tmp", std::process::id()));
    fs::write(&tmp, payload).map_err(|e| e.to_string())?;
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(err.to_string());
    }
    Ok(())
}

#[cfg(any(windows, test))]
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(any(windows, test))]
fn verify_protocol_auth_token(provided: Option<&str>, expected: Option<&str>) -> bool {
    match (provided, expected) {
        (Some(p), Some(e)) if !e.is_empty() => constant_time_eq(p.as_bytes(), e.as_bytes()),
        _ => false,
    }
}

#[cfg(windows)]
fn generate_windows_server_token() -> Result<String, String> {
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(
            h_algorithm: *mut core::ffi::c_void,
            pb_buffer: *mut u8,
            cb_buffer: u32,
            dw_flags: u32,
        ) -> i32;
    }
    let mut bytes = [0u8; 32];
    let status = unsafe {
        BCryptGenRandom(
            core::ptr::null_mut(),
            bytes.as_mut_ptr(),
            bytes.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status != 0 {
        return Err(format!("BCryptGenRandom failed with NTSTATUS 0x{status:08x}"));
    }
    let mut hex = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

fn sanitize_log_text(raw: &str, max_chars: usize) -> String {
    raw.chars()
        .map(|ch| if ch == '\r' || ch == '\n' || ch.is_control() { ' ' } else { ch })
        .take(max_chars)
        .collect()
}

fn append_app_log(level: &str, message: &str) {
    let _guard = APP_LOG_LOCK.get_or_init(|| Mutex::new(())).lock().ok();
    let dir = app_log_dir();
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    let path = dir.join("app.log");
    // Rotate when log exceeds 512KB so long-lived desktop sessions never bloat disk.
    if let Ok(meta) = fs::metadata(&path) {
        if meta.len() > 512 * 1024 {
            let rotated = dir.join("app.log.prev");
            let _ = fs::rename(&path, rotated);
        }
    }
    let clean_level = sanitize_log_text(level, 16);
    let clean_msg = sanitize_log_text(message, 1000);
    if let Ok(mut file) = fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "[{}][{}] {}", current_timestamp_iso(), clean_level, clean_msg);
    }
}

fn recent_app_log_tail(max_lines: usize) -> String {
    let _guard = APP_LOG_LOCK.get_or_init(|| Mutex::new(())).lock().ok();
    let dir = app_log_dir();
    let current = fs::read_to_string(dir.join("app.log")).unwrap_or_default();
    let mut lines: Vec<String> = current.lines().map(ToString::to_string).collect();
    if lines.len() < max_lines {
        if let Ok(prev) = fs::read_to_string(dir.join("app.log.prev")) {
            let need = max_lines - lines.len();
            let prev_lines: Vec<String> = prev.lines().map(ToString::to_string).collect();
            let start = prev_lines.len().saturating_sub(need);
            let mut combined = prev_lines[start..].to_vec();
            combined.extend(lines);
            lines = combined;
        }
    }
    let start = lines.len().saturating_sub(max_lines);
    let tail = lines[start..].join("\n");
    if tail.trim().is_empty() {
        "(no app log entries)".to_string()
    } else {
        tail
    }
}

fn detect_system_locale_uncached() -> String {
    for var in ["LC_ALL", "LC_MESSAGES", "LANG", "LANGUAGE"] {
        if let Ok(value) = std::env::var(var) {
            let cleaned = value
                .split(':')
                .next()
                .unwrap_or("")
                .split('.')
                .next()
                .unwrap_or("")
                .trim();
            if !cleaned.is_empty() && cleaned != "C" && cleaned != "POSIX" {
                return cleaned.replace('_', "-");
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(output) = Command::new("/usr/bin/defaults")
            .args(["read", "-g", "AppleLanguages"])
            .output()
        {
            if output.status.success() {
                let text = String::from_utf8_lossy(&output.stdout);
                for line in text.lines() {
                    let trimmed = line.trim().trim_matches(|c| c == '"' || c == ',' || c == '(' || c == ')');
                    if !trimmed.is_empty() {
                        return trimmed.replace('_', "-");
                    }
                }
            }
        }
    }
    #[cfg(windows)]
    {
        #[link(name = "kernel32")]
        extern "system" {
            fn GetUserDefaultLocaleName(lp_locale_name: *mut u16, cch_locale_name: i32) -> i32;
        }
        let mut buf = [0u16; 85];
        let len = unsafe { GetUserDefaultLocaleName(buf.as_mut_ptr(), buf.len() as i32) };
        if len > 1 && (len as usize) <= buf.len() {
            let locale = String::from_utf16_lossy(&buf[..(len as usize - 1)]);
            let trimmed = locale.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    "en-US".to_string()
}

fn detect_system_locale() -> String {
    SYSTEM_LOCALE_CACHE
        .get_or_init(detect_system_locale_uncached)
        .clone()
}

fn initial_browser_bridge_status() -> BrowserBridgeStatus {
    let prefs = current_browser_preferences();
    BrowserBridgeStatus {
        chrome_detected: false,
        chrome_path: None,
        chrome_version: None,
        detected_browsers: Vec::new(),
        selected_browser_id: prefs.selected_browser_id,
        custom_browser_path: prefs.custom_browser_path,
        active_browser_id: None,
        active_browser_name: None,
        active_extensions_url: None,
        daemon_running: false,
        daemon_version: None,
        daemon_port: OPENCLI_DAEMON_PORT,
        daemon_start_error: None,
        extension_connected: false,
        extension_version: None,
        profiles_connected: 0,
        last_error: None,
    }
}

fn browser_bridge_state() -> &'static Mutex<BrowserBridgeStatus> {
    BROWSER_BRIDGE_STATE.get_or_init(|| Mutex::new(initial_browser_bridge_status()))
}

fn register_child(pid: u32) {
    if let Ok(mut children) = active_children().lock() {
        children.push(pid);
    }
}

fn unregister_child(pid: u32) {
    if let Ok(mut children) = active_children().lock() {
        children.retain(|existing| *existing != pid);
    }
}

fn configure_child_process_group(command: &mut Command) -> &mut Command {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Put each spawned child into its own process group using safe stdlib
        // `process_group(0)` (preserves `posix_spawn` on macOS) so timeout/cancel
        // can terminate the entire descendant tree (`kill(-pid, ...)`).
        command.process_group(0);
    }
    command
}

fn kill_pid(pid: u32) {
    #[cfg(windows)]
    {
        if pid == 0 {
            return;
        }
        let mut command = Command::new("taskkill");
        let _ = hide_windows_console(&mut command)
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .status();
    }

    #[cfg(unix)]
    {
        // Guard against PID 0 (own process group), PID 1, or i32 overflow (-1 = all processes).
        if pid <= 1 || pid > libc::pid_t::MAX as u32 {
            return;
        }
        let pgid = -(pid as libc::pid_t);
        unsafe {
            // Try killing the entire process group first, then fall back to direct PID.
            if libc::kill(pgid, libc::SIGTERM) != 0 {
                let _ = libc::kill(pid as libc::pid_t, libc::SIGTERM);
            }
        }
    }
}

fn force_kill_pid(pid: u32) {
    #[cfg(windows)]
    {
        kill_pid(pid);
    }

    #[cfg(unix)]
    {
        if pid <= 1 || pid > libc::pid_t::MAX as u32 {
            return;
        }
        let pgid = -(pid as libc::pid_t);
        unsafe {
            if libc::kill(pgid, libc::SIGKILL) != 0 {
                let _ = libc::kill(pid as libc::pid_t, libc::SIGKILL);
            }
        }
    }
}

fn kill_active_children() {
    let pids = active_children()
        .lock()
        .map(|children| children.clone())
        .unwrap_or_default();
    for pid in pids {
        kill_pid(pid);
    }
    if let Ok(mut children) = active_children().lock() {
        children.clear();
    }
}

fn current_platform() -> &'static str {
    #[cfg(windows)]
    {
        "windows"
    }
    #[cfg(target_os = "macos")]
    {
        "macos"
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        "linux"
    }
}

fn user_home_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(value) = std::env::var_os("USERPROFILE") {
            return PathBuf::from(value);
        }
    }
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home
}

fn app_environment_blocking() -> AppEnvironment {
    let home = user_home_dir();
    AppEnvironment {
        platform: current_platform().to_string(),
        system_locale: detect_system_locale(),
        capabilities: AppCapabilities {
            keep_awake: cfg!(target_os = "macos"),
            privileged_uninstall: cfg!(target_os = "macos"),
        },
        skill_targets: SkillTargetPaths {
            claude: home.join(".claude").join("skills").display().to_string(),
            agents: home.join(".agents").join("skills").display().to_string(),
        },
    }
}

fn support_dir() -> PathBuf {
    #[cfg(windows)]
    {
        let base = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(user_home_dir);
        return base.join(SUPPORT_DIR_NAME);
    }

    #[cfg(not(windows))]
    {
        let home = user_home_dir();
        home.join("Library")
            .join("Application Support")
            .join(SUPPORT_DIR_NAME)
    }
}

fn backup_dir() -> PathBuf {
    #[cfg(windows)]
    {
        return support_dir().join("cli-backups");
    }

    #[cfg(not(windows))]
    {
        // System-level path matches the pkg preinstall hook so both install paths
        // (.pkg installer and in-app Install/Repair) write CLI backups to the same
        // location; users see one history when troubleshooting.
        PathBuf::from("/Library/Application Support/BrowserBridge/cli-backups")
    }
}

fn expected_cli_path() -> PathBuf {
    #[cfg(windows)]
    {
        let base = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(user_home_dir);
        return base
            .join("Microsoft")
            .join("WindowsApps")
            .join(WINDOWS_CLI_SHIM_FILE);
    }

    #[cfg(not(windows))]
    {
        PathBuf::from(MACOS_EXPECTED_CLI_PATH)
    }
}

fn expected_cli_path_string() -> String {
    expected_cli_path().to_string_lossy().to_string()
}

#[cfg(windows)]
fn control_port_path() -> PathBuf {
    support_dir().join(CONTROL_PORT_FILE)
}

#[cfg(windows)]
fn control_token_path() -> PathBuf {
    support_dir().join(CONTROL_TOKEN_FILE)
}

#[cfg(windows)]
fn read_control_token() -> Option<String> {
    fs::read_to_string(control_token_path())
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[cfg(windows)]
fn read_control_port() -> Option<u16> {
    fs::read_to_string(control_port_path())
        .ok()
        .and_then(|content| content.trim().parse::<u16>().ok())
}

fn socket_path() -> PathBuf {
    support_dir().join(CONTROL_SOCKET_FILE)
}

fn socket_endpoint() -> String {
    #[cfg(windows)]
    {
        let port = read_control_port().unwrap_or(APP_SERVER_PORT_START);
        return format!("tcp://{SERVER_HOST}:{port}");
    }

    #[cfg(not(windows))]
    {
        format!("unix://{}", socket_path().display())
    }
}

fn opencli_runtime_dir() -> PathBuf {
    support_dir().join("opencli-runtime")
}

fn bundled_resource_dir_from_exe(exe: &Path) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        // Tauri v2 NSIS installs bundle resources directly next to opencli-app.exe
        // (`$INSTDIR\node_modules\...`).
        return exe.parent().map(Path::to_path_buf);
    }

    #[cfg(not(windows))]
    {
        exe.parent()
            .and_then(Path::parent)
            .map(|contents_dir| contents_dir.join("Resources"))
    }
}

fn bundled_node_binary_from_exe(exe: &Path) -> Option<PathBuf> {
    bundled_resource_dir_from_exe(exe).map(|resources| {
        #[cfg(windows)]
        {
            resources.join("node_modules/node/bin/node.exe")
        }
        #[cfg(not(windows))]
        {
            resources.join("node_modules/node/bin/node")
        }
    })
}

#[cfg(not(windows))]
fn bundled_uninstall_script_from_exe(exe: &Path) -> Option<PathBuf> {
    bundled_resource_dir_from_exe(exe).map(|resources| resources.join("uninstall.sh"))
}

#[cfg(not(windows))]
fn uninstall_script_path() -> Result<PathBuf, String> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(script) = bundled_uninstall_script_from_exe(&exe) {
            if script.is_file() {
                return Ok(script);
            }
        }
    }

    #[cfg(debug_assertions)]
    {
        let dev_script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("uninstall.sh");
        if dev_script.is_file() {
            return Ok(dev_script);
        }
    }

    Err("bundled uninstall.sh was not found".to_string())
}

fn opencli_npm_package_entry(root: &Path) -> PathBuf {
    root.join("node_modules")
        .join("@jackwener")
        .join("opencli")
        .join("dist")
        .join("src")
        .join("main.js")
}

fn install_receipt_path() -> PathBuf {
    #[cfg(windows)]
    {
        return support_dir().join("install-receipt.json");
    }

    #[cfg(not(windows))]
    {
        PathBuf::from("/Library/Application Support/BrowserBridge/install-receipt.json")
    }
}

fn state_snapshot_path() -> PathBuf {
    support_dir().join("state.json")
}

fn initial_settings_marker_path() -> PathBuf {
    support_dir().join("initial-settings-shown")
}

fn auth_refresh_config_path() -> PathBuf {
    support_dir().join("auth-refresh-config.json")
}

fn auth_refresh_run_state_path() -> PathBuf {
    support_dir().join("auth-refresh-state.json")
}

fn keep_awake_config_path() -> PathBuf {
    support_dir().join("keep-awake-config.json")
}

fn keep_awake_state_path() -> PathBuf {
    #[cfg(windows)]
    {
        return support_dir().join("keep-awake-state.json");
    }

    #[cfg(not(windows))]
    {
        PathBuf::from("/Library/Application Support/BrowserBridge/keep-awake-state.json")
    }
}

fn account_archive_db_path() -> PathBuf {
    support_dir().join("account-archive.sqlite3")
}

fn keep_awake_helper_binary_path() -> PathBuf {
    PathBuf::from("/Library/PrivilegedHelperTools/com.opencli.browserbridge.keepawake")
}

#[cfg(not(windows))]
fn user_launch_agents_dir() -> PathBuf {
    user_home_dir().join("Library").join("LaunchAgents")
}

#[cfg(not(windows))]
fn autostart_plist_path() -> PathBuf {
    user_launch_agents_dir().join(format!("{AUTOSTART_LABEL}.plist"))
}

#[cfg(windows)]
fn autostart_registry_key() -> &'static str {
    r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run"
}

#[cfg(windows)]
fn autostart_registry_value() -> &'static str {
    APP_NAME
}

fn app_executable_path() -> PathBuf {
    std::env::current_exe().unwrap_or_else(|_| {
        PathBuf::from("/Applications/OpenCLIApp.app/Contents/MacOS/opencli-app")
    })
}

fn app_log_dir() -> PathBuf {
    #[cfg(windows)]
    {
        support_dir().join("logs")
    }
    #[cfg(target_os = "macos")]
    {
        user_home_dir()
            .join("Library")
            .join("Logs")
            .join(SUPPORT_DIR_NAME)
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        support_dir().join("logs")
    }
}

fn runtime_resources_root() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(resources) = bundled_resource_dir_from_exe(&exe) {
            return resources.join("node_modules");
        }
    }
    PathBuf::from("(unknown)")
}

fn read_install_receipt() -> Option<InstallReceipt> {
    let content = fs::read_to_string(install_receipt_path()).ok()?;
    serde_json::from_str(&content).ok()
}

fn read_auth_refresh_config_unlocked() -> AuthRefreshConfig {
    fs::read_to_string(auth_refresh_config_path())
        .ok()
        .and_then(|content| serde_json::from_str::<AuthRefreshConfig>(&content).ok())
        .unwrap_or_default()
}

fn read_auth_refresh_config() -> AuthRefreshConfig {
    let _guard = AUTH_REFRESH_IO_LOCK.get_or_init(|| Mutex::new(())).lock().ok();
    read_auth_refresh_config_unlocked()
}

fn write_auth_refresh_config_unlocked(config: &AuthRefreshConfig) -> Result<(), String> {
    let payload = serde_json::to_vec_pretty(config).map_err(|e| e.to_string())?;
    atomic_write_bytes(&auth_refresh_config_path(), &payload)
}

fn update_auth_refresh_config<F>(mutate: F) -> Result<AuthRefreshConfig, String>
where
    F: FnOnce(&mut AuthRefreshConfig),
{
    let _guard = AUTH_REFRESH_IO_LOCK.get_or_init(|| Mutex::new(())).lock().ok();
    let mut config = read_auth_refresh_config_unlocked();
    mutate(&mut config);
    write_auth_refresh_config_unlocked(&config)?;
    Ok(config)
}

fn read_auth_refresh_run_state_unlocked() -> AuthRefreshRunState {
    fs::read_to_string(auth_refresh_run_state_path())
        .ok()
        .and_then(|content| serde_json::from_str::<AuthRefreshRunState>(&content).ok())
        .unwrap_or_default()
}

fn read_auth_refresh_run_state() -> AuthRefreshRunState {
    let _guard = AUTH_REFRESH_IO_LOCK.get_or_init(|| Mutex::new(())).lock().ok();
    read_auth_refresh_run_state_unlocked()
}

fn write_auth_refresh_run_state_unlocked(state: &AuthRefreshRunState) -> Result<(), String> {
    let payload = serde_json::to_vec_pretty(state).map_err(|e| e.to_string())?;
    atomic_write_bytes(&auth_refresh_run_state_path(), &payload)
}

fn update_auth_refresh_run_state<F>(mutate: F) -> Result<AuthRefreshRunState, String>
where
    F: FnOnce(&mut AuthRefreshRunState),
{
    let _guard = AUTH_REFRESH_IO_LOCK.get_or_init(|| Mutex::new(())).lock().ok();
    let mut state = read_auth_refresh_run_state_unlocked();
    mutate(&mut state);
    write_auth_refresh_run_state_unlocked(&state)?;
    Ok(state)
}

/// Safely decode a JSON array from OpenCLI `-f json` stdout, accepting either a
/// raw JSON array `[...]` or the canonical wire envelope `{"ok":true,"data":[...]}`
/// even when preceded by CLI preamble lines (e.g. `[INFO] ...`) or followed by
/// trailing text (e.g. `Update available [v2.0.0]`).
fn extract_json_array_or_envelope<T: serde::de::DeserializeOwned>(stdout: &str) -> Option<Vec<T>> {
    fn decode_value<T: serde::de::DeserializeOwned>(value: serde_json::Value) -> Option<Vec<T>> {
        match value {
            serde_json::Value::Array(_) => serde_json::from_value::<Vec<T>>(value).ok(),
            serde_json::Value::Object(mut map) => {
                let data = map.remove("data")?;
                serde_json::from_value::<Vec<T>>(data).ok()
            }
            _ => None,
        }
    }

    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) {
        if let Some(decoded) = decode_value(value) {
            return Some(decoded);
        }
    }

    // Forward scan over line starts first, then inline `{`/`[` positions, using
    // serde_json's streaming Deserializer so we parse the outermost top-level JSON
    // value in O(N), ignore trailing non-JSON text, and never match nested sub-arrays
    // (such as `"warnings":[]`) ahead of the outer envelope.
    let mut line_starts = Vec::new();
    let mut inline_starts = Vec::new();
    for (idx, ch) in trimmed.char_indices() {
        if ch != '{' && ch != '[' {
            continue;
        }
        if idx == 0 || trimmed.as_bytes()[idx - 1] == b'\n' {
            line_starts.push(idx);
        } else {
            inline_starts.push(idx);
        }
    }
    for start in line_starts.into_iter().chain(inline_starts) {
        let mut stream =
            serde_json::Deserializer::from_str(&trimmed[start..]).into_iter::<serde_json::Value>();
        if let Some(Ok(value)) = stream.next() {
            if let Some(decoded) = decode_value(value) {
                return Some(decoded);
            }
        }
    }
    None
}

fn parse_auth_status_sites(stdout: &str) -> Vec<AuthLoggedInSite> {
    extract_json_array_or_envelope::<AuthLoggedInSite>(stdout)
        .unwrap_or_default()
        .into_iter()
        .filter(|entry| !entry.site.trim().is_empty())
        .collect()
}

fn parse_auth_refresh_rows(stdout: &str) -> Vec<AuthRefreshCommandRow> {
    extract_json_array_or_envelope::<AuthRefreshCommandRow>(stdout)
        .unwrap_or_default()
        .into_iter()
        .filter(|entry| !entry.site.trim().is_empty())
        .collect()
}

fn auth_status_response(timeout_ms: u64) -> CommandRunResponse {
    let cwd = std::env::current_dir()
        .unwrap_or_else(|_| support_dir())
        .to_string_lossy()
        .to_string();
    run_opencli_runtime(&CommandRunRequest {
        args: vec![
            "auth".to_string(),
            "status".to_string(),
            "--only".to_string(),
            "logged-in".to_string(),
            "-f".to_string(),
            "json".to_string(),
        ],
        cwd,
        stdin: Vec::new(),
        timeout_ms: Some(timeout_ms),
        env: BTreeMap::new(),
    })
}

fn auth_refresh_site_response(site: &str, timeout_ms: u64) -> CommandRunResponse {
    let cwd = std::env::current_dir()
        .unwrap_or_else(|_| support_dir())
        .to_string_lossy()
        .to_string();
    run_opencli_runtime(&CommandRunRequest {
        args: vec![
            "auth".to_string(),
            "refresh".to_string(),
            "--site".to_string(),
            site.to_string(),
            "--all".to_string(),
            "--timeout".to_string(),
            "30".to_string(),
            "-f".to_string(),
            "json".to_string(),
        ],
        cwd,
        stdin: Vec::new(),
        timeout_ms: Some(timeout_ms),
        env: BTreeMap::new(),
    })
}

fn read_logged_in_sites() -> Vec<AuthLoggedInSite> {
    let response = auth_status_response(15_000);
    if response.exit_code != 0 {
        return Vec::new();
    }
    parse_auth_status_sites(&response.stdout)
}

fn auth_refresh_run_once_blocking() -> AuthRefreshRunState {
    let config = read_auth_refresh_config();
    if !config.enabled {
        return read_auth_refresh_run_state();
    }

    let started_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or_default();
    let started_ts = timestamp_from_unix_secs(started_secs);

    let response = auth_status_response(60_000);
    if response.exit_code != 0 {
        let summary = format!(
            "auth status failed: {}",
            response
                .stderr
                .trim()
                .lines()
                .next()
                .unwrap_or("unknown error")
        );
        return update_auth_refresh_run_state(|state| {
            state.last_full_run = Some(started_ts.clone());
            state.last_full_run_summary = Some(summary);
        })
        .unwrap_or_else(|_| read_auth_refresh_run_state());
    }

    let sites = parse_auth_status_sites(&response.stdout);
    update_auth_refresh_run_state(|state| {
        state.last_full_run = Some(started_ts.clone());
        let mut touched = 0_u32;
        for site in sites {
            if config.per_site_enabled.get(&site.site) == Some(&false) {
                continue;
            }
            let message = site.identity.or(site.checked);
            state.per_site.insert(
                site.site,
                AuthRefreshSiteEntry {
                    last_attempt: Some(started_ts.clone()),
                    last_touched: Some(started_ts.clone()),
                    status: Some("refreshed".to_string()),
                    message,
                    consecutive_failures: 0,
                },
            );
            touched += 1;
        }
        state.last_full_run_summary = Some(format!("{touched} refreshed"));
    })
    .unwrap_or_else(|_| read_auth_refresh_run_state())
}

fn auth_refresh_update_site_state(
    state: &mut AuthRefreshRunState,
    site: String,
    status: String,
    message: Option<String>,
    now_secs: u64,
) -> AuthRefreshSiteEntry {
    let previous = state.per_site.get(&site).cloned().unwrap_or_default();
    let last_attempt = timestamp_from_unix_secs(now_secs);
    let success = status == "touched" || status == "refreshed";
    let next = AuthRefreshSiteEntry {
        last_attempt: Some(last_attempt.clone()),
        last_touched: if success {
            Some(last_attempt)
        } else {
            previous.last_touched
        },
        status: Some(status.clone()),
        message,
        consecutive_failures: if status == "error" {
            previous.consecutive_failures.saturating_add(1)
        } else {
            0
        },
    };
    state.per_site.insert(site, next.clone());
    next
}

fn auth_refresh_run_site_blocking(site: String) -> Result<AuthRefreshRunState, String> {
    let site = site.trim().to_string();
    if site.is_empty() {
        return Err("Site is required.".to_string());
    }

    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or_default();

    let response = auth_refresh_site_response(&site, 60_000);
    if response.exit_code != 0 {
        let message = response
            .stderr
            .trim()
            .lines()
            .next()
            .filter(|line| !line.is_empty())
            .unwrap_or("auth refresh failed")
            .to_string();
        let _ = update_auth_refresh_run_state(|state| {
            auth_refresh_update_site_state(
                state,
                site,
                "error".to_string(),
                Some(message.clone()),
                now_secs,
            );
        });
        return Err(message);
    }

    let rows = parse_auth_refresh_rows(&response.stdout);
    let Some(row) = rows.into_iter().find(|row| row.site == site) else {
        let message = format!("No auth refresh result returned for site: {site}");
        let _ = update_auth_refresh_run_state(|state| {
            auth_refresh_update_site_state(
                state,
                site,
                "error".to_string(),
                Some(message.clone()),
                now_secs,
            );
        });
        return Err(message);
    };

    let status = if row.status.is_empty() {
        "error".to_string()
    } else if row.status == "skipped" {
        "pending".to_string()
    } else {
        row.status
    };
    let message = (!row.error.trim().is_empty()).then(|| row.error.trim().to_string());
    let state = update_auth_refresh_run_state(|state| {
        auth_refresh_update_site_state(state, site, status.clone(), message.clone(), now_secs);
    })?;

    if status == "error" {
        return Err(message.unwrap_or_else(|| "auth refresh failed".to_string()));
    }

    Ok(state)
}

fn start_auth_refresh_loop() {
    thread::spawn(|| {
        while !is_shutting_down() {
            if !is_uninstall_in_progress() {
                let config = read_auth_refresh_config();
                if config.enabled {
                    if let Some((today_key, hour, minute)) = current_local_day_hour_minute() {
                        let (target_h, target_m) =
                            parse_schedule_time_or_noon(&config.schedule_time);
                        let state = read_auth_refresh_run_state();
                        let past_target =
                            hour > target_h || (hour == target_h && minute >= target_m);
                        if past_target && !auth_refresh_already_ran_today(&state, today_key) {
                            let _ = auth_refresh_run_once_blocking();
                        }
                    }
                }
            }
            thread::sleep(AUTH_REFRESH_LOOP_INTERVAL);
        }
    });
}

fn build_auth_refresh_snapshot() -> AuthRefreshSnapshot {
    AuthRefreshSnapshot {
        schema_version: 1,
        config: read_auth_refresh_config(),
        run_state: read_auth_refresh_run_state(),
    }
}

fn read_keep_awake_config() -> KeepAwakeConfig {
    fs::read_to_string(keep_awake_config_path())
        .ok()
        .and_then(|content| serde_json::from_str::<KeepAwakeConfig>(&content).ok())
        .unwrap_or_default()
}

fn write_keep_awake_config(config: &KeepAwakeConfig) -> Result<(), String> {
    let payload = serde_json::to_vec_pretty(config).map_err(|e| e.to_string())?;
    atomic_write_bytes(&keep_awake_config_path(), &payload)
}

fn read_keep_awake_state() -> Option<KeepAwakeState> {
    fs::read_to_string(keep_awake_state_path())
        .ok()
        .and_then(|content| serde_json::from_str::<KeepAwakeState>(&content).ok())
}

fn build_keep_awake_snapshot() -> KeepAwakeSnapshot {
    KeepAwakeSnapshot {
        schema_version: 1,
        config: read_keep_awake_config(),
        state: read_keep_awake_state(),
        helper_installed: cfg!(not(windows)) && keep_awake_helper_binary_path().exists(),
    }
}

fn detect_install_method() -> InstallInfo {
    let receipt = read_install_receipt();
    let method = match &receipt {
        Some(r) => r.installed_by.clone(),
        None => {
            // No receipt + .app under /Applications => dragged DMG; otherwise dev.
            std::env::current_exe()
                .ok()
                .and_then(|p| p.to_str().map(|s| s.to_string()))
                .map(|path| {
                    if path.starts_with("/Applications/") {
                        "dmg".to_string()
                    } else {
                        "dev".to_string()
                    }
                })
                .unwrap_or_else(|| "dev".to_string())
        }
    };
    InstallInfo { method, receipt }
}

fn current_timestamp_iso() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default();
    // Simple seconds-since-epoch; full ISO-8601 would need chrono. Keeping the
    // dependency surface minimal.
    format!("@{secs}")
}

fn timestamp_from_unix_secs(secs: u64) -> String {
    format!("@{secs}")
}

fn parse_timestamp_secs(value: &str) -> Option<u64> {
    value.strip_prefix('@')?.parse::<u64>().ok()
}

#[cfg(windows)]
fn windows_systemtime_day_key(year: u16, month: u16, day: u16) -> i32 {
    i32::from(year) * 10000 + i32::from(month) * 100 + i32::from(day)
}

#[cfg(windows)]
fn windows_local_time_for_unix_secs(secs: u64) -> Option<(i32, i32, i32)> {
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct FileTime {
        dw_low_date_time: u32,
        dw_high_date_time: u32,
    }
    #[repr(C)]
    #[derive(Default)]
    struct SystemTimeWin {
        w_year: u16,
        w_month: u16,
        w_day_of_week: u16,
        w_day: u16,
        w_hour: u16,
        w_minute: u16,
        w_second: u16,
        w_milliseconds: u16,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn FileTimeToLocalFileTime(lp_file_time: *const FileTime, lp_local: *mut FileTime) -> i32;
        fn FileTimeToSystemTime(lp_file_time: *const FileTime, lp_sys: *mut SystemTimeWin) -> i32;
    }
    // Windows FILETIME epoch starts 1601-01-01 (11644473600s before 1970-01-01) in 100ns ticks.
    let ticks = secs.checked_add(11_644_473_600)?.checked_mul(10_000_000)?;
    let utc = FileTime {
        dw_low_date_time: (ticks & 0xffff_ffff) as u32,
        dw_high_date_time: (ticks >> 32) as u32,
    };
    let mut local = FileTime {
        dw_low_date_time: 0,
        dw_high_date_time: 0,
    };
    let mut st = SystemTimeWin::default();
    unsafe {
        if FileTimeToLocalFileTime(&utc, &mut local) == 0 {
            return None;
        }
        if FileTimeToSystemTime(&local, &mut st) == 0 {
            return None;
        }
    }
    Some((
        windows_systemtime_day_key(st.w_year, st.w_month, st.w_day),
        i32::from(st.w_hour),
        i32::from(st.w_minute),
    ))
}

fn local_day_key_from_secs(secs: u64) -> Option<i32> {
    #[cfg(windows)]
    {
        return windows_local_time_for_unix_secs(secs).map(|(day, _, _)| day);
    }

    #[cfg(not(windows))]
    {
        let timestamp = secs as libc::time_t;
        let mut tm = std::mem::MaybeUninit::<libc::tm>::uninit();
        let ptr = unsafe { libc::localtime_r(&timestamp, tm.as_mut_ptr()) };
        if ptr.is_null() {
            return None;
        }
        let tm = unsafe { tm.assume_init() };
        Some((tm.tm_year + 1900) * 1000 + tm.tm_yday)
    }
}

fn current_local_day_hour_minute() -> Option<(i32, i32, i32)> {
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs();
    #[cfg(windows)]
    {
        return windows_local_time_for_unix_secs(secs);
    }

    #[cfg(not(windows))]
    {
        let timestamp = secs as libc::time_t;
        let mut tm = std::mem::MaybeUninit::<libc::tm>::uninit();
        let ptr = unsafe { libc::localtime_r(&timestamp, tm.as_mut_ptr()) };
        if ptr.is_null() {
            return None;
        }
        let tm = unsafe { tm.assume_init() };
        Some((
            (tm.tm_year + 1900) * 1000 + tm.tm_yday,
            tm.tm_hour,
            tm.tm_min,
        ))
    }
}

/// Parse a "HH:MM" string into (hour, minute) tuple. Falls back to
/// (12, 0) for malformed input so the runner never starves the user.
fn parse_schedule_time_or_noon(raw: &str) -> (i32, i32) {
    parse_canonical_schedule_time(raw)
        .map(|(hour, minute)| (i32::from(hour), i32::from(minute)))
        .unwrap_or((12, 0))
}

fn parse_canonical_schedule_time(raw: &str) -> Result<(u8, u8), String> {
    let mut parts = raw.split(':');
    let hour_raw = parts.next();
    let minute_raw = parts.next();
    let extra = parts.next();
    let (Some(hour_raw), Some(minute_raw), None) = (hour_raw, minute_raw, extra) else {
        return Err(format!("Invalid schedule time: {raw}. Expected HH:MM"));
    };
    if hour_raw.len() != 2 || minute_raw.len() != 2 {
        return Err(format!("Invalid schedule time: {raw}. Expected HH:MM"));
    }
    let hour = hour_raw
        .parse::<u8>()
        .map_err(|_| format!("Invalid schedule time: {raw}. Expected HH:MM"))?;
    let minute = minute_raw
        .parse::<u8>()
        .map_err(|_| format!("Invalid schedule time: {raw}. Expected HH:MM"))?;
    if hour > 23 || minute > 59 {
        return Err(format!(
            "Invalid schedule time: {raw}. Hours 0-23, minutes 0-59"
        ));
    }
    Ok((hour, minute))
}

fn auth_refresh_already_ran_today(state: &AuthRefreshRunState, today_key: i32) -> bool {
    state
        .last_full_run
        .as_deref()
        .and_then(parse_timestamp_secs)
        .and_then(local_day_key_from_secs)
        .is_some_and(|key| key == today_key)
}

fn build_state_snapshot() -> StateSnapshot {
    let server = server_state()
        .lock()
        .map(|state| state.clone())
        .unwrap_or_else(|_| initial_server_state());
    let cli = cli_status();
    let runtime = runtime_status();
    let browser_bridge = cached_browser_bridge_status();
    let install = detect_install_method();
    let auth_refresh = build_auth_refresh_snapshot();
    let keep_awake = build_keep_awake_snapshot();

    StateSnapshot {
        schema_version: 1,
        written_at: current_timestamp_iso(),
        app_version: APP_VERSION.to_string(),
        environment: app_environment_blocking(),
        install,
        cli,
        server: ServerStatus {
            status: server.status,
            endpoint: server.endpoint,
            pid: server.pid,
        },
        runtime,
        browser_bridge,
        auth_refresh,
        keep_awake,
        settings: SettingsSnapshot {
            cli_backup_dir: backup_dir().to_string_lossy().to_string(),
            runtime_resources_dir: runtime_resources_root().to_string_lossy().to_string(),
            server_endpoint: socket_endpoint(),
            server_socket_path: socket_path().to_string_lossy().to_string(),
            state_path: state_snapshot_path().to_string_lossy().to_string(),
            install_receipt_path: install_receipt_path().to_string_lossy().to_string(),
        },
    }
}

fn write_state_snapshot(snapshot: &StateSnapshot) -> Result<(), String> {
    let payload = serde_json::to_vec_pretty(snapshot).map_err(|e| e.to_string())?;
    atomic_write_bytes(&state_snapshot_path(), &payload)
}

#[cfg(not(windows))]
fn xml_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[cfg(not(windows))]
fn autostart_launch_domain() -> String {
    let uid = unsafe { libc::getuid() };
    format!("gui/{uid}")
}

#[cfg(not(windows))]
fn autostart_plist_content(app_path: &Path) -> String {
    let stdout_path = app_log_dir().join("autostart.out.log");
    let stderr_path = app_log_dir().join("autostart.err.log");
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{app_path}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>StandardOutPath</key>
  <string>{stdout_path}</string>
  <key>StandardErrorPath</key>
  <string>{stderr_path}</string>
</dict>
</plist>
"#,
        label = xml_escape(AUTOSTART_LABEL),
        app_path = xml_escape(&app_path.to_string_lossy()),
        stdout_path = xml_escape(&stdout_path.to_string_lossy()),
        stderr_path = xml_escape(&stderr_path.to_string_lossy()),
    )
}

#[cfg(not(windows))]
fn autostart_launchctl_loaded() -> bool {
    Command::new("/bin/launchctl")
        .args([
            "print",
            &format!("{}/{}", autostart_launch_domain(), AUTOSTART_LABEL),
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

#[cfg(not(windows))]
fn autostart_bootout() {
    let _ = Command::new("/bin/launchctl")
        .args([
            "bootout",
            &autostart_launch_domain(),
            &autostart_plist_path().to_string_lossy(),
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(not(windows))]
fn autostart_bootstrap() -> Result<(), String> {
    let output = Command::new("/bin/launchctl")
        .args([
            "bootstrap",
            &autostart_launch_domain(),
            &autostart_plist_path().to_string_lossy(),
        ])
        .output()
        .map_err(|error| format!("Failed to run launchctl bootstrap: {error}"))?;
    if output.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        Err(if stderr.is_empty() {
            format!("launchctl bootstrap exited with status {}", output.status)
        } else {
            stderr
        })
    }
}

#[cfg(windows)]
fn autostart_registry_command(app_path: &Path) -> String {
    format!("\"{}\"", app_path.to_string_lossy())
}

#[cfg(windows)]
fn parse_autostart_registry_value(stdout: &str, value_name: &str) -> Option<String> {
    for line in stdout.lines() {
        let trimmed = line.trim_start();
        let Some(rest) = trimmed.strip_prefix(value_name) else {
            continue;
        };
        let rest = rest.trim_start();
        let Some(value) = rest.strip_prefix("REG_SZ") else {
            continue;
        };
        return Some(value.trim().to_string());
    }
    None
}

#[cfg(windows)]
fn read_autostart_registry_value() -> Option<String> {
    let mut command = Command::new("reg");
    let output = hide_windows_console(&mut command)
        .args([
            "query",
            autostart_registry_key(),
            "/v",
            autostart_registry_value(),
        ])
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_autostart_registry_value(&stdout, autostart_registry_value())
}

#[cfg(windows)]
fn autostart_registry_value_matches_app(value: &str, app_path: &Path) -> bool {
    value == autostart_registry_command(app_path)
}

#[cfg(windows)]
fn autostart_registry_enabled() -> bool {
    let app_path = app_executable_path();
    read_autostart_registry_value()
        .map(|value| autostart_registry_value_matches_app(&value, &app_path))
        .unwrap_or(false)
}

fn read_autostart_status_with_message(status: &str, message: String) -> AutostartStatus {
    #[cfg(windows)]
    {
        let enabled = autostart_registry_enabled();
        return AutostartStatus {
            enabled,
            loaded: enabled,
            label: autostart_registry_value().to_string(),
            plist_path: format!(
                "{}\\{}",
                autostart_registry_key(),
                autostart_registry_value()
            ),
            app_path: app_executable_path().to_string_lossy().to_string(),
            status: status.to_string(),
            message,
        };
    }

    #[cfg(not(windows))]
    let plist_path = autostart_plist_path();
    #[cfg(not(windows))]
    AutostartStatus {
        enabled: plist_path.is_file(),
        loaded: autostart_launchctl_loaded(),
        label: AUTOSTART_LABEL.to_string(),
        plist_path: plist_path.to_string_lossy().to_string(),
        app_path: app_executable_path().to_string_lossy().to_string(),
        status: status.to_string(),
        message,
    }
}

fn autostart_status_blocking() -> AutostartStatus {
    read_autostart_status_with_message("ok", "Autostart status read.".to_string())
}

fn autostart_set_enabled_blocking(enabled: bool) -> AutostartStatus {
    #[cfg(windows)]
    {
        let app_path = app_executable_path();
        let mut command = Command::new("reg");
        let output = if enabled {
            hide_windows_console(&mut command)
                .args([
                    "add",
                    autostart_registry_key(),
                    "/v",
                    autostart_registry_value(),
                    "/t",
                    "REG_SZ",
                    "/d",
                    &autostart_registry_command(&app_path),
                    "/f",
                ])
                .output()
        } else {
            hide_windows_console(&mut command)
                .args([
                    "delete",
                    autostart_registry_key(),
                    "/v",
                    autostart_registry_value(),
                    "/f",
                ])
                .output()
        };

        return match output {
            Ok(output) if output.status.success() => read_autostart_status_with_message(
                if enabled { "enabled" } else { "disabled" },
                if enabled {
                    format!("{APP_NAME} will start at login.")
                } else {
                    format!("{APP_NAME} will not start at login.")
                },
            ),
            Ok(output) => {
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
                let message = if stderr.is_empty() { stdout } else { stderr };
                read_autostart_status_with_message(
                    "error",
                    if message.is_empty() {
                        "Failed to update Windows Run registry key.".to_string()
                    } else {
                        message
                    },
                )
            }
            Err(error) => read_autostart_status_with_message(
                "error",
                format!("Failed to run reg.exe: {error}"),
            ),
        };
    }

    #[cfg(not(windows))]
    {
        if enabled {
            let app_path = app_executable_path();
            if let Err(error) = fs::create_dir_all(user_launch_agents_dir()) {
                return read_autostart_status_with_message(
                    "error",
                    format!("Failed to create LaunchAgents directory: {error}"),
                );
            }
            if let Err(error) = fs::create_dir_all(app_log_dir()) {
                return read_autostart_status_with_message(
                    "error",
                    format!("Failed to create log directory: {error}"),
                );
            }
            let payload = autostart_plist_content(&app_path);
            let plist_path = autostart_plist_path();
            let tmp_path = plist_path.with_extension("plist.tmp");
            if let Err(error) = fs::write(&tmp_path, payload) {
                return read_autostart_status_with_message(
                    "error",
                    format!("Failed to write LaunchAgent plist: {error}"),
                );
            }
            if let Err(error) = fs::rename(&tmp_path, &plist_path) {
                let _ = fs::remove_file(&tmp_path);
                return read_autostart_status_with_message(
                    "error",
                    format!("Failed to install LaunchAgent plist: {error}"),
                );
            }
            autostart_bootout();
            match autostart_bootstrap() {
                Ok(()) => read_autostart_status_with_message(
                    "enabled",
                    format!("{APP_NAME} will start at login."),
                ),
                Err(error) => read_autostart_status_with_message(
                    "enabled_pending",
                    format!("LaunchAgent written; launchctl did not load it now: {error}"),
                ),
            }
        } else {
            autostart_bootout();
            match fs::remove_file(autostart_plist_path()) {
                Ok(()) => read_autostart_status_with_message(
                    "disabled",
                    format!("{APP_NAME} will not start at login."),
                ),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    read_autostart_status_with_message(
                        "disabled",
                        format!("{APP_NAME} was not configured to start at login."),
                    )
                }
                Err(error) => read_autostart_status_with_message(
                    "error",
                    format!("Failed to remove LaunchAgent plist: {error}"),
                ),
            }
        }
    }
}

#[tauri::command]
async fn dump_state_snapshot() -> StateSnapshot {
    tauri::async_runtime::spawn_blocking(dump_state_snapshot_blocking)
        .await
        .unwrap_or_else(|_| build_state_snapshot())
}

fn validate_http_url(raw: &str) -> Result<String, String> {
    if raw.chars().any(|ch| ch.is_control() || ch == '\0') {
        return Err("URL contains invalid control characters.".to_string());
    }
    let url = raw.trim();
    if url.is_empty() {
        return Err("URL is required.".to_string());
    }
    if url.len() > 8192 {
        return Err("URL is too long.".to_string());
    }
    if url.chars().any(|ch| {
        ch.is_whitespace() || matches!(ch, '"' | '\\' | '<' | '>' | '`')
    }) {
        return Err("URL contains invalid characters.".to_string());
    }
    let Some((scheme, rest)) = url.split_once("://") else {
        return Err("Only http:// and https:// URLs are supported.".to_string());
    };
    let normalized_scheme = if scheme.eq_ignore_ascii_case("https") {
        "https"
    } else if scheme.eq_ignore_ascii_case("http") {
        "http"
    } else {
        return Err("Only http:// and https:// URLs are supported.".to_string());
    };
    let authority = rest
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("");
    let host_port = authority
        .rsplit_once('@')
        .map(|(_, hp)| hp)
        .unwrap_or(authority);
    let host = if let Some(after_open) = host_port.strip_prefix('[') {
        let Some((ipv6, tail)) = after_open.split_once(']') else {
            return Err("URL has malformed IPv6 host.".to_string());
        };
        if !tail.is_empty() && !tail.starts_with(':') {
            return Err("URL has malformed IPv6 host.".to_string());
        }
        ipv6
    } else {
        host_port.split(':').next().unwrap_or("")
    };
    if host.is_empty() {
        return Err("URL must include a non-empty host.".to_string());
    }
    Ok(format!("{normalized_scheme}://{rest}"))
}

fn open_external_url_blocking(url: String) -> Result<(), String> {
    let url = validate_http_url(&url)?;
    #[cfg(target_os = "macos")]
    {
        let mut child = std::process::Command::new("/usr/bin/open")
            .arg(&url)
            .spawn()
            .map_err(|e| e.to_string())?;
        thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(())
    }
    #[cfg(target_os = "windows")]
    {
        const SW_SHOWNORMAL: i32 = 1;
        #[link(name = "shell32")]
        extern "system" {
            fn ShellExecuteW(
                hwnd: *mut core::ffi::c_void,
                lp_operation: *const u16,
                lp_file: *const u16,
                lp_parameters: *const u16,
                lp_directory: *const u16,
                n_show_cmd: i32,
            ) -> isize;
        }
        let op_wide: Vec<u16> = "open".encode_utf16().chain(std::iter::once(0)).collect();
        let url_wide: Vec<u16> = url.encode_utf16().chain(std::iter::once(0)).collect();
        let result = unsafe {
            ShellExecuteW(
                core::ptr::null_mut(),
                op_wide.as_ptr(),
                url_wide.as_ptr(),
                core::ptr::null(),
                core::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        if result > 32 {
            Ok(())
        } else {
            Err(format!("ShellExecuteW failed with code {result}"))
        }
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let mut child = std::process::Command::new("xdg-open")
            .arg(&url)
            .spawn()
            .map_err(|e| e.to_string())?;
        thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(())
    }
}

// Open a URL in the user's default external browser. Tauri 2 doesn't open
// http(s) hrefs externally by default — without this command an <a> click
// in the WebView either no-ops or steals the webview to the URL.
#[tauri::command]
async fn open_external_url(url: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || open_external_url_blocking(url))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn autostart_status() -> AutostartStatus {
    tauri::async_runtime::spawn_blocking(autostart_status_blocking)
        .await
        .unwrap_or_else(|_| autostart_status_blocking())
}

#[tauri::command]
async fn autostart_set_enabled(enabled: bool) -> AutostartStatus {
    tauri::async_runtime::spawn_blocking(move || autostart_set_enabled_blocking(enabled))
        .await
        .unwrap_or_else(|_| {
            read_autostart_status_with_message("error", "Autostart worker failed.".to_string())
        })
}

fn dump_state_snapshot_blocking() -> StateSnapshot {
    let snapshot = build_state_snapshot();
    let _ = write_state_snapshot(&snapshot);
    snapshot
}

#[tauri::command]
async fn app_environment() -> AppEnvironment {
    tauri::async_runtime::spawn_blocking(app_environment_blocking)
        .await
        .unwrap_or_else(|_| app_environment_blocking())
}

#[tauri::command]
async fn auth_refresh_status() -> AuthRefreshSnapshot {
    tauri::async_runtime::spawn_blocking(build_auth_refresh_snapshot)
        .await
        .unwrap_or_default()
}

#[tauri::command]
async fn auth_logged_in_sites() -> Vec<AuthLoggedInSite> {
    tauri::async_runtime::spawn_blocking(read_logged_in_sites)
        .await
        .unwrap_or_default()
}

#[tauri::command]
async fn auth_refresh_set_enabled(
    app: AppHandle,
    enabled: bool,
) -> Result<AuthRefreshConfig, String> {
    let config =
        tauri::async_runtime::spawn_blocking(move || auth_refresh_set_enabled_blocking(enabled))
            .await
            .map_err(|error| format!("Failed to join auth refresh update task: {error}"))??;
    refresh_tray_menu(&app);
    Ok(config)
}

fn auth_refresh_set_enabled_blocking(enabled: bool) -> Result<AuthRefreshConfig, String> {
    update_auth_refresh_config(|config| {
        config.enabled = enabled;
    })
}

#[tauri::command]
async fn auth_refresh_set_schedule_time(time: String) -> Result<AuthRefreshConfig, String> {
    tauri::async_runtime::spawn_blocking(move || auth_refresh_set_schedule_time_blocking(time))
        .await
        .map_err(|error| format!("Failed to join auth refresh schedule task: {error}"))?
}

fn auth_refresh_set_schedule_time_blocking(time: String) -> Result<AuthRefreshConfig, String> {
    // Validate HH:MM 24-hour format so the core scheduler never has to parse
    // garbage and so UI typos are caught at the entry point.
    parse_canonical_schedule_time(&time)?;
    update_auth_refresh_config(|config| {
        config.schedule_time = time;
    })
}

#[tauri::command]
async fn auth_refresh_set_site_enabled(
    site: String,
    enabled: bool,
) -> Result<AuthRefreshConfig, String> {
    tauri::async_runtime::spawn_blocking(move || {
        auth_refresh_set_site_enabled_blocking(site, enabled)
    })
    .await
    .map_err(|error| format!("Failed to join auth refresh site update task: {error}"))?
}

fn auth_refresh_set_site_enabled_blocking(
    site: String,
    enabled: bool,
) -> Result<AuthRefreshConfig, String> {
    update_auth_refresh_config(|config| {
        set_auth_refresh_site_override(config, site, enabled);
    })
}

fn set_auth_refresh_site_override(config: &mut AuthRefreshConfig, site: String, enabled: bool) {
    if enabled {
        // Missing entries inherit the global enabled state, so only explicit
        // disabled overrides need to persist. Removing true overrides keeps the
        // config bounded as sites disappear or users re-enable them.
        config.per_site_enabled.remove(&site);
    } else {
        config.per_site_enabled.insert(site, false);
    }
}

#[tauri::command]
async fn auth_refresh_run_site(site: String) -> Result<AuthRefreshRunState, String> {
    tauri::async_runtime::spawn_blocking(move || auth_refresh_run_site_blocking(site))
        .await
        .map_err(|error| format!("Failed to join auth refresh site task: {error}"))?
}

#[tauri::command]
async fn keep_awake_status() -> KeepAwakeSnapshot {
    tauri::async_runtime::spawn_blocking(build_keep_awake_snapshot)
        .await
        .unwrap_or_else(|_| build_keep_awake_snapshot())
}

#[tauri::command]
async fn keep_awake_set_enabled(app: AppHandle, enabled: bool) -> Result<KeepAwakeConfig, String> {
    let config =
        tauri::async_runtime::spawn_blocking(move || keep_awake_set_enabled_blocking(enabled))
            .await
            .map_err(|error| format!("Failed to join keep-awake update task: {error}"))??;
    refresh_tray_menu(&app);
    Ok(config)
}

fn keep_awake_set_enabled_blocking(enabled: bool) -> Result<KeepAwakeConfig, String> {
    let config = KeepAwakeConfig { enabled };
    write_keep_awake_config(&config)?;
    Ok(config)
}

fn initial_server_state() -> ServerState {
    ServerState {
        status: "not_started".to_string(),
        endpoint: socket_endpoint(),
        pid: None,
        last_error: None,
    }
}

fn server_state() -> &'static Mutex<ServerState> {
    SERVER_STATE.get_or_init(|| Mutex::new(initial_server_state()))
}

fn is_managed_shim(path: &Path) -> bool {
    read_file_prefix(path, 4096)
        .map(|content| content.contains(SHIM_MARKER) || content.contains(LEGACY_SHIM_MARKER))
        .unwrap_or(false)
}

fn shim_needs_refresh(path: &Path) -> bool {
    if !is_managed_shim(path) {
        return false;
    }
    let expected = shim_source().unwrap_or_default();
    let current = fs::read_to_string(path).unwrap_or_default();
    current != expected
}

fn read_file_prefix(path: &Path, max_bytes: usize) -> Result<String, std::io::Error> {
    let mut file = fs::File::open(path)?;
    let mut buffer = vec![0_u8; max_bytes];
    let bytes_read = file.read(&mut buffer)?;
    buffer.truncate(bytes_read);
    Ok(String::from_utf8_lossy(&buffer).to_string())
}

fn classify_opencli_path(path: Option<&str>) -> String {
    let Some(path) = path else {
        return "missing".to_string();
    };
    let path_obj = Path::new(path);
    if !path_obj.exists() {
        return "missing".to_string();
    }
    if is_managed_shim(path_obj) {
        return "app-managed".to_string();
    }

    let canonical = fs::canonicalize(path_obj)
        .ok()
        .map(|path| path.to_string_lossy().to_string())
        .unwrap_or_else(|| path.to_string());
    let canonical_lower = canonical.to_ascii_lowercase().replace('\\', "/");
    let content = read_file_prefix(path_obj, 4096).unwrap_or_default();
    let first_line = content.lines().next().unwrap_or("");
    let is_node_shebang = first_line.starts_with("#!")
        && (first_line.contains("/node") || first_line.contains(" node"));
    if canonical_lower.contains("/node_modules/")
        || canonical_lower.contains("@jackwener/opencli")
        || canonical_lower.contains("/.bin/opencli")
        || content.contains("@jackwener/opencli")
        || is_node_shebang
    {
        "npm-global".to_string()
    } else {
        "unknown".to_string()
    }
}

fn which_opencli() -> Option<String> {
    find_in_path_first("opencli")
}

fn all_opencli_paths() -> Vec<String> {
    find_in_path_all("opencli")
}

fn paths_equal_for_platform(left: &str, right: &str) -> bool {
    #[cfg(windows)]
    {
        left.replace('/', "\\").eq_ignore_ascii_case(&right.replace('/', "\\"))
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

fn cli_takeover_required(
    expected_installed: bool,
    expected_managed: bool,
    active_path: Option<&str>,
) -> bool {
    let expected = expected_cli_path_string();
    !expected_managed
        && (expected_installed
            || active_path
                .as_ref()
                .is_some_and(|path| !paths_equal_for_platform(path, &expected)))
}

fn which_binary(name: &str) -> Option<String> {
    find_in_path_first(name)
}

fn find_node_binary() -> Option<String> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(path) = bundled_node_binary_from_exe(&exe) {
            if path.exists() {
                return Some(path.to_string_lossy().to_string());
            }
        }
        #[cfg(windows)]
        if let Some(parent) = exe.parent() {
            let legacy = parent.join("resources/node_modules/node/bin/node.exe");
            if legacy.exists() {
                return Some(legacy.to_string_lossy().to_string());
            }
        }
    }

    if let Ok(path) = std::env::var("BROWSERBRIDGE_NODE") {
        if Path::new(&path).exists() {
            return Some(path);
        }
    }

    #[cfg(windows)]
    {
        let mut candidates = vec![
            PathBuf::from(r"C:\Program Files\nodejs\node.exe"),
            PathBuf::from(r"C:\Program Files (x86)\nodejs\node.exe"),
        ];
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
            candidates.push(PathBuf::from(local_app_data).join("Programs/nodejs/node.exe"));
        }
        for path in candidates {
            if path.exists() {
                return Some(path.to_string_lossy().to_string());
            }
        }
    }

    #[cfg(not(windows))]
    {
        for path in [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "/usr/bin/node",
        ] {
            if Path::new(path).exists() {
                return Some(path.to_string());
            }
        }
    }

    which_binary("node")
}

fn push_opencli_entry_candidate(
    candidates: &mut Vec<(String, PathBuf)>,
    kind: &str,
    path: PathBuf,
) {
    if !candidates.iter().any(|(_, existing)| existing == &path) {
        candidates.push((kind.to_string(), path));
    }
}

fn opencli_entry_candidates() -> Vec<(String, PathBuf)> {
    let mut candidates = Vec::new();

    if let Ok(path) = std::env::var("BROWSERBRIDGE_OPENCLI_ENTRY") {
        push_opencli_entry_candidate(&mut candidates, "env-entry", PathBuf::from(path));
    }

    if let Ok(dir) = std::env::var("BROWSERBRIDGE_OPENCLI_DIR") {
        push_opencli_entry_candidate(
            &mut candidates,
            "env-dir",
            PathBuf::from(dir).join("dist/src/main.js"),
        );
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(resources) = bundled_resource_dir_from_exe(&exe) {
            push_opencli_entry_candidate(
                &mut candidates,
                "bundled-resource",
                resources.join("opencli/dist/src/main.js"),
            );
            push_opencli_entry_candidate(
                &mut candidates,
                "bundled-node-module",
                resources.join("node_modules/@jackwener/opencli/dist/src/main.js"),
            );
        }

        for ancestor in exe.ancestors().take(8) {
            push_opencli_entry_candidate(
                &mut candidates,
                "app-npm-package",
                opencli_npm_package_entry(ancestor),
            );
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        push_opencli_entry_candidate(
            &mut candidates,
            "app-npm-package",
            opencli_npm_package_entry(&cwd),
        );
        push_opencli_entry_candidate(
            &mut candidates,
            "repo-vendored",
            cwd.join("opencli-runtime/dist/src/main.js"),
        );
    }

    push_opencli_entry_candidate(
        &mut candidates,
        "managed-runtime",
        opencli_runtime_dir().join("dist/src/main.js"),
    );

    // Monorepo root checkout (OpenCLI/app/src-tauri -> OpenCLI/dist/src/main.js)
    // so local `tauri dev` and tests always pick up the live workspace CLI.
    if let Some(monorepo_root) = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
    {
        push_opencli_entry_candidate(
            &mut candidates,
            "monorepo-root",
            monorepo_root.join("dist/src/main.js"),
        );
    }

    if let Ok(cwd) = std::env::current_dir() {
        push_opencli_entry_candidate(
            &mut candidates,
            "monorepo-root",
            cwd.join("../dist/src/main.js"),
        );
        push_opencli_entry_candidate(
            &mut candidates,
            "dev-sibling",
            cwd.join("../opencli/dist/src/main.js"),
        );
    }

    candidates
}

fn resolve_opencli_entry() -> Option<(String, PathBuf)> {
    opencli_entry_candidates()
        .into_iter()
        .find(|(_, path)| path.exists())
}

fn opencli_package_root_from_entry(entry: &Path) -> Option<PathBuf> {
    // dist/src/main.js -> package root
    entry
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
        .map(Path::to_path_buf)
}

fn opencli_skills_dir() -> Option<PathBuf> {
    resolve_opencli_entry()
        .and_then(|(_, entry)| opencli_package_root_from_entry(&entry))
        .map(|root| root.join("skills"))
        .filter(|path| path.is_dir())
}

fn opencli_version_from_entry(entry: &Path) -> Option<String> {
    let package_json = opencli_package_root_from_entry(entry)?.join("package.json");
    let content = fs::read_to_string(package_json).ok()?;
    let parsed: serde_json::Value = serde_json::from_str(&content).ok()?;
    parsed
        .get("version")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string)
}

fn runtime_status() -> RuntimeStatus {
    let node_path = find_node_binary();
    let entry = resolve_opencli_entry();
    let missing = match (&node_path, &entry) {
        (None, None) => Some("Node binary and OpenCLI runtime entry were not found.".to_string()),
        (None, Some(_)) => Some("Node binary was not found.".to_string()),
        (Some(_), None) => Some(format!(
            "OpenCLI runtime entry was not found. Set BROWSERBRIDGE_OPENCLI_ENTRY or install runtime at {}.",
            opencli_runtime_dir().display()
        )),
        (Some(_), Some(_)) => None,
    };

    RuntimeStatus {
        available: node_path.is_some() && entry.is_some(),
        runtime_kind: entry
            .as_ref()
            .map(|(kind, _)| kind.clone())
            .unwrap_or_else(|| "missing".to_string()),
        node_path,
        opencli_version: entry
            .as_ref()
            .and_then(|(_, path)| opencli_version_from_entry(path)),
        opencli_entry: entry.map(|(_, path)| path.to_string_lossy().to_string()),
        last_error: missing,
    }
}

fn detect_active_browser_bundle_with_refresh(
    force_refresh: bool,
) -> (BrowserPreferences, Vec<DetectedBrowser>, Option<DetectedBrowser>) {
    let prefs = current_browser_preferences();
    let home = user_home_dir();
    let detected = detect_supported_browsers_cached(&prefs, Some(&home), force_refresh);
    let active = select_active_browser(&detected, prefs.selected_browser_id.as_deref()).cloned();
    (prefs, detected, active)
}

fn detect_active_browser_bundle() -> (BrowserPreferences, Vec<DetectedBrowser>, Option<DetectedBrowser>) {
    detect_active_browser_bundle_with_refresh(false)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedSemver {
    major: u64,
    minor: u64,
    patch: u64,
    prerelease: Option<Vec<String>>,
}

fn parse_semver(raw: &str) -> Option<ParsedSemver> {
    let trimmed = raw.trim().trim_start_matches('v');
    let without_build = trimmed.split('+').next().unwrap_or("");
    let (core, prerelease) = match without_build.split_once('-') {
        Some((c, p)) => {
            if p.is_empty() {
                return None;
            }
            let ids: Vec<String> = p.split('.').map(ToString::to_string).collect();
            if ids.iter().any(|id| id.is_empty()) {
                return None;
            }
            (c, Some(ids))
        }
        None => (without_build, None),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some(ParsedSemver {
        major,
        minor,
        patch,
        prerelease,
    })
}

fn compare_semver(a: &ParsedSemver, b: &ParsedSemver) -> std::cmp::Ordering {
    let core_ord = (a.major, a.minor, a.patch).cmp(&(b.major, b.minor, b.patch));
    if !core_ord.is_eq() {
        return core_ord;
    }
    match (&a.prerelease, &b.prerelease) {
        (None, None) => std::cmp::Ordering::Equal,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (Some(_), None) => std::cmp::Ordering::Less,
        (Some(pa), Some(pb)) => {
            // SemVer 2.0.0 §11.4: compare dot-separated identifiers numerically when
            // both are numeric; numeric identifiers always have lower precedence than
            // non-numeric ones (matches OpenCLI core `src/browser/daemon-version.ts`).
            for (ia, ib) in pa.iter().zip(pb.iter()) {
                if ia == ib {
                    continue;
                }
                let ord = match (ia.parse::<u64>(), ib.parse::<u64>()) {
                    (Ok(na), Ok(nb)) => na.cmp(&nb),
                    (Ok(_), Err(_)) => std::cmp::Ordering::Less,
                    (Err(_), Ok(_)) => std::cmp::Ordering::Greater,
                    (Err(_), Err(_)) => ia.cmp(ib),
                };
                if !ord.is_eq() {
                    return ord;
                }
            }
            pa.len().cmp(&pb.len())
        }
    }
}

enum DaemonProbe {
    Unreachable(String),
    HttpError(u16),
    Reachable {
        parsed: DaemonStatusResponse,
        parse_warning: Option<String>,
    },
}

fn probe_daemon() -> DaemonProbe {
    let addr: SocketAddr = match format!("{SERVER_HOST}:{OPENCLI_DAEMON_PORT}").parse() {
        Ok(addr) => addr,
        Err(error) => return DaemonProbe::Unreachable(error.to_string()),
    };
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(700)) {
        Ok(stream) => stream,
        Err(error) => {
            return DaemonProbe::Unreachable(format!(
                "OpenCLI daemon not reachable on {addr}: {error}"
            ));
        }
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1000)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(1000)));
    // HTTP/1.0 so the daemon writes a plain body (Content-Length + Connection:
    // close) instead of the HTTP/1.1 default `Transfer-Encoding: chunked` that
    // our crude reader treats as raw bytes. The daemon's /status payload is
    // small enough that the chunked overhead has no benefit anyway.
    let request = format!(
        "GET /status HTTP/1.0\r\nHost: {SERVER_HOST}:{OPENCLI_DAEMON_PORT}\r\nX-OpenCLI: 1\r\n\r\n"
    );
    if let Err(error) = stream.write_all(request.as_bytes()) {
        return DaemonProbe::Unreachable(error.to_string());
    }
    let (status, body) = match read_http_response(&mut stream) {
        Ok(parts) => parts,
        Err(error) => return DaemonProbe::Unreachable(error.to_string()),
    };
    if !(200..300).contains(&status) {
        return DaemonProbe::HttpError(status);
    }
    match parse_daemon_status_body(&body) {
        Ok(parsed) => DaemonProbe::Reachable {
            parsed,
            parse_warning: None,
        },
        Err(error) => DaemonProbe::Reachable {
            parsed: DaemonStatusResponse::default(),
            parse_warning: Some(error),
        },
    }
}

fn parse_daemon_status_body(body: &str) -> Result<DaemonStatusResponse, String> {
    // Older OpenCLI daemons return non-object payloads on /status (e.g. the
    // literal `1` health check). Try the canonical shape first; on failure,
    // fall back to a value-typed parse so the bridge can still show "daemon
    // reachable, fields unknown" instead of a hard error.
    if let Ok(parsed) = serde_json::from_str::<DaemonStatusResponse>(body) {
        return Ok(parsed);
    }
    if serde_json::from_str::<serde_json::Value>(body).is_ok() {
        return Ok(DaemonStatusResponse::default());
    }
    Err(format!(
        "Daemon reachable but /status returned unparseable body ({} bytes)",
        body.len()
    ))
}

fn browser_bridge_status_with_refresh(force_browser_refresh: bool) -> BrowserBridgeStatus {
    let (prefs, detected_browsers, active) =
        detect_active_browser_bundle_with_refresh(force_browser_refresh);
    let chrome_path = active.as_ref().map(|b| b.path.clone());
    let chrome_version = active.as_ref().and_then(|b| b.version.clone());
    let active_browser_id = active.as_ref().map(|b| b.id.clone());
    let active_browser_name = active.as_ref().map(|b| b.name.clone());
    let active_extensions_url = active.as_ref().map(|b| b.extensions_url.clone());
    let runtime_version = runtime_status().opencli_version;
    match probe_daemon() {
        DaemonProbe::Reachable {
            parsed,
            parse_warning,
        } => {
            let needs_upgrade = daemon_needs_restart_for_versions(
                true,
                runtime_version.as_deref(),
                parsed.daemon_version.as_deref(),
            );
            let daemon_start_error = if needs_upgrade {
                read_daemon_start_error()
            } else {
                write_daemon_start_error(None);
                None
            };
            let profiles_connected = parsed
                .profiles
                .as_ref()
                .map(|profiles| {
                    profiles
                        .iter()
                        .filter(|profile| profile.extension_connected)
                        .count() as u32
                })
                .unwrap_or_else(|| u32::from(parsed.extension_connected));
            BrowserBridgeStatus {
                chrome_detected: chrome_path.is_some(),
                chrome_path,
                chrome_version,
                detected_browsers,
                selected_browser_id: prefs.selected_browser_id,
                custom_browser_path: prefs.custom_browser_path,
                active_browser_id,
                active_browser_name,
                active_extensions_url,
                daemon_running: true,
                daemon_version: parsed.daemon_version,
                daemon_port: OPENCLI_DAEMON_PORT,
                daemon_start_error,
                extension_connected: parsed.extension_connected,
                extension_version: parsed.extension_version,
                profiles_connected,
                last_error: parse_warning,
            }
        }
        DaemonProbe::HttpError(status) => {
            let start_err = read_daemon_start_error();
            BrowserBridgeStatus {
                chrome_detected: chrome_path.is_some(),
                chrome_path,
                chrome_version,
                detected_browsers,
                selected_browser_id: prefs.selected_browser_id,
                custom_browser_path: prefs.custom_browser_path,
                active_browser_id,
                active_browser_name,
                active_extensions_url,
                daemon_running: false,
                daemon_version: None,
                daemon_port: OPENCLI_DAEMON_PORT,
                daemon_start_error: start_err.clone(),
                extension_connected: false,
                extension_version: None,
                profiles_connected: 0,
                last_error: Some(
                    start_err.unwrap_or_else(|| {
                        format!("OpenCLI daemon /status returned HTTP {status}")
                    }),
                ),
            }
        }
        DaemonProbe::Unreachable(error) => {
            let start_err = read_daemon_start_error();
            BrowserBridgeStatus {
                chrome_detected: chrome_path.is_some(),
                chrome_path,
                chrome_version,
                detected_browsers,
                selected_browser_id: prefs.selected_browser_id,
                custom_browser_path: prefs.custom_browser_path,
                active_browser_id,
                active_browser_name,
                active_extensions_url,
                daemon_running: false,
                daemon_version: None,
                daemon_port: OPENCLI_DAEMON_PORT,
                daemon_start_error: start_err.clone(),
                extension_connected: false,
                extension_version: None,
                profiles_connected: 0,
                last_error: Some(start_err.unwrap_or(error)),
            }
        }
    }
}

fn browser_bridge_transitioned(prev: &BrowserBridgeStatus, next: &BrowserBridgeStatus) -> bool {
    prev.chrome_detected != next.chrome_detected
        || prev.chrome_path != next.chrome_path
        || prev.active_browser_id != next.active_browser_id
        || prev.daemon_running != next.daemon_running
        || prev.daemon_version != next.daemon_version
        || prev.extension_connected != next.extension_connected
        || prev.extension_version != next.extension_version
        || prev.profiles_connected != next.profiles_connected
}

fn cached_browser_bridge_status() -> BrowserBridgeStatus {
    browser_bridge_state()
        .lock()
        .map(|state| state.clone())
        .unwrap_or_else(|_| browser_bridge_status())
}

fn browser_bridge_status() -> BrowserBridgeStatus {
    browser_bridge_status_with_refresh(false)
}

fn refresh_browser_bridge_blocking_with_mode(force_browser_refresh: bool) -> BrowserBridgeStatus {
    let status = browser_bridge_status_with_refresh(force_browser_refresh);
    let changed = if let Ok(mut state) = browser_bridge_state().lock() {
        let transitioned = browser_bridge_transitioned(&state, &status);
        *state = status.clone();
        transitioned
    } else {
        false
    };
    if changed && !is_shutting_down() {
        let _ = write_state_snapshot(&build_state_snapshot());
    }
    status
}

fn refresh_browser_bridge_blocking() -> BrowserBridgeStatus {
    refresh_browser_bridge_blocking_with_mode(true)
}

/// Only restart the daemon when it is stopped, reports no version, or is
/// strictly older than the bundled runtime. Never downgrade a newer running
/// daemon (e.g. from a newer global OpenCLI install) — matches OpenCLI core
/// `src/browser/daemon-version.ts` so app and CLI stop fighting over the daemon.
fn daemon_needs_restart_for_versions(
    daemon_running: bool,
    runtime_version: Option<&str>,
    daemon_version: Option<&str>,
) -> bool {
    if !daemon_running {
        return true;
    }
    match (runtime_version, daemon_version) {
        (Some(runtime), Some(daemon)) => match (parse_semver(runtime), parse_semver(daemon)) {
            (Some(rt), Some(dm)) => compare_semver(&dm, &rt).is_lt(),
            _ => runtime != daemon,
        },
        (Some(_), None) => true,
        _ => false,
    }
}

fn daemon_needs_runtime_restart(status: &BrowserBridgeStatus) -> bool {
    let runtime_version = runtime_status().opencli_version;
    daemon_needs_restart_for_versions(
        status.daemon_running,
        runtime_version.as_deref(),
        status.daemon_version.as_deref(),
    )
}

fn ensure_opencli_daemon_inner(force_restart: bool) -> Result<BrowserBridgeStatus, String> {
    let _guard = DAEMON_ENSURE_LOCK.get_or_init(|| Mutex::new(())).lock().ok();
    let initial = refresh_browser_bridge_blocking_with_mode(false);
    if !force_restart && !daemon_needs_runtime_restart(&initial) {
        write_daemon_start_error(None);
        return Ok(initial);
    }

    let response = run_opencli_runtime(&CommandRunRequest {
        args: vec!["daemon".to_string(), "restart".to_string()],
        cwd: user_home_dir().to_string_lossy().to_string(),
        stdin: Vec::new(),
        timeout_ms: Some(20_000),
        env: BTreeMap::new(),
    });
    let status = refresh_browser_bridge_blocking_with_mode(false);
    if response.exit_code == 0 && !daemon_needs_runtime_restart(&status) {
        write_daemon_start_error(None);
        return Ok(status);
    }

    let detail = format_command_run_failure(&response);
    let err = if detail.is_empty() {
        "OpenCLI daemon did not become healthy after start.".to_string()
    } else {
        format!("OpenCLI daemon did not become healthy after start. {detail}")
    };
    write_daemon_start_error(Some(err.clone()));
    append_app_log("WARN", &err);
    let _ = refresh_browser_bridge_blocking_with_mode(false);
    Err(err)
}

fn ensure_opencli_daemon_blocking() -> Result<BrowserBridgeStatus, String> {
    ensure_opencli_daemon_inner(false)
}

#[tauri::command]
async fn refresh_browser_bridge() -> BrowserBridgeStatus {
    tauri::async_runtime::spawn_blocking(refresh_browser_bridge_blocking)
        .await
        .unwrap_or_else(|_| cached_browser_bridge_status())
}

#[tauri::command]
async fn ensure_opencli_daemon(force: Option<bool>) -> Result<BrowserBridgeStatus, String> {
    let force_restart = force.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || ensure_opencli_daemon_inner(force_restart))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn browser_preferences() -> BrowserPreferences {
    tauri::async_runtime::spawn_blocking(current_browser_preferences)
        .await
        .unwrap_or_default()
}

#[tauri::command]
async fn set_browser_preferences(
    app: AppHandle,
    preferences: BrowserPreferences,
) -> Result<BrowserPreferences, String> {
    let saved = tauri::async_runtime::spawn_blocking(move || {
        let saved = write_browser_preferences(&browser_preferences_path(), &preferences)?;
        let _ = refresh_browser_bridge_blocking();
        Ok::<_, String>(saved)
    })
    .await
    .map_err(|error| error.to_string())??;
    refresh_tray_menu(&app);
    Ok(saved)
}

fn start_browser_bridge_probe_loop() {
    // Pre-init with default (non-blocking) so first probe runs on the background thread.
    let _ = browser_bridge_state();
    thread::spawn(|| {
        let mut first_run = true;
        while !is_shutting_down() {
            let status = browser_bridge_status();
            let transitioned = if let Ok(mut state) = browser_bridge_state().lock() {
                let changed = first_run || browser_bridge_transitioned(&state, &status);
                *state = status;
                changed
            } else {
                false
            };
            if transitioned && !is_shutting_down() && !is_uninstall_in_progress() {
                let _ = write_state_snapshot(&build_state_snapshot());
            }
            first_run = false;
            thread::sleep(Duration::from_secs(5));
        }
    });
}

fn start_opencli_daemon_ensure() {
    thread::spawn(|| {
        // Supervised startup with bounded backoff: let the app socket and bundled
        // runtime settle, then ensure the Browser Bridge daemon is up so the
        // browser extension connects immediately without needing a warm-up command.
        for delay_ms in [750_u64, 3_000, 8_000] {
            thread::sleep(Duration::from_millis(delay_ms));
            if is_shutting_down() {
                return;
            }
            if is_uninstall_in_progress() {
                continue;
            }
            match ensure_opencli_daemon_blocking() {
                Ok(status) => {
                    append_app_log(
                        "INFO",
                        &format!(
                            "OpenCLI daemon ready (version={})",
                            status.daemon_version.as_deref().unwrap_or("unknown")
                        ),
                    );
                    return;
                }
                Err(error) => {
                    eprintln!("Automatic OpenCLI daemon start attempt failed: {error}");
                }
            }
        }
    });
}

fn cli_status() -> CliStatus {
    let expected_path = expected_cli_path();
    let expected_path_string = expected_path.to_string_lossy().to_string();
    let active_path = which_opencli();
    let duplicate_paths = all_opencli_paths();
    let installed = expected_path.exists();
    let expected_kind = classify_opencli_path(Some(&expected_path_string));
    let active_kind = classify_opencli_path(active_path.as_deref());
    let expected_managed = is_managed_shim(&expected_path);
    let needs_refresh = shim_needs_refresh(&expected_path);
    let managed = active_path
        .as_deref()
        .is_some_and(|path| paths_equal_for_platform(path, &expected_path_string))
        && expected_managed;
    let takeover_required =
        cli_takeover_required(installed, expected_managed, active_path.as_deref());

    CliStatus {
        expected_path: expected_path_string,
        active_path,
        duplicate_paths,
        expected_kind,
        active_kind,
        backup_dir: backup_dir().to_string_lossy().to_string(),
        installed,
        managed,
        needs_refresh,
        takeover_required,
    }
}

#[cfg(windows)]
fn should_auto_install_cli_on_startup(status: &CliStatus) -> bool {
    (!status.installed || status.needs_refresh) && !status.takeover_required
}

#[cfg(windows)]
fn start_windows_cli_auto_install() {
    thread::spawn(|| {
        // Let the app server come up first so the shim can immediately dispatch
        // if the user opens a terminal right after launching the app.
        thread::sleep(Duration::from_millis(750));
        let status = cli_status();
        if !should_auto_install_cli_on_startup(&status) {
            if status.takeover_required {
                eprintln!(
                    "Skipping automatic opencli shim install because another CLI needs explicit takeover: {}",
                    status.active_path.as_deref().unwrap_or(&status.expected_path)
                );
            }
            return;
        }
        match install_cli_shim_blocking(false) {
            Ok(outcome) => eprintln!("Automatic opencli shim repair: {}", outcome.message),
            Err(error) => eprintln!("Automatic opencli shim install failed: {error}"),
        }
    });
}

#[tauri::command]
async fn app_status() -> AppStatus {
    tauri::async_runtime::spawn_blocking(app_status_blocking)
        .await
        .unwrap_or_else(|_| app_status_blocking())
}

fn app_status_blocking() -> AppStatus {
    let server = server_state()
        .lock()
        .map(|state| state.clone())
        .unwrap_or_else(|_| initial_server_state());

    AppStatus {
        app_version: APP_VERSION.to_string(),
        environment: app_environment_blocking(),
        server: ServerStatus {
            status: server.status,
            endpoint: server.endpoint,
            pid: server.pid,
        },
        cli: cli_status(),
        runtime: runtime_status(),
        browser_bridge: cached_browser_bridge_status(),
    }
}

#[tauri::command]
async fn copy_diagnostics() -> String {
    tauri::async_runtime::spawn_blocking(copy_diagnostics_blocking)
        .await
        .unwrap_or_else(|error| format!("Failed to join diagnostics task: {error}"))
}

fn copy_diagnostics_blocking() -> String {
    let status = app_status_blocking();
    let server = server_state()
        .lock()
        .map(|state| state.clone())
        .unwrap_or_else(|_| initial_server_state());
    let duplicates = if status.cli.duplicate_paths.is_empty() {
        "(none)".to_string()
    } else {
        status.cli.duplicate_paths.join(", ")
    };
    let prefs = current_browser_preferences();
    let detected_browser_names = if status.browser_bridge.detected_browsers.is_empty() {
        "(none)".to_string()
    } else {
        status
            .browser_bridge
            .detected_browsers
            .iter()
            .map(|b| {
                format!(
                    "{} ({})",
                    b.name,
                    b.version.as_deref().unwrap_or("unknown")
                )
            })
            .collect::<Vec<_>>()
            .join(", ")
    };
    let log_tail = recent_app_log_tail(15);
    format!(
        "{APP_NAME} version: {}\nPlatform: {}\nSystem locale: {}\nCapability keep awake: {}\nCapability privileged uninstall: {}\nClaude skills target: {}\nAgents skills target: {}\nCLI shim expected path: {}\nCLI expected kind: {}\nCLI active path: {}\nCLI active kind: {}\nCLI duplicates detected: {}\nCLI backup directory: {}\nCLI installed: {}\nCLI managed: {}\nCLI needs refresh: {}\nCLI takeover required: {}\nServer status: {}\nServer endpoint: {}\nServer last error: {}\nNode runtime available: {}\nNode path: {}\nOpenCLI runtime kind: {}\nOpenCLI runtime version: {}\nOpenCLI runtime entry: {}\nOpenCLI runtime error: {}\nOpenCLI daemon port: {}\nBrowser window mode: {}\nAuto-close automation tabs: {}\nActive browser: {}\nDetected browsers: {}\nChrome detected: {}\nChrome path: {}\nChrome version: {}\nOpenCLI daemon running: {}\nOpenCLI daemon version: {}\nOpenCLI daemon start error: {}\nBrowserBridge last error: {}\nExtension connected: {}\nExtension version: {}\nProfiles connected: {}\n\n--- Recent app log ---\n{}\n",
        status.app_version,
        &status.environment.platform,
        &status.environment.system_locale,
        status.environment.capabilities.keep_awake,
        status.environment.capabilities.privileged_uninstall,
        &status.environment.skill_targets.claude,
        &status.environment.skill_targets.agents,
        &status.cli.expected_path,
        &status.cli.expected_kind,
        status.cli.active_path.as_deref().unwrap_or("(not found)"),
        &status.cli.active_kind,
        duplicates,
        &status.cli.backup_dir,
        status.cli.installed,
        status.cli.managed,
        status.cli.needs_refresh,
        status.cli.takeover_required,
        &status.server.status,
        &status.server.endpoint,
        server.last_error.unwrap_or_else(|| "(none)".to_string()),
        status.runtime.available,
        status
            .runtime
            .node_path
            .as_deref()
            .unwrap_or("(not found)"),
        &status.runtime.runtime_kind,
        status
            .runtime
            .opencli_version
            .as_deref()
            .unwrap_or("(unknown)"),
        status
            .runtime
            .opencli_entry
            .as_deref()
            .unwrap_or("(not found)"),
        status.runtime.last_error.as_deref().unwrap_or("(none)"),
        OPENCLI_DAEMON_PORT,
        &prefs.window_mode,
        prefs.close_owned_tab,
        status
            .browser_bridge
            .active_browser_name
            .as_deref()
            .unwrap_or("(none)"),
        detected_browser_names,
        status.browser_bridge.chrome_detected,
        status
            .browser_bridge
            .chrome_path
            .as_deref()
            .unwrap_or("(not found)"),
        status
            .browser_bridge
            .chrome_version
            .as_deref()
            .unwrap_or("(unknown)"),
        status.browser_bridge.daemon_running,
        status
            .browser_bridge
            .daemon_version
            .as_deref()
            .unwrap_or("(unknown)"),
        status
            .browser_bridge
            .daemon_start_error
            .as_deref()
            .unwrap_or("(none)"),
        status
            .browser_bridge
            .last_error
            .as_deref()
            .unwrap_or("(none)"),
        status.browser_bridge.extension_connected,
        status
            .browser_bridge
            .extension_version
            .as_deref()
            .unwrap_or("(unknown)"),
        status.browser_bridge.profiles_connected,
        log_tail,
    )
}

#[cfg(not(windows))]
fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

#[cfg(windows)]
fn cmd_quote(value: &str) -> String {
    // Inside double quotes in cmd.exe, `^` is literal (not an escape), whereas
    // `%` expands environment variables unless doubled as `%%`.
    let escaped = value.replace('%', "%%").replace('"', "\"\"");
    format!("\"{}\"", escaped)
}

#[cfg(not(windows))]
fn applescript_string_quote(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

fn shim_source() -> Result<String, String> {
    let app_binary = std::env::current_exe().map_err(|error| error.to_string())?;
    #[cfg(windows)]
    {
        return Ok(format!(
            "@echo off\r\nsetlocal disabledelayedexpansion\r\nREM {SHIM_MARKER}\r\n{} __opencli_shim %*\r\n",
            cmd_quote(&app_binary.to_string_lossy())
        ));
    }

    #[cfg(not(windows))]
    Ok(format!(
        "#!/bin/sh\n# {SHIM_MARKER}\nexec {} __opencli_shim \"$@\"\n",
        shell_quote(&app_binary.to_string_lossy())
    ))
}

fn write_local_shim_source() -> Result<PathBuf, String> {
    fs::create_dir_all(support_dir()).map_err(|error| error.to_string())?;
    let source = support_dir().join("opencli-shim");
    fs::write(&source, shim_source()?).map_err(|error| error.to_string())?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&source, fs::Permissions::from_mode(0o755))
            .map_err(|error| error.to_string())?;
    }

    Ok(source)
}

fn backup_path() -> PathBuf {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    backup_dir().join(format!("opencli.{timestamp}.{}.bak", std::process::id()))
}

#[cfg(not(windows))]
fn install_command_with_existing_cli(
    source: &Path,
    existing_kind: &str,
    existing_cli_exists: bool,
) -> String {
    let backup = backup_path();
    let backup_clause = if existing_cli_exists && existing_kind != "app-managed" {
        format!(
            "/bin/mkdir -p {} && /bin/cp -pP {} {} && ",
            shell_quote(&backup_dir().to_string_lossy()),
            shell_quote(&expected_cli_path_string()),
            shell_quote(&backup.to_string_lossy())
        )
    } else {
        String::new()
    };

    format!(
        "{backup_clause}/usr/bin/install -m 0755 {} {}",
        shell_quote(&source.to_string_lossy()),
        shell_quote(&expected_cli_path_string())
    )
}

#[cfg(not(windows))]
fn install_command(source: &Path, existing_kind: &str) -> String {
    install_command_with_existing_cli(source, existing_kind, expected_cli_path().exists())
}

fn run_privileged_install(source: &Path, existing_kind: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        let target = expected_cli_path();
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        if target.exists() && existing_kind != "app-managed" {
            fs::create_dir_all(backup_dir()).map_err(|error| error.to_string())?;
            fs::copy(&target, backup_path()).map_err(|error| error.to_string())?;
        }
        fs::copy(source, &target).map_err(|error| error.to_string())?;
        return Ok(());
    }

    #[cfg(not(windows))]
    {
        let command = install_command(source, existing_kind);
        let script = format!(
            "do shell script {} with administrator privileges",
            applescript_string_quote(&command)
        );
        let output = Command::new("/usr/bin/osascript")
            .args(["-e", &script])
            .output()
            .map_err(|error| error.to_string())?;

        if output.status.success() {
            Ok(())
        } else {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let message = if stderr.is_empty() { stdout } else { stderr };
            Err(if message.is_empty() {
                "administrator install was cancelled or failed".to_string()
            } else {
                message
            })
        }
    }
}

#[cfg(not(windows))]
fn uninstall_command(script: &Path, delete_skills: bool) -> String {
    let mut command = format!(
        "/bin/sh {} --skip-app-kill",
        shell_quote(&script.to_string_lossy())
    );
    if delete_skills {
        command.push_str(" --remove-skills");
    }
    command
}

#[cfg(not(windows))]
fn run_privileged_uninstall(script_path: &Path, delete_skills: bool) -> Result<(), String> {
    let command = uninstall_command(script_path, delete_skills);
    let script = format!(
        "do shell script {} with administrator privileges",
        applescript_string_quote(&command)
    );
    let output = Command::new("/usr/bin/osascript")
        .args(["-e", &script])
        .output()
        .map_err(|error| error.to_string())?;

    if output.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let message = if stderr.is_empty() { stdout } else { stderr };
        Err(if message.is_empty() {
            "administrator uninstall was cancelled or failed".to_string()
        } else {
            message
        })
    }
}

#[tauri::command]
async fn uninstall_browserbridge(
    app: AppHandle,
    delete_skills: bool,
) -> Result<UninstallOutcome, String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        let _ = delete_skills;
        return Err("In-app privileged uninstall is macOS-only; use your platform installer to uninstall OpenCLIApp.".to_string());
    }

    #[cfg(target_os = "macos")]
    {
        let script_path = uninstall_script_path()?;
        let script_for_thread = script_path.clone();
        // Pause background support-dir writes without exiting polling threads,
        // so canceling the macOS admin dialog leaves background loops alive.
        set_uninstall_in_progress(true);
        kill_active_children();

        let run_res = tauri::async_runtime::spawn_blocking(move || {
            run_privileged_uninstall(&script_for_thread, delete_skills)
        })
        .await
        .map_err(|error| error.to_string())?;

        if let Err(err) = run_res {
            set_uninstall_in_progress(false);
            return Err(err);
        }

        mark_shutting_down();
        let app_to_exit = app.clone();
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(250));
            app_to_exit.exit(0);
        });

        Ok(UninstallOutcome {
            kind: "uninstalling".to_string(),
            message: format!(
                "OpenCLIApp uninstall started from {}",
                script_path.display()
            ),
        })
    }
}

fn install_cli_shim_blocking(confirm_takeover: bool) -> Result<InstallCliOutcome, String> {
    let expected = expected_cli_path_string();
    let source = write_local_shim_source()
        .map_err(|error| format!("Failed to prepare OpenCLI shim: {error}"))?;

    let status = cli_status();
    if status.managed && !status.needs_refresh {
        return Ok(InstallCliOutcome {
            kind: "alreadyInstalled".to_string(),
            message: format!("{expected} is already managed by {APP_NAME}."),
            existing_path: None,
            existing_kind: None,
            backup_dir: None,
        });
    }

    if status.takeover_required && !confirm_takeover {
        return Ok(InstallCliOutcome {
            kind: "takeoverConfirmationRequired".to_string(),
            message: format!(
                "Detected existing {kind} CLI at {path}. Confirm replacement before installing the app-managed shim. Existing file will be backed up to {backup}.",
                kind = status.expected_kind,
                path = status.expected_path,
                backup = status.backup_dir,
            ),
            existing_path: Some(status.expected_path.clone()),
            existing_kind: Some(status.expected_kind.clone()),
            backup_dir: Some(status.backup_dir.clone()),
        });
    }

    run_privileged_install(&source, &status.expected_kind)
        .map_err(|error| format!("Could not install {expected}: {error}"))?;

    Ok(InstallCliOutcome {
        kind: "installed".to_string(),
        message: format!("Installed app-managed shim at {expected}."),
        existing_path: None,
        existing_kind: None,
        backup_dir: None,
    })
}

#[tauri::command]
async fn install_cli_shim(confirm_takeover: bool) -> Result<InstallCliOutcome, String> {
    tauri::async_runtime::spawn_blocking(move || install_cli_shim_blocking(confirm_takeover))
        .await
        .map_err(|error| format!("Failed to join CLI installer task: {error}"))?
}

fn npm_executable_candidates(opencli_path: &str) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    let opencli_path = Path::new(opencli_path);

    if let Some(parent) = opencli_path.parent() {
        #[cfg(windows)]
        candidates.push(parent.join("npm.cmd"));
        #[cfg(not(windows))]
        candidates.push(parent.join("npm"));
    }

    #[cfg(windows)]
    candidates.push(PathBuf::from("npm.cmd"));
    #[cfg(not(windows))]
    candidates.push(PathBuf::from("npm"));

    let mut deduped = Vec::new();
    for candidate in candidates {
        if !deduped.iter().any(|existing| existing == &candidate) {
            deduped.push(candidate);
        }
    }
    deduped
}

fn run_npm_uninstall_opencli(npm_path: &str) -> Result<UninstallNpmOpencliOutcome, String> {
    let mut last_error: Option<String> = None;
    for candidate in npm_executable_candidates(npm_path) {
        let mut command = Command::new(&candidate);
        configure_child_process_group(&mut command);
        let child = hide_windows_console(&mut command)
            .args(["uninstall", "-g", "@jackwener/opencli"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn();

        match child {
            Ok(child) => {
                let response =
                    wait_child_with_timeout(child, NPM_UNINSTALL_TIMEOUT, "npm uninstall");
                if response.exit_code == 0 {
                    return Ok(UninstallNpmOpencliOutcome {
                        kind: "uninstalled".to_string(),
                        message: "Uninstalled global @jackwener/opencli via npm.".to_string(),
                        removed_path: Some(npm_path.to_string()),
                    });
                }
                let message = if response.stderr.trim().is_empty() {
                    response.stdout.trim().to_string()
                } else {
                    response.stderr.trim().to_string()
                };
                last_error = Some(if message.is_empty() {
                    format!("{} exited with {}", candidate.display(), response.exit_code)
                } else {
                    message
                });
            }
            Err(error) => {
                last_error = Some(format!("{}: {error}", candidate.display()));
            }
        }
    }

    Err(last_error.unwrap_or_else(|| "npm uninstall -g @jackwener/opencli failed.".to_string()))
}

fn npm_uninstall_opencli_blocking() -> Result<UninstallNpmOpencliOutcome, String> {
    let status = cli_status();
    let npm_path = match (&status.active_path, status.active_kind.as_str()) {
        (Some(path), "npm-global") => Some(path.clone()),
        _ if status.expected_kind == "npm-global" => Some(status.expected_path.clone()),
        _ => None,
    };

    let Some(npm_path) = npm_path else {
        return Err("No npm-installed @jackwener/opencli was detected.".to_string());
    };

    run_npm_uninstall_opencli(&npm_path)
}

#[tauri::command]
async fn uninstall_npm_opencli() -> Result<UninstallNpmOpencliOutcome, String> {
    tauri::async_runtime::spawn_blocking(npm_uninstall_opencli_blocking)
        .await
        .map_err(|error| format!("Failed to join npm uninstall task: {error}"))?
}

fn open_browser_bridge_target_blocking(target: String) -> OpenTargetResult {
    let (_, _, active_browser) = detect_active_browser_bundle();
    let extensions_url = active_browser
        .as_ref()
        .map(|browser| browser.extensions_url.clone())
        .unwrap_or_else(|| CHROME_EXTENSIONS_URL.to_string());

    let url = match target.as_str() {
        "web-store" => EXTENSION_WEB_STORE_URL.to_string(),
        "download" | "releases" => BROWSERBRIDGE_DOWNLOAD_URL.to_string(),
        "opencli-releases" => OPENCLI_RELEASES_URL.to_string(),
        "chrome-extensions" | "browser-extensions" => extensions_url,
        _ => {
            return OpenTargetResult {
                status: "error".to_string(),
                message: format!("Unknown BrowserBridge target: {target}"),
            };
        }
    };

    let is_extensions = matches!(target.as_str(), "chrome-extensions" | "browser-extensions");

    #[cfg(windows)]
    {
        if is_extensions {
            let Some(browser) = active_browser else {
                return OpenTargetResult {
                    status: "error".to_string(),
                    message: "No supported Chromium browser (Chrome, Edge, Brave, Chromium) was found. Install one or set a custom browser path in Settings.".to_string(),
                };
            };
            let mut command = Command::new(&browser.path);
            return match hide_windows_console(&mut command).arg(&url).spawn() {
                Ok(_) => OpenTargetResult {
                    status: "opened".to_string(),
                    message: url,
                },
                Err(error) => OpenTargetResult {
                    status: "error".to_string(),
                    message: error.to_string(),
                },
            };
        }
        let mut command = Command::new("cmd");
        return match hide_windows_console(&mut command)
            .args(["/C", "start", "", &url])
            .status()
        {
            Ok(status) if status.success() => OpenTargetResult {
                status: "opened".to_string(),
                message: url,
            },
            Ok(status) => OpenTargetResult {
                status: "error".to_string(),
                message: format!("start exited with status {status}"),
            },
            Err(error) => OpenTargetResult {
                status: "error".to_string(),
                message: error.to_string(),
            },
        };
    }

    #[cfg(target_os = "macos")]
    {
        let mut command = Command::new("/usr/bin/open");
        if is_extensions {
            if let Some(browser) = active_browser {
                command.arg("-a").arg(&browser.path);
            } else {
                return OpenTargetResult {
                    status: "error".to_string(),
                    message: "No supported Chromium browser (Chrome, Edge, Brave, Arc, Chromium) was found. Install one or set a custom browser path in Settings.".to_string(),
                };
            }
        }

        match command.arg(&url).status() {
            Ok(status) if status.success() => OpenTargetResult {
                status: "opened".to_string(),
                message: url,
            },
            Ok(status) => OpenTargetResult {
                status: "error".to_string(),
                message: format!("open exited with status {status}"),
            },
            Err(error) => OpenTargetResult {
                status: "error".to_string(),
                message: error.to_string(),
            },
        }
    }

    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        if is_extensions {
            let Some(browser) = active_browser else {
                return OpenTargetResult {
                    status: "error".to_string(),
                    message: "No supported Chromium browser was found. Install one or set a custom browser path in Settings.".to_string(),
                };
            };
            return match Command::new(&browser.path).arg(&url).spawn() {
                Ok(_) => OpenTargetResult {
                    status: "opened".to_string(),
                    message: url,
                },
                Err(error) => OpenTargetResult {
                    status: "error".to_string(),
                    message: error.to_string(),
                },
            };
        }
        match Command::new("xdg-open").arg(&url).spawn() {
            Ok(_) => OpenTargetResult {
                status: "opened".to_string(),
                message: url,
            },
            Err(error) => OpenTargetResult {
                status: "error".to_string(),
                message: error.to_string(),
            },
        }
    }
}

#[tauri::command]
async fn open_browser_bridge_target(target: String) -> OpenTargetResult {
    tauri::async_runtime::spawn_blocking(move || open_browser_bridge_target_blocking(target))
        .await
        .unwrap_or_else(|error| OpenTargetResult {
            status: "error".to_string(),
            message: error.to_string(),
        })
}

fn managed_skill_marker_path(skill_dir: &Path) -> PathBuf {
    skill_dir.join(".opencli-managed.json")
}

fn managed_skill_marker(skill_name: &str) -> String {
    format!(
        "{{\n  \"schemaVersion\": 1,\n  \"managedBy\": \"BrowserBridge\",\n  \"source\": \"opencli\",\n  \"skill\": \"{}\"\n}}\n",
        skill_name.replace('"', "\\\"")
    )
}

fn validate_relative_dir(path: &Path) -> Result<(), String> {
    if path.components().any(|component| {
        matches!(
            component,
            Component::Prefix(_) | Component::RootDir | Component::ParentDir
        )
    }) {
        return Err(format!(
            "Refusing unsafe relative skills target: {}",
            path.display()
        ));
    }
    Ok(())
}

fn ensure_skill_target_root_under_home(
    home: &Path,
    relative_root: &Path,
) -> Result<PathBuf, String> {
    validate_relative_dir(relative_root)?;
    let home = fs::canonicalize(home)
        .map_err(|error| format!("Failed to resolve HOME for skills install: {error}"))?;
    let home_meta = fs::symlink_metadata(&home)
        .map_err(|error| format!("Failed to inspect HOME for skills install: {error}"))?;
    if !home_meta.is_dir() {
        return Err(format!(
            "Refusing skills install because HOME is not a directory: {}",
            home.display()
        ));
    }

    let mut current = home.clone();
    for component in relative_root.components() {
        let Component::Normal(name) = component else {
            continue;
        };
        current.push(name);
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => {
                // Allow symlinks that stay strictly within HOME (e.g. ~/.claude/skills -> ~/.agents/skills),
                // while still refusing any symlink escaping HOME or pointing to a non-directory.
                let resolved_component = fs::canonicalize(&current).map_err(|_| {
                    format!(
                        "Refusing skills install through broken symlinked path component: {}",
                        current.display()
                    )
                })?;
                if !resolved_component.starts_with(&home) {
                    return Err(format!(
                        "Refusing skills install through symlinked path component outside HOME: {}",
                        current.display()
                    ));
                }
                if !resolved_component.is_dir() {
                    return Err(format!(
                        "Refusing skills install because symlinked path component is not a directory: {}",
                        current.display()
                    ));
                }
            }
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => {
                return Err(format!(
                    "Refusing skills install because target component is not a directory: {}",
                    current.display()
                ));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir(&current).map_err(|error| {
                    format!(
                        "Failed to create skills target directory {}: {error}",
                        current.display()
                    )
                })?;
                let meta = fs::symlink_metadata(&current).map_err(|error| {
                    format!(
                        "Failed to inspect created skills target directory {}: {error}",
                        current.display()
                    )
                })?;
                if meta.file_type().is_symlink() || !meta.is_dir() {
                    return Err(format!(
                        "Refusing unsafe created skills target directory: {}",
                        current.display()
                    ));
                }
            }
            Err(error) => {
                return Err(format!(
                    "Failed to inspect skills target directory {}: {error}",
                    current.display()
                ));
            }
        }
    }

    let resolved = fs::canonicalize(&current).map_err(|error| {
        format!(
            "Failed to resolve skills target directory {}: {error}",
            current.display()
        )
    })?;
    if !resolved.starts_with(&home) {
        return Err(format!(
            "Refusing skills target outside HOME: {}",
            resolved.display()
        ));
    }
    Ok(resolved)
}

fn available_opencli_skill_dirs() -> Result<Vec<(String, PathBuf)>, String> {
    let skills_dir = opencli_skills_dir().ok_or_else(|| {
        "Bundled OpenCLI runtime does not include a skills directory yet.".to_string()
    })?;
    let mut skills = Vec::new();
    for entry in fs::read_dir(&skills_dir).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();
        let file_type = entry.file_type().map_err(|error| error.to_string())?;
        if file_type.is_symlink() {
            return Err(format!(
                "Refusing symlinked bundled skill directory: {}",
                path.display()
            ));
        }
        if !file_type.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with("opencli-") {
            continue;
        }
        if path.join("SKILL.md").is_file() {
            skills.push((name, path));
        }
    }
    skills.sort_by(|a, b| a.0.cmp(&b.0));
    if skills.is_empty() {
        return Err("Bundled OpenCLI runtime has no opencli-* skills to install.".to_string());
    }
    Ok(skills)
}

fn skill_install_targets(target: &str) -> Result<Vec<(String, PathBuf)>, String> {
    let home = user_home_dir();
    let raw = match target {
        "claude" => vec![(
            "Claude".to_string(),
            ensure_skill_target_root_under_home(&home, Path::new(".claude/skills"))?,
        )],
        "agents" => vec![(
            "Agents".to_string(),
            ensure_skill_target_root_under_home(&home, Path::new(".agents/skills"))?,
        )],
        "both" => vec![
            (
                "Agents".to_string(),
                ensure_skill_target_root_under_home(&home, Path::new(".agents/skills"))?,
            ),
            (
                "Claude".to_string(),
                ensure_skill_target_root_under_home(&home, Path::new(".claude/skills"))?,
            ),
        ],
        other => return Err(format!("Unknown skills target: {other}")),
    };
    // Deduplicate when ~/.claude/skills symlinks to ~/.agents/skills.
    let mut deduped: Vec<(String, PathBuf)> = Vec::new();
    for (name, path) in raw {
        if !deduped.iter().any(|(_, existing)| existing == &path) {
            deduped.push((name, path));
        }
    }
    Ok(deduped)
}

fn copy_skill_dir(source: &Path, target: &Path) -> Result<(), String> {
    let source_meta = fs::symlink_metadata(source).map_err(|error| {
        format!(
            "Failed to inspect skill source {}: {error}",
            source.display()
        )
    })?;
    if source_meta.file_type().is_symlink() || !source_meta.is_dir() {
        return Err(format!(
            "Refusing unsafe skill source: {}",
            source.display()
        ));
    }
    fs::create_dir_all(target).map_err(|error| error.to_string())?;
    for entry in fs::read_dir(source).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let source_path = entry.path();
        let target_path = target.join(entry.file_name());
        let file_type = entry.file_type().map_err(|error| error.to_string())?;
        if file_type.is_symlink() {
            return Err(format!(
                "Refusing to copy symlink in skill source: {}",
                source_path.display()
            ));
        }
        if file_type.is_dir() {
            copy_skill_dir(&source_path, &target_path)?;
        } else if file_type.is_file() {
            fs::copy(&source_path, &target_path).map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SkillDirKind {
    Missing,
    Managed,
    Unmanaged,
    LinkedInsideHome,
    DanglingSymlink,
}

fn inspect_skill_dir_under(target_dir: &Path, home_root: Option<&Path>) -> Result<SkillDirKind, String> {
    let target_meta = match fs::symlink_metadata(target_dir) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(SkillDirKind::Missing);
        }
        Err(error) => {
            return Err(format!(
                "Failed to inspect skill target {}: {error}",
                target_dir.display()
            ))
        }
    };
    if target_meta.file_type().is_symlink() {
        let Ok(resolved) = fs::canonicalize(target_dir) else {
            return Ok(SkillDirKind::DanglingSymlink);
        };
        let allowed_home = home_root
            .and_then(|h| fs::canonicalize(h).ok())
            .or_else(|| fs::canonicalize(user_home_dir()).ok());
        // Fail closed if HOME cannot be canonicalized.
        let Some(canonical_home) = allowed_home else {
            return Err(format!(
                "Refusing symlinked skill target because HOME could not be resolved: {}",
                target_dir.display()
            ));
        };
        if !resolved.starts_with(&canonical_home) {
            return Err(format!(
                "Refusing symlinked skill target outside HOME: {}",
                target_dir.display()
            ));
        }
        if !resolved.is_dir() {
            return Err(format!(
                "Refusing symlinked skill target pointing to non-directory: {}",
                target_dir.display()
            ));
        }
        return Ok(SkillDirKind::LinkedInsideHome);
    }
    if !target_meta.is_dir() {
        return Ok(SkillDirKind::Unmanaged);
    }

    let marker_path = managed_skill_marker_path(target_dir);
    let marker_meta = match fs::symlink_metadata(&marker_path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(SkillDirKind::Unmanaged);
        }
        Err(error) => {
            return Err(format!(
                "Failed to inspect skill marker {}: {error}",
                marker_path.display()
            ))
        }
    };
    if marker_meta.file_type().is_symlink() || !marker_meta.is_file() {
        return Ok(SkillDirKind::Unmanaged);
    }
    Ok(SkillDirKind::Managed)
}

fn ensure_existing_skill_target_root_safe(target_root: &Path) -> Result<(), String> {
    let meta = fs::symlink_metadata(target_root).map_err(|error| {
        format!(
            "Failed to inspect skills target root {}: {error}",
            target_root.display()
        )
    })?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(format!(
            "Refusing unsafe skills target root: {}",
            target_root.display()
        ));
    }
    Ok(())
}

fn remove_stale_temp_skill_dir(temp_dir: &Path) -> Result<(), String> {
    match fs::symlink_metadata(temp_dir) {
        Ok(meta) if meta.file_type().is_symlink() => Err(format!(
            "Refusing to remove symlinked temporary skill directory: {}",
            temp_dir.display()
        )),
        Ok(meta) if meta.is_dir() => fs::remove_dir_all(temp_dir).map_err(|error| {
            format!(
                "Failed to remove temporary skill directory {}: {error}",
                temp_dir.display()
            )
        }),
        Ok(_) => fs::remove_file(temp_dir).map_err(|error| {
            format!(
                "Failed to remove temporary skill path {}: {error}",
                temp_dir.display()
            )
        }),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!(
            "Failed to inspect temporary skill directory {}: {error}",
            temp_dir.display()
        )),
    }
}

fn remove_dangling_skill_symlink(path: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
        if let Ok(meta) = fs::symlink_metadata(path) {
            if (meta.file_attributes() & FILE_ATTRIBUTE_DIRECTORY) != 0 {
                return fs::remove_dir(path);
            }
        }
    }
    fs::remove_file(path)
}

fn install_one_skill_copy(
    source_dir: &Path,
    target_root: &Path,
    skill_name: &str,
) -> Result<(), String> {
    ensure_existing_skill_target_root_safe(target_root)?;
    let target_dir = target_root.join(skill_name);
    let seq = ATOMIC_WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let temp_dir = target_root.join(format!(".opencli-install-{skill_name}-{pid}-{seq}.tmp"));
    let backup_dir = target_root.join(format!(".opencli-backup-{skill_name}-{pid}-{seq}.tmp"));

    remove_stale_temp_skill_dir(&temp_dir)?;
    remove_stale_temp_skill_dir(&backup_dir)?;

    let stage_res = (|| {
        copy_skill_dir(source_dir, &temp_dir)?;
        fs::write(
            managed_skill_marker_path(&temp_dir),
            managed_skill_marker(skill_name),
        )
        .map_err(|error| {
            format!(
                "Failed to write managed skill marker for {}: {error}",
                temp_dir.display()
            )
        })
    })();
    if let Err(error) = stage_res {
        let _ = remove_stale_temp_skill_dir(&temp_dir);
        return Err(error);
    }

    // Move existing managed target to a temporary backup before swapping so a
    // failed rename (e.g., Windows AV/IDE file handle lock) rolls back cleanly
    // instead of permanently deleting the working skill.
    let mut moved_to_backup = false;
    match inspect_skill_dir_under(&target_dir, None)? {
        SkillDirKind::Missing => {}
        SkillDirKind::Managed => {
            fs::rename(&target_dir, &backup_dir).map_err(|error| {
                let _ = remove_stale_temp_skill_dir(&temp_dir);
                format!(
                    "Failed to stage backup for managed skill {}: {error}",
                    target_dir.display()
                )
            })?;
            moved_to_backup = true;
        }
        SkillDirKind::DanglingSymlink => {
            if let Err(error) = remove_dangling_skill_symlink(&target_dir) {
                let _ = remove_stale_temp_skill_dir(&temp_dir);
                return Err(format!(
                    "Failed to remove broken skill symlink {}: {error}",
                    target_dir.display()
                ));
            }
        }
        SkillDirKind::Unmanaged | SkillDirKind::LinkedInsideHome => {
            let _ = remove_stale_temp_skill_dir(&temp_dir);
            return Err(format!(
                "Refusing to remove non-OpenCLI-managed skill target: {}",
                target_dir.display()
            ));
        }
    }

    if let Err(error) = fs::rename(&temp_dir, &target_dir) {
        let _ = remove_stale_temp_skill_dir(&temp_dir);
        if moved_to_backup {
            let _ = fs::rename(&backup_dir, &target_dir);
        }
        return Err(format!(
            "Failed to install skill {} into {}: {error}",
            skill_name,
            target_dir.display()
        ));
    }

    if moved_to_backup {
        let _ = remove_stale_temp_skill_dir(&backup_dir);
    }
    Ok(())
}

fn install_opencli_skills_into_targets_with_home(
    skills: &[(String, PathBuf)],
    targets: Vec<(String, PathBuf)>,
    home_root: Option<&Path>,
) -> SkillInstallResult {
    let _guard = SKILL_INSTALL_LOCK.get_or_init(|| Mutex::new(())).lock().ok();
    let mut conflicts = Vec::new();
    let mut linked_entries: Vec<(String, String)> = Vec::new();
    for (target_name, target_root) in &targets {
        if let Err(error) = ensure_existing_skill_target_root_safe(target_root) {
            return SkillInstallResult {
                status: "error".to_string(),
                message: error,
                installed: Vec::new(),
                skipped: Vec::new(),
            };
        }
        for (name, _) in skills {
            let target_dir = target_root.join(name);
            match inspect_skill_dir_under(&target_dir, home_root) {
                Ok(SkillDirKind::Unmanaged) => conflicts.push(target_dir.display().to_string()),
                Ok(SkillDirKind::LinkedInsideHome) => {
                    linked_entries.push((target_name.clone(), name.clone()));
                }
                Ok(SkillDirKind::Managed | SkillDirKind::Missing | SkillDirKind::DanglingSymlink) => {}
                Err(error) => {
                    return SkillInstallResult {
                        status: "error".to_string(),
                        message: error,
                        installed: Vec::new(),
                        skipped: Vec::new(),
                    }
                }
            }
        }
    }
    if !conflicts.is_empty() {
        return SkillInstallResult {
            status: "conflict".to_string(),
            message: format!(
                "Refusing to overwrite non-OpenCLI-managed skills: {}",
                conflicts.join(", ")
            ),
            installed: Vec::new(),
            skipped: conflicts,
        };
    }

    let mut installed = Vec::new();
    let mut skipped = Vec::new();
    for (target_name, target_root) in targets {
        for (skill_name, source_dir) in skills {
            if linked_entries
                .iter()
                .any(|(t, s)| t == &target_name && s == skill_name)
            {
                skipped.push(format!("{target_name}:{skill_name} (linked)"));
                continue;
            }
            if let Err(error) = install_one_skill_copy(source_dir, &target_root, skill_name) {
                return SkillInstallResult {
                    status: "error".to_string(),
                    message: error,
                    installed,
                    skipped,
                };
            }
            installed.push(format!("{target_name}:{skill_name}"));
        }
    }

    let message = if skipped.is_empty() {
        format!("Installed {} OpenCLI skill copies.", installed.len())
    } else if installed.is_empty() {
        format!(
            "All {} OpenCLI skills are already linked in place.",
            skipped.len()
        )
    } else {
        format!(
            "Installed {} OpenCLI skill copies ({} already linked).",
            installed.len(),
            skipped.len()
        )
    };

    SkillInstallResult {
        status: "installed".to_string(),
        message,
        installed,
        skipped,
    }
}

fn install_opencli_skills_into_targets(
    skills: &[(String, PathBuf)],
    targets: Vec<(String, PathBuf)>,
) -> SkillInstallResult {
    install_opencli_skills_into_targets_with_home(skills, targets, None)
}

fn skills_status_blocking() -> SkillsStatus {
    let available_skills: Vec<String> = available_opencli_skill_dirs()
        .map(|dirs| dirs.into_iter().map(|(name, _)| name).collect())
        .unwrap_or_default();
    let home = user_home_dir();
    let target_specs = [
        ("claude", Path::new(".claude/skills")),
        ("agents", Path::new(".agents/skills")),
    ];

    let canonical_home = fs::canonicalize(&home).ok();
    let mut targets = Vec::new();
    for (target_id, rel) in target_specs {
        let dir = home.join(rel);
        let mut installed = Vec::new();
        let mut linked = Vec::new();
        let mut unmanaged = Vec::new();
        let mut missing = Vec::new();
        // Verify the target root (including symlinked parent dirs like ~/.claude or ~/.agents)
        // resolves strictly inside HOME when present.
        let root_safe = if dir.exists() || fs::symlink_metadata(&dir).is_ok() {
            fs::canonicalize(&dir)
                .ok()
                .zip(canonical_home.as_ref())
                .map(|(resolved, ch)| resolved.starts_with(ch))
                .unwrap_or(false)
        } else {
            true
        };
        if !root_safe {
            missing.extend(available_skills.iter().cloned());
        } else {
            for skill in &available_skills {
                let candidate = dir.join(skill);
                match inspect_skill_dir_under(&candidate, Some(&home)) {
                    Ok(SkillDirKind::Managed) => installed.push(skill.clone()),
                    Ok(SkillDirKind::LinkedInsideHome) => linked.push(skill.clone()),
                    Ok(SkillDirKind::Unmanaged) => unmanaged.push(skill.clone()),
                    Ok(SkillDirKind::Missing | SkillDirKind::DanglingSymlink) | Err(_) => {
                        missing.push(skill.clone());
                    }
                }
            }
        }
        targets.push(SkillTargetReport {
            target: target_id.to_string(),
            path: dir.display().to_string(),
            installed,
            linked,
            unmanaged,
            missing,
        });
    }

    let any_installed = targets
        .iter()
        .any(|t| !t.installed.is_empty() || !t.linked.is_empty());
    let all_installed = !available_skills.is_empty()
        && targets
            .iter()
            .all(|t| t.missing.is_empty() && t.unmanaged.is_empty());

    SkillsStatus {
        available_skills,
        targets,
        any_installed,
        all_installed,
    }
}

#[tauri::command]
async fn skills_status() -> SkillsStatus {
    tauri::async_runtime::spawn_blocking(skills_status_blocking)
        .await
        .unwrap_or_else(|_| SkillsStatus {
            available_skills: Vec::new(),
            targets: Vec::new(),
            any_installed: false,
            all_installed: false,
        })
}

fn install_opencli_skills_blocking(target: String) -> SkillInstallResult {
    let skills = match available_opencli_skill_dirs() {
        Ok(skills) => skills,
        Err(error) => {
            return SkillInstallResult {
                status: "not_available".to_string(),
                message: error,
                installed: Vec::new(),
                skipped: Vec::new(),
            }
        }
    };
    let targets = match skill_install_targets(&target) {
        Ok(targets) => targets,
        Err(error) => {
            return SkillInstallResult {
                status: "error".to_string(),
                message: error,
                installed: Vec::new(),
                skipped: Vec::new(),
            }
        }
    };

    install_opencli_skills_into_targets(&skills, targets)
}

#[tauri::command]
async fn install_opencli_skills(target: String) -> SkillInstallResult {
    tauri::async_runtime::spawn_blocking(move || install_opencli_skills_blocking(target))
        .await
        .unwrap_or_else(|error| SkillInstallResult {
            status: "error".to_string(),
            message: error.to_string(),
            installed: Vec::new(),
            skipped: Vec::new(),
        })
}

fn read_http_response(stream: &mut TcpStream) -> Result<(u16, String), String> {
    let mut buffer = Vec::new();
    stream
        .take((MAX_HTTP_RESPONSE_BYTES + 1) as u64)
        .read_to_end(&mut buffer)
        .map_err(|error| error.to_string())?;
    if buffer.len() > MAX_HTTP_RESPONSE_BYTES {
        return Err(format!(
            "server response exceeds {MAX_HTTP_RESPONSE_BYTES} bytes"
        ));
    }

    let header_end = buffer
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .map(|position| position + 4)
        .ok_or_else(|| "malformed server response".to_string())?;

    let headers = String::from_utf8_lossy(&buffer[..header_end]);
    let status = headers
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| "missing server response status".to_string())?;
    let body = String::from_utf8_lossy(&buffer[header_end..]).to_string();
    Ok((status, body))
}

fn render_status() -> String {
    let status = app_status_blocking();
    format!(
        "{APP_NAME} app server running\nApp version: {}\nPlatform: {}\nCapability keep awake: {}\nCapability privileged uninstall: {}\nClaude skills target: {}\nAgents skills target: {}\nEndpoint: {}\nCLI shim: {}\nOpenCLI daemon port: {}\n",
        status.app_version,
        status.environment.platform,
        status.environment.capabilities.keep_awake,
        status.environment.capabilities.privileged_uninstall,
        status.environment.skill_targets.claude,
        status.environment.skill_targets.agents,
        status.server.endpoint,
        status.cli.expected_path,
        OPENCLI_DAEMON_PORT
    )
}

fn wait_child_with_timeout(
    mut child: Child,
    timeout: Duration,
    process_label: &str,
) -> CommandRunResponse {
    let pid = child.id();
    register_child(pid);
    let mut stdout_handle = child.stdout.take().map(|mut stdout| {
        thread::spawn(move || {
            let mut buffer = Vec::new();
            let _ = stdout.read_to_end(&mut buffer);
            buffer
        })
    });
    let mut stderr_handle = child.stderr.take().map(|mut stderr| {
        thread::spawn(move || {
            let mut buffer = Vec::new();
            let _ = stderr.read_to_end(&mut buffer);
            buffer
        })
    });

    let start = SystemTime::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                unregister_child(pid);
                let stdout = stdout_handle
                    .take()
                    .and_then(|handle| handle.join().ok())
                    .unwrap_or_default();
                let stderr = stderr_handle
                    .take()
                    .and_then(|handle| handle.join().ok())
                    .unwrap_or_default();
                return CommandRunResponse {
                    exit_code: status.code().unwrap_or(1),
                    stdout: String::from_utf8_lossy(&stdout).to_string(),
                    stderr: String::from_utf8_lossy(&stderr).to_string(),
                };
            }
            Ok(None) => {
                if start.elapsed().unwrap_or_default() >= timeout {
                    force_kill_pid(pid);
                    let _ = child.kill();
                    let _ = child.wait();
                    unregister_child(pid);
                    // Detach stdout/stderr reader threads on forced timeout so a
                    // stubborn descendant holding a pipe open cannot hang us.
                    drop(stdout_handle.take());
                    drop(stderr_handle.take());
                    return CommandRunResponse {
                        exit_code: 70,
                        stdout: String::new(),
                        stderr: format!(
                            "{process_label} timed out after {} seconds and was killed.\n",
                            timeout.as_secs()
                        ),
                    };
                }
                thread::sleep(Duration::from_millis(100));
            }
            Err(error) => {
                force_kill_pid(pid);
                unregister_child(pid);
                drop(stdout_handle.take());
                drop(stderr_handle.take());
                return CommandRunResponse {
                    exit_code: 70,
                    stdout: String::new(),
                    stderr: format!("Failed to wait for {process_label}: {error}\n"),
                };
            }
        }
    }
}

fn command_timeout(request: &CommandRunRequest) -> Duration {
    request
        .timeout_ms
        .map(Duration::from_millis)
        .filter(|timeout| !timeout.is_zero())
        .map(|timeout| timeout.min(MAX_COMMAND_TIMEOUT))
        .unwrap_or(COMMAND_TIMEOUT)
}

fn format_command_run_failure(response: &CommandRunResponse) -> String {
    let stderr = response.stderr.trim();
    let stdout = response.stdout.trim();
    let output = if !stderr.is_empty() {
        stderr
    } else if !stdout.is_empty() {
        stdout
    } else if response.exit_code != 0 {
        "command exited without output"
    } else {
        ""
    };
    if output.is_empty() {
        String::new()
    } else {
        format!("opencli exited {}: {}", response.exit_code, output)
    }
}

fn opencli_command_runs() -> &'static Mutex<HashMap<String, OpenCliCommandProcess>> {
    OPENCLI_COMMAND_RUNS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn opencli_command_timeout(timeout_ms: Option<u64>) -> Duration {
    timeout_ms
        .map(Duration::from_millis)
        .filter(|timeout| !timeout.is_zero())
        .map(|timeout| timeout.min(MAX_OPENCLI_COMMAND_TIMEOUT))
        .unwrap_or(OPENCLI_COMMAND_TIMEOUT)
}

fn opencli_manifest_path() -> Result<PathBuf, String> {
    let (_, entry) = resolve_opencli_entry()
        .ok_or_else(|| "OpenCLI runtime entry was not found.".to_string())?;
    let root = opencli_package_root_from_entry(&entry)
        .ok_or_else(|| "OpenCLI package root was not found.".to_string())?;
    Ok(root.join("cli-manifest.json"))
}

fn read_opencli_manifest() -> Result<Vec<OpenCliCommandManifestEntry>, String> {
    let path = opencli_manifest_path()?;
    let content = fs::read_to_string(&path)
        .map_err(|error| format!("Failed to read OpenCLI command manifest: {error}"))?;
    serde_json::from_str::<Vec<OpenCliCommandManifestEntry>>(&content).map_err(|error| {
        format!(
            "Failed to parse OpenCLI command manifest {}: {error}",
            path.display()
        )
    })
}

fn opencli_command_template(command: &OpenCliCommandManifestEntry) -> String {
    let mut parts = vec![
        "opencli".to_string(),
        command.site.clone(),
        command.name.clone(),
    ];
    for arg in &command.args {
        if arg.positional.unwrap_or(false) {
            parts.push(format!("{{{}}}", arg.name));
        } else {
            parts.push(format!("--{}", arg.name));
            if arg.arg_type.as_deref() != Some("boolean") {
                let placeholder = arg
                    .default
                    .as_ref()
                    .map(opencli_arg_default_template_value)
                    .unwrap_or_else(|| format!("{{{}}}", arg.name));
                parts.push(placeholder);
            }
        }
    }
    parts.join(" ")
}

fn opencli_arg_default_template_value(value: &serde_json::Value) -> String {
    let raw = match value {
        serde_json::Value::String(raw) => raw.clone(),
        serde_json::Value::Number(raw) => raw.to_string(),
        serde_json::Value::Bool(raw) => raw.to_string(),
        _ => value.to_string(),
    };
    opencli_command_quote_token(&raw)
}

fn opencli_command_quote_token(raw: &str) -> String {
    if !raw.is_empty()
        && raw.chars().all(|ch| {
            ch.is_ascii_alphanumeric()
                || matches!(ch, '.' | '_' | '-' | '/' | ':' | '=' | '@' | '%' | '+')
        })
    {
        return raw.to_string();
    }
    format!("\"{}\"", raw.replace('\\', "\\\\").replace('"', "\\\""))
}

fn opencli_command_catalog_template(command: &OpenCliCommandManifestEntry) -> String {
    let expected_prefix = format!("opencli {} {}", command.site, command.name);
    command
        .example
        .as_ref()
        .filter(|example| {
            let raw = example.as_str();
            raw == expected_prefix
                || raw
                    .strip_prefix(&expected_prefix)
                    .is_some_and(|tail| tail.starts_with(char::is_whitespace))
        })
        .cloned()
        .unwrap_or_else(|| opencli_command_template(command))
}

fn opencli_config_dir() -> PathBuf {
    if let Ok(raw) = std::env::var("OPENCLI_CONFIG_DIR") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    user_home_dir().join(".opencli")
}

fn dir_fingerprint(dir: &Path, out: &mut Vec<String>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut items: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    items.sort();
    for path in items {
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        let secs = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);
        out.push(format!("{}:{}:{secs}", path.display(), meta.len()));
        if meta.is_dir() {
            if let Ok(children) = fs::read_dir(&path) {
                let mut child_paths: Vec<PathBuf> = children.flatten().map(|e| e.path()).collect();
                child_paths.sort();
                for child in child_paths {
                    if let Ok(cmeta) = fs::metadata(&child) {
                        let csecs = cmeta
                            .modified()
                            .ok()
                            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                            .map(|d| d.as_secs())
                            .unwrap_or(0);
                        out.push(format!("{}:{}:{csecs}", child.display(), cmeta.len()));
                    }
                }
            }
        }
    }
}

fn parse_live_catalog_stdout(stdout: &str) -> Result<Vec<OpenCliCommandManifestEntry>, String> {
    if stdout.trim().is_empty() {
        return Err("Empty catalog response from OpenCLI runtime.".to_string());
    }
    extract_json_array_or_envelope::<OpenCliCommandManifestEntry>(stdout)
        .ok_or_else(|| "Failed to decode live OpenCLI catalog JSON.".to_string())
}

fn live_catalog_cache() -> &'static Mutex<Option<(String, Vec<OpenCliCommandManifestEntry>)>> {
    LIVE_CATALOG_CACHE.get_or_init(|| Mutex::new(None))
}

fn read_live_opencli_manifest(
    force_refresh: bool,
) -> Result<Vec<OpenCliCommandManifestEntry>, String> {
    let config_dir = opencli_config_dir();
    let user_clis = config_dir.join("clis");
    let user_plugins = config_dir.join("plugins");

    let mut fp_parts = Vec::new();
    dir_fingerprint(&user_clis, &mut fp_parts);
    dir_fingerprint(&user_plugins, &mut fp_parts);

    // Fast path: when no user adapters or plugins exist, bundled cli-manifest.json is exact.
    if fp_parts.is_empty() {
        return read_opencli_manifest();
    }

    let entry_key = resolve_opencli_entry()
        .map(|(_, path)| {
            let meta = fs::metadata(&path).ok();
            let len = meta.as_ref().map(|m| m.len()).unwrap_or(0);
            let mtime = meta
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            format!("{}:{len}:{mtime}", path.display())
        })
        .unwrap_or_default();
    let cache_key = format!("{entry_key}|{}", fp_parts.join(";"));

    if !force_refresh {
        if let Ok(cache) = live_catalog_cache().lock() {
            if let Some((ref cached_key, ref entries)) = *cache {
                if cached_key == &cache_key {
                    return Ok(entries.clone());
                }
            }
        }
    }

    let response = run_opencli_runtime(&CommandRunRequest {
        args: vec![
            "list".to_string(),
            "--catalog".to_string(),
            "-f".to_string(),
            "json".to_string(),
        ],
        cwd: user_home_dir().to_string_lossy().to_string(),
        stdin: Vec::new(),
        timeout_ms: Some(15_000),
        env: BTreeMap::new(),
    });
    if response.exit_code == 0 {
        if let Ok(entries) = parse_live_catalog_stdout(&response.stdout) {
            if let Ok(mut cache) = live_catalog_cache().lock() {
                *cache = Some((cache_key, entries.clone()));
            }
            return Ok(entries);
        }
    }

    // Graceful fallback if the runtime predates `opencli list --catalog`.
    read_opencli_manifest()
}

fn build_opencli_command_catalog_with_refresh(
    force_refresh: bool,
) -> Result<OpenCliCommandCatalog, String> {
    let commands = read_live_opencli_manifest(force_refresh)?
        .into_iter()
        .filter(|command| !command.site.trim().is_empty() && !command.name.trim().is_empty())
        .map(|command| OpenCliCommandCatalogEntry {
            site: command.site.clone(),
            name: command.name.clone(),
            description: command.description.clone(),
            access: command.access.clone(),
            browser: command.browser.unwrap_or(false),
            domain: command.domain.clone(),
            strategy: command.strategy.clone(),
            args: command.args.clone(),
            command_template: opencli_command_catalog_template(&command),
            default_format: command.default_format.clone(),
            origin: command
                .origin
                .clone()
                .unwrap_or_else(|| "builtin".to_string()),
        })
        .collect();
    Ok(OpenCliCommandCatalog { commands })
}

#[tauri::command]
async fn opencli_command_catalog(
    force_refresh: Option<bool>,
) -> Result<OpenCliCommandCatalog, String> {
    let force = force_refresh.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || build_opencli_command_catalog_with_refresh(force))
        .await
        .map_err(|error| error.to_string())?
}

fn find_opencli_manifest_command(
    site: &str,
    command: &str,
) -> Result<OpenCliCommandManifestEntry, String> {
    read_live_opencli_manifest(false)?
        .into_iter()
        .find(|entry| entry.site == site && entry.name == command)
        .ok_or_else(|| {
            format!("OpenCLI command is not allowed or does not exist: {site} {command}")
        })
}

fn validate_opencli_command_request(request: &OpenCliCommandStartRequest) -> Result<(), String> {
    if request.site.trim().is_empty() || request.command.trim().is_empty() {
        return Err("OpenCLI site and command are required.".to_string());
    }
    validate_opencli_command_run_id(&request.run_id, "cmd")?;
    if request.args.len() > 64 {
        return Err("OpenCLI command has too many arguments.".to_string());
    }
    for value in request
        .args
        .iter()
        .chain([&request.site, &request.command].into_iter())
    {
        if value.contains('\0') {
            return Err("OpenCLI command arguments cannot contain NUL bytes.".to_string());
        }
        if value.len() > 16 * 1024 {
            return Err("OpenCLI command argument is too large.".to_string());
        }
    }
    Ok(())
}

fn validate_opencli_command_run_id(run_id: &str, prefix: &str) -> Result<(), String> {
    let expected_prefix = format!("{prefix}-");
    if !run_id.starts_with(&expected_prefix) {
        return Err(format!(
            "OpenCLI command run id must start with {expected_prefix}."
        ));
    }
    if run_id.len() > 80 {
        return Err("OpenCLI command run id is too large.".to_string());
    }
    if !run_id
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
    {
        return Err("OpenCLI command run id contains unsupported characters.".to_string());
    }
    Ok(())
}

fn opencli_arg_is_bool(arg: &OpenCliCommandArg) -> bool {
    matches!(arg.arg_type.as_deref(), Some("bool") | Some("boolean"))
}

fn opencli_bool_value(value: &str) -> bool {
    matches!(
        value.to_ascii_lowercase().as_str(),
        "true" | "false" | "1" | "0" | "yes" | "no"
    )
}

fn opencli_validate_arg_value(arg: &OpenCliCommandArg, value: &str) -> Result<(), String> {
    if let Some(choices) = arg.choices.as_ref() {
        if !choices.iter().any(|choice| choice == value) {
            return Err(format!(
                "Argument {} must be one of: {}.",
                arg.name,
                choices.join(", ")
            ));
        }
    }

    match arg.arg_type.as_deref() {
        Some("int") => value
            .parse::<i64>()
            .map(|_| ())
            .map_err(|_| format!("Argument {} must be an integer.", arg.name)),
        Some("number") | Some("float") => value
            .parse::<f64>()
            .map(|_| ())
            .map_err(|_| format!("Argument {} must be a number.", arg.name)),
        Some("bool") | Some("boolean") => {
            if opencli_bool_value(value) {
                Ok(())
            } else {
                Err(format!("Argument {} must be a boolean.", arg.name))
            }
        }
        _ => Ok(()),
    }
}

fn opencli_value_can_follow_option(arg: &OpenCliCommandArg, value: &str) -> bool {
    if !value.starts_with('-') {
        return true;
    }
    matches!(arg.arg_type.as_deref(), Some("int" | "number" | "float"))
        && opencli_validate_arg_value(arg, value).is_ok()
}

fn opencli_validate_global_format(value: &str) -> Result<(), String> {
    const FORMATS: &[&str] = &[
        "table", "plain", "json", "yaml", "yml", "md", "markdown", "csv",
    ];
    if FORMATS.contains(&value) {
        Ok(())
    } else {
        Err(format!(
            "Global format must be one of: {}.",
            FORMATS.join(", ")
        ))
    }
}

fn validate_opencli_command_manifest_args(
    command: &OpenCliCommandManifestEntry,
    args: &[String],
) -> Result<(), String> {
    let mut options: HashMap<&str, &OpenCliCommandArg> = HashMap::new();
    let mut positionals = Vec::new();
    for arg in &command.args {
        if arg.positional.unwrap_or(false) {
            positionals.push(arg);
        } else {
            options.insert(arg.name.as_str(), arg);
        }
    }

    let mut seen_options: HashMap<&str, bool> = HashMap::new();
    let mut positional_index = 0usize;
    let mut index = 0usize;
    while index < args.len() {
        let token = args[index].as_str();
        if token == "--" {
            return Err("OpenCLI command passthrough arguments are not supported.".to_string());
        }

        if let Some(raw_name) = token.strip_prefix("--") {
            let (name, inline_value) = raw_name
                .split_once('=')
                .map(|(name, value)| (name, Some(value)))
                .unwrap_or((raw_name, None));
            if name.is_empty() {
                return Err("OpenCLI command option name is empty.".to_string());
            }

            if name == "format" {
                let value = match inline_value {
                    Some(value) => value,
                    None => {
                        index += 1;
                        args.get(index)
                            .map(String::as_str)
                            .ok_or_else(|| "Global option --format requires a value.".to_string())?
                    }
                };
                opencli_validate_global_format(value)?;
                index += 1;
                continue;
            }

            let Some(arg) = options.get(name).copied() else {
                return Err(format!(
                    "Unsupported option for opencli {} {}: --{}",
                    command.site, command.name, name
                ));
            };
            seen_options.insert(arg.name.as_str(), true);

            if opencli_arg_is_bool(arg) {
                if let Some(value) = inline_value {
                    opencli_validate_arg_value(arg, value)?;
                } else if let Some(next) = args.get(index + 1).map(String::as_str) {
                    if opencli_bool_value(next) {
                        opencli_validate_arg_value(arg, next)?;
                        index += 1;
                    }
                }
                index += 1;
                continue;
            }

            let value = match inline_value {
                Some(value) => value,
                None => {
                    index += 1;
                    let value = args
                        .get(index)
                        .map(String::as_str)
                        .ok_or_else(|| format!("Option --{} requires a value.", arg.name))?;
                    if !opencli_value_can_follow_option(arg, value) {
                        return Err(format!("Option --{} requires a value.", arg.name));
                    }
                    value
                }
            };
            opencli_validate_arg_value(arg, value)?;
            index += 1;
            continue;
        }

        if token == "-f" {
            index += 1;
            let value = args
                .get(index)
                .map(String::as_str)
                .ok_or_else(|| "Global option -f requires a value.".to_string())?;
            opencli_validate_global_format(value)?;
            index += 1;
            continue;
        }

        if token.starts_with('-') {
            return Err(format!(
                "Unsupported short option for opencli {} {}: {}",
                command.site, command.name, token
            ));
        }

        let Some(arg) = positionals.get(positional_index).copied() else {
            return Err(format!(
                "Too many positional arguments for opencli {} {}.",
                command.site, command.name
            ));
        };
        opencli_validate_arg_value(arg, token)?;
        positional_index += 1;
        index += 1;
    }

    for arg in positionals.iter().skip(positional_index) {
        if arg.required.unwrap_or(false) {
            return Err(format!(
                "Missing required positional argument {}.",
                arg.name
            ));
        }
    }

    for arg in options.values() {
        if arg.required.unwrap_or(false) && !seen_options.contains_key(arg.name.as_str()) {
            return Err(format!("Missing required option --{}.", arg.name));
        }
    }

    Ok(())
}

fn reserve_opencli_command_slot() -> Result<(), String> {
    let mut current = OPENCLI_COMMAND_RUN_COUNT.load(Ordering::Acquire);
    loop {
        if current >= MAX_OPENCLI_COMMAND_RUNS {
            return Err("Too many OpenCLI commands are already running.".to_string());
        }
        match OPENCLI_COMMAND_RUN_COUNT.compare_exchange_weak(
            current,
            current + 1,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) {
            Ok(_) => return Ok(()),
            Err(next) => current = next,
        }
    }
}

fn release_opencli_command_slot() {
    OPENCLI_COMMAND_RUN_COUNT.fetch_sub(1, Ordering::AcqRel);
}

fn emit_opencli_command_output(
    app: &AppHandle,
    event_name: &'static str,
    run_id: &str,
    stream: &str,
    chunk: String,
) {
    let _ = app.emit(
        event_name,
        OpenCliCommandOutputEvent {
            run_id: run_id.to_string(),
            stream: stream.to_string(),
            chunk,
        },
    );
}

fn spawn_opencli_output_reader<R>(
    app: AppHandle,
    run_id: String,
    event_name: &'static str,
    stream: &'static str,
    reader: R,
) -> thread::JoinHandle<()>
where
    R: Read + Send + 'static,
{
    thread::spawn(move || {
        let mut reader = BufReader::new(reader);
        let mut buffer = Vec::new();
        loop {
            buffer.clear();
            match reader.read_until(b'\n', &mut buffer) {
                Ok(0) => break,
                Ok(_) => emit_opencli_command_output(
                    &app,
                    event_name,
                    &run_id,
                    stream,
                    String::from_utf8_lossy(&buffer).to_string(),
                ),
                Err(error) => {
                    emit_opencli_command_output(
                        &app,
                        event_name,
                        &run_id,
                        "stderr",
                        format!("Failed to read {stream}: {error}\n"),
                    );
                    break;
                }
            }
        }
    })
}

struct OpenCliCommandSlotGuard {
    run_id: String,
    active: bool,
}

impl OpenCliCommandSlotGuard {
    fn acquire(run_id: String, canceled: Arc<AtomicBool>) -> Result<Self, String> {
        reserve_opencli_command_slot()?;
        let insert_res = match opencli_command_runs().lock() {
            Ok(mut runs) => {
                if runs.contains_key(&run_id) {
                    Err("OpenCLI command run id is already active.".to_string())
                } else {
                    // Atomically reserve run_id under the mutex before spawning the child.
                    runs.insert(
                        run_id.clone(),
                        OpenCliCommandProcess { pid: 0, canceled },
                    );
                    Ok(())
                }
            }
            Err(_) => Err("OpenCLI command run registry is poisoned.".to_string()),
        };
        if let Err(err) = insert_res {
            release_opencli_command_slot();
            return Err(err);
        }
        Ok(Self {
            run_id,
            active: true,
        })
    }

    fn set_pid(&self, pid: u32) {
        if let Ok(mut runs) = opencli_command_runs().lock() {
            if let Some(entry) = runs.get_mut(&self.run_id) {
                entry.pid = pid;
            }
        }
    }

    fn detach_process_entry(&self) {
        if let Ok(mut runs) = opencli_command_runs().lock() {
            runs.remove(&self.run_id);
        }
    }
}

impl Drop for OpenCliCommandSlotGuard {
    fn drop(&mut self) {
        if self.active {
            self.detach_process_entry();
            release_opencli_command_slot();
            self.active = false;
        }
    }
}

fn spawn_opencli_command_runner(
    app: AppHandle,
    run_id: String,
    mut child: Child,
    timeout: Duration,
    canceled: Arc<AtomicBool>,
    slot_guard: OpenCliCommandSlotGuard,
    output_event_name: &'static str,
    done_event_name: &'static str,
) {
    thread::spawn(move || {
        let _guard = slot_guard;
        let pid = child.id();
        let stdout_handle = child.stdout.take().map(|stdout| {
            spawn_opencli_output_reader(
                app.clone(),
                run_id.clone(),
                output_event_name,
                "stdout",
                stdout,
            )
        });
        let stderr_handle = child.stderr.take().map(|stderr| {
            spawn_opencli_output_reader(
                app.clone(),
                run_id.clone(),
                output_event_name,
                "stderr",
                stderr,
            )
        });

        let start = SystemTime::now();
        let mut timed_out = false;
        let mut canceled_at: Option<SystemTime> = None;
        let mut escalated_kill = false;
        let exit_code = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status.code().unwrap_or(1),
                Ok(None) => {
                    if start.elapsed().unwrap_or_default() >= timeout {
                        timed_out = true;
                        force_kill_pid(pid);
                        let _ = child.kill();
                        let _ = child.wait();
                        break 70;
                    }
                    if canceled.load(Ordering::Acquire) {
                        let first_seen = canceled_at.get_or_insert_with(SystemTime::now);
                        if !escalated_kill
                            && first_seen.elapsed().unwrap_or_default()
                                >= Duration::from_millis(1500)
                        {
                            escalated_kill = true;
                            force_kill_pid(pid);
                            let _ = child.kill();
                        }
                    }
                    thread::sleep(Duration::from_millis(100));
                }
                Err(error) => {
                    emit_opencli_command_output(
                        &app,
                        output_event_name,
                        &run_id,
                        "stderr",
                        format!("Failed to wait for OpenCLI command: {error}\n"),
                    );
                    break 70;
                }
            }
        };

        // Immediately remove the reaped PID from cancellation/active maps BEFORE
        // draining streams so a late cancel cannot signal a recycled OS PID.
        _guard.detach_process_entry();
        unregister_child(pid);

        let was_canceled = canceled.load(Ordering::Acquire);
        if timed_out || was_canceled {
            // Detach readers on forced kill so surviving descendants holding pipes
            // cannot deadlock the slot guard.
            drop(stdout_handle);
            drop(stderr_handle);
        } else {
            if let Some(handle) = stdout_handle {
                let _ = handle.join();
            }
            if let Some(handle) = stderr_handle {
                let _ = handle.join();
            }
        }
        let duration_ms = start
            .elapsed()
            .unwrap_or_default()
            .as_millis()
            .try_into()
            .unwrap_or(u64::MAX);
        // Drop slot guard before emitting done so callers immediately see the freed slot.
        drop(_guard);
        let _ = app.emit(
            done_event_name,
            OpenCliCommandDoneEvent {
                run_id,
                exit_code,
                duration_ms,
                timed_out,
                canceled: was_canceled,
            },
        );
    });
}

#[tauri::command]
async fn opencli_command_start(
    app: AppHandle,
    request: OpenCliCommandStartRequest,
) -> Result<OpenCliCommandStartResponse, String> {
    tauri::async_runtime::spawn_blocking(move || opencli_command_start_blocking(app, request))
        .await
        .map_err(|error| error.to_string())?
}

fn opencli_command_start_blocking(
    app: AppHandle,
    request: OpenCliCommandStartRequest,
) -> Result<OpenCliCommandStartResponse, String> {
    validate_opencli_command_request(&request)?;
    let allowed = find_opencli_manifest_command(&request.site, &request.command)?;
    validate_opencli_command_manifest_args(&allowed, &request.args)?;
    opencli_command_start_with_events(
        app,
        request,
        "cmd",
        OPENCLI_COMMAND_OUTPUT_EVENT,
        OPENCLI_COMMAND_DONE_EVENT,
    )
}

fn opencli_command_start_with_events(
    app: AppHandle,
    request: OpenCliCommandStartRequest,
    run_id_prefix: &str,
    output_event_name: &'static str,
    done_event_name: &'static str,
) -> Result<OpenCliCommandStartResponse, String> {
    validate_opencli_command_run_id(&request.run_id, run_id_prefix)?;
    let run_id = request.run_id.clone();
    let canceled = Arc::new(AtomicBool::new(false));
    let slot_guard = OpenCliCommandSlotGuard::acquire(run_id.clone(), canceled.clone())?;

    let status = runtime_status();
    let Some(node) = status.node_path else {
        return Err(status
            .last_error
            .unwrap_or_else(|| "Node binary was not found.".to_string()));
    };
    let Some(entry) = status.opencli_entry else {
        return Err(status
            .last_error
            .unwrap_or_else(|| "OpenCLI runtime entry was not found.".to_string()));
    };

    let mut argv = vec![request.site.clone(), request.command.clone()];
    argv.extend(request.args.clone());

    let mut command = Command::new(node);
    configure_child_process_group(hide_windows_console(&mut command))
        .arg(entry)
        .args(argv)
        .current_dir(user_home_dir());
    configure_opencli_runtime_environment(&mut command)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    match command.spawn() {
        Ok(child) => {
            let pid = child.id();
            register_child(pid);
            slot_guard.set_pid(pid);
            if canceled.load(Ordering::Acquire) {
                force_kill_pid(pid);
            }
            spawn_opencli_command_runner(
                app,
                run_id.clone(),
                child,
                opencli_command_timeout(request.timeout_ms),
                canceled,
                slot_guard,
                output_event_name,
                done_event_name,
            );
            Ok(OpenCliCommandStartResponse { run_id })
        }
        Err(error) => Err(format!("Failed to launch OpenCLI command: {error}")),
    }
}

const ALLOWED_FORWARDED_ENV_VARS: &[&str] = &[
    "OPENCLI_WINDOW",
    "OPENCLI_CLOSE_OWNED_TAB",
    "OPENCLI_PROFILE",
    "OPENCLI_VERBOSE",
    "OPENCLI_BROWSER_IDLE_TIMEOUT",
    "OPENCLI_BROWSER_COMMAND_TIMEOUT",
    "OPENCLI_BROWSER_CONNECT_TIMEOUT",
    "OPENCLI_CONFIG_DIR",
    "OPENCLI_CDP_ENDPOINT",
    "OPENCLI_CDP_TARGET",
    "NO_COLOR",
    "FORCE_COLOR",
];

fn collect_forwarded_caller_env() -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    for key in ALLOWED_FORWARDED_ENV_VARS {
        if let Ok(value) = std::env::var(key) {
            if !value.contains('\0') && value.len() <= 4096 {
                env.insert((*key).to_string(), value);
            }
        }
    }
    env
}

fn apply_forwarded_caller_env<'a>(
    command: &'a mut Command,
    caller_env: &BTreeMap<String, String>,
) -> &'a mut Command {
    for (key, value) in caller_env {
        if ALLOWED_FORWARDED_ENV_VARS.contains(&key.as_str())
            && !value.contains('\0')
            && value.len() <= 4096
        {
            command.env(key, value);
        }
    }
    command
}

fn configure_opencli_runtime_environment(command: &mut Command) -> &mut Command {
    let prefs = current_browser_preferences();
    command
        .env("OPENCLI_MANAGED_BY_APP", "1")
        .env("BROWSERBRIDGE_SOCKET_PATH", socket_path())
        .env("BROWSERBRIDGE_APP_ENDPOINT", socket_endpoint())
        // OpenCLI core owns a fixed daemon/extension bridge on 19825 now and
        // rejects this legacy override even when it is set to the default.
        .env_remove("OPENCLI_DAEMON_PORT")
        // Clear inherited launch env vars before applying UI preferences so
        // disabling Quiet Mode or Auto-close tabs actually takes effect.
        // Caller-supplied overrides via `apply_forwarded_caller_env` run after this.
        .env_remove("OPENCLI_WINDOW")
        .env_remove("OPENCLI_CLOSE_OWNED_TAB");
    if prefs.window_mode == "background" {
        command.env("OPENCLI_WINDOW", "background");
    }
    if prefs.close_owned_tab {
        command.env("OPENCLI_CLOSE_OWNED_TAB", "1");
    }
    command
}

fn validate_web_markdown_request(request: &WebMarkdownConvertRequest) -> Result<String, String> {
    validate_opencli_command_run_id(&request.run_id, "web-md")?;
    let normalized_url = validate_http_url(&request.url)?;
    if normalized_url.len() > 4096 {
        return Err("URL is too large.".to_string());
    }
    if let Some(wait) = request.wait {
        if wait > 60 {
            return Err("Wait seconds cannot exceed 60.".to_string());
        }
    }
    if let Some(wait_for) = request.wait_for.as_ref() {
        if wait_for.contains('\0') || wait_for.len() > 1024 {
            return Err("Wait-for selector is invalid or too large.".to_string());
        }
    }
    Ok(normalized_url)
}

fn web_markdown_command_request(
    request: WebMarkdownConvertRequest,
) -> Result<OpenCliCommandStartRequest, String> {
    let normalized_url = validate_web_markdown_request(&request)?;

    let mut args = vec![
        "--url".to_string(),
        normalized_url,
        "--stdout".to_string(),
        "true".to_string(),
        "--download-images".to_string(),
        "false".to_string(),
    ];

    if let Some(wait) = request.wait {
        args.push("--wait".to_string());
        args.push(wait.to_string());
    }
    if let Some(wait_for) = request
        .wait_for
        .as_ref()
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
    {
        args.push("--wait-for".to_string());
        args.push(wait_for.to_string());
    }
    if request.frames.unwrap_or(false) {
        args.push("--frames".to_string());
        args.push("all-same-origin".to_string());
    }

    Ok(OpenCliCommandStartRequest {
        site: "web".to_string(),
        command: "read".to_string(),
        args,
        run_id: request.run_id,
        timeout_ms: None,
    })
}

#[tauri::command]
async fn web_markdown_convert(
    app: AppHandle,
    request: WebMarkdownConvertRequest,
) -> Result<OpenCliCommandStartResponse, String> {
    tauri::async_runtime::spawn_blocking(move || web_markdown_convert_blocking(app, request))
        .await
        .map_err(|error| error.to_string())?
}

fn web_markdown_convert_blocking(
    app: AppHandle,
    request: WebMarkdownConvertRequest,
) -> Result<OpenCliCommandStartResponse, String> {
    let command_request = web_markdown_command_request(request)?;
    let allowed = find_opencli_manifest_command("web", "read")?;
    validate_opencli_command_manifest_args(&allowed, &command_request.args)?;
    opencli_command_start_with_events(
        app,
        command_request,
        "web-md",
        WEB_MARKDOWN_OUTPUT_EVENT,
        WEB_MARKDOWN_DONE_EVENT,
    )
}

#[tauri::command]
async fn web_markdown_cancel(run_id: String) -> Result<bool, String> {
    opencli_command_cancel(run_id).await
}

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
        .try_into()
        .unwrap_or(i64::MAX)
}

fn normalize_twitter_handle(raw: &str) -> Result<String, String> {
    let handle = raw
        .trim()
        .trim_start_matches('@')
        .trim_start_matches("https://x.com/")
        .trim_start_matches("https://twitter.com/")
        .trim_matches('/')
        .split('/')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if handle.is_empty() {
        return Err("Twitter/X handle is required.".to_string());
    }
    if handle.len() > 32
        || !handle
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
    {
        return Err(
            "Twitter/X handle must contain only letters, numbers, or underscore.".to_string(),
        );
    }
    Ok(handle)
}

fn account_archive_open_db_at(path: &Path) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let conn = Connection::open(path)
        .map_err(|error| format!("Failed to open account archive DB: {error}"))?;
    conn.busy_timeout(Duration::from_secs(5))
        .map_err(|error| format!("Failed to configure account archive busy timeout: {error}"))?;
    let user_version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|error| format!("Failed to read account archive schema version: {error}"))?;
    if user_version < ACCOUNT_ARCHIVE_SCHEMA_VERSION {
        let _guard = ACCOUNT_ARCHIVE_MIGRATION_LOCK
            .get_or_init(|| Mutex::new(()))
            .lock()
            .map_err(|_| "Account archive migration lock is poisoned.".to_string())?;
        let current_version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|error| {
                format!("Failed to re-read account archive schema version: {error}")
            })?;
        if current_version < ACCOUNT_ARCHIVE_SCHEMA_VERSION {
            conn.pragma_update(None, "journal_mode", "WAL")
                .map_err(|error| format!("Failed to configure account archive DB: {error}"))?;
            account_archive_migrate_db(&conn)?;
            conn.pragma_update(None, "user_version", ACCOUNT_ARCHIVE_SCHEMA_VERSION)
                .map_err(|error| format!("Failed to set account archive schema version: {error}"))?;
        }
    }
    Ok(conn)
}

fn account_archive_open_db() -> Result<Connection, String> {
    account_archive_open_db_at(&account_archive_db_path())
}

fn account_archive_migrate_db(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS archive_accounts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          platform TEXT NOT NULL,
          handle TEXT NOT NULL,
          display_name TEXT,
          profile_url TEXT,
          last_sync_at INTEGER,
          last_synced_post_id TEXT,
          last_error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(platform, handle)
        );

        CREATE TABLE IF NOT EXISTS archive_posts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          platform TEXT NOT NULL,
          platform_post_id TEXT NOT NULL,
          account_id INTEGER NOT NULL,
          author_handle TEXT NOT NULL,
          created_at_text TEXT NOT NULL,
          created_at_sort INTEGER NOT NULL DEFAULT 0,
          text TEXT NOT NULL,
          url TEXT NOT NULL,
          likes INTEGER NOT NULL DEFAULT 0,
          retweets INTEGER NOT NULL DEFAULT 0,
          replies INTEGER NOT NULL DEFAULT 0,
          views INTEGER NOT NULL DEFAULT 0,
          has_media INTEGER NOT NULL DEFAULT 0,
          media_json TEXT NOT NULL DEFAULT '[]',
          quoted_json TEXT,
          raw_json TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          first_seen_at INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL,
          FOREIGN KEY(account_id) REFERENCES archive_accounts(id),
          UNIQUE(platform, platform_post_id)
        );

        CREATE VIRTUAL TABLE IF NOT EXISTS archive_posts_fts
        USING fts5(platform_post_id UNINDEXED, author_handle, text, url UNINDEXED);
        "#,
    )
    .map_err(|error| format!("Failed to migrate account archive DB: {error}"))?;
    account_archive_ensure_column(&conn, "archive_accounts", "last_synced_post_id", "TEXT")?;
    Ok(())
}

fn account_archive_ensure_column(
    conn: &Connection,
    table: &str,
    column: &str,
    column_sql: &str,
) -> Result<(), String> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|error| format!("Failed to inspect archive schema: {error}"))?;
    let has_column = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|error| format!("Failed to inspect archive columns: {error}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("Failed to read archive columns: {error}"))?
        .iter()
        .any(|name| name == column);
    if !has_column {
        conn.execute(
            &format!("ALTER TABLE {table} ADD COLUMN {column} {column_sql}"),
            [],
        )
        .map_err(|error| format!("Failed to add archive column {column}: {error}"))?;
    }
    Ok(())
}

fn account_archive_fts_query(raw: Option<&str>) -> Option<String> {
    let tokens: Vec<String> = raw
        .unwrap_or("")
        .split(|ch: char| !(ch.is_alphanumeric() || ch == '_' || ch == '-'))
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .take(8)
        .map(|token| format!("\"{}\"*", token.replace('"', "\"\"")))
        .collect();
    if tokens.is_empty() {
        None
    } else {
        Some(tokens.join(" AND "))
    }
}

fn json_scalar_to_string(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::String(value) => value.clone(),
        serde_json::Value::Number(value) => value.to_string(),
        _ => String::new(),
    }
}

fn json_string_list(value: &serde_json::Value) -> Vec<String> {
    match value {
        serde_json::Value::Array(items) => items
            .iter()
            .filter_map(|item| match item {
                serde_json::Value::String(value) if !value.trim().is_empty() => Some(value.clone()),
                _ => None,
            })
            .collect(),
        serde_json::Value::String(value) if !value.trim().is_empty() => vec![value.clone()],
        _ => Vec::new(),
    }
}

fn parse_twitter_tweets_json_value(stdout: &str) -> Result<serde_json::Value, String> {
    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        return Ok(serde_json::Value::Array(Vec::new()));
    }
    let start = trimmed
        .find(['[', '{'])
        .ok_or_else(|| "Twitter tweets output did not contain JSON.".to_string())?;
    let json = &trimmed[start..];
    serde_json::from_str(json)
        .map_err(|error| format!("Failed to parse twitter tweets JSON: {error}"))
}

fn parse_twitter_tweets_stdout(stdout: &str) -> Result<Vec<TwitterTweetRow>, String> {
    let value = parse_twitter_tweets_json_value(stdout)?;
    match value {
        serde_json::Value::Array(rows) => rows
            .into_iter()
            .map(|row| {
                serde_json::from_value::<TwitterTweetRow>(row)
                    .map_err(|error| format!("Failed to parse twitter tweet row: {error}"))
            })
            .collect(),
        serde_json::Value::Object(mut object) => {
            if let Some(serde_json::Value::Array(rows)) =
                object.remove("rows").or_else(|| object.remove("data"))
            {
                rows.into_iter()
                    .map(|row| {
                        serde_json::from_value::<TwitterTweetRow>(row)
                            .map_err(|error| format!("Failed to parse twitter tweet row: {error}"))
                    })
                    .collect()
            } else {
                serde_json::from_value::<TwitterTweetRow>(serde_json::Value::Object(object))
                    .map(|row| vec![row])
                    .map_err(|error| format!("Failed to parse twitter tweet object: {error}"))
            }
        }
        _ => Err("Twitter tweets JSON must be an array or object.".to_string()),
    }
}

fn twitter_tweets_raw_rows(value: &serde_json::Value) -> Vec<serde_json::Value> {
    match value {
        serde_json::Value::Array(rows) => rows.clone(),
        serde_json::Value::Object(object) => {
            if let Some(serde_json::Value::Array(rows)) =
                object.get("rows").or_else(|| object.get("data"))
            {
                rows.clone()
            } else {
                vec![value.clone()]
            }
        }
        _ => Vec::new(),
    }
}

fn twitter_post_sort_key(post_id: &str) -> i64 {
    post_id.parse::<i64>().unwrap_or(0)
}

fn account_archive_upsert_account(
    conn: &Connection,
    platform: &str,
    handle: &str,
    display_name: Option<&str>,
) -> Result<i64, String> {
    let now = now_unix_secs();
    let profile_url = format!("https://x.com/{handle}");
    let display_name = display_name
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(handle);
    conn.execute(
        r#"
        INSERT INTO archive_accounts (platform, handle, display_name, profile_url, created_at, updated_at)
        VALUES (?1, ?2, ?3, ?4, ?5, ?5)
        ON CONFLICT(platform, handle) DO UPDATE SET
          display_name=excluded.display_name,
          profile_url=excluded.profile_url,
          updated_at=excluded.updated_at
        "#,
        params![platform, handle, display_name, profile_url, now],
    )
    .map_err(|error| format!("Failed to upsert archive account: {error}"))?;
    conn.query_row(
        "SELECT id FROM archive_accounts WHERE platform=?1 AND handle=?2",
        params![platform, handle],
        |row| row.get::<_, i64>(0),
    )
    .map_err(|error| format!("Failed to read archive account id: {error}"))
}

fn archived_post_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ArchivedPost> {
    let media_json: String = row.get(11)?;
    let media_value: serde_json::Value =
        serde_json::from_str(&media_json).unwrap_or(serde_json::Value::Array(Vec::new()));
    Ok(ArchivedPost {
        id: row.get(0)?,
        platform: row.get(1)?,
        author: row.get(2)?,
        created_at: row.get(3)?,
        text: row.get(4)?,
        url: row.get(5)?,
        likes: row.get(6)?,
        retweets: row.get(7)?,
        replies: row.get(8)?,
        views: row.get(9)?,
        has_media: row.get::<_, i64>(10)? != 0,
        media_urls: json_string_list(&media_value),
    })
}

fn account_archive_upsert_post(
    conn: &Connection,
    account_id: i64,
    account_handle: &str,
    tweet: &TwitterTweetRow,
    raw: &serde_json::Value,
) -> Result<(bool, ArchivedPost), String> {
    let post_id = json_scalar_to_string(&tweet.id);
    if post_id.is_empty() {
        return Err("Twitter tweet row is missing id.".to_string());
    }
    let author =
        normalize_twitter_handle(&tweet.author).unwrap_or_else(|_| account_handle.to_string());
    let created_at_sort = twitter_post_sort_key(&post_id);
    let text = tweet.text.clone();
    let url = validate_http_url(&tweet.url)
        .unwrap_or_else(|_| format!("https://x.com/{author}/status/{post_id}"));
    let media_json = serde_json::to_string(&json_string_list(&tweet.media_urls))
        .unwrap_or_else(|_| "[]".to_string());
    let quoted_json = if tweet.quoted_tweet.is_null() {
        None
    } else {
        Some(tweet.quoted_tweet.to_string())
    };
    let raw_json = raw.to_string();
    let content_hash = format!("{}:{}:{}", author, tweet.created_at, text);
    let now = now_unix_secs();
    let existed: Option<i64> = conn
        .query_row(
            "SELECT id FROM archive_posts WHERE platform=?1 AND platform_post_id=?2",
            params!["twitter", post_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| format!("Failed to check existing archive post: {error}"))?;

    conn.execute(
        r#"
        INSERT INTO archive_posts (
          platform, platform_post_id, account_id, author_handle, created_at_text,
          created_at_sort, text, url, likes, retweets, replies, views, has_media, media_json,
          quoted_json, raw_json, content_hash, first_seen_at, last_seen_at
        )
        VALUES ('twitter', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?17)
        ON CONFLICT(platform, platform_post_id) DO UPDATE SET
          account_id=excluded.account_id,
          author_handle=excluded.author_handle,
          created_at_text=excluded.created_at_text,
          created_at_sort=excluded.created_at_sort,
          text=excluded.text,
          url=excluded.url,
          likes=excluded.likes,
          retweets=excluded.retweets,
          replies=excluded.replies,
          views=excluded.views,
          has_media=excluded.has_media,
          media_json=excluded.media_json,
          quoted_json=excluded.quoted_json,
          raw_json=excluded.raw_json,
          content_hash=excluded.content_hash,
          last_seen_at=excluded.last_seen_at
        "#,
        params![
            post_id,
            account_id,
            author,
            tweet.created_at,
            created_at_sort,
            text,
            url,
            tweet.likes,
            tweet.retweets,
            tweet.replies,
            tweet.views,
            if tweet.has_media { 1 } else { 0 },
            media_json,
            quoted_json,
            raw_json,
            content_hash,
            now
        ],
    )
    .map_err(|error| format!("Failed to upsert archive post: {error}"))?;

    let row_id: i64 = conn
        .query_row(
            "SELECT id FROM archive_posts WHERE platform='twitter' AND platform_post_id=?1",
            params![post_id],
            |row| row.get(0),
        )
        .map_err(|error| format!("Failed to read archive post id: {error}"))?;
    let _ = conn.execute(
        "DELETE FROM archive_posts_fts WHERE rowid=?1",
        params![row_id],
    );
    conn.execute(
        "INSERT INTO archive_posts_fts(rowid, platform_post_id, author_handle, text, url) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![row_id, post_id, author, text, url],
    )
    .map_err(|error| format!("Failed to update archive FTS index: {error}"))?;

    let post = account_archive_post_by_rowid(conn, row_id)?;
    Ok((existed.is_none(), post))
}

fn account_archive_post_by_rowid(conn: &Connection, row_id: i64) -> Result<ArchivedPost, String> {
    conn.query_row(
        r#"
        SELECT platform_post_id, platform, author_handle, created_at_text, text, url,
               likes, retweets, replies, views, has_media, media_json
        FROM archive_posts WHERE id=?1
        "#,
        params![row_id],
        archived_post_from_row,
    )
    .map_err(|error| format!("Failed to read archive post: {error}"))
}

fn account_archive_list_accounts(conn: &Connection) -> Result<Vec<AccountArchiveAccount>, String> {
    let mut stmt = conn
        .prepare(
            r#"
            SELECT
              a.platform,
              a.handle,
              COALESCE(a.display_name, ''),
              COALESCE(a.profile_url, ''),
              (SELECT COUNT(*) FROM archive_posts p WHERE p.account_id = a.id),
              (SELECT p.created_at_text FROM archive_posts p WHERE p.account_id = a.id ORDER BY p.created_at_sort ASC, p.id ASC LIMIT 1),
              (SELECT p.created_at_text FROM archive_posts p WHERE p.account_id = a.id ORDER BY p.created_at_sort DESC, p.id DESC LIMIT 1),
              a.last_sync_at,
              a.last_synced_post_id
            FROM archive_accounts a
            ORDER BY a.updated_at DESC
            "#,
        )
        .map_err(|error| format!("Failed to prepare archive list: {error}"))?;
    let accounts = stmt
        .query_map([], |row| {
            Ok(AccountArchiveAccount {
                platform: row.get(0)?,
                handle: row.get(1)?,
                display_name: row.get(2)?,
                profile_url: row.get(3)?,
                total_posts: row.get(4)?,
                first_post_at: row.get(5)?,
                latest_post_at: row.get(6)?,
                last_sync_at: row.get(7)?,
                last_synced_post_id: row.get(8)?,
            })
        })
        .map_err(|error| format!("Failed to query archive accounts: {error}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("Failed to read archive accounts: {error}"))?;
    Ok(accounts)
}

fn account_archive_list_blocking() -> Result<AccountArchiveListResult, String> {
    let conn = account_archive_open_db()?;
    let accounts = account_archive_list_accounts(&conn)?;
    Ok(AccountArchiveListResult {
        db_path: account_archive_db_path().to_string_lossy().to_string(),
        accounts,
    })
}

#[tauri::command]
async fn account_archive_list() -> Result<AccountArchiveListResult, String> {
    tauri::async_runtime::spawn_blocking(account_archive_list_blocking)
        .await
        .map_err(|error| error.to_string())?
}

fn remove_readonly_file(path: &Path) {
    // On Windows, `fs::remove_file` fails with ERROR_ACCESS_DENIED on files
    // marked read-only unless FILE_ATTRIBUTE_READONLY is cleared first.
    if let Ok(meta) = fs::metadata(path) {
        let mut perms = meta.permissions();
        if perms.readonly() {
            #[allow(clippy::permissions_set_readonly_false)]
            perms.set_readonly(false);
            let _ = fs::set_permissions(path, perms);
        }
    }
    let _ = fs::remove_file(path);
}

fn account_archive_cleanup_snapshots(snapshot_dir: &Path) -> Result<(), String> {
    let mut snapshots = Vec::new();
    for entry in fs::read_dir(snapshot_dir).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if !name.starts_with("account-archive-snapshot-") || !name.ends_with(".sqlite3") {
            continue;
        }
        let modified = entry
            .metadata()
            .and_then(|metadata| metadata.modified())
            .unwrap_or(UNIX_EPOCH);
        snapshots.push((path, modified));
    }

    let now = SystemTime::now();
    let seven_days = Duration::from_secs(7 * 24 * 60 * 60);
    snapshots.retain(|(path, modified)| {
        let expired = now
            .duration_since(*modified)
            .map(|age| age > seven_days)
            .unwrap_or(false);
        if expired {
            remove_readonly_file(path);
        }
        !expired
    });

    snapshots.sort_by(|left, right| right.1.cmp(&left.1));
    for (path, _) in snapshots.into_iter().skip(5) {
        remove_readonly_file(&path);
    }
    Ok(())
}

fn account_archive_db_snapshot_blocking() -> Result<AccountArchiveDbSnapshotResult, String> {
    let conn = account_archive_open_db()?;
    let snapshot_dir = support_dir().join("account-archive-snapshots");
    fs::create_dir_all(&snapshot_dir).map_err(|error| error.to_string())?;
    account_archive_cleanup_snapshots(&snapshot_dir)?;
    let seq = ARCHIVE_SNAPSHOT_SEQ.fetch_add(1, Ordering::Relaxed);
    let snapshot_path = snapshot_dir.join(format!(
        "account-archive-snapshot-{}-{}-{seq}.sqlite3",
        now_unix_secs(),
        std::process::id()
    ));
    let snapshot_path_str = snapshot_path.to_string_lossy().to_string();
    conn.execute("VACUUM main INTO ?1", params![snapshot_path_str])
        .map_err(|error| format!("Failed to create archive DB snapshot: {error}"))?;
    if let Ok(metadata) = fs::metadata(&snapshot_path) {
        let mut permissions = metadata.permissions();
        permissions.set_readonly(true);
        let _ = fs::set_permissions(&snapshot_path, permissions);
    }
    Ok(AccountArchiveDbSnapshotResult {
        path: snapshot_path.to_string_lossy().to_string(),
        source_path: account_archive_db_path().to_string_lossy().to_string(),
        read_only: true,
    })
}

#[tauri::command]
async fn account_archive_db_snapshot() -> Result<AccountArchiveDbSnapshotResult, String> {
    tauri::async_runtime::spawn_blocking(account_archive_db_snapshot_blocking)
        .await
        .map_err(|error| error.to_string())?
}

fn account_archive_query_blocking(
    request: AccountArchiveQueryRequest,
) -> Result<AccountArchiveQueryResult, String> {
    let conn = account_archive_open_db()?;
    let account = request
        .account
        .as_deref()
        .map(normalize_twitter_handle)
        .transpose()?;
    let fts = account_archive_fts_query(request.query.as_deref());
    let limit = request.limit.unwrap_or(50).clamp(1, 500) as i64;
    let offset = request.offset.unwrap_or(0).min(100_000) as i64;
    let posts =
        account_archive_query_posts(&conn, account.as_deref(), fts.as_deref(), limit, offset)?;
    Ok(AccountArchiveQueryResult { posts })
}

fn account_archive_query_posts(
    conn: &Connection,
    account: Option<&str>,
    fts: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<Vec<ArchivedPost>, String> {
    let mut stmt = conn
        .prepare(
            r#"
            SELECT p.platform_post_id, p.platform, p.author_handle, p.created_at_text, p.text, p.url,
                   p.likes, p.retweets, p.replies, p.views, p.has_media, p.media_json
            FROM archive_posts p
            LEFT JOIN archive_accounts a ON a.id = p.account_id
            WHERE (?1 IS NULL OR a.handle = ?1 OR p.author_handle = ?1)
              AND (?2 IS NULL OR p.id IN (SELECT rowid FROM archive_posts_fts WHERE archive_posts_fts MATCH ?2))
            ORDER BY p.created_at_sort DESC, p.id DESC
            LIMIT ?3 OFFSET ?4
            "#,
        )
        .map_err(|error| format!("Failed to prepare archive query: {error}"))?;
    let posts = stmt
        .query_map(params![account, fts, limit, offset], archived_post_from_row)
        .map_err(|error| format!("Failed to query archive posts: {error}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("Failed to read archive posts: {error}"))?;
    Ok(posts)
}

#[tauri::command]
async fn account_archive_query(
    request: AccountArchiveQueryRequest,
) -> Result<AccountArchiveQueryResult, String> {
    tauri::async_runtime::spawn_blocking(move || account_archive_query_blocking(request))
        .await
        .map_err(|error| error.to_string())?
}

fn account_archive_sync_limit(raw_limit: Option<u32>) -> Result<u32, String> {
    let limit = raw_limit.unwrap_or(ACCOUNT_ARCHIVE_SYNC_DEFAULT_LIMIT);
    if !(1..=ACCOUNT_ARCHIVE_SYNC_MAX_LIMIT).contains(&limit) {
        return Err(format!(
            "Archive sync limit must be between 1 and {ACCOUNT_ARCHIVE_SYNC_MAX_LIMIT}."
        ));
    }
    Ok(limit)
}

fn account_archive_sync_timeout_ms(limit: u32) -> u64 {
    let pages = limit.div_ceil(ACCOUNT_ARCHIVE_SYNC_PAGE_SIZE) as u64;
    let delay_ms =
        pages.saturating_sub(1) * u64::from(ACCOUNT_ARCHIVE_SYNC_PAGE_DELAY_SECONDS) * 1000;
    let page_budget_ms = pages * 30_000;
    ACCOUNT_ARCHIVE_SYNC_BASE_TIMEOUT_MS
        .max(60_000 + delay_ms + page_budget_ms)
        .min(ACCOUNT_ARCHIVE_SYNC_MAX_TIMEOUT_MS)
}

fn account_archive_sync_twitter_blocking(
    request: AccountArchiveSyncTwitterRequest,
) -> Result<AccountArchiveSyncResult, String> {
    let handle = normalize_twitter_handle(&request.handle)?;
    let limit = account_archive_sync_limit(request.limit)?;
    let response = run_opencli_runtime(&CommandRunRequest {
        args: vec![
            "twitter".to_string(),
            "tweets".to_string(),
            handle.clone(),
            "--limit".to_string(),
            limit.to_string(),
            "--page-delay".to_string(),
            ACCOUNT_ARCHIVE_SYNC_PAGE_DELAY_SECONDS.to_string(),
            "-f".to_string(),
            "json".to_string(),
        ],
        stdin: Vec::new(),
        cwd: user_home_dir().to_string_lossy().to_string(),
        timeout_ms: Some(account_archive_sync_timeout_ms(limit)),
        env: BTreeMap::new(),
    });
    if response.exit_code != 0 {
        return Err(format_command_run_failure(&response));
    }

    let raw_value = parse_twitter_tweets_json_value(&response.stdout)?;
    let raw_rows = twitter_tweets_raw_rows(&raw_value);
    let rows = parse_twitter_tweets_stdout(&response.stdout)?;
    let mut conn = account_archive_open_db()?;
    let tx = conn
        .transaction()
        .map_err(|error| format!("Failed to start archive sync transaction: {error}"))?;
    let display_name = rows.iter().find_map(|row| {
        let value = row.author.trim();
        (!value.is_empty()).then_some(value)
    });
    let account_id = account_archive_upsert_account(&tx, "twitter", &handle, display_name)?;
    let mut inserted = 0usize;
    let mut updated = 0usize;
    for (index, row) in rows.iter().enumerate() {
        let raw = raw_rows
            .get(index)
            .cloned()
            .unwrap_or_else(|| serde_json::to_value(row).unwrap_or(serde_json::Value::Null));
        let (is_new, _post) = account_archive_upsert_post(&tx, account_id, &handle, row, &raw)?;
        if is_new {
            inserted += 1;
        } else {
            updated += 1;
        }
    }
    let now = now_unix_secs();
    let last_synced_post_id: Option<String> = tx
        .query_row(
            r#"
            SELECT platform_post_id
            FROM archive_posts
            WHERE account_id=?1
            ORDER BY created_at_sort DESC, id DESC
            LIMIT 1
            "#,
            params![account_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| format!("Failed to read latest archive cursor: {error}"))?;
    tx.execute(
        "UPDATE archive_accounts SET last_sync_at=?1, last_synced_post_id=?2, last_error=NULL, updated_at=?1 WHERE id=?3",
        params![now, last_synced_post_id, account_id],
    )
    .map_err(|error| format!("Failed to update archive sync status: {error}"))?;
    let total_posts: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM archive_posts WHERE account_id=?1",
            params![account_id],
            |row| row.get(0),
        )
        .map_err(|error| format!("Failed to count archive posts: {error}"))?;
    let latest_posts = account_archive_query_posts(&tx, Some(&handle), None, 20, 0)?;
    tx.commit()
        .map_err(|error| format!("Failed to commit archive sync transaction: {error}"))?;
    Ok(AccountArchiveSyncResult {
        account: handle,
        fetched: rows.len(),
        inserted,
        updated,
        total_posts,
        latest_posts,
    })
}

#[tauri::command]
async fn account_archive_sync_twitter(
    request: AccountArchiveSyncTwitterRequest,
) -> Result<AccountArchiveSyncResult, String> {
    tauri::async_runtime::spawn_blocking(move || account_archive_sync_twitter_blocking(request))
        .await
        .map_err(|error| error.to_string())?
}

const ACCOUNT_ARCHIVE_EXPORT_MAX_LIMIT: u32 = 50_000;

fn account_archive_export_blocking(
    request: AccountArchiveExportRequest,
) -> Result<AccountArchiveExportResult, String> {
    let format = request.format.trim().to_ascii_lowercase();
    if format != "jsonl" && format != "markdown" {
        return Err("Archive export format must be jsonl or markdown.".to_string());
    }
    let conn = account_archive_open_db()?;
    let account = request
        .account
        .as_deref()
        .map(normalize_twitter_handle)
        .transpose()?;
    let fts = account_archive_fts_query(request.query.as_deref());
    let limit = request
        .limit
        .unwrap_or(ACCOUNT_ARCHIVE_EXPORT_MAX_LIMIT)
        .clamp(1, ACCOUNT_ARCHIVE_EXPORT_MAX_LIMIT) as i64;
    let posts = account_archive_query_posts(&conn, account.as_deref(), fts.as_deref(), limit, 0)?;
    let content = if format == "jsonl" {
        posts
            .iter()
            .map(|post| serde_json::to_string(post).unwrap_or_else(|_| "{}".to_string()))
            .collect::<Vec<_>>()
            .join("\n")
    } else {
        posts
            .iter()
            .map(|post| {
                format!(
                    "## @{author} · {created}\n\n{body}\n\n{url}\n",
                    author = post.author,
                    created = if post.created_at.is_empty() {
                        "unknown"
                    } else {
                        &post.created_at
                    },
                    body = post.text,
                    url = post.url
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    };
    Ok(AccountArchiveExportResult {
        format,
        count: posts.len(),
        content,
    })
}

#[tauri::command]
async fn account_archive_export(
    request: AccountArchiveExportRequest,
) -> Result<AccountArchiveExportResult, String> {
    tauri::async_runtime::spawn_blocking(move || account_archive_export_blocking(request))
        .await
        .map_err(|error| error.to_string())?
}

fn account_archive_delete_in_conn(
    conn: &mut Connection,
    platform: &str,
    handle: &str,
) -> Result<usize, String> {
    let normalized_platform = platform.trim().to_ascii_lowercase();
    let normalized_handle = normalize_twitter_handle(handle)?;
    let tx = conn
        .transaction()
        .map_err(|error| format!("Failed to start archive delete transaction: {error}"))?;
    let account_id: Option<i64> = tx
        .query_row(
            "SELECT id FROM archive_accounts WHERE platform = ?1 AND handle = ?2",
            params![normalized_platform, normalized_handle],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| format!("Failed to find archived account: {error}"))?;
    let Some(account_id) = account_id else {
        return Ok(0);
    };
    tx.execute(
        "DELETE FROM archive_posts_fts WHERE rowid IN (SELECT id FROM archive_posts WHERE account_id = ?1)",
        params![account_id],
    )
    .map_err(|error| format!("Failed to clean archive FTS index: {error}"))?;
    let deleted_posts = tx
        .execute(
            "DELETE FROM archive_posts WHERE account_id = ?1",
            params![account_id],
        )
        .map_err(|error| format!("Failed to delete archived posts: {error}"))?;
    tx.execute(
        "DELETE FROM archive_accounts WHERE id = ?1",
        params![account_id],
    )
    .map_err(|error| format!("Failed to delete archived account: {error}"))?;
    tx.commit()
        .map_err(|error| format!("Failed to commit archive delete: {error}"))?;
    Ok(deleted_posts)
}

#[tauri::command]
async fn account_archive_delete(platform: String, handle: String) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut conn = account_archive_open_db()?;
        account_archive_delete_in_conn(&mut conn, &platform, &handle)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn opencli_command_cancel(run_id: String) -> Result<bool, String> {
    let process = opencli_command_runs()
        .lock()
        .map_err(|_| "OpenCLI command run registry is poisoned.".to_string())?
        .get(&run_id)
        .cloned();
    if let Some(process) = process {
        process.canceled.store(true, Ordering::Release);
        let pid = process.pid;
        if pid != 0 {
            let _ = tauri::async_runtime::spawn_blocking(move || kill_pid(pid)).await;
        }
        Ok(true)
    } else {
        Ok(false)
    }
}

fn run_opencli_runtime(request: &CommandRunRequest) -> CommandRunResponse {
    let status = runtime_status();
    let Some(node) = status.node_path else {
        return CommandRunResponse {
            exit_code: 69,
            stdout: String::new(),
            stderr: format!(
                "{}\n",
                status
                    .last_error
                    .unwrap_or_else(|| "Node binary was not found.".to_string())
            ),
        };
    };
    let Some(entry) = status.opencli_entry else {
        return CommandRunResponse {
            exit_code: 69,
            stdout: String::new(),
            stderr: format!(
                "{}\n",
                status
                    .last_error
                    .unwrap_or_else(|| "OpenCLI runtime entry was not found.".to_string())
            ),
        };
    };

    let mut command = Command::new(node);
    configure_child_process_group(hide_windows_console(&mut command))
        .arg(entry)
        .args(&request.args)
        .current_dir(&request.cwd);
    configure_opencli_runtime_environment(&mut command);
    apply_forwarded_caller_env(&mut command, &request.env)
        .stdin(if request.stdin.is_empty() {
            Stdio::null()
        } else {
            Stdio::piped()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    match command.spawn() {
        Ok(mut child) => {
            if !request.stdin.is_empty() {
                if let Some(mut stdin) = child.stdin.take() {
                    let bytes = request.stdin.clone();
                    // Write stdin on a dedicated thread concurrently with stdout/stderr
                    // readers inside `wait_child_with_timeout` so large payloads never deadlock.
                    thread::spawn(move || {
                        let _ = stdin.write_all(&bytes);
                    });
                }
            }
            wait_child_with_timeout(child, command_timeout(request), "OpenCLI command")
        }
        Err(error) => CommandRunResponse {
            exit_code: 69,
            stdout: String::new(),
            stderr: format!("Failed to launch OpenCLI Node runtime: {error}\n"),
        },
    }
}

fn app_local_cli_command(args: &[String]) -> Option<&'static str> {
    match args.first()?.to_ascii_lowercase().as_str() {
        "app-status" => Some("app-status"),
        "app-install-cli" => Some("app-install-cli"),
        "app-autostart-status" => Some("app-autostart-status"),
        "app-autostart-enable" => Some("app-autostart-enable"),
        "app-autostart-disable" => Some("app-autostart-disable"),
        _ => None,
    }
}

fn dispatch_cli_command(request: CommandRunRequest) -> CommandRunResponse {
    // App-local verbs are explicitly prefixed with `app-`. Empty args and normal
    // OpenCLI verbs are forwarded so the app shim preserves OpenCLI CLI semantics.
    match app_local_cli_command(&request.args) {
        Some("app-status") => {
            return CommandRunResponse {
                exit_code: 0,
                stdout: render_status(),
                stderr: String::new(),
            };
        }
        Some("app-install-cli") => {
            let confirm_takeover = request.args.iter().skip(1).any(|arg| {
                matches!(
                    arg.as_str(),
                    "--confirm-takeover" | "--yes" | "-y" | "--force"
                )
            });
            return json_result_command_response(install_cli_shim_blocking(confirm_takeover));
        }
        Some("app-autostart-status") => return json_command_response(autostart_status_blocking()),
        Some("app-autostart-enable") => {
            return json_command_response(autostart_set_enabled_blocking(true));
        }
        Some("app-autostart-disable") => {
            return json_command_response(autostart_set_enabled_blocking(false));
        }
        Some(_) | None => {}
    }

    run_opencli_runtime(&request)
}

fn json_command_response<T: Serialize>(value: T) -> CommandRunResponse {
    match serde_json::to_string(&value) {
        Ok(json) => CommandRunResponse {
            exit_code: 0,
            stdout: format!("{json}\n"),
            stderr: String::new(),
        },
        Err(error) => CommandRunResponse {
            exit_code: 70,
            stdout: String::new(),
            stderr: format!("Failed to serialize app command response: {error}\n"),
        },
    }
}

fn json_result_command_response<T: Serialize>(value: Result<T, String>) -> CommandRunResponse {
    match value {
        Ok(value) => json_command_response(value),
        Err(error) => CommandRunResponse {
            exit_code: 70,
            stdout: String::new(),
            stderr: format!("{error}\n"),
        },
    }
}

fn read_protocol_frame(stream: &mut ControlStream) -> Result<Vec<u8>, String> {
    let mut reader = BufReader::new(stream.take((MAX_FRAME_BYTES + 2) as u64));
    let mut buffer = Vec::new();
    let n = reader
        .read_until(b'\n', &mut buffer)
        .map_err(|error| error.to_string())?;
    if n == 0 {
        return Err("Empty protocol frame".to_string());
    }
    if buffer.last() == Some(&b'\n') {
        buffer.pop();
    }
    if buffer.last() == Some(&b'\r') {
        buffer.pop();
    }
    if buffer.len() > MAX_FRAME_BYTES {
        return Err(format!("Frame exceeds {MAX_FRAME_BYTES} bytes"));
    }
    if buffer.is_empty() {
        return Err("Empty protocol frame".to_string());
    }
    Ok(buffer)
}

fn protocol_error(id: String, code: &str, message: impl Into<String>) -> ProtocolResponse {
    ProtocolResponse {
        v: 1,
        id,
        kind: "response".to_string(),
        ok: false,
        result: None,
        error: Some(ProtocolError {
            code: code.to_string(),
            message: message.into(),
            retryable: false,
        }),
    }
}

fn protocol_ok(id: String, result: serde_json::Value) -> ProtocolResponse {
    ProtocolResponse {
        v: 1,
        id,
        kind: "response".to_string(),
        ok: true,
        result: Some(result),
        error: None,
    }
}

fn write_protocol_response(stream: &mut ControlStream, response: &ProtocolResponse) {
    if let Ok(mut payload) = serde_json::to_vec(response) {
        payload.push(b'\n');
        let _ = stream.write_all(&payload);
    }
}

fn handle_protocol_request(request: ProtocolRequest) -> ProtocolResponse {
    if request.v != 1 {
        return protocol_error(
            request.id,
            "protocol.unsupported_version",
            format!("Unsupported protocol version {}", request.v),
        );
    }
    if request.kind != "request" {
        return protocol_error(
            request.id,
            "protocol.invalid_frame",
            "Only request frames are accepted",
        );
    }

    match (request.target.as_str(), request.method.as_str()) {
        ("app", "app.status") => protocol_ok(
            request.id,
            serde_json::json!({
                "appVersion": APP_VERSION,
                "appName": APP_NAME,
                "environment": app_environment_blocking(),
                "socketPath": socket_path(),
                "controlEndpoint": socket_endpoint(),
                "cliShim": expected_cli_path_string(),
                "serverStatus": server_state()
                    .lock()
                    .map(|state| state.status.clone())
                    .unwrap_or_else(|_| "unknown".to_string()),
            }),
        ),
        ("app", "state.snapshot") => match serde_json::to_value(build_state_snapshot()) {
            Ok(value) => protocol_ok(request.id, value),
            Err(error) => protocol_error(request.id, "app.state_unavailable", error.to_string()),
        },
        ("core", "command.run") => {
            match serde_json::from_value::<CommandRunRequest>(request.params) {
                Ok(command) => match serde_json::to_value(dispatch_cli_command(command)) {
                    Ok(value) => protocol_ok(request.id, value),
                    Err(error) => {
                        protocol_error(request.id, "core.command_failed", error.to_string())
                    }
                },
                Err(error) => {
                    protocol_error(request.id, "protocol.invalid_frame", error.to_string())
                }
            }
        }
        _ => protocol_error(
            request.id,
            "protocol.unknown_method",
            format!("Unknown method {}.{}", request.target, request.method),
        ),
    }
}

fn handle_connection(
    mut stream: ControlStream,
    #[cfg(windows)] expected_token: &str,
) {
    let _ = stream.set_read_timeout(Some(REQUEST_READ_TIMEOUT));
    let _ = stream.set_write_timeout(Some(REQUEST_READ_TIMEOUT));

    let response = match read_protocol_frame(&mut stream).and_then(|frame| {
        serde_json::from_slice::<ProtocolRequest>(&frame).map_err(|e| e.to_string())
    }) {
        Ok(request) => {
            #[cfg(windows)]
            {
                if !verify_protocol_auth_token(request.auth_token.as_deref(), Some(expected_token))
                {
                    write_protocol_response(
                        &mut stream,
                        &protocol_error(
                            request.id,
                            "protocol.unauthorized",
                            "Unauthorized control request",
                        ),
                    );
                    return;
                }
            }
            handle_protocol_request(request)
        }
        Err(error) => protocol_error("unknown".to_string(), "protocol.invalid_frame", error),
    };
    write_protocol_response(&mut stream, &response);
}

fn start_server() {
    #[cfg(windows)]
    start_server_windows();

    #[cfg(not(windows))]
    start_server_unix();
}

#[cfg(windows)]
fn start_server_windows() {
    if let Ok(mut state) = server_state().lock() {
        state.status = "starting".to_string();
        state.endpoint = socket_endpoint();
        state.pid = Some(std::process::id());
        state.last_error = None;
    }

    thread::spawn(move || {
        if let Err(error) = fs::create_dir_all(support_dir()) {
            if let Ok(mut state) = server_state().lock() {
                state.status = "error".to_string();
                state.last_error = Some(error.to_string());
            }
            return;
        };

        // Generate and atomically persist the per-launch CSPRNG auth token BEFORE
        // binding the TCP port so a newly-launched shim cannot connect into the
        // listen queue while an older stale `server-token` is still on disk.
        let token = match generate_windows_server_token() {
            Ok(token) => token,
            Err(error) => {
                if let Ok(mut state) = server_state().lock() {
                    state.status = "error".to_string();
                    state.last_error = Some(error);
                }
                return;
            }
        };
        if let Err(error) = atomic_write_bytes(&control_token_path(), token.as_bytes()) {
            if let Ok(mut state) = server_state().lock() {
                state.status = "error".to_string();
                state.last_error = Some(format!("Failed to write control token: {error}"));
            }
            return;
        }
        let shared_token: Arc<str> = Arc::from(token);

        let mut bound = None;
        for port in APP_SERVER_PORT_START..=APP_SERVER_PORT_END {
            match TcpListener::bind((SERVER_HOST, port)) {
                Ok(listener) => {
                    bound = Some((port, listener));
                    break;
                }
                Err(_) => {}
            }
        }

        let Some((port, listener)) = bound else {
            if let Ok(mut state) = server_state().lock() {
                state.status = "error".to_string();
                state.last_error = Some(format!(
                    "No available BrowserBridge app port in {APP_SERVER_PORT_START}..={APP_SERVER_PORT_END}"
                ));
            }
            return;
        };

        if let Err(error) = atomic_write_bytes(&control_port_path(), port.to_string().as_bytes()) {
            if let Ok(mut state) = server_state().lock() {
                state.status = "error".to_string();
                state.last_error = Some(format!("Failed to write control port: {error}"));
            }
            return;
        }
        if let Ok(mut state) = server_state().lock() {
            state.status = "running".to_string();
            state.endpoint = format!("tcp://{SERVER_HOST}:{port}");
            state.last_error = None;
        }

        if let Err(error) = write_state_snapshot(&build_state_snapshot()) {
            if let Ok(mut state) = server_state().lock() {
                state.last_error = Some(error.to_string());
            }
        }

        for stream in listener.incoming() {
            match stream {
                Ok(mut stream) => {
                    let Some(slot) = try_acquire_connection_slot(
                        &ACTIVE_SERVER_CONNECTIONS,
                        MAX_SERVER_CONNECTIONS,
                    ) else {
                        write_protocol_response(
                            &mut stream,
                            &protocol_error(
                                "unknown".to_string(),
                                "app.too_many_connections",
                                "Too many BrowserBridge socket connections",
                            ),
                        );
                        continue;
                    };
                    let conn_token = Arc::clone(&shared_token);
                    thread::spawn(move || {
                        let _slot = slot;
                        handle_connection(stream, &conn_token);
                    });
                }
                Err(error) => {
                    if let Ok(mut state) = server_state().lock() {
                        state.last_error = Some(error.to_string());
                    }
                }
            }
        }
    });
}

#[cfg(not(windows))]
fn start_server_unix() {
    let socket = socket_path();

    if let Ok(mut state) = server_state().lock() {
        state.status = "starting".to_string();
        state.endpoint = socket_endpoint();
        state.pid = Some(std::process::id());
        state.last_error = None;
    }

    thread::spawn(move || {
        let support = support_dir();
        if let Err(error) = fs::create_dir_all(&support) {
            if let Ok(mut state) = server_state().lock() {
                state.status = "error".to_string();
                state.last_error = Some(error.to_string());
            }
            return;
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&support, fs::Permissions::from_mode(0o700));
        }

        if UnixStream::connect(&socket).is_err() {
            let _ = fs::remove_file(&socket);
        }

        let listener = match UnixListener::bind(&socket) {
            Ok(listener) => listener,
            Err(error) => {
                if let Ok(mut state) = server_state().lock() {
                    state.status = "error".to_string();
                    state.last_error = Some(error.to_string());
                }
                return;
            }
        };

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&socket, fs::Permissions::from_mode(0o600));
        }

        if let Ok(mut state) = server_state().lock() {
            state.status = "running".to_string();
            state.endpoint = socket_endpoint();
            state.last_error = None;
        }

        if let Err(error) = write_state_snapshot(&build_state_snapshot()) {
            if let Ok(mut state) = server_state().lock() {
                state.last_error = Some(error.to_string());
            }
        }

        for stream in listener.incoming() {
            match stream {
                Ok(mut stream) => {
                    let Some(slot) = try_acquire_connection_slot(
                        &ACTIVE_SERVER_CONNECTIONS,
                        MAX_SERVER_CONNECTIONS,
                    ) else {
                        write_protocol_response(
                            &mut stream,
                            &protocol_error(
                                "unknown".to_string(),
                                "app.too_many_connections",
                                "Too many BrowserBridge socket connections",
                            ),
                        );
                        continue;
                    };
                    thread::spawn(move || {
                        let _slot = slot;
                        handle_connection(stream);
                    });
                }
                Err(error) => {
                    if let Ok(mut state) = server_state().lock() {
                        state.last_error = Some(error.to_string());
                    }
                }
            }
        }
    });
}

fn connect_socket_once() -> Result<ControlStream, String> {
    #[cfg(windows)]
    {
        let port = read_control_port().unwrap_or(APP_SERVER_PORT_START);
        return TcpStream::connect((SERVER_HOST, port)).map_err(|_| {
            format!(
                "{APP_NAME} is not running at tcp://{SERVER_HOST}:{port}. Start {APP_NAME} and retry."
            )
        });
    }

    #[cfg(not(windows))]
    {
        UnixStream::connect(socket_path()).map_err(|_| {
            format!(
                "{APP_NAME} is not running at {}. Start {APP_NAME} and retry.",
                socket_endpoint()
            )
        })
    }
}

fn launch_app_for_socket() {
    #[cfg(windows)]
    {
        let mut command = Command::new(app_executable_path());
        let _ = hide_windows_console(&mut command).spawn();
    }

    #[cfg(not(windows))]
    {
        let _ = Command::new("/usr/bin/open")
            .args(["-a", APP_NAME])
            .status();
    }
}

fn connect_socket_with_launch_retry() -> Result<ControlStream, String> {
    if let Ok(stream) = connect_socket_once() {
        return Ok(stream);
    }

    launch_app_for_socket();
    let start = SystemTime::now();
    loop {
        if let Ok(stream) = connect_socket_once() {
            return Ok(stream);
        }
        if start.elapsed().unwrap_or_default() > Duration::from_secs(3) {
            return connect_socket_once();
        }
        thread::sleep(Duration::from_millis(100));
    }
}

fn send_protocol_request_once(
    target: &str,
    method: &str,
    params: &serde_json::Value,
) -> Result<ProtocolResponse, String> {
    let mut stream = connect_socket_with_launch_retry()?;
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut request = serde_json::json!({
        "v": 1,
        "id": format!("shim-{}", SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default()),
        "kind": "request",
        "target": target,
        "method": method,
        "params": params,
    });
    #[cfg(windows)]
    if let Some(token) = read_control_token() {
        if let Some(obj) = request.as_object_mut() {
            obj.insert("authToken".to_string(), serde_json::Value::String(token));
        }
    }
    let mut payload = serde_json::to_vec(&request).map_err(|error| error.to_string())?;
    payload.push(b'\n');
    stream
        .write_all(&payload)
        .map_err(|error| error.to_string())?;
    let frame = read_protocol_frame(&mut stream)?;
    serde_json::from_slice::<ProtocolResponse>(&frame).map_err(|error| error.to_string())
}

fn send_protocol_request(
    target: &str,
    method: &str,
    params: serde_json::Value,
) -> Result<ProtocolResponse, String> {
    let response = send_protocol_request_once(target, method, &params)?;
    #[cfg(windows)]
    if !response.ok
        && response
            .error
            .as_ref()
            .map(|err| err.code.as_str())
            == Some("protocol.unauthorized")
    {
        // Brief retry if the app rotated `server-token` concurrently during cold-start/restart.
        thread::sleep(Duration::from_millis(120));
        return send_protocol_request_once(target, method, &params);
    }
    Ok(response)
}

fn run_cli_command(args: Vec<String>) -> Result<CommandRunResponse, String> {
    let command = CommandRunRequest {
        args,
        cwd: std::env::current_dir()
            .map_err(|error| error.to_string())?
            .to_string_lossy()
            .to_string(),
        // Managed PATH shims must not consume stdin inherited from the parent shell.
        stdin: Vec::new(),
        timeout_ms: None,
        env: collect_forwarded_caller_env(),
    };
    let params = serde_json::to_value(command).map_err(|error| error.to_string())?;
    let response = send_protocol_request("core", "command.run", params)?;
    if !response.ok {
        let error = response
            .error
            .map(|error| error.message)
            .unwrap_or_else(|| "Unknown BrowserBridge protocol error".to_string());
        return Err(error);
    }
    serde_json::from_value::<CommandRunResponse>(
        response
            .result
            .ok_or_else(|| "Missing command response payload".to_string())?,
    )
    .map_err(|error| error.to_string())
}

pub fn run_cli_shim(args: Vec<String>) -> i32 {
    let code = match run_cli_command(args) {
        Ok(response) => {
            print!("{}", response.stdout);
            eprint!("{}", response.stderr);
            response.exit_code
        }
        Err(error) => {
            eprintln!("{error}");
            69
        }
    };
    let _ = std::io::stdout().flush();
    let _ = std::io::stderr().flush();
    code
}

fn focus_settings_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("settings") {
        if let Err(error) = window.unminimize() {
            append_app_log("WARN", &format!("Failed to unminimize settings window: {error}"));
        }
        if let Err(error) = window.show() {
            append_app_log("WARN", &format!("Failed to show settings window: {error}"));
        }
        if let Err(error) = window.set_focus() {
            append_app_log("WARN", &format!("Failed to focus settings window: {error}"));
        }
        if !window.is_visible().unwrap_or(false) {
            append_app_log("WARN", "Settings window is still not visible after show/focus");
        }
    } else {
        append_app_log("ERROR", "Settings window is not registered");
    }
}

fn configure_settings_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("settings") {
        // Explicit opaque neutral background prevents macOS 27 / WebKit 623
        // compositor black-frame stalls before initial CSS paints.
        let _ = window.set_background_color(Some(tauri::window::Color(246, 246, 248, 255)));
    }
}

#[cfg(target_os = "macos")]
fn should_focus_settings_on_reopen(has_visible_windows: bool) -> bool {
    !has_visible_windows
}

fn should_show_initial_settings_window(marker_path: &Path) -> bool {
    !marker_path.is_file()
}

fn mark_initial_settings_window_shown(marker_path: &Path) -> Result<(), String> {
    if let Some(parent) = marker_path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    fs::write(
        marker_path,
        format!("shownBy={APP_NAME}\nversion={APP_VERSION}\n"),
    )
    .map_err(|error| error.to_string())
}

fn show_initial_settings_window_if_needed(app: &AppHandle) {
    let marker_path = initial_settings_marker_path();
    if !should_show_initial_settings_window(&marker_path) {
        return;
    }

    // Atomically transition Idle -> Pending, or if Ready already arrived, Ready -> Shown.
    loop {
        let state = INITIAL_SETTINGS_STATE.load(Ordering::Acquire);
        match state {
            SETTINGS_REVEAL_READY => {
                if INITIAL_SETTINGS_STATE
                    .compare_exchange(
                        SETTINGS_REVEAL_READY,
                        SETTINGS_REVEAL_SHOWN,
                        Ordering::AcqRel,
                        Ordering::Acquire,
                    )
                    .is_ok()
                {
                    focus_settings_window(app);
                    if let Err(error) = mark_initial_settings_window_shown(&marker_path) {
                        append_app_log(
                            "WARN",
                            &format!("Failed to record initial settings window marker: {error}"),
                        );
                    }
                    return;
                }
            }
            SETTINGS_REVEAL_IDLE => {
                if INITIAL_SETTINGS_STATE
                    .compare_exchange(
                        SETTINGS_REVEAL_IDLE,
                        SETTINGS_REVEAL_PENDING,
                        Ordering::AcqRel,
                        Ordering::Acquire,
                    )
                    .is_ok()
                {
                    break;
                }
            }
            _ => return,
        }
    }

    // Defer showing the initial settings window until the WebView signals
    // `frontend_ready("settings")`, with a 1200ms fallback so the window never
    // stays hidden if the frontend fails to boot.
    let fallback_app = app.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(1200));
        if is_shutting_down() {
            return;
        }
        if INITIAL_SETTINGS_STATE
            .compare_exchange(
                SETTINGS_REVEAL_PENDING,
                SETTINGS_REVEAL_SHOWN,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_ok()
        {
            append_app_log(
                "WARN",
                "Settings window frontend_ready timed out after 1200ms; showing window via fallback.",
            );
            focus_settings_window(&fallback_app);
            let _ = mark_initial_settings_window_shown(&initial_settings_marker_path());
        }
    });
}

#[tauri::command]
fn frontend_ready(app: AppHandle, window_label: String) {
    let clean_label = sanitize_log_text(&window_label, 32);
    append_app_log("INFO", &format!("Frontend ready: {clean_label}"));
    if window_label == "settings" {
        loop {
            let state = INITIAL_SETTINGS_STATE.load(Ordering::Acquire);
            match state {
                SETTINGS_REVEAL_PENDING => {
                    if INITIAL_SETTINGS_STATE
                        .compare_exchange(
                            SETTINGS_REVEAL_PENDING,
                            SETTINGS_REVEAL_SHOWN,
                            Ordering::AcqRel,
                            Ordering::Acquire,
                        )
                        .is_ok()
                    {
                        focus_settings_window(&app);
                        let _ = mark_initial_settings_window_shown(&initial_settings_marker_path());
                        return;
                    }
                }
                SETTINGS_REVEAL_IDLE => {
                    if INITIAL_SETTINGS_STATE
                        .compare_exchange(
                            SETTINGS_REVEAL_IDLE,
                            SETTINGS_REVEAL_READY,
                            Ordering::AcqRel,
                            Ordering::Acquire,
                        )
                        .is_ok()
                    {
                        return;
                    }
                }
                _ => return,
            }
        }
    }
}

#[tauri::command]
fn report_frontend_error(window_label: String, message: String) {
    let clean_label = sanitize_log_text(&window_label, 32);
    let clean_msg = sanitize_log_text(&message, 1000);
    append_app_log("ERROR", &format!("Frontend error ({clean_label}): {clean_msg}"));
}

fn configure_popover_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("popover") {
        let _ = window.set_shadow(false);
    }
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn popover_blur_should_hide(now_ms: u64, last_show_ms: u64) -> bool {
    now_ms.saturating_sub(last_show_ms) >= POPOVER_BLUR_GRACE_MS
}

fn clamp_i32(value: i32, min: i32, max: i32) -> i32 {
    if max < min {
        min
    } else {
        value.max(min).min(max)
    }
}

fn popover_position_for_tray(
    tray_x: i32,
    tray_y: i32,
    tray_width: u32,
    tray_height: u32,
    popover_width: i32,
    popover_height: i32,
    work_area: Option<(i32, i32, u32, u32)>,
) -> PhysicalPosition<i32> {
    let mut x = tray_x + (tray_width as i32 / 2) - (popover_width / 2);
    let mut y = tray_y + tray_height as i32 + 8;

    if let Some((monitor_x, monitor_y, monitor_width, monitor_height)) = work_area {
        let max_x = monitor_x + monitor_width as i32 - popover_width;
        let max_y = monitor_y + monitor_height as i32 - popover_height;
        x = clamp_i32(x, monitor_x, max_x);
        y = clamp_i32(y, monitor_y, max_y);
    }

    PhysicalPosition::new(x, y)
}

fn toggle_popover_window_at_tray(app: &AppHandle, event: &TrayIconEvent) {
    let Some(window) = app.get_webview_window("popover") else {
        return;
    };
    // Toggle: a second click on the tray icon closes the popover, matching
    // standard macOS menubar-app behaviour (Wi-Fi, Bluetooth, Control Center).
    if window.is_visible().unwrap_or(false) {
        let _ = window.hide();
        return;
    }
    if let TrayIconEvent::Click { rect, .. } = event {
        let scale_factor = window.scale_factor().unwrap_or(1.0);
        let tray_position = rect.position.to_physical::<i32>(scale_factor);
        let tray_size = rect.size.to_physical::<u32>(scale_factor);
        let window_size = window.outer_size().ok();
        let width = window_size.map(|size| size.width as i32).unwrap_or(460);
        let height = window_size.map(|size| size.height as i32).unwrap_or(500);
        let work_area = app
            .monitor_from_point(tray_position.x as f64, tray_position.y as f64)
            .ok()
            .flatten()
            .map(|monitor| {
                let area = monitor.work_area();
                (
                    area.position.x,
                    area.position.y,
                    area.size.width,
                    area.size.height,
                )
            });
        let position = popover_position_for_tray(
            tray_position.x,
            tray_position.y,
            tray_size.width,
            tray_size.height,
            width,
            height,
            work_area,
        );
        let _ = window.set_position(position);
    }
    LAST_POPOVER_SHOW_MS.store(now_millis(), Ordering::Relaxed);
    let _ = window.show();
    let _ = window.set_focus();
}

#[tauri::command]
fn show_settings_window(app: AppHandle) {
    focus_settings_window(&app);
}

fn not_configured_update_result() -> UpdateCheckResult {
    UpdateCheckResult {
        status: "not_configured".to_string(),
        current_version: APP_VERSION.to_string(),
        target_version: None,
        message: format!(
            "Auto-update endpoint and signing key are not configured yet. Opening the {APP_NAME} download page."
        ),
    }
}

fn updater_error_result(error: impl ToString) -> UpdateCheckResult {
    UpdateCheckResult {
        status: "error".to_string(),
        current_version: APP_VERSION.to_string(),
        target_version: None,
        message: error.to_string(),
    }
}

fn update_download_percent(downloaded: u64, total: Option<u64>) -> Option<f64> {
    total.and_then(|total| {
        if total == 0 {
            None
        } else {
            Some(((downloaded as f64 / total as f64) * 100.0).clamp(0.0, 100.0))
        }
    })
}

fn emit_update_download_progress(
    app: &AppHandle,
    status: &str,
    downloaded: u64,
    total: Option<u64>,
    target_version: &str,
) {
    let _ = app.emit(
        UPDATE_PROGRESS_EVENT,
        UpdateDownloadProgress {
            status: status.to_string(),
            downloaded,
            total,
            percent: update_download_percent(downloaded, total),
            target_version: target_version.to_string(),
        },
    );
}

fn update_state() -> &'static Mutex<Option<UpdateCheckResult>> {
    UPDATE_STATE.get_or_init(|| Mutex::new(None))
}

fn read_update_state() -> Option<UpdateCheckResult> {
    update_state().lock().ok().and_then(|state| state.clone())
}

fn write_update_state(result: UpdateCheckResult) {
    if let Ok(mut state) = update_state().lock() {
        *state = Some(result);
    }
}

async fn check_for_updates_inner(app: &AppHandle) -> UpdateCheckResult {
    let updater = match app.updater() {
        Ok(updater) => updater,
        Err(UpdaterError::EmptyEndpoints) => return not_configured_update_result(),
        Err(error) => return updater_error_result(error),
    };

    match updater.check().await {
        Ok(Some(update)) => UpdateCheckResult {
            status: "update_available".to_string(),
            current_version: update.current_version,
            target_version: Some(update.version.clone()),
            message: format!("Update available: {}", update.version),
        },
        Ok(None) => UpdateCheckResult {
            status: "up_to_date".to_string(),
            current_version: APP_VERSION.to_string(),
            target_version: None,
            message: format!("{APP_NAME} is up to date."),
        },
        Err(UpdaterError::EmptyEndpoints) => not_configured_update_result(),
        Err(error) => updater_error_result(error),
    }
}

#[tauri::command]
async fn update_status() -> Option<UpdateCheckResult> {
    read_update_state()
}

#[tauri::command]
async fn check_for_updates(app: AppHandle) -> UpdateCheckResult {
    let result = check_for_updates_inner(&app).await;
    write_update_state(result.clone());
    refresh_tray_menu(&app);
    result
}

async fn install_update_inner(app: &AppHandle) -> UpdateCheckResult {
    let updater = match app.updater() {
        Ok(updater) => updater,
        Err(UpdaterError::EmptyEndpoints) => return not_configured_update_result(),
        Err(error) => return updater_error_result(error),
    };

    match updater.check().await {
        Ok(Some(update)) => {
            let current_version = update.current_version.clone();
            let target_version = update.version.clone();
            let downloaded = Arc::new(AtomicU64::new(0));
            let progress_app = app.clone();
            let progress_downloaded = Arc::clone(&downloaded);
            let progress_target_version = target_version.clone();
            let finished_app = app.clone();
            let finished_downloaded = Arc::clone(&downloaded);
            let finished_target_version = target_version.clone();
            match update
                .download_and_install(
                    move |chunk_len, total| {
                        let downloaded = progress_downloaded
                            .fetch_add(chunk_len as u64, Ordering::Relaxed)
                            + chunk_len as u64;
                        emit_update_download_progress(
                            &progress_app,
                            "downloading",
                            downloaded,
                            total,
                            &progress_target_version,
                        );
                    },
                    move || {
                        let downloaded = finished_downloaded.load(Ordering::Relaxed);
                        emit_update_download_progress(
                            &finished_app,
                            "downloaded",
                            downloaded,
                            Some(downloaded),
                            &finished_target_version,
                        );
                    },
                )
                .await
            {
                Ok(()) => {
                    app.request_restart();
                    UpdateCheckResult {
                        status: "installed".to_string(),
                        current_version,
                        target_version: Some(target_version.clone()),
                        message: format!(
                            "{APP_NAME} {target_version} installed. The app will restart to finish the update."
                        ),
                    }
                }
                Err(error) => updater_error_result(error),
            }
        }
        Ok(None) => UpdateCheckResult {
            status: "up_to_date".to_string(),
            current_version: APP_VERSION.to_string(),
            target_version: None,
            message: format!("{APP_NAME} is up to date."),
        },
        Err(UpdaterError::EmptyEndpoints) => not_configured_update_result(),
        Err(error) => updater_error_result(error),
    }
}

#[tauri::command]
async fn install_update(app: AppHandle) -> UpdateCheckResult {
    let result = install_update_inner(&app).await;
    write_update_state(result.clone());
    refresh_tray_menu(&app);
    result
}

fn start_update_probe(app: AppHandle) {
    thread::spawn(move || {
        thread::sleep(UPDATE_INITIAL_DELAY);
        while !is_shutting_down() {
            let previous = read_update_state();
            let result = tauri::async_runtime::block_on(check_for_updates_inner(&app));
            if is_shutting_down() {
                break;
            }
            let should_surface = should_surface_update_prompt(previous.as_ref(), &result);
            write_update_state(result.clone());
            refresh_tray_menu(&app);
            if should_surface {
                focus_settings_window(&app);
            }
            thread::sleep(UPDATE_POLL_INTERVAL);
        }
    });
}

fn should_surface_update_prompt(
    previous: Option<&UpdateCheckResult>,
    current: &UpdateCheckResult,
) -> bool {
    current.status == "update_available"
        && previous
            .map(|result| result.status.as_str())
            .unwrap_or_default()
            != "update_available"
}

fn keep_awake_tray_menu_state(enabled: bool) -> (&'static str, bool) {
    if cfg!(windows) {
        ("Prevent Sleep Unsupported", false)
    } else if enabled {
        ("Disable Prevent Sleep", true)
    } else {
        ("Enable Prevent Sleep", true)
    }
}

fn auth_refresh_tray_menu_label(enabled: bool) -> &'static str {
    if enabled {
        "Disable Keep Login"
    } else {
        "Enable Keep Login"
    }
}

fn quiet_browser_tray_menu_label(background: bool) -> &'static str {
    if background {
        "Disable Quiet Browser Mode"
    } else {
        "Enable Quiet Browser Mode"
    }
}

fn update_tray_menu_label(status: Option<&UpdateCheckResult>) -> (&'static str, bool) {
    match status.map(|result| result.status.as_str()) {
        Some("update_available") => ("Install OpenCLIApp Update...", true),
        Some("error") => ("Update Check Failed", false),
        Some("not_configured") => ("Updates Not Configured", false),
        _ => ("Check for Updates", true),
    }
}

fn build_tray_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let show_settings =
        MenuItem::with_id(app, "show-settings", "Show Settings", true, None::<&str>)?;
    let install_cli = MenuItem::with_id(
        app,
        "install-cli",
        "Install / Repair CLI",
        true,
        None::<&str>,
    )?;
    let send_feedback =
        MenuItem::with_id(app, "send-feedback", "Send Feedback…", true, None::<&str>)?;
    let keep_awake_enabled = read_keep_awake_config().enabled;
    let (keep_awake_label, keep_awake_supported) = keep_awake_tray_menu_state(keep_awake_enabled);
    let toggle_keep_awake = MenuItem::with_id(
        app,
        "toggle-keep-awake",
        keep_awake_label,
        keep_awake_supported,
        None::<&str>,
    )?;
    let auth_refresh_enabled = read_auth_refresh_config().enabled;
    let auth_refresh_label = auth_refresh_tray_menu_label(auth_refresh_enabled);
    let toggle_auth_refresh = MenuItem::with_id(
        app,
        "toggle-auth-refresh",
        auth_refresh_label,
        true,
        None::<&str>,
    )?;
    let quiet_browser = current_browser_preferences().window_mode == "background";
    let toggle_quiet_browser = MenuItem::with_id(
        app,
        "toggle-quiet-browser",
        quiet_browser_tray_menu_label(quiet_browser),
        true,
        None::<&str>,
    )?;
    let update_status = read_update_state();
    let (update_label, update_enabled) = update_tray_menu_label(update_status.as_ref());
    let check_updates = MenuItem::with_id(
        app,
        "check-updates",
        update_label,
        update_enabled,
        None::<&str>,
    )?;
    let separator_one = PredefinedMenuItem::separator(app)?;
    let separator_two = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Quit OpenCLI", true, None::<&str>)?;
    let separator_three = PredefinedMenuItem::separator(app)?;
    Menu::with_items(
        app,
        &[
            &show_settings,
            &install_cli,
            &separator_one,
            &check_updates,
            &separator_two,
            &toggle_quiet_browser,
            &toggle_keep_awake,
            &toggle_auth_refresh,
            &separator_three,
            &send_feedback,
            &quit,
        ],
    )
}

fn refresh_tray_menu(app: &AppHandle) {
    let Some(tray) = app.tray_by_id("opencli") else {
        return;
    };
    match build_tray_menu(app) {
        Ok(menu) => {
            let _ = tray.set_menu(Some(menu));
        }
        Err(error) => eprintln!("Failed to rebuild tray menu: {error}"),
    }
}

fn toggle_keep_awake_from_tray(app: &AppHandle) {
    let enabled = !read_keep_awake_config().enabled;
    if let Err(error) = keep_awake_set_enabled_blocking(enabled) {
        eprintln!("Failed to toggle Prevent Sleep from tray: {error}");
    }
    refresh_tray_menu(app);
}

fn toggle_auth_refresh_from_tray(app: &AppHandle) {
    let enabled = !read_auth_refresh_config().enabled;
    if let Err(error) = auth_refresh_set_enabled_blocking(enabled) {
        eprintln!("Failed to toggle Keep Login from tray: {error}");
    }
    refresh_tray_menu(app);
}

fn toggle_quiet_browser_from_tray(app: &AppHandle) {
    let mut prefs = current_browser_preferences();
    prefs.window_mode = if prefs.window_mode == "background" {
        "default".to_string()
    } else {
        "background".to_string()
    };
    if let Err(error) = write_browser_preferences(&browser_preferences_path(), &prefs) {
        append_app_log("WARN", &format!("Failed to toggle Quiet Browser Mode: {error}"));
    }
    refresh_tray_menu(app);
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let menu = build_tray_menu(app)?;

    let mut builder = TrayIconBuilder::with_id("opencli")
        .tooltip("OpenCLI")
        .menu(&menu)
        .icon_as_template(cfg!(target_os = "macos"))
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show-settings" | "install-cli" => focus_settings_window(app),
            "check-updates" => focus_settings_window(app),
            "send-feedback" => {
                focus_settings_window(app);
                let _ = app.emit("settings://open-feedback", ());
            }
            "toggle-quiet-browser" => toggle_quiet_browser_from_tray(app),
            "toggle-keep-awake" => toggle_keep_awake_from_tray(app),
            "toggle-auth-refresh" => toggle_auth_refresh_from_tray(app),
            "quit" => {
                mark_shutting_down();
                kill_active_children();
                cleanup_windows_control_files();
                app.exit(0);
            }
            _ => {}
        });

    // macOS needs a template tray glyph so the system can tint it against the
    // menu bar. Windows expects the app's colored icon in the notification area.
    if let Some(icon) = load_tray_icon(app) {
        builder = builder.icon(icon);
    } else if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    builder.build(app)?;
    Ok(())
}

#[cfg(windows)]
fn load_tray_icon(_app: &AppHandle) -> Option<tauri::image::Image<'static>> {
    Some(tauri::include_image!("icons/icon.png"))
}

#[cfg(not(windows))]
fn load_tray_icon(_app: &AppHandle) -> Option<tauri::image::Image<'static>> {
    Some(tauri::include_image!("icons/tray-template-2x.png"))
}
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            focus_settings_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .on_tray_icon_event(|app, event| {
            if let TrayIconEvent::Click {
                button,
                button_state,
                ..
            } = &event
            {
                if *button == MouseButton::Left && *button_state == MouseButtonState::Down {
                    toggle_popover_window_at_tray(app, &event);
                }
            }
        })
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.handle()
                .set_activation_policy(ActivationPolicy::Accessory)?;
            app.handle()
                .plugin(tauri_plugin_updater::Builder::new().build())?;
            start_server();
            #[cfg(windows)]
            start_windows_cli_auto_install();
            start_browser_bridge_probe_loop();
            start_opencli_daemon_ensure();
            start_auth_refresh_loop();
            configure_popover_window(app.handle());
            configure_settings_window(app.handle());
            build_tray(app.handle())?;
            show_initial_settings_window_if_needed(app.handle());
            start_update_probe(app.handle().clone());
            append_app_log("INFO", &format!("{APP_NAME} v{APP_VERSION} started"));
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "popover" && matches!(event, WindowEvent::Focused(false)) {
                let last_show_ms = LAST_POPOVER_SHOW_MS.load(Ordering::Relaxed);
                if !popover_blur_should_hide(now_millis(), last_show_ms) {
                    return;
                }
                let _ = window.hide();
            }
            if matches!(event, WindowEvent::CloseRequested { .. })
                && matches!(window.label(), "popover" | "settings")
            {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            app_status,
            copy_diagnostics,
            install_cli_shim,
            uninstall_npm_opencli,
            show_settings_window,
            update_status,
            check_for_updates,
            install_update,
            open_browser_bridge_target,
            refresh_browser_bridge,
            ensure_opencli_daemon,
            browser_preferences,
            set_browser_preferences,
            dump_state_snapshot,
            app_environment,
            autostart_status,
            autostart_set_enabled,
            auth_refresh_status,
            auth_logged_in_sites,
            auth_refresh_set_enabled,
            auth_refresh_set_schedule_time,
            auth_refresh_set_site_enabled,
            auth_refresh_run_site,
            opencli_command_catalog,
            opencli_command_start,
            opencli_command_cancel,
            web_markdown_convert,
            web_markdown_cancel,
            account_archive_list,
            account_archive_db_snapshot,
            account_archive_sync_twitter,
            account_archive_query,
            account_archive_export,
            account_archive_delete,
            keep_awake_status,
            keep_awake_set_enabled,
            skills_status,
            install_opencli_skills,
            uninstall_browserbridge,
            open_external_url,
            frontend_ready,
            report_frontend_error,
        ])
        .build(tauri::generate_context!())
        .expect("error while building OpenCLIApp");

    app.run(|_handle, event| {
        match event {
            RunEvent::ExitRequested { .. } => {
                mark_shutting_down();
            }
            RunEvent::Exit => {
                mark_shutting_down();
                kill_active_children();
                cleanup_windows_control_files();
            }
            #[cfg(target_os = "macos")]
            RunEvent::Reopen {
                has_visible_windows,
                ..
            } => {
                // Settings close requests hide the window so the app stays
                // resident in the menu bar. If macOS still shows a Dock icon,
                // clicking it should restore Settings instead of no-oping.
                if should_focus_settings_on_reopen(has_visible_windows) {
                    focus_settings_window(_handle);
                }
            }
            _ => {}
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "opencli-app-test-{name}-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn temp_file(name: &str, content: &[u8]) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "opencli-app-test-{name}-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::write(&path, content).unwrap();
        path
    }

    fn write_test_skill(root: &Path, name: &str) -> PathBuf {
        let skill_dir = root.join(name);
        fs::create_dir_all(&skill_dir).unwrap();
        fs::write(skill_dir.join("SKILL.md"), format!("# {name}\n")).unwrap();
        skill_dir
    }

    #[cfg(not(windows))]
    #[test]
    fn shell_quote_escapes_single_quotes() {
        assert_eq!(shell_quote("simple"), "'simple'");
        assert_eq!(shell_quote("a'b"), "'a'\\''b'");
    }

    #[test]
    fn install_receipt_roundtrips_through_serde() {
        let receipt = InstallReceipt {
            schema_version: 1,
            installed_at: "@1733900000".to_string(),
            installed_by: "pkg".to_string(),
            pkg_version: Some("0.1.1".to_string()),
            shim_path: "/usr/local/bin/opencli".to_string(),
            managed_shim_marker: "OPENCLIAPP_MANAGED_SHIM".to_string(),
        };
        let json = serde_json::to_string(&receipt).expect("serialize");
        let parsed: InstallReceipt = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(parsed.installed_by, "pkg");
        assert_eq!(parsed.schema_version, 1);
        assert_eq!(parsed.managed_shim_marker, "OPENCLIAPP_MANAGED_SHIM");
    }

    #[test]
    #[cfg(not(windows))]
    fn install_receipt_paths_are_stable() {
        let path = install_receipt_path();
        let path_str = path.to_string_lossy();
        assert!(path_str.starts_with("/Library/Application Support/BrowserBridge/"));
        assert!(path_str.ends_with("install-receipt.json"));
    }

    #[test]
    #[cfg(windows)]
    fn windows_support_paths_use_local_app_data() {
        assert!(support_dir().to_string_lossy().ends_with("BrowserBridge"));
        assert!(install_receipt_path()
            .to_string_lossy()
            .ends_with("BrowserBridge\\install-receipt.json"));
        assert!(state_snapshot_path()
            .to_string_lossy()
            .ends_with("BrowserBridge\\state.json"));
        assert!(backup_dir()
            .to_string_lossy()
            .ends_with("BrowserBridge\\cli-backups"));
        assert!(expected_cli_path()
            .to_string_lossy()
            .ends_with("Microsoft\\WindowsApps\\opencli.cmd"));
        assert!(control_port_path()
            .to_string_lossy()
            .ends_with("BrowserBridge\\server-port"));
    }

    #[test]
    #[cfg(windows)]
    fn windows_autostart_registry_value_parser_reads_quoted_command() {
        let output = r#"
HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Run
    OpenCLIApp    REG_SZ    "C:\Users\Ada\AppData\Local\Programs\OpenCLIApp\opencli-app.exe"
"#;

        assert_eq!(
            parse_autostart_registry_value(output, APP_NAME),
            Some(r#""C:\Users\Ada\AppData\Local\Programs\OpenCLIApp\opencli-app.exe""#.to_string())
        );
        assert_eq!(parse_autostart_registry_value(output, "OtherApp"), None);
    }

    #[test]
    #[cfg(windows)]
    fn windows_autostart_enabled_requires_current_app_command() {
        let app_path = Path::new(r"C:\Users\Ada\AppData\Local\Programs\OpenCLIApp\opencli-app.exe");
        assert!(autostart_registry_value_matches_app(
            r#""C:\Users\Ada\AppData\Local\Programs\OpenCLIApp\opencli-app.exe""#,
            app_path,
        ));
        assert!(!autostart_registry_value_matches_app(
            r#""C:\Users\Ada\AppData\Local\Programs\Other\opencli-app.exe""#,
            app_path,
        ));
    }

    #[test]
    #[cfg(not(windows))]
    fn app_environment_exposes_supported_desktop_capabilities() {
        let env = app_environment_blocking();
        assert_ne!(env.platform, "windows");
        assert!(env.capabilities.keep_awake);
        assert!(env.capabilities.privileged_uninstall);
        assert!(env.skill_targets.claude.ends_with("/.claude/skills"));
        assert!(env.skill_targets.agents.ends_with("/.agents/skills"));
    }

    #[test]
    #[cfg(windows)]
    fn app_environment_disables_unsupported_windows_capabilities() {
        let env = app_environment_blocking();
        assert_eq!(env.platform, "windows");
        assert!(!env.capabilities.keep_awake);
        assert!(!env.capabilities.privileged_uninstall);
        assert!(env.skill_targets.claude.ends_with(r"\.claude\skills"));
        assert!(env.skill_targets.agents.ends_with(r"\.agents\skills"));
    }

    #[test]
    fn app_status_includes_environment_capability_facts() {
        let status = app_status_blocking();
        assert_eq!(status.environment.platform, current_platform());
        assert!(!status.environment.skill_targets.claude.is_empty());
        assert!(!status.environment.skill_targets.agents.is_empty());
    }

    #[test]
    fn diagnostics_include_environment_capability_facts() {
        let diagnostics = copy_diagnostics_blocking();
        assert!(diagnostics.contains(&format!("Platform: {}", current_platform())));
        assert!(diagnostics.contains("Capability keep awake:"));
        assert!(diagnostics.contains("Capability privileged uninstall:"));
        assert!(diagnostics.contains("Claude skills target:"));
        assert!(diagnostics.contains("Agents skills target:"));
    }

    #[test]
    #[cfg(not(windows))]
    fn autostart_plist_path_is_user_launch_agent() {
        let path = autostart_plist_path();
        let path_str = path.to_string_lossy();
        assert!(path_str.ends_with("/Library/LaunchAgents/com.opencli.browserbridge.login.plist"));
    }

    #[test]
    #[cfg(not(windows))]
    fn bundled_uninstall_script_path_uses_app_resources() {
        let exe = Path::new("/Applications/OpenCLIApp.app/Contents/MacOS/opencli-app");
        let path = bundled_uninstall_script_from_exe(exe).expect("resource path");
        assert_eq!(
            path,
            PathBuf::from("/Applications/OpenCLIApp.app/Contents/Resources/uninstall.sh")
        );
    }

    #[test]
    #[cfg(windows)]
    fn windows_resources_resolve_next_to_executable() {
        let exe = Path::new(r"C:\Program Files\OpenCLIApp\opencli-app.exe");
        assert_eq!(
            bundled_resource_dir_from_exe(exe).unwrap(),
            PathBuf::from(r"C:\Program Files\OpenCLIApp")
        );
        assert_eq!(
            bundled_node_binary_from_exe(exe).unwrap(),
            PathBuf::from(r"C:\Program Files\OpenCLIApp\node_modules\node\bin\node.exe")
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn uninstall_command_shell_quotes_script_path() {
        let script =
            Path::new("/Applications/BrowserBridge O'Brien.app/Contents/Resources/uninstall.sh");
        let command = uninstall_command(script, false);
        assert_eq!(
            command,
            "/bin/sh '/Applications/BrowserBridge O'\\''Brien.app/Contents/Resources/uninstall.sh' --skip-app-kill"
        );
        assert_eq!(
            uninstall_command(script, true),
            "/bin/sh '/Applications/BrowserBridge O'\\''Brien.app/Contents/Resources/uninstall.sh' --skip-app-kill --remove-skills"
        );
    }

    #[test]
    #[cfg(not(windows))]
    fn autostart_plist_escapes_paths_and_launches_app_binary() {
        let plist = autostart_plist_content(Path::new(
            "/Applications/BrowserBridge & Tools.app/Contents/MacOS/opencli-app",
        ));
        assert!(plist.contains("<string>com.opencli.browserbridge.login</string>"));
        assert!(plist.contains(
            "<string>/Applications/BrowserBridge &amp; Tools.app/Contents/MacOS/opencli-app</string>"
        ));
        assert!(plist.contains("<key>RunAtLoad</key>"));
        assert!(plist.contains("<string>Aqua</string>"));
    }

    #[test]
    fn managed_skill_marker_escapes_skill_name() {
        let marker = managed_skill_marker("opencli-quote\"");
        assert!(marker.contains("\"managedBy\": \"BrowserBridge\""));
        assert!(marker.contains("\"skill\": \"opencli-quote\\\"\""));
    }

    #[cfg(unix)]
    #[test]
    fn skill_target_root_rejects_symlink_ancestor() {
        let home = temp_dir("skill-home-symlink");
        let outside = temp_dir("skill-outside");
        std::os::unix::fs::symlink(&outside, home.join(".claude")).unwrap();

        let result = ensure_skill_target_root_under_home(&home, Path::new(".claude/skills"));
        assert!(result
            .expect_err("symlink ancestor should be rejected")
            .contains("symlinked path component"));

        let _ = fs::remove_dir_all(home);
        let _ = fs::remove_dir_all(outside);
    }

    #[test]
    fn install_opencli_skill_refuses_unmanaged_existing_target() {
        let source_root = temp_dir("skill-source-conflict");
        let target_root = temp_dir("skill-target-conflict");
        let source = write_test_skill(&source_root, "opencli-demo");
        let unmanaged = target_root.join("opencli-demo");
        fs::create_dir_all(&unmanaged).unwrap();
        fs::write(unmanaged.join("SKILL.md"), "# user skill\n").unwrap();

        let result = install_opencli_skills_into_targets(
            &[("opencli-demo".to_string(), source)],
            vec![("Claude".to_string(), target_root.clone())],
        );
        assert_eq!(result.status, "conflict");
        assert!(result.skipped[0].ends_with("opencli-demo"));
        assert!(!managed_skill_marker_path(&unmanaged).exists());

        let _ = fs::remove_dir_all(source_root);
        let _ = fs::remove_dir_all(target_root);
    }

    #[test]
    fn install_opencli_skill_replaces_only_managed_target() {
        let source_root = temp_dir("skill-source-managed");
        let target_root = temp_dir("skill-target-managed");
        let source = write_test_skill(&source_root, "opencli-demo");
        fs::write(source.join("reference.md"), "new\n").unwrap();
        let target = target_root.join("opencli-demo");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("old.md"), "old\n").unwrap();
        fs::write(
            managed_skill_marker_path(&target),
            managed_skill_marker("opencli-demo"),
        )
        .unwrap();

        let result = install_opencli_skills_into_targets(
            &[("opencli-demo".to_string(), source)],
            vec![("Agents".to_string(), target_root.clone())],
        );
        assert_eq!(result.status, "installed");
        assert_eq!(result.installed, vec!["Agents:opencli-demo"]);
        assert!(target.join("reference.md").is_file());
        assert!(!target.join("old.md").exists());
        assert!(managed_skill_marker_path(&target).is_file());

        let _ = fs::remove_dir_all(source_root);
        let _ = fs::remove_dir_all(target_root);
    }

    #[cfg(unix)]
    #[test]
    fn copy_skill_dir_rejects_symlink_entries() {
        let source_root = temp_dir("skill-source-entry-symlink");
        let target_root = temp_dir("skill-target-entry-symlink");
        let source = write_test_skill(&source_root, "opencli-demo");
        std::os::unix::fs::symlink(source.join("SKILL.md"), source.join("linked.md")).unwrap();

        let result = copy_skill_dir(&source, &target_root.join("opencli-demo"));
        assert!(result
            .expect_err("source symlink should be rejected")
            .contains("Refusing to copy symlink"));

        let _ = fs::remove_dir_all(source_root);
        let _ = fs::remove_dir_all(target_root);
    }

    #[test]
    fn state_snapshot_path_lives_under_user_support_dir() {
        assert_eq!(state_snapshot_path(), support_dir().join("state.json"));
    }

    #[test]
    fn initial_settings_marker_controls_first_visible_launch() {
        let root = temp_dir("initial-settings-marker");
        let marker = root.join("initial-settings-shown");

        assert!(should_show_initial_settings_window(&marker));
        mark_initial_settings_window_shown(&marker).expect("marker write");
        assert!(!should_show_initial_settings_window(&marker));

        let content = fs::read_to_string(&marker).expect("marker content");
        assert!(content.contains("shownBy=OpenCLIApp"));
        assert!(content.contains("version="));

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn initial_settings_marker_creates_parent_dir() {
        let root = temp_dir("initial-settings-parent");
        let marker = root.join("nested").join("initial-settings-shown");

        mark_initial_settings_window_shown(&marker).expect("marker write");
        assert!(marker.is_file());

        let _ = fs::remove_dir_all(root);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn dock_reopen_focuses_settings_only_without_visible_windows() {
        assert!(should_focus_settings_on_reopen(false));
        assert!(!should_focus_settings_on_reopen(true));
    }

    #[test]
    fn build_state_snapshot_populates_expected_top_level_fields() {
        let snap = build_state_snapshot();
        assert_eq!(snap.schema_version, 1);
        assert!(!snap.app_version.is_empty());
        // install.method must always have one of three known values.
        assert!(["pkg", "dmg", "dev"]
            .iter()
            .any(|m| *m == snap.install.method.as_str()));
        let serialized = serde_json::to_string(&snap).expect("snapshot serializes");
        assert!(serialized.contains("\"schemaVersion\":1"));
        assert_eq!(snap.environment.platform, current_platform());
        assert!(serialized.contains("\"environment\""));
        assert!(serialized.contains("\"install\""));
        assert!(serialized.contains("\"cli\""));
        assert!(serialized.contains("\"browserBridge\""));
        assert!(serialized.contains("\"authRefresh\""));
    }

    #[test]
    fn auth_refresh_config_defaults_disabled_with_noon_schedule() {
        let config = AuthRefreshConfig::default();
        assert!(!config.enabled);
        assert_eq!(config.schedule_time, "12:00");
        assert!(config.per_site_enabled.is_empty());
    }

    #[test]
    fn auth_refresh_per_site_only_persists_disabled_overrides() {
        let mut config = AuthRefreshConfig::default();
        set_auth_refresh_site_override(&mut config, "github".to_string(), false);
        assert_eq!(config.per_site_enabled.get("github"), Some(&false));

        // Re-enabling a site should remove the explicit override because
        // missing entries inherit the global enabled state.
        set_auth_refresh_site_override(&mut config, "github".to_string(), true);
        assert!(config.per_site_enabled.is_empty());

        set_auth_refresh_site_override(&mut config, "github".to_string(), false);
        assert_eq!(config.per_site_enabled.get("github"), Some(&false));
    }

    #[test]
    fn parse_schedule_time_round_trip_and_fallback() {
        // Happy path: a valid 24h time round-trips into (hour, minute).
        assert_eq!(parse_schedule_time_or_noon("00:00"), (0, 0));
        assert_eq!(parse_schedule_time_or_noon("09:30"), (9, 30));
        assert_eq!(parse_schedule_time_or_noon("23:59"), (23, 59));

        // Malformed / out-of-range strings fall back to noon so the
        // runner doesn't starve on a corrupt config file.
        assert_eq!(parse_schedule_time_or_noon(""), (12, 0));
        assert_eq!(parse_schedule_time_or_noon("not-a-time"), (12, 0));
        assert_eq!(parse_schedule_time_or_noon("24:00"), (12, 0));
        assert_eq!(parse_schedule_time_or_noon("12:60"), (12, 0));
        assert_eq!(parse_schedule_time_or_noon("12"), (12, 0));
        assert_eq!(parse_schedule_time_or_noon("9:05"), (12, 0));
        assert_eq!(parse_schedule_time_or_noon("09:5"), (12, 0));
    }

    #[test]
    fn parse_canonical_schedule_time_enforces_hh_mm() {
        assert_eq!(parse_canonical_schedule_time("00:00"), Ok((0, 0)));
        assert_eq!(parse_canonical_schedule_time("09:05"), Ok((9, 5)));
        assert_eq!(parse_canonical_schedule_time("23:59"), Ok((23, 59)));

        assert!(parse_canonical_schedule_time("9:05")
            .unwrap_err()
            .contains("Expected HH:MM"));
        assert!(parse_canonical_schedule_time("09:5")
            .unwrap_err()
            .contains("Expected HH:MM"));
        assert!(parse_canonical_schedule_time("aa:05")
            .unwrap_err()
            .contains("Expected HH:MM"));
        assert!(parse_canonical_schedule_time("24:00")
            .unwrap_err()
            .contains("Hours 0-23"));
        assert!(parse_canonical_schedule_time("09:60")
            .unwrap_err()
            .contains("Hours 0-23"));
    }

    #[test]
    fn auth_refresh_snapshot_serializes_with_camelcase_keys() {
        let snap = build_auth_refresh_snapshot();
        let json = serde_json::to_string(&snap).expect("serialize");
        assert!(json.contains("\"schemaVersion\":1"));
        assert!(json.contains("\"config\""));
        assert!(json.contains("\"runState\""));
        assert!(json.contains("\"scheduleTime\""));
        assert!(json.contains("\"perSiteEnabled\""));
    }

    #[test]
    fn auth_refresh_site_entry_roundtrips_unknown_status() {
        let entry = AuthRefreshSiteEntry {
            last_attempt: Some("@1733900000".to_string()),
            last_touched: None,
            status: Some("not_logged_in".to_string()),
            message: Some("session_dropped".to_string()),
            consecutive_failures: 3,
        };
        let json = serde_json::to_string(&entry).expect("ser");
        let back: AuthRefreshSiteEntry = serde_json::from_str(&json).expect("de");
        assert_eq!(back.status.as_deref(), Some("not_logged_in"));
        assert_eq!(back.consecutive_failures, 3);
        assert_eq!(back.last_touched, None);
    }

    #[test]
    fn auth_refresh_site_state_success_preserves_app_shape() {
        let mut state = AuthRefreshRunState::default();
        let entry = auth_refresh_update_site_state(
            &mut state,
            "github".to_string(),
            "touched".to_string(),
            None,
            1_780_718_400,
        );

        assert_eq!(entry.status.as_deref(), Some("touched"));
        assert_eq!(entry.last_attempt.as_deref(), Some("@1780718400"));
        assert_eq!(entry.last_touched.as_deref(), Some("@1780718400"));
        assert_eq!(entry.consecutive_failures, 0);
        assert_eq!(
            state
                .per_site
                .get("github")
                .and_then(|entry| entry.last_touched.as_deref()),
            Some("@1780718400")
        );
    }

    #[test]
    fn auth_refresh_site_state_error_increments_and_keeps_last_touch() {
        let mut state = AuthRefreshRunState::default();
        auth_refresh_update_site_state(
            &mut state,
            "github".to_string(),
            "refreshed".to_string(),
            None,
            1_780_718_400,
        );
        let entry = auth_refresh_update_site_state(
            &mut state,
            "github".to_string(),
            "error".to_string(),
            Some("rate limited".to_string()),
            1_780_722_000,
        );

        assert_eq!(entry.status.as_deref(), Some("error"));
        assert_eq!(entry.message.as_deref(), Some("rate limited"));
        assert_eq!(entry.last_attempt.as_deref(), Some("@1780722000"));
        assert_eq!(entry.last_touched.as_deref(), Some("@1780718400"));
        assert_eq!(entry.consecutive_failures, 1);
    }

    #[test]
    fn auth_refresh_daily_guard_matches_local_day() {
        let (today_key, _, _) = current_local_day_hour_minute().expect("local time");
        let now_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time")
            .as_secs();
        let mut state = AuthRefreshRunState::default();

        assert!(!auth_refresh_already_ran_today(&state, today_key));

        state.last_full_run = Some(timestamp_from_unix_secs(now_secs));
        assert!(auth_refresh_already_ran_today(&state, today_key));
    }

    #[test]
    fn parse_auth_status_sites_ignores_cli_preamble() {
        let sites = parse_auth_status_sites(
            r#"
  Extension update available: v1.0.17 → v1.0.20
[
  {"site":"github","status":"logged_in","identity":"","checked":"quick"},
  {"site":"claude","status":"logged_in","identity":"me","checked":"quick"}
]
"#,
        );
        assert_eq!(sites.len(), 2);
        assert_eq!(sites[0].site, "github");
        assert_eq!(sites[1].identity.as_deref(), Some("me"));
    }

    #[test]
    fn parse_auth_refresh_rows_ignores_cli_preamble() {
        let rows = parse_auth_refresh_rows(
            r#"
Extension update available: v1.0.17 → v1.0.20
[
  {"site":"github","status":"touched","last_touched_at":"2026-06-06T12:00:00.000Z","next_refresh_at":"2026-06-07T12:00:00.000Z","error":""},
  {"site":"claude","status":"unsupported","last_touched_at":"","next_refresh_at":"","error":"refresh probe is not available"}
]
"#,
        );
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].site, "github");
        assert_eq!(rows[0].status, "touched");
        assert_eq!(rows[1].status, "unsupported");
        assert_eq!(rows[1].error, "refresh probe is not available");
    }

    #[test]
    fn auth_refresh_paths_share_user_support_dir() {
        assert_eq!(
            auth_refresh_config_path(),
            support_dir().join("auth-refresh-config.json")
        );
        assert_eq!(
            auth_refresh_run_state_path(),
            support_dir().join("auth-refresh-state.json")
        );
    }

    #[test]
    fn keep_awake_config_defaults_disabled() {
        let cfg = KeepAwakeConfig::default();
        assert!(!cfg.enabled);
    }

    #[test]
    fn keep_awake_state_serializes_with_camelcase_keys() {
        let state = KeepAwakeState {
            schema_version: 1,
            enabled: true,
            since: Some("@1733900000".to_string()),
            active_users: vec![501],
            last_error: None,
            last_helper_write: Some("@1733900050".to_string()),
        };
        let json = serde_json::to_string(&state).expect("serialize");
        assert!(json.contains("\"schemaVersion\":1"));
        assert!(json.contains("\"enabled\":true"));
        assert!(json.contains("\"activeUsers\":[501]"));
        assert!(json.contains("\"lastHelperWrite\""));
        let back: KeepAwakeState = serde_json::from_str(&json).expect("deserialize");
        assert!(back.enabled);
        assert_eq!(back.active_users, vec![501]);
    }

    #[test]
    #[cfg(not(windows))]
    fn keep_awake_paths_split_user_writeable_from_root_writeable() {
        let user_path = keep_awake_config_path();
        let root_path = keep_awake_state_path();
        let helper_path = keep_awake_helper_binary_path();
        // Config is user-writeable, under the user's support dir.
        assert!(user_path
            .to_string_lossy()
            .ends_with("/BrowserBridge/keep-awake-config.json"));
        // State is the system-wide rollup the helper publishes.
        assert!(root_path
            .to_string_lossy()
            .starts_with("/Library/Application Support/BrowserBridge/"));
        assert!(root_path
            .to_string_lossy()
            .ends_with("keep-awake-state.json"));
        // Helper is a privileged binary, conventional macOS location.
        assert!(helper_path
            .to_string_lossy()
            .starts_with("/Library/PrivilegedHelperTools/"));
    }

    #[test]
    #[cfg(windows)]
    fn windows_keep_awake_snapshot_reports_no_helper() {
        let snap = build_keep_awake_snapshot();
        assert_eq!(snap.schema_version, 1);
        assert!(!snap.helper_installed);
        assert!(keep_awake_state_path()
            .to_string_lossy()
            .ends_with("BrowserBridge\\keep-awake-state.json"));
    }

    #[test]
    fn keep_awake_snapshot_surfaces_helper_install_flag_and_default_config() {
        let snap = build_keep_awake_snapshot();
        assert_eq!(snap.schema_version, 1);
        assert!(!snap.config.enabled);
        // helper_installed is whatever the FS happens to say; just ensure it
        // serializes with the expected key name.
        let json = serde_json::to_string(&snap).expect("serialize");
        assert!(json.contains("\"helperInstalled\""));
    }

    #[cfg(not(windows))]
    #[test]
    fn applescript_quote_uses_double_quoted_literals() {
        assert_eq!(applescript_string_quote("echo hello"), "\"echo hello\"");
        assert_eq!(
            applescript_string_quote("echo \"a\\b\""),
            "\"echo \\\"a\\\\b\\\"\""
        );
    }

    #[test]
    fn dispatch_app_status_stays_app_local() {
        let response = dispatch_cli_command(CommandRunRequest {
            args: vec!["app-status".to_string()],
            cwd: ".".to_string(),
            stdin: Vec::new(),
            timeout_ms: None,
            env: BTreeMap::new(),
        });
        assert_eq!(response.exit_code, 0);
        assert!(response.stdout.contains("OpenCLIApp app server running"));
        assert!(response
            .stdout
            .contains(&format!("Platform: {}", current_platform())));
        assert!(response.stdout.contains("Capability keep awake:"));
        assert!(response.stdout.contains("Capability privileged uninstall:"));
        assert!(response.stdout.contains("Claude skills target:"));
        assert!(response.stdout.contains("Agents skills target:"));
    }

    #[test]
    fn app_local_cli_command_requires_explicit_app_prefixed_verb() {
        assert_eq!(app_local_cli_command(&[]), None);
        assert_eq!(
            app_local_cli_command(&["app-status".to_string()]),
            Some("app-status")
        );
        assert_eq!(
            app_local_cli_command(&["App-Status".to_string()]),
            Some("app-status")
        );
        assert_eq!(app_local_cli_command(&["status".to_string()]), None);
        assert_eq!(app_local_cli_command(&["--help".to_string()]), None);
    }

    #[test]
    fn dispatch_app_status_is_case_insensitive() {
        let response = dispatch_cli_command(CommandRunRequest {
            args: vec!["App-Status".to_string()],
            cwd: ".".to_string(),
            stdin: Vec::new(),
            timeout_ms: None,
            env: BTreeMap::new(),
        });
        assert_eq!(response.exit_code, 0);
        assert!(response.stdout.contains("OpenCLIApp app server running"));
    }

    #[test]
    fn dispatch_autostart_status_returns_app_local_json() {
        let response = dispatch_cli_command(CommandRunRequest {
            args: vec!["app-autostart-status".to_string()],
            cwd: ".".to_string(),
            stdin: Vec::new(),
            timeout_ms: None,
            env: BTreeMap::new(),
        });
        assert_eq!(response.exit_code, 0);
        let value: serde_json::Value =
            serde_json::from_str(&response.stdout).expect("autostart json");
        assert!(value.get("enabled").is_some());
        assert!(value.get("status").is_some());
    }

    #[test]
    fn json_result_command_response_flattens_success_and_fails_errors() {
        let success = json_result_command_response::<serde_json::Value>(Ok(
            serde_json::json!({"kind": "installed"}),
        ));
        assert_eq!(success.exit_code, 0);
        assert!(success.stderr.is_empty());
        let value: serde_json::Value = serde_json::from_str(&success.stdout).unwrap();
        assert_eq!(value["kind"], "installed");
        assert!(value.get("Ok").is_none());

        let failure =
            json_result_command_response::<serde_json::Value>(Err("install failed".to_string()));
        assert_eq!(failure.exit_code, 70);
        assert!(failure.stdout.is_empty());
        assert_eq!(failure.stderr, "install failed\n");
    }

    #[test]
    #[cfg(not(windows))]
    fn keep_awake_tray_labels_toggle_on_supported_platforms() {
        assert_eq!(
            keep_awake_tray_menu_state(false),
            ("Enable Prevent Sleep", true)
        );
        assert_eq!(
            keep_awake_tray_menu_state(true),
            ("Disable Prevent Sleep", true)
        );
    }

    #[test]
    #[cfg(windows)]
    fn keep_awake_tray_label_is_disabled_on_windows() {
        assert_eq!(
            keep_awake_tray_menu_state(false),
            ("Prevent Sleep Unsupported", false)
        );
        assert_eq!(
            keep_awake_tray_menu_state(true),
            ("Prevent Sleep Unsupported", false)
        );
    }

    #[test]
    fn auth_refresh_tray_labels_toggle() {
        assert_eq!(auth_refresh_tray_menu_label(false), "Enable Keep Login");
        assert_eq!(auth_refresh_tray_menu_label(true), "Disable Keep Login");
    }

    #[test]
    fn popover_blur_ignores_immediate_focus_loss() {
        assert!(!popover_blur_should_hide(1_100, 1_000));
        assert!(popover_blur_should_hide(1_250, 1_000));
        assert!(!popover_blur_should_hide(1_000, 1_100));
    }

    #[test]
    fn popover_position_preserves_negative_monitor_coordinates() {
        let position = popover_position_for_tray(-1_500, 0, 24, 24, 380, 500, None);

        assert_eq!(position.x, -1_678);
        assert_eq!(position.y, 32);
    }

    #[test]
    fn popover_position_clamps_within_clicked_monitor_work_area() {
        let position = popover_position_for_tray(
            -1_900,
            0,
            24,
            24,
            380,
            500,
            Some((-1_920, 25, 1_920, 1_055)),
        );

        assert_eq!(position.x, -1_920);
        assert_eq!(position.y, 32);

        let right_edge =
            popover_position_for_tray(-40, 0, 24, 24, 380, 500, Some((-1_920, 25, 1_920, 1_055)));
        assert_eq!(right_edge.x, -380);
        assert_eq!(right_edge.y, 32);
    }

    #[test]
    fn protocol_app_status_returns_socket_identity() {
        let response = handle_protocol_request(ProtocolRequest {
            v: 1,
            id: "req-1".to_string(),
            kind: "request".to_string(),
            target: "app".to_string(),
            method: "app.status".to_string(),
            params: serde_json::json!({}),
            auth_token: None,
        });
        assert!(response.ok);
        let result = response.result.expect("result");
        assert_eq!(result["appName"], APP_NAME);
        assert_eq!(result["environment"]["platform"], current_platform());
        assert_eq!(
            result["socketPath"].as_str(),
            Some(socket_path().to_string_lossy().as_ref())
        );
    }

    #[test]
    fn protocol_unknown_method_is_typed_error() {
        let response = handle_protocol_request(ProtocolRequest {
            v: 1,
            id: "req-2".to_string(),
            kind: "request".to_string(),
            target: "app".to_string(),
            method: "missing".to_string(),
            params: serde_json::json!({}),
            auth_token: None,
        });
        assert!(!response.ok);
        assert_eq!(
            response.error.expect("error").code,
            "protocol.unknown_method"
        );
    }

    #[test]
    fn protocol_response_round_trips_json_line() {
        let response = protocol_ok("req-3".to_string(), serde_json::json!({"ok": true}));
        let encoded = serde_json::to_vec(&response).expect("serialize");
        let decoded: ProtocolResponse = serde_json::from_slice(&encoded).expect("deserialize");
        assert!(decoded.ok);
        assert_eq!(decoded.id, "req-3");
    }

    #[test]
    fn connection_slot_enforces_in_flight_limit_and_releases_on_drop() {
        let counter = AtomicUsize::new(0);
        let first = try_acquire_connection_slot(&counter, 1).expect("first slot");
        assert!(try_acquire_connection_slot(&counter, 1).is_none());
        assert_eq!(counter.load(Ordering::Acquire), 1);
        drop(first);
        assert_eq!(counter.load(Ordering::Acquire), 0);
        assert!(try_acquire_connection_slot(&counter, 1).is_some());
    }

    #[test]
    fn command_response_round_trips_json() {
        let response = CommandRunResponse {
            exit_code: 7,
            stdout: "out\n".to_string(),
            stderr: "err\n".to_string(),
        };
        let encoded = serde_json::to_string(&response).unwrap();
        let decoded: CommandRunResponse = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded.exit_code, 7);
        assert_eq!(decoded.stdout, "out\n");
        assert_eq!(decoded.stderr, "err\n");
    }

    #[test]
    fn command_request_round_trips_cwd_stdin_and_args() {
        let request = CommandRunRequest {
            args: vec!["web".to_string(), "read".to_string()],
            cwd: "/tmp/opencli-app-test".to_string(),
            stdin: b"input\n".to_vec(),
            timeout_ms: Some(1234),
            env: BTreeMap::from([("OPENCLI_WINDOW".to_string(), "background".to_string())]),
        };
        let encoded = serde_json::to_vec(&request).unwrap();
        let decoded: CommandRunRequest = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(decoded.args, ["web", "read"]);
        assert_eq!(decoded.cwd, "/tmp/opencli-app-test");
        assert_eq!(decoded.stdin, b"input\n");
        assert_eq!(decoded.timeout_ms, Some(1234));
        assert_eq!(
            decoded.env.get("OPENCLI_WINDOW").map(String::as_str),
            Some("background")
        );
    }

    #[test]
    fn command_timeout_honors_request_timeout_and_caps_it() {
        let mut request = CommandRunRequest {
            args: vec![],
            cwd: ".".to_string(),
            stdin: Vec::new(),
            timeout_ms: Some(15_000),
            env: BTreeMap::new(),
        };

        assert_eq!(command_timeout(&request), Duration::from_secs(15));

        request.timeout_ms = Some(0);
        assert_eq!(command_timeout(&request), COMMAND_TIMEOUT);

        request.timeout_ms = Some((MAX_COMMAND_TIMEOUT.as_millis() as u64) + 60_000);
        assert_eq!(command_timeout(&request), MAX_COMMAND_TIMEOUT);
    }

    #[test]
    fn command_run_failure_prefers_stderr_then_stdout() {
        let stderr = CommandRunResponse {
            exit_code: 69,
            stdout: "ignored stdout\n".to_string(),
            stderr: "runtime missing\n".to_string(),
        };
        assert_eq!(
            format_command_run_failure(&stderr),
            "opencli exited 69: runtime missing"
        );

        let stdout = CommandRunResponse {
            exit_code: 1,
            stdout: "daemon timed out\n".to_string(),
            stderr: String::new(),
        };
        assert_eq!(
            format_command_run_failure(&stdout),
            "opencli exited 1: daemon timed out"
        );

        let success = CommandRunResponse {
            exit_code: 0,
            stdout: String::new(),
            stderr: String::new(),
        };
        assert!(format_command_run_failure(&success).is_empty());
    }

    #[test]
    fn daemon_restart_decision_tracks_running_and_version_state() {
        assert!(daemon_needs_restart_for_versions(
            false,
            Some("1.8.4"),
            None
        ));
        assert!(!daemon_needs_restart_for_versions(
            true,
            Some("1.8.4"),
            Some("1.8.4")
        ));
        assert!(daemon_needs_restart_for_versions(
            true,
            Some("1.8.4"),
            Some("1.8.3")
        ));
        assert!(daemon_needs_restart_for_versions(true, Some("1.8.4"), None));
        assert!(!daemon_needs_restart_for_versions(
            true,
            None,
            Some("1.8.4")
        ));
        // Never downgrade a newer running daemon (#2761).
        assert!(!daemon_needs_restart_for_versions(
            true,
            Some("1.8.6"),
            Some("2.1.0")
        ));
        assert!(!daemon_needs_restart_for_versions(
            true,
            Some("2.0.0"),
            Some("2.1.0")
        ));
        assert!(daemon_needs_restart_for_versions(
            true,
            Some("2.1.0"),
            Some("1.8.6")
        ));
    }

    #[test]
    fn update_check_is_explicitly_not_configured() {
        let result = not_configured_update_result();
        assert_eq!(result.status, "not_configured");
        assert_eq!(result.current_version, APP_VERSION);
        assert_eq!(result.target_version, None);
        assert!(result.message.contains("OpenCLIApp download page"));
    }

    #[test]
    fn update_state_round_trips_latest_probe_result() {
        let result = UpdateCheckResult {
            status: "update_available".to_string(),
            current_version: "0.1.7".to_string(),
            target_version: Some("0.1.9".to_string()),
            message: "Update available: 0.1.9".to_string(),
        };

        write_update_state(result.clone());

        let stored = read_update_state().expect("stored update state");
        assert_eq!(stored.status, "update_available");
        assert_eq!(stored.current_version, result.current_version);
        assert_eq!(stored.target_version, result.target_version);
    }

    #[test]
    fn update_download_percent_handles_known_unknown_and_overflow_totals() {
        assert_eq!(update_download_percent(50, Some(100)), Some(50.0));
        assert_eq!(update_download_percent(1, None), None);
        assert_eq!(update_download_percent(1, Some(0)), None);
        assert_eq!(update_download_percent(150, Some(100)), Some(100.0));
    }

    #[test]
    fn update_tray_menu_surfaces_available_update() {
        let result = UpdateCheckResult {
            status: "update_available".to_string(),
            current_version: "0.1.7".to_string(),
            target_version: Some("0.1.9".to_string()),
            message: "Update available: 0.1.9".to_string(),
        };

        assert_eq!(
            update_tray_menu_label(Some(&result)),
            ("Install OpenCLIApp Update...", true)
        );
        assert_eq!(update_tray_menu_label(None), ("Check for Updates", true));
    }

    #[test]
    fn update_prompt_surfaces_only_on_transition_to_available() {
        let available = UpdateCheckResult {
            status: "update_available".to_string(),
            current_version: "0.1.10".to_string(),
            target_version: Some("0.1.11".to_string()),
            message: "Update available: 0.1.11".to_string(),
        };
        let up_to_date = UpdateCheckResult {
            status: "up_to_date".to_string(),
            current_version: "0.1.11".to_string(),
            target_version: None,
            message: "BrowserBridge is up to date.".to_string(),
        };

        assert!(should_surface_update_prompt(None, &available));
        assert!(should_surface_update_prompt(Some(&up_to_date), &available));
        assert!(!should_surface_update_prompt(Some(&available), &available));
        assert!(!should_surface_update_prompt(Some(&available), &up_to_date));
    }

    #[test]
    #[cfg(not(windows))]
    fn bundled_node_binary_resolves_from_macos_app_executable() {
        let exe = Path::new("/Applications/OpenCLIApp.app/Contents/MacOS/opencli-app");
        assert_eq!(
            bundled_node_binary_from_exe(exe).unwrap(),
            PathBuf::from(
                "/Applications/OpenCLIApp.app/Contents/Resources/node_modules/node/bin/node"
            )
        );
    }

    #[test]
    fn npm_package_entry_points_to_pinned_opencli_dependency() {
        assert_eq!(
            opencli_npm_package_entry(Path::new("/app")),
            PathBuf::from("/app/node_modules/@jackwener/opencli/dist/src/main.js")
        );
    }

    #[test]
    fn opencli_version_reads_package_root_from_entry() {
        let root = temp_dir("opencli-version-root");
        let entry = root.join("dist/src/main.js");
        fs::create_dir_all(entry.parent().unwrap()).unwrap();
        fs::write(&entry, b"").unwrap();
        fs::write(root.join("package.json"), br#"{"version":"1.8.4"}"#).unwrap();

        assert_eq!(opencli_version_from_entry(&entry).as_deref(), Some("1.8.4"));

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn parse_daemon_status_body_handles_canonical_shape() {
        let body =
            r#"{"daemonVersion":"1.8.3","extensionConnected":true,"extensionVersion":"1.0.18"}"#;
        let response = parse_daemon_status_body(body).expect("canonical body parses");
        assert_eq!(response.daemon_version.as_deref(), Some("1.8.3"));
        assert!(response.extension_connected);
    }

    #[test]
    fn parse_daemon_status_body_falls_back_on_unknown_json_shape() {
        // Older daemons return the literal `1`. Bridge must not hard-fail.
        let response = parse_daemon_status_body("1").expect("literal 1 falls back");
        assert!(response.daemon_version.is_none());
        assert!(!response.extension_connected);
        let response = parse_daemon_status_body("\"ok\"").expect("string falls back");
        assert!(response.daemon_version.is_none());
    }

    #[test]
    fn parse_daemon_status_body_rejects_non_json_garbage() {
        let result = parse_daemon_status_body("<html>404</html>");
        assert!(result.is_err());
    }

    #[test]
    fn daemon_status_response_parses_profile_count_source() {
        let payload = r#"{
          "daemonVersion": "1.8.3",
          "extensionConnected": true,
          "extensionVersion": "1.0.18",
          "profiles": [
            {"extensionConnected": true},
            {"extensionConnected": false},
            {"extensionConnected": true}
          ]
        }"#;
        let status: DaemonStatusResponse = serde_json::from_str(payload).unwrap();
        let connected = status
            .profiles
            .unwrap()
            .iter()
            .filter(|profile| profile.extension_connected)
            .count();
        assert_eq!(status.daemon_version.as_deref(), Some("1.8.3"));
        assert_eq!(status.extension_version.as_deref(), Some("1.0.18"));
        assert_eq!(connected, 2);
    }

    #[test]
    #[cfg(windows)]
    fn windows_shim_source_is_cmd_file() {
        let source = shim_source().expect("shim source");
        assert!(source.starts_with("@echo off\r\n"));
        assert!(source.contains("REM OPENCLIAPP_MANAGED_SHIM"));
        assert!(source.contains("__opencli_shim %*"));
    }

    #[test]
    #[cfg(windows)]
    fn cmd_quote_preserves_batch_metacharacters_in_paths() {
        assert_eq!(
            cmd_quote(r"C:\Users\100% Real^User\OpenCLIApp\opencli-app.exe"),
            r#""C:\Users\100%% Real^User\OpenCLIApp\opencli-app.exe""#
        );
    }

    #[test]
    fn managed_shim_detection_reads_only_header_prefix() {
        let marker_path = temp_file(
            "managed",
            format!("#!/bin/sh\n# {SHIM_MARKER}\n").as_bytes(),
        );
        let legacy_marker_path = temp_file(
            "legacy-managed",
            format!("#!/bin/sh\n# {LEGACY_SHIM_MARKER}\n").as_bytes(),
        );
        let mut late_marker = vec![b'a'; 5000];
        late_marker.extend_from_slice(SHIM_MARKER.as_bytes());
        let late_marker_path = temp_file("late-marker", &late_marker);

        assert!(is_managed_shim(&marker_path));
        assert!(is_managed_shim(&legacy_marker_path));
        assert!(!is_managed_shim(&late_marker_path));

        let _ = fs::remove_file(marker_path);
        let _ = fs::remove_file(legacy_marker_path);
        let _ = fs::remove_file(late_marker_path);
    }

    #[test]
    fn managed_shim_refresh_detects_template_drift() {
        let stale = temp_file(
            "stale-managed",
            format!(
                "#!/bin/sh\n# {LEGACY_SHIM_MARKER}\nexec /old/opencli-app __opencli_shim \"$@\"\n"
            )
            .as_bytes(),
        );
        assert!(is_managed_shim(&stale));
        assert!(shim_needs_refresh(&stale));
        let _ = fs::remove_file(stale);
    }

    #[test]
    fn classify_opencli_path_distinguishes_missing_managed_and_npm() {
        let managed_path = temp_file("managed-kind", format!("# {SHIM_MARKER}\n").as_bytes());
        let npm_path = temp_file(
            "npm-kind",
            b"#!/usr/bin/env node\nrequire('@jackwener/opencli')\n",
        );

        assert_eq!(classify_opencli_path(None), "missing");
        assert_eq!(
            classify_opencli_path(Some(&managed_path.to_string_lossy())),
            "app-managed"
        );
        assert_eq!(
            classify_opencli_path(Some(&npm_path.to_string_lossy())),
            "npm-global"
        );

        let _ = fs::remove_file(managed_path);
        let _ = fs::remove_file(npm_path);
    }

    #[test]
    fn npm_uninstall_candidates_prefer_opencli_sibling_npm() {
        #[cfg(windows)]
        {
            let candidates =
                npm_executable_candidates(r"C:\Users\me\AppData\Roaming\npm\opencli.cmd");
            assert_eq!(
                candidates,
                vec![
                    PathBuf::from(r"C:\Users\me\AppData\Roaming\npm\npm.cmd"),
                    PathBuf::from("npm.cmd"),
                ]
            );
        }

        #[cfg(not(windows))]
        {
            let candidates = npm_executable_candidates("/opt/homebrew/bin/opencli");
            assert_eq!(
                candidates,
                vec![PathBuf::from("/opt/homebrew/bin/npm"), PathBuf::from("npm")]
            );
        }
    }

    #[test]
    fn app_managed_expected_cli_does_not_require_takeover_for_path_duplicates() {
        assert!(!cli_takeover_required(
            true,
            true,
            Some("/opt/homebrew/bin/opencli")
        ));
    }

    #[test]
    fn unmanaged_expected_or_shadowing_cli_requires_takeover() {
        assert!(cli_takeover_required(
            true,
            false,
            Some(&expected_cli_path_string())
        ));
        assert!(cli_takeover_required(
            false,
            false,
            Some("/opt/homebrew/bin/opencli")
        ));
        assert!(!cli_takeover_required(false, false, None));
    }

    #[test]
    #[cfg(not(windows))]
    fn app_repair_backup_preserves_existing_cli_symlink() {
        let source = Path::new("/tmp/browser-bridge-opencli-shim");
        let command = install_command_with_existing_cli(source, "npm-global", true);
        assert!(
            command.contains("/bin/cp -pP"),
            "expected symlink-preserving backup command, got: {command}"
        );
        assert!(command.contains("'/usr/local/bin/opencli'"));
    }

    fn opencli_test_arg(
        name: &str,
        arg_type: &str,
        positional: bool,
        required: bool,
    ) -> OpenCliCommandArg {
        OpenCliCommandArg {
            name: name.to_string(),
            arg_type: Some(arg_type.to_string()),
            default: None,
            required: Some(required),
            value_required: None,
            positional: Some(positional),
            help: None,
            choices: None,
        }
    }

    fn opencli_test_command(args: Vec<OpenCliCommandArg>) -> OpenCliCommandManifestEntry {
        OpenCliCommandManifestEntry {
            site: "chatgpt".to_string(),
            name: "ask".to_string(),
            description: "Ask ChatGPT".to_string(),
            access: "write".to_string(),
            aliases: None,
            example: None,
            domain: None,
            strategy: None,
            browser: Some(true),
            args,
            columns: None,
            default_format: None,
            site_session: None,
            default_window_mode: None,
            origin: None,
        }
    }

    #[test]
    fn opencli_command_template_preserves_required_and_default_args() {
        let command = OpenCliCommandManifestEntry {
            site: "chatgpt".to_string(),
            name: "ask".to_string(),
            description: "Ask ChatGPT".to_string(),
            access: "write".to_string(),
            aliases: None,
            example: None,
            domain: None,
            strategy: None,
            browser: Some(true),
            args: vec![
                OpenCliCommandArg {
                    name: "prompt".to_string(),
                    arg_type: Some("str".to_string()),
                    default: None,
                    required: Some(true),
                    value_required: None,
                    positional: Some(true),
                    help: None,
                    choices: None,
                },
                OpenCliCommandArg {
                    name: "timeout".to_string(),
                    arg_type: Some("int".to_string()),
                    default: Some(serde_json::json!(120)),
                    required: Some(false),
                    value_required: None,
                    positional: Some(false),
                    help: None,
                    choices: None,
                },
                OpenCliCommandArg {
                    name: "new".to_string(),
                    arg_type: Some("boolean".to_string()),
                    default: Some(serde_json::json!(false)),
                    required: Some(false),
                    value_required: None,
                    positional: Some(false),
                    help: None,
                    choices: None,
                },
                OpenCliCommandArg {
                    name: "model".to_string(),
                    arg_type: Some("str".to_string()),
                    default: Some(serde_json::json!("fast model")),
                    required: Some(false),
                    value_required: None,
                    positional: Some(false),
                    help: None,
                    choices: None,
                },
            ],
            columns: None,
            default_format: None,
            site_session: None,
            default_window_mode: None,
            origin: None,
        };

        assert_eq!(
            opencli_command_template(&command),
            "opencli chatgpt ask {prompt} --timeout 120 --new --model \"fast model\""
        );
    }

    #[test]
    fn opencli_command_catalog_template_rejects_env_prefixed_examples() {
        let command = OpenCliCommandManifestEntry {
            site: "trae-cn".to_string(),
            name: "status".to_string(),
            description: "Status".to_string(),
            access: "read".to_string(),
            aliases: None,
            example: Some(
                "OPENCLI_CDP_ENDPOINT=http://127.0.0.1:39240 opencli trae-cn status -f json"
                    .to_string(),
            ),
            domain: None,
            strategy: None,
            browser: Some(false),
            args: vec![],
            columns: None,
            default_format: None,
            site_session: None,
            default_window_mode: None,
            origin: None,
        };

        assert_eq!(
            opencli_command_catalog_template(&command),
            "opencli trae-cn status"
        );
    }

    #[test]
    fn opencli_command_request_rejects_shell_unsafe_nul() {
        let request = OpenCliCommandStartRequest {
            site: "chatgpt".to_string(),
            command: "ask".to_string(),
            args: vec!["hello\0world".to_string()],
            run_id: "cmd-test".to_string(),
            timeout_ms: None,
        };
        assert!(validate_opencli_command_request(&request).is_err());
    }

    #[test]
    fn opencli_command_request_rejects_bad_run_id() {
        let request = OpenCliCommandStartRequest {
            site: "chatgpt".to_string(),
            command: "ask".to_string(),
            args: vec![],
            run_id: "web-md-not-for-command".to_string(),
            timeout_ms: None,
        };
        assert!(validate_opencli_command_request(&request)
            .unwrap_err()
            .contains("cmd-"));
    }

    #[test]
    fn opencli_command_manifest_args_allow_declared_options_and_globals() {
        let mut mode = opencli_test_arg("mode", "str", false, false);
        mode.choices = Some(vec!["fast".to_string(), "deep".to_string()]);
        let command = opencli_test_command(vec![
            opencli_test_arg("prompt", "str", true, true),
            opencli_test_arg("timeout", "int", false, false),
            opencli_test_arg("new", "boolean", false, false),
            mode,
        ]);
        let args = vec![
            "hello".to_string(),
            "--timeout".to_string(),
            "120".to_string(),
            "--new=false".to_string(),
            "--mode=fast".to_string(),
            "-f".to_string(),
            "json".to_string(),
        ];

        assert!(validate_opencli_command_manifest_args(&command, &args).is_ok());
    }

    #[test]
    fn opencli_command_manifest_args_reject_undeclared_option() {
        let command = opencli_test_command(vec![opencli_test_arg("prompt", "str", true, true)]);
        let args = vec!["hello".to_string(), "--danger".to_string()];

        assert!(validate_opencli_command_manifest_args(&command, &args)
            .unwrap_err()
            .contains("Unsupported option"));
    }

    #[test]
    fn opencli_command_manifest_args_reject_extra_positional() {
        let command = opencli_test_command(vec![]);
        let args = vec!["unexpected".to_string()];

        assert!(validate_opencli_command_manifest_args(&command, &args)
            .unwrap_err()
            .contains("Too many positional"));
    }

    #[test]
    fn opencli_command_manifest_args_reject_invalid_int_and_choice() {
        let mut mode = opencli_test_arg("mode", "str", false, false);
        mode.choices = Some(vec!["fast".to_string(), "deep".to_string()]);
        let command = opencli_test_command(vec![
            opencli_test_arg("prompt", "str", true, true),
            opencli_test_arg("timeout", "int", false, false),
            mode,
        ]);

        assert!(validate_opencli_command_manifest_args(
            &command,
            &[
                "hello".to_string(),
                "--timeout".to_string(),
                "abc".to_string()
            ],
        )
        .unwrap_err()
        .contains("integer"));
        assert!(validate_opencli_command_manifest_args(
            &command,
            &[
                "hello".to_string(),
                "--mode".to_string(),
                "slow".to_string()
            ],
        )
        .unwrap_err()
        .contains("one of"));
    }

    #[test]
    fn opencli_command_manifest_args_validate_web_markdown_fixed_args() {
        let command = opencli_test_command(vec![
            opencli_test_arg("url", "str", false, true),
            opencli_test_arg("stdout", "boolean", false, false),
            opencli_test_arg("download-images", "boolean", false, false),
            opencli_test_arg("wait", "int", false, false),
            opencli_test_arg("wait-for", "str", false, false),
            {
                let mut frames = opencli_test_arg("frames", "str", false, false);
                frames.choices = Some(vec![
                    "same-origin".to_string(),
                    "all-same-origin".to_string(),
                    "none".to_string(),
                ]);
                frames
            },
        ]);
        let request = web_markdown_command_request(WebMarkdownConvertRequest {
            run_id: "web-md-test".to_string(),
            url: "https://example.com/article".to_string(),
            wait: Some(5),
            wait_for: Some("article".to_string()),
            frames: Some(true),
        })
        .unwrap();

        assert!(validate_opencli_command_manifest_args(&command, &request.args).is_ok());
    }

    #[test]
    fn opencli_command_timeout_defaults_and_caps() {
        assert_eq!(opencli_command_timeout(None), OPENCLI_COMMAND_TIMEOUT);
        assert_eq!(
            opencli_command_timeout(Some(
                (MAX_OPENCLI_COMMAND_TIMEOUT.as_millis() as u64) + 60_000
            )),
            MAX_OPENCLI_COMMAND_TIMEOUT
        );
    }

    #[test]
    fn opencli_runtime_environment_removes_unsupported_daemon_port() {
        let mut command = Command::new("node");
        configure_opencli_runtime_environment(&mut command);

        let mut removed_daemon_port = false;
        let mut has_socket_path = false;
        let mut has_app_endpoint = false;
        for (key, value) in command.get_envs() {
            if key == "OPENCLI_DAEMON_PORT" {
                assert!(value.is_none());
                removed_daemon_port = true;
            }
            if key == "BROWSERBRIDGE_SOCKET_PATH" {
                assert!(value.is_some());
                has_socket_path = true;
            }
            if key == "BROWSERBRIDGE_APP_ENDPOINT" {
                assert!(value.is_some());
                has_app_endpoint = true;
            }
        }

        assert!(removed_daemon_port);
        assert!(has_socket_path);
        assert!(has_app_endpoint);
    }

    #[test]
    fn web_markdown_rejects_non_http_urls() {
        let request = WebMarkdownConvertRequest {
            run_id: "web-md-test".to_string(),
            url: "file:///etc/passwd".to_string(),
            wait: None,
            wait_for: None,
            frames: None,
        };
        assert!(validate_web_markdown_request(&request).is_err());
    }

    #[test]
    fn web_markdown_rejects_unsafe_url_bytes() {
        let request = WebMarkdownConvertRequest {
            run_id: "web-md-test".to_string(),
            url: "https://example.com/a b".to_string(),
            wait: None,
            wait_for: None,
            frames: None,
        };
        assert!(validate_web_markdown_request(&request).is_err());
    }

    #[test]
    fn web_markdown_request_builds_fixed_web_read_argv() {
        let request = WebMarkdownConvertRequest {
            run_id: "web-md-test".to_string(),
            url: "https://example.com/article".to_string(),
            wait: Some(5),
            wait_for: Some("article".to_string()),
            frames: Some(true),
        };
        let command = web_markdown_command_request(request).unwrap();
        assert_eq!(command.site, "web");
        assert_eq!(command.command, "read");
        assert_eq!(command.run_id, "web-md-test");
        assert_eq!(
            command.args,
            vec![
                "--url",
                "https://example.com/article",
                "--stdout",
                "true",
                "--download-images",
                "false",
                "--wait",
                "5",
                "--wait-for",
                "article",
                "--frames",
                "all-same-origin",
            ]
        );
        assert_eq!(command.timeout_ms, None);
    }

    #[test]
    fn normalize_twitter_handle_accepts_handles_and_profile_urls() {
        assert_eq!(normalize_twitter_handle("@OpenAI").unwrap(), "openai");
        assert_eq!(
            normalize_twitter_handle("https://x.com/OpenAI/status/123").unwrap(),
            "openai"
        );
        assert_eq!(
            normalize_twitter_handle("https://twitter.com/openai/").unwrap(),
            "openai"
        );
        assert!(normalize_twitter_handle("https://example.com/openai").is_err());
        assert!(normalize_twitter_handle("@bad-handle").is_err());
    }

    #[test]
    fn account_archive_fts_query_tokenizes_for_prefix_search() {
        assert_eq!(account_archive_fts_query(None), None);
        assert_eq!(account_archive_fts_query(Some("  ")), None);
        assert_eq!(
            account_archive_fts_query(Some("agent browser-runtime, v2")),
            Some("\"agent\"* AND \"browser-runtime\"* AND \"v2\"*".to_string())
        );
    }

    #[test]
    fn account_archive_sync_limit_allows_paginated_backfills() {
        assert_eq!(
            account_archive_sync_limit(None).unwrap(),
            ACCOUNT_ARCHIVE_SYNC_DEFAULT_LIMIT
        );
        assert_eq!(account_archive_sync_limit(Some(250)).unwrap(), 250);
        assert_eq!(
            account_archive_sync_limit(Some(ACCOUNT_ARCHIVE_SYNC_MAX_LIMIT)).unwrap(),
            ACCOUNT_ARCHIVE_SYNC_MAX_LIMIT
        );
        assert!(account_archive_sync_limit(Some(0)).is_err());
        assert!(account_archive_sync_limit(Some(ACCOUNT_ARCHIVE_SYNC_MAX_LIMIT + 1)).is_err());
    }

    #[test]
    fn account_archive_sync_timeout_scales_with_pages() {
        let one_page = account_archive_sync_timeout_ms(100);
        let three_pages = account_archive_sync_timeout_ms(250);
        let max_pages = account_archive_sync_timeout_ms(ACCOUNT_ARCHIVE_SYNC_MAX_LIMIT);

        assert_eq!(one_page, ACCOUNT_ARCHIVE_SYNC_BASE_TIMEOUT_MS);
        assert!(three_pages > one_page);
        assert!(max_pages > three_pages);
        assert!(max_pages <= ACCOUNT_ARCHIVE_SYNC_MAX_TIMEOUT_MS);
    }

    #[test]
    fn account_archive_list_includes_display_name() {
        let conn = Connection::open_in_memory().unwrap();
        account_archive_migrate_db(&conn).unwrap();
        account_archive_upsert_account(&conn, "twitter", "openai", Some("OpenAI")).unwrap();

        let accounts = account_archive_list_accounts(&conn).unwrap();

        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0].handle, "openai");
        assert_eq!(accounts[0].display_name, "OpenAI");
    }

    #[test]
    fn parse_twitter_tweets_stdout_accepts_arrays_and_cli_preamble() {
        let rows = parse_twitter_tweets_stdout(
            r#"
Extension update available
[
  {
    "id": "123",
    "author": "OpenAI",
    "created_at": "2026-06-27T00:00:00.000Z",
    "text": "hello archive",
    "likes": 5,
    "retweets": 2,
    "replies": 1,
    "views": 100,
    "has_media": true,
    "media_urls": ["https://pbs.twimg.com/media/a.jpg"],
    "quoted_tweet": {"id":"99"}
  }
]
"#,
        )
        .unwrap();

        assert_eq!(rows.len(), 1);
        assert_eq!(json_scalar_to_string(&rows[0].id), "123");
        assert_eq!(rows[0].author, "OpenAI");
        assert_eq!(rows[0].text, "hello archive");
        assert!(rows[0].has_media);
        assert_eq!(
            json_string_list(&rows[0].media_urls),
            vec!["https://pbs.twimg.com/media/a.jpg"]
        );
    }

    #[test]
    fn parse_twitter_tweets_json_rejects_malformed_raw_payload() {
        let error = parse_twitter_tweets_json_value("log line\n[{bad json]").unwrap_err();
        assert!(error.contains("Failed to parse twitter tweets JSON"));
    }

    #[test]
    fn parse_twitter_tweets_stdout_accepts_wrapped_rows() {
        let rows = parse_twitter_tweets_stdout(
            r#"{"rows":[{"id":456,"author":"openai","text":"wrapped"}]}"#,
        )
        .unwrap();

        assert_eq!(rows.len(), 1);
        assert_eq!(json_scalar_to_string(&rows[0].id), "456");
        assert_eq!(rows[0].author, "openai");
        assert_eq!(rows[0].text, "wrapped");
    }

    #[test]
    fn twitter_tweets_raw_rows_preserves_wrapped_original_rows() {
        let value = parse_twitter_tweets_json_value(
            r#"{"rows":[{"id":"1","extra":{"kept":true}},{"id":"2"}]}"#,
        )
        .unwrap();
        let raw_rows = twitter_tweets_raw_rows(&value);

        assert_eq!(raw_rows.len(), 2);
        assert_eq!(raw_rows[0]["extra"]["kept"], true);
    }

    #[test]
    fn twitter_post_sort_key_uses_snowflake_numeric_order() {
        assert!(
            twitter_post_sort_key("1800000000000000000")
                > twitter_post_sort_key("1700000000000000000")
        );
        assert_eq!(twitter_post_sort_key("not-a-number"), 0);
    }

    #[test]
    fn account_archive_query_orders_posts_newest_first_by_post_id() {
        let conn = Connection::open_in_memory().unwrap();
        account_archive_migrate_db(&conn).unwrap();
        let account_id =
            account_archive_upsert_account(&conn, "twitter", "openai", Some("OpenAI")).unwrap();

        let newest = TwitterTweetRow {
            id: serde_json::json!("1800000000000000000"),
            author: "openai".to_string(),
            created_at: "2026-06-27T02:00:00.000Z".to_string(),
            text: "newer".to_string(),
            ..Default::default()
        };
        let older = TwitterTweetRow {
            id: serde_json::json!("1700000000000000000"),
            author: "openai".to_string(),
            created_at: "2026-06-27T01:00:00.000Z".to_string(),
            text: "older".to_string(),
            ..Default::default()
        };

        account_archive_upsert_post(
            &conn,
            account_id,
            "openai",
            &newest,
            &serde_json::to_value(&newest).unwrap(),
        )
        .unwrap();
        account_archive_upsert_post(
            &conn,
            account_id,
            "openai",
            &older,
            &serde_json::to_value(&older).unwrap(),
        )
        .unwrap();

        let posts = account_archive_query_posts(&conn, Some("openai"), None, 20, 0).unwrap();
        assert_eq!(posts.len(), 2);
        assert_eq!(posts[0].id, "1800000000000000000");
        assert_eq!(posts[0].text, "newer");
        assert_eq!(posts[1].id, "1700000000000000000");
        assert_eq!(posts[1].text, "older");
    }

    #[test]
    fn account_archive_delete_removes_account_posts_and_fts() {
        let mut conn = Connection::open_in_memory().unwrap();
        account_archive_migrate_db(&conn).unwrap();
        let account_id =
            account_archive_upsert_account(&conn, "twitter", "openai", Some("OpenAI")).unwrap();
        let post = TwitterTweetRow {
            id: serde_json::json!("1800000000000000001"),
            author: "openai".to_string(),
            created_at: "2026-06-27T02:00:00.000Z".to_string(),
            text: "unique delete token".to_string(),
            ..Default::default()
        };
        account_archive_upsert_post(
            &conn,
            account_id,
            "openai",
            &post,
            &serde_json::to_value(&post).unwrap(),
        )
        .unwrap();

        let deleted = account_archive_delete_in_conn(&mut conn, "twitter", "openai").unwrap();
        assert_eq!(deleted, 1);
        assert!(account_archive_list_accounts(&conn).unwrap().is_empty());
        assert!(
            account_archive_query_posts(&conn, None, Some("\"unique\"*"), 10, 0)
                .unwrap()
                .is_empty()
        );
    }

    #[cfg(unix)]
    #[test]
    fn skill_install_handles_in_home_symlinks_without_aborting() {
        let home = temp_dir("skill-symlink-home");
        let source_root = temp_dir("skill-symlink-src");
        let source = write_test_skill(&source_root, "opencli-usage");

        let agents_root = home.join(".agents/skills");
        let claude_root = home.join(".claude/skills");
        fs::create_dir_all(&agents_root).unwrap();
        fs::create_dir_all(&claude_root).unwrap();

        // Simulate `npx skills add`: canonical skill in .agents/skills, symlink in .claude/skills.
        let agents_skill = agents_root.join("opencli-usage");
        fs::create_dir_all(&agents_skill).unwrap();
        fs::write(agents_skill.join("SKILL.md"), "# usage\n").unwrap();
        fs::write(
            managed_skill_marker_path(&agents_skill),
            managed_skill_marker("opencli-usage"),
        )
        .unwrap();
        std::os::unix::fs::symlink(&agents_skill, claude_root.join("opencli-usage")).unwrap();

        let result = install_opencli_skills_into_targets_with_home(
            &[("opencli-usage".to_string(), source)],
            vec![
                ("Agents".to_string(), agents_root.clone()),
                ("Claude".to_string(), claude_root.clone()),
            ],
            Some(&home),
        );
        assert_eq!(result.status, "installed");
        assert_eq!(result.installed, vec!["Agents:opencli-usage"]);
        assert_eq!(result.skipped, vec!["Claude:opencli-usage (linked)"]);

        let _ = fs::remove_dir_all(&home);
        let _ = fs::remove_dir_all(&source_root);
    }

    #[cfg(unix)]
    #[test]
    fn skill_target_root_allows_symlink_inside_home() {
        let home = temp_dir("skill-home-inner-link");
        let agents = home.join(".agents/skills");
        fs::create_dir_all(&agents).unwrap();
        fs::create_dir_all(home.join(".claude")).unwrap();
        std::os::unix::fs::symlink(&agents, home.join(".claude/skills")).unwrap();

        let resolved =
            ensure_skill_target_root_under_home(&home, Path::new(".claude/skills")).unwrap();
        assert_eq!(resolved, fs::canonicalize(&agents).unwrap());

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn parse_live_catalog_stdout_accepts_wire_envelope_and_origins() {
        let envelope = "[INFO] loading plugins\n{\"ok\":true,\"data\":[{\"site\":\"privateprobe\",\"name\":\"ping\",\"description\":\"Custom\",\"access\":\"read\",\"browser\":false,\"args\":[],\"origin\":\"user\"},{\"site\":\"wttr\",\"name\":\"current\",\"description\":\"Override\",\"access\":\"read\",\"browser\":false,\"args\":[],\"origin\":\"override\"}]}";
        let entries = parse_live_catalog_stdout(envelope).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].site, "privateprobe");
        assert_eq!(entries[0].origin.as_deref(), Some("user"));
        assert_eq!(entries[1].origin.as_deref(), Some("override"));
    }

    #[test]
    fn json_array_extractor_never_panics_on_reversed_brackets_or_preambles() {
        assert!(parse_auth_status_sites("] broken [").is_empty());
        assert!(parse_auth_refresh_rows("] broken [").is_empty());
        let with_preamble_and_trailing_array = "[INFO] probing\n{\"ok\":true,\"data\":[{\"site\":\"github\",\"status\":\"logged_in\"}],\"warnings\":[]}";
        let sites = parse_auth_status_sites(with_preamble_and_trailing_array);
        assert_eq!(sites.len(), 1);
        assert_eq!(sites[0].site, "github");

        let with_trailing_bracket_notice =
            "{\"ok\":true,\"data\":[{\"site\":\"x\",\"status\":\"logged_in\"}]}\nUpdate available [v2.2.0]";
        let sites2 = parse_auth_status_sites(with_trailing_bracket_notice);
        assert_eq!(sites2.len(), 1);
        assert_eq!(sites2[0].site, "x");
    }

    #[test]
    fn semver_prerelease_compares_numeric_identifiers_like_core() {
        assert!(parse_semver("1.8.4-").is_none());
        assert!(parse_semver("1.8.4-beta..1").is_none());
        let beta2 = parse_semver("2.1.0-beta.2").unwrap();
        let beta10 = parse_semver("2.1.0-beta.10").unwrap();
        let stable = parse_semver("2.1.0").unwrap();
        assert_eq!(compare_semver(&beta10, &beta2), std::cmp::Ordering::Greater);
        assert_eq!(compare_semver(&stable, &beta10), std::cmp::Ordering::Greater);
        assert!(!daemon_needs_restart_for_versions(
            true,
            Some("2.1.0-beta.2"),
            Some("2.1.0-beta.10")
        ));
    }

    #[test]
    fn protocol_auth_token_verification_is_fail_closed() {
        assert!(verify_protocol_auth_token(Some("secret"), Some("secret")));
        assert!(!verify_protocol_auth_token(None, Some("secret")));
        assert!(!verify_protocol_auth_token(Some("wrong"), Some("secret")));
        assert!(!verify_protocol_auth_token(Some("secret"), Some("")));
        assert!(!verify_protocol_auth_token(None, None));
        assert!(!verify_protocol_auth_token(Some("secret"), None));
    }

    #[test]
    fn account_archive_open_db_recovers_after_db_file_recreation() {
        let dir = temp_dir("archive-recreate");
        let db_path = dir.join("account-archive.sqlite3");
        {
            let conn = account_archive_open_db_at(&db_path).unwrap();
            let count: i64 = conn
                .query_row("SELECT COUNT(*) FROM archive_accounts", [], |row| row.get(0))
                .unwrap();
            assert_eq!(count, 0);
        }
        // Delete DB file mid-process and reopen: PRAGMA user_version must re-migrate.
        let _ = fs::remove_file(&db_path);
        let _ = fs::remove_file(dir.join("account-archive.sqlite3-wal"));
        let _ = fs::remove_file(dir.join("account-archive.sqlite3-shm"));
        {
            let conn = account_archive_open_db_at(&db_path).unwrap();
            let count: i64 = conn
                .query_row("SELECT COUNT(*) FROM archive_accounts", [], |row| row.get(0))
                .unwrap();
            assert_eq!(count, 0);
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn readonly_archive_snapshots_are_cleaned_up_beyond_retention_cap() {
        let dir = temp_dir("readonly-snapshots");
        for i in 0..7 {
            let p = dir.join(format!("account-archive-snapshot-170000000{i}-1.sqlite3"));
            fs::write(&p, b"sqlite").unwrap();
            let mut perms = fs::metadata(&p).unwrap().permissions();
            perms.set_readonly(true);
            fs::set_permissions(&p, perms).unwrap();
        }
        account_archive_cleanup_snapshots(&dir).unwrap();
        let remaining = fs::read_dir(&dir).unwrap().count();
        assert_eq!(remaining, 5);
        for entry in fs::read_dir(&dir).unwrap().flatten() {
            remove_readonly_file(&entry.path());
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn validate_http_url_rejects_whitespace_control_and_malformed_urls() {
        assert_eq!(
            validate_http_url("https://example.com/a").unwrap(),
            "https://example.com/a"
        );
        assert_eq!(
            validate_http_url("HTTPS://EXAMPLE.COM/A").unwrap(),
            "https://EXAMPLE.COM/A"
        );
        assert!(validate_http_url("https://[::1]:8080/path").is_ok());
        assert!(validate_http_url("javascript:alert(1)").is_err());
        assert!(validate_http_url("https://").is_err());
        assert!(validate_http_url("https:///only-path").is_err());
        assert!(validate_http_url("https://example.com/a b").is_err());
        assert!(validate_http_url("https://example.com/a\"b").is_err());
        assert!(validate_http_url("https://example.com/a\\b").is_err());
        assert!(validate_http_url("https://example.com/a\n").is_err());
    }
}
