pub(crate) mod expansion;
use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::io::{self, Write, stdout};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use crossterm::event::{self, Event, KeyCode, KeyEventKind, MouseButton, MouseEventKind};
use ratatui::Terminal;
use ratatui::backend::CrosstermBackend;
use ratatui::layout::Rect;
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Clear, Paragraph};

use crate::close_target;
use crate::config::{AgentSort, Config};
use crate::ipc::{Request, acknowledge_attention, call};
use crate::kanban::{self, Status, TaskSort, TaskSummary};
use crate::model::{
    AgentSnapshot, ConversationSnapshot, DisplayState, SessionSnapshot, Snapshot, StateSource,
};
use crate::navigation_list::{Hit, NavigationList, Screen};
use crate::paths::Paths;
use crate::server::ServerIdentity;
use crate::sidebar_pin_order;
use crate::ui_language::text as tr;

#[derive(Debug, Clone)]
enum Row {
    Section(&'static str),
    AgentGroup(Folder),
    Session(SessionSnapshot),
    SessionSub(SessionSnapshot),
    Task(TaskSummary),
    Agent(AgentSnapshot),
    AgentSub(AgentSnapshot, AgentSort),
    Team(AgentSnapshot, TeamSummary),
    TeamSub(AgentSnapshot, AgentSort, TeamSummary),
    TeamWorker(AgentSnapshot, WorkerDisplay),
    TeamWorkerSub(AgentSnapshot, WorkerDisplay),
    Detail(String, String),
    Conversation(AgentSnapshot, ConversationSnapshot),
    Spacer,
}

#[derive(Debug, Clone, Default)]
struct Folder {
    name: String,
    folded: bool,
    total: usize,
    counts: [usize; 4],
}
impl Folder {
    fn count(&mut self, agent: &AgentSnapshot) {
        self.total += 1;
        if !agent.exited
            && !agent.stale
            && let Some(i) = FILTERED_AGENT_STATES[..4]
                .iter()
                .position(|state| *state == agent.display_state)
        {
            self.counts[i] += 1;
        }
    }
    fn line(&self, width: u16, selected: bool, palette: SidebarPalette) -> Line<'static> {
        let width = usize::from(width);
        let style = Style::default()
            .fg(if selected {
                palette.foreground
            } else {
                palette.muted
            })
            .add_modifier(Modifier::BOLD);
        let mut suffix = vec![Span::styled(format!(" {} ⋯ ", self.total), style)];
        let mut room = width.saturating_sub(suffix[0].width());
        if width < 12 {
            suffix.clear();
            room = width;
        }
        for (state, count) in FILTERED_AGENT_STATES.iter().zip(self.counts) {
            if count == 0 {
                continue;
            }
            let text = format!(" {}{}", glyph(*state), count);
            let size = Span::raw(&text).width();
            if suffix.is_empty() || room < size + 7 {
                break;
            }
            room -= size;
            let pos = suffix.len() - 1;
            suffix.insert(
                pos,
                Span::styled(
                    text,
                    Style::default().fg(state_color_with_palette(*state, palette)),
                ),
            );
        }
        let title = fit_text(
            &format!("{} {}", if self.folded { "▸" } else { "▾" }, self.name),
            room,
        );
        let pad = room.saturating_sub(Span::raw(&title).width());
        suffix.insert(
            0,
            Span::styled(format!("{title}{}", " ".repeat(pad)), style),
        );
        let line = Line::from(suffix);
        if selected {
            line.style(Style::default().bg(palette.selection))
        } else {
            line
        }
    }
}
enum FolderEdit {
    Set(String, bool),
    All(bool, Vec<String>),
    Only(String, Vec<String>),
}
impl FolderEdit {
    fn apply(self, folded: &mut HashSet<String>) {
        match self {
            Self::Set(name, fold) => set_membership(folded, &name, fold),
            Self::All(fold, names) => {
                folded.clear();
                if fold {
                    folded.extend(names)
                }
            }
            Self::Only(name, names) => {
                folded.extend(names);
                folded.remove(&name);
            }
        }
    }
}

#[derive(Debug, Clone)]
struct TeamSummary {
    key: String,
    expanded: bool,
    workers: usize,
    blocked: usize,
    done: usize,
}

impl TeamSummary {
    fn direction(&self) -> bool {
        self.key.starts_with("direction:")
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct TeamMember {
    key: String,
    window: String,
    name: String,
    brief: Option<String>,
    assignment: Option<String>,
    pane_missing: bool,
    team_closed: bool,
}

#[derive(Debug, Clone)]
struct WorkerDisplay {
    name: String,
    title: String,
    direction: bool,
}

type TeamIndex = HashMap<String, TeamMember>;

#[derive(Debug, Clone)]
struct FocusCard {
    window: FocusWindow,
    agent: Option<AgentSnapshot>,
    team: Option<TeamSummary>,
    workers: Vec<(AgentSnapshot, WorkerDisplay)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
enum SidebarView {
    Agents,
    Tasks,
    Sessions,
}

impl SidebarView {
    const ALL: [Self; 3] = [Self::Agents, Self::Tasks, Self::Sessions];

    fn label(self) -> &'static str {
        match self {
            Self::Agents => tr("Agents", "智能体"),
            Self::Tasks => tr("Tasks", "任务"),
            Self::Sessions => tr("Sessions", "会话"),
        }
    }

    fn icon(self) -> &'static str {
        match self {
            Self::Agents => "󰚩",
            Self::Tasks => "≡",
            Self::Sessions => "",
        }
    }
}

const TASK_STATES: [Status; 8] = [
    Status::Backlog,
    Status::Todo,
    Status::InProgress,
    Status::Blocked,
    Status::Review,
    Status::Done,
    Status::Cancelled,
    Status::Archived,
];

const TASK_SORTS: [TaskSort; 3] = [
    TaskSort::NumberAsc,
    TaskSort::NumberDesc,
    TaskSort::Priority,
];

fn task_sort_icon(sort: TaskSort) -> &'static str {
    match sort {
        TaskSort::NumberAsc => "↑",
        TaskSort::NumberDesc => "↓",
        TaskSort::Priority => "",
    }
}

fn task_sort_label(sort: TaskSort) -> &'static str {
    match sort {
        TaskSort::NumberAsc => tr("Number ascending", "编号正序"),
        TaskSort::NumberDesc => tr("Number descending", "编号倒序"),
        TaskSort::Priority => tr("Status priority", "状态优先级"),
    }
}

#[derive(Clone, Copy)]
struct TaskFilters {
    counts: [usize; TASK_STATES.len()],
    visible: [bool; TASK_STATES.len()],
}

impl Default for TaskFilters {
    fn default() -> Self {
        Self {
            counts: [0; TASK_STATES.len()],
            visible: [true; TASK_STATES.len()],
        }
    }
}

#[derive(Default)]
struct TaskList {
    tasks: Vec<TaskSummary>,
    sort: TaskSort,
    filters: TaskFilters,
    load_failed: bool,
    pin_failed: bool,
    sort_failed: bool,
}

fn task_state_index(state: Status) -> usize {
    TASK_STATES
        .iter()
        .position(|value| *value == state)
        .unwrap()
}

fn task_filter_shortcut(key: KeyCode) -> Option<usize> {
    match key {
        KeyCode::Char(digit @ '1'..='6') => Some(usize::from(digit as u8 - b'1')),
        _ => None,
    }
}

impl TaskList {
    fn refresh(&mut self, paths: &Paths) {
        match kanban::task_summaries(paths) {
            Ok((sort, tasks)) => {
                self.sort = sort;
                self.filters.counts.fill(0);
                for task in &tasks {
                    self.filters.counts[task_state_index(task.state)] += 1;
                }
                self.tasks = tasks;
                self.load_failed = false;
            }
            Err(error) => {
                if !self.load_failed {
                    append_sidebar_log(paths, &format!("task-list error={error}"));
                }
                self.load_failed = true;
            }
        }
    }

    fn set_sort(
        &mut self,
        paths: &Paths,
        sort: TaskSort,
        rows: &mut Vec<Row>,
        navigation: &mut NavigationList<Action>,
    ) {
        self.sort_failed = match kanban::set_task_sort(paths, sort) {
            Ok(()) => false,
            Err(error) => {
                append_sidebar_log(paths, &format!("task-sort error={error}"));
                true
            }
        };
        self.refresh(paths);
        self.update_rows(rows, navigation);
    }

    fn toggle_pin(
        &mut self,
        paths: &Paths,
        id: u64,
        rows: &mut Vec<Row>,
        navigation: &mut NavigationList<Action>,
    ) {
        let Some(task) = self.tasks.iter().find(|task| task.id == id) else {
            return;
        };
        self.pin_failed = match kanban::set_task_pin(paths, task.id, !task.pinned) {
            Ok(()) => false,
            Err(error) => {
                append_sidebar_log(paths, &format!("task-pin id={} error={error}", task.id));
                true
            }
        };
        self.refresh(paths);
        self.update_rows(rows, navigation);
        if let Some(index) = rows
            .iter()
            .position(|row| matches!(row, Row::Task(task) if task.id == id))
        {
            navigation.select(index);
        }
    }

    fn toggle_filter(
        &mut self,
        index: usize,
        rows: &mut Vec<Row>,
        navigation: &mut NavigationList<Action>,
    ) {
        self.filters.visible[index] = !self.filters.visible[index];
        self.update_rows(rows, navigation);
    }

    fn update_rows(&self, rows: &mut Vec<Row>, navigation: &mut NavigationList<Action>) {
        *rows = self
            .tasks
            .iter()
            .filter(|task| self.filters.visible[task_state_index(task.state)])
            .cloned()
            .map(Row::Task)
            .collect();
        navigation.replace_rows(rows.iter().map(selection_key).collect());
    }

    fn notice(&self) -> Option<&'static str> {
        if self.load_failed {
            Some(tr("Could not load tasks", "无法加载任务"))
        } else if self.pin_failed {
            Some(tr("Could not save pin", "无法保存置顶"))
        } else if self.sort_failed {
            Some(tr("Could not save task sort", "无法保存任务排序"))
        } else {
            None
        }
    }

    fn empty_text(&self) -> &'static str {
        if self.load_failed {
            ""
        } else if self.tasks.is_empty() {
            tr("No tasks yet", "暂无任务")
        } else {
            tr("No tasks match filters", "没有符合筛选的任务")
        }
    }
}

