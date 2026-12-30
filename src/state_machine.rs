use std::collections::HashMap;

use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::model::{
    AgentEventReport, AgentEventType, AgentKind, AgentSnapshot, AttentionEvent, AttentionKind,
    BaseState, DisplayState, HookHealth, ProcessFingerprint, StateConfidence, StateSource,
    TmuxTarget,
};

const IDLE_CONFIRMATIONS: u8 = 3;
const IDLE_MAX_DELAY_MS: u64 = 700;
const WORKING_CONFIRMATIONS: u8 = 3;
const WORKING_MAX_DELAY_MS: u64 = 700;
const TOMBSTONE_TTL_MS: u64 = 24 * 60 * 60 * 1_000;

#[derive(Debug, Clone)]
pub struct Observation {
    pub kind: AgentKind,
    pub target: TmuxTarget,
    pub process: ProcessFingerprint,
    pub label: String,
    pub state: BaseState,
    pub reason_category: Option<String>,
    pub rule_id: Option<String>,
    pub evidence: Option<Vec<u8>>,
    pub strong_visible_signal: bool,
    pub visible: bool,
    pub manifest_version: u32,
    pub hook_session_id: Option<String>,
    pub observed_at_ms: u64,
}

#[derive(Debug, Clone)]
struct Tracked {
    snapshot: AgentSnapshot,
    conversation_identity: Option<String>,
    previous_session_id: Option<String>,
    name_from_command: bool,
    confirmed_resume: bool,
    automatic_review_attention: Option<AttentionEvent>,
    idle_candidate_since: Option<u64>,
    idle_confirmations: u8,
    working_candidate_since: Option<u64>,
    working_confirmations: u8,
    stale_since: Option<u64>,
    reason_fingerprint: Option<[u8; 32]>,
    last_hook_at_ms: Option<u64>,
    last_hook_event_at_ms: u64,
    active_hook_session_id: Option<String>,
    conflict_since_ms: Option<u64>,
    display_candidate: Option<(BaseState, u64)>,
    confirmed_display: Option<BaseState>,
    seen_event_ids: Vec<String>,
    runtime_id: String,
    attention_seq: u64,
    seen_seq: u64,
}

impl Tracked {
    /// All foreground-session changes pass through here, regardless of whether
    /// they arrive from a lifecycle hook or a verified redraw in the same CLI.
    /// Keep every session-owned value together so projections cannot retain a
    /// name, progress or attention item belonging to the previous task.
    fn bind_session(&mut self, session: &str) {
        let initial_name = if self.active_hook_session_id.is_none() && self.name_from_command {
            self.snapshot.thread_name.clone()
        } else {
            None
        };
        if !self
            .active_hook_session_id
            .as_deref()
            .is_some_and(|active| same_session(active, session))
        {
            self.previous_session_id = self.active_hook_session_id.clone();
            if self.conversation_identity.is_none() {
                self.conversation_identity = self.active_hook_session_id.clone();
            }
            self.snapshot.thread_name = None;
            self.name_from_command = false;
            self.snapshot.label = format!("{:?}", self.snapshot.kind);
            self.snapshot.task_progress = None;
            self.snapshot.attention = None;
            self.snapshot.reason_category = None;
            self.snapshot.rule_id = None;
            self.reason_fingerprint = None;
            self.confirmed_resume = false;
            self.automatic_review_attention = None;
            self.seen_seq = self.attention_seq;
            self.conflict_since_ms = None;
            self.display_candidate = None;
            self.confirmed_display = None;
            self.idle_candidate_since = None;
            self.idle_confirmations = 0;
            self.working_candidate_since = None;
            self.working_confirmations = 0;
        }
        self.active_hook_session_id = Some(session.into());
        self.snapshot.hook_session_id = Some(session.into());
        self.snapshot.verified_session_id = Some(session.into());
        if let Some(name) = initial_name {
            // A CLI can name a discovered process before its first hook binds
            // the session. That initial binding is still the same task.
            self.name_from_command = true;
            self.snapshot.label = name.clone();
            self.snapshot.thread_name = Some(name);
        }
    }
}

#[derive(Debug, Default)]
pub struct StateMachine {
    agents: HashMap<String, Tracked>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RuntimeMetadata {
    pub runtime_id: String,
    pub attention_seq: u64,
    pub seen_seq: u64,
    pub state_entered_at_unix_ms: u64,
    pub hook_session_id: Option<String>,
    pub visible_session_id: Option<String>,
    pub previous_session_id: Option<String>,
    pub name_from_command: bool,
}

impl StateMachine {
    pub fn restore_checkpoint(
        &mut self,
        checkpoint: &crate::checkpoint::RuntimeCheckpoint,
        restored_at_ms: u64,
    ) -> bool {
        let exact = self.agents.iter().find_map(|(instance, tracked)| {
            tracked
                .snapshot
                .process
                .as_ref()
                .is_some_and(|process| process.checkpoint_key() == checkpoint.process_fingerprint)
                .then(|| instance.clone())
        });
        // Process start times can have one-second precision. Never let a
        // namespace-compatible fallback win over another agent's exact PID,
        // and never guess between agents launched in the same second.
        let instance = exact.or_else(|| {
            let mut candidates = self.agents.iter().filter_map(|(instance, tracked)| {
                tracked
                    .snapshot
                    .process
                    .as_ref()
                    .is_some_and(|process| {
                        let current = process.checkpoint_key();
                        stable_process_fingerprint(&current)
                            == stable_process_fingerprint(&checkpoint.process_fingerprint)
                    })
                    .then_some(instance)
            });
            let first = candidates.next()?;
            candidates.next().is_none().then(|| first.clone())
        });
        let Some(tracked) = instance.and_then(|instance| self.agents.get_mut(&instance)) else {
            return false;
        };
        let previous = match checkpoint.previous_state.as_str() {
            "working" => BaseState::Working,
            "blocked" => BaseState::Blocked,
            "idle" => BaseState::Idle,
            "unknown" => BaseState::Unknown,
            _ => return false,
        };
        // Never overwrite a live event that arrived during startup discovery.
        if tracked.last_hook_at_ms.is_some() {
            return true;
        }
        let hook_source = checkpoint.state_source.unwrap_or_else(|| {
            if checkpoint.hook_session_id.is_some() && previous != BaseState::Unknown {
                StateSource::Hook
            } else {
                StateSource::Screen
            }
        }) == StateSource::Hook
            && previous != BaseState::Unknown
            && checkpoint.hook_session_id.is_some();
        if checkpoint.state_entered_at_unix_ms > 0
            && (hook_source || tracked.snapshot.base_state == previous)
        {
            tracked.snapshot.state_entered_at_unix_ms = checkpoint.state_entered_at_unix_ms;
        }
        tracked.runtime_id = checkpoint.runtime_id.clone();
        tracked.attention_seq = checkpoint.attention_seq;
        tracked.seen_seq = checkpoint.seen_seq;
        tracked.active_hook_session_id = checkpoint.hook_session_id.clone();
        tracked.snapshot.hook_session_id = checkpoint.hook_session_id.clone();
        tracked.snapshot.verified_session_id = checkpoint.hook_session_id.clone();
        tracked.conversation_identity = checkpoint
            .visible_session_id
            .clone()
            .or_else(|| checkpoint.hook_session_id.clone());
        tracked.previous_session_id = checkpoint.previous_session_id.clone();
        tracked.name_from_command = checkpoint.name_from_command;
        tracked.snapshot.thread_name = checkpoint.thread_name.clone();
        if let Some(name) = &tracked.snapshot.thread_name {
            tracked.snapshot.label = name.clone();
        }
        tracked.last_hook_event_at_ms = checkpoint.last_hook_event_at_ms;
        tracked.seen_event_ids = checkpoint.hook_event_ids.clone();
        if !hook_source {
            // Legacy versions saved screen estimates (and capture failures) as
            // hook authority. Keep thread identity, but trust fresh discovery.
            tracked.snapshot.state_source = StateSource::Screen;
            tracked.snapshot.confidence = StateConfidence::Low;
            tracked.snapshot.hook_health = HookHealth::Missing;
            tracked.snapshot.attention = None;
            let old_display_state = tracked.snapshot.display_state;
            tracked.snapshot.display_state = display_for(tracked.snapshot.base_state);
            if tracked.snapshot.display_state != old_display_state {
                tracked.snapshot.updated_at_unix_ms = restored_at_ms;
                tracked.snapshot.state_entered_at_unix_ms = restored_at_ms;
            }
            return true;
        }
        tracked.snapshot.base_state = previous;
        tracked.snapshot.display_state = display_for(previous);
        tracked.snapshot.state_source = StateSource::Hook;
        tracked.snapshot.confidence = StateConfidence::High;
        tracked.snapshot.hook_health = HookHealth::Stale;
        tracked.snapshot.attention = if checkpoint.attention_seq > checkpoint.seen_seq {
            let kind = if previous == BaseState::Blocked {
                AttentionKind::Blocked
            } else if previous == BaseState::Idle {
                AttentionKind::Done
            } else {
                return true;
            };
            let event_id = format!("{}.{}", tracked.runtime_id, checkpoint.attention_seq);
            // Notification deadlines must not restart with the daemon. Old
            // checkpoints without an event timestamp keep the legacy fallback.
            let occurred_at_ms = checkpoint
                .pending
                .iter()
                .find(|event| event.id == event_id)
                .map(|event| event.created_unix_ms)
                .unwrap_or(restored_at_ms);
            Some(attention(
                &tracked.runtime_id,
                checkpoint.attention_seq,
                kind,
                false,
                occurred_at_ms,
            ))
        } else {
            None
        };
        refresh_attention_display(&mut tracked.snapshot);
        true
    }

    pub fn hook_replay_guard(&self, instance_id: &str) -> (u64, Vec<String>) {
        self.agents
            .get(instance_id)
            .map(|tracked| {
                (
                    tracked.last_hook_event_at_ms,
                    tracked.seen_event_ids.clone(),
                )
            })
            .unwrap_or_default()
    }

    pub fn checkpoint_metadata(&self, instance_id: &str) -> Option<RuntimeMetadata> {
        let tracked = self.agents.get(instance_id)?;
        Some(RuntimeMetadata {
            runtime_id: tracked.runtime_id.clone(),
            attention_seq: tracked.attention_seq,
            seen_seq: tracked.seen_seq,
            state_entered_at_unix_ms: tracked.snapshot.state_entered_at_unix_ms,
            hook_session_id: tracked.active_hook_session_id.clone(),
            visible_session_id: tracked.conversation_identity.clone(),
            previous_session_id: tracked.previous_session_id.clone(),
            name_from_command: tracked.name_from_command,
        })
    }

