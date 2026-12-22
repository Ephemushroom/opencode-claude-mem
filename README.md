# opencode-claude-mem

The **Memory sidebar and Desktop panel** for [OpenCode](https://opencode.ai), backed by
[Claude-Mem](https://github.com/thedotmack/claude-mem).

```text
▶ Memory 549 obs  ● Online          ▦

▼ Memory  ↻ Queue 2     ▦ Dashboard ↗
@ opencode-claude-mem
Obs 549     Summaries 51   Sessions 13
RECENT SESSIONS ──────────────────────
▢ 发布前核查与侧边栏项目统计       12m
LATEST ───────────────────────────────
✓ 修复动态坐标重算                  3m
  Change                        #55670
──────────────────────────────────────
≡ All projects  54.0k obs            ›
```

One package brings claude-mem to OpenCode 2, installed and updated like any other plugin:

- **Capture and context injection** run the **official claude-mem OpenCode plugin**. This
  package downloads it at the running Worker's version (from the `claude-mem` npm release,
  checked against the registry's sha512) and loads it, so capture always matches the
  Worker's API and no file has to be copied by hand.
- **Memory tools** beyond the official plugin's search: `save_memory`, `work_state_write`,
  `work_state_read`, `dumb_search`, `get_tool_uses` and the six corpus tools, served straight
  from the Worker's HTTP API. No MCP server is needed.
- **The Worker is started** when nothing answers on its port.
- **[Session memory policy](#session-memory-policy-optional)** (0.9.0+) lets a cooperating
  plugin keep automatic subagent activity out of long-term memory without changing explicit tools.
- **The [Desktop panel](#desktop-memory-panel)** and the terminal sidebar run independently.

### Terminal sidebar

- Counts are for the current project, matching the Worker's own
  project filter: case-insensitive, merged projects included. They are read from the Worker's
  database in read-only mode, because its HTTP API reports only global totals. When the
  database is not on this machine or cannot be read, the sidebar shows global totals and
  labels them `all` when folded and `ALL PROJECTS` when expanded. A dash means unknown,
  not zero. The three most recent sessions and three latest observations stay project-filtered.
- Titles are truncated by display width with an ellipsis, so wide CJK text fits; the
  project's own name is dropped from titles, since every row belongs to it.
- Click **Memory** or its status to fold or expand the sidebar. In OpenCode 2, click an
  item for Markdown details, or **All projects** for exact Worker totals (a read-only
  snapshot, not a project switcher). Observations show the `get_observations([id])` lookup.
- In OpenCode 2, click **▦ Dashboard ↗** at the right of the Memory header to open
  `http://localhost:37777/` in your default browser without toggling Memory or taking
  keyboard focus. Look for just **▦** when folded or when the full button won't fit.
  The button works even when the Worker is offline. The address is fixed, independent of
  Worker settings. **Ctrl+P → Memory → Show dashboard** also works with the sidebar
  hidden and has no default shortcut. **Esc** closes item details.
- The status badge shows `Online`, `Queue N`, `Offline` or `Capture off`. Kitty graphics
  and Sixel with known cell dimensions get antialiased icons, badges and button artwork.
  No font installation or download is needed. Titles stay in your terminal font. Other terminals,
  tmux, image failures and OpenCode 1 use text. OpenCode 1 supports mouse folding only.
- Text icons follow the injected context legend: ◆ feature · ● bugfix · ⚖ decision ·
  ○ discovery · ↻ refactor · ✓ change · ⚠/⚷ security.
- Recent rows are fetched only while expanded; collapsed, it polls stats every 5s.
- Read-only and fail-open: an offline Worker shows the offline state, never blocks the TUI.

Sidebar verified on macOS with OpenCode **2.6.4** (built against `@opencode/plugin` 2.6.4,
`@opentui/solid` 0.9.18). The Windows paths follow claude-mem's own launcher location but
have not been run on Windows yet.

### Desktop Memory panel

Targets [OpenCode Desktop 2.6.4, GUI contract 1.22](https://opencode.ai/docs/build/plugins/gui).
Use the same plugin package in the server's `opencode.json` (Setup steps 1–2). In **Settings →
Extensions → Plugins**, enable **Memory** (`opencode-claude-mem`). It requests only `server-rpc`.
From a session, choose **Memory** in the panel launcher or **Memory: Toggle project memories**
in the command palette. No TUI registration, browser or separate capture plugin is required.

- **中文**：从会话面板的 **+ → Memory** 或命令 **Memory：切换项目记忆** 打开。可切换最近记忆和会话摘要，
  按标题、文件名、ID 和类型筛选已加载记录。点开记录后，**引用到草稿** 只在当前会话的光标处插入带来源的
  可编辑文字，不会发送。输入法组字、存在选区或没有可用输入框时，请用 **复制引用**。
- The panel starts in the side region. Compact mode shows three recent records without the
  metrics; choose **Browse memories** to expand. Layout uses panel width and height, not
  window width. Desktop owns tab placement; Memory neither rearranges other panels nor
  requires a second plugin. Simultaneous or stacked panels depend on the host.
- Worker connectivity, queue and capture are independent. Capture enabled means this
  checkout has a registered capture integration, not that a specific record was saved.
  A dash is unknown. **All-project totals** only changes the scope of counts. The 30-day
  chart and today's count combine observations and summaries by server-local calendar day,
  only when a full read-only project aggregate is available. They are never estimated from pages.
- Filter **loaded records only** by title, ID, available filenames or observation type. The
  index includes up to 512 characters per title and 32 paths per record. **Load more** fetches
  another page (20 rows, maximum offset 10,000). Refresh returns to the newest page. While
  visible the unfiltered first page refreshes every 15 seconds; filtering, pagination and
  reading a detail pause automatic refresh. A disconnect marks old data and pauses insertion.
- Select a record to read plain text and its available sources. Long details are marked
  truncated (4,096 title and 64,000 body characters). **Insert in draft** inserts a quotation
  with its source kind and ID at the current caret, never submits, executes, or writes memory.
  If the composer cannot safely accept text, use **Copy reference**. Check quoted material
  before sending it. A session, server or directory change invalidates the previous target.

The server exposes `opencode-claude-mem.page({ sessionId, kind, offset })` and
`opencode-claude-mem.detail({ sessionId, kind, id })`, where `kind` is `observation` or
`summary`. These are plugin RPC methods, not model tools. The server checks session location
before and after reads, resolves the project from its own location and checks every list and
detail row against `project` or `merged_into_project` (SQLite `NOCASE`). Unverifiable rows are
omitted; a guessed ID is never sufficient. The GUI has no Worker credentials or database access.

For local development point the **server** plugin at the built package directory (`file:///…/opencode-claude-mem`),
not `dist/server.js` or `dist/` alone. The `./gui-experimental` export resolves to
`gui/plugin.toml`; both `dist/` and `gui/` must be present. For npm installs, update to
0.8.3 or later for the Desktop panel. Avoid registering both local and npm copies.

## Setup (OpenCode 2)

1. **Install claude-mem** once per machine. This installs the Worker and its launcher:

   ```bash
   npx claude-mem install
   ```

2. **Add the plugin.** This installs the package and lists it in
   `~/.config/opencode/opencode.json`:

   ```bash
   opencode plugin add @ephemushroom/opencode-claude-mem
   ```

3. **For the terminal sidebar**, add the package to `~/.config/opencode/cli.json`:

   ```json
   { "plugins": ["@ephemushroom/opencode-claude-mem"] }
   ```

Run `/reload` in OpenCode. The first start downloads the official files (about 10 MB) in the
background; the memory tools work at once, and capture begins when the download finishes.

### Updating

```bash
opencode plugin update @ephemushroom/opencode-claude-mem
```

The bare package name above is updated manually. Use `@ephemushroom/opencode-claude-mem@latest`
instead if you want [automatic package updates](https://opencode.ai/docs/plugins#manage).
The Worker updates separately. After a Worker upgrade, the next plugin setup fetches the
matching official capture files; do not install a second copy.

### Options

```json
{
  "plugins": [{ "package": "@ephemushroom/opencode-claude-mem", "options": { "mcp": true } }]
}
```

- `mcp: true` registers claude-mem's own MCP server (every tool it has, including the
  `smart_*` code-outline tools) in a separate process, instead of this package's tools.
  A `claude-mem` entry you wrote under `mcp.servers` is left as it is.

claude-mem's settings apply as usual (its `settings.json`, in `~/.claude-mem` or
`CLAUDE_MEM_DATA_DIR`, or the environment):

- `CLAUDE_MEM_WORKER_HOST` / `CLAUDE_MEM_WORKER_PORT` select the Worker. Without a port,
  claude-mem's own default applies (37700 plus the last two digits of the user id).
- `CLAUDE_MEM_LOCAL_API_TOKEN` is sent to a Worker on this machine that requires it. This
  package's own requests refuse redirects; the official plugin's capture requests are
  claude-mem's code and follow them (as of 15.18.3).
- `CLAUDE_MEM_WORKER_AUTOSTART=false` keeps this package from starting the Worker.
- `CLAUDE_MEM_WORK_STATE_ENABLED=false` removes the two work-state tools.
- `CLAUDE_MEM_WORKER_URL` is not supported: the official OpenCode plugin addresses the
  Worker by host and port only, so the sidebar reports it and nothing is captured.

### Session memory policy (optional)

With no policy producer installed, automatic memory works as before. A trusted server plugin
such as Iolaus can narrow what the official plugin does for an individual OpenCode session.
Enable or disable the policy in the producer; there is no second switch here.

**With [Iolaus](https://github.com/Ephemushroom/opencode-iolaus#session-memory-policy):**
load both server plugins in the same OpenCode process, in either order. On an Iolaus build
with policy support, `memoryPolicy` defaults to `true`. Main sessions keep normal memory,
Oracle children get startup context only, and Quick children and reviewers get no automatic
memory. Set `"memoryPolicy": false` in `$IOLAUS_HOME/iolaus.json` (normally
`~/.iolaus/iolaus.json`) and run `/reload` to opt out. No Worker setting is required.

| Mode | Automatic memory |
|---|---|
| `inherit` | Leave the official plugin's behavior and settings in force. |
| `read-only` | Allow upstream startup context. Skip prompt recording and semantic priming, tool capture and summaries. |
| `isolated` | Skip automatic context as well as recording and summaries. |

These modes cannot enable anything upstream disabled. **They are not permissions.** Explicit
searches, saves, work-state and MCP tools, Desktop reads, and OpenCode's own history and
permissions are unchanged. A tool call can still write memory in `isolated` mode.

The same-process contract is `globalThis[Symbol.for('opencode.session-memory-policy.v1')]`,
a `Set` of resolver functions. A producer adds its function at setup and removes just that
function at cleanup. For each relevant hook or event this package checks the live registry,
gets a fresh `Session.Info` via `ctx.session.get`, checks the session ID and checkout, and
passes that object as the **only** argument to each resolver. Return a mode or `undefined`
(not mine), synchronously or by promise. The strictest answer wins, regardless of order.
No decision is cached. Only install trusted producers: they see the full session. Producers
must check ownership, execution identity and role themselves, including the real nonempty
`parentID` for native children. `metadata.memory_policy = { version: 1, mode }` is a hint,
not authority. This package reads no scheduler database.

With an active resolver, missing or mismatched session data, an invalid answer, a failed
lookup, a registry change during lookup, or a 250 ms timeout skips that automatic action.
The next action is checked afresh. Deletion and the pre-compaction hook still reach upstream
to clear cached context. Filtering covers the managed V2 plugin's prompt, context and tool hooks and its text,
tool-call, execution-completion and compaction-completion events. It cannot undo earlier
requests, affect other processes, or govern an independent capture plugin. If the sidebar
says **standalone capture · session memory policy unavailable**, OpenCode loaded the official
plugin directly. Remove the standalone registration to let this package manage it; this
package will not load a second copy. Recheck the hook surface when upgrading claude-mem.

### Tools

OpenCode lists them as the `claude_mem` namespace (`tools.claude_mem.save_memory(...)` in
Code Mode, `claude_mem_save_memory` as a direct tool call). The official plugin adds
`claude_mem_search`, `claude_mem_timeline` and `claude_mem_get_observations`.

| Tool | Purpose |
|---|---|
| `save_memory` | Save a durable note |
| `work_state_write` / `work_state_read` | Per-project to-do lists and working state, shown at session start |
| `dumb_search` | One-call lookup by title overlap |
| `advanced_search` | Read-only local index for the verified current checkout, without Iolaus |
| `transcript_evidence` | Confirm one selected observation and inspect its original turn locally (opt-in macOS only) |
| `scoped_recall` | Preview or confirm a project-level search of this turn’s Iolaus Home selection |
| `handoff_save` | Ask for one confirmed Flow decision to be saved to one selected project |
| `get_tool_uses` | Raw tool input/output for selected ids |
| `build_corpus`, `list_corpora`, `prime_corpus`, `query_corpus`, `rebuild_corpus`, `reprime_corpus` | Knowledge corpora |

**New in 0.10.0:** the four project memory tools target a local claude-mem 17.17.0 Worker.
`advanced_search` and `transcript_evidence` work without Iolaus. For `scoped_recall` and
`handoff_save`, use an [Iolaus build with Home selection and Flow handoff](https://github.com/Ephemushroom/opencode-iolaus/pull/99).
No automatic cross-project search or handoff save is enabled by installing the update.

For an explicit project-level lookup in Code Mode:

```js
const filters = { query: 'migration', platform: 'opencode', kind: 'observation',
  start: '2026-01-01', end: '2026-01-31', limit: 5 }
return await tools.claude_mem.advanced_search(filters)
```

Dates are inclusive UTC calendar days. Repeat the same filters with `cursor` from the
previous page within 60 seconds. Cursors are single-use and session-bound. Restart without
the cursor if the checkout or matching index changes. Results sort by time then numeric ID,
both descending (default 5, maximum 10 per page, 100 total; narrow filters if `truncated`).
Use `(project, platform, kind, id)` together. Branch and merge status are **unverified**.

The literal query (1–256 characters, ASCII case-insensitive) matches an `observation`
title by default, a `summary` request, `prompt` text, `event` archive slot (e.g. `turn`),
or `tool` name. Only short labels or titles appear, never prompt text, archive payloads
or tool I/O. `platform` defaults to `opencode`; `claude` also requires checkout proof.
Do not pass a directory or project. For other repositories use `scoped_recall` below.

This tool checks local Worker health and reads the verified 17.17.0 SQLite schema
read-only. It does not call semantic search, expand transcripts or write memory. Normal
host permissions and official session capture still apply. MCP mode skips this namespace.

**Checking original wording.** For a trusted local macOS server with a desktop, opt in
by setting `OPENCODE_MEM_LOCAL_TRANSCRIPT=1` in the server environment. Only when the user
asks to verify the wording, pass `{hit: selectedRow.hit}` to `tools.claude_mem.transcript_evidence`.
Use a fresh OpenCode observation from `advanced_search`, not an ID or page cursor. The handle
is single-use, tied to the calling session and checkout, and expires after 60 seconds.
Check the project, observation, time and turn in the native confirmation dialog before
approving. **Project only; historical branch unverified.** Strict branch requests are unsupported.

Only a complete local 17.17.0 archive turn with one matching observation and exactly a user
question and final answer is displayed. Each excerpt is limited to 480 UTF-16 units; suspected
secrets and markup cut off the remaining text. Review privately: filtering cannot identify
every secret. History is untrusted, never current authorization. The tool and outer `execute`
receive status only, not excerpts. No fallback to transcript segments, save or re-observation.
Without local display, confirmation, archive access or proof of origin, the tool refuses.
Other versions, remote Workers, disabled archives or ambiguous checkouts may be unavailable;
missing session paths are excluded and ambiguous rows omitted. An empty page is not proof
of no history. There is no wider fallback. The official three-step tools remain separate.

In a primary session with Iolaus Home and memory policy enabled, use
`homerepo.memory_scope({ select: true })` to choose up to two local references in addition
to Home. `claude_mem.scoped_recall({})` previews the mapping without querying the Worker.
`claude_mem.scoped_recall({ mode: 'project', query: 'why this design?' })` asks for
one-time confirmation of the query and scope: Worker search may use a paid remote service.
Only verified local OpenCode observations are eligible. The three leads at most are not
branch or merge evidence; `mode: 'branch'` is refused. A partial response or missing
checkout provenance does not imply empty history. Without the selection or policy provider,
use the existing single-project tools. No automatic cross-project context is added.

### Save a Flow decision

In the owning primary session, preview a completed Flow with `flow.handoff({run_id,
generation})`. Edit there first (a decision is required). In the same turn, pass only its
identity and **one** target, normally `Home` for shared decisions:

```js
const { runID, generation, decisionID, revision } = candidate
return await tools.claude_mem.handoff_save({ runID, generation, decisionID, revision, target: 'Home' })
```

Other targets must be aliases explicitly selected with `homerepo.memory_scope` this turn.
Requires the native tools (not MCP), Iolaus v1 handoff, selection and policy providers,
and a local 17.17.0 Worker with checkout evidence for the project. The host form shows
the final text, sources, checkout and up to three possible duplicate IDs (local observation
titles containing the first word, up to 12 characters; not exhaustive). Check both the
single save and possible paid remote indexing to proceed. Cancel to edit or change targets,
then preview again. No Flow status is changed. Ordinary `save_memory` notes are separate;
never use them to retry a handoff.

The key covers run, generation, decision, project and OpenCode platform, not edits. A new
decision or generation can pass `supersedes: 123` to reference a previous verified handoff
in the same checkout without overwriting it. Keep `claude-mem.db.handoffs` beside the local
database: it stores only digests and observation IDs. A reservation survives a crash even
before dispatch. After an unknown outcome, re-preview the same decision and call with the
same identity to reconcile against local rows. If unresolved, inspect manually; do not
delete the receipt or resend. Only `saved #…` or `existing #…` identifies a verified row.

### Share memory across Claude Code and OpenCode

The official plugin injects only OpenCode-recorded memory by default. To see every source,
add this to `~/.claude-mem/settings.json` (it also applies to Claude Code's session start):

```json
{ "CLAUDE_MEM_SESSION_START_INCLUDE_ALL_SOURCES": "true" }
```

### Verify

```bash
opencode plugin list   # opencode-claude-mem  0.10.0  @ephemushroom/opencode-claude-mem
```

Open a session: the sidebar shows `▶ Memory` with an `Online` badge, and new observations carry
canonical tool names (`Read`, `Edit`, `Bash`) with `files_modified` filled in.

### Where files go

`~/.cache/opencode-claude-mem/` (or `$XDG_CACHE_HOME/opencode-claude-mem/`): the official
files under `official/<version>/` (about 1.5 MB per claude-mem version; earlier versions are
kept, because another OpenCode process may still run from them) and `status/`, which carries
the server part's state to the sidebar. Deleting the directory while OpenCode is closed is
safe.

## Migrating

**From v0.7.0's manual setup.** Remove what the manual steps installed, then follow Setup:

- delete `~/.config/opencode/plugins/claude-mem.js`. While that file exists it keeps
  capturing, this package does not load a second copy, and that file is not kept up to date;
- delete the `claude-mem` entry under `mcp.servers` in `opencode.json`, unless you want
  the MCP server; in that case use `options.mcp` instead.

**From v0.6.x.** Its own capture adapter is gone; capture is the official plugin's.
`mem-search` / `mem-timeline` / `mem-get-observations` are now `claude_mem_search` /
`claude_mem_timeline` / `claude_mem_get_observations`, and `mem-save` is `save_memory`.
Read-file history and opt-in semantic injection are not available.

**OpenCode 1.** The server part needs OpenCode 2. On OpenCode 1 use
`npx claude-mem install --ide opencode`; the sidebar still loads from `tui.json`.

## Troubleshooting

- **`Offline`**: the Worker is not running and could not be started. Run
  `npx claude-mem start`; if that command is missing, `npx claude-mem install`.
- **`Capture off`**: nothing records this OpenCode's sessions. Expand the sidebar: the
  first row says why (claude-mem not installed, the Worker did not start, the download
  failed, or a `plugins/claude-mem.js` file that OpenCode has not loaded) and what to do.
  The package looks again every minute.
- **Sidebar missing**: check `~/.config/opencode/cli.json` lists the package; the sidebar
  needs OpenCode's `@opentui/solid` runtime and is skipped silently without it.
- **Duplicate observations**: two capture integrations are active. Remove
  `~/.config/opencode/plugins/claude-mem.js` or this package, and disable any Claude Code
  compatibility bridge for claude-mem. In Code Mode one call is recorded as `execute` plus
  the tool it ran; that is one call, not a duplicate.
- **Behind a registry mirror**: the download uses `CLAUDE_MEM_NPM_REGISTRY`, then
  `npm_config_registry`, then `https://registry.npmjs.org`. The mirror must be HTTPS (or on
  this machine): it names both the tarball and its checksum, so it is trusted like the
  registry itself.

## Development

```bash
bun install
bun run build          # server part + sidebar adapters + TUI bridge + declarations
bun test               # build first: export tests import dist artifacts
bun run typecheck && bun run lint && bun run fmt:check
bun src/test-fixtures/memory-runtime.ts        # isolated opencode serve: local package + GUI descriptor + RPC
bun src/test-fixtures/memory-runtime.ts packed # same check through packed npm artifact
bun src/test-fixtures/server-runtime.ts        # installed opencode: download, capture, tools
bun src/test-fixtures/server-runtime.ts mcp    # options.mcp registers the MCP server
bun src/test-fixtures/server-runtime.ts start  # no Worker: the launcher is run (macOS/Linux)
bun src/test-fixtures/server-runtime.ts standalone  # plugins/claude-mem.js present: one capture
MEM_FIXTURE_CLAUDE_MEM_VERSION=17.16.1 bun src/test-fixtures/server-runtime.ts policy
bun src/test-fixtures/server-runtime.ts recall
bun src/test-fixtures/tui-runtime.ts           # real PTY, mouse, palette, fake browser opener, dialogs
bun src/test-fixtures/tui-runtime.ts offline   # offline state renders and toggles
bun src/test-fixtures/tui-runtime.ts kitty     # simulated terminal replies; check PTY image output
bun --conditions=browser src/test-fixtures/cli-driver.ts render   # OpenTUI component driver
bun --conditions=browser src/test-fixtures/cli-driver.ts geometry # widths, hover, pixels and fallback
bun --conditions=browser src/test-fixtures/cli-driver.ts header # button bounds, wide counts and long status
bun --conditions=browser src/test-fixtures/cli-driver.ts placements # badge changes and one-cell shifts
```

The runtime checks pack the current build, serve it from a temporary local registry, and run
the installed `opencode` in an isolated home with a fake Worker and model. They never touch
your config or memory database. The server check downloads the real `claude-mem` release. Set `MEM_TUI_EVIDENCE_DIR` to keep the captured
collapsed, expanded, hover, held-button, detail-dialog and re-collapsed frames and the
fake opener's URL log.

`src/session-memory-policy.test.ts` exercises late registration, changing roles, multiple
resolvers, failures, checkout boundaries, event ordering and cleanup. The `policy` runtime
scenario uses an isolated synthetic producer and the real official plugin. It checks startup
injection, semantic priming, automatic writes and explicit tools in all three modes, then
switches a session from `inherit` to `read-only` after the first model request to check that
primed context isn't replayed and no tool observations or completion summary are sent.

`bun test` includes the actual GUI entry with mocked native services and the bundled server
with an isolated Worker and SQLite fixture. `memory-runtime.ts` creates two sessions without
sending prompts. Neither test replaces a native Desktop smoke test: check extension approval,
panel rendering, language, caret insertion, reconnect, reload and coexistence in an isolated profile.

The Bun build uses the checked-in `src/sidebar-masks.ts`. To regenerate it, see
[`scripts/sidebar-masks.py`](scripts/sidebar-masks.py) for the pinned fonts and command.

## License

MIT for the code and icons. The bundled Nunito and JetBrains Mono glyph masks are
distributed under the [SIL Open Font License 1.1](LICENSE.fonts).