const FILTERED_AGENT_STATES: [DisplayState; 5] = [
    DisplayState::Blocked,
    DisplayState::Done,
    DisplayState::Working,
    DisplayState::Background,
    DisplayState::Idle,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct AgentStateFilter {
    visible: [bool; 5],
    closed: bool,
}

impl Default for AgentStateFilter {
    fn default() -> Self {
        Self {
            visible: [true; 5],
            closed: true,
        }
    }
}

impl AgentStateFilter {
    fn is_visible(self, state: DisplayState) -> bool {
        FILTERED_AGENT_STATES
            .iter()
            .position(|candidate| *candidate == state)
            .map(|index| self.visible[index])
            .unwrap_or(true)
    }

    fn toggle(&mut self, state: DisplayState) {
        if let Some(index) = FILTERED_AGENT_STATES
            .iter()
            .position(|candidate| *candidate == state)
        {
            self.visible[index] = !self.visible[index];
        }
    }

    fn matches(self, agent: &AgentSnapshot) -> bool {
        if agent.exited {
            self.closed
        } else if agent.display_state == DisplayState::Unknown {
            self == Self::default()
        } else {
            self.is_visible(agent.display_state)
        }
    }

    // Web selection is inclusive. No selection means all states.
    fn select(&mut self, index: usize) {
        if *self == Self::default() {
            self.visible.fill(false);
            self.closed = false;
        }
        if index == self.visible.len() {
            self.closed = !self.closed;
        } else {
            self.toggle(FILTERED_AGENT_STATES[index]);
        }
        if !self.closed && !self.visible.contains(&true) {
            *self = Self::default();
        }
    }
}

fn agent_state_counts(snapshot: Option<&Snapshot>) -> [usize; 5] {
    let mut counts = [0; 5];
    if let Some(snapshot) = snapshot {
        for agent in &snapshot.agents {
            if let Some(index) = FILTERED_AGENT_STATES
                .iter()
                .position(|state| *state == agent.display_state)
            {
                counts[index] += 1;
            }
        }
    }
    counts
}

#[derive(Debug, Clone)]
enum PinnedCard {
    Agent(FocusCard),
    Session(SessionSnapshot),
    Worker(AgentSnapshot, WorkerDisplay),
}

impl PinnedCard {
    fn action(&self) -> Action {
        match self {
            Self::Agent(card) => Action::Focus(card.window.id.clone()),
            Self::Session(session) => Action::FocusSession(session.session_id.clone()),
            Self::Worker(agent, _) => Action::FocusMember(agent.instance_id.clone()),
        }
    }

    fn agent(&self) -> Option<&AgentSnapshot> {
        match self {
            Self::Agent(card) => card.agent.as_ref(),
            Self::Worker(agent, _) => Some(agent),
            Self::Session(..) => None,
        }
    }

    fn matches(&self, action: &Action) -> bool {
        match (self, action) {
            (Self::Agent(card), Action::Focus(window)) => card.window.id == *window,
            (Self::Session(session), Action::FocusSession(id)) => session.session_id == *id,
            (Self::Worker(agent, _), Action::FocusMember(id)) => agent.instance_id == *id,
            _ => false,
        }
    }

    fn team(&self) -> Option<(&AgentSnapshot, &TeamSummary)> {
        let Self::Agent(card) = self else { return None };
        Some((card.agent.as_ref()?, card.team.as_ref()?))
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct FocusWindow {
    id: String,
    session_id: String,
    session_name: String,
    name: String,
    index: u32,
    pane: String,
    state: DisplayState,
    assistant: bool,
    #[serde(skip)]
    fixed_rank: Option<u8>,
}

type FocusWindows = HashMap<String, FocusWindow>;

type FocusSessions = HashSet<String>;

/// One daemon-computed view shared by every sidebar on the same server.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub(crate) struct SharedSidebarData {
    teams: TeamIndex,
    focused: FocusWindows,
    sessions: FocusSessions,
    live_panes: HashSet<String>,
    branches: HashMap<String, String>,
    selection_targets: HashMap<String, String>,
    view: Option<SidebarView>,
    sort: Option<AgentSort>,
}

#[derive(Default)]
struct SidebarPinOrder {
    stored: Option<Vec<String>>,
    panes: HashMap<String, String>,
}

impl SidebarPinOrder {
    fn key(&self, card: &FocusCard) -> Option<String> {
        if card.window.fixed_rank.is_some() {
            return None;
        }
        let agent = card
            .agent
            .as_ref()
            .filter(|agent| !agent.exited && !agent.stale);
        let pane = agent.map_or(&card.window.pane, |agent| &agent.target.pane_id);
        let pane_key = self.panes.get(pane);
        let thread_key = agent
            .filter(|agent| agent.kind == crate::model::AgentKind::Codex)
            .and_then(|agent| agent.hook_session_id.as_deref())
            .filter(|thread| thread.len() == 36 && uuid::Uuid::parse_str(thread).is_ok())
            .map(|thread| format!("thread/{thread}"));
        if let Some(order) = &self.stored {
            // A pin may have been ordered before the foreground thread was known.
            if let Some(key) = &pane_key
                && order.contains(key)
                && thread_key
                    .as_ref()
                    .is_none_or(|thread| !order.contains(thread))
            {
                return Some((*key).clone());
            }
        }
        thread_key.or_else(|| pane_key.cloned())
    }

    fn sort(&self, cards: &mut [PinnedCard]) {
        let Some(order) = &self.stored else { return };
        cards.sort_by_cached_key(|card| match card {
            PinnedCard::Agent(card) => (
                card.window.fixed_rank.unwrap_or(u8::MAX),
                self.key(card)
                    .and_then(|key| order.iter().position(|saved| *saved == key))
                    .unwrap_or(usize::MAX),
            ),
            _ => (u8::MAX, usize::MAX),
        });
    }
}

struct SidebarFrame {
    snapshot: Snapshot,
    data: SharedSidebarData,
    pin_order: SidebarPinOrder,
    foreground_pane: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SidebarPalette {
    background: Color,
    foreground: Color,
    selection: Color,
    muted: Color,
    raised: Color,
    hover: Color,
    header_foreground: Color,
    header_hover_foreground: Color,
    accent: Color,
    warning: Color,
    alert: Color,
    info: Color,
    review: Color,
}

impl SidebarPalette {
    fn from_surface(surface: &crate::tmux::SurfaceInventory) -> Self {
        let fallback = if surface.appearance == "light" {
            Self::light()
        } else {
            Self::dark()
        };
        if let Some(palette) = Self::from_json(&surface.palette, fallback) {
            return palette;
        }
        let mut palette = fallback;
        if surface.mode == "full" {
            palette.accent = tmux_color(&surface.accent).unwrap_or(Color::Indexed(2));
            palette.warning = Color::Indexed(3);
            palette.alert = Color::Indexed(1);
            palette.info = Color::Indexed(4);
            palette.review = Color::Magenta;
        }
        palette
    }

    fn light() -> Self {
        Self {
            background: Color::Rgb(250, 250, 250),
            foreground: Color::Rgb(56, 58, 66),
            selection: Color::Rgb(229, 229, 230),
            muted: Color::Rgb(98, 102, 111),
            raised: Color::Rgb(208, 210, 216),
            hover: Color::Rgb(98, 102, 111),
            header_foreground: Color::Rgb(56, 58, 66),
            header_hover_foreground: Color::White,
            accent: Color::Rgb(80, 161, 79),
            warning: Color::Rgb(193, 132, 1),
            alert: Color::Rgb(228, 86, 73),
            info: Color::Rgb(64, 120, 242),
            review: Color::Rgb(166, 38, 164),
        }
    }

    fn dark() -> Self {
        Self {
            background: Color::Rgb(40, 44, 52),
            foreground: Color::Rgb(170, 178, 191),
            selection: Color::Rgb(62, 68, 82),
            muted: Color::Rgb(141, 149, 163),
            raised: Color::Rgb(75, 82, 99),
            hover: Color::Rgb(92, 99, 112),
            header_foreground: Color::White,
            header_hover_foreground: Color::White,
            accent: Color::Rgb(152, 195, 121),
            warning: Color::Rgb(229, 192, 123),
            alert: Color::Rgb(224, 108, 117),
            info: Color::Rgb(97, 175, 239),
            review: Color::Rgb(198, 120, 221),
        }
    }

    fn from_json(serialized: &str, fallback: Self) -> Option<Self> {
        let value: serde_json::Value = serde_json::from_str(serialized).ok()?;
        if value.get("version")?.as_u64()? != 1 {
            return None;
        }
        let color = |name: &str, default| {
            value
                .get(name)
                .and_then(serde_json::Value::as_str)
                .and_then(tmux_color)
                .unwrap_or(default)
        };
        Some(Self {
            background: color("background", fallback.background),
            foreground: color("foreground", fallback.foreground),
            selection: color("selection", fallback.selection),
            muted: color("muted", fallback.muted),
            raised: color("raised", fallback.raised),
            hover: color("hover", fallback.hover),
            header_foreground: color("header_foreground", fallback.header_foreground),
            header_hover_foreground: color(
                "header_hover_foreground",
                fallback.header_hover_foreground,
            ),
            accent: color("accent", fallback.accent),
            warning: color("warning", fallback.warning),
            alert: color("alert", fallback.alert),
            info: color("info", fallback.info),
            review: color("review", fallback.review),
        })
    }
}

impl Default for SidebarPalette {
    fn default() -> Self {
        Self::dark()
    }
}

fn tmux_color(value: &str) -> Option<Color> {
    let value = value.trim();
    if let Some(hex) = value.strip_prefix('#')
        && hex.len() == 6
    {
        let channel = |start| u8::from_str_radix(&hex[start..start + 2], 16).ok();
        return Some(Color::Rgb(channel(0)?, channel(2)?, channel(4)?));
    }
    let lower = value.to_ascii_lowercase();
    if let Some(index) = lower
        .strip_prefix("colour")
        .or_else(|| lower.strip_prefix("color"))
        .and_then(|index| index.parse::<u8>().ok())
    {
        return Some(Color::Indexed(index));
    }
    Some(match lower.as_str() {
        "default" => Color::Reset,
        "black" => Color::Black,
        "red" => Color::Red,
        "green" => Color::Green,
        "yellow" => Color::Yellow,
        "blue" => Color::Blue,
        "magenta" => Color::Magenta,
        "cyan" => Color::Cyan,
        "white" => Color::White,
        "brightblack" | "bright-black" => Color::DarkGray,
        "brightred" | "bright-red" => Color::LightRed,
        "brightgreen" | "bright-green" => Color::LightGreen,
        "brightyellow" | "bright-yellow" => Color::LightYellow,
        "brightblue" | "bright-blue" => Color::LightBlue,
        "brightmagenta" | "bright-magenta" => Color::LightMagenta,
        "brightcyan" | "bright-cyan" => Color::LightCyan,
        "brightwhite" | "bright-white" => Color::White,
        _ => return None,
    })
}

fn assistant_window(paths: &Paths, snapshot: &Snapshot) -> Option<String> {
    let path = paths.state_dir.join("personal-assistant.json");
    let metadata = std::fs::symlink_metadata(&path).ok()?;
    if !metadata.is_file() || metadata.len() > 8192 {
        return None;
    }
    let value: serde_json::Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    if value.get("schema_version")?.as_u64()? != 1 {
        return None;
    }
    let kind = value.get("kind")?.as_str()?;
    let thread = value.get("thread_id")?.as_str()?;
    if !matches!(kind, "codex" | "claude" | "trae" | "opencode")
        || thread.is_empty()
        || thread.len() > 256
        || thread.chars().any(char::is_control)
    {
        return None;
    }
    let windows: HashSet<_> = snapshot
        .agents
        .iter()
        .filter(|agent| {
            !agent.exited
                && !agent.stale
                && agent.process.is_some()
                && agent.relay_focus.is_none()
                && agent_kind_name(agent.kind) == kind
                && agent.hook_session_id.as_deref() == Some(thread)
        })
        .map(|agent| agent.target.window_id.clone())
        .collect();
    (windows.len() == 1)
        .then(|| windows.into_iter().next())
        .flatten()
}

// Only explicit, already received assignments replace the original thread
// title. Ordinary follow-ups and pending messages need not change the task.
fn received_assignment(state: &serde_json::Value, name: &str, cursor: u64) -> Option<String> {
    state["messages"]
        .as_array()?
        .iter()
        .rev()
        .find_map(|message| {
            if message["from"] != "lead"
                || message["to"] != name
                || message["type"] != "send"
                || message["id"].as_u64().is_none_or(|id| id > cursor)
            {
                return None;
            }
            let text = message["text"].as_str()?.trim();
            let content = [
                "新只读任务：",
                "新只读任务:",
                "新任务：",
                "新任务:",
                "New task:",
                "NEW TASK:",
            ]
            .iter()
            .find_map(|prefix| text.strip_prefix(prefix))?;
            task_title(content)
        })
}

fn task_title(text: &str) -> Option<String> {
    let text = text.trim();
    let text = text
        .strip_prefix("目标：")
        .or_else(|| text.strip_prefix("目标:"))
        .unwrap_or(text)
        .trim();
    let first = text.split(['\n', '。', '；', ';']).next()?.trim();
    let clean: String = first
        .chars()
        .filter(|c| !c.is_control())
        .take(160)
        .collect();
    (!clean.is_empty()).then_some(clean)
}

fn worker_display(agent: &AgentSnapshot, member: &TeamMember) -> WorkerDisplay {
    if member.key.starts_with("direction:") {
        return WorkerDisplay {
            name: tr("Agent", "智能体").into(),
            title: agent_topic(agent).into(),
            direction: true,
        };
    }
    let thread = agent
        .thread_name
        .as_deref()
        .map(str::trim)
        .filter(|s| meaningful_topic(s));
    let title = agent
        .direction_manual_title
        .clone()
        .or_else(|| member.assignment.clone())
        .or_else(|| thread.and_then(task_title))
        .or_else(|| member.brief.as_deref().and_then(task_title))
        .unwrap_or_else(|| member.name.clone());
    WorkerDisplay {
        name: member.name.clone(),
        title,
        direction: false,
    }
}

/// Live grouping requires a pane marker and matching state. Retained snapshots
/// of missing worker panes can also be matched against validated team state.
pub(crate) struct CachedSidebarInventory {
    topology: Vec<(String, String, bool)>,
    expires: Instant,
    rows: String,
    restore_token: String,
}

fn read_inventory(
    paths: &Paths,
    server: &ServerIdentity,
    snapshot: &Snapshot,
    cache: &mut Option<CachedSidebarInventory>,
    shared: Option<&crate::tmux::SurfaceInventory>,
) -> Option<(TeamIndex, FocusWindows, FocusSessions, HashSet<String>)> {
    let topology = snapshot
        .agents
        .iter()
        .map(|agent| {
            (
                agent.target.pane_id.clone(),
                agent.target.window_id.clone(),
                agent.exited,
            )
        })
        .collect::<Vec<_>>();
    let expired = cache
        .as_ref()
        .is_none_or(|cached| cached.topology != topology || Instant::now() >= cached.expires);
    if let Some(surface) = shared {
        if !expired {
            let cached = cache.as_mut()?;
            cached.rows.clone_from(&surface.rows);
            cached.restore_token.clone_from(&surface.restore_token);
        } else {
            *cache = Some(CachedSidebarInventory {
                topology,
                expires: Instant::now() + Duration::from_secs(45),
                rows: surface.rows.clone(),
                restore_token: surface.restore_token.clone(),
            });
        }
    } else if expired {
        // Keep the last rendered frame until the daemon can supply a fresh
        // shared inventory. A sidebar must not amplify a core failure into
        // one tmux query per resident UI.
        return None;
    }
    let inventory = cache.as_ref()?.rows.clone();
    let mut marked: HashMap<(String, String), HashSet<String>> = HashMap::new();
    let mut all_panes = HashSet::new();
    let mut focused = FocusWindows::new();
    let mut focused_sessions = FocusSessions::default();
    let assistant_enabled = Config::load(&paths.config_file())
        .unwrap_or_default()
        .sidebar
        .personal_assistant;
    let saved_assistant = assistant_enabled
        .then(|| assistant_window(paths, snapshot))
        .flatten();
    for line in inventory.lines() {
        let fields: Vec<_> = line.split('\t').collect();
        if fields.len() == 14 {
            all_panes.insert(fields[1].to_owned());
            if fields[13] == "1" && safe_target(fields[5], '$') {
                focused_sessions.insert(fields[5].to_owned());
            }
            let assistant = assistant_enabled
                && (fields[12] == "1" || saved_assistant.as_deref() == Some(fields[0]));
            if (fields[4] == "1" || assistant)
                && fields[11] != "sidebar"
                && safe_target(fields[0], '@')
                && safe_target(fields[1], '%')
                && safe_target(fields[5], '$')
            {
                let state = match fields[10] {
                    "working" => DisplayState::Working,
                    "blocked" => DisplayState::Blocked,
                    "done" => DisplayState::Done,
                    "background" => DisplayState::Background,
                    "idle" => DisplayState::Idle,
                    _ => DisplayState::Unknown,
                };
                let window = focused
                    .entry(fields[0].to_owned())
                    .or_insert_with(|| FocusWindow {
                        id: fields[0].to_owned(),
                        pane: fields[1].to_owned(),
                        session_id: fields[5].to_owned(),
                        session_name: fields[6].to_owned(),
                        name: fields[7].to_owned(),
                        index: fields[8].parse().unwrap_or(0),
                        state,
                        assistant,
                        fixed_rank: None,
                    });
                if fields[9] == "1" && window.session_id == fields[5] {
                    window.pane = fields[1].to_owned();
                }
            }
        }
        if fields.len() != 14
            || fields[3] != "0"
            || fields[2].is_empty()
            || !fields[2]
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            continue;
        }
        marked
            .entry((fields[0].into(), fields[2].into()))
            .or_default()
            .insert(fields[1].into());
    }
    let missing: HashSet<_> = snapshot
        .agents
        .iter()
        .filter(|agent| !all_panes.contains(&agent.target.pane_id))
        .map(|agent| (agent.target.window_id.clone(), agent.target.pane_id.clone()))
        .collect();
    let root = paths.state_dir.parent()?.join("agent-team");
    let mut candidates: HashSet<String> = marked.keys().map(|(_, id)| id.clone()).collect();
    if !missing.is_empty() {
        if let Ok(entries) = std::fs::read_dir(&root) {
            for entry in entries.flatten() {
                if let Some(id) = entry.file_name().to_str().filter(|id| {
                    !id.is_empty()
                        && id
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                }) {
                    candidates.insert(id.to_owned());
                }
            }
        }
    }
    let mut index = TeamIndex::new();
    // A random server-lifetime token lets a deliberately rebound team retain
    // provenance even after its last window disappears.
    let restore_token = cache.as_ref()?.restore_token.trim();
    for id in candidates {
        let file = root.join(&id).join("state.json");
        let state = std::fs::metadata(&file)
            .ok()
            .filter(|m| m.len() < 4 * 1024 * 1024)
            .and_then(|_| std::fs::read(file).ok())
            .and_then(|data| serde_json::from_slice::<serde_json::Value>(&data).ok());
        let Some(state) = state else { continue };
        // A tmux socket path and pane IDs can be reused after a server restart.
        // Old team directories must not claim snapshots from the new server.
        if let (Ok(team_created), Ok(socket_created)) = (
            std::fs::metadata(root.join(&id)).and_then(|m| m.created()),
            std::fs::metadata(&server.socket_path).and_then(|m| m.created()),
        ) {
            if team_created < socket_created {
                // A restored team is rebound explicitly before its assistants
                // restart; old directories alone must not claim reused IDs.
                let restored = !restore_token.is_empty()
                    && state["workbench_restore_token"].as_str() == Some(restore_token);
                if !restored {
                    continue;
                }
            }
        }
        let Some(window) = state["window"].as_str() else {
            continue;
        };
        if state["id"] != id
            || state["socket"].as_str().map(std::path::Path::new)
                != Some(server.socket_path.as_path())
        {
            continue;
        }
        let Some(members) = state["members"].as_object() else {
            continue;
        };
        let Some(lead) = members.get("lead").and_then(|m| m["pane"].as_str()) else {
            continue;
        };
        let panes = marked.get(&(window.to_owned(), id.clone()));
        let lead_present = panes.is_some_and(|panes| panes.contains(lead));
        let closed = state["closed"] == true;
        // A duplicate pane makes ownership ambiguous: never hide that team.
        let mut seen = HashSet::new();
        if members
            .values()
            .filter_map(|m| m["pane"].as_str())
            .filter(|pane| !pane.is_empty())
            .any(|pane| !seen.insert(pane))
        {
            continue;
        }
        let key = format!("{window}:{id}");
        for (name, member) in members {
            let Some(pane) = member["pane"].as_str().filter(|pane| !pane.is_empty()) else {
                continue;
            };
            let pane_missing = !all_panes.contains(pane);
            let marked_member = panes.is_some_and(|panes| panes.contains(pane));
            if (lead_present && !closed && marked_member)
                || (name != "lead"
                    && ((closed && marked_member)
                        || (pane_missing
                            && missing.contains(&(window.to_owned(), pane.to_owned())))))
            {
                index.insert(
                    pane.into(),
                    TeamMember {
                        key: key.clone(),
                        window: window.to_owned(),
                        name: name.clone(),
                        brief: member["brief"].as_str().map(str::to_owned),
                        assignment: received_assignment(
                            &state,
                            name,
                            member["cursor"].as_u64().unwrap_or(0),
                        ),
                        pane_missing,
                        team_closed: closed,
                    },
                );
            }
        }
    }
    Some((index, focused, focused_sessions, all_panes))
}

pub(crate) fn shared_sidebar_data(
    paths: &Paths,
    server: &ServerIdentity,
    snapshot: &Snapshot,
    cache: &mut Option<CachedSidebarInventory>,
    surface: &crate::tmux::SurfaceInventory,
) -> Option<SharedSidebarData> {
    let (teams, focused, sessions, live_panes) =
        read_inventory(paths, server, snapshot, cache, Some(surface))?;
    let session_paths: HashSet<_> = snapshot
        .sessions
        .iter()
        .filter_map(|session| session.current_path.as_deref())
        .filter(|path| !path.is_empty())
        .collect();
    let branches = session_paths
        .into_iter()
        .filter_map(|path| {
            git_branch(std::path::Path::new(path)).map(|branch| (path.into(), branch))
        })
        .collect();
    let selection_targets = surface
        .rows
        .lines()
        .filter_map(|row| {
            let fields: Vec<_> = row.split('\t').collect();
            let window = *fields.first()?;
            let pane = *fields.get(1)?;
            // A sidebar only represents the previous pane while it is the
            // active pane. In a window with multiple panes, pane_last can
            // otherwise refer to an unrelated, inactive sidebar.
            if fields.get(11) == Some(&"sidebar") && fields.get(9) != Some(&"1") {
                return None;
            }
            Some((pane.to_owned(), surface.last_panes.get(window)?.clone()))
        })
        .collect();

    Some(SharedSidebarData {
        teams,
        focused,
        sessions,
        live_panes,
        branches,
        selection_targets,
        // An absent preference means the default view. Send it explicitly so
        // a newly opened sidebar can discard a stale shared Sessions value.
        view: Some(persisted_sidebar_view(paths).unwrap_or(SidebarView::Agents)),
        sort: persisted_agent_sort(paths),
    })
}

/// Shared geometry for rendering and hit testing. Status, overflow and popup
/// footer lines and the pinned action bar never map to an agent row.
#[derive(Debug, Clone, Copy)]
struct SidebarViewport {
    first_row: usize,
    row_height: usize,
}

impl SidebarViewport {
    fn new(content_height: usize, notice: Option<&str>, focus_cards: usize) -> Self {
        // The status bar and pinned cards stay above the scrolling body.
        let first_row = 2 + focus_cards * 2 + usize::from(notice.is_some());
        let available = content_height.saturating_sub(first_row);
        let row_height = if notice == Some("disconnected") {
            0
        } else {
            available
        };
        Self {
            first_row,
            row_height,
        }
    }

    #[cfg(test)]
    fn row_at(self, screen_row: u16, scroll: usize, total: usize) -> Option<usize> {
        let mut list = NavigationList::<()>::default();
        list.replace_rows((0..total).map(|index| Some(index.to_string())).collect());
        list.set_viewport(Rect::new(
            0,
            self.first_row as u16,
            1,
            self.row_height as u16,
        ));
        list.scroll = scroll;
        match list.hit(0, screen_row, &[]) {
            Some(Hit::Item(key)) => key.parse().ok(),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Action {
    Tool(char),
    ClearNotifications,
    View,
    Kanban,
    Pinned,
    Menu,
    Close,
    Sort,

    TaskFilters,
    FilterTask(usize),
    PinTask(u64),
    Focus(String),
    FocusSession(String),
    FocusMember(String),
    ToggleSession(String),
}

pub fn run(paths: &Paths, server: &ServerIdentity) -> Result<(), Box<dyn std::error::Error>> {
    run_with_details(paths, server, false)
}

pub fn run_with_details(
    paths: &Paths,
    server: &ServerIdentity,
    initial_details: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    if let Ok(config) = Config::load(&paths.config_file()) {
        crate::ui_language::set_configured_language(&config.ui.language);
    }
    let runtime_identity = crate::layout::executable_identity()?;
    // Resolve the first frame before switching to the alternate screen. Some
    // remote clients do not paint an initially empty fullscreen popup until a
    // later input event; entering with real rows makes the UI visible at once.
    let initial_snapshot =
        fetch_snapshot_with_surface(&paths.socket_for_server(&server.key), false);
    let _screen = Screen::enter()?;
    let mut terminal = Terminal::new(crate::popup_surface::Surface::from_env(
        CrosstermBackend::new(stdout()),
    )?)?;
    let result = event_loop(
        &mut terminal,
        paths,
        server,
        initial_snapshot,
        &runtime_identity,
        initial_details,
    );
    if let Err(error) = &result {
        let log = paths.state_dir.join("popup-actions.log");
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(log)
        {
            let client =
                std::env::var("WORKBENCH_TARGET_CLIENT").unwrap_or_else(|_| "unknown".into());
            let _ = writeln!(file, "sidebar-error client={client} error={error}");
        }
    }
    result
}

pub fn open_popup(
    server: &ServerIdentity,
    pane: &str,
    client: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    popup(server, pane, client, &["sidebar"])
}

pub fn open_popup_with_details(
    server: &ServerIdentity,
    pane: &str,
    client: &str,
    details: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    if details {
        popup(server, pane, client, &["sidebar", "--details"])
    } else {
        open_popup(server, pane, client)
    }
}

pub fn open_popup_detailed(
    server: &ServerIdentity,
    pane: &str,
    client: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    open_popup_with_details(server, pane, client, true)
}

pub(crate) fn popup(
    server: &ServerIdentity,
    pane: &str,
    client: &str,
    args: &[&str],
) -> Result<(), Box<dyn std::error::Error>> {
    crate::popup::open(server, pane, client, args, crate::popup::Sizing::Sidebar)
}

fn switch_return_to() -> crate::switcher::ReturnTo {
    if popup_mode() {
        crate::switcher::ReturnTo::SidebarPopup
    } else {
        crate::switcher::ReturnTo::SidebarPane
    }
}

fn switch_list(kind: &str) -> Result<bool, Box<dyn std::error::Error>> {
    let pane = source_pane().ok_or("sidebar source pane unavailable")?;
    let client = current_client()?;
    run_workbench(
        &[
            "switch",
            kind,
            "--pane",
            &pane,
            "--client",
            &client,
            "--return-to",
            switch_return_to().name(),
            "--language",
            crate::ui_language::name(),
        ],
        true,
    )
}

fn refresh_interval(visible: bool) -> Duration {
    Duration::from_secs(if visible { 1 } else { 5 })
}

fn sidebar_navigation(rows: &[Row]) -> NavigationList<Action> {
    let mut navigation = NavigationList::default();
    navigation.replace_rows(rows.iter().map(selection_key).collect());
    navigation.selection_visible = false;
    navigation
}

fn style_hover(line: Line<'static>, hovered: bool, palette: SidebarPalette) -> Line<'static> {
    if hovered {
        line.style(Style::default().bg(palette.raised))
    } else {
        line
    }
}

fn mark_foreground(mut line: Line<'static>, palette: SidebarPalette) -> Line<'static> {
    if let Some(first) = line.spans.iter_mut().find(|span| !span.content.is_empty()) {
        let marker = Span::styled("▏", first.style.fg(palette.accent));
        if first.content.starts_with(' ') {
            first.content.to_mut().remove(0);
        } else {
            // On narrow sidebars the status can fill the entire line.
            first.content = fit_text(&first.content, first.width().saturating_sub(1)).into();
        }
        line.spans.insert(0, marker);
    }
    line
}

fn is_foreground_agent(agent: &AgentSnapshot, pane: Option<&str>) -> bool {
    !agent.exited && pane == Some(agent.target.pane_id.as_str())
}

fn reveal_foreground_team(
    snapshot: &Snapshot,
    teams: &TeamIndex,
    pane: Option<&str>,
    last_worker: &mut Option<(String, String)>,
    expanded: &mut HashSet<String>,
    overrides: &HashMap<String, bool>,
) {
    let worker = pane.and_then(|pane| {
        let member = teams.get(pane)?;
        if member.name == "lead" || member.pane_missing || member.team_closed {
            return None;
        }
        let agent = snapshot.agents.iter().find(|agent| {
            is_foreground_agent(agent, Some(pane))
                && !agent.stale
                && agent.target.window_id == member.window
        })?;
        Some((&agent.instance_id, &member.key))
    });
    if worker != last_worker.as_ref().map(|(agent, team)| (agent, team)) {
        *last_worker = worker.map(|(agent, team)| {
            if overrides.get(team) != Some(&false) {
                expanded.insert(team.clone());
            }
            (agent.clone(), team.clone())
        });
    }
}

#[derive(Default, Clone)]
struct AgentFacets {
    query: String,
    selected: HashSet<String>,
    folded: HashSet<String>,
    search_folded: HashSet<String>,
}

impl AgentFacets {
    fn folds(&self) -> &HashSet<String> {
        if self.query.trim().is_empty() {
            &self.folded
        } else {
            &self.search_folded
        }
    }

    fn filtering(&self) -> bool {
        !self.selected.is_empty() || !self.query.trim().is_empty()
    }

    fn matches(&self, agent: &AgentSnapshot) -> bool {
        if !self.query.trim().is_empty() {
            let fields = [
                agent.label.as_str(),
                agent.thread_name.as_deref().unwrap_or_default(),
                agent.direction_manual_title.as_deref().unwrap_or_default(),
                agent.sidebar_subtitle.as_deref().unwrap_or_default(),
                agent_kind_name(agent.kind),
                &agent.target.session_name,
                &agent.target.window_name,
                &agent.target.pane_id,
            ]
            .into_iter()
            .chain(agent.sidebar_tags.iter().map(String::as_str))
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase();
            if !self
                .query
                .to_lowercase()
                .split_whitespace()
                .all(|word| fields.contains(word))
            {
                return false;
            }
        }
        self.selected.is_empty()
            || agent
                .sidebar_tags
                .iter()
                .any(|tag| self.selected.contains(tag))
    }

    fn options(&self, snapshot: &Snapshot, groups: bool) -> Vec<String> {
        let mut options = if groups {
            self.folds().clone()
        } else {
            self.selected.clone()
        };
        for agent in &snapshot.agents {
            options.extend(
                agent
                    .sidebar_tags
                    .iter()
                    .take(if groups { 1 } else { usize::MAX })
                    .cloned(),
            );
        }
        let mut options: Vec<_> = options.into_iter().collect();
        options.sort();
        options
    }

    fn toggle(&mut self, groups: bool, options: &[String], index: usize) {
        let set = if groups {
            &mut self.folded
        } else {
            &mut self.selected
        };
        if index == 0 {
            set.clear();
        } else if index == 1 {
            *set = options
                .iter()
                .filter(|name| groups || !set.contains(*name))
                .cloned()
                .collect();
        } else if let Some(name) = options.get(index - 2)
            && !set.remove(name)
        {
            set.insert(name.clone());
        }
    }
}

fn switch_sidebar_view(
    facets: &AgentFacets,
    paths: &Paths,
    view: &mut SidebarView,
    requested: SidebarView,
    snapshot: Option<&Snapshot>,
    detailed: bool,
    sort: AgentSort,
    teams: &TeamIndex,
    expanded: &HashSet<String>,
    state_filter: AgentStateFilter,
    focused: &FocusWindows,
    rows: &mut Vec<Row>,
    navigation: &mut NavigationList<Action>,
    tasks: &mut TaskList,
) -> io::Result<()> {
    persist_sidebar_view(paths, requested)?;
    *view = requested;
    if requested == SidebarView::Tasks {
        tasks.refresh(paths);
        *navigation = NavigationList::default();
        tasks.update_rows(rows, navigation);
        return Ok(());
    }
    *rows = snapshot
        .map(|value| {
            sidebar_rows(
                facets,
                value,
                detailed,
                sort,
                teams,
                expanded,
                *view,
                state_filter,
                focused,
            )
        })
        .unwrap_or_default();
    *navigation = sidebar_navigation(rows);
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DropdownKind {
    Facets(usize, char),
    Pins(usize),
    Views,
    TaskFilters,
    TaskSort,
}

struct HeaderDropdown {
    kind: DropdownKind,
    menu: NavigationList<Action>,
    pins: Vec<PinnedCard>,
    options: Vec<String>,
    choices: Vec<AgentChoice>,
}

impl DropdownKind {
    fn rows(self) -> usize {
        match self {
            Self::Pins(count) | Self::Facets(count, _) => count,
            Self::Views => SidebarView::ALL.len(),
            Self::TaskFilters => TASK_STATES.len(),
            Self::TaskSort => TASK_SORTS.len(),
        }
    }

    fn action(self) -> Action {
        match self {
            Self::Pins(_) => Action::Pinned,
            Self::Views => Action::View,
            Self::Facets(_, 'g') => Action::Sort,
            Self::Facets(_, key) => Action::Tool(key),
            Self::TaskFilters => Action::TaskFilters,
            Self::TaskSort => Action::Sort,
        }
    }

    fn area(self, width: u16, content_height: usize) -> Rect {
        let (left, menu_width) = match self {
            Self::Pins(_) | Self::Facets(..) => (0, width),
            Self::Views => (0, width.min(16)),
            Self::TaskFilters | Self::TaskSort => (width.saturating_sub(22), width.min(22)),
        };
        Rect::new(
            left,
            1,
            menu_width,
            content_height.saturating_sub(1).min(self.rows()) as u16,
        )
    }

    fn open(self, selected: usize) -> HeaderDropdown {
        let mut menu = NavigationList::default();
        menu.replace_rows(
            (0..self.rows())
                .map(|index| Some(index.to_string()))
                .collect(),
        );
        menu.select(selected);
        HeaderDropdown {
            kind: self,
            menu,
            pins: Vec::new(),
            options: Vec::new(),
            choices: Vec::new(),
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
enum AgentChoice {
    Heading(&'static str),
    ShowStates,
    State(usize, usize),
    ResetTags,
    Invert,
    Tag(usize, usize),
    Sort(AgentSort),
    FoldAll(bool),
    Group(usize),
    OnlyFolder,
    FolderStatus(usize, usize),
    Clear,
    Notice(String, String),
    Empty,
}

// The title is inert. The right-aligned action and close button each own
// their displayed columns, including when CJK text occupies two cells.
fn notification_header(
    width: u16,
    palette: SidebarPalette,
    selected: bool,
    empty: bool,
) -> HeaderLayout {
    let close = " × ";
    let action = if width < 23 {
        tr(" Clear ", " 清除 ")
    } else {
        tr(" Clear all ", " 全部清除 ")
    };
    let free = usize::from(width).saturating_sub(Span::raw(action).width() + 3);
    let title = tr(" Notifications", " 通知");
    let label = if Span::raw(title).width() <= free {
        title
    } else {
        tr(" Alerts", " 通知")
    };
    let mut name = fit_text(label, free);
    name.push_str(&" ".repeat(free - Span::raw(&name).width()));
    let mut title_part = header_spacer(0, palette.raised);
    title_part.text = name;
    title_part.style = title_part
        .style
        .fg(palette.header_foreground)
        .add_modifier(Modifier::BOLD);
    let clear = header_button(
        action,
        Action::ClearNotifications,
        if empty { palette.muted } else { palette.accent },
        if selected && !empty {
            palette.selection
        } else {
            palette.raised
        },
    );
    HeaderLayout {
        parts: vec![
            title_part,
            clear,
            header_button(close, Action::Close, palette.foreground, palette.raised),
        ],
    }
}

impl HeaderDropdown {
    fn folder(folder: &Folder, facets: &AgentFacets, snapshot: &Snapshot) -> Self {
        use AgentChoice::*;
        let mut options = facets.options(snapshot, true);
        options.retain(|name| name != &folder.name);
        options.insert(0, folder.name.clone());
        let mut choices = vec![Group(0), OnlyFolder, FoldAll(false), FoldAll(true)];
        for (i, count) in folder.counts.iter().enumerate() {
            if *count > 0 {
                choices.push(FolderStatus(i, *count));
            }
        }
        let mut menu = DropdownKind::Facets(choices.len(), 'i').open(0);
        menu.options = options;
        menu.choices = choices;
        menu
    }

    fn agents(key: char, snapshot: &Snapshot, facets: &AgentFacets) -> Self {
        use AgentChoice::*;
        let options = if key == 'b' {
            Vec::new()
        } else {
            facets.options(snapshot, key == 'g')
        };
        let mut choices = Vec::new();
        match key {
            'f' => {
                choices.push(ShowStates);
                for (i, state) in FILTERED_AGENT_STATES.iter().enumerate() {
                    choices.push(State(
                        i,
                        snapshot
                            .agents
                            .iter()
                            .filter(|a| !a.exited && a.display_state == *state)
                            .count(),
                    ));
                }
                choices.push(State(
                    FILTERED_AGENT_STATES.len(),
                    snapshot.agents.iter().filter(|a| a.exited).count(),
                ));
                choices.extend([ResetTags, Invert]);
                for (i, tag) in options.iter().enumerate() {
                    choices.push(Tag(
                        i,
                        snapshot
                            .agents
                            .iter()
                            .filter(|a| a.sidebar_tags.contains(tag))
                            .count(),
                    ));
                }
            }
            'g' => {
                choices.extend([
                    Heading(tr("Sort", "排序")),
                    Sort(AgentSort::Grouped),
                    Sort(AgentSort::Prioritized),
                    Heading(tr("Groups", "分组")),
                    FoldAll(!options.iter().any(|x| facets.folds().contains(x))),
                ]);
                choices.extend((0..options.len()).map(Group));
            }
            _ => {
                choices.push(Clear);
                let mut events: Vec<_> = snapshot
                    .agents
                    .iter()
                    .filter_map(|agent| {
                        agent
                            .attention
                            .as_ref()
                            .filter(|event| !event.seen)
                            .map(|event| (event, agent))
                    })
                    .collect();
                events.sort_by_key(|(event, _)| std::cmp::Reverse(event.since_unix_ms));
                for (event, a) in events {
                    choices.push(Notice(
                        event.id.clone(),
                        format!("{} · {}", agent_topic(a), state_name(a.display_state)),
                    ));
                }
                if choices.len() == 1 {
                    choices.push(Empty);
                }
            }
        }
        let mut d = DropdownKind::Facets(choices.len(), key).open(0);
        d.menu.replace_rows(
            choices
                .iter()
                .enumerate()
                .map(|(i, choice)| (!matches!(choice, Heading(_) | Empty)).then(|| i.to_string()))
                .collect(),
        );
        d.menu.select(1);
        d.options = options;
        d.choices = choices;
        d
    }

    fn refresh_notifications(&mut self, snapshot: &Snapshot, facets: &AgentFacets) {
        if !matches!(self.kind, DropdownKind::Facets(_, 'b')) {
            return;
        }
        let mut refreshed = Self::agents('b', snapshot, facets);
        if self.choices == refreshed.choices {
            return;
        }
        // Never transfer a pressed row or keyboard selection to a new event.
        if let Some(AgentChoice::Notice(id, _)) = self.choices.get(self.menu.selected)
            && let Some(index) = refreshed
                .choices
                .iter()
                .position(|item| matches!(item,AgentChoice::Notice(other,_) if id==other))
        {
            refreshed.menu.select(index);
        }
        *self = refreshed;
    }

    fn notification_controls(&self, area: Rect, palette: SidebarPalette) -> Vec<(Rect, Action)> {
        if !matches!(self.kind, DropdownKind::Facets(_, 'b')) || self.menu.scroll != 0 {
            return Vec::new();
        }
        notification_header(
            area.width,
            palette,
            false,
            self.choices.len() == 2 && matches!(self.choices[1], AgentChoice::Empty),
        )
        .regions(area)
    }

    fn pins(cards: &[PinnedCard]) -> Self {
        let mut dropdown = DropdownKind::Pins(cards.len()).open(0);
        dropdown.pins = cards.to_vec();
        dropdown
    }

    fn views(view: SidebarView) -> Self {
        DropdownKind::Views.open(
            SidebarView::ALL
                .iter()
                .position(|item| *item == view)
                .unwrap(),
        )
    }

    fn task_sort(sort: TaskSort) -> Self {
        DropdownKind::TaskSort.open(
            TASK_SORTS
                .iter()
                .position(|&option| option == sort)
                .unwrap(),
        )
    }

    fn render(
        &self,
        frame: &mut ratatui::Frame,
        area: Rect,
        facets: &AgentFacets,
        states: AgentStateFilter,
        sort: AgentSort,
        tasks: &TaskList,
        palette: SidebarPalette,
    ) {
        frame.render_widget(Clear, area);
        let style = Style::default().bg(palette.raised);
        self.menu.render(frame, |index, selected| {
            let (icon, label, color) = match self.kind {
                DropdownKind::Facets(..) => {
                    use AgentChoice::*;
                    let check = |on| if on { "✓" } else { " " };
                    let normal = palette.header_foreground;
                    let accent = palette.accent;
                    match &self.choices[index] {
                        Heading(label) => (" ", label.to_string(), palette.muted),
                        ShowStates => (
                            "↺",
                            if area.width < 19 {
                                tr("States Show all", "状态 显示全部")
                            } else {
                                tr("Agent states  Show all", "智能体状态  显示全部")
                            }
                            .into(),
                            accent,
                        ),
                        State(i, count) => {
                            let (label, on, color) =
                                if let Some(state) = FILTERED_AGENT_STATES.get(*i) {
                                    (
                                        state_name(*state),
                                        states.visible[*i],
                                        state_color_with_palette(*state, palette),
                                    )
                                } else {
                                    (tr("Closed", "已关闭"), states.closed, palette.muted)
                                };
                            (
                                if on && states != AgentStateFilter::default() {
                                    "✓"
                                } else {
                                    "●"
                                },
                                format!("{label}  {count}"),
                                color,
                            )
                        }
                        ResetTags => ("↺", tr("Tags     Reset", "标签     重置").into(), accent),
                        Invert => ("↔", tr("Invert tags", "反选标签").into(), normal),
                        Tag(i, count) => (
                            check(facets.selected.contains(&self.options[*i])),
                            format!("{}  {count}", self.options[*i]),
                            normal,
                        ),
                        Sort(value) => (
                            check(*value == sort),
                            if *value == AgentSort::Grouped {
                                tr("By Tag", "按标签")
                            } else {
                                tr("By Priority", "按优先级")
                            }
                            .into(),
                            normal,
                        ),
                        FoldAll(fold) => (
                            if *fold { "▸" } else { "▾" },
                            if *fold {
                                tr("Collapse all", "全部收起")
                            } else {
                                tr("Expand all", "全部展开")
                            }
                            .into(),
                            accent,
                        ),
                        OnlyFolder => (
                            "›",
                            tr("Expand only this folder", "仅展开此文件夹").into(),
                            accent,
                        ),
                        FolderStatus(i, n) => {
                            let state = FILTERED_AGENT_STATES[*i];
                            (
                                glyph(state),
                                format!("{}  {n}", state_name(state)),
                                state_color_with_palette(state, palette),
                            )
                        }
                        Group(i) => (
                            if facets.folds().contains(&self.options[*i]) {
                                "▸"
                            } else {
                                "▾"
                            },
                            self.options[*i].clone(),
                            normal,
                        ),
                        Clear => {
                            return notification_header(
                                area.width,
                                palette,
                                selected,
                                matches!(self.choices.get(1), Some(Empty)),
                            )
                            .line();
                        }
                        Notice(_, label) => ("●", label.clone(), normal),
                        Empty => (
                            " ",
                            tr("No notifications", "暂无通知").into(),
                            palette.muted,
                        ),
                    }
                }
                DropdownKind::Pins(_) => {
                    let label = match &self.pins[index] {
                        PinnedCard::Session(session) => session.session_name.as_str(),
                        PinnedCard::Agent(card) => pin_title(card),
                        PinnedCard::Worker(agent, _) => agent_topic(agent),
                    };
                    (
                        "",
                        format!("{}  {}", index + 1, label),
                        palette.header_foreground,
                    )
                }
                DropdownKind::Views => {
                    let view = SidebarView::ALL[index];
                    (
                        view.icon(),
                        view.label().to_owned(),
                        palette.header_foreground,
                    )
                }
                DropdownKind::TaskFilters => {
                    let state = TASK_STATES[index];
                    let label = format!(
                        "{} {} ({})",
                        index + 1,
                        task_state_label(state),
                        tasks.filters.counts[index]
                    );
                    let (indicator, color) = if tasks.filters.visible[index] {
                        ("●", task_state_color(state, palette))
                    } else {
                        ("○", palette.muted)
                    };
                    (indicator, label, color)
                }
                DropdownKind::TaskSort => {
                    let sort = TASK_SORTS[index];
                    let icon = task_sort_icon(sort);
                    let label = if sort == tasks.sort {
                        format!("{} ✓", task_sort_label(sort))
                    } else {
                        task_sort_label(sort).to_owned()
                    };
                    (icon, label, palette.header_foreground)
                }
            };
            icon_title_line_with_palette(
                icon,
                &label,
                area.width,
                style.fg(color),
                style.fg(palette.header_foreground),
                selected,
                palette,
            )
        });
    }
}

fn apply_shared_preference<T: Copy + Eq>(
    current: &mut T,
    pending: &mut Option<(T, Instant)>,
    shared: Option<T>,
) -> bool {
    if let Some((requested, at)) = *pending {
        if shared == Some(requested) || at.elapsed() >= Duration::from_secs(3) {
            *pending = None;
        } else {
            return false;
        }
    }
    if let Some(value) = shared
        && value != *current
    {
        *current = value;
        return true;
    }
    false
}

fn orphan_folder_sidebar(server: &ServerIdentity) -> bool {
    let Ok(pane) = std::env::var("TMUX_PANE") else {
        return false;
    };
    crate::tmux::Tmux::new(server.clone()).output_with_timeout(
        &["display-message","-p","-t",&pane,"#{pane_pid}|#{window_panes}|#{window_linked}|#{@pane_role}|#{?@workbench_agent_folder,1,0}"],
        Duration::from_millis(250)
    ).is_ok_and(|row|row.trim()==format!("{}|1|0|sidebar|1",std::process::id()))
}

fn event_loop(
    terminal: &mut Terminal<crate::popup_surface::Surface<CrosstermBackend<io::Stdout>>>,
    paths: &Paths,
    server: &ServerIdentity,
    initial_snapshot: Result<
        (Snapshot, Option<crate::tmux::SurfaceInventory>),
        Box<dyn std::error::Error>,
    >,
    runtime_identity: &str,
    initial_details: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let socket = paths.socket_for_server(&server.key);
    let fetch_socket = socket.clone();
    let (refresh_tx, refresh_rx) = mpsc::sync_channel::<bool>(1);
    let visibility_pane = std::env::var("TMUX_PANE").ok();
    let is_popup = popup_mode();
    let (snapshot_tx, snapshot_rx) = mpsc::sync_channel(1);
    let low_process_churn = Config::load(&paths.config_file())
        .map(|config| config.detection.low_process_churn)
        .unwrap_or(false);
    let initial_refresh_needed = initial_snapshot
        .as_ref()
        .ok()
        .and_then(|(_, surface)| surface.as_ref())
        .and_then(|surface| surface.sidebar.as_ref())
        .is_none();
    let refresh_paths = paths.clone();
    let refresh_server = server.clone();
    std::thread::spawn(move || {
        let mut visible = true;
        // A newly started daemon may not have built its shared pane inventory
        // yet. Ask it to refresh while we retry so startup does not wait for a
        // later user interaction to hydrate the sidebar cache.
        let mut refresh_surface = initial_refresh_needed;
        while let Ok(interactive) = refresh_rx.recv() {
            let fetched =
                match fetch_sidebar_frame(&fetch_socket, interactive, &mut refresh_surface) {
                    Ok(fetched) => fetched,
                    Err(error) => {
                        // Retain the last frame if the shared core is temporarily busy.
                        let _ = snapshot_tx.try_send((Err(error.to_string()), visible, None));
                        continue;
                    }
                };
            let surface = fetched.1.as_ref();
            if let Some(now_visible) = surface.and_then(|surface| {
                visibility_pane
                    .as_ref()
                    .and_then(|pane| surface.visibility.get(pane))
            }) {
                visible = *now_visible;
            }
            let shared_palette = surface.map(SidebarPalette::from_surface);
            let (snapshot, surface) = fetched;
            let result = sidebar_state(&refresh_paths, &refresh_server, snapshot, surface.as_ref());
            let _ = snapshot_tx.try_send((result, visible, shared_palette));
        }
    });
    let mut detailed = initial_details;
    let mut agent_sort = Config::load(&paths.config_file())
        .map(|config| config.sidebar.agent_sort)
        .unwrap_or_default();
    let mut view = persisted_sidebar_view(paths).unwrap_or(SidebarView::Agents);
    let initial_palette = initial_snapshot
        .as_ref()
        .ok()
        .and_then(|(_, surface)| surface.as_ref())
        .map(SidebarPalette::from_surface);
    let initial_state = initial_snapshot
        .map_err(|error| error.to_string())
        .and_then(|(snapshot, surface)| sidebar_state(paths, server, snapshot, surface.as_ref()));
    let (mut snapshot, initial_data, mut pin_order, mut foreground_pane) = match initial_state {
        Ok(frame) => (
            Some(frame.snapshot),
            frame.data,
            frame.pin_order,
            frame.foreground_pane,
        ),
        Err(_) => (
            None,
            SharedSidebarData::default(),
            SidebarPinOrder::default(),
            None,
        ),
    };
    if let Some(saved) = initial_data.sort {
        agent_sort = saved;
    }
    let mut teams = initial_data.teams;
    let mut focused = initial_data.focused;
    let mut focused_sessions = initial_data.sessions;
    let mut branches = initial_data.branches;
    let mut selection_targets = initial_data.selection_targets;
    let mut pending_view = None;
    let mut pending_sort = None;
    let store = expansion::Store::new(paths, server);
    let wake = if is_popup {
        None
    } else {
        crate::layout::sidebar_window(server)
            .and_then(|window| expansion::Wake::listen(paths, server, &window).ok())
    };
    let mut disclosure = store.read().unwrap_or_default();
    let mut pending_disclosure = None;
    let mut folder_edit: Option<FolderEdit> = None;
    let mut expanded = HashSet::new();
    for (key, open) in &disclosure.teams {
        set_membership(&mut expanded, key, *open);
    }

    let mut pinned_scroll = 0;

    let mut pinned_entries = Vec::new();
    let mut last_worker = None;
    if let Some(snapshot) = &snapshot {
        reveal_foreground_team(
            snapshot,
            &teams,
            foreground_pane.as_deref(),
            &mut last_worker,
            &mut expanded,
            &disclosure.teams,
        );
    }
    let mut facets = AgentFacets {
        folded: disclosure.folded.clone(),
        ..Default::default()
    };
    let mut searching = false;
    let mut tool_key = None;
    let mut toolbar = HeaderLayout::default();
    let mut state_filter = AgentStateFilter::default();
    let mut rows = snapshot
        .as_ref()
        .map(|snapshot| {
            sidebar_rows(
                &facets,
                snapshot,
                detailed,
                agent_sort,
                &teams,
                &expanded,
                view,
                state_filter,
                &focused,
            )
        })
        .unwrap_or_default();
    let mut focus_cards = Vec::new();
    let mut navigation = sidebar_navigation(&rows);
    let mut tasks = TaskList::default();
    if view == SidebarView::Tasks {
        tasks.refresh(paths);
        navigation.selection_visible = true;
        tasks.update_rows(&mut rows, &mut navigation);
    }
    let mut dropdown: Option<HeaderDropdown> = None;
    let mut acknowledged = HashSet::<String>::new();
    let mut startup_selection = None;
    if let Some(snapshot) = &snapshot
        && let Some(index) = initial_row(&rows, snapshot, &selection_targets, is_popup)
    {
        if !is_popup {
            startup_selection = selection_key(&rows[index]);
        }
        navigation.select(index);
        navigation.selection_visible = false;
    }
    let mut disconnected = snapshot.is_none();
    let mut last_success = snapshot.as_ref().map(|_| Instant::now());
    let mut last_failure_log: Option<Instant> = None;
    let mut visible = true;
    let mut next_refresh = Instant::now();
    let mut next_task_refresh = Instant::now() + refresh_interval(true);
    let mut palette = initial_palette.unwrap_or_default();
    let mut dirty = true;
    let mut initial_selection = snapshot.is_none();
    let mut last_size = None;
    let mut header_layout = HeaderLayout::default();
    let mut runtime_registered = is_popup;
    loop {
        if let Ok((result, now_visible, shared_palette)) = snapshot_rx.try_recv() {
            if let Some(updated) = shared_palette {
                if updated != palette {
                    palette = updated;
                }
            }
            if now_visible && !visible {
                pending_disclosure = store.read().ok();
                last_worker = None;
            }
            visible = now_visible;
            // Low-churn mode avoids subprocesses using a cached inventory;
            // keep IPC fresh even if a window becomes visible without a
            // focus event, rather than waiting for the slow visibility probe.
            next_refresh = Instant::now() + refresh_interval(visible || low_process_churn);
            match result {
                Ok(SidebarFrame {
                    snapshot: mut fetched,
                    data,
                    pin_order: refreshed_order,
                    foreground_pane: current_pane,
                }) => {
                    // A frame already in flight when Clear all was clicked can
                    // contain events the daemon has since acknowledged.
                    if !acknowledged.is_empty() {
                        let mut stale = HashSet::new();
                        for event in fetched
                            .agents
                            .iter_mut()
                            .filter_map(|a| a.attention.as_mut())
                        {
                            if !event.seen && acknowledged.contains(&event.id) {
                                event.seen = true;
                                stale.insert(event.id.clone());
                            }
                        }
                        acknowledged = stale;
                    }
                    if let Some(menu) = &mut dropdown {
                        menu.refresh_notifications(&fetched, &facets);
                    }
                    foreground_pane = current_pane;
                    pin_order = refreshed_order;
                    let view_changed =
                        apply_shared_preference(&mut view, &mut pending_view, data.view);
                    apply_shared_preference(&mut agent_sort, &mut pending_sort, data.sort);
                    teams = data.teams;
                    focused = data.focused;
                    focused_sessions = data.sessions;
                    branches = data.branches;
                    selection_targets = data.selection_targets;
                    reveal_foreground_team(
                        &fetched,
                        &teams,
                        foreground_pane.as_deref(),
                        &mut last_worker,
                        &mut expanded,
                        &disclosure.teams,
                    );
                    if view_changed {
                        dropdown = None;
                        navigation = sidebar_navigation(&[]);
                    }
                    if view == SidebarView::Tasks {
                        if view_changed {
                            tasks.refresh(paths);
                            navigation.selection_visible = true;
                            tasks.update_rows(&mut rows, &mut navigation);
                        }
                    } else {
                        rows = sidebar_rows(
                            &facets,
                            &fetched,
                            detailed,
                            agent_sort,
                            &teams,
                            &expanded,
                            view,
                            state_filter,
                            &focused,
                        );
                        navigation.replace_rows(rows.iter().map(selection_key).collect());
                    }
                    disconnected = false;
                    last_success = Some(Instant::now());
                    if initial_selection && view != SidebarView::Tasks {
                        initial_selection = false;
                        let index = initial_row(&rows, &fetched, &selection_targets, is_popup);
                        if !is_popup {
                            startup_selection = index.and_then(|index| selection_key(&rows[index]));
                        }
                        navigation.select(index.unwrap_or(0));
                        navigation.selection_visible = false;
                    } else if let Some(selected) = startup_selection.as_ref() {
                        let current = current_agent_selection(&rows, &fetched, &selection_targets)
                            .and_then(|index| selection_key(&rows[index]));
                        if current.as_ref() != Some(selected) {
                            // The sidebar can start while it is temporarily
                            // focused, before tmux returns to the main pane.
                            // Do not retain that stale automatic scroll after
                            // a newer shared frame observes the focus change.
                            navigation = sidebar_navigation(&rows);
                            startup_selection = None;
                        }
                    }
                    snapshot = Some(fetched);
                }
                Err(error) => {
                    // Keep the snapshot and its verified team identities together
                    // through a scan, IPC, or tmux inventory hiccup. Never mix
                    // a new snapshot with an empty or obsolete team index.
                    disconnected = last_success
                        .is_none_or(|success| success.elapsed() >= Duration::from_secs(3));
                    if last_failure_log.is_none_or(|last| last.elapsed() >= Duration::from_secs(60))
                    {
                        append_sidebar_log(
                            paths,
                            &format!("snapshot-error socket={} error={error}", socket.display()),
                        );
                        last_failure_log = Some(Instant::now());
                    }
                }
            }
            dirty = true;
        }
        let mut refold = false;
        if let Some(edit) = folder_edit.take() {
            if facets.query.trim().is_empty() {
                pending_disclosure = Some(store.change(|state| edit.apply(&mut state.folded))?);
            } else {
                edit.apply(&mut facets.search_folded);
                refold = true;
            }
        }
        if refold
            || pending_disclosure
                .as_ref()
                .is_some_and(|latest| latest != &disclosure)
        {
            if let Some(latest) = pending_disclosure.take() {
                if latest.pins_collapsed != disclosure.pins_collapsed {
                    pinned_scroll = 0;
                }
                disclosure = latest;
            }
            facets.folded.clone_from(&disclosure.folded);
            for (key, open) in &disclosure.teams {
                set_membership(&mut expanded, key, *open);
            }
            navigation.cancel_press();
            if let Some(snapshot) = &snapshot {
                if let Some(menu) = &mut dropdown
                    && matches!(menu.kind, DropdownKind::Facets(_, 'g'))
                {
                    for choice in &mut menu.choices {
                        if let AgentChoice::FoldAll(fold) = choice {
                            *fold = !menu.options.iter().any(|x| facets.folds().contains(x));
                        }
                    }
                }
                if view == SidebarView::Agents {
                    rows = sidebar_rows(
                        &facets,
                        snapshot,
                        detailed,
                        agent_sort,
                        &teams,
                        &expanded,
                        view,
                        state_filter,
                        &focused,
                    );
                    navigation.replace_rows(rows.iter().map(selection_key).collect());
                }
            }
            dirty = true;
        }
        if Instant::now() >= next_refresh {
            let _ = refresh_tx.try_send(false);
            next_refresh = Instant::now() + refresh_interval(visible || low_process_churn);
        }
        if view == SidebarView::Tasks && Instant::now() >= next_task_refresh {
            tasks.refresh(paths);
            tasks.update_rows(&mut rows, &mut navigation);
            next_task_refresh = Instant::now() + refresh_interval(visible);
            dirty = true;
        }
        let size = terminal.size()?;
        let body_height = usize::from(size.height).max(1);
        let footer_height = 2 * usize::from(popup_mode());
        let content_height = body_height.saturating_sub(footer_height);
        let tools = usize::from(view == SidebarView::Agents && searching && content_height >= 4);
        if last_size != Some(size) {
            last_size = Some(size);
            dirty = true;
        }
        let task_view = view == SidebarView::Tasks;
        let notice = if task_view {
            tasks.notice()
        } else {
            connection_notice(disconnected, snapshot.is_some())
        };
        if dirty {
            focus_cards = build_pinned_cards(
                view,
                detailed,
                agent_sort,
                &teams,
                &expanded,
                &focused,
                &focused_sessions,
                snapshot.as_ref(),
            );
            if view == SidebarView::Agents
                && (facets.filtering() || state_filter != AgentStateFilter::default())
            {
                focus_cards.retain(|card| {
                    card.agent()
                        .is_some_and(|a| state_filter.matches(a) && facets.matches(a))
                });
            }
            pin_order.sort(&mut focus_cards);
        }
        let capacity = if disclosure.pins_collapsed {
            0
        } else {
            pin_capacity(content_height - tools, notice)
        };
        let shown_focus = capacity.min(focus_cards.len());
        if dirty {
            pinned_entries = if capacity == 0 {
                Vec::new()
            } else {
                pinned_sidebar_entries(&focus_cards, state_filter)
            };
            // A refresh must not retarget a pending click or Enter to a different pin.
            if dropdown.as_ref().is_some_and(|d| {
                matches!(d.kind, DropdownKind::Pins(_))
                    && !d
                        .pins
                        .iter()
                        .map(PinnedCard::action)
                        .eq(focus_cards.iter().map(PinnedCard::action))
            }) {
                dropdown = None;
            }
            let leading: Vec<_> = pinned_entries
                .iter()
                .map(|card| (Rect::new(0, 0, 1, 1), card.action()))
                .collect();
            navigation.set_leading_actions(&leading);
        }
        let shown_entries = capacity.min(pinned_entries.len());
        pinned_scroll = pinned_scroll.min(pinned_entries.len().saturating_sub(shown_entries));
        let shown_pins = &pinned_entries[pinned_scroll..pinned_scroll + shown_entries];
        let mut viewport = SidebarViewport::new(content_height - tools, notice, shown_entries);
        viewport.first_row += tools;
        let menu_area = dropdown
            .as_ref()
            .map(|menu| menu.kind.area(size.width, content_height))
            .unwrap_or_default();
        if let Some(dropdown) = &mut dropdown {
            dropdown.menu.set_viewport(menu_area);
        }
        navigation.set_viewport(Rect::new(
            0,
            viewport.first_row as u16,
            size.width,
            viewport.row_height as u16,
        ));
        if dirty {
            let hovered_action = match &navigation.hovered {
                Some(Hit::Action(action)) => Some(action),
                _ => None,
            };
            let active_dropdown = dropdown.as_ref().map(|menu| menu.kind.action());
            header_layout = HeaderLayout::new(
                size.width,
                view,
                agent_sort,
                focus_cards.len(),
                shown_focus,
                HeaderState {
                    tasks: tasks.filters,
                    task_sort: tasks.sort,
                },
                active_dropdown.as_ref().or(hovered_action),
                palette,
            );
            if view == SidebarView::Agents {
                for part in &mut header_layout.parts {
                    let active = match part.action {
                        Some(Action::Tool('/')) => searching || !facets.query.is_empty(),
                        Some(Action::Tool('f')) => {
                            !facets.selected.is_empty()
                                || state_filter != AgentStateFilter::default()
                        }
                        Some(Action::Tool('b')) => snapshot.as_ref().is_some_and(|s| {
                            s.agents
                                .iter()
                                .any(|a| a.attention.as_ref().is_some_and(|e| !e.seen))
                        }),
                        _ => false,
                    };
                    if active {
                        part.style = part.style.fg(palette.accent).add_modifier(Modifier::BOLD);
                    }
                }
            }
            if tools > 0 {
                toolbar = HeaderLayout::search(size.width, &facets, palette);
            }
            terminal.draw(|frame| {
                let area = frame.area();
                let mut header = vec![header_layout.line()];
                if tools > 0 {
                    header.push(toolbar.line());
                }
                for card in shown_pins {
                    let action = card.action();
                    let selected = navigation.focused_action() == Some(&action);
                    let lines = render_pinned_card_with_palette(
                        card, selected, area.width, palette, &branches,
                    );
                    let foreground = card.agent().is_some_and(|agent| {
                        is_foreground_agent(agent, foreground_pane.as_deref())
                    });
                    header.extend(lines.map(|line| {
                        let line = if foreground {
                            mark_foreground(line, palette)
                        } else {
                            line
                        };
                        style_hover(line, !selected && hovered_action == Some(&action), palette)
                    }));
                }
                if let Some(notice) = notice {
                    let notice = match notice {
                        "disconnected" => crate::ui_language::text("disconnected", "已断开"),
                        "stale · reconnecting" => {
                            crate::ui_language::text("stale · reconnecting", "数据过期 · 正在重连")
                        }
                        _ => notice,
                    };
                    header.push(Line::from(Span::styled(
                        notice,
                        muted_style_with_palette(palette),
                    )));
                }
                frame.render_widget(Paragraph::new(header), area);
                crate::navigation_list::separator_with_color(
                    frame,
                    Rect::new(0, (viewport.first_row - 1) as u16, area.width, 1),
                    palette.muted,
                );
                navigation.render(frame, |index, selected| {
                    let row = &rows[index];
                    let line = if let (SidebarView::Sessions, Row::Session(session)) = (view, row)
                        && area.width >= 8
                    {
                        let mut line = render_sidebar_row_with_palette(
                            row,
                            selected,
                            area.width - 3,
                            &focused,
                            palette,
                            &branches,
                        );
                        let mut style = Style::default().fg(
                            if focused_sessions.contains(&session.session_id) {
                                palette.accent
                            } else {
                                palette.muted
                            },
                        );
                        if selected {
                            style = style.bg(palette.selection);
                        }
                        line.spans.push(Span::styled("  ", style));
                        line
                    } else {
                        render_sidebar_row_with_palette(
                            row, selected, area.width, &focused, palette, &branches,
                        )
                    };
                    let line = match row {
                        Row::Agent(agent)
                        | Row::AgentSub(agent, _)
                        | Row::Team(agent, _)
                        | Row::TeamSub(agent, _, _)
                        | Row::TeamWorker(agent, _)
                        | Row::TeamWorkerSub(agent, _)
                            if is_foreground_agent(agent, foreground_pane.as_deref()) =>
                        {
                            mark_foreground(line, palette)
                        }
                        _ => line,
                    };
                    style_hover(line, !selected && navigation.is_hovered(index), palette)
                });
                if rows.is_empty()
                    && notice != Some("disconnected")
                    && (view != SidebarView::Agents || focus_cards.is_empty())
                {
                    frame.render_widget(
                        Paragraph::new(match view {
                            SidebarView::Agents
                                if facets.filtering()
                                    || state_filter != AgentStateFilter::default() =>
                            {
                                tr("No matching agents", "没有匹配的智能体")
                            }
                            SidebarView::Agents => {
                                crate::ui_language::text("no agents", "暂无智能体")
                            }
                            SidebarView::Sessions => {
                                crate::ui_language::text("no sessions", "暂无会话")
                            }
                            SidebarView::Tasks => tasks.empty_text(),
                        })
                        .style(muted_style_with_palette(palette)),
                        Rect::new(
                            0,
                            viewport.first_row as u16,
                            area.width,
                            1.min(area.height.saturating_sub(viewport.first_row as u16)),
                        ),
                    );
                }
                if popup_mode() && area.height > 0 {
                    crate::navigation_list::separator_with_color(
                        frame,
                        Rect::new(
                            0,
                            area.height.saturating_sub(2),
                            area.width,
                            u16::from(area.height > 1),
                        ),
                        palette.muted,
                    );
                    frame.render_widget(
                        Paragraph::new(render_close_with_palette(
                            area.width,
                            hovered_action,
                            palette,
                        )),
                        Rect::new(0, area.height - 1, area.width, 1),
                    );
                }
                if let Some(menu) = &dropdown {
                    menu.render(
                        frame,
                        menu_area,
                        &facets,
                        state_filter,
                        agent_sort,
                        &tasks,
                        palette,
                    );
                }
            })?;
            if !runtime_registered && snapshot.is_some() {
                crate::layout::register_sidebar_runtime(server, runtime_identity)?;
                runtime_registered = true;
            }
            dirty = false;
        }

        let input = if let Some(key) = tool_key.take() {
            Event::Key(event::KeyEvent::new(key, event::KeyModifiers::NONE))
        } else if let Some(input) = terminal.backend_mut().take_pending_input() {
            input
        } else {
            let timeout = Duration::from_millis(if visible { 50 } else { 250 });
            if let Some(wake) = &wake {
                if !event::poll(Duration::ZERO)? {
                    if wake.wait(timeout)? {
                        pending_disclosure = store.read().ok();
                        let _ = refresh_tx.try_send(false);
                        next_refresh = Instant::now() + refresh_interval(true);
                        continue;
                    }
                    if !event::poll(Duration::ZERO)? {
                        continue;
                    }
                }
            } else if !event::poll(timeout)? {
                continue;
            }
            event::read()?
        };
        // tmux expands the sidebar when its last sibling exits. Only retire
        // ourselves in a managed, unlinked folder window. Never close a shell.
        if !is_popup && matches!(input, Event::Resize(..)) && orphan_folder_sidebar(server) {
            return Ok(());
        }
        let Some(input) = terminal.backend_mut().input(input)? else {
            continue;
        };
        if matches!(input, Event::FocusGained | Event::Key(_) | Event::Mouse(_)) {
            // Never move the viewport underneath a pending click or undo the
            // user's own selection when the next shared frame arrives.
            startup_selection = None;
        }
        if matches!(input, Event::FocusGained) || (!visible && !matches!(input, Event::FocusLost)) {
            pending_disclosure = store.read().ok();
            let _ = refresh_tx.try_send(true);
            visible = true;
            next_refresh = Instant::now() + refresh_interval(true);
        }
        dirty = true;
        // A header click can switch panels in one gesture. Consume the press
        // when the active trigger was clicked again, so it just closes.
        if let Event::Mouse(mouse) = &input
            && mouse.row == 0
            && mouse.kind == MouseEventKind::Down(MouseButton::Left)
        {
            let hit = header_layout
                .regions(Rect::new(0, 0, size.width, 1))
                .into_iter()
                .find(|(r, _)| r.contains((mouse.column, 0).into()))
                .map(|(_, a)| a);
            let same = dropdown
                .take()
                .is_some_and(|d| Some(d.kind.action()) == hit)
                || (searching && hit == Some(Action::Tool('/')));
            searching = false;
            if same {
                navigation.cancel_press();
                continue;
            }
        }
        if let Some(menu) = &mut dropdown {
            let kind = menu.kind;
            let (selected, close) = match input {
                Event::Key(key)
                    if key.modifiers.contains(event::KeyModifiers::CONTROL)
                        && (key.code == KeyCode::Char('c')
                            || is_popup && key.code == KeyCode::Char('d')) =>
                {
                    return Ok(());
                }
                Event::Key(key) if key.kind == KeyEventKind::Press => match key.code {
                    KeyCode::Esc | KeyCode::Tab | KeyCode::BackTab => (None, true),
                    KeyCode::Char(number @ '1'..='9') if matches!(kind, DropdownKind::Pins(_)) => {
                        let index = number as usize - '1' as usize;
                        (
                            (index < menu.pins.len()).then_some(index),
                            index < menu.pins.len(),
                        )
                    }
                    KeyCode::Char(c @ ('f' | 'g' | 'b' | '/'))
                        if matches!(kind, DropdownKind::Facets(..)) =>
                    {
                        if !matches!(kind,DropdownKind::Facets(_,k) if c==k) {
                            tool_key = Some(KeyCode::Char(c));
                        }
                        (None, true)
                    }
                    KeyCode::Char('f') if kind == DropdownKind::TaskFilters => (None, true),
                    KeyCode::Char('o') if kind == DropdownKind::TaskSort => (None, true),
                    KeyCode::Enter => (
                        Some(menu.menu.selected),
                        !matches!(kind, DropdownKind::TaskFilters | DropdownKind::Facets(..)),
                    ),
                    KeyCode::Char(' ')
                        if matches!(kind, DropdownKind::TaskFilters | DropdownKind::Facets(..)) =>
                    {
                        (Some(menu.menu.selected), false)
                    }
                    KeyCode::Char('1'..='6') if kind == DropdownKind::TaskFilters => {
                        let index = task_filter_shortcut(key.code).unwrap();
                        menu.menu.select(index);
                        (Some(index), false)
                    }
                    _ => {
                        menu.menu.navigate(key.code);
                        (None, false)
                    }
                },
                Event::Mouse(mouse) => {
                    if matches!(
                        mouse.kind,
                        MouseEventKind::Down(MouseButton::Left | MouseButton::Right)
                    ) && !menu_area.contains((mouse.column, mouse.row).into())
                    {
                        (None, true)
                    } else {
                        let controls = menu.notification_controls(menu_area, palette);
                        match menu.menu.mouse(mouse, &controls) {
                            Some(Hit::Action(Action::Close)) => (None, true),
                            Some(Hit::Action(Action::ClearNotifications)) => (Some(0), false),
                            Some(Hit::Item(_))
                                if !controls.is_empty() && menu.menu.selected == 0 =>
                            {
                                (None, false)
                            }
                            Some(Hit::Item(_)) => (
                                Some(menu.menu.selected),
                                !matches!(
                                    kind,
                                    DropdownKind::TaskFilters | DropdownKind::Facets(..)
                                ),
                            ),
                            _ => (None, false),
                        }
                    }
                }
                Event::FocusLost => {
                    navigation.blur();
                    (None, true)
                }
                _ => (None, false),
            };
            if close {
                dropdown = None;
            }
            if let Some(index) = selected {
                match kind {
                    DropdownKind::Facets(_, _) => {
                        use AgentChoice::*;
                        if let (Some(menu), Some(snapshot)) = (&mut dropdown, &mut snapshot) {
                            let mut close = false;
                            let mut new_sort = None;
                            let filter_folder = matches!(menu.choices[index], FolderStatus(..));
                            match menu.choices[index].clone() {
                                ShowStates => state_filter = AgentStateFilter::default(),
                                State(i, _) => state_filter.select(i),
                                ResetTags => facets.selected.clear(),
                                Invert => facets.toggle(false, &menu.options, 1),
                                Tag(i, _) => facets.toggle(false, &menu.options, i + 2),
                                Sort(sort) => {
                                    new_sort = Some(sort);
                                    close = true;
                                }
                                Group(i) => {
                                    new_sort = Some(AgentSort::Grouped);
                                    let name = &menu.options[i];
                                    folder_edit = Some(FolderEdit::Set(
                                        name.clone(),
                                        !facets.folds().contains(name),
                                    ));
                                    close = matches!(kind, DropdownKind::Facets(_, 'i'));
                                }
                                FoldAll(fold) => {
                                    new_sort = Some(AgentSort::Grouped);
                                    folder_edit = Some(FolderEdit::All(fold, menu.options.clone()));
                                    close = true;
                                }
                                OnlyFolder | FolderStatus(..) => {
                                    let name = menu.options[0].clone();
                                    if let FolderStatus(i, _) = menu.choices[index] {
                                        state_filter = AgentStateFilter::default();
                                        state_filter.select(i);
                                    }
                                    folder_edit =
                                        Some(FolderEdit::Only(name, menu.options.clone()));
                                    close = true;
                                }
                                Clear => {
                                    for choice in &menu.choices {
                                        if let Notice(id, _) = choice {
                                            acknowledge_attention(
                                                &paths.socket_for_server(&server.key),
                                                id,
                                            )?;
                                            acknowledged.insert(id.clone());
                                        }
                                    }
                                    for event in snapshot
                                        .agents
                                        .iter_mut()
                                        .filter_map(|a| a.attention.as_mut())
                                    {
                                        if acknowledged.contains(&event.id) {
                                            event.seen = true;
                                        }
                                    }
                                    let _ = refresh_tx.try_send(true);
                                    close = true;
                                }
                                Notice(id, _) => {
                                    if let Some(a) = snapshot.agents.iter().find(|a| {
                                        a.attention.as_ref().is_some_and(|e| e.id == id && !e.seen)
                                    }) && activate(&[Row::Agent(a.clone())], 0)?
                                        && popup_mode()
                                    {
                                        return Ok(());
                                    }
                                    close = true;
                                }
                                Empty | Heading(_) => continue,
                            }
                            if let Some(sort) = new_sort
                                && sort != agent_sort
                            {
                                agent_sort = sort;
                                persist_agent_sort(paths, sort)?;
                                pending_sort = Some((sort, Instant::now()));
                                let _ = refresh_tx.try_send(true);
                            }
                            if close {
                                dropdown = None;
                            }
                            if folder_edit.is_some()
                                && matches!(kind, DropdownKind::Facets(_, 'i'))
                                && !filter_folder
                            {
                                continue;
                            }
                            pinned_scroll = 0;
                            rows = sidebar_rows(
                                &facets,
                                snapshot,
                                detailed,
                                agent_sort,
                                &teams,
                                &expanded,
                                view,
                                state_filter,
                                &focused,
                            );
                            navigation = sidebar_navigation(&rows);
                        }
                    }
                    DropdownKind::Pins(_) => {
                        if let Some(card) = focus_cards.get(index)
                            && activate_pinned(card)?
                            && popup_mode()
                        {
                            return Ok(());
                        }
                    }
                    DropdownKind::TaskFilters => {
                        tasks.toggle_filter(index, &mut rows, &mut navigation);
                    }
                    DropdownKind::TaskSort => {
                        tasks.set_sort(paths, TASK_SORTS[index], &mut rows, &mut navigation);
                    }
                    DropdownKind::Views => {
                        let requested = SidebarView::ALL[index];
                        if requested != view {
                            switch_sidebar_view(
                                &facets,
                                paths,
                                &mut view,
                                requested,
                                snapshot.as_ref(),
                                detailed,
                                agent_sort,
                                &teams,
                                &expanded,
                                state_filter,
                                &focused,
                                &mut rows,
                                &mut navigation,
                                &mut tasks,
                            )?;
                            pending_view = Some((view, Instant::now()));
                            let _ = refresh_tx.try_send(true);
                        }
                    }
                }
            }
            continue;
        }
        if view == SidebarView::Agents {
            let mut refilter = false;
            match &input {
                Event::Key(key) if key.kind == KeyEventKind::Press && searching => {
                    match key.code {
                        KeyCode::Esc => {
                            facets.query.clear();
                            searching = false;
                        }
                        KeyCode::Enter => {
                            searching = false;
                            continue;
                        }
                        KeyCode::Backspace => {
                            facets.query.pop();
                        }
                        KeyCode::Char('u')
                            if key.modifiers.contains(event::KeyModifiers::CONTROL) =>
                        {
                            facets.query.clear()
                        }
                        KeyCode::Char(ch)
                            if !key.modifiers.intersects(
                                event::KeyModifiers::CONTROL | event::KeyModifiers::ALT,
                            ) =>
                        {
                            facets.query.push(ch)
                        }
                        _ => continue,
                    }
                    refilter = true;
                }
                Event::Paste(text) if searching => {
                    facets
                        .query
                        .extend(text.chars().filter(|c| !c.is_control()));
                    refilter = true;
                }
                Event::Key(key)
                    if key.kind == KeyEventKind::Press && key.code == KeyCode::Char('/') =>
                {
                    searching = true;
                    continue;
                }
                Event::Key(key)
                    if key.kind == KeyEventKind::Press
                        && (key.code == KeyCode::Char('!')
                            || key.code == KeyCode::Esc && !facets.query.is_empty()) =>
                {
                    if key.code == KeyCode::Char('!') {
                        facets.selected.clear();
                        state_filter = AgentStateFilter::default();
                    }
                    facets.query.clear();
                    refilter = true;
                }
                Event::Mouse(mouse)
                    if mouse.row > 1 && matches!(mouse.kind, MouseEventKind::Up(_)) =>
                {
                    searching = false
                }
                _ => {}
            }
            if refilter {
                facets.search_folded.clear();
                pinned_scroll = 0;
                if let Some(snapshot) = &snapshot {
                    rows = sidebar_rows(
                        &facets,
                        snapshot,
                        detailed,
                        agent_sort,
                        &teams,
                        &expanded,
                        view,
                        state_filter,
                        &focused,
                    );
                    navigation = sidebar_navigation(&rows);
                }
                continue;
            }
        }
        match input {
            Event::Key(key) if key.kind == KeyEventKind::Press => {
                navigation.cancel_press();
                if popup_mode()
                    && (key.code == KeyCode::Esc
                        || (key.modifiers.contains(event::KeyModifiers::CONTROL)
                            && matches!(key.code, KeyCode::Char('c' | 'd'))))
                {
                    return Ok(());
                }
                if navigation.selection_visible
                    && navigation.focused_action().is_none()
                    && let Some(Row::AgentGroup(folder)) = rows.get(navigation.selected)
                {
                    if key.code == KeyCode::Char('m')
                        && let Some(snapshot) = &snapshot
                    {
                        dropdown = Some(HeaderDropdown::folder(folder, &facets, snapshot));
                        continue;
                    }
                    if let Some(open) = key_event_direction(key.code, !folder.folded)
                        .or_else(|| (key.code == KeyCode::Enter).then_some(folder.folded))
                    {
                        folder_edit = Some(FolderEdit::Set(folder.name.clone(), !open));
                        continue;
                    }
                }
                match key.code {
                    KeyCode::Char('?') => {
                        if show_help(view)? {
                            return Ok(());
                        }
                    }
                    KeyCode::Char('1'..='6') if task_view => {
                        let index = task_filter_shortcut(key.code).unwrap();
                        tasks.toggle_filter(index, &mut rows, &mut navigation);
                    }
                    KeyCode::Char(number @ '1'..='9') => {
                        let index = number as usize - '1' as usize;
                        if let Some(card) = focus_cards.get(index)
                            && activate_pinned(card)?
                            && popup_mode()
                        {
                            return Ok(());
                        }
                    }
                    KeyCode::Char('0') if !focus_cards.is_empty() => {
                        dropdown = Some(HeaderDropdown::pins(&focus_cards));
                    }
                    KeyCode::Char('P') if !task_view => {
                        pending_disclosure =
                            Some(store.change(|state| {
                                state.pins_collapsed = !disclosure.pins_collapsed
                            })?);
                        pinned_scroll = 0;
                    }
                    KeyCode::Char('p') if task_view => {
                        if navigation.selection_visible
                            && let Some(Row::Task(task)) = rows.get(navigation.selected)
                        {
                            tasks.toggle_pin(paths, task.id, &mut rows, &mut navigation);
                        }
                    }
                    KeyCode::Char('p') => {
                        let result = match navigation.focused_action() {
                            Some(Action::Focus(window)) => {
                                Some(toggle_focus(server, window, focused.get(window)))
                            }
                            Some(Action::FocusMember(id)) => pinned_entries
                                .iter()
                                .find(|card| matches!(card, PinnedCard::Worker(agent, _) if agent.instance_id == *id))
                                .and_then(PinnedCard::agent)
                                .map(|agent| {
                                    let window = &agent.target.window_id;
                                    toggle_focus(server, window, focused.get(window))
                                }),
                            Some(Action::FocusSession(session)) => {
                                Some(toggle_session_focus(server, session))
                            }
                            _ if navigation.selection_visible => {
                                match rows.get(navigation.selected) {
                                    Some(Row::Session(session) | Row::SessionSub(session)) => {
                                        Some(toggle_session_focus(server, &session.session_id))
                                    }
                                    _ => {
                                        selected_window(&rows, navigation.selected).map(|window| {
                                            toggle_focus(server, window, focused.get(window))
                                        })
                                    }
                                }
                            }
                            _ => None,
                        };
                        if let Some(result) = result {
                            if let Err(error) = result {
                                append_sidebar_log(paths, &format!("focus-toggle error={error}"));
                            }
                            let _ = refresh_tx.try_send(true);
                            next_refresh = Instant::now();
                        }
                    }
                    KeyCode::Tab | KeyCode::BackTab => {
                        dropdown = Some(HeaderDropdown::views(view));
                    }
                    KeyCode::Char(key @ ('f' | 'g' | 'b')) if view == SidebarView::Agents => {
                        if let Some(snapshot) = &snapshot {
                            dropdown = Some(HeaderDropdown::agents(key, snapshot, &facets));
                        }
                    }
                    KeyCode::Char('+') if view == SidebarView::Agents => {
                        let pane = source_pane().ok_or("sidebar source pane unavailable")?;
                        let client = current_client()?;
                        if run_workbench(
                            &[
                                "status-menu",
                                "menu",
                                "--pane",
                                &pane,
                                "--client",
                                &client,
                                "--view",
                                "create",
                            ],
                            true,
                        )? {
                            return Ok(());
                        }
                    }
                    KeyCode::Char('f') if task_view => {
                        dropdown = Some(DropdownKind::TaskFilters.open(0));
                    }
                    KeyCode::Char('o') if task_view => {
                        dropdown = Some(HeaderDropdown::task_sort(tasks.sort));
                    }
                    KeyCode::Char('K') => {
                        if show_kanban(None)? {
                            return Ok(());
                        }
                    }
                    _ if navigation.navigate(key.code) => {
                        if let Some(action) = navigation.focused_action() {
                            if let Some(index) =
                                pinned_entries.iter().position(|card| card.matches(action))
                            {
                                pinned_scroll = pinned_scroll
                                    .min(index)
                                    .max((index + 1).saturating_sub(shown_entries));
                            }
                        } else {
                            navigation.selection_visible = true;
                        }
                    }
                    KeyCode::Char(' ' | 'h' | 'l') | KeyCode::Left | KeyCode::Right => {
                        let pin_team = navigation
                            .focused_action()
                            .and_then(|action| {
                                pinned_entries.iter().find(|card| card.matches(action))
                            })
                            .and_then(PinnedCard::team)
                            .map(|(_, team)| team)
                            .filter(|team| team.workers > 0);
                        if let Some(team) = pin_team {
                            if let Some(open) = key_event_direction(key.code, team.expanded) {
                                pending_disclosure = Some(store.change(|state| {
                                    state.teams.insert(team.key.clone(), open);
                                })?);
                            }
                        } else if navigation.selection_visible
                            && let Some(Row::Team(_, summary) | Row::TeamSub(_, _, summary)) =
                                rows.get(navigation.selected)
                        {
                            let team_key = summary.key.clone();
                            let open =
                                match key_event_direction(key.code, expanded.contains(&team_key)) {
                                    Some(open) => open,
                                    None => expanded.contains(&team_key),
                                };
                            pending_disclosure = Some(store.change(|state| {
                                state.teams.insert(team_key.clone(), open);
                            })?);
                        }
                    }
                    KeyCode::Enter => {
                        let navigated = match navigation.focused_action() {
                            Some(
                                action @ (Action::Focus(_)
                                | Action::FocusSession(_)
                                | Action::FocusMember(_)),
                            ) => pinned_entries
                                .iter()
                                .find(|card| card.matches(action))
                                .map(activate_pinned)
                                .transpose()?
                                .unwrap_or(false),
                            _ if navigation.selection_visible => {
                                activate(&rows, navigation.selected)?
                            }
                            _ => false,
                        };
                        if popup_mode() && navigated {
                            return Ok(());
                        }
                    }
                    KeyCode::Char('m') => {
                        let shown = match navigation.focused_action() {
                            Some(
                                action @ (Action::Focus(_)
                                | Action::FocusSession(_)
                                | Action::FocusMember(_)),
                            ) => {
                                if let Some((index, card)) = shown_pins
                                    .iter()
                                    .enumerate()
                                    .find(|(_, card)| card.matches(action))
                                {
                                    show_pinned_card_menu(
                                        card,
                                        Some((0, 1 + 2 * index as u16)),
                                        &focused,
                                        &focused_sessions,
                                    )?
                                } else {
                                    false
                                }
                            }
                            _ if navigation.selection_visible => show_row_menu(
                                &rows,
                                navigation.selected,
                                Some((
                                    0,
                                    (viewport.first_row
                                        + navigation.selected.saturating_sub(navigation.scroll))
                                        as u16,
                                )),
                                &focused,
                                &focused_sessions,
                            )?,
                            _ => false,
                        };
                        if shown {
                            return Ok(());
                        }
                    }
                    _ if close_target::is_shortcut(key) => {
                        let selected = match navigation.focused_action() {
                            Some(action @ (Action::Focus(_) | Action::FocusMember(_))) => {
                                pinned_entries
                                    .iter()
                                    .find(|card| card.matches(action))
                                    .and_then(PinnedCard::agent)
                            }
                            None if navigation.selection_visible => rows
                                .get(navigation.selected)
                                .filter(|row| !matches!(row, Row::Conversation(..)))
                                .and_then(row_agent),
                            _ => None,
                        };
                        if let Some(agent) = selected
                            && confirm_agent_close(server, agent)?
                        {
                            return Ok(());
                        }
                    }
                    KeyCode::Char('d') if !task_view => {
                        detailed = !detailed;
                        if let Some(snapshot) = &snapshot {
                            rows = sidebar_rows(
                                &facets,
                                snapshot,
                                detailed,
                                agent_sort,
                                &teams,
                                &expanded,
                                view,
                                state_filter,
                                &focused,
                            );
                            navigation.replace_rows(rows.iter().map(selection_key).collect());
                        }
                    }
                    KeyCode::Char('N') => {
                        if run_session_picker()? {
                            return Ok(());
                        }
                    }
                    KeyCode::Char('i') => {
                        if run_public_workbench(&["pick", "repo"], true)? {
                            return Ok(());
                        }
                    }
                    KeyCode::Char('W') => {
                        if run_public_workbench(&["new", "--prompt"], true)? {
                            return Ok(());
                        }
                    }
                    KeyCode::Char('T') if navigation.selection_visible => {
                        if new_task_selected(&rows, navigation.selected)? {
                            return Ok(());
                        }
                    }
                    KeyCode::Char('R') => {
                        run_public_workbench(&["projects", "rebuild"], false)?;
                    }
                    KeyCode::Char('n') => {
                        if run_workbench(&["attention", "next"], true)? {
                            return Ok(());
                        }
                    }
                    KeyCode::Char('s') => {
                        if switch_list("session")? {
                            return Ok(());
                        }
                    }
                    KeyCode::Char('a') => {
                        if switch_list("agent")? {
                            return Ok(());
                        }
                    }
                    KeyCode::Char('r') => {
                        run_workbench(&["reload"], false)?;
                    }
                    KeyCode::Char('c') if key.modifiers.contains(event::KeyModifiers::CONTROL) => {
                        return Ok(());
                    }
                    _ => {}
                }
            }
            Event::Mouse(mouse) => {
                if usize::from(mouse.row) > tools
                    && usize::from(mouse.row) <= tools + shown_entries * 2
                    && pinned_entries.len() > shown_entries
                {
                    match mouse.kind {
                        MouseEventKind::ScrollUp => {
                            pinned_scroll = pinned_scroll.saturating_sub(1);
                            continue;
                        }
                        MouseEventKind::ScrollDown => {
                            pinned_scroll += 1;
                            continue;
                        }
                        _ => {}
                    }
                }
                let mut actions = sidebar_action_regions(
                    Rect::new(0, 0, size.width, size.height),
                    &header_layout,
                    popup_mode(),
                    shown_pins,
                    tools as u16,
                );
                if tools > 0 {
                    actions.extend(toolbar.regions(Rect::new(0, 1, size.width, 1)));
                }
                if view == SidebarView::Sessions && size.width >= 8 {
                    for index in navigation.visible_rows() {
                        if let Some(Row::Session(session)) = rows.get(index) {
                            let y = viewport.first_row + index - navigation.scroll;
                            actions.push((
                                Rect::new(size.width - 3, y as u16, 3, 1),
                                Action::ToggleSession(session.session_id.clone()),
                            ));
                        }
                    }
                }
                if task_view && size.width >= 8 {
                    for index in navigation.visible_rows() {
                        if let Some(Row::Task(task)) = rows.get(index) {
                            let y = viewport.first_row + index - navigation.scroll;
                            actions.push((
                                Rect::new(size.width - 3, y as u16, 3, 1),
                                Action::PinTask(task.id),
                            ));
                        }
                    }
                }
                let click = navigation.selecting_mouse(mouse, &actions);
                let right_click = mouse.kind == MouseEventKind::Down(MouseButton::Right);
                let click = if right_click {
                    navigation
                        .hit(mouse.column, mouse.row, &actions)
                        .filter(|hit| {
                            matches!(
                                hit,
                                Hit::Item(_)
                                    | Hit::Action(
                                        Action::Focus(_)
                                            | Action::FocusSession(_)
                                            | Action::FocusMember(_)
                                    )
                            )
                        })
                        .map(|hit| (hit, false))
                } else {
                    click
                };
                let Some((hit, was_selected)) = click else {
                    continue;
                };
                match hit {
                    Hit::Action(Action::Tool('/')) if searching => {}
                    Hit::Action(Action::Tool('x')) if searching => {
                        tool_key = Some(KeyCode::Esc);
                    }
                    Hit::Action(Action::Tool(key)) => tool_key = Some(KeyCode::Char(key)),
                    Hit::Action(Action::ClearNotifications) => continue,
                    Hit::Action(Action::Close) => return Ok(()),
                    Hit::Action(Action::View) => {
                        dropdown = Some(HeaderDropdown::views(view));
                    }
                    Hit::Action(Action::Kanban) => {
                        if show_kanban(None)? {
                            return Ok(());
                        }
                    }
                    Hit::Action(Action::TaskFilters) => {
                        dropdown = Some(DropdownKind::TaskFilters.open(0));
                    }
                    Hit::Action(Action::FilterTask(index)) => {
                        tasks.toggle_filter(index, &mut rows, &mut navigation);
                    }
                    Hit::Action(Action::PinTask(id)) => {
                        tasks.toggle_pin(paths, id, &mut rows, &mut navigation);
                    }
                    Hit::Action(Action::Pinned) => {
                        if focus_cards.len() > 9
                            || (!focus_cards.is_empty() && focus_cards.len() + 4 > content_height)
                        {
                            dropdown = Some(HeaderDropdown::pins(&focus_cards));
                        } else if show_pinned_menu(
                            &focus_cards,
                            view,
                            Some((mouse.column, mouse.row)),
                        )? {
                            return Ok(());
                        }
                    }
                    Hit::Action(Action::ToggleSession(session)) => {
                        if let Err(error) = toggle_session_focus(server, &session) {
                            append_sidebar_log(paths, &format!("focus-toggle error={error}"));
                        }
                        let _ = refresh_tx.try_send(true);
                        next_refresh = Instant::now();
                    }
                    Hit::Action(Action::Menu) => {
                        if show_sidebar_menu()? {
                            return Ok(());
                        }
                    }
                    Hit::Action(Action::Sort) if view == SidebarView::Agents => {
                        tool_key = Some(KeyCode::Char('g'))
                    }
                    Hit::Action(Action::Sort) if task_view => {
                        dropdown = Some(HeaderDropdown::task_sort(tasks.sort));
                    }
                    Hit::Action(Action::Sort) => {
                        agent_sort = match agent_sort {
                            AgentSort::Grouped => AgentSort::Prioritized,
                            AgentSort::Prioritized => AgentSort::Grouped,
                        };
                        persist_agent_sort(paths, agent_sort)?;
                        pending_sort = Some((agent_sort, Instant::now()));
                        let _ = refresh_tx.try_send(true);
                        if let Some(snapshot) = &snapshot {
                            rows = sidebar_rows(
                                &facets,
                                snapshot,
                                detailed,
                                agent_sort,
                                &teams,
                                &expanded,
                                view,
                                state_filter,
                                &focused,
                            );
                            navigation = sidebar_navigation(&rows);
                        }
                    }
                    Hit::Action(
                        action @ (Action::Focus(_)
                        | Action::FocusSession(_)
                        | Action::FocusMember(_)),
                    ) => {
                        if let Some((index, card)) = shown_pins
                            .iter()
                            .enumerate()
                            .find(|(_, card)| card.matches(&action))
                        {
                            if mouse.kind == MouseEventKind::Up(MouseButton::Left)
                                && usize::from(mouse.row) == 1 + tools + 2 * index
                                && let Some((agent, team)) = card.team()
                                && team_arrow_hit(agent, team, mouse.column, size.width)
                            {
                                pending_disclosure = Some(store.change(|state| {
                                    state.teams.insert(team.key.clone(), !team.expanded);
                                })?);
                                continue;
                            }
                            let more = size.width >= 24
                                && mouse.column >= size.width - 3
                                && usize::from(mouse.row) == 1 + tools + 2 * index
                                && matches!(card,PinnedCard::Agent(item) if item.team.as_ref().is_none_or(|team| !team.direction()) && item.agent.is_some());
                            let navigated = if right_click || more {
                                show_pinned_card_menu(
                                    card,
                                    Some((mouse.column, mouse.row)),
                                    &focused,
                                    &focused_sessions,
                                )?
                            } else {
                                was_selected && activate_pinned(card)?
                            };
                            if popup_mode() && navigated {
                                return Ok(());
                            }
                        }
                    }
                    Hit::Item(_) => {
                        let clicked_row = navigation.scroll
                            + usize::from(mouse.row.saturating_sub(viewport.first_row as u16));
                        if let Some(Row::AgentGroup(folder)) = rows.get(clicked_row) {
                            if right_click || (size.width >= 12 && mouse.column >= size.width - 3) {
                                if let Some(snapshot) = &snapshot {
                                    dropdown =
                                        Some(HeaderDropdown::folder(folder, &facets, snapshot));
                                }
                            } else if mouse.kind == MouseEventKind::Up(MouseButton::Left) {
                                folder_edit =
                                    Some(FolderEdit::Set(folder.name.clone(), !folder.folded));
                            }
                            continue;
                        }
                        if mouse.kind == MouseEventKind::Up(MouseButton::Left)
                            && let Some(Row::Team(agent, summary)) = rows.get(clicked_row)
                            && team_arrow_hit(agent, summary, mouse.column, size.width)
                        {
                            pending_disclosure = Some(store.change(|state| {
                                state.teams.insert(summary.key.clone(), !summary.expanded);
                            })?);
                            continue;
                        }
                        let more = size.width >= 24
                            && mouse.column >= size.width - 3
                            && (matches!(rows.get(clicked_row), Some(Row::Agent(_)))
                                || matches!(rows.get(clicked_row), Some(Row::Team(_, team)) if !team.direction()));
                        let navigated = if right_click || more {
                            show_row_menu(
                                &rows,
                                clicked_row,
                                Some((mouse.column, mouse.row)),
                                &focused,
                                &focused_sessions,
                            )?
                        } else {
                            (task_view || was_selected) && activate(&rows, navigation.selected)?
                        };
                        if popup_mode() && navigated {
                            return Ok(());
                        }
                    }
                }
            }
            Event::FocusLost => navigation.blur(),
            _ => {}
        }
    }
}

fn append_sidebar_log(paths: &Paths, message: &str) {
    let log = paths.state_dir.join("sidebar.log");
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log)
    {
        let _ = writeln!(file, "{message}");
    }
}

fn connection_notice(disconnected: bool, has_snapshot: bool) -> Option<&'static str> {
    match (disconnected, has_snapshot) {
        (true, false) => Some("disconnected"),
        (true, true) => Some("stale · reconnecting"),
        (false, _) => None,
    }
}

#[cfg(test)]
fn fetch_snapshot(socket: &std::path::Path) -> Result<Snapshot, Box<dyn std::error::Error>> {
    Ok(fetch_snapshot_with_surface(socket, false)?.0)
}

fn fetch_snapshot_with_surface(
    socket: &std::path::Path,
    refresh_surface: bool,
) -> Result<(Snapshot, Option<crate::tmux::SurfaceInventory>), Box<dyn std::error::Error>> {
    let value = call(
        socket,
        &Request::new(
            "snapshot.get",
            serde_json::json!({
                "include_surface": true,
                "refresh_surface": refresh_surface,
            }),
        ),
        Duration::from_millis(500),
    )?;
    let surface = value
        .get("_workbench_surface")
        .cloned()
        .map(serde_json::from_value)
        .transpose()?;
    Ok((serde_json::from_value(value)?, surface))
}

fn fetch_sidebar_frame(
    socket: &std::path::Path,
    interactive: bool,
    refresh_surface: &mut bool,
) -> Result<(Snapshot, Option<crate::tmux::SurfaceInventory>), Box<dyn std::error::Error>> {
    let result = fetch_snapshot_with_surface(socket, interactive || *refresh_surface);
    *refresh_surface = result
        .as_ref()
        .map(|(_, surface)| {
            surface
                .as_ref()
                .and_then(|surface| surface.sidebar.as_ref())
                .is_none()
        })
        .unwrap_or(true);
    result
}

// A snapshot and its team identities form one display frame. A temporary
// tmux inventory failure must not promote retained workers to ordinary agents.
#[derive(serde::Deserialize)]
struct SidebarTopic {
    #[serde(default)]
    subtitle: Option<String>,
    title: String,
    group: String,
    tags: Vec<String>,
    history: bool,
}

fn apply_topics(paths: &Paths, snapshot: &mut Snapshot) {
    let path = paths.state_dir.join("kanban/sidebar-topics.json");
    let topics = crate::state_db::read(path)
        .ok()
        .and_then(|data| serde_json::from_slice::<HashMap<String, SidebarTopic>>(&data).ok())
        .unwrap_or_default();
    for agent in &mut snapshot.agents {
        let topic = topics.get(&agent.instance_id);
        let group = match topic {
            _ if agent.target.session_name.starts_with("Previous Agent ")
                || topic.is_some_and(|t| t.history) =>
            {
                tr("History", "历史会话")
            }
            Some(t) if !t.group.trim().is_empty() => &t.group,
            _ if !agent.target.session_name.trim().is_empty() => &agent.target.session_name,
            _ => tr("Other Agents", "其他任务"),
        };
        agent.sidebar_subtitle = topic
            .and_then(|t| t.subtitle.clone())
            .filter(|text| !text.is_empty());
        agent.sidebar_tags = vec![group.to_owned()];
        if let Some(t) = topic {
            agent
                .sidebar_tags
                .extend(t.tags.iter().filter(|tag| *tag != group).cloned());
            if !t.title.trim().is_empty() {
                agent.direction_manual_title = Some(t.title.clone());
            }
        }
    }
}

fn sidebar_state(
    paths: &Paths,
    server: &ServerIdentity,
    mut snapshot: Snapshot,
    shared: Option<&crate::tmux::SurfaceInventory>,
) -> Result<SidebarFrame, String> {
    let (surface, data) = shared
        .and_then(|surface| Some((surface, surface.sidebar.as_ref()?)))
        .ok_or_else(|| "shared sidebar inventory unavailable".to_owned())?;
    prune_closed_pane_tombstones(&mut snapshot, &data.live_panes);
    let mut data = data.clone();
    // Older daemons may still supply legacy session families. Real Agent
    // Team memberships are independent of those session markers.
    data.teams
        .retain(|_, member| !member.key.starts_with("direction:"));
    apply_topics(paths, &mut snapshot);
    Ok(SidebarFrame {
        snapshot,
        data,
        pin_order: SidebarPinOrder {
            stored: sidebar_pin_order::read(paths, server).unwrap_or_default(),
            panes: surface.pin_panes.clone(),
        },
        foreground_pane: source_pane()
            .and_then(|source| foreground_pane(surface, &source).map(str::to_owned)),
    })
}

/// Export the native Sidebar presentation without returning the tmux surface.
pub fn add_web_view(
    paths: &Paths,
    server: &ServerIdentity,
    value: &mut serde_json::Value,
    hidden: &[DisplayState],
) -> Result<(), Box<dyn std::error::Error>> {
    use serde_json::json;

    let mut surface = value
        .as_object_mut()
        .ok_or("invalid Workbench snapshot")?
        .remove("_workbench_surface")
        .and_then(|value| serde_json::from_value::<crate::tmux::SurfaceInventory>(value).ok())
        .filter(|surface| surface.sidebar.is_some());
    let snapshot: Snapshot = serde_json::from_value(value.clone())?;
    // An observer or an older running daemon can supply the snapshot without
    // the inventory. Read the same tmux surface in the calling process.
    if surface.is_none() {
        let probe = crate::tmux::Tmux::new(server.clone()).surface_probe()?;
        surface = probe.surface.map(|mut surface| {
            surface.sidebar = shared_sidebar_data(paths, server, &snapshot, &mut None, &surface);
            surface
        });
    }
    let SidebarFrame {
        snapshot,
        data,
        pin_order,
        ..
    } = sidebar_state(paths, server, snapshot, surface.as_ref())?;
    let palette = surface
        .as_ref()
        .map(SidebarPalette::from_surface)
        .unwrap_or_default();
    let sort = persisted_agent_sort(paths)
        .or(data.sort)
        .unwrap_or_else(|| {
            Config::load(&paths.config_file())
                .unwrap_or_default()
                .sidebar
                .agent_sort
        });
    let mut filter = AgentStateFilter::default();
    for state in FILTERED_AGENT_STATES {
        if hidden.contains(&state) {
            filter.toggle(state);
        }
    }
    let expanded: HashSet<_> = data
        .teams
        .values()
        .map(|member| member.key.clone())
        .collect();
    let rows =
        |view, filter| view_rows(&snapshot, false, sort, &data.teams, &expanded, view, filter);
    let agents: Vec<_> = rows(SidebarView::Agents, filter)
        .into_iter()
        .filter_map(|row| match row {
            Row::AgentGroup(folder) => Some(json!({ "group": folder.name })),
            Row::Agent(agent) => Some(json!({ "id": agent.instance_id })),
            Row::Team(agent, team) => Some(json!({
                "id": agent.instance_id,
                "team": { "workers": team.workers, "blocked": team.blocked, "done": team.done, "direction": team.direction() },
                "expert": team.direction(),
            })),
            Row::TeamWorker(agent, worker) => Some(json!({
                "id": agent.instance_id, "worker": { "name": worker.name, "title": worker.title, "direction": worker.direction },
            })),
            _ => None,
        })
        .collect();
    let sessions: Vec<_> = rows(SidebarView::Sessions, AgentStateFilter::default())
        .into_iter()
        .filter_map(|row| match row {
            Row::Session(session) => Some(session.session_id),
            _ => None,
        })
        .collect();
    let mut pinned_cards = build_pinned_cards(
        SidebarView::Agents,
        false,
        sort,
        &data.teams,
        &expanded,
        &data.focused,
        &data.sessions,
        Some(&snapshot),
    );
    pin_order.sort(&mut pinned_cards);
    let pinned: Vec<_> = pinned_cards
        .into_iter()
        .filter_map(|card| match card {
            PinnedCard::Agent(card) => Some(json!({
                "orderKey": pin_order.key(&card),
                "window": card.window.id,
                "session": card.window.session_id,
                "pane": card.window.pane,
                "title": card.window.name,
                "state": card.window.state,
                "assistant": card.window.assistant,
                "agent": card.agent.map(|agent| agent.instance_id),
            })),
            _ => None,
        })
        .collect();
    let pinned_sessions: Vec<_> = build_pinned_cards(
        SidebarView::Sessions,
        false,
        sort,
        &data.teams,
        &expanded,
        &data.focused,
        &data.sessions,
        Some(&snapshot),
    )
    .into_iter()
    .filter_map(|card| match card {
        PinnedCard::Session(session) => Some(session.session_id),
        _ => None,
    })
    .collect();
    let stats: Vec<_> = FILTERED_AGENT_STATES
        .into_iter()
        .zip(agent_state_counts(Some(&snapshot)))
        .map(|(state, count)| json!({ "state": state, "count": count }))
        .collect();
    let colors = FILTERED_AGENT_STATES
        .into_iter()
        .chain([DisplayState::Unknown])
        .map(|state| {
            let key = serde_json::to_value(state)?;
            Ok((
                key.as_str().unwrap().to_owned(),
                json!(css_color(
                    state_color_with_palette(state, palette),
                    palette.muted
                )),
            ))
        })
        .collect::<Result<serde_json::Map<String, serde_json::Value>, serde_json::Error>>()?;
    *value = serde_json::to_value(snapshot)?;
    value["sidebar"] = json!({
        "sort": sort,
        "stats": stats,
        "colors": colors,
        "agentRows": agents,
        "sessionRows": sessions,
        "pinnedAgents": pinned,
        "sharedPinOrder": pin_order.stored.is_some(),
        "pinnedSessions": pinned_sessions,
        "branches": data.branches,
        "launchTool": crate::status_menu::web_launch_tool(paths),
        "launchProfiles": true,
        "directionLaunch": crate::direction::available().is_ok(),
    });
    Ok(())
}

fn css_color(color: Color, muted: Color) -> String {
    const ANSI: [u32; 16] = [
        0x000000, 0xcd0000, 0x00cd00, 0xcdcd00, 0x0000ee, 0xcd00cd, 0x00cdcd, 0xe5e5e5, 0x7f7f7f,
        0xff0000, 0x00ff00, 0xffff00, 0x5c5cff, 0xff00ff, 0x00ffff, 0xffffff,
    ];
    let index = match color {
        Color::Rgb(red, green, blue) => return format!("#{red:02x}{green:02x}{blue:02x}"),
        Color::Indexed(index) => index,
        Color::Black => 0,
        Color::Red => 1,
        Color::Green => 2,
        Color::Yellow => 3,
        Color::Blue => 4,
        Color::Magenta => 5,
        Color::Cyan => 6,
        Color::Gray => 7,
        Color::DarkGray => 8,
        Color::LightRed => 9,
        Color::LightGreen => 10,
        Color::LightYellow => 11,
        Color::LightBlue => 12,
        Color::LightMagenta => 13,
        Color::LightCyan => 14,
        Color::White => 15,
        Color::Reset if muted != Color::Reset => return css_color(muted, Color::Reset),
        Color::Reset => return "#8d95a3".into(),
    };
    match index {
        0..=15 => format!("#{:06x}", ANSI[usize::from(index)]),
        16..=231 => {
            let cube = index - 16;
            let level = [0, 95, 135, 175, 215, 255];
            let red = level[usize::from(cube / 36)];
            let green = level[usize::from(cube / 6 % 6)];
            let blue = level[usize::from(cube % 6)];
            format!("#{red:02x}{green:02x}{blue:02x}")
        }
        _ => {
            let gray = 8 + (index - 232) * 10;
            format!("#{gray:02x}{gray:02x}{gray:02x}")
        }
    }
}

fn foreground_pane<'a>(
    surface: &'a crate::tmux::SurfaceInventory,
    source: &str,
) -> Option<&'a str> {
    let window = surface.rows.lines().find_map(|row| {
        let (window, rest) = row.split_once('\t')?;
        (rest.split_once('\t')?.0 == source).then_some(window)
    })?;
    surface.rows.lines().find_map(|row| {
        let mut fields = row.split('\t');
        if fields.next()? != window {
            return None;
        }
        let pane = fields.next()?;
        // The inventory puts pane_active in column 10 and the pane role in
        // column 12. If the sidebar owns tmux focus, keep its prior content pane.
        if fields.nth(7)? != "1" {
            return None;
        }
        if fields.nth(1)? == "sidebar" {
            surface.last_panes.get(window).map(String::as_str)
        } else {
            Some(pane)
        }
    })
}

fn prune_closed_pane_tombstones(snapshot: &mut Snapshot, live_panes: &HashSet<String>) {
    let active_panes: HashSet<_> = snapshot
        .agents
        .iter()
        .filter(|agent| !agent.exited)
        .map(|agent| agent.target.pane_id.clone())
        .collect();
    snapshot.agents.retain(|agent| {
        !agent.exited
            || (live_panes.contains(&agent.target.pane_id)
                && !active_panes.contains(&agent.target.pane_id))
    });
}

#[cfg(test)]
fn build_rows(snapshot: &Snapshot, detailed: bool, agent_sort: AgentSort) -> Vec<Row> {
    build_team_rows(
        snapshot,
        detailed,
        agent_sort,
        &TeamIndex::new(),
        &HashSet::new(),
    )
}

fn key_event_direction(key: KeyCode, is_open: bool) -> Option<bool> {
    match key {
        KeyCode::Char(' ') => Some(!is_open),
        KeyCode::Left | KeyCode::Char('h') => Some(false),
        KeyCode::Right | KeyCode::Char('l') => Some(true),
        _ => None,
    }
}

#[cfg(test)]
fn build_team_rows(
    snapshot: &Snapshot,
    detailed: bool,
    agent_sort: AgentSort,
    teams: &TeamIndex,
    expanded: &HashSet<String>,
) -> Vec<Row> {
    build_team_rows_filtered(
        snapshot,
        detailed,
        agent_sort,
        teams,
        expanded,
        AgentStateFilter::default(),
    )
}

fn build_team_rows_filtered(
    snapshot: &Snapshot,
    detailed: bool,
    agent_sort: AgentSort,
    teams: &TeamIndex,
    expanded: &HashSet<String>,
    state_filter: AgentStateFilter,
) -> Vec<Row> {
    let mut agents = snapshot.agents.clone();
    agents.retain(|agent| {
        state_filter.matches(agent)
            || teams
                .get(&agent.target.pane_id)
                .is_some_and(|member| member.name == "lead" && member.key.starts_with("direction:"))
    });
    agents.sort_by_key(stable_agent_key);
    // Only group live agents when the validated lead is present. Unmatched
    // agents remain visible independently.
    let mut leads = HashMap::new();
    for agent in &agents {
        if !agent.exited && !agent.stale {
            if let Some(member) = teams
                .get(&agent.target.pane_id)
                .filter(|m| m.name == "lead" && m.window == agent.target.window_id)
            {
                leads.insert(member.key.clone(), agent.instance_id.clone());
            }
        }
    }
    let mut workers: HashMap<String, Vec<(AgentSnapshot, WorkerDisplay)>> = HashMap::new();
    for agent in &agents {
        if !agent.exited && !agent.stale {
            if let Some(member) = teams.get(&agent.target.pane_id).filter(|m| {
                m.name != "lead"
                    && !m.pane_missing
                    && m.window == agent.target.window_id
                    && leads.contains_key(&m.key)
            }) {
                workers
                    .entry(member.key.clone())
                    .or_default()
                    .push((agent.clone(), worker_display(agent, member)));
            }
        }
    }
    let grouped_keys: HashSet<String> = workers.keys().cloned().collect();
    let mut entries: Vec<(
        AgentSnapshot,
        Option<(String, Vec<(AgentSnapshot, WorkerDisplay)>)>,
    )> = Vec::new();
    for agent in agents {
        // A verified team state retains worker pane IDs after stop. Suppress
        // their cached snapshots instead of promoting them to top-level rows.
        if teams.get(&agent.target.pane_id).is_some_and(|member| {
            member.name != "lead"
                && member.window == agent.target.window_id
                && (agent.exited || member.pane_missing || member.team_closed)
        }) {
            continue;
        }
        let member = (!agent.exited && !agent.stale)
            .then(|| teams.get(&agent.target.pane_id))
            .flatten()
            .filter(|m| m.window == agent.target.window_id);
        if let Some(member) = member {
            if member.name != "lead" && grouped_keys.contains(&member.key) {
                continue;
            }
            if member.name == "lead" && leads.get(&member.key) == Some(&agent.instance_id) {
                let children = workers.remove(&member.key).unwrap_or_default();
                entries.push((agent, Some((member.key.clone(), children))));
                continue;
            }
        }
        entries.push((agent, None));
    }
    if agent_sort == AgentSort::Prioritized {
        entries.sort_by_key(|(agent, team)| {
            let members = std::iter::once(agent).chain(
                team.iter()
                    .flat_map(|(_, children)| children.iter().map(|(a, _)| a)),
            );
            let rank = members
                .map(|a| {
                    (
                        agent_attention_priority(a),
                        a.state_entered_at_unix_ms,
                        a.attention
                            .as_ref()
                            .and_then(|e| e.attention_seq)
                            .unwrap_or(0),
                    )
                })
                .max()
                .unwrap();
            std::cmp::Reverse(rank)
        });
    }
    let mut rows = vec![];
    if agent_sort == AgentSort::Grouped {
        entries.sort_by(|(a, _), (b, _)| a.sidebar_tags.first().cmp(&b.sidebar_tags.first()));
    }
    let mut previous_session = None;
    for (agent, team) in entries {
        if agent_sort == AgentSort::Grouped {
            let session = match agent.sidebar_tags.first() {
                Some(group) => (group.clone(), String::new()),
                None => (
                    agent.target.session_name.clone(),
                    agent.target.session_id.clone(),
                ),
            };
            if previous_session.as_ref() != Some(&session) {
                rows.push(Row::AgentGroup(Folder {
                    name: session.0.clone(),
                    ..Default::default()
                }));
                previous_session = Some(session);
            }
        }
        if let Some((key, children)) = team {
            let summary = TeamSummary {
                expanded: expanded.contains(&key),
                key,
                workers: children.len(),
                blocked: children
                    .iter()
                    .filter(|(a, _)| a.display_state == DisplayState::Blocked)
                    .count(),
                done: children
                    .iter()
                    .filter(|(a, _)| a.display_state == DisplayState::Done)
                    .count(),
            };
            rows.push(Row::Team(agent.clone(), summary.clone()));
            rows.push(Row::TeamSub(agent.clone(), agent_sort, summary.clone()));
            append_agent_details(&mut rows, &agent, detailed);
            if summary.expanded {
                for (worker, display) in children {
                    rows.push(Row::TeamWorker(worker.clone(), display.clone()));
                    rows.push(Row::TeamWorkerSub(worker, display));
                }
            }
        } else {
            rows.push(Row::Agent(agent.clone()));
            rows.push(Row::AgentSub(agent.clone(), agent_sort));
            append_agent_details(&mut rows, &agent, detailed);
        }
    }
    rows.push(Row::Spacer);
    rows.push(Row::Section("sessions"));
    rows.push(Row::Spacer);
    let mut sessions = snapshot.sessions.clone();
    sessions.sort_by_key(stable_session_key);
    for session in sessions {
        rows.push(Row::Session(session.clone()));
        rows.push(Row::SessionSub(session));
    }
    rows
}

fn view_rows(
    snapshot: &Snapshot,
    detailed: bool,
    sort: AgentSort,
    teams: &TeamIndex,
    expanded: &HashSet<String>,
    view: SidebarView,
    state_filter: AgentStateFilter,
) -> Vec<Row> {
    if view == SidebarView::Tasks {
        return Vec::new();
    }
    if view == SidebarView::Agents {
        let mut rows =
            build_team_rows_filtered(snapshot, detailed, sort, teams, expanded, state_filter);
        if let Some(section) = rows
            .iter()
            .position(|row| matches!(row, Row::Section("sessions")))
        {
            rows.truncate(section.saturating_sub(1));
        }
        rows
    } else {
        let mut sessions = snapshot.sessions.clone();
        sessions.sort_by_key(|session| {
            let priority = if sort == AgentSort::Prioritized {
                std::cmp::Reverse(agent_attention_priority_state(session.rollup_state))
            } else {
                std::cmp::Reverse(0)
            };
            (priority, stable_session_key(session))
        });
        sessions
            .into_iter()
            .flat_map(|session| [Row::Session(session.clone()), Row::SessionSub(session)])
            .collect()
    }
}

fn sidebar_rows(
    facets: &AgentFacets,
    snapshot: &Snapshot,
    detailed: bool,
    sort: AgentSort,
    teams: &TeamIndex,
    expanded: &HashSet<String>,
    view: SidebarView,
    state_filter: AgentStateFilter,
    focused: &FocusWindows,
) -> Vec<Row> {
    let rows = view_rows(
        snapshot,
        detailed,
        sort,
        teams,
        expanded,
        view,
        state_filter,
    );
    if view != SidebarView::Agents {
        return rows;
    }
    let pins = build_pinned_cards(
        view,
        detailed,
        sort,
        teams,
        expanded,
        focused,
        &FocusSessions::default(),
        Some(snapshot),
    );
    let pinned: HashSet<_> = pins
        .iter()
        .filter_map(PinnedCard::agent)
        .map(|agent| &agent.instance_id)
        .collect();
    let mut result = Vec::new();
    let mut heading = None;
    let mut header_index = None;
    let mut folded = false;
    let mut hide_team_workers = false;
    let mut hidden = false;
    for row in rows {
        match &row {
            Row::AgentGroup(folder) => {
                folded = facets.folds().contains(&folder.name);
                heading = Some(Row::AgentGroup(Folder {
                    folded,
                    ..folder.clone()
                }));
                header_index = None;
                continue;
            }
            Row::Team(agent, _) => {
                hidden = pinned.contains(&agent.instance_id) || !facets.matches(agent);
                hide_team_workers = hidden;
            }
            Row::Agent(agent) => {
                hidden = pinned.contains(&agent.instance_id) || !facets.matches(agent);
                hide_team_workers = false;
            }
            Row::TeamWorker(agent, _) => {
                hidden = hide_team_workers || pinned.contains(&agent.instance_id)
            }
            _ => {}
        }
        if !hidden {
            if let Some(header) = heading.take() {
                header_index = Some(result.len());
                result.push(header);
            }
            if let Some(i) = header_index
                && let Row::AgentGroup(folder) = &mut result[i]
                && let Row::Agent(agent) | Row::Team(agent, _) = &row
            {
                folder.count(agent);
            }
            if !folded {
                result.push(row);
            }
        }
    }
    result
}

fn build_pinned_cards(
    view: SidebarView,
    detailed: bool,
    sort: AgentSort,
    teams: &TeamIndex,
    expanded: &HashSet<String>,
    focused: &FocusWindows,
    focused_sessions: &FocusSessions,
    snapshot: Option<&Snapshot>,
) -> Vec<PinnedCard> {
    match view {
        SidebarView::Agents => {
            let rows = snapshot
                .map(|value| {
                    view_rows(
                        value,
                        detailed,
                        sort,
                        teams,
                        expanded,
                        view,
                        AgentStateFilter::default(),
                    )
                })
                .unwrap_or_default();
            let mut cards = build_focus_cards(&rows, focused);
            for card in &mut cards {
                if card.agent.is_none() {
                    card.agent = snapshot
                        .into_iter()
                        .flat_map(|value| &value.agents)
                        .find(|agent| {
                            !agent.exited
                                && agent.target.window_id == card.window.id
                                && teams
                                    .get(&agent.target.pane_id)
                                    .is_some_and(|member| member.key.starts_with("direction:"))
                        })
                        .cloned();
                }
            }
            cards.into_iter().map(PinnedCard::Agent).collect()
        }
        SidebarView::Sessions => {
            let mut sessions: Vec<_> = snapshot
                .into_iter()
                .flat_map(|value| value.sessions.iter())
                .filter(|session| focused_sessions.contains(&session.session_id))
                .cloned()
                .collect();
            sessions.sort_by_key(stable_session_key);
            sessions.into_iter().map(PinnedCard::Session).collect()
        }
        SidebarView::Tasks => Vec::new(),
    }
}

fn build_focus_cards(rows: &[Row], focused: &FocusWindows) -> Vec<FocusCard> {
    let mut cards: Vec<_> = focused
        .values()
        .cloned()
        .map(|window| FocusCard {
            window,
            agent: None,
            team: None,
            workers: Vec::new(),
        })
        .collect();
    cards.sort_by(|a, b| {
        (
            a.window.fixed_rank.unwrap_or(u8::MAX),
            !a.window.assistant,
            &a.window.session_name,
            a.window.index,
            &a.window.id,
        )
            .cmp(&(
                b.window.fixed_rank.unwrap_or(u8::MAX),
                !b.window.assistant,
                &b.window.session_name,
                b.window.index,
                &b.window.id,
            ))
    });
    let mut team_card = None;
    for row in rows {
        if let Row::TeamWorker(agent, worker) = row {
            if let Some(index) = team_card {
                let card: &mut FocusCard = &mut cards[index];
                card.workers.push((agent.clone(), worker.clone()));
            }
            continue;
        }
        let (agent, team) = match row {
            Row::Team(agent, summary) => (agent, Some(summary)),
            Row::Agent(agent) => (agent, None),
            _ => continue,
        };
        team_card = None;
        if agent.exited {
            continue;
        }
        if let Some(index) = cards
            .iter()
            .position(|card| card.window.id == agent.target.window_id)
        {
            let card = &mut cards[index];
            if card.agent.is_none() || (team.is_some() && card.team.is_none()) {
                card.agent = Some(agent.clone());
                card.team = team.cloned();
            }
            if team.is_some() {
                team_card = Some(index);
            }
        }
    }
    cards
}

fn pinned_sidebar_entries(cards: &[PinnedCard], filter: AgentStateFilter) -> Vec<PinnedCard> {
    let pinned: HashSet<_> = cards
        .iter()
        .filter_map(PinnedCard::agent)
        .map(|agent| &agent.instance_id)
        .collect();
    let mut entries = Vec::new();
    for card in cards {
        entries.push(card.clone());
        if let PinnedCard::Agent(card) = card {
            entries.extend(card.workers.iter().filter_map(|(agent, worker)| {
                (filter.matches(agent) && !pinned.contains(&agent.instance_id))
                    .then(|| PinnedCard::Worker(agent.clone(), worker.clone()))
            }));
        }
    }
    entries
}

// Two lines per card. Keep at least two thirds of the usable area for the body
// on normal screens. On a short terminal show one card only if a full row fits below it.
fn pin_capacity(content_height: usize, notice: Option<&str>) -> usize {
    let usable = content_height.saturating_sub(2 + usize::from(notice.is_some()));
    if usable < 4 { 0 } else { (usable / 6).max(1) }
}

#[cfg(test)]
fn render_focus_card(card: &FocusCard, selected: bool, width: u16) -> [Line<'static>; 2] {
    render_focus_card_with_palette(card, selected, width, SidebarPalette::default())
}

fn render_focus_card_with_palette(
    card: &FocusCard,
    selected: bool,
    width: u16,
    palette: SidebarPalette,
) -> [Line<'static>; 2] {
    let title = if let Some(agent) = &card.agent {
        let mut agent = agent.clone();
        if card.window.fixed_rank.is_some() {
            agent.thread_name = Some(card.window.session_name.clone());
        } else if card.window.assistant {
            agent.thread_name =
                Some(crate::ui_language::text("Personal assistant", "个人助理").into());
        }
        let row = if let Some(team) = &card.team {
            Row::Team(agent, team.clone())
        } else {
            Row::Agent(agent)
        };
        render_row_with_palette(&row, selected, width, palette)
    } else {
        let title = if card.window.assistant {
            crate::ui_language::text("Personal assistant", "个人助理")
        } else if meaningful_topic(&card.window.name) {
            &card.window.name
        } else if !card.window.session_name.trim().is_empty() {
            card.window.session_name.trim()
        } else {
            crate::ui_language::text("Blank session", "空白会话")
        };
        icon_title_line_with_palette(
            glyph(card.window.state),
            title,
            width,
            Style::default().fg(state_color_with_palette(card.window.state, palette)),
            Style::default().fg(palette.foreground),
            selected,
            palette,
        )
    };
    let subtitle = if let Some(agent) = &card.agent {
        if let Some(team) = &card.team {
            render_row_with_palette(
                &Row::TeamSub(agent.clone(), AgentSort::Prioritized, team.clone()),
                selected,
                width,
                palette,
            )
        } else {
            render_row_with_palette(
                &Row::AgentSub(agent.clone(), AgentSort::Prioritized),
                selected,
                width,
                palette,
            )
        }
    } else {
        aligned_line_with_palette(
            format!("   {}", card.window.session_name),
            String::new(),
            width,
            muted_style_with_palette(palette),
            Style::default().fg(state_color_with_palette(card.window.state, palette)),
            selected,
            palette,
        )
    };
    [title, subtitle]
}

fn render_pinned_card_with_palette(
    card: &PinnedCard,
    selected: bool,
    width: u16,
    palette: SidebarPalette,
    branches: &HashMap<String, String>,
) -> [Line<'static>; 2] {
    match card {
        PinnedCard::Agent(card) => render_focus_card_with_palette(card, selected, width, palette),
        PinnedCard::Worker(agent, worker) => [
            render_row_with_palette(
                &Row::TeamWorker(agent.clone(), worker.clone()),
                selected,
                width,
                palette,
            ),
            render_row_with_palette(
                &Row::TeamWorkerSub(agent.clone(), worker.clone()),
                selected,
                width,
                palette,
            ),
        ],
        PinnedCard::Session(session) => {
            let title =
                render_row_with_palette(&Row::Session(session.clone()), selected, width, palette);
            let subtitle = render_row_with_branches(
                &Row::SessionSub(session.clone()),
                selected,
                width,
                palette,
                Some(branches),
            );
            [title, subtitle]
        }
    }
}

fn append_agent_details(rows: &mut Vec<Row>, agent: &AgentSnapshot, detailed: bool) {
    if detailed {
        let pid = agent
            .process
            .as_ref()
            .map(|process| process.pid.to_string())
            .unwrap_or_else(|| "—".into());
        rows.push(Row::Detail(
            format!(
                "   {} · {}:{} · pid {pid}",
                agent_kind_name(agent.kind),
                agent.target.window_index,
                agent.target.pane_index
            ),
            String::new(),
        ));
        rows.push(Row::Detail(
            format!("   {}", source_health(&agent)),
            format!(
                "{} {}",
                crate::ui_language::text("rule", "规则"),
                agent.rule_id.as_deref().unwrap_or("—")
            ),
        ));
    }
    rows.extend(
        agent
            .conversations
            .iter()
            .cloned()
            .map(|conversation| Row::Conversation(agent.clone(), conversation)),
    );
}

fn agent_attention_priority(agent: &AgentSnapshot) -> u8 {
    agent_attention_priority_state(agent.display_state)
}

fn agent_attention_priority_state(state: DisplayState) -> u8 {
    match state {
        DisplayState::Blocked => 5,
        DisplayState::Done => 4,
        DisplayState::Working => 3,
        DisplayState::Background => 2,
        DisplayState::Idle => 1,
        DisplayState::Unknown => 0,
    }
}

fn persist_sidebar_view(paths: &Paths, view: SidebarView) -> io::Result<()> {
    std::fs::create_dir_all(&paths.state_dir)?;
    crate::state_db::write(
        paths.state_dir.join("sidebar-view"),
        match view {
            SidebarView::Agents => "agents\n",
            SidebarView::Tasks => "tasks\n",
            SidebarView::Sessions => "sessions\n",
        },
    )
}

fn persisted_sidebar_view(paths: &Paths) -> Option<SidebarView> {
    match crate::state_db::read(paths.state_dir.join("sidebar-view"))
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .ok()?
        .trim()
    {
        "agents" => Some(SidebarView::Agents),
        "tasks" => Some(SidebarView::Tasks),
        "sessions" => Some(SidebarView::Sessions),
        _ => None,
    }
}

pub fn persist_agent_sort(paths: &Paths, sort: AgentSort) -> io::Result<()> {
    std::fs::create_dir_all(&paths.state_dir)?;
    crate::state_db::write(
        paths.state_dir.join("sidebar-agent-sort"),
        match sort {
            AgentSort::Grouped => "grouped\n",
            AgentSort::Prioritized => "prioritized\n",
        },
    )
}

fn persisted_agent_sort(paths: &Paths) -> Option<AgentSort> {
    let saved = crate::state_db::read(paths.state_dir.join("sidebar-agent-sort"))
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .ok()?;
    match saved.trim() {
        "grouped" => Some(AgentSort::Grouped),
        "prioritized" => Some(AgentSort::Prioritized),
        _ => None,
    }
}

fn stable_agent_key(agent: &AgentSnapshot) -> (String, String, u32, u32, String) {
    (
        agent.target.session_name.clone(),
        agent.target.session_id.clone(),
        agent.target.window_index,
        agent.target.pane_index,
        agent.instance_id.clone(),
    )
}

fn stable_session_key(session: &SessionSnapshot) -> (String, String) {
    (session.session_name.clone(), session.session_id.clone())
}

fn current_agent_selection(
    rows: &[Row],
    snapshot: &Snapshot,
    selection_targets: &HashMap<String, String>,
) -> Option<usize> {
    let instance = current_agent_instance(snapshot, selection_targets)?;
    // Prefer the canonical Agent row when restoring focus after a refresh.
    rows.iter()
        .rposition(|row| matches!(row, Row::Agent(agent) | Row::Team(agent, _) | Row::TeamWorker(agent, _) if agent.instance_id == instance))
}

fn initial_row(
    rows: &[Row],
    snapshot: &Snapshot,
    selection_targets: &HashMap<String, String>,
    popup: bool,
) -> Option<usize> {
    if popup {
        // An overview opens at the top, including the first Session group.
        // Following a lower current Agent used to hide the heading and begin
        // in the middle of a group as soon as the popup opened.
        rows.iter().position(|row| selection_key(row).is_some())
    } else {
        current_agent_selection(rows, snapshot, selection_targets)
    }
}

fn current_agent_instance(
    snapshot: &Snapshot,
    selection_targets: &HashMap<String, String>,
) -> Option<String> {
    let source = source_pane()?;
    if let Some(agent) = snapshot
        .agents
        .iter()
        .find(|agent| agent.target.pane_id == source)
    {
        return Some(agent.instance_id.clone());
    }

    let previous = selection_targets.get(&source)?;
    snapshot
        .agents
        .iter()
        .find(|agent| agent.target.pane_id == *previous)
        .map(|agent| agent.instance_id.clone())
}

#[cfg(test)]
fn render_row(row: &Row, selected: bool, width: u16) -> Line<'static> {
    render_row_with_palette(row, selected, width, SidebarPalette::default())
}

fn render_row_with_palette(
    row: &Row,
    selected: bool,
    width: u16,
    palette: SidebarPalette,
) -> Line<'static> {
    render_row_with_branches(row, selected, width, palette, None)
}

fn render_row_with_branches(
    row: &Row,
    selected: bool,
    width: u16,
    palette: SidebarPalette,
    branches: Option<&HashMap<String, String>>,
) -> Line<'static> {
    match row {
        Row::Task(task) => render_task_row(task, selected, width, palette),
        Row::Section(label) => Line::from(Span::styled(
            if *label == "sessions" {
                crate::ui_language::text("sessions", "会话")
            } else {
                *label
            },
            muted_style_with_palette(palette).add_modifier(Modifier::BOLD),
        )),
        Row::AgentGroup(folder) => folder.line(width, selected, palette),
        Row::Session(session) => icon_title_line_with_palette(
            glyph(session.rollup_state),
            &session.session_name,
            width,
            Style::default().fg(state_color_with_palette(session.rollup_state, palette)),
            if session.active {
                Style::default()
                    .fg(palette.foreground)
                    .add_modifier(Modifier::BOLD)
            } else {
                Style::default().fg(palette.foreground)
            },
            selected,
            palette,
        ),
        Row::SessionSub(session) => {
            let branch = session
                .current_path
                .as_ref()
                .and_then(|path| branches.and_then(|branches| branches.get(path)))
                .map(String::as_str);
            context_line_with_palette(&session_context(session, branch), width, selected, palette)
        }
        Row::Team(agent, summary) if summary.direction() => {
            direction_title_line(agent, summary, selected, width, palette).0
        }
        Row::TeamSub(agent, ..) | Row::TeamWorkerSub(agent, ..) | Row::AgentSub(agent, ..)
            if agent.sidebar_subtitle.is_some() =>
        {
            let mut left = agent
                .sidebar_subtitle
                .as_deref()
                .unwrap_or_default()
                .replacen("📁 ", " ", 1);
            if let Some(progress) = agent.task_progress {
                left.push_str(&format!(" · {}/{}", progress.completed, progress.total));
            }
            let indent = if matches!(row, Row::TeamWorkerSub(..)) {
                7
            } else {
                2
            };
            agent_subtitle(
                agent,
                format!("{:indent$}{left}", ""),
                selected,
                width,
                palette,
            )
        }
        Row::TeamSub(agent, sort, summary) => {
            let mut text = if summary.direction() {
                format!("  {} {}", summary.workers, tr("Agents", "个智能体"))
            } else if crate::ui_language::name() == "zh" {
                format!("  {} 个工作代理", summary.workers)
            } else {
                format!(
                    "  {} worker{}",
                    summary.workers,
                    if summary.workers == 1 { "" } else { "s" }
                )
            };
            if *sort == AgentSort::Prioritized {
                text.push_str(&format!(" · {}", agent.target.session_name));
            }
            agent_subtitle(agent, text, selected, width, palette)
        }
        Row::TeamWorker(agent, display) => {
            let dot = glyph(agent.display_state);
            let title = format!("   └ {dot} {}", display.title);
            let mut line = aligned_line_with_palette(
                title,
                String::new(),
                width,
                Style::default().fg(palette.foreground),
                muted_style_with_palette(palette),
                selected,
                palette,
            );
            let title_span = &line.spans[0];
            if let Some((prefix, suffix)) = title_span.content.split_once(dot) {
                let style = title_span.style;
                let dot_style = style.fg(state_color_with_palette(agent.display_state, palette));
                let title_spans = [
                    Span::styled(prefix.to_owned(), style),
                    Span::styled(dot, dot_style),
                    Span::styled(suffix.to_owned(), style),
                ];
                line.spans.splice(..1, title_spans);
            }
            line
        }
        Row::TeamWorkerSub(agent, display) => agent_subtitle(
            agent,
            if display.direction {
                String::new()
            } else {
                format!("       {}", display.name)
            },
            selected,
            width,
            palette,
        ),
        Row::Agent(agent) | Row::Team(agent, _) => {
            let title = Style::default()
                .fg(palette.foreground)
                .add_modifier(Modifier::BOLD);
            let topic = agent_topic(agent);
            let status =
                Style::default().fg(state_color_with_palette(agent.display_state, palette));
            let dot = glyph(agent.display_state);
            let arrow = match row {
                Row::Team(_, summary) if summary.expanded => "▾",
                Row::Team(..) => "▸",
                _ => "",
            };
            if width < 12 {
                return icon_title_line_with_palette(
                    if arrow.is_empty() { dot } else { arrow },
                    topic,
                    width,
                    status,
                    title,
                    selected,
                    palette,
                );
            }
            let actions = width >= 24;
            let label = if arrow.is_empty() {
                topic.to_owned()
            } else {
                format!("{arrow} {topic}")
            };
            let mut line = icon_title_line_with_palette(
                "",
                &label,
                width - if actions { 6 } else { 3 },
                muted_style_with_palette(palette),
                title,
                selected,
                palette,
            );
            line.spans.push(Span::styled(
                format!(" {dot} "),
                if selected {
                    status.remove_modifier(Modifier::DIM).bg(palette.selection)
                } else {
                    status
                },
            ));
            if actions {
                let style = muted_style_with_palette(palette);
                line.spans.push(Span::styled(
                    " ⋯ ",
                    if selected {
                        style.bg(palette.selection)
                    } else {
                        style
                    },
                ));
            }
            line
        }
        Row::AgentSub(agent, sort) => {
            let mut context = agent
                .task_progress
                .map(|progress| format!("{}/{}", progress.completed, progress.total))
                .unwrap_or_default();
            if *sort == AgentSort::Prioritized {
                if !context.is_empty() {
                    context.push_str(" · ");
                }
                context.push_str(
                    agent
                        .sidebar_tags
                        .first()
                        .unwrap_or(&agent.target.session_name),
                );
            }
            agent_subtitle(agent, format!("  {context}"), selected, width, palette)
        }
        Row::Conversation(_, conversation) => {
            let status = state_label(
                conversation.display_state,
                conversation.reason_category.as_deref(),
                true,
            );
            aligned_line_with_palette(
                format!(
                    "   {} {}",
                    glyph(conversation.display_state),
                    conversation.label
                ),
                status.to_owned(),
                width,
                if conversation.active {
                    Style::default()
                        .fg(state_color_with_palette(
                            conversation.display_state,
                            palette,
                        ))
                        .add_modifier(Modifier::BOLD)
                } else {
                    Style::default().fg(state_color_with_palette(
                        conversation.display_state,
                        palette,
                    ))
                },
                Style::default().fg(state_color_with_palette(
                    conversation.display_state,
                    palette,
                )),
                selected,
                palette,
            )
        }
        Row::Detail(left, right) => {
            let text = if right.is_empty() {
                left.clone()
            } else {
                format!("{left} · {right}")
            };
            Line::from(Span::styled(
                text.chars().take(usize::from(width)).collect::<String>(),
                muted_style_with_palette(palette),
            ))
        }
        Row::Spacer => Line::default(),
    }
}

fn row_agent(row: &Row) -> Option<&AgentSnapshot> {
    match row {
        Row::Agent(agent)
        | Row::AgentSub(agent, _)
        | Row::Team(agent, _)
        | Row::TeamSub(agent, _, _)
        | Row::TeamWorker(agent, _)
        | Row::TeamWorkerSub(agent, _)
        | Row::Conversation(agent, _) => Some(agent),
        _ => None,
    }
}

fn row_agent_mut(row: &mut Row) -> Option<&mut AgentSnapshot> {
    match row {
        Row::Agent(agent)
        | Row::AgentSub(agent, _)
        | Row::Team(agent, _)
        | Row::TeamSub(agent, _, _)
        | Row::TeamWorker(agent, _)
        | Row::TeamWorkerSub(agent, _)
        | Row::Conversation(agent, _) => Some(agent),
        _ => None,
    }
}

fn render_sidebar_row_with_palette(
    row: &Row,
    selected: bool,
    width: u16,
    focused: &FocusWindows,
    palette: SidebarPalette,
    branches: &HashMap<String, String>,
) -> Line<'static> {
    let assistant = row_agent(row)
        .and_then(|agent| focused.get(&agent.target.window_id))
        .is_some_and(|window| window.assistant);
    if !assistant {
        return render_row_with_branches(row, selected, width, palette, Some(branches));
    }

    let mut row = row.clone();
    if let Some(agent) = row_agent_mut(&mut row) {
        agent.thread_name = Some(crate::ui_language::text("Personal assistant", "个人助理").into());
    }
    render_row_with_branches(&row, selected, width, palette, Some(branches))
}

fn render_task_row(
    task: &TaskSummary,
    selected: bool,
    width: u16,
    palette: SidebarPalette,
) -> Line<'static> {
    let pin_width = if width >= 8 { 3 } else { 0 };
    let title = task.title.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut line = icon_title_line_with_palette(
        "●",
        &format!("#{} {title}", task.id),
        width - pin_width,
        Style::default().fg(task_state_color(task.state, palette)),
        Style::default().fg(palette.foreground),
        selected,
        palette,
    );
    if pin_width > 0 {
        let mut style = Style::default().fg(if task.pinned {
            palette.accent
        } else {
            palette.muted
        });
        if selected {
            style = style.bg(palette.selection);
        }
        line.spans.push(Span::styled("  ", style));
    }
    line
}

fn popup_mode() -> bool {
    std::env::var_os("WORKBENCH_POPUP").is_some()
}

fn source_pane() -> Option<String> {
    std::env::var("WORKBENCH_SOURCE_PANE")
        .or_else(|_| std::env::var("TMUX_PANE"))
        .ok()
        .filter(|pane| safe_target(pane, '%'))
}

fn button_style_with_palette(
    button: Action,
    hovered: Option<&Action>,
    palette: SidebarPalette,
) -> Style {
    if hovered == Some(&button) {
        Style::default()
            .fg(palette.header_hover_foreground)
            .bg(palette.hover)
    } else {
        muted_style_with_palette(palette)
    }
}

fn muted_style_with_palette(palette: SidebarPalette) -> Style {
    // Use the theme's explicit muted token; terminal DIM varies by palette and
    // makes small labels difficult to read in light mode.
    Style::default().fg(palette.muted)
}

#[derive(Clone)]
struct HeaderPart {
    text: String,
    style: Style,
    action: Option<Action>,
}

impl HeaderPart {
    fn width(&self) -> usize {
        Span::raw(&self.text).width()
    }

    fn background(&self, fallback: Color) -> Color {
        self.style.bg.unwrap_or(fallback)
    }
}

#[derive(Clone, Copy)]
enum HeaderSeparator {
    PowerlineForward,
    PowerlineReverse,
    ThinMuted,
}

struct HeaderSection {
    items: Vec<HeaderPart>,
    separator: HeaderSeparator,
    spaced: bool,
}

impl HeaderSection {
    fn parts(&self, palette: SidebarPalette) -> Vec<HeaderPart> {
        join_header_items(&self.items, self.separator, self.spaced, palette)
    }
}

const KANBAN_ICON: &str = "󱂬";
const FILTER_ICON: &str = "";

#[derive(Default)]
struct HeaderState {
    tasks: TaskFilters,
    task_sort: TaskSort,
}

/// One configured part sequence drives rendering, width selection and hit regions.
#[derive(Default)]
struct HeaderLayout {
    parts: Vec<HeaderPart>,
}

impl HeaderLayout {
    fn search(width: u16, facets: &AgentFacets, palette: SidebarPalette) -> Self {
        let mut parts = vec![header_button(
            " × ",
            Action::Tool('x'),
            palette.foreground,
            palette.raised,
        )];
        let space = usize::from(width).saturating_sub(header_parts_width(&parts));
        let text = if facets.query.is_empty() {
            tr("Search", "搜索")
        } else {
            &facets.query
        };
        let cursor = "▏";
        let budget = space.saturating_sub(4);
        let mut value = String::new();
        for ch in text.chars().rev() {
            value.insert(0, ch);
            if Span::raw(&value).width() > budget {
                value.remove(0);
                break;
            }
        }
        let mut label = fit_text(&format!(" / {value}{cursor}"), space);
        label.push_str(&" ".repeat(space.saturating_sub(Span::raw(&label).width())));
        parts.insert(
            0,
            header_button(&label, Action::Tool('/'), palette.accent, palette.raised),
        );
        Self { parts }
    }

    fn new(
        width: u16,
        view: SidebarView,
        sort: AgentSort,
        total: usize,
        shown: usize,
        filters: HeaderState,
        hovered: Option<&Action>,
        palette: SidebarPalette,
    ) -> Self {
        let (label, view_icon) = (view.label(), view.icon());
        let sort_icon = if view == SidebarView::Tasks {
            task_sort_icon(filters.task_sort)
        } else {
            match sort {
                AgentSort::Grouped => "",
                AgentSort::Prioritized => "",
            }
        };
        let count = if shown < total {
            format!("{shown}/{total}")
        } else {
            total.to_string()
        };
        let view_candidates = [
            format!(" {view_icon} {label} ▾"),
            format!(" {label} ▾"),
            format!(" {view_icon} ▾"),
            format!(" {view_icon}"),
        ];
        let pinned_candidates: &[_] = if view == SidebarView::Tasks {
            &[String::new()]
        } else {
            &[
                format!(" {count}"),
                format!("{total}"),
                "".into(),
                String::new(),
            ]
        };
        let right_parts = |status_items, layout_width| {
            header_right_parts(
                view,
                sort_icon,
                layout_width,
                status_items,
                filters.tasks.visible.contains(&false),
                hovered,
                palette,
            )
        };
        let try_layout = |status_items, labels: &[String]| {
            let right = right_parts(status_items, width);
            let right_width = header_parts_width(&right);
            let fits = |view_text: &String, pinned_text: &String| {
                let left = header_left_parts(view_text, pinned_text, hovered, palette);
                (header_parts_width(&left) + right_width <= usize::from(width)).then_some(left)
            };
            let left = if view == SidebarView::Sessions || width < 32 {
                pinned_candidates.iter().find_map(|pinned_text| {
                    labels
                        .iter()
                        .find_map(|view_text| fits(view_text, pinned_text))
                })
            } else {
                labels.iter().find_map(|view_text| {
                    pinned_candidates
                        .iter()
                        .find_map(|pinned_text| fits(view_text, pinned_text))
                })
            };
            left.map(|left| (left, right))
        };

        let inline = match view {
            SidebarView::Tasks if width >= 36 => Some(
                TASK_STATES
                    .iter()
                    .enumerate()
                    .map(|(index, &state)| {
                        header_status_count(
                            Action::FilterTask(index),
                            filters.tasks.counts[index],
                            task_state_color(state, palette),
                            filters.tasks.visible[index],
                            hovered,
                            palette,
                        )
                    })
                    .collect(),
            ),
            _ => None,
        };
        let inline_labels = if view == SidebarView::Tasks {
            &view_candidates[..2]
        } else {
            &view_candidates[..]
        };
        let (left, right) = inline
            .and_then(|items| try_layout(Some(items), inline_labels))
            .or_else(|| try_layout(None, &view_candidates))
            .unwrap_or_else(|| {
                let left = header_left_parts(&view_candidates[3], "", hovered, palette);
                let right = right_parts(None, 0);
                (left, right)
            });
        let used_width = header_parts_width(&left) + header_parts_width(&right);
        let gap = usize::from(width).saturating_sub(used_width);
        let mut parts = left;
        if gap > 0 {
            parts.push(header_spacer(gap, palette.background));
        }
        parts.extend(right);
        Self { parts }
    }

    fn line(&self) -> Line<'static> {
        Line::from(
            self.parts
                .iter()
                .map(|part| Span::styled(part.text.clone(), part.style))
                .collect::<Vec<_>>(),
        )
    }

    fn regions(&self, area: Rect) -> Vec<(Rect, Action)> {
        if area.height == 0 {
            return Vec::new();
        }
        let width = usize::from(area.width);
        let mut cursor = 0usize;
        let mut regions = Vec::new();
        for part in &self.parts {
            let part_width = part.width();
            if let Some(action) = &part.action {
                let start = cursor.min(width);
                let end = cursor.saturating_add(part_width).min(width);
                if start < end {
                    regions.push((
                        Rect::new(area.x + start as u16, area.y, (end - start) as u16, 1),
                        action.clone(),
                    ));
                }
            }
            cursor = cursor.saturating_add(part_width);
        }
        regions
    }
}

fn header_parts_width(parts: &[HeaderPart]) -> usize {
    parts.iter().map(HeaderPart::width).sum()
}

fn header_spacer(width: usize, background: Color) -> HeaderPart {
    HeaderPart {
        text: " ".repeat(width),
        style: Style::default().bg(background),
        action: None,
    }
}

fn header_button(text: &str, action: Action, foreground: Color, background: Color) -> HeaderPart {
    HeaderPart {
        text: text.into(),
        style: Style::default().fg(foreground).bg(background),
        action: Some(action),
    }
}

fn header_separator_part(
    separator: HeaderSeparator,
    left: Color,
    right: Color,
    palette: SidebarPalette,
) -> HeaderPart {
    let (text, foreground, background) = match separator {
        HeaderSeparator::PowerlineForward => ("", left, right),
        HeaderSeparator::PowerlineReverse => ("", right, left),
        HeaderSeparator::ThinMuted => ("", palette.muted, left),
    };
    HeaderPart {
        text: text.into(),
        style: Style::default().fg(foreground).bg(background),
        action: None,
    }
}

fn append_header_separator(
    parts: &mut Vec<HeaderPart>,
    separator: HeaderSeparator,
    left: Color,
    right: Color,
    spaced: bool,
    palette: SidebarPalette,
) {
    if spaced {
        parts.push(header_spacer(1, left));
    }
    parts.push(header_separator_part(separator, left, right, palette));
    if spaced {
        parts.push(header_spacer(1, right));
    }
}

fn join_header_items(
    items: &[HeaderPart],
    separator: HeaderSeparator,
    spaced: bool,
    palette: SidebarPalette,
) -> Vec<HeaderPart> {
    let mut parts = Vec::new();
    let mut previous_background = None;
    for item in items {
        let background = item.background(palette.background);
        if let Some(previous) = previous_background {
            append_header_separator(&mut parts, separator, previous, background, spaced, palette);
        }
        parts.push(item.clone());
        previous_background = Some(background);
    }
    parts
}

fn join_header_sections(
    sections: &[HeaderSection],
    separator: HeaderSeparator,
    spaced: bool,
    palette: SidebarPalette,
) -> Vec<HeaderPart> {
    let mut parts = Vec::new();
    let mut previous_background = None;
    for section in sections {
        let section_parts = section.parts(palette);
        let Some(first) = section_parts.first() else {
            continue;
        };
        let first_background = first.background(palette.background);
        if let Some(previous) = previous_background {
            append_header_separator(
                &mut parts,
                separator,
                previous,
                first_background,
                spaced,
                palette,
            );
        }
        previous_background = section_parts
            .last()
            .map(|part| part.background(palette.background));
        parts.extend(section_parts);
    }
    parts
}

fn header_left_parts(
    view_text: &str,
    pinned_text: &str,
    hovered: Option<&Action>,
    palette: SidebarPalette,
) -> Vec<HeaderPart> {
    let view_background = if hovered == Some(&Action::View) {
        palette.hover
    } else {
        palette.raised
    };
    let view_foreground = if hovered == Some(&Action::View) {
        palette.header_hover_foreground
    } else {
        palette.header_foreground
    };
    let pinned_background = if hovered == Some(&Action::Pinned) {
        palette.hover
    } else {
        palette.selection
    };
    let pinned_foreground = if hovered == Some(&Action::Pinned) {
        palette.header_hover_foreground
    } else {
        palette.header_foreground
    };
    let mut items = vec![header_button(
        view_text,
        Action::View,
        view_foreground,
        view_background,
    )];
    items[0].style = items[0].style.add_modifier(Modifier::BOLD);
    if !pinned_text.is_empty() {
        let mut pinned = header_button(
            pinned_text,
            Action::Pinned,
            pinned_foreground,
            pinned_background,
        );
        pinned.style = pinned.style.add_modifier(Modifier::BOLD);
        items.push(pinned);
    }
    let mut parts = HeaderSection {
        items,
        separator: HeaderSeparator::PowerlineForward,
        spaced: true,
    }
    .parts(palette);
    let background = parts
        .last()
        .map(|part| part.background(palette.background))
        .unwrap_or(palette.background);
    parts.push(header_spacer(1, background));
    parts.push(header_separator_part(
        HeaderSeparator::PowerlineForward,
        background,
        palette.background,
        palette,
    ));
    parts
}

fn header_status_count(
    action: Action,
    count: usize,
    color: Color,
    enabled: bool,
    hovered: Option<&Action>,
    palette: SidebarPalette,
) -> HeaderPart {
    let (foreground, background) = if hovered == Some(&action) {
        (palette.header_hover_foreground, palette.hover)
    } else {
        (color, palette.selection)
    };
    let mut item = header_button(&count.to_string(), action, foreground, background);
    item.style = item.style.add_modifier(if enabled {
        Modifier::BOLD
    } else {
        Modifier::DIM
    });
    item
}

fn header_right_parts(
    view: SidebarView,
    sort_icon: &str,
    width: u16,
    status_items: Option<Vec<HeaderPart>>,
    has_hidden_tasks: bool,
    hovered: Option<&Action>,
    palette: SidebarPalette,
) -> Vec<HeaderPart> {
    let control = |glyph, action| {
        let (foreground, background) = if hovered == Some(&action) {
            (palette.header_hover_foreground, palette.hover)
        } else {
            (palette.header_foreground, palette.raised)
        };
        header_button(glyph, action, foreground, background)
    };
    if view == SidebarView::Agents {
        let buttons = [
            (FILTER_ICON, Action::Tool('f')),
            (sort_icon, Action::Sort),
            ("", Action::Tool('/')),
            ("", Action::Tool('b')),
            (KANBAN_ICON, Action::Kanban),
            ("+", Action::Tool('+')),
            ("", Action::Menu),
        ];
        let mut parts = Vec::new();
        for (i, (icon, action)) in buttons.into_iter().enumerate() {
            if i > 0 && width >= 25 {
                parts.push(header_spacer(1, palette.background));
            }
            let mut part = control(icon, action);
            if width >= 40 {
                part.text = format!(" {icon} ");
            }
            parts.push(part);
        }
        return parts;
    }
    let mut sections = Vec::new();
    if let Some(items) = status_items {
        sections.push(HeaderSection {
            items,
            separator: HeaderSeparator::ThinMuted,
            spaced: width >= 36,
        });
    }
    let mut items = Vec::new();
    if view == SidebarView::Tasks && sections.is_empty() {
        let mut filter = control(FILTER_ICON, Action::TaskFilters);
        if has_hidden_tasks && hovered != Some(&Action::TaskFilters) {
            filter.style = filter.style.fg(palette.warning);
        }
        items.push(filter);
    }
    items.push(control(sort_icon, Action::Sort));
    items.push(control(KANBAN_ICON, Action::Kanban));
    items.push(control("", Action::Menu));
    sections.push(HeaderSection {
        items,
        separator: HeaderSeparator::ThinMuted,
        spaced: width >= 44,
    });
    let content = join_header_sections(
        &sections,
        HeaderSeparator::PowerlineReverse,
        width >= 36,
        palette,
    );
    let first_background = content
        .first()
        .map(|part| part.background(palette.background))
        .unwrap_or(palette.background);
    let mut parts = vec![header_separator_part(
        HeaderSeparator::PowerlineReverse,
        palette.background,
        first_background,
        palette,
    )];
    parts.push(header_spacer(1, first_background));
    parts.extend(content);
    parts.push(control(" ", Action::Menu));
    parts
}

fn task_state_label(state: Status) -> &'static str {
    match state {
        Status::Backlog => tr("Backlog", "待分派"),
        Status::Todo => tr("To do", "待处理"),
        Status::InProgress => tr("Working", "进行中"),
        Status::Blocked => tr("Blocked", "已阻塞"),
        Status::Review => tr("In Review", "待验收"),
        Status::Done => tr("Done", "已完成"),
        Status::Cancelled => tr("Cancelled", "已取消"),
        Status::Archived => tr("Archived", "已归档"),
    }
}

fn task_state_color(state: Status, palette: SidebarPalette) -> Color {
    match state {
        Status::Backlog | Status::Cancelled | Status::Archived => palette.muted,
        Status::Todo => palette.info,
        Status::InProgress => palette.warning,
        Status::Blocked => palette.alert,
        Status::Review => palette.review,
        Status::Done => palette.accent,
    }
}

#[cfg(test)]
fn render_header(
    width: u16,
    view: SidebarView,
    sort: AgentSort,
    total: usize,
    shown: usize,
    hovered: Option<&Action>,
) -> Line<'static> {
    render_header_with_palette(
        width,
        view,
        sort,
        total,
        shown,
        [0; 5],
        AgentStateFilter::default(),
        hovered,
        SidebarPalette::default(),
    )
}

