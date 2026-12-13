//! Chromium-family browser discovery, preference persistence, and version caching.
//!
//! Supports Google Chrome (Stable/Beta/Canary), Microsoft Edge, Brave, Arc,
//! Chromium, Vivaldi, and optional user-configured custom browser paths on
//! both macOS and Windows.
//!
//! Key guarantees:
//! - On macOS, resolves registered bundle URLs through LaunchServices
//!   (`NSWorkspace`) AND scans `/Applications`, `~/Applications`, and mounted
//!   `/Volumes/*/Applications`, so browsers installed on external volumes are
//!   discovered reliably.
//! - Parses XML `Contents/Info.plist` in-process and caches versions by
//!   `(path, mtime)` instead of spawning `/usr/libexec/PlistBuddy` every 5s.
//! - Persists user preferences (`selectedBrowserId`, `customBrowserPath`,
//!   `windowMode`, `closeOwnedTab`) under the app support directory.

use serde::{Deserialize, Serialize};
#[cfg(not(windows))]
use std::collections::HashMap;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
#[cfg(not(windows))]
use std::sync::{Mutex, OnceLock};
#[cfg(not(windows))]
use std::time::SystemTime;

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
    let normalized = normalize_browser_preferences(prefs.clone());
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let payload = serde_json::to_vec_pretty(&normalized).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, payload).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())?;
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
    #[cfg_attr(not(windows), allow(dead_code))]
    windows_exe_name: &'static str,
}

const SUPPORTED_BROWSERS: &[BrowserDescriptor] = &[
    BrowserDescriptor {
        id: "chrome",
        name: "Google Chrome",
        extensions_url: "chrome://extensions",
        macos_bundle_id: "com.google.Chrome",
        macos_app_name: "Google Chrome.app",
        windows_rel_paths: &["Google/Chrome/Application/chrome.exe"],
        windows_exe_name: "chrome.exe",
    },
    BrowserDescriptor {
        id: "edge",
        name: "Microsoft Edge",
        extensions_url: "edge://extensions",
        macos_bundle_id: "com.microsoft.edgemac",
        macos_app_name: "Microsoft Edge.app",
        windows_rel_paths: &["Microsoft/Edge/Application/msedge.exe"],
        windows_exe_name: "msedge.exe",
    },
    BrowserDescriptor {
        id: "brave",
        name: "Brave",
        extensions_url: "brave://extensions",
        macos_bundle_id: "com.brave.Browser",
        macos_app_name: "Brave Browser.app",
        windows_rel_paths: &["BraveSoftware/Brave-Browser/Application/brave.exe"],
        windows_exe_name: "brave.exe",
    },
    BrowserDescriptor {
        id: "arc",
        name: "Arc",
        extensions_url: "chrome://extensions",
        macos_bundle_id: "company.thebrowser.Browser",
        macos_app_name: "Arc.app",
        windows_rel_paths: &["Arc/Application/Arc.exe"],
        windows_exe_name: "Arc.exe",
    },
    BrowserDescriptor {
        id: "chromium",
        name: "Chromium",
        extensions_url: "chrome://extensions",
        macos_bundle_id: "org.chromium.Chromium",
        macos_app_name: "Chromium.app",
        windows_rel_paths: &["Chromium/Application/chrome.exe"],
        windows_exe_name: "chrome.exe",
    },
    BrowserDescriptor {
        id: "vivaldi",
        name: "Vivaldi",
        extensions_url: "vivaldi://extensions",
        macos_bundle_id: "com.vivaldi.Vivaldi",
        macos_app_name: "Vivaldi.app",
        windows_rel_paths: &["Vivaldi/Application/vivaldi.exe"],
        windows_exe_name: "vivaldi.exe",
    },
    BrowserDescriptor {
        id: "chrome-beta",
        name: "Google Chrome Beta",
        extensions_url: "chrome://extensions",
        macos_bundle_id: "com.google.Chrome.beta",
        macos_app_name: "Google Chrome Beta.app",
        windows_rel_paths: &["Google/Chrome Beta/Application/chrome.exe"],
        windows_exe_name: "chrome.exe",
    },
    BrowserDescriptor {
        id: "chrome-canary",
        name: "Google Chrome Canary",
        extensions_url: "chrome://extensions",
        macos_bundle_id: "com.google.Chrome.canary",
        macos_app_name: "Google Chrome Canary.app",
        windows_rel_paths: &["Google/Chrome SxS/Application/chrome.exe"],
        windows_exe_name: "chrome.exe",
    },
];

