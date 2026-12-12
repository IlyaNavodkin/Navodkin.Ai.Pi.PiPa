import { useEffect, useRef, useState } from 'react'
import { Button, Modal } from '@mantine/core'
import type { ChatRewindMode, ChatRewindPreview, ChatRewindResult } from '../../../packages/contracts/chat-rewind'
import type { Turn } from '../../../packages/contracts'
import { useInterfaceLocale } from './locale-provider'

const messages={
  ru:{title:'Вернуться к реплике', description:'Выбранный запрос, его ответ и всё после них исчезнут из активной истории и контекста Pi. Копия старой истории останется в профиле. Действия не повторяются.',
    count:(count:number)=>`Скрываемых записей чата: ${count}`, keep:'Без отката изменений', keepHint:'Файлы и уже выполненные действия останутся как есть.',
    restore:'С откатом изменений', restoreHint:'Восстановить подтверждённую версию файла перед выбранной репликой.',
    working:'Проверяем точку и файл…', previewError:'Не удалось получить подтверждённый предпросмотр.',
    apply:'Подтвердить возврат', check:'Проверить исход', applying:'Сверяем и применяем…', cancel:'Отмена', refresh:'Заново проверить',
    external:'Команды, браузер, MCP и внешние эффекты не откатываются.', available:'Поддерживаемое изменение:',
    none:'Нет изменённого поддерживаемого файла.', incomplete:'Нет полного снимка. Непрослеживаемые операции, новые файлы или несколько файлов не восстанавливаются.',
    conflict:'Файл изменился после действий Pi. Не перезаписываем его.', unsupported:'Файловая папка или защитный модуль не поддерживают безопасное восстановление.',
    recovery:'Сначала проверьте предыдущий файловый возврат.', unknown:'Ответ Core не получен. Проверьте исход того же запроса, прежде чем начинать другой.',
    done:'Возврат выполнен. Это тот же чат.', original:'Сохранённый оригинал:'},
  en:{title:'Rewind to this message', description:'The selected request, its reply and everything after them leave the active history and Pi context. The old history stays in the profile. Actions are not replayed.',
    count:(count:number)=>`Chat entries to archive: ${count}`, keep:'Keep file changes', keepHint:'Keep files and completed actions as they are.',
    restore:'Revert file changes', restoreHint:'Restore the verified file version from before the selected request.',
    working:'Checking the point and file…', previewError:'The preview could not be verified.', apply:'Confirm rewind', check:'Check result',
    applying:'Verifying and applying…', cancel:'Cancel', refresh:'Refresh preview',
    external:'Commands, browser actions, MCP and external effects are not undone.', available:'Supported change:',
    none:'There is no changed supported file.', incomplete:'The snapshot is incomplete. Untracked actions, new files, and changes to multiple files cannot be restored.',
    conflict:'The file changed after Pi worked on it. It will not be overwritten.',
    unsupported:'This directory or its protection helper does not support safe restoration.', recovery:'Review the previous file rewind first.',
    unknown:'No reply from Core. Check the same request before starting another.',
    done:'Rewind applied to this chat.', original:'Preserved original:'},
} as const

