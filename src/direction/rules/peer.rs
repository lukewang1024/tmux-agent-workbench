//! Receive approved publications and reconcile sessions on the paired node.
use super::*;

const BINDING: &str = "agent-rules-peer.json";

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Binding {
    schema: u32,
    pub(super) node: String,
    enrolled: u64,
    socket: PathBuf,
    #[serde(default = "native_queue_enabled")]
    pub(super) native_queue: bool,
}

fn native_queue_enabled() -> bool {
    true
}

impl Binding {
    fn load(paths: &Paths) -> Result<Option<Self>, String> {
        let binding = private_config::<Self>(&paths.config_dir.join(BINDING))?;
        if binding.as_ref().is_some_and(|binding| {
            binding.schema != 1
                || binding.enrolled == 0
                || binding.node.is_empty()
                || binding.node.len() > 80
                || matches!(binding.node.as_str(), "local" | "." | "..")
                || !binding
                    .node
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
                || !binding.socket.is_absolute()
        }) {
            return Err("invalid Workbench rules peer binding".into());
        }
        Ok(binding)
    }

    pub(super) fn directory(&self, paths: &Paths) -> PathBuf {
        paths
            .state_dir
            .join("agent-rules")
            .join("peers")
            .join(&self.node)
            .join(self.enrolled.to_string())
    }

    pub(super) fn owns(&self, server: &ServerIdentity) -> bool {
        self.socket == server.socket_path
    }

