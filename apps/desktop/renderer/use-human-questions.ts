import { useEffect, useState } from 'react'
import type { HumanQuestion } from '../../../packages/contracts/human-questions'

export function useHumanQuestions(enabled: boolean, conversationId?: string) {
  const [refresh, reload] = useState(0)
  const [result, setResult] = useState<{ conversationId?: string; questions: HumanQuestion[]; truncated: boolean; error?: 'load' | 'refresh' }>()
  const current = enabled && result?.conversationId === conversationId ? result : undefined

  useEffect(() => {
    if (!enabled) return
    let active = true
    let pending = false
    async function read() {
      if (pending) return
      pending = true
      try {
        const page = await window.piPa.request({ type: 'human.questions.list', conversationId })
        if (!('kind' in page) || page.kind !== 'human_questions') throw new Error('Invalid questions response')
        if (active) setResult({ conversationId, questions: page.questions, truncated: page.truncated })
      } catch {
        if (active) setResult(previous => previous?.conversationId === conversationId && previous
          ? { ...previous, error: 'refresh' }
          : { conversationId, questions: [], truncated: false, error: 'load' })
      } finally { pending = false }
    }
    void read()
    const timer = setInterval(() => { void read() }, 1200)
    return () => { active = false; clearInterval(timer) }
  }, [enabled, conversationId, refresh])

  return { ...current, loading: enabled && !current, refresh: () => reload(value => value + 1) }
}
