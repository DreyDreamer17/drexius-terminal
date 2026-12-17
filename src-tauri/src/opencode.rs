//! OpenCode Free Models Integration.
//!
//! Checks whether OpenCode CLI is installed on the user's system, lists available free models,
//! and runs inference via the local `opencode run` CLI streaming stdout JSON events.

use crate::ai_client::AiStreamEvent;
use crate::ssh::SshManager;
use crate::vault::{HostProfile, HostSecret, Vault};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tauri::State;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::oneshot;

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct OpencodeHostStatus {
    pub is_remote: bool,
    pub host_id: Option<String>,
    pub host_label: Option<String>,
    pub installed: bool,
    pub binary_path: Option<String>,
    pub models: Vec<String>,
}

#[allow(clippy::type_complexity)]
static REMOTE_PROBE_CACHE: OnceLock<Mutex<HashMap<String, (bool, Option<String>, Vec<String>, Instant)>>> = OnceLock::new();

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct OpencodeStatus {
    pub installed: bool,
    pub binary_path: Option<String>,
    pub models: Vec<String>,
}

fn cancel_channels() -> &'static Mutex<HashMap<String, oneshot::Sender<()>>> {
    static CHANNELS: OnceLock<Mutex<HashMap<String, oneshot::Sender<()>>>> = OnceLock::new();
    CHANNELS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Fallback list of curated high-quality free models provided by OpenCode.
pub fn default_free_models() -> Vec<String> {
    vec![
        "opencode/nemotron-3.5-lightning-free".to_string(),
        "opencode/nemotron-3.5-super-vl-free".to_string(),
        "opencode/deepseek-v4.1-flash-free".to_string(),
        "opencode/glm-5.3-flash-free".to_string(),
        "opencode/mimo-v2.6-flash-free".to_string(),
        "opencode/beam-free".to_string(),
        "opencode/flint-40b-free".to_string(),
        "opencode/big-pickle".to_string(),
    ]
}

