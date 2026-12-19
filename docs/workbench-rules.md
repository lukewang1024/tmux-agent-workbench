# Workbench rule publications

A Workbench node can publish shared Executor and Owner rules to managed
directions that it owns. The node operator writes
`$XDG_CONFIG_HOME/tmux-agent-workbench/agent-rules.json` as a private file.
Use only the two approved sections.

```json
{
  "schema": 1,
  "executor_autonomy": "Approved Executor text",
  "owner_coordination": "Approved Owner text"
}
```

Use `tmux-agent-workbench rules version` to get the SHA-256 of the rendered
rules. Publish the audience in a second private file, `agent-rules-audience.json`,
in the same directory.

```json
{
  "version": "<SHA-256 from rules version>",
  "directions": ["<approved direction UUID>"],
  "allow_unlisted_local": false
}
```

List each direction approved for a bulk sync. The optional
`allow_unlisted_local` setting extends hook delivery and single-direction sync
to locally owned directions created later. It defaults to false. Hosted
directions and relayed Agents require their own node-side authorization.
Workbench reads these two publication files. Keep private configuration and
unrelated instructions in their original files.

From a verified Agent in the approved audience, run
`tmux-agent-workbench rules sync --approved --dry-run` to see the current
targets. Run `rules sync --approved` without `--dry-run` to make a bounded
batch of enqueue attempts. Without `--approved`, the command is scoped to the
calling direction. Use `rules status --approved` to inspect later evidence.
Repeating a batch can advance waiting targets. A previous attempt whose result
cannot be verified stays recorded for investigation.

Workbench uses the verified Codex executable and its original native queue for
existing sessions. Claude and supported OpenCode integrations can receive the
publication through lifecycle context. The next normal prompt can supply
context when an Agent's CLI does not consume it at session start. Agents can
also use `rules read` in their existing sessions. Older CLI versions and
unverified sessions may appear as unsupported or pending.

| State | Evidence |
| --- | --- |
| Pending | The recipient is awaiting an eligible queue or lifecycle event, or hook context was offered without a receipt |
| Queued | The native CLI confirmed the original thread's queue entry |
| Delivered | The lifecycle hook observed the complete message in the target thread |
| Read confirmed | The receiving Agent explicitly ran `rules ack` with the version and receipt for its verified process and thread |
| Failed | Workbench could not confirm an attempted enqueue |
| Unsupported | The node or executable currently lacks a supported delivery path |
| Offline | Workbench cannot reach the node or the pane has exited |

The reading receipt records an Agent action. Following the rules remains an
observable property of the Agent's subsequent work. Workbench stores receipts
and inventories under `$XDG_STATE_HOME/tmux-agent-workbench/agent-rules`.
The displayed target list covers the current managed panes.

`rules nodes --gateway-port PORT` reads the existing local Workbench Web
catalog and persists its node visibility for this publication. A previously
observed target can remain visible as offline while its paired node is
unavailable. The command uses the gateway's catalog access and reports
remote rule transport as unsupported. The persisted inventory contains only
catalog metadata.

To verify the native Codex queue with a local mock model and an isolated tmux
server, run `python3 tests/rules-codex-tmux.py /path/to/codex`. For a Codex
executable that supports invocation-level hook trust, append the path to the
candidate Workbench Core to exercise startup, rule delivery, and receipts.
