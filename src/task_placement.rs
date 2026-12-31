//! Keep independent interactive agents in separate windows. Session names group
//! task directions; moving a task never changes its process, pane or checkout.
use std::collections::{BTreeMap, HashMap, HashSet};

use crate::model::{ProcessFingerprint, TmuxTarget};
use crate::process::{AgentProcess, ProcessSource, ProcessTree};
use crate::server::ServerIdentity;
use crate::task_title::tmux;
use crate::tmux::Pane;

const SEP: char = '\u{1f}';

pub(crate) fn validate_session(name: &str) -> Result<&str, String> {
    let name = name.trim();
    if name.starts_with(crate::manager_session::SESSION_PREFIX) {
        return Err(
            "the Workbench manager session is reserved and cannot receive task windows".into(),
        );
    }
    if name.is_empty()
        || name.chars().count() > 64
        || name.starts_with('-')
        || name
            .chars()
            .any(|c| c.is_control() || matches!(c, '.' | ':'))
        || name.contains("#{")
        || name.contains("#[")
    {
        return Err("use a session direction (1–64 characters), without dots, colons, controls or tmux formats".into());
    }
    Ok(name)
}

pub(crate) fn target(server: &ServerIdentity, pane: &str) -> Result<TmuxTarget, String> {
    let row = tmux(
        server,
        &[
            "display-message",
            "-p",
            "-t",
            pane,
            "#{session_id}\u{1f}#{session_name}\u{1f}#{window_id}\u{1f}#{window_index}\u{1f}#{window_name}\u{1f}#{pane_id}\u{1f}#{pane_index}",
        ],
    )?;
    let fields: Vec<_> = row.split(SEP).collect();
    if fields.len() != 7 || fields[5] != pane {
        return Err("task pane expired during placement".into());
    }
    Ok(TmuxTarget {
        session_id: fields[0].into(),
        session_name: fields[1].into(),
        window_id: fields[2].into(),
        window_index: fields[3].parse().map_err(|_| "invalid window index")?,
        window_name: fields[4].into(),
        pane_id: fields[5].into(),
        pane_index: fields[6].parse().map_err(|_| "invalid pane index")?,
    })
}

fn clients(
    server: &ServerIdentity,
    panes: &HashSet<String>,
) -> Result<Vec<(String, String)>, String> {
    Ok(tmux(
        server,
        &["list-clients", "-F", "#{client_name}\u{1f}#{pane_id}"],
    )?
    .lines()
    .filter_map(|row| row.split_once(SEP))
    .filter(|(_, pane)| panes.contains(*pane))
    .map(|(client, pane)| (client.into(), pane.into()))
    .collect())
}

fn follow(server: &ServerIdentity, clients: &[(String, String)]) {
    for (client, pane) in clients {
        if let Ok(at) = target(server, pane) {
            // A client can disconnect while a placement is in progress.
            let _ = tmux(
                server,
                &[
                    "switch-client",
                    "-c",
                    client,
                    "-t",
                    &at.session_id,
                    ";",
                    "select-window",
                    "-t",
                    &at.window_id,
                    ";",
                    "select-pane",
                    "-t",
                    pane,
                ],
            );
        }
    }
}

fn handoff_pair(source: &str, left: &str, target: &str, right: &str) -> bool {
    let Some((id, rest)) = left.split_once('|') else {
        return false;
    };
    !id.is_empty() && rest == format!("{target}||") && right == format!("||{id}|{source}")
}

#[test]
fn only_reciprocal_handoff_panes_stay_together() {
    assert!(handoff_pair("%1", "a|%2||", "%2", "||a|%1"));
    assert!(!handoff_pair("%1", "a|%2||", "%2", "||b|%1"));
    assert!(!handoff_pair("%1", "a|%2||", "%3", "||a|%1"));
    assert!(!handoff_pair("%1", "|%2||", "%2", "|||%1"));
}

