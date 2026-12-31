use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::os::unix::process::CommandExt;
use std::process::Stdio;
use std::time::{Duration, Instant};

use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::agent_message::{
    Address as MessageAddress, Content as MessageContent, Envelope as MessageEnvelope,
    Role as MessageRole, Sender as MessageSender,
};
use crate::model::{AgentKind, AgentSnapshot, Snapshot};
use crate::paths::Paths;
use crate::process::{self, AgentProcess, DirectionCaller};
use crate::server::ServerIdentity;
use crate::status_menu::{LaunchSettings, Tool, shell_quote};
use crate::tmux::Tmux;

pub mod agent_switch;
pub mod auto_close;
pub mod cli_defaults;
mod continuation;
pub mod dispatch_models;
pub mod executor_defaults;
mod reports;
pub mod rules;
mod workflow;
pub(crate) use continuation::{
    ContinuationTarget, ProfileCheck, continuation_live_profile, continue_executor,
    verify_continuation_fallback,
};
pub use reports::stage_report;
use workflow::Session;
pub(crate) use workflow::observed_thread as workflow_thread;

pub const SESSION_OPTION: &str = "@workbench_direction";
pub const EXPERT_OPTION: &str = "@workbench_direction_expert";
pub(crate) const TITLE_OPTION: &str = "@workbench_direction_title";
pub(crate) const TITLE_FORMAT: &str =
    "#{&&:#{@workbench_direction},#{==:#{@workbench_direction_title},#{@workbench_direction}}}";
pub(crate) const MANUAL_REVISION: &str = "@workbench_direction_rename_revision";
pub(crate) const MANUAL_PANE_TITLE: &str = "@workbench_direction_pane_title";
pub(crate) const MANUAL_TITLE_FORMAT: &str = "#{?#{&&:#{@workbench_direction},#{@workbench_direction_rename_revision}},#{?#{@workbench_direction_pane_title},p#{@workbench_direction_pane_title},w#{window_name}},}";
const SUBDIRECTION_OPTION: &str = "@workbench_direction_subdirection_owner";
const COMPLETE_OPTION: &str = "@workbench_direction_complete";
const PARENT_OPTION: &str = "@workbench_direction_parent";
const THREAD_OPTION: &str = "@workbench_direction_thread";
pub(crate) const OWNER_CLOSED_OPTION: &str = "@workbench_direction_owner_closed";
const HOST_OPTION: &str = "@workbench_direction_host_owner";
const HOST_REQUEST: &str = "@workbench_direction_host_request";
const LAUNCH_STATE: &str = "@workbench_direction_launch_state";
const LAUNCH_DIR: &str = "@workbench_direction_launch_dir";
const WINDOW_TITLE: &str = "Agent";
const INSTRUCTIONS: &str = include_str!("../agent-conventions/direction-expert.md");
const SUBDIRECTION_INSTRUCTIONS: &str = include_str!("../agent-conventions/subdirection-owner.md");
const EXPERT_PROMPT: &str = "You are a Workbench Agent. Read AGENTS.md. All managed Agents are peers. Use kanban show and update with the current revision. Verify reversible work end to end before closing it. Ask the user before high-risk or unverifiable work.";
const SUBAGENT_PROMPT: &str = EXPERT_PROMPT;
const SUBDIRECTION_PROMPT: &str = EXPERT_PROMPT;
const ASSIGNED_SUBDIRECTION_PROMPT: &str = EXPERT_PROMPT;

#[derive(Clone, Debug, Default)]
pub(crate) struct TeamRoleOptions {
    pub subdirection: String,
    pub id: String,
    pub agent_role: String,
    pub parent: String,
    pub complete: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct PaneRole {
    pub session: String,
    pub window: String,
    pub pane: String,
    pub index: u32,
    pub direction: String,
    pub expert: String,
    pub thread: String,
    pub dead: bool,
    #[serde(skip)]
    pub team: TeamRoleOptions,
}

impl PaneRole {
    pub fn is_expert(&self) -> bool {
        Uuid::parse_str(&self.direction).is_ok() && self.direction == self.expert
    }

    fn is_team_pane(&self) -> bool {
        !self.team.id.is_empty() || !self.team.agent_role.is_empty() || !self.team.parent.is_empty()
    }

    fn role(&self) -> Role {
        if self.is_expert() {
            Role::DirectionOwner
        } else if !self.is_team_pane()
            && self.team.subdirection == self.direction
            && Uuid::parse_str(&self.direction).is_ok()
        {
            Role::SubdirectionOwner
        } else {
            Role::Subagent
        }
    }

    fn completed(&self) -> bool {
        !self.is_team_pane() && !self.direction.is_empty() && self.team.complete == self.direction
    }

    fn owner<'a>(&'a self, panes: &'a [Self]) -> Option<&'a str> {
        if self.role() != Role::Subagent {
            return Some(&self.pane);
        }
        let owns = |pane: &&Self| !pane.dead && pane.direction == self.direction;
        if self.is_team_pane() {
            panes
                .iter()
                .filter(owns)
                .find(|pane| pane.pane == self.team.parent && pane.role() != Role::Subagent)
                .map(|pane| pane.pane.as_str())
        } else {
            panes
                .iter()
                .filter(owns)
                .find(|pane| pane.is_expert())
                .map(|pane| pane.pane.as_str())
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Role {
    DirectionOwner,
    SubdirectionOwner,
    Subagent,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Identity {
    direction: String,
    session: String,
    pane: String,
    role: Role,
    // Owners scope their own team. A pane worker names its verified team owner.
    #[serde(skip_serializing_if = "Option::is_none")]
    owner: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    socket: Option<String>,
}

struct VerifiedCaller {
    identity: Identity,
    title: String,
    instance: String,
    thread: Option<Uuid>,
    panes: Vec<PaneRole>,
    snapshot: Snapshot,
}

fn tmux(tmux: &Tmux, args: &[&str]) -> Result<String, String> {
    tmux.output_with_timeout(args, Duration::from_secs(3))
        .map(|result| result.trim_end_matches('\n').to_owned())
        .map_err(|err| err.to_string())
}

fn id(value: &str, prefix: char) -> bool {
    value
        .strip_prefix(prefix)
        .is_some_and(|text| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit()))
}

fn private_dir(path: &std::path::Path) -> Result<(), String> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)
        .map_err(|error| error.to_string())
}

fn lock(paths: &Paths, server: &ServerIdentity) -> Result<File, String> {
    let directory = paths.state_dir.join("directions");
    private_dir(&directory)?;
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .open(directory.join(format!("{}.lock", server.key)))
        .map_err(|error| error.to_string())?;
    FileExt::lock_exclusive(&file).map_err(|error| error.to_string())?;
    Ok(file)
}

fn lock_legacy_request(paths: &Paths, server: &ServerIdentity) -> Result<File, String> {
    let directory = paths.state_dir.join("directions");
    private_dir(&directory)?;
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .open(directory.join(format!("{}.lock", server.key)))
        .map_err(|error| error.to_string())?;
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        match FileExt::try_lock_exclusive(&file) {
            Ok(()) => return Ok(file),
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                if Instant::now() >= deadline {
                    return Err("Another direction launch is busy; retry after it finishes".into());
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(error) => return Err(error.to_string()),
        }
    }
}

fn instruction_directory(paths: &Paths, direction: &str) -> Result<std::path::PathBuf, String> {
    let directory = paths.state_dir.join("directions").join(direction);
    write_instructions(&directory, INSTRUCTIONS)?;
    Ok(directory)
}

fn write_instructions(directory: &std::path::Path, instructions: &str) -> Result<(), String> {
    private_dir(directory)?;
    let file = directory.join("AGENTS.md");
    let mut output = OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(file)
        .map_err(|error| error.to_string())?;
    output
        .write_all(instructions.as_bytes())
        .map_err(|error| error.to_string())
}

fn session_info(tmux_command: &Tmux, session: &str) -> Result<(String, String), String> {
    if !id(session, '$') {
        return Err("invalid tmux session ID".into());
    }
    let format = format!("#{{session_id}}\t#{{session_name}}\t#{{{SESSION_OPTION}}}");
    let row = tmux(
        tmux_command,
        &["display-message", "-p", "-t", session, &format],
    )?;
    let mut fields = row.split('\t');
    if fields.next() != Some(session) {
        return Err("the direction no longer exists".into());
    }
    let name = fields.next().ok_or("could not read direction name")?;
    if name.starts_with("__workbench_") {
        return Err("this is a reserved Workbench session".into());
    }
    Ok((
        name.to_owned(),
        fields.next().unwrap_or_default().to_owned(),
    ))
}

pub fn managed(server: &ServerIdentity, session: &str) -> bool {
    session_info(&Tmux::new(server.clone()), session)
        .is_ok_and(|(_, token)| Uuid::parse_str(&token).is_ok())
}

fn exact_session(tmux_command: &Tmux, reference: &str) -> Result<String, String> {
    if id(reference, '$') {
        return Ok(reference.into());
    }
    tmux(
        tmux_command,
        &["list-sessions", "-F", "#{session_id}\t#{session_name}"],
    )?
    .lines()
    .filter_map(|row| row.split_once('\t'))
    .find(|(session, name)| *name == reference && id(session, '$'))
    .map(|(session, _)| session.to_owned())
    .ok_or_else(|| "choose an existing managed Workbench direction".into())
}

fn verify_direction(tmux_command: &Tmux, session: &str, expected: &str) -> Result<(), String> {
    let (_, current) = session_info(tmux_command, session)?;
    if current != expected || Uuid::parse_str(&current).is_err() {
        return Err("the selected Workbench direction changed or is no longer managed".into());
    }
    Ok(())
}

pub(crate) fn owner_target(
    server: &ServerIdentity,
    session: &str,
) -> Result<crate::model::TmuxTarget, String> {
    let direction = panes(&Tmux::new(server.clone()), session)?;
    let mut owners = direction
        .iter()
        .filter(|pane| pane.is_expert() && !pane.dead);
    let owner = owners
        .next()
        .ok_or("this session has no live direction owner")?;
    if owners.next().is_some() {
        return Err("this direction has multiple live owners".into());
    }
    let target = crate::task_placement::target(server, &owner.pane)?;
    if target.session_id != session || target.window_id != owner.window {
        return Err("the direction owner moved".into());
    }
    Ok(target)
}

pub(crate) fn keeps_direction(server: &ServerIdentity, pane: &str) -> Result<bool, String> {
    let format = format!(
        "#{{pane_id}}\t#{{{SESSION_OPTION}}}\t#{{{EXPERT_OPTION}}}\t#{{{SUBDIRECTION_OPTION}}}\t#{{{PARENT_OPTION}}}\t#{{@agent_team_role}}"
    );
    let row = tmux(
        &Tmux::new(server.clone()),
        &["display-message", "-p", "-t", pane, "-F", &format],
    )?;
    let fields: Vec<_> = row.split('\t').collect();
    let [found, direction, expert, subdirection, parent, team_role] = fields.as_slice() else {
        return Err("could not verify the Workbench direction member".into());
    };
    if *found != pane {
        return Err("the Workbench direction member changed".into());
    }
    Ok(Uuid::parse_str(direction).is_ok()
        && (direction == expert
            || direction == subdirection
            || (*team_role == "worker" && id(parent, '%'))))
}

fn panes(tmux_command: &Tmux, session: &str) -> Result<Vec<PaneRole>, String> {
    let format = format!(
        "#{{session_id}}\t#{{window_id}}\t#{{pane_id}}\t#{{window_index}}\t#{{{SESSION_OPTION}}}\t#{{{EXPERT_OPTION}}}\t#{{{THREAD_OPTION}}}\t#{{pane_dead}}\t#{{{SUBDIRECTION_OPTION}}}\t#{{@agent_team}}\t#{{@agent_team_role}}\t#{{{PARENT_OPTION}}}\t#{{{COMPLETE_OPTION}}}"
    );
    Ok(tmux(
        tmux_command,
        &["list-panes", "-s", "-t", session, "-F", &format],
    )?
    .lines()
    .filter_map(|line| {
        let fields: Vec<_> = line.split('\t').collect();
        if fields.len() != 13 || fields[0] != session || !id(fields[1], '@') || !id(fields[2], '%')
        {
            return None;
        }
        Some(PaneRole {
            session: session.into(),
            window: fields[1].into(),
            pane: fields[2].into(),
            index: fields[3].parse().ok()?,
            direction: fields[4].into(),
            expert: fields[5].into(),
            thread: fields[6].into(),
            dead: fields[7] == "1",
            team: TeamRoleOptions {
                subdirection: fields[8].into(),
                id: fields[9].into(),
                agent_role: fields[10].into(),
                parent: fields[11].into(),
                complete: fields[12].into(),
            },
        })
    })
    .collect())
}

fn direction_command(
    paths: &Paths,
    thread: &str,
    prompt: &str,
    profile: &LaunchSettings,
) -> Result<String, String> {
    profile
        .direction_available()
        .map_err(|error| error.to_string())?;
    let mut argv = profile
        .direction_argv(thread, prompt)
        .map_err(|error| error.to_string())?;
    profile
        .bind_direction_session(paths, &mut argv)
        .map_err(|error| error.to_string())?;
    let command = argv
        .iter()
        .map(|arg| shell_quote(arg))
        .collect::<Vec<_>>()
        .join(" ");
    Ok(format!("exec {command}"))
}

fn owner_profile(paths: &Paths, direction: &str) -> Result<LaunchSettings, String> {
    let file = paths
        .state_dir
        .join("directions")
        .join(direction)
        .join("launch-profile.json");
    let profile: Option<LaunchSettings> = crate::state_file::read(&file)?;
    Ok(profile.unwrap_or_else(LaunchSettings::managed_default))
}

fn native_owner_record(directory: &std::path::Path) -> std::path::PathBuf {
    directory.join("native-antigravity-owner.json")
}

fn remember_native_owner(
    directory: &std::path::Path,
    session: &workflow::NativeAntigravity,
) -> Result<(), String> {
    let path = native_owner_record(directory);
    if crate::state_file::read::<Option<workflow::NativeAntigravity>>(&path)?.as_ref()
        != Some(session)
    {
        crate::state_file::update(&path, |stored| {
            *stored = Some(session.clone());
            Ok(())
        })?;
    }
    Ok(())
}

fn launch(
    tmux_command: &Tmux,
    paths: &Paths,
    pane: &str,
    direction: &str,
    thread: &str,
    goal: Option<&str>,
) -> Result<(), String> {
    let switched = agent_switch::saved_profile(paths, tmux_command, pane, direction)?;
    let (profile, directory) = match &switched {
        Some((profile, directory)) => {
            agent_switch::install_owner_role(directory)?;
            (profile.clone(), directory.clone())
        }
        None => (
            owner_profile(paths, direction)?,
            instruction_directory(paths, direction)?,
        ),
    };
    let directory = directory
        .to_str()
        .ok_or("invalid direction state directory")?;
    let prompt = if switched.is_some() {
        String::new()
    } else {
        let recipient = MessageAddress {
            direction: Some(Uuid::parse_str(direction).map_err(|error| error.to_string())?),
            thread: Uuid::parse_str(thread).ok(),
            ..MessageAddress::default()
        };
        if let Some(goal) = goal {
            MessageEnvelope::new(
                Uuid::new_v4(),
                MessageSender::workbench(),
                recipient,
                MessageContent::DirectionLaunchAssigned { title: None },
                goal.to_owned(),
                Some(format!("{EXPERT_PROMPT} Carry out the assignment below.")),
            )
            .text()?
        } else {
            MessageEnvelope::ready(
                recipient,
                EXPERT_PROMPT,
                "Waiting for user guidance or a Workbench message.",
            )?
        }
    };
    if let Some(mode) = profile.native_antigravity_permission() {
        let recovery = native_owner_record(std::path::Path::new(directory));
        let saved: Option<workflow::NativeAntigravity> = crate::state_file::read(&recovery)?;
        if let Some(saved) = saved {
            let argv = LaunchSettings::native_antigravity_continuation(
                paths,
                &saved.id,
                &saved.provider_id,
                &saved.mode,
            )
            .map_err(|error| error.to_string())?;
            let command = format!(
                "exec {}",
                argv.iter()
                    .map(|arg| shell_quote(arg))
                    .collect::<Vec<_>>()
                    .join(" ")
            );
            return respawn(tmux_command, pane, directory, &command, None);
        }
        if switched.is_some() {
            return Err(
                "Workbench has no verified recovery record for the switched Antigravity Owner."
                    .into(),
            );
        }
        let selected = profile
            .executor_live_profile()
            .ok_or("The Antigravity profile is unavailable")?;
        if !verified_antigravity_launch() {
            return Err("This node cannot verify the Antigravity settings before the Owner's first message.".into());
        }
        let native_agy_model_label =
            crate::kanban::routing::antigravity_model_label(&selected.model);
        let command = direction_command(paths, "", "", &profile)?;
        tmux(
            tmux_command,
            &["set-option", "-p", "-t", pane, LAUNCH_STATE, "starting"],
        )?;
        tmux(
            tmux_command,
            &["set-option", "-p", "-t", pane, LAUNCH_DIR, directory],
        )?;
        respawn(tmux_command, pane, directory, &command, None)?;
        let pid = tmux(
            tmux_command,
            &["display-message", "-p", "-t", pane, "#{pane_pid}"],
        )?
        .parse()
        .map_err(|_| "Could not identify the Antigravity Owner process")?;
        let process_started_at = Some(
            launch_process_started_at(pid)
                .ok_or("The Antigravity Owner process could not be identified")?,
        );
        let (tier, reason) = profile.dispatch_context();
        let pending = PendingLaunch {
            pane: pane.into(),
            pid,
            process_started_at,
            prompt,
            tier,
            reason: reason.to_owned(),
            recommended: selected.clone(),
            selected,
            source: Default::default(),
            defaults_revision: None,
            strict: true,
            scene: None,
            permission: Some(mode.into()),
            confirm_traex_prompt: false,
            confirm_native_agy_prompt: true,
            native_agy_model_label,
            phase: "waiting".into(),
        };
        let path = std::path::Path::new(directory).join("pending-launch.json");
        crate::state_file::update::<Option<PendingLaunch>, _>(&path, |stored| {
            *stored = Some(pending);
            Ok(())
        })?;
        let exe = std::env::current_exe().map_err(|error| error.to_string())?;
        let exe = exe.to_str().ok_or("Invalid Workbench executable path")?;
        let socket = tmux_command
            .server()
            .socket_path
            .to_str()
            .ok_or("Invalid tmux socket path")?;
        let error_path = shell_quote(&format!("{directory}/native-owner-launch-error"));
        let command = format!(
            "umask 077; if TMUX_AGENT_WORKBENCH_TMUX_SOCKET={} {} direction finish-launch --pane {} >/dev/null 2>{error_path}; then rm -f {error_path}; else tmux -S {} display-message -t {} {}; fi",
            shell_quote(socket),
            shell_quote(exe),
            shell_quote(pane),
            shell_quote(socket),
            shell_quote(pane),
            shell_quote(&format!(
                "Check Antigravity startup and retry: tmux-agent-workbench direction finish-launch --pane {pane}"
            )),
        );
        tmux(tmux_command, &["run-shell", "-b", &command])?;
        return Ok(());
    }
    let command = direction_command(paths, thread, &prompt, &profile)?;
    respawn(tmux_command, pane, directory, &command, None)
}

fn respawn(
    tmux_command: &Tmux,
    pane: &str,
    directory: &str,
    command: &str,
    sqlite_home: Option<&str>,
) -> Result<(), String> {
    let mut args = vec!["respawn-pane", "-k", "-t", pane, "-c", directory];
    let environment = launch_environment();
    for assignment in &environment {
        args.extend(["-e", assignment]);
    }
    let sqlite_assignment = sqlite_home.map(|path| format!("CODEX_SQLITE_HOME={path}"));
    if let Some(assignment) = &sqlite_assignment {
        args.extend(["-e", assignment]);
    }
    args.push(command);
    tmux(tmux_command, &args)?;
    Ok(())
}

fn mark_and_launch(
    tmux_command: &Tmux,
    paths: &Paths,
    session: &str,
    pane: &str,
    direction: &str,
    goal: Option<&str>,
) -> Result<(), String> {
    tmux(
        tmux_command,
        &[
            "set-option",
            "-t",
            session,
            SESSION_OPTION,
            direction,
            ";",
            "set-option",
            "-p",
            "-t",
            pane,
            EXPERT_OPTION,
            direction,
            ";",
            "set-option",
            "-p",
            "-t",
            pane,
            "remain-on-exit",
            "on",
            ";",
            "set-option",
            "-w",
            "-t",
            pane,
            "automatic-rename",
            "off",
        ],
    )?;
    let thread = fs::read_to_string(
        paths
            .state_dir
            .join("directions")
            .join(direction)
            .join("thread"),
    )
    .unwrap_or_default();
    if Uuid::parse_str(&thread).is_ok() {
        tmux(
            tmux_command,
            &["set-option", "-p", "-t", pane, THREAD_OPTION, &thread],
        )?;
    }
    launch(tmux_command, paths, pane, direction, &thread, goal)
}

pub(crate) fn available() -> Result<(), String> {
    if crate::status_menu::direction_launch_available() {
        Ok(())
    } else {
        Err("No supported coding CLI is installed on this host".into())
    }
}

fn closing_owner(tmux_command: &Tmux, target: &str) -> Result<Option<(String, String)>, String> {
    if !id(target, '%') && !id(target, '@') {
        return Err("invalid tmux close target".into());
    }
    let format = format!(
        "#{{session_id}}\t#{{window_id}}\t#{{pane_id}}\t#{{{SESSION_OPTION}}}\t#{{{EXPERT_OPTION}}}"
    );
    let rows = tmux(tmux_command, &["list-panes", "-a", "-F", &format])?;
    let mut owners = rows.lines().filter_map(|line| {
        let fields: Vec<_> = line.split('\t').collect();
        match fields.as_slice() {
            [session, window, pane, direction, expert]
                if (target == *window || target == *pane)
                    && direction == expert
                    && id(session, '$')
                    && Uuid::parse_str(direction).is_ok() =>
            {
                Some((session.to_string(), direction.to_string()))
            }
            _ => None,
        }
    });
    let owner = owners.next();
    if owners.any(|other| Some(&other) != owner.as_ref()) {
        return Err("the close target belongs to multiple Workbench directions".into());
    }
    Ok(owner)
}

/// Preserve the user's close intent before a retained owner can exit. Use the
/// same lock as automatic recovery so even a fast exit cannot race the marker.
pub(crate) fn with_user_close(
    paths: &Paths,
    server: &ServerIdentity,
    target: &str,
    close: impl FnOnce() -> crate::menu_context::Result<()>,
) -> crate::menu_context::Result<()> {
    let tmux_command = Tmux::new(server.clone());
    let Some(owner) = closing_owner(&tmux_command, target)? else {
        return close();
    };
    let _lock = lock(paths, server)?;
    if closing_owner(&tmux_command, target)?.as_ref() != Some(&owner) {
        return Err("the Workbench direction owner changed".into());
    }
    let (session, direction) = owner;
    let previous = owner_close_marker(&tmux_command, &session)?;
    if previous == direction {
        return close();
    }
    tmux(
        &tmux_command,
        &[
            "set-option",
            "-t",
            &session,
            OWNER_CLOSED_OPTION,
            &direction,
        ],
    )?;
    let outcome = close();
    if outcome.is_err() && verify_direction(&tmux_command, &session, &direction).is_ok() {
        let args = if previous.is_empty() {
            vec!["set-option", "-qu", "-t", &session, OWNER_CLOSED_OPTION]
        } else {
            vec!["set-option", "-t", &session, OWNER_CLOSED_OPTION, &previous]
        };
        if let Err(error) = tmux(&tmux_command, &args) {
            eprintln!("tmux-agent-workbench: restore direction close marker: {error}");
        }
    }
    outcome
}

fn owner_close_marker(tmux_command: &Tmux, session: &str) -> Result<String, String> {
    tmux(
        tmux_command,
        &["show-options", "-qv", "-t", session, OWNER_CLOSED_OPTION],
    )
}

pub fn ensure(paths: &Paths, server: &ServerIdentity, session: &str) -> Result<String, String> {
    ensure_with_recovery_policy(paths, server, session, false)?
        .ok_or_else(|| "the Workbench direction owner is closed".into())
}

fn ensure_with_recovery_policy(
    paths: &Paths,
    server: &ServerIdentity,
    session: &str,
    automatic: bool,
) -> Result<Option<String>, String> {
    let _lock = lock(paths, server)?;
    let tmux_command = Tmux::new(server.clone());
    let (_, token) = session_info(&tmux_command, session)?;
    if !host_owner(&tmux_command, session)?.is_empty() {
        return if automatic {
            Ok(None)
        } else {
            Err("this direction's owner runs on another machine".into())
        };
    }
    let closed =
        Uuid::parse_str(&token).is_ok() && owner_close_marker(&tmux_command, session)? == token;
    if closed && automatic {
        return Ok(None);
    }
    let pane = ensure_expert(&tmux_command, paths, session, &token)?;
    if closed {
        tmux(
            &tmux_command,
            &["set-option", "-qu", "-t", session, OWNER_CLOSED_OPTION],
        )?;
    }
    Ok(Some(pane))
}

fn ensure_expert(
    tmux_command: &Tmux,
    paths: &Paths,
    session: &str,
    token: &str,
) -> Result<String, String> {
    let panes = panes(tmux_command, session)?;
    let first = panes
        .iter()
        .min_by_key(|pane| pane.index)
        .ok_or("direction has no windows")?;
    let experts: Vec<_> = panes.iter().filter(|pane| pane.is_expert()).collect();
    match experts.as_slice() {
        [expert] => {
            if expert.index != first.index {
                let source = format!("{session}:{}", expert.index);
                let destination = format!("{session}:{}", first.index);
                tmux(
                    tmux_command,
                    &["swap-window", "-d", "-s", &source, "-t", &destination],
                )?;
            }
            if expert.dead {
                launch(
                    tmux_command,
                    paths,
                    &expert.pane,
                    &expert.direction,
                    &expert.thread,
                    None,
                )?;
            }
            return Ok(expert.pane.clone());
        }
        [] => {}
        _ => return Err("the direction has multiple expert panes".into()),
    }
    let direction = Uuid::parse_str(token)
        .unwrap_or_else(|_| Uuid::new_v4())
        .to_string();
    if Uuid::parse_str(token).is_err() {
        let selection = cli_defaults::current_owner(paths, None)?;
        if let Some(issue) = selection.issue() {
            return Err(issue);
        }
        let profile = selection.profile;
        direction_command(paths, "", "", &profile)?;
        let directory = instruction_directory(paths, &direction)?;
        crate::state_file::update(&directory.join("launch-profile.json"), |stored| {
            *stored = Some(profile);
            Ok(())
        })?;
    }
    let first_window = format!("{session}:{}", first.index);
    let pane = tmux(
        tmux_command,
        &[
            "new-window",
            "-b",
            "-d",
            "-P",
            "-F",
            "#{pane_id}",
            "-t",
            &first_window,
            "-n",
            WINDOW_TITLE,
            "exec sleep 45",
        ],
    )?;
    if !id(&pane, '%') {
        return Err("tmux did not return the expert pane".into());
    }
    if let Err(error) = mark_and_launch(tmux_command, paths, session, &pane, &direction, None) {
        let _ = tmux(tmux_command, &["kill-pane", "-t", &pane]);
        return Err(error);
    }
    Ok(pane)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedDirection {
    pub pane: String,
    launch_receipt: OwnerLaunchReceipt,
}

#[derive(Serialize)]
struct OwnerLaunchReceipt {
    cli: Tool,
    source: cli_defaults::Source,
}

mod folders;
pub use folders::move_to_folder;

pub fn create(
    paths: &Paths,
    server: &ServerIdentity,
    name: &str,
    profile: Option<&LaunchSettings>,
    default_revision: Option<u32>,
    goal: Option<&str>,
    folder: Option<&str>,
) -> Result<CreatedDirection, String> {
    let name = crate::task_placement::validate_session(name)?;
    if name.starts_with("__workbench_") {
        return Err("this is a reserved Workbench session".into());
    }
    if name.contains(';') {
        return Err("direction names cannot contain semicolons".into());
    }
    let selection = match profile {
        Some(profile) => cli_defaults::Selection {
            profile: profile.clone().for_new_launch(),
            source: cli_defaults::Source::Explicit,
        },
        None => cli_defaults::current_owner(paths, default_revision)?,
    };
    if let Some(issue) = selection.issue() {
        return Err(issue);
    }
    let profile = selection.profile;
    direction_command(paths, "", "", &profile)?;
    let _lock = lock(paths, server)?;
    let tmux_command = Tmux::new(server.clone());
    let direction = Uuid::new_v4().to_string();
    let row = if let Some(group) = folder {
        folders::allocate(&tmux_command, group, name)?
    } else {
        tmux(
            &tmux_command,
            &[
                "new-session",
                "-d",
                "-s",
                name,
                "-n",
                WINDOW_TITLE,
                "-P",
                "-F",
                "#{session_id}\t#{pane_id}",
                "exec sleep 45",
            ],
        )?
    };
    let (session, pane) = row
        .split_once('\t')
        .ok_or("tmux did not return the new direction")?;
    if !id(session, '$') || !id(pane, '%') {
        return Err("invalid new direction identity".into());
    }
    let launched = (|| {
        let directory = instruction_directory(paths, &direction)?;
        crate::state_file::update(&directory.join("launch-profile.json"), |stored| {
            *stored = Some(profile.clone());
            Ok(())
        })?;
        if let Some(group) = folder {
            tmux(
                &tmux_command,
                &[
                    "set-option",
                    "-p",
                    "-t",
                    pane,
                    "remain-on-exit",
                    "off",
                    ";",
                    "set-option",
                    "-p",
                    "-t",
                    pane,
                    "@workbench-web-pane",
                    "window",
                    ";",
                    "set-option",
                    "-w",
                    "-t",
                    pane,
                    "@workbench_initial_folder",
                    group,
                ],
            )?;
            launch(&tmux_command, paths, pane, &direction, "", goal)
        } else {
            mark_and_launch(&tmux_command, paths, session, pane, &direction, goal)
        }
    })();
    if let Err(error) = launched {
        let _ = tmux(&tmux_command, &["kill-pane", "-t", pane]);
        return Err(error);
    }
    Ok(CreatedDirection {
        pane: pane.into(),
        launch_receipt: OwnerLaunchReceipt {
            cli: profile.tool(),
            source: selection.source,
        },
    })
}

pub fn catalog(paths: &Paths, server: &ServerIdentity, session: &str) -> Result<Value, String> {
    let tmux_command = Tmux::new(server.clone());
    let (name, direction) = session_info(&tmux_command, session)?;
    let panes = panes(&tmux_command, session)?;
    let expert = panes.iter().find(|pane| pane.is_expert());
    let snapshot = snapshot(paths, server)?;
    let members: Vec<_> = snapshot
        .agents
        .iter()
        .filter(|agent| agent.target.session_id == session && !agent.exited && !agent.stale)
        .map(|agent| {
            let pane = panes
                .iter()
                .find(|pane| pane.pane == agent.target.pane_id && !pane.dead);
            let role = pane.map_or(Role::Subagent, PaneRole::role);
            let mut member = json!({ "pane": agent.target.pane_id, "window": agent.target.window_id,
                "title": agent.direction_manual_title.as_deref().unwrap_or(&agent.label), "state": agent.display_state,
                "role": if role == Role::DirectionOwner { "expert" } else { "subagent" },
                "teamRole": role,
                "owner": pane.and_then(|pane| pane.owner(&panes)),
            });
            if agent.needs_hook_review() {
                member["blockedReason"] = json!("hook_review");
            }
            if let Some(team_pane) = pane.filter(|pane| pane.is_team_pane()) {
                member["teamPane"] = json!(true);
                if !team_pane.team.agent_role.is_empty() {
                    member["agentTeamRole"] = json!(team_pane.team.agent_role);
                }
            }
            if pane.is_some_and(PaneRole::completed) {
                member["completed"] = json!(true);
            }
            member
        })
        .collect();
    Ok(
        json!({ "direction": direction, "session": session, "name": name, "managed": !direction.is_empty(),
        "expert": expert.map(|pane| &pane.pane), "members": members }),
    )
}

pub fn recommend_executor(
    paths: &Paths,
    title: Option<&str>,
    message: &str,
) -> Result<Value, String> {
    validate_message(message)?;
    let recommendation = crate::kanban::classification::recommend(paths, title, message)?;
    Ok(json!({"tier": recommendation.tier, "reason": recommendation.reason}))
}

fn launch_fingerprint(payload: impl Serialize, scene: Option<&str>) -> Result<String, String> {
    let mut bytes = serde_json::to_vec(&payload).map_err(|error| error.to_string())?;
    if let Some(scene) = scene {
        if !executor_defaults::valid_scene(scene) {
            return Err("Enter a valid Executor scene ID.".into());
        }
        bytes.push(0);
        bytes.extend_from_slice(scene.as_bytes());
    }
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

struct ExecutorScope<'a> {
    direction: Uuid,
    role: executor_defaults::MemberRole,
    scene: Option<&'a str>,
    settings: &'a executor_defaults::Settings,
}

fn launch_scope<'a>(
    direction: &str,
    owner: bool,
    scene: Option<&'a str>,
    settings: &'a executor_defaults::Settings,
) -> Result<ExecutorScope<'a>, String> {
    Ok(ExecutorScope {
        direction: Uuid::parse_str(direction).map_err(|error| error.to_string())?,
        role: if owner {
            executor_defaults::MemberRole::Subdirection
        } else {
            executor_defaults::MemberRole::Executor
        },
        scene,
        settings,
    })
}

pub fn spawn(
    paths: &Paths,
    server: &ServerIdentity,
    session: Option<&str>,
    owner: bool,
    name: Option<&str>,
    message: Option<&str>,
    dispatch_tier: Option<crate::kanban::DispatchTier>,
    dispatch_reason: Option<&str>,
    explicit_profile: Option<&LaunchSettings>,
    request_id: Option<Uuid>,
    scene: Option<&str>,
) -> Result<String, String> {
    if let Some(message) = message {
        validate_message(message)?;
    }
    // Older Web gateways use spawn as a product action and deliberately clear
    // TMUX_PANE. Resolve its selected direction just as add-executor does;
    // agent-originated spawn keeps the stricter caller identity checks below.
    if request_id.is_none() && std::env::var_os("TMUX_PANE").is_none() && legacy_web_caller() {
        if let Some(session) = session {
            let tmux_command = Tmux::new(server.clone());
            let session = exact_session(&tmux_command, session)?;
            let (_, direction) = session_info(&tmux_command, &session)?;
            return add_product_member(
                paths,
                server,
                &session,
                &direction,
                name.unwrap_or("Executor"),
                message,
                explicit_profile,
                None,
                owner,
                dispatch_tier,
                dispatch_reason,
                scene,
            );
        }
    }
    let source = require_caller(paths, server)?;
    let caller = source.identity;
    if source.thread.is_none() || session.is_some_and(|session| session != caller.session) {
        return Err("choose your current managed session".into());
    }
    let session = &caller.session;
    let tmux_command = Tmux::new(server.clone());

    let (_, token) = session_info(&tmux_command, session)?;
    if caller.direction != token {
        return Err("the session changed before launch".into());
    }
    let request = request_id
        .map(|id| {
            launch_fingerprint(
                (
                    owner,
                    name,
                    message,
                    dispatch_tier,
                    dispatch_reason,
                    explicit_profile,
                ),
                scene,
            )
            .map(|fingerprint| format!("{id}:{fingerprint}"))
        })
        .transpose()?;
    let launch_lock = lock(paths, server)?;
    if let Some(request) = request.as_deref() {
        if let Some(pane) = existing_launch_request(&tmux_command, session, request)? {
            return Ok(pane);
        }
    }
    drop(launch_lock);
    let sender = MessageSender {
        role: MessageRole::Agent,
        title: source.title,
        address: MessageAddress {
            direction: Some(Uuid::parse_str(&caller.direction).map_err(|error| error.to_string())?),
            thread: source.thread,
            node: None,
        },
        pane: Some(caller.pane.clone()),
    };
    if dispatch_reason.is_some_and(|reason| {
        reason.trim().is_empty() || reason.len() > 1000 || reason.chars().any(char::is_control)
    }) {
        return Err(
            "Enter a dispatch reason of up to 1000 bytes without control characters".into(),
        );
    }
    let tier =
        dispatch_tier.or_else(|| explicit_profile.and_then(LaunchSettings::explicit_dispatch_tier));
    let direction = Uuid::parse_str(&token).map_err(|error| error.to_string())?;
    let settings = executor_defaults::Settings::load(paths, direction)?;
    let profile = executor_launch_profile(
        paths,
        explicit_profile,
        name,
        message,
        tier,
        dispatch_reason,
        launch_scope(&token, owner, scene, &settings)?,
    )?;
    let launch_lock = lock(paths, server)?;

    let (_, current_token) = session_info(&tmux_command, session)?;
    if current_token != token {
        return Err("the session changed before launch".into());
    }
    if let Some(request) = request.as_deref() {
        if let Some(pane) = existing_launch_request(&tmux_command, session, request)? {
            return Ok(pane);
        }
    }
    start_member(
        paths,
        &tmux_command,
        session,
        &token,
        MemberLaunch {
            owner,
            name,
            brief: message,
            sender,
            profile: Some(&profile),
            request: request.as_deref(),
            hosted: false,
            reserved: None,
            launch_lock: Some(launch_lock),
        },
    )
}

fn executor_launch_profile(
    paths: &Paths,
    profile: Option<&LaunchSettings>,
    title: Option<&str>,
    message: Option<&str>,
    tier: Option<crate::kanban::DispatchTier>,
    reason: Option<&str>,
    scope: ExecutorScope<'_>,
) -> Result<LaunchSettings, String> {
    if reason.is_some_and(|reason| {
        reason.trim().is_empty() || reason.len() > 1000 || reason.chars().any(char::is_control)
    }) {
        return Err(
            "Enter a dispatch reason of up to 1000 bytes without control characters".into(),
        );
    }
    let recommendation = if let Some(tier) = tier {
        crate::kanban::classification::Recommendation {
            tier,
            reason: reason.unwrap_or("Tier selected at launch").to_owned(),
        }
    } else if let Some(message) = message.filter(|message| !message.trim().is_empty()) {
        match crate::kanban::classification::recommend(paths, title, message) {
            Ok(mut recommendation) => {
                recommendation.reason = format!("Automatic grading (Luna medium Standard): {}", recommendation.reason);
                recommendation
            }
            Err(_) if profile.is_some() && scope.settings.defaults.is_none() && scope.scene.is_none() => crate::kanban::classification::Recommendation {
                tier: crate::kanban::DispatchTier::Terra,
                reason: "Automatic grading was unavailable; the explicit launch configuration was retained".into(),
            },
            Err(error) => return Err(error),
        }
    } else {
        crate::kanban::classification::Recommendation {
            tier: crate::kanban::DispatchTier::Terra,
            reason: "Default recommendation for ordinary engineering; choose a tier when task scope is known".into(),
        }
    };
    let explicit = profile.and_then(|profile| {
        profile
            .executor_codex_profile()
            .or_else(|| profile.executor_live_profile())
    });
    if let Some(profile) = profile {
        profile.validate_executor_launch()?;
    }
    let machine_cli = cli_defaults::executor_cli(paths, profile.is_some())?;
    let selection = scope.settings.resolve(
        &crate::kanban::routing::Policy::load(paths)?,
        machine_cli,
        scope.direction,
        scope.role,
        recommendation.tier,
        scope.scene,
        explicit.as_ref(),
    )?;
    let selected = match profile {
        Some(profile) => profile.clone(),
        None => LaunchSettings::for_dispatch(&selection.selected, recommendation.tier)?,
    };
    let uses_managed_defaults = profile.is_none()
        || scope.settings.defaults.is_some()
        || scope.scene.is_some()
        || machine_cli.is_some();
    if (selection.strict && uses_managed_defaults) || (profile.is_none() && !selected.uses_codex())
    {
        validate_direction_selection(&selected)?;
    } else {
        selected.validate_executor_launch()?;
    }
    let selected =
        selected.with_dispatch_context(recommendation.tier, Some(&recommendation.reason));
    let mut selection = selection;
    selection.strict = selection.strict && uses_managed_defaults;
    Ok(selected.with_executor_selection(selection))
}

/// Product action for a caller that can already operate Workbench.
pub fn add_subdirection(
    paths: &Paths,
    server: &ServerIdentity,
    session: &str,
    direction: &str,
    name: &str,
    message: Option<&str>,
    profile: Option<&LaunchSettings>,
    request_id: Option<Uuid>,
    dispatch_tier: Option<crate::kanban::DispatchTier>,
    dispatch_reason: Option<&str>,
    scene: Option<&str>,
) -> Result<String, String> {
    add_product_member(
        paths,
        server,
        session,
        direction,
        name,
        message,
        profile,
        request_id,
        true,
        dispatch_tier,
        dispatch_reason,
        scene,
    )
}

pub fn add_executor(
    paths: &Paths,
    server: &ServerIdentity,
    session: &str,
    direction: &str,
    name: &str,
    profile: Option<&LaunchSettings>,
    request_id: Option<Uuid>,
    scene: Option<&str>,
) -> Result<String, String> {
    add_product_member(
        paths, server, session, direction, name, None, profile, request_id, false, None, None,
        scene,
    )
}

fn add_product_member(
    paths: &Paths,
    server: &ServerIdentity,
    session: &str,
    direction: &str,
    name: &str,
    message: Option<&str>,
    profile: Option<&LaunchSettings>,
    request_id: Option<Uuid>,
    owner: bool,
    dispatch_tier: Option<crate::kanban::DispatchTier>,
    dispatch_reason: Option<&str>,
    scene: Option<&str>,
) -> Result<String, String> {
    if let Some(message) = message {
        validate_message(message)?;
    }
    let name = member_title(name)?;
    let tier = dispatch_tier.or_else(|| profile.and_then(LaunchSettings::explicit_dispatch_tier));
    let reason = dispatch_reason.or_else(|| {
        profile
            .filter(|_| tier.is_some())
            .map(|profile| profile.dispatch_context().1)
    });
    if request_id.is_none() && legacy_web_caller() {
        return start_legacy_launch(
            paths, server, session, direction, name, message, profile, owner, tier, reason, scene,
        );
    }
    let request = request_id
        .map(|id| {
            launch_fingerprint(
                (
                    name,
                    message,
                    profile,
                    owner,
                    dispatch_tier,
                    dispatch_reason,
                ),
                scene,
            )
            .map(|fingerprint| format!("{id}:{fingerprint}"))
        })
        .transpose()?;
    let launch_lock = lock(paths, server)?;
    let tmux_command = Tmux::new(server.clone());
    let session = exact_session(&tmux_command, session)?;
    verify_direction(&tmux_command, &session, direction)?;
    if !host_owner(&tmux_command, &session)?.is_empty() {
        return Err("the selected Workbench direction changed or is no longer managed here".into());
    }
    if let Some(request) = request.as_deref() {
        if let Some(pane) = existing_launch_request(&tmux_command, &session, request)? {
            return Ok(pane);
        }
    }
    drop(launch_lock);
    let settings = executor_defaults::Settings::load(
        paths,
        Uuid::parse_str(direction).map_err(|error| error.to_string())?,
    )?;
    let profile = executor_launch_profile(
        paths,
        profile,
        Some(name),
        message,
        tier,
        reason,
        launch_scope(direction, owner, scene, &settings)?,
    )?;
    let launch_lock = lock(paths, server)?;
    verify_direction(&tmux_command, &session, direction)?;
    if !host_owner(&tmux_command, &session)?.is_empty() {
        return Err("the selected Workbench direction changed or is no longer managed here".into());
    }
    if let Some(request) = request.as_deref() {
        if let Some(pane) = existing_launch_request(&tmux_command, &session, request)? {
            return Ok(pane);
        }
    }
    start_member(
        paths,
        &tmux_command,
        &session,
        direction,
        MemberLaunch {
            owner,
            name: Some(name),
            brief: message,
            sender: MessageSender::workbench(),
            profile: Some(&profile),
            request: request.as_deref(),
            hosted: false,
            reserved: None,
            launch_lock: Some(launch_lock),
        },
    )
}

fn host_owner(tmux_command: &Tmux, session: &str) -> Result<String, String> {
    tmux(
        tmux_command,
        &["show-options", "-qv", "-t", session, HOST_OPTION],
    )
}

fn legacy_web_caller() -> bool {
    if std::env::var_os("TMUX_AGENT_WORKBENCH_TMUX_SOCKET").is_none() {
        return false;
    }
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    let pid = Pid::from_u32(unsafe { libc::getppid() } as u32);
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[pid]),
        true,
        ProcessRefreshKind::nothing()
            .without_tasks()
            .with_exe(UpdateKind::OnlyIfNotSet),
    );
    system.process(pid).is_some_and(|process| {
        process
            .exe()
            .and_then(|path| path.file_name())
            .is_some_and(|name| name == "node" || name == "nodejs")
    })
}

