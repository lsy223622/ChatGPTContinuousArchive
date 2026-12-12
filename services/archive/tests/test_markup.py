"""Tests for the provider-markup structure derivation."""

from __future__ import annotations

import unittest

from cca.render.markup import derive_structure, visible_text

SINGLE_CHOICE = """给阳台花箱挑选一种香草。

{@body const [v,setV] = DIL.useState("薄荷喜欢午后的阴凉")}
<box border radius="lg" padding={3} gap={3}>
  **你想为花箱选择哪一种香草？**
  <radio-group direction="col" value={v} onChange={setV}>
    <radio value="薄荷喜欢午后的阴凉">薄荷喜欢午后的阴凉</radio>
    <radio value="迷迭香喜欢充足的阳光">迷迭香喜欢充足的阳光</radio>
  </radio-group>
  <button block onClick={()=>GenUI.issueNewTurn("花箱里准备种："+v+"。")}>提交</button>
</box>

把选中的香草写进种植记录。
"""

CHECKBOX_LOOP = """{@body const [features,setFeatures] = DIL.useState([])}
{@body const opts = ["周末浇水","定期修剪","记录日照"]}
<box border radius="xl" padding={3} gap={3}>
  <text weight="medium">选择需要记录的养护项目（可多选）</text>
  {#each opts as opt}
    <checkbox checked={features.includes(opt)}>
      <text size="sm">{opt}</text>
    </checkbox>
  {/each}
  <button block onClick={()=>GenUI.issueNewTurn("养护记录："+features.join("、"))}>生成养护清单 <icon name="arrow-right" inline/></button>
</box>
"""

SVG_WITH_EACH = """因此，可以按日照把花箱分成三格：

<svg viewBox="0 0 340 266" width="100%" xmlns="http://www.w3.org/2000/svg">
  <rect x="76" y="8" width="188" height="36" rx="10" fill="#64748b" fillOpacity=".14" stroke="#94a3b8"/>
  <text x="170" y="30" fontSize="13" textAnchor="middle" fill="currentColor">阳台种植计划</text>
  {#each [{x:6,t:"香草",s:"阳台花箱",c:"#0d9488"},{x:122,t:"番茄",s:"窗边盆栽",c:"#6478db"},{x:238,t:"豌豆",s:"门边藤架",c:"#94a3b8"}] as a}
    <rect x={a.x} y="193" width="96" height="46" rx="9" fill={a.c} fillOpacity=".12" stroke={a.c}/>
    <text x={a.x+48} y="211" textAnchor="middle" fill="currentColor" fontWeight="600" fontSize="11">{a.t}</text>
    <text x={a.x+48} y="227" textAnchor="middle" fill="currentColor" fontSize="10">{a.s}</text>
  {/each}
</svg>

例如，可以把喜光的番茄放在窗边。
"""

SVG_WITH_EACH_UNKNOWN = """<svg viewBox="0 0 340 100" xmlns="http://www.w3.org/2000/svg">
  <text x="170" y="30" textAnchor="middle">阳台种植计划</text>
  {#each [{id:1}] as b}
    <text x="170" y="60">{b.label}</text>
  {/each}
</svg>
"""

TEXT_AND_SELECT = """<box border radius="xl" padding={3} gap={3}>
  <form gap={3} onSubmit={()=>GenUI.issueNewTurn("提交")}>
    <box gap={1}>
      <label>种植备注（可选）</label>
      <textarea rows={3} placeholder="例如：每周转动一次花盆"/>
    </box>
    <box gap={1}>
      <label>盆栽位置</label>
      <select block value={scan} options={[{label:"A · 窗边", value:"A"}]}/>
    </box>
    <button block submit>保存养护计划</button>
  </form>
</box>
"""

SLIDER = """<box gap={1}>
  <label>每周浇水次数</label>
  <slider min={0} max={3} step={1} value={2}/>
</box>
"""

SVG_WITH_PROSE = """因此，可以按日照把花箱分成三格：

<svg viewBox="0 0 340 266"><rect x="1" y="2" width="3" height="4"/></svg>

例如，可以把喜光的番茄放在窗边。
"""


