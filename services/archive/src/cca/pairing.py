"""Local pairing: one-time pairing codes and bearer tokens.

Security model (docs/02 §8, docs/08 §2/§4, M1 contract §2.2):

* pairing codes exist only in ``state/pairing.json`` as SHA-256 hashes; the raw
  code is printed once by ``cca init`` / ``cca pair`` and never stored;
* a code can be used successfully only once (second use -> 409);
* failed attempts are rate limited (5 per 60 s -> 429) and counters persist;
* tokens are 32 random bytes, stored hashed in SQLite; the raw token is
  additionally written to ``state/client-token.json`` (0600 best effort) for
  local CLI convenience only and is never returned by ``status``/``verify``.

The pairing *code* secret must never reach ChatGPT page JavaScript; only the
extension background worker submits it to localhost.
"""

from __future__ import annotations

import hmac
import threading
from datetime import datetime, timedelta, timezone

from . import errors
from .config import ArchiveRoot
from .ids import (
    ACCOUNT_SCOPE_RE,
    normalize_pairing_code,
    pairing_code as new_pairing_code,
    secret_token,
    sha256_hex,
    token_id as new_token_id,
)
from .jsonio import canonical_json_bytes, loads_strict, read_json_file
from .models.envelope import utc_now_iso
from .paths import atomic_write_bytes
from .storage.db import Database

PAIRING_STATE_SCHEMA_VERSION = 1
MAX_FAILED_ATTEMPTS = 5
FAILURE_WINDOW_SECONDS = 60
MAX_FAILURE_RECORDS = 50

#: ``account_scope`` is optional in ``POST /v1/pair``; this local label is used
#: when the client omits it (it is a local isolation label, never an account id).
DEFAULT_ACCOUNT_SCOPE = "local-profile-1"


def _default_state() -> dict:
    return {
        "schema_version": PAIRING_STATE_SCHEMA_VERSION,
        "active": None,
        "failure_timestamps": [],
        "updated_at": None,
    }


