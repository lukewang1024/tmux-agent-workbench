use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

use crate::ipc::{Request, call};
use crate::manifest::ManifestSet;
use crate::menu::{Item, Menu, Role, select};
use crate::model::{AgentSnapshot, BaseState, DisplayState, HookHealth, Snapshot, StateSource};
use crate::paths::Paths;
use crate::process::{
    AgentProcess, ProcessSource, ProcessTree, can_close_foreground, is_live_agent,
};
use crate::server::ServerIdentity;
use crate::sidebar::shell_quote;
use crate::tmux::{Tmux, TmuxSource, valid_pane_id};
use crate::ui_language::text as tr;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

const CHANGED: &str = "The close target changed. Refresh the list and try again.";
const STILL_RUNNING: &str = "The Agent is still running after close. Wait and try again.";
pub(crate) const UNVERIFIED: &str = "Only idle or done agents can be closed.";

const PANE_FORMAT: &str =
    "#{pid}|#{start_time}|#{pane_id}|#{pane_pid}|#{pane_dead}|#{@pane_role}|#{pane_title}";

struct LivePane {
    key: String,
    root: u32,
    title: String,
}

pub struct Target<'a> {
    pub pane: &'a str,
    pub key: &'a str,
    pub agent: Option<&'a str>,
}

