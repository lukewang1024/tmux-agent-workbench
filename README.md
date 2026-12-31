# tmux-agent-workbench

tmux plugin for running agentic coding tasks (Claude Code, Codex, opencode)
inside tmux, where they actually live for hours or days instead of a single
terminal command.

Workbench v2 also discovers Codex, Claude, Trae, and OpenCode processes in
every pane of the current tmux server and maintains one canonical attention
snapshot. A per-server Rust daemon classifies `working`, `blocked`, `idle`, and
`unknown`, derives unseen `done`/blocked attention, drives a responsive sidebar
and touch-friendly searchable lists, and owns focus-aware desktop/sound notification delivery. It
does not require agents to be launched by Workbench and it never displays or
persists prompt text by default. See the durable
[v2 specification](docs/attention-v2.md) and
[implementation status](docs/attention-v2-status.md).

Pi and Antigravity CLI (`agy`) also appear in the native and Web Agents lists
when running in tmux. They can be opened in the terminal. Built-in discovery
reports an unknown activity state for these providers. Managed launch, lifecycle
hooks, and structured Web chat require separate provider support.

## What it is / why

A direction often has several tasks in flight. Workbench gives each task a
place to run and keeps their code changes independent:

- **One session groups a direction or larger goal.**
- **One window is one task**, with its own agent, conversation, and progress.
- **Each coding task owns isolated worktrees and branches.** Multiple tasks
  may use the same repository, but never the same writable checkout.
- Git tools, editors, shells, and services open on demand within the task.
  Temporary tools close on exit; there is no prebuilt inspection layout.

For example:

```sh
tmux-agent-workbench new --task formulas word-experience bear-web-x
tmux-agent-workbench task new image-layout bear-web-x
```

This creates two task windows in `word-experience`, with independent checkouts
under `~/Workspace/word-experience/tasks/formulas/` and `tasks/image-layout/`.
Tasks can start without repositories, and one task can span multiple repos.
Shared machine/environment maintenance is an explicit exception to checkout
isolation, rather than the default for parallel coding work.

The repo has two layers:

- **Layer 1** (`workbench.tmux` + `bin/`) tracks agents, supplies navigation,
  temporary tools, and supporting service panes.
- **Layer 2** (`git/workbench-git.tmux` + `git/bin/`) creates workspace sessions,
  task windows, and isolated worktrees using `~/Code` as the source-checkout
  pool and `~/Workspace` for task directories. Disable its tmux bindings with
  `@workbench-disable-git 1`.

