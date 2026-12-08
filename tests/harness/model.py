"""Server-side conversation model for the CCA synthetic chat harness.

One ``TabModel`` per browser-tab-ish tab id. The model is the deterministic
source of truth the fake page polls and renders. It intentionally models the
*observable* semantics the MV3 extension must cope with:

- streaming assistant messages whose text is stored in full on every update
  (never deltas);
- ``streaming`` vs ``complete`` stream states exposed via DOM attributes;
- parent/branch edges for edits and regenerated assistant replies;
- a temporary conversation id that is later promoted to a stable id, with the
  old temporary key recorded in ``aliases``;
- hidden older messages that stay in the model but are not rendered;
- optional "unsupported markup" content that the page renders safely with
  ``textContent`` so extractors/pipelines meet unexpected content without it
  ever executing.

All mutations are serialized by ``TabRegistry``'s re-entrant lock. Nothing here
uses wall-clock time for logic; all ids are deterministic per-tab counters, so
tests can assert exact values without timing dependence.

Evidence label: ``fixture_passed`` only.
"""

from __future__ import annotations

import copy
import re
import threading

from .assets import AssetLibrary  # noqa: F401  (typing/documentation only)

__all__ = [
    "COMMAND_NAMES",
    "CommandError",
    "Message",
    "TabModel",
    "TabRegistry",
    "UNSUPPORTED_DETAILS",
    "DEFAULT_CONVERSATION_ID",
    "DEFAULT_TAB_ID",
    "validate_tab_id",
]

DEFAULT_TAB_ID = "tab-default"
DEFAULT_CONVERSATION_ID = "conv-synthetic-1"
DEFAULT_CONVERSATION_TITLE = "Synthetic conversation 1"
DEFAULT_SEED_MESSAGES: tuple[tuple[str, str, str], ...] = (
    ("synthetic-m1", "user", "Hello from the synthetic harness. All content on this page is fictional."),
    ("synthetic-m2", "assistant", "Synthetic assistant reply used to test the CCA capture pipeline."),
)

TAB_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,64}$")
CONVERSATION_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
MESSAGE_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
ASSET_KEY_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
MIME_RE = re.compile(r"^[A-Za-z0-9.+-]{1,64}/[A-Za-z0-9.+-]{1,64}$")

MAX_TEXT_CHARS = 65536
MAX_TITLE_CHARS = 200
MAX_FILENAME_CHARS = 200
MAX_ATTACHMENTS_PER_MESSAGE = 16
MAX_TAB_MESSAGES = 500

ROLES = ("user", "assistant", "system")
STREAM_STATES = ("streaming", "complete")

#: Deterministic description of the extra DOM content rendered when
#: ``toggle_unsupported_markup`` is enabled. The page uses ``textContent`` for
#: all of it; the literal angle brackets must stay visible text and never be
#: parsed as HTML.
UNSUPPORTED_DETAILS: dict = {
    "enabled": True,
    "target": "last_visible_message",
    "unknown_element_tag": "cca-unknown-rich-text",
    "unknown_attribute": "data-cca-unknown-field",
    "sample_text": (
        "<script>alert('synthetic-harness-xss')</script> "
        '<img onerror="alert(\'synthetic-harness-onerror\')"> '
        "&lt;script&gt;alert('synthetic-harness-entity')&lt;/script&gt;"
    ),
    "extra_attachment": {
        "asset_key": "synthetic-asset-unknown",
        "filename": "unsupported-unknown-fields.dat",
        "mime": "application/x-synthetic-unknown",
        "size": 0,
    },
    "note": (
        "Fixture-only unexpected content. Rendered with safe DOM APIs (textContent); "
        "must never execute or be interpreted as markup."
    ),
}

