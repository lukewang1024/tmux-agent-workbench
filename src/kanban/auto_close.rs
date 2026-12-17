use super::*;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    task: u64,
    revision: u64,
    accepted_at: u64,
    owner: Owner,
    executor: Executor,
}

fn acceptance(task: &Task) -> Option<u64> {
    if task.state != Status::Done {
        return None;
    }
    // Reflection and notice bookkeeping can append history after acceptance.
    // The transition into Done must come from the review step.
    task.history
        .windows(2)
        .rev()
        .find(|events| events[0].state != Status::Done && events[1].state == Status::Done)
        .filter(|events| {
            events[0].state == Status::Review
                && matches!(events[1].kind.as_str(), "updated" | "status-corrected")
        })
        .map(|events| events[1].at)
}

pub fn candidates(paths: &Paths, since: u64) -> Result<Vec<Candidate>, String> {
    if on_task_connector(paths)? {
        return Err("The authoritative task board is on another machine.".into());
    }
    let board: State = state_file::read(&board_path(paths))?;
    let mut latest = BTreeMap::new();
    for task in board.tasks.values() {
        if let Some(accepted_at) = acceptance(task).filter(|&at| at >= since)
            && let Some((owner, executor)) = task.owner.as_ref().zip(task.executor.as_ref())
        {
            let key = (executor.node.as_deref(), executor.thread);
            if latest
                .get(&key)
                .is_none_or(|old: &Candidate| old.accepted_at <= accepted_at)
            {
                latest.insert(
                    key,
                    Candidate {
                        task: task.id,
                        revision: task.revision,
                        accepted_at,
                        owner: owner.clone(),
                        executor: executor.clone(),
                    },
                );
            }
        }
    }
    Ok(latest.into_values().collect())
}

/// Hold the board across the final close decision. All local assignments
/// commit through this lock, including status corrections and handoffs.
pub(crate) fn verify(
    paths: &Paths,
    server: &ServerIdentity,
    task: u64,
    revision: u64,
    direction: Uuid,
    thread: Uuid,
    since: u64,
) -> Result<std::fs::File, String> {
    if on_task_connector(paths)? {
        return Err("The authoritative task board is on another machine.".into());
    }
    let path = board_path(paths);
    let guard = state_file::try_lock(&path.with_extension("lock"))
        .map_err(|_| "A task-board change is in progress.")?;
    let board: State =
        state_file::read(&path).map_err(|_| "The task board could not be verified.")?;
    let candidate = board
        .tasks
        .get(&task)
        .filter(|task| {
            task.revision == revision
                && acceptance(task).is_some_and(|at| at >= since)
                && task
                    .owner
                    .as_ref()
                    .is_some_and(|owner| owner.node.is_none() && owner.direction == direction)
                && task.executor.as_ref().is_some_and(|executor| {
                    executor.thread == thread
                        && executor.node.is_none()
                        && executor.direction.unwrap_or(direction) == direction
                })
        })
        .ok_or("The acceptance or the original Executor assignment changed.")?;

    let matching = |task: &&Task| {
        task.executor
            .as_ref()
            .is_some_and(|executor| executor.thread == thread && executor.node.is_none())
    };
    let confirmations = crate::confirmations::Board::new(paths, server);
    for task in board.tasks.values().filter(matching) {
        if task.state != Status::Done || task.retirement_pending() {
            return Err("The Executor still has an unfinished task or reflection.".into());
        }
        if task
            .pending_notices()
            .any(|notice| notice.to == Destination::WindowSubagent)
            || task.delivery.as_ref().is_some_and(|notice| {
                notice.to == Destination::DirectionOwner && notice.queued_at.is_none()
            })
        {
            return Err("A Workbench task notice has not been delivered.".into());
        }
        if confirmations.has_open_task_confirmation(task.id)? {
            return Err("There is an unresolved task confirmation.".into());
        }
        if task.id != candidate.id
            && acceptance(task).is_some_and(|at| at > acceptance(candidate).unwrap_or_default())
        {
            return Err("There is a more recent acceptance for this Executor.".into());
        }
    }
    if continuation::pending_for(paths, server, thread)? {
        return Err("A follow-up to the Executor is pending.".into());
    }
    if shared::executor_close_placement(paths, &board, thread)? {
        return Err("The Executor has a transfer or handoff recorded on the task board.".into());
    }
    Ok(guard)
}
