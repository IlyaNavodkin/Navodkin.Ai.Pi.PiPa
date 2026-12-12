import { memo } from 'react'
import type { AgentSettings, Turn } from '../../../../packages/contracts'
import { AssistantAvatar } from './bliss/AssistantAvatar'
import { getAssistantAppearance } from './bliss/appearance'
import type { AssistantAppearance } from './bliss/types'
import type { AssistantAvatarPhase } from './bliss/useAssistantAvatarMotion'

// Presentation only. Published agent settings and the persisted chat snapshot stay intact.
const colors = { fern: 'green', dusk: 'blue', clay: 'orange', iris: 'violet' } as const
const shapes = { initials: 'bean', orbit: 'round', grid: 'pixel', beam: 'kite' } as const
const pi: AssistantAppearance = { shape: 'bean', color: 'green', eyes: 'arc', mouth: 'dot' }

type Props = {
  name?: string
  avatar?: AgentSettings['avatar']
  tone?: AgentSettings['avatarTone']
  phase?: AssistantAvatarPhase
  appearance?: AssistantAppearance
  active: boolean
}

export function mascotAppearance({name,avatar,tone,appearance}: Omit<Props,'active'>): AssistantAppearance {
  if (appearance) return appearance
  const base = name ? getAssistantAppearance(name) : pi
  return {...base, shape:avatar?shapes[avatar]:base.shape, color:tone?colors[tone]:base.color}
}

export const Mascot = memo(function Mascot({phase='idle',active,...traits}: Props) {
  return <span className="pp-mascot" aria-hidden="true">
    <AssistantAvatar awake active={active} phase={phase} appearance={mascotAppearance(traits)}/>
  </span>
})

export function ReplyAuthor({turn,settings,active}: {turn:Turn;settings?:AgentSettings;active:boolean}) {
  const agent=turn.agentRevision
  const latest=turn.feed?.findLast(event=>event.kind==='text'||event.kind==='tool'||event.kind==='thinking')
  const phase=turn.status==='running' ? (latest?.kind==='text'?'answering':'thinking') : 'idle'
  return <div className="pp-reply-author">
    <Mascot name={agent?.name} avatar={settings?.avatar} tone={settings?.avatarTone} appearance={settings?.appearance} active={active} phase={phase}/>
    <strong dir="auto">{agent?.name??'Pi'}</strong>
    {agent&&<small>v{agent.number}</small>}
  </div>
}
