use super::*;
type Labels = BTreeMap<u64, BTreeSet<String>>;
pub(super) fn read(path: &Path) -> Result<Labels, String> {
    state_file::read(&path.with_file_name("topics.json"))
}
pub(super) fn set(
    path: &Path,
    id: u64,
    revision: u64,
    actor: &Actor,
    labels: Vec<String>,
) -> Result<Task, String> {
    let labels = labels
        .into_iter()
        .map(|label| text(&label, 64, "a topic"))
        .collect::<Result<BTreeSet<_>, _>>()?;
    edit(path, id, revision, None, |task| {
        state_file::update(&path.with_file_name("topics.json"), |all: &mut Labels| {
            if labels.is_empty() {
                all.remove(&id);
            } else {
                all.insert(id, labels.clone());
            }
            Ok(())
        })?;
        task.record(actor, "topics", Some(json!(labels).to_string()));
        Ok(true)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn peers_claim_multiple_cards_and_verify_without_an_owner() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = Paths {
            config_dir: tmp.path().join("config"),
            state_dir: tmp.path().join("state"),
            cache_dir: tmp.path().join("cache"),
            runtime_dir: tmp.path().join("run"),
        };
        let agent = Actor {
            role: ActorRole::Agent,
            thread: Some(Uuid::new_v4()),
            direction: None,
            title: "Inbox".into(),
            node: None,
        };
        let run = |cmd: Value| {
            run_as(
                &paths,
                serde_json::from_value(cmd).unwrap(),
                agent.clone(),
                None,
                Default::default(),
            )
        };
        for (id, title) in [
            (1, "small change"),
            (2, "只读调研权限，不执行批量清理"),
            (3, "device check"),
        ] {
            create_operator_task(&paths, title, "details", Uuid::new_v4()).unwrap();
            let claimed = run(json!({"command":"claim","id":id,"revision":1})).unwrap();
            assert!(claimed["owner"].is_null());
            assert_eq!(claimed["assignee"]["thread"], json!(agent.thread));
        }
        let label = json!({"command":"topics","id":1,"revision":2,"labels":["build","ci","ci"]});
        assert_eq!(run(label.clone()).unwrap()["topic"], json!(["build", "ci"]));
        assert!(run(label).is_err());
        let page =
            run(json!({"command":"list","topic":"ci","limit":50,"unreviewed":false})).unwrap();
        assert_eq!(page["tasks"].as_array().unwrap().len(), 1);
        assert!(
            run(json!({"command":"update","id":1,"revision":3,"state":"done","note":"ok"}))
                .is_err()
        );
        let close = |id, revision| {
            run(
                json!({"command":"update","id":id,"revision":revision,"state":"done","verification":"E2E /health passed on deployed build","routine":false,"reflect":false}),
            )
        };
        let directory = paths.state_dir.join("confirmations/other-socket");
        std::fs::create_dir_all(&directory).unwrap();
        let key = Uuid::new_v4().to_string();
        let pending = json!({key.clone():{"id": key, "taskId": 1, "title":"Check", "message":"Check", "createdAt":1, "participants":[]}});
        std::fs::write(directory.join("board.json"), pending.to_string()).unwrap();
        assert_eq!(close(1, 3).unwrap_err(), "pending user confirmation");
        std::fs::write(directory.join("board.json"), "{}").unwrap();
        assert_eq!(close(2, 2).unwrap()["state"], "done");
        run(json!({"command":"update","id":3,"revision":2,"requiresUser":true,"note":"needs physical device"})).unwrap();
        assert!(close(3, 3).is_err());
        let at = now();
        let approval = json!({key.clone():{"id": key, "taskId": 3, "title":"Check", "message":"Check", "createdAt":at, "participants":[],
            "resolution":{"from":{"thread":"agent","title":"Agent"},"message":"/approve","byOperator":true,"at":at,"awaitingDelivery":[]}}});
        std::fs::write(directory.join("board.json"), approval.to_string()).unwrap();
        assert_eq!(close(3, 3).unwrap()["state"], "done");
        assert_eq!(
            close(1, 3).unwrap()["verification"],
            "E2E /health passed on deployed build"
        );
        assert!(run(json!({"command":"update","id":1,"revision":4,"state":"todo"})).is_err());
        let board: State = state_file::read(&board_path(&paths)).unwrap();
        assert_eq!(board.tasks[&1].revision, 4);
        let mut reopened = board.tasks[&1].clone();
        assert!(reopened.verification().is_some());
        reopened.state = Status::Todo;
        assert!(reopened.verification().is_none());
    }
}
