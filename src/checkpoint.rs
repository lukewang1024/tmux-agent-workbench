use std::fs::{self, OpenOptions};
use std::io::{self, BufWriter, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::semantic::SemanticEvent;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuntimeCheckpoint {
    pub version: u32,
    pub server_incarnation: String,
    pub runtime_id: String,
    pub process_fingerprint: String,
    pub previous_state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_source: Option<crate::model::StateSource>,
    #[serde(default)]
    pub last_hook_event_at_ms: u64,
    #[serde(default)]
    pub state_entered_at_unix_ms: u64,
    #[serde(default)]
    pub hook_event_ids: Vec<String>,
    pub attention_seq: u64,
    pub seen_seq: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hook_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visible_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_name: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub name_from_command: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub delivered_event_ids: Vec<String>,
    #[serde(default)]
    pub pending: Vec<SemanticEvent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recent_endpoint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ServerCheckpoint {
    pub version: u32,
    pub server_incarnation: String,
    pub updated_unix_ms: u64,
    #[serde(default)]
    pub runtimes: Vec<RuntimeCheckpoint>,
}

impl RuntimeCheckpoint {
    pub fn reconciles(
        &self,
        server_incarnation: &str,
        process_fingerprint: &str,
        pane_live: bool,
    ) -> bool {
        pane_live
            && self.server_incarnation == server_incarnation
            && self.process_fingerprint == process_fingerprint
    }

    pub fn prune_expired(&mut self, now_ms: u64) {
        self.pending
            .retain(|event| now_ms <= event.deadline_unix_ms);
    }
}

pub fn load(path: &Path) -> io::Result<Option<RuntimeCheckpoint>> {
    let bytes = match crate::state_db::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

pub fn store(path: &Path, checkpoint: &RuntimeCheckpoint) -> io::Result<()> {
    store_value(path, checkpoint)
}

pub fn load_server(path: &Path) -> io::Result<Option<ServerCheckpoint>> {
    let bytes = match crate::state_db::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

pub fn store_server(path: &Path, checkpoint: &ServerCheckpoint) -> io::Result<()> {
    store_value(path, checkpoint)
}

pub(crate) type SaveResult = Result<(), String>;

#[derive(Default)]
struct PendingWrite {
    next: Option<ServerCheckpoint>,
    confirmations: Vec<mpsc::Sender<SaveResult>>,
    closed: bool,
}

/// A single writer keeps atomic replacements ordered. Each checkpoint
/// describes the whole server, so a new request can supersede a queued one.
#[derive(Default)]
pub(crate) struct ServerWriter {
    pending: Mutex<PendingWrite>,
    ready: Condvar,
}

impl ServerWriter {
    pub(crate) fn start(path: PathBuf) -> (Arc<Self>, JoinHandle<()>) {
        let writer = Arc::new(Self::default());
        let worker = Arc::clone(&writer);
        let thread =
            thread::spawn(move || worker.run(|checkpoint| store_server(&path, checkpoint)));
        (writer, thread)
    }

    pub(crate) fn queue(
        &self,
        checkpoint: ServerCheckpoint,
        confirmation: Option<mpsc::Sender<SaveResult>>,
    ) {
        let mut pending = self.pending.lock().expect("checkpoint queue poisoned");
        if pending.closed {
            if let Some(confirmation) = confirmation {
                let _ = confirmation.send(Err("checkpoint writer is stopping".into()));
            }
            return;
        }
        pending.next = Some(checkpoint);
        pending.confirmations.extend(confirmation);
        self.ready.notify_one();
    }

    pub(crate) fn close(&self) {
        self.pending
            .lock()
            .expect("checkpoint queue poisoned")
            .closed = true;
        self.ready.notify_one();
    }

    fn run(&self, mut save: impl FnMut(&ServerCheckpoint) -> io::Result<()>) {
        let mut last_failure: Option<Instant> = None;
        loop {
            let (checkpoint, confirmations) = {
                let pending = self.pending.lock().expect("checkpoint queue poisoned");
                let mut pending = self
                    .ready
                    .wait_while(pending, |pending| pending.next.is_none() && !pending.closed)
                    .expect("checkpoint queue poisoned");
                let Some(checkpoint) = pending.next.take() else {
                    return;
                };
                (checkpoint, std::mem::take(&mut pending.confirmations))
            };
            let result = save(&checkpoint).map_err(|error| error.to_string());
            match &result {
                Ok(()) => last_failure = None,
                Err(error)
                    if last_failure
                        .is_none_or(|last| last.elapsed() >= Duration::from_secs(60)) =>
                {
                    last_failure = Some(Instant::now());
                    eprintln!(
                        "tmux-agent-workbench: checkpoint write failed (repeated failures are logged once per minute): {error}"
                    );
                }
                Err(_) => {}
            }
            for confirmation in confirmations {
                let _ = confirmation.send(result.clone());
            }
        }
    }
}

fn store_value(path: &Path, checkpoint: &impl Serialize) -> io::Result<()> {
    if crate::state_db::save(path, &serde_json::to_vec(checkpoint)?)? {
        return Ok(());
    }
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::other("checkpoint path has no parent"))?;
    fs::create_dir_all(parent)?;
    fs::set_permissions(parent, fs::Permissions::from_mode(0o700))?;
    let temporary = path.with_extension(format!("tmp-{}", uuid::Uuid::new_v4()));
    let file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&temporary)?;
    let result = (|| {
        let mut file = BufWriter::with_capacity(64 * 1024, file);
        serde_json::to_writer(&mut file, checkpoint).map_err(io::Error::other)?;
        file.write_all(b"\n")?;
        file.flush()?;
        file.get_ref().sync_all()?;
        fs::rename(&temporary, path)?;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writer_coalesces_pending_saves_and_flushes_on_close() {
        let writer = Arc::new(ServerWriter::default());
        let worker = Arc::clone(&writer);
        let (started, writes) = mpsc::channel();
        let (release, blocked) = mpsc::channel();
        let thread = thread::spawn(move || {
            worker.run(|checkpoint| {
                started.send(checkpoint.updated_unix_ms).unwrap();
                if checkpoint.updated_unix_ms == 1 {
                    blocked.recv_timeout(Duration::from_secs(3)).unwrap();
                }
                Ok(())
            })
        });
        let checkpoint = |updated_unix_ms| ServerCheckpoint {
            version: 1,
            server_incarnation: "fixture".into(),
            updated_unix_ms,
            runtimes: Vec::new(),
        };
        writer.queue(checkpoint(1), None);
        assert_eq!(writes.recv_timeout(Duration::from_secs(3)).unwrap(), 1);
        let (confirm_second, second) = mpsc::channel();
        let (confirm_third, third) = mpsc::channel();
        writer.queue(checkpoint(2), Some(confirm_second));
        writer.queue(checkpoint(3), Some(confirm_third));
        writer.close();
        release.send(()).unwrap();
        assert_eq!(writes.recv_timeout(Duration::from_secs(3)).unwrap(), 3);
        assert_eq!(second.recv_timeout(Duration::from_secs(3)).unwrap(), Ok(()));
        assert_eq!(third.recv_timeout(Duration::from_secs(3)).unwrap(), Ok(()));
        thread.join().unwrap();
        assert!(writes.try_recv().is_err());
    }

    #[test]
    fn failed_replacement_cleans_up_and_the_next_checkpoint_can_save() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("existing.json");
        fs::create_dir(&path).unwrap();
        let checkpoint = ServerCheckpoint {
            version: 1,
            server_incarnation: "fixture".into(),
            updated_unix_ms: 1,
            runtimes: Vec::new(),
        };
        assert!(store_server(&path, &checkpoint).is_err());
        assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 1);
        fs::remove_dir(&path).unwrap();
        store_server(&path, &checkpoint).unwrap();
        assert_eq!(load_server(&path).unwrap(), Some(checkpoint));
    }

    #[test]
    fn round_trip_is_private_and_reconcile_is_strict() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("servers/a.json");
        let checkpoint = RuntimeCheckpoint {
            version: 1,
            server_incarnation: "i".into(),
            runtime_id: "r".into(),
            process_fingerprint: "p".into(),
            previous_state: "working".into(),
            attention_seq: 3,
            seen_seq: 2,
            hook_session_id: Some("thread-1".into()),
            delivered_event_ids: vec![],
            pending: vec![],
            recent_endpoint: None,
            ..Default::default()
        };
        store(&path, &checkpoint).unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(load(&path).unwrap().unwrap(), checkpoint);
        assert!(checkpoint.reconciles("i", "p", true));
        assert!(!checkpoint.reconciles("other", "p", true));
    }

    #[test]
    fn corrupt_checkpoint_is_reported() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("bad.json");
        fs::write(&path, b"not json").unwrap();
        assert_eq!(load(&path).unwrap_err().kind(), io::ErrorKind::InvalidData);
    }
}
