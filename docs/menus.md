# Workbench menu

The left status-bar control and `prefix+m` / `prefix+M-t` open the same
Workbench menu. The next status-bar control opens Extract directly, and the `+`
control remains a one-click Quick Agent shortcut. Their order is Workbench →
Extract → `+`. The Agent status control and
`prefix+M-a` open the original Agent command menu. The Sidebar control opens
Sidebar actions directly.

```text
Workbench
  Create → Agent / Pane / Window / Session
    Agent → Quick create / each installed Agent → configure → launch
    Window → new window / VS Code (when installed)
  Switch → Agent / Window / Pane / Session
  Close → Agent / Window / Pane / Session, with target confirmation
  Layout → zoom, even horizontal / vertical, main-vertical, tiled
  Detach
  Extract → general text / paragraphs / URL / file paths / lines / words / quoted text
  Host / SSH → SSH destinations
  CPU / resources → status density and btop

Sidebar status control / Sidebar menu
  show/hide, details (d), next attention (n), reload (r)

Agent status control / prefix M-a
  foreground CLI + state + source pane + team role
  frequent commands and installed grill-me / handoff skills
  Usage summary; Codex reset cards when the skill is installed
  More → plan / compact / branching / status / configuration (where supported)
  Team members & progress → focus a member and restore the team layout
```

The `+` status-bar shortcut repeats the last successful Agent setup in the
source directory. If no setup is saved, it opens the Create page. Quick create
in the Agent page reuses the saved setup or opens the installed-Agent chooser.
Switch and Close each group Agent, Window, Pane and Session.

