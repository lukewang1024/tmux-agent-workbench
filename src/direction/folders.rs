//! Folder sessions are placement only. Each window has its own launch directory.
use super::{Paths, ServerIdentity, Tmux, id, lock, tmux};
use crate::task_placement::{self, AgentMove};

const MARK: &str = "@workbench_agent_folder";
const FORMAT: &str = "#{session_id}\t#{pane_id}";

// Both allocation paths hold the server's direction lock until launch or move completes.
fn destination(t: &Tmux, folder: &str) -> Result<(Option<String>, String), String> {
    let base = task_placement::validate_session(folder)?;
    if base != folder
        || base.chars().count() > 32
        || base.contains(['|', ';', '#'])
        || base.starts_with("__workbench_")
        || base.starts_with("Previous Agent ")
    {
        return Err("Invalid Agent folder name".into());
    }
    let sessions = tmux(
        t,
        &[
            "list-sessions",
            "-F",
            "#{session_id}\t#{@workbench_agent_folder}\t#{session_grouped}\t#{@workbench_direction}\t#{session_name}",
        ],
    )?;
    let mut names = std::collections::HashSet::new();
    let mut found = None;
    for line in sessions.lines() {
        let mut fields = line.splitn(5, '\t');
        let (Some(s), Some(marker), Some(grouped), Some(direction), Some(name)) = (
            fields.next(),
            fields.next(),
            fields.next(),
            fields.next(),
            fields.next(),
        ) else {
            continue;
        };
        names.insert(name);
        if marker == folder {
            if !id(s, '$') || grouped != "0" || !direction.is_empty() || found.is_some() {
                return Err("Ambiguous or shared folder session".into());
            }
            found = Some(s.to_owned());
        }
    }
    let mut name = base.to_owned();
    for n in 2.. {
        if !names.contains(name.as_str()) {
            break;
        }
        name = format!("{base} ({n})");
    }
    Ok((found, name))
}

fn fresh(t: &Tmux, folder: &str, name: &str, title: &str) -> Result<String, String> {
    let row = tmux(
        t,
        &[
            "new-session",
            "-d",
            "-s",
            name,
            "-n",
            title,
            "-P",
            "-F",
            FORMAT,
            "exec sleep 45",
        ],
    )?;
    let (session, pane) = row
        .split_once('\t')
        .filter(|(s, p)| id(s, '$') && id(p, '%'))
        .ok_or("Invalid folder receipt")?;
    if let Err(e) = tmux(t, &["set-option", "-t", session, MARK, folder]) {
        let _ = tmux(t, &["kill-pane", "-t", pane]);
        return Err(e);
    }
    Ok(row)
}

pub(super) fn allocate(t: &Tmux, folder: &str, title: &str) -> Result<String, String> {
    let (session, name) = destination(t, folder)?;
    match session {
        Some(s) => tmux(
            t,
            &[
                "new-window",
                "-d",
                "-t",
                &format!("{s}:"),
                "-n",
                title,
                "-P",
                "-F",
                FORMAT,
                "exec sleep 45",
            ],
        ),
        None => fresh(t, folder, &name, title),
    }
}

pub fn move_to_folder(
    paths: &Paths,
    server: &ServerIdentity,
    pane: &str,
    key: &str,
    agent: &str,
    source: &str,
    folder: &str,
) -> Result<String, String> {
    let _guard = lock(paths, server)?;
    let t = Tmux::new(server.clone());
    if !id(pane, '%') || !id(source, '$') {
        return Err("Invalid pane".into());
    }
    let row = tmux(
        &t,
        &[
            "display-message",
            "-p",
            "-t",
            pane,
            "#{session_id}|#{session_grouped}|#{window_linked}|#{@workbench_direction_launch_state}|#{session_windows}|#{@workbench_agent_folder}",
        ],
    )?;
    let fields: Vec<_> = row.split('|').collect();
    let [current, "0", "0", "" | "complete", count, marker] = fields.as_slice() else {
        return Err("Cannot move a shared or pending window".into());
    };
    if *current != source || (*count == "1" && marker.is_empty()) {
        return Err("Cannot remove the last window of a personal session".into());
    }
    let (existing, name) = destination(&t, folder)?;
    if existing.as_deref() == Some(source) {
        return Ok(source.into());
    }
    let placeholder = if existing.is_none() {
        Some(fresh(&t, folder, &name, "Workbench")?)
    } else {
        None
    };
    let pair = placeholder.as_deref().and_then(|row| row.split_once('\t'));
    let dest = existing
        .as_deref()
        .or_else(|| pair.map(|p| p.0))
        .ok_or("Missing folder")?;
    let moved = task_placement::move_checked(
        paths,
        server,
        AgentMove {
            pane,
            key,
            agent,
            source,
            destination: dest,
            direction: "",
            handoff: false,
        },
        Some(folder),
    );
    if let Some((_, tmp)) = pair {
        let _ = tmux(&t, &["kill-pane", "-t", tmp]);
    }
    moved.map(|(at, _)| at.session_id)
}
