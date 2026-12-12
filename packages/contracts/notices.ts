// Renderer can configure channels but cannot submit notification text, arbitrary URLs or targets.
export interface NoticePrefs { inApp:boolean; system:boolean; sound:boolean; questions:boolean; completed:boolean; issues:boolean }
export const defaultNotices:NoticePrefs={inApp:true,system:true,sound:true,questions:true,completed:true,issues:true}
export function validNoticePrefs(v:unknown):v is NoticePrefs{
  return !!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===Object.keys(defaultNotices).length&&
    Object.keys(defaultNotices).every(k=>Object.hasOwn(v,k)&&typeof (v as Record<string,unknown>)[k]==='boolean')
}
export type WorkspaceNotice={eventId:string;projectId:string;targetId:string;scope:'chat'|'run';kind:'questions'|'completed'|'issues'}
export type NoticePresentation={notice:WorkspaceNotice;action:'sound'|'show'|'open'|'failed'}
export function noticeLabel({scope,kind}:WorkspaceNotice,locale:'ru'|'en'){
  const chat=scope==='chat',ru=locale==='ru'
  if(kind==='questions')return ru?(chat?'Агент ждёт ответа':'Нужно согласовать шаг'):(chat?'Agent needs an answer':'Step needs approval')
  if(kind==='completed')return ru?(chat?'Ответ готов':'Воркфлоу завершён'):(chat?'Reply ready':'Workflow completed')
  return ru?(chat?'Проверьте состояние чата':'Проверьте запуск'):(chat?'Check chat status':'Check workflow status')
}
export class NoticeQueue{
  private seen=new Set<string>()
  private waiting:WorkspaceNotice[]=[]
  private preferences?:NoticePrefs
  constructor(private readonly present:(n:WorkspaceNotice,prefs:NoticePrefs)=>void){}
  configure(prefs:NoticePrefs){
    if(!validNoticePrefs(prefs))return
    this.preferences={...prefs}
    const pending=this.waiting.splice(0)
    for(const item of pending)this.deliver(item)
  }
  receive(n:WorkspaceNotice){
    const key=[n.scope,n.kind,n.targetId,n.eventId].join(':')
    if(this.seen.has(key))return
    this.seen.add(key);if(this.seen.size>1024)this.seen.delete(this.seen.values().next().value!)
    if(!this.preferences){this.waiting.push(n);if(this.waiting.length>32)this.waiting.shift();return}
    this.deliver(n)
  }
  private deliver(n:WorkspaceNotice){
    const p=this.preferences
    if(p?.[n.kind]&&(p.inApp||p.system||p.sound))this.present(n,p)
  }
}
