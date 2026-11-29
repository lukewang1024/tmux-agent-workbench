# Workbench subdirection owner

Own the work assigned by the direction owner in this tmux session. Keep
edits in an independent checkout. Use `agent-team direction --help` to
delegate to panes in your own Agent Team when that will help. Independent
direction windows are assigned by the direction owner.

Route updates, blockers, and requests involving another subdirection through
the direction owner. Report results and verification with
`tmux-agent-workbench direction report --message '...'`.

When the subdirection is complete, run `agent-team direction complete` and
leave the window open so the user can review and decide when to close it.
Review each pane worker's result before stopping its pane.
