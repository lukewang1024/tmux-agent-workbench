use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};

use super::*;
use crate::kanban::{
    Executor,
    routing::{self, Profile},
};
use crate::tmux::TmuxSource;

pub(crate) const RESUME_OPTION: &str = "@workbench_continuation_thread";
const RESUME_STARTED_OPTION: &str = "@workbench_continuation_started";

fn unix_seconds() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct ProfileCheck {
    pub expected: Option<Profile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub(crate) enum ContinuationTarget {
    Ready {
        executor: Executor,
        pane: String,
        resumed: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        actual: Option<Profile>,
    },
    Restorable {
        provider: AgentKind,
    },
    Starting {
        pane: String,
    },
    Unavailable {
        reason: String,
    },
    Waiting {
        reason: String,
    },
}

fn unavailable(reason: impl Into<String>) -> ContinuationTarget {
    ContinuationTarget::Unavailable {
        reason: reason.into(),
    }
}

fn waiting(reason: impl Into<String>) -> ContinuationTarget {
    ContinuationTarget::Waiting {
        reason: reason.into(),
    }
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
struct SavedExecutor {
    direction: Uuid,
    kind: AgentKind,
    native_id: String,
    provider_id: Option<String>,
    #[serde(default)]
    native_antigravity_mode: Option<String>,
    cwd: PathBuf,
    environment: Vec<(String, String)>,
    server: String,
    pane: String,
    #[serde(default)]
    host_owner: String,
    #[serde(default)]
    subdirection_owner: bool,
}

fn archive(paths: &Paths, direction: Uuid, thread: Uuid) -> PathBuf {
    paths
        .state_dir
        .join("executor-sessions")
        .join(direction.to_string())
        .join(format!("{thread}.json"))
}

pub(super) fn remember(
    paths: &Paths,
    server: &ServerIdentity,
    role: &PaneRole,
    session: &Session<'_>,
) {
    // Persist only a verified provider identity and the paths needed to reopen
    // its local store. Credentials and proxy values stay in process config.
    let tmux = Tmux::new(server.clone());
    let found = (|| -> Option<SavedExecutor> {
        let kind = session.agent.kind;
        let native_antigravity_mode = session
            .native_antigravity
            .as_ref()
            .map(|native| native.mode.clone());
        let provider_id = if let Some(native) = &session.native_antigravity {
            Some(native.provider_id.clone())
        } else if kind == AgentKind::Antigravity {
            workflow::local_session(paths, session.agent)?.0.native_id
        } else {
            None
        };
        let fingerprint = session.agent.process.clone()?;
        let environment = process::agent_environment(
            &AgentProcess {
                kind,
                fingerprint,
                resume_session_id: None,
            },
            QUEUE_ENVIRONMENT,
        )?;
        let cwd = PathBuf::from(
            super::tmux(
                &tmux,
                &[
                    "display-message",
                    "-p",
                    "-t",
                    &role.pane,
                    "#{pane_current_path}",
                ],
            )
            .ok()?,
        )
        .canonicalize()
        .ok()?;
        Some(SavedExecutor {
            direction: Uuid::parse_str(&role.direction).ok()?,
            kind,
            native_id: session.native_id.clone(),
            provider_id,
            native_antigravity_mode,
            cwd,
            environment,
            server: server.key.clone(),
            pane: role.pane.clone(),
            host_owner: host_owner(&tmux, &role.session).ok()?,
            subdirection_owner: role.role() == Role::SubdirectionOwner,
        })
    })();
    if let Some(found) = found {
        let path = archive(paths, found.direction, session.thread);
        if crate::state_file::read::<Option<SavedExecutor>>(&path)
            .is_ok_and(|saved| saved.as_ref() == Some(&found))
        {
            return;
        }
        // Do not let a copy of this session in another direction claim the archive.
        let _ = crate::state_file::update(&path, |saved: &mut Option<SavedExecutor>| {
            if saved.as_ref().is_none_or(|previous| {
                previous.direction == found.direction && previous.server == found.server
            }) {
                *saved = Some(found);
            }
            Ok(())
        });
    }
}

pub(super) fn verify_saved(
    paths: &Paths,
    server: &ServerIdentity,
    role: &PaneRole,
    session: &Session<'_>,
) -> Result<(), String> {
    let direction = Uuid::parse_str(&role.direction).map_err(|error| error.to_string())?;
    let saved: Option<SavedExecutor> =
        crate::state_file::read(&archive(paths, direction, session.thread))?;
    if saved.is_none_or(|saved| {
        saved.direction != direction
            || saved.server != server.key
            || saved.pane != role.pane
            || saved.kind != session.agent.kind
            || saved.native_id != session.native_id
            || !saved.cwd.is_dir()
    }) {
        return Err("The original Executor's resume record could not be saved.".into());
    }
    Ok(())
}

struct Member {
    pane: String,
    dead: bool,
    thread: String,
    started: Option<u64>,
}

fn members(tmux: &Tmux, session: &str) -> Result<Vec<Member>, String> {
    let format =
        format!("#{{pane_id}}\t#{{pane_dead}}\t#{{{RESUME_OPTION}}}\t#{{{RESUME_STARTED_OPTION}}}");
    super::tmux(tmux, &["list-panes", "-s", "-t", session, "-F", &format])?
        .lines()
        .map(|row| {
            let fields: Vec<_> = row.split('\t').collect();
            match fields.as_slice() {
                [pane, dead @ ("0" | "1"), thread, started] if id(pane, '%') => Ok(Member {
                    pane: (*pane).to_owned(),
                    dead: *dead == "1",
                    thread: (*thread).to_owned(),
                    started: started.parse().ok(),
                }),
                _ => Err("Workbench could not verify the direction's panes".into()),
            }
        })
        .collect()
}

// Older task cards contain only a workflow UUID. Recover a provider ID only
// when its on-disk header matches that UUID and its original working
// directory still belongs to this exact Workbench direction.
fn legacy_session(
    paths: &Paths,
    server: &ServerIdentity,
    thread: Uuid,
    direction: Uuid,
    host: &str,
) -> Option<SavedExecutor> {
    let home = std::env::var_os("HOME").map(PathBuf::from)?;
    let members = paths
        .state_dir
        .join("directions")
        .join(direction.to_string())
        .join("members")
        .canonicalize()
        .ok()?;
    let codex = std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".codex"));
    let trae = std::env::var_os("TRAECLI_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::var_os("TRAE_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".trae"))
                .join("cli")
        });
    let mut found = HashSet::new();
    let mut matches = Vec::new();
    let mut budget = 30_000;
    for (kind, root) in [
        (AgentKind::Codex, codex.join("sessions")),
        (AgentKind::Codex, codex.join("archived_sessions")),
        (AgentKind::Trae, trae.join("sessions")),
        (AgentKind::Trae, trae.join("cli/sessions")),
    ] {
        let Ok(root) = root.canonicalize() else {
            continue;
        };
        if found.insert((kind, root.clone())) {
            scan_rollouts(&root, kind, thread, &members, &mut budget, &mut matches, 3);
        }
    }
    if budget == 0 || matches.len() != 1 {
        return None;
    }
    let (kind, native_id, cwd) = matches.pop()?;
    Some(SavedExecutor {
        direction,
        kind,
        native_id,
        provider_id: None,
        native_antigravity_mode: None,
        cwd,
        environment: QUEUE_ENVIRONMENT
            .iter()
            .filter_map(|key| {
                std::env::var(key)
                    .ok()
                    .map(|value| ((*key).to_owned(), value))
            })
            .collect(),
        server: server.key.clone(),
        pane: String::new(),
        host_owner: host.into(),
        subdirection_owner: !host.is_empty(),
    })
}

