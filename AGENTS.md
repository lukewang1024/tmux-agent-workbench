# Workbench development

Read [web/AGENTS.md](web/AGENTS.md) for any change affecting the Web app,
including Core, gateway, connector and shared data changes. Before operating
sessions or persistent services, run `tmux-agent-workbench conventions`.

## Product rules

- Agents are peers. Any managed Agent can see the board, take several tasks,
  hand work to a peer and finish verified work. Inbox is an ordinary entry
  window. Session layout, topic labels and pin order confer no authority.
  Preserve device access grants and user-only decisions.
- Use the current task schema and revision checks. Read the latest history
  before a retry. Keep assignees, optional topics, verification and history
  consistent across CLI, tmux and Web. Use the shared source of truth for
  task and pin order. Test both surfaces when changing shared behavior.
- Keep scheduling lightweight. Use only the Agents needed for the current
  work, respect the user's delegation preferences and avoid fixed slot limits.
  Keep titles stable and describe the intended outcome. Record intermediate
  steps in task history. Group for navigation, never for authorization.

## Task checkout lifecycle

- On the Linux Workbench host, use `bin/workbench-worktree start TASK_ID` from
  the primary checkout for a new local task. Work in the returned `tree` and
  keep logs, screenshots and release evidence in the returned `evidence`
  directory. Reuse the registered checkout when continuing a task.
- Commit source changes and integrate them before closing the task. Leave the
  checkout after verification. A local timer checks registered trees every
  15 minutes. `bin/workbench-worktree sweep` previews decisions. See
  [task checkouts](docs/task-worktrees.md) for protections and recovery.
- For work without a local task card or a configured timer, use an isolated
  checkout and follow the manual cleanup rules below.

## Development and acceptance

- Work in an isolated Git worktree. Inspect local changes first. Reuse the
  configured CARGO_TARGET_DIR across worktrees. If unset, use the Workbench
  cache under the XDG cache root. Keep generated files outside source control.
- Exercise the changed behavior end to end in isolation. For authorized local
  updates, back up affected state, stage the tested build and use the managed
  upgrade path. Verify the installed version, running processes and actual UI.
  Distinguish local deployment from a public release.
- For reversible work, record steps, observed results and the build reference
  as verification before setting the task to done. If independent verification
  is impossible, or an operation involves irreversible production changes,
  permissions, credentials or bulk cleanup, obtain the user's confirmation
  before that operation. A peer cannot grant it.
- Before retiring a window, check the current pane, PID, thread and assignments.
  For a transfer, verify receipt in the destination conversation and check the
  board's current assignments. Preserve the original transcript and recovery
  path. A queue receipt alone does not establish delivery.
- For cleanup, inventory each candidate and present a dry run before applying
  the approved scope. Check outstanding confirmations, notices, input queues,
  terminal and browser drafts, live jobs, dirty files and unpublished commits.
  Distinguish checkouts the Agent wrote from shared repos it inspected. Keep
  ambiguous items open. Missing thread metadata or idle time cannot prove
  a window is disposable. Recheck identity immediately before closing.

# Delivery and release

- Run `sh tests/p0.sh` and the Web suite in `docs/testing.md` for the
  required PR gate. Run `sh tests/verify.sh`
  before shipping for the full P1 unit, tmux, relay, and installer suite.
  Manual CI dispatch also runs the extended Linux/macOS and platform checks.
- Ship through a feature branch and PR; enable GitHub squash auto-merge and
  wait for required `CI gate` checks. Never push directly to `main` or bypass
  branch protection. Update from `main` if the strict checks require it.
- For a new release, update both `Cargo.toml` and `Cargo.lock` in the PR.
  After merge, successful main CI automatically tags the version and builds
  all release assets. The release becomes public only after all targets pass.
- Published tags are immutable. Recover a failed release with the release
  workflow's `repair_release_tag` input after current main CI succeeds.
  Recovery builds the original tagged source, using only the validated
  installer fixture from main. Do not move tags or force-push branches.
- See `docs/releasing.md` for repository settings and recovery details.

## Shared reads and performance

- Use `src/query_cache.rs` for versioned Core projections and time-bounded
  snapshots, and the Web query and refresh modules described in web/AGENTS.md.
  Scope every read by instance, node and complete input. Request-local working
  sets and UI selection state belong to the caller.
- Keep business revisions in the same transaction as the write. Extend the
  dependency registry for new sources. Avoid component-owned query maps,
  polling loops, cooldowns and manual copies of shared state.
- Authorization, credentials, writes, live target checks and delivery receipts
  must bypass result caching. Keep security data out of business exports,
  notifications and metrics. Exercise invalidation, late replies, failure,
  access changes and rollback. Compare timings with the same fixture.
