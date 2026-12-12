import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { MAX_BROWSER_TABS, type BrowserInputReply, type BrowserObservation, type BrowserObserveReply } from "../../packages/contracts/browser.js";
import { browserEnvironment, observeBrowser, type BrowserConnection } from "../../packages/pi-adapter/src/browser-channel.js";

const document = { url: "https://example.test/", title: "Local fixture", documentId:randomUUID() };
const target={tabId:randomUUID(),documentId:document.documentId};
const captureKey=createHash("sha256").update("fixture-screenshot").digest("hex");
const windowsOnly = { skip: process.platform !== "win32" };

async function fixturePipe(t: TestContext, respond: (request: unknown) => unknown): Promise<BrowserConnection> {
  const connection = { endpoint: `\\\\.\\pipe\\pi-pa-observe-test-${randomUUID()}`, token: randomUUID() };
  const server = createServer((socket) => {
    let request = "";
    socket.setEncoding("utf8").on("data", (part) => {
      request += part;
      if (!request.includes("\n")) return;
      const { token, ...operation } = JSON.parse(request);
      assert.equal(token === connection.token, true);
      socket.end(JSON.stringify(respond(operation)) + "\n");
    });
  });
  await new Promise<void>((ready, reject) => server.once("error", reject).listen(connection.endpoint, ready));
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  return connection;
}

async function listen(t: TestContext, reply: BrowserObserveReply | BrowserInputReply, expected: unknown): Promise<BrowserConnection> {
  return fixturePipe(t, request => {
    assert.deepEqual(request, expected);
    return reply;
  });
}

async function fixtureSession(t: TestContext, connection: BrowserConnection, tools: string[], input = false) {
  const base = resolve(tmpdir());
  const cwd = await mkdtemp(join(base, "pi-pa-browser-extension-"));
  t.after(async () => {
    if (dirname(cwd) === base && basename(cwd).startsWith("pi-pa-browser-extension-")) {
      await rm(cwd, { force: true, recursive: true });
    }
  });
  for (const [name, value] of Object.entries({
    PI_OFFLINE: "1", [browserEnvironment.endpoint]: connection.endpoint, [browserEnvironment.token]: connection.token,
    [browserEnvironment.input]: input ? "1" : "0",
  })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const { createAgentSession, DefaultResourceLoader, SettingsManager, SessionManager } = await import("@earendil-works/pi-coding-agent");
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager: SettingsManager.create(cwd, cwd, { projectTrusted: false }),
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: "", appendSystemPrompt: [""],
    additionalExtensionPaths: [resolve(__dirname, "../../packages/pi-adapter/src/browser-extension.js")],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir: cwd, resourceLoader, sessionManager: SessionManager.inMemory(cwd),
    tools,
  });
  return session;
}

test("receives a typed snapshot from the authorized named pipe", windowsOnly, async (t) => {
  const result: BrowserObservation = { ...document, kind:"snapshot",...target,snapshotId:randomUUID(),items:[{role:"heading",name:"Fixture"}] };
  const connection = await listen(t, { ok: true, result }, {type:"snapshot",target});
  assert.deepEqual(await observeBrowser(connection,"snapshot",target), result);
});

test("browser_find requires a scoped reply with explicit coverage and only audits counts", windowsOnly, async t => {
  const filter = {find:"local phrase"};
  const snapshot = {...document, kind:"snapshot", ...target, snapshotId:randomUUID(),
    items:[{role:"button",name:"Local phrase",ref:"e1"}]};
  const replies = [{...snapshot,truncated:true}, snapshot, {...snapshot,truncated:false,documentId:randomUUID()}];
  const connection = await fixturePipe(t, request => {
    assert.deepEqual(request,{type:"snapshot",target,...filter});
    return {ok:true,result:replies.shift()};
  });
  const session = await fixtureSession(t,connection,["browser_find"]);
  try {
    const find = session.state.tools.find(tool => tool.name === "browser_find");
    assert.ok(find);
    const result = await find.execute("fixture-find",{...target,text:filter.find});
    assert.deepEqual(JSON.parse((result.content[0] as {text:string}).text),{...snapshot,truncated:true});
    assert.deepEqual(JSON.parse(JSON.stringify(result.details)),{audit:{items:1}});
    await assert.rejects(observeBrowser(connection,"snapshot",target,undefined,filter), /не подтвердил/);
    await assert.rejects(observeBrowser(connection,"snapshot",target,undefined,filter), /изменились/);
  } finally { session.dispose(); }
});

