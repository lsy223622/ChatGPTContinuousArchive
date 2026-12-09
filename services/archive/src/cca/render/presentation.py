"""Shared message version selection and structure derivation for derived views."""

from __future__ import annotations

import sqlite3
from typing import Any, Callable

from .markup import derive_structure, visible_text

_PROVIDER_COMPLETENESS = "provider_history_api"


class MessagePresentation:
    def __init__(self, payload: Callable[[sqlite3.Row], dict[str, Any]]) -> None:
        self.payload = payload

    def choose_version(
        self,
        versions: list[sqlite3.Row],
        provider_floor: str = "",
    ) -> tuple[sqlite3.Row | None, bool, str]:
        """Pick the displayed version and its ``source`` label.

        The newest settled version always wins among captures of equal authority.
        When a settled ``provider_history_api`` version exists for a message
        node, it stays authoritative over trailing ``dom_live`` echoes on that
        same node (edits/regenerations on ChatGPT create distinct node IDs).
        Otherwise, a DOM capture that merely echoes provider content is replaced
        by the provider version via ``provider_floor`` or identical visible text,
        and any remaining DOM capture is labelled ``dom`` so the page can show
        the capture-source badge.
        """
        candidates: list[tuple[sqlite3.Row, bool]] = []
        for version in versions:
            body = bool((version["text"] or "").strip()) or bool(
                self.structure(version)
            )
            if body:
                candidates.append((version, version["stream_state"] == "settled"))
        settled = [item for item in candidates if item[1]]
        pool = settled or candidates
        if not pool:
            if not versions:
                return None, True, ""
            newest = versions[-1]
            version, source = self._source_for(
                newest, versions, provider_floor
            )
            return version, version["stream_state"] == "settled", source
        newest = max(
            pool, key=lambda item: (item[0]["observed_at"], item[0]["id"])
        )[0]
        version, source = self._source_for(
            newest, versions, provider_floor
        )
        return version, version["stream_state"] == "settled", source

    def _source_for(
        self,
        version: sqlite3.Row,
        versions: list[sqlite3.Row],
        provider_floor: str = "",
    ) -> tuple[sqlite3.Row, str]:
        """Return the version to display together with its capture source."""
        if self._completeness(version) == _PROVIDER_COMPLETENESS:
            return version, "provider"
        provider = self._newest_provider(versions)
        if provider is None:
            return version, "dom"
        if provider["stream_state"] == "settled":
            # A settled provider_history_api version is authoritative for this
            # message node (on ChatGPT, edits and regenerations create new message
            # node IDs). Trailing dom_live captures on the same node are rendered
            # DOM echoes (still scanned separately by ImagePresentation for layout
            # and inline-image hints), not newer edits.
            return provider, "provider"
        if provider_floor and version["observed_at"] <= provider_floor:
            # A provider refresh happened at/after this DOM observation, so the
            # provider capture is authoritative for this message. The DOM copy is
            # only the rendered echo of content the provider already returned.
            return provider, "provider"
        if visible_text(provider["text"] or "") == visible_text(version["text"] or ""):
            # The DOM capture is only the rendered echo of the provider text;
            # the provider version still carries the full authoring markup.
            return provider, "provider"
        return version, "dom"

    def _newest_provider(
        self,
        versions: list[sqlite3.Row],
    ) -> sqlite3.Row | None:
        providers = [
            version
            for version in versions
            if self._completeness(version) == _PROVIDER_COMPLETENESS
            and (
                bool((version["text"] or "").strip())
                or bool(self.structure(version))
            )
        ]
        if not providers:
            return None
        settled = [v for v in providers if v["stream_state"] == "settled"]
        pool = settled or providers
        return max(pool, key=lambda item: (item["observed_at"], item["id"]))

    def _completeness(
        self,
        version: sqlite3.Row,
    ) -> str:
        # The column records the latest observation state of this content: when
        # identical text arrives from both a DOM capture and a provider capture,
        # ingest keeps the first evidence (raw_path) but advances completeness.
        # Reading the raw payload here would therefore label provider-confirmed
        # content as DOM.
        value = version["completeness"]
        if isinstance(value, str) and value:
            return value
        payload = self.payload(version)
        payload_value = payload.get("completeness") if isinstance(payload, dict) else None
        return payload_value if isinstance(payload_value, str) else ""

    def structure(
        self,
        version: sqlite3.Row | None,
    ) -> list[dict[str, Any]]:
        if version is None:
            return []
        payload = self.payload(version)
        structure = payload.get("structure") if isinstance(payload, dict) else None
        if isinstance(structure, list) and structure:
            return structure
        # Provider captures do not carry a rendered structure; derive one from
        # the authoring markup so both renderers stay lossless.
        if version["content_kind"] == "text":
            return []
        return derive_structure(version["text"] or "", payload.get("citation_sources"))
