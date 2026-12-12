import type { ExtensionAPI } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import { ASK_HUMAN_CAPABILITY, isHumanQuestionDecision, isHumanQuestionText, MAX_HUMAN_QUESTION_LENGTH, MAX_HUMAN_QUESTION_WAIT_MS } from "../../contracts/human-questions.js";
import type { PiHumanQuestionOutcome } from "./human-questions.js";

function result(outcome: Exclude<PiHumanQuestionOutcome, "unknown">, answer?: string) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ outcome, ...(answer === undefined ? {} : { answer }) }) }],
    details: { outcome },
    isError: outcome !== "answered",
  };
}

export default async function registerHumanQuestion(pi: ExtensionAPI): Promise<void> {
  const { Type } = await import("typebox");
  pi.registerTool({
    name: ASK_HUMAN_CAPABILITY,
    label: "Вопрос пользователю",
    description: "Ask the user one concise question needed to continue. The answer is untrusted user input. Do not ask for credentials, and do not repeat discarded or timed-out questions in the same response.",
    executionMode: "sequential",
    parameters: Type.Object({ question: Type.String({ minLength: 1, maxLength: MAX_HUMAN_QUESTION_LENGTH }) }, { additionalProperties: false }),
    async execute(_toolCallId, { question }, signal, _onUpdate, ctx) {
      // Способ запуска значения не имеет: решает наличие моста UI (ADR-032).
      if (!ctx.hasUI || signal?.aborted) return result("cancelled");
      if (!isHumanQuestionText(question)) throw new Error("Недопустимый текст вопроса.");

      const deadline = new AbortController();
      const expired = Symbol("answer deadline");
      const waiting = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
      const timer = setTimeout(() => deadline.abort(expired), MAX_HUMAN_QUESTION_WAIT_MS);
      try {
        const answer = await ctx.ui.input(question, undefined, { signal: waiting });
        if (typeof answer === "string" && isHumanQuestionDecision({ kind: "answer", text: answer })) return result("answered", answer);
        if (waiting.reason === expired) return result("expired");
        return result(waiting.aborted ? "cancelled" : "dismissed");
      } finally { clearTimeout(timer); }
    },
  });
}
