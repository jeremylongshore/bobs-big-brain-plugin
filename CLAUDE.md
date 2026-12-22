# CLAUDE.md

<!-- >>> affectest -->
## Essential commands

Before every push, run the tests this change touches. The full suite runs
whenever the selection is unsure, and the reason is printed.

```sh
affectest changed
```

To see what would run and why, without running anything:

```sh
affectest changed --print
```
<!-- <<< affectest -->

## Essential commands

```bash
affectest changed                     # before every push: every unit test, unless the change is docs only (same as pnpm check:changed)
affectest changed --print             # show what it would run and why; runs nothing
git config core.hooksPath .githooks   # once per clone: makes the pre-push hook run affectest
```

`check:changed` is instant when the same tree already passed. The unit lane takes about 20 seconds, so nothing is narrowed. The conformance and smoke lanes need the built sibling registrar and run in CI, which runs everything on every pull request. Rules: `scripts/check-changed.sh` (pinned by `.harness-hash`).

**Agent + developer guidance for this repo lives in [`AGENTS.md`](AGENTS.md)** — the single source of
truth (what it is, the local|team dual-mode dispatch, `govern.ts` / `seed-policy.ts`, the team-mode
server contract, build + smokes, the tenant-default gotcha, configured retrieval, tracking). Read it first.

Two rules load-bearing enough to repeat here:

1. **Team mode (`src/remote-server.ts`) is dependency-free.** Import only `node:crypto`, `fetch`,
   `zod`, and the MCP SDK — **never** `@qmd-team-intent-kb/*` or anything pulling `better-sqlite3`. The
   team bundle must run from a marketplace clone with zero build. (AGENTS.md § Architecture.)
2. **Audit honesty.** The chain is tamper-**evident**, not tamper-proof. **Forbidden words:**
   tamper-proof, immutable, non-repudiation (local mode), blockchain.

One plugin, two modes (local default / team when `TEAMKB_API_URL` is set). The old standalone
`intent-brain` plugin is **retired** — folded into this plugin's team mode; don't resurrect a second
one. Rebuild + commit `plugin-runtime/governed-brain.cjs` with any `src/` change.
