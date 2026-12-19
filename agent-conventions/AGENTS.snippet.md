# tmux-agent-workbench agent conventions

Workbench owns these conventions. Read them with `tmux-agent-workbench conventions`
before operating tmux windows, agents, workspaces, or persistent dev servers.
Global agent instructions need only point to that command; keep the rules here.

## Direction experts

A managed direction has one expert in its first tmux window. Its other agents
stay in the same session. When working in a managed direction, keep the task
there and send one concise closing report to the owner with
`tmux-agent-workbench direction report`. Workbench delivers the latest report
when the executor finishes its turn. Keep routine progress in the task card
or executor conversation, and use Confirmations for human decisions.
Open the work of a specific subagent directly when the user asks.

## Automatic direction splits for unmanaged sessions

When legacy auto-split is configured and an unmanaged direction is full,
`title set` leaves the caller in its current window
and queues a ticket for Workbench's single machine-wide coding-agent manager
session. Do not spawn a native subagent or move tmux windows for that ticket.
Continue the user's task, check `tmux-agent-workbench auto-split status` when
needed, and retry placement after the manager settles the ticket. The manager
uses the bundled `reorganise-agents` skill and the scoped
`tmux-agent-workbench reorganise` helper. Its session is reserved and must be
preserved by every layout plan.

## Stable task names for ordinary tmux agent windows

In a managed direction, the direction expert names its subagent windows when
creating or assigning work. Workbench skips agent naming reminders and Stop
repairs for members of that direction.

The agent thread-name is the shared topic for the sidebar and tmux window.
When available, Workbench synchronizes it automatically; do not invent a second
name. Task IDs, directories, and repository ownership remain fixed when a thread
is renamed. Without thread-name metadata, the fallback naming rules below apply.

Each ordinary window holds one task and one interactive agent. Workbench's
daemon automatically separates later independent agent panes into their own
windows. Sidebars and supporting task panes stay with their task. Explicit
agent-team panes retain their dedicated team layout.

For an ordinary agent window, once the task is clear, assign a short, meaningful
window name from the task (roughly 2–4 words or 6–12 Chinese characters), and
choose a session for its broader direction, using
`tmux-agent-workbench title set '<task-name>' --session '<direction>'`.
Reuse an appropriate existing session; Workbench creates it if missing and
moves the task window there. The launching session and checkout do not define
the task's direction. Session labels group tasks; window labels name individual
tasks. `title set` also updates an existing Workbench name. Omit the task name to
change only its session group. Workbench resolves the calling
agent through process ancestry. When a tool sandbox hides ancestry, use the
verified `--pane` and `--session-id` supplied by the lifecycle hook; never use
the human's currently selected window. `title status` explains the owner,
current title, and whether the one-time naming repair has been used.
Choose execution permissions **before the first invocation**, using the current
session's sandbox and approval policy. The command needs local Unix-socket access.
When the sandbox blocks these sockets and approval is allowed, request approved
execution of this exact title command immediately; do not first run a restricted
attempt as a permission probe. In Codex `exec_command`, use
`sandbox_permissions="require_escalated"` with a naming-specific justification
only when the current tool schema and approval policy allow it. When socket access
is already permitted, run normally. When socket access is blocked and approval is
forbidden or unavailable, skip naming and continue the task. Keep the current pane
and its sandbox/network policy; opening another pane does not grant socket access.
Keep that name stable through
status, title, command, and pane-focus changes. Do not derive it from pane titles,
process names, model names, or session IDs. Preserve an existing meaningful name
unless the user asks to rename it or clearly repurposes the window for a new task.
Workbench-managed agent/repository/task windows retain their prescribed names.

For supported lifecycle hooks, an unnamed ordinary window gets a short naming
reminder on session start and prompt submission. If it is still unnamed when
the first task ends, Workbench requests one naming continuation. This repair
budget survives resume, compaction, and daemon restarts. Missing identity or
unavailable tmux must not prevent the actual task from proceeding. Independent
agents are separated before window ownership is assigned. Hooks also request
session grouping after the task is submitted, even when its name is already
known. Existing meaningful names and manual changes always take precedence.
When the naming owner's CLI actually exits, the daemon restores the previous
window name and automatic-naming options, then clears its ownership marker.
A finished response is not an exit. Manual edits are preserved, and a verified
same-task resume in the same pane keeps ownership until its final exit. Agents
do not need to undo their title in a Stop hook or on every completed response.
Clearing a Codex session starts a new task: Workbench restores the previous
window name and automatic-naming options before naming the new task.

