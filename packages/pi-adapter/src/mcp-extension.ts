import type { ExtensionAPI } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import { exchangeMcpTool, mcpToolAlias, readMcpExtensionEnv } from "./mcp-channel.js";

export default async function registerMcpTools(pi: ExtensionAPI): Promise<void> {
  const connection = readMcpExtensionEnv(process.env);
  if (!connection) throw new Error("Не настроен доступ Pi к MCP.");
  const { Type } = await import("typebox");
  for (const { id, description, inputSchema } of connection.tools) {
    const name = mcpToolAlias(id);
    const parameters = Type.Unsafe<Record<string, unknown>>({ ...inputSchema, properties: inputSchema.properties ?? {} });
    pi.registerTool({
      name, label: "MCP", description, parameters, defaultActive: false, executionMode: "sequential",
      async execute(toolCallId, params, signal) {
        const outcome = await exchangeMcpTool(connection, id, toolCallId, params, signal);
        if (outcome.kind === "returned") return {
          content: [{ type: "text", text: outcome.truncated ? `${outcome.text}\n[Вывод MCP сокращён.]` : outcome.text }],
          isError: outcome.isError,
          details: { outcome: outcome.isError ? "returned_error" : "returned" },
        };
        const text = outcome.kind === "unknown"
          ? "MCP не подтвердил исход вызова. Не повторяйте вызов автоматически."
          : "Вызов инструмента MCP отклонён.";
        return { content: [{ type: "text", text }], isError: true, details: { outcome: outcome.kind } };
      },
    });
  }
}