    pub fn observe(&mut self, observation: Observation) -> AgentSnapshot {
        let instance_id = instance_id(&observation.target.pane_id, &observation.process);
        let new_reason = reason_fingerprint(
            observation.reason_category.as_deref(),
            observation.rule_id.as_deref(),
            observation.evidence.as_deref(),
        );

        let tracked = self.agents.entry(instance_id.clone()).or_insert_with(|| {
            let runtime_id = Uuid::new_v4().to_string();
            let attention_seq = u64::from(observation.state == BaseState::Blocked);
            let attention = (observation.state == BaseState::Blocked).then(|| {
                attention(
                    &runtime_id,
                    attention_seq,
                    AttentionKind::Blocked,
                    observation.visible,
                    observation.observed_at_ms,
                )
            });
            Tracked {
                conversation_identity: None,
                previous_session_id: None,
                name_from_command: false,
                confirmed_resume: false,
                automatic_review_attention: None,
                snapshot: AgentSnapshot {
                    instance_id: instance_id.clone(),
                    kind: observation.kind,
                    label: observation.label.clone(),
                    thread_name: None,
                    direction_manual_title: None,
                    sidebar_tags: Vec::new(),
                    sidebar_subtitle: None,
                    task_progress: None,
                    target: observation.target.clone(),
                    process: Some(observation.process.clone()),
                    base_state: observation.state,
                    background_tasks: 0,
                    display_state: display_for(observation.state),
                    updated_at_unix_ms: observation.observed_at_ms,
                    state_entered_at_unix_ms: observation.observed_at_ms,
                    state_source: StateSource::Screen,
                    confidence: StateConfidence::Low,
                    estimated_state: Some(observation.state),
                    hook_health: HookHealth::Missing,
                    reason_category: observation.reason_category.clone(),
                    attention,
                    stale: false,
                    visible: observation.visible,
                    manifest_version: observation.manifest_version,
                    rule_id: observation.rule_id.clone(),
                    hook_session_id: observation.hook_session_id.clone(),
                    verified_session_id: None,
                    relay_focus: None,
                    exited: false,
                    exited_at_unix_ms: None,
                    conversations: Vec::new(),
                },
                idle_candidate_since: None,
                idle_confirmations: 0,
                working_candidate_since: None,
                working_confirmations: 0,
                stale_since: None,
                reason_fingerprint: new_reason,
                last_hook_at_ms: None,
                last_hook_event_at_ms: 0,
                active_hook_session_id: None,
                conflict_since_ms: None,
                display_candidate: None,
                confirmed_display: None,
                seen_event_ids: Vec::new(),
                runtime_id,
                attention_seq,
                seen_seq: u64::from(observation.state == BaseState::Blocked && observation.visible),
            }
        });

        let old_state = tracked.snapshot.base_state;
        let old_display_state = tracked.snapshot.display_state;
        let reason_changed = tracked.reason_fingerprint != new_reason;
        let mut publish_state = observation.state;

        if matches!(old_state, BaseState::Idle | BaseState::Unknown)
            && observation.state == BaseState::Working
            && !observation.strong_visible_signal
        {
            let since = tracked
                .working_candidate_since
                .get_or_insert(observation.observed_at_ms);
            tracked.working_confirmations = tracked.working_confirmations.saturating_add(1);
            if tracked.working_confirmations < WORKING_CONFIRMATIONS
                && observation.observed_at_ms.saturating_sub(*since) < WORKING_MAX_DELAY_MS
            {
                publish_state = old_state;
            }
        } else {
            tracked.working_candidate_since = None;
            tracked.working_confirmations = 0;
        }

        if old_state == BaseState::Working
            && observation.state == BaseState::Idle
            && !observation.strong_visible_signal
        {
            let since = tracked
                .idle_candidate_since
                .get_or_insert(observation.observed_at_ms);
            tracked.idle_confirmations = tracked.idle_confirmations.saturating_add(1);
            if tracked.idle_confirmations < IDLE_CONFIRMATIONS
                && observation.observed_at_ms.saturating_sub(*since) < IDLE_MAX_DELAY_MS
            {
                publish_state = BaseState::Working;
            }
        } else {
            tracked.idle_candidate_since = None;
            tracked.idle_confirmations = 0;
        }

        let stable_done = old_state == BaseState::Working && publish_state == BaseState::Idle;
        let new_blocked = publish_state == BaseState::Blocked
            && (old_state != BaseState::Blocked || reason_changed);

        tracked.snapshot.kind = observation.kind;
        tracked.snapshot.label = tracked
            .snapshot
            .thread_name
            .clone()
            .unwrap_or(observation.label);
        tracked.snapshot.target = observation.target;
        tracked.snapshot.process = Some(observation.process);
        tracked.snapshot.visible = observation.visible;
        tracked.snapshot.stale = false;
        tracked.stale_since = None;
        tracked.snapshot.manifest_version = observation.manifest_version;
        tracked.snapshot.hook_session_id = tracked
            .active_hook_session_id
            .clone()
            .or(observation.hook_session_id);

        if publish_state != BaseState::Working || observation.state != BaseState::Idle {
            tracked.snapshot.base_state = publish_state;
            tracked.snapshot.display_state = display_for(publish_state);
            tracked.snapshot.reason_category = observation.reason_category;
            tracked.snapshot.rule_id = observation.rule_id;
            tracked.reason_fingerprint = new_reason;
        }

        let stale_attention = tracked.snapshot.attention.as_ref().is_some_and(|event| {
            matches!(
                (event.kind, publish_state),
                (AttentionKind::Blocked, state) if state != BaseState::Blocked
            ) || matches!(
                (event.kind, publish_state),
                (AttentionKind::Done, state) if state != BaseState::Idle
            )
        });
        if stale_attention {
            tracked.snapshot.attention = None;
        }

        if stable_done {
            if observation.visible {
                tracked.snapshot.display_state = DisplayState::Idle;
                tracked.snapshot.attention = None;
            } else {
                tracked.snapshot.display_state = DisplayState::Done;
                tracked.attention_seq = tracked.attention_seq.saturating_add(1);
                tracked.snapshot.attention = Some(attention(
                    &tracked.runtime_id,
                    tracked.attention_seq,
                    AttentionKind::Done,
                    false,
                    observation.observed_at_ms,
                ));
            }
            tracked.idle_candidate_since = None;
            tracked.idle_confirmations = 0;
        } else if new_blocked {
            tracked.attention_seq = tracked.attention_seq.saturating_add(1);
            tracked.snapshot.attention = Some(attention(
                &tracked.runtime_id,
                tracked.attention_seq,
                AttentionKind::Blocked,
                observation.visible,
                observation.observed_at_ms,
            ));
        } else if observation.visible {
            if let Some(event) = &mut tracked.snapshot.attention {
                event.seen = true;
                tracked.seen_seq = event.attention_seq.unwrap_or(tracked.attention_seq);
                event.seen_seq = Some(tracked.seen_seq);
            }
        }

        refresh_attention_display(&mut tracked.snapshot);
        if tracked.snapshot.display_state != old_display_state {
            tracked.snapshot.updated_at_unix_ms = observation.observed_at_ms;
            tracked.snapshot.state_entered_at_unix_ms = observation.observed_at_ms;
        }

        tracked.snapshot.clone()
    }

    /// Screen/title evidence is deliberately non-authoritative. It can render
    /// a dim estimate, but can never create blocked/done attention.
    pub fn observe_estimate(&mut self, observation: Observation) -> AgentSnapshot {
        let instance_id = instance_id(&observation.target.pane_id, &observation.process);
        let has_hook = self
            .agents
            .get(&instance_id)
            .is_some_and(|tracked| tracked.snapshot.state_source == StateSource::Hook);
        if !has_hook {
            let (attention_seq, seen_seq) = self
                .agents
                .get(&instance_id)
                .map(|tracked| (tracked.attention_seq, tracked.seen_seq))
                .unwrap_or_default();
            let snapshot = self.observe(observation.clone());
            let tracked = self
                .agents
                .get_mut(&snapshot.instance_id)
                .expect("just observed");
            let old_display_state = tracked.snapshot.display_state;
            tracked.attention_seq = attention_seq;
            tracked.seen_seq = seen_seq;
            tracked.snapshot.state_source = StateSource::Screen;
            tracked.snapshot.confidence = StateConfidence::Low;
            tracked.snapshot.estimated_state = Some(observation.state);
            tracked.snapshot.hook_health = HookHealth::Missing;
            tracked.snapshot.attention = None;
            tracked.snapshot.display_state = display_for(tracked.snapshot.base_state);
            if tracked.snapshot.display_state != old_display_state {
                tracked.snapshot.updated_at_unix_ms = observation.observed_at_ms;
                tracked.snapshot.state_entered_at_unix_ms = observation.observed_at_ms;
            }
            return tracked.snapshot.clone();
        }

        let tracked = self.agents.get_mut(&instance_id).expect("hook tracked");
        let old_display_state = tracked.snapshot.display_state;
        let observed_at_ms = observation.observed_at_ms;
        tracked.snapshot.label = tracked
            .snapshot
            .thread_name
            .clone()
            .unwrap_or(observation.label);
        tracked.snapshot.target = observation.target;
        tracked.snapshot.process = Some(observation.process);
        tracked.snapshot.visible = observation.visible;
        tracked.snapshot.estimated_state = Some(observation.state);
        // Keep the last confirmed display through repaint/capture gaps. New
        // strong evidence must remain stable before replacing it.
        let candidate = (observation.strong_visible_signal
            && observation.state != BaseState::Unknown
            && observation.state != tracked.snapshot.base_state)
            .then_some(observation.state);
        if tracked.display_candidate.map(|(state, _)| state) != candidate {
            tracked.display_candidate = candidate.map(|state| (state, observation.observed_at_ms));
        }
        // A confirmed screen override is only useful while the current screen
        // observation still disagrees with the hook state.  Do not let a
        // stale spinner keep an idle pane displayed as working after the
        // screen has returned to the canonical state; the matching estimate
        // may be weak (for example, Codex's title-only idle rule).
        if observation.state == tracked.snapshot.base_state {
            tracked.confirmed_display = None;
            tracked.snapshot.rule_id = observation.rule_id.clone();
        }
        tracked.snapshot.display_state = display_for(
            tracked
                .confirmed_display
                .unwrap_or(tracked.snapshot.base_state),
        );
        refresh_attention_display(&mut tracked.snapshot);
        // Permission hooks describe the pending request, not who is reviewing
        // it. Keep that lifecycle fact, but don't present automated work as a
        // request for human input. Restore its attention if a human prompt follows.
        if tracked.snapshot.kind == AgentKind::Codex
            && tracked.snapshot.base_state == BaseState::Blocked
        {
            if (observation.rule_id.as_deref() == Some("codex-automatic-approval-review")
                && observation.state == BaseState::Working)
                || (tracked.automatic_review_attention.is_some()
                    && observation.state != BaseState::Blocked
                    && observation.rule_id.as_deref() != Some("codex-queued-question-idle"))
            {
                if tracked.automatic_review_attention.is_none() {
                    tracked.automatic_review_attention = tracked.snapshot.attention.take();
                }
                tracked.snapshot.display_state = DisplayState::Working;
                tracked.conflict_since_ms = None;
                if tracked.snapshot.display_state != old_display_state {
                    tracked.snapshot.updated_at_unix_ms = observed_at_ms;
                    tracked.snapshot.state_entered_at_unix_ms = observed_at_ms;
                }
                return tracked.snapshot.clone();
            }
            if tracked.confirmed_display.is_none() {
                tracked.snapshot.display_state = DisplayState::Blocked;
            }
            if let Some(attention) = tracked.automatic_review_attention.take() {
                tracked.snapshot.attention = Some(attention);
            }
        }
        if observation.state != tracked.snapshot.base_state || tracked.confirmed_display.is_some() {
            let since = *tracked
                .conflict_since_ms
                .get_or_insert(observation.observed_at_ms);
            if observation.observed_at_ms.saturating_sub(since) >= 3_000 {
                tracked.snapshot.hook_health = HookHealth::Conflict;
                // Screen may only revoke an obsolete attention item after the
                // same continuous conflict window. It never manufactures a
                // replacement or changes canonical lifecycle.
                if tracked.snapshot.attention.as_ref().is_some_and(|event| {
                    event.kind == AttentionKind::Blocked && observation.state != BaseState::Blocked
                }) {
                    tracked.snapshot.attention = None;
                }
            }
        } else {
            tracked.conflict_since_ms = None;
            tracked.snapshot.hook_health = HookHealth::Healthy;
        }
        if let Some((state, since)) = tracked.display_candidate {
            if observation.observed_at_ms.saturating_sub(since) >= 3_000 {
                tracked.confirmed_display = Some(state);
                tracked.snapshot.display_state = display_for(state);
                tracked.snapshot.rule_id = observation.rule_id;
            }
        }
        if tracked.snapshot.display_state != old_display_state {
            tracked.snapshot.updated_at_unix_ms = observed_at_ms;
            tracked.snapshot.state_entered_at_unix_ms = observed_at_ms;
        }
        tracked.snapshot.clone()
    }

