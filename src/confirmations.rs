//! User decisions are saved before delivery to the requesting Agent.
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::agent_message::{Address, Content, Envelope, Role, Sender};
use crate::{direction, kanban, paths::Paths, server::ServerIdentity, state_file};

const PAGE_SIZE: usize = 24;
const MESSAGE_BYTES: usize = 6000;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Participant {
    pub thread: String,
    pub title: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Confirmation {
    id: Uuid,
    pub(crate) title: String,
    pub(crate) message: String,
    created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    task_id: Option<u64>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub(crate) shared_task: bool,
    participants: Vec<Participant>,
    pub(crate) resolution: Option<Resolution>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) skipped_at: Option<u64>,
}

fn is_false(value: &bool) -> bool {
    !value
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Resolution {
    pub(crate) message: String,
    from: Participant,
    at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    via: Option<AnswerSurface>,
    #[serde(default, skip_serializing_if = "is_false")]
    by_operator: bool,
    pub(crate) awaiting_delivery: Vec<Participant>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum AnswerSurface {
    Kanban,
}

enum AnswerSource<'a> {
    Conversation(&'a str),
    Task { id: u64, shared: bool },
}

impl AnswerSource<'_> {
    fn participant<'a>(&self, item: Option<&'a Confirmation>) -> Result<&'a Participant, String> {
        match self {
            Self::Conversation(thread) => item
                .and_then(|item| {
                    item.participants
                        .iter()
                        .find(|agent| agent.thread == *thread)
                })
                .ok_or_else(|| "confirmation was not found for this agent".into()),
            Self::Task { id, shared } => item
                .filter(|item| item.task_id == Some(*id) && item.shared_task == *shared)
                .and_then(|item| item.participants.first())
                .ok_or_else(|| "confirmation was not found for this task".into()),
        }
    }
}

impl Confirmation {
    fn visible_to(&self, thread: &str) -> bool {
        self.participants.iter().any(|agent| agent.thread == thread)
    }

    pub(crate) fn needs_attention(&self) -> bool {
        self.skipped_at.is_none()
            && self
                .resolution
                .as_ref()
                .is_none_or(|result| !result.awaiting_delivery.is_empty())
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    items: Vec<Confirmation>,
    next: Option<Uuid>,
}

pub struct Board {
    directory: PathBuf,
    paths: Paths,
    server: ServerIdentity,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn clean_message(value: &str) -> Result<&str, String> {
    let value = value.trim();
    if value.is_empty() || value.len() > MESSAGE_BYTES || value.contains('\0') {
        return Err("enter a confirmation message of up to 6000 bytes".into());
    }
    Ok(value)
}

// A detached call must also see outstanding answers from other local sockets.
pub(crate) fn task_items(paths: &Paths, task: u64) -> Result<Vec<Confirmation>, String> {
    let mut items = Vec::new();
    let mut collect = |board: BTreeMap<Uuid, Confirmation>| {
        items.extend(
            board
                .into_values()
                .filter(|item| item.task_id == Some(task)),
        );
    };
    if let Some(boards) =
        crate::state_db::confirmation_boards(&paths.state_dir).map_err(|e| e.to_string())?
    {
        for body in boards {
            let board: BTreeMap<Uuid, Confirmation> =
                serde_json::from_str(&body).map_err(|e| e.to_string())?;
            collect(board);
        }
        return Ok(items);
    }
    let entries = match std::fs::read_dir(paths.state_dir.join("confirmations")) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(items),
        Err(error) => return Err(error.to_string()),
    };
    for entry in entries {
        let entry = entry.map_err(|error| error.to_string())?;
        if !entry
            .file_type()
            .map_err(|error| error.to_string())?
            .is_dir()
        {
            continue;
        }
        let board: BTreeMap<Uuid, Confirmation> =
            state_file::read(&entry.path().join("board.json"))?;
        collect(board);
    }
    Ok(items)
}

pub(crate) fn has_pending_task(paths: &Paths, task: u64) -> Result<bool, String> {
    Ok(task_items(paths, task)?
        .iter()
        .any(Confirmation::needs_attention))
}

pub(crate) fn check_decisions(
    items: &[Confirmation],
    escalation: Option<u64>,
) -> Result<(), String> {
    if items.iter().any(Confirmation::needs_attention) {
        return Err("pending user confirmation".into());
    }
    let Some(since) = escalation else {
        return Ok(());
    };
    let mut decisions = items
        .iter()
        .filter(|item| item.created_at >= since)
        .peekable();
    if decisions.peek().is_none()
        || !decisions.all(|item| {
            item.skipped_at.is_none()
                && item.resolution.as_ref().is_some_and(|r| {
                    r.by_operator
                        && r.at >= item.created_at
                        && matches!(r.message.trim(), "/approve" | "批准")
                })
        })
    {
        return Err(
            "explicit user approval required; request a linked confirmation after --requires-user"
                .into(),
        );
    }
    Ok(())
}

impl Board {
    pub fn new(paths: &Paths, server: &ServerIdentity) -> Self {
        Self {
            directory: paths.state_dir.join("confirmations").join(&server.key),
            paths: paths.clone(),
            server: server.clone(),
        }
    }