Both layers live in one repo and load from a single `@tpm_plugins` entry —
see [Install](#install).

## tmux Sidebar and Workbench PWA

The native Sidebar and its status-bar menus control one tmux server on the
host where that server runs. You can attach to that host over SSH. The PWA
shows the gateway's local server and any explicitly paired machines in one
place. It routes Agent, session and terminal actions to the selected machine.
Remote actions depend on the connector and core versions installed there.
See [Workbench Web setup](docs/workbench-web.md) for pairing and access.

The table compares the built-in controls. The terminal in either interface
can also run the [Workbench CLI](#commands) on its host.

| Capability | tmux Sidebar and menus | Workbench PWA | Parity |
|---|---|---|---|
| Agent status and attention | State colors, grouping, filters, priority sorting and next-unseen jump | Same live state and colors, grouping, filters, priority sorting and completion links | Shared status. A next-unseen jump would be useful in the PWA. |
| Directions and Executors | Create a direction or add an Executor. Expand a direction and focus a member, including from Pinned. | Same creation and list navigation. The conversation header also switches between the Owner and Executors. | Shared core actions. An equivalent member switcher could be added to the tmux Agent menu. |
| Pins and manual order | Pin Agents and sessions. Read the shared manual Agent order. Inbox stays pinned in Agents. | Same pins and fixed position. Drag or use the keyboard to reorder ordinary pinned Agents. | Shared Agent order per server. Direct reorder controls are missing in tmux; both interfaces use the new order after refresh. |
| Session and pane navigation | Search and switch to a session, window or pane. | Expand a session to browse windows and open a pane. | Same targets with different navigation. |
| Find an Agent, session or task | Searchable Agent and session switchers in the current server. | Workspace search for Agents, sessions and local Kanban tasks within the selected machine scope. | Shared Agent and session lookup on one server. The PWA also searches tasks and spans paired servers. |
| Launch and close | Launch Agents with local profile choices, create panes and windows, and close targets through the menus. | Launch using the target machine's saved settings, open a new terminal and close eligible Agents. | Common actions exist. Web launch settings and management of non-Agent panes, windows and sessions have fewer controls. |
| Move an Agent | Native tmux and Workbench CLI operations are available. The Sidebar item menu has no equivalent direction picker. | Drag or choose **Move Agent** for eligible windows on the same machine. | A Sidebar move action can use the same Workbench rules. Moving a live pane to another machine would require runtime migration. |
| Terminal and approval prompts | Focus the native pane and interact with its CLI. | Open the Agent's pane in a terminal overlay and enter input; blocked chats link to it. | Both reach the approval prompt. Native attach, key maps, client geometry and pane layouts stay with tmux. Browser terminals have a separate input lease; split panes retain their tmux dimensions. |
| Conversation and message actions | Use the Agent's native CLI. There is no Sidebar transcript or composer. | Codex history, attachment and quote replies, queued messages, assignment and report links, Stop, and supported model, speed and permission controls. | Both let you continue the live conversation. Queue inspection and message actions are candidates for tmux popups. Structured history and controls require support from the Agent CLI. |
| Workspace and task setup | Create a repository-backed task with isolated worktrees; open task-scoped Git and editor tools. | Create tmux sessions and launch Agents; open terminals and workspace previews. | A Web task/worktree setup flow could wrap the existing CLI. |
| Workspace links and previews | Open paths with the editor or Git tools, or extract and open links from the terminal. | Inline file, Markdown, image, diagram and supported web previews. | Both can reach the artifact. Rendered previews depend on the browser; tmux can hand off to a suitable viewer. |
| Tasks | Choose Tasks in the Sidebar header for status filters, sorting, pins and task details. Open the Kanban popup from any Sidebar view. | Tasks uses the shared sidebar with filters, sorting and a Kanban button, plus a task detail pane. Card details include latest updates and links to assignees. | On the gateway host, both read the same board, pins and sort preference. With shared Tasks enabled, paired agents assign and update the gateway board through their CLI, and the PWA can link to assignees on those machines. |
| Confirmations | Read requests and record decisions through `direction confirmations` in the terminal. | Browse and answer from the conversation header on supported machines. | Shared persisted requests and answers. A tmux confirmation panel is missing. |
| Completion notifications | Daemon delivers native desktop, overlay or sound alerts where configured; click-to-focus depends on the client. | In-app completion notices plus opt-in [background notifications](docs/workbench-web.md#get-background-completion-notifications) that open the conversation. | Both surface Done. System alerts depend on the desktop adapter or browser support and per-device authorization. |
| Multiple machines and device access | One server per attached client; SSH connects to another host. | Paired machines in one view, with browser access and installation on supported devices. | The Sidebar has no multi-host transport. The PWA needs a reachable gateway and a live connector to act on a paired host. |

Aim for equivalent everyday actions on each surface and shared state where
both target the same server. The main gaps that can be closed are native pin
reordering, move and confirmation actions, Kanban assignee jumps, and the
PWA's next-attention and launch controls. Operating-system notifications and
terminal or browser presentation will vary by device.

## Requirements

- **tmux >= 3.6 for interactive status/sidebar menus** (core requires >= 3.2), **git**, and the shipped `tmux-agent-workbench` binary —
  hard requirements. The installer downloads a matching macOS/Linux
  x86_64/aarch64 or iSH i586 musl release, then falls back to a local Cargo build.
- **Bash**, **jq**, and **Python 3** — required for assistant session
  persistence. Python 3 and jq also let local Codex/Trae token summaries read
  session logs without the optional `ccusage` CLI. The reader respects
  `CODEX_HOME` and `TRAE_HOME`, including Termux home paths.
- **tig** or **lazygit** — used only when opening a temporary Git tool.
  Defaults to `tig`; set `@workbench-git-tool` to change it.
- **nvim** or **vim** — used only for an explicitly opened editor. Uses
  `$VISUAL`/`$EDITOR`, otherwise `nvim`, then `vim`.
- Project, repository, Session and Agent pickers use the built-in searchable
  list UI, with large touch targets and a pinned Close button.
- **zoxide** — soft dependency of the picker: widens its candidate list with
  your directory-jump history. Its absence degrades the picker (fewer
  candidates), it doesn't break it.
- **tmuxinator** and **sesh** — soft dependency of the *persistent pool*
  layer 2 generates. `tmux-agent-workbench projects rebuild` only ever writes YAML under
  `~/.config/tmuxinator/`; it never shells out to the `tmuxinator` binary
  itself. Whether that YAML actually gets used to spin up sessions later is
  on you (`tmuxinator start <name>`, or `sesh connect` if it reads the same
  pool) — install them if you want that part of the workflow, skip them if
  you're happy driving `tmux-agent-workbench new`/`tmux-agent-workbench add` directly.

## Install

Via TPM, one entry covers both layers — TPM discovers and runs every
executable `*.tmux` file under a plugin's cloned tree, so `workbench.tmux`
and `git/workbench-git.tmux` both load automatically:

```tmux
set -g @tpm_plugins 'lukewang1024/tmux-agent-workbench'
```

Then `prefix+I` to fetch and source it (or `prefix+U` to update, same as any
other TPM plugin).

Install the versioned attention binary once after TPM has cloned the plugin:

```sh
~/.local/share/tmux/plugins/tmux-agent-workbench/install
tmux-agent-workbench doctor
```

The POSIX installer first downloads the matching macOS/Linux x86_64/aarch64
or iSH i586 musl release and falls back to `cargo build --release` when no release asset is
available. On Linux x86_64 it uses the static musl asset, including for prereleases,
so installation works on hosts with older glibc. It installs executables under
`~/.local/bin` by default, stages the
binary before replacing it, and signs the staged Mach-O on macOS. The installer
then hands off running daemons and resident sidebars in the current runtime
directory. Sidebar panes retain their IDs, layout and focus, and installation
waits for their replacement processes to render before returning. Repeating
the handoff leaves current processes running. Reload tmux after installation
to update key bindings and hooks. Plugin loading never overwrites Workbench
configuration or Agent configuration. Termux is detected explicitly and always
builds for its native Android target. Tagged releases provide Android arm64 and x86_64 assets;
install the Termux `rust` package only when using an unreleased revision or an
architecture without a release asset. iSH uses the static i586 musl asset to avoid unsupported SSE instructions;
no Rust compiler is needed inside the emulator. Android notification setup
remains specific to Termux. Set `TMUX_AGENT_WORKBENCH_RELEASE_TAG=v<version>`
with release-only mode to select an exact prerelease instead of GitHub Latest.

The public CLI, tmux plugin, status menus and sidebar launchers share one core
selection rule: prefer the installed core over any binary left under
`target/release`. Thus a release upgrade also takes effect on machines
that previously built from source. To run a development build explicitly, set
`TMUX_AGENT_WORKBENCH_BIN` to that executable's absolute path; an invalid override
does not silently select another version. Without an installed
core, the checkout's release binary remains available as a fallback.

If you want layer 2 disabled from the start, set this **before** the
`@tpm_plugins` line so it's in effect the first time the plugin loads:

```tmux
set -g @workbench-disable-git 1
```

## Keybindings

Workbench uses Sidebar and one unified Workbench menu as its control surfaces.
Press `prefix+Tab` for Sidebar, or `prefix+m` / `prefix+M-t` for the
Workbench menu; the left status-bar control opens the same menu. The Sidebar
menu contains Sidebar actions only. Once Sidebar is focused, press `?` for a
centered list of plain single-key actions. Optional global bindings are
(re)installed each time the plugin loads when their option is explicitly set.

The Workbench menu groups Create, Switch, Close and Layout. Create first offers
Agent, Pane, Window and Session; Agent opens Quick create and each installed
Coding Agent. Window creates a window directly, or offers new-window and VS Code
choices when VS Code is available.
Switch and Close each list Agent, Window, Pane and Session; Close confirms its
target. Extract is in the menu and has its own status-bar button beside
Workbench. Detach, Host / SSH and CPU / resources remain available. The `+`
status-bar shortcut opens Create, including New Direction and, in a managed
direction, Add Executor. Use **Agent → Quick create** to reuse a saved setup.
The Sidebar status-bar control opens Sidebar actions directly: visibility,
details (`d`), next attention (`n`) and reload (`r`). All action menus use the
custom menu component, including shell-defined menu providers through a
compatibility adapter.

Sidebar popups and built-in selection lists close on an outside tap without
passing it to the terminal. Project/repository pickers and workspace/task name
dialogs use the same container and pinned Close control.

| Action | Option | Default | Runs |
|---|---|---|---|
| Pick/start a tmuxinator project | `@workbench-key-project` | unbound | Project picker |
| Open a temporary Git tool | `@workbench-key-inspect` | unbound | Task repository picker |
| Regenerate the tmuxinator pool | `@workbench-key-regen` | unbound | `tmux-agent-workbench projects rebuild` |
| Prompt for a new workspace | `@workbench-key-new` | unbound | Workspace name prompt |
| New isolated task in this workspace | `@workbench-key-task` | unbound | Task name popup |
| Toggle current-window Agent sidebar | `@workbench-key-sidebar` | `Tab` | Rust sidebar |
| Open Workbench menu | `@workbench-key-main-menu` | `m` | Create / Switch / Close / Layout / Extract / Host / resources |
| Open Workbench menu | `@workbench-key-mobile-menu` | `M-t` | Same Workbench menu |
| Mark current pane | `@workbench-key-pane-mark` | `M-m` | tmux pane mark |
| Open Agent commands | `@workbench-key-agent-menu` | `M-a` | Agent menu |
| Toggle all Agent sidebars | `@workbench-key-sidebar-all` | unbound | Rust sidebar |
| Pick any session by attention | `@workbench-key-session` | unbound | session picker |
| Pick any detected Agent | `@workbench-key-agent` | unbound | Agent picker |
| Jump to next unseen attention | `@workbench-key-attention` | unbound | attention queue |

The Agent sidebar/session/Agent/attention actions belong to layer 1 and do not
depend on the git-worktree layer. Regenerate/new/task require layer 2. The old `@workbench-key-promote` option
also opens the task-name popup for compatibility. Their
global options remain available for users who prefer direct prefix shortcuts;
the default avoids claiming memorable tmux keys for infrequent operations.

**Check for collisions before trusting any default, including these ones** —
a key that's free in your `tmux.conf` text can still be silently claimed by
a plugin loaded later via TPM (this exact thing happened choosing these
defaults: plain `g` looked free in the config file but `tmux-sessionist`
grabs it at load time). Verify with the *live*, post-plugin-load table, not
just the file:

```sh
tmux list-keys -T prefix | grep -E '(^| )(m|M-a|M-m|M-t|Tab)( |$)'
```

To rebind, set the option **before** the plugin loads (add it above
`@tpm_plugins` in `tmux.conf`, or set it and reload the plugin), e.g.:

```tmux
set -g @workbench-key-inspect 'g'
set -g @workbench-key-regen 'M-r'
set -g @workbench-key-new 'n'
set -g @workbench-key-task 'M-p'
```

Then `prefix+I` (or `tmux source-file ~/.tmux.conf` followed by re-running
the plugin script) to re-bind with the new key.

## Configuration

Read once at plugin-load time. Each option is bridged to a same-shaped
`WORKBENCH_*` environment variable **only if you actually set it** — if you
don't, the underlying scripts fall back to their own built-in default, so
"unset" and "set to the default value" behave identically.

| Option | Bridged env var | Default | Effect |
|---|---|---|---|
| `@workbench-agent` | `WORKBENCH_AGENT` | `claude` | Selects the CLI for managed tasks. Choices include `claude`, `codex`, `traex`, `agy` and `opencode`. |
| `@workbench-git-tool` | `WORKBENCH_GIT_TOOL` | `tig` | Git TUI opened on demand in a temporary popup (e.g. `lazygit`). |
| `@workbench-code-root` | `WORKBENCH_CODE_ROOT` | `~/Code` | Root of your persistent repo checkouts. Layer 2 looks here to resolve a short repo name (`tmux-agent-workbench add web-app`) to its main checkout. |
| `@workbench-workspace-root` | `WORKBENCH_WORKSPACE_ROOT` | `~/Workspace` | Workspace directions; task checkouts live at `<direction>/tasks/<task>/<repo>`. Legacy workspaces reopen as one existing task. |
| `@workbench-disable-git` | — (checked directly, not bridged) | unset | Set to `1` to skip loading layer 2 (`git/workbench-git.tmux`) entirely. |

```tmux
set -g @workbench-agent 'codex'
set -g @workbench-git-tool 'lazygit'
set -g @workbench-code-root '~/Code'
set -g @workbench-workspace-root '~/Workspace'
```

### Attention v2

The Rust engine reads
`$XDG_CONFIG_HOME/tmux-agent-workbench/config.toml` (normally
`~/.config/tmux-agent-workbench/config.toml`). Unknown keys and invalid values
are rejected. `tmux-agent-workbench config check` validates the file and every
per-Agent manifest override; `tmux-agent-workbench reload` swaps a completely
validated replacement into the running daemon and retains the previous config
if validation fails.

```toml
[ui]
language = "auto" # auto follows the OS; e.g. zh-CN, en-US, ja-JP

[detection]
process_interval_ms = 1000
active_capture_interval_ms = 500
idle_capture_interval_ms = 2000
# Opt in to fewer background processes when every live agent is idle.
# low_process_churn = true
capture_lines = 40
capture_bytes = 65536
stale_grace_ms = 3000

[sidebar]
width = 26
min_width = 18
max_width = 64
main_min_width = 80
position = "left"
auto_create = true
agent_sort = "grouped" # grouped or prioritized

# Optional: enable automatic splitting (defaults: five tasks and semantic grouping).
# [auto_split]
# enabled = true
# threshold = 5
# strategy = "semantic"

[notifications]
enabled = true # native desktop alerts and their click actions
sound = true # Workbench/OpenPeon sound on the rendering host
style = "overlay" # overlay or system; Linux uses notify-send
volume = 1.0
no_repeat = true
mute_done = false
mute_request = false

[openpeon]
# packs_dir = "/path/to/packs" # default: ~/.openpeon/packs
# active_pack = "my-pack"

[relay]
bind = "127.0.0.1"
port = 19999
```

For a Web-only workflow, set both `enabled = false` and `sound = false` in
`[notifications]`. Run `tmux-agent-workbench config check` and
`tmux-agent-workbench reload` on each tmux server where you want the daemon to
apply it. Restore the previous values and reload to turn native alerts back
on. Both settings default to `true` when omitted.

`enabled = false` stops the daemon from showing or forwarding desktop alerts
through the SSH client or legacy notification relay. The receiving client or
relay also reads its own machine's config at delivery time, including on a live
connection from an older host. Use `sound = false` on each host that plays
Workbench sounds, including a relay receiver when alerts remain enabled.
The current SSH client, macOS overlay, Linux desktop action, and relay handlers
check the setting when clicked. Toasts already posted by the Windows companion
or older builds may still have their original actions. If both ends of a
connection predate the checks, update the sender or receiver to apply the
preference there.

Workbench Web completion notifications and push subscriptions have their own
settings. Agent hooks, attention, Kanban tasks, confirmations, and message
delivery remain available with native alerts off. Standalone notification
tools such as Peon Ping use their own configuration.

Sidebars share one core-maintained inventory, including team information,
session branches, visibility and appearance. Routine inventory queries are
limited to one per second by the core, regardless of sidebar count; concurrent
interactive refresh requests are coalesced. If that inventory is temporarily
unavailable, sidebars retain the last frame while the core retries. Agent screen
sampling and explicit user actions have their own cadence.

With `low_process_churn = true`, lifecycle hooks and user-driven focus changes
wake detection promptly. While all agents are idle, panes in attached sessions
share one foreground probe at the configured idle interval (two seconds by
default). The same probe supplies focus, sidebar inventory and palette changes;
sidebars normally render these within one more refresh. Hookless background
screen changes are sampled less frequently, with an interval of at least five
seconds per idle agent. Background process discovery falls back to at least 20
seconds; foreground command and topology changes trigger discovery sooner.
Intervals are scheduling targets and can be longer on a busy machine. Unknown
or active agents retain the regular detection cadence. Alternatively, create the empty file
`$XDG_CONFIG_HOME/tmux-agent-workbench/enable-low-process-churn` to opt in
without modifying TOML. Older binaries ignore the file, so rollback remains
safe. To restore normal intervals, set the option to `false` and remove the
marker file if present; restart sidebars after changing the setting.

Managed directions keep their agents together under a direction expert. Legacy
automatic direction splitting is disabled by default. When enabled for an
unmanaged direction, a task's
own agent chooses its direction by meaning, using existing direction names and
task titles. `title set` counts distinct windows with live local agents in the
selected direction. Five tasks fit by default. If another placement would
exceed that limit, Workbench leaves the caller in its current window and queues
the request for one machine-wide Codex manager session. A global XDG state lock
serializes manager creation and ticket submission across tmux servers; the
manager session lives in a reserved tmux session and processes tickets in its
persistent Codex conversation. Callers must not start another worker or move
windows themselves. The manager handles one exact source session at a time and
its scoped apply preserves unrelated directions, non-agent windows, team
windows, the personal assistant, panes, clients, and manually marked focus
windows. The manager session is excluded from task capacity and protected from
reorganisation plans. Its Codex sandbox is `danger-full-access` so it can read
Workbench state and control local tmux sockets; the configured approval policy
is unchanged.

After the manager finishes, the caller chooses an appropriate child direction
and retries placement. Unrelated full directions do not trigger work. If the
tasks cannot be split confidently or the manager cannot start, the caller stays
in its current window and continues its task. A task started inside an already
full direction can temporarily bring that direction above the limit.

`tmux-agent-workbench auto-split status` shows pending tickets and manager
session status. Tickets remain pending until the manager settles them; a
repeated placement request requeues the same active manager ticket instead of
creating another manager. The manager checks the exact ticket ID before acting,
so duplicate queue deliveries are harmless. After fixing the cause of a failed
or unavailable ticket, reopen only that ticket with
`tmux-agent-workbench auto-split retry --ticket <id>`, then retry placement.
Unchanged failures use the normal retry backoff.
Tickets created by older releases keep their original worker ownership and are
not transferred automatically. After confirming that the old worker stopped,
settle one with
`tmux-agent-workbench auto-split finish --ticket <id> --result failed`; the next
placement attempt can then use the singleton manager.

On macOS, clicking an overlay resolves the tmux client attached to the target
session, focuses its exact iTerm2 or Terminal TTY/tab, and then selects the
target window and pane. If no matching attached client exists, Workbench falls
back to the most recently active client and activates the terminal application.

The layout controller also honors the established tmux options
`@sidebar_width`, `@sidebar_position`, `@sidebar_auto_create`,
`@sidebar_min_width`, `@sidebar_max_width`, and
`@sidebar_main_min_width`. Explicit tmux values win over seeded config values.
All attention bindings can be changed with `@workbench-key-sidebar`,
`@workbench-key-sidebar-all`, `@workbench-key-session`,
`@workbench-key-agent`, and `@workbench-key-attention` before the plugin loads.

Dragging the sidebar border updates the preferred width for this tmux server.
Each window reserves room for its own main pane. To start at 48 columns after
a server restart, set `width = 48` under `[sidebar]` in `config.toml`.

The Agents toolbar uses one row. Click an icon or use its shortcut.

| Control | Shortcut | Action |
| --- | --- | --- |
| Filters | `f` | Select states and tags. With nothing selected, all are shown. Use Show all for states or Reset for tags. |
| Sort and groups | `g` | Sort by tag or priority. Expand or collapse one group or all groups. |
| Search | `/` | Search pins and list rows by title, session, tag, CLI or pane ID. Enter hides the field and keeps the query. Esc or × clears it. |
| Notifications | `b` | Review unseen events on this server. Clear all acknowledges the displayed events. |
| Kanban | `K` | Open the board. |
| Create | `+` | Open the creation menu. |

Click the same menu icon again or press Esc to dismiss it. Click a different
icon to switch menus. Press `!` in the list to reset search, tags and states.
Group folds, the pinned area and team expansion are shared within a tmux
server. Returning to a window reloads those choices even when focus remains
in the main pane. Other windows keep their current rendering until activated.
Search and filters stay local to each sidebar.

The tmux sidebar reads the current server's snapshot. Web machine selection,
cross-machine layout and browser-local drafts belong to the Web client.

The sidebar switches between Agents, Tasks and Sessions from the current tmux server.
Click the first Powerline segment or press `Tab` to switch views. The adjacent
pinned count opens the pinned menu for the current view; the sort and global
menu segments are also touchable. Pinned cards stay just below the bar. Select
an Agent or session and press `p`, or use its item menu, to pin or unpin it.
In Sessions, tap the pin icon at the right of a row to toggle its pin.
Press `1`–`9` to open the first nine pins directly, or `0` to browse all pins
with the arrow keys, Home/End, the wheel and Enter. Press `P` to collapse or
restore the pinned area. Each view has its own pins. Pinned Agents appear once.
On normal screens the pinned area uses up to one third of the available height,
with independent scrolling so ordinary rows stay accessible.

Window-scoped `@agent_focus` markers follow Agent window moves, and session pins
use a session-scoped `@workbench_session_focus` marker. Legacy personal-assistant
pinning is available with `[sidebar] personal_assistant = true`. The view and sort selection are
remembered across sidebars. Agents can be sorted by `grouped` (stable
session/window/pane order) or `prioritized` (blocked > done > working > idle >
unknown). Sessions can be sorted by name or priority. Press `d` to toggle
more detail, including Agent kind, human-readable window/pane indices, process id, state source, hook
health, and matched rule. Click an item or use the arrow keys to select it.

Use **Create → New Direction** in tmux or **New Direction** in Workbench Web to
open a new session with an Owner. **Add Executor** appears inside a managed
direction. In tmux, enter the name and, for an Executor, an optional initial
task in the status line. Adopt an existing session with
`tmux-agent-workbench direction ensure --session '$1'`, using its tmux session
ID. Workbench inserts the Owner as the first window and groups the other agents
under it, including agents started manually. Expand the Owner to see its
Executors. Their windows can still be opened and pinned individually.

Experts and subagents can see the current roster with
`tmux-agent-workbench direction status`. An expert can create a titled subagent
with `direction spawn --title '<task title>' --message '…'` or give an existing
subagent a new title and assignment with
`direction assign --pane %123 --title '<task title>' --message '…'`.
A subagent can leave a closing report with `direction report --message '…'`.
Workbench keeps the latest draft per executor and delivers it to the live
Owner's Codex thread when that executor's turn finishes.

For a decision a user needs to make, use
`tmux-agent-workbench direction confirmations request --title 'Decision' --message 'Context and question'`.
The Workbench Web conversation header opens the confirmations board for that
Agent. A direction owner sees requests from the direction, and a pane team's
owner also sees requests from its workers. The requester and owners share
the answer and the delivery status. Agents can find an item with
`tmux-agent-workbench direction confirmations list` and record the user's
answer with `tmux-agent-workbench direction confirmations resolve --id ID --message 'Answer'`.

Mouse hover previews an item and keeps the current selection. Press Enter or
click the selected item to focus its pane. This also applies to pinned cards.
The bar on the left spans both lines of the foreground Agent's card and uses
its status color. It stays with the Agent when the sidebar receives focus.
`m` or right-click opens session/agent actions. The top row opens the tmuxinator-project picker and
the global action menu. In responsive popup mode, `Escape`, `Ctrl-C`, and
`Ctrl-D` close the popup; the footer and global menu also expose a mouse-driven
close action. Those exit keys are popup-only and do not terminate a persistent
sidebar pane. The popup closes when navigation to an activated session or Agent
succeeds.

Agent cards show the agent thread-name on the first line. For Codex sessions
without hook metadata, Workbench reads the thread title from the Codex terminal
title; it then falls back to a meaningful tmux window title and the tmux session
name. This keeps several unnamed task windows in one direction distinguishable
without displaying generic titles such as `zsh`.
The second line shows task progress (when available), workspace session name,
status, and agent type. Grouped mode shows the session name once above its
agents; prioritized mode keeps it on each agent card, so
parallel tasks within one direction remain distinguishable. Both lines are
clickable, and long Chinese titles truncate to their actual terminal width.

Pane Teams appear as a single task, collapsed by default. The lead row shows
worker count and `!N` / `✓N` for blocked / done workers, including when the
team is collapsed. Its status color and agent type follow the lead agent. Press Space or
Left/Right on the lead, or click its arrow,
to collapse or expand the indented workers. Press Enter or click again on a
selected worker to focus its pane. A worker card shows its task title, then its member name and
status. An explicit received new-task message takes precedence over the agent
thread title; the original brief and member name are fallbacks. Priority sorting
keeps the team together and uses its most
urgent member. Live membership requires matching pane markers and agent-team
state for the same window and tmux socket; uncertain members remain separate.
Retained snapshots of stopped workers stay hidden after the lead exits when
their team state still identifies them. Expansion is local to the open sidebar.

In the grouped Agents view, click a folder or press Enter or Space to toggle it.
Left and Right collapse and expand. The folder total counts matching cards.
Colored counts show blocked, done, working and background activity. Use
`⋯`, right-click or `m` to expand only that folder, change all folders or
inspect a status. Search has its own temporary folds. Other windows read
saved folds when they return to the foreground.

With focus in the sidebar, press `?` for the complete centered shortcut card.
The everyday keys are plain letters: `i` opens a temporary Git tool, `d` toggles details,
`n` jumps to attention, and `s`/`a` open pickers. Heavier mutating actions use
uppercase: `N` picks/starts a tmuxinator project, `W` creates a workspace, `T`
creates a task in the selected session, and `R` rebuilds generated projects. `m` opens the
row menu. The Sidebar icon opens Sidebar actions; the Workbench menu groups
Create, Switch, Close and Layout around Agent and tmux objects.

The daemon publishes `@workbench_window_state` and
`@workbench_window_label` as window-scoped tmux options for status themes.
They aggregate Agents in that window using `blocked > working > unseen done >
idle`; both options are unset when the window has no Agent. This keeps process
detection in Workbench while allowing a theme to render a lightweight current-
window badge without polling or screen scraping.

When `tmux-adaptive-theme` is present, the plugin registers those values through
the theme's generic `@adaptive_context_*` interface. Agent Status opens the active agent's command menu. From a shell pane, it
focuses the most recently used interactive agent in the same window first;
without a remembered target, multiple agents appear in a single chooser.
The usage suffix has a separate click target for its usage menu. Windows
without an interactive agent hide this capsule. Separators and empty status
space have no click action. Usage shows the selected provider's remaining
quota and token totals from the local cached usage data; its existing compact-
width policy remains unchanged.

Host metrics are enabled by default in the adaptive theme Host capsule. The
resource capsule starts in Compact mode (CPU and memory); clicking it opens a
menu for Standard (also disk), Full (also upload/download), or btop. Workbench
owns sampling, caching, width defaults and the menu action. Set
`@workbench-host-metrics off` to disable them. See [host metrics](docs/host-metrics.md)
for mode selection, platform support and the standalone CLI.

Session/Sidebar and tmux controls form the left group, followed by window
labels. By default, the left accent is the Session control and the left neutral
buttons are Workbench then Quick Agent (`+`). The right neutral order is Extract,
CPU, time, date, battery and Host; Agent status is in the right accent. Host
remains neutral. These four regions can be ordered independently; see
[custom status-bar layout](#custom-status-bar-layout).
Workbench opens the same menu as `m` and `M-t`; Extract has its own button and
remains in the menu. Agent status opens Agent commands as `M-a`. The session label performs the
same responsive Sidebar toggle as `Tab`.
Prefix remains available through the keyboard. Workbench owns their ranges and behavior;
the adaptive theme owns their placement, separators, and colors.
The Host segment is a separate clickable range: it launches the existing
`ssh-connect` effective inventory as a tmux menu; choosing a Host opens a new
window and connects there. Host filtering and SSH behavior remain owned by the
dotfiles command rather than duplicated in Workbench.

### Custom status-bar layout

When [tmux-adaptive-theme](https://github.com/lukewang1024/tmux-adaptive-theme)
is installed, set the four order options in `.tmux.conf` to choose each region's
contents and order. Lists are space-separated. Built-in items are `session` on
the left and `context`, `cpu`, `time`, `date`, `battery` and `host` on the
right. Workbench registers the semantic action IDs `workbench_menu`,
`workbench_quick_agent` and `workbench_extract`; place an action with
`action:<id>`.

This reproduces Workbench's defaults:

```tmux
set -g @adaptive_status_left_accent_order "session"
set -g @adaptive_status_left_neutral_order "action:workbench_menu action:workbench_quick_agent"
set -g @adaptive_status_right_accent_order "context"
set -g @adaptive_status_right_neutral_order "action:workbench_extract cpu time date battery host"
```

The left accent renders before the left neutral region. On the right, neutral
renders before accent, with accent at the outer edge. The theme omits hidden
items and their separators; a region disappears when all its items are hidden.
To hide a Workbench action, set its `@adaptive_action_<id>_visible` option to a
tmux format that evaluates to `0`. Reapply `tmux-adaptive-theme.tmux` after
changing the order options in a running server.

The Workbench menu opens from the left status-bar control or `m` / `M-t`.
Create first offers Agent, Pane, Window and Session; Agent opens Quick create
and each installed Coding Agent. Window creates a window directly, or offers
new-window and VS Code choices when VS Code is available. Switch and Close each
list Agent, Window, Pane and Session;
Close confirms its target. Layout contains pane arrangements. Extract is in the menu and has its
own status-bar button. Detach, Host / SSH and CPU / resources remain available.
The `+` shortcut opens Create. In a managed direction it offers Add Executor.
Use **Agent → Quick create** to reuse the last successful Agent setup.
The Sidebar icon opens Sidebar actions.

Switch Window lists only the source Session's windows; Switch Pane lists only
its Window's panes. Sessions and running Agents have separate server-wide views.
The shared custom menu uses Sidebar's bordered popup and two-line title/context
rows, with search, paging, and full-width Back and Close rows. The popup caps its size at
96 columns by 40 rows and uses all available space on very small screens. Labels
use available cells without ellipses. Selection happens on release; dragging
scrolls without activating. Back restores the originating Sidebar or Workbench
menu. Wheel scrolling, touch, keyboard navigation and refresh positioning share
one list component across Sidebar and filtered views. New Session prompts for a
name, starts in the source pane's directory, and switches only the invoking
client.
Selecting an agent opens one configuration panel. Codex recommendations are
loaded dynamically from the active agent-team recommendation cache. The menu shows
all distinct scenarios in cache order and keeps the newest numeric model
version in each category. Agent-team calculates choices from the available
benchmark data. The first eight scenarios have
numeric shortcuts; additional scenarios remain available through navigation or
mouse. When recommendations exist, the first one is selected on entry. The
Codex defaults choice remains available regardless of recommendations. Trae
keeps its daily, hard and batch scenes. All
tools expose Single/Team and, for Team, Native/tmux choices in the same panel.
The Codex Speed selector offers Fast and Ultra Fast, with Fast selected by
default. Changing the recommendation preserves the speed selection.
Update agent-team to a version that supports `start codex --speed` when
deploying these Workbench launch options.

The panel previews the selected model and effort from the recommendation cache; it
does not query a model catalog. Opening Create Agent → Codex prepares the cache
once, with asynchronous daily refresh after the first successful fetch. Workbench
does not duplicate model configuration; agent-team resolves recommendation IDs
and uses Codex defaults when no recommendation is selected. An unknown explicit
ID fails instead of silently changing the selected model.

```sh
agent start codex --recommendation <ID>
agent start codex --recommendation <ID> --team
agent start codex --recommendation <ID> --team --tmux
agent start codex --team
agent start traex --scene daily
agent start claude
agent start opencode --team
```

Dynamic Codex recommendation rows use numbered shortcuts. TraeX uses
its native CLI for ordinary single sessions. Use `d/h/b` to pick a scene,
`s/t` for mode and `n/m` for Native/tmux. Choose Fast with `f` or Ultra Fast
with `u`. Quick Agent remembers model and speed choices.

New Codex, TraeX, Claude Code and Antigravity Agents inherit the machine mode, initially YOLO. This skips tool
approvals and permits unrestricted command execution. Only use it with
trusted work. Use **Settings → Agent defaults** to select one CLI per
machine and choose CLI default, Ask when needed, Auto approval or YOLO.
Each CLI column in the dispatch matrix can override that choice or restore
inheritance. OpenCode accepts Auto and CLI default. Other machine modes fall
back to CLI default for OpenCode. Pi and DeepSeek Harness manage their own
permissions. Ask and Auto use the CLI’s own approval controls. Use `p` in the launch menu
for a one-time override. Running conversations retain their permissions.

Single and native Team open one new window; pane Team lets `agent-team` create
its own window, with no launcher pane left behind. Presentation is chosen at
launch and never mixed mid-session.

The Agent menu includes **Usage summary** (`u`) to open plan limits and token
usage for its current CLI, including when the narrow status bar hides the usage
badge. Codex labels this **Usage & reset cards** when the `codex-reset-card`
skill is installed. Its Usage menu offers **Schedule card · 5 min before expiry**
and **View / adjust scheduled tasks**. These prefill complete requests for that
skill in the opening Codex pane; press Enter to submit. Scheduling chooses the
earliest-expiring available card and reuses an existing task for that card.
The skill owns persistent scheduling and redemption receipts.
The Host menu shows the current machine's hostname above its SSH destinations.

The Agent menu belongs to the pane from which it was opened. It identifies the
live foreground CLI from its process ancestry and offers provider-specific
commands: goal, side question and Codex Fast where supported.
Installed `grill-me` and `handoff` skills are pinned alongside them. Planning,
compaction, session branching, status, configuration and Botmux live under
**More**. Shells, background or
noninteractive agents, approval prompts, unknown states, and tmux copy mode do
not receive slash commands. Working agents get only documented busy-safe
shortcuts. Commands **prefill without Enter** and do not erase an existing
draft; review the input in the CLI before submitting. Replacing the process
invalidates an open menu's callbacks. Reopening the menu rechecks status.

For pane teams, **Team members & progress** shows roles and member-reported
status from `agent-team`, lets you focus any live member, and restores the
main-vertical layout (`prefix Alt+4`). Native subagents remain managed inside
the coding CLI. The status bar and `prefix+m` / `prefix+M-t` share the
Workbench menu and custom menu component, including touch behavior and
small-screen pagination.
See [menu design and validation](docs/menus.md) for the interaction map and
capability boundaries.

`tmux-agent-workbench menu` and `prefix+m` / `prefix+M-t` open the unified
Workbench menu. Each submenu returns to that menu. The source pane and client
may also be supplied explicitly with `--pane` and `--client`.

Status-bar menus open after `MouseUp`. Workbench, Host, Agent, Usage, Resources
and Sidebar menus all use the same Menu model. Menus have two-row buttons and a
content-sized popup capped at 60 columns. Menus share Sidebar's wheel/drag,
keyboard and release handling; held presses never open the next menu early.
Wheel moves the selection even when the list fits, and scrolls to keep it visible.
Hover highlights both entries and pinned controls. Back/Close and Launch remain
visible on short screens. Information and blank taps inside the menu leave it
open. Clicking the muted backdrop closes on release without clicking through;
outside hover, wheel and drags leave it open. Escape or Close also dismisses it.
Context menus dismiss when the terminal viewport changes; the scoped lists
retain their search and resize behavior.
Long Host/member lists remain scrollable
after their shortcut keys run out.

Set `@workbench-usage-source` to `codex`, `claude`, `trae`, or `opencode`
(default `codex`). Set `@workbench-usage off` before the plugin loads to omit
the usage suffix while retaining the Agent Status capsule and focus behavior.

The compact quota row displays the backend-reported plan type alongside the
remaining quota and reset time. Reset cards show the available count and the
nearest known expiry. No subscription multiplier is inferred from the plan name.

Usage refreshes in the background every ten minutes while the status bar is
rendering. Choose **Refresh now** (`r`) in the Usage menu to bypass the cache.
Codex plan limits come from `account/rateLimits/read` via `codex app-server`,
not session logs; this requires `codex` and Python 3 on the tmux server's PATH.
All windows share the cache under `$XDG_STATE_HOME/tmux-agent-workbench/usage`.
Failed quota requests retain the last successful reading with a `(stale)` label
in the Usage menu. Requests time out after twenty seconds.

Per-Agent manifest overrides live at
`$XDG_CONFIG_HOME/tmux-agent-workbench/manifests/{codex,claude,trae,opencode}.toml`.
One local file replaces that Agent's whole bundled manifest; Workbench does not
download rules. See [the accepted v2 specification](docs/attention-v2.md) for
the version-1 matcher and state semantics.

### Attention commands

```sh
tmux-agent-workbench daemon ensure|status|stop
tmux-agent-workbench daemon ensure --all
tmux-agent-workbench snapshot --json
tmux-agent-workbench resurrect save|restore
tmux-agent-workbench agent explain %3 [--show-content]
tmux-agent-workbench metadata report --pane %3 --label build --ttl-ms 5000
tmux-agent-workbench config check
tmux-agent-workbench reload
tmux-agent-workbench doctor
```

`daemon ensure` also hands off outdated resident sidebar processes for its
tmux server. `--all` discovers running servers in the current runtime directory,
so the installer can complete the handoff from a shell outside tmux. With no
running servers it is a no-op; it never creates a tmux session.

`resurrect save|restore` is the all-in-one assistant session layer for this
plugin. Snapshot saving accepts both legacy tmux layouts and tmux 3.8 JSON
layouts, removes ephemeral sidebars, and writes a legacy layout that tmux can
restore across versions. Invalid conversions leave the original snapshot intact.
It composes with `tmux-resurrect` and `tmux-continuum`, preserves the
existing `assistant-sessions.json` data, restores Claude, Codex, OpenCode,
Copilot, Pi, Oh My Pi, and Grok sessions, and uses Workbench's native hooks for
Claude, Codex, OpenCode, and TraeX. No separate assistant-resurrect TPM entry
is needed. The session adapters and their compatibility tests are maintained by
Workbench; see [assistant session persistence](docs/assistant-sessions.md) for
the supported formats, legacy options, and session-less relaunch controls.

Pane teams are saved as a group and rebound to the restored panes before their
sessions resume. This requires an `agent-team` version with `resume-pane` and
the original team state under `$XDG_STATE_HOME/agent-team`. Each member resumes
with its team instructions, model and permission options; saved prompts are not
replayed. A missing session ID, unsupported saved option, missing team state,
or an occupied target prevents that member or team from being resumed. Teams
do not automatically restart stopped members; a member without one unique
session remains unconfirmed and has no live pane. A verified lead remains a
team group even when no worker is running. Teams
saved before this feature have no team sidecar and cannot be reconstructed by
this mechanism. The team sidecar is private, stays in the resurrect folder, and
is bound to the exact snapshot and assistant session sidecars saved alongside
it. Selecting an older snapshot without its matching sidecars will not restore
it as a team. Capture a complete tmux-resurrect save (prefix then `Ctrl-s` with
the default bindings); the assistant-only `resurrect save` command is not a
replacement for saving the tmux layout.

Like Herdr, Workbench renders one state per Agent pane. Claude `/btw` and Codex
`/side` are classified from whichever thread is currently in the foreground;
main and side threads are not shown as separate rows.

Install the native lifecycle reporters explicitly after the binary is present:

```sh
tmux-agent-workbench hooks install all
tmux-agent-workbench hooks check all
```

Claude and TraeX JSON, Codex TOML, and the OpenCode XDG plugin are merged
idempotently. Existing hooks (including Peon Ping) and unknown settings are
preserved; `hooks remove` deletes only Workbench-owned entries. Hook processes
send only lifecycle metadata (event id, Agent/pane/session/process identity,
event type, timestamp, and reason category). They never scan transcripts or
deliver notifications. If the daemon socket is briefly unavailable, reports
are isolated by tmux server and spooled for at most 30 seconds.

There is one detached daemon per tmux server. It keeps scanning when every
sidebar is closed and exits when that server's socket disappears. Sidebar and
picker refreshes only read its versioned Unix-socket snapshot; they do not run
their own process scans, captures, or notifications.

Native hooks are the lifecycle authority: prompt/busy means working,
permission means blocked, and Stop/idle means done. A live Agent process exit
without Stop is the other authoritative completion source. Screen/title
matching remains a low-confidence estimate for hookless setups and lost-event
diagnosis; estimated transitions are dimmed and can never create attention or
notifications. Snapshot schema v1 keeps `base_state`/`display_state` and adds
`state_source`, `confidence`, `estimated_state`, and `hook_health`.

Codex automatic approval review displays as `working`, including when the pane
title says `Action Required`. The detector checks the live review overlay before
classifying that title. For hook-backed permission requests, the lifecycle state
is retained while the working display temporarily suppresses input attention;
a subsequent human approval prompt restores the blocked display and attention.

All outgoing channels use one notification pipeline: the state machine supplies
attention, `NotificationScheduler` rechecks it after one second, and
`NotificationPipeline` routes the resulting semantic event to a client or the
local/legacy-relay fallback. Automatic review suppression, cancellation,
expiration, and acceptance deduplication run before transport selection. A
channel switch cannot replay an accepted event. Client queues are revalidated
again before dequeue; obsolete relay retries are cancelled too. Restored
attention must agree with the reconciled live snapshot before it can notify.
Adapters handle platform rendering, framing, and transport retries only.

Workbench also consumes two non-lifecycle CESP signals without changing the
canonical pane state: `session.start` is silent on every channel, while native
failure events and failed `PostToolUse` payloads produce `task.error` through the
same pipeline without the attention debounce. The legacy HTTP relay protocol
continues to support only `task.complete` and `input.required`. Raw tool
payloads are inspected only inside the short-lived reporter and are never sent
to the daemon or persisted. OpenPeon categories are resolved from the active
pack, so a separate notification hook such as Peon Ping is not required.

### Workbench Web

Start the optional responsive PWA with `tmux-agent-workbench web serve` to
view running Agents, continue Codex sessions, open interactive tmux panes, and
connect multiple machines. The Web module uses Passkeys and can be installed
on Android from localhost over an SSH tunnel or from an HTTPS reverse proxy.
See [Workbench Web setup](docs/workbench-web.md).

### Workbench task Kanban

`tmux-agent-workbench kanban list` reads the local board on a standalone
installation or the gateway board when the CLI is running on a shared Tasks
connector.
Choose **Tasks** in Workbench Web's main navigation or in the tmux Sidebar
header. Both show the same pinned tasks and use the same sort preference.
Sort by task number or status priority, and use the status filters to narrow the list. In Web,
select a task to open its detail pane. In tmux, select it to open a detail
popup. The Kanban button at the top of each main view opens the board. In tmux,
`Shift+K` in the Sidebar also opens it.
The Inbox owner sees the whole board, a direction owner sees that direction's
cards, and a Window Subagent sees its assignments. Use `kanban show ID` to
read the task, history, and current revision. `kanban list --state review`
filters a column.

Bring cross-direction intake to Inbox in its conversation. Bring work for a
known direction to its Owner or Executor. The Owner reuses a matching card
or creates one for their direction. Executors update their assigned card and
bring separate requests to the Owner. Owners give instructions in the
direction or on the card. Executors report their results through the card or
`direction report`. Each Executor has one active task at a time.

1. For a request brought to Inbox, run
   `kanban create --title 'Title' --description 'Goal and acceptance' --source REQUEST_KEY`,
   then `kanban assign ID --revision REV --direction UUID`. Find the UUID with
   `kanban directions`. If no direction fits, create a direction on the
   chosen machine and wait for its Owner to appear in `kanban directions`.
   For a request brought to a direction Owner, `kanban create` sets the
   current direction as the Owner and puts the card in Todo.
   Handle small, bounded changes and quick checks directly in the conversation.
   Use a card for work that needs separate execution or acceptance and assign
   an Executor before starting. Use a stable `--source` to deduplicate retries
   within the direction.
2. Choose **Route task** in Workbench Web or use `kanban route` to preview
   and confirm a graded assignment.
   Use `kanban update ID --revision REV --state in-progress` when execution
   begins. Mark blockers with `--state blocked --note 'Blocker'` and submit
   results with `--note 'Evidence'`. Both updates
   notifies the Owner. An Executor can hold one open assignment, including
   while blocked or awaiting review.
3. The direction owner gives guidance with
   `kanban update ID --revision REV --note 'Guidance'`. This notifies the
   assigned Executor. Use `--state in-progress` with a note to return blocked
   work or a review to the Executor's Todo. Move work to review with
   `--state review --note 'Result under review'`. Close accepted work with
   `kanban update ID --revision REV --state done --note 'Verification'`. Add
   `--reflect` when the Executor should reflect and exit. The Executor
   records its reflection with `kanban retire ID --revision REV --note 'Reflection'`
   and ends its own session. A missing
   `delivery.queuedAt` on a non-null delivery is a pending notification.
   Use `kanban dispatch ID` to retry it.
4. Retrospective reads `kanban list --unreviewed`, opens the completed cards,
   and records a batch with `kanban retrospective --task ID --task ID --summary 'Lessons'`.
   `kanban retrospectives` shows the recorded batches.

Commands emit JSON. Inbox assigns backlog cards across directions. A direction
Owner creates cards for their own direction. Current task owners can write
progress, and the direction Owner owns review and closure. Each state-changing
command checks the revision it was given. A Workbench administrator can use
**Adjust status** in Web task details. The new state and reason are recorded
in the card's history and its Owner and Executor assignments are retained.

Use **Cancelled** when the work is withdrawn. A direction Owner can run
`kanban update ID --revision REV --state cancelled --note 'Reason'`. A Web
Owner can choose **Cancelled** under **Adjust status**, including for a backlog
card. Find these tasks in the Cancelled lane or with `kanban list --state cancelled`.
A cancelled card retains its history and relations. The Executor becomes
available for other work. Cancelled cards are excluded from completion, retrospective, and
acceptance-triggered session closure. Workbench sends a status update to
assignees. A notice already accepted by a recipient remains in its conversation.

Use **Reopen task** to return an owned card to **To do** or an unassigned card
to **Backlog**, with a reason. An owned card can also be reopened with
`kanban update ID --revision REV --state todo --note 'Reason'`. Reopening
retains the assignment and checks whether the Executor is available.

Upgrade the authoritative board host, its running Core daemon, and its Web
gateway before using Cancelled.
Existing connectors can still read the canonical JSON status and receive the
status notice. Update the connector CLI to accept `--state cancelled`.
Once the board has recorded a cancellation, including in history, an older Core
cannot read or write it. Keep a cancellation-aware Core available for rollbacks
and keep the current task data. Reload older browser tabs to display the new
lane. Browser and HTTP clients that render tasks can send
`X-Workbench-Task-States: 2` to opt in to receiving cancelled states.

#### Continue work from an earlier task

Owners start a new request with
`kanban intake --title 'Topic' --description 'Goal and acceptance' --request-id UUID`.
Intake checks titles, descriptions, and historical notes on visible current
and completed cards before creating a task. It ranks candidates by shared
terms and shows the matching fields, keywords, and an excerpt. A unique
exact title match includes the original Executor's availability. Matching
uses terms in the title and goal. Check alternate keywords when the same
work used different wording. Inspect the candidate
with `kanban show ID` and choose a clear match with
`kanban intake --task ID --revision REV --request-id UUID --description 'New scope and acceptance'`.
If none of the candidates fit, explicitly open a separate card with
`--separate`. Use `kanban search 'service or task title'` to check other terms,
or `kanban continue ID --revision REV --preview` for an exact card.
`starting` means Workbench opened a recovery pane and is waiting for the
original session to verify. Workbench can finish that request in the background
for two minutes. If the terminal still needs attention, inspect it and retry
with the original request ID and revision. Codex and TraeX reopen by exact session ID.
Native Antigravity sessions reopen the same provider conversation and keep
their Workbench task identity. Existing ACP sessions retain their original
transport and history when recovered as Executors. After an ACP session has
closed, `agy --conversation PROVIDER_UUID` can open its provider history in
the native terminal from the same workspace and account. Check the active
approval mode in that terminal before sending. Workbench task recovery still
uses the original ACP record. The task becomes active again only after
Workbench verifies the Executor and records the new instruction. A
`delivery-pending` response means the instruction is recorded and the
transport has yet to acknowledge it. Keep the original request ID and verify
an uncertain delivery before submitting any additional instruction.

When a named Codex conversation has no lifecycle binding yet, Workbench can
verify the resumed thread from its terminal title. Use Codex's `/title` picker
to include **Thread ID** as the last item after the app name and status.

When the original is busy, ambiguous, or its node is offline, inspect that
session before continuing. A recovery that exits leaves its pane available
for diagnosis. After fixing credentials or CLI support, close that failed
recovery pane and rerun the same request. If the preview explicitly returns
`unavailable`, launch a new Executor using the normal dispatch flow, verify
that it is idle, and add `--fallback-pane %PANE --fallback-thread UUID`.
Workbench records the replacement and the reason on the same card.

If `deliveryPending` persists, inspect the Executor's terminal and queue
before sending additional instructions. The Workbench message uses a single
delivery ID. An acknowledged retry returns the existing receipt. If a send
was attempted and its outcome is unknown, Workbench keeps the result pending
and suppresses automatic resubmission.

#### Executor dispatch tiers

Choose the tier for the card's next stage. Inbox can suggest a tier during
intake. The direction Owner confirms the tier and records the reason when
routing the task.

| Tier | Default Codex profile | Suitable work |
| --- | --- | --- |
| Luna | `gpt-6-luna` / medium / Standard | Read-only reconciliation or reporting with fixed inputs, steps, and acceptance. |
| Terra | `gpt-6.1-terra` / high / Standard | Bounded engineering with clear acceptance that requires technical judgment. |
| Sol | `gpt-6.2-sol` / high / Standard | Open-ended or cross-system decisions, architecture, and high-impact production, permission, security, or persistent-data changes. |

On the card, **Route task** checks the target Executor and lets the Owner
override the profile with a reason. For a new Executor, select a tier in the
launch form or run `direction spawn --owner --name NAME --dispatch-tier terra --dispatch-reason REASON --request-id UUID`.
The launch receipt records the recommendation and selection. Codex also verifies
its live configuration before the first instruction; if startup needs input,
resolve it in the retained Executor and run `direction finish-launch --pane PANE`.
Claude uses a startup reader when available to hold known expired logins for
`finish-launch`; unknown settings remain unverified. If the reader is unavailable,
Claude retains its existing launch path. TraeX 0.221.0 uses a verified empty
session and live readback when the matching reader is available. On Linux,
AGY 1.5.29 opens its native terminal for Owners and Executors. Workbench
checks the account, model and permission before sending the first message,
then records the receipt from the same native conversation. New native
sessions use the machine permission setting unless explicitly overridden.
Use **Terminal** to confirm a new workspace when prompted, handle native
tool approvals, and view complete tool output. If the launch is still
waiting after a workspace confirmation, retry it with `finish-launch`.
A known disagreement retains the launch. Fields the CLI does not expose remain
unknown. Formal native AGY startup requires a verified provider version and
reader. Other launch paths can report that first-turn settings are unverified.
If a supported CLI's current screen cannot be recognized safely, inspect its
retained terminal and use `finish-launch` after resolving the startup issue.
Other supported CLIs retain their existing
launch path and Workbench attempts to read their status after launch; their
first-turn configuration is unverified.
Unknown or unavailable fields are not inferred from the selected arguments.
Reuse the request ID when retrying the same launch. Wait until the Executor is idle before routing
the task. In a direction Owner pane, preview and confirm with the same card
revision and target thread.

When a launch includes a task but no tier, Workbench uses an isolated, tool-free
Luna medium Standard call to recommend one. This adds a model call and startup
latency. If grading is unavailable or the task lacks enough detail, choose a tier
explicitly and retry. Launches without a task use Terra until work is assigned.

For an older Web gateway that cannot provide a request ID, launch requests are
accepted into a retained starting pane while preparation runs in the background.
Identical requests for the same direction, node, name, task, role, and settings
reuse the launch while it is starting and for 30 seconds after delivery is
recorded complete. After that window, an identical request creates another
Executor. The old protocol cannot distinguish a retry from an intentional new
launch: an intentional repeat during the window reuses the earlier Executor,
while a later retry can create another. Inspect the original pane if the
response was lost. A request with an
uncertain delivery remains protected and requires inspection. If preparation
failed before Agent startup, fix its cause and retry the same request to reuse
the retained pane. For an uncertain startup, inspect its private
`legacy-launch.json` and `pending-launch.json`; after confirming nothing was
sent, use a new request ID or a different name. A starting pane is not proof
that its task has run. If it needs login or startup input, resolve it and run
`direction finish-launch --pane PANE`.
On older Web clients, open **Sessions** and select `Recovery PANE` for the
retained Executor's instructions. The recovery window does not send a task.
If the window cannot be created or its identity is uncertain, inspect the
original pane and launch record before retrying.

```sh
tmux-agent-workbench kanban route ID --revision REV --pane %123 \
  --tier terra --reason 'Acceptance is fixed' --preview
tmux-agent-workbench kanban route ID --revision REV --pane %123 \
  --expected-thread THREAD --tier terra --reason 'Acceptance is fixed' --request-id UUID
```

Use the preview's thread as `--expected-thread` when confirming. Reuse the
request ID if a reply is lost. `--action resume` records a new stage for the
current Executor, preserves the card status and delivery, and sends no new
notice. Assign and Reassign queue a new assignment notice.

Reassign requires the current Owner and Executor on the board node. Workbench
checks undelivered notices, open task confirmations and the current Executor's
live Codex queue and idle state before changing the assignment. The local
queue check requires the installed Web runtime and a Codex control socket.
An unavailable queue blocks reassignment. For an override, provide
`--cli`, `--model`, `--effort`, `--speed`, and `--override-reason` together.
An existing Codex session needs the **Current model name with reasoning
level** status-line item for Workbench to confirm its active profile.
A complete model-and-effort line without a speed suffix indicates Standard.
The `fast` and `ultrafast` suffixes identify the corresponding tiers.
Routing is blocked if the target's live status line cannot verify the profile.

In **Settings → Dispatch models**, select the execution machine and a tier
for a CLI. Review the current and proposed model, effort and speed, then save.
**Restore inheritance** removes the cell override when saved. CLI selection
and permissions are separate controls under **Agent defaults** on the same page.
Task overrides and group or scene rules take precedence. Existing sessions
are verified without changing their models. The column header reports first-task verification separately. A model can
be saved for a direct launch when the CLI accepts it. Automatic dispatch
still requires a supported startup reader and a verified receipt.

Use `tmux-agent-workbench dispatch-models --cli codex --tier terra` to
inspect the local tier before launching a new task window. Pass
`--dispatch-tier luna|terra|sol` immediately after the CLI in `agent open`
or `agent start`. Untiered interactive launches keep their usual defaults.

`kanban dispatch-policy` shows the underlying global defaults. A machine that owns
the board may override a tier in Workbench's existing `config.toml`.

```toml
[dispatch.sol]
cli = "codex"
model = "gpt-6.2-sol"
effort = "xhigh"
speed = "standard"
```

The board records the recommendation, observed profile, override reason,
and previous tier in card history. `kanban dispatch-stats` counts verified
dispatches by tier and profile and reports two rates for visible cards.

- `upgradeRate` divides upward recommended-tier changes (`tierUpgrades`) by
  dispatches with a recorded previous tier (`stageTransitions`).
- `reviewReturnRate` divides transitions from Review to Todo, In Progress,
  or Blocked (`reviewReturns`) by all transitions out of Review
  (`reviewExits`), including completion. A return signals possible rework.
  Older cards may lack a reason for the return, so the rate measures state
  changes. Use reason-coded events to measure actual rework.

Rates with a zero denominator are `null`. Use provider usage records to
measure token consumption separately.
Graded routing requires a capable Core and Connector on paired machines.
This version verifies Codex Executors. Legacy clients can continue using
`kanban delegate` and `kanban create --executor` for initial assignments.

#### Related tasks

Open a task card in Workbench Web to see its related tasks and jump to either
card. A Web Owner can search by title or task number, then add or remove a
relation from either card. Completed tasks can still be linked. If a related
card is deleted, its link becomes an unavailable entry that you can remove.

From the CLI, run `kanban relate ID TARGET` or add `--remove` to unlink an
existing pair. Both cards must be visible to your CLI role, and you must be
allowed to edit relations on the source card. Use `kanban show ID` to read
the relations. On a shared board, the gateway stores them even when a task's
assigned machine is offline. Updating the gateway enables Web editing.
Update a connector's CLI to edit relations from that machine.

#### Shared Tasks across paired machines

Use `--shared-tasks` when starting `tmux-agent-workbench web serve` on the machine
that owns the board. Use the same flag with `tmux-agent-workbench web node run`
on each upgraded, paired connector. The gateway stores the existing board and
keeps task numbers and URLs. Run Inbox and Retrospective on this gateway.
In Agents, the gateway shows one direction tree. Each Agent shows its machine,
and a paired Executor appears under the Owner of its task. An Executor that
ends its session remains in that group as Terminated. Sessions still show
each machine's tmux sessions.

- Inbox can discover paired directions with `kanban directions` and assign a
  card with `kanban assign ID --revision REV --direction UUID --node MACHINE`.
- An owner can find independent Executors with `kanban executors --node MACHINE`
  and add `--node MACHINE` to the graded routing command.
  The machine name comes from Workbench pairing. The pane is resolved on that
  machine and the saved assignment uses the Executor's verified thread.
- Owners and Executors use the same `kanban show` and `kanban update` commands
  on their machines. On a shared connector, those commands require the live
  gateway. The gateway host's tmux Sidebar and popup use the gateway board.
  A task-linked confirmation requested by either assignee can be
  opened and answered from the shared card while its machine is online.
- Existing cards and their history remain available on the gateway during a
  disconnect. A committed assignment remains pending until its destination
  accepts delivery. The gateway retries when the connector comes back.

### Client-aware SSH from Termux

Install the Termux:API Android app from the same signing source as Termux, then
install its CLI package and allow Android notification permission:

```sh
pkg install termux-api
tmux-agent-workbench client setup termux
termux-notification --title Test --content 'Workbench notification'
```

Use Workbench as the SSH entrypoint instead of attaching through plain `ssh`:

```sh
tmux-agent-workbench client attach devbox
tmux-agent-workbench client attach devbox --session my-task
```

The command keeps an authenticated control channel beside the interactive PTY.
Completion, input-required, and task-error events from the devbox are delivered
through `termux-notification`; tapping one brings Termux to the foreground and
uses that control channel to switch the attached remote tmux client to the
event's exact session, window, and pane. Closing the SSH attachment removes the
endpoint. No listening port, reverse tunnel, or third-party push provider is
required.

The same authenticated channel can open a web link on the invoking device:

```sh
tmux-agent-workbench client open-url --client /dev/pts/9 'https://example.com/?x=1&y=2'
```

Pass the actual `#{client_name}` from a tmux key binding. Routing uses that
client's exact authenticated attachment, so another phone or desktop viewing
the same session cannot receive the request. The client runs `termux-open-url`
on Android, `open` on macOS, `xdg-open` on Linux, or the Windows URL handler
through PowerShell in WSL. This works independently of the terminal emulator's
OSC extensions. Only HTTP and HTTPS URLs are accepted. POSIX helpers receive
the URL as one process argument; WSL uses a quoted PowerShell string literal.
The command returns the local helper's success or error.
Delivery is bounded and a timeout never retries an open automatically.

Both ends need the URL-opening capability. After updating a client, reconnect
its SSH attachment to advertise it; existing clients without the capability
receive a clear upgrade message rather than opening on the server. Compatible
clients negotiate a one-second control heartbeat for prompt explicit actions;
older clients retain the previous heartbeat interval. URL requests and results
are transient memory only and are not checkpointed or added to snapshots.

An established attachment stays connected when optional daemon updates fail.
If the daemon restarts or forgets a temporarily offline client, its next heartbeat
restores the live terminal's registration and binding. Optional failures are
recorded in the server's private Workbench daemon log instead of being printed
over the terminal. A superseded or closed terminal cannot reclaim a newer one.

Reconnects restore the last session, window, and pane for that device and
terminal. An explicit `--session` takes precedence. History lives in the target
tmux server, survives Workbench daemon restarts, and expires with that server;
closed panes fall back to their window, then session. Plain SSH can invoke
`tmux-agent-workbench client attach` on the server: without a client identity,
it uses the server's last detached target as a shared fallback. With no sessions,
the local entrypoint creates one.

### Attach to a Mac without running its SSH server

For a tmux host that cannot accept SSH, Workbench can keep a TLS connection from
the host back to a broker on the Devbox. The broker joins that stream to a phone
terminal that entered the Devbox through `ssh-connect --workbench`. The Mac
agent attaches a PTY to its existing tmux server; sessions remain on the Mac.
Install a Workbench build containing the `client stream` and `client route`
commands on the Devbox and Mac before configuring the route. The phone continues
to use its existing `ssh-connect --workbench` entry into the Devbox.
The phone-to-Devbox hop uses SSH as before. On the Mac, Workbench asks the
existing Machine Fabric Executor to maintain an SSH local forward to the
Devbox's loopback broker, then carries the terminal stream over TLS inside
that forward. This needs an outbound SSH client on the Mac; the Mac's SSHD
stays closed. It does not require a Machine Fabric binary change. Python 3.8 or
newer is required on the Devbox and Mac for the embedded standard-library TLS
and PTY helper.

Create a CA and server certificate on the Devbox, then copy the public CA
certificate and the target's mode-0600 pairing token to the Mac through a
trusted setup channel:

```sh
mkdir -p ~/.config/tmux-agent-workbench/remote-terminal
cd ~/.config/tmux-agent-workbench/remote-terminal
openssl req -x509 -newkey rsa:3072 -nodes -sha256 -days 3650 \
  -subj '/CN=workbench-relay-ca' -keyout ca.key -out ca.pem \
  -addext 'basicConstraints=critical,CA:TRUE' \
  -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -addext 'subjectKeyIdentifier=hash' \
  -addext 'authorityKeyIdentifier=keyid:always,issuer'
openssl req -new -newkey rsa:3072 -nodes -sha256 \
  -subj '/CN=workbench-relay' -keyout server.key -out server.csr
printf '%s\n' 'basicConstraints=critical,CA:FALSE' \
  'keyUsage=critical,digitalSignature,keyEncipherment' \
  'extendedKeyUsage=serverAuth' \
  'subjectKeyIdentifier=hash' \
  'authorityKeyIdentifier=keyid,issuer' \
  'subjectAltName=DNS:workbench-relay' > server.ext
openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial \
  -days 3650 -sha256 -extfile server.ext -out server.pem
chmod 600 ca.key server.key
```

On the Devbox, configure the broker on a loopback high port and generate a
random token. Keep the broker running under a user service or supervisor:

```sh
tmux-agent-workbench client stream server-configure \
  --bind 127.0.0.1:48765 \
  --certificate ~/.config/tmux-agent-workbench/remote-terminal/server.pem \
  --private-key ~/.config/tmux-agent-workbench/remote-terminal/server.key
tmux-agent-workbench client stream target-add MacBook-Pro \
  --endpoint 127.0.0.1:48765 --server-name workbench-relay \
  --ca-certificate ~/.config/tmux-agent-workbench/remote-terminal/ca.pem
tmux-agent-workbench client stream pair MacBook-Pro
tmux-agent-workbench client stream serve
```

On the Mac, install the matching token and CA file with mode `0600` for the
token, then configure the local forward. `client stream agent` uses the local
Machine Fabric CLI to call `tunnel.ensure` on the selected Mac Executor. Replace
`MF_EXECUTOR_ID` and `DEVBOX_SSH_ALIAS` with the values in the Mac's existing
Machine Fabric configuration. Include `~/.local/bin` and the Homebrew binary
directory in launchd's `PATH` so Workbench can find Machine Fabric and `tmux`
(`/opt/homebrew/bin` on Apple Silicon):

```sh
tmux-agent-workbench client stream target-add MacBook-Pro \
  --endpoint 127.0.0.1:48766 --server-name workbench-relay \
  --ca-certificate ~/.config/tmux-agent-workbench/remote-terminal/ca.pem \
  --token-file ~/.config/tmux-agent-workbench/remote-terminal/MacBook-Pro.token \
  --machine-fabric-executor MF_EXECUTOR_ID \
  --ssh-host DEVBOX_SSH_ALIAS \
  --forward-to 127.0.0.1:48765
tmux-agent-workbench client stream agent MacBook-Pro
```

Stop the managed SSH forward when the Mac agent should no longer reach the
broker:

```sh
tmux-agent-workbench client stream tunnel-stop MacBook-Pro
```

On the phone, add `Mac` to the existing `ssh-connect` host inventory and map
that alias to the Devbox route. Use the Devbox SSH alias already present in the
phone's `ssh-connect` inventory in place of `DEVBOX_SSH_ALIAS`:

```sh
tmux-agent-workbench client route add Mac --via DEVBOX_SSH_ALIAS --target MacBook-Pro
ssh-connect --workbench
```

The route record is stored under `$XDG_CONFIG_HOME/tmux-agent-workbench` with
mode `0600`. The broker authenticates each target with a random per-target
token, verifies TLS against the configured CA, and relays separate input and
output streams. The existing Devbox SSH login remains the phone's entrypoint;
the Mac has no SSH listener, and the broker stays bound to Devbox loopback
behind the Machine Fabric SSH local forward.

When the Devbox's release-managed core does not yet include `client stream`, a
route can select a local core only for that alias. Stage an executable on the
Devbox and pass its absolute Devbox path when adding the Mac route:

```sh
tmux-agent-workbench client route add Mac \
  --via DEVBOX_SSH_ALIAS --target MacBook-Pro \
  --remote-core /home/USER/.local/bin/tmux-agent-workbench-core-mac-route-local
```

The Mac route executes that absolute binary path directly on the Devbox. Other
routes continue to use the normal `tmux-agent-workbench` launcher and the
release-managed core.

Each terminal attachment has its own identifier and its own Mac PTY. Multiple
phones or terminal windows can attach at the same time; each attachment forwards
its own size changes to a separate tmux client, so tmux applies its normal
multi-client sizing behavior. The phone only routes its terminal through the
Devbox and does not speak this stream protocol directly, so protocol-only changes
do not require reinstalling the phone CLI. The `--remote-core` route option is
implemented by that CLI, so enabling this override requires a Termux build that
supports the option.

After responsive sidebar/zoom maintenance settles, Workbench refreshes the
client and sends one `SIGWINCH` to the active pane's foreground process group.
The same maintenance runs when the client switches sessions or windows.
If the window's recorded size and layout geometry disagree, maintenance reapplies
the recorded size and restores the original window sizing policy, so pane PTYs
receive the actual dimensions before the foreground process is notified.
This optional compatibility notification does not change terminal dimensions;
disable it with `set -g @workbench-attach-refresh off`. A signal being delivered
does not prove that an application's stale-rendering bug has been fixed.

Clients attached to the same tmux session share window selection and pane
dimensions. With `window-size latest`, the most recently active client determines
the window size; desktop navigation can therefore move and resize a phone's view.

Each local terminal has its own identity and attachment. Multiple Termux tabs
on the same phone can connect simultaneously. Reconnecting from the same
terminal replaces only that terminal's old remote client. A local terminal
lock prevents two Workbench connections from writing to the same terminal;
close the existing connection before starting another there. Notification
actions are scoped to the connection that received them.

Clients attached to the same tmux session still share its selected window.
Use `--session` with different sessions when independent navigation is needed.
This does not change tmux's shared pane layout or zoom semantics.

Upgrade the remote Workbench installation before upgrading clients: the Hello
message now includes an optional `terminal_id`. Updated servers accept older
clients without that field, but do not evict connections by device ID or infer
which old terminal they should replace. Older servers reject the new field;
the updated client cleans up that failed connection instead of falling back
to device-wide replacement. Both ends need updating for terminal-aware reconnects.

### Legacy SSH notification relay

Run one user-level listener on the laptop (under launchd, systemd --user, or a
terminal supervisor), then pair each SSH config host alias independently:

```sh
tmux-agent-workbench relay serve
tmux-agent-workbench relay pair devbox
tmux-agent-workbench relay doctor devbox
```

`pair` prints the required SSH stanza, for example
`RemoteForward 19999 localhost:19999`; it never edits `~/.ssh/config`.
`relay doctor` checks the alias and probes that reverse tunnel from the remote.
Use `relay rotate devbox` to atomically replace its token and
`relay revoke devbox` to remove the pairing. Tokens are stored mode 0600.
The listener accepts only authenticated CESP `task.complete` and
`input.required` events at `POST /v1/events`, with a 16 KiB limit and rate
limiting. Notification clicks map the stored remote id back to the SSH alias
and execute only Workbench's validated fixed focus command. On macOS the click
first focuses the interactive terminal tab running that SSH host, then switches
the matching remote tmux client to the exact target window and pane. Remote
arguments are POSIX-shell quoted before OpenSSH transports them, so opaque tmux
ids such as `$11` are not expanded by the remote login shell.

### Migration from tmux-agent-sidebar

Remove the old `tmux-agent-sidebar` TPM item, hook installer/updater calls,
hooks containing its path, and obsolete rich-UI options before enabling v2.
Do not load both plugins: Workbench refuses to create a second sidebar, and
`tmux-agent-workbench doctor` prints the remaining cleanup steps. V2 does not
modify Claude, Codex, Trae, or OpenCode hook/config files; optional metadata is
reported through the TTL-bound command above.

## Commands

### Public workflow API

All callers use `tmux-agent-workbench`. `pick project` opens the tmuxinator
project picker; `pick session` opens the running-session picker. The dispatcher
owns the mapping to private `wb-*` implementations. Legacy aliases only forward
to this public API and are retained for compatibility through 2.1.

### Layer 1 — repo-agnostic (`bin/`)

- **`tmux-agent-workbench agent open SESSION CWD TITLE CLI [PROMPT]`** opens
  a detached window and returns its pane ID. Check the pane before assigning
  work. Use `tmux-agent-workbench agent start CLI [PROMPT]` in an existing
  shell. Use `tmux-agent-workbench agent-permission --cli codex` to inspect the effective mode.
- **`tmux-agent-workbench agent start --managed`** — launches the current task's
  agent (`$WORKBENCH_AGENT` selects the CLI). New task
  windows launch this automatically. Agent/profile pane metadata supports handoff.
- **`tmux-agent-workbench inspect <path> [--git|--editor|--shell] [--pane|--web]`** — opens
  one temporary tool, in a popup by default or a supporting pane with `--pane`.
  A file path opens that file in `$VISUAL` / `$EDITOR` (falling back to Neovim or
  Vim); directories default to the Git tool. For example,
  `tmux-agent-workbench inspect ./README.md --pane` previews the file on the right.
  To run a particular tool, use
  `tmux-agent-workbench inspect <directory> [--pane|--web] -- <argv...>`, for example
  `tmux-agent-workbench inspect . --pane -- lazygit` or
  `tmux-agent-workbench inspect . --pane -- less build.log`. Arguments after `--`
  are passed literally; use an explicit `sh -c '...'` for shell syntax. This
  command form cannot be combined with `--git`, `--editor`, or `--shell`.
  Use a popup for a quick interaction and a pane for human input, side-by-side
  reading, or temporary log observation and debugging. For a password or login
  prompt, identify or focus the returned pane so the user can type there.
  `tmux-agent-workbench inspect . --web -- ./verify.sh` runs the script in a
  tmux pane and shows the same pane in the current Web conversation's right
  panel. On a phone, open the right panel from the conversation header.
  Enable input before typing. For secrets, use a script that disables terminal
  echo while reading the input.
  Panes use `main-vertical`: the main pane stays on the left and supporting panes
  share the right column's height, preserving the sidebar. Exit the tool to close
  its pane and rebalance the remaining tools. A manually changed layout is kept.
  It creates no persistent inspection window. Legacy
  `--focus`/`--force` flags are accepted without recreating inspection windows.
- **`tmux-agent-workbench pick repo [--git|--editor|--shell]`** — selects a directory
  for a temporary tool. Within a task it lists that task's checkouts; elsewhere
  it uses directory history and configured project roots. It does not add repos
  or send commands to another agent.
- **`tmux-agent-workbench run [--name <label>] <own-checkout> -- <argv...>`** — opens
  a persistent service in a supporting pane of the owning task's window.
  `--shell '<command>'` supports shell syntax. Repeating a name replaces that
  task's service, while another task's same-named service remains independent.
  The pane closes on command exit. One-shot agent commands use execution tools.
  Configured proxy variables are passed into actual tmux-launched processes in
  both uppercase and lowercase forms.
- `add`, `run`, and temporary tools target the calling pane's task. For a caller
  without pane ancestry, provide verified `TMUX_PANE`, or set
  `WORKBENCH_SESSION` and `WORKBENCH_TASK` explicitly. With multiple tasks, a
  session alone is ambiguous. Another task's worktree is never selected merely
  because it shares a Git common directory.
- **`tmux-agent-workbench agent handoff --target <profile> < summary`** — hands the current task to a
  fresh coding-agent profile in a detached right-hand pane, using the target
  CLI's initial-prompt interface rather than terminal keystroke injection. It
  adds lightweight tmux/cwd/git context, verifies that the target process
  starts, focuses it only when the source pane is still active, and closes the
  source after a cancellable 15-second grace period. A launch failure rolls
  back and leaves the source untouched. Use `tmux-agent-workbench agent profiles [--json]` to
  list targets and `tmux-agent-workbench agent handoff cancel` during the grace period. This works in
  any tmux session, not only sessions marked as task workbenches. If an agent's
  tool runner strips `TMUX`/`TMUX_PANE`, the command safely recovers its source
  pane from the process ancestry instead of guessing from the active client.

### Switch coding agent

From a live peer conversation or its sidebar menu, choose **Switch coding agent**,
select a CLI and optionally add context. This sends a request to the current
Agent to summarize and transfer the work. The source must be able to receive
and run the request. The destination CLI must be installed on the same machine.

The `traex-machine`, `agy-machine`, `codex-machine` and `claude-machine` profiles
use `agent start` and default to `--require-accept`. This flow needs jq and
identifiable Workbench threads. After checking the summary, the successor runs `tmux-agent-workbench agent handoff accept`.
Only then does the 15-second grace period start. On SQLite nodes with Node
and flock, Workbench transfers active cards, open local confirmations, sidebar
identity and pin order together. It retains the original tmux window even
if a previous daemon split the replacement into another window. Pending
deliveries or changed identities block closure. File-based installations
still require the successor to reassign cards first. Each CLI keeps its
own transcript and unsent drafts. If takeover stalls, use
`tmux-agent-workbench agent handoff cancel` from either pane to release the
pair and leave both open.

### Handoff profiles

Built-in profiles launch the user's default Codex, Claude Code, TraeCode CLI,
or opencode setup. Add or override profiles with `.conf` files under
`$XDG_CONFIG_HOME/tmux-agent-workbench/profiles/`:

```ini
# ~/.config/tmux-agent-workbench/profiles/codex-deep.conf
adapter=codex
description=Codex with high reasoning effort
model=gpt-5.6
effort=high
permissions=auto
env.EXAMPLE_FIXED_SETTING=value
```

Supported adapters are `codex`, `claude`, `trae`, `opencode`, and `command`.
The first four accept `model`, `effort` where the CLI supports it,
`permissions=auto` or `permissions=bypass`, and fixed `env.NAME=value` entries.
Automatic mode uses each CLI's approval reviewer/workspace-safe preset; bypass
remains available only when explicitly requested. A trusted user-level
custom launcher can use `adapter=command` plus `command=/absolute/path`; it is
called with the generated prompt file as its sole argument. Repository-local
profiles are deliberately not loaded.

The installer also exposes the bundled `handoff` skill through the shared
`~/.agents/skills` discovery directory. It teaches a source agent to summarize
the whole active task, select an exact profile when the user did not, and make
`tmux-agent-workbench agent handoff` its final action.

The bundled `reorganise-agents` skill runs inside the single machine-wide
manager session for automatic overflow tickets. The manager classifies and
applies each exact-source split itself; it never launches another agent. The
`snapshot`, `apply --snapshot FILE --plan FILE`, and `restore RUN_DIR`
subcommands provide deterministic layout operations. Migration records live
under `$XDG_STATE_HOME/tmux-agent-workbench/reorganise`; the scoped manager
workflow is documented in the [skill](skills/reorganise-agents/SKILL.md).

### Layer 2 — isolated task worktrees (`git/bin/`)

- **`new [--detach] [--task <name>] <direction> [repo[:branch] ...]`** creates or
  reopens a workspace session and its first task. The initial task defaults to
  the direction name. Repositories are optional. `new --prompt` opens the
  workspace-name prompt.
- **`task new [--detach] <name> [repo[:branch] ...]`** creates or reopens an
  independent task in the current workspace. It starts with one agent pane.
  `task new --prompt` opens a task-name popup; repositories can be added later.
- **`task list`** lists task names, owning windows (or `closed`), and paths.
- **`add [--base <remote-branch>] <repo>[:<branch>]`** creates a checkout at
  `<workspace>/tasks/<task>/<repo>`. Branches default to `task/<direction>/<task>`;
  an explicit `repo:branch` overrides that name. It fetches origin and creates
  missing branches from the requested remote base, or refreshed `origin/HEAD`.
  A checked-out branch cannot be reused by another task. Existing checkouts
  must belong to the requested repo and branch. Adding a repo opens no tool
  and does not change the selected window.
- Repositories can supply an executable `<main-checkout>/.workbench/worktree-init`.
  It runs from the task checkout on each `add`, with `WORKBENCH_INIT_PROTOCOL=1`,
  `WORKBENCH_MAIN_CHECKOUT`, `WORKBENCH_WORKTREE`, `WORKBENCH_WORKSPACE`,
  `WORKBENCH_FEATURE`, `WORKBENCH_TASK`, `WORKBENCH_TASK_ROOT`, `WORKBENCH_REPO`,
  and `WORKBENCH_BRANCH`. Symlink initializers are refused; a failed initializer
  retains the checkout for repair.
- **`task done [--force] <name>`** removes that task's checkouts and window.
  Uncommitted changes or scratch files retain the task. **`done [--force]
  <direction>`** closes the whole workspace, retaining unfinished tasks.
  `--force` discards worktree changes only; main checkouts and unrelated files
  are preserved. Closing the last task window may end the tmux session; the
  direction can be reopened later.
- **`projects rebuild [code_root] [workspace_root]`** generates tmuxinator configs
  from workspace/task directories. New workspaces restore one agent window per
  task. Existing workspace layouts reopen as one legacy task without moving
  their repos. Code-pool entries create an isolated first task instead of
  launching an agent in the shared source checkout. Temporary tools and service
  panes are not pre-created. Handmade configs and `.genignore` are preserved.
- **`promote` is retired.** Moving a running agent's pane cannot change its
  checkout or remembered paths. Use `task new` to start isolated work instead.

## Cold-start PATH caveat

Install the public command into a directory on your login shell's `PATH`
before creating the first workspace. From the plugin checkout, run:

```sh
./install ~/.local/bin        # or any dir on your PATH; --no-git skips layer 2
command -v tmux-agent-workbench
tmux-agent-workbench --help
```

Re-running is idempotent, and a real file already sitting at a target name is
backed up to `<name>~` rather than clobbered. Use
`tmux-agent-workbench <subcommand>` for shell and agent calls. Internal script
names and legacy compatibility aliases are not the public API.

## Agent conventions

_(For `AGENTS.md` / `CLAUDE.md` — how a coding agent uses this autonomously.)_

Workbench owns the agent conventions in
[`agent-conventions/AGENTS.snippet.md`](agent-conventions/AGENTS.snippet.md).
The installed public command prints that file without requiring a running tmux
server or daemon:

```sh
tmux-agent-workbench conventions
```

Keep only this reference in your global `AGENTS.md` / `CLAUDE.md`:

> Before operating tmux windows, agents, workspaces, or persistent dev servers,
> run `tmux-agent-workbench conventions` and follow its instructions.

The installer exposes the command but does not edit your agent instruction files.
The conventions cover stable task names, one agent per ordinary window,
workspace membership, temporary `inspect` tools and human input, and dev-server
task panes. Updating Workbench updates the rules without copying them into each
tool's configuration.

### Stable task names

When a hook supplies a thread-name, Workbench uses that same name for the agent
card and the owned tmux window. Renaming a thread updates both. Manually renamed
windows remain protected. Task directories and IDs remain stable when labels
change. Codex task progress is read from its configured terminal-title item;
without an explicit progress value the sidebar omits it.

Clearing a Codex session restores its owned window's previous name and automatic
naming options, clears the previous task's agent name, progress and attention,
and gives the new task a fresh naming budget. This also works when Codex redraws
the new thread before its first lifecycle hook arrives. Sidebar cards and saved
checkpoints use the same session transition, including after daemon recovery.
Manual window names and titles owned by another pane remain protected. See
[shared session state](docs/session-state.md) for the ownership and regression
contract.

The plugin defaults `automatic-rename` to `off`. Once a task is clear, the agent
assigns a short semantic name through Workbench:

```sh
tmux-agent-workbench title set 'Repair cursor rendering'
tmux-agent-workbench title set 'Repair cursor and selection rendering' --session 'Office development'
tmux-agent-workbench title set --session 'Terminal tools'
tmux-agent-workbench title status
```

`title set` names a new task or updates a task already named by Workbench
(`rename` remains an alias). It updates the sidebar and the tmux statusbar window
name in one daemon operation, publish the new snapshot, and save it before
returning success. An explicit CLI name survives provider metadata refreshes
and daemon restarts, and is cleared when a new session starts. Manual window
names remain protected.

In a Workbench folder, the naming hook only suggests a window title.
Changing folders through `title set --session` is rejected there. Use the
sidebar to move a window explicitly. Task labels and subsequent assignments
do not move the window.

In unmanaged sessions, session names describe a broader direction and window names describe individual
tasks. `--session <direction>` reuses the exact existing session or creates it,
then moves the task window there. It never renames the session from which the
task was launched. Omit the task name to change only its session group. An agent
can start in any session or pane: the daemon automatically breaks later
independent agents out of a shared window, retaining their pane IDs, processes
and working directories. Each task then has its own window and title. Supporting
shells, dev servers and sidebars stay with the original task window; explicitly
marked agent-team layouts stay together. Clients viewing a moving task follow
their original pane, including when its source session loses its last window.

The commands resolve the calling agent through process ancestry and verify
the resulting name in tmux. If ancestry is hidden, use the verified `--pane`
and `--session-id` supplied by the lifecycle hook. It never follows the focused
client or guesses from a working directory. A live Workbench daemon is needed
to verify the process/session binding.

When a tool runner drops `XDG_RUNTIME_DIR`, Workbench recovers the runtime from
the tmux server before opening or starting its daemon. If older daemons remain
in other runtime directories, identical verified caller records count once;
different servers, sessions and process fingerprints remain distinct.

A tool sandbox can deny local Unix socket access even with the correct pane and
session. The command reports that permission error separately from an identity
mismatch. Choose execution permissions before the first invocation, using the
session's current sandbox and approval policy. If it blocks local sockets and
approvals are allowed, request approved execution of the exact title command
immediately. Do not use a failed naming attempt as a permission probe. If sockets
are already allowed, run normally; if approval is forbidden or unavailable while
sockets are blocked, skip naming and continue the task. Recreating a pane does
not grant socket access, and naming does not require changing the session's
sandbox or network policy.

Codex, Claude, Trae, and OpenCode lifecycle hooks ask the model to choose a task name and a
semantic session direction, supplying existing session names for reuse. The
title reminder follows `[ui].language` (`auto` uses the system language; `zh`
tags use Simplified Chinese and other tags use English). They also request
grouping on prompt submission when a task already has a name.
`SessionStart` and `UserPromptSubmit` provide short context; for Codex and
Claude, `Stop` requests at most one naming continuation after a submitted task.
Trae's CLI must trust the installed hook using its normal trust prompt; Workbench
does not bypass hook trust. Trae and OpenCode require a verified owning process,
and shared-server sessions with no such identity do not auto-group. OpenCode
binds one root session per plugin process and excludes native child sessions.
The continuation budget is stored with the tmux window, so
resume, compaction, duplicate hooks, and daemon restarts cannot reset it.
Issued naming bindings remain attached to the CLI process when auxiliary
sessions report hooks from that same process. The visible Codex thread identity
can verify an issued binding even if the detector's latest hook session changed;
an auxiliary session cannot take over naming or reset the repair budget.
If identity, tmux, or the naming lock is unavailable, the hook lets work proceed.
This improves execution reliability; the model still chooses the semantic name.

Automatic separation keeps independent agents from sharing title ownership.
Sidebars, status updates and focus changes cannot replace a task's title.
Existing meaningful names, manual edits, managed task windows, and legacy
repository inspection window names are preserved. An explicit `title set`
updates a name already owned by Workbench; manual names remain protected.

When the naming owner's CLI exits, the daemon restores the pre-rename name and
the window's previous `automatic-rename` override (including inheritance), then
unsets the task-title ownership record. A completed response (`Stop`) is not an
exit. Cleanup checks the real process identity, so it also handles forced
termination, a closed owner pane with a surviving window, and exits that happened
while the daemon was offline. A verified same-task resume in the same pane keeps
ownership until its final exit. Manual title and automatic-naming changes made
after the task rename are preserved; other agents cannot release the owner's
title. Older records without saved option metadata can still restore their
original name.

To opt into tmux's automatic names, set this before loading the plugin:

```tmux
set -g @workbench-window-automatic-rename on
```

### Service panes and legacy cleanup

`run --name dev <own-checkout> -- npm run dev` uses `dev` as a service slot in
that task's window. Repeating it replaces the service in the same pane;
other tasks' services are independent. Stop it with `tmux kill-pane -t <id>`
when finished. The pane also closes automatically when the process exits.

The `prune` command remains available to clean obsolete inspection windows
from older installations. `prune --dead-tasks` also removes retained dead
service panes from those installations. It does not delete task worktrees or
unmarked windows. New workflows do not create inspection windows.

### Botmux (optional)

Install [botmux](https://github.com/deepcoldy/botmux) and Python 3 to enable
**Botmux…** in the Agent status menu. **Launch agent…** is available only in
the tmux status menu. Configuration, daemon
start/status, dashboard URL and connection listing run in an interactive popup.
Credentials and runtime state remain owned by botmux, outside this repository.

Choose **Prepare this pane’s connect command…**, then paste the copied `/adopt
session:window.pane` command into a fresh Feishu topic. Configure the bot for the
same coding agent and disable its sandbox. Clipboard forwarding depends on the
terminal; the popup also displays the command and tmux retains its paste buffer.
Copying is only preparation: the Feishu bot confirms the actual connection.
Botmux currently exposes adoption through its chat command, not a public local
CLI command. The menu does not read private botmux databases or claim live
per-pane binding status.

Use one topic per pane for parallel tasks; normally connect a team's lead.
Workers can be connected deliberately, and their menu offers a shortcut back
to the lead. Send `/close` in the corresponding topic to disconnect while
preserving the local agent. No global daemon stop is offered in the menu.
Botmux scans the default tmux server; custom sockets are rejected explicitly.
Pane identity and agent ancestry are checked before preparing the command.

A direction Owner can run `tmux-agent-workbench direction executor-defaults show`
to inspect the configuration, `executor-defaults set --revision REV --defaults JSON`
to update it, and `executor-defaults clear --revision REV` to inherit Agent
Team's global settings. Pass `--scene NAME` to `direction spawn` or `kanban route`
to select a scene. A one-time `--profile` or route override takes precedence.
