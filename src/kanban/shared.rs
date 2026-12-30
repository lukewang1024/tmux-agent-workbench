//! The gateway owns the board. Connectors forward authenticated local CLI
//! identities and accept only addressed deliveries to their live Agents.
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::time::Duration;

use sha2::{Digest, Sha256};

use super::*;

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Route {
    Gateway,
    Connector,
}

fn marker(paths: &Paths) -> PathBuf {
    paths.state_dir.join("kanban").join("shared-route.json")
}

fn bridge_socket(paths: &Paths) -> PathBuf {
    let key = format!(
        "{:x}",
        Sha256::digest(paths.state_dir.as_os_str().as_encoded_bytes())
    );
    paths
        .runtime_dir
        .join(format!("kanban-{}.sock", &key[..16]))
}

pub fn bridge_info(paths: &Paths) -> Value {
    json!({ "socket": bridge_socket(paths), "marker": marker(paths) })
}

fn route(paths: &Paths) -> Result<Option<Route>, String> {
    state_file::read(&marker(paths))
}

pub(super) fn is_connector(paths: &Paths) -> Result<bool, String> {
    Ok(route(paths)? == Some(Route::Connector))
}

pub(crate) fn valid_node(node: &str) -> bool {
    let mut name = node.bytes();
    node.len() <= 63
        && node != "all"
        && name.next().is_some_and(|ch| ch.is_ascii_alphanumeric())
        && name.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_' | b'.'))
}

pub(super) fn target_node<'a>(
    requested: Option<&'a str>,
    actor: &'a Actor,
) -> Result<Option<&'a str>, String> {
    let node = requested.or(actor.node.as_deref());
    if node.is_some_and(|node| !valid_node(node)) {
        return Err("invalid task machine".into());
    }
    Ok(node.filter(|&node| node != "local"))
}

pub(super) fn routes_command(paths: &Paths, command: &Command) -> Result<bool, String> {
    let requested = match command {
        Command::Assign { node, .. }
        | Command::Delegate { node, .. }
        | Command::Reassign { node, .. }
        | Command::Route { node, .. }
        | Command::Executors { node } => node.as_deref(),
        _ => None,
    };
    if requested.is_some_and(|node| !valid_node(node)) {
        return Err("invalid task machine".into());
    }
    match route(paths)? {
        Some(Route::Connector) => Ok(true),
        Some(Route::Gateway) => Ok(requested.is_some_and(|node| node != "local")
            || matches!(
                command,
                Command::Directions
                    | Command::Reassign { .. }
                    | Command::Route { .. }
                    | Command::Continue { .. }
            ) && bridge_socket(paths).exists()),
        None if requested.is_some_and(|node| node != "local") => {
            Err("enable the shared Tasks gateway before choosing another machine".into())
        }
        None => Ok(false),
    }
}

#[derive(Default)]
pub(super) struct Inputs {
    pub owner: Option<Owner>,
    pub executor: Option<Executor>,
    pub node: Option<String>,
    pub legacy_task_reader: bool,
    pub previous_executor_checked: bool,
    pub dispatch: Option<routing::Target>,
    pub continuation: Option<continuation::Observation>,
    pub executor_defaults: Option<direction::executor_defaults::Settings>,
}

pub(super) fn executor_defaults(
    paths: &Paths,
    actor: &Actor,
    remote: Option<&direction::executor_defaults::Settings>,
) -> Result<direction::executor_defaults::Settings, String> {
    let Some(direction) = actor.direction else {
        return Ok(Default::default());
    };
    if actor.node.is_none() {
        return direction::executor_defaults::Settings::load(paths, direction);
    }
    let settings = remote.ok_or("The paired Owner node did not verify the direction's Executor defaults. Update Workbench on both nodes and retry.")?;
    settings.validate()?;
    Ok(settings.clone())
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "kebab-case")]
#[allow(clippy::large_enum_variant)]
pub(super) enum Request {
    Run {
        actor: Actor,
        command: Command,
        owner: Option<Owner>,
        executor: Option<Executor>,
        #[serde(default)]
        previous_executor_checked: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        dispatch: Option<routing::Target>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        continuation: Option<continuation::Observation>,
        #[serde(default)]
        executor_defaults: Option<direction::executor_defaults::Settings>,
    },
    ContinueAuthorize {
        actor: Actor,
        task: u64,
        revision: u64,
        choice: continuation::Choice,
        #[serde(default)]
        executor_defaults: Option<direction::executor_defaults::Settings>,
    },
    ExecutorProfileCapabilities,
    ContinueTarget {
        executor: Executor,
        direction: Uuid,
        #[serde(rename = "hostOwner", default)]
        host_owner: Option<String>,
        launch: bool,
        #[serde(default)]
        profile: Option<direction::ProfileCheck>,
    },
    ContinueFallback {
        direction: Uuid,
        pane: String,
        thread: Uuid,
        #[serde(default)]
        verify_profile: bool,
    },
    Confirm {
        actor: Actor,
        task: u64,
    },
    Directions,
    Owner {
        direction: Uuid,
    },
    Executors,
    Executor {
        pane: String,
        direction: Option<Uuid>,
    },
    DispatchTarget {
        pane: String,
        direction: Option<Uuid>,
        #[serde(default)]
        resolution: Option<routing::ResolutionRequest>,
    },
    DispatchAuthorize {
        actor: Actor,
        task: u64,
        #[serde(rename = "requestId")]
        request_id: Option<Uuid>,
    },
    DispatchOwner {
        direction: Uuid,
    },
    Confirmations {
        task: u64,
    },
    AnswerConfirmation {
        task: u64,
        id: Uuid,
        message: Option<String>,
        #[serde(default)]
        skip: bool,
    },
    SetRelation {
        task: u64,
        target: u64,
        linked: bool,
    },
    SetStatus {
        task: u64,
        revision: u64,
        state: super::Status,
        actor: String,
        note: String,
    },
    Handoff {
        id: Uuid,
        thread: Uuid,
        source: Owner,
        destination: Owner,
    },
    HandoffCapabilities,
    HandoffExecutor {
        pane: String,
        direction: Uuid,
    },
    HandoffOwner {
        direction: Uuid,
    },
    TransferExecutor {
        id: Uuid,
        transfer: Transfer,
        #[serde(rename = "destinationName")]
        destination_name: String,
    },
    RetryHandoff {
        key: Uuid,
    },
    Pending,
    RetryLocal {
        task: u64,
        key: Uuid,
    },
    Queue {
        notice: Notice,
    },
    QueueFollowUp {
        notice: Notice,
    },
    AckHandoff {
        key: Uuid,
    },
    Ack {
        task: u64,
        key: Uuid,
    },
}

impl Request {
    pub fn command(actor: Actor, command: Command) -> Self {
        Self::Run {
            actor,
            command,
            owner: None,
            executor: None,
            previous_executor_checked: false,
            dispatch: None,
            continuation: None,
            executor_defaults: None,
        }
    }

    pub fn confirmation(actor: Actor, task: u64) -> Self {
        Self::Confirm { actor, task }
    }
}

#[derive(Deserialize)]
struct Response {
    result: Option<Value>,
    error: Option<String>,
}

pub(super) fn proxy(paths: &Paths, request: Request) -> Result<Value, String> {
    let mut stream = UnixStream::connect(bridge_socket(paths))
        .map_err(|_| "the shared Tasks connection is unavailable; start the configured Workbench gateway or connector".to_owned())?;
    let timeout = Some(Duration::from_secs(35));
    stream
        .set_read_timeout(timeout)
        .and_then(|()| stream.set_write_timeout(timeout))
        .map_err(|error| error.to_string())?;
    serde_json::to_writer(&stream, &request).map_err(|error| error.to_string())?;
    stream.write_all(b"\n").map_err(|error| error.to_string())?;
    let maximum = 2 * 1024 * 1024;
    let mut bytes = Vec::new();
    BufReader::new(stream)
        .take(maximum + 1)
        .read_until(b'\n', &mut bytes)
        .map_err(|_| "the shared Tasks request timed out".to_owned())?;
    if bytes.len() as u64 > maximum || bytes.last() != Some(&b'\n') {
        return Err("the shared Tasks connection closed without a complete reply".into());
    }
    let response: Response =
        serde_json::from_slice(&bytes).map_err(|_| "invalid reply from the shared Tasks bridge")?;
    response.result.ok_or_else(|| {
        let error = response
            .error
            .unwrap_or_else(|| "shared Tasks request failed".into());
        if matches!(
            request,
            Request::Run {
                command: Command::Relate { .. },
                ..
            }
        ) && error.contains("unknown variant `relate`")
        {
            return "update Workbench on the task board host to edit relations".into();
        }
        error
    })
}

