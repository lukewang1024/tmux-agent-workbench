use std::collections::{HashMap, HashSet};
use std::sync::{Arc, atomic::AtomicUsize};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::config::Config;
use crate::manifest::ManifestSet;
use crate::model::{
    AgentEventReport, AgentKind, AgentSnapshot, BaseState, ConversationRole,
    DetachedAgentEventReport, DisplayState, SessionSnapshot, Snapshot, session_rollup,
};
use crate::process::{AgentProcess, ProcessSource, ProcessTree};
use crate::server::ServerIdentity;
use crate::state_machine::{Observation, StateMachine};
use crate::tmux::{Pane, Tmux, TmuxError, TmuxSource};

// Bound the tmux command, buffered output and work between opportunities to
// yield to an interactive IPC request, even with hundreds of attached panes.
const ACTIVE_CAPTURE_BATCH: usize = 32;

pub struct Detector {
    tmux: Tmux,
    manage_tmux: bool,
    processes: ProcessTree,
    machine: StateMachine,
    panes: HashMap<String, Pane>,
    agents: HashMap<u32, AgentProcess>,
    pane_instances: HashMap<String, String>,
    last_classification: HashMap<String, CachedClassification>,
    next_capture: HashMap<String, Instant>,
    next_process_scan: Instant,
    observed_process_inventory: bool,
    next_foreground_probe: Instant,
    client_inventory: Option<String>,
    attached_sessions: HashSet<String>,
    surface_inventory: Option<crate::tmux::SurfaceInventory>,
    surface_inventory_at: Option<Instant>,
    surface_panes: Option<Vec<Pane>>,
    last_surface_attempt: Option<Instant>,
    retry_surface_without_capture: bool,
    surface_probe_timed_out: bool,
    last_actions: Option<(Vec<(String, String, bool, bool)>, Instant)>,
    metadata: HashMap<String, MetadataRecord>,
}

#[derive(Debug, Clone)]
struct CachedClassification {
    background_tasks: u64,
    state: BaseState,
    reason_category: Option<String>,
    rule_id: Option<String>,
    evidence: Option<Vec<u8>>,
    strong_visible_signal: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MetadataReport {
    pub pane_id: String,
    pub kind: Option<AgentKind>,
    pub label: Option<String>,
    pub session_id: Option<String>,
    pub reason_hint: Option<String>,
    pub conversation_id: Option<String>,
    pub conversation_role: Option<ConversationRole>,
    pub conversation_label: Option<String>,
    pub conversation_state: Option<DisplayState>,
    #[serde(default)]
    pub conversation_active: bool,
    pub ttl_ms: u64,
}

#[derive(Debug, Clone)]
struct MetadataRecord {
    report: MetadataReport,
    expires_at_ms: u64,
}

impl Detector {
    pub fn new(server: ServerIdentity) -> Self {
        Self {
            tmux: Tmux::new(server),
            manage_tmux: true,
            processes: ProcessTree::default(),
            machine: StateMachine::default(),
            panes: HashMap::new(),
            agents: HashMap::new(),
            pane_instances: HashMap::new(),
            last_classification: HashMap::new(),
            next_capture: HashMap::new(),
            next_process_scan: Instant::now(),
            observed_process_inventory: false,
            next_foreground_probe: Instant::now(),
            client_inventory: None,
            attached_sessions: HashSet::new(),
            surface_inventory: None,
            surface_inventory_at: None,
            surface_panes: None,
            last_surface_attempt: None,
            retry_surface_without_capture: false,
            surface_probe_timed_out: false,
            last_actions: None,
            metadata: HashMap::new(),
        }
    }

    /// Read the same agent inventory as the daemon, without its tmux management.
    pub fn observe_snapshot(
        server: ServerIdentity,
        config: &Config,
        manifests: &ManifestSet,
        now_ms: u64,
    ) -> Result<Snapshot, TmuxError> {
        let mut snapshot = Snapshot::empty(server.socket_path.to_string_lossy(), now_ms);
        let mut observer = Self {
            manage_tmux: false,
            ..Self::new(server)
        };
        let panes = observer.tmux.panes()?;
        observer.scan_processes(manifests, now_ms, panes)?;
        let now = Instant::now();
        let panes: Vec<_> = observer.panes.values().cloned().collect();
        for pane in panes {
            if let Some(process) = observer.agents.get(&pane.root_pid).cloned() {
                observer.capture(&pane, process, config, manifests, now, now_ms, None);
            }
        }
        snapshot.generation = now_ms;
        snapshot.agents = observer.machine_snapshots();
        snapshot.sessions = observer.sessions();
        Ok(snapshot)
    }

    pub(crate) fn set_interactive_waiters(&mut self, waiters: Arc<AtomicUsize>) {
        self.tmux.set_interactive_waiters(waiters);
    }

    pub(crate) fn set_sampling_interruptible(&mut self, enabled: bool) {
        self.tmux.set_sampling_interruptible(enabled);
    }