class PairingService:
    def __init__(self, root: ArchiveRoot, database: Database) -> None:
        self.root = root
        self.db = database
        self._lock = threading.Lock()
        # Multi-account service mode allows several browser profiles to pair
        # with the same localhost code until it is rotated. Single-account CLI
        # and tests retain the one-time default.
        self.allow_reuse = False

    # --- state file -------------------------------------------------------------
    def read_state(self) -> dict:
        path = self.root.pairing_state_path
        if not path.is_file():
            return _default_state()
        try:
            data = read_json_file(path)
        except Exception:  # noqa: BLE001 - local state file corruption is recoverable
            return _default_state()
        if not isinstance(data, dict) or data.get("schema_version") != PAIRING_STATE_SCHEMA_VERSION:
            return _default_state()
        state = _default_state()
        state.update(data)
        if not isinstance(state.get("failure_timestamps"), list):
            state["failure_timestamps"] = []
        return state

    def write_state(self, state: dict) -> None:
        state = dict(state)
        state["schema_version"] = PAIRING_STATE_SCHEMA_VERSION
        state["updated_at"] = utc_now_iso()
        atomic_write_bytes(
            self.root.pairing_state_path, canonical_json_bytes(state)
        )

    # --- CLI --------------------------------------------------------------------
    def issue_code(self, *, rotate: bool = False) -> dict:
        """Create a fresh one-time pairing code (printed once, stored hashed)."""
        with self._lock:
            state = self.read_state()
            active = state.get("active")
            pending = bool(active and not active.get("used_at"))
            if pending and not rotate:
                raise errors.ArchiveError(
                    errors.PAIRING_CODE_ACTIVE,
                    "a pairing code is already pending; use --rotate to replace it",
                    exit_code=1,
                )
            previous_used = bool(active and active.get("used_at")) if active else False
            previous_pending = pending
            code = new_pairing_code()
            created_at = utc_now_iso()
            state["active"] = {
                "code_hash": sha256_hex(normalize_pairing_code(code).encode("utf-8")),
                "created_at": created_at,
                "used_at": None,
                "used_by_pairing_id": None,
            }
            state["failure_timestamps"] = []
            self.write_state(state)
            return {
                "pairing_code": code,
                "created_at": created_at,
                "rotated": active is not None,
                "previous_code_used": previous_used,
                "previous_code_pending": previous_pending,
                "pairing_code_used": False,
            }

    # --- rate limiting ----------------------------------------------------------
    @staticmethod
    def _recent_failures(state: dict) -> list[str]:
        now = datetime.now(timezone.utc)
        cutoff = (now - timedelta(seconds=FAILURE_WINDOW_SECONDS)).isoformat()
        recent = []
        for stamp in state.get("failure_timestamps", []):
            if isinstance(stamp, str) and stamp >= cutoff:
                recent.append(stamp)
        return recent[-MAX_FAILURE_RECORDS:]

    def _retry_after(self, state: dict) -> int | None:
        recent = self._recent_failures(state)
        if len(recent) < MAX_FAILED_ATTEMPTS:
            return None
        try:
            oldest = datetime.fromisoformat(recent[-MAX_FAILED_ATTEMPTS])
        except ValueError:
            return FAILURE_WINDOW_SECONDS
        elapsed = (datetime.now(timezone.utc) - oldest).total_seconds()
        return max(1, int(FAILURE_WINDOW_SECONDS - elapsed) + 1)

    def _record_failure_locked(self, state: dict) -> None:
        recent = self._recent_failures(state)
        recent.append(datetime.now(timezone.utc).isoformat())
        state["failure_timestamps"] = recent[-MAX_FAILURE_RECORDS:]
        self.write_state(state)

    # --- HTTP pairing -----------------------------------------------------------
    def pair(self, *, pairing_code: str, account_scope: str | None, client_name: str | None) -> dict:
        """Validate the one-time code and issue a bearer token.

        ``account_scope`` is optional; a missing/blank value defaults to
        ``local-profile-1``.  A syntactically unexpected code value (including
        a well-formed but wrong code) is always 401 ``invalid_pairing_code``;
        only a structurally invalid request body is 400 ``invalid_request``.
        """
        scope_label = (account_scope or "").strip() or DEFAULT_ACCOUNT_SCOPE
        if not ACCOUNT_SCOPE_RE.match(scope_label):
            raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
        if client_name is not None:
            if not isinstance(client_name, str) or len(client_name) > 128:
                raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
            if any(ord(char) < 32 for char in client_name):
                raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
        if not isinstance(pairing_code, str) or not pairing_code:
            raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)

        with self._lock:
            state = self.read_state()
            retry_after = self._retry_after(state)
            if retry_after is not None:
                raise errors.ArchiveError(
                    errors.TOO_MANY_ATTEMPTS,
                    http_status=429,
                    detail={"retry_after": retry_after},
                )
            active = state.get("active")
            if not active:
                raise errors.ArchiveError(errors.PAIRING_CODE_MISSING, http_status=401)
            if active.get("used_at"):
                if not self.allow_reuse:
                    raise errors.ArchiveError(errors.PAIRING_CODE_USED, http_status=409)
                # Multi-account mode: the same localhost code may pair several
                # browser profiles. The hash still has to match and the code is
                # invalidated by `cca pair --rotate`. No raw code is stored.
            submitted_hash = sha256_hex(
                normalize_pairing_code(pairing_code).encode("utf-8")
            )
            if not hmac.compare_digest(submitted_hash, str(active.get("code_hash") or "")):
                self._record_failure_locked(state)
                # The limit is enforced on the *next* attempt (pre-check above),
                # so the fifth wrong code still reports 401 and the sixth 429.
                raise errors.ArchiveError(errors.INVALID_PAIRING_CODE, http_status=401)

            token = secret_token()
            token_id = new_token_id()
            token_hash = sha256_hex(token.encode("utf-8"))
            created_at = utc_now_iso()
            from .ingest.projectors import ensure_scope

            with self.db.writer() as conn:
                scope = ensure_scope(conn, scope_label, created_at)
                conn.execute(
                    "INSERT INTO pairings "
                    "(id, token_hash, client_name, account_scope, scope_id, "
                    "created_at, last_used_at, revoked_at) "
                    "VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)",
                    (
                        token_id,
                        token_hash,
                        client_name,
                        scope_label,
                        scope["id"],
                        created_at,
                    ),
                )

            active["used_at"] = created_at
            active["used_by_pairing_id"] = token_id
            state["active"] = active
            state["failure_timestamps"] = []
            self.write_state(state)
            self._write_client_token(
                {
                    "schema_version": 1,
                    "token": token,
                    "token_id": token_id,
                    "account_scope": scope_label,
                    "scope_id": scope["id"],
                    "client_name": client_name,
                    "paired_at": created_at,
                }
            )
            return {
                "token": token,
                "token_id": token_id,
                "scope": {"id": scope["id"], "label": scope_label},
                "server_time": utc_now_iso(),
            }

    # --- token auth -------------------------------------------------------------
    def authenticate(self, token: str) -> dict | None:
        """Return the pairing row for a valid token, else ``None`` (constant-ish)."""
        import hmac

        if not isinstance(token, str) or not token or len(token) > 256:
            return None
        computed = sha256_hex(token.encode("utf-8"))
        rows = self.db.query_all(
            "SELECT * FROM pairings WHERE revoked_at IS NULL"
        )
        matched = None
        for row in rows:
            if hmac.compare_digest(row["token_hash"], computed):
                matched = row
        if matched is None:
            return None
        self._touch_pairing(matched)
        return dict(matched)

    def _touch_pairing(self, row) -> None:
        from datetime import datetime, timezone

        now = datetime.now(timezone.utc)
        last = row["last_used_at"]
        if last:
            try:
                if (now - datetime.fromisoformat(last)).total_seconds() < 30:
                    return
            except ValueError:
                pass
        try:
            with self.db.writer() as conn:
                conn.execute(
                    "UPDATE pairings SET last_used_at = ? WHERE id = ?",
                    (utc_now_iso(), row["id"]),
                )
        except errors.ArchiveError:
            pass

    def paired_clients(self) -> int:
        return int(
            self.db.scalar(
                "SELECT COUNT(*) FROM pairings WHERE revoked_at IS NULL", default=0
            )
        )

    # --- local token file -------------------------------------------------------
    def _write_client_token(self, payload: dict) -> None:
        path = self.root.client_token_path
        atomic_write_bytes(path, canonical_json_bytes(payload))
        try:
            import os

            os.chmod(path, 0o600)
        except OSError:
            pass  # Windows: ACLs are managed by the OS/user profile.

    def read_client_token(self) -> dict | None:
        path = self.root.client_token_path
        if not path.is_file():
            return None
        try:
            data = read_json_file(path)
        except Exception:  # noqa: BLE001
            return None
        if isinstance(data, dict) and isinstance(data.get("token"), str):
            return data
        return None

    # --- initialization ---------------------------------------------------------
    def ensure_state_file(self) -> None:
        if not self.root.pairing_state_path.is_file():
            self.write_state(_default_state())
        if not self.root.client_token_path.is_file():
            placeholder = {
                "schema_version": 1,
                "token": None,
                "state": "unpaired",
                "note": "created on the first successful POST /v1/pair",
            }
            atomic_write_bytes(
                self.root.client_token_path, canonical_json_bytes(placeholder)
            )


def read_pairing_state(root: ArchiveRoot) -> dict:
    """Read pairing state without constructing a database-backed service."""
    path = root.pairing_state_path
    if not path.is_file():
        return _default_state()
    try:
        data = loads_strict(path.read_bytes())
    except Exception:  # noqa: BLE001
        return _default_state()
    return data if isinstance(data, dict) else _default_state()
