//! Local PTY manager — runs native shells (bash/zsh/fish/powershell) in local tabs.
//! Uses `portable-pty` for cross-platform pseudo-terminal support.

use crate::error::{AppError, AppResult};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use parking_lot::Mutex;
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::sync::Arc;
use std::thread;
use std::time::Duration;
use tauri::{ipc::Channel as IpcChannel, AppHandle, Manager, State};

/// Maximum number of buffered input commands before back-pressure kicks in.
/// Prevents unbounded memory growth when the UI sends a large paste faster
/// than the PTY can consume it.
const INPUT_QUEUE_CAP: usize = 256;

#[derive(Clone, Serialize)]
#[serde(tag = "event", content = "data", rename_all = "camelCase")]
pub enum PtyEvent {
    #[serde(rename_all = "camelCase")]
    Connected {
        session_id: String,
        fingerprint: String,
        banner: Option<String>,
        os: Option<String>,
    },
    Output {
        b64: String,
    },
    Cwd {
        path: String,
    },
    #[serde(rename_all = "camelCase")]
    Disconnected {
        reason: String,
        resumable: bool,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPtyRequest {
    pub cols: u32,
    pub rows: u32,
    pub shell: Option<String>,
    pub cwd: Option<String>,
    #[serde(default)]
    pub cell_width: Option<u32>,
    #[serde(default)]
    pub cell_height: Option<u32>,
}

enum PtyCmd {
    Write(Vec<u8>),
    Resize(u32, u32, Option<u32>, Option<u32>),
    ForceResize(u32, u32, Option<u32>, Option<u32>),
    Close,
}

const MAX_LOCAL_SCROLLBACK_BYTES: usize = 256 * 1024;

struct LocalSessionHandle {
    tx: SyncSender<PtyCmd>,
    /// Shared handle to the child process so `local_pty_close` can send
    /// SIGKILL / TerminateProcess before the master fd is dropped.
    /// Guarantees the reader thread's `read()` call unblocks even when
    /// the shell is blocked on I/O and would otherwise ignore EOF.
    child: Arc<Mutex<Box<dyn portable_pty::Child + Send + Sync>>>,
    events: Arc<Mutex<IpcChannel<PtyEvent>>>,
    scrollback: Arc<Mutex<Vec<u8>>>,
    modes: Arc<Mutex<crate::ssh::TerminalModeTracker>>,
    banner: String,
    os: String,
    cwd: Arc<Mutex<String>>,
    _bg_guard: crate::ssh::BackgroundSessionGuard,
}

#[derive(Default)]
pub struct LocalPtyManager {
    sessions: Mutex<HashMap<String, LocalSessionHandle>>,
}

impl LocalPtyManager {
    fn send(&self, session_id: &str, cmd: PtyCmd) -> AppResult<()> {
        let guard = self.sessions.lock();
        let h = guard
            .get(session_id)
            .ok_or_else(|| AppError::SessionNotFound(session_id.into()))?;
        h.tx.try_send(cmd).map_err(|e| match e {
            mpsc::TrySendError::Full(_) => {
                AppError::Other("terminal input queue is full; try again in a moment".into())
            }
            mpsc::TrySendError::Disconnected(_) => AppError::SessionNotFound(session_id.into()),
        })
    }
}

fn resolve_shell_candidate(
    shell_env: Option<&str>,
    is_android: bool,
    is_windows: bool,
    exists: impl Fn(&str) -> bool,
) -> String {
    if is_windows {
        if let Some(s) = shell_env.map(str::trim).filter(|s| !s.is_empty()) {
            return s.to_string();
        }
        return "powershell.exe".into();
    }

    if let Some(s) = shell_env.map(str::trim).filter(|s| !s.is_empty()) {
        if exists(s) {
            return s.to_string();
        }
    }

    if is_android {
        for cand in &["/system/bin/sh", "/bin/sh"] {
            if exists(cand) {
                return (*cand).into();
            }
        }
        return "/system/bin/sh".into();
    }

    for cand in &[
        "/bin/bash",
        "/usr/bin/bash",
        "/bin/zsh",
        "/usr/bin/zsh",
        "/bin/sh",
    ] {
        if exists(cand) {
            return (*cand).into();
        }
    }
    "/bin/bash".into()
}

fn detect_default_shell() -> String {
    let env_val = if cfg!(windows) {
        std::env::var("COMSPEC").ok()
    } else {
        std::env::var("SHELL").ok()
    };
    let is_android = cfg!(target_os = "android")
        || (std::path::Path::new("/system/bin/sh").is_file()
            && !std::path::Path::new("/bin/bash").is_file());
    resolve_shell_candidate(env_val.as_deref(), is_android, cfg!(windows), |p| {
        std::path::Path::new(p).is_file()
    })
}

fn build_android_path(existing: Option<&str>) -> String {
    const ANDROID_SYSTEM_DIRS: &[&str] = &[
        "/system/bin",
        "/system/xbin",
        "/product/bin",
        "/apex/com.android.runtime/bin",
        "/apex/com.android.art/bin",
        "/vendor/bin",
    ];
    let mut parts: Vec<String> = Vec::new();
    if let Some(raw) = existing {
        for seg in raw.split(':').map(str::trim).filter(|s| !s.is_empty()) {
            if !parts.iter().any(|p| p == seg) {
                parts.push(seg.to_string());
            }
        }
    }
    for &dir in ANDROID_SYSTEM_DIRS {
        if !parts.iter().any(|p| p == dir) {
            parts.push(dir.to_string());
        }
    }
    parts.join(":")
}

#[tauri::command(async)]
pub fn local_pty_spawn(
    app: AppHandle,
    req: LocalPtyRequest,
    on_event: IpcChannel<PtyEvent>,
    mgr: State<'_, LocalPtyManager>,
) -> AppResult<String> {
    let pty_system = native_pty_system();
    let cols = req.cols.max(10) as u16;
    let rows = req.rows.max(5) as u16;
    let cell_w = req.cell_width.unwrap_or(9).max(1) as u16;
    let cell_h = req.cell_height.unwrap_or(18).max(1) as u16;
    let pair = pty_system
        .openpty(PtySize {
            rows,
            cols,
            pixel_width: cols.saturating_mul(cell_w),
            pixel_height: rows.saturating_mul(cell_h),
        })
        .map_err(|e| AppError::Other(format!("Failed to open PTY: {e}")))?;

    let shell_path = req
        .shell
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(detect_default_shell);
    let mut cmd = CommandBuilder::new(&shell_path);
    crate::child_env::sanitize(&mut cmd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");

    // Strip host terminal environment variables that deceive child processes (like yazi / fastfetch)
    // into believing they are running directly inside Kitty's native C/Rust engine.
    for key in &[
        "KITTY_WINDOW_ID",
        "KITTY_PID",
        "KITTY_INSTALLATION_DIR",
        "KITTY_PUBLIC_KEY",
        "KITTY_LISTEN_ON",
        "GHOSTTY_RESOURCES_DIR",
        "WEZTERM_EXECUTABLE",
        "ALACRITTY_LOG",
        "WT_SESSION",
    ] {
        cmd.env_remove(key);
    }
    if let Ok(ti) = std::env::var("TERMINFO") {
        if ti.contains("kitty") {
            cmd.env_remove("TERMINFO");
        }
    }

    let requested_cwd = req
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| {
            if s == "~" {
                dirs::home_dir()
            } else if let Some(rest) = s.strip_prefix("~/") {
                dirs::home_dir().map(|h| h.join(rest))
            } else {
                Some(std::path::PathBuf::from(s))
            }
        })
        .filter(|p| p.is_dir());

    let work_dir = if cfg!(target_os = "android") {
        // Isolate the local shell's HOME inside `<app_data_dir>/home` so the user
        // starts in a clean, writable directory without exposing `drexius.vault`
        // and its sidecars in `ls`.
        let base_data = app.path().app_data_dir().unwrap_or_else(|_| {
            std::path::PathBuf::from("/data/user/0/dev.drexius.terminal/files")
        });
        let home_dir = base_data.join("home");
        let _ = std::fs::create_dir_all(&home_dir);

        #[cfg(unix)]
        {
            let sdcard_target = std::path::Path::new("/storage/emulated/0");
            let sdcard_link = home_dir.join("sdcard");
            if sdcard_target.exists() && sdcard_link.symlink_metadata().is_err() {
                let _ = std::os::unix::fs::symlink(sdcard_target, &sdcard_link);
            }
        }

        let tmp_dir = app
            .path()
            .app_cache_dir()
            .unwrap_or_else(|_| base_data.join("tmp"));
        let _ = std::fs::create_dir_all(&tmp_dir);

        cmd.env("HOME", home_dir.to_string_lossy().as_ref());
        cmd.env("TMPDIR", tmp_dir.to_string_lossy().as_ref());
        cmd.env(
            "PATH",
            build_android_path(std::env::var("PATH").ok().as_deref()),
        );
        // Compact prompt for narrow mobile viewports (replaces the 52-char `/data/user/0/...` path with `~`).
        cmd.env(
            "PS1",
            "\x1b[1;36mdrexius\x1b[0m:\x1b[1;34m${PWD/#$HOME/\x7e}\x1b[0m$ ",
        );

        requested_cwd.unwrap_or(home_dir)
    } else {
        requested_cwd
            .or_else(dirs::home_dir)
            .unwrap_or_else(|| std::path::PathBuf::from("/"))
    };
    cmd.cwd(work_dir.clone());

    let child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| AppError::Other(format!("Failed to spawn shell '{shell_path}': {e}")))?;

    drop(pair.slave); // Ensure EOF is seen when child exits

    // Wrap child in Arc<Mutex<…>> so local_pty_close can kill it from another
    // thread while the I/O thread is blocked in reader.read().
    let child: Arc<Mutex<Box<dyn portable_pty::Child + Send + Sync>>> = Arc::new(Mutex::new(child));

    let session_id = uuid::Uuid::new_v4().to_string();
    let (tx, rx) = mpsc::sync_channel::<PtyCmd>(INPUT_QUEUE_CAP);

    let sid = session_id.clone();
    let os_name = if cfg!(target_os = "android") {
        "android"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    };
    let banner_str = format!("Local Shell ({shell_path})");
    let cwd_str = work_dir.to_string_lossy().to_string();
    let cwd_shared = Arc::new(Mutex::new(cwd_str.clone()));
    let events_shared = Arc::new(Mutex::new(on_event.clone()));
    let scrollback = Arc::new(Mutex::new(Vec::with_capacity(16 * 1024)));
    let modes_shared = Arc::new(Mutex::new(crate::ssh::TerminalModeTracker::default()));

    mgr.sessions.lock().insert(
        session_id.clone(),
        LocalSessionHandle {
            tx,
            child: child.clone(),
            events: events_shared.clone(),
            scrollback: scrollback.clone(),
            modes: modes_shared.clone(),
            banner: banner_str.clone(),
            os: os_name.into(),
            cwd: cwd_shared.clone(),
            _bg_guard: crate::ssh::BackgroundSessionGuard::acquire(),
        },
    );

    let _ = on_event.send(PtyEvent::Connected {
        session_id: session_id.clone(),
        fingerprint: "local".into(),
        banner: Some(banner_str),
        os: Some(os_name.into()),
    });

    let _ = on_event.send(PtyEvent::Cwd { path: cwd_str });

    let sid_thread = session_id.clone();
    let events_for_thread = events_shared.clone();
    let cwd_for_thread = cwd_shared.clone();
    if let Err(e) = thread::Builder::new()
        .name(format!("local-pty-{}", &sid[..8]))
        .spawn(move || {
            pty_io_loop(
                pair.master,
                rx,
                &events_for_thread,
                &scrollback,
                &modes_shared,
                &cwd_for_thread,
            );
            // Reap the child so exited shells don't linger as zombies.
            let _ = child.lock().wait();
            let _ = events_for_thread.lock().send(PtyEvent::Disconnected {
                reason: "shell process exited".into(),
                resumable: false,
            });
            app.state::<LocalPtyManager>()
                .sessions
                .lock()
                .remove(&sid_thread);
        })
    {
        // Spawn failed — remove the handle we just inserted so the session
        // slot doesn't stay occupied forever (Finding #30).
        mgr.sessions.lock().remove(&session_id);
        return Err(AppError::Io(e));
    }

    Ok(session_id)
}

#[tauri::command]
pub fn local_pty_attach(
    session_id: String,
    cols: u32,
    rows: u32,
    cell_width: Option<u32>,
    cell_height: Option<u32>,
    on_event: IpcChannel<PtyEvent>,
    mgr: State<'_, LocalPtyManager>,
) -> AppResult<bool> {
    let guard = mgr.sessions.lock();
    let Some(h) = guard.get(&session_id) else {
        return Ok(false);
    };
    *h.events.lock() = on_event.clone();
    let _ = on_event.send(PtyEvent::Connected {
        session_id: session_id.clone(),
        fingerprint: "local".into(),
        banner: Some(h.banner.clone()),
        os: Some(h.os.clone()),
    });
    let _ = on_event.send(PtyEvent::Cwd {
        path: h.cwd.lock().clone(),
    });
    let (replay, in_alt_screen) = {
        let sb = h.scrollback.lock();
        let modes = h.modes.lock();
        (modes.build_attach_replay(&sb), modes.in_alt_screen())
    };
    if !replay.is_empty() {
        let _ = on_event.send(PtyEvent::Output {
            b64: B64.encode(&replay),
        });
    }
    if cols > 0 && rows > 0 {
        let cmd = if in_alt_screen {
            PtyCmd::ForceResize(cols, rows, cell_width, cell_height)
        } else {
            PtyCmd::Resize(cols, rows, cell_width, cell_height)
        };
        let _ = h.tx.try_send(cmd);
    }
    Ok(true)
}

/// The shell's current working directory, read from the operating system.
///
/// A shell only reports its directory (OSC 7) if it was configured to, and many are not, so the
/// directory tracked from the output stream can be stale. Splitting a pane uses this instead so the
/// copy starts where the user actually is. `None` if the session is gone or the platform has no way
/// to ask (Windows).
#[tauri::command]
pub fn local_pty_cwd(
    session_id: String,
    mgr: State<'_, LocalPtyManager>,
) -> AppResult<Option<String>> {
    let pid = {
        let sessions = mgr.sessions.lock();
        match sessions.get(&session_id) {
            Some(h) => h.child.lock().process_id(),
            None => None,
        }
    };
    Ok(pid.and_then(process_cwd))
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn process_cwd(pid: u32) -> Option<String> {
    std::fs::read_link(format!("/proc/{pid}/cwd"))
        .ok()
        .map(|p| p.to_string_lossy().into_owned())
}

#[cfg(target_os = "macos")]
fn process_cwd(pid: u32) -> Option<String> {
    let out = std::process::Command::new("lsof")
        .args(["-a", "-d", "cwd", "-Fn", "-p", &pid.to_string()])
        .output()
        .ok()?;
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .find_map(|l| l.strip_prefix('n').map(str::to_owned))
}

#[cfg(not(any(target_os = "linux", target_os = "android", target_os = "macos")))]
fn process_cwd(_pid: u32) -> Option<String> {
    None
}

#[tauri::command]
pub fn local_pty_write(
    session_id: String,
    data: String,
    mgr: State<'_, LocalPtyManager>,
) -> AppResult<()> {
    mgr.send(&session_id, PtyCmd::Write(data.into_bytes()))
}

#[tauri::command]
pub fn local_pty_resize(
    session_id: String,
    cols: u32,
    rows: u32,
    cell_width: Option<u32>,
    cell_height: Option<u32>,
    mgr: State<'_, LocalPtyManager>,
) -> AppResult<()> {
    mgr.send(
        &session_id,
        PtyCmd::Resize(cols, rows, cell_width, cell_height),
    )
}

#[tauri::command]
pub fn local_pty_close(session_id: String, mgr: State<'_, LocalPtyManager>) -> AppResult<()> {
    // Remove the handle from the map first so no further commands can be queued.
    let handle = mgr.sessions.lock().remove(&session_id);
    if let Some(h) = handle {
        // Kill the child process (SIGKILL on Unix, TerminateProcess on Windows).
        // This causes the PTY master to return EOF on the next read, unblocking
        // the reader thread immediately without waiting for the shell to exit
        // cleanly. Descendants are also killed via the PTY session.
        let _ = h.child.lock().kill();
        // Tell the write thread to stop (best-effort; it also exits when the
        // Receiver is dropped because the SyncSender becomes Disconnected).
        let _ = h.tx.try_send(PtyCmd::Close);
    }
    Ok(())
}

const MAX_INLINE_IMAGE_BYTES: u64 = 20 * 1024 * 1024; // 20 MB ceiling for inline images

#[tauri::command]
pub fn read_file_base64(path: String) -> Result<String, String> {
    let canonical = crate::fs_guard::ensure_local_path_allowed(&path)
        .map_err(|e| format!("Access denied by filesystem guardrails: {e}"))?;
    let meta = std::fs::metadata(&canonical).map_err(|e| format!("Cannot access path: {e}"))?;
    if !meta.is_file() {
        return Err(
            "Path is not a regular file (special devices and directories are blocked)".into(),
        );
    }
    if meta.len() > MAX_INLINE_IMAGE_BYTES {
        return Err(format!(
            "File exceeds maximum inline image display size ({} MB)",
            MAX_INLINE_IMAGE_BYTES / (1024 * 1024)
        ));
    }
    std::fs::read(&canonical)
        .map(|bytes| B64.encode(&bytes))
        .map_err(|e| e.to_string())
}

fn pty_io_loop(
    master: Box<dyn MasterPty + Send>,
    rx: Receiver<PtyCmd>,
    events: &Arc<Mutex<IpcChannel<PtyEvent>>>,
    scrollback: &Arc<Mutex<Vec<u8>>>,
    modes_state: &Arc<Mutex<crate::ssh::TerminalModeTracker>>,
    cwd_state: &Arc<Mutex<String>>,
) {
    let mut reader = match master.try_clone_reader() {
        Ok(r) => r,
        Err(_) => return,
    };
    let mut writer = match master.take_writer() {
        Ok(w) => w,
        Err(_) => return,
    };

    let running = Arc::new(AtomicBool::new(true));
    let running_w = running.clone();

    // Spawn a dedicated thread for writing from UI commands to PTY
    let write_thread = thread::spawn(move || {
        while running_w.load(Ordering::Relaxed) {
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok(PtyCmd::Write(bytes)) => {
                    if writer.write_all(&bytes).is_err() || writer.flush().is_err() {
                        break;
                    }
                }
                Ok(PtyCmd::Resize(cols, rows, cell_w_opt, cell_h_opt)) => {
                    let c = cols.max(10) as u16;
                    let r = rows.max(5) as u16;
                    let cw = cell_w_opt.unwrap_or(9).max(1) as u16;
                    let ch = cell_h_opt.unwrap_or(18).max(1) as u16;
                    let _ = master.resize(PtySize {
                        rows: r,
                        cols: c,
                        pixel_width: c.saturating_mul(cw),
                        pixel_height: r.saturating_mul(ch),
                    });
                }
                Ok(PtyCmd::ForceResize(cols, rows, cell_w_opt, cell_h_opt)) => {
                    let c = cols.max(10) as u16;
                    let r = rows.max(5) as u16;
                    let cw = cell_w_opt.unwrap_or(9).max(1) as u16;
                    let ch = cell_h_opt.unwrap_or(18).max(1) as u16;
                    let r_bounce = r.saturating_add(1);
                    let _ = master.resize(PtySize {
                        rows: r_bounce,
                        cols: c,
                        pixel_width: c.saturating_mul(cw),
                        pixel_height: r_bounce.saturating_mul(ch),
                    });
                    let _ = master.resize(PtySize {
                        rows: r,
                        cols: c,
                        pixel_width: c.saturating_mul(cw),
                        pixel_height: r.saturating_mul(ch),
                    });
                }
                Ok(PtyCmd::Close) => break,
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
        running_w.store(false, Ordering::Relaxed);
    });

    let mut buf = [0u8; 16 * 1024];
    let mut osc = crate::ssh::Osc7Parser::default();
    loop {
        if !running.load(Ordering::Relaxed) {
            break;
        }
        match reader.read(&mut buf) {
            Ok(0) => break, // EOF, child process terminated
            Ok(n) => {
                let chunk = &buf[..n];
                if let Some(new_cwd) = osc.feed(chunk) {
                    *cwd_state.lock() = new_cwd.clone();
                    let _ = events.lock().send(PtyEvent::Cwd { path: new_cwd });
                }
                modes_state.lock().feed(chunk);
                {
                    let mut sb = scrollback.lock();
                    sb.extend_from_slice(chunk);
                    crate::ssh::trim_scrollback(&mut sb, MAX_LOCAL_SCROLLBACK_BYTES);
                }
                let _ = events.lock().send(PtyEvent::Output {
                    b64: B64.encode(chunk),
                });
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(10));
            }
            Err(_) => break,
        }
    }

    running.store(false, Ordering::Relaxed);
    let _ = write_thread.join();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn android_shell_resolution_falls_back_to_system_bin_sh() {
        // On Android, $SHELL is typically unset and /bin/bash does not exist.
        let picked = resolve_shell_candidate(None, true, false, |p| p == "/system/bin/sh");
        assert_eq!(picked, "/system/bin/sh");

        // Even if $SHELL is set to a non-existent desktop path, it falls back to /system/bin/sh.
        let picked_bad_env =
            resolve_shell_candidate(Some("/bin/bash"), true, false, |p| p == "/system/bin/sh");
        assert_eq!(picked_bad_env, "/system/bin/sh");
    }

    #[test]
    fn desktop_shell_resolution_prefers_valid_env_then_bash() {
        let picked = resolve_shell_candidate(Some("/usr/bin/zsh"), false, false, |p| {
            p == "/usr/bin/zsh" || p == "/bin/bash"
        });
        assert_eq!(picked, "/usr/bin/zsh");

        let fallback = resolve_shell_candidate(None, false, false, |p| p == "/bin/bash");
        assert_eq!(fallback, "/bin/bash");
    }

    #[test]
    fn android_path_builder_deduplicates_and_includes_system_bins() {
        let p = build_android_path(Some("/custom/bin:/system/bin"));
        let parts: Vec<&str> = p.split(':').collect();
        assert_eq!(parts[0], "/custom/bin");
        assert!(parts.contains(&"/system/bin"));
        assert!(parts.contains(&"/system/xbin"));
        assert!(parts.contains(&"/product/bin"));
        assert_eq!(parts.iter().filter(|&&x| x == "/system/bin").count(), 1);
    }
}