pub(crate) fn isolate(
    server: &ServerIdentity,
    panes: &[Pane],
    agents: &HashMap<u32, AgentProcess>,
    interactive: &HashSet<u32>,
) -> bool {
    let mut windows = BTreeMap::<&str, Vec<&Pane>>::new();
    for pane in panes
        .iter()
        .filter(|pane| interactive.contains(&pane.root_pid))
    {
        windows
            .entry(&pane.target.window_id)
            .or_default()
            .push(pane);
    }
    let mut changed = false;
    for (window, mut members) in windows.into_iter().filter(|(_, members)| members.len() > 1) {
        // A temporary handoff pair is one task. Split unrelated agents as
        // usual, and never rely on a single stale pane marker.
        if members.len() == 2 {
            let pair = |pane: &Pane| {
                tmux(
                    server,
                    &[
                        "display-message", "-p", "-t", &pane.target.pane_id,
                        "#{@handoff_in_progress}|#{@handoff_target_pane}|#{@handoff_id}|#{@handoff_source_pane}",
                    ],
                ).unwrap_or_default()
            };
            let a = pair(members[0]);
            let b = pair(members[1]);
            if handoff_pair(
                &members[0].target.pane_id,
                &a,
                &members[1].target.pane_id,
                &b,
            ) || handoff_pair(
                &members[1].target.pane_id,
                &b,
                &members[0].target.pane_id,
                &a,
            ) {
                continue;
            }
        }
        // Explicit agent-team layouts own their panes and are not independent tasks.
        if members.iter().any(|pane| {
            tmux(
                server,
                &[
                    "display-message",
                    "-p",
                    "-t",
                    &pane.target.pane_id,
                    "#{@agent_team}",
                ],
            )
            .is_ok_and(|team| !team.is_empty())
        }) {
            continue;
        }
        let owner = tmux(
            server,
            &["show-option", "-wqv", "-t", window, "@workbench_task_title"],
        )
        .ok()
        .and_then(|value| serde_json::from_str::<serde_json::Value>(&value).ok())
        .and_then(|value| {
            let pane = value["owner"]["pane"].as_str()?;
            let expected: ProcessFingerprint =
                serde_json::from_value(value["owner"]["process"].clone()).ok()?;
            members
                .iter()
                .any(|member| {
                    member.target.pane_id == pane
                        && agents[&member.root_pid].fingerprint == expected
                })
                .then(|| pane.to_owned())
        });
        members.sort_by_key(|pane| {
            let process = &agents[&pane.root_pid].fingerprint;
            (
                owner.as_deref() != Some(pane.target.pane_id.as_str()),
                process.started_at_ticks,
                process.pid,
            )
        });
        for pane in members.into_iter().skip(1) {
            let result = (|| {
                let at = target(server, &pane.target.pane_id)?;
                if at.window_id != window {
                    return Ok(());
                }
                let viewers = clients(server, &HashSet::from([at.pane_id.clone()]))?;
                tmux(
                    server,
                    &["break-pane", "-d", "-s", &at.pane_id, "-n", "agent"],
                )?;
                changed = true;
                follow(server, &viewers);
                Ok::<_, String>(())
            })();
            if let Err(error) = result {
                eprintln!(
                    "tmux-agent-workbench: cannot separate agent pane {}: {error}",
                    pane.target.pane_id
                );
            }
        }
    }
    changed
}

pub(crate) fn grouping_source(
    server: &ServerIdentity,
    pane: &str,
    destination: &str,
) -> Result<TmuxTarget, String> {
    let source = target(server, pane)?;
    // Title hooks can outlive an upgrade. Never let their --session hint
    // undo explicit folder placement. User moves use move_checked instead.
    if source.session_name != destination
        && tmux(
            server,
            &[
                "display-message",
                "-p",
                "-t",
                pane,
                "#{?@workbench_agent_folder,1,0}",
            ],
        )? != "0"
    {
        return Err("This Agent already has a folder. Set the title without --session or move it from the sidebar.".into());
    }
    if source.session_name != destination && crate::direction::keeps_direction(server, pane)? {
        return Err("registered Workbench direction members keep their direction".into());
    }
    Ok(source)
}

