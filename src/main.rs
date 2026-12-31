mod attached_process;
mod optional_notifications;
mod remote_terminal;
mod terminal_lease;

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::process::{Command as ProcessCommand, ExitCode, Stdio};
use std::time::{Duration, Instant};

use clap::{Parser, Subcommand};
use fs2::FileExt;
use tmux_agent_workbench::config::Config;
use tmux_agent_workbench::daemon;
use tmux_agent_workbench::ipc::{Request, acknowledge_attention, call, exchange};
use tmux_agent_workbench::manifest::ManifestSet;
use tmux_agent_workbench::model::{AgentKind, AgentSnapshot, ConversationRole, DisplayState};
use tmux_agent_workbench::paths::Paths;
use tmux_agent_workbench::server::ServerIdentity;

#[derive(Debug, Parser)]
#[command(name = "tmux-agent-workbench", version, about)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum RulesCommand {
    /// Show the published rule version installed on this node.
    Version,
    /// Inspect delivery and explicit reading receipts.
    Status {
        /// Inspect all directions approved for this version.
        #[arg(long)]
        approved: bool,
    },
    /// Queue the current version for verified sessions using their native queue.
    Sync {
        /// Use the machine-local audience approved for this version.
        #[arg(long)]
        approved: bool,
        /// Preview the eligible sessions without queueing.
        #[arg(long)]
        dry_run: bool,
        /// Maximum enqueue attempts in this invocation.
        #[arg(long, default_value_t = 4, value_parser = clap::value_parser!(u16).range(1..=8))]
        limit: u16,
    },
    /// Read the current version from your own verified session.
    Read,
    /// Record paired-node availability from the local Workbench Web gateway.
    Nodes {
        /// Port of the local Workbench Web gateway.
        #[arg(long)]
        gateway_port: u16,
    },
    /// Confirm reading a delivered version in your own verified session.
    Ack {
        #[arg(long)]
        version: String,
        #[arg(long)]
        receipt: uuid::Uuid,
    },
    /// Reconcile node-local rules through an approved Workbench pairing.
    Peer {
        #[command(subcommand)]
        command: RulesPeerCommand,
    },
}

#[derive(Debug, Subcommand)]
enum RulesPeerCommand {
    /// Validate and persist an approved publication supplied on standard input.
    Apply,
    /// Inspect locally verified rule delivery on this paired node.
    Status,
    /// Reconcile delivery for the authenticated gateway's current version.
    Sync {
        #[arg(long)]
        version: String,
    },
}

#[derive(Debug, Subcommand)]
enum DirectionCommand {
    MoveToFolder {
        #[arg(long)]
        pane: String,
        #[arg(long)]
        key: String,
        #[arg(long)]
        agent: String,
        #[arg(long)]
        source: String,
        #[arg(long)]
        folder: String,
    },
    Create {
        #[arg(long)]
        name: String,
        /// Read the new Agent's initial goal from stdin.
        #[arg(long)]
        goal_stdin: bool,
        #[arg(long, requires = "goal_stdin")]
        folder: Option<String>,
        /// Choose the Owner CLI for this launch.
        #[arg(long, value_enum, conflicts_with = "profile")]
        cli: Option<tmux_agent_workbench::status_menu::Tool>,
        #[arg(long, hide = true)]
        profile: Option<String>,
        #[arg(long, hide = true, conflicts_with_all = ["cli", "profile"])]
        owner_defaults_revision: Option<u32>,
    },
    Ensure {
        #[arg(long)]
        session: Option<String>,
    },
    Status {
        #[arg(long)]
        session: Option<String>,
    },
    Identity,
    /// Resolve your verified identity and access to a formal task for an agent-team member.
    TaskContext {
        #[arg(long)]
        task: u64,
    },
    /// Recommend an Executor tier for a task description.
    Recommend {
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        message: String,
    },
    Complete {
        #[arg(long)]
        pane: Option<String>,
    },
    Spawn {
        #[arg(long)]
        session: Option<String>,
        #[arg(long, requires = "name")]
        owner: bool,
        /// Window title chosen by the direction owner.
        #[arg(long, visible_alias = "title")]
        name: Option<String>,
        #[arg(long, requires = "name")]
        message: Option<String>,
        /// Choose a configured model tier when starting an Executor.
        #[arg(long, value_enum)]
        dispatch_tier: Option<tmux_agent_workbench::kanban::DispatchTier>,
        /// Explain the tier selected for the assignment.
        #[arg(long, requires = "dispatch_tier")]
        dispatch_reason: Option<String>,
        /// Reuse this identifier when retrying a launch.
        #[arg(long, requires = "name")]
        request_id: Option<uuid::Uuid>,
        /// Explicit launch configuration, taking precedence over the recommended tier.
        #[arg(long)]
        profile: Option<String>,
        /// Optional Agent Team scenario for this launch.
        #[arg(long)]
        scene: Option<String>,
    },
    /// Finish a launch after its startup prompt has been resolved.
    FinishLaunch {
        #[arg(long)]
        pane: String,
    },
    #[command(hide = true)]
    LegacyLaunchWorker {
        #[arg(long)]
        pane: String,
        #[arg(long)]
        token: uuid::Uuid,
    },
    /// Manage the default Executor CLI for your direction.
    ExecutorDefaults {
        #[command(subcommand)]
        command: tmux_agent_workbench::direction::executor_defaults::Command,
    },
    #[command(hide = true)]
    WebExecutorDefaults {
        #[arg(long)]
        direction: uuid::Uuid,
        #[arg(long)]
        owner: uuid::Uuid,
        #[arg(long)]
        update: Option<String>,
    },
    #[command(hide = true)]
    WebExecutorSelection {
        #[arg(long)]
        direction: uuid::Uuid,
        #[arg(long, value_enum)]
        role: tmux_agent_workbench::direction::executor_defaults::MemberRole,
        #[arg(long, value_enum)]
        tier: tmux_agent_workbench::kanban::DispatchTier,
        #[arg(long)]
        scene: Option<String>,
        #[arg(long)]
        defaults: String,
    },
    /// Add an Executor from a Workbench product surface.
    AddExecutor {
        #[arg(long)]
        session: String,
        #[arg(long)]
        direction: String,
        #[arg(long)]
        name: String,
        #[arg(long, hide = true)]
        profile: Option<String>,
        #[arg(long)]
        request_id: Option<uuid::Uuid>,
        /// Optional Agent Team scenario for this launch.
        #[arg(long)]
        scene: Option<String>,
    },
    /// Add a named subdirection from a Workbench product surface.
    AddSubdirection {
        /// Exact tmux session name or ID.
        #[arg(long)]
        session: String,
        /// Expected Workbench direction UUID for the session.
        #[arg(long)]
        direction: String,
        #[arg(long)]
        name: String,
        #[arg(long)]
        message: Option<String>,
        #[arg(long, hide = true)]
        profile: Option<String>,
        #[arg(long)]
        request_id: Option<uuid::Uuid>,
        #[arg(long, value_enum)]
        dispatch_tier: Option<tmux_agent_workbench::kanban::DispatchTier>,
        #[arg(long, requires = "dispatch_tier")]
        dispatch_reason: Option<String>,
        /// Optional Agent Team scenario for this launch.
        #[arg(long)]
        scene: Option<String>,
    },
    /// Run an Executor for a direction whose Owner lives on another Workbench node.
    AddHostedSubdirection {
        #[arg(long)]
        owner_node: String,
        #[arg(long)]
        direction: uuid::Uuid,
        #[arg(long)]
        name: String,
        #[arg(long)]
        message: Option<String>,
        #[arg(long)]
        request_id: uuid::Uuid,
        #[arg(long, hide = true)]
        profile: Option<String>,
        #[arg(long, value_enum)]
        dispatch_tier: Option<tmux_agent_workbench::kanban::DispatchTier>,
        #[arg(long, requires = "dispatch_tier")]
        dispatch_reason: Option<String>,
        #[arg(long, hide = true)]
        executor_defaults: Option<String>,
        /// Optional Agent Team scenario for this launch.
        #[arg(long)]
        scene: Option<String>,
    },
    Assign {
        #[arg(long)]
        pane: String,
        /// Set the member's window title for this assignment.
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        message: String,
    },
    Report {
        #[arg(long)]
        task: Option<u64>,
        #[arg(long)]
        to: Option<uuid::Uuid>,
        #[arg(long)]
        message: String,
    },
    /// Request a human decision or record an answer from the user.
    Confirmations {
        #[command(subcommand)]
        command: ConfirmationCommand,
    },
}

#[derive(Debug, Subcommand)]
enum ConfirmationCommand {
    Request {
        #[arg(long)]
        title: String,
        #[arg(long)]
        message: String,
        /// Associate this decision with an active task you own or execute.
        #[arg(long)]
        task: Option<u64>,
    },
    List {
        #[arg(long)]
        resolved: bool,
        #[arg(long)]
        before: Option<uuid::Uuid>,
    },
    Resolve {
        #[arg(long)]
        id: uuid::Uuid,
        #[arg(long)]
        message: String,
    },
    Retry {
        #[arg(long)]
        id: uuid::Uuid,
    },
    /// Close a pending confirmation without sending an answer.
    Skip {
        #[arg(long)]
        id: uuid::Uuid,
    },
}

#[derive(Debug, Subcommand)]
enum WebConfirmationCommand {
    Counts,
    List {
        #[arg(long)]
        thread: Option<uuid::Uuid>,
        #[arg(long)]
        resolved: bool,
        #[arg(long)]
        before: Option<uuid::Uuid>,
    },
    Resolve {
        #[arg(long)]
        thread: uuid::Uuid,
        #[arg(long)]
        id: uuid::Uuid,
        #[arg(long)]
        message: String,
    },
    Retry {
        #[arg(long)]
        thread: uuid::Uuid,
        #[arg(long)]
        id: uuid::Uuid,
    },
    Skip {
        #[arg(long)]
        thread: uuid::Uuid,
        #[arg(long)]
        id: uuid::Uuid,
    },
    TaskResolve {
        #[arg(long)]
        task: u64,
        #[arg(long)]
        id: uuid::Uuid,
        #[arg(long)]
        message: String,
    },
    TaskRetry {
        #[arg(long)]
        task: u64,
        #[arg(long)]
        id: uuid::Uuid,
    },
    TaskSkip {
        #[arg(long)]
        task: u64,
        #[arg(long)]
        id: uuid::Uuid,
    },
}

#[derive(Debug, Subcommand)]
enum SidebarPinOrderCommand {
    Seed {
        #[arg(long)]
        order: String,
    },
    Move {
        #[arg(long)]
        active: String,
        #[arg(long)]
        source: String,
        #[arg(long)]
        target: String,
        #[arg(long, action = clap::ArgAction::Set)]
        before: bool,
    },
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Read and update the Workbench task board.
    Kanban {
        #[command(subcommand)]
        command: tmux_agent_workbench::kanban::Command,
    },
    #[command(hide = true)]
    KanbanPopup {
        #[arg(long, requires = "client")]
        pane: Option<String>,
        #[arg(long, requires = "pane")]
        client: Option<String>,
        #[arg(long)]
        task: Option<u64>,
        #[arg(long, value_parser = ["en", "zh"])]
        language: Option<String>,
    },
    #[command(hide = true)]
    WebKanban {
        #[arg(long, conflicts_with_all = ["state", "before", "node"])]
        id: Option<u64>,
        #[arg(long)]
        state: Option<tmux_agent_workbench::kanban::Status>,
        #[arg(long)]
        before: Option<u64>,
        #[arg(long)]
        node: Option<String>,
    },
    #[command(hide = true)]
    WebKanbanBridgeInfo,
    #[command(hide = true)]
    WebKanbanCall,
    #[command(hide = true)]
    WebTasks,
    #[command(hide = true)]
    WebDirectionAssignments,
    #[command(hide = true)]
    WebTaskCreate {
        #[arg(long)]
        title: String,
        #[arg(long)]
        description: String,
        #[arg(long)]
        request_id: uuid::Uuid,
    },
    #[command(hide = true)]
    WebTaskSort {
        #[arg(value_enum)]
        sort: tmux_agent_workbench::kanban::TaskSort,
    },
    #[command(hide = true)]
    WebTaskPin {
        id: u64,
        #[arg(action = clap::ArgAction::Set)]
        pinned: bool,
    },
    #[command(hide = true)]
    WebTaskPinMove {
        source: u64,
        target: u64,
        #[arg(action = clap::ArgAction::Set)]
        before: bool,
    },
    #[command(hide = true)]
    WebTaskDelete {
        id: u64,
    },
    /// Manage one direction expert and its subagents in a tmux session.
    Direction {
        #[command(subcommand)]
        command: DirectionCommand,
    },
    Status {
        #[arg(long, default_value = "text")]
        format: String,
    },
    Client {
        #[command(subcommand)]
        command: ClientCommand,
    },
    Daemon {
        #[command(subcommand)]
        command: DaemonCommand,
    },
    #[command(hide = true)]
    ResurrectSession {
        tool: String,
        identity: String,
    },
    Snapshot {
        #[arg(long)]
        json: bool,
        /// Inspect this tmux server without starting a daemon or managing its panes.
        #[arg(long)]
        observe: bool,
        /// Include the shared Sidebar lists, pins and palette.
        #[arg(long, requires = "json")]
        sidebar: bool,
        #[arg(long, requires = "sidebar", value_enum, hide = true)]
        hide_state: Vec<DisplayState>,
    },
    #[command(hide = true)]
    SidebarSort {
        #[arg(long, value_enum)]
        sort: tmux_agent_workbench::config::AgentSort,
    },
    #[command(hide = true)]
    SidebarPinOrder {
        #[command(subcommand)]
        command: SidebarPinOrderCommand,
    },
    #[command(hide = true)]
    WebLaunchAgent {
        #[arg(long)]
        pane: String,
        #[arg(long)]
        session: String,
        #[arg(long)]
        profile: Option<String>,
    },
    #[command(hide = true)]
    WebLaunchProfiles,
    /// Inspect or edit the execution machine's dispatch model defaults.
    DispatchModels {
        #[arg(long, conflicts_with = "cli")]
        update: Option<String>,
        #[arg(long, requires = "tier")]
        cli: Option<String>,
        #[arg(long, requires = "cli", value_enum)]
        tier: Option<tmux_agent_workbench::kanban::DispatchTier>,
    },
    /// Read or update the default permission for new Agents on this machine.
    AgentPermission {
        #[arg(long)]
        cli: Option<String>,
        #[arg(long,requires_all=["cli","revision"],conflicts_with="mode")]
        inherit: bool,
        #[arg(long, value_enum, requires = "revision")]
        mode: Option<tmux_agent_workbench::direction::cli_defaults::LaunchMode>,
        #[arg(long)]
        revision: Option<u32>,
        #[arg(long, conflicts_with = "revision")]
        plain: bool,
    },
    /// Manage the default CLI for new Agents on this machine.
    DirectionCliDefaults {
        #[arg(value_enum)]
        role: tmux_agent_workbench::direction::cli_defaults::Role,
        #[command(subcommand)]
        command: tmux_agent_workbench::direction::cli_defaults::Command,
    },
    #[command(hide = true)]
    WebTraeProfiles,
    #[command(hide = true)]
    FormatAgentHandoff {
        #[arg(long)]
        title: String,
        #[arg(long)]
        context: PathBuf,
    },
    #[command(hide = true)]
    WebTraeWriterLock {
        #[arg(long)]
        path: PathBuf,
        #[arg(long)]
        device: u64,
        #[arg(long)]
        inode: u64,
    },
    #[command(hide = true)]
    WebMoveAgent {
        #[arg(long)]
        pane: String,
        #[arg(long)]
        key: String,
        #[arg(long)]
        agent: String,
        #[arg(long)]
        source: String,
        #[arg(long)]
        destination: String,
        #[arg(long)]
        direction: String,
        #[arg(long)]
        handoff: bool,
    },
    #[command(hide = true)]
    WebConfirmations {
        #[command(subcommand)]
        command: WebConfirmationCommand,
    },
    #[command(hide = true)]
    WebExecutorCloseCandidates {
        #[arg(long)]
        since: u64,
        #[arg(long)]
        force_thread: Option<uuid::Uuid>,
    },
    #[command(hide = true)]
    WebExecutorAutoClose {
        #[arg(long)]
        recover: bool,
    },
    #[command(hide = true)]
    WebSwitchAgent,
    #[command(hide = true)]
    WebRenameAgent,
    #[command(hide = true)]
    CloseTarget {
        #[arg(long)]
        pane: String,
        #[arg(long)]
        key: String,
        #[arg(long)]
        agent: Option<String>,
        #[arg(long)]
        observe: bool,
        #[arg(long)]
        client: Option<String>,
        #[arg(long, requires = "client", conflicts_with = "observe")]
        confirm: bool,
        #[arg(long, value_parser = ["en", "zh"])]
        language: Option<String>,
    },
    #[command(hide = true)]
    CloseGroup {
        #[arg(long)]
        session: String,
        #[arg(long)]
        window: Option<String>,
        #[arg(long, requires = "window", action = clap::ArgAction::Set)]
        linked: Option<bool>,
        #[arg(long)]
        key: String,
        #[arg(long)]
        observe: bool,
    },
    Sidebar {
        #[arg(long, requires_all = ["pane", "client"])]
        popup: bool,
        #[arg(long)]
        details: bool,
        #[arg(long)]
        pane: Option<String>,
        #[arg(long)]
        client: Option<String>,
    },
    /// Open the combined Workbench action menu.
    Menu {
        #[arg(long)]
        pane: Option<String>,
        #[arg(long)]
        client: Option<String>,
    },
    #[command(hide = true)]
    ExtractUrls {
        #[arg(long)]
        pane: String,
        #[arg(long)]
        client: String,
    },
    /// Open a scoped Sidebar navigation view.
    Switch {
        kind: tmux_agent_workbench::switcher::Kind,
        #[arg(long)]
        pane: String,
        #[arg(long)]
        client: String,
        #[arg(long, hide = true)]
        inside: bool,
        #[arg(long, value_parser = ["en", "zh"])]
        language: Option<String>,
        #[arg(long, hide = true, value_enum, default_value = "menu")]
        return_to: tmux_agent_workbench::switcher::ReturnTo,
        #[arg(long, hide = true)]
        select: Option<String>,
        #[arg(long, hide = true, default_value_t = 0)]
        page: usize,
    },
    #[command(hide = true)]
    HostCpuCounters,
    #[command(hide = true)]
    NormalizeResurrectLayout {
        path: std::path::PathBuf,
    },
    #[command(hide = true)]
    DisplayMenu {
        #[arg(long, hide = true, default_value_t = 0)]
        page: usize,
        #[arg(last = true)]
        args: Vec<String>,
    },
    #[command(hide = true)]
    MenuPanel {
        request: std::path::PathBuf,
    },
    #[command(hide = true)]
    SelectList {
        #[arg(long)]
        title: String,
    },
    #[command(hide = true)]
    PromptText {
        #[arg(long)]
        title: String,
        #[arg(long)]
        label: String,
    },
    #[command(hide = true)]
    DirectionPrompt {
        buffer: String,
        request: String,
    },
    #[command(hide = true)]
    LaunchModelPrompt {
        buffer: String,
        request: String,
    },
    #[command(hide = true)]
    StatusMenu {
        kind: tmux_agent_workbench::status_menu::StatusMenuKind,
        #[arg(long)]
        pane: String,
        #[arg(long)]
        client: String,
        #[arg(long)]
        action: Option<String>,
        #[arg(long, default_value_t = 0)]
        page: usize,
        #[arg(long, hide = true)]
        quick_agent: bool,
        #[command(flatten)]
        options: tmux_agent_workbench::status_menu::MenuOptions,
    },
    Pick {
        #[command(subcommand)]
        target: PickTarget,
    },
    Attention {
        #[command(subcommand)]
        command: AttentionCommand,
    },
    Agent {
        #[command(subcommand)]
        command: AgentCommand,
    },
    /// Set or inspect the stable task title of the verified calling agent.
    Title {
        #[command(subcommand)]
        command: TitleCommand,
    },
    /// Inspect or settle a pending automatic direction split request.
    AutoSplit {
        #[command(subcommand)]
        command: AutoSplitCommand,
    },
    Metadata {
        #[command(subcommand)]
        command: MetadataCommand,
    },
    Config {
        #[command(subcommand)]
        command: ConfigCommand,
    },
    Reload,
    Doctor,
    Workspace {
        #[command(subcommand)]
        command: WorkspaceCommand,
    },
    Hooks {
        #[command(subcommand)]
        command: HooksCommand,
    },
    /// Publish and verify Workbench role rules for managed sessions.
    Rules {
        #[command(subcommand)]
        command: RulesCommand,
    },
    Hook {
        #[command(subcommand)]
        command: HookCommand,
    },
    Relay {
        #[command(subcommand)]
        command: RelayCommand,
    },
    #[command(hide = true)]
    Focus {
        #[arg(long, hide = true)]
        notification: bool,
        #[arg(long)]
        client: Option<String>,
        #[arg(long)]
        session: String,
        #[arg(long)]
        window: Option<String>,
        #[arg(long)]
        pane: Option<String>,
        #[arg(long)]
        source_pane: Option<String>,
        #[arg(long)]
        responsive: bool,
    },
    #[command(hide = true)]
    SidebarControl {
        action: String,
        target: Option<String>,
        #[arg(long)]
        create_only: bool,
    },
}

