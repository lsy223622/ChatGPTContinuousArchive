"""Escape untrusted text for the Markdown renderer.

Threat model: rendered Markdown may be opened by permissive HTML viewers.
Escaping therefore has two layers:

1. **HTML escaping everywhere** (``<script>`` -> ``&lt;script&gt;``); this alone
   kills raw HTML/script injection.
2. **Structural Markdown escaping** so text cannot open code spans, emphasis,
   links/images, tables or block-level structure (headings, blockquotes, lists,
   setext underlines).  Only *positionally dangerous* characters are escaped
   in prose (leading ``#``/``-``/``+``/ordered-list markers, table pipes,
   brackets/parens, backticks, emphasis wildcards); hyphens and underscores in
   the middle of normal text are left readable.

Inline values that are genuinely code-like (IDs, enum labels, hashes, paths)
should be rendered with :func:`code_span`, which selects a backtick fence long
enough to contain the value instead of markdown-escaping it.
"""

from __future__ import annotations

import re

_HTML_ESCAPES = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
}

#: Characters escaped everywhere in prose: they can open markdown structure
#: (code span, link/image, emphasis, table cell, strikethrough) at any position.
_ALWAYS_ESCAPE = frozenset("\\`[]()*|~")

_SETEXT_CHARS = frozenset("-=")
_ORDERED_LIST = re.compile(r"^(\s*)(\d+)([.)])")
_BACKTICK_RUN = re.compile(r"`+")


def _escape_html(text: str) -> str:
    return "".join(_HTML_ESCAPES.get(char, char) for char in text)


def _is_alnum(char: str) -> bool:
    return bool(char) and char.isalnum()


def _escape_prose_characters(text: str) -> str:
    """Escape always-dangerous characters and word-boundary underscores."""
    out: list[str] = []
    for index, char in enumerate(text):
        if char in _ALWAYS_ESCAPE:
            out.append("\\")
            out.append(char)
            continue
        if char == "_":
            previous = text[index - 1] if index > 0 else ""
            following = text[index + 1] if index + 1 < len(text) else ""
            # Intraword underscores are not emphasis in CommonMark; only
            # escape at word boundaries where _emphasis_ could start/end.
            if not (_is_alnum(previous) and _is_alnum(following)):
                out.append("\\")
            out.append(char)
            continue
        out.append(char)
    return "".join(out)


def _escape_line_structure(line: str) -> str:
    """Neutralize block-level Markdown at the start of a line."""
    stripped = line.lstrip(" ")
    if not stripped:
        return line
    indent = len(line) - len(stripped)
    body = stripped.rstrip(" ")
    if body and set(body) <= _SETEXT_CHARS:
        # Setext heading / horizontal rule made only of - or = characters.
        return line[:indent] + "\\" + stripped
    first = stripped[0]
    if first in "#+-":
        # Heading, bullet list, or horizontal rule.
        return line[:indent] + "\\" + stripped
    ordered = _ORDERED_LIST.match(line)
    if ordered:
        punct_index = ordered.start(3)
        return line[:punct_index] + "\\" + line[punct_index:]
    return line


def escape_inline(value: object) -> str:
    """Escape a single-line value for insertion into a Markdown paragraph."""
    if value is None:
        return ""
    text = str(value).replace("\r\n", "\n").replace("\r", "\n")
    text = " ".join(text.split("\n"))
    escaped = _escape_prose_characters(_escape_html(text))
    return _escape_line_structure(escaped)


def escape_block_text(value: object) -> str:
    """Escape multi-line message text, preserving line breaks safely."""
    if value is None:
        return ""
    text = str(value).replace("\r\n", "\n").replace("\r", "\n")
    escaped_lines = []
    for line in text.split("\n"):
        escaped = _escape_prose_characters(_escape_html(line))
        escaped_lines.append(_escape_line_structure(escaped))
    # Two trailing spaces = hard line break in CommonMark; safe inside any
    # paragraph and cannot start a new block on its own.
    return "  \n".join(escaped_lines)


def code_span(value: object) -> str:
    """Render a code-like value as an inline code span.

    IDs, enum labels, hashes and relative paths are displayed verbatim (no
    backslash noise).  A fence longer than any backtick run in the value keeps
    the span from being closed early; HTML is entity-escaped as defence in
    depth (validated IDs never contain those characters, so this is invisible
    in practice).
    """
    if value is None:
        return "``"
    text = str(value).replace("\r\n", " ").replace("\r", " ").replace("\n", " ")
    text = _escape_html(text)
    runs = _BACKTICK_RUN.findall(text)
    longest = max((len(run) for run in runs), default=0)
    fence = "`" * (longest + 1)
    padding = " " if text.startswith("`") or text.endswith("`") else ""
    return f"{fence}{padding}{text}{padding}{fence}"
