import { isSubagentTaskArgs, MAX_SUBAGENT_TASK_LENGTH, SUBAGENT_CAPABILITY } from "../../contracts/subagent.js";
import { exchangeMcpTool, mcpExtensionEnv, type McpBrokerOutcome, type McpConnectionOptions } from "./mcp-channel.js";

export { isSubagentTaskArgs, MAX_SUBAGENT_TASK_LENGTH };
export const SUBAGENT_TOOL_ID = "f7d125b4-9c2a-41f0-81fe-d62de0046925";
export const SUBAGENT_TOOL_NAME = SUBAGENT_CAPABILITY;
export const SUBAGENT_TOOL_DESCRIPTION = "Delegate one task to an isolated Pi subagent with no tools. Supply the task and any text it needs.";
export const subagentEnvironment = { endpoint: "PIPA_SUBAGENT_ENDPOINT", token: "PIPA_SUBAGENT_TOKEN" } as const;

export interface SubagentConnectionOptions {
  endpoint: string;
  token: string;
}

function pipeConnection({ endpoint, token }: SubagentConnectionOptions): McpConnectionOptions {
  return {
    endpoint, token,
    tools: [{ id: SUBAGENT_TOOL_ID, description: SUBAGENT_TOOL_DESCRIPTION, inputSchema: { type: "object" } }],
  };
}

export function subagentExtensionEnv(connection: SubagentConnectionOptions): Record<typeof subagentEnvironment[keyof typeof subagentEnvironment], string> {
  try { mcpExtensionEnv(pipeConnection(connection)); }
  catch { throw new Error("Некорректная конфигурация субагента."); }
  return { [subagentEnvironment.endpoint]: connection.endpoint, [subagentEnvironment.token]: connection.token };
}

export function readSubagentExtensionEnv(env: NodeJS.ProcessEnv): SubagentConnectionOptions | undefined {
  const endpoint = env[subagentEnvironment.endpoint], token = env[subagentEnvironment.token];
  if (!endpoint || !token) return;
  const connection = { endpoint, token };
  try { subagentExtensionEnv(connection); }
  catch { return; }
  return connection;
}

export async function exchangeSubagentTool(connection: SubagentConnectionOptions, toolCallId: string,
  args: unknown, signal?: AbortSignal): Promise<McpBrokerOutcome> {
  if (!isSubagentTaskArgs(args)) return { kind: "rejected", reason: "invalid_request" };
  return exchangeMcpTool(pipeConnection(connection), SUBAGENT_TOOL_ID, toolCallId, { task: args.task }, signal);
}
