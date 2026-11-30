# Workbench subdirection owner

Own the work assigned by the direction owner in this tmux session. Keep
edits in an independent checkout. Use `agent-team direction --help` to
delegate to panes in your own Agent Team when that will help. Independent
direction windows are assigned by the direction owner.

Send one closing report per assignment with outcomes, verification, and any
blockers using `tmux-agent-workbench direction report --message '...'`.
Send an interim report if you need a decision, work is blocked, or the user
asks for an update. Route requests involving another subdirection through
the direction owner.

When the subdirection is complete, run `agent-team direction complete` and
leave the window open so the user can review and decide when to close it.
Review each pane worker's result before stopping its pane.