COMMAND_NAMES: tuple[str, ...] = (
    "reset",
    "append_user_message",
    "start_assistant_message",
    "update_assistant_message",
    "settle_assistant_message",
    "regenerate_assistant_message",
    "edit_user_message",
    "attach_reference",
    "hide_older_messages",
    "show_older_messages",
    "toggle_unsupported_markup",
    "set_conversation",
    "new_conversation",
    "set_message_state",
    "refresh",
)


class CommandError(Exception):
    """A deterministic control-command failure mapped to a JSON error code."""

    def __init__(self, code: str, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status

    def to_dict(self) -> dict:
        return {"code": self.code, "message": self.message}


# --------------------------------------------------------------------- helpers
def validate_tab_id(tab_id: object) -> str:
    if not isinstance(tab_id, str) or not TAB_ID_RE.match(tab_id):
        raise CommandError(
            "invalid_tab_id",
            "tab id must match ^[A-Za-z0-9._:-]{1,64}$",
        )
    return tab_id


def _is_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _require_str(args: dict, key: str, *, max_len: int, allow_empty: bool = False) -> str:
    value = args.get(key)
    if not isinstance(value, str):
        raise CommandError("invalid_argument", f"argument '{key}' must be a string")
    if not allow_empty and not value:
        raise CommandError("invalid_argument", f"argument '{key}' must not be empty")
    if len(value) > max_len:
        raise CommandError("invalid_argument", f"argument '{key}' exceeds {max_len} characters")
    return value


def _optional_str(args: dict, key: str, *, max_len: int) -> str | None:
    value = args.get(key)
    if value is None:
        return None
    if not isinstance(value, str):
        raise CommandError("invalid_argument", f"argument '{key}' must be a string or null")
    if len(value) > max_len:
        raise CommandError("invalid_argument", f"argument '{key}' exceeds {max_len} characters")
    return value


def _require_bool(args: dict, key: str) -> bool:
    value = args.get(key)
    if not isinstance(value, bool):
        raise CommandError("invalid_argument", f"argument '{key}' must be a boolean")
    return value


def _require_int(args: dict, key: str) -> int:
    value = args.get(key)
    if not _is_int(value):
        raise CommandError("invalid_argument", f"argument '{key}' must be an integer")
    return int(value)


def _validate_conversation_id(value: str) -> str:
    if not CONVERSATION_ID_RE.match(value):
        raise CommandError(
            "invalid_conversation_id",
            "conversation id must match ^[A-Za-z0-9._:-]{1,128}$",
        )
    return value


def _validate_message_id(value: str) -> str:
    if not MESSAGE_ID_RE.match(value):
        raise CommandError("invalid_message_id", "message id must match ^[A-Za-z0-9._:-]{1,128}$")
    return value


def _validate_filename(value: str) -> str:
    if not value or len(value) > MAX_FILENAME_CHARS:
        raise CommandError("invalid_attachment", "attachment filename must be 1..200 characters")
    if "/" in value or "\\" in value or value in (".", ".."):
        raise CommandError("invalid_attachment", "attachment filename must be a basename")
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value):
        raise CommandError("invalid_attachment", "attachment filename must not contain control characters")
    return value


def _validate_attachment(asset: object) -> dict:
    if not isinstance(asset, dict):
        raise CommandError("invalid_attachment", "attachment must be an object")
    asset_key = asset.get("asset_key")
    if not isinstance(asset_key, str) or not ASSET_KEY_RE.match(asset_key):
        raise CommandError(
            "invalid_attachment",
            "attachment asset_key must match ^[A-Za-z0-9._:-]{1,128}$",
        )
    filename = _validate_filename(asset.get("filename"))
    mime = asset.get("mime", "application/octet-stream")
    if not isinstance(mime, str) or not MIME_RE.match(mime):
        raise CommandError("invalid_attachment", "attachment mime must look like 'type/subtype'")
    size = asset.get("size", 0)
    if not _is_int(size) or size < 0 or size > 8 * 1024 * 1024:
        raise CommandError("invalid_attachment", "attachment size must be an integer 0..8MiB")
    return {"asset_key": asset_key, "filename": filename, "mime": mime, "size": int(size)}