#[derive(Debug, Subcommand)]
enum ClientCommand {
    /// Open a web URL on the device that owns the invoking tmux client.
    OpenUrl {
        #[arg(long)]
        client: String,
        url: String,
    },
    #[command(hide = true)]
    Remember {
        #[arg(long)]
        attachment: String,
        #[arg(long)]
        pane: String,
        #[arg(long)]
        session: String,
    },
    #[command(hide = true)]
    Refresh {
        #[arg(long)]
        client: String,
    },
    Serve,
    Status,
    Setup {
        platform: Option<String>,
    },
    Attach {
        ssh_host: Option<String>,
        #[arg(long)]
        session: Option<String>,
        #[arg(long)]
        target: Option<String>,
    },
    Stream {
        #[command(subcommand)]
        command: StreamCommand,
    },
    Route {
        #[command(subcommand)]
        command: RouteCommand,
    },
    #[command(hide = true)]
    AttachPty {
        #[arg(long)]
        bind: String,
        #[arg(long)]
        session: Option<String>,
    },
    #[command(hide = true)]
    NotificationEnabled {
        config_file: PathBuf,
    },
}

#[derive(Debug, Subcommand)]
enum StreamCommand {
    /// Run the TLS broker on the Devbox.
    Serve,
    /// Configure the local TLS listener used by `client stream serve`.
    ServerConfigure {
        #[arg(long)]
        bind: String,
        #[arg(long)]
        certificate: PathBuf,
        #[arg(long)]
        private_key: PathBuf,
    },
    /// Add or update a local reverse-stream target.
    TargetAdd {
        target: String,
        #[arg(long)]
        endpoint: String,
        #[arg(long)]
        server_name: String,
        #[arg(long)]
        ca_certificate: PathBuf,
        #[arg(long)]
        token_file: Option<PathBuf>,
        /// Machine Fabric executor on this host, for an SSH local-forward tunnel.
        #[arg(long)]
        machine_fabric_executor: Option<String>,
        /// SSH host alias from this host to the Devbox.
        #[arg(long)]
        ssh_host: Option<String>,
        /// Devbox loopback broker endpoint reached through the SSH tunnel.
        #[arg(long)]
        forward_to: Option<String>,
    },
    /// Generate the target's private pairing token.
    Pair { target: String },
    /// Keep a Mac-side reverse connection open and serve its tmux PTY.
    Agent {
        target: String,
        #[arg(long)]
        session: Option<String>,
    },
    #[command(hide = true)]
    AgentSession {
        target: String,
        #[arg(long)]
        attachment: String,
        #[arg(long)]
        session: Option<String>,
    },
    /// Stop the configured Machine Fabric SSH tunnel for a target.
    TunnelStop { target: String },
    /// Attach this host's terminal to a configured reverse target.
    Attach {
        target: String,
        #[arg(long)]
        session: Option<String>,
    },
}

#[derive(Debug, Subcommand)]
enum RouteCommand {
    /// Map an SSH inventory alias to a reverse-stream target via an SSH host.
    Add {
        alias: String,
        #[arg(long)]
        via: String,
        #[arg(long)]
        target: String,
        /// Absolute Workbench core path on the SSH host for this route only.
        #[arg(long)]
        remote_core: Option<String>,
    },
    Remove {
        alias: String,
    },
    List,
}

#[derive(Debug, Subcommand)]
enum WorkspaceCommand {
    Status {
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, Subcommand)]
enum DaemonCommand {
    Ensure {
        /// Reconcile every running Workbench server in this runtime directory.
        #[arg(long)]
        all: bool,
    },
    Status,
    Stop,
    #[command(hide = true)]
    Wake,
    #[command(hide = true)]
    WakeIfRunning,
    #[command(hide = true)]
    Run,
}

#[derive(Debug, Subcommand)]
enum PickTarget {
    Session,
    Agent,
}

#[derive(Debug, Subcommand)]
enum AttentionCommand {
    Next,
    /// Acknowledge one observed event without changing tmux focus.
    Ack {
        event_id: String,
    },
}

#[derive(Debug, Subcommand)]
enum AgentCommand {
    Explain {
        pane: String,
        #[arg(long)]
        show_content: bool,
    },
}

#[derive(Debug, Subcommand)]
enum TitleCommand {
    /// Set the task name and optionally group its window in a tmux session.
    #[command(alias = "rename")]
    Set {
        #[arg(required_unless_present = "session")]
        title: Option<String>,
        /// Task direction: reuse this tmux session, or create it if missing.
        #[arg(long)]
        session: Option<String>,
        #[arg(long)]
        pane: Option<String>,
        #[arg(long)]
        session_id: Option<String>,
    },
    Status {
        #[arg(long)]
        pane: Option<String>,
        #[arg(long)]
        session_id: Option<String>,
    },
}

#[derive(Debug, Subcommand)]
enum AutoSplitCommand {
    Status,
    #[command(hide = true)]
    Dispatch {
        #[arg(long)]
        ticket: String,
    },
    Finish {
        #[arg(long)]
        ticket: String,
        #[arg(long, value_parser = ["completed", "no_change", "unavailable", "failed"])]
        result: String,
    },
    /// Reopen one failed or unavailable ticket after its cause has been fixed.
    Retry {
        #[arg(long)]
        ticket: String,
    },
}

#[derive(Debug, Subcommand)]
enum MetadataCommand {
    Report {
        #[arg(long)]
        pane: Option<String>,
        #[arg(long)]
        kind: Option<String>,
        #[arg(long)]
        label: Option<String>,
        #[arg(long = "session-id")]
        session_id: Option<String>,
        #[arg(long = "reason-hint")]
        reason_hint: Option<String>,
        #[arg(long = "conversation-id")]
        conversation_id: Option<String>,
        #[arg(long = "conversation-role")]
        conversation_role: Option<String>,
        #[arg(long = "conversation-label")]
        conversation_label: Option<String>,
        #[arg(long = "conversation-state")]
        conversation_state: Option<String>,
        #[arg(long = "conversation-active", default_value_t = false)]
        conversation_active: bool,
        #[arg(long, default_value_t = 5_000)]
        ttl_ms: u64,
    },
}

#[derive(Debug, Subcommand)]
enum ConfigCommand {
    Check,
}

#[derive(Debug, Subcommand)]
enum HooksCommand {
    Install {
        #[arg(default_value = "all")]
        target: String,
    },
    Check {
        #[arg(default_value = "all")]
        target: String,
    },
    Remove {
        #[arg(default_value = "all")]
        target: String,
    },
}

#[derive(Debug, Subcommand)]
enum HookCommand {
    Ingest { agent: String, event: String },
}

#[derive(Debug, Subcommand)]
enum RelayCommand {
    Serve,
    Pair {
        ssh_host: String,
    },
    Revoke {
        ssh_host: String,
    },
    Rotate {
        ssh_host: String,
    },
    Doctor {
        ssh_host: Option<String>,
    },
    #[command(hide = true)]
    AcceptPair {
        #[arg(long)]
        remote_id: String,
        #[arg(long)]
        token: String,
        #[arg(long)]
        endpoint: String,
    },
    #[command(hide = true)]
    RevokeLocal {
        #[arg(long)]
        remote_id: String,
    },
    #[command(hide = true)]
    FocusClick {
        #[arg(long)]
        remote_id: String,
        #[arg(long)]
        tmux_socket: String,
        #[arg(long)]
        session_id: String,
        #[arg(long)]
        pane_id: String,
    },
    #[command(hide = true)]
    FocusTarget {
        #[arg(long)]
        tmux_socket: String,
        #[arg(long)]
        session_id: String,
        #[arg(long)]
        pane_id: String,
    },
    #[command(hide = true)]
    Probe {
        #[arg(long)]
        endpoint: String,
    },
}

