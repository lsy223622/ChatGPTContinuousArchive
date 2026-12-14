"""Derive structured blocks from the provider's authoring markup.

Provider history captures keep the assistant message exactly as it was
authored: markdown prose mixed with JSX-like GenUI component markup such as
``<box>``, ``<radio-group>``, ``<checkbox>``, ``<input>``, ``<slider>``,
``<svg>`` or ``GenUI.issueNewTurn(...)``. Live DOM captures only see the
*rendered* result of that markup, so they lose the inline diagrams, the hidden
option prompts and the controls that were never interacted with.

Instead of stitching versions together, the renderers call
:func:`derive_structure` for versions that do not carry a DOM ``structure``
payload: the authoring markup becomes the same structured block list that the
DOM extractor produces, extended with ``markdown``, ``svg`` and ``widget``
blocks. Both the Markdown export and the local viewer then render one version
with its complete content.

The parser is intentionally conservative and static: it reads literals that
are visible in the authoring text (string and array defaults from
``DIL.useState``), keeps everything else as a labelled fallback, and never
executes or evaluates JavaScript.
"""

from __future__ import annotations

import ast
import json
import math
import re
from decimal import Decimal, ROUND_HALF_UP
from html import escape as html_escape
from textwrap import dedent
from urllib.parse import urlsplit
from typing import Any

#: Upper bound for one embedded diagram, to keep events and renders bounded.
MAX_SVG_MARKUP = 200_000

#: Authoring markup uses JSX attribute names (``textAnchor``); SVG/Markdown
#: consumers expect the hyphenated presentation names.  Keep both spellings in
#: sync with the viewer's alias table in ``web/app.js``.
_JSX_ATTR_ALIASES = {
    "viewbox": "viewBox",
    "preserveaspectratio": "preserveAspectRatio",
    "fillopacity": "fill-opacity",
    "fillrule": "fill-rule",
    "strokewidth": "stroke-width",
    "strokelinecap": "stroke-linecap",
    "strokelinejoin": "stroke-linejoin",
    "strokedasharray": "stroke-dasharray",
    "strokeopacity": "stroke-opacity",
    "textanchor": "text-anchor",
    "dominantbaseline": "dominant-baseline",
    "fontsize": "font-size",
    "fontweight": "font-weight",
    "fontfamily": "font-family",
    "fontstyle": "font-style",
    "letterspacing": "letter-spacing",
    "stopcolor": "stop-color",
    "stopopacity": "stop-opacity",
    "gradientunits": "gradientUnits",
    "gradienttransform": "gradientTransform",
    "patternunits": "patternUnits",
    "clippathunits": "clipPathUnits",
    "clippath": "clip-path",
    "markerstart": "marker-start",
    "markermid": "marker-mid",
    "markerend": "marker-end",
    "textlength": "textLength",
    "lengthadjust": "lengthAdjust",
    "startoffset": "startOffset",
    "stddeviation": "stdDeviation",
}
_BRACE_ATTR_RE = re.compile(
    r"\s+[A-Za-z_][A-Za-z0-9_:.-]*\s*=\s*\{[^{}]*\}"
)
_ATTR_RE = re.compile(r"([A-Za-z_][A-Za-z0-9_:.-]*)(\s*=\s*)")
_UNQUOTED_ATTR_RE = re.compile(r"([A-Za-z_][A-Za-z0-9_:.-]*)=([^\s\"'/>]+)")


def normalize_svg_markup(markup: str) -> str:
    """Normalize JSX authoring attributes so Markdown/SVG consumers can parse it.

    Values that reference component state (``width={a.x}``) cannot be resolved
    outside the page runtime, so those attributes are dropped rather than
    emitted as invalid SVG.
    """
    cleaned = _BRACE_ATTR_RE.sub("", markup)

    def fix(match: re.Match[str]) -> str:
        name = match.group(1)
        alias = _JSX_ATTR_ALIASES.get(name.lower())
        if alias is None or alias == name:
            return match.group(0)
        return alias + match.group(2)

    return _UNQUOTED_ATTR_RE.sub(r'\1="\2"', _ATTR_RE.sub(fix, cleaned))

def _format_number(value: float) -> str:
    if abs(value - round(value)) < 1e-9:
        return str(int(round(value)))
    return f"{value:.4f}".rstrip("0").rstrip(".")


def _parse_js_items(source: str) -> list[dict[str, Any]]:
    """Parse ``[{key: "literal", n: 1}, …]`` into plain dictionaries."""
    items: list[dict[str, Any]] = []
    for obj in _JS_OBJECT_RE.finditer(source):
        fields: dict[str, Any] = {}
        for field in _JS_FIELD_RE.finditer(obj.group(1)):
            name = field.group(1)
            if field.group(2) is not None:
                fields[name] = _unescape(field.group(2))
            elif field.group(3) is not None:
                fields[name] = _unescape(field.group(3))
            else:
                fields[name] = float(field.group(4))
        if fields:
            items.append(fields)
    return items


def _literal_template_items(source: str) -> list[dict[str, Any] | list | str | int | float]:
    if re.match(r"\[\s*\{", source):
        return _parse_js_items(source)
    try:
        rows = json.loads(source)
    except (ValueError, RecursionError):
        return []
    if not isinstance(rows, list) or not all(type(row) in (list, str, int, float) for row in rows):
        return []
    return rows


def _resolve_placeholder(
    match: re.Match[str], variable: str, item: dict[str, Any] | list | str | int | float
) -> str:
    if match.group(1) != variable:
        return match.group(0)
    field, position, arithmetic = match.group(2, 3, 4)
    if field is None and position is None and isinstance(item, (str, int, float)):
        value = item
    elif field is not None and isinstance(item, dict):
        value = item.get(field)
    elif position is not None and isinstance(item, list):
        index = int(position)
        value = item[index] if index < len(item) else None
    else:
        return match.group(0)
    if isinstance(value, str):
        if field is not None:
            return value
        return html_escape(value).replace("{", "&#123;").replace("}", "&#125;")
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return ""
    try:
        if not math.isfinite(value):
            return ""
    except OverflowError:
        return ""
    for operator, raw in _ARITHMETIC_RE.findall(arithmetic or ""):
        number = float(raw)
        if operator == "+":
            value += number
        elif operator == "-":
            value -= number
        elif operator == "*":
            value *= number
        elif operator == "/" and number:
            value /= number
    if not math.isfinite(value):
        return ""
    if match[5] and abs(value) < 1e16:
        return str(Decimal(value).quantize(Decimal(1).scaleb(-int(match[5])), rounding=ROUND_HALF_UP))
    return _format_number(value)


_PERCENT_WIDTH_RE = re.compile(r'\bwidth=\{`\$\{([\w.\s*/()]{1,128})\}%`\}')


def _percent_width(match: re.Match[str], variable: str, item: dict[str, Any]) -> str:
    """Read numeric products and ratios in bar widths without evaluating scripts."""
    def number(node: ast.expr) -> float:
        if isinstance(node, ast.Constant) and type(node.value) in (int, float):
            return float(node.value)
        if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id == variable:
            value = item.get(node.attr)
            if isinstance(value, float):
                return value
        if isinstance(node, ast.BinOp):
            if isinstance(node.op, ast.Mult):
                return number(node.left) * number(node.right)
            if isinstance(node.op, ast.Div):
                return number(node.left) / number(node.right)
        raise ValueError

    try:
        value = number(ast.parse(match[1].strip(), mode="eval").body)
    except (SyntaxError, ValueError, ArithmeticError):
        return match[0]
    if not 0 <= value <= 100:
        return match[0]
    return f'width="{_format_number(value)}%"'


def _loop_icon_names(template: str, variable: str, value: str) -> str:
    """Resolve chained literal choices in an icon name inside a string loop."""
    choice = re.compile(rf'{re.escape(variable)}\s*===\s*"([^"]*)"\s*\?\s*"([\w-]+)"\s*:\s*')

    def resolve(match: re.Match[str]) -> str:
        source = match[1].strip()
        result = None
        while branch := choice.match(source):
            if result is None and branch[1] == value:
                result = branch[2]
            source = source[branch.end():]
        default = re.fullmatch(r'"([\w-]+)"', source)
        return f'name="{result or default[1]}"' if default else match[0]

    return re.sub(r'\bname=\{([^{}]+)\}', resolve, template)


def expand_svg_templates(markup: str) -> str:
    """Expand literal GenUI rows for both layouts and SVGs without running code."""

    def expand(match: re.Match[str]) -> str:
        items = _literal_template_items(match.group(1))
        variable, index_name, body = match.group(2, 3, 4)
        if not items or len(items) * len(body) > MAX_SVG_MARKUP:
            return match.group(0)
        parts = []
        length = 0
        for index, item in enumerate(items):
            template = body
            if isinstance(item, dict):
                template = _PERCENT_WIDTH_RE.sub(lambda m: _percent_width(m, variable, item), body)
            elif isinstance(item, str) and "<radio" in body:
                template = body.replace("value={" + variable + "}", 'value="' + html_escape(item) + '"')
            if isinstance(item, str) and "<icon" in template:
                template = _loop_icon_names(template, variable, item)
            if index_name:
                # Resolve separators against the current row, before inserting any labels.
                template = re.sub(
                    rf"\{{#if\s+{re.escape(index_name)}\s*!==\s*(\d{{1,6}})\s*\}}(.*?)\{{/if\}}",
                    lambda cond: cond[2] if index != int(cond[1]) else "", template, flags=re.S,
                )
                template = _PLACEHOLDER_RE.sub(
                    lambda m: _resolve_placeholder(m, index_name, index), template,
                )
            rendered = _PLACEHOLDER_RE.sub(
                lambda placeholder: _resolve_placeholder(placeholder, variable, item),
                template,
            )
            length += len(rendered)
            if length > MAX_SVG_MARKUP:
                return match.group(0)
            parts.append(rendered)
        return "".join(parts)

    return _EACH_BLOCK_RE.sub(expand, markup)




