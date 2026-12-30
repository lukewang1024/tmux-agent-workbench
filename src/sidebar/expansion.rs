//! Per-server disclosure preferences. Only user actions write them. Bringing
//! a window forward invalidates just that window's in-memory copy.
use crate::{paths::Paths, server::ServerIdentity, state_file};
use std::collections::{HashMap, HashSet};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::os::unix::net::UnixDatagram;
use std::path::PathBuf;
use std::time::Duration;

#[derive(Default, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(default)]
pub(super) struct Expansion {
    pub folded: HashSet<String>,
    pub pins_collapsed: bool,
    // Absent = allow automatic reveal of the foreground worker.
    pub teams: HashMap<String, bool>,
}

pub(super) struct Store(PathBuf);
impl Store {
    pub fn new(paths: &Paths, server: &ServerIdentity) -> Self {
        Self(
            paths
                .state_dir
                .join("sidebar-expansion")
                .join(format!("{}.json", server.key)),
        )
    }
    pub fn read(&self) -> Result<Expansion, String> {
        state_file::read(&self.0)
    }
    pub fn change(&self, edit: impl FnOnce(&mut Expansion)) -> Result<Expansion, String> {
        state_file::update(&self.0, |state: &mut Expansion| {
            edit(state);
            Ok(state.clone())
        })
    }
}

fn address(paths: &Paths, server: &ServerIdentity, window: &str) -> PathBuf {
    paths
        .runtime_dir
        .join(format!("fg-{}-{window}", server.key))
}

// No payload, listener thread or fan-out. A closed/hidden sidebar needs no
// delivery guarantee: it also loads on startup and on visibility transitions.
pub(crate) fn foreground(paths: &Paths, server: &ServerIdentity, window: &str) {
    if let Ok(socket) = UnixDatagram::unbound()
        && socket.set_nonblocking(true).is_ok()
    {
        let _ = socket.send_to(&[1], address(paths, server, window));
    }
}

pub(super) struct Wake {
    socket: UnixDatagram,
    path: PathBuf,
    inode: u64,
}
impl Wake {
    pub fn listen(paths: &Paths, server: &ServerIdentity, window: &str) -> io::Result<Self> {
        let path = address(paths, server, window);
        let socket = match UnixDatagram::bind(&path) {
            Ok(socket) => socket,
            Err(error) if error.kind() == io::ErrorKind::AddrInUse => {
                // A killed process can leave a socket in the private runtime dir.
                let meta = path.symlink_metadata()?;
                if !meta.file_type().is_socket()
                    || !UnixDatagram::unbound()?
                        .connect(&path)
                        .is_err_and(|e| e.kind() == io::ErrorKind::ConnectionRefused)
                    || path.symlink_metadata()?.ino() != meta.ino()
                {
                    return Err(error);
                }
                std::fs::remove_file(&path)?;
                UnixDatagram::bind(&path)?
            }
            Err(e) => return Err(e),
        };
        let inode = path.symlink_metadata()?.ino();
        let wake = Self {
            socket,
            path,
            inode,
        };
        wake.socket.set_nonblocking(true)?;
        Ok(wake)
    }

    // Multiplex the existing input wait without shortening the hidden polling
    // interval. Crossterm still owns decoding, buffered input and resize events.
    pub fn wait(&self, timeout: Duration) -> io::Result<bool> {
        let mut fds = [
            libc::pollfd {
                fd: libc::STDIN_FILENO,
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: self.socket.as_raw_fd(),
                events: libc::POLLIN,
                revents: 0,
            },
        ];
        // SAFETY: both pollfd entries are initialized and live for the call.
        if unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as _, timeout.as_millis() as i32) } < 0 {
            let e = io::Error::last_os_error();
            if e.kind() != io::ErrorKind::Interrupted {
                return Err(e);
            }
        }
        if fds[1].revents & libc::POLLIN == 0 {
            return Ok(false);
        }
        while self.socket.recv(&mut [0]).is_ok() {}
        Ok(true)
    }
}
impl Drop for Wake {
    fn drop(&mut self) {
        if self
            .path
            .symlink_metadata()
            .is_ok_and(|meta| meta.ino() == self.inode)
        {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(root: &std::path::Path) -> (Paths, ServerIdentity) {
        let paths = Paths {
            state_dir: root.join("tmux-agent-workbench"),
            runtime_dir: root.into(),
            cache_dir: root.into(),
            config_dir: root.into(),
        };
        let server = ServerIdentity::from_socket(root.join("first")).unwrap();
        (paths, server)
    }

    #[test]
    fn independent_edits_merge_in_sqlite_and_stay_server_local() {
        let root = tempfile::tempdir().unwrap();
        let (paths, server) = fixture(root.path());
        let dir = paths.state_dir.join("sqlite-v1");
        std::fs::create_dir_all(&dir).unwrap();
        let db = rusqlite::Connection::open(dir.join("state.sqlite")).unwrap();
        db.execute_batch("CREATE TABLE documents(path TEXT PRIMARY KEY,body TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 1);PRAGMA user_version=1;").unwrap();
        let first = Store::new(&paths, &server);
        let second = Store::new(&paths, &server);
        assert!(second.read().unwrap().folded.is_empty());
        first
            .change(|s| {
                s.folded.insert("工作台".into());
            })
            .unwrap();
        second
            .change(|s| {
                s.teams.insert("team-a".into(), true);
                s.pins_collapsed = true;
            })
            .unwrap();
        let actual = first.read().unwrap();
        assert!(
            actual.folded.contains("工作台") && actual.pins_collapsed && actual.teams["team-a"]
        );
        assert!(!first.0.exists());
        let other = ServerIdentity::from_socket(root.path().join("second")).unwrap();
        assert!(Store::new(&paths, &other).read().unwrap() == Expansion::default());
    }

    #[test]
    fn wake_is_targeted_and_coalesces_a_burst() {
        let root = tempfile::tempdir().unwrap();
        let (paths, server) = fixture(root.path());
        let first = Wake::listen(&paths, &server, "@1").unwrap();
        let second = Wake::listen(&paths, &server, "@2").unwrap();
        for _ in 0..3 {
            foreground(&paths, &server, "@2");
        }
        assert!(!first.wait(Duration::ZERO).unwrap());
        assert!(second.wait(Duration::ZERO).unwrap());
        assert!(!second.wait(Duration::ZERO).unwrap());
        drop(second);
        assert!(!address(&paths, &server, "@2").exists());
    }
}
