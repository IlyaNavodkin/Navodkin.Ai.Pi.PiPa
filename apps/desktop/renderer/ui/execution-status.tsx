import {useEffect,useState} from 'react'
import type {PiExecutionStatus} from '../../../../packages/contracts/activity-display'

export function executionCaption(status:PiExecutionStatus,toolCaption:string,ru:boolean){
  const captions={
    preparing:ru?'Подготавливает ответ…':'Preparing a reply…',
    model:ru?'Ожидает модель…':'Waiting for the model…',
    thinking:ru?'Pi размышляет…':'Pi is thinking…',
    writing:ru?'Пишет ответ…':'Writing…',
    tool:toolCaption,
    compacting:ru?'Pi сжимает контекст…':'Pi is compacting context…',
    retrying:ru?'Повторяет запрос…':'Retrying the request…',
    waiting_user:ru?'Ждёт ответа':'Waiting for you',
    finishing:ru?'Завершает работу…':'Finishing…',
  }
  const retry=status.retry
  return captions[status.phase]+(retry?` · ${ru?'попытка':'attempt'} ${retry.attempt}/${retry.maxAttempts}`:'')
}

function duration(ms:number){
  const seconds=Math.max(0,Math.floor(ms/1000)),minutes=Math.floor(seconds/60),hours=Math.floor(minutes/60)
  return [ ...(hours?[String(hours)]:[]),String(minutes%60).padStart(2,'0'),String(seconds%60).padStart(2,'0') ].join(':')
}

export function ExecutionDetails({status,locale}:{status:PiExecutionStatus;locale:'ru'|'en'}){
  const [now,setNow]=useState(Date.now)
  useEffect(()=>{
    setNow(Date.now())
    const timer=setInterval(()=>setNow(Date.now()),1000)
    return ()=>clearInterval(timer)
  },[status.phaseStartedAt])
  const ru=locale==='ru',remaining=(status.retry?.delayMs??0)-(now-status.phaseStartedAt)
  return <>
    <span className="pp-execution-time" role="timer" aria-live="off">
      {remaining>0?(ru?'Повтор через ':'Retry in ')+duration(remaining):
        (ru?'Длительность этапа ':'Phase duration ')+duration(now-status.phaseStartedAt)}
    </span>
    {status.checking&&<span className="pp-execution-warning" role="status">{ru?'Проверяем связь с Pi…':'Checking Pi connection…'}</span>}
    {status.slow&&!status.checking&&<span className="pp-execution-warning" role="status">
      {ru?'Pi на связи. Последняя активность: ':'Pi is responsive. Last activity: '}
      {new Date(status.lastProgressAt).toLocaleTimeString(locale,{hour:'2-digit',minute:'2-digit',second:'2-digit'})}
    </span>}
  </>
}