/// Locate the `opencode` binary on the machine.
pub fn find_opencode_binary() -> Option<PathBuf> {
    // 1. Check user PATH
    if let Ok(path_var) = std::env::var("PATH") {
        let separator = if cfg!(windows) { ';' } else { ':' };
        for dir in path_var.split(separator) {
            let candidate = Path::new(dir).join(if cfg!(windows) { "opencode.exe" } else { "opencode" });
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    // 2. Check standard installation location: ~/.opencode/bin/opencode
    if let Some(home) = dirs::home_dir() {
        let candidate = home
            .join(".opencode")
            .join("bin")
            .join(if cfg!(windows) { "opencode.exe" } else { "opencode" });
        if candidate.is_file() {
            return Some(candidate);
        }
    }

    // 3. Check common UNIX locations
    #[cfg(unix)]
    {
        for p in &["/usr/local/bin/opencode", "/usr/bin/opencode", "/opt/opencode/bin/opencode"] {
            let path = PathBuf::from(p);
            if path.is_file() {
                return Some(path);
            }
        }
    }

    None
}

/// Helper to determine if a model is considered a free OpenCode model.
pub fn is_free_model(model: &str) -> bool {
    let m = model.to_lowercase();
    m.starts_with("opencode/")
        || m.ends_with("-free")
        || m.contains(":free")
        || m.contains("/free")
        || m == "opencode/big-pickle"
}

/// Detect whether OpenCode is installed and retrieve all models, sorting free models to the top.
#[tauri::command]
pub async fn opencode_detect() -> Result<OpencodeStatus, String> {
    let bin_path = match find_opencode_binary() {
        Some(p) => p,
        None => {
            return Ok(OpencodeStatus {
                installed: false,
                binary_path: None,
                models: Vec::new(),
            });
        }
    };

    let bin_str = bin_path.to_string_lossy().to_string();

    let mut free_models = Vec::new();
    let mut other_models = Vec::new();

    // Query all models from `opencode models` (unfiltered)
    let mut detect_cmd = tokio::process::Command::new(&bin_path);
    crate::child_env::sanitize(&mut detect_cmd);
    detect_cmd.arg("models");
    let query_res = tokio::time::timeout(
        std::time::Duration::from_secs(8),
        detect_cmd.output(),
    )
    .await;

    if let Ok(Ok(output)) = query_res {
        if output.status.success() {
            let stdout = String::from_utf8_lossy(&output.stdout);
            for line in stdout.lines() {
                let trimmed = line.trim();
                if trimmed.is_empty()
                    || trimmed.starts_with('#')
                    || trimmed.starts_with('┌')
                    || trimmed.starts_with('│')
                    || trimmed.starts_with('└')
                    || trimmed.starts_with('●')
                {
                    continue;
                }
                if is_free_model(trimmed) {
                    if !free_models.contains(&trimmed.to_string()) {
                        free_models.push(trimmed.to_string());
                    }
                } else {
                    if !other_models.contains(&trimmed.to_string()) {
                        other_models.push(trimmed.to_string());
                    }
                }
            }
        }
    }

    if free_models.is_empty() {
        free_models = default_free_models();
    }

    // Free models first, followed by all other configured models
    let mut all_models = free_models;
    all_models.extend(other_models);

    Ok(OpencodeStatus {
        installed: true,
        binary_path: Some(bin_str),
        models: all_models,
    })
}

/// Probe whether OpenCode is installed on a remote host via SSH and query its models.
pub async fn detect_remote_opencode(host_id: &str, vault: &Vault) -> Result<(Option<String>, Vec<String>), String> {
    if let Some((installed, path, models, ts)) = REMOTE_PROBE_CACHE
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .get(host_id)
    {
        if ts.elapsed() < Duration::from_secs(60) {
            return Ok((if *installed { path.clone() } else { None }, models.clone()));
        }
    }

    let (host, secret) = vault.host_with_secret(host_id).map_err(|e| e.to_string())?;
    let (sess, _) = crate::ssh::open_authenticated(&host, &secret, vault)
        .map_err(|e| format!("Failed to reach host: {}", e))?;
    sess.set_timeout(4000);
    let mut ch = sess
        .channel_session()
        .map_err(|e| format!("Failed to open channel: {}", e))?;
    ch.exec("export PATH=\"$HOME/.opencode/bin:$HOME/.local/bin:$PATH\"; command -v opencode 2>/dev/null || (test -x \"$HOME/.opencode/bin/opencode\" && echo \"$HOME/.opencode/bin/opencode\")")
        .map_err(|e| format!("Exec failed: {}", e))?;
    let mut out = String::new();
    use std::io::Read;
    let _ = ch.read_to_string(&mut out);
    let _ = ch.wait_close();
    let trimmed = out.trim();
    let result = if !trimmed.is_empty() && !trimmed.contains("not found") {
        Some(trimmed.to_string())
    } else {
        None
    };

    let installed = result.is_some();
    let path = result.clone();
    let mut models = Vec::new();

    if let Some(ref bp) = result {
        if let Ok(mut mod_ch) = sess.channel_session() {
            let cmd = format!("export PATH=\"$HOME/.opencode/bin:$HOME/.local/bin:$PATH\"; \"{}\" models 2>/dev/null", bp);
            if mod_ch.exec(&cmd).is_ok() {
                let mut mod_out = String::new();
                let _ = mod_ch.read_to_string(&mut mod_out);
                let _ = mod_ch.wait_close();
                let mut free_models = Vec::new();
                let mut other_models = Vec::new();
                for line in mod_out.lines() {
                    let m_trimmed = line.trim();
                    if m_trimmed.is_empty()
                        || m_trimmed.starts_with('#')
                        || m_trimmed.starts_with('┌')
                        || m_trimmed.starts_with('│')
                        || m_trimmed.starts_with('└')
                        || m_trimmed.starts_with('●')
                    {
                        continue;
                    }
                    if is_free_model(m_trimmed) {
                        if !free_models.contains(&m_trimmed.to_string()) {
                            free_models.push(m_trimmed.to_string());
                        }
                    } else if !other_models.contains(&m_trimmed.to_string()) {
                        other_models.push(m_trimmed.to_string());
                    }
                }
                if free_models.is_empty() {
                    free_models = default_free_models();
                }
                models = free_models;
                models.extend(other_models);
            }
        }
    }

    REMOTE_PROBE_CACHE
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .insert(host_id.to_string(), (installed, path.clone(), models.clone(), Instant::now()));

    Ok((result, models))
}

/// Invalidate cached probe status for a host (e.g. after user runs installation script).
pub fn invalidate_remote_probe_cache(host_id: &str) {
    if let Some(cache) = REMOTE_PROBE_CACHE.get() {
        cache.lock().remove(host_id);
    }
}

/// Detect whether OpenCode is installed on the active session target (remote SSH host or local).
#[tauri::command]
pub async fn opencode_detect_session(
    session_id: Option<String>,
    host_id: Option<String>,
    force: Option<bool>,
    ssh: State<'_, SshManager>,
    vault: State<'_, Vault>,
) -> Result<OpencodeHostStatus, String> {
    let target_host_id = host_id
        .filter(|h| h != "__local__" && !h.starts_with("local") && !h.starts_with("serial_"))
        .or_else(|| {
            session_id.as_deref().and_then(|sid| ssh.host_of(sid).ok())
        });

    if let Some(hid) = target_host_id {
        if let Ok((host, _)) = vault.host_with_secret(&hid) {
            let host_label = host.label.clone();

            let force_refresh = force.unwrap_or(false);
            if force_refresh {
                invalidate_remote_probe_cache(&hid);
            } else if let Some((installed, path, models, ts)) = REMOTE_PROBE_CACHE
                .get_or_init(|| Mutex::new(HashMap::new()))
                .lock()
                .get(&hid)
            {
                if ts.elapsed() < Duration::from_secs(60) {
                    return Ok(OpencodeHostStatus {
                        is_remote: true,
                        host_id: Some(hid),
                        host_label: Some(host_label),
                        installed: *installed,
                        binary_path: path.clone(),
                        models: models.clone(),
                    });
                }
            }

            let (detected, models) = detect_remote_opencode(&hid, &vault).await?;
            let installed = detected.is_some();
            return Ok(OpencodeHostStatus {
                is_remote: true,
                host_id: Some(hid),
                host_label: Some(host_label),
                installed,
                binary_path: detected,
                models,
            });
        }
    }

    let local_bin = find_opencode_binary();
    let installed = local_bin.is_some();
    let local_models = if installed {
        opencode_detect().await.ok().map(|s| s.models).unwrap_or_default()
    } else {
        Vec::new()
    };
    Ok(OpencodeHostStatus {
        is_remote: false,
        host_id: None,
        host_label: None,
        installed,
        binary_path: local_bin.map(|p| p.to_string_lossy().into_owned()),
        models: local_models,
    })
}

#[derive(Deserialize, Debug)]
struct OpencodeJsonLine {
    #[serde(rename = "type")]
    event_type: Option<String>,
    part: Option<OpencodeJsonPart>,
    error: Option<serde_json::Value>,
}

#[derive(Deserialize, Debug)]
struct OpencodeJsonPart {
    text: Option<String>,
    tool: Option<String>,
    state: Option<OpencodeToolState>,
}

#[derive(Deserialize, Debug)]
struct OpencodeToolState {
    status: Option<String>,
    input: Option<serde_json::Value>,
    output: Option<serde_json::Value>,
    error: Option<String>,
    metadata: Option<OpencodeToolMetadata>,
    time: Option<OpencodeToolTime>,
}

#[derive(Deserialize, Debug)]
#[allow(dead_code)]
struct OpencodeFileDiff {
    file: Option<String>,
    patch: Option<String>,
    additions: Option<u32>,
    deletions: Option<u32>,
}

#[derive(Deserialize, Debug)]
#[allow(dead_code)]
struct OpencodeToolMetadata {
    exit: Option<i32>,
    truncated: Option<bool>,
    title: Option<String>,
    diff: Option<String>,
    filediff: Option<OpencodeFileDiff>,
}

#[derive(Deserialize, Debug)]
struct OpencodeToolTime {
    start: Option<u64>,
    end: Option<u64>,
}

#[derive(Serialize)]
struct OpencodeWorkflowPayload {
    tool: String,
    target: String,
    status: String,
    #[serde(rename = "exit_code")]
    exit_code: Option<i32>,
    #[serde(rename = "duration_ms")]
    duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    diff: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    additions: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    deletions: Option<u32>,
    output: String,
}

fn safe_truncate_str(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

fn count_diff_stats(diff_text: &str) -> (u32, u32) {
    let mut adds = 0u32;
    let mut dels = 0u32;
    for line in diff_text.lines() {
        if line.starts_with("+++") || line.starts_with("---") {
            continue;
        }
        if line.starts_with('+') {
            adds += 1;
        } else if line.starts_with('-') {
            dels += 1;
        }
    }
    (adds, dels)
}

fn format_tool_workflow_block(part: &OpencodeJsonPart) -> Option<String> {
    let tool_name = part.tool.as_deref().unwrap_or("tool");
    let state = part.state.as_ref()?;
    let status = state.status.as_deref().unwrap_or("completed");

    let exit_code = state.metadata.as_ref().and_then(|m| m.exit);
    let duration_ms = state.time.as_ref().and_then(|t| {
        if let (Some(start), Some(end)) = (t.start, t.end) {
            if end >= start {
                Some(end - start)
            } else {
                None
            }
        } else {
            None
        }
    });

    let target = if let Some(input) = &state.input {
        if let Some(cmd) = input.get("command").and_then(|v| v.as_str()) {
            cmd.to_string()
        } else if let Some(path) = input
            .get("filePath")
            .or_else(|| input.get("path"))
            .or_else(|| input.get("file"))
            .and_then(|v| v.as_str())
        {
            path.to_string()
        } else if let Some(pattern) = input.get("pattern").and_then(|v| v.as_str()) {
            pattern.to_string()
        } else if let Some(query) = input.get("query").and_then(|v| v.as_str()) {
            query.to_string()
        } else if let Some(url) = input.get("url").and_then(|v| v.as_str()) {
            url.to_string()
        } else {
            input.to_string()
        }
    } else {
        String::new()
    };

    let target = if !target.is_empty() {
        target
    } else if let Some(title) = state.metadata.as_ref().and_then(|m| m.title.as_ref()) {
        title.clone()
    } else {
        String::new()
    };

    // Extract unified diff and +/- stats from metadata or synthesize from input
    let mut raw_diff = state
        .metadata
        .as_ref()
        .and_then(|m| {
            m.diff.clone().or_else(|| {
                m.filediff
                    .as_ref()
                    .and_then(|fd| fd.patch.clone())
            })
        });

    if raw_diff.is_none() {
        if let Some(input) = &state.input {
            if tool_name == "edit" || tool_name == "edit_file" {
                let old_s = input.get("oldString").and_then(|v| v.as_str()).unwrap_or("");
                let new_s = input.get("newString").and_then(|v| v.as_str()).unwrap_or("");
                if !old_s.is_empty() || !new_s.is_empty() {
                    let mut synth = String::from("@@ edit @@\n");
                    for l in old_s.lines() {
                        synth.push('-');
                        synth.push_str(l);
                        synth.push('\n');
                    }
                    for l in new_s.lines() {
                        synth.push('+');
                        synth.push_str(l);
                        synth.push('\n');
                    }
                    raw_diff = Some(synth);
                }
            } else if tool_name == "write" || tool_name == "write_file" {
                if let Some(content) = input.get("content").and_then(|v| v.as_str()) {
                    let mut synth = String::from("@@ new file @@\n");
                    for l in content.lines() {
                        synth.push('+');
                        synth.push_str(l);
                        synth.push('\n');
                    }
                    raw_diff = Some(synth);
                }
            }
        }
    }

    let (mut additions, mut deletions) = state
        .metadata
        .as_ref()
        .and_then(|m| m.filediff.as_ref())
        .map(|fd| (fd.additions, fd.deletions))
        .unwrap_or((None, None));

    if let Some(ref d) = raw_diff {
        if additions.is_none() && deletions.is_none() {
            let (a, del) = count_diff_stats(d);
            additions = Some(a);
            deletions = Some(del);
        }
    }

    let diff = raw_diff.map(|d| {
        if d.len() > 16000 {
            format!("{}\n... [diff truncated at 16000 bytes] ...", safe_truncate_str(&d, 16000))
        } else {
            d
        }
    });

    let raw_output = if let Some(out) = &state.output {
        if let Some(s) = out.as_str() {
            s.to_string()
        } else {
            serde_json::to_string_pretty(out).unwrap_or_default()
        }
    } else if let Some(err) = &state.error {
        err.clone()
    } else {
        String::new()
    };

    let output = if raw_output.len() > 8000 {
        format!("{}\n\n... [output truncated at 8000 bytes] ...", safe_truncate_str(&raw_output, 8000))
    } else {
        raw_output
    };

    let payload = OpencodeWorkflowPayload {
        tool: tool_name.to_string(),
        target,
        status: status.to_string(),
        exit_code,
        duration_ms,
        diff,
        additions,
        deletions,
        output,
    };

    if let Ok(json_str) = serde_json::to_string(&payload) {
        Some(format!("\n\n```opencode_workflow\n{}\n```\n\n", json_str))
    } else {
        None
    }
}

struct CancelGuard(Option<String>);
impl Drop for CancelGuard {
    fn drop(&mut self) {
        if let Some(id) = &self.0 {
            cancel_channels().lock().remove(id);
        }
    }
}

/// Dedicated scratch directory for OpenCode runs (created on demand).
fn ai_workspace_dir() -> PathBuf {
    dirs::home_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("DrexiusTerminal")
        .join("ai-workspace")
}

/// Cancel an ongoing OpenCode stream if running.
#[tauri::command]
pub async fn opencode_stream_cancel(stream_id: String) -> Result<(), String> {
    if let Some(tx) = cancel_channels().lock().remove(&stream_id) {
        let _ = tx.send(());
    }
    Ok(())
}

/// Emit text chunks immediately to the UI channel without synthetic sleep delays.
async fn emit_chunked_stream(
    text: &str,
    channel: &tauri::ipc::Channel<AiStreamEvent>,
    cancel_rx: &mut oneshot::Receiver<()>,
) -> bool {
    if text.is_empty() {
        return true;
    }
    if cancel_rx.try_recv().is_ok() {
        return false;
    }
    let _ = channel.send(AiStreamEvent::Data { text: text.to_string() });
    true
}

// ── OpenCode permission policy ───────────────────────────────────────────────
// Deny-by-default, read-only agent. OpenCode evaluates permission rules with
// LAST-MATCH-WINS wildcard globs, so this JSON's key order is load-bearing:
//
//   1. catch-all `"*"` first,
//   2. explicit allows for read-only commands,
//   3. hard denials LAST (they beat the allows above them).
//
// It is shipped as a raw string (never round-tripped through serde_json, whose
// default map ordering would scramble the sequence).
//
// Two matcher generations in the wild are both covered:
//   • newer OpenCode parses the shell line and permission-checks each parsed
//     command separately (its `resource` includes any redirect text);
//   • older builds glob the whole line — the trailing operator/redirect denials
//     (`*;*`, `*&&*`, `*|*`, `*>*`, …) are what stop `ls ; rm -rf /` smuggling
//     there. On new builds those denials only fire on the command that
//     actually contains the operator.
//
// `--auto` is deliberately NOT passed anymore: it auto-approves every `ask`,
// which would defeat `doom_loop: ask` and any future mis-globbed rule. With
// this policy every rule is `allow` or `deny`, so autonomy no longer depends
// on the auto-approve flag.
//
// Output redirection (`>`, `2>`, `>>`) is denied wholesale — `>` is the one
// shell primitive that turns any allowed read command into a file write. (The
// bash tool returns stderr to the model anyway, so `2>/dev/null` is not needed.)
//
// The two `__TOP_FALLBACK__` / `__BASH_FALLBACK__` slots are filled per mode:
// autonomous runs hard-block anything unlisted; assisted runs ask (and the
// headless `opencode run` auto-rejects asks with model-visible feedback).
const READONLY_PERMISSION_CONFIG: &str = r#"{
    "permission": {
        "*": "ask",
        "read": "allow",
        "glob": "allow",
        "grep": "allow",
        "question": "allow",
        "doom_loop": "ask",
        "edit": "deny",
        "write": "deny",
        "patch": "deny",
        "webfetch": "deny",
        "websearch": "deny",
        "task": "deny",
        "skill": "deny",
        "lsp": "deny",
        "external_directory": {
            "*": "deny",
            "/*": "allow",
            "~/*": "allow",
            "~/.ssh": "deny",
            "~/.ssh/*": "deny",
            "~/.gnupg/*": "deny",
            "~/.aws/*": "deny",
            "~/.kube/*": "deny",
            "~/.docker/*": "deny",
            "~/.password-store/*": "deny",
            "~/.netrc": "deny",
            "~/.git-credentials": "deny",
            "/*/.ssh/*": "deny",
            "/*/.gnupg/*": "deny",
            "/*/.aws/*": "deny",
            "/*/.kube/*": "deny",
            "/*/.docker/*": "deny",
            "/*/.password-store/*": "deny",
            "/*/.netrc": "deny",
            "/*/.git-credentials": "deny",
            "/*/*/drexius.vault*": "deny",
            "/*/dev.drexius.terminal/*": "deny",
            "~/.local/share/dev.drexius.terminal/*": "deny"
        },
        "bash": {
            "*": "ask",
            "ls *": "allow",
            "ls": "allow",
            "lsblk *": "allow",
            "lsblk": "allow",
            "lsof *": "allow",
            "lsusb *": "allow",
            "lsusb": "allow",
            "lscpu *": "allow",
            "lscpu": "allow",
            "cat *": "allow",
            "head *": "allow",
            "tail *": "allow",
            "wc *": "allow",
            "stat *": "allow",
            "file *": "allow",
            "du *": "allow",
            "df *": "allow",
            "df": "allow",
            "tree *": "allow",
            "tree": "allow",
            "grep *": "allow",
            "egrep *": "allow",
            "fgrep *": "allow",
            "rg *": "allow",
            "find *": "allow",
            "pwd": "allow",
            "which *": "allow",
            "whereis *": "allow",
            "command -v *": "allow",
            "whoami": "allow",
            "id *": "allow",
            "id": "allow",
            "date *": "allow",
            "date": "allow",
            "uname *": "allow",
            "uname": "allow",
            "hostname *": "allow",
            "hostname": "allow",
            "uptime *": "allow",
            "uptime": "allow",
            "free *": "allow",
            "free": "allow",
            "ps *": "allow",
            "ps": "allow",
            "top *": "allow",
            "systemctl status *": "allow",
            "systemctl is-active *": "allow",
            "systemctl is-enabled *": "allow",
            "systemctl is-failed *": "allow",
            "systemctl list-units *": "allow",
            "systemctl list-unit-files *": "allow",
            "systemctl list-timers *": "allow",
            "systemctl show *": "allow",
            "systemctl cat *": "allow",
            "journalctl *": "allow",
            "crontab -l *": "allow",
            "crontab -l": "allow",
            "docker ps *": "allow",
            "docker ps": "allow",
            "docker logs *": "allow",
            "docker inspect *": "allow",
            "docker images *": "allow",
            "docker images": "allow",
            "docker version *": "allow",
            "docker info *": "allow",
            "docker top *": "allow",
            "git status *": "allow",
            "git status": "allow",
            "git log *": "allow",
            "git log": "allow",
            "git diff *": "allow",
            "git diff": "allow",
            "git show *": "allow",
            "git blame *": "allow",
            "git rev-parse *": "allow",
            "git describe *": "allow",
            "git remote -v *": "allow",
            "git remote -v": "allow",
            "git config --get *": "allow",
            "git config --list *": "allow",
            "git branch *": "allow",
            "git branch": "allow",
            "echo *": "allow",
            "true": "allow",
            "false": "allow",
            "sleep *": "allow",
            "md5sum *": "allow",
            "sha1sum *": "allow",
            "sha256sum *": "allow",
            "sha512sum *": "allow",
            "find*-delete*": "deny",
            "find*-exec*": "deny",
            "find*-execdir*": "deny",
            "find*-ok*": "deny",
            "find*-okdir*": "deny",
            "find*-fprint*": "deny",
            "find*-fprintf*": "deny",
            "find*-fls*": "deny",
            "journalctl*--vacuum*": "deny",
            "journalctl*--rotate*": "deny",
            "journalctl*--flush*": "deny",
            "git branch -d*": "deny",
            "git branch -D*": "deny",
            "git branch --delete*": "deny",
            "git branch -m*": "deny",
            "git branch -M*": "deny",
            "git branch --move*": "deny",
            "git branch -f*": "deny",
            "git branch --force*": "deny",
            "git branch -c*": "deny",
            "git branch -C*": "deny",
            "git branch --copy*": "deny",
            "*--output=*": "deny",
            "* *.env*": "deny",
            "*>*": "deny",
            "*;*": "deny",
            "*&&*": "deny",
            "*||*": "deny",
            "*|*": "deny",
            "*$(*": "deny",
            "*`*": "deny",
            "*<(*": "deny"
        }
    }
}"#;

const AUTONOMOUS_PERMISSION_CONFIG: &str = r#"{
    "permission": {
        "*": "deny",
        "read": "allow",
        "glob": "allow",
        "grep": "allow",
        "question": "allow",
        "edit": "allow",
        "write": "allow",
        "patch": "allow",
        "doom_loop": "ask",
        "webfetch": "deny",
        "websearch": "deny",
        "task": "deny",
        "skill": "deny",
        "lsp": "deny",
        "external_directory": {
            "*": "deny",
            "/*": "allow",
            "~/*": "allow",
            "~/.ssh": "deny",
            "~/.ssh/*": "deny",
            "~/.gnupg/*": "deny",
            "~/.aws/*": "deny",
            "~/.kube/*": "deny",
            "~/.docker/*": "deny",
            "~/.password-store/*": "deny",
            "~/.netrc": "deny",
            "~/.git-credentials": "deny",
            "/*/.ssh/*": "deny",
            "/*/.gnupg/*": "deny",
            "/*/.aws/*": "deny",
            "/*/.kube/*": "deny",
            "/*/.docker/*": "deny",
            "/*/.password-store/*": "deny",
            "/*/.netrc": "deny",
            "/*/.git-credentials": "deny",
            "/*/*/drexius.vault*": "deny",
            "/*/dev.drexius.terminal/*": "deny",
            "~/.local/share/dev.drexius.terminal/*": "deny"
        },
        "bash": {
            "*": "allow",
            "rm -rf /": "deny",
            "rm -rf /*": "deny",
            "rm -rf ~": "deny",
            "rm -rf ~/*": "deny",
            "rm -fr /": "deny",
            "rm -fr /*": "deny",
            "rm -fr ~": "deny",
            "rm -fr ~/*": "deny",
            "*--no-preserve-root*": "deny",
            "mkfs*": "deny",
            "wipefs*": "deny",
            "shred *": "deny",
            "dd *of=/dev/*": "deny",
            "shutdown*": "deny",
            "reboot*": "deny",
            "poweroff*": "deny",
            "halt*": "deny",
            "init 0*": "deny",
            "init 6*": "deny",
            "*~/.ssh*": "deny",
            "*/.ssh/*": "deny",
            "*~/.gnupg*": "deny",
            "*/.gnupg/*": "deny",
            "*~/.aws*": "deny",
            "*/.aws/*": "deny",
            "*~/.kube*": "deny",
            "*/.kube/*": "deny",
            "*~/.password-store*": "deny",
            "*~/.netrc*": "deny",
            "*~/.git-credentials*": "deny",
            "*drexius.vault*": "deny",
            "*dev.drexius.terminal*": "deny"
        }
    }
}"#;

/// Build the OpenCode permission config as a raw JSON string (never via
/// serde_json — its map ordering would break the last-match-wins sequence).
fn get_permission_config(autonomous: bool) -> String {
    if autonomous {
        AUTONOMOUS_PERMISSION_CONFIG.to_string()
    } else {
        READONLY_PERMISSION_CONFIG.to_string()
    }
}

struct OpenCodeStreamState {
    had_reasoning: bool,
    reasoning_done: bool,
    had_output: bool,
    last_error_msg: Option<String>,
    raw_error_lines: Vec<String>,
}

impl OpenCodeStreamState {
    fn new() -> Self {
        Self {
            had_reasoning: false,
            reasoning_done: false,
            had_output: false,
            last_error_msg: None,
            raw_error_lines: Vec::new(),
        }
    }

    fn combined_error(&self, fallback: &str) -> String {
        if let Some(ref err) = self.last_error_msg {
            return err.clone();
        }
        if !self.raw_error_lines.is_empty() {
            let errs: Vec<&str> = self
                .raw_error_lines
                .iter()
                .filter(|l| {
                    let s = l.to_lowercase();
                    s.contains("error") || s.contains("unrecognized") || s.contains("unknown") || s.contains("failed")
                })
                .map(String::as_str)
                .collect();
            if !errs.is_empty() {
                return errs.join("\n");
            }
            return self.raw_error_lines.join("\n");
        }
        fallback.to_string()
    }

    async fn handle_line(
        &mut self,
        line: &str,
        channel: &tauri::ipc::Channel<AiStreamEvent>,
        cancel_rx: &mut oneshot::Receiver<()>,
    ) -> Result<bool, ()> {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return Ok(true);
        }
        let Ok(parsed) = serde_json::from_str::<OpencodeJsonLine>(trimmed) else {
            if self.raw_error_lines.len() < 40 {
                self.raw_error_lines.push(trimmed.to_string());
            }
            return Ok(true);
        };

        match parsed.event_type.as_deref() {
            Some("reasoning") => {
                if let Some(part) = parsed.part {
                    if let Some(text) = part.text {
                        if !text.is_empty() {
                            if !self.had_reasoning || self.reasoning_done {
                                let prefix = if self.had_output {
                                    "\n\n💭 *Thinking…*\n> "
                                } else {
                                    "💭 *Thinking…*\n> "
                                };
                                self.had_reasoning = true;
                                self.reasoning_done = false;
                                let _ = channel.send(AiStreamEvent::Data {
                                    text: prefix.to_string(),
                                });
                            }
                            self.had_output = true;
                            let formatted = text.replace('\n', "\n> ");
                            if !emit_chunked_stream(&formatted, channel, cancel_rx).await {
                                return Err(());
                            }
                        }
                    }
                }
            }
            Some("text") => {
                if let Some(part) = parsed.part {
                    if let Some(text) = part.text {
                        if !text.is_empty() {
                            self.had_output = true;
                            if self.had_reasoning && !self.reasoning_done {
                                self.reasoning_done = true;
                                let _ = channel.send(AiStreamEvent::Data {
                                    text: "\n\n---\n\n".to_string(),
                                });
                            }
                            if !emit_chunked_stream(&text, channel, cancel_rx).await {
                                return Err(());
                            }
                        }
                    }
                }
            }
            Some("tool_use") => {
                if self.had_reasoning && !self.reasoning_done {
                    self.reasoning_done = true;
                    let _ = channel.send(AiStreamEvent::Data {
                        text: "\n\n---\n\n".to_string(),
                    });
                }
                if let Some(part) = &parsed.part {
                    if let Some(block) = format_tool_workflow_block(part) {
                        self.had_output = true;
                        let _ = channel.send(AiStreamEvent::Data { text: block });
                    }
                }
            }
            Some("error") => {
                let msg = if let Some(err_val) = &parsed.error {
                    if let Some(s) = err_val.as_str() {
                        s.to_string()
                    } else if let Some(o) = err_val.as_object() {
                        o.get("message")
                            .and_then(|v| v.as_str())
                            .or_else(|| {
                                o.get("data")
                                    .and_then(|d| d.get("message"))
                                    .and_then(|v| v.as_str())
                            })
                            .or_else(|| o.get("name").and_then(|v| v.as_str()))
                            .unwrap_or("Unknown OpenCode error")
                            .to_string()
                    } else {
                        err_val.to_string()
                    }
                } else {
                    "Unknown OpenCode error".to_string()
                };
                self.last_error_msg = Some(msg);
            }
            _ => {}
        }

        Ok(true)
    }
}

