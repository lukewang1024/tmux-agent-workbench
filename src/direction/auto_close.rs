//! A checked close binds a task assignment to one live, private Executor pane.
//! The gateway protects browser input. This module serializes native Workbench
//! activity and controls the only process the transaction is allowed to stop.

use super::*;
#[cfg(target_os = "linux")]
use crate::kanban::auto_close::InterruptedTask;
#[cfg(target_os = "linux")]
use crate::process::{ExecutorChild, ExecutorChildKind};
use crate::process::{ProcessSource, ProcessTree};

pub(crate) const PROTOCOL: u32 = 1;
const GUARD: &str = "@workbench_executor_close_guard";
const CLOSE_IDENTITY: &str =
    "#{pid}.#{start_time}.#{pane_id}.#{pane_pid}|#{session_id}|#{window_id}";
const TARGET_CHANGED: &str = "The original Executor or its pane changed.";
#[cfg(target_os = "linux")]
const FORCE_CHANGED: &str = "The Executor or its close details changed. Review Force quit again.";
#[cfg(target_os = "linux")]
const UNBOUND_JOBS: &str = "Another process is outside the verified Executor process tree or terminal session, or has its own conversation. Close it separately.";

#[derive(Serialize, Deserialize)]
struct GuardRecord {
    pane: String,
    token: Uuid,
}

#[derive(Serialize, Deserialize)]
struct CloseReceipt {
    instance: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pane: String,
    key: String,
    agent: String,
    direction: Uuid,
    thread: Uuid,
    task: u64,
    revision: u64,
    since: u64,
    #[serde(default)]
    manual: bool,
    #[serde(default)]
    inspect_force: bool,
    #[cfg(target_os = "linux")]
    force: Option<ForcePlan>,
}

#[cfg(target_os = "linux")]
#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ForcePlan {
    children: Vec<ExecutorChild>,
    other_panes: Vec<String>,
    interrupted_tasks: Vec<InterruptedTask>,
    provider: ProviderState,
}

pub(crate) fn lock_executor(paths: &Paths, thread: Uuid) -> Result<File, String> {
    crate::state_file::try_lock(
        &paths
            .state_dir
            .join("executor-activity")
            .join(format!("{thread}.lock")),
    )
    .map_err(|_| "Another assignment, message or close is in progress for this Executor.".into())
}

fn receipt_path(paths: &Paths, thread: Uuid) -> std::path::PathBuf {
    paths
        .state_dir
        .join("executor-activity")
        .join(format!("{thread}.closed.json"))
}

fn close_receipt(paths: &Paths, thread: Uuid) -> Result<Option<CloseReceipt>, String> {
    crate::state_file::read(&receipt_path(paths, thread))
}

pub(crate) fn has_close_receipt(paths: &Paths, thread: Uuid) -> Result<bool, String> {
    Ok(close_receipt(paths, thread)?.is_some())
}

pub(super) fn require_receiving(paths: &Paths, session: &Session<'_>) -> Result<(), String> {
    if close_receipt(paths, session.thread)?
        .is_some_and(|receipt| receipt.instance == session.agent.instance_id)
    {
        return Err("The Executor is already closing. Wait for it to exit before continuing its original thread.".into());
    }
    let fingerprint = session.agent.process.as_ref().ok_or(TARGET_CHANGED)?;
    if !process::is_live_agent(&AgentProcess {
        kind: session.agent.kind,
        fingerprint: fingerprint.clone(),
        resume_session_id: None,
    }) {
        return Err(TARGET_CHANGED.into());
    }
    Ok(())
}

fn recovery_path(paths: &Paths, server: &ServerIdentity) -> std::path::PathBuf {
    paths
        .state_dir
        .join("directions")
        .join(format!("{}-executor-close-guard.json", server.key))
}

fn try_transaction(paths: &Paths, server: &ServerIdentity) -> Result<File, String> {
    crate::state_file::try_lock(
        &paths
            .state_dir
            .join("directions")
            .join(format!("{}-executor-close.lock", server.key)),
    )
    .map_err(|_| "Another checked Executor close is in progress.".into())
}

