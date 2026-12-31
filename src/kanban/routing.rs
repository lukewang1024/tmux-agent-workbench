use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Write};
use std::process::Stdio;
use std::time::Duration;

use clap::{Args, ValueEnum};

use sha2::{Digest, Sha256};

use super::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, ValueEnum)]
#[serde(rename_all = "lowercase")]
pub enum Tier {
    Luna,
    Terra,
    Sol,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Source {
    Explicit,
    Direction,
    Machine,
    DirectionScene,
    #[default]
    Global,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Profile {
    pub cli: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub effort: String,
    #[serde(default)]
    pub speed: String,
}

impl Profile {
    fn codex(model: &str, effort: &str) -> Self {
        Self {
            cli: "codex".into(),
            model: model.into(),
            effort: effort.into(),
            speed: "standard".into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Policy {
    #[serde(skip)]
    pub(crate) matrix: direction::dispatch_models::Matrix,
    pub luna: Profile,
    pub terra: Profile,
    pub sol: Profile,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            matrix: Default::default(),
            luna: Profile::codex("gpt-6-luna", "medium"),
            terra: Profile::codex("gpt-6.1-terra", "high"),
            sol: Profile::codex("gpt-6.2-sol", "high"),
        }
    }
}

impl Policy {
    pub(crate) fn load(paths: &Paths) -> Result<Self, String> {
        let mut policy = crate::config::Config::load(&paths.config_file())
            .map_err(|error| error.to_string())?
            .dispatch;
        policy.matrix = direction::dispatch_models::Matrix::load(paths)?;
        Ok(policy)
    }

    pub(crate) fn profile(&self, tier: Tier) -> &Profile {
        match tier {
            Tier::Luna => &self.luna,
            Tier::Terra => &self.terra,
            Tier::Sol => &self.sol,
        }
    }
}

pub(crate) fn validate_launch_profile(profile: &Profile) -> Result<(), String> {
    if profile.cli != "codex" || !supports_model(&codex_models()?, profile) {
        return Err(format!(
            "this node does not advertise {} / {} / {}; choose an available CLI, model and thinking level",
            profile.cli, profile.model, profile.effort
        ));
    }
    if !matches!(profile.speed.as_str(), "standard" | "fast" | "ultrafast") {
        return Err(format!(
            "launch speed {} is unavailable; choose standard, fast or ultrafast",
            profile.speed
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, Args, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    /// Recommended tier for the next stage of this task.
    #[arg(long, value_enum)]
    tier: Tier,
    /// Why the next stage fits the recommended tier.
    #[arg(long)]
    reason: String,
    /// Select an explicit model instead of the recommendation.
    #[arg(long, requires = "cli")]
    model: Option<String>,
    #[arg(long, requires = "override_reason")]
    cli: Option<String>,
    #[arg(long, requires = "cli")]
    effort: Option<String>,
    #[arg(long, requires = "cli")]
    speed: Option<String>,
    #[arg(long, requires = "cli")]
    override_reason: Option<String>,
    /// Direction-settings revision returned by preview.
    #[arg(long)]
    pub(super) expected_defaults_revision: Option<u64>,
    /// Selection identifier returned by preview.
    #[arg(long)]
    pub(super) expected_selection: Option<String>,
    /// Optional Agent Team scene for this dispatch.
    #[arg(long)]
    scene: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Plan {
    pub tier: Tier,
    pub reason: String,
    pub recommended: Profile,
    pub selected: Profile,
    #[serde(default)]
    pub source: Source,
    #[serde(default)]
    pub defaults_revision: u64,
    #[serde(default)]
    pub(super) require_account: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scene: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub override_reason: Option<String>,
}

impl Plan {
    pub(super) fn selection_key(&self) -> Result<String, String> {
        serde_json::to_vec(self)
            .map(|bytes| format!("{:x}", Sha256::digest(bytes)))
            .map_err(|error| error.to_string())
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub(super) struct ResolutionRequest {
    pub direction: Uuid,
    pub settings: direction::executor_defaults::Settings,
    pub choice: Choice,
}

impl Choice {
    pub(super) fn scene_requested(&self) -> bool {
        self.scene.is_some()
    }

    pub(super) fn plan(
        &self,
        policy: &Policy,
        machine_cli: Option<crate::status_menu::Tool>,
        settings: &direction::executor_defaults::Settings,
        direction: Uuid,
        role: direction::executor_defaults::MemberRole,
    ) -> Result<Plan, String> {
        let requested = self.explicit()?;
        let selection = settings.resolve(
            policy,
            machine_cli,
            direction,
            role,
            self.tier,
            self.scene.as_deref(),
            requested.as_ref().map(|(profile, _)| profile),
        )?;
        let override_reason = requested.map(|(_, reason)| reason);
        Ok(Plan {
            tier: self.tier,
            reason: text(&self.reason, 1000, "a dispatch reason")?,
            recommended: selection.recommended,
            selected: selection.selected,
            source: selection.source,
            defaults_revision: selection.revision,
            require_account: selection.strict,
            scene: selection.scene,
            override_reason,
        })
    }

    pub(super) fn explicit_cli_requested(&self) -> bool {
        self.cli.is_some()
    }

    fn explicit(&self) -> Result<Option<(Profile, String)>, String> {
        let optional = |value: &Option<String>, max, label| {
            value
                .as_deref()
                .filter(|value| !value.is_empty())
                .map(|value| text(value, max, label))
                .transpose()
                .map(|value| value.unwrap_or_default())
        };
        match (&self.cli, &self.override_reason) {
            (Some(cli), Some(reason)) => {
                let profile = Profile {
                    cli: text(cli, 40, "a CLI")?,
                    model: optional(&self.model, 128, "a model")?,
                    effort: optional(&self.effort, 24, "a thinking level")?,
                    speed: optional(&self.speed, 24, "a speed")?,
                };
                if profile.cli == "codex"
                    && (profile.model.is_empty()
                        || profile.effort.is_empty()
                        || profile.speed.is_empty())
                {
                    return Err("A Codex override requires model, thinking level and speed.".into());
                }
                Ok(Some((profile, text(reason, 1000, "an override reason")?)))
            }
            (None, None)
                if self.model.is_none() && self.effort.is_none() && self.speed.is_none() =>
            {
                Ok(None)
            }
            _ => Err("An override requires a CLI and a reason.".into()),
        }
    }

    pub(super) fn matches_recorded(&self, plan: &Plan) -> Result<bool, String> {
        if let Some(key) = &self.expected_selection
            && *key != plan.selection_key()?
        {
            return Ok(false);
        }
        self.matches_plan_request(plan)
    }

    pub(super) fn matches_plan_request(&self, plan: &Plan) -> Result<bool, String> {
        let same_override = match self.explicit()? {
            Some((profile, reason)) => {
                plan.selected == profile && plan.override_reason.as_ref() == Some(&reason)
            }
            None => plan.override_reason.is_none(),
        };
        Ok(same_override
            && self.tier == plan.tier
            && self.reason.trim() == plan.reason
            && self.scene == plan.scene
            && self
                .expected_defaults_revision
                .is_none_or(|revision| revision == plan.defaults_revision))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ValueEnum)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Assign,
    Reassign,
    Resume,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Receipt {
    #[serde(flatten)]
    pub plan: Plan,
    pub actual: Profile,
    pub action: Action,
    pub node: String,
    pub thread: Uuid,
    pub pane: String,
    pub request_id: Uuid,
    pub from_revision: u64,
    pub previous_tier: Option<Tier>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_executor: Option<Executor>,
}

#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct Model {
    id: String,
    label: String,
    efforts: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub(super) struct Target {
    pub executor: Executor,
    models: Vec<Model>,
    actual: Option<Profile>,
    idle: bool,
    #[serde(default = "legacy_provider")]
    provider: String,
    #[serde(default)]
    account_verified: bool,
    #[serde(default)]
    pub(super) role: direction::executor_defaults::MemberRole,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) resolved: Option<Plan>,
}

fn legacy_provider() -> String {
    "codex".into()
}

impl Target {
    pub fn inspect(
        paths: &Paths,
        server: &ServerIdentity,
        _direction: Option<Uuid>,
        pane: &str,
    ) -> Result<Self, String> {
        // Resolve placement from the live recipient, never from the card creator.
        let executor = direction::verified_kanban_executor(paths, server, None, pane)?;
        let direction = executor.direction;
        let agent = direction::verified_dispatch_agent(paths, server, pane, executor.thread)?;
        let provider = agent.kind;
        let role = direction::executor_member_role(server, pane)?;
        if provider != crate::model::AgentKind::Codex {
            let (cli, actual, idle) =
                direction::provider_dispatch_profile(paths, server, &agent, executor.thread);
            return Ok(Self {
                executor,
                provider: cli.into(),
                models: Vec::new(),
                account_verified: actual.is_some(),
                actual,
                idle,
                role,
                resolved: None,
            });
        }
        let models = codex_models()?;
        let (verified, idle, footer) =
            direction::dispatch_executor_screen(paths, server, direction, pane)?;
        if executor.thread != verified.thread || executor.direction != verified.direction {
            return Err(
                "the Executor changed while checking its model; refresh and try again".into(),
            );
        }
        let actual = parse_codex_footer(&footer, &models);
        Ok(Self {
            executor: verified,
            models,
            actual,
            idle,
            provider: legacy_provider(),
            account_verified: direction::dispatch_agent_login(&agent),
            role,
            resolved: None,
        })
    }

    fn issue(&self, plan: &Plan) -> Option<&'static str> {
        let selected = &plan.selected;
        if selected.cli != self.provider {
            return Some(
                "The selected Executor uses a different CLI. Choose a matching Executor or explicitly override the CLI.",
            );
        }
        if plan.require_account && !self.account_verified {
            return Some(
                "The target node could not verify this Executor's account or live CLI settings. Choose a verified Executor or update the node.",
            );
        }
        let Some(actual) = self.actual.as_ref() else {
            return Some(
                "could not verify the Executor's live model and settings on the target node",
            );
        };
        if selected.cli == "codex" {
            if !supports_model(&self.models, selected)
                || !matches!(
                    selected.speed.as_str(),
                    "standard" | "fast" | "ultrafast" | "flex"
                )
            {
                return Some(
                    "the target node does not advertise this model and thinking level; choose an available combination",
                );
            }
            if actual != selected {
                return Some(
                    "the Executor's live model, thinking level and speed must match the selection; update its settings or choose a matching Executor",
                );
            }
        } else if !direction::matches_dispatch_profile(actual, selected) {
            return Some(
                "The Executor's verified model and settings differ from the selection. Choose a matching Executor or override the model.",
            );
        }
        None
    }

    pub fn preview(&self, plan: &Plan, action: Action) -> Result<Value, String> {
        Ok(json!({
            "plan": plan,
            "selectionKey": plan.selection_key()?,
            "target": self.executor,
            "models": self.models,
            "provider": self.provider,
            "actual": self.actual,
            "ready": self.issue(plan).is_none(),
            "issue": self.issue(plan),
            "queuesAssignment": action != Action::Resume,
            "busy": !self.idle,
        }))
    }

    pub fn verify(&self, plan: &Plan) -> Result<Profile, String> {
        match self.issue(plan) {
            Some(issue) => Err(issue.into()),
            None => self
                .actual
                .clone()
                .ok_or_else(|| "the live Executor profile is unavailable".into()),
        }
    }
}

fn supports_model(models: &[Model], profile: &Profile) -> bool {
    models
        .iter()
        .any(|model| model.id == profile.model && model.efforts.contains(&profile.effort))
}

pub(crate) fn codex_models() -> Result<Vec<Model>, String> {
    codex_models_with(&[])
}

pub(crate) fn traex_models() -> Result<Vec<Model>, String> {
    traex_models_with(&[])
}

pub(crate) fn codex_models_with(env: &[(String, String)]) -> Result<Vec<Model>, String> {
    app_server_models("codex", &[], env)
}

pub(crate) fn traex_models_with(env: &[(String, String)]) -> Result<Vec<Model>, String> {
    app_server_models("traex", &["--listen", "stdio://"], env)
}

pub(crate) fn claude_models() -> Result<Vec<Model>, String> {
    live_provider_models("--claude-models", "Claude Code")
}

pub(crate) fn antigravity_models() -> Result<Vec<Model>, String> {
    live_provider_models("--agy-models", "Antigravity")
}

pub(crate) fn antigravity_model_label(id: &str) -> Option<String> {
    if id.is_empty() {
        return None;
    }
    antigravity_models()
        .ok()?
        .into_iter()
        .find(|model| model.id == id)
        .map(|model| model.label)
}

pub(crate) fn live_provider_models(
    command_arg: &str,
    provider: &str,
) -> Result<Vec<Model>, String> {
    let helper = direction::live_readback_helper()
        .ok_or("The target node is missing the Executor settings reader.")?;
    let node = std::env::var("TMUX_AGENT_WORKBENCH_NODE").unwrap_or_else(|_| "node".into());
    let mut command = crate::command::new(&node);
    command.arg(helper).arg(command_arg);
    crate::manager_session::command_output(&mut command, Duration::from_secs(7))
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| serde_json::from_slice::<Vec<Model>>(&output.stdout).ok())
        .filter(|models| !models.is_empty())
        .ok_or_else(|| format!("could not read the target node's live {provider} model catalog"))
}

pub(crate) fn validate_provider_model(profile: &Profile, models: &[Model]) -> Result<(), String> {
    let supported = if profile.model.is_empty() {
        profile.effort.is_empty()
    } else {
        models.iter().any(|model| {
            model.id == profile.model
                && (profile.effort.is_empty() || model.efforts.contains(&profile.effort))
        })
    };
    if !supported {
        return Err(format!(
            "The target node does not advertise {} / {} / {}. Choose an available model and thinking level.",
            profile.cli, profile.model, profile.effort,
        ));
    }
    Ok(())
}

fn app_server_models(
    cli: &str,
    options: &[&str],
    env: &[(String, String)],
) -> Result<Vec<Model>, String> {
    let unavailable = || format!("could not read the target node's live {cli} model catalog");
    let mut command = if env.is_empty() {
        crate::command::new(cli)
    } else {
        direction::queue_command(cli, env)
    };
    let mut child = command
        .arg("app-server")
        .args(options)
        .args(["-c", "mcp_servers={}", "-c", "features.hooks=false"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| unavailable())?;
    let mut input = child.stdin.take().expect("piped stdin");
    let output = child.stdout.take().expect("piped stdout");
    let (send, receive) = std::sync::mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let result = (|| -> Option<Vec<Model>> {
            fn send(input: &mut impl Write, message: Value) -> Option<()> {
                writeln!(input, "{message}").ok()
            }
            send(
                &mut input,
                json!({
                "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
                        "clientInfo": { "name": "tmux-agent-workbench", "version": env!("CARGO_PKG_VERSION") },
                    }
                }),
            )?;
            for line in BufReader::new(output).lines().take(512) {
                let Ok(reply) = serde_json::from_str::<Value>(&line.ok()?) else {
                    continue;
                };
                match reply["id"].as_u64() {
                    Some(1) if reply.get("result").is_some() => {
                        send(
                            &mut input,
                            json!({ "jsonrpc": "2.0", "method": "initialized" }),
                        )?;
                        send(
                            &mut input,
                            json!({ "jsonrpc": "2.0", "id": 2, "method": "model/list", "params": { "limit": 200 } }),
                        )?;
                    }
                    Some(1) => return None,
                    Some(2) => {
                        return Some(
                            reply["result"]["data"]
                                .as_array()?
                                .iter()
                                .filter_map(|model| {
                                    if model["hidden"].as_bool() == Some(true) {
                                        return None;
                                    }
                                    let id =
                                        model["model"].as_str().or_else(|| model["id"].as_str())?;
                                    let label = model["displayName"].as_str().unwrap_or(id);
                                    let efforts = model["supportedReasoningEfforts"]
                                        .as_array()
                                        .into_iter()
                                        .flatten()
                                        .filter_map(|effort| {
                                            effort["reasoningEffort"]
                                                .as_str()
                                                .or_else(|| effort.as_str())
                                                .map(str::to_owned)
                                        })
                                        .collect();
                                    Some(Model {
                                        id: id.into(),
                                        label: label.into(),
                                        efforts,
                                    })
                                })
                                .collect(),
                        );
                    }
                    _ => {}
                }
            }
            None
        })();
        let _ = send.send(result);
    });
    let models = receive.recv_timeout(Duration::from_secs(4)).ok().flatten();
    let _ = child.kill();
    let _ = child.wait();
    models
        .filter(|models| !models.is_empty())
        .ok_or_else(unavailable)
}

fn dispatch_release_helper(executable: &Path, web_dir: Option<&Path>) -> Option<PathBuf> {
    executable
        .ancestors()
        .skip(1)
        .take(3)
        .map(|root| root.join("web/dispatch-release.mjs"))
        .chain(
            web_dir
                .filter(|path| path.is_absolute())
                .map(|path| path.join("dispatch-release.mjs")),
        )
        .find(|path| path.is_file())
}

pub(crate) fn require_empty_codex_queue(socket: &Path, thread: Uuid) -> Result<(), String> {
    let unavailable = || "could not verify the current Executor's live Codex queue".to_owned();
    let executable = std::env::current_exe().map_err(|_| unavailable())?;
    let web_dir = std::env::var_os("TMUX_AGENT_WORKBENCH_WEB_DIR").map(PathBuf::from);
    let helper =
        dispatch_release_helper(&executable, web_dir.as_deref()).ok_or_else(unavailable)?;
    let node = std::env::var("TMUX_AGENT_WORKBENCH_NODE").unwrap_or_else(|_| "node".into());
    let mut command = crate::command::new(&node);
    command.arg(helper).arg(socket).arg(thread.to_string());
    let output = crate::manager_session::command_output(&mut command, Duration::from_secs(4))
        .map_err(|_| unavailable())?;
    match output.status.code() {
        Some(0) => Ok(()),
        Some(2) => Err("the current Executor still has a queued message; finish or clear its queue before reassignment".into()),
        Some(3) => Err("the current Executor's Codex thread must be live and idle before reassignment".into()),
        _ => Err(unavailable()),
    }
}

pub(crate) fn parse_codex_footer(footer: &str, models: &[Model]) -> Option<Profile> {
    fn slug(value: &str) -> String {
        value
            .split(|ch: char| ch.is_whitespace() || ch == '-')
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("-")
            .to_lowercase()
    }
    fn speed_label(value: &str) -> Option<&'static str> {
        match value
            .trim_end_matches('\u{fe0f}')
            .trim_start_matches('⚡')
            .trim()
            .to_lowercase()
            .as_str()
        {
            "normal" | "standard" => Some("standard"),
            "" | "fast" if value.starts_with('⚡') => Some("fast"),
            "fast" => Some("fast"),
            "ultrafast" => Some("ultrafast"),
            "flex" => Some("flex"),
            _ => None,
        }
    }
    for line in footer.lines().rev() {
        let segments: Vec<_> = line.split(['·', '•']).map(str::trim).collect();
        let separate_speed = segments.iter().find_map(|segment| speed_label(segment));
        // Model routing groups show their description between the model label
        // and reasoning effort: `GPT Sol · routing group max`.
        for pair in segments.windows(2) {
            for model in models.iter().filter(|model| model.id.starts_with("group/")) {
                let described_label = format!("{} · routing group", pair[0]);
                if slug(pair[0]) != slug(&model.label)
                    && slug(&described_label) != slug(&model.label)
                {
                    continue;
                }
                let Some(effort) = pair[1].strip_prefix("routing group ") else {
                    continue;
                };
                if model.efforts.iter().any(|supported| supported == effort) {
                    let mut profile = Profile::codex(&model.id, effort);
                    profile.speed = separate_speed.unwrap_or("standard").into();
                    return Some(profile);
                }
            }
        }
        for segment in segments {
            let words: Vec<_> = segment.split_whitespace().collect();
            let suffix = words.last().and_then(|word| speed_label(word));
            let suffix_words = usize::from(suffix.is_some())
                + usize::from(
                    suffix.is_some()
                        && words
                            .iter()
                            .rev()
                            .nth(1)
                            .is_some_and(|word| word.starts_with('⚡')),
                );
            let id = slug(&words[..words.len() - suffix_words].join(" "));
            for model in models {
                for label in [&model.id, &model.label] {
                    for effort in &model.efforts {
                        if id == format!("{}-{effort}", slug(label)) {
                            let mut profile = Profile::codex(&model.id, effort);
                            profile.speed = suffix.or(separate_speed).unwrap_or("standard").into();
                            return Some(profile);
                        }
                    }
                }
            }
        }
    }
    None
}

pub(super) fn stats(board: &State, actor: &Actor) -> Value {
    let mut size = 0;
    let mut receipts = 0;
    let mut transitions = 0;
    let mut upgrades = 0;
    let mut returned = 0;
    let mut reviews = 0;
    let mut combinations = BTreeMap::new();
    let mut tiers = BTreeMap::new();
    for task in board.tasks.values().filter(|task| task.visible(actor)) {
        size += 1;
        let mut previous = None;
        for event in &task.history {
            if let Some(receipt) = &event.dispatch {
                receipts += 1;
                let actual = &receipt.actual;
                *tiers.entry(receipt.plan.tier).or_insert(0) += 1;
                *combinations
                    .entry(format!(
                        "{}/{}/{}/{}",
                        actual.cli, actual.model, actual.effort, actual.speed
                    ))
                    .or_insert(0) += 1;
                if let Some(prior) = receipt.previous_tier {
                    transitions += 1;
                    upgrades += u64::from(receipt.plan.tier > prior);
                }
            }
            if previous == Some(Status::Review) && event.state != Status::Review {
                reviews += 1;
                returned += u64::from(matches!(
                    event.state,
                    Status::Todo | Status::InProgress | Status::Blocked
                ));
            }
            previous = Some(event.state);
        }
    }
    json!({
        "visibleTasks": size, "verifiedDispatches": receipts, "dispatchesByProfile": combinations,
        "dispatchesByTier": tiers, "stageTransitions": transitions, "tierUpgrades": upgrades,
        "upgradeRate": (transitions > 0).then(|| upgrades as f64 / transitions as f64),
        "reviewExits": reviews, "reviewReturns": returned,
        "reviewReturnRate": (reviews > 0).then(|| returned as f64 / reviews as f64),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(executor: &Executor, tier: Tier, idle: bool) -> Target {
        let profile = Policy::default().profile(tier).clone();
        Target {
            executor: executor.clone(),
            models: vec![Model {
                id: profile.model.clone(),
                label: "GPT fixture".into(),
                efforts: vec![profile.effort.clone()],
            }],
            actual: Some(profile),
            idle,
            provider: legacy_provider(),
            account_verified: true,
            role: direction::executor_defaults::MemberRole::Executor,
            resolved: None,
        }
    }

    #[test]
    fn resolves_the_queue_helper_in_staged_and_separately_installed_web_layouts() {
        let directory = tempfile::tempdir().unwrap();
        let package = directory.path().join("package");
        let web = package.join("web");
        std::fs::create_dir_all(&web).unwrap();
        let helper = web.join("dispatch-release.mjs");
        std::fs::write(&helper, "").unwrap();
        assert_eq!(
            dispatch_release_helper(&package.join("tmux-agent-workbench"), None),
            Some(helper.clone())
        );
        assert_eq!(
            dispatch_release_helper(&package.join("target/debug/tmux-agent-workbench"), None),
            Some(helper.clone())
        );
        let installed_core = directory
            .path()
            .join("installed/bin/tmux-agent-workbench-core");
        assert_eq!(dispatch_release_helper(&installed_core, None), None);
        assert_eq!(
            dispatch_release_helper(&installed_core, Some(&web)),
            Some(helper)
        );
    }

    #[test]
    fn footer_reads_only_complete_model_effort_and_speed_combinations() {
        let models = [
            Model {
                id: "gpt-6.1-terra".into(),
                label: "GPT-6.1 Terra".into(),
                efforts: vec!["high".into()],
            },
            Model {
                id: "gpt-6.2-sol".into(),
                label: "GPT-6.2 Sol".into(),
                efforts: vec!["high".into(), "xhigh".into()],
            },
            Model {
                id: "group/gpt-sol".into(),
                label: "GPT Sol · routing group".into(),
                efforts: vec!["high".into(), "max".into()],
            },
        ];
        assert_eq!(
            parse_codex_footer("GPT Sol · routing group max", &models),
            Some(Profile::codex("group/gpt-sol", "max"))
        );
        assert_eq!(parse_codex_footer("GPT Sol · workspace max", &models), None);
        let terra = Profile::codex("gpt-6.1-terra", "high");
        assert_eq!(
            parse_codex_footer("GPT-6.1 Terra high · workspace", &models),
            Some(terra)
        );
        let mut sol = Profile::codex("gpt-6.2-sol", "xhigh");
        sol.speed = "fast".into();
        assert_eq!(
            parse_codex_footer("GPT-6.2 Sol xhigh ⚡ Fast · workspace", &models),
            Some(sol)
        );
        for (footer, speed) in [
            ("GPT-6.2-Sol high", "standard"),
            ("GPT-6.2-Sol high fast", "fast"),
            ("GPT-6.2-Sol high ultrafast", "ultrafast"),
        ] {
            let mut actual = Profile::codex("gpt-6.2-sol", "high");
            actual.speed = speed.into();
            assert_eq!(parse_codex_footer(footer, &models), Some(actual));
        }
        assert_eq!(parse_codex_footer("GPT-6.2 Sol · workspace", &models), None);
        assert_eq!(parse_codex_footer("GPT-6.2-Sol high ultra…", &models), None);
        assert_eq!(
            parse_codex_footer("GPT-6.1 Terra low · workspace", &models),
            None
        );
    }

    #[test]
    fn routes_old_cards_and_atomically_records_a_verified_assignment_and_next_stage() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let paths = Paths {
            config_dir: root.join("config"),
            state_dir: root.join("state"),
            cache_dir: root.join("cache"),
            runtime_dir: root.join("runtime"),
        };
        let direction = Uuid::new_v4();
        let owner = Owner {
            direction,
            name: "Owner".into(),
            session: String::new(),
            node: None,
        };
        let actor = || Actor {
            role: ActorRole::Agent,
            title: "Owner".into(),
            direction: Some(direction),
            thread: Some(Uuid::new_v4()),
            node: None,
        };
        let executor = Executor {
            title: "Executor".into(),
            node: None,
            thread: Uuid::new_v4(),
            direction: Some(direction),
        };
        let board_path = board_path(&paths);
        let card = create_task(
            &board_path,
            &actor(),
            "Fixed reconciliation",
            "Compare the receipts",
            None,
            Some((owner, None)),
        )
        .unwrap();
        let request_id = Uuid::new_v4();
        let route = |revision, action, tier, preview, request_id| {
            json!({ "command": "route", "id": card.id, "revision": revision, "pane": "%42",
                "node": "local", "action": action, "preview": preview, "requestId": request_id,
                "expectedThread": executor.thread, "tier": tier, "reason": "The next stage is scoped." })
        };
        let run = |input: Value, observation, actor| {
            run_as(
                &paths,
                serde_json::from_value(input).unwrap(),
                actor,
                None,
                shared::Inputs {
                    dispatch: observation,
                    ..Default::default()
                },
            )
        };

        let read = |revision, tier| route(revision, "assign", tier, true, request_id);
        let preview = run(
            read(card.revision, "luna"),
            Some(target(&executor, Tier::Luna, true)),
            actor(),
        )
        .unwrap();
        assert_eq!(preview["ready"], true);
        let unavailable = run(
            read(card.revision, "sol"),
            Some(target(&executor, Tier::Luna, true)),
            actor(),
        )
        .unwrap();
        assert_eq!(unavailable["ready"], false);
        let assign = route(card.revision, "assign", "luna", false, request_id);
        assert!(
            run(
                assign.clone(),
                Some(target(&executor, Tier::Luna, true)),
                Actor::observer()
            )
            .is_err()
        );
        let busy = run(
            read(card.revision, "luna"),
            Some(target(&executor, Tier::Luna, false)),
            actor(),
        )
        .unwrap();
        assert_eq!(busy["ready"], true);
        assert_eq!(busy["busy"], true);
        assert_eq!(busy["queuesAssignment"], true);
        let mut unverified = target(&executor, Tier::Luna, true);
        unverified.actual = None;
        assert!(
            run(assign.clone(), Some(unverified), actor())
                .unwrap_err()
                .contains("could not verify")
        );
        let assigned = run(
            assign.clone(),
            Some(target(&executor, Tier::Luna, true)),
            actor(),
        )
        .unwrap();
        let assigned_revision = assigned["revision"].as_u64().unwrap();
        assert_eq!(assigned_revision, card.revision + 1);
        assert_eq!(
            assigned["history"][1]["dispatch"]["actual"]["model"],
            "gpt-6-luna"
        );
        assert_eq!(assigned, run(assign, None, actor()).unwrap());
        let pending = assigned["delivery"].clone();

        let mut resume = route(assigned_revision, "resume", "sol", false, Uuid::new_v4());
        resume["cli"] = json!("codex");
        resume["model"] = json!("gpt-6.1-terra");
        resume["effort"] = json!("high");
        resume["speed"] = json!("standard");
        resume["overrideReason"] = json!("Use the explicitly requested model.");
        let resumed = run(resume, Some(target(&executor, Tier::Terra, true)), actor()).unwrap();
        assert_eq!(resumed["executor"], assigned["executor"]);
        assert_eq!(resumed["state"], assigned["state"]);
        assert_eq!(resumed["delivery"], pending);
        let receipt = &resumed["history"][2]["dispatch"];
        assert_eq!(receipt["previousTier"], "luna");
        assert_eq!(receipt["recommended"]["model"], "gpt-6.2-sol");
        assert_eq!(receipt["actual"]["model"], "gpt-6.1-terra");
        assert_eq!(
            receipt["overrideReason"],
            "Use the explicitly requested model."
        );
        let totals = run(json!({"command": "dispatch-stats"}), None, actor()).unwrap();
        assert_eq!(totals["verifiedDispatches"], 2);
        assert_eq!(totals["stageTransitions"], 1);
        assert_eq!(totals["tierUpgrades"], 1);
        assert_eq!(totals["upgradeRate"], 1.0);
        assert!(totals["reviewReturnRate"].is_null());

        let mut revision = resumed["revision"].as_u64().unwrap();
        for state in [
            Status::Review,
            Status::Review,
            Status::Todo,
            Status::Review,
            Status::Done,
        ] {
            revision = edit(&board_path, card.id, revision, None, |task| {
                task.state = state;
                task.record(&actor(), "updated", None);
                Ok(true)
            })
            .unwrap()
            .revision;
        }
        let totals = run(json!({"command": "dispatch-stats"}), None, actor()).unwrap();
        assert_eq!(totals["stageTransitions"], 1);
        assert_eq!(totals["reviewExits"], 2);
        assert_eq!(totals["reviewReturns"], 1);
        assert_eq!(totals["reviewReturnRate"], 0.5);
    }
}