_MARKUP_TOKEN_RE = re.compile(
    r"^ {0,3}(?P<fence>`{3,}|~{3,})[^\n]*(?:\n|$)"
    r"|^(?P<indented> {4}|\t)[^\n]*(?:\n|$)"
    r'|(?P<state>\{@body\s+const\s+\[\w+,\s*\w+\]\s*=\s*DIL\.useState\((?:\d+|"(?:[^"\\\n]|\\.)*"|\{[^\n]*?\}|\[[^\n]*?\])\)\})'
    r"|(?P<collection>\{@body\s+const\s+\w+\s*=\s*\[\s*\{)"
    r"|(?P<ticks>`+)|(?P<reference><(?:Link|Cite|Entity)(?=[\s/>]))"
    r"|(?P<pua>\ue200[^\ue201]+\ue201)"
    r"|<(?:svg|box|row|grid|form|CodeBlock|WritingBlock|AsyncImageGroup|list|card|callout|progress|tabs|carousel)(?=[\s/>])",
    re.IGNORECASE | re.MULTILINE,
)
_TICK_RUN_RE = re.compile(r"`+")
_STATE_STRING_RE = re.compile(
    r"\{@body\s+const\s+\[\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*[A-Za-z_][A-Za-z0-9_]*\s*\]"
    r"\s*=\s*DIL\.useState\(\s*\"((?:[^\"\\\\]|\\\\.)*)\"\s*\)\s*\}"
)
_STATE_NUMBER_RE = re.compile(
    r"\{@body\s+const\s+\[\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*[A-Za-z_][A-Za-z0-9_]*\s*\]"
    r"\s*=\s*DIL\.useState\(\s*(-?\d+(?:\.\d+)?)\s*\)\s*\}"
)
_STATE_BOOLEAN_RE = re.compile(
    r"\{@body\s+const\s+\[\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*[A-Za-z_][A-Za-z0-9_]*\s*\]"
    r"\s*=\s*DIL\.useState\(\s*(true|false)\s*\)\s*\}"
)
_STATE_ARRAY_RE = re.compile(
    r"\{@body\s+const\s+\[\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*[A-Za-z_][A-Za-z0-9_]*\s*\]"
    r"\s*=\s*DIL\.useState\(\s*\[(.*?)\]\s*\)\s*\}"
)
_ARRAY_LITERAL_RE = re.compile(
    r"\{@body\s+const\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*\[(.*?)\]\s*\}"
)
_STRING_LITERAL_RE = re.compile(r"\"((?:[^\"\\\\]|\\\\.)*)\"|'((?:[^'\\\\]|\\\\.)*)'")

_CONTROL_RE = re.compile(
    r"<(radio-group|checkbox-group|checkbox|input|textarea|slider|select)\b",
    re.IGNORECASE,
)
_ATTR_NAME_RE = re.compile(r"([A-Za-z_][A-Za-z0-9_:.-]*)\s*=\s*")
_RADIO_RE = re.compile(
    r"<radio\b([^>]*)>(.*?)</radio>", re.IGNORECASE | re.DOTALL
)
_RADIO_GROUP_RE = re.compile(
    r"<radio-group\b([^>]*)>(.*?)</radio-group>", re.IGNORECASE | re.DOTALL
)
_CHECKBOX_RE = re.compile(
    r"<checkbox\b([^>]*)>(.*?)</checkbox>", re.IGNORECASE | re.DOTALL
)
_EACH_RE = re.compile(
    r"\{#each\s+([A-Za-z_][A-Za-z0-9_.]*)\s+as\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*,\s*\w+)?\s*\}"
    r"(.*?)\{/each\}",
    re.DOTALL,
)
_INPUT_RE = re.compile(r"<input\b([^>]*)/?>", re.IGNORECASE)
_TEXTAREA_RE = re.compile(r"<textarea\b([^>]*)/?>", re.IGNORECASE)
_SLIDER_RE = re.compile(r"<slider\b([^>]*)/?>", re.IGNORECASE)
_SELECT_RE = re.compile(r"<select\b([^>]*)/?>", re.IGNORECASE)
_LABEL_RE = re.compile(r"<label\b[^>]*>(.*?)</label>", re.IGNORECASE | re.DOTALL)
_BUTTON_RE = re.compile(r"<button\b([^>]*)>(.*?)</button>", re.IGNORECASE | re.DOTALL)
_SVG_RE = re.compile(r"<svg\b[\s\S]*?</svg>", re.IGNORECASE)
_BOX_OPEN_RE = re.compile(r"<box\b", re.IGNORECASE)
_BOX_CLOSE_RE = re.compile(r"</box>", re.IGNORECASE)

_PROMPT_MAP_RE = re.compile(r"issueNewTurn\(\s*\(\s*\{(.*?)\}\s*\[", re.DOTALL)
_EACH_BLOCK_RE = re.compile(
    r"\{#each\s+(\[(?:\s*\{[\s\S]*?\}\s*|\s*\[[\s\S]*?\]\s*|[^\[\]]+)\])\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*,\s*([A-Za-z_$][A-Za-z0-9_$]*))?\s*\}"
    r"([\s\S]*?)\{/each\}",
)
_JS_OBJECT_RE = re.compile(r"\{([^{}]*)\}")
_JS_FIELD_RE = re.compile(
    r"([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*"
    r"(?:\"((?:[^\"\\\\]|\\\\.)*)\"|'((?:[^'\\\\]|\\\\.)*)'|(-?\d+(?:\.\d+)?))"
)
_PLACEHOLDER_RE = re.compile(
    r"\{([A-Za-z_$][A-Za-z0-9_$]*)(?:\.([A-Za-z_$][A-Za-z0-9_$]*)|\[\s*([0-9]{1,6})\s*\])?"
    r"((?:\s*[-+*/]\s*-?\d+(?:\.\d+)?)*)(?:\.toFixed\(([0-9])\))?\}"
)
_ARITHMETIC_RE = re.compile(r"([-+*/])\s*(-?\d+(?:\.\d+)?)")
_PROMPT_ENTRY_RE = re.compile(
    r"([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*\"((?:[^\"\\\\]|\\\\.)*)\"", re.DOTALL
)
#: Attribute values that are GenUI state references rather than literals.
_ATTR_LITERAL_RE = re.compile(r"([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*\"([^\"]*)\"")
_ATTR_EXPR_RE = re.compile(r"([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*\{([^{}]*)\}")

_STRIP_TAGS = (
    re.compile(r"<icon\b[^>]*/>", re.IGNORECASE),
    re.compile(r"<divider\b[^>]*/>", re.IGNORECASE),
)
_WRAPPER_STRIP = (
    re.compile(r"</?(?:box|card|spacer)\b[^>]*>", re.IGNORECASE),
    re.compile(r"</?row\b[^>]*>", re.IGNORECASE),
    re.compile(r"</?(?:column|col)\b[^>]*>", re.IGNORECASE),
    re.compile(r"</?grid\b[^>]*>", re.IGNORECASE),
    re.compile(r"</?grid-item\b[^>]*>", re.IGNORECASE),
    re.compile(r"</?(?:form|WritingBlock)\b[^>]*>", re.IGNORECASE),
    re.compile(r"</?(?:title|badge|caption|label|text)\b[^>]*>", re.IGNORECASE),
    re.compile(r"</?radio-group\b[^>]*>", re.IGNORECASE),
    re.compile(r"</?(?:radio|checkbox)\b[^>]*>", re.IGNORECASE),
    re.compile(r"</?button\b[^>]*>", re.IGNORECASE),
)


def _unescape(value: str) -> str:
    try:
        return json.loads(f'"{value}"')
    except ValueError:
        return value


def _clean_inline(text: str) -> str:
    cleaned = text
    for pattern in _STRIP_TAGS:
        cleaned = pattern.sub("", cleaned)
    for pattern in _WRAPPER_STRIP:
        cleaned = pattern.sub("", cleaned)
    cleaned = re.sub(r"\{#[^}]*\}", "", cleaned)
    cleaned = re.sub(r"\{/[^}]*\}", "", cleaned)
    cleaned = re.sub(r"<[^>]*>", "", cleaned)
    cleaned = re.sub(r"[ \t]+", " ", cleaned)
    return cleaned.strip()


_PUA_TOKEN_RE = re.compile(r"\ue200[^\ue201]+\ue201")