    pub fn tick(
        &mut self,
        config: &Config,
        manifests: &ManifestSet,
        now_ms: u64,
    ) -> Result<Vec<AgentSnapshot>, TmuxError> {
        let now = Instant::now();
        let quiet = config.detection.low_process_churn && self.is_idle();
        let mut batch = None;
        let mut scanned_panes = None;
        if quiet && now >= self.next_foreground_probe && self.surface_query_due() {
            self.next_foreground_probe =
                now + Duration::from_millis(config.detection.idle_capture_interval_ms.max(2_000));
            // Detached idle panes normally use the slower background cadence.
            // A stale capture is an exception: retry it in the next shared
            // probe so a transient failure does not persist for that interval.
            let stale_panes: HashSet<_> = self
                .machine
                .snapshots()
                .into_iter()
                .filter(|agent| !agent.exited && agent.stale)
                .map(|agent| agent.target.pane_id)
                .collect();
            let inventory_only = self.retry_surface_without_capture;
            let due: Vec<_> = if inventory_only {
                Vec::new()
            } else {
                self.panes
                    .values()
                    .filter(|pane| {
                        self.agents
                            .get(&pane.root_pid)
                            .is_some_and(|process| !manifests.get(process.kind).rules.is_empty())
                    })
                    .filter(|pane| {
                        self.attached_sessions.contains(&pane.target.session_id)
                            || stale_panes.contains(&pane.target.pane_id)
                            || self
                                .next_capture
                                .get(&pane.target.pane_id)
                                .is_none_or(|due| now >= *due)
                    })
                    .map(|pane| pane.target.pane_id.clone())
                    .collect()
            };
            let probe = if inventory_only && self.surface_probe_timed_out {
                self.tmux.recovery_surface_probe()
            } else {
                self.tmux.probe(
                    &due,
                    config.detection.capture_lines.min(40),
                    config.detection.capture_bytes,
                    true,
                )
            };
            let timed_out = matches!(&probe, Err(TmuxError::Timeout(_)));
            #[cfg(debug_assertions)]
            if let (Err(error), Some(path)) =
                (&probe, std::env::var_os("WORKBENCH_TEST_PROBE_ERRORS"))
            {
                use std::io::Write;
                if let Ok(mut log) = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(path)
                {
                    let _ = writeln!(log, "{now_ms}\tcaptures={}\t{error}", due.len());
                }
            }
            self.last_surface_attempt = Some(Instant::now());
            if matches!(&probe, Err(TmuxError::Interrupted)) {
                self.next_foreground_probe = Instant::now();
                return Err(TmuxError::Interrupted);
            }
            if let Ok(probe) = probe {
                self.retry_surface_without_capture = false;
                if inventory_only && !stale_panes.is_empty() {
                    // Re-capture stale panes at the next permitted query;
                    // do not add another full idle interval after recovery.
                    self.next_foreground_probe = Instant::now();
                }
                // Attached clients may not report a terminal focus flag. Keep
                // their sessions responsive without changing the stricter
                // visibility rules used for attention acknowledgement.
                let attached_sessions = attached_sessions(&probe.clients);
                let topology_changed = probe.panes.len() != self.panes.len()
                    || probe.panes.iter().any(|pane| {
                        self.panes.get(&pane.target.pane_id).is_none_or(|old| {
                            old.root_pid != pane.root_pid
                                || (attached_sessions.contains(&pane.target.session_id)
                                    && old.current_command != pane.current_command)
                        })
                    });
                if topology_changed {
                    self.next_process_scan = now;
                }
                let mut newly_attached = false;
                for pane in &probe.panes {
                    if attached_sessions.contains(&pane.target.session_id)
                        && !self.attached_sessions.contains(&pane.target.session_id)
                    {
                        newly_attached = true;
                        self.next_capture.insert(pane.target.pane_id.clone(), now);
                    }
                }
                if newly_attached {
                    // A newly visible session may not have been in this
                    // probe's capture list. Refresh it at the next permitted
                    // query instead of waiting a full background interval.
                    self.next_foreground_probe = Instant::now();
                }
                self.remember_surface(&probe);
                for pane in &probe.panes {
                    self.machine.retarget(&pane.target);
                }
                self.panes = probe
                    .panes
                    .iter()
                    .cloned()
                    .map(|pane| (pane.target.pane_id.clone(), pane))
                    .collect();
                scanned_panes = Some(probe.panes);
                batch = Some(probe.captures);
            } else {
                // A pane can disappear during capture. Retry inventory without
                // captures on the next permitted query, never immediately.
                self.retry_surface_without_capture = true;
                self.surface_probe_timed_out |= timed_out;
                self.next_foreground_probe = Instant::now();
            }
        }
        // While agents are active, keep the shared foreground information
        // fresh at one query per second, independently of sidebar count.
        if !quiet && self.surface_query_due() {
            let probe = self.poll_surface();
            if matches!(&probe, Err(TmuxError::Interrupted)) {
                return Err(TmuxError::Interrupted);
            }
            if let Ok(probe) = probe {
                self.remember_surface(&probe);
                if self.tmux.interactive_waiting() {
                    // Yield before the process scan. The next pass can use
                    // these panes and their original inventory timestamp.
                    return Err(TmuxError::Interrupted);
                }
                scanned_panes = Some(probe.panes);
            }
        }
        if now >= self.next_process_scan {
            // The daemon owns the shared tmux inventory. An interactive
            // refresh and a scheduled scan reuse the same recent query.
            if scanned_panes.is_none() {
                scanned_panes = self.recent_surface_panes(Duration::from_secs(1));
                if scanned_panes.is_none() && self.surface_query_due() {
                    let probe = self.poll_surface();
                    if matches!(&probe, Err(TmuxError::Interrupted)) {
                        return Err(TmuxError::Interrupted);
                    }
                    if let Ok(probe) = probe {
                        self.remember_surface(&probe);
                        scanned_panes = Some(probe.panes);
                    }
                }
            }
            let scan = scanned_panes.map(|panes| self.scan_processes(manifests, now_ms, panes));
            if scan.as_ref().is_some_and(Result::is_ok) {
                self.observed_process_inventory = true;
            }
            if scan.as_ref().is_some_and(Result::is_err) {
                let instances: Vec<_> = self.pane_instances.values().cloned().collect();
                for instance in instances {
                    self.machine.mark_capture_failure(
                        &instance,
                        now_ms,
                        config.detection.stale_grace_ms,
                    );
                }
                // A failed inventory marks every known capture stale. Do not
                // leave background panes waiting for their slow idle deadline
                // before attempting to clear that failure.
                for due in self.next_capture.values_mut() {
                    *due = now;
                }
                self.next_foreground_probe = now;
                let scheduled_from = if config.detection.low_process_churn {
                    Instant::now()
                } else {
                    now
                };
                self.next_process_scan =
                    scheduled_from + Duration::from_millis(config.detection.process_interval_ms);
                self.machine.prune_tombstones(now_ms);
                return Ok(self.decorated_snapshots());
            }
            let interval = if scan.is_none() {
                // A shared-inventory failure does not mean each existing
                // agent's screen capture has failed. Retain the last verified
                // topology, retry the inventory at its global cadence, and
                // let actual capture failures set individual stale flags.
                // In quiet mode captures share this probe, so prolonged loss
                // of the shared sample must still surface as stale health.
                if quiet
                    && self.surface_inventory_at.is_none_or(|at| {
                        at.elapsed() >= Duration::from_millis(config.detection.stale_grace_ms)
                    })
                {
                    for instance in self.pane_instances.values() {
                        self.machine.mark_capture_failure(
                            instance,
                            now_ms,
                            config.detection.stale_grace_ms,
                        );
                    }
                }
                config.detection.process_interval_ms.max(1_000)
            } else if config.detection.low_process_churn && self.is_idle() {
                config.detection.process_interval_ms.max(20_000)
            } else {
                config.detection.process_interval_ms
            };
            // A slow inventory must not immediately trigger another full
            // inventory while other IPC requests are waiting for the lock.
            let scheduled_from = if config.detection.low_process_churn {
                Instant::now()
            } else {
                now
            };
            self.next_process_scan = scheduled_from + Duration::from_millis(interval);
        }

        let was_idle = config.detection.low_process_churn && self.is_idle();
        let mut panes: Vec<_> = self.panes.values().cloned().collect();
        // Screen-only foreground changes should not wait behind slower
        // captures from detached sessions on a heavily monitored host.
        panes.sort_by_cached_key(|pane| {
            (
                !self.attached_sessions.contains(&pane.target.session_id),
                self.next_capture.get(&pane.target.pane_id).copied(),
                pane.target.pane_id.clone(),
            )
        });
        let mut active = Vec::new();
        let mut progressed = false;
        for pane in panes {
            let Some(process) = self.agents.get(&pane.root_pid).cloned() else {
                continue;
            };
            if manifests.get(process.kind).rules.is_empty() {
                if let Some(instance) = self.pane_instances.get(&pane.target.pane_id) {
                    self.machine.set_visibility(instance, pane.visible, now_ms);
                }
                continue;
            }
            let due = (quiet
                && batch
                    .as_ref()
                    .is_some_and(|batch| batch.contains_key(&pane.target.pane_id)))
                || self
                    .next_capture
                    .get(&pane.target.pane_id)
                    .is_none_or(|due| now >= *due);
            // Codex can redraw its progress line without changing the pane
            // title, cursor, or history size. Keep sampling settled idle panes
            // at the configured idle interval so a new turn is noticed.
            if due {
                if quiet {
                    if let Some(content) = batch
                        .as_mut()
                        .and_then(|captured| captured.remove(&pane.target.pane_id))
                    {
                        self.capture(
                            &pane,
                            process,
                            config,
                            manifests,
                            now,
                            now_ms,
                            Some(content),
                        );
                    } else if batch.is_some() {
                        // The inventory is fresh even when this pane was not
                        // selected for capture. A decisive title can update
                        // its state without starting another tmux process.
                        self.observe_decisive_title(
                            &pane, &process, config, manifests, now, now_ms,
                        );
                    }
                } else if self
                    .observe_decisive_title(&pane, &process, config, manifests, now, now_ms)
                {
                    progressed = true;
                } else {
                    active.push((pane, process));
                }
            } else if let Some(instance) = self.pane_instances.get(&pane.target.pane_id) {
                self.machine.set_visibility(instance, pane.visible, now_ms);
            }
        }
        for group in active.chunks(ACTIVE_CAPTURE_BATCH) {
            let ids = group
                .iter()
                .map(|(pane, _)| pane.target.pane_id.as_str())
                .collect::<Vec<_>>();
            let batch = self.tmux.capture_batch(
                &ids,
                config.detection.capture_lines.min(40),
                config.detection.capture_bytes,
            );
            match batch {
                Ok(captures) => {
                    for ((pane, process), capture) in group.iter().zip(captures) {
                        self.apply_capture(
                            pane,
                            process.clone(),
                            config,
                            manifests,
                            now,
                            now_ms,
                            Ok(capture.bottom),
                            Some(capture.visible),
                        );
                    }
                    progressed = true;
                }
                Err(TmuxError::Interrupted) => {
                    // Preserve the original due times for unobserved panes.
                    // An interrupted first query alone is not a new sample.
                    if !progressed {
                        return Err(TmuxError::Interrupted);
                    }
                    break;
                }
                Err(TmuxError::Command(_) | TmuxError::InvalidRow(_)) => {
                    // A pane may have closed after discovery. Isolate failures
                    // to the actual missing panes, never reuse partial output.
                    for (pane, process) in group {
                        if self.tmux.interactive_waiting() {
                            break;
                        }
                        self.capture(pane, process.clone(), config, manifests, now, now_ms, None);
                        progressed = true;
                    }
                }
                Err(_) => {
                    // Do not multiply a slow or unavailable server's timeout
                    // by the number of panes in the failed query.
                    for (pane, _) in group {
                        self.capture_failed(&pane.target.pane_id, config, now, now_ms);
                    }
                    progressed = true;
                }
            }
        }
        if was_idle && !self.is_idle() {
            // An observed turn should immediately restore active polling.
            self.wake();
        }
        self.machine.prune_tombstones(now_ms);
        self.metadata.retain(|_, item| item.expires_at_ms > now_ms);
        Ok(self.decorated_snapshots())
    }

    pub fn acknowledge(&mut self, event_id: &str, now_ms: u64) -> bool {
        self.machine.acknowledge(event_id, now_ms)
    }

    pub fn set_task_name(&mut self, instance: &str, name: String) -> Option<AgentSnapshot> {
        let agent = self.machine.set_task_name(instance, name.clone())?;
        for pane in self.panes.values_mut() {
            if pane.target.window_id == agent.target.window_id {
                pane.target.window_name = name.clone();
            }
        }
        Some(agent)
    }

    pub fn refresh_targets(&mut self) -> Result<(), TmuxError> {
        let panes = self.tmux.panes()?;
        for pane in &panes {
            self.machine.retarget(&pane.target);
        }
        // Explicit placement may have moved a pane since the last shared
        // sample. Keep any immediately reused pane inventory in sync, or the
        // next process scan can restore the pre-move target after publication.
        self.surface_panes = Some(panes.clone());
        self.panes = panes
            .into_iter()
            .map(|pane| (pane.target.pane_id.clone(), pane))
            .collect();
        Ok(())
    }