impl Target<'_> {
    /// An explicit Agent close targets one process. Closing its pane or a containing
    /// group additionally checks for active work.
    pub(crate) fn validate(
        &self,
        paths: &Paths,
        tmux: &Tmux,
        observe: bool,
    ) -> Result<Option<AgentProcess>> {
        let live = read_pane(tmux, self.pane)?;
        if live.key != self.key {
            return Err(CHANGED.into());
        }
        let manifests = ManifestSet::load(&paths.manifests_dir())?;
        let aliases = manifests.aliases();
        let mut tree = ProcessTree::default();
        let agent = tree
            .agents_for_roots(&[live.root], &aliases)
            .remove(&live.root);
        if let Some(id) = self.agent {
            return match agent {
                Some(agent)
                    if crate::state_machine::instance_id(self.pane, &agent.fingerprint) == id =>
                {
                    Ok(Some(agent))
                }
                _ => Err(CHANGED.into()),
            };
        }
        if !tree.only_agent_in_pane(live.root, &aliases, agent.as_ref()) {
            return Err(UNVERIFIED.into());
        }
        let mut hook_idle = false;
        let mut startup_review = false;
        let mut account_blocked = false;
        if !observe {
            let snapshot = recent_snapshot(paths, tmux)?;
            let rows: Vec<_> = snapshot
                .agents
                .iter()
                .filter(|row| !row.exited && row.target.pane_id == self.pane)
                .collect();
            match (agent.as_ref(), rows.as_slice()) {
                (None, []) => {}
                (Some(live), [row])
                    if agent_closable(row) && row.process.as_ref() == Some(&live.fingerprint) =>
                {
                    startup_review = row.needs_hook_review();
                    account_blocked = row.base_state == BaseState::Blocked
                        && account_blocker(row.reason_category.as_deref());
                    hook_idle = !startup_review
                        && row.state_source == StateSource::Hook
                        && row.hook_health == HookHealth::Healthy;
                }
                _ => return Err(UNVERIFIED.into()),
            }
        }
        if let Some(agent) = &agent {
            let content = tmux
                .capture_bottom(self.pane, 40, 16_384)
                .map_err(|_| CHANGED)?;
            let title = read_pane(tmux, self.pane)?;
            if title.key != live.key {
                return Err(CHANGED.into());
            }
            let screen = manifests.classify_pane(
                tmux,
                agent.kind,
                self.pane,
                &content,
                crate::detection::observation_title(agent, &title.title),
            );
            let visible_startup_review = screen.is_hook_review();
            let visible_account_block = screen.state == BaseState::Blocked
                && screen.strong_visible_signal
                && !screen.skip_state_update
                && account_blocker(screen.reason_category.as_deref());
            if screen.background_tasks > 0 {
                return Err(UNVERIFIED.into());
            }
            let visible_prompt = screen.state == BaseState::Idle
                && screen.strong_visible_signal
                && !screen.skip_state_update
                && content.lines().any(|line| !line.trim().is_empty());
            let closable_screen = if visible_startup_review {
                observe || startup_review
            } else if visible_account_block {
                observe || account_blocked
            } else {
                !startup_review
                    && !account_blocked
                    && !matches!(screen.state, BaseState::Working | BaseState::Blocked)
                    && (hook_idle || visible_prompt)
            };
            if !closable_screen || !can_close_foreground(agent) {
                return Err(UNVERIFIED.into());
            }
        }
        Ok(agent)
    }

    fn execute(&self, paths: &Paths, server: &ServerIdentity, observe: bool) -> Result<()> {
        let tmux = Tmux::new(server.clone());
        let agent = self.validate(paths, &tmux, observe)?;
        crate::direction::with_user_close(paths, server, self.pane, || {
            self.close(paths, &tmux, agent)
        })
    }

    fn close(&self, paths: &Paths, tmux: &Tmux, agent: Option<AgentProcess>) -> Result<()> {
        if self.agent.is_some() {
            let agent = agent.ok_or(CHANGED)?;
            let pid = libc::pid_t::try_from(agent.fingerprint.pid)?;
            if pid <= 0 || read_pane(tmux, self.pane)?.key != self.key || !is_live_agent(&agent) {
                return Err(CHANGED.into());
            }
            // A pin belongs to the window. Keep it if another Agent is using it.
            let unpin = self.unpin_if_last_agent(paths, tmux, &agent).ok().flatten();
            // The process fingerprint belongs to the confirmed live pane.
            if unsafe { libc::kill(pid, libc::SIGTERM) } != 0 {
                return Err(std::io::Error::last_os_error().into());
            }
            // Do not hide a process that ignored or has not yet handled SIGTERM.
            for _ in 0..40 {
                if !is_live_agent(&agent) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            if is_live_agent(&agent) {
                return Err(STILL_RUNNING.into());
            }
            if let Some((window, panes)) = unpin.filter(|candidate| {
                self.unpin_if_last_agent(paths, tmux, &agent)
                    .ok()
                    .flatten()
                    .as_ref()
                    == Some(candidate)
            }) {
                // Recheck the pane identity and window shape inside tmux; a changed
                // target keeps its pin rather than touching a replacement window.
                let fields: Vec<_> = self.key.split('.').collect();
                let condition = format!(
                    "#{{&&:#{{==:#{{window_id}},{window}}},#{{&&:#{{==:#{{window_panes}},{panes}}},#{{==:#{{pid}}.#{{start_time}}.#{{pane_id}}.#{{pane_pid}},{}.{}.{}.{}}}}}}}",
                    fields[0], fields[1], self.pane, fields[3],
                );
                let _ = tmux.output_with_timeout(
                    &[
                        "if-shell",
                        "-F",
                        "-t",
                        self.pane,
                        &condition,
                        &format!("set-option -w -u -t {window} @agent_focus"),
                        "",
                    ],
                    Duration::from_secs(2),
                );
            }
        } else {
            let fields: Vec<_> = self.key.split('.').collect();
            let condition = format!(
                "#{{&&:#{{==:#{{pid}}.#{{start_time}}.#{{pane_id}}.#{{pane_pid}},{}.{}.{}.{}}},#{{&&:#{{==:#{{pane_dead}},0}},#{{!=:#{{@pane_role}},sidebar}}}}}}",
                fields[0], fields[1], self.pane, fields[3],
            );
            let result = tmux.output_with_timeout(
                &[
                    "if-shell",
                    "-F",
                    "-t",
                    self.pane,
                    &condition,
                    &format!("kill-pane -t {}", self.pane),
                    "display-message -p changed",
                ],
                Duration::from_secs(2),
            )?;
            if !result.is_empty() {
                return Err(CHANGED.into());
            }
        }
        Ok(())
    }

    fn unpin_if_last_agent(
        &self,
        paths: &Paths,
        tmux: &Tmux,
        closing: &AgentProcess,
    ) -> Result<Option<(String, usize)>> {
        let rows = tmux.output_with_timeout(
            &[
                "list-panes",
                "-t",
                self.pane,
                "-F",
                "#{window_id}|#{pane_id}|#{pane_pid}|#{pane_dead}|#{@agent_focus}",
            ],
            Duration::from_secs(2),
        )?;
        let mut window = None;
        let mut roots = Vec::new();
        let mut count = 0;
        for row in rows.lines() {
            let parts: Vec<_> = row.split('|').collect();
            let [id, pane, root, dead, focus] = parts.as_slice() else {
                return Ok(None);
            };
            if !id.starts_with('@')
                || !id[1..].bytes().all(|b| b.is_ascii_digit())
                || !valid_pane_id(pane)
                || window.as_ref().is_some_and(|previous| previous != id)
            {
                return Ok(None);
            }
            window = Some((*id).to_owned());
            count += 1;
            if *focus != "1" {
                return Ok(None);
            }
            if *dead == "0" {
                roots.push((*pane, root.parse::<u32>()?));
            }
        }
        let live = read_pane(tmux, self.pane)?;
        if live.key != self.key
            || !roots
                .iter()
                .any(|(pane, root)| *pane == self.pane && *root == live.root)
        {
            return Ok(None);
        }
        let aliases = ManifestSet::load(&paths.manifests_dir())?.aliases();
        let mut tree = ProcessTree::default();
        let processes = tree.agents_for_roots(
            &roots.iter().map(|(_, root)| *root).collect::<Vec<_>>(),
            &aliases,
        );
        if !tree.only_agent_in_pane(live.root, &aliases, Some(closing))
            || roots
                .iter()
                .any(|(_, root)| *root != live.root && processes.contains_key(root))
        {
            return Ok(None);
        }
        Ok(window.map(|window| (window, count)))
    }

    fn confirm(&self, paths: &Paths, server: &ServerIdentity, client: &str) -> Result<()> {
        let tmux = Tmux::new(server.clone());
        let live = self.validate(paths, &tmux, false)?;
        let action = if self.agent.is_some() {
            tr("Close agent", "关闭智能体")
        } else {
            tr("Close pane", "关闭窗格")
        };
        if !self.confirm_menu(client, action, action, None)? {
            return Ok(());
        }
        if let (Some(id), Some(agent)) = (self.agent, live) {
            let state = recent_snapshot(paths, &tmux)
                .ok()
                .and_then(|snapshot| {
                    snapshot.agents.into_iter().find(|row| {
                        row.target.pane_id == self.pane
                            && row.instance_id == id
                            && row.process.as_ref() == Some(&agent.fingerprint)
                            && agent_has_close_target(row)
                    })
                })
                .map_or(DisplayState::Unknown, |row| row.display_state);
            if let Some(warning) = close_warning(state)
                && !self.confirm_menu(
                    client,
                    tr("Confirm Agent close", "再次确认关闭智能体"),
                    tr("Close anyway", "仍要关闭"),
                    Some(warning),
                )?
            {
                return Ok(());
            }
        }
        self.execute(paths, server, false)
    }

    fn confirm_menu(
        &self,
        client: &str,
        title: &str,
        action: &str,
        warning: Option<&str>,
    ) -> Result<bool> {
        let menu = Menu {
            title: format!("{title} {}?", self.pane),
            items: [
                ("cancel", tr("Cancel", "取消"), "n"),
                ("confirm", action, "y"),
            ]
            .into_iter()
            .map(|(id, label, key)| Item {
                id: id.into(),
                label: label.into(),
                subtitle: if id == "confirm" {
                    warning.map(str::to_owned)
                } else {
                    None
                },
                key: key.into(),
                command: String::new(),
                enabled: true,
                role: Role::Body,
            })
            .collect(),
            searchable: false,
            prompt: None,
            copy_key: None,
            wrap_items: warning.is_some(),
        };
        Ok(select(&menu, self.pane, client, 0)?.is_some_and(|choice| choice.index == 1))
    }

    fn native_args(&self, client: &str) -> Vec<String> {
        let mut args = vec![
            "close-target".into(),
            "--pane".into(),
            self.pane.into(),
            "--key".into(),
            self.key.into(),
            "--client".into(),
            client.into(),
            "--language".into(),
            crate::ui_language::name().into(),
            "--confirm".into(),
        ];
        if let Some(agent) = self.agent {
            args.extend(["--agent".into(), agent.into()]);
        }
        args
    }
}