# --------------------------------------------------------------------- message
class Message:
    """One observed message node in a synthetic conversation."""

    __slots__ = ("id", "role", "text", "stream_state", "parent_id", "attachments", "hidden", "seq", "rev")

    def __init__(
        self,
        message_id: str,
        role: str,
        text: str,
        *,
        stream_state: str = "complete",
        parent_id: str | None = None,
        seq: int = 0,
        rev: int = 0,
    ) -> None:
        self.id = message_id
        self.role = role
        self.text = text
        self.stream_state = stream_state
        self.parent_id = parent_id
        self.attachments: list[dict] = []
        self.hidden = False
        self.seq = seq
        self.rev = rev

    def to_state(self) -> dict:
        return {
            "id": self.id,
            "role": self.role,
            "text": self.text,
            "stream_state": self.stream_state,
            "parent_id": self.parent_id,
            "attachments": [dict(attachment) for attachment in self.attachments],
            "hidden": self.hidden,
            "seq": self.seq,
            "rev": self.rev,
        }


# ------------------------------------------------------------------------ tab
class TabModel:
    """Per-tab synthetic conversation state machine."""

    def __init__(self, tab_id: str, assets: AssetLibrary | None = None) -> None:
        self.tab_id = tab_id
        self._assets = assets
        self._handlers = {
            "append_user_message": self._cmd_append_user_message,
            "start_assistant_message": self._cmd_start_assistant_message,
            "update_assistant_message": self._cmd_update_assistant_message,
            "settle_assistant_message": self._cmd_settle_assistant_message,
            "regenerate_assistant_message": self._cmd_regenerate_assistant_message,
            "edit_user_message": self._cmd_edit_user_message,
            "attach_reference": self._cmd_attach_reference,
            "hide_older_messages": self._cmd_hide_older_messages,
            "show_older_messages": self._cmd_show_older_messages,
            "toggle_unsupported_markup": self._cmd_toggle_unsupported_markup,
            "set_conversation": self._cmd_set_conversation,
            "new_conversation": self._cmd_new_conversation,
            "set_message_state": self._cmd_set_message_state,
            "refresh": self._cmd_refresh,
        }
        self.reset()

    # ------------------------------------------------------------ lifecycle
    def reset(self, title: str | None = None, *, seed: str | None = None) -> int:
        """Restore the deterministic default synthetic conversation; revision 0."""
        self.conversation_id = DEFAULT_CONVERSATION_ID
        self.stable = True
        self.title = (
            f"{DEFAULT_CONVERSATION_TITLE} [{seed}]"
            if seed
            else (title if title is not None else DEFAULT_CONVERSATION_TITLE)
        )
        self.aliases: list[str] = []
        self.route = f"/c/{self.conversation_id}"
        self.unsupported_markup = False
        self.revision = 0
        self._id_counter = 1
        self._conversation_counter = 2
        self._seq_counter = 0
        self.messages: list[Message] = []
        parent_id: str | None = None
        for message_id, role, text in DEFAULT_SEED_MESSAGES:
            self._append_message(
                role,
                text,
                message_id=message_id,
                stream_state="complete",
                parent_id=parent_id,
                rev=0,
            )
            parent_id = message_id
        return 0

    # ------------------------------------------------------------- helpers
    def _append_message(
        self,
        role: str,
        text: str,
        *,
        message_id: str | None = None,
        stream_state: str = "complete",
        parent_id: str | None = None,
        rev: int | None = None,
    ) -> Message:
        if len(self.messages) >= MAX_TAB_MESSAGES:
            raise CommandError("too_many_messages", f"tab already holds {MAX_TAB_MESSAGES} messages", 409)
        if message_id is None:
            message_id = self._next_message_id()
        message = Message(
            message_id,
            role,
            text,
            stream_state=stream_state,
            parent_id=parent_id,
            seq=self._seq_counter + 1,
            rev=self.revision + 1 if rev is None else rev,
        )
        self._seq_counter += 1
        self.messages.append(message)
        return message

    def _next_message_id(self) -> str:
        while True:
            candidate = f"synthetic-m{self._id_counter}"
            self._id_counter += 1
            if all(message.id != candidate for message in self.messages):
                return candidate

    def _get_message(self, message_id: object) -> Message:
        if not isinstance(message_id, str) or not message_id:
            raise CommandError("invalid_argument", "argument 'id' must be a non-empty string")
        for message in self.messages:
            if message.id == message_id:
                return message
        raise CommandError("unknown_message", f"unknown message id: {message_id}", 404)

    def _last_message(self, *, role: str | None = None, stream_state: str | None = None) -> Message | None:
        for message in reversed(self.messages):
            if role is not None and message.role != role:
                continue
            if stream_state is not None and message.stream_state != stream_state:
                continue
            return message
        return None

    def _resolve_parent(self, parent_id: object) -> str | None:
        if parent_id is None:
            return None
        if not isinstance(parent_id, str):
            raise CommandError("invalid_argument", "argument 'parent_id' must be a string or null")
        self._get_message(parent_id)
        return parent_id

    def _assert_unique_message_id(self, message_id: str) -> str:
        _validate_message_id(message_id)
        if any(message.id == message_id for message in self.messages):
            raise CommandError("duplicate_message_id", f"message id already exists: {message_id}", 409)
        return message_id

    def _visible_messages(self) -> list[Message]:
        return [message for message in self.messages if not message.hidden]

    # ------------------------------------------------------------- commands
    def execute(self, command: object, args: object) -> dict:
        """Apply one control command and return a JSON-ready result (no lock here)."""
        if not isinstance(command, str) or not command:
            raise CommandError("invalid_command", "command must be a non-empty string")
        if command not in COMMAND_NAMES:
            raise CommandError(
                "unknown_command",
                f"unknown command '{command}'; expected one of: {', '.join(COMMAND_NAMES)}",
            )
        if args is None:
            args = {}
        if not isinstance(args, dict):
            raise CommandError("invalid_argument", "args must be a JSON object")
        if command == "reset":
            title = _optional_str(args, "title", max_len=MAX_TITLE_CHARS)
            seed = _optional_str(args, "seed", max_len=64)
            self.reset(title, seed=seed)
            return {"revision": 0, "conversation": copy.deepcopy(self._conversation_state())}
        handler = self._handlers[command]
        extras = handler(args)
        if command != "refresh":
            self.revision += 1
        result = {"revision": self.revision}
        if extras:
            result.update(extras)
        return result

    def _cmd_append_user_message(self, args: dict) -> dict:
        text = _require_str(args, "text", max_len=MAX_TEXT_CHARS, allow_empty=True)
        message_id = _optional_str(args, "id", max_len=128)
        parent_id = self._resolve_parent(args.get("parent_id"))
        if parent_id is None:
            last = self._last_message()
            parent_id = last.id if last is not None else None
        if message_id is not None:
            message_id = self._assert_unique_message_id(message_id)
        message = self._append_message(
            "user", text, message_id=message_id, parent_id=parent_id, stream_state="complete"
        )
        return {"message_id": message.id, "parent_id": message.parent_id, "role": message.role}

    def _cmd_start_assistant_message(self, args: dict) -> dict:
        text = args.get("text", "")
        if not isinstance(text, str):
            raise CommandError("invalid_argument", "argument 'text' must be a string")
        if len(text) > MAX_TEXT_CHARS:
            raise CommandError("invalid_argument", f"argument 'text' exceeds {MAX_TEXT_CHARS} characters")
        message_id = _optional_str(args, "id", max_len=128)
        parent_id = self._resolve_parent(args.get("parent_id"))
        if parent_id is None:
            last_user = self._last_message(role="user")
            if last_user is not None:
                parent_id = last_user.id
            else:
                last = self._last_message()
                parent_id = last.id if last is not None else None
        if message_id is not None:
            message_id = self._assert_unique_message_id(message_id)
        message = self._append_message(
            "assistant",
            text,
            message_id=message_id,
            parent_id=parent_id,
            stream_state="streaming",
        )
        return {
            "message_id": message.id,
            "parent_id": message.parent_id,
            "role": message.role,
            "stream_state": message.stream_state,
        }

    def _cmd_update_assistant_message(self, args: dict) -> dict:
        message = self._get_message(args.get("id"))
        if message.role != "assistant":
            raise CommandError("not_assistant_message", "only assistant messages can stream", 409)
        if message.stream_state != "streaming":
            raise CommandError("not_streaming", "assistant message is already complete", 409)
        text = _require_str(args, "text", max_len=MAX_TEXT_CHARS, allow_empty=True)
        message.text = text
        message.rev = self.revision + 1
        return {"message_id": message.id, "text_length": len(text), "stream_state": message.stream_state}

    def _cmd_settle_assistant_message(self, args: dict) -> dict:
        message_id = args.get("id")
        if message_id is None:
            message = self._last_message(role="assistant", stream_state="streaming")
            if message is None:
                raise CommandError("no_streaming_message", "no streaming assistant message to settle", 409)
        else:
            message = self._get_message(message_id)
            if message.role != "assistant":
                raise CommandError("not_assistant_message", "only assistant messages can settle", 409)
            if message.stream_state != "streaming":
                raise CommandError("not_streaming", "assistant message is already complete", 409)
        message.stream_state = "complete"
        message.rev = self.revision + 1
        return {"message_id": message.id, "stream_state": message.stream_state}

    def _cmd_regenerate_assistant_message(self, args: dict) -> dict:
        parent = self._get_message(args.get("parent_id"))
        text = _optional_str(args, "text", max_len=MAX_TEXT_CHARS)
        if text is None:
            text = "Synthetic regenerated assistant reply - alternate branch."
        new_id = _optional_str(args, "new_id", max_len=128)
        if new_id is not None:
            new_id = self._assert_unique_message_id(new_id)
        message = self._append_message(
            "assistant",
            text,
            message_id=new_id,
            parent_id=parent.id,
            stream_state="complete",
        )
        return {"message_id": message.id, "parent_id": message.parent_id, "role": message.role}

    def _cmd_edit_user_message(self, args: dict) -> dict:
        message = self._get_message(args.get("id"))
        if message.role != "user":
            raise CommandError("not_user_message", "only user messages can be edited", 409)
        new_text = _require_str(args, "new_text", max_len=MAX_TEXT_CHARS, allow_empty=True)
        message.text = new_text
        message.rev = self.revision + 1
        return {"message_id": message.id, "text_length": len(new_text)}

    def _cmd_attach_reference(self, args: dict) -> dict:
        message = self._get_message(args.get("message_id"))
        asset = args.get("asset")
        if asset is None and "asset_key" in args:
            asset_key = args.get("asset_key")
            if not isinstance(asset_key, str):
                raise CommandError("invalid_argument", "argument 'asset_key' must be a string")
            looked_up = self._assets.by_key(asset_key) if self._assets is not None else None
            if looked_up is None:
                raise CommandError(
                    "unknown_asset_reference",
                    f"asset_key '{asset_key}' is not in the synthetic fixture manifest",
                    404,
                )
            asset = {
                "asset_key": looked_up.get("key", asset_key),
                "filename": looked_up.get("filename", ""),
                "mime": looked_up.get("mime", "application/octet-stream"),
                "size": looked_up.get("size", 0),
            }
        attachment = _validate_attachment(asset)
        if len(message.attachments) >= MAX_ATTACHMENTS_PER_MESSAGE:
            raise CommandError(
                "attachment_limit_reached",
                f"message already has {MAX_ATTACHMENTS_PER_MESSAGE} attachments",
                409,
            )
        message.attachments.append(attachment)
        message.rev = self.revision + 1
        return {
            "message_id": message.id,
            "attachment": dict(attachment),
            "attachment_count": len(message.attachments),
        }

    def _cmd_hide_older_messages(self, args: dict) -> dict:
        visible_count = _require_int(args, "count")
        if visible_count < 0:
            raise CommandError("invalid_argument", "argument 'count' must be >= 0")
        if visible_count > len(self.messages):
            raise CommandError(
                "invalid_argument",
                f"argument 'count' must be <= {len(self.messages)} (messages in this tab)",
            )
        hidden_count = len(self.messages) - visible_count
        for index, message in enumerate(self.messages):
            message.hidden = index < hidden_count
        return {
            "visible_count": visible_count,
            "hidden_count": hidden_count,
            "message_count": len(self.messages),
        }

    def _cmd_show_older_messages(self, args: dict) -> dict:
        for message in self.messages:
            message.hidden = False
        return {"visible_count": len(self.messages), "hidden_count": 0}

    def _cmd_toggle_unsupported_markup(self, args: dict) -> dict:
        enabled = _require_bool(args, "enabled")
        self.unsupported_markup = enabled
        return {"unsupported_markup": enabled}

    def _cmd_set_conversation(self, args: dict) -> dict:
        conversation_id = args.get("id")
        if not isinstance(conversation_id, str):
            raise CommandError("invalid_argument", "argument 'id' must be a string")
        conversation_id = _validate_conversation_id(conversation_id)
        stable = _require_bool(args, "stable")
        if stable and conversation_id.startswith("tmp-"):
            raise CommandError(
                "invalid_conversation_id",
                "stable conversation id must not start with 'tmp-'",
            )
        if not stable and not conversation_id.startswith("tmp-"):
            raise CommandError(
                "invalid_temporary_id",
                "temporary conversation id must start with 'tmp-'",
            )
        has_title = "title" in args
        title = _optional_str(args, "title", max_len=MAX_TITLE_CHARS) if has_title else None
        previous_id = self.conversation_id
        previous_stable = self.stable
        if conversation_id == previous_id:
            self.stable = stable
            if has_title:
                self.title = title
            promoted = previous_stable is False and stable is True
            messages_cleared = False
        elif previous_stable is False and stable is True:
            # Promotion of a provisional conversation: keep messages, record alias.
            if previous_id not in self.aliases:
                self.aliases.append(previous_id)
            self.conversation_id = conversation_id
            self.stable = True
            if has_title:
                self.title = title
            promoted = True
            messages_cleared = False
        else:
            # Navigation to a different conversation identity: fresh message list.
            self.conversation_id = conversation_id
            self.stable = stable
            self.aliases = []
            self.title = title if has_title else None
            self.messages = []
            promoted = False
            messages_cleared = True
        self.route = f"/c/{conversation_id}"
        return {
            "conversation": copy.deepcopy(self._conversation_state()),
            "promoted": promoted,
            "messages_cleared": messages_cleared,
        }

    def _cmd_new_conversation(self, args: dict) -> dict:
        conversation_id = _optional_str(args, "id", max_len=128)
        if conversation_id is None:
            conversation_id = f"conv-synthetic-{self._conversation_counter}"
            default_title = f"Synthetic conversation {self._conversation_counter}"
            self._conversation_counter += 1
        else:
            default_title = "Synthetic conversation"
        conversation_id = _validate_conversation_id(conversation_id)
        stable = args.get("stable", True)
        if not isinstance(stable, bool):
            raise CommandError("invalid_argument", "argument 'stable' must be a boolean")
        if stable and conversation_id.startswith("tmp-"):
            raise CommandError("invalid_conversation_id", "stable conversation id must not start with 'tmp-'")
        if not stable and not conversation_id.startswith("tmp-"):
            raise CommandError("invalid_temporary_id", "temporary conversation id must start with 'tmp-'")
        title = _optional_str(args, "title", max_len=MAX_TITLE_CHARS)
        # A brand new conversation starts empty (unlike reset(), which seeds fixtures).
        self.conversation_id = conversation_id
        self.stable = stable
        self.aliases = []
        self.title = title if title is not None else default_title
        self.messages = []
        self.route = f"/c/{conversation_id}"
        return {"conversation": copy.deepcopy(self._conversation_state()), "messages_cleared": True}

    def _cmd_set_message_state(self, args: dict) -> dict:
        message = self._get_message(args.get("id"))
        stream_state = args.get("stream_state")
        if stream_state not in STREAM_STATES:
            raise CommandError(
                "invalid_stream_state",
                f"stream_state must be one of: {', '.join(STREAM_STATES)}",
            )
        message.stream_state = stream_state
        message.rev = self.revision + 1
        return {"message_id": message.id, "stream_state": message.stream_state}

    def _cmd_refresh(self, args: dict) -> dict:
        # Server-side state is unchanged; a browser reload is a page action.
        return {"refreshed": True}

    # --------------------------------------------------------------- state
    def _conversation_state(self) -> dict:
        return {
            "key": self.conversation_id,
            "stable": self.stable,
            "title": self.title,
            "aliases": list(self.aliases),
            "route": self.route,
        }

    def state(self) -> dict:
        """Return a JSON-ready copy of the full tab model."""
        messages = [message.to_state() for message in self.messages]
        hidden_count = sum(1 for message in messages if message["hidden"])
        streaming_count = sum(
            1 for message in messages if message["stream_state"] == "streaming" and not message["hidden"]
        )
        return {
            "tab": self.tab_id,
            "revision": self.revision,
            "synthetic": True,
            "conversation": self._conversation_state(),
            "messages": messages,
            "message_count": len(messages),
            "visible_count": len(messages) - hidden_count,
            "hidden_count": hidden_count,
            "streaming_count": streaming_count,
            "unsupported_markup": self.unsupported_markup,
            "unsupported_details": copy.deepcopy(UNSUPPORTED_DETAILS) if self.unsupported_markup else None,
        }