    pub fn report_event(
        &mut self,
        instance_id: &str,
        report: &AgentEventReport,
        visible: bool,
    ) -> Result<AgentSnapshot, String> {
        let tracked = self
            .agents
            .get_mut(instance_id)
            .ok_or("agent instance not found")?;
        if tracked
            .seen_event_ids
            .iter()
            .any(|id| id == &report.event_id)
        {
            return Ok(tracked.snapshot.clone());
        }
        if report.occurred_at_unix_ms < tracked.last_hook_event_at_ms {
            return Err("out-of-order event".into());
        }
        let activates = matches!(
            report.event,
            AgentEventType::SessionStart | AgentEventType::Working
        );
        // Hooks are best-effort. If SessionStart/UserPromptSubmit was missed
        // (for example while the daemon was recovering from ENOSPC), the next
        // activity event is still sufficient to establish the initial thread
        // binding. Once bound, non-activating events remain unable to switch
        // the foreground thread.
        if activates || tracked.active_hook_session_id.is_none() {
            tracked.bind_session(&report.session_id);
        } else if tracked
            .active_hook_session_id
            .as_deref()
            .is_some_and(|active| same_session(active, &report.session_id))
        {
            // Complete an OSC UUID prefix without resetting the fresh task.
            tracked.bind_session(&report.session_id);
        } else {
            return Err("event is not for the active foreground session".into());
        }
        tracked.seen_event_ids.push(report.event_id.clone());
        if tracked.seen_event_ids.len() > 128 {
            tracked.seen_event_ids.drain(..64);
        }
        tracked.last_hook_at_ms = Some(report.occurred_at_unix_ms);
        tracked.last_hook_event_at_ms = report.occurred_at_unix_ms;
        tracked.snapshot.hook_session_id = Some(report.session_id.clone());
        if let Some(label) = report
            .session_label
            .as_ref()
            .filter(|_| !tracked.name_from_command)
        {
            tracked.snapshot.label = label.clone();
            tracked.snapshot.thread_name = Some(label.clone());
        }
        tracked.snapshot.state_source = StateSource::Hook;
        tracked.snapshot.confidence = StateConfidence::High;
        tracked.snapshot.hook_health = HookHealth::Healthy;
        tracked.conflict_since_ms = None;
        tracked.display_candidate = None;
        tracked.confirmed_display = None;
        tracked.snapshot.visible = visible;
        tracked.snapshot.exited = false;
        tracked.snapshot.exited_at_unix_ms = None;
        tracked.snapshot.updated_at_unix_ms = report.occurred_at_unix_ms;

        let next = match report.event {
            AgentEventType::SessionStart | AgentEventType::Working | AgentEventType::Activity => {
                BaseState::Working
            }
            AgentEventType::Permission => BaseState::Blocked,
            AgentEventType::Stop => BaseState::Idle,
            AgentEventType::Error => BaseState::Working,
        };
        let old = tracked.snapshot.base_state;
        let old_display_state = tracked.snapshot.display_state;
        tracked.automatic_review_attention = None;
        tracked.snapshot.base_state = next;
        tracked.snapshot.display_state = display_for(next);
        tracked.snapshot.reason_category = report.reason_category.clone();
        tracked.snapshot.rule_id = None;
        if next != BaseState::Blocked
            && tracked
                .snapshot
                .attention
                .as_ref()
                .is_some_and(|e| e.kind == AttentionKind::Blocked)
        {
            tracked.snapshot.attention = None;
        }
        match report.event {
            AgentEventType::Permission => {
                tracked.attention_seq = tracked.attention_seq.saturating_add(1);
                tracked.snapshot.attention = Some(attention(
                    &tracked.runtime_id,
                    tracked.attention_seq,
                    AttentionKind::Blocked,
                    visible,
                    report.occurred_at_unix_ms,
                ));
            }
            AgentEventType::Stop if old != BaseState::Idle => {
                if visible {
                    tracked.snapshot.attention = None;
                } else {
                    tracked.snapshot.display_state = DisplayState::Done;
                    tracked.attention_seq = tracked.attention_seq.saturating_add(1);
                    tracked.snapshot.attention = Some(attention(
                        &tracked.runtime_id,
                        tracked.attention_seq,
                        AttentionKind::Done,
                        false,
                        report.occurred_at_unix_ms,
                    ));
                }
            }
            AgentEventType::Error => {}
            _ => {}
        }
        refresh_attention_display(&mut tracked.snapshot);
        if tracked.snapshot.display_state != old_display_state {
            tracked.snapshot.state_entered_at_unix_ms = report.occurred_at_unix_ms;
        }
        let snapshot = tracked.snapshot.clone();
        // A resumed conversation is the same task even when a theme refresh
        // replaced its process. Only authoritative hooks establish continuity;
        // pane titles and cached metadata may still describe the old thread.
        self.agents.retain(|id, previous| {
            id == instance_id
                || !previous.snapshot.exited
                || previous.snapshot.kind != snapshot.kind
                || previous.snapshot.target.pane_id != snapshot.target.pane_id
                || previous.snapshot.target.session_id != snapshot.target.session_id
                || previous.snapshot.hook_session_id != snapshot.hook_session_id
        });
        Ok(snapshot)
    }

    /// Only a successful capture clears capture health; hooks and cached title
    /// estimates do not prove that the capture path has recovered.
    pub fn mark_capture_success(&mut self, instance_id: &str) {
        if let Some(tracked) = self.agents.get_mut(instance_id) {
            tracked.snapshot.stale = false;
            tracked.stale_since = None;
        }
    }

    pub fn mark_capture_failure(
        &mut self,
        instance_id: &str,
        now_ms: u64,
        stale_grace_ms: u64,
    ) -> Option<AgentSnapshot> {
        let tracked = self.agents.get_mut(instance_id)?;
        let stale_since = *tracked.stale_since.get_or_insert(now_ms);
        tracked.snapshot.stale = true;
        tracked.display_candidate = None;
        if tracked.snapshot.state_source != StateSource::Hook
            && now_ms.saturating_sub(stale_since) >= stale_grace_ms
        {
            let old_display_state = tracked.snapshot.display_state;
            tracked.snapshot.base_state = BaseState::Unknown;
            tracked.snapshot.display_state = DisplayState::Unknown;
            tracked.snapshot.updated_at_unix_ms = now_ms;
            if old_display_state != DisplayState::Unknown {
                tracked.snapshot.state_entered_at_unix_ms = now_ms;
            }
            tracked.snapshot.reason_category = None;
            tracked.snapshot.rule_id = None;
            tracked.snapshot.attention = None;
        }
        Some(tracked.snapshot.clone())
    }

    pub fn process_exited(&mut self, instance_id: &str, now_ms: u64) -> Option<AgentSnapshot> {
        self.retire_resumed_completions();
        let previous = self.agents.get(instance_id)?;
        if self
            .agents
            .iter()
            .any(|(id, current)| id != instance_id && resumed_same_conversation(previous, current))
        {
            self.agents.remove(instance_id);
            return None;
        }
        let old = &self.agents.get(instance_id)?.snapshot;
        // Handle the reverse ordering too: the replacement may have already
        // bound its session before the old process disappearance is published.
        if old.hook_session_id.is_some()
            && self.agents.iter().any(|(id, tracked)| {
                id != instance_id
                    && !tracked.snapshot.exited
                    && tracked.snapshot.state_source == StateSource::Hook
                    && tracked.snapshot.kind == old.kind
                    && tracked.snapshot.target.pane_id == old.target.pane_id
                    && tracked.snapshot.target.session_id == old.target.session_id
                    && tracked.snapshot.hook_session_id == old.hook_session_id
            })
        {
            self.agents.remove(instance_id);
            return None;
        }
        let pane_id = self
            .agents
            .get(instance_id)?
            .snapshot
            .target
            .pane_id
            .clone();
        // A TUI may replace its foreground process more than once while keeping
        // the same pane. The user completed one pane, not one task per PID, so
        // retain only the newest unread completion for that pane.
        self.agents.retain(|id, tracked| {
            id == instance_id
                || !tracked.snapshot.exited
                || tracked.snapshot.target.pane_id != pane_id
        });
        let tracked = self.agents.get_mut(instance_id)?;
        let old_display_state = tracked.snapshot.display_state;
        tracked.snapshot.exited = true;
        tracked.snapshot.exited_at_unix_ms = Some(now_ms);
        tracked.snapshot.updated_at_unix_ms = now_ms;
        if old_display_state != DisplayState::Done {
            tracked.snapshot.state_entered_at_unix_ms = now_ms;
        }
        tracked.snapshot.process = None;
        tracked.snapshot.base_state = BaseState::Idle;
        tracked.snapshot.display_state = DisplayState::Done;
        tracked.snapshot.state_source = StateSource::Process;
        tracked.snapshot.confidence = StateConfidence::High;
        tracked.attention_seq = tracked.attention_seq.saturating_add(1);
        tracked.snapshot.attention = Some(attention(
            &tracked.runtime_id,
            tracked.attention_seq,
            AttentionKind::Done,
            tracked.snapshot.visible,
            now_ms,
        ));
        Some(tracked.snapshot.clone())
    }

    /// A bound CLI can redraw a cleared thread before its first prompt emits a
    /// hook. Publish that identity through the same transition as hooks, using
    /// screen estimates until the new thread supplies lifecycle authority.
    /// An unbound replacement process may only inherit the previous OSC title.
    pub fn observe_codex_identity(
        &mut self,
        instance_id: &str,
        title: &str,
        resume: Option<&str>,
    ) -> Option<AgentSnapshot> {
        self.observe_codex_identity_inner(instance_id, title, resume, None)
    }

    pub fn observe_codex_identity_at(
        &mut self,
        instance_id: &str,
        title: &str,
        resume: Option<&str>,
        observed_at_ms: u64,
    ) -> Option<AgentSnapshot> {
        self.observe_codex_identity_inner(instance_id, title, resume, Some(observed_at_ms))
    }

    fn observe_codex_identity_inner(
        &mut self,
        instance_id: &str,
        title: &str,
        resume: Option<&str>,
        observed_at_ms: Option<u64>,
    ) -> Option<AgentSnapshot> {
        let tracked = self.agents.get_mut(instance_id)?;
        if tracked.snapshot.kind != AgentKind::Codex || tracked.snapshot.exited {
            return None;
        }
        let identity = codex_title_identity(title);
        if tracked.confirmed_resume
            && tracked.snapshot.verified_session_id != tracked.active_hook_session_id
        {
            // A launch argument is only evidence while the same live TUI
            // displays the requested thread. Never carry it through a switch.
            tracked.snapshot.verified_session_id = tracked.active_hook_session_id.clone();
            tracked.confirmed_resume = false;
        }
        let Some(identity) = identity else {
            return Some(tracked.snapshot.clone());
        };
        let old_display_state = tracked.snapshot.display_state;
        let remembered = tracked
            .conversation_identity
            .as_deref()
            .or(tracked.active_hook_session_id.as_deref());
        let changed = remembered.is_some_and(|previous| !same_session(previous, identity));
        // Several hooks can arrive before tmux's next inventory scan. While
        // waiting for the current thread's first redraw, a delayed redraw of
        // the immediately preceding hooked thread is still stale evidence.
        let pending_redraw = remembered
            .zip(tracked.active_hook_session_id.as_deref())
            .is_some_and(|(visible, active)| !same_session(visible, active));
        let delayed_previous = pending_redraw
            && tracked
                .previous_session_id
                .as_deref()
                .is_some_and(|previous| same_session(previous, identity));
        if changed
            && !delayed_previous
            && tracked.active_hook_session_id.is_some()
            && !tracked
                .active_hook_session_id
                .as_deref()
                .is_some_and(|active| same_session(active, identity))
        {
            tracked.bind_session(identity);
            tracked.last_hook_at_ms = None;
            tracked.snapshot.base_state = tracked
                .snapshot
                .estimated_state
                .unwrap_or(BaseState::Unknown);
            tracked.snapshot.display_state = display_for(tracked.snapshot.base_state);
            tracked.snapshot.state_source = StateSource::Screen;
            tracked.snapshot.confidence = StateConfidence::Low;
            tracked.snapshot.hook_health = HookHealth::Missing;
        }
        if tracked.snapshot.display_state != old_display_state {
            if let Some(at_ms) = observed_at_ms {
                tracked.snapshot.updated_at_unix_ms = at_ms;
                tracked.snapshot.state_entered_at_unix_ms = at_ms;
            }
        }
        tracked.conversation_identity = Some(identity.to_owned());
        tracked.confirmed_resume = resume.is_some_and(|id| id.starts_with(identity))
            && tracked
                .snapshot
                .hook_session_id
                .as_deref()
                .is_none_or(|id| id.starts_with(identity));
        if tracked.confirmed_resume {
            tracked.snapshot.verified_session_id = resume.map(str::to_owned);
        }
        let snapshot = tracked.snapshot.clone();
        self.retire_resumed_completions();
        Some(snapshot)
    }

