# Hermes Agent memory provider

`governed-brain/` is a [Hermes Agent](https://github.com/NousResearch/hermes-agent) memory provider
that connects Hermes to Bob's Big Brain. It starts the plugin's own MCP server
(`node plugin-runtime/bootstrap.cjs`) over stdio and talks to it with a small JSON-RPC client from the
standard library, so it adds no Python dependencies.

| Hermes hook | What it does |
|---|---|
| tools | Passes the server's tool schemas through (`brain_search`, `brain_capture`, `brain_status` and the rest of the mode's tools). Tool calls go to the server unchanged. |
| `prefetch` | Runs `brain_search` (scope `curated`) on the turn's query and returns up to three hits as a recall block; a hit without a `qmd://` citation is dropped. A failed search returns nothing; a hung one delays the turn by at most 8 s, then returns nothing. |
| `sync_turn` | Deliberately nothing: a per-turn write would bypass governance. |
| `on_session_end` | Runs only for the primary agent: skipped for any `agent_context` other than `primary` (a missing context counts as primary, as in Hermes). Asks the capture entry whether capture is on (`bootstrap.cjs capture --host hermes --check`: consent marker + team mode). If it is off, nothing is written. If it is on, writes the session to an owner-only (0600) JSONL file under `$HERMES_HOME/governed-brain/`, named by a hash of the session id and never written through a symlink, and hands it to the capture entry. Copies older than 24 hours are deleted at the next session end, whether or not capture is still on. A symlinked transcript directory is refused. |
| `shutdown` | Stops the server. |

Capture follows the same rules as every other host: it does nothing unless you have opted in
(`$TEAMKB_HOME/autocapture.enabled`, written by `hooks/enable-autocapture.mjs`) and team mode is
configured. When it runs, the session transcript is sent to the model provider of the distiller
(`claude -p` by default), which proposes facts through `brain_capture`. Governance then decides what
is kept. See [`hooks/README.md`](../../hooks/README.md) for the full disclosure.

## Install

Requires Node.js 20 or newer on `PATH`, and a checkout of this repository.

```bash
git clone https://github.com/jeremylongshore/bobs-big-brain-plugin.git
ln -s "$PWD/bobs-big-brain-plugin/adapters/hermes/governed-brain" "${HERMES_HOME:-$HOME/.hermes}/plugins/governed-brain"
```

Then select it in `$HERMES_HOME/config.yaml` (Hermes runs one external memory provider at a time):

```yaml
memory:
  provider: governed-brain
```

The adapter finds the server through the symlink's target. If you copy the directory instead, set
`GOVERNED_BRAIN_BOOTSTRAP` to `<checkout>/plugin-runtime/bootstrap.cjs`. The first start provisions the
server's native modules, which takes a little while.

## Modes

Local mode is the default: the server runs in-process over your own brain in `~/.teamkb`. For team
mode, set `TEAMKB_API_URL`, `TEAMKB_API_TOKEN` and `TEAMKB_TENANT_ID` as Hermes secrets or environment
variables, or put them in `~/.teamkb/team.json`. The server inherits the Hermes process environment, with those
three keys filled from Hermes secrets where they are set.

## Status

MCP-compatible, tested against the Hermes loader only. What has run, on 2026-12-07, against Hermes
source `b5086a04`:

- `test_governed_brain.py` loads the provider through Hermes's own `discover_memory_providers` and
  `load_memory_provider`, in throwaway `HERMES_HOME`, `HOME`, `TEAMKB_HOME` and outbox directories.
  It checks tool passthrough, `brain_status` and `brain_search` in local mode, `prefetch`, that a
  session end with capture off writes no transcript copy, that a planted symlink is not followed,
  the 0600 session file, and that an opted-in session end launches a stub distiller with the Hermes
  transcript and a `hermes:` session key, that `subagent`, `cron`, `flush` and unknown contexts write
  and launch nothing, that a fact seeded with `brain_capture` + `brain_govern` comes back through
  `prefetch` with its `qmd://` citation, and that transcript copies older than a day are removed
  (18 checks), that retention still runs after opting out, and that a symlinked transcript directory
  is refused (20 checks in all).
- Hermes's catalog validator (`hermes_cli.plugin_validate.validate_plugin_dir`) passes all 15 checks
  with no warnings.

A full Hermes chat session with a live model, and capture into a real team inbox, have not been run.
No catalog listing has been submitted.

## Test

```bash
HERMES_SRC=/path/to/hermes-agent python -B -I adapters/hermes/test_governed_brain.py
```

Run it with a Python environment where Hermes Agent is importable. It exits 0 on success and never
opens your real brain.
