use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};

use super::*;

pub(super) struct Session<'a> {
    pub agent: &'a AgentSnapshot,
    pub thread: Uuid,
    pub(super) native_id: String,
    socket: Option<PathBuf>,
    pub(super) native_antigravity: Option<NativeAntigravity>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SessionMarker {
    id: String,
    pub(super) native_id: Option<String>,
    pid: u32,
    started_at: u64,
}

#[derive(Clone, Deserialize, serde::Serialize, PartialEq, Eq)]
pub(super) struct NativeAntigravity {
    pub(super) provider_id: String,
    pub(super) mode: String,
    pub(super) id: String,
}

#[derive(Deserialize)]
struct NativeAntigravityMarker {
    product: String,
    managed: bool,
    pid: u32,
    started_at_ticks: u64,
    proc_start_ticks: u64,
    pane: String,
    conversation_id: String,
    resume_expected: Option<String>,
    resume_permission_ready: Option<bool>,
    workbench_id: Option<String>,
    cycle_mode: String,
    model: Option<NativeAntigravityModel>,
}

#[derive(Deserialize)]
struct NativeAntigravityModel {
    id: String,
}

pub(super) fn native_antigravity(
    paths: &Paths,
    agent: &AgentSnapshot,
) -> Option<NativeAntigravity> {
    if !cfg!(target_os = "linux") || agent.kind != AgentKind::Antigravity {
        return None;
    }
    let process = agent.process.as_ref()?;
    let directory = paths.state_dir.join("agy-live");
    let path = directory.join(format!("{}.json", process.pid));
    if !private_path(&directory, |kind| kind.is_dir())
        || !private_path(&path, |kind| kind.is_file())
    {
        return None;
    }
    let mut content = Vec::new();
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?
        .take(16_385)
        .read_to_end(&mut content)
        .ok()?;
    if content.len() > 16_384 {
        return None;
    }
    let marker: NativeAntigravityMarker = serde_json::from_slice(&content).ok()?;
    if marker.product != "antigravity"
        || !marker.managed
        || marker.pid != process.pid
        || marker.started_at_ticks != process.started_at_ticks
        || Some(marker.proc_start_ticks)
            != crate::process::read_proc_start_ticks(sysinfo::Pid::from_u32(process.pid))
        || marker.pane != agent.target.pane_id
        || marker
            .resume_expected
            .as_ref()
            .is_some_and(|expected| expected != &marker.conversation_id)
        || uuid::Uuid::parse_str(&marker.conversation_id).is_err()
        || marker.workbench_id.is_some()
            && marker.resume_expected.as_deref() != Some(&marker.conversation_id)
        || marker.resume_permission_ready == Some(false)
        || marker.model.is_none_or(|model| model.id.trim().is_empty())
    {
        return None;
    }
    let id = marker
        .workbench_id
        .unwrap_or_else(|| marker.conversation_id.clone());
    uuid::Uuid::parse_str(&id).ok()?;
    let argv = fs::read(format!("/proc/{}/cmdline", marker.pid)).ok()?;
    let mode = if argv
        .split(|byte| *byte == 0)
        .any(|arg| arg == b"--dangerously-skip-permissions")
    {
        "yolo".into()
    } else {
        match marker.cycle_mode.as_str() {
            "default" | "accept-edits" | "auto" | "plan" => marker.cycle_mode,
            _ => return None,
        }
    };
    Some(NativeAntigravity {
        id,
        provider_id: marker.conversation_id,
        mode,
    })
}

fn private_path(path: &Path, matches_kind: impl FnOnce(fs::FileType) -> bool) -> bool {
    fs::symlink_metadata(path).is_ok_and(|metadata| {
        matches_kind(metadata.file_type())
            && metadata.uid() == unsafe { libc::geteuid() }
            && metadata.mode() & 0o077 == 0
    })
}

