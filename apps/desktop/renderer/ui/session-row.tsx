import {Icon} from './lucide'
/* Slot/menu surface and quiet button roles adapted from Orca da592e06… UI primitives; see THIRD_PARTY_NOTICES.md. */
import {Menu} from '@mantine/core'
import type {ReactNode} from 'react'
import {AttentionDot,StatusBadge,type StatusTone} from './status-badge'
import {ageLabel} from './session-order'
import {useInterfaceLocale} from '../locale-provider'

export type RowState={label:string;tone:StatusTone;unread?:string}
export const sessionCopy={
  ru:{actions:'Действия',pin:'Закрепить',unpin:'Открепить',archive:'Удалить из списка…',restore:'Вернуть',removed:'Архив сессий',
    cancel:'Отмена',confirm:'Убрать в архив',explain:'Сессия исчезнет из списка. Её можно вернуть из архива. История, схемы и рабочие файлы сохранятся.',
    cannot:'Сначала завершите, остановите или проверьте сеанс.',none:'В архиве пока ничего нет.'},
  en:{actions:'Actions',pin:'Pin',unpin:'Unpin',archive:'Remove from list…',restore:'Restore',removed:'Session archive',
    cancel:'Cancel',confirm:'Move to archive',explain:'This removes the session from the list. You can restore it later. History, definitions and workspace files are kept.',
    cannot:'Finish, stop or review the session first.',none:'No archived sessions.'},
} as const

export function SessionRow({id,title,reference,current,pinned,status,updatedAt,disabled,onSelect,onPin,onRename,onArchive,onMemory,archiveDisabled,children}:{
  onMemory?():void
  onRename?():void
  id?:string;title:string;reference?:string;current?:boolean;pinned?:boolean;status?:RowState;updatedAt?:string;disabled?:boolean;archiveDisabled?:boolean;
  onSelect():void;onPin?():void;onArchive?():void;children?:ReactNode
}){
  const {locale}=useInterfaceLocale(),copy=sessionCopy[locale]
  return <li className="pipa-session-row project-chat-row" data-chat-id={id} data-selected={current||undefined} data-tone={status?.tone} data-pinned={pinned||undefined}>
    <button type="button" className="pipa-session-target chat-button" aria-current={current?'true':undefined} onClick={onSelect} disabled={disabled}>
      <span className="pipa-row-dot" aria-hidden="true"/>
      <bdi>{title}</bdi>{reference&&<small className="pipa-run-reference">{reference}</small>}
    </button>
    <div className="pipa-row-meta" aria-label={status?.label}>
      {status&&<span className="pipa-row-state" title={status.label}><StatusBadge label={status.label} tone={status.tone}/></span>}
      {status?.unread&&<AttentionDot label={status.unread}/>}
      {pinned&&<span className="pipa-pin-mark" title={copy.unpin} aria-label={copy.unpin}><Icon name="pin" size={13}/></span>}
      {updatedAt&&<time dateTime={updatedAt} title={new Date(updatedAt).toLocaleString(locale)}>{ageLabel(updatedAt,locale)}</time>}
    </div>
    {children}
    {(onPin||onArchive||onMemory)&&<Menu position="bottom-end" offset={4} withinPortal transitionProps={{duration:0}}>
      <Menu.Target><button type="button" data-slot="dropdown-menu-trigger" className="pipa-quiet-action pipa-row-action"
        aria-label={copy.actions+': '+title} title={copy.actions} disabled={disabled}><Icon name="more" size={15}/></button></Menu.Target>
      <Menu.Dropdown className="pipa-menu-surface" data-slot="dropdown-menu-content">
        {onPin&&<Menu.Item onClick={onPin}>{pinned?copy.unpin:copy.pin}</Menu.Item>}
        {onRename&&<Menu.Item onClick={onRename}>{locale==='ru'?'Переименовать':'Rename'}</Menu.Item>}
        {onMemory&&<Menu.Item onClick={onMemory}>{locale==='ru'?'Память чата':'Chat storage'}</Menu.Item>}
        {onArchive&&<Menu.Item disabled={archiveDisabled} title={archiveDisabled?copy.cannot:undefined} onClick={onArchive}>{copy.archive}</Menu.Item>}
      </Menu.Dropdown>
    </Menu>}
  </li>
}
