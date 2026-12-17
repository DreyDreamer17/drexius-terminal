//! Sanitizes host child-process environments when running from a Linux AppImage.
//!
//! Tauri's Linux AppImage bundler (`linuxdeploy` / `AppRun` / `AppRun.wrapped` and
//! `apprun-hooks/linuxdeploy-plugin-gtk.sh`) mutates the application process's
//! environment (`LD_LIBRARY_PATH`, `PATH`, `PYTHONHOME`, `PYTHONPATH`, `GTK_*`,
//! `XDG_DATA_DIRS`, `QT_PLUGIN_PATH`, etc.) so the bundled WebKitGTK binary loads
//! its own shared libraries from `$APPDIR` (e.g. `/tmp/.mount_drexiuXXXXXX`).
//!
//! Those variables must stay intact in the DrexiusTerminal parent process itself so
//! WebKitGTK and its subprocesses continue to work, but inheriting them into user
//! shells (`local_pty`) or external host CLIs (`ssh` ProxyCommand, `docker`,
//! `deploy`, `opencode`, `tailscale`, `netbird`, `ssh-keygen`) causes host binaries
//! to load outdated AppImage libraries instead of system libraries (e.g. Arch's
//! `libcurl.so.4` failing against Ubuntu 22.04's bundled `libnghttp2.so.14`).
//!
//! When not running inside an AppImage (`APPDIR` and `APPIMAGE` both unset/empty),
//! sanitization is a no-op.

use crate::error::{AppError, AppResult};
#[cfg(any(target_os = "linux", test))]
use std::collections::HashMap;
#[cfg(any(target_os = "linux", test))]
use std::ffi::OsString;
use tauri_plugin_opener::OpenerExt;

/// Abstraction over command builders that can remove or override inherited
/// environment variables for a child process.
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
pub trait ChildEnvTarget {
    fn remove_env_var(&mut self, key: &str);
    fn set_env_var(&mut self, key: &str, value: &str);
}

impl ChildEnvTarget for std::process::Command {
    fn remove_env_var(&mut self, key: &str) {
        self.env_remove(key);
    }

    fn set_env_var(&mut self, key: &str, value: &str) {
        self.env(key, value);
    }
}

impl ChildEnvTarget for tokio::process::Command {
    fn remove_env_var(&mut self, key: &str) {
        self.env_remove(key);
    }

    fn set_env_var(&mut self, key: &str, value: &str) {
        self.env(key, value);
    }
}

impl ChildEnvTarget for portable_pty::CommandBuilder {
    fn remove_env_var(&mut self, key: &str) {
        self.env_remove(key);
    }

    fn set_env_var(&mut self, key: &str, value: &str) {
        self.env(key, value);
    }
}

#[cfg(target_os = "linux")]
pub fn is_running_in_appimage() -> bool {
    std::env::var_os("APPDIR").is_some_and(|v| !v.is_empty())
        || std::env::var_os("APPIMAGE").is_some_and(|v| !v.is_empty())
}

/// Strips AppImage-injected environment entries from a child process command so
/// host shells and external tools resolve system libraries and runtimes cleanly.
///
/// No-op on non-Linux targets and when DrexiusTerminal is not running inside an
/// AppImage.
pub fn sanitize<T: ChildEnvTarget>(cmd: &mut T) {
    #[cfg(target_os = "linux")]
    {
        // Fast path: avoid scanning/allocating `environ` when not running from an AppImage.
        if !is_running_in_appimage() {
            return;
        }
        // Use `vars_os()` instead of `vars()` so unrelated non-UTF-8 env vars never panic.
        let env = collect_utf8_env(std::env::vars_os());
        apply_actions(cmd, &compute_appimage_env_actions(&env));
    }

    #[cfg(not(target_os = "linux"))]
    {
        let _ = cmd;
    }
}

fn validate_http_url(raw: &str) -> AppResult<String> {
    let parsed = reqwest::Url::parse(raw.trim())
        .map_err(|e| AppError::Other(format!("Invalid URL: {e}")))?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed.to_string()),
        scheme => Err(AppError::Other(format!(
            "Only http(s) URLs can be opened in the browser (got {scheme}:)"
        ))),
    }
}

