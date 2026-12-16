//! Chromium-family browser discovery, preference persistence, and version caching.
//!
//! Supports Google Chrome (Stable/Beta/Canary), Microsoft Edge, Brave, Arc,
//! Chromium, Vivaldi, and optional user-configured custom browser paths on
//! macOS, Windows, and Linux.
//!
//! Key guarantees:
//! - On macOS, queries thread-safe CoreServices LaunchServices
//!   (`LSCopyApplicationURLsForBundleIdentifier`) with explicit `CFRelease`
//!   (zero AppKit `NSWorkspace` main-thread hazards, zero Objective-C
//!   autorelease leaks) and scans `/Applications`, `~/Applications`, and
//!   `/Volumes/*/Applications`.
//! - On Windows, reads `App Paths` in-process via Win32 `RegGetValueW`
//!   (handling `REG_SZ` & `REG_EXPAND_SZ`, zero `reg.exe` subprocesses).
//! - Caches full browser discovery with a 60s TTL (invalidated on explicit
//!   refresh or preference change) so 5s bridge polls never hammer LaunchServices,
//!   network `/Volumes` mounts, or the Windows registry.
//! - Validates `customBrowserPath` before persistence or execution.

use serde::{Deserialize, Serialize};
#[cfg(target_os = "macos")]
use std::collections::HashMap;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
#[cfg(target_os = "macos")]
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
#[cfg(target_os = "macos")]
use std::time::SystemTime;

const BROWSER_DISCOVERY_CACHE_TTL: Duration = Duration::from_secs(60);

static PREFS_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DetectedBrowser {
    pub id: String,
    pub name: String,
    pub path: String,
    pub version: Option<String>,
    pub extensions_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrowserPreferences {
    #[serde(default)]
    pub selected_browser_id: Option<String>,
    #[serde(default)]
    pub custom_browser_path: Option<String>,
    /// `"default"` (OpenCLI defaults: adapters background, interactive foreground)
    /// or `"background"` (keep all CLI browser runs in background without stealing focus).
    #[serde(default = "default_window_mode")]
    pub window_mode: String,
    /// When `true`, injects `OPENCLI_CLOSE_OWNED_TAB=1` so owned automation tabs
    /// are closed automatically after each command finishes.
    #[serde(default)]
    pub close_owned_tab: bool,
}

fn default_window_mode() -> String {
    "default".to_string()
}

impl Default for BrowserPreferences {
    fn default() -> Self {
        Self {
            selected_browser_id: None,
            custom_browser_path: None,
            window_mode: default_window_mode(),
            close_owned_tab: false,
        }
    }
}

pub fn normalize_browser_preferences(mut prefs: BrowserPreferences) -> BrowserPreferences {
    prefs.selected_browser_id = prefs
        .selected_browser_id
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty() && v != "auto");
    prefs.custom_browser_path = prefs
        .custom_browser_path
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    prefs.window_mode = match prefs.window_mode.trim().to_ascii_lowercase().as_str() {
        "background" => "background".to_string(),
        _ => "default".to_string(),
    };
    prefs
}

#[cfg(windows)]
fn normalize_windows_verbatim_path(path: PathBuf) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        let bytes = stripped.as_bytes();
        if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\' {
            return PathBuf::from(stripped);
        }
    }
    path
}