fn main() -> ExitCode {
    match run(Cli::parse()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("tmux-agent-workbench: {error}");
            ExitCode::FAILURE
        }
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn client_serve(paths: &Paths) -> Result<(), Box<dyn std::error::Error>> {
    use tmux_agent_workbench::client_protocol::{ClientMessage, read_frame, write_frame};
    let hello = read_frame(std::io::stdin().lock())?;
    let ClientMessage::Hello {
        device_id,
        terminal_id,
        device_label,
        kind,
        capabilities,
        ..
    } = hello
    else {
        return Err("client channel must begin with hello".into());
    };
    uuid::Uuid::parse_str(&device_id).map_err(|_| "invalid device id")?;
    let heartbeat_seconds = if capabilities.iter().any(|c| c == "open-url") {
        1
    } else {
        15
    };
    ensure_daemon_quiet(paths)?;
    let registration = ipc_call(
        paths,
        "client.register",
        serde_json::json!({"device_id": device_id, "terminal_id": terminal_id, "device_label": device_label, "kind": kind, "capabilities": capabilities}),
    )?;
    let endpoint_id = registration
        .get("endpoint_id")
        .and_then(|value| value.as_str())
        .ok_or("daemon returned no endpoint id")?
        .to_owned();
    let token = registration
        .get("attachment_token")
        .and_then(|value| value.as_str())
        .ok_or("daemon returned no attachment token")?
        .to_owned();
    let server = ServerIdentity::discover()?;
    let mut diagnostics = ClientDiagnostics::default();
    let record = tmux_agent_workbench::client_lease::ControlRecord {
        endpoint_id: endpoint_id.clone(),
        device_id,
        terminal_id,
        device_label,
        kind,
        capabilities,
        token: token.clone(),
        registered_at_ms: now_ms(),
    };
    // A failed optional recovery record must not prevent the SSH attachment.
    let _control_lease =
        match tmux_agent_workbench::client_lease::control(paths, &server.key, &record) {
            Ok(lease) => Some(lease),
            Err(error) => {
                diagnostics.record(paths, "client.recovery", &error.to_string());
                None
            }
        };
    write_frame(
        std::io::stdout().lock(),
        &ClientMessage::Welcome {
            version: tmux_agent_workbench::CLIENT_PROTOCOL_VERSION,
            endpoint_id: endpoint_id.clone(),
            heartbeat_seconds,
            attachment_token: token.clone(),
        },
    )?;
    loop {
        match read_frame(std::io::stdin().lock()) {
            Ok(ClientMessage::Goodbye { .. }) => {
                let _ = ipc_call(
                    paths,
                    "client.detach",
                    serde_json::json!({"endpoint_id": endpoint_id}),
                );
                break;
            }
            Ok(ClientMessage::Heartbeat {
                activity_unix_ms, ..
            }) => {
                let result = client_daemon_update(
                    paths,
                    "client.heartbeat",
                    serde_json::json!({"endpoint_id": endpoint_id, "activity_unix_ms": activity_unix_ms}),
                    &token,
                    &mut diagnostics,
                );
                let events: Vec<tmux_agent_workbench::semantic::SemanticEvent> =
                    serde_json::from_value(
                        result
                            .get("events")
                            .cloned()
                            .unwrap_or_else(|| serde_json::json!([])),
                    )?;
                let open_urls: Vec<tmux_agent_workbench::client_actions::OpenUrl> =
                    serde_json::from_value(
                        result
                            .get("open_urls")
                            .cloned()
                            .unwrap_or_else(|| serde_json::json!([])),
                    )?;
                for action in open_urls {
                    write_frame(
                        std::io::stdout().lock(),
                        &ClientMessage::OpenUrl {
                            version: tmux_agent_workbench::CLIENT_PROTOCOL_VERSION,
                            request_id: action.request_id,
                            url: action.url,
                        },
                    )?;
                }
                for event in &events {
                    write_frame(
                        std::io::stdout().lock(),
                        &ClientMessage::EventDelivery {
                            version: tmux_agent_workbench::CLIENT_PROTOCOL_VERSION,
                            event_id: event.id.clone(),
                            category: event.category.name().into(),
                            title: event.title.clone(),
                            body: event.body.clone(),
                            target: event.target.clone(),
                        },
                    )?;
                }
                write_frame(
                    std::io::stdout().lock(),
                    &ClientMessage::HeartbeatAck {
                        version: tmux_agent_workbench::CLIENT_PROTOCOL_VERSION,
                        events: events.len() as u32,
                    },
                )?;
            }
            Ok(ClientMessage::FocusResult {
                focused,
                active_pane,
                ..
            }) => {
                let target = active_pane.and_then(|pane_id| current_target_for_pane(&pane_id).ok());
                client_daemon_update(
                    paths,
                    "client.focus",
                    serde_json::json!({"endpoint_id": endpoint_id, "focused": focused, "overlay_visible": false, "target": target}),
                    &token,
                    &mut diagnostics,
                );
            }
            Ok(ClientMessage::EventAccepted { event_id, .. }) => {
                client_daemon_update(
                    paths,
                    "client.accepted",
                    serde_json::json!({"endpoint_id": endpoint_id, "event_id": event_id}),
                    &token,
                    &mut diagnostics,
                );
            }
            Ok(ClientMessage::FocusTarget {
                event_id, target, ..
            }) => {
                if let Err(error) = focus_attached_client(paths, &endpoint_id, &event_id, &target) {
                    eprintln!("tmux-agent-workbench: notification focus failed: {error}");
                }
            }
            Ok(ClientMessage::ClipboardWrite {
                request_id, text, ..
            }) => {
                let result = platform_clipboard_write(&text).err();
                write_frame(
                    std::io::stdout().lock(),
                    &ClientMessage::ClipboardResult {
                        version: tmux_agent_workbench::CLIENT_PROTOCOL_VERSION,
                        request_id,
                        text: None,
                        error: result,
                    },
                )?;
            }
            Ok(ClientMessage::ClipboardRead { request_id, .. }) => {
                let (text, error) = match platform_clipboard_read() {
                    Ok(text) => (Some(text), None),
                    Err(error) => (None, Some(error)),
                };
                write_frame(
                    std::io::stdout().lock(),
                    &ClientMessage::ClipboardResult {
                        version: tmux_agent_workbench::CLIENT_PROTOCOL_VERSION,
                        request_id,
                        text,
                        error,
                    },
                )?;
            }
            Ok(ClientMessage::OpenUrlResult {
                request_id, error, ..
            }) => {
                client_daemon_update(
                    paths,
                    "client.open_url_result",
                    serde_json::json!({"endpoint_id": endpoint_id, "request_id": request_id, "error": error}),
                    &token,
                    &mut diagnostics,
                );
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

fn focus_attached_client(
    paths: &Paths,
    endpoint_id: &str,
    event_id: &str,
    target: &tmux_agent_workbench::model::TmuxTarget,
) -> Result<(), Box<dyn std::error::Error>> {
    validate_safe_name(event_id, "event id")?;
    validate_target(&target.session_id, '$')?;
    validate_target(&target.window_id, '@')?;
    validate_target(&target.pane_id, '%')?;
    let attachment = ipc_call(
        paths,
        "client.attachment",
        serde_json::json!({"endpoint_id": endpoint_id}),
    )?
    .get("attachment")
    .and_then(|value| value.as_str())
    .ok_or("client attachment is unavailable")?
    .to_owned();
    let server = ServerIdentity::discover()?;
    for args in [
        vec![
            "switch-client",
            "-c",
            attachment.as_str(),
            "-t",
            target.window_id.as_str(),
        ],
        vec!["select-pane", "-Z", "-t", target.pane_id.as_str()],
    ] {
        if !tmux_agent_workbench::command::new("tmux")
            .arg("-S")
            .arg(&server.socket_path)
            .args(args)
            .status()?
            .success()
        {
            return Err(format!("tmux notification target expired: {event_id}").into());
        }
    }
    Ok(())
}

fn click_path(paths: &Paths, event_id: &str) -> std::path::PathBuf {
    paths.runtime_dir.join("clicks").join(event_id)
}

fn termux_click_action(
    paths: &Paths,
    event_id: &str,
    am: &std::path::Path,
) -> Result<std::path::PathBuf, Box<dyn std::error::Error>> {
    validate_safe_name(event_id, "event id")?;
    let click = click_path(paths, event_id);
    fs::create_dir_all(click.parent().ok_or("click directory is unavailable")?)?;
    let directory = paths.runtime_dir.join("notification-actions");
    fs::create_dir_all(&directory)?;
    let action = directory.join(event_id);
    let executable = std::env::current_exe()?;
    let config = paths.config_file();
    let script = format!(
        "#!/system/bin/sh\nif {} client notification-enabled {} >/dev/null 2>&1; then\n  {} start --user 0 -n com.termux/.app.TermuxActivity >/dev/null 2>&1\n  : > {}\nfi\n",
        shell_quote(&executable.to_string_lossy()),
        shell_quote(&config.to_string_lossy()),
        shell_quote(&am.to_string_lossy()),
        shell_quote(&click.to_string_lossy())
    );
    fs::write(&action, script)?;
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(&action, fs::Permissions::from_mode(0o700))?;
    Ok(action)
}

fn client_status(paths: &Paths) -> Result<(), Box<dyn std::error::Error>> {
    println!("client-protocol-v2\ndevice-id: {}", device_id(paths)?);
    let termux_notification = std::env::var_os("TERMUX_VERSION").is_some()
        && ProcessCommand::new("termux-notification")
            .arg("--help")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success());
    println!(
        "notification: {}",
        if termux_notification
            || (std::env::var_os("TERMUX_VERSION").is_none()
                && (cfg!(target_os = "macos")
                    || cfg!(target_os = "linux")
                    || cfg!(target_os = "windows")))
        {
            "available"
        } else {
            "unavailable"
        }
    );
    println!(
        "clipboard: {}",
        if platform_clipboard_read().is_ok() {
            "available"
        } else {
            "unavailable"
        }
    );
    Ok(())
}

fn client_setup(paths: &Paths, platform: Option<&str>) -> Result<(), Box<dyn std::error::Error>> {
    let platform = platform.unwrap_or(std::env::consts::OS);
    match platform {
        "windows" => {
            if std::env::var_os("WSL_DISTRO_NAME").is_none() && !cfg!(target_os = "windows") {
                return Err("Windows setup must run from WSL or Windows".into());
            }
            fs::create_dir_all(&paths.cache_dir)?;
            let script = paths.cache_dir.join("setup-windows.ps1");
            fs::write(&script, include_str!("../assets/setup-windows.ps1"))?;
            let windows_path = if cfg!(target_os = "windows") {
                script.display().to_string()
            } else {
                let output = ProcessCommand::new("wslpath")
                    .args(["-w", script.to_str().ok_or("setup path is not UTF-8")?])
                    .output()?;
                if !output.status.success() {
                    return Err("could not convert setup path for Windows".into());
                }
                String::from_utf8(output.stdout)?.trim().into()
            };
            let status = ProcessCommand::new("powershell.exe")
                .args([
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File",
                    &windows_path,
                    tmux_agent_workbench::ENGINE_VERSION,
                ])
                .status()?;
            if status.success() {
                println!("Windows companion installed under %LOCALAPPDATA%\\tmux-agent-workbench");
                Ok(())
            } else {
                Err("Windows companion setup failed".into())
            }
        }
        "termux" | "android" => {
            if ProcessCommand::new("termux-notification")
                .arg("--help")
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|status| status.success())
            {
                println!("Termux:API capabilities available");
            } else {
                println!("Termux:API not found; SSH, popup, and navigation remain available");
            }
            let properties = dirs::home_dir()
                .ok_or("home directory unavailable")?
                .join(".termux/termux.properties");
            if !termux_external_apps_enabled(&properties) {
                println!(
                    "Warning: set allow-external-apps=true in {} and run termux-reload-settings for notification clicks",
                    properties.display()
                );
            }
            Ok(())
        }
        "macos" | "linux" => {
            println!("No privileged setup required for {platform}");
            Ok(())
        }
        _ => Err(format!("unsupported client setup platform: {platform}").into()),
    }
}

fn client_attach(
    paths: &Paths,
    ssh_host: Option<&str>,
    session: Option<&str>,
    target: Option<&str>,
) -> Result<(), Box<dyn std::error::Error>> {
    if let Some(value) = session {
        validate_safe_name(value, "session")?;
    }
    if let Some(value) = target {
        validate_safe_name(value, "event target")?;
    }
    if let Some(host) = ssh_host
        && let Some(route) = remote_terminal::route_for(paths, host)?
    {
        return client_attach_route(paths, &route, session);
    }
    let Some(host) = ssh_host else {
        // Local/plain-SSH attachment has no authenticated terminal identity.
        // Use server-local fallback history only when no target was requested.
        let server = ServerIdentity::discover().ok().or_else(|| {
            let result = tmux_agent_workbench::command::new("tmux")
                .args(["display-message", "-p", "#{socket_path}"])
                .stderr(Stdio::null())
                .output()
                .ok()?;
            result
                .status
                .success()
                .then(|| String::from_utf8_lossy(&result.stdout).trim().to_owned())
                .and_then(|socket| ServerIdentity::from_socket(socket.into()).ok())
        });
        let restored = if session.is_none() {
            server.as_ref().and_then(|server| {
                tmux_agent_workbench::attachment::recalled(
                    server,
                    tmux_agent_workbench::attachment::LAST,
                )
                .and_then(|target| tmux_agent_workbench::attachment::restore(server, &target))
            })
        } else {
            None
        };
        let mut command = tmux_agent_workbench::command::new("tmux");
        if let Some(server) = &server {
            command.args(server.tmux_args());
        }
        command.env_remove("TMUX").env_remove("TMUX_PANE");
        let has_session = server.is_some() || session.is_some();
        command.arg(if has_session {
            "attach-session"
        } else {
            "new-session"
        });
        if let Some(session) = session.or(restored.as_deref()) {
            command.args(["-t", session]);
        }
        return command
            .status()
            .and_then(|status| {
                if status.success() {
                    Ok(())
                } else {
                    Err(std::io::Error::other("tmux attach failed"))
                }
            })
            .map_err(Into::into);
    };
    validate_ssh_host(host)?;
    let terminal = terminal_lease::TerminalLease::acquire(paths)?;
    let mut control = attached_process::AttachedProcess::new(ProcessCommand::new("ssh")
        .args(["-o", "ClearAllForwardings=yes"])
        .arg(host)
        .arg("tmux_socket=$(tmux display-message -p '#{socket_path}') && export TMUX_AGENT_WORKBENCH_TMUX_SOCKET=\"$tmux_socket\" && exec tmux-agent-workbench client serve")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?);
    use tmux_agent_workbench::client_protocol::{ClientMessage, read_frame, write_frame};
    let id = device_id(paths)?;
    let kind = if cfg!(target_os = "macos") {
        "macos"
    } else if std::env::var_os("TERMUX_VERSION").is_some() {
        "termux"
    } else if std::env::var_os("WSL_DISTRO_NAME").is_some() {
        "wsl"
    } else {
        std::env::consts::OS
    };
    let label = std::env::var("HOSTNAME").unwrap_or_else(|_| kind.into());
    write_frame(
        control
            .child
            .stdin
            .as_mut()
            .ok_or("control stdin unavailable")?,
        &ClientMessage::Hello {
            version: tmux_agent_workbench::CLIENT_PROTOCOL_VERSION,
            device_id: id,
            terminal_id: Some(terminal.id.clone()),
            device_label: label,
            kind: kind.into(),
            capabilities: vec![
                "notification".into(),
                "sound".into(),
                "clipboard".into(),
                "focus".into(),
                "open-url".into(),
            ],
        },
    )?;
    let welcome = read_frame(
        control
            .child
            .stdout
            .as_mut()
            .ok_or("control stdout unavailable")?,
    )?;
    let ClientMessage::Welcome {
        attachment_token,
        endpoint_id,
        heartbeat_seconds,
        ..
    } = welcome
    else {
        return Err("remote rejected client hello".into());
    };
    validate_safe_name(&attachment_token, "attachment token")?;
    uuid::Uuid::parse_str(&endpoint_id).map_err(|_| "invalid endpoint id")?;
    let mut remote = format!(
        "tmux_socket=$(tmux display-message -p '#{{socket_path}}') && export TMUX_AGENT_WORKBENCH_TMUX_SOCKET=\"$tmux_socket\" && exec tmux-agent-workbench client attach-pty --bind {attachment_token}"
    );
    if let Some(session) = session {
        remote.push_str(" --session ");
        remote.push_str(session);
    }
    let mut pty = attached_process::AttachedProcess::new(
        ProcessCommand::new("ssh")
            .args(["-o", "ClearAllForwardings=yes", "-t", host, &remote])
            .spawn()?,
    );
    let mut event_targets: HashMap<String, tmux_agent_workbench::model::TmuxTarget> =
        HashMap::new();
    let notification_paths = paths.clone();
    let notifications =
        optional_notifications::Worker::new(move |event: (String, String, String, String)| {
            platform_notify(&notification_paths, &event.0, &event.1, &event.2, &event.3)
                .map_err(|error| error.to_string())
        });
    let heartbeat_interval = Duration::from_secs(u64::from(heartbeat_seconds.clamp(1, 15)));
    let mut next_heartbeat = Instant::now() + heartbeat_interval;
    let status = loop {
        if let Some(status) = pty.child.try_wait()? {
            break status;
        }
        if let Some(stdin) = control.child.stdin.as_mut() {
            for (event_id, target) in &event_targets {
                if fs::remove_file(click_path(paths, &format!("{endpoint_id}.{event_id}"))).is_ok()
                    && Config::load(&paths.config_file())
                        .is_ok_and(|config| config.notifications.enabled)
                {
                    write_frame(
                        &mut *stdin,
                        &ClientMessage::FocusTarget {
                            version: tmux_agent_workbench::CLIENT_PROTOCOL_VERSION,
                            event_id: event_id.clone(),
                            target: target.clone(),
                        },
                    )?;
                }
            }
        }
        if Instant::now() < next_heartbeat {
            tmux_agent_workbench::compat::sleep(Duration::from_millis(100));
            continue;
        }
        next_heartbeat = Instant::now() + heartbeat_interval;
        if let Some(stdin) = control.child.stdin.as_mut() {
            write_frame(
                &mut *stdin,
                &ClientMessage::Heartbeat {
                    version: tmux_agent_workbench::CLIENT_PROTOCOL_VERSION,
                    activity_unix_ms: now_ms(),
                },
            )?;
            loop {
                match read_frame(
                    control
                        .child
                        .stdout
                        .as_mut()
                        .ok_or("control stdout unavailable")?,
                )? {
                    ClientMessage::EventDelivery {
                        event_id,
                        category,
                        title,
                        body,
                        target,
                        ..
                    } => {
                        event_targets.insert(event_id.clone(), target);
                        notifications.submit((
                            format!("{endpoint_id}.{event_id}"),
                            category,
                            title,
                            body,
                        ));
                        let _ = write_frame(
                            &mut *stdin,
                            &ClientMessage::EventAccepted {
                                version: tmux_agent_workbench::CLIENT_PROTOCOL_VERSION,
                                event_id,
                            },
                        );
                    }
                    ClientMessage::HeartbeatAck { .. } => break,
                    ClientMessage::OpenUrl {
                        request_id, url, ..
                    } => {
                        let error = platform_open_url(&url).err();
                        write_frame(
                            &mut *stdin,
                            &ClientMessage::OpenUrlResult {
                                version: tmux_agent_workbench::CLIENT_PROTOCOL_VERSION,
                                request_id,
                                error,
                            },
                        )?;
                    }
                    _ => {}
                }
            }
        }
    };
    if let Some(stdin) = control.child.stdin.as_mut() {
        let _ = write_frame(
            stdin,
            &ClientMessage::Goodbye {
                version: tmux_agent_workbench::CLIENT_PROTOCOL_VERSION,
            },
        );
    }
    // The control peer may not close after Goodbye; bounded cleanup also runs
    // on every error return above.
    drop(control);
    if status.success() {
        Ok(())
    } else {
        Err("remote tmux attach failed".into())
    }
}

fn client_attach_route(
    paths: &Paths,
    route: &remote_terminal::Route,
    session: Option<&str>,
) -> Result<(), Box<dyn std::error::Error>> {
    let _terminal = terminal_lease::TerminalLease::acquire(paths)?;
    let remote = route_attach_command(route, session)?;
    let mut pty = attached_process::AttachedProcess::new(
        ProcessCommand::new("ssh")
            .args(["-o", "ClearAllForwardings=yes", "-t", &route.via, &remote])
            .spawn()?,
    );
    let status = pty.child.wait()?;
    if status.success() {
        Ok(())
    } else {
        Err("reverse terminal attach failed".into())
    }
}

fn route_attach_command(
    route: &remote_terminal::Route,
    session: Option<&str>,
) -> Result<String, Box<dyn std::error::Error>> {
    validate_ssh_host(&route.via)?;
    validate_safe_name(&route.target, "remote target")?;
    if let Some(session) = session {
        validate_safe_name(session, "session")?;
    }
    let mut remote = String::new();
    if let Some(remote_core) = &route.remote_core {
        if !std::path::Path::new(remote_core).is_absolute() || remote_core.contains('\0') {
            return Err("remote core path must be an absolute path on the route host".into());
        }
        remote.push_str("exec ");
        remote.push_str(&posix_shell_quote(remote_core));
    } else {
        remote.push_str("exec tmux-agent-workbench");
    }
    remote.push_str(&format!(
        " client stream attach {}",
        posix_shell_quote(&route.target)
    ));
    if let Some(session) = session {
        remote.push_str(" --session ");
        remote.push_str(&posix_shell_quote(session));
    }
    Ok(remote)
}

fn posix_shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn client_attach_pty(
    paths: &Paths,
    token: &str,
    session: Option<&str>,
) -> Result<(), Box<dyn std::error::Error>> {
    uuid::Uuid::parse_str(token).map_err(|_| "invalid attachment token")?;
    if let Some(value) = session {
        validate_safe_name(value, "session")?;
    }
    ensure_daemon_quiet(paths)?;
    let tty = std::env::var("SSH_TTY")
        .or_else(|_| std::env::var("TTY"))
        .unwrap_or_else(|_| "unknown".into());
    let bind_params = serde_json::json!({"token": token, "attachment": tty});
    let binding = match ipc_call(paths, "client.bind", bind_params.clone()) {
        Err(error) if daemon_remote_error(&*error, "unknown attachment token") => {
            ipc_call(paths, "client.recover", serde_json::json!({"token": token}))?;
            ipc_call(paths, "client.bind", bind_params)?
        }
        result => result?,
    };
    // Resolve the tmux server explicitly. In a test or helper process the
    // inherited TMUX value may describe an attached client, while the
    // Workbench socket option is the authoritative server identity. Letting
    // `tmux attach-session` infer its target can switch or detach the current
    // PTY, which makes the next popup observe a vanished client.
    let server = ServerIdentity::discover()?;
    let endpoint_id = binding
        .get("endpoint_id")
        .and_then(|value| value.as_str())
        .ok_or("daemon returned no endpoint id")?;
    // The lock is held for exactly the lifetime of the remote PTY process.
    // Without it, recovery cannot safely associate a reused tty with a client.
    let _binding_lease = match tmux_agent_workbench::client_lease::binding(
        paths,
        &server.key,
        token,
        endpoint_id,
        &tty,
    ) {
        Ok(lease) => Some(lease),
        Err(error) => {
            ClientDiagnostics::default().record(paths, "client.binding", &error.to_string());
            None
        }
    };
    let mut command = tmux_agent_workbench::command::new("tmux");
    command.args(server.tmux_args());
    // `attach-pty` may be invoked from a helper launched inside another tmux
    // client. Clear the inherited client context so tmux creates an actual
    // client on this PTY instead of treating `attach-session` as a
    // switch-client operation on the parent client.
    command.env_remove("TMUX").env_remove("TMUX_PANE");
    let restored = if session.is_none() {
        binding
            .get("resume_target")
            .filter(|value| !value.is_null())
            .and_then(|value| serde_json::from_value(value.clone()).ok())
            .and_then(|target| tmux_agent_workbench::attachment::restore(&server, &target))
    } else {
        None
    };
    command.arg("attach-session");
    if let Some(session) = session.or(restored.as_deref()) {
        command.args(["-t", session]);
    }
    let status = command.status()?;
    if status.success() {
        Ok(())
    } else {
        Err("tmux attach failed".into())
    }
}

fn current_target_for_pane(
    pane_id: &str,
) -> Result<tmux_agent_workbench::model::TmuxTarget, Box<dyn std::error::Error>> {
    validate_target(pane_id, '%')?;
    let server = ServerIdentity::discover()?;
    tmux_agent_workbench::attachment::pane_target(&server, pane_id)
        .ok_or_else(|| "pane is not live".into())
}

fn device_id(paths: &Paths) -> Result<String, Box<dyn std::error::Error>> {
    let data_root = std::env::var_os("XDG_DATA_HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".local/share")))
        .ok_or("home directory unavailable")?;
    let directory = data_root.join("tmux-agent-workbench/client");
    let _ = paths;
    load_or_create_device_id(&directory)
}

fn load_or_create_device_id(
    directory: &std::path::Path,
) -> Result<String, Box<dyn std::error::Error>> {
    fs::create_dir_all(directory)?;
    let lock_path = directory.join(".device-id.lock");
    let lock = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .mode(0o600)
        .open(lock_path)?;
    lock.lock_exclusive()?;
    let path = directory.join("device-id");
    let result = (|| -> Result<String, Box<dyn std::error::Error>> {
        if !path.exists() {
            let value = uuid::Uuid::new_v4().to_string();
            let temporary = directory.join(format!(".device-id-{value}"));
            let create = (|| -> std::io::Result<()> {
                let mut file = OpenOptions::new()
                    .create_new(true)
                    .write(true)
                    .mode(0o600)
                    .open(&temporary)?;
                use std::io::Write;
                writeln!(file, "{value}")?;
                // Publish a complete identity atomically. Concurrent first connects
                // all read the winner; none observes a partially written UUID.
                match fs::hard_link(&temporary, &path) {
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
                    Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
                        fs::rename(&temporary, &path)
                    }
                    result => result,
                }
            })();
            let _ = fs::remove_file(temporary);
            create?;
        }
        let value = fs::read_to_string(path)?;
        uuid::Uuid::parse_str(value.trim()).map_err(|_| "invalid stored device id")?;
        Ok(value.trim().into())
    })();
    FileExt::unlock(&lock)?;
    result
}

fn validate_safe_name(value: &str, label: &str) -> Result<(), Box<dyn std::error::Error>> {
    if value.is_empty()
        || !value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b':' | b'@' | b'%')
        })
    {
        return Err(format!("invalid {label}").into());
    }
    Ok(())
}

