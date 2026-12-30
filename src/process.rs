use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};

use sysinfo::{Pid, Process, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

use crate::model::{AgentKind, ProcessFingerprint};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentProcess {
    pub kind: AgentKind,
    pub fingerprint: ProcessFingerprint,
    pub resume_session_id: Option<String>,
}

/// Android denies /proc/stat. sysinfo 0.37's boot-time fallback returns the
/// current uptime, making Process::start_time() change between inventories.
/// Use the kernel's immutable start ticks there, including for live checks.
pub(crate) fn process_started_at(process: &Process) -> u64 {
    #[cfg(target_os = "android")]
    {
        read_proc_start_ticks(process.pid()).unwrap_or(0)
    }
    #[cfg(not(target_os = "android"))]
    {
        process.start_time()
    }
}

pub(crate) fn read_proc_start_ticks(pid: Pid) -> Option<u64> {
    std::fs::read_to_string(format!("/proc/{pid}/stat"))
        .ok()
        .and_then(|stat| proc_start_ticks(&stat))
}

fn proc_start_ticks(stat: &str) -> Option<u64> {
    // comm may contain spaces and ')'; field 3 starts after the final ')'.
    let mut fields = stat.rsplit_once(')')?.1.split_whitespace();
    if matches!(fields.next()?, "Z" | "X" | "x") {
        return None;
    }
    fields
        .nth(18)?
        .parse::<u64>()
        .ok()
        .filter(|ticks| *ticks > 0)
}

pub(crate) fn uses_wsl1_proc_clock() -> bool {
    #[cfg(target_os = "linux")]
    {
        static WSL1: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
        // WSL 1's synthesized boot epoch can differ between readers. The
        // Linux start counter itself is stable for the life of the process.
        *WSL1.get_or_init(|| {
            std::fs::read_to_string("/proc/sys/kernel/osrelease").is_ok_and(|release| {
                release
                    .trim_end()
                    .to_ascii_lowercase()
                    .ends_with("-microsoft")
            })
        })
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

pub(crate) fn live_identity_ticks(process: &Process, expected: &ProcessFingerprint) -> Option<u64> {
    if expected.proc_start_ticks.is_some() {
        read_proc_start_ticks(process.pid())
    } else {
        Some(process_started_at(process)).filter(|ticks| *ticks > 0)
    }
}

/// Noninteractive jobs may still contribute status, but cannot accept TUI commands.
pub(crate) fn accepts_terminal_input(agent: &AgentProcess) -> bool {
    matches_live_process(agent, |process| {
        interactive_command(agent.kind, process.cmd())
    })
}

pub(crate) fn is_live_agent(agent: &AgentProcess) -> bool {
    matches_live_process(agent, |_| true)
}

/// ACP pane titles belong to the wrapper, not a native AGY that later reused
/// its pane. Check the current process before trusting those titles.
pub(crate) fn is_antigravity_workbench_wrapper(agent: &AgentProcess) -> bool {
    agent.kind == AgentKind::Antigravity
        && matches_live_process(agent, |process| {
            crate::dsh::is_antigravity_workbench_process(process.cmd())
        })
}

/// Whole-pane closes also support foreground CLIs whose state is verified from the pane.
pub(crate) fn can_close_foreground(agent: &AgentProcess) -> bool {
    foreground_ids_for_pids(&[agent.fingerprint.pid]).contains(&agent.fingerprint.pid)
        && matches_live_process(agent, |process| match agent.kind {
            AgentKind::Dsh => crate::dsh::is_workbench_process(process.cmd()),
            AgentKind::Pi | AgentKind::Antigravity => !process.cmd().iter().skip(1).any(|arg| {
                let arg = arg.to_string_lossy();
                matches!(arg.as_ref(), "-p" | "--print" | "--prompt" | "--mode")
                    || arg.starts_with("--print=")
                    || arg.starts_with("--prompt=")
                    || arg.starts_with("--mode=")
            }),
            _ => interactive_command(agent.kind, process.cmd()),
        })
}

pub(crate) fn accepts_workflow_commands(agent: &AgentProcess) -> bool {
    let aliases = agent_aliases();
    matches_live_process(agent, |process| {
        identify(process, &aliases) == Some(agent.kind)
            && workflow_command(agent.kind, process.cmd())
    })
}

fn sandbox_tool_helper(kind: AgentKind, args: &[std::ffi::OsString]) -> bool {
    matches!(kind, AgentKind::Codex | AgentKind::Trae)
        && args
            .first()
            .and_then(|arg| Path::new(arg).file_name())
            .is_some_and(|name| name == "codex-linux-sandbox" || name == "trae-linux-sandbox")
        && args
            .get(1)
            .is_some_and(|arg| arg == "--sandbox-policy-cwd" || arg == "--daemon-control-directory")
}

fn antigravity_acp_command(args: &[std::ffi::OsString]) -> bool {
    match args.get(1..) {
        Some([command, ..]) if command == "acp" => true,
        Some([option, command, ..]) => {
            option == "--dangerously-skip-permissions" && command == "acp"
        }
        _ => false,
    }
}

fn antigravity_native_workbench_command(args: &[std::ffi::OsString]) -> bool {
    if !cfg!(target_os = "linux") {
        return false;
    }
    let [_, option, data, tail @ ..] = args else {
        return false;
    };
    if option != "--settings"
        || tail.iter().any(|argument| {
            let value = argument.to_string_lossy();
            matches!(
                value.as_ref(),
                "acp" | "server" | "models" | "login" | "-p" | "--prompt"
            ) || value.starts_with("--prompt=")
        })
    {
        return false;
    }
    let Ok(paths) = crate::paths::Paths::discover_read_only() else {
        return false;
    };
    let recorder = paths.state_dir.join("agy-live/status.mjs");
    let Some(recorder) = recorder.to_str() else {
        return false;
    };
    let Some(data) = data
        .to_str()
        .and_then(|value| serde_json::from_str::<serde_json::Value>(value).ok())
    else {
        return false;
    };
    let statusline = &data["statusLine"];
    let Some(command) = statusline["command"]
        .as_str()
        .and_then(|value| value.strip_prefix("exec "))
    else {
        return false;
    };
    let binding = format!(
        " {} antigravity managed",
        crate::status_menu::shell_quote(recorder)
    );
    let Some((node, remaining)) = command.split_once(&binding) else {
        return false;
    };
    statusline["type"] == "command"
        && statusline["enabled"] == true
        && node.starts_with('\'')
        && node.ends_with('\'')
        && (remaining.is_empty()
            || remaining.strip_prefix(' ').is_some_and(|ids| {
                let ids: Vec<_> = ids.split(' ').collect();
                (ids.len() == 2
                    || (ids.len() == 3
                        && matches!(
                            ids[2],
                            "'default'" | "'accept-edits'" | "'auto'" | "'plan'" | "'yolo'"
                        )))
                    && ids[..2].iter().all(|id| {
                        id.strip_prefix('\'')
                            .and_then(|id| id.strip_suffix('\''))
                            .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
                    })
            }))
}

fn workflow_command(kind: AgentKind, args: &[std::ffi::OsString]) -> bool {
    match kind {
        AgentKind::Antigravity => {
            crate::dsh::is_antigravity_workbench_process(args)
                || antigravity_native_workbench_command(args)
        }
        AgentKind::Dsh => crate::dsh::is_workbench_process(args),
        AgentKind::Pi => !args.iter().skip(1).any(|arg| {
            let arg = arg.to_string_lossy();
            matches!(
                arg.as_ref(),
                "-p" | "--print" | "--mode" | "--prompt" | "--export"
            ) || arg.starts_with("--mode=")
        }),
        _ => interactive_command(kind, args),
    }
}

pub(crate) fn agent_environment(
    agent: &AgentProcess,
    keys: &[&str],
) -> Option<Vec<(String, String)>> {
    let pid = Pid::from_u32(agent.fingerprint.pid);
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[pid]),
        true,
        ProcessRefreshKind::nothing()
            .without_tasks()
            .with_environ(UpdateKind::Always),
    );
    let process = system.process(pid)?;
    if process_started_at(process) != agent.fingerprint.started_at_ticks {
        return None;
    }
    Some(
        process
            .environ()
            .iter()
            .filter_map(|entry| {
                let (key, value) = entry.to_str()?.split_once('=')?;
                keys.contains(&key)
                    .then(|| (key.to_owned(), value.to_owned()))
            })
            .collect(),
    )
}

fn matches_live_process(agent: &AgentProcess, matches: impl FnOnce(&Process) -> bool) -> bool {
    let pid = Pid::from_u32(agent.fingerprint.pid);
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[pid]),
        true,
        ProcessRefreshKind::nothing()
            .without_tasks()
            .with_exe(UpdateKind::Always)
            .with_cmd(UpdateKind::Always),
    );
    system
        .process(pid)
        .is_some_and(|process| matches_fingerprint(process, &agent.fingerprint) && matches(process))
}

