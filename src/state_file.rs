//! Atomic, process-safe state files for Workbench commands.
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::Path;

use fs2::FileExt;
use serde::{Serialize, de::DeserializeOwned};
use uuid::Uuid;

pub(crate) fn lock(path: &Path) -> Result<File, String> {
    lock_with(path, FileExt::lock_exclusive)
}

pub(crate) fn try_lock(path: &Path) -> Result<File, String> {
    lock_with(path, FileExt::try_lock_exclusive)
}

fn lock_with(path: &Path, acquire: impl FnOnce(&File) -> io::Result<()>) -> Result<File, String> {
    if let Some(parent) = path.parent() {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)
            .map_err(|error| error.to_string())?;
    }
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .open(path)
        .map_err(|error| error.to_string())?;
    acquire(&file).map_err(|error| error.to_string())?;
    Ok(file)
}

pub(crate) fn read<T: DeserializeOwned + Default>(path: &Path) -> Result<T, String> {
    match crate::state_db::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| error.to_string()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(T::default()),
        Err(error) => Err(error.to_string()),
    }
}

pub(crate) fn update<T: DeserializeOwned + Serialize + Default, R>(
    path: &Path,
    change: impl FnOnce(&mut T) -> Result<R, String>,
) -> Result<R, String> {
    let guard = lock(&path.with_extension("lock"))?;
    update_locked(path, &guard, change)
}

pub(crate) fn update_locked<T: DeserializeOwned + Serialize + Default, R>(
    path: &Path,
    _guard: &File,
    change: impl FnOnce(&mut T) -> Result<R, String>,
) -> Result<R, String> {
    let mut state = read(path)?;
    let result = change(&mut state)?;
    let bytes = serde_json::to_vec(&state).map_err(|e| e.to_string())?;
    if crate::state_db::save(path, &bytes).map_err(|e| e.to_string())? {
        return Ok(result);
    }
    let directory = path.parent().ok_or("state directory unavailable")?;
    let temporary = directory.join(format!(".{}.tmp", Uuid::new_v4()));
    let save = (|| -> io::Result<()> {
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&temporary)?;
        file.write_all(&bytes)?;
        file.flush()?;
        file.sync_all()?;
        fs::rename(&temporary, path)?;
        File::open(directory)?.sync_all()?;
        Ok(())
    })();
    if let Err(error) = save {
        let _ = fs::remove_file(temporary);
        return Err(error.to_string());
    }
    Ok(result)
}
