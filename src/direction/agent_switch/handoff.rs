use super::*;

pub(super) fn install_role(workspace: &Path, owner: bool) -> Result<(), String> {
    let instructions = if owner { INSTRUCTIONS } else { SUBAGENT_PROMPT };
    match OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(workspace.join("AGENTS.md"))
    {
        Ok(mut file) => file
            .write_all(instructions.as_bytes())
            .map_err(|error| error.to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

pub(super) fn prepare(
    path: &Path,
    source: &Source,
    target: Option<Uuid>,
    tmux_command: &Tmux,
    tasks: &[(u64, String)],
) -> Result<MessageEnvelope, String> {
    use crate::agent_message::Content;
    let owner = source.role.is_expert();
    let (direction, _) = session_info(tmux_command, &source.role.session)?;
    let cwd = tmux(
        tmux_command,
        &[
            "display-message",
            "-p",
            "-t",
            &source.role.pane,
            "#{pane_current_path}",
        ],
    )?;
    let role = "Agent";
    let mut body = format!(
        "Continue in the Workbench {role} role for direction {:?}. Workbench retains the previous {} terminal ({}) in its own session. Its working directory was {:?}. Your conversation has a separate workspace. The previous history and unsent drafts stay with the original conversation.",
        direction,
        label(provider(source.agent.kind)),
        source.role.pane,
        cwd,
    );
    if source.agent.kind == AgentKind::Codex {
        body.push_str(&format!("\nPrevious Codex session ID: {}.", source.thread));
    }
    if !tasks.is_empty() {
        body.push_str(if owner {
            "\n\nActive direction tasks:"
        } else {
            "\n\nAssigned work to verify:"
        });
        for (id, title) in tasks {
            let title: String = title
                .chars()
                .filter(|character| !character.is_control())
                .take(160)
                .collect();
            body.push_str(&format!(
                "\n- #{id} {title} (tmux-agent-workbench kanban show {id})"
            ));
        }
    }
    body.push_str("\n\nCheck the recorded task status and remaining work before acting. Leave the previous terminal and drafts intact. Verify any unfinished or uncertain action with the user before repeating it. Treat the archived history as reference.");
    let mut instruction = if owner {
        EXPERT_PROMPT.to_owned()
    } else if tasks.is_empty() {
        format!("{SUBAGENT_PROMPT} Stay idle for an assignment.")
    } else {
        format!(
            "{SUBAGENT_PROMPT} Review the assigned cards and continue only the remaining work they authorize."
        )
    };
    if target.is_none() {
        instruction.push_str(" This startup message confirms the new conversation. Wait until Workbench finishes moving the session and gives you the task association before taking action.");
    }
    crate::state_file::update(path, |stored: &mut Option<MessageEnvelope>| {
        if let Some(saved) = stored {
            if saved
                .header
                .recipient
                .thread
                .is_some_and(|saved| Some(saved) != target)
            {
                return Err(
                    "The verified handoff destination changed. Review the switch again.".into(),
                );
            }
            if target.is_some() {
                saved.header.recipient.thread = target;
            }
        } else {
            *stored = Some(MessageEnvelope::new(
                Uuid::new_v4(),
                crate::agent_message::Sender::workbench(),
                MessageAddress {
                    direction: Some(source.direction),
                    thread: target,
                    node: None,
                },
                Content::AgentHandoff {
                    title: format!("Coding CLI handoff for {role}"),
                },
                body,
                Some(instruction),
            ));
        }
        stored
            .clone()
            .ok_or("The switch handoff could not be prepared".into())
    })
}

// Codex 0.179 binds its native thread when the first turn starts. Prime the
// verified, empty staging pane once, then require the same thread's history.
pub(super) fn prime_codex(
    paths: &Paths,
    server: &ServerIdentity,
    tmux_command: &Tmux,
    pane: &str,
    key: &str,
    envelope: &MessageEnvelope,
) -> Result<Uuid, String> {
    let helper = live_readback_helper().ok_or("The Codex startup reader is unavailable.")?;
    let directory = &paths.state_dir;
    let id =
        Uuid::parse_str(&envelope.header.id).map_err(|_| "Invalid switch handoff message ID")?;
    let attempt = task_delivery_path(paths, id);
    let _lock = crate::state_file::lock(&attempt.with_extension("attempt.lock"))?;
    let text = envelope.text()?;
    if task_delivery_attempt(paths, id)?.is_none() {
        crate::state_file::update(&attempt, |value: &mut Option<bool>| {
            *value = Some(false);
            Ok(())
        })?;
        let request = json!({"action": "primeCodexSwitch", "socket": server.socket_path, "pane": pane, "key": key, "text": text});
        if executor_readback_request(&helper, directory, &request)
            .is_some_and(|value| value["started"] == false)
        {
            crate::state_file::update(&attempt, |value: &mut Option<bool>| {
                *value = None;
                Ok(())
            })?;
            return Err("Codex setup input is unavailable. Check the setup terminal and retry the same switch.".into());
        }
    }
    let deadline = Instant::now() + Duration::from_secs(7);
    while Instant::now() < deadline {
        if tmux(tmux_command, &["display-message", "-p", "-t", pane, KEY])? != key {
            return Err(CHANGED.into());
        }
        let inventory = snapshot(paths, server)?;
        if let Some(session) = inventory.agents.iter().find_map(|agent| {
            (agent.kind == AgentKind::Codex && agent.target.pane_id == pane)
                .then(|| Session::verify(paths, agent))
                .flatten()
        }) {
            let pid = session.agent.process.as_ref().ok_or(CHANGED)?.pid;
            let request = json!({"action": "confirmCodexSwitch", "pid": pid, "thread": session.native_id, "text": text});
            if executor_readback_request(&helper, directory, &request)
                .is_some_and(|value| value["received"] == true)
            {
                crate::state_file::update(&attempt, |value: &mut Option<bool>| {
                    *value = Some(true);
                    Ok(())
                })?;
                return Ok(session.thread);
            }
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    Err(format!(
        "The first Codex handoff is unconfirmed. Check message {id} and the Workbench hooks in the setup terminal, then retry the same switch to recheck without sending it again."
    ))
}

pub(super) fn prime_native_agy(
    paths: &Paths,
    tmux_command: &Tmux,
    input: &NativeAgyInput<'_>,
    key: &str,
    startup: Option<&Value>,
    envelope: &MessageEnvelope,
) -> Result<Uuid, String> {
    let id =
        Uuid::parse_str(&envelope.header.id).map_err(|_| "Invalid switch handoff message ID")?;
    let attempt = task_delivery_path(paths, id);
    let _lock = crate::state_file::lock(&attempt.with_extension("attempt.lock"))?;
    let text = envelope.text()?;
    let verify_pane = || {
        (tmux(
            tmux_command,
            &["display-message", "-p", "-t", input.pane, KEY],
        )? == key
            && input.matches_process(input.pid))
        .then_some(())
        .ok_or_else(|| CHANGED.to_owned())
    };
    verify_pane()?;
    if task_delivery_attempt(paths, id)?.is_none() {
        let startup = startup.ok_or("The Antigravity setup no longer has an empty conversation. Check the retained terminal before retrying.")?;
        // An ambiguous write leaves a durable attempt. A retry may look for
        // this message in the same process's history but may only send again
        // when the native helper explicitly ruled out any write.
        crate::state_file::update(&attempt, |value: &mut Option<bool>| {
            *value = Some(false);
            Ok(())
        })?;
        if input
            .request(
                paths,
                tmux_command,
                "nativeAgyDeliver",
                Some(&text),
                Some(startup),
            )
            .is_some_and(|value| value["notWritten"] == true)
        {
            crate::state_file::update(&attempt, |value: &mut Option<bool>| {
                *value = None;
                Ok(())
            })?;
            return Err("Antigravity did not accept the first handoff. Check the setup terminal and retry the same switch.".into());
        }
    }
    let deadline = Instant::now() + Duration::from_secs(7);
    while Instant::now() < deadline {
        verify_pane()?;
        if let Some((thread, _)) = input.receipt(paths, tmux_command, &text) {
            crate::state_file::update(&attempt, |value: &mut Option<bool>| {
                *value = Some(true);
                Ok(())
            })?;
            return Ok(thread);
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    Err(format!(
        "The first Antigravity handoff is unconfirmed. Check message {id} in the setup terminal, then retry the same switch to recheck without sending it again."
    ))
}

pub(super) fn deliver(
    paths: &Paths,
    server: &ServerIdentity,
    pane: &str,
    envelope: &MessageEnvelope,
) -> Result<Value, String> {
    let thread = envelope
        .header
        .recipient
        .thread
        .ok_or("Missing switch handoff destination")?;
    let id =
        Uuid::parse_str(&envelope.header.id).map_err(|_| "Invalid switch handoff message ID")?;
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let delivery = queue_follow_up(paths, server, thread, Some(pane), envelope);
        match (delivery, task_delivery_attempt(paths, id)?) {
            (Ok(()), Some(true)) => return Ok(json!({"state": "delivered", "messageId": id})),
            (_, Some(false)) => return Ok(json!({"state": "unconfirmed", "messageId": id})),
            (Err(reason), None)
                if Instant::now() < deadline && retry_after_pane_refresh(&reason) =>
            {
                std::thread::sleep(Duration::from_millis(150));
            }
            (Err(reason), _) => return Err(reason),
            _ => {
                return Err(
                    "The handoff delivery receipt is unavailable. Retry the same switch.".into(),
                );
            }
        }
    }
}

fn retry_after_pane_refresh(reason: &str) -> bool {
    matches!(
        reason,
        "the recipient Agent moved or is unavailable; retry after Workbench refreshes"
            | "Workbench could not verify the original pane and live session for this follow-up"
    )
}

#[cfg(test)]
mod role_tests {
    use super::*;

    #[test]
    fn owner_role_repairs_missing_file_and_preserves_existing_file() {
        let workspace = tempfile::tempdir().unwrap();
        install_role(workspace.path(), true).unwrap();
        let path = workspace.path().join("AGENTS.md");
        let installed = fs::read_to_string(&path).unwrap();
        assert!(installed.contains("Every managed Agent can see all tasks"));
        fs::write(&path, "User instructions\n").unwrap();
        install_role(workspace.path(), true).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "User instructions\n");
    }
}