fn matches_fingerprint(process: &Process, expected: &ProcessFingerprint) -> bool {
    live_identity_ticks(process, expected) == Some(expected.identity_ticks())
        && process.exe().unwrap_or_else(|| Path::new(process.name()))
            == Path::new(&expected.executable)
}

/// Rule broadcasts can use the local native queue. An explicitly remote
/// Codex TUI needs a verified connector for the authority behind its thread.
pub(crate) fn uses_local_codex_queue(agent: &AgentProcess) -> bool {
    agent.kind == AgentKind::Codex
        && matches_live_process(agent, |process| {
            process.cmd().iter().skip(1).all(|argument| {
                let argument = argument.to_string_lossy();
                argument != "--remote" && !argument.starts_with("--remote=")
            })
        })
}

/// Verify an explicit local resume against the primary rollout that the
/// original TUI still owns for writing. A closed history file or a filename
/// searched by session ID is not evidence of the current session.
#[cfg(target_os = "linux")]
pub(crate) fn live_codex_resume_rollout(agent: &AgentProcess) -> Option<String> {
    if !uses_local_codex_queue(agent) {
        return None;
    }
    let mut resume = None;
    if !matches_live_process(agent, |process| {
        resume = explicit_codex_resume(process.cmd());
        resume.is_some()
    }) {
        return None;
    }
    let resume = resume?;
    let environment = agent_environment(agent, &["HOME", "CODEX_HOME"])?;
    let path = |key: &str| {
        environment
            .iter()
            .find(|(name, _)| name == key)
            .map(|(_, value)| PathBuf::from(value))
    };
    let home = path("CODEX_HOME").or_else(|| path("HOME").map(|path| path.join(".codex")))?;
    if !home.is_absolute() {
        return None;
    }
    let roots: Vec<_> = ["sessions", "archived_sessions"]
        .into_iter()
        .filter_map(|name| home.join(name).canonicalize().ok())
        .collect();
    let proc = PathBuf::from(format!("/proc/{}", agent.fingerprint.pid));
    (owns_resume_rollout(&proc, &roots, &resume) && is_live_agent(agent)).then_some(resume)
}

#[cfg(not(target_os = "linux"))]
pub(crate) fn live_codex_resume_rollout(_agent: &AgentProcess) -> Option<String> {
    None
}

#[cfg(target_os = "linux")]
fn owns_resume_rollout(proc: &Path, roots: &[PathBuf], resume: &str) -> bool {
    use std::io::{BufRead, BufReader, Read};
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

    let Ok(entries) = std::fs::read_dir(proc.join("fd")) else {
        return false;
    };
    let mut rollouts = HashMap::new();
    for entry in entries.flatten() {
        let fd = entry.path();
        let Ok(target) = std::fs::read_link(&fd) else {
            continue;
        };
        let Some(name) = target.file_name().and_then(OsStr::to_str) else {
            continue;
        };
        let Some(stem) = name
            .strip_prefix("rollout-")
            .and_then(|name| name.strip_suffix(".jsonl"))
        else {
            continue;
        };
        let Some(id) = stem
            .len()
            .checked_sub(36)
            .and_then(|start| stem.get(start..))
        else {
            continue;
        };
        if uuid::Uuid::parse_str(id).is_err() {
            continue;
        }
        let Ok(canonical) = target.canonicalize() else {
            // A session being deleted or moved must not authorize an enqueue.
            return false;
        };
        if roots.iter().any(|root| canonical.starts_with(root))
            && writable_descriptor(proc, &entry.file_name())
        {
            let id = id.to_owned();
            rollouts.entry(canonical).or_insert((fd, target, id));
        }
    }
    if rollouts.len() != 1 {
        return false;
    }
    let Some((canonical, (fd, target, id))) = rollouts.into_iter().next() else {
        return false;
    };
    if id != resume {
        return false;
    }
    let Ok(file) = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(&fd)
    else {
        return false;
    };
    let Ok(metadata) = file.metadata() else {
        return false;
    };
    let same_file = |path: &Path| {
        std::fs::metadata(path).is_ok_and(|current| {
            current.is_file() && current.dev() == metadata.dev() && current.ino() == metadata.ino()
        })
    };
    if !metadata.is_file() || !same_file(&canonical) {
        return false;
    }
    #[derive(serde::Deserialize)]
    struct RolloutHeader {
        #[serde(rename = "type")]
        kind: String,
        payload: RolloutIdentity,
    }
    #[derive(serde::Deserialize)]
    struct RolloutIdentity {
        id: String,
        source: String,
        thread_source: Option<String>,
    }
    let mut header = Vec::new();
    if BufReader::new(file.take(64 * 1024))
        .read_until(b'\n', &mut header)
        .is_err()
        || !header.ends_with(b"\n")
    {
        return false;
    }
    serde_json::from_slice::<RolloutHeader>(&header).is_ok_and(|value| {
        value.kind == "session_meta"
            && value.payload.id == resume
            && value.payload.source == "cli"
            && value
                .payload
                .thread_source
                .as_deref()
                .is_none_or(|source| source == "user")
    }) && std::fs::read_link(&fd).is_ok_and(|current| current == target)
        && same_file(&fd)
        && fd
            .file_name()
            .is_some_and(|number| writable_descriptor(proc, number))
}