    pub fn wake(&mut self) {
        let now = Instant::now();
        self.next_process_scan = now;
        self.next_foreground_probe = now;
        self.last_actions = None;
        for due in self.next_capture.values_mut() {
            // Repeated wakeups must not move interrupted panes to the back.
            *due = (*due).min(now);
        }
    }

    pub(crate) fn client_inventory(&self) -> Option<&str> {
        self.client_inventory
            .as_deref()
            .filter(|_| self.surface_is_fresh())
    }

    pub(crate) fn surface_inventory(&self) -> Option<&crate::tmux::SurfaceInventory> {
        self.surface_inventory
            .as_ref()
            .filter(|_| self.surface_is_fresh())
    }

    // Readiness records that an inventory was actually observed at least once;
    // the short cache TTL is for consumers, not for startup history.
    pub(crate) fn has_observed_surface_inventory(&self) -> bool {
        self.surface_inventory.is_some()
    }

    pub(crate) fn has_observed_process_inventory(&self) -> bool {
        self.observed_process_inventory
    }

    pub(crate) fn surface_sampled_at(&self) -> Option<Instant> {
        self.surface_inventory().and(self.surface_inventory_at)
    }

    fn surface_is_fresh(&self) -> bool {
        self.surface_inventory_at
            .is_some_and(|at| at.elapsed() < Duration::from_secs(3))
    }

    fn surface_query_due(&self) -> bool {
        self.last_surface_attempt
            .is_none_or(|at| at.elapsed() >= Duration::from_secs(1))
    }

    fn poll_surface(&mut self) -> Result<crate::tmux::PaneProbe, TmuxError> {
        let probe = if self.surface_probe_timed_out {
            self.tmux.recovery_surface_probe()
        } else {
            self.tmux.surface_probe()
        };
        self.last_surface_attempt = Some(Instant::now());
        self.surface_probe_timed_out |= matches!(&probe, Err(TmuxError::Timeout(_)));
        probe
    }

    fn recent_surface_panes(&self, age: Duration) -> Option<Vec<Pane>> {
        self.surface_inventory_at
            .filter(|at| at.elapsed() < age)
            .and(self.surface_panes.clone())
    }

    fn remember_surface(&mut self, probe: &crate::tmux::PaneProbe) {
        self.retry_surface_without_capture = false;
        self.surface_probe_timed_out = false;
        self.client_inventory = Some(probe.clients.clone());
        self.attached_sessions = attached_sessions(&probe.clients);
        self.surface_inventory = probe.surface.clone();
        self.surface_panes = Some(probe.panes.clone());
        self.surface_inventory_at = Some(Instant::now());
    }

    /// Schedule, rather than execute, a shared refresh for interactive input.
    /// Concurrent sidebars are coalesced behind the daemon's query cadence.
    pub(crate) fn request_surface_refresh(&mut self) {
        let now = Instant::now();
        let due = self
            .last_surface_attempt
            .map(|at| at + Duration::from_secs(1))
            .filter(|due| *due > now)
            .unwrap_or(now);
        self.next_process_scan = self.next_process_scan.min(due);
        self.next_foreground_probe = self.next_foreground_probe.min(due);
    }

    pub(crate) fn is_idle(&self) -> bool {
        let snapshots = self.machine.snapshots();
        crate::model::agents_are_idle(&snapshots)
            && self.agents.values().all(|process| {
                snapshots.iter().any(|agent| {
                    !agent.exited && agent.process.as_ref() == Some(&process.fingerprint)
                })
            })
    }

    pub fn machine_snapshots(&self) -> Vec<AgentSnapshot> {
        self.decorated_snapshots()
    }

    pub fn restore_checkpoints(
        &mut self,
        checkpoints: &[crate::checkpoint::RuntimeCheckpoint],
        restored_at_ms: u64,
    ) -> Vec<crate::checkpoint::RuntimeCheckpoint> {
        let mut unmatched = Vec::new();
        for checkpoint in checkpoints {
            if !self.machine.restore_checkpoint(checkpoint, restored_at_ms) {
                unmatched.push(checkpoint.clone());
            }
        }
        unmatched
    }

    pub fn hook_replay_guard(&self, instance_id: &str) -> (u64, Vec<String>) {
        self.machine.hook_replay_guard(instance_id)
    }

    pub fn refresh_process_inventory(&mut self) {
        self.processes = ProcessTree::default();
        self.wake();
    }

    pub fn checkpoint_metadata(
        &self,
        instance_id: &str,
    ) -> Option<crate::state_machine::RuntimeMetadata> {
        self.machine.checkpoint_metadata(instance_id)
    }

    pub fn sessions(&self) -> Vec<SessionSnapshot> {
        let agents = self.decorated_snapshots();
        let mut by_session: HashMap<String, Vec<&Pane>> = HashMap::new();
        for pane in self.panes.values() {
            by_session
                .entry(pane.target.session_id.clone())
                .or_default()
                .push(pane);
        }
        let mut sessions: Vec<_> = by_session
            .into_iter()
            .map(|(session_id, panes)| {
                let session_agents: Vec<_> = agents
                    .iter()
                    .filter(|agent| agent.target.session_id == session_id)
                    .collect();
                // tmux retains one active window/pane per session even while
                // that session is detached. Visibility only describes current
                // clients and loses the restore target for inactive sessions.
                let active = panes
                    .iter()
                    .copied()
                    .find(|pane| pane.window_active && pane.pane_active)
                    // When the Workbench sidebar owns focus it has already
                    // been filtered from this inventory. tmux marks the main
                    // pane that preceded it as pane_last; retain that target
                    // so the first Session click cannot land on the sidebar or
                    // on a stale window.
                    .or_else(|| {
                        panes
                            .iter()
                            .copied()
                            .find(|pane| pane.window_active && pane.pane_last)
                    });
                let agent_pane = session_agents.iter().find_map(|agent| {
                    panes
                        .iter()
                        .copied()
                        .find(|pane| pane.target.pane_id == agent.target.pane_id)
                });
                SessionSnapshot {
                    session_id,
                    session_name: panes[0].target.session_name.clone(),
                    rollup_state: session_rollup(
                        session_agents.iter().map(|agent| &agent.display_state),
                    ),
                    agent_count: session_agents.iter().filter(|agent| !agent.exited).count(),
                    attention_count: session_agents
                        .iter()
                        .filter(|agent| agent.attention.as_ref().is_some_and(|event| !event.seen))
                        .count(),
                    current_path: agent_pane
                        .or(active)
                        .map(|pane| pane.current_path.clone())
                        .or_else(|| panes.first().map(|pane| pane.current_path.clone())),
                    active: panes.iter().any(|pane| pane.session_visible),
                    last_active_window_id: active.map(|pane| pane.target.window_id.clone()),
                    last_active_pane_id: active.map(|pane| pane.target.pane_id.clone()),
                }
            })
            .collect();
        sessions.sort_by_key(|session| tmux_numeric_id(&session.session_id));
        sessions
    }

    pub fn next_attention(&self) -> Option<AgentSnapshot> {
        self.machine.next_attention_agent()
    }

    pub fn explain(
        &self,
        pane_id: &str,
        show_content: bool,
        config: &Config,
    ) -> Result<Value, String> {
        if !valid_pane_id(pane_id) {
            return Err("invalid pane id".into());
        }
        let agent = self
            .machine
            .snapshots()
            .into_iter()
            .find(|agent| agent.target.pane_id == pane_id)
            .ok_or_else(|| "agent pane not found".to_owned())?;
        let content = if show_content && !agent.exited {
            Some(
                self.tmux
                    .capture_bottom(
                        pane_id,
                        config.detection.capture_lines,
                        config.detection.capture_bytes,
                    )
                    .map_err(|error| error.to_string())?,
            )
        } else {
            None
        };
        Ok(json!({"agent": agent, "content": content}))
    }

    pub fn report_metadata(&mut self, report: MetadataReport, now_ms: u64) -> Result<(), String> {
        validate_metadata(&report)?;
        let pane = report.pane_id.clone();
        self.metadata.insert(
            pane.clone(),
            MetadataRecord {
                expires_at_ms: now_ms.saturating_add(report.ttl_ms),
                report,
            },
        );
        self.next_process_scan = Instant::now();
        self.next_capture.insert(pane, Instant::now());
        Ok(())
    }

