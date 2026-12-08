"""HTTP server for the CCA synthetic chat harness (stdlib only, loopback only).

Serves a purely synthetic "Synthetic Chat" page plus the deterministic control
API used by offline tests. Binds ``127.0.0.1`` only; every request is checked
for a loopback ``Host`` and (when a browser sends it) a loopback ``Origin``.
Static content is served from an explicit whitelist; fixture bytes are served
only from the generated manifest and are verified against their recorded
SHA-256 before being written to the wire.

This is NOT the archive service. It has no auth/pairing and must never be
exposed beyond loopback; the MV3 extension must never talk to it except through
the dev/test content script that observes the fake page.

Evidence label: ``fixture_passed`` only.
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import os
import re
import sys
import threading
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

from .assets import DEFAULT_FIXTURES_DIR, AssetLibrary
from .model import (
    COMMAND_NAMES,
    DEFAULT_TAB_ID,
    CommandError,
    TabRegistry,
)
from .scenarios import SCENARIO_NAMES, get_scenario, list_scenarios

__all__ = [
    "DEFAULT_HOST",
    "DEFAULT_PORT",
    "Harness",
    "HarnessHTTPServer",
    "HarnessRequestHandler",
    "build_arg_parser",
    "main",
    "running_harness",
]

HARNESS_VERSION = "0.1.0"
SERVICE_NAME = "cca-synthetic-harness"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8098
DEFAULT_WEB_DIR = Path(__file__).resolve().parent / "web"

MAX_CONTROL_BODY_BYTES = 1024 * 1024  # control JSON bodies are tiny; hard cap
LOOPBACK_HOSTNAMES = frozenset({"127.0.0.1", "localhost"})

STATIC_FILES: dict[str, str] = {
    "/": "index.html",
    "/index.html": "index.html",
    "/app.js": "app.js",
    "/app.css": "app.css",
    "/chatgpt-style": "chatgpt_style.html",
    "/chatgpt-style.js": "chatgpt_style.js",
}
CONTENT_TYPES: dict[str, str] = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
}

SPA_CONVERSATION_RE = re.compile(r"^/c/([A-Za-z0-9._:-]{1,128})$")
SCENARIO_NAME_RE = re.compile(r"^[a-z0-9-]{1,64}$")

PAGE_CSP = (
    "default-src 'self'; script-src 'self'; style-src 'self'; "
    "img-src 'self' data:; connect-src 'self'"
)
HTML_FIXTURE_CSP = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"


def _now_iso() -> str:
    return (
        datetime.now(timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


class Harness:
    """Owns the fake-page model, fixture library and static web assets."""

    def __init__(
        self,
        fixtures_dir: Path | str | None = None,
        web_dir: Path | str | None = None,
    ) -> None:
        self.fixtures_dir = Path(fixtures_dir) if fixtures_dir is not None else DEFAULT_FIXTURES_DIR
        self.web_dir = Path(web_dir) if web_dir is not None else DEFAULT_WEB_DIR
        self.assets = AssetLibrary(self.fixtures_dir)
        self.registry = TabRegistry(self.assets)

    # ----------------------------------------------------------------- server
    def create_server(self, host: str = DEFAULT_HOST, port: int = DEFAULT_PORT) -> "HarnessHTTPServer":
        if host not in LOOPBACK_HOSTNAMES:
            raise ValueError("the synthetic harness may only bind a loopback host (127.0.0.1)")
        try:
            httpd = HarnessHTTPServer((host, int(port)), HarnessRequestHandler)
        except OSError as exc:
            raise OSError(f"cannot bind {host}:{port}: {exc}") from exc
        httpd.harness = self
        httpd.verbose = False
        return httpd

    # ------------------------------------------------------------- page files
    def read_web_file(self, relative_name: str) -> bytes | None:
        if relative_name not in STATIC_FILES.values():
            return None
        web_root = self.web_dir.resolve()
        target = (web_root / relative_name).resolve()
        try:
            target.relative_to(web_root)
        except ValueError:
            return None
        try:
            return target.read_bytes()
        except OSError:
            return None


class HarnessHTTPServer(ThreadingHTTPServer):
    """Threading loopback HTTP server carrying a reference to its Harness."""

    daemon_threads = True
    allow_reuse_address = True
    harness: Harness
    verbose: bool = False


class HarnessRequestHandler(BaseHTTPRequestHandler):
    """One request handler for the synthetic page + control API."""

    server_version = f"{SERVICE_NAME}/{HARNESS_VERSION}"
    sys_version = ""
    protocol_version = "HTTP/1.1"

    # ------------------------------------------------------------- logging
    def log_message(self, format: str, *args: object) -> None:  # noqa: A002 (stdlib signature)
        if getattr(self.server, "verbose", False):
            super().log_message(format, *args)

    def log_error(self, format: str, *args: object) -> None:  # noqa: A002
        if getattr(self.server, "verbose", False):
            super().log_error(format, *args)

    # --------------------------------------------------------------- guard
    @staticmethod
    def _hostname_of(host_header: str) -> str:
        host = host_header.strip()
        if host.startswith("["):
            end = host.find("]")
            return host[1:end].lower() if end > 0 else ""
        if ":" in host:
            host = host.rsplit(":", 1)[0]
        return host.lower()

    def _host_ok(self) -> bool:
        host = self.headers.get("Host")
        if not host:
            return False
        return self._hostname_of(host) in LOOPBACK_HOSTNAMES

    def _origin_ok(self) -> bool:
        origin = self.headers.get("Origin")
        if origin is None:
            # Non-browser clients (curl / tests) omit Origin; that is allowed.
            return True
        origin = origin.strip()
        if origin == "null":
            return False
        try:
            parsed = urlsplit(origin)
        except ValueError:
            return False
        if parsed.scheme != "http":
            return False
        if (parsed.hostname or "").lower() not in LOOPBACK_HOSTNAMES:
            return False
        try:
            origin_port = parsed.port
        except ValueError:
            return False
        return origin_port == self.server.server_address[1]

    def _guard(self) -> bool:
        if not self._host_ok():
            self.close_connection = True
            self._error(
                403,
                "host_rejected",
                "Host must be a loopback host (127.0.0.1:<port>); DNS-rebinding protection.",
            )
            return False
        if not self._origin_ok():
            self.close_connection = True
            self._error(
                403,
                "origin_rejected",
                "Origin, when present, must be the harness page origin on 127.0.0.1.",
            )
            return False
        return True

    # ------------------------------------------------------------ responses
    def _send(
        self,
        status: int,
        body: bytes = b"",
        *,
        content_type: str = "application/json; charset=utf-8",
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Synthetic-Harness", "true")
        self.send_header("Referrer-Policy", "no-referrer")
        for header, value in (extra_headers or {}).items():
            self.send_header(header, value)
        self.end_headers()
        if self.command != "HEAD" and body:
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):  # pragma: no cover - client vanished
                pass

    def _send_json(self, status: int, payload: object, *, extra_headers: dict[str, str] | None = None) -> None:
        body = json.dumps(payload, ensure_ascii=True, sort_keys=False).encode("utf-8")
        self._send(status, body, extra_headers=extra_headers)

    def _error(self, status: int, code: str, message: str) -> None:
        self._send_json(status, {"ok": False, "error": {"code": code, "message": message}})

    # ----------------------------------------------------------- body parsing
    def _read_json_body(self) -> dict | None:
        """Read a bounded JSON object body; send a JSON error and return None on failure."""
        length_header = self.headers.get("Content-Length")
        if length_header is None:
            self.close_connection = True
            self._error(411, "length_required", "POST requests must include Content-Length")
            return None
        try:
            length = int(length_header)
        except ValueError:
            self.close_connection = True
            self._error(400, "invalid_request", "Content-Length must be an integer")
            return None
        if length < 0:
            self.close_connection = True
            self._error(400, "invalid_request", "Content-Length must be >= 0")
            return None
        if length > MAX_CONTROL_BODY_BYTES:
            self.close_connection = True
            self._error(
                413,
                "payload_too_large",
                f"control request body exceeds {MAX_CONTROL_BODY_BYTES} bytes",
            )
            return None
        raw = self.rfile.read(length)
        if not raw:
            return {}
        try:
            body = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._error(400, "invalid_json", "request body must be a UTF-8 JSON object")
            return None
        if not isinstance(body, dict):
            self._error(400, "invalid_request", "request body must be a JSON object")
            return None
        return body

    # -------------------------------------------------------------- dispatch
    def do_GET(self) -> None:  # noqa: N802 (stdlib naming)
        self._dispatch("GET")

    def do_HEAD(self) -> None:  # noqa: N802
        self._dispatch("HEAD")

    def do_POST(self) -> None:  # noqa: N802
        self._dispatch("POST")

    def _dispatch(self, method: str) -> None:
        if not self._guard():
            return
        parsed = urlsplit(self.path)
        path = parsed.path
        query = parse_qs(parsed.query, keep_blank_values=True)
        if method in ("GET", "HEAD"):
            self._handle_get(path, query)
        elif method == "POST":
            self._handle_post(path, query)
        else:  # pragma: no cover - BaseHTTPRequestHandler routes only the methods above
            self._error(405, "method_not_allowed", f"method {method} is not allowed")

    # ------------------------------------------------------------------- GET
    def _handle_get(self, path: str, query: dict[str, list[str]]) -> None:
        harness = self.server.harness
        if path in STATIC_FILES:
            self._serve_static(STATIC_FILES[path])
            return
        if path == "/favicon.ico":
            self._send(204, b"", content_type="image/x-icon")
            return
        if path == "/chatgpt-style" or path.startswith("/chatgpt-style/c/"):
            # Synthetic live fixture; its own /c/<id> sub-path keeps SPA reloads
            # from colliding with the original fixture's /c/<id> routes.
            self._serve_static("chatgpt_style.html")
            return
        spa_match = SPA_CONVERSATION_RE.match(path)
        if spa_match:
            # SPA route: the page rewrites its URL to /c/<conversation>; reloads must work.
            self._serve_static("index.html")
            return
        if path == "/health":
            self._handle_health()
            return
        if path in ("/state", "/control/state"):
            self._handle_state(query)
            return
        if path == "/assets":
            manifest = harness.assets.manifest
            payload = {"ok": True, "page_assets": harness.assets.page_assets()}
            payload.update(manifest)
            self._send_json(200, payload)
            return
        if path.startswith("/assets/"):
            self._handle_asset_bytes(path[len("/assets/") :])
            return
        if path == "/scenarios":
            self._send_json(200, {"ok": True, "synthetic": True, "scenarios": list_scenarios()})
            return
        if path.startswith("/scenario/"):
            name = path[len("/scenario/") :]
            self._handle_scenario(unquote(name))
            return
        if path in ("/control/command", "/control/reset"):
            self._error_method_not_allowed("POST")
            return
        self._error(404, "not_found", f"no synthetic harness route for GET {path}")

    def _error_method_not_allowed(self, allow: str) -> None:
        self._send_json(
            405,
            {"ok": False, "error": {"code": "method_not_allowed", "message": f"use {allow} for this route"}},
            extra_headers={"Allow": allow},
        )

    def _serve_static(self, relative_name: str) -> None:
        data = self.server.harness.read_web_file(relative_name)
        if data is None:
            self._error(404, "web_asset_missing", f"missing harness web asset: {relative_name}")
            return
        suffix = Path(relative_name).suffix
        content_type = CONTENT_TYPES.get(suffix, "application/octet-stream")
        extra_headers: dict[str, str] = {}
        if suffix == ".html":
            extra_headers["Content-Security-Policy"] = PAGE_CSP
        self._send(200, data, content_type=content_type, extra_headers=extra_headers)

    def _handle_health(self) -> None:
        harness = self.server.harness
        payload: dict = {
            "ok": True,
            "status": "ok",
            "service": SERVICE_NAME,
            "version": HARNESS_VERSION,
            "synthetic_only": True,
            "evidence_label": "fixture_passed",
            "host": DEFAULT_HOST,
            "port": self.server.server_address[1],
            "server_time": _now_iso(),
            "commands": list(COMMAND_NAMES),
            "scenarios": list(SCENARIO_NAMES),
            "fixtures_dir": str(harness.fixtures_dir),
            "notes": [
                "synthetic fixture only; no real chat data, links or telemetry",
                "not a real ChatGPT page and not affiliated with any chat provider",
                "control API has no auth by design because it is loopback-only, synthetic, and dev-only",
            ],
        }
        payload.update(harness.registry.summary())
        self._send_json(200, payload)

    def _first(self, query: dict[str, list[str]], key: str) -> str | None:
        values = query.get(key)
        return values[0] if values else None

    def _handle_state(self, query: dict[str, list[str]]) -> None:
        tab = self._first(query, "tab") or DEFAULT_TAB_ID
        try:
            state = self.server.harness.registry.state(tab)
        except CommandError as exc:
            self._send_json(exc.status, {"ok": False, "error": exc.to_dict()})
            return
        since_raw = self._first(query, "since")
        if since_raw is not None:
            try:
                since: int | None = int(since_raw)
            except ValueError:
                since = None
            if since is not None and since == state["revision"]:
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "synthetic": True,
                        "tab": state["tab"],
                        "revision": state["revision"],
                        "unchanged": True,
                    },
                )
                return
        payload = {"ok": True, "unchanged": False}
        payload.update(state)
        self._send_json(200, payload)

    def _handle_scenario(self, name: str) -> None:
        if not SCENARIO_NAME_RE.match(name):
            self._error(404, "unknown_scenario", "scenario names are kebab-case ASCII")
            return
        scenario = get_scenario(name)
        if scenario is None:
            self._error(
                404,
                "unknown_scenario",
                f"unknown scenario '{name}'; known: {', '.join(SCENARIO_NAMES)}",
            )
            return
        self._send_json(200, scenario)

    def _handle_asset_bytes(self, relative_path: str) -> None:
        harness = self.server.harness
        entry = harness.assets.by_path(relative_path)
        if entry is None:
            self._error(404, "unknown_fixture_asset", "not a generated synthetic fixture asset")
            return
        data = harness.assets.read_bytes(entry)
        if data is None:
            self._error(
                404,
                "fixture_asset_unreadable",
                "fixture bytes missing; run: python tests/fixtures/generate.py",
            )
            return
        expected_size = entry.get("size")
        expected_sha = entry.get("sha256")
        if (
            not isinstance(expected_size, int)
            or len(data) != expected_size
            or not isinstance(expected_sha, str)
            or hashlib.sha256(data).hexdigest() != expected_sha
        ):
            self._error(
                500,
                "fixture_integrity_error",
                "fixture bytes do not match the generated manifest (do not use as trusted data)",
            )
            return
        mime = entry.get("mime") or "application/octet-stream"
        if mime.startswith("text/"):
            mime = f"{mime}; charset=utf-8"
        extra_headers: dict[str, str] = {"X-Synthetic-Fixture": "true"}
        if mime.startswith("text/html"):
            extra_headers["Content-Security-Policy"] = HTML_FIXTURE_CSP
        self._send(200, data, content_type=mime, extra_headers=extra_headers)

    # ------------------------------------------------------------------ POST
    def _handle_post(self, path: str, query: dict[str, list[str]]) -> None:
        harness = self.server.harness
        if path == "/control/command":
            body = self._read_json_body()
            if body is None:
                return
            tab = body.get("tab", DEFAULT_TAB_ID)
            command = body.get("command")
            args = body.get("args", {})
            try:
                result = harness.registry.execute(tab, command, args)
            except CommandError as exc:
                self._send_json(
                    exc.status,
                    {
                        "ok": False,
                        "tab": tab if isinstance(tab, str) else repr(tab),
                        "command": command if isinstance(command, str) else repr(command),
                        "error": exc.to_dict(),
                    },
                )
                return
            payload: dict = {"ok": True, "tab": tab, "command": command}
            payload.update(result)
            self._send_json(200, payload)
            return
        if path == "/control/reset":
            body = self._read_json_body()
            if body is None:
                return
            tab = body.get("tab")
            if tab is not None:
                try:
                    harness.registry.execute(tab, "reset", {})
                except CommandError as exc:
                    self._send_json(exc.status, {"ok": False, "error": exc.to_dict()})
                    return
                cleared = [tab] if isinstance(tab, str) else []
            else:
                cleared = harness.registry.reset_all()
            self._send_json(
                200,
                {
                    "ok": True,
                    "synthetic": True,
                    "cleared": cleared,
                    "tabs_after": harness.registry.tab_ids(),
                },
            )
            return
        if path == "/control/state":
            body = self._read_json_body()
            if body is None:
                return
            self._send_json(
                200,
                {
                    "ok": True,
                    "received": True,
                    "persisted": False,
                    "note": "page state reports are informational only; the harness model is server-side",
                },
            )
            return
        if path in STATIC_FILES or SPA_CONVERSATION_RE.match(path):
            self.close_connection = True
            self._error_method_not_allowed("GET, HEAD")
            return
        self.close_connection = True
        self._error(404, "not_found", f"no synthetic harness route for POST {path}")


# ----------------------------------------------------------------------- helpers
def _write_port_file(path: Path, port: int) -> None:
    """Write the bound port atomically (tmp file + os.replace)."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.tmp.{os.getpid()}")
    try:
        tmp.write_text(f"{port}\n", encoding="ascii")
        os.replace(tmp, path)
    finally:
        with contextlib.suppress(OSError):
            tmp.unlink()