def _clean_markdown(text: str, citation_sources: Any = None) -> str:
    cleaned = text
    for pattern in _STRIP_TAGS:
        cleaned = pattern.sub("", cleaned)
    cleaned = _STATE_STRING_RE.sub("", cleaned)
    cleaned = _STATE_NUMBER_RE.sub("", cleaned)
    cleaned = _STATE_ARRAY_RE.sub("", cleaned)
    cleaned = _STATE_BOOLEAN_RE.sub("", cleaned)
    cleaned = _INDEXED_STATE_RE.sub("", cleaned)
    cleaned = _ARRAY_LITERAL_RE.sub("", cleaned)
    for pattern in _WRAPPER_STRIP:
        cleaned = pattern.sub("", cleaned)
    cleaned = re.sub(r"\{#each[^}]*\}", "", cleaned)
    cleaned = re.sub(r"\{/each\}", "", cleaned)
    return _PUA_TOKEN_RE.sub(
        lambda m: _authored_pua_reference(m.group(0), citation_sources),
        cleaned,
    )


# --- visible text -----------------------------------------------------------
#
# Version selection compares a provider capture (authoring markup, diagrams,
# controls) with a DOM capture (the rendered result).  To decide whether the
# DOM capture merely echoes the provider text, both sides are reduced to the
# text a reader would see: component tags, state expressions, diagrams and
# button labels disappear, Markdown syntax is dropped, and very short lines
# (rendered citation chips, single table cells) are ignored because the DOM
# extractor interleaves them differently than the authoring markup.

_VISIBLE_FENCE_LINE_RE = re.compile(r"^\s*(?:```|~~~)[A-Za-z0-9_+.-]*\s*$")
_VISIBLE_TABLE_SEPARATOR_RE = re.compile(r"^[\s|:-]+$")
_VISIBLE_HEADING_RE = re.compile(r"^\s*#{1,6}\s+")
_VISIBLE_LIST_RE = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s+")
_VISIBLE_QUOTE_RE = re.compile(r"^\s*>\s*")
_VISIBLE_MD_LINK_RE = re.compile(r"\[([^\]]*)\]\([^)]*\)")
_VISIBLE_EMPHASIS_RE = re.compile(r"\*\*|__|`|~~")
_VISIBLE_CITE_RE = re.compile(r"<Cite\b[^>]*?/>", re.IGNORECASE)
_VISIBLE_ENTITY_RE = re.compile(
    r"<Entity\b[^>]*?value=\"([^\"]*)\"[^>]*?/>", re.IGNORECASE
)
_VISIBLE_LINK_TAG_RE = re.compile(
    r"<Link\b[^>]*?title=\"([^\"]*)\"[^>]*?/>", re.IGNORECASE
)
_VISIBLE_SELF_CLOSING_RE = re.compile(r"<[A-Za-z][A-Za-z0-9-]*\b[^>]*?/>")
_VISIBLE_TAG_RE = re.compile(r"<[^>]*>")
_VISIBLE_SPACES_RE = re.compile(r"[ \t]+")
_VISIBLE_WHITESPACE_RE = re.compile(r"\s+")

#: Lines at most this long are layout noise (citation chips, single cells).
_VISIBLE_SHORT_LINE = 15


def _drop_element(text: str, tag: str) -> str:
    """Remove every ``<tag …>…</tag>`` element, even with braces in attrs."""
    start_re = re.compile(rf"<{tag}\b", re.IGNORECASE)
    close_tag = f"</{tag}>"
    pieces: list[str] = []
    position = 0
    while True:
        match = start_re.search(text, position)
        if match is None:
            pieces.append(text[position:])
            break
        pieces.append(text[position : match.start()])
        open_end = match.start() + len(_tag_html(text[match.start() :]))
        close_at = text.lower().find(close_tag, open_end)
        position = close_at + len(close_tag) if close_at >= 0 else open_end
    return "".join(pieces)


def _strip_brace_expressions(text: str) -> str:
    """Remove ``{…}`` expression regions, including nested braces and strings."""
    pieces: list[str] = []
    position = 0
    length = len(text)
    while position < length:
        char = text[position]
        if char != "{":
            pieces.append(char)
            position += 1
            continue
        depth = 0
        quote = ""
        end: int | None = None
        for index in range(position, length):
            current = text[index]
            if quote:
                if current == quote:
                    quote = ""
                continue
            if current in {'"', "'"}:
                quote = current
            elif current == "{":
                depth += 1
            elif current == "}":
                depth -= 1
                if depth == 0:
                    end = index + 1
                    break
        if end is None:
            pieces.append(char)
            position += 1
            continue
        pieces.append(" ")
        position = end
    return "".join(pieces)


def _visible_line(line: str) -> str:
    line = line.strip()
    if not line or _VISIBLE_FENCE_LINE_RE.match(line):
        return ""
    if _VISIBLE_TABLE_SEPARATOR_RE.match(line) and "-" in line:
        return ""
    line = _VISIBLE_QUOTE_RE.sub("", line)
    line = _VISIBLE_HEADING_RE.sub("", line)
    line = _VISIBLE_MD_LINK_RE.sub(lambda match: match.group(1), line)
    line = _VISIBLE_EMPHASIS_RE.sub("", line)
    line = _VISIBLE_LIST_RE.sub("", line)
    line = line.replace("|", " ")
    return _VISIBLE_SPACES_RE.sub(" ", line).strip()


def visible_text(markup: str, *, keep_short_lines: bool = False) -> str:
    """Reduce authoring markup or rendered DOM text to comparable plain text.

    Returns the text a reader would see, with component chrome (embedded
    diagrams, buttons, citation pills) and Markdown syntax removed.  Two
    captures of the same message - provider authoring markup and its rendered
    DOM echo - produce the same string.  Used only for comparing versions, never
    for display.
    """
    text = _SVG_RE.sub(" ", markup or "")
    text = _drop_element(text, "button")
    text = _VISIBLE_CITE_RE.sub(" ", text)
    text = _VISIBLE_ENTITY_RE.sub(lambda match: f" {match.group(1)} ", text)
    text = _VISIBLE_LINK_TAG_RE.sub(lambda match: f" {match.group(1)} ", text)
    text = _VISIBLE_SELF_CLOSING_RE.sub(" ", text)
    text = _strip_brace_expressions(text)
    text = _VISIBLE_TAG_RE.sub(" ", text)
    lines: list[str] = []
    for line in text.splitlines():
        cleaned = _visible_line(line)
        if not cleaned or (not keep_short_lines and len(cleaned) <= _VISIBLE_SHORT_LINE):
            continue
        lines.append(cleaned)
    return _VISIBLE_WHITESPACE_RE.sub(" ", " ".join(lines)).strip()


def _state_values(text: str) -> tuple[dict[str, str], dict[str, list[str]]]:
    """Read literal ``DIL.useState`` defaults visible in the authoring text."""
    strings: dict[str, str] = {}
    for name, value in _STATE_STRING_RE.findall(text):
        strings[name] = _unescape(value)
    for name, value in _STATE_NUMBER_RE.findall(text):
        strings.setdefault(name, value)
    arrays: dict[str, list[str]] = {}
    for name, body in _STATE_ARRAY_RE.findall(text):
        arrays[name] = [_unescape(item) for item in _string_literals(body)]
    for name, body in _ARRAY_LITERAL_RE.findall(text):
        arrays.setdefault(name, [_unescape(item) for item in _string_literals(body)])
    return strings, arrays


def _string_literals(body: str) -> list[str]:
    values: list[str] = []
    for first, second in _STRING_LITERAL_RE.findall(body):
        values.append(first or second)
    return values


def _tag_html(markup: str) -> str:
    """Return the opening tag at ``markup[0]`` including all attributes."""
    quote = ""
    escaped = False
    depth = 0
    for index, char in enumerate(markup):
        if quote:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == quote:
                quote = ""
            continue
        if char in {'"', "'", "`"}:
            quote = char
        elif char in "{[":
            depth += 1
        elif char in "}]":
            depth -= 1
        elif char == ">" and depth <= 0:
            return markup[: index + 1]
    return markup


def _attrs(markup: str) -> dict[str, str]:
    attrs: dict[str, str] = {}
    tag = _tag_html(markup)
    for match in _ATTR_NAME_RE.finditer(tag):
        name = match.group(1)
        rest = tag[match.end() :]
        if rest.startswith('"'):
            end = rest.find('"', 1)
            value = rest[1:end] if end > 0 else rest[1:]
            attrs[name] = _unescape(value)
        elif rest.startswith("{"):
            depth = 0
            end = len(rest)
            for index, char in enumerate(rest):
                if char == "{":
                    depth += 1
                elif char == "}":
                    depth -= 1
                    if depth == 0:
                        end = index + 1
                        break
            expr = rest[1 : end - 1].strip()
            attrs.setdefault(name, "")
            attrs[name + "~expr"] = expr
        else:
            value = re.split(r"[\s/>]", rest, maxsplit=1)[0]
            attrs[name] = value
    return attrs


def _default_for(attrs: dict[str, str], strings: dict[str, str]) -> str | None:
    expr = attrs.get("value~expr") or attrs.get("checked~expr")
    if expr:
        name = expr.split(".")[0].strip()
        return strings.get(name)
    literal = attrs.get("value")
    if literal and not literal.startswith("{"):
        return literal
    return None