class DeriveStructureTests(unittest.TestCase):
    def test_authored_references_keep_code_literal_and_reject_unsafe_urls(self) -> None:
        structure = derive_structure(
            'Example `<Link url="https://example.invalid/" />`\n\n'
            '<Link url="javascript:alert(1)" title="Plain label" />\n'
            '<Cite ref="turn123view1" />',
            {"turn123view1": {"url": "https://user@example.invalid/", "title": "Unsafe"}},
        )
        prose = structure[0]["text"]
        self.assertIn('`<Link url="https://example.invalid/" />`', prose)
        self.assertIn("Plain label", prose)
        self.assertIn("引用 1 条，来源未归档", prose)
        self.assertNotIn("javascript:", prose)
        self.assertNotIn("Unsafe", prose)

    def test_layout_button_does_not_preview_partial_dynamic_submit_text(self) -> None:
        blocks = derive_structure(
            '<box><label>Mode</label><radio-group value="a"><radio value="a">A</radio>'
            '</radio-group><button onClick={()=>GenUI.issueNewTurn("Prefix " + other())}>'
            'Apply</button></box>'
        )
        button = blocks[0]["children"][-1]
        self.assertEqual("button", button["component"])
        self.assertEqual([], button["options"]["prompt"])

    def test_codeblock_keeps_nested_fences_and_literal_tags(self) -> None:
        block, = derive_structure(
            'Before\n<CodeBlock language="powershell">\n'
            '  $x = "<box>"\n```\n</CodeBlock>\nAfter'
        )
        self.assertEqual(block["text"], 'Before\n\n````powershell\n  $x = "<box>"\n```\n````\n\nAfter')
        literal = '```html\n<CodeBlock>literal</CodeBlock>\n```'
        self.assertEqual(derive_structure(literal)[0]["text"], literal)

    def test_keeps_markdown_code_and_hard_breaks(self) -> None:
        text = "First  \nsecond `<box>`\n\n   ~~~html\n<box>literal</box>  \n   ~~~"
        self.assertEqual([{"kind": "markdown", "text": text}], derive_structure(text))

    def test_static_layout_writing_block_and_literal_color_loop(self) -> None:
        text = """Before

<WritingBlock id="example">**Draft only**</WritingBlock>

<box border padding={2}>
  <grid columns={2}>
    {#each [{c:"#EAF3FF",n:"Blue"},{c:"#F1EDFF",n:"Purple"}] as item}
      <grid-item>
        <box background={item.c} height="56px"/>
        <caption>{item.n}</caption>
      </grid-item>
    {/each}
  </grid>
  <row align=start>
    <AsyncImage query="example" aspectRatio="4:3"/>
    <box>**Example row**</box>
  </row>
</box>

After"""
        before, writing, layout, after = derive_structure(text)
        self.assertEqual(["markdown", "writing", "layout", "markdown"],
                         [item["kind"] for item in (before, writing, layout, after)])
        self.assertEqual("**Draft only**", writing["children"][0]["text"])
        self.assertTrue(layout["options"]["border"])
        grid, row = layout["children"]
        self.assertEqual("2", grid["options"]["columns"])
        self.assertEqual(["#EAF3FF", "#F1EDFF"],
                         [item["children"][0]["options"]["background"] for item in grid["children"]])
        self.assertEqual("Purple", grid["children"][1]["children"][1]["children"][0]["text"])
        self.assertEqual("asyncimage", row["children"][0]["component"])

    def test_numbered_component_list_preserves_markdown_and_subsequent_prose(self) -> None:
        blocks = derive_structure(
            'Before\n\n<list marker="number" gap={2}>\n'
            '  <list-item>\n    **First**\n\n    First description.\n'
            '    <text color="secondary">Extra note.</text>\n  </list-item>\n'
            '  <list-item>\n    **Second**\n\n    Second description.\n  </list-item>\n'
            '</list>\n\nAfter'
        )
        before, steps, after = blocks
        self.assertEqual("Before", before["text"])
        self.assertEqual("After", after["text"])
        self.assertEqual(("list", "number"), (steps["component"], steps["options"]["marker"]))
        self.assertEqual(["list-item", "list-item"], [block["component"] for block in steps["children"]])
        first = steps["children"][0]["children"]
        self.assertEqual("**First**\n\nFirst description.", first[0]["text"])
        self.assertEqual("Extra note.", first[1]["children"][0]["text"])

    def test_literal_loop_resolves_icon_choices_per_item(self) -> None:
        grid, = derive_structure(
            '<grid>{#each ["Desktop","Mobile","Tablet"] as os}'
            '<icon name={os==="Desktop"?"monitor":os==="Mobile"?"smartphone":"tablet"}/>'
            '{/each}</grid>'
        )
        self.assertEqual([item["options"]["name"] for item in grid["children"]],
                         ["monitor", "smartphone", "tablet"])

    def test_carousel_keeps_slide_boundaries_and_link_labels(self) -> None:
        carousel, = derive_structure(
            '<carousel visibleItems={2}><carousel-item><AsyncImage aspectRatio="4/3"/>'
            '<text><Link url="https://example.org/">Visit <icon name="arrow-up-right"/></Link></text>'
            '</carousel-item><carousel-item>Second</carousel-item></carousel>'
        )
        first, second = carousel["children"]
        self.assertEqual(first["children"][0]["options"]["aspectRatio"], "4:3")
        link, icon = first["children"][1]["children"]
        self.assertEqual(link["text"], "[Visit](<https://example.org/>)")
        self.assertEqual(icon["component"], "icon")
        self.assertEqual(second["children"][0]["text"], "Second")

    def test_each_layout_expands_indexed_literal_rows(self) -> None:
        block, = derive_structure(
            '<box>{#each [["01","Title","x < y"], ["02","Second","A & B"]] as item}'
            '<row key={item[0]}><text>{item[0]}</text><text>{item[1]}</text>'
            '<caption>{item[2]}</caption></row>{/each}</box>'
        )
        first, second = block["children"]
        self.assertEqual(["row", "row"], [first["component"], second["component"]])
        self.assertEqual(
            ["01", "Title", "x &lt; y"], [part["children"][0]["text"] for part in first["children"]]
        )
        self.assertEqual("A &amp; B", second["children"][2]["children"][0]["text"])

    def test_score_labels_and_proportional_widths(self) -> None:
        card, = derive_structure(
            '<card>{#each [{v:9},{v:7.5}] as x}'
            '<row><box width={`${x.v*10}%`}/><text tabularNums>{x.v.toFixed(1)}</text></row>'
            '{/each}</card>'
        )
        for row, width, label in zip(card["children"], ["90%", "75%"], ["9.0", "7.5"], strict=True):
            bar, score = row["children"]
            self.assertEqual(bar["options"]["width"], width)
            self.assertTrue(score["options"]["tabularNums"])
            self.assertEqual(score["children"][0]["text"], label)

    def test_area_ratio_and_fractional_widths(self) -> None:
        card, = derive_structure(
            '<card>{#each [{r:960,m:4}] as x,i}'
            '<box height={i+1} width={`${x.r*x.r/(1600*1600)*100}%`}/><box width={`${x.m/30*100}%`}/>'
            '{/each}</card>'
        )
        self.assertEqual(card["children"][0]["options"]["height"], "1")
        self.assertEqual([b["options"]["width"] for b in card["children"]], ["36%", "13.3333%"])

    def test_index_conditions_omit_trailing_connector(self) -> None:
        box, = derive_structure(
            '<box>{#each ["A","B"] as part,i}<text>{part}</text>'
            '{#if i!==1}<icon name="arrow-down"/>{/if}{/each}</box>'
        )
        self.assertEqual([c["component"] for c in box["children"]], ["text", "icon", "text"])

    def test_layout_table_preserves_cells(self) -> None:
        box, = derive_structure(
            '<box><table><table-row><table-cell width="30%">**Role**</table-cell>'
            '<table-cell>Access</table-cell></table-row></table></box>'
        )
        first, second = box["children"][0]["children"][0]["children"]
        self.assertEqual(first["options"]["width"], "30%")
        self.assertEqual(first["children"][0]["text"], "**Role**")
        self.assertEqual(second["children"][0]["text"], "Access")

    def test_grid_expands_scalar_rows_and_svg_coordinates(self) -> None:
        grid, = derive_structure(
            '<grid columns={2}><grid-item>{#each ["A","B"] as item}'
            '<row><text>{item}</text><spacer/>PASS</row>{/each}</grid-item>'
            '<grid-item><svg>{#each [2,4] as y}<rect y="{y+1}"/>{/each}</svg></grid-item></grid>'
        )
        left, right = grid["children"]
        self.assertEqual([row["children"][0]["children"][0]["text"] for row in left["children"]], ["A", "B"])
        self.assertEqual(left["children"][0]["children"][1]["component"], "spacer")
        self.assertIn('<rect y="3"/><rect y="5"/>', right["children"][0]["markup"])

    def test_radio_loop_preserves_default_and_labels(self) -> None:
        form, = derive_structure(
            '{@body const [os,setOs]=DIL.useState("B")}\n'
            '<box><radio-group value={os}>{#each ["A","B"] as x}'
            '<radio value={x}>{x}</radio>{/each}</radio-group></box>'
        )
        group, = form["children"]
        self.assertEqual(group["options"]["selected"], "B")
        self.assertEqual([r["options"]["value"] for r in group["children"]], ["A", "B"])

    def test_nested_svg_keeps_outer_surface_and_column(self) -> None:
        layout, = derive_structure(
            '<box background="surface-secondary"><row><col width="24%">Nav</col>'
            '<box background="surface"><svg viewBox="0 0 20 10"><path d="M0 0 L20 10"/></svg>'
            '</box></row></box>'
        )
        self.assertEqual("surface-secondary", layout["options"]["background"])
        nav, panel = layout["children"][0]["children"]
        self.assertEqual("column", nav["component"])
        self.assertEqual("svg", panel["children"][0]["kind"])

    def test_single_choice_keeps_question_default_and_submit(self) -> None:
        blocks = derive_structure(SINGLE_CHOICE)
        self.assertEqual([block["kind"] for block in blocks], ["markdown", "layout", "markdown"])
        form = blocks[1]
        self.assertTrue(form["options"]["localForm"])
        heading, control, button = form["children"]
        self.assertIn("花箱", heading["text"])
        self.assertEqual(control["component"], "radio-group")
        self.assertEqual(control["options"]["selected"], "薄荷喜欢午后的阴凉")
        self.assertEqual(
            [option["options"]["value"] for option in control["children"]],
            ["薄荷喜欢午后的阴凉", "迷迭香喜欢充足的阳光"],
        )
        self.assertEqual(button["options"]["prompt"], [
            "花箱里准备种：",
            {"binding": "v", "default": "薄荷喜欢午后的阴凉"},
            "。",
        ])
        self.assertNotIn("<radio", blocks[0]["text"])

    def test_submit_maps_quoted_keys_inside_and_outside_parentheses(self) -> None:
        mapping = '{"1-2":"First",other:"Second"}'
        for expression in (f"({mapping}[v])", f"({mapping})[v]"):
            source = SINGLE_CHOICE.replace('"花箱里准备种："+v+"。"', expression)
            button = derive_structure(source)[1]["children"][-1]
            part, = button["options"]["prompt"]
            self.assertEqual(part["values"], {"1-2": "First", "other": "Second"})

    def test_indexed_recall_inputs_and_multiline_prompt_share_form(self) -> None:
        text = r'''{@body const words = ["first","second"]}
{@body const [answers,setAnswers] = DIL.useState(Array(2).fill(""))}
<box border>
  {#each words as word,i}
    <box>**{i+1}. {word}**
      <input value={answers[i]} placeholder="Answer" onChange={v=>setAnswers(old=>old.map((x,j)=>j===i?v:x))}/>
    </box>
  {/each}
  <button block onClick={()=>GenUI.issueNewTurn("Review:\n"+words.map((w,i)=>`${i+1}. ${w}: ${answers[i]||"Pass"}`).join("\n"))}>Review</button>
</box>'''
        form, = derive_structure(text)
        first, second, button = form["children"]
        self.assertTrue(form["options"]["localForm"])
        self.assertIn("**1. first**", first["children"][0]["text"])
        self.assertEqual(second["children"][1]["options"]["binding"], "answers[1]")
        self.assertEqual(button["options"]["prompt"], [
            "Review:\n", "1. first: ", {"binding": "answers[0]", "empty": "Pass"},
            "\n", "2. second: ", {"binding": "answers[1]", "empty": "Pass"},
        ])

    def test_checkbox_loop_uses_literal_array(self) -> None:
        blocks = derive_structure(CHECKBOX_LOOP)
        widget = [block for block in blocks if block["kind"] == "widget"][0]
        control = widget["controls"][0]
        self.assertEqual(control["type"], "checkbox-group")
        self.assertEqual(
            [option["label"] for option in control["options"]],
            ["周末浇水", "定期修剪", "记录日照"],
        )
        self.assertEqual(widget["submit"], "生成养护清单")

        selected, = derive_structure(CHECKBOX_LOOP.replace("useState([])", 'useState(["定期修剪"])'))
        self.assertEqual(selected["controls"][0]["defaults"], ["定期修剪"])
        self.assertEqual(selected["prompt"], ["养护记录：", {"join": "selected", "sep": "、"}])
        conditional = CHECKBOX_LOOP.replace('features.join("、")', '(features.length?features.join(","):"None")')
        widget, = derive_structure(conditional)
        self.assertEqual(widget["prompt"][1], {"join": "selected", "sep": ",", "empty": "None"})
        unsupported, = derive_structure(conditional.replace("features.join", "other.join"))
        self.assertEqual(unsupported["prompt"], [])

    def test_live_schedule_preserves_loop_scope_and_fenced_examples(self) -> None:
        form = """{@body const days = [
{day:"A",tasks:["One","Two"]},{day:"B",tasks:["Three"]}]}
{@body const [open,setOpen] = DIL.useState("A")}
<box>{#each days as day,i}
<pressable onClick={()=>setOpen(day.day)}>
{day.day}
{#if open===day.day}{#each day.tasks as task}<text>{task}</text>{/each}{/if}
</pressable>
{#if i<days.length-1}<divider/>{/if}
{/each}</box>"""
        before, layout, after = derive_structure("Start\n" + form + "\nEnd")
        self.assertEqual((before["text"], after["text"]), ("Start", "End"))
        self.assertEqual(layout["runtime"]["data"]["days"][1]["tasks"], ["Three"])
        press, separator = layout["children"][0]["children"]
        self.assertEqual(press["bindings"]["onClick"], "()=>setOpen(day.day)")
        self.assertEqual(separator["expression"], "i<days.length-1")
        code, = derive_structure("~~~\n" + form + "\n~~~")
        self.assertEqual(code["kind"], "markdown")

    def test_grouped_decisions_preserve_defaults_and_surrounding_text(self) -> None:
        form = """{@body const questions=[
{id:"mode",title:"Mode",desc:"pick, one: value",options:[
{value:"a",label:"Alpha",note:"First"},{value:"b",label:"Beta"}]}]}
{@body const [answers,setAnswers]=DIL.useState({mode:"b"})}
<box>{#each questions as q,i}<radio-group value={answers[q.id]}>
{#each q.options as opt}<radio value={opt.value}>{opt.label}</radio>{/each}
</radio-group>{/each}
<button onClick={()=>GenUI.issueNewTurn("Chosen: "+questions.map(q=>q.title+": "+q.options.find(o=>o.value===answers[q.id]).label).join(";"))}>Go</button>
</box>"""
        before, widget, after = derive_structure("Before\n" + form + "\nAfter")
        self.assertIn("Before", str(before))
        self.assertIn("After", str(after))
        self.assertTrue(widget["grouped"])
        self.assertEqual(widget["prompt"], ["Chosen: ", {"join": "answers", "glue": ": ", "sep": ";"}])
        control, = widget["controls"]
        self.assertEqual(control["description"], "pick, one: value")
        self.assertEqual(control["default"], "b")
        self.assertEqual(control["options"][0]["note"], "First")
        code, = derive_structure("```text\n" + form + "\n```")
        self.assertEqual(code["kind"], "markdown")

    def test_indexed_checklist_uses_heading_instead_of_counter(self) -> None:
        widget, = derive_structure(
            '{@body const steps = ["First","Second"]}\n'
            '<card><row>**Tasks**<spacer/><caption>{done.filter(Boolean).length}/2</caption></row>'
            '{#each steps as step,i}<checkbox checked={done[i]}>{step}</checkbox>{/each}</card>'
        )
        control, = widget["controls"]
        self.assertEqual(control["question"], "Tasks")
        self.assertEqual(control["options"], [{"label": "First"}, {"label": "Second"}])
        self.assertNotIn("unresolved", control)

    def test_text_and_select_controls(self) -> None:
        blocks = derive_structure(TEXT_AND_SELECT)
        widget = [block for block in blocks if block["kind"] == "widget"][0]
        types = [control["type"] for control in widget["controls"]]
        self.assertEqual(types, ["text", "select"])
        text = widget["controls"][0]
        self.assertEqual(text["label"], "种植备注（可选）")
        self.assertIn("转动一次花盆", text["placeholder"])
        select = widget["controls"][1]
        self.assertEqual(select["label"], "盆栽位置")
        self.assertEqual(select["options"], [{"label": "A · 窗边", "value": "A"}])

    def test_slider_control(self) -> None:
        blocks = derive_structure(SLIDER)
        widget = [block for block in blocks if block["kind"] == "widget"][0]
        control = widget["controls"][0]
        self.assertEqual(control["type"], "slider")
        self.assertEqual(control["label"], "每周浇水次数")
        self.assertEqual((control["min"], control["max"], control["step"]), (0, 3, 1))
        self.assertEqual(control["default"], "2")

    def test_svg_block_survives_around_prose(self) -> None:
        blocks = derive_structure(SVG_WITH_PROSE)
        kinds = [block["kind"] for block in blocks]
        self.assertEqual(kinds, ["markdown", "svg", "markdown"])
        self.assertTrue(blocks[1]["markup"].startswith("<svg"))
        self.assertIn("因此", blocks[0]["text"])
        self.assertIn("例如", blocks[2]["text"])
        self.assertNotIn("<svg", blocks[2]["text"])

    def test_each_loop_is_expanded_into_one_copy_per_item(self) -> None:
        blocks = derive_structure(SVG_WITH_EACH)
        markup = [block for block in blocks if block["kind"] == "svg"][0]["markup"]
        self.assertEqual(markup.count("<rect"), 4)
        self.assertEqual(markup.count("<text"), 7)
        self.assertIn('x="6"', markup)
        self.assertIn('x="122"', markup)
        self.assertIn('fill="#94a3b8"', markup)
        self.assertIn("香草", markup)
        self.assertIn("阳台花箱", markup)
        self.assertIn("豌豆", markup)
        self.assertIn("门边藤架", markup)
        self.assertNotIn("{#each", markup)
        self.assertNotIn("{a.", markup)

    def test_unresolvable_placeholder_is_dropped_instead_of_guessed(self) -> None:
        blocks = derive_structure(SVG_WITH_EACH_UNKNOWN)
        markup = [block for block in blocks if block["kind"] == "svg"][0]["markup"]
        self.assertNotIn("{b.label}", markup)
        self.assertIn("阳台种植计划", markup)


