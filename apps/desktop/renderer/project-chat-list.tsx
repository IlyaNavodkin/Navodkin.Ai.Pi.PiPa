import { Dialog, DialogActions, DialogSelect } from './ui/dialog'
import { Icon } from './ui/lucide'
import { useEffect, useRef, useState } from 'react'
import { Button, TextInput } from '@mantine/core'
import type { Conversation, Project } from '../../../packages/contracts'
import { MAX_CHAT_GROUP_NAME_LENGTH, MAX_CHAT_GROUPS_PER_PROJECT, normalizeChatGroupName,
  type ChatGroup, type ChatGroupRequest, type ChatGroupState } from '../../../packages/contracts/chat-groups'
import { useInterfaceLocale } from './locale-provider'
import { SessionRow,type RowState } from './ui/session-row'
import type {ShelfEntry} from '../../../packages/contracts/workspace-shelf'
import {shelfKey} from './ui/session-order'
import './project-chat-list.css'

const messages = {
  ru: { newGroup: 'Новая группа', groupName: 'Название группы', rename: 'Переименовать группу',
    renameNamed: (name: string) => `Переименовать группу «${name}»`, move: 'Переместить чат',
    moveNamed: (name: string) => `Переместить чат «${name}»`, destination: 'Группа назначения', ungrouped: 'Без группы',
    create: 'Создать группу', save: 'Сохранить', moveSubmit: 'Переместить', cancel: 'Отмена',
    loadFailed: 'Не удалось загрузить группы чатов.', mutationFailed: 'Не удалось изменить группы. Закройте окно и повторите.',
    retry: 'Обновить группы' },
  en: { newGroup: 'New group', groupName: 'Group name', rename: 'Rename group',
    renameNamed: (name: string) => `Rename group “${name}”`, move: 'Move chat',
    moveNamed: (name: string) => `Move chat “${name}”`, destination: 'Destination group', ungrouped: 'No group',
    create: 'Create group', save: 'Save', moveSubmit: 'Move', cancel: 'Cancel',
    loadFailed: 'Could not load chat groups.', mutationFailed: 'Could not change the groups. Close this dialog and try again.',
    retry: 'Refresh groups' },
}

type Dialog = { kind: 'create' } | { kind: 'rename'; group: ChatGroup } |
  { kind: 'move'; chat: Conversation; groupId: string | null; version: number }
type Mutation = Exclude<ChatGroupRequest, { type: 'chat.group.list' }>
type DraftMutation = Omit<Extract<Mutation, { type: 'chat.group.create' }>, 'requestId'> |
  Omit<Extract<Mutation, { type: 'chat.group.rename' }>, 'requestId'> |
  Omit<Extract<Mutation, { type: 'chat.group.move' }>, 'requestId'>

export type ChatRowPresentation=RowState

interface Props {
  project: Project
  conversations: Conversation[]
  attention?: ReadonlyMap<string, ChatRowPresentation>
  currentChatId?: string
  disabled: boolean
  onSelectChat(chatId: string): void
  onRename(chat: Conversation): void
  onMemory?(id:string):void
  shelf: ReadonlyMap<string,ShelfEntry>
  onShelf(chat: Conversation, action: 'pin'|'unpin'|'delete'): void
}

async function loadGroups(projectId: string): Promise<ChatGroupState> {
  const state = await window.piPa.request({ type: 'chat.group.list', projectId })
  if (!('kind' in state) || state.kind !== 'chat_groups' || state.projectId !== projectId) throw new Error('Unexpected chat group list')
  return state
}