    pub fn report_agent_event(
        &mut self,
        report: &AgentEventReport,
    ) -> Result<AgentSnapshot, String> {
        if report.version != 1 || !valid_pane_id(&report.pane_id) {
            return Err("invalid agent event envelope".into());
        }
        if report.session_label.as_deref().is_some_and(|label| {
            label.is_empty() || label.chars().count() > 128 || label.chars().any(char::is_control)
        }) {
            return Err("invalid agent session label".into());
        }
        let pane = self
            .panes
            .get(&report.pane_id)
            .ok_or("event pane is not live")?;
        if pane.target.session_id != report.tmux_session_id {
            return Err("event tmux session does not match pane".into());
        }
        let process = self
            .agents
            .get(&pane.root_pid)
            .ok_or("event pane has no live agent")?;
        if process.kind != report.agent {
            return Err("event agent kind does not match process".into());
        }
        if report.agent_pid != 0 && process.fingerprint.pid != report.agent_pid {
            return Err("event process identity does not match".into());
        }
        let instance = self
            .pane_instances
            .get(&report.pane_id)
            .ok_or("event pane has no tracked instance")?
            .clone();
        let was_idle = self.is_idle();
        let result = self.machine.report_event(&instance, report, pane.visible);
        if was_idle
            && result
                .as_ref()
                .is_ok_and(|agent| agent.base_state != BaseState::Idle)
        {
            self.wake();
        }
        result
    }

    pub fn resolve_agent_event(
        &mut self,
        detached: &DetachedAgentEventReport,
    ) -> Result<(AgentEventReport, AgentSnapshot), String> {
        let snapshots = self.machine.snapshots();
        let bound: Vec<_> = snapshots
            .iter()
            .filter(|agent| {
                !agent.exited
                    && agent.kind == detached.agent
                    && agent.hook_session_id.as_deref() == Some(&detached.session_id)
            })
            .collect();
        let chosen = if let Some(pid) = detached.agent_pid {
            let candidates: Vec<_> = snapshots
                .iter()
                .filter(|agent| {
                    !agent.exited
                        && agent.kind == detached.agent
                        && agent
                            .process
                            .as_ref()
                            .is_some_and(|process| process.pid == pid)
                })
                .collect();
            unique_agent(&candidates)?
        } else if bound.len() == 1 {
            bound[0]
        } else if bound.is_empty() {
            if matches!(
                detached.agent,
                crate::model::AgentKind::Trae | crate::model::AgentKind::Opencode
            ) {
                // Shared backends can serve a non-tmux client with the same
                // cwd as a terminal. Never bind an event using cwd alone.
                return Err("agent hook has no verified pane identity".into());
            }
            // CWD is a fallback, never a tiebreaker between live CLIs.
            let cwd = detached
                .cwd
                .as_deref()
                .ok_or("detached hook has no pane identity")?;
            let candidates: Vec<_> = snapshots
                .iter()
                .filter(|agent| {
                    !agent.exited
                        && agent.kind == detached.agent
                        && agent.hook_session_id.is_none()
                        && self
                            .panes
                            .get(&agent.target.pane_id)
                            .is_some_and(|pane| same_directory(&pane.current_path, cwd))
                })
                .collect();
            // Shared Codex backends have no TUI ancestor. For co-located
            // terminals require a unique matching native thread UUID in the
            // live TUI title, never the window name or the active pane.
            if detached.agent == AgentKind::Codex
                && uuid::Uuid::parse_str(&detached.session_id).is_ok()
                && candidates.len() > 1
            {
                let matching: Vec<_> = candidates
                    .iter()
                    .copied()
                    .filter(|agent| {
                        !agent.stale
                            && agent.process.is_some()
                            && agent
                                .verified_session_id
                                .as_ref()
                                .is_none_or(|id| id == &detached.session_id)
                            && self
                                .panes
                                .get(&agent.target.pane_id)
                                .and_then(|pane| {
                                    crate::state_machine::codex_title_identity(&pane.title)
                                })
                                .is_some_and(|prefix| detached.session_id.starts_with(prefix))
                    })
                    .collect();
                unique_agent(&matching)?
            } else {
                unique_agent(&candidates)?
            }
        } else {
            return Err("agent thread is associated with multiple panes".into());
        };
        let pane = self
            .panes
            .get(&chosen.target.pane_id)
            .ok_or("event pane is not live")?;
        let report = AgentEventReport {
            version: detached.version,
            event_id: detached.event_id.clone(),
            agent: detached.agent,
            pane_id: chosen.target.pane_id.clone(),
            tmux_session_id: pane.target.session_id.clone(),
            session_id: detached.session_id.clone(),
            session_label: detached.session_label.clone(),
            agent_pid: detached.agent_pid.unwrap_or(0),
            event: detached.event,
            occurred_at_unix_ms: detached.occurred_at_unix_ms,
            reason_category: detached.reason_category.clone(),
        };
        let snapshot = self.report_agent_event(&report)?;
        Ok((report, snapshot))
    }

    fn decorated_snapshots(&self) -> Vec<AgentSnapshot> {
        // Match Herdr's pane model: /btw and /side are alternate foreground
        // views of one Agent, not independently rendered child runs. Keep the
        // schema field for snapshot-v1 compatibility, but expose only the state
        // inferred from the currently visible pane content/title.
        let mut agents = self.machine.snapshots();
        for agent in &mut agents {
            if !agent.exited
                && !agent.stale
                && self.pane_instances.get(&agent.target.pane_id) == Some(&agent.instance_id)
                && let Some(sample) = self.last_classification.get(&agent.target.pane_id)
                && sample.background_tasks > 0
            {
                agent.background_tasks = sample.background_tasks;
                if matches!(agent.display_state, DisplayState::Idle | DisplayState::Done) {
                    agent.display_state = DisplayState::Background;
                }
            }
            if !agent.exited
                && let Some(pane) = self.panes.get(&agent.target.pane_id)
                && pane.target.session_id == agent.target.session_id
                && pane.target.window_id == agent.target.window_id
            {
                agent
                    .direction_manual_title
                    .clone_from(&pane.direction_manual_title);
                if pane.direction_title && pane.direction_manual_title.is_none() {
                    agent.label.clone_from(&pane.target.window_name);
                    agent.thread_name = Some(agent.label.clone());
                }
            }
        }
        agents
    }

    fn scan_processes(
        &mut self,
        manifests: &ManifestSet,
        now_ms: u64,
        inventory: Vec<Pane>,
    ) -> Result<(), TmuxError> {
        let mut panes = inventory;
        let roots: Vec<_> = panes
            .iter()
            .map(|pane| pane.root_pid)
            .filter(|pid| *pid != 0)
            .collect();
        let agents = self
            .processes
            .agents_for_roots(&roots, &manifests.aliases());
        if self.manage_tmux {
            let interactive = self.processes.interactive_foreground_roots(&agents);
            if crate::task_placement::isolate(self.tmux.server(), &panes, &agents, &interactive) {
                panes = self.tmux.panes()?;
            }
            // Avoid rewriting identical pane options on every scan. Changed panes
            // and wake events publish immediately; periodic repair catches an
            // option changed externally without holding the state lock each tick.
            let mut actions: Vec<_> = panes
                .iter()
                .map(|pane| {
                    (
                        pane.target.pane_id.clone(),
                        pane.target.window_id.clone(),
                        pane.pane_active,
                        interactive.contains(&pane.root_pid),
                    )
                })
                .collect();
            actions.sort();
            let repair_after = if self.is_idle() { 60 } else { 5 };
            let unchanged = self.last_actions.as_ref().is_some_and(|(previous, at)| {
                previous == &actions && at.elapsed() < Duration::from_secs(repair_after)
            });
            if !unchanged
                && self
                    .tmux
                    .publish_agent_actions(&panes, &interactive)
                    .is_ok()
            {
                self.last_actions = Some((actions, Instant::now()));
            }
        }
        for pane in &panes {
            let Some(agent) = agents.get(&pane.root_pid) else {
                continue;
            };
            if manifests.get(agent.kind).rules.is_empty() {
                let snapshot = self.publish_observation(
                    pane,
                    agent.clone(),
                    CachedClassification {
                        background_tasks: 0,
                        state: BaseState::Unknown,
                        reason_category: None,
                        rule_id: None,
                        evidence: None,
                        strong_visible_signal: false,
                    },
                    now_ms,
                );
                self.machine.mark_capture_success(&snapshot.instance_id);
                continue;
            }
            let replaced = self
                .pane_instances
                .get(&pane.target.pane_id)
                .and_then(|instance| self.machine.process(instance))
                .is_some_and(|old| old != &agent.fingerprint);
            if replaced {
                self.last_classification.remove(&pane.target.pane_id);
                self.next_capture
                    .insert(pane.target.pane_id.clone(), Instant::now());
            }
        }
        let live_panes: HashSet<_> = panes
            .iter()
            .filter(|pane| agents.contains_key(&pane.root_pid))
            .map(|pane| pane.target.pane_id.clone())
            .collect();
        let exited: Vec<_> = self
            .pane_instances
            .iter()
            .filter(|(pane, _)| !live_panes.contains(*pane))
            .map(|(pane, instance)| (pane.clone(), instance.clone()))
            .collect();
        for (pane, instance) in exited {
            self.machine.process_exited(&instance, now_ms);
            self.pane_instances.remove(&pane);
            self.last_classification.remove(&pane);
            self.next_capture.remove(&pane);
        }
        self.panes = panes
            .into_iter()
            .map(|pane| (pane.target.pane_id.clone(), pane))
            .collect();
        self.agents = agents;
        Ok(())
    }

