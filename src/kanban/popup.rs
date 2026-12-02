use std::error::Error;
use std::ffi::OsString;
use std::io::stdout;

use crossterm::event::{
    self, Event, KeyCode, KeyEventKind, KeyModifiers, MouseButton, MouseEventKind,
};
use ratatui::Terminal;
use ratatui::backend::CrosstermBackend;
use ratatui::layout::{Constraint, Layout, Position, Rect};
use ratatui::style::{Color, Style, Stylize};
use ratatui::text::{Line, Text};
use ratatui::widgets::{Block, List, ListItem, ListState, Paragraph, Wrap};

use super::{State, Status, Task, board_path};
use crate::{
    confirmations::{Board, Confirmation},
    navigation_list::Screen,
    paths::Paths,
    server::ServerIdentity,
    state_file,
    tmux::Tmux,
    ui_language::text as tr,
};

// A Sidebar launch can select a card using the existing kanban-popup command.
const POPUP_TASK_ID: &str = "WORKBENCH_KANBAN_TASK_ID";

pub(crate) fn sidebar_popup_args(
    server: &ServerIdentity,
    pane: &str,
    client: &str,
    task: Option<u64>,
) -> Result<Vec<OsString>, Box<dyn Error>> {
    let columns = Tmux::new(server.clone())
        .client_format(client, "#{client_width}")?
        .ok_or("Kanban client disappeared")?
        .parse::<u16>()?;
    let width = if columns >= 157 { "150" } else { "96%" };
    let title = if task.is_some() {
        tr("Task details", "任务详情")
    } else {
        "Kanban"
    };
    let mut args = Vec::from(server.tmux_args().map(|arg| arg.as_os_str().to_owned()));
    args.extend(
        [
            "display-popup",
            "-EE",
            "-c",
            client,
            "-t",
            pane,
            "-w",
            width,
            "-h",
            "94%",
            "-T",
            title,
            "-e",
            "WORKBENCH_POPUP=1",
        ]
        .map(OsString::from),
    );
    args.extend([
        OsString::from("-e"),
        OsString::from(format!(
            "{POPUP_TASK_ID}={}",
            task.map(|id| id.to_string()).unwrap_or_default()
        )),
        OsString::from("-e"),
        OsString::from(format!(
            "TMUX_AGENT_WORKBENCH_LANGUAGE={}",
            crate::ui_language::name()
        )),
    ]);
    let mut socket = OsString::from("TMUX_AGENT_WORKBENCH_TMUX_SOCKET=");
    socket.push(&server.socket_path);
    args.extend([OsString::from("-e"), socket]);
    for variable in [
        "XDG_CONFIG_HOME",
        "XDG_STATE_HOME",
        "XDG_CACHE_HOME",
        "XDG_RUNTIME_DIR",
    ] {
        if let Some(value) = std::env::var_os(variable) {
            let mut entry = OsString::from(format!("{variable}="));
            entry.push(value);
            args.extend([OsString::from("-e"), entry]);
        }
    }
    args.extend([
        std::env::current_exe()?.into_os_string(),
        OsString::from("kanban-popup"),
    ]);
    Ok(args)
}

const STATUSES: [Status; 6] = [
    Status::Backlog,
    Status::Todo,
    Status::InProgress,
    Status::Blocked,
    Status::Review,
    Status::Done,
];

fn label(status: Status) -> &'static str {
    match status {
        Status::Backlog => tr("Backlog", "待分派"),
        Status::Todo => tr("To do", "待处理"),
        Status::InProgress => tr("In progress", "进行中"),
        Status::Blocked => tr("Blocked", "已阻塞"),
        Status::Review => tr("In review", "待验收"),
        Status::Done => tr("Done", "已完成"),
    }
}

