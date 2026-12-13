"""Minimal stdlib HTTP server implementing API v1.

FastAPI/uvicorn are unavailable offline (docs/11 §7), so this module provides
the same contract on top of ``http.server.ThreadingHTTPServer``:

* loopback-only bind (``127.0.0.1``);
* strict ``Host`` and ``Origin`` validation, bearer auth, body size limits;
* JSON errors only, no stack traces, no request/body logging;
* one thread per request, single SQLite writer lock in the storage layer.
"""

from __future__ import annotations

import json
import secrets
import re
import shutil
import socket
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlsplit

from .. import SERVICE_VERSION, errors
from ..models.envelope import utc_now_iso
from ..service import ArchiveService
from ..viewer import (
    DEFAULT_LIMIT as VIEWER_DEFAULT_LIMIT,
    MAX_LIMIT as VIEWER_MAX_LIMIT,
    Viewer,
    ViewerError,
)
from . import routes
from .security import (
    ASSET_BODY_LIMIT,
    JSON_BODY_LIMIT,
    UPLOAD_CHUNK_BYTES,
    cors_headers,
    extract_bearer,
    preflight_headers,
    validate_host,
    validate_origin,
)

ROUTE_METHODS = {
    "/v1/health": ("GET",),
    "/v1/pair": ("POST",),
    "/v1/events": ("POST",),
    "/v1/catalog": ("POST",),
    "/v1/assets": ("POST",),
    "/v1/assets/lookup": ("GET",),
    "/v1/assets/sessions": ("POST",),
    "/v1/status": ("GET",),
}
#: Chunked upload session paths are dynamic: /v1/assets/sessions/<id>[/action].
_SESSION_PATH_RE = re.compile(
    r"^/v1/assets/sessions/(?P<session_id>[^/]+)(?:/(?P<action>chunks|complete))?$"
)
SESSION_ACTION_METHODS = {
    "chunks": ("POST",),
    "complete": ("POST",),
    None: ("DELETE",),
}
AUTH_EXEMPT_PATHS = frozenset({"/v1/health", "/v1/pair"})
_MAX_DRAIN_BYTES = 64 * 1024 * 1024
_READ_CHUNK = 64 * 1024
_SOCKET_TIMEOUT_SECONDS = 30
#: Read-only local web viewer (served on the same loopback port, no bearer auth).
VIEWER_STATIC_FILES = {
    "/viewer/diagram.html": ("diagram.html", "text/html; charset=utf-8"),
    "/viewer": ("viewer.html", "text/html; charset=utf-8"),
    "/viewer/": ("viewer.html", "text/html; charset=utf-8"),
    "/viewer/app.css": ("app.css", "text/css; charset=utf-8"),
    "/viewer/vendor/lucide-icons.js": ("vendor/lucide-icons.js", "text/javascript; charset=utf-8"),
    "/viewer/genui.js": ("genui.js", "text/javascript; charset=utf-8"),
    "/viewer/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/viewer/vendor/markdown-it.min.js": ("vendor/markdown-it.min.js", "text/javascript; charset=utf-8"),
    "/viewer/vendor/temml.min.js": ("vendor/temml.min.js", "text/javascript; charset=utf-8"),
    "/viewer/favicon.svg": ("favicon.svg", "image/svg+xml"),
}
_VIEWER_CACHE_HEADERS = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}


class _FileResponse:
    """A binary response streamed from disk by the request handler."""

    def __init__(
        self, path: Path, content_type: str, filename: str, size: int
    ) -> None:
        self.path = path
        self.content_type = content_type
        self.filename = filename
        self.size = size


class ArchiveHTTPServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(
        self, service: ArchiveService, host: str = "127.0.0.1", port: int = 0
    ) -> None:
        self.service = service
        self._thread: threading.Thread | None = None
        super().__init__((host, port), _CcaRequestHandler)

    @property
    def port(self) -> int:
        return int(self.server_address[1])

    @property
    def host(self) -> str:
        return str(self.server_address[0])

    def start_in_thread(self, name: str = "cca-http") -> threading.Thread:
        if self._thread is not None and self._thread.is_alive():
            return self._thread
        thread = threading.Thread(target=self.serve_forever, name=name, daemon=True)
        thread.start()
        self._thread = thread
        return thread

    def stop(self) -> None:
        if self._thread is not None:
            try:
                self.shutdown()
            except Exception:  # noqa: BLE001 - shutdown races are harmless
                pass
        try:
            self.server_close()
        except Exception:  # noqa: BLE001
            pass
        if self._thread is not None:
            self._thread.join(timeout=5)
        try:
            self.service.close()
        except Exception:  # noqa: BLE001
            pass
        router = getattr(self.service, "account_router", None)
        if router is not None:
            try:
                router.close()
            except Exception:  # noqa: BLE001
                pass

def create_server(
    root, host: str = "127.0.0.1", port: int = 0, *, multi_account: bool = False
) -> ArchiveHTTPServer:
    """Create a bound (not yet serving) server for an initialized archive root."""
    service = ArchiveService(root)
    try:
        if multi_account:
            from ..multi_account import AccountRouter

            service.account_router = AccountRouter(service)
        return ArchiveHTTPServer(service, host=host, port=port)
    except Exception:
        service.close()
        raise