fn launch_process_started_at(pid: u32) -> Option<u64> {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
    let pid = Pid::from_u32(pid);
    #[cfg(any(target_os = "linux", target_os = "android"))]
    if let Some(started) = crate::process::read_proc_start_ticks(pid) {
        return Some(started);
    }
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[pid]),
        true,
        ProcessRefreshKind::nothing().without_tasks(),
    );
    system
        .process(pid)
        .map(crate::process::process_started_at)
        .filter(|started| *started != 0)
}

fn launch_process_definitely_gone(pid: u32) -> bool {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessStatus, ProcessesToUpdate, System};
    let mut system = System::new();
    let process_id = Pid::from_u32(pid);
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[process_id]),
        true,
        ProcessRefreshKind::nothing().without_tasks(),
    );
    if let Some(process) = system.process(process_id) {
        return matches!(
            process.status(),
            ProcessStatus::Zombie | ProcessStatus::Dead
        );
    }
    (unsafe { libc::kill(pid as libc::pid_t, 0) }) == -1
        && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

// The boolean says whether the worker is known not to have been spawned.
fn spawn_legacy_worker(pane: &str, token: Uuid) -> Result<(u32, u64), (bool, String)> {
    #[cfg(debug_assertions)]
    if std::env::var("WORKBENCH_TEST_LEGACY_WORKER_FAULT").as_deref() == Ok("before-spawn") {
        return Err((true, "fixture: worker was not spawned".into()));
    }
    let executable = std::env::current_exe().map_err(|error| (true, error.to_string()))?;
    let child = crate::command::new(
        executable
            .to_str()
            .ok_or((true, "invalid Core executable path".into()))?,
    )
    .args([
        "direction",
        "legacy-launch-worker",
        "--pane",
        pane,
        "--token",
        &token.to_string(),
    ])
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null())
    .process_group(0)
    .spawn()
    .map_err(|error| (true, error.to_string()))?;
    #[cfg(debug_assertions)]
    if std::env::var("WORKBENCH_TEST_LEGACY_WORKER_FAULT").as_deref() == Ok("identity-unavailable")
    {
        return Err((false, "fixture: worker identity unavailable".into()));
    }
    let pid = child.id();
    let started = launch_process_started_at(pid).ok_or((
        false,
        "Could not identify the launch worker; inspect the reserved pane".into(),
    ))?;
    Ok((pid, started))
}