def _prompts(text: str) -> dict[str, str]:
    prompts: dict[str, str] = {}
    for match in _PROMPT_MAP_RE.finditer(text):
        for key, prompt in _PROMPT_ENTRY_RE.findall(match.group(1)):
            prompts.setdefault(key, _unescape(prompt))
    return prompts


def _submit_label(region: str) -> str:
    for match in re.finditer(r"<button\b", region, re.IGNORECASE):
        opening = _tag_html(region[match.start() :])
        if "submit" not in opening and "GenUI." not in opening:
            continue
        close = region.find("</button>", match.start() + len(opening))
        if close < 0:
            continue
        inner = region[match.start() + len(opening) : close]
        label = _clean_inline(inner)
        if label:
            return label
    return ""


def _leading_text(chunk: str, strings: dict[str, str], arrays: dict[str, list[str]]) -> str:
    text = chunk
    text = re.sub(r"\{#each[^}]*\}", "", text)
    text = re.sub(r"\{/each\}", "", text)
    text = re.sub(r"\{#[^}]*\}", "", text)
    text = re.sub(r"\{/[^}]*\}", "", text)
    text = _clean_markdown(text)
    # Resolve simple ``{name}`` placeholders whose value is a known literal.
    def substitute(match: re.Match[str]) -> str:
        name = match.group(1)
        if name in strings:
            return strings[name]
        return ""

    return re.sub(r"\{([A-Za-z_][A-Za-z0-9_.]*)\}", substitute, text).strip()


def _question_of(chunk: str, strings: dict[str, str]) -> str:
    text = _leading_text(chunk, strings, {})
    lines = [line.strip() for line in text.split("\n") if line.strip()]
    while lines and not re.search(r"[A-Za-z0-9\u4e00-\u9fff]", lines[-1]):
        lines.pop()
    if not lines:
        return ""
    # Authoring text often wraps the question in Markdown emphasis; strip it so
    # the viewer and the readable Markdown can apply their own bold styling.
    return re.sub(r"^[\s*`_]+|[\s*`_]+$", "", lines[-1]).strip()


def _control_choices(
    region: str,
    label_chunk: str,
    state_strings: dict[str, str],
    prompts: dict[str, str],
) -> dict[str, Any] | None:
    group_match = _RADIO_GROUP_RE.search(region)
    if group_match is None:
        return None
    options: list[dict[str, Any]] = []
    for attrs_raw, inner in _RADIO_RE.findall(group_match.group(2)):
        attrs = _attrs(attrs_raw)
        value = attrs.get("value") or attrs.get("value~expr") or ""
        label = _clean_inline(inner)
        options.append(
            {
                "value": value,
                "label": label,
                "prompt": prompts.get(str(value), ""),
            }
        )
    if not options:
        return None
    return {
        "type": "choice",
        "name": (attrs_of_group := _attrs(group_match.group(1))).get("value~expr", ""),
        "question": _question_of(label_chunk, state_strings),
        "label": _leading_text(label_chunk, state_strings, {}) if not _question_of(
            label_chunk, state_strings
        ) else "",
        "default": _default_for(attrs_of_group, state_strings),
        "options": options,
    }


def _control_checkbox(
    region: str,
    label_chunk: str,
    state_strings: dict[str, str],
    state_arrays: dict[str, list[str]],
    prompts: dict[str, str],
) -> dict[str, Any] | None:
    defaults: list[str] = []
    labels: list[str] = []
    each_match = _EACH_RE.search(region)
    if each_match:
        source = each_match.group(1).split(".")[0]
        item_name = each_match.group(2)
        body = each_match.group(3)
        values = state_arrays.get(source, [])
        if values:
            labels = values
            selected = re.search(rf"checked=\{{(\w+)\.includes\({re.escape(item_name)}\)\}}", body)
            if selected:
                defaults = state_arrays.get(selected[1], [])
        else:
            for text_match in re.finditer(
                r"\{([A-Za-z_][A-Za-z0-9_]*)\}", body
            ):
                if text_match.group(1) == item_name:
                    labels = []
        if labels and prompts:
            labels = [
                f"{label}（{prompts[label]}）" if label in prompts else label
                for label in labels
            ]
    if not labels:
        for _, inner in _CHECKBOX_RE.findall(region):
            text = _clean_inline(inner)
            if text:
                labels.append(text)
    if not labels:
        return None
    # A live completion counter following the heading is not the question.
    label_chunk = re.sub(r"<caption\b[^>]*>\s*\{[^{}]+\}\s*/\s*\d+\s*</caption>", "", label_chunk)
    return {
        "type": "checkbox-group",
        "question": _question_of(label_chunk, state_strings),
        "defaults": defaults,
        "columns": 2 if re.search(r"<grid\s+columns=\{2\}", region) else 1,
        "options": [{"label": label} for label in labels],
    }


def _control_text(
    tag: str, attrs: dict[str, str], label_chunk: str, state_strings: dict[str, str]
) -> dict[str, Any]:
    label = ""
    label_matches = _LABEL_RE.findall(label_chunk)
    if label_matches:
        label = _clean_inline(label_matches[-1])
    placeholder = attrs.get("placeholder", "")
    default = _default_for(attrs, state_strings)
    return {
        "type": "text",
        "tag": tag,
        "label": label,
        "placeholder": placeholder,
        "default": default,
        "multiline": tag == "textarea",
        "rows": attrs.get("rows") or attrs.get("rows~expr", ""),
    }


def _control_select(attrs: dict[str, str], label_chunk: str) -> dict[str, Any]:
    label = ""
    label_matches = _LABEL_RE.findall(label_chunk)
    if label_matches:
        label = _clean_inline(label_matches[-1])
    options: list[dict[str, str]] = []
    expr = attrs.get("options~expr", "")
    for label_text, value in re.findall(
        r"label\s*:\s*\"([^\"]*)\"[^}]*?value\s*:\s*\"([^\"]*)\"", expr
    ):
        options.append({"label": _unescape(label_text), "value": _unescape(value)})
    return {
        "type": "select",
        "label": label,
        "default": attrs.get("value", ""),
        "options": options,
    }


def _control_slider(attrs: dict[str, str], label_chunk: str) -> dict[str, Any]:
    label = ""
    label_matches = _LABEL_RE.findall(label_chunk)
    if label_matches:
        label = _clean_inline(label_matches[-1])

    def number(name: str, fallback: float) -> float:
        raw = attrs.get(name) or attrs.get(name + "~expr") or ""
        try:
            return float(raw)
        except ValueError:
            return fallback

    current = attrs.get("value", "")
    if not current:
        expr = attrs.get("value~expr", "").strip()
        if re.fullmatch(r"-?\d+(?:\.\d+)?", expr):
            current = expr

    def tidy(value: float) -> float | int:
        return int(value) if float(value).is_integer() else value

    return {
        "type": "slider",
        "label": label,
        "min": tidy(number("min", 0)),
        "max": tidy(number("max", 100)),
        "step": tidy(number("step", 1)),
        "default": current,
    }


def _find_region(text: str, start: int) -> tuple[int, int]:
    """Return the span of a balanced ``<box>`` region starting at ``start``."""
    depth = 0
    index = start
    while index < len(text):
        open_match = _BOX_OPEN_RE.search(text, index)
        close_match = _BOX_CLOSE_RE.search(text, index)
        if close_match is None:
            return start, len(text)
        if open_match is not None and open_match.start() < close_match.start():
            depth += 1
            index = open_match.end()
            continue
        depth -= 1
        if depth <= 0:
            return start, close_match.end()
        index = close_match.end()
    return start, len(text)


def _looks_unresolved(value: str) -> bool:
    """True when a parsed label/option still contains generated code fragments."""
    text = value or ""
    return any(
        marker in text
        for marker in ("=>", "setSelected", "item[", "filter(", "map(", "?", "{", "}")
    )


def _mark_unresolved(control: dict[str, Any], region: str) -> None:
    """Flag controls whose labels came from generated JS instead of literals."""
    fields: list[str] = [
        control.get("label"),
        control.get("question"),
        control.get("placeholder"),
        control.get("default"),
    ]
    options = control.get("options")
    for option in options if isinstance(options, list) else []:
        if isinstance(option, dict):
            fields.append(option.get("label"))
    if any(isinstance(item, str) and _looks_unresolved(item) for item in fields):
        control["unresolved"] = True
        control["raw"] = " ".join(region.split())[:2000]


def _parse_widget(
    region: str,
    state_strings: dict[str, str],
    state_arrays: dict[str, list[str]],
    prompts: dict[str, str],
) -> dict[str, Any] | None:
    controls: list[dict[str, Any]] = []
    last_end = 0
    for match in _CONTROL_RE.finditer(region):
        tag = match.group(1).lower()
        chunk = region[last_end : match.start()]
        if tag == "radio-group":
            control = _control_choices(region[match.start() :], chunk, state_strings, prompts)
        elif tag in {"checkbox", "checkbox-group"}:
            control = _control_checkbox(
                region, chunk, state_strings, state_arrays, prompts
            )
        elif tag in {"input", "textarea"}:
            attrs = _attrs(_tag_html(region[match.start() :]))
            control = _control_text(tag, attrs, chunk, state_strings)
        elif tag == "select":
            control = _control_select(_attrs(_tag_html(region[match.start() :])), chunk)
        elif tag == "slider":
            control = _control_slider(_attrs(_tag_html(region[match.start() :])), chunk)
        else:  # pragma: no cover - defensive
            control = None
        if control is not None:
            _mark_unresolved(control, region)
            controls.append(control)
            last_end = match.end()
    if not controls:
        return None
    return {
        "kind": "widget",
        "controls": controls,
        "submit": _submit_label(region),
        "prompt": _selection_prompt(region) if len(controls) == 1 and controls[0]["type"] == "checkbox-group" else [],
    }



