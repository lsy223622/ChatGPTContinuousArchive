"""Multi-account archive routing for the local service.

The control/legacy root keeps pairings and the existing single-account data.
Each distinct ChatGPT account is mapped to its own initialized archive root
under ``<control>/accounts/<sha256(account_scope)[:16]>``.  A paired client is
authenticated by the control root, while event/asset requests are routed by the
account scope carried in the event (or the asset's owning root).

The raw account identifier is kept only in the local routing state, never in
directory names.  Account scope values are already validated by the event
envelope (and are the extension's hashed ``chatgpt-account-id``).
"""

from __future__ import annotations

import hashlib
import json
import threading
from pathlib import Path

from .config import ArchiveRoot
from .lifecycle import init_archive
from .models.envelope import utc_now_iso
from .paths import atomic_write_bytes
from .service import ArchiveService

LEGACY_SCOPE = "local-profile-1"
ACCOUNT_STATE_VERSION = 1


class AccountRouter:
    def __init__(self, controller: ArchiveService) -> None:
        self.controller = controller
        self.control_root = controller.root.root
        self.accounts_dir = self.control_root / "accounts"
        self.state_path = self.control_root / "state" / "accounts.json"
        self._services: dict[str, ArchiveService] = {}
        self._lock = threading.RLock()
        self._async_rendering = False
        self.controller.auto_render = True
        # A multi-account service intentionally allows the one-time code to be
        # used by several browser profiles.  The code can be rotated locally
        # with `cca pair --rotate`; this is localhost-only convenience, not a
        # remote multi-tenant deployment.
        self.controller.pairing.allow_reuse = True
        self._load_accounts()

    # --- account mapping -------------------------------------------------------
    def _load_accounts(self) -> dict:
        try:
            text = self.state_path.read_text("utf-8")
        except FileNotFoundError:
            return {"schema_version": ACCOUNT_STATE_VERSION, "accounts": {}}
        try:
            data = json.loads(text)
        except ValueError:
            return {"schema_version": ACCOUNT_STATE_VERSION, "accounts": {}}
        if not isinstance(data, dict) or not isinstance(data.get("accounts"), dict):
            return {"schema_version": ACCOUNT_STATE_VERSION, "accounts": {}}
        return data

    def _write_accounts(self, data: dict) -> None:
        data["schema_version"] = ACCOUNT_STATE_VERSION
        data["updated_at"] = utc_now_iso()
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_bytes(
            self.state_path,
            json.dumps(data, ensure_ascii=True, sort_keys=True).encode("utf-8"),
        )

    @staticmethod
    def _directory_key(account_scope: str) -> str:
        return hashlib.sha256(account_scope.encode("utf-8")).hexdigest()[:16]

    def _root_for_scope(self, account_scope: str) -> Path | None:
        with self._lock:
            data = self._load_accounts()
        entry = data["accounts"].get(account_scope)
        if isinstance(entry, dict) and isinstance(entry.get("root"), str):
            candidate = (self.control_root / entry["root"]).resolve()
            if candidate != self.control_root and self.control_root not in candidate.parents:
                return None
            return candidate
        if not account_scope or account_scope == LEGACY_SCOPE:
            return self.control_root
        # Legacy/profile labels without a page account id stay in the control
        # root.  Real ChatGPT account scopes are hashed `acct-...` values and
        # get per-account roots.
        if account_scope.startswith("local-profile"):
            return self.control_root
        return None

    def _asset_scope(self, account_scope: str) -> str:
        with self._lock:
            entry = self._load_accounts()["accounts"].get(account_scope)
        if isinstance(entry, dict) and isinstance(entry.get("legacy_scope"), str):
            return entry["legacy_scope"]
        return account_scope

    def service_for_scope(self, account_scope: str) -> ArchiveService:
        with self._lock:
            existing = self._services.get(account_scope)
            if existing is not None:
                return existing
            data = self._load_accounts()
            # Upgrade the existing single-account archive in place: the first
            # real page account claims the control root and its existing scope.
            # This preserves old history and avoids duplicate scopes. New
            # accounts still get an independent directory.
            if (
                not data["accounts"]
                and account_scope.startswith("acct-")
                and int(self.controller.db.scalar("SELECT COUNT(*) FROM conversations") or 0) > 0
            ):
                legacy = self.controller.db.query_one(
                    "SELECT label FROM scopes ORDER BY created_at, id LIMIT 1"
                )
                if legacy is not None:
                    data["accounts"][account_scope] = {
                        "root": ".",
                        "legacy_scope": legacy["label"],
                        "created_at": utc_now_iso(),
                    }
                    self._write_accounts(data)
            root = self._root_for_scope(account_scope)
            if root is None:
                root = self.accounts_dir / self._directory_key(account_scope)
                data = self._load_accounts()
                data["accounts"][account_scope] = {
                    "root": root.relative_to(self.control_root).as_posix(),
                    "created_at": utc_now_iso(),
                }
                self._write_accounts(data)
            if root == self.control_root:
                service = self.controller
            else:
                if not root.is_dir():
                    init_archive(str(root))
                service = ArchiveService(root)
            service.auto_render = True
            if self._async_rendering:
                service.enable_async_rendering()
            self._services[account_scope] = service
            return service

    def known_services(self) -> list[ArchiveService]:
        with self._lock:
            data = self._load_accounts()
            for scope in data["accounts"]:
                try:
                    self.service_for_scope(scope)
                except Exception:  # noqa: BLE001 - one bad account must not hide others
                    continue
            result = [self.controller]
            seen = {self.controller.root.root}
            for service in self._services.values():
                if service.root.root in seen:
                    continue
                seen.add(service.root.root)
                result.append(service)
            return result

    # --- routed ingest ---------------------------------------------------------
    def ingest_events(self, events: list[object], pairing_row) -> list[object]:
        grouped: dict[str, list[tuple[int, object]]] = {}
        for index, event in enumerate(events):
            if not isinstance(event, dict):
                raise ValueError("validated events must be dicts")
            scope = event.get("account_scope")
            if not isinstance(scope, str) or not scope:
                raise ValueError("validated events must carry account_scope")
            grouped.setdefault(scope, []).append((index, event))
        results: list[object | None] = [None] * len(events)
        for scope, indexed_events in grouped.items():
            service = self.service_for_scope(scope)
            effective_scope = self._asset_scope(scope)
            batch = []
            for _, raw_event in indexed_events:
                event = dict(raw_event)
                if effective_scope != scope:
                    event["account_scope"] = effective_scope
                batch.append(event)
            batch_results = service.ingest.ingest_batch(
                batch, expected_scope=effective_scope
            )
            for (index, _), result in zip(indexed_events, batch_results):
                results[index] = result
            try:
                service.render_after_events(
                    [
                        event.get("event_id")
                        for event in batch
                        if isinstance(event.get("event_id"), str)
                    ]
                )
            except Exception:  # noqa: BLE001 - derived view failure must not fail ingest
                pass
        return [result for result in results if result is not None]

    # --- routed assets ---------------------------------------------------------
    def _asset_owner(self, asset_ref_id: str) -> ArchiveService | None:
        for service in self.known_services():
            row = service.db.query_one(
                "SELECT id FROM asset_refs WHERE id = ?", (asset_ref_id,)
            )
            if row is not None:
                return service
        return None

    def lookup_asset(self, asset_key: str, account_scope: str | None = None) -> dict | None:
        if account_scope is not None:
            if self._root_for_scope(account_scope) is None:
                return None
            services = [self.service_for_scope(account_scope)]
            query_scope = self._asset_scope(account_scope)
        else:
            services = self.known_services()
            query_scope = None
        for service in services:
            row = service.db.query_one(
                "SELECT a.id, a.status, a.blob_sha256 FROM asset_refs a "
                "JOIN scopes s ON s.id = a.scope_id "
                "WHERE a.asset_key = ? AND (? IS NULL OR s.label = ?) "
                "ORDER BY a.created_at, a.id LIMIT 1",
                (asset_key, query_scope, query_scope),
            )
            if row is not None:
                return {
                    "schema_version": 1,
                    "asset_ref_id": row["id"],
                    "status": row["status"],
                    "blob_sha256": row["blob_sha256"],
                }
        return None

    def update_catalog(self, account_scope: str, items: list[object], *, complete: bool) -> dict:
        service = self.service_for_scope(account_scope)
        return service.update_catalog(items, complete=complete)

    def update_account_email(self, account_scope: str, email: str) -> None:
        with self._lock:
            data = self._load_accounts()
            entry = data["accounts"].get(account_scope)
            if isinstance(entry, dict) and entry.get("email") != email:
                entry["email"] = email
                self._write_accounts(data)

    def store_upload(self, *, asset_ref_id: str, chunks, expected_sha256, content_type, max_bytes):
        service = self._asset_owner(asset_ref_id)
        if service is None:
            from . import errors
            raise errors.ArchiveError(errors.UNKNOWN_ASSET_REF, http_status=404)
        asset = service.db.query_one(
            "SELECT scope_id FROM asset_refs WHERE id = ?", (asset_ref_id,)
        )
        if asset is None:
            from . import errors
            raise errors.ArchiveError(errors.UNKNOWN_ASSET_REF, http_status=404)
        result = service.assets.store_upload(
            asset_ref_id=asset_ref_id,
            scope_id=asset["scope_id"],
            chunks=chunks,
            expected_sha256=expected_sha256,
            content_type=content_type,
            max_bytes=max_bytes,
        )
        try:
            service.render_after_asset(asset_ref_id)
        except Exception:  # noqa: BLE001 - derived view failure must not fail upload
            pass
        return result

    # --- routed upload sessions -------------------------------------------------
    def _session_owner(self, session_id: str) -> ArchiveService | None:
        for service in self.known_services():
            if service.assets.has_upload_session(session_id):
                return service
        return None

    def create_upload_session(
        self,
        *,
        pairing_row,
        asset_ref_id: str,
        size_bytes: int,
        expected_sha256: str | None,
        mime_type: str | None,
    ) -> dict:
        from . import errors

        service = self._asset_owner(asset_ref_id)
        if service is None:
            raise errors.ArchiveError(errors.UNKNOWN_ASSET_REF, http_status=404)
        asset = service.db.query_one(
            "SELECT scope_id FROM asset_refs WHERE id = ?", (asset_ref_id,)
        )
        if asset is None:
            raise errors.ArchiveError(errors.UNKNOWN_ASSET_REF, http_status=404)
        return service.assets.create_upload_session(
            asset_ref_id=asset_ref_id,
            size_bytes=size_bytes,
            expected_sha256=expected_sha256,
            mime_type=mime_type,
            scope_id=asset["scope_id"],
            account_scope=pairing_row["account_scope"],
        )

    def _session_meta_or_404(self, session_id: str):
        from . import errors

        service = self._session_owner(session_id)
        if service is None:
            raise errors.ArchiveError(errors.UNKNOWN_UPLOAD_SESSION, http_status=404)
        meta = service.assets.upload_session_meta(session_id)
        if meta is None or not isinstance(meta, dict):
            raise errors.ArchiveError(errors.UNKNOWN_UPLOAD_SESSION, http_status=404)
        return service, meta

    def append_upload_session_chunk(
        self, *, pairing_row, session_id: str, index: int, data: bytes
    ) -> dict:
        service, meta = self._session_meta_or_404(session_id)
        # The owning account root is derived from the session location; the
        # assets layer still re-checks the recorded scope and pairing account.
        return service.assets.append_upload_session_chunk(
            session_id=session_id,
            index=index,
            data=data,
            scope_id=meta.get("scope_id"),
            account_scope=pairing_row["account_scope"],
        )

    def complete_upload_session(self, *, pairing_row, session_id: str):
        service, meta = self._session_meta_or_404(session_id)
        result = service.assets.complete_upload_session(
            session_id=session_id,
            scope_id=meta.get("scope_id"),
            account_scope=pairing_row["account_scope"],
        )
        try:
            service.render_after_asset(result.asset_ref_id)
        except Exception:  # noqa: BLE001 - derived view failure must not fail upload
            pass
        return result

    def abandon_upload_session(self, *, pairing_row, session_id: str) -> dict:
        service, meta = self._session_meta_or_404(session_id)
        return service.assets.abandon_upload_session(
            session_id=session_id,
            scope_id=meta.get("scope_id"),
            account_scope=pairing_row["account_scope"],
        )

    # --- status ----------------------------------------------------------------
    def enable_async_rendering(self) -> None:
        """Render every account's derived views in the background.

        ``cca serve`` / the tray GUI enable this so an event batch is
        acknowledged without waiting for Markdown regeneration.
        """
        self._async_rendering = True
        self.controller.enable_async_rendering()
        for service in self.known_services():
            service.enable_async_rendering()

    def flush_renders(self, timeout: float = 120.0) -> None:
        for service in self.known_services():
            service.flush_renders(timeout=timeout)

    def render_all(self) -> None:
        for service in self.known_services():
            try:
                service.render_all()
            except Exception:  # noqa: BLE001 - one account view must not block others
                continue

    def status(self, scope_id: str | None = None) -> dict:
        services = self.known_services()
        # The local multi-account service is a trusted local aggregation. Do
        # not scope by the pairing label, because the first page account may
        # legitimately live in the control root with a different scope.
        base = self.controller.status(scope_id=None)
        if len(services) <= 1:
            return base
        totals = {
            key: 0
            for key in (
                "scopes", "conversations", "message_nodes", "message_versions",
                "events", "snapshots", "blobs", "conversation_aliases",
            )
        }
        assets = dict(base["asset_refs"])
        last_event = base.get("last_event_at")
        for service in services:
            if service is self.controller:
                continue
            status = service.status(scope_id=None)
            for key in totals:
                totals[key] += int(status.get(key, 0))
            for key, value in status["asset_refs"].items():
                assets[key] = assets.get(key, 0) + int(value)
            candidate = status.get("last_event_at")
            if candidate and (last_event is None or candidate > last_event):
                last_event = candidate
        for key in totals:
            base[key] = base.get(key, 0) + totals[key]
        base["asset_refs"] = assets
        base["last_event_at"] = last_event
        return base

    def close_thread_connections(self) -> None:
        # Only cached services can own connections for this request. Looking up
        # known_services() here would open accounts merely to clean them up.
        with self._lock:
            services = set(self._services.values())
        services.add(self.controller)
        for service in services:
            service.db.close_thread_connection()

    def close(self) -> None:
        with self._lock:
            for service in self._services.values():
                if service is not self.controller:
                    try:
                        service.close()
                    except Exception:  # noqa: BLE001
                        pass
            self._services.clear()