pub(super) fn local_owner(server: &ServerIdentity, direction: Uuid) -> Result<Owner, String> {
    let mut owners = direction::kanban_directions(server)?
        .into_iter()
        .filter(|owner| owner.direction == direction);
    owners
        .next()
        .filter(|_| owners.next().is_none())
        .ok_or("choose a live direction UUID".into())
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Notice {
    task: u64,
    key: Uuid,
    node: String,
    direction: Uuid,
    thread: Option<Uuid>,
    body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sender_thread: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    envelope: Option<agent_message::Envelope>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    handoff: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    follow_up: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    follow_up_pane: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Handoff {
    task: Option<u64>,
    pending: Vec<Notice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    transfer: Option<Transfer>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Transfer {
    task: Option<u64>,
    revision: u64,
    thread: Uuid,
    executor_node: Option<String>,
    pub(super) executor_direction: Uuid,
    owner_node: Option<String>,
    owner_direction: Uuid,
    pub(super) destination_node: Option<String>,
    pub(super) destination_direction: Uuid,
}

#[derive(Serialize, Deserialize)]
struct TaskHandoff {
    task: u64,
    at: u64,
}

#[derive(Serialize, Deserialize)]
pub(super) struct ExecutorTransfer {
    pub(super) transfer: Transfer,
    pub(super) placement_revision: u64,
    pending: Vec<Notice>,
    task_handoff: Option<TaskHandoff>,
}

impl ExecutorTransfer {
    fn committed(&self, board: &State) -> bool {
        self.task_handoff.as_ref().is_none_or(|handoff| {
            board
                .tasks
                .get(&handoff.task)
                .or_else(|| board.deleted.get(&handoff.task))
                .is_some_and(|task| {
                    task.history
                        .iter()
                        .any(|event| event.kind == "handed-off" && event.at == handoff.at)
                })
        })
    }
}

type ExecutorTransfers = BTreeMap<Uuid, ExecutorTransfer>;

fn executor_transfer_path(paths: &Paths) -> PathBuf {
    paths
        .state_dir
        .join("kanban")
        .join("executor-transfers.json")
}

pub(super) fn read_executor_transfers(paths: &Paths) -> Result<ExecutorTransfers, String> {
    state_file::read(&executor_transfer_path(paths))
}

pub(super) fn executor_placements<'a>(
    board: &State,
    transfers: &'a ExecutorTransfers,
) -> BTreeMap<(&'a str, Uuid), &'a ExecutorTransfer> {
    let mut placements = BTreeMap::new();
    for receipt in transfers
        .values()
        .filter(|receipt| receipt.committed(board))
    {
        let node = receipt.transfer.executor_node.as_deref().unwrap_or("local");
        let key = (node, receipt.transfer.thread);
        if placements.get(&key).is_none_or(|old: &&ExecutorTransfer| {
            old.placement_revision < receipt.placement_revision
        }) {
            placements.insert(key, receipt);
        }
    }
    placements
}

fn pending_handoffs<'a>(
    board: &'a State,
    transfers: &'a ExecutorTransfers,
) -> impl Iterator<Item = &'a Notice> {
    let local = board.handoffs.values().flat_map(|handoff| &handoff.pending);
    let cross = transfers
        .values()
        .filter(|receipt| receipt.committed(board))
        .flat_map(|receipt| &receipt.pending);
    local.chain(cross)
}

pub(super) fn executor_close_placement(
    paths: &Paths,
    board: &State,
    thread: Uuid,
) -> Result<bool, String> {
    let transfers = read_executor_transfers(paths)?;
    Ok(
        executor_placements(board, &transfers).contains_key(&("local", thread))
            || pending_handoffs(board, &transfers).any(|notice| notice.thread == Some(thread)),
    )
}

pub(super) fn has_pending_executor_handoff(
    paths: &Paths,
    board: &State,
    task: u64,
    executor: Uuid,
) -> Result<bool, String> {
    let transfers = read_executor_transfers(paths)?;
    Ok(pending_handoffs(board, &transfers)
        .any(|notice| notice.thread == Some(executor) && (notice.task == task || notice.task == 0)))
}

fn handoff(
    paths: &Paths,
    id: Uuid,
    thread: Uuid,
    source: Owner,
    mut destination: Owner,
) -> Result<Value, String> {
    if source.direction == destination.direction
        || source.node != destination.node
        || source
            .node
            .as_deref()
            .is_some_and(|node| !valid_node(node) || node == "local")
    {
        return Err("invalid Executor handoff".into());
    }
    state_file::update(&board_path(paths), |board: &mut State| {
        if let Some(existing) = board.handoffs.get(&id) {
            return Ok(json!({ "task": existing.task }));
        }
        let active = board.tasks.values_mut().filter(|task| {
            task.active()
                && task.executor.as_ref().is_some_and(|executor| {
                    executor.thread == thread && executor.node == source.node
                })
        });
        // Legacy physical window moves apply to every card on this thread.
        // Commit all revisions together or leave every address untouched.
        let mut old_owner = source.clone();
        let mut moved = Vec::new();
        destination.session.clear();
        for task in active {
            let owner = task.routing_contact();
            let current = task
                .executor
                .as_ref()
                .and_then(|e| e.direction)
                .unwrap_or(owner.direction);
            if current == destination.direction {
                continue;
            }
            if current != source.direction || task.pending_notices().next().is_some() {
                return Err(
                    "Verify placement and finish all pending deliveries before moving this Agent"
                        .into(),
                );
            }
            old_owner = owner;
            task.executor.as_mut().expect("matched thread").direction = Some(destination.direction);
            if task.owner.is_some() {
                task.owner = Some(destination.clone());
            }
            task.revision = task
                .revision
                .checked_add(1)
                .ok_or("task revision exhausted")?;
            task.record(
                &Actor::observer(),
                "handed-off",
                Some(format!("{} → {}", old_owner.name, destination.name)),
            );
            moved.push(task.id);
        }
        let task_id = moved.first().copied();
        let header = task_id.map_or_else(
            || "[Workbench Executor handoff]".into(),
            |id| format!("[Workbench Executor handoff · Task #{id}]"),
        );
        let mut body = format!(
            "{header}\nExecutor thread {thread} moved from {} to {}.",
            source.name, destination.name
        );
        if let Some(task) = task_id {
            body.push_str(&format!(
                " Task #{task} went from Owner {} to Owner {} with its existing state and Executor.",
                old_owner.name, destination.name
            ));
        }
        if moved.len() > 1 {
            body.push_str(&format!(" Active tasks: {moved:?}"));
        }
        let mut pending = Vec::new();
        for (owner, recipient) in [
            (&old_owner, None),
            (&destination, None),
            (&destination, Some(thread)),
        ] {
            if pending.iter().any(|notice: &Notice| {
                notice.direction == owner.direction
                    && notice.node == owner.node.as_deref().unwrap_or("local")
                    && notice.thread == recipient
            }) {
                continue;
            }
            pending.push(Notice {
                task: task_id.unwrap_or(0),
                key: Uuid::new_v4(),
                node: owner.node.as_deref().unwrap_or("local").into(),
                direction: owner.direction,
                thread: recipient,
                body: body.clone(),
                sender_thread: None,
                envelope: None,
                handoff: true,
                follow_up: false,
                follow_up_pane: None,
            });
        }
        board.handoffs.insert(
            id,
            Handoff {
                task: task_id,
                pending,
                transfer: None,
            },
        );
        Ok(json!({ "task": task_id }))
    })
}

fn transfer_executor(
    paths: &Paths,
    id: Uuid,
    transfer: Transfer,
    destination_name: String,
) -> Result<Value, String> {
    if transfer.task == Some(0)
        || [
            &transfer.executor_node,
            &transfer.owner_node,
            &transfer.destination_node,
        ]
        .into_iter()
        .flatten()
        .any(|node| !valid_node(node) || node == "local")
        || (transfer.owner_node == transfer.destination_node
            && transfer.owner_direction == transfer.destination_direction)
        || destination_name.trim().is_empty()
    {
        return Err("invalid cross-machine Executor transfer".into());
    }
    let path = board_path(paths);
    let task_id = transfer.task;
    let apply = |board: &mut State| {
        state_file::update(&executor_transfer_path(paths), |transfers| {
            record_executor_transfer(board, transfers, id, transfer, destination_name)
        })
    };
    if let Some(task_id) = task_id {
        let _task = lock_task(paths, task_id)?;
        state_file::update(&path, apply)
    } else {
        // Serialize the check for a concurrently assigned task without
        // rewriting the board for a placement-only operation.
        let _board = state_file::lock(&path.with_extension("lock"))?;
        apply(&mut state_file::read(&path)?)
    }
}

fn record_executor_transfer(
    board: &mut State,
    transfers: &mut ExecutorTransfers,
    id: Uuid,
    transfer: Transfer,
    destination_name: String,
) -> Result<Value, String> {
    let task_id = transfer.task;
    if let Some(saved) = board.handoffs.get(&id) {
        return if saved.transfer.as_ref() == Some(&transfer) {
            Ok(json!({ "task": saved.task }))
        } else {
            Err("the Executor transfer ID is already in use".into())
        };
    }
    if let Some(saved) = transfers.get(&id) {
        if saved.transfer != transfer {
            return Err("the Executor transfer ID is already in use".into());
        }
        if saved.committed(board) {
            return Ok(json!({ "task": task_id }));
        }
    }
    let executor_node = transfer.executor_node.as_deref().unwrap_or("local");
    let placements = executor_placements(board, transfers);
    let placement = placements.get(&(executor_node, transfer.thread)).copied();
    let placement_revision = placement.map_or(0, |placement| placement.placement_revision);
    let new_owner = Owner {
        direction: transfer.destination_direction,
        name: destination_name,
        session: String::new(),
        node: transfer.destination_node.clone(),
    };
    let mut active = board.tasks.values().filter(|task| {
        task.active()
            && task.executor.as_ref().is_some_and(|executor| {
                executor.node == transfer.executor_node && executor.thread == transfer.thread
            })
    });
    let changed = "the task or Executor changed; refresh and try again";
    let task_id = active
        .find(|task| transfer.task.is_none_or(|id| task.id == id))
        .map(|task| task.id);
    if task_id != transfer.task {
        return Err(changed.into());
    }
    let mut task_handoff = None;
    let body = if let Some(task_id) = task_id {
        let task = board.tasks.get_mut(&task_id).ok_or(changed)?;
        let owner = task.routing_contact();
        let executor = task.executor.as_mut().ok_or(changed)?;
        if task.revision != transfer.revision
            || task.state.ended()
            || owner.node != transfer.owner_node
            || owner.direction != transfer.owner_direction
            || executor.direction.unwrap_or(owner.direction) != transfer.executor_direction
        {
            return Err(changed.into());
        }
        let executor_title = executor.title.clone();
        // Freeze the physical direction before changing the logical Owner.
        executor.direction = Some(transfer.executor_direction);
        let old_owner = owner.name.clone();
        task.owner = Some(new_owner.clone());
        task.revision = task
            .revision
            .checked_add(1)
            .ok_or("task revision exhausted")?;
        if task.pending_notices().next().is_some() {
            return Err("Finish pending task deliveries before transfer".into());
        }
        // An older local Core can rewrite the board. Use an existing
        // history event as the commit record for this prepared transfer.
        let preceding = task
            .history
            .iter()
            .filter(|event| event.kind == "handed-off")
            .map(|event| event.at)
            .chain(
                transfers
                    .values()
                    .filter_map(|item| item.task_handoff.as_ref())
                    .filter(|handoff| handoff.task == task_id)
                    .map(|handoff| handoff.at),
            )
            .max()
            .unwrap_or(0);
        let earliest = preceding
            .checked_add(1)
            .ok_or("handoff timestamp exhausted")?;
        task.record(
            &Actor::observer(),
            "handed-off",
            Some(format!("{old_owner} → {}", new_owner.name)),
        );
        let event = task.history.last_mut().expect("recorded handoff");
        event.at = event.at.max(earliest);
        task_handoff = Some(TaskHandoff {
            task: task_id,
            at: event.at,
        });
        format!(
            "[Workbench Executor handoff · Task #{task_id}]\n{executor_title} continues on {} in the same thread and workspace. Task #{task_id} (revision {}) moved from Owner {old_owner} to Owner {} with its existing state and Executor. Read the current card with tmux-agent-workbench kanban show {task_id}.",
            transfer.executor_node.as_deref().unwrap_or("the gateway"),
            task.revision,
            new_owner.name,
        )
    } else {
        let previous = placement
            .filter(|item| item.transfer.executor_direction == transfer.executor_direction);
        // Boards from before placements were stored can have a historical handoff.
        let historical_owner = placement
            .is_none()
            .then(|| {
                board
                    .tasks
                    .values()
                    .rev()
                    .filter_map(|task| {
                        let (owner, executor) = task.owner.as_ref().zip(task.executor.as_ref())?;
                        (executor.node == transfer.executor_node
                            && executor.thread == transfer.thread)
                            .then_some((owner, executor.direction.unwrap_or(owner.direction)))
                    })
                    .next()
                    .filter(|(_, direction)| *direction == transfer.executor_direction)
                    .map(|(owner, _)| owner)
            })
            .flatten();
        let (owner_node, owner_direction) = previous
            .map(|item| {
                (
                    &item.transfer.destination_node,
                    item.transfer.destination_direction,
                )
            })
            .or_else(|| historical_owner.map(|owner| (&owner.node, owner.direction)))
            .unwrap_or((&transfer.executor_node, transfer.executor_direction));
        if transfer.revision != previous.map_or(0, |item| item.placement_revision)
            || &transfer.owner_node != owner_node
            || transfer.owner_direction != owner_direction
        {
            return Err(changed.into());
        }
        format!(
            "[Workbench Executor handoff]\nExecutor thread {} continues on {} in the same workspace and now belongs to Owner {}.",
            transfer.thread,
            transfer.executor_node.as_deref().unwrap_or("the gateway"),
            new_owner.name,
        )
    };

    let placement_revision = placement_revision
        .checked_add(1)
        .ok_or("Executor placement revision exhausted")?;
    let pending = [
        (transfer.owner_node.clone(), transfer.owner_direction, None),
        (
            transfer.destination_node.clone(),
            transfer.destination_direction,
            None,
        ),
        (
            transfer.executor_node.clone(),
            transfer.executor_direction,
            Some(transfer.thread),
        ),
    ]
    .into_iter()
    .map(|(node, direction, thread)| Notice {
        task: task_id.unwrap_or(0),
        key: Uuid::new_v4(),
        node: node.unwrap_or_else(|| "local".into()),
        direction,
        thread,
        body: body.clone(),
        sender_thread: None,
        envelope: None,
        handoff: true,
        follow_up: false,
        follow_up_pane: None,
    })
    .collect();
    transfers.insert(
        id,
        ExecutorTransfer {
            transfer,
            placement_revision,
            pending,
            task_handoff,
        },
    );
    Ok(json!({ "task": task_id }))
}

fn ack_handoff(paths: &Paths, key: Uuid) -> Result<Value, String> {
    if read_executor_transfers(paths)?
        .values()
        .any(|receipt| receipt.pending.iter().any(|notice| notice.key == key))
    {
        return state_file::update(
            &executor_transfer_path(paths),
            |transfers: &mut ExecutorTransfers| {
                for receipt in transfers.values_mut() {
                    receipt.pending.retain(|notice| notice.key != key);
                }
                Ok(json!({ "recorded": true }))
            },
        );
    }
    state_file::update(&board_path(paths), |board: &mut State| {
        for handoff in board.handoffs.values_mut() {
            handoff.pending.retain(|notice| notice.key != key);
        }
        Ok(json!({ "recorded": true }))
    })
}

pub(super) fn remote_notice(task: &Task, delivery: &Delivery) -> Option<Notice> {
    let address = task.notice_address(delivery.to)?;
    Some(Notice {
        task: task.id,
        key: delivery.key?,
        node: address.node?,
        direction: address.direction?,
        thread: address.thread,
        body: notice_body(task, delivery),
        sender_thread: delivery.sender_thread,
        handoff: false,
        follow_up: continuation::follow_up(task, delivery.key),
        follow_up_pane: continuation::follow_up_pane(task, delivery.key).map(str::to_owned),
        envelope: delivery.envelope.clone(),
    })
}

fn ack(paths: &Paths, id: u64, key: Uuid) -> Result<Value, String> {
    state_file::update(&board_path(paths), |board: &mut State| {
        let Some(task) = board.tasks.get_mut(&id) else {
            return Ok(json!({ "recorded": false }));
        };
        let remote = task
            .pending_notices()
            .any(|delivery| delivery.key == Some(key) && remote_notice(task, delivery).is_some());
        Ok(json!({ "recorded": remote && task.mark_queued(Some(key)) }))
    })
}

fn receive(paths: &Paths, server: &ServerIdentity, notice: Notice) -> Result<Value, String> {
    let invalid_envelope = notice.envelope.as_ref().is_some_and(|envelope| {
        let header = &envelope.header;
        let address = &header.recipient;
        notice.handoff
            || header.version != agent_message::VERSION
            || header.id != notice.key.to_string()
            || header.content.task().is_none_or(|task| {
                task.id != notice.task || task.revision == 0 || task.title.trim().is_empty()
            })
            || header.sender.address.thread != notice.sender_thread
            || address.node.as_deref() != Some(notice.node.as_str())
            || address.direction != Some(notice.direction)
            || address.thread != notice.thread
            || envelope.body.len() > 16_384
            || envelope.body.trim().is_empty()
            || envelope.body.contains('\0')
    });
    let (heading, body) = notice.body.split_once('\n').unwrap_or_default();
    let header_ok = if notice.handoff {
        let expected = if notice.task == 0 {
            "[Workbench Executor handoff]".to_owned()
        } else {
            format!("[Workbench Executor handoff · Task #{}]", notice.task)
        };
        heading == expected && !body.trim().is_empty()
    } else {
        notice
            .body
            .starts_with(&format!("[Workbench Task · {} · revision ", notice.task))
    };
    if !valid_node(&notice.node)
        || (notice.node == "local" && !notice.handoff)
        || !header_ok
        || invalid_envelope
        || (notice.follow_up
            && (notice.handoff || notice.thread.is_none() || notice.envelope.is_none()))
        || notice.body.len() > 16_384
        || notice.body.contains('\0')
    {
        return Err("invalid shared Tasks delivery".into());
    }
    let receipts = paths.state_dir.join("kanban").join("shared-receipts.json");
    state_file::update(&receipts, |seen: &mut BTreeSet<Uuid>| {
        if !seen.contains(&notice.key) {
            let thread = match notice.thread {
                Some(thread)
                    if direction::kanban_executor_available(
                        paths,
                        server,
                        (!notice.handoff).then_some(notice.direction),
                        thread,
                    ) =>
                {
                    thread
                }
                Some(_) => return Err("the assigned Executor is unavailable".into()),
                None => direction::kanban_owner_thread(paths, server, notice.direction)?,
            };
            if notice.handoff {
                // The fabric keeps the legacy body for old receivers. Only
                // project it to the chat wire format after validating the notice.
                let envelope = agent_message::Envelope::new(
                    notice.key,
                    agent_message::Sender::workbench(),
                    agent_message::Address {
                        node: (notice.node != "local").then(|| notice.node.clone()),
                        direction: Some(notice.direction),
                        thread: Some(thread),
                    },
                    agent_message::Content::ExecutorHandoff {
                        task_id: (notice.task != 0).then_some(notice.task),
                    },
                    body.to_owned(),
                    None,
                );
                envelope.queue(paths, server, thread)?;
            } else if let Some(envelope) = &notice.envelope {
                if envelope.header.sender.address.thread != Some(thread)
                    || envelope.header.sender.address.node.as_deref() != Some(notice.node.as_str())
                {
                    if notice.follow_up {
                        direction::queue_follow_up(
                            paths,
                            server,
                            thread,
                            notice.follow_up_pane.as_deref(),
                            envelope,
                        )?;
                    } else {
                        envelope.queue(paths, server, thread)?;
                    }
                }
            } else if notice.sender_thread != Some(thread) {
                direction::queue_verified(paths, server, thread, &notice.body, None)?;
            }
            seen.insert(notice.key);
        }
        Ok(json!({ "queued": true }))
    })
}

fn validate_actor(actor: &Actor) -> Result<(), String> {
    if let Some(node) = actor.node.as_deref()
        && (!valid_node(node) || node == "local")
    {
        return Err("this role is not available from a paired machine".into());
    }
    if actor.role == ActorRole::Agent && actor.thread.is_none() {
        return Err("the Agent needs a verified thread".into());
    }
    Ok(())
}

fn set_status(
    paths: &Paths,
    server: Option<&ServerIdentity>,
    id: u64,
    revision: u64,
    state: Status,
    actor: &str,
    note: &str,
) -> Result<Value, String> {
    if route(paths)? == Some(Route::Connector) {
        return Err("task status must be changed on the board host".into());
    }
    let actor = Actor {
        title: text(actor, 128, "an administrator identity")?,
        ..Actor::observer()
    };
    let note = text(note, 6000, "a status change reason")?;
    let _lock = lock_task(paths, id)?;
    let path = board_path(paths);
    let board: State = state_file::read(&path)?;
    if state == Status::Archived && crate::confirmations::has_pending_task(paths, id)? {
        return Err("resolve pending confirmations before archiving".into());
    }
    if state == Status::Archived
        && let Some(agent) = board.tasks.get(&id).and_then(|t| t.executor.as_ref())
        && has_pending_executor_handoff(paths, &board, id, agent.thread)?
    {
        return Err("finish pending handoff delivery before archiving".into());
    }
    let executor = board
        .tasks
        .get(&id)
        .filter(|task| task.state.ended() && !state.ended())
        .and_then(|task| task.executor.as_ref());
    let task = edit(&path, id, revision, executor, |task| {
        if task.state == state {
            return Ok(false);
        }
        if state == Status::Archived {
            if !matches!(task.state, Status::Blocked | Status::Review | Status::Todo)
                || task.pending_notices().next().is_some()
                || task.retirement_pending()
            {
                return Err(
                    "only archive paused work without outstanding notices or reflection".into(),
                );
            }
        }
        if task.state == Status::Archived
            && !matches!(state, Status::Blocked | Status::Review | Status::Todo)
        {
            return Err("restore archived work before changing its outcome".into());
        }
        if state == Status::Backlog && task.executor.is_some() {
            return Err("unassign the Agent before returning to backlog".into());
        }
        let previous = task.state;
        if previous == Status::Cancelled && !matches!(state, Status::Backlog | Status::Todo) {
            return Err("reopen a cancelled task as backlog or to do".into());
        }
        task.change_state(&actor, state);
        task.record(&actor, "status-corrected", Some(note));
        if (previous == Status::Cancelled || state == Status::Cancelled) && task.owner.is_some() {
            task.notify(
                Destination::DirectionOwner,
                &actor,
                NoticeKind::Update(previous),
            );
            if task.executor.is_some() {
                task.notify(
                    Destination::WindowSubagent,
                    &actor,
                    NoticeKind::Update(previous),
                );
            }
        }
        Ok(true)
    })?;
    let previous = board.tasks.get(&id).map(|task| task.state);
    let mut task = task;
    if previous != Some(state)
        && (previous == Some(Status::Cancelled) || state == Status::Cancelled)
    {
        let keys: Vec<_> = task.pending_notices().map(|notice| notice.key).collect();
        for key in keys {
            task = dispatch_notice(&path, paths, server, task, key)?;
        }
    }
    Ok(json!({ "revision": task.revision, "state": task.state }))
}

pub fn run_bridge(paths: &Paths, input: &str) -> Result<Value, String> {
    let request: Request = serde_json::from_str(input).map_err(|error| error.to_string())?;
    let server = ServerIdentity::discover();
    let tmux = || server.as_ref().map_err(|error| error.to_string());
    match request {
        Request::SetRelation {
            task,
            target,
            linked,
        } => {
            if is_connector(paths)? {
                return Err("task relations must be changed on the board host".into());
            }
            relations::change(&board_path(paths), None, task, target, linked)
        }
        Request::Run {
            actor,
            command,
            owner,
            executor,
            previous_executor_checked,
            dispatch,
            continuation,
            executor_defaults,
        } => {
            validate_actor(&actor)?;
            if matches!(&command, Command::List { limit, .. } if !(1..=200).contains(limit)) {
                return Err("invalid task page size".into());
            }
            run_as(
                paths,
                command,
                actor,
                server.as_ref().ok(),
                Inputs {
                    owner,
                    executor,
                    node: None,
                    legacy_task_reader: false,
                    previous_executor_checked,
                    dispatch,
                    continuation,
                    executor_defaults,
                },
            )
        }
        Request::ContinueAuthorize {
            actor,
            task,
            revision,
            choice,
            executor_defaults,
        } => {
            validate_actor(&actor)?;
            continuation::authorize_bridge(
                paths,
                server.as_ref().ok(),
                &actor,
                task,
                revision,
                choice,
                executor_defaults.as_ref(),
            )
        }
        Request::ExecutorProfileCapabilities => Ok(json!({"directionExecutorDefaults": true})),
        Request::ContinueTarget {
            executor,
            direction,
            host_owner,
            launch,
            profile,
        } => Ok(json!(direction::continue_executor(
            paths,
            tmux()?,
            &executor,
            direction,
            host_owner.as_deref(),
            launch,
            profile.as_ref(),
        )?)),
        Request::ContinueFallback {
            direction,
            pane,
            thread,
            verify_profile,
        } => {
            let executor =
                direction::verify_continuation_fallback(paths, tmux()?, direction, &pane, thread)?;
            let mut value = json!(executor);
            if verify_profile {
                value["actual"] = json!(direction::continuation_live_profile(
                    paths,
                    tmux()?,
                    &pane,
                    thread
                )?);
            }
            Ok(value)
        }
        Request::Confirm { actor, task } => {
            validate_actor(&actor)?;
            authorize_confirmation(paths, task, &actor)?;
            Ok(json!({ "allowed": true }))
        }
        Request::Directions => {
            Ok(json!({ "directions": direction::ready_kanban_directions(paths, tmux()?)? }))
        }
        Request::Owner { direction } => {
            let server = tmux()?;
            direction::kanban_owner_thread(paths, server, direction)?;
            Ok(json!(local_owner(server, direction)?))
        }
        Request::Executors => {
            Ok(json!({ "executors": direction::kanban_executors(paths, tmux()?)? }))
        }
        Request::Executor { pane, direction } => Ok(json!(direction::verified_kanban_executor(
            paths,
            tmux()?,
            direction,
            &pane
        )?)),
        Request::DispatchTarget {
            pane,
            direction,
            resolution,
        } => {
            let mut target = routing::Target::inspect(paths, tmux()?, direction, &pane)?;
            if let Some(request) = resolution {
                target.resolved = Some(request.choice.plan(
                    &routing::Policy::load(paths)?,
                    direction::cli_defaults::executor_cli(
                        paths,
                        request.choice.explicit_cli_requested(),
                    )?,
                    &request.settings,
                    request.direction,
                    target.role,
                )?);
            }
            Ok(json!(target))
        }
        Request::DispatchAuthorize {
            actor,
            task,
            request_id,
        } => {
            validate_actor(&actor)?;
            let board: State = state_file::read(&board_path(paths))?;
            let card = board
                .tasks
                .get(&task)
                .filter(|_| actor.may_route())
                .ok_or("verified Agent required for routing")?;
            let recorded = request_id.is_some_and(|id| {
                card.history.iter().any(|event| {
                    event
                        .dispatch
                        .as_ref()
                        .is_some_and(|receipt| receipt.request_id == id)
                })
            });
            let defaults = if actor.node.is_none() && !recorded {
                Some(executor_defaults(paths, &actor, None)?)
            } else {
                None
            };
            Ok(
                json!({ "executor": card.executor, "recorded": recorded, "executorDefaults": defaults }),
            )
        }
        Request::DispatchOwner { direction } => {
            let thread = direction::kanban_owner_thread(paths, tmux()?, direction)?;
            Ok(json!({ "thread": thread,
                "executorDefaults": direction::executor_defaults::Settings::load(paths, direction)? }))
        }
        Request::Confirmations { task } => {
            let items = crate::confirmations::Board::new(paths, tmux()?)
                .for_task(task, None)?
                .into_iter()
                .filter(|item| item.shared_task)
                .collect::<Vec<_>>();
            Ok(json!({ "items": items }))
        }
        Request::AnswerConfirmation {
            task,
            id,
            message,
            skip,
        } => Ok(json!(
            crate::confirmations::Board::new(paths, tmux()?).answer_shared_task(
                task,
                id,
                message.as_deref(),
                skip
            )?
        )),
        Request::SetStatus {
            task,
            revision,
            state,
            actor,
            note,
        } => set_status(
            paths,
            server.as_ref().ok(),
            task,
            revision,
            state,
            &actor,
            &note,
        ),
        Request::Handoff {
            id,
            thread,
            source,
            destination,
        } => handoff(paths, id, thread, source, destination),
        Request::HandoffCapabilities => Ok(json!({ "version": 1, "executorPlacements": true })),
        Request::HandoffExecutor { pane, direction } => {
            let server = tmux()?;
            let executor =
                direction::verified_kanban_executor(paths, server, Some(direction), &pane)?;
            if !direction::kanban_executor_available(
                paths,
                server,
                Some(direction),
                executor.thread,
            ) {
                return Err("the assigned Executor is unavailable".into());
            }
            Ok(json!(executor))
        }
        Request::HandoffOwner { direction } => {
            let server = tmux()?;
            direction::kanban_owner_thread(paths, server, direction)?;
            Ok(json!(local_owner(server, direction)?))
        }
        Request::TransferExecutor {
            id,
            transfer,
            destination_name,
        } => transfer_executor(paths, id, transfer, destination_name),
        Request::RetryHandoff { key } => {
            let board: State = state_file::read(&board_path(paths))?;
            let transfers = read_executor_transfers(paths)?;
            if let Some(notice) = pending_handoffs(&board, &transfers)
                .find(|notice| notice.key == key && notice.node == "local")
                .cloned()
            {
                receive(paths, tmux()?, notice)?;
                return ack_handoff(paths, key);
            }
            Ok(json!({ "recorded": false }))
        }
        Request::Pending => {
            let board: State = state_file::read(&board_path(paths))?;
            let mut deliveries: Vec<_> = board
                .tasks
                .values()
                .flat_map(|task| {
                    task.pending_notices().filter_map(|delivery| {
                        match remote_notice(task, delivery) {
                            Some(notice) => Some(json!(notice)),
                            None => Some(
                                json!({ "node": "local", "task": task.id, "key": delivery.key? }),
                            ),
                        }
                    })
                })
                .collect();
            let transfers = read_executor_transfers(paths)?;
            deliveries.extend(pending_handoffs(&board, &transfers).map(|notice| json!(notice)));
            let mut pending = json!({ "deliveries": deliveries });
            if let Ok(server) = tmux() {
                match continuation::pending(paths, server, true) {
                    Ok(continuations) if !continuations.is_empty() => {
                        pending["continuations"] = json!(continuations);
                    }
                    Err(error) => {
                        eprintln!("tmux-agent-workbench: pending paired follow-ups: {error}")
                    }
                    _ => {}
                }
            }
            Ok(pending)
        }
        Request::RetryLocal { task, key } => {
            let path = board_path(paths);
            let _lock = lock_task(paths, task)?;
            let board: State = state_file::read(&path)?;
            let Some(task) = board.tasks.get(&task).filter(|task| {
                task.pending_notices().any(|delivery| {
                    delivery.key == Some(key) && remote_notice(task, delivery).is_none()
                })
            }) else {
                return Ok(json!({ "queued": false }));
            };
            let task = dispatch_notice(&path, paths, Some(tmux()?), task.clone(), Some(key))?;
            Ok(json!({ "queued": !task.pending_notices().any(|notice| notice.key == Some(key)) }))
        }
        Request::Queue { notice } if notice.follow_up_pane.is_none() => {
            receive(paths, tmux()?, notice)
        }
        Request::QueueFollowUp { notice }
            if notice.follow_up && notice.follow_up_pane.is_some() =>
        {
            receive(paths, tmux()?, notice)
        }
        Request::Queue { .. } | Request::QueueFollowUp { .. } => {
            Err("a pane-bound follow-up requires the matching queue operation".into())
        }
        Request::Ack { task, key } => ack(paths, task, key),
        Request::AckHandoff { key } => ack_handoff(paths, key),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archiving_is_reversible_without_acceptance_or_reassignment() {
        let directory = tempfile::tempdir().unwrap();
        let paths = Paths {
            state_dir: directory.path().join("state"),
            config_dir: directory.path().join("config"),
            cache_dir: directory.path().join("cache"),
            runtime_dir: directory.path().join("runtime"),
        };
        let path = board_path(&paths);
        let task = create_task(&path, &Actor::observer(), "Paused", "Details", None, None).unwrap();
        let change = |r, s| set_status(&paths, None, task.id, r, s, "user", "deferred");
        let r = task.revision;
        change(r, Status::Blocked).unwrap();
        assert!(change(r, Status::Archived).is_err());
        change(r + 1, Status::Archived).unwrap();
        let board: State = state_file::read(&path).unwrap();
        let saved = &board.tasks[&task.id];
        assert!(!saved.active());
        assert!(saved.verification().is_none());
        assert!(change(r + 2, Status::Done).is_err());
        change(r + 2, Status::Blocked).unwrap();
    }

    #[test]
    fn administrator_can_adjust_status_without_the_executor_or_a_notice() {
        let directory = tempfile::tempdir().unwrap();
        let paths = Paths {
            state_dir: directory.path().join("state"),
            config_dir: directory.path().join("config"),
            cache_dir: directory.path().join("cache"),
            runtime_dir: directory.path().join("runtime"),
        };
        let actor = Actor::observer();
        let owner = Owner {
            direction: Uuid::new_v4(),
            name: "Direction".into(),
            session: String::new(),
            node: None,
        };
        let executor = Executor {
            thread: Uuid::new_v4(),
            title: "Closed Executor".into(),
            node: Some("paired-node".into()),
            direction: Some(owner.direction),
        };
        let path = board_path(&paths);
        let task = create_task(
            &path,
            &actor,
            "Task",
            "Evidence",
            None,
            Some((owner, Some(executor.clone()))),
        )
        .unwrap();
        let update = |revision, state, note| {
            run_bridge(
                &paths,
                &json!({
                    "mode": "set-status", "task": task.id, "revision": revision,
                    "state": state, "actor": "Workbench administrator", "note": note
                })
                .to_string(),
            )
        };
        assert!(update(task.revision, "done", " ").is_err());
        assert!(update(task.revision + 1, "done", "Stale").is_err());
        assert!(update(task.revision, "backlog", "Keep the assignment").is_err());
        let done = update(task.revision, "done", "Verified the deployed change").unwrap();
        assert_eq!(done["state"], "done");
        let board: State = state_file::read(&path).unwrap();
        let saved = &board.tasks[&task.id];
        assert_eq!(saved.executor.as_ref().unwrap().thread, executor.thread);
        let event = saved.history.last().unwrap();
        assert_eq!(event.kind, "status-corrected");
        assert_eq!(event.note.as_deref(), Some("Verified the deployed change"));
        assert_eq!(
            saved.pending_notices().count(),
            task.pending_notices().count()
        );
        assert_eq!(saved.revision, task.revision + 1);
    }

    #[test]
    fn handoff_transfers_an_active_card_and_retries_three_addressed_notices() {
        let directory = tempfile::tempdir().unwrap();
        let paths = Paths {
            state_dir: directory.path().join("state"),
            config_dir: directory.path().join("config"),
            cache_dir: directory.path().join("cache"),
            runtime_dir: directory.path().join("run"),
        };
        let source = Uuid::new_v4();
        let destination = Uuid::new_v4();
        let old_owner = Uuid::new_v4();
        let thread = Uuid::new_v4();
        let move_id = Uuid::new_v4();
        let card = Task {
            id: 72,
            revision: 3,
            title: "Existing task".into(),
            description: "Keep this work".into(),
            source: None,
            state: Status::InProgress,
            owner: Some(Owner {
                direction: old_owner,
                name: "Old Owner".into(),
                session: String::new(),
                node: Some("owner-host".into()),
            }),
            executor: Some(Executor {
                thread,
                title: "Original Executor".into(),
                direction: Some(source),
                node: Some("executor-host".into()),
            }),
            delivery: None,
            pending_deliveries: vec![],
            history: vec![],
            continuations: Vec::new(),
        };
        state_file::update(&board_path(&paths), |board: &mut State| {
            board.tasks.insert(card.id, card.clone());
            Ok(())
        })
        .unwrap();
        let call = |request: Value| run_bridge(&paths, &request.to_string());
        let move_to = |source: Uuid| {
            call(json!({
                "mode": "handoff", "id": move_id, "thread": thread,
                "source": { "direction": source, "name": "Source", "node": "executor-host" },
                "destination": { "direction": destination, "name": "Destination", "node": "executor-host" },
            }))
        };
        let pending = || {
            call(json!({ "mode": "pending" })).unwrap()["deliveries"]
                .as_array()
                .unwrap()
                .clone()
        };
        assert!(move_to(Uuid::new_v4()).is_err());
        assert!(pending().is_empty());
        assert_eq!(
            read_operator(&paths, Some(72), None, None, None).unwrap()["revision"],
            3
        );

        assert_eq!(move_to(source).unwrap()["task"], 72);
        let moved = read_operator(&paths, Some(72), None, None, None).unwrap();
        assert_eq!(moved["state"], "in-progress");
        assert_eq!(moved["description"], "Keep this work");
        assert!(moved.get("owner").is_none());
        assert_eq!(moved["assignee"]["direction"], json!(destination));
        assert_eq!(moved["assignee"]["thread"], json!(thread));
        assert_eq!(moved["revision"], 4);
        let deliveries = pending();
        assert_eq!(deliveries.len(), 3);
        assert_eq!(deliveries[0]["direction"], json!(old_owner));
        assert_eq!(deliveries[0]["node"], "owner-host");
        assert_eq!(deliveries[1]["direction"], json!(destination));
        assert_eq!(deliveries[2]["thread"], json!(thread));
        assert_eq!(move_to(source).unwrap()["task"], 72);
        assert_eq!(pending(), deliveries);
        for notice in deliveries {
            call(json!({ "mode": "ack-handoff", "key": notice["key"] })).unwrap();
        }
        assert_eq!(move_to(source).unwrap()["task"], 72);
        assert!(pending().is_empty());
        assert_eq!(
            read_operator(&paths, Some(72), None, None, None).unwrap()["revision"],
            4
        );

        let remote_direction = Uuid::new_v4();
        let cross_id = Uuid::new_v4();
        let transfer = json!({
            "task": 72, "revision": 4, "thread": thread,
            "executorNode": "executor-host", "executorDirection": destination,
            "ownerNode": "executor-host", "ownerDirection": destination,
            "destinationNode": "destination-host", "destinationDirection": remote_direction,
        });
        let request = |transfer: &Value, id: Uuid| {
            call(json!({
                "mode": "transfer-executor", "id": id, "transfer": transfer, "destinationName": "Remote Owner",
            }))
        };
        let mut stale = transfer.clone();
        stale["revision"] = json!(3);
        assert!(request(&stale, cross_id).is_err());
        assert!(pending().is_empty());

        assert_eq!(request(&transfer, cross_id).unwrap()["task"], 72);
        let cross = read_operator(&paths, Some(72), None, None, None).unwrap();
        assert!(cross.get("owner").is_none());
        assert_eq!(
            read_board(&board_path(&paths), true).unwrap().tasks[&72]
                .routing_contact()
                .direction,
            remote_direction
        );
        assert_eq!(cross["assignee"], moved["assignee"]);
        assert_eq!(cross["description"], moved["description"]);
        assert_eq!(cross["state"], moved["state"]);
        assert_eq!(cross["revision"], 5);
        let deliveries = pending();
        assert_eq!(deliveries.len(), 3);
        assert_eq!(deliveries[0]["node"], "executor-host");
        assert_eq!(deliveries[0]["direction"], json!(destination));
        assert_eq!(deliveries[1]["node"], "destination-host");
        assert_eq!(deliveries[1]["direction"], json!(remote_direction));
        assert_eq!(deliveries[2]["node"], "executor-host");
        assert_eq!(deliveries[2]["direction"], json!(destination));
        assert_eq!(deliveries[2]["thread"], json!(thread));
        call(json!({ "mode": "ack-handoff", "key": deliveries[0]["key"] })).unwrap();
        assert_eq!(request(&transfer, cross_id).unwrap()["task"], 72);
        assert_eq!(pending(), deliveries[1..]);
        assert!(request(&stale, cross_id).is_err());
        assert!(request(&transfer, Uuid::new_v4()).is_err());

        for (role, node, direction, worker_thread, allowed) in [
            (
                "owner",
                "destination-host",
                remote_direction,
                Uuid::new_v4(),
                true,
            ),
            ("owner", "executor-host", destination, Uuid::new_v4(), true),
            ("worker", "executor-host", destination, thread, true),
        ] {
            let visible = call(json!({
                "mode": "run",
                "actor": { "role": role, "direction": direction, "thread": worker_thread, "title": role, "node": node },
                "command": { "command": "show", "id": 72 },
            }));
            assert_eq!(visible.is_ok(), allowed);
        }
    }

    #[test]
    fn executor_placement_is_durable_without_a_task_and_serializes_with_active_assignment() {
        let directory = tempfile::tempdir().unwrap();
        let paths = Paths {
            state_dir: directory.path().join("state"),
            config_dir: directory.path().join("config"),
            cache_dir: directory.path().join("cache"),
            runtime_dir: directory.path().join("run"),
        };
        let physical = Uuid::new_v4();
        let previous = Uuid::new_v4();
        let destination = Uuid::new_v4();
        let thread = Uuid::new_v4();
        let old = Owner {
            direction: previous,
            name: "Previous Owner".into(),
            session: String::new(),
            node: None,
        };
        let card = Task {
            id: 9,
            revision: 7,
            title: "Completed on another direction".into(),
            description: "Preserved history".into(),
            source: None,
            state: Status::Done,
            owner: Some(old.clone()),
            executor: Some(Executor {
                thread,
                title: "Executor".into(),
                node: Some("executor-host".into()),
                direction: Some(physical),
            }),
            delivery: None,
            pending_deliveries: vec![],
            history: vec![],
            continuations: Vec::new(),
        };
        let place = |transfer: &Transfer, id| {
            transfer_executor(&paths, id, transfer.clone(), "New Owner".into())
        };
        let pending = || run_bridge(&paths, r#"{"mode":"pending"}"#).unwrap()["deliveries"].clone();
        let native = Transfer {
            task: None,
            revision: 0,
            thread,
            executor_node: Some("executor-host".into()),
            executor_direction: physical,
            owner_node: Some("executor-host".into()),
            owner_direction: physical,
            destination_node: Some("destination-host".into()),
            destination_direction: destination,
        };
        // First placement of an Executor with no task history at all.
        let unrelated = Transfer {
            thread: Uuid::new_v4(),
            ..native.clone()
        };
        assert_eq!(
            place(&unrelated, Uuid::new_v4()).unwrap(),
            json!({"task":null})
        );
        for notice in pending().as_array().unwrap() {
            ack_handoff(
                &paths,
                serde_json::from_value(notice["key"].clone()).unwrap(),
            )
            .unwrap();
        }

        state_file::update(&board_path(&paths), |board: &mut State| {
            board.tasks.insert(card.id, card.clone());
            Ok(())
        })
        .unwrap();
        let from_history = Transfer {
            owner_node: None,
            owner_direction: previous,
            ..native.clone()
        };
        let id = Uuid::new_v4();
        assert!(place(&native, id).is_err());
        assert_eq!(place(&from_history, id).unwrap(), json!({"task":null}));
        let assigned = direction_assignments(&paths).unwrap();
        let assigned = assigned
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["executorThread"] == json!(thread))
            .unwrap();
        assert_eq!(assigned["ownerNode"], "destination-host");
        assert_eq!(assigned["ownerDirection"], json!(destination));
        assert_eq!(assigned["executorDirection"], json!(physical));
        assert_eq!(assigned["revision"], 1);
        assert_eq!(assigned["task"], Value::Null);
        assert_eq!(assigned["active"], false);

        let notices = pending();
        let deliveries = notices.as_array().unwrap();
        assert_eq!(deliveries.len(), 3);
        assert_eq!(deliveries[0]["node"], "local");
        assert_eq!(deliveries[1]["node"], "destination-host");
        assert_eq!(deliveries[2]["node"], "executor-host");
        assert_eq!(deliveries[2]["direction"], json!(physical));
        assert_eq!(deliveries[2]["thread"], json!(thread));
        assert!(
            deliveries
                .iter()
                .all(|notice| notice["handoff"] == true && notice["task"] == 0)
        );
        assert_eq!(place(&from_history, id).unwrap()["task"], Value::Null);
        assert_eq!(pending(), notices);
        assert!(place(&from_history, Uuid::new_v4()).is_err());
        let board = state_file::read::<State>(&board_path(&paths)).unwrap();
        assert_eq!(json!(board.tasks[&card.id]), json!(card));

        let back = Transfer {
            revision: 1,
            owner_node: Some("destination-host".into()),
            owner_direction: destination,
            destination_node: native.executor_node.clone(),
            destination_direction: physical,
            ..native
        };
        let mut now_active = card.clone();
        now_active.id += 1;
        now_active.state = Status::InProgress;
        now_active.owner = Some(Owner {
            direction: destination,
            name: "New Owner".into(),
            session: String::new(),
            node: Some("destination-host".into()),
        });
        state_file::update(&board_path(&paths), |board: &mut State| {
            board.tasks.insert(now_active.id, now_active.clone());
            Ok(())
        })
        .unwrap();
        assert!(place(&back, Uuid::new_v4()).is_err());
        assert_eq!(pending(), notices);
        let with_task = Transfer {
            task: Some(now_active.id),
            revision: now_active.revision,
            ..back
        };
        let before = state_file::read::<State>(&board_path(&paths)).unwrap();
        let id = Uuid::new_v4();
        assert_eq!(place(&with_task, id).unwrap()["task"], now_active.id);
        let prepared_at = read_executor_transfers(&paths).unwrap()[&id]
            .task_handoff
            .as_ref()
            .unwrap()
            .at;
        assert_ne!(pending(), notices);
        state_file::update(&board_path(&paths), |board| {
            *board = before;
            Ok(())
        })
        .unwrap();
        assert_eq!(pending(), notices);
        assert_eq!(place(&with_task, id).unwrap()["task"], now_active.id);
        // Simulate another writer that knows only the old board schema.
        state_file::update(&board_path(&paths), |board: &mut Value| {
            board.as_object_mut().unwrap().retain(|key, _| {
                matches!(key.as_str(), "schema" | "tasks" | "reviews" | "deleted")
            });
            Ok(())
        })
        .unwrap();
        let board = state_file::read::<State>(&board_path(&paths)).unwrap();
        assert!(board.tasks[&now_active.id].history.last().unwrap().at > prepared_at);
        assert_eq!(pending().as_array().unwrap().len(), 6);
        assert_eq!(
            board.tasks[&now_active.id]
                .owner
                .as_ref()
                .unwrap()
                .direction,
            physical
        );
        let transfers = read_executor_transfers(&paths).unwrap();
        assert_eq!(
            executor_placements(&board, &transfers)[&("executor-host", thread)].placement_revision,
            2
        );
    }

    #[test]
    fn routine_progress_is_local_to_the_card_across_nodes() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let paths = Paths {
            state_dir: root.join("state"),
            config_dir: root.join("config"),
            cache_dir: root.join("cache"),
            runtime_dir: root.join("run"),
        };
        let id =
            create_operator_task(&paths, "Remote task", "Details", Uuid::new_v4()).unwrap()["id"]
                .as_u64()
                .unwrap();
        let owner_direction = Uuid::new_v4();
        let worker_direction = Uuid::new_v4();
        let worker_thread = Uuid::new_v4();
        let inbox = json!({"role":"inbox","thread":Uuid::new_v4(),"title":"Inbox"});
        let owner = json!({"role":"owner","node":"owner-host","direction":owner_direction,"thread":Uuid::new_v4(),"title":"Owner"});
        let worker = json!({"role":"worker","node":"worker-host","direction":worker_direction,"thread":worker_thread,"title":"Worker"});
        let call = |value: Value| run_bridge(&paths, &value.to_string()).unwrap();
        let pending = || call(json!({"mode":"pending"}))["deliveries"].clone();
        let run = |actor: &Value, command: Value| {
            call(
                json!({"mode":"run","actor":actor,"command":command,"executor_defaults":{"revision":0,"defaults":null}}),
            )
        };

        call(
            json!({"mode":"run","actor":inbox,"command":{"command":"assign","id":id,"revision":1,"direction":owner_direction,"node":"owner-host"},"owner":{"node":"owner-host","direction":owner_direction,"name":"Owner"}}),
        );
        call(json!({"mode":"ack","task":id,"key":pending()[0]["key"]}));
        call(
            json!({"mode":"run","actor":owner,"command":{"command":"delegate","id":id,"revision":2,"pane":"%5","node":"worker-host"},"executor_defaults":{"revision":0,"defaults":null},"executor":{"node":"worker-host","direction":worker_direction,"thread":worker_thread,"title":"Worker"}}),
        );
        call(json!({"mode":"ack","task":id,"key":pending()[0]["key"]}));
        run(
            &worker,
            json!({"command":"update","id":id,"revision":3,"state":"in-progress"}),
        );
        call(json!({"mode":"ack","task":id,"key":pending()[0]["key"]}));

        let task = run(
            &worker,
            json!({"command":"update","id":id,"revision":4,"routine":true,"note":"Routine"}),
        );
        assert_eq!(task["revision"], 5);
        assert_eq!(
            task["history"].as_array().unwrap().last().unwrap()["kind"],
            "progress"
        );
        assert_eq!(pending(), json!([]));
        run(
            &worker,
            json!({"command":"update","id":id,"revision":5,"note":"Routine"}),
        );
        assert_eq!(pending().as_array().unwrap().len(), 1);
        assert_eq!(pending()[0]["node"], "owner-host");
        assert!(pending()[0]["body"].as_str().unwrap().contains("Routine"));
        let reminder = run(
            &worker,
            json!({"command":"notify","id":id,"revision":6,"note":"Routine"}),
        );
        assert_eq!(reminder["revision"], 7);
        assert_eq!(pending().as_array().unwrap().len(), 2);
        assert!(pending()[1]["body"].as_str().unwrap().contains("Routine"));
        run(
            &worker,
            json!({"command":"update","id":id,"revision":7,"state":"blocked","routine":true,"note":"Decision needed"}),
        );
        assert_eq!(pending().as_array().unwrap().len(), 3);
        assert!(
            pending()[2]["body"]
                .as_str()
                .unwrap()
                .contains("Decision needed")
        );
    }

    #[test]
    fn one_board_checks_the_assigned_machine_and_retries_the_same_delivery() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let paths = Paths {
            state_dir: root.join("state"),
            config_dir: root.join("config"),
            cache_dir: root.join("cache"),
            runtime_dir: root.join("run"),
        };
        let id = create_operator_task(
            &paths,
            "Remote task",
            "Verify on another machine",
            Uuid::new_v4(),
        )
        .unwrap()["id"]
            .as_u64()
            .unwrap();
        let owner_dir = Uuid::new_v4();
        let executor_dir = Uuid::new_v4();
        let thread = Uuid::new_v4();
        let inbox = json!({"role":"inbox","thread":Uuid::new_v4(),"title":"Inbox"});
        let owner = json!({"role":"owner","node":"owner-host","direction":owner_dir,"thread":Uuid::new_v4(),"title":"Owner"});
        let worker = json!({"role":"worker","node":"executor-host","direction":executor_dir,"thread":thread,"title":"Executor"});
        let command = |value: Value| run_bridge(&paths, &value.to_string());
        let run = |actor: &Value, action: Value| {
            command(json!({"mode":"run","actor":actor,"command":action}))
        };
        let show = json!({"command":"show","id":id});
        let pending = || command(json!({"mode":"pending"})).unwrap()["deliveries"].clone();

        let task = command(json!({
            "mode":"run", "actor":inbox,
            "command":{"command":"assign","id":id,"revision":1,"direction":owner_dir,"node":"owner-host"},
            "owner":{"node":"owner-host","direction":owner_dir,"name":"Remote direction"}
        })).unwrap();
        assert_eq!(task["id"], id);
        assert_eq!(task["revision"], 2);
        assert_eq!(task["state"], "todo");
        let root_notice = pending();
        assert_eq!(root_notice[0]["node"], "owner-host");
        assert_eq!(root_notice[0]["envelope"]["id"], root_notice[0]["key"]);
        assert_eq!(root_notice[0]["envelope"]["type"], "task.assigned");
        assert_eq!(
            root_notice[0]["envelope"]["recipient"]["direction"],
            owner_dir.to_string()
        );
        assert_eq!(pending(), root_notice);

        let mut impostor = owner.clone();
        impostor["node"] = json!("executor-host");
        assert!(run(&impostor, show.clone()).is_ok());
        assert!(run(&worker, show.clone()).is_ok());
        assert!(
            command(json!({"mode":"ack","task":id,"key":root_notice[0]["key"]})).unwrap()["recorded"]
                == true
        );

        let task = command(json!({
            "mode":"run", "actor":owner,
            "command":{"command":"delegate","id":id,"revision":2,"pane":"%5","node":"executor-host"},
            "executor_defaults":{"revision":0,"defaults":null},
            "executor":{"node":"executor-host","direction":executor_dir,"thread":thread,"title":"Executor"}
        })).unwrap();
        assert_eq!(task["revision"], 3);
        let executor_notice = pending();
        assert_eq!(executor_notice[0]["node"], "executor-host");
        assert_eq!(executor_notice[0]["thread"], thread.to_string());
        assert_eq!(
            command(json!({"mode":"ack","task":id,"key":root_notice[0]["key"]})).unwrap()["recorded"],
            false
        );
        assert_eq!(pending(), executor_notice);
        assert_eq!(
            command(json!({"mode":"ack","task":id,"key":executor_notice[0]["key"]})).unwrap()["recorded"],
            true
        );
        assert_eq!(pending(), json!([]));

        assert_eq!(
            run(&worker, show.clone()).unwrap()["assignee"]["thread"],
            thread.to_string()
        );
        assert!(command(json!({"mode":"confirm","actor":worker,"task":id})).is_ok());
        let mut wrong_worker = worker.clone();
        wrong_worker["thread"] = Value::Null;
        assert!(command(json!({"mode":"confirm","actor":wrong_worker,"task":id})).is_err());
        let progress = json!({"command":"update","id":id,"revision":3,"state":"in-progress"});
        assert!(run(&wrong_worker, progress.clone()).is_err());
        assert_eq!(run(&worker, progress.clone()).unwrap()["revision"], 4);
        assert!(
            run(&worker, progress)
                .unwrap_err()
                .contains("current revision")
        );
        let submit = json!({"command":"update","id":id,"revision":4,"state":"review","note":"Verified","routine":true});
        assert!(run(&wrong_worker, submit.clone()).is_err());
        let result = run(&worker, submit.clone()).unwrap();
        assert_eq!(result["state"], "review");
        assert_eq!(result["revision"], 5);
        assert!(
            run(&worker, submit)
                .unwrap_err()
                .contains("current revision")
        );
        let worker_notices = pending();
        assert_eq!(worker_notices.as_array().unwrap().len(), 2);
        for (index, item) in worker_notices.as_array().unwrap().iter().enumerate() {
            assert_eq!(item["node"], "owner-host");
            assert_eq!(item["sender_thread"], thread.to_string());
            let envelope = &item["envelope"];
            assert_eq!(envelope["id"], item["key"]);
            assert_eq!(envelope["version"], agent_message::VERSION);
            assert_eq!(envelope["type"], "task.updated");
            assert_eq!(envelope["sender"]["node"], "executor-host");
            assert_eq!(envelope["sender"]["thread"], thread.to_string());
            assert_eq!(envelope["recipient"]["node"], "owner-host");
            assert_eq!(envelope["recipient"]["direction"], owner_dir.to_string());
            assert!(envelope["recipient"]["thread"].is_null());
            assert_eq!(envelope["task"]["revision"], index + 4);
            assert!(
                !envelope["body"]
                    .as_str()
                    .unwrap()
                    .contains("Verify on another machine")
            );
            let body = item["body"].as_str().unwrap();
            assert!(body.starts_with(&format!("[Workbench Task · {id} · revision {}]", index + 4)));
            assert!(!body.contains("Verify on another machine"));
            assert!(!body.contains("Update it with your current revision"));
            assert!(
                body.contains("Do not reply or update the card just to acknowledge this notice.")
            );
        }
        assert!(
            worker_notices[1]["body"]
                .as_str()
                .unwrap()
                .contains("Verified")
        );
        assert_eq!(
            run(
                &worker,
                json!({"command":"update","id":id,"revision":5,"state":"review","note":"Verified"}),
            )
            .unwrap()["revision"],
            5
        );
        assert_eq!(pending(), worker_notices);
        let feedback = json!({"command":"update","id":id,"revision":5,"state":"review","note":"Review follow-up"});
        let review = run(&owner, feedback).unwrap();
        assert_eq!(review["revision"], 6);
        assert_eq!(review["state"], "review");
        let cross_updates = pending();
        assert_eq!(cross_updates.as_array().unwrap().len(), 3);
        assert_eq!(cross_updates[0], worker_notices[0]);
        assert_eq!(cross_updates[1], worker_notices[1]);
        assert_eq!(cross_updates[2]["node"], "executor-host");
        assert_eq!(cross_updates[2]["thread"], thread.to_string());
        assert_eq!(cross_updates[2]["sender_thread"], owner["thread"]);
        assert!(
            cross_updates[2]["body"]
                .as_str()
                .unwrap()
                .contains("Review follow-up")
        );
        assert_eq!(
            run(
                &worker,
                json!({"command":"update","id":id,"revision":6,"note":"Review follow-up"})
            )
            .unwrap()["revision"],
            6
        );
        assert_eq!(
            run(
                &worker,
                json!({"command":"update","id":id,"revision":6,"state":"review"})
            )
            .unwrap()["revision"],
            6
        );
        assert_eq!(pending(), cross_updates);
        assert_eq!(run(&worker, show.clone()).unwrap()["revision"], 6);
        assert_eq!(pending(), cross_updates);
        assert_eq!(
            run(
                &worker,
                json!({"command":"update","id":id,"revision":6,"note":"Added independent evidence"})
            )
            .unwrap()["revision"],
            7
        );
        let follow_up = pending();
        assert_eq!(follow_up[3]["node"], "owner-host");
        assert!(
            follow_up[3]["body"]
                .as_str()
                .unwrap()
                .contains("Added independent evidence")
        );
        assert_eq!(
            run(
                &owner,
                json!({"command":"update","id":id,"revision":7,"state":"done","verification":"Accepted"})
            )
            .unwrap()["state"],
            "done"
        );
        let notices = pending();
        assert_eq!(notices.as_array().unwrap().len(), 5);
        assert_eq!(notices[4]["node"], "executor-host");
        assert!(notices[4]["body"].as_str().unwrap().contains("Accepted"));
        for notice in notices.as_array().unwrap().iter().rev() {
            let receipt = json!({"mode":"ack","task":id,"key":notice["key"]});
            assert_eq!(command(receipt.clone()).unwrap()["recorded"], true);
            assert_eq!(command(receipt).unwrap()["recorded"], false);
        }
        assert_eq!(pending(), json!([]));
        assert_eq!(
            read_operator(&paths, Some(id), None, None, None).unwrap()["revision"],
            8
        );
        assert_eq!(
            read_operator(&paths, None, None, None, Some("executor-host".into())).unwrap()["tasks"]
                [0]["id"],
            id
        );
        assert_eq!(
            read_operator(&paths, None, None, None, Some("owner-host".into())).unwrap()["tasks"],
            json!([])
        );

        let direct = json!({
            "mode":"run", "actor":owner,
            "command":{"command":"create","title":"Owner intake","description":"Check the result","source":"own:1","executor":"%5"},
            "executor_defaults":{"revision":0,"defaults":null},
            "owner":{"node":"owner-host","direction":owner_dir,"name":"Remote direction"},
            "executor":{"node":"owner-host","direction":owner_dir,"thread":thread,"title":"Executor"}
        });
        let mut invalid = direct.clone();
        invalid["executor"]["node"] = json!("executor-host");
        assert!(command(invalid).is_err());
        let mut invalid = direct.clone();
        invalid["actor"]["thread"] = Value::Null;
        assert!(command(invalid).is_err());
        let own_task = command(direct.clone()).unwrap();
        assert_eq!(own_task["state"], "todo");
        assert!(own_task.get("owner").is_none());
        assert_eq!(own_task["assignee"]["thread"], thread.to_string());
        assert_eq!(command(direct).unwrap(), own_task);
        let own_notice = pending();
        assert_eq!(own_notice.as_array().unwrap().len(), 1);
        assert_eq!(own_notice[0]["thread"], thread.to_string());
        command(json!({"mode":"ack","task":own_task["id"],"key":own_notice[0]["key"]})).unwrap();
    }
}