#[cfg(test)]
fn render_header_with_palette(
    width: u16,
    view: SidebarView,
    sort: AgentSort,
    total: usize,
    shown: usize,
    _counts: [usize; 5],
    _state_filter: AgentStateFilter,
    hovered: Option<&Action>,
    palette: SidebarPalette,
) -> Line<'static> {
    HeaderLayout::new(
        width,
        view,
        sort,
        total,
        shown,
        HeaderState {
            ..HeaderState::default()
        },
        hovered,
        palette,
    )
    .line()
}

fn render_close_with_palette(
    width: u16,
    hovered: Option<&Action>,
    palette: SidebarPalette,
) -> Line<'static> {
    let close = crate::ui_language::text("× close", "× 关闭");
    let gap = usize::from(width).saturating_sub(Span::raw(close).width());
    Line::from(vec![
        Span::raw(" ".repeat(gap)),
        Span::styled(
            close,
            button_style_with_palette(Action::Close, hovered, palette),
        ),
    ])
}

fn direction_title_line(
    agent: &AgentSnapshot,
    team: &TeamSummary,
    selected: bool,
    width: u16,
    palette: SidebarPalette,
) -> (Line<'static>, Option<u16>) {
    let disclosure = team.workers > 0 && width >= 5;
    let mut line = icon_title_line_with_palette(
        glyph(agent.display_state),
        agent
            .direction_manual_title
            .as_deref()
            .unwrap_or(&agent.target.session_name),
        width - 2 * u16::from(disclosure),
        Style::default().fg(state_color_with_palette(agent.display_state, palette)),
        Style::default()
            .fg(palette.foreground)
            .add_modifier(Modifier::BOLD),
        selected,
        palette,
    );
    let column = disclosure.then(|| {
        let padding = line.spans.pop().expect("title line includes padding");
        let column = (line.width() + 1) as u16;
        let arrow = if team.expanded { " ▾" } else { " ▸" };
        line.spans
            .push(Span::styled(arrow, padding.style.fg(palette.muted)));
        line.spans.push(padding);
        column
    });
    (line, column)
}