pub(super) fn local_session(
    paths: &Paths,
    agent: &AgentSnapshot,
) -> Option<(SessionMarker, PathBuf)> {
    let profile = match agent.kind {
        AgentKind::Antigravity => "agy-acp",
        AgentKind::Dsh => "dsh-live",
        AgentKind::Pi => "pi-live",
        _ => return None,
    };
    let process = agent.process.as_ref()?;
    let directory = paths.state_dir.join(profile);
    let marker_path = directory.join(format!("{}.json", process.pid));
    let socket = directory.join(format!("{}.sock", process.pid));
    if !private_path(&directory, |kind| kind.is_dir())
        || !private_path(&marker_path, |kind| kind.is_file())
        || !private_path(&socket, |kind| kind.is_socket())
    {
        return None;
    }
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(marker_path)
        .ok()?;
    let mut content = Vec::new();
    file.take(16_385).read_to_end(&mut content).ok()?;
    if content.len() > 16_384 {
        return None;
    }
    let marker: SessionMarker = serde_json::from_slice(&content).ok()?;
    (marker.pid == process.pid
        && marker
            .started_at
            .abs_diff(process.started_at_ticks.saturating_mul(1000))
            < 3000
        && agent
            .verified_session_id
            .as_deref()
            .is_none_or(|observed| observed == marker.id))
    .then_some((marker, socket))
}

pub(crate) fn observed_thread(paths: &Paths, agent: &AgentSnapshot) -> Option<Uuid> {
    if matches!(
        agent.kind,
        AgentKind::Antigravity | AgentKind::Dsh | AgentKind::Pi
    ) {
        if let Some((marker, _)) = local_session(paths, agent) {
            agent.kind.workflow_thread(&marker.id)
        } else {
            agent
                .kind
                .workflow_thread(&native_antigravity(paths, agent)?.id)
        }
    } else {
        agent
            .kind
            .workflow_thread(agent.verified_session_id.as_deref()?)
    }
}

impl<'a> Session<'a> {
    pub(super) fn verify(paths: &Paths, agent: &'a AgentSnapshot) -> Option<Self> {
        if !live(agent) || !interactive(agent) || agent.relay_focus.is_some() {
            return None;
        }
        let mut native_antigravity_session = None;
        let (native_id, socket) = match agent.kind {
            AgentKind::Antigravity | AgentKind::Dsh | AgentKind::Pi => {
                if let Some((marker, socket)) = local_session(paths, agent) {
                    (marker.id, Some(socket))
                } else {
                    let native = native_antigravity(paths, agent)?;
                    let id = native.id.clone();
                    native_antigravity_session = Some(native);
                    (id, None)
                }
            }
            _ => (agent.verified_session_id.clone()?, None),
        };
        let thread = agent.kind.workflow_thread(&native_id)?;
        Some(Self {
            agent,
            thread,
            native_id,
            socket,
            native_antigravity: native_antigravity_session,
        })
    }

    pub(super) fn by_pane(paths: &Paths, snapshot: &'a Snapshot, role: &PaneRole) -> Option<Self> {
        if role.dead {
            return None;
        }
        let mut agents = snapshot.agents.iter().filter(|agent| {
            live(agent)
                && agent.target.session_id == role.session
                && agent.target.window_id == role.window
                && agent.target.pane_id == role.pane
        });
        let agent = agents.next().filter(|_| agents.next().is_none())?;
        Self::verify(paths, agent)
    }

    pub(super) fn by_thread(paths: &Paths, snapshot: &'a Snapshot, thread: Uuid) -> Option<Self> {
        let mut matches = snapshot
            .agents
            .iter()
            .filter(|agent| live(agent) && observed_thread(paths, agent) == Some(thread))
            .filter_map(|agent| Self::verify(paths, agent));
        matches.next().filter(|_| matches.next().is_none())
    }

    pub(super) fn require_delivery(&self) -> Result<(), String> {
        match self.agent.reason_category.as_deref() {
            Some("authentication") => {
                return Err(format!(
                    "Sign in to {} on this node, then retry.",
                    self.agent.kind.display_name()
                ));
            }
            Some("account_ineligible") => {
                return Err(format!(
                    "{} reported that this account is ineligible. Choose an available Agent on this node.",
                    self.agent.kind.display_name()
                ));
            }
            _ => {}
        }
        if self.agent.needs_hook_review() {
            return Err(format!(
                "Finish the Codex hook review in terminal {} and retry.",
                self.agent.target.pane_id
            ));
        }
        if matches!(self.agent.kind, AgentKind::Claude | AgentKind::Opencode)
            && !crate::menu_context::executable("node")
        {
            return Err(
                "Install Node.js on the Agent's node to deliver Workbench notifications.".into(),
            );
        }
        Ok(())
    }