fn detail(task: &Task, confirmations: &[Confirmation]) -> Text<'static> {
    let mut lines = vec![
        Line::from(format!("#{}  {}", task.id, task.title)).bold(),
        Line::from(label(task.state)),
    ];
    if let Some(owner) = &task.owner {
        let mut name = owner.name.clone();
        if let Some(executor) = &task.executor {
            name.push_str(" / ");
            name.push_str(&executor.title);
        }
        lines.push(Line::from(name));
    }
    lines.push(Line::default());
    lines.extend(
        task.description
            .lines()
            .map(|line| Line::from(line.to_owned())),
    );
    if !confirmations.is_empty() {
        lines.extend([
            Line::default(),
            Line::from(tr("Confirmations", "确认事项")).bold(),
        ]);
        for item in confirmations {
            let status = match &item.resolution {
                None if item.skipped_at.is_some() => tr("Skipped", "已跳过"),
                None => tr("Pending", "待确认"),
                Some(result) if result.awaiting_delivery.is_empty() => tr("Answered", "已答复"),
                Some(_) => tr("Answer awaiting delivery", "答复待送达"),
            };
            lines.push(Line::from(format!("{status}  {}", item.title)));
            lines.extend(item.message.lines().map(|line| Line::from(line.to_owned())));
            if let Some(result) = &item.resolution {
                lines.extend(
                    result
                        .message
                        .lines()
                        .map(|line| Line::from(line.to_owned())),
                );
            }
        }
    }
    if !task.history.is_empty() {
        lines.extend([
            Line::default(),
            Line::from(tr("History", "变更记录")).bold(),
        ]);
        for entry in &task.history {
            lines.push(Line::from(format!(
                "{}  {}",
                label(entry.state),
                entry.actor
            )));
            if let Some(note) = &entry.note {
                lines.extend(note.lines().map(|line| Line::from(line.to_owned())));
            }
        }
    }
    Text::from(lines)
}

const LANE_WIDTH: u16 = 21;
const CARD_HEIGHT: u16 = 2;

struct Lanes {
    active: usize,
    first: usize,
    selections: [ListState; STATUSES.len()],
    cards: [Rect; STATUSES.len()],
}

impl Lanes {
    fn new() -> Self {
        Self {
            active: 0,
            first: 0,
            selections: std::array::from_fn(|_| ListState::default()),
            cards: [Rect::default(); STATUSES.len()],
        }
    }

    fn visible(&mut self, width: u16) -> std::ops::Range<usize> {
        let count =
            usize::from(width.saturating_add(1) / (LANE_WIDTH + 1)).clamp(1, STATUSES.len());
        self.first = self.first.min(self.active).min(STATUSES.len() - count);
        if self.active >= self.first + count {
            self.first = self.active + 1 - count;
        }
        self.first..self.first + count
    }

    fn move_lane(&mut self, offset: isize) {
        self.active = self
            .active
            .saturating_add_signed(offset)
            .min(STATUSES.len() - 1);
    }

    fn render(
        &mut self,
        frame: &mut ratatui::Frame,
        area: Rect,
        tasks: &[Vec<&Task>; STATUSES.len()],
    ) -> std::ops::Range<usize> {
        let visible = self.visible(area.width);
        let layout = Layout::horizontal(std::iter::repeat_n(
            Constraint::Ratio(1, visible.len() as u32),
            visible.len(),
        ))
        .spacing(1)
        .split(area);
        self.cards.fill(Rect::default());
        for (lane, &column) in visible.clone().zip(layout.iter()) {
            let items = &tasks[lane];
            let state = &mut self.selections[lane];
            let active = lane == self.active;
            let title = format!(" {} ({}) ", label(STATUSES[lane]), items.len());
            let block = Block::bordered().title(title).border_style(if active {
                Style::default().fg(Color::Cyan)
            } else {
                Style::default().dim()
            });
            let body = block.inner(column);
            self.cards[lane] = body;
            frame.render_widget(block, column);
            if items.is_empty() {
                state.select(None);
                frame.render_widget(Line::from(tr("No tasks", "暂无任务")).dim(), body);
                continue;
            }
            let index = state.selected().unwrap_or_default().min(items.len() - 1);
            state.select(Some(index));
            let rows = items.iter().map(|task| {
                let owner = task.owner.as_ref().map_or("", |owner| owner.name.as_str());
                let lines = vec![
                    Line::from(format!("#{}  {}", task.id, task.title)).bold(),
                    Line::from(owner).dim(),
                ];
                ListItem::new(Text::from(lines))
            });
            let style = if active {
                Style::default().reversed()
            } else {
                Style::default()
            };
            frame.render_stateful_widget(List::new(rows).highlight_style(style), body, state);
        }
        visible
    }
}

