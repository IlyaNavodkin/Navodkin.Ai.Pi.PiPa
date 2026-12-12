import {randomUUID,createHash} from 'node:crypto'
import {statSync} from 'node:fs'
import {Worker} from 'node:worker_threads'
import {join} from 'node:path'
import type {DatabaseSync} from 'node:sqlite'
import type {PiModel} from '../contracts'
import type {ChatStorage,MemoryObject,MemoryPlan,MemoryResult,MemorySelection,StorageReport} from '../contracts/chat-memory'
import {MAX_PROFILE_CAPTURE_BYTES,MAX_PROFILE_CAPTURE_COUNT,MAX_CAPTURES_PER_TURN} from './browser-captures'
import {clearHistory,historyBlock,sessionIds} from './chat-memory-history'
import {disk,scanProfile,reconcile,stage,transcripts,type Transcript} from './chat-memory-files'
import {RequestError} from './request-error'
import {verifyTranscriptCwd} from '../pi-adapter/src'

type Busy=(id:string)=>boolean
type Inventory={chat:ChatStorage;files:Transcript[];revision:number}
const limits={maxBytes:MAX_PROFILE_CAPTURE_BYTES,maxCount:MAX_PROFILE_CAPTURE_COUNT,maxPerTurn:MAX_CAPTURES_PER_TURN}
const digest=(data:unknown)=>createHash('sha256').update(JSON.stringify(data)).digest('hex')
const bytes=(items:MemoryObject[])=>items.reduce((sum,o)=>sum+o.bytes,0)
const result=(outcome:MemoryResult['outcome'],rows:MemoryResult['rows']=[]):MemoryResult=>({
  kind:'memory.result',outcome,rows,bytes:rows.reduce((sum,row)=>sum+row.bytes,0)
})

// Logical payload sizes, excluding indexes, unused pages, and shared profile data.
// Scan the events table once even for a profile with many conversations.
const messageStats=`WITH payload AS (
  SELECT conversation_id AS id,id AS turn_id,
    octet_length(message)+octet_length(text)+octet_length(coalesce(error,''))+
    octet_length(annotations)+octet_length(coalesce(activity,''))+octet_length(file_attachments) AS n,
    0 AS seq FROM turns
  UNION ALL SELECT t.conversation_id,NULL,octet_length(e.data),e.seq FROM events e JOIN turns t ON t.id=e.turn_id
  UNION ALL SELECT t.conversation_id,NULL,octet_length(f.data),f.seq FROM chat_feed f JOIN turns t ON t.id=f.turn_id
  UNION ALL SELECT t.conversation_id,NULL,octet_length(b.files),0 FROM chat_turn_boundaries b JOIN turns t ON t.id=b.turn_id
  UNION ALL SELECT t.conversation_id,NULL,octet_length(coalesce(d.sources,''))+octet_length(coalesce(d.baseline,'')),0
    FROM workflow_turn_details d JOIN turns t ON t.id=d.turn_id
  UNION ALL SELECT conversation_id,NULL,octet_length(data),seq FROM events WHERE type='conversation.mode_changed'
) SELECT id,sum(n) AS bytes,count(turn_id) AS messages,max(seq) AS revision FROM payload GROUP BY id`

export class ChatMemory{
  private readonly previews=new Map<string,{hash:string;expires:number}>()
  private readonly pending:Set<string>
  constructor(private db:DatabaseSync,private profile:string,private transaction:<T>(fn:()=>T)=>T,reader=false){
    this.pending=reader?new Set():reconcile(db,profile)
  }
  unresolved(id:string){return this.pending.has(id)}
  private totals(){
    const row=this.db.prepare('SELECT count(*) AS n,coalesce(sum(length(png)),0) AS size FROM browser_captures').get()!
    return {...limits,count:Number(row.n),bytes:Number(row.size)}
  }
  private turnCount(id:string){
    return Number(this.db.prepare(`SELECT count(*) AS n FROM browser_captures WHERE turn_id IN
      (SELECT id FROM turns WHERE conversation_id=? AND status='running')`).get(id)!.n)
  }
  quota(id:string){return {...this.totals(),turnCaptures:this.turnCount(id),lowDisk:disk(this.profile).lowDisk}}

