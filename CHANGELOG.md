# Changelog

All notable changes to the **Governed Second Brain** plugin are documented here. This is the
installable Claude Code plugin (a local stdio MCP server); the engines it bundles
(`ico` / `qmd` / govern kernel) carry their own changelogs in their repos. Format based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); this project aims at
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- **The installer answers `init --help` and refuses unknown options.** `governed-second-brain init
  --help` treated `--help` as the folder to index and failed; an unknown option such as
  `--hepl` became a folder name. `--help`/`-h` now print usage anywhere, and an unknown option
  stops with an error before anything is written.
- **CI runs the packed npm installer.** npm 1.2.0 shipped a `bin/init.mjs` that does not parse
  (an unescaped apostrophe after the rename), so `npx governed-second-brain init` fails for every
  new user, and CI never noticed because it ran the source tree. The smoke job now packs the
  tarball, checks every shipped JavaScript file parses, installs it with a scratch home and runs
  `init --help`. Against the 1.2.0 installer it fails on the syntax error.

- **Team-mode `brain_inbox` returns each candidate's content.** It returned metadata only,
  so the nightly review agent could not read what it was judging: on 2026-12-18 it rejected
  four duplicates by title and left five undecided for lack of a body. Rows now carry
  `content` (first 4000 characters) and `contentTruncated`.

- **Team-mode `brain_inbox` shows the candidates a rule flagged.** It listed only
  `quarantined` candidates, but the govern sweep leaves a flagged candidate (an internal
  path or hostname, a contradiction) in the `inbox`, where local review lists it as pending
  and no team reviewer ever saw it. It now reads both statuses, quarantined first, and
  tags each row with its `status`; either read failing fails the whole list. The API
  already promotes and rejects both statuses, and approval still re-runs the rules.

- **Govern now keeps the embedding (dense) index current.** The refresh after a
  govern pass updated only the keyword index and then marked the tenant
  indexed, so the nightly heal never ran the full reindex that syncs dense, and
  the dense index stopped taking new memories. On our brain it held nothing
  newer than 2026-10-23. The refresh now runs the dense sync after the keyword
  update and reports it as `dense` in the pass summary. An unreachable embedder
  is reported (`serviceDown: true`) and never fails the pass.

### Changed

- The macOS team installer (`onboarding/install-bobs-big-brain.command`) is now a template: the brain admin
  fills in `API_URL` and `TENANT_ID`, or the teammate is asked for them, instead of the file shipping one
  team's tailnet address, tenant and admin name. `smoke/live-smoke.mjs` likewise requires `TEAMKB_API_URL`
  and `TEAMKB_TENANT_ID` and exits 2 without them, rather than defaulting to a specific server.

- Bundle registrar `a1c14c8`, which pins qmd 2.9.0 (was 2.5.3): the redaction scrub now cleans
  qmd 2.9.0's per-document tables, and the owned-runtime and recovery checks expect 2.9.0. The
  lock's qmd version, the smoke workflow's qmd install and the recovery help text follow. qmd's
  title and full-text rules that recovery verification copies are unchanged in 2.9.0 (checked on
  a real 2.9.0 index). Install qmd 2.9.0 alongside this build: `bun add -g @tobilu/qmd@2.9.0` or
  `npm install -g @tobilu/qmd@2.9.0`.

### Added

- Add `node plugin-runtime/bootstrap.cjs govern`: one governance pass (dedupe, policy, secret checks,
  promotion, receipts) over the spool and every candidate waiting in the inbox, without an agent. A
  team server runs it on a timer, because its API records teammates' captures but never governs them.
  Member captures go to the review queue, never straight to memory. It refuses without
  `TEAMKB_TENANT_ID` and in team mode (exit 2), and it exits 1 when the pass fails.

### Fixed

- `brain_govern` no longer reports "Spool intake failed" on a brain that has never had a local
  capture (a team server): a missing spool directory is an empty intake.

- Add `node plugin-runtime/bootstrap.cjs http [--port <n>]`: the same MCP server over loopback MCP
  Streamable HTTP, as a zero-dependency bridge to the stdio server. Loopback-only binding,
  required bearer token (`TEAMKB_HTTP_TOKEN` or an owner-only `~/.teamkb/http-token`), and refusal
  of foreign browser origins. Exercised with `curl` and the official MCP TypeScript SDK client; not
  yet with any hosted web connector. Refs bead `compile-then-govern-e7j.5`, #104.
- Add a Hermes Agent memory provider in `adapters/hermes/governed-brain/`: tool passthrough,
  `prefetch` recall through `brain_search` with `qmd://` citations, and opt-in session-end capture
  through `bootstrap.cjs capture --host hermes` (owner-only session file). Loaded and exercised
  through Hermes's own provider loader in a scratch home and passes Hermes's catalog validator; a
  live Hermes chat session has not been run. Refs bead `compile-then-govern-e7j.3`, #104.
