//! Blank-session provider replacement. The original process goes into its own
//! session and never receives a prompt or a signal as part of the switch.
use super::*;
use crate::kanban::switching;
use crate::model::{BaseState, DisplayState};
use crate::status_menu::{Tool, launch_tools};
use std::path::Path;

mod handoff;

pub(super) fn install_owner_role(workspace: &Path) -> Result<(), String> {
    handoff::install_role(workspace, true)
}
mod permission;

pub(super) const MARKER: &str = "@workbench_direction_switch";
const KEY: &str = "#{pid}.#{start_time}.#{s/%//:pane_id}.#{pane_pid}";
const IDENTITY: &str = "#{pid}.#{start_time}.#{pane_id}.#{pane_pid}|#{session_id}|#{window_id}";
pub(crate) const TARGETS: [Tool; 7] = [
    Tool::Codex,
    Tool::Claude,
    Tool::Traex,
    Tool::Antigravity,
    Tool::Opencode,
    Tool::Pi,
    Tool::Dsh,
];
const CHANGED: &str = "The selected Agent changed. Review the switch again.";

#[derive(Debug, Clone, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Target {
    pane: String,
    key: String,
    agent: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case", tag = "action", deny_unknown_fields)]
pub enum Request {
    Options { target: Target },
    Switch { input: Switch },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Switch {
    target: Target,
    provider: Tool,
    review: String,
    request_id: Uuid,
    #[serde(default)]
    handoff_protocol: Option<u8>,
    #[serde(default)]
    profile_review: Option<String>,
    #[serde(default)]
    model: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Journal {
    source: Target,
    session: String,
    window: String,
    direction: Uuid,
    owner: bool,
    provider: Tool,
    review: String,
    replacement: Option<String>,
    replacement_key: Option<String>,
}

struct Source {
    role: PaneRole,
    agent: AgentSnapshot,
    direction: Uuid,
    thread: Uuid,
    review: String,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct ClaudeStartup {
    native_session: Uuid,
    model: String,
    effort: Option<String>,
    login_on_first_send: bool,
}

struct StagedReadback {
    key: String,
    thread: Option<Uuid>,
    profile: switching::DestinationProfile,
    claude: Option<ClaudeStartup>,
    native_agy: Option<NativeAgyStage>,
    permission: Option<permission::Mode>,
}

#[derive(PartialEq)]
struct NativeAgyStage {
    pid: u32,
    proc_start: u64,
    startup: Option<Value>,
}

impl NativeAgyStage {
    fn input<'a>(&self, pane: &'a str, workspace: &'a str) -> NativeAgyInput<'a> {
        NativeAgyInput {
            pane,
            directory: Path::new(workspace),
            pid: self.pid,
            proc_start: self.proc_start,
        }
    }
}

fn provider(kind: AgentKind) -> Tool {
    match kind {
        AgentKind::Codex => Tool::Codex,
        AgentKind::Claude => Tool::Claude,
        AgentKind::Trae => Tool::Traex,
        AgentKind::Antigravity => Tool::Antigravity,
        AgentKind::Opencode => Tool::Opencode,
        AgentKind::Pi => Tool::Pi,
        AgentKind::Dsh => Tool::Dsh,
    }
}

fn label(tool: Tool) -> &'static str {
    match tool {
        Tool::Traex => "TraeX",
        Tool::Antigravity => "Antigravity (AGY)",
        _ => tool.label(),
    }
}

fn source(
    paths: &Paths,
    server: &ServerIdentity,
    tmux_command: &Tmux,
    target: &Target,
) -> Result<Source, String> {
    if !id(&target.pane, '%') || target.agent.len() > 200 {
        return Err(CHANGED.into());
    }
    let format = format!("#{{pane_id}}|{KEY}|#{{session_id}}|#{{window_id}}|#{{window_linked}}");
    let row = tmux(
        tmux_command,
        &["display-message", "-p", "-t", &target.pane, &format],
    )?;
    let fields: Vec<_> = row.split('|').collect();
    let [pane, key, session, window, "0"] = fields.as_slice() else {
        return Err(CHANGED.into());
    };
    if *pane != target.pane || *key != target.key {
        return Err(CHANGED.into());
    }
    let roles = panes(tmux_command, session)?;
    let role = roles
        .iter()
        .find(|role| {
            role.pane == *pane
                && role.window == *window
                && !role.dead
                && !role.is_team_pane()
                && role.role() != Role::SubdirectionOwner
        })
        .ok_or("Choose a live direction Owner or standalone Executor.")?;
    verify_direction(tmux_command, session, &role.direction)?;
    if !host_owner(tmux_command, session)?.is_empty() {
        return Err("This direction's Owner is on another machine.".into());
    }
    let owner = owner_target(server, session)?;
    if role.is_expert() && owner.pane_id != *pane {
        return Err(CHANGED.into());
    }
    require_finished_launch(tmux_command, pane)?;
    let inventory = snapshot(paths, server)?;
    let member = Session::by_pane(paths, &inventory, role)
        .filter(|member| member.agent.instance_id == target.agent)
        .ok_or("Workbench cannot verify the source conversation yet. Check its terminal.")?;
    let agent = member.agent;
    let fingerprint = agent.process.as_ref().ok_or(CHANGED)?;
    if !process::is_live_agent(&AgentProcess {
        kind: agent.kind,
        fingerprint: fingerprint.clone(),
        resume_session_id: None,
    }) {
        return Err(CHANGED.into());
    }
    let direction = Uuid::parse_str(&role.direction).map_err(|_| CHANGED)?;
    let review = launch_fingerprint(
        (
            target,
            session,
            window,
            direction,
            role.is_expert(),
            member.thread,
            fingerprint.checkpoint_key(),
        ),
        None,
    )?;
    Ok(Source {
        role: role.clone(),
        agent: agent.clone(),
        thread: member.thread,
        direction,
        review,
    })
}

fn blocked(
    paths: &Paths,
    server: &ServerIdentity,
    tmux_command: &Tmux,
    source: &Source,
) -> Result<(), String> {
    let idle = source.agent.base_state == BaseState::Idle
        && matches!(
            source.agent.display_state,
            DisplayState::Done | DisplayState::Idle
        );
    let unknown = source.agent.base_state == BaseState::Unknown
        && source.agent.display_state == DisplayState::Unknown;
    if !(working(source)
        || idle
        || unknown && permission::native_idle_draft(paths, tmux_command, source))
    {
        return Err("Wait for the current Agent to be idle before switching.".into());
    }
    if auto_close::has_close_receipt(paths, source.thread)? {
        return Err("Wait for the current Executor close to finish.".into());
    }
    if crate::confirmations::Board::new(paths, server)
        .counts()?
        .contains_key(&source.thread.to_string())
    {
        return Err("Resolve this Agent's pending confirmation before switching.".into());
    }
    Ok(())
}

fn working(source: &Source) -> bool {
    source.agent.base_state == BaseState::Working
        && source.agent.display_state == DisplayState::Working
}

fn review_for(
    source: &Source,
    task_ids: &[u64],
    mode: Option<permission::Mode>,
) -> Result<String, String> {
    launch_fingerprint((&source.review, task_ids, mode), None)
}

fn task_preview(
    paths: &Paths,
    server: &ServerIdentity,
    source: &Source,
) -> Result<switching::Preview, String> {
    let plan = switching::preview(
        paths,
        source.direction,
        source.thread,
        source.role.is_expert(),
    )?;
    let reply = crate::ipc::call(
        &paths.socket_for_server(&server.key),
        &crate::ipc::Request::new("daemon.status", Value::Null),
        Duration::from_secs(2),
    )
    .map_err(|_| "Could not verify the handoff protocol on this machine.")?;
    if reply["implementation_runtime_revision"].as_u64()
        != Some(u64::from(crate::DAEMON_RUNTIME_REVISION))
    {
        return Err(
            "Update the running Workbench Core on this machine before switching an Agent.".into(),
        );
    }
    Ok(plan)
}

const CLAUDE_AUTH_ENV: &[&str] = &[
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
];

fn claude_account(mut command: std::process::Command) -> Result<bool, String> {
    command.args(["auth", "status", "--json"]);
    let result = crate::manager_session::command_output(&mut command, Duration::from_secs(4))
        .map_err(|_| "Could not read Claude Code's login on this machine.")?;
    let status: Value = serde_json::from_slice(&result.stdout)
        .map_err(|_| "Claude Code did not report a readable login status.")?;
    if status["apiProvider"] != "firstParty" {
        return Err("Workbench cannot verify Claude Code login for this provider setup.".into());
    }
    if status["loggedIn"] == false {
        return Err("Sign in to Claude Code on this machine before switching.".into());
    }
    let method = status["authMethod"].as_str().unwrap_or_default();
    if !result.status.success()
        || status["loggedIn"] != true
        || method.is_empty()
        || method == "none"
    {
        return Err("Claude Code did not confirm its login on this machine.".into());
    }
    Ok(matches!(
        method,
        "api_key" | "oauth_token" | "api_key_helper"
    ))
}

fn provider_command(paths: &Paths, tmux_command: &Tmux, program: &str) -> std::process::Command {
    let mut command = crate::command::new(program);
    command.current_dir(&paths.state_dir);
    // Staging inherits the tmux server's environment with Workbench's
    // regular launch overrides. Keep values in process memory.
    if let Ok(environment) = tmux(tmux_command, &["show-environment", "-g"]) {
        command.env_clear();
        for line in environment.lines() {
            if let Some((key, value)) = line.split_once('=') {
                command.env(key, value);
            }
        }
    }
    for assignment in launch_environment() {
        if let Some((key, value)) = assignment.split_once('=') {
            command.env(key, value);
        }
    }
    command
}

fn pi_models(mut command: std::process::Command) -> Result<bool, String> {
    let output = crate::manager_session::command_output(
        command.arg("--list-models"),
        Duration::from_secs(6),
    )
    .ok()
    .filter(|output| output.status.success())
    .ok_or("Could not read the available Pi models on this machine.")?;
    let output = String::from_utf8_lossy(&output.stdout);
    let mut rows = output.lines();
    if rows.next().is_some_and(|row| row.starts_with("provider"))
        && rows.any(|line| line.split_whitespace().count() >= 6)
    {
        Ok(true)
    } else {
        Err("Configure a Pi provider with an available model on this machine.".into())
    }
}

fn provider_status(paths: &Paths, tmux_command: &Tmux, tool: Tool) -> Result<bool, String> {
    let profile = LaunchSettings::switch_profile(tool);
    profile
        .direction_available()
        .map_err(|error| error.to_string())?;
    if !TARGETS.contains(&tool) {
        return Err(format!(
            "Workbench cannot verify {} login and model before switching to it.",
            label(tool)
        ));
    }
    if live_readback_helper().is_none() || !LaunchSettings::executor_live_runtime_available() {
        return Err("Install the Workbench startup reader on this machine.".into());
    }
    if tool == Tool::Antigravity {
        return require_launch_login("agy", label(tool)).map(|()| false);
    }
    if matches!(tool, Tool::Opencode | Tool::Pi | Tool::Dsh)
        && !live_helper_supports("providerSwitchReadback")
    {
        return Err(format!(
            "Update the Workbench startup reader on this machine before switching to {}.",
            label(tool)
        ));
    }
    if tool == Tool::Claude {
        if !live_helper_supports("claudeSwitchReadback") {
            return Err("Update the Workbench startup reader on this machine before switching to Claude Code.".into());
        }
        return claude_account(provider_command(paths, tmux_command, tool.executable()));
    }
    if tool == Tool::Pi {
        return pi_models(provider_command(paths, tmux_command, tool.executable()));
    }
    if tool == Tool::Opencode {
        let node = std::env::var("TMUX_AGENT_WORKBENCH_NODE").unwrap_or_else(|_| "node".into());
        let mut command = provider_command(paths, tmux_command, &node);
        let helper =
            live_readback_helper().ok_or("The Workbench startup reader is unavailable.")?;
        command.arg(helper).arg("--check-opencode-switch");
        let verified = crate::manager_session::command_output(&mut command, Duration::from_secs(7))
            .ok()
            .filter(|output| output.status.success())
            .and_then(|output| serde_json::from_slice::<bool>(&output.stdout).ok())
            .ok_or("Could not read the OpenCode model and account on this machine.")?;
        return if verified {
            Ok(true)
        } else {
            Err("Configure credentials for an OpenCode provider with an available model on this machine.".into())
        };
    }
    if tool == Tool::Dsh {
        let command = provider_command(paths, tmux_command, tool.executable());
        if command.get_envs().any(|(key, value)| {
            key == "DEEPSEEK_API_KEY" && value.is_some_and(|value| !value.is_empty())
        }) {
            return Ok(true);
        }
        return Err("DeepSeek Harness ACP does not expose saved account status. Configure DEEPSEEK_API_KEY for its DeepSeek provider on this machine.".into());
    }
    match login_evidence(provider_command(paths, tmux_command, tool.executable())) {
        LoginEvidence::SignedIn => Ok(false),
        LoginEvidence::Configured | LoginEvidence::TraeSavedLogin => Ok(true),
        LoginEvidence::Unknown => Err(format!(
            "Sign in to {} on this machine before switching.",
            label(tool)
        )),
    }
}

fn options(
    paths: &Paths,
    server: &ServerIdentity,
    tmux_command: &Tmux,
    target: Target,
) -> Result<Value, String> {
    let source = source(paths, server, tmux_command, &target)?;
    let check = blocked(paths, server, tmux_command, &source)
        .and_then(|()| task_preview(paths, server, &source));
    let tasks = check.as_ref().cloned().unwrap_or_default();
    let current = provider(source.agent.kind);
    let reader = live_helper_supports("switchPermissionReadback");
    let mode = reader
        .then(|| permission::source_mode(paths, tmux_command, &source))
        .flatten();
    let deferred = reader && current == Tool::Codex && mode.is_none();
    let permission_reason = if !reader {
        Some("Update the Workbench startup reader to verify permissions before switching.")
    } else if mode.is_none() && !deferred {
        Some("This CLI does not expose the source session's active permission mode to Workbench.")
    } else {
        None
    };
    let owner = source.role.is_expert();
    let review = review_for(&source, &tasks.tasks, mode)?;
    let targets = std::thread::scope(|scope| {
        launch_tools()
            .filter(|tool| *tool != current || *tool == Tool::Codex)
            .map(|tool| {
                scope.spawn(move || {
                    let status = match mode {
                        Some(mode) => permission::require_target(tool, mode, owner),
                        None if deferred => {
                            permission::require_target(tool, permission::Mode::Manual, owner)
                        }
                        None => Err(permission_reason.unwrap_or_default().into()),
                    }
                    .and_then(|()| provider_status(paths, tmux_command, tool));
                    json!({ "id": tool, "label": label(tool), "available": status.is_ok(),
                        "loginOnFirstSend": status.as_ref() == Ok(&true), "reason": status.err() })
                })
            })
            .collect::<Vec<_>>()
            .into_iter()
            .filter_map(|probe| probe.join().ok())
            .collect::<Vec<_>>()
    });
    Ok(
        json!({"review": review, "current": current, "currentLabel": label(current),
            "targets": targets, "tasks": tasks, "sourceWorking": working(&source),
            "sourcePermission": mode, "permissionCheckOnConfirm": deferred, "handoffProtocol": 1,
            "reason": check.err().or_else(|| permission_reason.map(str::to_owned))}),
    )
}

fn journal_path(paths: &Paths, request: Uuid) -> std::path::PathBuf {
    paths
        .state_dir
        .join("agent-switch")
        .join(request.to_string())
        .join("switch.json")
}

fn stage_name(request: Uuid) -> String {
    format!("__workbench_switch_{}", request.simple())
}

fn archive_name(request: Uuid) -> String {
    format!("Previous Agent {}", &request.simple().to_string()[..12])
}

fn staged_session(tmux_command: &Tmux, session: &str) -> Result<Option<(String, String)>, String> {
    let records = tmux(
        tmux_command,
        &[
            "list-panes",
            "-a",
            "-F",
            "#{session_name}|#{session_id}|#{pane_id}",
        ],
    )?;
    let mut matches = records.lines().filter_map(|row| {
        let mut fields = row.split('|');
        (fields.next()? == session)
            .then(|| (fields.next().unwrap_or(""), fields.next().unwrap_or("")))
    });
    match (matches.next(), matches.next()) {
        (None, _) => Ok(None),
        (Some((session, pane)), None) if id(session, '$') && id(pane, '%') => {
            Ok(Some((session.into(), pane.into())))
        }
        _ => Err(
            "The retained switch session changed. Open it to recover the original terminal.".into(),
        ),
    }
}

fn stage(
    tmux_command: &Tmux,
    source: &Source,
    request: Uuid,
    tool: Tool,
    directory: &str,
    command: &str,
) -> Result<(String, String), String> {
    if let Some(stage) = staged_session(tmux_command, &stage_name(request))? {
        let marker = tmux(
            tmux_command,
            &[
                "display-message",
                "-p",
                "-t",
                &stage.1,
                "#{pane_start_command}",
            ],
        )?;
        if marker.contains(&request.to_string()) {
            return Ok(stage);
        }
        return Err("The staging session is already in use.".into());
    }
    let name = stage_name(request);
    let size = tmux(
        tmux_command,
        &[
            "display-message",
            "-p",
            "-t",
            &source.role.pane,
            "#{pane_width} #{pane_height}",
        ],
    )?;
    let sizes: Vec<_> = size.split_whitespace().collect();
    let width = sizes
        .first()
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(120)
        .max(80)
        .to_string();
    let height = sizes
        .get(1)
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(30)
        .max(22)
        .to_string();
    let wrapped = format!("WB_SWITCH_REQUEST={request}; {command}");
    let mut args = vec![
        "new-session",
        "-d",
        "-E",
        "-P",
        "-F",
        "#{session_id}|#{pane_id}",
        "-s",
        &name,
        "-n",
        label(tool),
        "-c",
        directory,
        "-x",
        &width,
        "-y",
        &height,
    ];
    let environment = launch_environment();
    for assignment in &environment {
        args.extend(["-e", assignment]);
    }
    args.push(&wrapped);
    let row = tmux(tmux_command, &args)?;
    let (session, pane) = row
        .split_once('|')
        .filter(|(session, pane)| id(session, '$') && id(pane, '%'))
        .ok_or("Could not verify the new CLI pane.")?;
    Ok((session.into(), pane.into()))
}

fn private_repository(workspace: &Path) -> Result<(), String> {
    let git_dir = workspace.join(".git");
    if !git_dir.exists() {
        // The CLI can ask to trust the enclosing repository. Give this empty
        // workspace its own root so consent cannot cover a parent checkout.
        let mut command = crate::command::new("git");
        command
            .current_dir(workspace)
            .args(["init", "--quiet", "--template="]);
        for key in [
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_COMMON_DIR",
            "GIT_CONFIG_COUNT",
        ] {
            command.env_remove(key);
        }
        command
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null");
        if !crate::manager_session::command_output(&mut command, Duration::from_secs(4))
            .is_ok_and(|output| output.status.success())
        {
            return Err(
                "Could not prepare the private switch workspace. Check Git on this machine.".into(),
            );
        }
    }
    if !fs::symlink_metadata(git_dir).is_ok_and(|meta| meta.is_dir()) {
        return Err("The private switch workspace changed.".into());
    }
    Ok(())
}

fn claude_startup(
    paths: &Paths,
    inventory: &Snapshot,
    agent: &AgentSnapshot,
    fingerprint: &AgentProcess,
    directory: &str,
    settings: &Value,
) -> Result<ClaudeStartup, String> {
    let native_session = workflow::observed_thread(paths, agent)
        .and_then(|thread| Session::by_thread(paths, inventory, thread))
        .filter(|session| session.agent.target == agent.target)
        .and_then(|session| Uuid::parse_str(&session.native_id).ok())
        .ok_or(
            "Could not verify Claude Code's conversation. Check its Workbench hooks and retry.",
        )?;
    let model = settings["model"]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or("Claude Code did not show its active model. Check the setup terminal and retry.")?;
    let executable = Path::new(&fingerprint.fingerprint.executable);
    if !executable.is_absolute()
        || !(executable.file_name().is_some_and(|name| name == "claude")
            || process::is_versioned_claude(executable))
    {
        return Err("The running Claude Code native executable could not be verified.".into());
    }
    let mut keys = vec![
        "HOME",
        "PATH",
        "CLAUDE_CONFIG_DIR",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_STATE_HOME",
        "XDG_CACHE_HOME",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
    ];
    keys.extend_from_slice(CLAUDE_AUTH_ENV);
    let environment = process::agent_environment(fingerprint, &keys)
        .ok_or("The Claude Code startup process changed.")?;
    let mut command = crate::command::new(&fingerprint.fingerprint.executable);
    command.env_clear().envs(environment).current_dir(directory);
    let login_on_first_send = claude_account(command)?;
    Ok(ClaudeStartup {
        native_session,
        model: model.into(),
        effort: settings["effort"].as_str().map(str::to_owned),
        login_on_first_send,
    })
}

fn read_staged(
    paths: &Paths,
    server: &ServerIdentity,
    tmux_command: &Tmux,
    pane: &str,
    tool: Tool,
    directory: &str,
) -> Result<Option<StagedReadback>, String> {
    let found = tmux(
        tmux_command,
        &[
            "display-message",
            "-p",
            "-t",
            pane,
            "-F",
            "#{pane_id}|#{pane_pid}|#{pane_dead}",
        ],
    )?;
    let fields: Vec<_> = found.split('|').collect();
    let [actual, pid, "0"] = fields.as_slice() else {
        return Err("The staged coding CLI exited. Check its startup and retry.".into());
    };
    if *actual != pane {
        return Err(CHANGED.into());
    }
    let pid = pid
        .parse::<u32>()
        .map_err(|_| "The staged process could not be verified.")?;
    let inventory = snapshot(paths, server)?;
    let Some((agent, process)) = inventory.agents.iter().find_map(|agent| {
        let fingerprint = agent.process.clone()?;
        if agent.target.pane_id != pane
            || agent.stale
            || agent.exited
            || provider(agent.kind) != tool
            || (tool == Tool::Claude && fingerprint.pid != pid)
        {
            return None;
        }
        let process = AgentProcess {
            kind: agent.kind,
            fingerprint,
            resume_session_id: None,
        };
        process::is_live_agent(&process).then_some((agent, process))
    }) else {
        return Ok(None);
    };
    let Some(settings) = live_readback(
        paths,
        pane,
        directory,
        if tool == Tool::Opencode {
            process.fingerprint.pid
        } else {
            pid
        },
        tool.name(),
        tmux_command,
        LiveReadback::Switch,
    ) else {
        return Ok(None);
    };
    if settings["inputReady"] != true {
        return Ok(None);
    }
    if matches!(tool, Tool::Opencode | Tool::Pi | Tool::Dsh) && settings["authenticated"] != true {
        return Err(format!(
            "Workbench could not verify configured credentials for {}'s selected model. Check the provider and model in the setup terminal and retry.",
            label(tool)
        ));
    }
    if settings["authenticated"] == false {
        return Err(format!(
            "Check {} login in the setup terminal and retry.",
            label(tool)
        ));
    }
    let cwd = tmux(
        tmux_command,
        &["display-message", "-p", "-t", pane, "#{pane_current_path}"],
    )?;
    if fs::canonicalize(&cwd).ok().as_deref() != Some(Path::new(directory)) {
        return Err("The new CLI left the private workspace. Review the setup terminal.".into());
    }
    let startup = if tool == Tool::Claude {
        Some(claude_startup(
            paths, &inventory, agent, &process, directory, &settings,
        )?)
    } else {
        None
    };
    let conversation = workflow::observed_thread(paths, agent)
        .and_then(|thread| Session::by_thread(paths, &inventory, thread))
        .filter(|session| session.agent.target == agent.target);
    let native_agy = if tool == Tool::Antigravity && settings["transport"] == "native" {
        let proc_start = settings["procStart"].as_u64().filter(|start| {
            process.fingerprint.pid == pid && launch_process_started_at(pid) == Some(*start)
        });
        let Some(proc_start) = proc_start else {
            return Ok(None);
        };
        if settings["authenticated"] != true {
            return Err("Workbench could not verify the Antigravity account. Check login in the setup terminal and retry.".into());
        }
        let startup = if settings.get("providerId") == Some(&Value::Null)
            && settings.get("thread") == Some(&Value::Null)
            && conversation.is_none()
        {
            Some(json!({"providerId": null, "label": settings["label"],
                "effort": settings["effort"], "permission": settings["permission"]}))
        } else if conversation.as_ref().is_some_and(|session| {
            session.native_antigravity.as_ref().is_some_and(|native| {
                settings["providerId"] == native.provider_id && settings["thread"] == native.id
            })
        }) {
            None
        } else {
            return Ok(None);
        };
        Some(NativeAgyStage {
            pid,
            proc_start,
            startup,
        })
    } else {
        None
    };
    let settings_profile = if tool == Tool::Codex {
        settings["footer"]
            .as_str()
            .filter(|footer| !footer.trim().is_empty())
            .and_then(|footer| {
                let models = crate::kanban::routing::codex_models().ok()?;
                crate::kanban::routing::parse_codex_footer(footer, &models)
            })
    } else {
        None
    };
    Ok(Some(StagedReadback {
        key: tmux(tmux_command, &["display-message", "-p", "-t", pane, KEY])?,
        thread: conversation.map(|session| session.thread),
        profile: switching::DestinationProfile {
            cli: tool.name().into(),
            model: settings_profile
                .as_ref()
                .map(|profile| profile.model.clone())
                .or_else(|| settings["model"].as_str().map(str::to_owned)),
            effort: settings_profile
                .as_ref()
                .map(|profile| profile.effort.clone())
                .or_else(|| settings["effort"].as_str().map(str::to_owned)),
            speed: settings_profile.map(|profile| profile.speed),
        },
        claude: startup,
        native_agy,
        permission: permission::observed(tool, &settings),
    }))
}

fn ready(
    paths: &Paths,
    server: &ServerIdentity,
    tmux_command: &Tmux,
    pane: &str,
    tool: Tool,
    directory: &str,
) -> Result<StagedReadback, String> {
    let deadline = Instant::now() + Duration::from_secs(18);
    let mut error = None;
    while Instant::now() < deadline {
        match read_staged(paths, server, tmux_command, pane, tool, directory) {
            Ok(Some(readback))
                if readback.thread.is_some() || tool == Tool::Codex
                    || readback.native_agy.as_ref().is_some_and(|stage| stage.startup.is_some()) =>
            {
                return Ok(readback);
            }
            Ok(Some(_)) => error = Some("Workbench could not verify the new conversation. Check the CLI's Workbench startup hooks or setup prompts, then retry.".into()),
            Ok(None) => {}
            Err(reason) => error = Some(reason),
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    Err(error.unwrap_or_else(|| "The new CLI did not show a verified ready input. The original Agent remains in place. Check login or startup on this machine.".into()))
}

fn result(
    tmux_command: &Tmux,
    journal: &Journal,
    request: Uuid,
    directory: &Path,
) -> Result<Option<Value>, String> {
    let (Some(pane), Some(key)) = (&journal.replacement, &journal.replacement_key) else {
        return Ok(None);
    };
    let format = format!("#{{session_id}}|#{{window_id}}|{KEY}|#{{{MARKER}}}");
    let found = tmux(
        tmux_command,
        &["display-message", "-p", "-t", pane, &format],
    )?;
    if found != format!("{}|{}|{}|{request}", journal.session, journal.window, key) {
        return Ok(None);
    }
    let previous = tmux(
        tmux_command,
        &[
            "display-message",
            "-p",
            "-t",
            &journal.source.pane,
            &format!("{KEY}|#{{session_name}}"),
        ],
    )
    .ok()
    .and_then(|value| {
        let (identity, name) = value.split_once('|')?;
        (identity == journal.source.key).then(|| name.to_owned())
    });
    let mut response = json!({"paneId": pane, "paneKey": key, "provider": journal.provider,
        "previousPaneId": journal.source.pane, "previousSession": previous});
    if journal.provider == Tool::Claude {
        let startup: Option<ClaudeStartup> =
            crate::state_file::read(&directory.join("startup.json"))?;
        if let Some(startup) = startup {
            response["startup"] = json!(startup);
        }
    }
    if let Some(mode) =
        crate::state_file::read::<Option<permission::Mode>>(&directory.join("permission.json"))?
    {
        response["permission"] = json!(mode);
    }
    Ok(Some(response))
}

fn finish_transfer(
    paths: &Paths,
    server: &ServerIdentity,
    tmux_command: &Tmux,
    directory: &Path,
    request: Uuid,
    mut response: Value,
    board: Option<&switching::Guard>,
) -> Result<Value, String> {
    let intent: Option<switching::Intent> =
        crate::state_file::read(&directory.join("transfer.json"))?;
    let handoff: Option<MessageEnvelope> =
        crate::state_file::read(&directory.join("handoff.json"))?;
    let pane = response["paneId"].as_str().ok_or(CHANGED)?.to_owned();
    let mut complete = || -> Result<(), String> {
        if let Some(intent) = &intent {
            let agents = snapshot(paths, server)?;
            if !Session::by_thread(paths, &agents, intent.target)
                .is_some_and(|session| session.agent.target.pane_id == intent.pane)
            {
                return Err("Workbench is waiting for the replacement's verified conversation before moving the task.".into());
            }
            let acquired;
            let board = match board {
                Some(board) => board,
                None => {
                    acquired = switching::lock(paths, &intent.tasks)?;
                    &acquired
                }
            };
            response["transfer"] = json!(board.commit(paths, directory, request, intent)?);
        }
        if let Some(handoff) = &handoff {
            response["handoff"] = handoff::deliver(paths, server, &pane, handoff)?;
        }
        if intent.is_some() || handoff.is_some() {
            tmux(
                tmux_command,
                &["set-option", "-p", "-t", &pane, LAUNCH_STATE, "complete"],
            )?;
        }
        Ok(())
    };
    match complete() {
        Ok(()) => Ok(response),
        Err(reason) => Ok(json!({ "transferPending": true,
            "setupPaneId": pane,
            "previousSession": response["previousSession"], "reason": reason })),
    }
}

fn waiting_for_source() -> Value {
    json!({"waitingForSource": true,
        "reason": "Waiting for the current Agent to finish its turn. The original terminal and task stay in place until the transfer is ready."})
}

fn save(path: &std::path::Path, journal: &Journal) -> Result<(), String> {
    crate::state_file::update(path, |stored: &mut Option<Journal>| {
        *stored = Some(journal.clone());
        Ok(())
    })
}

fn apply(
    paths: &Paths,
    server: &ServerIdentity,
    tmux_command: &Tmux,
    input: Switch,
) -> Result<Value, String> {
    let Switch {
        target,
        provider: tool,
        review,
        request_id,
        profile_review,
        handoff_protocol,
        model,
    } = input;
    if !TARGETS.contains(&tool) || request_id.is_nil() {
        return Err("Choose an available coding CLI.".into());
    }
    if handoff_protocol.is_some_and(|version| version != 1) {
        return Err("The Workbench switch handoff protocol is unsupported on this machine.".into());
    }
    if let Some(model) = model.as_deref() {
        if tool != Tool::Codex {
            return Err("Choose a Codex target for the selected model.".into());
        }
        crate::status_menu::parse_launch_model(model)?;
    }
    let path = journal_path(paths, request_id);
    let directory = path.parent().unwrap_or_else(|| std::path::Path::new("."));
    private_dir(directory)?;
    let _request = crate::state_file::try_lock(&directory.join("request.lock"))
        .map_err(|_| "This switch is already in progress.")?;
    let saved: Option<Journal> = crate::state_file::read(&path)?;
    let model_path = directory.join("model.json");
    let saved_model: Option<String> = crate::state_file::read(&model_path)?;
    if (saved.is_some() || saved_model.is_some()) && saved_model != model {
        return Err("This switch request belongs to another model selection.".into());
    }
    if saved.is_none() && saved_model.is_none() && model.is_some() {
        crate::state_file::update(&model_path, |stored: &mut Option<String>| {
            *stored = model.clone();
            Ok(())
        })?;
    }
    if let Some(journal) = &saved {
        if journal.source != target || journal.provider != tool || journal.review != review {
            return Err("This switch request belongs to another selection.".into());
        }
        if let Some(result) = result(tmux_command, journal, request_id, directory)? {
            return finish_transfer(
                paths,
                server,
                tmux_command,
                directory,
                request_id,
                result,
                None,
            );
        }
    }

    let original = source(paths, server, tmux_command, &target)?;
    blocked(paths, server, tmux_command, &original)?;
    if !live_helper_supports("switchPermissionReadback") {
        return Err(
            "Update the Workbench startup reader to verify permissions before switching.".into(),
        );
    }
    let source_mode = permission::source_mode(paths, tmux_command, &original);
    let preview = task_preview(paths, server, &original)?;
    let consent_path = directory.join("reviewed-tasks.json");
    let reviewed: Vec<u64> = if saved.is_some() {
        crate::state_file::read(&consent_path)?
    } else {
        preview.tasks.clone()
    };
    if review != review_for(&original, &reviewed, source_mode)?
        || (provider(original.agent.kind) == tool && tool != Tool::Codex)
        || preview.tasks.iter().any(|id| !reviewed.contains(id))
    {
        return Err(CHANGED.into());
    }
    if working(&original) {
        return Ok(waiting_for_source());
    }
    let mode = permission::confirm_source(paths, tmux_command, &original, &target.key)?;
    permission::require_target(tool, mode, original.role.is_expert())?;
    provider_status(paths, tmux_command, tool)?;
    crate::state_file::update(
        &directory.join("permission.json"),
        |stored: &mut Option<permission::Mode>| {
            if stored.is_some_and(|stored| stored != mode) {
                return Err(
                    "The active source permission changed. Review the switch again.".into(),
                );
            }
            *stored = Some(mode);
            Ok(())
        },
    )?;
    if saved.is_none() && !reviewed.is_empty() {
        crate::state_file::update(&consent_path, |ids: &mut Vec<u64>| {
            *ids = reviewed.clone();
            Ok(())
        })?;
    }
    let archive = archive_name(request_id);
    if staged_session(tmux_command, &archive)?.is_some() {
        return Err(
            "A previous switch session already exists. Inspect the retained terminal.".into(),
        );
    }
    let mut journal = saved.unwrap_or_else(|| Journal {
        source: target.clone(),
        session: original.role.session.clone(),
        window: original.role.window.clone(),
        direction: original.direction,
        owner: original.role.is_expert(),
        provider: tool,
        review,
        replacement: None,
        replacement_key: None,
    });
    let workspace = directory.join("workspace");
    private_dir(&workspace)?;
    let workspace = fs::canonicalize(workspace).map_err(|error| error.to_string())?;
    if matches!(tool, Tool::Claude | Tool::Traex | Tool::Opencode) {
        private_repository(&workspace)?;
    }
    handoff::install_role(&workspace, journal.owner)?;
    let workspace = workspace.to_str().ok_or("Invalid switch workspace path.")?;
    let profile = LaunchSettings::switch_profile(tool)
        .with_switch_yolo(mode == permission::Mode::Yolo)
        .with_switch_model(model.clone());
    let command = direction_command(paths, "", "", &profile)?;
    save(&path, &journal)?;
    let (stage_session, replacement) = stage(
        tmux_command,
        &original,
        request_id,
        tool,
        workspace,
        &command,
    )?;
    if journal
        .replacement
        .as_ref()
        .is_some_and(|pane| *pane != replacement)
    {
        return Err("The staged terminal changed. The original Agent remains in place.".into());
    }
    journal.replacement = Some(replacement.clone());
    save(&path, &journal)?;
    let mut staged = match ready(paths, server, tmux_command, &replacement, tool, workspace) {
        Ok(readback) => readback,
        Err(reason) => return Ok(json!({ "setupPaneId": replacement, "reason": reason })),
    };
    let key = staged.key.clone();
    if journal
        .replacement_key
        .as_ref()
        .is_some_and(|saved| *saved != key)
    {
        return Err("The staged CLI process changed. The original Agent remains in place.".into());
    }
    journal.replacement_key = Some(key.clone());
    save(&path, &journal)?;

    let _direction = lock(paths, server)?;
    let current = source(paths, server, tmux_command, &target)?;
    if current.review != original.review {
        return Err(CHANGED.into());
    }
    blocked(paths, server, tmux_command, &current)?;
    if working(&current) {
        return Ok(waiting_for_source());
    }
    if permission::confirm_source(paths, tmux_command, &current, &target.key)? != mode {
        return Err("The active source permission changed. Review the switch again.".into());
    }
    let board = switching::lock(paths, &reviewed)?;
    let _source = auto_close::lock_executor(paths, original.thread)?;
    let plan = board.verify(
        paths,
        current.direction,
        current.thread,
        journal.owner,
        &reviewed,
    )?;
    let identity = tmux(
        tmux_command,
        &["display-message", "-p", "-t", &target.pane, IDENTITY],
    )?;
    let (_transaction, input_guard) = auto_close::guard_switch(
        paths,
        server,
        tmux_command,
        &target.pane,
        current.direction,
        &identity,
    )?;
    let Some(readback) = read_staged(paths, server, tmux_command, &replacement, tool, workspace)?
        .filter(|readback| {
            readback.key == staged.key
                && readback.native_agy == staged.native_agy
                && staged
                    .thread
                    .is_none_or(|thread| readback.thread == Some(thread))
        })
    else {
        return Ok(json!({"setupPaneId": replacement,
            "reason": "The new Agent's setup changed. Review its terminal and confirm again."}));
    };
    staged = readback;
    if model.is_some() && staged.profile.model != model {
        return Ok(json!({"setupPaneId": replacement,
            "reason": "The replacement did not confirm the selected model. Check the setup terminal."}));
    }
    if mode == permission::Mode::Manual
        && matches!(
            staged.permission,
            Some(permission::Mode::Automatic | permission::Mode::Plan)
        )
        && let Some(native) = staged.native_agy.as_mut()
    {
        // AGY can inherit its last mode and does not accept `--mode default`.
        // Use the native selector while the private replacement is still empty.
        let input = native.input(&replacement, workspace);
        if let Some(startup) = native.startup.as_mut()
            && input
                .request(paths, tmux_command, "nativeAgyManual", None, Some(startup))
                .is_some_and(|settings| settings["permission"] == "default")
        {
            staged.permission = Some(permission::Mode::Manual);
            startup["permission"] = json!("default");
        }
    }
    let effective = if tool == Tool::Codex {
        permission::codex_probe(paths, tmux_command, &replacement, &key)
    } else {
        staged.permission
    };
    if effective != Some(mode) {
        return Ok(json!({"setupPaneId": replacement,
            "reason": "The replacement did not confirm the permission mode of the original session. Check the setup terminal and retry the same switch."}));
    }
    if staged.thread == Some(current.thread) {
        return Err("The replacement opened the original conversation. Start a separate session and review the switch again.".into());
    }
    if let Some(startup) = staged.claude {
        // Older Core versions can still read the switch journal after rollback.
        crate::state_file::update(
            &directory.join("startup.json"),
            |value: &mut Option<ClaudeStartup>| {
                *value = Some(startup);
                Ok(())
            },
        )?;
    }
    if plan.graded {
        let approval = launch_fingerprint(
            (
                request_id,
                &target,
                &key,
                &plan.tasks,
                &staged.profile,
                mode,
            ),
            None,
        )?;
        if profile_review.as_deref() != Some(&approval) {
            return Ok(json!({"profileReview": approval, "profile": staged.profile}));
        }
    }
    let tasks = board.handoff_tasks(paths, current.direction, &plan.tasks, journal.owner)?;
    let handoff_path = directory.join("handoff.json");
    let prior: Option<MessageEnvelope> = crate::state_file::read(&handoff_path)?;
    let prime = (tool == Tool::Codex || staged.native_agy.is_some())
        && (staged.thread.is_none()
            || prior.is_some_and(|message| message.header.recipient.thread.is_none()));
    let thread = if prime {
        let envelope = handoff::prepare(&handoff_path, &current, None, tmux_command, &tasks)?;
        let verified = if let Some(native) = staged.native_agy.as_ref() {
            let input = native.input(&replacement, workspace);
            handoff::prime_native_agy(
                paths,
                tmux_command,
                &input,
                &key,
                native.startup.as_ref(),
                &envelope,
            )
        } else {
            handoff::prime_codex(paths, server, tmux_command, &replacement, &key, &envelope)
        };
        match verified {
            Ok(thread) if thread != current.thread => thread,
            Ok(_) => return Err(CHANGED.into()),
            Err(reason) => return Ok(json!({ "setupPaneId": replacement, "reason": reason })),
        }
    } else {
        staged.thread.ok_or(
            "The replacement's verified conversation is unavailable. Finish its setup and retry.",
        )?
    };
    if journal.owner
        && let Some(native) = staged.native_agy.as_ref()
    {
        let inventory = snapshot(paths, server)?;
        let input = native.input(&replacement, workspace);
        let Some(session) = Session::by_thread(paths, &inventory, thread)
            .filter(|session| {
                session.agent.target.pane_id == replacement
                    && session
                        .agent
                        .process
                        .as_ref()
                        .is_some_and(|process| input.matches_process(process.pid))
            })
            .and_then(|session| session.native_antigravity)
        else {
            return Ok(json!({"setupPaneId": replacement,
                "reason": "Workbench could not verify the Antigravity conversation for Owner recovery. Check the setup terminal and retry."}));
        };
        remember_native_owner(Path::new(workspace), &session)?;
    }
    handoff::prepare(&handoff_path, &current, Some(thread), tmux_command, &tasks)?;
    let intent = if plan.tasks.is_empty() {
        None
    } else {
        let intent = switching::Intent {
            source: current.thread,
            target: thread,
            direction: current.direction,
            pane: replacement.clone(),
            profile: staged.profile,
            tasks: plan.tasks,
        };
        if let Err(reason) = board.check_intent(paths, &intent) {
            return Ok(json!({"setupPaneId": replacement, "reason": reason}));
        }
        Some(intent)
    };
    let intent_path = directory.join("transfer.json");
    if intent.is_some() || crate::state_db::exists(&intent_path).map_err(|e| e.to_string())? {
        crate::state_file::update(&intent_path, |saved: &mut Option<switching::Intent>| {
            *saved = intent.clone();
            Ok(())
        })?;
    }
    let guarded = source(paths, server, tmux_command, &target)?;
    if guarded.review != current.review {
        return Err(CHANGED.into());
    }
    blocked(paths, server, tmux_command, &guarded)?;
    if working(&guarded) {
        return Ok(waiting_for_source());
    }
    input_guard.check(&identity)?;
    let destination = replacement.as_str();
    tmux(
        tmux_command,
        &[
            "set-option",
            "-p",
            "-t",
            destination,
            MARKER,
            &request_id.to_string(),
        ],
    )?;
    tmux(
        tmux_command,
        &[
            "set-option",
            "-p",
            "-t",
            destination,
            LAUNCH_STATE,
            "switching",
        ],
    )?;
    if journal.owner {
        tmux(
            tmux_command,
            &[
                "set-option",
                "-p",
                "-t",
                destination,
                EXPERT_OPTION,
                &journal.direction.to_string(),
                ";",
                "set-option",
                "-p",
                "-t",
                destination,
                "remain-on-exit",
                "on",
            ],
        )?;
    }
    let equal = |name: &str, expected: &str| format!("#{{==:{name},{expected}}}");
    let all = |conditions: &[String]| {
        conditions.iter().fold("1".to_owned(), |left, right| {
            format!("#{{&&:{left},{right}}}")
        })
    };
    let stage_guard = all(&[
        equal(KEY, &key),
        equal("#{session_id}", &stage_session),
        equal("#{pane_dead}", "0"),
        equal("#{pane_in_mode}", "0"),
        equal("#{window_active_clients}", "0"),
    ]);
    let source_guard = all(&[
        equal(KEY, &target.key),
        equal("#{window_id}", &journal.window),
        equal("#{pane_input_off}", "1"),
        equal("#{window_active_clients}", "0"),
        equal("#{pane_in_mode}", "0"),
        equal("#{window_linked}", "0"),
        equal("#{pane_dead}", "0"),
        equal("#{session_id}", &journal.session),
        equal(
            "#{@workbench_executor_close_guard}",
            &input_guard.token.to_string(),
        ),
    ]);
    let rename = format!(
        "rename-session -t {stage_session} {}",
        shell_quote(&archive)
    );
    let swap = format!(
        "swap-pane -d -s {destination} -t {} ; {rename}",
        target.pane
    );
    let guarded_swap = format!(
        "if-shell -F -t {} {} {}",
        target.pane,
        shell_quote(&source_guard),
        shell_quote(&swap)
    );
    let swap_result = tmux(
        tmux_command,
        &[
            "if-shell",
            "-F",
            "-t",
            destination,
            &stage_guard,
            &guarded_swap,
        ],
    );
    let physical = result(tmux_command, &journal, request_id, directory)?
        .ok_or_else(|| swap_result.err().unwrap_or_else(|| CHANGED.into()))?;
    finish_transfer(
        paths,
        server,
        tmux_command,
        directory,
        request_id,
        physical,
        Some(&board),
    )
}

pub fn run(paths: &Paths, server: &ServerIdentity, request: Request) -> Result<Value, String> {
    let tmux_command = Tmux::new(server.clone());
    match request {
        Request::Options { target } => options(paths, server, &tmux_command, target),
        Request::Switch { input } => {
            if !legacy_web_caller() {
                return Err("Confirm the switch from the Workbench Web Agent menu.".into());
            }
            apply(paths, server, &tmux_command, input)
        }
    }
}

pub(super) fn saved_profile(
    paths: &Paths,
    tmux_command: &Tmux,
    pane: &str,
    direction: &str,
) -> Result<Option<(LaunchSettings, std::path::PathBuf)>, String> {
    let marker = tmux(tmux_command, &["show-options", "-pqv", "-t", pane, MARKER])?;
    if marker.is_empty() {
        return Ok(None);
    }
    let request = Uuid::parse_str(&marker).map_err(|_| "Invalid Agent switch marker.")?;
    let path = journal_path(paths, request);
    let journal: Option<Journal> = crate::state_file::read(&path)?;
    let journal = journal
        .filter(|journal| {
            journal.owner
                && journal.direction.to_string() == direction
                && journal.replacement.as_deref() == Some(pane)
        })
        .ok_or("The switched Owner profile is unavailable.")?;
    let mode: Option<permission::Mode> =
        crate::state_file::read(&path.with_file_name("permission.json"))?;
    let model: Option<String> = crate::state_file::read(&path.with_file_name("model.json"))?;
    let profile = LaunchSettings::switch_profile(journal.provider)
        .with_switch_yolo(mode == Some(permission::Mode::Yolo))
        .with_switch_model(model);
    Ok(Some((profile, path.with_file_name("workspace"))))
}
