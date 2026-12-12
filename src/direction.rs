use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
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
use crate::status_menu::{LaunchSettings, shell_quote};
use crate::tmux::Tmux;

mod reports;
mod workflow;
pub use reports::stage_report;
use workflow::Session;
pub(crate) use workflow::observed_thread as workflow_thread;

pub const SESSION_OPTION: &str = "@workbench_direction";
pub const EXPERT_OPTION: &str = "@workbench_direction_expert";
pub(crate) const TITLE_OPTION: &str = "@workbench_direction_title";
pub(crate) const TITLE_FORMAT: &str =
    "#{&&:#{@workbench_direction},#{==:#{@workbench_direction_title},#{@workbench_direction}}}";
const SUBDIRECTION_OPTION: &str = "@workbench_direction_subdirection_owner";
const COMPLETE_OPTION: &str = "@workbench_direction_complete";
const PARENT_OPTION: &str = "@workbench_direction_parent";
const THREAD_OPTION: &str = "@workbench_direction_thread";
pub(crate) const OWNER_CLOSED_OPTION: &str = "@workbench_direction_owner_closed";
const HOST_OPTION: &str = "@workbench_direction_host_owner";
const HOST_REQUEST: &str = "@workbench_direction_host_request";
const WINDOW_TITLE: &str = "Owner";
const INSTRUCTIONS: &str = include_str!("../agent-conventions/direction-expert.md");
const SUBDIRECTION_INSTRUCTIONS: &str = include_str!("../agent-conventions/subdirection-owner.md");
const EXPERT_PROMPT: &str = "Read AGENTS.md and adopt the direction expert role. Wait for user guidance or a Workbench message before taking action.";
const SUBAGENT_PROMPT: &str = "You are a Workbench direction subagent. Keep work scoped to assignments from the user and this direction’s expert. Write one closing report per assignment with outcomes, verification, and remaining blockers using tmux-agent-workbench direction report --message '...'. Workbench delivers your latest report when your turn finishes. Keep progress in your own conversation or task card. Request human decisions with tmux-agent-workbench direction confirmations request --title '...' --message '...'. If the user settles a listed item in chat, record it with tmux-agent-workbench direction confirmations resolve --id ID --message '...'.";
const SUBDIRECTION_PROMPT: &str = "Read AGENTS.md and adopt the subdirection owner role. Wait for user guidance or an assignment from the direction owner.";
const ASSIGNED_SUBDIRECTION_PROMPT: &str =
    "Read AGENTS.md, adopt the subdirection owner role, and carry out the assignment below.";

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
        self.role() == Role::SubdirectionOwner && self.team.complete == self.direction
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

#[derive(Debug, Serialize)]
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

fn launch(
    tmux_command: &Tmux,
    paths: &Paths,
    pane: &str,
    direction: &str,
    thread: &str,
) -> Result<(), String> {
    let directory = instruction_directory(paths, direction)?;
    let profile = owner_profile(paths, direction)?;
    let directory = directory
        .to_str()
        .ok_or("invalid direction state directory")?;
    let prompt = MessageEnvelope::ready(
        MessageAddress {
            direction: Some(Uuid::parse_str(direction).map_err(|error| error.to_string())?),
            thread: Uuid::parse_str(thread).ok(),
            ..MessageAddress::default()
        },
        EXPERT_PROMPT,
        "Waiting for user guidance or a Workbench message.",
    )?;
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
    launch(tmux_command, paths, pane, direction, &thread)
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
        let directory = instruction_directory(paths, &direction)?;
        let profile = LaunchSettings::installed_direction_default();
        direction_command(paths, "", "", &profile)?;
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
    if let Err(error) = mark_and_launch(tmux_command, paths, session, &pane, &direction) {
        let _ = tmux(tmux_command, &["kill-pane", "-t", &pane]);
        return Err(error);
    }
    Ok(pane)
}

