//! Pure in-process PATH executable discovery.
//!
//! Replaces spawning `where.exe` on Windows and `/usr/bin/which` on Unix so:
//! - Background status checks never spawn child processes (eliminating
//!   Windows `where.exe - Application Error (0xc0000142)` dialogs on logoff/shutdown).
//! - Multiple PATH matches never concatenate into a single newline-delimited
//!   path string (eliminating Windows `os error 123` on multi-Node setups).

use std::collections::HashSet;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};

/// Parse the first nonempty line from a legacy lookup command's stdout.
/// Kept for regression coverage and any callers that parse external output.
#[allow(dead_code)]
pub fn first_lookup_path(stdout: &[u8]) -> Option<String> {
    String::from_utf8_lossy(stdout)
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(str::to_owned)
}

#[cfg(unix)]
fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    match std::fs::metadata(path) {
        Ok(meta) => meta.is_file() && (meta.permissions().mode() & 0o111 != 0),
        Err(_) => false,
    }
}

#[cfg(windows)]
fn is_executable_file(path: &Path) -> bool {
    std::fs::metadata(path)
        .map(|meta| meta.is_file())
        .unwrap_or(false)
}

#[cfg(not(any(unix, windows)))]
fn is_executable_file(path: &Path) -> bool {
    path.is_file()
}

fn normalize_dedup_key(path: &Path, case_insensitive: bool) -> String {
    let raw = path.to_string_lossy().to_string();
    if case_insensitive {
        raw.to_ascii_lowercase()
    } else {
        raw
    }
}

fn parse_pathext(pathext: Option<&OsStr>) -> Vec<String> {
    let raw = pathext
        .map(|v| v.to_string_lossy().to_string())
        .unwrap_or_else(|| ".COM;.EXE;.BAT;.CMD".to_string());
    let mut exts: Vec<String> = raw
        .split(';')
        .map(str::trim)
        .filter(|ext| !ext.is_empty())
        .map(|ext| {
            if ext.starts_with('.') {
                ext.to_ascii_lowercase()
            } else {
                format!(".{}", ext.to_ascii_lowercase())
            }
        })
        .collect();
    if exts.is_empty() {
        exts.extend([".com", ".exe", ".bat", ".cmd"].into_iter().map(str::to_owned));
    }
    exts
}

fn find_in_path_dirs(
    name: &str,
    path_var: Option<&OsStr>,
    pathext_var: Option<&OsStr>,
    windows_mode: bool,
) -> Vec<PathBuf> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    let name_path = Path::new(trimmed);
    if name_path.components().count() > 1 {
        return if is_executable_file(name_path) {
            vec![name_path.to_path_buf()]
        } else {
            Vec::new()
        };
    }

    let Some(path_var) = path_var else {
        return Vec::new();
    };

    let exts = if windows_mode {
        parse_pathext(pathext_var)
    } else {
        Vec::new()
    };
    let has_known_ext = windows_mode
        && name_path
            .extension()
            .and_then(OsStr::to_str)
            .map(|ext| {
                let dotted = format!(".{}", ext.to_ascii_lowercase());
                exts.iter().any(|candidate| candidate == &dotted)
            })
            .unwrap_or(false);

    let mut matches = Vec::new();
    let mut seen = HashSet::new();

    for dir in std::env::split_paths(path_var) {
        if dir.as_os_str().is_empty() {
            continue;
        }

        if windows_mode {
            let mut candidates = Vec::new();
            if has_known_ext {
                candidates.push(dir.join(trimmed));
            } else {
                // Only probe executable PATHEXT extensions on Windows so extensionless
                // npm POSIX shims (`opencli` alongside `opencli.cmd`) are not flagged as
                // duplicate executables.
                for ext in &exts {
                    candidates.push(dir.join(format!("{trimmed}{ext}")));
                }
            }
            for candidate in candidates {
                if candidate.is_file() {
                    let key = normalize_dedup_key(&candidate, true);
                    if seen.insert(key) {
                        matches.push(candidate);
                    }
                }
            }
        } else {
            let candidate = dir.join(trimmed);
            if is_executable_file(&candidate) {
                let key = normalize_dedup_key(&candidate, false);
                if seen.insert(key) {
                    matches.push(candidate);
                }
            }
        }
    }

    matches
}