_LAYOUT_NAMES = frozenset({
    "carousel", "carousel-item", "table", "table-row", "table-cell",
    "box", "form", "row", "column", "grid", "grid-item", "text", "title", "caption",
    "icon", "spacer", "divider", "asyncimage", "asyncimagegroup", "br", "col", "badge", "svg", "list", "list-item",
    "pressable", "segmented-control", "label", "radio-group", "radio", "checkbox", "button", "input",
    "textarea", "select", "option", "slider", "card", "callout", "progress", "tabs", "tab",
})
_LAYOUT_TAG_RE = re.compile(
    r"<(/?)(" + "|".join(sorted(_LAYOUT_NAMES, key=len, reverse=True)) + r")(?=[\s/>])",
    re.IGNORECASE,
)
_WRITING_END_RE = re.compile(r"</WritingBlock\s*>", re.IGNORECASE)
_LAYOUT_PROPS = frozenset({
    "visibleItems", "align", "aspectRatio", "background", "color", "columns", "connector", "direction", "flex",
    "gap", "height", "justify", "marker", "max", "maxWidth", "min", "minHeight",
    "name", "padding", "percent", "placeholder", "radius", "rows", "size", "span",
    "step", "textAlign", "theme", "title", "value", "variant", "weight", "width",
})


def _layout_options(tag: str) -> dict[str, Any]:
    attrs = _attrs(tag)
    options = {
        key: attrs.get(key + "~expr", attrs.get(key))
        for key in sorted(_LAYOUT_PROPS)
        if key in attrs
    }
    if re.search(r"\stabularNums(?:=\{true\})?(?=[\s/>])", tag):
        options["tabularNums"] = True
    if re.search(r"\sborder(?=[\s/>])", tag):
        options["border"] = True
    return options


def _balanced_layout_end(text: str, start: int) -> int | None:
    stack: list[str] = []
    cursor = start
    while (match := _LAYOUT_TAG_RE.search(text, cursor)) is not None:
        if match.start() - start > MAX_SVG_MARKUP:
            return None
        tag = _tag_html(text[match.start():])
        name = match.group(2).lower()
        cursor = match.start() + len(tag)
        if name == "svg" and not match.group(1):
            svg = _SVG_RE.match(text, match.start())
            if svg is None:
                return None
            cursor = svg.end()
            continue
        if match.group(1):
            if not stack or stack.pop() != name:
                return None
            if not stack:
                return cursor
        elif not tag.endswith("/>") and name != "br":
            stack.append(name)
            if len(stack) > 24:
                return None
        elif not stack:
            return cursor
    return None


def _reference_link(url: str, title: str) -> str:
    title = " ".join(title.split())
    try:
        parts = urlsplit(url)
        usable = parts.scheme.lower() in {"http", "https"} and parts.hostname
        usable = usable and not parts.username and not parts.password
    except ValueError:
        usable = False
    if not usable or any(char.isspace() or ord(char) < 32 or char in "<>\\\x7f" for char in url):
        return ""
    label = re.sub(r"([\\\[\]*_\x60])", r"\\\1", html_escape(title or url))
    return f"[{label}](<{url}>)"


def _authored_reference(tag: str, citation_sources: Any) -> str:
    attrs = _attrs(tag)
    if tag.lower().startswith("<entity"):
        label = " ".join(attrs.get("value", "").split())
        return re.sub(r"([\\\[\]*_\x60])", r"\\\1", html_escape(label))
    if tag.lower().startswith("<link"):
        title = attrs.get("title", "").strip()
        return _reference_link(attrs.get("url", "").strip(), title) or html_escape(title)

    refs = [attrs["ref"]] if attrs.get("ref") else []
    try:
        group = json.loads(attrs.get("refs~expr", "[]"))
    except (ValueError, RecursionError):
        group = []
    if isinstance(group, list):
        refs.extend(value for value in group if isinstance(value, str) and value.strip())
    links: dict[str, str] = {}
    missing = 0
    for ref in dict.fromkeys(refs):
        source = citation_sources.get(ref) if isinstance(citation_sources, dict) else None
        url = source.get("url") if isinstance(source, dict) else None
        title = source.get("title") if isinstance(source, dict) else None
        link = _reference_link(url, title if isinstance(title, str) else "") if isinstance(url, str) else ""
        if link:
            links.setdefault(url, link)
        else:
            missing += 1
    labels = list(links.values())
    if missing:
        labels.append(f"〔引用 {missing} 条，来源未归档〕")
    return " · ".join(labels) or "〔引用来源未归档〕"


def _authored_pua_reference(token: str, citation_sources: Any) -> str:
    parts = token[1:-1].split("\ue202")
    kind = parts[0] if parts else ""
    if kind == "cite":
        refs = [ref for ref in parts[1:] if ref.strip()]
        links: dict[str, str] = {}
        missing = 0
        for ref in dict.fromkeys(refs):
            source = citation_sources.get(ref) if isinstance(citation_sources, dict) else None
            url = source.get("url") if isinstance(source, dict) else None
            title = source.get("title") if isinstance(source, dict) else None
            link = _reference_link(url, title if isinstance(title, str) else "") if isinstance(url, str) else ""
            if link:
                links.setdefault(url, link)
            else:
                missing += 1
        labels = list(links.values())
        if missing:
            labels.append(f"〔引用 {missing} 条，来源未归档〕")
        return " · ".join(labels) or "〔引用来源未归档〕"
    if kind == "entity" and len(parts) > 1:
        try:
            data = json.loads(parts[1])
        except (ValueError, RecursionError):
            return ""
        if isinstance(data, list) and len(data) >= 2 and isinstance(data[1], str):
            label = " ".join(data[1].split())
            return re.sub(r"([\\\[\]*_\x60])", r"\\\1", html_escape(label))
    return ""


_SUBMIT_STRING = r'"(?:[^"\\]|\\.)*"'
_SUBMIT_NAME = r"[A-Za-z_][A-Za-z0-9_]*"
_SUBMIT_KEY = rf"(?:{_SUBMIT_NAME}|{_SUBMIT_STRING})"
_SUBMIT_ENTRY = rf"{_SUBMIT_KEY}\s*:\s*{_SUBMIT_STRING}"
_SUBMIT_TERM_RE = re.compile(
    rf"(?P<literal>{_SUBMIT_STRING})"
    rf"|\(\s*\{{\s*(?P<mapping>{_SUBMIT_ENTRY}(?:\s*,\s*{_SUBMIT_ENTRY})*)\s*\}}\s*"
    rf"(?P<outside>\))?\s*\[\s*(?P<selection>{_SUBMIT_NAME})\s*\](?(outside)|\s*\))"
    rf"|\(\s*(?P<optional>{_SUBMIT_NAME})(?P<trim>\.trim\(\))?\s*\|\|\s*(?P<fallback>{_SUBMIT_STRING})\s*\)"
    rf"|\(\s*(?P<toggle>{_SUBMIT_NAME})\s*\?\s*(?P<yes>{_SUBMIT_STRING})\s*:\s*(?P<no>{_SUBMIT_STRING})\s*\)"
    rf"|(?P<binding>{_SUBMIT_NAME})\b"
)
_SUBMIT_ENTRY_RE = re.compile(rf"({_SUBMIT_KEY})\s*:\s*({_SUBMIT_STRING})")
_INDEXED_STATE_RE = re.compile(
    rf"\{{@body\s+const\s+\[\s*({_SUBMIT_NAME})\s*,\s*{_SUBMIT_NAME}\s*\]"
    r'\s*=\s*DIL\.useState\(\s*Array\(\s*([1-9]\d?)\s*\)\.fill\(""\)\s*\)\s*\}'
)
_INDEXED_LOOP_RE = re.compile(
    rf"\{{#each\s+({_SUBMIT_NAME})\s+as\s+({_SUBMIT_NAME})\s*,\s*({_SUBMIT_NAME})\s*\}}"
    r"((?:(?!\{#[a-z]).)*?)\{/each\}", re.DOTALL
)
_INDEXED_SUBMIT_RE = re.compile(
    rf"(?P<list>{_SUBMIT_NAME})\.map\(\s*\(\s*(?P<item>{_SUBMIT_NAME})\s*,\s*(?P<index>{_SUBMIT_NAME})\s*\)"
    r"\s*=>\s*`\$\{(?P=index)\s*\+\s*1\}\. \$\{(?P=item)\}: "
    rf"\$\{{(?P<array>{_SUBMIT_NAME})\[\s*(?P=index)\s*\]\s*\|\|\s*(?P<empty>{_SUBMIT_STRING})\}}`"
    rf"\s*\)\.join\(\s*(?P<separator>{_SUBMIT_STRING})\s*\)"
)