fn team_arrow_hit(agent: &AgentSnapshot, team: &TeamSummary, column: u16, width: u16) -> bool {
    if team.direction() {
        direction_title_line(agent, team, false, width, SidebarPalette::default())
            .1
            .is_some_and(|arrow| column == arrow || column + 1 == arrow)
    } else {
        column <= if width >= 12 { 4 } else { 2 }
    }
}

fn set_membership(set: &mut HashSet<String>, key: &str, present: bool) {
    if present {
        set.insert(key.to_owned());
    } else {
        set.remove(key);
    }
}

fn sidebar_action_regions(
    area: Rect,
    header: &HeaderLayout,
    is_popup: bool,
    focus_cards: &[PinnedCard],
    toolbar_height: u16,
) -> Vec<(Rect, Action)> {
    let mut actions = vec![];
    if area.height > 0 {
        if is_popup {
            actions.push((
                Rect::new(
                    area.width.saturating_sub(
                        Span::raw(crate::ui_language::text("× close", "× 关闭")).width() as u16,
                    ),
                    area.height - 1,
                    area.width.min(
                        Span::raw(crate::ui_language::text("× close", "× 关闭")).width() as u16,
                    ),
                    1,
                ),
                Action::Close,
            ));
        }
    }
    actions.extend(header.regions(area));
    actions.extend(pinned_action_regions(area, focus_cards, toolbar_height));
    actions
}

