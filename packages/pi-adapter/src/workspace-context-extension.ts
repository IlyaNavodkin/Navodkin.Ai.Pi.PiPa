import type { ExtensionAPI } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import { buildPiPaContext, readWorkspaceContext, WORKSPACE_CONTEXT_ENV } from "./workspace-context.js";

export default function registerWorkspaceContext(pi: ExtensionAPI): void {
  pi.on("before_agent_start", event => {
    const context = readWorkspaceContext(process.env[WORKSPACE_CONTEXT_ENV]);
    if (!context) return;
    // Confirm against Pi's active list rather than presenting the revision's ceiling as a grant.
    const active = new Set(event.systemPromptOptions.selectedTools ?? pi.getActiveTools());
    event.systemPromptOptions.sections.pi_pa =
      buildPiPaContext({ ...context, tools: context.tools.filter(tool => active.has(tool)) });
  });
}
