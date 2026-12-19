use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use toml_edit::{ArrayOfTables, DocumentMut, Item, Table, Value as TomlValue};

use crate::ipc::{Request, call};
use crate::model::{AgentEventReport, AgentEventType, AgentKind, DetachedAgentEventReport};
use crate::paths::Paths;
use crate::server::ServerIdentity;

pub const HOOK_ID: &str = "tmux-agent-workbench-v1";
pub const SPOOL_TTL_MS: u64 = 30_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HookTarget {
    Claude,
    Codex,
    Traex,
    Opencode,
}

impl HookTarget {
    pub fn all() -> [Self; 4] {
        [Self::Claude, Self::Codex, Self::Traex, Self::Opencode]
    }
    pub fn parse(value: &str) -> Result<Vec<Self>, String> {
        match value.to_ascii_lowercase().as_str() {
            "claude" => Ok(vec![Self::Claude]),
            "codex" => Ok(vec![Self::Codex]),
            "traex" | "trae" => Ok(vec![Self::Traex]),
            "opencode" => Ok(vec![Self::Opencode]),
            "all" => Ok(Self::all().to_vec()),
            _ => Err(format!("unknown hook target: {value}")),
        }
    }
    pub fn label(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Traex => "traex",
            Self::Opencode => "opencode",
        }
    }
}

pub fn ingest(
    paths: &Paths,
    server: &ServerIdentity,
    agent: AgentKind,
    event_name: &str,
    input: &[u8],
) -> Result<Value, Box<dyn std::error::Error>> {
    let pane_id = std::env::var("TMUX_PANE").map_err(|_| "TMUX_PANE is unavailable")?;
    let (tmux_session_id, pane_pid) = pane_identity(server, &pane_id)?;
    let payload: Value = if input.iter().all(u8::is_ascii_whitespace) {
        Value::Null
    } else {
        serde_json::from_slice(input)?
    };
    let report = report_from_payload(
        agent,
        event_name,
        pane_id,
        tmux_session_id,
        pane_pid,
        &payload,
    )?;
    let request = Request::new("agent.event.report", serde_json::to_value(&report)?);
    let socket = paths.socket_for_server(&server.key);
    if call(&socket, &request, Duration::from_millis(750)).is_err() {
        spool(paths, server, &report)?;
        return Ok(json!({}));
    }
    Ok(crate::task_title::hook_output(
        paths,
        &socket,
        &report.pane_id,
        agent,
        &report.session_id,
        event_name,
        &payload,
    ))
}

pub fn ingest_detached(
    paths: &Paths,
    agent: AgentKind,
    event_name: &str,
    input: &[u8],
) -> Result<Value, Box<dyn std::error::Error>> {
    let payload: Value = if input.iter().all(u8::is_ascii_whitespace) {
        Value::Null
    } else {
        serde_json::from_slice(input)?
    };
    // Trae child agents and legacy helpers such as title generation emit
    // hooks under the parent's process. Legacy helpers report a null
    // transcript, so their session IDs cannot identify the foreground pane.
    if agent == AgentKind::Trae
        && (payload
            .get("agent_id")
            .and_then(Value::as_str)
            .is_some_and(|id| !id.is_empty())
            || payload.get("transcript_path").is_some_and(Value::is_null))
    {
        return Ok(json!({}));
    }
    let mut report = detached_report_from_payload(agent, event_name, &payload)?;
    if report.agent_pid.is_none() {
        report.agent_pid = crate::process::current_agent_ancestor(agent);
    }
    // Older running daemons can associate an unbound session by cwd. Shared
    // backends make that unsafe, so enforce the stronger identity rule
    // here as well; this also protects rolling upgrades without restarting it.
    if matches!(agent, AgentKind::Trae | AgentKind::Opencode) && report.agent_pid.is_none() {
        return Ok(json!({}));
    }
    let request = Request::new("agent.event.ingest", serde_json::to_value(&report)?);
    // Global hooks may run outside tmux; an unmatched daemon is a normal no-op.
    let mut accepted = 0_u32;
    let mut output = json!({});
    let mut rejections = Vec::new();
    for path in paths.daemon_sockets() {
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or_default();
        if !name.starts_with("daemon-") || !name.ends_with(".sock") {
            continue;
        }
        match call(&path, &request, Duration::from_millis(750)) {
            Ok(result) => {
                accepted += 1;
                if let Some(pane) = result.get("pane_id").and_then(Value::as_str) {
                    output = crate::task_title::hook_output(
                        paths,
                        &path,
                        pane,
                        agent,
                        &report.session_id,
                        event_name,
                        &payload,
                    );
                }
                break;
            }
            Err(crate::ipc::ClientError::Connect { .. } | crate::ipc::ClientError::Io(_)) => {
                let key = name.trim_start_matches("daemon-").trim_end_matches(".sock");
                let mut bound_paths = paths.clone();
                bound_paths.runtime_dir =
                    path.parent().ok_or("daemon directory unavailable")?.into();
                spool_detached(&bound_paths, key, &report)?;
                accepted += 1;
            }
            Err(crate::ipc::ClientError::Remote { .. }) => {}
            Err(error) => rejections.push(error.to_string()),
        }
    }
    if accepted == 0 && !rejections.is_empty() {
        return Err(format!("no Workbench daemon could associate the {:?} hook with a live pane (session={}, pid={:?}): {}",
            report.agent, report.session_id, report.agent_pid, rejections.join("; ")).into());
    }
    Ok(output)
}

