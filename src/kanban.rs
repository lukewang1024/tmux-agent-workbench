//! The local Workbench task board. Task ownership is independent of a tmux
//! pane's lifetime, and task edits use optimistic revisions under a file lock.
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use clap::{Subcommand, ValueEnum};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{agent_message, direction, paths::Paths, server::ServerIdentity, state_file};

pub mod auto_close;
pub(crate) mod classification;
mod continuation;
mod popup;
mod relations;
pub(crate) mod routing;
mod settle;
mod shared;
pub(crate) mod switching;
mod topics;
pub use popup::open as open_popup;
pub use routing::Tier as DispatchTier;
pub(crate) use settle::ExecutionChecks;
pub(crate) use shared::valid_node;
pub use shared::{bridge_info, run_bridge};

fn board_path(paths: &Paths) -> PathBuf {
    paths.state_dir.join("kanban").join("tasks.json")
}

#[derive(Debug, Subcommand, Serialize, Deserialize)]
#[serde(
    tag = "command",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum Command {
    /// List visible cards. Use --state to select a Kanban column.
    List {
        #[arg(long)]
        topic: Option<String>,
        #[arg(long)]
        state: Option<Status>,
        #[arg(long)]
        before: Option<u64>,
        #[arg(long, default_value_t = 50, value_parser = clap::value_parser!(u16).range(1..=200))]
        limit: u16,
        #[arg(long)]
        unreviewed: bool,
    },
    /// Review related history before opening a new card or continuing a selected card.
    Intake {
        #[arg(long, required_unless_present = "task")]
        title: Option<String>,
        #[arg(long, required_unless_present = "preview")]
        description: Option<String>,
        #[arg(long, required_unless_present = "preview")]
        request_id: Option<Uuid>,
        #[arg(long, requires = "revision", conflicts_with = "separate")]
        task: Option<u64>,
        #[arg(long, requires = "task")]
        revision: Option<u64>,
        /// Check history and the original Executor without opening a card or session.
        #[arg(long)]
        preview: bool,
        /// Open a separate card after reviewing the historical candidates.
        #[arg(long, conflicts_with = "preview")]
        separate: bool,
        #[arg(long, requires_all = ["task", "fallback_thread"], conflicts_with = "preview")]
        fallback_pane: Option<String>,
        #[arg(long, requires = "fallback_pane")]
        fallback_thread: Option<Uuid>,
    },
    /// Search your historical cards, including completed tasks.
    Search {
        query: String,
        #[arg(long)]
        before: Option<u64>,
    },
    /// Reuse or reopen an original Executor and send only the follow-up.
    Continue {
        id: u64,
        #[arg(long)]
        revision: u64,
        #[command(flatten)]
        #[serde(flatten)]
        choice: continuation::Choice,
    },
    /// Read a card, including its history and current revision.
    Show { id: u64 },
    /// Replace labels, omitting labels clears them.
    Topics {
        id: u64,
        #[arg(long)]
        revision: u64,
        labels: Vec<String>,
    },
    /// Add a relation to another visible task, or remove it from both cards.
    Relate {
        id: u64,
        target: u64,
        #[arg(long)]
        #[serde(default)]
        remove: bool,
    },
    /// List legacy session addresses.
    Directions,
    /// List eligible Executors on a paired machine (or this machine).
    Executors {
        #[arg(long)]
        node: Option<String>,
    },
    /// Open a card with an optional Agent.
    Create {
        #[arg(long)]
        title: String,
        #[arg(long)]
        description: String,
        #[arg(long)]
        source: Option<String>,
        /// Assign the new card to a verified pane.
        #[arg(long, value_name = "PANE")]
        executor: Option<String>,
    },
    /// Send a backlog card to a legacy session address.
    Assign {
        id: u64,
        #[arg(long)]
        revision: u64,
        #[arg(long)]
        direction: Uuid,
        #[arg(long)]
        node: Option<String>,
    },
    /// Claim an unassigned card in the current verified session.
    Claim {
        id: u64,
        #[arg(long)]
        revision: u64,
    },
    /// Hand an unassigned card to a verified Agent.
    Delegate {
        id: u64,
        #[arg(long)]
        revision: u64,
        #[arg(long)]
        pane: String,
        #[arg(long)]
        node: Option<String>,
    },
    /// Continue an active card with another verified Executor.
    Reassign {
        id: u64,
        #[arg(long)]
        revision: u64,
        #[arg(long)]
        pane: String,
        #[arg(long)]
        node: Option<String>,
        #[arg(long)]
        note: String,
    },
    /// Preview or confirm a graded Executor assignment for the card's next stage.
    Route {
        id: u64,
        #[arg(long)]
        revision: u64,
        #[arg(long)]
        pane: String,
        #[arg(long)]
        node: Option<String>,
        #[arg(long, value_enum, default_value = "assign")]
        action: routing::Action,
        /// Read the recommendation and live target without making changes.
        #[arg(long)]
        preview: bool,
        /// Reuse this ID when retrying an assignment whose reply was lost.
        #[arg(long)]
        request_id: Option<Uuid>,
        /// Thread returned by preview. Required to confirm any action.
        #[arg(long, required_unless_present = "preview")]
        expected_thread: Option<Uuid>,
        #[command(flatten)]
        #[serde(flatten)]
        choice: routing::Choice,
    },
    /// Read the effective Workbench dispatch defaults and tier criteria.
    DispatchPolicy,
    /// Read dispatch and review-return counts for visible cards.
    DispatchStats,
    /// Update progress, submit evidence, or cancel an open task.
    Update {
        id: u64,
        #[arg(long)]
        revision: u64,
        #[arg(long)]
        state: Option<Status>,
        /// E2E result and deployment evidence for reversible work.
        #[arg(long)]
        verification: Option<String>,
        /// Escalate unverifiable or sensitive work to the user.
        #[arg(long)]
        #[serde(default)]
        requires_user: bool,
        #[arg(long)]
        note: Option<String>,
        /// Record routine progress without sending a message. Omit for action, decisions, or results.
        #[arg(long)]
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        routine: bool,
        /// On acceptance, ask the Executor to record lessons and end its session.
        #[arg(long)]
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        reflect: bool,
    },
    /// Record a note and immediately notify the other task participant, even if the note is repeated.
    Notify {
        id: u64,
        #[arg(long)]
        revision: u64,
        #[arg(long)]
        note: String,
    },
    /// Record the assigned Executor's reflection before ending its session.
    Retire {
        id: u64,
        #[arg(long)]
        revision: u64,
        #[arg(long)]
        note: String,
    },
    /// Retry outstanding task notifications.
    Dispatch { id: u64 },
    /// Record a batch retrospective on completed tasks.
    Retrospective {
        #[arg(long = "task", required = true)]
        tasks: Vec<u64>,
        #[arg(long)]
        summary: String,
    },
    /// Read recorded batch retrospectives.
    Retrospectives,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ValueEnum)]
#[serde(rename_all = "kebab-case")]
pub enum Status {
    Backlog,
    Todo,
    InProgress,
    Blocked,
    Review,
    Done,
    Cancelled,
    Archived,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum ActorRole {
    User,
    Observer,
    #[serde(
        alias = "owner",
        alias = "worker",
        alias = "inbox",
        alias = "retrospective"
    )]
    Agent,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Actor {
    pub role: ActorRole,
    pub direction: Option<Uuid>,
    pub thread: Option<Uuid>,
    pub title: String,
    pub node: Option<String>,
}

impl Actor {
    fn may_route(&self) -> bool {
        self.is_agent()
            || (self.role == ActorRole::User && self.node.is_none() && self.thread.is_none())
    }
    fn is_agent(&self) -> bool {
        self.role == ActorRole::Agent && self.thread.is_some()
    }
    pub(crate) fn observer() -> Self {
        Self {
            role: ActorRole::Observer,
            direction: None,
            thread: None,
            title: "Local operator".into(),
            node: None,
        }
    }