    fn current(&self, paths: &Paths) -> Result<Option<NodePublication>, String> {
        private_config::<NodePublication>(&self.directory(paths).join("publication.json"))
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct NodePublication {
    schema: u32,
    node: String,
    enrolled: u64,
    revision: u64,
    version: String,
    publication: Publication,
}

impl NodePublication {
    fn compile(&self, binding: &Binding) -> Result<Pack, String> {
        if self.schema != 1
            || self.node != binding.node
            || self.enrolled != binding.enrolled
            || self.revision == 0
        {
            return Err("rules publication does not belong to this pairing".into());
        }
        let mut pack = Pack::compile(self.publication.clone())?;
        if pack.version != self.version {
            return Err("rules publication hash does not match its contents".into());
        }
        pack.peer = Some(binding.clone());
        Ok(pack)
    }
}

pub(super) fn load(paths: &Paths) -> Result<Option<Pack>, String> {
    let Some(binding) = Binding::load(paths)? else {
        return Ok(None);
    };
    binding
        .current(paths)?
        .map(|release| release.compile(&binding))
        .transpose()
}

pub fn apply_publication(paths: &Paths, mut input: impl Read) -> Result<Value, String> {
    let binding = Binding::load(paths)?.ok_or("this node is not opted in to paired rules")?;
    if private_config::<Publication>(&paths.config_dir.join(PACK_FILE))?.is_some() {
        return Err("a locally owned rules publication is already installed".into());
    }
    let mut data = Vec::new();
    input
        .by_ref()
        .take(MAX_PACK + 1)
        .read_to_end(&mut data)
        .map_err(|error| error.to_string())?;
    if data.len() as u64 > MAX_PACK {
        return Err("rules publication exceeds 16 KiB".into());
    }
    let publication: NodePublication =
        serde_json::from_slice(&data).map_err(|error| error.to_string())?;
    publication.compile(&binding)?;
    let result = json!({"node": binding.node, "enrolled": binding.enrolled,
                        "version": publication.version, "revision": publication.revision});
    if let Some(current) = binding.current(paths)? {
        current.compile(&binding)?;
        if current.revision == publication.revision && current.version == publication.version {
            return Ok(result);
        }
    }
    let path = binding.directory(paths).join("publication.json");
    // A disconnected request may finish late. An older revision must never
    // replace the release persisted under the current enrollment.
    crate::state_file::update(&path, |current: &mut Option<NodePublication>| {
        if let Some(current) = current {
            current.compile(&binding)?;
            if current.revision > publication.revision
                || (current.revision == publication.revision
                    && current.version != publication.version)
            {
                return Err("stale or conflicting rules publication revision".into());
            }
        }
        *current = Some(publication);
        Ok(result)
    })
}

pub(super) fn self_receipt(
    paths: &Paths,
    server: &ServerIdentity,
    pack: &Pack,
) -> Result<(Option<Uuid>, Uuid, Recipient, PathBuf), String> {
    if !pack.peer.as_ref().is_some_and(|peer| peer.owns(server)) {
        return Err("the caller is outside the paired Workbench server".into());
    }
    let mut current = snapshot(paths, server)?;
    let recovered = bind_open_resumes(&mut current);
    let source = match super::super::direction_caller(paths, Some(server)) {
        Ok(Some(source)) => source,
        _ => {
            let Some(DirectionCaller::CodexTool(thread)) =
                process::direction_caller().ok().flatten()
            else {
                return Err("run from the original Workbench Agent process".into());
            };
            if !current.agents.iter().any(|agent| {
                recovered.contains(&agent.instance_id)
                    && agent.verified_session_id.as_deref() == Some(thread.as_str())
            }) {
                return Err("the calling Agent has no verified thread".into());
            }
            Caller::Local(DirectionCaller::CodexTool(thread))
        }
    };
    let agent = resolve_agent(&current, &source)?;
    let thread = match &source {
        // The daemon has already verified the Trae tool's peer PID, the
        // live process instance, and the unique thread on the host. A tool
        // in a private PID namespace cannot recheck that host PID locally.
        Caller::Host(observed) if agent.kind == AgentKind::Trae => observed
            .thread
            .filter(|thread| workflow_thread(paths, agent) == Some(*thread)),
        _ => Session::verify(paths, agent)
            .filter(|session| {
                local_process(agent).is_some()
                    && Session::by_thread(paths, &current, session.thread).is_some()
            })
            .map(|session| session.thread),
    }
    .ok_or("the calling Agent has no unique live thread")?;
    if let Caller::Host(observed) = source
        && observed.thread.is_some_and(|observed| observed != thread)
    {
        return Err("the calling Agent changed threads".into());
    }
    let tmux = Tmux::new(server.clone());
    let direction = Uuid::parse_str(&session_info(&tmux, &agent.target.session_id)?.1).ok();
    if find_recipient_pane(&tmux, pack, &agent.target, direction)?.is_none() {
        return Err("the original Agent no longer owns its pane".into());
    }
    let recipient = Recipient::of(agent).ok_or("Agent process unavailable")?;
    Ok((
        direction,
        thread,
        recipient,
        receipt_file(paths, server, pack, thread),
    ))
}

pub fn peer_status(paths: &Paths, server: Option<&ServerIdentity>) -> Result<Value, String> {
    observe(paths, server, None)
}

pub fn peer_sync(
    paths: &Paths,
    server: Option<&ServerIdentity>,
    version: &str,
) -> Result<Value, String> {
    observe(paths, server, Some(version))
}

fn observe(
    paths: &Paths,
    server: Option<&ServerIdentity>,
    approved_version: Option<&str>,
) -> Result<Value, String> {
    let Some(binding) = Binding::load(paths)? else {
        return Ok(json!({"schema": 1, "state": "disabled"}));
    };
    let mut status = json!({"schema": 1, "node": binding.node, "enrolled": binding.enrolled,
                           "state": "waiting_for_publication", "native_queue": binding.native_queue});
    let Some(release) = binding.current(paths)? else {
        return Ok(status);
    };
    let pack = release.compile(&binding)?;
    status["version"] = json!(pack.version);
    status["revision"] = json!(release.revision);
    status["state"] = json!("waiting_for_snapshot");
    let Some(server) = server.filter(|server| binding.owns(server)) else {
        return Ok(status);
    };
    let Ok(mut current) = snapshot(paths, server) else {
        return Ok(status);
    };
    let limit = u16::from(approved_version == Some(&pack.version));
    bind_open_resumes(&mut current);
    let tmux = Tmux::new(server.clone());
    let mut scan = Scan {
        paths,
        server,
        pack: &pack,
        current: &current,
        capabilities: HashMap::new(),
        remaining: limit,
    };
    let mut rows = Vec::new();
    let mut seen = HashSet::new();
    for agent in current
        .agents
        .iter()
        .filter(|agent| live(agent) && agent.relay_focus.is_none())
    {
        if !seen.insert((&agent.target.session_id, &agent.target.pane_id)) {
            continue;
        }
        let Ok((_, direction)) = session_info(&tmux, &agent.target.session_id) else {
            continue;
        };
        let direction = Uuid::parse_str(&direction).ok();
        let Some(pane) = find_recipient_pane(&tmux, &pack, &agent.target, direction)? else {
            continue;
        };
        let role = match (direction, pane.role()) {
            (None, _) => "agent",
            (_, Role::Subagent) => "executor",
            _ => "owner",
        };
        let mut row = Row {
            direction,
            pane: Some(pane.pane.clone()),
            role: Some(role),
            thread: None,
            recipient: None,
            kind: Some(agent.kind),
            state: Status::Pending,
            reason: Some("unverified_session"),
            evidence: None,
        };
        scan.inspect(&mut row, &pane)?;
        rows.push(row);
    }
    let mut counts = HashMap::new();
    for row in &rows {
        let name = match row.state {
            Status::Pending => "pending",
            Status::Queued => "queued",
            Status::Delivered => "delivered",
            Status::ReadConfirmed => "read_confirmed",
            Status::Failed => "failed",
            Status::Unsupported => "unsupported",
            Status::Offline => "offline",
        };
        *counts.entry(name).or_insert(0_usize) += 1;
    }
    status["state"] = json!("installed");
    status["counts"] = json!(counts);
    status["targets"] = json!(rows);
    status["enqueue_attempts"] = json!(limit - scan.remaining);
    Ok(status)
}