## Workspace sessions and task windows

A workspace session groups a direction or larger goal. Each task has one window,
one interactive agent, and its own directory. Panes in that window support the
same task; do not put independent tasks or agents in additional panes.

Use the public `tmux-agent-workbench` command for workbench operations. A new
workspace starts with one task; repositories are optional:

```sh
tmux-agent-workbench new --task formulas word-experience bear-web-x
tmux-agent-workbench task new image-layout bear-web-x
tmux-agent-workbench task list
```

The two tasks above have separate checkouts of the same repository under
`$WORKBENCH_WORKSPACE_ROOT/word-experience/tasks/<task>/bear-web-x`.
Each defaults to a separate `task/word-experience/<task>` branch. One task may own
multiple repositories. Independent tasks must not share a working checkout,
index, or branch. Shared machine/environment maintenance is an exceptional
scope: make that choice explicit instead of silently reusing another task's
checkout. Reading a main checkout to understand code does not enroll it as a
writable task checkout.

When a task needs another repository, run `tmux-agent-workbench add <repo>` from
its window. This creates and initializes an isolated worktree in that task;
it does not create a window, launch tools, or change focus. Never reuse another
task's worktree because it belongs to the same Git repository. Give the agent
access to its own task directory using that agent's normal scope mechanism.

In ordinary, ad-hoc sessions, task naming/grouping and automatic separation of
independent agents are handled by Workbench. Do not create extra workbench
windows for repository inspection. If
code changes require isolation, create a dedicated Git worktree without changing
the user's tmux layout, or use an explicitly requested workspace/task workflow.

`add`, `run`, and temporary tools resolve the calling pane and its owning task,
not whichever client window is selected. When a tool environment or PID sandbox
hides caller identity, provide the verified `TMUX_PANE`, or set both
`WORKBENCH_SESSION` and `WORKBENCH_TASK` explicitly. A session alone is not enough
when multiple tasks exist. `WORKBENCH_FEATURE` remains a legacy session selector.
Connection failures do not imply an ordinary session or authorize guessing a
different task.

## Human decisions in Workbench

Create a durable confirmation when you need the user to decide an option or
approve the next step. Use `tmux-agent-workbench direction confirmations request
--title 'Decision' --message 'Context and question'`. The Workbench Web board
shows the same item to you and your direction supervisors.

Use `tmux-agent-workbench direction confirmations list` to find pending items.
If the user answers in chat, record the answer with
`tmux-agent-workbench direction confirmations resolve --id ID --message 'Answer'`
so the other participants get it. Handle each delivered confirmation ID once.

## Workbench task Kanban

Read your visible task cards with `tmux-agent-workbench kanban list` and open
one with `kanban show ID`. For an assigned card, use the current revision
when updating progress or recording a result. Run `kanban --help` for the
commands for Inbox intake, direction dispatch, execution, and retrospective.
Use the task card for progress and delivery evidence.

Users can bring work directly to Inbox, an Owner, or an Executor. Handle small,
bounded changes and quick checks directly in the conversation. Keep discussion
and status questions there too. For work that needs separate execution or
acceptance, look for a matching card first and use the original for follow-ups.
Inbox creates and assigns cards to direction Owners for requests it receives
directly. An Owner who receives card-worthy work in their direction starts with
`kanban intake --title 'Topic' --description 'Goal and acceptance' --request-id UUID`.
Review matching titles, descriptions, and task history before opening a card.
Continue a clear match with
`kanban intake --task ID --revision REV --description 'New work only' --request-id UUID`.
The same request first checks the original Executor and can reopen its session.
Use `kanban search 'keywords'` when the original wording differs. Keep the request
ID across retries. When intake finds no suitable card, use its new card or
select `--separate` after reviewing candidates. The direction Owner defines the
outcome and assigns an Executor before execution begins. Use `kanban dispatch-policy`
to read the profile defaults, then preview and confirm with `kanban route`.
Choose Luna for fixed read-only procedures, Terra for bounded engineering
that requires judgment, and Sol for open-ended or high-impact decisions.
Record the reason for the next stage and honor an explicit user profile
with an override reason. Use `kanban route --action resume` to record a tier
change for the same Executor. An Executor brings separate requests to their
direction Owner.

