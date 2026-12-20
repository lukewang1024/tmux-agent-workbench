# Workbench Web

Workbench Web is an optional PWA distributed in the tmux-agent-workbench
source tree. The gateway joins the local tmux server with any machines you
explicitly pair. The top-left menu switches between Agents, Kanban and Sessions
and contains the machine picker and Settings. Refresh returns to the current
page and conversation in the same tab.
The Agents and Sessions lists use the Sidebar's grouping, priority, status
colors and pins. Pinning and sorting update the same state on the target machine
that its Sidebar reads. Open Search from any of the three pages, or press
`Ctrl+K` (`Command+K` on macOS). Search follows the selected machine scope.
The local Kanban is searchable by task number or title when the scope includes
the gateway machine. Select a task result to open its card.

The Agent view opens the original Codex conversation. A fresh Agent can receive
its first message while its transcript is empty. Workbench thread metadata or
the rollout open in the verified Codex process identifies the saved conversation.
Scroll up to load earlier messages. Messages can be copied individually or
together through the selection control. Chat sends follow-ups while the Agent
is idle, working or done. Codex handles submitting the message in the active
conversation. Open the Agent's terminal for CLI permission prompts. The
conversation activity panel shows pending Workbench confirmations and queued
messages. Assignments and Executor reports appear as cards with the sender.
Use **Attach images** or paste an image into the composer to send up to three
images with an optional caption. Remote Agents need an updated Web connector.
Press **Enter** to send from the composer. Hold **Shift**, **Ctrl**, **Alt**, or
**Cmd** with **Enter** to insert a newline. Press **Tab** to accept a command or
skill suggestion. Expand an Agent message's tool activity and select an entry
to view its status and recorded duration. For exec calls, the detail also shows
the command, available text output and any recorded exit code. Output is fetched when the
detail opens. Remote output requires a connector that supports tool results.

Drag the separators to resize the list, conversation and preview. You can also
focus a separator and use the arrow keys. Workbench remembers widths per
browser. On medium viewports the preview takes the list's place beside the
conversation. On small viewports each view uses the full screen.

Use the model, thinking and permissions controls beside the composer. Codex
provides the available models, thinking levels and allowed permission profiles.
Selections made during an active turn are saved for the next turn started from
Workbench Web. **Stop** occupies the composer action while the Agent works and
remains available alongside **Send** when the draft contains text.

Type `/` to list commands from the running Codex client, or `$` to find skills
available in its workspace. Selecting a suggestion fills in the draft. Send a
slash command to run it, and open the session Pane for commands that require
further terminal interaction. Drafts and failed sends stay in the browser.

Use **New Direction** from the Web or tmux status bar **+** menu. In a
managed direction, use **Add Subdirection** in the Web creation menu or
conversation's direction picker, or **Add Executor** in the tmux menu.
Enter a name and an optional initial goal.
Workbench starts the Executor in a separate tmux window. In Web, open it once
the conversation becomes available.

Choose a web link preference in **Settings**. **Smart preview** is
the default. Workbench renders public GitHub Markdown files and READMEs,
pull request file diffs, GitHub Docs, MDN and Android Developers in the
preview iframe. Allowlisted web.dev articles and guides use Readability in the
same viewer. Smart preview sends other web links to the browser, including
Android App Links. **Always use iframe (testing)** uses the same previews and
attempts to embed other external HTTP(S) links directly. Sites can deny direct
embedding. **Always use browser** opens all web links externally. Failed web
previews offer **Open in browser**. A retry is available for temporary service
failures. If the GitHub README API is unavailable, Workbench can load a public
`README.md` from the repository root.
**Dark mode** and **Reduce motion** in Settings can each follow the OS or be
set independently on this device.

Local file links open in the panel in every mode. The Agent machine reads UTF-8
text, Markdown and PNG, JPEG, GIF or WebP files up to 768 KiB from the Agent's
workspace. Source previews show line numbers and highlight recognized languages.
A line suffix such as `src/example.js:24` opens and highlights that line.
Remote file previews require a connector that supports the file preview command.
Markdown previews show embedded workspace images and raster data URLs.
External images and frames load when you select them. Select a loaded image to
open the zoomable image viewer.

