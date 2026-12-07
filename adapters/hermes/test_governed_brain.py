"""Integration test: load the adapter through Hermes's own memory-provider loader.

Run with a Python environment where Hermes Agent is importable:

    HERMES_SRC=/path/to/hermes-agent python -I adapters/hermes/test_governed_brain.py

Everything runs in throwaway HERMES_HOME / HOME / TEAMKB_HOME / outbox
directories: the live brain is never opened. Exits 0 on success.
"""

from __future__ import annotations

import json
import os
import stat
import sys
import tempfile
import time
from pathlib import Path

ADAPTER = Path(__file__).resolve().parent / "governed-brain"
REPO = Path(__file__).resolve().parents[2]


def check(condition: bool, message: str) -> None:
    print(("ok   " if condition else "FAIL ") + message)
    if not condition:
        sys.exit(1)


def main() -> None:
    scratch = Path(tempfile.mkdtemp(prefix="bbb-hermes-"))
    hermes_home = scratch / "hermes"
    (hermes_home / "plugins").mkdir(parents=True)
    (hermes_home / "plugins" / "governed-brain").symlink_to(ADAPTER)
    os.environ.update(
        {
            "HERMES_HOME": str(hermes_home),
            "HOME": str(scratch / "home"),
            "TEAMKB_HOME": str(scratch / "teamkb"),
            "TEAMKB_OUTBOX_DIR": str(scratch / "outbox"),
        }
    )
    for key in ("TEAMKB_API_URL", "TEAMKB_API_TOKEN", "TEAMKB_TENANT_ID", "GOVERNED_BRAIN_BOOTSTRAP"):
        os.environ.pop(key, None)
    if os.environ.get("HERMES_SRC"):
        sys.path.insert(0, os.environ["HERMES_SRC"])

    from plugins.memory import discover_memory_providers, load_memory_provider

    names = [entry[0] for entry in discover_memory_providers()]
    check("governed-brain" in names, f"Hermes discovers the provider ({len(names)} providers listed)")

    provider = load_memory_provider("governed-brain")
    check(provider is not None and provider.name == "governed-brain", "Hermes loads it via register(ctx)")
    check(provider.is_available(), "is_available() with node on PATH and the checkout bootstrap")

    provider.initialize("hermes-test-session", hermes_home=str(hermes_home), platform="cli", agent_context="primary")
    tools = {schema["name"] for schema in provider.get_tool_schemas()}
    check({"brain_search", "brain_capture", "brain_status"} <= tools, f"tool schemas passed through: {sorted(tools)}")

    status = json.loads(provider.handle_tool_call("brain_status", {}))
    body = json.loads(status["text"])
    check(body.get("mode") == "local" and body.get("basePath") == str(scratch / "teamkb"),
          "brain_status runs in local mode against the scratch brain")

    search = json.loads(provider.handle_tool_call("brain_search", {"query": "deploy"}))
    check(not search["isError"], "brain_search answers through handle_tool_call")
    check(isinstance(provider.prefetch("how do we deploy"), str), "prefetch returns a string without raising")

    # Seed one governed fact, then prefetch must return it with its qmd:// citation.
    captured = json.loads(provider.handle_tool_call("brain_capture", {
        "title": "Release builds pin the zebrafish toolchain",
        "content": "Release builds pin the zebrafish toolchain at version 4.2 so CI stays reproducible.",
        "category": "convention",
    }))
    governed = json.loads(provider.handle_tool_call("brain_govern", {}))
    recall = provider.prefetch("zebrafish toolchain release builds")
    check(not captured["isError"] and not governed["isError"] and "qmd://" in recall and "zebrafish" in recall,
          "prefetch returns a seeded governed fact with its qmd:// citation")

    module = sys.modules[type(provider).__module__]
    fake = {"content": [{"type": "text", "text": json.dumps({"results": [
        {"snippet": "no citation here", "citation": ""},
        {"snippet": "wrong scheme", "citation": "https://example.invalid/x"},
        {"snippet": "kept", "citation": "qmd://kb/kept.md"},
    ]})}]}
    block = module.format_recall(fake)
    check(block.count("\n- ") == 1 and "qmd://kb/kept.md" in block and "no citation" not in block,
          "recall drops hits without a qmd:// citation")
    check(provider.system_prompt_block().startswith("You have a governed knowledge brain"), "system prompt block")

    # Session end with capture off (no marker, no team mode): nothing is written or launched.
    provider.on_session_end([{"role": "user", "content": "hi"}, {"role": "assistant", "content": "hello"}])
    out_dir = hermes_home / "governed-brain"
    check(not out_dir.exists() or not any(out_dir.iterdir()), "capture off: no transcript copy is written")
    check(not (scratch / "teamkb" / "autocapture-logs").exists(), "capture stays off without the consent marker")

    # With consent + team mode + a stub distiller, the capture entry launches it with the Hermes transcript.
    (scratch / "teamkb" / "autocapture.enabled").write_text("enabled\n")
    args_file = scratch / "distiller-args.txt"
    stub = scratch / "stub-distiller"
    stub.write_text(f'#!/bin/sh\nprintf "%s\\n" "$@" > "{args_file}"\n')
    stub.chmod(0o755)
    # Placeholder team config: a closed local port and a non-secret placeholder token. The stub
    # distiller never contacts it; this only satisfies the capture entry's team-mode guard.
    os.environ.update({"TEAMKB_API_URL": "http://127.0.0.1:9/never", "TEAMKB_API_TOKEN": "placeholder-not-a-token",
                       "TEAMKB_AUTOCAPTURE_DISTILLER": str(stub)})
    # A symlink planted where the transcript goes must be replaced, not written through.
    import hashlib
    victim = scratch / "victim.txt"
    victim.write_text("untouched\n")
    out_dir.mkdir(parents=True, exist_ok=True)
    transcript = out_dir / (hashlib.sha256(b"hermes-test-session").hexdigest()[:32] + ".jsonl")
    transcript.symlink_to(victim)
    stale = out_dir / "stale-session.jsonl"
    stale.write_text("{}\n")
    os.utime(stale, (time.time() - 2 * 86400, time.time() - 2 * 86400))
    provider.on_session_end([{"role": "assistant", "content": "We pin pnpm 9.15.4 in CI."}])
    check(victim.read_text() == "untouched\n" and not transcript.is_symlink(), "a planted symlink is not followed")
    check(transcript.is_file() and stat.S_IMODE(transcript.stat().st_mode) == 0o600,
          "opted-in session transcript written owner-only")
    check(not stale.exists(), "transcript copies older than a day are removed")
    for _ in range(50):
        if args_file.exists():
            break
        time.sleep(0.1)
    prompt = args_file.read_text() if args_file.exists() else ""
    check("hermes agent session" in prompt and str(transcript) in prompt and "hermes:hermes-test-session" in prompt,
          "opted-in session end launches the distiller with the Hermes transcript and a hermes: session key")

    # Hermes asks providers to skip writes outside the primary context (subagent, cron, flush).
    args_file.unlink()
    for context in ("subagent", "cron", "flush", "some-future-label"):
        other = load_memory_provider("governed-brain")
        other.initialize(f"hermes-{context}-session", hermes_home=str(hermes_home), platform="cli", agent_context=context)
        other.on_session_end([{"role": "assistant", "content": f"{context} turn"}])
        other.shutdown()
    time.sleep(1)
    written = {p.name for p in out_dir.iterdir()}
    check(written == {transcript.name} and not args_file.exists(),
          "non-primary contexts (subagent, cron, flush, unknown) write nothing and launch nothing")

    # Opting out still applies retention to earlier copies.
    old_copy = out_dir / "left-over.jsonl"
    old_copy.write_text("{}\n")
    os.utime(old_copy, (time.time() - 2 * 86400, time.time() - 2 * 86400))
    (scratch / "teamkb" / "autocapture.enabled").unlink()
    provider.on_session_end([{"role": "assistant", "content": "after opt-out"}])
    check(not old_copy.exists(), "retention still runs after opting out")

    # A symlinked transcript directory is refused, not written through.
    (scratch / "teamkb" / "autocapture.enabled").write_text("enabled\n")
    elsewhere = scratch / "elsewhere"
    elsewhere.mkdir()
    linked_home = scratch / "linked-hermes-home"
    linked_home.mkdir()
    (linked_home / "governed-brain").symlink_to(elsewhere)
    redirected = load_memory_provider("governed-brain")
    redirected.initialize("hermes-link-session", hermes_home=str(linked_home), platform="cli", agent_context="primary")
    redirected.on_session_end([{"role": "assistant", "content": "through a link?"}])
    redirected.shutdown()
    check(not any(elsewhere.iterdir()), "a symlinked transcript directory is refused")

    provider.shutdown()
    check(True, "shutdown")
    print(f"scratch: {scratch}")


if __name__ == "__main__":
    os.chdir(REPO)
    main()
