"""HTTP route handlers for API v1 (contract §2).

Each handler receives already-authenticated/validated inputs from the server
handler and returns a JSON-serializable payload.  Errors are raised as
:class:`cca.errors.ArchiveError` with an explicit HTTP status; the server
renders them as ``{"error": {"code", "message"}}`` without stack traces.
"""

from __future__ import annotations

from urllib.parse import parse_qs

from .. import SCHEMA_VERSION, SERVICE_VERSION, errors
from ..ids import SHA256_RE
from ..jsonio import JsonError, loads_strict
from ..models.envelope import utc_now_iso, validate_batch
from .security import ASSET_BODY_LIMIT


def route_health(service) -> dict:
    archive_format = service.root.read_format()
    return {
        "status": "ok",
        "service_version": SERVICE_VERSION,
        "schema_version": SCHEMA_VERSION,
        "archive_format_version": archive_format.get("archive_format_version"),
        "paired_clients": service.pairing.paired_clients(),
        "server_time": utc_now_iso(),
    }


def route_pair(service, body: bytes) -> dict:
    try:
        payload = loads_strict(body)
    except JsonError:
        raise errors.ArchiveError(errors.INVALID_JSON, http_status=400)
    if not isinstance(payload, dict):
        raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
    pairing_code = payload.get("pairing_code")
    client_name = payload.get("client_name")
    account_scope = payload.get("account_scope")
    if not isinstance(pairing_code, str) or not pairing_code:
        raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
    # account_scope is optional per the contract; the pairing service applies
    # the local default label when it is omitted or blank.
    if account_scope is not None and not isinstance(account_scope, str):
        raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
    if client_name is not None and not isinstance(client_name, str):
        raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
    return service.pairing.pair(
        pairing_code=pairing_code,
        account_scope=account_scope,
        client_name=client_name,
    )


def _auto_render(call) -> None:
    # Views are derived: a rendering failure must never turn a durable event
    # into an HTTP failure. The next event/asset will retry the projection.
    try:
        call()
    except Exception:  # noqa: BLE001 - projection must not break ingestion
        pass


def route_catalog(service, pairing_row, body: bytes) -> dict:
    try:
        payload = loads_strict(body)
    except JsonError:
        raise errors.ArchiveError(errors.INVALID_JSON, http_status=400)
    if not isinstance(payload, dict):
        raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
    items = payload.get("items")
    if not isinstance(items, list) or len(items) > 2000:
        raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
    complete = payload.get("complete", False)
    if not isinstance(complete, bool):
        raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
    account_scope = payload.get("account_scope")
    if account_scope is None:
        account_scope = pairing_row["account_scope"]
    if not isinstance(account_scope, str) or not account_scope or len(account_scope) > 200:
        raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
    router = getattr(service, "account_router", None)
    email = payload.get("account_email")
    if email is not None and (
        not isinstance(email, str) or len(email) > 320
        or email.count("@") != 1 or any(char.isspace() for char in email)
        or not all(email.split("@"))
    ):
        raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
    if router is not None:
        result = router.update_catalog(account_scope, items, complete=complete)
        if email is not None:
            router.update_account_email(account_scope, email)
    else:
        result = service.update_catalog(items, complete=complete)
    result["schema_version"] = SCHEMA_VERSION
    result["server_time"] = utc_now_iso()
    return result


def route_events(service, pairing_row, body: bytes) -> dict:
    try:
        payload = loads_strict(body)
    except JsonError:
        raise errors.ArchiveError(errors.INVALID_JSON, http_status=400)
    events, batch_errors = validate_batch(payload)
    if batch_errors:
        raise errors.ArchiveError(batch_errors[0], http_status=400)
    router = getattr(service, "account_router", None)
    if router is not None:
        results = router.ingest_events(events, pairing_row)
    else:
        results = service.ingest.ingest_batch(
            events, expected_scope=pairing_row["account_scope"]
        )
        event_ids = [
            event.get("event_id")
            for event in events
            if isinstance(event, dict) and isinstance(event.get("event_id"), str)
        ]
        _auto_render(lambda: service.render_after_events(event_ids))
    return {
        "schema_version": SCHEMA_VERSION,
        "server_time": utc_now_iso(),
        "results": [result.to_dict() for result in results],
    }


def route_asset_lookup(service, pairing_row, query: str) -> dict:
    params = parse_qs(query, keep_blank_values=True)
    keys = params.get("asset_key")
    if not keys or len(keys) != 1 or not keys[0] or len(keys[0]) > 512:
        raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
    router = getattr(service, "account_router", None)
    if router is not None:
        scope_values = params.get("account_scope")
        account_scope = scope_values[0] if scope_values and len(scope_values) == 1 else None
        if account_scope is not None and len(account_scope) > 200:
            raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
        result = router.lookup_asset(keys[0], account_scope=account_scope)
        if result is not None:
            return result
        return {
            "schema_version": SCHEMA_VERSION,
            "asset_ref_id": None,
            "status": None,
            "blob_sha256": None,
        }
    row = service.db.query_one(
        "SELECT id, status, blob_sha256 FROM asset_refs WHERE scope_id = ? AND asset_key = ?",
        (pairing_row["scope_id"], keys[0]),
    )
    return {
        "schema_version": SCHEMA_VERSION,
        "asset_ref_id": row["id"] if row is not None else None,
        "status": row["status"] if row is not None else None,
        "blob_sha256": row["blob_sha256"] if row is not None else None,
    }