// A legacy Web gateway kills its Core request after eight seconds and cannot
// send an idempotency key. Reserve the pane before classification so the old
// gateway can return promptly. Identical requests reuse the launch while it is
// incomplete and for 30 seconds after completion. Later retries cannot be
// distinguished from intentional new launches without a client request ID.
fn start_legacy_launch(
    paths: &Paths,
    server: &ServerIdentity,
    session: &str,
    direction: &str,
    name: &str,
    message: Option<&str>,
    profile: Option<&LaunchSettings>,
    owner: bool,
    tier: Option<crate::kanban::DispatchTier>,
    reason: Option<&str>,
    scene: Option<&str>,
) -> Result<String, String> {
    let _guard = lock_legacy_request(paths, server)?;
    let tmux_command = Tmux::new(server.clone());
    let session = exact_session(&tmux_command, session)?;
    verify_direction(&tmux_command, &session, direction)?;
    if !host_owner(&tmux_command, &session)?.is_empty() {
        return Err("the selected Workbench direction changed or is no longer managed here".into());
    }
    let digest = launch_fingerprint(
        (
            &server.key,
            &session,
            direction,
            name,
            message,
            profile,
            owner,
            tier,
            reason,
        ),
        scene,
    )?;
    let request = format!("legacy-{digest}:{digest}");
    let index = paths
        .state_dir
        .join("directions")
        .join(direction)
        .join("legacy-requests")
        .join(format!("{digest}.json"));
    let mut new_allowed = false;
    if let Some(saved) = crate::state_file::read::<Option<LegacyRequest>>(&index)? {
        // An empty reservation is persisted before new-window and replaced
        // with its pane before a worker is ever spawned. Once the direction
        // lock is released it is therefore safe to retry allocation: no task
        // could have been submitted by that reservation. A failed tmux call
        // may still have left an inert placeholder for the user to inspect.
        new_allowed = saved.pane.is_empty() && saved.request == request;
        let members_root = paths
            .state_dir
            .join("directions")
            .join(direction)
            .join("members");
        let saved_directory = std::path::Path::new(&saved.directory).canonicalize().ok();
        let members_root = members_root.canonicalize().ok();
        if let (Some(directory), Some(root)) = (saved_directory, members_root) {
            if directory.starts_with(root) {
                let state: Option<LegacyLaunch> =
                    crate::state_file::read(&directory.join("legacy-launch.json"))?;
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .ok()
                    .map(|value| value.as_secs());
                new_allowed = new_allowed
                    || state.as_ref().is_some_and(|state| {
                        state.phase == "complete"
                            && saved.request == request
                            && state.request == saved.request
                            && state.pane == saved.pane
                            && state.session == session
                            && state.direction == direction
                            && state.finished_at.zip(now).is_some_and(|(finished, now)| {
                                now >= finished && now.saturating_sub(finished) > 30
                            })
                    });
            }
        }
        if !new_allowed {
            let identity = tmux(
                &tmux_command,
                &[
                    "display-message",
                    "-p",
                    "-t",
                    &saved.pane,
                    "#{session_id}\t#{pane_dead}\t#{@workbench_direction_host_request}",
                ],
            )
            .ok();
            if saved.request == request
                && identity.as_deref() == Some(&format!("{session}\t0\t{request}"))
            {
                let directory = tmux(
                    &tmux_command,
                    &["show-options", "-pqv", "-t", &saved.pane, LAUNCH_DIR],
                )?;
                let file = std::path::Path::new(&directory).join("legacy-launch.json");
                let state = crate::state_file::read::<Option<LegacyLaunch>>(&file)?.ok_or(
                    "The earlier Executor launch record is missing; inspect it before retrying",
                )?;
                if state.pane != saved.pane
                    || state.request != request
                    || state.session != session
                    || state.direction != direction
                {
                    return Err(
                        "The earlier Executor launch identity changed; inspect it before retrying"
                            .into(),
                    );
                }
                if state.phase == "complete" {
                    let current = tmux(
                        &tmux_command,
                        &["display-message", "-p", "-t", &saved.pane, "#{pane_pid}"],
                    )?
                    .parse::<u32>()
                    .ok();
                    if current == state.agent_pid
                        && state.agent_started_at.is_some()
                        && current.and_then(launch_process_started_at) == state.agent_started_at
                        && current.is_some()
                    {
                        return Ok(saved.pane);
                    }
                    return Err(
                        "The earlier Executor process changed; inspect it before retrying".into(),
                    );
                }
                if matches!(state.phase.as_str(), "queued" | "classifying" | "retryable") {
                    let placeholder = tmux(
                        &tmux_command,
                        &["display-message", "-p", "-t", &saved.pane, "#{pane_pid}"],
                    )?
                    .parse::<u32>()
                    .ok();
                    if placeholder != Some(state.pid)
                        || launch_process_started_at(state.pid) != Some(state.started_at)
                    {
                        return Err("The Executor startup changed; inspect the pane and pending delivery before retrying".into());
                    }
                    if state.worker_pid.zip(state.worker_started_at).is_some_and(
                        |(pid, started)| {
                            launch_process_started_at(pid) == Some(started)
                                && !launch_process_definitely_gone(pid)
                        },
                    ) {
                        if state.phase == "retryable" {
                            return Err("The previous preparation failed; wait for its worker to exit, then retry the same request".into());
                        }
                        return Ok(saved.pane);
                    }
                    let definitely_gone = state.worker_pid.map_or(
                        state.phase == "retryable" && state.worker_not_started,
                        launch_process_definitely_gone,
                    );
                    let pending: Option<PendingLaunch> = crate::state_file::read(
                        &std::path::Path::new(&directory).join("pending-launch.json"),
                    )?;
                    if definitely_gone && pending.is_none() {
                        let token = Uuid::new_v4();
                        crate::state_file::update::<Option<LegacyLaunch>, _>(&file, |value| {
                            let current = value
                                .as_mut()
                                .ok_or("The Executor launch record is missing")?;
                            if current.token != state.token || current.phase != state.phase {
                                return Err(
                                    "The Executor launch changed; inspect it before retrying"
                                        .into(),
                                );
                            }
                            current.token = token;
                            current.phase = "queued".into();
                            current.error = None;
                            current.worker_pid = None;
                            current.worker_started_at = None;
                            current.worker_not_started = false;
                            Ok(())
                        })?;
                        let retry_title = format!("retry {} · {}", saved.pane, state.name);
                        let inspect_title = format!("inspect {} · {}", saved.pane, state.name);
                        let help_title =
                            format!("Sessions: Recovery {} · {}", saved.pane, state.name);
                        let current_title = tmux(
                            &tmux_command,
                            &["display-message", "-p", "-t", &saved.pane, "#{window_name}"],
                        );
                        if current_title.as_deref() == Ok(retry_title.as_str())
                            || current_title.as_deref() == Ok(state.name.as_str())
                            || current_title.as_deref() == Ok(help_title.as_str())
                        {
                            let _ = tmux(
                                &tmux_command,
                                &["rename-window", "-t", &saved.pane, &inspect_title],
                            );
                        }
                        let (worker_pid, worker_started_at) = match spawn_legacy_worker(
                            &saved.pane,
                            token,
                        ) {
                            Ok(worker) => worker,
                            Err((not_started, error)) => {
                                if not_started {
                                    crate::state_file::update::<Option<LegacyLaunch>, _>(
                                        &file,
                                        |value| {
                                            let current = value
                                                .as_mut()
                                                .ok_or("The Executor launch record is missing")?;
                                            if current.token != token
                                                || current.phase != "queued"
                                                || current.worker_pid.is_some()
                                            {
                                                return Err("The Executor launch changed; inspect it before retrying".into());
                                            }
                                            current.phase = "retryable".into();
                                            current.worker_pid = state.worker_pid;
                                            current.worker_started_at = state.worker_started_at;
                                            current.worker_not_started = state.worker_pid.is_none();
                                            current.error = Some(error.clone());
                                            Ok(())
                                        },
                                    )?;
                                    if tmux(
                                        &tmux_command,
                                        &[
                                            "display-message",
                                            "-p",
                                            "-t",
                                            &saved.pane,
                                            "#{window_name}",
                                        ],
                                    )
                                    .as_deref()
                                        == Ok(inspect_title.as_str())
                                    {
                                        let _ = tmux(
                                            &tmux_command,
                                            &["rename-window", "-t", &saved.pane, &retry_title],
                                        );
                                    }
                                }
                                return Err(if not_started {
                                    format!(
                                        "Could not start the Executor worker: {error}. Resolve the cause and retry the same request."
                                    )
                                } else {
                                    format!(
                                        "The Executor worker identity is uncertain: {error}. Inspect the pane and launch record; if no task was sent, use a new request ID or a different name."
                                    )
                                });
                            }
                        };
                        crate::state_file::update::<Option<LegacyLaunch>, _>(&file, |value| {
                            let current = value
                                .as_mut()
                                .ok_or("The Executor launch record is missing")?;
                            if current.token != token || current.phase != "queued" {
                                return Err(
                                    "The Executor launch changed; inspect it before retrying"
                                        .into(),
                                );
                            }
                            current.worker_pid = Some(worker_pid);
                            current.worker_started_at = Some(worker_started_at);
                            Ok(())
                        })?;
                        if tmux(
                            &tmux_command,
                            &["display-message", "-p", "-t", &saved.pane, "#{window_name}"],
                        )
                        .as_deref()
                            == Ok(inspect_title.as_str())
                        {
                            let _ = tmux(
                                &tmux_command,
                                &["rename-window", "-t", &saved.pane, &state.name],
                            );
                        }
                        return Ok(saved.pane);
                    }
                    return Err("The Executor startup worker cannot be verified; inspect its pane and launch record. If no task was sent, start a separate request with a new request ID or a different name".into());
                }
                if state.phase == "starting" {
                    let live = tmux(
                        &tmux_command,
                        &["display-message", "-p", "-t", &saved.pane, "#{pane_pid}"],
                    )
                    .ok()
                    .and_then(|value| value.parse::<u32>().ok());
                    let same_placeholder = live == Some(state.pid)
                        && launch_process_started_at(state.pid) == Some(state.started_at);
                    if state.worker_pid.zip(state.worker_started_at).is_some_and(
                        |(pid, started)| {
                            launch_process_started_at(pid) == Some(started)
                                && !launch_process_definitely_gone(pid)
                        },
                    ) && same_placeholder
                    {
                        return Ok(saved.pane);
                    }
                    return Err("The Executor startup may have progressed; inspect the pane and pending delivery. If no task was sent, start a separate request with a new request ID or a different name".into());
                }
                if state.phase == "waiting" {
                    return Err(format!(
                        "Executor {} needs startup input. Resolve it in the pane, then run tmux-agent-workbench direction finish-launch --pane {}.",
                        saved.pane, saved.pane
                    ));
                }
                return Err(format!(
                    "The earlier Executor launch is {}. Inspect its pane and launch record; if no task was sent, start a separate request with a new request ID or a different name.",
                    state.phase
                ));
            }
            return Err(format!(
                "The previous matching Executor {} is no longer available. Inspect its launch record before retrying; choose a different name or use a client with a request ID to create a separate task.",
                saved.pane
            ));
        }
    }
    let format = format!("#{{pane_id}}\t#{{pane_dead}}\t#{{{HOST_REQUEST}}}");
    for row in if new_allowed {
        String::new()
    } else {
        tmux(
            &tmux_command,
            &["list-panes", "-s", "-t", &session, "-F", &format],
        )?
    }
    .lines()
    {
        let mut fields = row.split('\t');
        if let (Some(pane), Some(dead), Some(saved)) = (fields.next(), fields.next(), fields.next())
        {
            if saved == request {
                // An interrupted reservation may have marked the pane before
                // its durable index was written. Preserve that evidence before
                // reporting it; no worker was started by this path.
                crate::state_file::update::<Option<LegacyRequest>, _>(&index, |value| {
                    *value = Some(LegacyRequest {
                        pane: pane.to_owned(),
                        request: request.clone(),
                        directory: String::new(),
                    });
                    Ok(())
                })?;
                return Err(format!(
                    "The earlier Executor {pane} has an incomplete launch reservation (pane dead: {dead}); inspect it before creating another."
                ));
            }
        }
    }
    let directory = paths
        .state_dir
        .join("directions")
        .join(direction)
        .join("members")
        .join(Uuid::new_v4().to_string());
    if owner {
        write_instructions(&directory, SUBDIRECTION_INSTRUCTIONS)?;
    } else {
        private_dir(&directory)?;
    }
    let directory = directory
        .to_str()
        .ok_or("invalid Executor state directory")?;
    // Reserve the fingerprint before allocating a tmux pane. If Core dies at
    // any point during allocation, a retry cannot create a second window.
    crate::state_file::update::<Option<LegacyRequest>, _>(&index, |value| {
        *value = Some(LegacyRequest {
            pane: String::new(),
            request: request.clone(),
            directory: directory.to_owned(),
        });
        Ok(())
    })?;
    let pane = start_window(
        &tmux_command,
        &session,
        name,
        directory,
        "printf 'Preparing the Executor; the task will be delivered after startup.\\nIf this pane remains here, inspect its legacy-launch.json and pending-launch.json before retrying. Do not assume that a task was delivered.\\n'; exec sleep 300",
    )?;
    let setup = (|| {
        let pid = tmux(
            &tmux_command,
            &["display-message", "-p", "-t", &pane, "#{pane_pid}"],
        )?
        .parse::<u32>()
        .map_err(|_| "Could not identify the reserved Executor process")?;
        let token = Uuid::new_v4();
        let started_at = launch_process_started_at(pid)
            .ok_or("Could not identify the reserved Executor process start time")?;
        let state = LegacyLaunch {
            token,
            pane: pane.clone(),
            pid,
            started_at,
            session: session.clone(),
            direction: direction.into(),
            name: name.into(),
            message: message.map(str::to_owned),
            profile: profile.cloned(),
            owner,
            tier,
            reason: reason.map(str::to_owned),
            scene: scene.map(str::to_owned),
            request: request.clone(),
            phase: "queued".into(),
            error: None,
            worker_pid: None,
            worker_started_at: None,
            worker_not_started: false,
            agent_pid: None,
            agent_started_at: None,
            finished_at: None,
            guidance: None,
        };
        crate::state_file::update::<Option<LegacyLaunch>, _>(
            &std::path::Path::new(directory).join("legacy-launch.json"),
            |value| {
                *value = Some(state);
                Ok(())
            },
        )?;
        tmux(
            &tmux_command,
            &["set-option", "-w", "-t", &pane, TITLE_OPTION, direction],
        )?;
        if owner {
            tmux(
                &tmux_command,
                &[
                    "set-option",
                    "-p",
                    "-t",
                    &pane,
                    SUBDIRECTION_OPTION,
                    direction,
                ],
            )?;
        }
        for (option, value) in [
            (HOST_REQUEST, request.as_str()),
            (LAUNCH_STATE, "starting"),
            (LAUNCH_DIR, directory),
        ] {
            tmux(
                &tmux_command,
                &["set-option", "-p", "-t", &pane, option, value],
            )?;
        }
        crate::state_file::update::<Option<LegacyRequest>, _>(&index, |value| {
            *value = Some(LegacyRequest {
                pane: pane.clone(),
                request: request.clone(),
                directory: directory.to_owned(),
            });
            Ok(())
        })?;
        let inspect_title = format!("inspect {pane} · {name}");
        if tmux(
            &tmux_command,
            &["display-message", "-p", "-t", &pane, "#{window_name}"],
        )
        .as_deref()
            == Ok(name)
        {
            let _ = tmux(
                &tmux_command,
                &["rename-window", "-t", &pane, &inspect_title],
            );
        }
        let (worker_pid, worker_started_at) = match spawn_legacy_worker(&pane, token) {
            Ok(worker) => worker,
            Err((not_started, error)) => {
                if not_started {
                    crate::state_file::update::<Option<LegacyLaunch>, _>(
                        &std::path::Path::new(directory).join("legacy-launch.json"),
                        |value| {
                            let state = value
                                .as_mut()
                                .ok_or("The Executor launch record is missing")?;
                            if state.token != token
                                || state.phase != "queued"
                                || state.worker_pid.is_some()
                            {
                                return Err(
                                    "The Executor launch changed; inspect it before retrying"
                                        .into(),
                                );
                            }
                            state.phase = "retryable".into();
                            state.worker_not_started = true;
                            state.error = Some(error.clone());
                            Ok(())
                        },
                    )?;
                }
                return Err(error);
            }
        };
        crate::state_file::update::<Option<LegacyLaunch>, _>(
            &std::path::Path::new(directory).join("legacy-launch.json"),
            |value| {
                let state = value
                    .as_mut()
                    .ok_or("The reserved Executor launch is unavailable")?;
                if state.token != token || state.phase != "queued" {
                    return Err("The Executor launch changed; inspect it before retrying".into());
                }
                state.worker_pid = Some(worker_pid);
                state.worker_started_at = Some(worker_started_at);
                Ok(())
            },
        )?;
        if tmux(
            &tmux_command,
            &["display-message", "-p", "-t", &pane, "#{window_name}"],
        )
        .as_deref()
            == Ok(inspect_title.as_str())
        {
            let _ = tmux(&tmux_command, &["rename-window", "-t", &pane, name]);
        }
        Ok::<(), String>(())
    })();
    if let Err(error) = setup {
        let state_file = std::path::Path::new(directory).join("legacy-launch.json");
        let mut reserved_guidance = None;
        let _ = crate::state_file::update::<Option<LegacyLaunch>, _>(&state_file, |value| {
            if let Some(state) = value {
                if state.phase != "retryable" {
                    state.phase = "uncertain".into();
                }
                state.error = Some(error.clone());
                reserved_guidance = reserve_legacy_guidance(&tmux_command, state);
            }
            Ok(())
        });
        if let Some(token) = reserved_guidance {
            let _ = materialize_legacy_guidance(&tmux_command, &state_file, directory, token);
        }
        let current: Option<LegacyLaunch> =
            crate::state_file::read(&state_file).unwrap_or_default();
        if let Some(state) = current {
            let action = if state.phase == "retryable" {
                "retry"
            } else {
                "inspect"
            };
            let inspect_title = format!("inspect {pane} · {name}");
            let current_title = tmux(
                &tmux_command,
                &["display-message", "-p", "-t", &pane, "#{window_name}"],
            );
            if current_title.as_deref() == Ok(name)
                || current_title.as_deref() == Ok(inspect_title.as_str())
            {
                let title = if state.guidance.as_ref().is_some_and(|g| !g.pane.is_empty()) {
                    format!("Sessions: Recovery {pane} · {name}")
                } else {
                    format!("{action} {pane} · {name}")
                };
                let _ = tmux(&tmux_command, &["rename-window", "-t", &pane, &title]);
            }
        }
        return Err(error);
    }
    Ok(pane)
}

pub fn legacy_launch_worker(
    paths: &Paths,
    server: &ServerIdentity,
    pane: &str,
    token: Uuid,
) -> Result<(), String> {
    if !id(pane, '%') {
        return Err("Choose an Executor pane".into());
    }
    let tmux_command = Tmux::new(server.clone());
    let directory = tmux(
        &tmux_command,
        &["show-options", "-pqv", "-t", pane, LAUNCH_DIR],
    )?;
    let root = paths
        .state_dir
        .join("directions")
        .canonicalize()
        .map_err(|error| error.to_string())?;
    let path = std::path::Path::new(&directory)
        .canonicalize()
        .map_err(|error| error.to_string())?;
    if !path.starts_with(root) {
        return Err("The reserved Executor launch is unavailable".into());
    }
    let file = path.join("legacy-launch.json");
    let state: Option<LegacyLaunch> = crate::state_file::read(&file)?;
    let state = state.ok_or("The reserved Executor launch is unavailable")?;
    if state.token != token || state.pane != pane || state.phase != "queued" {
        return Err("The reserved Executor launch changed".into());
    }
    let guard = lock(paths, server)?;
    verify_direction(&tmux_command, &state.session, &state.direction)?;
    let identity = tmux(
        &tmux_command,
        &[
            "display-message",
            "-p",
            "-t",
            pane,
            "#{session_id}\t#{pane_pid}\t#{@workbench_direction_host_request}",
        ],
    )?;
    if identity != format!("{}\t{}\t{}", state.session, state.pid, state.request)
        || launch_process_started_at(state.pid) != Some(state.started_at)
    {
        return Err("The reserved Executor identity changed; inspect the pane".into());
    }
    let own_pid = std::process::id();
    let own_started = launch_process_started_at(own_pid)
        .ok_or("The launch worker identity is unavailable; inspect the retained pane")?;
    crate::state_file::update::<Option<LegacyLaunch>, _>(&file, |value| {
        let current = value
            .as_mut()
            .ok_or("The reserved Executor launch is unavailable")?;
        if current.token != token || current.phase != "queued" {
            return Err("The reserved Executor launch changed".into());
        }
        match (current.worker_pid, current.worker_started_at) {
            (Some(pid), Some(started)) if pid == own_pid && started == own_started => {}
            (None, None) if !current.worker_not_started => {
                // The parent may have lost the response after spawning us.
                // Register under the direction lock before doing any work.
                current.worker_pid = Some(own_pid);
                current.worker_started_at = Some(own_started);
            }
            _ => {
                return Err("The launch worker identity changed; inspect the retained pane".into());
            }
        }
        current.phase = "classifying".into();
        Ok(())
    })?;
    drop(guard);
    let outcome = (|| {
        let direction = Uuid::parse_str(&state.direction).map_err(|error| error.to_string())?;
        let settings = executor_defaults::Settings::load(paths, direction)?;
        let profile = executor_launch_profile(
            paths,
            state.profile.as_ref(),
            Some(&state.name),
            state.message.as_deref(),
            state.tier,
            state.reason.as_deref(),
            launch_scope(
                &state.direction,
                state.owner,
                state.scene.as_deref(),
                &settings,
            )?,
        )?;
        let guard = lock(paths, server)?;
        verify_direction(&tmux_command, &state.session, &state.direction)?;
        // Persist the boundary before anything can respawn an Agent with a
        // prompt. A crash from here on is not automatically replayable.
        crate::state_file::update::<Option<LegacyLaunch>, _>(&file, |value| {
            let current = value
                .as_mut()
                .ok_or("The Executor launch record is missing")?;
            if current.token != token || current.phase != "classifying" {
                return Err("The Executor launch changed; inspect it before retrying".into());
            }
            current.phase = "starting".into();
            Ok(())
        })?;
        start_member(
            paths,
            &tmux_command,
            &state.session,
            &state.direction,
            MemberLaunch {
                owner: state.owner,
                name: Some(&state.name),
                brief: state.message.as_deref(),
                sender: MessageSender::workbench(),
                profile: Some(&profile),
                request: Some(&state.request),
                hosted: false,
                reserved: Some(ReservedMember {
                    pane,
                    directory: &directory,
                    pid: state.pid,
                    started_at: state.started_at,
                }),
                launch_lock: Some(guard),
            },
        )?;
        Ok::<(), String>(())
    })();
    let pending: Option<PendingLaunch> =
        crate::state_file::read(&path.join("pending-launch.json"))?;
    let pre_start = crate::state_file::read::<Option<LegacyLaunch>>(&file)?
        .is_some_and(|current| current.token == token && current.phase == "classifying");
    let (phase, error) = match &outcome {
        Ok(()) => ("complete", None),
        Err(error)
            if pending
                .as_ref()
                .is_some_and(|pending| pending.phase == "waiting" && pending.pid != 0) =>
        {
            ("waiting", Some(error.clone()))
        }
        Err(error) if pre_start && pending.is_none() => ("retryable", Some(error.clone())),
        Err(error) => ("failed", Some(error.clone())),
    };
    let agent_pid = if outcome.is_ok() {
        tmux(
            &tmux_command,
            &["display-message", "-p", "-t", pane, "#{pane_pid}"],
        )
        .ok()
        .and_then(|pid| pid.parse::<u32>().ok())
    } else {
        None
    };
    let agent_started_at = agent_pid.and_then(launch_process_started_at);
    let mut reserved_guidance = None;
    let already_complete = crate::state_file::update::<Option<LegacyLaunch>, _>(&file, |value| {
        let current = value
            .as_mut()
            .ok_or("The reserved Executor launch is unavailable")?;
        if current.token != token {
            return Err("The reserved Executor launch changed; inspect it before retrying".into());
        }
        if current.phase == "complete" {
            return Ok(true);
        }
        current.phase = phase.into();
        current.error = error.clone();
        current.agent_pid = agent_pid;
        current.agent_started_at = agent_started_at;
        current.finished_at = if outcome.is_ok() {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .ok()
                .map(|value| value.as_secs())
        } else {
            None
        };
        if outcome.is_err() {
            recover_legacy_guidance(&tmux_command, &directory, current);
            reserved_guidance = reserve_legacy_guidance(&tmux_command, current);
        }
        Ok(false)
    })?;
    #[cfg(debug_assertions)]
    if reserved_guidance.is_some()
        && std::env::var("WORKBENCH_TEST_GUIDANCE_FAULT").as_deref() == Ok("after-reservation")
    {
        unsafe { libc::kill(libc::getpid(), libc::SIGKILL) };
    }
    if let Some(guide_token) = reserved_guidance {
        let _ = materialize_legacy_guidance(&tmux_command, &file, &directory, guide_token);
    }
    if already_complete {
        let _ = clear_legacy_guidance(&tmux_command, &file);
        return Ok(());
    }
    if let Err(error) = outcome {
        if phase == "retryable" {
            let notice = format!(
                "Executor {pane} preparation failed before launch: {error}. Resolve the cause, then retry the same request."
            );
            let _ = crate::state_file::update::<Option<LegacyLaunch>, _>(&file, |value| {
                if !value
                    .as_ref()
                    .is_some_and(|current| current.token == token && current.phase == "retryable")
                {
                    return Ok(());
                }
                let current_name = tmux(
                    &tmux_command,
                    &["display-message", "-p", "-t", pane, "#{window_name}"],
                );
                let inspect_title = format!("inspect {pane} · {}", state.name);
                if current_name.as_deref() == Ok(state.name.as_str())
                    || current_name.as_deref() == Ok(inspect_title.as_str())
                {
                    let title = if value
                        .as_ref()
                        .and_then(|s| s.guidance.as_ref())
                        .is_some_and(|g| !g.pane.is_empty())
                    {
                        format!("Sessions: Recovery {pane} · {}", state.name)
                    } else {
                        format!("retry {pane} · {}", state.name)
                    };
                    let _ = tmux(&tmux_command, &["rename-window", "-t", pane, &title]);
                }
                let _ = tmux(
                    &tmux_command,
                    &[
                        "set-option",
                        "-p",
                        "-t",
                        pane,
                        "@workbench_direction_launch_error",
                        &notice,
                    ],
                );
                let _ = tmux(
                    &tmux_command,
                    &["display-message", "-d", "15000", "-t", pane, &notice],
                );
                Ok(())
            });
            // Keep the original placeholder and its process identity intact:
            // a later retry can prove that no Agent was ever spawned.
            return Err(error);
        }
        if phase == "waiting" {
            let notice = format!(
                "Executor {pane} needs startup input. Resolve it, then run: tmux-agent-workbench direction finish-launch --pane {pane}"
            );
            // Serialize the notice with finish-launch so an immediately
            // resolved login cannot leave a stale waiting title behind.
            let _ = crate::state_file::update::<Option<LegacyLaunch>, _>(&file, |value| {
                if !value.as_ref().is_some_and(|state| state.phase == "waiting") {
                    return Ok(());
                }
                // Preserve the agent terminal, draft and a user-changed title.
                let current_name = tmux(
                    &tmux_command,
                    &["display-message", "-p", "-t", pane, "#{window_name}"],
                );
                let inspect_title = format!("inspect {pane} · {}", state.name);
                if current_name.as_deref() == Ok(state.name.as_str())
                    || current_name.as_deref() == Ok(inspect_title.as_str())
                {
                    let title = if value
                        .as_ref()
                        .and_then(|s| s.guidance.as_ref())
                        .is_some_and(|g| !g.pane.is_empty())
                    {
                        format!("Sessions: Recovery {pane} · {}", state.name)
                    } else {
                        format!("finish-launch {pane} · {}", state.name)
                    };
                    let _ = tmux(&tmux_command, &["rename-window", "-t", pane, &title]);
                }
                let _ = tmux(
                    &tmux_command,
                    &[
                        "set-option",
                        "-p",
                        "-t",
                        pane,
                        "@workbench_direction_launch_error",
                        &notice,
                    ],
                );
                let _ = tmux(
                    &tmux_command,
                    &["display-message", "-d", "15000", "-t", pane, &notice],
                );
                Ok(())
            });
        }
        if phase == "failed" {
            let notice = format!(
                "Executor {pane} startup may have progressed: {error}. Inspect the pane and launch record before retrying."
            );
            if tmux(
                &tmux_command,
                &["display-message", "-p", "-t", pane, "#{window_name}"],
            )
            .as_deref()
                == Ok(state.name.as_str())
            {
                let guidance = crate::state_file::read::<Option<LegacyLaunch>>(&file)
                    .ok()
                    .flatten()
                    .and_then(|s| s.guidance)
                    .is_some_and(|g| !g.pane.is_empty());
                let title = if guidance {
                    format!("Sessions: Recovery {pane} · {}", state.name)
                } else {
                    format!("inspect {pane} · {}", state.name)
                };
                let _ = tmux(&tmux_command, &["rename-window", "-t", pane, &title]);
            }
            let _ = tmux(
                &tmux_command,
                &[
                    "set-option",
                    "-p",
                    "-t",
                    pane,
                    "@workbench_direction_launch_error",
                    &notice,
                ],
            );
            let _ = tmux(
                &tmux_command,
                &["display-message", "-d", "15000", "-t", pane, &notice],
            );
        }
        return Err(error);
    }
    let _ = clear_legacy_guidance(&tmux_command, &file);
    let inspect_title = format!("inspect {pane} · {}", state.name);
    if tmux(
        &tmux_command,
        &["display-message", "-p", "-t", pane, "#{window_name}"],
    )
    .as_deref()
        == Ok(inspect_title.as_str())
    {
        let _ = tmux(&tmux_command, &["rename-window", "-t", pane, &state.name]);
    }
    Ok(())
}

