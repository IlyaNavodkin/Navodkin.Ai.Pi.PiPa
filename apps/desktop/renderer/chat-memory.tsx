import { Button, Checkbox, Modal, NativeSelect, TextInput } from '@mantine/core'
import { useEffect, useRef, useState } from 'react'
import type { ChatStorage, MemoryObject, MemoryPlan, MemoryResult, MemorySelection, StorageReport } from '../../../packages/contracts/chat-memory'
import { useInterfaceLocale } from './locale-provider'
import { ProfileBackupActions } from './workspace-settings'
import './chat-memory.css'

type Props = { initialId?: string; onClose(): void; onChanged(): void }
type Dialog =
  | { kind: 'preview'; selection: MemorySelection; plan: MemoryPlan }
  | { kind: 'vacuum' }
  | { kind: 'compact'; chat: ChatStorage }

function useFormat() {
  const { locale } = useInterfaceLocale()
  const t = (ru: string, en: string) => locale === 'ru' ? ru : en
  const number = (value: number, precision = 0) => value.toLocaleString(locale, { maximumFractionDigits: precision })
  const unknown = t('Нет данных', 'No data')
  const bytes = (value: number) => {
    if (!Number.isFinite(value) || value < 0) return unknown
    const unit = Math.min(4, Math.floor(Math.log(Math.max(1, value)) / Math.log(1024)))
    const names = locale === 'ru' ? ['Б', 'КиБ', 'МиБ', 'ГиБ', 'ТиБ'] : ['B', 'KiB', 'MiB', 'GiB', 'TiB']
    return number(value / 1024 ** unit, 2) + ' ' + names[unit]
  }
  const date = (value: string) => Number.isFinite(Date.parse(value))
    ? new Date(value).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' }) : unknown
  return { t, number, bytes, date, unknown }
}

const size = (rows: { bytes: number }[]) => rows.reduce((sum, item) => sum + item.bytes, 0)
const attachment = (obj: MemoryObject) => obj.kind === 'capture' || obj.kind === 'image'
function toggle(set: Set<string>, id: string) {
  const next = new Set(set)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  return next
}