fn validate_ssh_host(host: &str) -> Result<(), Box<dyn std::error::Error>> {
    if host.starts_with('-') {
        return Err("SSH host must not begin with '-'".into());
    }
    validate_safe_name(host, "SSH host")
}

fn platform_open_url(url: &str) -> Result<(), String> {
    tmux_agent_workbench::client_actions::validate_url(url)?;
    let mut command = if std::env::var_os("TERMUX_VERSION").is_some() {
        let mut command = ProcessCommand::new("termux-open-url");
        command.arg(url);
        command
    } else if std::env::var_os("WSL_DISTRO_NAME").is_some() {
        let mut command = ProcessCommand::new("powershell.exe");
        command
            .args(["-NoProfile", "-NonInteractive", "-Command"])
            .arg(format!(
                "Start-Process -FilePath '{}'",
                url.replace('\'', "''")
            ));
        command
    } else if cfg!(target_os = "macos") {
        let mut command = ProcessCommand::new("open");
        command.arg(url);
        command
    } else {
        let mut command = ProcessCommand::new("xdg-open");
        command.arg(url);
        command
    };
    let status = optional_notifications::run(&mut command, Duration::from_secs(3))
        .map_err(|error| format!("local URL opener failed: {error}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("local URL opener exited with {status}"))
    }
}

fn client_open_url(
    paths: &Paths,
    client: &str,
    url: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    tmux_agent_workbench::client_actions::validate_url(url)?;
    let server = ServerIdentity::discover()?;
    let attachment = tmux_agent_workbench::tmux::Tmux::new(server)
        .client_format(client, "#{client_tty}")?
        .filter(|s| !s.is_empty())
        .ok_or("the invoking tmux client is not attached")?;
    let queued = ipc_call(
        paths,
        "client.open_url",
        serde_json::json!({"attachment": attachment, "url": url}),
    )?;
    let id = queued
        .get("request_id")
        .and_then(|v| v.as_str())
        .ok_or("missing URL request id")?;
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let result = ipc_call(
            paths,
            "client.open_url_status",
            serde_json::json!({"attachment": attachment, "request_id": id}),
        )?;
        if result.get("completed").and_then(|v| v.as_bool()) == Some(true) {
            if let Some(error) = result.get("error").and_then(|v| v.as_str()) {
                return Err(error.to_owned().into());
            }
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err("client URL opening timed out; no automatic retry was sent".into());
        }
        tmux_agent_workbench::compat::sleep(Duration::from_millis(50));
    }
}

fn platform_clipboard_write(text: &str) -> Result<(), String> {
    tmux_agent_workbench::client_protocol::validate_clipboard(text)?;
    let (program, args): (&str, &[&str]) = if std::env::var_os("TERMUX_VERSION").is_some() {
        ("termux-clipboard-set", &[])
    } else if cfg!(target_os = "macos") {
        ("pbcopy", &[])
    } else if std::env::var_os("WSL_DISTRO_NAME").is_some() {
        ("clip.exe", &[])
    } else {
        ("xclip", &["-selection", "clipboard"])
    };
    let mut child = ProcessCommand::new(program)
        .args(args)
        .stdin(Stdio::piped())
        .spawn()
        .map_err(|error| error.to_string())?;
    use std::io::Write;
    child
        .stdin
        .as_mut()
        .ok_or("clipboard stdin unavailable")?
        .write_all(text.as_bytes())
        .map_err(|error| error.to_string())?;
    if child.wait().map_err(|error| error.to_string())?.success() {
        Ok(())
    } else {
        Err("clipboard helper failed".into())
    }
}

fn platform_clipboard_read() -> Result<String, String> {
    let (program, args): (&str, &[&str]) = if std::env::var_os("TERMUX_VERSION").is_some() {
        ("termux-clipboard-get", &[])
    } else if cfg!(target_os = "macos") {
        ("pbpaste", &[])
    } else if std::env::var_os("WSL_DISTRO_NAME").is_some() {
        (
            "powershell.exe",
            &["-NoProfile", "-Command", "Get-Clipboard -Raw"],
        )
    } else {
        ("xclip", &["-selection", "clipboard", "-o"])
    };
    let output = ProcessCommand::new(program)
        .args(args)
        .output()
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err("clipboard helper failed".into());
    }
    let text = String::from_utf8(output.stdout).map_err(|_| "clipboard is not UTF-8")?;
    tmux_agent_workbench::client_protocol::validate_clipboard(&text)?;
    Ok(text)
}

fn platform_notify(
    paths: &Paths,
    event_id: &str,
    category: &str,
    title: &str,
    body: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    // Read on the output worker so an already-attached client can mute an
    // older host without disconnecting or delaying its heartbeat.
    if !Config::load(&paths.config_file())?.notifications.enabled {
        return Ok(());
    }
    validate_safe_name(event_id, "event id")?;
    let mut command = if std::env::var_os("TERMUX_VERSION").is_some() {
        let am = command_path("am").ok_or("Android activity manager is unavailable")?;
        let action = termux_click_action(paths, event_id, &am)?;
        {
            let mut command = ProcessCommand::new("termux-notification");
            command.args([
                "--id",
                event_id,
                "--title",
                title,
                "--content",
                body,
                "--action",
                &action.to_string_lossy(),
            ]);
            command
        }
    } else if std::env::var_os("WSL_DISTRO_NAME").is_some() {
        {
            let mut command = ProcessCommand::new("wb-client.exe");
            command.args(["notify", event_id, title, body]);
            command
        }
    } else if cfg!(target_os = "macos") {
        let script = "on run argv\n display notification (item 3 of argv) with title (item 2 of argv)\nend run";
        {
            let mut command = ProcessCommand::new("osascript");
            command.args(["-e", script, event_id, title, body]);
            command
        }
    } else {
        let _ = paths;
        {
            let mut command = ProcessCommand::new("notify-send");
            command.args(["--app-name", "Workbench", title, body]);
            command
        }
    };
    let status = optional_notifications::run(&mut command, Duration::from_secs(2))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("notification delivery failed for {category}").into())
    }
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

fn command_path(name: &str) -> Option<std::path::PathBuf> {
    std::env::var_os("PATH").and_then(|paths| {
        std::env::split_paths(&paths)
            .map(|directory| directory.join(name))
            .find(|path| path.is_file())
    })
}

fn termux_external_apps_enabled(path: &std::path::Path) -> bool {
    fs::read_to_string(path).is_ok_and(|contents| {
        contents.lines().any(|line| {
            let line = line.trim();
            let Some((key, value)) = line.split_once('=') else {
                return false;
            };
            key.trim() == "allow-external-apps" && value.trim() == "true"
        })
    })
}

fn trae_writer_lock_held(path: &std::path::Path, device: u64, inode: u64) -> bool {
    use std::os::unix::fs::MetadataExt;

    let Ok(file) = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    else {
        return false;
    };
    let Ok(metadata) = file.metadata() else {
        return false;
    };
    if !metadata.is_file()
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.dev() != device
        || metadata.ino() != inode
    {
        return false;
    }
    // A shared lock is denied only while another open holds an exclusive lock.
    FileExt::try_lock_shared(&file)
        .is_err_and(|error| error.kind() == std::io::ErrorKind::WouldBlock)
}

