# Changelog

All notable changes to the **Governed Second Brain** plugin are documented here. This is the
installable Claude Code plugin (a local stdio MCP server); the engines it bundles
(`ico` / `qmd` / govern kernel) carry their own changelogs in their repos. Format based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); this project aims at
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.4.0] - 2026-12-26

### Added

- `govern` names the rules behind each rejection and flag. The result lists every rejected or flagged
  candidate id with its rule types (`decisions`), and the message ends with a count per rule, such as
  "Rejected by secret_detection (1)". The rule's reason text is left out because it can quote the
  capture; the audit receipt of a rejection still holds it.
- Local `brain_status` reports `reviewBacklog`: captures waiting in the inbox and in quarantine, and
  the age of the oldest, so a growing queue is visible. It is `null` when the queues cannot be read.
  The bundle is rebuilt from registrar `cc4ad18`.
- `govern` reports `flaggedEarlier`: how many flagged candidates the previous sweep had already
  flagged. They stay in the inbox until someone reviews them, so the same items used to look like
  new findings every night. The message now reads "5 flagged (1 new, 4 still waiting for review)". The bundle is
  rebuilt from registrar `4bef073`.

### Changed

- Messages read correctly on a server as well as in an agent session. An idle `govern` pass says new
  captures are handled by the next pass, instead of telling a cron job to run `brain_govern`. The
  missing-qmd message gives the pinned npm install command instead of an unpinned Bun one (bundle
  rebuilt from registrar `4be009a`).
- README: `govern` needs `TEAMKB_TENANT_ID` even when `local.json` records a tenant, and on a team
  server without qmd on the host the "index not refreshed" line is expected.

## [1.3.1] - 2026-12-23

### Changed

- **The pre-push check is now [affectest](https://github.com/jeremylongshore/affectest)** (v0.1.2+
  on `PATH`) reading `.affectest.json`; `scripts/check-changed.sh` and its rule test are removed.
  Same behaviour: docs-only changes (`000-docs/`, `assets/`, root Markdown, `LICENSE`,
  `.gitignore`) run nothing, anything else runs the unit lane, and a pass is recorded against the
  exact tree. `pnpm check:changed` still works and now calls affectest. The profile and hook are
  pinned in `.harness-hash`.

- README: `--yes` is needed in either `init` mode when stdin is not a terminal; the qmd install
  command (`npm install -g @tobilu/qmd@2.9.0`); a global install instead of the `npx` cache path for
  the registered MCP server; `govern` works on a local brain, and 1.3.0's npm package lacks it.

### Fixed

- **`bootstrap.cjs govern` ships in the npm package.** `package.json` `files` omitted
  `plugin-runtime/govern.cjs`, which `bootstrap.cjs` requires, so the documented `govern` command
  crashed with `MODULE_NOT_FOUND` (exit 1, even for the no-tenant refusal) from every npm install of
  1.3.0. A new test packs the repository as `npm publish` would, checks that every file a packed
  entry point loads is in the tarball, and runs the `govern` refusals (exit 2) from the unpacked
  package.
- **Local `brain_govern` admits compiler spools.** `ico spool emit` (1.23.1 and later) writes a
  `batchReceipt` into each manifest, and the Registrar admits such a file only with a durable
  import-batch repository. The local govern pass passed none, so every compiler hand-off was refused
  at admission and stayed in the spool. It now passes the Registrar's `ImportBatchRepository`, as
  `curator-cli ingest` and the edge daemon do, and the batch is recorded. Bundle rebuilt from
  Registrar c1313c7 (no bundled-code change from 7c796e8 beyond this wiring).
- **Full-compile `init` finds the compiler's spool.** ICO 1.23 defaults `spool emit` to
  `${TEAMKB_BASE_PATH:-~/.teamkb}/spool`, but `init` copied from the workspace's `spool/`, so it found
  nothing and stopped. `init` now passes `--out <workspace>/spool` and copies each manifest with its
  spool file.
