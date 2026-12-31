use crate::direction::cli_defaults::{LaunchMode, default_permission, machine_cli};
use crate::ui_language::text as tr;
use crate::{
    menu_context::{Context, Result, executable, tmux},
    model::{AgentKind, BaseState},
    paths::Paths,
};
use clap::{Args, ValueEnum};
use serde::{Deserialize, Serialize};
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::process::Command;

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum, Serialize, Deserialize)]
pub enum StatusMenuKind {
    Menu,
    Sidebar,
    Host,
    Tmux,
    Agent,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum, Default)]
pub enum View {
    #[default]
    Root,
    Switch,
    Extract,
    Create,
    CreateWindow,
    CreatePane,
    Kill,
    KillAgent,
    KillWindow,
    KillPane,
    KillSession,
    Panes,
    Launch,
    DirectionTool,
    Configure,
    LaunchEffort,
    AgentTarget,
    More,
    ResetCard,
    Team,
    Botmux,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Tool {
    #[default]
    Codex,
    Claude,
    #[value(hide = true)]
    ClaudeTrae,
    Traex,
    Opencode,
    #[value(hide = true)]
    OpencodeTrae,
    #[value(alias = "agy")]
    Antigravity,
    Pi,
    #[value(hide = true)]
    PiTrae,
    Dsh,
}
impl Tool {
    pub(crate) fn native_replacement(self) -> Option<Self> {
        match self {
            Self::ClaudeTrae => Some(Self::Claude),
            Self::OpencodeTrae => Some(Self::Opencode),
            Self::PiTrae => Some(Self::Pi),
            _ => None,
        }
    }

    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Claude => "claude",
            Self::ClaudeTrae => "claude-trae",
            Self::Traex => "traex",
            Self::Opencode => "opencode",
            Self::OpencodeTrae => "opencode-trae",
            Self::Antigravity => "antigravity",
            Self::Pi => "pi",
            Self::PiTrae => "pi-trae",
            Self::Dsh => "dsh",
        }
    }

    pub(crate) fn executable(self) -> &'static str {
        if self == Self::Antigravity {
            "agy"
        } else {
            self.name()
        }
    }

    fn available(self) -> bool {
        if self == Self::Dsh {
            crate::dsh::launcher().is_some()
        } else {
            executable(self.executable())
        }
    }

    fn supports_direction(self) -> bool {
        !matches!(self, Self::Dsh | Self::Antigravity) || executable("node")
    }

    fn supports_permission(self) -> bool {
        !crate::direction::cli_defaults::modes(self.name()).is_empty()
    }

    fn team(self) -> bool {
        !matches!(
            self,
            Self::Antigravity
                | Self::Pi
                | Self::ClaudeTrae
                | Self::OpencodeTrae
                | Self::PiTrae
                | Self::Dsh
        )
    }

    pub(crate) fn efforts(self) -> &'static [&'static str] {
        match self {
            Self::Codex | Self::Traex => &[
                "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
            ],
            Self::Claude => &["low", "medium", "high", "xhigh", "max"],
            Self::Antigravity => &["none", "low", "medium", "high", "xhigh", "max"],
            Self::Pi => &["off", "minimal", "low", "medium", "high", "xhigh", "max"],
            Self::ClaudeTrae | Self::Opencode | Self::OpencodeTrae | Self::PiTrae | Self::Dsh => {
                &[]
            }
        }
    }

    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Codex => "Codex",
            Self::Claude => "Claude Code",
            Self::ClaudeTrae => "Claude Code (Trae)",
            Self::Traex => "Trae",
            Self::Opencode => "OpenCode",
            Self::OpencodeTrae => "OpenCode (Trae)",
            Self::Antigravity => "Antigravity",
            Self::Pi => "Pi",
            Self::PiTrae => "Pi (Trae)",
            Self::Dsh => "DeepSeek Harness",
        }
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Preset {
    #[default]
    Single,
    Team,
}
impl Preset {
    fn is_team(self) -> bool {
        matches!(self, Self::Team)
    }
    fn available(self, tool: Tool) -> bool {
        !self.is_team() || (tool.team() && executable("agent-team"))
    }
    fn name(self) -> &'static str {
        match self {
            Self::Single => "single",
            Self::Team => "team",
        }
    }
    fn label(self) -> &'static str {
        match self {
            Self::Single => tr("Single", "单人"),
            Self::Team => tr("Team", "团队"),
        }
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Scene {
    #[default]
    Daily,
    Hard,
    Batch,
    Computer,
}
impl Scene {
    fn name(self) -> &'static str {
        match self {
            Self::Daily => "daily",
            Self::Hard => "hard",
            Self::Batch => "batch",
            Self::Computer => "computer",
        }
    }
    fn label(self) -> &'static str {
        match self {
            Self::Daily => tr("Daily development", "日常开发"),
            Self::Hard => tr("Complex tasks", "复杂任务"),
            Self::Batch => tr("Batch work", "批量执行"),
            Self::Computer => tr("Computer automation", "电脑自动化"),
        }
    }

    fn choices(tool: Tool) -> &'static [(Self, char)] {
        match tool {
            Tool::Codex => &[],
            Tool::Traex => &[(Self::Daily, 'd'), (Self::Hard, 'h'), (Self::Batch, 'b')],
            _ => &[],
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, ValueEnum)]
#[serde(rename_all = "lowercase")]
enum CodexSpeed {
    #[default]
    Fast,
    Ultrafast,
}

impl CodexSpeed {
    fn name(self) -> &'static str {
        match self {
            Self::Fast => "fast",
            Self::Ultrafast => "ultrafast",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Fast => tr("Fast", "快速"),
            Self::Ultrafast => tr("Ultra Fast", "超快"),
        }
    }
}

#[derive(Debug, Clone, Args, Default)]
pub struct MenuOptions {
    /// Read the menu model and guarded callbacks without opening a popup.
    #[arg(long, hide = true)]
    pub json: bool,
    #[arg(long, hide = true)]
    pub from_menu: bool,
    #[arg(long, hide = true)]
    radar_prepared: bool,
    #[arg(long, hide = true)]
    no_fast: bool,
    #[arg(long, hide = true, value_enum, conflicts_with = "no_fast")]
    speed: Option<CodexSpeed>,
    #[arg(long, hide = true)]
    yolo: bool,
    #[arg(long, hide = true, value_enum, conflicts_with = "yolo")]
    permission: Option<LaunchMode>,
    #[arg(long, value_enum)]
    pub scene: Option<Scene>,
    #[arg(long, hide = true, value_parser = parse_recommendation_id)]
    pub recommendation: Option<String>,
    #[arg(long, hide = true, value_parser = parse_launch_model)]
    pub model: Option<String>,
    #[arg(long, hide = true)]
    pub effort: Option<String>,
    #[arg(long, hide = true, value_enum)]
    dispatch_tier: Option<crate::kanban::DispatchTier>,
    #[arg(long, hide = true)]
    dispatch_auto: bool,
    #[arg(long, hide = true, value_enum, default_value = "agent")]
    launch_target: LaunchTarget,
    #[arg(long, hide = true, value_parser = decode_callback_text)]
    pub launch_error: Option<String>,
    #[arg(long, value_enum, default_value = "root")]
    pub view: View,
    #[arg(long, value_enum, default_value = "codex")]
    pub tool: Tool,
    #[arg(long, value_enum, default_value = "single")]
    pub preset: Preset,
    #[arg(long)]
    pub panes: bool,
    #[arg(long)]
    pub guard: Option<String>,
    #[arg(long, value_parser = ["en", "zh"])]
    pub language: Option<String>,
    #[arg(long)]
    pub focus_agent: bool,
}
impl LaunchMode {
    fn label(self) -> &'static str {
        match self {
            Self::Ask => tr("Ask when needed", "按需询问"),
            Self::Auto => tr("Auto approval", "自动审批"),
            Self::Default => tr("CLI default", "CLI 默认值"),
            Self::Yolo => "YOLO",
        }
    }
    fn extra(self) -> Option<Self> {
        (self != Self::Yolo).then_some(self)
    }
    fn flags(self, tool: Tool) -> &'static [&'static str] {
        match (tool, self) {
            (Tool::Codex, Self::Ask) => &[
                "--sandbox",
                "workspace-write",
                "--ask-for-approval",
                "on-request",
                "-c",
                r#"approvals_reviewer="user""#,
            ],
            (Tool::Codex, Self::Auto) => &["--approve-for-me"],
            (Tool::Claude, Self::Ask) => &["--permission-mode", "manual"],
            (Tool::Claude, Self::Auto) => &["--permission-mode", "auto"],
            (Tool::Opencode, Self::Auto) => &["--auto"],
            (Tool::Traex, Self::Ask) => &["--permission-mode", "default"],
            (Tool::Traex, Self::Auto) => &["--permission-mode", "auto"],
            (Tool::Antigravity, Self::Ask) => &["--settings", r#"{"agentMode":"default"}"#],
            (Tool::Antigravity, Self::Auto) => &["--mode", "auto"],
            _ => &[],
        }
    }
}

impl MenuOptions {
    fn mode(&self) -> LaunchMode {
        if self.yolo {
            LaunchMode::Yolo
        } else {
            self.permission.unwrap_or(LaunchMode::Default)
        }
    }
    fn next_permission(&self) -> LaunchMode {
        if self.tool == Tool::Opencode {
            return if self.mode() == LaunchMode::Auto {
                LaunchMode::Default
            } else {
                LaunchMode::Auto
            };
        }
        match self.mode() {
            LaunchMode::Yolo => LaunchMode::Auto,
            LaunchMode::Auto => LaunchMode::Ask,
            LaunchMode::Ask => LaunchMode::Default,
            LaunchMode::Default => LaunchMode::Yolo,
        }
    }

    pub fn apply_launch_default(&mut self) {
        // Menu callbacks carry a guard and the user's current selection.
        if self.guard.is_none() && self.view == View::Configure && self.tool.supports_permission() {
            if !self.yolo {
                let mode = self
                    .permission
                    .unwrap_or_else(|| default_permission(self.tool));
                self.yolo = mode == LaunchMode::Yolo;
                self.permission = mode.extra();
            }
        }
    }

    fn route(&self) -> String {
        let mut route = format!(
            "--view {} --tool {} --preset {}{}{}{} --language {}{}",
            self.view.to_possible_value().unwrap().get_name(),
            self.tool.name(),
            self.preset.name(),
            if self.tool == Tool::Traex {
                self.scene
                    .map(|s| format!(" --scene {}", s.name()))
                    .unwrap_or_default()
            } else {
                String::new()
            },
            self.recommendation
                .as_deref()
                .filter(|_| self.tool == Tool::Codex)
                .filter(|value| valid_recommendation_id(value))
                .map(|value| format!(" --recommendation {value}"))
                .unwrap_or_default(),
            if self.panes { " --panes" } else { "" },
            self.language
                .as_deref()
                .unwrap_or(crate::ui_language::name()),
            self.launch_error
                .as_ref()
                .map(|error| format!(" --launch-error={}", encode_callback_text(error)))
                .unwrap_or_default()
        );
        if self.launch_target != LaunchTarget::Agent {
            route.push_str(&format!(
                " --launch-target {}",
                self.launch_target.to_possible_value().unwrap().get_name()
            ));
        }
        if let Some(model) = &self.model {
            route.push_str(&format!(" --model={}", shell_quote(model)));
        }
        if let Some(effort) = &self.effort {
            route.push_str(&format!(" --effort={}", shell_quote(effort)));
        }
        if let Some(tier) = self.dispatch_tier {
            route.push_str(&format!(
                " --dispatch-tier {}",
                tier.to_possible_value().unwrap().get_name()
            ));
        }
        if self.dispatch_auto {
            route.push_str(" --dispatch-auto");
        }
        if self.from_menu {
            route.push_str(" --from-menu");
        }
        if self.radar_prepared {
            route.push_str(" --radar-prepared");
        }
        if self.tool == Tool::Codex {
            if let Some(speed) = self.speed {
                route.push_str(&format!(" --speed {}", speed.name()));
            } else if self.no_fast {
                route.push_str(" --no-fast");
            }
        }
        if self.tool.supports_permission() && self.yolo {
            route.push_str(" --yolo");
        } else if let Some(mode) = self.permission {
            route.push_str(&format!(
                " --permission {}",
                mode.to_possible_value().unwrap().get_name()
            ));
        }
        route
    }

    fn at(&self, view: View) -> Self {
        Self {
            view,
            launch_error: (view == View::Configure)
                .then(|| self.launch_error.clone())
                .flatten(),
            ..self.clone()
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum, Default, Serialize, Deserialize)]
enum LaunchTarget {
    #[default]
    Agent,
    Direction,
    Executor,
}

impl LaunchTarget {
    fn state_file(self) -> &'static str {
        match self {
            Self::Agent => "last-agent-launch",
            Self::Direction => "last-direction-launch",
            Self::Executor => "last-executor-launch",
        }
    }
}

// Remember choices, never a cwd, session, prompt or shell command. Quick Agent
// starts a fresh session in the invoking pane using the launcher's configuration.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct LaunchSettings {
    tool: Tool,
    preset: Preset,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    scene: Option<Scene>,
    #[serde(default)]
    recommendation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    effort: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    no_fast: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    speed: Option<CodexSpeed>,
    #[serde(skip_serializing_if = "Option::is_none")]
    yolo: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    permission: Option<LaunchMode>,
    panes: bool,
    #[serde(skip_serializing_if = "is_false")]
    show_model_status: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    dispatch_tier: Option<crate::kanban::DispatchTier>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dispatch_reason: Option<String>,
    #[serde(skip)]
    executor_selection: Option<crate::direction::executor_defaults::Selection>,
    #[serde(skip)]
    switch_launch: bool,
}

fn is_false(value: &bool) -> bool {
    !value
}

// The native recorder must verify the same cycle mode that AGY starts in.
// Tool approval policy is separate and must never imply a YOLO launch.
fn agy_configured_mode(contents: &[u8]) -> Option<&'static str> {
    let settings: serde_json::Value = serde_json::from_slice(contents).ok()?;
    match settings.get("agentMode")?.as_str()? {
        "" | "default" => Some("default"),
        "accept-edits" => Some("accept-edits"),
        "plan" => Some("plan"),
        "auto" => Some("auto"),
        _ => None,
    }
}

fn agy_startup_mode() -> Option<&'static str> {
    let path = dirs::home_dir()?.join(".gemini/antigravity-cli/settings.json");
    agy_configured_mode(&std::fs::read(path).ok()?)
}

fn agy_has_custom_statusline() -> bool {
    let Some(home) = dirs::home_dir() else {
        return true;
    };
    let settings = home.join(".gemini/antigravity-cli/settings.json");
    match std::fs::read(settings) {
        Ok(contents) => serde_json::from_slice::<serde_json::Value>(&contents)
            .map_or(true, |value| value.get("statusLine").is_some()),
        Err(error) => error.kind() != std::io::ErrorKind::NotFound,
    }
}

pub(crate) fn install_terminal_helper(
    directory: &std::path::Path,
    filename: &str,
    bytes: &[u8],
) -> Result<std::path::PathBuf> {
    let helper = directory.join(filename);
    let _lock = crate::state_file::lock(&directory.join("install.lock"))?;
    if std::fs::read(&helper).ok().as_deref() != Some(bytes) {
        let staging = directory.join(format!(".session-{}.mjs", uuid::Uuid::new_v4()));
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&staging)?;
        if let Err(error) = std::io::Write::write_all(&mut file, bytes)
            .and_then(|()| std::fs::rename(&staging, &helper))
        {
            let _ = std::fs::remove_file(&staging);
            return Err(error.into());
        }
    }
    Ok(helper)
}

impl LaunchSettings {
    // Existing directions read their own profile to resume. Only fresh
    // launches and reusable preferences move to the native CLI defaults.
    pub(crate) fn for_new_launch(self) -> Self {
        let mut profile = match self.tool.native_replacement() {
            Some(tool) => Self {
                tool,
                ..Self::default()
            },
            None => self,
        };
        profile.resolve_permission();
        profile
    }

    fn resolve_permission(&mut self) {
        if !self.tool.supports_permission() {
            return;
        }
        let mode = self.permission.unwrap_or_else(|| match self.yolo {
            Some(true) => LaunchMode::Yolo,
            Some(false) => LaunchMode::Default,
            None => default_permission(self.tool),
        });
        self.yolo = Some(mode == LaunchMode::Yolo);
        self.permission = mode.extra();
    }

    fn from_options(options: &MenuOptions) -> Self {
        Self {
            tool: options.tool,
            preset: options.preset,
            scene: (options.tool == Tool::Traex && options.launch_target == LaunchTarget::Agent)
                .then_some(options.scene)
                .flatten(),
            recommendation: if options.tool == Tool::Codex {
                options.recommendation.clone()
            } else {
                None
            },
            model: options.model.clone(),
            effort: options.effort.clone(),
            no_fast: options.tool == Tool::Codex && options.no_fast && options.speed.is_none(),
            speed: if options.tool == Tool::Codex {
                options.speed
            } else {
                None
            },
            yolo: options.tool.supports_permission().then_some(options.yolo),
            permission: options.permission,
            panes: options.preset.is_team() && options.panes,
            show_model_status: options.launch_target == LaunchTarget::Executor
                && options.tool == Tool::Codex,
            dispatch_tier: options.dispatch_tier,
            dispatch_reason: None,
            executor_selection: None,
            switch_launch: false,
        }
    }

    fn options(&self, options: &MenuOptions) -> MenuOptions {
        MenuOptions {
            tool: self.tool,
            preset: self.preset,
            scene: self.scene,
            recommendation: self.recommendation.clone(),
            model: self.model.clone(),
            effort: self.effort.clone(),
            dispatch_tier: self.dispatch_tier,
            no_fast: self.no_fast,
            speed: self.speed,
            yolo: self.yolo.unwrap_or(false),
            permission: self.permission,
            panes: self.panes,
            launch_error: None,
            ..options.clone()
        }
    }

    fn load(paths: &Paths) -> Result<Option<Self>> {
        let saved = Self::load_for(paths, LaunchTarget::Agent)?;
        if let Some(tool) = machine_cli(paths)?
            && saved.as_ref().is_none_or(|s| s.tool != tool)
        {
            return Ok(Some(Self::new_direction_cli(tool)));
        }
        Ok(saved)
    }

    fn load_for(paths: &Paths, target: LaunchTarget) -> Result<Option<Self>> {
        Self::load_with_agent_team(paths, target, || executable("agent-team"))
    }

