import {join} from 'node:path'
import {Notification,type BrowserWindow} from 'electron'
import {NoticeQueue,noticeLabel,type NoticePresentation,type WorkspaceNotice} from '../../../packages/contracts/notices'

/** Runs in the main process even while the renderer is background-throttled or the window is minimized. */
export function nativeNotices(window:BrowserWindow,locale:()=>'ru'|'en',fault:(projectId:string)=>void){
  const shown=new Set<Notification>()
  const lastSound=new Map<WorkspaceNotice['kind'],number>()
  const send=(notice:WorkspaceNotice,action:NoticePresentation['action'])=>{
    if(!window.isDestroyed()&&!window.webContents.isDestroyed())window.webContents.send('pipa:notice',{notice,action})
  }
  const queue=new NoticeQueue((notice,prefs)=>{
    if(window.isDestroyed())return
    if(prefs.inApp)send(notice,'show')
    if(prefs.sound && Date.now()-(lastSound.get(notice.kind)??0)>=900){
      lastSound.set(notice.kind,Date.now())
      send(notice,'sound')
    }
    if(!prefs.system)return
    const failed=()=>{fault(notice.projectId);if(prefs.inApp)send(notice,'failed')}
    try{
      if(!Notification.isSupported()){failed();return}
      const notification=new Notification({title:'Pi Pa',icon:join(__dirname,'../renderer/pi-pa.png'),body:noticeLabel(notice,locale()),silent:true})
      if(shown.size>=24){const oldest=shown.values().next().value;oldest?.close();if(oldest)shown.delete(oldest)}
      shown.add(notification)
      notification.once('failed',()=>{shown.delete(notification);failed()})
      notification.once('close',()=>shown.delete(notification))
      notification.once('click',()=>{
        shown.delete(notification)
        if(window.isDestroyed())return
        if(window.isMinimized())window.restore()
        window.show();window.focus();send(notice,'open')
      })
      notification.show()
    }catch{failed()}
  })
  window.once('closed',()=>{for(const notification of shown)notification.close();shown.clear()})
  return queue
}
