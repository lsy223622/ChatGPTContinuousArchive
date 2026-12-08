"""ArchiveService: the object that owns an initialized archive.

Used by the HTTP server, the CLI and by tests (``create_server(root)`` starts a
real in-process server on port 0).  All storage sub-components are created
here so they share one SQLite connection pool / write lock.
"""

from __future__ import annotations

import threading
import time
from pathlib import Path
from typing import Callable

from .audit.verify import Auditor
from .assets import AssetService
from .catalog import CatalogService
from .config import ArchiveRoot
from .ingest.engine import IngestEngine
from .pairing import PairingService
from .render.markdown import MarkdownRenderer
from .render.readable import ReadableMarkdownRenderer
from .status import build_status
from .storage.blobs import BlobStore
from .storage.db import open_database
from .storage.raw import RawEventStore


class RenderQueue:
    """Coalescing background renderer for derived views.

    Views (``views/markdown`` / ``views/markdown-history``) are derived data.
    Rendering them inside the HTTP request that accepted an event batch makes
    ingestion latency depend on how many conversations that batch touched, which
    caused the extension's event POST to time out and its outbox to grow without
    bound.  This queue moves rendering off the request path: the database stays
    the authority and is written synchronously, while one background thread
    keeps the views caught up.

    Work is coalesced: the same conversation is rendered once no matter how many
    batches mention it.  Fresh work from events/assets is prioritised over the
    startup backlog so a newly captured conversation is visible immediately even
    while an old archive is still catching up.
    """

    def __init__(
        self,
        *,
        render_one: Callable[[str], None],
        refresh_catalog: Callable[[], None],
        on_thread_exit: Callable[[], None] | None = None,
    ) -> None:
        self._render_one = render_one
        self._refresh_catalog = refresh_catalog
        self._on_thread_exit = on_thread_exit
        self._cond = threading.Condition()
        self._pending: set[str] = set()
        self._backlog: list[str] = []
        self._catalog_dirty = False
        self._busy = False
        self._stopped = False
        self._rendered = 0
        self._errors = 0
        self._thread = threading.Thread(target=self._run, name="cca-render", daemon=True)
        self._thread.start()

    # --- producer side ----------------------------------------------------------
    def enqueue(self, conversation_ids: list[str] | set[str], *, catalog: bool = False) -> None:
        ids = [cid for cid in conversation_ids if cid]
        with self._cond:
            if self._stopped:
                return
            self._pending.update(ids)
            if catalog:
                self._catalog_dirty = True
            self._cond.notify_all()

    def enqueue_backlog(self, conversation_ids: list[str]) -> None:
        ids = [cid for cid in conversation_ids if cid]
        with self._cond:
            if self._stopped:
                return
            self._backlog = [cid for cid in ids if cid not in self._pending]
            self._catalog_dirty = True
            self._cond.notify_all()

    # --- consumer side ----------------------------------------------------------
    def stats(self) -> dict:
        with self._cond:
            return {
                "pending": len(self._pending),
                "backlog": len(self._backlog),
                "catalog_dirty": self._catalog_dirty,
                "busy": self._busy,
                "rendered": self._rendered,
                "errors": self._errors,
            }

    def flush(self, timeout: float = 120.0) -> None:
        """Block until all queued rendering has been applied (tests, shutdown)."""
        deadline = time.monotonic() + timeout
        with self._cond:
            while not self._stopped:
                if not self._pending and not self._backlog and not self._catalog_dirty and not self._busy:
                    return
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("timed out waiting for derived views to catch up")
                self._cond.wait(remaining)

    def stop(self, timeout: float = 10.0) -> None:
        with self._cond:
            self._stopped = True
            self._cond.notify_all()
        self._thread.join(timeout)

    def _next(self) -> str | None:
        with self._cond:
            while not self._stopped and not (
                self._pending or self._backlog or self._catalog_dirty
            ):
                self._cond.wait()
            if self._stopped:
                return None
            self._busy = True
            if self._pending:
                return self._pending.pop()
            if self._catalog_dirty:
                self._catalog_dirty = False
                return "\x00catalog"
            return self._backlog.pop(0)

    def _run(self) -> None:
        try:
            while True:
                item = self._next()
                if item is None:
                    return
                try:
                    if item == "\x00catalog":
                        self._refresh_catalog()
                    else:
                        self._render_one(item)
                except Exception:  # noqa: BLE001 - a stale view must not kill the worker
                    with self._cond:
                        self._errors += 1
                finally:
                    with self._cond:
                        self._rendered += 1
                        self._busy = False
                        self._cond.notify_all()
        finally:
            if self._on_thread_exit is not None:
                try:
                    self._on_thread_exit()
                except Exception:  # noqa: BLE001
                    pass


