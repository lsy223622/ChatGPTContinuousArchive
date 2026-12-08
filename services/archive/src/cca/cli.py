"""``cca`` command line interface.

Commands: ``init``, ``pair``, ``serve``, ``status``, ``verify``, ``render``,
``rebuild``, ``reorder``, ``asset-ingest`` (M1 contract §7, docs/09 §7).

Use ``python -m cca`` with ``PYTHONPATH=services/archive/src``.  All commands
accept ``--json-out PATH`` so Node integration tests never have to parse
Python stdout.  Human output never includes chat text, titles, filenames or
tokens; ``verify`` exits ``2`` when corruption/problems are found, other
failures exit ``1``.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import threading
import time
from pathlib import Path

from . import SERVICE_VERSION, errors
from .audit.verify import summarize_for_cli as summarize_verify
from .config import ArchiveRoot
from .ingest.order import reorder_all
from .jsonio import pretty_json_bytes
from .lifecycle import clean_stale_incoming, init_archive, require_archive
from .models.envelope import utc_now_iso
from .pairing import PairingService
from .paths import atomic_write_bytes
from .rebuild import rebuild_from_raw, summarize_for_cli as summarize_rebuild
from .service import ArchiveService
from .status import summarize_for_cli as summarize_status
from .storage.db import open_database


# --- helpers -------------------------------------------------------------------
def _write_json_out(path: str | None, payload: dict) -> None:
    if not path:
        return
    target = Path(path)
    atomic_write_bytes(target, pretty_json_bytes(payload))


def _write_text_atomic(path: str, text: str) -> None:
    atomic_write_bytes(Path(path), text.encode("utf-8"))


def _error(text: str) -> None:
    print(text, file=sys.stderr)


def _print_error(exc: errors.ArchiveError) -> None:
    _error(f"error: {exc.code}: {exc.message}")


def _status_json_payload(status: dict, root: ArchiveRoot) -> dict:
    return {"root": str(root.root), **status}


def _verify_exit_code(report: dict) -> int:
    return 0 if report.get("ok") else 2


# --- commands ------------------------------------------------------------------
def cmd_init(args) -> int:
    result = init_archive(args.root, force=bool(getattr(args, "force", False)))
    if result["created"]:
        print(f"Initialized CCA archive at {result['root']}")
    else:
        print(f"Archive already initialized at {result['root']} (data left untouched)")
    print(f"  archive_format_version: {result['archive_format_version']}")
    print(f"  schema_version: {result['schema_version']}")
    print(f"  service_version: {result['service_version']}")
    if result["pairing_code"]:
        print("")
        print(f"  Pairing code: {result['pairing_code']}")
        print(
            "  This one-time code is stored only as a hash; use it once from the "
            "extension pair dialog."
        )
        print(
            f"  Replace it with: cca pair --root {result['root']} --rotate"
        )
    elif result["pairing_code_pending"]:
        print("")
        print(
            "  A pairing code is already pending (raw code not recoverable). "
            f"Run `cca pair --root {result['root']} --rotate` to replace it."
        )
    print("")
    print(f"Next: cca serve --root {result['root']}")
    _write_json_out(args.json_out, result)
    return 0


def cmd_pair(args) -> int:
    archive = require_archive(args.root)
    database = open_database(archive.database_path)
    try:
        pairing = PairingService(archive, database)
        code_info = pairing.issue_code(rotate=args.rotate)
    finally:
        database.close_all()
    payload = {
        "root": str(archive.root),
        "pairing_code": code_info["pairing_code"],
        "pairing_code_used": False,
        "pairing_code_pending": False,
        "rotated": code_info["rotated"],
        "previous_code_used": code_info["previous_code_used"],
        "created_at": code_info["created_at"],
    }
    print(f"Pairing code: {payload['pairing_code']}")
    if payload["rotated"]:
        print("Replaced the previous pairing code (it can no longer be used).")
    else:
        print("New one-time pairing code created.")
    print(
        "Submit it once via POST /v1/pair from the extension background worker. "
        "It is stored only as a hash."
    )
    _write_json_out(args.json_out, payload)
    return 0


def cmd_serve(args) -> int:
    archive = require_archive(args.root)
    clean_stale_incoming(archive)
    from .api.server import create_server

    server = create_server(
        archive.root, host="127.0.0.1", port=args.port, multi_account=True
    )
    # The user-facing service keeps derived views current: accepted event
    # batches and completed asset uploads trigger incremental rendering, and a
    # background catch-up render refreshes views that existed before this
    # service start. CLI `render` remains available for manual recovery.
    router = getattr(server.service, "account_router", None)
    if router is not None:
        router.enable_async_rendering()
    else:
        server.service.enable_async_rendering()

    def _startup_render() -> None:
        try:
            router = getattr(server.service, "account_router", None)
            if router is not None:
                router.render_all()
            else:
                server.service.render_all()
        except Exception:  # noqa: BLE001 - serving must not fail on a view error
            pass

    threading.Thread(
        target=_startup_render, name="cca-startup-render", daemon=True
    ).start()
    port = server.port
    run_info = {
        "schema_version": 1,
        "host": "127.0.0.1",
        "port": port,
        "root": str(archive.root),
        "pid": os.getpid(),
        "service_version": SERVICE_VERSION,
        "archive_format_version": archive.read_format()["archive_format_version"],
        "started_at": utc_now_iso(),
    }
    port_file_written = False
    try:
        # Write ancillary state first: the port file is the readiness marker
        # polled by tests/integration scripts, so it is written last.
        try:
            _write_text_atomic(
                str(archive.server_state_path),
                json.dumps(run_info, ensure_ascii=True, sort_keys=True),
            )
        except OSError:
            pass
        _write_json_out(args.json_out, run_info)
        if args.port_file:
            _write_text_atomic(args.port_file, f"127.0.0.1:{port}\n")
            port_file_written = True
        print(f"CCA archive service listening on http://127.0.0.1:{port}")
        print(f"  archive root: {archive.root}")
        print(f"  local viewer: http://127.0.0.1:{port}/viewer (read-only, no token)")
        print("  bound to 127.0.0.1 only; bearer token required; Ctrl+C to stop")
        sys.stdout.flush()
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        print("Stopping archive service")
    finally:
        try:
            server.stop()
        except Exception:  # noqa: BLE001
            pass
        if port_file_written and args.port_file:
            try:
                os.unlink(args.port_file)
            except OSError:
                pass
        try:
            os.unlink(archive.server_state_path)
        except OSError:
            pass
    return 0


def cmd_status(args) -> int:
    service = ArchiveService(args.root)
    try:
        status = service.status()
    finally:
        service.close()
    for line in summarize_status(status):
        print(line)
    _write_json_out(args.json_out, _status_json_payload(status, service.root))
    return 0


def cmd_verify(args) -> int:
    service = ArchiveService(args.root)
    try:
        report = service.verify()
    finally:
        service.close()
    for line in summarize_verify(report):
        print(line)
    _write_json_out(args.json_out, {"root": str(service.root.root), **report})
    return _verify_exit_code(report)


def cmd_render(args) -> int:
    service = ArchiveService(args.root)
    try:
        rendered = service.render(args.conversation, mode=args.mode)
    finally:
        service.close()
    mode = getattr(args, "mode", "readable")
    output_dir = "views/markdown-history/" if mode == "history" else "views/markdown/"
    print(f"Rendered {len(rendered)} conversation view(s) under {output_dir}")
    for item in rendered:
        suffix = ""
        if mode == "readable":
            suffix = f" displayed={item.get('displayed_messages', '?')}"
        print(
            f"  {item['path']}  (nodes={item['message_nodes']}, "
            f"versions={item['message_versions']}, assets={item['asset_refs']}, "
            f"evidence={item['evidence']}{suffix})"
        )
    _write_json_out(
        args.json_out,
        {
            "root": str(service.root.root),
            "rendered": rendered,
            "count": len(rendered),
        },
    )
    return 0


def cmd_rebuild(args) -> int:
    report = rebuild_from_raw(
        args.root,
        output_db=args.output_db,
        apply=args.apply,
        force=args.force,
    )
    for line in summarize_rebuild(report):
        print(line)
    _write_json_out(args.json_out, {"root": str(ArchiveRoot(args.root).root), **report})
    return 0 if report.get("ok") else 2


def cmd_reorder(args) -> int:
    """Re-derive message order from the archived snapshot visibility lists."""
    roots = _reorder_roots(Path(args.root))
    total_conversations = 0
    total_changed = 0
    per_root: list[dict] = []
    for root in roots:
        service = ArchiveService(root)
        try:
            with service.db.writer() as conn:
                conversations, changed = reorder_all(conn, service.root)
        finally:
            service.close()
        total_conversations += conversations
        total_changed += changed
        per_root.append(
            {"root": str(root), "conversations": conversations, "reordered": changed}
        )
        print(
            f"  {root}: {conversations} conversations ({changed} reordered)"
        )
    payload = {
        "root": str(Path(args.root).resolve()),
        "conversations": total_conversations,
        "reordered_conversations": total_changed,
        "roots": per_root,
    }
    print(
        f"Re-derived message order for {total_conversations} conversations "
        f"({total_changed} conversations reordered)."
    )
    _write_json_out(args.json_out, payload)
    return 0


def _reorder_roots(root: Path) -> list[Path]:
    """Root plus every per-account root that holds an index database."""
    resolved = root.resolve()
    roots = [resolved]
    accounts_dir = resolved / "accounts"
    if accounts_dir.is_dir():
        for child in sorted(accounts_dir.iterdir()):
            if (child / "index" / "archive.sqlite3").is_file():
                roots.append(child)
    return roots


def cmd_asset_ingest(args) -> int:
    archive = require_archive(args.root)
    file_path = Path(args.file)
    if not file_path.is_file():
        raise errors.ArchiveError(
            errors.FILE_NOT_FOUND,
            "the input file for --file does not exist",
            exit_code=1,
        )
    service = ArchiveService(archive.root)
    try:
        result = service.assets.store_file(
            asset_ref_id=args.asset_ref, file_path=file_path
        )
    finally:
        service.close()
    payload = result.to_dict()
    print(f"Asset {result.asset_ref_id}: {result.status}")
    print(f"  blob_sha256: {result.blob_sha256}")
    print(f"  size_bytes: {result.size_bytes}")
    print(f"  duplicate_blob: {str(result.duplicate_blob).lower()}")
    print(f"  verified_at: {result.verified_at}")
    _write_json_out(args.json_out, {"root": str(archive.root), **payload})
    return 0


def cmd_assets_list(args) -> int:
    """Read-only local listing of asset references (ids for asset upload)."""
    service = ArchiveService(args.root)
    try:
        limit = max(1, min(int(args.limit), 1000))
        sql = (
            "SELECT id, asset_key, conversation_id, message_node_id, status, "
            "display_name, mime_hint, byte_size_hint, blob_sha256, last_error_code, "
            "created_at, updated_at FROM asset_refs"
        )
        params: tuple = ()
        if args.status:
            sql += " WHERE status = ?"
            params = (args.status,)
        sql += " ORDER BY created_at, id LIMIT ?"
        rows = service.db.query_all(sql, params + (limit + 1,))
        truncated = len(rows) > limit
        asset_refs = [
            {
                "id": row["id"],
                "asset_key": row["asset_key"],
                "conversation_id": row["conversation_id"],
                "message_node_id": row["message_node_id"],
                "status": row["status"],
                "display_name": row["display_name"],
                "mime_hint": row["mime_hint"],
                "byte_size_hint": row["byte_size_hint"],
                "blob_sha256": row["blob_sha256"],
                "last_error_code": row["last_error_code"],
                "created_at": row["created_at"],
                "updated_at": row["updated_at"],
            }
            for row in rows[:limit]
        ]
    finally:
        service.close()
    payload = {
        "root": str(service.root.root),
        "count": len(asset_refs),
        "truncated": truncated,
        "asset_refs": asset_refs,
    }
    if not asset_refs:
        print("No asset references recorded.")
    else:
        print(f"Asset references ({len(asset_refs)} shown"
              + (", truncated" if truncated else "") + "):")
        for entry in asset_refs:
            print(
                f"  {entry['id']}  {entry['status']:<16} "
                f"key={entry['asset_key']} "
                f"name={entry['display_name']!r} "
                f"bytes={entry['byte_size_hint']}"
            )
    _write_json_out(args.json_out, payload)
    return 0


# --- parser --------------------------------------------------------------------
def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="cca",
        description=(
            "ChatGPT Continuous Archive local archival service (M1). "
            "Run with PYTHONPATH=services/archive/src."
        ),
    )
    parser.add_argument(
        "--version", action="version", version=f"cca {SERVICE_VERSION}"
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    init = subparsers.add_parser(
        "init", help="create an archive root (idempotent) and issue the first pairing code"
    )
    init.add_argument("--root", required=True, help="archive root directory")
    init.add_argument(
        "--force",
        action="store_true",
        help="replace a pending pairing code with a fresh one (data is kept)",
    )
    init.add_argument("--json-out", help="write machine-readable JSON result here")
    init.set_defaults(func=cmd_init)

    pair = subparsers.add_parser(
        "pair", help="issue (or rotate) the one-time pairing code"
    )
    pair.add_argument("--root", required=True)
    pair.add_argument(
        "--rotate",
        action="store_true",
        help="replace an existing pending pairing code",
    )
    pair.add_argument("--json-out")
    pair.set_defaults(func=cmd_pair)

    serve = subparsers.add_parser(
        "serve", help="run the localhost HTTP API (127.0.0.1 only)"
    )
    serve.add_argument("--root", required=True)
    serve.add_argument(
        "--port", type=int, default=8765, help="TCP port; 0 selects an ephemeral port"
    )
    serve.add_argument(
        "--port-file",
        help="atomically write the bound '127.0.0.1:<port>' to this path",
    )
    serve.add_argument("--json-out", help="write bound server info JSON after bind")
    serve.set_defaults(func=cmd_serve)

    status = subparsers.add_parser("status", help="print archive counts/status")
    status.add_argument("--root", required=True)
    status.add_argument("--json-out")
    status.set_defaults(func=cmd_status)

    verify = subparsers.add_parser(
        "verify", help="offline integrity check of raw/index/blob (exit 2 on problems)"
    )
    verify.add_argument("--root", required=True)
    verify.add_argument("--json-out")
    verify.set_defaults(func=cmd_verify)

    render = subparsers.add_parser(
        "render",
        help="render readable Markdown (default) or full history Markdown",
    )
    render.add_argument("--root", required=True)
    render.add_argument(
        "--mode",
        choices=("readable", "history"),
        default="readable",
        help="readable=one recent version per logical message; history=all versions/debug data",
    )
    render.add_argument(
        "--conversation",
        help="render a single conversation (local id or source conversation ref)",
    )
    render.add_argument("--json-out")
    render.set_defaults(func=cmd_render)

    rebuild = subparsers.add_parser(
        "rebuild", help="rebuild the canonical index from raw events"
    )
    rebuild.add_argument("--root", required=True)
    rebuild.add_argument(
        "--output-db",
        help="write the rebuilt database here (default index/archive-rebuilt.sqlite3)",
    )
    rebuild.add_argument(
        "--apply",
        action="store_true",
        help="install the rebuilt database as index/archive.sqlite3 (stop serve first)",
    )
    rebuild.add_argument(
        "--force",
        action="store_true",
        help="overwrite an existing rebuild output path",
    )
    rebuild.add_argument("--json-out")
    rebuild.set_defaults(func=cmd_rebuild)

    reorder = subparsers.add_parser(
        "reorder",
        help="re-derive message order from archived snapshot visibility lists (offline repair)",
    )
    reorder.add_argument("--root", required=True)
    reorder.add_argument("--json-out")
    reorder.set_defaults(func=cmd_reorder)

    asset = subparsers.add_parser(
        "asset-ingest",
        help="ingest a local file for an existing asset reference (SHA-256 verified)",
    )
    asset.add_argument("--root", required=True)
    asset.add_argument("--asset-ref", required=True, dest="asset_ref")
    asset.add_argument("--file", required=True)
    asset.add_argument("--json-out")
    asset.set_defaults(func=cmd_asset_ingest)

    assets = subparsers.add_parser(
        "assets", help="local read-only asset reference queries"
    )
    assets_sub = assets.add_subparsers(dest="assets_command", required=True)
    assets_list = assets_sub.add_parser(
        "list",
        help="list asset_ref ids/status for local CLI or POST /v1/assets",
    )
    assets_list.add_argument("--root", required=True)
    assets_list.add_argument(
        "--status", help="only show references with this status (e.g. referenced_only)"
    )
    assets_list.add_argument(
        "--limit", type=int, default=200, help="maximum rows to show (bounded)"
    )
    assets_list.add_argument("--json-out")
    assets_list.set_defaults(func=cmd_assets_list)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    started = time.monotonic()
    try:
        return int(args.func(args))
    except errors.ArchiveError as exc:
        _print_error(exc)
        return exc.exit_code
    except KeyboardInterrupt:
        return 130
    except BrokenPipeError:
        return 1
    finally:
        _ = started


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