pub fn run(
    target: Target<'_>,
    paths: &Paths,
    server: &ServerIdentity,
    observe: bool,
    client: Option<&str>,
    confirm: bool,
    language: Option<&str>,
) -> Result<()> {
    crate::ui_language::set_language(language);
    let result = if confirm {
        target.confirm(paths, server, client.ok_or("tmux client is required")?)
    } else {
        target.execute(paths, server, observe)
    };
    if let (Err(error), Some(client)) = (&result, client) {
        report(server, client, &error.to_string());
    }
    result
}

pub(crate) fn report(server: &ServerIdentity, client: &str, error: &str) {
    let message = match error {
        CHANGED => tr(CHANGED, "关闭目标已变化，请刷新列表后重试。"),
        UNVERIFIED => tr(UNVERIFIED, "只能关闭空闲或已完成的智能体。"),
        STILL_RUNNING => tr(STILL_RUNNING, "智能体仍在运行，请稍后重试。"),
        _ => tr("Could not close the target.", "无法关闭所选目标。"),
    };
    let _ = Tmux::new(server.clone()).output_with_timeout(
        &["display-message", "-c", client, "-d", "3000", message],
        Duration::from_secs(2),
    );
}

fn read_pane(tmux: &Tmux, pane: &str) -> Result<LivePane> {
    if !valid_pane_id(pane) {
        return Err(CHANGED.into());
    }
    let text = tmux
        .output_with_timeout(
            &["display-message", "-p", "-t", pane, PANE_FORMAT],
            Duration::from_secs(2),
        )
        .map_err(|_| CHANGED)?;
    let parts: Vec<_> = text.trim_end_matches('\n').splitn(7, '|').collect();
    let [server, start, id, root, "0", role, title] = parts.as_slice() else {
        return Err(CHANGED.into());
    };
    if *id != pane
        || *role == "sidebar"
        || server.parse::<u32>().is_err()
        || start.parse::<u64>().is_err()
    {
        return Err(CHANGED.into());
    }
    Ok(LivePane {
        key: format!("{server}.{start}.{}.{root}", &pane[1..]),
        root: root.parse()?,
        title: (*title).to_owned(),
    })
}