class _CcaRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "cca"
    sys_version = ""

    # --- logging: never log request bodies / query values -----------------------
    def version_string(self) -> str:  # noqa: D401 - BaseHTTPRequestHandler hook
        return f"cca/{SERVICE_VERSION}"

    def log_message(self, format: str, *args) -> None:  # noqa: A002
        # Deliberately silent: no paths, tokens or content in logs.
        return

    def setup(self) -> None:
        super().setup()
        try:
            self.connection.settimeout(_SOCKET_TIMEOUT_SECONDS)
        except OSError:
            pass

    # --- HTTP methods -----------------------------------------------------------
    def do_GET(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
        self._safe_handle("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._safe_handle("POST")

    def do_OPTIONS(self) -> None:  # noqa: N802
        self._safe_handle("OPTIONS")

    def do_HEAD(self) -> None:  # noqa: N802
        self._safe_handle("HEAD")

    def do_PUT(self) -> None:  # noqa: N802
        self._safe_handle("PUT")

    def do_DELETE(self) -> None:  # noqa: N802
        self._safe_handle("DELETE")

    def do_PATCH(self) -> None:  # noqa: N802
        self._safe_handle("PATCH")

    # --- request handling -------------------------------------------------------
    def _safe_handle(self, method: str) -> None:
        self.close_connection = True
        extra_headers: dict[str, str] = {}
        status = 500
        payload = b""
        try:
            result = self._dispatch(method)
            if isinstance(result, _FileResponse):
                try:
                    self._write_file_response(result)
                except (BrokenPipeError, ConnectionResetError, TimeoutError):
                    return
                return
            status, payload, extra_headers = result
        except errors.ArchiveError as exc:
            status = exc.http_status
            payload = json.dumps(
                exc.to_http_payload(), ensure_ascii=True, sort_keys=True
            ).encode("utf-8")
            extra_headers = dict(exc.headers)
            if status == 401:
                extra_headers["WWW-Authenticate"] = "Bearer"
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            return
        except Exception:  # noqa: BLE001 - never leak details to the client
            status = 500
            payload = json.dumps(
                {"error": {"code": "internal_error", "message": "internal error"}},
                ensure_ascii=True,
                sort_keys=True,
            ).encode("utf-8")
            extra_headers = {}
            self._record_internal_error()
        finally:
            service = self.server.service
            router = getattr(service, "account_router", None)
            if router is None:
                service.db.close_thread_connection()
            else:
                router.close_thread_connections()
        try:
            self._write_response(status, payload, extra_headers)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            return

    def _dispatch(self, method: str) -> tuple[int, bytes, dict[str, str]] | _FileResponse:
        service: ArchiveService = self.server.service  # type: ignore[attr-defined]
        parsed = urlsplit(self.path)
        path = parsed.path
        query = parsed.query

        # Host / Origin guards apply to every request, including OPTIONS.
        validate_host(self.headers.get("Host"), self.server.port)  # type: ignore[attr-defined]
        origin = validate_origin(self.headers.get("Origin"))

        if method == "OPTIONS":
            if origin is None:
                raise errors.ArchiveError(errors.ORIGIN_REJECTED, http_status=403)
            return 204, b"", preflight_headers(origin)

        if path == "/favicon.ico":
            # Browsers sometimes probe the default icon path; the viewer page
            # declares /viewer/favicon.svg, so answer quietly.
            return 204, b"", {}

        if path == "/viewer" or path.startswith("/viewer/"):
            if method != "GET":
                error = errors.ArchiveError(
                    errors.METHOD_NOT_ALLOWED, http_status=405
                )
                error.headers = {"Allow": "GET"}
                raise error
            return self._serve_viewer(path, query, service)

        session_match = _SESSION_PATH_RE.match(path)
        allowed = ROUTE_METHODS.get(path)
        if allowed is None and session_match is not None:
            allowed = SESSION_ACTION_METHODS.get(session_match.group("action"))
        if allowed is None:
            raise errors.ArchiveError(errors.NOT_FOUND, http_status=404)
        if method not in allowed:
            error = errors.ArchiveError(errors.METHOD_NOT_ALLOWED, http_status=405)
            error.headers = {"Allow": ", ".join(allowed)}
            raise error

        pairing_row = None
        if path not in AUTH_EXEMPT_PATHS:
            token = extract_bearer(self.headers.get("Authorization"))
            if token is None:
                raise errors.ArchiveError(errors.UNAUTHORIZED, http_status=401)
            pairing_row = service.pairing.authenticate(token)
            if pairing_row is None:
                raise errors.ArchiveError(errors.UNAUTHORIZED, http_status=401)

        body = b""
        asset_length: int | None = None
        if method == "POST":
            if path == "/v1/assets":
                # Small-file convenience path; stream directly without buffering 64 MiB.
                asset_length = self._validate_content_length(ASSET_BODY_LIMIT)
            elif session_match is not None and session_match.group("action") == "chunks":
                body = self._read_body(UPLOAD_CHUNK_BYTES)
            else:
                body = self._read_body(JSON_BODY_LIMIT)

        if path == "/v1/health":
            payload = routes.route_health(service)
        elif path == "/v1/pair":
            payload = routes.route_pair(service, body)
        elif path == "/v1/events":
            payload = routes.route_events(service, pairing_row, body)
        elif path == "/v1/catalog":
            payload = routes.route_catalog(service, pairing_row, body)
        elif path == "/v1/assets/lookup":
            payload = routes.route_asset_lookup(service, pairing_row, query)
        elif path == "/v1/assets":
            payload = routes.route_assets(
                service,
                pairing_row,
                query,
                self.headers,
                self._stream_exact(asset_length or 0),
            )
        elif path == "/v1/assets/sessions":
            payload = routes.route_asset_session_create(service, pairing_row, body)
        elif session_match is not None:
            session_id = session_match.group("session_id")
            action = session_match.group("action")
            if action == "chunks":
                payload = routes.route_asset_session_chunk(
                    service, pairing_row, session_id, query, body
                )
            elif action == "complete":
                payload = routes.route_asset_session_complete(
                    service, pairing_row, session_id
                )
            else:
                payload = routes.route_asset_session_abandon(
                    service, pairing_row, session_id
                )
        else:  # /v1/status
            payload = routes.route_status(service, pairing_row)

        headers = {
            **cors_headers(origin),
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
        }
        return 200, json.dumps(payload, ensure_ascii=False).encode("utf-8"), headers

    # --- read-only local viewer -------------------------------------------------
    def _serve_viewer(
        self, path: str, query: str, service: ArchiveService
    ) -> tuple[int, bytes, dict[str, str]] | _FileResponse:
        """Serve the local read-only viewer (same loopback port, no bearer token).

        Only ``GET`` reaches this method. The viewer never modifies the archive;
        it serves static assets and JSON read from each account database.
        """
        viewer = Viewer(service.root.root)
        static = VIEWER_STATIC_FILES.get(path)
        if static is not None:
            name, content_type = static
            try:
                body = (viewer.web_dir / name).read_bytes()
                if name == "diagram.html":
                    nonce = secrets.token_hex(16)
                    for script in ("vendor/mermaid.min.js", "diagram.js"):
                        source = (viewer.web_dir / script).read_bytes()
                        body += f'<script nonce="{nonce}">'.encode() + source + b"\n</script>"
            except OSError:
                raise errors.ArchiveError(errors.NOT_FOUND, http_status=404)
            return 200, body, {
                "Content-Type": content_type,
                "Cache-Control": "no-cache",
                "X-Content-Type-Options": "nosniff",
                "Content-Security-Policy": (
                    f"sandbox allow-scripts; default-src 'none'; script-src 'nonce-{nonce}'; style-src 'unsafe-inline'; "
                    "frame-ancestors 'self'; base-uri 'none'; form-action 'none'"
                    if name == "diagram.html" else
                    "default-src 'self'; img-src 'self'; style-src 'self' 'unsafe-inline'; "
                    "script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
                ),
            }
        try:
            payload, file_response = self._viewer_api(viewer, path, query)
        except ViewerError as exc:
            body = json.dumps(
                exc.to_payload(), ensure_ascii=False, sort_keys=True
            ).encode("utf-8")
            return exc.http_status, body, {
                "Content-Type": "application/json; charset=utf-8",
                **_VIEWER_CACHE_HEADERS,
            }
        if file_response is not None:
            return file_response
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        return 200, body, {
            "Content-Type": "application/json; charset=utf-8",
            **_VIEWER_CACHE_HEADERS,
        }

    def _viewer_api(
        self, viewer: Viewer, path: str, query: str
    ) -> tuple[dict | None, _FileResponse | None]:
        parts = [part for part in path.split("/") if part]
        if parts[:3] != ["viewer", "api", "accounts"]:
            raise ViewerError("not_found", 404, "unknown viewer path")
        if len(parts) == 3:
            return {"accounts": viewer.accounts()}, None
        account_id = parts[3]
        params = parse_qs(query)
        if len(parts) == 5 and parts[4] == "conversations":
            limit = _viewer_int(params.get("limit", [None])[0], VIEWER_DEFAULT_LIMIT, 1, VIEWER_MAX_LIMIT)
            offset = _viewer_int(params.get("offset", [None])[0], 0, 0, 1_000_000)
            needle = params.get("q", [None])[0]
            return (
                viewer.conversations(
                    account_id, query=needle, limit=limit, offset=offset
                ),
                None,
            )
        if len(parts) == 6 and parts[4] == "conversations":
            return viewer.conversation(account_id, parts[5]), None
        if len(parts) == 6 and parts[4] == "assets":
            info = viewer.asset_file(account_id, parts[5])
            return None, _FileResponse(
                info["path"], info["mime"], info["filename"], info["size"]
            )
        raise ViewerError("not_found", 404, "unknown viewer path")

    def _write_file_response(self, response: _FileResponse) -> None:
        ascii_name = re.sub(r"[^A-Za-z0-9._-]", "_", response.filename) or "attachment"
        disposition = "attachment" if response.content_type == "application/octet-stream" else "inline"
        self.send_response(200)
        self.send_header("Content-Type", response.content_type)
        self.send_header("Content-Length", str(response.size))
        self.send_header(
            "Content-Disposition",
            f'{disposition}; filename="'
            + ascii_name
            + '"; filename*=UTF-8\'\''
            + quote(response.filename, safe=""),
        )
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Connection", "close")
        self.end_headers()
        with open(response.path, "rb") as handle:
            shutil.copyfileobj(handle, self.wfile, _READ_CHUNK)
        try:
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass

    # --- body helpers -----------------------------------------------------------
    def _validate_content_length(self, limit: int) -> int:
        if self.headers.get("Transfer-Encoding"):
            raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
        length_header = self.headers.get("Content-Length")
        if length_header is None:
            raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
        try:
            length = int(length_header)
        except (TypeError, ValueError):
            raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
        if length < 0:
            raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
        if length > limit:
            # Drain a bounded amount so the client can read the 413 instead of
            # hitting a TCP reset, then reject.
            if length <= _MAX_DRAIN_BYTES:
                self._discard(length)
            raise errors.ArchiveError(errors.PAYLOAD_TOO_LARGE, http_status=413)
        return length

    def _read_body(self, limit: int) -> bytes:
        return self._read_exact(self._validate_content_length(limit))

    def _stream_exact(self, length: int):
        remaining = length
        while remaining > 0:
            try:
                chunk = self.rfile.read(min(_READ_CHUNK, remaining))
            except (socket.timeout, TimeoutError):
                raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
            if not chunk:
                raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
            remaining -= len(chunk)
            yield chunk

    def _read_exact(self, length: int) -> bytes:
        chunks: list[bytes] = []
        remaining = length
        while remaining > 0:
            try:
                chunk = self.rfile.read(min(_READ_CHUNK, remaining))
            except (socket.timeout, TimeoutError):
                raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
            if not chunk:
                raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
            chunks.append(chunk)
            remaining -= len(chunk)
        return b"".join(chunks)

    def _discard(self, length: int) -> None:
        remaining = length
        while remaining > 0:
            try:
                chunk = self.rfile.read(min(_READ_CHUNK, remaining))
            except (socket.timeout, TimeoutError):
                return
            if not chunk:
                return
            remaining -= len(chunk)

    # --- response ---------------------------------------------------------------
    def _write_response(
        self, status: int, payload: bytes, extra_headers: dict[str, str]
    ) -> None:
        extra = dict(extra_headers or {})
        content_type = extra.pop("Content-Type", "application/json; charset=utf-8")
        self.send_response(status)
        if status != 204:
            self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Connection", "close")
        for key, value in extra.items():
            self.send_header(key, value)
        self.end_headers()
        if payload and status != 204:
            self.wfile.write(payload)
            try:
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass

    def send_error(self, code, message=None, explain=None) -> None:  # noqa: D401
        """JSON error for malformed HTTP requests (no HTML, no traceback)."""
        self.close_connection = True
        payload = json.dumps(
            {"error": {"code": "invalid_request", "message": "malformed HTTP request"}},
            ensure_ascii=True,
            sort_keys=True,
        ).encode("utf-8")
        try:
            self._write_response(int(code), payload, {})
        except (BrokenPipeError, ConnectionResetError):
            return

    def _record_internal_error(self) -> None:
        service = getattr(self.server, "service", None)
        if service is None:
            return
        try:
            from ..ingest.context import record_recent_error

            with service.db.writer() as conn:
                record_recent_error(
                    conn, component="http", error_code=errors.INTERNAL_ERROR
                )
        except Exception:  # noqa: BLE001
            pass


def _memory_chunks(data: bytes):
    for start in range(0, len(data), _READ_CHUNK):
        yield data[start : start + _READ_CHUNK]


def _viewer_int(value, default: int, minimum: int, maximum: int) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return default
    return max(minimum, min(parsed, maximum))


def serve_forever(server: ArchiveHTTPServer) -> None:
    try:
        server.serve_forever(poll_interval=0.2)
    finally:
        try:
            server.server_close()
        except Exception:  # noqa: BLE001
            pass
        try:
            server.service.close()
        except Exception:  # noqa: BLE001
            pass


def server_time() -> str:
    return utc_now_iso()