test("rejects an error response without disclosing gateway diagnostics", windowsOnly, async (t) => {
  const connection = await listen(t, { ok: false, error: "private server diagnostic" }, {type:"screenshot",target,captureCallKey:captureKey});
  await assert.rejects(observeBrowser(connection,"screenshot",target,undefined,captureKey), { message: "Текущая вкладка браузера недоступна для этого чата." });
});

const screenshotId=randomUUID();
const screenshotMetadata={...document,kind:"screenshot",...target,screenshotId,captureId:screenshotId,width:1,height:1} as const;

test("pinned Pi returns screenshot geometry without PNG bytes or page URL when images are disabled",windowsOnly,async t=>{
  const previous=process.env.PI_PA_BLOCK_IMAGES
  process.env.PI_PA_BLOCK_IMAGES='1'
  t.after(()=>{if(previous===undefined)delete process.env.PI_PA_BLOCK_IMAGES;else process.env.PI_PA_BLOCK_IMAGES=previous})
  const frame={mode:'viewport' as const,background:false,viewportWidth:1,viewportHeight:1,pageWidth:1,pageHeight:1,
    clip:{x:0,y:0,width:1,height:1},elements:[],delivery:'text-only' as const}
  const connection=await listen(t,{ok:true,result:{...screenshotMetadata,frame}},{type:"screenshot",target,captureCallKey:captureKey,screenshot:{mode:'viewport',vision:false}});
  const session=await fixtureSession(t,connection,["browser_snapshot","browser_screenshot"]);
  try{
    assert.deepEqual(session.getActiveToolNames().sort(),["browser_screenshot","browser_snapshot"]);
    const screenshot=session.state.tools.find(tool=>tool.name==="browser_screenshot");
    assert.ok(screenshot);
    const result=await screenshot.execute("fixture-screenshot",target);
    const {url:_,title:__,...receipt}=screenshotMetadata;
    assert.deepEqual(result.content,[{type:"text",text:JSON.stringify({kind:receipt.kind,tabId:receipt.tabId,
      documentId:receipt.documentId,screenshotId:receipt.screenshotId,captureId:receipt.captureId,width:1,height:1,...frame})}]);
    assert.deepEqual(result.details,{audit:{width:1,height:1}});
  }finally{session.dispose();}
});

test("screenshot receipt rejects missing linkage, out-of-range size, pixels and unredacted address",windowsOnly,async t=>{
  const screenshots=[
    {...screenshotMetadata,captureId:randomUUID()},
    {...screenshotMetadata,tabId:screenshotMetadata.tabId+"\n"},
    {...screenshotMetadata,width:1601},
    {...screenshotMetadata,height:0},
    {...screenshotMetadata,imageBase64:"iVBORw0KGgo="},
    {...screenshotMetadata,url:"https://example.test/?fixture=unredacted"},
  ];
  const connection=await fixturePipe(t,()=>({ok:true,result:screenshots.shift()}));
  while(screenshots.length)await assert.rejects(observeBrowser(connection,"screenshot",target,undefined,captureKey),
    {message:"Получен некорректный ответ от браузера."});
});

for (const outcome of ["applied", "rejected", "stale_ref", "unknown"] as const) {
  test(`pinned Pi receives the browser input result for ${outcome} with the matching error flag`, windowsOnly, async (t) => {
    const target = { tabId: randomUUID(), documentId: randomUUID(), snapshotId: randomUUID(), ref: "e1" };
    const connection = await listen(t, {
      ok: true, result: { kind: "input", actionId: randomUUID(), outcome, message: "private gateway text" },
    }, { type: "input", target, operation: { kind: "click" } });
    const session = await fixtureSession(t, connection, ["browser_click", "browser_fill"], true);
    try {
      const click = session.state.tools.find(tool => tool.name === "browser_click");
      assert.ok(click);
      const result = await click.execute("fixture-click", target);
      assert.equal(result.isError, outcome !== "applied");
      assert.deepEqual(result.details, { outcome });
      assert.doesNotMatch(JSON.stringify(result), /private gateway text/);
    } finally {
      session.dispose();
    }
  });
}

