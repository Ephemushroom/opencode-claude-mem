# Native project contract (tickets 03, 05, 06, 08, 09)

Run from the repo on macOS with Bun and `/usr/bin/sandbox-exec`. The two arguments are
unmodified npm package directories. Reuse them for subsequent runs. The installation below
uses a populated npm cache; omit `--offline` only if registry downloads are permitted.

```sh
D=$(mktemp -d)
npm install --prefix "$D" --offline --ignore-scripts --no-audit --no-fund claude-mem@17.17.0
npm install --prefix "$D/legacy" --offline --ignore-scripts --no-audit --no-fund claude-mem@15.18.3
bun src/test-fixtures/worker-project-contract.ts "$D/node_modules/claude-mem" "$D/legacy/node_modules/claude-mem"
```

Each run starts fresh Workers with temporary HOME and SQLite, no inherited provider config,
and outbound access restricted to fixture loopback ports. The mock answers only synthetic
inference. Vector search is off. The test seeds rows directly for collisions and merges;
the separate single-checkout replay also exercises `createCheckoutScope` but not OpenCode
capture, model context or plugin permissions. `worker-client.ts` already reads
merged project counts; those counts cannot authorize a result. `worker-tools.ts` already
forwards manual save fields, not a handoff protocol.

## 17.17.0 observations

- **03 replay** (reported separately from the contract counts below): after the collision
  probe, seed the synthetic session behind #5 with the real temporary `alpha` directory.
  A loopback relay observes one `GET /api/search alpha`, Worker IDs `[1,5,6]`, displayed
  IDs `[5]`. The manual save #1 has `sdk_sessions.cwd = NULL` despite the request's `cwd`;
  #6 belongs to Charlie. Neither is sufficient evidence. This deliberately requires a
  local read-only database with session checkout evidence; a bare project label, missing
  database or older schema does not permit a wider fallback.
- Server RPC `scopePreview({sessionId})` returns a one-use token for up to 60 seconds;
  `scopeSearch({sessionId,token,query,mode:'project'})` requests up to three OpenCode
  observation titles, not bodies. `mode:'branch'` returns `branch-unverified` without
  searching. Neither RPC accepts a project or checkout from the caller. `memory-runtime.ts`
  tests these RPCs against isolated OpenCode; existing Desktop page/detail are unchanged.

- **03/05:** GET `/api/search` with `format=json&viewer=true`, `query`, `project`,
  `platformSource`, `type`, `orderBy=date_desc`, `includeTranscripts=false&deep=false`.
  `ALPHA` matches `alpha`. OpenCode observation IDs `[1,5,6]` page as `[1,5]`, `[6]`
  with `limit=2` and offsets 0/2. `dateStart=dateEnd=2024-01-03` selects #5; switching
  platform to `claude` selects #3. These are static, single-kind pages, not a snapshot.
  #5 shares A's key despite a distinct session. #6 has `project=charlie` and
  `merged_into_project=alpha`. Even a C prompt without a merge column appeared via
  alias expansion. The next merge hop did not appear in the observation page. Verify
  checkout-to-key uniqueness before querying and each row's original project, platform,
  kind, ID, date and session before projecting. Reject ambiguous keys and unselected
  origins. `branch=null` is unverified, not proof of the current branch.
- `observations`, `sessions` and `prompts` each returned ID 1. Keep kind in the key.
  JSON can include full `prompt_text` and `narrative`; never forward it wholesale.
  An archive-only keyword returned empty arrays and no transcript text or `transcriptEvents`
  in viewer or text mode. The two false flags do not redact ordinary matching rows.
- **06:** POST `/api/transcript/segment` with `observation_id`, `project`, `platformSource`.
  No linked turn gave `available:false`. Existing chunks remained readable even after
  disabling both archive and segments. The response lacks project, platform and session
  proof: **unavailable as standalone evidence**, not a fallback for a disabled archive.
  POST `/api/transcript/turn` with project, platformSource, sessionDbId, promptNumber and
  question. Initial `partial:true` became `false` after synthetic summarization. The user
  negation and reply were present with `sourceObservationIds:[8]`. Require a trusted
  mapping from the selected hit to this session and turn, verify the source ID and every
  event's project/platform/session/turn/role, and account for partial results. Never infer
  sessionDbId from an observation ID. Wrong project/platform gave 404 on both routes;
  missing turn or disabled archive gave 404. Incomplete turn input gave 400 versus 404
  on 15.18.3. Treat unsupported or unverifiable results as unavailable, not permission
  to widen the request.
- **08:** POST `/api/memory/save` accepted `cwd,text,title,project,metadata`; top-level
  `platformSource` gave 400. With `metadata.platformSource` and `metadata.sourceFingerprint`,
  changing text returned `success:true,duplicate:true` and the original ID, not an edit.
  SQLite retained the original narrative. Changing project or platform created distinct
  rows. Two concurrent Home requests to one Worker returned the same ID, one duplicate;
  four rows total across the four project/platform pairs. This is not a cross-process
  atomicity guarantee. Serialize confirmed writes and reconcile unknown outcomes.

**09 sample counts** (client business requests, excluding readiness): searches Home/A/B/C
1/12/1/0, saves 2/4/1/0 (one intentional 400), A init and summarize once each, segment
4×200 + 2×404, turn 2×200 + 5×404 + 1×400. Mock inference received 2 requests in this run;
background timing may vary. Legacy: two turn 404s, zero inference. Output contains counts,
not paths, prompts or payloads.