    fn load(&self) -> Result<BTreeMap<Uuid, Confirmation>, String> {
        state_file::read(&self.directory.join("board.json"))
    }

    fn update<T>(
        &self,
        change: impl FnOnce(&mut BTreeMap<Uuid, Confirmation>) -> Result<T, String>,
    ) -> Result<T, String> {
        state_file::update(&self.directory.join("board.json"), change)
    }

    pub fn request(
        &self,
        paths: &Paths,
        server: &ServerIdentity,
        title: &str,
        message: &str,
        task_id: Option<u64>,
    ) -> Result<Confirmation, String> {
        let title = title.trim();
        if title.is_empty() || title.chars().count() > 120 || title.chars().any(char::is_control) {
            return Err("enter a confirmation title of up to 120 characters".into());
        }
        let message = clean_message(message)?;
        let participants = direction::confirmation_participants(paths, server)?;
        // Serialize an answer request with local assignment changes, so the
        // outgoing Executor cannot create a request after the handoff check.
        let _task_lock = match task_id {
            Some(id) if !kanban::on_task_connector(paths)? => Some(kanban::lock_task(paths, id)?),
            _ => None,
        };
        let shared_task = match task_id {
            Some(id) => {
                kanban::require_confirmation_requester(paths, server, id, &participants[0].thread)?
            }
            None => false,
        };
        self.update(|board| {
            if let Some(existing) = board.values().find(|item| {
                item.resolution.is_none()
                    && item.skipped_at.is_none()
                    && item.title == title
                    && item.message == message
                    && item.task_id == task_id
                    && item.shared_task == shared_task
                    && item.participants[0].thread == participants[0].thread
            }) {
                return Ok(existing.clone());
            }
            let item = Confirmation {
                id: Uuid::new_v4(),
                title: title.into(),
                message: message.into(),
                created_at: now_ms(),
                task_id,
                shared_task,
                participants,
                resolution: None,
                skipped_at: None,
            };
            board.insert(item.id, item.clone());
            Ok(item)
        })
    }

    pub(crate) fn has_open_for(&self, thread: Uuid) -> Result<bool, String> {
        let id = thread.to_string();
        Ok(self
            .load()?
            .values()
            .any(|item| item.visible_to(&id) && item.needs_attention()))
    }
    pub(crate) fn has_open_task_confirmation(&self, task: u64) -> Result<bool, String> {
        Ok(self
            .load()?
            .values()
            .any(|item| item.task_id == Some(task) && item.needs_attention()))
    }

    pub(crate) fn for_task(
        &self,
        task: u64,
        thread: Option<&str>,
    ) -> Result<Vec<Confirmation>, String> {
        let mut items: Vec<_> = self
            .load()?
            .into_values()
            .filter(|item| {
                item.task_id == Some(task) && thread.is_none_or(|thread| item.visible_to(thread))
            })
            .collect();
        items.sort_unstable_by_key(|item| std::cmp::Reverse((item.created_at, item.id)));
        Ok(items)
    }

    pub fn counts(&self) -> Result<HashMap<String, usize>, String> {
        let mut counts = HashMap::new();
        for item in self
            .load()?
            .into_values()
            .filter(Confirmation::needs_attention)
        {
            for agent in item.participants {
                *counts.entry(agent.thread).or_default() += 1;
            }
        }
        Ok(counts)
    }