#[cfg(target_os = "linux")]
fn spawn_sanitized_linux_opener(url: &str) -> bool {
    use std::process::{Command, Stdio};

    const CANDIDATES: &[(&str, &[&str])] = &[
        ("xdg-open", &[]),
        ("gio", &["open"]),
        ("gnome-open", &[]),
        ("kde-open", &[]),
    ];

    for &(program, prefix_args) in CANDIDATES {
        let mut cmd = Command::new(program);
        sanitize(&mut cmd);
        cmd.args(prefix_args)
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Ok(mut child) = cmd.spawn() {
            // Reap the launcher asynchronously so `xdg-open` never lingers as a zombie
            // while keeping the IPC call non-blocking if a cold-started browser stays attached.
            let _ = std::thread::Builder::new()
                .name("url-opener-reaper".into())
                .spawn(move || {
                    let _ = child.wait();
                });
            return true;
        }
    }
    false
}

/// Opens an `http(s)` URL in the host's default browser.
///
/// Inside a Linux AppImage, spawns the host desktop opener (`xdg-open` / `gio open` / ...)
/// with AppImage environment variables stripped so host helpers and newly launched browsers
/// don't inherit bundled `LD_LIBRARY_PATH` or `GTK_*` / `GIO_MODULE_DIR` overrides.
/// Everywhere else (macOS, Windows, Android, native Linux), delegates to `tauri-plugin-opener`.
#[tauri::command]
pub fn open_external_url(app: tauri::AppHandle, url: String) -> AppResult<()> {
    let href = validate_http_url(&url)?;

    #[cfg(target_os = "linux")]
    if is_running_in_appimage() && spawn_sanitized_linux_opener(&href) {
        return Ok(());
    }

    app.opener()
        .open_url(href, None::<&str>)
        .map_err(|e| AppError::Other(format!("Failed to open URL: {e}")))
}