fn existing_launch_request(
    tmux_command: &Tmux,
    session: &str,
    request: &str,
) -> Result<Option<String>, String> {
    let request_id = request.split_once(':').ok_or("invalid launch request")?.0;
    let format =
        format!("#{{pane_id}}\t#{{pane_dead}}\t#{{{HOST_REQUEST}}}\t#{{{LAUNCH_STATE}}}\tend");
    for row in tmux(
        tmux_command,
        &["list-panes", "-s", "-t", session, "-F", &format],
    )?
    .lines()
    {
        let mut fields = row.split('\t');
        let (Some(pane), Some(dead), Some(saved), Some(state)) =
            (fields.next(), fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        if saved
            .split_once(':')
            .is_some_and(|(id, _)| id == request_id)
        {
            return if saved == request && dead == "0" && state == "complete" {
                let directory = tmux(
                    tmux_command,
                    &["show-options", "-pqv", "-t", pane, LAUNCH_DIR],
                )?;
                if directory.is_empty() {
                    return Err("The completed Executor launch cannot be verified".into());
                }
                let pending: Option<PendingLaunch> = crate::state_file::read(
                    &std::path::Path::new(&directory).join("pending-launch.json"),
                )?;
                let pid = tmux(
                    tmux_command,
                    &["display-message", "-p", "-t", pane, "#{pane_pid}"],
                )?
                .parse::<u32>()
                .map_err(|_| "Could not identify the Executor process")?;
                if pending.is_some_and(|pending| {
                    pending.pane == pane
                        && matches_launch_process(&pending, pid)
                        && pending.phase == "complete"
                }) {
                    Ok(Some(pane.to_owned()))
                } else {
                    Err("The completed Executor process changed; inspect it before retrying".into())
                }
            } else if saved == request && dead == "0" {
                let directory = tmux(
                    tmux_command,
                    &["show-options", "-pqv", "-t", pane, LAUNCH_DIR],
                )?;
                if directory.is_empty() {
                    return Err(format!(
                        "Task delivery may have been accepted in {pane}; inspect the Executor before retrying"
                    ));
                }
                let pending: Option<PendingLaunch> = crate::state_file::read(
                    &std::path::Path::new(&directory).join("pending-launch.json"),
                )?;
                match pending.filter(|pending| pending.pane == pane) {
                    Some(pending) if pending.phase == "complete" => {
                        let pid = tmux(
                            tmux_command,
                            &["display-message", "-p", "-t", pane, "#{pane_pid}"],
                        )?
                        .parse::<u32>()
                        .map_err(|_| "Could not identify the Executor process")?;
                        if !matches_launch_process(&pending, pid) {
                            return Err("The completed Executor process changed; inspect it before retrying".into());
                        }
                        tmux(
                            tmux_command,
                            &["set-option", "-p", "-t", pane, LAUNCH_STATE, "complete"],
                        )?;
                        Ok(Some(pane.to_owned()))
                    }
                    Some(pending) if pending.phase == "waiting" => Err(format!(
                        "Executor {pane} is waiting for startup. Resolve the prompt, then run tmux-agent-workbench direction finish-launch --pane {pane}."
                    )),
                    Some(pending) if pending.phase == "delivering" && pending.confirms_prompt() => {
                        Err(unconfirmed_launch_delivery(&pending))
                    }
                    _ => Err(format!(
                        "Task delivery may have been accepted in {pane}; inspect the Executor before retrying"
                    )),
                }
            } else {
                Err("the launch request changed or already exited".into())
            };
        }
    }
    Ok(None)
}

fn require_finished_launch(tmux_command: &Tmux, pane: &str) -> Result<(), String> {
    let state = tmux(
        tmux_command,
        &["show-options", "-pqv", "-t", pane, LAUNCH_STATE],
    )?;
    if !state.is_empty() && state != "complete" {
        return Err(format!(
            "Executor {pane} is still starting; finish its launch before assigning work"
        ));
    }
    Ok(())
}

pub struct HostedSubdirection<'a> {
    pub owner_node: &'a str,
    pub direction: Uuid,
    pub name: &'a str,
    pub message: Option<&'a str>,
    pub request_id: Uuid,
    pub profile: Option<&'a LaunchSettings>,
    pub dispatch_tier: Option<crate::kanban::DispatchTier>,
    pub dispatch_reason: Option<&'a str>,
    pub executor_defaults: Option<executor_defaults::Settings>,
    pub scene: Option<&'a str>,
}

pub fn add_hosted_subdirection(
    paths: &Paths,
    server: &ServerIdentity,
    input: HostedSubdirection<'_>,
) -> Result<String, String> {
    let HostedSubdirection {
        owner_node,
        direction,
        name,
        message,
        request_id,
        profile,
        dispatch_tier,
        dispatch_reason,
        executor_defaults,
        scene,
    } = input;
    if !crate::kanban::valid_node(owner_node) {
        return Err("invalid direction owner machine".into());
    }
    let name = member_title(name)?;
    if let Some(message) = message {
        validate_message(message)?;
    }
    let fingerprint = launch_fingerprint(
        (name, message, profile, dispatch_tier, dispatch_reason),
        scene,
    )?;
    let request_id = request_id.to_string();
    let request = format!("{request_id}:{fingerprint}");
    let direction = direction.to_string();
    let preflight_lock = lock(paths, server)?;
    let tmux_command = Tmux::new(server.clone());
    let host_name = format!("workbench-executors-{direction}");
    let sessions = tmux(
        &tmux_command,
        &["list-sessions", "-F", "#{session_id}\t#{session_name}"],
    )
    .unwrap_or_default();
    if let Some(session) = sessions
        .lines()
        .filter_map(|row| row.split_once('\t'))
        .find(|(_, name)| *name == host_name)
        .map(|(session, _)| session)
    {
        verify_direction(&tmux_command, session, &direction)?;
        if host_owner(&tmux_command, session)? != owner_node {
            return Err("the Executor host belongs to another direction owner".into());
        }
        if let Some(pane) = existing_launch_request(&tmux_command, session, &request)? {
            return Ok(pane);
        }
    }
    drop(preflight_lock);
    let tier = dispatch_tier.or_else(|| profile.and_then(LaunchSettings::explicit_dispatch_tier));
    let reason = dispatch_reason.or_else(|| {
        profile
            .filter(|_| tier.is_some())
            .map(|profile| profile.dispatch_context().1)
    });
    let settings = executor_defaults.ok_or("Update the Owner and gateway before starting a hosted Executor; the direction's defaults could not be read.")?;
    settings.validate()?;
    let profile = executor_launch_profile(
        paths,
        profile,
        Some(name),
        message,
        tier,
        reason,
        launch_scope(&direction, true, scene, &settings)?,
    )?;
    let launch_lock = lock(paths, server)?;
    let sessions = tmux(
        &tmux_command,
        &["list-sessions", "-F", "#{session_id}	#{session_name}"],
    )
    .unwrap_or_default();
    let existing = sessions
        .lines()
        .filter_map(|row| row.split_once('\t'))
        .find(|(_, name)| *name == host_name)
        .map(|(session, _)| session);
    let (session, bootstrap) = if let Some(session) = existing {
        verify_direction(&tmux_command, session, &direction)?;
        if host_owner(&tmux_command, session)? != owner_node {
            return Err("the Executor host belongs to another direction owner".into());
        }
        (session.to_owned(), None)
    } else {
        let created = tmux(
            &tmux_command,
            &[
                "new-session",
                "-d",
                "-s",
                &host_name,
                "-P",
                "-F",
                "#{session_id}	#{pane_id}",
                "exec sleep 45",
            ],
        )?;
        let (session, pane) = created
            .split_once('\t')
            .ok_or("tmux did not return the Executor host")?;
        if !id(session, '$') || !id(pane, '%') {
            return Err("invalid Executor host identity".into());
        }
        // Older daemons must also leave this session without a local Owner.
        for (option, value) in [
            (OWNER_CLOSED_OPTION, direction.as_str()),
            (HOST_OPTION, owner_node),
            (SESSION_OPTION, direction.as_str()),
        ] {
            if let Err(error) = tmux(&tmux_command, &["set-option", "-t", session, option, value]) {
                let _ = tmux(&tmux_command, &["kill-pane", "-t", pane]);
                return Err(error);
            }
        }
        (session.to_owned(), Some(pane.to_owned()))
    };
    let outcome = (|| {
        if let Some(pane) = existing_launch_request(&tmux_command, &session, &request)? {
            return Ok(pane);
        }
        start_member(
            paths,
            &tmux_command,
            &session,
            &direction,
            MemberLaunch {
                owner: true,
                name: Some(name),
                brief: message,
                sender: MessageSender::workbench(),
                profile: Some(&profile),
                request: Some(&request),
                hosted: true,
                reserved: None,
                launch_lock: Some(launch_lock),
            },
        )
    })();
    if let Some(pane) = bootstrap {
        let _ = tmux(&tmux_command, &["kill-pane", "-t", &pane]);
    }
    outcome
}

struct MemberLaunch<'a> {
    owner: bool,
    name: Option<&'a str>,
    brief: Option<&'a str>,
    sender: MessageSender,
    profile: Option<&'a LaunchSettings>,
    request: Option<&'a str>,
    hosted: bool,
    reserved: Option<ReservedMember<'a>>,
    launch_lock: Option<File>,
}

struct ReservedMember<'a> {
    pane: &'a str,
    directory: &'a str,
    pid: u32,
    started_at: u64,
}

#[derive(Serialize, Deserialize)]
struct LegacyLaunch {
    token: Uuid,
    pane: String,
    pid: u32,
    started_at: u64,
    session: String,
    direction: String,
    name: String,
    message: Option<String>,
    profile: Option<LaunchSettings>,
    owner: bool,
    #[serde(default)]
    tier: Option<crate::kanban::DispatchTier>,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    scene: Option<String>,
    request: String,
    phase: String,
    error: Option<String>,
    #[serde(default)]
    worker_pid: Option<u32>,
    #[serde(default)]
    worker_started_at: Option<u64>,
    #[serde(default)]
    worker_not_started: bool,
    #[serde(default)]
    agent_pid: Option<u32>,
    #[serde(default)]
    agent_started_at: Option<u64>,
    #[serde(default)]
    finished_at: Option<u64>,
    #[serde(default)]
    guidance: Option<LegacyGuidance>,
}

#[derive(Clone, Serialize, Deserialize)]
struct LegacyGuidance {
    pane: String,
    #[serde(default)]
    session: String,
    #[serde(default)]
    session_name: String,
    pid: u32,
    started_at: u64,
    title: String,
    token: Uuid,
}

fn reserve_legacy_guidance(tmux_command: &Tmux, state: &mut LegacyLaunch) -> Option<Uuid> {
    let replace = state
        .guidance
        .as_ref()
        .is_none_or(|guide| !guide.pane.is_empty() && !legacy_guidance_active(tmux_command, guide));
    if !replace {
        return None;
    }
    let guide = LegacyGuidance {
        pane: String::new(),
        session: String::new(),
        session_name: String::new(),
        pid: 0,
        started_at: 0,
        title: String::new(),
        token: Uuid::new_v4(),
    };
    let token = guide.token;
    state.guidance = Some(guide);
    Some(token)
}

fn guidance_session_name(pane: &str, token: Uuid) -> String {
    format!("Recovery {pane} {}", &token.simple().to_string()[..8])
}

// Recover only a uniquely tagged pane in the expected session and directory.
// An unresolved reservation without such evidence stays protected.
fn recover_legacy_guidance(tmux_command: &Tmux, directory: &str, state: &mut LegacyLaunch) {
    let Some(token) = state
        .guidance
        .as_ref()
        .filter(|guide| guide.pane.is_empty())
        .map(|guide| guide.token)
    else {
        return;
    };
    let Ok(rows) = tmux(
        tmux_command,
        &[
            "list-panes",
            "-a",
            "-F",
            "#{pane_id}\t#{session_id}\t#{session_name}\t#{pane_pid}\t#{pane_current_path}\t#{pane_start_command}",
        ],
    ) else {
        return;
    };
    let mut found = rows.lines().filter_map(|row| {
        let mut fields = row.split('\t');
        let (pane, session, session_name, pid, cwd, marker) = (
            fields.next()?,
            fields.next()?,
            fields.next()?,
            fields.next()?,
            fields.next()?,
            fields.next()?,
        );
        if !id(pane, '%')
            || !id(session, '$')
            || pane == state.pane
            || session_name != guidance_session_name(&state.pane, token)
            || cwd != directory
            || !marker.contains(&token.to_string())
        {
            return None;
        }
        let pid = pid.parse::<u32>().ok()?;
        let started_at = launch_process_started_at(pid)?;
        Some(LegacyGuidance {
            pane: pane.into(),
            session: session.into(),
            session_name: session_name.into(),
            pid,
            started_at,
            title: format!("Recovery {}", state.pane),
            token,
        })
    });
    if let Some(guide) = found.next().filter(|_| found.next().is_none()) {
        state.guidance = Some(guide);
    }
}

fn materialize_legacy_guidance(
    tmux_command: &Tmux,
    file: &std::path::Path,
    directory: &str,
    token: Uuid,
) -> Result<(), String> {
    crate::state_file::update::<Option<LegacyLaunch>, _>(file, |value| {
        let Some(current) = value.as_mut() else {
            return Ok(());
        };
        if current.phase == "complete"
            || !current
                .guidance
                .as_ref()
                .is_some_and(|guide| guide.token == token && guide.pane.is_empty())
        {
            return Ok(());
        }
        // The reservation was persisted before new-window. If Core dies
        // during allocation, retain it rather than duplicating a window.
        let _ = show_legacy_guidance(tmux_command, directory, current);
        Ok(())
    })
}

fn legacy_guidance_active(tmux_command: &Tmux, guide: &LegacyGuidance) -> bool {
    let identity = tmux(
        tmux_command,
        &[
            "display-message",
            "-p",
            "-t",
            &guide.pane,
            "#{pane_id}\t#{session_id}\t#{pane_pid}\t#{pane_start_command}",
        ],
    );
    let expected = format!("{}\t{}\t{}\t", guide.pane, guide.session, guide.pid);
    identity
        .as_deref()
        .is_ok_and(|value| value.starts_with(&expected) && value.contains(&guide.token.to_string()))
        && launch_process_started_at(guide.pid) == Some(guide.started_at)
}

// Old Web clients cannot read launch options and replace Core errors with a
// generic message. Keep guidance in a separate terminal, never in the Agent's
// running TUI or its input buffer. Call while holding the launch-record lock.
fn show_legacy_guidance(
    tmux_command: &Tmux,
    directory: &str,
    state: &mut LegacyLaunch,
) -> Result<(), String> {
    let token = state
        .guidance
        .as_ref()
        .filter(|guide| guide.pane.is_empty())
        .ok_or("The recovery window reservation changed")?
        .token;
    let session = tmux(
        tmux_command,
        &[
            "display-message",
            "-p",
            "-t",
            &state.pane,
            "#{pane_id}\t#{session_id}",
        ],
    )?;
    if session != format!("{}\t{}", state.pane, state.session) {
        return Err("The Executor session changed; inspect it before retrying".into());
    }
    let reason: String = state
        .error
        .as_deref()
        .unwrap_or("Startup needs attention")
        .chars()
        .filter(|c| !c.is_control())
        .take(72)
        .collect();
    // Old Web may crop, rather than reflow, an 80-column tmux pane on a
    // phone. Keep these lines short even when the terminal is not resized.
    let mut wrapped_reason = String::new();
    let mut line_len = 0;
    for word in reason.split_whitespace() {
        let chars = word.chars().collect::<Vec<_>>();
        for chunk in chars.chunks(24) {
            if line_len > 0 && line_len + 1 + chunk.len() > 24 {
                wrapped_reason.push('\n');
                line_len = 0;
            }
            if line_len > 0 {
                wrapped_reason.push(' ');
                line_len += 1;
            }
            wrapped_reason.extend(chunk);
            line_len += chunk.len();
        }
    }
    if state
        .error
        .as_deref()
        .is_some_and(|error| error.chars().filter(|c| !c.is_control()).count() > 72)
    {
        wrapped_reason.push_str("…");
    }
    let action = format!(
        "May be sent. Inspect pane.\nIf waiting: resolve prompt;\nopen Sessions > New Shell:\ntmux-agent-workbench \\\n  direction finish-launch \\\n  --pane {}\nBefore-start failure:\nfix cause; retry creation.",
        state.pane
    );
    let message = format!(
        "Recovery for {}\nInitial issue:\n{}\n{}\n",
        state.pane, wrapped_reason, action
    );
    let title = format!("Recovery {}", state.pane);
    // Keep a unique marker in the start command. No option write targets a
    // pane that might have disappeared and fallen back to a different pane.
    let script = format!(
        "WB_RECOVERY_TOKEN={}; printf '%s\\n' {}; while :; do sleep 3600; done",
        shell_quote(&token.to_string()),
        shell_quote(&message)
    );
    let command = format!("exec /bin/sh -c {}", shell_quote(&script));
    let session_name = guidance_session_name(&state.pane, token);
    let mut args = vec![
        "new-session",
        "-d",
        "-P",
        "-F",
        "#{session_id}\t#{pane_id}",
        "-s",
        &session_name,
        "-n",
        &title,
        "-c",
        directory,
    ];
    let environment = launch_environment();
    for assignment in &environment {
        args.extend(["-e", assignment]);
    }
    args.push(&command);
    let created = tmux(tmux_command, &args)?;
    let (guide_session, pane) = created
        .split_once('\t')
        .filter(|(session, pane)| id(session, '$') && id(pane, '%'))
        .ok_or("Could not identify the recovery session")?;
    let (guide_session, pane) = (guide_session.to_owned(), pane.to_owned());
    #[cfg(debug_assertions)]
    if std::env::var("WORKBENCH_TEST_GUIDANCE_FAULT").as_deref() == Ok("after-window") {
        unsafe { libc::kill(libc::getpid(), libc::SIGKILL) };
    }
    let identity = tmux(
        tmux_command,
        &[
            "display-message",
            "-p",
            "-t",
            &pane,
            "#{pane_id}\t#{session_id}\t#{pane_pid}\t#{pane_start_command}",
        ],
    )?;
    let mut fields = identity.splitn(4, '\t');
    if fields.next() != Some(pane.as_str()) || fields.next() != Some(guide_session.as_str()) {
        return Err("The recovery window changed; inspect the session".into());
    }
    let pid = fields
        .next()
        .and_then(|value| value.parse::<u32>().ok())
        .ok_or("Could not identify the recovery window")?;
    if !fields
        .next()
        .is_some_and(|command| command.contains(&token.to_string()))
    {
        return Err("The recovery window changed; inspect the session".into());
    }
    let started_at =
        launch_process_started_at(pid).ok_or("Could not identify the recovery window process")?;
    state.guidance = Some(LegacyGuidance {
        pane,
        session: guide_session,
        session_name,
        pid,
        started_at,
        title,
        token,
    });
    Ok(())
}

// Never close a window the user renamed, replaced, or added panes to.
fn clear_legacy_guidance(tmux_command: &Tmux, file: &std::path::Path) -> Result<(), String> {
    crate::state_file::update::<Option<LegacyLaunch>, _>(file, |value| {
        let Some(state) = value.as_mut().filter(|state| state.phase == "complete") else {
            return Ok(());
        };
        if let Some(directory) = file.parent().and_then(|path| path.to_str()) {
            recover_legacy_guidance(tmux_command, directory, state);
        }
        let Some(guide) = state.guidance.clone() else {
            return Ok(());
        };
        let identity = tmux(
            tmux_command,
            &[
                "display-message",
                "-p",
                "-t",
                &guide.pane,
                "#{pane_id}\t#{session_id}\t#{session_name}\t#{pane_pid}\t#{window_name}\t#{window_panes}\t#{pane_start_command}",
            ],
        );
        let expected = format!(
            "{}\t{}\t{}\t{}\t{}\t1\t",
            guide.pane, guide.session, guide.session_name, guide.pid, guide.title
        );
        if identity.as_deref().is_ok_and(|value| {
            value.starts_with(&expected) && value.contains(&guide.token.to_string())
        }) && launch_process_started_at(guide.pid) == Some(guide.started_at)
        {
            tmux(tmux_command, &["kill-pane", "-t", &guide.pane])?;
            state.guidance = None;
        }
        Ok(())
    })
}

#[derive(Serialize, Deserialize)]
struct LegacyRequest {
    pane: String,
    request: String,
    #[serde(default)]
    directory: String,
}

#[derive(Serialize, Deserialize)]
struct PendingLaunch {
    pane: String,
    pid: u32,
    #[serde(default)]
    process_started_at: Option<u64>,
    prompt: String,
    tier: crate::kanban::DispatchTier,
    reason: String,
    recommended: crate::kanban::routing::Profile,
    selected: crate::kanban::routing::Profile,
    #[serde(default)]
    source: crate::kanban::routing::Source,
    #[serde(default)]
    defaults_revision: Option<u64>,
    #[serde(default)]
    strict: bool,
    #[serde(default)]
    scene: Option<String>,
    #[serde(default)]
    permission: Option<String>,
    #[serde(default)]
    confirm_traex_prompt: bool,
    #[serde(default)]
    confirm_native_agy_prompt: bool,
    #[serde(default)]
    native_agy_model_label: Option<String>,
    phase: String,
}

impl PendingLaunch {
    fn confirms_prompt(&self) -> bool {
        self.confirm_traex_prompt || self.confirm_native_agy_prompt
    }
}

pub(crate) fn live_readback_helper() -> Option<std::path::PathBuf> {
    let executable = std::env::current_exe().ok()?;
    let configured = std::env::var_os("TMUX_AGENT_WORKBENCH_WEB_DIR").map(std::path::PathBuf::from);
    executable
        .ancestors()
        .skip(1)
        .take(4)
        .map(|root| root.join("web/executor-readback-cli.mjs"))
        .chain(
            configured
                .filter(|path| path.is_absolute())
                .map(|path| path.join("executor-readback-cli.mjs")),
        )
        .find(|path| {
            path.is_file()
                && path.parent().is_some_and(|directory| {
                    directory
                        .ancestors()
                        .any(|root| root.join("node_modules/tar-stream/package.json").is_file())
                })
        })
}

#[derive(Clone, Copy)]
enum LiveReadback<'a> {
    Settings {
        check_account: bool,
    },
    NativeAgyStartup {
        model: &'a str,
        label: Option<&'a str>,
    },
    Switch,
    Permission,
}

fn live_readback(
    paths: &Paths,
    pane: &str,
    directory: &str,
    pid: u32,
    kind: &str,
    tmux_command: &Tmux,
    purpose: LiveReadback<'_>,
) -> Option<Value> {
    let helper = live_readback_helper()?;
    let switching = matches!(purpose, LiveReadback::Switch);
    let permission_only = matches!(purpose, LiveReadback::Permission);
    let request_directory = if permission_only || (switching && kind == "antigravity") {
        &paths.state_dir
    } else {
        std::path::Path::new(directory)
    };
    if kind == "antigravity"
        && paths
            .state_dir
            .join("agy-live")
            .join(format!("{pid}.json"))
            .is_file()
    {
        let native_startup = match purpose {
            LiveReadback::NativeAgyStartup { model, label } => {
                Some(json!({"model": model, "label": label}))
            }
            _ => None,
        };
        let request = json!({"action": "nativeAgyReadback", "state": paths.state_dir,
            "socket": tmux_command.server().socket_path, "pid": pid, "pane": pane, "cwd": directory,
            "nativeStartup": native_startup, "permissionOnly": permission_only,
            "checkAccount": switching || native_startup.is_some() || matches!(purpose, LiveReadback::Settings { check_account: true })});
        if let Some(result) = executor_readback_request(&helper, request_directory, &request) {
            return Some(result);
        }
    }
    if (switching || permission_only) && matches!(kind, "antigravity" | "dsh" | "pi") {
        let mode = tmux(
            tmux_command,
            &["display-message", "-p", "-t", pane, "#{pane_in_mode}"],
        )
        .ok()?;
        if mode != "0" {
            return None;
        }
        let request = json!({"kind": kind, "pid": pid, "cwd": directory,
            "state": paths.state_dir, "checkAccount": switching, "switching": switching,
            "permissionOnly": permission_only});
        return executor_readback_request(&helper, request_directory, &request);
    }
    let position = tmux(
        tmux_command,
        &[
            "display-message",
            "-p",
            "-t",
            pane,
            "#{cursor_y} #{cursor_x} #{pane_in_mode} #{cursor_flag} #{bracket_paste_flag}",
        ],
    )
    .ok()?;
    let mut parts = position.split_whitespace();
    let cursor = parts.next()?.parse::<usize>().ok()?;
    let column = parts.next()?.parse::<usize>().ok()?;
    if parts.next()? != "0" {
        return None;
    }
    // Claude Code can keep the real terminal cursor hidden while its empty
    // composer is visible. Only a blank switch can use that readback.
    let visible = parts.next()?;
    if visible != "1"
        && !(visible == "0"
            && (permission_only || matches!(kind, "claude" | "opencode") && switching))
    {
        return None;
    }
    if kind == "traex" && parts.next()? != "1" {
        return None;
    }
    let screen = tmux(tmux_command, &["capture-pane", "-p", "-e", "-t", pane]).ok()?;
    let after = tmux(
        tmux_command,
        &[
            "display-message",
            "-p",
            "-t",
            pane,
            "#{cursor_y} #{cursor_x} #{pane_in_mode} #{cursor_flag} #{bracket_paste_flag}",
        ],
    )
    .ok()?;
    if position != after {
        return None;
    }
    let check_account = matches!(
        purpose,
        LiveReadback::Settings {
            check_account: true
        }
    );
    let request = json!({"kind": kind, "pid": pid, "cwd": directory,
        "state": paths.state_dir, "checkAccount": check_account, "switching": switching, "permissionOnly": permission_only,
        "screen": {"text": screen, "cursor": cursor, "x": column, "cursorVisible": visible == "1"}});
    executor_readback_request(&helper, request_directory, &request)
}

