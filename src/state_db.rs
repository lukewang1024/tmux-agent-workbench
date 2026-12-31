//! SQLite is activated by publishing a prepared private directory. Never
//! create a blank DB, or silently read an old file if an active DB fails.
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde_json::value::RawValue;
use std::{
    cell::RefCell,
    collections::BTreeMap,
    io,
    path::{Path, PathBuf},
    time::Duration,
};

thread_local! {
    static CONNECTION: RefCell<Option<(PathBuf, Connection)>> = const {RefCell::new(None)};
}

fn location(path: &Path) -> Option<(PathBuf, &str)> {
    let root = path
        .ancestors()
        .find(|p| p.file_name().is_some_and(|s| s == "tmux-agent-workbench"))?;
    let key = path.strip_prefix(root).ok()?.to_str()?;
    let prefix = key.split('/').next()?;
    if !matches!(
        prefix,
        "kanban"
            | "servers"
            | "confirmations"
            | "sidebar-pin-orders"
            | "sidebar-expansion"
            | "auto-split"
            | "manager"
            | "executor-sessions"
            | "executor-activity"
            | "direction-reports"
            | "agent-rules"
            | "directions"
            | "agent-switch"
            | "sidebar-view"
            | "sidebar-agent-sort"
            | "codex-menu-fast.json"
            | "codex-menu-permission.json"
            | "agent-permission.json"
            | "agent-cli-permissions.json"
            | "dispatch-models.json"
            | "last-agent-launch.json"
            | "last-direction-launch.json"
            | "last-executor-launch.json"
    ) {
        return None;
    }
    if prefix == "directions"
        && !(key.ends_with("/launch-profile.json")
            || key.ends_with("/native-antigravity-owner.json")
            || key.ends_with("-executor-close-guard.json"))
    {
        return None;
    }
    if prefix == "agent-switch" && key.split('/').count() != 3 {
        return None;
    }
    let dir = root.join("sqlite-v1");
    match dir.try_exists() {
        Ok(false) => None,
        _ => Some((dir.join("state.sqlite"), key)),
    }
}

