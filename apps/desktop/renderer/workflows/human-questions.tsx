import './workflow-runs.css'
import { useMemo, useRef, useState, type FormEvent } from 'react'
import { Button, Modal, Radio, Textarea } from '@mantine/core'
import type { Project } from '../../../../packages/contracts'
import { MAX_HUMAN_ANSWER_LENGTH, isHumanQuestionDecision, type HumanQuestion, type HumanQuestionDecision,
  type HumanQuestionsRequest } from '../../../../packages/contracts/human-questions'
import { useInterfaceLocale } from '../locale-provider'
import { useHumanQuestions } from '../use-human-questions'
import { workflowDateLocale, workflowRunMessages } from './workflow-run-messages'

type OpenChat = (projectId: string, conversationId: string, turnId: string) => void
type ContinueRequest = Extract<HumanQuestionsRequest, { type: 'human.question.continue' }>
type Continuation = NonNullable<HumanQuestion['continuation']>

function HumanQuestionContinuation({ question, onOpenChat, onChanged }: {
  question: HumanQuestion; onOpenChat: OpenChat; onChanged(): void
}) {
  const { locale } = useInterfaceLocale()
  const { questions: { continuation: labels }, close, cancel } = workflowRunMessages[locale]
  const [review, setReview] = useState<{ version: number; savedAnswer?: string }>()
  const [body, setBody] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const [received, setReceived] = useState<Continuation>()
  const pending = useRef(false)
  const outgoing = useRef<ContinueRequest | undefined>(undefined)
  const destination = question.continuation ?? received
  const savedAnswer = question.decision?.kind === 'answer' ? question.decision.text : undefined
  const eligible = question.canContinue === true
  const hasRequest = busy || error
  const stale = review !== undefined && review.version !== question.version && !hasRequest
  const enteredAnswer = review?.savedAnswer === undefined && body.trim() ? body : undefined
  const hasAnswer = review?.savedAnswer !== undefined || enteredAnswer !== undefined
  const invalid = enteredAnswer !== undefined && !isHumanQuestionDecision({ kind: 'answer', text: enteredAnswer })

  function open(destination: Continuation) {
    onOpenChat(question.projectId, destination.conversationId, destination.turnId)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!review || destination || !eligible || stale || !hasAnswer || invalid || pending.current) return
    const request = outgoing.current ??= {
      type: 'human.question.continue', questionId: question.id, conversationId: question.conversationId,
      expectedVersion: review.version, requestId: crypto.randomUUID(),
      ...(review.savedAnswer === undefined && enteredAnswer !== undefined ? { answer: enteredAnswer } : {}),
    }
    pending.current = true
    setBusy(true)
    setError(false)
    let confirmed: Continuation | undefined
    try {
      const response = await window.piPa.request(request)
      if (!('kind' in response) || response.kind !== 'human_question') throw new Error('Invalid continuation response')
      const next = response.question
      if (next.id !== question.id || next.projectId !== question.projectId || next.conversationId !== question.conversationId || next.turnId !== question.turnId ||
          !next.continuation || next.continuation.conversationId === question.conversationId || next.continuation.turnId === question.turnId) {
        throw new Error('Continuation response does not match the question')
      }
      confirmed = next.continuation
      setReceived(confirmed)
      setReview(undefined)
    } catch { setError(true) }
    finally { pending.current = false; setBusy(false); onChanged() }
    if (confirmed) open(confirmed)
  }

  if (question.status === 'cancelled' || (!destination && !eligible && !review)) return null
  return <>
    {!review && (destination ?
      <Button className="button button-small" variant="default" onClick={() => open(destination)}>{labels.open}</Button> :
      <Button className="button button-small" variant="default"
        onClick={() => setReview({ version: question.version, savedAnswer })}>{error ? labels.verify : labels.start}</Button>)}
    {review && <Modal opened title={labels.title} onClose={() => setReview(undefined)} centered lockScroll={false}
      closeOnEscape={!busy} closeOnClickOutside={false} withCloseButton={!busy} closeButtonProps={{ 'aria-label': close }}>
      <form className="workflow-run-form" onSubmit={submit}>
        {destination ? <p role="status">{labels.ready}</p> : <>
          <p>{review.savedAnswer === undefined ? labels.expired : labels.uncertain}</p>
          {review.savedAnswer === undefined ? <Textarea spellCheck={true} label={labels.answer} required value={body} rows={3}
            maxLength={MAX_HUMAN_ANSWER_LENGTH} disabled={hasRequest} error={invalid ? labels.invalid : undefined}
            onChange={event => setBody(event.currentTarget.value)} /> :
            <div><strong>{labels.reuse}</strong><p className="human-question-answer">{review.savedAnswer}</p></div>}
          {busy && <p role="status">{labels.sending}</p>}
          {error && <p role="alert" className="error-text">{labels.unknown}</p>}
          {(!eligible || stale) && <p role="status">{labels.stale}</p>}
        </>}
        <div className="agent-chat-actions">
          <Button className="button" variant="default" type="button" data-autofocus disabled={busy}
            onClick={() => setReview(undefined)}>{cancel}</Button>
          {destination ? <Button className="button button-primary" type="button" disabled={busy}
            onClick={() => { setReview(undefined); open(destination) }}>{labels.open}</Button> :
            <Button className="button button-primary" type="submit" disabled={busy || !eligible || stale || !hasAnswer || invalid}>
              {error ? labels.verify : labels.confirm}
            </Button>}
        </div>
      </form>
    </Modal>}
  </>
}