    fn load_with_agent_team(
        paths: &Paths,
        target: LaunchTarget,
        agent_team_available: impl FnOnce() -> bool,
    ) -> Result<Option<Self>> {
        match crate::state_db::read(
            paths
                .state_dir
                .join(format!("{}.json", target.state_file())),
        ) {
            Ok(bytes) => {
                // Drop the saved Quick Launch choice for the retired provider.
                if serde_json::from_slice::<serde_json::Value>(&bytes)?
                    .get("tool")
                    .and_then(serde_json::Value::as_str)
                    == Some("gemini")
                {
                    return Ok(None);
                }
                let mut settings = serde_json::from_slice::<Self>(&bytes)?.for_new_launch();
                // Reuse model choices, not a previous launch's permission override.
                if settings.tool.supports_permission() {
                    let mode = default_permission(settings.tool);
                    settings.yolo = Some(mode == LaunchMode::Yolo);
                    settings.permission = mode.extra();
                }
                if target == LaunchTarget::Agent {
                    launch_argv_with_agent_team(
                        &settings.options(&MenuOptions::default()),
                        agent_team_available,
                    )?;
                } else {
                    settings.direction_argv("", "")?;
                }
                Ok(Some(settings))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    fn save(&self, paths: &Paths) -> Result<()> {
        self.save_for(paths, LaunchTarget::Agent)
    }

    fn save_for(&self, paths: &Paths, target: LaunchTarget) -> Result<()> {
        std::fs::create_dir_all(&paths.state_dir)?;
        let name = target.state_file();
        if crate::state_db::save(
            &paths.state_dir.join(format!("{name}.json")),
            &serde_json::to_vec(self)?,
        )? {
            return Ok(());
        }
        let temporary = paths
            .state_dir
            .join(format!(".{name}-{}.json", uuid::Uuid::new_v4()));
        let result = (|| -> Result<()> {
            let file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&temporary)?;
            serde_json::to_writer(file, self)?;
            std::fs::rename(&temporary, paths.state_dir.join(format!("{name}.json")))?;
            Ok(())
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&temporary);
        }
        result
    }

    pub(crate) fn switch_profile(tool: Tool) -> Self {
        Self {
            tool,
            yolo: Some(false),
            switch_launch: true,
            show_model_status: tool == Tool::Codex,
            ..Self::default()
        }
    }

    pub(crate) fn with_switch_yolo(mut self, yolo: bool) -> Self {
        self.yolo = Some(yolo);
        self
    }

    pub(crate) fn with_switch_model(mut self, model: Option<String>) -> Self {
        self.model = model;
        self
    }

    pub(crate) fn uses_codex(&self) -> bool {
        self.tool == Tool::Codex
    }

    pub(crate) fn executor_codex_profile(&self) -> Option<crate::kanban::routing::Profile> {
        if self.tool != Tool::Codex {
            return None;
        }
        Some(crate::kanban::routing::Profile {
            cli: "codex".into(),
            model: self.model.clone()?,
            effort: self.effort.clone()?,
            speed: self
                .speed
                .map(|speed| speed.name())
                .unwrap_or("standard")
                .into(),
        })
    }

    pub(crate) fn executor_live_profile(&self) -> Option<crate::kanban::routing::Profile> {
        if !matches!(
            self.tool,
            Tool::Traex | Tool::Claude | Tool::Antigravity | Tool::Dsh | Tool::Pi | Tool::Opencode
        ) {
            return None;
        }
        Some(crate::kanban::routing::Profile {
            cli: self.tool.name().into(),
            model: self.model.clone().unwrap_or_default(),
            effort: self.effort.clone().unwrap_or_default(),
            speed: String::new(),
        })
    }

    pub(crate) fn executor_live_runtime_available() -> bool {
        let node = std::env::var("TMUX_AGENT_WORKBENCH_NODE").unwrap_or_else(|_| "node".into());
        executable(&node)
    }

    pub(crate) fn executor_live_permission(&self) -> Option<&'static str> {
        match (self.tool, self.yolo) {
            (Tool::Traex, Some(true)) => Some("full-access"),
            (Tool::Antigravity, Some(true)) => Some("auto"),
            _ => None,
        }
    }

    pub(crate) fn with_executor_status(mut self) -> Self {
        if self.tool == Tool::Codex {
            self.show_model_status = true;
        }
        self
    }

    pub(crate) fn with_executor_selection(
        mut self,
        selection: crate::direction::executor_defaults::Selection,
    ) -> Self {
        self.executor_selection = Some(selection);
        self
    }

    pub(crate) fn executor_selection(
        &self,
    ) -> Option<&crate::direction::executor_defaults::Selection> {
        self.executor_selection.as_ref()
    }

    pub(crate) fn with_dispatch_context(
        mut self,
        tier: crate::kanban::DispatchTier,
        reason: Option<&str>,
    ) -> Self {
        self.dispatch_tier = Some(tier);
        self.dispatch_reason = reason.map(str::to_owned);
        self
    }

    pub(crate) fn dispatch_context(&self) -> (crate::kanban::DispatchTier, &str) {
        let tier = self
            .dispatch_tier
            .unwrap_or(crate::kanban::DispatchTier::Terra);
        let reason = self
            .dispatch_reason
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or(if self.dispatch_tier.is_some() {
                "Tier selected at launch"
            } else {
                "Default recommendation for ordinary engineering"
            });
        (tier, reason)
    }

    pub(crate) fn explicit_dispatch_tier(&self) -> Option<crate::kanban::DispatchTier> {
        self.dispatch_tier
    }

    pub(crate) fn validate_executor_launch(&self) -> std::result::Result<(), String> {
        if self.dispatch_reason.as_ref().is_some_and(|reason| {
            reason.trim().is_empty() || reason.len() > 1000 || reason.chars().any(char::is_control)
        }) {
            return Err(
                "Enter a dispatch reason of up to 1000 bytes without control characters".into(),
            );
        }
        if self.tool.native_replacement().is_some() {
            return Err(
                "The selected CLI is unavailable for new Agents; choose an available CLI".into(),
            );
        }
        self.direction_available()
            .map_err(|error| error.to_string())?;
        self.direction_argv("", "")
            .map_err(|error| error.to_string())?;
        if self.tool != Tool::Codex {
            return Ok(());
        }
        let model = self
            .model
            .as_ref()
            .ok_or("Choose a Codex model for the Agent")?;
        let effort = self
            .effort
            .as_ref()
            .ok_or("Choose a thinking level for the Agent")?;
        let speed = self.speed.map(|speed| speed.name()).unwrap_or("standard");
        if self.speed.is_none() && !self.no_fast {
            return Err("Choose an explicit Codex speed for the Agent".into());
        }
        crate::kanban::routing::validate_launch_profile(&crate::kanban::routing::Profile {
            cli: "codex".into(),
            model: model.clone(),
            effort: effort.clone(),
            speed: speed.into(),
        })?;
        Ok(())
    }

    pub(crate) fn direction_argv(&self, thread: &str, prompt: &str) -> Result<Vec<String>> {
        if !self.tool.supports_direction() {
            return Err(format!(
                "{} requires Node.js for managed sessions",
                self.tool.label()
            )
            .into());
        }
        if self.preset != Preset::Single
            || self.panes
            || self.recommendation.is_some()
            || self.scene.is_some()
        {
            return Err("Managed directions require a single Agent profile".into());
        }
        if self.tool != Tool::Codex && (self.no_fast || self.speed.is_some()) {
            return Err("The selected CLI does not support Codex speed settings".into());
        }
        if self.yolo == Some(true)
            && !matches!(self.tool, Tool::Codex | Tool::Traex | Tool::Antigravity)
            && self.tool != Tool::Claude
        {
            return Err("The selected CLI does not support the YOLO launch setting".into());
        }
        let options = self.options(&MenuOptions::default());
        let configured = configured_model_args(&options)?;
        if self.tool == Tool::Dsh {
            if !configured.is_empty() {
                return Err("Choose the DeepSeek Harness model after the session starts".into());
            }
            return Ok(vec!["dsh".into(), prompt.into()]);
        }
        let mut args = vec![self.tool.executable().into()];
        let resume = uuid::Uuid::parse_str(thread).is_ok();
        if self.tool == Tool::Claude && !self.switch_launch && self.yolo == Some(true) {
            args.push("--dangerously-skip-permissions".into());
        }
        if matches!(
            self.tool,
            Tool::Codex | Tool::Traex | Tool::Claude | Tool::Opencode
        ) && !self.switch_launch
        {
            args.extend(
                options
                    .mode()
                    .flags(self.tool)
                    .iter()
                    .map(|s| s.to_string()),
            );
        }
        if self.switch_launch && self.tool == Tool::Claude {
            let mode = if self.yolo == Some(true) {
                "bypassPermissions"
            } else {
                "manual"
            };
            args.extend(["--permission-mode".into(), mode.into()]);
        }
        if self.tool == Tool::Codex {
            if self.show_model_status {
                args.extend([
                    "-c".into(),
                    r#"tui.status_line=["model-with-reasoning"]"#.into(),
                ]);
            }
            if self.yolo == Some(true) && resume {
                args.push("--yolo".into());
            }
            if self.switch_launch && self.yolo != Some(true) {
                args.extend([
                    "--sandbox".into(),
                    "workspace-write".into(),
                    "--ask-for-approval".into(),
                    "on-request".into(),
                    "-c".into(),
                    r#"approvals_reviewer="user""#.into(),
                ]);
            }
            if resume {
                args.extend([
                    "resume".into(),
                    "--include-non-interactive".into(),
                    thread.into(),
                ]);
            } else {
                args.extend(configured);
                if self.yolo == Some(true) {
                    args.push("--yolo".into());
                }
                if self.speed.is_some() || self.no_fast {
                    args.extend(codex_speed_config(&options));
                }
                args.push(prompt.into());
            }
            return Ok(args);
        }
        if self.tool == Tool::Traex && self.yolo == Some(true) {
            args.push("--dangerously-bypass-approvals-and-sandbox".into());
        } else if self.switch_launch && self.tool == Tool::Traex {
            args.extend(["--permission-mode".into(), "default".into()]);
        }
        if self.tool == Tool::Traex && resume {
            args.extend(["resume".into(), thread.into()]);
            args.extend(configured);
        } else {
            args.extend(configured);
            match self.tool {
                Tool::Claude | Tool::ClaudeTrae if resume => {
                    args.extend(["--resume".into(), thread.into()])
                }
                Tool::Opencode | Tool::OpencodeTrae => args.push(format!("--prompt={prompt}")),
                Tool::Antigravity => args.push(format!("--prompt-interactive={prompt}")),
                _ => args.extend(["--".into(), prompt.into()]),
            }
        }
        Ok(args)
    }

    pub(crate) fn bind_terminal_session(
        tool: Tool,
        paths: &Paths,
        argv: &mut Vec<String>,
    ) -> Result<()> {
        let (subdirectory, filename, bytes): (&str, &str, &[u8]) = match tool {
            Tool::Pi | Tool::PiTrae => (
                "pi-live",
                "session.mjs",
                include_bytes!("../web/pi-workbench-extension.mjs"),
            ),
            Tool::Antigravity if executable("node") && !agy_has_custom_statusline() => (
                "agy-live",
                "status.mjs",
                include_bytes!("../web/terminal-session-recorder.mjs"),
            ),
            _ => return Ok(()),
        };
        let directory = paths.state_dir.join(subdirectory);
        let helper = install_terminal_helper(&directory, filename, bytes)?;
        let name = helper
            .to_str()
            .ok_or("session helper path is not valid UTF-8")?;
        match tool {
            Tool::Pi | Tool::PiTrae => {
                argv.splice(1..1, ["--extension".into(), name.into()]);
            }
            Tool::Antigravity => {
                let settings = serde_json::json!({
                    "statusLine": {
                        "type": "command",
                        "command": format!("exec node {} antigravity", shell_quote(name)),
                        "stack_with_default": true,
                    }
                });
                if let Some(index) = argv.iter().position(|arg| arg == "--settings") {
                    let mut existing: serde_json::Value = serde_json::from_str(&argv[index + 1])?;
                    existing["statusLine"] = settings["statusLine"].clone();
                    argv[index + 1] = existing.to_string();
                } else {
                    argv.splice(1..1, ["--settings".into(), settings.to_string()]);
                }
            }
            _ => unreachable!(),
        }
        Ok(())
    }

    pub(crate) fn antigravity_continuation(
        paths: &Paths,
        workbench_id: &str,
        native_id: &str,
    ) -> Result<Vec<String>> {
        Self::resume_acp(paths, "agy-acp", "agy".into(), workbench_id, native_id)
    }

    pub fn resurrect_session(paths: &Paths, tool: &str, identity: &str) -> Result<Vec<String>> {
        let (id, native) = identity.split_once(':').ok_or("Missing resume identity")?;
        if uuid::Uuid::parse_str(id).is_err()
            || id.len() != 36
            || native.is_empty()
            || native.len() > 128
            || !native
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
        {
            return Err("Invalid Workbench resume identity".into());
        }
        match tool {
            "antigravity" => Self::native_antigravity_continuation(
                paths,
                id,
                native,
                agy_startup_mode().unwrap_or("default"),
            ),
            "agy-acp" => Self::antigravity_continuation(paths, id, native),
            "dsh" => {
                let launcher = crate::dsh::launcher()
                    .ok_or("Missing DeepSeek Harness launcher")?
                    .into_os_string()
                    .into_string()
                    .map_err(|_| "Invalid DeepSeek Harness path")?;
                Self::resume_acp(paths, "dsh-live", launcher, id, native)
            }
            "pi-live" if id == native => {
                let mut argv = vec!["pi".into(), "--session".into(), id.into()];
                Self::bind_terminal_session(Tool::Pi, paths, &mut argv)?;
                Ok(argv)
            }
            _ => Err("Invalid Workbench resume provider".into()),
        }
    }

    fn resume_acp(
        paths: &Paths,
        directory: &str,
        launcher: String,
        workbench_id: &str,
        native_id: &str,
    ) -> Result<Vec<String>> {
        let directory = paths.state_dir.join(directory);
        install_terminal_helper(
            &directory,
            "acp-session.mjs",
            include_bytes!("../web/acp-session.mjs"),
        )?;
        let terminal = install_terminal_helper(
            &directory,
            "terminal.mjs",
            include_bytes!("../web/acp-workbench-terminal.mjs"),
        )?;
        let options = serde_json::json!({
            "core": std::env::current_exe()?,
            "resume": {"workbenchId": workbench_id, "nativeId": native_id},
        });
        Ok(vec![
            "node".into(),
            terminal
                .to_str()
                .ok_or("invalid Workbench ACP helper path")?
                .into(),
            launcher,
            String::new(),
            options.to_string(),
        ])
    }

    pub(crate) fn native_antigravity_continuation(
        paths: &Paths,
        workbench_id: &str,
        native_id: &str,
        mode: &str,
    ) -> Result<Vec<String>> {
        if uuid::Uuid::parse_str(workbench_id).is_err() || uuid::Uuid::parse_str(native_id).is_err()
        {
            return Err("Invalid native Antigravity session identity".into());
        }
        let mut argv = vec!["agy".into(), "--conversation".into(), native_id.into()];
        Self::bind_native_antigravity(
            paths,
            &mut argv,
            Some(mode),
            Some((native_id, workbench_id)),
        )?;
        Ok(argv)
    }

    fn bind_native_antigravity(
        paths: &Paths,
        argv: &mut Vec<String>,
        mode: Option<&str>,
        resume: Option<(&str, &str)>,
    ) -> Result<()> {
        let recorder = install_terminal_helper(
            &paths.state_dir.join("agy-live"),
            "status.mjs",
            include_bytes!("../web/terminal-session-recorder.mjs"),
        )?;
        let recorder = recorder
            .to_str()
            .ok_or("Invalid Antigravity recorder path")?;
        let node = std::env::var("TMUX_AGENT_WORKBENCH_NODE").unwrap_or_else(|_| "node".into());
        let mut command = format!(
            "exec {} {} antigravity managed",
            shell_quote(&node),
            shell_quote(recorder)
        );
        if let Some((provider, workbench)) = resume {
            let mode = mode.ok_or("Missing Antigravity resume permission")?;
            command.push_str(&format!(
                " {} {} {}",
                shell_quote(provider),
                shell_quote(workbench),
                shell_quote(mode),
            ));
        }
        let settings = serde_json::json!({
            "statusLine": { "type": "command", "command": command, "enabled": true, "stack_with_default": true }
        });
        let mut settings = settings;
        if mode == Some("default") {
            settings["agentMode"] = "default".into();
        }
        let mut options = vec!["--settings".into(), settings.to_string()];
        match mode {
            Some(mode @ ("auto" | "accept-edits" | "plan")) => {
                options.extend(["--mode".into(), mode.into()]);
            }
            Some("yolo") => options.push("--dangerously-skip-permissions".into()),
            Some("default") | None => {}
            _ => return Err("Unknown native Antigravity permission mode".into()),
        }
        argv.retain(|argument| argument != "--prompt-interactive=");
        argv.splice(1..1, options);
        Ok(())
    }

    pub(crate) fn native_antigravity_permission(&self) -> Option<&'static str> {
        if self.tool != Tool::Antigravity || !cfg!(target_os = "linux") {
            return None;
        }
        Some(if self.yolo == Some(true) {
            "yolo"
        } else if self.switch_launch || self.permission == Some(LaunchMode::Ask) {
            "default"
        } else if self.permission == Some(LaunchMode::Auto) {
            "auto"
        } else {
            agy_startup_mode().unwrap_or("default")
        })
    }

    pub(crate) fn bind_direction_session(
        &self,
        paths: &Paths,
        argv: &mut Vec<String>,
    ) -> Result<()> {
        if self.tool == Tool::Antigravity && cfg!(target_os = "linux") {
            if let (Some(model), Some(effort)) = (self.model.as_deref(), self.effort.as_deref())
                && model.starts_with("gemini-")
                && let (Some(choice), Some(thought)) = (
                    argv.iter().position(|arg| arg == "--model"),
                    argv.iter().position(|arg| arg == "--effort"),
                )
            {
                // On 1.5.29 the CLI advertises and selects a native preset ID for these models.
                let preset = if ["none", "low", "medium", "high", "xhigh", "max"]
                    .iter()
                    .any(|level| model.ends_with(&format!("-{level}")))
                {
                    model.to_owned()
                } else {
                    format!("{model}-{effort}")
                };
                argv[choice + 1] = preset;
                argv.drain(thought..thought + 2);
            }
            return Self::bind_native_antigravity(
                paths,
                argv,
                self.native_antigravity_permission(),
                None,
            );
        }
        if !matches!(self.tool, Tool::Dsh | Tool::Antigravity) {
            return Self::bind_terminal_session(self.tool, paths, argv);
        }
        let (directory, launcher, prompt) = if self.tool == Tool::Antigravity {
            let prompt = argv
                .last()
                .and_then(|arg| arg.strip_prefix("--prompt-interactive="))
                .unwrap_or("");
            ("agy-acp", "agy".into(), prompt)
        } else {
            let launcher = crate::dsh::launcher()
                .ok_or("The @deepseek-ai/dsh npm launcher is unavailable")?
                .into_os_string()
                .into_string()
                .map_err(|_| "DeepSeek Harness CLI path is not valid UTF-8")?;
            (
                "dsh-live",
                launcher,
                argv.last().map(String::as_str).unwrap_or(""),
            )
        };
        let directory = paths.state_dir.join(directory);
        install_terminal_helper(
            &directory,
            "acp-session.mjs",
            include_bytes!("../web/acp-session.mjs"),
        )?;
        let helper = install_terminal_helper(
            &directory,
            "terminal.mjs",
            include_bytes!("../web/acp-workbench-terminal.mjs"),
        )?;
        let helper = helper
            .to_str()
            .ok_or("Workbench ACP helper path is not valid UTF-8")?;
        let options = serde_json::json!({ "core": std::env::current_exe()?, "model": self.model, "effort": self.effort,
            "yolo": self.tool == Tool::Antigravity && self.yolo == Some(true),
            "switchDefaultPermission": self.tool == Tool::Antigravity && (self.switch_launch || self.permission == Some(LaunchMode::Ask)) && self.yolo != Some(true) });
        *argv = vec![
            "node".into(),
            helper.into(),
            launcher,
            prompt.into(),
            options.to_string(),
        ];
        Ok(())
    }

    pub(crate) fn direction_available(&self) -> Result<()> {
        if !self.tool.supports_direction() {
            return Err(format!(
                "{} requires Node.js for managed sessions",
                self.tool.label()
            )
            .into());
        }
        if self.tool.available() {
            Ok(())
        } else {
            Err(format!("{} is not installed or is not on PATH", self.tool.label()).into())
        }
    }

    pub(crate) fn direction_thread_kind(&self) -> Option<AgentKind> {
        match self.tool {
            Tool::Codex => Some(AgentKind::Codex),
            Tool::Claude | Tool::ClaudeTrae => Some(AgentKind::Claude),
            Tool::Traex => Some(AgentKind::Trae),
            _ => None,
        }
    }

    pub(crate) fn managed_default() -> Self {
        let mode = default_permission(Tool::Codex);
        Self {
            yolo: Some(mode == LaunchMode::Yolo),
            permission: mode.extra(),
            ..Self::default()
        }
    }

    pub(crate) fn installed_direction_default() -> Self {
        let tool = launch_tools()
            .find(|tool| tool.supports_direction() && tool.available())
            .unwrap_or_default();
        Self::new_direction_cli(tool)
    }

    pub fn new_direction_cli(tool: Tool) -> Self {
        let mode = default_permission(tool);
        Self {
            tool,
            yolo: tool
                .supports_permission()
                .then_some(mode == LaunchMode::Yolo),
            permission: tool
                .supports_permission()
                .then_some(mode)
                .and_then(LaunchMode::extra),
            ..Self::default()
        }
    }

    pub(crate) fn tool(&self) -> Tool {
        self.tool
    }

    pub(crate) fn inherited_direction_launch(
        paths: &Paths,
    ) -> (Self, crate::direction::cli_defaults::Source) {
        use crate::direction::cli_defaults::Source;
        for (target, source) in [
            (LaunchTarget::Direction, Source::RecentDirection),
            (LaunchTarget::Agent, Source::QuickAgent),
        ] {
            if let Ok(Some(mut saved)) = Self::load_for(paths, target) {
                saved.scene = None;
                if saved.preset == Preset::Single
                    && saved.recommendation.is_none()
                    && saved.direction_available().is_ok()
                    && saved.direction_argv("", "").is_ok()
                {
                    return (saved, source);
                }
            }
        }
        (Self::installed_direction_default(), Source::Installed)
    }

    pub(crate) fn for_executor_launch(mut self) -> Self {
        self.resolve_permission();
        self
    }

    pub(crate) fn dispatch_model_args(&self) -> std::result::Result<Vec<String>, String> {
        let options = self.options(&MenuOptions::default());
        let mut args = configured_model_args(&options).map_err(|e| e.to_string())?;
        if self.tool == Tool::Codex {
            args.extend(codex_speed_config(&options));
        }
        Ok(args)
    }

    pub(crate) fn for_dispatch(
        profile: &crate::kanban::routing::Profile,
        tier: crate::kanban::DispatchTier,
    ) -> std::result::Result<Self, String> {
        let tool = launch_tools()
            .find(|tool| tool.name() == profile.cli)
            .ok_or_else(|| format!("Unknown Agent CLI {}. Choose a native CLI.", profile.cli))?;
        let mode = default_permission(tool);
        if tool != Tool::Codex {
            if !profile.speed.is_empty() {
                return Err("The selected Agent CLI does not support Codex speed settings.".into());
            }
            return Ok(Self {
                tool,
                model: (!profile.model.is_empty()).then(|| profile.model.clone()),
                effort: (!profile.effort.is_empty()).then(|| profile.effort.clone()),
                yolo: tool
                    .supports_permission()
                    .then_some(mode == LaunchMode::Yolo),
                permission: tool
                    .supports_permission()
                    .then_some(mode)
                    .and_then(LaunchMode::extra),
                dispatch_tier: Some(tier),
                ..Self::default()
            });
        }
        let speed = match profile.speed.as_str() {
            "standard" => None,
            "fast" => Some(CodexSpeed::Fast),
            "ultrafast" => Some(CodexSpeed::Ultrafast),
            _ => {
                return Err("the configured speed cannot be set when starting this Agent".into());
            }
        };
        Ok(Self {
            tool: Tool::Codex,
            model: Some(profile.model.clone()),
            effort: Some(profile.effort.clone()),
            no_fast: speed.is_none(),
            speed,
            show_model_status: true,
            dispatch_tier: Some(tier),
            yolo: Some(mode == LaunchMode::Yolo),
            permission: mode.extra(),
            ..Self::default()
        })
    }

    pub(crate) fn for_recovery(
        profile: &crate::kanban::routing::Profile,
        native_id: &str,
    ) -> std::result::Result<Vec<String>, String> {
        let settings = Self::for_dispatch(profile, crate::kanban::DispatchTier::Terra)?;
        if settings.tool != Tool::Codex {
            return settings
                .direction_argv(native_id, "")
                .map_err(|error| error.to_string());
        }
        // Set model controls before resume. Recovery uses the CLI's established
        // permission settings, independently of Workbench's fresh launch preset.
        let options = settings.options(&MenuOptions::default());
        let mut args = vec![
            "codex".into(),
            "-c".into(),
            r#"tui.status_line=["model-with-reasoning"]"#.into(),
        ];
        args.extend(configured_model_args(&options).map_err(|error| error.to_string())?);
        args.extend(codex_speed_config(&options));
        args.extend(["resume".into(), native_id.into()]);
        Ok(args)
    }

    pub fn remember_direction_launch(&self, paths: &Paths, executor: bool) {
        if !executor && !crate::direction::cli_defaults::remember_recent(paths) {
            return;
        }
        let remembered = self.clone().for_new_launch();
        if let Err(error) = remembered.save_for(
            paths,
            if executor {
                LaunchTarget::Executor
            } else {
                LaunchTarget::Direction
            },
        ) {
            eprintln!("Agent started; could not save launch options: {error}");
        }
    }

    fn description(&self) -> String {
        if self.tool == Tool::Codex {
            let recommendation = self
                .recommendation
                .as_deref()
                .and_then(codex_radar_recommendation);
            let mut parts = vec![self.tool.label().to_owned()];
            parts.push(
                self.model
                    .clone()
                    .or_else(|| {
                        recommendation
                            .as_ref()
                            .and_then(|item| item.get("model").and_then(serde_json::Value::as_str))
                            .map(sanitize_remote_label)
                    })
                    .unwrap_or_else(|| tr("Codex defaults", "Codex 默认值").into()),
            );
            if let Some(effort) = &self.effort {
                parts.push(effort.clone());
            }
            parts.push(if self.preset.is_team() {
                format!(
                    "{} / {}",
                    tr("Team", "团队"),
                    if self.panes {
                        "tmux"
                    } else {
                        tr("native", "原生")
                    }
                )
            } else {
                tr("Single", "单人").into()
            });
            parts.push(
                if self.yolo == Some(true) {
                    "YOLO"
                } else {
                    self.permission.unwrap_or(LaunchMode::Default).label()
                }
                .into(),
            );
            parts.push(codex_speed_label(self.speed, self.no_fast).into());
            return parts.join(" · ");
        }

        let mut parts = vec![self.tool.label().to_owned(), self.preset.label().to_owned()];
        if self.tool == Tool::Traex {
            if let Some(scene) = self.scene {
                parts.insert(1, scene.name().into());
            }
        }
        if self.preset.is_team() {
            parts.push(if self.panes {
                "tmux".into()
            } else {
                tr("Native", "原生").into()
            });
        }
        if let Some(model) = &self.model {
            parts.push(model.clone());
        }
        if let Some(effort) = &self.effort {
            parts.push(effort.clone());
        }
        if self.tool.team() {
            parts.push(tr("Auto approval", "自动审批").into());
        }
        parts.join(" · ")
    }
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct CodexFastPreference {
    #[serde(skip_serializing_if = "is_false")]
    force_off: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    speed: Option<CodexSpeed>,
}

impl CodexFastPreference {
    fn load(paths: &Paths) -> Result<Self> {
        match crate::state_db::read(paths.state_dir.join("codex-menu-fast.json")) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(error) => Err(error.into()),
        }
    }

    fn save(paths: &Paths, speed: CodexSpeed) -> Result<()> {
        save_codex_preference(
            paths,
            "codex-menu-fast",
            &Self {
                speed: Some(speed),
                ..Self::default()
            },
        )
    }
}