# ------------------------------------------------------------------- registry
class TabRegistry:
    """Thread-safe registry of per-tab models (one process = one harness run)."""

    def __init__(self, assets: AssetLibrary | None = None) -> None:
        self._assets = assets
        self._lock = threading.RLock()
        self._tabs: dict[str, TabModel] = {}

    # -------------------------------------------------------------- internal
    def _get_or_create_locked(self, tab_id: object) -> TabModel:
        tab_id = validate_tab_id(tab_id)
        tab = self._tabs.get(tab_id)
        if tab is None:
            tab = TabModel(tab_id, self._assets)
            self._tabs[tab_id] = tab
        return tab

    # --------------------------------------------------------------- public
    @property
    def lock(self) -> threading.RLock:
        return self._lock

    def tab_ids(self) -> list[str]:
        with self._lock:
            return sorted(self._tabs)

    def ensure_tab(self, tab_id: object) -> None:
        with self._lock:
            self._get_or_create_locked(tab_id)

    def state(self, tab_id: object) -> dict:
        with self._lock:
            tab = self._get_or_create_locked(tab_id)
            return tab.state()

    def execute(self, tab_id: object, command: object, args: object) -> dict:
        with self._lock:
            tab = self._get_or_create_locked(tab_id)
            return tab.execute(command, args)

    def reset_all(self) -> list[str]:
        with self._lock:
            cleared = sorted(self._tabs)
            self._tabs.clear()
            return cleared

    def summary(self) -> dict:
        with self._lock:
            return {
                "tab_count": len(self._tabs),
                "tabs": sorted(self._tabs),
                "assets_available": bool(self._assets is not None and self._assets.available),
            }