fn with_db<T>(
    path: &Path,
    f: impl FnOnce(&mut Connection, &str) -> io::Result<T>,
) -> io::Result<Option<T>> {
    let Some((file, key)) = location(path) else {
        return Ok(None);
    };
    CONNECTION.with_borrow_mut(|slot| {
        if slot.as_ref().is_none_or(|(p, _)| p != &file) {
            let db = Connection::open_with_flags(
                &file,
                OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
            .map_err(io::Error::other)?;
            db.busy_timeout(Duration::from_secs(5))
                .map_err(io::Error::other)?;
            db.execute_batch(
                "PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA mmap_size=67108864;",
            )
            .map_err(io::Error::other)?;
            if db
                .query_row("PRAGMA user_version", [], |r| r.get::<_, u32>(0))
                .map_err(io::Error::other)?
                != 1
            {
                return Err(io::Error::other("incompatible Workbench database"));
            }
            *slot = Some((file, db));
        }
        f(&mut slot.as_mut().unwrap().1, key).map(Some)
    })
}

// The SQLite board may have no corresponding directory after migration.
pub(crate) fn confirmation_boards(root: &Path) -> io::Result<Option<Vec<String>>> {
    with_db(&root.join("confirmations"), |db, _| {
        let mut stmt = db.prepare("SELECT CAST(body AS TEXT) FROM documents WHERE path GLOB 'confirmations/*/board.json'").map_err(io::Error::other)?;
        stmt.query_map([], |row| row.get(0))
            .map_err(io::Error::other)?
            .collect::<rusqlite::Result<Vec<String>>>()
            .map_err(io::Error::other)
    })
}

pub fn version(path: &Path) -> io::Result<Option<u64>> {
    with_db(path, |db, key| {
        db.query_row("SELECT revision FROM documents WHERE path=?", [key], |r| {
            r.get(0)
        })
        .optional()
        .map(|v| v.unwrap_or(0))
        .map_err(io::Error::other)
    })
}

// Keep header and rows on a single WAL snapshot. Copy each card once, avoiding
// SQLite string concatenation, UTF-8 length scans and whole-board SQL values.
type BoardRows = (Vec<u8>, Vec<(u64, Vec<u8>)>);
pub(crate) fn board_rows(path: &Path) -> io::Result<Option<BoardRows>> {
    with_db(path, |db, key| {
        let tx = db.transaction().map_err(io::Error::other)?;
        let mut header = body(&tx, key)?;
        if header.pop() != Some(b'}') {
            return Err(io::Error::other("invalid board header"));
        }
        header.extend_from_slice(br#","tasks":{}}"#);
        let mut query = tx
            .prepare_cached("SELECT id,body FROM cards")
            .map_err(io::Error::other)?;
        let rows = query
            .query_map([], |r| Ok((r.get(0)?, r.get_ref(1)?.as_bytes()?.to_vec())))
            .map_err(io::Error::other)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(io::Error::other)?;
        Ok((header, rows))
    })
}

fn body(db: &Connection, key: &str) -> io::Result<Vec<u8>> {
    db.query_row("SELECT body FROM documents WHERE path=?", [key], |r| {
        Ok(r.get_ref(0)?.as_bytes()?.to_vec())
    })
    .optional()
    .map_err(io::Error::other)?
    .ok_or_else(|| io::ErrorKind::NotFound.into())
}

pub fn read(path: impl AsRef<Path>) -> io::Result<Vec<u8>> {
    use std::io::Write;
    let path = path.as_ref();
    if path.ends_with("kanban/tasks.json") {
        if let Some((mut header, rows)) = board_rows(path)? {
            header.truncate(header.len() - 2);
            header.reserve(rows.iter().map(|(_, v)| v.len() + 16).sum());
            for (n, (id, card)) in rows.into_iter().enumerate() {
                if n > 0 {
                    header.push(b',');
                }
                write!(header, "\"{id}\":")?;
                header.extend_from_slice(&card);
            }
            header.extend_from_slice(b"}}");
            return Ok(header);
        }
        return std::fs::read(path);
    }
    with_db(path, |db, key| body(db, key))?.map_or_else(|| std::fs::read(path), Ok)
}

fn store_cards(tx: &rusqlite::Transaction, raw: &str) -> io::Result<(String, bool)> {
    let mut board: BTreeMap<String, &RawValue> = serde_json::from_str(raw)?;
    let tasks = board
        .remove("tasks")
        .ok_or_else(|| io::Error::other("missing tasks"))?;
    let mut cards: BTreeMap<u64, &RawValue> = serde_json::from_str(tasks.get())?;
    let mut removed = Vec::new();
    {
        let mut query = tx
            .prepare_cached("SELECT id,body FROM cards")
            .map_err(io::Error::other)?;
        let mut rows = query.query([]).map_err(io::Error::other)?;
        while let Some(row) = rows.next().map_err(io::Error::other)? {
            let id = row.get::<_, u64>(0).map_err(io::Error::other)?;
            if let Some(card) = cards.get(&id) {
                let old = row
                    .get_ref(1)
                    .map_err(io::Error::other)?
                    .as_bytes()
                    .map_err(io::Error::other)?;
                if card.get().as_bytes() == old {
                    cards.remove(&id);
                }
            } else {
                removed.push(id);
            }
        }
    }
    let changed = !removed.is_empty() || !cards.is_empty();
    for id in removed {
        tx.execute("DELETE FROM cards WHERE id=?", [id])
            .map_err(io::Error::other)?;
    }
    let mut stmt=tx.prepare_cached("INSERT INTO cards(id,body) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body").map_err(io::Error::other)?;
    for (id, card) in cards {
        stmt.execute(params![id, card.get()])
            .map_err(io::Error::other)?;
    }
    Ok((serde_json::to_string(&board)?, changed))
}

pub fn save(path: &Path, bytes: &[u8]) -> io::Result<bool> {
    let result = with_db(path, |db, key| {
        let raw = std::str::from_utf8(bytes).map_err(io::Error::other)?;
        let tx = db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(io::Error::other)?;
        let header;
        let (data, changed) = if key == "kanban/tasks.json" {
            let (h, changed) = store_cards(&tx, raw)?;
            header = h;
            (header.as_str(), changed)
        } else {
            (raw, false)
        };
        let sql = "INSERT INTO documents(path,body) VALUES(?,?) ON CONFLICT(path) DO UPDATE SET body=excluded.body,revision=revision+1 WHERE body<>excluded.body OR ?";
        tx.execute(sql, params![key, data, changed])
            .map_err(io::Error::other)?;
        tx.commit().map_err(io::Error::other)
    })?;
    Ok(result.is_some())
}

pub fn write(path: PathBuf, text: &str) -> io::Result<()> {
    if save(&path, text.as_bytes())? {
        Ok(())
    } else {
        std::fs::write(path, text)
    }
}

pub fn remove(path: &Path) -> io::Result<()> {
    with_db(path, |db, key| {
        db.execute("DELETE FROM documents WHERE path=?", [key])
            .map(|_| ())
            .map_err(io::Error::other)
    })?
    .map_or_else(|| std::fs::remove_file(path), Ok)
}
pub fn exists(path: &Path) -> io::Result<bool> {
    match version(path)? {
        Some(rev) => Ok(rev > 0),
        None => path.try_exists(),
    }
}
