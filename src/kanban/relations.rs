//! Store each undirected relation once, on the authoritative board host.
use super::*;

pub(super) fn relation_path(board: &Path) -> PathBuf {
    // Older cores rewrite the task file. Keep the edges in a separate file so
    // those writes, including a rollback, cannot discard them.
    board.with_file_name("relations.json")
}

type Edges = BTreeSet<(u64, u64)>;

fn card_nodes(task: &Task) -> BTreeSet<&str> {
    let mut nodes = BTreeSet::new();
    if let Some(owner) = &task.owner {
        nodes.insert(owner.node.as_deref().unwrap_or("local"));
    }
    if let Some(executor) = &task.executor {
        nodes.insert(executor.node.as_deref().unwrap_or("local"));
    }
    if nodes.is_empty() {
        nodes.insert("local");
    }
    nodes
}

pub(super) fn read(
    path: &Path,
    board: &State,
    actor: &Actor,
    id: u64,
) -> Result<Vec<Value>, String> {
    let edges: Edges = state_file::read(&relation_path(path))?;
    let mut related = Vec::new();
    for (left, right) in edges {
        let other = if id == left {
            right
        } else if id == right {
            left
        } else {
            continue;
        };
        if let Some(task) = board.tasks.get(&other) {
            if task.visible(actor) {
                related.push(json!({
                    "id": other, "title": task.title, "state": task.state,
                    "nodes": card_nodes(task), "executionNode": task.execution_node(),
                }));
            }
        } else if let Some(task) = board.deleted.get(&other) {
            if task.visible(actor) {
                related.push(json!({ "id": other, "missing": true, "nodes": card_nodes(task) }));
            }
        } else if actor.role == ActorRole::Observer && actor.node.is_none() {
            related.push(json!({ "id": other, "missing": true }));
        }
    }
    Ok(related)
}

pub(super) fn change(
    path: &Path,
    actor: Option<&Actor>,
    id: u64,
    target: u64,
    linked: bool,
) -> Result<Value, String> {
    if id == 0 || target == 0 || id == target {
        return Err("choose two different tasks".into());
    }
    // Hold the existing board lock while checking both endpoints. Deletes,
    // reassignments and relation edits are ordered even with an older core.
    let _board_lock = state_file::lock(&path.with_extension("lock"))?;
    let board: State = state_file::read(path)?;
    let task = board
        .tasks
        .get(&id)
        .filter(|task| actor.is_none_or(|actor| task.visible(actor)))
        .ok_or("task not found")?;
    if let Some(actor) = actor
        && !(task.primary(actor)
            || task.secondary(actor)
            || actor.role == ActorRole::Inbox && actor.node.is_none())
    {
        return Err("you cannot edit this task's relations".into());
    }
    let other = board.tasks.get(&target);
    if linked && other.is_none()
        || actor.is_some_and(|actor| {
            !other
                .or_else(|| board.deleted.get(&target))
                .is_some_and(|task| task.visible(actor))
        })
    {
        return Err("related task not found".into());
    }
    let pair = (id.min(target), id.max(target));
    let changed = state_file::update(&relation_path(path), |edges: &mut Edges| {
        Ok(if linked {
            edges.insert(pair)
        } else {
            edges.remove(&pair)
        })
    })?;
    Ok(json!({ "changed": changed }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relations_survive_task_edits_and_scoped_readers_only_see_visible_cards() {
        let directory = tempfile::tempdir().unwrap();
        let paths = Paths {
            config_dir: directory.path().join("config"),
            state_dir: directory.path().join("state"),
            cache_dir: directory.path().join("cache"),
            runtime_dir: directory.path().join("runtime"),
        };
        let path = board_path(&paths);
        let actor = Actor {
            role: ActorRole::Owner,
            direction: Some(Uuid::new_v4()),
            thread: Some(Uuid::new_v4()),
            title: "Owner".into(),
            node: Some("peer".into()),
        };
        let owner = Owner {
            direction: actor.direction.unwrap(),
            name: actor.title.clone(),
            session: String::new(),
            node: actor.node.clone(),
        };
        let assigned = |title| {
            create_task(
                &path,
                &actor,
                title,
                "Details",
                None,
                Some((owner.clone(), None)),
            )
            .unwrap()
            .id
        };
        let first = assigned("First");
        let second = assigned("Second");
        let local = create_operator_task(&paths, "Local", "Details", Uuid::new_v4()).unwrap()["id"]
            .as_u64()
            .unwrap();
        let show = |id, actor: Actor| {
            run_as(
                &paths,
                Command::Show { id },
                actor,
                None,
                Default::default(),
            )
            .unwrap()
            .get("relatedTasks")
            .cloned()
            .unwrap_or_else(|| json!([]))
        };
        let relate = |id, target, remove| {
            run_as(
                &paths,
                Command::Relate { id, target, remove },
                actor.clone(),
                None,
                Default::default(),
            )
        };
        assert_eq!(show(first, actor.clone()), json!([]));
        assert!(relate(first, first, false).is_err());
        assert!(relate(first, local, false).is_err());
        assert_eq!(relate(first, second, false).unwrap()["changed"], true);
        assert_eq!(relate(second, first, false).unwrap()["changed"], false);
        change(&path, None, local, first, true).unwrap();
        assert_eq!(show(first, actor.clone())[0]["title"], "Second");
        assert_eq!(show(first, actor.clone()).as_array().unwrap().len(), 1);
        assert_eq!(show(second, actor.clone())[0]["id"], first);
        assert_eq!(show(local, Actor::observer())[0]["id"], first);

        edit(&path, second, 1, None, |task| {
            task.state = Status::Done;
            Ok(true)
        })
        .unwrap();
        assert_eq!(show(first, actor.clone())[0]["state"], "done");
        delete_operator_task(&paths, second).unwrap();
        let deleted = &show(first, actor.clone())[0];
        assert_eq!(deleted["missing"], true);
        assert!(deleted.get("title").is_none());
        assert!(relate(first, second, false).is_err());
        assert_eq!(relate(first, second, true).unwrap()["changed"], true);
        assert_eq!(relate(first, second, true).unwrap()["changed"], false);
        assert_eq!(show(first, actor), json!([]));
    }

    #[test]
    fn simultaneous_edge_updates_preserve_independent_edits() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("tasks.json");
        for id in 1..=4 {
            create_task(
                &path,
                &Actor::observer(),
                &format!("Task {id}"),
                "Details",
                None,
                None,
            )
            .unwrap();
        }
        change(&path, None, 1, 2, true).unwrap();
        let barrier = std::sync::Barrier::new(4);
        std::thread::scope(|scope| {
            for (id, target, linked) in [(2, 1, false), (1, 3, true), (1, 4, true), (4, 1, true)] {
                let (path, barrier) = (&path, &barrier);
                scope.spawn(move || {
                    barrier.wait();
                    change(path, None, id, target, linked).unwrap();
                });
            }
        });
        let board: State = state_file::read(&path).unwrap();
        let visible = read(&path, &board, &Actor::observer(), 1).unwrap();
        assert_eq!(
            visible
                .iter()
                .map(|task| task["id"].as_u64().unwrap())
                .collect::<Vec<_>>(),
            [3, 4]
        );
        assert!(board.tasks.values().all(|task| task.revision == 1));
    }
}
