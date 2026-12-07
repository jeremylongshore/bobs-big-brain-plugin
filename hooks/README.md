# Auto-capture hook (opt-in) — `hooks/`

The **automatic** counterpart of `/brain-save`: on a finished Claude Code session it
distills a few **durable** learnings and proposes them to your team's governed brain
(team mode → the remote inbox → governed + agent-reviewed overnight). It is the last
piece of "the whole team's daily work flows into the ONE brain," not just whoever
remembers to save.

## It is OFF by default and never auto-installed

This is **not** a plugin-declared hook. Installing the `governed-second-brain` plugin
does **not** turn it on. It runs only when *you* deliberately enable it — and the
enable flow makes you read exactly what it does, and does **not** do, and consent
first. (Design and rollout records live in the [umbrella documentation](https://github.com/intent-solutions-io/bobs-big-brain-umbrella/tree/main/000-docs), not this plugin: `014-AT-DECR-agent-reviewed-capture-inbox-and-r8-evolution.md` and `015-AT-RNBK-team-autocapture-consent-and-rollout.md`; bead `compile-then-govern-jfv.7`.)

## Files

| File | What it is |
|---|---|
| [`session-end-capture.mjs`](session-end-capture.mjs) | Compatibility shim for existing Claude Code installs. It forwards to the host-neutral entry below. |
| [`../plugin-runtime/capture.cjs`](../plugin-runtime/capture.cjs) | The capture logic, run as `node plugin-runtime/bootstrap.cjs capture [--host <name>]`. Hard guards (opt-in marker · team mode configured · not a recursive child · a session id plus a transcript or assistant-message excerpt); any unmet → silent no-op, exit 0. The distiller runs **detached**; the hook returns in about 0.1 s. |
| [`enable-autocapture.mjs`](enable-autocapture.mjs) | The **consent-gated** enable/disable flow. Prints the full disclosure, requires `I CONSENT`, then registers the hook in *your* `~/.claude/settings.json` (with a backup) + a marker. `--off` pauses, `--off --purge` also deletes local logs, `--status` shows state. |

## Enable / pause

```bash
node hooks/enable-autocapture.mjs            # disclosure → consent → enable (Claude Code)
node hooks/enable-autocapture.mjs --host codex   # same, registered for Codex instead
node hooks/enable-autocapture.mjs --host grok    # same, registered for Grok Build
node hooks/enable-autocapture.mjs --status   # is it on, for which hosts? where are the logs?
node hooks/enable-autocapture.mjs --off --host codex  # remove one host's hook, keep the rest
node hooks/enable-autocapture.mjs --off      # pause everywhere (every host hook + the marker)
node hooks/enable-autocapture.mjs --off --purge   # pause AND delete local logs
```

| Host | Hook file written | Event |
|---|---|---|
| `claude` (default) | `~/.claude/settings.json` | `Stop` |
| `codex` | `$CODEX_HOME/hooks.json` (default `~/.codex`) | `SessionEnd`, timeout 3 s (the maximum in Codex's hook docs, read 2026-12-06) |
| `grok` | `$GROK_HOME/hooks/governed-brain-autocapture.json` (default `~/.grok`) | `Stop`, timeout 5 s; capture not yet smoke-tested on Grok |

The script recognises its own entries by the command's stable tail (`bootstrap.cjs capture --host
<name>`, or `hooks/session-end-capture.mjs` for Claude), so `--status` and `--off` still find a
registration written from a checkout that has since moved, and re-enabling replaces it. `--off`
removes the opt-in marker first; a host hook file that is not valid JSON is left untouched and
reported, the other hosts are still cleaned up, and the command exits 1.

No plugin manifest declares this hook, on any host: installing the plugin must never enable
capture, and Codex's public directory excludes plugins with lifecycle hooks. Codex also skips a
hook until you review and trust it in Codex. For a host the script does not cover, add a
session-end (or turn-end) command hook by hand that runs
`node <plugin-root>/plugin-runtime/bootstrap.cjs capture --host <name>`; it is untested there.

Requires **team mode** (`TEAMKB_API_URL` + your `TEAMKB_API_TOKEN`) to actually run —
it no-ops otherwise.

## One entry for every agent host

Any host that can run a command when a session or turn ends calls the same entry with its hook
JSON on stdin:

```bash
node <plugin-root>/plugin-runtime/bootstrap.cjs capture --host <claude|codex|grok|cursor|copilot|vscode|cline|droid>
```

`capture --check` exits 0 when the consent marker and team mode would let a capture run and 1
otherwise, without reading stdin or writing anything. Adapters that must write a transcript file
before handing it over (Hermes) call it first, so no copy is written while capture is off.

The entry normalises the payload: snake_case keys (Claude Code, Codex, Cursor) and camelCase keys
(Grok Build, Copilot CLI), `transcript_path`/`transcriptPath`, and the session id under
`session_id`, `sessionId`, `conversation_id` or Cline's `taskId`. When a host sends no transcript
path but does send the final assistant message (`last_assistant_message`/`lastAssistantMessage`),
the distiller reads that excerpt from an owner-only file in `~/.teamkb/autocapture-logs/`. Turns
with different final messages get distinct capture slots, so their learnings do not collide.
Claude Code session keys are unchanged from earlier releases, so re-distilling a session after an
upgrade still collapses onto the same proposals.

Current limits, stated plainly:

- Only the Claude Code path has been exercised end to end. Other hosts' payload shapes are covered
  by synthetic fixtures in `test/capture.test.ts`; a host counts as supported only after a live
  install, tool call and capture smoke on that host.
- The distiller is still a headless `claude -p` run, so capture needs Claude Code on `PATH`.
  `TEAMKB_AUTOCAPTURE_DISTILLER` names a different binary that accepts the same flags.
- Grok Build's `SessionEnd` payload carries neither a transcript path nor a message. Its `Stop`
  payload carries `sessionId` and `lastAssistantMessage` but no transcript path, so on Grok each turn
  sends only its final assistant message as an excerpt (per Grok's hook docs; not yet observed live
  here because the Grok CLI on the test box is not signed in).
- Grok Build also reads hooks from `~/.claude/settings.json`. If autocapture is enabled there, Grok
  turns fire it too, labelled by the payload shape.

## What it does NOT do

- It does **not** send your raw transcript to the team brain — only the distilled proposals. The
  distiller is a headless Claude Code run, so the transcript (or excerpt) it reads goes to the model
  provider like any other session. Its tools are restricted by flags: `Read` plus the
  `brain_capture` MCP tool, everything else denied.
- The distiller and deterministic server filters reduce secret/PII disclosure risk; they cannot guarantee detection of arbitrary sensitive content. Review the disclosure before enabling it.
- It proposes to the team inbox; intake and local logs/outbox can be durable before promotion. Member-authored proposals follow server quarantine/governance rules. A proposal is not an approved memory.

Full change-management and rollout record: [umbrella015](https://github.com/intent-solutions-io/bobs-big-brain-umbrella/blob/main/000-docs/015-AT-RNBK-team-autocapture-consent-and-rollout.md). These optional hook scripts require the source checkout; they are not in the npm file list.