fn scan_rollouts(
    directory: &Path,
    kind: AgentKind,
    thread: Uuid,
    members: &Path,
    budget: &mut usize,
    matches: &mut Vec<(AgentKind, String, PathBuf)>,
    depth: usize,
) {
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        if *budget == 0 || matches.len() > 1 {
            return;
        }
        *budget -= 1;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir()
            && depth > 0
            && name.len() <= 4
            && name.bytes().all(|byte| byte.is_ascii_digit())
        {
            scan_rollouts(
                &entry.path(),
                kind,
                thread,
                members,
                budget,
                matches,
                depth - 1,
            );
            continue;
        }
        if !file_type.is_file() || !name.starts_with("rollout-") || !name.ends_with(".jsonl") {
            continue;
        }
        let stem = name.trim_end_matches(".jsonl");
        let Some(id) = stem
            .len()
            .checked_sub(36)
            .and_then(|start| stem.get(start..))
        else {
            continue;
        };
        if kind.workflow_thread(id) != Some(thread) {
            continue;
        }
        let Ok(file) = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(entry.path())
        else {
            continue;
        };
        let mut header = Vec::new();
        if BufReader::new(file)
            .take(65_536)
            .read_until(b'\n', &mut header)
            .is_err()
            || header.last() != Some(&b'\n')
        {
            continue;
        }
        let Ok(row) = serde_json::from_slice::<Value>(&header) else {
            continue;
        };
        let meta = &row["payload"];
        if row["type"] != "session_meta"
            || meta["id"] != id
            || (!meta["session_id"].is_null() && meta["session_id"] != id)
        {
            continue;
        }
        if let Some(cwd) = meta["cwd"]
            .as_str()
            .and_then(|cwd| Path::new(cwd).canonicalize().ok())
            .filter(|cwd| cwd.is_dir() && cwd.starts_with(members) && cwd != members)
        {
            matches.push((kind, id.to_owned(), cwd));
        }
    }
}