fn save_codex_preference<T: Serialize>(paths: &Paths, name: &str, preference: &T) -> Result<()> {
    std::fs::create_dir_all(&paths.state_dir)?;
    let target = paths.state_dir.join(format!("{name}.json"));
    if crate::state_db::save(&target, &serde_json::to_vec(preference)?)? {
        return Ok(());
    }
    let temporary = paths
        .state_dir
        .join(format!(".{name}-{}.json", uuid::Uuid::new_v4()));
    let result = (|| -> Result<()> {
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temporary)?;
        serde_json::to_writer(file, preference)?;
        std::fs::rename(&temporary, &target)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

// Callbacks pass through tmux format expansion as well as the shell. Keep
// callback data opaque in that path; quoting alone does not protect #{} or %1.
fn encode_callback_text(text: &str) -> String {
    text.bytes().map(|byte| format!("{byte:02x}")).collect()
}

fn decode_callback_text(value: &str) -> std::result::Result<String, String> {
    if !value.len().is_multiple_of(2) || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("invalid encoded callback text".into());
    }
    let bytes = (0..value.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&value[index..index + 2], 16).unwrap())
        .collect();
    String::from_utf8(bytes).map_err(|_| "callback text is not UTF-8".into())
}
#[derive(Debug)]
struct Action {
    id: String,
    label: String,
    subtitle: Option<String>,
    key: char,
    command: ActionCommand,
}
#[derive(Debug)]
enum ActionCommand {
    Navigate(StatusMenuKind, MenuOptions),
    Tmux(Vec<String>),
    NewSession,
    NewDirection,
    NewSubdirection,
    LaunchModelPrompt,
    Switch(crate::switcher::Kind),
    Kill(KillTarget),
    SidebarToggle,
    SidebarDetails,
    AttentionNext,
    Reload,
    QuickCreate,
    Metrics,
    Extract(&'static str),
    Agent(String),
    Usage,
    Host(String),
    Botmux(String),
    Launch(LaunchSettings),
    Focus(String),
    AgentTarget(String),
    Disabled,
}

#[derive(Debug, Clone, Copy)]
enum KillTarget {
    Agent,
    Window,
    Pane,
    Session,
}

impl KillTarget {
    fn label(self) -> &'static str {
        match self {
            Self::Agent => tr("Agent", "智能体"),
            Self::Window => tr("Window", "窗口"),
            Self::Pane => tr("Pane", "窗格"),
            Self::Session => tr("Session", "会话"),
        }
    }
}
impl Action {
    fn new(id: &str, label: &str, key: char, command: ActionCommand) -> Self {
        Self {
            id: id.into(),
            label: label.into(),
            subtitle: None,
            key,
            command,
        }
    }
    fn note(label: &str) -> Self {
        Self::new("", label, ' ', ActionCommand::Disabled)
    }
}

fn quick_agent(settings: Result<Option<LaunchSettings>>) -> Action {
    let (subtitle, command) = match settings {
        Ok(Some(settings)) => {
            let available = settings.tool.available() && settings.preset.available(settings.tool);
            let subtitle = settings.description();
            (
                subtitle,
                if available {
                    ActionCommand::Launch(settings)
                } else {
                    ActionCommand::Disabled
                },
            )
        }
        Ok(None) => (
            tr("Create an Agent first", "请先创建一次智能体").into(),
            ActionCommand::Disabled,
        ),
        Err(_) => (
            tr(
                "Saved combination unavailable; choose Agent",
                "上次配置不可用，请选择智能体",
            )
            .into(),
            ActionCommand::Disabled,
        ),
    };
    Action {
        subtitle: Some(subtitle),
        ..Action::new(
            "quick-agent",
            tr("Quick Agent", "快速创建智能体"),
            'q',
            command,
        )
    }
}

fn quick_create(settings: Result<Option<LaunchSettings>>) -> Action {
    let subtitle = match settings {
        Ok(Some(settings)) => settings.description(),
        Ok(None) => tr(
            "Reuse the last setup; choose an installed Agent below the first time",
            "复用上次配置；首次使用请从下方选择已安装的智能体",
        )
        .into(),
        Err(_) => tr(
            "Saved setup unavailable; choose an installed Agent below",
            "上次配置不可用，请从下方选择已安装的智能体",
        )
        .into(),
    };
    Action {
        subtitle: Some(subtitle),
        ..Action::new(
            "quick-create",
            tr("Quick create", "快速创建"),
            'q',
            ActionCommand::QuickCreate,
        )
    }
}

fn launch_context(kind: StatusMenuKind, view: View) -> bool {
    view != View::KillAgent
        && (kind != StatusMenuKind::Agent
            || matches!(
                view,
                View::Launch | View::Configure | View::LaunchEffort | View::AgentTarget
            ))
}

fn agent_targets(window: &str) -> Result<Vec<(String, bool)>> {
    Ok(tmux(&[
        "list-panes",
        "-t",
        window,
        "-F",
        "#{pane_id}|#{@workbench_agent_actions}|#{pane_last}",
    ])?
    .lines()
    .filter_map(|line| {
        let fields = line.split('|').collect::<Vec<_>>();
        (fields.len() == 3 && fields[1] == "1").then(|| (fields[0].to_string(), fields[2] == "1"))
    })
    .collect())
}

fn open_agent_status(pane: &str, client: &str, options: &MenuOptions) -> Result<()> {
    // The active pane wins even before the detector publishes its next tick.
    let direct = Context::read(&Paths::discover()?, pane)?;
    if direct.agent.is_some() {
        return show_agent_menu(&direct, client, options);
    }
    let context = Context::read_launch(pane)?;
    let targets = agent_targets(&context.window)?;
    let remembered = tmux(&[
        "show-option",
        "-wqv",
        "-t",
        &context.window,
        "@workbench_last_agent_pane",
    ])?;
    let selected = targets
        .iter()
        .find(|(target, _)| target == pane)
        .or_else(|| targets.iter().find(|(target, _)| target == &remembered))
        .or_else(|| targets.iter().find(|(_, last)| *last))
        .or_else(|| (targets.len() == 1).then(|| &targets[0]));
    if let Some((target, _)) = selected {
        return focus_agent_menu(target, &context.window, client, options);
    }
    if targets.is_empty() {
        if options.from_menu {
            let next = MenuOptions {
                focus_agent: false,
                guard: Some(direct.guard.clone()),
                ..options.clone()
            };
            return run_with_context(StatusMenuKind::Agent, pane, client, None, 0, &next, &direct);
        }
        return message(
            client,
            tr(
                "No interactive agent in this window",
                "当前窗口没有可交互的智能体",
            ),
        );
    }
    let next = MenuOptions {
        view: View::AgentTarget,
        focus_agent: false,
        guard: Some(context.guard.clone()),
        ..options.clone()
    };
    run_with_context(
        StatusMenuKind::Agent,
        pane,
        client,
        None,
        0,
        &next,
        &context,
    )
}

fn focus_agent_menu(pane: &str, window: &str, client: &str, options: &MenuOptions) -> Result<()> {
    validate_pane(pane)?;
    let context = Context::read(&Paths::discover()?, pane)?;
    if context.window != window || context.agent.is_none() {
        return message(
            client,
            tr(
                "Agent changed. Reopen the menu.",
                "Agent 已变化，请重新打开菜单。",
            ),
        );
    }
    show_agent_menu(&context, client, options)
}

fn show_agent_menu(context: &Context, client: &str, options: &MenuOptions) -> Result<()> {
    let pane = &context.pane;
    let window = &context.window;
    tmux(&["select-pane", "-t", pane])?;
    tmux(&[
        "set-option",
        "-wq",
        "-t",
        window,
        "@workbench_last_agent_pane",
        pane,
    ])?;
    let next = MenuOptions {
        view: View::Root,
        focus_agent: false,
        guard: Some(context.guard.clone()),
        ..options.clone()
    };
    run_with_context(
        StatusMenuKind::Agent,
        pane,
        client,
        None,
        0,
        &next,
        &context,
    )
}

pub fn run(
    kind: StatusMenuKind,
    pane: &str,
    client: &str,
    action: Option<&str>,
    page: usize,
    options: &MenuOptions,
) -> Result<()> {
    // A tmux popup that predates the upgrade can still send an old callback.
    let native_options = options.tool.native_replacement().map(|tool| {
        LaunchSettings {
            tool,
            ..LaunchSettings::default()
        }
        .options(options)
    });
    let options = native_options.as_ref().unwrap_or(options);
    if options.json && (action.is_some() || options.focus_agent) {
        return Err("JSON menu reads cannot execute an action or change focus".into());
    }
    validate_pane(pane)?;
    let paths = Paths::discover()?;
    let config = crate::config::Config::load(&paths.config_file())?;
    crate::ui_language::set_configured_language(&config.ui.language);
    crate::ui_language::set_language(options.language.as_deref());
    if kind == StatusMenuKind::Agent && options.focus_agent && action.is_none() {
        return open_agent_status(pane, client, options);
    }
    let context = match if launch_context(kind, options.view) {
        Context::read_launch(pane)
    } else {
        Context::read(&paths, pane)
    } {
        Ok(context) => context,
        Err(error) => return message(client, &format!("Menu unavailable: {error}")),
    };
    run_with_context(kind, pane, client, action, page, options, &context)
}

pub fn extract_urls(pane: &str, client: &str) -> Result<()> {
    validate_pane(pane)?;
    if !executable("tmux-extrakto") {
        return message(
            client,
            tr(
                "Extract needs the tmux-extrakto helper installed on this host",
                "提取功能需要在当前主机安装 tmux-extrakto",
            ),
        );
    }
    let paths = Paths::discover()?;
    let config = crate::config::Config::load(&paths.config_file())?;
    crate::ui_language::set_configured_language(&config.ui.language);
    let context = match Context::read_launch(pane) {
        Ok(context) => context,
        Err(error) => return message(client, &format!("Extract unavailable: {error}")),
    };
    let output = Command::new("tmux-extrakto")
        .args(["--urls", "--list-candidates", "--client", client, pane])
        .current_dir(&context.cwd)
        .output()?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr);
        let detail = detail.trim().chars().take(512).collect::<String>();
        return message(
            client,
            if detail.is_empty() {
                tr("Could not extract URLs", "无法提取 URL")
            } else {
                &detail
            },
        );
    }
    let urls: Vec<String> = String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let value = line
                .strip_prefix("url: ")
                .or_else(|| line.strip_prefix("url2: "))
                .unwrap_or(line)
                .trim();
            (!value.is_empty()).then(|| value.to_owned())
        })
        .collect();
    if urls.is_empty() {
        return message(client, tr("No URLs found", "没有找到 URL"));
    }
    let menu = crate::menu::Menu {
        title: tr(
            "URLs · Enter open · Ctrl-Y copy",
            "URL · Enter 打开 · Ctrl-Y 复制",
        )
        .into(),
        items: urls
            .iter()
            .enumerate()
            .map(|(index, url)| crate::menu::Item {
                id: index.to_string(),
                label: url.clone(),
                subtitle: None,
                key: String::new(),
                command: String::new(),
                enabled: true,
                role: crate::menu::Role::Body,
            })
            .collect(),
        searchable: true,
        prompt: None,
        copy_key: Some("Ctrl-Y".into()),
        wrap_items: true,
    };
    let Some(selection) = crate::menu::select(&menu, pane, client, 0)? else {
        return Ok(());
    };
    let Some(url) = urls.get(selection.index) else {
        return Ok(());
    };
    let mut command = Command::new("tmux-extrakto");
    if selection.copy {
        command.args(["--copy-text", url.as_str()]);
    } else {
        command.args(["--open-url", url.as_str()]);
    }
    let result = command
        .args(["--client", client, pane])
        .current_dir(&context.cwd)
        .output()?;
    if result.status.success() {
        return Ok(());
    }
    let detail = String::from_utf8_lossy(&result.stderr);
    let detail = detail.trim().chars().take(512).collect::<String>();
    message(
        client,
        if detail.is_empty() {
            tr("Could not copy URL", "无法复制 URL")
        } else {
            &detail
        },
    )
}

pub fn quick_agent_or_create(pane: &str, client: &str, options: &MenuOptions) -> Result<()> {
    validate_pane(pane)?;
    let paths = Paths::discover()?;
    let config = crate::config::Config::load(&paths.config_file())?;
    crate::ui_language::set_configured_language(&config.ui.language);
    crate::ui_language::set_language(options.language.as_deref());

    let context = match Context::read_launch(pane) {
        Ok(context) => context,
        Err(error) => return message(client, &format!("Menu unavailable: {error}")),
    };
    let action = quick_agent(LaunchSettings::load(&paths));
    let options = MenuOptions {
        view: View::Launch,
        guard: Some(context.guard.clone()),
        ..options.clone()
    };

    if matches!(&action.command, ActionCommand::Launch(_)) {
        if let Err(error) =
            execute_action(&action, &context, client, &options, StatusMenuKind::Menu)
        {
            if let ActionCommand::Launch(settings) = &action.command {
                let next = MenuOptions {
                    view: View::Configure,
                    launch_error: Some(error.to_string()),
                    ..settings.options(&options)
                };
                return run_with_context(
                    StatusMenuKind::Menu,
                    pane,
                    client,
                    None,
                    0,
                    &next,
                    &context,
                );
            }
            return Err(error);
        }
        return Ok(());
    }

    run_with_context(
        StatusMenuKind::Menu,
        pane,
        client,
        None,
        0,
        &options,
        &context,
    )
}

fn quick_create_from_menu(
    kind: StatusMenuKind,
    pane: &str,
    client: &str,
    options: &MenuOptions,
    context: &Context,
) -> Result<()> {
    let settings = (|| {
        let paths = Paths::discover()?;
        LaunchSettings::load(&paths)
    })();
    let action = quick_agent(settings);
    if let ActionCommand::Launch(settings) = &action.command {
        if let Err(error) = execute_action(&action, context, client, options, kind) {
            let next = MenuOptions {
                view: View::Configure,
                launch_error: Some(error.to_string()),
                ..settings.options(options)
            };
            return run(kind, pane, client, None, 0, &next);
        }
        return Ok(());
    }
    let next = MenuOptions {
        view: View::Launch,
        ..options.clone()
    };
    run_with_context(kind, pane, client, None, 0, &next, context)
}

pub fn open_root(pane: Option<&str>, client: Option<&str>) -> Result<()> {
    let pane = pane
        .map(str::to_owned)
        .or_else(|| std::env::var("TMUX_PANE").ok())
        .ok_or("open the menu inside tmux")?;
    let client = client
        .map(str::to_owned)
        .or_else(|| std::env::var("WORKBENCH_TARGET_CLIENT").ok());
    let client = match client {
        Some(client) => client,
        None => {
            let clients = tmux(&["list-clients", "-F", "#{client_name}\t#{pane_id}"])?;
            let candidates: Vec<_> = clients
                .lines()
                .filter_map(|line| line.split_once('\t'))
                .filter(|(_, target)| *target == pane)
                .map(|(name, _)| name.to_owned())
                .collect();
            if candidates.len() != 1 {
                return Err("menu needs an explicit client; use the tmux menu binding".into());
            }
            candidates[0].clone()
        }
    };
    run(
        StatusMenuKind::Menu,
        &pane,
        &client,
        None,
        0,
        &MenuOptions::default(),
    )
}

#[allow(clippy::too_many_arguments)]
fn run_with_context(
    kind: StatusMenuKind,
    pane: &str,
    client: &str,
    action: Option<&str>,
    page: usize,
    options: &MenuOptions,
    context: &Context,
) -> Result<()> {
    if options
        .guard
        .as_ref()
        .is_some_and(|guard| guard != &context.guard)
    {
        return message(client, "Pane or agent changed. Reopen the menu.");
    }
    let prepared_options = if options.view == View::Configure
        && options.tool == Tool::Codex
        && options.launch_target == LaunchTarget::Agent
    {
        let mut next = options.clone();
        if let Ok(paths) = Paths::discover() {
            if next.speed.is_none() && !next.no_fast {
                let preference = CodexFastPreference::load(&paths).unwrap_or_default();
                next.speed = selected_codex_speed(preference.speed, preference.force_off);
                next.no_fast = next.speed.is_none();
            }
        }
        if !options.json && !options.radar_prepared {
            let preparation = Command::new("agent-team")
                .args(["recommendations", "prepare"])
                .output();
            next.radar_prepared = true;
            match preparation {
                Ok(output) if output.status.success() => {
                    let recommendations = codex_radar_menu_recommendations();
                    let recommendation_is_available =
                        next.recommendation.as_deref().is_some_and(|id| {
                            recommendations.iter().any(|item| {
                                item.get("id").and_then(serde_json::Value::as_str) == Some(id)
                            })
                        });
                    if !recommendation_is_available && next.model.is_none() && next.effort.is_none()
                    {
                        next.recommendation = recommendations
                            .first()
                            .and_then(|item| item.get("id"))
                            .and_then(serde_json::Value::as_str)
                            .map(str::to_owned);
                    }
                }
                Ok(output) => {
                    let detail = String::from_utf8_lossy(&output.stderr).trim().to_string();
                    next.launch_error = Some(if detail.is_empty() {
                        "Could not prepare Codex recommendations".into()
                    } else {
                        detail
                    });
                }
                Err(error) => next.launch_error = Some(error.to_string()),
            }
        }
        Some(next)
    } else if options.view == View::Configure && options.tool == Tool::Codex {
        Some(MenuOptions {
            speed: selected_codex_speed(options.speed, options.no_fast),
            ..options.clone()
        })
    } else {
        None
    };
    let options = prepared_options.as_ref().unwrap_or(options);
    let (title, mut actions) = actions(kind, options, context);
    if let Some(id) = action {
        let Some(selected) = actions
            .iter()
            .find(|a| a.id == id && !matches!(a.command, ActionCommand::Disabled))
        else {
            return message(client, "Action no longer available. Reopen the menu.");
        };
        // Direct action invocations also require a guard, not just callbacks.
        if options.guard.is_none() {
            return Err("menu action requires a pane identity guard".into());
        }
        if options.launch_target == LaunchTarget::Agent
            && matches!(selected.id.as_str(), "speed:fast" | "speed:ultrafast")
        {
            let save_result = (|| -> Result<()> {
                let paths = Paths::discover()?;
                match (&*selected.id, &selected.command) {
                    ("speed:fast" | "speed:ultrafast", ActionCommand::Navigate(_, next)) => {
                        CodexFastPreference::save(&paths, next.speed.expect("speed choice"))
                    }
                    _ => unreachable!("Codex preference toggle must navigate"),
                }
            })();
            if let Err(error) = save_result {
                let next = MenuOptions {
                    launch_error: Some(format!("Could not save preference: {error}")),
                    ..options.clone()
                };
                return run_with_context(kind, pane, client, None, usize::MAX, &next, context);
            }
        }
        if let ActionCommand::Navigate(next_kind, next) = &selected.command {
            if *next_kind == StatusMenuKind::Agent && next.focus_agent {
                return open_agent_status(pane, client, next);
            }
            if launch_context(kind, options.view) != launch_context(*next_kind, next.view) {
                // Validate the old scope above before entering the new one.
                let paths = Paths::discover()?;
                let context = if launch_context(*next_kind, next.view) {
                    Context::read_launch(pane)?
                } else {
                    Context::read(&paths, pane)?
                };
                let next = MenuOptions {
                    guard: Some(context.guard.clone()),
                    ..next.clone()
                };
                return run_with_context(*next_kind, pane, client, None, 0, &next, &context);
            }
            return run_with_context(*next_kind, pane, client, None, 0, next, context);
        }
        if let ActionCommand::AgentTarget(target) = &selected.command {
            return focus_agent_menu(target, &context.window, client, options);
        }
        if matches!(&selected.command, ActionCommand::QuickCreate) {
            return quick_create_from_menu(kind, pane, client, options, context);
        }
        if let Err(error) = execute_action(selected, context, client, options, kind) {
            // This is an interactive callback: report the failure in the
            // client's status line instead of leaving a run-shell output pager.
            if let ActionCommand::Launch(settings) = &selected.command {
                let next = MenuOptions {
                    view: View::Configure,
                    launch_error: Some(error.to_string()),
                    ..settings.options(options)
                };
                return run(kind, pane, client, None, 0, &next);
            }
            return message(client, &format!("Menu: {error}"));
        }
        return Ok(());
    }
    if let Some(index) = actions.iter().position(|action| action.id == "summary") {
        let summary = match launch_summary(options) {
            Ok(lines) => lines
                .into_iter()
                .enumerate()
                .map(|(index, line)| Action {
                    id: format!("summary:{index}"),
                    ..Action::note(&line)
                })
                .collect::<Vec<_>>(),
            Err(error) => {
                if let Some(start) = actions.iter_mut().find(|action| action.id == "start") {
                    start.command = ActionCommand::Disabled;
                }
                actions.retain(|action| action.id != "launch-error");
                actions.push(Action {
                    id: "launch-error".into(),
                    ..Action::note(&format!(
                        "{}: {error}",
                        tr("Configuration unavailable", "配置不可用")
                    ))
                });
                vec![]
            }
        };
        actions.splice(index..=index, summary);
    }
    let executable = std::env::current_exe()?;
    let base = format!(
        "{} status-menu {} --pane {} --client {} {} --guard {}",
        shell_quote(&executable.to_string_lossy()),
        kind.to_possible_value().unwrap().get_name(),
        shell_quote(pane),
        shell_quote(client),
        options.route(),
        shell_quote(&context.guard)
    );
    let items = actions
        .iter()
        .enumerate()
        .map(|(index, action)| {
            let enabled = !matches!(action.command, ActionCommand::Disabled);
            crate::menu::Item {
                id: if action.id.is_empty() {
                    format!("note:{index}")
                } else {
                    action.id.clone()
                },
                label: action.label.clone(),
                subtitle: action.subtitle.clone(),
                key: if enabled && action.key != '\0' {
                    crate::menu_footer::key_name(action.key)
                } else {
                    String::new()
                },
                command: if enabled {
                    format!(
                        "run-shell -b {}",
                        shell_quote(&format!("{base} --action {}", shell_quote(&action.id)))
                    )
                } else {
                    String::new()
                },
                enabled,
                role: match action.id.as_str() {
                    id if id.starts_with("summary:") => crate::menu::Role::Summary,
                    "back" => crate::menu::Role::Back,
                    "start" | "confirm-kill" => crate::menu::Role::Primary,
                    "launch-error" => crate::menu::Role::Error,
                    _ => crate::menu::Role::Body,
                },
            }
        })
        .collect();
    let menu = crate::menu::Menu {
        title,
        items,
        searchable: false,
        prompt: None,
        copy_key: None,
        wrap_items: false,
    };
    if options.json {
        println!("{}", serde_json::to_string(&menu)?);
        return Ok(());
    }
    crate::menu::display(menu, pane, client, page)
}

fn nav(id: &str, label: &str, key: char, kind: StatusMenuKind, options: MenuOptions) -> Action {
    Action::new(id, label, key, ActionCommand::Navigate(kind, options))
}
fn list_shortcut(index: usize) -> char {
    "123456789abcdefghijklmnopqrstuvwxyz"
        .chars()
        .nth(index)
        .unwrap_or('\0')
}
fn tmux_action(id: &str, label: &str, key: char, args: &[&str]) -> Action {
    Action::new(
        id,
        label,
        key,
        ActionCommand::Tmux(args.iter().map(|v| (*v).into()).collect()),
    )
}

