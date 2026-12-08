"""SQLite index: schema, connections and write transactions.

The database is a *canonical index* derived from raw, not the source of truth
(docs/03 §1/§8).  All writes happen in explicit ``BEGIN IMMEDIATE``
transactions under a process-wide single-writer lock, with WAL,
``foreign_keys=ON`` and ``synchronous=FULL`` (M1 contract §3).  A crash can
therefore only leave either "raw exists, index missing" (recoverable on the
client's retry) or "transaction committed" -- never a half-written row set.
"""

from __future__ import annotations

import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path

from .. import errors
from ..paths import ensure_parent, long_path

# Bumped only together with an explicit migration function.
SCHEMA_VERSION = 2

SCHEMA_V1 = """
CREATE TABLE IF NOT EXISTS schema_migrations (
    version       INTEGER PRIMARY KEY,
    applied_at    TEXT NOT NULL,
    description   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scopes (
    id            TEXT PRIMARY KEY,
    label         TEXT NOT NULL UNIQUE,
    created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
    id            TEXT PRIMARY KEY,
    scope_id      TEXT NOT NULL REFERENCES scopes(id),
    source_key    TEXT NOT NULL,
    title         TEXT,
    stable        INTEGER NOT NULL DEFAULT 0,
    first_seen_at TEXT NOT NULL,
    last_seen_at  TEXT NOT NULL,
    created_at    TEXT NOT NULL,
    UNIQUE (scope_id, source_key)
);

CREATE TABLE IF NOT EXISTS conversation_titles (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL REFERENCES conversations(id),
    title           TEXT,
    observed_at     TEXT NOT NULL,
    event_id        TEXT,
    UNIQUE (conversation_id, observed_at, title)
);

CREATE TABLE IF NOT EXISTS conversation_aliases (
    scope_id        TEXT NOT NULL REFERENCES scopes(id),
    alias           TEXT NOT NULL,
    conversation_id TEXT NOT NULL REFERENCES conversations(id),
    created_at      TEXT NOT NULL,
    PRIMARY KEY (scope_id, alias)
);

CREATE TABLE IF NOT EXISTS snapshots (
    id              TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id),
    scope_id        TEXT NOT NULL REFERENCES scopes(id),
    source          TEXT NOT NULL,
    observed_at     TEXT NOT NULL,
    sha256          TEXT NOT NULL,
    raw_path        TEXT NOT NULL,
    manifest_path   TEXT NOT NULL,
    manifest_sha256 TEXT NOT NULL,
    completeness    TEXT NOT NULL,
    warnings_json   TEXT NOT NULL DEFAULT '[]',
    assets_json     TEXT NOT NULL DEFAULT '{}',
    event_id        TEXT NOT NULL,
    created_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
    event_id         TEXT PRIMARY KEY,
    scope_id         TEXT NOT NULL REFERENCES scopes(id),
    conversation_id  TEXT,
    event_type       TEXT NOT NULL,
    observed_at      TEXT NOT NULL,
    conversation_ref TEXT NOT NULL,
    message_ref      TEXT,
    source           TEXT NOT NULL,
    raw_path         TEXT NOT NULL UNIQUE,
    raw_sha256       TEXT NOT NULL,
    size_bytes       INTEGER NOT NULL,
    schema_version   INTEGER NOT NULL,
    status           TEXT NOT NULL,
    warnings_json    TEXT NOT NULL DEFAULT '[]',
    ingested_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS message_nodes (
    id                   TEXT PRIMARY KEY,
    conversation_id      TEXT NOT NULL REFERENCES conversations(id),
    provider_message_key TEXT NOT NULL,
    role                 TEXT,
    status               TEXT,
    sequence             INTEGER,
    first_seen_at        TEXT NOT NULL,
    last_seen_at         TEXT NOT NULL,
    UNIQUE (conversation_id, provider_message_key)
);

CREATE TABLE IF NOT EXISTS message_versions (
    id            TEXT PRIMARY KEY,
    node_id       TEXT NOT NULL REFERENCES message_nodes(id) ON DELETE CASCADE,
    content_hash  TEXT NOT NULL,
    text          TEXT NOT NULL,
    content_kind  TEXT,
    stream_state  TEXT,
    sequence      INTEGER,
    completeness  TEXT,
    observed_at   TEXT NOT NULL,
    event_id      TEXT,
    raw_path      TEXT NOT NULL,
    created_at    TEXT NOT NULL,
    UNIQUE (node_id, content_hash)
);

CREATE TABLE IF NOT EXISTS message_edges (
    conversation_id   TEXT NOT NULL REFERENCES conversations(id),
    parent_node_id    TEXT NOT NULL REFERENCES message_nodes(id) ON DELETE CASCADE,
    child_node_id     TEXT NOT NULL REFERENCES message_nodes(id) ON DELETE CASCADE,
    first_observed_at TEXT NOT NULL,
    PRIMARY KEY (conversation_id, parent_node_id, child_node_id)
);

CREATE TABLE IF NOT EXISTS pending_message_edges (
    conversation_id   TEXT NOT NULL REFERENCES conversations(id),
    parent_message_key TEXT NOT NULL,
    child_node_id     TEXT NOT NULL REFERENCES message_nodes(id) ON DELETE CASCADE,
    first_observed_at TEXT NOT NULL,
    PRIMARY KEY (conversation_id, parent_message_key, child_node_id)
);

CREATE TABLE IF NOT EXISTS message_visibility (
    conversation_id TEXT NOT NULL REFERENCES conversations(id),
    message_key     TEXT NOT NULL,
    status          TEXT NOT NULL,
    first_marked_at TEXT NOT NULL,
    last_marked_at  TEXT NOT NULL,
    PRIMARY KEY (conversation_id, message_key)
);

CREATE TABLE IF NOT EXISTS blobs (
    sha256       TEXT PRIMARY KEY,
    size_bytes   INTEGER NOT NULL,
    blob_path    TEXT NOT NULL,
    mime_hint    TEXT,
    verified_at  TEXT,
    first_seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS asset_refs (
    id                  TEXT PRIMARY KEY,
    scope_id            TEXT NOT NULL REFERENCES scopes(id),
    conversation_id     TEXT REFERENCES conversations(id),
    message_node_id     TEXT REFERENCES message_nodes(id),
    provider_message_key TEXT,
    asset_key           TEXT NOT NULL,
    display_name        TEXT,
    mime_hint           TEXT,
    byte_size_hint      INTEGER,
    origin_kind         TEXT,
    status              TEXT NOT NULL,
    blob_sha256         TEXT REFERENCES blobs(sha256),
    last_error_code     TEXT,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL,
    UNIQUE (scope_id, asset_key)
);

CREATE TABLE IF NOT EXISTS pairings (
    id            TEXT PRIMARY KEY,
    token_hash    TEXT NOT NULL UNIQUE,
    client_name   TEXT,
    account_scope TEXT NOT NULL,
    scope_id      TEXT NOT NULL REFERENCES scopes(id),
    created_at    TEXT NOT NULL,
    last_used_at  TEXT,
    revoked_at    TEXT
);

CREATE TABLE IF NOT EXISTS sync_runs (
    id            TEXT PRIMARY KEY,
    source_type   TEXT NOT NULL,
    status        TEXT NOT NULL,
    started_at    TEXT NOT NULL,
    finished_at   TEXT,
    cursor_json   TEXT,
    stats_json    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS capability_reports (
    id           TEXT PRIMARY KEY,
    source_type  TEXT NOT NULL,
    checked_at   TEXT NOT NULL,
    report_json  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS compatibility_gaps (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    source      TEXT NOT NULL,
    gap_code    TEXT NOT NULL,
    first_seen_at TEXT NOT NULL,
    last_seen_at  TEXT NOT NULL,
    occurrences   INTEGER NOT NULL DEFAULT 1,
    UNIQUE (source, gap_code)
);

CREATE TABLE IF NOT EXISTS recent_errors (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    at         TEXT NOT NULL,
    component  TEXT NOT NULL,
    error_code TEXT NOT NULL,
    detail_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_events_conversation ON events(conversation_id);
CREATE INDEX IF NOT EXISTS idx_events_observed_at ON events(observed_at);
CREATE INDEX IF NOT EXISTS idx_snapshots_conversation ON snapshots(conversation_id);
CREATE INDEX IF NOT EXISTS idx_message_nodes_conversation ON message_nodes(conversation_id);
CREATE INDEX IF NOT EXISTS idx_message_versions_node ON message_versions(node_id);
CREATE INDEX IF NOT EXISTS idx_asset_refs_conversation ON asset_refs(conversation_id);
CREATE INDEX IF NOT EXISTS idx_asset_refs_status ON asset_refs(status);
CREATE INDEX IF NOT EXISTS idx_edges_parent ON message_edges(parent_node_id);
CREATE INDEX IF NOT EXISTS idx_edges_child ON message_edges(child_node_id);
CREATE INDEX IF NOT EXISTS idx_recent_errors_at ON recent_errors(at);
"""


