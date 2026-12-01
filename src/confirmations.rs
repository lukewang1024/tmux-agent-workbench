//! One durable record is shared by a requester and the supervisors that can
//! act on it. Resolutions are saved before being sent to any Agent.
use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use fs2::FileExt;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{direction, paths::Paths, server::ServerIdentity};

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
    title: String,
    message: String,
    created_at: u64,
    participants: Vec<Participant>,
    resolution: Option<Resolution>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Resolution {
    message: String,
    from: Participant,
    at: u64,
    awaiting_delivery: Vec<Participant>,
}

impl Confirmation {
    fn visible_to(&self, thread: &str) -> bool {
        self.participants.iter().any(|agent| agent.thread == thread)
    }

    fn needs_attention(&self) -> bool {
        self.resolution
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

fn file_lock(path: &Path) -> Result<File, String> {
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .open(path)
        .map_err(|error| error.to_string())?;
    file.lock_exclusive().map_err(|error| error.to_string())?;
    Ok(file)
}

impl Board {
    pub fn new(paths: &Paths, server: &ServerIdentity) -> Self {
        Self {
            directory: paths.state_dir.join("confirmations").join(&server.key),
        }
    }

    fn load(&self) -> Result<BTreeMap<Uuid, Confirmation>, String> {
        match fs::read(self.directory.join("board.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| error.to_string()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(BTreeMap::new()),
            Err(error) => Err(error.to_string()),
        }
    }

    fn ensure(&self) -> Result<(), String> {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&self.directory)
            .map_err(|error| error.to_string())
    }

    fn update<T>(
        &self,
        change: impl FnOnce(&mut BTreeMap<Uuid, Confirmation>) -> Result<T, String>,
    ) -> Result<T, String> {
        self.ensure()?;
        let _lock = file_lock(&self.directory.join("board.lock"))?;
        let mut board = self.load()?;
        let result = change(&mut board)?;
        let temporary = self.directory.join(format!(".{}.tmp", Uuid::new_v4()));
        let save = (|| -> io::Result<()> {
            let mut file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(&temporary)?;
            serde_json::to_writer(&mut file, &board)?;
            file.flush()?;
            file.sync_all()?;
            fs::rename(&temporary, self.directory.join("board.json"))?;
            File::open(&self.directory)?.sync_all()?;
            Ok(())
        })();
        if let Err(error) = save {
            let _ = fs::remove_file(temporary);
            return Err(error.to_string());
        }
        Ok(result)
    }

    pub fn request(
        &self,
        paths: &Paths,
        server: &ServerIdentity,
        title: &str,
        message: &str,
    ) -> Result<Confirmation, String> {
        let title = title.trim();
        if title.is_empty() || title.chars().count() > 120 || title.chars().any(char::is_control) {
            return Err("enter a confirmation title of up to 120 characters".into());
        }
        let message = clean_message(message)?;
        let participants = direction::confirmation_participants(paths, server)?;
        self.update(|board| {
            if let Some(existing) = board.values().find(|item| {
                item.resolution.is_none()
                    && item.title == title
                    && item.message == message
                    && item.participants[0].thread == participants[0].thread
            }) {
                return Ok(existing.clone());
            }
            let item = Confirmation {
                id: Uuid::new_v4(),
                title: title.into(),
                message: message.into(),
                created_at: now_ms(),
                participants,
                resolution: None,
            };
            board.insert(item.id, item.clone());
            Ok(item)
        })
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
        let board = self.load()?;
        // Cursor time is immutable, even if the previous page changed status.
        let end = before
            .and_then(|id| board.get(&id))
            .filter(|item| item.visible_to(thread))
            .map(|item| (item.created_at, item.id));
        let mut items: Vec<_> = board
            .into_values()
            .filter(|item| {
                item.visible_to(thread)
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
        self.settle(thread, id, Some(message), actor_has_answer)
    }

    pub fn retry(&self, thread: &str, id: Uuid) -> Result<Confirmation, String> {
        self.settle(thread, id, None, false)
    }

    fn settle(
        &self,
        thread: &str,
        id: Uuid,
        message: Option<&str>,
        actor_has_answer: bool,
    ) -> Result<Confirmation, String> {
        let actor = self
            .load()?
            .get(&id)
            .and_then(|item| {
                item.participants
                    .iter()
                    .find(|agent| agent.thread == thread)
            })
            .cloned()
            .ok_or("confirmation was not found for this agent")?;
        let _item_lock = file_lock(&self.directory.join(format!("{id}.lock")))?;
        let item = self.update(|board| {
            let item = board
                .get_mut(&id)
                .ok_or("confirmation was not found for this agent")?;
            match (&item.resolution, message) {
                (None, Some(message)) => {
                    item.resolution = Some(Resolution {
                        message: message.into(),
                        from: actor.clone(),
                        at: now_ms(),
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
        let body = format!(
            "[Workbench confirmation · Resolved · {id}]\n{}\n\nQuestion: {}\n\nAnswer: {}\n\nApply this answer to the existing work. If this confirmation ID was already handled, do not repeat the action.",
            item.title, item.message, resolution.message,
        );
        let sent = std::thread::scope(|scope| {
            let jobs: Vec<_> = resolution
                .awaiting_delivery
                .iter()
                .map(|agent| {
                    let body = &body;
                    (
                        agent,
                        scope.spawn(move || direction::queue(&agent.thread, body)),
                    )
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