def route_assets(service, pairing_row, query: str, headers, chunks) -> dict:
    params = parse_qs(query, keep_blank_values=True)
    ref_ids = params.get("asset_ref_id")
    if not ref_ids or len(ref_ids) != 1 or not ref_ids[0]:
        raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
    asset_ref_id = ref_ids[0]
    if len(asset_ref_id) > 128:
        raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
    expected_sha = headers.get("X-CCA-Expected-SHA256")
    if expected_sha is not None:
        expected_sha = expected_sha.strip().lower()
        if not SHA256_RE.match(expected_sha):
            raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
    content_type = headers.get("Content-Type")
    router = getattr(service, "account_router", None)
    if router is not None:
        result = router.store_upload(
            asset_ref_id=asset_ref_id,
            chunks=chunks,
            expected_sha256=expected_sha,
            content_type=content_type,
            max_bytes=ASSET_BODY_LIMIT,
        )
        return result.to_dict()
    result = service.assets.store_upload(
        asset_ref_id=asset_ref_id,
        scope_id=pairing_row["scope_id"],
        chunks=chunks,
        expected_sha256=expected_sha,
        content_type=content_type,
        max_bytes=ASSET_BODY_LIMIT,
    )
    _auto_render(lambda: service.render_after_asset(asset_ref_id))
    return result.to_dict()


def route_status(service, pairing_row) -> dict:
    router = getattr(service, "account_router", None)
    if router is not None:
        return router.status(scope_id=pairing_row["scope_id"])
    return service.status(scope_id=pairing_row["scope_id"])


# --- chunked upload sessions ----------------------------------------------------


def route_asset_session_create(service, pairing_row, body: bytes) -> dict:
    try:
        payload = loads_strict(body)
    except JsonError:
        raise errors.ArchiveError(errors.INVALID_JSON, http_status=400)
    if not isinstance(payload, dict):
        raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
    asset_ref_id = payload.get("asset_ref_id")
    if not isinstance(asset_ref_id, str) or not asset_ref_id or len(asset_ref_id) > 128:
        raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
    size_bytes = payload.get("size_bytes")
    if not isinstance(size_bytes, int) or isinstance(size_bytes, bool):
        raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
    expected_sha = payload.get("expected_sha256")
    if expected_sha is not None:
        if not isinstance(expected_sha, str):
            raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
        expected_sha = expected_sha.strip().lower()
        if not SHA256_RE.match(expected_sha):
            raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
    mime_type = payload.get("mime_type")
    if mime_type is not None and not isinstance(mime_type, str):
        raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
    router = getattr(service, "account_router", None)
    if router is not None:
        return router.create_upload_session(
            pairing_row=pairing_row,
            asset_ref_id=asset_ref_id,
            size_bytes=size_bytes,
            expected_sha256=expected_sha,
            mime_type=mime_type,
        )
    return service.assets.create_upload_session(
        asset_ref_id=asset_ref_id,
        size_bytes=size_bytes,
        expected_sha256=expected_sha,
        mime_type=mime_type,
        scope_id=pairing_row["scope_id"],
        account_scope=pairing_row["account_scope"],
    )


def route_asset_session_chunk(
    service, pairing_row, session_id: str, query: str, body: bytes
) -> dict:
    params = parse_qs(query, keep_blank_values=True)
    indexes = params.get("index")
    if not indexes or len(indexes) != 1 or not indexes[0]:
        raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
    try:
        index = int(indexes[0])
    except (TypeError, ValueError):
        raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
    if index < 0:
        raise errors.ArchiveError(errors.INVALID_REQUEST, http_status=400)
    router = getattr(service, "account_router", None)
    if router is not None:
        return router.append_upload_session_chunk(
            pairing_row=pairing_row,
            session_id=session_id,
            index=index,
            data=body,
        )
    return service.assets.append_upload_session_chunk(
        session_id=session_id,
        index=index,
        data=body,
        scope_id=pairing_row["scope_id"],
    )


def route_asset_session_complete(service, pairing_row, session_id: str) -> dict:
    router = getattr(service, "account_router", None)
    if router is not None:
        result = router.complete_upload_session(
            pairing_row=pairing_row, session_id=session_id
        )
        return result.to_dict()
    result = service.assets.complete_upload_session(
        session_id=session_id, scope_id=pairing_row["scope_id"]
    )
    _auto_render(lambda: service.render_after_asset(result.asset_ref_id))
    return result.to_dict()


def route_asset_session_abandon(service, pairing_row, session_id: str) -> dict:
    router = getattr(service, "account_router", None)
    if router is not None:
        return router.abandon_upload_session(
            pairing_row=pairing_row, session_id=session_id
        )
    return service.assets.abandon_upload_session(
        session_id=session_id, scope_id=pairing_row["scope_id"]
    )