  private inventory(busy:Busy,models:PiModel[],selected?:Set<string>){
    const db=this.db
    const stats=new Map(db.prepare(messageStats).all().map(row=>[String(row.id),row]))
    const chats=new Map<string,Inventory>()
    for(const c of db.prepare(`SELECT c.id,c.title,c.project_id,p.title AS project,s.touched,c.managed_workflow_run_id,
      coalesce(json_extract(c.applied_config,'$.model'),json_extract(c.config,'$.model')) AS model,
      EXISTS(SELECT 1 FROM subagent_runs WHERE child_conversation_id=c.id) AS child,
      EXISTS(SELECT 1 FROM turns WHERE conversation_id=c.id AND status IN ('queued','running','cancelling')) AS active,
      EXISTS(SELECT 1 FROM turns WHERE conversation_id=c.id AND status='succeeded' AND operation IS NULL AND input_mode IS NULL) AS completed
      FROM conversations c JOIN projects p ON p.id=c.project_id LEFT JOIN workspace_shelf s ON s.id=c.id AND s.kind='chat'
      WHERE COALESCE(s.deleted,0)=0 ORDER BY c.id`).all()){
      const id=String(c.id)
      if(selected&&!selected.has(id))continue
      const stat=stats.get(id),active=!!c.active||busy(id)
      const managed=!!c.managed_workflow_run_id||!!c.child
      const objects:MemoryObject[]=[]
      let files:Transcript[]=[],block=historyBlock(db,id)
      try{
        files=transcripts(this.profile,sessionIds(db,id))
        for(const f of files)objects.push({kind:'session',id:digest([id,f.dir,f.name]),bytes:f.size,date:f.date,label:'Pi · '+f.name})
      }catch{block='Не удалось подтвердить содержимое каталога Pi.'}
      if(this.pending.has(id))block='Нужна сверка файлов после прерванной очистки.'
      const usage=db.prepare(`SELECT json_extract(activity,'$.usage.lastInput.tokens') AS tokens,
        json_extract(activity,'$.usage.lastInput.modelId') AS model FROM turns WHERE conversation_id=?
        AND NOT EXISTS(SELECT 1 FROM chat_archived_turns WHERE turn_id=turns.id)
        AND (json_extract(activity,'$.usage.lastInput.tokens') IS NOT NULL OR (operation='compact' AND status='succeeded'))
        ORDER BY rowid DESC LIMIT 1`).get(id)
      const model=models.find(m=>m.id===(c.model&&c.model!=='default'?c.model:usage?.model))
      const chat:ChatStorage={id,title:String(c.title),projectId:String(c.project_id),project:String(c.project),
        updated:String(c.touched??''),bytes:0,messageBytes:Number(stat?.bytes??0),messages:Number(stat?.messages??0),
        objects,busy:active||managed,historyBlock:block,compact:!active&&!managed&&!block&&!!c.completed,
        turnCaptures:this.turnCount(id),limit:model?.contextWindow,
        tokens:model&&model.id===usage?.model&&typeof usage?.tokens==='number'?usage.tokens:undefined}
      chats.set(id,{chat,files,revision:Number(stat?.revision??0)})
    }
    for(const o of db.prepare(`WITH dates AS (SELECT turn_id,json_extract(data,'$.imageCreatedAt') AS created FROM events WHERE type='turn.queued')
      SELECT conversation_id,id,width,height,created_at AS date,length(png) AS n,'capture' AS kind FROM browser_captures
      UNION ALL SELECT t.conversation_id,t.id,i.width,i.height,
        coalesce(d.created,(SELECT min(observed) FROM usage_observations WHERE turn=t.id)),length(i.png),'image'
        FROM chat_images i JOIN turns t ON t.id=i.turn_id LEFT JOIN dates d ON d.turn_id=t.id ORDER BY id`).all()){
      const item=chats.get(String(o.conversation_id))
      if(!item)continue
      item.chat.objects.push({id:String(o.id),bytes:Number(o.n),label:o.width+' × '+o.height+' · PNG',
        kind:o.kind==='image'?'image':'capture',date:o.date?new Date(o.date as string|number).toISOString():''})
    }
    // A blob shared by several artifacts remains in the shared part of the profile.
    for(const a of db.prepare(`SELECT a.id,a.created_at,t.conversation_id,b.size_bytes FROM artifacts a JOIN turns t ON t.id=a.turn_id
      JOIN artifact_blobs b ON b.sha256=a.sha256 WHERE a.sha256 IN
      (SELECT sha256 FROM artifacts GROUP BY sha256 HAVING count(*)=1) ORDER BY a.id`).all()){
      chats.get(String(a.conversation_id))?.chat.objects.push({id:String(a.id),kind:'artifact',date:String(a.created_at),bytes:Number(a.size_bytes),label:'Workflow · '+String(a.id).slice(0,8)})
    }
    for(const {chat} of chats.values())chat.bytes=chat.messageBytes+bytes(chat.objects)
    return chats
  }

