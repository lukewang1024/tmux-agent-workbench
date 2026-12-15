use super::*;
use crate::direction::ContinuationTarget;

#[derive(Clone, Debug, clap::Args, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    /// Check the original Executor without starting a session or changing the card.
    #[arg(long)]
    preview: bool,
    /// Stable request ID. Reuse it and the original revision on retries.
    #[arg(long, required_unless_present = "preview")]
    request_id: Option<Uuid>,
    /// The new work only. The card's original assignment is kept as history.
    #[arg(long, required_unless_present = "preview")]
    note: Option<String>,
    /// Use this verified idle replacement only when original recovery is unavailable.
    #[arg(long, requires = "fallback_thread", conflicts_with = "preview")]
    fallback_pane: Option<String>,
    /// Verified thread in the replacement pane (from kanban executors).
    #[arg(long, requires = "fallback_pane")]
    fallback_thread: Option<Uuid>,
}

impl Choice {
    fn validated(mut self) -> Result<Self, String> {
        if self.fallback_pane.is_some() != self.fallback_thread.is_some()
            || self.preview && self.fallback_pane.is_some()
        {
            return Err(
                "A fallback requires its pane and verified thread on a confirmed request.".into(),
            );
        }
        if !self.preview && (self.note.is_none() || self.request_id.is_none()) {
            return Err("Supply a stable request ID and the new follow-up instruction.".into());
        }
        self.note = self
            .note
            .map(|note| text(&note, 6000, "a follow-up instruction"))
            .transpose()?;
        Ok(self)
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Outcome {
    Reused,
    Recovered,
    Replacement,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Receipt {
    revision: u64,
    choice: Choice,
    executor: Executor,
    outcome: Outcome,
    notice: Uuid,
    pane: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fallback_reason: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Observation {
    original: Option<ContinuationTarget>,
    replacement: Option<Executor>,
}

pub(super) fn search(
    board: &State,
    actor: &Actor,
    query: &str,
    before: Option<u64>,
) -> Result<Value, String> {
    let query = text(query, 240, "a task search query")?.to_lowercase();
    let terms: Vec<_> = query.split_whitespace().collect();
    let mut hits: Vec<_> = board
        .tasks
        .values()
        .rev()
        .filter(|task| task.visible(actor) && before.is_none_or(|id| task.id < id))
        .filter(|task| {
            let title = task.title.to_lowercase();
            let description = task.description.to_lowercase();
            let source = task.source.as_deref().unwrap_or_default().to_lowercase();
            let id = task.id.to_string();
            terms.iter().all(|term| {
                title.contains(term)
                    || description.contains(term)
                    || source.contains(term)
                    || term.trim_start_matches('#') == id
            })
        })
        .take(51)
        .collect();
    let more = hits.len() > 50;
    hits.truncate(50);
    let next = more.then(|| hits.last().expect("populated search page").id);
    Ok(json!({ "tasks": hits.into_iter().map(|task| json!({
        "id": task.id, "revision": task.revision, "title": task.title, "state": task.state,
        "executor": task.executor, "owner": task.owner, "preview": card_preview(&task.description),
    })).collect::<Vec<_>>(), "next": next }))
}

fn read_task<'a>(board: &'a State, actor: &Actor, id: u64) -> Result<&'a Task, String> {
    board
        .tasks
        .get(&id)
        .filter(|task| task.primary(actor))
        .ok_or("Only this task's current direction Owner can continue it.".into())
}

fn recorded<'a>(
    task: &'a Task,
    revision: u64,
    choice: &Choice,
) -> Result<Option<&'a Receipt>, String> {
    let receipt = (!choice.preview)
        .then_some(choice.request_id)
        .flatten()
        .and_then(|id| {
            task.continuations
                .iter()
                .find(|receipt| receipt.choice.request_id == Some(id))
        });
    if let Some(receipt) = receipt
        && (receipt.revision != revision || receipt.choice != *choice)
    {
        return Err("This continuation request ID already belongs to different inputs.".into());
    }
    Ok(receipt)
}

