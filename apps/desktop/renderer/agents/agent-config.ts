import { BROWSER_TOOL_CAPABILITY, type AgentSettings } from '../../../../packages/contracts'

export type AvatarKind = AgentSettings['avatar']
export type AvatarTone = AgentSettings['avatarTone']

export interface AgentDraft {
  readonly id: string
  readonly draft: AgentSettings
}

export function createDraftAgent({ browser = false }: { browser?: boolean } = {}): AgentDraft {
  return {
    id: crypto.randomUUID(),
    draft: {
      name: '',
      description: '',
      avatar: 'initials',
      avatarTone: 'fern',
      model: 'default',
      thinking: 'default',
      instructions: '',
      piTools: browser ? ['read', BROWSER_TOOL_CAPABILITY] : ['read'],
      mcpTools: [],
    },
  }
}

function sameSet(a: readonly string[] = [], b: readonly string[] = []): boolean {
  return a.length === b.length && a.every(value => b.includes(value))
}

export function equalSettings(left: AgentSettings, right: AgentSettings): boolean {
  return equalAgentFields(left, right) && sameSet(left.skillCandidateIds, right.skillCandidateIds) &&
    sameSet(left.skillSnapshotIds, right.skillSnapshotIds)
}

export function equalAgentFields(left: AgentSettings, right: AgentSettings): boolean {
  return left.name === right.name
    && left.description === right.description
    && left.avatar === right.avatar
    && left.avatarTone === right.avatarTone
    && left.appearance?.color === right.appearance?.color
    && left.appearance?.shape === right.appearance?.shape
    && left.appearance?.eyes === right.appearance?.eyes
    && left.appearance?.mouth === right.appearance?.mouth
    && left.model === right.model
    && left.thinking === right.thinking
    && left.maxSubagents === right.maxSubagents
    && left.instructions === right.instructions
    && sameSet(left.piTools, right.piTools)
    && sameSet(left.mcpTools, right.mcpTools)
}
export type { AgentRevision, AgentSettings } from '../../../../packages/contracts'

