import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import type { AgentSettings, PiActivity } from "../../packages/contracts/index.js";
import { ASK_HUMAN_CAPABILITY, MAX_HUMAN_ANSWER_LENGTH, MAX_HUMAN_QUESTION_WAIT_MS } from "../../packages/contracts/human-questions.js";
import { PiConfigurationError, startPiSession, type PiHumanQuestion } from "../../packages/pi-adapter/src/index.js";

type FixtureCall = {
  context: { role: string; text: string }[];
  toolCall(id: string, name: string, args: Record<string, unknown>): void;
  reply(text: string): void;
};
type Fixture = {
  environment: NodeJS.ProcessEnv;
  count: number;
  waitFor(number: number): Promise<FixtureCall>;
  close(): Promise<void>;
};
const { createPiFixture } = require(resolve(__dirname, "../../../spikes/pi/r04.cjs")) as {
  createPiFixture(root: string): Promise<Fixture>;
};

const agent: AgentSettings = {
  name: "Fixture", description: "", avatar: "initials", avatarTone: "fern", model: "default",
  thinking: "default", instructions: "", piTools: [ASK_HUMAN_CAPABILITY], mcpTools: [],
};
const QUESTION = "Какой раздел проверить?";

function promptAnswer(call: FixtureCall): unknown {
  const tool = call.context.findLast(message => message.role === "tool");
  assert.ok(tool);
  return JSON.parse(tool.text);
}

test("Pi 1.9.0 delivers a trusted question answer, dismissal and turn abort over the SDK UI bridge", { timeout: 25_000 }, async () => {
  const parent = resolve(tmpdir());
  const root = await mkdtemp(join(parent, "pi-pa-human-questions-"));
  let fixture: Fixture | undefined;
  let session: Awaited<ReturnType<typeof startPiSession>> | undefined;
  try {
    fixture = await createPiFixture(root);
    let received = Promise.withResolvers<PiHumanQuestion>();
    const environment = process.env;
    try {
      process.env = { ...fixture.environment };
      session = await startPiSession({ cwd: root, sessionDir: join(root, "session"), agent,
        onHumanQuestion: pending => received.resolve(pending) });
    } finally { process.env = environment; }
    const activities: PiActivity[] = [];
    const first = session.prompt("First user", () => {}, activity => activities.push(activity));
    void first.catch(() => {});
    (await fixture.waitFor(1)).toolCall("call_human_first", ASK_HUMAN_CAPABILITY, { question: QUESTION });
    const firstQuestion = await received.promise;
    assert.equal(firstQuestion.toolCallId, "call_human_first");
    assert.equal(firstQuestion.question, QUESTION);
    assert.equal(firstQuestion.timeoutMs, MAX_HUMAN_QUESTION_WAIT_MS);
    assert.equal(firstQuestion.respond({ kind: "answer", text: "x".repeat(MAX_HUMAN_ANSWER_LENGTH + 1) }), false);
    assert.equal(firstQuestion.respond({ kind: "answer", text: "Первая глава\nбез приложений" }), true);
    assert.equal(firstQuestion.respond({ kind: "answer", text: "Дубликат" }), false);
    assert.equal(await firstQuestion.completion, "answered");
    const second = await fixture.waitFor(2);
    assert.deepEqual(promptAnswer(second), { outcome: "answered", answer: "Первая глава\nбез приложений" });
    second.reply("Ответ получен.");
    assert.deepEqual(await first, { status: "succeeded" });
    assert.ok(activities.some(activity => activity.kind === "tool" && activity.name === ASK_HUMAN_CAPABILITY && activity.status === "succeeded"));

    received = Promise.withResolvers<PiHumanQuestion>();
    const dismissing = session.prompt("Second user", () => {}, activity => activities.push(activity));
    void dismissing.catch(() => {});
    (await fixture.waitFor(3)).toolCall("call_human_dismiss", ASK_HUMAN_CAPABILITY, { question: QUESTION });
    const secondQuestion = await received.promise;
    assert.equal(secondQuestion.respond({ kind: "dismiss" }), true);
    assert.equal(await secondQuestion.completion, "dismissed");
    const afterDismiss = await fixture.waitFor(4);
    assert.deepEqual(promptAnswer(afterDismiss), { outcome: "dismissed" });
    afterDismiss.reply("Вопрос закрыт.");
    assert.deepEqual(await dismissing, { status: "succeeded" });
    assert.ok(activities.some(activity => activity.kind === "tool" && activity.name === ASK_HUMAN_CAPABILITY && activity.status === "failed"));
    assert.doesNotMatch(JSON.stringify(activities), /Какой раздел проверить|Первая глава|Дубликат/);

    received = Promise.withResolvers<PiHumanQuestion>();
    const cancelling = session.prompt("Third user", () => {});
    void cancelling.catch(() => {});
    (await fixture.waitFor(5)).toolCall("call_human_abort", ASK_HUMAN_CAPABILITY, { question: QUESTION });
    const last = await received.promise;
    await session.abort();
    assert.equal(last.respond({ kind: "answer", text: "Поздний ответ" }), false);
    assert.equal(await last.completion, "cancelled");
    assert.deepEqual(await cancelling, { status: "cancelled" });
    assert.equal(fixture.count, 5);
  } finally {
    try { await session?.close(); }
    finally {
      await fixture?.close();
      if (dirname(root) === parent && basename(root).startsWith("pi-pa-human-questions-")) await rm(root, { force: true, recursive: true });
    }
  }
});

test("a published question capability requires an authorized callback before Pi starts", async () => {
  await assert.rejects(startPiSession({ cwd: "\0", sessionDir: "\0", agent }), PiConfigurationError);
});

