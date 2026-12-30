# Local task worktrees

On the configured Linux host, run `workbench-worktree start 123` with an open
local task number. It creates a branch from local main. Its JSON output gives
the checkout, branch, shared Cargo build directory and evidence directory.
Use one checkout per task. Team members working on the same task should
coordinate access to the checkout.

The default root is `$XDG_STATE_HOME/tmux-agent-workbench/task-worktrees`.
Each receipt directory contains `active.json` and `evidence/`. The corresponding
checkout is under `trees/` with the same name. Cargo reads the parent
`trees/.cargo/config.toml` when invoked from the checkout. The default target
is `$XDG_CACHE_HOME/tmux-agent-workbench/cargo-target`. An explicit
`CARGO_TARGET_DIR` takes precedence. Copy a tested executable into the evidence
directory before relying on it for a release. Other builds may reuse the target.

Run `workbench-worktree sweep` for a read-only preview of registered tasks.
The user timer runs `sweep --apply` every 15 minutes. It checks local SQLite
task state, notices and confirmations. Only a done task with a clean checkout
can produce a Git bundle. An unmerged branch retains its checkout until its
tip is an ancestor of local main. Squash merges may require manual review.
The timer requires a Linux path usage checker in `WORKBENCH_PATH_USE_CHECK`
and a live tmux server. Files, locks, operations in progress, untracked or
ignored output, active processes or panes can hold a checkout. Keep generated
output outside it. The timer never closes panes, changes task status, pushes
commits, deletes branches or sweeps manually created worktrees.

After removal, `closed.json`, the evidence and the verified bundle remain.
To recover, use `git worktree add PATH BRANCH` from the primary repository.
If the local branch was separately deleted, inspect `git bundle list-heads FILE`
and fetch that ref from the saved bundle into a new local branch.

Inspect `systemctl --user status workbench-worktree.timer` and
`journalctl --user -u workbench-worktree.service`. Pause automatic cleanup with
`systemctl --user disable --now workbench-worktree.timer`.