#[cfg(target_os = "linux")]
fn writable_descriptor(proc: &Path, fd: &OsStr) -> bool {
    std::fs::read_to_string(proc.join("fdinfo").join(fd))
        .ok()
        .and_then(|info| {
            let flags = info.lines().find_map(|line| line.strip_prefix("flags:"))?;
            i32::from_str_radix(flags.trim(), 8).ok()
        })
        .is_some_and(|flags| matches!(flags & libc::O_ACCMODE, libc::O_WRONLY | libc::O_RDWR))
}

pub(crate) fn live_codex_control_socket(identity: &ProcessFingerprint) -> Option<PathBuf> {
    let pid = Pid::from_u32(identity.pid);
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[pid]),
        true,
        ProcessRefreshKind::nothing()
            .without_tasks()
            .with_exe(UpdateKind::Always)
            .with_cmd(UpdateKind::Always)
            .with_environ(UpdateKind::Always),
    );
    let process = system.process(pid)?;
    if !matches_fingerprint(process, identity) || process.environ().is_empty() {
        return None;
    }
    let args = process.cmd();
    for (index, argument) in args.iter().enumerate().skip(1) {
        let argument = argument.to_str()?;
        let remote = if argument == "--remote" {
            Some(args.get(index + 1)?.to_str()?)
        } else {
            argument.strip_prefix("--remote=")
        };
        if let Some(remote) = remote {
            let path = Path::new(remote.strip_prefix("unix://")?);
            return path.is_absolute().then(|| path.to_path_buf());
        }
    }
    let env_path = |key: &str| {
        process.environ().iter().find_map(|entry| {
            let (name, value) = entry.to_str()?.split_once('=')?;
            (name == key).then(|| PathBuf::from(value))
        })
    };
    let home =
        env_path("CODEX_HOME").or_else(|| env_path("HOME").map(|home| home.join(".codex")))?;
    home.is_absolute()
        .then(|| home.join("app-server-control/app-server-control.sock"))
}

/// Read only the path variables needed to locate a live Trae profile.
pub fn live_trae_profiles(
    identities: &[ProcessFingerprint],
) -> HashMap<u32, HashMap<&'static str, String>> {
    if identities.is_empty() {
        return HashMap::new();
    }
    let pids: Vec<_> = identities
        .iter()
        .map(|item| Pid::from_u32(item.pid))
        .collect();
    let uid = unsafe { libc::geteuid() };
    let aliases = agent_aliases();
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&pids),
        true,
        ProcessRefreshKind::nothing()
            .without_tasks()
            .with_exe(UpdateKind::Always)
            .with_cmd(UpdateKind::Always)
            .with_user(UpdateKind::Always)
            .with_environ(UpdateKind::Always),
    );
    identities
        .iter()
        .zip(pids)
        .filter_map(|(item, pid)| {
            let process = system.process(pid)?;
            if process.user_id().map(|id| **id) != Some(uid)
                || process.effective_user_id().map(|id| **id) != Some(uid)
                || !matches_fingerprint(process, item)
                || identify(process, &aliases) != Some(AgentKind::Trae)
                || !interactive_command(AgentKind::Trae, process.cmd())
                || process.environ().is_empty()
            {
                return None;
            }
            let profile = ["HOME", "TRAE_HOME", "TRAECLI_HOME"]
                .into_iter()
                .filter_map(|key| {
                    let value = process.environ().iter().find_map(|entry| {
                        let (name, value) = entry.to_str()?.split_once('=')?;
                        (name == key).then_some(value)
                    })?;
                    Path::new(value)
                        .is_absolute()
                        .then(|| (key, value.to_owned()))
                })
                .collect();
            Some((item.pid, profile))
        })
        .collect()
}

fn interactive_command(kind: AgentKind, args: &[std::ffi::OsString]) -> bool {
    !kind.observation_only()
        && !args.iter().skip(1).any(|arg| {
            let arg = arg.to_string_lossy();
            match kind {
                AgentKind::Codex | AgentKind::Trae => {
                    matches!(arg.as_ref(), "exec" | "app-server" | "mcp-server")
                }
                AgentKind::Claude => {
                    matches!(arg.as_ref(), "-p" | "--print") || arg.starts_with("--print=")
                }
                AgentKind::Opencode => matches!(arg.as_ref(), "run" | "serve" | "web"),
                AgentKind::Pi | AgentKind::Antigravity | AgentKind::Dsh => false,
            }
        })
}

fn foreground_ids(rows: &str) -> HashSet<u32> {
    rows.lines()
        .filter_map(|row| {
            let fields: Vec<_> = row.split_whitespace().collect();
            if fields.len() != 4 || fields[1] != fields[2] || fields[3].contains(['T', 'Z']) {
                return None;
            }
            let group: u32 = fields[1].parse().ok()?;
            if group == 0 {
                return None;
            }
            fields[0].parse().ok()
        })
        .collect()
}

#[cfg(target_os = "macos")]
fn foreground_ids_for_pids(pids: &[u32]) -> HashSet<u32> {
    let mut foreground = HashSet::new();
    let mut retry = Vec::new();
    for &pid in pids {
        let Ok(raw_pid) = libc::pid_t::try_from(pid) else {
            continue;
        };
        let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::uninit();
        let size = std::mem::size_of::<libc::proc_bsdinfo>();
        // The kernel initializes the complete buffer when it returns its size.
        let read = unsafe {
            libc::proc_pidinfo(
                raw_pid,
                libc::PROC_PIDTBSDINFO,
                0,
                info.as_mut_ptr().cast(),
                size as i32,
            )
        };
        if read != size as i32 {
            retry.push(pid);
            continue;
        }
        let info = unsafe { info.assume_init() };
        if info.pbi_pgid > 0
            && info.pbi_pgid == info.e_tpgid
            && !matches!(info.pbi_status, libc::SSTOP | libc::SZOMB)
        {
            foreground.insert(pid);
        }
    }
    // Preserve the existing ps behavior if the native query is unavailable.
    if !retry.is_empty() {
        foreground.extend(foreground_ids_via_ps(&retry));
    }
    foreground
}

#[cfg(not(target_os = "macos"))]
fn foreground_ids_for_pids(pids: &[u32]) -> HashSet<u32> {
    foreground_ids_via_ps(pids)
}

fn foreground_ids_via_ps(pids: &[u32]) -> HashSet<u32> {
    let pids = pids
        .iter()
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join(",");
    crate::command::new("ps")
        .args(["-o", "pid=,pgid=,tpgid=,stat=", "-p", &pids])
        .output()
        .ok()
        .map(|output| foreground_ids(&String::from_utf8_lossy(&output.stdout)))
        .unwrap_or_default()
}

impl ProcessTree {
    /// Reuse the detector's existing process inventory. One batched foreground
    /// query replaces per-menu discovery; status formats read pane-local flags.
    pub(crate) fn interactive_foreground_roots(
        &self,
        agents: &HashMap<u32, AgentProcess>,
    ) -> HashSet<u32> {
        if agents.is_empty() {
            return HashSet::new();
        }
        let foreground = foreground_ids_for_pids(
            &agents
                .values()
                .map(|agent| agent.fingerprint.pid)
                .collect::<Vec<_>>(),
        );
        agents
            .iter()
            .filter_map(|(root, agent)| {
                (foreground.contains(&agent.fingerprint.pid)
                    && self
                        .system
                        .process(Pid::from_u32(agent.fingerprint.pid))
                        .is_some_and(|process| interactive_command(agent.kind, process.cmd())))
                .then_some(*root)
            })
            .collect()
    }
}

