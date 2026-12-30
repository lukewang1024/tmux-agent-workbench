use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use uuid::Uuid;

use super::{Event, State, Status, Task, board_path, now};
use crate::direction::PaneRole;
use crate::model::Snapshot;
use crate::{paths::Paths, state_file};

const MISSING_GRACE: Duration = Duration::from_secs(45);
const RECENT_ACTIVITY_MS: u64 = 15_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Pause {
    Unavailable,
}

impl Pause {
    fn kind(self) -> &'static str {
        match self {
            Self::Unavailable => "executor-unavailable",
        }
    }

    fn note(self) -> &'static str {
        match self {
            Self::Unavailable => {
                "The assigned Agent is unavailable. Resume its session or assign a new executor."
            }
        }
    }
}

pub(super) fn execution_pause(task: &Task) -> Option<&str> {
    task.history.last().and_then(|entry| {
        (task.state == Status::Blocked
            && matches!(
                entry.kind.as_str(),
                "execution-idle" | "executor-unavailable"
            ))
        .then_some(entry.kind.as_str())
    })
}

enum Execution {
    Known,
    Missing,
    Unknown,
}

fn execution<'a>(
    paths: &Paths,
    task: &Task,
    snapshot: &'a Snapshot,
    roles: &[PaneRole],
) -> Execution {
    let Some(assigned) = task.executor.as_ref().filter(|a| a.node.is_none()) else {
        return Execution::Unknown;
    };
    let Some(direction) = assigned
        .direction
        .or_else(|| task.owner.as_ref().map(|o| o.direction))
    else {
        return Execution::Unknown;
    };
    if !roles
        .iter()
        .any(|role| !role.dead && Uuid::parse_str(&role.direction).ok() == Some(direction))
    {
        return Execution::Unknown;
    }
    let mut matches = snapshot.agents.iter().filter(|agent| {
        !agent.exited && crate::direction::workflow_thread(paths, agent) == Some(assigned.thread)
    });
    match (matches.next(), matches.next()) {
        (Some(agent), None) if !agent.stale && agent.process.is_some() => Execution::Known,
        (None, _) => Execution::Missing,
        _ => Execution::Unknown,
    }
}

fn quiet(task: &Task, observed_at: u64) -> bool {
    if task
        .pending_notices()
        .any(|notice| super::continuation::follow_up(task, notice.key))
    {
        return false;
    }
    let Some(event) = task.history.last() else {
        return false;
    };
    let last_activity = event.at.max(
        task.delivery
            .as_ref()
            .and_then(|delivery| delivery.queued_at)
            .unwrap_or(0),
    );
    observed_at.saturating_sub(last_activity) >= RECENT_ACTIVITY_MS
}

#[derive(Default)]
pub(crate) struct ExecutionChecks {
    next_check: Option<Instant>,
    last_observation: Option<Instant>,
    missing: HashMap<(u64, u64), Instant>,
    working: crate::query_cache::Slot<Vec<Task>>,
}