- Add one host-neutral session-end capture entry, `node plugin-runtime/bootstrap.cjs capture
  [--host <name>]`, that normalises Claude Code, Codex, Grok Build, Cursor, Copilot CLI and Cline
  hook payloads and launches the existing opt-in, team-only distiller detached. The Claude hook
  file is now a shim with unchanged session keys. Other hosts are fixture-tested, not yet
  live-tested. Refs bead `compile-then-govern-e7j.1`, #104.
- Add an MCPB bundle manifest (`mcpb/manifest.json`, optional team settings, token marked
  sensitive) and `scripts/build-mcpb.mjs`, which packs the bundle and emits an MCP Registry
  `server.json` with the bundle's SHA-256. The registry schema is vendored and hash-pinned; nothing
  is published. README documents MCP-only hosts with a generic stdio snippet. Refs bead
  `compile-then-govern-e7j.4`, #104.
- Add Codex packaging: a `.codex-plugin/plugin.json` overlay (interface + skills, no hooks) and a
  repo marketplace at `.agents/plugins/marketplace.json`. Installed live from a local checkout into an
  isolated Codex home; `brain_status` and `brain_search` answered, and a real Codex `SessionEnd`
  payload reached the capture entry and launched a stub distiller. Nothing was written to a brain and
  no team-inbox capture was smoke-tested. Install from the GitHub-hosted marketplace is not yet
  exercised. Refs bead `compile-then-govern-e7j.2`, #104.