pub trait ProcessSource {
    fn agents_for_roots(
        &mut self,
        roots: &[u32],
        aliases: &HashMap<String, AgentKind>,
    ) -> HashMap<u32, AgentProcess>;
}

pub struct ProcessTree {
    system: System,
}

#[cfg(target_os = "linux")]
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum ExecutorChildKind {
    BotmuxMcp,
    PlaywrightMcp,
    CodexCodeMode,
    Work,
}

#[cfg(target_os = "linux")]
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ExecutorChild {
    pub pid: u32,
    pub start_ticks: u64,
    pub parent: u32,
    pub group: i32,
    pub executable: PathBuf,
    pub name: String,
    pub kind: ExecutorChildKind,
}

impl ProcessTree {
    // Check the full pane subtree before closing it. The normal inventory
    // publishes only one agent per pane. CLI wrappers and their children
    // in the same process group represent the same agent here.
    pub(crate) fn only_agent_in_pane(
        &self,
        root: u32,
        aliases: &HashMap<String, AgentKind>,
        agent: Option<&AgentProcess>,
    ) -> bool {
        let root = Pid::from_u32(root);
        if self.system.process(root).is_none() {
            return false;
        }
        let roots = HashSet::from([root]);
        self.system.processes().values().all(|process| {
            if nearest_root(&self.system, process.pid(), &roots).is_none() {
                return true;
            }
            let Some(kind) = identify(process, aliases) else {
                return true;
            };
            agent.is_some_and(|agent| {
                let pid = agent.fingerprint.pid;
                if process.pid().as_u32() == pid {
                    return true;
                }
                if kind != agent.kind
                    || nearest_root(
                        &self.system,
                        process.pid(),
                        &HashSet::from([Pid::from_u32(pid)]),
                    )
                    .is_none()
                {
                    return false;
                }
                // Both PIDs came from the process table.
                let group = unsafe { libc::getpgid(pid as libc::pid_t) };
                group > 0
                    && group == unsafe { libc::getpgid(process.pid().as_u32() as libc::pid_t) }
            })
        })
    }

    #[cfg(target_os = "linux")]
    fn other_pane_jobs(&self, root: u32, agent: u32) -> Option<Vec<&Process>> {
        let root = Pid::from_u32(root);
        let mut parents = HashSet::new();
        let mut pid = Pid::from_u32(agent);
        loop {
            if !parents.insert(pid) {
                return None;
            }
            if pid == root {
                break;
            }
            pid = self.system.process(pid).and_then(Process::parent)?;
        }
        let roots = HashSet::from([root]);
        Some(
            self.system
                .processes()
                .values()
                .filter(|process| {
                    let pid = process.pid();
                    !parents.contains(&pid) && nearest_root(&self.system, pid, &roots).is_some()
                })
                .collect(),
        )
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn executor_children(
        &self,
        root: u32,
        agent: u32,
        aliases: &HashMap<String, AgentKind>,
    ) -> Option<Vec<ExecutorChild>> {
        use std::os::unix::fs::MetadataExt;
        let executor = Pid::from_u32(agent);
        let executor_exe = self.system.process(executor)?.exe()?;
        let group = unsafe { libc::getpgid(agent as libc::pid_t) };
        let session = unsafe { libc::getsid(agent as libc::pid_t) };
        if group <= 0 || session <= 0 {
            return None;
        }
        let jobs = self.other_pane_jobs(root, agent)?;
        let executor_roots = HashSet::from([executor]);
        if self.system.processes().values().any(|process| {
            process.status() != sysinfo::ProcessStatus::Zombie
                && (unsafe { libc::getpgid(process.pid().as_u32() as libc::pid_t) == group })
                && nearest_root(&self.system, process.pid(), &executor_roots).is_none()
        }) {
            return None;
        }
        let mut children = Vec::new();
        for job in jobs {
            // An exited child can remain visible until its parent reaps it.
            if job.status() == sysinfo::ProcessStatus::Zombie {
                continue;
            }
            let pid = job.pid().as_u32();
            let parent = job.parent()?;
            let child_group = unsafe { libc::getpgid(pid as libc::pid_t) };
            if child_group <= 0
                || unsafe { libc::getsid(pid as libc::pid_t) } != session
                || std::fs::metadata(format!("/proc/{pid}")).ok()?.uid()
                    != unsafe { libc::geteuid() }
                || nearest_root(&self.system, job.pid(), &executor_roots).is_none()
            {
                return None;
            }
            let executable = job.exe()?;
            // Codex starts its own services in separate process groups that
            // still belong to this terminal session and parent.
            let kind = (parent == executor)
                .then(|| executor_companion_kind(executor_exe, executable, job.cmd()))
                .flatten();
            // A nested interactive agent can have a separate conversation
            // and history even if it shares the original terminal.
            if kind.is_none()
                && identify(job, aliases).is_some_and(|kind| interactive_command(kind, job.cmd()))
            {
                return None;
            }
            children.push(ExecutorChild {
                pid,
                start_ticks: read_proc_start_ticks(job.pid())?,
                parent: parent.as_u32(),
                group: child_group,
                executable: executable.to_path_buf(),
                name: job
                    .name()
                    .to_string_lossy()
                    .chars()
                    .filter(|ch| !ch.is_control())
                    .take(40)
                    .collect(),
                kind: kind.unwrap_or(ExecutorChildKind::Work),
            });
        }
        children.sort_unstable_by_key(|entry| entry.pid);
        Some(children)
    }
}

#[cfg(target_os = "linux")]
fn executor_companion_kind(
    executor: &Path,
    executable: &Path,
    args: &[std::ffi::OsString],
) -> Option<ExecutorChildKind> {
    use ExecutorChildKind::*;
    match executable.file_name()?.to_str()? {
        "botmux" if args.len() == 3 && args[1] == "mcp" && args[2] == "serve" => Some(BotmuxMcp),
        "node" => {
            let script = Path::new(args.get(1)?);
            if !script.is_absolute() {
                return None;
            }
            std::fs::canonicalize(script)
                .ok()?
                .ends_with("node_modules/@playwright/mcp/cli.js")
                .then_some(PlaywrightMcp)
        }
        "codex-code-mode-host" if executable.parent() == executor.parent() => Some(CodexCodeMode),
        _ => None,
    }
}

impl Default for ProcessTree {
    fn default() -> Self {
        Self {
            system: System::new(),
        }
    }
}

impl ProcessSource for ProcessTree {
    fn agents_for_roots(
        &mut self,
        roots: &[u32],
        aliases: &HashMap<String, AgentKind>,
    ) -> HashMap<u32, AgentProcess> {
        // Detection needs identity and ancestry, not resource counters or every
        // kernel thread. Keep command lines for Node/Bun/Deno agent wrappers.
        self.system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing()
                .without_tasks()
                .with_exe(UpdateKind::OnlyIfNotSet)
                .with_cmd(UpdateKind::OnlyIfNotSet),
        );
        // A pane shell can exec its agent without changing PID/start time.
        // Refresh command identity only inside tracked pane trees; unrelated
        // system processes retain the cheaper cached identity path.
        let root_ids = roots
            .iter()
            .copied()
            .map(Pid::from_u32)
            .collect::<HashSet<_>>();
        let related = self
            .system
            .processes()
            .keys()
            .copied()
            .filter(|pid| nearest_root(&self.system, *pid, &root_ids).is_some())
            .collect::<Vec<_>>();
        if !related.is_empty() {
            self.system.refresh_processes_specifics(
                ProcessesToUpdate::Some(&related),
                true,
                ProcessRefreshKind::nothing()
                    .without_tasks()
                    .with_exe(UpdateKind::Always)
                    .with_cmd(UpdateKind::Always),
            );
        }
        find_agents(&self.system, roots, aliases)
    }
}