fn run(cli: Cli) -> Result<(), Box<dyn std::error::Error>> {
    if let Command::FormatAgentHandoff { title, context } = &cli.command {
        use std::io::Read;
        let instruction = fs::read_to_string(context)?;
        let mut body = String::new();
        std::io::stdin().read_to_string(&mut body)?;
        print!(
            "{}",
            tmux_agent_workbench::format_agent_handoff(title.clone(), instruction, body)?
        );
        return Ok(());
    }
    // Status sampling must not create or inspect workbench state directories.
    if matches!(&cli.command, Command::HostCpuCounters) {
        let (total, idle) = tmux_agent_workbench::host_metrics::cpu_counters()?;
        println!("{total} {idle}");
        return Ok(());
    }
    if matches!(&cli.command, Command::WebTraeProfiles) {
        use std::io::Read;
        let mut input = Vec::new();
        std::io::stdin().take(65_537).read_to_end(&mut input)?;
        if input.len() > 65_536 {
            return Err("Trae process profile request is too large".into());
        }
        let identities: Vec<tmux_agent_workbench::model::ProcessFingerprint> =
            serde_json::from_slice(&input)?;
        let profiles = tmux_agent_workbench::process::live_trae_profiles(&identities);
        println!("{}", serde_json::to_string(&profiles)?);
        return Ok(());
    }
    if let Command::WebTraeWriterLock {
        path,
        device,
        inode,
    } = &cli.command
    {
        println!("{}", trae_writer_lock_held(path, *device, *inode));
        return Ok(());
    }
    let paths = if matches!(
        &cli.command,
        Command::Snapshot { observe: true, .. }
            | Command::CloseTarget { observe: true, .. }
            | Command::CloseGroup { observe: true, .. }
            | Command::KanbanPopup { .. }
            | Command::WebKanban { .. }
            | Command::WebTasks
            | Command::WebDirectionAssignments
    ) {
        Paths::discover_read_only()?
    } else {
        Paths::discover()?
    };
    match cli.command {
        Command::HostCpuCounters
        | Command::WebTraeProfiles
        | Command::WebTraeWriterLock { .. }
        | Command::FormatAgentHandoff { .. } => {
            unreachable!()
        }
        Command::AutoSplit { command } => match command {
            AutoSplitCommand::Status => println!(
                "{}",
                serde_json::to_string_pretty(&tmux_agent_workbench::auto_split::status(&paths)?)?
            ),
            AutoSplitCommand::Dispatch { ticket } => {
                tmux_agent_workbench::auto_split::dispatch(&paths, &ticket)?;
            }
            AutoSplitCommand::Finish { ticket, result } => {
                tmux_agent_workbench::auto_split::finish(&paths, &ticket, &result)?;
                println!("{{\"status\":\"recorded\"}}");
            }
            AutoSplitCommand::Retry { ticket } => {
                tmux_agent_workbench::auto_split::retry(&paths, &ticket)?;
                println!("{{\"status\":\"retry_ready\"}}");
            }
        },
        Command::NormalizeResurrectLayout { path } => {
            let input = std::fs::read_to_string(path)?;
            print!(
                "{}",
                tmux_agent_workbench::resurrect::normalize_snapshot(&input)?
            );
        }

        Command::Client { command } => match command {
            ClientCommand::OpenUrl { client, url } => client_open_url(&paths, &client, &url)?,
            ClientCommand::Remember {
                attachment,
                pane,
                session,
            } => {
                ensure_daemon_quiet(&paths)?;
                ipc_call(
                    &paths,
                    "client.remember",
                    serde_json::json!({"attachment": attachment, "pane": pane, "session": session}),
                )?;
            }
            ClientCommand::Refresh { client } => {
                tmux_agent_workbench::attachment::refresh(&ServerIdentity::discover()?, &client);
            }
            ClientCommand::Serve => client_serve(&paths)?,
            ClientCommand::Status => client_status(&paths)?,
            ClientCommand::NotificationEnabled { config_file } => {
                if !Config::load(&config_file)?.notifications.enabled {
                    return Err("native desktop notifications are disabled".into());
                }
            }
            ClientCommand::Setup { platform } => client_setup(&paths, platform.as_deref())?,
            ClientCommand::Attach {
                ssh_host,
                session,
                target,
            } => client_attach(
                &paths,
                ssh_host.as_deref(),
                session.as_deref(),
                target.as_deref(),
            )?,
            ClientCommand::Stream { command } => match command {
                StreamCommand::Serve => remote_terminal::serve(&paths)?,
                StreamCommand::ServerConfigure {
                    bind,
                    certificate,
                    private_key,
                } => remote_terminal::configure_server(&paths, &bind, &certificate, &private_key)?,
                StreamCommand::TargetAdd {
                    target,
                    endpoint,
                    server_name,
                    ca_certificate,
                    token_file,
                    machine_fabric_executor,
                    ssh_host,
                    forward_to,
                } => remote_terminal::add_target(
                    &paths,
                    &target,
                    &endpoint,
                    &server_name,
                    &ca_certificate,
                    token_file.as_deref(),
                    machine_fabric_executor.as_deref(),
                    ssh_host.as_deref(),
                    forward_to.as_deref(),
                )?,
                StreamCommand::Pair { target } => remote_terminal::pair_target(&paths, &target)?,
                StreamCommand::Agent { target, session } => {
                    remote_terminal::agent(&paths, &target, session.as_deref())?
                }
                StreamCommand::AgentSession {
                    target,
                    attachment,
                    session,
                } => remote_terminal::agent_session(
                    &paths,
                    &target,
                    &attachment,
                    session.as_deref(),
                )?,
                StreamCommand::TunnelStop { target } => {
                    remote_terminal::stop_tunnel(&paths, &target)?
                }
                StreamCommand::Attach { target, session } => {
                    remote_terminal::attach(&paths, &target, session.as_deref())?
                }
            },
            ClientCommand::Route { command } => match command {
                RouteCommand::Add {
                    alias,
                    via,
                    target,
                    remote_core,
                } => remote_terminal::add_route(
                    &paths,
                    &alias,
                    &via,
                    &target,
                    remote_core.as_deref(),
                )?,
                RouteCommand::Remove { alias } => remote_terminal::remove_route(&paths, &alias)?,
                RouteCommand::List => remote_terminal::list_routes(&paths)?,
            },
            ClientCommand::AttachPty { bind, session } => {
                client_attach_pty(&paths, &bind, session.as_deref())?
            }
        },
        Command::Status { format } => {
            let home = dirs::home_dir().ok_or("home directory unavailable")?;
            let registry = tmux_agent_workbench::workspace::Registry::new(paths.workspaces_dir());
            let workspace_root = std::env::var_os("WORKBENCH_WORKSPACE_ROOT")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join("Workspace"));
            let workspaces = registry.lazy_migrate(&workspace_root, now_ms())?;
            let capabilities = [
                "client-protocol-v2",
                "status-fragments-v1",
                "responsive-popup-v1",
                "workspace-registry-v1",
            ];
            if format == "json" {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "version": tmux_agent_workbench::ENGINE_VERSION,
                        "snapshot_schema": 1,
                        "client_protocol": 1,
                        "capabilities": capabilities,
                        "workspaces": workspaces,
                    }))?
                );
            } else if format == "text" {
                println!(
                    "Workbench {} · {} workspaces",
                    tmux_agent_workbench::ENGINE_VERSION,
                    workspaces.len()
                );
                for workspace in workspaces {
                    println!(
                        "{}\t{}\t{}",
                        workspace.id,
                        workspace.name,
                        workspace.root.display()
                    );
                }
            } else {
                return Err("--format must be text or json".into());
            }
        }
        Command::Hooks { command } => {
            let (action, target) = match command {
                HooksCommand::Install { target } => ("install", target),
                HooksCommand::Check { target } => ("check", target),
                HooksCommand::Remove { target } => ("remove", target),
            };
            tmux_agent_workbench::hooks::manage(action, &target)?;
        }
        Command::Rules { command } => {
            use tmux_agent_workbench::direction::rules;
            let output = match command {
                RulesCommand::Version => rules::version(&paths)?,
                RulesCommand::Status { approved } => {
                    rules::synchronize(&paths, &ServerIdentity::discover()?, approved, 0, true)?
                }
                RulesCommand::Sync {
                    approved,
                    dry_run,
                    limit,
                } => rules::synchronize(
                    &paths,
                    &ServerIdentity::discover()?,
                    approved,
                    limit,
                    dry_run,
                )?,
                RulesCommand::Read => {
                    println!("{}", rules::read(&paths, &ServerIdentity::discover()?)?);
                    return Ok(());
                }
                RulesCommand::Nodes { gateway_port } => {
                    rules::observe_nodes(&paths, &ServerIdentity::discover()?, gateway_port)?
                }
                RulesCommand::Ack { version, receipt } => {
                    rules::acknowledge(&paths, &ServerIdentity::discover()?, &version, receipt)?
                }
                RulesCommand::Peer { command } => match command {
                    RulesPeerCommand::Apply => {
                        rules::apply_publication(&paths, std::io::stdin().lock())?
                    }
                    RulesPeerCommand::Status => {
                        rules::peer_status(&paths, ServerIdentity::discover().ok().as_ref())?
                    }
                    RulesPeerCommand::Sync { version } => rules::peer_sync(
                        &paths,
                        ServerIdentity::discover().ok().as_ref(),
                        &version,
                    )?,
                },
            };
            println!("{output}");
        }
        Command::Hook {
            command: HookCommand::Ingest { agent, event },
        } => {
            let agent = parse_agent_kind(&agent)?;
            let input = tmux_agent_workbench::hooks::read_stdin()?;
            let output = if matches!(
                agent,
                tmux_agent_workbench::model::AgentKind::Codex
                    | tmux_agent_workbench::model::AgentKind::Trae
                    | tmux_agent_workbench::model::AgentKind::Opencode
            ) {
                // Shared backends can outlive their launching pane. Their
                // inherited TMUX_PANE is not evidence of an event's owner.
                tmux_agent_workbench::hooks::ingest_detached(&paths, agent, &event, &input)?
            } else {
                match ServerIdentity::discover() {
                    Ok(server) => {
                        tmux_agent_workbench::hooks::ingest(&paths, &server, agent, &event, &input)?
                    }
                    // Global hooks also run in ordinary terminals and desktop apps.
                    Err(tmux_agent_workbench::server::ServerError::NotInTmux) => {
                        serde_json::json!({})
                    }
                    Err(error) => return Err(error.into()),
                }
            };
            println!("{}", output);
        }
        Command::Title { command } => {
            let (pane, session_id, title, session) = match &command {
                TitleCommand::Set {
                    title,
                    session,
                    pane,
                    session_id,
                } => (pane, session_id, title.as_deref(), session.as_deref()),
                TitleCommand::Status { pane, session_id } => (pane, session_id, None, None),
            };
            let result = tmux_agent_workbench::task_title::for_caller(
                &paths,
                pane.as_deref(),
                session_id.as_deref(),
                title,
                session,
            )?;
            println!("{}", result);
        }
        Command::Config {
            command: ConfigCommand::Check,
        } => {
            Config::load(&paths.config_file())?;
            ManifestSet::load(&paths.manifests_dir())?;
            println!("configuration valid: {}", paths.config_file().display());
        }
        Command::ResurrectSession { tool, identity } => {
            use std::os::unix::process::CommandExt;
            let argv = tmux_agent_workbench::status_menu::LaunchSettings::resurrect_session(
                &paths, &tool, &identity,
            )?;
            return Err(std::process::Command::new(&argv[0])
                .args(&argv[1..])
                .exec()
                .into());
        }
        Command::Snapshot {
            json,
            observe,
            sidebar,
            hide_state,
        } => {
            let mut value = if observe {
                let server = ServerIdentity::discover()?;
                let config = Config::load(&paths.config_file())?;
                let manifests = ManifestSet::load(&paths.manifests_dir())?;
                serde_json::to_value(tmux_agent_workbench::detection::Detector::observe_snapshot(
                    server,
                    &config,
                    &manifests,
                    now_ms(),
                )?)?
            } else {
                let data = if sidebar {
                    serde_json::json!({"include_surface": true, "refresh_surface": true})
                } else {
                    serde_json::Value::Null
                };
                ipc_call(&paths, "snapshot.get", data)?
            };
            if sidebar {
                tmux_agent_workbench::sidebar::add_web_view(
                    &paths,
                    &ServerIdentity::discover()?,
                    &mut value,
                    &hide_state,
                )?;
            }
            if json {
                tmux_agent_workbench::direction::annotate_agent_threads(&paths, &mut value);
                println!("{}", serde_json::to_string_pretty(&value)?);
            } else {
                let snapshot: tmux_agent_workbench::model::Snapshot =
                    serde_json::from_value(value)?;
                println!(
                    "{} agents, generation {}",
                    snapshot.agents.len(),
                    snapshot.generation
                );
            }
        }
        Command::SidebarSort { sort } => {
            tmux_agent_workbench::sidebar::persist_agent_sort(&paths, sort)?;
        }
        Command::SidebarPinOrder { command } => {
            use tmux_agent_workbench::sidebar_pin_order;
            let server = ServerIdentity::discover()?;
            match command {
                SidebarPinOrderCommand::Seed { order } => {
                    let stored = sidebar_pin_order::seed(&paths, &server, &order)?;
                    println!("{}", serde_json::to_string(&stored)?);
                }
                SidebarPinOrderCommand::Move {
                    active,
                    source,
                    target,
                    before,
                } => {
                    sidebar_pin_order::move_pin(
                        &paths, &server, &active, &source, &target, before,
                    )?;
                }
            }
        }
        Command::Kanban { command } => {
            println!("{}", tmux_agent_workbench::kanban::run(&paths, command)?);
        }
        Command::KanbanPopup {
            pane,
            client,
            task,
            language,
        } => tmux_agent_workbench::kanban::open_popup(
            &paths,
            pane.as_deref().zip(client.as_deref()),
            task,
            language.as_deref(),
        )?,
        Command::WebKanban {
            id,
            state,
            before,
            node,
        } => {
            println!(
                "{}",
                tmux_agent_workbench::kanban::read_operator_compatible(
                    &paths,
                    id,
                    state,
                    before,
                    node,
                    std::env::var("TMUX_AGENT_WORKBENCH_KANBAN_SCHEMA").as_deref() == Ok("2")
                )?
            );
        }
        Command::WebKanbanBridgeInfo => {
            println!("{}", tmux_agent_workbench::kanban::bridge_info(&paths));
        }
        Command::WebKanbanCall => {
            use std::io::Read;
            let mut input = String::new();
            std::io::stdin().take(65_537).read_to_string(&mut input)?;
            if input.len() > 65_536 {
                return Err("shared Tasks request is too large".into());
            }
            println!(
                "{}",
                tmux_agent_workbench::kanban::run_bridge(&paths, &input)?
            );
        }
        Command::WebDirectionAssignments => {
            println!(
                "{}",
                tmux_agent_workbench::kanban::direction_assignments(&paths)?
            );
        }
        Command::WebTasks => {
            let (sort, tasks) = tmux_agent_workbench::kanban::task_summaries_compatible(
                &paths,
                std::env::var("TMUX_AGENT_WORKBENCH_KANBAN_SCHEMA").as_deref() == Ok("2"),
            )?;
            println!("{}", serde_json::json!({ "tasks": tasks, "sort": sort }));
        }
        Command::WebTaskCreate {
            title,
            description,
            request_id,
        } => {
            println!(
                "{}",
                tmux_agent_workbench::kanban::create_operator_task(
                    &paths,
                    &title,
                    &description,
                    request_id
                )?
            );
        }
        Command::WebTaskSort { sort } => {
            tmux_agent_workbench::kanban::set_task_sort(&paths, sort)?;
            println!("{}", serde_json::json!({ "sort": sort }));
        }
        Command::WebTaskPin { id, pinned } => {
            tmux_agent_workbench::kanban::set_task_pin(&paths, id, pinned)?;
            println!("{}", serde_json::json!({ "pinned": pinned }));
        }
        Command::WebTaskPinMove {
            source,
            target,
            before,
        } => {
            tmux_agent_workbench::kanban::move_task_pin(&paths, source, target, before)?;
            println!("{{}}");
        }
        Command::WebTaskDelete { id } => {
            tmux_agent_workbench::kanban::delete_operator_task(&paths, id)?;
            println!("{{}}");
        }
        Command::Direction { command } => {
            use tmux_agent_workbench::direction;
            let server = ServerIdentity::discover()?;
            let resolve = |session: Option<String>| {
                session.map_or_else(|| direction::calling_session(&server), Ok)
            };
            let result = match command {
                DirectionCommand::ExecutorDefaults { command } => serde_json::to_value(
                    direction::executor_defaults::run(&paths, &server, command)?,
                )?,
                DirectionCommand::WebExecutorDefaults {
                    direction,
                    owner,
                    update,
                } => {
                    let update = update.as_deref().map(serde_json::from_str).transpose()?;
                    serde_json::to_value(direction::executor_defaults::web(
                        &paths, &server, direction, owner, update,
                    )?)?
                }
                DirectionCommand::WebExecutorSelection {
                    direction,
                    role,
                    tier,
                    scene,
                    defaults,
                } => direction::executor_defaults::preview(
                    &paths,
                    direction,
                    role,
                    tier,
                    scene.as_deref(),
                    &serde_json::from_str(&defaults)?,
                )?,
                DirectionCommand::MoveToFolder {
                    pane,
                    key,
                    agent,
                    source,
                    folder,
                } => {
                    let destination = direction::move_to_folder(
                        &paths, &server, &pane, &key, &agent, &source, &folder,
                    )?;
                    serde_json::json!({"pane":pane,"session":destination})
                }
                DirectionCommand::Create {
                    name,
                    folder,
                    goal_stdin,
                    cli,
                    profile,
                    owner_defaults_revision,
                } => {
                    let saved_profile = profile.as_deref().map(serde_json::from_str).transpose()?;
                    let explicit_cli = cli
                        .map(tmux_agent_workbench::status_menu::LaunchSettings::new_direction_cli);
                    let goal = if goal_stdin {
                        use std::io::Read;
                        let mut text = String::new();
                        std::io::stdin().take(65537).read_to_string(&mut text)?;
                        let text = text.trim();
                        if text.is_empty()
                            || text.encode_utf16().count() > 16384
                            || text.contains('\0')
                        {
                            return Err("invalid Agent goal".into());
                        }
                        Some(text.to_owned())
                    } else {
                        None
                    };
                    let created = direction::create(
                        &paths,
                        &server,
                        &name,
                        saved_profile.as_ref().or(explicit_cli.as_ref()),
                        owner_defaults_revision,
                        goal.as_deref(),
                        folder.as_deref(),
                    )?;
                    if let Some(profile) = saved_profile {
                        profile.remember_direction_launch(&paths, false);
                    }
                    serde_json::to_value(created)?
                }
                DirectionCommand::Ensure { session } => {
                    serde_json::json!({ "pane": direction::ensure(&paths, &server, &resolve(session)?)? })
                }
                DirectionCommand::Status { session } => {
                    let session =
                        session.map_or_else(|| direction::status_session(&paths, &server), Ok)?;
                    direction::catalog(&paths, &server, &session)?
                }
                DirectionCommand::Identity => {
                    serde_json::to_value(direction::identity(&paths, &server)?)?
                }
                DirectionCommand::TaskContext { task } => {
                    direction::task_context(&paths, &server, task)?
                }
                DirectionCommand::Recommend { title, message } => {
                    direction::recommend_executor(&paths, title.as_deref(), &message)?
                }
                DirectionCommand::Complete { pane } => {
                    let pane = direction::complete(&paths, &server, pane.as_deref())?;
                    serde_json::json!({ "pane": pane, "completed": true })
                }
                DirectionCommand::Spawn {
                    session,
                    owner,
                    name,
                    message,
                    dispatch_tier,
                    dispatch_reason,
                    request_id,
                    profile,
                    scene,
                } => {
                    let profile = profile.as_deref().map(serde_json::from_str).transpose()?;
                    let pane = direction::spawn(
                        &paths,
                        &server,
                        session.as_deref(),
                        owner,
                        name.as_deref(),
                        message.as_deref(),
                        dispatch_tier,
                        dispatch_reason.as_deref(),
                        profile.as_ref(),
                        request_id,
                        scene.as_deref(),
                    )?;
                    serde_json::json!({ "launchReceipt": direction::launch_receipt(&server, &pane), "pane": pane, "launchState": "starting" })
                }
                DirectionCommand::FinishLaunch { pane } => {
                    direction::finish_launch(&paths, &server, &pane)?;
                    serde_json::json!({ "launchReceipt": direction::launch_receipt(&server, &pane), "pane": pane, "launchState": "starting" })
                }
                DirectionCommand::LegacyLaunchWorker { pane, token } => {
                    direction::legacy_launch_worker(&paths, &server, &pane, token)?;
                    serde_json::json!({})
                }
                DirectionCommand::AddExecutor {
                    session,
                    direction: expected,
                    name,
                    profile,
                    request_id,
                    scene,
                } => {
                    let profile = profile.as_deref().map(serde_json::from_str).transpose()?;
                    let pane = direction::add_executor(
                        &paths,
                        &server,
                        &session,
                        &expected,
                        &name,
                        profile.as_ref(),
                        request_id,
                        scene.as_deref(),
                    )?;
                    serde_json::json!({ "launchReceipt": direction::launch_receipt(&server, &pane), "pane": pane, "launchState": "starting" })
                }
                DirectionCommand::AddSubdirection {
                    session,
                    direction: expected,
                    name,
                    message,
                    profile,
                    request_id,
                    dispatch_tier,
                    dispatch_reason,
                    scene,
                } => {
                    let profile = profile.as_deref().map(serde_json::from_str).transpose()?;
                    let pane = direction::add_subdirection(
                        &paths,
                        &server,
                        &session,
                        &expected,
                        &name,
                        message.as_deref(),
                        profile.as_ref(),
                        request_id,
                        dispatch_tier,
                        dispatch_reason.as_deref(),
                        scene.as_deref(),
                    )?;
                    if let Some(profile) = profile {
                        profile.remember_direction_launch(&paths, true);
                    }
                    serde_json::json!({ "launchReceipt": direction::launch_receipt(&server, &pane), "pane": pane, "launchState": "starting" })
                }
                DirectionCommand::AddHostedSubdirection {
                    owner_node,
                    direction: owner_direction,
                    name,
                    message,
                    request_id,
                    profile,
                    dispatch_tier,
                    dispatch_reason,
                    executor_defaults,
                    scene,
                } => {
                    let profile = profile.as_deref().map(serde_json::from_str).transpose()?;
                    let pane = direction::add_hosted_subdirection(
                        &paths,
                        &server,
                        direction::HostedSubdirection {
                            owner_node: &owner_node,
                            direction: owner_direction,
                            name: &name,
                            message: message.as_deref(),
                            request_id,
                            profile: profile.as_ref(),
                            scene: scene.as_deref(),
                            dispatch_tier,
                            dispatch_reason: dispatch_reason.as_deref(),
                            executor_defaults: executor_defaults
                                .as_deref()
                                .map(serde_json::from_str)
                                .transpose()?,
                        },
                    )?;
                    if let Some(profile) = profile {
                        profile.remember_direction_launch(&paths, true);
                    }
                    serde_json::json!({ "launchReceipt": direction::launch_receipt(&server, &pane), "pane": pane, "launchState": "starting" })
                }
                DirectionCommand::Assign {
                    pane,
                    title,
                    message,
                } => {
                    let title_applied =
                        direction::send(&paths, &server, &pane, &message, title.as_deref())?;
                    let mut result = serde_json::json!({ "queued": true });
                    if title.is_some() {
                        result["titleApplied"] = serde_json::json!(title_applied);
                    }
                    result
                }
                DirectionCommand::Report { message, task, to } => {
                    direction::stage_report(&paths, &server, &message, task, to)?;
                    serde_json::json!({ "staged": true, "delivery": "after-turn" })
                }
                DirectionCommand::Confirmations { command } => {
                    use tmux_agent_workbench::confirmations::Board;
                    let board = Board::new(&paths, &server);
                    let actor = || Board::actor(&paths, &server);
                    match command {
                        ConfirmationCommand::Request {
                            title,
                            message,
                            task,
                        } => serde_json::to_value(
                            board.request(&paths, &server, &title, &message, task)?,
                        )?,
                        ConfirmationCommand::List { resolved, before } => {
                            serde_json::to_value(board.list(&actor()?, resolved, before)?)?
                        }
                        ConfirmationCommand::Resolve { .. } | ConfirmationCommand::Skip { .. } => {
                            return Err(
                                "Only the user can resolve or skip a confirmation in Workbench Web"
                                    .into(),
                            );
                        }
                        ConfirmationCommand::Retry { id } => {
                            serde_json::to_value(board.retry(&actor()?, id)?)?
                        }
                    }
                }
            };
            println!("{}", result);
        }
        Command::DispatchModels { update, cli, tier } => {
            println!(
                "{}",
                tmux_agent_workbench::direction::dispatch_models::run(
                    &paths,
                    update.as_deref(),
                    cli.zip(tier)
                )?
            );
        }
        Command::WebLaunchProfiles => {
            println!(
                "{}",
                tmux_agent_workbench::status_menu::web_launch_options_catalog(&paths)
            );
        }
        Command::AgentPermission {
            cli,
            inherit,
            mode,
            revision,
            plain,
        } => {
            if revision.is_some() && !inherit && mode.is_none() {
                return Err("Specify --mode or --inherit".into());
            }
            let value = if let Some(cli) = cli {
                tmux_agent_workbench::direction::cli_defaults::cli_permission(
                    &paths, &cli, mode, revision,
                )?
            } else {
                tmux_agent_workbench::direction::cli_defaults::agent_permission(
                    &paths,
                    mode.zip(revision),
                )?
            };
            if plain {
                println!(
                    "{}",
                    value["mode"].as_str().ok_or("Missing Agent permission")?
                );
            } else {
                println!("{value}");
            }
        }
        Command::DirectionCliDefaults { role, command } => {
            let server = ServerIdentity::discover().ok();
            let settings = tmux_agent_workbench::direction::cli_defaults::run(
                &paths,
                server.as_ref(),
                role,
                command,
            )?;
            println!("{}", serde_json::to_string(&settings)?);
        }
        Command::WebLaunchAgent {
            pane,
            session,
            profile,
        } => {
            let profile = profile.as_deref().map(serde_json::from_str).transpose()?;
            let pane = tmux_agent_workbench::status_menu::launch_web_agent(
                &paths, &pane, &session, profile,
            )?;
            println!("{}", serde_json::json!({ "pane": pane }));
        }
        Command::WebMoveAgent {
            pane,
            key,
            agent,
            source,
            destination,
            direction,
            handoff,
        } => {
            let server = ServerIdentity::discover()?;
            let (at, handoff) = tmux_agent_workbench::task_placement::move_agent(
                &paths,
                &server,
                tmux_agent_workbench::task_placement::AgentMove {
                    pane: &pane,
                    key: &key,
                    agent: &agent,
                    source: &source,
                    destination: &destination,
                    direction: &direction,
                    handoff,
                },
            )?;
            println!("{}", {
                let mut receipt =
                    serde_json::json!({ "pane": at.pane_id, "session": at.session_id });
                if let Some(handoff) = handoff {
                    receipt["handoff"] = serde_json::to_value(handoff)?;
                }
                receipt
            });
        }
        Command::WebConfirmations { command } => {
            let server = ServerIdentity::discover()?;
            let board = tmux_agent_workbench::confirmations::Board::new(&paths, &server);
            let value = match command {
                WebConfirmationCommand::Counts => serde_json::to_value(board.counts()?)?,
                WebConfirmationCommand::List {
                    thread,
                    resolved,
                    before,
                } => serde_json::to_value(board.user_list(thread, resolved, before)?)?,
                WebConfirmationCommand::Resolve {
                    thread,
                    id,
                    message,
                } => serde_json::to_value(board.resolve(
                    &thread.to_string(),
                    id,
                    &message,
                    false,
                )?)?,
                WebConfirmationCommand::Retry { thread, id } => {
                    serde_json::to_value(board.retry(&thread.to_string(), id)?)?
                }
                WebConfirmationCommand::Skip { thread, id } => {
                    serde_json::to_value(board.skip(&thread.to_string(), id)?)?
                }
                WebConfirmationCommand::TaskResolve { task, id, message } => serde_json::to_value(
                    board.answer_from_task(&paths, task, id, Some(&message))?,
                )?,
                WebConfirmationCommand::TaskRetry { task, id } => {
                    serde_json::to_value(board.answer_from_task(&paths, task, id, None)?)?
                }
                WebConfirmationCommand::TaskSkip { task, id } => {
                    serde_json::to_value(board.skip_from_task(&paths, task, id)?)?
                }
            };
            println!("{value}");
        }
        Command::WebExecutorCloseCandidates {
            since,
            force_thread,
        } => {
            let candidates =
                tmux_agent_workbench::kanban::auto_close::candidates(&paths, since, force_thread)?;
            println!("{}", serde_json::to_string(&candidates)?);
        }
        Command::WebExecutorAutoClose { recover } => {
            let server = ServerIdentity::discover()?;
            if recover {
                tmux_agent_workbench::direction::auto_close::recover(&paths, &server)?;
            } else {
                let input: tmux_agent_workbench::direction::auto_close::Request =
                    serde_json::from_reader(std::io::stdin().lock())?;
                let result =
                    tmux_agent_workbench::direction::auto_close::run(&paths, &server, input)?;
                println!("{result}");
            }
        }
        Command::WebSwitchAgent => {
            use std::io::Read;
            let mut input = Vec::new();
            std::io::stdin().take(4097).read_to_end(&mut input)?;
            if input.len() > 4096 {
                return Err("Invalid Agent switch request.".into());
            }
            let server = ServerIdentity::discover()?;
            println!(
                "{}",
                tmux_agent_workbench::direction::agent_switch::run(
                    &paths,
                    &server,
                    serde_json::from_slice(&input)?
                )?
            );
        }
        Command::WebRenameAgent => {
            use std::io::Read;
            let mut input = Vec::new();
            std::io::stdin().take(16_385).read_to_end(&mut input)?;
            if input.len() > 16_384 {
                return Err("Agent rename request is too large".into());
            }
            let request = serde_json::from_slice(&input)?;
            let server = ServerIdentity::discover()?;
            println!(
                "{}",
                tmux_agent_workbench::task_title::rename_direction_agent(&paths, &server, request)?
            );
        }
        Command::CloseTarget {
            pane,
            key,
            agent,
            observe,
            client,
            confirm,
            language,
        } => {
            use tmux_agent_workbench::close_target::{self, Target};
            close_target::run(
                Target {
                    pane: &pane,
                    key: &key,
                    agent: agent.as_deref(),
                },
                &paths,
                &ServerIdentity::discover()?,
                observe,
                client.as_deref(),
                confirm,
                language.as_deref(),
            )?;
        }
        Command::CloseGroup {
            session,
            window,
            linked,
            key,
            observe,
        } => {
            tmux_agent_workbench::close_target::close_group(
                &paths,
                &ServerIdentity::discover()?,
                &session,
                window.as_deref(),
                linked,
                &key,
                observe,
            )?;
        }
        Command::Sidebar {
            popup,
            details,
            pane,
            client,
        } => {
            let server = ServerIdentity::discover()?;
            if popup {
                tmux_agent_workbench::sidebar::open_popup_with_details(
                    &server,
                    pane.as_deref().unwrap(),
                    client.as_deref().unwrap(),
                    details,
                )?;
            } else {
                tmux_agent_workbench::sidebar::run_with_details(&paths, &server, details)?;
            }
        }
        Command::Switch {
            kind,
            pane,
            client,
            inside,
            language,
            return_to,
            select,
            page,
        } => {
            let server = ServerIdentity::discover()?;
            if kind == tmux_agent_workbench::switcher::Kind::Agent {
                let _ = ensure_daemon_quiet(&paths);
            }
            let target = if let Some(key) = select {
                Some(tmux_agent_workbench::switcher::select(
                    &paths, &server, kind, &pane, &client, &key,
                )?)
            } else {
                tmux_agent_workbench::switcher::run(
                    &paths,
                    &server,
                    kind,
                    &pane,
                    &client,
                    inside,
                    language.as_deref(),
                    return_to,
                    page,
                )?
            };
            if let Some(target) = target {
                focus_target(
                    &target.session_id,
                    Some(&format!("{}:{}", target.session_id, target.window_index)),
                    Some(&target.pane_id),
                    Some(&pane),
                    true,
                    Some(&client),
                )?;
            }
        }
        Command::DisplayMenu { args, page } => {
            tmux_agent_workbench::menu_footer::display(&args, page)?
        }
        Command::Menu { pane, client } => {
            tmux_agent_workbench::status_menu::open_root(pane.as_deref(), client.as_deref())?
        }
        Command::ExtractUrls { pane, client } => {
            tmux_agent_workbench::status_menu::extract_urls(&pane, &client)?
        }
        Command::MenuPanel { request } => tmux_agent_workbench::menu::run_request(&request)?,
        Command::SelectList { title } => {
            use std::io::BufRead;
            let lines: Vec<_> = std::io::stdin()
                .lock()
                .lines()
                .collect::<std::io::Result<Vec<_>>>()?
                .into_iter()
                .filter(|line| !line.is_empty())
                .collect();
            if let Some(index) = tmux_agent_workbench::picker::choose(&title, &lines)? {
                println!("{}", lines[index]);
            }
        }
        Command::PromptText { title, label } => {
            if let Some(value) = tmux_agent_workbench::picker::prompt(&title, &label)? {
                println!("{value}");
            }
        }
        Command::DirectionPrompt { buffer, request } => {
            tmux_agent_workbench::status_menu::submit_direction_prompt(&paths, &buffer, &request)?;
        }
        Command::LaunchModelPrompt { buffer, request } => {
            tmux_agent_workbench::status_menu::submit_launch_model_prompt(&buffer, &request)?;
        }
        Command::StatusMenu {
            kind,
            pane,
            client,
            action,
            page,
            quick_agent,
            mut options,
        } => {
            options.apply_launch_default();
            if quick_agent {
                tmux_agent_workbench::status_menu::quick_agent_or_create(&pane, &client, &options)?;
            } else {
                tmux_agent_workbench::status_menu::run(
                    kind,
                    &pane,
                    &client,
                    action.as_deref(),
                    page,
                    &options,
                )?;
            }
        }
        Command::Pick { target } => {
            let server = ServerIdentity::discover()?;
            let kind = match target {
                PickTarget::Session => tmux_agent_workbench::picker::PickerKind::Session,
                PickTarget::Agent => tmux_agent_workbench::picker::PickerKind::Agent,
            };
            tmux_agent_workbench::picker::run(&paths, &server, kind)?;
        }
        Command::Daemon {
            command: DaemonCommand::Run,
        } => {
            let server = ServerIdentity::discover()?;
            daemon::serve(&paths, &server)?;
        }
        Command::Daemon {
            command: DaemonCommand::Ensure { all },
        } => {
            if all {
                ensure_all_daemons(&paths)?;
            } else {
                ensure_daemon(&paths)?;
            }
        }
        Command::Daemon {
            command: DaemonCommand::Status,
        } => {
            let value = ipc_call(&paths, "daemon.status", serde_json::Value::Null)?;
            println!("{}", serde_json::to_string_pretty(&value)?);
        }
        Command::Daemon {
            command: DaemonCommand::Stop,
        } => {
            let value = ipc_call(&paths, "daemon.stop", serde_json::Value::Null)?;
            println!("{}", serde_json::to_string(&value)?);
        }
        Command::Daemon {
            command: DaemonCommand::Wake,
        } => {
            // tmux lifecycle hooks can race the asynchronous `daemon ensure`
            // started while the plugin is loading, and the daemon may also
            // have exited between hooks. Make wake self-healing instead of
            // surfacing a harmless run-shell failure to the user.
            if ipc_call(&paths, "daemon.wake", serde_json::Value::Null).is_err() {
                ensure_daemon(&paths)?;
                ipc_call(&paths, "daemon.wake", serde_json::Value::Null)?;
            }
        }
        Command::Daemon {
            command: DaemonCommand::WakeIfRunning,
        } => {
            // Focus hooks are advisory and can race an intentional shutdown.
            // They must never resurrect a stopped daemon.
            let _ = ipc_call(&paths, "daemon.wake", serde_json::Value::Null);
        }
        Command::Reload => {
            let value = ipc_call(&paths, "config.reload", serde_json::Value::Null)?;
            let _ = tmux_agent_workbench::layout::control(
                tmux_agent_workbench::layout::Action::Configure,
                None,
                false,
            );
            let _ = tmux_agent_workbench::layout::control(
                tmux_agent_workbench::layout::Action::EnsureAll,
                None,
                false,
            );
            println!("{}", serde_json::to_string(&value)?);
        }
        Command::Doctor => tmux_agent_workbench::doctor::run(&paths)?,
        Command::Workspace {
            command: WorkspaceCommand::Status { json },
        } => {
            let home = dirs::home_dir().ok_or("home directory unavailable")?;
            let registry = tmux_agent_workbench::workspace::Registry::new(paths.workspaces_dir());
            let workspace_root = std::env::var_os("WORKBENCH_WORKSPACE_ROOT")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join("Workspace"));
            let workspaces = registry.lazy_migrate(&workspace_root, now_ms())?;
            if json {
                println!("{}", serde_json::to_string_pretty(&workspaces)?);
            } else {
                for workspace in workspaces {
                    println!(
                        "{}\t{}\t{}",
                        workspace.id,
                        workspace.name,
                        workspace.root.display()
                    );
                }
            }
        }
        Command::Relay { command } => match command {
            RelayCommand::Serve => {
                let config = Config::load(&paths.config_file())?;
                tmux_agent_workbench::relay::serve(&paths, &config)?;
            }
            RelayCommand::Pair { ssh_host } => {
                tmux_agent_workbench::relay::pair(&paths, &ssh_host)?
            }
            RelayCommand::Revoke { ssh_host } => {
                tmux_agent_workbench::relay::revoke(&paths, &ssh_host)?
            }
            RelayCommand::Rotate { ssh_host } => {
                tmux_agent_workbench::relay::rotate(&paths, &ssh_host)?
            }
            RelayCommand::Doctor { ssh_host } => {
                tmux_agent_workbench::relay::doctor(&paths, ssh_host.as_deref())?
            }
            RelayCommand::AcceptPair {
                remote_id,
                token,
                endpoint,
            } => tmux_agent_workbench::relay::accept_pair(
                &paths,
                tmux_agent_workbench::relay::Outbound {
                    remote_id,
                    token,
                    endpoint,
                },
            )?,
            RelayCommand::RevokeLocal { remote_id } => {
                tmux_agent_workbench::relay::revoke_local(&paths, &remote_id)?
            }
            RelayCommand::FocusClick {
                remote_id,
                tmux_socket,
                session_id,
                pane_id,
            } => {
                if Config::load(&paths.config_file())?.notifications.enabled {
                    tmux_agent_workbench::relay::focus_click(
                        &paths,
                        &remote_id,
                        &tmux_socket,
                        &session_id,
                        &pane_id,
                    )?;
                }
            }
            RelayCommand::FocusTarget {
                tmux_socket,
                session_id,
                pane_id,
            } => {
                if Config::load(&paths.config_file())?.notifications.enabled {
                    tmux_agent_workbench::relay::focus_target(&tmux_socket, &session_id, &pane_id)?;
                }
            }
            RelayCommand::Probe { endpoint } => tmux_agent_workbench::relay::probe(&endpoint)?,
        },
        Command::Agent {
            command: AgentCommand::Explain { pane, show_content },
        } => {
            let value = ipc_call(
                &paths,
                "agent.explain",
                serde_json::json!({"pane_id": pane, "show_content": show_content}),
            )?;
            println!("{}", serde_json::to_string_pretty(&value)?);
        }
        Command::Attention {
            command: AttentionCommand::Next,
        } => attention_next(&paths)?,
        Command::Attention {
            command: AttentionCommand::Ack { event_id },
        } => {
            let server = ServerIdentity::discover()?;
            acknowledge_attention(&paths.socket_for_server(&server.key), &event_id)?;
        }
        Command::Metadata {
            command:
                MetadataCommand::Report {
                    pane,
                    kind,
                    label,
                    session_id,
                    reason_hint,
                    conversation_id,
                    conversation_role,
                    conversation_label,
                    conversation_state,
                    conversation_active,
                    ttl_ms,
                },
        } => {
            let pane = pane
                .or_else(|| std::env::var("TMUX_PANE").ok())
                .ok_or("--pane is required when TMUX_PANE is unavailable")?;
            let kind = kind.map(|value| parse_agent_kind(&value)).transpose()?;
            let conversation_role = conversation_role
                .map(|value| parse_conversation_role(&value))
                .transpose()?;
            let conversation_state = conversation_state
                .map(|value| parse_display_state(&value))
                .transpose()?;
            ipc_call(
                &paths,
                "metadata.report",
                serde_json::json!({
                    "pane_id": pane,
                    "kind": kind,
                    "label": label,
                    "session_id": session_id,
                    "reason_hint": reason_hint,
                    "conversation_id": conversation_id,
                    "conversation_role": conversation_role,
                    "conversation_label": conversation_label,
                    "conversation_state": conversation_state,
                    "conversation_active": conversation_active,
                    "ttl_ms": ttl_ms
                }),
            )?;
        }
        Command::Focus {
            notification,
            client,
            session,
            window,
            pane,
            source_pane,
            responsive,
        } => {
            if !notification || Config::load(&paths.config_file())?.notifications.enabled {
                focus_target(
                    &session,
                    window.as_deref(),
                    pane.as_deref(),
                    source_pane.as_deref(),
                    responsive,
                    client.as_deref(),
                )?;
            }
        }
        Command::SidebarControl {
            action,
            target,
            create_only,
        } => {
            let action = match action.as_str() {
                "configure" => tmux_agent_workbench::layout::Action::Configure,
                "toggle" => tmux_agent_workbench::layout::Action::Toggle,
                "toggle-all" => tmux_agent_workbench::layout::Action::ToggleAll,
                "ensure-all" => tmux_agent_workbench::layout::Action::EnsureAll,
                "maintain" => tmux_agent_workbench::layout::Action::Maintain,
                "remember" => tmux_agent_workbench::layout::Action::Remember,
                _ => return Err(format!("unknown sidebar action: {action}").into()),
            };
            tmux_agent_workbench::layout::control(action, target.as_deref(), create_only)?;
        }
    }
    Ok(())
}

