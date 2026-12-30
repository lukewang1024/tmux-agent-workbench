# Test levels

Tests are grouped by the cost and failure impact of the behavior they protect.
The required pull-request and main-push check combines Native P0 and the Web
suite on Ubuntu. Broader coverage is available in manual CI runs and release
validation.

| Level | Coverage | Where it runs |
| --- | --- | --- |
| P0 | Rust library and binary unit tests; CLI startup; task/workspace isolation; pane routing; daemon shutdown | Every PR and main push on Ubuntu; fifteen-minute job timeout |
| Web | Node gateway, provider adapters, and desktop/mobile Chromium fixtures | Every PR and main push on Ubuntu, using Node 24 and the lockfile's Playwright version |
| P1 | Full Rust suite, tmux UI/lifecycle integration, relay pairing, installer, and formatting | tests/verify.sh; manual CI dispatch on Ubuntu and macOS |
| P2 | iSH i586 static target, Intel macOS title hooks, and release-target compatibility | Manual CI dispatch and release workflow |

P0 protects the common task workflow and the routing/lifecycle boundaries where
a regression can affect another task or leave a background process behind.
P1 and P2 cover broader UI behavior, platform differences, packaging, and less
common integration paths without extending the required PR gate.

Native P0 exercises Agent folder moves through the Web runtime. With Node 24
and tmux installed, run `(cd web && npm ci --omit=dev)` before `sh tests/p0.sh`.
A full Web dependency installation also works.

To run the Web job locally with Node 24 and tmux installed:

```sh
cd web
npm ci --include=dev
npm exec --no -- playwright install --only-shell chromium
npm test
```

The mixed-provider direction test uses real tmux and process ancestry with
fixture Codex, TraeX, and Antigravity sessions. On Linux it covers native
Antigravity startup and dispatch, assigned task reads during session publication, and related
card visibility. Successful read recovery records the task and verified
Executor address in the local daemon log. The task revision and permissions
follow the regular `kanban show` path.

On a fresh Linux runner, add `--with-deps` to the Playwright install if
Chromium's system libraries are missing. The optional DeepSeek Harness smoke
test also needs a pinned CLI via `WORKBENCH_TEST_DSH_BIN`. The rest of the Web
suite uses local fixtures and needs no provider accounts.

To measure native snapshot freshness under concurrent requests on a private tmux
server, run the following from the repository root. This fixture measures actual
screen changes in both the daemon snapshot and shared sidebar cache. It adds a
7 ms delay per capture client and issues an interactive request every 450 ms.
Set both `--delay-ms 0` and `--interactive-ms 0` for an unloaded comparison.
For sustained contention, add `--interactive-ms 25 --inventory-ms 55` so a new
writer arrives during every shared inventory. Each run also stalls a capture
for two seconds and checks that an interactive writer can preempt it.

```sh
cargo build --locked --release --bin tmux-agent-workbench --example codex
python3 tests/snapshot-freshness.py target/release/tmux-agent-workbench target/release/examples/codex --panes 145 --duration 24
```

The native notification test runs real client, daemon, relay, and tmux processes
with isolated configuration and platform helpers. To exercise a mixed rollout,
set `WORKBENCH_TEST_LEGACY_CORE` to a compatible pre-change core when running
`tests/native-notification-policy.py` with the new core and the Codex fixture
binary as its two arguments.

To verify the Codex chat update with the real Linux startup menu, pass a
Workbench Core binary and the directory for an official Codex 0.178.0
standalone release to `python3 tests/codex-update-web.py CORE RELEASE_DIRECTORY`.
The test installs the current stable Codex release over a disposable copy
using the official installer. It exercises desktop and mobile Chromium with
the same isolated gateway, keeping the original process and both browser
drafts intact. Add `--paired` to verify the update over a real Workbench
connector.

On Linux, `python3 tests/agent-switch.py CORE CODEX` switches between a native
Antigravity fixture and real Codex with a loopback model. It uses private tmux
and Workbench state and checks that the previous process, unsent terminal input,
and neighboring pane stay available. Each replacement must receive its role
handoff once. Add `--executor` to exercise an assigned Executor, YOLO readback,
and uncertain task notices. To use an actual Antigravity CLI, pass `--agy AGY`
and `--agy-home PROFILE` with a disposable signed-in profile.

On Linux, `tests/executor-close-codex.py CORE CODEX PLAYWRIGHT_MCP [OLD_CORE]`
exercises protected close against a real Codex TUI and a loopback model fixture.
It uses private tmux, Codex, and task-board state.

OpenCode's native split path can also be checked with real OpenCode 1.18.32
and 2.0.25 executables and a local mock model. These tests own a temporary tmux
server and mock agents; it does not connect to an existing server or model:

```sh
cargo build --locked --bin tmux-agent-workbench --example codex
node tests/opencode-plugin.mjs
node tests/opencode-v2-plugin.mjs
python3 tests/opencode-launch.py
python3 tests/opencode-native-tmux.py
python3 tests/opencode-v2-native-tmux.py
```

If another OpenCode version appears first in `PATH`, set `WB_TEST_OPENCODE` to
the matching executable for each native integration test.