/// Validate a user-supplied custom browser path so arbitrary files, directories,
/// or scripts cannot be persisted and later executed by `open_browser_bridge_target`.
pub fn validate_custom_browser_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Custom browser path cannot be empty.".to_string());
    }
    if trimmed.chars().any(|ch| ch.is_control() || ch == '\0') {
        return Err("Custom browser path contains invalid control characters.".to_string());
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err("Custom browser path must be an absolute path.".to_string());
    }
    if !path.exists() {
        return Err(format!("Custom browser path does not exist: {trimmed}"));
    }

    // Canonicalize BEFORE checking extension / bundle structure so symlinks like
    // `fake.app -> /tmp/not_an_app` or `fake.exe -> script.bat` cannot bypass validation
    // or persist a canonical target that fails re-validation on next discovery.
    let canonical = fs::canonicalize(&path)
        .map_err(|e| format!("Failed to resolve custom browser path {trimmed}: {e}"))?;
    #[cfg(windows)]
    let canonical = normalize_windows_verbatim_path(canonical);

    #[cfg(target_os = "macos")]
    {
        let is_app = canonical
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("app"))
            .unwrap_or(false);
        if !is_app || !canonical.is_dir() || !canonical.join("Contents/Info.plist").is_file() {
            return Err(
                "Custom browser path on macOS must resolve to a valid .app bundle containing Contents/Info.plist."
                    .to_string(),
            );
        }
        return Ok(canonical);
    }

    #[cfg(windows)]
    {
        let is_exe = canonical
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("exe"))
            .unwrap_or(false);
        if !is_exe || !canonical.is_file() {
            return Err(
                "Custom browser path on Windows must resolve to an existing .exe file.".to_string(),
            );
        }
        return Ok(canonical);
    }

    #[cfg(all(not(target_os = "macos"), not(windows)))]
    {
        use std::os::unix::fs::PermissionsExt;
        let meta = fs::metadata(&canonical).map_err(|e| e.to_string())?;
        if !meta.is_file() || (meta.permissions().mode() & 0o111) == 0 {
            return Err(
                "Custom browser path must resolve to an existing executable file.".to_string(),
            );
        }
        Ok(canonical)
    }
}

pub fn read_browser_preferences(path: &Path) -> BrowserPreferences {
    fs::read_to_string(path)
        .ok()
        .and_then(|content| serde_json::from_str::<BrowserPreferences>(&content).ok())
        .map(normalize_browser_preferences)
        .unwrap_or_default()
}

pub fn write_browser_preferences(
    path: &Path,
    prefs: &BrowserPreferences,
) -> Result<BrowserPreferences, String> {
    let mut normalized = normalize_browser_preferences(prefs.clone());
    if let Some(ref custom) = normalized.custom_browser_path {
        let validated = validate_custom_browser_path(custom)?;
        normalized.custom_browser_path = Some(validated.to_string_lossy().to_string());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let payload = serde_json::to_vec_pretty(&normalized).map_err(|e| e.to_string())?;
    let seq = PREFS_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("browser-preferences.json");
    let tmp = path.with_file_name(format!(".{file_name}.{}.{seq}.tmp", std::process::id()));
    fs::write(&tmp, payload).map_err(|e| e.to_string())?;
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(err.to_string());
    }
    invalidate_browser_discovery_cache();
    Ok(normalized)
}

#[derive(Debug, Clone, Copy)]
struct BrowserDescriptor {
    id: &'static str,
    name: &'static str,
    extensions_url: &'static str,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    macos_bundle_id: &'static str,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    macos_app_name: &'static str,
    #[cfg_attr(not(windows), allow(dead_code))]
    windows_rel_paths: &'static [&'static str],
    /// Unique Windows `App Paths` registry exe name (None when shared with
    /// Chrome Stable so Beta/Canary/Chromium don't duplicate or misattribute).
    #[cfg_attr(not(windows), allow(dead_code))]
    windows_app_paths_exe: Option<&'static str>,
}

