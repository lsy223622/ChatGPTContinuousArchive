import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { scratchEnv } from "../../scripts/scratch.mjs";
import path from "node:path";
import { chromium } from "playwright";
import { findBrowserExecutable } from "./helpers/browser.mjs";
import { conversationEvent, messageEvent, assetEvent } from "../integration/helpers/events.mjs";
import { initArchive, pairClient, postEvents, startArchive } from "../integration/helpers/python-services.mjs";

test("Viewer preserves Markdown structure and renders math without network resources", { timeout: 45000 }, async (t) => {
  const root = mkdtempSync(path.join(scratchEnv().TMP, "cca-e2e-viewer-"));
  let app;
  let server;
  t.after(async () => {
    try {
      await app?.close();
      await server?.stop();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  const archive = initArchive(root);
  server = startArchive(root);
  const { baseUrl } = await server.ready;
  const pair = await pairClient(baseUrl, archive.pairingCode);
  app = await chromium.launch({ executablePath: findBrowserExecutable(), headless: true });
  const { status, json } = await postEvents(baseUrl, pair.token, [
    conversationEvent({conversationKey: "viewer-fixture", title: "Rich viewer fixture"}),
    messageEvent({
      conversationKey: "viewer-fixture",
      messageKey: "assistant-markdown",
      text: [
        "- outer",
        "  - inner",
        "",
        "4. ordered",
        "",
        "| A | B |",
        "| - | - |",
        "| a\\|b | c |",
        "",
        '{@body const groups = [{key:"A",title:"Tools",items:[["A1","Email",true,"Inbox"],["A2","RSS",false,"Feed"]]}]}',
        '{@body const defaults = groups.flatMap(g=>g.items.filter(i=>i[2]).map(i=>i[0]))}',
        '{@body const [selected,setSelected] = DIL.useState(defaults)}',
        '<box><title>Features</title>{#each groups as g}{#each g.items as it}',
        '<checkbox checked={selected.includes(it[0])}>{it[1]}</checkbox>{/each}{/each}',
        '<button onClick={()=>GenUI.issueNewTurn("Keep: "+groups.flatMap(g=>g.items.filter(i=>selected.includes(i[0])).map(i=>i[0]+" "+i[1])).join(", ")+"; Skip: "+groups.flatMap(g=>g.items.filter(i=>!selected.includes(i[0])).map(i=>i[0]+" "+i[1])).join(", "))}>Go</button></box>',
        "",
        '<box align="center"><icon name="shield-check"/> Inline label</box>',
        '<box align="center"><icon name="database"/><text>Stacked label</text></box>',
        '{@body const [count,change]=DIL.useState(2)}',
        '{@body const ratio=count/2}',
        '<box><segmented-control options={[{"label":"Two","value":"2"},{"label":"Three","value":"3"}]} value={String(count)} onChange={v=>change(Number(v))}/>',
        '<box height="6px"><box height="100%" width={`${count/6*100}%`}/></box>',
        '<text>{Math.round(15*ratio)} ml</text></box>',
        '{@body const days = [{id:"A",tasks:["First task"]},{id:"B",tasks:["Second task"]}]}',
        '{@body const [open,setOpen]=DIL.useState("A")}',
        '<box>{#each days as day,i}<pressable onClick={()=>setOpen(open===day.id?"":day.id)}>',
        '<text>Plan {day.id}</text>{#if open===day.id}{#each day.tasks as task}<text>{task}</text>{/each}{/if}',
        '</pressable>{#if i<days.length-1}<divider/>{/if}{/each}</box>',
        '{@body const stages=[{n:"New"},{n:"Final"}]}',
        '{@body const [stage,setStage]=DIL.useState(0)}',
        '{@body const [other,setOther]=DIL.useState(false)}',
        '{@body const current=stages[stage]}',
        '<box><pressable onClick={()=>setStage(x=>Math.min(x+1,1))}><text>Advance</text></pressable>',
        '<svg viewBox="0 0 20 20"><defs><radialGradient id="sun"><stop offset="0%" stopColor="#fff"/></radialGradient></defs>',
        '{#if stage===0}<circle r="5" fill="url(#sun)"/>{:else}<rect width="9" height="9"/>{/if}</svg>',
        '<text>{current.n}</text></box>',
        '<box><segmented-control options={[{"label":"Restart","value":"Y"}]} value={other?"Y":"N"} onChange={v=>{setOther(v==="Y");setStage(0)}}/>',
        '{#if other}<text>Restarted</text>{:else}<text>Original</text>{/if}</box>',
        '{@body const [note,setNote]=DIL.useState("")}',
        '<form onSubmit={()=>GenUI.issueNewTurn("Note: "+(note.trim()||"Empty"))}>',
        '<input value={note} onChange={setNote} placeholder="Extra note"/>',
        '<row><button submit block>Save note</button></row></form>',
        '<carousel visibleItems={2} gap={3}><carousel-item>First card</carousel-item>',
        '<carousel-item>Second card</carousel-item><carousel-item>Third card</carousel-item></carousel>',
        '<list marker="number" connector="solid" gap={2}>',
        "  <list-item>",
        "    **Structured step**",
        "",
        "    Body of the step.",
        "  </list-item>",
        "  <list-item>Next step</list-item>",
        "</list>",
        "",
        "~~~html",
        "<box>literal</box>",
        "~~~",
        "",
        "$x^2$ and \\(y^2\\)",
        "",
        "$$",
        "\\frac{1}{2}",
        "$$",
        "",
        '<WritingBlock id="example">**Separate draft**</WritingBlock>',
        "",
        '<box border><grid columns={2}><grid-item><box background="#EAF3FF" height="56px"/><caption>Blue</caption></grid-item><grid-item><AsyncImage query="example"/></grid-item></grid></box>',
        "",
        '<box border><Link url="https://example.invalid/read" title="Read the article"/>',
        'Evidence <Cite refs={["turn123view1","turn123view2"]}/></box>',
        "",
        '{@body const [carrier,setCarrier] = DIL.useState("a")}',
        '{@body const [recovery,setRecovery] = DIL.useState("keep")}',
        '{@body const [monitor,setMonitor] = DIL.useState(true)}',
        '{@body const [notify,setNotify] = DIL.useState(true)}',
        '<box border radius="xl" gap={3}>',
        '  <row justify="between">**Policy example** <badge>Preview</badge></row>',
        '  <col><label>Preferred carrier</label><radio-group value={carrier} direction="row">',
        '    <radio value="a">Carrier A</radio><radio value="b">Carrier B</radio>',
        '  </radio-group></col>',
        '  <col><label>Match target</label><box><text>example.invalid</text><caption>Domain match</caption></box></col>',
        '  <col><label>Fallback</label><radio-group value={recovery} direction="col">',
        '    <radio value="keep">Keep</radio><radio value="stop">Stop</radio>',
        '  </radio-group></col>',
        '  <divider/>',
        '  <checkbox checked={monitor} onChange={setMonitor}>Monitor status</checkbox>',
        '  <checkbox checked={notify} onChange={setNotify}>Send a notification</checkbox>',
        '  <button block onClick={()=>GenUI.issueNewTurn("Policy: " + ({a:"network alpha",b:"network beta"}[carrier]) + ", " + ({keep:"retain",stop:"disable"}[recovery]) + ", monitor " + (monitor?"on":"off") + ", notification " + (notify?"on":"off") + ".")}>Apply policy</button>',
        '</box>',
        "",
        '{@body const [exam,setExam] = DIL.useState("A")}',
        '{@body const [focus,setFocus] = DIL.useState("Original default")}',
        '<box border gap={3}>',
        '  **Exam result**',
        '  <radio-group value={exam}><radio value="A">Choice A</radio><radio value="B">Choice B</radio></radio-group>',
        '  <divider/>',
        '  **Study focus**',
        '  <radio-group value={focus}><radio value="Reading">Reading</radio><radio value="Writing">Writing</radio></radio-group>',
        '  <button block onClick={()=>GenUI.issueNewTurn("Exam: " + exam + "\\nFocus: " + focus)}>Preview exam</button>',
        '</box>',
        "",
        '{@body const words = ["first","second"]}',
        '{@body const [answers,setAnswers] = DIL.useState(Array(2).fill(""))}',
        '<box border gap={3}>',
        '  {#each words as word,i}',
        '    <box>**{i+1}. {word}**',
        '      <input value={answers[i]} placeholder="Answer" onChange={v=>setAnswers(old=>old.map((x,j)=>j===i?v:x))}/>',
        '    </box>',
        '  {/each}',
        '  <button block onClick={()=>GenUI.issueNewTurn("Review:\\n"+words.map((w,i)=>`${i+1}. ${w}: ${answers[i]||"Pass"}`).join("\\n"))}>Preview words</button>',
        '</box>',
        "",
        '{@body const fields=[{id:"q1",label:"First decision",opts:["Short","Long"]}]}',
        '{@body const [answers,setAnswers]=DIL.useState({q1:"B"})}',
        '{@body const [note,setNote]=DIL.useState("")}',
        '<box><form onSubmit={()=>GenUI.issueNewTurn(fields.map(f=>f.id.toUpperCase()+":"+answers[f.id]+" "+f.opts["AB".indexOf(answers[f.id])]).join(",")+"/"+(note||"None"))}>',
        '{#each fields as f}<box><label>{f.label}</label>',
        '<select value={answers[f.id]} onChange={v=>setAnswers(p=>({...p,[f.id]:v}))} options={f.opts.map((s,i)=>({label:"AB"[i]+" · "+s,value:"AB"[i]}))}/></box>{/each}',
        '<textarea value={note} onChange={setNote}/><button submit>Decision preview</button></form></box>',
        "",
        '{@body const [choice,setChoice]=DIL.useState("one")}',
        '{@body const [custom,setCustom]=DIL.useState("")}',
        '{@body const choices=[{value:"one",label:"Standard"},{value:"other",label:"Custom"}]}',
        '<box><radio-group value={choice} onChange={setChoice}>{#each choices as opt}<radio value={opt.value}>{opt.label}</radio>{/each}</radio-group>',
        '{#if choice==="other"}<textarea value={custom} onChange={setCustom}/>{/if}',
        '<button onClick={()=>GenUI.issueNewTurn(choices.find(x=>x.value===choice).label+":"+(choice==="other"?custom:choice))}>Choice preview</button></box>',
        "",
        '{@body const qs=[{q:"Size",o:["Small","Large"]}]}',
        '{@body const [answers,setAnswers]=DIL.useState({})}',
        '<box><badge>{Object.keys(answers).length}/1</badge>{#each qs as q,i}',
        '<radio-group value={answers[i]||""}>{#each q.o as opt}<radio value={opt}>{opt}</radio>{/each}</radio-group>',
        '{#if i!==qs.length-1}<divider/>{/if}{/each}',
        '<button onClick={()=>GenUI.issueNewTurn(qs.map((q,i)=>q.q+":"+(answers[i]||"Missing")).join(","))}>Size preview</button></box>',
        "",
        '{@body const [items,setItems]=DIL.useState(["A"])}',
        '{@body const [mode,setMode]=DIL.useState("X")}',
        '<box>{#each ["A","B"] as s}<checkbox checked={items.includes(s)}>{s}</checkbox>{/each}',
        '<radio-group value={mode}><radio value="X">X</radio><radio value="Y">Y</radio></radio-group>',
        '<button onClick={()=>GenUI.issueNewTurn(items.join("/")+" "+mode)}>Mixed preview</button></box>',
        "",
        "![remote](https://example.invalid/image.png)",
        "",
        '<div><b onclick="return false">Safe HTML</b><img src="https://example.invalid/raw.png"></div>',
      ].join("\n"),
      extraPayload: {
        content_kind: "markdown",
        citation_sources: { turn123view1: { url: "https://example.invalid/review", title: "Archived review" } },
      },
    }),
    messageEvent({
      conversationKey: "viewer-fixture",
      messageKey: "assistant-image-row",
      text: "Example list\n1. A verified row",
      observedAt: "2026-10-20T00:00:02.000Z",
      extraPayload: { structure: [
        {kind:"layout", component:"row", children:[
          {kind:"layout", component:"box", children:[
            {kind:"layout", component:"asyncimage", children:[
              {kind:"image", asset_key:"assistant-image-row:inline:12345678", alt:"Archived example"},
            ]},
          ]},
          {kind:"layout", component:"box", children:[
            {kind:"paragraph", text:"1. A verified row"},
            {kind:"list", items:["First detail", "Second detail"]},
          ]},
        ]},
      ] },
    }),
    messageEvent({
      conversationKey: "viewer-fixture",
      messageKey: "assistant-image-row",
      text: 'Example list\n<row><AsyncImage query="first" aspectRatio="5:4" maxWidth="144px"/><box>**<Entity category="people" value="1. A verified row"/>**\n\n- First detail\n- Second detail</box></row>\n<row><AsyncImage query="second"/><box>Another row</box></row>',
      observedAt: "2026-10-20T00:00:03.000Z",
      source: "history_api",
      extraPayload: { content_kind:"markdown", completeness:"provider_history_api" },
    }),
    assetEvent({ conversationKey: "viewer-fixture", messageKey: "assistant-image-row", assetKey: "assistant-image-row:inline:12345678", displayName: "Archived example", mimeHint: null, byteSizeHint: null }),
    assetEvent({ conversationKey: "viewer-fixture", messageKey: "assistant-image-row", assetKey: "assistant-image-row:asset:0", displayName: "Archived example", mimeHint: null, byteSizeHint: null }),
    assetEvent({ conversationKey: "viewer-fixture", messageKey: "assistant-image-row", assetKey: "assistant-image-row:attachment:standalone", displayName: "Standalone image", mimeHint: null, byteSizeHint: null }),
    assetEvent({ conversationKey: "viewer-fixture", messageKey: "assistant-image-row", assetKey: "assistant-image-row:asset:unbacked", displayName: "Unrelated reference", mimeHint: null, byteSizeHint: null }),
    assetEvent({ conversationKey: "viewer-fixture", messageKey: "assistant-image-row", assetKey: "assistant-image-row:asset:report", displayName: "notes.txt", mimeHint: "text/plain", byteSizeHint: 11 }),
    messageEvent({
      conversationKey: "viewer-fixture",
      messageKey: "assistant-rank",
      text: [
        '{@body const rows=[{name:"Sky",r:[3,2]},{name:"Sea",r:[2,2]}]}',
        '{@body const [scores,setScores]=DIL.useState(rows.map(x=>x.r))}',
        '{@body const ranked=scores.map((s,i)=>({total:s.reduce((a,b)=>a+b,0),name:rows[i].name})).sort((a,b)=>b.total-a.total)}',
        '<box>{#each rows as row,i}<slider min={0} max={3} step={1} value={scores[i][0]} onChange={v=>setScores(old=>old.map((arr,k)=>k===i?arr.map((x,m)=>m===0?v:x):arr))}/>{/each}',
        '{#each ranked as r,i}<text>{i+1}. {r.name} {r.total}</text>{/each}</box>',
        '{@body const [mode,setMode]=DIL.useState("one")}',
        '{@body const modes=[{id:"one",a:"First view"},{id:"two",a:"Second view"}]}',
        '{@body const selected=modes.find(m=>m.id===mode)}',
        '<box><radio-group value={mode} onChange={setMode}>{#each modes as m}<radio value={m.id}>{m.id}</radio>{/each}</radio-group>',
        '{#each [{key:"a"}] as x}<text>{selected[x.key]}</text>{/each}</box>',
      ].join("\n"),
      extraPayload: { content_kind:"markdown", completeness:"provider_history_api" },
    }),
    messageEvent({
      conversationKey: "viewer-fixture",
      messageKey: "assistant-chart",
      text: "~~~mermaid\nflowchart LR\n A --> B\n~~~\n\n~~~mermaid\ninvalid diagram\n~~~",
      extraPayload: { content_kind:"markdown", completeness:"provider_history_api" },
    }),
    messageEvent({
      conversationKey: "viewer-fixture",
      messageKey: "assistant-dom",
      text: "Use npm test now",
      extraPayload: { structure: [
        { kind: "layout", component: "box", options: {background: "#252827", color: "rgb(237, 237, 237)", paddingPx: "12px"}, children: [
          { kind: "layout", component: "icon", options: {fontSize: "20px"}, children: [{ kind: "svg", markup: '<svg viewBox="0 0 24 24"><path d="M0 0L24 24"/></svg>' }] },
          { kind: "layout", component: "box", options: {}, children: [{kind: "layout", component: "title", options: {color: "rgb(255, 255, 255)"}, children: [{kind:"paragraph", text: "White label"}]}] },
        { kind: "paragraph", text: "Use npm test now", inline_markdown: "Use `npm test` **now**" },
        ] },
        { kind: "layout", component: "imagecollage", options: {}, children: [
          { kind: "image", asset_key: "assistant-dom:inline:12345678", legacy_asset_key:"assistant-dom:asset:0", alt: "test photo", options:{fit:"cover",position:"83% 50%"} },
          { kind: "image" }, { kind: "image" },
        ] },
        { kind: "paragraph", text: "Below the collage" },
        { kind: "layout", component:"row", options:{}, children:[
          { kind:"layout", component:"asyncimage", options:{width:"100%", height:"100%", aspectRatio:"16:9"}, children:[{kind:"image", asset_key:"assistant-dom:inline:12345678"}] },
          { kind:"layout", component:"box", options:{width:"100%"}, children:[{kind:"paragraph", text:"A caption long enough to wrap onto another line on a narrow page."}] }
        ] },
        { kind:"layout", component:"icon", options:{name:"square-round-corner"}, children:[] },
      ] },
    }),
    assetEvent({ conversationKey: "viewer-fixture", messageKey: "assistant-dom", assetKey: "assistant-dom:inline:12345678", displayName: "inline.png", mimeHint: null, byteSizeHint: null }),
    assetEvent({conversationKey:"viewer-fixture", messageKey:"assistant-dom", assetKey:"assistant-dom:asset:0", displayName:"inline.png", mimeHint:null, byteSizeHint:null}),
    messageEvent({conversationKey:"viewer-fixture", messageKey:"user-photo", role:"user", text:"这张示意图怎么画？"}),
    messageEvent({
      conversationKey: "viewer-fixture", messageKey: "tool-output",
      text: "```text\n(120, 80)\n<<ImageDisplayed>>\n```",
      extraPayload: {content_kind: "markdown", completeness: "provider_history_api", warnings: ["history_api_tool_output"]},
    }),
    messageEvent({conversationKey:"viewer-fixture", messageKey:"user-long", role:"user", text:"请把这条比较长的消息排成自然宽度，空间不足时再换行。我希望它能使用对话区域的大半宽度。"}),
    messageEvent({
      conversationKey: "search-fixture", messageKey: "search-target",
      text: ["开头出现定位词一次。", ...Array(45).fill("用于拉开距离的正文。"), "**第二处定位词**在消息后面。"].join("\n\n"),
      extraPayload: {content_kind: "markdown"},
    }),
    ...["user-photo:attachment:file", "user-photo:multimodal:1"].map(assetKey =>
      assetEvent({conversationKey:"viewer-fixture", messageKey:"user-photo", assetKey, displayName:"user.png", mimeHint:null, byteSizeHint:null})),
  ]);
  assert.equal(status, 200);
  assert.ok(json.results.every((result) => result.status === "durable_accepted"));

  for (const key of ["assistant-image-row:inline:12345678","assistant-image-row:attachment:standalone","assistant-dom:inline:12345678","user-photo:attachment:file","user-photo:multimodal:1"]) {
    const lookup = await fetch(baseUrl + "/v1/assets/lookup?asset_key=" + encodeURIComponent(key),
    {headers: {Authorization: "Bearer " + pair.token}}).then(r => r.json());
  const upload = await fetch(baseUrl + "/v1/assets?asset_ref_id=" + lookup.asset_ref_id, {
    method: "POST", headers: {Authorization: "Bearer " + pair.token, "Content-Type": "image/png"},
    body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+tJwAAAABJRU5ErkJggg==", "base64"),
  });
    assert.equal(upload.status, 200);
  }
  const page = await app.newPage({ locale: "zh-CN" });
  const errors = [];
  const external = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", async (route) => {
    if (new URL(route.request().url()).origin === baseUrl) {
      await route.continue();
    } else {
      external.push(route.request().resourceType());
      await route.abort();
    }
  });
  await page.goto(baseUrl + "/viewer");
  await page.locator(".conversation-item").filter({hasText: "Rich viewer fixture"}).click();
  const content = page.locator("article.message .content");
  await content.last().waitFor();
  const analysis = page.locator("details.tool-group");
  assert.equal(await analysis.locator("article").isVisible(), false);
  await analysis.locator("summary").click();
  assert.equal(await analysis.locator("pre code").innerText(), "(120, 80)\n");
  assert.match(await analysis.innerText(), /图片未归档/);
  await analysis.locator("summary").click();
  const markdown = content.filter({ hasText: "outer" });
  const dom = content.filter({ hasText: "Use npm test now" });
  assert.equal(await markdown.count(), 1);
  assert.equal(await dom.count(), 1);
  assert.equal(await markdown.locator("ul li ul li").textContent(), "inner");
  assert.equal(await markdown.locator("ol[start]").getAttribute("start"), "4");
  assert.deepEqual(await markdown.locator("tbody td").allTextContents(), ["a|b", "c"]);
  assert.equal((await markdown.locator("pre code").textContent()).trim(), "<box>literal</box>");
  assert.equal(await markdown.locator("math").count(), 3);
  assert.equal(await markdown.locator("b").getAttribute("onclick"), null);
  assert.equal(await markdown.getByRole("link", { name: "Read the article" }).getAttribute("href"), "https://example.invalid/read");
  assert.equal(await markdown.getByRole("link", { name: "Archived review" }).getAttribute("href"), "https://example.invalid/review");
  assert.equal(await markdown.getByText("引用 1 条，来源未归档", { exact: false }).count(), 1);
  assert.equal(await markdown.locator("img").count(), 0);
  const carrier = markdown.getByRole("radiogroup", {name: "Preferred carrier"});
  const fallback = markdown.getByRole("radiogroup", {name: "Fallback"});
  assert.ok(await carrier.getByRole("radio", {name: "Carrier A"}).isChecked());
  assert.ok(await fallback.getByRole("radio", {name: "Keep"}).isChecked());
  assert.equal(await carrier.evaluate(group => getComputedStyle(group).flexDirection), "row");
  assert.equal(await fallback.evaluate(group => getComputedStyle(group).flexDirection), "column");
  const policy = carrier.locator("xpath=ancestor::*[@data-local-form]");
  await policy.getByText("查看完整提交文本", {exact:true}).click();
  const prompt = policy.locator(".gen-local-prompt p");
  assert.equal(await prompt.textContent(), "Policy: network alpha, retain, monitor on, notification on.");
  await carrier.getByRole("radio", {name: "Carrier B"}).check();
  assert.equal(await prompt.textContent(), "Policy: network beta, retain, monitor on, notification on.");
  assert.equal(await carrier.getByRole("radio", {name: "Carrier A"}).isChecked(), false);
  assert.ok(await fallback.getByRole("radio", {name: "Keep"}).isChecked());
  assert.ok(await markdown.getByRole("checkbox", {name: "Monitor status"}).isChecked());
  const notify = markdown.getByRole("checkbox", {name: "Send a notification"});
  assert.ok(await notify.isChecked());
  await notify.uncheck();
  assert.ok(await markdown.getByRole("checkbox", {name: "Monitor status"}).isChecked());
  assert.equal(await notify.isChecked(), false);
  await fallback.getByRole("radio", {name: "Stop"}).check();
  assert.equal(await prompt.textContent(), "Policy: network beta, disable, monitor on, notification off.");
  assert.equal(await markdown.getByText("Match target", {exact:true}).count(), 1);
  assert.equal(await markdown.getByText("Domain match", {exact:true}).count(), 1);
  assert.equal(await markdown.getByText("Preview", {exact:true}).count(), 1);
  assert.ok(await markdown.getByRole("button", {name: "Apply policy"}).isDisabled());
  const studyFocus = markdown.getByRole("radiogroup", {name: "Study focus"});
  const exam = studyFocus.locator("xpath=ancestor::*[@data-local-form]");
  await exam.getByText("查看完整提交文本", {exact:true}).click();
  const examPrompt = exam.locator(".gen-local-prompt p");
  assert.equal(await studyFocus.locator("input:checked").count(), 0);
  assert.equal(await examPrompt.textContent(), "Exam: A\nFocus: Original default");
  await exam.getByRole("radio", {name: "Choice B"}).check();
  await studyFocus.getByRole("radio", {name: "Writing"}).check();
  assert.equal(await examPrompt.textContent(), "Exam: B\nFocus: Writing");
  assert.equal(await prompt.textContent(), "Policy: network beta, disable, monitor on, notification off.");
  const field = markdown.getByRole("textbox", {name: "2. second"});
  const recall = field.locator("xpath=ancestor::*[@data-local-form]");
  await recall.getByText("查看完整提交文本", {exact:true}).click();
  assert.equal(await recall.locator(".gen-local-prompt p").textContent(), "Review:\n1. first: Pass\n2. second: Pass");
  await field.fill("New answer");
  assert.equal(await recall.locator(".gen-local-prompt p").textContent(), "Review:\n1. first: Pass\n2. second: New answer");
  assert.equal(await markdown.getByText("DIL.useState", {exact:false}).count(), 0);
  assert.equal(await markdown.locator(".widget-raw").count(), 0);
  const decisions = markdown.locator(".gen-live").filter({hasText:"Decision preview"});
  const decisionText = decisions.locator(".gen-local-prompt p");
  assert.equal(await decisionText.textContent(), "Q1:B Long/None");
  await decisions.locator("select").selectOption("A");
  await decisions.locator("textarea").fill("memo");
  assert.equal(await decisionText.textContent(), "Q1:A Short/memo");
  const choices = markdown.locator(".gen-live").filter({hasText:"Choice preview"});
  assert.equal(await choices.locator("textarea").count(), 0);
  await choices.locator("summary").click();
  await choices.getByText("Custom", {exact:true}).click();
  await choices.locator("textarea").fill("manual");
  assert.equal(await choices.locator("details[open] p").textContent(), "Custom:manual");
  const size = markdown.locator(".gen-live").filter({hasText:"Size preview"});
  assert.equal(await size.locator("details p").textContent(), "Size:Missing");
  await size.getByText("Large", {exact:true}).click();
  assert.equal(await size.locator("details p").textContent(), "Size:Large");
  assert.match(await size.innerText(), /1\/1/);
  const mixed = markdown.locator(".gen-live").filter({hasText:"Mixed preview"});
  await mixed.getByText("B", {exact:true}).click();
  await mixed.getByText("Y", {exact:true}).click();
  assert.equal(await mixed.locator("details p").textContent(), "A/B Y");
  const fillRatio = () => markdown.locator(".gen-live").filter({hasText:"Three"})
    .locator('[data-layout="box"]:empty').evaluate(fill =>
      fill.getBoundingClientRect().width / fill.parentElement.getBoundingClientRect().width);
  assert.ok(Math.abs(await fillRatio() - 2/6) < 0.001);
  await markdown.getByRole("button", {name:"Three", exact:true}).click();
  assert.ok(Math.abs(await fillRatio() - 3/6) < 0.001);
  assert.equal(await markdown.getByText("23 ml", {exact:true}).count(), 1);
  assert.equal(await markdown.getByText("First task").count(), 1);
  await markdown.getByRole("button", {name:/Plan B/}).click();
  assert.equal(await markdown.getByText("First task").count(), 0);
  assert.equal(await markdown.getByText("Second task").count(), 1);
  assert.equal(await markdown.locator(".gen-live hr").count(), 1);
  const diagram = markdown.locator(".gen-live").filter({hasText:"Advance"});
  const gradient = await diagram.locator("radialGradient").getAttribute("id");
  assert.match(gradient, /^cca-svg-\d+-sun$/);
  assert.equal(await diagram.locator("circle").getAttribute("fill"), "url(#" + gradient + ")");
  await diagram.getByText("Advance").click();
  assert.equal(await diagram.locator("rect").count(), 1);
  assert.equal(await diagram.getByText("Final").count(), 1);
  await diagram.getByRole("button", {name:"Restart"}).click();
  assert.equal(await diagram.locator("circle").count(), 1);
  assert.equal(await diagram.getByText("Restarted").count(), 1);
  assert.equal(await diagram.getByText("Original").count(), 0);
  const rejected = await page.evaluate(() => {
    const samples = ["window.location", "items.constructor", "items.map(x=>x.constructor)", "Math.random()"];
    return samples.map(source => {
      const model = {
        runtime: {data:{items:[1]}, states:[], computed:{value:source}},
        component:"box", children:[],
      };
      try {
        window.ccaLiveLayout(document.createElement("div"), model, () => {});
        return false;
      } catch (error) {
        return error.message === "Unsupported GenUI expression";
      }
    });
  });
  assert.deepEqual(rejected, [true, true, true, true]);
  const email = markdown.getByRole("checkbox", {name: /Email/});
  const carousel = markdown.locator(".gen-carousel");
  assert.equal(await carousel.locator(".gen-slide").count(), 3);
  await carousel.getByRole("button", {name:"下一张"}).click();
  assert.ok(await carousel.locator(".gen-track").evaluate(track => track.scrollLeft > 0));
  await carousel.getByRole("button", {name:"上一张"}).click();
  assert.equal(await carousel.locator(".gen-track").evaluate(track => track.scrollLeft), 0);
  const note = markdown.getByPlaceholder("Extra note");
  const noteForm = note.locator("xpath=ancestor::*[@data-local-form]");
  await noteForm.getByText("查看完整提交文本").click();
  const notePreview = noteForm.locator(".gen-local-prompt p");
  assert.equal(await notePreview.textContent(), "Note: Empty");
  await note.fill("  detail  ");
  assert.equal(await notePreview.textContent(), "Note: detail");
  await note.fill("   ");
  assert.equal(await notePreview.textContent(), "Note: Empty");
  assert.equal(await email.evaluate(x => getComputedStyle(x).borderRadius), "50%");
  for (const [label, direction] of [["Inline label", "row"], ["Stacked label", "column"]]) {
    const box = markdown.locator('[data-layout="box"]').filter({hasText: label});
    assert.equal(await box.evaluate(x => getComputedStyle(x).flexDirection), direction);
    assert.ok(await box.locator("svg.gen-symbol path").count());
  }
  assert.ok(await email.isChecked());
  const checklist = email.locator("xpath=ancestor::div[contains(@class,'widget-box')]");
  await checklist.getByText("查看完整提交文本").click();
  const preview = checklist.locator(".gen-local-prompt p");
  assert.equal(await preview.textContent(), "Keep: A1 Email; Skip: A2 RSS");
  await markdown.getByRole("checkbox", {name: /RSS/}).check();
  assert.equal(await preview.textContent(), "Keep: A1 Email, A2 RSS; Skip: ");
  assert.equal(await markdown.locator(".widget-question > .group-count").first().textContent(), "已选 2 / 2");
  await markdown.getByText("全部清空", {exact:true}).click();
  assert.ok(!(await email.isChecked()));
  assert.equal(await preview.textContent(), "Keep: ; Skip: A1 Email, A2 RSS");
  await markdown.getByText("恢复推荐", {exact:true}).click();
  assert.ok(await email.isChecked());
  assert.equal(await preview.textContent(), "Keep: A1 Email; Skip: A2 RSS");
  assert.equal(await dom.locator("p code").textContent(), "npm test");
  assert.equal(await dom.locator("strong").textContent(), "now");
  assert.equal(await markdown.locator(".writing-block strong").textContent(), "Separate draft");
  assert.equal(await markdown.locator('[data-layout="grid-item"]').count(), 2);
  assert.equal((await markdown.locator('[data-layout="grid"] [data-layout="caption"]').textContent()).trim(), "Blue");
  assert.equal(await markdown.locator('[data-layout="asyncimage"]').textContent(), "图片未归档");
  assert.deepEqual(await dom.locator('[data-layout="box"]').first().evaluate(card => {
    const style = getComputedStyle(card);
    return [style.padding, style.color, card.querySelector("svg").getBoundingClientRect().width];
  }), ["12px", "rgb(237, 237, 237)", 20]);
  const collage = dom.locator(".gen-image-collage");
  await collage.locator("img").evaluate(img => img.decode());
  assert.equal(await collage.locator("img").count(), 1);
  assert.equal(await collage.locator("img").evaluate(img => getComputedStyle(img).objectPosition), "83% 50%");
  assert.equal(await collage.locator(".inline-image-missing").count(), 2);
  assert.ok(await collage.evaluate(g => {
    const boundary = g.getBoundingClientRect();
    return g.nextElementSibling.getBoundingClientRect().top >= boundary.bottom &&
      Array.from(g.children).every(x => x.getBoundingClientRect().bottom <= boundary.bottom + 1);
  }));
  for (const [colorScheme, expected] of [["dark", "rgb(23, 23, 23)"], ["light", "rgb(245, 246, 248)"]]) {
    await page.emulateMedia({colorScheme});
    assert.equal(await page.locator("body").evaluate(b => getComputedStyle(b).backgroundColor), expected);
    assert.equal(await dom.locator('[data-layout="box"]').first().evaluate(box => getComputedStyle(box).color), "rgb(237, 237, 237)");
    assert.equal(await dom.locator('[data-layout="title"]').evaluate(title => getComputedStyle(title).color), "rgb(255, 255, 255)");
  }
  await page.setViewportSize({width: 580, height: 900});
  assert.ok(await dom.locator(".gen-image-row").evaluate(row => {
    const [image, caption] = row.children;
    const first = image.getBoundingClientRect(), second = caption.getBoundingClientRect();
    return second.left >= first.right && Math.abs(first.top - second.top) < 2 &&
      image.querySelector("img").getBoundingClientRect().bottom <= first.bottom + 1;
  }));
  assert.equal(await dom.locator('[data-layout="icon"]').count(), 1);
  assert.equal(await page.locator("article.message").filter({hasText: "Use npm test now"}).locator(".asset").count(), 0);
  const user = page.locator(".message-user").filter({hasText: "这张示意图怎么画？"});
  assert.equal(await user.locator(".user-image-thumbnails img").count(), 1);
  assert.equal(await user.locator(".assets").count(), 0);
  assert.equal(await user.locator(".content p").evaluate(paragraph => {
    const text = document.createRange();
    text.selectNodeContents(paragraph);
    return text.getClientRects().length;
  }), 1);
  const examples = page.locator("article.message").filter({hasText: "Example list"});
  const exampleRows = examples.locator('[data-layout="row"]');
  assert.equal(await exampleRows.first().getByAltText("Archived example").count(), 1);
  assert.equal(await exampleRows.first().locator("strong").textContent(), "1. A verified row");
  assert.deepEqual(await exampleRows.first().locator("li").allTextContents(), ["First detail", "Second detail"]);
  assert.equal(await exampleRows.last().locator(".inline-image-missing").count(), 1);
  assert.deepEqual(await examples.locator(".asset-image-previews img").evaluateAll(imgs => imgs.map(img => img.alt)), ["Standalone image"]);
  assert.deepEqual((await examples.locator(".asset .asset-name").allTextContents()).sort(), ["Unrelated reference", "notes.txt"]);
  assert.ok(await user.evaluate(article => article.querySelector(".user-image-thumbnails").getBoundingClientRect().bottom <= article.querySelector(".content").getBoundingClientRect().top));
  const rank = page.locator("article.message").filter({hasText:"1. Sky 5"});
  await rank.locator("input[type=range]").first().press("Home", {timeout:3000});
  await page.getByText("1. Sea 4", {exact:true}).waitFor({timeout:3000});
  await page.getByRole("radio", {name:"two",exact:true}).check({timeout:3000});
  await page.getByText("Second view", {exact:true}).waitFor({timeout:3000});
  const diagramSource = page.getByText("invalid diagram", { exact: true });
  await diagramSource.scrollIntoViewIfNeeded({timeout: 3000});
  await page.getByText("Mermaid 源码", { exact: true }).first().waitFor({ timeout: 4000 });
  assert.ok(await diagramSource.isVisible());
  await user.locator(".user-image-thumbnails button").click();
  assert.equal(await page.locator("#image-viewer").evaluate(d => d.open), true);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#image-viewer").evaluate(d => d.open), false);
  await page.setViewportSize({width: 1280, height: 900});
  const longUser = page.locator(".message-user").filter({hasText: "请把这条比较长的消息"});
  assert.ok(await longUser.evaluate(article => {
    const ratio = article.offsetWidth / article.parentElement.clientWidth;
    return ratio >= 0.5 && ratio <= 0.71;
  }));
  const steps = markdown.locator('ol[data-layout="list"] > li');
  assert.equal(await steps.first().locator("p > strong").textContent(), "Structured step");
  assert.deepEqual(await steps.evaluateAll(items => items.map(item =>
    getComputedStyle(item, "::after").borderInlineStartWidth)), ["2px", "0px"]);
  assert.equal(await markdown.locator('ol[data-layout="list"] pre').count(), 0);
  await page.locator("#search-input").fill("定位词");
  const hits = page.locator(".search-hit");
  await hits.nth(1).waitFor();
  assert.equal(await hits.count(), 2);
  assert.equal(await hits.nth(1).locator("mark").textContent(), "定位词");
  assert.match(await hits.nth(1).textContent(), /第二处.*在消息后面/);
  await hits.nth(1).click();
  await page.waitForFunction(() => CSS.highlights?.has("archive-search-hit"));
  assert.deepEqual(await page.evaluate(() => {
    const [range] = CSS.highlights.get("archive-search-hit");
    const rect = range.getBoundingClientRect();
    const main = document.querySelector("#main");
    const panel = main.getBoundingClientRect();
    return {
      match: range.toString(),
      paragraph: range.startContainer.parentElement.closest("p").textContent,
      visible: rect.top >= panel.top && rect.bottom <= panel.bottom,
      scrolled: main.scrollTop > 0,
    };
  }), {match:"定位词", paragraph:"第二处定位词在消息后面。", visible:true, scrolled:true});
  await page.locator("#viewer-language").click();
  await page.locator('html[lang="en"] #account-select option').first().waitFor({state:"attached"});
  assert.equal(await page.locator("#search-input").getAttribute("placeholder"), "Search conversations or messages…");
  await page.reload();
  await page.locator('html[lang="en"] #viewer-language').waitFor();
  assert.equal(await page.locator("#viewer-language").textContent(), "中文");
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
});