class VisibleTextTests(unittest.TestCase):
    """Provider authoring markup and its rendered DOM echo compare equal."""

    def test_provider_markup_and_rendered_echo_reduce_to_the_same_text(self) -> None:
        provider = (
            "## 结论\n\n"
            "我们使用**本地归档**保存完整对话内容。\n\n"
            "```yaml\nproxies: 1\n```\n"
            '<Cite refs={["turn-1"]}/>'
            "\n"
            '参考来源 <Entity category="software" value="Example Garden Handbook"/> 已验证。\n'
            '<box border radius="lg" padding={3} gap={3}>\n'
            '<button block onClick={()=>GenUI.issueNewTurn("继续")}>继续设计</button>\n'
            "</box>\n"
            '<svg viewBox="0 0 10 10"><rect x="1" y="2" width="3" height="4"/></svg>'
        )
        rendered = (
            "结论\n\n"
            "我们使用本地归档保存完整对话内容。\n\n"
            "参考来源 Example Garden Handbook 已验证。"
        )
        self.assertEqual(visible_text(provider), visible_text(rendered))

    def test_differing_visible_text_is_detected(self) -> None:
        provider = "## 结论\n\n旧版本答案的正文内容与网页捕获的文本并不相同。"
        rendered = "## 结论\n\n新版本答案的正文内容与网页捕获的文本并不相同。"
        self.assertNotEqual(visible_text(provider), visible_text(rendered))