fn check_task(
    paths: &Paths,
    server: Option<&ServerIdentity>,
    board: &State,
    task: &Task,
    revision: u64,
) -> Result<(), String> {
    if task.state == Status::Backlog {
        return Err("Assign the task to its direction before continuing it.".into());
    }
    if task.revision != revision {
        return Err(
            "Task changed. Read its current revision before starting a different follow-up.".into(),
        );
    }
    if task.retirement_pending()
        || task
            .pending_notices()
            .any(|notice| notice.to == Destination::WindowSubagent)
    {
        return Err("This task has an undelivered Executor notice or pending retirement. Settle it before continuing.".into());
    }
    if let Some(executor) = &task.executor
        && shared::has_pending_executor_handoff(paths, board, task.id, executor.thread)?
    {
        return Err("This Executor has a pending handoff. Complete it before continuing.".into());
    }
    if let Some(server) = server
        && crate::confirmations::Board::new(paths, server).has_open_task_confirmation(task.id)?
    {
        return Err("Resolve or skip this task's open confirmations and finish their delivery before continuing.".into());
    }
    Ok(())
}

#[derive(Deserialize, Serialize)]
struct Intent {
    revision: u64,
    request_id: Uuid,
    note: String,
}

fn reserve(paths: &Paths, task: u64, revision: u64, choice: &Choice) -> Result<(), String> {
    if choice.preview {
        return Ok(());
    }
    let request_id = choice.request_id.expect("validated request ID");
    let note = choice.note.as_deref().expect("validated instruction");
    let path = paths
        .state_dir
        .join("kanban")
        .join("continuation-intents")
        .join(format!("{task}.json"));
    state_file::update(&path, |intent: &mut Option<Intent>| {
        if let Some(previous) = intent
            .as_ref()
            .filter(|previous| previous.revision == revision)
        {
            if previous.request_id != request_id || previous.note != note {
                return Err("A different follow-up is already prepared for this revision. Retry the original request and instruction; to replace an uncommitted follow-up, record the decision on the card and use its new revision.".into());
            }
        } else {
            *intent = Some(Intent {
                revision,
                request_id,
                note: note.to_owned(),
            });
        }
        Ok(())
    })
}

fn original(task: &Task, board: &State) -> Option<&'static str> {
    match task.executor.as_ref() {
        None => Some("This card has no historical Executor."),
        Some(executor)
            if board
                .ensure_executor_available(executor, Some(task.id))
                .is_err() =>
        {
            Some("The historical Executor now has another active task.")
        }
        _ => None,
    }
}

pub(super) fn authorize_bridge(
    paths: &Paths,
    server: Option<&ServerIdentity>,
    actor: &Actor,
    id: u64,
    revision: u64,
    choice: Choice,
) -> Result<Value, String> {
    let choice = choice.validated()?;
    let _lock = if choice.preview {
        None
    } else {
        Some(lock_task(paths, id)?)
    };
    let board: State = state_file::read(&board_path(paths))?;
    let task = read_task(&board, actor, id)?;
    if recorded(task, revision, &choice)?.is_some() {
        return Ok(json!({"recorded": true}));
    }
    check_task(paths, server, &board, task, revision)?;
    reserve(paths, id, revision, &choice)?;
    let owner = task.owner.as_ref().expect("authorized task Owner");
    let direction = task
        .executor
        .as_ref()
        .and_then(|executor| executor.direction)
        .unwrap_or(owner.direction);
    Ok(json!({
        "recorded": false,
        "owner": owner,
        "executor": task.executor.as_ref().filter(|_| original(task, &board).is_none()),
        "executorDirection": direction,
    }))
}

fn response(task: &Task, receipt: &Receipt, repeated: bool) -> Value {
    json!({
        "status": receipt.outcome, "id": task.id, "revision": task.revision, "state": task.state,
        "requestId": receipt.choice.request_id, "executor": receipt.executor, "pane": receipt.pane,
        "fallbackReason": receipt.fallback_reason,
        "repeated": repeated,
        "delivery": task.delivery_status(),
        "deliveryPending": task.pending_notices().any(|notice| notice.key == Some(receipt.notice)),

    })
}