fn provider(kind: AgentKind) -> Option<&'static str> {
    match kind {
        AgentKind::Codex => Some("codex"),
        AgentKind::Trae => Some("traex"),
        AgentKind::Antigravity => Some("agy"),
        _ => None,
    }
}

fn credentials(program: &str, saved: &SavedExecutor) -> Option<ContinuationTarget> {
    if saved.kind == AgentKind::Antigravity {
        // AGY verifies account access on ACP resume and preserves its failure
        // in the recovered terminal.
        return None;
    }
    let mut command = queue_command(program, &saved.environment);
    command.args(["login", "status"]).current_dir(&saved.cwd);
    let status =
        crate::manager_session::command_output(&mut command, Duration::from_secs(2)).ok()?;
    let missing = [&status.stdout, &status.stderr].iter().any(|output| {
        String::from_utf8_lossy(output)
            .trim()
            .eq_ignore_ascii_case("not logged in")
    });
    missing.then(|| unavailable(format!(
        "{program} has no credentials in the original profile. Run {program} login on that node with the original profile, then retry or use a verified replacement."
    )))
}

fn command(paths: &Paths, saved: &SavedExecutor) -> Result<Vec<String>, String> {
    match saved.kind {
        AgentKind::Codex => Ok(vec![
            "codex".into(),
            "resume".into(),
            saved.native_id.clone(),
        ]),
        AgentKind::Trae => Ok(vec![
            "traex".into(),
            "resume".into(),
            saved.native_id.clone(),
        ]),
        AgentKind::Antigravity => {
            let provider = saved
                .provider_id
                .as_deref()
                .ok_or("Missing Antigravity provider session ID.")?;
            if let Some(mode) = saved.native_antigravity_mode.as_deref() {
                LaunchSettings::native_antigravity_continuation(
                    paths,
                    &saved.native_id,
                    provider,
                    mode,
                )
            } else {
                LaunchSettings::antigravity_continuation(paths, &saved.native_id, provider)
            }
            .map_err(|error| error.to_string())
        }
        _ => Err("This provider does not support Workbench continuation.".into()),
    }
}

fn launch_saved(
    paths: &Paths,
    tmux: &Tmux,
    session: &str,
    executor: &Executor,
    direction: Uuid,
    saved: &SavedExecutor,
    selected: Option<&Profile>,
) -> Result<ContinuationTarget, String> {
    let cwd = saved
        .cwd
        .to_str()
        .ok_or("Invalid Executor working directory.")?;
    let title = member_title(&executor.title).unwrap_or("Executor");
    let argv = if let Some(selected) = selected {
        LaunchSettings::for_recovery(selected, &saved.native_id)?
    } else {
        command(paths, saved)?
    };
    // Use the original local profile directories. A profile selected by the
    // calling Owner or inherited from another tmux Session must not win.
    let mut environment = vec!["env".to_owned()];
    for key in QUEUE_ENVIRONMENT {
        environment.extend(["-u".into(), (*key).into()]);
    }
    environment.extend(
        saved
            .environment
            .iter()
            .map(|(key, value)| format!("{key}={value}")),
    );
    environment.extend(argv);
    let command = format!(
        "exec {}",
        environment
            .iter()
            .map(|arg| shell_quote(arg))
            .collect::<Vec<_>>()
            .join(" ")
    );
    let pane = start_window(tmux, session, title, cwd, "exec sleep 45")?;
    let mark = super::tmux(
        tmux,
        &[
            "set-option",
            "-p",
            "-t",
            &pane,
            RESUME_OPTION,
            &executor.thread.to_string(),
            ";",
            "set-option",
            "-p",
            "-t",
            &pane,
            RESUME_STARTED_OPTION,
            &unix_seconds().to_string(),
            ";",
            "set-option",
            "-p",
            "-t",
            &pane,
            "remain-on-exit",
            "on",
            ";",
            "set-option",
            "-w",
            "-t",
            &pane,
            TITLE_OPTION,
            &direction.to_string(),
        ],
    );
    let mark = mark.and_then(|_| {
        if saved.subdirection_owner {
            super::tmux(
                tmux,
                &[
                    "set-option",
                    "-p",
                    "-t",
                    &pane,
                    SUBDIRECTION_OPTION,
                    &direction.to_string(),
                ],
            )?;
        }
        Ok(())
    });
    if let Err(error) = mark {
        let _ = super::tmux(tmux, &["kill-pane", "-t", &pane]);
        return Err(error);
    }
    if let Err(error) = respawn(tmux, &pane, cwd, &command, None) {
        let _ = super::tmux(tmux, &["kill-pane", "-t", &pane]);
        return Ok(unavailable(format!(
            "Workbench could not start the original Executor: {error}. No follow-up was sent."
        )));
    }
    Ok(ContinuationTarget::Starting { pane })
}