fn release(tmux_command: &Tmux, pane: &str, token: Uuid) -> Result<(), String> {
    let condition = format!("#{{==:#{{{GUARD}}},{token}}}");
    let command = format!("select-pane -e -t {pane} ; set-option -pu -t {pane} {GUARD}");
    let rows = tmux(tmux_command, &["list-panes", "-a", "-F", "#{pane_id}"])?;
    if rows.lines().any(|live| live == pane) {
        tmux(
            tmux_command,
            &["if-shell", "-F", "-t", pane, &condition, &command],
        )?;
    }
    Ok(())
}

/// tmux keeps the guard across gateway/core exits. The transaction lock
/// ensures recovery cannot release a guard that is still in use.
fn recover_guard(tmux_command: &Tmux, path: &std::path::Path) -> Result<(), String> {
    if let Some(record) = crate::state_file::read::<Option<GuardRecord>>(path)? {
        if !id(&record.pane, '%') {
            return Err("The interrupted Executor input guard is invalid.".into());
        }
        release(tmux_command, &record.pane, record.token)?;
        crate::state_db::remove(path).map_err(|error| error.to_string())?;
    }
    Ok(())
}

pub fn recover(paths: &Paths, server: &ServerIdentity) -> Result<(), String> {
    let path = recovery_path(paths, server);
    if !crate::state_db::exists(&path).map_err(|error| error.to_string())? {
        return Ok(());
    }
    let _transaction = try_transaction(paths, server)?;
    recover_guard(&Tmux::new(server.clone()), &path)
}

pub(super) fn recover_if_needed(paths: &Paths, server: &ServerIdentity) {
    let _ = recover(paths, server);
}

pub(super) struct InputGuard<'a> {
    tmux: &'a Tmux,
    pane: &'a str,
    pub(super) token: Uuid,
    record_path: std::path::PathBuf,
    active_clients: &'static str,
}

impl InputGuard<'_> {
    pub(super) fn check(&self, identity: &str) -> Result<(), String> {
        let format = format!(
            "{CLOSE_IDENTITY}|#{{pane_input_off}}|{}|#{{window_linked}}|#{{pane_in_mode}}|#{{{GUARD}}}",
            self.active_clients
        );
        if tmux(
            self.tmux,
            &["display-message", "-p", "-t", self.pane, &format],
        )? != format!("{identity}|1|0|0|0|{}", self.token)
        {
            return Err(
                "Someone attached to the direction or the terminal input guard changed.".into(),
            );
        }
        Ok(())
    }
}

impl Drop for InputGuard<'_> {
    fn drop(&mut self) {
        // A successful exit can already have removed this pane.
        if release(self.tmux, self.pane, self.token).is_ok() {
            let _ = crate::state_db::remove(&self.record_path);
        }
    }
}

fn protect_input<'a>(
    tmux_command: &'a Tmux,
    pane: &'a str,
    direction: Uuid,
    identity: &str,
    record_path: std::path::PathBuf,
    manual: bool,
) -> Result<InputGuard<'a>, String> {
    let token = Uuid::new_v4();
    crate::state_file::update(&record_path, |saved: &mut Option<GuardRecord>| {
        *saved = Some(GuardRecord {
            pane: pane.into(),
            token,
        });
        Ok(())
    })?;
    let guard = InputGuard {
        tmux: tmux_command,
        pane,
        token,
        record_path,
        active_clients: if manual {
            "#{window_active_clients}"
        } else {
            "#{session_attached}"
        },
    };
    let requirements = [
        (CLOSE_IDENTITY.to_owned(), identity.to_owned()),
        (format!("#{{{SESSION_OPTION}}}"), direction.to_string()),
        ("#{pane_dead}".into(), "0".into()),
        (guard.active_clients.into(), "0".into()),
        ("#{window_linked}".into(), "0".into()),
        ("#{pane_in_mode}".into(), "0".into()),
        ("#{pane_input_off}".into(), "0".into()),
    ];
    let condition = requirements.into_iter().fold(
        if manual {
            "1"
        } else {
            "#{==:#{window_panes},1}"
        }
        .to_string(),
        |outer, (field, value)| format!("#{{&&:{outer},#{{==:{field},{value}}}}}"),
    );
    let command = format!(
        "set-option -p -t {pane} {GUARD} {} ; select-pane -d -t {pane} ; display-message -p protected",
        guard.token
    );
    if tmux(
        tmux_command,
        &["if-shell", "-F", "-t", pane, &condition, &command],
    )? != "protected"
    {
        return Err("The tmux session is attached, the pane is shared, or terminal input cannot be guarded.".into());
    }
    guard.check(identity)?;
    Ok(guard)
}

