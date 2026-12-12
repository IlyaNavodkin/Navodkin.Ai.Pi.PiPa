import { BROWSER_TOOL_CAPABILITY, type AgentRevision, type AgentSettings } from '../../../../packages/contracts'

export type AvatarKind = AgentSettings['avatar']
export type AvatarTone = AgentSettings['avatarTone']

export interface MockAgent {
  readonly id: string
  readonly name: string
  readonly draft: AgentSettings
  readonly revisions: readonly AgentRevision[]
}

export function createDraftAgent({ browser = false }: { browser?: boolean } = {}): MockAgent {
  return {
    id: crypto.randomUUID(),
    name: '',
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
    revisions: [],
  }
}

export function makeRevision(id: string, number: number, draft: AgentSettings): AgentRevision {
  const settings = Object.freeze({
    ...draft,
    piTools: Object.freeze([...draft.piTools]),
    mcpTools: Object.freeze([...draft.mcpTools]),
    ...(draft.skillCandidateIds && { skillCandidateIds: Object.freeze([...draft.skillCandidateIds]) }),
    ...(draft.skillSnapshotIds && { skillSnapshotIds: Object.freeze([...draft.skillSnapshotIds]) }),
  })
  return Object.freeze({ id, name: settings.name, number, settings })
}

export function createExampleAgents(): MockAgent[] {
  const draft: AgentSettings = {
    name: 'Ревизор',
    description: 'Проверяет изменения и формулирует замечания с указанием файлов.',
    avatar: 'grid',
    avatarTone: 'dusk',
    model: 'default',
    thinking: 'medium',
    instructions: 'Проверь изменения. Укажи файл, риск и способ проверить каждое замечание.',
    piTools: ['read', 'grep', 'find'],
    mcpTools: [],
  }
  return [{ id: 'demo-reviewer', name: draft.name, draft, revisions: [makeRevision('demo-reviewer-1', 1, draft)] }]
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
    && left.model === right.model
    && left.thinking === right.thinking
    && left.instructions === right.instructions
    && sameSet(left.piTools, right.piTools)
    && sameSet(left.mcpTools, right.mcpTools)
}
export type { AgentRevision, AgentSettings } from '../../../../packages/contracts'