const SUPPORTED_BROWSERS: &[BrowserDescriptor] = &[
    BrowserDescriptor {
        id: "chrome",
        name: "Google Chrome",
        extensions_url: "chrome://extensions",
        macos_bundle_id: "com.google.Chrome",
        macos_app_name: "Google Chrome.app",
        windows_rel_paths: &["Google/Chrome/Application/chrome.exe"],
        windows_app_paths_exe: Some("chrome.exe"),
    },
    BrowserDescriptor {
        id: "edge",
        name: "Microsoft Edge",
        extensions_url: "edge://extensions",
        macos_bundle_id: "com.microsoft.edgemac",
        macos_app_name: "Microsoft Edge.app",
        windows_rel_paths: &["Microsoft/Edge/Application/msedge.exe"],
        windows_app_paths_exe: Some("msedge.exe"),
    },
    BrowserDescriptor {
        id: "brave",
        name: "Brave",
        extensions_url: "brave://extensions",
        macos_bundle_id: "com.brave.Browser",
        macos_app_name: "Brave Browser.app",
        windows_rel_paths: &["BraveSoftware/Brave-Browser/Application/brave.exe"],
        windows_app_paths_exe: Some("brave.exe"),
    },
    BrowserDescriptor {
        id: "arc",
        name: "Arc",
        extensions_url: "chrome://extensions",
        macos_bundle_id: "company.thebrowser.Browser",
        macos_app_name: "Arc.app",
        windows_rel_paths: &[],
        windows_app_paths_exe: None,
    },
    BrowserDescriptor {
        id: "chromium",
        name: "Chromium",
        extensions_url: "chrome://extensions",
        macos_bundle_id: "org.chromium.Chromium",
        macos_app_name: "Chromium.app",
        windows_rel_paths: &["Chromium/Application/chrome.exe"],
        windows_app_paths_exe: None,
    },
    BrowserDescriptor {
        id: "vivaldi",
        name: "Vivaldi",
        extensions_url: "vivaldi://extensions",
        macos_bundle_id: "com.vivaldi.Vivaldi",
        macos_app_name: "Vivaldi.app",
        windows_rel_paths: &["Vivaldi/Application/vivaldi.exe"],
        windows_app_paths_exe: Some("vivaldi.exe"),
    },
    BrowserDescriptor {
        id: "chrome-beta",
        name: "Google Chrome Beta",
        extensions_url: "chrome://extensions",
        macos_bundle_id: "com.google.Chrome.beta",
        macos_app_name: "Google Chrome Beta.app",
        windows_rel_paths: &["Google/Chrome Beta/Application/chrome.exe"],
        windows_app_paths_exe: None,
    },
    BrowserDescriptor {
        id: "chrome-canary",
        name: "Google Chrome Canary",
        extensions_url: "chrome://extensions",
        macos_bundle_id: "com.google.Chrome.canary",
        macos_app_name: "Google Chrome Canary.app",
        windows_rel_paths: &["Google/Chrome SxS/Application/chrome.exe"],
        windows_app_paths_exe: None,
    },
];

#[cfg(target_os = "macos")]
static VERSION_CACHE: OnceLock<Mutex<HashMap<PathBuf, (Option<SystemTime>, Option<String>)>>> =
    OnceLock::new();

#[cfg(target_os = "macos")]
fn version_cache() -> &'static Mutex<HashMap<PathBuf, (Option<SystemTime>, Option<String>)>> {
    VERSION_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BrowserDiscoveryCacheKey {
    home: Option<PathBuf>,
    env_browser: Option<String>,
    env_chrome: Option<String>,
    custom_browser_path: Option<String>,
}

struct BrowserDiscoveryCacheEntry {
    key: BrowserDiscoveryCacheKey,
    checked_at: Instant,
    browsers: Vec<DetectedBrowser>,
}

static BROWSER_DISCOVERY_CACHE: OnceLock<Mutex<Option<BrowserDiscoveryCacheEntry>>> =
    OnceLock::new();

fn browser_discovery_cache() -> &'static Mutex<Option<BrowserDiscoveryCacheEntry>> {
    BROWSER_DISCOVERY_CACHE.get_or_init(|| Mutex::new(None))
}

pub fn invalidate_browser_discovery_cache() {
    if let Ok(mut cache) = browser_discovery_cache().lock() {
        *cache = None;
    }
}

/// Extract `<key>CFBundleShortVersionString</key><string>...</string>` from an XML plist
/// without spawning `/usr/libexec/PlistBuddy`.
#[cfg(any(target_os = "macos", test))]
pub fn parse_xml_plist_short_version(content: &str) -> Option<String> {
    const KEY_TAG: &str = "<key>CFBundleShortVersionString</key>";
    let start = content.find(KEY_TAG)?;
    let tail = &content[start + KEY_TAG.len()..];
    let str_start = tail.find("<string>")?;
    let after_open = &tail[str_start + "<string>".len()..];
    let str_end = after_open.find("</string>")?;
    let version = after_open[..str_end].trim();
    if version.is_empty() {
        None
    } else {
        Some(version.to_string())
    }
}