fn detached_report_from_payload(
    agent: AgentKind,
    event_name: &str,
    payload: &Value,
) -> Result<DetachedAgentEventReport, String> {
    if string_field(
        payload,
        &["session_id", "sessionId", "thread_id", "conversation_id"],
    )
    .is_none_or(|id| id.is_empty())
    {
        return Err("detached hook requires a session identity".into());
    }
    let full = report_from_payload(agent, event_name, String::new(), String::new(), 0, payload)?;
    Ok(DetachedAgentEventReport {
        version: full.version,
        agent_pid: (full.agent_pid != 0).then_some(full.agent_pid),
        event_id: full.event_id,
        agent: full.agent,
        session_id: full.session_id,
        session_label: full.session_label,
        event: full.event,
        occurred_at_unix_ms: full.occurred_at_unix_ms,
        reason_category: full.reason_category,
        cwd: string_field(payload, &["cwd", "working_directory", "workingDirectory"]),
    })
}

fn report_from_payload(
    agent: AgentKind,
    event_name: &str,
    pane_id: String,
    tmux_session_id: String,
    _pane_pid: u32,
    payload: &Value,
) -> Result<AgentEventReport, String> {
    let mut event = map_event(event_name)?;
    if event == AgentEventType::Activity && payload_indicates_failure(payload, 0) {
        event = AgentEventType::Error;
    }
    let session_id = string_field(
        payload,
        &["session_id", "sessionId", "thread_id", "conversation_id"],
    )
    .unwrap_or_else(|| format!("pane-{pane_id}"));
    // Separate invocations can have identical Stop/Working payloads. Only
    // explicit provider IDs deduplicate; transport retries reuse this report.
    let event_id = string_field(payload, &["event_id", "eventId", "hook_event_id"])
        .unwrap_or_else(|| format!("hook-{}", uuid::Uuid::new_v4()));
    let agent_pid = number_field(payload, &["agent_pid", "agentPid", "pid"]).unwrap_or(0) as u32;
    let session_label = string_field(payload, &["thread_name", "threadName", "session_name"])
        .or_else(|| {
            (agent == AgentKind::Codex)
                .then(|| codex_thread_name(&session_id))
                .flatten()
        });
    let reason_category = match event {
        AgentEventType::Permission => string_field(payload, &["reason_category", "reasonCategory"])
            .or_else(|| Some("approval".into())),
        AgentEventType::Error => Some("task_error".into()),
        AgentEventType::SessionStart
            if string_field(payload, &["source", "reason"])
                .is_some_and(|value| value.eq_ignore_ascii_case("clear")) =>
        {
            Some("clear".into())
        }
        AgentEventType::SessionStart
            if string_field(payload, &["source", "reason"])
                .is_some_and(|value| value.eq_ignore_ascii_case("compact")) =>
        {
            Some("compact".into())
        }
        _ => None,
    };
    Ok(AgentEventReport {
        version: 1,
        event_id,
        agent,
        pane_id,
        tmux_session_id,
        session_id,
        session_label,
        agent_pid,
        event,
        occurred_at_unix_ms: number_field(
            payload,
            &["occurred_at_unix_ms", "timestamp_ms", "timestampMs"],
        )
        .unwrap_or_else(now_ms),
        reason_category,
    })
}

pub(crate) fn codex_thread_name(session_id: &str) -> Option<String> {
    #[derive(Default)]
    struct Index {
        path: PathBuf,
        stamp: Option<(SystemTime, u64)>,
        names: std::collections::HashMap<String, String>,
    }
    static INDEX: std::sync::OnceLock<std::sync::Mutex<Index>> = std::sync::OnceLock::new();
    let path = codex_home().ok()?.join("session_index.jsonl");
    let metadata = fs::metadata(&path).ok()?;
    let stamp = Some((metadata.modified().ok()?, metadata.len()));
    let mut index = INDEX.get_or_init(Default::default).lock().ok()?;
    if index.path != path || index.stamp != stamp {
        let content = fs::read_to_string(&path).ok()?;
        index.names.clear();
        for line in content.lines() {
            let Ok(value) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            if let (Some(id), Some(name)) = (
                value.get("id").and_then(Value::as_str),
                value.get("thread_name").and_then(Value::as_str),
            ) {
                if !name.trim().is_empty()
                    && name.chars().count() <= 128
                    && !name.chars().any(char::is_control)
                {
                    index.names.insert(id.to_owned(), name.to_owned());
                }
            }
        }
        index.path = path;
        index.stamp = stamp;
    }
    index.names.get(session_id).cloned()
}

