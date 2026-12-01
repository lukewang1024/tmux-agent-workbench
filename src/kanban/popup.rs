use std::error::Error;
use std::io::stdout;

use crossterm::event::{self, Event, KeyCode, KeyEventKind, MouseButton, MouseEventKind};
use ratatui::Terminal;
use ratatui::backend::CrosstermBackend;
use ratatui::layout::{Constraint, Layout, Position, Rect};
use ratatui::style::{Modifier, Style, Stylize};
use ratatui::text::{Line, Text};
use ratatui::widgets::{List, ListState, Paragraph, Wrap};

use super::{State, Status, Task, board_path};
use crate::{navigation_list::Screen, paths::Paths, state_file, ui_language::text as tr};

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

fn detail(task: &Task) -> Text<'static> {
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

pub fn open(paths: &Paths) -> Result<(), Box<dyn Error>> {
    let path = board_path(paths);
    let mut board: State = state_file::read(&path)?;
    let _screen = Screen::enter()?;
    let mut terminal = Terminal::new(CrosstermBackend::new(stdout()))?;
    terminal.hide_cursor()?;
    let mut list = ListState::default().with_selected(Some(0));
    let mut filter = 0;
    let mut opened = false;
    let mut scroll = 0u16;
    let mut body = Rect::default();
    loop {
        let tasks: Vec<_> = board
            .tasks
            .values()
            .rev()
            .filter(|task| filter == 0 || task.state == STATUSES[filter - 1])
            .collect();
        let selected = list
            .selected()
            .unwrap_or_default()
            .min(tasks.len().saturating_sub(1));
        list.select(if tasks.is_empty() {
            None
        } else {
            Some(selected)
        });
        let current = tasks.get(selected);
        let heading = if filter == 0 {
            tr("All statuses", "所有状态")
        } else {
            label(STATUSES[filter - 1])
        };
        let mut max_scroll = 0;
        terminal.draw(|frame| {
            let [header, content, footer] = Layout::vertical([
                Constraint::Length(1),
                Constraint::Min(0),
                Constraint::Length(1),
            ])
            .areas(frame.area());
            body = content;
            frame.render_widget(
                Line::from(if opened {
                    tr("Task details", "任务详情")
                } else {
                    heading
                })
                .bold(),
                header,
            );
            if let Some(task) = current.filter(|_| opened) {
                let details = Paragraph::new(detail(task)).wrap(Wrap { trim: false });
                max_scroll = details
                    .line_count(content.width)
                    .saturating_sub(usize::from(content.height))
                    .min(usize::from(u16::MAX)) as u16;
                scroll = scroll.min(max_scroll);
                frame.render_widget(details.scroll((scroll, 0)), content);
            } else if tasks.is_empty() {
                frame.render_widget(Paragraph::new(tr("No tasks", "暂无任务")), content);
            } else {
                let rows = tasks.iter().map(|task| {
                    Line::from(format!(
                        "  #{}  {}  {}",
                        task.id,
                        label(task.state),
                        task.title
                    ))
                });
                frame.render_stateful_widget(
                    List::new(rows)
                        .highlight_style(Style::default().add_modifier(Modifier::REVERSED)),
                    content,
                    &mut list,
                );
            }
            let hint = if opened {
                tr("↑↓ Scroll   Esc Back", "↑↓ 滚动   Esc 返回")
            } else {
                tr(
                    "↑↓ Select   Enter Open   Tab Filter   R Refresh   Esc Close",
                    "↑↓ 选择   Enter 打开   Tab 筛选   R 刷新   Esc 关闭",
                )
            };
            frame.render_widget(Line::from(hint).dim(), footer);
        })?;
        match event::read()? {
            Event::Key(key) if key.kind != KeyEventKind::Release => match key.code {
                KeyCode::Char('q') => break,
                KeyCode::Esc if opened => opened = false,
                KeyCode::Esc => break,
                KeyCode::Enter if current.is_some() => {
                    opened = true;
                    scroll = 0;
                }
                KeyCode::Down if opened => scroll = scroll.saturating_add(1).min(max_scroll),
                KeyCode::Up if opened => scroll = scroll.saturating_sub(1),
                KeyCode::PageDown if opened => {
                    scroll = scroll.saturating_add(body.height).min(max_scroll)
                }
                KeyCode::PageUp if opened => scroll = scroll.saturating_sub(body.height),
                KeyCode::Down => list.select_next(),
                KeyCode::Up => list.select_previous(),
                KeyCode::Tab if !opened => {
                    filter = (filter + 1) % (STATUSES.len() + 1);
                    list = ListState::default().with_selected(Some(0));
                }
                KeyCode::Char('r' | 'R') if !opened => board = state_file::read(&path)?,
                _ => {}
            },
            Event::Mouse(mouse) if body.contains(Position::new(mouse.column, mouse.row)) => {
                match mouse.kind {
                    MouseEventKind::ScrollDown if opened => {
                        scroll = scroll.saturating_add(3).min(max_scroll)
                    }
                    MouseEventKind::ScrollUp if opened => scroll = scroll.saturating_sub(3),
                    MouseEventKind::ScrollDown => list.select_next(),
                    MouseEventKind::ScrollUp => list.select_previous(),
                    MouseEventKind::Down(MouseButton::Left) if !opened => {
                        let index = list.offset() + usize::from(mouse.row - body.y);
                        if index < tasks.len() {
                            list.select(Some(index));
                            opened = true;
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