class PuaReferenceTests(unittest.TestCase):
    def test_pua_cite_and_entity_tokens_resolve_cleanly(self) -> None:
        text = (
            "结论参考 \ue200cite\ue202turn0search0\ue202turn0search1\ue201，"
            '涉及 \ue200entity\ue202["software","OpenClash"]\ue201。'
        )
        blocks = derive_structure(
            text,
            {"turn0search0": {"url": "https://example.com/a", "title": "Source A"}},
        )
        self.assertEqual(1, len(blocks))
        rendered = blocks[0]["text"]
        self.assertIn("[Source A](<https://example.com/a>)", rendered)
        self.assertIn("〔引用 1 条，来源未归档〕", rendered)
        self.assertIn("OpenClash", rendered)
        self.assertNotIn("\ue200", rendered)
        self.assertNotIn("\ue201", rendered)
        self.assertNotIn("\ue202", rendered)


class RichGenUILayoutTests(unittest.TestCase):
    def test_interactive_local_form_supports_slider_select_textarea_and_input(self) -> None:
        markup = (
            '{@body const [name, setName] = DIL.useState("Alice")}\n'
            '{@body const [budget, setBudget] = DIL.useState(50)}\n'
            '{@body const [tier, setTier] = DIL.useState("pro")}\n'
            '{@body const [notes, setNotes] = DIL.useState("")}\n'
            '<box border padding={3}>\n'
            '<input value={name} placeholder="Name"/>\n'
            '<slider value={budget} min={10} max={100} step={10}/>\n'
            '<select value={tier} options={[{label: "Basic", value: "basic"}, {label: "Pro", value: "pro"}]}/>\n'
            '<textarea value={notes} rows={4} placeholder="Notes"/>\n'
            '<button onClick={() => GenUI.issueNewTurn("Name: " + name + ", Budget: " + budget + ", Tier: " + tier + ", Notes: " + notes)}>Submit</button>\n'
            '</box>'
        )
        blocks = derive_structure(markup)
        self.assertEqual(1, len(blocks))
        root = blocks[0]
        self.assertEqual("layout", root["kind"])
        self.assertTrue(root["options"].get("localForm"))
        by_comp = {child["component"]: child for child in root["children"] if child.get("kind") == "layout"}
        self.assertEqual("Alice", by_comp["input"]["options"]["default"])
        self.assertEqual("50", by_comp["slider"]["options"]["default"])
        self.assertEqual("10", by_comp["slider"]["options"]["min"])
        self.assertEqual("pro", by_comp["select"]["options"]["selected"])
        self.assertEqual(2, len(by_comp["select"]["options"]["options"]))
        self.assertEqual("4", by_comp["textarea"]["options"]["rows"])
        self.assertTrue(by_comp["button"]["options"]["prompt"])

    def test_card_callout_progress_and_tabs_layout_blocks(self) -> None:
        markup = (
            '<card title="Summary">\n'
            '<callout variant="warning" title="Notice">Check logs</callout>\n'
            '<progress value={65} max={100}/>\n'
            '<tabs>\n'
            '<tab title="First">Tab one body</tab>\n'
            '<tab title="Second">Tab two body</tab>\n'
            '</tabs>\n'
            '</card>'
        )
        blocks = derive_structure(markup)
        self.assertEqual(1, len(blocks))
        card = blocks[0]
        self.assertEqual("card", card["component"])
        self.assertEqual("Summary", card["options"]["title"])
        comps = [child["component"] for child in card["children"]]
        self.assertEqual(["callout", "progress", "tabs"], comps)
        self.assertEqual("65", card["children"][1]["options"]["value"])
        tabs = card["children"][2]["children"]
        self.assertEqual(["First", "Second"], [t["options"]["title"] for t in tabs])


if __name__ == "__main__":
    unittest.main()
