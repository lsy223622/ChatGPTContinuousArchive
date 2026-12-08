"""Rebuild the canonical index from the immutable raw layer.

``rebuild`` replays raw events in deterministic order (``observed_at`` then
``event_id``) through the very same projection code used by live ingest, so
the resulting local IDs (UUIDv5) and counts match the original index.  It also
re-registers blob files on disk and restores verified asset bindings from
``state/asset-bindings.json`` (verified upload state is local operational
information, not derivable from event JSON, which never contains bytes).

The existing index is never modified in place unless ``apply=True``; then the
freshly built database is installed with ``os.replace`` (stop ``cca serve``
first).  Raw events are only read, never rewritten.
"""

from __future__ import annotations

import hashlib
import os
import secrets
import sqlite3
from pathlib import Path

from . import errors
from .assets import AssetService, register_existing_blob_files
from .config import ArchiveRoot
from .ingest.engine import IngestEngine
from .jsonio import JsonError, canonical_json_bytes, loads_strict
from .models.envelope import ParsedEvent, utc_now_iso, validate_event
from .paths import atomic_write_bytes, ensure_parent, long_path, remove_file_quietly
from .storage.blobs import BlobStore
from .storage.db import Database, initialize_database, open_database
from .storage.raw import RawEventStore

_COMPARE_TABLES = {
    "events": "SELECT event_id FROM events",
    "scopes": "SELECT id FROM scopes",
    "conversations": "SELECT id FROM conversations",
    "conversation_aliases": "SELECT scope_id || '|' || alias FROM conversation_aliases",
    "snapshots": "SELECT id FROM snapshots",
    "message_nodes": "SELECT id FROM message_nodes",
    "message_versions": "SELECT id FROM message_versions",
    "message_edges": (
        "SELECT conversation_id || '|' || parent_node_id || '|' || child_node_id "
        "FROM message_edges"
    ),
    "message_visibility": (
        "SELECT conversation_id || '|' || message_key FROM message_visibility"
    ),
    "blobs": "SELECT sha256 FROM blobs",
    "asset_refs": "SELECT id FROM asset_refs",
    "conversation_titles": (
        "SELECT conversation_id || '|' || observed_at || '|' || COALESCE(title,'') "
        "FROM conversation_titles"
    ),
}


def _iter_raw_events(root: ArchiveRoot) -> list[tuple[str, Path]]:
    events_dir = root.events_dir
    if not events_dir.is_dir():
        return []
    files: list[tuple[str, Path]] = []

    def on_walk_error(exc: OSError) -> None:
        raise errors.ArchiveError(errors.RAW_UNREADABLE) from exc

    for dirpath, _dirnames, filenames in os.walk(events_dir, onerror=on_walk_error):
        for filename in sorted(filenames):
            if not filename.endswith(".json"):
                continue
            absolute = Path(dirpath) / filename
            try:
                relative = root.relative_to_root(absolute)
            except errors.ArchiveError:
                relative = os.path.relpath(absolute, root.root).replace("\\", "/")
            files.append((relative, absolute))
    return sorted(files)


#: Tables whose ID sets decide whether a rebuild is considered equivalent.
#: ``message_visibility`` and ``conversation_titles`` are still compared and
#: reported, but only as differences: with equal ``observed_at`` milliseconds
#: their "latest observation wins" semantics depend on live arrival order,
#: while rebuild replays a deterministic sort.
_STRICT_COMPARE_TABLES = frozenset(_COMPARE_TABLES) - {
    "message_visibility",
    "conversation_titles",
}


def _table_ids(database: Database, sql: str):
    cursor = database.connection().execute(f"SELECT DISTINCT * FROM ({sql}) ORDER BY 1")
    for row in cursor:
        yield row[0]


