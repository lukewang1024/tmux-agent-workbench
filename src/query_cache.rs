//! One bounded slot per projection. The caller owns the scope (server or
//! workspace) and holds the lock while publishing. Never cache authorization.
use std::{
    fs, io,
    os::unix::fs::MetadataExt,
    path::Path,
    sync::atomic::{AtomicU64, Ordering::Relaxed},
    time::{Duration, Instant, SystemTime},
};

pub(crate) const SNAPSHOT: Duration = Duration::from_secs(3);
static HITS: AtomicU64 = AtomicU64::new(0);
static MISSES: AtomicU64 = AtomicU64::new(0);
pub(crate) fn counters() -> [u64; 2] {
    [HITS.load(Relaxed), MISSES.load(Relaxed)]
}

#[derive(PartialEq)]
pub(crate) enum Revision {
    Database(u64),
    File(u64, SystemTime, u64),
    Missing,
}
fn revision(path: &Path) -> io::Result<Revision> {
    if let Some(rev) = crate::state_db::version(path)? {
        return Ok(Revision::Database(rev));
    }
    match fs::metadata(path) {
        Ok(m) => Ok(Revision::File(m.ino(), m.modified()?, m.len())),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Revision::Missing),
        Err(e) => Err(e),
    }
}
pub(crate) struct Slot<T>(Option<(T, Option<Revision>, Option<Instant>)>);
impl<T> Default for Slot<T> {
    fn default() -> Self {
        Self(None)
    }
}
impl<T> Slot<T> {
    fn get(&self, version: Option<&Revision>) -> Option<&T> {
        let hit = self.0.as_ref().filter(|(_, v, expiry)| {
            v.as_ref() == version && expiry.is_none_or(|d| Instant::now() < d)
        });
        if hit.is_some() { &HITS } else { &MISSES }.fetch_add(1, Relaxed);
        hit.map(|(value, ..)| value)
    }
    pub(crate) fn snapshot(&self) -> Option<&T> {
        self.get(None)
    }
    pub(crate) fn publish(&mut self, sampled: Instant, value: T) {
        if sampled.elapsed() < SNAPSHOT {
            self.0 = Some((value, None, Some(sampled + SNAPSHOT)))
        }
    }
    pub(crate) fn read(
        &mut self,
        path: &Path,
        load: impl FnOnce() -> Result<T, String>,
    ) -> Result<&T, String> {
        let rev = revision(path).map_err(|e| e.to_string())?;
        if self.get(Some(&rev)).is_none() {
            self.0 = Some((load()?, Some(rev), None));
        }
        Ok(&self.0.as_ref().expect("loaded").0)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn replaced_files_and_failed_loads_never_reuse_old_data() {
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path().join("tasks.json");
        let mut slot = Slot::default();
        assert_eq!(*slot.read(&p, || Ok(1)).unwrap(), 1);
        assert_eq!(*slot.read(&p, || panic!()).unwrap(), 1);
        fs::write(&p, b"{}").unwrap();
        assert!(slot.read(&p, || Err("failed".into())).is_err());
        assert_eq!(*slot.read(&p, || Ok(2)).unwrap(), 2);
        slot.publish(Instant::now() - SNAPSHOT, 3);
        assert!(slot.snapshot().is_none());
    }
}
