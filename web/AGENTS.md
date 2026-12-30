# Workbench Web development

Apply the [repository rules](../AGENTS.md) and these requirements to the
Web UI, gateway and Web-facing behavior. Consult [Workbench Web](../docs/workbench-web.md)
for user flows and [testing](../docs/testing.md) for the full gate.

## Use the existing interaction patterns

Inspect a working example before adding a control. Extend shared components
when needed. Use these entry points under [public/](public/).

| Need | Start here |
| --- | --- |
| Buttons, rows, glyphs and sheet actions | [dom.js](public/dom.js) |
| Menus, pickers, confirmations and responsive sheets | [action-menu.js](public/action-menu.js) and the picker and action sheet callers in [app.js](public/app.js) |
| Filters with several independent choices | [state-filters.js](public/state-filters.js) and [agent-sections.js](public/agent-sections.js) |
| Sidebar groups, goal titles and tags | [agent-sections.js](public/agent-sections.js) and [agent-topics.mjs](agent-topics.mjs) |
| Sticky pins and ordinary rows | [pinned-list.js](public/pinned-list.js) |
| Responsive layout, colors and sizing | [workspace-layout.js](public/workspace-layout.js) and [style.css](public/style.css) |
| Conversation drafts and composer focus | [chat-state.js](public/chat-state.js) and [composer-focus.js](public/composer-focus.js) |

- Use the app's picker, adaptive sheet, confirmation and toast patterns.
  Avoid standalone native select menus and browser alert, confirm or prompt
  dialogs where the app has an equivalent. Keep semantic buttons, inputs,
  accessible dialogs and keyboard behavior inside the shared controls.
- Define workspace breakpoints, pointer capabilities, viewport segments and
  keyboard fitting in [workspace-layout.js](public/workspace-layout.js).
  Use the shared data attributes for layout and container queries for local
  sizing. Keep adaptive sheets mounted during resize. Test folding both ways
  with a draft, an open menu and a preview, including a simulated keyboard.
- Open a popover anchored to the trigger on desktop and an adaptive sheet on
  touch screens. Support keyboard navigation, Escape, outside dismissal,
  focus return and visible focus. Keep controls usable with long lists,
  narrow screens, large touch buttons, dark mode and reduced motion.
- Place the title and close control in a direct .sheet-head child of .sheet.
  mountSheet keeps this header sticky and measures its visible height.
  Use .sheet-section-head inside each section so it sticks below the title
  or at the scroll edge when the title is hidden.
  Keep both layers opaque. Verify both the popover and drawer
  while scrolled, including the transition between adjacent sections.
- Reuse design tokens, typography, spacing, icons and interaction states.
  Add interface strings to both [English](locales/en.json) and
  [Simplified Chinese](locales/zh-CN.json). Keep labels and accessible names
  consistent. Use the existing shared feedback path for errors and success.

## Agent list and filters

- Display peers directly. Use the task's overall goal as the title, keep
  explicit user edits and place step-level progress in details. On assignment,
  derive a primary group and additional tags from the work. Preserve manual
  grouping. Show each Agent once, including when pinned or matching many tags.
- Add new Agents filter dimensions to the existing Filters menu in the
  view header. Put group actions such as Expand all and Collapse all under
  View options. Keep a single toolbar and a single active-filter indicator.
- Use filterSection for grouped filters and view menus.
- For tag filters, use mountStateFilters. Start unfiltered. Toggle choices
  independently without closing the menu. Show checked states and counts.
  Match any selected tag, intersect with the other active filters, and offer
  Invert and Reset. Clearing the last choice or resetting shows all tags,
  including untagged Agents. Preserve unrelated filters and saved group folds.
- Keep groups and pins collapsible. Allow independent scrolling through all
  pins. Reserve about two thirds of normal list height for ordinary Agents
  by default. The shared pin divider allows manual resizing while leaving
  room for ordinary rows. Keep tmux and Web pin order aligned at any count.
- Preserve drafts, attachments, pending sends, focus, selection, scroll and
  expansion across refreshes, reconnections and navigation. Key state by stable
  identities. Guard against stale responses and replacement panes. Keep stored
  history and protocol identifiers intact when updating user-facing labels.

## Verify the user journey

- Add regression tests alongside the affected flow. For sidebar interactions
  use [workspace-navigation.test.mjs](test/workspace-navigation.test.mjs).
  Exercise desktop pointer and keyboard input and a narrow touch viewport.
  Cover empty results, long content, overlapping tags, reset, stale data,
  refresh and error recovery as applicable. Check for duplicate rows,
  horizontal overflow and clipped or unreachable controls.
- Run the relevant gateway and browser tests and the repository gates for the
  delivery stage. Verify the authorized running build in an isolated browser
  context. Record results, screenshots for visual changes, failures and skips.
  Keep existing user tabs and data intact. Close test-owned tabs and services.

## Interaction motion

- Use the shared mountSheet presentation for dropdowns. Keep motion under
  the resolved data-motion setting, including system and user overrides.
- Animate explicit actions only. Prefer short opacity and transform changes.
  Keep sidebar transitions scoped to visible rows and preserve immediate
  touch input. Test opening, dismissal and reduced motion.

## Workspace updates

- Route reversible sidebar edits through changeWorkspace and WorkspaceChanges.
  Project pending edits over the latest catalog before sending the request.
  Keep ordering, confirmation and rollback in the data layer. Avoid local
  pending lists or separate refresh loops in individual controls.
- Test the visible result while the write is held, after a stale refresh,
  after a rejected write and after reloading the saved order.

## Read and refresh policies

- Reuse the node's Queries instance from queries.mjs. For a new board read
  use `queries.projection(board, [operation, args], load, ['tasks', 'topics'])`
  with all dependencies registered in state-db.mjs. The default dependency
  list covers the entire board. Include all filters and schema options.
  Load immutable results. Apply access policy on each request.
- Use LiveQueries for refreshable node catalogs. Recheck grants and machine
  identity after awaits. Read security state through Store directly.
- Register browser refreshes in public/refresh.js. Use the shared visibility
  and event scheduler and bounded ViewCache. Do not add timers or TTL maps
  to data consumers. Transport heartbeats, timeout guards, interaction state
  and durable operation journals have separate lifetimes.
- Run test/queries.test.mjs and test/security-db.test.mjs with the related
  feature tests. Check aggregate timings via the admin-only /api/query-metrics.
