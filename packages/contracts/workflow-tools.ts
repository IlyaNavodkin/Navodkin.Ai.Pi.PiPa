import { ASK_HUMAN_CAPABILITY } from './human-questions';
import { AGENT_PI_TOOLS, AGENT_PROJECT_TOOLS, BROWSER_INPUT_CAPABILITY, BROWSER_NAVIGATION_CAPABILITY, BROWSER_TOOL_CAPABILITY,
  type AgentSettings } from './index';
import { SUBAGENT_CAPABILITY } from './subagent';

const supportedTools: ReadonlySet<string> = new Set([...AGENT_PI_TOOLS, ...AGENT_PROJECT_TOOLS, ASK_HUMAN_CAPABILITY]);

export function workflowProjectTools(settings: Pick<AgentSettings, 'piTools'>) {
  return AGENT_PROJECT_TOOLS.filter(tool => settings.piTools.includes(tool));
}
const interactiveTools: ReadonlySet<string> = new Set([
  BROWSER_TOOL_CAPABILITY, BROWSER_INPUT_CAPABILITY, BROWSER_NAVIGATION_CAPABILITY, SUBAGENT_CAPABILITY, "bash", "workflow_design", "agent_design",
]);

export function workflowPiTools(settings: Pick<AgentSettings, 'piTools'>, browser = false): AgentSettings['piTools'] {
  return settings.piTools.filter(tool => !interactiveTools.has(tool) ||
    (browser && (tool === BROWSER_TOOL_CAPABILITY || tool === BROWSER_INPUT_CAPABILITY)));
}

export function incompatibleWorkflowTools(settings: Pick<AgentSettings, 'piTools'>): string[] {
  return workflowPiTools(settings).filter(tool => !supportedTools.has(tool));
}

/** Chat proposals only use permissions that can be reviewed and granted in the chat dialog. */
export function proposalRestriction(settings:AgentSettings, windows:boolean) {
  if(settings.mcpTools.length) return 'MCP';
  if(settings.skillSnapshotIds?.length) return 'skills';
  if(!windows && settings.piTools.includes('powershell')) return 'PowerShell';
  return incompatibleWorkflowTools(settings)[0];
}