pub(super) fn guard_switch<'a>(
    paths: &Paths,
    server: &ServerIdentity,
    tmux_command: &'a Tmux,
    pane: &'a str,
    direction: Uuid,
    identity: &str,
) -> Result<(File, InputGuard<'a>), String> {
    let transaction = try_transaction(paths, server)?;
    let recovery = recovery_path(paths, server);
    recover_guard(tmux_command, &recovery)?;
    let guard = protect_input(tmux_command, pane, direction, identity, recovery, true)?;
    Ok((transaction, guard))
}

fn foreground(
    aliases: &std::collections::HashMap<String, AgentKind>,
    root: u32,
    agent: &AgentProcess,
) -> Result<ProcessTree, String> {
    let mut tree = ProcessTree::default();
    if tree
        .agents_for_roots(&[root], aliases)
        .get(&root)
        .is_none_or(|live| live.fingerprint != agent.fingerprint)
        || !process::can_close_foreground(agent)
    {
        return Err(TARGET_CHANGED.into());
    }
    Ok(tree)
}

#[cfg(target_os = "linux")]
fn force_plan(
    tree: &ProcessTree,
    root: u32,
    agent: u32,
    tmux_command: &Tmux,
    window: &str,
    pane: &str,
    aliases: &std::collections::HashMap<String, AgentKind>,
) -> Result<(Vec<ExecutorChild>, Vec<String>), String> {
    let children = tree
        .executor_children(root, agent, aliases)
        .ok_or(UNBOUND_JOBS)?;
    if children.len() > 32 {
        return Err("Too many child processes to verify for Force quit.".into());
    }
    let rows = tmux(
        tmux_command,
        &["list-panes", "-t", window, "-F", "#{pane_id}"],
    )?;
    if !rows.lines().any(|entry| entry == pane) {
        return Err(TARGET_CHANGED.into());
    }
    let mut other_panes: Vec<_> = rows
        .lines()
        .filter(|entry| *entry != pane)
        .map(str::to_owned)
        .collect();
    other_panes.sort_unstable();
    Ok((children, other_panes))
}

#[cfg(target_os = "linux")]
fn companions_only(children: &[ExecutorChild]) -> bool {
    children
        .iter()
        .all(|child| child.kind != ExecutorChildKind::Work)
}

#[cfg(target_os = "linux")]
#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum ProviderThread {
    Idle,
    Unloaded,
    Active,
}

#[cfg(target_os = "linux")]
#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum TerminalComposer {
    Empty,
    Draft,
    Obscured,
}

#[cfg(target_os = "linux")]
#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProviderState {
    thread: ProviderThread,
    goal_pending: bool,
    terminal: TerminalComposer,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    draft_fingerprint: Option<String>,
}

#[cfg(target_os = "linux")]
fn provider_ready(
    server: &ServerIdentity,
    request: &Request,
    agent: &AgentProcess,
    inspect: bool,
) -> Result<Option<ProviderState>, String> {
    if agent.kind != AgentKind::Codex {
        return Err(format!(
            "{} has no verified close protocol for its queue and draft.",
            agent.kind.display_name()
        ));
    }
    let unavailable = "Could not verify the live Codex queue, turn, and terminal composer.";
    let control = process::live_codex_control_socket(&agent.fingerprint).ok_or(unavailable)?;
    let web = std::env::var_os("TMUX_AGENT_WORKBENCH_WEB_DIR")
        .map(std::path::PathBuf::from)
        .filter(|dir| dir.is_absolute())
        .ok_or(unavailable)?;
    let node = std::env::var("TMUX_AGENT_WORKBENCH_NODE").unwrap_or_else(|_| "node".into());
    let mut command = crate::command::new(&node);
    command
        .arg(web.join("executor-close-probe.mjs"))
        .arg(&server.socket_path)
        .arg(&request.pane)
        .arg(control)
        .arg(request.thread.to_string());
    if inspect {
        command.arg("inspect");
    } else if request.force.is_some() {
        command.arg("force");
    }
    let output = crate::manager_session::command_output(&mut command, Duration::from_secs(5))
        .map_err(|_| unavailable)?;
    match output.status.code() {
        Some(0) if inspect || request.force.is_some() => serde_json::from_slice(&output.stdout)
            .map(Some)
            .map_err(|_| unavailable.into()),
        Some(0) => Ok(None),
        Some(2) => Err("Codex still has queued work.".into()),
        Some(3) => Err("Codex is still working or has an unfinished goal.".into()),
        Some(4) => Err("The Codex terminal has a draft or its composer is obscured.".into()),
        _ => Err(unavailable.into()),
    }
}

