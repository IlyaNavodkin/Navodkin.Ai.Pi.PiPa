import type { AgentSettings } from './agent-config'
import { useInterfaceLocale } from '../locale-provider'
import { Mascot, mascotAppearance } from '../ui/mascot'
import { ASSISTANT_AVATAR_PALETTE } from '../ui/bliss/assistant-avatar-art'
import { ASSISTANT_SHAPES, ASSISTANT_COLORS, ASSISTANT_EYES, ASSISTANT_MOUTHS } from '../ui/bliss/types'

const groups = [
  ['shape','Форма','Shape',ASSISTANT_SHAPES,['Круг','Треугольник','Облако','Звезда','Пиксель','Подушка','Цветок','Капля','Боб','Ромб','Волна']],
  ['color','Цвет','Color',ASSISTANT_COLORS,['Персиковый','Голубой','Сиреневый','Лаймовый','Жёлтый','Розовый','Мятный','Бирюзовый','Индиго']],
  ['eyes','Глаза','Eyes',ASSISTANT_EYES,['Штрихи','Точки','Дуги','Искры','Квадраты','Зрачки']],
  ['mouth','Рот','Mouth',ASSISTANT_MOUTHS,['Улыбка','Смех','Ухмылка','Точка','Волна','Линия']],
] as const

export function MascotEditor({settings,onChange}:{settings:AgentSettings;onChange:(next:AgentSettings)=>void}) {
  const ru=useInterfaceLocale().locale==='ru'
  const appearance=mascotAppearance({...settings,tone:settings.avatarTone})
  return <section className="agent-editor-section mascot-editor">
    <div className="agent-editor-section-heading">
      <h3>{ru?'Маскот агента':'Agent mascot'}</h3>
      <button type="button" className="pipa-quiet-action" disabled={!settings.appearance}
        onClick={()=>onChange({...settings,appearance:undefined})}>{ru?'Сбросить':'Reset'}</button>
    </div>
    <div className="mascot-preview"><Mascot active appearance={appearance}/></div>
    {groups.map(([key,label,english,options,names])=><div key={key} role="group" aria-label={ru?label:english} className="mascot-options">
      <strong>{ru?label:english}</strong>
      {options.map((value,i)=>{
        const next={...appearance,[key]:value}
        const name=ru?names[i]:value
        return <button key={value} type="button" aria-label={name} title={name} aria-pressed={appearance[key]===value}
          onClick={()=>onChange({...settings,appearance:next})}>
          {key==='color'?<i style={{background:ASSISTANT_AVATAR_PALETTE[next.color][0]}}/>:<Mascot appearance={next} active={false}/>}
        </button>
      })}
    </div>)}
  </section>
}