class ArchiveService:

    def __init__(self, root: str | Path) -> None:
        self.root = ArchiveRoot(root)
        self.root.require_initialized()
        self.db = open_database(self.root.database_path)
        self.raw = RawEventStore(self.root)
        self.blobs = BlobStore(self.root)
        self.ingest = IngestEngine(self.root, self.raw, self.db)
        self.pairing = PairingService(self.root, self.db)
        self.assets = AssetService(self.root, self.db, self.blobs)
        self.catalog = CatalogService(self.root, self.db)
        self.renderer = MarkdownRenderer(self.root, self.db)
        self.readable_renderer = ReadableMarkdownRenderer(self.root, self.db)
        self.auditor = Auditor(self.root, self.db, self.blobs)
        # Enabled by `cca serve`; tests and library callers can opt in. When
        # enabled, every accepted event batch and completed asset upload
        # refreshes the affected conversation views immediately.
        self.auto_render = False
        self._render_queue: RenderQueue | None = None

    # --- derived view scheduling -------------------------------------------------
    def enable_async_rendering(self) -> None:
        """Render derived views in the background instead of inside requests.

        Production (``cca serve`` and the tray GUI) enables this so ingestion
        latency does not depend on how expensive the affected Markdown views
        are.  Tests keep the default synchronous path and call
        :meth:`flush_renders` only when they opt into async rendering.
        """
        self.auto_render = True
        if self._render_queue is None:
            self._render_queue = RenderQueue(
                render_one=lambda conversation_id: self.render_many([conversation_id]),
                refresh_catalog=self.catalog.refresh_from_db,
                on_thread_exit=self.db.close_thread_connection,
            )
        router = getattr(self, "account_router", None)
        if router is not None and not getattr(router, "_async_rendering", False):
            router.enable_async_rendering()

    def render_stats(self) -> dict:
        queue = self._render_queue
        return queue.stats() if queue is not None else {"async": False}

    def flush_renders(self, timeout: float = 120.0) -> None:
        """Wait until every queued view update has been applied."""
        queue = self._render_queue
        if queue is not None:
            queue.flush(timeout=timeout)

    # --- convenience operations -------------------------------------------------
    def status(self, scope_id: str | None = None) -> dict:
        return build_status(self, scope_id=scope_id)

    def verify(self, *, run_id: str | None = None, write_report: bool = True) -> dict:
        return self.auditor.run(run_id=run_id, write_report=write_report)

    def render(
        self, conversation_id: str | None = None, mode: str = "readable"
    ) -> list[dict]:
        if mode == "history":
            return self.renderer.render(conversation_id)
        if mode != "readable":
            raise ValueError("render mode must be 'readable' or 'history'")
        return self.readable_renderer.render(conversation_id)

    def render_many(self, conversation_ids: list[str] | set[str]) -> None:
        """Refresh both readable and history views for the given conversations."""
        for conversation_id in sorted(set(conversation_ids)):
            self.render(conversation_id, mode="readable")
            self.render(conversation_id, mode="history")

    def render_all(self) -> None:
        """Refresh every existing conversation view (startup catch-up)."""
        # The small catalog file is updated first so it is immediately usable;
        # an index refresh must not wait for every conversation view.  The
        # catalog is derived from the database (the authority for what has
        # been archived), not from a one-shot extension publish.
        rows = self.db.query_all("SELECT id FROM conversations ORDER BY id")
        conversation_ids = [row["id"] for row in rows]
        queue = self._render_queue
        if queue is not None:
            # Startup catch-up runs as backlog: fresh captures (events/assets)
            # jump ahead of it so the newest conversations are visible at once.
            queue.enqueue_backlog(conversation_ids)
            return
        self.catalog.refresh_from_db()
        self.render_many(conversation_ids)

    def update_catalog(self, items: list[object], *, complete: bool) -> dict:
        return self.catalog.update(items, complete=complete)

    def render_after_events(self, event_ids: list[str]) -> None:
        if not self.auto_render or not event_ids:
            return
        placeholders = ",".join("?" for _ in event_ids)
        rows = self.db.query_all(
            f"SELECT DISTINCT conversation_id FROM events "
            f"WHERE event_id IN ({placeholders}) AND conversation_id IS NOT NULL",
            tuple(event_ids),
        )
        conversation_ids = [row["conversation_id"] for row in rows]
        queue = self._render_queue
        if queue is not None:
            queue.enqueue(conversation_ids, catalog=True)
            return
        self.render_many(conversation_ids)
        self.catalog.refresh_from_db()

    def render_after_asset(self, asset_ref_id: str) -> None:
        if not self.auto_render:
            return
        row = self.db.query_one(
            "SELECT conversation_id FROM asset_refs WHERE id = ?",
            (asset_ref_id,),
        )
        if row is None:
            return
        queue = self._render_queue
        if queue is not None:
            queue.enqueue([row["conversation_id"]], catalog=True)
            return
        self.render_many([row["conversation_id"]])
        self.catalog.refresh_from_db()

    def close(self) -> None:
        router = getattr(self, "account_router", None)
        if router is not None:
            self.account_router = None
            try:
                router.close()
            except Exception:  # noqa: BLE001
                pass
        queue = self._render_queue
        if queue is not None:
            queue.stop()
            self._render_queue = None
        self.db.close_all()