export function ProjectChatList({ project, conversations, attention, currentChatId, disabled, onSelectChat, shelf, onShelf, onRename,onMemory }: Props) {
  const { locale, text: { sidebar } } = useInterfaceLocale()
  const labels = messages[locale]
  const [groups, setGroups] = useState<ChatGroupState>()
  const [readFailed, setReadFailed] = useState(false)
  const [refresh, reload] = useState(0)
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())
  const [dialog, setDialog] = useState<Dialog>()
  const [open, setOpen] = useState(false)
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const pending = useRef(false)
  const outgoing = useRef<{ payload: string; id: string } | undefined>(undefined)
  const list = useRef<HTMLUListElement>(null)

  useEffect(() => {
    let active = true
    setReadFailed(false)
    void loadGroups(project.id).then(result => { if (active) setGroups(result) }, () => { if (active) setReadFailed(true) })
    return () => { active = false }
  }, [project.id, refresh])

  const activeGroup = groups?.placements.find(item => item.conversationId === currentChatId)?.groupId
  useEffect(() => {
    if (activeGroup) expand(activeGroup)
  }, [activeGroup, currentChatId])

  const names = groups?.groups ?? []
  const placementByChat = new Map(groups?.placements.map(placement => [placement.conversationId, placement]))
  const pinned=conversations.filter(chat=>shelf.get(shelfKey('chat',chat.id))?.pinned)
  const chatsByGroup = new Map<string | null, Conversation[]>()
  for (const chat of conversations) {
    if(shelf.get(shelfKey('chat',chat.id))?.pinned)continue
    const groupId = placementByChat.get(chat.id)?.groupId ?? null
    const items = chatsByGroup.get(groupId) ?? []
    items.push(chat)
    chatsByGroup.set(groupId, items)
  }

  function expand(id: string) {
    setCollapsed(previous => {
      if (!previous.has(id)) return previous
      const next = new Set(previous)
      next.delete(id)
      return next
    })
  }

  function start(next: Dialog) {
    outgoing.current = undefined
    setError(false)
    setInput(next.kind === 'rename' ? next.group.name : next.kind === 'move' ? next.groupId ?? '' : '')
    setDialog(next)
    setOpen(true)
  }

  function draft(): DraftMutation | undefined {
    if (!dialog) return
    const projectId = project.id
    if (dialog.kind === 'move') {
      return { type: 'chat.group.move', projectId, conversationId: dialog.chat.id, groupId: input || null, expectedVersion: dialog.version }
    }
    const name = normalizeChatGroupName(input)
    if (!name) return
    return dialog.kind === 'create' ? { type: 'chat.group.create', projectId, name } :
      { type: 'chat.group.rename', projectId, groupId: dialog.group.id, name, expectedVersion: dialog.group.version }
  }

  async function save() {
    if (disabled || pending.current) return
    const command = draft()
    if (!command) return
    const payload = JSON.stringify(command)
    if (outgoing.current?.payload !== payload) outgoing.current = { payload, id: crypto.randomUUID() }
    pending.current = true
    setBusy(true)
    setError(false)
    try {
      const result = await window.piPa.request({ ...command, requestId: outgoing.current.id })
      const expected = command.type === 'chat.group.move' ? 'chat_group_placement' : 'chat_group'
      if (!('kind' in result) || result.kind !== expected) throw new Error('Unexpected chat group result')
      setGroups(await loadGroups(project.id))
      if (command.type === 'chat.group.move' && command.groupId) expand(command.groupId)
      setOpen(false)
    } catch {
      setError(true)
      try { setGroups(await loadGroups(project.id)) }
      catch { setReadFailed(true) }
    }
    finally { pending.current = false; setBusy(false) }
  }

  function renderChat(chat: Conversation) {
    const placement = placementByChat.get(chat.id)
    const status = attention?.get(chat.id)
    const info=shelf.get(shelfKey('chat',chat.id))
    const managed=Boolean(chat.managedSubagentId||chat.managedWorkflowRunId)
    return <SessionRow key={chat.id} id={chat.id} title={chat.title} current={chat.id===currentChatId}
      pinned={info?.pinned} status={status} updatedAt={info?.updatedAt} disabled={disabled} onSelect={()=>onSelectChat(chat.id)}
      onPin={!managed?()=>onShelf(chat,info?.pinned?'unpin':'pin'):undefined}
      onRename={!managed?()=>onRename(chat):undefined}
      onMemory={onMemory?()=>onMemory(chat.id):undefined}
      deleteDisabled={Boolean(chat.runtimeBlocked||chat.rewindRecovery)||status?.tone==='active'||status?.tone==='waiting'}
      onDelete={!managed?()=>onShelf(chat,'delete'):undefined}>
      {names.length>0&&<Button className="button button-small button-quiet chat-group-icon" variant="default" disabled={disabled||readFailed}
        aria-label={labels.moveNamed(chat.title)} title={labels.moveNamed(chat.title)}
        onClick={()=>start({kind:'move',chat,groupId:placement?.groupId??null,version:placement?.version??0})}>
        <Icon name="folder-input" size={15}/>
      </Button>}
    </SessionRow>
  }

  return <>
    <div className="chat-group-toolbar">
      <Button className="button button-small button-quiet" variant="default" leftSection={<span aria-hidden="true">＋</span>}
        disabled={disabled || !groups || readFailed || names.length >= MAX_CHAT_GROUPS_PER_PROJECT} onClick={() => start({ kind: 'create' })}>
        {labels.newGroup}
      </Button>
      {readFailed && <><p className="sidebar-empty" role="alert">{labels.loadFailed}</p>
        <Button className="button button-small button-quiet" variant="default" disabled={disabled} onClick={() => reload(value => value + 1)}>
          {labels.retry}
        </Button></>}
    </div>
    <ul className="chat-list project-chat-list" ref={list} aria-label={sidebar.projectChats(project.title)}>
      {pinned.map(renderChat)}
      {names.map(group => {
        const expanded = !collapsed.has(group.id)
        return <li key={group.id}>
          <div className="project-chat-row">
            <button type="button" className="chat-button chat-group-heading" aria-expanded={expanded}
              aria-controls={`chat-group-${group.id}`} title={group.name} onClick={() => {
                if (expanded) setCollapsed(previous => new Set([...previous, group.id]))
                else expand(group.id)
              }}>
              <span className="row-icon" aria-hidden="true"><Icon name={expanded?'chevron-down':'chevron-right'} size={14}/></span><span>{group.name}</span>
            </button>
            <Button className="button button-small button-quiet chat-group-icon" variant="default" disabled={disabled || readFailed}
              aria-label={labels.renameNamed(group.name)} title={labels.renameNamed(group.name)} onClick={() => start({ kind: 'rename', group })}>
              <Icon name="write" size={14}/>
            </Button>
          </div>
          <ul className="chat-list chat-group-members" id={`chat-group-${group.id}`} aria-label={group.name} hidden={!expanded}>
            {chatsByGroup.get(group.id)?.map(renderChat)}
          </ul>
        </li>
      })}
      {chatsByGroup.get(null)?.map(renderChat)}
    </ul>
    {dialog && <Dialog opened={open} busy={busy} icon={dialog.kind === 'move' ? 'folder-input' : 'folder'}
      title={dialog.kind === 'create' ? labels.newGroup : dialog.kind === 'rename' ? labels.rename : labels.move}
      onClose={() => { if (!pending.current) setOpen(false) }}
      returnFocus={dialog.kind !== 'move'} onExitTransitionEnd={() => {
        if (dialog.kind === 'move') list.current?.querySelector<HTMLButtonElement>(`[data-chat-id="${CSS.escape(dialog.chat.id)}"] .chat-button`)?.focus()
        setDialog(undefined)
      }}>
      <form className="chat-group-form" onSubmit={event => { event.preventDefault(); void save() }}>
        {dialog.kind === 'move' && <div className="pp-dialog-context"><Icon name="chat" size={15} /><bdi title={dialog.chat.title}>{dialog.chat.title}</bdi></div>}
        {dialog.kind === 'move' ? <DialogSelect data-autofocus label={labels.destination} value={input} disabled={busy}
          data={[{ value: '', label: labels.ungrouped }, ...names.map(group => ({ value: group.id, label: group.name }))]}
          onChange={event => setInput(event.currentTarget.value)} /> :
          <TextInput spellCheck={true} data-autofocus label={labels.groupName} value={input} maxLength={MAX_CHAT_GROUP_NAME_LENGTH} disabled={busy}
            onChange={event => setInput(event.currentTarget.value)} />}
        {error && <p className="error-text" role="alert">{labels.mutationFailed}</p>}
        <DialogActions>
          <Button className="button" variant="default" type="button" disabled={busy} onClick={() => setOpen(false)}>{labels.cancel}</Button>
          <Button className="button button-primary" type="submit" disabled={disabled || busy || !draft() ||
            (dialog.kind === 'move' && (input || null) === dialog.groupId)}>
            {dialog.kind === 'create' ? labels.create : dialog.kind === 'rename' ? labels.save : labels.moveSubmit}
          </Button>
        </DialogActions>
      </form>
    </Dialog>}
  </>
}
