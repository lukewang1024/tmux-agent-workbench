use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use super::*;
use crate::agent_message::{Address, Content, Envelope, Role as SenderRole, Sender};
use crate::model::BaseState;
use crate::state_file;

#[derive(Clone, Deserialize, Serialize)]
struct Report {
    id: Uuid,
    direction: String,
    session: String,
    pane: String,
    instance: String,
    thread: Option<Uuid>,
    title: String,
    message: String,
    submitted: u64,
    finished: bool,
}

type Pending = HashMap<String, Report>;

fn path(paths: &Paths, server: &ServerIdentity) -> PathBuf {
    paths
        .state_dir
        .join("direction-reports")
        .join(format!("{}.json", server.key))
}

pub fn stage_report(paths: &Paths, server: &ServerIdentity, message: &str) -> Result<(), String> {
    validate_message(message)?;
    let caller = require_caller(paths, server)?;
    let identity = caller.identity;
    if !host_owner(&Tmux::new(server.clone()), &identity.session)?.is_empty() {
        return Err(
            "this Executor's Owner runs on another machine; record the result on the shared task"
                .into(),
        );
    }
    if identity.role == Role::DirectionOwner {
        return Err("only the direction owner can assign, and members report to the owner".into());
    }
    let submitted = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_millis() as u64;
    let report = Report {
        id: Uuid::new_v4(),
        direction: identity.direction,
        session: identity.session,
        pane: identity.pane,
        instance: caller.instance,
        thread: caller.codex_thread,
        title: caller.title,
        message: message.to_owned(),
        submitted,
        finished: false,
    };
    state_file::update(&path(paths, server), |pending: &mut Pending| {
        pending.insert(report.pane.clone(), report);
        Ok(())
    })
}

fn ready(report: &Report, snapshot: &Snapshot, roles: &[PaneRole]) -> bool {
    let Some(sender) = roles.iter().find(|pane| {
        !pane.dead
            && !pane.is_expert()
            && pane.pane == report.pane
            && pane.session == report.session
            && pane.direction == report.direction
    }) else {
        return false;
    };
    snapshot.agents.iter().any(|agent| {
        live(agent)
            && agent.instance_id == report.instance
            && agent.target.pane_id == sender.pane
            && agent.target.window_id == sender.window
            && agent.target.session_id == sender.session
            && agent.base_state == BaseState::Idle
            && report.thread.is_none_or(|thread| {
                agent
                    .hook_session_id
                    .as_deref()
                    .and_then(|id| Uuid::parse_str(id).ok())
                    == Some(thread)
            })
            && agent.state_entered_at_unix_ms >= report.submitted
    })
}

fn owner_thread<'a>(
    report: &Report,
    snapshot: &'a Snapshot,
    roles: &[PaneRole],
) -> Option<&'a str> {
    let mut owners = roles.iter().filter(|pane| {
        !pane.dead
            && pane.is_expert()
            && pane.session == report.session
            && pane.direction == report.direction
    });
    let owner = owners.next()?;
    if owners.next().is_some() {
        return None;
    }
    let agent = snapshot
        .agents
        .iter()
        .find(|agent| {
            live(agent)
                && agent.kind == AgentKind::Codex
                && agent.target.pane_id == owner.pane
                && agent.target.window_id == owner.window
                && agent.target.session_id == owner.session
                && !agent.needs_hook_review()
        })
        .filter(|agent| interactive(agent))?;
    agent
        .hook_session_id
        .as_deref()
        .filter(|thread| Uuid::parse_str(thread).is_ok())
}

#[derive(Default)]
pub(super) struct Delivery {
    checked: Option<Instant>,
    retry: HashMap<Uuid, Instant>,
}

impl Delivery {
    pub(super) fn update(
        &mut self,
        paths: &Paths,
        server: &ServerIdentity,
        snapshot: &Snapshot,
        roles: &[PaneRole],
        closed: &HashSet<String>,
    ) -> Result<(), String> {
        if self
            .checked
            .is_some_and(|at| at.elapsed() < Duration::from_secs(2))
        {
            return Ok(());
        }
        self.checked = Some(Instant::now());
        let path = path(paths, server);
        let mut pending: Pending = state_file::read(&path)?;
        self.retry.retain(|id, at| {
            at.elapsed() < Duration::from_secs(30)
                && pending.values().any(|report| report.id == *id)
        });
        // Retain drafts through transient inventory failures, but bound the
        // lifetime of records from panes that have since been closed.
        let expired: HashSet<_> = pending
            .values()
            .filter(|report| {
                snapshot
                    .observed_at_unix_ms
                    .saturating_sub(report.submitted)
                    > 7 * 24 * 60 * 60 * 1_000
            })
            .map(|report| report.id)
            .collect();
        let finished: HashSet<_> = pending
            .values()
            .filter(|report| !report.finished && ready(report, snapshot, roles))
            .map(|report| report.id)
            .collect();
        if !expired.is_empty() || !finished.is_empty() {
            pending.retain(|_, report| !expired.contains(&report.id));
            for report in pending
                .values_mut()
                .filter(|report| finished.contains(&report.id))
            {
                report.finished = true;
            }
            state_file::update(&path, |saved: &mut Pending| {
                saved.retain(|_, report| !expired.contains(&report.id));
                for report in saved
                    .values_mut()
                    .filter(|report| finished.contains(&report.id))
                {
                    report.finished = true;
                }
                Ok(())
            })?;
        }
        let next = pending
            .values()
            .filter(|report| {
                report.finished
                    && !closed.contains(&report.session)
                    && !self.retry.contains_key(&report.id)
            })
            .filter_map(|report| {
                owner_thread(report, snapshot, roles).map(|thread| (report, thread))
            })
            .min_by_key(|(report, _)| report.submitted);
        let Some((pending, thread)) = next else {
            return Ok(());
        };
        let result = state_file::update(&path, |saved: &mut Pending| {
            if saved
                .get(&pending.pane)
                .is_some_and(|report| report.id == pending.id)
            {
                let thread = Uuid::parse_str(thread).map_err(|error| error.to_string())?;
                let direction =
                    Some(Uuid::parse_str(&pending.direction).map_err(|error| error.to_string())?);
                Envelope::new(
                    pending.id,
                    Sender {
                        role: SenderRole::Executor,
                        title: pending.title.clone(),
                        address: Address {
                            direction,
                            thread: pending.thread,
                            node: None,
                        },
                        pane: Some(pending.pane.clone()),
                    },
                    Address {
                        direction,
                        thread: Some(thread),
                        node: None,
                    },
                    Content::DirectionReported,
                    pending.message.clone(),
                    None,
                )
                .queue(thread)?;
                saved.remove(&pending.pane);
            }
            Ok(())
        });
        if result.is_err() {
            self.retry.insert(pending.id, Instant::now());
        }
        result
    }
}