pub fn create(
    paths: &Paths,
    server: &ServerIdentity,
    name: &str,
    profile: Option<&LaunchSettings>,
) -> Result<String, String> {
    let name = crate::task_placement::validate_session(name)?;
    if name.starts_with("__workbench_") {
        return Err("this is a reserved Workbench session".into());
    }
    if name.contains(';') {
        return Err("direction names cannot contain semicolons".into());
    }
    let profile = profile
        .cloned()
        .unwrap_or_else(LaunchSettings::installed_direction_default)
        .for_new_launch();
    direction_command(paths, "", "", &profile)?;
    let _lock = lock(paths, server)?;
    let tmux_command = Tmux::new(server.clone());
    let direction = Uuid::new_v4().to_string();
    let row = tmux(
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
    )?;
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
        mark_and_launch(&tmux_command, paths, session, pane, &direction)
    })();
    if let Err(error) = launched {
        let _ = tmux(&tmux_command, &["kill-pane", "-t", pane]);
        return Err(error);
    }
    Ok(pane.into())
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
                "title": agent.label, "state": agent.display_state,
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

pub fn spawn(
    paths: &Paths,
    server: &ServerIdentity,
    session: Option<&str>,
    owner: bool,
    name: Option<&str>,
    message: Option<&str>,
    dispatch_tier: Option<crate::kanban::DispatchTier>,
) -> Result<String, String> {
    if let Some(message) = message {
        validate_message(message)?;
    }
    let source = require_caller(paths, server)?;
    let caller = source.identity;
    if caller.role != Role::DirectionOwner
        || session.is_some_and(|session| session != caller.session)
    {
        return Err("only the direction owner can create a window in this direction".into());
    }
    let session = &caller.session;
    let tmux_command = Tmux::new(server.clone());
    let expert = owner_target(server, session)?;
    let (_, token) = session_info(&tmux_command, session)?;
    if caller.pane != expert.pane_id || caller.direction != token {
        return Err("the direction owner changed before launch".into());
    }
    let sender = MessageSender {
        role: MessageRole::Owner,
        title: source.title,
        address: MessageAddress {
            direction: Some(Uuid::parse_str(&caller.direction).map_err(|error| error.to_string())?),
            thread: source.thread,
            node: None,
        },
        pane: Some(caller.pane),
    };
    let profile = dispatch_tier
        .map(|tier| {
            let policy = crate::kanban::run(paths, crate::kanban::Command::DispatchPolicy)?;
            serde_json::from_value::<crate::kanban::routing::Policy>(policy)
                .map_err(|error| error.to_string())?
                .launch_profile(tier)
        })
        .transpose()?;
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
            profile: profile.as_ref(),
            request: None,
        },
    )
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
) -> Result<String, String> {
    if let Some(message) = message {
        validate_message(message)?;
    }
    let _lock = lock(paths, server)?;
    let tmux_command = Tmux::new(server.clone());
    let session = exact_session(&tmux_command, session)?;
    verify_direction(&tmux_command, &session, direction)?;
    if !host_owner(&tmux_command, &session)?.is_empty() {
        return Err("the selected Workbench direction changed or is no longer managed here".into());
    }
    start_member(
        paths,
        &tmux_command,
        &session,
        direction,
        MemberLaunch {
            owner: true,
            name: Some(name),
            brief: message,
            sender: MessageSender::workbench(),
            profile,
            request: None,
        },
    )
}

fn host_owner(tmux_command: &Tmux, session: &str) -> Result<String, String> {
    tmux(
        tmux_command,
        &["show-options", "-qv", "-t", session, HOST_OPTION],
    )
}

