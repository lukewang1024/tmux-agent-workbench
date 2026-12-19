//! Node-local publication and per-session reading receipts for Workbench rules.
mod peer;

pub use peer::{apply_publication, peer_status, peer_sync};
use std::io::{ErrorKind, Read};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use super::*;
use crate::model::{BaseState, DisplayState, HookHealth, StateSource};

const MAX_PACK: u64 = 16 * 1024;
const PACK_FILE: &str = "agent-rules.json";
const AUDIENCE_FILE: &str = "agent-rules-audience.json";

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Publication {
    schema: u32,
    executor_autonomy: String,
    owner_coordination: String,
}

struct Pack {
    version: String,
    text: String,
    peer: Option<peer::Binding>,
}

impl Pack {
    fn load(paths: &Paths) -> Result<Option<Self>, String> {
        if let Some(source) = private_config::<Publication>(&paths.config_dir.join(PACK_FILE))? {
            return Self::compile(source).map(Some);
        }
        peer::load(paths)
    }

    fn compile(source: Publication) -> Result<Self, String> {
        let normalize = |text: String| -> Result<String, String> {
            let text = text.replace("\r\n", "\n").trim().to_owned();
            if text.is_empty()
                || text.chars().any(|ch| ch.is_control() && ch != '\n')
                || text.lines().any(|line| line.trim_start().starts_with('#'))
            {
                return Err(
                    "a rule section is empty or contains a heading or control character".into(),
                );
            }
            Ok(text)
        };
        if source.schema != 1 {
            return Err("unsupported Workbench rules schema".into());
        }
        let executor = normalize(source.executor_autonomy)?;
        let owner = normalize(source.owner_coordination)?;
        let text = format!(
            "## Workbench Executor autonomy\n\n{executor}\n\n## Workbench Owner coordination\n\n{owner}\n"
        );
        let version = format!("{:x}", Sha256::digest(text.as_bytes()));
        Ok(Self {
            version,
            text,
            peer: None,
        })
    }