  async backgroundReport(busy:Busy,models:PiModel[]):Promise<StorageReport>{
    // The source-only loader has no compiled worker entry. Production Electron
    // runs the profile walk and SQL aggregates on a read-only worker connection.
    if(!__filename.endsWith('.js'))return this.report(busy,models)
    const data=await new Promise<StorageReport>((resolve,reject)=>{
      const thread=new Worker(join(__dirname,'chat-memory-reader.js'),{workerData:{profile:this.profile,models}})
      thread.once('message',resolve)
      thread.once('error',reject)
      thread.once('exit',()=>reject(new RequestError('Не удалось измерить память чатов.')))
    })
    for(const chat of data.chats){
      chat.busy||=busy(chat.id)
      if(chat.busy)chat.compact=false
      if(this.pending.has(chat.id))chat.historyBlock='Требуется сверка файлов сессии Pi.'
    }
    if(this.pending.size)data.warnings.push('Требуется сверка файлов сессии Pi после прерывания очистки.')
    return data
  }

  async report(busy:Busy,models:PiModel[]):Promise<StorageReport>{
    const profile=await scanProfile(this.profile)
    const page=(name:string)=>Number(this.db.prepare('PRAGMA '+name).get()![name])
    const chats=[...this.inventory(busy,models).values()].map(row=>row.chat)
    if(this.pending.size)profile.warnings.push('Требуется сверка файлов сессии Pi после прерывания очистки.')
    return {kind:'memory.report',time:new Date().toISOString(),...profile,...disk(this.profile),
      reusableBytes:page('freelist_count')*page('page_size'),ramBytes:process.memoryUsage().rss,processes:1,quota:this.totals(),chats}
  }

  private prepare(selection:MemorySelection,busy:Busy){
    if(selection.mode==='delete-chat'&&selection.chatIds.length!==1)throw new Error('Choose a single chat')
    const items=this.inventory(busy,[],new Set(selection.chatIds)),ids=new Set(selection.objectIds)
    const history=selection.mode!=='attachments'
    const rows=selection.chatIds.map(id=>{
      const item=items.get(id)
      if(!item)return {id,count:0,bytes:0,skipped:'Чат не найден.'}
      const {chat}=item
      const skipped=chat.busy?'Чат занят или управляется схемой.':history?chat.historyBlock:undefined
      const chosen=chat.objects.filter(o=>o.kind!=='artifact'&&(history||((o.kind==='image'||o.kind==='capture')&&ids.has(o.id))))
      const count=Number(selection.mode==='delete-chat')+chosen.length+(history?chat.messages:0)
      if(skipped||!count)return {id,count:0,bytes:0,skipped:skipped||'Нет подходящих данных.'}
      return {id,count,bytes:bytes(chosen)+(history?chat.messageBytes:0)}
    })
    return {rows,items,hash:digest([selection,[...items.values()],rows])}
  }

  preview(selection:MemorySelection,busy:Busy):MemoryPlan{
    const {rows,hash}=this.prepare(selection,busy),token=randomUUID()
    if(this.previews.size>=20)this.previews.delete(this.previews.keys().next().value!)
    this.previews.set(token,{hash,expires:Date.now()+5*60_000})
    return {kind:'memory.plan',token,rows,count:rows.reduce((n,r)=>n+r.count,0),bytes:rows.reduce((n,r)=>n+r.bytes,0)}
  }

