use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use super::*;
use crate::agent_message::{Address, Content, Envelope, Role as SenderRole, Sender};
use crate::model::BaseState;
use crate::state_file;

#[derive(Clone, Deserialize, Serialize)]
struct Report {
    id: Uuid,
    #[serde(default)]
    task_id: Option<u64>,
    #[serde(default)]
    recipient: Option<Uuid>,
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

pub(super) fn pending_for(
    paths: &Paths,
    server: &ServerIdentity,
    thread: Uuid,
    pane: &str,
) -> Result<bool, String> {
    let reports: Pending = state_file::read(&path(paths, server))?;
    Ok(reports
        .values()
        .any(|report| report.thread == Some(thread) || report.pane == pane))
}

pub fn stage_report(
    paths: &Paths,
    server: &ServerIdentity,
    message: &str,
    task_id: Option<u64>,
    recipient: Option<Uuid>,
) -> Result<(), String> {
    validate_message(message)?;
    let caller = require_peer(paths, server)?;
    caller.thread.ok_or(UNVERIFIED_CALLER_THREAD)?;
    let identity = caller.identity;
    if let Some(to) = recipient {
        if Some(to) == caller.thread || Session::by_thread(paths, &caller.snapshot, to).is_none() {
            return Err("choose another verified Agent thread".into());
        }
    } else {
        return Err("specify the receiving Agent with --to".into());
    }
    let submitted = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_millis() as u64;
    let report = Report {
        id: Uuid::new_v4(),
        task_id,
        recipient,
        direction: identity.direction,
        session: identity.session,
        pane: identity.pane,
        instance: caller.instance,
        thread: caller.thread,
        title: caller.title,
        message: message.to_owned(),
        submitted,
        finished: false,
    };
    state_file::update(&path(paths, server), |pending: &mut Pending| {
        pending.insert(report.id.to_string(), report);
        Ok(())
    })
}

fn ready(paths: &Paths, report: &Report, snapshot: &Snapshot, roles: &[PaneRole]) -> bool {
    let Some(sender) = roles.iter().find(|pane| {
        !pane.dead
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
                Session::verify(paths, agent).is_some_and(|session| session.thread == thread)
            })
            && agent.state_entered_at_unix_ms >= report.submitted
    })
}

fn owner_thread(
    paths: &Paths,
    report: &Report,
    snapshot: &Snapshot,
    roles: &[PaneRole],
) -> Option<Uuid> {
    if let Some(to) = report.recipient {
        return Session::by_thread(paths, snapshot, to)
            .filter(|session| !session.agent.needs_hook_review())
            .map(|s| s.thread);
    }
    let mut owners = roles.iter().filter(|pane| {
        !pane.dead
            && pane.is_expert()
            && pane.session == report.session
            && pane.direction == report.direction
    });
    let owner = owners.next().filter(|_| owners.next().is_none())?;
    let session = Session::by_pane(paths, snapshot, owner)?;
    (!session.agent.needs_hook_review()).then_some(session.thread)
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
            .filter(|report| !report.finished && ready(paths, report, snapshot, roles))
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
                owner_thread(paths, report, snapshot, roles).map(|thread| (report, thread))
            })
            .min_by_key(|(report, _)| report.submitted);
        let Some((pending, thread)) = next else {
            return Ok(());
        };
        let result = state_file::update(&path, |saved: &mut Pending| {
            if saved.values().any(|entry| entry.id == pending.id) {
                let direction = Uuid::parse_str(&pending.direction).ok();
                Envelope::new(
                    pending.id,
                    Sender {
                        role: SenderRole::Agent,
                        title: pending.title.clone(),
                        address: Address {
                            direction,
                            thread: pending.thread,
                            node: None,
                        },
                        pane: Some(pending.pane.clone()),
                    },
                    Address {
                        direction: direction.filter(|_| pending.recipient.is_none()),
                        thread: Some(thread),
                        node: None,
                    },
                    Content::DirectionReported,
                    pending.task_id.map_or_else(
                        || pending.message.clone(),
                        |id| format!("#{id} {}", pending.message),
                    ),
                    None,
                )
                .queue(paths, server, thread)?;
                saved.retain(|_, entry| entry.id != pending.id);
            }
            Ok(())
        });
        if result.is_err() {
            self.retry.insert(pending.id, Instant::now());
        }
        result
    }
}
