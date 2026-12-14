"""Read-only local web viewer (same loopback port, no bearer token).

The viewer is a derived surface over the archive: raw events, SQLite rows and
blobs are never modified by viewing.  These tests use the offline synthetic
harness only.
"""

from __future__ import annotations

from cca.api.server import create_server
from cca.multi_account import AccountRouter
from cca.rebuild import rebuild_from_raw
from cca.render.images import _visible_assets

from tests.support import ArchiveTestBase, EventFactory, HttpClient

CONTENT = b"viewer attachment payload"
MISSING_NAME = "missing.bin"


class ViewerApiTests(ArchiveTestBase):
    def test_shifted_numeric_image_reference_needs_unique_same_message_evidence(self):
        saved = {"key": "m:inline:a", "name": "photo", "url": "/blob", "mime": "image/jpeg",
                 "status": "verified_blob"}
        missing = dict(saved, key="m:asset:0", url=None, status="referenced_only")
        other = dict(missing, key="m:attachment:0")
        aliases = {("m:asset:1", saved["key"])}
        self.assertEqual(_visible_assets([missing, saved], aliases.copy(), []), [saved])
        shifted = dict(missing, key="m:asset:1")
        self.assertEqual(_visible_assets([missing, shifted, saved], aliases.copy(), []), [saved])
        self.assertEqual(_visible_assets([other, saved], aliases.copy(), []), [other, saved])
        ambiguous = [missing, saved, dict(saved, key="m:inline:b")]
        self.assertEqual(_visible_assets(ambiguous, aliases.copy(), []), ambiguous)

    def setUp(self) -> None:
        super().setUp()
        self.router = AccountRouter(self.service)
        self.service.account_router = self.router
        self._seed()

    # --- fixtures --------------------------------------------------------------
    def _asset_id(self, asset_key: str) -> str:
        row = self.db_rows("SELECT id FROM asset_refs WHERE asset_key = ?", (asset_key,))
        self.assertEqual(1, len(row), f"asset reference {asset_key} was not projected")
        return row[0]["id"]

    def _seed(self) -> None:
        factory = self.factory
        self.post_events_results(
            [
                factory.conversation_observed(
                    "conv-viewer",
                    title="Viewer   chat\n",
                    visible_message_refs=["m1", "m2"],
                ),
                factory.message_observed(
                    "conv-viewer", "m1", "Hello viewer", role="user"
                ),
                factory.message_observed(
                    "conv-viewer",
                    "m2",
                    "First answer",
                    role="assistant",
                    at="2026-10-20T00:00:05.000Z",
                ),
                factory.message_observed(
                    "conv-viewer",
                    "m2",
                    "Second answer",
                    role="assistant",
                    at="2026-10-20T00:00:09.000Z",
                ),
                factory.asset_referenced(
                    "conv-viewer",
                    "m1",
                    "asset-viewer-1",
                    display_name="notes.txt",
                    mime_hint="text/plain",
                    byte_size_hint=len(CONTENT),
                ),
            ]
        )
        self.conversation_id = self.db_rows(
            "SELECT id FROM conversations WHERE source_key = ?", ("conv-viewer",)
        )[0]["id"]
        self.asset_id = self._asset_id("asset-viewer-1")
        upload = self.client.post(
            f"/v1/assets?asset_ref_id={self.asset_id}", CONTENT, token=self.token
        )
        self.assertEqual(200, upload.status, upload.body[:300])
        self.post_events_results(
            [
                factory.asset_referenced(
                    "conv-viewer",
                    "m2",
                    "asset-viewer-2",
                    display_name=MISSING_NAME,
                    mime_hint="application/octet-stream",
                    byte_size_hint=7,
                )
            ]
        )
        self.missing_id = self._asset_id("asset-viewer-2")

    # --- static assets ---------------------------------------------------------
    def test_viewer_html_and_assets_are_served_without_a_token(self) -> None:
        for path, expected_type in (
            ("/viewer", "text/html"),
            ("/viewer/", "text/html"),
            ("/viewer/app.css", "text/css"),
            ("/viewer/genui.js", "text/javascript"),
            ("/viewer/app.js", "text/javascript"),
            ("/viewer/vendor/markdown-it.min.js", "text/javascript"),
            ("/viewer/vendor/temml.min.js", "text/javascript"),
            ("/viewer/favicon.svg", "image/svg+xml"),
        ):
            result = self.client.get(path)
            self.assertEqual(200, result.status, f"{path}: {result.body[:200]}")
            self.assertTrue(
                result.headers["content-type"].startswith(expected_type),
                f"{path}: {result.headers['content-type']}",
            )
            self.assertGreater(len(result.body), 0, path)
        html = self.client.get("/viewer").body.decode("utf-8")
        self.assertIn("/viewer/app.css", html)
        self.assertIn("/viewer/app.js", html)
        self.assertIn("conversation-list", html)

    # --- accounts --------------------------------------------------------------
    def test_accounts_list_marks_the_legacy_root_as_default(self) -> None:
        payload = self.get_json("/viewer/api/accounts", token=None)
        accounts = payload["accounts"]
        self.assertEqual(1, len(accounts), accounts)
        account = accounts[0]
        self.assertEqual("local", account["id"])
        self.assertTrue(account["legacy"])
        self.assertTrue(account["default"])
        self.assertEqual(1, account["conversations"])
        self.assertIn("本机历史归档", account["label"])

    def test_conversation_list_requires_evidence_beyond_the_url(self) -> None:
        factory = self.factory
        self.post_events_results([
            factory.conversation_observed("address-only", title=None),
            factory.conversation_observed("confirmed-title", title="Confirmed title"),
            factory.message_observed("untitled-message", "real-message", "Visible message"),
            factory.asset_referenced("untitled-asset", "media", "attachment"),
            factory.conversation_observed("confirmed-history", title=None, completeness="provider_history_api"),
        ])
        path = "/viewer/api/accounts/local/conversations"
        result = self.get_json(path, token=None)
        self.assertEqual(5, result["total"])
        self.assertEqual(5, len(result["conversations"]))
        self.assertEqual(3, sum(item["title"] == "（无标题会话）" for item in result["conversations"]))
        self.assertEqual(3, self.get_json(path + "?q=%E6%97%A0%E6%A0%87%E9%A2%98", token=None)["total"])
        account = self.get_json("/viewer/api/accounts", token=None)["accounts"][0]
        self.assertEqual(5, account["conversations"])
        self.post_events_results([
            factory.message_observed("address-only", "arrived", "Loaded after the shell"),
        ])
        self.assertEqual(6, self.get_json(path, token=None)["total"])

    def test_conversations_list_and_search(self) -> None:
        payload = self.get_json("/viewer/api/accounts/local/conversations", token=None)
        self.assertEqual(1, payload["total"])
        self.assertEqual("local", payload["account"])
        item = payload["conversations"][0]
        self.assertEqual(self.conversation_id, item["id"])
        self.assertEqual("Viewer chat", item["title"])
        self.assertEqual(2, item["message_count"])
        self.assertIsNotNone(item["last_seen_at"])

        matched = self.get_json(
            "/viewer/api/accounts/local/conversations?q=Second", token=None
        )
        self.assertEqual(1, matched["total"])
        self.assertEqual("Viewer chat", matched["conversations"][0]["title"])
        hit = matched["conversations"][0]["search_hits"][0]
        self.assertEqual(("Second", " answer", 0), (hit["match"], hit["after"], hit["occurrence"]))
        self.assertEqual(1, matched["conversations"][0]["search_hit_count"])
        self.assertEqual(0, self.get_json(
            "/viewer/api/accounts/local/conversations?q=First", token=None,
        )["total"])
        title_only = self.get_json(
            "/viewer/api/accounts/local/conversations?q=Viewer%20chat", token=None,
        )
        self.assertEqual(1, title_only["total"])
        self.assertEqual([], title_only["conversations"][0]["search_hits"])

        empty = self.get_json(
            "/viewer/api/accounts/local/conversations?q=zzz-not-there", token=None
        )
        self.assertEqual(0, empty["total"])
        self.assertEqual([], empty["conversations"])

        page = self.get_json(
            "/viewer/api/accounts/local/conversations?limit=1&offset=0", token=None
        )
        self.assertEqual(1, page["total"])
        self.assertEqual(1, len(page["conversations"]))

    def test_sidebar_orders_by_message_time_after_recapture(self) -> None:
        path = "/viewer/api/accounts/local/conversations"
        original_time = "2026-09-01T00:00:00.000Z"
        updates = [
            ("conv-viewer", "m2", "Second answer", original_time, "2026-11-02T00:00:10.000Z"),
            ("conv-provider-new", "new", "Newer message", "2026-10-01T00:00:00.000Z",
             "2026-11-01T00:00:00.000Z"),
        ]
        self.post_events_results([
            self.factory.message_observed(
                conversation, key, text, at=observed_at, provider_created_at=sent_at,
                completeness="provider_history_api",
            )
            for conversation, key, text, sent_at, observed_at in updates
        ])
        before = self.get_json(path, token=None)["conversations"]
        self.assertEqual([False, True], [row["id"] == self.conversation_id for row in before])
        older = before[1]
        self.assertEqual(original_time, older["last_activity_at"])

        recaptured_at = "2026-11-03T00:00:00.000Z"
        self.post_events_results([
            self.factory.conversation_observed("conv-viewer", at=recaptured_at),
            self.factory.message_observed(
                "conv-viewer", "m2", "Second answer", at=recaptured_at,
            )
        ])
        after = self.get_json(path, token=None)["conversations"]
        self.assertEqual(recaptured_at, after[1]["last_seen_at"])
        self.assertGreater(after[1]["last_seen_at"], after[0]["last_seen_at"])
        self.assertEqual(
            [(row["id"], row["last_activity_at"]) for row in before],
            [(row["id"], row["last_activity_at"]) for row in after],
        )
        self.assertEqual(
            original_time,
            self.get_json(path + "/" + self.conversation_id, token=None)["conversation"]["last_activity_at"],
        )

    # --- conversation detail ---------------------------------------------------
    def test_detail_uses_latest_settled_version_and_orders_messages(self) -> None:
        payload = self.get_json(
            "/viewer/api/accounts/local/conversations/" + self.conversation_id,
            token=None,
        )
        conversation = payload["conversation"]
        self.assertEqual(self.conversation_id, conversation["id"])
        self.assertEqual("Viewer chat", conversation["title"])
        self.assertEqual(2, conversation["message_count"])
        self.assertEqual(0, conversation["skipped_nodes"])

        messages = payload["messages"]
        self.assertEqual(["user", "assistant"], [message["role"] for message in messages])
        self.assertEqual(
            ["Hello viewer", "Second answer"], [message["text"] for message in messages]
        )
        self.assertEqual(1, messages[0]["versions"])
        self.assertEqual(2, messages[1]["versions"])

        user_asset = messages[0]["assets"][0]
        self.assertEqual("notes.txt", user_asset["name"])
        self.assertEqual("verified_blob", user_asset["status"])
        self.assertEqual(len(CONTENT), user_asset["size"])
        self.assertEqual(
            f"/viewer/api/accounts/local/assets/{self.asset_id}", user_asset["url"]
        )
        missing = messages[1]["assets"][0]
        self.assertEqual("referenced_only", missing["status"])
        self.assertIsNone(missing["url"])

        provenance = payload["provenance"]
        self.assertEqual("visible_dom_only", provenance["evidence"])
        self.assertIsNotNone(provenance["snapshot_at"])
        self.assertIsInstance(provenance["warnings"], list)
        self.assertTrue(provenance["notes"])

        # --- capture source ------------------------------------------------------
        self.assertEqual(["dom", "dom"], [message["source"] for message in messages])

    def test_tool_output_groups_only_adjacent_interpreter_code(self) -> None:
        events = [self.factory.conversation_observed("tools", title="Tools")]
        for i, (text, warning) in enumerate([
            ("```python3\nprint(1)\n```", None),
            ("Reply", None),
            ("```unknown\nprint(2)\n```", None),
            ("2", "history_api_tool_output"),
            ("print(3)", "history_api_tool_code"),
        ]):
            event = self.factory.message_observed(
                "tools", f"tool-{i}", text, sequence=i + 1,
                completeness="provider_history_api", content_kind="markdown",
            )
            if warning:
                event["payload"]["warnings"].append(warning)
            events.append(event)
        self.post_events_results(events)
        cid = self.db_rows("SELECT id FROM conversations WHERE title = 'Tools'")[0]["id"]
        messages = self.get_json("/viewer/api/accounts/local/conversations/" + cid, token=None)["messages"]
        self.assertEqual([msg["tool_kind"] for msg in messages], [None, None, "code", "output", "code"])

    def test_provider_timestamp_is_the_displayed_send_time(self) -> None:
        factory = self.factory
        self.post_events_results(
            [
                factory.conversation_observed("conv-time", title="Times"),
                factory.message_observed(
                    "conv-time",
                    "time-1",
                    "后端原文消息",
                    role="assistant",
                    at="2026-11-01T03:00:00.000Z",
                    completeness="provider_history_api",
                    provider_created_at="2026-10-27T08:15:42.779Z",
                    provider_updated_at="2026-10-27T08:16:10.120Z",
                ),
                factory.message_observed(
                    "conv-time",
                    "time-2",
                    "只有网页捕获的消息",
                    role="user",
                    at="2026-11-01T03:00:05.000Z",
                ),
            ]
        )
        conversation_id = self.db_rows(
            "SELECT id FROM conversations WHERE title = 'Times'"
        )[0]["id"]
        payload = self.get_json(
            "/viewer/api/accounts/local/conversations/" + conversation_id,
            token=None,
        )
        first, second = payload["messages"]
        self.assertEqual("2026-10-27T08:15:42.779Z", first["at"])
        self.assertTrue(first["at_is_provider"])
        self.assertEqual("2026-10-27T08:16:10.120Z", first["finished_at"])
        self.assertEqual("2026-11-01T03:00:00.000Z", first["observed_at"])
        self.assertEqual("2026-11-01T03:00:05.000Z", second["at"])
        self.assertFalse(second["at_is_provider"])

    # --- provider-first latest settled version ---------------------------------
    def test_dom_echo_of_provider_text_keeps_provider_version(self) -> None:
        factory = self.factory
        provider_text = "## 最终方案\n\n我们使用**本地归档**保存完整对话内容。"
        self.post_events_results(
            [
                factory.conversation_observed("conv-echo", title="Echo"),
                factory.message_observed(
                    "conv-echo",
                    "echo-1",
                    provider_text,
                    role="assistant",
                    at="2026-10-27T08:15:42.779Z",
                    completeness="provider_history_api",
                ),
                factory.message_observed(
                    "conv-echo",
                    "echo-1",
                    "最终方案\n我们使用本地归档保存完整对话内容。",
                    role="assistant",
                    at="2026-10-31T17:12:35.533Z",
                ),
            ]
        )
        conversation_id = self.db_rows(
            "SELECT id FROM conversations WHERE source_key = ?", ("conv-echo",)
        )[0]["id"]
        payload = self.get_json(
            "/viewer/api/accounts/local/conversations/" + conversation_id, token=None
        )
        message = payload["messages"][0]
        # The newer DOM capture only echoes the provider's visible text, so the
        # provider capture (with its authoring markup) is displayed instead.
        self.assertEqual("provider", message["source"])
        self.assertEqual(provider_text, message["text"])
        self.assertIn("**本地归档**", message["text"])
        self.assertNotIn("DOM", message["text"])

    def test_dom_version_with_different_text_is_labelled_dom(self) -> None:
        factory = self.factory
        self.post_events_results(
            [
                factory.conversation_observed("conv-dom-source", title="DOM source"),
                factory.message_observed(
                    "conv-dom-source",
                    "dom-1",
                    "旧版本答案：这一段内容与后来的网页捕获文本不一致。",
                    role="assistant",
                    stream_state="streaming",
                    at="2026-10-27T08:15:42.779Z",
                    completeness="provider_history_api",
                ),
                factory.message_observed(
                    "conv-dom-source",
                    "dom-1",
                    "新版本答案：网页捕获到了这一段不同的文本。",
                    role="assistant",
                    at="2026-10-31T17:12:35.533Z",
                ),
            ]
        )
        conversation_id = self.db_rows(
            "SELECT id FROM conversations WHERE source_key = ?",
            ("conv-dom-source",),
        )[0]["id"]
        payload = self.get_json(
            "/viewer/api/accounts/local/conversations/" + conversation_id, token=None
        )
        message = payload["messages"][0]
        # The newest DOM capture does not echo the provider text: show it and
        # mark the message as DOM-sourced.
        self.assertEqual("dom", message["source"])
        self.assertEqual("新版本答案：网页捕获到了这一段不同的文本。", message["text"])

    def test_provider_refresh_after_dom_capture_keeps_provider_source(self) -> None:
        factory = self.factory
        self.post_events_results(
            [
                factory.conversation_observed("conv-floor", title="Floor"),
                factory.message_observed(
                    "conv-floor",
                    "floor-1",
                    "provider 原文：**旧文本**",
                    role="assistant",
                    at="2026-10-27T08:15:42.779Z",
                    completeness="provider_history_api",
                ),
                factory.message_observed(
                    "conv-floor",
                    "floor-1",
                    "网页捕获的新文本",
                    role="assistant",
                    at="2026-10-31T17:12:35.533Z",
                ),
                # A provider refresh observed after the DOM capture confirms the
                # message: the DOM copy is only an older rendered echo.
                factory.conversation_observed(
                    "conv-floor",
                    title="Floor",
                    completeness="provider_history_api",
                    at="2026-11-01T05:37:13.665Z",
                    extra={"source": "history_api"},
                ),
            ]
        )
        conversation_id = self.db_rows(
            "SELECT id FROM conversations WHERE source_key = ?", ("conv-floor",)
        )[0]["id"]
        payload = self.get_json(
            "/viewer/api/accounts/local/conversations/" + conversation_id, token=None
        )
        message = payload["messages"][0]
        self.assertEqual("provider", message["source"])
        self.assertEqual("provider 原文：**旧文本**", message["text"])

    def test_provider_view_keeps_observed_crop_for_its_single_inline_image(self) -> None:
        asset_key = "image-message:inline:abc"
        provider = 'Before\n\n<AsyncImageGroup query={["example"]}/>\n\nAfter'
        frame = {
            "kind": "layout", "component": "asyncimage",
            "options": {"aspectRatio": "16:9"},
            "children": [{"kind": "image", "asset_key": asset_key}],
        }
        self.post_events_results([
            self.factory.message_observed(
                "conv-viewer", "image-message", "Before\nAfter",
                at="2026-10-25T00:00:00.000Z", structure=[frame],
            ),
            self.factory.asset_referenced(
                "conv-viewer", "image-message", asset_key, mime_hint="image/png",
                byte_size_hint=None,
            ),
            self.factory.message_observed(
                "conv-viewer", "image-message", provider, content_kind="markdown",
                completeness="provider_history_api", at="2026-10-25T00:00:01.000Z",
            ),
        ])
        upload = self.client.post(
            "/v1/assets?asset_ref_id=" + self._asset_id(asset_key), CONTENT, token=self.token,
        )
        self.assertEqual(200, upload.status)
        payload = self.get_json(
            "/viewer/api/accounts/local/conversations/" + self.conversation_id, token=None,
        )
        message = next(message for message in payload["messages"] if message["text"] == provider)
        self.assertEqual("provider", message["source"])
        self.assertEqual(frame, message["structure"][1])

    def test_provider_view_matches_image_cards_despite_different_citation_labels(self) -> None:
        message_key = "cited-image-cards"
        alpha, beta = [f"{message_key}:inline:{name}" for name in ("alpha", "beta")]

        def card(title: str, citation: str, key: str) -> dict:
            return {"kind": "layout", "component": "row", "children": [
                {"kind": "layout", "component": "asyncimage", "children": [{"kind": "image", "asset_key": key}]},
                {"kind": "layout", "component": "column", "children": [
                    {"kind": "paragraph", "text": title, "inline_markdown": f"<strong>{title}</strong>"},
                    {"kind": "paragraph", "text": "Course details"},
                    {"kind": "paragraph", "text": citation},
                ]},
            ]}

        provider = "\n\n".join(
            f'<row>\n<AsyncImage query="{title}"/>\n<col>\n\n**{title}**\n\nCourse details\n\n'
            f'Official programme information\n\n</col>\n</row>'
            for title in ("Programme Alpha", "Programme Beta")
        )
        self.post_events_results([
            self.factory.message_observed(
                "conv-viewer", message_key, "Observed cards", at="2026-10-25T00:00:00.000Z",
                structure=[card("Programme Beta", "Beta +1", beta), card("Programme Alpha", "Alpha +2", alpha)],
            ),
            *(self.factory.asset_referenced("conv-viewer", message_key, key, mime_hint="image/png", byte_size_hint=None)
              for key in (beta, alpha)),
            self.factory.message_observed(
                "conv-viewer", message_key, provider, content_kind="markdown",
                completeness="provider_history_api", at="2026-10-25T00:00:01.000Z",
            ),
        ])
        for key in (alpha, beta):
            upload = self.client.post("/v1/assets?asset_ref_id=" + self._asset_id(key), CONTENT, token=self.token)
            self.assertEqual(200, upload.status)
        payload = self.get_json("/viewer/api/accounts/local/conversations/" + self.conversation_id, token=None)
        message = next(item for item in payload["messages"] if item["text"] == provider)
        self.assertEqual("provider", message["source"])
        self.assertEqual([alpha, beta], [row["children"][0]["children"][0]["asset_key"] for row in message["structure"]])

    def test_provider_view_reuses_unambiguous_legacy_image_alt(self) -> None:
        message_key = "legacy-inline"
        programme_names = ("Programme A", "Programme B")
        provider = "\n\n".join(
            f'<box>\n\n**{index}. {name}**\n\n<AsyncImage/>\n\nOriginal citation\n</box>'
            for index, name in enumerate(programme_names, 1)
        )
        witnessed = [
            {"kind": "layout", "component": "box", "children": [
                {"kind": "paragraph", "text": f"{index}. {name}",
                 "inline_markdown": f"<strong>{index}. </strong><strong>{name}</strong>"},
                {"kind": "layout", "component": "asyncimage", "children": [{"kind": "image", "alt": alt}]},
                {"kind": "paragraph", "text": "Rendered citation"},
            ]}
            for index, (name, alt) in enumerate(zip(programme_names, ("Campus A", "Campus B")), 1)
        ]
        assets = [(f"{message_key}:inline:{i}", alt) for i, alt in enumerate(("Campus B", "Campus A", "Campus B"))]
        self.post_events_results([
            self.factory.message_observed("conv-viewer", message_key, "Observed", structure=witnessed,
                                          at="2026-10-25T00:00:00.000Z"),
            *(self.factory.asset_referenced("conv-viewer", message_key, key, display_name=alt,
                                            mime_hint="image/png", byte_size_hint=None) for key, alt in assets),
            self.factory.message_observed("conv-viewer", message_key, provider, content_kind="markdown",
                                          completeness="provider_history_api", at="2026-10-25T00:00:01.000Z"),
        ])
        for key, _ in assets:
            upload = self.client.post("/v1/assets?asset_ref_id=" + self._asset_id(key), CONTENT, token=self.token)
            self.assertEqual(200, upload.status)
        payload = self.get_json("/viewer/api/accounts/local/conversations/" + self.conversation_id, token=None)
        message = next(item for item in payload["messages"] if item["text"] == provider)
        self.assertEqual("provider", message["source"])
        first, second = [box["children"][1] for box in message["structure"]]
        self.assertEqual(assets[1][0], first["children"][0]["asset_key"])
        self.assertEqual([], second["children"])

    def test_provider_view_restores_multiple_grids_under_their_own_headings(self) -> None:
        message_key = "gallery-message"
        keys = [f"{message_key}:inline:{index}" for index in range(4)]

        def grid(pair: list[str]) -> dict:
            return {
                "kind": "layout", "component": "grid", "options": {"columns": "2"},
                "children": [
                    {"kind": "layout", "component": "asyncimage", "options": {"aspectRatio": "1:1"},
                     "children": [{"kind": "image", "asset_key": key}]}
                    for key in pair
                ],
            }

        before, after = grid(keys[:2]), grid(keys[2:])
        snapshot = [
            {"kind": "heading", "text": "Second scheme"}, after,
            {"kind": "heading", "text": "First scheme"}, before,
        ]
        provider = (
            '## First scheme\n\n<AsyncImageGroup query={["first"]}/>\n\n'
            '## Second scheme\n\n<AsyncImageGroup query={["second"]}/>'
        )
        self.post_events_results([
            self.factory.message_observed(
                "conv-viewer", message_key, "Second scheme\nFirst scheme",
                at="2026-10-25T00:00:00.000Z", structure=snapshot,
            ),
            self.factory.message_observed(
                "conv-viewer", message_key, provider, content_kind="markdown",
                completeness="provider_history_api", at="2026-10-25T00:00:01.000Z",
            ),
            *(self.factory.asset_referenced(
                "conv-viewer", message_key, key, mime_hint="image/png", byte_size_hint=None,
            ) for key in keys),
        ])
        for key in keys:
            upload = self.client.post("/v1/assets?asset_ref_id=" + self._asset_id(key), CONTENT, token=self.token)
            self.assertEqual(200, upload.status)
        payload = self.get_json(
            "/viewer/api/accounts/local/conversations/" + self.conversation_id, token=None,
        )
        message = next(message for message in payload["messages"] if message["text"] == provider)
        self.assertEqual([before, after], message["structure"][1::2])
        self.assertEqual(set(keys), {asset["key"] for asset in message["assets"] if asset["url"]})

    def test_same_text_structure_update_is_visible(self) -> None:
        for at, structure in (
            ("2026-11-01T00:00:00.000Z", [{"kind": "paragraph", "text": "Run make"}]),
            (
                "2026-11-01T00:00:01.000Z",
                [{"kind": "paragraph", "text": "Run make", "inline_markdown": "Run `make`"}],
            ),
        ):
            self.post_events_results([
                self.factory.message_observed(
                    "conv-viewer", "same-text", "Run make", at=at, structure=structure,
                ),
            ])
        path = "/viewer/api/accounts/local/conversations/" + self.conversation_id
        for rebuilt in (False, True):
            with self.subTest(rebuilt=rebuilt):
                if rebuilt:
                    self.server.stop()
                    report = rebuild_from_raw(self.root, apply=True, force=True)
                    self.assertTrue(report["ok"], report)
                    self.assertTrue(report["applied"], report)
                    self.server = create_server(self.root, port=0)
                    self.server.start_in_thread()
                    self.client = HttpClient(self.server.port)
                payload = self.get_json(path, token=None)
                message = next(entry for entry in payload["messages"] if entry["text"] == "Run make")
                self.assertEqual("Run `make`", message["structure"][0]["inline_markdown"])

    def test_attachment_response_types_and_generated_filenames(self) -> None:
        for mime, disposition, content_type, suffix in [
            ("text/html", "attachment", "application/octet-stream", ".html"),
            ("image/svg+xml", "attachment", "application/octet-stream", ".svg"),
            ("image/png", "inline", "image/png", ".png"),
        ]:
            with self.subTest(mime=mime):
                key = "viewer-type-" + suffix
                self.post_events_results([self.factory.asset_referenced(
                    "conv-viewer", "m1", key, mime_hint=mime, display_name=None,
                    byte_size_hint=len(CONTENT),
                )])
                asset_id = self._asset_id(key)
                upload = self.client.post(
                    f"/v1/assets?asset_ref_id={asset_id}", CONTENT, token=self.token
                )
                self.assertEqual(200, upload.status)
                result = self.client.get(f"/viewer/api/accounts/local/assets/{asset_id}")
                self.assertEqual(CONTENT, result.body)
                self.assertEqual(content_type, result.headers["content-type"])
                self.assertTrue(result.headers["content-disposition"].startswith(disposition + ";"))
                self.assertIn(f'filename="asset-{asset_id[:8]}{suffix}"', result.headers["content-disposition"])

    def test_verified_asset_bytes_are_served_and_references_are_not(self) -> None:
        result = self.client.get(
            f"/viewer/api/accounts/local/assets/{self.asset_id}"
        )
        self.assertEqual(200, result.status, result.body[:200])
        self.assertEqual(CONTENT, result.body)
        self.assertTrue(result.headers["content-type"].startswith("text/plain"))
        disposition = result.headers["content-disposition"]
        self.assertIn('filename="notes.txt"', disposition)
        self.assertIn("filename*=UTF-8''notes.txt", disposition)
        self.assertEqual("no-store", result.headers["cache-control"])

        reference = self.client.get(
            f"/viewer/api/accounts/local/assets/{self.missing_id}"
        )
        self.assertEqual(404, reference.status)
        self.assertEqual(
            "asset_not_backed_up", reference.json()["error"]["code"]
        )
        self.assert_no_stacktrace(reference.body)

    # --- guards ----------------------------------------------------------------
    def test_viewer_rejects_non_get_and_unknown_paths(self) -> None:
        post = self.client.post("/viewer", b"{}")
        self.assertEqual(405, post.status)
        self.assertEqual("GET", post.headers["allow"])

        unknown_account = self.client.get("/viewer/api/accounts/nope/conversations")
        self.assertEqual(404, unknown_account.status)
        self.assertEqual(
            "unknown_account", unknown_account.json()["error"]["code"]
        )

        bad_conversation = self.client.get(
            "/viewer/api/accounts/local/conversations/not-a-conversation!"
        )
        self.assertEqual(404, bad_conversation.status)
        self.assertEqual(
            "unknown_conversation", bad_conversation.json()["error"]["code"]
        )

        traversal = self.client.get("/viewer/../index/archive.sqlite3")
        self.assertEqual(404, traversal.status)

        missing = self.client.get("/viewer/api/accounts/local/nope")
        self.assertEqual(404, missing.status)
        self.assert_no_stacktrace(missing.body)

        favicon = self.client.get("/favicon.ico")
        self.assertEqual(204, favicon.status)

    # --- multi account ---------------------------------------------------------
    def test_multi_account_listing_and_isolation(self) -> None:
        factory = EventFactory("acct-multi-1")
        self.post_events_results(
            [
                factory.conversation_observed(
                    "conv-multi", title="Second account chat", visible_message_refs=["a1"]
                ),
                factory.message_observed("conv-multi", "a1", "Only here", role="user"),
            ]
        )
        payload = self.get_json("/viewer/api/accounts", token=None)
        ids = [account["id"] for account in payload["accounts"]]
        # The first real account claims the control root (legacy upgrade), so
        # the same database is listed once, under the real account id.
        self.assertEqual(["acct-multi-1"], ids)
        self.assertEqual(2, payload["accounts"][0]["conversations"])
        self.assertFalse(payload["accounts"][0]["legacy"])

        listing = self.get_json(
            "/viewer/api/accounts/acct-multi-1/conversations", token=None
        )
        self.assertEqual(2, listing["total"])
        titles = [row["title"] for row in listing["conversations"]]
        self.assertIn("Second account chat", titles)
        self.assertIn("Viewer chat", titles)

    def test_trailing_dom_echo_does_not_hide_provider_history_provenance(self) -> None:
        conv_hist = self.factory.conversation_observed(
            "conv-trailing-echo",
            title="Provider Synced",
            completeness="provider_history_api",
            at="2026-10-25T00:00:01.000Z",
            visible_message_refs=["m-echo"],
        )
        conv_hist["source"] = "history_api"
        msg_hist = self.factory.message_observed(
            "conv-trailing-echo",
            "m-echo",
            "Synced from provider",
            completeness="provider_history_api",
            at="2026-10-25T00:00:01.000Z",
        )
        msg_hist["source"] = "history_api"
        conv_dom = self.factory.conversation_observed(
            "conv-trailing-echo",
            title="Provider Synced",
            completeness="visible_dom_only",
            at="2026-10-25T00:01:00.000Z",
            visible_message_refs=["m-echo"],
        )
        conv_dom["source"] = "dom_live"
        msg_dom = self.factory.message_observed(
            "conv-trailing-echo",
            "m-echo",
            "Synced from provider",
            completeness="visible_dom_only",
            at="2026-10-25T00:01:00.000Z",
        )
        msg_dom["source"] = "dom_live"
        self.post_events_results([conv_hist, msg_hist, conv_dom, msg_dom])
        listing = self.get_json("/viewer/api/accounts/local/conversations", token=None)
        conv_id = next(
            row["id"] for row in listing["conversations"] if row["title"] == "Provider Synced"
        )
        payload = self.get_json(
            "/viewer/api/accounts/local/conversations/" + conv_id, token=None
        )
        self.assertEqual("provider_history_api", payload["provenance"]["evidence"])
        self.assertEqual([], payload["provenance"]["notes"])

        # A genuinely new DOM-only message after the provider snapshot still surfaces DOM provenance.
        msg_dom_new = self.factory.message_observed(
            "conv-trailing-echo",
            "m-dom-only",
            "New unsynced DOM reply",
            completeness="visible_dom_only",
            at="2026-10-25T00:02:00.000Z",
        )
        msg_dom_new["source"] = "dom_live"
        self.post_events_results([msg_dom_new])
        payload2 = self.get_json(
            "/viewer/api/accounts/local/conversations/" + conv_id, token=None
        )
        self.assertEqual("visible_dom_only", payload2["provenance"]["evidence"])
        self.assertTrue(payload2["provenance"]["notes"])

    def test_trailing_dom_with_markdown_text_drift_keeps_settled_provider_version(self) -> None:
        provider_text = "1. **第一项**：见 [GitHub](https://github.com/example)"
        conv_hist = self.factory.conversation_observed(
            "conv-md-drift",
            title="Markdown Drift",
            completeness="provider_history_api",
            at="2026-10-25T00:00:01.000Z",
            visible_message_refs=["m-drift"],
        )
        conv_hist["source"] = "history_api"
        msg_hist = self.factory.message_observed(
            "conv-md-drift",
            "m-drift",
            provider_text,
            role="assistant",
            completeness="provider_history_api",
            stream_state="settled",
            at="2026-10-25T00:00:01.000Z",
        )
        msg_hist["source"] = "history_api"
        conv_dom = self.factory.conversation_observed(
            "conv-md-drift",
            title="Markdown Drift",
            completeness="visible_dom_only",
            at="2026-10-25T00:02:00.000Z",
            visible_message_refs=["m-drift"],
        )
        conv_dom["source"] = "dom_live"
        msg_dom = self.factory.message_observed(
            "conv-md-drift",
            "m-drift",
            "第一项：见 GitHub",
            role="assistant",
            completeness="visible_dom_only",
            stream_state="settled",
            at="2026-10-25T00:02:00.000Z",
        )
        msg_dom["source"] = "dom_live"
        self.post_events_results([conv_hist, msg_hist, conv_dom, msg_dom])
        listing = self.get_json("/viewer/api/accounts/local/conversations", token=None)
        conv_id = next(
            row["id"] for row in listing["conversations"] if row["title"] == "Markdown Drift"
        )
        payload = self.get_json(
            "/viewer/api/accounts/local/conversations/" + conv_id, token=None
        )
        message = payload["messages"][0]
        self.assertEqual("provider", message["source"])
        self.assertEqual(provider_text, message["text"])
        self.assertEqual("provider_history_api", payload["provenance"]["evidence"])
        self.assertEqual([], payload["provenance"]["notes"])


class ViewerReadmePathTests(ArchiveTestBase):
    """The viewer must work for a control root that has no accounts state yet."""

    def test_accounts_without_state_file_returns_legacy_root(self) -> None:
        self.post_events_results(
            [
                self.factory.conversation_observed(
                    "conv-plain", title="Plain", visible_message_refs=["p1"]
                ),
                self.factory.message_observed("conv-plain", "p1", "body", role="user"),
            ]
        )
        self.assertFalse((self.root / "state" / "accounts.json").is_file())
        payload = self.get_json("/viewer/api/accounts", token=None)
        self.assertEqual(["local"], [account["id"] for account in payload["accounts"]])
        self.assertEqual(1, payload["accounts"][0]["conversations"])
