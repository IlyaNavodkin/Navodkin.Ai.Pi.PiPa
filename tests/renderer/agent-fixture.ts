import type { AgentSettings } from '../../packages/contracts'
import { Store } from '../../packages/core/store'

export function publishDraft(draft: AgentSettings, snapshotIds: readonly string[] = []) {
  const store = new Store(':memory:')
  try {
    const id = crypto.randomUUID()
    const saved = store.saveAgent(id, 0, { ...draft, name: draft.name || 'Fixture' })
    return store.publishAgent(id, saved.draftVersion, undefined, snapshotIds).revisions[0]!
  } finally {
    store.close()
  }
}