// The date inputs describe inclusive calendar dates in the user's local time.
function calendarDay(value: string) {
  const local = new Date(value)
  if (isNaN(local.getTime())) return ''
  return new Date(local.getTime() - local.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
}

function Meter({ label, used, limit, unit }: { label: string; used: number; limit: number; unit(n: number): string }) {
  const { t } = useFormat()
  return <div className="cm-quota" data-warning={used >= limit * .8 || undefined}>
    <div className="cm-line"><strong>{label}</strong><span>{unit(used)} / {unit(limit)}</span></div>
    <progress aria-label={label} max={limit} value={used} />
    <small>{used >= limit ? t('Лимит исчерпан', 'Limit reached') : t('Осталось ', 'Remaining ') + unit(limit - used)}</small>
  </div>
}

function Overview({ report, vacuum, showCaptures }: { report: StorageReport; vacuum(): void; showCaptures(): void }) {
  const { t, number, bytes } = useFormat()
  const { quota, dbBytes, freeBytes } = report
  const warn = quota.bytes >= quota.maxBytes * .8 || quota.count >= quota.maxCount * .8
  return <>
    <dl className="cm-stats">
      <div><dt>{t('Профиль на диске', 'Profile on disk')}</dt><dd>{bytes(report.profileBytes)}</dd></div>
      <div><dt>{t('Свободно на диске', 'Free disk space')}</dt><dd>{bytes(freeBytes)}</dd></div>
      <div><dt>{t('Оперативная память Electron', 'Electron memory')}</dt><dd>{bytes(report.ramBytes)}</dd></div>
    </dl>
    {freeBytes >= 0 && freeBytes < 512 * 1024 ** 2 && <p className="cm-warning">{t(
      'На диске профиля мало места. Освободите место перед сохранением новых данных.',
      'Profile disk space is low. Free up space before saving more data.')}</p>}
    {report.warnings.map((warning, index) => <p className="cm-warning" key={index}>{warning}</p>)}
    <details className="cm-system">
      <summary>{t('База данных, кэш и процессы', 'Database, cache and processes')}</summary>
      <dl>{[
        [t('Объём диска', 'Disk capacity'), bytes(report.diskBytes)],
        ['SQLite', bytes(dbBytes)], ['WAL', bytes(report.walBytes)],
        [t('Свободно внутри SQLite', 'Reusable space in SQLite'), bytes(report.reusableBytes)],
        [t('Кэш браузера', 'Browser cache'), bytes(report.cacheBytes)],
        [t('Процессы Electron', 'Electron processes'), number(report.processes)]
      ].map(([label, value]) => <div key={label} className="cm-line"><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      <p>{t('Размеры чатов учитывают их содержимое. Общие файлы, индексы и свободные страницы SQLite входят в размер профиля отдельно.',
        'Chat sizes measure their content. Shared files, indexes and reusable SQLite pages are counted separately in the profile.')}</p>
      <p>{t('SQLite использует свободные страницы повторно. Для возврата места диску можно уплотнить базу.',
        'SQLite reuses free pages. Compact the database to return space to disk.')}</p>
      <Button size="xs" variant="default" onClick={vacuum}>{t('Уплотнить базу', 'Compact database')}</Button>
    </details>
    <section className="cm-limits">
      <div className="cm-line">
        <h2>{t('Снимки браузера', 'Browser screenshots')}</h2>
        <Button size="compact-xs" variant="subtle" color="gray" onClick={showCaptures}>{t('Чаты со снимками', 'Chats with screenshots')}</Button>
      </div>
      <div className="cm-meters">
        <Meter label={t('Размер', 'Storage')} used={quota.bytes} limit={quota.maxBytes} unit={bytes} />
        <Meter label={t('Количество', 'Count')} used={quota.count} limit={quota.maxCount} unit={number} />
      </div>
      {warn && <p className="cm-warning">{t('Для новых снимков освободите место в разделе «Вложения».',
        'Free up screenshot storage under Attachments.')}</p>}
      <small>{t('Лимит на один ход', 'Per-turn limit')} · {quota.maxPerTurn}</small>
    </section>
  </>
}

function ChatDetails({ chat, selected, matches, exclude, omitted, history, maxPerTurn, compact }: {
  chat: ChatStorage; selected: boolean; matches(obj: MemoryObject): boolean
  exclude(objects: MemoryObject[], checked: boolean): void; omitted: Set<string>
  history: boolean; maxPerTurn: number; compact(): void
}) {
  const { t, number, bytes, date, unknown } = useFormat()
  const labels = {
    capture: t('Снимки браузера', 'Screenshots'), image: t('Вложенные изображения', 'Attached images'),
    artifact: t('Артефакты', 'Artifacts'), session: t('Сессии Pi', 'Pi sessions')
  }
  const { tokens, limit } = chat
  const share = tokens !== undefined && limit ? tokens / limit : undefined
  return <div className="cm-details">
    {chat.busy && <p className="cm-warning">{t('Чат занят или управляется схемой. Очистка его пропустит.', 'Busy or managed chat. Cleanup will skip it.')}</p>}
    {history && chat.historyBlock && <p className="cm-warning">{chat.historyBlock}</p>}
    <div className="cm-line">
      <div>
        <strong>{t('Контекст модели · последний запрос', 'Model context · last request')}</strong>
        <div data-warning={share !== undefined && share >= .8 || undefined}>
          {tokens === undefined ? unknown : number(tokens)} / {limit ? number(limit) : unknown} {t('токенов', 'tokens')}
          {share !== undefined && ' · ' + (share>0&&share<.001?'<' + number(.1,1):number(share * 100, 1)) + '%'}
          {share !== undefined && share >= .8 && tokens !== undefined && limit !== undefined &&
            <small>{t('Осталось токенов ', 'Tokens remaining ') + number(Math.max(0, limit - tokens))}</small>}
        </div>
      </div>
      <Button size="xs" variant="default" disabled={!chat.compact || chat.busy} onClick={compact}>{t('Сжать контекст', 'Compact context')}</Button>
    </div>
    <small>{t('Сжатие меняет контекст следующих запросов Pi. Размер профиля может не уменьшиться.',
      'Compaction changes the context of future Pi requests. The profile may stay the same size.')}</small>
    <div className="cm-line" data-warning={chat.turnCaptures >= maxPerTurn * .8 || undefined}>
      <span>{t('Снимки за ход', 'Screenshots this turn')}</span><span>{chat.turnCaptures} / {maxPerTurn}</span>
    </div>
    {chat.turnCaptures >= maxPerTurn * .8 && <small className="cm-warning">{chat.turnCaptures >= maxPerTurn
      ? t('Для новых снимков начните следующий ход.', 'Start the next turn to take more screenshots.')
      : t('Осталось в этом ходе ', 'Remaining this turn ') + (maxPerTurn - chat.turnCaptures)}</small>}
    <div className="cm-line"><span>{t('Сообщения и лента', 'Messages and feed')} · {number(chat.messages)}</span><b>{bytes(chat.messageBytes)}</b></div>
    {(Object.keys(labels) as MemoryObject['kind'][]).map(kind => {
      const items = chat.objects.filter(obj => obj.kind === kind)
      if (!items.length) return null
      const available = !history && attachment(items[0])
      const eligible = available ? items.filter(matches) : []
      const included = selected ? eligible.filter(obj => !omitted.has(obj.id)).length : 0
      return <div key={kind} className="cm-category">
        {available && <Checkbox size="xs" aria-label={labels[kind] + ' · ' + chat.title}
          checked={included > 0 && included === eligible.length} indeterminate={included > 0 && included < eligible.length}
          disabled={!eligible.length} onChange={event => exclude(eligible, event.currentTarget.checked)} />}
        <details>
          <summary>{labels[kind]} · {number(items.length)} <b>{bytes(size(items))}</b></summary>
          {items.map(item => <div className="cm-item" key={item.id} data-memory-object={item.id}>
            {available && <Checkbox size="xs" aria-label={item.label} checked={selected && matches(item) && !omitted.has(item.id)}
              disabled={!matches(item)} onChange={event => exclude([item], event.currentTarget.checked)} />}
            <div><bdi>{item.label}</bdi><small>{date(item.date)}</small></div>
            <span>{bytes(item.bytes)}</span>
          </div>)}
        </details>
      </div>
    })}
    {chat.bytes > chat.messageBytes + size(chat.objects) && <div className="cm-line">
      <span>{t('Другие данные', 'Other data')}</span><b>{bytes(chat.bytes - chat.messageBytes - size(chat.objects))}</b>
    </div>}
  </div>
}

function Inventory({ report, initialId, open, preview }: {
  report: StorageReport; initialId?: string; open(value: Dialog): void; preview(selection: MemorySelection): void
}) {
  const { t, number, bytes, date } = useFormat()
  const initial = report.chats.find(chat => chat.id === initialId)
  const [scope, setScope] = useState<'one' | 'all' | 'capture'>(initial ? 'one' : 'all')
  const [archive, showArchive] = useState(!!initial?.archived)
  const [sort, setSort] = useState('size')
  const [history, setHistory] = useState(false)
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')
  const [chosen, select] = useState(new Set(initial ? [initial.id] : []))
  const [expanded, expand] = useState(chosen)
  const [omitted, omit] = useState(new Set<string>())
  const list = useRef<HTMLDivElement>(null)
  const chats = report.chats.filter(chat => (archive || !chat.archived) &&
    (scope === 'one' ? chat.id === initialId : scope === 'all' || chat.objects.some(item => item.kind === 'capture')))
    .sort((a,b) => sort === 'size' ? b.bytes - a.bytes : b.updated.localeCompare(a.updated))
  const groups = Map.groupBy(chats, chat => chat.projectId)
  const total = size(report.chats)
  const selected = chats.filter(chat => chosen.has(chat.id))
  const matches = (obj: MemoryObject) => {
    if (scope === 'capture' && obj.kind !== 'capture') return false
    const day = calendarDay(obj.date)
    return (!start || day >= start) && (!end || (!!day && day <= end))
  }
  const picked = history ? [] : selected.flatMap(chat => chat.objects.filter(obj => attachment(obj) && matches(obj) && !omitted.has(obj.id)))
  const tooMany = selected.length > 1000 || picked.length > 10000
  function selectChat(chat: ChatStorage) {
    select(toggle(chosen, chat.id))
    if (!chosen.has(chat.id)) expand(new Set(expanded).add(chat.id))
    const next = new Set(omitted)
    for (const obj of chat.objects) next.delete(obj.id)
    omit(next)
  }
  function exclude(chat: ChatStorage, items: MemoryObject[], checked: boolean) {
    const next = new Set(omitted)
    if (!chosen.has(chat.id)) {
      select(new Set(chosen).add(chat.id))
      for (const obj of chat.objects) next.add(obj.id)
    }
    for (const obj of items) {
      if (checked) next.delete(obj.id)
      else next.add(obj.id)
    }
    omit(next)
  }
  return <>
    <Overview report={report} vacuum={() => open({ kind: 'vacuum' })} showCaptures={() => {
      setScope('capture'); showArchive(true); setHistory(false); select(new Set()); omit(new Set())
      setStart(''); setEnd('')
      list.current?.focus()
    }} />
    <div ref={list} tabIndex={-1} className="cm-inventory">
      <div className="cm-line">
        <h2>{t('Чаты', 'Chats')} · {chats.length} <small>{bytes(size(chats))}</small></h2>
        {scope !== 'all' && <Button variant="default" size="xs" onClick={() => {
          if (scope === 'capture') { select(new Set()); omit(new Set()) }
          setScope('all')
        }}>{t('Все чаты', 'All chats')}</Button>}
      </div>
      <div className="cm-line">
        <Checkbox size="xs" label={t('Включить архив', 'Include archived')} checked={archive}
          onChange={event => {
            const value = event.currentTarget.checked
            showArchive(value)
            if (!value) {
              if (initial?.archived && scope === 'one') setScope('all')
              select(new Set(report.chats.filter(c => !c.archived && chosen.has(c.id)).map(c => c.id)))
            }
          }} />
        <NativeSelect size="xs" aria-label={t('Сортировка чатов', 'Sort chats')} value={sort} onChange={e => setSort(e.currentTarget.value)}
          data={[{ value: 'size', label: t('Сначала большие', 'Largest first') }, { value: 'recent', label: t('Сначала недавние', 'Recent first') }]} />
      </div>
      {scope === 'capture' && <p>{t('Выбраны только снимки. Чтобы увидеть все вложения, нажмите «Все чаты».',
        'Only screenshots are eligible. Choose All chats to include other attachments.')}</p>}
      <div className="cm-line cm-options">
        <Button.Group>
          <Button size="xs" aria-pressed={!history} variant={!history ? 'filled' : 'default'} onClick={() => setHistory(false)}>{t('Вложения', 'Attachments')}</Button>
          <Button size="xs" aria-pressed={history} variant={history ? 'filled' : 'default'} disabled={scope === 'capture'}
            onClick={() => setHistory(true)}>{t('Вся история', 'Full history')}</Button>
        </Button.Group>
        {!history && <div className="cm-dates">
          <TextInput size="xs" type="date" label={t('С', 'From')} value={start} onChange={e => setStart(e.currentTarget.value)} />
          <TextInput size="xs" type="date" label={t('По', 'To')} value={end} onChange={e => setEnd(e.currentTarget.value)} />
        </div>}
      </div>
      {!history && start && end && start > end && <p role="alert" className="cm-warning">
        {t('Конечная дата должна быть не раньше начальной.', 'End date must be on or after the start date.')}
      </p>}
      {history ? <p className="cm-warning">{t('История выбранных чатов будет удалена целиком, включая сессии Pi. Даты и выбор отдельных вложений не учитываются.',
        'All history and Pi sessions of the selected chats will be removed. Dates and individual file choices do not apply.')}</p> :
        <p>{t('Выберите чаты или раскройте чат и отметьте отдельные изображения. Текст и сессии Pi сохранятся.',
          'Select chats or expand a chat to choose individual images. Text and Pi sessions will remain.')}</p>}
      {chats.length === 0 && <p>{t('В этом списке пока нет чатов.', 'No chats in this view.')}</p>}
      {Array.from(groups, ([id, rows]) => <details className="cm-project" key={id} open>
        <summary><bdi>{rows[0].project}</bdi> · {rows.length}<b>{bytes(size(rows))}</b></summary>
        {rows.map(chat => {
          const selectedChat = chosen.has(chat.id)
          const isOpen = expanded.has(chat.id)
          return <section key={chat.id} className="cm-chat" data-memory-chat={chat.id} data-selected={selectedChat || undefined}>
            <div className="cm-row">
              <Checkbox size="xs" checked={selectedChat} aria-label={t('Выбрать чат ', 'Select chat ') + chat.title}
                onChange={() => selectChat(chat)} />
              <button type="button" aria-expanded={isOpen} onClick={() => expand(toggle(expanded, chat.id))}>
                <span aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
                <span><bdi>{chat.title}</bdi><small>{date(chat.updated)}{chat.archived && t(' · Архив', ' · Archived')}{chat.busy && t(' · Занят', ' · Busy')}</small></span>
                <span>{bytes(chat.bytes)}<small>{total ? number(100 * chat.bytes / total, 1) : 0}% {t('от чатов', 'of chats')}</small></span>
              </button>
            </div>
            {isOpen && <ChatDetails chat={chat} selected={selectedChat} matches={matches} history={history} omitted={omitted}
              exclude={(items, checked) => exclude(chat, items, checked)} maxPerTurn={report.quota.maxPerTurn}
              compact={() => open({ kind: 'compact', chat })} />}
          </section>
        })}
      </details>)}
    </div>
    {!!selected.length && <footer className="cm-line">
      <div>
        {t('Чатов выбрано ', 'Selected chats ')}{selected.length}
        <small>{history ? t('Вся история', 'Full history') : t('Вложения', 'Attachments') + ' · ' + picked.length + ' · ' + bytes(size(picked))}</small>
        {tooMany && <small className="cm-warning">{t('Выберите до 1000 чатов и 10 000 объектов.', 'Select up to 1,000 chats and 10,000 items.')}</small>}
      </div>
      <Button size="xs" variant="default" onClick={() => { select(new Set()); omit(new Set()) }}>{t('Снять выбор', 'Deselect')}</Button>
      <Button size="xs" disabled={tooMany || (!history && !picked.length)}
        onClick={() => preview({ mode: history ? 'history' : 'attachments', chatIds: selected.map(chat => chat.id), objectIds: [...new Set(picked.map(item => item.id))] })}>
        {t('Рассчитать очистку', 'Review cleanup')}
      </Button>
    </footer>}
  </>
}

function Confirmation({ dialog, report, busy, onCancel, onConfirm }: {
  dialog: Dialog; report: StorageReport; busy: boolean; onCancel(): void; onConfirm(): void
}) {
  const { t, number, bytes } = useFormat()
  const [accepted, accept] = useState(false)
  const history = dialog.kind === 'preview' && dialog.selection.mode === 'history'
  const title = dialog.kind === 'vacuum' ? t('Уплотнить базу', 'Compact database') :
    dialog.kind === 'compact' ? t('Сжать контекст', 'Compact context') : t('Предпросмотр очистки', 'Cleanup preview')
  const allow = dialog.kind !== 'preview' || (dialog.plan.count > 0 && (!history || accepted))
  return <Modal opened centered title={title} onClose={onCancel} size="lg" lockScroll={false}
    closeOnClickOutside={false} closeOnEscape={!busy} withCloseButton={!busy}>
    <div className="cm-dialog">
      {dialog.kind === 'vacuum' && <>
        <strong>{t('Свободно внутри SQLite', 'Reusable space in SQLite')} · {bytes(report.reusableBytes)}</strong>
        <p>{t('Core проверит свободное место перед уплотнением. Дождитесь окончания операции, пока приложение работает с базой.',
          'Core will check disk space before compacting. Please keep the app open until it finishes.')}</p>
      </>}
      {dialog.kind === 'compact' && <>
        <strong>{dialog.chat.title}</strong>
        <p>{t('Pi подготовит краткое содержание переписки для следующих запросов модели. Это может расходовать токены. Сжатие контекста не гарантирует уменьшения размера профиля.',
          'Pi will summarize the conversation for future model requests. This may use tokens. The profile may remain the same size.')}</p>
      </>}
      {dialog.kind === 'preview' && <>
        <div className="cm-line">
          <strong>{t('К удалению', 'To remove')} · {number(dialog.plan.count)}</strong>
          <strong>≈ {bytes(dialog.plan.bytes)}</strong>
        </div>
        <ul>{dialog.plan.rows.map(row => {
          const chat = report.chats.find(item => item.id === row.id)
          return <li key={row.id}><bdi>{chat ? chat.project + ' / ' + chat.title : row.id}</bdi>
            {row.skipped ? <small className="cm-warning">{t('Пропущено', 'Skipped')} · {row.skipped}</small>
              : <small>{number(row.count)} · {bytes(row.bytes)}</small>}</li>
        })}</ul>
        <p>{history ? t('История выбранных чатов, вложения и файлы сессий Pi будут удалены без возможности отмены. Файлы проектов и экспортированные копии останутся.',
          'This permanently removes the selected chat histories, attachments and Pi session files. Project files and exported copies will remain.') :
          t('Останутся текст и сессии Pi. Вместо удалённых изображений появятся пометки. Копии в сессиях Pi, отправленных запросах, проектах и резервных копиях сохранятся.',
            'Text and Pi sessions will remain. Removed images will show a placeholder. Copies in Pi sessions, previous requests, projects and backups will remain.')}</p>
        <p>{t('Освобождённое в SQLite место можно использовать для новых данных. Файл базы может сохранить свой размер.',
          'SQLite can reuse the released space. The database file may stay the same size.')}</p>
        <details><summary>{t('Сохранить резервную копию', 'Save a backup')}</summary>
          <ProfileBackupActions connected={!busy} backupOnly />
        </details>
        {history && <Checkbox size="sm" checked={accepted} disabled={busy} onChange={event => accept(event.currentTarget.checked)}
          label={t('Подтверждаю удаление истории', 'I confirm history deletion')} />}
      </>}
      <div className="cm-actions">
        <Button size="xs" data-autofocus variant="default" disabled={busy} onClick={onCancel}>{t('Отмена', 'Cancel')}</Button>
        <Button size="xs" color={dialog.kind === 'preview' ? 'red' : undefined} disabled={!allow || busy} loading={busy} onClick={onConfirm}>
          {dialog.kind !== 'preview' ? title : history ? t('Удалить историю', 'Delete history') : t('Удалить вложения', 'Delete attachments')}
        </Button>
      </div>
    </div>
  </Modal>
}

function Result({ value, before, after, vacuum }: { value: MemoryResult; before: StorageReport; after?: StorageReport; vacuum: boolean }) {
  const { t, bytes } = useFormat()
  const title = {
    applied: vacuum ? t('База уплотнена', 'Database compacted') : t('Очистка завершена', 'Cleanup complete'),
    stale: t('Данные изменились. Проверьте выбор и рассчитайте очистку заново.', 'Data changed. Review the selection and get a new preview.'),
    partial: t('Операция выполнена частично', 'Operation partially complete'),
    unknown: t('Исход не подтверждён. Проверьте данные перед новым действием.', 'Outcome unknown. Check the data before taking another action.'),
    failed: t('Операция не выполнена', 'Operation failed')
  }[value.outcome]
  const difference = after && before.profileBytes - after.profileBytes
  return <div className="cm-result" role="status">
    <strong>{title}</strong>
    {(value.outcome === 'applied' || value.outcome === 'partial') && <>
      {!vacuum && <div>{t('Удалено данных', 'Data removed')} · {bytes(value.bytes)}</div>}
      {difference !== undefined && <div>{t('Изменение размера профиля', 'Profile size change')} · {difference > 0 ? '−' : difference < 0 ? '+' : ''}{bytes(Math.abs(difference))}</div>}
      {after && <div>{t('Свободно внутри SQLite', 'Reusable space in SQLite')} · {bytes(after.reusableBytes)}</div>}
    </>}
    {value.rows.map(row => <div key={row.id} className={row.error ? 'cm-warning' : undefined}>
      {before.chats.find(chat => chat.id === row.id)?.title ?? row.id} · {row.error || bytes(row.bytes)}
    </div>)}
  </div>
}

async function measure() {
  const reply = await window.piPa.request({ type: 'memory.report' }) as StorageReport
  if (reply.kind !== 'memory.report') throw Error()
  return reply
}

export function ChatMemory({ initialId, onClose, onChanged }: Props) {
  const { t, date } = useFormat()
  const [report, setReport] = useState<StorageReport>()
  const [failure, setFailure] = useState<string>()
  const [dialog, show] = useState<Dialog>()
  const [notice, setNotice] = useState<string>()
  const [result, setResult] = useState<{ value: MemoryResult; before: StorageReport; vacuum: boolean }>()
  const [pending, setPending] = useState(true)
  const lock = useRef(false)
  const top = useRef<HTMLElement>(null)
  const readError = t('Не удалось обновить данные. Проверьте подключение к Core.', 'Refresh failed. Check the connection to Core.')

  useEffect(() => {
    let alive = true
    measure().then(value => { if (alive) setReport(value) }, () => { if (alive) setFailure(readError) })
      .finally(() => { if (alive) setPending(false) })
    return () => { alive = false }
  }, [readError])

  async function run(task: () => Promise<void>, changes = false) {
    if (lock.current || pending) return
    lock.current = true
    setPending(true); setFailure(undefined); setNotice(undefined); setResult(undefined)
    try { await task() }
    catch (error) {
      show(undefined)
      const message = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : ''
      setFailure((changes ? t('Исход не подтверждён. Обновите данные перед следующим действием.',
        'Outcome unknown. Refresh before taking further action.') : t('Не удалось получить данные.', 'Could not load data.')) + ' ' + message)
    } finally {
      lock.current = false; setPending(false)
      if (changes) onChanged()
      if (changes) top.current?.scrollTo(0, 0)
    }
  }

  async function refresh() {
    try { setReport(await measure()) } catch { setFailure(readError) }
  }
  function preview(selection: MemorySelection) {
    void run(async () => {
      const plan = await window.piPa.request({ type: 'memory.preview', selection }) as MemoryPlan
      if (plan.kind !== 'memory.plan') throw Error()
      show({ kind: 'preview', selection, plan })
    })
  }
  function confirm() {
    if (!dialog || !report) return
    void run(async () => {
      if (dialog.kind === 'compact') {
        await window.piPa.request({ type: 'conversation.compact', conversationId: dialog.chat.id, requestId: crypto.randomUUID() })
        setNotice(t('Сжатие поставлено в очередь. Результат появится в чате.', 'Compaction queued. The result will appear in the chat.'))
      } else {
        const value = await window.piPa.request(dialog.kind === 'vacuum' ? { type: 'memory.vacuum' } :
          { type: 'memory.clear', selection: dialog.selection, token: dialog.plan.token }) as MemoryResult
        if (value.kind !== 'memory.result') throw Error()
        setResult({ value, before: report, vacuum: dialog.kind === 'vacuum' })
      }
      show(undefined)
      await refresh()
    }, true)
  }

  return <main className="simple-screen chat-memory" ref={top} aria-busy={pending}>
    <header className="cm-line">
      <Button size="xs" variant="default" disabled={pending && !!report} onClick={onClose}>{t('Назад', 'Back')}</Button>
      <h1>{t('Память чатов', 'Chat storage')}</h1>
      <Button size="xs" variant="default" loading={pending} disabled={pending} onClick={() => void run(refresh)}>{t('Обновить', 'Refresh')}</Button>
    </header>
    <div className="cm-content">
      {report && <small>{t('Последний замер', 'Last measured')} · {date(report.time)}</small>}
      {pending && !dialog && <p role="status">{t('Обрабатываем данные…', 'Working…')}</p>}
      {failure && <p role="alert" className="error-text">{failure}</p>}
      {notice && <p role="status">{notice}</p>}
      {result && <Result {...result} after={report !== result.before ? report : undefined} />}
      {report && <fieldset disabled={pending}>
        <Inventory key={initialId} report={report} initialId={initialId} open={show} preview={preview} />
      </fieldset>}
    </div>
    {dialog && report && <Confirmation dialog={dialog} report={report} busy={pending} onConfirm={confirm} onCancel={() => { if (!pending) show(undefined) }} />}
  </main>
}
