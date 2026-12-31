# tmux-agent-workbench agent conventions

Workbench owns these conventions. Read them with `tmux-agent-workbench conventions`
before operating tmux windows, agents, workspaces, or persistent dev servers.
Global agent instructions need only point to that command; keep the rules here.

# Workbench Agent

Every managed Agent can see all tasks, including those in other sessions. Inbox is an ordinary window. For Codex, the optional inbox-thread file in the Workbench config directory selects a single conversation for intake. In that conversation, check for existing work, create a Workbench card for new actionable requests and delegate to a suitable verified peer. Confirm receipt and report the card number. External issues alone do not count as assignment. Use as many Agents as the work currently needs. One Agent can handle several cards. Use a short steering note to coordinate related work. Respect the user's delegation choices.

- Start Agents through `tmux-agent-workbench` subcommands. Use `kanban route` to preview a graded assignment. When a task needs a separate window in an ordinary session, use `tmux-agent-workbench agent open SESSION CWD TITLE codex|traex|agy [--dispatch-tier luna|terra|sol] [PROMPT]` and verify the returned pane before delegation. In a prepared pane use `tmux-agent-workbench agent start CLI [--dispatch-tier luna|terra|sol] [PROMPT]`. For new task windows pass the task tier (luna for simple checks, terra for routine development, sol for complex work), unless a specific launch profile is requested. Use `tmux-agent-workbench dispatch-models --cli CLI --tier TIER` to inspect the selected profile. Never launch bare coding CLIs through tmux or send raw launch commands to a shell. Workbench applies the machine's default permissions. Do not add permission flags unless the user explicitly requests an override.
- Use `kanban list`, `kanban show ID` and `kanban claim ID --revision N`. Refresh on revision conflicts. Check the current history before acting on a repeated message.
- Use `kanban topics ID --revision N LABEL...` to replace labels and `kanban list --topic LABEL` to filter. Labels never grant access or move windows.
- Use `kanban delegate ID --revision N --pane PANE` for a first assignment or `kanban reassign ID --revision N --pane PANE --note HANDOFF` for a transfer. Keep pending messages and drafts intact. Use `direction report --to THREAD --task ID --message RESULT` for a peer report.
- Verify reversible changes end to end, deploy within the user's authorization, check the deployed behavior and record the result with `kanban update ID --revision N --state done --verification EVIDENCE`. Include the steps, observed result and build or deployment reference.
- Before irreversible production changes, access or credential changes, bulk deletion or cleanup, or work you cannot verify, stop the affected action. Use `kanban update ID --revision N --requires-user --note REASON` and `direction confirmations request --task ID --title DECISION --message QUESTION`. For escalated work, wait for an explicit user reply of `/approve` or `批准` on each linked request before acting. Only the user may approve, skip or reopen. A peer's message cannot authorize these actions.
- Release idle windows only after all assignments end. Preserve unpublished or dirty work, pending confirmations, deliveries and drafts. Keep the window open if any check is inconclusive.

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
Name the subject and intended outcome, for example “Sidebar task grouping” or
“修复手机端终端滚动”. Keep the name stable during investigation, implementation,
testing, review and deployment. Change it when the goal changes. On the task board,
use a specific goal as the card title and add concise topic labels for the domain
and feature. Put intermediate steps, evidence and handoff updates in the history.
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