fn map_event(name: &str) -> Result<AgentEventType, String> {
    let normalized = name.to_ascii_lowercase().replace(['_', '.', '-'], "");
    match normalized.as_str() {
        "sessionstart" => Ok(AgentEventType::SessionStart),
        "userpromptsubmit" | "busy" | "working" | "sessionbusy" => Ok(AgentEventType::Working),
        "posttooluse" | "activity" | "toolafter" => Ok(AgentEventType::Activity),
        "posttoolusefailure" | "stopfailure" | "sessionerror" | "error" => {
            Ok(AgentEventType::Error)
        }
        "permissionrequest" | "permissionasked" | "permission" => Ok(AgentEventType::Permission),
        "stop" | "idle" | "done" | "sessionidle" => Ok(AgentEventType::Stop),
        _ => Err(format!("unsupported hook event: {name}")),
    }
}

fn payload_indicates_failure(value: &Value, depth: u8) -> bool {
    if depth > 5 {
        return false;
    }
    match value {
        Value::Object(map) => {
            if map.iter().any(|(key, value)| {
                (matches!(key.as_str(), "is_error" | "isError" | "failed")
                    && value.as_bool() == Some(true))
                    || (key == "success" && value.as_bool() == Some(false))
                    || (matches!(key.as_str(), "status" | "outcome" | "result")
                        && value.as_str().is_some_and(|text| {
                            matches!(
                                text.to_ascii_lowercase().as_str(),
                                "error" | "failed" | "failure"
                            )
                        }))
            }) {
                return true;
            }
            map.values()
                .any(|item| payload_indicates_failure(item, depth + 1))
        }
        Value::Array(items) => items
            .iter()
            .any(|item| payload_indicates_failure(item, depth + 1)),
        _ => false,
    }
}

fn string_field(value: &Value, names: &[&str]) -> Option<String> {
    names
        .iter()
        .find_map(|name| value.get(*name)?.as_str().map(str::to_owned))
}
fn number_field(value: &Value, names: &[&str]) -> Option<u64> {
    names.iter().find_map(|name| value.get(*name)?.as_u64())
}

fn pane_identity(server: &ServerIdentity, pane: &str) -> Result<(String, u32), String> {
    let output = crate::command::new("tmux")
        .arg("-S")
        .arg(&server.socket_path)
        .args([
            "display-message",
            "-p",
            "-t",
            pane,
            "#{session_id}\u{1f}#{pane_pid}",
        ])
        .output()
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err("tmux pane is unavailable".into());
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let (session, pid) = text
        .trim()
        .split_once('\u{1f}')
        .ok_or("invalid tmux pane identity")?;
    Ok((
        session.to_owned(),
        pid.parse().map_err(|_| "invalid tmux pane pid")?,
    ))
}

fn spool_detached(
    paths: &Paths,
    server_key: &str,
    report: &DetachedAgentEventReport,
) -> io::Result<()> {
    let dir = paths.spool_for_server(server_key).join("detached");
    fs::create_dir_all(&dir)?;
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
    // Do not use provider-controlled IDs as filesystem paths.
    let path = dir.join(format!("{}.json", uuid::Uuid::new_v4()));
    atomic_write(
        &path,
        &serde_json::to_vec(report).map_err(io::Error::other)?,
    )
    .map_err(|error| io::Error::other(error.to_string()))
}

pub fn drain_detached_spool(
    paths: &Paths,
    server_key: &str,
    now: u64,
) -> Vec<DetachedAgentEventReport> {
    let dir = paths.spool_for_server(server_key).join("detached");
    let mut reports = Vec::new();
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|v| v.to_str()) != Some("json") {
                continue;
            }
            if let Some(report) = fs::read(&path)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<DetachedAgentEventReport>(&bytes).ok())
                .filter(|r| {
                    now.saturating_sub(r.occurred_at_unix_ms) <= SPOOL_TTL_MS
                        && r.occurred_at_unix_ms <= now.saturating_add(5_000)
                })
            {
                reports.push(report);
            }
            let _ = fs::remove_file(path);
        }
    }
    reports.sort_by_key(|r| r.occurred_at_unix_ms);
    reports
}

fn spool(paths: &Paths, server: &ServerIdentity, report: &AgentEventReport) -> io::Result<()> {
    let dir = paths.spool_for_server(&server.key);
    fs::create_dir_all(&dir)?;
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
    let path = dir.join(format!("{}.json", uuid::Uuid::new_v4()));
    atomic_write(
        &path,
        &serde_json::to_vec(report).map_err(io::Error::other)?,
    )
    .map_err(|error| io::Error::other(error.to_string()))
}

pub fn drain_spool(paths: &Paths, server_key: &str, now: u64) -> Vec<AgentEventReport> {
    let dir = paths.spool_for_server(server_key);
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut reports = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|v| v.to_str()) != Some("json") {
            continue;
        }
        let parsed = fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<AgentEventReport>(&bytes).ok());
        if let Some(report) =
            parsed.filter(|r| now.saturating_sub(r.occurred_at_unix_ms) <= SPOOL_TTL_MS)
        {
            reports.push(report);
        }
        let _ = fs::remove_file(path);
    }
    reports.sort_by_key(|r| r.occurred_at_unix_ms);
    reports
}