#[cfg(test)]
fn action_regions(
    area: Rect,
    view: SidebarView,
    agent_sort: AgentSort,
    is_popup: bool,
    _counts: [usize; 5],
    focus_cards: &[PinnedCard],
    (shown_focus, total_focus): (usize, usize),
) -> Vec<(Rect, Action)> {
    let header = HeaderLayout::new(
        area.width,
        view,
        agent_sort,
        total_focus,
        shown_focus,
        HeaderState {
            ..HeaderState::default()
        },
        None,
        SidebarPalette::default(),
    );
    sidebar_action_regions(area, &header, is_popup, focus_cards, 0)
}

fn pinned_action_regions(
    area: Rect,
    cards: &[PinnedCard],
    toolbar_height: u16,
) -> Vec<(Rect, Action)> {
    cards
        .iter()
        .enumerate()
        .filter_map(|(index, card)| {
            let y = 1 + toolbar_height + 2 * index as u16;
            (y < area.height).then(|| {
                (
                    Rect::new(0, y, area.width, 2.min(area.height - y)),
                    card.action(),
                )
            })
        })
        .collect()
}

fn show_help(view: SidebarView) -> Result<bool, Box<dyn std::error::Error>> {
    let shortcuts: &[_] = match view {
        SidebarView::Tasks => &[
            tr("-o · choose task sort order", "-o · 选择任务排序"),
            tr("-f · open task status filters", "-f · 打开任务状态筛选"),
            tr(
                "-1–6 · toggle task status filters",
                "-1–6 · 切换任务状态筛选",
            ),
        ],
        _ => &[
            tr("-1–9 · open a pinned item", "-1–9 · 打开置顶项"),
            tr("-0 · browse all pins", "-0 · 浏览全部置顶项"),
            tr("-P · hide or show pins", "-P · 收起或展开置顶区"),
            tr(
                "-Folder · click / Enter / Space / ← →",
                "-文件夹 · 点击 / 回车 / 空格 / ← →",
            ),
            tr(
                "-Folder menu · ⋯ / right click / m",
                "-文件夹菜单 · ⋯ / 右键 / m",
            ),
        ],
    };
    let items = [
        crate::ui_language::text("-j/k ↑/↓ · move", "-j/k ↑/↓ · 移动"),
        crate::ui_language::text("-▏ · foreground Agent", "-▏ · 前台智能体"),
        crate::ui_language::text("-click · select item", "-点击 · 选中条目"),
        crate::ui_language::text(
            "-Enter / click selected item · open",
            "-Enter / 点击选中项 · 切换",
        ),
        crate::ui_language::text(
            "-Space / ←/→ / h/l · collapse / expand team",
            "-Space / ←/→ / h/l · 收起 / 展开团队",
        ),
        crate::ui_language::text(
            "-click team arrow · collapse / expand",
            "-点击团队箭头 · 收起 / 展开",
        ),
        tr("-Shift+K · open Kanban", "-Shift+K · 打开看板"),
        crate::ui_language::text("-Tab · choose a Sidebar view", "-Tab · 选择侧栏视图"),
        tr(
            "-/ · search · Esc clears · ! resets filters",
            "-/ · 搜索 · Esc 清空 · ! 重置筛选",
        ),
        tr(
            "-f · filters / g · sort and groups",
            "-f · 筛选 / g · 排序和分组",
        ),
        crate::ui_language::text("-p · pin / unpin selection", "-p · 置顶 / 取消置顶选中项"),
        tr("-b · notifications / + · create", "-b · 通知 / + · 新建"),
        crate::ui_language::text("-m · item menu", "-m · 项目菜单"),
        crate::ui_language::text(
            "-Shift+D · close an idle or done agent",
            "-Shift+D · 关闭空闲或已完成的智能体",
        ),
        crate::ui_language::text("-N · projects", "-N · 项目"),
        crate::ui_language::text("-i · temporary Git tool", "-i · 临时 Git 工具"),
        crate::ui_language::text("-W · new workspace", "-W · 新建工作区"),
        crate::ui_language::text(
            "-T · new task in selected session",
            "-T · 在选中会话中新建任务",
        ),
        crate::ui_language::text("-R · rebuild projects", "-R · 重建项目列表"),
        crate::ui_language::text("-s / a · sessions / agents", "-s / a · 会话 / 智能体"),
        crate::ui_language::text("-n · next attention", "-n · 下一条提醒"),
        crate::ui_language::text("-d · details", "-d · 详情"),
        crate::ui_language::text("-r · reload", "-r · 重新加载"),
        crate::ui_language::text(
            "-Escape / Ctrl-C / Ctrl-D · close popup",
            "-Escape / Ctrl-C / Ctrl-D · 关闭弹窗",
        ),
    ]
    .into_iter()
    .chain(shortcuts.iter().copied())
    .map(|label| (label, "", String::new()))
    .collect::<Vec<_>>();
    show_menu(
        crate::ui_language::text("Shortcuts", "快捷键"),
        None,
        false,
        &items,
    )
}

pub(crate) fn agent_kind_name(kind: crate::model::AgentKind) -> &'static str {
    match kind {
        crate::model::AgentKind::Codex => "codex",
        crate::model::AgentKind::Claude => "claude",
        crate::model::AgentKind::Trae => "trae",
        crate::model::AgentKind::Opencode => "opencode",
        crate::model::AgentKind::Pi => "pi",
        crate::model::AgentKind::Antigravity => "antigravity",
        crate::model::AgentKind::Dsh => "dsh",
    }
}

pub(crate) fn agent_topic(agent: &AgentSnapshot) -> &str {
    if let Some(name) = agent.direction_manual_title.as_deref() {
        return name;
    }
    if let Some(name) = agent
        .thread_name
        .as_deref()
        .map(str::trim)
        .filter(|name| meaningful_topic(name))
    {
        return name;
    }
    // Older daemons stored hook thread names only in label.
    if agent.hook_session_id.is_some() && meaningful_topic(&agent.label) {
        return agent.label.trim();
    }
    let topic = agent.target.window_name.trim();
    if meaningful_topic(topic) {
        return topic;
    }
    let session = agent.target.session_name.trim();
    if !session.is_empty() {
        return session;
    }
    crate::ui_language::text("Blank session", "空白会话")
}

fn meaningful_topic(topic: &str) -> bool {
    !topic.trim().is_empty()
        && !matches!(
            topic.trim().to_ascii_lowercase().as_str(),
            "tmux"
                | "agent"
                | "codex"
                | "claude"
                | "trae"
                | "traex"
                | "opencode"
                | "shell"
                | "terminal"
                | "sh"
                | "zsh"
                | "bash"
                | "fish"
        )
}

fn cli_name(kind: crate::model::AgentKind) -> &'static str {
    use crate::model::AgentKind::*;
    match kind {
        Codex => "Codex",
        Claude => "Claude",
        Trae => "TraeX",
        Opencode => "OpenCode",
        Pi => "Pi",
        Antigravity => "Antigravity",
        Dsh => "DSH",
    }
}

fn agent_subtitle(
    agent: &AgentSnapshot,
    text: String,
    selected: bool,
    width: u16,
    palette: SidebarPalette,
) -> Line<'static> {
    aligned_line_with_palette(
        text,
        cli_name(agent.kind).into(),
        width,
        muted_style_with_palette(palette),
        Style::default().fg(palette.foreground),
        selected,
        palette,
    )
}

pub(crate) fn agent_status(agent: &AgentSnapshot) -> String {
    status_text(agent, false)
}

fn state_label(state: DisplayState, reason: Option<&str>, compact: bool) -> &str {
    if state == DisplayState::Blocked
        && let Some(reason) = reason.filter(|reason| *reason != "blocked")
    {
        reason_name(reason)
    } else if compact && state != DisplayState::Unknown {
        ""
    } else {
        state_name(state)
    }
}

fn status_text(agent: &AgentSnapshot, compact: bool) -> String {
    if agent.kind.observation_only() && agent.display_state == DisplayState::Unknown {
        return crate::ui_language::text("Status unavailable", "无法识别状态").to_owned();
    }
    if agent.needs_hook_review() {
        return crate::ui_language::text("Hook review", "Hook 待确认").to_owned();
    }
    if agent.display_state == DisplayState::Blocked
        && agent.base_state != crate::model::BaseState::Blocked
        && agent.hook_health == crate::model::HookHealth::Conflict
    {
        return "input !".to_owned();
    }
    let mut status = if agent.display_state == DisplayState::Idle
        && agent.rule_id.as_deref() == Some("codex-queued-question-idle")
    {
        if compact {
            "?"
        } else {
            crate::ui_language::text("idle ?", "空闲 ?")
        }
    } else {
        state_label(
            agent.display_state,
            agent.reason_category.as_deref(),
            compact,
        )
    }
    .to_owned();
    if agent.background_tasks > 0 {
        if !status.is_empty() {
            status.push_str(" · ");
        }
        if compact {
            status.push('◐');
        }
        status.push_str(&agent.background_tasks.to_string());
    }
    match agent.hook_health {
        crate::model::HookHealth::Missing => status.push_str(" ~"),
        crate::model::HookHealth::Stale | crate::model::HookHealth::Conflict => {
            status.push_str(" !")
        }
        crate::model::HookHealth::Healthy => {}
    }
    if agent.stale {
        if !status.is_empty() {
            status.push_str(" · ");
        }
        status.push_str(tr("stale", "已过期"));
    }
    status.trim_start().to_owned()
}

fn git_branch(path: &std::path::Path) -> Option<String> {
    git_branch_from(path, std::env::var_os("GIT_DIR").as_deref())
}

fn git_branch_from(path: &std::path::Path, override_dir: Option<&OsStr>) -> Option<String> {
    let path = path.canonicalize().ok()?;
    if !path.is_dir() {
        return None;
    }
    let path = path.as_path();
    fn small_file(path: &std::path::Path) -> Option<String> {
        use std::io::Read;
        let mut file = std::fs::File::open(path).ok()?.take(4097);
        let mut text = String::new();
        file.read_to_string(&mut text).ok()?;
        (text.len() <= 4096).then_some(text)
    }

    let git_dir = if let Some(directory) = override_dir {
        let directory = std::path::PathBuf::from(directory);
        if directory.as_os_str().is_empty() {
            return None;
        }
        if directory.is_absolute() {
            directory
        } else {
            path.join(directory)
        }
    } else {
        let mut found = None;
        for ancestor in path.ancestors() {
            let marker = ancestor.join(".git");
            if marker.is_dir() {
                found = Some(marker);
                break;
            }
            if marker.is_file() {
                let text = small_file(&marker)?;
                let directory = text.trim().strip_prefix("gitdir:")?.trim();
                if directory.is_empty() {
                    return None;
                }
                let directory = std::path::Path::new(directory);
                found = Some(if directory.is_absolute() {
                    directory.to_owned()
                } else {
                    ancestor.join(directory)
                });
                break;
            }
            // Git also accepts a bare repository as the working path.
            if ancestor.join("HEAD").is_file()
                && ancestor.join("objects").is_dir()
                && ancestor.join("refs").is_dir()
            {
                found = Some(ancestor.to_owned());
                break;
            }
        }
        found?
    };
    let head = small_file(&git_dir.join("HEAD"))?;
    let branch = head
        .trim()
        .strip_prefix("ref:")?
        .trim()
        .strip_prefix("refs/heads/")?;
    (!branch.is_empty() && !branch.chars().any(char::is_control)).then(|| branch.to_owned())
}