def _remove_port_file(path: Path | None) -> None:
    if path is None:
        return
    with contextlib.suppress(OSError):
        Path(path).unlink()


@contextlib.contextmanager
def running_harness(
    *,
    port: int = 0,
    fixtures_dir: Path | str | None = None,
    web_dir: Path | str | None = None,
):
    """Start the harness in-process on a background thread; yields (harness, httpd, base_url)."""
    harness = Harness(fixtures_dir=fixtures_dir, web_dir=web_dir)
    httpd = harness.create_server(DEFAULT_HOST, port)
    thread = threading.Thread(
        target=httpd.serve_forever,
        kwargs={"poll_interval": 0.05},
        name="cca-synthetic-harness",
        daemon=True,
    )
    thread.start()
    base_url = f"http://{DEFAULT_HOST}:{httpd.server_address[1]}"
    try:
        yield harness, httpd, base_url
    finally:
        httpd.shutdown()
        thread.join(timeout=10)
        httpd.server_close()


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m harness",
        description=(
            "CCA synthetic chat harness: a fixture-only fake chat page plus deterministic "
            "control API on 127.0.0.1. No real data, no network, no telemetry."
        ),
    )
    parser.add_argument(
        "--port",
        type=int,
        default=DEFAULT_PORT,
        help=f"listen port on 127.0.0.1 (default {DEFAULT_PORT}; use 0 for an ephemeral port)",
    )
    parser.add_argument(
        "--port-file",
        type=Path,
        default=None,
        help="write the actual bound port to this path atomically (for automation); removed on clean shutdown",
    )
    parser.add_argument(
        "--root",
        type=Path,
        default=None,
        help="repository root used to locate tests/fixtures (default: auto-detected from this package)",
    )
    parser.add_argument(
        "--fixtures",
        type=Path,
        default=None,
        help="fixtures directory containing attachments/manifest.json (overrides --root)",
    )
    parser.add_argument(
        "--web-dir",
        type=Path,
        default=None,
        help="static page directory (default: tests/harness/web)",
    )
    parser.add_argument("--quiet", action="store_true", help="suppress the startup summary lines")
    parser.add_argument("--verbose", action="store_true", help="log every HTTP request to stderr")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_arg_parser().parse_args(argv)
    if args.port < 0 or args.port > 65535:
        print("error: --port must be 0..65535", file=sys.stderr)
        return 2
    fixtures_dir: Path | None = args.fixtures
    if fixtures_dir is None and args.root is not None:
        fixtures_dir = Path(args.root) / "tests" / "fixtures"
    harness = Harness(fixtures_dir=fixtures_dir, web_dir=args.web_dir)
    try:
        httpd = harness.create_server(DEFAULT_HOST, args.port)
    except OSError as exc:
        print(f"error: port_unavailable: {exc}", file=sys.stderr)
        return 2
    httpd.verbose = bool(args.verbose)
    actual_port = httpd.server_address[1]
    port_file: Path | None = args.port_file
    if port_file is not None:
        try:
            _write_port_file(port_file, actual_port)
        except OSError as exc:
            httpd.server_close()
            print(f"error: port_file_write_failed: {exc}", file=sys.stderr)
            return 2
    if not args.quiet:
        print(f"CCA synthetic harness ({SERVICE_NAME} {HARNESS_VERSION}) - fixture-only, no real data")
        print(f"listening on http://{DEFAULT_HOST}:{actual_port}")
        print(f"fake chat page: http://{DEFAULT_HOST}:{actual_port}/?tab={DEFAULT_TAB_ID}")
        print(f"control API:    POST http://{DEFAULT_HOST}:{actual_port}/control/command")
        print(f"health:         GET  http://{DEFAULT_HOST}:{actual_port}/health")
        if port_file is not None:
            print(f"port file:      {port_file} -> {actual_port}")
        if not harness.assets.available:
            print(
                "warning: fixtures/attachments/manifest.json not found; "
                "run: python tests/fixtures/generate.py",
                file=sys.stderr,
            )
        print("evidence: fixture_passed only - NOT proof of real ChatGPT compatibility")
        sys.stdout.flush()
    try:
        httpd.serve_forever(poll_interval=0.1)
    except KeyboardInterrupt:
        if not args.quiet:
            print("\nsynthetic harness stopping (KeyboardInterrupt)")
    finally:
        httpd.server_close()
        _remove_port_file(port_file)
    return 0


if __name__ == "__main__":  # pragma: no cover - covered via python -m harness
    sys.exit(main())
