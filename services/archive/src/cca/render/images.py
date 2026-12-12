"""Associate archived images with component slots before rendering."""

from __future__ import annotations

from collections import Counter
from copy import deepcopy
import json
from pathlib import Path
import re
import sqlite3
from typing import Any, Callable

from .markup import visible_text


def _bundled_icons() -> frozenset[str]:
    script = (Path(__file__).parents[1] / "web/vendor/lucide-icons.js").read_text(encoding="utf-8")
    return frozenset(json.loads(script[script.index("{"):script.rindex("}") + 1]))


_BUNDLED_ICONS = _bundled_icons()


def _inline_image_frame(blocks: list, asset_key: str) -> dict[str, Any] | None:
    matches: list[dict[str, Any]] = []

    def visit(items: list) -> None:
        for block in items:
            if not isinstance(block, dict):
                continue
            children = block.get("children")
            if not isinstance(children, list):
                continue
            if block.get("component") == "asyncimage" and any(
                isinstance(child, dict) and child.get("asset_key") == asset_key for child in children
            ):
                matches.append(block)
            else:
                visit(children)

    visit(blocks)
    return matches[0] if len(matches) == 1 else None


def _structure_blocks(blocks: list):
    for block in blocks:
        if isinstance(block, dict):
            yield block
            children = block.get("children")
            if isinstance(children, list):
                yield from _structure_blocks(children)


def _expand_icon_refs(blocks: list) -> None:
    icons = {}
    for block in _structure_blocks(blocks):
        if block.get("component") != "icon":
            continue
        options = block.get("options") or {}
        children = block.get("children") or []
        if children and isinstance(options.get("svgId"), str):
            svg = children[0]
            if isinstance(svg, dict) and svg.get("kind") == "svg" and isinstance(svg.get("markup"), str):
                icons[options["svgId"]] = svg["markup"]
        elif not children and isinstance(options.get("svgRef"), str):
            markup = icons.get(options["svgRef"])
            if markup:
                block["children"] = [{"kind": "svg", "markup": markup}]


def _icon_contexts(blocks: list) -> dict[tuple, dict]:
    """Match unlabelled inline SVGs only in unambiguous, equivalent containers."""
    contexts = {}
    for parent in _structure_blocks(blocks):
        children = parent.get("children") or []
        icons = [child for child in children if child.get("component") == "icon"]
        if len(icons) != 1:
            continue
        parts = list(_structure_blocks(children))
        label = re.sub(r"[\s*\x60]+", "", "".join(str(child.get("text") or "") for child in parts))
        if label:
            key = (parent.get("component"), label, sum(child.get("component") == "icon" for child in parts))
            contexts[key] = None if key in contexts else icons[0]
    return {key: icon for key, icon in contexts.items() if icon}


def _restore_icons(structure: list, observations: list) -> None:
    targets = _icon_contexts(structure)
    sources = {}
    for observed in observations:
        for icon in _structure_blocks(observed):
            if icon.get("component") != "icon":
                continue
            name = icon.get("options", {}).get("name")
            if name:
                sources.setdefault(name, icon)
        for key, icon in _icon_contexts(observed).items():
            if key in targets:
                name = targets[key].get("options", {}).get("name")
                if name and not icon.get("options", {}).get("name"):
                    sources.setdefault(name, icon)
    for target in _structure_blocks(structure):
        if target.get("component") != "icon" or target.get("children") or "name" in target.get("bindings", {}):
            continue
        name = target.get("options", {}).get("name")
        if name in _BUNDLED_ICONS:
            continue
        source = sources.get(name)
        if source:
            for child in source.get("children", []):
                if child.get("kind") == "svg" and child.get("markup"):
                    target["children"] = [deepcopy(child)]
                    break


def _observed_image_group(block: dict[str, Any]) -> dict[str, Any] | None:
    while block.get("component") in ("row", "box"):
        children = block.get("children")
        if not isinstance(children, list) or len(children) != 1 or not isinstance(children[0], dict):
            return None
        block = children[0]
    if block.get("component") not in {"grid", "imagecollage", "asyncimagegroup"}:
        return None
    tiles = block.get("children")
    if not isinstance(tiles, list) or len(tiles) < 2:
        return None
    for tile in tiles:
        while isinstance(tile, dict) and tile.get("component") in ("box", "grid-item", "asyncimage"):
            children = tile.get("children")
            if not isinstance(children, list) or len(children) != 1:
                return None
            tile = children[0]
        if not isinstance(tile, dict) or tile.get("kind") != "image":
            return None
    return block


