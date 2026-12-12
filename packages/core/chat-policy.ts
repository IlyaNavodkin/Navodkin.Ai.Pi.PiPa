import { AGENT_PI_TOOLS,AGENT_PROJECT_TOOLS,ASK_HUMAN_CAPABILITY,BROWSER_TOOL_CAPABILITY,BROWSER_INPUT_CAPABILITY,BROWSER_NAVIGATION_CAPABILITY, type AgentSettings, type ConversationMode } from '../contracts';
import { SUBAGENT_CAPABILITY } from '../contracts/subagent';
import { MAX_AGENT_MCP_TOOLS,type McpToolGrant } from '../contracts/mcp';
import { isAskTool } from '../contracts/chat-policy.js';

/** Compute the tool grant before Core issues any broker lease or opens Pi. Never broaden a saved revision. */
export function agentForMode(agent: AgentSettings | undefined, mode: ConversationMode): AgentSettings | undefined {
  if (mode === 'work') return agent;
  const base: AgentSettings = agent ?? {
    name: 'Pi', description: '', model: 'default', thinking: 'default', avatar: 'initials', avatarTone: 'fern',
    instructions: '', piTools: AGENT_PI_TOOLS, mcpTools: [],
  };
  // Frozen skill documents and original instructions carry context only; they grant no executable tool.
  return { ...base,
    piTools: [...new Set(base.piTools.filter(isAskTool))], mcpTools: [] };
}

/** Generic Work uses only built-in product capabilities and already-enabled, explicit grants. */
export function genericWorkspaceAgent(grants:readonly McpToolGrant[],browser:boolean):AgentSettings{
  return {name:'Pi',description:'',model:'default',thinking:'default',avatar:'initials',avatarTone:'fern',instructions:'',
    piTools:[...AGENT_PI_TOOLS,...AGENT_PROJECT_TOOLS,ASK_HUMAN_CAPABILITY,SUBAGENT_CAPABILITY,
      ...(browser?[BROWSER_TOOL_CAPABILITY,BROWSER_INPUT_CAPABILITY,BROWSER_NAVIGATION_CAPABILITY]:[])],
    mcpTools:grants.filter(grant=>grant.status==='enabled').slice(0,MAX_AGENT_MCP_TOOLS).map(grant=>grant.id)};
}