    fn node(&self) -> &str {
        self.peer
            .as_ref()
            .map_or("local", |peer| peer.node.as_str())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ApprovedAudience {
    version: String,
    directions: HashSet<Uuid>,
    #[serde(default)]
    allow_unlisted_local: bool,
}

impl ApprovedAudience {
    fn load(paths: &Paths, pack: &Pack) -> Result<Option<Self>, String> {
        let approval: Option<Self> = private_config(&paths.config_dir.join(AUDIENCE_FILE))?;
        Ok(approval.filter(|approval| approval.version == pack.version))
    }

    fn includes(&self, direction: Uuid) -> bool {
        self.allow_unlisted_local || self.directions.contains(&direction)
    }
}

fn private_config<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Option<T>, String> {
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(format!(
                "cannot open Workbench rules configuration: {error}"
            ));
        }
    };
    let metadata = file.metadata().map_err(|error| error.to_string())?;
    if !metadata.is_file()
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o077 != 0
    {
        return Err(
            "Workbench rules configuration must be a private file owned by this user".into(),
        );
    }
    let mut bytes = Vec::new();
    file.take(MAX_PACK + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() as u64 > MAX_PACK {
        return Err("Workbench rules configuration exceeds 16 KiB".into());
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|error| error.to_string())
}

fn require_pack(paths: &Paths) -> Result<Pack, String> {
    Pack::load(paths)?.ok_or("no Workbench rules publication is installed on this node".into())
}

pub fn version(paths: &Paths) -> Result<Value, String> {
    Ok(json!({ "version": require_pack(paths)?.version }))
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
struct Recipient {
    instance: String,
    pid: u32,
    started: u64,
    process_start: u64,
}

impl Recipient {
    fn of(agent: &AgentSnapshot) -> Option<Self> {
        let process = agent.process.as_ref()?;
        Some(Self {
            instance: agent.instance_id.clone(),
            pid: process.pid,
            started: process.started_at_ticks,
            process_start: process.identity_ticks(),
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    Pending,
    Queued,
    Delivered,
    ReadConfirmed,
    Failed,
    Unsupported,
    Offline,
}

#[derive(Deserialize, Serialize)]
struct Receipt {
    direction: Option<Uuid>,
    recipient: Recipient,
    id: Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    attempted_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    failed_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    queued_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    offered_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    delivered_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    read_at: Option<u64>,
}

impl Receipt {
    fn new(direction: impl Into<Option<Uuid>>, recipient: &Recipient, id: Uuid) -> Self {
        Self {
            direction: direction.into(),
            recipient: recipient.clone(),
            id,
            attempted_at: None,
            failed_at: None,
            queued_at: None,
            offered_at: None,
            delivered_at: None,
            read_at: None,
        }
    }

    fn status(&self) -> (Status, Option<&'static str>) {
        if self.read_at.is_some() {
            (Status::ReadConfirmed, None)
        } else if self.delivered_at.is_some() {
            (Status::Delivered, None)
        } else if self.queued_at.is_some() {
            (Status::Queued, None)
        } else if self.failed_at.is_some()
            || self
                .attempted_at
                .is_some_and(|attempted| at().saturating_sub(attempted) > 8_000)
        {
            (Status::Failed, Some("enqueue_unconfirmed"))
        } else if self.attempted_at.is_some() {
            (Status::Pending, Some("awaiting_queue_confirmation"))
        } else {
            (Status::Pending, Some("hook_context_offered"))
        }
    }
}

type Receipts = Vec<Receipt>;

fn release_dir(paths: &Paths, server: &ServerIdentity, pack: &Pack) -> PathBuf {
    let directory = pack.peer.as_ref().map_or_else(
        || paths.state_dir.join("agent-rules").join("local"),
        |binding| binding.directory(paths),
    );
    directory.join(&server.key).join(&pack.version)
}

fn receipt_file(paths: &Paths, server: &ServerIdentity, pack: &Pack, thread: Uuid) -> PathBuf {
    release_dir(paths, server, pack)
        .join("threads")
        .join(format!("{thread}.json"))
}

fn at() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn message(
    pack: &Pack,
    direction: impl Into<Option<Uuid>>,
    thread: Uuid,
    receipt: Uuid,
) -> Result<String, String> {
    MessageEnvelope::new(
        receipt,
        MessageSender::workbench(),
        MessageAddress { node: Some(pack.node().into()), direction: direction.into(), thread: Some(thread) },
        MessageContent::RulesVersion { digest: pack.version.clone() },
        pack.text.clone(),
        Some(format!(
            "Read these updated Workbench rules, then record your reading with `tmux-agent-workbench rules ack --version {} --receipt {receipt}`. Continue your current work or wait for an assignment as appropriate. The receipt records reading and requires no chat reply.",
            pack.version
        )),
    ).queue_text(thread)
}

fn local_direction(tmux: &Tmux, session: &str, direction: Uuid) -> Result<bool, String> {
    let current = session_info(tmux, session)?.1;
    Ok(current == direction.to_string()
        && host_owner(tmux, session)?.is_empty()
        && owner_close_marker(tmux, session)? != current)
}

fn managed(pane: &PaneRole, group: &[PaneRole], direction: Uuid) -> bool {
    pane.direction == direction.to_string() && (pane.is_expert() || pane.owner(group).is_some())
}

fn find_recipient_pane(
    tmux: &Tmux,
    pack: &Pack,
    target: &crate::model::TmuxTarget,
    direction: Option<Uuid>,
) -> Result<Option<PaneRole>, String> {
    let session = &target.session_id;
    let (_, current) = session_info(tmux, session)?;
    if Uuid::parse_str(&current).ok() != direction {
        return Ok(None);
    }
    if pack.peer.is_none() {
        let Some(direction) = direction else {
            return Ok(None);
        };
        if !local_direction(tmux, session, direction)? {
            return Ok(None);
        }
    } else if direction.is_some() && owner_close_marker(tmux, session)? == current {
        return Ok(None);
    }
    let group = panes(tmux, session)?;
    Ok(group
        .iter()
        .find(|pane| {
            !pane.dead
                && pane.pane == target.pane_id
                && pane.window == target.window_id
                && (pack.peer.is_some()
                    || direction.is_some_and(|value| managed(pane, &group, value)))
        })
        .cloned())
}

fn hook_capable(kind: AgentKind) -> bool {
    matches!(
        kind,
        AgentKind::Codex | AgentKind::Claude | AgentKind::Opencode | AgentKind::Trae
    )
}

fn local_process(agent: &AgentSnapshot) -> Option<AgentProcess> {
    let process = AgentProcess {
        kind: agent.kind,
        fingerprint: agent.process.clone()?,
        resume_session_id: None,
    };
    (agent.kind != AgentKind::Codex || process::uses_local_codex_queue(&process)).then_some(process)
}

/// This readback is scoped to rules. Other Workbench workflows continue to
/// use the daemon's binding. In particular it never overwrites a hook ID.
fn bind_open_resumes(snapshot: &mut Snapshot) -> HashSet<String> {
    let mut recovered = HashSet::new();
    for agent in &mut snapshot.agents {
        if agent.kind != AgentKind::Codex
            || !live(agent)
            || agent.relay_focus.is_some()
            || agent.verified_session_id.is_some()
            || agent.hook_session_id.is_some()
            || agent.needs_hook_review()
        {
            continue;
        }
        if let Some(thread) =
            local_process(agent).and_then(|process| process::live_codex_resume_rollout(&process))
        {
            agent.verified_session_id = Some(thread);
            recovered.insert(agent.instance_id.clone());
        }
    }
    recovered
}

/// The old hook protocol still supplies title and grouping context. Rules use
/// that same output channel after the daemon has accepted the lifecycle event.
pub(crate) fn hook_context(
    paths: &Paths,
    snapshot: &Snapshot,
    agent: &AgentSnapshot,
    native_id: &str,
    event: &str,
    payload: &Value,
) -> Result<Option<String>, String> {
    if !matches!(event, "SessionStart" | "UserPromptSubmit")
        || !hook_capable(agent.kind)
        || (event == "SessionStart" && agent.kind == AgentKind::Opencode)
    {
        return Ok(None);
    }
    let Some(pack) = Pack::load(paths)? else {
        return Ok(None);
    };
    let Some(session) = Session::verify(paths, agent)
        .filter(|session| session.native_id == native_id && local_process(agent).is_some())
    else {
        return Ok(None);
    };
    let server = ServerIdentity::from_socket(snapshot.server.clone().into())
        .map_err(|err| err.to_string())?;
    if pack.peer.as_ref().is_some_and(|peer| !peer.owns(&server)) {
        return Ok(None);
    }
    let tmux = Tmux::new(server.clone());
    let direction = Uuid::parse_str(&session_info(&tmux, &agent.target.session_id)?.1).ok();
    if find_recipient_pane(&tmux, &pack, &agent.target, direction)?.is_none()
        || (pack.peer.is_none()
            && !ApprovedAudience::load(paths, &pack)?
                .is_some_and(|scope| direction.is_some_and(|direction| scope.includes(direction))))
        || Session::by_thread(paths, snapshot, session.thread).is_none()
    {
        return Ok(None);
    }
    let recipient = Recipient::of(agent).ok_or("Agent process unavailable")?;
    let file = receipt_file(paths, &server, &pack, session.thread);
    let prompt = payload.get("prompt").and_then(Value::as_str);
    let receipts: Receipts = crate::state_file::read(&file)?;
    let delivered = observed_message(&receipts, &pack, direction, session.thread, prompt)?;
    if delivered.is_none() && withholding_context(&receipts, &recipient) {
        return Ok(None);
    }
    crate::state_file::update(&file, |receipts: &mut Receipts| {
        if let Some(receipt) = observed_message(receipts, &pack, direction, session.thread, prompt)?
        {
            record_observation(receipts, direction, &recipient, receipt);
            return Ok(None);
        }
        if withholding_context(receipts, &recipient) {
            return Ok(None);
        }
        let mut entry = Receipt::new(direction, &recipient, Uuid::new_v4());
        entry.offered_at = Some(at());
        let text = message(&pack, direction, session.thread, entry.id)?;
        receipts.push(entry);
        Ok(Some(text))
    })
}

fn withholding_context(receipts: &Receipts, recipient: &Recipient) -> bool {
    receipts.iter().any(|entry| {
        entry.recipient == *recipient
            || (entry.attempted_at.is_some()
                && !receipts
                    .iter()
                    .any(|other| other.id == entry.id && other.read_at.is_some()))
    })
}

fn observed_message(
    receipts: &Receipts,
    pack: &Pack,
    direction: impl Into<Option<Uuid>>,
    thread: Uuid,
    prompt: Option<&str>,
) -> Result<Option<Uuid>, String> {
    let direction = direction.into();
    let Some(prompt) = prompt.filter(|text| text.starts_with("[Workbench message] ")) else {
        return Ok(None);
    };
    for entry in receipts
        .iter()
        .filter(|entry| entry.direction == direction && entry.attempted_at.is_some())
    {
        if prompt.trim_end() == message(pack, direction, thread, entry.id)?.trim_end() {
            return Ok(Some(entry.id));
        }
    }
    Ok(None)
}

fn record_observation(
    receipts: &mut Receipts,
    direction: impl Into<Option<Uuid>>,
    recipient: &Recipient,
    id: Uuid,
) {
    let direction = direction.into();
    if let Some(entry) = receipts.iter_mut().find(|entry| {
        entry.direction == direction && entry.recipient == *recipient && entry.id == id
    }) {
        entry.delivered_at.get_or_insert_with(at);
    } else {
        let mut entry = Receipt::new(direction, recipient, id);
        entry.delivered_at = Some(at());
        receipts.push(entry);
    }
}

fn caller_context(paths: &Paths, server: &ServerIdentity) -> Result<VerifiedCaller, String> {
    let caller = match require_caller(paths, server) {
        Ok(caller) => caller,
        Err(error) => {
            // With a shared Codex backend only the backend's immediate tool
            // process has authority to name its thread. A rollout readback
            // cannot substitute a pane or an arbitrary environment override.
            let Some(process::DirectionCaller::CodexTool(thread)) =
                process::direction_caller().ok().flatten()
            else {
                return Err(error);
            };
            let mut current = snapshot(paths, server)?;
            let recovered = bind_open_resumes(&mut current);
            if !current.agents.iter().any(|agent| {
                recovered.contains(&agent.instance_id)
                    && agent.verified_session_id.as_deref() == Some(thread.as_str())
            }) {
                return Err(error);
            }
            super::verified_caller_in_snapshot(
                paths,
                server,
                Caller::Local(process::DirectionCaller::CodexTool(thread)),
                current,
            )?
        }
    };
    let direction =
        Uuid::parse_str(&caller.identity.direction).map_err(|error| error.to_string())?;
    if !local_direction(
        &Tmux::new(server.clone()),
        &caller.identity.session,
        direction,
    )? || caller.identity.owner.is_none()
    {
        return Err("the calling Agent is outside a locally owned Workbench direction".into());
    }
    Ok(caller)
}

fn self_receipt(
    paths: &Paths,
    server: &ServerIdentity,
    pack: &Pack,
) -> Result<(Option<Uuid>, Uuid, Recipient, PathBuf), String> {
    if pack.peer.is_some() {
        return peer::self_receipt(paths, server, pack);
    }
    let caller = caller_context(paths, server)?;
    let direction =
        Uuid::parse_str(&caller.identity.direction).map_err(|error| error.to_string())?;
    if !ApprovedAudience::load(paths, pack)?.is_some_and(|scope| scope.includes(direction)) {
        return Err(
            "the caller's direction is outside the approved audience for this version".into(),
        );
    }
    let mut current = snapshot(paths, server)?;
    let recovered = bind_open_resumes(&mut current);
    let thread = caller
        .thread
        .or_else(|| {
            current
                .agents
                .iter()
                .find(|agent| {
                    agent.instance_id == caller.instance && recovered.contains(&agent.instance_id)
                })
                .and_then(|agent| workflow_thread(paths, agent))
        })
        .ok_or("the calling Agent has no verified thread")?;
    let session = Session::by_thread(paths, &current, thread)
        .filter(|session| {
            session.agent.instance_id == caller.instance && local_process(session.agent).is_some()
        })
        .ok_or("the calling Agent no longer owns this thread")?;
    let recipient = Recipient::of(session.agent).ok_or("Agent process unavailable")?;
    let file = receipt_file(paths, server, pack, thread);
    Ok((Some(direction), thread, recipient, file))
}

pub fn read(paths: &Paths, server: &ServerIdentity) -> Result<String, String> {
    let pack = require_pack(paths)?;
    let (direction, thread, recipient, file) = self_receipt(paths, server, &pack)?;
    crate::state_file::update(&file, |receipts: &mut Receipts| {
        if !receipts
            .iter()
            .any(|entry| entry.direction == direction && entry.recipient == recipient)
        {
            receipts.push(Receipt::new(direction, &recipient, Uuid::new_v4()));
        }
        let entry = receipts
            .iter_mut()
            .rev()
            .find(|entry| entry.direction == direction && entry.recipient == recipient)
            .expect("receipt exists");
        entry.offered_at.get_or_insert_with(at);
        message(&pack, direction, thread, entry.id)
    })
}

pub fn acknowledge(
    paths: &Paths,
    server: &ServerIdentity,
    version: &str,
    id: Uuid,
) -> Result<Value, String> {
    let pack = require_pack(paths)?;
    if pack.version != version {
        return Err("that Workbench rules version is no longer current".into());
    }
    let (direction, thread, recipient, file) = self_receipt(paths, server, &pack)?;
    crate::state_file::update(&file, |receipts: &mut Receipts| {
        let entry = receipts
            .iter_mut()
            .find(|entry| {
                entry.direction == direction && entry.recipient == recipient && entry.id == id
            })
            .ok_or("no matching receipt for the calling Agent process and thread")?;
        entry.delivered_at.get_or_insert_with(at);
        let read_at = *entry.read_at.get_or_insert_with(at);
        Ok(json!({ "version": version, "node": pack.node(), "thread": thread, "read_at": read_at }))
    })
}

fn audience(
    paths: &Paths,
    pack: &Pack,
    own: Uuid,
    approved: bool,
) -> Result<HashSet<Uuid>, String> {
    let audience = ApprovedAudience::load(paths, pack)?
        .ok_or("no local audience was approved for this Workbench rules publication")?;
    if !approved {
        if audience.includes(own) {
            return Ok(HashSet::from([own]));
        }
    } else if audience.directions.contains(&own) {
        return Ok(audience.directions);
    }
    Err("the caller's direction is outside the approved audience for this version".into())
}

#[derive(Serialize)]
struct Row {
    direction: Option<Uuid>,
    pane: Option<String>,
    role: Option<&'static str>,
    thread: Option<Uuid>,
    recipient: Option<Recipient>,
    kind: Option<AgentKind>,
    state: Status,
    reason: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    evidence: Option<Evidence>,
}

#[derive(Serialize)]
struct Evidence {
    attempted_at: Option<u64>,
    queued_at: Option<u64>,
    offered_at: Option<u64>,
    delivered_at: Option<u64>,
    read_at: Option<u64>,
}

impl From<&Receipt> for Evidence {
    fn from(receipt: &Receipt) -> Self {
        Self {
            attempted_at: receipt.attempted_at,
            queued_at: receipt.queued_at,
            offered_at: receipt.offered_at,
            delivered_at: receipt.delivered_at,
            read_at: receipt.read_at,
        }
    }
}

fn latest_receipt<'a>(
    receipts: &'a Receipts,
    direction: impl Into<Option<Uuid>>,
    recipient: &Recipient,
) -> Option<&'a Receipt> {
    let direction = direction.into();
    receipts
        .iter()
        .filter(|entry| entry.direction == direction && entry.recipient == *recipient)
        .max_by_key(|entry| {
            (
                entry.read_at,
                entry.delivered_at,
                entry.queued_at,
                entry.offered_at,
                entry.attempted_at,
            )
        })
}

struct Scan<'a> {
    paths: &'a Paths,
    server: &'a ServerIdentity,
    pack: &'a Pack,
    current: &'a Snapshot,
    capabilities: HashMap<String, bool>,
    remaining: u16,
}

impl Scan<'_> {
    fn inspect(&mut self, row: &mut Row, pane: &PaneRole) -> Result<(), String> {
        let Some(session) = Session::by_pane(self.paths, self.current, pane).filter(|session| {
            Session::by_thread(self.paths, self.current, session.thread).is_some()
        }) else {
            if row.kind.is_some_and(|kind| !hook_capable(kind)) {
                row.state = Status::Unsupported;
                row.reason = Some("no_supported_transport");
            }
            return Ok(());
        };
        let Some(recipient) = Recipient::of(session.agent) else {
            return Ok(());
        };
        let direction = row.direction;
        row.thread = Some(session.thread);
        row.recipient = Some(recipient.clone());
        let file = receipt_file(self.paths, self.server, self.pack, session.thread);
        let receipts: Receipts = crate::state_file::read(&file)?;
        (row.state, row.reason) =
            if let Some(entry) = latest_receipt(&receipts, direction, &recipient) {
                row.evidence = Some(entry.into());
                entry.status()
            } else if withholding_context(&receipts, &recipient) {
                (Status::Pending, Some("prior_process_enqueue_unresolved"))
            } else if let Some(reason) = queue_readiness(
                &session,
                &mut self.capabilities,
                self.pack.peer.as_ref().is_none_or(|peer| peer.native_queue),
            ) {
                let state = if matches!(
                    reason,
                    "no_verified_queue" | "no_supported_transport" | "foreign_codex_backend"
                ) {
                    Status::Unsupported
                } else {
                    Status::Pending
                };
                (state, Some(reason))
            } else if self.remaining == 0 {
                (Status::Pending, Some("eligible_for_queue"))
            } else {
                self.remaining -= 1;
                let result = enqueue(
                    self.paths,
                    self.server,
                    self.pack,
                    direction,
                    &session,
                    &recipient,
                    &file,
                )?;
                let receipts = crate::state_file::read::<Receipts>(&file)?;
                row.evidence = latest_receipt(&receipts, direction, &recipient).map(Evidence::from);
                result
            };
        Ok(())
    }
}

pub fn synchronize(
    paths: &Paths,
    server: &ServerIdentity,
    approved: bool,
    limit: u16,
    dry_run: bool,
) -> Result<Value, String> {
    let pack = require_pack(paths)?;
    let mut caller = caller_context(paths, server)?;
    let own = Uuid::parse_str(&caller.identity.direction).map_err(|error| error.to_string())?;
    let audience = audience(paths, &pack, own, approved)?;
    bind_open_resumes(&mut caller.snapshot);
    let tmux = Tmux::new(server.clone());
    let mut scan = Scan {
        paths,
        server,
        pack: &pack,
        current: &caller.snapshot,
        capabilities: HashMap::new(),
        remaining: if dry_run { 0 } else { limit },
    };
    let mut rows = Vec::new();
    let mut present = HashSet::new();
    let mut excluded_nonagent_panes = 0;
    for tmux_session in &caller.snapshot.sessions {
        let session_id = &tmux_session.session_id;
        let Ok((_, direction)) = session_info(&tmux, session_id) else {
            continue;
        };
        let Ok(direction) = Uuid::parse_str(&direction) else {
            continue;
        };
        if !audience.contains(&direction) {
            continue;
        }
        if !local_direction(&tmux, session_id, direction)? {
            continue;
        }
        present.insert(direction);
        let group = panes(&tmux, session_id)?;
        for pane in group.iter().filter(|pane| managed(pane, &group, direction)) {
            let candidate = caller
                .snapshot
                .agents
                .iter()
                .filter(|agent| {
                    agent.target.pane_id == pane.pane
                        && agent.target.window_id == pane.window
                        && agent.target.session_id == pane.session
                })
                .max_by_key(|agent| (live(agent), agent.updated_at_unix_ms));
            // Direction options are inherited by auxiliary and ordinary shell
            // panes. A process observation or an explicit Agent thread marker
            // is needed before an absent process can count as a recipient.
            let saved_thread = if pane.dead || candidate.is_none_or(|agent| !live(agent)) {
                Uuid::parse_str(&pane.thread).ok().filter(|_| {
                    super::tmux(
                        &tmux,
                        &["show-options", "-pqv", "-t", &pane.pane, THREAD_OPTION],
                    )
                    .is_ok_and(|value| value == pane.thread)
                })
            } else {
                None
            };
            if candidate.is_none() && saved_thread.is_none() {
                excluded_nonagent_panes += 1;
                continue;
            }
            let mut row = Row {
                direction: Some(direction),
                pane: Some(pane.pane.clone()),
                role: Some(if pane.role() == Role::Subagent {
                    "executor"
                } else {
                    "owner"
                }),
                thread: saved_thread,
                recipient: None,
                kind: candidate.map(|agent| agent.kind),
                state: Status::Pending,
                reason: Some("unverified_session"),
                evidence: None,
            };
            if pane.dead || candidate.is_none_or(|agent| agent.exited) {
                row.state = Status::Offline;
                row.reason = Some("agent_exited");
            } else {
                scan.inspect(&mut row, pane)?;
            }
            rows.push(row);
        }
    }
    let unobserved = audience.difference(&present).collect::<Vec<_>>();
    if !dry_run {
        for direction in &audience {
            let index = release_dir(paths, server, &pack)
                .join("inventory")
                .join(format!("{direction}.json"));
            crate::state_file::update(&index, |state: &mut Value| {
                *state = json!({
                    "node": "local", "server": server.key, "version": pack.version,
                    "direction": direction, "observed_at": at(), "offline": !present.contains(direction),
                    "targets": rows.iter().filter(|row| row.direction == Some(*direction)).collect::<Vec<_>>(),
                });
                Ok(())
            })?;
        }
    }
    Ok(json!({
        "version": pack.version, "node": "local", "server": server.key,
        "audience": audience, "unobserved_directions": unobserved, "targets": rows,
        "enqueue_attempts": if dry_run { 0 } else { limit - scan.remaining },
        "excluded_nonagent_panes": excluded_nonagent_panes,
    }))
}

fn queue_readiness(
    session: &Session<'_>,
    capabilities: &mut HashMap<String, bool>,
    native_queue: bool,
) -> Option<&'static str> {
    let agent = session.agent;
    if matches!(
        agent.display_state,
        DisplayState::Blocked | DisplayState::Unknown
    ) {
        return Some("agent_not_ready");
    }
    // A public native queue for the actual executable avoids any TUI input.
    // Other CLIs receive context only through a verified lifecycle boundary.
    if agent.kind != AgentKind::Codex || !native_queue {
        return Some(if hook_capable(agent.kind) {
            "next_lifecycle_hook"
        } else {
            "no_supported_transport"
        });
    }
    if !verified_queue_lifecycle(session) {
        return Some("unverified_lifecycle");
    }
    if local_process(agent).is_none() {
        return Some("foreign_codex_backend");
    }
    let executable = &agent.process.as_ref().expect("verified process").executable;
    if !*capabilities
        .entry(executable.clone())
        .or_insert_with(|| native_queue_supported(executable))
    {
        return Some("no_verified_queue");
    }
    None
}