#[cfg(windows)]
fn version_dir_key(name: &str) -> Option<Vec<u32>> {
    let parts = name
        .split('.')
        .map(str::parse::<u32>)
        .collect::<Result<Vec<_>, _>>()
        .ok()?;
    if parts.len() >= 2 {
        Some(parts)
    } else {
        None
    }
}

#[cfg(windows)]
fn compare_version_key(a: &[u32], b: &[u32]) -> std::cmp::Ordering {
    for index in 0..a.len().max(b.len()) {
        let ord = a.get(index).unwrap_or(&0).cmp(b.get(index).unwrap_or(&0));
        if !ord.is_eq() {
            return ord;
        }
    }
    std::cmp::Ordering::Equal
}

pub fn read_browser_version(app_path: &Path) -> Option<String> {
    #[cfg(windows)]
    {
        let app_dir = app_path.parent()?;
        return fs::read_dir(app_dir)
            .ok()?
            .filter_map(Result::ok)
            .filter_map(|entry| {
                if !entry.file_type().ok()?.is_dir() {
                    return None;
                }
                let name = entry.file_name().to_string_lossy().to_string();
                let key = version_dir_key(&name)?;
                Some((key, name))
            })
            .max_by(|(left, _), (right, _)| compare_version_key(left, right))
            .map(|(_, version)| version);
    }

    #[cfg(target_os = "macos")]
    {
        let info = app_path.join("Contents/Info.plist");
        let mtime = fs::metadata(&info).and_then(|m| m.modified()).ok();
        if let Ok(cache) = version_cache().lock() {
            if let Some((cached_mtime, cached_version)) = cache.get(&info) {
                if *cached_mtime == mtime {
                    return cached_version.clone();
                }
            }
        }

        let version = match fs::read_to_string(&info) {
            Ok(xml) => parse_xml_plist_short_version(&xml),
            Err(_) => {
                // Binary plist fallback — cached by (path, mtime) so it runs at most once.
                if info.is_file() {
                    Command::new("/usr/libexec/PlistBuddy")
                        .args(["-c", "Print:CFBundleShortVersionString"])
                        .arg(&info)
                        .output()
                        .ok()
                        .filter(|o| o.status.success())
                        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                        .filter(|v| !v.is_empty())
                } else {
                    None
                }
            }
        };

        if let Ok(mut cache) = version_cache().lock() {
            cache.insert(info, (mtime, version.clone()));
        }
        version
    }

    #[cfg(all(not(target_os = "macos"), not(windows)))]
    {
        let _ = app_path;
        None
    }
}