    fn retire_resumed_completions(&mut self) {
        let obsolete: Vec<_> = self
            .agents
            .iter()
            .filter(|(_, previous)| {
                previous.snapshot.exited
                    && self
                        .agents
                        .values()
                        .any(|current| resumed_same_conversation(previous, current))
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in obsolete {
            self.agents.remove(&id);
        }
    }

    pub fn acknowledge(&mut self, event_id: &str, now_ms: u64) -> bool {
        for tracked in self.agents.values_mut() {
            if let Some(event) = &mut tracked.snapshot.attention {
                if event.id == event_id {
                    let old_display_state = tracked.snapshot.display_state;
                    event.seen = true;
                    tracked.seen_seq = event.attention_seq.unwrap_or(tracked.attention_seq);
                    event.seen_seq = Some(tracked.seen_seq);
                    refresh_attention_display(&mut tracked.snapshot);
                    if tracked.snapshot.display_state != old_display_state {
                        tracked.snapshot.updated_at_unix_ms = now_ms;
                        tracked.snapshot.state_entered_at_unix_ms = now_ms;
                    }
                    return true;
                }
            }
        }
        false
    }

    pub fn set_visibility(
        &mut self,
        instance_id: &str,
        visible: bool,
        now_ms: u64,
    ) -> Option<AgentSnapshot> {
        let tracked = self.agents.get_mut(instance_id)?;
        let old_display_state = tracked.snapshot.display_state;
        tracked.snapshot.visible = visible;
        if visible {
            if let Some(event) = &mut tracked.snapshot.attention {
                event.seen = true;
                tracked.seen_seq = event.attention_seq.unwrap_or(tracked.attention_seq);
                event.seen_seq = Some(tracked.seen_seq);
            }
        }
        refresh_attention_display(&mut tracked.snapshot);
        if tracked.snapshot.display_state != old_display_state {
            tracked.snapshot.updated_at_unix_ms = now_ms;
            tracked.snapshot.state_entered_at_unix_ms = now_ms;
        }
        Some(tracked.snapshot.clone())
    }

    pub fn prune_tombstones(&mut self, now_ms: u64) {
        self.agents.retain(|_, tracked| {
            if !tracked.snapshot.exited {
                return true;
            }
            let seen = tracked
                .snapshot
                .attention
                .as_ref()
                .is_none_or(|event| event.seen);
            let expired = tracked
                .snapshot
                .exited_at_unix_ms
                .is_some_and(|exited| now_ms.saturating_sub(exited) >= TOMBSTONE_TTL_MS);
            !seen && !expired
        });
    }

    pub(crate) fn process(&self, instance_id: &str) -> Option<&ProcessFingerprint> {
        self.agents.get(instance_id)?.snapshot.process.as_ref()
    }

    pub fn snapshots(&self) -> Vec<AgentSnapshot> {
        let mut values: Vec<_> = self
            .agents
            .values()
            .map(|item| item.snapshot.clone())
            .collect();
        values.sort_by(|a, b| stable_order_key(a).cmp(&stable_order_key(b)));
        values
    }

    pub fn set_task_progress(
        &mut self,
        instance: &str,
        progress: Option<crate::model::TaskProgress>,
    ) -> Option<AgentSnapshot> {
        let tracked = self.agents.get_mut(instance)?;
        tracked.snapshot.task_progress = progress;
        Some(tracked.snapshot.clone())
    }

    pub fn has_pending_codex_permission(&self, pane_id: &str) -> bool {
        self.agents.values().any(|tracked| {
            tracked.snapshot.target.pane_id == pane_id
                && tracked.snapshot.kind == AgentKind::Codex
                && tracked.snapshot.base_state == BaseState::Blocked
                && !tracked.snapshot.exited
        })
    }

    pub fn set_thread_name(&mut self, instance: &str, name: String) -> Option<AgentSnapshot> {
        let tracked = self.agents.get_mut(instance)?;
        if tracked.name_from_command {
            return Some(tracked.snapshot.clone());
        }
        tracked.snapshot.label = name.clone();
        tracked.snapshot.thread_name = Some(name);
        Some(tracked.snapshot.clone())
    }

    pub fn set_task_name(&mut self, instance: &str, name: String) -> Option<AgentSnapshot> {
        let tracked = self.agents.get_mut(instance)?;
        tracked.name_from_command = true;
        tracked.snapshot.label = name.clone();
        tracked.snapshot.thread_name = Some(name.clone());
        let window_id = tracked.snapshot.target.window_id.clone();
        for tracked in self.agents.values_mut() {
            if tracked.snapshot.target.window_id == window_id {
                tracked.snapshot.target.window_name = name.clone();
            }
        }
        Some(self.agents.get(instance)?.snapshot.clone())
    }

    pub fn retarget(&mut self, target: &TmuxTarget) {
        for tracked in self.agents.values_mut() {
            if !tracked.snapshot.exited && tracked.snapshot.target.pane_id == target.pane_id {
                tracked.snapshot.target = target.clone();
            }
        }
    }

    pub fn next_attention(&self) -> Option<&AttentionEvent> {
        self.agents
            .values()
            .filter_map(|tracked| tracked.snapshot.attention.as_ref())
            .filter(|event| !event.seen)
            .min_by_key(|event| {
                let priority = match event.kind {
                    AttentionKind::Blocked => 0,
                    AttentionKind::Done => 1,
                };
                (priority, event.since_unix_ms)
            })
    }

    pub fn next_attention_agent(&self) -> Option<AgentSnapshot> {
        self.agents
            .values()
            .filter(|tracked| {
                tracked
                    .snapshot
                    .attention
                    .as_ref()
                    .is_some_and(|event| !event.seen)
            })
            .min_by_key(|tracked| {
                let event = tracked.snapshot.attention.as_ref().expect("filtered");
                let priority = match event.kind {
                    AttentionKind::Blocked => 0,
                    AttentionKind::Done => 1,
                };
                (priority, event.since_unix_ms)
            })
            .map(|tracked| tracked.snapshot.clone())
    }
}

fn stable_process_fingerprint(fingerprint: &str) -> &str {
    fingerprint
        .split_once(':')
        .map_or(fingerprint, |(_, stable)| stable)
}

fn attention(
    runtime_id: &str,
    sequence: u64,
    kind: AttentionKind,
    seen: bool,
    since_unix_ms: u64,
) -> AttentionEvent {
    AttentionEvent {
        id: format!("{runtime_id}.{sequence}"),
        kind,
        seen,
        since_unix_ms,
        attention_seq: Some(sequence),
        seen_seq: seen.then_some(sequence),
    }
}

fn display_for(state: BaseState) -> DisplayState {
    match state {
        BaseState::Working => DisplayState::Working,
        BaseState::Blocked => DisplayState::Blocked,
        BaseState::Idle => DisplayState::Idle,
        BaseState::Unknown => DisplayState::Unknown,
    }
}

fn refresh_attention_display(snapshot: &mut AgentSnapshot) {
    let unseen_done = snapshot
        .attention
        .as_ref()
        .is_some_and(|event| event.kind == AttentionKind::Done && !event.seen);
    if snapshot.base_state == BaseState::Idle
        && unseen_done
        && matches!(
            snapshot.display_state,
            DisplayState::Idle | DisplayState::Done
        )
    {
        snapshot.display_state = DisplayState::Done;
    } else if snapshot.display_state == DisplayState::Done {
        snapshot.display_state = display_for(snapshot.base_state);
    }
}

pub(crate) fn codex_title_identity(title: &str) -> Option<&str> {
    if !title.starts_with("codex | ") {
        return None;
    }
    let id = title
        .rsplit(" | ")
        .next()?
        .trim_end_matches("...")
        .trim_end_matches('…');
    // Codex titles retain at least 24 hexadecimal digits of the UUID.
    if !(29..=36).contains(&id.len())
        || !id.bytes().enumerate().all(|(i, byte)| {
            if [8, 13, 18, 23].contains(&i) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()
            }
        })
    {
        return None;
    }
    Some(id)
}

fn same_session(first: &str, second: &str) -> bool {
    first == second
        || (first.len() >= 29
            && second.len() >= 29
            && (first.starts_with(second) || second.starts_with(first)))
}

fn resumed_same_conversation(previous: &Tracked, current: &Tracked) -> bool {
    let old_id = previous
        .snapshot
        .hook_session_id
        .as_deref()
        .or(previous.conversation_identity.as_deref());
    let new_id = current.conversation_identity.as_deref();
    previous.snapshot.kind == AgentKind::Codex
        && current.snapshot.kind == AgentKind::Codex
        && !current.snapshot.exited
        && current.confirmed_resume
        && previous.snapshot.target.pane_id == current.snapshot.target.pane_id
        && previous.snapshot.target.session_id == current.snapshot.target.session_id
        && old_id.zip(new_id).is_some_and(|(old, new)| {
            old.len() >= 29 && new.len() >= 29 && (old.starts_with(new) || new.starts_with(old))
        })
}

pub(crate) fn instance_id(pane_id: &str, process: &ProcessFingerprint) -> String {
    let mut hash = Sha256::new();
    hash.update(pane_id.as_bytes());
    hash.update(process.pid.to_le_bytes());
    if process.proc_start_ticks.is_some() {
        hash.update(b"proc-");
    }
    hash.update(process.identity_ticks().to_le_bytes());
    hash.update(process.executable.as_bytes());
    format!("agent-{:x}", hash.finalize())[..30].to_owned()
}

fn reason_fingerprint(
    category: Option<&str>,
    rule_id: Option<&str>,
    evidence: Option<&[u8]>,
) -> Option<[u8; 32]> {
    if category.is_none() && rule_id.is_none() && evidence.is_none() {
        return None;
    }
    let mut hash = Sha256::new();
    hash.update(category.unwrap_or_default().as_bytes());
    hash.update([0]);
    hash.update(rule_id.unwrap_or_default().as_bytes());
    hash.update([0]);
    hash.update(evidence.unwrap_or_default());
    Some(hash.finalize().into())
}

fn stable_order_key(agent: &AgentSnapshot) -> (u64, u32, u32) {
    (
        agent
            .target
            .session_id
            .get(1..)
            .and_then(|digits| digits.parse().ok())
            .unwrap_or(u64::MAX),
        agent.target.window_index,
        agent.target.pane_index,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn observation(state: BaseState, now: u64) -> Observation {
        Observation {
            kind: AgentKind::Codex,
            target: TmuxTarget {
                session_id: "$1".into(),
                session_name: "task".into(),
                window_id: "@1".into(),
                window_index: 0,
                window_name: "agent".into(),
                pane_id: "%1".into(),
                pane_index: 0,
            },
            process: ProcessFingerprint {
                pid: 100,
                started_at_ticks: 9,
                proc_start_ticks: None,
                executable: "codex".into(),
            },
            label: "task".into(),
            state,
            reason_category: None,
            rule_id: None,
            evidence: None,
            strong_visible_signal: false,
            visible: false,
            manifest_version: 1,
            hook_session_id: None,
            observed_at_ms: now,
        }
    }

    #[test]
    fn display_metadata_does_not_establish_a_formal_agent_session() {
        let mut machine = StateMachine::default();
        let mut update = observation(BaseState::Idle, 0);
        update.hook_session_id = Some("display-only".into());
        let agent = machine.observe(update);
        assert_eq!(agent.hook_session_id.as_deref(), Some("display-only"));
        assert!(agent.verified_session_id.is_none());

        let event = event(
            "trusted-event",
            "live-session",
            AgentEventType::SessionStart,
            10,
        );
        let updated = machine
            .report_event(&agent.instance_id, &event, false)
            .unwrap();
        assert_eq!(updated.verified_session_id.as_deref(), Some("live-session"));
    }

    #[test]
    fn codex_resume_requires_a_matching_redraw_and_follows_thread_changes() {
        let mut machine = StateMachine::default();
        let agent = machine.observe(observation(BaseState::Idle, 0));
        let original = "01a153e9-75cb-7151-99f4-2ab4d9ffeed7";
        let mut show = |title| {
            machine
                .observe_codex_identity_at(&agent.instance_id, title, Some(original), 1)
                .unwrap()
                .verified_session_id
        };
        let resumed = "codex | Ready | 01a153e9-75cb-7151-99f4-2ab4d...";
        assert_eq!(show("codex | Ready | Named session"), None);
        assert_eq!(show(resumed).as_deref(), Some(original));
        assert_eq!(
            show("codex | Ready | 01a153e9-75cb-7151-99f4-2ab4e..."),
            None
        );
        assert_eq!(show(resumed).as_deref(), Some(original));
        assert_eq!(show("codex"), None);
    }

    #[test]
    fn initial_idle_does_not_create_done() {
        let mut machine = StateMachine::default();
        let result = machine.observe(observation(BaseState::Idle, 0));
        assert_eq!(result.display_state, DisplayState::Idle);
        assert!(result.attention.is_none());
    }

    #[test]
    fn proc_clock_keeps_instance_and_checkpoint_identity_stable_across_epoch_drift() {
        let mut machine = StateMachine::default();
        let mut first = observation(BaseState::Idle, 0);
        first.process.proc_start_ticks = Some(140);
        let mut drifted = first.clone();
        drifted.process.started_at_ticks += 1;
        assert_eq!(first.process, drifted.process);
        assert_eq!(
            first.process.checkpoint_key(),
            drifted.process.checkpoint_key()
        );
        let first_id = machine.observe(first).instance_id;
        assert_eq!(first_id, machine.observe(drifted.clone()).instance_id);

        // A recycled PID or a different clock domain is a different identity.
        let mut legacy = drifted.clone();
        legacy.process.proc_start_ticks = None;
        legacy.process.started_at_ticks = 140;
        assert_ne!(first_id, machine.observe(legacy).instance_id);
        drifted.process.proc_start_ticks = Some(141);
        assert_ne!(first_id, machine.observe(drifted).instance_id);
    }

    #[test]
    fn working_to_idle_requires_three_confirmations() {
        let mut machine = StateMachine::default();
        machine.observe(observation(BaseState::Working, 0));
        assert_eq!(
            machine
                .observe(observation(BaseState::Idle, 100))
                .base_state,
            BaseState::Working
        );
        assert_eq!(
            machine
                .observe(observation(BaseState::Idle, 200))
                .base_state,
            BaseState::Working
        );
        let done = machine.observe(observation(BaseState::Idle, 300));
        assert_eq!(done.base_state, BaseState::Idle);
        assert_eq!(done.display_state, DisplayState::Done);
        assert_eq!(done.attention.unwrap().kind, AttentionKind::Done);
    }

    #[test]
    fn strong_visible_idle_bypasses_plain_idle_hold() {
        let mut machine = StateMachine::default();
        machine.observe(observation(BaseState::Working, 0));
        let mut idle = observation(BaseState::Idle, 100);
        idle.strong_visible_signal = true;
        let result = machine.observe(idle);
        assert_eq!(result.base_state, BaseState::Idle);
    }

    #[test]
    fn idle_to_working_requires_three_confirmations() {
        let mut machine = StateMachine::default();
        machine.observe(observation(BaseState::Idle, 0));
        assert_eq!(
            machine
                .observe(observation(BaseState::Working, 100))
                .base_state,
            BaseState::Idle
        );
        assert_eq!(
            machine
                .observe(observation(BaseState::Idle, 200))
                .base_state,
            BaseState::Idle
        );
        for now in [300, 400] {
            assert_eq!(
                machine
                    .observe(observation(BaseState::Working, now))
                    .base_state,
                BaseState::Idle
            );
        }
        assert_eq!(
            machine
                .observe(observation(BaseState::Working, 500))
                .base_state,
            BaseState::Working
        );
    }

    #[test]
    fn visible_completion_does_not_create_done_attention() {
        let mut machine = StateMachine::default();
        let mut working = observation(BaseState::Working, 0);
        working.visible = true;
        machine.observe(working);
        let mut result = machine.snapshots()[0].clone();
        for now in [100, 200, 300] {
            let mut idle = observation(BaseState::Idle, now);
            idle.visible = true;
            result = machine.observe(idle);
        }
        assert_eq!(result.display_state, DisplayState::Idle);
        assert!(result.attention.is_none());
    }

    #[test]
    fn unseen_done_persists_across_idle_samples_until_acknowledged() {
        let mut machine = StateMachine::default();
        machine.observe(observation(BaseState::Working, 0));
        for now in [100, 200, 300] {
            machine.observe(observation(BaseState::Idle, now));
        }
        let still_done = machine.observe(observation(BaseState::Idle, 2_300));
        assert_eq!(still_done.display_state, DisplayState::Done);
        let event_id = still_done.attention.unwrap().id;
        assert!(machine.acknowledge(&event_id, 2_400));
        assert_eq!(machine.snapshots()[0].display_state, DisplayState::Idle);
    }

    fn checkpoint_for(agent: &AgentSnapshot) -> crate::checkpoint::RuntimeCheckpoint {
        let p = agent.process.as_ref().unwrap();
        crate::checkpoint::RuntimeCheckpoint {
            version: 1,
            runtime_id: "runtime".into(),
            process_fingerprint: format!("{}:{}:{}", p.pid, p.started_at_ticks, p.executable),
            previous_state: "idle".into(),
            ..Default::default()
        }
    }

    #[test]
    fn checkpoints_keep_simultaneous_agents_separate() {
        let mut machine = StateMachine::default();
        let first = machine.observe_estimate(observation(BaseState::Idle, 0));
        let mut second = observation(BaseState::Idle, 0);
        second.process.pid += 1;
        second.target.pane_id = "%2".into();
        let second = machine.observe_estimate(second);
        for (agent, name) in [(&first, "first task"), (&second, "second task")] {
            let mut checkpoint = checkpoint_for(agent);
            checkpoint.hook_session_id = Some(name.into());
            checkpoint.thread_name = Some(name.into());
            checkpoint.state_source = Some(StateSource::Hook);
            assert!(machine.restore_checkpoint(&checkpoint, 100));
        }
        for (agent, name) in [(&first, "first task"), (&second, "second task")] {
            let restored = machine
                .snapshots()
                .into_iter()
                .find(|item| item.instance_id == agent.instance_id)
                .unwrap();
            assert_eq!(restored.hook_session_id.as_deref(), Some(name));
            assert_eq!(restored.thread_name.as_deref(), Some(name));
        }
    }

    #[test]
    fn checkpoint_pid_fallback_requires_one_candidate() {
        let mut machine = StateMachine::default();
        let first = machine.observe_estimate(observation(BaseState::Idle, 0));
        let mut second = observation(BaseState::Idle, 0);
        second.process.pid += 1;
        second.target.pane_id = "%2".into();
        machine.observe_estimate(second);
        let mut checkpoint = checkpoint_for(&first);
        checkpoint.process_fingerprint = format!(
            "999:{}:{}",
            first.process.as_ref().unwrap().started_at_ticks,
            first.process.as_ref().unwrap().executable
        );
        checkpoint.hook_session_id = Some("other task".into());
        assert!(!machine.restore_checkpoint(&checkpoint, 100));
        assert!(
            machine
                .snapshots()
                .iter()
                .all(|agent| agent.hook_session_id.is_none())
        );
    }

    #[test]
    fn screen_checkpoint_never_becomes_hook_authority_or_completion() {
        for source in [None, Some(StateSource::Screen)] {
            let mut machine = StateMachine::default();
            let initial = machine.observe_estimate(observation(BaseState::Working, 0));
            let mut checkpoint = checkpoint_for(&initial);
            checkpoint.state_source = source;
            checkpoint.attention_seq = 5;
            checkpoint.seen_seq = 0;
            assert!(machine.restore_checkpoint(&checkpoint, 100));
            let restored = &machine.snapshots()[0];
            assert_eq!(restored.state_source, StateSource::Screen);
            assert_eq!(restored.base_state, BaseState::Working);
            assert_eq!(restored.hook_health, HookHealth::Missing);
            assert!(restored.attention.is_none());
        }
    }

    #[test]
    fn restored_hook_rejects_duplicates_and_old_events_but_accepts_new_events() {
        let mut machine = StateMachine::default();
        let initial = machine.observe_estimate(observation(BaseState::Working, 0));
        let mut checkpoint = checkpoint_for(&initial);
        checkpoint.state_source = Some(StateSource::Hook);
        checkpoint.hook_session_id = Some("front".into());
        checkpoint.last_hook_event_at_ms = 100;
        checkpoint.hook_event_ids = vec!["stop".into()];
        assert!(machine.restore_checkpoint(&checkpoint, 200));
        let duplicate = machine
            .report_event(
                &initial.instance_id,
                &event("stop", "front", AgentEventType::Stop, 100),
                false,
            )
            .unwrap();
        assert!(duplicate.attention.is_none());
        assert!(
            machine
                .report_event(
                    &initial.instance_id,
                    &event("old", "front", AgentEventType::Working, 50),
                    false
                )
                .is_err()
        );
        let next = machine
            .report_event(
                &initial.instance_id,
                &event("new", "front", AgentEventType::Working, 300),
                false,
            )
            .unwrap();
        assert_eq!(next.base_state, BaseState::Working);
        // A delayed restoration may not rewind a hook already received live.
        assert!(machine.restore_checkpoint(&checkpoint, 400));
        assert_eq!(machine.snapshots()[0].base_state, BaseState::Working);
    }

    #[test]
    fn checkpoint_restores_unseen_done_and_hook_thread() {
        let mut machine = StateMachine::default();
        let initial = machine.observe(observation(BaseState::Idle, 0));
        let process = initial.process.as_ref().unwrap();
        let checkpoint = crate::checkpoint::RuntimeCheckpoint {
            version: 1,
            server_incarnation: "server:1".into(),
            runtime_id: "runtime".into(),
            process_fingerprint: format!(
                "{}:{}:{}",
                process.pid + 4,
                process.started_at_ticks,
                process.executable
            ),
            previous_state: "idle".into(),
            attention_seq: 4,
            seen_seq: 3,
            hook_session_id: Some("thread".into()),
            delivered_event_ids: Vec::new(),
            pending: Vec::new(),
            recent_endpoint: None,
            ..Default::default()
        };
        assert!(machine.restore_checkpoint(&checkpoint, 500));
        let restored = machine.snapshots().remove(0);
        assert_eq!(restored.display_state, DisplayState::Done);
        assert_eq!(restored.hook_health, HookHealth::Stale);
        assert_eq!(restored.hook_session_id.as_deref(), Some("thread"));
        assert_eq!(restored.attention.unwrap().id, "runtime.4");
        let mut checkpoint = checkpoint;
        checkpoint.pending.push(crate::semantic::SemanticEvent::new(
            "runtime",
            4,
            crate::semantic::SemanticCategory::TaskComplete,
            initial.target,
            100,
            "title".into(),
            "body".into(),
        ));
        // Even an expired event keeps its original creation time on recovery;
        // the common scheduler will reject it rather than extend its lifetime.
        assert!(machine.restore_checkpoint(&checkpoint, 400_000));
        let restored = machine.snapshots().remove(0);
        assert_eq!(restored.attention.unwrap().since_unix_ms, 100);
    }

    #[test]
    fn attention_is_removed_when_its_underlying_state_is_no_longer_valid() {
        let mut machine = StateMachine::default();
        machine.observe(observation(BaseState::Blocked, 0));
        assert!(machine.next_attention().is_some());
        machine.observe(observation(BaseState::Working, 100));
        assert!(machine.next_attention().is_none());

        for now in [200, 300, 400] {
            machine.observe(observation(BaseState::Idle, now));
        }
        assert_eq!(machine.next_attention().unwrap().kind, AttentionKind::Done);
        for now in [500, 600, 700] {
            machine.observe(observation(BaseState::Working, now));
        }
        assert!(machine.next_attention().is_none());
    }

    #[test]
    fn initial_blocked_attention_is_seen_when_visible() {
        let mut machine = StateMachine::default();
        let mut input = observation(BaseState::Blocked, 10);
        input.visible = true;
        let result = machine.observe(input);
        assert!(result.attention.unwrap().seen);
        assert_eq!(result.base_state, BaseState::Blocked);
    }

    #[test]
    fn becoming_visible_acknowledges_blocked_without_changing_base_state() {
        let mut machine = StateMachine::default();
        let blocked = machine.observe(observation(BaseState::Blocked, 10));
        assert!(machine.next_attention().is_some());
        let visible = machine
            .set_visibility(&blocked.instance_id, true, 20)
            .unwrap();
        assert_eq!(visible.base_state, BaseState::Blocked);
        assert_eq!(visible.display_state, DisplayState::Blocked);
        assert!(visible.attention.unwrap().seen);
        assert!(machine.next_attention().is_none());
    }

    #[test]
    fn blocked_reason_change_creates_new_attention() {
        let mut machine = StateMachine::default();
        let mut first = observation(BaseState::Blocked, 10);
        first.reason_category = Some("approval".into());
        first.rule_id = Some("approval".into());
        first.evidence = Some(b"one".to_vec());
        let first_id = machine.observe(first).attention.unwrap().id;
        let mut second = observation(BaseState::Blocked, 20);
        second.reason_category = Some("approval".into());
        second.rule_id = Some("approval".into());
        second.evidence = Some(b"two".to_vec());
        let second_id = machine.observe(second).attention.unwrap().id;
        assert_ne!(first_id, second_id);
    }

    #[test]
    fn stale_grace_preserves_then_publishes_unknown() {
        let mut machine = StateMachine::default();
        let id = machine
            .observe(observation(BaseState::Working, 0))
            .instance_id;
        assert_eq!(
            machine
                .mark_capture_failure(&id, 10, 3_000)
                .unwrap()
                .base_state,
            BaseState::Working
        );
        assert_eq!(
            machine
                .mark_capture_failure(&id, 3_009, 3_000)
                .unwrap()
                .base_state,
            BaseState::Working
        );
        assert_eq!(
            machine
                .mark_capture_failure(&id, 3_010, 3_000)
                .unwrap()
                .base_state,
            BaseState::Unknown
        );
    }

    #[test]
    fn capture_failure_preserves_hook_state_and_attention_then_recovers() {
        for kind in [
            AgentEventType::Working,
            AgentEventType::Permission,
            AgentEventType::Stop,
        ] {
            let mut machine = StateMachine::default();
            let initial = machine.observe_estimate(observation(BaseState::Working, 0));
            let hooked = machine
                .report_event(
                    &initial.instance_id,
                    &event("hook", "front", kind, 1),
                    false,
                )
                .unwrap();
            for at in [10, 4_000, 10_000] {
                let stale = machine
                    .mark_capture_failure(&initial.instance_id, at, 3_000)
                    .unwrap();
                assert!(stale.stale);
                assert_eq!(stale.base_state, hooked.base_state);
                assert_eq!(stale.display_state, hooked.display_state);
                assert_eq!(
                    stale.attention.as_ref().map(|a| &a.id),
                    hooked.attention.as_ref().map(|a| &a.id)
                );
            }
            machine.mark_capture_success(&initial.instance_id);
            let recovered = machine.observe_estimate(observation(hooked.base_state, 10_100));
            assert!(!recovered.stale);
            assert_eq!(recovered.hook_health, HookHealth::Healthy);
            assert!(machine.agents[&initial.instance_id].stale_since.is_none());
            machine.mark_capture_failure(&initial.instance_id, 20_000, 3_000);
            assert_eq!(
                machine.agents[&initial.instance_id].stale_since,
                Some(20_000)
            );
        }
    }

    #[test]
    fn strong_blocker_fallback_is_display_only_and_hooks_retake_control() {
        let mut machine = StateMachine::default();
        let initial = machine.observe_estimate(observation(BaseState::Working, 0));
        machine
            .report_event(
                &initial.instance_id,
                &event("w", "front", AgentEventType::Working, 1),
                false,
            )
            .unwrap();
        let before = machine.checkpoint_metadata(&initial.instance_id).unwrap();
        let blocker = |at| {
            let mut o = observation(BaseState::Blocked, at);
            o.strong_visible_signal = true;
            o
        };
        assert_eq!(
            machine.observe_estimate(blocker(100)).display_state,
            DisplayState::Working
        );
        let fallback = machine.observe_estimate(blocker(3_100));
        assert_eq!(fallback.base_state, BaseState::Working);
        assert_eq!(fallback.display_state, DisplayState::Blocked);
        assert_eq!(fallback.hook_health, HookHealth::Conflict);
        assert!(fallback.attention.is_none());
        let mut expected_metadata = before;
        expected_metadata.state_entered_at_unix_ms = 3_100;
        assert_eq!(
            machine.checkpoint_metadata(&initial.instance_id).unwrap(),
            expected_metadata
        );
        assert!(machine.next_attention().is_none());
        assert_eq!(
            machine
                .set_visibility(&initial.instance_id, true, 5_000)
                .unwrap()
                .display_state,
            DisplayState::Blocked
        );
        let permission = event("p", "front", AgentEventType::Permission, 4_000);
        let hooked = machine
            .report_event(&initial.instance_id, &permission, false)
            .unwrap();
        assert_eq!(hooked.hook_health, HookHealth::Healthy);
        let attention_id = hooked.attention.unwrap().id;
        assert_eq!(
            machine
                .report_event(&initial.instance_id, &permission, false)
                .unwrap()
                .attention
                .unwrap()
                .id,
            attention_id
        );
        let resumed = machine
            .report_event(
                &initial.instance_id,
                &event("resume", "front", AgentEventType::Activity, 5_000),
                false,
            )
            .unwrap();
        assert_eq!(resumed.display_state, DisplayState::Working);
        assert!(resumed.attention.is_none());
        // A new conflict must wait for a full fresh confirmation window.
        assert_eq!(
            machine.observe_estimate(blocker(5_100)).display_state,
            DisplayState::Working
        );
        assert_eq!(
            machine
                .observe_estimate(observation(BaseState::Idle, 8_100))
                .display_state,
            DisplayState::Working
        );
        assert!(machine.next_attention().is_none());
    }

    #[test]
    fn legacy_unknown_checkpoint_uses_fresh_screen_until_a_real_hook() {
        let mut machine = StateMachine::default();
        let initial = machine.observe_estimate(observation(BaseState::Working, 0));
        let process = initial.process.as_ref().unwrap();
        let checkpoint = crate::checkpoint::RuntimeCheckpoint {
            version: 1,
            server_incarnation: "test".into(),
            runtime_id: "restored".into(),
            process_fingerprint: format!(
                "{}:{}:{}",
                process.pid, process.started_at_ticks, process.executable
            ),
            previous_state: "unknown".into(),
            attention_seq: 1,
            seen_seq: 0,
            hook_session_id: Some("front".into()),
            delivered_event_ids: Vec::new(),
            pending: Vec::new(),
            recent_endpoint: None,
            ..Default::default()
        };
        assert!(machine.restore_checkpoint(&checkpoint, 10));
        let migrated = &machine.snapshots()[0];
        assert_eq!(migrated.state_source, StateSource::Screen);
        assert_eq!(migrated.hook_health, HookHealth::Missing);
        let mut idle = observation(BaseState::Idle, 100);
        idle.strong_visible_signal = true;
        let fresh = machine.observe_estimate(idle);
        assert_eq!(fresh.base_state, BaseState::Idle);
        assert_eq!(fresh.hook_session_id.as_deref(), Some("front"));
        assert!(fresh.attention.is_none());
        let active = machine
            .report_event(
                &initial.instance_id,
                &event("new", "front", AgentEventType::Working, 200),
                false,
            )
            .unwrap();
        assert_eq!(active.state_source, StateSource::Hook);
        assert_eq!(active.hook_health, HookHealth::Healthy);
    }

    #[test]
    fn confirmed_idle_survives_capture_gaps_without_completion_and_hook_resumes() {
        let mut machine = StateMachine::default();
        let initial = machine.observe_estimate(observation(BaseState::Working, 0));
        machine
            .report_event(
                &initial.instance_id,
                &event("w", "front", AgentEventType::Working, 1),
                false,
            )
            .unwrap();
        let mut idle = observation(BaseState::Idle, 100);
        idle.strong_visible_signal = true;
        machine.observe_estimate(idle.clone());
        idle.observed_at_ms = 3_100;
        assert_eq!(
            machine.observe_estimate(idle.clone()).display_state,
            DisplayState::Idle
        );
        for at in [4_000, 8_000] {
            let failed = machine
                .mark_capture_failure(&initial.instance_id, at, 3_000)
                .unwrap();
            assert_eq!(failed.display_state, DisplayState::Idle);
            assert!(failed.stale);
        }
        machine.mark_capture_success(&initial.instance_id);
        let repaint = machine.observe_estimate(observation(BaseState::Unknown, 9_000));
        assert_eq!(repaint.display_state, DisplayState::Idle);
        assert!(!repaint.stale);
        assert!(repaint.attention.is_none());
        idle.observed_at_ms = 9_100;
        let recovered = machine.observe_estimate(idle);
        assert_eq!(recovered.display_state, DisplayState::Idle);
        assert_eq!(recovered.base_state, BaseState::Working);
        assert!(machine.next_attention().is_none());
        let resumed = machine
            .report_event(
                &initial.instance_id,
                &event("resume", "front", AgentEventType::Activity, 10_000),
                false,
            )
            .unwrap();
        assert_eq!(resumed.display_state, DisplayState::Working);
        assert_eq!(resumed.hook_health, HookHealth::Healthy);
    }

    #[test]
    fn weak_or_interrupted_blockers_do_not_trigger_fallback() {
        let mut machine = StateMachine::default();
        let initial = machine.observe_estimate(observation(BaseState::Working, 0));
        machine
            .report_event(
                &initial.instance_id,
                &event("w", "front", AgentEventType::Working, 1),
                false,
            )
            .unwrap();
        for at in [100, 4_000] {
            assert_eq!(
                machine
                    .observe_estimate(observation(BaseState::Blocked, at))
                    .display_state,
                DisplayState::Working
            );
        }
        let mut strong = observation(BaseState::Blocked, 5_000);
        strong.strong_visible_signal = true;
        machine.observe_estimate(strong.clone());
        machine.mark_capture_failure(&initial.instance_id, 6_000, 3_000);
        machine.mark_capture_success(&initial.instance_id);
        strong.observed_at_ms = 9_000;
        assert_eq!(
            machine.observe_estimate(strong.clone()).display_state,
            DisplayState::Working
        );
        machine.observe_estimate(observation(BaseState::Unknown, 10_000));
        strong.observed_at_ms = 12_000;
        assert_eq!(
            machine.observe_estimate(strong).display_state,
            DisplayState::Working
        );
    }

    #[test]
    fn direct_exit_creates_and_prunes_tombstone() {
        let mut machine = StateMachine::default();
        let id = machine
            .observe(observation(BaseState::Working, 0))
            .instance_id;
        let tombstone = machine.process_exited(&id, 100).unwrap();
        assert!(tombstone.exited);
        assert_eq!(tombstone.display_state, DisplayState::Done);
        machine.prune_tombstones(100 + TOMBSTONE_TTL_MS);
        assert!(machine.snapshots().is_empty());
    }

    #[test]
    fn visible_exit_tombstone_is_removed_immediately() {
        let mut machine = StateMachine::default();
        let mut input = observation(BaseState::Working, 0);
        input.visible = true;
        let id = machine.observe(input).instance_id;
        machine.process_exited(&id, 100);
        machine.prune_tombstones(100);
        assert!(machine.snapshots().is_empty());
    }

    #[test]
    fn process_replacement_creates_distinct_instance_and_exit_tombstone() {
        let mut machine = StateMachine::default();
        let old = machine.observe(observation(BaseState::Working, 0));
        let mut replacement = observation(BaseState::Idle, 100);
        replacement.process.pid = 101;
        replacement.process.started_at_ticks = 10;
        let new = machine.observe(replacement);
        assert_ne!(old.instance_id, new.instance_id);
        machine.process_exited(&old.instance_id, 100).unwrap();
        let snapshots = machine.snapshots();
        assert_eq!(snapshots.len(), 2);
        assert!(snapshots.iter().any(|item| item.exited));
        assert!(snapshots.iter().any(|item| !item.exited));
    }

    #[test]
    fn resumed_session_removes_old_process_completion_in_either_order() {
        for exit_first in [true, false] {
            let mut machine = StateMachine::default();
            let old = machine.observe_estimate(observation(BaseState::Idle, 0));
            machine
                .report_event(
                    &old.instance_id,
                    &event("old-start", "thread", AgentEventType::SessionStart, 10),
                    false,
                )
                .unwrap();
            if exit_first {
                machine.process_exited(&old.instance_id, 20).unwrap();
            }
            let mut replacement = observation(BaseState::Idle, 30);
            replacement.process.pid = 101;
            replacement.process.started_at_ticks = 10;
            replacement.target.window_name = "Renamed task".into();
            let new = machine.observe_estimate(replacement);
            machine
                .report_event(
                    &new.instance_id,
                    &event("resume", "thread", AgentEventType::SessionStart, 40),
                    false,
                )
                .unwrap();
            if !exit_first {
                assert!(machine.process_exited(&old.instance_id, 50).is_none());
            }
            let snapshots = machine.snapshots();
            assert_eq!(snapshots.len(), 1);
            assert_eq!(snapshots[0].instance_id, new.instance_id);
            assert!(!snapshots[0].exited);
            assert!(snapshots[0].attention.is_none());
        }
    }

    #[test]
    fn different_session_or_pane_keeps_old_completion() {
        for different_pane in [true, false] {
            let mut machine = StateMachine::default();
            let old = machine.observe_estimate(observation(BaseState::Idle, 0));
            machine
                .report_event(
                    &old.instance_id,
                    &event("old-start", "thread", AgentEventType::SessionStart, 10),
                    false,
                )
                .unwrap();
            machine.process_exited(&old.instance_id, 20).unwrap();
            let mut replacement = observation(BaseState::Idle, 30);
            replacement.process.pid = 101;
            if different_pane {
                replacement.target.pane_id = "%2".into();
            }
            let new = machine.observe_estimate(replacement);
            let session = if different_pane {
                "thread"
            } else {
                "other-thread"
            };
            machine
                .report_event(
                    &new.instance_id,
                    &event("resume", session, AgentEventType::SessionStart, 40),
                    false,
                )
                .unwrap();
            assert_eq!(machine.snapshots().len(), 2);
        }
    }

    #[test]
    fn idle_theme_resume_without_any_hooks_removes_completion_in_either_order() {
        let session = "01a153e9-75cb-7151-99f4-2ab4d9ffeed7";
        let title = "codex | Ready | 01a153e9-75cb-7151-99f4-2ab4d...";
        for exit_first in [true, false] {
            let mut machine = StateMachine::default();
            let old = machine.observe_estimate(observation(BaseState::Idle, 0));
            machine.observe_codex_identity(&old.instance_id, title, None);
            if exit_first {
                machine.process_exited(&old.instance_id, 10);
            }
            let mut replacement = observation(BaseState::Idle, 20);
            replacement.process.pid = 101;
            let new = machine.observe_estimate(replacement);
            machine.observe_codex_identity(&new.instance_id, title, Some(session));
            if !exit_first {
                machine.process_exited(&old.instance_id, 30);
            }
            let snapshots = machine.snapshots();
            assert_eq!(snapshots.len(), 1);
            assert_eq!(snapshots[0].instance_id, new.instance_id);
            assert_eq!(snapshots[0].state_source, StateSource::Screen);
            assert_eq!(snapshots[0].hook_health, HookHealth::Missing);
            assert_eq!(snapshots[0].display_state, DisplayState::Idle);
            assert!(snapshots[0].hook_session_id.is_none());
            assert!(snapshots[0].attention.is_none());
        }
    }

    #[test]
    fn inherited_title_or_different_resume_does_not_remove_completion() {
        let title = "codex | Ready | 01a153e9-75cb-7151-99f4-2ab4d...";
        for resume in [None, Some("01a15764-7cd7-7743-9cbe-59699d1d4d8d")] {
            let mut machine = StateMachine::default();
            let old = machine.observe_estimate(observation(BaseState::Idle, 0));
            machine.observe_codex_identity(&old.instance_id, title, None);
            machine.process_exited(&old.instance_id, 10);
            let mut replacement = observation(BaseState::Idle, 20);
            replacement.process.pid = 101;
            let new = machine.observe_estimate(replacement);
            machine.observe_codex_identity(&new.instance_id, title, resume);
            assert_eq!(machine.snapshots().len(), 2);
        }
    }

    #[test]
    fn repeated_process_replacement_keeps_one_completion_per_pane() {
        let mut machine = StateMachine::default();
        let old = machine.observe(observation(BaseState::Working, 0));
        machine.process_exited(&old.instance_id, 100).unwrap();

        let mut replacement = observation(BaseState::Working, 200);
        replacement.process.pid = 101;
        replacement.process.started_at_ticks = 10;
        let new = machine.observe(replacement);
        machine.process_exited(&new.instance_id, 300).unwrap();

        let snapshots = machine.snapshots();
        assert_eq!(snapshots.len(), 1);
        assert_eq!(snapshots[0].instance_id, new.instance_id);
        assert!(snapshots[0].exited);
    }

    #[test]
    fn next_attention_prefers_blocked_then_oldest() {
        let mut machine = StateMachine::default();
        let mut done_source = observation(BaseState::Working, 0);
        done_source.target.pane_id = "%2".into();
        done_source.process.pid = 102;
        machine.observe(done_source.clone());
        done_source.state = BaseState::Idle;
        done_source.observed_at_ms = 100;
        machine.observe(done_source.clone());
        done_source.observed_at_ms = 200;
        machine.observe(done_source.clone());
        done_source.observed_at_ms = 300;
        machine.observe(done_source);

        let mut blocked = observation(BaseState::Blocked, 400);
        blocked.target.pane_id = "%3".into();
        blocked.process.pid = 103;
        machine.observe(blocked);
        assert_eq!(machine.next_attention_agent().unwrap().target.pane_id, "%3");
    }

    #[test]
    fn next_attention_orders_same_kind_oldest_first() {
        let mut machine = StateMachine::default();
        let mut oldest = observation(BaseState::Blocked, 100);
        oldest.target.pane_id = "%8".into();
        oldest.process.pid = 108;
        machine.observe(oldest);
        let mut newer = observation(BaseState::Blocked, 200);
        newer.target.pane_id = "%9".into();
        newer.process.pid = 109;
        machine.observe(newer);
        assert_eq!(machine.next_attention_agent().unwrap().target.pane_id, "%8");
    }

    fn event(id: &str, session: &str, kind: AgentEventType, at: u64) -> AgentEventReport {
        AgentEventReport {
            version: 1,
            event_id: id.into(),
            agent: AgentKind::Codex,
            pane_id: "%1".into(),
            tmux_session_id: "$1".into(),
            session_id: session.into(),
            session_label: None,
            agent_pid: 100,
            event: kind,
            occurred_at_unix_ms: at,
            reason_category: match kind {
                AgentEventType::Permission => Some("approval".into()),
                AgentEventType::Error => Some("task_error".into()),
                _ => None,
            },
        }
    }

    #[test]
    fn thread_names_survive_screen_updates_and_reset_on_thread_switch() {
        let mut machine = StateMachine::default();
        let agent = machine.observe_estimate(observation(BaseState::Idle, 0));
        let mut named = event("named", "first", AgentEventType::Working, 1);
        named.session_label = Some("Readable name".into());
        machine
            .report_event(&agent.instance_id, &named, false)
            .unwrap();
        machine.set_task_progress(
            &agent.instance_id,
            Some(crate::model::TaskProgress {
                completed: 1,
                total: 3,
            }),
        );
        let mut screen = observation(BaseState::Working, 2);
        screen.label = "Window fallback".into();
        let result = machine.observe_estimate(screen);
        assert_eq!(result.thread_name.as_deref(), Some("Readable name"));
        assert_eq!(result.label, "Readable name");
        assert_eq!(result.task_progress.unwrap().completed, 1);
        let other = event("other", "second", AgentEventType::SessionStart, 3);
        let result = machine
            .report_event(&agent.instance_id, &other, false)
            .unwrap();
        assert!(result.thread_name.is_none());
        assert!(result.task_progress.is_none());
        assert_ne!(result.label, "Readable name");
        assert!(result.attention.is_none());
    }

    #[test]
    fn codex_clear_redraw_uses_the_shared_session_transition_before_any_hook() {
        let mut machine = StateMachine::default();
        let agent = machine.observe_estimate(observation(BaseState::Idle, 0));
        let old = "01a153e9-75cb-7151-99f4-2ab4d9ffeed7";
        let new = "01a15764-7cd7-7743-9cbe-59699d1d4d8d";
        let mut named = event("named", old, AgentEventType::Permission, 1);
        named.session_label = Some("Previous task".into());
        machine
            .report_event(&agent.instance_id, &named, false)
            .unwrap();
        machine.set_task_progress(
            &agent.instance_id,
            Some(crate::model::TaskProgress {
                completed: 2,
                total: 5,
            }),
        );
        let cleared = machine
            .observe_codex_identity(
                &agent.instance_id,
                &format!("codex | Ready | {}...", &new[..32]),
                None,
            )
            .unwrap();
        assert_eq!(cleared.hook_session_id.as_deref(), Some(&new[..32]));
        assert!(cleared.thread_name.is_none());
        assert_ne!(cleared.label, "Previous task");
        assert!(cleared.task_progress.is_none());
        assert!(cleared.attention.is_none());
        assert!(cleared.reason_category.is_none());
        assert_eq!(cleared.state_source, StateSource::Screen);
        assert_eq!(cleared.hook_health, HookHealth::Missing);
        assert_eq!(machine.snapshots(), vec![cleared]);
        assert!(
            machine
                .report_event(
                    &agent.instance_id,
                    &event("old-stop", old, AgentEventType::Stop, 2),
                    false
                )
                .is_err()
        );

        // Completing a truncated identity must retain everything assigned to
        // the fresh task, even when its first delivered hook is only activity.
        machine.set_thread_name(&agent.instance_id, "Fresh task".into());
        let completed = machine
            .report_event(
                &agent.instance_id,
                &event("activity", new, AgentEventType::Activity, 3),
                false,
            )
            .unwrap();
        assert_eq!(completed.thread_name.as_deref(), Some("Fresh task"));
        assert_eq!(completed.hook_session_id.as_deref(), Some(new));
        assert_eq!(completed.state_source, StateSource::Hook);
    }

    #[test]
    fn clear_hook_before_redraw_does_not_switch_back_to_the_old_visible_session() {
        let mut machine = StateMachine::default();
        let agent = machine.observe_estimate(observation(BaseState::Idle, 0));
        let old = "01a153e9-75cb-7151-99f4-2ab4d9ffeed7";
        let new = "01a15764-7cd7-7743-9cbe-59699d1d4d8d";
        machine
            .report_event(
                &agent.instance_id,
                &event("start", old, AgentEventType::SessionStart, 1),
                false,
            )
            .unwrap();
        let mut clear = event("clear", new, AgentEventType::SessionStart, 2);
        clear.session_label = Some("New task".into());
        machine
            .report_event(&agent.instance_id, &clear, false)
            .unwrap();
        for session in [old, old, new, new] {
            let current = machine
                .observe_codex_identity(
                    &agent.instance_id,
                    &format!("codex | Ready | {session}"),
                    None,
                )
                .unwrap();
            assert_eq!(current.hook_session_id.as_deref(), Some(new));
            assert_eq!(current.thread_name.as_deref(), Some("New task"));
            assert_eq!(current.state_source, StateSource::Hook);
        }
    }

    #[test]
    fn cli_name_survives_initial_binding_and_metadata_then_resets_with_the_session() {
        let mut machine = StateMachine::default();
        let agent = machine.observe_estimate(observation(BaseState::Idle, 0));
        machine
            .set_task_name(&agent.instance_id, "CLI task".into())
            .unwrap();
        let mut start = event("start", "first", AgentEventType::SessionStart, 1);
        start.session_label = Some("Provider task".into());
        let bound = machine
            .report_event(&agent.instance_id, &start, false)
            .unwrap();
        assert_eq!(bound.thread_name.as_deref(), Some("CLI task"));
        assert_eq!(bound.label, "CLI task");
        let refreshed = machine
            .set_thread_name(&agent.instance_id, "Provider refresh".into())
            .unwrap();
        assert_eq!(refreshed.thread_name.as_deref(), Some("CLI task"));
        assert!(
            machine
                .checkpoint_metadata(&agent.instance_id)
                .unwrap()
                .name_from_command
        );
        let cleared = machine
            .report_event(
                &agent.instance_id,
                &event("clear", "second", AgentEventType::SessionStart, 2),
                false,
            )
            .unwrap();
        assert!(cleared.thread_name.is_none());
        assert!(
            !machine
                .checkpoint_metadata(&agent.instance_id)
                .unwrap()
                .name_from_command
        );
        let fresh = machine
            .set_thread_name(&agent.instance_id, "Fresh provider name".into())
            .unwrap();
        assert_eq!(fresh.thread_name.as_deref(), Some("Fresh provider name"));
    }

    #[test]
    fn consecutive_hooks_ignore_delayed_previous_redraws_including_after_recovery() {
        let first = "01a153e9-75cb-7151-99f4-2ab4d9ffeed7";
        let second = "01a15764-7cd7-7743-9cbe-59699d1d4d8d";
        let third = "01a16780-1234-7456-9abc-0123456789ab";
        for recover in [false, true] {
            let mut machine = StateMachine::default();
            let agent = machine.observe_estimate(observation(BaseState::Idle, 0));
            machine
                .report_event(
                    &agent.instance_id,
                    &event("first", first, AgentEventType::SessionStart, 1),
                    false,
                )
                .unwrap();
            machine.observe_codex_identity(
                &agent.instance_id,
                &format!("codex | Ready | {first}"),
                None,
            );
            for (id, session, at) in [("second", second, 2), ("third", third, 3)] {
                let mut report = event(id, session, AgentEventType::SessionStart, at);
                report.session_label = Some(id.into());
                machine
                    .report_event(&agent.instance_id, &report, false)
                    .unwrap();
            }
            if recover {
                let metadata = machine.checkpoint_metadata(&agent.instance_id).unwrap();
                let mut checkpoint = checkpoint_for(&agent);
                checkpoint.state_source = Some(StateSource::Hook);
                checkpoint.hook_session_id = metadata.hook_session_id;
                checkpoint.visible_session_id = metadata.visible_session_id;
                checkpoint.previous_session_id = metadata.previous_session_id;
                checkpoint.thread_name = Some("third".into());
                machine = StateMachine::default();
                machine.observe_estimate(observation(BaseState::Idle, 4));
                assert!(machine.restore_checkpoint(&checkpoint, 5));
            }
            for session in [first, second, second, third] {
                let current = machine
                    .observe_codex_identity(
                        &agent.instance_id,
                        &format!("codex | Ready | {session}"),
                        None,
                    )
                    .unwrap();
                assert_eq!(current.hook_session_id.as_deref(), Some(third));
                assert_eq!(current.thread_name.as_deref(), Some("third"));
            }
            // Once the current thread has actually appeared, switching back
            // to an earlier visible thread remains a valid identity change.
            let resumed = machine
                .observe_codex_identity(
                    &agent.instance_id,
                    &format!("codex | Ready | {second}"),
                    None,
                )
                .unwrap();
            assert_eq!(resumed.hook_session_id.as_deref(), Some(second));
            assert!(resumed.thread_name.is_none());
        }
    }

    #[test]
    fn screen_estimates_never_create_attention_or_done() {
        let mut machine = StateMachine::default();
        let working = machine.observe_estimate(observation(BaseState::Working, 0));
        let id = working.instance_id;
        for at in [100, 200, 800] {
            machine.observe_estimate(observation(BaseState::Idle, at));
        }
        let idle = machine
            .snapshots()
            .into_iter()
            .find(|s| s.instance_id == id)
            .unwrap();
        assert_eq!(idle.state_source, StateSource::Screen);
        assert_eq!(idle.confidence, StateConfidence::Low);
        assert_ne!(idle.display_state, DisplayState::Done);
        assert!(idle.attention.is_none());

        let blocked = machine.observe_estimate(observation(BaseState::Blocked, 900));
        assert_eq!(blocked.display_state, DisplayState::Blocked);
        assert!(blocked.attention.is_none());
    }

    #[test]
    fn automatic_review_suppresses_permission_display_and_restores_human_attention() {
        let mut machine = StateMachine::default();
        let initial = machine.observe_estimate(observation(BaseState::Working, 0));
        let blocked = machine
            .report_event(
                &initial.instance_id,
                &event("permission", "front", AgentEventType::Permission, 10),
                false,
            )
            .unwrap();
        let attention_id = blocked.attention.unwrap().id;
        for at in [20, 100, 5_000] {
            let mut review = observation(BaseState::Working, at);
            review.rule_id = Some("codex-automatic-approval-review".into());
            let working = machine.observe_estimate(review);
            assert_eq!(working.display_state, DisplayState::Working);
            assert!(working.attention.is_none());
        }
        // A repaint or resumed spinner is not evidence of a human prompt.
        for state in [BaseState::Working, BaseState::Unknown, BaseState::Idle] {
            let repaint = machine.observe_estimate(observation(state, 5_050));
            assert_eq!(repaint.display_state, DisplayState::Working);
            assert!(repaint.attention.is_none());
        }
        let human = machine.observe_estimate(observation(BaseState::Blocked, 5_100));
        assert_eq!(human.display_state, DisplayState::Blocked);
        assert_eq!(human.attention.unwrap().id, attention_id);
        machine
            .report_event(
                &initial.instance_id,
                &event("activity", "front", AgentEventType::Activity, 5_200),
                false,
            )
            .unwrap();
        let working = machine.observe_estimate(observation(BaseState::Working, 5_300));
        assert_eq!(working.display_state, DisplayState::Working);
        assert!(working.attention.is_none());
    }

    #[test]
    fn native_events_are_authoritative_deduplicated_and_thread_fenced() {
        let mut machine = StateMachine::default();
        let initial = machine.observe_estimate(observation(BaseState::Idle, 0));
        machine
            .report_event(
                &initial.instance_id,
                &event("w", "front", AgentEventType::Working, 10),
                false,
            )
            .unwrap();
        let blocked = machine
            .report_event(
                &initial.instance_id,
                &event("p", "front", AgentEventType::Permission, 20),
                false,
            )
            .unwrap();
        assert_eq!(blocked.display_state, DisplayState::Blocked);
        let attention_id = blocked.attention.unwrap().id;
        let duplicate = machine
            .report_event(
                &initial.instance_id,
                &event("p", "front", AgentEventType::Permission, 20),
                false,
            )
            .unwrap();
        assert_eq!(duplicate.attention.unwrap().id, attention_id);

        machine
            .report_event(
                &initial.instance_id,
                &event("new", "front-2", AgentEventType::Working, 30),
                false,
            )
            .unwrap();
        assert!(
            machine
                .report_event(
                    &initial.instance_id,
                    &event("late", "front", AgentEventType::Stop, 40),
                    false
                )
                .is_err()
        );
        let current = machine
            .snapshots()
            .into_iter()
            .find(|s| s.instance_id == initial.instance_id)
            .unwrap();
        assert_eq!(current.base_state, BaseState::Working);
        assert_eq!(current.state_source, StateSource::Hook);
        assert!(current.attention.is_none());
    }

    #[test]
    fn first_activity_self_heals_a_missed_session_start_without_weakening_thread_fence() {
        let mut machine = StateMachine::default();
        let initial = machine.observe_estimate(observation(BaseState::Idle, 0));

        let active = machine
            .report_event(
                &initial.instance_id,
                &event("activity", "front", AgentEventType::Activity, 10),
                false,
            )
            .unwrap();
        assert_eq!(active.hook_session_id.as_deref(), Some("front"));
        assert_eq!(active.base_state, BaseState::Working);

        assert!(
            machine
                .report_event(
                    &initial.instance_id,
                    &event("stale", "other", AgentEventType::Activity, 20),
                    false,
                )
                .is_err()
        );
    }

    #[test]
    fn screen_conflict_is_only_advisory_after_three_seconds() {
        let mut machine = StateMachine::default();
        let initial = machine.observe_estimate(observation(BaseState::Idle, 0));
        machine
            .report_event(
                &initial.instance_id,
                &event("w", "front", AgentEventType::Working, 10),
                false,
            )
            .unwrap();
        machine.observe_estimate(observation(BaseState::Idle, 100));
        let conflict = machine.observe_estimate(observation(BaseState::Idle, 3_101));
        assert_eq!(conflict.base_state, BaseState::Working);
        assert_eq!(conflict.estimated_state, Some(BaseState::Idle));
        assert_eq!(conflict.hook_health, HookHealth::Conflict);
        assert!(conflict.attention.is_none());
    }

    #[test]
    fn weak_matching_screen_state_clears_stale_confirmed_override() {
        let mut machine = StateMachine::default();
        let initial = machine.observe_estimate(observation(BaseState::Idle, 0));
        machine
            .report_event(
                &initial.instance_id,
                &event("stop", "front", AgentEventType::Stop, 10),
                false,
            )
            .unwrap();

        let mut working = observation(BaseState::Working, 100);
        working.strong_visible_signal = true;
        machine.observe_estimate(working.clone());
        working.observed_at_ms = 3_100;
        assert_eq!(
            machine.observe_estimate(working).display_state,
            DisplayState::Working
        );

        // Codex's title-only idle estimate is intentionally weak, but it must
        // still revoke an old working override once the hook state is idle.
        let idle = machine.observe_estimate(observation(BaseState::Idle, 3_200));
        assert_eq!(idle.base_state, BaseState::Idle);
        assert_eq!(idle.display_state, DisplayState::Idle);
        assert_eq!(idle.hook_health, HookHealth::Healthy);
    }

    #[test]
    fn task_error_is_authoritative_activity_without_false_completion() {
        let mut machine = StateMachine::default();
        let initial = machine.observe_estimate(observation(BaseState::Working, 0));
        machine
            .report_event(
                &initial.instance_id,
                &event("w", "front", AgentEventType::Working, 10),
                false,
            )
            .unwrap();
        let failed = machine
            .report_event(
                &initial.instance_id,
                &event("error", "front", AgentEventType::Error, 20),
                false,
            )
            .unwrap();
        assert_eq!(failed.base_state, BaseState::Working);
        assert_eq!(failed.display_state, DisplayState::Working);
        assert_eq!(failed.reason_category.as_deref(), Some("task_error"));
        assert_eq!(failed.state_source, StateSource::Hook);
        assert!(failed.attention.is_none());
    }
}