fn verified_queue_lifecycle(session: &Session<'_>) -> bool {
    let agent = session.agent;
    if agent.hook_health == HookHealth::Healthy {
        return true;
    }
    if agent.hook_health == HookHealth::Missing
        && agent.hook_session_id.is_none()
        && !matches!(agent.base_state, BaseState::Blocked | BaseState::Unknown)
    {
        return local_process(agent)
            .and_then(|process| process::live_codex_resume_rollout(&process))
            .as_deref()
            == Some(session.native_id.as_str());
    }
    // A stable disagreement between the screen and the last hook affects the
    // activity display. A native queue works for either activity state when
    // both session identity fields still bind the same original thread.
    agent.hook_health == HookHealth::Conflict
        && agent.state_source == StateSource::Hook
        && !matches!(agent.base_state, BaseState::Blocked | BaseState::Unknown)
        && agent.hook_session_id.as_deref() == Some(session.native_id.as_str())
        && agent.verified_session_id.as_deref() == Some(session.native_id.as_str())
}

fn native_queue_supported(executable: &str) -> bool {
    is_native_codex_path(executable)
        && crate::manager_session::command_output(
            crate::command::new(executable).args(["queue", "--help"]),
            Duration::from_secs(2),
        )
        .is_ok_and(|output| {
            let help = String::from_utf8_lossy(&output.stdout);
            output.status.success()
                && help.contains("codex queue")
                && help.contains("--thread")
                && help.contains("--message")
        })
}