    fn capture(
        &mut self,
        pane: &Pane,
        process: AgentProcess,
        config: &Config,
        manifests: &ManifestSet,
        now: Instant,
        now_ms: u64,
        captured: Option<String>,
    ) {
        if captured.is_some()
            && let Some(instance) = self.pane_instances.get(&pane.target.pane_id)
        {
            // A batched capture has already succeeded even when the title is
            // decisive; preserve that evidence when updating capture health.
            self.machine.mark_capture_success(instance);
        }
        if self.observe_decisive_title(pane, &process, config, manifests, now, now_ms) {
            return;
        }
        let pane_id = pane.target.pane_id.clone();
        let content = match captured {
            Some(content) => Ok(content),
            None => self.tmux.capture_bottom(
                &pane_id,
                config.detection.capture_lines.min(40),
                config.detection.capture_bytes,
            ),
        };
        self.apply_capture(pane, process, config, manifests, now, now_ms, content, None);
    }

    fn apply_capture(
        &mut self,
        pane: &Pane,
        process: AgentProcess,
        config: &Config,
        manifests: &ManifestSet,
        now: Instant,
        now_ms: u64,
        content: Result<String, TmuxError>,
        visible: Option<String>,
    ) {
        let pane_id = pane.target.pane_id.clone();
        match content {
            Ok(content) => {
                if let Some(instance) = self.pane_instances.get(&pane_id) {
                    self.machine.mark_capture_success(instance);
                }
                let title = observation_title(&process, &pane.title);
                let result = manifests.classify_sample(process.kind, &content, title, || {
                    visible.or_else(|| self.tmux.capture_visible(&pane_id, 16_384).ok())
                });
                let cached = if result.skip_state_update {
                    self.last_classification.get(&pane_id).cloned().unwrap_or(
                        CachedClassification {
                            background_tasks: 0,
                            state: BaseState::Unknown,
                            reason_category: None,
                            rule_id: result.rule_id,
                            evidence: result.evidence,
                            strong_visible_signal: result.strong_visible_signal,
                        },
                    )
                } else {
                    CachedClassification {
                        background_tasks: result.background_tasks,
                        state: result.state,
                        reason_category: result.reason_category,
                        rule_id: result.rule_id,
                        evidence: result.evidence,
                        strong_visible_signal: result.strong_visible_signal,
                    }
                };
                let snapshot = self.publish_observation(pane, process, cached.clone(), now_ms);
                self.last_classification.insert(pane_id.clone(), cached);
                let interval = if snapshot.base_state == BaseState::Working
                    && result.state == BaseState::Idle
                {
                    100
                } else if self.last_classification[&pane_id].background_tasks > 0 {
                    config.detection.idle_capture_interval_ms
                } else if snapshot.base_state == BaseState::Idle {
                    if config.detection.low_process_churn
                        && self.is_idle()
                        && !self.attached_sessions.contains(&pane.target.session_id)
                    {
                        // Background sessions may settle more slowly; all panes
                        // in a focused session retain the configured cadence.
                        config
                            .detection
                            .idle_capture_interval_ms
                            .max(5_000u64.saturating_mul(self.agents.len().max(1) as u64))
                    } else {
                        config.detection.idle_capture_interval_ms
                    }
                } else {
                    config.detection.active_capture_interval_ms
                };
                let scheduled_from = if config.detection.low_process_churn {
                    Instant::now()
                } else {
                    now
                };
                self.next_capture
                    .insert(pane_id, scheduled_from + Duration::from_millis(interval));
            }
            Err(TmuxError::Interrupted) => {
                // Yielding to an interactive request is not evidence that the
                // agent is stale. Retry the capture after that request finishes.
                self.next_capture.insert(pane_id, now);
            }
            Err(_) => self.capture_failed(&pane_id, config, now, now_ms),
        }
    }

    fn capture_failed(&mut self, pane_id: &str, config: &Config, now: Instant, now_ms: u64) {
        if let Some(instance) = self.pane_instances.get(pane_id) {
            self.machine
                .mark_capture_failure(instance, now_ms, config.detection.stale_grace_ms);
        }
        let scheduled_from = if config.detection.low_process_churn {
            Instant::now()
        } else {
            now
        };
        self.next_capture.insert(
            pane_id.to_owned(),
            scheduled_from + Duration::from_millis(config.detection.active_capture_interval_ms),
        );
    }

    fn observe_decisive_title(
        &mut self,
        pane: &Pane,
        process: &AgentProcess,
        config: &Config,
        manifests: &ManifestSet,
        now: Instant,
        now_ms: u64,
    ) -> bool {
        let pane_id = pane.target.pane_id.clone();
        let title_result = manifests
            .get(process.kind)
            .classify("", observation_title(process, &pane.title));
        // A busy TUI can make capture-pane hit its short timeout. Pane titles
        // are already present in list-panes, so publish decisive signals
        // without relying on an additional capture.
        if !matches!(title_result.state, BaseState::Working | BaseState::Blocked)
            || title_needs_capture(process.kind, title_result.state)
            || self.machine.has_pending_codex_permission(&pane_id)
            || title_result.skip_state_update
        {
            return false;
        }
        let cached = CachedClassification {
            background_tasks: 0,
            state: title_result.state,
            reason_category: title_result.reason_category,
            rule_id: title_result.rule_id,
            evidence: title_result.evidence,
            strong_visible_signal: title_result.strong_visible_signal,
        };
        self.publish_observation(pane, process.clone(), cached.clone(), now_ms);
        self.last_classification.insert(pane_id.clone(), cached);
        self.next_capture.insert(
            pane_id,
            now + Duration::from_millis(config.detection.active_capture_interval_ms),
        );
        true
    }

    #[allow(dead_code)]
    fn observe_without_capture(
        &mut self,
        pane: &Pane,
        process: AgentProcess,
        config: &Config,
        manifests: &ManifestSet,
        now: Instant,
        now_ms: u64,
    ) {
        let pane_id = pane.target.pane_id.clone();
        let title_result = manifests
            .get(process.kind)
            .classify("", observation_title(&process, &pane.title));
        let cached = if matches!(title_result.state, BaseState::Working | BaseState::Blocked)
            && !title_needs_capture(process.kind, title_result.state)
            && !self.machine.has_pending_codex_permission(&pane_id)
            && !title_result.skip_state_update
        {
            CachedClassification {
                background_tasks: 0,
                state: title_result.state,
                reason_category: title_result.reason_category,
                rule_id: title_result.rule_id,
                evidence: title_result.evidence,
                strong_visible_signal: title_result.strong_visible_signal,
            }
        } else {
            self.last_classification
                .get(&pane_id)
                .cloned()
                .unwrap_or(CachedClassification {
                    background_tasks: 0,
                    state: BaseState::Unknown,
                    reason_category: None,
                    rule_id: None,
                    evidence: None,
                    strong_visible_signal: false,
                })
        };
        self.publish_observation(pane, process, cached.clone(), now_ms);
        self.last_classification.insert(pane_id.clone(), cached);
        self.next_capture.insert(
            pane_id,
            now + Duration::from_millis(config.detection.active_capture_interval_ms),
        );
    }