fn agent_aliases() -> HashMap<String, AgentKind> {
    HashMap::from([
        ("codex".into(), AgentKind::Codex),
        ("codex-cli".into(), AgentKind::Codex),
        ("claude".into(), AgentKind::Claude),
        ("trae".into(), AgentKind::Trae),
        ("traex".into(), AgentKind::Trae),
        ("opencode".into(), AgentKind::Opencode),
        ("pi".into(), AgentKind::Pi),
        ("agy".into(), AgentKind::Antigravity),
    ])
}

/// Recover a hook's owning CLI without relying on sandbox-filtered tmux env.
pub fn current_agent_ancestor(kind: AgentKind) -> Option<u32> {
    let aliases = agent_aliases();
    let mut system = System::new();
    let mut pid = Pid::from_u32(std::process::id());
    for _ in 0..64 {
        system.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[pid]),
            true,
            ProcessRefreshKind::nothing()
                .without_tasks()
                .with_exe(UpdateKind::OnlyIfNotSet)
                .with_cmd(UpdateKind::OnlyIfNotSet),
        );
        let process = system.process(pid)?;
        if identify(process, &aliases) == Some(kind) && !sandbox_tool_helper(kind, process.cmd()) {
            // A TUI can proxy to one app-server shared by several panes. That
            // backend PID is not evidence of the owning terminal's identity.
            if is_shared_backend(kind, process.cmd()) {
                return None;
            }
            return Some(pid.as_u32());
        }
        let parent = process.parent()?;
        if parent == pid {
            return None;
        }
        pid = parent;
    }
    None
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum DirectionCaller {
    Agent {
        kind: AgentKind,
        fingerprint: ProcessFingerprint,
        kernel_start: Option<u64>,
    },
    CodexTool(String),
}

pub(crate) fn direction_caller() -> Result<Option<DirectionCaller>, &'static str> {
    direction_caller_from(std::process::id())
}

pub(crate) fn direction_caller_from(start: u32) -> Result<Option<DirectionCaller>, &'static str> {
    let aliases = agent_aliases();
    let mut system = System::new();
    let mut pid = Pid::from_u32(start);
    let mut child = None;
    let mut managed_acp_backend = false;
    let mut sandbox_provider = None;
    for _ in 0..64 {
        system.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[pid]),
            true,
            ProcessRefreshKind::nothing()
                .without_tasks()
                .with_exe(UpdateKind::OnlyIfNotSet)
                .with_cmd(UpdateKind::OnlyIfNotSet),
        );
        let Some(process) = system.process(pid) else {
            break;
        };
        if let Some(kind) = identify(process, &aliases) {
            if sandbox_provider.is_some_and(|provider| provider != kind) {
                return Err("the sandbox tool has no verified Agent parent");
            }
            if sandbox_tool_helper(kind, process.cmd()) {
                let Some(parent) = process.parent().filter(|parent| *parent != pid) else {
                    break;
                };
                sandbox_provider = Some(kind);
                child = Some(pid);
                pid = parent;
                continue;
            }
            if managed_acp_backend && !crate::dsh::is_antigravity_workbench_process(process.cmd()) {
                return Err("the Antigravity ACP tool has no verified Workbench terminal");
            }
            if kind == AgentKind::Codex && is_shared_backend(kind, process.cmd()) {
                // Shared servers own many threads. Read the environment of
                // their immediate tool process, not a later shell's overrides.
                let thread = child.and_then(|tool| {
                    system.refresh_processes_specifics(
                        ProcessesToUpdate::Some(&[tool]),
                        true,
                        ProcessRefreshKind::nothing()
                            .without_tasks()
                            .with_environ(UpdateKind::Always),
                    );
                    let process = system.process(tool)?;
                    (process.parent() == Some(pid)).then(|| codex_tool_thread(process.environ()))?
                });
                return thread
                    .map(|id| Some(DirectionCaller::CodexTool(id)))
                    .ok_or("could not verify the Codex tool thread");
            }
            // AGY tools are children of the provider ACP process. Only its
            // Workbench terminal wrapper owns a session. A standalone ACP
            // process must never inherit a different caller's authority.
            if kind == AgentKind::Antigravity && antigravity_acp_command(process.cmd()) {
                let Some(parent) = process.parent().filter(|parent| *parent != pid) else {
                    break;
                };
                managed_acp_backend = true;
                child = Some(pid);
                pid = parent;
                continue;
            }
            if !workflow_command(kind, process.cmd()) {
                return Err("could not verify the calling agent");
            }
            return Ok(Some(DirectionCaller::Agent {
                kind,
                fingerprint: fingerprint(process).ok_or("could not verify the calling agent")?,
                kernel_start: read_proc_start_ticks(pid),
            }));
        }
        let Some(parent) = process.parent().filter(|parent| *parent != pid) else {
            break;
        };
        child = Some(pid);
        pid = parent;
    }
    if managed_acp_backend {
        return Err("the Antigravity ACP tool has no verified Workbench terminal");
    }
    if sandbox_provider.is_some() {
        return Err("the sandbox tool has no verified Agent parent");
    }
    Ok(None)
}

fn codex_tool_thread(env: &[std::ffi::OsString]) -> Option<String> {
    let value = |key: &str| {
        env.iter()
            .filter_map(|entry| entry.to_str())
            .find_map(|entry| entry.strip_prefix(key))
    };
    let id = value("CODEX_THREAD_ID=")?;
    let session = value("CODEX_SESSION_ID=")?;
    let call = value("CODEX_TOOL_CALL_ID=")?;
    // A nested native agent shares the outer session but cannot act as its
    // direction owner. The thread still has to resolve to one live CLI.
    (id == session && !call.is_empty() && call.len() <= 128)
        .then(|| uuid::Uuid::parse_str(id).ok().map(|uuid| uuid.to_string()))?
}

fn is_shared_backend(kind: AgentKind, args: &[std::ffi::OsString]) -> bool {
    matches!(kind, AgentKind::Codex | AgentKind::Trae) && args.iter().any(|arg| arg == "app-server")
}

