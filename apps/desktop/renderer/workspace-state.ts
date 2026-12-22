import type { Conversation, ConversationConfigState, ConversationModeChange, DesktopEvent, Project, Snapshot } from '../../../packages/contracts'

export interface WorkspaceState {
  snapshot: Snapshot
  seqByTurn: Map<string, number>
}

export const initialWorkspace: WorkspaceState = {
  snapshot: { projects: [], conversations: [], turns: [], watermark: 0 },
  seqByTurn: new Map(),
}

type Action =
  | { type: 'snapshot'; snapshot: Snapshot; refreshSettings?:boolean }
  | { type: 'event'; event: DesktopEvent }
  | { type: 'deleted'; id: string }
  | { type: 'project'; project: Project }
  | { type: 'conversation'; conversation: Conversation }

function upsert<T extends { id: string }>(items: T[], next: T): T[] {
  const index = items.findIndex((item) => item.id === next.id)
  return index === -1
    ? [...items, next]
    : items.map((item, position) => position === index ? next : item)
}

function retainMissing<T extends { id: string }>(incoming: T[], previous: T[]): T[] {
  const incomingIds = new Set(incoming.map(item => item.id))
  const missing = previous.filter(item => !incomingIds.has(item.id))
  return missing.length ? [...incoming, ...missing] : incoming
}

const configStateRank: Record<ConversationConfigState, number> = { applying: 1, recovering: 2, rejected: 3, recovery_failed: 3 }

function latestRecovery(previous: Conversation | undefined, incoming: Conversation, refreshSettings = false): Conversation {
  if (!previous) return incoming
  const previousVersion = previous.queueRecoveryVersion ?? 0
  const incomingVersion = incoming.queueRecoveryVersion ?? 0
  if (previousVersion > incomingVersion) {
    const {queueRecovery: _recovery, queueRecoveryVersion: _version, runtimeBlocked: _blocked, ...rest} = incoming
    return {
      ...rest,
      queueRecoveryVersion: previous.queueRecoveryVersion,
      ...(previous.queueRecovery ? {queueRecovery: previous.queueRecovery} : {}),
      ...(previous.runtimeBlocked !== undefined ? {runtimeBlocked: previous.runtimeBlocked} : {}),
    }
  }
  if (previousVersion === incomingVersion) {
    const recovery = incoming.queueRecovery ?? previous.queueRecovery
    const blocked = incoming.runtimeBlocked || previous.runtimeBlocked && (!refreshSettings || Boolean(recovery))
    if (recovery !== incoming.queueRecovery || blocked && !incoming.runtimeBlocked) {
      return {
        ...incoming,
        ...(recovery ? {queueRecovery: recovery} : {}),
        ...(blocked ? {runtimeBlocked: true} : {}),
      }
    }
  }
  return incoming
}

function latestConversation(previous: Conversation | undefined, incoming: Conversation): Conversation {
  if (previous === undefined) return incoming
  let latest = incoming
  // Mode and model settings have independent versions. A delayed response may be stale in one only.
  if ((previous.titleVersion ?? 0) > (incoming.titleVersion ?? 0)) {
    latest = { ...latest, title: previous.title, titleVersion: previous.titleVersion }
  }
  const previousVersion = previous.config?.version ?? 0
  const incomingVersion = incoming.config?.version ?? 0
  if (previousVersion > incomingVersion) {
    latest = { ...latest, config: previous.config }
  }
  const applied = previousVersion > incomingVersion || previousVersion === incomingVersion &&
    (previous.appliedConfig?.version ?? 0) > (incoming.appliedConfig?.version ?? 0)
    ? previous.appliedConfig : incoming.appliedConfig
  if (latest.appliedConfig !== applied) {
    const { appliedConfig: _stale, ...rest } = latest
    latest = applied ? { ...rest, appliedConfig: applied } : rest
  }
  let state = incoming.configState
  if (previousVersion > incomingVersion) state = previous.configState
  else if (previousVersion === incomingVersion) {
    if (applied?.version === incomingVersion) state = undefined
    else if (previous.configState && (!state || configStateRank[previous.configState] > configStateRank[state])) state = previous.configState
  }
  if (latest.configState !== state) {
    const { configState: _stalePhase, ...rest } = latest
    latest = state ? { ...rest, configState: state } : rest
  }
  if ((previous.modeVersion ?? 0) > (incoming.modeVersion ?? 0) || incoming.mode === undefined && previous.mode !== undefined) {
    latest = { ...latest, mode: previous.mode, modeVersion: previous.modeVersion }
  }
  if((previous.agentBindingVersion??0)>(incoming.agentBindingVersion??0))latest={...latest,agentBindingVersion:previous.agentBindingVersion,agentRevisionId:previous.agentRevisionId}
  return latestRecovery(previous, latest)
}