/// Thread-safe, zero-autorelease-leak macOS LaunchServices bundle lookup via
/// CoreServices + CoreFoundation C APIs (safe to call from background threads).
#[cfg(target_os = "macos")]
fn macos_registered_app_url(bundle_id: &str) -> Option<PathBuf> {
    use core::ffi::c_void;

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithBytes(
            alloc: *const c_void,
            bytes: *const u8,
            num_bytes: isize,
            encoding: u32,
            is_external_representation: u8,
        ) -> *const c_void;
        fn CFArrayGetCount(the_array: *const c_void) -> isize;
        fn CFArrayGetValueAtIndex(the_array: *const c_void, idx: isize) -> *const c_void;
        fn CFURLGetFileSystemRepresentation(
            url: *const c_void,
            resolve_against_base: u8,
            buffer: *mut u8,
            max_buf_len: isize,
        ) -> u8;
        fn CFRelease(cf: *const c_void);
    }

    #[link(name = "CoreServices", kind = "framework")]
    extern "C" {
        fn LSCopyApplicationURLsForBundleIdentifier(
            in_bundle_identifier: *const c_void,
            out_error: *mut *const c_void,
        ) -> *const c_void;
    }

    let bytes = bundle_id.as_bytes();
    unsafe {
        let cf_id = CFStringCreateWithBytes(
            core::ptr::null(),
            bytes.as_ptr(),
            bytes.len() as isize,
            K_CF_STRING_ENCODING_UTF8,
            0,
        );
        if cf_id.is_null() {
            return None;
        }
        let mut cf_err: *const c_void = core::ptr::null();
        let urls = LSCopyApplicationURLsForBundleIdentifier(cf_id, &mut cf_err);
        CFRelease(cf_id);
        if !cf_err.is_null() {
            CFRelease(cf_err);
        }
        if urls.is_null() {
            return None;
        }

        let mut found: Option<PathBuf> = None;
        let count = CFArrayGetCount(urls);
        let mut buf = [0u8; 4096];
        for idx in 0..count {
            let cf_url = CFArrayGetValueAtIndex(urls, idx);
            if cf_url.is_null() {
                continue;
            }
            if CFURLGetFileSystemRepresentation(cf_url, 1, buf.as_mut_ptr(), buf.len() as isize)
                != 0
            {
                let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
                if let Ok(path_str) = std::str::from_utf8(&buf[..end]) {
                    let candidate = PathBuf::from(path_str);
                    if candidate.exists() {
                        found = Some(candidate);
                        break;
                    }
                }
            }
        }
        CFRelease(urls);
        found
    }
}

#[cfg(target_os = "macos")]
fn macos_volume_application_dirs() -> Vec<PathBuf> {
    let volumes = Path::new("/Volumes");
    let Ok(entries) = fs::read_dir(volumes) else {
        return Vec::new();
    };
    let mut dirs = Vec::new();
    for entry in entries.flatten() {
        let apps = entry.path().join("Applications");
        if apps.is_dir() {
            dirs.push(apps);
        }
    }
    dirs.sort();
    dirs
}

#[cfg(target_os = "macos")]
pub fn macos_browser_candidates_for(
    bundle_id: &str,
    app_name: &str,
    mut registered_app: impl FnMut(&str) -> Option<PathBuf>,
    home: Option<&Path>,
    volume_app_dirs: &[PathBuf],
) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(path) = registered_app(bundle_id) {
        candidates.push(path);
    }
    candidates.push(PathBuf::from("/Applications").join(app_name));
    if let Some(home) = home {
        candidates.push(home.join("Applications").join(app_name));
    }
    for dir in volume_app_dirs {
        candidates.push(dir.join(app_name));
    }
    candidates
}

/// In-process Windows `App Paths` registry lookup via Win32 `RegGetValueW`
/// (zero `reg.exe` subprocess spawns; expands `REG_EXPAND_SZ` automatically).
#[cfg(windows)]
fn windows_app_path_from_registry(exe_name: &str) -> Option<PathBuf> {
    use core::ffi::c_void;

    const HKEY_CURRENT_USER: isize = 0x8000_0001u32 as i32 as isize;
    const HKEY_LOCAL_MACHINE: isize = 0x8000_0002u32 as i32 as isize;
    // Passing RRF_RT_REG_SZ without RRF_NOEXPAND accepts both REG_SZ and
    // REG_EXPAND_SZ (expanding environment variables automatically).
    const RRF_RT_REG_SZ: u32 = 0x0000_0002;
    const ERROR_SUCCESS: i32 = 0;

    #[link(name = "advapi32")]
    extern "system" {
        fn RegGetValueW(
            hkey: isize,
            lp_sub_key: *const u16,
            lp_value: *const u16,
            dw_flags: u32,
            pdw_type: *mut u32,
            pv_data: *mut c_void,
            pcb_data: *mut u32,
        ) -> i32;
    }

    let sub_key: Vec<u16> = format!(
        r"Software\Microsoft\Windows\CurrentVersion\App Paths\{exe_name}"
    )
    .encode_utf16()
    .chain(std::iter::once(0))
    .collect();

    for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        let mut size_bytes: u32 = 0;
        let query_len = unsafe {
            RegGetValueW(
                hive,
                sub_key.as_ptr(),
                core::ptr::null(),
                RRF_RT_REG_SZ,
                core::ptr::null_mut(),
                core::ptr::null_mut(),
                &mut size_bytes,
            )
        };
        if query_len != ERROR_SUCCESS || size_bytes < 2 || size_bytes > 65_536 {
            continue;
        }
        let mut wide = vec![0u16; (size_bytes as usize).div_ceil(2)];
        let status = unsafe {
            RegGetValueW(
                hive,
                sub_key.as_ptr(),
                core::ptr::null(),
                RRF_RT_REG_SZ,
                core::ptr::null_mut(),
                wide.as_mut_ptr() as *mut c_void,
                &mut size_bytes,
            )
        };
        if status != ERROR_SUCCESS {
            continue;
        }
        let end = wide.iter().position(|&c| c == 0).unwrap_or(wide.len());
        let raw = String::from_utf16_lossy(&wide[..end]);
        let trimmed = raw.trim().trim_matches('"');
        if !trimmed.is_empty() {
            let path = PathBuf::from(trimmed);
            if path.is_file() {
                return Some(path);
            }
        }
    }
    None
}