#[cfg(not(windows))]
static VERSION_CACHE: OnceLock<Mutex<HashMap<PathBuf, (Option<SystemTime>, Option<String>)>>> =
    OnceLock::new();

#[cfg(not(windows))]
fn version_cache() -> &'static Mutex<HashMap<PathBuf, (Option<SystemTime>, Option<String>)>> {
    VERSION_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Extract `<key>CFBundleShortVersionString</key><string>...</string>` from an XML plist
/// without spawning `/usr/libexec/PlistBuddy`.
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

    #[cfg(not(windows))]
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
}

#[cfg(target_os = "macos")]
fn macos_registered_app_url(bundle_id: &str) -> Option<PathBuf> {
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::NSString;

    let workspace = NSWorkspace::sharedWorkspace();
    let ns_id = NSString::from_str(bundle_id);
    let url = workspace.URLForApplicationWithBundleIdentifier(&ns_id)?;
    let path = url.path()?;
    let path_str = path.to_string();
    if path_str.is_empty() {
        None
    } else {
        Some(PathBuf::from(path_str))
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

#[cfg(windows)]
fn windows_app_path_from_registry(exe_name: &str) -> Option<PathBuf> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    for hive in ["HKCU", "HKLM"] {
        let key = format!(
            r"{hive}\Software\Microsoft\Windows\CurrentVersion\App Paths\{exe_name}"
        );
        let output = Command::new("reg")
            .creation_flags(CREATE_NO_WINDOW)
            .args(["query", &key, "/ve"])
            .output()
            .ok()?;
        if !output.status.success() {
            continue;
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        for line in stdout.lines() {
            if let Some(idx) = line.find("REG_SZ") {
                let raw = line[idx + "REG_SZ".len()..]
                    .trim()
                    .trim_matches('"');
                if !raw.is_empty() {
                    let path = PathBuf::from(raw);
                    if path.exists() {
                        return Some(path);
                    }
                }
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

/// Detect all supported Chromium-family browsers installed on the system,
/// plus any valid custom browser configured via env (`OPENCLI_BROWSER_PATH` /
/// `OPENCLI_CHROME_PATH`) or persisted `BrowserPreferences`.
pub fn detect_supported_browsers(
    prefs: &BrowserPreferences,
    home: Option<&Path>,
) -> Vec<DetectedBrowser> {
    let mut detected = Vec::new();
    let mut seen_paths = HashSet::new();

    // 1. Custom browser override (env or persisted preference).
    let custom_raw = std::env::var("OPENCLI_BROWSER_PATH")
        .ok()
        .or_else(|| std::env::var("OPENCLI_CHROME_PATH").ok())
        .or_else(|| prefs.custom_browser_path.clone());
    if let Some(raw) = custom_raw {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let path = PathBuf::from(trimmed);
            if path.exists() {
                let canonical = fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
                seen_paths.insert(canonical);
                detected.push(DetectedBrowser {
                    id: "custom".to_string(),
                    name: infer_custom_browser_name(&path),
                    path: path.to_string_lossy().to_string(),
                    version: read_browser_version(&path),
                    extensions_url: infer_extensions_url(&path).to_string(),
                });
            }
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
                        if candidate.exists() {
                            found_win = Some(candidate);
                            break;
                        }
                    }
                    if found_win.is_some() {
                        break;
                    }
                }
                if found_win.is_none() {
                    found_win = windows_app_path_from_registry(desc.windows_exe_name);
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