    fn message_sender(&self) -> agent_message::Sender {
        let role = match self.role {
            ActorRole::Agent => agent_message::Role::Agent,
            ActorRole::User | ActorRole::Observer => agent_message::Role::Operator,
        };
        agent_message::Sender {
            role,
            title: self.title.clone(),
            address: agent_message::Address {
                node: self.node.clone(),
                direction: self.direction,
                thread: self.thread,
            },
            pane: None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Owner {
    pub direction: Uuid,
    pub name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub session: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Executor {
    pub thread: Uuid,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direction: Option<Uuid>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Destination {
    DirectionOwner,
    WindowSubagent,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Delivery {
    to: Destination,
    queued_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    key: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    body: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sender_thread: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    envelope: Option<agent_message::Envelope>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    track_attempt: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    switched_pane: Option<String>,
}

enum NoticeKind {
    Assignment,
    Continuation,
    FollowUp,
    SwitchHandoff,
    Update(Status),
    Retirement,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Event {
    at: u64,
    actor: String,
    kind: String,
    state: Status,
    note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    actor_address: Option<agent_message::Address>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[serde(rename = "previousAssignee")]
    previous_executor: Option<Executor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    dispatch: Option<routing::Receipt>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Task {
    id: u64,
    revision: u64,
    title: String,
    description: String,
    source: Option<String>,
    state: Status,
    #[serde(rename = "routing", skip_serializing_if = "Option::is_none")]
    owner: Option<Owner>,
    #[serde(rename = "assignee")]
    executor: Option<Executor>,
    delivery: Option<Delivery>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pending_deliveries: Vec<Delivery>,
    history: Vec<Event>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    continuations: Vec<continuation::Receipt>,
}

#[derive(Debug, Serialize, Deserialize)]
struct Retrospective {
    id: u64,
    tasks: BTreeSet<u64>,
    summary: String,
    at: u64,
    actor: String,
}

#[derive(Default, Serialize, Deserialize)]
enum BoardVersion {
    #[default]
    #[serde(rename = "peer-v2")]
    Peer,
}

#[derive(Default, Serialize, Deserialize)]
struct State {
    #[serde(rename = "schema")]
    version: BoardVersion,
    tasks: BTreeMap<u64, Task>,
    #[serde(rename = "reviews")]
    retrospectives: Vec<Retrospective>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    deleted: BTreeMap<u64, Task>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    handoffs: BTreeMap<Uuid, shared::Handoff>,
}

impl State {
    fn reviews(&self) -> BTreeMap<u64, u64> {
        self.retrospectives
            .iter()
            .flat_map(|entry| entry.tasks.iter().map(|&task| (task, entry.id)))
            .collect()
    }
}

fn read_board(path: &Path, cancelled_aware: bool) -> Result<State, String> {
    let board: State = match crate::state_db::board_rows(path) {
        Ok(None) => state_file::read(path)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => State::default(),
        Err(e) => return Err(e.to_string()),
        Ok(Some((header, rows))) => {
            let mut state: State = serde_json::from_slice(&header).map_err(|e| e.to_string())?;
            let decode = |chunk: &[(u64, Vec<u8>)]| {
                chunk
                    .iter()
                    .map(|(id, body)| {
                        serde_json::from_slice::<Task>(body)
                            .map(|card| (*id, card))
                            .map_err(|e| e.to_string())
                    })
                    .collect::<Result<Vec<_>, String>>()
            };
            // Only large boards justify thread startup. Decode after releasing the DB snapshot.
            if rows.len() >= 128 && rows.iter().map(|(_, v)| v.len()).sum::<usize>() > 1024 * 1024 {
                std::thread::scope(|scope| -> Result<(), String> {
                    let workers: Vec<_> = rows
                        .chunks(rows.len().div_ceil(4))
                        .map(|chunk| scope.spawn(move || decode(chunk)))
                        .collect();
                    for worker in workers {
                        state
                            .tasks
                            .extend(worker.join().map_err(|_| "card reader stopped")??);
                    }
                    Ok(())
                })?;
            } else {
                state.tasks.extend(decode(&rows)?);
            }
            state
        }
    };
    if !cancelled_aware
        && board
            .tasks
            .values()
            .chain(board.deleted.values())
            .any(|task| {
                task.state == Status::Cancelled
                    || task
                        .history
                        .iter()
                        .any(|event| event.state == Status::Cancelled)
            })
    {
        return Err("Update Workbench to read this task board with cancelled history.".into());
    }
    Ok(board)
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn text(value: &str, max: usize, field: &str) -> Result<String, String> {
    let value = value.trim();
    if value.is_empty() || value.len() > max || value.contains('\0') {
        return Err(format!("enter {field} of up to {max} bytes"));
    }
    Ok(value.into())
}

impl Task {
    fn routing_contact(&self) -> Owner {
        self.owner.clone().unwrap_or_else(|| Owner {
            direction: self
                .executor
                .as_ref()
                .and_then(|a| a.direction)
                .unwrap_or_default(),
            node: self.executor.as_ref().and_then(|a| a.node.clone()),
            name: String::new(),
            session: String::new(),
        })
    }
    fn execution_node(&self) -> Option<&str> {
        self.executor
            .as_ref()
            .map(|executor| executor.node.as_deref().unwrap_or("local"))
            .or_else(|| {
                self.owner
                    .as_ref()
                    .map(|owner| owner.node.as_deref().unwrap_or("local"))
            })
    }

    fn assigned_to(&self, actor: &Actor) -> bool {
        actor.is_agent()
            && self
                .executor
                .as_ref()
                .is_some_and(|a| Some(a.thread) == actor.thread && a.node == actor.node)
    }
    fn visible(&self, actor: &Actor) -> bool {
        actor.is_agent()
            || (actor.role == ActorRole::Observer
                && actor.node.as_deref().is_none_or(|node| {
                    self.owner
                        .as_ref()
                        .is_some_and(|o| o.node.as_deref() == Some(node))
                        || self
                            .executor
                            .as_ref()
                            .is_some_and(|a| a.node.as_deref() == Some(node))
                }))
    }
    fn requires_user(&self) -> bool {
        let scope = format!("{} {}", self.title, self.description).to_lowercase();
        [
            "不可逆",
            "生产数据",
            "权限",
            "凭证",
            "批量删除",
            "批量清理",
            "无法自验",
            "无法验证",
            "无法自行验收",
            "批量移除",
            "批量清除",
            "生产删除",
            "密钥",
            "授权变更",
            "cannot self-verify",
            "cannot test",
            "unable to verify",
            "mass delet",
            "bulk remov",
            "production deletion",
            "rotate secret",
            "access grant",
            "用户确认",
            "irreversible",
            "production data",
            "permission",
            "credential",
            "bulk delet",
            "bulk clean",
            "cannot verify",
        ]
        .iter()
        .any(|term| scope.contains(term))
            || self.history.iter().any(|e| e.kind == "user-required")
    }
    fn verification(&self) -> Option<&str> {
        if self.state != Status::Done {
            return None;
        }
        self.history
            .iter()
            .rev()
            .take_while(|e| e.state == Status::Done)
            .find(|e| e.kind == "verified")?
            .note
            .as_deref()
    }
    fn record(&mut self, actor: &Actor, kind: &str, note: Option<String>) {
        self.history.push(Event {
            at: now(),
            actor: actor.title.clone(),
            actor_address: actor.thread.map(|_| actor.message_sender().address),
            previous_executor: None,
            kind: kind.into(),
            state: self.state,
            note,
            dispatch: None,
        });
    }

    fn latest_dispatch(&self) -> Option<&routing::Receipt> {
        self.history
            .iter()
            .rev()
            .find_map(|event| event.dispatch.as_ref())
    }

    fn latest_update(&self) -> Option<&Event> {
        self.history.iter().rev().find(|entry| {
            matches!(
                entry.kind.as_str(),
                "updated" | "progress" | "verified" | "status-corrected"
            ) && entry
                .note
                .as_ref()
                .is_some_and(|note| !note.trim().is_empty())
        })
    }

    fn notice_address(&self, to: Destination) -> Option<agent_message::Address> {
        let owner = self.owner.as_ref();
        Some(match to {
            Destination::DirectionOwner => agent_message::Address {
                node: owner?.node.clone(),
                direction: Some(owner?.direction),
                thread: None,
            },
            Destination::WindowSubagent => {
                let executor = self.executor.as_ref()?;
                agent_message::Address {
                    node: executor.node.clone(),
                    direction: executor.direction.or_else(|| owner.map(|o| o.direction)),
                    thread: Some(executor.thread),
                }
            }
        })
    }

    fn notify(&mut self, to: Destination, actor: &Actor, kind: NoticeKind) {
        let address = self
            .notice_address(to)
            .expect("notice targets a verified assignee");
        let key = Uuid::new_v4();
        let track_attempt = matches!(kind, NoticeKind::SwitchHandoff);
        let (envelope, legacy_body) = task_notice(self, kind, key, actor, address);
        if let Some(previous) = self
            .delivery
            .take()
            .filter(|notice| notice.queued_at.is_none())
        {
            self.pending_deliveries.push(previous);
        }
        self.delivery = Some(Delivery {
            to,
            queued_at: None,
            key: Some(key),
            body: Some(legacy_body),
            sender_thread: actor.thread,
            envelope: Some(envelope),
            track_attempt,
            switched_pane: None,
        });
    }

    fn pending_notices(&self) -> impl Iterator<Item = &Delivery> {
        self.pending_deliveries
            .iter()
            .chain(self.delivery.iter())
            .filter(|notice| notice.queued_at.is_none())
    }

    fn delivery_status(&self) -> Option<Value> {
        let notice = self
            .delivery
            .as_ref()
            .filter(|notice| notice.queued_at.is_none())
            .or_else(|| self.pending_deliveries.last())
            .or(self.delivery.as_ref())?;
        let mut value = json!({ "to": notice.to, "queuedAt": notice.queued_at });
        if let Some(key) = notice.key {
            value["key"] = json!(key);
        }
        Some(value)
    }

    fn mark_queued(&mut self, key: Option<Uuid>) -> bool {
        if let Some(notice) = self
            .delivery
            .as_mut()
            .filter(|notice| notice.key == key && notice.queued_at.is_none())
        {
            notice.queued_at = Some(now());
            notice.body = None;
            notice.envelope = None;
            return true;
        }
        if let Some(index) = self
            .pending_deliveries
            .iter()
            .position(|notice| notice.key == key)
        {
            self.pending_deliveries.remove(index);
            return true;
        }
        false
    }

    fn clear_executor_notices(&mut self) {
        self.pending_deliveries
            .retain(|notice| notice.to != Destination::WindowSubagent);
        if self
            .delivery
            .as_ref()
            .is_some_and(|notice| notice.to == Destination::WindowSubagent)
        {
            self.delivery = None;
        }
    }

    fn retirement_pending(&self) -> bool {
        self.history
            .iter()
            .rev()
            .find(|event| {
                matches!(
                    event.kind.as_str(),
                    "retirement-requested" | "retired" | "retirement-cancelled"
                )
            })
            .is_some_and(|event| event.kind == "retirement-requested")
    }

    fn active(&self) -> bool {
        !self.state.ended() || self.retirement_pending()
    }

    fn change_state(&mut self, actor: &Actor, next: Status) {
        self.state = next;
        if next == Status::Cancelled {
            // Supersede unsent instructions for this assignment. Any work
            // the Executor already received remains in its conversation.
            self.clear_executor_notices();
            if self.retirement_pending() {
                self.record(actor, "retirement-cancelled", None);
            }
        }
    }

    fn request_retirement(&mut self, actor: &Actor) -> Result<(), String> {
        if !actor.is_agent() || self.state != Status::Done || self.executor.is_none() {
            return Err("request reflection on an assigned completed task".into());
        }
        self.record(actor, "retirement-requested", None);
        self.clear_executor_notices();
        self.notify(Destination::WindowSubagent, actor, NoticeKind::Retirement);
        Ok(())
    }

    fn retire(&mut self, actor: &Actor, note: String) -> Result<(), String> {
        if !self.assigned_to(actor) || !self.retirement_pending() {
            return Err("only the requested Executor can record this reflection".into());
        }
        self.record(actor, "retired", Some(note));
        self.clear_executor_notices();
        Ok(())
    }

    fn update(
        &mut self,
        actor: &Actor,
        state: Option<Status>,
        note: Option<String>,
        reflect: bool,
        routine: bool,
    ) -> Result<bool, String> {
        if !actor.is_agent() || self.state.ended() {
            return Err(
                "choose an open task as a verified Agent; only the user can reopen closed work"
                    .into(),
            );
        }
        let previous = self.state;
        let next = state.unwrap_or(previous);
        if matches!(next, Status::Backlog | Status::Archived) && previous != next {
            return Err("use the user board to archive tasks".into());
        }
        if next == previous
            && (note.is_none()
                || self.history.last().is_some_and(|e| {
                    e.note == note && e.state == next && (routine || e.kind != "progress")
                }))
        {
            return Ok(false);
        }
        if matches!(next, Status::Blocked | Status::Done | Status::Cancelled)
            && note.as_deref().is_none_or(|n| n.trim().is_empty())
        {
            return Err("include a note with evidence or a reason".into());
        }
        if matches!(next, Status::Done | Status::Cancelled) && self.requires_user() {
            return Err("user confirmation required; leave this task for the user".into());
        }
        let routine = routine && previous == Status::InProgress && previous == next && !reflect;
        self.change_state(actor, next);
        self.record(
            actor,
            if next == Status::Done {
                "verified"
            } else if routine {
                "progress"
            } else {
                "updated"
            },
            note,
        );
        if reflect {
            self.request_retirement(actor)?;
        } else if !routine && self.assigned_to(actor) && self.owner.is_some() {
            // Preserve the legacy card contact for existing conversations only.
            self.notify(
                Destination::DirectionOwner,
                actor,
                NoticeKind::Update(previous),
            );
        } else if !routine && self.executor.is_some() && !self.assigned_to(actor) {
            self.notify(
                Destination::WindowSubagent,
                actor,
                NoticeKind::Update(previous),
            );
        }
        Ok(true)
    }
}

fn edit(
    path: &Path,
    id: u64,
    expected: u64,
    _executor: Option<&Executor>,
    change: impl FnOnce(&mut Task) -> Result<bool, String>,
) -> Result<Task, String> {
    state_file::update(path, |board: &mut State| {
        let task = board.tasks.get_mut(&id).ok_or("task not found")?;
        if task.revision != expected {
            return Err("task changed; run kanban show and retry with the current revision".into());
        }
        // An older installation may have left a pending notice without its own body.
        // Freeze it before another edit can replace the revision or note it refers to.
        if task
            .delivery
            .as_ref()
            .is_some_and(|notice| notice.queued_at.is_none() && notice.body.is_none())
        {
            let body = legacy_notice(task);
            let notice = task.delivery.as_mut().expect("checked pending delivery");
            notice.body = Some(body);
            notice.key.get_or_insert_with(Uuid::new_v4);
        }
        task.revision = task
            .revision
            .checked_add(1)
            .ok_or("task revision exhausted")?;
        if !change(task)? {
            task.revision = expected;
        }
        Ok(task.clone())
    })
}

pub(crate) fn lock_task(paths: &Paths, id: u64) -> Result<std::fs::File, String> {
    state_file::lock(&task_lock_path(paths, id))
}

fn task_lock_path(paths: &Paths, id: u64) -> PathBuf {
    paths
        .state_dir
        .join("kanban")
        .join(format!("task-{id}.lock"))
}

pub(crate) fn try_lock_task(paths: &Paths, id: u64) -> Result<std::fs::File, String> {
    state_file::try_lock(&task_lock_path(paths, id))
        .map_err(|_| "A change to the accepted task is in progress.".into())
}

fn lock_live_executor(
    paths: &Paths,
    server: Option<&ServerIdentity>,
    executor: Option<&Executor>,
) -> Result<Option<std::fs::File>, String> {
    let Some(executor) = executor.filter(|entry| entry.node.is_none()) else {
        return Ok(None);
    };
    let guard = direction::auto_close::lock_executor(paths, executor.thread)?;
    if server.map_or_else(
        || direction::auto_close::has_close_receipt(paths, executor.thread).unwrap_or(true),
        |server| {
            !direction::kanban_executor_available(
                paths,
                server,
                executor.direction,
                executor.thread,
            )
        },
    ) {
        return Err(
            "The Executor changed while dispatching. Refresh and choose its current pane.".into(),
        );
    }
    Ok(Some(guard))
}

pub(crate) fn on_task_connector(paths: &Paths) -> Result<bool, String> {
    shared::is_connector(paths)
}

fn dispatch(
    path: &Path,
    paths: &Paths,
    server: Option<&ServerIdentity>,
    mut task: Task,
) -> Result<Task, String> {
    let Some(to) = task
        .delivery
        .as_ref()
        .filter(|notice| notice.queued_at.is_none())
        .map(|notice| notice.to)
    else {
        return Ok(task);
    };
    let keys: Vec<_> = task
        .pending_notices()
        .filter(|notice| notice.to == to)
        .map(|notice| notice.key)
        .collect();
    for key in keys {
        task = dispatch_notice(path, paths, server, task, key)?;
        if task.pending_notices().any(|notice| notice.key == key) {
            break;
        }
    }
    Ok(task)
}

fn dispatch_notice(
    path: &Path,
    paths: &Paths,
    server: Option<&ServerIdentity>,
    task: Task,
    key: Option<Uuid>,
) -> Result<Task, String> {
    let Some(notice) = task.pending_notices().find(|notice| notice.key == key) else {
        return Ok(task);
    };
    if task
        .pending_notices()
        .take_while(|older| older.key != key)
        .any(|older| older.to == notice.to)
    {
        return Ok(task);
    }
    if shared::remote_notice(&task, notice).is_some() {
        return Ok(task);
    }
    let Some(server) = server else {
        return Ok(task);
    };
    let thread = match notice.to {
        Destination::DirectionOwner => task
            .owner
            .as_ref()
            .and_then(|owner| direction::kanban_owner_thread(paths, server, owner.direction).ok()),
        Destination::WindowSubagent => task.executor.as_ref().and_then(|executor| {
            direction::kanban_executor_available(
                paths,
                server,
                executor
                    .direction
                    .or_else(|| task.owner.as_ref().map(|o| o.direction)),
                executor.thread,
            )
            .then_some(executor.thread)
        }),
    };
    let Some(thread) = thread else {
        return Ok(task);
    };
    let follow_up_pane = notice
        .switched_pane
        .as_deref()
        .or_else(|| continuation::follow_up_pane(&task, key));
    let result = if let Some(envelope) = &notice.envelope {
        if task.notice_address(notice.to).as_ref() != Some(&envelope.header.recipient) {
            return Err("the task message no longer matches its assignee".into());
        }
        if envelope.header.sender.address.thread == Some(thread)
            && envelope.header.sender.address.node.is_none()
        {
            Ok(())
        } else if notice.track_attempt || follow_up_pane.is_some() {
            direction::queue_follow_up(paths, server, thread, follow_up_pane, envelope)
        } else {
            envelope.queue(paths, server, thread)
        }
    } else if notice.sender_thread == Some(thread) {
        Ok(())
    } else {
        direction::queue_verified(paths, server, thread, &notice_body(&task, notice), None)
    };
    if result.is_err() {
        return Ok(task);
    }
    state_file::update(path, |board: &mut State| {
        let current = board.tasks.get_mut(&task.id).ok_or("task not found")?;
        current.mark_queued(key);
        Ok(current.clone())
    })
}

fn notice_body(task: &Task, notice: &Delivery) -> String {
    notice.body.clone().unwrap_or_else(|| legacy_notice(task))
}

fn legacy_notice(task: &Task) -> String {
    if task.retirement_pending() {
        return legacy_task_text(task, RETIREMENT_TEXT, &retirement_instruction(task), "\n");
    }
    if task
        .history
        .last()
        .is_some_and(|event| event.kind == "updated")
    {
        // Older outboxes did not record which event triggered delivery.
        return legacy_task_text(
            task,
            "The task has an update.",
            &update_instruction(task.id),
            "\n\n",
        );
    }
    legacy_task_text(
        task,
        &assignment_text(task),
        &assignment_instruction(task.id),
        "\n\n",
    )
}

fn task_notice(
    task: &Task,
    kind: NoticeKind,
    key: Uuid,
    actor: &Actor,
    address: agent_message::Address,
) -> (agent_message::Envelope, String) {
    use agent_message::Content;
    let reference = agent_message::TaskRef {
        id: task.id,
        revision: task.revision,
        title: task.title.clone(),
    };
    let (content, body, instruction, separator) = match kind {
        NoticeKind::Assignment => (
            Content::TaskAssigned { task: reference },
            assignment_text(task),
            assignment_instruction(task.id),
            "\n\n",
        ),
        NoticeKind::Continuation | NoticeKind::FollowUp => (
            Content::TaskAssigned { task: reference },
            format!(
                "{}\n\n{}",
                if matches!(kind, NoticeKind::FollowUp) {
                    "Carry out this new follow-up only. Use previous task history as context and do not repeat work already completed."
                } else {
                    "Continue the existing task in its current state."
                },
                task.history
                    .last()
                    .and_then(|entry| entry.note.as_deref())
                    .unwrap_or(""),
            ),
            assignment_instruction(task.id),
            "\n\n",
        ),
        NoticeKind::Update(previous) => (
            Content::TaskUpdated { task: reference },
            task_update_text(task, previous),
            update_instruction(task.id),
            "\n\n",
        ),
        NoticeKind::SwitchHandoff => (
            Content::TaskUpdated { task: reference },
            "This active task moved to your conversation after a coding CLI switch. Use the role handoff and review the task card before continuing. Verify what remains and check with the user before repeating any action with an uncertain outcome.".into(),
            update_instruction(task.id),
            "\n\n",
        ),
        NoticeKind::Retirement => (
            Content::TaskRetirementRequested { task: reference },
            RETIREMENT_TEXT.to_owned(),
            retirement_instruction(task),
            "\n",
        ),
    };
    let legacy = legacy_task_text(task, &body, &instruction, separator);
    let instruction = if matches!(content, Content::TaskAssigned { .. }) && address.thread.is_some()
    {
        format!(
            "{instruction} For routine in-progress notes, use kanban update --routine when supported. Omit --routine for action, decisions, results, and uncertain importance."
        )
    } else {
        instruction
    };
    (
        agent_message::Envelope::new(
            key,
            actor.message_sender(),
            address,
            content,
            body,
            Some(instruction),
        ),
        legacy,
    )
}

const RETIREMENT_TEXT: &str =
    "The task was accepted. Record a reflection before ending your session.";

fn retirement_instruction(task: &Task) -> String {
    format!(
        "Record lessons and unresolved follow-up with tmux-agent-workbench kanban retire {} --revision {} --note 'Reflection'. Once it succeeds, end your session. If you already acted on this notification, do not repeat the action.",
        task.id, task.revision
    )
}

fn legacy_task_text(task: &Task, body: &str, instruction: &str, separator: &str) -> String {
    format!(
        "[Workbench Task · {} · revision {}]\n{}\n\n{body}{separator}{instruction}",
        task.id, task.revision, task.title,
    )
}

fn assignment_text(task: &Task) -> String {
    let context = task
        .history
        .last()
        .and_then(|event| event.note.as_deref())
        .unwrap_or_default();
    format!("{}\n\n{context}", task.description)
}

fn assignment_instruction(id: u64) -> String {
    format!(
        "Read this card with tmux-agent-workbench kanban show {id}. Update it with your current revision. If you already acted on this notification, do not repeat the action."
    )
}

fn task_update_text(task: &Task, previous: Status) -> String {
    let note = task
        .history
        .last()
        .and_then(|event| event.note.as_deref())
        .unwrap_or_default();
    if task.state != previous {
        let state = format!(
            "Status: {} → {}.",
            popup::label(previous),
            popup::label(task.state)
        );
        if note.is_empty() {
            state
        } else {
            format!("{state}\n\n{note}")
        }
    } else {
        note.to_owned()
    }
}

fn update_instruction(id: u64) -> String {
    format!(
        "View this card with tmux-agent-workbench kanban show {id}. Do not reply or update the card just to acknowledge this notice."
    )
}

#[derive(Deserialize)]
struct HostCommand {
    client_pid: u32,
    command: Command,
}

pub(crate) fn run_on_host(
    paths: &Paths,
    server: &ServerIdentity,
    peer: u32,
    params: Value,
) -> Result<Value, String> {
    let request: HostCommand = serde_json::from_value(params).map_err(|error| error.to_string())?;
    // Equal PIDs take the normal CLI path. The supplied PID only decides
    // execution placement. The kernel peer always determines authorization.
    if request.client_pid == peer {
        return Ok(Value::Null);
    }
    let actor = direction::kanban_peer_actor(paths, server, peer)?;
    run_command(paths, Some(server), request.command, actor)
}

pub(crate) fn recover_show_on_host(
    paths: &Paths,
    server: &ServerIdentity,
    peer: u32,
    params: Value,
) -> Result<Value, String> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct TaskRead {
        id: u64,
    }
    let TaskRead { id } = serde_json::from_value(params).map_err(|error| error.to_string())?;
    let actor = direction::recover_executor_task_reader(paths, server, peer)?;
    let address = (actor.direction, actor.thread);
    // Caller recovery still requires a verified live thread.
    let card = run_command(paths, Some(server), Command::Show { id }, actor)?;
    if let (Some(direction), Some(thread)) = address {
        eprintln!(
            "tmux-agent-workbench: task read recovered: task={id} direction={direction} thread={thread}"
        );
    }
    Ok(card)
}

/// Use the live board route (including the paired gateway) and bind its receipt
/// to the already verified local task actor.
pub(crate) fn task_member_state(
    paths: &Paths,
    server: &ServerIdentity,
    id: u64,
    actor: Actor,
) -> Result<Status, String> {
    let receipt = run_command(paths, Some(server), Command::Show { id }, actor)?;
    let card: Task = serde_json::from_value(receipt)
        .map_err(|_| "Workbench did not return a formal task receipt")?;
    if card.id != id {
        return Err("the Workbench task receipt did not match the requested task".into());
    }
    Ok(card.state)
}

pub fn run(paths: &Paths, command: Command) -> Result<Value, String> {
    let server = match ServerIdentity::discover() {
        Ok(server) => Some(server),
        Err(crate::server::ServerError::NotInTmux) => direction::detached_board_server(paths),
        Err(_) => None,
    };
    let recover = |error: String| {
        if let Command::Show { id } = &command
            && direction::can_retry_task_read(&error)
            && let Some(card) = direction::caller_rpc(
                paths,
                server.as_ref(),
                "kanban.recover-show",
                json!({ "id": id }),
            )?
        {
            return Ok(card);
        }
        Err(error)
    };
    let hosted = direction::caller_rpc(
        paths,
        server.as_ref(),
        "kanban.run",
        json!({ "client_pid": std::process::id(), "command": &command }),
    );
    match hosted {
        Ok(Some(result)) if !result.is_null() => {
            if !matches!(command, Command::Show { .. })
                || result.get("relatedTasks").is_some()
                || !relations::relation_path(&board_path(paths)).is_file()
                || shared::is_connector(paths)?
            {
                return Ok(result);
            }
            // A daemon kept alive during a rolling upgrade may read a card
            // without its relations. Read it with the updated local CLI.
        }
        Err(error)
            if matches!(command, Command::Relate { .. })
                && error.starts_with("unknown variant `relate`,") =>
        {
            // This reply occurs before execution on a legacy daemon. The
            // established caller lookup still verifies the Agent identity.
        }
        Err(error) => return recover(error),
        _ => {}
    }
    let actor = match direction::kanban_actor(paths, server.as_ref()) {
        Ok(actor) => actor,
        Err(error) => return recover(error),
    };
    run_command(paths, server.as_ref(), command, actor)
}

fn run_command(
    paths: &Paths,
    server: Option<&ServerIdentity>,
    command: Command,
    actor: Actor,
) -> Result<Value, String> {
    let command = match command {
        Command::Intake {
            task: Some(id),
            revision: Some(revision),
            preview,
            request_id,
            description,
            fallback_pane,
            fallback_thread,
            ..
        } => Command::Continue {
            id,
            revision,
            choice: continuation::Choice {
                preview,
                request_id,
                note: description,
                fallback_pane,
                fallback_thread,
            },
        },
        command => command,
    };
    let intake = matches!(&command, Command::Intake { .. });
    let run = |command| {
        if shared::routes_command(paths, &command)? {
            return shared::proxy(paths, shared::Request::command(actor.clone(), command));
        }
        run_as(
            paths,
            command,
            actor.clone(),
            server,
            shared::Inputs::default(),
        )
    };
    let mut result = run(command)?;
    if intake
        && let Some(candidate) = result["preferred"].as_object()
        && let (Some(id), Some(revision)) = (
            candidate.get("id").and_then(Value::as_u64),
            candidate.get("revision").and_then(Value::as_u64),
        )
    {
        result["original"] = match run(Command::Continue {
            id,
            revision,
            choice: continuation::Choice {
                preview: true,
                request_id: None,
                note: None,
                fallback_pane: None,
                fallback_thread: None,
            },
        }) {
            Ok(plan) => plan["target"].clone(),
            Err(reason) => json!({"status": "waiting", "reason": reason}),
        };
    }
    Ok(result)
}

pub fn read_operator(
    paths: &Paths,
    id: Option<u64>,
    state: Option<Status>,
    before: Option<u64>,
    node: Option<String>,
) -> Result<Value, String> {
    read_operator_compatible(paths, id, state, before, node, true)
}

pub fn read_operator_compatible(
    paths: &Paths,
    id: Option<u64>,
    state: Option<Status>,
    before: Option<u64>,
    node: Option<String>,
    cancelled_aware: bool,
) -> Result<Value, String> {
    if node
        .as_deref()
        .is_some_and(|node| !shared::valid_node(node))
    {
        return Err("invalid task machine".into());
    }
    let server = id.and_then(|_| ServerIdentity::discover().ok());
    let command = match id {
        Some(id) => Command::Show { id },
        None => Command::List {
            topic: None,
            state,
            before,
            limit: 60,
            unreviewed: false,
        },
    };
    let mut result = run_as(
        paths,
        command,
        Actor::observer(),
        server.as_ref(),
        shared::Inputs {
            node,
            legacy_task_reader: !cancelled_aware,
            ..Default::default()
        },
    )?;
    if id.is_some() && result.get("relatedTasks").is_none() {
        result["relatedTasks"] = json!([]);
    }
    Ok(result)
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, ValueEnum)]
#[serde(rename_all = "kebab-case")]
pub enum TaskSort {
    NumberAsc,
    #[default]
    NumberDesc,
    Priority,
}

impl Status {
    fn ended(self) -> bool {
        matches!(self, Self::Done | Self::Cancelled | Self::Archived)
    }

    fn task_priority(self) -> u8 {
        match self {
            Self::Blocked => 0,
            Self::Review => 1,
            Self::Done => 2,
            Self::InProgress => 3,
            Self::Todo => 4,
            Self::Backlog => 5,
            Self::Cancelled => 6,
            Self::Archived => 7,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct TaskSummary {
    pub(crate) id: u64,
    revision: u64,
    pub(crate) title: String,
    pub(crate) state: Status,
    pub(crate) pinned: bool,
    node: Option<String>,
}

fn pins_path(paths: &Paths) -> PathBuf {
    paths.state_dir.join("kanban").join("pins.json")
}

#[derive(Serialize, Deserialize)]
#[serde(untagged)]
enum TaskPins {
    Legacy(BTreeSet<u64>),
    Ordered { order: Vec<u64> },
}

impl Default for TaskPins {
    fn default() -> Self {
        Self::Legacy(BTreeSet::new())
    }
}

impl TaskPins {
    fn contains(&self, id: u64) -> bool {
        match self {
            Self::Legacy(pins) => pins.contains(&id),
            Self::Ordered { order } => order.contains(&id),
        }
    }

    fn set(&mut self, id: u64, pinned: bool) {
        match self {
            Self::Legacy(pins) if pinned => {
                pins.insert(id);
            }
            Self::Legacy(pins) => {
                pins.remove(&id);
            }
            Self::Ordered { order } if pinned => {
                if !order.contains(&id) {
                    order.push(id);
                }
            }
            Self::Ordered { order } => order.retain(|&pin| pin != id),
        }
    }
}

fn task_sort_path(paths: &Paths) -> PathBuf {
    paths.state_dir.join("kanban").join("sort.json")
}

pub fn set_task_sort(paths: &Paths, sort: TaskSort) -> Result<(), String> {
    state_file::update(&task_sort_path(paths), |saved: &mut TaskSort| {
        *saved = sort;
        Ok(())
    })
}

pub fn direction_assignments(paths: &Paths) -> Result<Value, String> {
    let board = read_board(&board_path(paths), true)?;
    let transfers = shared::read_executor_transfers(paths)?;
    let mut assignments = BTreeMap::new();
    for task in board.tasks.values().rev() {
        let owner = task.routing_contact();
        let Some(executor) = task.executor.as_ref() else {
            continue;
        };
        let executor_node = executor.node.as_deref().unwrap_or("local");
        let key = (executor_node, executor.thread);
        let active = task.active();
        if assignments
            .get(&key)
            .is_some_and(|(previous_active, _)| *previous_active || !active)
        {
            continue;
        }
        let terminated_at = task
            .history
            .iter()
            .rev()
            .find(|event| event.kind == "retired")
            .map(|event| event.at);
        assignments.insert(
            key,
            (
                active,
                json!({
                    "ownerNode": owner.node.as_deref().unwrap_or("local"),
                    "ownerDirection": owner.direction,
                    "task": task.id,
                    "revision": task.revision,
                    "executorNode": executor_node,
                    "executorThread": executor.thread,
                    "executorTitle": executor.title,
                    "executorDirection": executor.direction.unwrap_or(owner.direction),
                    "terminatedAt": terminated_at,
                    "active": active,
                }),
            ),
        );
    }

    for ((node, thread), placement) in shared::executor_placements(&board, &transfers) {
        let transfer = &placement.transfer;
        let assignment = assignments.entry((node, thread)).or_default();
        if assignment.0 {
            continue;
        }
        let history = &assignment.1;
        let same_direction = history["executorDirection"] == json!(transfer.executor_direction);
        assignment.1 = json!({
            "ownerNode": transfer.destination_node.as_deref().unwrap_or("local"),
            "ownerDirection": transfer.destination_direction,
            "task": null,
            "revision": placement.placement_revision,
            "executorNode": node,
            "executorThread": thread,
            "executorTitle": same_direction.then(|| &history["executorTitle"]),
            "executorDirection": transfer.executor_direction,
            "terminatedAt": same_direction.then(|| &history["terminatedAt"]),
            "active": false,
        });
    }
    Ok(json!(
        assignments
            .into_values()
            .map(|(_, assignment)| assignment)
            .collect::<Vec<_>>()
    ))
}

pub fn task_summaries(paths: &Paths) -> Result<(TaskSort, Vec<TaskSummary>), String> {
    task_summaries_compatible(paths, true)
}

pub fn task_summaries_compatible(
    paths: &Paths,
    cancelled_aware: bool,
) -> Result<(TaskSort, Vec<TaskSummary>), String> {
    let board = read_board(&board_path(paths), cancelled_aware)?;
    let pins = state_file::read::<TaskPins>(&pins_path(paths))?;
    let sort = state_file::read::<TaskSort>(&task_sort_path(paths))?;
    let ranks: BTreeMap<_, _> = match &pins {
        TaskPins::Legacy(_) => BTreeMap::new(),
        TaskPins::Ordered { order } => order.iter().copied().zip(0..).collect(),
    };
    let mut tasks: Vec<_> = board
        .tasks
        .into_values()
        .map(|task| {
            let node = task.execution_node().map(str::to_owned);
            TaskSummary {
                id: task.id,
                revision: task.revision,
                title: task.title,
                state: task.state,
                pinned: pins.contains(task.id),
                node,
            }
        })
        .collect();
    tasks.sort_by_key(|task| {
        (
            !task.pinned,
            ranks.get(&task.id).copied().unwrap_or(usize::MAX),
            task_sort_key(sort, task.id, task.state),
        )
    });
    Ok((sort, tasks))
}

fn task_sort_key(sort: TaskSort, id: u64, state: Status) -> (u8, u64) {
    match sort {
        TaskSort::NumberAsc => (0, id),
        TaskSort::NumberDesc => (0, u64::MAX - id),
        TaskSort::Priority => (state.task_priority(), u64::MAX - id),
    }
}

pub fn set_task_pin(paths: &Paths, id: u64, pinned: bool) -> Result<(), String> {
    let board = read_board(&board_path(paths), true)?;
    if !board.tasks.contains_key(&id) {
        return Err("task not found".into());
    }
    state_file::update(&pins_path(paths), |pins: &mut TaskPins| {
        pins.set(id, pinned);
        Ok(())
    })
}

pub fn move_task_pin(paths: &Paths, source: u64, target: u64, before: bool) -> Result<(), String> {
    let board = read_board(&board_path(paths), true)?;
    let sort = state_file::read::<TaskSort>(&task_sort_path(paths))?;
    state_file::update(&pins_path(paths), |pins: &mut TaskPins| {
        if source == target
            || ![source, target]
                .into_iter()
                .all(|id| pins.contains(id) && board.tasks.contains_key(&id))
        {
            return Err("pinned tasks changed".into());
        }
        let mut order = match pins {
            TaskPins::Legacy(ids) => {
                let mut order: Vec<_> = ids.iter().copied().collect();
                order.sort_by_key(|id| {
                    board
                        .tasks
                        .get(id)
                        .map(|task| task_sort_key(sort, *id, task.state))
                });
                order
            }
            TaskPins::Ordered { order } => std::mem::take(order),
        };
        order.retain(|&id| id != source);
        let index = order
            .iter()
            .position(|&id| id == target)
            .ok_or("pinned tasks changed")?;
        order.insert(index + usize::from(!before), source);
        *pins = TaskPins::Ordered { order };
        Ok(())
    })
}

pub(crate) fn require_confirmation_task(paths: &Paths, id: u64) -> Result<(), String> {
    read_board(&board_path(paths), true)?
        .tasks
        .contains_key(&id)
        .then_some(())
        .ok_or_else(|| "task not found".into())
}

pub(crate) fn require_confirmation_requester(
    paths: &Paths,
    server: &ServerIdentity,
    id: u64,
    thread: &str,
) -> Result<bool, String> {
    let actor = direction::kanban_actor(paths, Some(server))?;
    let thread = Uuid::parse_str(thread).ok();
    if actor.thread.is_none() || actor.thread != thread {
        return Err("link confirmations to open tasks as a verified Agent".into());
    }
    if shared::is_connector(paths)? {
        shared::proxy(paths, shared::Request::confirmation(actor, id))?;
        return Ok(true);
    }
    authorize_confirmation(paths, id, &actor).map(|()| false)
}

fn authorize_confirmation(paths: &Paths, id: u64, actor: &Actor) -> Result<(), String> {
    let board = read_board(&board_path(paths), true)?;
    if board
        .tasks
        .get(&id)
        .is_some_and(|task| !task.state.ended() && actor.is_agent())
    {
        return Ok(());
    }
    Err("link confirmations to open tasks as a verified Agent".into())
}

fn card_preview(text: &str) -> String {
    const MAX_CHARACTERS: usize = 400;
    let text = text.trim();
    let Some((end, _)) = text.char_indices().nth(MAX_CHARACTERS) else {
        return text.to_owned();
    };
    format!("{}…", text[..end].trim_end())
}

pub fn create_operator_task(
    paths: &Paths,
    title: &str,
    description: &str,
    request_id: Uuid,
) -> Result<Value, String> {
    let task = create_task(
        &board_path(paths),
        &Actor::observer(),
        title,
        description,
        Some(format!("workbench-web:{request_id}")),
        None,
    )?;
    Ok(json!({ "id": task.id, "title": task.title }))
}

pub fn delete_operator_task(paths: &Paths, id: u64) -> Result<(), String> {
    let path = board_path(paths);
    let _lock = state_file::lock(
        &paths
            .state_dir
            .join("kanban")
            .join(format!("task-{id}.lock")),
    )?;
    state_file::update(&path, |board: &mut State| {
        if board.deleted.contains_key(&id) {
            return Ok(());
        }
        let mut task = board.tasks.remove(&id).ok_or("task not found")?;
        task.record(&Actor::observer(), "deleted", None);
        board.deleted.insert(id, task);
        Ok(())
    })
}

fn create_task(
    path: &Path,
    actor: &Actor,
    title: &str,
    description: &str,
    source: Option<String>,
    assignment: Option<(Owner, Option<Executor>)>,
) -> Result<Task, String> {
    let review_history = source.is_none();
    create_task_checked(
        path,
        actor,
        title,
        description,
        source,
        assignment,
        review_history,
    )
}

fn create_task_checked(
    path: &Path,
    actor: &Actor,
    title: &str,
    description: &str,
    source: Option<String>,
    assignment: Option<(Owner, Option<Executor>)>,
    review_history: bool,
) -> Result<Task, String> {
    let title = text(title, 240, "a title")?;
    if title.chars().any(char::is_control) {
        return Err("use a single-line title".into());
    }
    let description = text(description, 6000, "a description")?;
    let source = source
        .map(|source| text(&source, 1024, "a source key"))
        .transpose()?
        .map(|source| match &assignment {
            Some((owner, _)) => format!(
                "owner/{}/{}/{source}",
                owner.node.as_deref().unwrap_or("local"),
                owner.direction
            ),
            None => source,
        });
    state_file::update(path, |board: &mut State| {
        if let Some(prior) = source.as_ref().and_then(|key| {
            board
                .tasks
                .values()
                .find(|task| task.source.as_ref() == Some(key))
        }) {
            if assignment.is_some() && !actor.is_agent() {
                return Err("this source key is unavailable".into());
            }
            if prior.title == title && prior.description == description {
                return Ok(prior.clone());
            }
            return Err(format!("source key already belongs to task {}", prior.id));
        }
        if let Some(prior) = source.as_ref().and_then(|key| {
            board
                .deleted
                .values()
                .find(|task| task.source.as_ref() == Some(key))
        }) {
            if assignment.is_some() && !actor.is_agent() {
                return Err("this source key is unavailable".into());
            }
            return Err(format!("source key already belongs to task {}", prior.id));
        }
        if review_history
            && actor.role == ActorRole::Agent
            && let Some(prior) = board.tasks.values().rev().find(|task| {
                actor.is_agent()
                    && continuation::normalized_title(&task.title)
                        == continuation::normalized_title(&title)
            })
        {
            return Err(format!(
                "Task {} already has this title. Start with kanban intake to review and continue it or choose a separate card.",
                prior.id,
            ));
        }
        let id = board
            .tasks
            .keys()
            .next_back()
            .max(board.deleted.keys().next_back())
            .copied()
            .unwrap_or_default()
            .checked_add(1)
            .ok_or("task numbers exhausted")?;
        let mut task = Task {
            id,
            revision: 1,
            title,
            description,
            source,
            state: if assignment.is_some() {
                Status::Todo
            } else {
                Status::Backlog
            },
            owner: None,
            executor: None,
            delivery: None,
            pending_deliveries: Vec::new(),
            history: Vec::new(),
            continuations: Vec::new(),
        };
        task.record(actor, "created", None);
        if let Some((owner, executor)) = assignment {
            if executor.is_none() {
                task.owner = Some(owner);
            }
            if let Some(executor) = executor {
                task.record(actor, "delegated", Some(executor.title.clone()));
                task.executor = Some(executor);
                task.notify(Destination::WindowSubagent, actor, NoticeKind::Assignment);
            }
        }
        board.tasks.insert(id, task.clone());
        Ok(task)
    })
}

fn run_as(
    paths: &Paths,
    command: Command,
    actor: Actor,
    server: Option<&ServerIdentity>,
    inputs: shared::Inputs,
) -> Result<Value, String> {
    let tmux = || server.ok_or_else(|| "select a Workbench tmux server".to_owned());
    let path = board_path(paths);
    let lock = |id: u64| lock_task(paths, id);
    let load = || read_board(&path, !inputs.legacy_task_reader);
    let as_json = |task: Task| -> Result<Value, String> {
        let delivery = task.delivery_status();
        let tags = topics::read(&path)?.remove(&task.id).unwrap_or_default();
        let evidence = json!(task.verification());
        let mut value = serde_json::to_value(task).map_err(|error| error.to_string())?;
        value["delivery"] = json!(delivery);
        value.as_object_mut().unwrap().remove("routing");
        value["topic"] = json!(tags);
        value["verification"] = evidence;
        value
            .as_object_mut()
            .expect("serialized task object")
            .remove("pendingDeliveries");
        value["retrospective"] = Value::Null;
        Ok(value)
    };
    let handoff_note = match &command {
        Command::Reassign { note, .. } => Some(text(note, 6000, "a handoff note")?),
        _ => None,
    };
    match command {
        Command::Claim { id, revision } => {
            let _lock = lock(id)?;
            let thread = actor
                .thread
                .filter(|_| actor.is_agent())
                .ok_or("verified Agent required")?;
            let agent = Executor {
                thread,
                title: actor.title.clone(),
                direction: actor.direction,
                node: actor.node.clone(),
            };
            let _activity = lock_live_executor(paths, server, Some(&agent))?;
            as_json(edit(&path, id, revision, Some(&agent), |task| {
                if task.state.ended() || task.executor.is_some() {
                    return Err("choose an unassigned open task".into());
                }
                task.executor = Some(agent.clone());
                task.change_state(&actor, Status::InProgress);
                task.record(&actor, "claimed", None);
                Ok(true)
            })?)
        }
        Command::Topics {
            id,
            revision,
            labels,
        } => {
            if !actor.is_agent() {
                return Err("verified Agent required".into());
            }
            let _lock = lock(id)?;
            topics::set(&path, id, revision, &actor, labels).and_then(as_json)
        }
        Command::DispatchPolicy => Ok(json!(routing::Policy::load(paths)?)),
        Command::DispatchStats => Ok(routing::stats(&load()?, &actor)),
        Command::Intake {
            title: Some(title),
            description,
            request_id,
            task: None,
            revision: None,
            preview,
            separate,
            fallback_pane: None,
            fallback_thread: None,
        } => continuation::intake(
            paths,
            server,
            &actor,
            inputs.owner,
            continuation::Intake {
                title,
                description,
                request_id,
                preview,
                separate,
            },
        ),
        Command::Intake { .. } => Err(
            "Choose a task and revision from the Agent CLI, or enter a title for intake.".into(),
        ),
        Command::Search { query, before } => continuation::search(&load()?, &actor, &query, before),
        Command::Continue {
            id,
            revision,
            choice,
        } => continuation::run(
            paths,
            server,
            &actor,
            id,
            revision,
            choice,
            inputs.continuation,
            inputs.executor_defaults.as_ref(),
        ),
        Command::Route {
            id,
            revision,
            pane,
            node,
            action,
            preview,
            request_id,
            expected_thread,
            choice,
        } => {
            if !preview && expected_thread.is_none() {
                return Err(
                    "preview the dispatch and confirm with the returned expected thread".into(),
                );
            }
            let _lock = if preview { None } else { Some(lock(id)?) };
            let board = load()?;
            let task = board
                .tasks
                .get(&id)
                .filter(|_| actor.may_route())
                .ok_or("verified Agent required for routing")?;
            let target_node = shared::target_node(node.as_deref(), &actor)?;
            if !preview
                && let Some(receipt) = task
                    .history
                    .iter()
                    .filter_map(|event| event.dispatch.as_ref())
                    .find(|receipt| Some(receipt.request_id) == request_id)
            {
                if receipt.from_revision == revision
                    && receipt.action == action
                    && receipt.node == target_node.unwrap_or("local")
                    && choice.matches_recorded(&receipt.plan)?
                    && receipt.pane == pane
                    && expected_thread.is_none_or(|thread| receipt.thread == thread)
                {
                    return as_json(task.clone());
                }
                return Err("this dispatch request ID already belongs to another decision".into());
            }
            if task.revision != revision {
                return Err(
                    "task changed; run kanban show and retry with the current revision".into(),
                );
            }
            if task.state.ended() {
                return Err("choose an unfinished task".into());
            }
            let settings =
                shared::executor_defaults(paths, &actor, inputs.executor_defaults.as_ref())?;
            if !preview
                && (choice.expected_defaults_revision.is_some() || settings.defaults.is_some())
                && choice.expected_defaults_revision != Some(settings.revision)
            {
                return Err("The direction's Executor defaults changed or were not previewed. Preview the dispatch again and confirm its settings revision.".into());
            }
            let direction = actor
                .direction
                .or_else(|| task.owner.as_ref().map(|o| o.direction))
                .unwrap_or_default();
            let target = match inputs.dispatch {
                Some(target) => target,
                None if target_node.is_none() => {
                    routing::Target::inspect(paths, tmux()?, None, &pane)?
                }
                None => {
                    return Err("the target node has not verified its dispatch capabilities".into());
                }
            };
            let plan = if let Some(resolved) = &target.resolved {
                if resolved.defaults_revision != settings.revision
                    || !choice.matches_plan_request(resolved)?
                {
                    return Err("The execution node resolved a different dispatch. Refresh the direction settings and preview again.".into());
                }
                resolved.clone()
            } else {
                if target_node.is_some()
                    && (settings.defaults.is_some() || choice.scene_requested())
                {
                    return Err("Update the execution node before using the direction or scene for a graded assignment.".into());
                }
                choice.plan(
                    &routing::Policy::load(paths)?,
                    if target_node.is_none() {
                        direction::cli_defaults::executor_cli(
                            paths,
                            choice.explicit_cli_requested(),
                        )?
                    } else {
                        None
                    },
                    &settings,
                    direction,
                    target.role,
                )?
            };
            if !preview
                && (plan.require_account || choice.expected_selection.is_some())
                && choice.expected_selection.as_deref() != Some(plan.selection_key()?.as_str())
            {
                return Err("The execution profile changed or was not previewed. Preview the dispatch again and confirm its selection key.".into());
            }
            let mut executor = target.executor.clone();
            executor.node = target_node.map(str::to_owned);
            if expected_thread.is_some_and(|thread| executor.thread != thread) {
                return Err("the selected pane contains a different Executor thread".into());
            }
            let same = task
                .executor
                .as_ref()
                .is_some_and(|old| old.node == executor.node && old.thread == executor.thread);
            match (action, task.executor.as_ref(), same) {
                (routing::Action::Assign, None, _) | (routing::Action::Resume, Some(_), true) => {}
                (routing::Action::Reassign, Some(old), false) => {
                    if task.pending_notices().any(|notice| notice.to == Destination::WindowSubagent)
                        || shared::has_pending_executor_handoff(paths, &board, id, old.thread)?
                    {
                        return Err("the current Executor still has an undelivered Workbench notice; finish delivery before reassignment".into());
                    }
                    if old.node.is_some() {
                        return Err("reassignment requires the current Owner and Executor on the board node to verify all pending confirmations and queued work".into());
                    }
                    let server = tmux()?;
                    if crate::confirmations::Board::new(paths, server).has_open_task_confirmation(id)? {
                        return Err("resolve or skip this task's pending confirmations and finish their delivery before changing its Executor".into());
                    }
                    direction::verify_dispatch_release(paths, server, old.thread)?;
                }
                _ => return Err("choose Assign for a new card, Resume for the current Executor, or Reassign for a different Executor".into()),
            }
            if preview {
                return target.preview(&plan, action);
            }
            let receipt = routing::Receipt {
                actual: target.verify(&plan)?,
                plan,
                action,
                node: target_node.unwrap_or("local").into(),
                thread: executor.thread,
                pane,
                request_id: request_id.unwrap_or_else(Uuid::new_v4),
                from_revision: revision,
                previous_tier: task.latest_dispatch().map(|receipt| receipt.plan.tier),
                previous_executor: (action == routing::Action::Reassign)
                    .then(|| task.executor.clone())
                    .flatten(),
            };
            let activity = lock_live_executor(paths, server, Some(&executor))?;
            let task = edit(&path, id, revision, Some(&executor), |task| {
                if action != routing::Action::Resume {
                    if task.state == Status::Backlog {
                        task.state = Status::Todo;
                    }
                    task.executor = Some(executor.clone());
                    task.notify(Destination::WindowSubagent, &actor, NoticeKind::Assignment);
                }
                task.record(&actor, "dispatch-routed", None);
                task.history
                    .last_mut()
                    .expect("just recorded dispatch")
                    .dispatch = Some(receipt);
                Ok(true)
            })?;
            drop(activity);
            if action == routing::Action::Resume {
                return as_json(task);
            }
            as_json(dispatch(&path, paths, server, task)?)
        }
        Command::List {
            topic,
            state,
            before,
            limit,
            unreviewed,
        } => {
            let board = load()?;
            let reviewed = board.reviews();
            let tags = topics::read(&path)?;
            let mut tasks: Vec<_> = board
                .tasks
                .into_values()
                .rev()
                .filter(|task| {
                    task.visible(&actor)
                        && topic.as_ref().is_none_or(|label| {
                            tags.get(&task.id).is_some_and(|set| set.contains(label))
                        })
                        && before.is_none_or(|id| task.id < id)
                        && state.is_none_or(|phase| task.state == phase)
                        && inputs.node.as_deref().is_none_or(|node| {
                            task.execution_node().is_none_or(|actual| actual == node)
                        })
                        && (!unreviewed
                            || (task.state == Status::Done && !reviewed.contains_key(&task.id)))
                })
                .take(usize::from(limit) + 1)
                .collect();
            let more = tasks.len() > usize::from(limit);
            tasks.truncate(usize::from(limit));
            let next = more.then(|| tasks.last().expect("page is not empty").id);
            let tasks: Vec<_> = tasks
                .into_iter()
                .map(|task| {
                    let update = task.latest_update().and_then(|entry| {
                        let note = entry.note.as_deref()?;
                        Some(json!({ "at": entry.at, "state": entry.state, "text": card_preview(note) }))
                    });
                    json!({
                        "id": task.id, "revision": task.revision, "title": task.title, "state": task.state,
                        "assignee":task.executor,"verification":task.verification(),"topic":tags.get(&task.id).cloned().unwrap_or_default(),"delivery": task.delivery_status(), "node": task.execution_node(),
                        "retrospective": reviewed.get(&task.id), "latestUpdate": update,
                        "executionPause": settle::execution_pause(&task),
                        "preview": update.is_none().then(|| card_preview(&task.description)),
                    })
                })
                .collect();
            Ok(json!({ "tasks": tasks, "next": next }))
        }
        Command::Relate { id, target, remove } => {
            relations::change(&path, Some(&actor), id, target, !remove)
        }
        Command::Show { id } => {
            let board_guard = state_file::lock(&path.with_extension("lock"))?;
            let board = load()?;
            let reviewed = board.reviews();
            let task = board
                .tasks
                .get(&id)
                .filter(|task| task.visible(&actor))
                .ok_or("task not found")?;
            let mut value = as_json(task.clone())?;
            let related = relations::read(&path, &board, &actor, id)?;
            drop(board_guard);
            if !related.is_empty() {
                value["relatedTasks"] = json!(related);
            }
            value["retrospective"] = json!(reviewed.get(&id));
            if let Some(server) = server {
                let confirmations = crate::confirmations::Board::new(paths, server);
                let items = match (actor.role, actor.thread) {
                    (ActorRole::Observer, _) if actor.node.is_none() => {
                        confirmations.for_task(id, None)?
                    }
                    (ActorRole::Agent, _) => confirmations.for_task(id, None)?,
                    (_, Some(thread)) => confirmations.for_task(id, Some(&thread.to_string()))?,
                    _ => Vec::new(),
                };
                if !items.is_empty() {
                    value["confirmations"] =
                        serde_json::to_value(items).map_err(|error| error.to_string())?;
                }
            }
            Ok(value)
        }
        Command::Directions => {
            Ok(json!({ "directions": direction::ready_kanban_directions(paths, tmux()?)? }))
        }
        Command::Executors { .. } => {
            Ok(json!({ "executors": direction::kanban_executors(paths, tmux()?)? }))
        }
        Command::Create {
            title,
            description,
            source,
            executor,
        } => {
            if !actor.is_agent() {
                return Err("verified Agent required".into());
            }
            let assignment = if let Some(pane) = executor {
                let agent = if actor.node.is_none() {
                    direction::verified_kanban_executor(paths, tmux()?, None, &pane)?
                } else {
                    inputs
                        .executor
                        .filter(|e| e.node == actor.node)
                        .ok_or("unverified Agent")?
                };
                let legacy = Owner {
                    direction: agent.direction.unwrap_or_default(),
                    name: agent.title.clone(),
                    node: agent.node.clone(),
                    session: String::new(),
                };
                Some((legacy, Some(agent)))
            } else {
                None
            };
            let activity = lock_live_executor(
                paths,
                server,
                assignment
                    .as_ref()
                    .and_then(|(_, executor)| executor.as_ref()),
            )?;
            let task = create_task(&path, &actor, &title, &description, source, assignment)?;
            drop(activity);
            if task
                .delivery
                .as_ref()
                .is_some_and(|notice| notice.queued_at.is_none())
                && actor.is_agent()
            {
                let _lock = lock(task.id)?;
                let task = load()?.tasks.remove(&task.id).ok_or("task not found")?;
                return as_json(dispatch(&path, paths, server, task)?);
            }
            as_json(task)
        }
        Command::Assign {
            id,
            revision,
            direction,
            node,
        } => {
            if !actor.is_agent() {
                return Err("verified Agent required to assign tasks".into());
            }
            let _lock = lock(id)?;
            let target_node = shared::target_node(node.as_deref(), &actor)?;
            let mut owner = if let Some(owner) = inputs.owner {
                if owner.node.as_deref() != target_node || owner.direction != direction {
                    return Err("the selected direction does not match the task assignment".into());
                }
                owner
            } else {
                if target_node.is_some() {
                    return Err("the target machine has not verified its Owner".into());
                }
                direction::kanban_owner_thread(paths, tmux()?, direction)?;
                shared::local_owner(tmux()?, direction)?
            };
            owner.session.clear();
            let task = edit(&path, id, revision, None, |task| {
                if task.state != Status::Backlog {
                    return Err("choose a backlog task".into());
                }
                task.state = Status::Todo;
                task.record(&actor, "assigned", Some(owner.name.clone()));
                task.owner = Some(owner);
                task.notify(Destination::DirectionOwner, &actor, NoticeKind::Assignment);
                Ok(true)
            })?;
            as_json(dispatch(&path, paths, server, task)?)
        }
        Command::Delegate {
            id,
            revision,
            pane,
            node,
        }
        | Command::Reassign {
            id,
            revision,
            pane,
            node,
            note: _,
        } => {
            let _lock = lock(id)?;
            let task = load()?
                .tasks
                .remove(&id)
                .filter(|_| actor.is_agent())
                .ok_or("verified Agent required to delegate")?;
            if handoff_note.is_none() && task.executor.is_some() {
                return Err(
                    "use kanban route --action reassign or kanban reassign to change this task's current Executor"
                        .into(),
                );
            }
            let target_node = shared::target_node(node.as_deref(), &actor)?;
            let executor = if let Some(executor) = inputs.executor {
                if executor.node.as_deref() != target_node {
                    return Err("the selected Executor does not match the task assignment".into());
                }
                executor
            } else {
                if target_node.is_some() {
                    return Err("the target machine has not verified its Executor".into());
                }
                direction::verified_kanban_executor(paths, tmux()?, None, &pane)?
            };
            if handoff_note.is_some() {
                let previous = task
                    .executor
                    .as_ref()
                    .ok_or("assign an Executor before continuing the task")?;
                if previous.thread == executor.thread && previous.node == executor.node {
                    return Err("choose a different Executor to continue the task".into());
                }
                if task
                    .pending_notices()
                    .any(|entry| entry.to == Destination::WindowSubagent)
                {
                    return Err("deliver the old Executor's pending notices before continuing on a different session".into());
                }
                if let Some(server) = server {
                    if crate::confirmations::Board::new(paths, server)
                        .has_open_task_confirmation(id)?
                    {
                        return Err("resolve or skip the task's pending confirmations before changing its Executor".into());
                    }
                }
                if previous.node.is_some() && !inputs.previous_executor_checked {
                    return Err("check the old Executor's paired node for pending confirmations before continuing".into());
                }
            }
            let activity = lock_live_executor(paths, server, Some(&executor))?;
            let task = edit(&path, id, revision, Some(&executor), |task| {
                if task.state.ended() {
                    return Err("this task has ended".into());
                }
                let kind = if let Some(note) = handoff_note {
                    let previous = task.executor.clone().expect("checked previous Executor");
                    task.record(
                        &actor,
                        "executor-reassigned",
                        Some(format!("{} → {}\n\n{note}", previous.title, executor.title,)),
                    );
                    task.history
                        .last_mut()
                        .expect("recorded handoff")
                        .previous_executor = Some(previous);
                    NoticeKind::Continuation
                } else {
                    task.state = Status::Todo;
                    task.record(&actor, "delegated", Some(executor.title.clone()));
                    NoticeKind::Assignment
                };
                task.clear_executor_notices();
                task.executor = Some(executor.clone());
                task.notify(Destination::WindowSubagent, &actor, kind);
                Ok(true)
            })?;
            drop(activity);
            as_json(dispatch(&path, paths, server, task)?)
        }
        Command::Update {
            id,
            revision,
            state,
            note,
            verification,
            requires_user,
            routine,
            reflect,
        } => {
            if reflect && state != Some(Status::Done) {
                return Err("request reflection when closing a task with --state done".into());
            }
            let _lock = lock(id)?;
            let note = note
                .map(|note| text(&note, 6000, "an update note"))
                .transpose()?;
            if verification.is_some() != (state == Some(Status::Done))
                || (requires_user && verification.is_some())
            {
                return Err("use --verification only and always for done; escalate sensitive work to the user".into());
            }
            if matches!(state, Some(Status::Done | Status::Cancelled))
                && crate::confirmations::has_pending_task(paths, id)?
            {
                return Err("pending user confirmation".into());
            }
            let verification = verification
                .map(|v| text(&v, 6000, "E2E evidence"))
                .transpose()?;
            let task = edit(&path, id, revision, None, |task| {
                if requires_user {
                    task.record(&actor, "user-required", note.clone());
                }
                if verification.is_some() && note.is_some() {
                    task.record(&actor, "note", note.clone());
                }
                task.update(
                    &actor,
                    if requires_user {
                        Some(Status::Review)
                    } else {
                        state
                    },
                    verification.or(note),
                    reflect,
                    routine,
                )
                .map(|changed| changed || requires_user)
            })?;
            as_json(dispatch(&path, paths, server, task)?)
        }
        Command::Notify { id, revision, note } => {
            let _lock = lock(id)?;
            let note = text(&note, 6000, "a notification note")?;
            let task = edit(&path, id, revision, None, |task| {
                if !actor.is_agent() || task.executor.is_none() {
                    return Err("choose an assigned task".into());
                }
                task.record(&actor, "updated", Some(note));
                task.notify(
                    Destination::WindowSubagent,
                    &actor,
                    NoticeKind::Update(task.state),
                );
                Ok(true)
            })?;
            as_json(dispatch(&path, paths, server, task)?)
        }
        Command::Retire { id, revision, note } => {
            let _lock = lock(id)?;
            let note = text(&note, 6000, "a reflection note")?;
            as_json(edit(&path, id, revision, None, |task| {
                task.retire(&actor, note).map(|()| true)
            })?)
        }
        Command::Dispatch { id } => {
            let _lock = lock(id)?;
            let mut task = load()?
                .tasks
                .remove(&id)
                .filter(|_| actor.is_agent())
                .ok_or("task not found")?;
            let keys: Vec<_> = task.pending_notices().map(|notice| notice.key).collect();
            for key in keys {
                task = dispatch_notice(&path, paths, server, task, key)?;
            }
            as_json(task)
        }
        Command::Retrospective { tasks, summary } => {
            if !actor.is_agent() {
                return Err("verified Agent required to record a retrospective".into());
            }
            let tasks: BTreeSet<_> = tasks.into_iter().collect();
            let summary = text(&summary, 16_000, "a batch retrospective")?;
            state_file::update(&path, |board: &mut State| {
                let reviewed = board.reviews();
                for id in &tasks {
                    let task = board.tasks.get(id).ok_or("task not found")?;
                    if task.state != Status::Done || reviewed.contains_key(id) {
                        return Err(format!("task {id} is not a completed, unreviewed card"));
                    }
                }
                let id = board
                    .retrospectives
                    .last()
                    .map_or(0, |entry| entry.id)
                    .checked_add(1)
                    .ok_or("retrospective numbers exhausted")?;
                let entry = Retrospective {
                    id,
                    tasks,
                    summary,
                    at: now(),
                    actor: actor.title,
                };
                let receipt = json!(entry);
                board.retrospectives.push(entry);
                Ok(receipt)
            })
        }
        Command::Retrospectives => {
            let entries = load()?.retrospectives;
            if matches!(actor.role, ActorRole::Observer | ActorRole::Agent) {
                Ok(json!({ "retrospectives": entries }))
            } else {
                Err("batch retrospectives are visible to Inbox, Retrospective, and the local operator".into())
            }
        }
    }
}

#[cfg(test)]
mod task_list_tests {
    use super::*;

    #[test]
    fn routine_progress_stays_on_card_and_actionable_updates_notify() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("board.json");
        let direction = Uuid::new_v4();
        let worker_thread = Uuid::new_v4();
        let owner = Owner {
            direction,
            name: "Owner".into(),
            session: String::new(),
            node: Some("owner-host".into()),
        };
        let owner_actor = Actor {
            role: ActorRole::Agent,
            direction: Some(direction),
            thread: Some(Uuid::new_v4()),
            title: "Owner".into(),
            node: owner.node.clone(),
        };
        let worker = Actor {
            role: ActorRole::Agent,
            direction: Some(direction),
            thread: Some(worker_thread),
            title: "Worker".into(),
            node: Some("worker-host".into()),
        };
        let executor = Executor {
            direction: Some(direction),
            thread: worker_thread,
            title: worker.title.clone(),
            node: worker.node.clone(),
        };
        let mut task = create_task(
            &path,
            &owner_actor,
            "Task",
            "Details",
            None,
            Some((owner, None)),
        )
        .unwrap();
        task.executor = Some(executor);
        let (assignment, legacy) = task_notice(
            &task,
            NoticeKind::Assignment,
            Uuid::new_v4(),
            &owner_actor,
            task.notice_address(Destination::WindowSubagent).unwrap(),
        );
        assert!(assignment.header.instruction.unwrap().contains("--routine"));
        assert!(!legacy.contains("--routine"));
        assert!(
            task.update(&worker, Some(Status::InProgress), None, false, true)
                .unwrap()
        );
        let state_notice = task.delivery.as_ref().unwrap().key;
        assert!(task.mark_queued(state_notice));

        assert!(
            task.update(&worker, None, Some("Progress".into()), false, true)
                .unwrap()
        );
        assert_eq!(task.delivery.as_ref().unwrap().key, state_notice);
        assert!(task.pending_notices().next().is_none());
        assert_eq!(task.history.last().unwrap().kind, "progress");
        assert_eq!(
            task.latest_update().unwrap().note.as_deref(),
            Some("Progress")
        );
        assert!(
            !task
                .update(&worker, None, Some("Progress".into()), false, true)
                .unwrap()
        );
        assert!(
            task.update(&worker, None, Some("Progress".into()), false, false)
                .unwrap()
        );
        assert_eq!(task.history.last().unwrap().kind, "updated");
        assert!(notice_body(&task, task.delivery.as_ref().unwrap()).contains("Progress"));
        assert_eq!(
            task.delivery.as_ref().unwrap().to,
            Destination::DirectionOwner
        );

        let mut legacy = task.clone();
        legacy.delivery.as_mut().unwrap().body = None;
        legacy.delivery.as_mut().unwrap().envelope = None;
        state_file::update(&path, |board: &mut State| {
            board.tasks.insert(legacy.id, legacy.clone());
            Ok(())
        })
        .unwrap();
        let resumed = edit(&path, legacy.id, legacy.revision, None, |task| {
            task.update(&worker, None, Some("Later progress".into()), false, true)
        })
        .unwrap();
        assert_eq!(resumed.pending_notices().count(), 1);
        assert!(
            notice_body(&resumed, resumed.delivery.as_ref().unwrap())
                .contains("The task has an update.")
        );

        assert!(
            task.update(
                &worker,
                Some(Status::Blocked),
                Some("Decision needed".into()),
                false,
                true
            )
            .unwrap()
        );
        assert!(notice_body(&task, task.delivery.as_ref().unwrap()).contains("Decision needed"));
        assert_eq!(task.pending_notices().count(), 2);
        assert!(
            task.update(&owner_actor, None, Some("Proceed".into()), false, true)
                .unwrap()
        );
        assert_eq!(
            task.delivery.as_ref().unwrap().to,
            Destination::WindowSubagent
        );
        assert!(notice_body(&task, task.delivery.as_ref().unwrap()).contains("Proceed"));
    }

    #[test]
    fn direct_owner_can_submit_and_close_own_work_without_executor_notices() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("board.json");
        let direction = Uuid::new_v4();
        let mut actor = Actor {
            role: ActorRole::Agent,
            direction: Some(direction),
            thread: Some(Uuid::new_v4()),
            title: "Owner".into(),
            node: None,
        };
        let owner = Owner {
            direction,
            name: actor.title.clone(),
            session: String::new(),
            node: None,
        };
        let mut task = create_task(
            &path,
            &actor,
            "Self-run",
            "Details",
            None,
            Some((owner, None)),
        )
        .unwrap();
        actor.direction = Some(Uuid::new_v4());
        for (state, note) in [
            (Status::InProgress, None),
            (Status::Blocked, Some("Waiting for evidence")),
            (Status::Review, Some("Verified initial behavior")),
            (Status::InProgress, Some("Check the device too")),
            (Status::Review, Some("Device verified")),
            (Status::Done, Some("Accepted")),
        ] {
            assert!(
                task.update(&actor, Some(state), note.map(str::to_owned), false, false)
                    .unwrap()
            );
            assert_eq!(task.state, state);
            assert!(task.pending_notices().next().is_none());
        }
    }

    #[test]
    fn executor_reports_and_owner_feedback_route_to_the_assigned_machines() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("board.json");
        let direction = Uuid::new_v4();
        let executor_direction = Uuid::new_v4();
        let owner = Owner {
            direction,
            name: "Owner".into(),
            session: String::new(),
            node: Some("owner-host".into()),
        };
        let owner_actor = Actor {
            role: ActorRole::Agent,
            title: owner.name.clone(),
            direction: Some(direction),
            thread: Some(Uuid::new_v4()),
            node: owner.node.clone(),
        };
        let executor = Executor {
            direction: Some(executor_direction),
            thread: Uuid::new_v4(),
            title: "Executor".into(),
            node: Some("executor-host".into()),
        };
        let executor_actor = Actor {
            role: ActorRole::Agent,
            title: executor.title.clone(),
            direction: executor.direction,
            thread: Some(executor.thread),
            node: executor.node.clone(),
        };

        let task = create_task(
            &path,
            &owner_actor,
            "First",
            "Details",
            None,
            Some((owner.clone(), None)),
        )
        .unwrap();
        let mut task = edit(&path, task.id, task.revision, Some(&executor), |task| {
            task.executor = Some(executor.clone());
            Ok(true)
        })
        .unwrap();
        assert!(task.visible(&owner_actor));
        assert!(
            task.update(&executor_actor, Some(Status::Blocked), None, false, false)
                .is_err()
        );
        let second = create_task(
            &path,
            &owner_actor,
            "Second",
            "Details",
            None,
            Some((owner.clone(), None)),
        )
        .unwrap();
        let another = edit(
            &path,
            second.id,
            second.revision,
            Some(&executor),
            |other| {
                other.executor = Some(executor.clone());
                Ok(true)
            },
        )
        .unwrap();
        assert!(another.assigned_to(&executor_actor));
        task.update(
            &executor_actor,
            Some(Status::Blocked),
            Some("Need input".into()),
            false,
            false,
        )
        .unwrap();
        assert_eq!(
            json!(shared::remote_notice(&task, task.delivery.as_ref().unwrap()).unwrap())["node"],
            "owner-host"
        );
        task.update(
            &owner_actor,
            None,
            Some("Proceed this way".into()),
            false,
            false,
        )
        .unwrap();
        assert_eq!(
            json!(shared::remote_notice(&task, task.delivery.as_ref().unwrap()).unwrap())["node"],
            "executor-host"
        );
        task.update(
            &owner_actor,
            Some(Status::InProgress),
            Some("Resume".into()),
            false,
            false,
        )
        .unwrap();
        assert_eq!(task.state, Status::InProgress);
        task.update(
            &executor_actor,
            Some(Status::Review),
            Some("Verified".into()),
            false,
            false,
        )
        .unwrap();
        assert_eq!(task.state, Status::Review);
        assert_eq!(
            json!(shared::remote_notice(&task, task.delivery.as_ref().unwrap()).unwrap())["node"],
            "owner-host"
        );
        task.update(
            &owner_actor,
            Some(Status::Review),
            Some("Reviewing the submitted result".into()),
            false,
            false,
        )
        .unwrap();
        assert!(
            task.update(&executor_actor, Some(Status::Done), None, false, false)
                .is_err()
        );
        task.update(
            &owner_actor,
            Some(Status::Done),
            Some("Accepted".into()),
            true,
            false,
        )
        .unwrap();
        assert!(task.retirement_pending());
        assert!(
            notice_body(&task, task.delivery.as_ref().unwrap())
                .contains(&format!("kanban retire {}", task.id))
        );
        assert!(
            task.retire(&owner_actor, "Cannot record for the Executor".into())
                .is_err()
        );
        state_file::update(&path, |board: &mut State| {
            board.tasks.insert(task.id, task.clone());
            assert!(board.tasks[&task.id].retirement_pending());
            Ok(())
        })
        .unwrap();
        task.retire(&executor_actor, "Record the verification command.".into())
            .unwrap();
        assert!(!task.retirement_pending());
        state_file::update(&path, |board: &mut State| {
            board.tasks.insert(task.id, task);
            Ok(())
        })
        .unwrap();
        assert!(
            create_task(
                &path,
                &owner_actor,
                "Third",
                "Details",
                None,
                Some((owner, Some(executor))),
            )
            .is_ok()
        );
    }

    #[test]
    fn deleting_a_task_keeps_its_number_reserved_and_hides_it_everywhere() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths {
            config_dir: dir.path().join("config"),
            state_dir: dir.path().join("state"),
            cache_dir: dir.path().join("cache"),
            runtime_dir: dir.path().join("run"),
        };
        let source = Uuid::new_v4();
        let first = create_operator_task(&paths, "First", "Details", source).unwrap();
        let id = first["id"].as_u64().unwrap();
        set_task_pin(&paths, id, true).unwrap();
        delete_operator_task(&paths, id).unwrap();
        delete_operator_task(&paths, id).unwrap();
        assert!(delete_operator_task(&paths, id + 1).is_err());
        assert!(task_summaries(&paths).unwrap().1.is_empty());
        assert_eq!(
            read_operator(&paths, None, None, None, None).unwrap()["tasks"],
            json!([])
        );
        assert!(read_operator(&paths, Some(id), None, None, None).is_err());
        assert!(create_operator_task(&paths, "First", "Details", source).is_err());
        let next = create_operator_task(&paths, "Next", "Details", Uuid::new_v4()).unwrap();
        assert_eq!(next["id"], id + 1);
        let board = state_file::read::<State>(&board_path(&paths)).unwrap();
        assert_eq!(board.deleted[&id].history.last().unwrap().kind, "deleted");
    }

    #[test]
    fn persisted_task_sorts_keep_pins_first_with_deterministic_status_priority() {
        let directory = tempfile::tempdir().unwrap();
        let paths = Paths {
            config_dir: directory.path().join("config"),
            state_dir: directory.path().join("state"),
            cache_dir: directory.path().join("cache"),
            runtime_dir: directory.path().join("run"),
        };
        state_file::update(&board_path(&paths), |board: &mut State| {
            for (index, state) in [
                Status::Blocked,
                Status::Review,
                Status::Done,
                Status::InProgress,
                Status::Todo,
                Status::Backlog,
                Status::Review,
            ]
            .into_iter()
            .enumerate()
            {
                let id = (index + 1) as u64;
                board.tasks.insert(
                    id,
                    Task {
                        id,
                        revision: id + 2,
                        title: format!("Task {id}"),
                        description: String::new(),
                        source: None,
                        state,
                        owner: None,
                        executor: None,
                        delivery: None,
                        pending_deliveries: Vec::new(),
                        history: Vec::new(),
                        continuations: Vec::new(),
                    },
                );
            }
            Ok(())
        })
        .unwrap();
        set_task_pin(&paths, 6, true).unwrap();

        let read = || {
            let (sort, tasks) = task_summaries(&paths).unwrap();
            for task in &tasks {
                assert_eq!(serde_json::to_value(task).unwrap()["revision"], task.id + 2);
            }
            let ids = tasks.into_iter().map(|task| task.id).collect::<Vec<_>>();
            (sort, ids)
        };
        assert_eq!(read(), (TaskSort::NumberDesc, vec![6, 7, 5, 4, 3, 2, 1]));
        for (sort, ids) in [
            (TaskSort::NumberAsc, vec![6, 1, 2, 3, 4, 5, 7]),
            (TaskSort::Priority, vec![6, 1, 7, 2, 3, 4, 5]),
            (TaskSort::NumberDesc, vec![6, 7, 5, 4, 3, 2, 1]),
        ] {
            set_task_sort(&paths, sort).unwrap();
            assert_eq!(read(), (sort, ids));
        }
        set_task_pin(&paths, 1, true).unwrap();
        set_task_pin(&paths, 7, true).unwrap();
        assert_eq!(read().1, [7, 6, 1, 5, 4, 3, 2]);
        move_task_pin(&paths, 1, 7, true).unwrap();
        assert_eq!(read().1, [1, 7, 6, 5, 4, 3, 2]);
        set_task_sort(&paths, TaskSort::NumberAsc).unwrap();
        assert_eq!(read().1, [1, 7, 6, 2, 3, 4, 5]);
        move_task_pin(&paths, 1, 6, false).unwrap();
        assert_eq!(read().1, [7, 6, 1, 2, 3, 4, 5]);
        set_task_pin(&paths, 6, false).unwrap();
        assert!(move_task_pin(&paths, 1, 6, true).is_err());
        set_task_pin(&paths, 6, true).unwrap();
        assert_eq!(read().1, [7, 1, 6, 2, 3, 4, 5]);
    }
}