function upsertConversation(items: Conversation[], incoming: Conversation): Conversation[] {
  const previous = items.find(conversation => conversation.id === incoming.id)
  const next = latestConversation(previous, incoming)
  return previous === next ? items : upsert(items, next)
}

function mergeModeChanges(primary: readonly ConversationModeChange[], secondary: readonly ConversationModeChange[]) {
  const changes = new Map<number, ConversationModeChange>()
  for (const change of secondary) changes.set(change.seq, change)
  for (const change of primary) changes.set(change.seq, change)
  return [...changes.values()].sort((a, b) => a.seq - b.seq)
}

export function updateWorkspace(state: WorkspaceState, action: Action): WorkspaceState {
  const { snapshot, seqByTurn } = state
  switch (action.type) {
    case 'deleted': {
      const removed = new Set(snapshot.turns.filter(t=>t.conversationId===action.id).map(t=>t.id))
      return {snapshot:{...snapshot,
        conversations:snapshot.conversations.filter(c=>c.id!==action.id),
        turns:snapshot.turns.filter(t=>!removed.has(t.id)),
        modeChanges:snapshot.modeChanges?.filter(c=>c.conversationId!==action.id)
      },seqByTurn:new Map([...seqByTurn].filter(([id])=>!removed.has(id)))}
    }
    case 'snapshot': {
      const current = action.snapshot
      if (current.watermark < snapshot.watermark) return state
      const newer = new Map([...seqByTurn].filter(([, seq]) => seq > current.watermark))
      const turns = snapshot.turns
        .filter((turn) => newer.has(turn.id))
        .reduce(upsert, current.turns)
      const previousConversations = new Map(snapshot.conversations.map(conversation => [conversation.id, conversation]))
      const mergedConversations = current.conversations
        .map(conversation => {
          const previous = previousConversations.get(conversation.id)
          return action.refreshSettings ? latestRecovery(previous, conversation, true) : latestConversation(previous, conversation)
        })
      // Creating a project or chat can complete without advancing the turn-event watermark.
      const conversations = retainMissing(mergedConversations, snapshot.conversations)
      const projects = retainMissing(current.projects, snapshot.projects)
      const recentChanges = (snapshot.modeChanges ?? []).filter(change => change.seq > current.watermark)
      const modeChanges = mergeModeChanges(current.modeChanges ?? [], recentChanges)
      return { snapshot: { ...current, projects, conversations, turns, ...(modeChanges.length ? { modeChanges } : {}) }, seqByTurn: newer }
    }
    case 'event': {
      const { seq, conversation } = action.event
      const conversations = conversation ? upsertConversation(snapshot.conversations, conversation) : snapshot.conversations
      if (action.event.type === 'conversation.rewound') {
        if(seq<=snapshot.watermark)return state
        const {removedTurnIds,beforeHistorySeq,conversation:{id:conversationId}}=action.event
        const removed=new Set(removedTurnIds)
        const modeChanges=(snapshot.modeChanges??[]).filter(change=>change.conversationId!==conversationId ||
          change.seq<beforeHistorySeq || change.seq>seq)
        const turns=snapshot.turns.filter(turn=>!removed.has(turn.id))
        return {snapshot:{...snapshot,conversations,turns,modeChanges,watermark:seq},seqByTurn:
          new Map([...seqByTurn].filter(([id,turnSeq])=>!removed.has(id)&&turnSeq>seq))}
      }
      if (action.event.type === 'conversation.mode_changed') {
        const current = snapshot.modeChanges ?? []
        if (seq <= snapshot.watermark || current.some(change => change.seq === seq)) {
          return conversations === snapshot.conversations ? state : { ...state, snapshot: { ...snapshot, conversations } }
        }
        const modeChanges = mergeModeChanges([action.event.change], current)
        return { ...state, snapshot: { ...snapshot, conversations, modeChanges } }
      }
      if (action.event.type === 'conversation.queue_recovery') {
        return { ...state, snapshot: { ...snapshot, conversations } }
      }
      const { turn } = action.event
      if (seq <= (seqByTurn.get(turn.id) ?? snapshot.watermark)) {
        return conversations === snapshot.conversations ? state : { ...state, snapshot: { ...snapshot, conversations } }
      }
      return {
        snapshot: { ...snapshot, conversations, turns: upsert(snapshot.turns, turn) },
        seqByTurn: new Map(seqByTurn).set(turn.id, seq),
      }
    }
    case 'project':
      return { ...state, snapshot: { ...snapshot, projects: upsert(snapshot.projects, action.project) } }
    case 'conversation':
      return { ...state, snapshot: { ...snapshot, conversations: upsertConversation(snapshot.conversations, action.conversation) } }
  }
}
