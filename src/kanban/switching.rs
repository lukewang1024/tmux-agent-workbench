//! Retarget local task assignments after a verified coding-agent switch.
use super::*;
use std::fs::File;

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Preview {
    pub tasks: Vec<u64>,
    pub pending: usize,
    pub uncertain: usize,
    pub graded: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub(crate) struct DestinationProfile {
    pub cli: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    #[serde(default)]
    pub speed: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
pub(crate) struct Intent {
    pub source: Uuid,
    pub target: Uuid,
    pub direction: Uuid,
    pub pane: String,
    pub profile: DestinationProfile,
    pub tasks: Vec<u64>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Receipt {
    tasks: Vec<u64>,
    moved_notices: usize,
    held_notices: usize,
    accepted_by_original: usize,
}

#[derive(Clone, Deserialize, Serialize)]
struct HeldNotice {
    task: u64,
    original: Executor,
    delivery: Delivery,
}

#[derive(Clone, Default, Deserialize, Serialize)]
struct Evidence {
    receipt: Receipt,
    held: Vec<HeldNotice>,
}

enum DeliveryStatus {
    Unsent,
    Accepted,
    Uncertain,
}

fn delivery_status(
    paths: &Paths,
    task: &Task,
    notice: &Delivery,
) -> Result<DeliveryStatus, String> {
    let Some(key) = notice.key else {
        return Ok(DeliveryStatus::Uncertain);
    };
    let attempt = direction::task_delivery_attempt(paths, key)?;
    if let Some(accepted) = attempt {
        return Ok(if accepted {
            DeliveryStatus::Accepted
        } else {
            DeliveryStatus::Uncertain
        });
    }
    // A legacy pending marker is not evidence of non-delivery. Only the
    // transports that write their attempt before submitting can prove this.
    if notice.envelope.as_ref().is_some_and(|envelope| {
        envelope.header.id == key.to_string()
            && task.notice_address(notice.to).as_ref() == Some(&envelope.header.recipient)
    }) && (notice.track_attempt || continuation::follow_up_pane(task, notice.key).is_some())
    {
        Ok(DeliveryStatus::Unsent)
    } else {
        Ok(DeliveryStatus::Uncertain)
    }
}

fn tasks_for(board: &State, direction: Uuid, thread: Uuid) -> Result<Vec<&Task>, String> {
    board.tasks.values().filter(|task| {
        task.active() && task.executor.as_ref().is_some_and(|executor| {
            executor.thread == thread && executor.node.is_none()
        })
    }).map(|task| {
        if task.executor.as_ref().and_then(|a| a.direction).is_some_and(|location| location != direction) {
            return Err("The Agent has moved to another session. Refresh before switching.".into());
        }
        if task.retirement_pending() {
            return Err("This task is awaiting retirement in its original conversation. Review the retirement on the task board before switching.".into());
        }
        Ok(task)
    }).collect()
}

fn preview_board(
    paths: &Paths,
    board: &State,
    direction: Uuid,
    thread: Uuid,
    owner: bool,
) -> Result<Preview, String> {
    if owner {
        if board.tasks.values().any(|task| {
            task.owner
                .as_ref()
                .is_some_and(|owner| owner.direction == direction && owner.node.is_none())
                && task
                    .pending_notices()
                    .any(|notice| notice.to == super::Destination::DirectionOwner)
        }) {
            return Err("This direction has an undelivered Owner notice. Check its original terminal before switching the Owner.".into());
        }
    }
    let mut preview = Preview::default();
    for task in tasks_for(board, direction, thread)? {
        if shared::has_pending_executor_handoff(paths, board, task.id, thread)? {
            return Err("A cross-direction handoff is still delivering a notice to this Executor. Check the original handoff before switching.".into());
        }
        preview.tasks.push(task.id);
        preview.graded |= task.latest_dispatch().is_some();
        for notice in task
            .pending_notices()
            .filter(|notice| notice.to == super::Destination::WindowSubagent)
        {
            match delivery_status(paths, task, notice)? {
                DeliveryStatus::Unsent => preview.pending += 1,
                DeliveryStatus::Uncertain => preview.uncertain += 1,
                DeliveryStatus::Accepted => {}
            }
        }
    }
    Ok(preview)
}

pub(crate) fn preview(
    paths: &Paths,
    direction: Uuid,
    thread: Uuid,
    owner: bool,
) -> Result<Preview, String> {
    if on_task_connector(paths)? {
        return Err("The authoritative task board is on another machine. Open the direction on the board host to verify its tasks before switching.".into());
    }
    preview_board(
        paths,
        &read_board(&board_path(paths), true)?,
        direction,
        thread,
        owner,
    )
}

pub(crate) struct Guard {
    _tasks: Vec<File>,
    board: File,
}

pub(crate) fn lock(paths: &Paths, task_ids: &[u64]) -> Result<Guard, String> {
    let tasks = task_ids
        .iter()
        .map(|id| try_lock_task(paths, *id))
        .collect::<Result<_, _>>()?;
    let board = state_file::try_lock(&board_path(paths).with_extension("lock"))
        .map_err(|_| "A task-board change is in progress. Retry the same switch.")?;
    Ok(Guard {
        _tasks: tasks,
        board,
    })
}

fn validate_intent(paths: &Paths, board: &State, intent: &Intent) -> Result<(), String> {
    let active = tasks_for(board, intent.direction, intent.source)?;
    let ids = active.iter().map(|task| task.id).collect::<Vec<_>>();
    if ids != intent.tasks {
        return Err("The task board changed during the switch. Check the original terminal and the current task assignee before retrying.".into());
    }
    for task in active {
        if task.latest_dispatch().is_some() && intent.profile.model.is_none() {
            return Err("The assigned task has a verified dispatch profile. Verify the replacement's active model before moving it.".into());
        }
        if shared::has_pending_executor_handoff(paths, board, task.id, intent.source)? {
            return Err("A task handoff is still delivering to the original Executor.".into());
        }
    }
    Ok(())
}

impl Guard {
    pub(crate) fn handoff_tasks(
        &self,
        paths: &Paths,
        _direction: Uuid,
        executor_tasks: &[u64],
        _owner: bool,
    ) -> Result<Vec<(u64, String)>, String> {
        let board = read_board(&board_path(paths), true)?;
        Ok(board
            .tasks
            .values()
            .filter(|task| task.active() && executor_tasks.contains(&task.id))
            .take(8)
            .map(|task| (task.id, task.title.clone()))
            .collect())
    }

    pub(crate) fn verify(
        &self,
        paths: &Paths,
        direction: Uuid,
        thread: Uuid,
        owner: bool,
        reviewed: &[u64],
    ) -> Result<Preview, String> {
        let plan = preview(paths, direction, thread, owner)?;
        if plan.tasks.iter().any(|id| !reviewed.contains(id)) {
            return Err(
                "This Executor's assignments changed. Open the switch review again.".into(),
            );
        }
        Ok(plan)
    }

    pub(crate) fn check_intent(&self, paths: &Paths, intent: &Intent) -> Result<(), String> {
        validate_intent(paths, &read_board(&board_path(paths), true)?, intent)
    }

    pub(crate) fn commit(
        &self,
        paths: &Paths,
        directory: &Path,
        request: Uuid,
        intent: &Intent,
    ) -> Result<Receipt, String> {
        let path = board_path(paths);
        let evidence = directory.join("task-notices.json");
        let model = intent
            .profile
            .model
            .as_deref()
            .unwrap_or("model awaiting provider readback");
        let profile = [
            Some(intent.profile.cli.as_str()),
            Some(model),
            intent.profile.effort.as_deref(),
            intent.profile.speed.as_deref(),
        ]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" / ");
        let action = format!("Owner confirmed an Executor switch to {profile} (switch {request})");
        let board: State = read_board(&path, true)?;
        let recorded = intent.tasks.iter().all(|id| {
            board.tasks.get(id).is_some_and(|task| {
                task.history.iter().any(|event| {
                    event.kind == "agent-switched" && event.note.as_deref() == Some(&action)
                })
            })
        });
        if recorded {
            return Ok(state_file::read::<Evidence>(&evidence)?.receipt);
        }
        validate_intent(paths, &board, intent)?;
        state_file::update_locked(&path, &self.board, |board: &mut State| {
            let mut evidence_record = Evidence::default();
            for id in &intent.tasks {
                let task = board
                    .tasks
                    .get_mut(id)
                    .ok_or("The assigned task changed.")?;
                let original = task
                    .executor
                    .clone()
                    .ok_or("The assigned Executor changed.")?;
                let mut updated = original.clone();
                updated.thread = intent.target;
                let status = |notice: &Delivery| delivery_status(paths, task, notice);
                let pending = task
                    .pending_notices()
                    .filter(|notice| notice.to == super::Destination::WindowSubagent)
                    .map(|notice| Ok((notice.key, status(notice)?)))
                    .collect::<Result<BTreeMap<_, _>, String>>()?;
                let address = agent_message::Address {
                    node: None,
                    direction: Some(intent.direction),
                    thread: Some(intent.target),
                };
                let mut handle = |notice: &mut Delivery| match pending.get(&notice.key) {
                    Some(DeliveryStatus::Unsent)
                        if notice.to == super::Destination::WindowSubagent =>
                    {
                        if let Some(envelope) = &mut notice.envelope {
                            envelope.header.recipient = address.clone();
                        }
                        notice.track_attempt = true;
                        notice.switched_pane = Some(intent.pane.clone());
                        evidence_record.receipt.moved_notices += 1;
                        true
                    }
                    Some(DeliveryStatus::Accepted)
                        if notice.to == super::Destination::WindowSubagent =>
                    {
                        evidence_record.receipt.accepted_by_original += 1;
                        false
                    }
                    Some(DeliveryStatus::Uncertain)
                        if notice.to == super::Destination::WindowSubagent =>
                    {
                        evidence_record.held.push(HeldNotice {
                            task: *id,
                            original: original.clone(),
                            delivery: notice.clone(),
                        });
                        evidence_record.receipt.held_notices += 1;
                        false
                    }
                    _ => true,
                };
                task.pending_deliveries.retain_mut(&mut handle);
                if task.delivery.as_mut().is_some_and(|notice| !handle(notice)) {
                    task.delivery = None;
                }
                task.revision = task
                    .revision
                    .checked_add(1)
                    .ok_or("task revision exhausted")?;
                task.executor = Some(updated);
                task.record(&Actor::observer(), "agent-switched", Some(action.clone()));
                task.history
                    .last_mut()
                    .expect("recorded agent switch")
                    .previous_executor = Some(original);
                task.notify(
                    super::Destination::WindowSubagent,
                    &Actor::observer(),
                    NoticeKind::SwitchHandoff,
                );
                evidence_record.receipt.tasks.push(*id);
            }
            // Unknown notices stay available for inspection, before removing
            // them from the dispatchable outbox in the atomic board write.
            state_file::update(&evidence, |saved: &mut Evidence| {
                *saved = evidence_record.clone();
                Ok(())
            })?;
            Ok(evidence_record.receipt)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handoff_moves_only_proven_unsent_notices_and_recovers_once() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = Paths {
            config_dir: tmp.path().join("config"),
            state_dir: tmp.path().join("state"),
            cache_dir: tmp.path().join("cache"),
            runtime_dir: tmp.path().join("run"),
        };
        let switch_dir = tmp.path().join("switch");
        std::fs::create_dir(&switch_dir).unwrap();
        let source = Uuid::new_v4();
        let target = Uuid::new_v4();
        let direction = Uuid::new_v4();
        let request = Uuid::new_v4();
        let path = board_path(&paths);
        let original = Executor {
            thread: source,
            title: "Executor".into(),
            node: None,
            direction: Some(direction),
        };
        let task = create_task(
            &path,
            &Actor::observer(),
            "Original card",
            "Keep its instructions and audit trail",
            None,
            Some((
                Owner {
                    direction,
                    name: "Owner".into(),
                    session: String::new(),
                    node: None,
                },
                Some(original.clone()),
            )),
        )
        .unwrap();
        let (known, uncertain, legacy, accepted) =
            state_file::update(&path, |board: &mut State| {
                let task = board.tasks.get_mut(&task.id).unwrap();
                task.state = Status::InProgress;
                task.delivery = None;
                task.pending_deliveries.clear();
                for _ in 0..4 {
                    task.notify(
                        Destination::WindowSubagent,
                        &Actor::observer(),
                        NoticeKind::Assignment,
                    );
                }
                task.pending_deliveries[0].track_attempt = true;
                task.pending_deliveries[1].track_attempt = true;
                let keys = task
                    .pending_notices()
                    .map(|notice| notice.key.unwrap())
                    .collect::<Vec<_>>();
                Ok((keys[0], keys[1], keys[2], keys[3]))
            })
            .unwrap();
        let delivery_dir = paths.state_dir.join("kanban/continuation-deliveries");
        for (key, accepted) in [(uncertain, false), (accepted, true)] {
            state_file::update(
                &delivery_dir.join(format!("{key}.json")),
                |value: &mut Option<bool>| {
                    *value = Some(accepted);
                    Ok(())
                },
            )
            .unwrap();
        }
        let plan = preview(&paths, direction, source, false).unwrap();
        assert_eq!(plan.tasks, [task.id]);
        assert_eq!((plan.pending, plan.uncertain), (1, 2));
        let intent = Intent {
            source,
            target,
            direction,
            pane: "%17".into(),
            tasks: plan.tasks,
            profile: DestinationProfile {
                cli: "claude".into(),
                model: Some("Opus 5.5".into()),
                effort: Some("medium".into()),
                speed: None,
            },
        };
        let guard = lock(&paths, &[task.id]).unwrap();
        assert!(lock(&paths, &[task.id]).is_err());
        let evidence = switch_dir.join("task-notices.json");
        std::fs::create_dir(&evidence).unwrap();
        assert!(guard.commit(&paths, &switch_dir, request, &intent).is_err());
        assert_eq!(
            read_board(&path, true).unwrap().tasks[&task.id]
                .executor
                .as_ref(),
            Some(&original)
        );
        std::fs::remove_dir(&evidence).unwrap();
        let receipt = guard.commit(&paths, &switch_dir, request, &intent).unwrap();
        assert_eq!(receipt.tasks, [task.id]);
        assert_eq!(
            (
                receipt.moved_notices,
                receipt.held_notices,
                receipt.accepted_by_original
            ),
            (1, 2, 1)
        );
        assert_eq!(
            guard.commit(&paths, &switch_dir, request, &intent).unwrap(),
            receipt
        );
        let board = read_board(&path, true).unwrap();
        let saved = &board.tasks[&task.id];
        assert_eq!(saved.revision, task.revision + 1);
        assert_eq!(saved.state, Status::InProgress);
        assert_eq!(saved.executor.as_ref().unwrap().thread, target);
        let notices = saved.pending_notices().collect::<Vec<_>>();
        assert_eq!(notices.len(), 2);
        assert_eq!(notices[0].key, Some(known));
        assert_eq!(notices[0].switched_pane.as_deref(), Some("%17"));
        assert_eq!(
            notices[0]
                .envelope
                .as_ref()
                .unwrap()
                .header
                .recipient
                .thread,
            Some(target)
        );
        let history = saved.history.last().unwrap();
        assert_eq!(history.kind, "agent-switched");
        assert_eq!(history.previous_executor.as_ref(), Some(&original));
        let held = state_file::read::<Evidence>(&evidence).unwrap().held;
        assert_eq!(
            held.iter()
                .map(|record| record.delivery.key.unwrap())
                .collect::<Vec<_>>(),
            [uncertain, legacy]
        );
        assert!(
            held.iter()
                .all(|record| record.original == original && record.delivery.body.is_some())
        );
    }
}