class Database:
    """Thread-aware SQLite wrapper with a single-writer transaction lock."""

    def __init__(self, path: Path, *, timeout_seconds: float = 10.0) -> None:
        self.path = Path(path)
        self.timeout_seconds = timeout_seconds
        self._local = threading.local()
        self._connections: list[sqlite3.Connection] = []
        self._connections_lock = threading.Lock()
        self._write_lock = threading.RLock()
        self._closed = False

    # --- connections ------------------------------------------------------------
    def _new_connection(self) -> sqlite3.Connection:
        ensure_parent(self.path)
        conn = sqlite3.connect(
            long_path(self.path),
            timeout=self.timeout_seconds,
            isolation_level=None,
            check_same_thread=False,
        )
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA synchronous=FULL")
        conn.execute(f"PRAGMA busy_timeout={int(self.timeout_seconds * 1000)}")
        with self._connections_lock:
            self._connections.append(conn)
        return conn

    def connection(self) -> sqlite3.Connection:
        conn = getattr(self._local, "conn", None)
        if conn is None:
            conn = self._new_connection()
            self._local.conn = conn
        return conn

    def close_thread_connection(self) -> None:
        conn = getattr(self._local, "conn", None)
        if conn is not None:
            self._local.conn = None
            try:
                conn.close()
            except sqlite3.Error:
                pass
            with self._connections_lock:
                if conn in self._connections:
                    self._connections.remove(conn)

    def close_all(self) -> None:
        self._closed = True
        with self._connections_lock:
            connections = list(self._connections)
            self._connections.clear()
        self._local.conn = None
        for conn in connections:
            try:
                conn.close()
            except sqlite3.Error:
                pass

    # --- transactions -----------------------------------------------------------
    @contextmanager
    def writer(self):
        """Serialized immediate write transaction with bounded lock retries."""
        with self._write_lock:
            conn = self.connection()
            attempt = 0
            while True:
                try:
                    conn.execute("BEGIN IMMEDIATE")
                    break
                except sqlite3.OperationalError as exc:
                    message = str(exc).lower()
                    if "locked" in message and attempt < 4:
                        attempt += 1
                        time.sleep(0.05 * attempt)
                        continue
                    raise errors.ArchiveError(
                        errors.STORAGE_BUSY,
                        http_status=503,
                        detail={"cause": type(exc).__name__},
                    ) from exc
            try:
                yield conn
            except BaseException:
                try:
                    conn.execute("ROLLBACK")
                except sqlite3.Error:
                    pass
                raise
            try:
                conn.execute("COMMIT")
            except sqlite3.Error as exc:
                try:
                    conn.execute("ROLLBACK")
                except sqlite3.Error:
                    pass
                raise errors.ArchiveError(
                    errors.STORAGE_ERROR,
                    http_status=503,
                    detail={"cause": type(exc).__name__},
                ) from exc

    @contextmanager
    def reader(self):
        yield self.connection()

    # --- convenience ------------------------------------------------------------
    def query_all(self, sql: str, params: tuple = ()) -> list[sqlite3.Row]:
        return self.connection().execute(sql, params).fetchall()

    def query_one(self, sql: str, params: tuple = ()) -> sqlite3.Row | None:
        return self.connection().execute(sql, params).fetchone()

    def scalar(self, sql: str, params: tuple = (), default: object = 0) -> object:
        row = self.query_one(sql, params)
        if row is None:
            return default
        return row[0]