fn enqueue(
    paths: &Paths,
    server: &ServerIdentity,
    pack: &Pack,
    direction: Option<Uuid>,
    session: &Session<'_>,
    recipient: &Recipient,
    file: &Path,
) -> Result<(Status, Option<&'static str>), String> {
    let mut latest = snapshot(paths, server)?;
    bind_open_resumes(&mut latest);
    let tmux = Tmux::new(server.clone());
    let Some(current) = find_recipient_pane(&tmux, pack, &session.agent.target, direction)?
        .as_ref()
        .and_then(|row| Session::by_pane(paths, &latest, row))
        .filter(|current| {
            current.thread == session.thread
                && Recipient::of(current.agent).as_ref() == Some(recipient)
                && Session::by_thread(paths, &latest, current.thread).is_some()
                && verified_queue_lifecycle(current)
                && !matches!(
                    current.agent.display_state,
                    DisplayState::Blocked | DisplayState::Unknown
                )
        })
    else {
        return Ok((Status::Pending, Some("recipient_changed")));
    };
    if current.require_delivery().is_err() {
        return Ok((Status::Pending, Some("agent_not_ready")));
    }
    let Some(process) = local_process(current.agent) else {
        return Ok((Status::Unsupported, Some("foreign_codex_backend")));
    };
    let Some(environment) = process::agent_environment(&process, QUEUE_ENVIRONMENT) else {
        return Ok((Status::Pending, Some("recipient_changed")));
    };
    let receipt = Uuid::new_v4();
    let body = message(pack, direction, current.thread, receipt)?;
    let started = crate::state_file::update(file, |receipts: &mut Receipts| {
        if !require_pack(paths)
            .is_ok_and(|current| current.version == pack.version && current.peer == pack.peer)
            || withholding_context(receipts, recipient)
        {
            return Ok(false);
        }
        let mut entry = Receipt::new(direction, recipient, receipt);
        entry.attempted_at = Some(at());
        receipts.push(entry);
        Ok(true)
    })?;
    if started {
        let queued = crate::manager_session::command_output(
            queue_command(&process.fingerprint.executable, &environment).args([
                "queue",
                "--thread",
                &current.native_id,
                "--message",
                &body,
            ]),
            Duration::from_secs(6),
        )
        .is_ok_and(|output| {
            output.status.success() && confirmed_by_queue(&output.stdout, &current.native_id)
        });
        crate::state_file::update(file, |receipts: &mut Receipts| {
            if let Some(entry) = receipts.iter_mut().find(|entry| {
                entry.direction == direction && entry.id == receipt && entry.recipient == *recipient
            }) {
                if queued {
                    entry.queued_at.get_or_insert_with(at);
                } else {
                    entry.failed_at.get_or_insert_with(at);
                }
            }
            Ok(())
        })?;
    }
    Ok(latest_receipt(
        &crate::state_file::read::<Receipts>(file)?,
        direction,
        recipient,
    )
    .map(Receipt::status)
    .unwrap_or((Status::Pending, Some("prior_process_enqueue_unresolved"))))
}