#[derive(PartialEq, Eq)]
struct GroupPane {
    pane: String,
    window: String,
    key: String,
    linked: bool,
    dead: bool,
    sidebar: bool,
}

fn group_panes(tmux: &Tmux, session: &str, window: Option<&str>) -> Result<Vec<GroupPane>> {
    let reserved = format!(
        "#{{m:{}*,#{{session_name}}}}",
        crate::manager_session::SESSION_PREFIX
    );
    let format = [
        "#{session_id}",
        "#{window_id}",
        "#{pane_id}",
        "#{pane_pid}",
        "#{pid}",
        "#{start_time}",
        "#{pane_dead}",
        "#{==:#{@pane_role},sidebar}",
        "#{window_linked}",
        &reserved,
    ]
    .join("|");
    let rows =
        tmux.output_with_timeout(&["list-panes", "-a", "-F", &format], Duration::from_secs(2))?;
    let mut group = Vec::new();
    for row in rows.lines() {
        let fields: Vec<_> = row.split('|').collect();
        let [
            owner,
            id,
            pane,
            root,
            server,
            start,
            dead,
            role,
            linked,
            manager,
        ] = fields.as_slice()
        else {
            return Err(CHANGED.into());
        };
        if *owner != session || window.is_some_and(|window| window != *id) {
            continue;
        }
        if *manager == "1" || !valid_pane_id(pane) {
            return Err(CHANGED.into());
        }
        group.push(GroupPane {
            pane: (*pane).to_owned(),
            window: (*id).to_owned(),
            key: format!("{server}.{start}.{}.{root}", &pane[1..]),
            linked: *linked == "1",
            dead: *dead == "1",
            sidebar: *role == "1",
        });
    }
    Ok(group)
}

pub fn close_group(
    paths: &Paths,
    server: &ServerIdentity,
    session: &str,
    window: Option<&str>,
    linked: Option<bool>,
    key: &str,
    observe: bool,
) -> Result<()> {
    let id = |value: &str, prefix: char| {
        value
            .strip_prefix(prefix)
            .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|byte| byte.is_ascii_digit()))
    };
    if !id(session, '$') || window.is_some_and(|window| !id(window, '@')) {
        return Err(CHANGED.into());
    }
    let tmux = Tmux::new(server.clone());
    let group = group_panes(&tmux, session, window)?;
    let anchor = group
        .iter()
        .find(|pane| !pane.sidebar && pane.key == key)
        .ok_or(CHANGED)?;
    if window.is_some() && linked != Some(anchor.linked) {
        return Err(CHANGED.into());
    }
    for pane in group
        .iter()
        .filter(|pane| !pane.dead && !pane.sidebar && !pane.linked)
    {
        Target {
            pane: &pane.pane,
            key: &pane.key,
            agent: None,
        }
        .validate(paths, &tmux, observe)?;
    }
    let close = || {
        if group_panes(&tmux, session, window)? != group {
            return Err(CHANGED.into());
        }
        let command = match window {
            Some(window) if anchor.linked => format!("unlink-window -t '{session}:{window}'"),
            Some(window) => format!("kill-window -t '{session}:{window}'"),
            None => format!("kill-session -t '{session}'"),
        };
        let target = format!("{session}:{}.{}", anchor.window, anchor.pane);
        let fields: Vec<_> = anchor.key.split('.').collect();
        let (shape, expected) = if window.is_some() {
            (
                "#{window_panes}/#{window_linked}",
                format!("{}/{}", group.len(), u8::from(anchor.linked)),
            )
        } else {
            let expected = group
                .chunk_by(|a, b| a.window == b.window)
                .map(|panes| {
                    format!(
                        "{}/{}/{};",
                        panes[0].window,
                        panes.len(),
                        u8::from(panes[0].linked)
                    )
                })
                .collect::<String>();
            (
                "#{W:#{window_id}/#{window_panes}/#{window_linked};}",
                expected,
            )
        };
        let condition = format!(
            "#{{==:#{{session_id}}:#{{window_id}}:#{{pid}}.#{{start_time}}.#{{pane_id}}.#{{pane_pid}}:{shape},{session}:{}:{}.{}.{}.{}:{expected}}}",
            anchor.window, fields[0], fields[1], anchor.pane, fields[3],
        );
        let output = tmux
            .output_with_timeout(
                &[
                    "if-shell",
                    "-F",
                    "-t",
                    &target,
                    &condition,
                    &command,
                    "display-message -p changed",
                ],
                Duration::from_secs(2),
            )
            .map_err(|_| CHANGED)?;
        if !output.is_empty() {
            return Err(CHANGED.into());
        }
        Ok(())
    };
    match window {
        Some(window) if !anchor.linked => {
            crate::direction::with_user_close(paths, server, window, close)
        }
        _ => close(),
    }
}

