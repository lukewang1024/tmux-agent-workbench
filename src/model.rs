use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BaseState {
    Working,
    Blocked,
    Idle,
    Unknown,
}

/// Poll tracked activity at the active cadence unless all tracked agents are idle.
pub(crate) fn agents_are_idle(agents: &[AgentSnapshot]) -> bool {
    agents.iter().filter(|agent| !agent.exited).all(|agent| {
        agent.base_state == BaseState::Idle
            || (agent.kind.observation_only() && agent.base_state == BaseState::Unknown)
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, clap::ValueEnum)]
#[serde(rename_all = "snake_case")]
pub enum DisplayState {
    Background,
    Working,
    Blocked,
    Done,
    Idle,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StateSource {
    Hook,
    Process,
    Screen,
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StateConfidence {
    High,
    Low,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HookHealth {
    Healthy,
    Missing,
    Stale,
    Conflict,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentKind {
    Codex,
    Claude,
    Trae,
    Opencode,
    Pi,
    Antigravity,
    Dsh,
}

impl AgentKind {
    // Process discovery alone cannot establish whether a provider is ready for
    // Workbench's managed commands.
    pub(crate) fn observation_only(self) -> bool {
        matches!(self, Self::Pi | Self::Antigravity | Self::Dsh)
    }

    pub(crate) fn workflow_thread(self, native_id: &str) -> Option<uuid::Uuid> {
        if self == Self::Codex {
            return uuid::Uuid::parse_str(native_id).ok();
        }
        // The task and message protocols already use UUIDs. Scope all other
        // providers' native IDs so they cannot alias a legacy Codex thread.
        if native_id.is_empty()
            || native_id.len() > 128
            || !native_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
        {
            return None;
        }
        use sha2::{Digest, Sha256};
        let mut hash = Sha256::new();
        let provider = match self {
            Self::Codex => unreachable!(),
            Self::Claude => "claude",
            Self::Trae => "trae",
            Self::Opencode => "opencode",
            Self::Pi => "pi",
            Self::Antigravity => "antigravity",
            Self::Dsh => "dsh",
        };
        hash.update(format!("workbench-session:{provider}:{native_id}").as_bytes());
        let bytes = hash.finalize()[..16].try_into().expect("SHA-256 length");
        Some(uuid::Builder::from_custom_bytes(bytes).into_uuid())
    }

    pub(crate) fn display_name(self) -> &'static str {
        match self {
            Self::Codex => "Codex",
            Self::Claude => "Claude",
            Self::Trae => "Trae",
            Self::Opencode => "OpenCode",
            Self::Pi => "Pi",
            Self::Antigravity => "Antigravity",
            Self::Dsh => "DeepSeek Harness",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentEventType {
    SessionStart,
    Working,
    Activity,
    Permission,
    Stop,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgentEventReport {
    pub version: u32,
    pub event_id: String,
    pub agent: AgentKind,
    pub pane_id: String,
    pub tmux_session_id: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_label: Option<String>,
    pub agent_pid: u32,
    pub event: AgentEventType,
    pub occurred_at_unix_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason_category: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DetachedAgentEventReport {
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_pid: Option<u32>,
    pub event_id: String,
    pub agent: AgentKind,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_label: Option<String>,
    pub event: AgentEventType,
    pub occurred_at_unix_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason_category: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TmuxTarget {
    pub session_id: String,
    pub session_name: String,
    pub window_id: String,
    pub window_index: u32,
    pub window_name: String,
    pub pane_id: String,
    pub pane_index: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProcessFingerprint {
    pub pid: u32,
    pub started_at_ticks: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proc_start_ticks: Option<u64>,
    pub executable: String,
}

impl ProcessFingerprint {
    pub(crate) fn identity_ticks(&self) -> u64 {
        self.proc_start_ticks.unwrap_or(self.started_at_ticks)
    }

    pub(crate) fn checkpoint_key(&self) -> String {
        let clock = if self.proc_start_ticks.is_some() {
            "proc-"
        } else {
            ""
        };
        format!(
            "{}:{clock}{}:{}",
            self.pid,
            self.identity_ticks(),
            self.executable
        )
    }
}

impl PartialEq for ProcessFingerprint {
    fn eq(&self, other: &Self) -> bool {
        self.pid == other.pid
            && self.executable == other.executable
            && match (self.proc_start_ticks, other.proc_start_ticks) {
                (Some(left), Some(right)) => left == right,
                (None, None) => self.started_at_ticks == other.started_at_ticks,
                _ => false,
            }
    }
}

impl Eq for ProcessFingerprint {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttentionKind {
    Blocked,
    Done,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttentionEvent {
    pub id: String,
    pub kind: AttentionKind,
    pub seen: bool,
    pub since_unix_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attention_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seen_seq: Option<u64>,
}

fn is_zero_u64(value: &u64) -> bool {
    *value == 0
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentSnapshot {
    pub instance_id: String,
    pub kind: AgentKind,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direction_manual_title: Option<String>,
    // Only populated on the sidebar's private copy, never used for routing.
    #[serde(skip)]
    pub sidebar_tags: Vec<String>,
    #[serde(skip)]
    pub sidebar_subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_progress: Option<TaskProgress>,
    pub target: TmuxTarget,
    pub process: Option<ProcessFingerprint>,
    pub base_state: BaseState,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub background_tasks: u64,
    pub display_state: DisplayState,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub updated_at_unix_ms: u64,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub state_entered_at_unix_ms: u64,
    #[serde(default = "default_state_source")]
    pub state_source: StateSource,
    #[serde(default = "default_confidence")]
    pub confidence: StateConfidence,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimated_state: Option<BaseState>,
    #[serde(default = "default_hook_health")]
    pub hook_health: HookHealth,
    pub reason_category: Option<String>,
    pub attention: Option<AttentionEvent>,
    pub stale: bool,
    pub visible: bool,
    pub manifest_version: u32,
    pub rule_id: Option<String>,
    // Legacy wire name for the canonical foreground thread. A clear redraw
    // may supply a UUID prefix before a hook completes it; state_source and
    // hook_health still describe whether lifecycle authority came from hooks.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hook_session_id: Option<String>,
    // Lifecycle evidence for formal Workbench commands. The legacy hook
    // field can also display UI metadata, which cannot authorize a task.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verified_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relay_focus: Option<RelayFocus>,
    pub exited: bool,
    pub exited_at_unix_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conversations: Vec<ConversationSnapshot>,
}

impl AgentSnapshot {
    pub(crate) fn needs_hook_review(&self) -> bool {
        matches!(self.kind, AgentKind::Codex | AgentKind::Trae)
            && self.display_state == DisplayState::Blocked
            && self.reason_category.as_deref() == Some("hook_review")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskProgress {
    pub completed: u32,
    pub total: u32,
}

fn default_state_source() -> StateSource {
    StateSource::Screen
}
fn default_confidence() -> StateConfidence {
    StateConfidence::Low
}
fn default_hook_health() -> HookHealth {
    HookHealth::Missing
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConversationRole {
    Main,
    Side,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConversationSnapshot {
    pub id: String,
    pub role: ConversationRole,
    pub label: String,
    pub base_state: BaseState,
    pub display_state: DisplayState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason_category: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub active: bool,
    pub stale: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayFocus {
    pub remote_id: String,
    pub tmux_socket: String,
    pub session_id: String,
    pub pane_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Snapshot {
    pub schema_version: u32,
    pub server: String,
    pub generation: u64,
    pub observed_at_unix_ms: u64,
    pub sessions: Vec<SessionSnapshot>,
    pub agents: Vec<AgentSnapshot>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub clients: Vec<ClientSnapshot>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClientSnapshot {
    pub device_label: String,
    pub kind: String,
    pub capabilities: Vec<String>,
    pub presence: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment: Option<String>,
    pub focus: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_target: Option<TmuxTarget>,
    pub activity_unix_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionSnapshot {
    pub session_id: String,
    pub session_name: String,
    pub rollup_state: DisplayState,
    pub agent_count: usize,
    pub attention_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_path: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub active: bool,
    pub last_active_window_id: Option<String>,
    pub last_active_pane_id: Option<String>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

impl Snapshot {
    pub fn empty(server: impl Into<String>, observed_at_unix_ms: u64) -> Self {
        Self {
            schema_version: crate::SNAPSHOT_SCHEMA_VERSION,
            server: server.into(),
            generation: 0,
            observed_at_unix_ms,
            sessions: Vec::new(),
            agents: Vec::new(),
            clients: Vec::new(),
        }
    }
}

pub fn session_rollup<'a>(states: impl IntoIterator<Item = &'a DisplayState>) -> DisplayState {
    let mut best = DisplayState::Unknown;
    for state in states {
        if rank(*state) < rank(best) {
            best = *state;
        }
    }
    best
}

fn rank(state: DisplayState) -> u8 {
    match state {
        DisplayState::Blocked => 0,
        DisplayState::Done => 1,
        DisplayState::Working => 2,
        DisplayState::Background => 3,
        DisplayState::Idle => 4,
        DisplayState::Unknown => 5,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rollup_uses_attention_priority() {
        let states = [
            DisplayState::Idle,
            DisplayState::Working,
            DisplayState::Done,
        ];
        assert_eq!(session_rollup(states.iter()), DisplayState::Done);
    }

    #[test]
    fn snapshot_v1_matches_golden_and_accepts_additive_fields() {
        let golden = include_str!("../tests/golden/snapshot-v1.json");
        let snapshot: Snapshot = serde_json::from_str(golden).unwrap();
        assert_eq!(snapshot.schema_version, 1);
        assert_eq!(
            serde_json::to_string_pretty(&snapshot).unwrap() + "\n",
            golden
        );

        let mut value: serde_json::Value = serde_json::from_str(golden).unwrap();
        value["future_top_level"] = serde_json::json!(true);
        value["agents"][0]["future_agent_field"] = serde_json::json!("allowed");
        assert!(serde_json::from_value::<Snapshot>(value).is_ok());
    }
}
