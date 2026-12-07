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
    check(provider.system_prompt_block().startswith("You have a governed knowledge brain"), "system prompt block")

    # Session end: without the opt-in marker the shared capture entry must not launch anything.
    provider.on_session_end([{"role": "user", "content": "hi"}, {"role": "assistant", "content": "hello"}])
    transcript = hermes_home / "governed-brain" / "hermes-test-session.jsonl"
    check(transcript.is_file() and stat.S_IMODE(transcript.stat().st_mode) == 0o600,
          "session transcript written owner-only for the capture entry")
    check(not (scratch / "teamkb" / "autocapture-logs").exists(), "capture stays off without the consent marker")

    # With consent + team mode + a stub distiller, the capture entry launches it with the Hermes transcript.
    (scratch / "teamkb" / "autocapture.enabled").write_text("enabled\n")
    args_file = scratch / "distiller-args.txt"
    stub = scratch / "stub-distiller"
    stub.write_text(f'#!/bin/sh\nprintf "%s\\n" "$@" > "{args_file}"\n')
    stub.chmod(0o755)
    os.environ.update({"TEAMKB_API_URL": "http://127.0.0.1:9/never", "TEAMKB_API_TOKEN": "dummy",
                       "TEAMKB_AUTOCAPTURE_DISTILLER": str(stub)})
    provider.on_session_end([{"role": "assistant", "content": "We pin pnpm 9.15.4 in CI."}])
    for _ in range(50):
        if args_file.exists():
            break
        time.sleep(0.1)
    prompt = args_file.read_text() if args_file.exists() else ""
    check("hermes agent session" in prompt and str(transcript) in prompt and "hermes:hermes-test-session" in prompt,
          "opted-in session end launches the distiller with the Hermes transcript and a hermes: session key")

    provider.shutdown()
    check(True, "shutdown")
    print(f"scratch: {scratch}")


if __name__ == "__main__":
    os.chdir(REPO)
    main()