fn actions(
    kind: StatusMenuKind,
    options: &MenuOptions,
    context: &Context,
) -> (String, Vec<Action>) {
    let mut actions = vec![];
    let mut title = match kind {
        StatusMenuKind::Menu => tr("Workbench", "工作台").into(),
        StatusMenuKind::Sidebar => tr("Sidebar", "侧边栏").into(),
        StatusMenuKind::Host => {
            let hostname = tmux(&["display-message", "-p", "-t", &context.pane, "#{host}"])
                .unwrap_or_default();
            format!("{} · {hostname}", tr("Host", "主机"))
        }
        StatusMenuKind::Tmux => "tmux".into(),
        StatusMenuKind::Agent => agent_title(context),
    };
    let mut back = View::Root;
    match options.view {
        View::Extract => {
            title = tr("Extract", "提取").into();
            for (filter, label, key) in [
                ("all", tr("General text", "通用文本"), 'a'),
                ("paragraph", tr("Paragraphs", "段落"), 'p'),
                ("url", "URL", 'u'),
                ("path", tr("File paths", "文件路径"), 'f'),
                ("line", tr("Lines", "整行"), 'l'),
                ("word", tr("Words / identifiers", "单词 / 标识符"), 'w'),
                ("quote", tr("Double-quoted text", "双引号文本"), 'd'),
                ("s-quote", tr("Single-quoted text", "单引号文本"), 's'),
            ] {
                let mut action = Action::new(
                    &format!("extract:{filter}"),
                    label,
                    key,
                    ActionCommand::Extract(filter),
                );
                action.subtitle = Some(
                    if filter == "url" {
                        tr("Enter: open on this device", "回车：在当前设备打开")
                    } else {
                        tr("Enter: copy · Tab: insert", "回车：复制 · Tab：插入")
                    }
                    .into(),
                );
                actions.push(action);
            }
        }
        View::Switch => {
            title = tr("Switch", "切换").into();
            if kind == StatusMenuKind::Menu {
                actions.push(Action::new(
                    "agents",
                    tr("Agent", "智能体"),
                    'a',
                    ActionCommand::Switch(crate::switcher::Kind::Agent),
                ));
            }
            for (target, id, label, key) in [
                (
                    crate::switcher::Kind::Window,
                    "windows",
                    tr("Window", "窗口"),
                    'w',
                ),
                (
                    crate::switcher::Kind::Pane,
                    "switch-panes",
                    tr("Pane", "窗格"),
                    'p',
                ),
                (
                    crate::switcher::Kind::Session,
                    "sessions",
                    tr("Session", "会话"),
                    's',
                ),
            ] {
                actions.push(Action::new(id, label, key, ActionCommand::Switch(target)));
            }
        }
        View::Create => {
            title = tr("Create", "创建").into();
            if kind == StatusMenuKind::Menu {
                actions.push(Action::new(
                    "new-direction",
                    tr("New session with Agent", "新会话与智能体"),
                    'd',
                    ActionCommand::NewDirection,
                ));
                if context.direction.is_some() {
                    actions.push(Action::new(
                        "new-subdirection",
                        tr("Add Agent", "添加智能体"),
                        'u',
                        ActionCommand::NewSubdirection,
                    ));
                }
            }
            if kind == StatusMenuKind::Menu {
                actions.extend([
                    nav(
                        "create-agent",
                        tr("Agent", "智能体"),
                        'a',
                        kind,
                        options.at(View::Launch),
                    ),
                    nav(
                        "create-pane",
                        tr("Pane", "窗格"),
                        'p',
                        kind,
                        options.at(View::CreatePane),
                    ),
                    if executable("code") {
                        nav(
                            "create-window",
                            tr("Window", "窗口"),
                            'w',
                            kind,
                            options.at(View::CreateWindow),
                        )
                    } else {
                        tmux_action("create-window", tr("Window", "窗口"), 'w', &["new-window"])
                    },
                    Action::new(
                        "new-session",
                        tr("Session", "会话"),
                        's',
                        ActionCommand::NewSession,
                    ),
                ]);
            } else {
                actions.extend([
                    tmux_action("new", tr("Window", "窗口"), 'w', &["new-window"]),
                    nav(
                        "create-pane",
                        tr("Pane", "窗格"),
                        'p',
                        kind,
                        options.at(View::CreatePane),
                    ),
                    Action::new(
                        "new-session",
                        tr("Session", "会话"),
                        's',
                        ActionCommand::NewSession,
                    ),
                ]);
                if executable("code") {
                    actions.push(tmux_action(
                        "editor",
                        tr("Open project in VS Code", "在 VS Code 中打开项目"),
                        'v',
                        &[
                            "new-window",
                            "-n",
                            "code",
                            "code .; exec ${SHELL:-/bin/sh} -l",
                        ],
                    ));
                }
            }
        }
        View::CreateWindow => {
            title = tr("Create Window", "创建窗口").into();
            if kind == StatusMenuKind::Menu || kind == StatusMenuKind::Tmux {
                back = View::Create;
            }
            actions.push(tmux_action(
                "new-window",
                tr("New window", "新建窗口"),
                'w',
                &["new-window"],
            ));
            if executable("code") {
                actions.push(tmux_action(
                    "editor",
                    tr("Open project in VS Code", "在 VS Code 中打开项目"),
                    'v',
                    &[
                        "new-window",
                        "-n",
                        "code",
                        "code .; exec ${SHELL:-/bin/sh} -l",
                    ],
                ));
            }
        }
        View::CreatePane => {
            title = tr("Create Pane", "创建窗格").into();
            back = View::Create;
            actions.extend([
                tmux_action(
                    "below",
                    tr("Split below", "向下分割"),
                    '-',
                    &["split-window", "-v"],
                ),
                tmux_action(
                    "right",
                    tr("Split right", "向右分割"),
                    '|',
                    &["split-window", "-h"],
                ),
            ]);
        }
        View::Kill => {
            title = tr("Close", "关闭").into();
            if kind == StatusMenuKind::Menu {
                actions.push(nav(
                    "kill-agent",
                    tr("Agent", "智能体"),
                    'a',
                    kind,
                    options.at(View::KillAgent),
                ));
            }
            for (view, id, label, key) in [
                (View::KillWindow, "kill-window", tr("Window", "窗口"), 'w'),
                (View::KillPane, "kill-pane", tr("Pane", "窗格"), 'p'),
                (
                    View::KillSession,
                    "kill-session",
                    tr("Session", "会话"),
                    's',
                ),
            ] {
                actions.push(nav(id, label, key, kind, options.at(view)));
            }
        }
        View::KillAgent | View::KillWindow | View::KillPane | View::KillSession => {
            back = if options.view == View::KillAgent
                && kind == StatusMenuKind::Agent
                && options.from_menu
            {
                View::Root
            } else {
                View::Kill
            };
            let (target, detail) = match options.view {
                View::KillAgent => (KillTarget::Agent, agent_title(context)),
                View::KillWindow => (KillTarget::Window, tmux(&["display-message", "-p", "-t", &context.pane, tr("Window #{window_index}:#{window_name} (#{window_id}) · Session #{session_name}", "窗口 #{window_index}:#{window_name} (#{window_id}) · 会话 #{session_name}")]).unwrap_or_else(|_| context.window.clone())),
                View::KillPane => (KillTarget::Pane, tmux(&["display-message", "-p", "-t", &context.pane, tr("Pane #{pane_index} (#{pane_id}) · #{pane_current_command} · Window #{window_index}:#{window_name}", "窗格 #{pane_index} (#{pane_id}) · #{pane_current_command} · 窗口 #{window_index}:#{window_name}")]).unwrap_or_else(|_| context.pane.clone())),
                View::KillSession => (KillTarget::Session, tmux(&["display-message", "-p", "-t", &context.pane, tr("Session #{session_name} (#{session_id})", "会话 #{session_name} (#{session_id})")]).unwrap_or_else(|_| context.session.clone())),
                _ => unreachable!(),
            };
            title = format!("{} {}?", tr("Close", "关闭"), target.label());
            actions.push(Action {
                id: "summary:target".into(),
                ..Action::note(&detail)
            });
            if !matches!(target, KillTarget::Agent) || context.agent.is_some() {
                actions.push(Action::new(
                    "confirm-kill",
                    &format!("{} {}", tr("Close", "关闭"), target.label()),
                    'y',
                    ActionCommand::Kill(target),
                ));
            } else {
                actions.push(Action::note(tr(
                    "No running Agent",
                    "当前没有运行中的智能体",
                )));
            }
        }
        View::AgentTarget => {
            title = tr("Choose Agent", "选择智能体").into();
            if let Ok(targets) = agent_targets(&context.window) {
                for (index, (pane, _)) in targets.iter().enumerate() {
                    actions.push(Action::new(
                        &format!("target:{pane}"),
                        &format!("{} {pane}", tr("Agent", "智能体")),
                        list_shortcut(index),
                        ActionCommand::AgentTarget(pane.clone()),
                    ));
                }
            }
        }
        View::Launch => {
            title = if kind == StatusMenuKind::Menu {
                tr("Create Agent", "创建智能体").into()
            } else {
                tr("Launch · choose Agent", "启动 · 选择智能体").into()
            };
            if kind == StatusMenuKind::Menu || kind == StatusMenuKind::Tmux {
                back = View::Create;
            }
            actions.push(quick_create(
                (|| LaunchSettings::load(&Paths::discover()?))(),
            ));
            append_provider_choices(&mut actions, kind, options);
        }
        View::DirectionTool => {
            title = tr("Choose CLI", "选择命令行工具").into();
            back = View::Configure;
            append_provider_choices(&mut actions, kind, options);
        }
        View::LaunchEffort => {
            title = tr("Reasoning effort", "推理档位").into();
            back = View::Configure;
            for (index, effort) in std::iter::once(None)
                .chain(options.tool.efforts().iter().copied().map(Some))
                .enumerate()
            {
                let label = effort.unwrap_or(tr("CLI default", "CLI 默认值"));
                actions.push(nav(
                    &format!("effort:{}", effort.unwrap_or("default")),
                    &choice_label(label, options.effort.as_deref() == effort),
                    list_shortcut(index),
                    kind,
                    MenuOptions {
                        effort: effort.map(str::to_owned),
                        dispatch_tier: if options.dispatch_auto {
                            None
                        } else {
                            options.dispatch_tier
                        },
                        dispatch_auto: false,
                        ..options.at(View::Configure)
                    },
                ));
            }
        }
        View::Configure => {
            let managed = options.launch_target != LaunchTarget::Agent;
            let launch = match options.launch_target {
                LaunchTarget::Agent => tr("Launch", "启动"),
                LaunchTarget::Direction => tr("New session with Agent", "新会话与智能体"),
                LaunchTarget::Executor => tr("Add Agent", "添加智能体"),
            };
            title = if managed {
                launch.into()
            } else {
                format!("{launch} {}", options.tool.label())
            };
            back = if managed { View::Create } else { View::Launch };
            if managed {
                actions.push(nav(
                    "launch-cli",
                    &format!("CLI · {}", options.tool.label()),
                    'c',
                    kind,
                    options.at(View::DirectionTool),
                ));
                if options.launch_target == LaunchTarget::Executor {
                    if options.dispatch_auto && options.dispatch_tier.is_none() {
                        actions.push(Action::note(tr("Automatic task grading", "自动任务分级")));
                    }
                    for (tier, label, key) in [
                        (crate::kanban::DispatchTier::Luna, "Luna", '1'),
                        (crate::kanban::DispatchTier::Terra, "Terra", '2'),
                        (crate::kanban::DispatchTier::Sol, "Sol", '3'),
                    ] {
                        let mut next = options.at(View::Configure);
                        next.dispatch_tier = Some(tier);
                        next.dispatch_auto = true;
                        actions.push(nav(
                            &format!("executor-tier:{label}"),
                            &choice_label(
                                label,
                                options.dispatch_auto && options.dispatch_tier == Some(tier),
                            ),
                            key,
                            kind,
                            next,
                        ));
                    }
                }
            } else {
                actions.push(Action::note(&context.cwd));
            }
            if options.tool == Tool::Codex && !managed {
                let recommendations = codex_radar_menu_recommendations();
                if recommendations.is_empty() {
                    actions.push(Action::note(tr(
                        "Recommendations unavailable · using Codex defaults",
                        "推荐暂不可用 · 将使用 Codex 默认值",
                    )));
                } else {
                    actions.push(Action::note(tr("Scenario recommendations", "场景推荐")));
                }
                for (index, recommendation) in recommendations.iter().enumerate() {
                    let Some(id) = recommendation.get("id").and_then(serde_json::Value::as_str)
                    else {
                        continue;
                    };
                    let Some(label) = recommendation
                        .get("label")
                        .and_then(serde_json::Value::as_str)
                    else {
                        continue;
                    };
                    if !valid_recommendation_id(id) {
                        continue;
                    }
                    // Numeric shortcuts avoid conflicting with mode, permission,
                    // and navigation keys. Further scenes remain selectable by
                    // arrow keys or mouse instead of being silently hidden.
                    let key = "23456789".chars().nth(index).unwrap_or('\0');
                    actions.push(nav(
                        &format!("recommendation:{id}"),
                        &choice_label(
                            &codex_recommendation_label(label),
                            options.recommendation.as_deref() == Some(id),
                        ),
                        key,
                        kind,
                        MenuOptions {
                            recommendation: Some(id.into()),
                            model: None,
                            effort: None,
                            launch_error: None,
                            ..options.at(View::Configure)
                        },
                    ));
                }
                if let Some(scenes) = codex_radar_cache().and_then(|cache| {
                    cache
                        .get("unavailable_scenes")
                        .and_then(serde_json::Value::as_array)
                        .cloned()
                }) {
                    for scene in scenes {
                        let label = scene
                            .get("label")
                            .and_then(serde_json::Value::as_str)
                            .map(sanitize_remote_label)
                            .or_else(|| {
                                (scene.get("key").and_then(serde_json::Value::as_str)
                                    == Some("computer"))
                                .then(|| tr("Computer automation", "电脑自动化").into())
                            });
                        if let Some(label) = label.filter(|label| !label.is_empty()) {
                            actions.push(Action::note(&format!(
                                "{} · {}",
                                label,
                                tr("recommendation unavailable", "暂无推荐")
                            )));
                        }
                    }
                }
                if codex_radar_cache().is_some_and(|cache| {
                    cache
                        .get("catalog_verified")
                        .and_then(serde_json::Value::as_bool)
                        == Some(false)
                }) {
                    actions.push(Action::note(tr(
                        "Model availability not verified",
                        "模型可用性未验证",
                    )));
                }
                actions.push(nav(
                    "codex:defaults",
                    &choice_label(
                        tr(
                            "Codex defaults · choose model after launch",
                            "Codex 默认值 · 启动后可选模型",
                        ),
                        options.recommendation.is_none(),
                    ),
                    '0',
                    kind,
                    MenuOptions {
                        recommendation: None,
                        launch_error: None,
                        ..options.at(View::Configure)
                    },
                ));
            } else if options.tool == Tool::Traex && !managed {
                actions.push(Action::note(tr("Scene", "场景")));
                if !options.preset.is_team() {
                    actions.push(nav(
                        "native",
                        &choice_label(tr("CLI default", "CLI 默认值"), options.scene.is_none()),
                        '0',
                        kind,
                        MenuOptions {
                            scene: None,
                            launch_error: None,
                            ..options.at(View::Configure)
                        },
                    ));
                }
                for &(scene, key) in Scene::choices(options.tool) {
                    actions.push(nav(
                        scene.name(),
                        &choice_label(
                            scene.label(),
                            options
                                .scene
                                .or(options.preset.is_team().then_some(Scene::Daily))
                                == Some(scene),
                        ),
                        key,
                        kind,
                        MenuOptions {
                            scene: Some(scene),
                            launch_error: None,
                            ..options.at(View::Configure)
                        },
                    ));
                }
            }
            if options.tool != Tool::Dsh
                && !options.preset.is_team()
                && options.recommendation.is_none()
            {
                actions.push(Action::new(
                    "launch-model",
                    &format!(
                        "{} · {}",
                        tr("Model", "模型"),
                        options
                            .model
                            .as_deref()
                            .unwrap_or(tr("CLI default", "CLI 默认值"))
                    ),
                    'm',
                    ActionCommand::LaunchModelPrompt,
                ));
                if !options.tool.efforts().is_empty() {
                    actions.push(nav(
                        "launch-effort",
                        &format!(
                            "{} · {}",
                            tr("Reasoning effort", "推理档位"),
                            options
                                .effort
                                .as_deref()
                                .unwrap_or(tr("CLI default", "CLI 默认值"))
                        ),
                        'e',
                        kind,
                        options.at(View::LaunchEffort),
                    ));
                }
            }
            if !managed && Preset::Team.available(options.tool) {
                actions.push(Action::note(tr("Mode", "模式")));
                for (preset, key) in [(Preset::Single, 's'), (Preset::Team, 't')] {
                    if !preset.available(options.tool) {
                        continue;
                    }
                    actions.push(nav(
                        preset.name(),
                        &choice_label(preset.label(), options.preset == preset),
                        key,
                        kind,
                        MenuOptions {
                            preset,
                            model: (!preset.is_team()).then(|| options.model.clone()).flatten(),
                            effort: (!preset.is_team())
                                .then(|| options.effort.clone())
                                .flatten(),
                            launch_error: None,
                            ..options.at(View::Configure)
                        },
                    ));
                }
            }
            if options.preset.is_team() {
                actions.push(Action::note(tr("Collaboration", "协作方式")));
                for (panes, key, label) in [
                    (false, 'n', tr("Native subagents", "原生子代理")),
                    (true, 'm', tr("tmux panes", "tmux 窗格")),
                ] {
                    actions.push(nav(
                        if panes { "panes" } else { "native" },
                        &choice_label(label, options.panes == panes),
                        key,
                        kind,
                        MenuOptions {
                            panes,
                            launch_error: None,
                            ..options.at(View::Configure)
                        },
                    ));
                }
            }
            if options.tool == Tool::Codex {
                actions.push(Action::note(tr("Options", "选项")));
                actions.push(nav(
                    "permission:toggle",
                    &format!(
                        "{}: {} · {}",
                        tr("Permission", "权限"),
                        options.mode().label(),
                        tr("toggle", "切换")
                    ),
                    'p',
                    kind,
                    MenuOptions {
                        yolo: options.next_permission() == LaunchMode::Yolo,
                        permission: options.next_permission().extra(),
                        dispatch_tier: if options.dispatch_auto {
                            None
                        } else {
                            options.dispatch_tier
                        },
                        dispatch_auto: false,
                        launch_error: None,
                        ..options.at(View::Configure)
                    },
                ));
                if managed {
                    actions.push(Action::note(&codex_speed_summary(options)));
                }
                for (speed, key) in [(CodexSpeed::Fast, 'f'), (CodexSpeed::Ultrafast, 'u')] {
                    actions.push(nav(
                        &format!("speed:{}", speed.name()),
                        &choice_label(
                            speed.label(),
                            selected_codex_speed(options.speed, options.no_fast) == Some(speed),
                        ),
                        key,
                        kind,
                        MenuOptions {
                            speed: Some(speed),
                            no_fast: false,
                            dispatch_tier: if options.dispatch_auto {
                                None
                            } else {
                                options.dispatch_tier
                            },
                            dispatch_auto: false,
                            launch_error: None,
                            ..options.at(View::Configure)
                        },
                    ));
                }
            } else if options.tool.supports_permission() {
                actions.push(nav(
                    "permission:toggle",
                    &format!(
                        "{}: {} · {}",
                        tr("Permission", "权限"),
                        options.mode().label(),
                        tr("toggle", "切换")
                    ),
                    'p',
                    kind,
                    MenuOptions {
                        yolo: options.next_permission() == LaunchMode::Yolo,
                        permission: options.next_permission().extra(),
                        dispatch_tier: if options.dispatch_auto {
                            None
                        } else {
                            options.dispatch_tier
                        },
                        dispatch_auto: false,
                        launch_error: None,
                        ..options.at(View::Configure)
                    },
                ));
            } else if options.tool.team() {
                actions.push(Action::note(tr("Auto approval", "自动审批")));
            }
            if !managed {
                actions.push(Action {
                    id: "summary".into(),
                    ..Action::note("")
                });
            }
            if let Some(error) = &options.launch_error {
                actions.push(Action {
                    id: "launch-error".into(),
                    ..Action::note(&format!("{}: {error}", tr("Launch failed", "启动失败")))
                });
            }
            if options.tool.available()
                && options.preset.available(options.tool)
                && (!managed || options.tool.supports_direction())
            {
                actions.push(Action::new(
                    "start",
                    &format!("▶ {launch}"),
                    '\r',
                    ActionCommand::Launch(LaunchSettings::from_options(options)),
                ));
            } else {
                actions.push(Action::note(tr(
                    "Required CLI / agent-team is unavailable",
                    "所需命令行工具 / agent-team 不可用",
                )));
            }
        }
        View::Panes => {
            title = tr("Layout", "布局").into();
            actions.extend([
                tmux_action(
                    "zoom",
                    tr("Zoom / unzoom", "放大 / 还原"),
                    'z',
                    &["resize-pane", "-Z"],
                ),
                tmux_action(
                    "even-horizontal",
                    tr("Even horizontal", "水平平铺"),
                    'h',
                    &["select-layout", "even-horizontal"],
                ),
                tmux_action(
                    "even-vertical",
                    tr("Even vertical", "垂直平铺"),
                    'v',
                    &["select-layout", "even-vertical"],
                ),
                tmux_action(
                    "layout",
                    tr("Main vertical (prefix Alt+4)", "主窗格在左（前缀键 Alt+4）"),
                    '4',
                    &["select-layout", "main-vertical"],
                ),
                tmux_action(
                    "tiled",
                    tr("Tile panes", "平铺窗格"),
                    't',
                    &["select-layout", "tiled"],
                ),
            ]);
        }
        View::Team => {
            title = format!(
                "{} · {}",
                tr("Team", "团队"),
                context.role.as_deref().unwrap_or(tr("members", "成员"))
            );
            for (index, member) in context.team.iter().enumerate() {
                let label = format!(
                    "{}{}",
                    if member.pane == context.pane {
                        tr("Current: ", "当前：")
                    } else {
                        tr("Go to ", "前往")
                    },
                    member.label
                );
                actions.push(Action::new(
                    &format!("member:{}", member.pane),
                    &label,
                    list_shortcut(index),
                    ActionCommand::Focus(member.pane.clone()),
                ));
            }
            if !context.team.is_empty() {
                actions.push(tmux_action(
                    "layout",
                    tr("Restore team layout (Alt+4)", "恢复团队布局（Alt+4）"),
                    'L',
                    &["select-layout", "main-vertical"],
                ));
            }
        }
        View::Botmux => {
            title = "Botmux".into();
            if kind == StatusMenuKind::Agent {
                back = View::More;
            }
            actions.push(Action::note(tr(
                "Connect by pasting /adopt in a Feishu topic",
                "在飞书话题中粘贴 /adopt 连接",
            )));
            if context.agent.is_some() {
                if context.role.as_deref().is_some_and(|role| role != "lead") {
                    if let Some(lead) = context.team.iter().find(|m| m.label.starts_with("lead")) {
                        actions.push(Action::new(
                            "botmux-lead",
                            tr("Go to team lead (recommended)", "前往团队主窗口（推荐）"),
                            'l',
                            ActionCommand::Focus(lead.pane.clone()),
                        ));
                    }
                }
                actions.push(Action::new(
                    "botmux-connect",
                    tr(
                        "Prepare this pane's connect command...",
                        "生成当前窗格的连接命令...",
                    ),
                    'c',
                    ActionCommand::Botmux("connect".into()),
                ));
            }
            for (id, label, key) in [
                ("status", tr("Daemon status...", "守护进程状态..."), 's'),
                (
                    "list",
                    tr(
                        "List connections / disconnect help...",
                        "连接列表 / 断开说明...",
                    ),
                    'i',
                ),
                ("dashboard", tr("Dashboard URL...", "控制面板网址..."), 'd'),
                ("start", tr("Start botmux...", "启动 Botmux..."), 'r'),
                (
                    "setup",
                    tr("Configure Feishu bot...", "配置飞书机器人..."),
                    'u',
                ),
            ] {
                actions.push(Action::new(
                    &format!("botmux-{id}"),
                    label,
                    key,
                    ActionCommand::Botmux(id.into()),
                ));
            }
        }
        View::More => {
            actions.extend(agent_commands(context, true));
            if kind == StatusMenuKind::Agent && botmux_available() {
                actions.push(nav(
                    "botmux",
                    tr("Botmux...", "Botmux..."),
                    'b',
                    kind,
                    options.at(View::Botmux),
                ));
            }
        }
        View::ResetCard => {
            title = tr("Codex reset cards", "Codex 重置卡").into();
            if kind == StatusMenuKind::Agent {
                actions.extend(reset_card_actions(context));
            }
        }
        View::Root => match kind {
            StatusMenuKind::Menu => {
                let submenu = |view| MenuOptions {
                    from_menu: true,
                    focus_agent: false,
                    ..options.at(view)
                };
                actions.extend([
                    nav(
                        "create",
                        tr("Create", "创建"),
                        'c',
                        kind,
                        submenu(View::Create),
                    ),
                    nav(
                        "switch",
                        tr("Switch", "切换"),
                        's',
                        kind,
                        submenu(View::Switch),
                    ),
                    nav("close", tr("Close", "关闭"), 'x', kind, submenu(View::Kill)),
                    nav(
                        "layout",
                        tr("Layout", "布局"),
                        'l',
                        kind,
                        submenu(View::Panes),
                    ),
                ]);
                actions.push(nav(
                    "extract",
                    tr("Extract", "提取"),
                    'e',
                    kind,
                    options.at(View::Extract),
                ));
                actions.push(tmux_action(
                    "detach",
                    tr("Detach", "断开连接"),
                    'd',
                    &["detach-client"],
                ));
                actions.push(nav(
                    "host",
                    tr("Host / SSH", "主机 / SSH"),
                    'h',
                    StatusMenuKind::Host,
                    MenuOptions {
                        from_menu: true,
                        focus_agent: false,
                        ..options.at(View::Root)
                    },
                ));
                actions.push(Action::new(
                    "metrics",
                    tr("CPU / resources", "CPU / 资源"),
                    'r',
                    ActionCommand::Metrics,
                ));
            }
            StatusMenuKind::Sidebar => {
                actions.push(Action::new(
                    "visibility",
                    tr("Show / hide Sidebar", "显示 / 隐藏侧边栏"),
                    'v',
                    ActionCommand::SidebarToggle,
                ));
                actions.push(Action::new(
                    "details",
                    tr("Toggle details", "切换详情"),
                    'd',
                    ActionCommand::SidebarDetails,
                ));
                actions.push(Action::new(
                    "attention-next",
                    tr("Next attention", "下一条提醒"),
                    'n',
                    ActionCommand::AttentionNext,
                ));
                actions.push(Action::new(
                    "reload",
                    tr("Reload Workbench", "重新加载工作台"),
                    'r',
                    ActionCommand::Reload,
                ));
            }
            StatusMenuKind::Tmux => {
                actions.extend([
                    nav(
                        "create",
                        tr("Create", "创建"),
                        'c',
                        kind,
                        options.at(View::Create),
                    ),
                    nav(
                        "switch",
                        tr("Switch", "切换"),
                        's',
                        kind,
                        options.at(View::Switch),
                    ),
                    nav(
                        "panes",
                        tr("Layout", "布局"),
                        'l',
                        kind,
                        options.at(View::Panes),
                    ),
                    nav(
                        "kill",
                        tr("Close", "关闭"),
                        'k',
                        kind,
                        options.at(View::Kill),
                    ),
                    tmux_action("detach", tr("Detach", "断开连接"), 'd', &["detach-client"]),
                ]);
            }
            StatusMenuKind::Agent => {
                actions.extend(agent_commands(context, false));
                if context.input_available
                    && matches!(context.state, BaseState::Idle | BaseState::Working)
                {
                    if let Some(agent) = &context.agent {
                        for (name, key, input) in
                            crate::menu_skills::shortcuts(agent.kind, &context.cwd)
                        {
                            actions.push(Action::new(
                                &format!("skill:{name}"),
                                &format!("{name} · {}", tr("Skill", "技能")),
                                key,
                                ActionCommand::Agent(input),
                            ));
                        }
                    }
                }
                actions.push(Action::new(
                    "usage",
                    if reset_card_installed(context) {
                        tr("Usage & reset cards...", "用量与重置卡...")
                    } else {
                        tr("Usage summary...", "使用量总结...")
                    },
                    'u',
                    ActionCommand::Usage,
                ));
                if !agent_commands(context, true).is_empty() || botmux_available() {
                    actions.push(nav(
                        "more",
                        tr("More...", "更多..."),
                        'm',
                        kind,
                        options.at(View::More),
                    ));
                }
                if !context.team.is_empty() {
                    actions.push(nav(
                        "team",
                        tr("Team members & progress...", "团队成员与进度..."),
                        't',
                        kind,
                        options.at(View::Team),
                    ));
                }
            }
            StatusMenuKind::Host => {
                if let Ok(output) = Command::new("ssh-connect").args(["hosts", "list"]).output() {
                    if output.status.success() {
                        for (index, host) in String::from_utf8_lossy(&output.stdout)
                            .lines()
                            .filter(|h| !h.is_empty())
                            .enumerate()
                        {
                            actions.push(Action::new(
                                &format!("host:{host}"),
                                host,
                                list_shortcut(index),
                                ActionCommand::Host(host.into()),
                            ));
                        }
                    }
                }
                if actions.is_empty() {
                    actions.push(Action::note(tr(
                        "No SSH hosts available",
                        "没有可用的 SSH 主机",
                    )));
                }
            }
        },
    }
    if options.view != View::Root {
        let back_options = options.at(back);
        let back_options = if kind == StatusMenuKind::Menu && back == View::Root {
            MenuOptions {
                from_menu: false,
                ..back_options
            }
        } else {
            back_options
        };
        actions.push(nav(
            "back",
            crate::menu_footer::back_label(),
            crate::menu_footer::BACK_KEY,
            kind,
            back_options,
        ));
    } else if options.from_menu && kind != StatusMenuKind::Menu {
        actions.push(nav(
            "back",
            crate::menu_footer::back_label(),
            crate::menu_footer::BACK_KEY,
            StatusMenuKind::Menu,
            MenuOptions {
                from_menu: false,
                ..options.at(View::Root)
            },
        ));
    }
    (title, actions)
}