def _migrate(conn: sqlite3.Connection) -> None:
    conn.execute(
        "CREATE TABLE IF NOT EXISTS schema_migrations ("
        "version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL, "
        "description TEXT NOT NULL)"
    )
    row = conn.execute(
        "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1"
    ).fetchone()
    current = row[0] if row else 0
    if current >= SCHEMA_VERSION:
        return
    from ..models.envelope import utc_now_iso

    if current < 1:
        # NOTE: ``executescript`` would implicitly COMMIT the surrounding writer
        # transaction, so execute the statements one by one instead.
        for statement in SCHEMA_V1.split(";"):
            statement = statement.strip()
            if not statement:
                continue
            conn.execute(statement)
        conn.execute(
            "INSERT OR IGNORE INTO schema_migrations (version, applied_at, description) "
            "VALUES (?, ?, ?)",
            (1, utc_now_iso(), "M1 canonical index schema"),
        )
    if current < 2:
        # Provider-reported message times. ``observed_at`` stays the capture time,
        # which is always present; the provider time is the message's real
        # send/finish timestamp and can only come from the history API.
        conn.execute(
            "ALTER TABLE message_versions ADD COLUMN provider_created_at TEXT"
        )
        conn.execute(
            "ALTER TABLE message_versions ADD COLUMN provider_updated_at TEXT"
        )
        conn.execute(
            "INSERT OR IGNORE INTO schema_migrations (version, applied_at, description) "
            "VALUES (?, ?, ?)",
            (2, utc_now_iso(), "provider message timestamps"),
        )
    conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")


def initialize_database(path: Path) -> Database:
    """Create the database file and schema if needed (idempotent)."""
    database = Database(path)
    database.connection().execute("PRAGMA journal_mode=WAL")
    with database.writer() as conn:
        _migrate(conn)
    return database


def open_database(path: Path) -> Database:
    """Open an existing index database, applying pending schema migrations.

    The service, CLI and rebuild paths all open long-lived databases here, so
    migrations must run on open: otherwise an archive created by an older build
    would keep its old schema until ``initialize_database`` happened to run.
    ``_migrate`` is idempotent and cheap once the schema is current.
    """
    database = Database(path)
    if path.exists():
        try:
            database.connection().execute("PRAGMA journal_mode=WAL")
            with database.writer() as conn:
                _migrate(conn)
        except sqlite3.DatabaseError:
            # A corrupt or non-SQLite index must stay readable as a failure:
            # ``verify`` reports it through its own integrity checks, and a
            # traceback from a migration attempt would hide that diagnosis.
            pass
    return database
