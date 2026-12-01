//! The pinned Agent order shared by all views of one tmux server.
use crate::{paths::Paths, server::ServerIdentity, state_file};
use std::path::PathBuf;

fn path(paths: &Paths, server: &ServerIdentity) -> PathBuf {
    paths
        .state_dir
        .join("sidebar-pin-orders")
        .join(format!("{}.json", server.key))
}

pub(crate) fn read(paths: &Paths, server: &ServerIdentity) -> Result<Option<Vec<String>>, String> {
    state_file::read(&path(paths, server))
}

fn valid_key(key: &str) -> bool {
    if let Some(thread) = key.strip_prefix("thread/") {
        return thread.len() == 36 && uuid::Uuid::parse_str(thread).is_ok();
    }
    key.strip_prefix("pane/").is_some_and(|pane| {
        let fields: Vec<_> = pane.split('.').collect();
        fields.len() == 4 && fields.iter().all(|field| field.parse::<u64>().is_ok())
    })
}

pub fn seed(paths: &Paths, server: &ServerIdentity, order: &str) -> Result<Vec<String>, String> {
    let order: Vec<String> = serde_json::from_str(order).map_err(|error| error.to_string())?;
    if order.iter().any(|key| !valid_key(key)) {
        return Err("invalid pinned Agent order".into());
    }
    state_file::update(&path(paths, server), |saved: &mut Option<Vec<String>>| {
        Ok(saved.get_or_insert(order).clone())
    })
}

pub fn move_pin(
    paths: &Paths,
    server: &ServerIdentity,
    active: &str,
    source: &str,
    target: &str,
    before: bool,
) -> Result<(), String> {
    let active: Vec<String> = serde_json::from_str(active).map_err(|error| error.to_string())?;
    let active_set: std::collections::HashSet<_> = active.iter().map(String::as_str).collect();
    if active.len() != active_set.len() || active.iter().any(|key| !valid_key(key)) {
        return Err("invalid pinned Agent order".into());
    }
    if source == target || !active_set.contains(source) || !active_set.contains(target) {
        return Err("pinned Agents changed".into());
    }
    state_file::update(&path(paths, server), |saved: &mut Option<Vec<String>>| {
        let mut order = saved.take().unwrap_or_default();
        for key in active {
            if !order.contains(&key) {
                order.push(key);
            }
        }
        let from = order.iter().position(|key| key == source).unwrap();
        let moved = order.remove(from);
        let to = order.iter().position(|key| key == target).unwrap();
        order.insert(to + usize::from(!before), moved);
        *saved = Some(order);
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_order_is_seeded_once_and_moves_keep_other_pins() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths {
            state_dir: dir.path().into(),
            config_dir: dir.path().into(),
            cache_dir: dir.path().into(),
            runtime_dir: dir.path().into(),
        };
        let server = ServerIdentity::from_socket(dir.path().join("tmux")).unwrap();
        let another = ServerIdentity::from_socket(dir.path().join("another")).unwrap();
        let [alpha, bravo, charlie, absent] = [
            "pane/1.2.3.4",
            "pane/1.2.4.5",
            "pane/1.2.5.6",
            "pane/1.2.6.7",
        ];
        let list = |keys: &[&str]| serde_json::to_string(keys).unwrap();

        assert_eq!(read(&paths, &server).unwrap(), None);
        assert_eq!(
            seed(&paths, &server, &list(&[bravo, absent, alpha])).unwrap(),
            [bravo, absent, alpha]
        );
        let active = list(&[alpha, bravo, charlie]);
        move_pin(&paths, &server, &active, charlie, bravo, true).unwrap();
        assert_eq!(
            seed(&paths, &server, &list(&[alpha, bravo])).unwrap(),
            [charlie, bravo, absent, alpha]
        );
        move_pin(&paths, &server, &active, charlie, alpha, false).unwrap();
        assert!(move_pin(&paths, &server, &active, bravo, absent, true).is_err());
        assert_eq!(
            read(&paths, &server).unwrap().unwrap(),
            [bravo, absent, alpha, charlie]
        );
        assert_eq!(read(&paths, &another).unwrap(), None);
    }
}
