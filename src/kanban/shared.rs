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

pub(super) fn valid_node(node: &str) -> bool {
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
        | Command::Executors { node } => node.as_deref(),
        _ => None,
    };
    if requested.is_some_and(|node| !valid_node(node)) {
        return Err("invalid task machine".into());
    }
    match route(paths)? {
        Some(Route::Connector) => Ok(true),
        Some(Route::Gateway) => Ok(requested.is_some_and(|node| node != "local")
            || matches!(command, Command::Directions) && bridge_socket(paths).exists()),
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
        response
            .error
            .unwrap_or_else(|| "shared Tasks request failed".into())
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

#[derive(Serialize, Deserialize)]
pub(super) struct Notice {
    task: u64,
    key: Uuid,
    node: String,
    direction: Uuid,
    thread: Option<Uuid>,
    body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sender_thread: Option<Uuid>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    handoff: bool,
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
    task: u64,
    revision: u64,
    thread: Uuid,
    executor_node: Option<String>,
    executor_direction: Uuid,
    owner_node: Option<String>,
    owner_direction: Uuid,
    destination_node: Option<String>,
    destination_direction: Uuid,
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
        let mut active = board.tasks.values_mut().filter(|task| {
            (task.state != Status::Done || task.retirement_pending())
                && task.executor.as_ref().is_some_and(|executor| {
                    executor.thread == thread && executor.node == source.node
                })
        });
        let task = active.next();
        if active.next().is_some() {
            return Err("the Executor has multiple active tasks".into());
        }
        let mut old_owner = source.clone();
        let task_id = if let Some(task) = task {
            let owner = task.owner.as_ref().ok_or("the active task has no Owner")?;
            let executor = task.executor.as_mut().expect("filtered by Executor");
            let current = executor.direction.unwrap_or(owner.direction);
            if current == source.direction {
                old_owner = owner.clone();
                executor.direction = Some(destination.direction);
                destination.session.clear();
                task.owner = Some(destination.clone());
                task.revision = task
                    .revision
                    .checked_add(1)
                    .ok_or("task revision exhausted")?;
                task.record(
                    &Actor::observer(),
                    "handed-off",
                    Some(format!("{} → {}", old_owner.name, destination.name)),
                );
                Some(task.id)
            } else if current == destination.direction {
                None
            } else {
                return Err("the Executor's active task belongs to another direction".into());
            }
        } else {
            None
        };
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
                handoff: true,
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
    if transfer.task == 0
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
    let _lock = lock_task(paths, transfer.task)?;
    state_file::update(&board_path(paths), |board: &mut State| {
        if let Some(saved) = board.handoffs.get(&id) {
            return if saved.transfer.as_ref() == Some(&transfer) {
                Ok(json!({ "task": saved.task }))
            } else {
                Err("the Executor transfer ID is already in use".into())
            };
        }
        let task = board
            .tasks
            .get_mut(&transfer.task)
            .ok_or("task not found")?;
        let owner = task.owner.as_ref().ok_or("the task has no Owner")?;
        let executor = task.executor.as_mut().ok_or("the task has no Executor")?;
        if task.revision != transfer.revision
            || task.state == Status::Done
            || owner.node != transfer.owner_node
            || owner.direction != transfer.owner_direction
            || executor.node != transfer.executor_node
            || executor.thread != transfer.thread
            || executor.direction.unwrap_or(owner.direction) != transfer.executor_direction
        {
            return Err("the task or Executor changed; refresh and try again".into());
        }
        let executor_title = executor.title.clone();
        // Freeze the physical direction before changing the logical Owner.
        executor.direction = Some(transfer.executor_direction);
        let old_owner = owner.clone();
        let new_owner = Owner {
            direction: transfer.destination_direction,
            name: destination_name,
            session: String::new(),
            node: transfer.destination_node.clone(),
        };
        task.owner = Some(new_owner.clone());
        task.revision = task
            .revision
            .checked_add(1)
            .ok_or("task revision exhausted")?;
        // The transfer notice supersedes queued work for the previous assignment.
        task.pending_deliveries.clear();
        if task
            .delivery
            .as_ref()
            .is_some_and(|notice| notice.queued_at.is_none())
        {
            task.delivery = None;
        }
        task.record(
            &Actor::observer(),
            "handed-off",
            Some(format!("{} → {}", old_owner.name, new_owner.name)),
        );
        let body = format!(
            "[Workbench Executor handoff · Task #{}]\n{} continues on {} in the same thread and workspace. Task #{} (revision {}) moved from Owner {} to Owner {} with its existing state and Executor. Read the current card with tmux-agent-workbench kanban show {}.",
            task.id,
            executor_title,
            transfer.executor_node.as_deref().unwrap_or("the gateway"),
            task.id,
            task.revision,
            old_owner.name,
            new_owner.name,
            task.id,
        );
        let pending = [
            (old_owner.node, old_owner.direction, None),
            (new_owner.node, new_owner.direction, None),
            (
                transfer.executor_node.clone(),
                transfer.executor_direction,
                Some(transfer.thread),
            ),
        ]
        .into_iter()
        .map(|(node, direction, thread)| Notice {
            task: task.id,
            key: Uuid::new_v4(),
            node: node.unwrap_or_else(|| "local".into()),
            direction,
            thread,
            body: body.clone(),
            sender_thread: None,
            handoff: true,
        })
        .collect();
        let task_id = Some(task.id);
        board.handoffs.insert(
            id,
            Handoff {
                task: task_id,
                pending,
                transfer: Some(transfer),
            },
        );
        Ok(json!({ "task": task_id }))
    })
}

fn ack_handoff(paths: &Paths, key: Uuid) -> Result<Value, String> {
    state_file::update(&board_path(paths), |board: &mut State| {
        for handoff in board.handoffs.values_mut() {
            handoff.pending.retain(|notice| notice.key != key);
        }
        Ok(json!({ "recorded": true }))
    })
}

pub(super) fn remote_notice(task: &Task, delivery: &Delivery) -> Option<Notice> {
    let owner = task.owner.as_ref()?;
    let (node, direction, thread) = match delivery.to {
        Destination::DirectionOwner => (owner.node.as_ref()?, owner.direction, None),
        Destination::WindowSubagent => {
            let executor = task.executor.as_ref()?;
            (
                executor.node.as_ref()?,
                executor.direction.unwrap_or(owner.direction),
                Some(executor.thread),
            )
        }
    };
    Some(Notice {
        task: task.id,
        key: delivery.key?,
        node: node.clone(),
        direction,
        thread,
        body: notice_body(task, delivery),
        sender_thread: delivery.sender_thread,
        handoff: false,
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
    let header_ok = if notice.handoff {
        notice.body.starts_with("[Workbench Executor handoff")
    } else {
        notice
            .body
            .starts_with(&format!("[Workbench Task · {} · revision ", notice.task))
    };
    if !valid_node(&notice.node)
        || (notice.node == "local" && !notice.handoff)
        || !header_ok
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
                direction::queue_verified(paths, server, thread, &notice.body)?;
            } else if notice.sender_thread != Some(thread) {
                direction::queue(&thread.to_string(), &notice.body)?;
            }
            seen.insert(notice.key);
        }
        Ok(json!({ "queued": true }))
    })
}

