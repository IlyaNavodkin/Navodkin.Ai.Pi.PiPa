import { useRef, useState } from 'react'
import { Button, Checkbox } from '@mantine/core'
import type { Conversation, DesktopRequest } from '../../../packages/contracts'
import { useInterfaceLocale } from './locale-provider'
import { Dialog, DialogActions } from './ui/dialog'

export type QueueRecoveryRequest = Extract<DesktopRequest, {type: 'chat.recover'}>

const messages = {
  ru: {
    waiting: 'Очередь ждёт проверки.',
    pending: 'Проверить и продолжить',
    resume: 'Продолжить очередь',
    title: 'Восстановление очереди',
    description: 'Проверьте результат прерванных действий Pi, включая изменения файлов и внешние операции.',
    noInterrupted: 'Проверьте результат действий предыдущего процесса Pi, включая изменения файлов и внешние операции.',
    history: 'Эти обращения останутся прерванными в истории.',
    next: 'Очередь продолжится со следующего сообщения, если не была вручную приостановлена.',
    outcomes: 'Я проверил последствия прерванных действий.',
    outcomesPrevious: 'Я проверил последствия работы предыдущего процесса Pi.',
    checking: 'Core проверит, завершился ли предыдущий процесс Pi.',
    unverified: 'Автоматически подтвердить остановку предыдущего процесса Pi не удалось.',
    worker: 'Я убедился, что предыдущий процесс Pi остановлен.',
    cancel: 'Отмена',
    failure: 'Очередь пока не восстановлена. Проверьте её состояние.',
  },
  en: {
    waiting: 'Queue waiting for review.',
    pending: 'Check and continue',
    resume: 'Continue queue',
    title: 'Queue recovery',
    description: 'Review the outcome of interrupted Pi actions, including file changes and external operations.',
    noInterrupted: 'Review the outcome of actions by the previous Pi process, including file changes and external operations.',
    history: 'These turns will remain interrupted in history.',
    next: 'The queue will continue with the next message unless it was manually paused.',
    outcomes: 'I have reviewed the effects of the interrupted actions.',
    outcomesPrevious: 'I have reviewed the effects of the previous Pi process.',
    checking: 'Core will check whether the previous Pi process has stopped.',
    unverified: 'The previous Pi process could not be verified as stopped automatically.',
    worker: 'I have made sure the previous Pi process has stopped.',
    cancel: 'Cancel',
    failure: 'The queue has not recovered yet. Check its current state.',
  },
} as const

type Recovery = NonNullable<Conversation['queueRecovery']>

export function QueueRecoveryNotice({ recovery, disabled, onReview }: {
  recovery: Recovery; disabled: boolean; onReview(): void
}) {
  const { locale } = useInterfaceLocale()
  const t = messages[locale]
  return <div className="composer-notice pp-queue-recovery-notice">
    <span role="status">{t.waiting}</span>
    <Button type="button" className="button button-small" variant="default" disabled={disabled} onClick={onReview}>
      {recovery.worker === 'pending' ? t.pending : t.resume}
    </Button>
  </div>
}

export function QueueRecoveryDialog({ conversation, recovery, disabled, onRecover, onClose }: {
  conversation: Conversation; recovery: Recovery; disabled: boolean;
  onRecover(request: QueueRecoveryRequest): Promise<Conversation>; onClose(): void
}) {
  const { locale } = useInterfaceLocale()
  const t = messages[locale]
  const [outcomes, setOutcomes] = useState(false)
  const [worker, setWorker] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string>()
  const submitted = useRef(false)
  const requestId = useRef<string>(undefined)
  const unverified = recovery.worker === 'unverified'
  const canConfirm = !disabled && !busy && outcomes && (!unverified || worker)

  async function confirm() {
    if (!canConfirm || submitted.current) return
    submitted.current = true
    setBusy(true)
    setFailure(undefined)
    const id = requestId.current ?? crypto.randomUUID()
    requestId.current = id
    try {
      const saved = await onRecover({
        type: 'chat.recover', conversationId: conversation.id, requestId: id,
        version: conversation.queueRecoveryVersion ?? 0, turnIds: recovery.turnIds,
        ...(unverified ? { confirmWorkerStopped: true as const } : {}),
      })
      if (!saved.queueRecovery) onClose()
      else setFailure(t.failure)
    } catch (error) {
      setFailure(error instanceof Error ? error.message : t.failure)
    } finally {
      submitted.current = false
      setBusy(false)
    }
  }

  return <Dialog opened wide busy={busy} title={t.title} icon="refresh" closeOnClickOutside={false}
    onClose={() => { if (!submitted.current) onClose() }}>
    <form onSubmit={event => { event.preventDefault(); void confirm() }}>
      <p>{recovery.turnIds.length ? t.description + ' ' + t.history : t.noInterrupted} {t.next}</p>
      <Checkbox checked={outcomes} disabled={disabled || busy} label={recovery.turnIds.length ? t.outcomes : t.outcomesPrevious}
        onChange={event => setOutcomes(event.currentTarget.checked)} />
      {recovery.worker === 'pending' && <p role="status">{t.checking}</p>}
      {unverified && <>
        <p>{t.unverified}</p>
        <Checkbox checked={worker} disabled={disabled || busy} label={t.worker}
          onChange={event => setWorker(event.currentTarget.checked)} />
      </>}
      {failure && <p className="error-text" role="alert">{failure}</p>}
      <DialogActions>
        <Button type="button" className="button" variant="default" data-autofocus disabled={busy} onClick={onClose}>{t.cancel}</Button>
        <Button type="submit" className="button button-primary" disabled={!canConfirm} loading={busy}>
          {recovery.worker === 'pending' ? t.pending : t.resume}
        </Button>
      </DialogActions>
    </form>
  </Dialog>
}