fn executor_readback_request(
    helper: &std::path::Path,
    directory: &std::path::Path,
    request: &Value,
) -> Option<Value> {
    let request_path = directory.join(format!(".readback-{}", Uuid::new_v4()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&request_path)
        .ok()?;
    if serde_json::to_writer(&mut file, request).is_err() {
        let _ = fs::remove_file(&request_path);
        return None;
    }
    drop(file);
    let node = std::env::var("TMUX_AGENT_WORKBENCH_NODE").unwrap_or_else(|_| "node".into());
    let mut command = crate::command::new(&node);
    command.arg(helper).arg(&request_path);
    let output = crate::manager_session::command_output(&mut command, Duration::from_secs(6));
    let _ = fs::remove_file(&request_path);
    let output = output.ok()?;
    if !output.status.success() {
        return None;
    }
    serde_json::from_slice(&output.stdout).ok()
}

fn deliver_live_acp(paths: &Paths, directory: &str, pid: u32, prompt: &str) -> Result<(), String> {
    let helper = live_readback_helper().ok_or("The Executor session helper is unavailable")?;
    let request = json!({"action": "deliver", "kind": "antigravity", "pid": pid,
        "cwd": directory, "state": paths.state_dir, "text": prompt,
        "deliveryId": Uuid::new_v4().to_string()});
    let request_path =
        std::path::Path::new(directory).join(format!(".delivery-{}", Uuid::new_v4()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&request_path)
        .map_err(|error| error.to_string())?;
    let written = serde_json::to_writer(&mut file, &request).map_err(|error| error.to_string());
    drop(file);
    if let Err(error) = written {
        let _ = fs::remove_file(&request_path);
        return Err(error);
    }
    let node = std::env::var("TMUX_AGENT_WORKBENCH_NODE").unwrap_or_else(|_| "node".into());
    let mut command = crate::command::new(&node);
    command.arg(helper).arg(&request_path);
    let output = crate::manager_session::command_output(&mut command, Duration::from_secs(6));
    let _ = fs::remove_file(&request_path);
    let accepted = output
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| serde_json::from_slice::<Value>(&output.stdout).ok())
        .and_then(|value| value.get("accepted").and_then(Value::as_bool))
        == Some(true);
    if accepted {
        Ok(())
    } else {
        Err("The task may have been accepted by the Executor; inspect it before retrying".into())
    }
}

fn live_readback_matches(
    actual: &Value,
    expected: &crate::kanban::routing::Profile,
    permission: Option<&str>,
) -> bool {
    let matches = |field: &str, wanted: &str| {
        if wanted.is_empty() {
            return true;
        }
        // Missing fields remain unknown in the receipt. Only a known
        // disagreement may block an otherwise safe, ready composer.
        let Some(value) = actual.get(field).and_then(Value::as_str) else {
            return true;
        };
        if expected.cli == "claude" && field == "model" {
            // A CLI alias such as `opus` may be displayed as `Opus 5.5`.
            // Compare versions when both are visible; otherwise retain partial status.
            let family = |text: &str| {
                let text = text.to_ascii_lowercase();
                ["opus", "sonnet", "haiku"]
                    .into_iter()
                    .find(|name| text.contains(name))
            };
            let version = |text: &str| {
                // Only use numbers adjacent to the family; `opus[1m]` and
                // provider/region prefixes do not describe a model version.
                let after = regex::Regex::new(
                    r"(?i)(?:opus|sonnet|haiku)[._ -]+(\d{1,2})(?:[._-](\d{1,2}))?(?:\D|$)",
                )
                .ok()?;
                let before = regex::Regex::new(r"(?i)(?:^|claude[._ -])(\d{1,2})(?:[._-](\d{1,2}))?[._ -]+(?:opus|sonnet|haiku)(?:\D|$)").ok()?;
                let captures = after.captures(text).or_else(|| before.captures(text))?;
                let major = captures.get(1)?.as_str().parse::<u32>().ok()?;
                let minor = captures
                    .get(2)
                    .and_then(|value| value.as_str().parse::<u32>().ok())
                    .filter(|value| *value < 100);
                (major < 100).then_some((major, minor))
            };
            return match (family(wanted), family(value)) {
                (Some(a), Some(b)) if a != b => false,
                (Some(_), Some(_)) => match (version(wanted), version(value)) {
                    (Some((a, am)), Some((b, bm))) => {
                        a == b
                            && match (am, bm) {
                                (Some(a), Some(b)) => a == b,
                                _ => true,
                            }
                    }
                    _ => true,
                },
                _ => value.eq_ignore_ascii_case(wanted),
            };
        }
        value.eq_ignore_ascii_case(wanted)
    };
    let agy_preset = expected.cli == "antigravity"
        && actual
            .get("model")
            .and_then(Value::as_str)
            .zip(actual.get("effort").and_then(Value::as_str))
            .is_some_and(|(model, effort)| {
                format!("{model}-{effort}").eq_ignore_ascii_case(&expected.model)
            });
    let native_agy = expected.cli == "antigravity" && actual["transport"] == "native";
    let agy_permission = if native_agy {
        permission.is_none_or(|wanted| {
            actual["permission"] == wanted && actual["switchYolo"] == (wanted == "yolo")
        })
    } else {
        expected.cli != "antigravity"
            || permission != Some("auto")
            || (actual["permission"] == "auto"
                && actual["switchYolo"] == true
                && actual["model"]
                    .as_str()
                    .is_some_and(|model| !model.is_empty())
                && actual["effort"]
                    .as_str()
                    .is_some_and(|effort| !effort.is_empty()))
    };
    actual.get("inputReady").and_then(Value::as_bool) == Some(true)
        && actual.get("authenticated").and_then(Value::as_bool) != Some(false)
        && agy_permission
        && (matches("model", &expected.model) || agy_preset)
        && matches("effort", &expected.effort)
        && matches("permission", permission.unwrap_or_default())
}

#[cfg(test)]
mod live_readback_tests {
    use super::*;

    #[test]
    fn ordinary_peers_are_only_eligible_for_unscoped_assignments() {
        let id = Uuid::new_v4();
        assert!(matches_board_target("", None));
        assert!(!matches_board_target("", Some(id)));
        assert!(!matches_board_target("broken", None));
        assert!(matches_board_target(&id.to_string(), Some(id)));
        assert!(!matches_board_target(&id.to_string(), Some(Uuid::new_v4())));
    }

    #[test]
    fn unknown_versions_keep_the_existing_launch_path() {
        assert_eq!(
            supported_staged_capabilities("traex", "traecli 0.221.0\ninstallation: internal\n"),
            Some(StartupReadback::Terminal)
        );
        assert_eq!(
            supported_staged_capabilities("traex", "traecli 0.225.0\n"),
            Some(StartupReadback::TraeHistory)
        );
        assert_eq!(
            supported_staged_capabilities("traex", "traecli 0.226.0\n"),
            Some(StartupReadback::TraeHistory)
        );
        assert_eq!(
            supported_staged_capabilities(
                "antigravity",
                "--model\n--effort\n--mode\n--settings\n--prompt-interactive\n--dangerously-skip-permissions\nmodels\n"
            ),
            Some(StartupReadback::Terminal)
        );
        assert!(supported_staged_capabilities("traex", "other 0.221.0\n").is_none());
        assert!(supported_staged_capabilities("traex", "traecli 0.220.0\n").is_none());
        assert!(supported_staged_capabilities("traex", "traecli invalid\n").is_none());
        assert!(supported_staged_capabilities("antigravity", "1.5.30\n").is_none());
    }

    #[test]
    fn agy_yolo_requires_observed_model_effort_and_auto_permission() {
        let expected = crate::kanban::routing::Profile {
            cli: "antigravity".into(),
            model: "gemini-4-neon-high".into(),
            effort: String::new(),
            speed: String::new(),
        };
        let ready = json!({"inputReady":true,"model":"gemini-4-neon","effort":"high","permission":"auto","switchYolo":true});
        assert!(live_readback_matches(&ready, &expected, Some("auto")));
        for field in ["model", "effort", "permission"] {
            let mut missing = ready.clone();
            missing[field] = Value::Null;
            assert!(!live_readback_matches(&missing, &expected, Some("auto")));
        }
        let mut default_permission = ready.clone();
        default_permission["permission"] = json!("default");
        assert!(!live_readback_matches(
            &default_permission,
            &expected,
            Some("auto")
        ));
        let mut normal_auto = ready.clone();
        normal_auto["switchYolo"] = Value::Null;
        assert!(!live_readback_matches(
            &normal_auto,
            &expected,
            Some("auto")
        ));
        let mut wrong_model = ready;
        wrong_model["model"] = json!("gemini-4-carbon");
        assert!(!live_readback_matches(
            &wrong_model,
            &expected,
            Some("auto")
        ));
    }

    #[test]
    fn known_mismatches_block_and_unknown_settings_remain_partial() {
        let mut expected = crate::kanban::routing::Profile {
            cli: "traex".into(),
            model: "model-a".into(),
            effort: "high".into(),
            speed: String::new(),
        };
        let actual = json!({"inputReady": true, "model": "model-a", "effort": null, "permission": "full-access"});
        assert!(live_readback_matches(
            &actual,
            &expected,
            Some("full-access")
        ));
        assert!(!live_readback_matches(
            &json!({"inputReady": true, "model": "model-a", "effort": "low", "permission": "full-access"}),
            &expected,
            Some("full-access")
        ));
        expected.effort.clear();
        assert!(live_readback_matches(
            &actual,
            &expected,
            Some("full-access")
        ));
        assert!(!live_readback_matches(&actual, &expected, Some("default")));
        assert!(!live_readback_matches(
            &json!({"inputReady": false, "model": "model-a"}),
            &expected,
            None
        ));
        assert!(!live_readback_matches(
            &json!({"inputReady": true, "authenticated": false, "model": "model-a"}),
            &expected,
            None
        ));
        expected.cli = "claude".into();
        expected.effort = "high".into();
        assert!(live_readback_matches(
            &actual,
            &expected,
            Some("full-access")
        ));
        assert!(!live_readback_matches(
            &json!({"inputReady": true, "authenticated": false, "model": null}),
            &expected,
            None
        ));
        expected.model = "opus".into();
        assert!(live_readback_matches(
            &json!({"inputReady": true, "model": "Opus 5.5"}),
            &expected,
            None
        ));
        assert!(!live_readback_matches(
            &json!({"inputReady": true, "model": "Sonnet 4.6"}),
            &expected,
            None
        ));
        expected.model = "claude-opus-4-6".into();
        assert!(live_readback_matches(
            &json!({"inputReady": true, "model": "Opus 4.6"}),
            &expected,
            None
        ));
        assert!(!live_readback_matches(
            &json!({"inputReady": true, "model": "Opus 5.5"}),
            &expected,
            None
        ));
        assert!(live_readback_matches(
            &json!({"inputReady": true, "model": "Opus"}),
            &expected,
            None
        ));
        expected.model = "claude-opus-4-20250514".into();
        assert!(live_readback_matches(
            &json!({"inputReady": true, "model": "Opus 4.6"}),
            &expected,
            None
        ));
        assert!(!live_readback_matches(
            &json!({"inputReady": true, "model": "Opus 5.5"}),
            &expected,
            None
        ));
        expected.model = "opus[1m]".into();
        assert!(live_readback_matches(
            &json!({"inputReady": true, "model": "Opus 5.5"}),
            &expected,
            None
        ));
        expected.model = "region1-opus".into();
        assert!(live_readback_matches(
            &json!({"inputReady": true, "model": "Opus 5.5"}),
            &expected,
            None
        ));
        expected.model = "us-west-2-opus".into();
        assert!(live_readback_matches(
            &json!({"inputReady": true, "model": "Opus 5.5"}),
            &expected,
            None
        ));
        for model in ["claude-opus-4-6[1m]", "claude-opus-4-6-20250514"] {
            expected.model = model.into();
            assert!(!live_readback_matches(
                &json!({"inputReady": true, "model": "Opus 4.5"}),
                &expected,
                None
            ));
            assert!(live_readback_matches(
                &json!({"inputReady": true, "model": "Opus 4.6"}),
                &expected,
                None
            ));
        }
        expected.model = "claude-3-5-sonnet".into();
        assert!(live_readback_matches(
            &json!({"inputReady": true, "model": "Sonnet 3.5"}),
            &expected,
            None
        ));
        assert!(!live_readback_matches(
            &json!({"inputReady": true, "model": "Sonnet 4.5"}),
            &expected,
            None
        ));
        expected.cli = "antigravity".into();
        expected.model = "model-a-high".into();
        assert!(live_readback_matches(
            &json!({"inputReady": true, "model": "model-a", "effort": "high"}),
            &expected,
            None
        ));
    }

    #[test]
    fn live_launch_delivers_once_and_retry_is_idempotent() {
        use std::process::Command;
        if Command::new("tmux").arg("-V").output().is_err()
            || Command::new("node").arg("--version").output().is_err()
            || !std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("web/node_modules/tar-stream")
                .exists()
        {
            return;
        }
        let temporary = tempfile::tempdir().unwrap();
        let socket = temporary.path().join("tmux.sock");
        let script = temporary.path().join("agent.sh");
        let delivered = temporary.path().join("delivered");
        let signed_in = temporary.path().join("signed-in");
        fs::write(&script, "#!/bin/sh\nprintf '\\033[2J\\033[H▝▜██████▀  Opus 5.5 · API Usage Billing\\nlogin expired\\n❯\\n\\033[3;3H'\n(while [ ! -f \"$2\" ]; do sleep .05; done; printf '\\033[2J\\033[H▝▜██████▀  Opus 5.5 · API Usage Billing\\n──────────────────────────\\n❯\\n──────────────────────────\\n  ⏵⏵ auto mode on\\n\\033[3;3H') &\nIFS= read -r line\nprintf '%s' \"$line\" > \"$1\"\nsleep 30\n").unwrap();
        let status = Command::new("tmux")
            .arg("-S")
            .arg(&socket)
            .args([
                "new-session",
                "-d",
                "-s",
                "probe",
                "-x",
                "100",
                "-y",
                "24",
                "-e",
                "ANTHROPIC_BASE_URL=fixture",
                "sh",
            ])
            .arg(&script)
            .arg(&delivered)
            .arg(&signed_in)
            .status()
            .unwrap();
        assert!(status.success());
        struct Server(std::path::PathBuf);
        impl Drop for Server {
            fn drop(&mut self) {
                let _ = Command::new("tmux")
                    .arg("-S")
                    .arg(&self.0)
                    .arg("kill-server")
                    .status();
            }
        }
        let _server = Server(socket.clone());
        let server = ServerIdentity::from_socket(socket).unwrap();
        let tmux_command = Tmux::new(server);
        let pane = tmux(
            &tmux_command,
            &["display-message", "-p", "-t", "probe", "#{pane_id}"],
        )
        .unwrap();
        let pid = tmux(
            &tmux_command,
            &["display-message", "-p", "-t", &pane, "#{pane_pid}"],
        )
        .unwrap()
        .parse()
        .unwrap();
        let directory = temporary.path().to_str().unwrap();
        let paths = Paths {
            state_dir: temporary.path().into(),
            config_dir: temporary.path().into(),
            cache_dir: temporary.path().into(),
            runtime_dir: temporary.path().into(),
        };
        let selected = crate::kanban::routing::Profile {
            cli: "claude".into(),
            model: "opus".into(),
            effort: "high".into(),
            speed: String::new(),
        };
        let pending = PendingLaunch {
            pane: pane.clone(),
            pid,
            process_started_at: None,
            prompt: "hello".into(),
            tier: crate::kanban::DispatchTier::Terra,
            reason: "test".into(),
            recommended: selected.clone(),
            selected: selected.clone(),
            source: Default::default(),
            defaults_revision: None,
            strict: false,
            scene: None,
            permission: None,
            confirm_traex_prompt: false,
            confirm_native_agy_prompt: false,
            native_agy_model_label: None,
            phase: "waiting".into(),
        };
        crate::state_file::update::<Option<PendingLaunch>, _>(
            &temporary.path().join("pending-launch.json"),
            |value| {
                *value = Some(pending);
                Ok(())
            },
        )
        .unwrap();
        let error = verify_and_deliver_launch(
            &paths,
            &tmux_command,
            &pane,
            directory,
            "hello",
            crate::kanban::DispatchTier::Terra,
            "test",
            &selected,
            &selected,
            &[],
        )
        .unwrap_err();
        assert!(error.contains("not signed in"), "{error}");
        assert!(!delivered.exists());
        fs::write(signed_in, "ok").unwrap();
        for _ in 0..100 {
            if tmux_command
                .capture_visible(&pane, 65_536)
                .is_ok_and(|screen| !screen.contains("login expired"))
            {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        for _ in 0..2 {
            verify_and_deliver_launch(
                &paths,
                &tmux_command,
                &pane,
                directory,
                "hello",
                crate::kanban::DispatchTier::Terra,
                "test",
                &selected,
                &selected,
                &[],
            )
            .unwrap();
        }
        for _ in 0..50 {
            if delivered.exists() {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(fs::read_to_string(delivered).unwrap(), "hello");
        let receipt: Value =
            crate::state_file::read(&temporary.path().join("launch-receipt.json")).unwrap();
        assert!(receipt["actual"]["effort"].is_null());
        assert!(
            receipt["verification"]
                .as_str()
                .unwrap()
                .contains("partial")
        );
        let pending: Option<PendingLaunch> =
            crate::state_file::read(&temporary.path().join("pending-launch.json")).unwrap();
        assert_eq!(pending.unwrap().phase, "complete");
    }
}

// Stage only with a supported reader and compatible launch interface.
// Startup still needs live authentication, settings and delivery checks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum StartupReadback {
    Terminal,
    TraeHistory,
}

fn supported_staged_cli(cli: &str) -> Option<StartupReadback> {
    let executable = match cli {
        "traex" => "traex",
        "antigravity" => "agy",
        _ => return None,
    };
    let mut command = crate::command::new(executable);
    command.arg(if cli == "antigravity" {
        "--help"
    } else {
        "--version"
    });
    let output =
        crate::manager_session::command_output_with_stderr(&mut command, Duration::from_secs(3))
            .ok()?;
    if !output.status.success() {
        return None;
    }
    let mut text = String::from_utf8(output.stdout).ok()?;
    if cli == "antigravity" {
        text.push('\n');
        text.push_str(&String::from_utf8_lossy(&output.stderr));
    }
    supported_staged_capabilities(cli, &text)
}

fn supported_staged_capabilities(cli: &str, output: &str) -> Option<StartupReadback> {
    let first = output.lines().next().unwrap_or("").trim();
    match cli {
        "traex" => {
            let raw = first.strip_prefix("traecli ")?.trim();
            let version = semver::Version::parse(raw).ok()?;
            if version >= semver::Version::new(0, 225, 0) {
                Some(StartupReadback::TraeHistory)
            } else if version >= semver::Version::new(0, 221, 0) {
                Some(StartupReadback::Terminal)
            } else {
                None
            }
        }
        "antigravity"
            if [
                "--model",
                "--effort",
                "--mode",
                "--settings",
                "--prompt-interactive",
                "--dangerously-skip-permissions",
                "models",
            ]
            .iter()
            .all(|flag| {
                output
                    .lines()
                    .any(|line| line.split_whitespace().next() == Some(*flag))
            }) =>
        {
            Some(StartupReadback::Terminal)
        }
        _ => None,
    }
}

fn live_helper_supports(capability: &str) -> bool {
    let Some(helper) = live_readback_helper() else {
        return false;
    };
    let node = std::env::var("TMUX_AGENT_WORKBENCH_NODE").unwrap_or_else(|_| "node".into());
    let mut command = crate::command::new(&node);
    command.arg(helper).arg("--capabilities");
    crate::manager_session::command_output(&mut command, Duration::from_secs(3))
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| serde_json::from_slice::<Value>(&output.stdout).ok())
        .and_then(|value| value.get(capability).and_then(Value::as_u64))
        == Some(1)
}

fn staged_readback(cli: &str) -> Option<StartupReadback> {
    if cli == "codex" {
        return Some(StartupReadback::Terminal);
    }
    let reader = match cli {
        "claude" => StartupReadback::Terminal,
        "traex" | "antigravity" => supported_staged_cli(cli)?,
        _ => return None,
    };
    (live_readback_helper().is_some()
        && LaunchSettings::executor_live_runtime_available()
        && match cli {
            "antigravity" => live_helper_supports(if cfg!(target_os = "linux") {
                "nativeAntigravity"
            } else {
                "acpDelivery"
            }),
            "traex" => live_helper_supports(if reader == StartupReadback::TraeHistory {
                "traexFirstPromptReceipt"
            } else {
                "traexFirstScreen"
            }),
            _ => true,
        })
    .then_some(reader)
}

fn staged_profile(cli: &str) -> bool {
    staged_readback(cli).is_some()
}

pub(crate) fn verified_antigravity_launch() -> bool {
    cfg!(target_os = "linux")
        && staged_profile("antigravity")
        && live_helper_supports("antigravityStartupAuth")
}

pub(crate) fn verified_executor_startup(cli: &str) -> bool {
    if cli == "antigravity" {
        verified_antigravity_launch()
    } else {
        staged_profile(cli)
    }
}

fn validate_direction_selection(settings: &LaunchSettings) -> Result<(), String> {
    use crate::kanban::routing;
    settings.validate_executor_launch()?;
    if settings.executor_codex_profile().is_some() {
        require_launch_login("codex", "codex")?;
        return Ok(());
    }
    let profile = settings
        .executor_live_profile()
        .ok_or("Choose a CLI with a verified Executor startup reader.")?;
    if !matches!(profile.cli.as_str(), "claude" | "traex" | "antigravity")
        || !staged_profile(&profile.cli)
    {
        return Err(format!(
            "This node cannot verify {} model and account settings before its first task. Update the node or choose an available CLI.",
            profile.cli
        ));
    }
    match profile.cli.as_str() {
        "traex" => {
            require_launch_login("traex", "TraeX")?;
            routing::validate_provider_model(&profile, &routing::traex_models()?)?;
        }
        "claude" => {
            require_launch_login("claude", "Claude Code")?;
            routing::validate_provider_model(&profile, &routing::claude_models()?)?;
        }
        "antigravity" => {
            if !verified_antigravity_launch() {
                return Err(
                    "This node cannot verify the Antigravity account before its first task.".into(),
                );
            }
            require_launch_login("agy", "Antigravity")?;
            routing::validate_provider_model(&profile, &routing::antigravity_models()?)?;
        }
        _ => unreachable!(),
    }
    Ok(())
}

fn require_launch_login(program: &str, label: &str) -> Result<(), String> {
    let mut command = crate::command::new(program);
    let authenticated = if program == "claude" {
        command.args(["auth", "status"]);
        crate::manager_session::command_output(&mut command, Duration::from_secs(5))
            .ok()
            .filter(|output| output.status.success())
            .and_then(|output| serde_json::from_slice::<Value>(&output.stdout).ok())
            .is_some_and(|status| {
                status["apiProvider"] == "firstParty" && status["loggedIn"] == true
            })
    } else if program == "agy" {
        command.args(["login", "--status"]);
        crate::manager_session::command_output(&mut command, Duration::from_secs(4))
            .ok()
            .is_some_and(|output| output.status.success())
    } else {
        launch_login_status(command, program == "traex")
    };
    if authenticated {
        Ok(())
    } else {
        Err(format!(
            "This node could not verify the {label} account. Sign in on this node or choose an available CLI."
        ))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LoginEvidence {
    SignedIn,
    TraeSavedLogin,
    Configured,
    Unknown,
}

fn login_evidence(mut command: std::process::Command) -> LoginEvidence {
    command.args(["login", "status"]);
    let Ok(output) =
        crate::manager_session::command_output_with_stderr(&mut command, Duration::from_secs(4))
    else {
        return LoginEvidence::Unknown;
    };
    if !output.status.success() {
        return LoginEvidence::Unknown;
    }
    let mut evidence = LoginEvidence::Unknown;
    for stream in [&output.stdout, &output.stderr] {
        for line in String::from_utf8_lossy(stream).lines() {
            let line = line.trim().to_ascii_lowercase();
            if line == "logged in"
                || line.starts_with("logged in using ")
                || line.starts_with("logged in as ")
            {
                return LoginEvidence::SignedIn;
            }
            if line == "已保存 trae 登录。" {
                evidence = LoginEvidence::TraeSavedLogin;
            } else if evidence == LoginEvidence::Unknown
                && line.starts_with("api key configured - ")
            {
                evidence = LoginEvidence::Configured;
            }
        }
    }
    evidence
}

fn launch_login_status(command: std::process::Command, traex: bool) -> bool {
    match login_evidence(command) {
        LoginEvidence::SignedIn => true,
        LoginEvidence::TraeSavedLogin => traex,
        _ => false,
    }
}

fn start_member(
    paths: &Paths,
    tmux_command: &Tmux,
    session: &str,
    direction: &str,
    launch: MemberLaunch<'_>,
) -> Result<String, String> {
    let MemberLaunch {
        owner,
        name,
        brief,
        sender,
        profile,
        request,
        hosted,
        reserved,
        launch_lock,
    } = launch;
    let title = name.map(member_title).transpose()?;
    let recipient = MessageAddress {
        direction: Some(Uuid::parse_str(direction).map_err(|error| error.to_string())?),
        ..MessageAddress::default()
    };
    let prompt = if let Some(brief) = brief {
        let instruction = if owner {
            ASSIGNED_SUBDIRECTION_PROMPT.into()
        } else {
            format!("{SUBAGENT_PROMPT} Carry out the assignment below.")
        };
        MessageEnvelope::new(
            Uuid::new_v4(),
            sender,
            recipient,
            MessageContent::DirectionLaunchAssigned {
                title: title.map(str::to_owned),
            },
            brief.to_owned(),
            Some(instruction),
        )
        .text()?
    } else if owner {
        MessageEnvelope::ready(
            recipient,
            SUBDIRECTION_PROMPT,
            "Waiting for user guidance or an assignment.",
        )?
    } else {
        MessageEnvelope::ready(
            recipient,
            &format!("{SUBAGENT_PROMPT} Stay idle for an assignment."),
            "Waiting for an assignment.",
        )?
    };
    let profile = profile
        .cloned()
        .unwrap_or_else(LaunchSettings::installed_direction_default)
        .for_new_launch();
    let profile = profile.for_executor_launch().with_executor_status();
    let expected = profile
        .executor_codex_profile()
        .or_else(|| profile.executor_live_profile());
    // Preserve the old launch path for missing readers and unknown provider
    // versions; its receipt records that first-turn settings were not checked.
    let readback = expected
        .as_ref()
        .and_then(|profile| staged_readback(&profile.cli));
    let staged = readback.is_some();
    let confirm_traex_prompt = readback == Some(StartupReadback::TraeHistory);
    let confirm_native_agy_prompt = profile.native_antigravity_permission().is_some();
    let native_agy_model_label = expected
        .as_ref()
        .filter(|_| confirm_native_agy_prompt)
        .and_then(|profile| crate::kanban::routing::antigravity_model_label(&profile.model));
    let metadata = profile.executor_selection();
    let strict = confirm_traex_prompt
        || confirm_native_agy_prompt
        || metadata.is_some_and(|selection| selection.strict)
        || profile.executor_live_permission() == Some("auto");
    if strict && !staged {
        return Err("This node cannot verify the selected Executor before its first task. Choose an available CLI.".into());
    }
    let source = metadata
        .map(|selection| selection.source)
        .unwrap_or_default();
    let defaults_revision = metadata.map(|selection| selection.revision);
    let scene = metadata.and_then(|selection| selection.scene.as_deref());
    let (tier, reason) = profile.dispatch_context();
    let recommended = match metadata {
        Some(metadata) => metadata.recommended.clone(),
        None => crate::kanban::routing::Policy::load(paths)?
            .profile(tier)
            .clone(),
    };
    let models = expected
        .as_ref()
        .filter(|profile| profile.cli == "codex")
        .map(|_| crate::kanban::routing::codex_models())
        .transpose()?;
    let initial_prompt = if staged { "" } else { &prompt };
    let launch = direction_command(paths, "", initial_prompt, &profile)?;
    let directory = reserved
        .as_ref()
        .map(|reserved| std::path::PathBuf::from(reserved.directory))
        .unwrap_or_else(|| {
            paths
                .state_dir
                .join("directions")
                .join(direction)
                .join("members")
                .join(Uuid::new_v4().to_string())
        });
    if owner {
        if hosted {
            let instructions = format!(
                "This Executor runs on another machine. Send status and results through its shared Workbench task. The local direction report command cannot reach the remote Owner.\n\n{SUBDIRECTION_INSTRUCTIONS}"
            );
            write_instructions(&directory, &instructions)?;
        } else {
            write_instructions(&directory, SUBDIRECTION_INSTRUCTIONS)?;
        }
    } else {
        private_dir(&directory)?;
    }
    // WSL 1 can fail to open a shared SQLite WAL while another Codex is running.
    // Keep auth and rollouts in CODEX_HOME and isolate only this hosted Executor's DB.
    let sqlite_home = if hosted
        && profile.uses_codex()
        && process::uses_wsl1_proc_clock()
        && std::env::var_os("CODEX_SQLITE_HOME").is_none()
    {
        let path = directory.join("codex-state");
        private_dir(&path)?;
        Some(
            path.into_os_string()
                .into_string()
                .map_err(|_| "invalid Codex state directory")?,
        )
    } else {
        None
    };
    let directory = directory
        .to_str()
        .ok_or("invalid direction state directory")?;
    let command = if title.is_some() {
        "exec sleep 45"
    } else {
        &launch
    };
    let pane = if let Some(reserved) = &reserved {
        let pid = tmux(
            tmux_command,
            &["display-message", "-p", "-t", reserved.pane, "#{pane_pid}"],
        )?
        .parse::<u32>()
        .map_err(|_| "Could not identify the reserved Executor process")?;
        if pid == 0
            || pid != reserved.pid
            || launch_process_started_at(pid) != Some(reserved.started_at)
        {
            return Err("The reserved Executor process changed; inspect the pane".into());
        }
        reserved.pane.to_owned()
    } else {
        start_window(
            tmux_command,
            session,
            title.unwrap_or("Executor"),
            directory,
            command,
        )?
    };
    if let Err(error) = tmux(
        tmux_command,
        &["set-option", "-p", "-t", &pane, LAUNCH_STATE, "starting"],
    ) {
        if reserved.is_none() {
            let _ = tmux(tmux_command, &["kill-pane", "-t", &pane]);
        }
        return Err(error);
    }
    if let Some(expected) = expected.as_ref() {
        let pending = PendingLaunch {
            pane: pane.clone(),
            pid: 0,
            process_started_at: None,
            prompt: prompt.clone(),
            tier,
            reason: reason.to_owned(),
            recommended: recommended.clone(),
            selected: expected.clone(),
            source,
            defaults_revision,
            strict,
            scene: scene.map(str::to_owned),
            permission: profile
                .native_antigravity_permission()
                .or_else(|| profile.executor_live_permission())
                .map(str::to_owned),
            confirm_traex_prompt,
            confirm_native_agy_prompt,
            native_agy_model_label,
            phase: if staged { "waiting" } else { "delivering" }.into(),
        };
        let path = std::path::Path::new(directory).join("pending-launch.json");
        if let Err(error) = crate::state_file::update::<Option<PendingLaunch>, _>(&path, |value| {
            *value = Some(pending);
            Ok(())
        })
        .and_then(|()| {
            tmux(
                tmux_command,
                &["set-option", "-p", "-t", &pane, LAUNCH_DIR, directory],
            )
            .map(|_| ())
        }) {
            if reserved.is_none() {
                let _ = tmux(tmux_command, &["kill-pane", "-t", &pane]);
            }
            return Err(error);
        }
    }
    if title.is_some() {
        let result = (|| {
            // Mark the window before the Agent can publish a competing thread title.
            verify_direction(tmux_command, session, direction)?;
            if let Some(reserved) = &reserved {
                let current = tmux(
                    tmux_command,
                    &[
                        "display-message",
                        "-p",
                        "-t",
                        &pane,
                        "#{session_id}\t#{pane_pid}\t#{@workbench_direction_host_request}",
                    ],
                )?;
                let expected = format!("{session}\t{}\t{}", reserved.pid, request.unwrap_or(""));
                if current != expected
                    || launch_process_started_at(reserved.pid) != Some(reserved.started_at)
                {
                    return Err("The reserved Executor identity changed; inspect the pane".into());
                }
            }
            tmux(
                tmux_command,
                &["set-option", "-w", "-t", &pane, TITLE_OPTION, direction],
            )?;
            if owner {
                tmux(
                    tmux_command,
                    &[
                        "set-option",
                        "-p",
                        "-t",
                        &pane,
                        SUBDIRECTION_OPTION,
                        direction,
                    ],
                )?;
            }
            if let Some(request) = request {
                tmux(
                    tmux_command,
                    &["set-option", "-p", "-t", &pane, HOST_REQUEST, request],
                )?;
            }
            respawn(
                tmux_command,
                &pane,
                directory,
                &launch,
                sqlite_home.as_deref(),
            )
        })();
        if let Err(error) = result {
            if reserved.is_none() {
                let _ = tmux(tmux_command, &["kill-pane", "-t", &pane]);
            }
            return Err(error);
        }
    }
    let pending_path = std::path::Path::new(directory).join("pending-launch.json");
    if expected.is_some() {
        let pid = tmux(
            tmux_command,
            &["display-message", "-p", "-t", &pane, "#{pane_pid}"],
        )?
        .parse::<u32>()
        .map_err(|_| "Could not identify the Executor process")?;
        crate::state_file::update::<Option<PendingLaunch>, _>(&pending_path, |value| {
            let pending = value.as_mut().ok_or("The pending launch is unavailable")?;
            pending.pid = pid;
            if pending.confirms_prompt() {
                pending.process_started_at = Some(
                    launch_process_started_at(pid)
                        .ok_or("The Executor startup process could not be identified")?,
                );
            }
            Ok(())
        })?;
    }
    drop(launch_lock);
    if let Some(expected) = expected.as_ref().filter(|_| staged) {
        if let Err(error) = verify_and_deliver_launch(
            paths,
            tmux_command,
            &pane,
            directory,
            &prompt,
            tier,
            reason,
            &recommended,
            expected,
            models.as_deref().unwrap_or_default(),
        ) {
            let saved: Option<PendingLaunch> =
                crate::state_file::read(&pending_path).ok().flatten();
            let next = if let Some(saved) =
                saved.filter(|pending| pending.confirms_prompt() && pending.phase == "delivering")
            {
                unconfirmed_launch_delivery(&saved)
            } else {
                format!(
                    "Resolve the startup prompt, then run tmux-agent-workbench direction finish-launch --pane {pane}."
                )
            };
            if error == next {
                return Err(format!("Executor {pane} is retained. {error}"));
            }
            return Err(format!("{error} Executor {pane} is retained. {next}"));
        }
    }
    if let Some(expected) = expected.as_ref().filter(|_| !staged) {
        let pid = tmux(
            tmux_command,
            &["display-message", "-p", "-t", &pane, "#{pane_pid}"],
        )?
        .parse::<u32>()
        .map_err(|_| "Could not identify the Executor process")?;
        let actual = live_readback(
            paths,
            &pane,
            directory,
            pid,
            &expected.cli,
            tmux_command,
            LiveReadback::Settings {
                check_account: false,
            },
        );
        let receipt = json!({"tier": tier, "reason": reason, "recommended": recommended,
            "source": source, "defaultsRevision": defaults_revision, "scene": scene, "selected": expected, "selectedPermission": profile.executor_live_permission(),
            "actual": actual, "overrideReason": (expected != &recommended).then_some("Explicit launch configuration"),
            "verification": "CLI launch arguments supplied; first-turn settings not verified"});
        crate::state_file::update::<Value, _>(
            &std::path::Path::new(directory).join("launch-receipt.json"),
            |value| {
                *value = receipt.clone();
                Ok(())
            },
        )?;
        tmux(
            tmux_command,
            &[
                "set-option",
                "-p",
                "-t",
                &pane,
                "@workbench_launch_receipt",
                &receipt.to_string(),
            ],
        )?;
        crate::state_file::update::<Option<PendingLaunch>, _>(
            &std::path::Path::new(directory).join("pending-launch.json"),
            |value| {
                let pending = value.as_mut().ok_or("The pending launch is unavailable")?;
                pending.phase = "complete".into();
                pending.prompt.clear();
                Ok(())
            },
        )?;
    }
    tmux(tmux_command, &["set-option", "-p", "-t", &pane, LAUNCH_STATE, "complete"])
        .map_err(|error| format!("Task delivery may have been accepted in {pane}; inspect the Executor before retrying: {error}"))?;
    Ok(pane)
}

fn matches_launch_process(pending: &PendingLaunch, pid: u32) -> bool {
    pending.pid == pid
        && pid != 0
        && (!pending.confirms_prompt()
            || pending
                .process_started_at
                .is_some_and(|start| launch_process_started_at(pid) == Some(start)))
}

#[derive(Deserialize)]
struct StartupPromptReceipt {
    #[serde(rename = "thread")]
    native_thread: Uuid,
    ordinal: u64,
}

fn observed_traex_prompt(
    paths: &Paths,
    tmux_command: &Tmux,
    directory: &std::path::Path,
    pending: &PendingLaunch,
) -> Option<(Uuid, StartupPromptReceipt)> {
    let server = tmux_command.server();
    let current = snapshot(paths, server).ok()?;
    let agent = current.agents.iter().find(|agent| {
        agent.target.pane_id == pending.pane
            && agent.kind == AgentKind::Trae
            && agent
                .process
                .as_ref()
                .is_some_and(|process| matches_launch_process(pending, process.pid))
    })?;
    let thread = workflow::observed_thread(paths, agent)?;
    let session = Session::by_thread(paths, &current, thread)
        .filter(|session| session.agent.target == agent.target)?;
    let helper = live_readback_helper()?;
    let request = json!({"action": "confirmTraexPrompt", "process": agent.process,
        "thread": session.native_id, "text": pending.prompt});
    let receipt: StartupPromptReceipt =
        serde_json::from_value(executor_readback_request(&helper, directory, &request)?).ok()?;
    (Uuid::parse_str(&session.native_id).ok() == Some(receipt.native_thread)
        && matches_launch_process(pending, pending.pid))
    .then_some((thread, receipt))
}

struct NativeAgyInput<'a> {
    pane: &'a str,
    directory: &'a std::path::Path,
    pid: u32,
    proc_start: u64,
}

impl NativeAgyInput<'_> {
    fn matches_process(&self, pid: u32) -> bool {
        self.pid == pid && launch_process_started_at(pid) == Some(self.proc_start)
    }

    fn request(
        &self,
        paths: &Paths,
        tmux_command: &Tmux,
        action: &str,
        text: Option<&str>,
        startup: Option<&Value>,
    ) -> Option<Value> {
        if !self.matches_process(self.pid) {
            return None;
        }
        let server = tmux_command.server();
        let target = crate::task_placement::target(server, self.pane).ok()?;
        let helper = live_readback_helper()?;
        let request = json!({"action": action,
            "state": paths.state_dir, "socket": server.socket_path, "pane": self.pane,
            "session": target.session_id, "window": target.window_id, "pid": self.pid,
            "procStart": self.proc_start, "cwd": self.directory, "text": text, "startup": startup});
        executor_readback_request(&helper, &paths.state_dir, &request)
    }

    fn receipt(
        &self,
        paths: &Paths,
        tmux_command: &Tmux,
        text: &str,
    ) -> Option<(Uuid, StartupPromptReceipt)> {
        let receipt: StartupPromptReceipt = serde_json::from_value(self.request(
            paths,
            tmux_command,
            "nativeAgyReceipt",
            Some(text),
            None,
        )?)
        .ok()?;
        let native_id = receipt.native_thread.to_string();
        let thread = AgentKind::Antigravity.workflow_thread(&native_id)?;
        let current = snapshot(paths, tmux_command.server()).ok()?;
        let session = Session::by_thread(paths, &current, thread)?;
        let native = session.native_antigravity.as_ref()?;
        (native.id == native_id
            && session.agent.target.pane_id == self.pane
            && session
                .agent
                .process
                .as_ref()
                .is_some_and(|process| self.matches_process(process.pid)))
        .then_some((thread, receipt))
    }
}

fn native_agy_input<'a>(
    directory: &'a std::path::Path,
    pending: &'a PendingLaunch,
) -> Option<NativeAgyInput<'a>> {
    Some(NativeAgyInput {
        pane: &pending.pane,
        directory,
        pid: pending.pid,
        proc_start: pending.process_started_at?,
    })
}

fn observed_native_agy_prompt(
    paths: &Paths,
    tmux_command: &Tmux,
    directory: &std::path::Path,
    pending: &PendingLaunch,
) -> Option<(Uuid, StartupPromptReceipt)> {
    native_agy_input(directory, pending)?.receipt(paths, tmux_command, &pending.prompt)
}

fn confirm_launched_task(
    paths: &Paths,
    tmux_command: &Tmux,
    directory: &std::path::Path,
    pending: &PendingLaunch,
    wait: Duration,
) -> Result<(), String> {
    let deadline = Instant::now() + wait;
    let (thread, receipt) = loop {
        let observed = if pending.confirm_native_agy_prompt {
            observed_native_agy_prompt(paths, tmux_command, directory, pending)
        } else {
            observed_traex_prompt(paths, tmux_command, directory, pending)
        };
        if let Some(receipt) = observed {
            break receipt;
        }
        if Instant::now() >= deadline {
            return Err(unconfirmed_launch_delivery(pending));
        }
        std::thread::sleep(Duration::from_millis(250));
    };
    let selection =
        crate::state_file::update::<Value, _>(&directory.join("launch-receipt.json"), |value| {
            value["delivery"] = json!({"state": "confirmed", "thread": thread,
                "nativeThread": receipt.native_thread, "ordinal": receipt.ordinal});
            Ok(value.to_string())
        })?;
    tmux(
        tmux_command,
        &[
            "set-option",
            "-p",
            "-t",
            &pending.pane,
            "@workbench_launch_receipt",
            &selection,
        ],
    )?;
    crate::state_file::update::<Option<PendingLaunch>, _>(
        &directory.join("pending-launch.json"),
        |value| {
            let pending = value.as_mut().ok_or("The pending launch is unavailable")?;
            pending.phase = "complete".into();
            pending.prompt.clear();
            Ok(())
        },
    )
}

fn unconfirmed_launch_delivery(pending: &PendingLaunch) -> String {
    let provider = if pending.confirm_native_agy_prompt {
        "Antigravity"
    } else {
        "TraeX"
    };
    let pane = &pending.pane;
    format!(
        "{provider} first task delivery in {pane} is unconfirmed. Check the terminal. Run tmux-agent-workbench direction finish-launch --pane {pane} to recheck its history without sending it again."
    )
}

fn verify_and_deliver_launch(
    paths: &Paths,
    tmux_command: &Tmux,
    pane: &str,
    directory: &str,
    prompt: &str,
    tier: crate::kanban::DispatchTier,
    reason: &str,
    recommended: &crate::kanban::routing::Profile,
    expected: &crate::kanban::routing::Profile,
    models: &[crate::kanban::routing::Model],
) -> Result<(), String> {
    let directory_path = std::path::Path::new(directory);
    let _lock = crate::state_file::lock(&directory_path.join("launch-delivery.lock"))?;
    let pending_path = directory_path.join("pending-launch.json");
    let pending: Option<PendingLaunch> = crate::state_file::read(&pending_path)?;
    let pending = pending.ok_or("The pending launch is unavailable")?;
    let live_pid = tmux(
        tmux_command,
        &["display-message", "-p", "-t", pane, "#{pane_pid}"],
    )?
    .parse::<u32>()
    .map_err(|_| "Could not identify the Executor process")?;
    if pending.pane != pane
        || !matches_launch_process(&pending, live_pid)
        || pending.selected != *expected
    {
        return Err("The pending Executor launch changed".into());
    }
    if pending.phase == "complete" {
        return Ok(());
    }
    if pending.phase == "delivering" && pending.confirms_prompt() {
        return confirm_launched_task(
            paths,
            tmux_command,
            directory_path,
            &pending,
            Duration::ZERO,
        );
    }
    if pending.phase != "waiting" {
        return Err(
            "Task delivery may have been accepted; inspect the Executor before retrying".into(),
        );
    }
    if expected.cli != "codex"
        && (live_readback_helper().is_none() || !LaunchSettings::executor_live_runtime_available())
    {
        return Err("The Executor settings reader or Node.js is unavailable. Install the Workbench Web components and Node.js, then retry.".into());
    }
    let matches = |status: &Value| {
        live_readback_matches(status, expected, pending.permission.as_deref())
            && (!pending.strict
                || ((status["authenticated"] == true
                    || (expected.cli == "antigravity"
                        && !pending.confirm_native_agy_prompt
                        && pending.permission.as_deref() == Some("auto")
                        && status["authenticated"].is_null()))
                    && status["model"]
                        .as_str()
                        .is_some_and(|model| !model.is_empty())
                    && (expected.effort.is_empty() || status["effort"].is_string())
                    && (pending.permission.is_none() || status["permission"].is_string())))
    };
    let deadline = Instant::now()
        + Duration::from_secs(if pending.confirm_native_agy_prompt {
            45
        } else {
            30
        });
    let actual = loop {
        if expected.cli != "codex" {
            if let Some(actual) = live_readback(
                paths,
                pane,
                directory,
                live_pid,
                &expected.cli,
                tmux_command,
                if pending.confirm_native_agy_prompt {
                    LiveReadback::NativeAgyStartup {
                        model: &expected.model,
                        label: pending.native_agy_model_label.as_deref(),
                    }
                } else {
                    LiveReadback::Settings {
                        check_account: pending.strict,
                    }
                },
            ) {
                if !pending.confirm_native_agy_prompt
                    && actual.get("authenticated").and_then(Value::as_bool) == Some(false)
                {
                    return Err(
                        "The Executor CLI is not signed in. Sign in in its terminal, then retry."
                            .into(),
                    );
                }
                if matches(&actual) {
                    break actual;
                }
                if !pending.confirm_native_agy_prompt
                    && actual.get("inputReady").and_then(Value::as_bool) == Some(true)
                {
                    return Err("The Executor did not confirm the selected model, account or settings. Inspect its terminal or choose a verified configuration.".into());
                }
            }
            if Instant::now() >= deadline {
                return Err("The startup reader could not confirm an empty, ready input. Inspect the retained terminal for a login, authorization prompt, or draft, and update the reader if necessary before retrying finish-launch. Model and thinking fields may remain unverified.".into());
            }
            std::thread::sleep(Duration::from_millis(100));
            continue;
        }
        let position = tmux(
            tmux_command,
            &[
                "display-message",
                "-p",
                "-t",
                pane,
                "#{cursor_y} #{cursor_x} #{pane_in_mode}",
            ],
        )?;
        let screen = tmux_command
            .capture_visible(pane, 65_536)
            .map_err(|error| error.to_string())?;
        let after = tmux(
            tmux_command,
            &[
                "display-message",
                "-p",
                "-t",
                pane,
                "#{cursor_y} #{cursor_x} #{pane_in_mode}",
            ],
        )?;
        let cursor = position
            .split_whitespace()
            .next()
            .and_then(|value| value.parse::<usize>().ok());
        let column = position
            .split_whitespace()
            .nth(1)
            .and_then(|value| value.parse::<usize>().ok());
        if position == after && column == Some(2) && position.trim_end().ends_with(" 0") {
            if let Some(cursor) = cursor {
                let mut lines = screen.lines();
                if lines
                    .nth(cursor)
                    .and_then(|line| line.trim_start().strip_prefix('›'))
                    .is_some_and(|text| matches!(text.trim(), "" | "Ask Codex to do anything"))
                {
                    let footer = lines.collect::<Vec<_>>().join("\n");
                    if let Some(actual) =
                        crate::kanban::routing::parse_codex_footer(&footer, models)
                    {
                        if &actual != expected {
                            return Err(format!(
                                "Executor started with {} / {} / {}, expected {} / {} / {}; choose an available profile",
                                actual.model,
                                actual.effort,
                                actual.speed,
                                expected.model,
                                expected.effort,
                                expected.speed
                            ));
                        }
                        break serde_json::to_value(actual).map_err(|error| error.to_string())?;
                    }
                }
            }
        }
        if Instant::now() >= deadline {
            return Err("Could not verify the Executor model before its first instruction. Check the CLI startup and choose an available profile.".into());
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    let verification = if expected.cli == "codex" {
        "live status before first instruction"
    } else {
        "partial status before first instruction; unknown fields are not verified"
    };
    let mut selection = json!({"tier": tier, "reason": reason, "recommended": recommended,
        "source": pending.source, "defaultsRevision": pending.defaults_revision, "scene": pending.scene,
        "selected": expected, "selectedPermission": pending.permission, "actual": actual,
        "overrideReason": (pending.source == crate::kanban::routing::Source::Explicit).then_some("Explicit launch configuration"),
        "verification": verification});
    if pending.confirms_prompt() {
        selection["delivery"] = json!({"state": "unconfirmed"});
    }
    let position = tmux(
        tmux_command,
        &[
            "display-message",
            "-p",
            "-t",
            pane,
            "#{cursor_y} #{cursor_x} #{pane_in_mode}",
        ],
    )?;
    let screen = tmux_command
        .capture_visible(pane, 65_536)
        .map_err(|error| error.to_string())?;
    let after = tmux(
        tmux_command,
        &[
            "display-message",
            "-p",
            "-t",
            pane,
            "#{cursor_y} #{cursor_x} #{pane_in_mode}",
        ],
    )?;
    let mut fields = position.split_whitespace();
    let cursor = fields.next().and_then(|value| value.parse::<usize>().ok());
    let column = fields.next().and_then(|value| value.parse::<usize>().ok());
    let empty = cursor
        .and_then(|row| screen.lines().nth(row))
        .and_then(|line| line.trim_start().strip_prefix('›'))
        .is_some_and(|text| matches!(text.trim(), "" | "Ask Codex to do anything"));
    let ready = if pending.confirm_native_agy_prompt {
        // The native bridge checks the terminal and observed settings while
        // holding the same input lock used by the Web gateway.
        true
    } else if expected.cli == "codex" {
        position == after && column == Some(2) && position.trim_end().ends_with(" 0") && empty
    } else {
        position == after
            && live_readback(
                paths,
                pane,
                directory,
                live_pid,
                &expected.cli,
                tmux_command,
                LiveReadback::Settings {
                    check_account: pending.strict,
                },
            )
            .is_some_and(|status| status == actual && matches(&status))
    };
    if !ready {
        return Err(
            "The Executor composer changed before task delivery; clear the draft and retry".into(),
        );
    }
    let live_pid = tmux(
        tmux_command,
        &["display-message", "-p", "-t", pane, "#{pane_pid}"],
    )?
    .parse::<u32>()
    .map_err(|_| "Could not identify the Executor process")?;
    if !matches_launch_process(&pending, live_pid) {
        return Err("The Executor process changed before task delivery".into());
    }
    let receipt = std::path::Path::new(directory).join("launch-receipt.json");
    crate::state_file::update::<Value, _>(&receipt, |value| {
        *value = selection.clone();
        Ok(())
    })?;
    tmux(
        tmux_command,
        &[
            "set-option",
            "-p",
            "-t",
            pane,
            "@workbench_launch_receipt",
            &selection.to_string(),
        ],
    )?;
    crate::state_file::update::<Option<PendingLaunch>, _>(&pending_path, |value| {
        let pending = value.as_mut().ok_or("The pending launch is unavailable")?;
        pending.phase = "delivering".into();
        Ok(())
    })?;
    if pending.confirm_native_agy_prompt {
        // A timeout can happen after the native terminal received the input. Once
        // attempted, only the verified provider history may complete this delivery.
        let startup = json!({"providerId": actual["providerId"], "label": actual["label"],
            "effort": actual["effort"], "permission": pending.permission});
        let delivery = native_agy_input(directory_path, &pending).and_then(|input| {
            input.request(
                paths,
                tmux_command,
                "nativeAgyDeliver",
                Some(&pending.prompt),
                Some(&startup),
            )
        });
        if delivery.is_some_and(|value| value["notWritten"] == true) {
            crate::state_file::update::<Option<PendingLaunch>, _>(&pending_path, |value| {
                let pending = value.as_mut().ok_or("The pending launch is unavailable")?;
                pending.phase = "waiting".into();
                Ok(())
            })?;
            return Err("Antigravity did not accept the first message. Check its terminal and retry finish-launch.".into());
        }
        return confirm_launched_task(
            paths,
            tmux_command,
            directory_path,
            &pending,
            Duration::from_secs(12),
        );
    }
    if expected.cli == "antigravity" {
        // The ACP terminal is line-oriented; a tmux paste can split a
        // multi-line Workbench envelope. Its local session control accepts the
        // entire message in one request and rejects drafts or active turns.
        deliver_live_acp(paths, directory, live_pid, prompt)?;
        return crate::state_file::update::<Option<PendingLaunch>, _>(&pending_path, |value| {
            let pending = value.as_mut().ok_or("The pending launch is unavailable")?;
            pending.phase = "complete".into();
            pending.prompt.clear();
            Ok(())
        }).map_err(|error| format!("Task delivery may have been accepted in {pane}; inspect the Executor before retrying: {error}"));
    }
    let file = std::path::Path::new(directory).join(format!(".launch-{}", Uuid::new_v4()));
    let mut output = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&file)
        .map_err(|error| error.to_string())?;
    output
        .write_all(prompt.as_bytes())
        .map_err(|error| error.to_string())?;
    let name = format!("workbench-launch-{}", Uuid::new_v4());
    let path = file.to_str().ok_or("invalid launch message path")?;
    let loaded = tmux(tmux_command, &["load-buffer", "-b", &name, path]);
    let _ = fs::remove_file(&file);
    loaded?;
    let pasted = tmux(
        tmux_command,
        &["paste-buffer", "-r", "-p", "-d", "-b", &name, "-t", pane],
    );
    if pasted.is_err() {
        let _ = tmux(tmux_command, &["delete-buffer", "-b", &name]);
    }
    pasted?;
    tmux(tmux_command, &["send-keys", "-t", pane, "Enter"]).map_err(|error| {
        format!("Task delivery may have been accepted in {pane}; inspect the Executor before retrying: {error}")
    })?;
    if pending.confirm_traex_prompt {
        return confirm_launched_task(
            paths,
            tmux_command,
            directory_path,
            &pending,
            Duration::from_secs(12),
        );
    }
    crate::state_file::update::<Option<PendingLaunch>, _>(&pending_path, |value| {
        let pending = value.as_mut().ok_or("The pending launch is unavailable")?;
        pending.phase = "complete".into();
        pending.prompt.clear();
        Ok(())
    }).map_err(|error| format!("Task delivery may have been accepted in {pane}; inspect the Executor before retrying: {error}"))?;
    Ok(())
}

fn finish_legacy_record(
    tmux_command: &Tmux,
    directory: &std::path::Path,
    pane: &str,
    pid: u32,
) -> Result<(), String> {
    let file = directory.join("legacy-launch.json");
    if !file.exists() {
        return Ok(());
    }
    let started = launch_process_started_at(pid)
        .ok_or("The Executor process identity is unavailable; inspect it before retrying")?;
    let name = crate::state_file::update::<Option<LegacyLaunch>, _>(&file, |value| {
        let state = value
            .as_mut()
            .ok_or("The legacy launch record is unavailable")?;
        if state.pane != pane {
            return Err("The legacy launch record changed".into());
        }
        state.phase = "complete".into();
        state.error = None;
        state.agent_pid = Some(pid);
        state.agent_started_at = Some(started);
        state.finished_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .ok()
            .map(|value| value.as_secs());
        Ok(state.name.clone())
    })?;
    let _ = clear_legacy_guidance(tmux_command, &file);
    let current = tmux(
        tmux_command,
        &["display-message", "-p", "-t", pane, "#{window_name}"],
    );
    if current.as_deref() == Ok(format!("finish-launch {pane} · {name}").as_str())
        || current.as_deref() == Ok(format!("inspect {pane} · {name}").as_str())
        || current.as_deref() == Ok(format!("Sessions: Recovery {pane} · {name}").as_str())
    {
        let _ = tmux(tmux_command, &["rename-window", "-t", pane, &name]);
    }
    let _ = tmux(
        tmux_command,
        &[
            "set-option",
            "-pu",
            "-t",
            pane,
            "@workbench_direction_launch_error",
        ],
    );
    Ok(())
}

pub fn finish_launch(paths: &Paths, server: &ServerIdentity, pane: &str) -> Result<(), String> {
    if !id(pane, '%') {
        return Err("Choose an Executor pane".into());
    }
    let tmux_command = Tmux::new(server.clone());
    let directory = tmux(
        &tmux_command,
        &["show-options", "-pqv", "-t", pane, LAUNCH_DIR],
    )?;
    let root = paths
        .state_dir
        .join("directions")
        .canonicalize()
        .map_err(|error| error.to_string())?;
    let path = std::path::Path::new(&directory)
        .canonicalize()
        .map_err(|error| error.to_string())?;
    if !path.starts_with(root) {
        return Err("The pending Executor launch is unavailable".into());
    }
    let pending: Option<PendingLaunch> =
        crate::state_file::read(&path.join("pending-launch.json"))?;
    let pending = pending.ok_or("The pending Executor launch is unavailable")?;
    let live_pid = tmux(
        &tmux_command,
        &["display-message", "-p", "-t", pane, "#{pane_pid}"],
    )?
    .parse::<u32>()
    .map_err(|_| "Could not identify the Executor process")?;
    if pending.pane != pane || !matches_launch_process(&pending, live_pid) {
        return Err("The pending Executor launch changed".into());
    }
    if pending.phase == "complete" {
        finish_legacy_record(&tmux_command, &path, pane, live_pid)?;
        tmux(
            &tmux_command,
            &["set-option", "-p", "-t", pane, LAUNCH_STATE, "complete"],
        )?;
        return Ok(());
    }
    if pending.phase != "waiting" && !(pending.confirms_prompt() && pending.phase == "delivering") {
        return Err(
            "Task delivery may have been accepted; inspect the Executor before retrying".into(),
        );
    }
    let models = if pending.selected.cli == "codex" {
        crate::kanban::routing::codex_models()?
    } else {
        Vec::new()
    };
    verify_and_deliver_launch(
        paths,
        &tmux_command,
        pane,
        &directory,
        &pending.prompt,
        pending.tier,
        &pending.reason,
        &pending.recommended,
        &pending.selected,
        &models,
    )?;
    finish_legacy_record(&tmux_command, &path, pane, live_pid)?;
    tmux(
        &tmux_command,
        &["set-option", "-p", "-t", pane, LAUNCH_STATE, "complete"],
    ).map_err(|error| format!("Task delivery may have been accepted in {pane}; retry finish-launch to restore its status: {error}"))?;
    Ok(())
}

pub fn launch_receipt(server: &ServerIdentity, pane: &str) -> Option<Value> {
    let value = tmux(
        &Tmux::new(server.clone()),
        &[
            "show-options",
            "-pqv",
            "-t",
            pane,
            "@workbench_launch_receipt",
        ],
    )
    .ok()?;
    serde_json::from_str(&value).ok()
}

pub(crate) fn member_title(name: &str) -> Result<&str, String> {
    let name = name.trim();
    if name.is_empty()
        || name.chars().count() > 64
        || name.starts_with('-')
        || name.chars().any(|ch| ch.is_control() || ch == ';')
        || name.contains("#{")
        || name.contains("#[")
    {
        return Err(
            "enter a window title of up to 64 characters without controls or tmux formats".into(),
        );
    }
    Ok(name)
}

fn start_window(
    tmux_command: &Tmux,
    session: &str,
    title: &str,
    directory: &str,
    command: &str,
) -> Result<String, String> {
    let mut args = vec![
        "new-window",
        "-d",
        "-P",
        "-F",
        "#{session_id}\t#{pane_id}",
        "-t",
        session,
        "-n",
        title,
        "-c",
        directory,
    ];
    let environment = launch_environment();
    for assignment in &environment {
        args.extend(["-e", assignment]);
    }
    args.push(command);
    let created = tmux(tmux_command, &args)?;
    let (actual_session, pane) = created
        .split_once('\t')
        .ok_or("tmux did not return the new direction window")?;
    if actual_session != session || !id(pane, '%') {
        return Err("tmux did not return a pane in the requested direction".into());
    }
    Ok(pane.into())
}

fn launch_environment() -> Vec<String> {
    [
        "PATH",
        "HOME",
        "CODEX_HOME",
        "CODEX_SQLITE_HOME",
        "CLAUDE_CONFIG_DIR",
        "TRAE_HOME",
        "TRAECLI_HOME",
        "PI_CODING_AGENT_DIR",
        "XDG_CONFIG_HOME",
        "XDG_STATE_HOME",
        "XDG_DATA_HOME",
        "XDG_CACHE_HOME",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
    ]
    .into_iter()
    .filter_map(|key| {
        std::env::var(key)
            .ok()
            .map(|value| format!("{key}={value}"))
    })
    .collect()
}

fn snapshot(paths: &Paths, server: &ServerIdentity) -> Result<Snapshot, String> {
    let reply = crate::ipc::call(
        &paths.socket_for_server(&server.key),
        &crate::ipc::Request::new("snapshot.get", Value::Null),
        Duration::from_secs(2),
    )
    .map_err(|error| error.to_string())?;
    serde_json::from_value(reply).map_err(|error| error.to_string())
}

pub fn calling_session(server: &ServerIdentity) -> Result<String, String> {
    let pane =
        std::env::var("TMUX_PANE").map_err(|_| "run from a tmux pane or specify --session")?;
    if !id(&pane, '%') {
        return Err("invalid calling pane".into());
    }
    Ok(crate::task_placement::target(server, &pane)?.session_id)
}

enum Caller {
    Local(DirectionCaller),
    Host(ObservedCaller),
}

const NO_LIVE_CALLER_PANE: &str = "the calling agent has no verified live pane";
const UNVERIFIED_CALLER_THREAD: &str = "Workbench has not verified the calling Agent's session. Finish CLI login or open its terminal and retry.";
const CALLER_CHANGED: &str = "the calling Agent changed; retry after Workbench refreshes";

#[derive(Serialize, Deserialize)]
pub(crate) struct ObservedCaller {
    instance: String,
    thread: Option<Uuid>,
}

pub(crate) fn observe_peer(
    paths: &Paths,
    snapshot: &Snapshot,
    pid: u32,
) -> Result<Option<ObservedCaller>, String> {
    let Some(source) = process::direction_caller_from(pid)? else {
        return Ok(None);
    };
    let agent = resolve_local_agent(snapshot, &source)?;
    let thread = Session::verify(paths, agent)
        .filter(|session| Session::by_thread(paths, snapshot, session.thread).is_some())
        .map(|session| session.thread);
    Ok(Some(ObservedCaller {
        instance: agent.instance_id.clone(),
        thread,
    }))
}

fn direction_caller(
    paths: &Paths,
    server: Option<&ServerIdentity>,
) -> Result<Option<Caller>, String> {
    // Trae and other sandboxes can give tools a private PID namespace. When
    // the socket is permitted, the daemon checks the kernel-authenticated
    // peer and its host snapshot without trusting identities from the tool.
    if let Some(value) = caller_rpc(paths, server, "direction.caller", Value::Null)? {
        let observed: Option<ObservedCaller> =
            serde_json::from_value(value).map_err(|error| error.to_string())?;
        return Ok(observed.map(Caller::Host));
    }
    process::direction_caller()
        .map(|value| value.map(Caller::Local))
        .map_err(str::to_owned)
}

pub(crate) fn caller_rpc(
    paths: &Paths,
    server: Option<&ServerIdentity>,
    method: &str,
    params: Value,
) -> Result<Option<Value>, String> {
    if !cfg!(any(target_os = "linux", target_os = "android")) {
        return Ok(None);
    }
    let Some(server) = server else {
        return Ok(None);
    };
    let result = crate::ipc::call(
        &paths.socket_for_server(&server.key),
        &crate::ipc::Request::new(method, params),
        // Running an existing command on the host can include a paired node
        // dispatch, which has its own bounded deadline.
        Duration::from_secs(if matches!(method, "kanban.run" | "kanban.recover-show") {
            38
        } else {
            3
        }),
    );
    match result {
        Ok(value) => Ok(Some(value)),
        Err(crate::ipc::ClientError::Remote { message, .. })
            if message == format!("unknown method: {method}") => Ok(None),
        Err(crate::ipc::ClientError::Connect { source, .. })
            if source.kind() == std::io::ErrorKind::PermissionDenied =>
        {
            Err("The CLI tool cannot reach the Workbench socket under its current permissions. Allow local socket access for this Workbench command and retry.".into())
        }
        Err(crate::ipc::ClientError::Connect { source, .. }) if matches!(
            source.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
        ) => Ok(None),
        Err(crate::ipc::ClientError::Remote { message, .. }) => Err(message),
        Err(error) => Err(error.to_string()),
    }
}

pub fn status_session(paths: &Paths, server: &ServerIdentity) -> Result<String, String> {
    if let Some(source) = direction_caller(paths, Some(server))? {
        let snapshot = snapshot(paths, server)?;
        return Ok(resolve_agent(&snapshot, &source)?.target.session_id.clone());
    }
    calling_session(server)
}

fn live(agent: &AgentSnapshot) -> bool {
    !agent.exited && !agent.stale
}

fn interactive(agent: &AgentSnapshot) -> bool {
    agent.process.as_ref().is_some_and(|fingerprint| {
        process::accepts_workflow_commands(&AgentProcess {
            kind: agent.kind,
            fingerprint: fingerprint.clone(),
            resume_session_id: None,
        })
    })
}

fn resolve_local_agent<'a>(
    snapshot: &'a Snapshot,
    source: &DirectionCaller,
) -> Result<&'a AgentSnapshot, String> {
    find_local_agent(snapshot, source)?.ok_or_else(|| NO_LIVE_CALLER_PANE.into())
}