fn validate_actor(actor: &Actor) -> Result<(), String> {
    if let Some(node) = actor.node.as_deref()
        && (!valid_node(node)
            || node == "local"
            || matches!(actor.role, ActorRole::Inbox | ActorRole::Retrospective))
    {
        return Err("this role is not available from a paired machine".into());
    }
    if actor.node.is_some()
        && matches!(actor.role, ActorRole::Owner | ActorRole::Worker)
        && (actor.direction.is_none() || actor.thread.is_none())
    {
        return Err("the remote actor needs a verified direction and thread".into());
    }
    Ok(())
}

pub fn run_bridge(paths: &Paths, input: &str) -> Result<Value, String> {
    let request: Request = serde_json::from_str(input).map_err(|error| error.to_string())?;
    let server = ServerIdentity::discover();
    let tmux = || server.as_ref().map_err(|error| error.to_string());
    match request {
        Request::Run {
            actor,
            command,
            owner,
            executor,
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
                },
            )
        }
        Request::Confirm { actor, task } => {
            validate_actor(&actor)?;
            authorize_confirmation(paths, task, &actor)?;
            Ok(json!({ "allowed": true }))
        }
        Request::Directions => Ok(json!({ "directions": direction::kanban_directions(tmux()?)? })),
        Request::Owner { direction } => Ok(json!(local_owner(tmux()?, direction)?)),
        Request::Executors => {
            Ok(json!({ "executors": direction::kanban_executors(paths, tmux()?)? }))
        }
        Request::Executor { pane, direction } => Ok(json!(direction::verified_kanban_executor(
            paths,
            tmux()?,
            direction,
            &pane
        )?)),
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
        Request::Handoff {
            id,
            thread,
            source,
            destination,
        } => handoff(paths, id, thread, source, destination),
        Request::HandoffCapabilities => Ok(json!({ "version": 1 })),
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
            if let Some(notice) = board
                .handoffs
                .into_values()
                .flat_map(|handoff| handoff.pending)
                .find(|notice| notice.key == key && notice.node == "local")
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
            deliveries.extend(
                board
                    .handoffs
                    .values()
                    .flat_map(|handoff| &handoff.pending)
                    .map(|notice| json!(notice)),
            );
            Ok(json!({ "deliveries": deliveries }))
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
        Request::Queue { notice } => receive(paths, tmux()?, notice),
        Request::Ack { task, key } => ack(paths, task, key),
        Request::AckHandoff { key } => ack_handoff(paths, key),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        assert_eq!(moved["owner"]["direction"], json!(destination));
        assert_eq!(moved["executor"]["direction"], json!(destination));
        assert_eq!(moved["executor"]["thread"], json!(thread));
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
        assert_eq!(cross["owner"]["node"], "destination-host");
        assert_eq!(cross["owner"]["direction"], json!(remote_direction));
        assert_eq!(cross["executor"], moved["executor"]);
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
            ("owner", "executor-host", destination, Uuid::new_v4(), false),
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
        let inbox = json!({"role":"inbox","title":"Inbox"});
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
        assert_eq!(pending(), root_notice);

        let mut impostor = owner.clone();
        impostor["node"] = json!("executor-host");
        assert!(run(&impostor, show.clone()).is_err());
        assert!(run(&worker, show.clone()).is_err());
        assert!(
            command(json!({"mode":"ack","task":id,"key":root_notice[0]["key"]})).unwrap()["recorded"]
                == true
        );

        let task = command(json!({
            "mode":"run", "actor":owner,
            "command":{"command":"delegate","id":id,"revision":2,"pane":"%5","node":"executor-host"},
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
            run(&worker, show.clone()).unwrap()["executor"]["thread"],
            thread.to_string()
        );
        assert!(command(json!({"mode":"confirm","actor":worker,"task":id})).is_ok());
        let mut wrong_worker = worker.clone();
        wrong_worker["node"] = json!("owner-host");
        assert!(command(json!({"mode":"confirm","actor":wrong_worker,"task":id})).is_err());
        let progress = json!({"command":"update","id":id,"revision":3,"state":"in-progress"});
        assert!(run(&wrong_worker, progress.clone()).is_err());
        assert_eq!(run(&worker, progress.clone()).unwrap()["revision"], 4);
        assert!(
            run(&worker, progress)
                .unwrap_err()
                .contains("current revision")
        );
        let review = run(
            &worker,
            json!({"command":"update","id":id,"revision":4,"state":"review","note":"Verified"}),
        )
        .unwrap();
        assert_eq!(review["state"], "review");
        let worker_notices = pending();
        assert_eq!(worker_notices.as_array().unwrap().len(), 2);
        for (index, item) in worker_notices.as_array().unwrap().iter().enumerate() {
            assert_eq!(item["node"], "owner-host");
            assert_eq!(item["sender_thread"], thread.to_string());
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
        let feedback = json!({"command":"update","id":id,"revision":5,"note":"Review follow-up"});
        assert_eq!(run(&owner, feedback).unwrap()["revision"], 6);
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
                json!({"command":"update","id":id,"revision":7,"state":"done","note":"Accepted"})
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
            "owner":{"node":"owner-host","direction":owner_dir,"name":"Remote direction"},
            "executor":{"node":"owner-host","direction":owner_dir,"thread":thread,"title":"Executor"}
        });
        let mut invalid = direct.clone();
        invalid["executor"]["node"] = json!("executor-host");
        assert!(command(invalid).is_err());
        let mut invalid = direct.clone();
        invalid["owner"]["direction"] = json!(executor_dir);
        assert!(command(invalid).is_err());
        let own_task = command(direct.clone()).unwrap();
        assert_eq!(own_task["state"], "todo");
        assert_eq!(own_task["owner"]["direction"], owner_dir.to_string());
        assert_eq!(own_task["executor"]["thread"], thread.to_string());
        assert_eq!(command(direct).unwrap(), own_task);
        let own_notice = pending();
        assert_eq!(own_notice.as_array().unwrap().len(), 1);
        assert_eq!(own_notice[0]["thread"], thread.to_string());
        command(json!({"mode":"ack","task":own_task["id"],"key":own_notice[0]["key"]})).unwrap();
    }
}