pub fn manage(action: &str, target: &str) -> Result<(), Box<dyn std::error::Error>> {
    let targets = HookTarget::parse(target)?;
    let mut check_failures = Vec::new();
    for target in targets {
        match action {
            "install" => install_one(target)?,
            "remove" => remove_one(target)?,
            "check" => {
                let report = check_one(target)?;
                println!("{}: {}", target.label(), report);
                if report != "ok" {
                    check_failures.push(format!("{} hooks: {report}", target.label()));
                }
            }
            _ => return Err(format!("unknown hooks action: {action}").into()),
        }
    }
    if check_failures.is_empty() {
        Ok(())
    } else {
        Err(check_failures.join("; ").into())
    }
}

pub fn check_all() -> Vec<(HookTarget, String)> {
    HookTarget::all()
        .into_iter()
        .map(|target| {
            let value = check_one(target).unwrap_or_else(|error| format!("invalid: {error}"));
            (target, value)
        })
        .collect()
}

fn install_one(target: HookTarget) -> Result<(), Box<dyn std::error::Error>> {
    match target {
        HookTarget::Claude => merge_json_hooks(
            &home()?.join(".claude/settings.json"),
            "claude",
            false,
            true,
        ),
        HookTarget::Traex => {
            let paths = trae_hook_paths()?;
            // Modern Trae CLI reads the CLI sidecar. Preserve the older IDE
            // sidecar when it exists, without creating it unnecessarily.
            merge_json_hooks(&paths[1], "trae", false, true)?;
            if paths[0] != paths[1] && paths[0].exists() {
                merge_json_hooks(&paths[0], "trae", false, true)?;
            }
            Ok(())
        }
        HookTarget::Codex => merge_codex(&codex_home()?.join("config.toml"), false),
        HookTarget::Opencode => {
            install_opencode(&config_home()?.join("opencode/plugins/tmux-agent-workbench.js"))
        }
    }
}

fn remove_one(target: HookTarget) -> Result<(), Box<dyn std::error::Error>> {
    match target {
        HookTarget::Claude => merge_json_hooks(
            &home()?.join(".claude/settings.json"),
            "claude",
            true,
            false,
        ),
        HookTarget::Traex => {
            let paths = trae_hook_paths()?;
            for path in paths {
                if path.exists() {
                    merge_json_hooks(&path, "trae", true, false)?;
                }
            }
            Ok(())
        }
        HookTarget::Codex => merge_codex(&codex_home()?.join("config.toml"), true),
        HookTarget::Opencode => {
            let path = config_home()?.join("opencode/plugins/tmux-agent-workbench.js");
            remove_opencode(&path)?;
            Ok(())
        }
    }
}

fn check_one(target: HookTarget) -> Result<String, Box<dyn std::error::Error>> {
    let (path, needle) = match target {
        HookTarget::Claude => (
            home()?.join(".claude/settings.json"),
            format!("hook ingest claude"),
        ),
        HookTarget::Traex => (trae_hook_path()?, format!("hook ingest trae")),
        HookTarget::Codex => (
            codex_home()?.join("config.toml"),
            "hook ingest codex".into(),
        ),
        HookTarget::Opencode => (
            config_home()?.join("opencode/plugins/tmux-agent-workbench.js"),
            HOOK_ID.into(),
        ),
    };
    if !path.exists() {
        return Ok("missing (run `tmux-agent-workbench hooks install all`)".into());
    }
    let content = fs::read_to_string(&path)?;
    if matches!(target, HookTarget::Claude | HookTarget::Traex) {
        let root: Value = serde_json::from_str(&content)?;
        let agent = if target == HookTarget::Claude {
            "claude"
        } else {
            "trae"
        };
        let Some(hooks) = root.get("hooks").and_then(Value::as_object) else {
            return Ok("missing hooks object".into());
        };
        let exact = json_events(agent).iter().all(|(event, _)| {
            hooks
                .get(*event)
                .and_then(Value::as_array)
                .is_some_and(|items| {
                    items
                        .iter()
                        .filter(|item| {
                            item.to_string().contains(&format!(
                                "tmux-agent-workbench hook ingest {agent} {event}"
                            ))
                        })
                        .count()
                        == 1
                })
        });
        if !exact {
            return Ok("missing or duplicate Workbench entries".into());
        }
        if target == HookTarget::Claude
            && (!content.contains("tmux-agent-workbench hook track claude start")
                || !content.contains("tmux-agent-workbench hook track claude end"))
        {
            return Ok("missing assistant session tracker".into());
        }
    }
    if target == HookTarget::Codex {
        let doc = content.parse::<DocumentMut>()?;
        if let Some(issue) = codex_hooks_issue(&doc, &path) {
            return Ok(issue.into());
        }
    }
    if target == HookTarget::Opencode {
        let tracker = opencode_tracker_path(&path);
        if !tracker.exists() || !fs::read_to_string(tracker)?.contains(HOOK_ID) {
            return Ok("missing assistant session tracker".into());
        }
        let v2 = opencode_v2_path(&path);
        if !v2.exists() || !fs::read_to_string(&v2)?.contains(HOOK_ID) {
            return Ok("missing OpenCode v2 plugin".into());
        }
        let tui = v2.with_file_name("tui.js");
        let manifest = v2.with_file_name("package.json");
        if !tui.exists() || !fs::read_to_string(tui)?.contains(HOOK_ID) {
            return Ok("missing OpenCode v2 session tracker".into());
        }
        let package = fs::read_to_string(manifest)
            .ok()
            .and_then(|content| serde_json::from_str::<Value>(&content).ok());
        if package
            .as_ref()
            .and_then(|value| value["exports"]["./tui"].as_str())
            != Some("./tui.js")
        {
            return Ok("missing OpenCode v2 tracker package entry".into());
        }
    }
    let count = content.matches(&needle).count();
    Ok(match count {
        0 => "missing (run `tmux-agent-workbench hooks install all`)".into(),
        1..=8 if target == HookTarget::Opencode && count != 1 => {
            "duplicate Workbench entries".into()
        }
        1..=8 => "ok".into(),
        _ => "duplicate Workbench entries".into(),
    })
}

