import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import type { TSchema } from "typebox" with { "resolution-mode": "import" };
import { createProjectWriteTools, ProjectFileMutationUnknownError } from "./project-files-tools.js";
import { createProjectShell } from "./project-shell.js";
import { privateToolEnvironment, projectToolsEnv, projectToolsReadyCommand, selectedProjectTools } from "./project-tools-config.js";

function registerFileMutation<T extends TSchema, D, S>(pi: ExtensionAPI, tool: ToolDefinition<T, D, S>) {
  const { renderResult: _renderResult, ...definition } = tool;
  pi.registerTool<T, D | { outcome: "unknown" }, S>({
    ...definition,
    defaultActive: false,
    executionMode: "sequential",
    async execute(id, args, signal, update, context) {
      try {
        return await tool.execute(id, args, signal, update, context);
      } catch (error) {
        if (!(error instanceof ProjectFileMutationUnknownError)) throw error;
        return { isError: true, details: { outcome: "unknown" }, content: [{ type: "text", text: error.message }] };
      }
    },
  });
}

export default async function registerProjectTools(pi: ExtensionAPI): Promise<void> {
  const tools = selectedProjectTools(process.env[projectToolsEnv]?.split(",") ?? []);
  const registeredNames = new Set<string>(tools);
  const cwd = process.cwd();
  if (tools.includes("edit") || tools.includes("write")) {
    const definitions = await createProjectWriteTools(cwd);
    if (tools.includes("edit")) registerFileMutation(pi, definitions.edit);
    if (tools.includes("write")) registerFileMutation(pi, definitions.write);
  }
  const shell = tools.find(tool => tool === "powershell" || tool === "bash");
  if (shell) {
    const privateEnvironment = new Set([...privateToolEnvironment, "ELECTRON_RUN_AS_NODE"]);
    const command = await createProjectShell(cwd, shell, privateEnvironment);
    pi.registerTool({ ...command, defaultActive: false, executionMode: "sequential" });
  }
  if (tools.length) {
    let unknownEffect = false;
    pi.on("before_agent_start", () => { unknownEffect = false; });
    pi.on("tool_result", event => {
      const { details } = event;
      if (registeredNames.has(event.toolName) && details && typeof details === "object" &&
          "outcome" in details && details.outcome === "unknown") unknownEffect = true;
    });
    pi.on("tool_call", event => {
      if (unknownEffect && registeredNames.has(event.toolName)) {
        return { block: true, reason: "A previous project mutation has an unknown outcome. Inspect its effects and report them before making more changes." };
      }
    });
    // RPC verifies registration before accepting any prompt, even if Pi falls back to stock tools.
    pi.registerCommand(projectToolsReadyCommand, { handler: async () => {} });
  }
}
