import {Modal} from '@mantine/core'
import {useInterfaceLocale} from '../locale-provider'
import {BrandLogo} from './brand'
import {Disclosure} from './surfaces'
import history from './releases.json'
import './about.css'

const headings:Record<string,[string,string]>={
  breaking:['Несовместимые изменения','Breaking changes'],feat:['Новое','New'],
  fix:['Исправления','Fixes'],perf:['Быстродействие','Performance'],
  refactor:['Улучшения','Improvements'],other:['Другие изменения','Other changes']
}
const releases=history as {version:string;date:string;groups:Record<string,{text:string;en?:string}[]>}[]

export function About({opened,onClose}:{opened:boolean;onClose:()=>void}){
  const ru=useInterfaceLocale().locale==='ru'
  const date=new Intl.DateTimeFormat(ru?'ru':'en',{dateStyle:'long',timeZone:'UTC'})
  return <Modal opened={opened} onClose={onClose} centered size="min(480px, 92vw)" lockScroll={false}
    title={ru?'О программе':'About Pi Pa'} closeButtonProps={{'aria-label':ru?'Закрыть':'Close'}}
    classNames={{content:'pp-about'}} transitionProps={{duration:0}}>
    <div className="pp-about-brand">
      <BrandLogo size={36}/>
      <div><strong>Pi Pa</strong><span>{ru?'Рабочая область для Pi':'Workspace for Pi'}</span></div>
      <bdi>v{releases[0].version}</bdi>
    </div>
    <h2>{ru?'История изменений':'Release history'}</h2>
    <div className="pp-releases">
      {releases.map(({version,date:day,groups},i)=><Disclosure key={version} open={i===0}
        label={<span className="pp-release-title">v{version}<time dateTime={day}>{date.format(new Date(day))}</time></span>}>
        {Object.entries(groups).map(([key,items])=><section key={key}>
          <h3>{headings[key][ru?0:1]}</h3>
          <ul>{items.map((item,index)=><li key={index}>{ru?item.text:item.en??item.text}</li>)}</ul>
        </section>)}
      </Disclosure>)}
    </div>
  </Modal>
}