#[cfg(any(target_os = "linux", test))]
fn collect_utf8_env(
    vars: impl IntoIterator<Item = (OsString, OsString)>,
) -> HashMap<String, String> {
    vars.into_iter()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .collect()
}

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
enum EnvAction {
    Remove(&'static str),
    Set(&'static str, String),
}

#[cfg(any(target_os = "linux", test))]
fn apply_actions<T: ChildEnvTarget>(cmd: &mut T, actions: &[EnvAction]) {
    for action in actions {
        match action {
            EnvAction::Remove(key) => cmd.remove_env_var(key),
            EnvAction::Set(key, val) => cmd.set_env_var(key, val),
        }
    }
}

#[cfg(any(target_os = "linux", test))]
enum AppImageMatcher<'a> {
    AppDir(&'a str),
    MountPrefixFallback,
}

#[cfg(any(target_os = "linux", test))]
impl AppImageMatcher<'_> {
    fn matches_path(&self, entry: &str) -> bool {
        let entry = entry.trim();
        if entry.is_empty() {
            return false;
        }
        match self {
            Self::AppDir(appdir) => match entry.strip_prefix(appdir) {
                Some("") => true,
                // Handles both `$APPDIR/usr/...` and `$APPDIR//usr/...` (used by linuxdeploy-plugin-gtk.sh).
                Some(rest) => rest.starts_with('/'),
                None => false,
            },
            Self::MountPrefixFallback => entry.starts_with("/tmp/.mount_"),
        }
    }
}

#[cfg(any(target_os = "linux", test))]
fn normalize_appdir(raw: &str) -> Option<&str> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

/// AppImage runtime metadata variables that should never leak into host child
/// processes (and can confuse nested AppImages or build tooling like linuxdeploy).
#[cfg(any(target_os = "linux", test))]
const ALWAYS_REMOVE_VARS: &[&str] = &["APPDIR", "APPIMAGE", "ARGV0", "OWD"];

/// Colon-separated path lists to which `AppRun.wrapped` / `linuxdeploy-plugin-gtk.sh`
/// prepend `$APPDIR/...` entries. Non-AppImage user entries are preserved; if no
/// entries remain, the variable is removed so empty/trailing colons are never left
/// behind (an empty segment in `LD_LIBRARY_PATH` means `.`).
#[cfg(any(target_os = "linux", test))]
const COLON_LIST_VARS: &[&str] = &[
    "LD_LIBRARY_PATH",
    "PATH",
    "XDG_DATA_DIRS",
    "XDG_CONFIG_DIRS",
    "PYTHONPATH",
    "PERLLIB",
    "GSETTINGS_SCHEMA_DIR",
    "GI_TYPELIB_PATH",
    "GTK_PATH",
    "QT_PLUGIN_PATH",
    "QML2_IMPORT_PATH",
    "GST_PLUGIN_SYSTEM_PATH",
    "GST_PLUGIN_SYSTEM_PATH_1_0",
    "GCONV_PATH",
];

/// Single-path variables overwritten by `AppRun.wrapped` / `linuxdeploy-plugin-gtk.sh`
/// to point inside `$APPDIR`. Removed only if their value points inside the AppImage.
#[cfg(any(target_os = "linux", test))]
const SINGLE_PATH_VARS: &[&str] = &[
    "PYTHONHOME",
    "GTK_DATA_PREFIX",
    "GTK_EXE_PREFIX",
    "GIO_MODULE_DIR",
    "GTK_IM_MODULE_FILE",
    "GDK_PIXBUF_MODULE_FILE",
    "QT_QPA_PLATFORM_PLUGIN_PATH",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "CURL_CA_BUNDLE",
];

#[cfg(any(target_os = "linux", test))]
fn compute_appimage_env_actions(env: &HashMap<String, String>) -> Vec<EnvAction> {
    let appdir = env
        .get("APPDIR")
        .and_then(|v| normalize_appdir(v));
    let has_appimage = env
        .get("APPIMAGE")
        .is_some_and(|v| !v.trim().is_empty());

    let matcher = match (appdir, has_appimage) {
        (Some(dir), _) => AppImageMatcher::AppDir(dir),
        (None, true) => AppImageMatcher::MountPrefixFallback,
        (None, false) => return Vec::new(),
    };

    let mut actions = Vec::new();

    for &key in ALWAYS_REMOVE_VARS {
        if env.contains_key(key) {
            actions.push(EnvAction::Remove(key));
        }
    }

    for &key in COLON_LIST_VARS {
        let Some(raw) = env.get(key) else {
            continue;
        };
        let mut matched_any = false;
        let mut kept: Vec<&str> = Vec::new();
        for seg in raw.split(':') {
            if matcher.matches_path(seg) {
                matched_any = true;
            } else if !seg.is_empty() {
                kept.push(seg);
            }
        }
        if !matched_any {
            continue;
        }
        // `linuxdeploy-plugin-gtk.sh` prepends `$APPDIR/usr/share:/usr/share:` to
        // `XDG_DATA_DIRS`. If `/usr/share` already appears later in the user's list,
        // drop the injected leading duplicate to preserve original precedence.
        if key == "XDG_DATA_DIRS"
            && kept.len() > 1
            && kept[0].trim_end_matches('/') == "/usr/share"
            && kept[1..]
                .iter()
                .any(|p| p.trim_end_matches('/') == "/usr/share")
        {
            kept.remove(0);
        }
        if kept.is_empty() {
            actions.push(EnvAction::Remove(key));
        } else {
            actions.push(EnvAction::Set(key, kept.join(":")));
        }
    }

    // `LD_PRELOAD` accepts both whitespace and `:` as delimiters in glibc `ld.so`.
    if let Some(raw) = env.get("LD_PRELOAD") {
        let mut matched_any = false;
        let mut kept: Vec<&str> = Vec::new();
        for tok in raw.split(|c: char| c == ':' || c.is_ascii_whitespace()) {
            if matcher.matches_path(tok) {
                matched_any = true;
            } else if !tok.is_empty() {
                kept.push(tok);
            }
        }
        if matched_any {
            if kept.is_empty() {
                actions.push(EnvAction::Remove("LD_PRELOAD"));
            } else {
                actions.push(EnvAction::Set("LD_PRELOAD", kept.join(" ")));
            }
        }
    }

    let mut pythonhome_was_appimage = false;
    let mut gtk_data_prefix_was_appimage = false;

    for &key in SINGLE_PATH_VARS {
        let Some(raw) = env.get(key) else {
            continue;
        };
        if matcher.matches_path(raw) {
            if key == "PYTHONHOME" {
                pythonhome_was_appimage = true;
            } else if key == "GTK_DATA_PREFIX" {
                gtk_data_prefix_was_appimage = true;
            }
            actions.push(EnvAction::Remove(key));
        }
    }

    // `AppRun.wrapped` unconditionally exports `PYTHONDONTWRITEBYTECODE=1` alongside
    // `PYTHONHOME=$APPDIR/usr/`.
    if pythonhome_was_appimage
        && env
            .get("PYTHONDONTWRITEBYTECODE")
            .is_some_and(|v| v == "1")
    {
        actions.push(EnvAction::Remove("PYTHONDONTWRITEBYTECODE"));
    }

    // `linuxdeploy-plugin-gtk.sh` unconditionally forces `GTK_THEME=Adwaita:dark` or
    // `Adwaita:light` alongside `GTK_DATA_PREFIX=$APPDIR` unless `APPIMAGE_GTK_THEME`
    // was explicitly overridden.
    if gtk_data_prefix_was_appimage
        && env
            .get("APPIMAGE_GTK_THEME")
            .map_or(true, |v| v.trim().is_empty())
        && env
            .get("GTK_THEME")
            .is_some_and(|v| v == "Adwaita:dark" || v == "Adwaita:light")
    {
        actions.push(EnvAction::Remove("GTK_THEME"));
    }

    actions
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct FakeCmd {
        env: HashMap<String, String>,
    }

    impl FakeCmd {
        fn from_env(pairs: &[(&str, &str)]) -> (HashMap<String, String>, Self) {
            let map: HashMap<String, String> = pairs
                .iter()
                .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
                .collect();
            (map.clone(), Self { env: map })
        }
    }

    impl ChildEnvTarget for FakeCmd {
        fn remove_env_var(&mut self, key: &str) {
            self.env.remove(key);
        }

        fn set_env_var(&mut self, key: &str, value: &str) {
            self.env.insert(key.to_string(), value.to_string());
        }
    }

    #[test]
    fn noop_when_not_in_appimage() {
        let (env, mut cmd) = FakeCmd::from_env(&[
            ("LD_LIBRARY_PATH", "/opt/custom/lib"),
            ("PATH", "/usr/local/bin:/usr/bin"),
            ("PYTHONHOME", "/opt/py"),
            ("PYTHONDONTWRITEBYTECODE", "1"),
            ("GTK_THEME", "Adwaita:dark"),
        ]);

        let actions = compute_appimage_env_actions(&env);
        assert!(actions.is_empty());
        apply_actions(&mut cmd, &actions);
        assert_eq!(cmd.env, env);
    }

    #[test]
    fn strips_full_linuxdeploy_appimage_env() {
        let appdir = "/tmp/.mount_drexiuGJGFFO";
        let (env, mut cmd) = FakeCmd::from_env(&[
            ("APPDIR", appdir),
            ("APPIMAGE", "/home/dreycore/.local/bin/DrexiusTerminal_0.6.0_amd64.AppImage"),
            ("ARGV0", "/home/dreycore/.local/bin/drexius-terminal"),
            ("OWD", "/home/dreycore"),
            (
                "LD_LIBRARY_PATH",
                "/tmp/.mount_drexiuGJGFFO/usr/lib/:/tmp/.mount_drexiuGJGFFO/usr/lib/x86_64-linux-gnu/:/tmp/.mount_drexiuGJGFFO/lib64/:",
            ),
            (
                "PATH",
                "/tmp/.mount_drexiuGJGFFO/usr/bin/:/tmp/.mount_drexiuGJGFFO/usr/sbin/:/usr/local/bin:/usr/bin",
            ),
            (
                "XDG_DATA_DIRS",
                "/tmp/.mount_drexiuGJGFFO/usr/share/:/tmp/.mount_drexiuGJGFFO/usr/share:/usr/share:/usr/local/share/:/usr/share/",
            ),
            ("PYTHONHOME", "/tmp/.mount_drexiuGJGFFO/usr/"),
            ("PYTHONPATH", "/tmp/.mount_drexiuGJGFFO/usr/share/pyshared/:"),
            ("PYTHONDONTWRITEBYTECODE", "1"),
            (
                "PERLLIB",
                "/tmp/.mount_drexiuGJGFFO/usr/share/perl5/:/tmp/.mount_drexiuGJGFFO/usr/lib/perl5/:",
            ),
            (
                "GSETTINGS_SCHEMA_DIR",
                "/tmp/.mount_drexiuGJGFFO/usr/share/glib-2.0/schemas/:/tmp/.mount_drexiuGJGFFO//usr/share/glib-2.0/schemas",
            ),
            ("GI_TYPELIB_PATH", "/tmp/.mount_drexiuGJGFFO//usr/lib/girepository-1.0"),
            ("GIO_MODULE_DIR", "/tmp/.mount_drexiuGJGFFO//usr/lib/gio/modules"),
            ("GTK_DATA_PREFIX", "/tmp/.mount_drexiuGJGFFO"),
            ("GTK_EXE_PREFIX", "/tmp/.mount_drexiuGJGFFO//usr"),
            ("GTK_PATH", "/tmp/.mount_drexiuGJGFFO//usr/lib/gtk-3.0"),
            (
                "GTK_IM_MODULE_FILE",
                "/tmp/.mount_drexiuGJGFFO//usr/lib/gtk-3.0/3.0.0/immodules.cache",
            ),
            (
                "GDK_PIXBUF_MODULE_FILE",
                "/tmp/.mount_drexiuGJGFFO//usr/lib/gdk-pixbuf-2.0/2.10.0/loaders.cache",
            ),
            ("GTK_THEME", "Adwaita:dark"),
            ("QT_PLUGIN_PATH", "/tmp/.mount_drexiuGJGFFO/usr/lib/qt5/plugins/:"),
            ("GST_PLUGIN_SYSTEM_PATH", "/tmp/.mount_drexiuGJGFFO/usr/lib/gstreamer:"),
            ("GST_PLUGIN_SYSTEM_PATH_1_0", "/tmp/.mount_drexiuGJGFFO/usr/lib/gstreamer-1.0:"),
            ("HOME", "/home/dreycore"),
        ]);

        let actions = compute_appimage_env_actions(&env);
        apply_actions(&mut cmd, &actions);

        for removed in &[
            "APPDIR",
            "APPIMAGE",
            "ARGV0",
            "OWD",
            "LD_LIBRARY_PATH",
            "PYTHONHOME",
            "PYTHONPATH",
            "PYTHONDONTWRITEBYTECODE",
            "PERLLIB",
            "GSETTINGS_SCHEMA_DIR",
            "GI_TYPELIB_PATH",
            "GIO_MODULE_DIR",
            "GTK_DATA_PREFIX",
            "GTK_EXE_PREFIX",
            "GTK_PATH",
            "GTK_IM_MODULE_FILE",
            "GDK_PIXBUF_MODULE_FILE",
            "GTK_THEME",
            "QT_PLUGIN_PATH",
            "GST_PLUGIN_SYSTEM_PATH",
            "GST_PLUGIN_SYSTEM_PATH_1_0",
        ] {
            assert!(
                !cmd.env.contains_key(*removed),
                "expected {removed} to be removed, found {:?}",
                cmd.env.get(*removed)
            );
        }

        assert_eq!(cmd.env.get("PATH").map(String::as_str), Some("/usr/local/bin:/usr/bin"));
        assert_eq!(
            cmd.env.get("XDG_DATA_DIRS").map(String::as_str),
            Some("/usr/local/share/:/usr/share/")
        );
        assert_eq!(cmd.env.get("HOME").map(String::as_str), Some("/home/dreycore"));
    }

    #[test]
    fn preserves_user_entries_in_colon_lists_and_avoids_prefix_collision() {
        let (env, mut cmd) = FakeCmd::from_env(&[
            ("APPDIR", "/tmp/.mount_drexiu/"),
            (
                "LD_LIBRARY_PATH",
                "/tmp/.mount_drexiu/usr/lib/:/opt/cuda/lib64:/tmp/.mount_drexiu_other/lib",
            ),
            ("LD_PRELOAD", "/tmp/.mount_drexiu/usr/lib/a.so /usr/lib/libeatmydata.so"),
            ("PYTHONPATH", "/tmp/.mount_drexiu/usr/share/pyshared/:/home/user/py"),
            ("PYTHONHOME", "/opt/custom-python"),
            ("PYTHONDONTWRITEBYTECODE", "1"),
            ("GTK_THEME", "Breeze"),
        ]);

        let actions = compute_appimage_env_actions(&env);
        apply_actions(&mut cmd, &actions);

        assert_eq!(
            cmd.env.get("LD_LIBRARY_PATH").map(String::as_str),
            Some("/opt/cuda/lib64:/tmp/.mount_drexiu_other/lib")
        );
        assert_eq!(
            cmd.env.get("LD_PRELOAD").map(String::as_str),
            Some("/usr/lib/libeatmydata.so")
        );
        assert_eq!(
            cmd.env.get("PYTHONPATH").map(String::as_str),
            Some("/home/user/py")
        );
        // Non-AppImage PYTHONHOME/PYTHONDONTWRITEBYTECODE/GTK_THEME stay intact.
        assert_eq!(
            cmd.env.get("PYTHONHOME").map(String::as_str),
            Some("/opt/custom-python")
        );
        assert_eq!(cmd.env.get("PYTHONDONTWRITEBYTECODE").map(String::as_str), Some("1"));
        assert_eq!(cmd.env.get("GTK_THEME").map(String::as_str), Some("Breeze"));
    }

    #[test]
    fn handles_appimage_without_appdir_and_rejects_root_appdir() {
        let (env, mut cmd) = FakeCmd::from_env(&[
            ("APPIMAGE", "/home/user/Drexius.AppImage"),
            ("LD_LIBRARY_PATH", "/tmp/.mount_drexiuABC/usr/lib/:"),
            ("PATH", "/tmp/.mount_drexiuABC/usr/bin/:/usr/bin"),
        ]);
        apply_actions(&mut cmd, &compute_appimage_env_actions(&env));
        assert!(!cmd.env.contains_key("APPIMAGE"));
        assert!(!cmd.env.contains_key("LD_LIBRARY_PATH"));
        assert_eq!(cmd.env.get("PATH").map(String::as_str), Some("/usr/bin"));

        // Pathological `APPDIR=/` without `APPIMAGE` must not strip system paths.
        let (root_env, mut root_cmd) = FakeCmd::from_env(&[
            ("APPDIR", "/"),
            ("PATH", "/usr/local/bin:/usr/bin"),
        ]);
        let actions = compute_appimage_env_actions(&root_env);
        assert!(actions.is_empty());
        apply_actions(&mut root_cmd, &actions);
        assert_eq!(root_cmd.env.get("PATH").map(String::as_str), Some("/usr/local/bin:/usr/bin"));
    }

    #[test]
    fn applies_actions_to_portable_pty_command_builder() {
        let mut pty_cmd = portable_pty::CommandBuilder::new("/bin/sh");
        pty_cmd.env("APPDIR", "/tmp/.mount_drexiuTEST");
        pty_cmd.env("LD_LIBRARY_PATH", "/tmp/.mount_drexiuTEST/usr/lib/:");
        pty_cmd.env("PATH", "/tmp/.mount_drexiuTEST/usr/bin/:/usr/bin");

        let env = HashMap::from([
            ("APPDIR".into(), "/tmp/.mount_drexiuTEST".into()),
            ("LD_LIBRARY_PATH".into(), "/tmp/.mount_drexiuTEST/usr/lib/:".into()),
            ("PATH".into(), "/tmp/.mount_drexiuTEST/usr/bin/:/usr/bin".into()),
        ]);

        apply_actions(&mut pty_cmd, &compute_appimage_env_actions(&env));

        assert_eq!(pty_cmd.get_env("APPDIR"), None);
        assert_eq!(pty_cmd.get_env("LD_LIBRARY_PATH"), None);
        assert_eq!(
            pty_cmd.get_env("PATH").and_then(|v| v.to_str()),
            Some("/usr/bin")
        );
    }

    #[cfg(unix)]
    #[test]
    fn skips_non_utf8_env_vars_without_panicking() {
        use std::os::unix::ffi::OsStringExt;

        let raw_vars = vec![
            (
                OsString::from("BAD_VAL"),
                OsString::from_vec(vec![0xff, 0xfe, b'x']),
            ),
            (
                OsString::from_vec(vec![b'B', 0x80]),
                OsString::from("ignored"),
            ),
            (
                OsString::from("APPDIR"),
                OsString::from("/tmp/.mount_drexiuUTF8"),
            ),
            (
                OsString::from("LD_LIBRARY_PATH"),
                OsString::from("/tmp/.mount_drexiuUTF8/usr/lib/:"),
            ),
        ];

        let env = collect_utf8_env(raw_vars);
        assert!(!env.contains_key("BAD_VAL"));
        let actions = compute_appimage_env_actions(&env);
        assert!(actions.contains(&EnvAction::Remove("APPDIR")));
        assert!(actions.contains(&EnvAction::Remove("LD_LIBRARY_PATH")));
    }

    #[test]
    fn validate_http_url_allows_only_http_and_https() {
        assert_eq!(
            validate_http_url("https://example.com/path?a=1#h").unwrap(),
            "https://example.com/path?a=1#h"
        );
        assert_eq!(
            validate_http_url("  http://localhost:5173/  ").unwrap(),
            "http://localhost:5173/"
        );
        for bad in &[
            "file:///etc/passwd",
            "javascript:alert(1)",
            "ssh://root@127.0.0.1",
            "data:text/html,hi",
            "--help",
            "",
        ] {
            assert!(
                validate_http_url(bad).is_err(),
                "expected URL '{bad}' to be rejected"
            );
        }
    }
}
