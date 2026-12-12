import type { Conversation, Project, Turn } from '../../../packages/contracts'

type Target = { projectId: string; projectTitle: string; conversationId: string; title: string }

export type HistorySearchResult =
  | { kind: 'project'; projectId: string; title: string }
  | (Target & { kind: 'conversation' })
  | (Target & { kind: 'message' | 'reply'; turnId: string; snippet: string })

const MAX_PROJECTS = 4
const MAX_CHATS = 8
const MAX_RESULTS = 24

function excerpt(text: string, match: number): string {
  const start = Math.max(0, match - 28)
  const end = Math.min(text.length, match + 108)
  const content = text.slice(start, end).replace(/\s+/gu, ' ').trim()
  return `${start > 0 ? '…' : ''}${content}${end < text.length ? '…' : ''}`
}

export function searchHistory(
  projects: readonly Project[],
  conversations: readonly Conversation[],
  history: readonly Turn[],
  query: string,
): HistorySearchResult[] {
  const needle = query.trim().slice(0, 160)
  if (!needle) return []
  const pattern = new RegExp(needle.split(/\s+/u)
    .map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'), 'iu')
  const projectsById = new Map(projects.map(project => [project.id, project]))
  const results: HistorySearchResult[] = projects.filter(project => pattern.test(project.title)).slice(0, MAX_PROJECTS)
    .map(project => ({ kind: 'project', projectId: project.id, title: project.title }))

  const targets = new Map<string, Target>()
  let titleHits = 0
  for (const conversation of conversations) {
    const project = projectsById.get(conversation.projectId)
    if (!project) continue
    const target = { projectId: project.id, projectTitle: project.title, conversationId: conversation.id, title: conversation.title }
    targets.set(conversation.id, target)
    if (titleHits < MAX_CHATS && pattern.test(conversation.title)) {
      results.push({ ...target, kind: 'conversation' })
      titleHits++
    }
  }

  for (let index = history.length - 1; index >= 0 && results.length < MAX_RESULTS; index--) {
    const turn = history[index]
    const target = targets.get(turn.conversationId)
    if (!target) continue
    for (const [kind, text] of [['message', turn.message], ['reply', turn.text]] as const) {
      const match = text.search(pattern)
      if (match < 0) continue
      results.push({ ...target, kind, turnId: turn.id, snippet: excerpt(text, match) })
      if (results.length === MAX_RESULTS) break
    }
  }
  return results
}
