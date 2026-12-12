import type { WorkflowActivation, WorkflowRun } from '../../../../packages/contracts/workflow-run'

export interface LiveStep {
  state: WorkflowActivation['status'] | 'waiting_browser' | 'accepted_partial' | 'superseded' | 'next'
  activation?: WorkflowActivation
}

// Core returns visits in creation order. The newest effective visit wins for
// each node independently, including simultaneous lanes and bounded cycles.
export function liveSteps(run: WorkflowRun): ReadonlyMap<string, LiveStep> {
  const steps = new Map<string, LiveStep>()
  for (const activation of run.activations) {
    if (activation.supersededByReworkId) {
      // Rework invalidates the last result; an older visit is not a fallback.
      steps.set(activation.nodeId, { state: 'superseded' })
      continue
    }
    const state = run.partialAcceptance?.activationId === activation.id ? 'accepted_partial'
      : activation.waitingForBrowser ? 'waiting_browser' : activation.status
    steps.set(activation.nodeId, { state, activation })
  }
  if (run.status === 'paused' && run.nextNodeId) {
    const current = steps.get(run.nextNodeId)
    // An undispatched visit may have no row yet. Never open a previous
    // iteration's chat in place of that visit.
    if (!current || current.state === 'succeeded' || current.state === 'superseded') {
      steps.set(run.nextNodeId, { state: 'next' })
    }
  }
  return steps
}
