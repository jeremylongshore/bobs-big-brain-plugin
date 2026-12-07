"""Bob's Big Brain memory provider for Hermes Agent.

Drives the same stdio MCP server every other host uses
(``node <plugin>/plugin-runtime/bootstrap.cjs``) through a small, dependency-free
JSON-RPC client, so Hermes gets cited recall and governed capture without a
second implementation of the brain:

* ``prefetch``       -> ``brain_search`` (curated scope), formatted with qmd:// citations
* tools              -> the server's own tool list, passed through unchanged
* ``on_session_end`` -> the shared opt-in capture entry
                        (``bootstrap.cjs capture --host hermes``); it keeps every
                        guard (consent marker, team mode, not a child) and never
                        writes brain state itself
* ``sync_turn``      -> nothing: per-turn writes would bypass governance

Local mode (default) runs over ``~/.teamkb``. Team mode needs
``TEAMKB_API_URL``, ``TEAMKB_API_TOKEN`` and ``TEAMKB_TENANT_ID``.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import shutil
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, Optional

from agent.memory_provider import MemoryProvider

try:  # Hermes resolves credentials per profile; fall back to the process env.
    from agent.secret_scope import get_secret as _get_secret
except Exception:  # pragma: no cover - older Hermes
    def _get_secret(name: str, default: Optional[str] = None) -> Optional[str]:
        return os.environ.get(name, default)

logger = logging.getLogger(__name__)

PROVIDER_NAME = "governed-brain"
ENV_KEYS = ("TEAMKB_API_URL", "TEAMKB_API_TOKEN", "TEAMKB_TENANT_ID")
PREFETCH_TIMEOUT_S = 8.0
TRANSCRIPT_RETENTION_S = 24 * 60 * 60
CALL_TIMEOUT_S = 60.0
STARTUP_TIMEOUT_S = 180.0  # first local start may provision native modules
PREFETCH_HITS = 3


def _secret(name: str) -> str:
    try:
        return (_get_secret(name) or "").strip()
    except Exception:
        return os.environ.get(name, "").strip()


def resolve_bootstrap() -> Optional[Path]:
    """``GOVERNED_BRAIN_BOOTSTRAP``, else the plugin checkout this adapter lives in."""
    configured = _secret("GOVERNED_BRAIN_BOOTSTRAP")
    candidates = [Path(configured).expanduser()] if configured else []
    # adapters/hermes/governed-brain/__init__.py -> <plugin>/plugin-runtime/bootstrap.cjs
    candidates.append(Path(__file__).resolve().parents[3] / "plugin-runtime" / "bootstrap.cjs")
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return None


class StdioMcpClient:
    """Minimal newline-delimited JSON-RPC client for one stdio MCP server."""

    def __init__(self, command: list[str], env: dict[str, str]):
        self._proc = subprocess.Popen(
            command,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=env,
            text=True,
            bufsize=1,
        )
        self._lock = threading.Lock()
        self._pending: dict[int, dict[str, Any]] = {}
        self._events: dict[int, threading.Event] = {}
        self._next_id = 0
        self._reader = threading.Thread(target=self._read, name="governed-brain-mcp-reader", daemon=True)
        self._reader.start()

    def _read(self) -> None:
        assert self._proc.stdout is not None
        for line in self._proc.stdout:
            try:
                message = json.loads(line)
            except ValueError:
                continue
            msg_id = message.get("id")
            if isinstance(msg_id, int) and msg_id in self._events:
                self._pending[msg_id] = message
                self._events[msg_id].set()

    def _send(self, payload: dict[str, Any]) -> None:
        assert self._proc.stdin is not None
        self._proc.stdin.write(json.dumps(payload) + "\n")
        self._proc.stdin.flush()

    def request(self, method: str, params: dict[str, Any], timeout: float) -> dict[str, Any]:
        with self._lock:
            self._next_id += 1
            msg_id = self._next_id
            event = threading.Event()
            self._events[msg_id] = event
            self._send({"jsonrpc": "2.0", "id": msg_id, "method": method, "params": params})
        try:
            if not event.wait(timeout):
                raise TimeoutError(f"{method} timed out after {timeout:.0f}s")
            message = self._pending.pop(msg_id)
        finally:
            self._events.pop(msg_id, None)
        if "error" in message:
            raise RuntimeError(f"{method} failed: {message['error'].get('message', message['error'])}")
        return message.get("result", {})

    def notify(self, method: str, params: Optional[dict[str, Any]] = None) -> None:
        with self._lock:
            self._send({"jsonrpc": "2.0", "method": method, "params": params or {}})

    @property
    def alive(self) -> bool:
        return self._proc.poll() is None

    def close(self) -> None:
        try:
            if self._proc.stdin:
                self._proc.stdin.close()
            self._proc.terminate()
            self._proc.wait(timeout=5)
        except Exception:
            self._proc.kill()
            try:
                self._proc.wait(timeout=5)
            except Exception:
                pass


def _text_of(result: dict[str, Any]) -> str:
    return "\n".join(c.get("text", "") for c in result.get("content", []) if c.get("type") == "text")


def format_recall(search_result: dict[str, Any], limit: int = PREFETCH_HITS) -> str:
    """Turn a brain_search result into a short, cited recall block ("" when empty)."""
    try:
        payload = json.loads(_text_of(search_result))
    except ValueError:
        return ""
    hits = payload.get("results") or []
    if not hits:
        return ""
    lines = ["Governed brain recall (cite the qmd:// source when you use a fact):"]
    for hit in hits:
        citation = str(hit.get("citation") or "")
        snippet = " ".join(str(hit.get("snippet") or "").split())[:400]
        if not citation.startswith("qmd://") or not snippet:
            continue  # never hand the model a fact it cannot cite
        lines.append(f"- {snippet} [{citation}]")
        if len(lines) > limit:
            break
    return "\n".join(lines) if len(lines) > 1 else ""


class GovernedBrainMemoryProvider(MemoryProvider):
    """Hermes memory provider backed by the governed-brain stdio MCP server."""

    def __init__(self) -> None:
        self._client: Optional[StdioMcpClient] = None
        self._tools: list[dict[str, Any]] = []
        self._session_id = ""
        self._hermes_home = ""
        self._primary = True

    @property
    def name(self) -> str:
        return PROVIDER_NAME

    def is_available(self) -> bool:
        return shutil.which("node") is not None and resolve_bootstrap() is not None

    def unavailable_reason(self) -> str:
        if shutil.which("node") is None:
            return "node is not on PATH"
        if resolve_bootstrap() is None:
            return "set GOVERNED_BRAIN_BOOTSTRAP to <plugin>/plugin-runtime/bootstrap.cjs"
        return ""

    def get_config_schema(self) -> list[dict[str, Any]]:
        return [
            {
                "key": "bootstrap",
                "description": "Path to plugin-runtime/bootstrap.cjs in a bobs-big-brain-plugin checkout",
                "env_var": "GOVERNED_BRAIN_BOOTSTRAP",
                "required": False,
            },
            {"key": "api_url", "description": "Team brain URL (empty = local mode)", "env_var": "TEAMKB_API_URL", "secret": True},
            {"key": "api_token", "description": "Team bearer token", "env_var": "TEAMKB_API_TOKEN", "secret": True},
            {"key": "tenant_id", "description": "Team tenant id", "env_var": "TEAMKB_TENANT_ID"},
        ]

    def save_config(self, values: dict[str, Any], hermes_home: str) -> None:
        # Every field is an env var (see get_config_schema); nothing native to write.
        return None

    def _child_env(self) -> dict[str, str]:
        env = dict(os.environ)
        for key in ENV_KEYS:
            value = _secret(key)
            if value:
                env[key] = value
        return env

    def initialize(self, session_id: str, **kwargs: Any) -> None:
        self._session_id = session_id
        self._hermes_home = str(kwargs.get("hermes_home") or "")
        # Hermes treats a missing context as primary; any other label (subagent, cron, flush,
        # or one added later) skips capture.
        context = kwargs.get("agent_context")
        self._primary = not (isinstance(context, str) and context.strip()) or context.strip() == "primary"
        bootstrap = resolve_bootstrap()
        if bootstrap is None:
            logger.warning("governed-brain: %s", self.unavailable_reason())
            return
        client: Optional[StdioMcpClient] = None
        try:
            client = StdioMcpClient(["node", str(bootstrap)], self._child_env())
            client.request(
                "initialize",
                {
                    "protocolVersion": "2025-06-18",
                    "capabilities": {},
                    "clientInfo": {"name": "hermes-governed-brain", "version": "1.0.0"},
                },
                STARTUP_TIMEOUT_S,
            )
            client.notify("notifications/initialized")
            listed = client.request("tools/list", {}, CALL_TIMEOUT_S)
            self._tools = [
                {
                    "name": tool["name"],
                    "description": tool.get("description", ""),
                    "parameters": tool.get("inputSchema") or {"type": "object", "properties": {}},
                }
                for tool in listed.get("tools", [])
            ]
            self._client = client
        except Exception as exc:  # never break the agent over memory
            # Type only: server-supplied text could carry a team URL into Hermes's logs.
            logger.warning("governed-brain: server failed to start (%s)", type(exc).__name__)
            if client is not None:
                client.close()  # do not leave an orphaned server process behind
            self._client = None
            self._tools = []

    def system_prompt_block(self) -> str:
        if not self._client:
            return ""
        return (
            "You have a governed knowledge brain (tools prefixed brain_). Search it with brain_search "
            "before answering questions about past decisions, conventions or runbooks, and cite the "
            "qmd:// citation of every fact you use. Propose a durable fact with brain_capture only when "
            "the user asks to save it; governance decides what is kept."
        )

    def get_tool_schemas(self) -> list[dict[str, Any]]:
        return list(self._tools)

    def handle_tool_call(self, tool_name: str, args: dict[str, Any], **kwargs: Any) -> str:
        if not self._client or not self._client.alive:
            return json.dumps({"error": "governed-brain server is not running"})
        try:
            result = self._client.request("tools/call", {"name": tool_name, "arguments": args or {}}, CALL_TIMEOUT_S)
        except TimeoutError:
            return json.dumps({"error": f"{tool_name} timed out"})
        except Exception as exc:
            # Fixed text: a transport-level message is not shown to the model or logged verbatim.
            return json.dumps({"error": f"{tool_name} failed ({type(exc).__name__})"})
        return json.dumps({"isError": bool(result.get("isError")), "text": _text_of(result)})

    def prefetch(self, query: str, *, session_id: str = "") -> str:
        if not self._client or not self._client.alive or not query.strip():
            return ""
        try:
            result = self._client.request(
                "tools/call",
                {"name": "brain_search", "arguments": {"query": query[:500], "scope": "curated"}},
                PREFETCH_TIMEOUT_S,
            )
        except Exception as exc:
            logger.debug("governed-brain prefetch skipped (%s)", type(exc).__name__)
            return ""
        return "" if result.get("isError") else format_recall(result)

    def sync_turn(self, user_content: str, assistant_content: str, **kwargs: Any) -> None:
        """Deliberately nothing: a per-turn write would bypass governance (capture is per session)."""
        return None

    def on_session_end(self, messages: list[dict[str, Any]]) -> None:
        """Hand the session to the shared opt-in capture entry (it no-ops unless enabled)."""
        bootstrap = resolve_bootstrap()
        if not self._primary or bootstrap is None or not messages or not self._session_id:
            return
        command = ["node", str(bootstrap), "capture", "--host", "hermes"]
        base = Path(self._hermes_home or Path.home() / ".hermes") / "governed-brain"
        try:
            # Same guards as the capture entry (consent marker + team mode), asked of it
            # directly: when capture is off, no copy of the conversation is written.
            check = subprocess.run(
                [*command, "--check"],
                env=self._child_env(),
                timeout=10,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            if check.returncode != 0:
                self._prune(base)  # retention applies even after opting out
                return
            transcript = self._write_transcript(base, messages)
            payload = json.dumps({"session_id": self._session_id, "transcript_path": str(transcript)})
            subprocess.run(
                command,
                input=payload,
                text=True,
                env=self._child_env(),
                timeout=10,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        except Exception as exc:
            logger.debug("governed-brain capture skipped (%s)", type(exc).__name__)

    @staticmethod
    def _prune(base: Path) -> None:
        """Copies are only for the detached distiller, which reads them within minutes: drop
        any older than TRANSCRIPT_RETENTION_S. A symlinked directory is never walked."""
        if base.is_symlink() or not base.is_dir():
            return
        cutoff = time.time() - TRANSCRIPT_RETENTION_S
        for old in base.glob("*.jsonl"):
            try:
                if old.is_symlink() or old.stat().st_mtime < cutoff:
                    old.unlink()
            except OSError:
                pass

    def _write_transcript(self, base: Path, messages: list[dict[str, Any]]) -> Path:
        """Owner-only file named by a hash of the session id; never follows a symlink."""
        if base.is_symlink():
            raise OSError(f"{base} is a symlink; refusing to write a transcript through it")
        base.mkdir(parents=True, exist_ok=True, mode=0o700)
        if base.is_symlink() or not base.is_dir():
            raise OSError(f"{base} is not a plain directory")
        self._prune(base)
        digest = hashlib.sha256(self._session_id.encode("utf-8")).hexdigest()[:32]
        name = f"{digest}.jsonl"
        nofollow = getattr(os, "O_NOFOLLOW", 0)
        # Everything below is relative to a no-follow descriptor of the directory, so swapping
        # the directory for a symlink after the checks above cannot redirect the write.
        dir_fd = os.open(base, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | nofollow)
        try:
            os.fchmod(dir_fd, 0o700)
            try:
                os.unlink(name, dir_fd=dir_fd)  # a stale file or symlink itself, never its target
            except FileNotFoundError:
                pass
            fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | nofollow, 0o600, dir_fd=dir_fd)
        finally:
            os.close(dir_fd)
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            for message in messages:
                handle.write(json.dumps(message, default=str) + "\n")
        transcript = base / name
        return transcript

    def shutdown(self) -> None:
        if self._client:
            self._client.close()
            self._client = None


def register(ctx: Any) -> None:
    ctx.register_memory_provider(GovernedBrainMemoryProvider())
