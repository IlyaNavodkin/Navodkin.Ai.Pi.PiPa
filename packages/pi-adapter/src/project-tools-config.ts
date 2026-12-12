import { AGENT_PROJECT_TOOLS } from "../../contracts/index.js";
import { browserEnvironment } from "./browser-channel.js";
import { mcpEnvironment } from "./mcp-channel.js";
import { subagentEnvironment } from "./subagent-channel.js";
import { WORKSPACE_CONTEXT_ENV } from "./workspace-context.js";

export const projectToolsEnv = "PI_PA_PROJECT_TOOLS";
export const projectToolsReadyCommand = "pi-pa-project-tools-ready";
export const privateToolEnvironment: ReadonlySet<string> = new Set([
  ...Object.values(browserEnvironment), ...Object.values(mcpEnvironment), ...Object.values(subagentEnvironment), projectToolsEnv, WORKSPACE_CONTEXT_ENV,
]);

export function selectedProjectTools(capabilities: readonly string[]) {
  return AGENT_PROJECT_TOOLS.filter(tool => capabilities.includes(tool));
}
