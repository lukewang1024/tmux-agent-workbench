//! A checked close binds an accepted task to one live, private Executor pane.
//! The gateway protects browser input. This module serializes native Workbench
//! activity and controls the only process the transaction is allowed to stop.

use super::*;
use crate::process::{ProcessSource, ProcessTree};

pub(crate) const PROTOCOL: u32 = 1;
const GUARD: &str = "@workbench_executor_close_guard";
const PANE_KEY: &str = "#{pid}.#{start_time}.#{s/^%//:pane_id}.#{pane_pid}";
const TARGET_CHANGED: &str = "The original Executor or its pane changed.";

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
        fs::remove_file(path).map_err(|error| error.to_string())?;
    }
    Ok(())
}

pub fn recover(paths: &Paths, server: &ServerIdentity) -> Result<(), String> {
    let path = recovery_path(paths, server);
    if !path.try_exists().map_err(|error| error.to_string())? {
        return Ok(());
    }
    let _transaction = try_transaction(paths, server)?;
    recover_guard(&Tmux::new(server.clone()), &path)
}

pub(super) fn recover_if_needed(paths: &Paths, server: &ServerIdentity) {
    let _ = recover(paths, server);
}

struct InputGuard<'a> {
    tmux: &'a Tmux,
    pane: &'a str,
    token: Uuid,
    record_path: std::path::PathBuf,
}

impl InputGuard<'_> {
    fn check(&self, key: &str) -> Result<(), String> {
        let format = format!("{PANE_KEY}|#{{pane_input_off}}|#{{session_attached}}|#{{{GUARD}}}");
        if tmux(
            self.tmux,
            &["display-message", "-p", "-t", self.pane, &format],
        )? != format!("{key}|1|0|{}", self.token)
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
            let _ = fs::remove_file(&self.record_path);
        }
    }
}

fn protect_input<'a>(
    tmux_command: &'a Tmux,
    request: &'a Request,
    record_path: std::path::PathBuf,
) -> Result<InputGuard<'a>, String> {
    let token = Uuid::new_v4();
    crate::state_file::update(&record_path, |saved: &mut Option<GuardRecord>| {
        *saved = Some(GuardRecord {
            pane: request.pane.clone(),
            token,
        });
        Ok(())
    })?;
    let guard = InputGuard {
        tmux: tmux_command,
        pane: &request.pane,
        token,
        record_path,
    };
    let pane = guard.pane;
    let requirements = [
        (PANE_KEY.to_owned(), request.key.clone()),
        (
            format!("#{{{SESSION_OPTION}}}"),
            request.direction.to_string(),
        ),
        ("#{pane_dead}".into(), "0".into()),
        ("#{session_attached}".into(), "0".into()),
        ("#{window_linked}".into(), "0".into()),
        ("#{window_panes}".into(), "1".into()),
        ("#{pane_in_mode}".into(), "0".into()),
        ("#{pane_input_off}".into(), "0".into()),
    ];
    let condition = requirements
        .into_iter()
        .fold("1".to_string(), |outer, (field, value)| {
            format!("#{{&&:{outer},#{{==:{field},{value}}}}}")
        });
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
    guard.check(&request.key)?;
    Ok(guard)
}

fn foreground(paths: &Paths, request: &Request, agent: &AgentProcess) -> Result<(), String> {
    let root = request
        .key
        .rsplit('.')
        .next()
        .and_then(|id| id.parse::<u32>().ok())
        .ok_or(TARGET_CHANGED)?;
    let manifests = crate::manifest::ManifestSet::load(&paths.manifests_dir())
        .map_err(|_| "The Executor's CLI could not be verified.")?;
    let mut tree = ProcessTree::default();
    if tree
        .agents_for_roots(&[root], &manifests.aliases())
        .get(&root)
        .is_none_or(|live| live.fingerprint != agent.fingerprint)
        || !process::can_close_foreground(agent)
    {
        return Err(TARGET_CHANGED.into());
    }
    if !tree.pane_has_no_other_jobs(root, agent.fingerprint.pid) {
        return Err("The Executor pane still has a subordinate or another process.".into());
    }
    Ok(())
}

fn provider_ready(
    server: &ServerIdentity,
    request: &Request,
    agent: &AgentProcess,
) -> Result<(), String> {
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
    let output = crate::manager_session::command_output(&mut command, Duration::from_secs(5))
        .map_err(|_| unavailable)?;
    match output.status.code() {
        Some(0) => Ok(()),
        Some(2) => Err("Codex still has queued work.".into()),
        Some(3) => Err("Codex is still working or has an unfinished goal.".into()),
        Some(4) => Err("The Codex terminal has a draft or its composer is obscured.".into()),
        _ => Err(unavailable.into()),
    }
}

