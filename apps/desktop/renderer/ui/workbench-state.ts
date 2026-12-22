import type { Conversation, PiToolActivity, Turn } from '../../../../packages/contracts'
import type { WorkflowRunSummary, WorkflowRunStatus } from '../../../../packages/contracts/workflow-run'
import type { StatusTone } from './status-badge'

export type ExecutionBadge = { key: 'active' | 'waiting' | 'stopped' | 'done' | 'error' | 'quiet'; tone: StatusTone }
export const READ_KEY = 'pipa.ui.attention.v1'
export type ReadMarks = Readonly<Record<string, string>>

export function chatExecution(chat: Conversation, turns: readonly Turn[], pending: boolean): ExecutionBadge['key'] {
  if (chat.runtimeBlocked || chat.queueRecovery || chat.configState === 'rejected' || chat.configState === 'recovery_failed') return 'stopped'
  if (pending) return 'waiting'
  if (turns.some(turn => turn.status === 'running' || turn.status === 'cancelling' ||
    (turn.status === 'queued' && (!turn.queue?.paused || turn.queue.next)))) return 'active'
  if (turns.some(turn => turn.status === 'queued' && turn.queue?.paused)) return 'stopped'
  const last = turns.at(-1)
  if (!last) return 'quiet'
  if (last.status === 'cancelled' || last.status === 'interrupted') return 'stopped'
  return last.status === 'failed' ? 'error' : 'done'
}

export function runExecution(status: WorkflowRunStatus): ExecutionBadge['key'] {
  switch (status) {
    case 'waiting_approval': return 'waiting'
    case 'queued': case 'running': case 'pausing': case 'cancelling': return 'active'
    case 'paused': case 'cancelled': case 'interrupted': return 'stopped'
    case 'failed': return 'error'
    case 'succeeded': case 'accepted_partial': return 'done'
    default: return 'quiet'
  }
}

const runPriority={waiting:0,active:1,error:2,stopped:3,done:4,quiet:5}
export function projectRuns(rows: readonly WorkflowRunSummary[], projectId: string): WorkflowRunSummary[] {
  return rows.filter(run => run.projectId===projectId).sort((a,b) =>
    runPriority[runExecution(a.status)]-runPriority[runExecution(b.status)] || b.updatedAt.localeCompare(a.updatedAt))
}

export function runAttention(run: WorkflowRunSummary): string {
  return `${run.updatedAt}|${run.controlVersion}|${run.status}`
}

function reviewable(turn: Turn) {
  return turn.status !== 'queued' && !turn.inputMode && !turn.operation && (turn.text.length > 0 || turn.error !== null ||
    turn.status !== 'running' && turn.status !== 'cancelling' || Boolean(turn.activity?.tools.length))
}
function chronological(turns: readonly Turn[]) {
  return turns.filter(reviewable).sort((a,b)=>(a.historySeq ?? 0)-(b.historySeq ?? 0))
}
function stamp(turn: Turn) {
  const tools=turn.activity?.tools??[]
  const terminal=tools.filter(tool=>tool.status!=='running').length
  return `${turn.id}|${turn.status}|${turn.text.length}|${tools.length}|${terminal}|${turn.error?.length??0}`
}
export function chatAttention(turns: readonly Turn[]): string | undefined {
  const last=chronological(turns).at(-1)
  return last && stamp(last)
}
export function firstUnread(turns: readonly Turn[], readMark: string | undefined): string | undefined {
  const items=chronological(turns)
  if (!items.length || readMark===stamp(items.at(-1)!)) return
  // On first use show the most recent item, rather than scrolling a legacy transcript to its first line.
  if (!readMark) return items.at(-1)?.id
  const anchor=items.findIndex(turn=>turn.id===readMark.split('|',1)[0])
  if (anchor<0) return items.at(-1)?.id
  return stamp(items[anchor])!==readMark?items[anchor].id:items[anchor+1]?.id
}

export function readMarks(raw: string | null): ReadMarks {
  if(!raw||raw.length>200_000)return{}
  try {
    const result: unknown = JSON.parse(raw)
    if (!result || typeof result!=='object' || Array.isArray(result)) return {}
    return Object.fromEntries(Object.entries(result).filter(([id,val])=>(/^(chat|run):[a-z0-9_-]{1,128}$/i).test(id)&&
      typeof val==='string'&&val.length<=300&&/^[a-z0-9_.:|+\-]+$/i.test(val)).slice(-1200))
  } catch { return {} }
}
export function markViewed(previous: ReadMarks, key: string, value: string | undefined): ReadMarks {
  if (!value || previous[key]===value) return previous
  const { [key]: _previous, ...rest } = previous
  return Object.fromEntries([...Object.entries(rest),[key,value]].slice(-1200))
}

export type ToolGroup = 'read' | 'change' | 'command' | 'browser' | 'question' | 'delegation' | 'external' | 'other'
export function classifyTool(tool: PiToolActivity): ToolGroup {
  if (['read','grep','find','ls'].includes(tool.name)) return 'read'
  if (['edit','write'].includes(tool.name)) return 'change'
  if (['powershell','bash'].includes(tool.name)) return 'command'
  if (tool.name.startsWith('browser_')) return 'browser'
  if (tool.name==='ask_human') return 'question'
  if (tool.name==='subagent') return 'delegation'
  return tool.name.startsWith('mcp_')?'external':'other'
}

export function nearEnd(height: number, position: number, viewport: number): boolean {
  return height-position-viewport<72
}