    fn publish_observation(
        &mut self,
        pane: &Pane,
        process: AgentProcess,
        cached: CachedClassification,
        now_ms: u64,
    ) -> AgentSnapshot {
        let metadata = self
            .metadata
            .get(&pane.target.pane_id)
            .filter(|item| item.expires_at_ms > now_ms)
            .map(|item| &item.report);
        let kind = metadata.and_then(|item| item.kind).unwrap_or(process.kind);
        let label = metadata
            .and_then(|item| item.label.as_ref())
            .filter(|label| !label.is_empty())
            .cloned()
            .unwrap_or_else(|| {
                if meaningful_window_label(&pane.target.window_name) {
                    pane.target.window_name.clone()
                } else {
                    kind.display_name().to_owned()
                }
            });
        let reason_category = cached.reason_category.or_else(|| {
            (cached.state == BaseState::Blocked)
                .then(|| metadata.and_then(|item| item.reason_hint.clone()))
                .flatten()
        });
        let resume_session_id = process.resume_session_id.clone();
        let snapshot = self.machine.observe_estimate(Observation {
            kind,
            target: pane.target.clone(),
            process: process.fingerprint,
            label,
            state: cached.state,
            reason_category,
            rule_id: cached.rule_id,
            evidence: cached.evidence,
            strong_visible_signal: cached.strong_visible_signal,
            visible: pane.visible,
            manifest_version: 1,
            hook_session_id: metadata.and_then(|item| item.session_id.clone()),
            observed_at_ms: now_ms,
        });
        let snapshot = if kind == AgentKind::Codex {
            self.machine
                .observe_codex_identity_at(
                    &snapshot.instance_id,
                    &pane.title,
                    resume_session_id.as_deref(),
                    now_ms,
                )
                .unwrap_or(snapshot)
        } else {
            snapshot
        };
        if let Some(previous) = self
            .pane_instances
            .insert(pane.target.pane_id.clone(), snapshot.instance_id.clone())
        {
            if previous != snapshot.instance_id {
                self.machine.process_exited(&previous, now_ms);
            }
        }
        let snapshot = if kind == AgentKind::Codex {
            let snapshot = snapshot
                .hook_session_id
                .as_deref()
                .and_then(crate::hooks::codex_thread_name)
                .and_then(|name| self.machine.set_thread_name(&snapshot.instance_id, name))
                .unwrap_or(snapshot);
            // A bound hook session is authoritative even before it reports a
            // title. The pane title can still show the previous Codex task
            // while the new session is starting, so only use it before a
            // session identity has been bound.
            if snapshot.thread_name.is_none() && snapshot.hook_session_id.is_none() {
                codex_thread_name_from_pane_title(&pane.title)
                    .and_then(|name| self.machine.set_thread_name(&snapshot.instance_id, name))
                    .unwrap_or(snapshot)
            } else {
                snapshot
            }
        } else {
            snapshot
        };
        let progress = if kind == AgentKind::Codex {
            codex_task_progress(&pane.title, snapshot.thread_name.as_deref())
        } else {
            None
        };
        self.machine
            .set_task_progress(&snapshot.instance_id, progress)
            .unwrap_or(snapshot)
    }
}

// The configured Codex title ends with task-progress, after thread-title.
// Only publish an explicit fraction from that item; absent progress stays absent.
fn codex_task_progress(
    title: &str,
    thread_name: Option<&str>,
) -> Option<crate::model::TaskProgress> {
    let title = codex_title_without_identity(title);
    if !title.to_ascii_lowercase().starts_with("codex | ")
        || thread_name.is_some_and(|name| title.trim_end().ends_with(name))
    {
        return None;
    }
    static PROGRESS: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let pattern = PROGRESS.get_or_init(|| {
        regex::Regex::new(r"(?i)(\d+)\s*/\s*(\d+)(?:\s+(?:tasks?|steps?))?$").unwrap()
    });
    let values = pattern.captures(title.trim())?;
    let completed = values[1].parse().ok()?;
    let total = values[2].parse().ok()?;
    (total > 0 && completed <= total).then_some(crate::model::TaskProgress { completed, total })
}

fn codex_thread_name_from_pane_title(title: &str) -> Option<String> {
    let title = codex_title_without_identity(title);
    let (app, rest) = title.trim().split_once(" | ")?;
    if !app.trim().eq_ignore_ascii_case("codex") {
        return None;
    }
    let rest = rest.trim();
    let candidate = if let Some((state, name)) = rest.split_once(" | ") {
        if !codex_title_state(state) {
            return None;
        }
        name.trim()
    } else {
        let (state, activity_and_name) = rest.split_once(char::is_whitespace)?;
        if !codex_title_state(state) {
            return None;
        }
        strip_codex_activity(activity_and_name.trim_start())
    };

    static PROGRESS_SUFFIX: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let progress_suffix = PROGRESS_SUFFIX.get_or_init(|| {
        regex::Regex::new(r"(?i)(?:\s*\|\s*|\s+)\d+\s*/\s*\d+(?:\s+(?:tasks?|steps?))?$").unwrap()
    });
    let name = progress_suffix.replace(candidate, "");
    let name = name.trim();
    (meaningful_window_label(name)
        && name.chars().count() <= 128
        && !name.chars().any(char::is_control))
    .then(|| name.to_owned())
}

fn codex_title_without_identity(title: &str) -> &str {
    if crate::state_machine::codex_title_identity(title).is_some()
        && let Some((label, _)) = title.rsplit_once(" | ")
    {
        return label;
    }
    title
}

fn codex_title_state(value: &str) -> bool {
    matches!(
        value
            .split_whitespace()
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str(),
        "ready"
            | "working"
            | "waiting"
            | "blocked"
            | "approval"
            | "permission"
            | "error"
            | "starting"
            | "connecting"
            | "compacting"
            | "reviewing"
    )
}

fn strip_codex_activity(value: &str) -> &str {
    if let Some((activity, name)) = value.split_once(char::is_whitespace)
        && !activity.is_empty()
        && activity
            .chars()
            .all(|character| !character.is_alphanumeric())
    {
        return name.trim_start();
    }
    value
}

fn valid_pane_id(value: &str) -> bool {
    value
        .strip_prefix('%')
        .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|byte| byte.is_ascii_digit()))
}

fn validate_metadata(report: &MetadataReport) -> Result<(), String> {
    if !valid_pane_id(&report.pane_id) {
        return Err("pane_id must match %<digits>".into());
    }
    if report.ttl_ms == 0 || report.ttl_ms > 300_000 {
        return Err("ttl_ms must be in 1..=300000".into());
    }
    if report.conversation_id.is_some()
        != (report.conversation_role.is_some() && report.conversation_state.is_some())
    {
        return Err(
            "conversation_id, conversation_role and conversation_state must be supplied together"
                .into(),
        );
    }
    for (name, value, limit) in [
        ("label", report.label.as_deref(), 128),
        ("session_id", report.session_id.as_deref(), 256),
        ("conversation_id", report.conversation_id.as_deref(), 128),
        (
            "conversation_label",
            report.conversation_label.as_deref(),
            128,
        ),
    ] {
        if value.is_some_and(|value| value.len() > limit || value.chars().any(char::is_control)) {
            return Err(format!("{name} is invalid"));
        }
    }
    if report.reason_hint.as_deref().is_some_and(|value| {
        value.is_empty()
            || value.len() > 64
            || !value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    }) {
        return Err("reason_hint must be a category identifier".into());
    }
    Ok(())
}

// Live dialogs distinguish automatic review from user input, even with a stale Trae spinner.
fn unique_agent<'a>(candidates: &[&'a AgentSnapshot]) -> Result<&'a AgentSnapshot, String> {
    match candidates {
        [agent] => Ok(agent),
        [] => Err("no matching live agent pane".into()),
        _ => Err("ambiguous live agent panes; refusing to guess".into()),
    }
}

fn same_directory(left: &str, right: &str) -> bool {
    left == right
        || std::fs::canonicalize(left)
            .ok()
            .zip(std::fs::canonicalize(right).ok())
            .is_some_and(|(left, right)| left == right)
}

fn attached_sessions(clients: &str) -> HashSet<String> {
    clients
        .lines()
        .filter_map(|line| line.split('\u{1f}').nth(3))
        .filter(|id| crate::attachment::valid_id(id, '$'))
        .map(str::to_owned)
        .collect()
}

pub(crate) fn observation_title<'a>(process: &AgentProcess, title: &'a str) -> &'a str {
    let wrapper = process.kind != AgentKind::Antigravity
        || !title.starts_with("Workbench antigravity ")
        || crate::process::is_antigravity_workbench_wrapper(process);
    transport_title(process.kind, title, wrapper)
}

fn transport_title(kind: AgentKind, title: &str, wrapper: bool) -> &str {
    if kind == AgentKind::Antigravity && title.starts_with("Workbench antigravity ") && !wrapper {
        ""
    } else {
        title
    }
}

fn title_needs_capture(kind: AgentKind, state: BaseState) -> bool {
    matches!(
        (kind, state),
        (AgentKind::Codex, BaseState::Blocked)
            | (AgentKind::Trae, BaseState::Blocked | BaseState::Working)
    )
}

fn meaningful_window_label(label: &str) -> bool {
    !label.trim().is_empty()
        && !matches!(
            label.trim().to_ascii_lowercase().as_str(),
            "agent" | "shell" | "terminal" | "zsh" | "bash" | "fish" | "sh"
        )
}

fn tmux_numeric_id(value: &str) -> u64 {
    value
        .get(1..)
        .and_then(|digits| digits.parse().ok())
        .unwrap_or(u64::MAX)
}