    pub(super) fn local_status(&self) -> Result<Value, String> {
        let socket = self
            .socket
            .as_ref()
            .ok_or("the Agent session has no local socket")?;
        let pid = self
            .agent
            .process
            .as_ref()
            .ok_or("the Agent process changed")?
            .pid;
        local_request(
            socket,
            pid,
            &json!({"method": "status", "thread": self.native_id}),
            || Ok(()),
        )
    }

    pub(super) fn send(
        &self,
        paths: &Paths,
        server: &ServerIdentity,
        body: &str,
        delivery: Option<&str>,
    ) -> Result<(), String> {
        self.send_after(paths, server, body, delivery, || Ok(()))
    }

    pub(super) fn send_after(
        &self,
        paths: &Paths,
        server: &ServerIdentity,
        body: &str,
        delivery: Option<&str>,
        before_send: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        self.require_delivery()?;
        super::auto_close::require_receiving(paths, self)?;
        let moved = "the recipient Agent moved or is unavailable; retry after Workbench refreshes";
        let live_target = crate::task_placement::target(server, &self.agent.target.pane_id)?;
        if live_target.session_id != self.agent.target.session_id
            || live_target.window_id != self.agent.target.window_id
            || !interactive(self.agent)
            || self.agent.needs_hook_review()
        {
            return Err(moved.into());
        }
        if let Some(socket) = &self.socket {
            let request = json!({
                "method": "send", "thread": self.native_id, "text": body,
                "deliveryId": delivery, "images": [],
            });
            let pid = self.agent.process.as_ref().ok_or(moved)?.pid;
            return local_request(socket, pid, &request, before_send).and_then(|reply| {
                if reply["accepted"] == true {
                    Ok(())
                } else {
                    Err("finish the terminal draft or wait for the Agent's active turn".into())
                }
            });
        }
        if self.native_antigravity.is_some() {
            let process = self.agent.process.as_ref().ok_or(moved)?;
            let helper = super::live_readback_helper()
                .ok_or("The Antigravity terminal bridge is unavailable")?;
            let tmux = Tmux::new(server.clone());
            let cwd = super::tmux(
                &tmux,
                &[
                    "display-message",
                    "-p",
                    "-t",
                    &live_target.pane_id,
                    "#{pane_current_path}",
                ],
            )?;
            let request = json!({"action": "nativeAgyDeliver", "state": paths.state_dir, "socket": server.socket_path,
                "cwd": cwd, "pane": live_target.pane_id, "session": live_target.session_id, "window": live_target.window_id,
                "pid": process.pid, "startedAt": process.started_at_ticks, "procStart": process.proc_start_ticks,
                "thread": self.native_id, "text": body, "deduplicate": delivery.is_some(), "confirm": true});
            before_send()?;
            let reply = super::executor_readback_request(&helper, &paths.state_dir, &request);
            return if reply
                .as_ref()
                .is_some_and(|value| value["accepted"] == true && value["ordinal"].is_number())
            {
                Ok(())
            } else {
                Err("Antigravity did not confirm this delivery. Check the terminal before retrying.".into())
            };
        }
        if matches!(self.agent.kind, AgentKind::Codex | AgentKind::Trae) {
            let fingerprint = self.agent.process.as_ref().ok_or(moved)?;
            let executable = &fingerprint.executable;
            let environment = process::agent_environment(
                &AgentProcess {
                    kind: self.agent.kind,
                    fingerprint: fingerprint.clone(),
                    resume_session_id: None,
                },
                QUEUE_ENVIRONMENT,
            )
            .ok_or(moved)?;
            let program = if self.agent.kind == AgentKind::Codex {
                if is_native_codex_path(executable) {
                    executable
                } else {
                    "codex"
                }
            } else if Path::new(executable)
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| {
                    matches!(name, "trae" | "traex" | "traecli")
                        || name.starts_with("traecli-")
                        || name.starts_with("traex-")
                })
                && Path::new(executable).is_file()
            {
                executable
            } else {
                "traex"
            };
            if self.agent.kind == AgentKind::Codex
                && delivery.is_some()
                && already_queued(&self.native_id, body, &environment)
            {
                return Ok(());
            }
            // Do not fall through to the sender's profile when the receiving
            // terminal has deliberately selected a different CLI home.
            before_send()?;
            return queue_with(
                program,
                &self.native_id,
                body,
                &environment,
                self.agent.kind,
            );
        }
        let dir = paths.state_dir.join("terminal-notices");
        crate::status_menu::install_terminal_helper(
            &dir,
            "terminal-composer.mjs",
            include_bytes!("../../web/terminal-composer.mjs"),
        )
        .map_err(|error| error.to_string())?;
        let helper = crate::status_menu::install_terminal_helper(
            &dir,
            "terminal-notice.mjs",
            include_bytes!("../../web/terminal-notice.mjs"),
        )
        .map_err(|error| error.to_string())?;
        let kind = match self.agent.kind {
            AgentKind::Claude => "claude",
            AgentKind::Opencode => "opencode",
            _ => return Err("this Agent has no Workbench notification transport".into()),
        };
        before_send()?;
        let output = crate::manager_session::command_output(
            crate::command::new("node")
                .arg(helper)
                .arg(&server.socket_path)
                .args([
                    &live_target.session_id,
                    &live_target.window_id,
                    &live_target.pane_id,
                ])
                .args([kind, body]),
            Duration::from_secs(6),
        )
        .map_err(|error| error.to_string())?;
        if output.status.success() {
            Ok(())
        } else {
            Err("finish the terminal draft or wait for the Agent's active turn".into())
        }
    }
}