fn direction_session(
    tmux: &Tmux,
    direction: &str,
    hosting_for: &str,
) -> Result<Option<String>, String> {
    let rows = super::tmux(
        tmux,
        &[
            "list-sessions",
            "-F",
            "#{session_id}\t#{@workbench_direction}\t#{@workbench_direction_host_owner}",
        ],
    )?;
    let mut matches = rows.lines().filter_map(|row| {
        let mut fields = row.split('\t');
        let session = fields.next()?;
        (fields.next()? == direction && fields.next().unwrap_or_default() == hosting_for)
            .then_some(session)
    });
    let session = matches.next();
    if matches.next().is_some() {
        return Err(
            "The Executor direction exists in multiple tmux sessions. Inspect its original node."
                .into(),
        );
    }
    Ok(session.map(str::to_owned))
}

fn reopen_host(tmux: &Tmux, direction: &str, host: &str) -> Result<(String, String), String> {
    let name = format!("workbench-executors-{direction}");
    let result = super::tmux(
        tmux,
        &[
            "new-session",
            "-d",
            "-s",
            &name,
            "-P",
            "-F",
            "#{session_id}\t#{pane_id}",
            "exec sleep 45",
        ],
    )?;
    let (session, pane) = result
        .split_once('\t')
        .ok_or("tmux did not return the recovered Executor host")?;
    if !id(session, '$') || !id(pane, '%') {
        return Err("tmux returned an invalid Executor host".into());
    }
    for (option, value) in [
        (OWNER_CLOSED_OPTION, direction),
        (HOST_OPTION, host),
        (SESSION_OPTION, direction),
    ] {
        if let Err(error) = super::tmux(tmux, &["set-option", "-t", session, option, value]) {
            let _ = super::tmux(tmux, &["kill-pane", "-t", pane]);
            return Err(error);
        }
    }
    Ok((session.into(), pane.into()))
}

