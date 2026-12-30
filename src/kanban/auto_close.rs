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

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InterruptedTask {
    pub task: u64,
    pub revision: u64,
    pub state: Status,
    pub title: String,
}

fn acceptance(task: &Task) -> Option<u64> {
    if task.state != Status::Done {
        return None;
    }
    // Reflection and notice bookkeeping can append history after acceptance.
    // Both direct verification and historical review acceptance qualify.
    task.history
        .windows(2)
        .rev()
        .find(|events| events[0].state != Status::Done && events[1].state == Status::Done)
        .filter(|events| {
            events[1].kind == "verified"
                || events[0].state == Status::Review
                    && matches!(events[1].kind.as_str(), "updated" | "status-corrected")
        })
        .map(|events| events[1].at)
}

fn cancellation(task: &Task) -> Option<u64> {
    if !matches!(task.state, Status::Cancelled | Status::Archived) {
        return None;
    }
    task.history
        .iter()
        .rev()
        .take_while(|event| event.state == task.state)
        .last()
        .map(|event| event.at)
}

pub fn candidates(
    paths: &Paths,
    since: u64,
    force_thread: Option<Uuid>,
) -> Result<Vec<Candidate>, String> {
    if on_task_connector(paths)? {
        return Err("The authoritative task board is on another machine.".into());
    }
    let board: State = state_file::read(&board_path(paths))?;
    let mut latest = BTreeMap::new();
    let mut cancelled = BTreeMap::new();
    for task in board.tasks.values() {
        if let Some(executor) = task.executor.as_ref() {
            let owner = task.routing_contact();
            let key = (executor.node.as_deref(), executor.thread);
            if force_thread.is_none()
                && let Some(at) = cancellation(task)
            {
                let last: &mut u64 = cancelled.entry(key).or_default();
                *last = (*last).max(at);
            }
            let accepted_at = acceptance(task).filter(|&at| at >= since);
            let rank = if let Some(thread) = force_thread {
                if executor.thread != thread || executor.node.is_some() || owner.node.is_some() {
                    continue;
                }
                (
                    !task.state.ended(),
                    task.history.last().map_or(0, |event| event.at),
                )
            } else if let Some(accepted_at) = accepted_at {
                (false, accepted_at)
            } else {
                continue;
            };
            if latest.get(&key).is_none_or(|(old, _)| *old <= rank) {
                latest.insert(
                    key,
                    (
                        rank,
                        Candidate {
                            task: task.id,
                            revision: task.revision,
                            accepted_at: accepted_at.unwrap_or_default(),
                            owner: owner.clone(),
                            executor: executor.clone(),
                        },
                    ),
                );
            }
        }
    }
    Ok(latest
        .into_iter()
        .filter(|(key, (_, candidate))| {
            cancelled
                .get(key)
                .is_none_or(|&at| at < candidate.accepted_at)
        })
        .map(|(_, (_, candidate))| candidate)
        .collect())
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
    force: bool,
) -> Result<(std::fs::File, Vec<InterruptedTask>), String> {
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
                && (force || acceptance(task).is_some_and(|at| at >= since))
                && task.executor.as_ref().is_some_and(|executor| {
                    executor.thread == thread
                        && executor.node.is_none()
                        && executor
                            .direction
                            .or_else(|| task.owner.as_ref().map(|o| o.direction))
                            == Some(direction)
                })
        })
        .ok_or("The acceptance or the original Executor assignment changed.")?;

    let matching = |task: &&Task| {
        task.executor
            .as_ref()
            .is_some_and(|executor| executor.thread == thread && executor.node.is_none())
    };
    let accepted_at = acceptance(candidate).unwrap_or_default();
    let confirmations = crate::confirmations::Board::new(paths, server);
    if confirmations.has_open_for(thread)? {
        return Err("Agent has an unresolved user confirmation".into());
    }
    let mut interrupted = Vec::new();
    for task in board.tasks.values().filter(matching) {
        if task.retirement_pending() || (!force && task.active()) {
            return Err("The Executor still has an unfinished task or reflection.".into());
        }
        if !task.state.ended() {
            if task.id != candidate.id {
                return Err(
                    "The Executor has another unfinished assignment. Review Force quit again."
                        .into(),
                );
            }
            interrupted.push(InterruptedTask {
                task: task.id,
                revision: task.revision,
                state: task.state,
                title: task.title.clone(),
            });
        }
        if task.pending_notices().next().is_some() {
            return Err("A Workbench task notice has not been delivered.".into());
        }
        if confirmations.has_open_task_confirmation(task.id)? {
            return Err("There is an unresolved task confirmation.".into());
        }
        if !force && cancellation(task).is_some_and(|at| at >= accepted_at) {
            return Err(
                "The Executor has a later cancellation. Its session will stay open.".into(),
            );
        }
        if !force && task.id != candidate.id && acceptance(task).is_some_and(|at| at > accepted_at)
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
    Ok((guard, interrupted))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancelled_assignment_releases_executor_without_reusing_older_acceptance() {
        let directory = tempfile::tempdir().unwrap();
        let paths = Paths {
            config_dir: directory.path().join("config"),
            state_dir: directory.path().join("state"),
            cache_dir: directory.path().join("cache"),
            runtime_dir: directory.path().join("run"),
        };
        let path = board_path(&paths);
        let actor = Actor {
            role: ActorRole::Agent,
            title: "Owner".into(),
            direction: Some(Uuid::new_v4()),
            thread: Some(Uuid::new_v4()),
            node: None,
        };
        let owner = Owner {
            direction: actor.direction.unwrap(),
            name: actor.title.clone(),
            session: String::new(),
            node: None,
        };
        let executor = Executor {
            thread: Uuid::new_v4(),
            title: "Executor".into(),
            node: None,
            direction: actor.direction,
        };
        let first = create_task(
            &path,
            &actor,
            "First",
            "Details",
            None,
            Some((owner.clone(), Some(executor.clone()))),
        )
        .unwrap();
        edit(&path, first.id, first.revision, None, |task| {
            task.update(
                &actor,
                Some(Status::Review),
                Some("Reviewed".into()),
                false,
                false,
            )?;
            task.update(
                &actor,
                Some(Status::Done),
                Some("Accepted".into()),
                false,
                false,
            )
        })
        .unwrap();
        assert_eq!(candidates(&paths, 0, None).unwrap().len(), 1);

        let next = create_task(
            &path,
            &actor,
            "Next",
            "Details",
            None,
            Some((owner.clone(), Some(executor.clone()))),
        )
        .unwrap();
        let command = Command::Update {
            verification: None,
            requires_user: false,
            id: next.id,
            revision: next.revision,
            state: Some(Status::Cancelled),
            note: Some("Request withdrawn".into()),
            routine: false,
            reflect: false,
        };
        let cancelled = run_as(
            &paths,
            command,
            actor.clone(),
            None,
            shared::Inputs::default(),
        )
        .unwrap();
        assert_eq!(cancelled["state"], "cancelled");
        assert!(candidates(&paths, 0, None).unwrap().is_empty());
        assert_eq!(direction_assignments(&paths).unwrap()[0]["active"], false);

        let _occupied = create_task(
            &path,
            &actor,
            "Other",
            "Details",
            None,
            Some((owner, Some(executor))),
        )
        .unwrap();
        let reopen = Command::Update {
            verification: None,
            requires_user: false,
            id: next.id,
            revision: next.revision + 1,
            state: Some(Status::Todo),
            note: Some("Conditions changed".into()),
            routine: false,
            reflect: false,
        };
        assert!(
            run_as(&paths, reopen, actor, None, shared::Inputs::default())
                .unwrap_err()
                .contains("only the user")
        );
    }
}
