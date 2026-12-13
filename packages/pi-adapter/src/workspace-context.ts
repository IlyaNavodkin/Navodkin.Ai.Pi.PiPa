import { AGENT_PI_TOOLS, AGENT_PROJECT_TOOLS, ASK_HUMAN_CAPABILITY, SUBAGENT_CAPABILITY, type ConversationMode } from "../../contracts/index.js";
import { browserInputToolNames, browserNavigationToolNames, browserTabToolName, browserToolNames, browserFilesListName, browserFileToolNames } from "./browser-channel.js";

import { errors,isErrorCode,type ErrorCode } from '../../contracts/insights.js';
const summary=(values:unknown)=>Array.isArray(values)?[...new Set(values.filter(isErrorCode))].slice(0,4):[];
export const WORKSPACE_CONTEXT_ENV = "PIPA_WORKSPACE_CONTEXT";
const SECTION_BUDGET = 1024;
const ENCLOSURE_BYTES = Buffer.byteLength("<pi_pa>\n\n</pi_pa>", "utf8");
const READ = AGENT_PI_TOOLS;
const BROWSER_VIEW = [...Object.values(browserToolNames), browserTabToolName, browserFilesListName];
const BROWSER_CONTROL = [...Object.values(browserNavigationToolNames), ...Object.values(browserInputToolNames), ...Object.values(browserFileToolNames)];
const KNOWN_TOOLS = new Set<string>([...READ, ...AGENT_PROJECT_TOOLS, ASK_HUMAN_CAPABILITY, SUBAGENT_CAPABILITY, ...BROWSER_VIEW, ...BROWSER_CONTROL, "workflow_catalog", "workflow_propose", "agent_propose"]);
const MCP_ALIAS = /^mcp_[0-9a-f]{32}$/;
export interface WorkspaceContext {
  mode: ConversationMode;
  scope: "chat" | "workflow" | "subagent";
  /** Model-facing aliases from the adapter. Never accept descriptions, environment, paths or connection details here. */
  tools: readonly string[];
  diagnostics?:readonly ErrorCode[];
}

function trustedTools(tools: readonly string[]): string[] {
  return [...new Set(tools.filter(name => typeof name === "string" && (KNOWN_TOOLS.has(name) || MCP_ALIAS.test(name))))].sort();
}

/** Serialize only the short identifiers needed by the extension. */
export function encodeWorkspaceContext({ mode, scope, tools,diagnostics }: WorkspaceContext): string {
  const codes=scope!=='subagent'&&tools.includes('read')?summary(diagnostics):[];
  return JSON.stringify({ mode, scope, tools: trustedTools(tools),...(codes.length?{diagnostics:codes}:{}) });
}

export function readWorkspaceContext(raw: string | undefined): WorkspaceContext | undefined {
  if (!raw || Buffer.byteLength(raw, "utf8") > 4096) return;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return; }
  if (!value || typeof value !== "object" ||
      !("mode" in value) || (value.mode !== "work" && value.mode !== "ask") ||
      !("scope" in value) || (value.scope !== "chat" && value.scope !== "workflow" && value.scope !== "subagent") ||
      !("tools" in value) || !Array.isArray(value.tools) || !value.tools.every(tool => typeof tool === "string")) return;
  const codes=value.scope!=='subagent'&&value.tools.includes('read')&&'diagnostics' in value?summary(value.diagnostics):[];
  return { mode: value.mode, scope: value.scope, tools: trustedTools(value.tools),...(codes.length?{diagnostics:codes}:{}) };
}

const PURPOSE: Record<WorkspaceContext["scope"], string> = {
  chat: "project chat",
  workflow: "managed workflow step",
  subagent: "managed subagent task",
};

/** Pi adds the tags itself. Stable order and reserved delimiter bytes include Pi's enclosing markup in the cap. */
export function buildPiPaContext({ mode, scope, tools,diagnostics }: WorkspaceContext): string {
  const grant = new Set(trustedTools(tools));
  const descriptions: string[] = [];
  const files = READ.filter(tool => grant.has(tool));
  const changes = (["edit", "write"] as const).filter(tool => grant.has(tool));
  if (files.length) descriptions.push(`project file inspection (${files.join(", ")})`);
  if (changes.length) descriptions.push(`project file changes (${changes.join(", ")})`);
  if (grant.has("powershell")) descriptions.push("project PowerShell");
  if (BROWSER_VIEW.some(tool => grant.has(tool))) descriptions.push("shared browser observation");
  if (BROWSER_CONTROL.some(tool => grant.has(tool))) descriptions.push("shared browser controls");
  if (grant.has(ASK_HUMAN_CAPABILITY)) descriptions.push("operator questions");
  if (grant.has(SUBAGENT_CAPABILITY)) descriptions.push("delegated tasks");
  const mcp = [...grant].filter(tool => MCP_ALIAS.test(tool)).sort();
  const heading = `You are in pi-pa, a local desktop workspace for projects and chats. Scope: ${PURPOSE[scope]}.`;
  const policy = mode === "ask"
    ? "Mode: Ask. Inspect and explain; do not change files, run commands, or invoke write tools."
    : "Mode: Work. Use only the capabilities enabled for this scope.";
  const codes=scope!=='subagent'&&grant.has('read')?summary(diagnostics):[];
  const design = mode === "work" && scope === "chat" && grant.has("workflow_catalog");
  const designs = ["workflow_propose","agent_propose"].filter(name=>grant.has(name));
  const rules = (design && designs.length ? "For agents/workflows inspect workflow_catalog then "+designs.join(" or ")+". Only users publish/run. " : "") + "Report unknown action outcomes; do not retry them without inspecting or asking the operator."+
    (scope === "workflow"
      ? " Report missing file permissions if needed. Never bypass them. Reply text is not a saved artifact."
      : "")+
    (BROWSER_VIEW.some(tool => grant.has(tool))
      ? " The user can browse alongside you. A changed userRevision signals manual input or navigation. If the page differs, check browser_tabs and inspect it again before acting."
      : "")+
    (scope==='subagent'?'':" Operator: Logs shows diagnostics. Never read profile files."+
    (codes.length?" Recent project diagnostics (24h, refreshed per prompt): "+codes.join(", ")+".":""));
  const body = (n: number) => {
    const features = [...descriptions, ...(mcp.length ? [`MCP: ${mcp.slice(0, n).join(", ")}${n < mcp.length ? `${n ? ", " : ""}+${mcp.length - n} more` : ""}`] : [])];
    return `${heading}\n${policy}\nAvailable: ${features.length ? features.join("; ") : "no application tools"}.\n${rules}`;
  };
  let n = mcp.length;
  while (n > 0 && Buffer.byteLength(body(n), "utf8") + ENCLOSURE_BYTES > SECTION_BUDGET) n--;
  let section=body(n);
  for(const code of codes){
    const detail=" "+code+": "+errors[code][1]+".";
    if(Buffer.byteLength(section+detail,"utf8")+ENCLOSURE_BYTES<=SECTION_BUDGET)section+=detail;
  }
  return section;
}