fn trae_hook_paths() -> Result<[PathBuf; 2], Box<dyn std::error::Error>> {
    let root = std::env::var_os("TRAE_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or(home()?.join(".trae"));
    let cli = std::env::var_os("TRAECLI_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join("cli"));
    Ok([root.join("hooks.json"), cli.join("hooks.json")])
}

fn trae_hook_path() -> Result<PathBuf, Box<dyn std::error::Error>> {
    let paths = trae_hook_paths()?;
    Ok(paths[1].clone())
}

const EVENTS: [(&str, &str); 5] = [
    ("SessionStart", "SessionStart"),
    ("UserPromptSubmit", "UserPromptSubmit"),
    ("PermissionRequest", "PermissionRequest"),
    ("PostToolUse", "PostToolUse"),
    ("Stop", "Stop"),
];
const CLAUDE_FAILURE_EVENTS: [(&str, &str); 1] = [("PostToolUseFailure", "PostToolUseFailure")];

fn json_events(agent: &str) -> Vec<(&'static str, &'static str)> {
    let mut events = EVENTS.to_vec();
    if agent == "claude" {
        events.extend(CLAUDE_FAILURE_EVENTS);
    }
    events
}

fn merge_json_hooks(
    path: &Path,
    agent: &str,
    remove: bool,
    install: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut root = if path.exists() {
        serde_json::from_slice::<Value>(&fs::read(path)?)?
    } else {
        json!({})
    };
    let object = root
        .as_object_mut()
        .ok_or("hook config root must be an object")?;
    let hooks = object
        .entry("hooks")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or("hooks must be an object")?;
    for (key, event) in json_events(agent) {
        let list = hooks
            .entry(key)
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or("hook event must be an array")?;
        list.retain(|entry| {
            !entry
                .to_string()
                .contains("tmux-agent-workbench hook ingest")
        });
        if install && !remove {
            let mut commands = vec![
                json!({"type":"command","command":format!("tmux-agent-workbench hook ingest {agent} {event}"),"timeout":3}),
            ];
            if agent == "claude" && key == "SessionStart" {
                commands.push(json!({"type":"command","command":"tmux-agent-workbench hook track claude start","timeout":3}));
            }
            list.push(json!({"matcher":"*","hooks":commands,"_workbench":HOOK_ID}));
        }
    }
    if agent == "claude" {
        let list = hooks
            .entry("SessionEnd")
            .or_insert_with(|| json!([]))
            .as_array_mut()
            .ok_or("hook event must be an array")?;
        list.retain(|entry| {
            !entry
                .to_string()
                .contains("tmux-agent-workbench hook track claude end")
        });
        if install && !remove {
            list.push(json!({"matcher":"*","hooks":[{"type":"command","command":"tmux-agent-workbench hook track claude end","timeout":3}],"_workbench":HOOK_ID}));
        }
    }
    atomic_json(path, &root)
}

fn merge_codex(path: &Path, remove: bool) -> Result<(), Box<dyn std::error::Error>> {
    let text = if path.exists() {
        fs::read_to_string(path)?
    } else {
        String::new()
    };
    let mut doc = text.parse::<DocumentMut>()?;
    let hooks = doc
        .entry("hooks")
        .or_insert(Item::Table(Table::new()))
        .as_table_mut()
        .ok_or("hooks must be a table")?;
    // Remove an early pre-release representation if it is present.
    hooks.remove(HOOK_ID);
    for (key, event) in EVENTS {
        let item = hooks
            .entry(key)
            .or_insert(Item::ArrayOfTables(ArrayOfTables::new()));
        let entries = item
            .as_array_of_tables_mut()
            .ok_or("Codex hook event must be an array of tables")?;
        entries.retain(|entry| !codex_entry_is_workbench(entry));
        if !remove {
            let mut outer = Table::new();
            if key == "SessionStart" {
                outer["matcher"] =
                    Item::Value(TomlValue::from("startup|resume|clear|compact|fork"));
            }
            let mut commands = ArrayOfTables::new();
            let mut command = Table::new();
            command["type"] = Item::Value(TomlValue::from("command"));
            command["command"] = Item::Value(TomlValue::from(format!(
                "tmux-agent-workbench hook ingest codex {event}"
            )));
            command["timeout"] = Item::Value(TomlValue::from(3));
            commands.push(command);
            outer["hooks"] = Item::ArrayOfTables(commands);
            entries.push(outer);
        }
    }
    atomic_write(path, doc.to_string().as_bytes())
}

fn codex_hooks_issue(doc: &DocumentMut, path: &Path) -> Option<&'static str> {
    let Some(hooks) = doc.get("hooks").and_then(Item::as_table) else {
        return Some("installed but not trusted");
    };
    let Some(state) = hooks.get("state").and_then(Item::as_table) else {
        return Some("installed but not trusted");
    };
    for (event, _) in EVENTS {
        let Some(entries) = hooks.get(event).and_then(Item::as_array_of_tables) else {
            return Some("installed but not trusted");
        };
        let Some(index) = entries.iter().position(codex_entry_is_workbench) else {
            return Some("installed but not trusted");
        };
        let snake = event
            .chars()
            .enumerate()
            .fold(String::new(), |mut output, (index, ch)| {
                if ch.is_ascii_uppercase() && index > 0 {
                    output.push('_');
                }
                output.push(ch.to_ascii_lowercase());
                output
            });
        let key = format!("{}:{snake}:{index}:0", path.display());
        let Some(entry) = state.get(&key).and_then(Item::as_table) else {
            return Some("installed but not trusted");
        };
        if entry.get("trusted_hash").and_then(Item::as_str).is_none() {
            return Some("installed but not trusted");
        }
        if entry.get("enabled").and_then(Item::as_bool) == Some(false) {
            return Some("installed but disabled");
        }
    }
    None
}

fn codex_entry_is_workbench(entry: &Table) -> bool {
    entry
        .get("hooks")
        .and_then(Item::as_array_of_tables)
        .is_some_and(|commands| {
            commands.iter().any(|command| {
                command
                    .get("command")
                    .and_then(Item::as_str)
                    .is_some_and(|value| value.contains("tmux-agent-workbench hook ingest"))
            })
        })
}

fn install_opencode(path: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let tracker = opencode_tracker_path(path);
    let v2 = opencode_v2_path(path);
    let tui = v2.with_file_name("tui.js");
    let manifest = v2.with_file_name("package.json");
    for candidate in [
        path,
        tracker.as_path(),
        v2.as_path(),
        tui.as_path(),
        manifest.as_path(),
    ] {
        if candidate.exists() && !fs::read_to_string(candidate)?.contains(HOOK_ID) {
            return Err(format!(
                "refusing to replace non-Workbench plugin {}",
                candidate.display()
            )
            .into());
        }
    }
    let content = include_str!("../lib/opencode-workbench.js");
    // Preserve the upstream tracker body while exporting an entry point each
    // OpenCode generation can load. V2 tracks the actual foreground TUI route
    // separately, since its server receives events for background sessions too.
    let tracker_source = include_str!("../lib/assistant-sessions/hooks/opencode-session-track.js");
    if !tracker_source.contains("export const SessionTracker =") {
        return Err(
            "OpenCode tracker entry point changed; refusing incompatible installation".into(),
        );
    }
    let tracker_source =
        tracker_source.replacen("export const SessionTracker =", "const SessionTracker =", 1);
    let tracker_content = format!(
        "// {HOOK_ID}\n{tracker_source}\nexport default {{ id: \"workbench-tracker-v1-compat\", server: SessionTracker, setup: async () => {{}} }};\n"
    );
    atomic_write(path, content.as_bytes())?;
    atomic_write(&tracker, tracker_content.as_bytes())?;
    atomic_write(
        &v2,
        include_str!("../lib/opencode-workbench-v2.js").as_bytes(),
    )?;
    atomic_write(
        &tui,
        include_str!("../lib/opencode-session-track-v2.js").as_bytes(),
    )?;
    atomic_write(
        &manifest,
        b"{\n  \"name\": \"tmux-agent-workbench-v1\",\n  \"type\": \"module\",\n  \"exports\": { \".\": \"./index.js\", \"./tui\": \"./tui.js\" }\n}\n",
    )
}

fn opencode_tracker_path(path: &Path) -> PathBuf {
    path.with_file_name("tmux-agent-workbench-resurrect.js")
}

fn opencode_v2_path(path: &Path) -> PathBuf {
    path.with_file_name("tmux-agent-workbench-v2")
        .join("index.js")
}

fn remove_opencode(path: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let tracker = opencode_tracker_path(path);
    let v2 = opencode_v2_path(path);
    let tui = v2.with_file_name("tui.js");
    let manifest = v2.with_file_name("package.json");
    for candidate in [
        path,
        tracker.as_path(),
        v2.as_path(),
        tui.as_path(),
        manifest.as_path(),
    ] {
        if candidate.exists() && fs::read_to_string(candidate)?.contains(HOOK_ID) {
            fs::remove_file(candidate)?;
        }
    }
    if let Some(directory) = v2.parent() {
        if directory.exists() {
            let _ = fs::remove_dir(directory);
        }
    }
    Ok(())
}

fn atomic_json(path: &Path, value: &Value) -> Result<(), Box<dyn std::error::Error>> {
    let mut bytes = serde_json::to_vec_pretty(value)?;
    bytes.push(b'\n');
    atomic_write(path, &bytes)
}
fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), Box<dyn std::error::Error>> {
    let parent = path.parent().ok_or("path has no parent")?;
    fs::create_dir_all(parent)?;
    let temp = parent.join(format!(
        ".tmux-agent-workbench-{}.tmp",
        uuid::Uuid::new_v4()
    ));
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&temp)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    fs::rename(temp, path)?;
    Ok(())
}
fn home() -> Result<PathBuf, String> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or("HOME unavailable".into())
}
fn config_home() -> Result<PathBuf, String> {
    Ok(std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .unwrap_or(home()?.join(".config")))
}
fn codex_home() -> Result<PathBuf, String> {
    Ok(std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .unwrap_or(home()?.join(".codex")))
}
fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn read_stdin() -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    // Tool results may exceed a screen capture budget. Truncating the JSON
    // drops the entire lifecycle event; only the small report is forwarded.
    io::stdin().read_to_end(&mut bytes)?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_install_is_idempotent_preserves_foreign_hooks_and_removes_exactly_ours() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("settings.json");
        atomic_write(&path, br#"{"theme":"dark","hooks":{"Stop":[{"hooks":[{"type":"command","command":"peon-ping"}]}]}}"#).unwrap();
        merge_json_hooks(&path, "claude", false, true).unwrap();
        merge_json_hooks(&path, "claude", false, true).unwrap();
        let installed = fs::read_to_string(&path).unwrap();
        assert_eq!(installed.matches("hook ingest claude Stop").count(), 1);
        assert_eq!(installed.matches("hook track claude start").count(), 1);
        assert_eq!(installed.matches("hook track claude end").count(), 1);
        assert!(installed.contains("peon-ping"));
        assert!(installed.contains("\"theme\": \"dark\""));
        merge_json_hooks(&path, "claude", true, false).unwrap();
        let removed = fs::read_to_string(&path).unwrap();
        assert!(!removed.contains("tmux-agent-workbench hook ingest"));
        assert!(!removed.contains("tmux-agent-workbench hook track claude"));
        assert!(removed.contains("peon-ping"));
    }

    #[test]
    fn opencode_install_includes_tracker_and_preserves_foreign_files() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("tmux-agent-workbench.js");
        let tracker = opencode_tracker_path(&path);
        let v2 = opencode_v2_path(&path);
        let tui = v2.with_file_name("tui.js");
        let manifest = v2.with_file_name("package.json");
        install_opencode(&path).unwrap();
        install_opencode(&path).unwrap();
        assert!(
            fs::read_to_string(&tracker)
                .unwrap()
                .contains("SessionTracker")
        );
        assert!(
            !fs::read_to_string(&tracker)
                .unwrap()
                .contains("export const SessionTracker")
        );
        assert!(fs::read_to_string(&v2).unwrap().contains("standaloneOwner"));
        assert!(fs::read_to_string(&tui).unwrap().contains("router.current"));
        assert!(fs::read_to_string(&manifest).unwrap().contains("./tui"));
        remove_opencode(&path).unwrap();
        assert!(
            !path.exists()
                && !tracker.exists()
                && !v2.exists()
                && !tui.exists()
                && !manifest.exists()
        );
        fs::create_dir_all(tui.parent().unwrap()).unwrap();
        fs::write(&tui, "user TUI plugin").unwrap();
        assert!(install_opencode(&path).is_err());
        remove_opencode(&path).unwrap();
        assert_eq!(fs::read_to_string(&tui).unwrap(), "user TUI plugin");
        fs::remove_file(&tui).unwrap();
        fs::write(&tracker, "user plugin").unwrap();
        assert!(install_opencode(&path).is_err());
        remove_opencode(&path).unwrap();
        assert_eq!(fs::read_to_string(tracker).unwrap(), "user plugin");
    }

    #[test]
    fn codex_merge_preserves_unknown_config_and_is_idempotent() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("config.toml");
        atomic_write(&path, b"model = \"gpt-test\"\n[features]\nfoo = true\n").unwrap();
        merge_codex(&path, false).unwrap();
        merge_codex(&path, false).unwrap();
        let installed = fs::read_to_string(&path).unwrap();
        assert_eq!(installed.matches("hook ingest codex Stop").count(), 1);
        assert_eq!(installed.matches("hook ingest codex").count(), 5);
        assert_eq!(
            installed
                .matches("matcher = \"startup|resume|clear|compact|fork\"")
                .count(),
            1
        );
        assert!(installed.contains("model = \"gpt-test\""));
        assert!(installed.contains("foo = true"));
        merge_codex(&path, true).unwrap();
        let removed = fs::read_to_string(&path).unwrap();
        assert!(!removed.contains(HOOK_ID));
        assert!(removed.contains("model = \"gpt-test\""));
    }

    #[test]
    fn codex_checker_distinguishes_disabled_from_untrusted_hooks() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("config.toml");
        merge_codex(&path, false).unwrap();
        let mut doc = fs::read_to_string(&path)
            .unwrap()
            .parse::<DocumentMut>()
            .unwrap();
        let hooks = doc["hooks"].as_table_mut().unwrap();
        let mut state = Table::new();
        for (event, _) in EVENTS {
            let snake = event
                .chars()
                .enumerate()
                .fold(String::new(), |mut output, (index, ch)| {
                    if ch.is_ascii_uppercase() && index > 0 {
                        output.push('_');
                    }
                    output.push(ch.to_ascii_lowercase());
                    output
                });
            let key = format!("{}:{snake}:0:0", path.display());
            let mut entry = Table::new();
            entry["trusted_hash"] = Item::Value(TomlValue::from("sha256:test"));
            state[&key] = Item::Table(entry);
        }
        hooks["state"] = Item::Table(state);
        assert_eq!(codex_hooks_issue(&doc, &path), None);

        let key = format!("{}:post_tool_use:0:0", path.display());
        doc["hooks"]["state"][&key]["enabled"] = Item::Value(TomlValue::from(false));
        assert_eq!(
            codex_hooks_issue(&doc, &path),
            Some("installed but disabled")
        );

        doc["hooks"]["state"][&key]
            .as_table_mut()
            .unwrap()
            .remove("trusted_hash");
        assert_eq!(
            codex_hooks_issue(&doc, &path),
            Some("installed but not trusted")
        );
    }

    #[test]
    fn malformed_config_fails_without_replacing_it() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("settings.json");
        atomic_write(&path, b"{broken").unwrap();
        assert!(merge_json_hooks(&path, "claude", false, true).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"{broken");
    }

    #[test]
    fn identical_invocations_are_distinct_but_explicit_ids_are_preserved() {
        let payload = json!({"session_id":"thread", "thread_name":"test"});
        let first = detached_report_from_payload(AgentKind::Codex, "Stop", &payload).unwrap();
        let second = detached_report_from_payload(AgentKind::Codex, "Stop", &payload).unwrap();
        assert_ne!(first.event_id, second.event_id);
        let explicit = json!({"session_id":"thread", "thread_name":"test", "event_id":"stable", "agent_pid":42});
        let report = detached_report_from_payload(AgentKind::Codex, "Stop", &explicit).unwrap();
        assert_eq!(report.event_id, "stable");
        assert_eq!(report.agent_pid, Some(42));
        assert!(
            detached_report_from_payload(AgentKind::Codex, "Stop", &json!({"cwd":"/tmp"})).is_err()
        );
    }

    #[test]
    fn detached_transport_timeout_queues_the_original_event() {
        use std::os::unix::net::UnixListener;
        let temp = tempfile::tempdir().unwrap();
        let paths = Paths {
            config_dir: temp.path().into(),
            state_dir: temp.path().into(),
            cache_dir: temp.path().into(),
            runtime_dir: temp.path().into(),
        };
        let listener = UnixListener::bind(paths.socket_for_server("test")).unwrap();
        let (completed, wait_for_completion) = std::sync::mpsc::channel();
        let receiver = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let request = crate::ipc::read_request(&stream).unwrap();
            // Keep the connection open without replying until ingestion times out.
            // A fixed sleep can race socket timeout rounding and runner scheduling.
            wait_for_completion
                .recv_timeout(Duration::from_secs(10))
                .unwrap();
            let _ = crate::ipc::write_response(
                &stream,
                &crate::ipc::Response::success(request.id, json!({"accepted":true})),
            );
            serde_json::from_value::<DetachedAgentEventReport>(request.params).unwrap()
        });
        ingest_detached(
            &paths,
            AgentKind::Codex,
            "Stop",
            br#"{"session_id":"thread","thread_name":"test","event_id":"stop"}"#,
        )
        .unwrap();
        completed.send(()).unwrap();
        let received = receiver.join().unwrap();
        assert_eq!(
            drain_detached_spool(&paths, "test", now_ms()),
            vec![received]
        );
    }

    #[test]
    fn detached_spool_retains_identity_orders_and_expires_events() {
        let temp = tempfile::tempdir().unwrap();
        let paths = Paths {
            config_dir: temp.path().into(),
            state_dir: temp.path().into(),
            cache_dir: temp.path().into(),
            runtime_dir: temp.path().join("run"),
        };
        let report = |at| {
            detached_report_from_payload(
                AgentKind::Codex,
                "Stop",
                &json!({"session_id":"thread", "thread_name":"test", "agent_pid":42,
                "occurred_at_unix_ms":at}),
            )
            .unwrap()
        };
        let first = report(35_000);
        let second = report(36_000);
        for r in [&second, &first, &report(1), &report(100_000)] {
            spool_detached(&paths, "server", r).unwrap();
        }
        let drained = drain_detached_spool(&paths, "server", 40_000);
        assert_eq!(drained, vec![first, second]);
        assert!(drain_detached_spool(&paths, "server", 40_000).is_empty());
    }

    #[test]
    fn event_mapping_covers_all_native_lifecycle_sources() {
        assert_eq!(
            map_event("UserPromptSubmit").unwrap(),
            AgentEventType::Working
        );
        assert_eq!(
            map_event("permission.asked").unwrap(),
            AgentEventType::Permission
        );
        assert_eq!(map_event("PostToolUse").unwrap(), AgentEventType::Activity);
        assert_eq!(map_event("session.idle").unwrap(), AgentEventType::Stop);
        assert_eq!(map_event("session.error").unwrap(), AgentEventType::Error);
        assert!(payload_indicates_failure(
            &serde_json::json!({"tool_response":{"success":false}}),
            0
        ));
        assert!(!payload_indicates_failure(
            &serde_json::json!({"tool_response":{"success":true}}),
            0
        ));
    }
}