def _section_image_groups(blocks: list, *, observed: bool) -> dict:
    sections: dict[str, list[tuple[list, int, dict]]] = {}

    def visit(items: list, heading: str = "", parent: str = "") -> None:
        for index, block in enumerate(items):
            if not isinstance(block, dict):
                continue
            text = block.get("text")
            if block.get("component") == "title":
                text = " ".join(str(part.get("text", "")) for part in
                                _structure_blocks(block.get("children", [])))
                heading = visible_text(text, keep_short_lines=True)
            elif isinstance(text, str):
                if block.get("kind") == "heading":
                    heading = visible_text(text, keep_short_lines=True)
                elif not observed and block.get("kind") == "markdown":
                    headings = re.findall(r"^ {0,3}#{1,6}[ \t]+(.+)$", text, re.MULTILINE)
                    if headings:
                        heading = visible_text(headings[-1], keep_short_lines=True)
            grid = _observed_image_group(block) if observed else (
                block if block.get("component") == "asyncimagegroup" and not block.get("children") else None
            )
            if observed and block.get("kind") == "image" and parent != "asyncimage":
                if index > 0 and isinstance(items[index - 1], dict) and items[index - 1].get("kind") == "image":
                    continue
                images = []
                for item in items[index:]:
                    if not isinstance(item, dict) or item.get("kind") != "image":
                        break
                    images.append(item)
                grid = {"kind": "layout", "component": "asyncimagegroup",
                        "options": {}, "children": images}
            if heading and grid is not None:
                sections.setdefault(heading, []).append((items, index, grid))
            elif isinstance(block.get("children"), list):
                visit(block["children"], heading, block.get("component", ""))

    visit(blocks)
    return {name: matches[0] for name, matches in sections.items() if len(matches) == 1}


def _card_title(parts: list[dict[str, Any]]) -> str:
    for block in parts:
        text = block.get("text")
        if block.get("kind") not in {"paragraph", "markdown"} or not isinstance(text, str) or not text.strip():
            continue
        markup = block.get("inline_markdown")
        leading_line = (markup if isinstance(markup, str) and markup.strip() else text).strip().splitlines()[0]
        line = leading_line.strip()
        match = re.fullmatch(r"\*\*([^*]+)\*\*", line)
        if match:
            return match[1]
        if re.fullmatch(r"(?:<strong>[^<]+</strong>\s*)+", line):
            return line.replace("<strong>", "").replace("</strong>", "")
        return ""
    return ""


def _image_contexts(blocks: list, *, card_titles: bool = False) -> dict[str, dict[str, Any]]:
    rows: dict[str, list[dict[str, Any]]] = {}
    for row in _structure_blocks(blocks):
        if row.get("kind") != "layout" or row.get("component") in {"asyncimage", "asyncimagegroup"}:
            continue
        children = row.get("children")
        if not isinstance(children, list):
            continue
        parts = list(_structure_blocks(children))
        images = [block for block in parts if block.get("component") == "asyncimage"]
        if not images:
            images = [
                {"kind": "layout", "component": "asyncimage", "children": [block]}
                for block in parts if block.get("kind") == "image"
            ]
        if len(images) != 1:
            continue
        lines = []
        for block in parts:
            if block.get("kind") in ("markdown", "paragraph", "heading") and isinstance(block.get("text"), str):
                lines.append(block["text"])
            elif block.get("kind") == "list" and isinstance(block.get("items"), list):
                lines.extend(item for item in block["items"] if isinstance(item, str))
        headings = [
            block for block in parts
            if block.get("component") == "title" or block.get("kind") == "heading"
        ]
        if headings:
            lines = []
            for heading in headings:
                if isinstance(heading.get("text"), str):
                    lines.append(heading["text"])
                else:
                    lines.extend(
                        part["text"] for part in _structure_blocks(heading.get("children", []))
                        if isinstance(part.get("text"), str)
                    )
        elif card_titles:
            lines = [_card_title(parts)]
        label = visible_text("\n".join(lines), keep_short_lines=True)
        if label:
            frames = rows.setdefault(label, [])
            child = images[0].get("children", [])
            if not any(frame is images[0] or (
                child and frame.get("children") and frame["children"][0] is child[0]
            ) for frame in frames):
                frames.append(images[0])
    return {label: frames[0] for label, frames in rows.items() if len(frames) == 1}