fn find_local_agent<'a>(
    snapshot: &'a Snapshot,
    source: &DirectionCaller,
) -> Result<Option<&'a AgentSnapshot>, String> {
    let mut matches =
        snapshot
            .agents
            .iter()
            .filter(|agent| live(agent))
            .filter(|agent| match source {
                DirectionCaller::Agent {
                    kind,
                    fingerprint,
                    kernel_start,
                } => {
                    agent.kind == *kind
                        && agent.process.as_ref() == Some(fingerprint)
                        && kernel_start.is_none_or(|start| {
                            process::read_proc_start_ticks(sysinfo::Pid::from_u32(fingerprint.pid))
                                == Some(start)
                        })
                }
                DirectionCaller::CodexTool(thread) => {
                    agent.kind == AgentKind::Codex
                        && agent.verified_session_id.as_deref() == Some(thread)
                }
            });
    let Some(caller) = matches.next() else {
        return Ok(None);
    };
    if matches.next().is_some() || !interactive(caller) {
        return Err("could not verify the calling agent".into());
    }
    Ok(Some(caller))
}

fn resolve_agent<'a>(snapshot: &'a Snapshot, source: &Caller) -> Result<&'a AgentSnapshot, String> {
    match source {
        Caller::Local(source) => resolve_local_agent(snapshot, source),
        Caller::Host(source) => snapshot
            .agents
            .iter()
            .find(|agent| live(agent) && agent.instance_id == source.instance && interactive(agent))
            .ok_or_else(|| CALLER_CHANGED.into()),
    }
}