test("pinned Pi registers navigation with browser access and keeps element input optional", windowsOnly, async t => {
  const active = { tabId: randomUUID(), documentId: randomUUID() };
  const targetTabId = randomUUID();
  const url = "https://example.test/next?q=fixture";
  const tabs: BrowserObservation = { kind: "tabs", ...active, tabs: [
    { id: active.tabId, title: "Active", url: "https://example.test/" },
    { id: targetTabId, title: "", url: "about:blank" },
  ] };
  const operations = [
    { name: "browser_navigate", args: { ...active, url }, operation: { kind: "navigate", url } },
    { name: "browser_back", args: active, operation: { kind: "back" } },
    { name: "browser_forward", args: active, operation: { kind: "forward" } },
    { name: "browser_reload", args: { ...active, ignoreCache: true }, operation: { kind: "reload", ignoreCache: true } },
    { name: "browser_stop", args: active, operation: { kind: "stop" } },
    { name: "browser_new_tab", args: { ...active, url }, operation: { kind: "tab-new", url } },
    { name: "browser_select_tab", args: { ...active, targetTabId }, operation: { kind: "tab-select", tabId: targetTabId } },
    { name: "browser_close_tab", args: { ...active, targetTabId }, operation: { kind: "tab-close", tabId: targetTabId } },
  ] as const;
  const nav = ["browser_tabs", ...operations.map(operation => operation.name)];
  const view = ["browser_screenshot", "browser_snapshot"];
  const input = ["browser_click", "browser_fill", "browser_press", "browser_scroll", "browser_click_at", "browser_drag"];
  const sent: unknown[] = [];
  const actionId = randomUUID();
  const connection = await fixturePipe(t, request => {
    sent.push(request);
    if (sent.length === 1) return { ok: true, result: tabs };
    return { ok: true, result: { kind: "input", actionId, outcome: sent.length === 2 ? "applied" : "stale_ref", message: "private diagnostic" } };
  });
  await t.test("explicit element input adds click and fill alongside navigation", async test => {
    const session = await fixtureSession(test, connection, [...view, ...input, ...nav], true);
    try { assert.deepEqual(session.getActiveToolNames().sort(), [...view, ...input, ...nav].sort()); }
    finally { session.dispose(); }
  });
  await t.test("browser alone registers view and navigation", async test => {
    const session = await fixtureSession(test, connection, [...view, ...input, ...nav]);
    try {
      assert.deepEqual(session.getActiveToolNames().sort(), [...view, ...nav].sort());
      const list = session.state.tools.find(tool => tool.name === "browser_tabs");
      assert.ok(list);
      const listReply=await list.execute("tabs",{});
      assert.deepEqual(listReply.content,[{type:"text",text:JSON.stringify(tabs)}]);
      assert.deepEqual(listReply.details,{audit:{tabs:2}});
      for (const { name, args } of operations) {
        const tool = session.state.tools.find(item => item.name === name);
        assert.ok(tool);
        assert.equal(tool.parameters.additionalProperties, false);
        assert.deepEqual(Object.keys(tool.parameters.properties).sort(), Object.keys(args).sort());
        const result = await tool.execute(name, args);
        const applied = name === "browser_navigate";
        assert.equal(result.isError, !applied);
        assert.deepEqual(result.details, { outcome: applied ? "applied" : "stale_ref" });
        if (!applied) assert.match(JSON.stringify(result), /browser_tabs/);
        assert.doesNotMatch(JSON.stringify(result), /private diagnostic/);
      }
      const navigate = session.state.tools.find(tool => tool.name === "browser_navigate");
      assert.ok(navigate);
      assert.deepEqual((await navigate.execute("invalid-url", { ...active, url: "file:///C:/test" })).details, { outcome: "rejected" });
    } finally { session.dispose(); }
  });
  assert.deepEqual(sent, [{ type: "tabs" }, ...operations.map(({ operation }) => ({ type: "input", target: active, operation }))]);
});

