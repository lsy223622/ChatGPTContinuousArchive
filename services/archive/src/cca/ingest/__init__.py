"""Ingest: raw-first persistence, canonical projections, alias merges."""

from .engine import (  # noqa: F401
    DURABLE_ACCEPTED,
    DUPLICATE,
    INVALID,
    RETRYABLE_ERROR,
    EventResult,
    IngestEngine,
)
from .merge import merge_conversation  # noqa: F401
from .projectors import (  # noqa: F401
    apply_asset_referenced,
    apply_conversation_observed,
    apply_message_observed,
    ensure_scope,
    find_conversation,
    record_title,
    resolve_conversation,
    upsert_visibility,
)
from .snapshots import (  # noqa: F401
    build_manifest_payload,
    manifest_from_row,
    manifest_relative_path,
    write_manifest,
)

__all__ = [
    "DURABLE_ACCEPTED",
    "DUPLICATE",
    "INVALID",
    "RETRYABLE_ERROR",
    "EventResult",
    "IngestEngine",
    "merge_conversation",
    "apply_asset_referenced",
    "apply_conversation_observed",
    "apply_message_observed",
    "ensure_scope",
    "find_conversation",
    "record_title",
    "resolve_conversation",
    "upsert_visibility",
    "build_manifest_payload",
    "manifest_from_row",
    "manifest_relative_path",
    "write_manifest",
]