def _expand_indexed_fields(
    region: str, arrays: dict[str, list[str]], fields: dict[str, int],
) -> str:
    def expand(match: re.Match[str]) -> str:
        name, item, index, body = match.groups()
        values = arrays.get(name)
        input_match = re.search(rf"<input\s+value=\{{({_SUBMIT_NAME})\[{index}\]\}}", body)
        if not values or not input_match or fields.get(input_match[1]) != len(values):
            return match[0]
        return "".join(
            body.replace("{" + item + "}", value)
            .replace("{" + index + "+1}", str(offset + 1))
            .replace("[" + index + "]", "[" + str(offset) + "]")
            for offset, value in enumerate(values)
        )

    return _INDEXED_LOOP_RE.sub(expand, region)


def _selection_prompt(region: str, collection: str = "") -> list[str | dict[str, Any]]:
    """Read the visible form's join expressions without executing archived handlers."""
    for button in re.finditer(r"<button\b", region):
        action = _attrs(_tag_html(region[button.start():])).get("onClick~expr", "")
        if "GenUI.issueNewTurn" in action:
            break
    else:
        return []
    binding = re.search(r"checked=\{(\w+)\.includes\(|value=\{(\w+)\[\w+\.id\]\}", region)
    if not binding or len(action) > 8000:
        return []
    state = binding[1] or binding[2]
    if not collection:
        expr = (rf"(?:\({state}\.length\s*\?\s*)?{state}\.join\((?P<sep>{_SUBMIT_STRING})\)"
                rf"(?:\s*:\s*(?P<empty>{_SUBMIT_STRING})\))?")
        kind = "selected"
    elif binding[1]:
        expr = (rf"{collection}\.flatMap\((\w+)=>\1\.items\.filter\((\w+)=>(?P<neg>!?){state}"
                r"\.includes\(\2\[0\]\)\)\.map\((\w+)=>\4\[0\]\+"
                rf"(?P<glue>{_SUBMIT_STRING})\+\4\[1\]\)\)\.join\((?P<sep>{_SUBMIT_STRING})\)")
        kind = "items"
    else:
        expr = (rf"{collection}\.map\((\w+)=>\1\.title\+(?P<glue>{_SUBMIT_STRING})\+"
                rf"\1\.options\.find\((\w+)=>\3\.value==={state}\[\1\.id\]\)\.label\)"
                rf"\.join\((?P<sep>{_SUBMIT_STRING})\)")
        kind = "answers"
    return _literal_submit_parts(action, {}, {}, {}, {}, selection=(kind, re.compile(expr)))


def _literal_submit_parts(
    action: str, strings: dict[str, str], booleans: dict[str, bool],
    arrays: dict[str, list[str]], fields: dict[str, int],
    *, selection: tuple[str, re.Pattern[str]] | None = None,
) -> list[str | dict[str, Any]]:
    if len(action) > 8000:
        return []
    match = re.fullmatch(r"\(\s*\)\s*=>\s*GenUI\.issueNewTurn\((.*)\)\s*;?", action, re.DOTALL)
    if match is None:
        return []
    parts = []
    remaining = match.group(1).strip()
    while remaining:
        indexed = _INDEXED_SUBMIT_RE.match(remaining)
        joined = selection[1].match(remaining) if selection else None
        term = joined or indexed or _SUBMIT_TERM_RE.match(remaining)
        if term is None:
            return []
        tokens = term.groupdict()
        if joined and selection:
            part = {key: _unescape(value[1:-1]) for key, value in tokens.items() if value and key != "neg"}
            part["join"] = "excluded" if tokens.get("neg") else selection[0]
            parts.append(part)
        elif indexed:
            words = arrays.get(tokens["list"], [])
            if not words or len(words) != fields.get(tokens["array"]):
                return []
            for index, word in enumerate(words):
                if index:
                    parts.append(_unescape(tokens["separator"][1:-1]))
                parts.extend((f"{index + 1}. {word}: ", {
                    "binding": f'{tokens["array"]}[{index}]',
                    "empty": _unescape(tokens["empty"][1:-1]),
                }))
        elif tokens["literal"] is not None:
            parts.append(_unescape(tokens["literal"][1:-1]))
        elif tokens["mapping"] is not None and tokens["selection"] in strings:
            values = {
                (_unescape(key[1:-1]) if key.startswith('"') else key): _unescape(text[1:-1])
                for key, text in _SUBMIT_ENTRY_RE.findall(tokens["mapping"])
            }
            parts.append({"binding": tokens["selection"], "values": values, "default": strings[tokens["selection"]]})
        elif tokens["optional"] in strings:
            parts.append({"binding": tokens["optional"], "default": strings[tokens["optional"]],
                          "trim": bool(tokens["trim"]), "empty": _unescape(tokens["fallback"][1:-1])})
        elif tokens["toggle"] in booleans:
            parts.append({
                "binding": tokens["toggle"],
                "values": {"true": _unescape(tokens["yes"][1:-1]), "false": _unescape(tokens["no"][1:-1])},
            })
        elif tokens["binding"] in strings:
            parts.append({"binding": tokens["binding"], "default": strings[tokens["binding"]]})
        else:
            return []
        remaining = remaining[term.end():].strip()
        if not remaining:
            return parts
        if not remaining.startswith("+"):
            return []
        remaining = remaining[1:].lstrip()
    return []


def _layout_control_options(
    component: str, tag: str, strings: dict[str, str], booleans: dict[str, bool],
    arrays: dict[str, list[str]], fields: dict[str, int],
) -> dict[str, Any] | None:
    attrs = _attrs(tag)
    if component == "radio-group":
        binding = attrs.get("value~expr")
        if binding and binding not in strings:
            return None
        return {"direction": attrs.get("direction", "col"), "selected": _default_for(attrs, strings), "binding": binding}
    if component == "radio":
        value = attrs.get("value")
        return {"value": value} if value is not None and "value~expr" not in attrs else None
    if component == "checkbox":
        checked = attrs.get("checked~expr", attrs.get("checked", "false"))
        if checked in booleans:
            return {"checked": booleans[checked], "binding": checked}
        if checked in {"true", "false"}:
            return {"checked": checked == "true"}
        return None
    if component == "input":
        binding = attrs.get("value~expr", "")
        match = re.fullmatch(rf"({_SUBMIT_NAME})\[(\d{{1,2}})\]", binding)
        if match and int(match[2]) < fields.get(match[1], 0):
            return {"binding": binding, "placeholder": attrs.get("placeholder", "")}
        if binding and binding in strings:
            return {"binding": binding, "default": strings[binding], "placeholder": attrs.get("placeholder", "")}
        if not binding:
            return {"default": attrs.get("value", ""), "placeholder": attrs.get("placeholder", "")}
        return None
    if component == "textarea":
        binding = attrs.get("value~expr", "")
        rows = attrs.get("rows") or attrs.get("rows~expr") or ""
        match = re.fullmatch(rf"({_SUBMIT_NAME})\[(\d{{1,2}})\]", binding)
        if match and int(match[2]) < fields.get(match[1], 0):
            return {"binding": binding, "placeholder": attrs.get("placeholder", ""), "rows": rows}
        if binding and binding in strings:
            return {"binding": binding, "default": strings[binding], "placeholder": attrs.get("placeholder", ""), "rows": rows}
        if not binding:
            return {"default": attrs.get("value", ""), "placeholder": attrs.get("placeholder", ""), "rows": rows}
        return None
    if component == "select":
        binding = attrs.get("value~expr")
        if binding and binding not in strings:
            return None
        options: list[dict[str, str]] = []
        expr = attrs.get("options~expr", "")
        for item_match in re.finditer(
            r"label\s*:\s*(?:\"([^\"]*)\"|'([^']*)')[^}]*?value\s*:\s*(?:\"([^\"]*)\"|'([^']*)')",
            expr,
        ):
            lbl = item_match.group(1) if item_match.group(1) is not None else (item_match.group(2) or "")
            val = item_match.group(3) if item_match.group(3) is not None else (item_match.group(4) or "")
            options.append({"label": _unescape(lbl), "value": _unescape(val)})
        return {
            "binding": binding,
            "selected": _default_for(attrs, strings),
            "options": options,
        }
    if component == "option":
        return {"value": attrs.get("value", "")}
    if component == "slider":
        binding = attrs.get("value~expr")
        if binding and binding not in strings:
            return None
        return {
            "binding": binding,
            "default": _default_for(attrs, strings) or attrs.get("value", ""),
            "min": attrs.get("min") or attrs.get("min~expr") or "0",
            "max": attrs.get("max") or attrs.get("max~expr") or "100",
            "step": attrs.get("step") or attrs.get("step~expr") or "1",
        }
    return {
        "block": bool(re.search(r"\sblock(?=[\s/>])", tag)),
        "prompt": _literal_submit_parts(attrs.get("onClick~expr", ""), strings, booleans, arrays, fields),
    }


_LIVE_TAG_RE = re.compile(
    _LAYOUT_TAG_RE.pattern + r"|\{([#/:])(each|if|else)\b((?:[^{}]|\{[^{}]*\})*)\}", re.IGNORECASE,
)
_LIVE_PROPS = _LAYOUT_PROPS | {"onClick", "onChange", "checked", "disabled", "options", "lineThrough"}