pub(super) fn run(
    paths: &Paths,
    server: Option<&ServerIdentity>,
    actor: &Actor,
    id: u64,
    revision: u64,
    choice: Choice,
    observation: Option<Observation>,
) -> Result<Value, String> {
    let choice = choice.validated()?;
    let _lock = if choice.preview {
        None
    } else {
        Some(lock_task(paths, id)?)
    };
    let path = board_path(paths);
    let board = state_file::read::<State>(&path)?;
    let task = read_task(&board, actor, id)?;
    if let Some(receipt) = recorded(task, revision, &choice)? {
        let task = dispatch_notice(&path, paths, server, task.clone(), Some(receipt.notice))?;
        return Ok(response(&task, receipt, true));
    }
    check_task(paths, server, &board, task, revision)?;
    reserve(paths, id, revision, &choice)?;
    let owner = task.owner.as_ref().expect("authorized task Owner");
    let server_required = || server.ok_or("Connect to the original Workbench node and retry.");
    let target = if let Some(reason) = original(task, &board) {
        ContinuationTarget::Unavailable {
            reason: reason.into(),
        }
    } else {
        let executor = task.executor.as_ref().expect("original Executor exists");
        let direction = executor.direction.unwrap_or(owner.direction);
        if let Some(verified) = observation
            .as_ref()
            .and_then(|verified| verified.original.as_ref())
        {
            verified.clone()
        } else if executor.node.is_none() && owner.node.is_none() {
            direction::continue_executor(
                paths,
                server_required()?,
                executor,
                direction,
                None,
                !choice.preview,
            )?
        } else {
            ContinuationTarget::Waiting { reason: "The original Executor's paired node has not verified its state. Reconnect that node or update Workbench on both nodes and retry.".into() }
        }
    };
    let make_plan = || -> Result<Value, String> {
        Ok(
            json!({ "id": task.id, "revision": task.revision, "state": task.state,
            "executor": task.executor, "target": target }),
        )
    };
    if choice.preview {
        return make_plan();
    }
    let (mut executor, pane, outcome, fallback_reason) = match target {
        ContinuationTarget::Ready {
            executor,
            pane,
            resumed,
        } => {
            let previous = task
                .executor
                .as_ref()
                .ok_or("The task's original Executor changed.")?;
            if previous.thread != executor.thread
                || executor.direction != Some(previous.direction.unwrap_or(owner.direction))
            {
                return Err(
                    "The observed Executor no longer matches the task's assignment.".into(),
                );
            }
            (
                Executor {
                    node: previous.node.clone(),
                    ..executor
                },
                pane,
                if resumed {
                    Outcome::Recovered
                } else {
                    Outcome::Reused
                },
                None,
            )
        }
        ContinuationTarget::Unavailable { ref reason } if choice.fallback_pane.is_some() => {
            let pane = choice
                .fallback_pane
                .as_ref()
                .expect("checked fallback pane");
            let thread = choice.fallback_thread.expect("checked fallback thread");
            let executor =
                if let Some(verified) = observation.and_then(|verified| verified.replacement) {
                    verified
                } else if owner.node.is_none() {
                    direction::verify_continuation_fallback(
                        paths,
                        server_required()?,
                        owner.direction,
                        pane,
                        thread,
                    )?
                } else {
                    return Err(
                    "The Owner's node has not verified the replacement pane. Reconnect and retry."
                        .into(),
                );
                };
            if executor.thread != thread
                || executor.direction != Some(owner.direction)
                || task
                    .executor
                    .as_ref()
                    .is_some_and(|old| old.thread == executor.thread)
            {
                return Err(
                    "Choose a different, verified replacement in the task Owner's direction."
                        .into(),
                );
            }
            (
                Executor {
                    node: owner.node.clone(),
                    ..executor
                },
                pane.clone(),
                Outcome::Replacement,
                Some(reason.clone()),
            )
        }
        _ => return make_plan(),
    };
    executor.title = text(&executor.title, 240, "an Executor title")?;
    let task = edit(&path, id, revision, Some(&executor), |task| {
        if matches!(
            task.state,
            Status::Done | Status::Review | Status::Blocked | Status::Todo
        ) {
            task.state = Status::InProgress;
        }
        let note = choice.note.clone().expect("confirmed follow-up note");
        let previous = task.executor.replace(executor.clone());
        task.record(actor, "continued", Some(note));
        if matches!(outcome, Outcome::Replacement) {
            task.history
                .last_mut()
                .expect("recorded follow-up")
                .previous_executor = previous;
        }
        task.notify(Destination::WindowSubagent, actor, NoticeKind::FollowUp);
        let notice = task
            .delivery
            .as_ref()
            .and_then(|delivery| delivery.key)
            .expect("new follow-up notice");
        task.continuations.push(Receipt {
            revision,
            choice,
            executor: executor.clone(),
            outcome,
            notice,
            pane,
            fallback_reason,
        });
        Ok(true)
    })?;
    let receipt = task
        .continuations
        .last()
        .expect("recorded follow-up")
        .clone();
    let task = dispatch_notice(&path, paths, server, task, Some(receipt.notice))?;
    Ok(response(&task, &receipt, false))
}

pub(super) fn follow_up(task: &Task, key: Option<Uuid>) -> bool {
    key.is_some_and(|key| {
        task.continuations
            .iter()
            .any(|receipt| receipt.notice == key)
    })
}