def _compare_indexes(rebuilt: Database, current: Database) -> dict:
    differences = {}
    for table, sql in _COMPARE_TABLES.items():
        current_ids = _table_ids(current, sql)
        rebuilt_ids = _table_ids(rebuilt, sql)
        old = next(current_ids, None)
        new = next(rebuilt_ids, None)
        missing, extra = [], []
        missing_count = extra_count = 0
        while old is not None or new is not None:
            if new is None or (old is not None and old < new):
                missing_count += 1
                if len(missing) < 10:
                    missing.append(old)
                old = next(current_ids, None)
            elif old is None or new < old:
                extra_count += 1
                if len(extra) < 10:
                    extra.append(new)
                new = next(rebuilt_ids, None)
            else:
                old = next(current_ids, None)
                new = next(rebuilt_ids, None)
        if missing_count or extra_count:
            differences[table] = {
                "missing_in_rebuild": missing,
                "extra_in_rebuild": extra,
                "missing_count": missing_count,
                "extra_count": extra_count,
            }
    strict_differences = {
        table: diff
        for table, diff in differences.items()
        if table in _STRICT_COMPARE_TABLES
    }
    return {
        "available": True,
        "match": not strict_differences,
        "strict_tables": sorted(_STRICT_COMPARE_TABLES),
        "differences": differences,
    }


def _clean_sidecars(path: Path) -> None:
    for suffix in ("-wal", "-shm"):
        try:
            remove_file_quietly(Path(str(path) + suffix))
        except OSError:
            # Another process (e.g. a running ``cca serve``) still holds the
            # file; the later ``os.replace`` reports the actionable error.
            pass


def _read_event(path: Path) -> tuple[ParsedEvent, str, int]:
    try:
        with open(long_path(path), "rb") as handle:
            data = handle.read()
        validation = validate_event(loads_strict(data))
    except (OSError, JsonError) as exc:
        raise errors.ArchiveError(errors.RAW_UNREADABLE) from exc
    if not validation.ok or validation.event is None:
        code = validation.errors[0] if validation.errors else errors.INVALID_PAYLOAD
        raise errors.ArchiveError(code)
    return validation.event, hashlib.sha256(data).hexdigest(), len(data)