fn find_agents(
    system: &System,
    roots: &[u32],
    aliases: &HashMap<String, AgentKind>,
) -> HashMap<u32, AgentProcess> {
    let roots: HashSet<_> = roots.iter().copied().map(Pid::from_u32).collect();
    let mut best: HashMap<Pid, (usize, &Process, AgentKind)> = HashMap::new();
    for process in system.processes().values() {
        let Some(kind) = identify(process, aliases) else {
            continue;
        };
        if !is_process_group_leader(process.pid().as_u32()) || process_started_at(process) == 0 {
            continue;
        }
        let Some((root, depth)) = nearest_root(system, process.pid(), &roots) else {
            continue;
        };
        if best.get(&root).is_none_or(|(best_depth, current, _)| {
            process_candidate_precedes(
                (depth, process_started_at(process), process.pid().as_u32()),
                (
                    *best_depth,
                    process_started_at(current),
                    current.pid().as_u32(),
                ),
            )
        }) {
            best.insert(root, (depth, process, kind));
        }
    }
    best.into_iter()
        .filter_map(|(root, (_, process, kind))| {
            Some((
                root.as_u32(),
                AgentProcess {
                    kind,
                    resume_session_id: (kind == AgentKind::Codex)
                        .then(|| explicit_codex_resume(process.cmd()))
                        .flatten(),
                    fingerprint: fingerprint(process)?,
                },
            ))
        })
        .collect()
}

fn fingerprint(process: &Process) -> Option<ProcessFingerprint> {
    let proc_start_ticks = if uses_wsl1_proc_clock() {
        Some(read_proc_start_ticks(process.pid())?)
    } else {
        None
    };
    Some(ProcessFingerprint {
        pid: process.pid().as_u32(),
        started_at_ticks: process_started_at(process),
        proc_start_ticks,
        executable: process
            .exe()
            .unwrap_or_else(|| Path::new(process.name()))
            .display()
            .to_string(),
    })
}

fn explicit_codex_resume(args: &[std::ffi::OsString]) -> Option<String> {
    let pair = args.get(args.len().checked_sub(2)?..)?;
    if pair[0] != "resume" {
        return None;
    }
    let id = pair[1].to_str()?;
    uuid::Uuid::parse_str(id).ok()?;
    Some(id.to_ascii_lowercase())
}

fn nearest_root(system: &System, mut pid: Pid, roots: &HashSet<Pid>) -> Option<(Pid, usize)> {
    for depth in 0..128 {
        if roots.contains(&pid) {
            return Some((pid, depth));
        }
        pid = system.process(pid)?.parent()?;
    }
    None
}

#[cfg(target_os = "linux")]
fn is_process_group_leader(pid: u32) -> bool {
    std::fs::read_to_string(format!("/proc/{pid}/status"))
        .ok()
        .and_then(|status| linux_tgid_from_status(&status))
        .is_none_or(|tgid| tgid == pid)
}

#[cfg(not(target_os = "linux"))]
fn is_process_group_leader(_pid: u32) -> bool {
    true
}

#[cfg(target_os = "linux")]
fn linux_tgid_from_status(status: &str) -> Option<u32> {
    status.lines().find_map(|line| {
        line.strip_prefix("Tgid:")
            .and_then(|value| value.trim().parse().ok())
    })
}

fn process_candidate_precedes(candidate: (usize, u64, u32), current: (usize, u64, u32)) -> bool {
    candidate < current
}

fn identify(process: &Process, aliases: &HashMap<String, AgentKind>) -> Option<AgentKind> {
    let name = process.name();
    let executable = process.exe();
    let exe_name = executable.and_then(Path::file_name).unwrap_or(name);
    let args = process.cmd();
    identify_token(exe_name, aliases).or_else(|| {
        // Updating an AGY binary can rename the inode still used by a live
        // process. Require the original process name and argv[0] as well as
        // the installer's exact timestamped backup filename.
        if is_preserved_agy(name, args, exe_name) {
            return aliases.get("agy").copied();
        }
        // Termux and Android expose multicall utilities such as coreutils or
        // toybox as applets. The executable path names the dispatcher while
        // argv[0] retains the selected command.
        if matches!(
            exe_name.to_string_lossy().as_ref(),
            "coreutils" | "busybox" | "toybox"
        ) {
            if let Some(kind) = args
                .first()
                .and_then(|argument| Path::new(argument).file_name())
                .and_then(|name| identify_token(name, aliases))
            {
                return Some(kind);
            }
        }
        // The native Claude installer points the launcher at a versioned binary.
        if args.first().and_then(|arg| Path::new(arg).file_name()) == Some(OsStr::new("claude"))
            && executable.is_some_and(is_versioned_claude)
        {
            return aliases.get("claude").copied();
        }
        let runtime = exe_name.to_string_lossy().to_ascii_lowercase();
        let runtime = runtime.strip_suffix(".exe").unwrap_or(&runtime);
        if runtime == "node"
            && (crate::dsh::is_web_process(args) || crate::dsh::is_workbench_process(args))
        {
            return Some(AgentKind::Dsh);
        }
        if runtime == "node" && crate::dsh::is_antigravity_workbench_process(args) {
            return Some(AgentKind::Antigravity);
        }
        if !matches!(runtime, "node" | "bun" | "deno") {
            return None;
        }
        // Pi can replace Node's argv with its own title after startup.
        if (name == "pi" && args.first().is_some_and(|arg| arg == "pi"))
            || args
                .get(1)
                .is_some_and(|script| is_pi_script(Path::new(script)))
        {
            return aliases.get("pi").copied();
        }
        args.iter().find_map(|arg| {
            let kind = identify_token(
                Path::new(arg).file_name().unwrap_or(arg.as_os_str()),
                aliases,
            )?;
            (!kind.observation_only()).then_some(kind)
        })
    })
}

fn is_preserved_agy(name: &OsStr, args: &[std::ffi::OsString], exe_name: &OsStr) -> bool {
    let Some(name) = name.to_str() else {
        return false;
    };
    if !matches!(name, "agy" | "agy.real")
        || args.first().and_then(|arg| Path::new(arg).file_name()) != Some(OsStr::new(name))
    {
        return false;
    }
    exe_name
        .to_str()
        .and_then(|file| file.strip_prefix(name))
        .and_then(|file| file.strip_prefix('.'))
        .and_then(|file| file.strip_suffix(".old"))
        .is_some_and(|stamp| !stamp.is_empty() && stamp.bytes().all(|b| b.is_ascii_digit()))
}

pub(crate) fn is_versioned_claude(executable: &Path) -> bool {
    executable
        .parent()
        .is_some_and(|dir| dir.ends_with("claude/versions"))
        && executable
            .file_name()
            .and_then(OsStr::to_str)
            .is_some_and(|version| semver::Version::parse(version).is_ok())
}

fn is_pi_script(script: &Path) -> bool {
    let belongs_to_pi = |script: &Path| {
        script.ends_with("pi-coding-agent/dist/cli.js")
            || script.ends_with("pi-coding-agent/dist/bundle/cli.js")
    };
    belongs_to_pi(script)
        || (script.is_absolute()
            && script.file_name().is_some_and(|name| name == "pi")
            && script.canonicalize().is_ok_and(|path| belongs_to_pi(&path)))
}