/// Build a safe shell `cd` command for remote OpenCode execution that expands `~`
/// and falls back to `$HOME` if the directory does not exist, preventing
/// `Error: Failed to change directory to ~` when `--dir` is single-quoted.
fn build_remote_cd_prefix(cwd: Option<&str>) -> String {
    let Some(raw) = cwd else {
        return String::new();
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "~" {
        return "cd \"$HOME\" 2>/dev/null || true; ".to_string();
    }
    if let Some(rest) = trimmed.strip_prefix("~/") {
        if rest.is_empty() {
            return "cd \"$HOME\" 2>/dev/null || true; ".to_string();
        }
        return format!(
            "cd \"$HOME/\"{} 2>/dev/null || true; ",
            crate::ssh::shell_quote(rest)
        );
    }
    format!("cd {} 2>/dev/null || true; ", crate::ssh::shell_quote(trimmed))
}

/// Stream OpenCode execution remotely over SSH.
#[allow(clippy::too_many_arguments)]
async fn opencode_stream_remote(
    host: HostProfile,
    secret: HostSecret,
    model: String,
    prompt: String,
    cwd: Option<String>,
    autonomous: bool,
    stream_id: String,
    channel: tauri::ipc::Channel<AiStreamEvent>,
    mut cancel_rx: oneshot::Receiver<()>,
    vault: &Vault,
) -> Result<(), String> {
    let key_mask = if is_free_model(&model) {
        format!("Free (Remote: {})", host.label)
    } else {
        let provider = model.split('/').next().unwrap_or("opencode");
        format!("OpenCode [{}] ({})", provider, host.label)
    };

    let _ = channel.send(AiStreamEvent::Meta {
        key_mask: Some(key_mask),
        proxy_mask: None,
    });

    let (sess, _) = crate::ssh::open_authenticated(&host, &secret, vault)
        .map_err(|e| format!("Failed to authenticate SSH for remote OpenCode: {}", e))?;
    sess.set_timeout(30_000);

    let mut ch = sess
        .channel_session()
        .map_err(|e| format!("Failed to open remote exec channel: {}", e))?;

    let perm_json = get_permission_config(autonomous);
    let cd_prefix = build_remote_cd_prefix(cwd.as_deref());

    // No `--auto`: it would auto-approve every `ask` rule and defeat
    // `doom_loop: ask` — see PERMISSION_CONFIG_TEMPLATE.
    // Redirect 2>&1 so CLI errors on stderr are captured and never block.
    let cmd = format!(
        "export PATH=\"$HOME/.opencode/bin:$HOME/.local/bin:$PATH\"; \
         {cd_prefix}\
         BIN=$(command -v opencode 2>/dev/null || (test -x \"$HOME/.opencode/bin/opencode\" && echo \"$HOME/.opencode/bin/opencode\") || echo \"opencode\"); \
         OPENCODE_CONFIG_CONTENT={} \"$BIN\" run --format json --thinking -m {} 2>&1",
        crate::ssh::shell_quote(&perm_json),
        crate::ssh::shell_quote(&model),
    );

    ch.exec(&cmd)
        .map_err(|e| format!("Failed to execute OpenCode on remote host: {}", e))?;

    use std::io::{BufRead, BufReader as StdBufReader, Write};
    ch.write_all(prompt.as_bytes())
        .map_err(|e| format!("Failed to send prompt to remote OpenCode stdin: {}", e))?;
    ch.send_eof()
        .map_err(|e| format!("Failed to send EOF to remote OpenCode stdin: {}", e))?;

    let (line_tx, mut line_rx) = tokio::sync::mpsc::channel::<Result<String, String>>(100);
    let (exit_tx, exit_rx) = oneshot::channel::<i32>();

    let sid_short = if stream_id.len() >= 8 { &stream_id[..8] } else { &stream_id };
    std::thread::Builder::new()
        .name(format!("opencode-ssh-{}", sid_short))
        .spawn(move || {
            let mut reader = StdBufReader::new(ch);
            let mut line = String::new();
            loop {
                match reader.read_line(&mut line) {
                    Ok(0) => break,
                    Ok(_) => {
                        if line_tx.blocking_send(Ok(std::mem::take(&mut line))).is_err() {
                            break;
                        }
                    }
                    // SSH's 30-second socket timeout is an idle interval,
                    // not a deadline for a model response. Keep any partial
                    // line: read_line may append bytes before timing out.
                    Err(e) if matches!(e.kind(), std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock) => {
                        if line_tx.is_closed() { break; }
                    }
                    Err(e) => {
                        let _ = line_tx.blocking_send(Err(e.to_string()));
                        break;
                    }
                }
            }
            let mut ch = reader.into_inner();
            let _ = ch.wait_close();
            let code = ch.exit_status().unwrap_or(0);
            let _ = exit_tx.send(code);
        })
        .map_err(|e| format!("Failed to spawn reader thread: {}", e))?;

    let mut state = OpenCodeStreamState::new();

    loop {
        tokio::select! {
            _ = &mut cancel_rx => {
                let _ = sess.disconnect(Some(ssh2::DisconnectCode::ByApplication), "Cancelled", None);
                return Ok(());
            }
            item = line_rx.recv() => {
                match item {
                    Some(Ok(line)) => {
                        if state.handle_line(&line, &channel, &mut cancel_rx).await.is_err() {
                            return Ok(());
                        }
                    }
                    Some(Err(err)) => {
                        return Err(format!("Remote OpenCode read error: {}", err));
                    }
                    None => {
                        break;
                    }
                }
            }
        }
    }

    let exit_code = exit_rx.await.unwrap_or(0);

    if exit_code != 0 {
        let detail = state.combined_error(&format!("process exited with code {}", exit_code));
        return Err(format!("Remote OpenCode error ({}): {}", host.label, detail));
    }

    if let Some(err) = state.last_error_msg {
        return Err(format!("Remote OpenCode error: {}", err));
    }

    if !state.had_output {
        let detail = state.combined_error("No response returned by OpenCode CLI");
        return Err(format!("Remote OpenCode ({}): {}", host.label, detail));
    }

    Ok(())
}

fn resolve_local_cwd(cwd: Option<&str>) -> Option<PathBuf> {
    let raw = cwd?.trim();
    if raw.is_empty() {
        return None;
    }
    let candidate = if raw == "~" {
        dirs::home_dir()?
    } else if let Some(rest) = raw.strip_prefix("~/") {
        dirs::home_dir()?.join(rest)
    } else {
        PathBuf::from(raw)
    };
    if candidate.is_dir() {
        Some(candidate)
    } else {
        None
    }
}

/// Stream OpenCode execution locally in the active local directory or isolated scratch workspace.
async fn opencode_stream_local(
    prompt: String,
    model: String,
    cwd: Option<String>,
    autonomous: bool,
    channel: tauri::ipc::Channel<AiStreamEvent>,
    mut cancel_rx: oneshot::Receiver<()>,
) -> Result<(), String> {
    let bin_path = find_opencode_binary().ok_or_else(|| {
        "OpenCode binary not found on this system. Please verify ~/.opencode/bin/opencode or PATH.".to_string()
    })?;

    let workspace = if let Some(local_dir) = resolve_local_cwd(cwd.as_deref()) {
        local_dir
    } else {
        let fallback = ai_workspace_dir();
        std::fs::create_dir_all(&fallback)
            .map_err(|e| format!("Failed to create OpenCode workspace {}: {e}", fallback.display()))?;
        fallback
    };

    let perm_json = get_permission_config(autonomous);

    let mut cmd = tokio::process::Command::new(&bin_path);
    crate::child_env::sanitize(&mut cmd);
    cmd.arg("run")
        .arg("--format")
        .arg("json")
        .arg("--thinking");
    cmd.arg("-m")
        .arg(&model)
        .env("OPENCODE_CONFIG_CONTENT", &perm_json)
        .current_dir(&workspace);

    cmd.stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    cmd.kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn OpenCode process: {}", e))?;

    let stderr_task = child.stderr.take().map(|mut stderr| {
        tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            let mut kept: Vec<u8> = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                match stderr.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if kept.len() < 16 * 1024 {
                            kept.extend_from_slice(&chunk[..n]);
                        }
                    }
                }
            }
            String::from_utf8_lossy(&kept).into_owned()
        })
    });

    let key_mask = if is_free_model(&model) {
        "Free (Local OpenCode)".to_string()
    } else {
        let provider = model.split('/').next().unwrap_or("opencode");
        format!("OpenCode ({})", provider)
    };

    let _ = channel.send(AiStreamEvent::Meta {
        key_mask: Some(key_mask),
        proxy_mask: None,
    });

    if let Some(mut stdin) = child.stdin.take() {
        if let Err(e) = stdin.write_all(prompt.as_bytes()).await {
            let _ = child.kill().await;
            return Err(format!("Failed to write prompt to OpenCode stdin: {}", e));
        }
        let _ = stdin.shutdown().await;
    }

    let stdout = child.stdout.take().ok_or("Failed to capture OpenCode stdout")?;
    let mut lines = BufReader::new(stdout).lines();

    let mut state = OpenCodeStreamState::new();

    loop {
        tokio::select! {
            _ = &mut cancel_rx => {
                let _ = child.kill().await;
                return Ok(());
            }
            line_res = lines.next_line() => {
                match line_res {
                    Ok(Some(line)) => {
                        if state.handle_line(&line, &channel, &mut cancel_rx).await.is_err() {
                            let _ = child.kill().await;
                            return Ok(());
                        }
                    }
                    Ok(None) => {
                        break;
                    }
                    Err(e) => {
                        log::warn!("OpenCode stream read error: {e}");
                        break;
                    }
                }
            }
        }
    }

    let status = child
        .wait()
        .await
        .map_err(|e| format!("OpenCode process wait error: {}", e))?;

    let stderr_str = if let Some(task) = stderr_task {
        task.await.unwrap_or_default()
    } else {
        String::new()
    };

    if !status.success() {
        let mut err_msg = format!("OpenCode exited with status {}", status);
        let detail = state.combined_error(stderr_str.trim());
        if !detail.is_empty() {
            err_msg = format!("{}: {}", err_msg, detail);
        }
        return Err(err_msg);
    }

    if let Some(err_text) = state.last_error_msg {
        return Err(format!("OpenCode error: {}", err_text));
    }

    if !state.had_output {
        let detail = state.combined_error(stderr_str.trim());
        if !detail.is_empty() {
            return Err(format!("OpenCode error: {}", detail));
        }
        return Err("OpenCode returned an empty response.".to_string());
    }

    Ok(())
}

