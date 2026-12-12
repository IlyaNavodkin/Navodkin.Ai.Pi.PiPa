import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { BROWSER_NAVIGATION_CAPABILITY, type PiActivity } from "../../packages/contracts/index.js";
import {
  browserNavigationUrl, confirmedBrowserTarget, isBrowserCommand, isBrowserNavigationInput, isBrowserToolInput,
  type BrowserInputRequest,
} from "../../packages/contracts/browser.js";
import { ChatActivity } from "../../packages/pi-adapter/src/chat-activity.js";
import {parseObservation} from '../../packages/pi-adapter/src/browser-channel.js'
import { PiConfigurationError, startPiSession } from "../../packages/pi-adapter/src/index.js";

const target = { tabId: randomUUID(), documentId: randomUUID() };
const tabId = randomUUID();

test('diagnostic recordings require a confirmed outcome and recording id',()=>{
  const parse=(data:unknown)=>parseObservation({ok:true,result:{kind:'diagnostic',op:'cpu.start',...target,data}},'diagnostic')
  for(const data of [{},{outcome:'applied'},{outcome:'ok',id:randomUUID()}])assert.throws(()=>parse(data))
  for(const data of [{outcome:'applied',id:randomUUID()},{outcome:'unknown'},{outcome:'rejected'}])assert.equal(parse(data).kind,'diagnostic')
})

test("page operations require a fresh confirmed document in the same tab", () => {
  const next = { ...target, documentId: randomUUID() };
  for (const kind of ["back","forward","reload","stop"] as const) {
    const request = { type:"input", target, operation:{kind} } as const;
    assert.ok(isBrowserNavigationInput(request));
    assert.deepEqual(confirmedBrowserTarget(request,"applied",next),next);
    assert.equal(confirmedBrowserTarget(request,"unknown",next),undefined);
    assert.equal(confirmedBrowserTarget(request,"applied",target),undefined);
    assert.equal(confirmedBrowserTarget(request,"applied",{...next,tabId}),undefined);
    for (const extra of [{url:"https://example.test/"},{tabId},{ignoreCache:1},{force:true}]) {
      assert.equal(isBrowserToolInput({...request,operation:{kind,...extra}}),false);
    }
    assert.equal(isBrowserToolInput({...request,operation:{kind,ignoreCache:true}}),kind==="reload");
  }
});

test("the browser wire distinguishes navigation targets from element references", () => {
  const command: BrowserInputRequest = { type: "input", target, operation: { kind: "tab-select", tabId },
    actionId: randomUUID(), conversationId: randomUUID(), projectId: randomUUID() };
  assert.ok(isBrowserNavigationInput(command));
  assert.ok(isBrowserToolInput(command));
  assert.ok(command.operation.kind === "tab-select");
  assert.equal(command.operation.tabId, tabId);
  const scope = { projectId: command.projectId, conversationId: command.conversationId, enabled: true };
  assert.ok(!isBrowserCommand({ type: "control", ...scope }));
  assert.ok(isBrowserCommand({ type: "layout", projectId: scope.projectId, conversationId: scope.conversationId,
    bounds: { x: 0, y: 0, width: 320, height: 240 }, canControl: true }));
  assert.ok(!isBrowserCommand({ type: "input.decide", ...scope, actionId: command.actionId, approved: true }));
  assert.ok(!isBrowserCommand({ type: "navigation", ...scope }));
  assert.ok(!isBrowserCommand({ type: "share", ...scope }));
  assert.equal(BROWSER_NAVIGATION_CAPABILITY, "browser_navigation");
  assert.ok(!isBrowserToolInput({ type: "input", target, operation: { kind: "click" } }));
  assert.ok(!isBrowserToolInput({ type: "input", target: { ...target, snapshotId: randomUUID(), ref: "e1" }, operation: command.operation }));
  assert.ok(!isBrowserNavigationInput({ ...command, operation: { ...command.operation, url: "https://example.test/" } }));
});

test("navigation URLs reject credentials, ambiguous input and overlong canonical addresses", () => {
  assert.equal(browserNavigationUrl("https://example.test:443/a?email=a@b")?.href, "https://example.test/a?email=a@b");
  for (const url of ["https://alice:secret@example.test/", "https://@example.test/", "javascript:alert(1)",
    "file:///C:/test", "https:example.test/", "http:///example.test/", "//example.test/", " https://example.test/",
    "https://exa\nmple.test/", "https://example.test/\\foo", "https://example.test/" + "界".repeat(300)]) {
    assert.equal(browserNavigationUrl(url), null, JSON.stringify(url));
  }
});

test("a legacy navigation flag has no browser validation requirements", async () => {
  await assert.rejects(startPiSession({
    cwd: "\0", sessionDir: "\0",
    agent: {
      name: "Navigation fixture", description: "", avatar: "initials", avatarTone: "fern", model: "default",
      thinking: "invalid-level", instructions: "", piTools: [BROWSER_NAVIGATION_CAPABILITY], mcpTools: [],
    },
  }), { name: PiConfigurationError.name, message: "Указанный уровень thinking не поддерживается." });
});

test("browser activity keeps outcomes of mutators and hides response contents", () => {
  const activities: PiActivity[] = [];
  const tracker = new ChatActivity(activity => activities.push(activity));
  const cases = [
    ["browser_tabs", "rejected", false], ["browser_new_tab", "unknown", true],
    ["browser_navigate", "applied", false], ["browser_select_tab", "stale_ref", true], ["browser_close_tab", "rejected", true],
    ["browser_back","applied",false], ["browser_forward","stale_ref",true],
    ["browser_reload","unknown",true], ["browser_stop","rejected",true],
    ["browser_press", "applied", false], ["browser_scroll", "unknown", true],
    ["browser_click_at", "stale_ref", true], ["browser_drag", "unknown", true],
    ["browser_cpu_stop","unknown",true],["browser_heap_snapshot","unknown",true],["browser_console","applied",false],
  ] as const;
  for (const [toolName, outcome, isError] of cases) {
    const toolCallId = randomUUID();
    tracker.tool({ type: "tool_execution_start", toolCallId, toolName });
    tracker.tool({ type: "tool_execution_end", toolCallId, toolName, isError, result: {
      content: [{ type: "text", text: "private URL raw response" }], details: { outcome },
    } });
  }
  const results = activities.filter((_, index) => index % 2 === 1).map(event => {
    assert.ok(event.kind === "tool");
    const { occurredAt, durationMs, ...result } = event;
    assert.ok(Number.isSafeInteger(occurredAt));
    assert.ok(durationMs !== undefined && durationMs >= 0);
    return result;
  });
  assert.deepEqual(results, cases.map(([name, outcome, isError], index) => ({
    kind: "tool", id: `tool-${index + 1}`, name,
    status: outcome === "unknown" ? "unknown" : isError ? "failed" : "succeeded",
    ...(isError ? { failure: outcome === "unknown" ? "not_confirmed" : "failed" } : {}),
    outputSummary: { parts: 1, imageParts: 0, textParts: 1, textChars: 24, omitted: true },
    ...(name === "browser_tabs" ? {} : { browserOutcome: outcome }),
  })));
  assert.doesNotMatch(JSON.stringify(activities), /private URL raw response/);
});