  async clear(selection:MemorySelection,token:string,busy:Busy,retire:(id:string)=>Promise<boolean>){
    const plan=this.previews.get(token)
    this.previews.delete(token)
    if(!plan||plan.expires<Date.now())return result('stale')
    let check=this.prepare(selection,busy)
    if(check.hash!==plan.hash)return result('stale')
    if(selection.mode!=='attachments'){
      for(const {id,skipped} of check.rows){
        if(skipped)continue
        if(busy(id))return result('stale')
        if(!await retire(id))return result('failed',[{id,bytes:0,error:'Не удалось остановить сессию Pi.'}])
        const root=String(this.db.prepare('SELECT root FROM projects WHERE id=?').get(check.items.get(id)!.chat.projectId)?.root)
        try{
          for(const f of check.items.get(id)!.files)
            await verifyTranscriptCwd(join(this.profile,'sessions',f.dir,f.name),root)
        }catch{return result('failed',[{id,bytes:0,error:'Не удалось подтвердить принадлежность файла Pi проекту.'}])}
      }
      check=this.prepare(selection,busy)
      if(check.hash!==plan.hash||plan.expires<Date.now())return result('stale')
    }
    // All checks and writes below run in the same Core tick, without yielding between chats.
    const wanted=new Set(selection.objectIds),rows:MemoryResult['rows']=[]
    let unknown=false
    for(const row of check.rows){
      const {id}=row
      if(row.skipped){rows.push({id,bytes:0,error:row.skipped});continue}
      const item=check.items.get(id)!
      let committed=false
      try{
        const seq=selection.mode!=='attachments'?stage(this.db,this.profile,id,item.files):undefined
        this.transaction(()=>{
          if(selection.mode!=='attachments'){
            clearHistory(this.db,id)
            if(selection.mode==='delete-chat'){
              this.db.prepare(`INSERT INTO workspace_shelf(kind,id,project_id,deleted) VALUES('chat',?,?,1)
                ON CONFLICT(kind,id) DO UPDATE SET deleted=1,pinned=0,touched=NULL`).run(id,item.chat.projectId)
              this.db.prepare("UPDATE conversations SET title='[deleted]' WHERE id=?").run(id)
            }
            if(seq)this.db.prepare("UPDATE events SET type='conversation.memory_committed' WHERE seq=?").run(seq)
          }else for(const o of item.chat.objects)if(wanted.has(o.id))this.removeAttachment(id,o)
        })
        committed=true
      }catch{/* Reconcile the persisted intent exactly once below. */}
      if(item.files.length&&selection.mode!=='attachments'&&reconcile(this.db,this.profile,id).size){
        this.pending.add(id)
        unknown=true
        rows.push({id,bytes:0,error:'Проверьте файлы сессии Pi. Результат не подтверждён.'})
      }else if(!committed)rows.push({id,bytes:0,error:'Не удалось выполнить очистку.'})
      else rows.push({id,bytes:row.bytes})
    }
    return result(unknown?'unknown':rows.every(r=>!r.error)?'applied':rows.some(r=>!r.error)?'partial':'failed',rows)
  }

  private removeAttachment(chatId:string,o:MemoryObject){
    const db=this.db
    if(o.kind==='image'){
      if(!db.prepare('DELETE FROM chat_images WHERE turn_id=? AND EXISTS(SELECT 1 FROM turns WHERE id=? AND conversation_id=?)').run(o.id,o.id,chatId).changes)throw Error()
      db.prepare(`UPDATE turns SET activity=json_set(coalesce(nullif(activity,'null'),'{"tools":[]}'),'$.imageRemoved',json('true')) WHERE id=?`).run(o.id)
    }else if(o.kind==='capture'){
      const row=db.prepare('DELETE FROM browser_captures WHERE id=? AND conversation_id=? RETURNING turn_id').get(o.id,chatId)
      if(!row)throw Error()
      const updated=db.prepare(`UPDATE chat_feed SET data=json_set(data,'$.removed',json('true'))
        WHERE turn_id=? AND json_extract(data,'$.capture.id')=?`).run(row.turn_id,o.id)
      if(!updated.changes)db.prepare(`UPDATE turns SET activity=json_set(coalesce(nullif(activity,'null'),'{"tools":[]}'),'$.removedMarks',
        json_insert(coalesce(json_extract(activity,'$.removedMarks'),'[]'),'$[#]',?)) WHERE id=?`).run(o.id,row.turn_id)
    }
  }

  vacuum(){
    const size=()=>statSync(join(this.profile,'state.sqlite')).size
    const before=size()
    const logical=Number(this.db.prepare('PRAGMA page_count').get()!.page_count)*Number(this.db.prepare('PRAGMA page_size').get()!.page_size)
    if(disk(this.profile).freeBytes<2*logical+32*1024*1024)throw new RequestError('Для уплотнения требуется свободное место не менее двух размеров базы и 32 МиБ.')
    try{
      this.db.exec('VACUUM')
      if(this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy)return result('partial')
      return {...result('applied'),bytes:Math.max(0,before-size())}
    }catch{return result('unknown')}
  }
}