def rebuild_from_raw(
    root: str | Path,
    *,
    output_db: str | Path | None = None,
    apply: bool = False,
    force: bool = False,
) -> dict:
    archive = ArchiveRoot(root)
    archive.require_initialized()
    raw_store = RawEventStore(archive)
    blobs = BlobStore(archive)

    run_id = (
        "rebuild-" + utc_now_iso().replace("-", "").replace(":", "").replace(".", "")
        + "-" + secrets.token_hex(3)
    )
    started_at = utc_now_iso()
    errors_found: list[dict] = []

    # --- read + validate raw events ------------------------------------------
    replay_order = []
    seen_ids: dict[str, str] = {}
    for relative, absolute in _iter_raw_events(archive):
        try:
            event, digest, size = _read_event(absolute)
        except errors.ArchiveError as exc:
            errors_found.append({"code": exc.code, "detail": {"path": relative}})
            continue
        previous = seen_ids.get(event.event_id)
        if previous is not None:
            if previous != digest:
                errors_found.append(
                    {
                        "code": errors.EVENT_ID_CONFLICT_DETECTED,
                        "detail": {"path": relative},
                    }
                )
            continue
        seen_ids[event.event_id] = digest
        replay_order.append((event.observed_at_iso, event.event_id, relative, digest, event, size))

    if not replay_order and not errors_found:
        raise errors.ArchiveError(
            errors.NOTHING_TO_REBUILD,
            "no raw events were found under events/",
            exit_code=1,
        )
    replay_order.sort(key=lambda item: (item[0], item[1], item[2], item[3]))
    del seen_ids

    # --- choose output --------------------------------------------------------
    index_path = archive.database_path
    applying = bool(apply)
    if applying:
        final_output = index_path
        build_path = index_path.parent / f".rebuild-{secrets.token_hex(6)}.sqlite3"
    else:
        final_output = Path(output_db) if output_db else (
            archive.index_dir / "archive-rebuilt.sqlite3"
        )
        build_path = final_output
        if build_path.resolve() == index_path.resolve() or (
            build_path.exists() and index_path.exists() and build_path.samefile(index_path)
        ):
            raise errors.ArchiveError(
                errors.OUTPUT_EXISTS, "use --apply to replace the active index", exit_code=1
            )
        if build_path.exists() and not force:
            raise errors.ArchiveError(
                errors.OUTPUT_EXISTS,
                f"rebuild output already exists: {build_path} (use --force)",
                exit_code=1,
            )
        if build_path.exists() and force:
            remove_file_quietly(build_path)
            _clean_sidecars(build_path)
    ensure_parent(build_path)
    if build_path.exists():
        remove_file_quietly(build_path)
        _clean_sidecars(build_path)

    # --- replay ---------------------------------------------------------------
    database = initialize_database(build_path)
    replayed = 0
    try:
        engine = IngestEngine(archive, raw_store, database)
        batch_size = 500
        for start in range(0, len(replay_order), batch_size):
            chunk = replay_order[start : start + batch_size]
            try:
                with database.writer() as conn:
                    for _, _, relative, digest, event, size in chunk:
                        engine.replay_event(
                            conn,
                            event,
                            raw_relative_path=relative,
                            raw_sha256=digest,
                            raw_size=size,
                        )
                replayed += len(chunk)
            except (errors.ArchiveError, sqlite3.Error):
                for _, _, relative, digest, event, size in chunk:
                    try:
                        with database.writer() as conn:
                            engine.replay_event(
                                conn,
                                event,
                                raw_relative_path=relative,
                                raw_sha256=digest,
                                raw_size=size,
                            )
                        replayed += 1
                    except errors.ArchiveError as exc:
                        errors_found.append(
                            {"code": exc.code, "detail": {"path": relative}}
                        )
                    except sqlite3.Error:
                        errors_found.append(
                            {"code": errors.STORAGE_ERROR, "detail": {"path": relative}}
                        )
        registered_blobs = register_existing_blob_files(archive, database, blobs)
        asset_service = AssetService(archive, database, blobs)
        restored_bindings = asset_service.apply_bindings_after_rebuild(database)
        # Re-derive conversation order from the replayed snapshot evidence.
        from .ingest.order import reorder_all as _reorder_all

        with database.writer() as conn:
            ordered_conversations, reordered_messages = _reorder_all(conn, archive)
        if applying and not errors_found and index_path.is_file():
            current = open_database(index_path)
            try:
                pairing_rows = current.query_all(
                    "SELECT p.id, p.token_hash, p.client_name, p.account_scope, "
                    "p.scope_id, p.created_at, p.last_used_at, p.revoked_at, "
                    "s.label AS scope_label, s.created_at AS scope_created_at "
                    "FROM pairings p JOIN scopes s ON s.id = p.scope_id"
                )
                with database.writer() as conn:
                    for row in pairing_rows:
                        conn.execute(
                            "INSERT OR IGNORE INTO scopes (id, label, created_at) "
                            "VALUES (?, ?, ?)",
                            (row["scope_id"], row["scope_label"], row["scope_created_at"]),
                        )
                        conn.execute(
                            "INSERT OR IGNORE INTO pairings "
                            "(id, token_hash, client_name, account_scope, scope_id, "
                            "created_at, last_used_at, revoked_at) "
                            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                            (
                                row["id"],
                                row["token_hash"],
                                row["client_name"],
                                row["account_scope"],
                                row["scope_id"],
                                row["created_at"],
                                row["last_used_at"],
                                row["revoked_at"],
                            ),
                        )
            except sqlite3.Error:
                pass
            finally:
                current.close_all()
        rebuilt_counts = _counts(database)

        comparison: dict = {"available": False, "match": False, "differences": {}}
        if index_path.is_file() and not applying:
            current = open_database(index_path)
            try:
                comparison = _compare_indexes(database, current)
            except sqlite3.Error:
                errors_found.append({
                    "code": errors.STORAGE_ERROR,
                    "detail": {"path": archive.relative_to_root(index_path)},
                })
            finally:
                current.close_all()
    finally:
        try:
            database.connection().execute("PRAGMA wal_checkpoint(TRUNCATE)")
        except sqlite3.Error:
            pass
        database.close_all()
        _clean_sidecars(build_path)

    # --- optionally install the rebuilt index ---------------------------------
    installed = False
    if applying and errors_found:
        final_output = build_path
    elif applying:
        try:
            _clean_sidecars(index_path)
            os.replace(long_path(build_path), long_path(index_path))
            _clean_sidecars(index_path)
            installed = True
        except OSError as exc:
            raise errors.ArchiveError(
                errors.STORAGE_ERROR,
                "could not install the rebuilt index (stop `cca serve` first)",
                exit_code=1,
                detail={"cause": type(exc).__name__},
            ) from exc

    finished_at = utc_now_iso()
    ok = not errors_found
    if comparison.get("available") and not comparison.get("match"):
        ok = False
    report = {
        "run_id": run_id,
        "ok": ok,
        "started_at": started_at,
        "finished_at": finished_at,
        "raw_event_files": len(replay_order),
        "replayed_events": replayed,
        "applied": installed,
        "output_db": str(final_output),
        "errors": errors_found,
        "counts": rebuilt_counts,
        "registered_blobs": registered_blobs,
        "restored_asset_bindings": restored_bindings,
        "ordered_conversations": ordered_conversations,
        "reordered_messages": reordered_messages,
        "comparison": comparison,
        "evidence": "fixture_only",
    }

    # Persist a report next to the archive (derived, sanitized).
    try:
        relative = f"reports/{run_id}.json"
        payload = dict(report)
        payload["report_path"] = None
        absolute = archive.resolve_relative(relative)
        atomic_write_bytes(
            absolute, canonical_json_bytes(payload), tmp_dir=archive.incoming_dir
        )
        report["report_path"] = relative
    except OSError:
        report["report_path"] = None
    return report