#[cfg(target_os = "linux")]
fn process_handle(agent: &AgentProcess) -> Result<std::os::fd::OwnedFd, String> {
    use std::os::fd::FromRawFd;
    let pid = agent.fingerprint.pid as libc::pid_t;
    // Bind the signal to the kernel's process identity, even if a PID is
    // recycled between the last process inspection and the signal.
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
    if fd < 0 {
        return Err("The kernel could not bind the exact Executor process for closing.".into());
    }
    let handle = unsafe { std::os::fd::OwnedFd::from_raw_fd(fd as _) };
    if !process::is_live_agent(agent) {
        return Err(TARGET_CHANGED.into());
    }
    Ok(handle)
}

#[cfg(target_os = "linux")]
fn stop_process(handle: &std::os::fd::OwnedFd) -> Result<bool, String> {
    use std::os::fd::AsRawFd;
    let fd = handle.as_raw_fd();
    let result = unsafe {
        libc::syscall(
            libc::SYS_pidfd_send_signal,
            fd,
            libc::SIGTERM,
            std::ptr::null::<libc::siginfo_t>(),
            0,
        )
    };
    if result != 0 {
        return Err("The original Executor exited or declined the close signal.".into());
    }
    let mut process = libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    };
    let stopped = unsafe { libc::poll(&mut process, 1, 1500) };
    Ok(stopped > 0 && process.revents & libc::POLLIN != 0)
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
    let tmux_command = Tmux::new(server.clone());
    let _transaction = try_transaction(paths, server)?;
    let guard_path = recovery_path(paths, server);
    recover_guard(&tmux_command, &guard_path)?;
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
    if fingerprint.started_at_ticks.saturating_mul(1000) <= request.since {
        return Err("This Executor predates browser draft protection.".into());
    }
    if !dispatch_idle(session.agent) {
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
        || roles.iter().any(|child| {
            !child.dead
                && child.pane != role.pane
                && (child.team.parent == role.pane
                    || (child.is_team_pane() && child.owner(&roles) == Some(&role.pane)))
        })
    {
        return Err(
            "The local direction Owner or absence of subordinates could not be verified.".into(),
        );
    }
    require_finished_launch(&tmux_command, &role.pane)?;
    if launch_receipt(server, &role.pane).is_none() {
        return Err("This pane has no verified Workbench Executor launch receipt.".into());
    }
    let resumed = format!("#{{{}}}", continuation::RESUME_OPTION);
    if !tmux(
        &tmux_command,
        &["display-message", "-p", "-t", &role.pane, &resumed],
    )?
    .is_empty()
    {
        return Err("This is a reopened Executor thread.".into());
    }
    if reports::pending_for(paths, server, request.thread, &request.pane)? {
        return Err("The Executor has a report waiting to be delivered to its Owner.".into());
    }
    // Verify task/notice state again after probing the provider. Only the
    // final check and signal need to hold the board lock.
    let verify_board = || {
        crate::kanban::auto_close::verify(
            paths,
            server,
            request.task,
            request.revision,
            request.direction,
            request.thread,
            request.since.max(
                fingerprint
                    .started_at_ticks
                    .saturating_mul(1000)
                    .saturating_add(1000),
            ),
        )
    };
    drop(verify_board()?);
    let agent = AgentProcess {
        kind: session.agent.kind,
        fingerprint: fingerprint.clone(),
        resume_session_id: None,
    };
    foreground(paths, request, &agent)?;
    let handle = process_handle(&agent)?;
    let input = protect_input(&tmux_command, request, guard_path)?;
    provider_ready(server, request, &agent)?;
    foreground(paths, request, &agent)?;
    continuation::remember(paths, server, role, &session);
    continuation::verify_saved(paths, server, role, &session)?;
    let _board = verify_board()?;
    input.check(&request.key)?;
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
    let exited = stop_process(&handle)?;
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
        let mut request = Request {
            key: tmux(&mux, &["display-message", "-p", "-t", &pane, PANE_KEY]).unwrap(),
            pane,
            agent: String::new(),
            direction,
            thread: Uuid::new_v4(),
            task: 1,
            revision: 1,
            since: 1,
        };
        let saved = directory.path().join("recovery.json");
        let original = request.key.clone();
        request.key.push('7');
        assert!(protect_input(&mux, &request, saved.clone()).is_err());
        request.key = original;
        let guard = protect_input(&mux, &request, saved.clone()).unwrap();
        guard.check(&request.key).unwrap();
        // Simulate a process crash that skips Drop.
        std::mem::forget(guard);
        recover_guard(&mux, &saved).unwrap();
        assert!(!saved.exists());
        assert_eq!(
            tmux(
                &mux,
                &[
                    "display-message",
                    "-p",
                    "-t",
                    &request.pane,
                    "#{pane_input_off}"
                ]
            )
            .unwrap(),
            "0"
        );
        recover_guard(&mux, &saved).unwrap();
    }
}
