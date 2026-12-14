"""Regression cases for shared presentation of archived components."""
import unittest
from copy import deepcopy

from cca.render.images import ImagePresentation
from cca.render.markup import derive_structure
from cca.render.readable import ReadableMarkdownRenderer


class ImagePresentationTests(unittest.TestCase):
    def setUp(self):
        self.key = "synthetic:inline:picture"
        self.image = {"kind": "image", "asset_key": self.key}
        self.frame = {"kind": "layout", "component": "asyncimage",
                      "options": {"aspectRatio": "16:9"}, "children": [self.image]}
        self.assets = [{"key": self.key, "url": "/synthetic"}]
        self.resolver = ImagePresentation(lambda version: version["payload"])

    def test_inline_icons_use_name_or_unique_context_without_image_assets(self):
        source = derive_structure('<box><icon name="custom"/> **Status**</box><row><icon name="copy"/></row>')
        svg = {"kind": "svg", "markup": "<svg><circle r=\"5\"/></svg>"}
        icon = {"kind": "layout", "component": "icon", "children": [svg]}
        observed = [dict(icon, options={"name": "copy"}), {
            "kind": "layout", "component": "box", "children": [icon, {"kind": "paragraph", "text": "Status"}],
        }]
        versions = [{"stream_state": "settled", "payload": {"structure": observed}}]
        result = self.resolver.resolve(source, versions, [])
        self.assertEqual(result[0]["children"][0]["children"], [svg])
        self.assertEqual(result[1]["children"][0]["children"], [])
        self.assertEqual(source[0]["children"][0]["children"], [])
        observed.append(observed[-1])
        ambiguous = self.resolver.resolve(source, versions, [])
        self.assertEqual(ambiguous[0]["children"][0]["children"], [])

    def test_icon_references_are_local_to_one_message(self):
        svg = {"kind": "svg", "markup": "<svg><circle r='5'/></svg>"}
        first = {"kind": "layout", "component": "icon", "options": {"svgId": "0"}, "children": [svg]}
        copy = {"kind": "layout", "component": "icon", "options": {"svgRef": "0"}, "children": []}
        result = self.resolver.resolve([first, copy], [], [])
        self.assertEqual(result[1]["children"], [svg])
        self.assertEqual(self.resolver.resolve([copy], [], [])[0]["children"], [])
        self.assertEqual(copy["children"], [])

    def test_old_snapshot_is_used_without_mutating_source(self):
        source = derive_structure('<AsyncImageGroup query={["example"]}/>')
        original = deepcopy(source)
        versions = [{"stream_state": "settled", "payload": {"structure": [self.frame]}}]
        versions += [{"stream_state": "settled", "payload": {}}] * 12
        result = self.resolver.resolve(source, versions, self.assets)
        self.assertEqual(self.frame, result[0])
        self.assertEqual(original, source)

    def test_nested_section_restores_the_matching_grid(self):
        source = derive_structure('<box><title>Section</title><AsyncImageGroup query={["example"]}/></box>')
        grid = {"kind": "layout", "component": "grid", "children": [self.frame, self.frame]}
        observed = [{"kind": "layout", "component": "box", "children": [
            {"kind": "heading", "text": "Section"}, grid,
        ]}]
        result = self.resolver.resolve(source, [
            {"stream_state": "settled", "payload": {"structure": observed}},
        ], self.assets)
        self.assertEqual(grid, result[0]["children"][1])

    def test_unverified_image_is_not_inserted(self):
        source = derive_structure('<AsyncImageGroup query={["example"]}/>')
        result = self.resolver.resolve(source, [
            {"stream_state": "settled", "payload": {"structure": [self.frame]}},
        ], [{"key": self.key, "url": None}])
        self.assertEqual(source, result)

    def test_same_card_resolves_from_a_legacy_snapshot_and_from_keyed_captures(self):
        source = derive_structure('<box><title>Campus</title><AsyncImage/></box>')
        legacy_image = {"kind": "image", "alt": "Campus photo"}
        keyed_image = {**legacy_image, "asset_key": self.key}
        other_key = "synthetic:inline:other"
        assets = [
            {"key": self.key, "name": "Campus photo", "url": "/synthetic"},
            {"key": other_key, "name": "Campus photo", "url": "/other"},
        ]

        def observe(image):
            return {"stream_state": "settled", "payload": {"structure": [
                {"kind": "layout", "component": "box", "children": [
                    {"kind": "heading", "text": "Campus"},
                    {"kind": "layout", "component": "asyncimage", "children": [image]},
                ]},
            ]}}

        legacy = observe(legacy_image)
        keyed = observe(keyed_image)
        for scenario, versions, available in (
            ("legacy archive", [legacy], assets[:1]),
            ("new capture with an ambiguous name", [keyed], assets),
            ("recaptured archive after provider sync", [legacy, keyed, {"stream_state": "settled", "payload": {}}], assets),
        ):
            with self.subTest(scenario=scenario):
                result = self.resolver.resolve(source, versions, available)
                self.assertEqual([keyed_image], result[0]["children"][1]["children"])
        unavailable = {"kind": "image", "alt": None, "source_unavailable": True}
        result = self.resolver.resolve(source, [observe(unavailable)], [])
        self.assertEqual([unavailable], result[0]["children"][1]["children"])
        result = self.resolver.resolve(source, [keyed, observe(unavailable)], assets)
        self.assertEqual([keyed_image], result[0]["children"][1]["children"])
        self.assertNotIn("asset_key", legacy_image)

    def test_markdown_does_not_mark_a_populated_frame_missing(self):
        renderer = ReadableMarkdownRenderer.__new__(ReadableMarkdownRenderer)
        lines = []
        renderer._append_block(lines, self.frame)
        self.assertNotIn("[图片未归档]", lines)
        self.assertIn("[图片]", lines)

    def test_titled_container_matches_despite_rendered_button_text(self):
        frame = {"kind": "layout", "component": "asyncimage", "children": []}
        source = [{"kind": "layout", "component": "box", "children": [
            {"kind": "layout", "component": "title", "children": [
                {"kind": "markdown", "text": "Unique example"},
            ]}, frame, {"kind": "paragraph", "text": "Read source"},
        ]}]
        observed = deepcopy(source)
        observed[0]["children"][1] = self.frame
        observed[0]["children"][-1]["text"] = "Rendered image caption"
        result = self.resolver.resolve(source, [
            {"stream_state": "settled", "payload": {"structure": observed}},
        ], self.assets)
        self.assertEqual(self.frame["children"], result[0]["children"][1]["children"])

    def test_ambiguous_repeated_titles_do_not_assign_images(self):
        def box(frame):
            return {"kind": "layout", "component": "box", "children": [
                {"kind": "layout", "component": "title", "children": [
                    {"kind": "paragraph", "text": "Repeated heading"},
                ]}, frame,
            ]}
        slot = {"kind": "layout", "component": "asyncimage", "children": []}
        source = [box(deepcopy(slot)), box(deepcopy(slot))]
        observed = [box(deepcopy(self.frame)), box(deepcopy(self.frame))]
        result = self.resolver.resolve(source, [
            {"stream_state": "settled", "payload": {"structure": observed}},
        ], self.assets)
        self.assertEqual(source, result)

    def test_empty_image_query_uses_the_authored_layout(self):
        source = '<box><AsyncImageGroup query={[""]} fallback={<box><text>Practice Test</text></box>} /></box>'
        self.assertEqual(derive_structure(source), derive_structure('<box><box><text>Practice Test</text></box></box>'))

    def test_ordered_slots_require_complete_distinct_images(self):
        source = derive_structure('<box><AsyncImage query="one"/><AsyncImage query="two"/></box>')
        second = deepcopy(self.frame)
        second["children"][0]["asset_key"] = "synthetic:inline:second"
        versions = [{"stream_state": "settled", "payload": {"structure": [self.frame, second]}}]
        self.assertEqual(source, self.resolver.resolve(source, versions, self.assets))
        result = self.resolver.resolve(source, versions, self.assets + [{"key": "synthetic:inline:second", "url": "/two"}])
        self.assertEqual([second["children"][0]], result[0]["children"][1]["children"])

    def test_flat_observed_images_are_grouped_under_their_unique_heading(self):
        source = derive_structure('## Unique section\n\n<AsyncImageGroup query={["one","two"]}/>')
        image_two = {"kind": "image", "asset_key": "synthetic:inline:second"}
        observed = [{"kind": "heading", "text": "Unique section"}, self.image, image_two]
        result = self.resolver.resolve(source, [
            {"stream_state": "settled", "payload": {"structure": observed}},
        ], self.assets + [{"key": image_two["asset_key"], "url": "/second"}])
        self.assertEqual([self.image, image_two], result[1]["children"])

    def test_plain_image_inside_a_titled_box_matches_the_authored_frame(self):
        source = derive_structure('<box><title>Unique box</title><AsyncImage query="example"/></box>')
        observed = [{"kind": "layout", "component": "box", "children": [
            {"kind": "layout", "component": "title", "children": [
                {"kind": "paragraph", "text": "Unique box"},
            ]}, self.image,
        ]}]
        result = self.resolver.resolve(source, [
            {"stream_state": "settled", "payload": {"structure": observed}},
        ], self.assets)
        self.assertEqual([self.image], result[0]["children"][1]["children"])


    def test_canonical_collage_restores_an_authored_image_group(self):
        source = derive_structure('## Gallery\n\n<AsyncImageGroup query={["example"]}/>')
        collage = {"kind": "layout", "component": "imagecollage",
                   "options": {"aspectRatio": "2:1"}, "children": [self.image, self.image]}
        result = self.resolver.resolve(source, [
            {"stream_state": "settled", "payload": {"structure": [
                {"kind": "heading", "text": "Gallery"}, collage,
            ]}},
        ], self.assets)
        self.assertEqual(collage, result[1])