    pub fn list(&self, thread: &str, resolved: bool, before: Option<Uuid>) -> Result<Page, String> {
        self.page(Some(thread), resolved, before)
    }
    pub fn user_list(
        &self,
        thread: Option<Uuid>,
        resolved: bool,
        before: Option<Uuid>,
    ) -> Result<Page, String> {
        self.page(thread.map(|id| id.to_string()).as_deref(), resolved, before)
    }
    fn page(
        &self,
        thread: Option<&str>,
        resolved: bool,
        before: Option<Uuid>,
    ) -> Result<Page, String> {
        let board = self.load()?;
        // Cursor time is immutable, even if the previous page changed status.
        let end = before
            .and_then(|id| board.get(&id))
            .filter(|item| thread.is_none_or(|id| item.visible_to(id)))
            .map(|item| (item.created_at, item.id));
        let mut items: Vec<_> = board
            .into_values()
            .filter(|item| {
                thread.is_none_or(|id| item.visible_to(id))
                    && item.needs_attention() != resolved
                    && end.is_none_or(|limit| (item.created_at, item.id) < limit)
            })
            .collect();
        items.sort_unstable_by_key(|item| std::cmp::Reverse((item.created_at, item.id)));
        let next = (items.len() > PAGE_SIZE).then(|| items[PAGE_SIZE - 1].id);
        items.truncate(PAGE_SIZE);
        Ok(Page { items, next })
    }

    pub fn actor(paths: &Paths, server: &ServerIdentity) -> Result<String, String> {
        Ok(direction::confirmation_participants(paths, server)?
            .remove(0)
            .thread)
    }

    pub fn resolve(
        &self,
        thread: &str,
        id: Uuid,
        message: &str,
        actor_has_answer: bool,
    ) -> Result<Confirmation, String> {
        let message = clean_message(message)?;
        self.settle(
            AnswerSource::Conversation(thread),
            id,
            Some(message),
            actor_has_answer,
        )
    }

    pub fn retry(&self, thread: &str, id: Uuid) -> Result<Confirmation, String> {
        self.settle(AnswerSource::Conversation(thread), id, None, false)
    }

    pub fn skip(&self, thread: &str, id: Uuid) -> Result<Confirmation, String> {
        self.skip_item(AnswerSource::Conversation(thread), id)
    }

    pub fn skip_from_task(
        &self,
        paths: &Paths,
        task: u64,
        id: Uuid,
    ) -> Result<Confirmation, String> {
        kanban::require_confirmation_task(paths, task)?;
        self.skip_item(
            AnswerSource::Task {
                id: task,
                shared: false,
            },
            id,
        )
    }

    fn skip_item(&self, source: AnswerSource<'_>, id: Uuid) -> Result<Confirmation, String> {
        source.participant(self.load()?.get(&id))?;
        let _item_lock = state_file::lock(&self.directory.join(format!("{id}.lock")))?;
        self.update(|board| {
            let item = board.get_mut(&id).ok_or("confirmation was not found")?;
            if item.resolution.is_some() {
                return Err("this confirmation has already been answered".into());
            }
            item.skipped_at.get_or_insert_with(now_ms);
            Ok(item.clone())
        })
    }

    pub fn answer_from_task(
        &self,
        paths: &Paths,
        task: u64,
        id: Uuid,
        message: Option<&str>,
    ) -> Result<Confirmation, String> {
        kanban::require_confirmation_task(paths, task)?;
        let message = message.map(clean_message).transpose()?;
        self.settle(
            AnswerSource::Task {
                id: task,
                shared: false,
            },
            id,
            message,
            false,
        )
    }

    pub(crate) fn answer_shared_task(
        &self,
        task: u64,
        id: Uuid,
        message: Option<&str>,
        skip: bool,
    ) -> Result<Confirmation, String> {
        let source = AnswerSource::Task {
            id: task,
            shared: true,
        };
        if skip {
            self.skip_item(source, id)
        } else {
            let message = message.map(clean_message).transpose()?;
            self.settle(source, id, message, false)
        }
    }