fn infer_extensions_url(path: &Path) -> &'static str {
    let lower = path.to_string_lossy().to_ascii_lowercase();
    if lower.contains("edge") {
        "edge://extensions"
    } else if lower.contains("brave") {
        "brave://extensions"
    } else if lower.contains("vivaldi") {
        "vivaldi://extensions"
    } else {
        "chrome://extensions"
    }
}

fn infer_custom_browser_name(path: &Path) -> String {
    path.file_stem()
        .and_then(|s| s.to_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Custom Browser".to_string())
}

fn non_empty_env_var(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn discovery_cache_key(prefs: &BrowserPreferences, home: Option<&Path>) -> BrowserDiscoveryCacheKey {
    BrowserDiscoveryCacheKey {
        home: home.map(Path::to_path_buf),
        env_browser: non_empty_env_var("OPENCLI_BROWSER_PATH"),
        env_chrome: non_empty_env_var("OPENCLI_CHROME_PATH"),
        custom_browser_path: prefs.custom_browser_path.clone(),
    }
}

/// Cached wrapper around `detect_supported_browsers` with a 60s TTL so
/// 5-second background bridge polls do not repeatedly query LaunchServices,
/// network `/Volumes` mounts, or the Windows registry.
pub fn detect_supported_browsers_cached(
    prefs: &BrowserPreferences,
    home: Option<&Path>,
    force_refresh: bool,
) -> Vec<DetectedBrowser> {
    let key = discovery_cache_key(prefs, home);
    if !force_refresh {
        if let Ok(cache) = browser_discovery_cache().lock() {
            if let Some(entry) = cache.as_ref() {
                if entry.key == key && entry.checked_at.elapsed() < BROWSER_DISCOVERY_CACHE_TTL {
                    return entry.browsers.clone();
                }
            }
        }
    }
    let browsers = detect_supported_browsers(prefs, home);
    if let Ok(mut cache) = browser_discovery_cache().lock() {
        *cache = Some(BrowserDiscoveryCacheEntry {
            key,
            checked_at: Instant::now(),
            browsers: browsers.clone(),
        });
    }
    browsers
}

/// Detect all supported Chromium-family browsers installed on the system,
/// plus any valid custom browser configured via env (`OPENCLI_BROWSER_PATH` /
/// `OPENCLI_CHROME_PATH`) or persisted `BrowserPreferences`.
pub fn detect_supported_browsers(
    prefs: &BrowserPreferences,
    home: Option<&Path>,
) -> Vec<DetectedBrowser> {
    let mut detected = Vec::new();
    let mut seen_paths = HashSet::new();

    // 1. Custom browser override (env or persisted preference), strictly validated.
    let custom_raw = non_empty_env_var("OPENCLI_BROWSER_PATH")
        .or_else(|| non_empty_env_var("OPENCLI_CHROME_PATH"))
        .or_else(|| prefs.custom_browser_path.clone());
    if let Some(raw) = custom_raw {
        if let Ok(validated) = validate_custom_browser_path(&raw) {
            seen_paths.insert(validated.clone());
            detected.push(DetectedBrowser {
                id: "custom".to_string(),
                name: infer_custom_browser_name(&validated),
                path: validated.to_string_lossy().to_string(),
                version: read_browser_version(&validated),
                extensions_url: infer_extensions_url(&validated).to_string(),
            });
        }
    }

    #[cfg(target_os = "macos")]
    let volume_app_dirs = macos_volume_application_dirs();

    #[cfg(windows)]
    let windows_bases: Vec<PathBuf> = [
        std::env::var_os("PROGRAMFILES").map(PathBuf::from),
        std::env::var_os("PROGRAMFILES(X86)").map(PathBuf::from),
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from),
    ]
    .into_iter()
    .flatten()
    .collect();

    for desc in SUPPORTED_BROWSERS {
        let found: Option<PathBuf> = {
            #[cfg(target_os = "macos")]
            {
                let candidates = macos_browser_candidates_for(
                    desc.macos_bundle_id,
                    desc.macos_app_name,
                    macos_registered_app_url,
                    home,
                    &volume_app_dirs,
                );
                candidates.into_iter().find(|p| p.exists())
            }

            #[cfg(windows)]
            {
                let _ = home;
                let mut found_win = None;
                for base in &windows_bases {
                    for rel in desc.windows_rel_paths {
                        let candidate = base.join(rel);
                        if candidate.is_file() {
                            found_win = Some(candidate);
                            break;
                        }
                    }
                    if found_win.is_some() {
                        break;
                    }
                }
                if found_win.is_none() {
                    if let Some(exe_name) = desc.windows_app_paths_exe {
                        found_win = windows_app_path_from_registry(exe_name);
                    }
                }
                found_win
            }

            #[cfg(all(not(target_os = "macos"), not(windows)))]
            {
                let _ = home;
                let linux_bins: &[&str] = match desc.id {
                    "chrome" => &["google-chrome", "google-chrome-stable"],
                    "edge" => &["microsoft-edge", "microsoft-edge-stable"],
                    "brave" => &["brave-browser", "brave"],
                    "chromium" => &["chromium", "chromium-browser"],
                    "vivaldi" => &["vivaldi", "vivaldi-stable"],
                    _ => &[],
                };
                linux_bins
                    .iter()
                    .find_map(|bin| crate::path_lookup::find_in_path_first(bin).map(PathBuf::from))
            }
        };

        if let Some(path) = found {
            let canonical = fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
            if seen_paths.insert(canonical) {
                detected.push(DetectedBrowser {
                    id: desc.id.to_string(),
                    name: desc.name.to_string(),
                    path: path.to_string_lossy().to_string(),
                    version: read_browser_version(&path),
                    extensions_url: desc.extensions_url.to_string(),
                });
            }
        }
    }

    detected
}

/// Select the active browser from the detected list according to user preference.
pub fn select_active_browser<'a>(
    detected: &'a [DetectedBrowser],
    selected_id: Option<&str>,
) -> Option<&'a DetectedBrowser> {
    if let Some(id) = selected_id {
        if let Some(found) = detected.iter().find(|browser| browser.id == id) {
            return Some(found);
        }
    }
    detected.first()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "opencli-browsers-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn parses_xml_info_plist_version_in_process() {
        let plist = r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.microsoft.edgemac</string>
  <key>CFBundleShortVersionString</key>
  <string>150.0.4078.83</string>
