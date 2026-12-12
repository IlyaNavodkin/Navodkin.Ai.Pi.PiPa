import type { CSSProperties, Ref } from 'react'
import type { ChatMessages } from '../chat-messages'
import { Icon } from './lucide'
import './thinking-slider.css'

type Labels = ChatMessages['settings']
type Level = keyof Labels['levels']

interface Props {
  inputRef: Ref<HTMLInputElement>
  levels: Level[]
  value: string
  labels: Labels
  modelName: string
  expanded: boolean
  disabled: boolean
  onToggle(): void
  onChange(level: Level): void
}

export function ThinkingSlider({inputRef,levels,value,labels,modelName,expanded,disabled,onToggle,onChange}:Props) {
  const max=levels.length-1
  const index=Math.max(0,levels.findIndex(level=>level===value))
  const level=levels[index]
  const label=labels.levels[level]
  const intensity=level==='off'||level==='default'?0:index/max
  const style={
    '--position-number':max?index/max:0,
    '--strength':intensity,
    '--period':(7-4*intensity)+'s',
  } as CSSProperties

  return <div className="pp-depth" style={style}>
    <div className="pp-depth-head">
      <Icon name="zap" size={17}/>
      <div>
        <strong>{label}</strong>
        <button type="button" className="pp-depth-model" aria-expanded={expanded} onClick={onToggle}>
          <bdi>{modelName}</bdi><Icon name={expanded?'chevron-down':'chevron-right'} size={13}/>
        </button>
      </div>
      <button type="button" className="dock-icon" aria-label={labels.levels.default} title={labels.levels.default}
        disabled={disabled||value==='default'} onClick={()=>onChange('default')}><Icon name="rotate-ccw"/></button>
    </div>
    <div className="pp-depth-track" data-disabled={disabled||!max}>
      <div className="pp-depth-fill" aria-hidden="true">
        {Array.from({length:Math.floor(20*intensity)},(_,i)=>
          <i key={i} style={{left:(4+i*4.6)+'%',top:(12+(i*37)%58)+'%',animationDelay:(-i*.43)+'s'}}/>)}
      </div>
      <div className="pp-depth-ticks" aria-hidden="true">{levels.map(step=><i key={step}/>)}</div>
      <div className="pp-depth-thumb" aria-hidden="true"><i/></div>
      <input ref={inputRef} type="range" min={0} max={max} step={1} value={index} disabled={disabled||!max}
        aria-label={labels.thinking} aria-valuetext={label} data-level={level}
        onChange={event=>onChange(levels[event.currentTarget.valueAsNumber])}/>
    </div>
  </div>
}