pub struct AgentMove<'a> {
    pub pane: &'a str,
    pub key: &'a str,
    pub agent: &'a str,
    pub source: &'a str,
    pub destination: &'a str,
    pub direction: &'a str,
    pub handoff: bool,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentHandoff {
    pub id: uuid::Uuid,
    pub source: uuid::Uuid,
    pub source_name: String,
    pub destination: uuid::Uuid,
    pub destination_name: String,
    pub thread: uuid::Uuid,
}

pub fn move_agent(
    paths: &crate::paths::Paths,
    server: &ServerIdentity,
    request: AgentMove<'_>,
) -> Result<(TmuxTarget, Option<AgentHandoff>), String> {
    move_checked(paths, server, request, None)
}

pub(crate) fn move_checked(
    paths: &crate::paths::Paths,
    server: &ServerIdentity,
    request: AgentMove<'_>,
    folder: Option<&str>,
) -> Result<(TmuxTarget, Option<AgentHandoff>), String> {
    let AgentMove {
        pane,
        key,
        agent,
        source,
        destination,
        direction,
        handoff,
    } = request;
    const CHANGED: &str = "the Agent or direction changed; refresh and try again";
    let session_id = |id: &str| {
        id.strip_prefix('$')
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
    };
    if !crate::tmux::valid_pane_id(pane)
        || !session_id(source)
        || !session_id(destination)
        || source == destination
        || (folder.is_none() && uuid::Uuid::parse_str(direction).is_err())
    {
        return Err(CHANGED.into());
    }
    let at = target(server, pane)?;
    if ![source, destination].contains(&at.session_id.as_str())
        || crate::direction::keeps_direction(server, pane)?
    {
        return Err(CHANGED.into());
    }
    let destination_format = if folder.is_some() {
        "#{session_id}|#{@workbench_direction}|#{@workbench_agent_folder}|#{session_grouped}"
    } else {
        "#{session_id}|#{@workbench_direction}"
    };
    if tmux(
        server,
        &[
            "display-message",
            "-p",
            "-t",
            destination,
            destination_format,
        ],
    )? != folder.map_or_else(
        || format!("{destination}|{direction}"),
        |f| format!("{destination}||{f}|0"),
    ) {
        return Err(CHANGED.into());
    }
    let destination_owner = folder
        .is_none()
        .then(|| crate::direction::owner_target(server, destination))
        .transpose()?;
    let source_row = tmux(
        server,
        &[
            "display-message",
            "-p",
            "-t",
            source,
            "#{session_id}|#{@workbench_direction}|#{session_name}",
        ],
    )?;
    let mut fields = source_row.splitn(3, '|');
    if fields.next() != Some(source) {
        return Err(CHANGED.into());
    }
    let source_direction = fields.next().ok_or(CHANGED)?;
    let source_name = fields.next().ok_or(CHANGED)?.to_owned();
    if folder.is_some()
        && (!source_direction.is_empty()
            || source_name.starts_with("Previous Agent ")
            || source_name.starts_with("__workbench_")
            || at.session_id != source)
    {
        return Err(CHANGED.into());
    }
    let prior_direction = if source_direction.is_empty() {
        None
    } else {
        Some((
            uuid::Uuid::parse_str(source_direction).map_err(|_| CHANGED)?,
            source_name,
        ))
    };
    let identity = "#{pid}.#{start_time}.#{s/%//:pane_id}.#{pane_pid}";
    let member_format = format!(
        "#{{pane_id}}|#{{pane_pid}}|#{{pane_dead}}|#{{@pane_role}}|#{{@agent_team}}|#{{@agent_team_role}}|#{{@workbench_direction_subowner}}|{identity}"
    );
    let layout = tmux(
        server,
        &["list-panes", "-t", &at.window_id, "-F", &member_format],
    )?;
    let mut roots = Vec::new();
    let mut pane_ids = HashSet::new();
    let mut root = None;
    for row in layout.lines() {
        let fields: Vec<_> = row.split('|').collect();
        let [id, pid, dead, role, team, team_role, legacy_owner, live_key] = fields.as_slice()
        else {
            return Err(CHANGED.into());
        };
        pane_ids.insert((*id).to_owned());
        if (folder.is_some() && *id != pane && *role != "sidebar")
            || !team.is_empty()
            || !team_role.is_empty()
            || !legacy_owner.is_empty()
            || crate::direction::keeps_direction(server, id)?
        {
            return Err("this Agent belongs to a direction or team that cannot be moved".into());
        }
        if *dead == "0" && *role != "sidebar" {
            let pid = pid.parse::<u32>().map_err(|_| CHANGED)?;
            roots.push(pid);
            if *id == pane && *live_key == key {
                root = Some(pid);
            }
        }
    }
    let root = root.ok_or(CHANGED)?;
    let manifests = crate::manifest::ManifestSet::load(&paths.manifests_dir())
        .map_err(|error| error.to_string())?;
    let processes = ProcessTree::default().agents_for_roots(&roots, &manifests.aliases());
    if processes.len() != 1
        || !processes.get(&root).is_some_and(|process| {
            crate::state_machine::instance_id(pane, &process.fingerprint) == agent
        })
    {
        return Err("the Agent changed or shares its window with another Agent".into());
    }
    let handoff = prior_direction
        .filter(|_| processes[&root].kind == crate::model::AgentKind::Codex)
        .map(|(source_direction, source_name)| {
            if !handoff {
                return Err(
                    "this Executor cannot be moved by a gateway without handoff support".into(),
                );
            }
            crate::direction::owner_target(server, source)?;
            let executor = crate::direction::verified_kanban_executor(paths, server, None, pane)?;
            if !crate::direction::kanban_executor_available(
                paths,
                server,
                executor.direction,
                executor.thread,
            ) {
                return Err(
                    "the Executor needs a unique, available Codex thread before it can move".into(),
                );
            }
            let receipt_prefix = format!(
                "{source}/{destination}/{source_direction}/{direction}/{agent}/{}/",
                executor.thread
            );
            let move_id = if at.session_id == destination {
                tmux(
                    server,
                    &[
                        "show-option",
                        "-wqv",
                        "-t",
                        &at.window_id,
                        "@workbench_agent_move",
                    ],
                )?
                .strip_prefix(&receipt_prefix)
                .and_then(|id| uuid::Uuid::parse_str(id).ok())
                .ok_or(CHANGED)?
            } else {
                uuid::Uuid::new_v4()
            };
            let destination_name = destination_owner
                .as_ref()
                .ok_or(CHANGED)?
                .session_name
                .clone();
            Ok::<_, String>((
                format!("{receipt_prefix}{move_id}"),
                AgentHandoff {
                    id: move_id,
                    source: source_direction,
                    source_name,
                    destination: uuid::Uuid::parse_str(direction).map_err(|_| CHANGED)?,
                    destination_name,
                    thread: executor.thread,
                },
            ))
        })
        .transpose()?;
    if at.session_id == destination {
        return handoff
            .map(|(_, handoff)| (at, Some(handoff)))
            .ok_or(CHANGED.into());
    }
    let viewers = clients(server, &pane_ids)?;
    preserve_workspace(server, pane, &at.window_id)?;
    // Use IDs and a pane identity check in the tmux command queue. A stale
    // catalog must not relocate a different pane or one moved by another user.
    let condition = format!(
        "#{{==:#{{session_id}}/#{{window_id}}/#{{pane_dead}}/#{{window_linked}}/#{{window_panes}}/#{{@workbench_direction}}/{identity},{source}/{}/0/0/{}/{source_direction}/{key}}}",
        at.window_id,
        pane_ids.len()
    );
    // Keep attached viewers on their pane even when it is their session's last window.
    let last_window = tmux(
        server,
        &["display-message", "-p", "-t", pane, "#{session_windows}"],
    )? == "1";
    let mut command = format!("move-window -d -s {} -t {destination}:", at.window_id);
    if let Some((receipt, _)) = &handoff {
        command.push_str(&format!(
            " ; set-option -w -t {} @workbench_agent_move {receipt}",
            at.window_id
        ));
    }
    let result = (|| {
        if last_window {
            for (client, _) in &viewers {
                tmux(server, &["switch-client", "-c", client, "-t", destination])?;
            }
        }
        tmux(
            server,
            &[
                "if-shell",
                "-F",
                "-t",
                pane,
                &condition,
                &command,
                "display-message -p changed",
            ],
        )?;
        let actual = target(server, pane)?;
        if actual.session_id != destination {
            return Err(CHANGED.into());
        }
        Ok((actual, handoff.map(|(_, handoff)| handoff)))
    })();
    follow(server, &viewers);
    result
}