export function HumanQuestionCard({ question, project, onOpenChat, onChanged }: {
  question: HumanQuestion; project?: Project; onOpenChat?: OpenChat; onChanged(): void
}) {
  const { locale } = useInterfaceLocale()
  const labels = workflowRunMessages[locale].questions
  const clockTime = useMemo(() => new Intl.DateTimeFormat(workflowDateLocale[locale], {
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }), [locale])
  const [body, setBody] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const pending = useRef(false)
  const [selected, select] = useState('')
  const custom = !question.choices || selected === 'custom'
  const answer = custom ? body : selected ? question.choices?.[Number(selected)] ?? '' : ''
  const outgoing = useRef<{ decision: HumanQuestionDecision; expectedVersion: number; requestId: string } | undefined>(undefined)
  async function decide(decision: HumanQuestionDecision) {
    if (pending.current || question.status !== 'pending') return
    const previous = outgoing.current
    if (previous?.expectedVersion !== question.version || previous.decision.kind !== decision.kind ||
        (previous.decision.kind === 'answer' && decision.kind === 'answer' && previous.decision.text !== decision.text)) {
      outgoing.current = { decision, requestId: crypto.randomUUID(), expectedVersion: question.version }
    }
    const request = outgoing.current
    if (!request) return
    pending.current = true
    setBusy(true)
    setError(undefined)
    try {
      const result = await window.piPa.request({ type: 'human.question.decide', questionId: question.id,
        conversationId: question.conversationId, ...request })
      if (!('kind' in result) || result.kind !== 'human_question') throw new Error(labels.invalidReply)
      onChanged()
    } catch (failure) {
      const message = failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : undefined
      setError(message || labels.replyError)
      onChanged()
    } finally { pending.current = false; setBusy(false) }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (answer.trim()) void decide({ kind: 'answer', text: answer })
  }

  return <article className="workflow-approval-card human-question-card" aria-label={labels.question}>
    {project && <p className="wf-muted">{project.title}</p>}
    <h3>{question.question}</h3>
    {onOpenChat && <p role="status">{labels.status[question.status]}</p>}
    {question.status === 'pending' && <p className="wf-muted">{labels.answerBy} <time dateTime={question.expiresAt}>
      {clockTime.format(new Date(question.expiresAt))}
    </time></p>}
    {question.decision?.kind === 'answer' && <p className="human-question-answer">{question.decision.text}</p>}
    {question.status === 'pending' && <form className="workflow-run-form" onSubmit={submit}>
      {question.choices && <Radio.Group label={labels.answer} value={selected} onChange={select}>
        {question.choices.map((choice,index)=><Radio key={index} mt="xs" value={String(index)} disabled={busy}
          label={<bdi style={{overflowWrap:'anywhere'}}>{choice}</bdi>}/>)}
        <Radio mt="xs" value="custom" disabled={busy} label={locale==='ru'?'Свой ответ':'Custom answer'}/>
      </Radio.Group>}
      {custom && <Textarea spellCheck={true} autoFocus={!!question.choices} label={labels.answer} value={body} rows={3} maxLength={MAX_HUMAN_ANSWER_LENGTH} disabled={busy}
        onChange={event => setBody(event.currentTarget.value)} />}
      <div className="agent-chat-actions">
        <Button className="button" variant="default" type="button" disabled={busy} onClick={() => { void decide({ kind: 'cancel' }) }}>{labels.dismiss}</Button>
        <Button className="button button-primary" type="submit" disabled={busy || !answer.trim()}>{labels.send}</Button>
      </div>
    </form>}
    {error && question.status === 'pending' && <p role="alert" className="error-text">{error}</p>}
    {onOpenChat && <>
      <Button className="button button-small" variant="default"
        onClick={() => onOpenChat(question.projectId, question.conversationId, question.turnId)}>{labels.openChat}</Button>
      <HumanQuestionContinuation question={question} onOpenChat={onOpenChat} onChanged={onChanged} />
    </>}
  </article>
}

export function HumanQuestionsPane({ projects, onOpenChat }: {
  projects: readonly Project[]; onOpenChat: OpenChat
}) {
  const { locale } = useInterfaceLocale()
  const labels = workflowRunMessages[locale].questions
  const inbox = useHumanQuestions(true)
  const pending = inbox.questions?.filter(question => question.status === 'pending')
  const recoverable = inbox.questions?.filter(question => question.status === 'expired' && question.canContinue)
  return <section className="workflow-recovery" aria-label={labels.region}>
    <h2>{labels.region}</h2>
    {inbox.loading && <p role="status">{labels.loading}</p>}
    {inbox.error && <p role="alert" className="error-text">{inbox.error === 'load' ? labels.loadError : labels.refreshError}</p>}
    {!inbox.error && pending?.length === 0 && <p>{labels.empty}</p>}
    {pending?.map(question => <HumanQuestionCard key={question.id} question={question}
      project={projects.find(project => project.id === question.projectId)} onOpenChat={onOpenChat} onChanged={inbox.refresh} />)}
    {!!recoverable?.length && <details className="pipa-feed-detail">
      <summary>{locale==='ru'?'Продолжить прерванный разговор':'Continue interrupted conversation'}</summary>
      {recoverable.map(question => <HumanQuestionCard key={question.id} question={question}
        project={projects.find(project => project.id === question.projectId)} onOpenChat={onOpenChat} onChanged={inbox.refresh} />)}
    </details>}
  </section>
}