- `hooks/enable-autocapture.mjs --host <claude|codex|grok>` registers opt-in capture per host in that
  host's own user-level hook file; `--off --host X` removes one host, `--off` removes all. No plugin
  manifest declares the hook (Codex's public directory excludes plugins with lifecycle hooks).
  Registrations are recognised by the command's stable tail, so `--status` and `--off` still find
  one written from a checkout that has since moved, and re-enabling replaces it. `--off` removes the
  opt-in marker first and keeps going past a host hook file that is not valid JSON (exit 1).
- README "Other agent hosts" table with per-host install commands and honest test status.
- Add Agent Plugins 1.0 root manifests (`plugin.json`, `mcp.json`) beside the unchanged
  `.claude-plugin/`, and a manifest-drift test that validates them against the vendored published
  schemas.

- Add separate hand-authored skill eval profiles for synthetic response-policy and
  sibling-trigger cases; no real brain writes, provider run or schedule activation.
  Refs bead `bd_000-projects-qkhp`.

### Fixed

- Rebuild all four runtime helpers from Registrar `d87acb0` so proposals classified
  as Registrar MCP AI submissions remain pending during automatic governance.
  Preserve explicit review and eligible human hold resolution; classification
  metadata does not authenticate a producer or a physical person
  (`compile-then-govern-npx`). This source update does not upgrade installed channels.

- Align team MCP initialization with the declared plugin version, ship the guidance and
  standalone anchor verifier referenced by the npm package, and reconcile current source,
  build, retrieval and distribution documentation (`compile-then-govern-eqw.6.4`).
  Existing version labels do not imply a new release or installed-channel upgrade.


### Fixed

- Local `brain_govern` now exposes canonical safe spool-intake counts, including
  disclosure refusals and unavailable intake, instead of silently dropping those
  outcomes. Idle messages describe observed inactivity without asserting an empty
  spool. Document raw archive retention, repeated refusal observations and the
  absence of audit receipts for pre-intake refusals (`compile-then-govern-eqw.9`).

### Added

- Separate `governed-second-brain-recovery apply|repair` command for reviewed
  private Registrar envelopes. Retains the actual Brain lock through strict
  global local-Git anchoring, both tenant-exclusive exports, owned qmd registry
  binding and full canonical document/FTS verification. Preserves committed truth
  after maintenance faults; explicit repair adds no governance receipts, replay
  remains unverified and partial settlement cannot report completion. Requires
  Linux Node22, explicit runtime/digest pins and existing private roots; refuses
  team mode before native loading and adds no MCP authority. A fourth independently
  hash-bound helper ships with the same clean Registrar build
  (`compile-then-govern-eqw.8.1.2.7`).

- Separate `governed-second-brain-review` local command to list sanitized inbox/hold
  metadata, reject pending proposals and release or reject eligible human holds.
  Uses canonical atomic dispositions, local anchor and derived refresh; reports
  committed expiry separately from refusal and preserves committed decisions when
  refresh fails. Requires an existing store and native setup, refuses team mode,
  adds no MCP authority or general flag approval override, and does not authenticate
  a physical person (`compile-then-govern-eqw.10.2`).

- **Human-escalation holds (registrar Epic K bead K6).** The deterministic pipeline now puts a
  candidate on a bounded hold when an audience or secret question can be detected but not decided;
  it is neither promoted nor dropped, and it closes unpromoted at its expiry. Team mode gains two
  admin-only tools: `brain_holds` (list open holds: ids, titles, audience tiers, trigger names and
  the expiry, never content) and `brain_hold_recommend` (attach `release` or `reject` advice, which
  writes one receipt and changes no state). There is no tool that resolves a hold: a person does
  that with `curator-cli holds resolve` or the API under their own token. Local-mode `brain_govern`
  closes overdue holds at the start of each run and reports `held`, `holdCapBlocked` and
  `holdsExpired`. `brain_approve` / `brain_reject` on a held candidate are refused by the server.

- **`brain_capture` accepts `subjects` (local and team mode).** Up to 8 lowercase dot/hyphen
  subject keys (e.g. `hosting.vps`) flow into `metadata.subjects` so a captured decision can
  supersede older memories about the same subject (registrar subject-keyed supersession). Invalid
  keys or more than 8 return a clear `{ ok: false, error }` and capture nothing; omitting the field
  leaves the wire shape unchanged. Team mode stays dependency-free via a mirrored validator.

### Fixed

- Replace deployed team connection details in public onboarding with operator-
  supplied URL, tenant and token placeholders, and link the current product and
  installation pages. Local setup still requires native dependency provisioning;
  this documentation change does not alter runtime configuration or rotate any
  credentials (`compile-then-govern-eqw.7.2`).

- Seed a fresh local tenant with the Registrar's canonical recommended policy,
  covering all ten current registered rule types. Any existing tenant policy,
  including custom, disabled or older policies, remains unchanged. Real rules can
  reject, flag for review or create a human hold; this is not ten decisions per
  capture or a fail-closed seed-failure guarantee. Installed-user review/resolution
  uses the separate local command above (`compile-then-govern-eqw.1`, `eqw.10.2`).

- Refuse local `brain_capture` disclosure-bearing proposals before creating an
  origin secret or writing the spool, using the Registrar's canonical full-candidate
  gate. Return a fixed refusal code/category without echoing the matched value;
  unexpected scanner faults fail closed. Clean captures retain their spool/origin
  and govern behavior. This adds immediate caller feedback, not a durable refusal
  receipt or cleanup of existing archives (`compile-then-govern-eqw.3`;
  intake/archive accounting remains `compile-then-govern-eqw.9`).

- Settle hard policy rejections as retained terminal candidates, with the
  Registrar's canonical per-candidate rejection receipt and the sweep receipt in
  the same immediate transaction. Repeated sweeps no longer reconsider those
  rejected rows. Settlement conflicts or missing evidence refuse the call and
  roll back the deferred batch; already committed promotions/holds retain their
  own transactions. Flagged review items, bounded holds and member quarantine retain
  their behavior; settlement rechecks a full pre-evaluation candidate snapshot,
  and receipt failure or candidate drift rolls back deferred status changes. Regenerate
  the local runtime from Registrar e0cff6d without provisioning natives or
  activating a live brain (`compile-then-govern-eqw.2`).

- Persist local `brain_transition` supersession through the Registrar's dedicated
  repository operation, with fresh endpoint validation and its audit event in one
  immediate transaction. Require an active, distinct replacement in the same
  tenant and preserve post-commit anchoring under the existing write lock. The
  rebuilt runtime includes Registrar PR404; older bundles are not repaired in
  place, and no stored-memory migration or live brain activation runs.

- Retain the existing brain in a recoverable sibling backup for `init --clean`,
  using Linux directory handles and no-overwrite rename through an isolated
  stdlib Python helper. Refuse changed bindings without recursively deleting old
  data; record recovery before moving it. Existing-root cleanup requires Linux
  and `/usr/bin/python3` and does not reclaim disk space. Full compilation now
  retains a fresh workspace for every attempt rather than resetting prior state.
  Later provisioning/capture writes remain outside the cleanup transaction.

- Bind local search and governance refresh to the configured brain base and
  tenant through the Registrar's shared qmd command route. Preserve owned command
  prefixes/provenance instead of pinning a legacy binary over the declaration.
  Installer availability now precedes cleanup/provisioning after consent; failed
  explicit selections refuse capture, while undeclared legacy misses report
  degraded retrieval. No stored-memory migration or operator index repair runs.
- Reuse bootstrap's lockfile native provisioner and route installer MCP children
  and registrations through bootstrap. Refuse effective team configuration for
  local init, persist only successful selected qmd pins/pairs, and keep managed
  owned artifacts outside the native `node_modules` prefix. A separately hashed
  headless helper supports availability without starting the MCP server. This
  does not download or activate an owned native artifact.

- Validate installer brain paths as canonical strict descendants of HOME before
  side effects. Refuse HOME aliases, escaping paths and `--clean` overlap with
  the source folder; recheck directory identities after consent before cleanup.

- Limit npm archives to the four tracked runtime entry files. Provisioned native
  dependencies under `plugin-runtime/node_modules` are installed for the target
  host and no longer leak from the build machine into the package.

- Refresh the committed runtime and provenance lock from Registrar
  `775c8c10aa44afa98d559c390f88300f3ff5a552`, with project SDK `1.32.2` and Zod
  `4.6.7` aligned for the build. Update compatible SDK HTTP/validation and
  Vitest/coverage dependency paths to patched versions. Imported exporter code
  routes deprecated memories to archive after reconciliation, and dense
  maintenance defaults to one document per request. Registrar server-side fixes
  remain server-only. This refresh does not replace an installed native closure,
  activate an owned qmd artifact, publish a version, deploy an API, reconcile an
  installed corpus or advance the separately reviewed marketplace pin.

- Correct `/brain` and contributor guidance to describe configured BM25/FTS5/dense fusion with lexical fallback; distinguish team API intake deduplication from local spool capture in `/brain-save`. Search-before-save remains required. No runtime or bundle change (umbrella `compile-then-govern-39z.33.1`).

- **`brain_govern` reconciles the export tree instead of exporting only new promotions.** After
  `curator batch-transition` (lifecycle changes) it used to report `exported: 0` and leave
  archived memories in their active directories. It now converges the tree on the DB (idempotent,
  crash-repairing) and reports real `written` / `archived` / `removed` / `unchanged` counts; a
  lifecycle-only run is no longer reported as idle.
- **`brain_govern` finds qmd without it being on PATH.** Resolution is `TEAMKB_QMD_BIN`, then
  `PATH`, then `~/.bun/bin/qmd`. When none exists, `indexError` names every place searched and the
  fix instead of the opaque `Failed to update index`; the result also reports which binary ran.

### Changed

- Team mode no longer defaults to the company tenant. With `TEAMKB_TENANT_ID` unset it uses the
  tenant the team brain reports for the token (`GET /api/auth/whoami` field `tenant`, or the token's
  only `tenants` entry on an older brain); when neither names one, team tools answer with an error
  naming `TEAMKB_TENANT_ID` instead of writing anywhere. Needs a registrar API that reports `tenant`
  for unscoped tokens. Refs #104.
- Add `node build.mjs --bundle-only` for a clean Registrar rebuild and bundle
  provenance refresh without native npm provisioning. Native compatibility needs
  separate runtime verification; the default build still provisions natives.

- **Onboarding is one universal path.** `onboarding/README.md` (and the live page at
  `demos.intentsolutions.io/bbb/`) lead with a single paste-to-Claude prompt for Mac *and* Windows —
  install from the public marketplace + write `~/.teamkb/team.json` with required `tenantId`. No
  OS-specific installer is required; the macOS `.command` is demoted to a legacy footnote.

### Fixed

- **Native dependency descriptions now match the v1.2.0 runtime.** Current install guidance names
  all three external native packages (`better-sqlite3`, `fs-ext`, and `sqlite-vec`); the plugin
  manifest, marketplace metadata, and bootstrap guidance now match that count. Historical release
  notes remain unchanged. (#61)

### Changed

- Hardened the public `brain` (1.2.1) and `brain-save` (1.0.1) skills for skills.sh. Both now carry
  explicit model/effort metadata and runtime-contract references. `brain-save` now branches correctly
  between local governance and team proposals, reports mode-specific status and audit availability,
  documents team authentication and durable outbox semantics, and derives lifecycle UUIDs from cited
  memory filenames.

- **Engine repos renamed (2026-07-19).** The sibling engines moved to their public product names:
  `jeremylongshore/qmd-team-intent-kb` → `jeremylongshore/bobs-big-brain-registrar` (govern) and
  `jeremylongshore/intentional-cognition-os` → `jeremylongshore/bobs-big-brain-compiler` (compile).
  Repointed here: the eight `link:../bobs-big-brain-registrar/*` build-only devDeps (+ lockfile
  re-resolve), the `ci.yml` anchor-conformance sibling checkout, `bin/init.mjs`'s local-sibling ICO
  CLI path, `gsb.lock.json` engine names, and docs/prose. **npm names are unchanged** — the published
  `governed-second-brain` package, the `@qmd-team-intent-kb/*` package scope, and the
  `npx intentional-cognition-os@^1.14.0` compile fallback all stay as-is.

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
