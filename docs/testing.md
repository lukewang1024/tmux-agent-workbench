# Test levels

Tests are grouped by the cost and failure impact of the behavior they protect.
The required pull-request and main-push check combines Native P0 and the Web
suite on Ubuntu. Broader coverage is available in manual CI runs and release
validation.

| Level | Coverage | Where it runs |
| --- | --- | --- |
| P0 | Rust library and binary unit tests; CLI startup; task/workspace isolation; pane routing; daemon shutdown | Every PR and main push on Ubuntu; eight-minute job timeout |
| Web | Node gateway, provider adapters, and desktop/mobile Chromium fixtures | Every PR and main push on Ubuntu, using Node 24 and the lockfile's Playwright version |
| P1 | Full Rust suite, tmux UI/lifecycle integration, relay pairing, installer, and formatting | tests/verify.sh; manual CI dispatch on Ubuntu and macOS |
| P2 | iSH i586 static target, Intel macOS title hooks, and release-target compatibility | Manual CI dispatch and release workflow |

P0 protects the common task workflow and the routing/lifecycle boundaries where
a regression can affect another task or leave a background process behind.
P1 and P2 cover broader UI behavior, platform differences, packaging, and less
common integration paths without extending the required PR gate.

To run the Web job locally with Node 24 and tmux installed:

```sh
cd web
npm ci --include=dev
npm exec --no -- playwright install --only-shell chromium
npm test
```

On a fresh Linux runner, add `--with-deps` to the Playwright install if
Chromium's system libraries are missing. The optional DeepSeek Harness smoke
test also needs a pinned CLI via `WORKBENCH_TEST_DSH_BIN`. The rest of the Web
suite uses local fixtures and needs no provider accounts.

The native notification test runs real client, daemon, relay, and tmux processes
with isolated configuration and platform helpers. To exercise a mixed rollout,
set `WORKBENCH_TEST_LEGACY_CORE` to a compatible pre-change core when running
`tests/native-notification-policy.py` with the new core and the Codex fixture
binary as its two arguments.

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
