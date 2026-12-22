# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.10.0] - 2026-12-22

### Added

- `advanced_search` filters the current checkout's local index by source, date and record kind with session-bound pagination.
- `scoped_recall` previews an Iolaus Home selection and asks before searching Home and up to two selected repositories. Results are project-level leads, not proof of branch visibility.
- `transcript_evidence` shows a confirmed, bounded excerpt locally on macOS when explicitly enabled. The model receives status only.
- `handoff_save` confirms one completed Flow decision and its possible indexing cost before saving. Durable receipts help reconcile repeat calls and uncertain outcomes.

The new tools target the local claude-mem 17.17.0 contract. The official three-step search and existing manual saves remain available. No Worker patch is required.

## [0.9.0] - 2026-12-21

### Added

- Optional session policy for managed automatic capture and context injection. Same-process
  resolvers can narrow a session to startup context only or no automatic memory. Explicit
  tools are unchanged. The sidebar reports when standalone capture is outside this policy.

## [0.8.3] - 2026-12-19

### Added

- Native Memory panel for OpenCode Desktop 2.6.4 (contract 1.22), with Chinese and English
  labels, compact view, project counts, optional 30-day activity, paged observations and
  summaries, loaded-record filters, details and explicit draft insertion or copy.
- Read-only `page` and `detail` plugin RPCs. Both validate session location and project or
  merged-project membership independently of global count fallback. No new capture hooks.

## [0.8.2] - 2026-12-16

### Changed

- OpenCode 2: **Dashboard** now sits opposite **Memory** and its status in the header.
  The button becomes a grid icon when folded or short on space and stays available offline.
  It opens `http://localhost:37777/` in the default browser, as does **Ctrl+P → Memory →
  Show dashboard**. This replaces **Focus Memory** and removes the sidebar footer and
  keyboard focus mode. Click a row to inspect its details.

## [0.8.1] - 2026-12-16

### Fixed

- Memory badges, counts, icons and keycaps use antialiased artwork instead of hand-drawn lettering. No system fonts are required for graphics.
- Observation badges repaint an extra column on the right so a one-cell shift or a shorter label does not leave a stray rounded edge.

## [0.8.0] - 2026-12-15

### Added

- In OpenCode 2, choose **Focus Memory** in the command palette or click the sidebar footer to navigate with the arrow keys. Enter opens details and Esc returns to the previous view without changing your draft.
- **All projects** opens a read-only snapshot of the Worker's global counts.
- Compatible Kitty and Sixel terminals render icons, badges and keycaps as graphics. Other terminals, tmux and OpenCode 1 use text.

### Changed

- The Memory sidebar groups recent sessions and observations, aligns ages and IDs on the right, and shows Worker status in the header. Global counts are explicitly labeled when project counts are unavailable.

## [0.7.4] - 2026-12-05

### Fixed

- Both V1 and V2 Memory sidebars now resolve project names using the same rules as the claude-mem Worker (`CLAUDE_MEM_PROJECT_ENVIRONMENTS`, optional `CLAUDE_MEM_PROJECT_NAME_SOURCE=git-remote`, git/marker roots, and worktree/submodule names) instead of taking only the last path segment.

## [0.7.3] - 2026-11-22

### Changed

- Memory details render as Markdown using OpenTUI's `<markdown>` element and the host theme's `markdown` / `syntax` styles (`###` headings, `-` lists, inline code for `files_modified`, fenced code highlighting, horizontal rule, and `conceal`).

## [0.7.2] - 2026-11-16

### Fixed

- Memory details open on left-button release, in a wide, centered dialog. Long entries wrap and scroll without moving the sidebar; Esc closes the dialog.

## [0.7.1] - 2026-11-15

### Added

- **Server part (`./server`, OpenCode 2).** Add the package to `opencode.json` and it
  downloads the official claude-mem OpenCode plugin at the running Worker's version,
  verifies it against the registry's sha512 and loads it. Nothing is copied by hand, and a
  Worker upgrade is followed on the next OpenCode start. See README "Setup".
- Memory tools served from the Worker's HTTP API, in the `claude_mem` namespace:
  `save_memory`, `work_state_write`, `work_state_read`, `dumb_search`, `get_tool_uses`,
  `build_corpus`, `list_corpora`, `prime_corpus`, `query_corpus`, `rebuild_corpus`,
  `reprime_corpus`. No MCP server is required.