Use **Preview diagram** on a Mermaid code block in a conversation to open the
diagram in the sidebar. Markdown previews render Mermaid diagrams inline, and
workspace `.mmd` and `.mermaid` files open as diagrams. Select the diagram to
open a larger viewer. Pinch or use the zoom controls, then drag to move around.
Use **Fit to view** to see the whole diagram again. Expand **Diagram source**
to read the original Mermaid text.

The provider marks identify the Agent CLIs in the list and belong to their
respective owners. The artwork comes from the [OpenAI mark in Lobe Icons],
the [Anthropic press kit], [OpenCode's brand assets], and the [TRAE website].

[OpenAI mark in Lobe Icons]: https://github.com/lobehub/lobe-icons/blob/master/packages/static-svg/icons/openai.svg
[Anthropic press kit]: https://www.anthropic.com/press-kit
[OpenCode's brand assets]: https://opencode.ai/brand
[TRAE website]: https://www.trae.ai/

**New Agent** asks for the target machine and tmux session. It starts the
Agent in that session using the machine's saved Sidebar launch settings.
Choose **New tmux Session** and enter a name to start in a new session, with
the machine's home directory as the starting directory. On a
machine with no saved setup, it uses the first installed Agent CLI in the
Sidebar's tool order.

## Start a local preview

Install the Workbench core and use its launcher from the same checkout. The Web
module requires Node.js 22 or newer and the dependencies in its lockfile.

    npm ci --omit=dev --prefix web
    tmux-agent-workbench web serve --name my-devbox

### Named PWA instances

Use setup to create a separate installable app for personal, work, or another
purpose. The wizard asks for the purpose and a stable instance ID, then chooses
a free localhost port and creates separate XDG config and state directories.
The app name and its blue, green, amber, violet or custom icon color are changed
later from **Settings → App name and icon**. The install ID remains stable, so
the browser keeps this PWA separate from other Workbench instances.

    tmux-agent-workbench web setup
    tmux-agent-workbench web start personal-workbench

For scripts or services, provide the purpose and instance ID as options:

    tmux-agent-workbench web setup --purpose work \
      --instance work --socket /absolute/path/to/tmux.sock
    tmux-agent-workbench web start work

Use `tmux-agent-workbench web list` to inspect configured instances and
`tmux-agent-workbench web profiles` to list colors. An instance's state is
isolated automatically. Instances use the current tmux server by default; pass
an explicit `--socket` during setup when an instance should control a different
tmux server. `web start INSTANCE` can also be selected by setting
`TMUX_AGENT_WORKBENCH_WEB_INSTANCE` in a service environment. The PWA name and
ID can be overridden at startup with `TMUX_AGENT_WORKBENCH_WEB_APP_NAME` and
`TMUX_AGENT_WORKBENCH_WEB_APP_ID`.

Each instance keeps its own manifest ID even when two instances share a browser
origin. The selected color appears in the generated 192 px and 512 px icons.
Changing an installed app's name or icon updates its manifest. The browser may
ask you to review the identity change before applying it to the installed PWA.

### Termux setup and startup

After installing the Workbench core and enabling its tmux plugin, run:

    tmux-agent-workbench web setup --purpose personal --instance personal

Setup installs missing Termux packages and the pinned npm dependencies, creates
the instance, and starts it through Termux's service manager. It prints the
local URL to open in Chrome. Automatic port selection on Termux starts at
7081, leaving 7080 available for an existing SSH tunnel. Re-running setup for
an existing instance keeps its URL and PWA identity.

Starting Termux alone leaves the gateway down. When the Workbench tmux plugin
loads or a tmux session starts, the hook starts only the configured gateways
bound to that server's socket. To save the instance without preparing the npm
dependencies or registering a service, pass `--configure-only`. The manual
`web start INSTANCE` command stays available for foreground troubleshooting
when the supervised gateway is stopped.

Run the service as the user who owns the tmux server. To choose a specific
server, pass its absolute Unix socket to --socket. Inside tmux, get the current
path with tmux display-message -p '#{socket_path}'.

The gateway listens on IPv4 loopback. The default listener is
127.0.0.1:7080 and the default browser origin is http://localhost:7080.
With a loopback browser origin, direct localhost and trusted SSH forwards
open without a passkey. Writes and terminal input require the same browser
origin. Use `--loopback-auth off` to require a passkey on a localhost origin.
A non-loopback origin always requires a passkey.

For a Passkey-enabled origin, issue an invitation in a terminal under the
same account.

    tmux-agent-workbench web invite

For a custom state directory or browser origin, pass the gateway's --state
or --origin value to the invite command.

Open the resulting link and create a Passkey using the device's screen lock.
Invitations expire after ten minutes and are consumed by successful enrollment.
Treat an unused invitation like a credential. For another device, open
Settings → Passkeys on a signed-in device and choose **Set up another device**.
Copy the link to the device you want to set up and open it in Chrome.
Passkey management requires a Passkey session. On a localhost configuration,
open /browser-sign-in at the configured origin to sign in for key management.

## Language

The gateway selects the Web interface language when it starts. Set LOCALE to a
language tag or a POSIX locale to choose explicitly.

    LOCALE=zh_CN.UTF-8 tmux-agent-workbench web serve

With LOCALE unset or set to auto, the gateway checks
TMUX_AGENT_WORKBENCH_LANGUAGE, then the system message locale. LC_ALL has
precedence over LC_MESSAGES and LANG. LANGUAGE can select the display language
for a locale other than C or POSIX. Chinese locale variants use Simplified
Chinese. Unset or unsupported locales use English. Restart the gateway after
changing its locale, then close and reopen Workbench in the browser or installed
app to load the updated shell. CLI prompts and diagnostics use English.

## Appearance

Workbench Web follows the device's light or dark appearance and uses the native
Sidebar's One Light and One Dark colors. When a tmux server publishes an
`@adaptive_palette` for that appearance, the interface uses its background,
foreground, muted text and selection colors. Colors such as `colour2` from
tmux-adaptive-theme's full mode use the terminal's corresponding ANSI color.

Set `WORKBENCH_WEB_TERMINAL_THEME` before starting the gateway to use your
terminal's colors. It points to a JSON file with `light` and `dark` objects.
Each contains `background`, `foreground` and `cursor` as six-digit hex color
strings and an `ansi` array of 16 hex colors in terminal palette order (normal
black through white, then bright black through white). Both the embedded
terminal and indexed Agent status colors use this palette.

## Use Android over SSH

Keep the default listener and browser origin on the gateway. In Termux,
use an existing SSH route to the gateway that permits local TCP forwarding.
Replace gateway-host with the SSH host or alias used on the phone.

    ssh -NT -o ExitOnForwardFailure=yes \
      -L 127.0.0.1:7080:127.0.0.1:7080 gateway-host

With the tunnel running, open http://localhost:7080 in Chrome on the phone.
The SSH forward carries the direct connection and Workbench opens without a
Passkey. Chrome treats localhost as a secure context for Service Workers.

Choose Add to home screen, then Install in
Chrome. You can also use the installation control in Settings. Keep the
tunnel running whenever you open or use the installed app. The service worker
caches the app shell and provider icons. The top banner shows one notification
at a time. The bell keeps updates, Agent completions and recent operation
feedback after the banner closes. Choose **Refresh** from either the banner
or the notification center when an update is ready. Conversation history and
terminal data are fetched on demand.

If an older installed app still shows its previous interface, open
http://localhost:7080/?refresh=1 with the tunnel running. This uses the
current app shell at the same origin.

## Use a browser HTTPS origin

For remote access, keep the backend bound to loopback and use a dedicated
HTTPS origin behind a proxy restricted to your VPN or authorized devices.
Use a supported Node.js release with current security patches and a
certificate trusted by the browser.

    tmux-agent-workbench web serve \
      --listen 127.0.0.1:7443 \
      --origin https://workbench.example.net \
      --loopback-auth off \
      --trusted-proxy \
      --name my-devbox

Forward this origin's HTTP and WebSocket traffic. Preserve `Host` including
any non-default port and preserve the browser's `Origin`. The trusted proxy
option requires the proxy to overwrite `X-Real-IP` with the actual client
address and `X-Forwarded-Proto` with `https`, also for WebSocket upgrades.
The gateway accepts these headers only over its loopback socket with the
configured host. Untrusted traffic must never reach this backend directly.
Apply connection and request limits at the edge. A current, authenticated
TLS reverse proxy is the only public-facing component in this setup.

Issue the passkey invitation for that HTTPS origin. When the loopback hop
needs TLS, provide both `--cert` and `--key`. To retain a separate
passwordless localhost service at the same time, use a separate listener
and private `--state` directory for the HTTPS gateway. A connector can be
paired to multiple gateways using separate state directories. Do not publish
a raw TCP forward to the passwordless listener. SSH access to that listener
is equivalent to local Workbench access.

### Device access

An Owner can manage passkeys and operate every machine. An Operator can view
and control the machines named in its grant. A Viewer can read the selected
machines' conversations, files and terminal output. A Viewer cannot submit
messages, type in a terminal or change workspace state. Existing passkeys
retain Owner access. All sessions associated with a credential end when
its grant changes or the credential is revoked.

Open Settings → Passkeys to issue an invitation or edit a grant. The CLI
can also issue machine-scoped invitations. Use `local` for the gateway
machine and the connector ID for each paired machine.

    tmux-agent-workbench web invite --origin https://workbench.example.net \
      --role viewer --node local --node node-a

The gateway writes a private, rotating `access-audit.jsonl` in its state
directory. It records the credential fingerprint, client address, action,
target machine and outcome for sensitive operations. It omits credentials,
request bodies and terminal input. Connection and lease events are recorded
for browser terminals. Keep access to this file restricted and configure
retention at the proxy if you need longer-lived audit records.

## Get background completion notifications

Open **Settings → Background notifications → Enable** on each device and
allow notifications when the browser asks. Use HTTPS or direct localhost. On
iOS, install Workbench on the Home Screen and enable notifications from there.
Choose **Disable** in the same settings to unregister this browser. Signing
out with the Workbench button also unregisters it.

The gateway sends new Agent completions even when no Workbench page is open.
The browser or operating system must be able to receive background push.
The notification contains the Agent title and a link for the original machine,
Agent, pane and thread. Turn on **Show completion summaries** per device to
include up to 160 characters from the completed Codex turn's final reply.
The option starts off on each device. Workbench sends the title when a
matching final reply is unavailable. Notification content can appear on the
lock screen. Opening the conversation may require signing back in. If the
target has since changed or gone away, Workbench reports that the original
conversation is unavailable.

Keep the gateway running and allow outbound HTTPS to your browser’s push
service. The gateway accepts subscription URLs for Google FCM, Mozilla
Autopush, Apple Web Push and Microsoft WNS. Keep the gateway's private Web
state directory to preserve its push identity and subscriptions across
restarts. Paired machines need an updated Web connector and synchronized
clocks. The gateway skips older completions and makes one delivery attempt
for each new completion per subscribed device. Delivery remains subject to
browser and OS settings and the push service's availability.

## Pair a remote host

Issue a separate invitation for each machine on the gateway:

    tmux-agent-workbench web node invite node-a

On that machine, install the same Workbench checkout and Web dependencies.
Run the connector as the operating-system user who owns the tmux server:

    tmux-agent-workbench web node join --gateway https://workbench.example.net
    tmux-agent-workbench web node run

The join command reads its invitation from standard input. It stores a
machine-specific credential in the private Web state directory. The connector
initiates an outbound WebSocket, keeps it alive, and reconnects when the route
returns. Run it as a user service on Linux or as a LaunchAgent on macOS where
appropriate. The process needs the Workbench launcher, Node.js, and tmux on PATH.
For a supervised Linux gateway, use `Restart=on-failure`, `RestartSec=2s`,
and `TimeoutStopSec=12s`. This gives the gateway time to drain HTTP requests
and lets the supervisor recover if it cannot finish stopping. Paired connectors
reconnect with their saved credentials when the gateway starts accepting traffic.

Hosts that have the Workbench core binary and an existing tmux server can run
the connector with --observe-snapshot. Set WORKBENCH_WEB_CORE to the absolute
core path when running web/cli.mjs directly. Agent inventory in this mode is a
one-shot observation through the Workbench detector, so it works without a
daemon, hooks, or changes to the server's layout and options. The display can
only include thread identity and status that the detector can infer from live
process and pane data.

A machine with an existing SSH route can connect through a loopback forward
to the gateway's listener. For example, running an SSH forward from a remote
host supports a Mac with its SSH server disabled:

    ssh -N -L 17080:127.0.0.1:7080 gateway-host
    tmux-agent-workbench web node join --gateway http://127.0.0.1:17080
    tmux-agent-workbench web node run

The browser uses the address configured with --origin. Node transport uses
the connector's own loopback HTTP address within the SSH tunnel. Workbench
also supports optional Machine Fabric inventory hints. Pass
--fabric-node node-a=executor-id to the gateway to show the named host as
pending before it pairs. Fabric-provisioned SSH forwards can carry the
connector using the same loopback address.

Use web node list on the gateway to inspect pairings. Use web node revoke NAME
to remove a node's authorization. To pair it again, stop the connector, run
web node forget on that host, and enroll with a fresh invitation. A node that
has previously connected shows as offline when its connection is lost.

## Panes and login

Expand a Session to browse its windows and open a specific Pane. Sidebar
panes are filtered from the list. Choose **New Terminal** to start a fresh
Shell in a new window or split Pane. Terminals opened from Sessions start in
watch mode. Enable input to become the single browser writer for that Pane.
From a blocked Agent, **Respond in terminal** requests input for its Pane as
soon as the terminal connects. Back returns to the Agent's conversation.
Independent Web windows can resize to the terminal viewport. Splits follow
their tmux geometry. Reconnecting attaches to the original Shell while it still
exists.

The gateway runs with the authority of the tmux user on paired machines. A
signed-in operator can open terminals and send their input. Protect the gateway
account and the Web state directory. By default the state is stored under
$XDG_STATE_HOME/tmux-agent-workbench/web and the CLI accepts a --state override.
Direct loopback access trusts processes and SSH users that can reach or forward
the listener. Use an HTTPS browser origin for a reverse proxy and preserve its
browser origin. A local proxy that rewrites the host and origin and drops all
forwarding headers is indistinguishable from a direct connection.
Passkey sessions survive gateway restarts and expire according to their
original age and idle limits. A verified expiry, credential change or
sign-out closes terminal connections and clears sensitive views and drafts
on this browser. A temporary outage preserves drafts while the same session
remains valid. Browser terminal connections validate their origin and session.

External images and embedded websites load after an explicit user action.
Local attachments continue to display automatically. Clicking a blocked
preview contacts the third party, which can see the device's IP address.

## Browser code

The PWA uses standard HTML, CSS, and JavaScript modules served by the Node.js
gateway. It runs directly from the checkout. The gateway versions the browser
modules and gives the service worker the same asset list for offline startup.

`app.js` coordinates navigation and the active view. `chat-state.js` owns local
drafts, delivery retries, history reconciliation, and pending settings by
conversation. `terminal.js` owns the xterm view, socket lifecycle, and PTY input.
`connection.js` reports gateway reachability and handles recovery probes.

```mermaid
flowchart TD
    App["app.js<br/>Navigation and active view"]
    App --> Chat["Conversation<br/>chat-state.js · composer-images.js<br/>composer-focus.js · message-tools.js"]
    App --> Filters["Agent state filters<br/>state-filters.js"]
    App --> Panel["Preview pane<br/>link-panel.js<br/>link-tabs.js · link-policy.js"]
    App --> Runtime["Terminal and status<br/>terminal.js · connection.js<br/>notifications.js"]
    Panel --> Content["Preview content<br/>link-preview.js<br/>reader-preview.js · file-preview.js"]
    Content --> Diagram["Diagram preview<br/>mermaid-preview.js"]
    Chat -.-> Diagram
    Chat --> Viewer["Image viewer<br/>image-viewer.js"]
    Diagram --> Viewer
    Diagram --> Renderer["Isolated renderer<br/>mermaid-renderer.js"]
```

`link-panel.js` owns the open pages and their selected tab. The tab controls
adapt to available space and call back when the user selects or closes a tab.
The preview stays mounted when the controls switch between layouts.

## Gateway and connectors

```mermaid
flowchart TD
    PWA["Browser or installed PWA"] -->|"HTTP · terminal WebSocket"| Gateway["server.mjs<br/>Passkeys · assets · workspace API"]
    Gateway --> Local["Local node<br/>tmux.mjs"]
    Gateway <-->|"Connector WebSocket"| Remote["Paired node<br/>connector.mjs · tmux.mjs"]
    Local --> LocalRuntime["Local snapshot and tmux"]
    Remote --> RemoteRuntime["Remote snapshot and tmux"]
    Local --> History["Per-node Codex history<br/>history.mjs · history-tools.mjs"]
    Remote --> History
```

### Messages between Agents

Workbench uses a versioned envelope for Agent setup, direction assignments
and reports, task notifications, confirmation answers, handoffs, and automatic
split tickets. Core writes exactly one `[Workbench message] {JSON}` line at the
start of the prompt, then a newline and the Markdown body. The JSON carries
`version`, a stable message `id`, a namespaced `type`, and `sender` and `recipient`
addresses. Type-specific fields include task IDs and revisions, or the original
confirmation ID and question. A startup message can omit `recipient.thread`
while the Agent is launching. Pending confirmation requests remain in the
conversation's activity panel.

Core derives addresses from verified Workbench participants. It checks
task permissions and revisions in Kanban, binds paired operations to the
connector's machine, and resolves the live recipient before queueing. The
gateway checks the first line and selects a card by `type`. Instructions in
the header remain available to the Agent and are omitted from the card.
The body can contain blank lines, older labels, and examples of the protocol.
A valid envelope with an unrecognized type gets a generic display card with
no protocol actions. Invalid headers and unsupported versions remain ordinary
message text. Commands and APIs independently enforce permissions when applying
a change.

Pending task deliveries retain the same ID across retries. A paired connector
records a receipt when the queue accepts delivery and acknowledges later
replays of that ID. A queued receipt confirms acceptance into the queue.
Chat history shows messages after they enter the conversation. The current
task or confirmation record shows the applied result. Queueing and saving the
receipt are separate operations, so a crash between them can cause a retry.
Use the current task revision or confirmation ID when applying an instruction.

The shared Tasks bridge retains the legacy text alongside task envelopes so
older connector cores can receive them during an upgrade. Executor handoff
notifications retain their legacy bridge format and are encoded for chat on
the receiving Core. The gateway also recognizes older Workbench message formats
from stored history and older connectors.

## Verify a local checkout

    npm test --prefix web
    sh tests/p0.sh

The Web tests create and remove disposable tmux servers on isolated sockets.

## Executor defaults by direction

Open the direction Owner's menu in Agents and choose **Executor defaults**.
Set a shared default or select **Executor** or **Add Executor** to configure
the independent Executor and subdirection launch roles separately. Leave
**Scene** blank to edit that role's default. Set a scene ID to edit the
profile used when a launch or a graded dispatch names that scene. Choose
**Inherit default** to remove the selected setting.

Agent Team resolves a one-time profile first, then the matching role and scene,
the direction's defaults, and the execution node's Agent Team global policy.
With no scene, resolution starts at the direction's defaults. The Luna,
Terra and Sol risk tiers remain independent of the CLI. A direction with
Executor defaults uses graded routing to assign its cards. Preview the target
and confirm with the returned Executor thread, settings revision and selection
key. The record shows the profile source and the model observed on the target.

A launch checks the execution node's CLI and catalog. It waits for the live
profile and account whenever Agent Team selected a new managed profile. Missing
credentials or an unverifiable profile leave the task undelivered and give the
Owner a chance to choose another eligible profile or Executor. Continuation
verifies the original session and uses its recorded profile when reopening it.
Existing directions with no scene or custom configuration use the prior Workbench
tier settings until an Agent Team global policy replaces them. Update the gateway,
Owner and execution node for hosted defaults and verified scene dispatch.

## Automatic Executor close

The shared Tasks gateway automatically closes an eligible Executor after its
local direction Owner accepts a task from Review. Set
`--executor-auto-close off` on `web serve` or `web start` to pause automatic
closes. The Owner can read the current results and hold reasons at
`GET /api/executor-auto-close`.

Automatic close currently supports a verified Codex process in a dedicated
pane on the Linux task-board machine. Workbench checks the original launch,
task revision, pending notices and follow-ups, direction ownership, living
subordinates, native queue and turn, terminal input, and archived transcript.
An attached tmux session, an open browser view, or an unresolved input lease
keeps the Executor open. A browser releases its view when it leaves without
a draft or unconfirmed send. The view remains protected after a disconnect
or restart if the browser cannot confirm this.

The protection applies prospectively to new Executor processes with the
shared Tasks gateway as their browser entry point. Older browser clients,
earlier Executor processes, reopened threads, paired nodes, and CLIs without
queue and draft proof stay open with the reason recorded when considered.
For independent Web instances serving the same task-board socket, keep
automatic close disabled on the shared Tasks gateway.

When a close succeeds, the Executor appears in its Owner’s ended history
and the original transcript remains readable. A restarted gateway checks the
original process and completes its history record. A durable native receipt
limits the close signal to one attempt per process. A pending continuation
can use the existing original-session recovery flow after the process exits.