class ImagePresentation:
    def __init__(self, payload: Callable[[sqlite3.Row], dict[str, Any]]) -> None:
        self.payload = payload

    def resolve(self, structure: list, versions: list, assets: list) -> list:
        structure = deepcopy(structure)
        _expand_icon_refs(structure)
        verified = {asset["key"] for asset in assets if asset["url"] and ":inline:" in asset["key"]}
        has_icons = any(b.get("component") == "icon" and b.get("options", {}).get("name") not in _BUNDLED_ICONS
                        for b in _structure_blocks(structure))
        if not verified and not has_icons:
            return structure
        named = [(asset["name"], asset["key"]) for asset in assets
                 if asset["key"] in verified and asset.get("name")]
        counts = Counter(name for name, _ in named)
        keys_by_name = {name: key for name, key in named if counts[name] == 1}
        observations = []
        for version in reversed(versions):
            if version["stream_state"] != "settled":
                continue
            raw = self.payload(version).get("structure")
            if not isinstance(raw, list):
                continue
            # Legacy observations preserved the alt text but omitted the key.
            # Use the exact name only when both sides identify one image.
            images = [block for block in _structure_blocks(raw) if block.get("kind") == "image"]
            alts = Counter(image["alt"].strip() for image in images if isinstance(image.get("alt"), str))
            if any(not image.get("asset_key") and isinstance(image.get("alt"), str)
                   and image["alt"].strip() in keys_by_name and alts[image["alt"].strip()] == 1 for image in images):
                raw = deepcopy(raw)
                for image in _structure_blocks(raw):
                    if image.get("kind") != "image" or image.get("asset_key") or not isinstance(image.get("alt"), str):
                        continue
                    alt = image["alt"].strip()
                    if alts[alt] == 1 and alt in keys_by_name:
                        image["asset_key"] = keys_by_name[alt]
            if has_icons and any("svgRef" in (b.get("options") or {}) for b in _structure_blocks(raw)):
                raw = deepcopy(raw)
                _expand_icon_refs(raw)
            observations.append(raw)
        if has_icons and observations:
            _restore_icons(structure, observations)
        if not verified:
            return structure
        self._restore_image_contexts(structure, observations, verified)
        return self._restore_image_groups(structure, observations, verified)

    def _restore_image_contexts(
        self, structure: list[dict[str, Any]], observations: list[list],
        verified: set[str],
    ) -> None:
        # Citation chips can rewrite the trailing text of a card. Try the full
        # row text first, then a unique explicit or standalone bold title.
        for card_titles in (False, True):
            slots = {
                label: frame for label, frame in _image_contexts(structure, card_titles=card_titles).items()
                if not frame.get("children")
            }
            for raw in observations:
                if not slots:
                    break
                for label, frame in _image_contexts(raw, card_titles=card_titles).items():
                    children = frame.get("children")
                    if label not in slots or not isinstance(children, list) or len(children) != 1:
                        continue
                    image = children[0]
                    if not isinstance(image, dict) or image.get("kind") != "image":
                        continue
                    key = image.get("asset_key")
                    if isinstance(key, str) and key in verified:
                        slots.pop(label)["children"] = [deepcopy(image)]

    def _restore_image_groups(
        self, structure: list[dict[str, Any]], observations: list[list],
        keys: set[str],
    ) -> list[dict[str, Any]]:
        slots = [block for block in _structure_blocks(structure)
                 if block.get("component") == "asyncimagegroup" and not block.get("children")]
        if not slots:
            return structure
        sections = _section_image_groups(structure, observed=False)
        restored = structure
        needs_single = len(slots) == len(keys) == 1
        for raw in observations:
            for heading, (_, _, grid) in _section_image_groups(raw, observed=True).items():
                if heading not in sections:
                    continue
                if not any(block.get("asset_key") in keys for block in _structure_blocks([grid])
                           if block.get("kind") == "image" and isinstance(block.get("asset_key"), str)):
                    continue
                items, index, _ = sections.pop(heading)
                items[index] = deepcopy(grid)
            if needs_single and not slots[0].get("children"):
                frame = _inline_image_frame(raw, next(iter(keys)))
                if frame:
                    slots[0].clear()
                    slots[0].update(deepcopy(frame))
                    break
            elif not sections:
                break
        return restored