pub fn open(paths: &Paths) -> Result<(), Box<dyn Error>> {
    let direct_task = std::env::var(POPUP_TASK_ID)
        .ok()
        .filter(|value| !value.is_empty())
        .map(|value| value.parse::<u64>())
        .transpose()?;
    let path = board_path(paths);
    let mut board: State = state_file::read(&path)?;
    let confirmations = ServerIdentity::discover()
        .ok()
        .map(|server| Board::new(paths, &server));
    let _screen = Screen::enter()?;
    let mut terminal = Terminal::new(CrosstermBackend::new(stdout()))?;
    terminal.hide_cursor()?;
    let mut lanes = Lanes::new();
    let mut opened = direct_task;
    let mut opened_confirmations = (None, Vec::new());
    let mut scroll = 0u16;
    let mut body = Rect::default();
    let mut exit_area = Rect::default();
    loop {
        if opened_confirmations.0 != opened {
            let items = match (opened, &confirmations) {
                (Some(task), Some(board)) => board.for_task(task, None)?,
                _ => Vec::new(),
            };
            opened_confirmations = (opened, items);
        }
        let tasks: [Vec<&Task>; STATUSES.len()] = STATUSES.map(|state| {
            board
                .tasks
                .values()
                .rev()
                .filter(|task| task.state == state)
                .collect()
        });
        let mut max_scroll = 0;
        terminal.draw(|frame| {
            let [header, content, footer] = Layout::vertical([
                Constraint::Length(1),
                Constraint::Min(0),
                Constraint::Length(1),
            ])
            .areas(frame.area());
            body = content;
            let (heading, hint) = if let Some(id) = opened {
                if let Some(task) = board.tasks.get(&id) {
                    let details = Paragraph::new(detail(task, &opened_confirmations.1))
                        .wrap(Wrap { trim: false });
                    max_scroll = details
                        .line_count(content.width)
                        .saturating_sub(usize::from(content.height))
                        .min(usize::from(u16::MAX)) as u16;
                    scroll = scroll.min(max_scroll);
                    frame.render_widget(details.scroll((scroll, 0)), content);
                } else {
                    frame.render_widget(Line::from(tr("Task unavailable", "任务不可用")), content);
                }
                (
                    tr("Task details", "任务详情").to_owned(),
                    tr("↑↓ Scroll  R Refresh", "↑↓ 滚动  R 刷新"),
                )
            } else {
                let visible = lanes.render(frame, content, &tasks);
                let title = format!(
                    "Kanban   {}–{} / {}",
                    visible.start + 1,
                    visible.end,
                    STATUSES.len()
                );
                (
                    title,
                    tr(
                        "←→ Lane  ↑↓ Task  Enter Open  R Refresh",
                        "←→ 切列  ↑↓ 选卡  Enter 打开  R 刷新",
                    ),
                )
            };
            frame.render_widget(Line::from(heading).bold(), header);
            let exit = if opened.is_some() && direct_task.is_none() {
                tr("Esc Back", "Esc 返回")
            } else {
                tr("Esc Close", "Esc 关闭")
            };
            let exit = Line::from(exit).bold();
            let exit_width = (exit.width() as u16).min(footer.width);
            let hint_width = footer.width - exit_width;
            exit_area = Rect::new(footer.x + hint_width, footer.y, exit_width, footer.height);
            frame.render_widget(
                Line::from(hint).dim(),
                Rect {
                    width: hint_width.saturating_sub(1),
                    ..footer
                },
            );
            frame.render_widget(exit, exit_area);
        })?;
        match event::read()? {
            Event::Key(key) if key.kind != KeyEventKind::Release => match key.code {
                KeyCode::Char('q') => break,
                KeyCode::Esc if opened.is_some() && direct_task.is_none() => opened = None,
                KeyCode::Esc => break,
                KeyCode::Down if opened.is_some() => {
                    scroll = scroll.saturating_add(1).min(max_scroll)
                }
                KeyCode::Up if opened.is_some() => scroll = scroll.saturating_sub(1),
                KeyCode::PageDown if opened.is_some() => {
                    scroll = scroll.saturating_add(body.height).min(max_scroll)
                }
                KeyCode::PageUp if opened.is_some() => scroll = scroll.saturating_sub(body.height),
                KeyCode::Char('r' | 'R') => {
                    board = state_file::read(&path)?;
                    opened_confirmations.0 = None;
                }
                _ if opened.is_some() => {}
                KeyCode::Left | KeyCode::BackTab => lanes.move_lane(-1),
                KeyCode::Right | KeyCode::Tab => lanes.move_lane(1),
                KeyCode::Down => lanes.selections[lanes.active].select_next(),
                KeyCode::Up => lanes.selections[lanes.active].select_previous(),
                KeyCode::Enter => {
                    if let Some(task) = lanes.selections[lanes.active]
                        .selected()
                        .and_then(|row| tasks[lanes.active].get(row))
                    {
                        opened = Some(task.id);
                        scroll = 0;
                    }
                }
                _ => {}
            },
            Event::Mouse(mouse) => {
                let point = Position::new(mouse.column, mouse.row);
                if mouse.kind == MouseEventKind::Down(MouseButton::Left)
                    && exit_area.contains(point)
                {
                    if opened.is_some() && direct_task.is_none() {
                        opened = None;
                        continue;
                    }
                    break;
                }
                if opened.is_some() {
                    match mouse.kind {
                        MouseEventKind::ScrollDown => {
                            scroll = scroll.saturating_add(3).min(max_scroll)
                        }
                        MouseEventKind::ScrollUp => scroll = scroll.saturating_sub(3),
                        _ => {}
                    }
                    continue;
                }
                let shift = mouse.modifiers.contains(KeyModifiers::SHIFT);
                match mouse.kind {
                    MouseEventKind::ScrollLeft => {
                        lanes.move_lane(-1);
                        continue;
                    }
                    MouseEventKind::ScrollRight => {
                        lanes.move_lane(1);
                        continue;
                    }
                    MouseEventKind::ScrollUp if shift => {
                        lanes.move_lane(-1);
                        continue;
                    }
                    MouseEventKind::ScrollDown if shift => {
                        lanes.move_lane(1);
                        continue;
                    }
                    _ => {}
                }
                let Some(lane) = lanes.cards.iter().position(|area| area.contains(point)) else {
                    continue;
                };
                let state = &mut lanes.selections[lane];
                match mouse.kind {
                    MouseEventKind::ScrollDown => {
                        lanes.active = lane;
                        state.select_next();
                    }
                    MouseEventKind::ScrollUp => {
                        lanes.active = lane;
                        state.select_previous();
                    }
                    MouseEventKind::Down(MouseButton::Left) => {
                        lanes.active = lane;
                        let row = (mouse.row - lanes.cards[lane].y) / CARD_HEIGHT;
                        let index = state.offset() + usize::from(row);
                        if let Some(task) = tasks[lane].get(index) {
                            state.select(Some(index));
                            opened = Some(task.id);
                            scroll = 0;
                        }
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
    Ok(())
}
