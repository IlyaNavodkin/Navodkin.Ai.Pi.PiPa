import { ASK_HUMAN_CAPABILITY } from './human-questions.js';

// Intentionally independent of future additions to the Pi or integration catalogs.
export const ASK_PROJECT_TOOLS = ['read', 'grep', 'find', 'ls'] as const;
export type AskProjectTool = typeof ASK_PROJECT_TOOLS[number];
const askToolNames: ReadonlySet<string> = new Set([...ASK_PROJECT_TOOLS, ASK_HUMAN_CAPABILITY]);

export function isAskTool(name: string): boolean {
  return askToolNames.has(name);
}
