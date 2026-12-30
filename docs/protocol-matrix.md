# Local CLI Protocol Capability Matrix

Recorded `2026-12-26` (read-only probes, commit base `bea285b`, reference Orca `stablyai/orca v1.4.214` / `c688173`).

| CLI | Local Version | Latest Available | Install Shape | OSC 7501 Binary Probe | Structured / Control Surface | Update Status & Safety Notes |
| --- | --- | --- | --- | --- | --- | --- |
| `traex` | `0.225.0` | `0.226.0` (2026-12-24) | Versioned release dir `~/.local/share/traex/releases/` + `current` symlink | Yes (`]7501;state=`, `app=traecli`, `]7501;state=clear`) | `app-server` (110 client RPCs incl. `turn/steer`, `turn/btw`, `turn/removePendingInput`, `thread/goal/*`; 10 server requests incl. `item/tool/requestUserInput`, `item/permissions/requestApproval`, `mcpServer/elicitation/request`), `acp serve`, `queue_1.sqlite` | Workbench previously hardcoded `0.225.0` in `src/direction.rs:3810` and `web/executor-readback.mjs:327`. Updated to semver-aware `>= 0.225.0` in `feat/orca-protocol-traex`. |
| `codex` | `0.179.0` | `0.180.0` | Versioned standalone dir `~/.codex/packages/standalone/releases/` + `current` symlink | Yes (`]7501;state=`, `]7501;state=clear`) | `app-server-control.sock` WS, `turn/steer` | Safe to update via standalone installer (old inode stays alive for running panes). |
| `claude` | `2.1.346` | `2.1.358` | Versioned binary `~/.local/share/claude/versions/` + symlink | Dynamic / not matched in static string scan (`stablyai/orca` verified live `2.1.302+`) | Hooks v1, stream-json SDK, POSIX PreToolUse decision | Safe to update via `claude update`. Answering OSC 7501 `?` probe suppresses window-title glyphs — keep shadow-only by default. |
| `opencode` | `1.19.6` | `1.19.6` (latest) | `nodenv` shim (`opencode-ai`) | Not present (`opencode2` absent) | `acp`, `serve`, SQLite | Already latest (`1.19.6`). Note: V2 (`opencode2`) has incompatible SQLite schema and plugin API. |
| `pi` | `0.85.1` | `1.12.0` | Execs hash-pinned `distributed-workbench/computer-use-runtimes/26beb2bf...` | Below Orca verified `1.3.0` | Extension (`pi-workbench-extension.mjs`) | **Do not mutate in place**: pinned runtime hash managed by `distributed-workbench`. Major jump `0.x -> 1.x`. |
| `dsh` | `0.2.2-rc.5` | `0.3.0-rc.4` | Symlink into `tmux-agent-workbench/providers/deepseek-harness-0.2.2-rc.5` | Source-only check in Orca | ACP (`dsh-live`), Zstd multi-frame JSONL v4 | **Pinned**: `web/dsh-session.mjs` targets `dsh-v0.2.2-rc.5` JSONL v4 format. |
| `agy` | `1.5.29` | Managed (`AGY_CLI_DISABLE_AUTO_UPDATE=true`) | Wrapper `~/.local/bin/agy` → `agy.real` | Yes (`]7501;?` probe present) | Native terminal queue + transcript/screen Q&A, `agy-acp` | **Hold**: hardcoded `("antigravity", "1.5.29")` in `src/direction.rs:3807`, and active host session runs `agy 1.5.29`. |

## TraeX `turn/steer` Schema Summary (`traecli 0.225.0`)

Generated via `traex app-server generate-json-schema`:
- Request `TurnSteerParams`: `{ threadId, expectedTurnId, input: UserInputParams[], submissionId?: string | null }` (note: schema explicitly states `submissionId` does **not** deduplicate actual admissions — callers must use `GenerationFence` on ambiguous outcomes).
- Response `TurnSteerResponse`: `{ turnId, submissionResult?: { outcome, ... } | null }`.
- `TurnSubmissionOutcome`: `started | steered | rejected | error`.
- `TurnSubmissionRejectionKind`: `serverDraining | superseded | notIdle | pendingTriggerTurn | planMode | noActiveTurn | expectedTurnMismatch | activeTurnNotSteerable | outputSchemaMismatch | emptyInput | invalidRequest | capacity | sessionUnavailable | policy | unknown`.
- Server→Client requests: `item/permissions/requestApproval`, `item/tool/requestUserInput`, `mcpServer/elicitation/request`.