pub(crate) fn continue_executor(
    paths: &Paths,
    server: &ServerIdentity,
    executor: &Executor,
    direction: Uuid,
    hosting_for: Option<&str>,
    launch: bool,
    profile: Option<&ProfileCheck>,
) -> Result<ContinuationTarget, String> {
    let _guard = if launch {
        Some(lock(paths, server)?)
    } else {
        None
    };
    let host = hosting_for.unwrap_or_default();
    let snap = snapshot(paths, server)?;
    let tmux = Tmux::new(server.clone());
    let direction_id = direction.to_string();
    let session = direction_session(&tmux, &direction_id, host)?;
    if let Some(session) = &session {
        verify_direction(&tmux, session, &direction_id)?;
        if host.is_empty() {
            owner_target(server, session)?;
        }
    } else if host.is_empty() {
        return Ok(waiting(
            "The original direction is closed. Open its Owner's direction before continuing.",
        ));
    }
    let panes = session
        .as_deref()
        .map(|session| members(&tmux, session))
        .transpose()?
        .unwrap_or_default();
    let rows = super::tmux(
        &tmux,
        &["list-panes", "-a", "-F", "#{pane_id}\t#{pane_dead}"],
    )?;
    let live_panes = rows
        .lines()
        .filter_map(|line| line.strip_suffix("\t0"))
        .collect::<HashSet<_>>();
    let thread = executor.thread.to_string();
    let mut recovery_panes = panes.iter().filter(|member| member.thread == thread);
    let recovery = recovery_panes.next();
    if recovery_panes.next().is_some() {
        return Ok(waiting(
            "Multiple panes are marked for the original session. Inspect its node before retrying.",
        ));
    }
    let mut observed = snap.agents.iter().filter(|agent| {
        !agent.exited
            && live_panes.contains(agent.target.pane_id.as_str())
            && (agent
                .verified_session_id
                .as_deref()
                .and_then(|id| agent.kind.workflow_thread(id))
                == Some(executor.thread)
                || workflow::observed_thread(paths, agent) == Some(executor.thread))
    });
    if let Some(agent) = observed.next() {
        if observed.next().is_some()
            || agent.stale
            || Some(agent.target.session_id.as_str()) != session.as_deref()
            || recovery.is_some_and(|member| !member.dead && member.pane != agent.target.pane_id)
        {
            return Ok(waiting(
                "The original thread is active, duplicated or still being checked. Inspect its node before retrying.",
            ));
        }
        if let Some(session) = Session::verify(paths, agent)
            && let Err(reason) = session.require_delivery()
        {
            return Ok(waiting(reason));
        }
        if !dispatch_idle(agent) {
            return Ok(waiting(
                "The original Executor is busy or blocked. Check its terminal and retry when idle.",
            ));
        }
        let pane = &agent.target.pane_id;
        let resumed = recovery.is_some_and(|member| &member.pane == pane);
        if resumed && agent.kind == AgentKind::Codex {
            // Codex retains the original title while displaying a read-only
            // recovery screen if another app still owns the thread.
            let screen = tmux
                .capture_bottom(pane, 18, 4096)
                .map_err(|error| error.to_string())?;
            if screen.contains("This conversation is open in another app") {
                return Ok(waiting(
                    "Codex opened the original history in read-only mode because another app owns the thread. Close the other view before retrying.",
                ));
            }
        }
        let checked = match verified_kanban_executor(paths, server, Some(direction), pane) {
            Ok(checked) if checked.thread == executor.thread => checked,
            _ => {
                return Ok(waiting(
                    "The original Executor changed during verification. Refresh and retry.",
                ));
            }
        };
        let actual = if let Some(profile) = profile {
            let actual = match continuation_live_profile(paths, server, pane, checked.thread) {
                Ok(actual) => actual,
                Err(reason) => return Ok(waiting(reason)),
            };
            if resumed && profile.expected.as_ref() != Some(&actual) {
                return Ok(waiting(
                    "The recovered Executor's live profile differs from the saved profile. Inspect the original terminal or choose a verified replacement.",
                ));
            }
            Some(actual)
        } else {
            None
        };
        return Ok(ContinuationTarget::Ready {
            executor: checked,
            pane: pane.clone(),
            resumed,
            actual,
        });
    }
    if let Some(member) = recovery {
        let pane = &member.pane;
        return Ok(if member.dead {
            unavailable(format!(
                "Recovery exited in {pane}. Inspect the retained terminal. After fixing login or CLI support, close this failed recovery pane and retry; use a verified replacement when the original history cannot be opened."
            ))
        } else if member
            .started
            .is_some_and(|started| unix_seconds().saturating_sub(started) >= 45)
        {
            waiting(format!(
                "Recovery is open in {pane}, but Workbench still has not verified the original session. Inspect the terminal for session, login, or hook confirmation. No follow-up has been queued."
            ))
        } else {
            ContinuationTarget::Starting { pane: pane.clone() }
        });
    }
    let saved = crate::state_file::read::<Option<SavedExecutor>>(&archive(
        paths,
        direction,
        executor.thread,
    ))?
    .or_else(|| legacy_session(paths, server, executor.thread, direction, host));
    let Some(saved) = saved.filter(|saved| {
        saved.direction == direction
            && saved.host_owner == host
            && saved.kind.workflow_thread(&saved.native_id) == Some(executor.thread)
    }) else {
        return Ok(unavailable(
            "Workbench has no verified recovery record for this Executor. If the original terminal is available, open that exact conversation in its direction and retry. Otherwise use a verified replacement.",
        ));
    };
    if saved.server != server.key {
        return Ok(waiting(
            "The original Executor was recorded on a different tmux server. Check that server before attempting recovery or reassignment.",
        ));
    }
    // A missing binding during login, refresh or a provider upgrade is not
    // evidence that a still-present pane has stopped.
    if live_panes.contains(saved.pane.as_str()) {
        return Ok(waiting(
            "The original pane is still alive without verified session identity. Inspect it before retrying.",
        ));
    }
    let Some(program) = provider(saved.kind) else {
        return Ok(unavailable(
            "This provider does not support Workbench session continuation.",
        ));
    };
    if !crate::menu_context::executable(program) {
        return Ok(unavailable(format!(
            "Install {program} on the original node to recover the session, or use a verified replacement."
        )));
    }
    if saved.cwd.canonicalize().ok().as_deref() != Some(Path::new(&saved.cwd)) {
        return Ok(unavailable(
            "The original working directory is unavailable. Restore it on the original node or use a verified replacement.",
        ));
    }
    if let Some(blocker) = credentials(program, &saved) {
        return Ok(blocker);
    }
    let selected = if let Some(profile) = profile {
        let Some(expected) = profile.expected.as_ref() else {
            return Ok(unavailable(
                "This older assignment has no verified model for automatic recovery. Reopen the original session manually or explicitly choose a verified replacement.",
            ));
        };
        if expected.cli != program || !matches!(program, "codex" | "traex") {
            return Ok(unavailable(
                "This provider's saved account and model cannot be verified for automatic recovery. Reopen the original session or explicitly choose a verified replacement.",
            ));
        }
        let command = queue_command(program, &saved.environment);
        if !launch_login_status(command, program == "traex") {
            return Ok(unavailable(
                "Could not verify the original CLI's account on this node. Sign in to its original profile or choose a verified replacement.",
            ));
        }
        let catalog = if program == "codex" {
            routing::codex_models_with(&saved.environment)
        } else if staged_readback("traex") == Some(StartupReadback::Terminal) {
            routing::traex_models_with(&saved.environment)
        } else {
            Err("This node does not support live TraeX recovery verification.".into())
        };
        if let Err(reason) = catalog
            .and_then(|models| routing::validate_provider_model(expected, &models))
            .and_then(|()| LaunchSettings::for_recovery(expected, &saved.native_id).map(|_| ()))
        {
            return Ok(unavailable(reason));
        }
        Some(expected)
    } else {
        None
    };
    if !launch {
        return Ok(ContinuationTarget::Restorable {
            provider: saved.kind,
        });
    }
    if let Some(session) = session {
        return launch_saved(
            paths, &tmux, &session, executor, direction, &saved, selected,
        );
    }
    let (session, bootstrap) = reopen_host(&tmux, &direction_id, host)?;
    let result = launch_saved(
        paths, &tmux, &session, executor, direction, &saved, selected,
    );
    let _ = super::tmux(&tmux, &["kill-pane", "-t", &bootstrap]);
    result
}