fn attention_next(paths: &Paths) -> Result<(), Box<dyn std::error::Error>> {
    let value = ipc_call(paths, "attention.next", serde_json::Value::Null)?;
    let Some(agent) = serde_json::from_value::<Option<AgentSnapshot>>(value)? else {
        tmux_message("Workbench: no unseen attention")?;
        return Ok(());
    };
    if !agent.exited {
        focus_agent(&agent)?;
    } else {
        tmux_message(&format!(
            "Workbench: completed · {} · {}",
            agent.label,
            agent.reason_category.as_deref().unwrap_or("done")
        ))?;
    }
    if let Some(event) = agent.attention {
        ipc_call(
            paths,
            "attention.ack",
            serde_json::json!({"event_id": event.id}),
        )?;
    }
    Ok(())
}

fn tmux_message(message: &str) -> Result<(), Box<dyn std::error::Error>> {
    let server = ServerIdentity::discover()?;
    let status = tmux_agent_workbench::command::new("tmux")
        .arg("-S")
        .arg(&server.socket_path)
        .args(["display-message", message])
        .status()?;
    if status.success() {
        Ok(())
    } else {
        Err("could not display tmux message".into())
    }
}

fn focus_agent(agent: &AgentSnapshot) -> Result<(), Box<dyn std::error::Error>> {
    focus_target(
        &agent.target.session_id,
        Some(&agent.target.window_id),
        Some(&agent.target.pane_id),
        None,
        true,
        None,
    )
}