fn botmux_available() -> bool {
    executable("botmux") && executable("python3") && executable("workbench-botmux")
}

fn reset_card_installed(context: &Context) -> bool {
    context.agent.as_ref().is_some_and(|agent| {
        agent.kind == AgentKind::Codex
            && crate::menu_skills::installed(agent.kind, &context.cwd, "codex-reset-card")
    })
}

fn reset_card_actions(context: &Context) -> Vec<Action> {
    if !context.input_available
        || !matches!(context.state, BaseState::Idle | BaseState::Working)
        || !reset_card_installed(context)
    {
        return vec![];
    }
    [
        (
            "reset-card-schedule",
            tr("Schedule card · 5 min before expiry", "到期前 5 分钟用卡"),
            's',
            tr(
                "Schedule the earliest-expiring available Codex reset card for 5 minutes before its expiration. If a task already exists for this card, verify and reuse it. Schedule only this one card, and report the execution time, expiration and task status.",
                "查询可用 Codex 重置卡，将最早到期的一张安排在到期前 5 分钟使用；如果已有该卡的定时任务，核对并复用。只安排这一张，完成后报告执行时间、到期时间和任务状态。",
            ),
        ),
        (
            "reset-card-manage",
            tr("View / adjust scheduled tasks", "查看／调整定时任务"),
            'a',
            tr(
                "Inspect existing Codex reset-card timers and redemption receipts. List each task's name, selected card, execution time and current status so I can cancel or reschedule it.",
                "查询现有 Codex 重置卡定时任务及执行回执，列出任务名称、对应卡片、执行时间和当前状态，以便我取消或改期。",
            ),
        ),
    ]
    .into_iter()
    .map(|(id, label, key, request)| {
        Action::new(
            id,
            label,
            key,
            ActionCommand::Agent(format!("$codex-reset-card {request}")),
        )
    })
    .collect()
}

fn agent_title(context: &Context) -> String {
    let Some(agent) = &context.agent else {
        return format!(
            "{} · {}",
            tr("No foreground agent", "没有前台智能体"),
            context.pane
        );
    };
    let name = agent.kind.display_name();
    let state = match context.state {
        BaseState::Idle => tr("idle", "空闲"),
        BaseState::Working => tr("working", "运行中"),
        BaseState::Blocked => tr("needs input", "需要输入"),
        BaseState::Unknown => tr("state unknown", "状态未知"),
    };
    format!(
        "{name} · {state} · {}{}",
        context.pane,
        context
            .role
            .as_ref()
            .map(|r| format!(" · {r}"))
            .unwrap_or_default()
    )
}

// Provider-specific, conservative built-ins. No generic /side or /fork fallback.
// Busy-safe Codex commands follow SlashCommand::available_during_task.
fn catalog(kind: AgentKind) -> &'static [(&'static str, char, bool, bool)] {
    match kind {
        AgentKind::Codex => &[
            ("/goal", 'g', true, false),
            ("/side", 's', true, false),
            ("/fast", 'f', true, false),
            ("/plan", 'p', false, true),
            ("/compact", 'c', false, true),
            ("/fork", 'f', false, true),
            ("/diff", 'd', true, true),
            ("/status", 'i', true, true),
            ("/model", 'm', true, true),
            ("/permissions", 'a', true, true),
        ],
        AgentKind::Claude => &[
            ("/btw", 'b', true, false),
            ("/plan", 'p', false, true),
            ("/compact", 'c', false, true),
            ("/status", 'i', false, true),
            ("/model", 'm', false, true),
            ("/permissions", 'a', false, true),
            ("/resume", 'r', false, true),
            ("/help", 'h', false, true),
        ],
        // TraeX distinguishes a tool-free /btw answer from a /side thread.
        // Keep the common quick question in front and the separate thread in More.
        AgentKind::Trae => &[
            ("/goal", 'g', false, false),
            ("/btw", 'b', true, false),
            ("/plan", 'p', false, true),
            ("/compact", 'c', false, true),
            ("/side", 's', false, true),
            ("/help", 'h', false, true),
        ],
        AgentKind::Opencode => &[
            ("/sessions", 's', false, false),
            ("/compact", 'c', false, true),
            ("/models", 'm', false, true),
            ("/help", 'h', false, true),
            ("/details", 'd', false, true),
            ("/thinking", 't', false, true),
        ],
        AgentKind::Pi | AgentKind::Antigravity | AgentKind::Dsh => &[],
    }
}

fn agent_commands(context: &Context, more: bool) -> Vec<Action> {
    let Some(agent) = &context.agent else {
        return vec![];
    };
    if !context.input_available || matches!(context.state, BaseState::Blocked | BaseState::Unknown)
    {
        return if more {
            vec![]
        } else {
            vec![Action::note("Return to the agent prompt, then reopen")]
        };
    }
    let mut actions: Vec<_> = catalog(agent.kind)
        .iter()
        .filter(|(_, _, busy, extra)| *extra == more && (context.state == BaseState::Idle || *busy))
        .map(|(command, key, _, _)| {
            Action::new(
                command,
                command,
                *key,
                ActionCommand::Agent((*command).into()),
            )
        })
        .collect();
    if !more {
        actions.insert(
            0,
            Action::note("Prefill only · press Enter in agent to send"),
        );
    }
    actions
}

fn choice_label(label: &str, selected: bool) -> String {
    format!("{} {label}", if selected { "●" } else { "○" })
}

// Preview fields from the launcher's local JSON and the recommendation cache.
// Preparing the cache happens once when the interactive Codex Configure view opens.
// The launcher remains responsible for validation and the actual launch plan.
fn launch_summary(options: &MenuOptions) -> Result<Vec<String>> {
    let team = options.preset.is_team();
    if options.tool == Tool::Codex {
        let mut config = serde_json::Map::new();
        let recommendation = options
            .recommendation
            .as_deref()
            .and_then(codex_radar_recommendation);
        if options.recommendation.is_some() {
            if let Some(recommendation) = recommendation.as_ref() {
                for key in ["model", "effort"] {
                    if let Some(value) = recommendation.get(key).and_then(serde_json::Value::as_str)
                    {
                        config.insert(key.into(), serde_json::Value::String(value.into()));
                    }
                }
                if team {
                    for (target, source) in [
                        ("worker_model", "worker_model"),
                        ("worker_effort", "worker_effort"),
                    ] {
                        if let Some(value) = recommendation
                            .get(source)
                            .and_then(serde_json::Value::as_str)
                        {
                            config.insert(target.into(), serde_json::Value::String(value.into()));
                        }
                    }
                }
            }
        }
        let mut missing = resolve_codex_summary_tiers(&mut config, team);
        for (key, value) in [("model", &options.model), ("effort", &options.effort)] {
            if let Some(value) = value {
                config.insert(key.into(), serde_json::Value::String(value.clone()));
                missing = false;
            }
        }
        config.remove("fast");
        let mut lines = summary_lines(&serde_json::Value::Object(config), team)?;
        if missing {
            lines.push(
                tr(
                    "No recommendation selected; using Codex defaults",
                    "未选择可用的推荐档位；将使用 Codex 默认值",
                )
                .into(),
            );
        }
        lines.insert(
            0,
            format!("{}: {}", tr("Permission", "权限"), options.mode().label()),
        );
        lines.insert(1, codex_speed_summary(options));
        return Ok(lines);
    }

    let scene_tool = options.tool == Tool::Traex && (team || options.scene.is_some());
    if !scene_tool && !team {
        return summary_lines(&serde_json::json!({}), false);
    }
    let launcher = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .map(|dir| dir.join("agent-team"))
        .find(|path| path.is_file())
        .and_then(|path| path.canonicalize().ok());
    let teams_path = launcher
        .as_ref()
        .and_then(|path| path.parent())
        .and_then(|dir| dir.parent())
        .map(|root| root.join("config/teams.json"))
        .ok_or("agent-team configuration is missing")?;
    let defaults: serde_json::Value = serde_json::from_slice(&std::fs::read(teams_path)?)?;
    let paths = Paths::discover()?;
    let personal_path = paths
        .config_dir
        .parent()
        .unwrap()
        .join("agent-team/config.json");
    let personal: serde_json::Value = match std::fs::read(personal_path) {
        Ok(bytes) => serde_json::from_slice(&bytes)?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => serde_json::json!({}),
        Err(error) => return Err(error.into()),
    };
    let tool = options.tool.name();
    let (base, extra) = if scene_tool {
        (
            defaults
                .get(tool)
                .and_then(|value| value.get("scenes"))
                .and_then(|value| value.get(options.scene.unwrap_or_default().name())),
            personal
                .get(tool)
                .and_then(|value| value.get("scenes"))
                .and_then(|value| value.get(options.scene.unwrap_or_default().name())),
        )
    } else {
        (
            defaults.get(tool).and_then(|value| value.get("team")),
            personal.get(tool).and_then(|value| value.get("team")),
        )
    };
    let mut config = base
        .and_then(serde_json::Value::as_object)
        .ok_or("agent-team configuration is missing")?
        .clone();
    if let Some(extra) = extra.and_then(serde_json::Value::as_object) {
        config.extend(extra.clone());
    }
    summary_lines(&serde_json::Value::Object(config), team)
}

fn selected_codex_speed(speed: Option<CodexSpeed>, no_fast: bool) -> Option<CodexSpeed> {
    speed.or_else(|| (!no_fast).then_some(CodexSpeed::default()))
}

fn codex_speed_label(speed: Option<CodexSpeed>, no_fast: bool) -> &'static str {
    selected_codex_speed(speed, no_fast)
        .map(CodexSpeed::label)
        .unwrap_or_else(|| tr("Standard (saved)", "标准（已保存）"))
}

fn codex_speed_summary(options: &MenuOptions) -> String {
    format!(
        "{}: {}",
        tr("Speed", "速度"),
        codex_speed_label(options.speed, options.no_fast),
    )
}

fn codex_speed_config(options: &MenuOptions) -> [String; 2] {
    let tier = selected_codex_speed(options.speed, options.no_fast)
        .map(CodexSpeed::name)
        .unwrap_or("default");
    ["-c".into(), format!("service_tier=\"{tier}\"")]
}

fn codex_recommendation_label(label: &str) -> String {
    sanitize_remote_label(label.strip_suffix(" + Fast").unwrap_or(label))
}

fn valid_recommendation_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 96
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
}

fn parse_recommendation_id(value: &str) -> std::result::Result<String, String> {
    if valid_recommendation_id(value) {
        Ok(value.to_owned())
    } else {
        Err("invalid recommendation id".into())
    }
}

fn sanitize_remote_label(value: &str) -> String {
    value
        .chars()
        .filter(|character| !character.is_control() && *character != '#')
        .take(120)
        .collect()
}

fn codex_radar_cache() -> Option<serde_json::Value> {
    let cache_root = std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".cache")))?;
    let cache_path = cache_root.join("agent-team/recommendations.json");
    let bytes = std::fs::read(cache_path).ok()?;
    let cache: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    (cache.get("version").and_then(serde_json::Value::as_u64) == Some(2)).then_some(cache)
}

fn codex_radar_recommendations() -> Vec<serde_json::Value> {
    codex_radar_cache()
        .and_then(|cache| cache.get("recommendations").cloned())
        .and_then(|recommendations| recommendations.get("items").cloned())
        .and_then(|items| items.as_array().cloned())
        .unwrap_or_default()
        .into_iter()
        .filter(|item| {
            let id = item.get("id").and_then(serde_json::Value::as_str);
            let label = item.get("label").and_then(serde_json::Value::as_str);
            id.is_some_and(valid_recommendation_id)
                && label.is_some()
                && item
                    .get("model")
                    .and_then(serde_json::Value::as_str)
                    .is_some()
                && item
                    .get("effort")
                    .and_then(serde_json::Value::as_str)
                    .is_some()
        })
        .collect()
}

fn codex_radar_model_version(model: &str) -> Vec<u64> {
    let bytes = model.as_bytes();
    let Some(mut end) = bytes.iter().position(u8::is_ascii_digit) else {
        return Vec::new();
    };
    let start = end;
    while end < bytes.len() {
        if bytes[end].is_ascii_digit() {
            end += 1;
        } else if bytes[end] == b'.' && end + 1 < bytes.len() && bytes[end + 1].is_ascii_digit() {
            end += 1;
        } else {
            break;
        }
    }
    model[start..end]
        .split('.')
        .filter_map(|part| part.parse().ok())
        .collect()
}

fn codex_radar_menu_recommendations() -> Vec<serde_json::Value> {
    let mut categories: Vec<(String, Vec<serde_json::Value>)> = Vec::new();
    for recommendation in codex_radar_recommendations() {
        let category = recommendation
            .get("source_key")
            .and_then(serde_json::Value::as_str)
            .filter(|key| !key.is_empty())
            .or_else(|| recommendation.get("id").and_then(serde_json::Value::as_str));
        let Some(category) = category else {
            continue;
        };
        if let Some(index) = categories
            .iter()
            .position(|(key, _)| key.as_str() == category)
        {
            categories[index].1.push(recommendation);
        } else {
            categories.push((category.to_owned(), vec![recommendation]));
        }
    }

    categories
        .into_iter()
        .filter_map(|(_, choices)| {
            choices
                .into_iter()
                .enumerate()
                .max_by_key(|(index, recommendation)| {
                    let version = recommendation
                        .get("model")
                        .and_then(serde_json::Value::as_str)
                        .map(codex_radar_model_version)
                        .unwrap_or_default();
                    (version, *index)
                })
                .map(|(_, recommendation)| recommendation)
        })
        .collect()
}

fn codex_radar_recommendation(id: &str) -> Option<serde_json::Value> {
    if !valid_recommendation_id(id) {
        return None;
    }
    let cache = codex_radar_cache()?;
    std::iter::once(&cache)
        .chain(
            cache
                .get("history")
                .and_then(serde_json::Value::as_array)
                .into_iter()
                .flatten(),
        )
        .flat_map(|snapshot| {
            snapshot
                .get("recommendations")
                .and_then(|r| r.get("items"))
                .and_then(serde_json::Value::as_array)
                .into_iter()
                .flatten()
        })
        .find(|item| item.get("id").and_then(serde_json::Value::as_str) == Some(id))
        .cloned()
}

fn has_summary_tier_pair(
    config: &serde_json::Map<String, serde_json::Value>,
    model: &str,
    effort: &str,
) -> bool {
    config
        .get(model)
        .and_then(serde_json::Value::as_str)
        .is_some_and(|value| !value.is_empty())
        && config
            .get(effort)
            .and_then(serde_json::Value::as_str)
            .is_some_and(|value| !value.is_empty())
}

fn resolve_codex_summary_tiers(
    config: &mut serde_json::Map<String, serde_json::Value>,
    team: bool,
) -> bool {
    let selected_pair = if team && has_summary_tier_pair(config, "lead_model", "lead_effort") {
        Some(("lead_model", "lead_effort"))
    } else if has_summary_tier_pair(config, "model", "effort") {
        Some(("model", "effort"))
    } else {
        None
    };
    if let Some((model, effort)) = selected_pair {
        if team {
            for (source, target) in [(model, "model"), (effort, "effort")] {
                if let Some(value) = config.get(source).cloned() {
                    config.insert(target.into(), value);
                }
            }
        }
        if !has_summary_tier_pair(config, "worker_model", "worker_effort") {
            config.remove("worker_model");
            config.remove("worker_effort");
        }
    } else {
        for key in [
            "model",
            "effort",
            "lead_model",
            "lead_effort",
            "worker_model",
            "worker_effort",
        ] {
            config.remove(key);
        }
    }
    config.remove("lead_model");
    config.remove("lead_effort");
    config
        .entry("fast")
        .or_insert(serde_json::Value::Bool(false));
    selected_pair.is_none()
}

fn summary_lines(config: &serde_json::Value, team: bool) -> Result<Vec<String>> {
    let model = config.get("model").and_then(|value| value.as_str());
    if model.is_none()
        && ["effort", "worker_model", "worker_effort"]
            .iter()
            .all(|key| config.get(key).and_then(|value| value.as_str()).is_none())
    {
        return Ok(vec![
            tr(
                "Model / thinking: tool defaults",
                "模型 / 推理：使用工具默认配置",
            )
            .into(),
        ]);
    }
    let model = model.unwrap_or(tr("tool default", "工具默认"));
    let effort = config
        .get("effort")
        .and_then(|value| value.as_str())
        .unwrap_or(tr("default", "默认"));
    let mut lines = vec![format!(
        "{}{model} · {effort}",
        if team {
            tr("Lead: ", "主代理：")
        } else {
            tr("Single: ", "单人：")
        }
    )];
    if team {
        let worker = config
            .get("worker_model")
            .and_then(|value| value.as_str())
            .unwrap_or(model);
        let effort = config
            .get("worker_effort")
            .and_then(|value| value.as_str())
            .unwrap_or(effort);
        lines.push(format!("{}{worker} · {effort}", tr("Worker: ", "子代理：")));
    }
    if let Some(fast) = config.get("fast").and_then(|value| value.as_bool()) {
        lines.push(format!(
            "{}{}",
            tr("Fast: ", "快速模式："),
            if fast {
                tr("on", "开启")
            } else {
                tr("off", "关闭")
            }
        ));
    }
    Ok(lines)
}

pub(crate) fn parse_launch_model(input: &str) -> std::result::Result<String, String> {
    let model = input.strip_suffix("[1m]").unwrap_or(input);
    if model.is_empty()
        || input.len() > 128
        || input.starts_with('-')
        || !model
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b".-_/+:@".contains(&byte))
    {
        return Err("Invalid model ID".into());
    }
    Ok(input.into())
}

fn configured_model_args(options: &MenuOptions) -> Result<Vec<String>> {
    if options.preset.is_team() && (options.model.is_some() || options.effort.is_some()) {
        return Err(
            "Choose a Team recommendation or use Single to set the model and effort".into(),
        );
    }
    let mut args = Vec::new();
    if let Some(model) = &options.model {
        args.extend(["--model".into(), parse_launch_model(model)?]);
    }
    if let Some(effort) = &options.effort {
        if !options.tool.efforts().contains(&effort.as_str()) {
            return Err("Invalid reasoning effort for this Agent".into());
        }
        args.extend(match options.tool {
            Tool::Codex | Tool::Traex => {
                vec!["-c".into(), format!("model_reasoning_effort={effort:?}")]
            }
            Tool::Pi => vec!["--thinking".into(), effort.clone()],
            _ => vec!["--effort".into(), effort.clone()],
        });
    }
    Ok(args)
}

