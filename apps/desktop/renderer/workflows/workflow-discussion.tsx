import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Button, Textarea } from '@mantine/core'
import { MAX_WORKFLOW_COMMENT_LENGTH, type WorkflowComment } from '../../../../packages/contracts/workflow-comments'
import { useInterfaceLocale } from '../locale-provider'
import { workflowDateLocale, workflowRunMessages } from './workflow-run-messages'

export function WorkflowDiscussion({ runId }: { runId: string }) {
  const { locale } = useInterfaceLocale()
  const labels = workflowRunMessages[locale].discussion
  const timestamp = useMemo(() => new Intl.DateTimeFormat(workflowDateLocale[locale], { dateStyle: 'medium', timeStyle: 'short' }), [locale])
  const [comments, setComments] = useState<WorkflowComment[]>([])
  const [cursor, setCursor] = useState<string>()
  const [body, setBody] = useState('')
  const [reading, setReading] = useState(true)
  const [sending, setSending] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<{ kind: 'load' | 'post'; message?: string }>()
  const outgoing = useRef<{ body: string; requestId: string } | undefined>(undefined)
  const readingEnabled = useRef(true)
  const sendingActive = useRef(false)

  useEffect(() => {
    let active = true
    async function initialLoad() {
      try {
        const page = await getPage()
        if (!active) return
        setComments(page.comments)
        setCursor(page.olderCursor)
        setLoaded(true)
      } catch {
        if (active) setError({ kind: 'load' })
      } finally {
        if (active) {
          readingEnabled.current = false
          setReading(false)
        }
      }
    }
    void initialLoad()
    return () => { active = false }
  }, [runId])

  async function getPage(before?: string) {
    const result = await window.piPa.request({ type: 'workflow.comments.list', runId, before })
    if (!('kind' in result) || result.kind !== 'workflow_comments') throw new Error('Invalid workflow discussion page')
    return result
  }

  async function load(before?: string) {
    if (readingEnabled.current || sendingActive.current) return
    readingEnabled.current = true
    setError(undefined)
    setReading(true)
    try {
      const page = await getPage(before)
      setComments(previous => before ? [...page.comments, ...previous] : page.comments)
      setCursor(page.olderCursor)
      setLoaded(true)
    } catch { setError({ kind: 'load' }) }
    finally { readingEnabled.current = false; setReading(false) }
  }

  async function post(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!loaded || !body.trim() || sendingActive.current || readingEnabled.current) return
    if (outgoing.current?.body !== body) outgoing.current = { body, requestId: crypto.randomUUID() }
    sendingActive.current = true
    setSending(true)
    setError(undefined)
    try {
      const result = await window.piPa.request({ type: 'workflow.comments.post', runId, ...outgoing.current })
      if (!('kind' in result) || result.kind !== 'workflow_comment') throw new Error('Invalid workflow comment')
      const { comment } = result
      setComments(previous => previous.some(item => item.id === comment.id) ? previous : [...previous, comment])
      outgoing.current = undefined
      setBody('')
    } catch (failure) {
      const message = failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : undefined
      setError({ kind: 'post', message })
    } finally { sendingActive.current = false; setSending(false) }
  }

  return <section className="workflow-discussion" aria-label={labels.title}>
    <h3>{labels.title}</h3>
    {reading && <p role="status">{labels.loading}</p>}
    {error && <p role="alert" className="error-text">{error.message || (error.kind === 'load' ? labels.loadError : labels.postError)}</p>}
    {!loaded && !reading && <Button className="button button-small" variant="default" onClick={() => { void load() }}>{labels.load}</Button>}
    {cursor && <Button className="button button-small" variant="default" disabled={reading || sending}
      onClick={() => { void load(cursor) }}>{labels.older}</Button>}
    {comments.length > 0 && <ol className="workflow-comments" aria-label={labels.messages}>
      {comments.map(comment => <li key={comment.id}>
        <time dateTime={comment.createdAt}>{timestamp.format(new Date(comment.createdAt))}</time>
        <p>{comment.body}</p>
      </li>)}
    </ol>}
    <form className="workflow-discussion-form" onSubmit={event => { void post(event) }}>
      <Textarea spellCheck={true} label={labels.message} description={labels.hint} value={body} rows={2}
        disabled={!loaded || sending} maxLength={MAX_WORKFLOW_COMMENT_LENGTH} onChange={event => setBody(event.currentTarget.value)} />
      <Button className="button button-primary" type="submit" disabled={!loaded || !body.trim() || reading || sending}>{labels.post}</Button>
    </form>
  </section>
}