    fn settle(
        &self,
        source: AnswerSource<'_>,
        id: Uuid,
        message: Option<&str>,
        actor_has_answer: bool,
    ) -> Result<Confirmation, String> {
        let item = self.load()?.remove(&id);
        let actor = source.participant(item.as_ref())?;
        let via = matches!(source, AnswerSource::Task { .. }).then_some(AnswerSurface::Kanban);
        let _item_lock = state_file::lock(&self.directory.join(format!("{id}.lock")))?;
        let item = self.update(|board| {
            let item = board
                .get_mut(&id)
                .ok_or("confirmation was not found for this agent")?;
            if item.skipped_at.is_some() {
                return Err("this confirmation has already been skipped".into());
            }
            match (&item.resolution, message) {
                (None, Some(message)) => {
                    item.resolution = Some(Resolution {
                        message: message.into(),
                        from: actor.clone(),
                        at: now_ms(),
                        via,
                        by_operator: !actor_has_answer,
                        awaiting_delivery: item
                            .participants
                            .iter()
                            .filter(|agent| !actor_has_answer || agent.thread != actor.thread)
                            .cloned()
                            .collect(),
                    });
                }
                (None, None) => return Err("this confirmation has no answer to send".into()),
                (Some(existing), Some(message)) if existing.message != message => {
                    return Err("this confirmation has already been answered".into());
                }
                _ => {}
            }
            Ok(item.clone())
        })?;
        let resolution = item.resolution.as_ref().expect("settle requires an answer");
        if resolution.awaiting_delivery.is_empty() {
            return Ok(item);
        }
        // Web surfaces authorize a human through the board or conversation.
        // The stored participant identifies the context of that action.
        let sender = if resolution.by_operator || resolution.via.is_some() {
            Sender {
                role: Role::Operator,
                title: "Workbench operator".into(),
                address: Address::default(),
                pane: None,
            }
        } else {
            Sender {
                role: Role::Agent,
                title: resolution.from.title.clone(),
                address: Address {
                    thread: Uuid::parse_str(&resolution.from.thread).ok(),
                    ..Address::default()
                },
                pane: None,
            }
        };
        let sent = std::thread::scope(|scope| {
            let jobs: Vec<_> = resolution
                .awaiting_delivery
                .iter()
                .filter_map(|agent| {
                    let thread = Uuid::parse_str(&agent.thread).ok()?;
                    let envelope = Envelope::new(
                        format!("{id}:{thread}"),
                        sender.clone(),
                        Address { thread: Some(thread), ..Address::default() },
                        Content::ConfirmationResolved { confirmation: id, title: item.title.clone(), question: item.message.clone(), task_id: item.task_id },
                        resolution.message.clone(),
                        Some("Apply this answer to the existing work. If this confirmation ID was already handled, do not repeat the action.".into()),
                    );
                    Some((
                        agent,
                        scope.spawn(move || envelope.queue(&self.paths, &self.server, thread)),
                    ))
                })
                .collect();
            jobs.into_iter()
                .filter_map(|(agent, job)| job.join().ok()?.ok().map(|()| &agent.thread))
                .collect::<Vec<_>>()
        });
        self.update(|board| {
            let item = board
                .get_mut(&id)
                .ok_or("confirmation was not found for this agent")?;
            item.resolution
                .as_mut()
                .expect("answer is already stored")
                .awaiting_delivery
                .retain(|agent| !sent.contains(&&agent.thread));
            Ok(item.clone())
        })
    }
}

#[cfg(test)]
mod decision_tests {
    use super::*;

    #[test]
    fn escalations_require_delivered_explicit_operator_approval() {
        let participant = Participant {
            thread: "thread".into(),
            title: "Agent".into(),
        };
        let mut item = Confirmation {
            id: Uuid::new_v4(),
            title: "Decision".into(),
            message: "Proceed?".into(),
            created_at: 10,
            task_id: Some(1),
            shared_task: false,
            participants: vec![participant.clone()],
            resolution: None,
            skipped_at: None,
        };
        let check = |item: &Confirmation| check_decisions(std::slice::from_ref(item), Some(9));
        assert!(check_decisions(&[], None).is_ok());
        assert!(check_decisions(&[], Some(9)).is_err());
        assert!(check_decisions(&[item.clone()], None).is_err());
        item.resolution = Some(Resolution {
            message: "/approve".into(),
            from: participant.clone(),
            at: 11,
            via: None,
            by_operator: true,
            awaiting_delivery: vec![participant],
        });
        assert!(check(&item).is_err());
        item.resolution.as_mut().unwrap().awaiting_delivery.clear();
        assert!(check(&item).is_ok());
        assert!(check_decisions(&[item.clone()], Some(12)).is_err());
        item.resolution.as_mut().unwrap().by_operator = false;
        assert!(check(&item).is_err());
        item.resolution.as_mut().unwrap().by_operator = true;
        let approved = item.clone();
        item.resolution.as_mut().unwrap().message = "拒绝".into();
        assert!(check_decisions(&[approved.clone(), item], Some(9)).is_err());
        assert!(
            check_decisions(
                &[Confirmation {
                    skipped_at: Some(11),
                    ..approved
                }],
                Some(9)
            )
            .is_err()
        );
    }
}