fn session_context(session: &SessionSnapshot, branch: Option<&str>) -> String {
    let mut parts = Vec::new();
    if let Some(path) = session
        .current_path
        .as_deref()
        .filter(|path| !path.is_empty())
    {
        let display = std::path::Path::new(path)
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|name| !name.is_empty())
            .unwrap_or(path);
        if !display.eq_ignore_ascii_case(&session.session_name) {
            parts.push(display.to_owned());
        }
        if let Some(branch) = branch {
            if !branch.is_empty()
                && !branch.eq_ignore_ascii_case(&session.session_name)
                && !parts.iter().any(|part| part.eq_ignore_ascii_case(&branch))
            {
                parts.push(branch.to_owned());
            }
        }
    }
    parts.push(if crate::ui_language::name() == "zh" {
        format!("{} 个智能体", session.agent_count)
    } else {
        format!(
            "{} agent{}",
            session.agent_count,
            if session.agent_count == 1 { "" } else { "s" }
        )
    });
    parts.join(" · ")
}

fn source_health(agent: &AgentSnapshot) -> String {
    let source = match agent.state_source {
        StateSource::Hook => crate::ui_language::text("hook", "钩子"),
        StateSource::Process => crate::ui_language::text("process", "进程"),
        StateSource::Screen => crate::ui_language::text("screen", "屏幕"),
        StateSource::None => crate::ui_language::text("none", "无"),
    };
    let marker = match agent.hook_health {
        crate::model::HookHealth::Healthy => "",
        crate::model::HookHealth::Missing => " ~",
        crate::model::HookHealth::Stale => " !",
        crate::model::HookHealth::Conflict => " !",
    };
    format!("{source}{marker}")
}

fn fit_text(text: &str, width: usize) -> String {
    if Span::raw(text).width() <= width {
        return text.to_owned();
    }
    if width == 0 {
        return String::new();
    }
    let mut result = String::new();
    for character in text.chars() {
        result.push(character);
        if Span::raw(result.as_str()).width() > width {
            result.pop();
            break;
        }
    }
    result
}

pub(crate) fn context_line(text: &str, width: u16, selected: bool) -> Line<'static> {
    context_line_with_palette(text, width, selected, SidebarPalette::default())
}

fn context_line_with_palette(
    text: &str,
    width: u16,
    selected: bool,
    palette: SidebarPalette,
) -> Line<'static> {
    let style = Style::default().fg(if selected {
        palette.foreground
    } else {
        palette.muted
    });
    aligned_line_with_palette(
        format!("   {text}"),
        String::new(),
        width,
        style,
        style,
        selected,
        palette,
    )
}

fn aligned_line_with_palette(
    left: String,
    right: String,
    width: u16,
    mut left_style: Style,
    mut right_style: Style,
    selected: bool,
    palette: SidebarPalette,
) -> Line<'static> {
    let width = usize::from(width);
    let right = fit_text(&right, width);
    let reserved = Span::raw(right.as_str()).width() + usize::from(!right.is_empty());
    let left_limit = width.saturating_sub(reserved);
    let left = fit_text(&left, left_limit);
    let gap =
        width.saturating_sub(Span::raw(left.as_str()).width() + Span::raw(right.as_str()).width());
    if selected {
        left_style = left_style
            .remove_modifier(Modifier::DIM)
            .bg(palette.selection);
        right_style = right_style
            .remove_modifier(Modifier::DIM)
            .bg(palette.selection);
        if left_style.fg == Some(palette.muted) {
            left_style = left_style.fg(palette.foreground);
        }
        if right_style.fg == Some(palette.muted) {
            right_style = right_style.fg(palette.foreground);
        }
    }
    Line::from(vec![
        Span::styled(left, left_style),
        Span::styled(" ".repeat(gap), left_style),
        Span::styled(right, right_style),
    ])
}

pub(crate) fn icon_title_line(
    icon: &str,
    title: &str,
    width: u16,
    icon_style: Style,
    title_style: Style,
    selected: bool,
) -> Line<'static> {
    icon_title_line_with_palette(
        icon,
        title,
        width,
        icon_style,
        title_style,
        selected,
        SidebarPalette::default(),
    )
}

fn icon_title_line_with_palette(
    icon: &str,
    title: &str,
    width: u16,
    mut icon_style: Style,
    mut title_style: Style,
    selected: bool,
    palette: SidebarPalette,
) -> Line<'static> {
    let width = usize::from(width);
    let prefix = format!(" {icon} ");
    let prefix = fit_text(&prefix, width);
    let title_limit = width.saturating_sub(Span::raw(prefix.as_str()).width());
    let title = fit_text(title, title_limit);
    let gap = width
        .saturating_sub(Span::raw(prefix.as_str()).width() + Span::raw(title.as_str()).width());
    if selected {
        icon_style = icon_style
            .remove_modifier(Modifier::DIM)
            .bg(palette.selection);
        title_style = title_style
            .remove_modifier(Modifier::DIM)
            .add_modifier(Modifier::BOLD)
            .bg(palette.selection);
    }
    Line::from(vec![
        Span::styled(prefix, icon_style),
        Span::styled(title, title_style),
        Span::styled(" ".repeat(gap), title_style),
    ])
}

pub(crate) fn state_color(state: DisplayState) -> Color {
    state_color_with_palette(state, SidebarPalette::default())
}

fn state_color_with_palette(state: DisplayState, palette: SidebarPalette) -> Color {
    match state {
        DisplayState::Blocked => palette.alert,
        DisplayState::Working => palette.warning,
        DisplayState::Done => palette.info,
        DisplayState::Background => Color::Magenta,
        DisplayState::Idle => palette.accent,
        DisplayState::Unknown => palette.muted,
    }
}

fn state_name(state: DisplayState) -> &'static str {
    match state {
        DisplayState::Blocked => crate::ui_language::text("blocked", "等待中"),
        DisplayState::Done => crate::ui_language::text("done", "已完成"),
        DisplayState::Working => crate::ui_language::text("working", "进行中"),
        DisplayState::Background => crate::ui_language::text("background", "后台运行"),
        DisplayState::Idle => crate::ui_language::text("idle", "空闲"),
        DisplayState::Unknown => crate::ui_language::text("checking", "检测中"),
    }
}

fn reason_name(reason: &str) -> &str {
    match reason {
        "blocked" => crate::ui_language::text("blocked", "等待中"),
        "approval" => crate::ui_language::text("approval", "等待批准"),
        "permission" => crate::ui_language::text("permission", "等待权限"),
        "input" => crate::ui_language::text("input", "等待输入"),
        "question" => crate::ui_language::text("question", "等待回答"),
        "task_error" => crate::ui_language::text("task_error", "任务出错"),
        _ => reason,
    }
}

pub(crate) fn glyph(state: DisplayState) -> &'static str {
    match state {
        DisplayState::Blocked => "●",
        DisplayState::Done => "●",
        DisplayState::Working => "●",
        DisplayState::Background => "◐",
        DisplayState::Idle => "○",
        DisplayState::Unknown => "·",
    }
}

fn selection_key(row: &Row) -> Option<String> {
    match row {
        Row::Task(task) => Some(format!("task:{}", task.id)),
        Row::Session(session) => Some(format!("session:{}", session.session_id)),
        Row::SessionSub(session) => Some(format!("session:{}", session.session_id)),
        Row::Agent(agent) => Some(format!("agent:{}", agent.instance_id)),
        Row::AgentSub(agent, _)
        | Row::Team(agent, _)
        | Row::TeamSub(agent, _, _)
        | Row::TeamWorker(agent, _)
        | Row::TeamWorkerSub(agent, _) => Some(format!("agent:{}", agent.instance_id)),
        Row::Conversation(agent, conversation) => Some(format!(
            "conversation:{}:{}",
            agent.instance_id, conversation.id
        )),
        Row::AgentGroup(folder) => Some(format!("folder:{}", folder.name)),
        Row::Section(_) | Row::Detail(_, _) | Row::Spacer => None,
    }
}

fn selected_window(rows: &[Row], selected: usize) -> Option<&str> {
    match rows.get(selected)? {
        Row::Agent(agent)
        | Row::AgentSub(agent, _)
        | Row::Team(agent, _)
        | Row::TeamSub(agent, _, _)
        | Row::TeamWorker(agent, _)
        | Row::TeamWorkerSub(agent, _)
        | Row::Conversation(agent, _) => Some(&agent.target.window_id),
        Row::Session(session) | Row::SessionSub(session) => {
            session.last_active_window_id.as_deref()
        }
        _ => None,
    }
}

fn toggle_focus(
    server: &ServerIdentity,
    window: &str,
    pin: Option<&FocusWindow>,
) -> Result<(), Box<dyn std::error::Error>> {
    if !safe_target(window, '@') {
        return Err("invalid focus window".into());
    }
    if pin.is_some_and(|pin| pin.fixed_rank.is_some()) {
        return Ok(());
    }
    if pin.is_some_and(|pin| pin.assistant) {
        let _ = crate::tmux::Tmux::new(server.clone()).output_with_timeout(
            &[
                "display-message",
                crate::ui_language::text("Personal assistant stays pinned", "个人助理始终置顶"),
            ],
            Duration::from_millis(500),
        );
        return Ok(());
    }
    let unset = format!("set-option -w -u -t {window} @agent_focus");
    let set = format!("set-option -w -t {window} @agent_focus 1");
    crate::tmux::Tmux::new(server.clone()).output_with_timeout(
        &[
            "if-shell",
            "-F",
            "-t",
            window,
            "#{==:#{@agent_focus},1}",
            &unset,
            &set,
        ],
        Duration::from_millis(500),
    )?;
    Ok(())
}

fn toggle_session_focus(
    server: &ServerIdentity,
    session: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    if !safe_target(session, '$') {
        return Ok(());
    }
    let target = shell_quote(session);
    let unset = format!("set-option -u -t {target} @workbench_session_focus");
    let set = format!("set-option -t {target} @workbench_session_focus 1");
    crate::tmux::Tmux::new(server.clone()).output_with_timeout(
        &[
            "if-shell",
            "-F",
            "-t",
            session,
            "#{==:#{@workbench_session_focus},1}",
            &unset,
            &set,
        ],
        Duration::from_millis(500),
    )?;
    Ok(())
}

fn focus_command() -> Result<Command, Box<dyn std::error::Error>> {
    let mut command = Command::new(std::env::current_exe()?);
    command.args(["focus", "--responsive"]);
    if let Some(source) = source_pane() {
        command.args(["--source-pane", &source]);
    }
    if popup_mode()
        && let Ok(client) = std::env::var("WORKBENCH_TARGET_CLIENT")
        && !client.is_empty()
    {
        command.args(["--client", &client]);
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    Ok(command)
}

fn activate_focus(card: &FocusCard) -> Result<bool, Box<dyn std::error::Error>> {
    let pane = card
        .agent
        .as_ref()
        .map(|agent| agent.target.pane_id.as_str())
        .unwrap_or(&card.window.pane);
    if !safe_target(&card.window.session_id, '$')
        || !safe_target(&card.window.id, '@')
        || !safe_target(pane, '%')
    {
        return Ok(false);
    }
    Ok(focus_command()?
        .args([
            "--session",
            &card.window.session_id,
            "--window",
            &card.window.id,
            "--pane",
            pane,
        ])
        .status()?
        .success())
}

fn activate_pinned(card: &PinnedCard) -> Result<bool, Box<dyn std::error::Error>> {
    match card {
        PinnedCard::Agent(card) => activate_focus(card),
        PinnedCard::Session(session) => activate(&[Row::Session(session.clone())], 0),
        PinnedCard::Worker(agent, worker) => {
            activate(&[Row::TeamWorker(agent.clone(), worker.clone())], 0)
        }
    }
}

fn pin_title(card: &FocusCard) -> &str {
    if let Some(manual) = card
        .agent
        .as_ref()
        .and_then(|agent| agent.direction_manual_title.as_deref())
    {
        manual
    } else if card.window.fixed_rank.is_some() {
        &card.window.session_name
    } else if card.window.assistant {
        crate::ui_language::text("Personal assistant", "个人助理")
    } else if let Some(agent) = &card.agent {
        agent_topic(agent)
    } else if meaningful_topic(&card.window.name) {
        &card.window.name
    } else if !card.window.session_name.trim().is_empty() {
        card.window.session_name.trim()
    } else {
        crate::ui_language::text("Blank session", "空白会话")
    }
}

fn show_pinned_menu(
    cards: &[PinnedCard],
    view: SidebarView,
    anchor: Option<(u16, u16)>,
) -> Result<bool, Box<dyn std::error::Error>> {
    let executable = std::env::current_exe()?;
    let source = source_pane().ok_or("sidebar source pane unavailable")?;
    let mut owned = Vec::new();
    for pinned in cards {
        if let PinnedCard::Session(session) = pinned {
            if !safe_target(&session.session_id, '$') {
                continue;
            }
            let label: String = session
                .session_name
                .chars()
                .filter(|ch| !ch.is_control())
                .collect();
            let label = format!(" {}", label.replace('#', "##"));
            let key = if owned.len() < 9 {
                (owned.len() + 1).to_string()
            } else {
                String::new()
            };
            let mut focus = format!(
                "{} focus --responsive --session {} --source-pane {}",
                shell_quote(&executable.to_string_lossy()),
                shell_quote(&session.session_id),
                source
            );
            if let Some(window) = session
                .last_active_window_id
                .as_ref()
                .filter(|id| safe_target(id, '@'))
            {
                focus.push_str(&format!(" --window {window}"));
            }
            if let Some(pane) = session
                .last_active_pane_id
                .as_ref()
                .filter(|id| safe_target(id, '%'))
            {
                focus.push_str(&format!(" --pane {pane}"));
            }
            owned.push((label, key, format!("run-shell {}", shell_quote(&focus))));
            continue;
        }
        let PinnedCard::Agent(card) = pinned else {
            continue;
        };
        let pane = card
            .agent
            .as_ref()
            .map(|agent| agent.target.pane_id.as_str())
            .unwrap_or(&card.window.pane);
        if !safe_target(&card.window.session_id, '$')
            || !safe_target(&card.window.id, '@')
            || !safe_target(pane, '%')
        {
            continue;
        }
        // tmux expands # formats in menu labels; do not interpret task titles
        // as formats, and keep arbitrary control characters out of the menu.
        let title = pin_title(card);
        let title: String = title.chars().filter(|ch| !ch.is_control()).collect();
        let session: String = card
            .window
            .session_name
            .chars()
            .filter(|ch| !ch.is_control())
            .collect();
        let label = format!(
            " {} · {}",
            title.replace('#', "##"),
            session.replace('#', "##")
        );
        let key = if owned.len() < 9 {
            (owned.len() + 1).to_string()
        } else {
            String::new()
        };
        let focus = format!(
            "{} focus --responsive --session {} --window {} --pane {} --source-pane {}",
            shell_quote(&executable.to_string_lossy()),
            shell_quote(&card.window.session_id),
            card.window.id,
            pane,
            source,
        );
        owned.push((label, key, format!("run-shell {}", shell_quote(&focus))));
    }
    if owned.is_empty() {
        owned.push((
            match view {
                SidebarView::Agents => {
                    crate::ui_language::text("-No pinned agents", "-没有置顶的智能体")
                }
                SidebarView::Sessions => {
                    crate::ui_language::text("-No pinned sessions", "-没有置顶的会话")
                }
                SidebarView::Tasks => tr("-No pinned tasks", "-没有置顶的任务"),
            }
            .into(),
            String::new(),
            String::new(),
        ));
    }
    let items: Vec<_> = owned
        .iter()
        .map(|(label, key, command)| (label.as_str(), key.as_str(), command.clone()))
        .collect();
    show_menu(
        match view {
            SidebarView::Agents => crate::ui_language::text("Pinned agents", "置顶的智能体"),
            SidebarView::Tasks => tr("Pinned tasks", "置顶的任务"),
            SidebarView::Sessions => crate::ui_language::text("Pinned sessions", "置顶的会话"),
        },
        anchor,
        false,
        &items,
    )
}

fn show_pinned_card_menu(
    card: &PinnedCard,
    anchor: Option<(u16, u16)>,
    focused: &FocusWindows,
    focused_sessions: &FocusSessions,
) -> Result<bool, Box<dyn std::error::Error>> {
    match card {
        PinnedCard::Agent(card) if card.agent.is_some() => show_row_menu(
            &[Row::Agent(card.agent.clone().unwrap())],
            0,
            anchor,
            focused,
            focused_sessions,
        ),
        PinnedCard::Agent(card) => show_focus_menu(card, anchor),
        PinnedCard::Worker(agent, worker) => show_row_menu(
            &[Row::TeamWorker(agent.clone(), worker.clone())],
            0,
            anchor,
            focused,
            focused_sessions,
        ),
        PinnedCard::Session(session) if safe_target(&session.session_id, '$') => show_menu(
            crate::ui_language::text("Pinned session", "置顶会话"),
            anchor,
            false,
            &[(
                crate::ui_language::text("Unpin session", "取消置顶会话"),
                "p",
                format!(
                    "set-option -u -t {} @workbench_session_focus",
                    shell_quote(&session.session_id)
                ),
            )],
        ),
        _ => Ok(false),
    }
}

fn fixed_pin_menu_item() -> (&'static str, &'static str, String) {
    (
        crate::ui_language::text("-Always pinned", "-始终置顶"),
        "",
        String::new(),
    )
}

fn show_focus_menu(
    card: &FocusCard,
    anchor: Option<(u16, u16)>,
) -> Result<bool, Box<dyn std::error::Error>> {
    if !safe_target(&card.window.id, '@') {
        return Ok(false);
    }
    let (title, pin) = if card.window.fixed_rank.is_some() {
        (
            crate::ui_language::text("Pinned", "置顶"),
            fixed_pin_menu_item(),
        )
    } else if card.window.assistant {
        (
            crate::ui_language::text("Personal assistant", "个人助理"),
            (
                crate::ui_language::text("-Always pinned", "-始终置顶"),
                "",
                String::new(),
            ),
        )
    } else {
        (
            crate::ui_language::text("Pinned", "置顶"),
            (
                crate::ui_language::text("Unpin task", "取消置顶"),
                "p",
                format!("set-option -w -u -t {} @agent_focus", card.window.id),
            ),
        )
    };
    let mut items = vec![pin];
    if let Some(agent) = &card.agent {
        items.push(close_menu_item(agent, false)?);
    }
    show_menu(title, anchor, false, &items)
}

fn confirm_agent_close(
    server: &ServerIdentity,
    agent: &AgentSnapshot,
) -> Result<bool, Box<dyn std::error::Error>> {
    let client = current_client()?;
    if !close_target::agent_has_close_target(agent) {
        close_target::report(server, &client, close_target::UNVERIFIED);
        return Ok(false);
    }
    let args = close_target::confirmation_args(
        server,
        &agent.target.pane_id,
        Some(&agent.instance_id),
        &client,
    );
    match args {
        Ok(args) => run_workbench(&args.iter().map(String::as_str).collect::<Vec<_>>(), true),
        Err(error) => {
            close_target::report(server, &client, &error.to_string());
            Ok(false)
        }
    }
}

fn close_menu_item(
    agent: &AgentSnapshot,
    pane: bool,
) -> Result<(&'static str, &'static str, String), Box<dyn std::error::Error>> {
    use crate::ui_language::text as tr;
    let label = if pane {
        tr("Close pane", "关闭窗格")
    } else {
        tr("Close agent", "关闭智能体")
    };
    let available = if pane {
        close_target::agent_closable(agent)
    } else {
        close_target::agent_has_close_target(agent)
    };
    if available
        && let Ok(args) = close_target::confirmation_args(
            &ServerIdentity::discover()?,
            &agent.target.pane_id,
            (!pane).then_some(agent.instance_id.as_str()),
            &current_client()?,
        )
    {
        return Ok((
            label,
            if pane { "x" } else { "D" },
            format!(
                "run-shell -b {}",
                shell_quote(&close_target::shell_command(&args)?)
            ),
        ));
    }
    let disabled = if pane {
        tr("-Close pane", "-关闭窗格")
    } else {
        tr("-Close agent", "-关闭智能体")
    };
    Ok((disabled, "", String::new()))
}

fn activate(rows: &[Row], selected: usize) -> Result<bool, Box<dyn std::error::Error>> {
    match rows.get(selected) {
        Some(Row::Task(task)) => return show_kanban(Some(task.id)),
        Some(Row::Session(session) | Row::SessionSub(session)) => {
            let mut command = focus_command()?;
            command.args(["--session", &session.session_id]);
            if let Some(window) = &session.last_active_window_id {
                command.args(["--window", window]);
            }
            if let Some(pane) = &session.last_active_pane_id {
                command.args(["--pane", pane]);
            }
            let output = command.stderr(Stdio::piped()).output()?;
            if !output.status.success() {
                let error = String::from_utf8_lossy(&output.stderr);
                return Err(format!("could not focus selected session: {}", error.trim()).into());
            }
            return Ok(true);
        }
        Some(
            Row::Agent(agent)
            | Row::AgentSub(agent, _)
            | Row::Team(agent, _)
            | Row::TeamSub(agent, _, _)
            | Row::TeamWorker(agent, _)
            | Row::TeamWorkerSub(agent, _),
        ) if agent.exited => {
            if let Some(event) = &agent.attention {
                let server = ServerIdentity::discover()?;
                let paths = Paths::discover()?;
                acknowledge_attention(&paths.socket_for_server(&server.key), &event.id)?;
            }
        }
        Some(
            Row::Agent(agent)
            | Row::AgentSub(agent, _)
            | Row::Team(agent, _)
            | Row::TeamSub(agent, _, _)
            | Row::TeamWorker(agent, _)
            | Row::TeamWorkerSub(agent, _),
        ) => {
            let status = focus_command()?
                .args([
                    "--session",
                    &agent.target.session_id,
                    "--window",
                    &agent.target.window_id,
                    "--pane",
                    &agent.target.pane_id,
                ])
                .status()?;
            if !status.success() {
                return Err("could not focus selected Agent".into());
            }
            return Ok(true);
        }
        Some(Row::Conversation(agent, _)) => {
            let status = focus_command()?
                .args([
                    "--session",
                    &agent.target.session_id,
                    "--window",
                    &agent.target.window_id,
                    "--pane",
                    &agent.target.pane_id,
                ])
                .status()?;
            if !status.success() {
                return Err("could not focus selected conversation".into());
            }
            return Ok(true);
        }
        _ => {}
    }
    Ok(false)
}

fn show_kanban(task: Option<u64>) -> Result<bool, Box<dyn std::error::Error>> {
    let pane = source_pane().ok_or("sidebar source pane unavailable")?;
    let client = current_client()?;
    let mut args = vec![
        "kanban-popup",
        "--pane",
        &pane,
        "--client",
        &client,
        "--language",
        crate::ui_language::name(),
    ];
    let id;
    if let Some(task) = task {
        id = task.to_string();
        args.extend(["--task", &id]);
    }
    dispatch_command(std::env::current_exe()?, args, true)
}

// Read the local Web projection only on demand. Menu actions revalidate the
// live pane and thread before writing. Offline tmux retains native actions.
fn agent_menu_flags(id: &str) -> Vec<String> {
    if !id.starts_with("agent-") || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Vec::new();
    }
    Paths::discover()
        .ok()
        .and_then(|p| crate::state_db::read(p.state_dir.join("kanban/sidebar-topics.json")).ok())
        .and_then(|data| serde_json::from_slice::<serde_json::Value>(&data).ok())
        .and_then(|mut topics| {
            serde_json::from_value(topics.get_mut(id)?.get_mut("menu")?.take()).ok()
        })
        .unwrap_or_default()
}

fn show_row_menu(
    rows: &[Row],
    selected: usize,
    anchor: Option<(u16, u16)>,
    focused: &FocusWindows,
    focused_sessions: &FocusSessions,
) -> Result<bool, Box<dyn std::error::Error>> {
    match rows.get(selected) {
        Some(Row::Session(session) | Row::SessionSub(session))
            if safe_target(&session.session_id, '$') =>
        {
            let pinned = focused_sessions.contains(&session.session_id);
            show_menu(
                crate::ui_language::text("session", "会话"),
                anchor,
                false,
                &[
                    (
                        crate::ui_language::text("Switch", "切换"),
                        "s",
                        format!(
                            "switch-client -c {} -t {}",
                            shell_quote(&current_client()?),
                            session.session_id
                        ),
                    ),
                    (
                        if pinned {
                            crate::ui_language::text("Unpin session", "取消置顶会话")
                        } else {
                            crate::ui_language::text("Pin session", "置顶会话")
                        },
                        "p",
                        if pinned {
                            format!(
                                "set-option -u -t {} @workbench_session_focus",
                                shell_quote(&session.session_id)
                            )
                        } else {
                            format!(
                                "set-option -t {} @workbench_session_focus 1",
                                shell_quote(&session.session_id)
                            )
                        },
                    ),
                    (
                        crate::ui_language::text("New task", "新建任务"),
                        "n",
                        format!(
                            "run-shell -b {}",
                            shell_quote(&format!(
                                "WORKBENCH_SESSION={} TMUX_PANE={} WORKBENCH_TARGET_CLIENT={} tmux-agent-workbench task new --prompt",
                                session.session_id,
                                source_pane().ok_or("sidebar source pane unavailable")?,
                                shell_quote(&current_client()?)
                            ))
                        ),
                    ),
                    (
                        crate::ui_language::text("Rename", "重命名"),
                        "r",
                        format!(
                            "command-prompt -t {} -p '{}' \"rename-session -t {} '%%'\"",
                            shell_quote(&current_client()?),
                            crate::ui_language::text("Rename session:", "重命名会话："),
                            session.session_id
                        ),
                    ),
                    (
                        crate::ui_language::text("Close", "关闭"),
                        "x",
                        format!(
                            "confirm-before -t {} -p '{}' 'kill-session -t {}'",
                            shell_quote(&current_client()?),
                            crate::ui_language::text("Close session?", "关闭会话？"),
                            session.session_id
                        ),
                    ),
                ],
            )
        }
        Some(
            Row::Agent(agent)
            | Row::AgentSub(agent, _)
            | Row::Team(agent, _)
            | Row::TeamSub(agent, _, _)
            | Row::TeamWorker(agent, _)
            | Row::TeamWorkerSub(agent, _),
        ) if !agent.exited && safe_target(&agent.target.pane_id, '%') => {
            let executable = std::env::current_exe()?;
            let source = source_pane().ok_or("sidebar source pane unavailable")?;
            let focus = format!(
                "{} focus --responsive --session {} --window {} --pane {} --source-pane {}",
                shell_quote(&executable.to_string_lossy()),
                shell_quote(&agent.target.session_id),
                agent.target.window_id,
                agent.target.pane_id,
                source,
            );
            if !safe_target(&agent.target.window_id, '@') {
                return Ok(false);
            }
            let pinned = focused.get(&agent.target.window_id);
            let protected = pinned.is_some_and(|item| item.assistant || item.fixed_rank.is_some());
            let menu = agent_menu_flags(&agent.instance_id);
            let mut items = Vec::new();
            let has = |key: &str| menu.iter().any(|action| action == key);
            let popup = |action: &str| {
                format!(
                    "display-popup -EE -w 76 -h 20 {}",
                    shell_quote(&format!(
                        "tmux-agent-workbench agent menu {} {} {} {} {}",
                        action,
                        agent.instance_id,
                        agent.target.pane_id,
                        agent.target.window_id,
                        crate::ui_language::name()
                    ))
                )
            };
            if has("cli") {
                items.push((tr("CLI and account", "CLI 与账号"), "c", popup("cli")));
            }
            items.push((
                tr("Agent terminal", "Agent 终端"),
                "f",
                format!("run-shell {}", shell_quote(&focus)),
            ));
            if !protected && !has("no-pin") {
                let pin = if pinned.is_some() {
                    (
                        tr("Unpin", "取消置顶"),
                        "p",
                        format!(
                            "set-option -w -u -t {} @agent_focus",
                            agent.target.window_id
                        ),
                    )
                } else {
                    (
                        tr("Pin", "置顶"),
                        "p",
                        format!("set-option -w -t {} @agent_focus 1", agent.target.window_id),
                    )
                };
                items.push(pin);
            }
            if has("rename") {
                items.push((tr("Rename Agent", "重命名智能体"), "r", popup("rename")));
            }
            if has("organize") {
                items.push((
                    tr("Edit title and group", "编辑标题与分类"),
                    "e",
                    popup("organize"),
                ));
            }
            if has("progress") {
                items.push((tr("Handoff progress", "交接进度"), "s", popup("progress")));
            } else if has("switch") {
                items.push((
                    tr("Switch coding agent", "切换编程 Agent"),
                    "s",
                    popup("switch"),
                ));
            }
            if has("move") {
                items.push((tr("Move to direction", "移动到方向"), "m", popup("move")));
            }
            items.push(close_menu_item(agent, false)?);
            show_menu(tr("Agent", "智能体"), anchor, false, &items)
        }
        _ => Ok(false),
    }
}

fn show_sidebar_menu() -> Result<bool, Box<dyn std::error::Error>> {
    let sidebar_pane = source_pane().ok_or("sidebar source pane unavailable")?;
    if !safe_target(&sidebar_pane, '%') {
        return Err("invalid sidebar pane id".into());
    }
    let client = current_client()?;
    run_workbench(
        &[
            "status-menu",
            "sidebar",
            "--pane",
            &sidebar_pane,
            "--client",
            &client,
        ],
        true,
    )
}

pub(crate) fn run_workbench(
    args: &[&str],
    clear_popup: bool,
) -> Result<bool, Box<dyn std::error::Error>> {
    let executable = std::env::current_exe()?;
    dispatch_command(&executable, args.iter().map(OsStr::new), clear_popup)
}

fn run_session_picker() -> Result<bool, Box<dyn std::error::Error>> {
    run_public_workbench(&["pick", "project"], true)
}

fn run_public_workbench(
    args: &[&str],
    clear_popup: bool,
) -> Result<bool, Box<dyn std::error::Error>> {
    dispatch_command(
        "tmux-agent-workbench",
        args.iter().map(OsStr::new),
        clear_popup,
    )
}

fn dispatch_command<I, S>(
    program: impl AsRef<OsStr>,
    args: I,
    clear_popup: bool,
) -> Result<bool, Box<dyn std::error::Error>>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let args: Vec<OsString> = args
        .into_iter()
        .map(|arg| arg.as_ref().to_os_string())
        .collect();
    if popup_mode() && clear_popup {
        // tmux permits only one popup/menu per client. Let this process exit so
        // the responsive sidebar popup is gone, then launch the requested UI
        // in the same inherited tmux client context. Positional shell arguments
        // avoid quoting command paths or user-controlled values.
        let client = current_client()?;
        let pane = source_pane().ok_or("sidebar source pane unavailable")?;
        if !safe_target(&pane, '%') {
            return Err("invalid sidebar pane id".into());
        }
        let server = ServerIdentity::discover()?;
        let mut deferred = format!(
            "TMUX_AGENT_WORKBENCH_TMUX_SOCKET={} TMUX_PANE={} WORKBENCH_TARGET_CLIENT={} workbench-popup-action {} {}",
            shell_quote(&server.socket_path.to_string_lossy()),
            shell_quote(&pane),
            shell_quote(&client),
            std::process::id(),
            shell_quote(&program.as_ref().to_string_lossy()),
        );
        for arg in &args {
            deferred.push(' ');
            deferred.push_str(&shell_quote(&arg.to_string_lossy()));
        }
        // tmux owns this background job, so closing the current popup cannot
        // kill the deferred action with the popup's process group.
        crate::command::new("tmux")
            .args(server.tmux_args())
            .args(["run-shell", "-b", &deferred])
            .status()?
            .success()
            .then_some(())
            .ok_or("could not queue popup action")?;
        return Ok(true);
    }
    Command::new(program.as_ref())
        .args(&args)
        .env("WORKBENCH_TARGET_CLIENT", current_client()?)
        .env(
            "WORKBENCH_SOURCE_PANE",
            source_pane().ok_or("sidebar source pane unavailable")?,
        )
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    Ok(false)
}

pub(crate) fn current_client() -> Result<String, Box<dyn std::error::Error>> {
    if let Ok(client) = std::env::var("WORKBENCH_TARGET_CLIENT")
        && !client.is_empty()
    {
        return Ok(client);
    }
    let output = crate::command::new("tmux")
        .args(["display-message", "-p", "#{client_name}"])
        .output()?;
    let client = String::from_utf8(output.stdout)?.trim().to_owned();
    if !output.status.success() || client.is_empty() {
        return Err("could not resolve popup client".into());
    }
    Ok(client)
}

fn new_task_selected(rows: &[Row], selected: usize) -> Result<bool, Box<dyn std::error::Error>> {
    let pane = match rows.get(selected) {
        Some(
            Row::Agent(agent)
            | Row::AgentSub(agent, _)
            | Row::Team(agent, _)
            | Row::TeamSub(agent, _, _)
            | Row::TeamWorker(agent, _)
            | Row::TeamWorkerSub(agent, _),
        )
        | Some(Row::Conversation(agent, _)) => Some(agent.target.pane_id.as_str()),
        Some(Row::Session(session) | Row::SessionSub(session)) => {
            session.last_active_pane_id.as_deref()
        }
        _ => None,
    };
    let Some(pane) = pane.filter(|pane| safe_target(pane, '%')) else {
        return Ok(false);
    };
    dispatch_command(
        "env",
        [
            "-u".to_owned(),
            "WORKBENCH_SESSION".to_owned(),
            "-u".to_owned(),
            "WORKBENCH_FEATURE".to_owned(),
            "-u".to_owned(),
            "WORKBENCH_TASK".to_owned(),
            format!("TMUX_PANE={pane}"),
            format!("WORKBENCH_TARGET_CLIENT={}", current_client()?),
            "tmux-agent-workbench".to_owned(),
            "task".to_owned(),
            "new".to_owned(),
            "--prompt".to_owned(),
        ],
        true,
    )
}

fn show_menu(
    title: &str,
    anchor: Option<(u16, u16)>,
    pointer_bottom_right: bool,
    items: &[(&str, &str, String)],
) -> Result<bool, Box<dyn std::error::Error>> {
    let pane = source_pane().ok_or("sidebar source pane unavailable")?;
    if !safe_target(&pane, '%') {
        return Err("invalid sidebar pane id".into());
    }
    let client = current_client()?;
    let (x, y) = menu_position(anchor, pointer_bottom_right);
    let mut args = vec![
        "-c".to_owned(),
        client.clone(),
        "-T".to_owned(),
        title.to_owned(),
        "-t".to_owned(),
        pane.clone(),
        "-x".to_owned(),
        x,
        "-y".to_owned(),
        y,
    ];
    for (label, key, command) in items {
        args.extend([(*label).to_owned(), (*key).to_owned(), command.clone()]);
    }
    args.push(String::new());
    if popup_mode() {
        let parent = format!(
            "{} sidebar --popup --pane {} --client {}",
            shell_quote(&std::env::current_exe()?.to_string_lossy()),
            shell_quote(&pane),
            shell_quote(&client)
        );
        args.extend([
            crate::menu_footer::back_label().into(),
            "BSpace".into(),
            format!("run-shell -b {}", shell_quote(&parent)),
        ]);
    }
    args.extend(crate::menu_footer::close_item(!popup_mode()));
    let mut command_args = vec!["display-menu".to_owned(), "--".to_owned()];
    command_args.extend(args);
    run_workbench(
        &command_args.iter().map(String::as_str).collect::<Vec<_>>(),
        true,
    )
}

fn menu_position(anchor: Option<(u16, u16)>, pointer_bottom_right: bool) -> (String, String) {
    match anchor {
        Some((column, row)) if pointer_bottom_right => (
            format!("#{{e|+:#{{e|-:#{{e|+:#{{popup_pane_left}},{column}}},#{{popup_width}}}},1}}"),
            format!("#{{e|+:#{{e|-:#{{e|+:#{{popup_pane_top}},{row}}},#{{popup_height}}}},1}}"),
        ),
        // Sidebar panes are full-height. Keep x pinned to the pane's left edge
        // while placing a contextual menu beside the selected viewport row.
        Some((_, row)) => ("P".into(), row.to_string()),
        // Global menus are right-aligned inside the sidebar pane. pane_right
        // is inclusive, hence the final +1 after subtracting popup_width.
        None => (
            "#{e|+:#{e|-:#{popup_pane_right},#{popup_width}},1}".into(),
            "P".into(),
        ),
    }
}

fn safe_target(value: &str, prefix: char) -> bool {
    value
        .strip_prefix(prefix)
        .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|byte| byte.is_ascii_digit()))
}

pub(crate) fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