fn already_queued(thread: &str, body: &str, environment: &[(String, String)]) -> bool {
    use sha2::{Digest, Sha256};
    let Some(web_dir) = std::env::var_os("TMUX_AGENT_WORKBENCH_WEB_DIR") else {
        return false;
    };
    let helper = Path::new(&web_dir).join("queued-notice.mjs");
    if !helper.is_file() {
        return false;
    }
    let digest = format!("{:x}", Sha256::digest(body.as_bytes()));
    let node = std::env::var("TMUX_AGENT_WORKBENCH_NODE").unwrap_or_else(|_| "node".into());
    let mut command = queue_command(&node, environment);
    command.arg(helper).arg(thread).arg(digest);
    crate::manager_session::command_output(&mut command, Duration::from_secs(4))
        .is_ok_and(|output| output.status.success())
}

fn local_request(
    socket: &Path,
    pid: u32,
    message: &Value,
    before_send: impl FnOnce() -> Result<(), String>,
) -> Result<Value, String> {
    let unavailable = "the Agent session did not confirm receipt; retry when it is available";
    if !private_path(socket, |kind| kind.is_socket()) {
        return Err(unavailable.into());
    }
    let mut connection = UnixStream::connect(socket).map_err(|_| unavailable)?;
    if !socket_owner_matches(&connection, pid) {
        return Err(unavailable.into());
    }
    connection
        .set_read_timeout(Some(Duration::from_secs(4)))
        .map_err(|_| unavailable)?;
    connection
        .set_write_timeout(Some(Duration::from_secs(4)))
        .map_err(|_| unavailable)?;
    before_send()?;
    serde_json::to_writer(&mut connection, message).map_err(|_| unavailable)?;
    connection.write_all(b"\n").map_err(|_| unavailable)?;
    let mut response = String::new();
    BufReader::new(connection)
        .take(16_385)
        .read_line(&mut response)
        .map_err(|_| unavailable)?;
    serde_json::from_str(&response).map_err(|_| unavailable.into())
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn socket_owner_matches(connection: &UnixStream, pid: u32) -> bool {
    crate::ipc::peer_pid(connection) == Some(pid)
}

#[cfg(not(any(target_os = "linux", target_os = "android")))]
fn socket_owner_matches(_connection: &UnixStream, _pid: u32) -> bool {
    // The private socket, process start time and session marker have already
    // been verified. Linux can additionally compare the accepting process PID.
    true
}