test("pinned Pi sends only a focused key and a scoped scroll on the browser pipe", windowsOnly, async t => {
  const tab = { tabId: randomUUID(), documentId: randomUUID() };
  const element = { ...tab, snapshotId: randomUUID(), ref: "e1" };
  const actionId = randomUUID();
  const sent: unknown[] = [];
  const connection = await fixturePipe(t, request => {
    sent.push(request);
    return { ok: true, result: { kind: "input", actionId, outcome: "applied", message: "private diagnostic" } };
  });
  const session = await fixtureSession(t, connection, ["browser_press", "browser_scroll"], true);
  try {
    assert.deepEqual(session.getActiveToolNames().sort(), ["browser_press", "browser_scroll"]);
    const press = session.state.tools.find(tool => tool.name === "browser_press");
    const scroll = session.state.tools.find(tool => tool.name === "browser_scroll");
    assert.ok(press && scroll);
    assert.deepEqual(Object.keys(press.parameters.properties).sort(), ["documentId", "key", "ref", "snapshotId", "tabId"]);
    assert.deepEqual(Object.keys(scroll.parameters.properties).sort(), ["deltaY", "documentId", "tabId"]);
    assert.equal(press.parameters.additionalProperties, false);
    assert.equal(scroll.parameters.additionalProperties, false);
    assert.deepEqual((await press.execute("press", { ...element, key: "Enter" })).details, { outcome: "applied" });
    assert.deepEqual((await scroll.execute("scroll", { ...tab, deltaY: -1200 })).details, { outcome: "applied" });
    assert.deepEqual((await press.execute("bad-key", { ...element, key: "Tab" })).details, { outcome: "rejected" });
    assert.deepEqual((await scroll.execute("bad-delta", { ...tab, deltaY: 0 })).details, { outcome: "rejected" });
  } finally { session.dispose(); }
  assert.deepEqual(sent, [
    { type: "input", target: element, operation: { kind: "press", key: "Enter" } },
    { type: "input", target: tab, operation: { kind: "scroll", deltaY: -1200 } },
  ]);
});

test("pinned Pi validates coordinates and sends each screenshot-scoped action once", windowsOnly, async t => {
  const { tabId, documentId, screenshotId } = screenshotMetadata;
  const target = { tabId, documentId, screenshotId };
  const point = { x: 7, y: 29 };
  const points = [point, { x: 80, y: 40 }, { x: 90, y: 50 }];
  const actionId = randomUUID();
  const sent: unknown[] = [];
  const connection = await fixturePipe(t, request => {
    sent.push(request);
    const outcome = sent.length === 1 ? "applied" : "stale_ref";
    return { ok: true, result: { kind: "input", actionId, outcome, message: "private diagnostic" } };
  });
  const session = await fixtureSession(t, connection, ["browser_click_at", "browser_drag"], true);
  try {
    const { Value } = await import("typebox/value");
    const clickAt = session.state.tools.find(tool => tool.name === "browser_click_at");
    const drag = session.state.tools.find(tool => tool.name === "browser_drag");
    assert.ok(clickAt && drag);
    assert.equal(clickAt.parameters.additionalProperties, false);
    assert.equal(drag.parameters.additionalProperties, false);
    assert.ok(Value.Check(clickAt.parameters, { ...target, ...point }));
    assert.ok(Value.Check(drag.parameters, { ...target, points }));
    assert.ok(!Value.Check(clickAt.parameters, { ...target, x: 0.5, y: 1 }));
    assert.ok(!Value.Check(drag.parameters, { ...target, points: [point] }));
    assert.ok(!Value.Check(drag.parameters, { ...target, points: [point, { ...point, button: "right" }] }));
    const clicked = await clickAt.execute("coord-click", { ...target, ...point });
    assert.equal(clicked.isError, false);
    assert.deepEqual(clicked.details, { outcome: "applied" });
    const dragged = await drag.execute("coord-drag", { ...target, points });
    assert.equal(dragged.isError, true);
    assert.deepEqual(dragged.details, { outcome: "stale_ref" });
    assert.match(JSON.stringify(dragged.content), /browser_screenshot/);
    assert.doesNotMatch(JSON.stringify(dragged), /private diagnostic/);
    assert.deepEqual((await clickAt.execute("outside-range", { ...target, x: -1, y: 0 })).details, { outcome: "rejected" });
  } finally { session.dispose(); }
  assert.deepEqual(sent, [
    { type: "input", target, operation: { kind: "click-at", ...point } },
    { type: "input", target, operation: { kind: "drag", points } },
  ]);
});

test("browser tabs reply rejects large, ambiguous and unredacted lists", windowsOnly, async t => {
  const tabId = randomUUID();
  const documentId = randomUUID();
  const valid = { id: tabId, title: "Fixture", url: "https://example.test/" };
  const lists = [
    [{ ...valid, id: randomUUID() }],
    [valid, { ...valid }],
    [{ ...valid, url: "https://example.test/?private" }],
    [{ ...valid, title: "x".repeat(201) }],
    Array.from({ length: MAX_BROWSER_TABS + 1 }, () => ({ ...valid, id: randomUUID() })),
  ];
  const connection = await fixturePipe(t, request => {
    assert.deepEqual(request, { type: "tabs" });
    return { ok: true, result: { kind: "tabs", tabId, documentId, tabs: lists.shift()! } };
  });
  while (lists.length) {
    await assert.rejects(observeBrowser(connection, "tabs"), { message: "Получен некорректный ответ от браузера." });
  }
});