fn launch_argv(options: &MenuOptions) -> Result<Vec<String>> {
    launch_argv_with_agent_team(options, || executable("agent-team"))
}

fn launch_argv_with_agent_team(
    options: &MenuOptions,
    agent_team_available: impl FnOnce() -> bool,
) -> Result<Vec<String>> {
    if options.tool.native_replacement().is_some() {
        return Err("Choose the native CLI for a new Agent".into());
    }
    if options.tool == Tool::Dsh {
        if options.preset.is_team()
            || options.panes
            || options.model.is_some()
            || options.effort.is_some()
            || options.recommendation.is_some()
            || options.yolo
            || options.no_fast
            || options.speed.is_some()
        {
            return Err("DeepSeek Harness launches with its Web profile settings".into());
        }
        let entry =
            crate::dsh::launcher().ok_or("The @deepseek-ai/dsh npm launcher is unavailable")?;
        let entry = entry
            .into_os_string()
            .into_string()
            .map_err(|_| "DeepSeek Harness launcher path must be UTF-8")?;
        let mut args = vec![entry];
        args.extend(crate::dsh::WEB_ARGS.iter().map(|arg| (*arg).into()));
        return Ok(args);
    }
    let configured = configured_model_args(options)?;
    // A standalone TraeX launch without a selected scene needs no Agent Team
    // catalog. Some installations expose an empty debug models response.
    let native_trae =
        options.tool == Tool::Traex && !options.preset.is_team() && options.scene.is_none();
    if native_trae || !options.tool.team() || !agent_team_available() {
        if options.preset.is_team() || options.recommendation.is_some() {
            return Err("The selected launch options require agent-team".into());
        }
        let mut args = vec![options.tool.executable().into()];
        args.extend(configured);
        if options.tool == Tool::Codex {
            args.extend(codex_speed_config(options));
        }
        args.extend(
            options
                .mode()
                .flags(options.tool)
                .iter()
                .map(|s| s.to_string()),
        );
        if options.yolo
            && crate::direction::cli_defaults::modes(options.tool.name())
                .contains(&LaunchMode::Yolo)
        {
            args.push(
                match options.tool {
                    Tool::Antigravity | Tool::Claude => "--dangerously-skip-permissions",
                    Tool::Traex => "--dangerously-bypass-approvals-and-sandbox",
                    _ => "--yolo",
                }
                .into(),
            );
        }
        return Ok(args);
    }
    let mut args = vec![
        "agent-team".into(),
        "start".into(),
        options.tool.name().into(),
    ];
    if options.tool == Tool::Codex {
        if let Some(recommendation) = options.recommendation.as_deref() {
            if !valid_recommendation_id(recommendation) {
                return Err("Invalid recommendation id".into());
            }
            args.extend(["--recommendation".into(), recommendation.into()]);
        }
        if let Some(speed) = selected_codex_speed(options.speed, options.no_fast) {
            args.extend(["--speed".into(), speed.name().into()]);
        } else {
            args.push("--no-fast".into());
        }
    } else if options.tool == Tool::Traex {
        if !Scene::choices(options.tool)
            .iter()
            .any(|(scene, _)| *scene == options.scene.unwrap_or_default())
        {
            return Err(format!(
                "Unknown {} scene: {}",
                options.tool.name(),
                options.scene.unwrap_or_default().name()
            )
            .into());
        }
        args.extend([
            "--scene".into(),
            options.scene.unwrap_or_default().name().into(),
        ]);
    }
    if options.preset.is_team() {
        args.push("--team".into());
        if options.panes {
            args.push("--tmux".into());
        }
    }
    if matches!(options.tool, Tool::Codex | Tool::Traex | Tool::Claude) && options.yolo {
        args.push("--yolo".into());
    } else if options.tool.supports_permission() && options.permission.is_some() {
        args.push("--no-yolo".into());
        args.extend(
            options
                .mode()
                .flags(options.tool)
                .iter()
                .map(|s| s.to_string()),
        );
    } else {
        // agent-team otherwise defaults Team to YOLO, which conflicts with
        // Codex's automatic reviewer flag. Select auto explicitly for every
        // non-YOLO mode and keep other tools' existing behavior.
        args.push("--no-yolo".into());
        args.extend(match options.tool {
            Tool::Codex => vec!["--approve-for-me".into()],
            Tool::Claude | Tool::Traex => vec!["--permission-mode".into(), "auto".into()],
            Tool::Opencode => vec!["--auto".into()],
            Tool::Antigravity
            | Tool::Pi
            | Tool::ClaudeTrae
            | Tool::OpencodeTrae
            | Tool::PiTrae
            | Tool::Dsh => unreachable!(),
        });
    }
    args.extend(configured);
    Ok(args)
}

fn web_launch_options(paths: &Paths) -> Result<Option<MenuOptions>> {
    if let Some(saved) = LaunchSettings::load(paths)? {
        return Ok(
            (saved.tool.available() && saved.preset.available(saved.tool))
                .then(|| saved.options(&MenuOptions::default())),
        );
    }
    Ok(launch_tools().find(|tool| tool.available()).map(|tool| {
        let mode = default_permission(tool);
        MenuOptions {
            tool,
            yolo: tool.supports_permission() && mode == LaunchMode::Yolo,
            permission: tool
                .supports_permission()
                .then_some(mode)
                .and_then(LaunchMode::extra),
            ..MenuOptions::default()
        }
    }))
}

const TOOL_CHOICES: [(Tool, char); 7] = [
    (Tool::Codex, 'x'),
    (Tool::Claude, 'c'),
    (Tool::Traex, 't'),
    (Tool::Opencode, 'o'),
    (Tool::Antigravity, 'g'),
    (Tool::Pi, 'i'),
    (Tool::Dsh, 'd'),
];

pub(crate) fn launch_tools() -> impl Iterator<Item = Tool> {
    TOOL_CHOICES.into_iter().map(|(tool, _)| tool)
}

fn append_provider_choices(actions: &mut Vec<Action>, kind: StatusMenuKind, options: &MenuOptions) {
    let managed = options.launch_target != LaunchTarget::Agent;
    let mut found = false;
    for (tool, key) in TOOL_CHOICES {
        let mode = default_permission(tool);
        if (!managed || tool.supports_direction()) && tool.available() {
            found = true;
            let label = if managed {
                choice_label(tool.label(), options.tool == tool)
            } else {
                tool.label().into()
            };
            let next = if managed && options.tool == tool {
                options.at(View::Configure)
            } else {
                MenuOptions {
                    tool,
                    yolo: tool.supports_permission() && mode == LaunchMode::Yolo,
                    permission: tool
                        .supports_permission()
                        .then_some(mode)
                        .and_then(LaunchMode::extra),
                    no_fast: !managed && options.no_fast,
                    speed: (!managed).then_some(options.speed).flatten(),
                    preset: Preset::Single,
                    panes: false,
                    scene: None,
                    recommendation: None,
                    model: None,
                    effort: None,
                    dispatch_tier: if options.dispatch_auto {
                        None
                    } else {
                        options.dispatch_tier
                    },
                    dispatch_auto: false,
                    launch_error: None,
                    ..options.at(View::Configure)
                }
            };
            actions.push(nav(tool.name(), &label, key, kind, next));
        }
    }
    if !found {
        actions.push(Action::note(tr(
            "No coding agents found on PATH",
            "PATH 中未找到编程智能体",
        )));
    }
}

pub(crate) fn direction_launch_available() -> bool {
    launch_tools().any(|tool| tool.supports_direction() && tool.available())
}

pub fn web_launch_options_catalog(paths: &Paths) -> serde_json::Value {
    let resolve = crate::direction::cli_defaults::permission_resolver(Some(paths));
    let providers: Vec<_> = launch_tools()
        .filter(|tool| tool.available())
        .map(|tool| {
            let mode = resolve(tool);
            let mut provider = serde_json::json!({
                "id": tool,
                "name": tool.label(),
                "efforts": tool.efforts(),
                "managed": tool.supports_direction(),
                "agentSwitch": crate::direction::agent_switch::TARGETS.contains(&tool),
                "executorVerifiedLaunch": crate::direction::verified_executor_startup(tool.name()),
                "team": Preset::Team.available(tool),
                "scenes": Scene::choices(tool).iter().map(|(scene, _)| scene).collect::<Vec<_>>(),
            });
            if tool.supports_permission() {
                provider["permissionModes"] =
                    serde_json::json!(crate::direction::cli_defaults::modes(tool.name()));
                provider["defaultYolo"] = (mode == LaunchMode::Yolo).into();
                provider["defaultPermission"] = serde_json::json!(mode);
            }
            if tool == Tool::Dsh {
                provider["customModel"] = false.into();
            }
            if tool == Tool::Codex {
                provider["explicitLaunchSpeed"] = true.into();
            }
            if matches!(tool, Tool::Traex | Tool::Antigravity) {
                provider["executorPermission"] = true.into();
            }
            provider
        })
        .collect();
    serde_json::json!({
        "providers": providers,
        "dispatchRouting": true,
        "executorLaunchProfile": true,
        "agentSwitch": true,
        "directionExecutorDefaults": true,
        "machineCliDefaults": crate::direction::cli_defaults::catalog(paths),
        "agentTeamDispatch": crate::direction::executor_defaults::capabilities(),
        "dispatchPolicy": crate::kanban::routing::Policy::load(paths).ok(),
        "recommendations": codex_radar_menu_recommendations().into_iter().filter_map(|entry| {
            let id = entry.get("id")?.as_str()?;
            let label = entry.get("label")?.as_str()?;
            valid_recommendation_id(id).then(|| serde_json::json!({ "id": id, "label": codex_recommendation_label(label) }))
        }).collect::<Vec<_>>(),
        "lastAgent": LaunchSettings::load(paths).ok().flatten(),
        "lastDirection": LaunchSettings::load_for(paths, LaunchTarget::Direction).ok().flatten(),
        "lastExecutor": LaunchSettings::load_for(paths, LaunchTarget::Executor).ok().flatten(),
    })
}

pub(crate) fn web_launch_tool(paths: &Paths) -> Option<Tool> {
    web_launch_options(paths)
        .ok()
        .flatten()
        .map(|options| options.tool)
}

pub fn launch_web_agent(
    paths: &Paths,
    pane: &str,
    session: &str,
    settings: Option<LaunchSettings>,
) -> Result<Option<String>> {
    let settings = settings.map(LaunchSettings::for_new_launch);
    validate_pane(pane)?;
    let context = Context::read_launch(pane)?;
    if context.session != session {
        return Err("target session changed".into());
    }
    let options = match &settings {
        Some(settings) => settings.options(&MenuOptions::default()),
        None => web_launch_options(paths)?.ok_or("no available Agent launcher")?,
    };
    if !options.tool.available() || !options.preset.available(options.tool) {
        return Err("The selected Agent launcher is unavailable".into());
    }
    let mut argv = launch_argv(&options)?;
    LaunchSettings::bind_terminal_session(options.tool, paths, &mut argv)?;
    let pane = start_agent(&context, &options, &argv, true)?;
    if let Some(settings) = settings {
        if let Err(error) = settings.save(paths) {
            eprintln!("Agent started; could not save Quick Agent: {error}");
        }
    }
    Ok(pane)
}

fn start_agent(
    context: &Context,
    options: &MenuOptions,
    args: &[String],
    detached: bool,
) -> Result<Option<String>> {
    // Codex can refresh its model catalog during startup. Trae exposes a
    // live catalog, so keep its launch check when using the launcher.
    if options.tool == Tool::Traex && args[0] == "agent-team" {
        let output = Command::new(&args[0])
            .args(&args[1..])
            .arg("--check")
            .env_remove("AGENT_TEAM_DIR")
            .env_remove("AGENT_TEAM_ROLE")
            .current_dir(&context.cwd)
            .output()?;
        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr)
                .trim()
                .to_string()
                .into());
        }
    }
    if options.panes && options.preset.is_team() {
        // agent-team owns creation of the interactive team window.
        let mut command = Command::new(&args[0]);
        command
            .args(&args[1..])
            .env_remove("AGENT_TEAM_DIR")
            .env_remove("AGENT_TEAM_ROLE")
            .env("TMUX_PANE", &context.pane)
            .current_dir(&context.cwd);
        if detached {
            let server = tmux(&[
                "display-message",
                "-p",
                "-t",
                &context.pane,
                "#{socket_path},#{pid}",
            ])?;
            command.env("TMUX", format!("{server},{}", &context.session[1..]));
        }
        let output = command.output()?;
        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr)
                .trim()
                .to_string()
                .into());
        }
        // The resulting lead appears in the next snapshot.
        return Ok(None);
    }
    let command = format!(
        "exec env -u AGENT_TEAM_DIR -u AGENT_TEAM_ROLE {}",
        args.iter()
            .map(|arg| shell_quote(arg))
            .collect::<Vec<_>>()
            .join(" ")
    );
    let mut window = vec![
        "new-window",
        "-t",
        &context.session,
        "-c",
        &context.cwd,
        "-n",
        options.tool.name(),
    ];
    let environment: Vec<_> = if detached || options.tool == Tool::Dsh {
        [
            "PATH",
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
        .chain((options.tool == Tool::Dsh).then_some("DSH_HOME"))
        .filter_map(|key| {
            std::env::var(key)
                .ok()
                .map(|value| format!("{key}={value}"))
        })
        .collect()
    } else {
        Vec::new()
    };
    if detached {
        window.extend(["-d", "-P", "-F", "#{pane_id}"]);
    }
    for value in &environment {
        window.extend(["-e", value]);
    }
    window.push(&command);
    let pane = tmux(&window)?;
    Ok(detached.then_some(pane))
}

fn close_menu_target(target: &KillTarget, context: &Context) -> Result<()> {
    if matches!(target, KillTarget::Session) {
        tmux(&["kill-session", "-t", &context.session])?;
        return Ok(());
    }
    let paths = Paths::discover()?;
    let server = crate::server::ServerIdentity::discover()?;
    let pane_or_window = if matches!(target, KillTarget::Window) {
        &context.window
    } else {
        &context.pane
    };
    crate::direction::with_user_close(&paths, &server, pane_or_window, || {
        match target {
            KillTarget::Agent => {
                // Recheck the process after recording the intent, which may
                // have waited for the direction maintenance lock.
                let agent = context.agent.as_ref().ok_or("Agent is no longer running")?;
                if !crate::process::accepts_terminal_input(agent) {
                    return Err("Agent is no longer running".into());
                }
                let pid = libc::pid_t::try_from(agent.fingerprint.pid)?;
                if pid <= 0 || unsafe { libc::kill(pid, libc::SIGTERM) } != 0 {
                    return Err(std::io::Error::last_os_error().into());
                }
            }
            KillTarget::Window => {
                tmux(&["kill-window", "-t", &context.window])?;
            }
            KillTarget::Pane => {
                tmux(&["kill-pane", "-t", &context.pane])?;
            }
            KillTarget::Session => unreachable!(),
        }
        Ok(())
    })
}

fn execute_action(
    action: &Action,
    context: &Context,
    client: &str,
    options: &MenuOptions,
    kind: StatusMenuKind,
) -> Result<()> {
    match &action.command {
        ActionCommand::Kill(target) => close_menu_target(target, context)?,
        ActionCommand::Tmux(args) => {
            if args[0] == "select-layout" {
                // Use the same sidebar-preserving path as prefix Alt+4.
                let output = Command::new("workbench-layout")
                    .args([&args[1], &context.pane])
                    .output()?;
                if !output.status.success() {
                    return Err(String::from_utf8_lossy(&output.stderr)
                        .trim()
                        .to_string()
                        .into());
                }
                return Ok(());
            }
            let mut full = vec![args[0].clone()];
            if args[0] == "detach-client" {
                full.extend(["-t".into(), client.into()]);
            } else if args[0] == "new-window" {
                full.extend([
                    "-t".into(),
                    context.session.clone(),
                    "-c".into(),
                    context.cwd.clone(),
                ]);
            } else {
                full.extend(["-t".into(), context.pane.clone()]);
                if args[0] == "split-window" {
                    full.extend(["-c".into(), context.cwd.clone()]);
                }
            }
            full.extend_from_slice(&args[1..]);
            tmux(&full.iter().map(String::as_str).collect::<Vec<_>>())?;
        }
        ActionCommand::Switch(target_kind) => {
            crate::switcher::run(
                &Paths::discover()?,
                &crate::server::ServerIdentity::discover()?,
                *target_kind,
                &context.pane,
                client,
                false,
                Some(crate::ui_language::name()),
                if options.from_menu {
                    if kind == StatusMenuKind::Sidebar {
                        crate::switcher::ReturnTo::SidebarMenu
                    } else {
                        crate::switcher::ReturnTo::MenuFromMain
                    }
                } else {
                    crate::switcher::ReturnTo::Menu
                },
                0,
            )?;
        }
        ActionCommand::SidebarToggle => {
            let plugin = tmux(&["show-option", "-gqv", "@workbench_plugin_dir"])?;
            let script = std::path::Path::new(&plugin).join("bin/wb-responsive");
            if plugin.is_empty() || !script.is_file() {
                return Err("Sidebar toggle unavailable; reload Workbench".into());
            }
            let status = Command::new(script)
                .args([&context.window, client])
                .status()?;
            if !status.success() {
                return Err(format!("Sidebar toggle exited with {status}").into());
            }
        }
        ActionCommand::SidebarDetails => {
            let panes = tmux(&[
                "list-panes",
                "-t",
                &context.window,
                "-F",
                "#{pane_id}|#{@pane_role}",
            ])?;
            if let Some(sidebar) = panes.lines().find_map(|line| {
                let (pane, role) = line.split_once('|')?;
                (role == "sidebar").then_some(pane)
            }) {
                tmux(&["send-keys", "-t", sidebar, "d"])?;
            } else {
                crate::sidebar::open_popup_detailed(
                    &crate::server::ServerIdentity::discover()?,
                    &context.pane,
                    client,
                )?;
            }
        }
        ActionCommand::AttentionNext | ActionCommand::Reload => {
            let executable = std::env::current_exe()?;
            let mut command = Command::new(executable);
            if matches!(&action.command, ActionCommand::AttentionNext) {
                command.args(["attention", "next"]);
            } else {
                command.arg("reload");
            }
            let status = command
                .env("TMUX_PANE", &context.pane)
                .env("WORKBENCH_TARGET_CLIENT", client)
                .env("WORKBENCH_SOURCE_PANE", &context.pane)
                .status()?;
            if !status.success() {
                return Err(format!("Workbench action exited with {status}").into());
            }
        }
        ActionCommand::Extract(filter) => {
            if !executable("tmux-extrakto") {
                return message(
                    client,
                    tr(
                        "Extract needs the tmux-extrakto helper installed on this host",
                        "提取功能需要在当前主机安装 tmux-extrakto",
                    ),
                );
            }
            let mut command = Command::new("tmux-extrakto");
            command.args(["--client", client]);
            if *filter == "url" {
                command.arg("--urls");
            } else {
                command.arg("--filter").arg(filter);
            }
            let output = command
                .arg(&context.pane)
                .current_dir(&context.cwd)
                .output()?;
            if !output.status.success() {
                let detail = String::from_utf8_lossy(&output.stderr);
                let detail = detail.trim().chars().take(512).collect::<String>();
                return message(
                    client,
                    if detail.is_empty() {
                        tr("Could not open Extract", "无法打开提取器")
                    } else {
                        &detail
                    },
                );
            }
        }
        ActionCommand::Metrics => {
            let plugin = tmux(&["show-option", "-gqv", "@workbench_plugin_dir"])?;
            let script = std::path::Path::new(&plugin).join("bin/workbench-host-metrics-menu");
            if plugin.is_empty() || !script.is_file() {
                return Err("resource menu unavailable; reload Workbench".into());
            }
            let parent = format!(
                "run-shell -b {}",
                shell_quote(&format!(
                    "{} status-menu menu --pane {} --client {} --language {}",
                    shell_quote(&std::env::current_exe()?.to_string_lossy()),
                    shell_quote(&context.pane),
                    shell_quote(client),
                    crate::ui_language::name()
                ))
            );
            if !Command::new(script)
                .args([client, &context.pane])
                .env("WORKBENCH_MENU_PARENT", parent)
                .status()?
                .success()
            {
                return Err("could not open resource menu".into());
            }
        }
        ActionCommand::NewSession => {
            // The prompt is launched by a helper without a terminal. Create
            // detached, then switch the client that opened this menu.
            tmux(&[
                "command-prompt",
                "-t",
                client,
                "-p",
                tr("New session name:", "新会话名称："),
                &format!(
                    "new-session -d -s \"%%%\" -c {} ; switch-client -c {} -t \"=%1%\"",
                    shell_quote(&context.cwd),
                    shell_quote(client)
                ),
            ])?;
        }
        ActionCommand::Agent(text) => {
            tmux(&["send-keys", "-t", &context.pane, "-l", &format!("{text} ")])?;
        }
        ActionCommand::Usage => {
            let parent = format!(
                "run-shell -b {}",
                shell_quote(&format!(
                    "{} status-menu {} --pane {} --client {} {}",
                    shell_quote(&std::env::current_exe()?.to_string_lossy()),
                    kind.to_possible_value().unwrap().get_name(),
                    shell_quote(&context.pane),
                    shell_quote(client),
                    options.at(View::Root).route()
                ))
            );
            let mut command = Command::new("workbench-agent-usage");
            command
                .args(["menu", client])
                .env("WORKBENCH_MENU_PARENT", parent)
                .env("WORKBENCH_SOURCE_PANE", &context.pane)
                .env("WORKBENCH_USAGE_GUARD", &context.guard)
                .env("TMUX_AGENT_WORKBENCH_LANGUAGE", crate::ui_language::name());
            if let Some(agent) = &context.agent
                && !agent.kind.observation_only()
            {
                command.env(
                    "WORKBENCH_USAGE_SOURCE",
                    crate::sidebar::agent_kind_name(agent.kind),
                );
            }
            let status = command.status()?;
            if !status.success() {
                return Err("could not open usage summary".into());
            }
        }
        ActionCommand::Botmux(operation) => {
            let socket = tmux(&[
                "display-message",
                "-p",
                "-t",
                &context.pane,
                "#{socket_path}",
            ])?;
            let root = tmux(&["display-message", "-p", "-t", &context.pane, "#{pane_pid}"])?;
            let pid = context
                .agent
                .as_ref()
                .map(|a| a.fingerprint.pid.to_string())
                .unwrap_or_default();
            let command = [
                "workbench-botmux",
                operation,
                &socket,
                &context.pane,
                &root,
                &pid,
            ]
            .iter()
            .map(|v| shell_quote(v))
            .collect::<Vec<_>>()
            .join(" ");
            tmux(&[
                "display-popup",
                "-E",
                "-c",
                client,
                "-t",
                &context.pane,
                "-d",
                &context.cwd,
                "-w",
                "85%",
                "-h",
                "75%",
                &command,
            ])?;
        }
        ActionCommand::Host(host) => {
            tmux(&[
                "new-window",
                "-t",
                &context.session,
                "-c",
                &context.cwd,
                "-n",
                host,
                &format!("exec ssh-connect connect {}", shell_quote(host)),
            ])?;
        }
        ActionCommand::NewDirection | ActionCommand::NewSubdirection => {
            let target = if matches!(action.command, ActionCommand::NewSubdirection) {
                if context.direction.is_none() {
                    return Err(tr("Choose a Workbench Agent", "请选择一个工作台智能体").into());
                }
                LaunchTarget::Executor
            } else {
                LaunchTarget::Direction
            };
            let paths = Paths::discover()?;
            let mut issue = None;
            let settings = if target == LaunchTarget::Executor {
                let policy = crate::kanban::routing::Policy::load(&paths)?;
                LaunchSettings::for_dispatch(
                    policy.profile(crate::kanban::DispatchTier::Terra),
                    crate::kanban::DispatchTier::Terra,
                )?
            } else {
                let selection = crate::direction::cli_defaults::current_owner(&paths, None)?;
                issue = selection.issue();
                selection.profile
            };
            let settings = if target == LaunchTarget::Executor {
                settings.for_executor_launch()
            } else {
                settings
            };
            let mut next = settings.options(&MenuOptions {
                launch_target: target,
                view: View::Configure,
                dispatch_auto: target == LaunchTarget::Executor,
                ..options.clone()
            });
            next.launch_error = issue;
            if target == LaunchTarget::Executor {
                next.dispatch_tier = None;
            }
            return run(kind, &context.pane, client, None, 0, &next);
        }
        ActionCommand::LaunchModelPrompt => {
            let mut profile = LaunchSettings::from_options(options);
            if options.dispatch_auto {
                profile.dispatch_tier = None;
            }
            return ModelPrompt {
                pane: context.pane.clone(),
                client: client.into(),
                language: crate::ui_language::name().into(),
                kind,
                target: options.launch_target,
                profile,
            }
            .show();
        }
        ActionCommand::Launch(settings) => {
            if options.launch_target != LaunchTarget::Agent {
                if !options.dispatch_auto {
                    settings.direction_argv("", "")?;
                }
                let executor = if options.launch_target == LaunchTarget::Executor {
                    Some((
                        context.session.clone(),
                        context
                            .direction
                            .clone()
                            .ok_or(tr("Choose a Workbench Agent", "请选择一个工作台智能体"))?,
                    ))
                } else {
                    None
                };
                return DirectionPrompt {
                    pane: context.pane.clone(),
                    client: client.into(),
                    language: crate::ui_language::name().into(),
                    executor,
                    name: None,
                    profile: (!options.dispatch_auto).then(|| settings.clone()),
                    dispatch_tier: options.dispatch_tier,
                }
                .show();
            }
            let options = settings.options(options);
            let mut argv = launch_argv(&options)?;
            LaunchSettings::bind_terminal_session(options.tool, &Paths::discover()?, &mut argv)?;
            start_agent(&context, &options, &argv, false)?;
            if let Err(error) = (|| settings.save(&Paths::discover()?))() {
                // The new window already exists. Do not reopen Launch and
                // encourage an accidental duplicate when only saving failed.
                message(
                    client,
                    &format!("Agent started; could not save Quick Agent: {error}"),
                )?;
            }
        }
        ActionCommand::Focus(pane) => {
            tmux(&["switch-client", "-c", client, "-t", &context.session])?;
            tmux(&["select-window", "-t", &context.window])?;
            tmux(&["select-pane", "-t", pane])?;
        }
        ActionCommand::Navigate(..)
        | ActionCommand::AgentTarget(..)
        | ActionCommand::QuickCreate
        | ActionCommand::Disabled => {
            unreachable!()
        }
    }
    Ok(())
}
fn message(client: &str, text: &str) -> Result<()> {
    tmux(&[
        "display-message",
        "-c",
        client,
        "--",
        &text.replace('#', "##"),
    ])?;
    Ok(())
}