Extract uses the optional `tmux-extrakto` helper on the host, installed by the
[dotfiles profile](https://github.com/lukewang1024/dotfiles/blob/main/util/shell/tmux-extrakto).
Update that helper together with Workbench to enable the typed selections.
General text, paragraphs, file paths, lines, words/identifiers and single- or
double-quoted text default to Enter to copy and Tab to insert. URL uses Enter
to open on the invoking device and Ctrl-Y to copy. All choices retain the pane
and client that opened the menu; changing the active pane does not retarget them.

All menus use the shared custom `menu::Menu` component, including legacy shell
providers translated through the `display-menu` compatibility adapter. The
adapter translates menu definitions into component items and callbacks. The
custom component owns layout, two-row buttons and pinned navigation. Its popup fits the content, with a maximum width of 60 cells.
Every cell of both button rows is clickable. Descriptions wrap within the
content area. Tapping outside the menu closes it on release without sending
that click to the underlying terminal. Outside hover, wheel and drags leave it
open, as do information, title and blank taps inside the card. Escape and Close
dismiss it; Backspace returns to its parent or closes a root menu. Back, Close
and Launch use full-width list rows, with their shortcut on the right of the
label, and stay pinned while the body scrolls.
Launch configuration summaries also stay visible near Launch when space allows.
After keyboard, hover or wheel navigation focuses a body choice, Enter confirms
that choice before the pinned Launch shortcut. On a freshly opened panel, Enter
still launches the displayed settings; focusing Launch explicitly does the same.
The shared panel container captures a muted, in-memory snapshot of the terminal
behind its bounded card. This client-local input surface receives backdrop
clicks that native tmux popups discard. The live terminal returns on dismissal;
no pane, focus, or key binding is changed to implement outside dismissal.
Termux 0.118.x also performs a delayed URL lookup after reporting a touch to
tmux. Shared popups retain their surface until 400 ms after the last touch
release. During that delay they hide the cursor and blank tapped cells only
when the touched word may contain a URL, or when the rendered geometry is
unavailable. Ordinary labels stay visible. This prevents the delayed lookup
from opening a URL in the restored pane or opening a URL choice twice.
Keyboard-only dismissal and registered desktop clients do not wait.
Unregistered clients on Android use the same conservative protection.
Action menus dismiss when the terminal viewport changes. Navigation, searchable
lists and name dialogs retain search/input and scrolling when the phone keyboard
shrinks the viewport. If the client grows beyond the original input surface,
the panel dismisses so it cannot leave an uncaptured outside margin.
Horizontal rules separate the pinned header, scrolling body and footer in
Sidebar popups, switchers and action menus. Divider rows do not activate actions;
very short screens prioritize content and controls over divider rows.
Wheel and drag scrolling use the same `NavigationList` as Sidebar, and `[` / `]`
and Page Up/Down also browse a long menu. Host and member lists are not limited
by the number of available shortcut keys. The source pane stays fixed across
navigation, independent of the client's later active pane. Action callbacks
carry a hash of the target identity and rebuild their available actions before
executing. Window and launch menus check the pane, session and directory using
tmux metadata only. Agent commands additionally discover and verify the live
foreground process; changed targets or unavailable actions show a message.
Launch previews read local agent-team JSON settings and the active recommendation
cache; they do not scan processes or query a model catalog. The Codex menu shows
all distinct scenarios in cache order and the newest numeric model version
within each category. Agent-team calculates choices from available benchmark
data. The first eight scenarios have numeric shortcuts;
further scenarios are selectable with navigation keys or the mouse. The Codex
defaults choice remains available whether or not recommendations exist.
Opening Create Agent → Codex prepares the cache
once for that menu visit. If no cache exists,
it fetches synchronously. If a cache exists and is at least 24 hours old, it
starts a background refresh while keeping the current cache in use. The refresh
writes a pending cache, which becomes active the next time Create Agent → Codex
opens. If both a recommendation and a local tier preset are missing, the menu
shows a note and launches Codex with its native model and effort defaults;
missing optional tier data never disables Create Agent. An empty or failed
first fetch is retried after five minutes on a later menu visit. Launch-time
validation stays in agent-team.

New pointer and touch menus execute only on release. A hold, drag, wheel
movement or resize cannot launch a held item. The component handles these
events itself. A selected callback runs only after its popup closes, allowing
it to open a submenu or prompt. Private request/reply files carry the model and
result and are removed when the menu finishes. Usage source changes retain
their invoking client and parent menu.

## Capability boundaries

- A process name in a pane title is not sufficient. Detection uses the existing
  manifest aliases and process ancestry, then requires a live foreground
  process group and an interactive CLI invocation. Background, suspended, or
  noninteractive jobs cannot receive slash commands.
- State uses the existing screen classifier plus a fresh daemon snapshot for
  the same process fingerprint. Visible approvals take priority. Unknown,
  blocked, and tmux copy-mode states hide input actions. Menus never start a
  model request, clear a draft, submit Enter, or answer an approval themselves.
- Codex's busy-safe subset follows the local upstream
  `codex-rs/tui/src/slash_command.rs::available_during_task`; `/fork` and
  `/compact` require idle. The main menu prioritizes `/goal`, `/side`, and `/fast`.
  Planning, compaction, session branching, diff, status, model and permission controls live in More. Codex `/side` and `/btw` share the same handler; the menu uses only
  `/side` to match Codex terminology.
- Claude's catalog follows its [interactive-mode documentation](https://code.claude.com/docs/en/interactive-mode)
  and [command reference](https://code.claude.com/docs/en/commands).
  OpenCode uses its [TUI reference](https://opencode.ai/docs/tui/), including
  `/models` rather than Codex's `/model`. These are conservative built-ins,
  not a discovery mechanism for installed plugins or custom slash commands.
- TraeX 0.205.1's embedded command descriptions distinguish `/btw` (one-shot,
  no tools) from `/side` (an ephemeral fork). The main menu exposes `/goal`,
  `/btw`; planning, compaction and the distinct `/side` action live in More.
  Unrecognized CLIs get no guessed slash-command catalog.
- `grill-me` and `handoff` are pinned when a `SKILL.md` exists in the active
  tool's project or global skill directories. Project discovery stops at the
  worktree root. Codex/TraeX prefill `$name`, Claude prefills `/name`, and
  OpenCode prefills a request to use the named skill. Skills remain available while idle or working,
  never execute on menu selection, and retain the CLI's loading/permission
  checks. This is filesystem discovery, not an inventory of enabled plugins
  or per-session skill overrides.
- Codex calls `agent-team start codex [--recommendation ID] [--team] [--tmux]`; Trae calls `agent-team start traex --scene SCENE [--team] [--tmux]`; Claude and OpenCode call `agent-team start TOOL [--team] [--tmux]`
  interface. Workbench owns no model configuration or team execution policy.
  All launches are interactive; permissions inherit the CLI/team configuration.
- Pane membership is rechecked through tmux's `@agent_team` marker. Roles and
  status additionally require matching team ID, window, and socket in the XDG
  state file. If state is missing, live members remain navigable by pane ID.
  Member status is what the team last reported, not an inferred completion.
  Menus do not create workers or close an entire team implicitly.

## Validation

`sh tests/verify.sh` includes `tests/status-menu-mouse.py`. It runs an isolated
real tmux server and PTY client, exercising desktop and Termux menu behavior,
keyboard/status entrypoints, stale callback rejection, shell/approval/copy-mode
suppression, the launch wizard, source cwd, exactly one new window for Single,
native Team and pane Team Budget, member status and navigation, and narrow
terminal pagination. Fixture CLI executables and an `agent-team` boundary stub
avoid paid model requests; this validates menu orchestration, not model quality
or coding-agent authentication. Rust tests cover provider catalogs, busy-state
filtering, launch argument combinations, quoting, and unique shortcuts.
The PTY tests also cover Workbench entry points, unified menu ordering, SGR and
legacy wheel reports on a fitting menu, and body/Close hover.

`tests/switcher.py` exercises real 40×20, 32×12, and 24×8 PTY clients, including
touching both card rows, held presses, swipes, search, paging, keyboard-size
viewport changes, empty lists, disappearing targets, linked windows, multiple
clients, and Sidebar-to-list-to-Sidebar returns. The test uses local Agent
fixtures and does not call a model service. This is terminal-level simulation;
it does not claim a physical handset or Android keyboard acceptance run.

## Mobile navigation and interaction review

The four switch actions use filtered Sidebar views. They share
Sidebar's popup container, title renderer, colors and secondary
context row; every cell in both entry rows is clickable. The bordered popup
uses about 90% of the client dimensions, capped at 96 columns by 40 rows, to
keep the terminal visible around it. Clients below 36 columns or 12 rows use
the available screen without a border. Sidebar's normal popup entry and these
filtered views follow the same sizing policy. Labels use all available cells
without adding an ellipsis; search matches their full, unshortened text.
The footer uses full-width Back and Close rows with right-aligned shortcuts;
short terminals reduce each button's height to preserve the list area.
Tap the search line or type `/` to search; pasted Chinese text is supported.
Arrow keys, Page Up/Down, Enter, Escape and Backspace remain available.

Sidebar and all four filtered views use `navigation_list::NavigationList`.
Views provide stable row keys, a row renderer, content bounds and action regions;
the shared component owns wheel/drag scrolling, release activation, keyboard
selection, hit testing, refresh anchors and resize handling. Wheel moves the
highlight, as the original Sidebar did, and reveals the selected row when
needed. Selecting the first entry resets the scroll offset to zero, including
its leading group heading. Wheel scrolling also reaches informational rows at
either end of the list. It works when every item fits on screen. Menu controls participate
in the same navigation, and hover highlights both entries and controls.
The same component also restores terminal mouse/focus/paste modes on exit.

| Mobile issue | Result |
| --- | --- |
| Dense one-line rows and fzf lists require precise taps | Sidebar's two-line entries provide a single touch target across both rows |
| Window/Pane scopes are ambiguous | Window stays in the opening Session; Pane stays in the opening Window |
| Navigation takes over the whole terminal | Sidebar and filtered views share a bounded popup; tiny clients use the full screen |
| Shortened labels spend cells on ellipses | Shared Sidebar labels use those cells for text; search still matches full titles |
| Press, swipe or refresh can select the wrong row | Release confirms a stable target identity; swipes and stale touches do not activate |
| Wheel behavior differs between lists or snaps back during refresh | All list views use one controller and preserve the browsed item through refresh |
| Sidebar opens a different picker and Back loses context | Both Sidebar routes use the same lists and preserve their origin |
| Keyboard reduces the terminal viewport | Entries, paging and footer resize together without clearing search |
| Action menu rows are hard to tap | All menu providers use two-row, full-width targets and the shared list controller |
| Information taps dismiss a menu | Disabled rows and blank areas ignore taps |
| Status controls are too small to be the only entry | Prefix+m opens the unified Workbench menu |
| Long inventories are silently truncated | Host and member lists scroll beyond their shortcut-key count |

Host, Agent, launch configuration, Usage, Resources and Sidebar action menus
all use the shared Menu model. New navigation lists and action menus expose
explicit Back and Close buttons and share wheel/drag/release handling.
Returning to a popup Sidebar reselects the current Agent. Restoring its previous
browsing position, including scroll, remains a useful follow-up for long lists.

### Built-in modal audit

| Entry | Shared view | Touch dismissal |
| --- | --- | --- |
| Sidebar / responsive Sidebar | Sidebar list and panel surface | Outside tap or pinned Close |
| Switch Agent / Window / Pane / Session | Scoped Sidebar list and panel surface | Outside tap, Back or Close |
| Sidebar New / `pick project` | Searchable Menu with two-row items | Outside tap or pinned Close |
| Temporary tool / `pick repo` | Searchable Menu with two-row repository paths | Outside tap or pinned Close |
| `pick session` / `pick agent` / `agent goto` | Searchable Menu, retaining snapshot/tombstone behavior | Outside tap or pinned Close |
| New workspace / New task | Menu text input with Create | Outside tap or pinned Close; empty input cannot submit |
| Sidebar shortcuts and contextual/global actions | Shared custom Menu component | Outside tap, Back or Close |

Selection lists and name dialogs use the same custom touch UI. Search accepts
typed/pasted text; arrows, Tab/Shift-Tab and Page Up/Down browse entries. Data is returned only after the popup closes, so a project
launch or tool never overlaps its picker. The old fzf wrappers remain available
for compatibility but no built-in selection entrypoint depends on them.
Repository selection shows the full searchable path across two rows; selecting
it still opens the configured Git/editor/shell tool. Those external terminal
applications, btop and interactive botmux commands retain their own UI.

## Scene launch policy

Codex recommendation choices come from the active agent-team recommendation cache.
The menu does not define Codex categories or model tiers locally. Opening Create
Agent → Codex prepares the cache: the first request is synchronous, and a cache
older than 24 hours refreshes asynchronously while the current cached values
remain active. A successful background update is promoted on the next menu open.
If no usable recommendation exists, the menu offers no Codex tiers and still
launches with Codex's native model and effort defaults.

Each remote recommendation can be selected in Single or Team mode. The Fast
control (`f`) follows the selected recommendation's `fast` value by default and
can persistently force Fast off with `--no-fast`. Launch summaries show the resolved
recommendation value, the explicit off override, or a Codex default / unspecified
recommendation when the value cannot be resolved. The Permission control (`p`)
defaults to Auto approval and can persistently select YOLO. These preferences
live in `$XDG_STATE_HOME/tmux-agent-workbench/codex-menu-fast.json` and
`codex-menu-permission.json`. Agent-team resolves recommendation IDs against the
active cache at launch; a missing ID falls back to Codex defaults without
blocking creation.

Trae retains its daily, hard and batch scenes. Claude and OpenCode have only
Single / Team. No scene, Fast, quick or budget selectors are shown for them.
The Trae `quick` adjustment remains available through its CLI adapter.

## Language and contextual controls

The UI language is configured by `[ui].language` in
`$XDG_CONFIG_HOME/tmux-agent-workbench/config.toml`. Its default, `auto`, follows
the system display language: Chinese for `zh` variants, English otherwise. On
macOS it uses the first preferred system language, not the input source or shell
locale. Other systems use `LC_ALL`, `LC_MESSAGES`, `LANG` and `LANGUAGE`, with
English for C/POSIX. Set a BCP 47 tag such as `zh-CN`, `en-US`, or `ja-JP` to
choose explicitly; currently non-Chinese tags use English. Task-title naming
reminders use the same preference. Existing thread names remain untouched; the
reminder applies the configured language when the agent chooses a task title.

The menu's `--language` option takes precedence, followed by
`TMUX_AGENT_WORKBENCH_LANGUAGE=en|zh`, `[ui].language`, and the system language.
One open menu retains its language across callbacks. Tool names, model identifiers
and external diagnostics keep their original spelling.

Agent startup, exit and suspension are refreshed by the existing detector.
The session label is the persistent Sidebar toggle. Wide clients toggle its
pane; narrow clients open the Agents panel. Session colours follow keyboard
mode: normal accent, prefix blue, OFF red.

The Workbench root menu groups actions under Create, Switch, Close and Layout,
then keeps Extract, Detach, Host / SSH and CPU / resources available. Create
first offers Agent, Pane, Window and Session. Agent opens Quick create and each
installed Coding Agent; Window offers a new window and VS Code when installed.
Switch and Close each offer Agent, Window, Pane and Session; Close uses a
separate confirmation and identity check. Layout offers
zoom and common layouts. The `+` status-bar shortcut remains the one-click
repeat of the last setup. The Sidebar icon opens visibility, details (`d`), next
attention (`n`) and reload (`r`) directly. Back returns
to the parent menu.

The `+` control immediately after the Workbench status button starts the saved
Agent combination in the source pane's current session and directory. If no
usable combination has been saved, it opens the Agent creation menu. Saved
settings update only after a successful launch; cancelled and failed launches
leave them alone.

The Agents sidebar groups peers by their primary tag. The Web workspace
publishes local display titles, groups and tags when an administrator loads
or refreshes the workspace. tmux matches the display data by Agent instance.
Unclassified Agents remain visible in **Other Agents**. This data never changes
a session name, task assignment or access grant.

With the Agents sidebar focused, press `f` for multi-select tag filtering or
`g` for group visibility. Use the arrow keys and Space or Enter to toggle
items, then Escape to dismiss the menu. Tag matches combine with the current
state filter. Reset restores the previous group folds. The groups menu also
offers Expand all and Collapse all. Selections are local to that sidebar.
Press `P` to fold the pins separately or `0` to list all pinned items.

The overview Sidebar pins its Agents/sort heading above the scrolling body.
In Agents view, the heading shows colored counts in blocked, done, working,
idle order. Click a number to hide or show that state; hidden states keep their
palette color in a dim style. The right side uses icon-only grouping and menu
controls, separated from the counts by a full-height Powerline divider.
Its popup starts at the first group instead of following a lower current Agent
and hiding the first group label. Persistent Sidebar panes retain their current
Agent selection. Changing sort explicitly starts the newly sorted list at its top.

The left group runs Session/Sidebar → tmux → window labels.
CPU, URL extraction and Host run left-to-right on the right side, followed by
Agent status with usage; Host stays visible at every width. The outer edge is
flat. The theme's time/date/battery modules have independent opt-in
switches and stay visible in both densities when enabled. Clicking Session
toggles Sidebar. Prefix remains available through the keyboard. The
Agent status body opens commands for the current interactive foreground agent.
From a shell pane it focuses the most recently used agent in the same window
and opens its commands; without a remembered target, multiple agents are offered
in a single chooser. The target is checked again before opening commands, and
later callbacks stay bound to that pane. Usage has its own independent hit area.
Windows with no interactive agent hide the entire status/usage item.

Window demand now chooses density rather than a single client-width cutoff:
fixed controls compact first, then window names shorten, then tabs keep only
indices. The left cap adds no extra blank cells before the tabs. Sidebar visibility
does not affect the session label’s colours.

The theme compiles an ordered item list into native tmux formats. Visibility is
resolved before choosing each boundary from the previous visible background.
Separators and outer caps carry no mouse range; blank status areas do nothing.
Only actual window-tab ranges switch windows.
