import type { WorkflowAttempt } from '../../../../packages/contracts/workflow-run'
import { tokenTotal } from '../../../../packages/contracts/insights'

export function workflowMetrics(attempts: readonly WorkflowAttempt[], now: number) {
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  let elapsed = 0, timed = 0, measured = 0, live = false
  for (const { startedAtMs, finishedAtMs, status, usage } of attempts) {
    if (usage) {
      measured++
      tokens.input += usage.input
      tokens.output += usage.output
      tokens.cacheRead += usage.cacheRead
      tokens.cacheWrite += usage.cacheWrite
    }
    const running = status === 'running' || status === 'cancelling'
    const end = finishedAtMs ?? (running ? now : undefined)
    if (startedAtMs !== undefined && end !== undefined && end >= startedAtMs) {
      timed++
      elapsed += end - startedAtMs
      if (running && finishedAtMs === undefined) live = true
    }
  }
  return { tokens, total: measured ? tokenTotal(tokens) : undefined, measured,
    elapsed: timed ? elapsed : undefined, timed, live, count: attempts.length }
}
