import type {DatabaseSync} from 'node:sqlite';
import type {DesktopRequest} from '../contracts';
import {RequestError} from './request-error';

type RecoveryRequest=Extract<DesktopRequest,{type:'chat.recover'}>;
type WorkerState='running'|'orphaned'|'exited'|'unverified';
type Owner={version:number;worker_state:WorkerState;worker_pid:number|null};
export const UNRESOLVED_INTERRUPTIONS=`turns.status='interrupted' AND NOT EXISTS
  (SELECT 1 FROM chat_interruption_resolutions r WHERE r.turn_id=turns.id)`;

export function migrateChatRecovery(db:DatabaseSync){
  db.exec(`CREATE TABLE IF NOT EXISTS chat_queue_recovery (
    conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
    version INTEGER NOT NULL DEFAULT 0,
    worker_state TEXT NOT NULL DEFAULT 'unverified' CHECK(worker_state IN ('running','orphaned','exited','unverified')),
    worker_pid INTEGER,
    CHECK((worker_state IN ('running','orphaned') AND worker_pid IS NOT NULL AND worker_pid>0) OR
      (worker_state IN ('exited','unverified') AND worker_pid IS NULL))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS chat_interruption_resolutions (
    turn_id TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,
    resolution TEXT NOT NULL CHECK(resolution IN ('automatic','reviewed')),
    request_id TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS chat_recovery_requests (
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    request_id TEXT NOT NULL, version INTEGER NOT NULL, turn_ids TEXT NOT NULL, confirm_worker_stopped INTEGER NOT NULL,
    PRIMARY KEY(conversation_id,request_id)
  ) STRICT;`);
}

/** Durable dispatch gate and writer evidence for the existing Core conversation. */
export class ChatRecovery {
  constructor(private readonly db:DatabaseSync){}

  owner(id:string):Owner|undefined{
    return this.db.prepare('SELECT version,worker_state,worker_pid FROM chat_queue_recovery WHERE conversation_id=?').get(id) as Owner|undefined;
  }
  unresolved(id:string):string[]{
    return this.db.prepare(`SELECT id FROM turns WHERE conversation_id=? AND ${UNRESOLVED_INTERRUPTIONS} ORDER BY rowid`)
      .all(id).map(row=>String(row.id));
  }
  touch(id:string){
    this.db.prepare(`INSERT INTO chat_queue_recovery(conversation_id,version) VALUES (?,1)
      ON CONFLICT(conversation_id) DO UPDATE SET version=version+1`).run(id);
  }
  registered(id:string,pid:number){
    if(!Number.isSafeInteger(pid)||pid<=0)throw new RequestError('Не удалось определить процесс Pi.');
    const owner=this.owner(id);
    if(owner?.worker_pid!=null)
      throw new RequestError('Остановка предыдущего процесса Pi не подтверждена.');
    this.db.prepare(`INSERT INTO chat_queue_recovery(conversation_id,worker_state,worker_pid) VALUES (?,'running',?)
      ON CONFLICT(conversation_id) DO UPDATE SET worker_state='running',worker_pid=excluded.worker_pid`).run(id,pid);
  }
  exited(id:string,pid?:number,orphan=false):boolean{
    const owner=this.owner(id);
    if(pid!==undefined&&owner?.worker_pid!==pid)return false;
    const unresolved=this.unresolved(id).length>0;
    const blocked=this.db.prepare("SELECT 1 FROM conversations WHERE id=? AND runtime_fence='blocked'").get(id)!==undefined;
    const before=owner?.worker_state;
    this.db.prepare(`INSERT INTO chat_queue_recovery(conversation_id,worker_state) VALUES (?,'exited')
      ON CONFLICT(conversation_id) DO UPDATE SET worker_state='exited',worker_pid=NULL`).run(id);
    if(orphan)this.db.prepare('UPDATE conversations SET runtime_fence=NULL WHERE id=?').run(id);
    const changed=before!=='exited'&&(unresolved||blocked||before==='orphaned'||orphan);
    if(changed)this.touch(id);
    return changed;
  }
  ownersForStartup(){
    return this.db.prepare(`SELECT conversation_id AS id,worker_pid AS pid,worker_state AS state FROM chat_queue_recovery
      WHERE worker_state IN ('running','orphaned')`).all() as unknown as {id:string;pid:number;state:'running'|'orphaned'}[];
  }
  orphans(){return this.ownersForStartup().filter(row=>row.state==='orphaned');}
  orphaned(id:string){
    const change=this.db.prepare("UPDATE chat_queue_recovery SET worker_state='orphaned' WHERE conversation_id=? AND worker_state='running'").run(id).changes;
    this.db.prepare("UPDATE conversations SET runtime_fence='blocked' WHERE id=?").run(id);
    if(change)this.touch(id);
  }
  unresolvedEffects(ids:string[]):boolean{
    const pending=this.db.prepare(`SELECT 1 FROM browser_actions WHERE turn_id=? AND state IN ('pending','dispatched')
      UNION ALL SELECT 1 FROM mcp_invocations WHERE turn_id=? AND status IN ('reserved','dispatched') LIMIT 1`);
    return ids.some(id=>!!pending.get(id,id));
  }
  private requestPayload(request:RecoveryRequest){
    return [request.version,JSON.stringify(request.turnIds),Number(request.confirmWorkerStopped===true)] as const;
  }
  replay(request:RecoveryRequest):boolean{
    const prior=this.db.prepare('SELECT version,turn_ids,confirm_worker_stopped FROM chat_recovery_requests WHERE conversation_id=? AND request_id=?')
      .get(request.conversationId,request.requestId);
    if(!prior)return false;
    const [version,ids,confirmed]=this.requestPayload(request);
    if(prior.version!==version||prior.turn_ids!==ids||prior.confirm_worker_stopped!==confirmed)throw new RequestError('Конфликт requestId восстановления очереди.');
    return true;
  }
  resolve(id:string,turnIds:string[],request?:RecoveryRequest){
    if(JSON.stringify(turnIds)!==JSON.stringify(this.unresolved(id)))throw new RequestError('Состояние очереди изменилось. Проверьте его снова.');
    const owner=this.owner(id);
    if(owner?.worker_state==='running'||owner?.worker_state==='orphaned')throw new RequestError('Предыдущий процесс Pi пока не завершился. Проверьте ещё раз.');
    if(owner?.worker_state!=='exited'&&request?.confirmWorkerStopped!==true)throw new RequestError('Подтвердите остановку предыдущего процесса Pi.');
    if(this.unresolvedEffects(turnIds))throw new RequestError('Дождитесь завершения действий Pi.');
    const save=this.db.prepare('INSERT INTO chat_interruption_resolutions(turn_id,resolution,request_id) VALUES (?,?,?)');
    const reviewMcp=this.db.prepare("UPDATE mcp_invocations SET review_request_id=? WHERE turn_id=? AND status='unknown' AND review_request_id IS NULL");
    for(const turn of turnIds){
      save.run(turn,request?'reviewed':'automatic',request?.requestId??null);
      if(request)reviewMcp.run(request.requestId,turn);
    }
    if(request){
      this.db.prepare('INSERT INTO chat_recovery_requests VALUES (?,?,?,?,?)').run(id,request.requestId,...this.requestPayload(request));
      this.exited(id);
      this.db.prepare('UPDATE conversations SET runtime_fence=NULL WHERE id=?').run(id);
    }
    this.touch(id);
  }
}