def _layout_tree(
    region: str, citation_sources: Any,
    control_state: tuple[dict[str, str], dict[str, bool], dict[str, list[str]], dict[str, int]] | None = None,
    *, live: bool = False,
) -> dict[str, Any] | None:
    if "<Link " in region:
        def paired_link(match: re.Match[str]) -> str:
            label = match[2].strip()
            return (_reference_link(match[1], label) or html_escape(label)) + (match[3] or "")

        region = re.sub(r'<Link\s+url="([^"]+)">\s*([^<]*)(<icon\b[^>]*?/>)?\s*</Link>', paired_link, region)
    if not live:
        region = expand_svg_templates(region)
    if len(region) > MAX_SVG_MARKUP:
        return None
    stack: list[dict[str, Any]] = [{"children": []}]
    cursor = 0
    tags = _LIVE_TAG_RE if live else _LAYOUT_TAG_RE
    form_prompts: dict[int, list] = {}
    while (match := tags.search(region, cursor)) is not None:
        prose = dedent(_clean_markdown(region[cursor:match.start()], citation_sources)).strip()
        if prose:
            if re.search(r"<(?:Link|Cite|Entity)(?=[\s/>])", prose, re.IGNORECASE):
                stack[-1]["children"].extend(derive_structure(prose, citation_sources))
            else:
                stack[-1]["children"].append({"kind": "markdown", "text": prose})
        if len(stack) > 32:
            return None
        if live and match[3]:
            cursor = match.end()
            if match[3] == ":":
                if stack[-1].get("component") != "if":
                    return None
                stack[-1]["otherwise"] = len(stack[-1]["children"])
            elif match[3] == "/":
                if len(stack) < 2 or stack.pop()["component"] != match[4]:
                    return None
            else:
                branch = {"component": match[4], "expression": match[5].strip(), "children": []}
                stack[-1]["children"].append(branch)
                stack.append(branch)
            continue
        tag = _tag_html(region[match.start():])
        name = match.group(2).lower()
        if name == "form":
            name = "box"
        if name == "col":
            name = "column"
        cursor = match.start() + len(tag)
        if name == "svg" and not match.group(1):
            svg = _SVG_RE.match(region, match.start())
            if svg is None:
                return None
            if live:
                # Only normalize tags. An equality test in a branch is not an SVG attribute.
                markup = re.sub(r"<[^>]+>", lambda tag: normalize_svg_markup(tag[0]), expand_svg_templates(svg.group()))
            else:
                markup = normalize_svg_markup(svg.group())
            stack[-1]["children"].append({"kind": "svg", "markup": markup})
            cursor = svg.end()
            continue
        if match.group(1):
            if len(stack) < 2 or stack[-1]["component"] != name:
                return None
            form_prompts.pop(len(stack), None)
            stack.pop()
            continue
        if name in {"asyncimage", "asyncimagegroup"} and "fallback=" in tag and tag.endswith("/>"):
            attrs = _attrs(tag)
            fallback = attrs.get("fallback~expr", "")
            empty_query = re.fullmatch(r'\[\s*(?:"\s*"\s*,\s*)*(?:"\s*"\s*)?\]', attrs.get("query~expr", ""))
            if empty_query and fallback.startswith("<"):
                # Parse the supplied empty-query layout with the same tag allowlist and depth limit.
                region = fallback + region[cursor:]
                cursor = 0
                continue
        options = _layout_options(tag)
        if name == "asyncimage" and re.fullmatch(r"\d{1,3}/\d{1,3}", options.get("aspectRatio", "")):
            options["aspectRatio"] = options["aspectRatio"].replace("/", ":")
        if name in {"radio-group", "radio", "checkbox", "button", "input", "textarea", "select", "option", "slider"} and control_state is not None:
            control = _layout_control_options(name, tag, *control_state)
            if control is None:
                return None
            if name == "button" and form_prompts and "onClick" not in tag and re.search(r"\ssubmit(?=[\s/>])", tag):
                control["prompt"] = form_prompts[max(form_prompts)]
            options.update(control)
        node = {"kind": "layout", "component": name, "options": options, "children": []}
        if control_state and match[2].lower() == "form" and not tag.endswith("/>"):
            form_prompts[len(stack) + 1] = _literal_submit_parts(_attrs(tag).get("onSubmit~expr", ""), *control_state)
        if live:
            node["bindings"] = {
                key.removesuffix("~expr"): value for key, value in _attrs(tag).items()
                if key.endswith("~expr") and key.removesuffix("~expr") in _LIVE_PROPS
                and not (key == "padding~expr" and value.startswith("{"))
            }
        stack[-1]["children"].append(node)
        if not tag.endswith("/>") and name != "br":
            stack.append(node)
    return stack[0]["children"][0] if len(stack) == 1 and stack[0]["children"] else None



def _object_literal(source: str) -> Any:
    """Quote bare object keys without changing strings that contain punctuation."""
    quoted = re.sub(
        r'"(?:[^"\\]|\\.)*"|([,{]\s*)([A-Za-z_]\w*)(?=\s*:)',
        lambda part: part[0] if part[1] is None else f'{part[1]}"{part[2]}"',
        source,
    )
    return json.loads(quoted)


def _collection_widget(source: str) -> tuple[dict[str, Any], int] | None:
    """Read grouped checklists and decision forms from their data declarations."""
    declaration = re.match(
        r"\{@body\s+const\s+(\w+)\s*=\s*(\[.*?\])\}\s*((?:\{@body[^\n]*\}\s*)*)(?=<box\b)",
        source, re.S,
    )
    if not declaration:
        return None
    name, data, state = declaration.groups()
    start = declaration.end()
    end = _balanced_layout_end(source, start)
    if not end:
        return None
    region = source[start:end]
    loop = re.search(rf"\{{#each\s+{re.escape(name)}\s+as\s+(\w+)", region)
    if not loop:
        return None
    nested = re.search(rf"\{{#each\s+{re.escape(loop[1])}\.(items|options)\s+as\s+", region)
    if not nested:
        return None
    multi = nested[1] == "items"
    initial = re.search(r"DIL\.useState\((\{[^\n]*\})\)", state)
    if multi:
        if "<checkbox" not in region or not re.search(r"\.filter\(\w+=>\w+\[2\]\)\.map\(\w+=>\w+\[0\]\)", state):
            return None
    elif "<radio-group" not in region or not initial:
        return None
    try:
        groups = _object_literal(data)
        answers = _object_literal(initial[1]) if initial else {}
    except (ValueError, RecursionError):
        return None
    if not isinstance(groups, list) or not isinstance(answers, dict):
        return None
    controls = []
    for group in groups:
        if not isinstance(group, dict) or not isinstance(group.get("title"), str):
            return None
        entries = group.get(nested[1])
        if not isinstance(entries, list) or not entries:
            return None
        control = {"question": group["title"], "description": group.get("desc", ""), "options": []}
        if multi:
            key = group.get("key")
            if not isinstance(key, str):
                return None
            control.update(type="checkbox-group", question=f'{key} · {group["title"]}',
                           origin=group.get("origin", ""), defaults=[])
            for row in entries:
                if (not isinstance(row, list) or len(row) != 4 or not isinstance(row[2], bool)
                        or not all(isinstance(row[i], str) for i in (0, 1, 3))):
                    return None
                control["options"].append({"value": row[0], "label": row[1], "checked": row[2], "note": row[3]})
                if row[2]:
                    control["defaults"].append(row[1])
        else:
            if not isinstance(group.get("id"), str):
                return None
            control.update(type="choice", default=answers.get(group["id"]))
            for option in entries:
                if not isinstance(option, dict) or not all(isinstance(option.get(k), str) for k in ("label", "value")):
                    return None
                control["options"].append(option)
        controls.append(control)
    title = re.search(r"<title\b[^>]*>([^<]+)</title>", region)
    return {"kind": "widget", "grouped": True, "question": title[1] if title else "",
            "controls": controls, "submit": _submit_label(region),
            "prompt": _selection_prompt(region, name)}, end


_LIVE_STATE = re.compile(
    r"\{@body\s+const\s+\[(\w+),\s*(\w+)\]\s*=\s*DIL\.useState\(([^\n]+?)\)\}\s*"
)
_LIVE_CONST = re.compile(r"\{@body\s+const\s+(\w+)\s*=\s*([^\n]+?)\}\s*(?=\{@body|<box\b)")