- Starts the Worker through claude-mem's launcher when nothing answers on its port. A
  Worker that answers is never restarted or replaced.
- `options.mcp: true` registers claude-mem's MCP server at runtime instead of the tools.
- Sidebar shows `(capture off)` and the reason when nothing is capturing.

### Changed

- The package is no longer sidebar only. A standalone `plugins/claude-mem.js` that OpenCode
  has loaded still wins: this package does not load a second copy of the official plugin.
  A file OpenCode has not loaded is reported in the sidebar instead of being trusted.

### Fixed

- The sidebar finds the Worker the way claude-mem does: `settings.json` in
  `CLAUDE_MEM_DATA_DIR`, claude-mem's default port when none is configured (37700 plus the
  user id's last two digits, not always 37777), and an IPv6 host. It also sends
  `CLAUDE_MEM_LOCAL_API_TOKEN` to a local Worker that requires it, instead of showing
  `(offline)`.


## [0.7.0] - 2026-11-13

### Changed

- **Sidebar only.** Memory capture, context injection, search and MCP move to the official
  claude-mem OpenCode plugin. The package now exports only `./tui` (and the `./cli` alias);
  `.`, `./server` and `./v2` are removed so it cannot load beside the official `claude-mem`
  server plugin and capture twice. See README "Migrating from v0.6.x".
- Build against `@opencode/plugin` / `@opencode/theme` 2.2.7 and `@opentui/solid` 0.8.1,
  replacing the pinned `@opencode-ai/plugin-v2` beta-19151 alias.
- `WorkerClient` is read-only: stats, processing status, recent summaries and observations.

### Added

- Per-project counts: the collapsed summary and the first expanded row count the current
  project, read from the Worker's database in read-only mode with the Worker's own project
  filter; a muted `all N obs` row keeps the global total. Falls back to global totals, marked
  `all ·`, when the database is remote or unreadable.
- Expanded header names the project; each recent row shows its age (`12m ago`) and
  observation id.
- Click a recent session or observation to open its full summary or observation in a dialog.

### Removed

- V1/V2 server adapters, `mem-search` / `mem-timeline` / `mem-get-observations` / `mem-save`,
  read-file history enrichment, opt-in semantic injection, Worker auto-start, and the
  `tui.json` / `cli.json` self-heal.

### Fixed

- Long titles, especially wide CJK text, were cut at 40 characters without an ellipsis and
  could overflow; the renderer now truncates by display width with `...`.
- Titles no longer repeat the project name.
- Real-PTY sidebar check on OpenCode 2.2.7: make node-pty's `spawn-helper` executable after
  install, and hover before clicking because the host hit-tests from the pointer.

## [0.6.2] - 2026-09-27

### Fixed

- Render the Memory sidebar title in bold in both collapsed and expanded states.
- Verify the rendered title's bold attribute across sidebar state changes.

## [0.6.0] - 2026-09-07

### Added

- Native `mem-save` in both runtimes, with privacy filtering, bounded input and
  explicit success/failure acknowledgement.
- Supplementary read-file history with Windows path normalization, per-session
  deduplication, revision tracking, bounded lookups and fail-open behavior.
- Opt-in semantic injection configured through V1/V2 plugin options or upstream
  environment/settings switches. Explicit options take precedence; default is off.

### Fixed

- Emit explicit `.js` adapter imports in the TUI bridge so the host's runtime
  prescan preserves its renderer singleton, fixing `No renderer found` in the
  actual OpenCode 2 sidebar. Add packed-host PTY render and mouse-interaction QA.
- Register each real user message ID instead of only the first prompt in a session.
  Preserve failed prompts for retry and respect V2 queued-versus-delivered messages.
- Refresh session-isolated base memory at compaction and reject stale in-flight reads.
- Flush V1 assistant observations before advancing to a new user turn, without
  dropping buffers on duplicate callbacks.
- Harden protected-tag filtering and suppress automatic capture for private/internal turns.

## [0.5.0] - 2026-09-06

### Fixed

- Repair the existing OpenCode 2 adapter against SDK `0.0.0-beta-19151`: use
  the current CLI slot claim shape, keep the sidebar reactive, and dispose event
  subscriptions and refresh work safely.