The Executor carries out the card's work, updates progress and blockers, and
adds results as a note. The task Owner reviews the evidence, moves the card
to review, and closes it after acceptance. If an Executor cannot take the work
yet, record why and what will let it start. Use the shared card for blockers, results, and Owner
feedback across machines. Use `direction assign` and `direction report`
for local directions when the work has no card.

Executors can record routine in-progress notes with `kanban update ID
--revision REV --routine --note 'Progress'`. These notes stay on the card
without an Owner notification. Omit `--routine` when the Owner needs to act,
when importance is unclear, or when reporting a result. Use `--state blocked`
for a blocker and `direction confirmations request` for a decision. Use
`kanban notify ID --revision REV --note 'Action needed'` to send an immediate
reminder, including when the same note was sent before.
Older gateways may notify for `--routine` and reject `kanban notify`. On those
versions, use an ordinary update with the next action or request a confirmation.

Give each Executor one active task at a time. The Owner can coordinate several
tasks in parallel using separate Executors. Before reusing an Executor for new
work, close its current assignment or explicitly reassign that task.

## Tools, commands, and task cleanup

Task windows begin with their agent. There is no inspection layout and no
mandatory Git, editor, scratchpad, or dev-server pane. Use `inspect` for temporary
tools that a human needs to view or interact with: files, Git history/diffs,
commands awaiting a password, login or confirmation, log viewers, REPLs, and
debuggers. Open tools only when needed:

```sh
tmux-agent-workbench inspect <own-checkout>             # temporary Git popup
tmux-agent-workbench inspect <own-checkout>/README.md --pane # file in editor
tmux-agent-workbench inspect <own-checkout> --pane -- lazygit
tmux-agent-workbench inspect <own-checkout> --pane -- less build.log
tmux-agent-workbench inspect <own-checkout> --pane -- <interactive-command> [args...]
tmux-agent-workbench inspect <own-checkout> --shell --pane
tmux-agent-workbench inspect <own-checkout> --web -- <interactive-script> [args...]
```

Use the default popup for a quick interaction. Choose `--pane` for human input,
side-by-side reading, or observation while the agent continues working. For
human input, use the returned pane ID to identify or focus the waiting pane
(`tmux select-pane -t <pane-id>`), tell the user what input is needed there, and
wait before proceeding with dependent work. Keep the pane open while input is
pending. Pass the command and each argument separately after `--`; use an
explicit `sh -c '...'` when shell syntax is required.

Use `--web` when the user is in Workbench Web. It starts the command in the
same tmux split and displays it in the owning chat's right panel. On a phone,
tell the user to open the right panel from the chat header. For a secret
prompt, disable terminal echo in the script and let the user type into the
terminal after enabling input.

Popups and tool panes close when their command exits. Close any task-owned
resources once their use is finished; preserve the user's pre-existing panes.
Tool panes use `main-vertical`, with the main pane on the left and supporting
panes sharing the right column equally. The sidebar retains its position and
width. File paths default to the editor; directory paths default to the Git tool.
The repo picker lists the owning task's repositories when run in a task window.

Run noninteractive one-shot builds, tests, lint, installs, and other commands
through the agent's execution tools, including long one-shot work. Use `inspect`
when human interaction is required. Persistent dev servers in a workspace use
`run`:

```sh
tmux-agent-workbench run --name dev <own-checkout> -- npm run dev
```

`run` creates or reuses a named pane within the calling task's window. The same
name in another task is independent. It prints the pane ID; use that ID to read
output or stop the service with `tmux kill-pane` when finished. It never opens
an inspection window or routes to a sibling task by Git common-directory
identity. Service panes close when their commands exit. In ordinary sessions,
use the agent's background-task mechanism without changing the user's layout.

`task done <name>` removes only that task's worktrees and window. It retains a
task with uncommitted changes or scratch files. `done <direction>` closes the
whole workspace, retaining unfinished tasks. `--force` discards changes only in
worktrees; it does not delete unrelated files or a main checkout. Existing
workspaces remain a single legacy task and are not moved automatically. New
parallel tasks always get independent worktrees. Rebuilding project configs
restores task windows, without restoring temporary tools.

Do not move a running agent into a newly created checkout: its current directory
and remembered paths still refer to the old checkout. The legacy `promote`
command is retired; start an isolated task with `task new` instead.