#[derive(Deserialize, Serialize)]
struct DirectionPrompt {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    dispatch_tier: Option<crate::kanban::DispatchTier>,
    pane: String,
    client: String,
    language: String,
    executor: Option<(String, String)>,
    name: Option<String>,
    #[serde(default)]
    profile: Option<LaunchSettings>,
}

impl DirectionPrompt {
    fn show(&self) -> Result<()> {
        let label = match (&self.executor, &self.name) {
            (None, _) => tr("Session name:", "会话名称："),
            (Some(_), None) => tr("Agent name:", "智能体名称："),
            (Some(_), Some(_)) => tr("Initial task (optional):", "初始目标（可选）："),
        };
        show_launch_prompt(&self.pane, &self.client, label, "direction-prompt", self)
    }
}

fn show_launch_prompt(
    pane: &str,
    client: &str,
    label: &str,
    callback: &str,
    request: &impl Serialize,
) -> Result<()> {
    let buffer = uuid::Uuid::new_v4();
    let executable = std::env::current_exe()?;
    let server = crate::server::ServerIdentity::discover()?;
    let job = format!(
        "TMUX_AGENT_WORKBENCH_TMUX_SOCKET={} {} {callback} {buffer} {}",
        shell_quote(
            server
                .socket_path
                .to_str()
                .ok_or("invalid tmux socket path")?
        ),
        shell_quote(
            executable
                .to_str()
                .ok_or("invalid Workbench executable path")?
        ),
        encode_callback_text(&serde_json::to_string(request)?)
    );
    // A parsed command list substitutes the answer into the buffer's data
    // argument. It never reparses the answer as a command or shell syntax.
    let command = format!(
        "command-prompt -b -t {} -p {} {{ set-buffer -b {buffer} -- '%1'; run-shell -b {} }}",
        shell_quote(client),
        shell_quote(label),
        shell_quote(&job.replace('#', "##"))
    );
    crate::menu::source_callback(pane, &command)
}

fn read_launch_prompt(buffer: &str) -> Result<String> {
    let buffer = uuid::Uuid::parse_str(buffer)?.to_string();
    let input = tmux(&["save-buffer", "-b", &buffer, "-"]);
    let _ = tmux(&["delete-buffer", "-b", &buffer]);
    Ok(input.unwrap_or_default())
}

#[derive(Deserialize, Serialize)]
struct ModelPrompt {
    pane: String,
    client: String,
    language: String,
    kind: StatusMenuKind,
    target: LaunchTarget,
    profile: LaunchSettings,
}

impl ModelPrompt {
    fn show(&self) -> Result<()> {
        show_launch_prompt(
            &self.pane,
            &self.client,
            tr(
                "Model ID (blank for CLI default):",
                "模型 ID（留空使用默认值）：",
            ),
            "launch-model-prompt",
            self,
        )
    }
}

pub fn submit_launch_model_prompt(buffer: &str, request: &str) -> Result<()> {
    let mut prompt: ModelPrompt = serde_json::from_str(&decode_callback_text(request)?)?;
    crate::ui_language::set_language(Some(&prompt.language));
    let input = read_launch_prompt(buffer)?;
    let input = input.trim();
    let mut launch_error = None;
    if input.is_empty() {
        prompt.profile.model = None;
    } else {
        match parse_launch_model(input) {
            Ok(model) => prompt.profile.model = Some(model),
            Err(error) => launch_error = Some(error),
        }
    }
    let mut options = prompt.profile.options(&MenuOptions {
        view: View::Configure,
        launch_target: prompt.target,
        radar_prepared: true,
        language: Some(prompt.language),
        ..MenuOptions::default()
    });
    options.launch_error = launch_error;
    run(prompt.kind, &prompt.pane, &prompt.client, None, 0, &options)
}