fn identify_token(token: &OsStr, aliases: &HashMap<String, AgentKind>) -> Option<AgentKind> {
    let value = token.to_string_lossy().to_ascii_lowercase();
    let stem = value
        .strip_suffix(".exe")
        .or_else(|| value.strip_suffix(".js"))
        .unwrap_or(&value);
    // A local AGY launcher may exec agy.real. Honor the manifest's agy alias
    // even when a machine overrides the built-in manifest.
    let stem = if stem == "agy.real" { "agy" } else { stem };
    // DSH recognition requires its package entry and Web profile, regardless
    // of any manifest alias configured for the unrelated dsh executable.
    aliases
        .get(stem)
        .copied()
        .filter(|kind| *kind != AgentKind::Dsh)
}

#[cfg(test)]
mod tests {
    #[test]
    fn recognizes_the_two_managed_antigravity_acp_invocations() {
        use super::antigravity_acp_command;
        use std::ffi::OsString;

        for (arguments, expected) in [
            (&["agy", "acp"][..], true),
            (&["agy", "--dangerously-skip-permissions", "acp"][..], true),
            (
                &["agy", "--dangerously-skip-permissions", "chat"][..],
                false,
            ),
            (&["agy", "--unknown", "acp"][..], false),
            (&["agy", "chat", "acp"][..], false),
            (&["agy"][..], false),
        ] {
            let arguments: Vec<_> = arguments.iter().map(OsString::from).collect();
            assert_eq!(
                antigravity_acp_command(&arguments),
                expected,
                "{arguments:?}"
            );
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn codex_resume_requires_the_unique_open_primary_writer() {
        use super::owns_resume_rollout;
        use std::fs;
        use std::os::unix::fs::symlink;

        let directory = tempfile::tempdir().unwrap();
        let proc = directory.path().join("proc");
        let roots = [directory.path().join("sessions")];
        fs::create_dir_all(proc.join("fd")).unwrap();
        fs::create_dir_all(proc.join("fdinfo")).unwrap();
        fs::create_dir(&roots[0]).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let other = uuid::Uuid::new_v4().to_string();
        let put_rollout = |id: &str, source: &str| {
            let file = roots[0].join(format!("rollout-fixture-{id}.jsonl"));
            let header = serde_json::json!({"type": "session_meta", "payload": {
                "id": id, "source": source, "thread_source": "user", "unused": "x".repeat(22000)
            }});
            fs::write(&file, format!("{header}\n")).unwrap();
            file
        };
        let first = put_rollout(&id, "cli");
        symlink(&first, proc.join("fd/7")).unwrap();
        fs::write(proc.join("fdinfo/7"), "flags:\t0100000\n").unwrap();
        assert!(
            !owns_resume_rollout(&proc, &roots, &id),
            "the TUI only opened history for reading"
        );
        fs::write(proc.join("fdinfo/7"), "flags:\t0102001\n").unwrap();
        assert!(owns_resume_rollout(&proc, &roots, &id));
        assert!(!owns_resume_rollout(&proc, &roots, &other));

        let second = put_rollout(&other, "cli");
        symlink(second, proc.join("fd/8")).unwrap();
        fs::write(proc.join("fdinfo/8"), "flags:\t0102001\n").unwrap();
        assert!(
            !owns_resume_rollout(&proc, &roots, &id),
            "the process has two writable rollouts"
        );
        fs::remove_file(proc.join("fd/8")).unwrap();
        put_rollout(&id, "exec");
        assert!(
            !owns_resume_rollout(&proc, &roots, &id),
            "the rollout was not a primary interactive CLI session"
        );
    }

    #[test]
    fn recognizes_only_matching_timestamped_agy_backup_processes() {
        use std::ffi::{OsStr, OsString};
        let args = |name: &str| vec![OsString::from(name)];
        assert!(super::is_preserved_agy(
            OsStr::new("agy.real"),
            &args("/home/user/.local/bin/agy.real"),
            OsStr::new("agy.real.1798104838806767986.old")
        ));
        assert!(super::is_preserved_agy(
            OsStr::new("agy"),
            &args("agy"),
            OsStr::new("agy.123.old")
        ));
        for exe in [
            "agy.real.old",
            "agy.real.x123.old",
            "agy.real.123.old.exe",
            "other.123.old",
        ] {
            assert!(!super::is_preserved_agy(
                OsStr::new("agy.real"),
                &args("agy.real"),
                OsStr::new(exe)
            ));
        }
        assert!(!super::is_preserved_agy(
            OsStr::new("other"),
            &args("agy.real"),
            OsStr::new("agy.real.123.old")
        ));
        assert!(!super::is_preserved_agy(
            OsStr::new("agy.real"),
            &args("other"),
            OsStr::new("agy.real.123.old")
        ));
    }

    #[test]
    fn recognizes_the_native_agy_wrapper_binary() {
        let aliases = super::agent_aliases();
        assert_eq!(
            super::identify_token(std::ffi::OsStr::new("agy.real"), &aliases),
            Some(crate::model::AgentKind::Antigravity)
        );
        assert_eq!(
            super::identify_token(std::ffi::OsStr::new("unrelated.real"), &aliases),
            None
        );
    }

    #[test]
    fn only_the_named_native_sandbox_runner_is_a_transparent_tool_parent() {
        use super::{AgentKind, sandbox_tool_helper};
        let argv = |name: &str, option: &str| [name.into(), option.into()];
        assert!(sandbox_tool_helper(
            AgentKind::Trae,
            &argv("codex-linux-sandbox", "--sandbox-policy-cwd")
        ));
        assert!(sandbox_tool_helper(
            AgentKind::Trae,
            &argv(
                "/profile/tmp/codex-linux-sandbox",
                "--daemon-control-directory"
            )
        ));
        assert!(!sandbox_tool_helper(
            AgentKind::Trae,
            &argv("traex", "--sandbox-policy-cwd")
        ));
        assert!(!sandbox_tool_helper(
            AgentKind::Trae,
            &argv("codex-linux-sandbox", "--help")
        ));
        assert!(!sandbox_tool_helper(
            AgentKind::Antigravity,
            &argv("codex-linux-sandbox", "--sandbox-policy-cwd")
        ));
    }

    #[test]
    fn proc_identity_reads_start_ticks_after_the_complete_comm_field() {
        let tail = (4..=21)
            .map(|n| n.to_string())
            .collect::<Vec<_>>()
            .join(" ");
        for name in ["codex", "agent (worker) name)"] {
            let stat = format!("123 ({name}) S {tail} 987654 23 24\n");
            assert_eq!(super::proc_start_ticks(&stat), Some(987654));
        }
        for stat in ["", "123 (codex) S", "123 codex S 123"] {
            assert_eq!(super::proc_start_ticks(stat), None);
        }
        for ticks in ["0", "-1", "invalid"] {
            assert_eq!(
                super::proc_start_ticks(&format!("123 (codex) S {tail} {ticks}")),
                None
            );
        }
        for state in ["Z", "X", "x"] {
            assert_eq!(
                super::proc_start_ticks(&format!("123 (codex) {state} {tail} 987654")),
                None
            );
        }
    }

    #[test]
    fn process_identity_survives_independent_inventories_across_uptime_ticks() {
        fn identity() -> u64 {
            let pid = Pid::from_u32(std::process::id());
            let mut system = System::new();
            system.refresh_processes_specifics(
                ProcessesToUpdate::Some(&[pid]),
                true,
                ProcessRefreshKind::nothing().without_tasks(),
            );
            process_started_at(system.process(pid).unwrap())
        }
        let before = identity();
        crate::compat::sleep(std::time::Duration::from_millis(1100));
        assert_ne!(before, 0);
        assert_eq!(before, identity());
    }

    #[test]
    fn foreground_filter_excludes_background_suspended_and_defunct_jobs() {
        let rows = "10 10 10 S+\n11 11 10 S\n12 12 12 T\n13 13 13 Z\n14 0 0 S\ninvalid";
        assert_eq!(
            super::foreground_ids(rows),
            std::collections::HashSet::from([10])
        );
    }
    #[test]
    fn command_filter_excludes_noninteractive_agents() {
        for (kind, args) in [
            (crate::model::AgentKind::Codex, vec!["codex", "exec"]),
            (
                crate::model::AgentKind::Claude,
                vec!["claude", "--print=hi"],
            ),
            (crate::model::AgentKind::Opencode, vec!["opencode", "serve"]),
        ] {
            let args = args
                .into_iter()
                .map(std::ffi::OsString::from)
                .collect::<Vec<_>>();
            assert!(!super::interactive_command(kind, &args));
        }
        assert!(super::interactive_command(
            crate::model::AgentKind::Codex,
            &["codex".into()]
        ));
    }
    use super::*;

    #[test]
    fn pane_exec_refreshes_identity_without_a_new_pid() {
        use std::io::Write;
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};
        let mut child = Command::new("/bin/sh")
            .args(["-c", "read ready; exec sleep 30"])
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let aliases = HashMap::from([("sleep".into(), AgentKind::Claude)]);
        let mut tree = ProcessTree::default();
        let before = tree.agents_for_roots(&[child.id()], &aliases);
        child.stdin.take().unwrap().write_all(b"go\n").unwrap();
        let deadline = Instant::now() + Duration::from_secs(2);
        let found = loop {
            if tree
                .agents_for_roots(&[child.id()], &aliases)
                .contains_key(&child.id())
            {
                break true;
            }
            if Instant::now() >= deadline {
                break false;
            }
            crate::compat::sleep(Duration::from_millis(10));
        };
        let _ = child.kill();
        let _ = child.wait();
        assert!(before.is_empty());
        assert!(found, "cached shell identity survived exec into an agent");
    }

    #[test]
    fn theme_resume_requires_an_explicit_uuid_target() {
        let id = "01a153e9-75cb-7151-99f4-2ab4d9ffeed7";
        for (args, expected) in [
            (vec!["codex", "--yolo", "resume", id], Some(id)),
            (vec!["codex", "resume", "--last"], None),
            (vec!["codex", "resume", "not-a-thread"], None),
            (vec!["codex", "--yolo"], None),
        ] {
            let args: Vec<_> = args.into_iter().map(std::ffi::OsString::from).collect();
            assert_eq!(explicit_codex_resume(&args).as_deref(), expected);
        }
    }

    #[test]
    fn shared_codex_backend_is_not_a_terminal_owner() {
        let shared = [
            "codex",
            "-c",
            "features.code_mode_host=true",
            "app-server",
            "--listen",
            "unix://",
        ]
        .map(std::ffi::OsString::from);
        assert!(is_shared_backend(AgentKind::Codex, &shared));
        assert!(is_shared_backend(AgentKind::Trae, &shared));
        assert!(!is_shared_backend(
            AgentKind::Codex,
            &["codex".into(), "--yolo".into()]
        ));
    }

    #[test]
    fn minimal_refresh_keeps_identity_and_removes_exited_agents() {
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let pid = child.id();
        let mut tree = ProcessTree::default();
        let aliases = HashMap::from([("sleep".into(), AgentKind::Codex)]);
        // Process creation and OS command-line visibility are not atomic (seen
        // on Linux ARM release runners). Wait for a usable identity snapshot.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let found = loop {
            let found = tree.agents_for_roots(&[pid], &aliases);
            let ready = found.contains_key(&pid)
                && tree
                    .system
                    .process(Pid::from_u32(pid))
                    .is_some_and(|process| !process.cmd().is_empty());
            if ready || std::time::Instant::now() >= deadline {
                break found;
            }
            crate::compat::sleep(std::time::Duration::from_millis(10));
        };
        // Always reap the child, including when an assertion below fails.
        child.kill().unwrap();
        child.wait().unwrap();
        let agent = found.get(&pid).expect("native agent identity is retained");
        assert_eq!(agent.fingerprint.pid, pid);
        assert!(
            agent.fingerprint.executable.ends_with("sleep")
                || ["coreutils", "busybox", "toybox"]
                    .iter()
                    .any(|name| agent.fingerprint.executable.ends_with(name))
        );
        assert!(
            !tree
                .system
                .process(Pid::from_u32(pid))
                .unwrap()
                .cmd()
                .is_empty()
        );
        assert!(tree.agents_for_roots(&[pid], &aliases).is_empty());
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn minimal_refresh_does_not_inventory_worker_threads() {
        let (tx, rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            tx.send(unsafe { libc::syscall(libc::SYS_gettid) } as u32)
                .unwrap();
            let _ = done_rx.recv();
        });
        let tid = rx.recv().unwrap();
        let mut tree = ProcessTree::default();
        tree.agents_for_roots(&[std::process::id()], &HashMap::new());
        let inventoried = tree.system.process(Pid::from_u32(tid)).is_some();
        done_tx.send(()).unwrap();
        worker.join().unwrap();
        assert!(!inventoried);
    }

