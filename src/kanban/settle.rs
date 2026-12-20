use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::ErrorKind;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::time::{Duration, Instant, SystemTime};

use uuid::Uuid;

use super::{Event, State, Status, Task, board_path, now};
use crate::direction::PaneRole;
use crate::model::{AgentSnapshot, BaseState, DisplayState, Snapshot};
use crate::{paths::Paths, state_file};

const CHECK_INTERVAL: Duration = Duration::from_secs(3);
const MISSING_GRACE: Duration = Duration::from_secs(45);
const RECENT_ACTIVITY_MS: u64 = 15_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Pause {
    Idle,
    Unavailable,
}

impl Pause {
    fn kind(self) -> &'static str {
        match self {
            Self::Idle => "execution-idle",
            Self::Unavailable => "executor-unavailable",
        }
    }

    fn note(self) -> &'static str {
        match self {
            Self::Idle => {
                "The assigned Agent ended its turn. Resume the task or ask the Owner to review the current result."
            }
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

enum Execution<'a> {
    Known(&'a AgentSnapshot),
    Missing,
    Unknown,
}

fn execution<'a>(
    paths: &Paths,
    task: &Task,
    snapshot: &'a Snapshot,
    roles: &[PaneRole],
) -> Execution<'a> {
    let Some(owner) = &task.owner else {
        return Execution::Unknown;
    };
    if owner.node.is_some()
        || task
            .executor
            .as_ref()
            .is_some_and(|executor| executor.node.is_some())
    {
        return Execution::Unknown;
    }
    let mut experts = roles.iter().filter(|role| {
        role.is_expert() && Uuid::parse_str(&role.direction).ok() == Some(owner.direction)
    });
    let Some(expert) = experts.next() else {
        // This daemon may observe a different tmux server.
        return Execution::Unknown;
    };
    if experts.next().is_some() {
        return Execution::Unknown;
    }
    let mut matches = snapshot.agents.iter().filter(|agent| {
        if agent.target.session_id != expert.session || agent.exited {
            return false;
        }
        if let Some(executor) = &task.executor {
            agent.target.window_id != expert.window
                && crate::direction::workflow_thread(paths, agent) == Some(executor.thread)
                && roles.iter().any(|role| {
                    !role.dead
                        && role.session == expert.session
                        && role.pane == agent.target.pane_id
                        && role.window == agent.target.window_id
                })
        } else {
            !expert.dead
                && agent.target.pane_id == expert.pane
                && agent.target.window_id == expert.window
                && crate::direction::workflow_thread(paths, agent).is_some()
        }
    });
    match (matches.next(), matches.next()) {
        (Some(agent), None) if !agent.stale && agent.process.is_some() => Execution::Known(agent),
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
    board_version: Option<(u64, SystemTime, u64)>,
    working: Vec<Task>,
}

impl ExecutionChecks {
    fn refresh_working(&mut self, path: &Path) -> Result<(), String> {
        let metadata = match fs::metadata(path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                self.working.clear();
                self.board_version = None;
                return Ok(());
            }
            Err(error) => return Err(error.to_string()),
        };
        // The board is saved by atomic replacement. Reuse the working subset
        // while this inode and its contents are unchanged.
        let version = (
            metadata.ino(),
            metadata.modified().map_err(|error| error.to_string())?,
            metadata.len(),
        );
        if self.board_version != Some(version) {
            let board: State = state_file::read(path)?;
            self.working = board
                .tasks
                .into_values()
                .filter(|task| task.state == Status::InProgress)
                .collect();
            self.board_version = Some(version);
        }
        Ok(())
    }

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
        self.next_check = Some(time + CHECK_INTERVAL);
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
        self.refresh_working(&path)?;
        let mut paused = Vec::new();
        let mut still_missing = HashSet::new();

        for task in &self.working {
            if !quiet(task, observed_at) {
                continue;
            }
            let key = (task.id, task.revision);
            match execution(paths, task, snapshot, roles) {
                Execution::Known(agent)
                    if matches!(agent.display_state, DisplayState::Idle | DisplayState::Done)
                        && agent.base_state == BaseState::Idle
                        && agent.state_entered_at_unix_ms > 0
                        && observed_at.saturating_sub(agent.state_entered_at_unix_ms)
                            >= RECENT_ACTIVITY_MS =>
                {
                    paused.push((key, Pause::Idle));
                }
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
    fn only_an_unreviewed_quiet_execution_moves_to_blocked() {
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
        assert_eq!(paused.state, Status::Blocked);
        assert_eq!(paused.revision, 5);
        assert_eq!(execution_pause(paused), Some("execution-idle"));
        assert_eq!(paused.latest_update().unwrap().actor, "Executor");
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
        assert_eq!(read().tasks[&1].revision, 5);
    }
}