#[cfg(target_os = "linux")]
fn process_handle(pid: u32) -> Result<std::os::fd::OwnedFd, String> {
    use std::os::fd::FromRawFd;
    // Bind the signal to the kernel's process identity, even if a PID is
    // recycled between the last process inspection and the signal.
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid as libc::pid_t, 0) };
    if fd < 0 {
        return Err("The kernel could not bind the exact Executor process for closing.".into());
    }
    Ok(unsafe { std::os::fd::OwnedFd::from_raw_fd(fd as _) })
}

#[cfg(target_os = "linux")]
fn signal_process(
    handle: &std::os::fd::OwnedFd,
    signal: libc::c_int,
    may_have_exited: bool,
) -> Result<(), String> {
    use std::os::fd::AsRawFd;
    let fd = handle.as_raw_fd();
    let result = unsafe {
        libc::syscall(
            libc::SYS_pidfd_send_signal,
            fd,
            signal,
            std::ptr::null::<libc::siginfo_t>(),
            0,
        )
    };
    if result != 0
        && !(may_have_exited && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH))
    {
        return Err("The original Executor exited or declined the close signal.".into());
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn wait_for_exit(handle: &std::os::fd::OwnedFd, deadline: Instant) -> bool {
    use std::os::fd::AsRawFd;
    let mut process = libc::pollfd {
        fd: handle.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    let timeout = deadline
        .saturating_duration_since(Instant::now())
        .as_millis() as libc::c_int;
    let stopped = unsafe { libc::poll(&mut process, 1, timeout) };
    stopped > 0 && process.revents & libc::POLLIN != 0
}

pub fn run(paths: &Paths, server: &ServerIdentity, request: Request) -> Result<Value, String> {
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (paths, server, request);
        Err("This machine cannot bind the close signal to the exact Executor process.".into())
    }
    #[cfg(target_os = "linux")]
    checked_close(paths, server, &request)
}

#[cfg(target_os = "linux")]
fn checked_close(
    paths: &Paths,
    server: &ServerIdentity,
    request: &Request,
) -> Result<Value, String> {
    let force_mode = request.inspect_force || request.force.is_some();
    if (request.inspect_force || request.force.is_some()) && !request.manual
        || (request.inspect_force && request.force.is_some())
    {
        return Err("Force quit requires a separate manual review and confirmation.".into());
    }
    let parts: Vec<_> = request.key.split('.').collect();
    if request.since == 0
        || parts.len() != 4
        || !id(&request.pane, '%')
        || parts[2] != &request.pane[1..]
        || [parts[0], parts[1], parts[3]]
            .iter()
            .any(|part| part.parse::<u64>().is_err())
    {
        return Err(TARGET_CHANGED.into());
    }
    let root = parts[3].parse::<u32>().map_err(|_| TARGET_CHANGED)?;
    let tmux_command = Tmux::new(server.clone());
    let _transaction = try_transaction(paths, server)?;
    let guard_path = recovery_path(paths, server);
    if !request.inspect_force {
        recover_guard(&tmux_command, &guard_path)?;
    }
    let status = crate::ipc::call(
        &paths.socket_for_server(&server.key),
        &crate::ipc::Request::new("daemon.status", Value::Null),
        Duration::from_secs(2),
    )
    .map_err(|_| "A live Workbench daemon is unavailable.")?;
    if status["executor_close_protocol"] != PROTOCOL {
        return Err(
            "Update the Workbench daemon on the task-board node to verify in-flight deliveries."
                .into(),
        );
    }
    let snap = snapshot(paths, server).map_err(|_| "A live Workbench inventory is unavailable.")?;
    let session = Session::by_thread(paths, &snap, request.thread)
        .filter(|session| {
            session.agent.target.pane_id == request.pane
                && session.agent.instance_id == request.agent
        })
        .ok_or(TARGET_CHANGED)?;
    let fingerprint = session
        .agent
        .process
        .as_ref()
        .ok_or(TARGET_CHANGED)?
        .clone();
    let started_at = fingerprint.started_at_ticks.saturating_mul(1000);
    if !request.manual && started_at <= request.since {
        return Err("This Executor predates browser draft protection.".into());
    }
    if session.agent.background_tasks > 0 {
        return Err("The Agent has running background tasks.".into());
    }
    if (!force_mode && !dispatch_idle(session.agent))
        || (force_mode && (!live(session.agent) || session.agent.needs_hook_review()))
    {
        return Err("The Executor has not returned to a verified idle state.".into());
    }
    let _task = crate::kanban::try_lock_task(paths, request.task)?;
    // The direction lock protects native launches and direct assignments. The
    // Executor activity lock excludes both board dispatch and provider notices.
    let _direction = lock_legacy_request(paths, server)?;
    let _activity = lock_executor(paths, request.thread)?;
    if close_receipt(paths, request.thread)?
        .is_some_and(|receipt| receipt.instance == request.agent)
    {
        return Ok(json!({ "exited": false }));
    }
    let location = crate::task_placement::target(server, &request.pane)?;
    if location.session_id != session.agent.target.session_id
        || location.window_id != session.agent.target.window_id
    {
        return Err(TARGET_CHANGED.into());
    }
    let identity = format!(
        "{}.{}.{}.{}|{}|{}",
        parts[0], parts[1], request.pane, parts[3], location.session_id, location.window_id
    );
    let roles = panes(&tmux_command, &location.session_id)?;
    let direction = request.direction.to_string();
    let role = roles
        .iter()
        .find(|role| {
            !role.dead
                && role.pane == request.pane
                && role.direction == direction
                && role.window == location.window_id
                && role.role() != Role::DirectionOwner
                && !role.is_team_pane()
        })
        .ok_or(TARGET_CHANGED)?;
    let mut owners = roles
        .iter()
        .filter(|role| role.is_expert() && !role.dead && role.direction == direction);
    if !host_owner(&tmux_command, &location.session_id)?.is_empty()
        || owners
            .next()
            .filter(|owner| owner.window != role.window && owners.next().is_none())
            .is_none()
    {
        return Err("The local direction Owner could not be verified.".into());
    }
    if roles.iter().any(|child| {
        !child.dead
            && child.pane != role.pane
            && (child.team.parent == role.pane
                || (child.is_team_pane() && child.owner(&roles) == Some(&role.pane)))
    }) {
        return Err(
            "The Executor still has a live sub-Agent. Wait for it or close it separately.".into(),
        );
    }
    require_finished_launch(&tmux_command, &role.pane)?;
    if !request.manual && launch_receipt(server, &role.pane).is_none() {
        return Err("This pane has no verified Workbench Executor launch receipt.".into());
    }
    let resumed = format!("#{{{}}}", continuation::RESUME_OPTION);
    let resumed = tmux(
        &tmux_command,
        &["display-message", "-p", "-t", &role.pane, &resumed],
    )?;
    if !resumed.is_empty() && !request.manual {
        return Err("This is a reopened Executor thread.".into());
    }
    if !resumed.is_empty() && resumed != request.thread.to_string() {
        return Err(TARGET_CHANGED.into());
    }
    if reports::pending_for(paths, server, request.thread, &request.pane)? {
        return Err("The Executor has a report waiting to be delivered to its Owner.".into());
    }
    let verify_board = || {
        crate::kanban::auto_close::verify(
            paths,
            server,
            request.task,
            request.revision,
            request.direction,
            request.thread,
            if request.manual {
                1
            } else {
                request.since.max(started_at.saturating_add(1000))
            },
            force_mode,
        )
    };
    let (board, interrupted_tasks) = verify_board()?;
    drop(board);
    let agent = AgentProcess {
        kind: session.agent.kind,
        fingerprint: fingerprint.clone(),
        resume_session_id: None,
    };
    let manifests = crate::manifest::ManifestSet::load(&paths.manifests_dir())
        .map_err(|_| "The Executor's CLI could not be verified.")?;
    let aliases = manifests.aliases();
    let tree = foreground(&aliases, root, &agent)?;
    let inspect_plan = |tree: &ProcessTree| {
        force_plan(
            tree,
            root,
            agent.fingerprint.pid,
            &tmux_command,
            &location.window_id,
            &request.pane,
            &aliases,
        )
    };
    if request.inspect_force {
        let pane = tmux(
            &tmux_command,
            &[
                "display-message",
                "-p",
                "-t",
                &request.pane,
                "#{window_active_clients}|#{window_linked}|#{pane_in_mode}|#{pane_input_off}",
            ],
        )?;
        if pane != "0|0|0|0" {
            return Err(
                "The tmux window is attached, linked, or its terminal input cannot be guarded."
                    .into(),
            );
        }
        let (children, other_panes) = inspect_plan(&tree)?;
        let provider = provider_ready(server, request, &agent, true)?
            .ok_or("Could not verify the live Codex queue, turn, and terminal composer.")?;
        let ordinary = dispatch_idle(session.agent)
            && companions_only(&children)
            && interrupted_tasks.is_empty()
            && provider.thread == ProviderThread::Idle
            && !provider.goal_pending
            && provider.terminal == TerminalComposer::Empty;
        return Ok(json!({ "ordinary": ordinary, "force": ForcePlan {
            children, other_panes, interrupted_tasks, provider,
        } }));
    }
    // A clean terminal is not proof that the checkout is disposable. Fail closed
    // for missing process paths, detached unpublished work and missing remote refs.
    let check_checkout = || -> Result<(), String> {
        if request.manual {
            return Ok(());
        }
        let cwd = std::fs::read_link(format!("/proc/{}/cwd", fingerprint.pid))
            .map_err(|_| "Cannot verify Agent checkout")?;
        let git = |args: &[&str]| -> Result<Vec<u8>, String> {
            let mut cmd = crate::command::new("git");
            cmd.current_dir(&cwd)
                .arg("--no-optional-locks")
                .args(args)
                .env_remove("GIT_DIR")
                .env_remove("GIT_WORK_TREE")
                .env_remove("GIT_INDEX_FILE");
            crate::manager_session::command_output(&mut cmd, Duration::from_secs(5))
                .ok()
                .filter(|o| o.status.success())
                .map(|o| o.stdout)
                .ok_or_else(|| "Cannot verify Git checkout and published HEAD".into())
        };
        if !git(&[
            "status",
            "--porcelain",
            "--untracked-files=all",
            "--ignore-submodules=none",
        ])?
        .is_empty()
            || git(&["rev-list", "--count", "HEAD", "--not", "--remotes"])?.as_slice() != b"0\n"
        {
            return Err("Agent has dirty or unpublished work".into());
        }
        Ok(())
    };
    check_checkout()?;
    let verify_jobs = |tree: &ProcessTree| -> Result<(), String> {
        if let Some(confirmed) = &request.force {
            let (children, other_panes) = inspect_plan(tree)?;
            if children != confirmed.children || other_panes != confirmed.other_panes {
                return Err(FORCE_CHANGED.into());
            }
        } else if !tree
            .executor_children(root, agent.fingerprint.pid, &aliases)
            .is_some_and(|children| companions_only(&children))
        {
            return Err("The Executor pane still has a subordinate or another process.".into());
        }
        Ok(())
    };
    verify_jobs(&tree)?;
    let handle = process_handle(agent.fingerprint.pid)?;
    if !process::is_live_agent(&agent) {
        return Err(TARGET_CHANGED.into());
    }
    let child_handles = request
        .force
        .iter()
        .flat_map(|plan| &plan.children)
        .map(|child| {
            let handle = process_handle(child.pid)?;
            if process::read_proc_start_ticks(sysinfo::Pid::from_u32(child.pid))
                != Some(child.start_ticks)
            {
                return Err(FORCE_CHANGED.to_owned());
            }
            Ok(handle)
        })
        .collect::<Result<Vec<_>, String>>()?;
    let input = protect_input(
        &tmux_command,
        &request.pane,
        request.direction,
        &identity,
        guard_path,
        request.manual,
    )?;
    let provider = provider_ready(server, request, &agent, false)?;
    if request
        .force
        .as_ref()
        .is_some_and(|plan| Some(&plan.provider) != provider.as_ref())
    {
        return Err(FORCE_CHANGED.into());
    }
    continuation::remember(paths, server, role, &session);
    continuation::verify_saved(paths, server, role, &session)?;
    let (_board, interrupted_tasks) = verify_board()?;
    if let Some(plan) = &request.force {
        if plan.interrupted_tasks != interrupted_tasks {
            return Err(FORCE_CHANGED.into());
        }
    }
    // Companion verification is an exception to the pane check, not to
    // the queue, foreground identity, tmux guard, or final process recheck.
    check_checkout()?;
    verify_jobs(&foreground(&aliases, root, &agent)?)?;
    input.check(&identity)?;
    if !process::is_live_agent(&agent) {
        return Err(TARGET_CHANGED.into());
    }
    // Journal the signal before issuing it. A lost reply or process crash
    // must never cause another signal to the same instance.
    let receipt = receipt_path(paths, request.thread);
    crate::state_file::update(&receipt, |saved: &mut Option<CloseReceipt>| {
        *saved = Some(CloseReceipt {
            instance: request.agent.clone(),
        });
        Ok(())
    })?;
    signal_process(
        &handle,
        if request.force.is_some() {
            libc::SIGKILL
        } else {
            libc::SIGTERM
        },
        false,
    )?;
    for handle in &child_handles {
        // The Executor may already have stopped its child. Never send
        // a follow-up signal to a PID without the original pinned handle.
        let _ = signal_process(handle, libc::SIGKILL, true);
    }
    let deadline = Instant::now() + Duration::from_millis(1500);
    let exited = wait_for_exit(&handle, deadline);
    let children_pending = child_handles
        .iter()
        .filter(|handle| !wait_for_exit(handle, deadline))
        .count();
    if children_pending > 0 {
        return Ok(json!({ "exited": false, "childrenPending": children_pending }));
    }
    Ok(json!({ "exited": exited }))
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    #[test]
    fn tmux_input_guard_rejects_changed_pane_and_recovers_interrupted_close() {
        if crate::command::new("tmux").arg("-V").output().is_err() {
            return;
        }
        let directory = tempfile::tempdir().unwrap();
        let server = ServerIdentity::from_socket(directory.path().join("tmux.sock")).unwrap();
        let mux = Tmux::new(server.clone());
        struct Socket(Tmux);
        impl Drop for Socket {
            fn drop(&mut self) {
                let _ = tmux(&self.0, &["kill-server"]);
            }
        }
        let _server = Socket(Tmux::new(server));
        let pane = tmux(
            &mux,
            &[
                "-f",
                "/dev/null",
                "new",
                "-d",
                "-P",
                "-F",
                "#{pane_id}",
                "sleep 20",
            ],
        )
        .unwrap();
        let direction = Uuid::new_v4();
        tmux(
            &mux,
            &[
                "set-option",
                "-t",
                &pane,
                SESSION_OPTION,
                &direction.to_string(),
            ],
        )
        .unwrap();
        let identity = tmux(
            &mux,
            &["display-message", "-p", "-t", &pane, CLOSE_IDENTITY],
        )
        .unwrap();
        let saved = directory.path().join("recovery.json");
        let changed = format!("{identity}7");
        assert!(protect_input(&mux, &pane, direction, &changed, saved.clone(), false).is_err());
        let guard = protect_input(&mux, &pane, direction, &identity, saved.clone(), false).unwrap();
        guard.check(&identity).unwrap();
        // Simulate a process crash that skips Drop.
        std::mem::forget(guard);
        recover_guard(&mux, &saved).unwrap();
        assert!(!saved.exists());
        assert_eq!(
            tmux(
                &mux,
                &["display-message", "-p", "-t", &pane, "#{pane_input_off}"]
            )
            .unwrap(),
            "0"
        );
        recover_guard(&mux, &saved).unwrap();
        let companion = tmux(
            &mux,
            &[
                "split-window",
                "-d",
                "-P",
                "-F",
                "#{pane_id}",
                "-t",
                &pane,
                "sleep 20",
            ],
        )
        .unwrap();
        assert!(protect_input(&mux, &pane, direction, &identity, saved.clone(), false).is_err());
        let guard = protect_input(&mux, &pane, direction, &identity, saved.clone(), true).unwrap();
        assert_eq!(
            tmux(
                &mux,
                &[
                    "display-message",
                    "-p",
                    "-t",
                    &companion,
                    "#{pane_input_off}"
                ]
            )
            .unwrap(),
            "0"
        );
        tmux(&mux, &["break-pane", "-d", "-s", &pane]).unwrap();
        assert!(guard.check(&identity).is_err());
        drop(guard);
        assert!(!saved.exists());
    }
}
