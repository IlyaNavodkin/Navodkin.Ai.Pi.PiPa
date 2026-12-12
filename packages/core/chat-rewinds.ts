import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isRewindFileEvidence, isRewindId, MAX_REWIND_TURNS,
  type ChatRewindEvent, type ChatRewindMode, type ChatRewindResult, type RewindFileEvidence } from '../contracts/chat-rewind';
import type { Conversation } from '../contracts';
import { RequestError } from './request-error';

export function migrateChatRewinds(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_turn_boundaries (
      turn_id TEXT PRIMARY KEY REFERENCES turns(id),
      files TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_rewinds (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id),
      turn_id TEXT NOT NULL REFERENCES turns(id),
      request_id TEXT NOT NULL,
      preview_id TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('chat','chat_and_files')),
      status TEXT NOT NULL CHECK (status IN ('prepared','moving','applied','refused','recovery')),
      result TEXT,
      intent TEXT,
      file TEXT,
      seq INTEGER,
      UNIQUE(conversation_id,request_id)
    );
    CREATE TABLE IF NOT EXISTS chat_archived_turns (
      turn_id TEXT PRIMARY KEY REFERENCES turns(id),
      rewind_id TEXT NOT NULL REFERENCES chat_rewinds(id)
    );
    CREATE TABLE IF NOT EXISTS chat_archived_mode_events (
      seq INTEGER PRIMARY KEY REFERENCES events(seq),
      rewind_id TEXT NOT NULL REFERENCES chat_rewinds(id)
    );
    CREATE INDEX IF NOT EXISTS chat_rewinds_active ON chat_rewinds(conversation_id,seq DESC);
    PRAGMA user_version = 32;
  `);
}

type TailRow={id:string; stamp:number; status:string; dispatched:number; target:string|null; operation:string|null; files:string|null};
export type RewindTail={conversationId:string;turnId:string;before:number;ids:string[];signature:string;rows:TailRow[]};
export type RewindJob={id:string;conversationId:string;turnId:string;requestId:string;previewId:string;mode:ChatRewindMode;
  status:'prepared'|'moving'|'applied'|'refused'|'recovery'; result:string|null; intent:string|null; file:string|null; seq:number|null};

const jobCols='id, conversation_id AS conversationId, turn_id AS turnId, request_id AS requestId, preview_id AS previewId, mode, status, result, intent, file, seq';

export class ChatRewinds {
  constructor(private readonly db:DatabaseSync,private readonly transaction:<T>(fn:()=>T)=>T,
    private readonly conversation:(id:string)=>Conversation,private readonly authority:(create:boolean)=>Buffer|undefined){}

  private sign(domain:string,identity:string,data:string,create:boolean):string|undefined{
    try{
      const key=this.authority(create);
      return key?createHmac('sha256',key).update(JSON.stringify([domain,identity,data])).digest('hex'):undefined;
    }catch{return;}
  }
  private readEnvelope(domain:string,identity:string,encoded:string):string|undefined{
    try{
      const item=JSON.parse(encoded) as {data?:unknown;tag?:unknown};
      if(typeof item.data!=='string'||typeof item.tag!=='string'||!/^[a-f0-9]{64}$/u.test(item.tag))return;
      const signature=this.sign(domain,identity,item.data,false);
      if(signature&&timingSafeEqual(Buffer.from(signature,'hex'),Buffer.from(item.tag,'hex')))return item.data;
    }catch{return;}
  }

  private encode(turnId:string,evidence:RewindFileEvidence){
    const data=JSON.stringify(evidence),tag=this.sign('pi-pa-file-checkpoint-v1',turnId,data,true);
    return tag?JSON.stringify({data,tag}):'{}';
  }
  saveCheckpoint(turnId:string, evidence:RewindFileEvidence) {
    if(!isRewindFileEvidence(evidence))return;
    let encoded=this.encode(turnId,evidence);
    if(evidence.kind==='file'){
      const sum=Number(this.db.prepare("SELECT coalesce(sum(length(CAST(files AS BLOB))),0) AS bytes FROM chat_turn_boundaries").get()?.bytes);
      if(!Number.isSafeInteger(sum)||sum+Buffer.byteLength(encoded)>32*1024*1024)encoded=this.encode(turnId,{kind:'incomplete'});
    }
    this.db.prepare('INSERT OR IGNORE INTO chat_turn_boundaries (turn_id,files) VALUES (?,?)').run(turnId,encoded);
  }
  tail(conversationId:string,turnId:string):RewindTail {
    const chat=this.conversation(conversationId);
    const anchor=this.db.prepare(`SELECT t.history_seq AS stamp FROM turns t JOIN chat_turn_boundaries b ON b.turn_id=t.id
      WHERE t.id=? AND t.conversation_id=? AND t.status='succeeded' AND t.input_mode IS NULL AND t.operation IS NULL
      AND NOT EXISTS (SELECT 1 FROM chat_archived_turns a WHERE a.turn_id=t.id)`).get(turnId,conversationId);
    if(typeof anchor?.stamp!=='number')throw new RequestError('У этой реплики нет подтверждённой точки возврата Pi.');
    const rows=this.db.prepare(`SELECT t.id,t.history_seq AS stamp,t.status,t.dispatched,t.target_turn_id AS target,t.operation,
      CASE WHEN length(CAST(b.files AS BLOB))<=196608 THEN b.files END AS files
      FROM turns t LEFT JOIN chat_turn_boundaries b ON b.turn_id=t.id
      WHERE t.conversation_id=? AND t.history_seq>=? AND NOT EXISTS (SELECT 1 FROM chat_archived_turns a WHERE a.turn_id=t.id)
      ORDER BY t.history_seq LIMIT ?`).all(conversationId,anchor.stamp,MAX_REWIND_TURNS+1) as unknown as TailRow[];
    if(!rows.length||rows.length>MAX_REWIND_TURNS || rows.some(row=>['queued','running','cancelling','interrupted'].includes(row.status))) {
      throw new RequestError('Хвост содержит активный или неподтверждённый ход либо превышает предел возврата.');
    }
    const ids=rows.map(row=>row.id);
    const modeChanges=this.db.prepare(`SELECT max(seq) AS latest FROM events WHERE conversation_id=? AND type='conversation.mode_changed'`).get(conversationId);
    const verified=rows.map(row=>({...row,files:row.files?this.readEnvelope('pi-pa-file-checkpoint-v1',row.id,row.files)??null:null}));
    const hash=createHash('sha256').update(JSON.stringify(['rewind-v2',conversationId,turnId,anchor.stamp,chat.projectId,
      chat.mode,chat.modeVersion,chat.agentRevisionId,chat.agentBindingVersion,chat.config,chat.appliedConfig,chat.configState,
      this.activeSession(conversationId),modeChanges?.latest]));
    for(const [i,row] of rows.entries()){
      hash.update(JSON.stringify([row.id,row.stamp,row.status,row.dispatched,row.target,row.operation,
        row.files?createHash('sha256').update(row.files).digest('hex'):null,verified[i].files!==null]));
    }
    return {conversationId,turnId,before:anchor.stamp,ids,signature:hash.digest('hex'),rows:verified};
  }
  begin(tail:RewindTail,previewId:string,requestId:string,mode:ChatRewindMode):RewindJob{
    const id=randomUUID();
    this.db.prepare("INSERT INTO chat_rewinds (id,conversation_id,turn_id,request_id,preview_id,mode,status) VALUES (?,?,?,?,?,?,'prepared')")
      .run(id,tail.conversationId,tail.turnId,requestId,previewId,mode);
    return this.lookup(tail.conversationId,requestId)!;
  }
  lookup(conversationId:string,requestId:string):RewindJob|undefined{
    return this.db.prepare(`SELECT ${jobCols} FROM chat_rewinds WHERE conversation_id=? AND request_id=?`).get(conversationId,requestId) as unknown as RewindJob|undefined;
  }
  activeSession(conversationId:string):{id:string;file?:string;seq:number}|undefined{
    const row=this.db.prepare("SELECT id,file,seq FROM chat_rewinds WHERE conversation_id=? AND status='applied' ORDER BY seq DESC LIMIT 1").get(conversationId);
    if(!row)return;
    if(!isRewindId(row.id) || row.file!==null && (typeof row.file!=='string'||!/^[-A-Za-z0-9_.]{1,200}\.jsonl$/u.test(row.file)||row.file.startsWith('.')))
      throw new RequestError('Адрес сохранённой истории Pi не подтверждён.');
    return {id:row.id,...(typeof row.file==='string'?{file:row.file}:{}),seq:Number(row.seq)};
  }
  prior(job:RewindJob):ChatRewindResult{
    return job.result?JSON.parse(job.result) as ChatRewindResult:
      {kind:'chat_rewind_result',status:'refused',message:'Операция возврата ещё не подтверждена.'};
  }
  complete(job:RewindJob,tail:RewindTail,file:string|undefined,path?:string):ChatRewindResult{
    return this.transaction(()=>{
      const latest=this.tail(tail.conversationId,tail.turnId);
      if(latest.signature!==tail.signature)throw new RequestError('История чата изменилась после предпросмотра.');
      const archived=this.db.prepare('INSERT INTO chat_archived_turns (turn_id,rewind_id) VALUES (?,?)');
      for(const id of latest.ids)archived.run(id,job.id);
      this.db.prepare(`INSERT OR IGNORE INTO chat_archived_mode_events (seq,rewind_id)
        SELECT seq,? FROM events WHERE conversation_id=? AND type='conversation.mode_changed' AND seq>=?`).run(job.id,job.conversationId,latest.before);
      const event:ChatRewindEvent={type:'conversation.rewound',seq:Number(this.db.prepare(`INSERT INTO events
        (conversation_id,type,data) VALUES (?,'conversation.rewound',?)`).run(job.conversationId,JSON.stringify({rewindId:job.id})).lastInsertRowid),
        conversation:this.conversation(job.conversationId),removedTurnIds:latest.ids,beforeHistorySeq:latest.before};
      const result:ChatRewindResult={kind:'chat_rewind_result',status:'applied',event,mode:job.mode,...(path?{path,recoveryPath:'.pi-pa-rewind-'+job.id+'/original'}:{})};
      const update=this.db.prepare("UPDATE chat_rewinds SET file=?,seq=?,status='applied',result=? WHERE id=? AND status IN ('prepared','moving')")
        .run(file??null,event.seq,JSON.stringify(result),job.id);
      if(update.changes!==1)throw new RequestError('Операция возврата больше не ожидает применения.');
      return result;
    });
  }
  fail(job:RewindJob,message:string,status:'refused'|'recovery'='refused',recoveryPath?:string):ChatRewindResult{
    const result:ChatRewindResult={kind:'chat_rewind_result',status,message,...(recoveryPath?{recoveryPath}:{})};
    const updated=this.db.prepare("UPDATE chat_rewinds SET status=?,result=? WHERE id=? AND status IN ('prepared','moving')")
      .run(status,JSON.stringify(result),job.id);
    return updated.changes===1?result:this.prior(this.lookup(job.conversationId,job.requestId)??job);
  }
  move(job:RewindJob,intent:object):void{
    const data=JSON.stringify(intent);
    const tag=this.sign('pi-pa-file-move-v1',job.id+':'+job.conversationId+':'+job.turnId+':'+job.mode,data,true);
    if(!tag)throw new RequestError('Не удалось записать локальное разрешение на перенос файла.');
    if(this.db.prepare("UPDATE chat_rewinds SET status='moving',intent=? WHERE id=? AND status='prepared'")
      .run(JSON.stringify({data,tag}),job.id).changes!==1)throw new RequestError('Нет подтверждённого журнала изменения файла.');
  }
  verifyMoving(job:RewindJob):unknown{
    if(!isRewindId(job.id)||!isRewindId(job.conversationId)||!isRewindId(job.turnId)||job.mode!=='chat_and_files'||!job.intent)return;
    const verified=this.readEnvelope('pi-pa-file-move-v1',job.id+':'+job.conversationId+':'+job.turnId+':'+job.mode,job.intent);
    if(verified)try{return JSON.parse(verified) as unknown;}catch{return;}
  }
  moving():RewindJob[]{
    return this.db.prepare(`SELECT ${jobCols} FROM chat_rewinds WHERE status='moving' ORDER BY rowid`).all() as unknown as RewindJob[];
  }
  needsRecovery(conversationId:string):boolean{
    return !!this.db.prepare("SELECT 1 FROM chat_rewinds WHERE conversation_id=? AND status IN ('moving','recovery') LIMIT 1").get(conversationId);
  }
  pastPrefixHasTurns(conversationId:string,after:number):boolean{
    return !!this.db.prepare(`SELECT 1 FROM turns t WHERE t.conversation_id=? AND t.history_seq>? AND t.dispatched=1 AND t.operation IS NULL
      AND NOT EXISTS (SELECT 1 FROM chat_archived_turns a WHERE a.turn_id=t.id) LIMIT 1`).get(conversationId,after);
  }

  recover(){
    this.db.prepare(`UPDATE chat_rewinds SET status='refused',result=? WHERE status='prepared'`)
      .run(JSON.stringify({kind:'chat_rewind_result',status:'refused',message:'Приложение остановилось до применения; история не изменилась.'}));
  }
}