fn caller_thread(
    paths: &Paths,
    snapshot: &Snapshot,
    caller: &AgentSnapshot,
    source: &Caller,
) -> Option<Uuid> {
    match source {
        Caller::Host(observed) => observed.thread.filter(|thread| {
            Session::by_thread(paths, snapshot, *thread)
                .is_some_and(|session| session.agent.instance_id == caller.instance_id)
        }),
        Caller::Local(_) => Session::verify(paths, caller)
            .filter(|session| Session::by_thread(paths, snapshot, session.thread).is_some())
            .map(|session| session.thread),
    }
}

fn verified_caller(
    paths: &Paths,
    server: &ServerIdentity,
    source: Caller,
) -> Result<VerifiedCaller, String> {
    verified_caller_in_snapshot(paths, server, source, snapshot(paths, server)?)
}

fn verified_caller_in_snapshot(
    paths: &Paths,
    server: &ServerIdentity,
    source: Caller,
    snapshot: Snapshot,
) -> Result<VerifiedCaller, String> {
    verify_snapshot_caller(paths, server, source, snapshot, false)
}

// Only the board accepts verified peers outside legacy direction layouts.
// Other workflows still require their original layout and ownership checks.
fn verify_snapshot_caller(
    paths: &Paths,
    server: &ServerIdentity,
    source: Caller,
    snapshot: Snapshot,
    allow_peer: bool,
) -> Result<VerifiedCaller, String> {
    let caller = resolve_agent(&snapshot, &source)?;
    let session = &caller.target.session_id;
    let tmux_command = Tmux::new(server.clone());
    let (_, direction) = session_info(&tmux_command, session)?;
    if !allow_peer && Uuid::parse_str(&direction).is_err() {
        return Err("the calling agent is not in a managed direction".into());
    }
    let panes = panes(&tmux_command, session)?;
    if !allow_peer
        && panes
            .iter()
            .filter(|pane| !pane.dead && pane.is_expert())
            .nth(1)
            .is_some()
    {
        return Err("the direction has multiple live owners".into());
    }
    let pane = panes
        .iter()
        .find(|pane| {
            !pane.dead
                && (allow_peer || pane.direction == direction)
                && pane.pane == caller.target.pane_id
                && pane.window == caller.target.window_id
        })
        .ok_or("the calling agent no longer owns its pane")?;
    let identity = Identity {
        direction,
        session: session.clone(),
        pane: pane.pane.clone(),
        role: pane.role(),
        owner: pane.owner(&panes).map(str::to_owned),
        socket: server.socket_path.to_str().map(str::to_owned),
    };
    let title = caller.direction_manual_title.as_ref().unwrap_or_else(|| {
        if caller.label.trim().is_empty() {
            &caller.target.window_name
        } else {
            &caller.label
        }
    });
    let thread = caller_thread(paths, &snapshot, caller, &source);
    Ok(VerifiedCaller {
        identity,
        title: title.clone(),
        instance: caller.instance_id.clone(),
        thread,
        panes,
        snapshot,
    })
}

fn require_caller(paths: &Paths, server: &ServerIdentity) -> Result<VerifiedCaller, String> {
    let source = direction_caller(paths, Some(server))?.ok_or("run from a Workbench agent pane")?;
    verified_caller(paths, server, source)
}

pub fn identity(paths: &Paths, server: &ServerIdentity) -> Result<Identity, String> {
    Ok(require_caller(paths, server)?.identity)
}

fn require_peer(paths: &Paths, server: &ServerIdentity) -> Result<VerifiedCaller, String> {
    let source = direction_caller(paths, Some(server))?.ok_or("run from a Workbench Agent pane")?;
    let caller = verify_snapshot_caller(paths, server, source, snapshot(paths, server)?, true)?;
    caller.thread.ok_or(UNVERIFIED_CALLER_THREAD)?;
    Ok(caller)
}

pub fn task_context(paths: &Paths, server: &ServerIdentity, task: u64) -> Result<Value, String> {
    let caller = require_peer(paths, server)?;
    let actor = kanban_actor_for_caller(server, &caller)?;
    let role = "agent";
    let state = crate::kanban::task_member_state(paths, server, task, actor.clone())?;
    let agent = caller
        .snapshot
        .agents
        .iter()
        .find(|agent| live(agent) && agent.instance_id == caller.instance)
        .ok_or("the calling Agent changed; retry from the original session")?;
    Ok(json!({
        "version": 1,
        "task": task,
        "direction": actor.direction,
        "thread": actor.thread,
        "role": role,
        "cli": agent.kind,
        "state": state,
    }))
}

// A shared Codex backend may strip TMUX from its tool environment.
// Discover only the server. The normal RPC still authenticates its peer.
pub(crate) fn detached_board_server(paths: &Paths) -> Option<ServerIdentity> {
    let source = process::direction_caller().ok()??;
    if !matches!(source, DirectionCaller::CodexTool(_)) {
        return None;
    }
    let mut matched = None;
    for path in paths.daemon_sockets() {
        let value = crate::ipc::call(
            &path,
            &crate::ipc::Request::new("snapshot.get", Value::Null),
            Duration::from_millis(750),
        )
        .ok()?;
        let current: Snapshot = serde_json::from_value(value).ok()?;
        if find_local_agent(&current, &source).ok()?.is_some() {
            let server = ServerIdentity::from_socket(current.server.into()).ok()?;
            if matched.is_some() || path != paths.socket_for_server(&server.key) {
                return None;
            }
            matched = Some(server);
        }
    }
    matched
}

pub(crate) fn kanban_actor(
    paths: &Paths,
    server: Option<&ServerIdentity>,
) -> Result<crate::kanban::Actor, String> {
    kanban_actor_for(paths, server, direction_caller(paths, server)?)
}

pub(crate) fn kanban_peer_actor(
    paths: &Paths,
    server: &ServerIdentity,
    peer: u32,
) -> Result<crate::kanban::Actor, String> {
    let source = process::direction_caller_from(peer)?.map(Caller::Local);
    kanban_actor_for(paths, Some(server), source)
}

pub(crate) fn can_retry_task_read(error: &str) -> bool {
    matches!(error, NO_LIVE_CALLER_PANE | UNVERIFIED_CALLER_THREAD)
}

/// Let an already recognized process wait briefly for its first verified
/// snapshot. A caller supplies neither the pane nor the session identity.
pub(crate) fn recover_executor_task_reader(
    paths: &Paths,
    server: &ServerIdentity,
    peer: u32,
) -> Result<crate::kanban::Actor, String> {
    use crate::kanban::ActorRole;
    let pid = sysinfo::Pid::from_u32(peer);
    let started = process::read_proc_start_ticks(pid).ok_or(CALLER_CHANGED)?;
    let source =
        process::direction_caller_from(peer)?.ok_or("run from a verified Workbench agent pane")?;
    let same_caller = || -> Result<(), String> {
        if process::read_proc_start_ticks(pid) == Some(started)
            && process::direction_caller_from(peer)?.as_ref() == Some(&source)
        {
            Ok(())
        } else {
            Err(CALLER_CHANGED.into())
        }
    };
    let mut waiting_pane = None;
    for delay in [0, 120, 240] {
        if delay != 0 {
            crate::compat::sleep(Duration::from_millis(delay));
            same_caller()?;
        }
        let current = snapshot(paths, server)?;
        let Some(agent) = find_local_agent(&current, &source)? else {
            if waiting_pane.is_some() {
                return Err(CALLER_CHANGED.into());
            }
            continue;
        };
        let claimed_thread = workflow_thread(paths, agent);
        let caller =
            verify_snapshot_caller(paths, server, Caller::Local(source.clone()), current, true)?;
        let pane = (
            caller.instance.clone(),
            caller.identity.direction.clone(),
            caller.identity.session.clone(),
            caller.identity.pane.clone(),
            caller.identity.role,
        );
        if waiting_pane
            .as_ref()
            .is_some_and(|waiting| waiting != &pane)
        {
            return Err(CALLER_CHANGED.into());
        }
        if caller.thread.is_none() && claimed_thread.is_none() {
            waiting_pane = Some(pane);
            continue;
        }
        let actor = kanban_actor_for_caller(server, &caller)?;
        if actor.role != ActorRole::Agent {
            return Err("task read recovery requires a verified Agent".into());
        }
        let latest = verify_snapshot_caller(
            paths,
            server,
            Caller::Local(source.clone()),
            snapshot(paths, server)?,
            true,
        )?;
        same_caller()?;
        if latest.instance != caller.instance
            || latest.identity != caller.identity
            || latest.thread != actor.thread
        {
            return Err(CALLER_CHANGED.into());
        }
        return Ok(actor);
    }
    Err(if waiting_pane.is_some() {
        UNVERIFIED_CALLER_THREAD.into()
    } else {
        NO_LIVE_CALLER_PANE.into()
    })
}

fn kanban_actor_for(
    paths: &Paths,
    server: Option<&ServerIdentity>,
    source: Option<Caller>,
) -> Result<crate::kanban::Actor, String> {
    use crate::kanban::Actor;
    let Some(source) = source else {
        return Ok(Actor::observer());
    };
    let server = server.ok_or("the calling agent has no Workbench tmux server")?;
    let caller = verify_snapshot_caller(paths, server, source, snapshot(paths, server)?, true)?;
    kanban_actor_for_caller(server, &caller)
}

fn kanban_actor_for_caller(
    _server: &ServerIdentity,
    caller: &VerifiedCaller,
) -> Result<crate::kanban::Actor, String> {
    use crate::kanban::{Actor, ActorRole};
    let identity = &caller.identity;
    let role = ActorRole::Agent;
    Ok(Actor {
        role,
        direction: Uuid::parse_str(&identity.direction).ok(),
        thread: Some(caller.thread.ok_or(UNVERIFIED_CALLER_THREAD)?),
        title: caller.title.clone(),
        node: None,
    })
}

pub(crate) fn kanban_directions(
    server: &ServerIdentity,
) -> Result<Vec<crate::kanban::Owner>, String> {
    use crate::kanban::Owner;
    let tmux_command = Tmux::new(server.clone());
    let rows = tmux(
        &tmux_command,
        &[
            "list-sessions",
            "-F",
            "#{session_id}\u{1f}#{@workbench_direction}",
        ],
    )?;
    let mut owners = Vec::new();
    for (session, raw) in rows.lines().filter_map(|line| line.split_once('\u{1f}')) {
        let Ok(direction) = Uuid::parse_str(raw) else {
            continue;
        };
        let (name, current) = session_info(&tmux_command, session)?;
        if current == raw && owner_target(server, session).is_ok() {
            owners.push(Owner {
                direction,
                name,
                session: session.into(),
                node: None,
            });
        }
    }
    owners.sort_by(|left, right| left.name.cmp(&right.name));
    Ok(owners)
}

pub(crate) fn ready_kanban_directions(
    paths: &Paths,
    server: &ServerIdentity,
) -> Result<Vec<crate::kanban::Owner>, String> {
    Ok(kanban_directions(server)?
        .into_iter()
        .filter(|owner| kanban_owner_thread(paths, server, owner.direction).is_ok())
        .collect())
}

fn matches_board_target(raw: &str, expected: Option<Uuid>) -> bool {
    if raw.is_empty() {
        return expected.is_none();
    }
    Uuid::parse_str(raw).is_ok_and(|actual| expected.is_none_or(|id| actual == id))
}

pub(crate) fn verified_kanban_executor(
    paths: &Paths,
    server: &ServerIdentity,
    direction: Option<Uuid>,
    target: &str,
) -> Result<crate::kanban::Executor, String> {
    use crate::kanban::Executor;
    let at = crate::task_placement::target(server, target)?;
    let tmux_command = Tmux::new(server.clone());
    let role = panes(&tmux_command, &at.session_id)?
        .into_iter()
        .find(|role| {
            !role.dead
                && role.pane == at.pane_id
                && role.window == at.window_id
                && matches_board_target(&role.direction, direction)
                && !role.is_team_pane()
        })
        .ok_or("choose a live independent Agent matching the requested destination")?;
    require_finished_launch(&tmux_command, &role.pane)?;
    let snapshot = snapshot(paths, server)?;
    let session = Session::by_pane(paths, &snapshot, &role)
        .ok_or("Workbench has not verified this Executor's session. Finish CLI login or open its terminal and retry.")?;
    session.require_delivery()?;
    if Session::by_thread(paths, &snapshot, session.thread).is_none() {
        return Err("the Executor session is present in more than one pane".into());
    }
    continuation::remember(paths, server, &role, &session);
    Ok(Executor {
        thread: session.thread,
        title: session
            .agent
            .direction_manual_title
            .clone()
            .unwrap_or_else(|| session.agent.label.clone()),
        direction: Uuid::parse_str(&role.direction).ok(),
        node: None,
    })
}

pub(crate) fn kanban_executors(
    paths: &Paths,
    server: &ServerIdentity,
) -> Result<Vec<Value>, String> {
    let snapshot = snapshot(paths, server)?;
    let mut executors = Vec::new();
    for agent in snapshot
        .agents
        .iter()
        .filter(|agent| live(agent) && !agent.needs_hook_review())
    {
        let pane = &agent.target.pane_id;
        if let Ok(executor) = verified_kanban_executor(paths, server, None, pane) {
            executors.push(json!({
                "pane": pane, "thread": executor.thread, "title": executor.title, "direction": executor.direction, "provider": agent.kind,
            }));
        }
    }
    Ok(executors)
}