- **`init` no longer reports success when nothing was built.** Without `--yes` and with stdin not a
  terminal it now exits 1 and says to pass `--yes`; a declined or ended prompt also exits 1. Before,
  both exited 0 having built nothing.
- **`init` honours `TEAMKB_TENANT_ID`.** Without `--tenant` it used `local.json` or `local` while the
  runtime lets the variable win, so `TEAMKB_TENANT_ID=acme init` built tenant `local` and the runtime
  then opened an empty `acme`. The order is now `--tenant`, then the variable, then `local.json`, then
  `local`, matching the runtime below the flag. A tenant from the variable never rewrites a
  different tenant already in `local.json`, and an unusable `local.json` still makes `init` refuse.
- Local `brain_search` labels results `local-native-fts`, with a note, when no qmd binary is
  available; `local-qmd` now means a qmd command was selected (not that it answered). The full-compile pre-flight says file text goes to
  DeepSeek (it said Anthropic while forcing `ICO_PROVIDER=deepseek`). Team `brain_capture` says the
  server's scheduled govern pass handles a proposal, not "an admin governs, or auto-govern once
  enabled".

- **Team search says when the tenant has no index.** A team brain that indexes one tenant
  answers any other with `indexed: false` (Registrar #518). `brain_search` now passes that on with a
  note instead of an empty result that reads like "nothing matched". Bundle rebuilt from Registrar
  7c796e8.
- `brain_transition`'s `actor` is described as ignored by current team brains, which record the
  calling token's identity in the receipt (Registrar #517).

## [1.3.0] - 2026-12-18

### Added

- Add `node plugin-runtime/bootstrap.cjs govern`: one governance pass (dedupe, policy, secret checks,
  promotion, receipts) over the spool and every candidate waiting in the inbox, without an agent. A
  team server runs it on a timer, because its API records teammates' captures but never governs them.
  Member captures go to the review queue, never straight to memory. It refuses without
  `TEAMKB_TENANT_ID` and in team mode (exit 2), and it exits 1 when the pass fails. (#123)
- Add `brain_audit_verify` to team mode. It returns the server's hash-chain integrity summary and chain
  tip, and surfaces a fail-closed server error instead of a generic one. Team mode checks the server
  chain only, with no anchor-log cross-check. (#117)
- Team-mode `brain_capture` accepts an optional `derivedFromCandidateId`, so a salvaged copy of a
  refused candidate keeps the original proposer (the server stamps it). (#116)
- `brain_capture` accepts `subjects` (local and team mode): up to 8 lowercase dot/hyphen subject keys
  (for example `hosting.vps`) so a captured decision can supersede older memories about the same
  subject. Invalid keys, or more than 8, return `{ ok: false, error }` and capture nothing. (#73)
- `brain_capture` mints an HMAC origin token so the govern pass can reject forged provenance. Local
  mode uses an auto-created owner-only `~/.teamkb/origin-secret`; team mode attests only when the
  admin has distributed `TEAMKB_ORIGIN_SECRET`, otherwise the capture is sent unattested as before.
  The token shows where a capture came from, not that its content is true. (#54)
- Local mode carries the dense (embedding) retrieval arm: both local search and govern construct the
  adapter with the Registrar's dense config, and `sqlite-vec` is vendored in the runtime.
  `TEAMKB_DENSE_ENABLED=false` turns it off; retrieval falls back to lexical if the embedder is
  unavailable. (#60)
- Local mode reads its tenant from `TEAMKB_TENANT_ID`, then `<brain root>/local.json`
  (`{ "tenantId": "..." }`), then the default `local`; `brain_status` reports `tenantSource`. A
  present-but-unusable `local.json` stops local mode, `init` and review instead of opening `local`.
  This matters for hosts that install from a manifest and pass no user environment. (#121)
- Document and expose bring-your-own-brain routing for local mode. (#56)
- Add `governed-second-brain-review`, a local command to list sanitized inbox and hold metadata,
  reject pending proposals and release or reject eligible human holds. It uses atomic dispositions and
  a local anchor, reports committed expiry separately from refusal, and keeps committed decisions when
  the derived refresh fails. It needs an existing store, refuses team mode, adds no MCP authority and
  does not authenticate a physical person. (#91)
- Add `governed-second-brain-recovery apply|repair` for reviewed private Registrar envelopes. It holds
  the brain lock through local-Git anchoring, both tenant exports, owned qmd registry binding and full
  document/FTS verification, and keeps committed truth after a maintenance fault. Requires Linux
  Node 22, explicit runtime and digest pins and existing private roots; refuses team mode and adds no
  MCP authority. (#93, #94)
- Human-escalation holds: the pipeline puts a candidate on a bounded hold when an audience or secret
  question can be detected but not decided; it closes unpromoted at expiry. Team mode gains two
  admin-only tools, `brain_holds` (list open holds, never content) and `brain_hold_recommend` (attach
  `release` or `reject` advice as one receipt, no state change). No tool resolves a hold; a person
  does that with `curator-cli holds resolve` or the API. Local `brain_govern` closes overdue holds and
  reports `held`, `holdCapBlocked` and `holdsExpired`. (#74)
- Add `bootstrap.cjs http [--port <n>]`: the same MCP server over loopback MCP Streamable HTTP, with
  a required bearer token (`TEAMKB_HTTP_TOKEN` or an owner-only `~/.teamkb/http-token`) and refusal of
  foreign browser origins. Tested with `curl` and the MCP TypeScript SDK client, not with a hosted
  web connector. (#109)
- Add a Hermes Agent memory provider in `adapters/hermes/governed-brain/`: tool passthrough, recall
  through `brain_search` with `qmd://` citations, and opt-in session-end capture. Exercised through
  Hermes's provider loader; no live Hermes chat session has been run. (#107)
- Add a host-neutral session-end capture entry, `bootstrap.cjs capture [--host <name>]`, covering
  Claude Code, Codex, Grok Build, Cursor, Copilot CLI and Cline hook payloads. Hosts other than
  Claude Code and Codex are fixture-tested only. (#105)
- Add Codex packaging (`.codex-plugin/plugin.json` and a repo marketplace at
  `.agents/plugins/marketplace.json`) and Agent Plugins 1.0 root manifests beside `.claude-plugin/`.
  Install from the GitHub-hosted Codex marketplace is not yet exercised. (#105, #106)
- `hooks/enable-autocapture.mjs --host <claude|codex|grok>` registers opt-in capture in that host's
  user-level hook file; `--off --host X` removes one host and `--off` removes all. No manifest
  declares the hook. (#106)
- Add an MCPB bundle manifest and `scripts/build-mcpb.mjs`, which emits an MCP Registry `server.json`
  with the bundle's SHA-256. Nothing is published. README gains an "Other agent hosts" table and a
  generic stdio snippet for MCP-only hosts. (#108)
- Add `node build.mjs --bundle-only` for a clean Registrar rebuild and provenance refresh without
  native npm provisioning. (#81)
- Add `scripts/mcp-brain.cjs`, a shell client for the governed-brain MCP server. (#68)
- Add `pnpm check:changed`, which runs the unit tests a push touches (all of them when it cannot
  tell, none for docs only), and a synthetic golden-set contribution surface. (#118, #119, #58)

### Changed

- Bundle Registrar `a1c14c8`, which pins qmd 2.9.0 (was 2.5.3), and rebuild all four runtime helpers.
  The redaction scrub now cleans qmd 2.9.0's per-document tables and the owned-runtime and recovery
  checks expect 2.9.0. Install qmd 2.9.0 alongside this build: `bun add -g @tobilu/qmd@2.9.0` or
  `npm install -g @tobilu/qmd@2.9.0`. Registrar changes in this refresh include the MCP review gate
  (proposals classified as Registrar MCP AI submissions stay pending during automatic governance),
  the source-classification schema migration and search tenant/audience fixes. (#124, #102, #100)
- Team mode no longer defaults to the company tenant. With `TEAMKB_TENANT_ID` unset it uses the
  tenant the team brain reports for the token (`GET /api/auth/whoami` field `tenant`, or the token's
  only `tenants` entry on an older brain); when neither names one, team tools return an error naming
  `TEAMKB_TENANT_ID` instead of writing anywhere. Set `TEAMKB_TENANT_ID` to pin a tenant explicitly;
  this needs a registrar API that reports `tenant` for unscoped tokens. (#122)
- Team mode hides its six admin-only tools (`brain_transition`, `brain_inbox`, `brain_approve`,
  `brain_reject`, `brain_holds`, `brain_hold_recommend`) from member tokens. Older servers, admins,
  timeouts and network errors leave every tool visible; the server's role check still enforces. (#115)
- The macOS team installer (`onboarding/install-bobs-big-brain.command`) is now a template: the admin
  fills in `API_URL` and `TENANT_ID`, or the teammate is asked, instead of the file shipping one
  team's tailnet address, tenant and admin name. `smoke/live-smoke.mjs` requires `TEAMKB_API_URL` and
  `TEAMKB_TENANT_ID` and exits 2 without them. Public onboarding uses operator-supplied URL, tenant
  and token placeholders. (#127, #92)
- Onboarding is one universal paste-to-Claude path for Mac and Windows, and supports non-Google
  Tailscale invites. The macOS `.command` is a legacy footnote. (#38, #64)
- README says team governance is a scheduled server pass, not automatic. Skill and contributor
  guidance describe BM25/FTS5/dense fusion with lexical fallback, and the public `brain` (1.2.1) and
  `brain-save` (1.0.1) skills carry explicit model/effort metadata and runtime contracts;
  `brain-save` branches between local governance and team proposals. Cowork support is qualified for
  the current layout. (#125, #79, #66, #99)
- Engine repos were renamed to `jeremylongshore/bobs-big-brain-registrar` (govern) and
  `jeremylongshore/bobs-big-brain-compiler` (compile). Build-only dev dependencies, the CI sibling
  checkout and `init`'s local-sibling CLI path were repointed. npm names are unchanged: the
  `governed-second-brain` package, the `@qmd-team-intent-kb/*` scope and the
  `npx intentional-cognition-os@^1.14.0` compile fallback. (#53)

### Fixed

- **`npx governed-second-brain init` works again.** npm 1.2.0 shipped a `bin/init.mjs` that does not
  parse (an unescaped apostrophe after the "Bob's Big Brain" rename), so the installer failed for
  every new user, and CI never noticed because it ran the source tree. 1.3.0 fixes the file. CI now
  packs the tarball, checks every shipped JavaScript file parses, installs it with a scratch home and
  runs `init --help`; against the 1.2.0 installer that job fails on the syntax error. (#132)
- `init --help` (and `-h`) prints usage anywhere on the command line instead of being treated as the
  folder to index, and an unknown option such as `--hepl` stops with an error before anything is
  written. (#132)
- Team-mode `brain_inbox` returns each candidate's content (first 4000 characters, with
  `contentTruncated`). It returned metadata only, so the review agent could not read what it was
  judging. (#131)
- Team-mode `brain_inbox` also lists candidates a govern rule flagged, which stay in `inbox`, not only
  `quarantined` ones. Rows carry their `status`, quarantined first; either read failing fails the
  whole list. Approval still re-runs the rules. (#129)
- Govern keeps the dense (embedding) index current. The refresh after a govern pass updated only the
  keyword index and marked the tenant indexed, so the dense index stopped taking new memories. It now
  runs the dense sync and reports it as `dense` in the pass summary; an unreachable embedder is
  reported (`serviceDown: true`) and never fails the pass. (#126)
- Local-mode govern records index completion after a successful refresh (summary field
  `indexRecorded`), so the staleness gauge no longer counts every promotion since the last full
  reindex as unindexed. (#103)
- `brain_govern` no longer reports "Spool intake failed" on a brain that has never had a local capture
  (a team server): a missing spool directory is an empty intake.
- `brain_govern` reconciles the export tree instead of exporting only new promotions: after a
  lifecycle change it used to report `exported: 0` and leave archived memories in active
  directories. It now reports real `written` / `archived` / `removed` / `unchanged` counts, and a
  lifecycle-only run is no longer reported idle. (#73)
- `brain_govern` finds qmd without it being on `PATH` (`TEAMKB_QMD_BIN`, then `PATH`, then
  `~/.bun/bin/qmd`); when none exists, `indexError` names every place searched. (#73)
- Local `brain_govern` reports canonical safe spool-intake counts, including disclosure refusals and
  unavailable intake, instead of silently dropping them. (#95)
- Local `brain_capture` refuses disclosure-bearing proposals before writing the spool or creating an
  origin secret, with a fixed refusal code that does not echo the matched value. Scanner faults fail
  closed. A fine-grained GitHub token is now refused as a secret in local mode. (#89, #102)
- Hard policy rejections settle as retained terminal candidates with a per-candidate rejection
  receipt and the sweep receipt in one transaction, and repeated sweeps no longer reconsider them.
  Settlement conflicts roll back the deferred batch. (#88)
- Local `brain_transition` supersession persists through the Registrar's dedicated operation, with
  its audit event in one transaction, and requires an active, distinct replacement in the same
  tenant. (#87)
- A fresh local tenant is seeded with the Registrar's canonical recommended policy (all ten current
  rule types); an existing tenant policy is left unchanged. (#90)
- Local search passes the query, title and lifecycle into the rerank, so deprecated and
  point-in-time records no longer outrank the current decision. Local search and governance refresh
  bind to the configured brain base and tenant through the shared qmd route, and installer qmd
  availability is checked before cleanup. (#72, #83)
- `init --clean` keeps the existing brain in a recoverable sibling backup. Installer brain paths must
  be canonical strict descendants of `HOME`, and cleanup refuses aliases, escaping paths and overlap
  with the source folder. Needs Linux and `/usr/bin/python3` for existing-root cleanup. (#84, #82)
- Team outbox replay drains only captures queued under the current client's own token (files are
  prefixed with a hash of the URL and token). Before, a member's failed capture could be resubmitted
  under an admin token on the same machine. Older unprefixed files are left in place and reported
  once. (#114)
- A failing external anchor-witness push is recorded in `<brain>/audit-witness-push.json` and
  reported by `brain_audit_verify` (`externalWitness`) instead of being swallowed. (#113)
- `~/.teamkb/team.json` is opened once and checked on the same file descriptor, closing a race between
  the permission check and the read; a symlink at that path is refused. (#71)
- Session capture never distills sessions from applicant-custody projects (working directory,
  transcript path or workspace roots containing `catalyst-onboarding` or `solution-catalyst`);
  `TEAMKB_CAPTURE_EXCLUDE` can add markers but not remove these. (#110)
- npm archives contain only the four tracked runtime entry files; natives provisioned under
  `plugin-runtime/node_modules` no longer leak from the build machine. Dependencies on the SDK
  HTTP/validation and test paths moved to patched versions. (#81, #80)
- Team MCP initialization reports the declared plugin version, the npm package ships the guidance and
  standalone anchor verifier it references, and native dependency docs name all three native packages
  (`better-sqlite3`, `fs-ext`, `sqlite-vec`). (#96, #62, #63)

## [1.2.0] - 2026-07-18

### Changed

- **Local-mode `brain_search` now runs the full retrieval stack.** After rebundling the in-process
  engine against the INTKB upgrades, local search runs native-FTS5 + `qmd` reciprocal-rank fusion
  inside `adapter.query()`, then replicates the API's freshness/category rerank in
  `src/local-server.ts` (read-only store lookup for `{category, updatedAt}`, fused scores normalized to
  `[0,1]` before the freshness multiply, raw-order fallback if the store can't open). Local mode stays
  network-free while matching the team path's ranking; two 2026-07-16 incident queries that returned 0
  hits now return the correct governed memory with a `qmd://` citation. (#48)

### Added

- **Per-platform install instructions.** The README and `onboarding/README.md` now spell out that the
  plugin runs in **Claude Code or Cowork** (same `/plugin` install), takes a **manual `mcpServers`
  config on Claude Desktop**, and **cannot** run in claude.ai in a browser or the phone apps — plus a
  **Windows** path (`/plugin` commands + `%USERPROFILE%\.teamkb\team.json`) alongside the macOS
  one-click installer.

### Fixed

- **SessionEnd multi-learning slots + hook wiring.** `deriveCandidateId` now takes
  `learningIndex` (0..4): key = `(tenant, sessionId, session-end, index)` so up to 5 learnings
  per session stay distinct while re-distill of the same index collapses. Autocapture hook
  resolves `session_id` / `sessionId` / transcript-path fallback and **requires**
  `brain_capture({ sessionId, learningIndex })` in the distiller prompt. Client no longer
  invents `already_exists` from bare HTTP 200 without `intake`. Skill docs corrected (inbox
  does dedupe at intake).
- **Session-stable capture idempotency + frozen outbox contract (Property 1/2 seam).**
  `deriveCandidateId` uses session keys when `sessionId` is provided; without `sessionId` keeps
  content-hash UUIDv5 for manual `/brain-save`. Outbox freezes final POST body; drain replays
  file bytes only. Surfaces `intake` / `alreadyExists` from the server.
- **`/brain` now retries with keywords when a full-sentence question returns nothing.** Retrieval is
  keyword-AND, so a natural question ("what did the team ship this week?") could return zero even when
  the topic is well covered — a new user running the suggested proof query saw an empty result and
  assumed the setup was broken. The `/brain` skill now drops filler/question words and retries once
  with the strong keywords before reporting empty, and the onboarding proof query is now a keyword
  query (`shipped this week`) in the README and the macOS installer. (The deeper retrieval-side
  OR-fallback is tracked separately.)
- **README + GitHub description corrected for rebundled local retrieval and the two-mode network
  story.** The `brain_search` tool-surface row now states local search runs native-FTS5 + `qmd` RRF
  fusion then a freshness/category rerank (it was silent on both); the stale `governed-second-brain`
  umbrella links point to `bobs-big-brain-umbrella`; and the blanket "No daemon, no network"
  description becomes "local needs no daemon or network; team connects to the one brain over your
  tailnet" (the old line mis-described team mode). (#49)

### Added (internal)

- **Advisory MiniMax-M3 two-lane PR reviewer** (`.github/workflows/minimax-review.yml` + `REVIEW.md`).
  A defect lane (secret/credential leaks, mode-boundary breaks, rebundle drift, honesty-word
  violations) and an adversarial claims lane (audits the PR description + changed docs against the
  actual diff). Advisory only — never a required check; uses the fork-safe `pull_request` trigger with
  a same-repo guard so forked PRs never receive the API key. (#47)

## [1.1.2] - 2026-07-16

### Fixed

- **Local mode now starts from a clean Claude/Codex marketplace install.** The MCP manifest runs a
  dependency-free bootstrap that provisions the exact lockfile-pinned `better-sqlite3` and `fs-ext`
  native modules on first local start. Team mode still starts with zero installation and never loads
  the local store. Concurrent starts serialize the one-time install and stale locks fail safely.
- Added a clean-copy regression smoke that begins without `node_modules`, starts the shipped MCP
  artifact, and proves disposable capture → govern → status → audit verification plus cleanup.

## [1.1.1] - 2026-07-13

### Fixed

- **Team-mode search returned zero results for every teammate.** `brain_search` never sent the tenant
  to `/api/search`, but the API scopes qmd by `tenantId` — so a fully-connected teammate got empty
  results (auth worked, queries came back blank). Now sends `tenantId: TENANT_ID` (defaults to the
  shared `intent-solutions`); the server-side tenancy guard still validates a scoped token.
- **Root `.mcp.json` would not launch in project scope.** It used the marketplace-only
  `${CLAUDE_PLUGIN_ROOT}` (unresolved when the repo is opened as a project). Switched to a repo-relative
  runtime path and added a `TEAMKB_TENANT_ID` passthrough (also added to `.claude-plugin/plugin.json`).

### Changed

- **Public name is now "Bob's Big Brain"** across the README, skills, installer, code headers, and the
  marketplace/plugin descriptions. Technical ids (repo, package `name`, plugin id) are unchanged.

### Added (internal)

- Standalone anchor-verifier re-hash-forward test + a store↔standalone anchor **conformance** gate
  (a new required CI job that provisions the sibling store).

## [1.1.0] - 2026-07-11

### Added

- **`~/.teamkb/team.json` config-file fallback for team mode.** `src/index.ts` now fills any absent
  `TEAMKB_API_URL` / `TEAMKB_API_TOKEN` / `TEAMKB_TENANT_ID` from a `team.json` on disk **before**
  mode dispatch, so a GUI/Dock-launched Claude (which never sources `~/.zshrc`) reaches team mode
  without shell env vars. Precedence: real env → `team.json` → local. New `src/team-config.ts`.
- **Fail-closed mode resolution.** A present-but-unusable `team.json` — group/world-readable,
  unreadable, invalid JSON, non-object, or missing a usable `apiUrl` (e.g. a snake_case `api_url`
  typo) — makes the plugin **refuse to start** with a clear message instead of silently running the
  empty local brain. A genuinely-empty environment still runs local (the public showcase).
- **`onboarding/install-bobs-big-brain.command`** — a readable, double-clickable macOS installer:
  checks tailnet reachability, takes the token via a hidden prompt (never argv/history), writes
  `team.json` at mode `600`, and installs the plugin from the private marketplace.
- **`smoke/mode-dispatch.test.mjs`** — drives the shipped bundle through all four dispatch /
  fail-closed paths (loose-perms → refuse; valid 0600 + no env → team; no file → local; snake_case →
  refuse). Wired into the smoke workflow.

### Security

- The team bearer token now lives only in `~/.teamkb/team.json` (mode `600`) — never in
  `~/.claude.json`, shell history, argv, or a chat transcript. The plugin refuses to load a
  group/world-readable `team.json`, and a malformed-`team.json` error is content-free so no token
  fragment can reach the MCP debug log.

### Fixed

- **`plugin-runtime/` is now self-contained.** Added `plugin-runtime/package.json` and a `build.mjs`
  postbuild step that installs the externalized native modules (`better-sqlite3`, `bindings`,
  `fs-ext`) into `plugin-runtime/node_modules`. Previously a copied / marketplace `plugin-runtime/`
  had no `better-sqlite3` and **local mode** failed with `better-sqlite3 not built for this machine`
  (`brain_status` returned `total: 0`); it only worked in-repo by resolving `require()` upward to the
  parent `node_modules`. **Team mode was unaffected** (the mode dispatcher never imports sqlite), and
  the npm-publish path was already fine (deps declared). Verified by running the runtime from an
  isolated copy with no ancestor `node_modules` → `brain_status total: 2189`. (#22, bead
  `compile-then-govern-jfv.6.18`)

## [1.0.0] - 2026-06-20

### Added

- **Team mode** — the plugin is now ONE plugin with two runtime modes, dispatched at startup by
  whether `TEAMKB_API_URL` is set:
  - **local** (default, unchanged behavior): the in-process governed brain over your own files
    (`~/.teamkb`) — full `brain_*` read+write surface, no daemon, no network, no key.
  - **team** (`TEAMKB_API_URL` set): a remote proxy to your team's single governed brain over the
    tailnet, with a per-user token. Exposes the unified `brain_search` (read); capture/govern stay
    governed server-side.
    This absorbs the former standalone `intent-brain` plugin as this plugin's team mode — one plugin,
    one tool surface (`brain_*`), the same `/brain` and `/brain-save` skills in both modes. Only your
    data + `TEAMKB_API_URL` + token are private; the plugin code is public.
- `src/index.ts` mode dispatcher; `src/remote-server.ts` (the tailnet proxy, moved in from
  `qmd-team-intent-kb` and renamed `teamkb_search` → `brain_search`); `smoke-team.mjs` (a stub-API
  team-mode smoke proving dispatch → proxy → `qmd://` citation → bearer forwarding).

### Changed

- The build now bundles the dispatcher (`src/index.ts`) instead of the local server directly; both
  modes are inlined into the single `plugin-runtime/governed-brain.cjs`, lazily — so team mode never
  loads the local store's native module (`better-sqlite3`) and runs from a marketplace clone with zero
  install/build. Manifests (`.mcp.json`, `plugin.json`, `marketplace.json`) declare the
  `TEAMKB_API_URL` / `TEAMKB_API_TOKEN` env passthrough; the dispatcher treats an empty or unexpanded
  `${TEAMKB_API_URL}` placeholder as local mode.
- Version bumped to **1.0.0** across `package.json`, `plugin.json`, `.mcp.json`, `marketplace.json`,
  and `gsb.lock`.

## [0.1.7] - 2026-06-20

### Changed

- Bundled govern engine re-pinned to **qmd-team-intent-kb v0.7.0** (`gsb.lock`, was v0.6.0) and the
  runtime rebundled against it. This is an accuracy / sync release — v0.7.0's headline work (the
  candidate-intake disclosure gate and the one-shot promote endpoint) is team/API-side and is not
  part of the local single-user plugin's surface.

### Added

- Governance scaffolding: `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`
  (Contributor Covenant 2.1), and this `CHANGELOG.md`.
- `brain_audit_verify` documented in the README tool table (the server already registered it). (#4)
- Retrieval roadmap recorded in the plugin guidance — `brain_search` stays BM25 (qmd search) now;
  a lean native sqlite-vec semantic path (EmbeddingGemma-300M) is eval-gated. (#1)

### Fixed

- README footer link uses the canonical trailing-slash root (`intentsolutions.io/`). (#2)
- README "Coming" no longer lists already-shipped npm provenance + the `gsb.lock` pin. (#4)

## [0.1.6]

### Added

- MCP server declared **inline in `plugin.json`** (`mcpServers`) so the marketplace sync — which
  drops a root `.mcp.json` — still registers the local server.

## [0.1.5]

### Changed

- DB-backed tools **fail actionably** on a non-installer install (detect a missing native dependency
  and emit an install hint) instead of throwing an opaque error.

## [0.1.4]

### Added

- `gsb.lock.json` reproducible pin (exact ICO × INTKB × qmd × plugin tuple) with a hermetic
  full-chain CI smoke against the pinned set.
- External **audit-chain anchor** — govern commits the chain head; `brain_audit_verify` checks it.
- npm **provenance** via the CI release workflow + a qmd version check.

### Changed

- All version strings aligned to a single source (the `validate-plugin` marketplace-tier gate).

— Jeremy Longshore · [intentsolutions.io](https://intentsolutions.io)
