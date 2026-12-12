import type { ExtensionAPI } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import { exchangeSubagentTool, MAX_SUBAGENT_TASK_LENGTH, readSubagentExtensionEnv,
  SUBAGENT_TOOL_DESCRIPTION, SUBAGENT_TOOL_NAME } from "./subagent-channel.js";

export default async function registerSubagent(pi: ExtensionAPI): Promise<void> {
  const connection = readSubagentExtensionEnv(process.env);
  if (!connection) throw new Error("Доступ к субагенту не настроен.");
  const { Type } = await import("typebox");
  pi.registerTool({
    name: SUBAGENT_TOOL_NAME,
    label: "Subagent",
    description: SUBAGENT_TOOL_DESCRIPTION,
    parameters: Type.Object({ task: Type.String({ minLength: 1, maxLength: MAX_SUBAGENT_TASK_LENGTH }) },
      { additionalProperties: false }),
    defaultActive: false,
    executionMode: "sequential",
    async execute(toolCallId, args, signal) {
      const outcome = await exchangeSubagentTool(connection, toolCallId, args, signal);
      if (outcome.kind === "returned") return {
        content: [{ type: "text", text: outcome.truncated ? outcome.text + "\n[Ответ субагента сокращён.]" : outcome.text }],
        isError: outcome.isError,
        details: { outcome: outcome.isError ? "returned_error" : "returned" },
      };
      return {
        content: [{ type: "text", text: outcome.kind === "unknown"
          ? "Исход вызова субагента неизвестен. Не повторяйте вызов автоматически."
          : "Вызов субагента отклонён." }],
        isError: true,
        details: { outcome: outcome.kind },
      };
    },
  });
}