- Resolve resumed V2 session locations, isolate server-wide events, share concurrent
  initialization, and skip both hyphenated and normalized memory tool names.
- Recognize object-form CLI registrations without duplicates and leave malformed
  configuration untouched.
- Stop calling the removed Worker `/api/sessions/complete` endpoint. Session
  deletion still flushes observations and releases local state; the Worker
  completes processing itself.
- Recheck Worker health after the once-only startup attempt and retry failed
  context fetches, allowing recovery without restarting OpenCode.
- Check write responses and only report accepted summary requests as queued.

### Added

- Unified bare package configuration for OpenCode V1 and V2, including the sidebar
  without a `/cli` suffix. Thin static server/TUI bridges preserve the separate
  adapters and existing `/server`, `/tui`, `/v2`, and `/cli` consumers.
- Bare-name CLI self-healing recognizes existing legacy sidebar aliases and options
  without appending duplicates. Beta-19151 still uses `cli.json` and may need a restart.
- Packed-package QA against both installed server runtimes via an isolated local
  registry, plus a whole-host V2 sidebar loading probe and bridge rendering coverage.
- Forward OpenCode tool call IDs as `tool_use_id` and the observed assistant
  model as `observedModel` in summary requests.
- Isolated HTTP regression scenarios for lifecycle, attribution, and recovery.
- Native OpenTUI rendering scenarios and an isolated real `opencode2` runtime QA
  driver with a local model and Worker fixture.

## [0.4.3] - 2026-07-23

### Added

- Expanded the native `mem-search` tool to expose Claude-Mem's complete worker
  search filters: `project`, `platformSource`, `type`, `obs_type`, `dateStart`,
  `dateEnd`, `offset`, and `orderBy`.
- Added coverage for full parameter forwarding and date-only searches.

### Fixed

- Encode a missing search query as `query=` so date-only and filter-only searches
  work with Claude-Mem worker `13.11.0`.

### Documentation

- Documented the expanded `mem-search` contract and worker query parameters.

## [0.3.0] - 2026-05-07

### Added

- Added auto-start: when the plugin is loaded and the Claude-Mem worker is not
  already healthy, it spawns `bunx claude-mem start` once per OpenCode process
  and polls `/api/health` for ~8 seconds for the worker to come up. Skips when
  `bun` is not on PATH or the worker is already running. Fully fail-safe: any
  spawn / health failure leaves OpenCode running normally.
- Added `event` handler for `message.updated` so assistant message text is
  captured as `assistant_message` observations, mirroring the official
  `claude-mem` OpenCode plugin (`npx claude-mem install --ide opencode`).
  Streaming chunks are debounced (250ms) into a single observation per turn to
  avoid flooding the worker.
- Added `event` handler for `file.edited` so file edits are forwarded as
  `file_edit` observations.
- Added `event` handler for `session.compacted` to trigger summarization with
  the most recent user/assistant message pair.
- Added `event` handler for `session.deleted` so the worker is told to
  `completeSession` when OpenCode removes a session. This prevents `sdk_sessions`
  rows from staying in `'active'` and accumulating stale `pending_messages`
  rows ("queueDepth stuck at 244" symptom).

### Changed

- `session.idle` and `session.deleted` now flush any pending debounced
  assistant-message buffer before summarizing/completing.
- `extractTextFromParts` now skips `synthetic` and `ignored` parts so injected
  context lines and tool placeholders are not stored as assistant text.
- Worker offline toast now mentions `bunx claude-mem start` so users have a
  one-line recovery path when auto-start is unavailable.

## [0.2.5]

### Added

- Added `experimental.session.compacting` support so Claude-Mem context is
  preserved when OpenCode compacts long sessions.
- Added observation hardening in the plugin layer with a broader low-value tool
  skip list for meta and Claude-Mem search tools.
- Added stripping of `<claude-mem-context>` and `<private>` tags before storing
  observation input and output.
- Added UTF-8 byte-based truncation for oversized observation payloads to reduce
  token waste and avoid sending unbounded tool output to the worker.

### Changed

- Reworked `README.md` into a more product-style guide with clearer quick start,
  architecture, usage, differences, and troubleshooting sections.
- Clarified project scope in documentation: this plugin is a thin OpenCode
  adapter for an existing Claude-Mem installation and does not manage worker
  setup, slash commands, or skill installation.