#[cfg(test)]
mod tests {
    #[test]
    fn acknowledge_attention_tolerates_expired_events_but_preserves_other_errors() {
        use crate::ipc::{Response, read_request, write_response};
        use std::os::unix::net::UnixListener;

        for failure in [
            None,
            Some("attention event not found"),
            Some("permission denied"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let socket = dir.path().join("ack.sock");
            let listener = UnixListener::bind(&socket).unwrap();
            let worker = std::thread::spawn(move || {
                let (stream, _) = listener.accept().unwrap();
                let request = read_request(&stream).unwrap();
                assert_eq!(request.method, "attention.ack");
                assert_eq!(request.params["event_id"], "expired-event");
                let response = match failure {
                    Some(message) => Response::error(request.id, "request_failed", message),
                    None => {
                        Response::success(request.id, serde_json::json!({"acknowledged": true}))
                    }
                };
                write_response(&stream, &response).unwrap();
            });
            let result = super::acknowledge_attention(&socket, "expired-event");
            worker.join().unwrap();
            assert_eq!(result.is_ok(), failure != Some("permission denied"));
        }
        let dir = tempfile::tempdir().unwrap();
        assert!(matches!(
            super::acknowledge_attention(&dir.path().join("missing.sock"), "event"),
            Err(crate::ipc::ClientError::Connect { .. })
        ));
    }

    use super::*;

    #[test]
    fn sidebar_labels_use_the_full_cell_budget_without_ellipsis() {
        assert_eq!(fit_text("中文字符", 5), "中文");
        assert_eq!(fit_text("abcdefgh", 5), "abcde");
        assert_eq!(fit_text("中文字符", 0), "");
        let line = context_line("abcdefgh", 8, false);
        assert_eq!(line.to_string(), "   abcde");
    }

    #[test]
    fn stale_banner_clicks_stay_on_the_rendered_agent() {
        let rows = ["agent A", "A subtitle", "agent B", "B subtitle"];
        let viewport = SidebarViewport::new(10, Some("stale · reconnecting"), 0);
        assert_eq!(viewport.row_at(0, 0, rows.len()), None);
        assert_eq!(
            rows[viewport.row_at(4, 0, rows.len()).unwrap()],
            "A subtitle"
        );
        assert_eq!(rows[viewport.row_at(5, 0, rows.len()).unwrap()], "agent B");
        assert_eq!(viewport.row_at(9, 0, rows.len()), None);
    }

    #[test]
    fn scrolled_viewport_excludes_banner_overflow_and_footer() {
        // Eight lines include the header, a banner, divider and rows;
        // the popup footer follows and must not activate any hidden row.
        let viewport = SidebarViewport::new(8, Some("stale · reconnecting"), 0);
        assert_eq!(viewport.row_height, 5);
        assert_eq!(viewport.row_at(0, 7, 20), None);
        assert_eq!(viewport.row_at(1, 7, 20), None);
        assert_eq!(viewport.row_at(2, 7, 20), None);
        assert_eq!(viewport.row_at(3, 7, 20), Some(7));
        assert_eq!(viewport.row_at(4, 7, 20), Some(8));
        assert_eq!(viewport.row_at(5, 7, 20), Some(9));
        assert_eq!(viewport.row_at(6, 7, 20), Some(10));
        assert_eq!(viewport.row_at(7, 7, 20), Some(11));
        for row in [8, 9] {
            assert_eq!(viewport.row_at(row, 7, 20), None);
        }
    }

    #[test]
    fn banner_uses_space_even_when_rows_previously_fitted() {
        let normal = SidebarViewport::new(8, None, 0);
        assert_eq!(normal.row_at(7, 0, 6), Some(5));
        let stale = SidebarViewport::new(8, Some("stale · reconnecting"), 0);
        assert_eq!(stale.row_height, 5);
        assert_eq!(stale.row_at(7, 0, 6), Some(4));
        let overflow = SidebarViewport::new(6, None, 0);
        assert_eq!(overflow.row_at(2, 0, 10), Some(0));
        assert_eq!(overflow.row_at(5, 0, 10), Some(3));
        assert_eq!(overflow.row_at(6, 0, 10), None);
    }

    #[test]
    fn empty_disconnected_and_tiny_viewports_have_no_agent_targets() {
        for height in [0, 1] {
            let viewport = SidebarViewport::new(height, Some("stale · reconnecting"), 0);
            for row in 0..3 {
                assert_eq!(viewport.row_at(row, 0, 10), None);
            }
        }
        assert_eq!(SidebarViewport::new(10, None, 0).row_at(0, 0, 0), None);
        let disconnected = SidebarViewport::new(10, Some("disconnected"), 0);
        assert_eq!(disconnected.row_at(1, 0, 4), None);
    }

    #[test]
    fn connection_notice_preserves_a_stale_snapshot() {
        assert_eq!(connection_notice(true, false), Some("disconnected"));
        assert_eq!(connection_notice(true, true), Some("stale · reconnecting"));
        assert_eq!(connection_notice(false, true), None);
    }
    use crate::ipc::{Response, read_request, write_response};
    use crate::model::SessionSnapshot;
    use std::os::unix::net::UnixListener;

    fn test_paths(root: &std::path::Path) -> Paths {
        Paths {
            config_dir: root.join("config"),
            state_dir: root.join("state"),
            cache_dir: root.join("cache"),
            runtime_dir: root.join("runtime"),
        }
    }

    fn team_fixture() -> (Snapshot, TeamIndex) {
        let mut snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        let template = snapshot.agents[0].clone();
        let agent = |name: &str, pane: &str, index: u32, state: DisplayState| {
            let mut agent = template.clone();
            agent.instance_id = name.into();
            agent.target.pane_id = pane.into();
            agent.target.window_id = "@9".into();
            agent.target.pane_index = index;
            agent.display_state = state;
            agent.exited = false;
            agent.stale = false;
            agent
        };
        // A child can appear before or after its lead in tmux order.
        snapshot.agents = vec![
            agent("worker-a", "%1", 0, DisplayState::Blocked),
            agent("lead", "%2", 1, DisplayState::Working),
            agent("worker-b", "%3", 2, DisplayState::Done),
            agent("other", "%4", 3, DisplayState::Working),
        ];
        let mut teams = TeamIndex::new();
        for (pane, name) in [("%1", "worker_a"), ("%2", "lead"), ("%3", "worker_b")] {
            teams.insert(
                pane.into(),
                TeamMember {
                    key: "@9:test".into(),
                    window: "@9".into(),
                    name: name.into(),
                    brief: None,
                    assignment: None,
                    pane_missing: false,
                    team_closed: false,
                },
            );
        }
        (snapshot, teams)
    }

    #[test]
    fn subtitle_keeps_task_and_folder_in_both_sort_modes() {
        let (snapshot, _) = team_fixture();
        let mut agent = snapshot.agents[0].clone();
        agent.sidebar_subtitle = Some("#23 · 📁 工作台 · Web".into());
        for sort in [AgentSort::Prioritized, AgentSort::Grouped] {
            let row = Row::AgentSub(agent.clone(), sort);
            assert!(
                render_row(&row, false, 64)
                    .to_string()
                    .contains("#23 ·  工作台 · Web")
            );
            assert!(render_row(&row, false, 22).to_string().contains("#23"));
        }
    }

    #[test]
    fn agent_tools_share_search_and_hit_regions() {
        let (mut snapshot, _) = team_fixture();
        let a = &mut snapshot.agents[0];
        a.thread_name = Some("Project 任务群绑定".into());
        a.sidebar_tags = vec!["工作流".into(), "自动化".into()];
        let mut facets = AgentFacets {
            query: "prOJECT 任务 自动".into(),
            ..Default::default()
        };
        assert!(facets.matches(a));
        facets.selected.insert("其他".into());
        assert!(!facets.matches(a));
        for width in [18, 26, 38, 48, 64] {
            let bar = HeaderLayout::search(width, &facets, SidebarPalette::default());
            assert_eq!(bar.line().width(), width as usize);
            let hits = bar.regions(Rect::new(0, 1, width, 1));
            assert_eq!(
                hits.iter()
                    .map(|(_, action)| action.clone())
                    .collect::<Vec<_>>(),
                vec![Action::Tool('/'), Action::Tool('x')]
            );
            assert_eq!(hits.last().unwrap().0.right(), width);
        }
    }

    #[test]
    fn folder_counts_survive_collapse_and_exclude_hidden_agents() {
        let (mut snapshot, _) = team_fixture();
        for (agent, state) in snapshot.agents.iter_mut().zip(FILTERED_AGENT_STATES) {
            agent.display_state = state;
            agent.stale = false;
            agent.exited = false;
            agent.sidebar_tags = vec!["Release".into(), state_name(state).into()];
        }
        let mut facets = AgentFacets::default();
        let rows = |f: &AgentFacets| {
            sidebar_rows(
                f,
                &snapshot,
                false,
                AgentSort::Grouped,
                &TeamIndex::new(),
                &HashSet::new(),
                SidebarView::Agents,
                AgentStateFilter::default(),
                &FocusWindows::default(),
            )
        };
        FolderEdit::Set("Release".into(), true).apply(&mut facets.folded);
        let folded = rows(&facets);
        let [Row::AgentGroup(folder)] = folded.as_slice() else {
            panic!("expected only the folder")
        };
        assert_eq!(folder.counts, [1; 4]);
        assert_eq!(folder.total, 4);
        assert!(folder.folded);
        for width in 0..60 {
            assert_eq!(
                folder.line(width, true, SidebarPalette::default()).width(),
                width as usize
            );
        }
        let menu = HeaderDropdown::folder(folder, &facets, &snapshot);
        assert!(menu.choices.contains(&AgentChoice::OnlyFolder));
        assert!(menu.choices.contains(&AgentChoice::FolderStatus(3, 1)));
        facets.query = "Release".into();
        assert_eq!(rows(&facets).len(), 9);
        FolderEdit::Set("Release".into(), true).apply(&mut facets.search_folded);
        assert_eq!(rows(&facets).len(), 1);
        facets.query.clear();
        FolderEdit::Only("Release".into(), vec!["Release".into(), "Docs".into()])
            .apply(&mut facets.folded);
        assert!(facets.folded.contains("Docs"));
        facets
            .selected
            .insert(state_name(DisplayState::Blocked).into());
        let filtered = rows(&facets);
        assert!(matches!(&filtered[0],Row::AgentGroup(f) if f.total==1 && f.counts==[1,0,0,0]));
        assert_eq!(selection_key(&filtered[0]), selection_key(&folded[0]));
    }

    #[test]
    fn topic_filters_match_secondary_tags_without_duplicating_peer_rows() {
        let (mut snapshot, _) = team_fixture();
        for (agent, tags) in
            snapshot
                .agents
                .iter_mut()
                .zip([vec!["A", "C"], vec!["B"], vec!["A"], vec!["B", "C"]])
        {
            agent.sidebar_tags = tags.into_iter().map(String::from).collect();
        }
        let rows = |filter: &AgentFacets| {
            sidebar_rows(
                filter,
                &snapshot,
                false,
                AgentSort::Grouped,
                &TeamIndex::new(),
                &HashSet::new(),
                SidebarView::Agents,
                AgentStateFilter::default(),
                &FocusWindows::default(),
            )
        };
        let counts = |filter: &AgentFacets| {
            let r = rows(filter);
            (
                r.iter().filter(|r| matches!(r, Row::AgentGroup(_))).count(),
                r.iter().filter(|r| matches!(r, Row::Agent(_))).count(),
            )
        };
        let mut filter = AgentFacets::default();
        let groups = filter.options(&snapshot, true);
        let tags = filter.options(&snapshot, false);
        assert_eq!(counts(&filter), (2, 4));
        filter.toggle(true, &groups, 1);
        assert_eq!(counts(&filter), (2, 0));
        filter.toggle(true, &groups, 0);
        filter.toggle(false, &tags, 4);
        assert_eq!(counts(&filter), (2, 2));
        filter.toggle(false, &tags, 2);
        assert_eq!(counts(&filter), (2, 3));
        filter.toggle(false, &tags, 1);
        assert_eq!(counts(&filter), (1, 2));
        filter.toggle(false, &tags, 0);
        filter.toggle(true, &groups, 1);
        assert_eq!(counts(&filter), (2, 0));
        filter.toggle(true, &groups, 0);
        assert_eq!(counts(&filter), (2, 4));
    }

    #[test]
    fn direction_expert_status_marker_matches_a_regular_agent() {
        let (snapshot, _) = team_fixture();
        let mut expert = snapshot.agents[1].clone();
        let palette = SidebarPalette::default();
        for state in [
            DisplayState::Idle,
            DisplayState::Working,
            DisplayState::Done,
            DisplayState::Blocked,
            DisplayState::Unknown,
        ] {
            expert.display_state = state;
            for (expanded, chevron) in [(false, "▸"), (true, "▾")] {
                let summary = TeamSummary {
                    key: "direction:$1".into(),
                    expanded,
                    workers: 1,
                    blocked: 0,
                    done: 0,
                };
                expert.target.session_name = "资源机与远端 Agent".into();
                let direction = Row::Team(expert.clone(), summary.clone());
                let ordinary = Row::Agent(expert.clone());
                for selected in [false, true] {
                    for width in [16, 40] {
                        let direction =
                            render_row_with_palette(&direction, selected, width, palette);
                        let ordinary = render_row_with_palette(&ordinary, selected, width, palette);
                        assert_eq!(direction.spans[0], ordinary.spans[3]);
                        assert_eq!(direction.width(), usize::from(width));
                        assert_eq!(direction.spans[2].content, format!(" {chevron}"));
                        let column =
                            (direction.spans[0].width() + direction.spans[1].width() + 1) as u16;
                        assert!(team_arrow_hit(&expert, &summary, column, width));
                        assert!(!team_arrow_hit(&expert, &summary, 1, width));
                    }
                }
            }
        }
        let empty = TeamSummary {
            key: "direction:$1".into(),
            expanded: false,
            workers: 0,
            blocked: 0,
            done: 0,
        };
        let (title, arrow) = direction_title_line(&expert, &empty, false, 40, palette);
        assert!(arrow.is_none());
        assert!(!title.to_string().contains(['▸', '▾']));
    }

    #[test]
    fn direction_worker_colors_only_the_status_dot() {
        let (snapshot, _) = team_fixture();
        let mut worker = snapshot.agents[0].clone();
        let team_display = WorkerDisplay {
            title: "Worker task".into(),
            name: "worker".into(),
            direction: false,
        };
        let direction_display = WorkerDisplay {
            direction: true,
            ..team_display.clone()
        };
        for palette in [SidebarPalette::light(), SidebarPalette::dark()] {
            for state in [
                DisplayState::Working,
                DisplayState::Done,
                DisplayState::Idle,
                DisplayState::Blocked,
                DisplayState::Unknown,
            ] {
                worker.display_state = state;
                let team = Row::TeamWorker(worker.clone(), team_display.clone());
                let direction = Row::TeamWorker(worker.clone(), direction_display.clone());
                for selected in [false, true] {
                    let normal = render_row_with_palette(&team, selected, 16, palette);
                    let colored = render_row_with_palette(&direction, selected, 16, palette);
                    let narrow = render_row_with_palette(&direction, selected, 5, palette);
                    assert_eq!(narrow.to_string(), "   └ ");
                    assert_eq!(colored.to_string(), normal.to_string());
                    assert_eq!(colored.spans[1].content, glyph(state));
                    assert_eq!(
                        colored.spans[1].style,
                        normal.spans[0]
                            .style
                            .fg(state_color_with_palette(state, palette))
                    );
                    assert_eq!(colored.spans[0].style, normal.spans[0].style);
                    assert_eq!(colored.spans[2].style, normal.spans[0].style);
                }
            }
        }
    }

    #[test]
    fn inbox_and_retrospective_are_not_forced_into_agent_pins() {
        let mut snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        let session = snapshot.sessions[0].clone();
        let agent = snapshot.agents[0].clone();
        snapshot.sessions.clear();
        snapshot.agents.clear();
        for (i, name) in [(0, "Ordinary"), (1, "Retrospective"), (2, "Inbox")] {
            let mut session = session.clone();
            session.session_id = format!("${i}");
            session.session_name = name.into();
            snapshot.sessions.push(session.clone());
            let mut agent = agent.clone();
            agent.instance_id = name.into();
            agent.target.session_id = session.session_id.clone();
            agent.target.session_name = session.session_name.clone();
            agent.target.window_id = format!("@{i}");
            agent.target.pane_id = format!("%{i}");
            agent.exited = false;
            agent.stale = false;
            snapshot.agents.push(agent);
        }
        let mut data: SharedSidebarData = serde_json::from_value(serde_json::json!({
            "teams": {}, "focused": {"@0": {"id":"@0","session_id":"$0","session_name":"Ordinary",
                "name":"Ordinary","index":0,"pane":"%0","state":"idle","assistant":false}},
            "sessions": ["$0", "$1"], "live_panes": [], "branches": {}, "selection_targets": {},
        }))
        .unwrap();
        let cards = |data: &SharedSidebarData, view| {
            build_pinned_cards(
                view,
                false,
                AgentSort::Grouped,
                &data.teams,
                &HashSet::new(),
                &data.focused,
                &data.sessions,
                Some(&snapshot),
            )
            .into_iter()
            .map(|card| card.action())
            .collect::<Vec<_>>()
        };
        assert_eq!(
            cards(&data, SidebarView::Agents),
            ["@0"].map(|id| Action::Focus(id.into()))
        );
        assert_eq!(
            cards(&data, SidebarView::Sessions),
            ["$0", "$1"].map(|id| Action::FocusSession(id.into()))
        );
        assert_eq!(data.sessions.len(), 2);
        assert!(!data.focused.contains_key("@2"));
        assert!(!data.focused.contains_key("@1"));
        assert!(data.focused["@0"].fixed_rank.is_none());
        // Manual user pins for Inbox and Retrospective remain supported.
        for (window, session_id, name, pane) in [
            ("@2", "$2", "Inbox", "%2"),
            ("@1", "$1", "Retrospective", "%1"),
        ] {
            data.focused.insert(
                window.into(),
                FocusWindow {
                    id: window.into(),
                    session_id: session_id.into(),
                    session_name: name.into(),
                    name: name.into(),
                    pane: pane.into(),
                    ..data.focused["@0"].clone()
                },
            );
        }
        assert!(data.focused["@2"].fixed_rank.is_none());
        assert!(data.focused["@1"].fixed_rank.is_none());
        assert_eq!(
            cards(&data, SidebarView::Agents),
            ["@2", "@0", "@1"].map(|id| Action::Focus(id.into()))
        );
    }

    #[test]
    fn focus_cards_keep_teams_together_and_show_unobserved_windows() {
        let (snapshot, teams) = team_fixture();
        let agent = &snapshot.agents[1];
        let marked = FocusWindow {
            id: "@9".into(),
            session_id: "$1".into(),
            session_name: "zzz direction".into(),
            name: "team task".into(),
            index: 1,
            pane: "%2".into(),
            state: DisplayState::Working,
            assistant: true,
            fixed_rank: None,
        };
        let shell = FocusWindow {
            id: "@10".into(),
            session_id: "$2".into(),
            session_name: "other direction".into(),
            name: "shell task".into(),
            index: 2,
            pane: "%10".into(),
            state: DisplayState::Idle,
            assistant: false,
            fixed_rank: None,
        };
        let focused = FocusWindows::from([(marked.id.clone(), marked), (shell.id.clone(), shell)]);
        for sort in [AgentSort::Grouped, AgentSort::Prioritized] {
            let rows = build_team_rows(&snapshot, false, sort, &teams, &HashSet::new());
            let cards = build_focus_cards(&rows, &focused);
            assert_eq!(cards.len(), 2);
            assert_eq!(
                cards[0].agent.as_ref().unwrap().instance_id,
                agent.instance_id
            );
            assert_eq!(cards[0].team.as_ref().unwrap().workers, 2);
            crate::ui_language::set_language(Some("en"));
            assert!(
                render_focus_card(&cards[0], false, 50)[0]
                    .to_string()
                    .contains("Personal assistant")
            );
            crate::ui_language::set_language(None);
            assert!(cards[1].agent.is_none());
            let [title, subtitle] = render_focus_card(&cards[1], false, 50);
            assert!(title.to_string().contains("shell task"));
            assert!(subtitle.to_string().contains("other direction"));
        }
    }

    #[test]
    fn focus_actions_stay_at_the_top_when_the_ordinary_list_scrolls() {
        let (snapshot, teams) = team_fixture();
        let agent = snapshot.agents[1].clone();
        let window = FocusWindow {
            id: "@9".into(),
            session_id: "$1".into(),
            session_name: "direction".into(),
            name: "team task".into(),
            index: 1,
            pane: "%2".into(),
            state: DisplayState::Working,
            assistant: false,
            fixed_rank: None,
        };
        let focused = FocusWindows::from([(window.id.clone(), window)]);
        let rows = build_team_rows(
            &snapshot,
            false,
            AgentSort::Grouped,
            &teams,
            &HashSet::new(),
        );
        let cards: Vec<_> = build_focus_cards(&rows, &focused)
            .into_iter()
            .map(PinnedCard::Agent)
            .collect();
        let actions = action_regions(
            Rect::new(0, 0, 36, 16),
            SidebarView::Agents,
            AgentSort::Grouped,
            false,
            [0; 5],
            &cards,
            (cards.len(), cards.len()),
        );
        let viewport = SidebarViewport::new(16, None, cards.len());
        let mut list = NavigationList::<Action>::default();
        list.replace_rows((0..30).map(|i| Some(i.to_string())).collect());
        list.set_viewport(Rect::new(
            0,
            viewport.first_row as u16,
            36,
            viewport.row_height as u16,
        ));
        list.scroll_by(12);
        for row in [1, 2] {
            assert_eq!(
                list.hit(1, row, &actions),
                Some(Hit::Action(Action::Focus("@9".into())))
            );
        }
        assert_eq!(list.hit(1, 0, &actions), Some(Hit::Action(Action::View)));
        assert_eq!(list.hit(35, 0, &actions), Some(Hit::Action(Action::Menu)));
        assert_eq!(selected_window(&[Row::Agent(agent)], 0), Some("@9"));
        for height in 8..160 {
            assert!(2 * pin_capacity(height, None) <= (height - 2) / 3);
        }
        assert_eq!(pin_capacity(5, None), 0);
        assert_eq!(pin_capacity(6, Some("notice")), 0);
        assert_eq!(pin_capacity(12, None), 1);
        assert_eq!(pin_capacity(6, None), 1);
    }

    #[test]
    fn pinned_header_and_sort_use_one_language_and_match_hit_regions() {
        for (language, agents, _sort) in [
            ("en", "Agents", "prioritized"),
            ("zh-CN", "智能体", "按优先级"),
            ("ja-JP", "Agents", "prioritized"),
        ] {
            crate::ui_language::set_language(Some(language));
            let heading =
                render_header(48, SidebarView::Agents, AgentSort::Prioritized, 2, 2, None)
                    .to_string();
            assert!(
                heading.contains(agents) && heading.contains(" 2"),
                "{heading}"
            );
            assert!(heading.contains('') && heading.contains(''), "{heading}");
            assert!(heading.contains("") && !heading.contains("menu"));
            assert!(!heading.contains("prioritized") && !heading.contains("按优先级"));
            for width in [18, 26, 32, 36, 48] {
                let actions = action_regions(
                    Rect::new(0, 0, width, 10),
                    SidebarView::Agents,
                    AgentSort::Prioritized,
                    false,
                    [1, 2, 3, 4, 5],
                    &[],
                    (0, 2),
                );
                let mut list = NavigationList::<Action>::default();
                list.replace_rows(vec![]);
                for expected in [
                    Action::View,
                    Action::Sort,
                    Action::Kanban,
                    Action::Menu,
                    Action::Tool('f'),
                    Action::Tool('/'),
                    Action::Tool('b'),
                    Action::Tool('+'),
                ] {
                    let area = actions
                        .iter()
                        .find(|(_, action)| *action == expected)
                        .map(|(area, _)| area);
                    let area = area.unwrap();
                    assert_eq!(
                        list.hit(area.x + area.width / 2, 0, &actions),
                        Some(Hit::Action(expected))
                    );
                }
                assert_eq!(
                    list.hit(width - 1, 0, &actions),
                    Some(Hit::Action(Action::Menu))
                );
            }
        }
        crate::ui_language::set_language(None);
    }

    #[test]
    fn task_header_fits_the_filter_menu_and_the_inline_counts() {
        let palette = SidebarPalette::default();
        let filters = TaskFilters {
            counts: [1, 2, 3, 4, 5, 6, 7, 0],
            visible: [true, true, true, false, true, true, true, false],
        };
        for width in [26, 54] {
            let header = HeaderLayout::new(
                width,
                SidebarView::Tasks,
                AgentSort::Grouped,
                0,
                0,
                HeaderState {
                    tasks: filters,
                    ..HeaderState::default()
                },
                None,
                palette,
            );
            let actions = header.regions(Rect::new(0, 0, width, 1));
            let board = actions
                .iter()
                .position(|(_, action)| *action == Action::Kanban)
                .unwrap();
            assert_eq!(actions[board - 1].1, Action::Sort);
            assert_eq!(actions[board + 1].1, Action::Menu);
            assert!(header.line().to_string().contains(KANBAN_ICON));
            assert!(
                header
                    .line()
                    .to_string()
                    .contains(task_sort_icon(TaskSort::default()))
            );
            if width == 26 {
                assert_eq!(actions[board - 2].1, Action::TaskFilters);
                assert!(
                    !actions
                        .iter()
                        .any(|(_, action)| matches!(action, Action::FilterTask(_)))
                );
            } else {
                for (index, state) in TASK_STATES.into_iter().enumerate() {
                    let part = header
                        .parts
                        .iter()
                        .find(|part| part.action == Some(Action::FilterTask(index)))
                        .unwrap();
                    assert_eq!(part.text, filters.counts[index].to_string());
                    assert_eq!(part.style.fg, Some(task_state_color(state, palette)));
                    assert_eq!(
                        part.style.add_modifier.contains(Modifier::DIM),
                        !filters.visible[index]
                    );
                }
                assert!(
                    !actions
                        .iter()
                        .any(|(_, action)| *action == Action::TaskFilters)
                );
            }
        }
    }

    #[test]
    fn agent_state_menu_matches_inclusive_web_selection() {
        let snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        let counts = agent_state_counts(Some(&snapshot));
        assert_eq!(counts, [1, 0, 0, 0, 0]);

        let all_rows = view_rows(
            &snapshot,
            false,
            AgentSort::Grouped,
            &TeamIndex::new(),
            &HashSet::new(),
            SidebarView::Agents,
            AgentStateFilter::default(),
        );
        assert!(all_rows.iter().any(|row| {
            row_agent(row).is_some_and(|agent| agent.display_state == DisplayState::Blocked)
        }));

        let mut filter = AgentStateFilter::default();
        filter.toggle(DisplayState::Blocked);
        let filtered_rows = view_rows(
            &snapshot,
            false,
            AgentSort::Grouped,
            &TeamIndex::new(),
            &HashSet::new(),
            SidebarView::Agents,
            filter,
        );
        assert!(!filtered_rows.iter().any(|row| {
            row_agent(row).is_some_and(|agent| agent.display_state == DisplayState::Blocked)
        }));
        filter.toggle(DisplayState::Blocked);
        let restored_rows = view_rows(
            &snapshot,
            false,
            AgentSort::Grouped,
            &TeamIndex::new(),
            &HashSet::new(),
            SidebarView::Agents,
            filter,
        );
        assert!(restored_rows.iter().any(|row| {
            row_agent(row).is_some_and(|agent| agent.display_state == DisplayState::Blocked)
        }));
        filter.select(0);
        assert!(filter.matches(&snapshot.agents[0]));
        assert!(!filter.is_visible(DisplayState::Idle));
        filter.select(4);
        assert!(filter.is_visible(DisplayState::Idle));
        filter.select(0);
        assert!(!filter.matches(&snapshot.agents[0]));
        filter.select(4);
        assert_eq!(filter, AgentStateFilter::default());
        filter.select(5);
        assert!(!filter.matches(&snapshot.agents[0]));
        let mut closed = snapshot.agents[0].clone();
        closed.exited = true;
        assert!(filter.matches(&closed));
    }

    #[test]
    fn hidden_agent_state_keeps_pinned_name_and_restores_list_rows() {
        let mut snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        snapshot.agents[0].thread_name = Some("Pinned Codex task".into());
        let agent = snapshot.agents[0].clone();
        let window = FocusWindow {
            id: agent.target.window_id.clone(),
            session_id: agent.target.session_id.clone(),
            session_name: agent.target.session_name.clone(),
            name: agent.target.window_name.clone(),
            index: agent.target.window_index,
            pane: agent.target.pane_id.clone(),
            state: agent.display_state,
            assistant: false,
            fixed_rank: None,
        };
        let focused = FocusWindows::from([(window.id.clone(), window)]);
        let teams = TeamIndex::new();
        let expanded = HashSet::new();
        let mut filter = AgentStateFilter::default();
        filter.toggle(DisplayState::Blocked);

        let filtered_rows = view_rows(
            &snapshot,
            false,
            AgentSort::Grouped,
            &teams,
            &expanded,
            SidebarView::Agents,
            filter,
        );
        assert!(!filtered_rows.iter().any(|row| {
            row_agent(row).is_some_and(|row_agent| row_agent.instance_id == agent.instance_id)
        }));

        let pinned = build_pinned_cards(
            SidebarView::Agents,
            false,
            AgentSort::Grouped,
            &teams,
            &expanded,
            &focused,
            &FocusSessions::default(),
            Some(&snapshot),
        );
        let [PinnedCard::Agent(card)] = pinned.as_slice() else {
            panic!("expected the focused agent to remain pinned");
        };
        assert_eq!(
            card.agent
                .as_ref()
                .map(|pinned_agent| pinned_agent.instance_id.as_str()),
            Some(agent.instance_id.as_str())
        );
        assert!(
            render_focus_card(card, false, 48)[0]
                .to_string()
                .contains("Pinned Codex task")
        );

        filter.toggle(DisplayState::Blocked);
        let restored_rows = view_rows(
            &snapshot,
            false,
            AgentSort::Grouped,
            &teams,
            &expanded,
            SidebarView::Agents,
            filter,
        );
        assert!(restored_rows.iter().any(|row| {
            row_agent(row).is_some_and(|row_agent| row_agent.instance_id == agent.instance_id)
        }));
    }

    #[test]
    fn agent_controls_share_web_order_without_inline_counts() {
        for width in [18, 26, 36, 48, 64] {
            let layout = HeaderLayout::new(
                width,
                SidebarView::Agents,
                AgentSort::Grouped,
                1,
                1,
                HeaderState::default(),
                None,
                SidebarPalette::default(),
            );
            let line = layout.line().to_string();
            let mut remaining = line.as_str();
            for icon in [FILTER_ICON, "", "", "", KANBAN_ICON, "+", ""] {
                remaining = remaining
                    .split_once(icon)
                    .unwrap_or_else(|| panic!("{width}: {line}"))
                    .1;
            }
            assert_eq!(layout.line().width(), width as usize);
        }
    }

    #[test]
    fn open_notifications_follow_new_frames_and_preserve_the_event() {
        let mut snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        let facets = AgentFacets::default();
        let a = &mut snapshot.agents[0];
        a.attention = Some(crate::model::AttentionEvent {
            id: "one".into(),
            kind: crate::model::AttentionKind::Blocked,
            seen: false,
            since_unix_ms: 1,
            attention_seq: None,
            seen_seq: None,
        });
        let mut second = a.clone();
        let event = second.attention.as_mut().unwrap();
        event.id = "two".into();
        event.since_unix_ms = 2;
        let mut menu = HeaderDropdown::agents('b', &snapshot, &facets);
        snapshot.agents.push(second);
        menu.refresh_notifications(&snapshot, &facets);
        assert!(matches!(&menu.choices[menu.menu.selected],AgentChoice::Notice(id,_) if id=="one"));
        for a in &mut snapshot.agents {
            a.attention.as_mut().unwrap().seen = true;
        }
        menu.refresh_notifications(&snapshot, &facets);
        assert!(matches!(menu.choices[1], AgentChoice::Empty));
    }

    #[test]
    fn notifications_keep_close_and_clear_distinct() {
        for width in [18, 26, 48, 64] {
            let header = notification_header(width, SidebarPalette::default(), false, false);
            let hits = header.regions(Rect::new(0, 1, width, 1));
            assert_eq!(header.line().width(), width as usize);
            assert_eq!(hits.len(), 2);
            assert!(hits[0].0.x > 0);
            assert_eq!(hits[0].1, Action::ClearNotifications);
            assert_eq!(hits[0].0.right(), hits[1].0.x);
            assert_eq!(hits[1].1, Action::Close);
            assert_eq!(hits[1].0.right(), width);
        }
    }

    #[test]
    fn header_hit_regions_stay_inside_narrow_terminal_widths() {
        for width in 0..=3 {
            let actions = action_regions(
                Rect::new(0, 0, width, 1),
                SidebarView::Agents,
                AgentSort::Grouped,
                false,
                [1, 2, 3, 4, 5],
                &[],
                (0, 0),
            );
            assert!(
                actions
                    .iter()
                    .all(|(area, _)| area.width > 0 && area.x + area.width <= width)
            );
        }
    }

    #[test]
    fn saved_assistant_identity_matches_only_one_live_window() {
        let temp = tempfile::tempdir().unwrap();
        let paths = test_paths(temp.path());
        std::fs::create_dir_all(&paths.state_dir).unwrap();
        let path = paths.state_dir.join("personal-assistant.json");
        std::fs::write(
            &path,
            r#"{"schema_version":1,"kind":"codex","thread_id":"test-thread"}"#,
        )
        .unwrap();
        let mut snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        snapshot.agents[0].hook_session_id = Some("test-thread".into());
        assert_eq!(
            assistant_window(&paths, &snapshot).as_deref(),
            Some(snapshot.agents[0].target.window_id.as_str())
        );
        let mut duplicate = snapshot.agents[0].clone();
        duplicate.target.window_id = "@99".into();
        snapshot.agents.push(duplicate);
        assert!(assistant_window(&paths, &snapshot).is_none());
        snapshot.agents[1].exited = true;
        assert!(assistant_window(&paths, &snapshot).is_some());
        std::fs::write(path, "{}").unwrap();
        assert!(assistant_window(&paths, &snapshot).is_none());
    }

    #[test]
    fn stopped_workers_disappear_without_hiding_done_or_independent_agents() {
        let (mut snapshot, mut teams) = team_fixture();
        snapshot.agents[0].exited = true;
        snapshot.agents[3].exited = true;
        let rows = build_team_rows(
            &snapshot,
            false,
            AgentSort::Grouped,
            &teams,
            &HashSet::from(["@9:test".into()]),
        );
        assert!(!rows.iter().any(|row| matches!(row, Row::Agent(a) | Row::TeamWorker(a, _) if a.instance_id == "worker-a")));
        assert!(
            rows.iter()
                .any(|row| matches!(row, Row::TeamWorker(a, _) if a.instance_id == "worker-b"))
        );
        assert!(
            rows.iter()
                .any(|row| matches!(row, Row::Agent(a) if a.instance_id == "other"))
        );

        // The pane can disappear before the next agent snapshot marks exit.
        snapshot.agents[0].exited = false;
        teams.get_mut("%1").unwrap().pane_missing = true;
        let rows = build_team_rows(
            &snapshot,
            false,
            AgentSort::Grouped,
            &teams,
            &HashSet::new(),
        );
        let summary = rows
            .iter()
            .find_map(|row| match row {
                Row::Team(_, summary) => Some(summary),
                _ => None,
            })
            .unwrap();
        assert_eq!(summary.workers, 1);
        assert!(!rows.iter().any(|row| matches!(row, Row::Agent(a) | Row::TeamWorker(a, _) if a.instance_id == "worker-a")));
    }

    #[test]
    fn verified_lead_remains_a_team_with_no_live_workers() {
        let (mut snapshot, mut teams) = team_fixture();
        snapshot
            .agents
            .retain(|agent| !agent.instance_id.starts_with("worker-"));
        teams.retain(|_, member| member.name == "lead");
        for sort in [AgentSort::Grouped, AgentSort::Prioritized] {
            let rows = build_team_rows(&snapshot, false, sort, &teams, &HashSet::new());
            let summary = rows
                .iter()
                .find_map(|row| match row {
                    Row::Team(agent, summary) if agent.instance_id == "lead" => Some(summary),
                    _ => None,
                })
                .unwrap();
            assert_eq!(summary.workers, 0);
            assert!(!rows.iter().any(|row| matches!(row, Row::TeamWorker(..))));
        }
    }

    #[test]
    fn closed_team_workers_stay_hidden_after_lead_exits() {
        let (mut snapshot, mut teams) = team_fixture();
        snapshot.agents[1].exited = true;
        snapshot.agents[0].exited = true;
        teams.get_mut("%1").unwrap().pane_missing = true;
        teams.get_mut("%3").unwrap().team_closed = true;
        // A live agent in another window must not be claimed by a stale team.
        snapshot.agents[3].target.pane_id = "%5".into();
        let mut unrelated = teams["%1"].clone();
        unrelated.window = "@old".into();
        teams.insert("%5".into(), unrelated);
        for sort in [AgentSort::Grouped, AgentSort::Prioritized] {
            let rows = build_team_rows(&snapshot, false, sort, &teams, &HashSet::new());
            assert!(!rows.iter().any(|row| matches!(row, Row::Agent(a) | Row::TeamWorker(a, _) if a.instance_id.starts_with("worker-"))));
            assert!(
                rows.iter()
                    .any(|row| matches!(row, Row::Agent(a) if a.instance_id == "other"))
            );
        }
    }

    #[test]
    fn team_collapses_by_default_and_expands_once_in_tmux_order() {
        let (snapshot, teams) = team_fixture();
        for sort in [AgentSort::Grouped, AgentSort::Prioritized] {
            let rows = build_team_rows(&snapshot, false, sort, &teams, &HashSet::new());
            assert_eq!(
                rows.iter().filter(|r| matches!(r, Row::Team(..))).count(),
                1
            );
            assert!(!rows.iter().any(|r| matches!(r, Row::TeamWorker(..))));
            assert_eq!(
                rows.iter().filter(|r| matches!(r, Row::Agent(..))).count(),
                1
            );
            let summary = rows
                .iter()
                .find_map(|r| match r {
                    Row::Team(_, s) => Some(s),
                    _ => None,
                })
                .unwrap();
            assert_eq!((summary.workers, summary.blocked, summary.done), (2, 1, 1));
            let subtitle = rows.iter().find(|r| matches!(r, Row::TeamSub(..))).unwrap();
            let line = render_row(subtitle, false, 24);
            let text: String = line.spans.iter().map(|s| s.content.as_ref()).collect();
            assert!(!text.contains('!') && !text.contains('✓'), "{text}");
            let expanded = HashSet::from(["@9:test".into()]);
            let rows = build_team_rows(&snapshot, false, sort, &teams, &expanded);
            let lead = rows
                .iter()
                .position(|r| matches!(r, Row::Team(..)))
                .unwrap();
            let members: Vec<_> = rows
                .iter()
                .filter_map(|r| match r {
                    Row::TeamWorker(a, display) => {
                        Some((a.instance_id.as_str(), display.name.as_str()))
                    }
                    _ => None,
                })
                .collect();
            assert_eq!(
                members,
                [("worker-a", "worker_a"), ("worker-b", "worker_b")]
            );
            assert!(matches!(&rows[lead+2], Row::TeamWorker(a, _) if a.instance_id == "worker-a"));
            assert!(matches!(&rows[lead+4], Row::TeamWorker(a, _) if a.instance_id == "worker-b"));
            if sort == AgentSort::Prioritized {
                assert!(
                    lead < rows
                        .iter()
                        .position(|r| matches!(r, Row::Agent(..)))
                        .unwrap()
                );
            }
            assert_eq!(
                selection_key(&rows[lead + 2]).as_deref(),
                Some("agent:worker-a")
            );
        }
        assert_eq!(key_event_direction(KeyCode::Char(' '), false), Some(true));
        assert_eq!(key_event_direction(KeyCode::Left, true), Some(false));
        assert_eq!(key_event_direction(KeyCode::Right, false), Some(true));
        assert_eq!(key_event_direction(KeyCode::Char('h'), true), Some(false));
        assert_eq!(key_event_direction(KeyCode::Char('l'), false), Some(true));
    }

    #[test]
    fn team_subtitles_keep_neutral_worker_counts() {
        let (mut snapshot, teams) = team_fixture();
        for lead_state in [
            DisplayState::Blocked,
            DisplayState::Done,
            DisplayState::Working,
            DisplayState::Idle,
            DisplayState::Unknown,
        ] {
            snapshot.agents[1].display_state = lead_state;
            for worker_states in [
                [DisplayState::Working, DisplayState::Working],
                [DisplayState::Done, DisplayState::Working],
                [DisplayState::Blocked, DisplayState::Done],
            ] {
                snapshot.agents[0].display_state = worker_states[0];
                snapshot.agents[2].display_state = worker_states[1];
                for sort in [AgentSort::Grouped, AgentSort::Prioritized] {
                    let rows = build_team_rows(&snapshot, false, sort, &teams, &HashSet::new());
                    let subtitle = rows
                        .iter()
                        .find(|row| matches!(row, Row::TeamSub(..)))
                        .unwrap();
                    let line = render_row(subtitle, false, 80);
                    assert_eq!(
                        line.spans[2].style.fg,
                        Some(SidebarPalette::default().foreground)
                    );
                    let text: String = line
                        .spans
                        .iter()
                        .map(|span| span.content.as_ref())
                        .collect();
                    assert!(!text.contains('!') && !text.contains('✓'));
                }
            }
        }
    }

    #[test]
    fn team_subtitle_shows_cli_and_worker_counts() {
        let (mut snapshot, teams) = team_fixture();
        for kind in [
            crate::model::AgentKind::Codex,
            crate::model::AgentKind::Claude,
            crate::model::AgentKind::Trae,
            crate::model::AgentKind::Opencode,
        ] {
            snapshot.agents[1].kind = kind;
            for sort in [AgentSort::Grouped, AgentSort::Prioritized] {
                let rows = build_team_rows(&snapshot, false, sort, &teams, &HashSet::new());
                let subtitle = rows
                    .iter()
                    .find(|row| matches!(row, Row::TeamSub(..)))
                    .unwrap();
                let line = render_row(subtitle, false, 36);
                let text: String = line
                    .spans
                    .iter()
                    .map(|span| span.content.as_ref())
                    .collect();
                let title = rows
                    .iter()
                    .find(|row| matches!(row, Row::Team(..)))
                    .unwrap();
                assert!(
                    render_row(title, false, 36).spans[0]
                        .content
                        .trim()
                        .is_empty()
                );
                assert!(text.ends_with(cli_name(kind)));
                assert!(!text.contains('!') && !text.contains('✓'), "{text}");
            }
        }
    }

    #[test]
    fn worker_titles_follow_received_explicit_assignments_then_thread_and_brief() {
        let (snapshot, mut teams) = team_fixture();
        let mut agent = snapshot.agents[0].clone();
        agent.thread_name = Some("核对 CCM worker 状态并建议命名".into());
        let member = teams.get_mut("%1").unwrap();
        member.brief = Some("目标：核对注册信息；禁止修改资源".into());
        let state = serde_json::json!({"messages": [
            {"id": 1, "from": "lead", "to": "worker_a", "type": "send", "text": "新任务：检查 Remote 发布情况。报告结论。"},
            {"id": 2, "from": "lead", "to": "worker_a", "type": "send", "text": "谢谢，请继续核查。"},
            {"id": 3, "from": "lead", "to": "worker_a", "type": "send", "text": "新任务：待接收的任务。"},
            {"id": 4, "from": "worker_b", "to": "worker_a", "type": "send", "text": "新任务：其他成员的消息。"}
        ]});
        member.assignment = received_assignment(&state, "worker_a", 2);
        assert_eq!(worker_display(&agent, member).title, "检查 Remote 发布情况");
        member.assignment = received_assignment(&state, "worker_a", 0);
        assert_eq!(
            worker_display(&agent, member).title,
            "核对 CCM worker 状态并建议命名"
        );
        agent.thread_name = None;
        assert_eq!(worker_display(&agent, member).title, "核对注册信息");
        member.brief = None;
        assert_eq!(worker_display(&agent, member).title, "worker_a");
        assert_eq!(
            task_title("目标：安全\u{1b}标题；其他内容").as_deref(),
            Some("安全标题")
        );
    }

    #[test]
    fn uncertain_or_stale_team_members_remain_independent() {
        let (mut snapshot, mut teams) = team_fixture();
        teams.remove("%2");
        let rows = build_team_rows(
            &snapshot,
            false,
            AgentSort::Grouped,
            &teams,
            &HashSet::new(),
        );
        assert_eq!(
            rows.iter().filter(|r| matches!(r, Row::Agent(..))).count(),
            4
        );
        let (fresh_snapshot, fresh_teams) = team_fixture();
        snapshot = fresh_snapshot;
        teams = fresh_teams;
        snapshot.agents[0].target.window_id = "@other".into();
        snapshot.agents[2].stale = true;
        let rows = build_team_rows(
            &snapshot,
            false,
            AgentSort::Grouped,
            &teams,
            &HashSet::new(),
        );
        let summary = rows
            .iter()
            .find_map(|r| match r {
                Row::Team(_, summary) => Some(summary),
                _ => None,
            })
            .unwrap();
        assert_eq!(summary.workers, 0);
        assert!(!rows.iter().any(|r| matches!(r, Row::TeamWorker(..))));
        assert_eq!(
            rows.iter().filter(|r| matches!(r, Row::Agent(..))).count(),
            3
        );
    }

    #[test]
    fn agent_sort_state_is_shared_between_sidebar_instances() {
        let temp = tempfile::tempdir().unwrap();
        let first = test_paths(temp.path());
        let second = test_paths(temp.path());

        persist_agent_sort(&first, AgentSort::Prioritized).unwrap();
        assert_eq!(persisted_agent_sort(&second), Some(AgentSort::Prioritized));

        persist_agent_sort(&second, AgentSort::Grouped).unwrap();
        assert_eq!(persisted_agent_sort(&first), Some(AgentSort::Grouped));
    }

    #[test]
    fn sessions_without_agents_remain_navigable() {
        let snapshot = Snapshot {
            schema_version: crate::SNAPSHOT_SCHEMA_VERSION,
            server: "s".into(),
            generation: 1,
            observed_at_unix_ms: 1,
            sessions: vec![SessionSnapshot {
                session_id: "$1".into(),
                session_name: "shell".into(),
                rollup_state: DisplayState::Unknown,
                agent_count: 0,
                attention_count: 0,
                current_path: None,
                active: false,
                last_active_window_id: None,
                last_active_pane_id: None,
            }],
            agents: vec![],
            clients: vec![],
        };
        assert!(
            build_rows(&snapshot, false, AgentSort::Grouped)
                .iter()
                .any(|row| matches!(row, Row::Session(session) if session.session_id == "$1"))
        );
    }

    #[test]
    fn agents_precede_sessions_with_one_blank_separator() {
        let snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        let rows = build_rows(&snapshot, false, AgentSort::Grouped);
        let sessions = rows
            .iter()
            .position(|row| matches!(row, Row::Section("sessions")))
            .unwrap();
        assert!(matches!(rows.first(), Some(Row::AgentGroup(_))));
        assert!(matches!(rows.get(sessions - 1), Some(Row::Spacer)));
        assert!(!matches!(rows.get(sessions - 2), Some(Row::Spacer)));
    }

    #[test]
    fn top_actions_span_left_and_right_without_help() {
        let list = NavigationList::<Action>::default();
        let actions = action_regions(
            Rect::new(0, 0, 40, 20),
            SidebarView::Agents,
            AgentSort::Grouped,
            true,
            [0; 5],
            &[],
            (0, 0),
        );
        assert_eq!(list.hit(0, 0, &actions), Some(Hit::Action(Action::View)));
        assert_eq!(list.hit(20, 1, &actions), None);
        assert_eq!(list.hit(39, 0, &actions), Some(Hit::Action(Action::Menu)));
        assert_eq!(list.hit(33, 19, &actions), Some(Hit::Action(Action::Close)));
    }

    #[test]
    fn sessions_match_tmux_name_order() {
        let session = |id: &str, name: &str, attention_count| SessionSnapshot {
            session_id: id.into(),
            session_name: name.into(),
            rollup_state: DisplayState::Unknown,
            agent_count: 1,
            attention_count,
            current_path: None,
            active: false,
            last_active_window_id: None,
            last_active_pane_id: None,
        };
        let snapshot = Snapshot {
            schema_version: crate::SNAPSHOT_SCHEMA_VERSION,
            server: "s".into(),
            generation: 1,
            observed_at_unix_ms: 1,
            sessions: vec![
                session("$2", "zeta", 0),
                session("$3", "alpha", 1),
                session("$10", "gamma", 0),
                session("$11", "beta", 2),
            ],
            agents: vec![],
            clients: vec![],
        };
        let sessions: Vec<_> = build_rows(&snapshot, false, AgentSort::Grouped)
            .into_iter()
            .filter_map(|row| match row {
                Row::Session(session) => Some(session.session_id),
                Row::Section(_)
                | Row::AgentGroup(_)
                | Row::SessionSub(_)
                | Row::Agent(_)
                | Row::AgentSub(_, _)
                | Row::Team(_, _)
                | Row::TeamSub(_, _, _)
                | Row::TeamWorker(_, _)
                | Row::TeamWorkerSub(_, _)
                | Row::Detail(_, _)
                | Row::Conversation(_, _)
                | Row::Spacer
                | Row::Task(_) => None,
            })
            .collect();
        assert_eq!(sessions, ["$3", "$11", "$10", "$2"]);
    }

    #[test]
    fn agents_use_stable_tmux_location_order() {
        let mut snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        let template = snapshot.agents[0].clone();
        let agent = |instance: &str, session: &str, window, pane| {
            let mut agent = template.clone();
            agent.instance_id = instance.into();
            agent.target.session_id = session.into();
            agent.target.window_index = window;
            agent.target.pane_index = pane;
            agent
        };
        snapshot.agents = vec![
            agent("late", "$11", 1, 0),
            agent("pane", "$2", 1, 3),
            agent("first", "$2", 1, 1),
        ];
        snapshot.agents[0].target.session_name = "zeta".into();
        snapshot.agents[1].target.session_name = "alpha".into();
        snapshot.agents[2].target.session_name = "alpha".into();

        let rows = build_rows(&snapshot, false, AgentSort::Grouped);
        let groups: Vec<_> = rows
            .iter()
            .filter_map(|row| match row {
                Row::AgentGroup(folder) => Some(folder.name.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(groups, ["alpha", "zeta"]);
        let agents: Vec<_> = rows
            .iter()
            .filter_map(|row| match row {
                Row::Agent(agent) => Some(agent.instance_id.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(agents, ["first", "pane", "late"]);
        for row in &rows {
            if let Row::AgentSub(agent, _) = row {
                let line = render_row(row, false, 40);
                let text: String = line
                    .spans
                    .iter()
                    .map(|span| span.content.as_ref())
                    .collect();
                assert!(!text.contains(&agent.target.session_name));
                assert_eq!(
                    selection_key(row),
                    Some(format!("agent:{}", agent.instance_id))
                );
            } else if let Row::AgentGroup(folder) = row {
                assert_eq!(selection_key(row), Some(format!("folder:{}", folder.name)));
            }
        }
    }

    #[test]
    fn prioritized_agents_follow_herdr_attention_order() {
        let mut snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        let template = snapshot.agents[0].clone();
        let agent = |instance: &str, state| {
            let mut agent = template.clone();
            agent.instance_id = instance.into();
            agent.display_state = state;
            agent
        };
        snapshot.agents = vec![
            agent("idle", DisplayState::Idle),
            agent("background", DisplayState::Background),
            agent("working", DisplayState::Working),
            agent("done", DisplayState::Done),
            agent("blocked", DisplayState::Blocked),
            agent("unknown", DisplayState::Unknown),
        ];
        let rows = build_rows(&snapshot, false, AgentSort::Prioritized);
        assert!(!rows.iter().any(|row| matches!(row, Row::AgentGroup(_))));
        let agents: Vec<_> = rows
            .into_iter()
            .filter_map(|row| match row {
                Row::Agent(agent) => Some(agent.instance_id),
                _ => None,
            })
            .collect();
        assert_eq!(
            agents,
            [
                "blocked",
                "done",
                "working",
                "background",
                "idle",
                "unknown"
            ]
        );
    }

    #[test]
    fn session_and_agent_cards_have_two_clickable_rows() {
        let snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        let rows = build_rows(&snapshot, false, AgentSort::Grouped);
        assert!(rows.windows(2).any(|pair| matches!(
            pair,
            [Row::Session(first), Row::SessionSub(second)] if first.session_id == second.session_id
        )));
        assert!(rows.windows(2).any(|pair| matches!(
            pair,
            [Row::Agent(first), Row::AgentSub(second, _)] if first.instance_id == second.instance_id
        )));
    }

    #[test]
    fn session_context_omits_repeated_cwd_name() {
        let snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        let mut session = snapshot.sessions[0].clone();
        session.session_name = "word-formula".into();
        session.current_path = Some("/tmp/word-formula".into());
        session.agent_count = 1;
        assert_eq!(session_context(&session, None), "1 agent");

        session.current_path = Some("/tmp/dotfiles".into());
        assert_eq!(session_context(&session, None), "dotfiles · 1 agent");
        assert_eq!(
            session_context(&session, Some("topic")),
            "dotfiles · topic · 1 agent"
        );
    }

    #[test]
    fn session_branch_reads_git_head_and_worktrees_without_a_process() {
        let root = tempfile::tempdir().unwrap();
        let repo = root.path().join("repo");
        let git = repo.join(".git");
        let nested = repo.join("src/deep");
        let worktree = root.path().join("worktree");
        let bare = root.path().join("bare");
        let alias = root.path().join("alias");
        std::fs::create_dir_all(&git).unwrap();
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::create_dir_all(&worktree).unwrap();
        std::os::unix::fs::symlink(repo.join("src"), &alias).unwrap();
        std::fs::create_dir_all(bare.join("objects")).unwrap();
        std::fs::create_dir_all(bare.join("refs")).unwrap();
        std::fs::write(bare.join("HEAD"), "ref: refs/heads/bare-branch\n").unwrap();
        std::fs::write(git.join("HEAD"), "ref: refs/heads/feature/one\n").unwrap();
        std::fs::write(worktree.join(".git"), "gitdir: ../repo/.git\n").unwrap();
        assert_eq!(
            git_branch_from(&nested, None).as_deref(),
            Some("feature/one")
        );
        assert_eq!(
            git_branch_from(&alias.join("deep"), None).as_deref(),
            Some("feature/one")
        );
        assert_eq!(
            git_branch_from(&worktree, None).as_deref(),
            Some("feature/one")
        );
        assert_eq!(git_branch_from(&bare, None).as_deref(), Some("bare-branch"));

        std::fs::write(git.join("HEAD"), "ref: refs/heads/other\n").unwrap();
        assert_eq!(git_branch_from(&worktree, None).as_deref(), Some("other"));
        std::fs::write(
            git.join("HEAD"),
            "0000000000000000000000000000000000000000\n",
        )
        .unwrap();
        assert_eq!(git_branch_from(&nested, None), None);
        assert_eq!(git_branch_from(&worktree, Some(git.as_os_str())), None);
    }

    #[test]
    fn selected_card_uses_adaptive_background_across_both_rows() {
        let snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        let agent = snapshot.agents[0].clone();
        let palette = SidebarPalette::default();
        for row in [
            Row::Agent(agent.clone()),
            Row::AgentSub(agent, AgentSort::Grouped),
        ] {
            let line = render_row(&row, true, 40);
            assert!(
                line.spans
                    .iter()
                    .all(|span| span.style.bg == Some(palette.selection))
            );
        }
        let session = snapshot.sessions[0].clone();
        let line = render_row(&Row::SessionSub(session), true, 40);
        assert!(line.spans.iter().all(|span| {
            span.style.bg == Some(palette.selection) && span.style.fg == Some(palette.foreground)
        }));
    }

    #[test]
    fn agent_card_shows_thread_name_with_progress_session_and_status_below() {
        let snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        let mut agent = snapshot.agents[0].clone();
        agent.target.session_name = "Word".into();
        agent.target.window_name = "Formula".into();
        agent.thread_name = Some("Readable thread".into());
        agent.task_progress = Some(crate::model::TaskProgress {
            completed: 2,
            total: 5,
        });
        let first = render_row(&Row::Agent(agent.clone()), false, 40);
        let second = render_row(
            &Row::AgentSub(agent.clone(), AgentSort::Prioritized),
            false,
            40,
        );
        let text = |line: Line<'_>| {
            line.spans
                .iter()
                .map(|span| span.content.as_ref())
                .collect::<String>()
        };
        let first = text(first);
        let second = text(second);
        assert!(first.contains("Readable thread"));
        assert!(!first.contains(&agent.target.window_name));
        assert!(second.contains(&agent.target.session_name));
        assert!(second.contains("2/5"));
        assert!(!first.contains(agent_kind_name(agent.kind)));
        assert!(second.ends_with(cli_name(agent.kind)));
        assert!(!second.contains(state_name(agent.display_state)));
    }

    #[test]
    fn unnamed_agent_cards_fall_back_to_the_tmux_session_name() {
        let snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        let mut agent = snapshot.agents[0].clone();
        agent.target.session_name = "Terminal tools".into();
        agent.label = "Codex".into();
        for hook_session_id in [None, Some("thread-id".to_owned())] {
            agent.hook_session_id = hook_session_id;
            for window in ["", " ", "codex", "Claude", "agent", "zsh", "shell"] {
                agent.target.window_name = window.into();
                let first = render_row(&Row::Agent(agent.clone()), false, 40);
                let text = first
                    .spans
                    .iter()
                    .map(|span| span.content.as_ref())
                    .collect::<String>();
                assert!(
                    text.contains(&agent.target.session_name),
                    "{window:?}: {text:?}"
                );
                assert!(!text.contains("Blank session"));
            }
        }

        agent.target.window_name = "Custom window".into();
        assert_eq!(agent_topic(&agent), "Custom window");
        agent.label = "Legacy thread".into();
        assert_eq!(agent_topic(&agent), "Legacy thread");
        agent.thread_name = Some("Named thread".into());
        assert_eq!(agent_topic(&agent), "Named thread");
    }

    #[test]
    fn long_chinese_topics_and_session_names_fit_narrow_agent_cards() {
        let snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        let mut agent = snapshot.agents[0].clone();
        agent.target.session_name = "文档体验优化方向".into();
        agent.target.window_name = "修复公式插入时的布局问题".into();
        let palette = SidebarPalette::default();
        for width in [1, 12, 26, 36, 80] {
            for row in [
                Row::Agent(agent.clone()),
                Row::AgentSub(agent.clone(), AgentSort::Grouped),
            ] {
                for selected in [false, true] {
                    let line = render_row(&row, selected, width);
                    assert_eq!(line.width(), usize::from(width));
                    let marked = mark_foreground(line, palette);
                    assert_eq!(marked.width(), usize::from(width));
                    assert_eq!(marked.spans[0].content, "▏");
                    assert_eq!(marked.spans[0].style.fg, Some(palette.accent));
                    if selected {
                        assert_eq!(marked.spans[0].style.bg, Some(palette.selection));
                    }
                }
            }
        }
        agent.target.window_name.clear();
        assert_eq!(agent_topic(&agent), "文档体验优化方向");
    }

    #[test]
    fn card_titles_and_subtitles_do_not_repeat_the_status_color() {
        let snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        let title_color = SidebarPalette::default().foreground;

        let mut session = snapshot.sessions[0].clone();
        for agent_count in [0, 2] {
            session.agent_count = agent_count;
            let line = render_row(&Row::Session(session.clone()), false, 40);
            assert_eq!(
                line.spans[0].style.fg,
                Some(state_color(session.rollup_state))
            );
            assert_eq!(line.spans[1].style.fg, Some(title_color));
        }

        let agent = snapshot.agents[0].clone();
        let title = render_row(&Row::Agent(agent.clone()), false, 40);
        assert_eq!(
            title.spans[3].style.fg,
            Some(state_color(agent.display_state))
        );
        assert_eq!(title.spans[1].style.fg, Some(title_color));

        let subtitle = render_row(&Row::AgentSub(agent.clone(), AgentSort::Grouped), false, 40);
        assert_eq!(
            subtitle.spans[2].style.fg,
            Some(SidebarPalette::default().foreground)
        );

        for row in [Row::Session(session), Row::Agent(agent)] {
            let selected = render_row(&row, true, 40);
            assert!(
                !selected.spans[0]
                    .style
                    .add_modifier
                    .contains(Modifier::BOLD)
            );
            assert!(
                selected.spans[1]
                    .style
                    .add_modifier
                    .contains(Modifier::BOLD)
            );
        }
    }

    #[test]
    fn structural_labels_and_secondary_actions_use_theme_muted_without_dim() {
        let section = render_row(&Row::Section("sessions"), false, 40);
        for line in [section] {
            for span in line
                .spans
                .iter()
                .filter(|span| !span.content.trim().is_empty())
            {
                assert_eq!(span.style.fg, Some(SidebarPalette::default().muted));
                assert!(!span.style.add_modifier.contains(Modifier::DIM));
            }
        }
    }

    #[test]
    fn duplicate_agent_key_stays_in_its_nearest_section() {
        let snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        let agent = snapshot.agents[0].clone();
        let rows = vec![
            Row::Agent(agent.clone()),
            Row::Spacer,
            Row::Agent(agent.clone()),
        ];
        let key = selection_key(&Row::Agent(agent)).unwrap();
        let mut list = NavigationList::<()>::default();
        list.replace_rows(rows.iter().map(selection_key).collect());
        list.select(2);
        list.replace_rows(rows.iter().map(selection_key).collect());
        assert_eq!(selection_key(&rows[list.selected]), Some(key));
        assert_eq!(list.selected, 2);
    }

    #[test]
    fn refresh_uses_only_the_snapshot_socket_contract() {
        let temp = tempfile::tempdir().unwrap();
        let socket = temp.path().join("daemon.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let request = read_request(&stream).unwrap();
            assert_eq!(request.method, "snapshot.get");
            let snapshot = Snapshot::empty("fixture", 1);
            write_response(
                &stream,
                &Response::success(request.id, serde_json::to_value(snapshot).unwrap()),
            )
            .unwrap();
        });
        let snapshot = fetch_snapshot(&socket).unwrap();
        assert_eq!(snapshot.server, "fixture");
        server.join().unwrap();
    }

    #[test]
    fn initial_sidebar_frame_does_not_wait_for_a_slow_daemon() {
        let temp = tempfile::tempdir().unwrap();
        let socket = temp.path().join("daemon.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let request = read_request(&stream).unwrap();
            std::thread::sleep(Duration::from_millis(900));
            let snapshot = Snapshot::empty("fixture", 1);
            let _ = write_response(
                &stream,
                &Response::success(request.id, serde_json::to_value(snapshot).unwrap()),
            );
        });
        let started = Instant::now();
        let initial = fetch_snapshot_with_surface(&socket, false);
        assert!(
            initial.is_err(),
            "the initial frame waited for a slow daemon"
        );
        assert!(started.elapsed() < Duration::from_millis(1_200));
        server.join().unwrap();
    }

    #[test]
    fn sidebar_retries_missing_shared_data_and_stops_after_recovery() {
        let temp = tempfile::tempdir().unwrap();
        let socket = temp.path().join("daemon.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let server = std::thread::spawn(move || {
            for (refresh, with_sidebar) in
                [(true, false), (true, true), (false, true), (true, true)]
            {
                let (stream, _) = listener.accept().unwrap();
                let request = read_request(&stream).unwrap();
                assert_eq!(request.params["refresh_surface"], refresh);
                let mut snapshot = serde_json::to_value(Snapshot::empty("fixture", 1)).unwrap();
                if with_sidebar {
                    snapshot["_workbench_surface"] = serde_json::json!({
                        "rows": "", "titles": "", "visibility": {}, "palette": "",
                        "appearance": "", "mode": "", "accent": "",
                        "sidebar": SharedSidebarData::default(),
                    });
                }
                write_response(&stream, &Response::success(request.id, snapshot)).unwrap();
            }
        });
        let mut refresh_surface = false;
        assert!(
            fetch_sidebar_frame(
                &temp.path().join("missing.sock"),
                false,
                &mut refresh_surface
            )
            .is_err()
        );
        assert!(refresh_surface);
        for interactive in [false, false, false, true] {
            fetch_sidebar_frame(&socket, interactive, &mut refresh_surface).unwrap();
        }
        assert!(!refresh_surface);
        server.join().unwrap();
    }

    #[test]
    fn interactive_refresh_does_not_wait_for_a_slow_background_reply() {
        let temp = tempfile::tempdir().unwrap();
        let socket = temp.path().join("daemon.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        let (first_tx, first_rx) = std::sync::mpsc::channel();
        let (second_tx, second_rx) = std::sync::mpsc::channel();
        let server = std::thread::spawn(move || {
            let (first, _) = listener.accept().unwrap();
            let first_request = read_request(&first).unwrap();
            first_tx.send(()).unwrap();
            let slow = std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(1_200));
                let snapshot = Snapshot::empty("fixture", 1);
                let _ = write_response(
                    &first,
                    &Response::success(first_request.id, serde_json::to_value(snapshot).unwrap()),
                );
            });
            let (second, _) = listener.accept().unwrap();
            let second_request = read_request(&second).unwrap();
            second_tx.send(()).unwrap();
            let snapshot = Snapshot::empty("fixture", 2);
            write_response(
                &second,
                &Response::success(second_request.id, serde_json::to_value(snapshot).unwrap()),
            )
            .unwrap();
            slow.join().unwrap();
        });
        let (refresh_tx, refresh_rx) = std::sync::mpsc::sync_channel(1);
        let worker = std::thread::spawn(move || {
            let mut refresh_surface = true;
            for interactive in refresh_rx {
                let _ = fetch_sidebar_frame(&socket, interactive, &mut refresh_surface);
            }
        });
        refresh_tx.send(false).unwrap();
        first_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        refresh_tx.send(true).unwrap();
        let delivered = second_rx.recv_timeout(Duration::from_millis(900)).is_ok();
        drop(refresh_tx);
        worker.join().unwrap();
        server.join().unwrap();
        assert!(
            delivered,
            "interactive refresh waited for a slow background reply"
        );
    }

    #[test]
    fn orphan_exit_tombstone_remains_visible_without_a_live_session() {
        let mut snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        snapshot.sessions.clear();
        snapshot.agents[0].exited = true;
        snapshot.agents[0].process = None;
        let rows = build_rows(&snapshot, false, AgentSort::Grouped);
        assert!(rows.iter().any(|row| matches!(row, Row::Agent(_))));
    }

    #[test]
    fn hook_conflict_stays_out_of_the_subtitle() {
        let mut snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        snapshot.agents[0].hook_health = crate::model::HookHealth::Conflict;
        let line = render_row(
            &Row::AgentSub(snapshot.agents[0].clone(), AgentSort::Grouped),
            false,
            40,
        );
        let rendered: String = line
            .spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect();
        assert_eq!(rendered.trim(), cli_name(snapshot.agents[0].kind));
        assert!(!rendered.contains("conflict"));
    }

    #[test]
    fn blocked_display_fallback_uses_compact_hook_conflict_marker() {
        let mut snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        let agent = &mut snapshot.agents[0];
        agent.base_state = crate::model::BaseState::Working;
        agent.display_state = DisplayState::Blocked;
        agent.hook_health = crate::model::HookHealth::Conflict;
        assert_eq!(agent_status(agent), "input !");
    }

    #[test]
    fn cli_names_stay_at_the_right_of_subtitles_on_resize() {
        use crate::model::AgentKind::*;
        let (snapshot, _) = team_fixture();
        let mut agent = snapshot.agents[0].clone();
        let mut seen = std::collections::HashSet::new();
        for kind in [Codex, Claude, Trae, Opencode, Pi, Antigravity, Dsh] {
            agent.kind = kind;
            assert!(seen.insert(cli_name(kind)));

            for width in [54, 24, 18, 24, 54] {
                let title = render_row(&Row::Agent(agent.clone()), false, width);
                assert!(title.spans[0].content.trim().is_empty());
                let sub = render_row(
                    &Row::AgentSub(agent.clone(), AgentSort::Prioritized),
                    false,
                    width,
                );
                assert_eq!(sub.width(), usize::from(width));
                assert!(sub.to_string().ends_with(cli_name(kind)));

                assert!(title.width() <= usize::from(width));
            }
        }
    }

    #[test]
    fn sidebar_uses_colored_glyphs_without_repeating_state_names() {
        let (snapshot, _) = team_fixture();
        let mut agent = snapshot.agents[0].clone();
        agent.stale = false;
        agent.hook_health = crate::model::HookHealth::Healthy;
        agent.rule_id = None;
        agent.background_tasks = 0;
        agent.reason_category = None;
        for state in FILTERED_AGENT_STATES {
            agent.display_state = state;
            for label in [None, Some("#7 · Build".into())] {
                agent.sidebar_subtitle = label;
                let line = render_row(&Row::AgentSub(agent.clone(), AgentSort::Grouped), false, 54);
                assert_eq!(line.spans[2].content, cli_name(agent.kind));
                let title = render_row(&Row::Agent(agent.clone()), false, 54);
                assert!(title.spans[0].content.trim().is_empty());
                assert_eq!(title.spans[3].content.trim(), glyph(state));
                assert_eq!(title.spans[3].style.fg, Some(state_color(state)));
            }
        }
        agent.background_tasks = 2;
        agent.hook_health = crate::model::HookHealth::Conflict;
        agent.stale = true;
        let name = cli_name(agent.kind);
        let sub = render_row(&Row::AgentSub(agent, AgentSort::Grouped), false, 54);
        assert_eq!(sub.spans[2].content, name);
    }

    #[test]
    fn queued_question_uses_compact_idle_marker() {
        let mut snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        let agent = &mut snapshot.agents[0];
        agent.display_state = DisplayState::Idle;
        agent.rule_id = Some("codex-queued-question-idle".into());
        assert!(agent_status(agent).starts_with("idle ?"));
    }

    #[test]
    fn estimated_marker_is_detail_only() {
        let mut snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        let agent = &mut snapshot.agents[0];
        agent.state_source = StateSource::Screen;
        agent.hook_health = crate::model::HookHealth::Missing;

        let compact = render_row(&Row::Agent(agent.clone()), false, 40);
        let compact_text: String = compact
            .spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect();
        assert!(!compact_text.ends_with(" ~"));
        assert_eq!(source_health(agent), "screen ~");
    }

    #[test]
    fn detail_mode_expands_safe_agent_metadata() {
        let snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        let compact = build_rows(&snapshot, false, AgentSort::Grouped);
        let detailed = build_rows(&snapshot, true, AgentSort::Grouped);
        let location = format!(
            "{}:{}",
            snapshot.agents[0].target.window_index, snapshot.agents[0].target.pane_index
        );
        assert!(detailed.len() > compact.len());
        assert!(detailed.iter().any(
            |row| matches!(row, Row::Detail(left, right) if left.contains(&location) && left.contains("pid") && right.is_empty())
        ));
        assert!(detailed.iter().any(
            |row| matches!(row, Row::Detail(left, right) if ["hook", "process", "screen", "none"].iter().any(|source| left.contains(source)) && right.starts_with("rule "))
        ));
    }

    #[test]
    fn conversations_expand_below_their_single_agent() {
        let mut snapshot: Snapshot =
            serde_json::from_str(include_str!("../tests/golden/snapshot-v1.json")).unwrap();
        snapshot.agents[0].conversations = vec![ConversationSnapshot {
            id: "side-1".into(),
            role: crate::model::ConversationRole::Side,
            label: "side".into(),
            base_state: crate::model::BaseState::Working,
            display_state: DisplayState::Working,
            reason_category: None,
            active: true,
            stale: false,
        }];
        let rows = build_rows(&snapshot, false, AgentSort::Grouped);
        let side = rows
            .iter()
            .find(|row| matches!(row, Row::Conversation(..)))
            .unwrap();
        let line = render_row(side, false, 40);
        assert!(line.spans[2].content.is_empty());
        assert_eq!(
            line.spans[0].style.fg,
            Some(state_color(DisplayState::Working))
        );
        assert_eq!(
            rows.iter()
                .filter(|row| matches!(row, Row::Agent(_)))
                .count(),
            1
        );
        assert_eq!(
            rows.iter()
                .filter(|row| matches!(row, Row::Conversation(_, _)))
                .count(),
            1
        );
    }

    #[test]
    fn menu_targets_reject_command_injection() {
        assert!(safe_target("$12", '$'));
        assert!(safe_target("%34", '%'));
        assert!(!safe_target("%1; kill-server", '%'));
    }

    #[test]
    fn contextual_menu_tracks_the_selected_viewport_row() {
        assert_eq!(
            menu_position(Some((7, 12)), false),
            ("P".into(), "12".into())
        );
        assert_eq!(
            menu_position(Some((7, 12)), true),
            (
                "#{e|+:#{e|-:#{e|+:#{popup_pane_left},7},#{popup_width}},1}".into(),
                "#{e|+:#{e|-:#{e|+:#{popup_pane_top},12},#{popup_height}},1}".into()
            )
        );
        assert_eq!(
            menu_position(None, false),
            (
                "#{e|+:#{e|-:#{popup_pane_right},#{popup_width}},1}".into(),
                "P".into()
            )
        );
    }
}