pub fn submit_direction_prompt(paths: &Paths, buffer: &str, request: &str) -> Result<()> {
    let mut prompt: DirectionPrompt = serde_json::from_str(&decode_callback_text(request)?)?;
    crate::ui_language::set_language(Some(&prompt.language));
    let input = read_launch_prompt(buffer)?;
    if prompt.name.is_none() && input.trim().is_empty() {
        return Ok(());
    }
    if prompt.executor.is_some() && prompt.name.is_none() {
        prompt.name = Some(input);
        return prompt.show();
    }
    let server = crate::server::ServerIdentity::discover()?;
    let created = match prompt.executor.as_ref() {
        Some((session, direction)) => crate::direction::add_subdirection(
            paths,
            &server,
            session,
            direction,
            prompt.name.as_deref().ok_or("missing executor name")?,
            (!input.trim().is_empty()).then_some(input.as_str()),
            prompt.profile.as_ref(),
            None,
            prompt.dispatch_tier,
            None,
            None,
        ),
        None => crate::direction::create(
            paths,
            &server,
            &input,
            prompt.profile.as_ref(),
            None,
            None,
            None,
        )
        .map(|created| created.pane),
    };
    let pane = match created {
        Ok(pane) => pane,
        Err(error) => return message(&prompt.client, &error),
    };
    if let Some(profile) = &prompt.profile {
        profile.remember_direction_launch(paths, prompt.executor.is_some());
    }
    let target = tmux(&[
        "display-message",
        "-p",
        "-t",
        &pane,
        "#{session_id}:#{window_index}",
    ])?;
    tmux(&["switch-client", "-c", &prompt.client, "-t", &target])?;
    Ok(())
}
fn validate_pane(pane: &str) -> Result<()> {
    if pane
        .strip_prefix('%')
        .is_some_and(|v| !v.is_empty() && v.chars().all(|c| c.is_ascii_digit()))
    {
        Ok(())
    } else {
        Err("invalid pane target".into())
    }
}
pub(crate) fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{model::ProcessFingerprint, process::AgentProcess};
    fn context(kind: Option<AgentKind>, state: BaseState) -> Context {
        Context {
            pane: "%1".into(),
            session: "$1".into(),
            direction: None,
            window: "@1".into(),
            cwd: "/tmp".into(),
            guard: "test".into(),
            agent: kind.map(|kind| AgentProcess {
                resume_session_id: None,
                kind,
                fingerprint: ProcessFingerprint {
                    pid: 42,
                    started_at_ticks: 1,
                    proc_start_ticks: None,
                    executable: "agent".into(),
                },
            }),
            state,
            input_available: true,
            team: vec![],
            role: None,
        }
    }
    #[test]
    fn shell_and_approval_never_get_slash_commands() {
        for ctx in [
            context(None, BaseState::Idle),
            context(Some(AgentKind::Codex), BaseState::Blocked),
            context(Some(AgentKind::Codex), BaseState::Unknown),
        ] {
            for more in [false, true] {
                assert!(
                    !agent_commands(&ctx, more)
                        .iter()
                        .any(|a| matches!(a.command, ActionCommand::Agent(_)))
                );
            }
        }
    }
    #[test]
    fn busy_codex_can_ask_side_question_but_cannot_fork() {
        let cmds = agent_commands(&context(Some(AgentKind::Codex), BaseState::Working), false);
        assert!(cmds.iter().any(|a| a.id == "/side"));
        assert!(cmds.iter().any(|a| a.id == "/goal"));
        assert!(cmds.iter().any(|a| a.id == "/fast"));
        assert!(!cmds.iter().any(|a| a.id == "/plan" || a.id == "/compact"));
        assert!(!cmds.iter().any(|a| a.id == "/fork"));
    }
    #[test]
    fn infrequent_commands_live_in_more_and_fast_is_codex_only() {
        for kind in [
            AgentKind::Codex,
            AgentKind::Claude,
            AgentKind::Trae,
            AgentKind::Opencode,
        ] {
            let context = context(Some(kind), BaseState::Idle);
            let main = agent_commands(&context, false);
            assert!(!main.iter().any(|a| a.id == "/plan" || a.id == "/compact"));
            assert_eq!(
                main.iter().any(|a| a.id == "/fast"),
                kind == AgentKind::Codex
            );
            let more = agent_commands(&context, true);
            assert!(more.iter().any(|a| a.id == "/compact"));
            if kind != AgentKind::Opencode {
                assert!(more.iter().any(|a| a.id == "/plan"));
            }
        }
    }
    #[test]
    fn reset_cards_require_a_codex_prompt_that_accepts_input() {
        for kind in [
            None,
            Some(AgentKind::Claude),
            Some(AgentKind::Trae),
            Some(AgentKind::Opencode),
        ] {
            assert!(reset_card_actions(&context(kind, BaseState::Idle)).is_empty());
        }
        for state in [BaseState::Blocked, BaseState::Unknown] {
            assert!(reset_card_actions(&context(Some(AgentKind::Codex), state)).is_empty());
        }
        let mut copied = context(Some(AgentKind::Codex), BaseState::Idle);
        copied.input_available = false;
        assert!(reset_card_actions(&copied).is_empty());
    }
    #[test]
    fn botmux_back_returns_to_its_parent() {
        for (kind, parent) in [
            (StatusMenuKind::Agent, View::More),
            (StatusMenuKind::Tmux, View::Root),
        ] {
            let (_, actions) = actions(
                kind,
                &MenuOptions {
                    view: View::Botmux,
                    ..Default::default()
                },
                &context(Some(AgentKind::Codex), BaseState::Idle),
            );
            let back = actions.iter().find(|action| action.id == "back").unwrap();
            assert!(matches!(
                &back.command,
                ActionCommand::Navigate(next, options) if *next == kind && options.view == parent
            ));
        }
    }
    #[test]
    fn catalogs_are_provider_specific() {
        for kind in [AgentKind::Claude, AgentKind::Opencode] {
            assert!(
                !catalog(kind)
                    .iter()
                    .any(|(cmd, _, _, _)| *cmd == "/side" || *cmd == "/fork")
            );
        }
        assert!(
            catalog(AgentKind::Opencode)
                .iter()
                .any(|(cmd, _, _, _)| *cmd == "/models")
        );
    }
    fn launch_with_team(options: &MenuOptions) -> Result<Vec<String>> {
        launch_argv_with_agent_team(options, || true)
    }

    #[test]
    fn codex_permission_and_fast_combinations_use_compatible_argv() {
        for preset in [Preset::Single, Preset::Team] {
            for panes in [false, true] {
                for no_fast in [false, true] {
                    for yolo in [false, true] {
                        let args = launch_with_team(&MenuOptions {
                            tool: Tool::Codex,
                            preset,
                            panes,
                            no_fast,
                            yolo,
                            recommendation: Some("daily-development-a1b2c3d4".into()),
                            ..Default::default()
                        })
                        .unwrap();
                        assert_eq!(args.contains(&"--tmux".into()), panes && preset.is_team());
                        assert_eq!(args.contains(&"--no-fast".into()), no_fast);
                        assert_eq!(args.contains(&"--yolo".into()), yolo);
                        assert_eq!(args.contains(&"--no-yolo".into()), !yolo);
                        assert_eq!(args.contains(&"--approve-for-me".into()), !yolo);
                        assert!(
                            !(args.contains(&"--yolo".into())
                                && args.contains(&"--approve-for-me".into()))
                        );
                        assert!(
                            !(args.contains(&"--yolo".into())
                                && args.contains(&"--no-yolo".into()))
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn launch_profiles_validate_provider_model_and_managed_roles() {
        let agy = MenuOptions {
            tool: Tool::Antigravity,
            model: Some("gemini-3-pro".into()),
            effort: Some("high".into()),
            ..Default::default()
        };
        assert_eq!(
            launch_argv(&agy).unwrap(),
            ["agy", "--model", "gemini-3-pro", "--effort", "high"]
        );
        assert_eq!(
            LaunchSettings::from_options(&agy)
                .direction_argv("", "first message")
                .unwrap(),
            [
                "agy",
                "--model",
                "gemini-3-pro",
                "--effort",
                "high",
                "--prompt-interactive=first message"
            ]
        );
        assert_eq!(
            launch_argv(&MenuOptions {
                model: Some("gemini-4-neon-xhigh".into()),
                effort: Some("xhigh".into()),
                ..agy.clone()
            })
            .unwrap(),
            ["agy", "--model", "gemini-4-neon-xhigh", "--effort", "xhigh"]
        );
        assert!(
            launch_argv(&MenuOptions {
                effort: Some("ultra".into()),
                ..agy.clone()
            })
            .is_err()
        );
        assert!(
            launch_argv(&MenuOptions {
                model: Some("--help".into()),
                ..agy.clone()
            })
            .is_err()
        );
        assert!(
            launch_argv(&MenuOptions {
                preset: Preset::Team,
                ..agy
            })
            .is_err()
        );
        let managed = LaunchSettings {
            model: Some("gpt-6.2-sol".into()),
            effort: Some("xhigh".into()),
            ..LaunchSettings::managed_default()
        };
        assert_eq!(
            managed.direction_argv("", "first message").unwrap(),
            [
                "codex",
                "--model",
                "gpt-6.2-sol",
                "-c",
                "model_reasoning_effort=\"xhigh\"",
                "--yolo",
                "first message",
            ]
        );
        let explicit_speed = LaunchSettings {
            speed: Some(CodexSpeed::Ultrafast),
            ..managed.clone()
        };
        assert!(
            explicit_speed
                .direction_argv("", "first message")
                .unwrap()
                .windows(2)
                .any(|args| args == ["-c", "service_tier=\"ultrafast\""])
        );
        for (tool, executable, prompt) in [
            (
                Tool::OpencodeTrae,
                "opencode-trae",
                vec!["--prompt=first message"],
            ),
            (Tool::PiTrae, "pi-trae", vec!["--", "first message"]),
        ] {
            let options = MenuOptions {
                tool,
                model: Some("workbench-trae/DeepSeek-V4.1-Flash".into()),
                ..Default::default()
            };
            let direct = [executable, "--model", "workbench-trae/DeepSeek-V4.1-Flash"];
            assert!(launch_argv(&options).is_err());
            assert_eq!(
                LaunchSettings::from_options(&options)
                    .direction_argv("", "first message")
                    .unwrap(),
                direct.into_iter().chain(prompt).collect::<Vec<_>>(),
            );
        }
        assert!(
            !LaunchSettings {
                yolo: Some(false),
                ..managed
            }
            .direction_argv("", "")
            .unwrap()
            .contains(&"--yolo".into())
        );
    }

    #[test]
    fn agy_startup_mode_is_distinct_from_tool_approval() {
        for (mode, expected) in [
            ("accept-edits", Some("accept-edits")),
            ("plan", Some("plan")),
            ("auto", Some("auto")),
            ("", Some("default")),
            ("yolo", None),
            ("unrecognized", None),
        ] {
            let settings =
                serde_json::json!({"agentMode": mode, "toolPermission": "always-proceed"});
            assert_eq!(
                agy_configured_mode(settings.to_string().as_bytes()),
                expected
            );
        }
        assert_eq!(
            agy_configured_mode(br#"{"toolPermission":"always-proceed"}"#),
            None
        );
        assert_eq!(agy_configured_mode(b"{"), None);
    }

    #[test]
    fn explicit_approval_modes_override_machine_bypass() {
        for tool in [Tool::Codex, Tool::Traex, Tool::Antigravity] {
            for mode in [LaunchMode::Ask, LaunchMode::Auto, LaunchMode::Default] {
                let profile = LaunchSettings {
                    tool,
                    permission: Some(mode),
                    yolo: Some(true),
                    ..Default::default()
                }
                .for_new_launch();
                assert_eq!(profile.yolo, Some(false));
                let argv =
                    launch_argv_with_agent_team(&profile.options(&MenuOptions::default()), || {
                        false
                    })
                    .unwrap();
                assert!(
                    !argv
                        .iter()
                        .any(|a| a == "--yolo" || a.starts_with("--dangerously-"))
                );
                for flag in mode.flags(tool) {
                    assert!(argv.iter().any(|a| a == flag), "{argv:?}");
                }
            }
        }
    }

    #[test]
    fn quick_and_managed_launches_share_permissions_and_allow_a_one_time_override() {
        for (tool, flag) in [
            (Tool::Codex, "--yolo"),
            (Tool::Traex, "--dangerously-bypass-approvals-and-sandbox"),
            (Tool::Antigravity, "--dangerously-skip-permissions"),
            (Tool::Claude, "--dangerously-skip-permissions"),
        ] {
            let profile = LaunchSettings::new_direction_cli(tool);
            assert_eq!(
                profile.yolo,
                Some(default_permission(tool) == LaunchMode::Yolo)
            );
            for allowed in [true, false] {
                let mut launch = profile.clone();
                launch.yolo = Some(allowed);
                launch.permission = None;
                let options = launch.for_new_launch().options(&MenuOptions::default());
                let quick = launch_argv_with_agent_team(&options, || false).unwrap();
                assert_eq!(quick.iter().any(|arg| arg == flag), allowed);
                let managed = LaunchSettings::from_options(&MenuOptions {
                    launch_target: LaunchTarget::Executor,
                    ..options
                })
                .for_executor_launch();
                assert_eq!(managed.yolo, Some(allowed));
                if tool != Tool::Antigravity {
                    let argv = managed.direction_argv("", "prompt").unwrap();
                    assert_eq!(argv.iter().any(|arg| arg == flag), allowed);
                } else if cfg!(target_os = "linux") {
                    assert_eq!(
                        managed.native_antigravity_permission() == Some("yolo"),
                        allowed
                    );
                }
            }
        }
    }

    #[test]
    fn agy_defaults_to_yolo_and_other_providers_remain_rejected() {
        for (input, permission) in [
            (r#"{"tool":"antigravity"}"#, Some("auto")),
            (r#"{"tool":"antigravity","yolo":false}"#, None),
            (r#"{"tool":"antigravity","yolo":true}"#, Some("auto")),
        ] {
            let profile: LaunchSettings = serde_json::from_str(input).unwrap();
            let profile = profile.for_executor_launch();
            assert_eq!(profile.executor_live_permission(), permission);
            assert!(profile.direction_argv("", "").is_ok());
        }
        let dsh: LaunchSettings = serde_json::from_str(r#"{"tool":"dsh","yolo":true}"#).unwrap();
        assert!(dsh.direction_argv("", "").is_err());

        let menu = MenuOptions {
            tool: Tool::Antigravity,
            launch_target: LaunchTarget::Executor,
            yolo: true,
            ..MenuOptions::default()
        };
        assert!(menu.route().contains("--yolo"));
        assert_eq!(LaunchSettings::from_options(&menu).yolo, Some(true));
        let directory = tempfile::tempdir().unwrap();
        let paths = Paths {
            config_dir: directory.path().join("config"),
            state_dir: directory.path().join("state"),
            cache_dir: directory.path().join("cache"),
            runtime_dir: directory.path().join("runtime"),
        };
        LaunchSettings::from_options(&menu).remember_direction_launch(&paths, true);
        let saved: LaunchSettings = serde_json::from_slice(
            &std::fs::read(
                paths
                    .state_dir
                    .join(format!("{}.json", LaunchTarget::Executor.state_file())),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(saved.tool, Tool::Antigravity);
        assert_eq!(saved.yolo, Some(true));
    }

    #[test]
    fn trae_executors_default_to_native_yolo_unless_explicitly_disabled() {
        let native = "--dangerously-bypass-approvals-and-sandbox";
        for (input, expected) in [
            (r#"{"tool":"traex","model":"DeepSeek-V4-Pro"}"#, true),
            (
                r#"{"tool":"traex","model":"DeepSeek-V4-Pro","yolo":false}"#,
                false,
            ),
            (
                r#"{"tool":"traex","model":"DeepSeek-V4-Pro","yolo":true}"#,
                true,
            ),
        ] {
            let profile: LaunchSettings = serde_json::from_str(input).unwrap();
            let args = profile
                .for_executor_launch()
                .direction_argv("", "first message")
                .unwrap();
            let mut wanted = vec!["traex"];
            if expected {
                wanted.push(native);
            }
            wanted.extend(["--model", "DeepSeek-V4-Pro", "--", "first message"]);
            assert_eq!(args, wanted);
        }
        let owner: LaunchSettings = serde_json::from_str(r#"{"tool":"traex"}"#).unwrap();
        assert_eq!(
            owner.direction_argv("", "first message").unwrap(),
            ["traex", "--", "first message"]
        );
        let explicit = LaunchSettings::from_options(&MenuOptions {
            tool: Tool::Traex,
            launch_target: LaunchTarget::Executor,
            ..MenuOptions::default()
        });
        assert_eq!(serde_json::to_value(&explicit).unwrap()["yolo"], false);
        assert_eq!(explicit.for_executor_launch().yolo, Some(false));
    }

    #[test]
    fn saved_bridge_profiles_use_native_cli_defaults_for_new_launches() {
        let directory = tempfile::tempdir().unwrap();
        let paths = Paths {
            config_dir: directory.path().join("config"),
            state_dir: directory.path().join("state"),
            cache_dir: directory.path().join("cache"),
            runtime_dir: directory.path().join("runtime"),
        };
        std::fs::create_dir(&paths.state_dir).unwrap();
        for (bridge, native) in [
            (Tool::ClaudeTrae, Tool::Claude),
            (Tool::OpencodeTrae, Tool::Opencode),
            (Tool::PiTrae, Tool::Pi),
        ] {
            assert!(!launch_tools().any(|tool| tool == bridge));
            let previous = LaunchSettings {
                tool: bridge,
                model: Some("workbench-trae/DeepSeek-V4.1-Flash".into()),
                effort: Some("high".into()),
                ..LaunchSettings::default()
            };
            for target in [
                LaunchTarget::Agent,
                LaunchTarget::Direction,
                LaunchTarget::Executor,
            ] {
                previous.save_for(&paths, target).unwrap();
                let saved = LaunchSettings::load_with_agent_team(&paths, target, || false)
                    .unwrap()
                    .unwrap();
                assert_eq!(saved, LaunchSettings::new_direction_cli(native));
                let options = saved.options(&MenuOptions::default());
                assert_eq!(
                    launch_argv_with_agent_team(&options, || false).unwrap(),
                    launch_argv_with_agent_team(
                        &LaunchSettings::new_direction_cli(native).options(&MenuOptions::default()),
                        || false
                    )
                    .unwrap()
                );
            }
        }
    }

    #[test]
    fn team_permissions_respect_native_cli_capabilities() {
        for tool in [Tool::Claude, Tool::Traex, Tool::Opencode] {
            for preset in [Preset::Single, Preset::Team] {
                for panes in [false, true] {
                    let args = launch_with_team(&MenuOptions {
                        tool,
                        preset,
                        panes,
                        no_fast: true,
                        yolo: true,
                        ..Default::default()
                    })
                    .unwrap();
                    assert_eq!(args.contains(&"--tmux".into()), panes && preset.is_team());
                    if tool == Tool::Claude {
                        assert!(args.contains(&"--yolo".into()));
                        continue;
                    }
                    if tool == Tool::Traex {
                        if preset.is_team() {
                            assert!(args.contains(&"--yolo".into()));
                        } else {
                            assert_eq!(args[0], "traex");
                            assert!(
                                args.contains(&"--dangerously-bypass-approvals-and-sandbox".into())
                            );
                        }
                        assert!(!args.contains(&"--permission-mode".into()));
                        continue;
                    }
                    assert!(args.contains(&"--no-yolo".into()));
                    assert!(!args.contains(&"--yolo".into()));
                    assert!(!args.contains(&"--no-fast".into()));
                    let flags: &[&str] = match tool {
                        Tool::Codex => unreachable!(),
                        Tool::Claude | Tool::Traex => &["--permission-mode", "auto"],
                        Tool::Opencode => &["--auto"],
                        Tool::Antigravity
                        | Tool::Pi
                        | Tool::ClaudeTrae
                        | Tool::OpencodeTrae
                        | Tool::PiTrae
                        | Tool::Dsh => &[],
                    };
                    assert_eq!(&args[args.len() - flags.len()..], flags);
                }
            }
        }
    }

    #[test]
    fn codex_speed_preferences_persist_atomically() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let paths = Paths {
            config_dir: directory.path().join("config"),
            state_dir: directory.path().join("state"),
            cache_dir: directory.path().join("cache"),
            runtime_dir: directory.path().join("runtime"),
        };
        assert_eq!(CodexFastPreference::load(&paths).unwrap().speed, None);
        CodexFastPreference::save(&paths, CodexSpeed::Ultrafast).unwrap();
        assert_eq!(
            CodexFastPreference::load(&paths).unwrap().speed,
            Some(CodexSpeed::Ultrafast)
        );
        {
            let name = "codex-menu-fast.json";
            assert_eq!(
                std::fs::metadata(paths.state_dir.join(name))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
        CodexFastPreference::save(&paths, CodexSpeed::Fast).unwrap();
        assert_eq!(
            CodexFastPreference::load(&paths).unwrap().speed,
            Some(CodexSpeed::Fast)
        );
        std::fs::write(
            paths.state_dir.join("codex-menu-fast.json"),
            r#"{"force_off":true}"#,
        )
        .unwrap();
        let legacy = CodexFastPreference::load(&paths).unwrap();
        assert_eq!(selected_codex_speed(legacy.speed, legacy.force_off), None);
    }

    #[test]
    fn codex_config_selects_speed_independently_of_recommendations() {
        let context = context(None, BaseState::Idle);
        let options = MenuOptions {
            view: View::Configure,
            tool: Tool::Codex,
            radar_prepared: true,
            recommendation: Some("daily-development-a1b2c3d4".into()),
            ..Default::default()
        };
        let (_, choices) = actions(StatusMenuKind::Tmux, &options, &context);
        let permission = choices
            .iter()
            .find(|action| action.id == "permission:toggle")
            .unwrap();
        assert_eq!(permission.key, 'p');
        assert!(permission.label.contains("CLI default"));
        let speed_choices: Vec<_> = choices
            .iter()
            .filter(|action| action.id.starts_with("speed:"))
            .collect();
        assert_eq!(speed_choices.len(), 2);
        for (action, speed, key) in [
            (speed_choices[0], CodexSpeed::Fast, 'f'),
            (speed_choices[1], CodexSpeed::Ultrafast, 'u'),
        ] {
            assert_eq!(action.id, format!("speed:{}", speed.name()));
            assert_eq!(action.key, key);
            let ActionCommand::Navigate(_, next) = &action.command else {
                panic!("speed choice must navigate");
            };
            assert_eq!(next.speed, Some(speed));
            assert_eq!(next.recommendation, options.recommendation);
            let (_, choices) = actions(StatusMenuKind::Tmux, next, &context);
            let defaults = choices
                .iter()
                .find(|action| action.id == "codex:defaults")
                .unwrap();
            let ActionCommand::Navigate(_, defaults) = &defaults.command else {
                panic!("Codex defaults must navigate");
            };
            assert_eq!(defaults.recommendation, None);
            assert_eq!(defaults.speed, Some(speed));
            for options in [next, defaults] {
                assert!(
                    launch_with_team(options)
                        .unwrap()
                        .windows(2)
                        .any(|args| args == ["--speed", speed.name()])
                );
                let profile = LaunchSettings::from_options(options);
                let saved: LaunchSettings =
                    serde_json::from_str(&serde_json::to_string(&profile).unwrap()).unwrap();
                assert_eq!(saved.speed, Some(speed));
            }
        }
    }

    #[test]
    fn quick_agent_remembers_choices_without_conversation_or_directory() {
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::tempdir().unwrap();
        let paths = Paths {
            config_dir: directory.path().join("config"),
            state_dir: directory.path().join("state"),
            cache_dir: directory.path().join("cache"),
            runtime_dir: directory.path().join("runtime"),
        };
        assert!(LaunchSettings::load(&paths).unwrap().is_none());
        assert!(matches!(
            quick_agent(Ok(None)).command,
            ActionCommand::Disabled
        ));
        let options = MenuOptions {
            tool: Tool::Codex,
            scene: Some(Scene::Computer),
            preset: Preset::Team,
            panes: true,
            recommendation: Some("daily-development-a1b2c3d4".into()),
            no_fast: true,
            yolo: true,
            launch_error: Some("old failure".into()),
            ..Default::default()
        };
        let settings = LaunchSettings::from_options(&options);
        settings.save(&paths).unwrap();
        assert_eq!(
            LaunchSettings::load_with_agent_team(&paths, LaunchTarget::Agent, || true).unwrap(),
            Some(settings.clone())
        );
        assert!(
            LaunchSettings::load_with_agent_team(&paths, LaunchTarget::Agent, || false).is_err()
        );
        assert!(settings.options(&options).launch_error.is_none());
        let saved = paths.state_dir.join("last-agent-launch.json");
        assert_eq!(
            std::fs::metadata(&saved).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let json: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&saved).unwrap()).unwrap();
        assert_eq!(json.as_object().unwrap().len(), 6);
        assert_eq!(json["no_fast"], true);
        assert_eq!(json["yolo"], true);
        let quick_args = launch_with_team(&settings.options(&MenuOptions::default())).unwrap();
        assert!(quick_args.contains(&"--no-fast".into()));
        assert!(quick_args.contains(&"--yolo".into()));
        assert!(!quick_args.contains(&"--no-yolo".into()));
        assert!(!quick_args.contains(&"--approve-for-me".into()));
        assert!(settings.description().contains("Codex"));
        assert!(settings.description().contains("tmux"));
        assert!(settings.description().contains("YOLO"));
        assert!(settings.description().contains("Standard (saved)"));
        std::fs::write(
            &saved,
            r#"{"tool":"codex","preset":"team","scene":"unknown","panes":true}"#,
        )
        .unwrap();
        assert!(LaunchSettings::load(&paths).is_err());
        assert!(matches!(
            quick_agent(LaunchSettings::load(&paths)).command,
            ActionCommand::Disabled
        ));
        std::fs::write(
            &saved,
            r#"{"tool":"traex","preset":"single","scene":"computer","panes":false}"#,
        )
        .unwrap();
        assert!(
            LaunchSettings::load_with_agent_team(&paths, LaunchTarget::Agent, || true).is_err()
        );
    }
    #[test]
    fn codex_uses_only_dynamic_recommendation_ids_or_native_defaults() {
        assert!(Scene::choices(Tool::Codex).is_empty());
        let default = launch_with_team(&MenuOptions::default()).unwrap();
        assert_eq!(&default[..3], ["agent-team", "start", "codex"]);
        assert!(!default.contains(&"--scene".into()));
        assert_eq!(
            launch_argv_with_agent_team(&MenuOptions::default(), || false).unwrap(),
            ["codex", "-c", "service_tier=\"fast\""]
        );

        let selected = launch_with_team(&MenuOptions {
            tool: Tool::Codex,
            recommendation: Some("daily-development-a1b2c3d4".into()),
            preset: Preset::Team,
            ..Default::default()
        })
        .unwrap();
        assert_eq!(
            &selected[3..8],
            [
                "--recommendation",
                "daily-development-a1b2c3d4",
                "--speed",
                "fast",
                "--team"
            ]
        );
        assert!(
            launch_with_team(&MenuOptions {
                recommendation: Some("bad #{id}".into()),
                ..Default::default()
            })
            .is_err()
        );
    }

    #[test]
    fn missing_codex_tiers_resolve_to_native_defaults_and_fast_off() {
        let mut config = serde_json::json!({
            "worker_model": "stale-worker",
            "worker_effort": "max",
            "fast": false
        })
        .as_object()
        .unwrap()
        .clone();
        assert!(resolve_codex_summary_tiers(&mut config, true));
        assert!(!config.contains_key("model"));
        assert!(!config.contains_key("effort"));
        assert!(!config.contains_key("worker_model"));
        assert!(!config.contains_key("worker_effort"));
        assert_eq!(config.get("fast"), Some(&serde_json::Value::Bool(false)));
        assert_eq!(
            summary_lines(&serde_json::Value::Object(config), true).unwrap(),
            vec![tr(
                "Model / thinking: tool defaults",
                "模型 / 推理：使用工具默认配置"
            )]
        );
    }

    #[test]
    fn no_cached_codex_data_still_has_a_default_launch_choice() {
        assert!(Scene::choices(Tool::Codex).is_empty());
        assert_eq!(
            launch_with_team(&MenuOptions {
                tool: Tool::Codex,
                preset: Preset::Team,
                ..Default::default()
            })
            .unwrap()
            .iter()
            .filter(|arg| arg.as_str() == "--scene")
            .count(),
            0
        );
    }

    #[test]
    fn simple_tools_have_only_two_modes_and_no_scene_arguments() {
        for tool in [Tool::Claude, Tool::Opencode] {
            for preset in [Preset::Single, Preset::Team] {
                let args = launch_with_team(&MenuOptions {
                    tool,
                    preset,
                    scene: Some(Scene::Hard),
                    ..Default::default()
                })
                .unwrap();
                assert_eq!(&args[..3], ["agent-team", "start", tool.name()]);
                assert!(!args.iter().any(|arg| {
                    ["--scene", "--adjust", "--model", "--effort"].contains(&arg.as_str())
                }));
            }
            let (_, menu) = actions(
                StatusMenuKind::Tmux,
                &MenuOptions {
                    tool,
                    view: View::Configure,
                    ..Default::default()
                },
                &context(None, BaseState::Idle),
            );
            assert!(
                !menu
                    .iter()
                    .any(|a| a.label.contains("Budget") || a.label.contains("launch.toml"))
            );
        }
    }

    #[test]
    fn launch_choices_stay_in_the_same_panel_and_clear_errors() {
        for preset in [Preset::Single, Preset::Team] {
            let (_, choices) = actions(
                StatusMenuKind::Tmux,
                &MenuOptions {
                    view: View::Configure,
                    preset,
                    launch_error: Some("unavailable".into()),
                    ..Default::default()
                },
                &context(None, BaseState::Idle),
            );
            for action in &choices {
                if let ActionCommand::Navigate(_, next) = &action.command {
                    if action.id != "back" {
                        assert_eq!(
                            next.view,
                            if action.id == "launch-effort" {
                                View::LaunchEffort
                            } else {
                                View::Configure
                            }
                        );
                        assert!(next.launch_error.is_none());
                    }
                }
            }
            assert_eq!(choices.iter().any(|a| a.id == "panes"), preset.is_team());
            assert!(
                !choices
                    .iter()
                    .any(|a| a.label.contains("临时") || a.label.contains("快速"))
            );
        }
        let summary = summary_lines(&serde_json::json!({"model":"lead", "effort":"high", "worker_model":"worker", "worker_effort":"max", "fast":false}), true).unwrap();
        assert_eq!(
            summary,
            [
                tr("Lead: lead · high", "主代理：lead · high"),
                tr("Worker: worker · max", "子代理：worker · max"),
                tr("Fast: off", "快速模式：关闭")
            ]
        );
        let route = MenuOptions {
            launch_error: Some("untrusted #{pane_id} ' text".into()),
            ..Default::default()
        }
        .route();
        assert!(!route.contains("untrusted"));
        let encoded = route.split(" --launch-error=").nth(1).unwrap();
        assert_eq!(
            decode_callback_text(encoded).unwrap(),
            "untrusted #{pane_id} ' text"
        );
        assert!(decode_callback_text("f").is_err());
        assert!(decode_callback_text("zz").is_err());
        assert!(decode_callback_text("ff").is_err());
        assert_eq!(
            decode_callback_text(&encode_callback_text("模型不可用")),
            Ok("模型不可用".into())
        );
        assert_eq!(
            summary_lines(
                &serde_json::json!({"worker_model":"custom", "worker_effort":"max"}),
                true
            )
            .unwrap(),
            [
                tr("Lead: tool default · default", "主代理：工具默认 · 默认"),
                tr("Worker: custom · max", "子代理: custom · max")
            ]
        );
    }

    #[test]
    fn all_views_have_unique_shortcuts() {
        for kind in [
            StatusMenuKind::Menu,
            StatusMenuKind::Sidebar,
            StatusMenuKind::Tmux,
            StatusMenuKind::Agent,
        ] {
            for agent in [
                AgentKind::Codex,
                AgentKind::Claude,
                AgentKind::Trae,
                AgentKind::Opencode,
            ] {
                for view in [
                    View::Root,
                    View::Switch,
                    View::Extract,
                    View::Create,
                    View::CreateWindow,
                    View::CreatePane,
                    View::Kill,
                    View::KillAgent,
                    View::KillWindow,
                    View::KillPane,
                    View::KillSession,
                    View::Panes,
                    View::Launch,
                    View::Configure,
                    View::AgentTarget,
                    View::More,
                    View::ResetCard,
                    View::Team,
                    View::Botmux,
                ] {
                    let (_, actions) = actions(
                        kind,
                        &MenuOptions {
                            view,
                            ..Default::default()
                        },
                        &context(Some(agent), BaseState::Idle),
                    );
                    let mut seen = std::collections::HashSet::from(['\x1b', '[', ']']);
                    for a in actions {
                        if !matches!(a.command, ActionCommand::Disabled) {
                            assert_eq!(a.key == crate::menu_footer::BACK_KEY, a.id == "back");
                            assert!(seen.insert(a.key), "{kind:?} {agent:?} {view:?}: {}", a.key);
                        }
                    }
                }
            }
        }
    }
    #[test]
    fn collection_routes_back_from_each_submenu() {
        let context = context(None, BaseState::Idle);
        let (_, root) = actions(StatusMenuKind::Menu, &MenuOptions::default(), &context);
        assert_eq!(
            root.iter()
                .map(|action| action.id.as_str())
                .collect::<Vec<_>>(),
            [
                "create", "switch", "close", "layout", "extract", "detach", "host", "metrics"
            ]
        );
        let (_, create) = actions(
            StatusMenuKind::Menu,
            &MenuOptions {
                view: View::Create,
                ..Default::default()
            },
            &context,
        );
        assert_eq!(
            create
                .iter()
                .filter(|action| action.id != "back")
                .map(|action| action.label.as_str())
                .collect::<Vec<_>>(),
            [
                "New session with Agent",
                "Agent",
                "Pane",
                "Window",
                "Session"
            ]
        );
        let (_, agents) = actions(
            StatusMenuKind::Menu,
            &MenuOptions {
                view: View::Launch,
                ..Default::default()
            },
            &context,
        );
        assert_eq!(
            agents.first().map(|action| action.id.as_str()),
            Some("quick-create")
        );
        assert!(matches!(agents[0].command, ActionCommand::QuickCreate));
        assert!(agents.iter().all(|action| !matches!(
            action.id.as_str(),
            "new-window" | "create-pane" | "new-session" | "editor"
        )));
        let (_, switch) = actions(
            StatusMenuKind::Menu,
            &MenuOptions {
                view: View::Switch,
                from_menu: true,
                ..Default::default()
            },
            &context,
        );
        assert_eq!(
            switch
                .iter()
                .filter(|action| action.id != "back")
                .map(|action| action.label.as_str())
                .collect::<Vec<_>>(),
            ["Agent", "Window", "Pane", "Session"]
        );
        let (_, close) = actions(
            StatusMenuKind::Menu,
            &MenuOptions {
                view: View::Kill,
                from_menu: true,
                ..Default::default()
            },
            &context,
        );
        assert_eq!(
            close
                .iter()
                .filter(|action| action.id != "back")
                .map(|action| action.label.as_str())
                .collect::<Vec<_>>(),
            ["Agent", "Window", "Pane", "Session"]
        );
        let (_, agent_menu) = actions(StatusMenuKind::Agent, &MenuOptions::default(), &context);
        assert!(agent_menu.iter().all(|action| !matches!(
            action.id.as_str(),
            "switch-agent" | "kill-agent" | "create-agent" | "close-agent"
        )));
        let (_, sidebar) = actions(StatusMenuKind::Sidebar, &MenuOptions::default(), &context);
        assert_eq!(
            sidebar
                .iter()
                .map(|action| (action.id.as_str(), action.key))
                .collect::<Vec<_>>(),
            [
                ("visibility", 'v'),
                ("details", 'd'),
                ("attention-next", 'n'),
                ("reload", 'r')
            ]
        );
        let (_, menu_switch) = actions(
            StatusMenuKind::Menu,
            &MenuOptions {
                from_menu: true,
                view: View::Switch,
                ..Default::default()
            },
            &context,
        );
        assert!(menu_switch.iter().any(|action| matches!(
            &action.command,
            ActionCommand::Navigate(StatusMenuKind::Menu, options)
                if action.id == "back" && !options.from_menu
        )));
        for kind in [
            StatusMenuKind::Sidebar,
            StatusMenuKind::Tmux,
            StatusMenuKind::Host,
        ] {
            let options = MenuOptions {
                from_menu: true,
                ..Default::default()
            };
            assert!(options.route().contains("--from-menu"));
            let (_, submenu) = actions(kind, &options, &context);
            assert!(submenu.iter().any(|action| matches!(
                &action.command,
                ActionCommand::Navigate(StatusMenuKind::Menu, options)
                    if action.id == "back" && !options.from_menu
            )));
        }
    }
    #[test]
    fn tmux_groups_share_object_order_and_return_to_their_parent() {
        crate::ui_language::set_language(Some("en"));
        let context = context(None, BaseState::Idle);
        let (_, root) = actions(StatusMenuKind::Tmux, &MenuOptions::default(), &context);
        assert_eq!(
            root.iter()
                .map(|action| action.id.as_str())
                .collect::<Vec<_>>(),
            ["create", "switch", "panes", "kill", "detach"]
        );
        for view in [View::Switch, View::Create, View::Kill] {
            let (_, group) = actions(
                StatusMenuKind::Tmux,
                &MenuOptions {
                    view,
                    ..Default::default()
                },
                &context,
            );
            assert_eq!(
                group
                    .iter()
                    .take(3)
                    .map(|action| action.label.as_str())
                    .collect::<Vec<_>>(),
                ["Window", "Pane", "Session"]
            );
            assert!(group.iter().any(|action| matches!(&action.command,
                ActionCommand::Navigate(StatusMenuKind::Tmux, next) if action.id == "back" && next.view == View::Root)));
            assert!(
                !group
                    .iter()
                    .any(|action| matches!(action.command, ActionCommand::Kill(_)))
            );
        }
        for (view, parent) in [
            (View::CreatePane, View::Create),
            (View::CreateWindow, View::Create),
            (View::Launch, View::Create),
            (View::KillWindow, View::Kill),
            (View::KillPane, View::Kill),
            (View::KillSession, View::Kill),
        ] {
            let (_, group) = actions(
                StatusMenuKind::Tmux,
                &MenuOptions {
                    view,
                    ..Default::default()
                },
                &context,
            );
            assert!(group.iter().any(|action| matches!(&action.command,
                ActionCommand::Navigate(StatusMenuKind::Tmux, next) if action.id == "back" && next.view == parent)));
            if view == View::KillAgent {
                assert!(
                    !group
                        .iter()
                        .any(|action| matches!(action.command, ActionCommand::Kill(_)))
                );
                assert!(!launch_context(StatusMenuKind::Tmux, view));
            }
        }
    }

    #[test]
    fn workbench_categories_use_one_language_at_a_time() {
        let context = context(None, BaseState::Idle);
        crate::ui_language::set_language(Some("en"));
        let (_, english) = actions(StatusMenuKind::Menu, &MenuOptions::default(), &context);
        assert_eq!(
            english
                .iter()
                .map(|action| action.label.as_str())
                .collect::<Vec<_>>(),
            [
                "Create",
                "Switch",
                "Close",
                "Layout",
                "Extract",
                "Detach",
                "Host / SSH",
                "CPU / resources"
            ]
        );
        let (_, english_agent) = actions(StatusMenuKind::Agent, &MenuOptions::default(), &context);
        assert!(english_agent.iter().all(|action| !matches!(
            action.label.as_str(),
            "Switch Agent" | "Kill Agent..." | "Create" | "Switch" | "Close"
        )));

        crate::ui_language::set_language(Some("zh"));
        let (_, chinese) = actions(StatusMenuKind::Menu, &MenuOptions::default(), &context);
        assert_eq!(
            chinese
                .iter()
                .map(|action| action.label.as_str())
                .collect::<Vec<_>>(),
            [
                "创建",
                "切换",
                "关闭",
                "布局",
                "提取",
                "断开连接",
                "主机 / SSH",
                "CPU / 资源"
            ]
        );
        let (_, chinese_agent) = actions(StatusMenuKind::Agent, &MenuOptions::default(), &context);
        assert!(chinese_agent.iter().all(|action| !matches!(
            action.label.as_str(),
            "切换智能体" | "结束智能体..." | "创建" | "切换" | "关闭"
        )));
    }
    #[test]
    fn targets_and_labels_are_not_shell_or_tmux_code() {
        assert!(validate_pane("%12").is_ok());
        assert!(validate_pane("%12;kill-server").is_err());
        assert_eq!(shell_quote("dev'box"), "'dev'\\''box'");
    }
}