fn focus_target(
    session: &str,
    window: Option<&str>,
    pane: Option<&str>,
    source_pane: Option<&str>,
    responsive: bool,
    target_client: Option<&str>,
) -> Result<(), Box<dyn std::error::Error>> {
    validate_target(session, '$')?;
    if let Some(window) = window {
        if !window.starts_with(&format!("{session}:")) {
            validate_target(window, '@')?;
        } else if window.len() == session.len() + 1
            || !window[session.len() + 1..]
                .chars()
                .all(|c| c.is_ascii_digit())
        {
            return Err("invalid scoped window target".into());
        }
    }
    if let Some(pane) = pane {
        validate_target(pane, '%')?;
    }
    if let Some(source_pane) = source_pane {
        validate_target(source_pane, '%')?;
    }
    let server = ServerIdentity::discover()?;
    let source_client = source_pane.and_then(|pane| client_for_pane(&server, pane));
    if let (Some(source_pane), Some(target_pane)) = (source_pane, pane) {
        restore_source_pane_before_jump(&server, source_pane, target_pane)?;
    }
    let client_output = tmux_agent_workbench::command::new("tmux")
        .arg("-S")
        .arg(&server.socket_path)
        .args([
            "list-clients",
            "-F",
            "#{client_name}\u{1f}#{client_activity}\u{1f}#{session_id}\u{1f}#{client_tty}",
        ])
        .output()?;
    let clients = parse_focus_clients(&String::from_utf8_lossy(&client_output.stdout));
    let client = target_client
        .and_then(|name| clients.iter().find(|client| client.name == name))
        .or_else(|| {
            source_client
                .as_deref()
                .and_then(|name| clients.iter().find(|client| client.name == name))
        })
        .or_else(|| {
            clients
                .iter()
                .filter(|client| client.session_id == session)
                .max_by_key(|client| client.activity)
        })
        .or_else(|| clients.iter().max_by_key(|client| client.activity));
    if target_client.is_some_and(|name| client.is_none_or(|client| client.name != name)) {
        return Err("switching client disappeared".into());
    }
    let mut switch = vec!["switch-client"];
    if let Some(client) = client {
        switch.extend(["-c", &client.name]);
    }
    switch.extend(["-t", window.unwrap_or(session)]);
    let mut commands = vec![switch];
    if let Some(pane) = pane {
        commands.push(select_pane_command(pane));
    }
    for args in commands {
        let status = tmux_agent_workbench::command::new("tmux")
            .arg("-S")
            .arg(&server.socket_path)
            .args(args)
            .status()?;
        if !status.success() {
            return Err(format!("tmux focus target expired: {}", pane.unwrap_or(session)).into());
        }
    }
    if responsive {
        let focused_window = if let Some(client) = client {
            tmux_format_for_client(&server, &client.name, "#{window_id}")?
        } else if let Some(pane) = pane {
            tmux_format(&server, pane, "#{window_id}")?
        } else {
            tmux_format(&server, window.unwrap_or(session), "#{window_id}")?
        };
        tmux_agent_workbench::layout::maintain_responsive_focus(
            client.map(|client| client.name.as_str()),
            &focused_window,
        )?;
    }
    // Menus and sidebars already run in the invoking client. Raising a desktop
    // terminal here can open an unrelated app or wait for macOS automation.
    let within_client = source_pane.is_some()
        && (target_client.is_some()
            || source_client
                .as_deref()
                .zip(client)
                .is_some_and(|(source, selected)| source == selected.name));
    if !within_client
        && !client.is_some_and(|client| tmux_agent_workbench::terminal::focus_tty(&client.tty))
    {
        activate_terminal();
    }
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
struct FocusClient {
    name: String,
    activity: u64,
    session_id: String,
    tty: String,
}

fn parse_focus_clients(output: &str) -> Vec<FocusClient> {
    output
        .lines()
        .filter_map(|line| {
            let mut fields = line.split('\u{1f}');
            Some(FocusClient {
                name: fields.next()?.to_owned(),
                activity: fields.next()?.parse().ok()?,
                session_id: fields.next()?.to_owned(),
                tty: fields.next()?.to_owned(),
            })
        })
        .collect()
}

fn select_pane_command(pane: &str) -> Vec<&str> {
    // Selecting another pane normally expands a zoomed tmux window. Preserve
    // responsive single-pane mode while remaining a no-op when unzoomed.
    vec!["select-pane", "-Z", "-t", pane]
}

fn client_for_pane(server: &ServerIdentity, pane: &str) -> Option<String> {
    let output = tmux_agent_workbench::command::new("tmux")
        .arg("-S")
        .arg(&server.socket_path)
        .args([
            "list-clients",
            "-F",
            "#{client_name}\u{1f}#{pane_id}\u{1f}#{client_activity}",
        ])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let mut fields = line.split('\u{1f}');
            let client = fields.next()?;
            let active_pane = fields.next()?;
            let activity = fields.next()?.parse::<u64>().ok()?;
            (active_pane == pane).then(|| (activity, client.to_owned()))
        })
        .max_by_key(|(activity, _)| *activity)
        .map(|(_, client)| client)
}

fn restore_source_pane_before_jump(
    server: &ServerIdentity,
    source_pane: &str,
    target_pane: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    let source_window = tmux_format(server, source_pane, "#{window_id}")?;
    let target_window = tmux_format(server, target_pane, "#{window_id}")?;
    if should_restore_source_window(&source_window, &target_window) {
        // A sidebar click makes the sidebar tmux's remembered active pane.
        // Restore the previous pane before leaving this window so returning
        // later does not unexpectedly land back in the sidebar.
        let _ = tmux_agent_workbench::command::new("tmux")
            .arg("-S")
            .arg(&server.socket_path)
            .args(["select-pane", "-Z", "-t", source_pane, "-l"])
            .output();
    }
    Ok(())
}

fn tmux_format(
    server: &ServerIdentity,
    target: &str,
    format: &str,
) -> Result<String, Box<dyn std::error::Error>> {
    let output = tmux_agent_workbench::command::new("tmux")
        .arg("-S")
        .arg(&server.socket_path)
        .args(["display-message", "-p", "-t", target, format])
        .output()?;
    if !output.status.success() {
        return Err("tmux target expired".into());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

fn tmux_format_for_client(
    server: &ServerIdentity,
    client: &str,
    format: &str,
) -> Result<String, Box<dyn std::error::Error>> {
    tmux_agent_workbench::tmux::Tmux::new(server.clone())
        .client_format(client, format)?
        .ok_or_else(|| "tmux client expired".into())
}

fn should_restore_source_window(source_window: &str, target_window: &str) -> bool {
    !source_window.is_empty() && !target_window.is_empty() && source_window != target_window
}

fn validate_target(value: &str, prefix: char) -> Result<(), String> {
    if value
        .strip_prefix(prefix)
        .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|byte| byte.is_ascii_digit()))
    {
        Ok(())
    } else {
        Err(format!("invalid tmux target: {value}"))
    }
}