fn recent_snapshot(paths: &Paths, tmux: &Tmux) -> Result<Snapshot> {
    let value = call(
        &paths.socket_for_server(&tmux.server().key),
        &Request::new("snapshot.get", serde_json::Value::Null),
        Duration::from_millis(500),
    )
    .map_err(|_| UNVERIFIED)?;
    let snapshot: Snapshot = serde_json::from_value(value)?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as u64;
    if now.saturating_sub(snapshot.observed_at_unix_ms) > 5000 {
        return Err(UNVERIFIED.into());
    }
    Ok(snapshot)
}

fn close_warning(state: DisplayState) -> Option<&'static str> {
    match state {
        DisplayState::Idle => None,
        DisplayState::Background => Some(tr(
            "Closing interrupts background tasks.",
            "关闭会中断后台任务。",
        )),
        DisplayState::Working => Some(tr(
            "Closing interrupts the current work.",
            "关闭会中断正在进行的工作。",
        )),
        DisplayState::Blocked => Some(tr(
            "Closing ends the Agent with an unresolved prompt or error.",
            "关闭会结束还有待处理提示或错误的智能体。",
        )),
        DisplayState::Done => Some(tr(
            "Closing removes the Agent from the active list. Review its result before closing.",
            "关闭会从列表移除智能体，建议先查看本轮结果。",
        )),
        DisplayState::Unknown => Some(tr(
            "The current state is unverified. Closing may interrupt work.",
            "尚未确认智能体状态，关闭可能会中断工作。",
        )),
    }
}

fn account_blocker(reason: Option<&str>) -> bool {
    matches!(reason, Some("authentication" | "account_ineligible"))
}

pub(crate) fn agent_has_close_target(agent: &AgentSnapshot) -> bool {
    !agent.exited && !agent.stale && agent.process.is_some()
}

pub(crate) fn agent_closable(agent: &AgentSnapshot) -> bool {
    agent_has_close_target(agent)
        && (agent.needs_hook_review()
            || agent.base_state == BaseState::Blocked
                && account_blocker(agent.reason_category.as_deref())
            || agent.base_state == BaseState::Idle
                && matches!(agent.display_state, DisplayState::Idle | DisplayState::Done))
}

pub(crate) fn is_shortcut(key: KeyEvent) -> bool {
    !key.modifiers
        .intersects(KeyModifiers::ALT | KeyModifiers::CONTROL)
        && (key.code == KeyCode::Char('D')
            || key.code == KeyCode::Char('d') && key.modifiers.contains(KeyModifiers::SHIFT))
}

pub(crate) fn confirmation_args(
    server: &ServerIdentity,
    pane: &str,
    agent: Option<&str>,
    client: &str,
) -> Result<Vec<String>> {
    let live = read_pane(&Tmux::new(server.clone()), pane)?;
    Ok(Target {
        pane,
        key: &live.key,
        agent,
    }
    .native_args(client))
}

pub(crate) fn shell_command(args: &[String]) -> Result<String> {
    let executable = std::env::current_exe()?;
    let mut command = shell_quote(&executable.to_string_lossy());
    for argument in args {
        command.push(' ');
        command.push_str(&shell_quote(argument));
    }
    Ok(command)
}