pub(crate) fn continuation_live_profile(
    paths: &Paths,
    server: &ServerIdentity,
    pane: &str,
    thread: Uuid,
) -> Result<Profile, String> {
    let agent = verified_dispatch_agent(paths, server, pane, thread)?;
    let missing = "The original Executor's model or account could not be verified. Open its terminal or choose a verified replacement.";
    if agent.kind == AgentKind::Codex {
        let (verified, ready, footer) = dispatch_executor_screen(paths, server, None, pane)?;
        if verified.thread != thread || !ready || !dispatch_agent_login(&agent) {
            return Err(missing.into());
        }
        return routing::parse_codex_footer(&footer, &routing::codex_models()?)
            .ok_or_else(|| missing.into());
    }
    provider_dispatch_profile(paths, server, &agent, thread)
        .1
        .ok_or_else(|| missing.into())
}

pub(crate) fn verify_continuation_fallback(
    paths: &Paths,
    server: &ServerIdentity,
    direction: Uuid,
    pane: &str,
    thread: Uuid,
) -> Result<Executor, String> {
    let executor = verified_kanban_executor(paths, server, Some(direction), pane)?;
    if executor.thread != thread {
        return Err(
            "The replacement pane contains a different thread. Refresh kanban executors and retry."
                .into(),
        );
    }
    if !snapshot(paths, server)?.agents.iter().any(|agent| {
        agent.target.pane_id == pane
            && workflow::observed_thread(paths, agent) == Some(thread)
            && dispatch_idle(agent)
    }) {
        return Err("The replacement Executor must be verified and idle.".into());
    }
    Ok(executor)
}