    #[test]
    fn exact_aliases_do_not_treat_shell_text_as_agent() {
        let aliases = HashMap::from([
            ("codex".into(), AgentKind::Codex),
            ("claude".into(), AgentKind::Claude),
        ]);
        assert_eq!(
            identify_token(OsStr::new("codex"), &aliases),
            Some(AgentKind::Codex)
        );
        assert_eq!(
            identify_token(OsStr::new("claude.js"), &aliases),
            Some(AgentKind::Claude)
        );
        assert_eq!(identify_token(OsStr::new("my-codex-notes"), &aliases), None);
        assert_eq!(identify_token(OsStr::new("zsh"), &aliases), None);
    }

    #[test]
    fn closest_stable_agent_process_wins_over_transient_descendants() {
        assert!(process_candidate_precedes((1, 100, 10), (2, 101, 11)));
        assert!(process_candidate_precedes((1, 100, 10), (1, 101, 11)));
        assert!(!process_candidate_precedes((2, 99, 9), (1, 100, 10)));
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn worker_threads_are_not_agent_process_candidates() {
        assert_eq!(
            linux_tgid_from_status("Name:\tcodex\nTgid:\t42\nPid:\t42\n"),
            Some(42)
        );
        assert!(is_process_group_leader(std::process::id()));
    }
}