def _live_layout(source: str) -> tuple[dict[str, Any], int] | None:
    """Keep expressions and loop scopes intact for the local viewer runtime."""
    start = 0
    data = {}
    initial = re.match(r"\{@body\s+const\s+(\w+)\s*=\s*(\[.*?\])\}\s*(?=\{@body\s+const\s+\[)", source, re.S)
    if initial:
        try:
            data[initial[1]] = _object_literal(initial[2])
        except (ValueError, RecursionError):
            return None
        start = initial.end()
    states = []
    while state := _LIVE_STATE.match(source, start):
        states.append({"name": state[1], "setter": state[2], "initial": state[3]})
        start = state.end()
    if not states:
        return None
    computed = {}
    while derived := _LIVE_CONST.match(source, start):
        value = derived[2]
        if value.startswith("[{"):
            try:
                value = _object_literal(re.sub(r"\x60[^\x60]*\x60", lambda m: json.dumps(m[0]), value))
            except (ValueError, RecursionError):
                return None
        computed[derived[1]] = value
        start = derived.end()
    if not source.startswith("<box", start):
        return None
    end = _balanced_layout_end(source, start)
    if not end:
        return None
    region = source[start:end]
    prompt = None
    if "GenUI.issueNewTurn" in region:
        # Only take over data-driven forms the literal form reader cannot expand.
        if not re.search(r"<(?:radio-group|select)\b", region) or region.count("GenUI.issueNewTurn") != 1:
            return None
        action = re.search(r"(?:onSubmit|onClick)=\{\s*\(\s*\)\s*=>\s*GenUI\.issueNewTurn\((.*?)\)\s*\}", region, re.S)
        if not action or not (re.search(r'\.find\(|\.toUpperCase\(|===\s*"[^"]+"\s*\?', action[1])
                              or ".map((" in action[1] and "||" in region and "<radio-group" in region
                              or ".join(" in action[1] and "<checkbox" in region and "<radio-group" in region):
            return None
        prompt = action[1]
        try:
            for state in states:
                state["literal"] = _object_literal(state["initial"])
                if not isinstance(state["literal"], (str, dict, list)):
                    return None
        except (ValueError, RecursionError):
            return None
    else:
        dynamic_choice = computed and "<radio-group" in region and ".find(" in source[:start]
        ranked_scores = initial and "<slider" in region and ".sort(" in source[:start]
        controls = (initial or re.fullmatch(r'\d+|"\d+"', states[0]["initial"])) and re.search(
            r"<(?:segmented-control|pressable|checkbox)\b", region
        )
        if not (controls or dynamic_choice or ranked_scores):
            return None
    tree = _layout_tree(region, None, live=True)
    if tree is None:
        return None
    # Adjacent panels can share state, including setters used by only one panel.
    while panel := re.match(r"\s*<box\b", source[end:]):
        offset = end + panel[0].index("<")
        limit = _balanced_layout_end(source, offset)
        if not limit or not any(re.search(rf"\b{s['setter']}\b", source[offset:limit]) for s in states):
            break
        sibling = _layout_tree(source[offset:limit], None, live=True)
        if sibling is None:
            break
        tree = {"kind": "layout", "component": "box", "options": {"gap": 3}, "children": [tree, sibling]}
        end = limit
    tree["runtime"] = {"data": data, "states": states, "computed": computed}
    if prompt:
        tree["runtime"]["prompt"] = prompt
        tree["runtime"]["conditional"] = "{#if" in region
        tree["options"]["localForm"] = True
    return tree, end


def derive_structure(text: str, citation_sources: Any = None) -> list[dict[str, Any]]:
    """Convert provider authoring markup into renderable structure blocks."""
    if not text or not text.strip():
        return []
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    state_strings, state_arrays = _state_values(text)
    state_booleans = {name: value == "true" for name, value in _STATE_BOOLEAN_RE.findall(text)}
    indexed_fields = {name: int(size) for name, size in _INDEXED_STATE_RE.findall(text)}
    indexed_lists = {}
    if indexed_fields:
        for name, body in _ARRAY_LITERAL_RE.findall(text):
            try:
                items = json.loads(f"[{body}]")
            except (ValueError, RecursionError):
                continue
            if all(isinstance(item, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,80}", item) for item in items):
                indexed_lists[name] = items
    prompts = _prompts(text)
    blocks: list[dict[str, Any]] = []
    buffer: list[str] = []
    index = 0

    def flush() -> None:
        cleaned = "".join(buffer).strip("\n")
        buffer.clear()
        if cleaned.strip():
            blocks.append({"kind": "markdown", "text": cleaned})

    while token := _MARKUP_TOKEN_RE.search(text, index):
        buffer.append(_clean_markdown(text[index:token.start()]))
        index = token.start()
        fence = token.group("fence")
        ticks = token.group("ticks")
        if fence:
            closing = re.compile(
                rf"^ {{0,3}}{re.escape(fence[0])}{{{len(fence)},}}[ \t]*(?:\n|$)",
                re.MULTILINE,
            ).search(text, token.end())
            end = closing.end() if closing else len(text)
            buffer.append(text[index:end])
            index = end
            continue
        if ticks:
            closing = next(
                (run for run in _TICK_RUN_RE.finditer(text, token.end()) if run.group() == ticks),
                None,
            )
            end = closing.end() if closing else token.end()
            buffer.append(text[index:end])
            index = end
            continue
        if token.group("collection") or token.group("state"):
            source = text[index:index + MAX_SVG_MARKUP]
            collection = _collection_widget(source) or _live_layout(source)
            if collection:
                flush()
                widget, length = collection
                blocks.append(widget)
                index += length
                continue
            # Leave unrelated declarations to the existing literal-state parser.
            next_index = token.end()
            following = _MARKUP_TOKEN_RE.search(text, next_index)
            end = following.start() if following else len(text)
            buffer.append(_clean_markdown(text[index:end]))
            index = end
            continue
        if token.group("indented"):
            buffer.append(token.group())
            index = token.end()
            continue
        if token.group("reference"):
            tag = _tag_html(text[index:])
            if tag.endswith("/>"):
                buffer.append(_authored_reference(tag, citation_sources))
                index += len(tag)
                continue
        if token.group("pua"):
            buffer.append(_authored_pua_reference(token.group("pua"), citation_sources))
            index = token.end()
            continue
        if token.group().lower().startswith("<svg"):
            match = _SVG_RE.match(text, index)
            if match is not None:
                markup = normalize_svg_markup(expand_svg_templates(match.group(0).strip()))
                flush()
                if len(markup) <= MAX_SVG_MARKUP:
                    blocks.append({"kind": "svg", "markup": markup})
                else:
                    blocks.append({"kind": "unsupported", "component": "svg_size_limit"})
                index = match.end()
                continue
        if token.group().lower() == "<codeblock":
            opening = _tag_html(text[index:])
            inner_start = index + len(opening)
            close = re.compile(r"</CodeBlock\s*>", re.IGNORECASE).search(text, inner_start)
            if close:
                language = _attrs(opening).get("language", "")
                if not re.fullmatch(r"[a-zA-Z0-9_+#.-]{1,64}", language):
                    language = ""
                code = text[inner_start:close.start()].strip("\n")
                # Keep embedded Markdown fences inside the literal code.
                width = max((len(run[0]) for run in _TICK_RUN_RE.finditer(code)), default=0)
                delimiter = "`" * max(3, width + 1)
                buffer.append(f"\n{delimiter}{language}\n{code}\n{delimiter}\n")
                index = close.end()
                continue
        if token.group().lower().startswith("<writingblock"):
            opening = _tag_html(text[index:])
            inner_start = index + len(opening)
            close = _WRITING_END_RE.search(text, inner_start)
            if close:
                flush()
                blocks.append({"kind": "writing", "children": derive_structure(text[inner_start:close.start()], citation_sources)})
                index = close.end()
                continue
        if _BOX_OPEN_RE.match(text, index) or token.group().lower().startswith(
            ("<form", "<asyncimagegroup", "<list", "<row", "<grid", "<card", "<callout", "<progress", "<tabs", "<carousel")
        ):
            layout_end = _balanced_layout_end(text, index)
            start, end = (index, layout_end) if layout_end else _find_region(text, index)
            region = text[start:end]
            controls = {tag.lower() for tag in _CONTROL_RE.findall(region)}
            if layout_end is not None and controls and controls <= {"radio-group", "checkbox", "input", "textarea", "select", "slider"}:
                expanded = expand_svg_templates(_expand_indexed_fields(region, indexed_lists, indexed_fields))
                layout = None if "{#" in expanded else _layout_tree(
                    expanded, citation_sources, (state_strings, state_booleans, indexed_lists, indexed_fields),
                )
                if layout is not None:
                    layout["options"]["localForm"] = True
                    flush()
                    blocks.append(layout)
                    index = end
                    continue
            if controls:
                widget = _parse_widget(region, state_strings, state_arrays, prompts)
                if widget is not None:
                    widget["question"] = _question_of(
                        "".join(buffer),
                        state_strings,
                    )
                    flush()
                    blocks.append(widget)
                    index = end
                    continue
            if layout_end is not None:
                layout = _layout_tree(region, citation_sources)
                if layout is not None:
                    flush()
                    blocks.append(layout)
                    index = end
                    continue
            if "<svg" in region:
                # A presentational wrapper can carry an inline diagram; keep
                # the diagram verbatim instead of flattening it into prose.
                flush()
                inner_start = start + len(_tag_html(text[start:]))
                inner_end = end - len("</box>") if region.endswith("</box>") else end
                blocks.extend(derive_structure(text[inner_start:inner_end], citation_sources))
                index = end
                continue
            buffer.append(_clean_markdown(region))
            index = end
            continue
        buffer.append(token.group())
        index = token.end()
    buffer.append(_clean_markdown(text[index:]))
    flush()
    return [block for block in blocks if _has_content(block)]


def _has_content(block: dict[str, Any]) -> bool:
    kind = block.get("kind")
    if kind == "markdown":
        return bool(str(block.get("text") or "").strip())
    if kind == "svg":
        return bool(str(block.get("markup") or "").strip())
    if kind == "widget":
        return bool(block.get("controls"))
    return True