fn dispatch_idle(agent: &crate::model::AgentSnapshot) -> bool {
    live(agent)
        && !agent.needs_hook_review()
        && agent.base_state == crate::model::BaseState::Idle
        && matches!(
            agent.display_state,
            crate::model::DisplayState::Idle | crate::model::DisplayState::Done
        )
}

pub(crate) fn executor_member_role(
    server: &ServerIdentity,
    pane: &str,
) -> Result<executor_defaults::MemberRole, String> {
    let target = crate::task_placement::target(server, pane)?;
    let role = panes(&Tmux::new(server.clone()), &target.session_id)?
        .into_iter()
        .find(|role| !role.dead && role.pane == target.pane_id && role.window == target.window_id)
        .ok_or("The Executor changed while verifying its role.")?;
    Ok(if role.role() == Role::SubdirectionOwner {
        executor_defaults::MemberRole::Subdirection
    } else {
        executor_defaults::MemberRole::Executor
    })
}

pub(crate) fn verified_dispatch_agent(
    paths: &Paths,
    server: &ServerIdentity,
    pane: &str,
    thread: Uuid,
) -> Result<crate::model::AgentSnapshot, String> {
    let current = snapshot(paths, server)?;
    let session = Session::by_thread(paths, &current, thread)
        .filter(|session| session.agent.target.pane_id == pane)
        .ok_or("The Executor changed while verifying its CLI.")?;
    session.require_delivery()?;
    Ok(session.agent.clone())
}

pub(crate) fn dispatch_agent_login(agent: &crate::model::AgentSnapshot) -> bool {
    let Some(fingerprint) = agent.process.clone() else {
        return false;
    };
    let environment = process::agent_environment(
        &AgentProcess {
            kind: agent.kind,
            fingerprint,
            resume_session_id: None,
        },
        QUEUE_ENVIRONMENT,
    );
    environment.is_some_and(|env| launch_login_status(queue_command("codex", &env), false))
}

pub(crate) fn provider_dispatch_profile(
    paths: &Paths,
    server: &ServerIdentity,
    agent: &crate::model::AgentSnapshot,
    expected_thread: Uuid,
) -> (&'static str, Option<crate::kanban::routing::Profile>, bool) {
    let cli = match agent.kind {
        AgentKind::Trae => "traex",
        AgentKind::Claude => "claude",
        AgentKind::Opencode => "opencode",
        AgentKind::Antigravity => "antigravity",
        AgentKind::Dsh => "dsh",
        AgentKind::Pi => "pi",
        _ => "unsupported",
    };
    let ready = dispatch_idle(agent);
    let actual = (|| {
        if !matches!(cli, "traex" | "claude" | "antigravity") || !staged_profile(cli) {
            return None;
        }
        let pid = agent.process.as_ref()?.pid;
        let pane = &agent.target.pane_id;
        let tmux_command = Tmux::new(server.clone());
        let cwd = tmux(
            &tmux_command,
            &["display-message", "-p", "-t", pane, "#{pane_current_path}"],
        )
        .ok()?;
        let session = if cli == "antigravity" {
            let session = Session::verify(paths, agent)?;
            if session.thread != expected_thread {
                return None;
            }
            Some(session)
        } else {
            None
        };
        let mut status = live_readback(
            paths,
            pane,
            &cwd,
            pid,
            cli,
            &tmux_command,
            if cli == "antigravity" {
                LiveReadback::Switch
            } else {
                LiveReadback::Settings {
                    check_account: true,
                }
            },
        )?;
        if status["authenticated"] != true {
            return None;
        }
        if let Some(session) = session {
            let ready_status = if session.native_antigravity.is_some() {
                None
            } else {
                Some(session.local_status().ok()?)
            };
            let latest = verified_dispatch_agent(paths, server, pane, expected_thread).ok()?;
            if latest.instance_id != agent.instance_id
                || latest.target != agent.target
                || latest.process.as_ref()?.checkpoint_key()
                    != agent.process.as_ref()?.checkpoint_key()
                || !live(&latest)
                || latest.needs_hook_review()
            {
                return None;
            }
            if let Some(live) = ready_status {
                status["inputReady"] = live["inputReady"].clone();
                status["model"] = live["model"].clone();
                status["effort"] = live["effort"].clone();
            } else if status["thread"] != session.native_id {
                return None;
            }
        }
        // This is readback only. Delivery still checks drafts and CLI readiness.
        let model = status["model"].as_str().filter(|model| !model.is_empty())?;
        Some(crate::kanban::routing::Profile {
            cli: cli.into(),
            model: model.into(),
            effort: status["effort"].as_str().unwrap_or_default().into(),
            speed: String::new(),
        })
    })();
    (cli, actual, ready)
}

pub(crate) fn matches_dispatch_profile(
    actual: &crate::kanban::routing::Profile,
    selected: &crate::kanban::routing::Profile,
) -> bool {
    if actual.cli != selected.cli || actual.model.is_empty() {
        return false;
    }
    if actual.cli == "codex" {
        return actual == selected;
    }
    selected.speed.is_empty()
        && live_readback_matches(
            &json!({
                "model": actual.model, "effort": actual.effort, "inputReady": true, "authenticated": true,
            }),
            selected,
            None,
        )
}

pub(crate) fn dispatch_executor_screen(
    paths: &Paths,
    server: &ServerIdentity,
    direction: Option<Uuid>,
    pane: &str,
) -> Result<(crate::kanban::Executor, bool, String), String> {
    let executor = verified_kanban_executor(paths, server, direction, pane)?;
    let thread = executor.thread.to_string();
    let snapshot = snapshot(paths, server)?;
    let idle = snapshot.agents.iter().any(|agent| {
        agent.target.pane_id == pane
            && agent.hook_session_id.as_deref() == Some(&thread)
            && dispatch_idle(agent)
    });
    let tmux_command = Tmux::new(server.clone());
    let format = "#{cursor_y} #{pane_in_mode}";
    let read_position = || {
        tmux(
            &tmux_command,
            &["display-message", "-p", "-t", pane, format],
        )
    };
    let before = read_position()?;
    let screen = tmux_command
        .capture_visible(pane, 65_536)
        .map_err(|error| error.to_string())?;
    let after = read_position()?;
    let cursor = before
        .split_whitespace()
        .next()
        .and_then(|line| line.parse::<usize>().ok());
    let Some(cursor) = cursor.filter(|_| before == after && before.trim_end().ends_with(" 0"))
    else {
        return Ok((executor, false, String::new()));
    };
    let mut lines = screen.lines();
    let composer = lines
        .nth(cursor)
        .is_some_and(|line| line.trim_start().starts_with('›'));
    let footer = lines.collect::<Vec<_>>().join("\n");
    Ok((executor, idle && composer, footer))
}

pub(crate) fn verify_dispatch_release(
    paths: &Paths,
    server: &ServerIdentity,
    thread: Uuid,
) -> Result<(), String> {
    let thread_id = thread.to_string();
    let snapshot = snapshot(paths, server)?;
    let mut agents = snapshot.agents.iter().filter(|agent| {
        agent.kind == AgentKind::Codex && agent.hook_session_id.as_deref() == Some(&thread_id)
    });
    let idle_error =
        "the current Executor must be live and idle to verify its queue before reassignment";
    let agent = agents
        .next()
        .filter(|agent| dispatch_idle(agent) && agents.next().is_none())
        .ok_or(idle_error)?;
    let socket = agent
        .process
        .as_ref()
        .and_then(process::live_codex_control_socket)
        .ok_or("could not identify the current Executor's live Codex queue")?;
    crate::kanban::routing::require_empty_codex_queue(&socket, thread)?;
    if let Ok((executor, true, _)) =
        dispatch_executor_screen(paths, server, None, &agent.target.pane_id)
        && executor.thread == thread
    {
        return Ok(());
    }
    Err(idle_error.into())
}

pub(crate) fn kanban_owner_thread(
    paths: &Paths,
    server: &ServerIdentity,
    direction: Uuid,
) -> Result<Uuid, String> {
    let mut matches = kanban_directions(server)?
        .into_iter()
        .filter(|owner| owner.direction == direction);
    let owner = matches
        .next()
        .filter(|_| matches.next().is_none())
        .ok_or("the direction owner is unavailable")?;
    let target = owner_target(server, &owner.session)?;
    let tmux_command = Tmux::new(server.clone());
    let role = panes(&tmux_command, &target.session_id)?
        .into_iter()
        .find(|role| {
            role.is_expert() && role.pane == target.pane_id && role.window == target.window_id
        })
        .ok_or("the direction Owner is unavailable")?;
    require_finished_launch(&tmux_command, &role.pane)?;
    let snapshot = snapshot(paths, server)?;
    let session = Session::by_pane(paths, &snapshot, &role)
        .ok_or("Workbench has not verified the Owner's session. Finish CLI login or open its terminal and retry.")?;
    session.require_delivery()?;
    Session::by_thread(paths, &snapshot, session.thread)
        .map(|session| session.thread)
        .ok_or_else(|| "the Owner session is present in more than one pane".into())
}

pub(crate) fn kanban_executor_available(
    paths: &Paths,
    server: &ServerIdentity,
    direction: Option<Uuid>,
    thread: Uuid,
) -> bool {
    let Ok(snapshot) = snapshot(paths, server) else {
        return false;
    };
    let Some(session) = Session::by_thread(paths, &snapshot, thread) else {
        return false;
    };
    if auto_close::require_receiving(paths, &session).is_err() {
        return false;
    }
    if !session.agent.process.as_ref().is_some_and(|fingerprint| {
        process::is_live_agent(&AgentProcess {
            kind: session.agent.kind,
            fingerprint: fingerprint.clone(),
            resume_session_id: None,
        })
    }) {
        return false;
    }
    verified_kanban_executor(paths, server, direction, &session.agent.target.pane_id)
        .is_ok_and(|executor| executor.thread == thread)
}

pub(crate) fn confirmation_participants(
    paths: &Paths,
    server: &ServerIdentity,
) -> Result<Vec<crate::confirmations::Participant>, String> {
    if let Some(value) = caller_rpc(
        paths,
        Some(server),
        "direction.confirmation-participants",
        Value::Null,
    )? {
        return serde_json::from_value(value).map_err(|error| error.to_string());
    }
    let source = direction_caller(paths, Some(server))?.ok_or("run from a Workbench agent pane")?;
    confirmation_participants_for(paths, server, source)
}

pub(crate) fn peer_confirmation_participants(
    paths: &Paths,
    server: &ServerIdentity,
    peer: u32,
) -> Result<Value, String> {
    let source = process::direction_caller_from(peer)?.ok_or("run from a Workbench agent pane")?;
    let parties = confirmation_participants_for(paths, server, Caller::Local(source))?;
    serde_json::to_value(parties).map_err(|error| error.to_string())
}

fn confirmation_participants_for(
    paths: &Paths,
    server: &ServerIdentity,
    source: Caller,
) -> Result<Vec<crate::confirmations::Participant>, String> {
    use crate::confirmations::Participant;
    let snapshot = snapshot(paths, server)?;
    let caller = resolve_agent(&snapshot, &source)?;
    let participant = |agent: &AgentSnapshot, thread: Uuid| Participant {
        thread: thread.to_string(),
        title: if agent.label.trim().is_empty() {
            agent.target.window_name.clone()
        } else {
            agent.label.clone()
        },
    };
    let thread = caller_thread(paths, &snapshot, caller, &source)
        .ok_or("Workbench has not verified the calling Agent's session yet")?;
    let parties = vec![participant(caller, thread)];
    let live = crate::task_placement::target(server, &caller.target.pane_id)?;
    if caller.target.session_id != live.session_id || caller.target.window_id != live.window_id {
        return Err("the calling agent moved; retry after Workbench refreshes".into());
    }
    Ok(parties)
}

pub fn complete(
    paths: &Paths,
    server: &ServerIdentity,
    target: Option<&str>,
) -> Result<String, String> {
    let _lock = lock(paths, server)?;
    let caller = require_caller(paths, server)?;
    let identity = &caller.identity;
    caller.thread.ok_or(UNVERIFIED_CALLER_THREAD)?;
    let target = target.unwrap_or(&identity.pane);
    let pane = caller
        .panes
        .iter()
        .find(|p| {
            !p.dead && p.direction == identity.direction && p.pane == target && !p.is_team_pane()
        })
        .ok_or("choose a live Agent in this session")?;
    tmux(
        &Tmux::new(server.clone()),
        &[
            "set-option",
            "-p",
            "-t",
            &pane.pane,
            COMPLETE_OPTION,
            &identity.direction,
        ],
    )?;
    Ok(pane.pane.clone())
}

pub fn send(
    paths: &Paths,
    server: &ServerIdentity,
    target: &str,
    message: &str,
    title: Option<&str>,
) -> Result<bool, String> {
    validate_message(message)?;
    let title = title.map(member_title).transpose()?;
    let _lock = lock(paths, server)?;
    let caller = require_peer(paths, server)?;
    let identity = &caller.identity;
    if caller.thread.is_none() || target == identity.pane {
        return Err("choose another verified Agent".into());
    }
    let verified = verified_kanban_executor(paths, server, None, target)?;
    let recipient =
        Session::by_thread(paths, &caller.snapshot, verified.thread).ok_or("recipient changed")?;
    let target_roles = panes(
        &Tmux::new(server.clone()),
        &recipient.agent.target.session_id,
    )?;
    let destination = target_roles
        .iter()
        .find(|r| {
            !r.dead
                && r.pane == recipient.agent.target.pane_id
                && r.direction
                    == verified
                        .direction
                        .map(|id| id.to_string())
                        .unwrap_or_default()
        })
        .ok_or("destination changed")?;
    let thread = recipient.thread;
    use crate::agent_message::{Address, Content, Envelope, Role as SenderRole, Sender};
    let direction = Uuid::parse_str(&identity.direction).ok();
    Envelope::new(
        Uuid::new_v4(),
        Sender {
            role: SenderRole::Agent,
            title: caller.title,
            address: Address {
                direction,
                thread: caller.thread,
                node: None,
            },
            pane: Some(identity.pane.clone()),
        },
        Address {
            direction: verified.direction,
            thread: Some(thread),
            node: None,
        },
        Content::DirectionAssigned,
        message.to_owned(),
        None,
    )
    .queue(paths, server, thread)?;
    let title_applied = if let Some(title) = title {
        match crate::task_title::set_direction_title(
            paths,
            server,
            &recipient.agent.target,
            &destination.direction,
            title,
        ) {
            Ok(applied) => applied,
            Err(error) => {
                eprintln!(
                    "Workbench queued the assignment but could not set the window title: {error}"
                );
                false
            }
        }
    } else {
        false
    };
    if destination.completed()
        && let Err(error) = tmux(
            &Tmux::new(server.clone()),
            &[
                "set-option",
                "-pu",
                "-t",
                &destination.pane,
                COMPLETE_OPTION,
            ],
        )
    {
        eprintln!(
            "Workbench queued the assignment but could not clear the completion marker: {error}"
        );
    }
    Ok(title_applied)
}

fn validate_message(message: &str) -> Result<(), String> {
    if message.trim().is_empty() || message.len() > 16_384 || message.contains('\0') {
        return Err("enter a message of up to 16 KB without null bytes".into());
    }
    Ok(())
}

pub(crate) fn queue_verified(
    paths: &Paths,
    server: &ServerIdentity,
    thread: Uuid,
    body: &str,
    delivery: Option<&str>,
) -> Result<(), String> {
    let _activity = auto_close::lock_executor(paths, thread)?;
    let snapshot = snapshot(paths, server)?;
    let session = Session::by_thread(paths, &snapshot, thread)
        .ok_or("Workbench could not verify one live Agent for this session")?;
    session.send(paths, server, body, delivery)
}

/// A follow-up can have side effects. A crash or timeout after sending must not
/// allow the local outbox or a paired gateway to submit it a second time.
pub(crate) fn queue_follow_up(
    paths: &Paths,
    server: &ServerIdentity,
    thread: Uuid,
    expected_pane: Option<&str>,
    envelope: &MessageEnvelope,
) -> Result<(), String> {
    let _activity = auto_close::lock_executor(paths, thread)?;
    let key = Uuid::parse_str(&envelope.header.id).map_err(|error| error.to_string())?;
    let body = envelope.queue_text(thread)?;
    let path = task_delivery_path(paths, key);
    let _lock = crate::state_file::lock(&path.with_extension("attempt.lock"))?;
    match crate::state_file::read::<Option<bool>>(&path)? {
        Some(true) => return Ok(()),
        Some(false) => return Err("Follow-up delivery is uncertain. Check the original terminal and its queue by message ID before recording or sending any additional instruction.".into()),
        None => {}
    }
    let snapshot = snapshot(paths, server)?;
    let session = Session::by_thread(paths, &snapshot, thread)
        .filter(|session| expected_pane.is_none_or(|pane| pane == session.agent.target.pane_id))
        .ok_or(
            "Workbench could not verify the original pane and live session for this follow-up",
        )?;
    session.send_after(paths, server, &body, Some(&envelope.header.id), || {
        crate::state_file::update(&path, |attempt: &mut Option<bool>| {
            *attempt = Some(false);
            Ok(())
        })
    })?;
    crate::state_file::update(&path, |attempt: &mut Option<bool>| {
        *attempt = Some(true);
        Ok(())
    })
}

fn task_delivery_path(paths: &Paths, key: Uuid) -> std::path::PathBuf {
    paths
        .state_dir
        .join("kanban")
        .join("continuation-deliveries")
        .join(format!("{key}.json"))
}

pub(crate) fn task_delivery_attempt(paths: &Paths, key: Uuid) -> Result<Option<bool>, String> {
    crate::state_file::read(&task_delivery_path(paths, key))
}

fn is_native_codex_path(path: &str) -> bool {
    let path = std::path::Path::new(path);
    path.is_absolute()
        && path.is_file()
        && path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| {
                name == "codex"
                    || name.starts_with("codex-aarch64-")
                    || name.starts_with("codex-x86_64-")
            })
}

const QUEUE_ENVIRONMENT: &[&str] = &[
    "HOME",
    "XDG_CONFIG_HOME",
    "XDG_STATE_HOME",
    "XDG_DATA_HOME",
    "CODEX_HOME",
    "CODEX_SQLITE_HOME",
    "TRAE_HOME",
    "TRAECLI_HOME",
];

pub(crate) fn queue_command(
    program: &str,
    environment: &[(String, String)],
) -> std::process::Command {
    let mut command = crate::command::new(program);
    for &key in QUEUE_ENVIRONMENT {
        command.env_remove(key);
    }
    command.envs(environment.iter().map(|(key, value)| (key, value)));
    command
}

fn queue_with(
    program: &str,
    thread: &str,
    body: &str,
    environment: &[(String, String)],
    kind: AgentKind,
) -> Result<(), String> {
    let mut command = queue_command(program, environment);
    command.args(["queue", "--thread", thread, "--message", body]);
    let output = crate::manager_session::command_output(&mut command, Duration::from_secs(6))
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(if kind == AgentKind::Codex {
            "Codex could not queue the direction message".into()
        } else {
            format!(
                "{} could not queue the message in its current profile",
                kind.display_name()
            )
        });
    }
    Ok(())
}

// Older direction launches set this window-wide so a dead owner could be
// resumed in place. Keep that behavior on the owner and restore the inherited
// window default for other panes.
fn repair_legacy_exit_policy(tmux_command: &Tmux, owner: &PaneRole) -> Result<(), String> {
    if !owner.is_expert() || !id(&owner.pane, '%') || !id(&owner.window, '@') {
        return Ok(());
    }
    if tmux(
        tmux_command,
        &[
            "show-options",
            "-wqv",
            "-t",
            &owner.window,
            "remain-on-exit",
        ],
    )? != "on"
        || !tmux(
            tmux_command,
            &["show-options", "-pqv", "-t", &owner.pane, "remain-on-exit"],
        )?
        .is_empty()
    {
        return Ok(());
    }
    let guard = format!(
        "#{{&&:#{{==:#{{window_id}},{}}},#{{&&:#{{==:#{{{SESSION_OPTION}}},{}}},#{{==:#{{{EXPERT_OPTION}}},{}}}}}}}",
        owner.window, owner.direction, owner.direction
    );
    let command = format!(
        "set-option -p -t {} remain-on-exit on ; set-option -wu -t {} remain-on-exit",
        owner.pane, owner.window
    );
    tmux(
        tmux_command,
        &["if-shell", "-F", "-t", &owner.pane, &guard, &command],
    )?;
    Ok(())
}

#[derive(Default)]
pub(crate) struct Maintenance {
    exit_checks: HashMap<String, Option<Instant>>,
    attempts: HashMap<String, Instant>,
    reports: reports::Delivery,
}

impl Maintenance {
    pub fn update(
        &mut self,
        paths: &Paths,
        server: &ServerIdentity,
        snapshot: &Snapshot,
        roles: &[PaneRole],
        closed: &HashSet<String>,
    ) {
        auto_close::recover_if_needed(paths, server);
        if let Err(error) = self.reports.update(paths, server, snapshot, roles, closed) {
            eprintln!("tmux-agent-workbench: direction report delivery: {error}");
        }
        let tmux_command = Tmux::new(server.clone());
        let mut directions = HashMap::new();
        for pane in roles
            .iter()
            .filter(|pane| Uuid::parse_str(&pane.direction).is_ok())
        {
            let entry = directions
                .entry(&pane.session)
                .or_insert((pane.index, None));
            entry.0 = entry.0.min(pane.index);
            if pane.is_expert() {
                entry.1 = Some(pane);
                if let Some(native) = snapshot
                    .agents
                    .iter()
                    .find(|agent| {
                        agent.target.pane_id == pane.pane
                            && !agent.stale
                            && !agent.exited
                            && agent.kind == AgentKind::Antigravity
                    })
                    .and_then(|agent| workflow::native_antigravity(paths, agent))
                {
                    let directory = match agent_switch::saved_profile(
                        paths,
                        &tmux_command,
                        &pane.pane,
                        &pane.direction,
                    ) {
                        Ok(Some((profile, directory)))
                            if profile.native_antigravity_permission().is_some() =>
                        {
                            Some(directory)
                        }
                        Ok(None)
                            if owner_profile(paths, &pane.direction).is_ok_and(|profile| {
                                profile.native_antigravity_permission().is_some()
                            }) =>
                        {
                            Some(paths.state_dir.join("directions").join(&pane.direction))
                        }
                        _ => None,
                    };
                    if let Some(directory) = directory
                        && let Err(error) = remember_native_owner(&directory, &native)
                    {
                        eprintln!(
                            "tmux-agent-workbench: Antigravity Owner recovery record: {error}"
                        );
                    }
                }
                if let Some((agent, thread)) = snapshot.agents.iter().find_map(|agent| {
                    if agent.target.pane_id != pane.pane || agent.stale || agent.exited {
                        return None;
                    }
                    agent
                        .hook_session_id
                        .as_deref()
                        .filter(|thread| *thread != pane.thread && Uuid::parse_str(thread).is_ok())
                        .map(|thread| (agent, thread))
                }) {
                    let switched = agent_switch::saved_profile(
                        paths,
                        &tmux_command,
                        &pane.pane,
                        &pane.direction,
                    );
                    let thread_kind = match &switched {
                        Ok(Some((profile, _))) => profile.direction_thread_kind(),
                        Ok(None) => owner_profile(paths, &pane.direction)
                            .ok()
                            .and_then(|profile| profile.direction_thread_kind()),
                        Err(_) => None,
                    };
                    if thread_kind == Some(agent.kind) {
                        if matches!(switched, Ok(None)) {
                            let path = paths
                                .state_dir
                                .join("directions")
                                .join(&pane.direction)
                                .join("thread");
                            if let Ok(mut file) = OpenOptions::new()
                                .write(true)
                                .create(true)
                                .truncate(true)
                                .mode(0o600)
                                .open(path)
                            {
                                let _ = file.write_all(thread.as_bytes());
                            }
                        }
                        let _ = tmux(
                            &tmux_command,
                            &["set-option", "-p", "-t", &pane.pane, THREAD_OPTION, thread],
                        );
                    }
                }
            }
        }
        self.attempts
            .retain(|session, _| directions.contains_key(session));
        self.exit_checks.retain(|id, _| {
            roles
                .iter()
                .any(|pane| pane.pane == *id && pane.is_expert())
        });
        for (session, (first, expert)) in directions {
            if closed.contains(session) {
                self.attempts.remove(session);
                continue;
            }
            if let Some(owner) = expert
                && self.exit_checks.get(&owner.pane).is_none_or(|retry| {
                    retry.is_some_and(|at| at.elapsed() >= Duration::from_secs(30))
                })
                && roles
                    .iter()
                    .filter(|pane| pane.session == *session && pane.is_expert())
                    .take(2)
                    .count()
                    == 1
            {
                let retry = repair_legacy_exit_policy(&tmux_command, owner)
                    .err()
                    .map(|error| {
                        eprintln!("tmux-agent-workbench: direction owner exit policy: {error}");
                        Instant::now()
                    });
                self.exit_checks.insert(owner.pane.clone(), retry);
            }
            if expert.is_some_and(|pane| !pane.dead && pane.index == first) {
                continue;
            }
            if self
                .attempts
                .get(session)
                .is_some_and(|time| time.elapsed() < Duration::from_secs(30))
            {
                continue;
            }
            match ensure_with_recovery_policy(paths, server, session, true) {
                Ok(None) => {
                    self.attempts.remove(session);
                }
                result => {
                    self.attempts.insert(session.clone(), Instant::now());
                    if let Err(error) = result {
                        eprintln!("tmux-agent-workbench: direction expert maintenance: {error}");
                    }
                }
            }
        }
    }
}

/// Keep native provider IDs intact. Publish the same scoped UUID as task routing.
pub fn annotate_agent_threads(paths: &Paths, snapshot: &mut Value) {
    if let Some(agents) = snapshot.get_mut("agents").and_then(Value::as_array_mut) {
        for item in agents {
            if let Ok(agent) = serde_json::from_value::<AgentSnapshot>(item.clone())
                && live(&agent)
                && !agent.stale
                && let Some(id) = workflow_thread(paths, &agent)
            {
                item["thread"] = json!(id);
            }
        }
    }
}
