"""Deterministic local identifiers and hashing.

All local entity IDs are UUIDv5 derived from a fixed project namespace and a
stable tuple of source keys.  ``rebuild`` replays raw events in a deterministic
order and recomputes the same IDs, so raw data alone can reproduce the index
(see docs/03 §8 and the M1 contract §3).

``event_id`` and pairing tokens are *not* local UUIDs: ``event_id`` is the
client-generated identifier and stays exactly as the client sent it (after
validation); tokens are random secrets.
"""

from __future__ import annotations

import hashlib
import re
import secrets
import uuid

# Fixed namespace for CCA local deterministic IDs.  Derived from a name that
# can never resolve to a real service (``.invalid`` TLD), so it is stable
# across machines and releases.
NAMESPACE = uuid.uuid5(uuid.NAMESPACE_URL, "https://cca.invalid/m1/archive/v1")

#: Contract §1: event_id is used as a filename, so restrict the charset.
EVENT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,128}$")
#: Source keys are hashed (never path components) but are still bounded here.
SOURCE_KEY_RE = re.compile(r"^[^\x00-\x1f\x7f]{1,512}$")
#: Event type and source names are used in snapshot directory names / gaps.
TYPE_NAME_RE = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
#: account_scope labels are local display labels, never email/account IDs.
ACCOUNT_SCOPE_RE = re.compile(r"^[^\x00-\x1f\x7f]{1,200}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")

KNOWN_EVENT_TYPES = ("conversation_observed", "message_observed", "asset_referenced")
KNOWN_SOURCES = ("synthetic_dom", "dom_live", "history_api")

_PAIRING_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789"


def _uuid5(prefix: str, *parts: str) -> str:
    payload = "|".join((prefix, *(str(part) for part in parts)))
    return str(uuid.uuid5(NAMESPACE, payload))


def scope_id(account_scope_label: str) -> str:
    return _uuid5("scope", account_scope_label)


def conversation_id(scope: str, source_key: str) -> str:
    return _uuid5("conversation", scope, source_key)


def message_node_id(conv_id: str, message_key: str) -> str:
    return _uuid5("message_node", conv_id, message_key)


def message_version_id(node: str, content_hash: str) -> str:
    return _uuid5("message_version", node, content_hash)


def snapshot_id(source: str, scope: str, conv_id: str, event_id: str) -> str:
    return _uuid5("snapshot", source, scope, conv_id, event_id)


def asset_ref_id(scope: str, asset_key: str) -> str:
    return _uuid5("asset_ref", scope, asset_key)


def token_id() -> str:
    return str(uuid.uuid4())


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def secret_token() -> str:
    """43-character URL-safe token (32 random bytes, base64url without padding)."""
    import base64

    raw = secrets.token_bytes(32)
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def pairing_code() -> str:
    """Generate a one-time pairing code such as ``ABCD-EFGH``."""
    chars = [secrets.choice(_PAIRING_ALPHABET) for _ in range(8)]
    return f"{''.join(chars[:4])}-{''.join(chars[4:])}"


def normalize_pairing_code(value: str) -> str:
    return value.strip().upper()