/// Find every executable named `name` on the current process `PATH`, in PATH order.
pub fn find_in_path_all(name: &str) -> Vec<String> {
    let path_var = std::env::var_os("PATH");
    let pathext_var = std::env::var_os("PATHEXT");
    find_in_path_dirs(
        name,
        path_var.as_deref(),
        pathext_var.as_deref(),
        cfg!(windows),
    )
    .into_iter()
    .map(|path| path.to_string_lossy().to_string())
    .collect()
}

/// Find the first executable named `name` on the current process `PATH`.
pub fn find_in_path_first(name: &str) -> Option<String> {
    find_in_path_all(name).into_iter().next()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "opencli-path-lookup-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(unix)]
    fn write_exec(path: &Path) {
        use std::os::unix::fs::PermissionsExt;
        fs::write(path, "#!/bin/sh\necho ok\n").unwrap();
        let mut perms = fs::metadata(path).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(path, perms).unwrap();
    }

    #[cfg(not(unix))]
    fn write_exec(path: &Path) {
        fs::write(path, "@echo off\r\necho ok\r\n").unwrap();
    }

    #[test]
    fn finds_multiple_unix_matches_in_path_order_and_skips_non_executable() {
        let root = make_temp_dir("unix-order");
        let dir_a = root.join("a");
        let dir_b = root.join("b");
        let dir_c = root.join("c");
        fs::create_dir_all(&dir_a).unwrap();
        fs::create_dir_all(&dir_b).unwrap();
        fs::create_dir_all(&dir_c).unwrap();

        // Non-executable file in dir_a must be skipped on Unix.
        fs::write(dir_a.join("opencli"), "not executable").unwrap();
        write_exec(&dir_b.join("opencli"));
        write_exec(&dir_c.join("opencli"));

        let joined = std::env::join_paths([&dir_a, &dir_b, &dir_c, &dir_b]).unwrap();
        let results = find_in_path_dirs("opencli", Some(&joined), None, false);
        #[cfg(unix)]
        {
            assert_eq!(results, vec![dir_b.join("opencli"), dir_c.join("opencli")]);
        }
        #[cfg(not(unix))]
        {
            assert_eq!(results.len(), 3);
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolves_windows_pathext_and_deduplicates_without_concatenating() {
        let root = make_temp_dir("win-pathext");
        let first = root.join("first");
        let second = root.join("second");
        fs::create_dir_all(&first).unwrap();
        fs::create_dir_all(&second).unwrap();
        fs::write(first.join("node.exe"), b"MZ").unwrap();
        fs::write(second.join("node.exe"), b"MZ").unwrap();
        fs::write(second.join("opencli.cmd"), b"@echo off").unwrap();
        // npm global installs also drop an extensionless POSIX shim alongside opencli.cmd.
        fs::write(second.join("opencli"), b"#!/bin/sh").unwrap();

        let joined = std::env::join_paths([&first, &second, &first]).unwrap();
        let pathext = OsStr::new(".COM;.EXE;.BAT;.CMD");

        let nodes = find_in_path_dirs("node", Some(&joined), Some(pathext), true);
        assert_eq!(nodes, vec![first.join("node.exe"), second.join("node.exe")]);

        let clis = find_in_path_dirs("opencli", Some(&joined), Some(pathext), true);
        assert_eq!(clis, vec![second.join("opencli.cmd")]);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn first_lookup_path_takes_first_nonempty_line() {
        let output =
            b"\r\n  C:\\Env\\nodejs\\node.exe  \r\nC:\\Env\\nvm\\v24.19.0\\node.exe\r\n";
        assert_eq!(
            first_lookup_path(output).as_deref(),
            Some(r"C:\Env\nodejs\node.exe")
        );
        assert_eq!(first_lookup_path(b" \r\n\n"), None);
    }
}