export function ChatRewindDialog({conversationId,turn,onClose,onApplied,onBusy}:{
  conversationId:string;turn:Pick<Turn,'id'|'message'>;onClose():void;
  onApplied(result:Extract<ChatRewindResult,{status:'applied'}>):void;onBusy(value:boolean):void
}) {
  const {locale}=useInterfaceLocale()
  const t=messages[locale]
  const [refresh,refetch]=useState(0)
  const [preview,setPreview]=useState<ChatRewindPreview>()
  const [mode,setMode]=useState<ChatRewindMode>()
  const [busy,setBusy]=useState(false)
  const [issue,setIssue]=useState<string>()
  const [error,setError]=useState<Extract<ChatRewindResult,{status:'refused'|'recovery'}>>()
  const [uncertain,setUncertain]=useState(false)
  const requestId=useRef<string>(undefined)
  const submitted=useRef(false)

  useEffect(()=>{
    let live=true
    setPreview(undefined);setMode(undefined);setIssue(undefined);setError(undefined);setUncertain(false);requestId.current=undefined
    void window.piPa.request({type:'conversation.rewind.preview',conversationId,turnId:turn.id}).then(result=>{
      if(!live)return
      if('kind' in result && result.kind==='chat_rewind_preview'&&result.conversationId===conversationId&&result.turnId===turn.id)setPreview(result)
      else setIssue(t.previewError)
    },failure=>{if(live)setIssue(failure instanceof Error?failure.message:t.previewError)})
    return ()=>{live=false}
  },[conversationId,turn.id,refresh,t.previewError])

  async function apply() {
    if(!preview||!mode||submitted.current||error||mode==='chat_and_files'&&preview.files.status!=='ready')return
    submitted.current=true;setBusy(true);onBusy(true)
    const id=requestId.current??crypto.randomUUID();requestId.current=id
    try{
      const value=await window.piPa.request({type:'conversation.rewind.apply',conversationId,previewId:preview.previewId,requestId:id,mode})
      if(!('kind' in value)||value.kind!=='chat_rewind_result')throw Error('Missing acknowledgement.')
      setUncertain(false)
      if(value.status==='applied'){onApplied(value);return}
      setError(value)
    }catch{setUncertain(true)}
    finally{submitted.current=false;setBusy(false);onBusy(false)}
  }

  return <Modal opened centered title={t.title} onClose={()=>{if(!submitted.current)onClose()}} size="lg" lockScroll={false}
    closeOnClickOutside={false} closeOnEscape={!busy} withCloseButton={!busy}>
    <div className="pipa-rewind-dialog">
      <blockquote>{turn.message.slice(0,240)}{turn.message.length>240?'…':''}</blockquote>
      <p>{t.description}</p>
      {!preview&&!issue&&<p role="status">{t.working}</p>}
      {issue&&<p role="alert" className="error-text">{issue}</p>}
      {preview&&<>
        <p className="pipa-rewind-count">{t.count(preview.removedCount)}</p>
        <fieldset className="pipa-rewind-options" disabled={busy||uncertain||Boolean(error)} aria-label={t.title}>
          <label data-picked={mode==='chat'}>
            <input type="radio" name="pipa-rewind-mode" checked={mode==='chat'} onChange={()=>setMode('chat')}/>
            <span><strong>{t.keep}</strong><small>{t.keepHint}</small></span>
          </label>
          <label data-picked={mode==='chat_and_files'} data-disabled={preview.files.status!=='ready'}>
            <input type="radio" name="pipa-rewind-mode" checked={mode==='chat_and_files'} disabled={preview.files.status!=='ready'}
              onChange={()=>setMode('chat_and_files')}/>
            <span><strong>{t.restore}</strong><small>{t.restoreHint}</small>
              {preview.files.status==='ready'?<small className="pipa-rewind-file">{t.available} <bdi>{preview.files.path}</bdi></small>:
                <small className={preview.files.status==='conflict'?'error-text':undefined}>{t[preview.files.status]}
                  {preview.files.path&&<> <bdi>{preview.files.path}</bdi></>}</small>}
            </span>
          </label>
        </fieldset>
        <p className="pipa-rewind-warning">{t.external}</p>
      </>}
      {busy&&<p role="status">{t.applying}</p>}
      {uncertain&&<p className="error-text" role="alert">{t.unknown}</p>}
      {error&&<p className="error-text" role="alert">{error.message}{error.recoveryPath&&<><br/>{t.original} <bdi>{error.recoveryPath}</bdi></>}</p>}
      <div className="pipa-rewind-actions">
        <Button type="button" className="button" variant="default" data-autofocus disabled={busy} onClick={onClose}>{t.cancel}</Button>
        {(issue||error?.status==='refused')&&<Button type="button" className="button" variant="default" disabled={busy} onClick={()=>refetch(n=>n+1)}>{t.refresh}</Button>}
        <Button type="button" className="button button-primary" disabled={!preview||!mode||busy||Boolean(error)} onClick={()=>{void apply()}}>
          {uncertain?t.check:t.apply}
        </Button>
      </div>
    </div>
  </Modal>
}

export const rewindNotice=(locale:'ru'|'en')=>messages[locale].done