fn preserve_workspace(server: &ServerIdentity, pane: &str, window: &str) -> Result<(), String> {
    let workspace = tmux(
        server,
        &[
            "display-message",
            "-p",
            "-t",
            pane,
            "#{@workbench_workspace_root}",
        ],
    )?;
    if !workspace.is_empty() {
        tmux(
            server,
            &[
                "set-option",
                "-w",
                "-t",
                window,
                "@workbench_workspace_root",
                &workspace,
            ],
        )?;
    }
    Ok(())
}

/// Reuse an exact session name. Never rename the launching session or match a
/// prefix, and remove the temporary shell window after moving the task.
pub(crate) fn route(server: &ServerIdentity, pane: &str, name: &str) -> Result<TmuxTarget, String> {
    let name = validate_session(name)?;
    let source = grouping_source(server, pane, name)?;
    if source.session_name == name {
        return Ok(source);
    }
    let sessions = tmux(
        server,
        &["list-sessions", "-F", "#{session_id}\u{1f}#{session_name}"],
    )?;
    let existing = sessions
        .lines()
        .filter_map(|row| row.split_once(SEP))
        .find(|(_, session)| *session == name)
        .map(|(id, _)| id.to_owned());
    let pane_ids = tmux(
        server,
        &["list-panes", "-t", &source.window_id, "-F", "#{pane_id}"],
    )?
    .lines()
    .map(str::to_owned)
    .collect();
    let viewers = clients(server, &pane_ids)?;
    let mut placeholder = None;
    let destination = match existing {
        Some(id) => id,
        None => {
            let cwd = tmux(
                server,
                &["display-message", "-p", "-t", pane, "#{pane_current_path}"],
            )?;
            let created = tmux(
                server,
                &[
                    "new-session",
                    "-d",
                    "-s",
                    name,
                    "-c",
                    &cwd,
                    "-P",
                    "-F",
                    "#{session_id}\u{1f}#{window_id}",
                ],
            )?;
            let (id, window) = created
                .split_once(SEP)
                .ok_or("cannot locate created task session")?;
            placeholder = Some(window.to_owned());
            id.to_owned()
        }
    };
    let result = (|| {
        // Window metadata retains the original workspace even when its display
        // group changes. Supporting panes travel with their task window.
        preserve_workspace(server, pane, &source.window_id)?;
        // Moving a session's last window destroys that session. Attach its
        // viewers to the destination first so tmux cannot detach them.
        for (client, _) in &viewers {
            tmux(server, &["switch-client", "-c", client, "-t", &destination])?;
        }
        tmux(
            server,
            &[
                "if-shell",
                "-F",
                "-t",
                pane,
                &format!("#{{==:#{{window_id}},{}}}", source.window_id),
                &format!("move-window -s {} -t {destination}:", source.window_id),
            ],
        )?;
        let actual = target(server, pane)?;
        if actual.session_id != destination {
            return Err("task session verification failed".into());
        }
        Ok(actual)
    })();
    follow(server, &viewers);
    if let Some(window) = placeholder {
        // On failure this also removes the otherwise empty task-owned session.
        let _ = tmux(server, &["kill-window", "-t", &window]);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_names_are_exact_safe_labels() {
        assert_eq!(validate_session("  终端工具  ").unwrap(), "终端工具");
        assert!(validate_session("Office O'Reilly").is_ok());
        for invalid in ["", "a:b", "a.b", "-target", "#{session_name}", "a\nb"] {
            assert!(validate_session(invalid).is_err(), "{invalid:?}");
        }
    }
}