#[allow(dead_code)]
fn _display_interval(state: DisplayState, config: &Config) -> u64 {
    match state {
        DisplayState::Background | DisplayState::Idle => config.detection.idle_capture_interval_ms,
        _ => config.detection.active_capture_interval_ms,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stale_acp_title_does_not_mask_native_antigravity_state() {
        let manifests = ManifestSet::load(std::path::Path::new("/does/not/exist")).unwrap();
        let manifest = manifests.get(AgentKind::Antigravity);
        let running = "────────────\n> \n────────────\nesc to cancel  auto · Gemini Neon · high\n";
        let idle = "────────────\n> \n────────────\n? for shortcuts  auto · Gemini Neon · high\n";
        for stale in [
            "Workbench antigravity Idle",
            "Workbench antigravity Working",
            "Workbench antigravity Blocked approval",
        ] {
            let title = transport_title(AgentKind::Antigravity, stale, false);
            assert_eq!(manifest.classify(running, title).state, BaseState::Working);
            assert_eq!(manifest.classify(idle, title).state, BaseState::Idle);
            let background = "────────────\n> \n────────────\n  ● [19:37:14] /usr/bin/sleep 150 running\n────────────\n? for shortcuts  auto · Gemini Neon · high · 1 task(s) · /tasks\n";
            let state = manifest.classify(background, title);
            assert_eq!(state.state, BaseState::Idle);
            assert_eq!(state.rule_id.as_deref(), Some("agy-idle-background"));
            assert_eq!(state.background_tasks, 1);
            let duplicate = background.replace(
                "────────────\n? for shortcuts",
                "  ● [19:38:02] /usr/bin/sleep 150 running\n────────────\n? for shortcuts",
            );
            assert_eq!(
                manifest.classify(&duplicate, title).state,
                BaseState::Unknown
            );
            assert_eq!(
                manifest
                    .classify(&(background.to_owned() + "later output\n"), title)
                    .state,
                BaseState::Unknown
            );
            assert_eq!(
                manifest
                    .classify(
                        &background.replace("? for shortcuts", "esc to cancel  "),
                        title
                    )
                    .state,
                BaseState::Unknown
            );
        }
        let acp = transport_title(
            AgentKind::Antigravity,
            "Workbench antigravity Working",
            true,
        );
        assert_eq!(manifest.classify("", acp).state, BaseState::Working);
        assert_eq!(
            transport_title(AgentKind::Dsh, "Workbench dsh Idle", false),
            "Workbench dsh Idle"
        );
    }

    #[test]
    fn explicit_target_refresh_updates_the_reusable_pane_inventory() {
        if crate::command::new("tmux").arg("-V").output().is_err() {
            return;
        }
        let directory = tempfile::Builder::new()
            .prefix("wb-target-cache-")
            .tempdir()
            .unwrap();
        let socket = directory.path().join("tmux.sock");
        struct ServerCleanup(std::path::PathBuf);
        impl Drop for ServerCleanup {
            fn drop(&mut self) {
                let _ = crate::command::new("tmux")
                    .arg("-S")
                    .arg(&self.0)
                    .arg("kill-server")
                    .output();
            }
        }
        let _cleanup = ServerCleanup(socket.clone());
        let run = |args: &[&str]| {
            let output = crate::command::new("tmux")
                .arg("-S")
                .arg(&socket)
                .args(args)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8(output.stdout).unwrap().trim().to_owned()
        };
        let pane = run(&[
            "-f",
            "/dev/null",
            "new-session",
            "-d",
            "-P",
            "-F",
            "#{pane_id}",
            "-s",
            "old",
            "sleep 30",
        ]);
        run(&["new-session", "-d", "-s", "new", "sleep 30"]);
        let mut detector = Detector::new(ServerIdentity::from_socket(socket.clone()).unwrap());
        detector.surface_panes = Some(detector.tmux.panes().unwrap());
        assert_eq!(
            detector
                .surface_panes
                .as_ref()
                .unwrap()
                .iter()
                .find(|p| p.target.pane_id == pane)
                .unwrap()
                .target
                .session_name,
            "old"
        );

        run(&["move-window", "-s", &pane, "-t", "new:"]);
        detector.refresh_targets().unwrap();
        detector.surface_inventory_at = Some(Instant::now());
        let reusable = detector
            .recent_surface_panes(Duration::from_secs(1))
            .unwrap();
        assert_eq!(
            reusable
                .iter()
                .find(|p| p.target.pane_id == pane)
                .unwrap()
                .target
                .session_name,
            "new"
        );
    }

    #[test]
    fn task_progress_uses_an_explicit_title_item_and_never_a_thread_name() {
        for title in [
            "Codex | Working | Layout | 2/5",
            "codex | Working ⠦ Layout 2/5 tasks",
            "codex | Ready | Layout | 2/5 | 01a153e9-75cb-7151-99f4-2ab4d...",
        ] {
            let progress = codex_task_progress(title, Some("Layout")).unwrap();
            assert_eq!(progress.completed, 2);
            assert_eq!(progress.total, 5);
        }
        assert_eq!(
            codex_thread_name_from_pane_title(
                "codex | Ready | Layout | 2/5 | 01a153e9-75cb-7151-99f4-2ab4d..."
            )
            .as_deref(),
            Some("Layout")
        );
        for title in [
            "Codex | Ready | Layout",
            "Codex | Working | Layout | 6/5",
            "Codex | Ready | 0/0",
            "Other | Ready | Layout | 2/5",
        ] {
            assert!(codex_task_progress(title, Some("Layout")).is_none());
        }
        assert!(codex_task_progress("Codex | Ready | Fix 2/5", Some("Fix 2/5")).is_none());
    }

    #[test]
    fn background_counts_are_live_and_leave_the_composer_idle() {
        let manifests = ManifestSet::load(std::path::Path::new("/does/not/exist")).unwrap();
        let mut detector = routing_detector();
        let pane = detector.panes["%42"].clone();
        let mut process = detector.agents[&42].clone();
        process.kind = AgentKind::Antigravity;
        process.fingerprint.pid = 4321;
        for count in [2, 1, 0] {
            let status = if count > 0 {
                format!(
                    "  ● [17:53:04] sleep 10 running\n────────────\n? for shortcuts  auto · Gemini Neon · high · {count} task(s) · /tasks"
                )
            } else {
                "? for shortcuts  auto · Gemini Neon · high".into()
            };
            let screen = format!("────────────\n> \n────────────\n{status}\n");
            detector.apply_capture(
                &pane,
                process.clone(),
                &Config::default(),
                &manifests,
                Instant::now(),
                5000 - count * 100,
                Ok(screen.clone()),
                Some(screen),
            );
            let agent = detector
                .machine_snapshots()
                .into_iter()
                .find(|a| a.kind == AgentKind::Antigravity && !a.exited)
                .unwrap();
            assert_eq!(agent.background_tasks, count);
            assert_eq!(agent.base_state, BaseState::Idle);
            assert_eq!(
                agent.display_state,
                if count > 0 {
                    DisplayState::Background
                } else {
                    DisplayState::Idle
                }
            );
        }
        let codex = manifests.get(AgentKind::Codex);
        for count in [1, 2] {
            let plural = if count == 1 { "" } else { "s" };
            let screen = format!(
                "{count} background terminal{plural} running · /ps to view\n› Ask Codex to do anything\ngpt-6"
            );
            let state = codex.classify(&screen, "");
            assert_eq!(state.background_tasks, count, "{state:?}");
        }
    }

    #[test]
    fn hookless_idle_resume_reconciles_through_detector_publication() {
        let mut detector = routing_detector();
        let mut pane = detector.panes["%42"].clone();
        pane.title = "codex | Ready | 01a153e9-75cb-7151-99f4-2ab4d...".into();
        let cached = || CachedClassification {
            background_tasks: 0,
            state: BaseState::Idle,
            reason_category: None,
            rule_id: None,
            evidence: None,
            strong_visible_signal: false,
        };
        let process = detector.agents[&42].clone();
        let old = detector.publish_observation(&pane, process.clone(), cached(), 10);
        detector.machine.process_exited(&old.instance_id, 20);
        detector.pane_instances.remove("%42");
        let mut resumed = process;
        resumed.fingerprint.pid = 100;
        resumed.resume_session_id = Some("01a153e9-75cb-7151-99f4-2ab4d9ffeed7".into());
        let current = detector.publish_observation(&pane, resumed, cached(), 30);
        let agents: Vec<_> = detector
            .machine
            .snapshots()
            .into_iter()
            .filter(|agent| agent.target.pane_id == "%42")
            .collect();
        assert_eq!(agents.len(), 1);
        assert_eq!(agents[0].instance_id, current.instance_id);
        assert_eq!(agents[0].state_source, crate::model::StateSource::Screen);
        assert!(agents[0].attention.is_none());
    }

    fn routing_detector() -> Detector {
        let mut detector =
            Detector::new(ServerIdentity::from_socket("/tmp/routing-test".into()).unwrap());
        let golden: crate::model::Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        for pid in [42, 43] {
            let mut target = golden.agents[0].target.clone();
            target.pane_id = format!("%{pid}");
            let process = crate::model::ProcessFingerprint {
                pid,
                started_at_ticks: pid as u64,
                proc_start_ticks: None,
                executable: "codex".into(),
            };
            let observation = Observation {
                kind: AgentKind::Codex,
                target: target.clone(),
                process: process.clone(),
                label: "test".into(),
                state: BaseState::Idle,
                reason_category: None,
                rule_id: None,
                evidence: None,
                strong_visible_signal: true,
                visible: false,
                manifest_version: 1,
                hook_session_id: None,
                observed_at_ms: 0,
            };
            let agent = detector.machine.observe_estimate(observation);
            detector
                .pane_instances
                .insert(target.pane_id.clone(), agent.instance_id);
            detector.agents.insert(
                pid,
                AgentProcess {
                    kind: AgentKind::Codex,
                    fingerprint: process,
                    resume_session_id: None,
                },
            );
            detector.panes.insert(
                target.pane_id.clone(),
                Pane {
                    target,
                    root_pid: pid,
                    title: "test".into(),
                    current_command: "codex".into(),
                    current_path: "/tmp".into(),
                    role: None,
                    direction_title: false,
                    direction_manual_title: None,
                    visible: false,
                    window_active: false,
                    pane_active: false,
                    pane_last: false,
                    session_visible: false,
                    content_revision: "1".into(),
                },
            );
        }
        detector
    }

    #[test]
    fn interrupted_first_batch_does_not_claim_an_observation_or_delay_retry() {
        let mut detector = routing_detector();
        let now = Instant::now();
        detector.last_surface_attempt = Some(now);
        detector.next_process_scan = now + Duration::from_secs(10);
        detector.next_capture.insert("%42".into(), now);
        detector.set_interactive_waiters(Arc::new(AtomicUsize::new(1)));
        detector.set_sampling_interruptible(true);
        let directory = tempfile::tempdir().unwrap();
        let manifests = ManifestSet::load(directory.path()).unwrap();
        let before = detector.machine_snapshots();
        assert!(matches!(
            detector.tick(&Config::default(), &manifests, 1234),
            Err(TmuxError::Interrupted)
        ));
        assert_eq!(detector.machine_snapshots(), before);
        assert_eq!(detector.next_capture.get("%42"), Some(&now));
        assert!(!detector.next_capture.contains_key("%43"));
    }

    #[test]
    fn interrupted_capture_preserves_agent_health_and_is_retried() {
        let mut detector = routing_detector();
        detector.set_interactive_waiters(Arc::new(AtomicUsize::new(1)));
        detector.set_sampling_interruptible(true);
        let pane = detector.panes["%42"].clone();
        let process = detector.agents[&42].clone();
        let directory = tempfile::tempdir().unwrap();
        let manifests = ManifestSet::load(directory.path()).unwrap();
        let now = Instant::now();

        detector.capture(
            &pane,
            process,
            &Config::default(),
            &manifests,
            now,
            100,
            None,
        );

        let agent = detector
            .machine_snapshots()
            .into_iter()
            .find(|agent| agent.target.pane_id == pane.target.pane_id)
            .unwrap();
        assert!(
            !agent.stale,
            "preempted sampling must not invalidate an agent"
        );
        assert_eq!(detector.next_capture.get(&pane.target.pane_id), Some(&now));
    }

    #[test]
    fn detached_codex_shared_cwd_requires_one_matching_native_title() {
        let mut detector = routing_detector();
        let id = uuid::Uuid::new_v4().to_string();
        let report = DetachedAgentEventReport {
            version: 1,
            agent_pid: None,
            event_id: "native".into(),
            agent: AgentKind::Codex,
            session_id: id.clone(),
            session_label: None,
            event: crate::model::AgentEventType::Working,
            occurred_at_unix_ms: 10,
            reason_category: None,
            cwd: Some("/tmp".into()),
        };
        let title = format!("codex | Ready | Inbox | {}...", &id[..29]);
        assert!(detector.resolve_agent_event(&report).is_err());
        for pane in detector.panes.values_mut() {
            pane.title = title.clone();
        }
        assert!(detector.resolve_agent_event(&report).is_err());
        for (key, pane) in detector.panes.iter_mut() {
            if key != "%42" {
                pane.title.clear();
            }
        }
        assert_eq!(
            detector
                .resolve_agent_event(&report)
                .unwrap()
                .1
                .target
                .pane_id,
            "%42"
        );
    }

    #[test]
    fn detached_routing_never_guesses_and_refresh_preserves_other_bindings() {
        let mut detector = routing_detector();
        let mut report = DetachedAgentEventReport {
            version: 1,
            agent_pid: None,
            event_id: "first".into(),
            agent: AgentKind::Codex,
            session_id: "one".into(),
            session_label: None,
            event: crate::model::AgentEventType::Working,
            occurred_at_unix_ms: 10,
            reason_category: None,
            cwd: Some("/tmp".into()),
        };
        assert!(
            detector
                .resolve_agent_event(&report)
                .unwrap_err()
                .contains("ambiguous")
        );
        assert!(
            detector
                .machine_snapshots()
                .iter()
                .all(|s| s.hook_session_id.is_none())
        );
        report.agent_pid = Some(42);
        let (_, first) = detector.resolve_agent_event(&report).unwrap();
        assert_eq!(first.target.pane_id, "%42");
        let guard = detector.hook_replay_guard(&first.instance_id);
        detector.refresh_process_inventory();
        assert_eq!(
            detector
                .machine_snapshots()
                .iter()
                .find(|s| s.target.pane_id == "%42")
                .unwrap(),
            &first
        );
        assert_eq!(detector.hook_replay_guard(&first.instance_id), guard);
        report.agent_pid = Some(999);
        assert!(detector.resolve_agent_event(&report).is_err());
        report.agent_pid = None;
        report.event_id = "next".into();
        report.occurred_at_unix_ms = 20;
        assert_eq!(
            detector
                .resolve_agent_event(&report)
                .unwrap()
                .1
                .target
                .pane_id,
            "%42"
        );
        report.agent_pid = Some(42);
        report.session_id = "background".into();
        report.event_id = "child-stop".into();
        report.event = crate::model::AgentEventType::Stop;
        assert!(detector.resolve_agent_event(&report).is_err());
        assert_eq!(
            detector
                .machine_snapshots()
                .iter()
                .find(|s| s.target.pane_id == "%42")
                .unwrap()
                .base_state,
            BaseState::Working
        );
    }

    #[test]
    fn cwd_aliases_match_without_matching_missing_paths() {
        let temp = tempfile::tempdir().unwrap();
        let alias = temp.path().join("alias");
        let real = temp.path().join("real");
        std::fs::create_dir(&real).unwrap();
        std::os::unix::fs::symlink(&real, &alias).unwrap();
        assert!(same_directory(
            alias.to_str().unwrap(),
            real.to_str().unwrap()
        ));
        assert!(!same_directory("/missing-one", "/missing-two"));
    }

    #[test]
    fn action_required_needs_overlay_capture() {
        assert!(title_needs_capture(AgentKind::Codex, BaseState::Blocked));
        assert!(title_needs_capture(AgentKind::Trae, BaseState::Blocked));
        assert!(title_needs_capture(AgentKind::Trae, BaseState::Working));
        assert!(!title_needs_capture(AgentKind::Codex, BaseState::Working));
        assert!(!title_needs_capture(AgentKind::Claude, BaseState::Blocked));
    }

    #[test]
    fn unmatched_checkpoint_remains_pending_until_process_discovery() {
        let server = ServerIdentity::from_socket("/tmp/workbench-checkpoint-test".into()).unwrap();
        let mut detector = Detector::new(server);
        let checkpoint = crate::checkpoint::RuntimeCheckpoint {
            version: 1,
            server_incarnation: "server:1".into(),
            runtime_id: "runtime".into(),
            process_fingerprint: "42:100:/bin/codex".into(),
            previous_state: "working".into(),
            attention_seq: 0,
            seen_seq: 0,
            hook_session_id: Some("thread".into()),
            delivered_event_ids: Vec::new(),
            pending: Vec::new(),
            recent_endpoint: None,
            ..Default::default()
        };

        assert_eq!(
            detector.restore_checkpoints(std::slice::from_ref(&checkpoint), 500),
            vec![checkpoint]
        );
    }

    #[test]
    fn metadata_requires_bounded_ttl_and_safe_fields() {
        let base = MetadataReport {
            pane_id: "%1".into(),
            kind: Some(AgentKind::Codex),
            label: Some("build".into()),
            session_id: Some("session-1".into()),
            reason_hint: Some("approval".into()),
            conversation_id: None,
            conversation_role: None,
            conversation_label: None,
            conversation_state: None,
            conversation_active: false,
            ttl_ms: 5_000,
        };
        assert!(validate_metadata(&base).is_ok());
        let mut invalid = base.clone();
        invalid.pane_id = "%1;run-shell".into();
        assert!(validate_metadata(&invalid).is_err());
        let mut invalid = base;
        invalid.ttl_ms = 300_001;
        assert!(validate_metadata(&invalid).is_err());

        let mut prompt_text = MetadataReport {
            pane_id: "%1".into(),
            kind: None,
            label: None,
            session_id: None,
            reason_hint: Some("please approve this command".into()),
            conversation_id: None,
            conversation_role: None,
            conversation_label: None,
            conversation_state: None,
            conversation_active: false,
            ttl_ms: 1_000,
        };
        assert!(validate_metadata(&prompt_text).is_err());
        prompt_text.reason_hint = Some("approval".into());
        assert!(validate_metadata(&prompt_text).is_ok());
    }

    #[test]
    fn generic_window_names_do_not_hide_agent_kind() {
        assert!(!meaningful_window_label("agent"));
        assert!(!meaningful_window_label("shell"));
        assert!(meaningful_window_label("release-fix"));
    }

    #[test]
    fn conversation_metadata_requires_complete_identity_and_state() {
        let mut report = MetadataReport {
            pane_id: "%1".into(),
            kind: Some(AgentKind::Codex),
            label: None,
            session_id: None,
            reason_hint: None,
            conversation_id: Some("thread-main".into()),
            conversation_role: None,
            conversation_label: None,
            conversation_state: Some(DisplayState::Working),
            conversation_active: true,
            ttl_ms: 5_000,
        };
        assert!(validate_metadata(&report).is_err());
        report.conversation_role = Some(ConversationRole::Main);
        assert!(validate_metadata(&report).is_ok());
    }
}