</dict></plist>"#;
        assert_eq!(
            parse_xml_plist_short_version(plist).as_deref(),
            Some("150.0.4078.83")
        );
    }

    #[test]
    fn selects_preferred_browser_like_edge_when_available() {
        let detected = vec![
            DetectedBrowser {
                id: "chrome".to_string(),
                name: "Google Chrome".to_string(),
                path: "/Applications/Google Chrome.app".to_string(),
                version: Some("155.0.0.0".to_string()),
                extensions_url: "chrome://extensions".to_string(),
            },
            DetectedBrowser {
                id: "edge".to_string(),
                name: "Microsoft Edge".to_string(),
                path: "/Applications/Microsoft Edge.app".to_string(),
                version: Some("150.0.4078.83".to_string()),
                extensions_url: "edge://extensions".to_string(),
            },
        ];
        let active = select_active_browser(&detected, Some("edge")).unwrap();
        assert_eq!(active.id, "edge");
        assert_eq!(active.extensions_url, "edge://extensions");

        let fallback = select_active_browser(&detected, Some("brave")).unwrap();
        assert_eq!(fallback.id, "chrome");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_candidates_include_launchservices_home_and_volumes() {
        let root = make_temp_dir("macos-relocated");
        let external_app = root.join("Volumes/Pluto/Applications/Google Chrome.app");
        let home = root.join("home");
        let vol_apps = root.join("Volumes/Pluto/Applications");
        fs::create_dir_all(external_app.join("Contents")).unwrap();
        fs::write(
            external_app.join("Contents/Info.plist"),
            r#"<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>155.0.8059.40</string></dict></plist>"#,
        )
        .unwrap();

        let candidates = macos_browser_candidates_for(
            "com.google.Chrome",
            "Google Chrome.app",
            |id| (id == "com.google.Chrome").then(|| external_app.clone()),
            Some(&home),
            &[vol_apps],
        );
        assert_eq!(candidates[0], external_app);
        assert!(candidates.contains(&home.join("Applications/Google Chrome.app")));
        assert_eq!(
            read_browser_version(&external_app).as_deref(),
            Some("155.0.8059.40")
        );
        // CoreServices LaunchServices call succeeds cleanly on a background-safe path.
        let safari = macos_registered_app_url("com.apple.Safari");
        if let Some(p) = safari {
            assert_eq!(p.extension().and_then(|e| e.to_str()), Some("app"));
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn validates_custom_browser_path_strictly() {
        let root = make_temp_dir("validate-custom");
        // Reject relative, missing, and non-browser script files.
        assert!(validate_custom_browser_path("relative/path").is_err());
        assert!(validate_custom_browser_path(&root.join("missing").to_string_lossy()).is_err());
        let script = root.join("evil.sh");
        fs::write(&script, "#!/bin/sh\necho hi\n").unwrap();
        assert!(validate_custom_browser_path(&script.to_string_lossy()).is_err());

        #[cfg(target_os = "macos")]
        {
            let bad_app = root.join("Empty.app");
            fs::create_dir_all(&bad_app).unwrap();
            assert!(validate_custom_browser_path(&bad_app.to_string_lossy()).is_err());

            let good_app = root.join("CustomChrome.app");
            fs::create_dir_all(good_app.join("Contents")).unwrap();
            fs::write(good_app.join("Contents/Info.plist"), "<plist/>").unwrap();
            assert!(validate_custom_browser_path(&good_app.to_string_lossy()).is_ok());
        }

        #[cfg(windows)]
        {
            let good_exe = root.join("chrome.exe");
            fs::write(&good_exe, b"MZ").unwrap();
            assert!(validate_custom_browser_path(&good_exe.to_string_lossy()).is_ok());
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn preferences_round_trip_and_normalize() {
        let root = make_temp_dir("prefs");
        let path = root.join("browser-preferences.json");
        let written = write_browser_preferences(
            &path,
            &BrowserPreferences {
                selected_browser_id: Some(" edge ".to_string()),
                custom_browser_path: Some("   ".to_string()),
                window_mode: "BACKGROUND".to_string(),
                close_owned_tab: true,
            },
        )
        .unwrap();
        assert_eq!(written.selected_browser_id.as_deref(), Some("edge"));
        assert_eq!(written.custom_browser_path, None);
        assert_eq!(written.window_mode, "background");
        assert!(written.close_owned_tab);

        let loaded = read_browser_preferences(&path);
        assert_eq!(loaded, written);
        let _ = fs::remove_dir_all(&root);
    }
}
