import { Menu } from '@mantine/core'
import type { Conversation } from '../../../../packages/contracts'
import { useInterfaceLocale } from '../locale-provider'
import { Icon } from './lucide'
import { StatusBadge, type StatusTone } from './status-badge'

type Summary = { tone: StatusTone; label: string }
export function SessionTitle({ current, chats, states, onSelect, disabled }: {
  current: Conversation
  chats: readonly Conversation[]
  states: ReadonlyMap<string, Summary>
  onSelect: (projectId:string, id:string) => void
  disabled: boolean
}) {
  const {locale}=useInterfaceLocale()
  const label=locale==='ru'?'Чаты проекта':'Project chats'
  const state=states.get(current.id)
  return <Menu withinPortal position="bottom" width="min(340px, 85vw)" returnFocus>
    <Menu.Target>
      <button className="pp-session-title" type="button" disabled={disabled}
        aria-label={label+' · '+current.title} title={state?.label}>
        <span className="pp-session-dot" data-tone={state?.tone} aria-hidden="true"/>
        <span className="pp-session-kind">{locale==='ru'?'Чат':'Chat'}</span>
        <bdi title={current.title}>{current.title}</bdi>
        <Icon name="chevron-down" size={14}/>
      </button>
    </Menu.Target>
    <Menu.Dropdown className="pipa-menu-surface pp-session-menu">
      <Menu.Label>{label}</Menu.Label>
      {chats.map(chat=>{
        const status=states.get(chat.id)
        return <Menu.Item key={chat.id} aria-current={current.id===chat.id?'page':undefined}
          onClick={()=>{if(chat.id!==current.id)onSelect(chat.projectId,chat.id)}}
          rightSection={current.id===chat.id?<Icon name="check"/>:null}>
          <bdi>{chat.title}</bdi>
          {status&&<StatusBadge tone={status.tone} label={status.label}/>}
        </Menu.Item>
      })}
    </Menu.Dropdown>
  </Menu>
}
