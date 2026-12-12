import type { ConversationModeChange, Turn } from '../../../packages/contracts'

export type HistoryEntry = { turn: Turn } | { change: ConversationModeChange }

/** Merge presentation order without rewriting message text or grouping by latest chat mode. */
export function chatTimeline(turns: readonly Turn[], changes: readonly ConversationModeChange[] = []): HistoryEntry[] {
  const entries = [
    ...turns.map(turn => ({
      order: turn.status === 'queued' && !turn.inputMode ? Number.POSITIVE_INFINITY : turn.historySeq ?? 0,
      item: { turn },
    })),
    ...changes.map(change => ({ order: change.seq, item: { change } })),
  ]
  // ES2022 sort is stable: legacy rows and pending queue items keep their original order.
  return entries.sort((a, b) => a.order - b.order).map(entry => entry.item)
}