def _counts(database: Database) -> dict:
    tables = [
        "scopes",
        "conversations",
        "conversation_titles",
        "conversation_aliases",
        "snapshots",
        "events",
        "message_nodes",
        "message_versions",
        "message_edges",
        "message_visibility",
        "blobs",
        "asset_refs",
    ]
    counts = {}
    for table in tables:
        try:
            counts[table] = int(database.scalar(f"SELECT COUNT(*) FROM {table}"))
        except sqlite3.Error:
            counts[table] = 0
    return counts


def summarize_for_cli(report: dict) -> list[str]:
    lines = [
        f"Rebuild {report['run_id']}: {'OK' if report['ok'] else 'FAILED'}",
        f"  raw events: {report['raw_event_files']} (replayed {report['replayed_events']})",
        "  counts: "
        + ", ".join(f"{name}={count}" for name, count in report["counts"].items()),
        f"  registered blobs: {report['registered_blobs']}; "
        f"restored asset bindings: {report['restored_asset_bindings']}",
        f"  output: {report['output_db']}"
        + (" (installed as index)" if report["applied"] else ""),
    ]
    comparison = report.get("comparison") or {}
    if comparison.get("available"):
        if comparison.get("match"):
            lines.append("  comparison with current index: IDs/counts match")
        else:
            lines.append("  comparison with current index: MISMATCH")
            for table, diff in comparison.get("differences", {}).items():
                lines.append(
                    f"    {table}: missing={diff['missing_count']} extra={diff['extra_count']}"
                )
    if report["errors"]:
        lines.append(f"  errors: {len(report['errors'])}")
        for entry in report["errors"][:10]:
            detail = entry.get("detail") or {}
            suffix = (
                " (" + ", ".join(f"{k}={v}" for k, v in detail.items()) + ")"
                if detail
                else ""
            )
            lines.append(f"    {entry['code']}{suffix}")
    if report.get("report_path"):
        lines.append(f"  report: {report['report_path']}")
    return lines
