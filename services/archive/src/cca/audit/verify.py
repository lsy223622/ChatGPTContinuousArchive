"""Offline integrity verification (``cca verify``, M1 contract §3, docs/07).

Checks performed, all read-only:

* ``archive_format.json`` is present and supported;
* SQLite ``quick_check`` and ``foreign_key_check`` pass;
* every raw event file parses, sits in the correct ``events/YYYY/MM`` path and
  matches the indexed SHA-256 / path; raw files without an index row are
  reported as recoverable warnings (crash window), indexed rows without a raw
  file are errors;
* every snapshot manifest matches its indexed SHA-256 and its referenced raw
  event; unindexed manifests are warnings;
* every blob file's SHA-256 is recomputed and must equal its content-address
  filename, its indexed size and its archive path; missing/corrupt blobs are
  errors and cause a non-zero CLI exit;
* asset references are consistent with the blob store: ``verified_blob`` needs
  a verified blob, ``referenced_only`` must have no blob, ``failed`` needs an
  error code;
* temporary upload files in ``incoming/`` and referenced-only assets are
  reported (referenced only is *not* backed up).

The report contains only codes, counts, internal IDs and relative paths; never
message text, titles, filenames or tokens.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
from dataclasses import dataclass, field
from pathlib import Path

from .. import ARCHIVE_FORMAT_VERSION, SCHEMA_VERSION, SERVICE_VERSION, errors
from ..config import ArchiveRoot
from ..ids import SHA256_RE
from ..jsonio import JsonError, canonical_json_bytes, loads_strict
from ..models.envelope import parse_observed_at, utc_now_iso
from ..paths import atomic_write_bytes
from ..storage.blobs import BlobStore
from ..storage.db import Database

MAX_LISTED_ISSUES = 200

_EVENT_PATH_RE = re.compile(r"^events/(\d{4})/(\d{2})/([A-Za-z0-9_-]{8,128})\.json$")


@dataclass
class CheckResult:
    name: str
    errors: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return not self.errors

    def to_dict(self) -> dict:
        return {
            "name": self.name,
            "ok": self.ok,
            "errors": list(self.errors),
            "warnings": list(self.warnings),
        }


class _Report:
    def __init__(self) -> None:
        self.checks: list[CheckResult] = []
        self.errors: list[dict] = []
        self.warnings: list[dict] = []
        self.counts: dict = {}

    def check(self, name: str) -> CheckResult:
        result = CheckResult(name=name)
        self.checks.append(result)
        return result

    def error(self, result: CheckResult, code: str, *, detail: dict | None = None) -> None:
        if len(self.errors) < MAX_LISTED_ISSUES:
            self.errors.append({"code": code, "check": result.name, "detail": detail or {}})
        result.errors.append(code)

    def warning(
        self, result: CheckResult, code: str, *, detail: dict | None = None
    ) -> None:
        if len(self.warnings) < MAX_LISTED_ISSUES:
            self.warnings.append(
                {"code": code, "check": result.name, "detail": detail or {}}
            )
        result.warnings.append(code)

    @property
    def ok(self) -> bool:
        return not self.errors


class Auditor:
    def __init__(self, root: ArchiveRoot, database: Database, blobs: BlobStore) -> None:
        self.root = root
        self.db = database
        self.blobs = blobs

    # --- entry point ------------------------------------------------------------
    def run(self, *, run_id: str | None = None, write_report: bool = True) -> dict:
        started_at = utc_now_iso()
        run_id = run_id or (
            "verify-" + started_at.replace("-", "").replace(":", "").replace(".", "")
            + "-" + secrets.token_hex(3)
        )
        report = _Report()
        archive_format: dict = {}
        format_check = report.check("archive_format")
        try:
            archive_format = self.root.read_format()
            if archive_format.get("archive_format_version") != ARCHIVE_FORMAT_VERSION:
                report.error(format_check, errors.ARCHIVE_FORMAT_UNSUPPORTED)
        except errors.ArchiveError as exc:
            report.error(format_check, exc.code)

        if not self.root.database_path.is_file():
            db_check = report.check("database")
            report.error(db_check, errors.ARCHIVE_NOT_INITIALIZED)
            return self._finalize(
                report, run_id=run_id, started_at=started_at,
                archive_format=archive_format, write_report=write_report,
            )

        database_ok = self._check_database(report)
        if database_ok:
            try:
                event_hashes = self._check_raw_events(report)
                self._check_snapshots(report, event_hashes)
                blob_hashes = self._check_blobs(report)
                self._check_assets(report, blob_hashes)
            except Exception:  # noqa: BLE001 - unreadable index must not crash verify
                report.error(
                    report.check("database_checks_skipped"),
                    errors.DB_UNAVAILABLE,
                )
        else:
            report.warning(
                report.check("database_checks_skipped"), errors.DB_UNAVAILABLE
            )
        self._check_incoming(report)
        if database_ok:
            self._check_unknown_event_types(report)
        return self._finalize(
            report, run_id=run_id, started_at=started_at,
            archive_format=archive_format, write_report=write_report,
        )

    # --- individual checks ------------------------------------------------------
    def _check_database(self, report: _Report) -> bool:
        result = report.check("database")
        try:
            quick = self.db.query_all("PRAGMA quick_check")
            values = [str(row[0]) for row in quick]
            if values != ["ok"]:
                report.error(result, errors.DB_INTEGRITY_FAILED, detail={"rows": len(values)})
                return False
            fk_rows = self.db.query_all("PRAGMA foreign_key_check")
            if fk_rows:
                report.error(
                    result, errors.DB_INTEGRITY_FAILED, detail={"foreign_keys": len(fk_rows)}
                )
                return False
            return True
        except Exception:  # noqa: BLE001 - any exception means we cannot trust the DB
            report.error(result, errors.DB_INTEGRITY_FAILED)
            return False

    def _check_raw_events(self, report: _Report) -> dict[str, dict]:
        result = report.check("raw_events")
        hashes: dict[str, dict] = {}
        indexed: dict[str, dict] = {}
        for row in self.db.query_all("SELECT * FROM events"):
            indexed[row["event_id"]] = {
                "raw_path": row["raw_path"],
                "raw_sha256": row["raw_sha256"],
            }

        events_dir = self.root.events_dir
        files: list[tuple[str, os.PathLike]] = []
        if events_dir.is_dir():
            for dirpath, _dirnames, filenames in os.walk(events_dir):
                for filename in sorted(filenames):
                    absolute = os.path.join(dirpath, filename)
                    try:
                        relative = self.root.relative_to_root(Path(absolute))
                    except errors.ArchiveError:
                        report.error(result, errors.RAW_UNEXPECTED_FILE)
                        continue
                    files.append((relative, absolute))

        seen_ids: dict[str, str] = {}
        for relative, absolute in sorted(files):
            match = _EVENT_PATH_RE.match(relative)
            if not match:
                report.warning(result, errors.RAW_UNEXPECTED_FILE, detail={"path": relative})
                continue
            year, month, file_event_id = match.groups()
            try:
                with open(absolute, "rb") as handle:
                    data = handle.read()
            except OSError:
                report.error(result, errors.RAW_UNREADABLE, detail={"path": relative})
                continue
            digest = hashlib.sha256(data).hexdigest()
            try:
                parsed = loads_strict(data)
            except JsonError:
                report.error(result, errors.RAW_UNREADABLE, detail={"path": relative})
                continue
            if not isinstance(parsed, dict):
                report.error(result, errors.RAW_UNREADABLE, detail={"path": relative})
                continue
            envelope_event_id = parsed.get("event_id")
            if envelope_event_id != file_event_id:
                report.error(
                    result,
                    errors.EVENT_ID_CONFLICT_DETECTED,
                    detail={"path": relative},
                )
                continue
            observed = parse_observed_at(parsed.get("observed_at"))
            if observed is None:
                report.error(result, errors.RAW_UNREADABLE, detail={"path": relative})
                continue
            if (f"{observed.year:04d}", f"{observed.month:02d}") != (year, month):
                report.warning(
                    result, errors.RAW_PATH_MISMATCH, detail={"path": relative}
                )
            previous = seen_ids.get(file_event_id)
            if previous is not None:
                if previous != digest:
                    report.error(
                        result,
                        errors.EVENT_ID_CONFLICT_DETECTED,
                        detail={"path": relative},
                    )
                else:
                    report.warning(
                        result, errors.DUPLICATE_RAW_FILE, detail={"path": relative}
                    )
            else:
                seen_ids[file_event_id] = digest
            hashes[file_event_id] = {
                "relative": relative,
                "sha256": digest,
                "size": len(data),
            }
            row = indexed.get(file_event_id)
            if row is None:
                report.warning(
                    result, errors.RAW_NOT_INDEXED, detail={"path": relative}
                )
                continue
            if row["raw_sha256"] != digest:
                report.error(
                    result, errors.RAW_HASH_MISMATCH, detail={"path": relative}
                )
                continue
            if row["raw_path"] != relative:
                report.warning(
                    result, errors.RAW_PATH_MISMATCH, detail={"path": relative}
                )

        for event_id, row in indexed.items():
            info = hashes.get(event_id)
            if info is None:
                report.error(result, errors.RAW_MISSING, detail={"event_id": event_id})
                continue
            if row["raw_sha256"] != info["sha256"]:
                report.error(
                    result, errors.RAW_HASH_MISMATCH, detail={"event_id": event_id}
                )
        report.counts["raw_event_files"] = len(files)
        report.counts["indexed_events"] = len(indexed)
        return hashes

    def _check_snapshots(self, report: _Report, event_hashes: dict[str, dict]) -> None:
        result = report.check("snapshots")
        db_rows = self.db.query_all("SELECT * FROM snapshots")
        indexed_paths = set()
        for row in db_rows:
            indexed_paths.add(row["manifest_path"])
            manifest_path = self.root.resolve_relative(row["manifest_path"])
            if not manifest_path.is_file():
                report.error(
                    result,
                    errors.SNAPSHOT_MANIFEST_MISSING,
                    detail={"snapshot_id": row["id"]},
                )
                continue
            try:
                with open(manifest_path, "rb") as handle:
                    data = handle.read()
            except OSError:
                report.error(
                    result,
                    errors.SNAPSHOT_MANIFEST_MISSING,
                    detail={"snapshot_id": row["id"]},
                )
                continue
            digest = hashlib.sha256(data).hexdigest()
            if digest != row["manifest_sha256"]:
                report.error(
                    result,
                    errors.SNAPSHOT_MANIFEST_MISMATCH,
                    detail={"snapshot_id": row["id"]},
                )
            raw_info = event_hashes.get(row["event_id"])
            if raw_info is None:
                report.error(
                    result,
                    errors.RAW_MISSING,
                    detail={"snapshot_id": row["id"]},
                )
            elif raw_info["sha256"] != row["sha256"]:
                report.error(
                    result,
                    errors.SNAPSHOT_MANIFEST_MISMATCH,
                    detail={"snapshot_id": row["id"]},
                )
            if raw_info is not None and raw_info["relative"] != row["raw_path"]:
                report.warning(
                    result,
                    errors.RAW_PATH_MISMATCH,
                    detail={"snapshot_id": row["id"]},
                )

        manifest_files = 0
        snapshots_dir = self.root.snapshots_dir
        if snapshots_dir.is_dir():
            for dirpath, _dirnames, filenames in os.walk(snapshots_dir):
                for filename in sorted(filenames):
                    absolute = os.path.join(dirpath, filename)
                    try:
                        relative = self.root.relative_to_root(
                            Path(absolute)
                        )
                    except errors.ArchiveError:
                        continue
                    manifest_files += 1
                    if relative not in indexed_paths:
                        report.warning(
                            result, errors.ORPHAN_SNAPSHOT, detail={"path": relative}
                        )
                        continue
                    try:
                        with open(absolute, "rb") as handle:
                            parsed = loads_strict(handle.read())
                    except (OSError, JsonError):
                        report.error(
                            result,
                            errors.SNAPSHOT_MANIFEST_MISMATCH,
                            detail={"path": relative},
                        )
                        continue
                    if not isinstance(parsed, dict):
                        report.error(
                            result,
                            errors.SNAPSHOT_MANIFEST_MISMATCH,
                            detail={"path": relative},
                        )
        report.counts["snapshot_manifests"] = manifest_files
        report.counts["indexed_snapshots"] = len(db_rows)

    def _check_blobs(self, report: _Report) -> dict[str, dict]:
        result = report.check("blobs")
        db_rows = {row["sha256"]: row for row in self.db.query_all("SELECT * FROM blobs")}
        files: dict[str, dict] = {}
        for relative, absolute in self.blobs.iter_blob_files():
            name = absolute.name
            parent = absolute.parent.name
            if not SHA256_RE.match(name):
                report.error(result, errors.BLOB_CORRUPT, detail={"path": relative})
                continue
            if name[:2] != parent:
                report.error(result, errors.BLOB_PATH_MISMATCH, detail={"path": relative})
            try:
                verified = self.blobs.verify(name)
            except OSError:
                report.error(result, errors.BLOB_CORRUPT, detail={"path": relative})
                continue
            if verified is None or not verified.ok:
                report.error(result, errors.BLOB_CORRUPT, detail={"path": relative})
                continue
            files[name] = {
                "relative": relative,
                "size": verified.size_bytes,
                "sha256": verified.actual_sha256,
            }
            row = db_rows.get(name)
            if row is None:
                report.warning(result, errors.BLOB_UNINDEXED, detail={"sha256": name})
                continue
            if int(row["size_bytes"]) != verified.size_bytes:
                report.error(
                    result, errors.BLOB_SIZE_MISMATCH, detail={"sha256": name}
                )
            if row["blob_path"] != relative:
                report.warning(
                    result, errors.BLOB_PATH_MISMATCH, detail={"sha256": name}
                )
        for digest, row in db_rows.items():
            if digest not in files:
                report.error(result, errors.BLOB_MISSING, detail={"sha256": digest})
        report.counts["blob_files"] = len(files)
        report.counts["indexed_blobs"] = len(db_rows)
        return files

    def _check_assets(self, report: _Report, blob_hashes: dict[str, dict]) -> None:
        result = report.check("asset_refs")
        status_counts: dict[str, int] = {}
        for row in self.db.query_all("SELECT * FROM asset_refs"):
            status = row["status"]
            status_counts[status] = status_counts.get(status, 0) + 1
            if status == "verified_blob":
                digest = row["blob_sha256"]
                if not isinstance(digest, str) or digest not in blob_hashes:
                    report.error(
                        result,
                        errors.ASSET_REF_INCONSISTENT,
                        detail={"asset_ref_id": row["id"]},
                    )
                elif row["last_error_code"] is not None:
                    # A verified blob with a stale error code is confusing but
                    # not data loss; surface it as a warning.
                    report.warning(
                        result,
                        errors.ASSET_REF_INCONSISTENT,
                        detail={"asset_ref_id": row["id"]},
                    )
            elif status == "referenced_only":
                if row["blob_sha256"] is not None:
                    report.error(
                        result,
                        errors.ASSET_REF_INCONSISTENT,
                        detail={"asset_ref_id": row["id"]},
                    )
            elif status == "failed":
                if not row["last_error_code"]:
                    report.error(
                        result,
                        errors.ASSET_REF_INCONSISTENT,
                        detail={"asset_ref_id": row["id"]},
                    )
        referenced_only = status_counts.get("referenced_only", 0)
        if referenced_only:
            report.warning(
                result,
                errors.REFERENCES_NOT_BACKED_UP,
                detail={"count": referenced_only},
            )
        report.counts["asset_refs"] = status_counts

    def _check_incoming(self, report: _Report) -> None:
        result = report.check("incoming")
        temp_files = self.blobs.iter_incoming_temp_files()
        if temp_files:
            report.warning(
                result,
                errors.INCOMING_TEMP_PRESENT,
                detail={"count": len(temp_files)},
            )
        report.counts["incoming_temp_files"] = len(temp_files)

    def _check_unknown_event_types(self, report: _Report) -> None:
        result = report.check("event_types")
        rows = self.db.query_all(
            "SELECT event_type, COUNT(*) AS n FROM events "
            "WHERE event_type NOT IN ('conversation_observed','message_observed',"
            "'asset_referenced') GROUP BY event_type"
        )
        if rows:
            report.warning(
                result,
                errors.UNKNOWN_EVENT_TYPES_PRESENT,
                detail={"event_types": sorted(row["event_type"] for row in rows)},
            )

    # --- report -----------------------------------------------------------------
    def _finalize(
        self,
        report: _Report,
        *,
        run_id: str,
        started_at: str,
        archive_format: dict,
        write_report: bool,
    ) -> dict:
        finished_at = utc_now_iso()
        payload = {
            "run_id": run_id,
            "ok": report.ok,
            "service_version": SERVICE_VERSION,
            "schema_version": SCHEMA_VERSION,
            "archive_format_version": archive_format.get("archive_format_version"),
            "started_at": started_at,
            "finished_at": finished_at,
            "checks": [check.to_dict() for check in report.checks],
            "errors": report.errors,
            "warnings": report.warnings,
            "counts": dict(sorted(report.counts.items())),
            "evidence": "fixture_only",
            "notes": [
                "referenced_only assets are references, not backed-up bytes",
                "visible_dom_only evidence is never a complete conversation tree",
            ],
            "report_path": None,
        }
        if write_report:
            relative = f"reports/{run_id}.json"
            try:
                absolute = self.root.resolve_relative(relative)
                atomic_write_bytes(
                    absolute,
                    canonical_json_bytes(payload),
                    tmp_dir=self.root.incoming_dir,
                )
                payload["report_path"] = relative
            except OSError:
                payload["report_path"] = None
        return payload


def summarize_for_cli(report: dict) -> list[str]:
    lines = [
        f"Verify {report['run_id']}: {'OK' if report['ok'] else 'FAILED'}",
    ]
    counts = report.get("counts", {})
    if counts:
        lines.append(
            "  raw events: {raw_event_files} files / {indexed_events} indexed; "
            "snapshots: {snapshot_manifests}/{indexed_snapshots}; "
            "blobs: {blob_files}/{indexed_blobs}; incoming temp: {incoming_temp_files}".format(
                raw_event_files=counts.get("raw_event_files", 0),
                indexed_events=counts.get("indexed_events", 0),
                snapshot_manifests=counts.get("snapshot_manifests", 0),
                indexed_snapshots=counts.get("indexed_snapshots", 0),
                blob_files=counts.get("blob_files", 0),
                indexed_blobs=counts.get("indexed_blobs", 0),
                incoming_temp_files=counts.get("incoming_temp_files", 0),
            )
        )
    if report["errors"]:
        lines.append(f"  errors: {len(report['errors'])}")
        for entry in report["errors"][:10]:
            detail = entry.get("detail") or {}
            suffix = ""
            if detail:
                suffix = " (" + ", ".join(f"{k}={v}" for k, v in detail.items()) + ")"
            lines.append(f"    {entry['code']}{suffix}")
    if report["warnings"]:
        lines.append(f"  warnings: {len(report['warnings'])}")
        for entry in report["warnings"][:10]:
            detail = entry.get("detail") or {}
            suffix = ""
            if detail:
                suffix = " (" + ", ".join(f"{k}={v}" for k, v in detail.items()) + ")"
            lines.append(f"    {entry['code']}{suffix}")
    if report.get("report_path"):
        lines.append(f"  report: {report['report_path']}")
    return lines