pub struct HostedSubdirection<'a> {
    pub owner_node: &'a str,
    pub direction: Uuid,
    pub name: &'a str,
    pub message: Option<&'a str>,
    pub request_id: Uuid,
    pub profile: Option<&'a LaunchSettings>,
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
    } = input;
    if !crate::kanban::valid_node(owner_node) {
        return Err("invalid direction owner machine".into());
    }
    let name = member_title(name)?;
    if let Some(message) = message {
        validate_message(message)?;
    }
    let fingerprint =
        serde_json::to_vec(&(name, message, profile)).map_err(|error| error.to_string())?;
    let request_id = request_id.to_string();
    let request = format!("{request_id}:{:x}", Sha256::digest(fingerprint));
    let direction = direction.to_string();
    let _lock = lock(paths, server)?;
    let tmux_command = Tmux::new(server.clone());
    let host_name = format!("workbench-executors-{direction}");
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
        let format = format!("#{{pane_id}}\t#{{pane_dead}}\t#{{{HOST_REQUEST}}}");
        for row in tmux(
            &tmux_command,
            &["list-panes", "-s", "-t", &session, "-F", &format],
        )?
        .lines()
        {
            let mut fields = row.split('\t');
            let (Some(pane), Some(dead), Some(saved)) =
                (fields.next(), fields.next(), fields.next())
            else {
                continue;
            };
            if saved
                .split_once(':')
                .is_some_and(|(id, _)| id == request_id)
            {
                return if saved == request && dead == "0" {
                    Ok(pane.to_owned())
                } else {
                    Err("the hosted launch request changed or already exited".into())
                };
            }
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
                profile,
                request: Some(&request),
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
        .for_new_launch()
        .for_executor_launch();
    let launch = direction_command(paths, "", &prompt, &profile)?;
    let directory = paths
        .state_dir
        .join("directions")
        .join(direction)
        .join("members")
        .join(Uuid::new_v4().to_string());
    if owner {
        if request.is_some() {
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
    let sqlite_home = if request.is_some()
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
    let pane = start_window(
        tmux_command,
        session,
        title.unwrap_or("Executor"),
        directory,
        command,
    )?;
    if title.is_some() {
        let result = (|| {
            // Mark the window before the Agent can publish a competing thread title.
            verify_direction(tmux_command, session, direction)?;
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
            let _ = tmux(tmux_command, &["kill-pane", "-t", &pane]);
            return Err(error);
        }
    }
    Ok(pane)
}

fn member_title(name: &str) -> Result<&str, String> {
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
        Duration::from_secs(if method == "kanban.run" { 38 } else { 3 }),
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
    let mut matches =
        snapshot
            .agents
            .iter()
            .filter(|agent| live(agent))
            .filter(|agent| match source {
                DirectionCaller::Agent { kind, pid } => {
                    agent.kind == *kind
                        && agent
                            .process
                            .as_ref()
                            .is_some_and(|process| process.pid == *pid)
                }
                DirectionCaller::CodexTool(thread) => {
                    agent.kind == AgentKind::Codex
                        && agent.verified_session_id.as_deref() == Some(thread)
                }
            });
    let caller = matches
        .next()
        .ok_or("the calling agent has no verified live pane")?;
    if matches.next().is_some() || !interactive(caller) {
        return Err("could not verify the calling agent".into());
    }
    Ok(caller)
}

fn resolve_agent<'a>(snapshot: &'a Snapshot, source: &Caller) -> Result<&'a AgentSnapshot, String> {
    match source {
        Caller::Local(source) => resolve_local_agent(snapshot, source),
        Caller::Host(source) => snapshot
            .agents
            .iter()
            .find(|agent| live(agent) && agent.instance_id == source.instance)
            .ok_or_else(|| "the calling Agent changed; retry after Workbench refreshes".into()),
    }
}

fn caller_thread(
    paths: &Paths,
    snapshot: &Snapshot,
    caller: &AgentSnapshot,
    source: &Caller,
) -> Option<Uuid> {
    match source {
        Caller::Host(observed) => observed
            .thread
            .filter(|thread| workflow_thread(paths, caller) == Some(*thread)),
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
    let snapshot = snapshot(paths, server)?;
    let caller = resolve_agent(&snapshot, &source)?;
    let session = &caller.target.session_id;
    let tmux_command = Tmux::new(server.clone());
    let (_, direction) = session_info(&tmux_command, session)?;
    if Uuid::parse_str(&direction).is_err() {
        return Err("the calling agent is not in a managed direction".into());
    }
    let panes = panes(&tmux_command, session)?;
    if panes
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
                && pane.direction == direction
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
    let title = if caller.label.trim().is_empty() {
        &caller.target.window_name
    } else {
        &caller.label
    };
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

fn kanban_actor_for(
    paths: &Paths,
    server: Option<&ServerIdentity>,
    source: Option<Caller>,
) -> Result<crate::kanban::Actor, String> {
    use crate::kanban::{Actor, ActorRole};
    let Some(source) = source else {
        return Ok(Actor::observer());
    };
    let server = server.ok_or("the calling agent has no Workbench tmux server")?;
    let caller = verified_caller(paths, server, source)?;
    let identity = &caller.identity;
    let (name, _) = session_info(&Tmux::new(server.clone()), &identity.session)?;
    let role = match (identity.role, name.as_str()) {
        (Role::DirectionOwner, "Inbox") => ActorRole::Inbox,
        (Role::DirectionOwner, "Retrospective") => ActorRole::Retrospective,
        (Role::DirectionOwner, _) => ActorRole::Owner,
        _ => ActorRole::Worker,
    };
    Ok(Actor {
        role,
        direction: Uuid::parse_str(&identity.direction).ok(),
        thread: Some(caller.thread.ok_or(
            "Workbench has not verified the calling Agent's session. Finish CLI login or open its terminal and retry.",
        )?),
        title: caller.title,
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
        if current == raw
            && !matches!(name.as_str(), "Inbox" | "Retrospective")
            && owner_target(server, session).is_ok()
        {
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

pub(crate) fn kanban_executor(
    paths: &Paths,
    server: &ServerIdentity,
    direction: Uuid,
    target: &str,
) -> Result<crate::kanban::Executor, String> {
    let mut executor = verified_kanban_executor(paths, server, Some(direction), target)?;
    executor.direction = None;
    Ok(executor)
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
    let owner_window = if host_owner(&tmux_command, &at.session_id)?.is_empty() {
        Some(owner_target(server, &at.session_id)?.window_id)
    } else {
        None
    };
    let role = panes(&tmux_command, &at.session_id)?
        .into_iter()
        .find(|role| {
            !role.dead
                && role.pane == at.pane_id
                && role.window == at.window_id
                && Uuid::parse_str(&role.direction)
                    .is_ok_and(|actual| direction.is_none_or(|expected| actual == expected))
                && !role.is_team_pane()
                && !role.is_expert()
                && owner_window.as_deref() != Some(role.window.as_str())
        })
        .ok_or("choose an independent Window Subagent in this task's direction")?;
    let snapshot = snapshot(paths, server)?;
    let session = Session::by_pane(paths, &snapshot, &role)
        .ok_or("Workbench has not verified this Executor's session. Finish CLI login or open its terminal and retry.")?;
    session.require_delivery()?;
    if Session::by_thread(paths, &snapshot, session.thread).is_none() {
        return Err("the Executor session is present in more than one pane".into());
    }
    Ok(Executor {
        thread: session.thread,
        title: session.agent.label.clone(),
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
    let mut parties = vec![participant(caller, thread)];
    let live = crate::task_placement::target(server, &caller.target.pane_id)?;
    if caller.target.session_id != live.session_id || caller.target.window_id != live.window_id {
        return Err("the calling agent moved; retry after Workbench refreshes".into());
    }
    let tmux_command = Tmux::new(server.clone());
    let (_, direction) = session_info(&tmux_command, &live.session_id)?;
    if Uuid::parse_str(&direction).is_err() {
        return Ok(parties);
    }
    let roles = panes(&tmux_command, &live.session_id)?;
    let Some(member) = roles.iter().find(|pane| {
        !pane.dead
            && pane.direction == direction
            && pane.pane == live.pane_id
            && pane.window == live.window_id
    }) else {
        return Ok(parties);
    };
    let mut experts = roles
        .iter()
        .filter(|pane| !pane.dead && pane.direction == direction && pane.is_expert());
    let expert = experts.next().filter(|_| experts.next().is_none());
    let parent = member
        .owner(&roles)
        .filter(|owner| *owner != live.pane_id)
        .and_then(|owner| roles.iter().find(|pane| pane.pane == owner));
    for owner in [parent, expert]
        .into_iter()
        .flatten()
        .filter(|owner| owner.pane != live.pane_id)
    {
        let party = Session::by_pane(paths, &snapshot, owner)
            .filter(|session| Session::by_thread(paths, &snapshot, session.thread).is_some())
            .map(|session| participant(session.agent, session.thread));
        if let Some(party) = party.filter(|party| {
            !parties
                .iter()
                .any(|existing| existing.thread == party.thread)
        }) {
            parties.push(party);
        }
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
    let target = match (identity.role, target) {
        (Role::DirectionOwner, Some(pane)) => pane,
        (Role::SubdirectionOwner, None) => &identity.pane,
        _ => return Err("only the direction owner can mark another subdirection complete; subdirection owners can mark their own window".into()),
    };
    let pane = caller
        .panes
        .iter()
        .find(|pane| {
            !pane.dead
                && pane.direction == identity.direction
                && pane.pane == target
                && pane.role() == Role::SubdirectionOwner
        })
        .ok_or("choose a live subdirection owner in this direction")?;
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
    let caller = require_caller(paths, server)?;
    let identity = &caller.identity;
    let members = || {
        caller
            .panes
            .iter()
            .filter(|pane| !pane.dead && pane.direction == identity.direction)
    };
    let destination = match identity.role {
        Role::DirectionOwner => {
            let pane = members()
                .find(|pane| pane.pane == target && pane.pane != identity.pane)
                .ok_or("choose a different member of this direction")?;
            if pane.is_team_pane() {
                return Err("assign to an Agent Team pane through agent-team".into());
            }
            pane
        }
        _ => {
            return Err(
                "only the direction owner can assign, and members report to the owner".into(),
            );
        }
    };
    let recipient = Session::by_pane(paths, &caller.snapshot, destination)
        .ok_or("Workbench has not verified the recipient's session yet")?;
    let thread = recipient.thread;
    use crate::agent_message::{Address, Content, Envelope, Role as SenderRole, Sender};
    let direction = Uuid::parse_str(&identity.direction).map_err(|error| error.to_string())?;
    Envelope::new(
        Uuid::new_v4(),
        Sender {
            role: SenderRole::Owner,
            title: caller.title,
            address: Address {
                direction: Some(direction),
                thread: caller.thread,
                node: None,
            },
            pane: Some(identity.pane.clone()),
        },
        Address {
            direction: Some(direction),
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
            &identity.direction,
            title,
        ) {
            Ok(()) => true,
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
    let snapshot = snapshot(paths, server)?;
    let session = Session::by_thread(paths, &snapshot, thread)
        .ok_or("Workbench could not verify one live Agent for this session")?;
    session.send(paths, server, body, delivery)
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

fn queue_command(program: &str, environment: &[(String, String)]) -> std::process::Command {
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
                if let Some(thread) = snapshot
                    .agents
                    .iter()
                    .find(|agent| {
                        agent.target.pane_id == pane.pane
                            && !agent.stale
                            && !agent.exited
                            && agent.hook_session_id.as_deref().is_some_and(|thread| {
                                thread != pane.thread && Uuid::parse_str(thread).is_ok()
                            })
                    })
                    .filter(|agent| {
                        owner_profile(paths, &pane.direction)
                            .ok()
                            .and_then(|profile| profile.direction_thread_kind())
                            == Some(agent.kind)
                    })
                    .and_then(|agent| agent.hook_session_id.as_deref())
                {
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
                    let _ = tmux(
                        &tmux_command,
                        &["set-option", "-p", "-t", &pane.pane, THREAD_OPTION, thread],
                    );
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
