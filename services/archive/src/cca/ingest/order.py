"""Re-derive conversation message order from archived snapshot evidence.

The live DOM capture reuses the ``sequence`` field of ``message_observed`` as a
per-message *observation counter* (1, 2, 3, ... as streaming revisions arrive),
while provider history snapshots number messages by their position in the
conversation.  Storing either value as ``message_nodes.sequence`` therefore
cannot express the conversation order once both capture paths are mixed.

Every snapshot records the ordered list of message refs that were visible when
it was taken.  Provider history lists cover the whole UI-visible conversation;
DOM lists cover an ordered window.  This module reconstructs one absolute order
from that evidence:

* the newest provider list (or, without one, the longest DOM window) is the base
  order;
* every other list places the nodes it contains relative to the base order by
  looking at the nearest known neighbours around them;
* nodes that no list places are appended after the ordered block in
  first-observation order.
"""

from __future__ import annotations

import sqlite3
from math import inf
from pathlib import Path

from ..config import ArchiveRoot
from ..jsonio import JsonError, loads_strict

PROVIDER_SOURCES = ("history_api",)
FRACTION_STEP = 0.0001
# Upper bound on how many snapshot visibility lists are inspected per
# conversation; newest first, so a provider list is found early when present.
MAX_SNAPSHOT_SCAN = 60


def _load_visible_refs(root: ArchiveRoot, raw_path: str) -> list[str] | None:
    """Read ``payload.visible_message_refs`` from one raw event file."""
    if not raw_path:
        return None
    try:
        absolute: Path = root.resolve_relative(raw_path)
        with open(absolute, "rb") as handle:
            data = handle.read()
    except (OSError, ValueError):
        return None
    try:
        event = loads_strict(data)
    except (JsonError, ValueError):
        return None
    if not isinstance(event, dict):
        return None
    payload = event.get("payload")
    if not isinstance(payload, dict):
        return None
    refs = payload.get("visible_message_refs")
    if not isinstance(refs, list):
        return None
    cleaned: list[str] = []
    seen: set[str] = set()
    for ref in refs:
        if isinstance(ref, str) and ref and ref not in seen:
            seen.add(ref)
            cleaned.append(ref)
    return cleaned


def _snapshot_candidates(
    conn: sqlite3.Connection, conversation_id: str
) -> list[tuple[str | None, str | None]]:
    """(source, raw_path) of snapshots, newest observation first."""
    rows = conn.execute(
        "SELECT source, raw_path FROM snapshots "
        "WHERE conversation_id = ? AND raw_path IS NOT NULL "
        "ORDER BY observed_at DESC, id DESC LIMIT ?",
        (conversation_id, MAX_SNAPSHOT_SCAN),
    ).fetchall()
    return [(row["source"], row["raw_path"]) for row in rows]


def _load_lists(
    root: ArchiveRoot, candidates: list[tuple[str | None, str | None]]
) -> list[tuple[str | None, list[str]]]:
    lists: list[tuple[str | None, list[str]]] = []
    for source, raw_path in candidates:
        refs = _load_visible_refs(root, raw_path or "")
        if refs:
            lists.append((source, refs))
    return lists


def _choose_base(lists: list[tuple[str | None, list[str]]]) -> list[str]:
    """Provider list first, otherwise the longest DOM window."""
    window: list[str] = []
    for source, refs in lists:
        if source in PROVIDER_SOURCES:
            return refs
        if len(refs) > len(window):
            window = refs
    return window


def _interval_anchors(
    lists: list[tuple[str | None, list[str]]],
    key: str,
    positions: dict[str, float],
) -> tuple[float, float]:
    """Nearest known neighbours around ``key`` across all visible lists."""
    low: float = -inf
    high: float = inf
    for _source, refs in lists:
        try:
            index = refs.index(key)
        except ValueError:
            continue
        previous: float | None = None
        following: float | None = None
        for candidate in reversed(refs[:index]):
            if candidate in positions:
                previous = positions[candidate]
                break
        for candidate in refs[index + 1 :]:
            if candidate in positions:
                following = positions[candidate]
                break
        if previous is not None and previous > low:
            low = previous
        if following is not None and following < high:
            high = following
    return low, high