impl ExecutionChecks {
    pub(crate) fn update(
        &mut self,
        paths: &Paths,
        server: Option<&crate::server::ServerIdentity>,
        snapshot: &Snapshot,
        roles: &[PaneRole],
    ) -> Result<(), String> {
        let time = Instant::now();
        if self.next_check.is_some_and(|next| time < next) {
            return Ok(());
        }
        self.next_check = Some(time + crate::query_cache::SNAPSHOT);
        if let Some(server) = server
            && let Err(error) = super::continuation::advance_local(paths, server)
        {
            eprintln!("tmux-agent-workbench: pending follow-ups: {error}");
        }
        if self.last_observation.replace(time).is_some_and(|previous| {
            time.duration_since(previous) > Duration::from_millis(RECENT_ACTIVITY_MS)
        }) {
            self.missing.clear();
        }
        let observed_at = snapshot.observed_at_unix_ms;
        if now().saturating_sub(observed_at) > RECENT_ACTIVITY_MS {
            self.missing.clear();
            return Ok(());
        }
        let path = board_path(paths);
        let working = self.working.read(&path, || {
            Ok(super::read_board(&path, true)?
                .tasks
                .into_values()
                .filter(|task| task.state == Status::InProgress)
                .collect())
        })?;
        let mut paused = Vec::new();
        let mut still_missing = HashSet::new();

        for task in working {
            if !quiet(task, observed_at) {
                continue;
            }
            let key = (task.id, task.revision);
            match execution(paths, task, snapshot, roles) {
                Execution::Missing => {
                    let since = self.missing.entry(key).or_insert(time);
                    if time.duration_since(*since) >= MISSING_GRACE {
                        paused.push((key, Pause::Unavailable));
                    } else {
                        still_missing.insert(key);
                    }
                }
                _ => {}
            }
        }
        self.missing.retain(|key, _| still_missing.contains(key));
        if paused.is_empty() {
            return Ok(());
        }
        state_file::update(&path, |board: &mut State| {
            for ((id, revision), reason) in paused {
                let Some(task) = board.tasks.get_mut(&id) else {
                    continue;
                };
                if task.revision != revision
                    || task.state != Status::InProgress
                    || !quiet(task, observed_at)
                {
                    continue;
                }
                task.revision = task
                    .revision
                    .checked_add(1)
                    .ok_or("task revision exhausted")?;
                task.state = Status::Blocked;
                task.history.push(Event {
                    at: now(),
                    actor: "Workbench".into(),
                    actor_address: None,
                    previous_executor: None,
                    kind: reason.kind().into(),
                    state: Status::Blocked,
                    note: Some(reason.note().into()),
                    dispatch: None,
                });
            }
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kanban::{Delivery, Destination, Executor, Owner};
    use crate::model::{BaseState, DisplayState};

    fn task(id: u64, direction: Uuid, thread: Uuid, state: Status, at: u64) -> Task {
        Task {
            id,
            revision: 4,
            title: format!("Task {id}"),
            description: String::new(),
            source: None,
            state,
            owner: Some(Owner {
                direction,
                name: "Direction".into(),
                session: String::new(),
                node: None,
            }),
            executor: Some(Executor {
                thread,
                title: "Executor".into(),
                node: None,
                direction: None,
            }),
            delivery: None,
            pending_deliveries: Vec::new(),
            continuations: Vec::new(),
            history: vec![Event {
                at,
                state,
                kind: "updated".into(),
                actor: "Executor".into(),
                actor_address: None,
                previous_executor: None,
                note: Some("The user still needs to provide an acceptance sample.".into()),
                dispatch: None,
            }],
        }
    }

    #[test]
    fn idle_agents_keep_their_work_and_only_missing_agents_time_out() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths {
            config_dir: dir.path().into(),
            state_dir: dir.path().into(),
            cache_dir: dir.path().into(),
            runtime_dir: dir.path().into(),
        };
        let direction = Uuid::new_v4();
        let worker_thread = Uuid::new_v4();
        let missing_thread = Uuid::new_v4();
        let observed = now();
        let old = observed - RECENT_ACTIVITY_MS - 10_000;
        let mut snapshot: Snapshot =
            serde_json::from_str(include_str!("../../tests/golden/snapshot-v1.json")).unwrap();
        snapshot.observed_at_unix_ms = observed;
        let mut worker = snapshot.agents[0].clone();
        worker.target.session_id = "$3".into();
        worker.target.window_id = "@4".into();
        worker.target.pane_id = "%5".into();
        worker.kind = crate::model::AgentKind::Trae;
        worker.verified_session_id = Some(worker_thread.to_string());
        let worker_thread = worker
            .kind
            .workflow_thread(&worker_thread.to_string())
            .unwrap();
        worker.stale = false;
        worker.exited = false;
        worker.base_state = BaseState::Working;
        worker.display_state = DisplayState::Working;
        assert!(worker.process.is_some());
        worker.state_entered_at_unix_ms = old;
        snapshot.agents = vec![worker];
        let make_role = |window: &str, pane: &str, expert: bool| PaneRole {
            session: "$3".into(),
            window: window.into(),
            pane: pane.into(),
            index: 0,
            expert: if expert {
                direction.to_string()
            } else {
                String::new()
            },
            direction: direction.to_string(),
            thread: String::new(),
            dead: false,
            team: Default::default(),
        };
        let roles = vec![make_role("@3", "%4", true), make_role("@4", "%5", false)];
        let mut queued = task(5, direction, worker_thread, Status::InProgress, old);
        queued.delivery = Some(Delivery {
            to: Destination::WindowSubagent,
            queued_at: Some(observed),
            key: None,
            body: None,
            sender_thread: None,
            envelope: None,
            track_attempt: false,
            switched_pane: None,
        });
        let board = State {
            tasks: [
                task(1, direction, worker_thread, Status::InProgress, old),
                task(2, direction, worker_thread, Status::Review, old),
                task(3, direction, worker_thread, Status::Todo, old),
                task(4, direction, worker_thread, Status::InProgress, observed),
                queued,
                task(6, direction, missing_thread, Status::InProgress, old),
                task(7, Uuid::new_v4(), missing_thread, Status::InProgress, old),
            ]
            .into_iter()
            .map(|task| (task.id, task))
            .collect(),
            ..State::default()
        };
        let path = board_path(&paths);
        state_file::update(&path, |state| {
            *state = board;
            Ok(())
        })
        .unwrap();
        let mut checks = ExecutionChecks::default();
        checks.update(&paths, None, &snapshot, &roles).unwrap();
        let read = || state_file::read::<State>(&path).unwrap();
        assert_eq!(read().tasks[&1].state, Status::InProgress);
        assert_eq!(read().tasks[&6].state, Status::InProgress);

        checks.next_check = None;
        checks
            .missing
            .insert((6, 4), Instant::now() - MISSING_GRACE);
        let worker = &mut snapshot.agents[0];
        worker.base_state = BaseState::Idle;
        worker.display_state = DisplayState::Done;
        checks.update(&paths, None, &snapshot, &roles).unwrap();
        let saved = read();
        let paused = &saved.tasks[&1];
        assert_eq!(paused.state, Status::InProgress);
        assert_eq!(paused.revision, 4);
        assert_eq!(execution_pause(paused), None);
        assert_eq!(saved.tasks[&2].state, Status::Review);
        assert_eq!(saved.tasks[&3].state, Status::Todo);
        assert_eq!(saved.tasks[&4].state, Status::InProgress);
        assert_eq!(saved.tasks[&5].state, Status::InProgress);
        assert_eq!(
            execution_pause(&saved.tasks[&6]),
            Some("executor-unavailable")
        );
        assert_eq!(saved.tasks[&7].state, Status::InProgress);
        assert_eq!(paused.executor.as_ref().unwrap().thread, worker_thread);

        checks.next_check = None;
        checks.update(&paths, None, &snapshot, &roles).unwrap();
        assert_eq!(read().tasks[&1].revision, 4);
    }
}