#[cfg(target_os = "macos")]
fn activate_terminal() {
    let bundle = match std::env::var("TERM_PROGRAM").as_deref() {
        Ok("iTerm.app") => Some("com.googlecode.iterm2"),
        Ok("Apple_Terminal") => Some("com.apple.Terminal"),
        Ok("ghostty") => Some("com.mitchellh.ghostty"),
        Ok("WarpTerminal") => Some("dev.warp.Warp-Stable"),
        _ => None,
    };
    if let Some(bundle) = bundle {
        let _ = ProcessCommand::new("open")
            .args(["-b", bundle])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
}

#[cfg(not(target_os = "macos"))]
fn activate_terminal() {}

fn parse_agent_kind(value: &str) -> Result<AgentKind, String> {
    match value.to_ascii_lowercase().as_str() {
        "codex" => Ok(AgentKind::Codex),
        "claude" => Ok(AgentKind::Claude),
        "trae" | "traex" => Ok(AgentKind::Trae),
        "opencode" => Ok(AgentKind::Opencode),
        "antigravity" | "agy" => Ok(AgentKind::Antigravity),
        "dsh" => Ok(AgentKind::Dsh),
        _ => Err(format!("unknown agent kind: {value}")),
    }
}

fn parse_conversation_role(value: &str) -> Result<ConversationRole, String> {
    match value.to_ascii_lowercase().as_str() {
        "main" => Ok(ConversationRole::Main),
        "side" => Ok(ConversationRole::Side),
        _ => Err(format!("unknown conversation role: {value}")),
    }
}

fn parse_display_state(value: &str) -> Result<DisplayState, String> {
    match value.to_ascii_lowercase().as_str() {
        "working" => Ok(DisplayState::Working),
        "blocked" => Ok(DisplayState::Blocked),
        "done" => Ok(DisplayState::Done),
        "background" => Ok(DisplayState::Background),
        "idle" => Ok(DisplayState::Idle),
        "unknown" | "checking" => Ok(DisplayState::Unknown),
        _ => Err(format!("unknown conversation state: {value}")),
    }
}

#[derive(Default)]
struct ClientDiagnostics {
    last: HashMap<String, (String, Instant)>,
}

impl ClientDiagnostics {
    fn record(&mut self, paths: &Paths, method: &str, error: &str) {
        use std::io::Write;
        use std::os::unix::fs::PermissionsExt;
        let now = Instant::now();
        if self.last.get(method).is_some_and(|(previous, at)| {
            previous == error && now.duration_since(*at) < Duration::from_secs(300)
        }) {
            return;
        }
        self.last.insert(method.to_owned(), (error.to_owned(), now));
        let Ok(server) = ServerIdentity::discover() else {
            return;
        };
        if fs::create_dir_all(&paths.state_dir).is_err() {
            return;
        }
        if let Ok(mut log) = OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(paths.log_for_server(&server.key))
        {
            let _ = log.set_permissions(fs::Permissions::from_mode(0o600));
            let _ = writeln!(log, "{} client {} skipped: {}", now_ms(), method, error);
        }
    }
}

fn daemon_remote_error(error: &(dyn std::error::Error + 'static), message: &str) -> bool {
    matches!(error.downcast_ref::<tmux_agent_workbench::ipc::ClientError>(),
        Some(tmux_agent_workbench::ipc::ClientError::Remote { code, message: actual })
            if code == "request_failed" && actual == message)
}

// After registration, daemon bookkeeping is an optional side channel. A lost
// registry can be rebuilt from the still-live control and PTY processes.
fn client_daemon_update(
    paths: &Paths,
    method: &str,
    params: serde_json::Value,
    token: &str,
    diagnostics: &mut ClientDiagnostics,
) -> serde_json::Value {
    let mut result = ipc_call(paths, method, params.clone());
    if result
        .as_ref()
        .is_err_and(|error| daemon_remote_error(&**error, "unknown endpoint"))
    {
        result = match ipc_call(paths, "client.recover", serde_json::json!({"token": token})) {
            Ok(_) => ipc_call(paths, method, params),
            Err(error) => Err(error),
        };
    }
    match result {
        Ok(result) => {
            diagnostics.last.remove(method);
            result
        }
        Err(error) => {
            diagnostics.record(paths, method, &error.to_string());
            serde_json::Value::Null
        }
    }
}

fn ipc_call(
    paths: &Paths,
    method: &str,
    params: serde_json::Value,
) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    let server = ServerIdentity::discover()?;
    let socket = paths.socket_for_server(&server.key);
    // Registration and binding must complete before attaching the terminal.
    // They can wait through a scan; established-session updates stay bounded.
    let timeout = match method {
        "client.register" | "client.bind" => Duration::from_secs(10),
        _ => Duration::from_secs(2),
    };
    Ok(call(&socket, &Request::new(method, params), timeout)?)
}

fn ensure_daemon(paths: &Paths) -> Result<(), Box<dyn std::error::Error>> {
    ensure_daemon_with_announcement(paths, true)
}

fn ensure_daemon_quiet(paths: &Paths) -> Result<(), Box<dyn std::error::Error>> {
    ensure_daemon_with_announcement(paths, false)
}

fn ensure_daemon_with_announcement(
    paths: &Paths,
    announce: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let server = ServerIdentity::discover()?;
    ensure_server_runtime(paths, &server, announce)
}

fn ensure_all_daemons(paths: &Paths) -> Result<(), Box<dyn std::error::Error>> {
    let mut servers = std::collections::BTreeMap::new();
    if let Ok(server) = ServerIdentity::discover()
        && server.socket_path.exists()
    {
        servers.insert(server.key.clone(), server);
    }
    // --all deliberately ignores the caller's current server selector. The
    // replaced core is shared by every server registered in this runtime.
    for entry in fs::read_dir(&paths.runtime_dir)? {
        let socket = entry?.path();
        let Some(name) = socket.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if !name.starts_with("daemon-") || !name.ends_with(".sock") {
            continue;
        }
        let Ok(response) = exchange(
            &socket,
            &Request::new("daemon.status", serde_json::Value::Null),
            Duration::from_millis(500),
        ) else {
            continue;
        };
        if let Some(path) = response
            .result
            .as_ref()
            .and_then(|value| value.get("server"))
            .and_then(|value| value.as_str())
            && let Ok(server) = ServerIdentity::from_socket(PathBuf::from(path))
            && socket == paths.socket_for_server(&server.key)
            && server.socket_path.exists()
        {
            servers.insert(server.key.clone(), server);
        }
    }
    for server in servers.values() {
        ensure_server_runtime(paths, server, true)?;
    }
    Ok(())
}

fn ensure_server_runtime(
    paths: &Paths,
    server: &ServerIdentity,
    announce: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let socket = paths.socket_for_server(&server.key);
    if let Ok(response) = exchange(
        &socket,
        &Request::new("daemon.status", serde_json::Value::Null),
        Duration::from_millis(500),
    ) {
        let version = response
            .result
            .as_ref()
            .and_then(|value| value.get("engine_version"))
            .and_then(|value| value.as_str())
            .unwrap_or_default();
        let daemon_pid = response
            .result
            .as_ref()
            .and_then(|value| value.get("pid"))
            .and_then(|value| value.as_u64())
            .and_then(|value| u32::try_from(value).ok());
        let runtime_revision = response
            .result
            .as_ref()
            .and_then(|value| {
                value
                    .get("implementation_runtime_revision")
                    .or_else(|| value.get("runtime_revision"))
            })
            .and_then(|value| value.as_u64());
        // Attaching a client or opening an Agent switcher must not replace a
        // compatible daemon (and its live sidebars) during a rolling upgrade.
        // Explicit `daemon ensure` still performs the normal upgrade handoff.
        if !announce
            && response.ok
            && response.protocol_version == tmux_agent_workbench::IPC_PROTOCOL_VERSION
            && runtime_revision == Some(u64::from(tmux_agent_workbench::DAEMON_RUNTIME_REVISION))
            && daemon_pid.is_some_and(|pid| pid != 0)
            && response
                .result
                .as_ref()
                .and_then(|value| value.get("server"))
                .and_then(|value| value.as_str())
                .is_some_and(|path| std::path::Path::new(path) == server.socket_path)
        {
            return Ok(());
        }
        if response.protocol_version == tmux_agent_workbench::IPC_PROTOCOL_VERSION
            && version == tmux_agent_workbench::ENGINE_VERSION
            && runtime_revision == Some(u64::from(tmux_agent_workbench::DAEMON_RUNTIME_REVISION))
            && daemon_pid.is_some_and(running_executable_matches)
        {
            let pid = daemon_pid.expect("verified daemon PID");
            tmux_agent_workbench::layout::handoff_sidebars(paths, server, pid)?;
            if announce {
                println!("daemon already running (pid {pid})");
            }
            return Ok(());
        }
        let _ = exchange(
            &socket,
            &Request {
                protocol_version: response.protocol_version,
                id: uuid::Uuid::new_v4().to_string(),
                method: "daemon.stop".into(),
                params: serde_json::Value::Null,
            },
            Duration::from_millis(500),
        );
        let deadline = Instant::now() + Duration::from_secs(30);
        while socket.exists() && Instant::now() < deadline {
            tmux_agent_workbench::compat::sleep(Duration::from_millis(25));
        }
        if socket.exists() {
            return Err("old daemon did not exit within 30 seconds during upgrade handoff; inspect its PID before retrying".into());
        }
    }

    let executable = std::env::current_exe()?;
    fs::create_dir_all(&paths.state_dir)?;
    let log = OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(paths.log_for_server(&server.key))?;
    let mut command = detached_command(&executable, tmux_agent_workbench::compat::is_ish());
    command
        .args(["daemon", "run"])
        .env("TMUX_AGENT_WORKBENCH_TMUX_SOCKET", &server.socket_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::from(log));
    let daemon_pid = command.spawn()?.id();

    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        if let Ok(value) = call(
            &socket,
            &Request::new("daemon.status", serde_json::Value::Null),
            Duration::from_millis(250),
        ) {
            if value["pid"].as_u64() == Some(u64::from(daemon_pid))
                && value
                    .get("implementation_runtime_revision")
                    .or_else(|| value.get("runtime_revision"))
                    .and_then(serde_json::Value::as_u64)
                    == Some(u64::from(tmux_agent_workbench::DAEMON_RUNTIME_REVISION))
            {
                tmux_agent_workbench::layout::handoff_sidebars(paths, server, daemon_pid)?;
                if announce {
                    println!("daemon running (pid {daemon_pid})");
                }
                return Ok(());
            }
        }
        if Instant::now() >= deadline {
            return Err("daemon did not become ready within 15 seconds".into());
        }
        tmux_agent_workbench::compat::sleep(Duration::from_millis(25));
    }
}

fn detached_command(executable: &std::path::Path, ish: bool) -> ProcessCommand {
    use std::os::unix::process::CommandExt;
    if ish {
        // Rust's pre_exec fork path uses facilities missing from old iSH.
        // Alpine's BusyBox setsid performs the same detachment through spawn.
        let mut command = ProcessCommand::new("setsid");
        command.arg(executable);
        return command;
    }
    let mut command = ProcessCommand::new(executable);
    // tmux reaps its launcher jobs; the daemon must own a separate session.
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    command
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn running_executable_matches(pid: u32) -> bool {
    use std::os::unix::fs::MetadataExt;

    let running = fs::metadata(format!("/proc/{pid}/exe"));
    let current = std::env::current_exe().and_then(fs::metadata);
    matches!((running, current), (Ok(running), Ok(current)) if
        running.dev() == current.dev() && running.ino() == current.ino())
}

#[cfg(not(any(target_os = "linux", target_os = "android")))]
fn running_executable_matches(_pid: u32) -> bool {
    // Engine/protocol/runtime-revision checks remain the portable fallback.
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trae_writer_probe_requires_an_exclusive_lock_on_the_expected_inode() {
        use std::os::unix::fs::{MetadataExt, symlink};

        let scratch = tempfile::tempdir().unwrap();
        let path = scratch.path().join("thread.lock");
        let file = fs::File::create(&path).unwrap();
        let inode = file.metadata().unwrap();
        let (dev, ino) = (inode.dev(), inode.ino());
        assert!(!trae_writer_lock_held(&path, dev, ino));
        FileExt::lock_shared(&file).unwrap();
        assert!(!trae_writer_lock_held(&path, dev, ino));
        FileExt::unlock(&file).unwrap();
        FileExt::lock_exclusive(&file).unwrap();
        assert!(trae_writer_lock_held(&path, dev, ino));
        assert!(!trae_writer_lock_held(&path, dev, ino + 1));
        let alias = scratch.path().join("alias.lock");
        symlink(&path, &alias).unwrap();
        assert!(!trae_writer_lock_held(&alias, dev, ino));
        FileExt::unlock(&file).unwrap();
        assert!(!trae_writer_lock_held(&path, dev, ino));
    }

    #[test]
    fn route_core_override_is_scoped_to_the_selected_route() {
        let mac_route = remote_terminal::Route {
            via: "devbox-alias".into(),
            target: "MacBook-Pro".into(),
            remote_core: Some(
                "/home/wangyuanlv/.local/bin/tmux-agent-workbench-core-mac-route-local".into(),
            ),
        };
        assert_eq!(
            route_attach_command(&mac_route, Some("work")).unwrap(),
            "exec '/home/wangyuanlv/.local/bin/tmux-agent-workbench-core-mac-route-local' client stream attach 'MacBook-Pro' --session 'work'"
        );

        let regular_route = remote_terminal::Route {
            via: "devbox-alias".into(),
            target: "BuildHost".into(),
            remote_core: None,
        };
        assert_eq!(
            route_attach_command(&regular_route, None).unwrap(),
            "exec tmux-agent-workbench client stream attach 'BuildHost'"
        );

        let invalid_route = remote_terminal::Route {
            via: "devbox-alias".into(),
            target: "MacBook-Pro".into(),
            remote_core: Some("relative/core".into()),
        };
        assert!(route_attach_command(&invalid_route, None).is_err());
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn ish_daemon_launcher_owns_its_session_without_pre_exec() {
        let mut command = detached_command(std::path::Path::new("/bin/sh"), true);
        let status = command
            .args(["-c", "test \"$(ps -o sid= -p $$ | tr -d ' ')\" = \"$$\""])
            .status()
            .unwrap();
        assert!(status.success());
    }

    #[test]
    fn simultaneous_first_connections_share_one_complete_device_identity() {
        let root = tempfile::tempdir().unwrap();
        let barrier = std::sync::Barrier::new(8);
        let ids = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..8)
                .map(|_| {
                    scope.spawn(|| {
                        barrier.wait();
                        load_or_create_device_id(root.path()).unwrap()
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|handle| handle.join().unwrap())
                .collect::<Vec<_>>()
        });
        assert!(ids.iter().all(|id| id == &ids[0]));
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 2);
    }

    #[test]
    fn notification_clicks_are_isolated_between_connections() {
        let root = tempfile::tempdir().unwrap();
        let paths = Paths {
            config_dir: root.path().into(),
            state_dir: root.path().into(),
            cache_dir: root.path().into(),
            runtime_dir: root.path().into(),
        };
        let a = "endpoint-a.codex.42";
        let b = "endpoint-b.codex.42";
        let first = termux_click_action(&paths, a, std::path::Path::new("/system/bin/am")).unwrap();
        let second =
            termux_click_action(&paths, b, std::path::Path::new("/system/bin/am")).unwrap();
        assert_ne!(first, second);
        fs::write(click_path(&paths, a), "").unwrap();
        assert!(fs::remove_file(click_path(&paths, b)).is_err());
        assert!(fs::remove_file(click_path(&paths, a)).is_ok());
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    #[test]
    fn detects_the_current_and_missing_daemon_executable() {
        assert!(running_executable_matches(std::process::id()));
        assert!(!running_executable_matches(u32::MAX));
    }

    #[test]
    fn pane_selection_preserves_existing_zoom() {
        assert_eq!(
            select_pane_command("%42"),
            ["select-pane", "-Z", "-t", "%42"]
        );
    }

    #[test]
    fn sidebar_jump_restores_only_when_leaving_its_window() {
        assert!(should_restore_source_window("@1", "@2"));
        assert!(!should_restore_source_window("@1", "@1"));
        assert!(!should_restore_source_window("", "@2"));
        assert!(!should_restore_source_window("@1", ""));
    }

    #[test]
    fn parses_tmux_clients_with_session_and_terminal_tty() {
        assert_eq!(
            parse_focus_clients("/dev/ttys001\u{1f}42\u{1f}$3\u{1f}/dev/ttys001\n"),
            [FocusClient {
                name: "/dev/ttys001".into(),
                activity: 42,
                session_id: "$3".into(),
                tty: "/dev/ttys001".into(),
            }]
        );
    }

    #[test]
    fn shell_quotes_notification_click_executable() {
        assert_eq!(
            shell_quote("/tmp/work bench's/core"),
            "'/tmp/work bench'\"'\"'s/core'"
        );
    }

    #[test]
    fn termux_notification_action_is_self_contained() {
        let root = tempfile::tempdir().unwrap();
        let paths = Paths {
            config_dir: root.path().join("config"),
            state_dir: root.path().join("state"),
            cache_dir: root.path().join("cache"),
            runtime_dir: root.path().join("runtime"),
        };
        fs::create_dir_all(&paths.runtime_dir).unwrap();
        let action = termux_click_action(
            &paths,
            "codex.42",
            std::path::Path::new("/data/data/com.termux/files/usr/bin/am"),
        )
        .unwrap();
        let script = fs::read_to_string(action).unwrap();
        assert!(script.starts_with("#!/system/bin/sh\n"));
        assert!(script.contains("/data/data/com.termux/files/usr/bin/am"));
        assert!(script.contains(&click_path(&paths, "codex.42").display().to_string()));
    }

    #[test]
    fn detects_termux_external_app_permission_with_spacing() {
        let root = tempfile::tempdir().unwrap();
        let properties = root.path().join("termux.properties");
        fs::write(&properties, "# disabled\nallow-external-apps = true\n").unwrap();
        assert!(termux_external_apps_enabled(&properties));
        fs::write(&properties, "allow-external-apps=false\n").unwrap();
        assert!(!termux_external_apps_enabled(&properties));
    }
}