def _place_missing(
    ordered: list[tuple[str, str]],
    missing: list[tuple[str, str]],
    lists: list[tuple[str | None, list[str]]],
) -> dict[str, float]:
    """Positions for every node keyed by message key."""
    positions = {key: float(index) for index, (key, _seen) in enumerate(ordered)}

    def first_seen_anchor(seen: str) -> float:
        """Last ordered node first seen at or before ``seen`` (``-1`` if none)."""
        anchor = -1
        for index, (_key, known_seen) in enumerate(ordered):
            if known_seen and seen and known_seen <= seen:
                anchor = index
            elif known_seen and seen:
                break
        return float(anchor)

    before: dict[float, list[str]] = {}
    after: list[tuple[float, str]] = []
    middle: list[tuple[float, float, str]] = []
    for key, seen in missing:
        low, high = _interval_anchors(lists, key, positions)
        if low == -inf and high == inf:
            # No snapshot list ever showed this node (a historical branch node
            # or an edited-away message): fall back to first-observation order.
            after.append((first_seen_anchor(seen), key))
        elif low == -inf:
            before.setdefault(high, []).append(key)
        elif high == inf:
            after.append((low, key))
        else:
            middle.append((low, high, key))
    cursor = float(len(ordered))
    # Nodes known to precede their following anchor but not to follow anything.
    for anchor, keys in sorted(before.items()):
        keys.sort()
        for offset, key in enumerate(keys):
            positions[key] = anchor - FRACTION_STEP * (len(keys) - offset)
        cursor = max(cursor, max(positions[key] for key in keys))
    # Nodes only known to follow an anchor.
    for low, key in sorted(after):
        cursor = max(cursor, low)
        positions[key] = low + FRACTION_STEP
        cursor = max(cursor, positions[key])
    # Nodes between two anchors.
    for low, high, key in sorted(middle):
        span = high - low
        if span <= FRACTION_STEP:
            positions[key] = low + FRACTION_STEP
        else:
            positions[key] = low + span / 2
    _ = cursor
    return positions


def reorder_conversation(
    conn: sqlite3.Connection, root: ArchiveRoot, conversation_id: str
) -> bool:
    """Rewrite ``message_nodes.sequence`` for one conversation.

    Returns ``True`` when at least one stored sequence changed.
    """
    nodes = conn.execute(
        "SELECT id, provider_message_key, sequence, first_seen_at "
        "FROM message_nodes WHERE conversation_id = ?",
        (conversation_id,),
    ).fetchall()
    if len(nodes) < 2:
        return False
    lists = _load_lists(root, _snapshot_candidates(conn, conversation_id))
    base = _choose_base(lists)
    if not base:
        return False
    by_key = {row["provider_message_key"]: row for row in nodes}
    ordered = [
        (key, by_key[key]["first_seen_at"] or "")
        for key in base
        if key in by_key
    ]
    if len(ordered) < 2:
        return False
    ordered_set = {key for key, _seen in ordered}
    missing = [
        (row["provider_message_key"], row["first_seen_at"] or "")
        for row in nodes
        if row["provider_message_key"] not in ordered_set
    ]
    positions = _place_missing(ordered, missing, lists)

    # Rank with the same tie-breakers as the readable view (sequence, then
    # first_seen_at, then provider_message_key) and store dense integers.
    ranked = sorted(
        positions.items(),
        key=lambda item: (
            item[1],
            by_key[item[0]]["first_seen_at"] or "",
            item[0],
        ),
    )
    changed = False
    for rank, (key, _position) in enumerate(ranked, start=1):
        row = by_key[key]
        if row["sequence"] == rank:
            continue
        conn.execute(
            "UPDATE message_nodes SET sequence = ? WHERE id = ?", (rank, row["id"])
        )
        changed = True
    return changed


def reorder_all(conn: sqlite3.Connection, root: ArchiveRoot) -> tuple[int, int]:
    """Re-derive order for every conversation with snapshot evidence.

    Returns ``(conversations_processed, conversations_reordered)``.
    """
    conversation_ids = [
        row["id"]
        for row in conn.execute(
            "SELECT DISTINCT conversation_id AS id FROM snapshots "
            "WHERE conversation_id IS NOT NULL"
        ).fetchall()
    ]
    changed = 0
    for conversation_id in conversation_ids:
        if reorder_conversation(conn, root, conversation_id):
            changed += 1
    return len(conversation_ids), changed


def repair_touched(
    conn: sqlite3.Connection, root: ArchiveRoot, conversation_ids: set[str]
) -> None:
    """Re-derive order for the conversations touched by an ingest batch."""
    for conversation_id in sorted(conversation_ids):
        reorder_conversation(conn, root, conversation_id)