/// Run inference via OpenCode CLI and stream tokens over Tauri Channel.
/// Dynamically routes to remote OpenCode on the active host if installed,
/// otherwise falls back to local execution.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn opencode_stream(
    prompt: String,
    model: String,
    cwd: Option<String>,
    stream_id: Option<String>,
    autonomous: Option<bool>,
    session_id: Option<String>,
    host_id: Option<String>,
    channel: tauri::ipc::Channel<AiStreamEvent>,
    ssh: State<'_, SshManager>,
    vault: State<'_, Vault>,
) -> Result<(), String> {
    let s_id = stream_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let (cancel_tx, cancel_rx) = oneshot::channel::<()>();
    cancel_channels().lock().insert(s_id.clone(), cancel_tx);
    let _guard = CancelGuard(Some(s_id.clone()));

    let autonomous = autonomous.unwrap_or(false);

    // Resolve target remote host either via explicit host_id or via active session_id
    let target_host_id = host_id
        .filter(|h| h != "__local__" && !h.starts_with("local") && !h.starts_with("serial_"))
        .or_else(|| {
            session_id.as_deref().and_then(|sid| ssh.host_of(sid).ok())
        });

    if let Some(ref hid) = target_host_id {
        // Check if remote OpenCode is installed on that host
        if let Ok((Some(_remote_bin), _)) = detect_remote_opencode(hid, &vault).await {
            let (host, secret) = vault.host_with_secret(hid).map_err(|e| e.to_string())?;
            return opencode_stream_remote(
                host,
                secret,
                model,
                prompt,
                cwd,
                autonomous,
                s_id,
                channel,
                cancel_rx,
                &vault,
            )
            .await;
        } else {
            // OpenCode is not installed on the remote host — notify UI of local fallback
            if let Ok((host, _)) = vault.host_with_secret(hid) {
                let _ = channel.send(AiStreamEvent::Meta {
                    key_mask: Some(format!("Local Agent (OpenCode not on {})", host.label)),
                    proxy_mask: None,
                });
            }
        }
    }

    // Fall back to local OpenCode execution (only pass `cwd` if the target was already local)
    let local_cwd = if target_host_id.is_none() { cwd } else { None };
    opencode_stream_local(prompt, model, local_cwd, autonomous, channel, cancel_rx).await
}