fn confirmed_by_queue(output: &[u8], thread: &str) -> bool {
    String::from_utf8_lossy(output).lines().any(|line| {
        let Some((id, recipient)) = line
            .strip_prefix("Queued message ")
            .and_then(|line| line.strip_suffix('.'))
            .and_then(|line| line.split_once(" for thread "))
        else {
            return false;
        };
        Uuid::parse_str(id).is_ok() && recipient == thread
    })
}

#[derive(Deserialize)]
struct GatewayCatalog {
    nodes: Vec<CatalogNode>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogNode {
    id: String,
    state: String,
    #[serde(default)]
    snapshot_available: bool,
    #[serde(default)]
    catalog_stale: bool,
    #[serde(default)]
    agents: Vec<CatalogAgent>,
    rules: Option<PeerReport>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct PeerReport {
    schema: u32,
    node: String,
    enrolled: u64,
    state: String,
    version: Option<String>,
    revision: Option<u64>,
    #[serde(default)]
    counts: HashMap<String, usize>,
    checked_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    native_queue: Option<bool>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct CatalogAgent {
    id: String,
    kind: String,
    direction: Option<String>,
    thread: Option<String>,
    #[serde(default, skip_serializing)]
    exited: bool,
    #[serde(default, skip_serializing)]
    stale: bool,
    #[serde(default, skip_serializing)]
    terminated_at: Option<u64>,
}

impl CatalogAgent {
    fn is_live(&self) -> bool {
        !self.exited && !self.stale && self.terminated_at.is_none()
    }
}

#[derive(Default, Deserialize, Serialize)]
struct NodeInventory {
    observed_at: u64,
    nodes: Vec<NodeObservation>,
}

#[derive(Deserialize, Serialize)]
struct NodeObservation {
    node: String,
    state: Status,
    reason: String,
    active_agents: usize,
    #[serde(default)]
    inactive_agents: usize,
    targets: Vec<CatalogAgent>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rules: Option<PeerReport>,
}

pub fn observe_nodes(
    paths: &Paths,
    server: &ServerIdentity,
    gateway_port: u16,
) -> Result<Value, String> {
    let pack = require_pack(paths)?;
    let caller = caller_context(paths, server)?;
    let own = Uuid::parse_str(&caller.identity.direction).map_err(|error| error.to_string())?;
    let approved = audience(paths, &pack, own, true)?;
    let catalog = gateway_catalog(gateway_port)?;
    let observed_at = at();
    let path = release_dir(paths, server, &pack).join(format!("gateway-{gateway_port}.json"));
    crate::state_file::update(&path, |previous: &mut NodeInventory| {
        if previous.observed_at <= observed_at {
            *previous = node_inventory(catalog, &approved, previous, &pack.version);
            previous.observed_at = observed_at;
        }
        Ok(json!({ "version": pack.version, "gateway_port": gateway_port, "inventory": previous }))
    })
}

fn gateway_catalog(gateway_port: u16) -> Result<GatewayCatalog, String> {
    // This endpoint already filters its catalog by the gateway's node ACL.
    // Query the local instance without redirects, node secrets, or connector writes.
    let url = format!("http://127.0.0.1:{gateway_port}/api/workspace");
    // Drain stdout while curl runs. A workspace catalog can exceed a pipe's
    // capacity. Curl bounds the transfer time and response size.
    let output = crate::command::new("curl")
        .args([
            "-q",
            "--noproxy",
            "*",
            "--proto",
            "=http",
            "--fail",
            "--silent",
            "--max-time",
            "8",
            "--max-filesize",
            "8388608",
            &url,
        ])
        .output()
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err("the local Workbench gateway did not authorize or return a catalog".into());
    }
    let catalog: GatewayCatalog = serde_json::from_slice(&output.stdout)
        .map_err(|error| format!("invalid Workbench gateway catalog: {error}"))?;
    if !catalog.nodes.iter().any(|node| node.id == "local") {
        return Err("the gateway catalog does not include this local node".into());
    }
    Ok(catalog)
}

fn node_inventory(
    catalog: GatewayCatalog,
    approved: &HashSet<Uuid>,
    previous: &NodeInventory,
    version: &str,
) -> NodeInventory {
    let in_scope = |agent: &CatalogAgent| {
        agent
            .direction
            .as_deref()
            .and_then(|direction| Uuid::parse_str(direction).ok())
            .is_some_and(|direction| approved.contains(&direction))
    };
    let nodes = catalog
        .nodes
        .into_iter()
        .filter(|node| node.id != "local")
        .map(|node| {
            let last = previous.nodes.iter().find(|entry| entry.node == node.id);
            let fresh = node.snapshot_available && !node.catalog_stale;
            let report = node.rules.filter(|report| {
                report.schema == 1 && report.node == node.id && report.enrolled > 0
            });
            let installed = report.as_ref().is_some_and(|report| {
                report.state == "installed" && report.version.as_deref() == Some(version)
            });
            let (state, reason) = match (node.state.as_str(), fresh) {
                ("online", true) if installed => (Status::Pending, "rules_version_installed"),
                ("online", true) if report.is_some() => {
                    (Status::Pending, "waiting_for_peer_rules_reconciliation")
                }
                ("online", true) => (Status::Unsupported, "no_rules_capability"),
                ("online", false) => (Status::Pending, "no_verified_node_snapshot"),
                _ => (Status::Offline, "waiting_for_paired_node"),
            };
            let (active_agents, inactive_agents, targets) = if fresh && node.state == "online" {
                let active = node.agents.iter().filter(|agent| agent.is_live()).count();
                let inactive = node.agents.len() - active;
                (
                    active,
                    inactive,
                    node.agents
                        .into_iter()
                        .filter(|agent| agent.is_live() && (installed || in_scope(agent)))
                        .collect(),
                )
            } else {
                last.map(|entry| {
                    (
                        entry.active_agents,
                        entry.inactive_agents,
                        entry
                            .targets
                            .iter()
                            .filter(|agent| {
                                entry.rules.as_ref().is_some_and(|report| {
                                    report.version.as_deref() == Some(version)
                                        && report.state == "installed"
                                }) || in_scope(agent)
                            })
                            .cloned()
                            .collect(),
                    )
                })
                .unwrap_or_default()
            };
            NodeObservation {
                node: node.id,
                state,
                reason: reason.into(),
                active_agents,
                inactive_agents,
                targets,
                rules: report.or_else(|| {
                    (!fresh || node.state != "online")
                        .then(|| last.and_then(|entry| entry.rules.clone()))
                        .flatten()
                }),
            }
        })
        .collect();
    NodeInventory {
        observed_at: 0,
        nodes,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn pack(executor: &str) -> Pack {
        Pack::compile(Publication {
            schema: 1,
            executor_autonomy: executor.into(),
            owner_coordination: "Coordinate dependencies.".into(),
        })
        .unwrap()
    }

    fn recipient(pid: u32) -> Recipient {
        Recipient {
            instance: "agent".into(),
            pid,
            started: 17,
            process_start: 23,
        }
    }

    #[test]
    fn version_hashes_the_shared_sections_and_rejects_other_content_fields() {
        let canonical = pack("Complete the assigned work.\nCheck the result.");
        assert_eq!(
            canonical.version,
            pack("\r\nComplete the assigned work.\r\nCheck the result.\r\n").version
        );
        assert_ne!(
            canonical.version,
            pack("Complete the assigned work.").version
        );
        assert_eq!(
            canonical.version,
            format!("{:x}", Sha256::digest(canonical.text.as_bytes()))
        );
        let extra = json!({"schema": 1, "executor_autonomy": "A", "owner_coordination": "B", "private": "C"});
        assert!(serde_json::from_value::<Publication>(extra).is_err());
        assert!(
            Pack::compile(Publication {
                schema: 1,
                executor_autonomy: "A\n## Other".into(),
                owner_coordination: "B".into(),
            })
            .is_err()
        );
    }

    #[test]
    fn publication_must_be_a_private_regular_file() {
        let temporary = tempfile::tempdir().unwrap();
        let path = temporary.path().join(PACK_FILE);
        let other = temporary.path().join("private-machine-settings");
        fs::write(&other, "{}").unwrap();
        symlink(&other, &path).unwrap();
        assert!(private_config::<Publication>(&path).is_err());
        fs::remove_file(&path).unwrap();
        fs::File::create_new(&path).unwrap();
        fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o644)).unwrap();
        assert!(private_config::<Publication>(&path).is_err());
        fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o600)).unwrap();
        let bytes = serde_json::to_vec(&json!({
            "schema": 1, "executor_autonomy": "A", "owner_coordination": "B",
        }))
        .unwrap();
        fs::write(&path, bytes).unwrap();
        assert!(private_config::<Publication>(&path).unwrap().is_some());
    }

    #[test]
    fn queue_confirmation_and_observed_prompt_do_not_count_as_read() {
        let direction = Uuid::new_v4();
        let thread = Uuid::new_v4();
        let id = Uuid::new_v4();
        let pack = pack("Executor fixture.");
        let native = format!("Queued message {id} for thread {thread}.\n");
        assert!(confirmed_by_queue(native.as_bytes(), &thread.to_string()));
        assert!(!confirmed_by_queue(
            native.as_bytes(),
            &Uuid::new_v4().to_string()
        ));
        assert!(!confirmed_by_queue(b"", &thread.to_string()));

        let mut receipt = Receipt::new(direction, &recipient(1), id);
        receipt.attempted_at = Some(at());
        receipt.queued_at = Some(at());
        let mut receipts = vec![receipt];
        assert_eq!(receipts[0].status(), (Status::Queued, None));
        let wire = message(&pack, direction, thread, id).unwrap();
        assert_eq!(
            observed_message(&receipts, &pack, direction, thread, Some(&wire)).unwrap(),
            Some(id)
        );
        assert_eq!(
            observed_message(&receipts, &pack, direction, Uuid::new_v4(), Some(&wire)).unwrap(),
            None
        );
        assert_eq!(
            observed_message(&receipts, &pack, Uuid::new_v4(), thread, Some(&wire)).unwrap(),
            None
        );
        assert_eq!(
            observed_message(
                &receipts,
                &pack,
                direction,
                thread,
                Some("[Workbench message] copy")
            )
            .unwrap(),
            None
        );
        // A resumed process must see an actual matching prompt before it can
        // confirm a delivery that was queued against the old process.
        assert!(latest_receipt(&receipts, direction, &recipient(2)).is_none());
        record_observation(&mut receipts, direction, &recipient(2), id);
        record_observation(&mut receipts, direction, &recipient(2), id);
        assert_eq!(receipts.len(), 2);
        assert_eq!(receipts[1].status(), (Status::Delivered, None));
        assert!(latest_receipt(&receipts, Uuid::new_v4(), &recipient(2)).is_none());
    }

    #[test]
    fn ambiguous_enqueue_survives_restart_without_a_second_attempt() {
        let direction = Uuid::new_v4();
        let mut entry = Receipt::new(direction, &recipient(1), Uuid::new_v4());
        entry.attempted_at = Some(1);
        let temporary = tempfile::tempdir().unwrap();
        let file = temporary.path().join("receipts.json");
        crate::state_file::update(&file, |receipts: &mut Receipts| {
            receipts.push(entry);
            Ok(())
        })
        .unwrap();
        let receipts = crate::state_file::read::<Receipts>(&file).unwrap();
        assert_eq!(
            receipts[0].status(),
            (Status::Failed, Some("enqueue_unconfirmed"))
        );
        assert!(withholding_context(&receipts, &recipient(1)));
        assert!(withholding_context(&receipts, &recipient(2)));
    }

    #[test]
    fn offline_paired_nodes_keep_only_previously_visible_approved_targets() {
        let allowed = Uuid::new_v4();
        let other = Uuid::new_v4();
        let observed = node_inventory(serde_json::from_value(json!({"nodes": [
            {"id": "local", "state": "online"},
            {"id": "peer", "state": "online", "snapshotAvailable": true, "agents": [
                {"id": "visible", "kind": "codex", "direction": allowed, "thread": Uuid::new_v4()},
                {"id": "foreign", "kind": "claude", "direction": other},
                {"id": "exited", "kind": "codex", "direction": allowed, "exited": true},
                {"id": "old-record", "kind": "claude", "direction": allowed, "terminatedAt": 12},
                {"id": "stale", "kind": "codex", "direction": allowed, "stale": true}
            ]},
            {"id": "old", "state": "online", "snapshotAvailable": false},
        ]})).unwrap(), &HashSet::from([allowed]), &NodeInventory::default(), "fixture-version");
        assert_eq!(observed.nodes.len(), 2);
        assert_eq!(observed.nodes[0].state, Status::Unsupported);
        assert_eq!(observed.nodes[1].state, Status::Pending);
        assert_eq!(observed.nodes[0].targets.len(), 1);
        assert_eq!(observed.nodes[0].active_agents, 2);
        assert_eq!(observed.nodes[0].inactive_agents, 3);
        let offline = node_inventory(
            serde_json::from_value(json!({"nodes": [
                {"id": "local", "state": "online"}, {"id": "peer", "state": "offline"}
            ]}))
            .unwrap(),
            &HashSet::from([allowed]),
            &observed,
            "fixture-version",
        );
        assert_eq!(offline.nodes[0].state, Status::Offline);
        assert_eq!(offline.nodes[0].targets[0].id, "visible");
        assert_eq!(offline.nodes.len(), 1);
    }

    #[test]
    fn gateway_catalog_can_exceed_a_pipe_buffer() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let fixture = std::thread::spawn(move || {
            use std::io::{BufRead, BufReader};
            let (mut connection, _) = listener.accept().unwrap();
            let mut request = BufReader::new(&connection);
            let mut line = String::new();
            request.read_line(&mut line).unwrap();
            assert!(line.starts_with("GET /api/workspace "));
            loop {
                line.clear();
                request.read_line(&mut line).unwrap();
                if line == "\r\n" || line.is_empty() {
                    break;
                }
            }
            let body = json!({"nodes": [
                {"id": "local", "state": "online"},
                {"id": "peer", "state": "offline"},
            ], "large_unrelated_field": "x".repeat(256 * 1024)})
            .to_string();
            write!(
                connection,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        });
        let catalog = gateway_catalog(port).unwrap();
        fixture.join().unwrap();
        assert_eq!(catalog.nodes.len(), 2);
        assert_eq!(catalog.nodes[1].id, "peer");
    }
}
