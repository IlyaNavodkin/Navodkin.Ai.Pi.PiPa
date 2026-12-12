import {createHash} from 'node:crypto';
import {lstatSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {isErrorCode,isLoggedTool,type ErrorCode,type LogPage,type LogQuery} from '../contracts/insights';

// Independent from the state DB, so pruning never erases audit evidence or user messages.
// One connection, DELETE journal, fixed 4 KiB pages. Reserve room for an entire rollback
// journal AND index overhead inside the 500 MB decimal budget. No WAL, no raw payload column.
const pageSize=4096,capacity=128*1024*1024;
const projectKey=(id:string|undefined)=>id?createHash('sha256').update(id).digest('hex'):'';
export function requestCode(type:string):ErrorCode{
  if(type.includes('rewind'))return 'RV-601';
  if(type.startsWith('browser.'))return 'BRW-301';
  if(type.startsWith('workflow.')||type.startsWith('recovery.'))return 'WF-401';
  if(/^(project|artifact)\./.test(type))return 'FS-501';
  if(/^(agent|skill)\./.test(type))return 'AG-701';
  if(type.startsWith('mcp.'))return 'TOOL-201';
  if(type==='conversation.config'||type==='conversation.mode')return 'PI-103';
  if(/^(pi|turn)\./.test(type))return 'PI-101';
  return 'APP-001';
}
export class SupportLog{
  private db?:DatabaseSync;
  private degraded=false;
  private remaining=0;
  private readonly max:number;
  constructor(profile:string,limit=250_000){
    this.max=Number.isInteger(limit)&&limit>0&&limit<=250_000?limit:250_000;
    try{
      const path=join(profile,'diagnostics.sqlite');
      let bytes=0;
      for(const suffix of ['','-journal','-shm','-wal']){
        const stat=lstatSync(path+suffix,{throwIfNoEntry:false});
        if(stat&&(!stat.isFile()||stat.nlink!==1||stat.size>capacity||(bytes+=stat.size)>500_000_000))throw Error('Unsafe diagnostic store');
      }
      const db=this.db=new DatabaseSync(path);
      db.exec(`PRAGMA page_size=4096; PRAGMA max_page_count=32768; PRAGMA journal_mode=DELETE;
        PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA synchronous=NORMAL;
        CREATE TABLE IF NOT EXISTS diagnostic(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,project TEXT NOT NULL,code TEXT NOT NULL) STRICT;
        CREATE INDEX IF NOT EXISTS diagnostic_scope ON diagnostic(project,seq);
        CREATE INDEX IF NOT EXISTS diagnostic_code ON diagnostic(code,seq);
        CREATE INDEX IF NOT EXISTS diagnostic_scope_code ON diagnostic(project,code,seq);`);
      if(db.prepare('PRAGMA page_size').get()?.page_size!==pageSize||
        db.prepare('PRAGMA max_page_count').get()?.max_page_count!==capacity/pageSize||
        db.prepare('PRAGMA journal_mode').get()?.journal_mode!=='delete')throw Error('Invalid diagnostic limits');
      const columns=db.prepare('PRAGMA table_info(diagnostic)').all();
      for(const name of ['trace','tool'])if(!columns.some(c=>c.name===name))
        db.exec('ALTER TABLE diagnostic ADD COLUMN '+name+' TEXT');
      this.remaining=this.max-Number(db.prepare('SELECT count(*) n FROM diagnostic').get()?.n);
    }catch{this.degraded=true;this.close();}
  }
  close(){try{this.db?.close();}catch{this.degraded=true;}this.db=undefined;}
  record(code:ErrorCode,projectId?:string,detail?:{turnId:string;tool:string}){
    const db=this.db;
    if(!db||!isErrorCode(code))return;
    try{
      // Leave space for index splits even for profiles with many distinct projects.
      const pressure=this.remaining%512===0&&
        Number(db.prepare('PRAGMA page_count').get()?.page_count)-Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count)>capacity/pageSize*0.85;
      if(this.remaining<=0||pressure){
        // Batched eviction; subsequent writes reuse the freelist instead of VACUUMing the database.
        const retain=Math.floor((this.max-Math.max(0,this.remaining))*0.9);
        db.prepare('DELETE FROM diagnostic WHERE seq <= (SELECT seq FROM diagnostic ORDER BY seq DESC LIMIT 1 OFFSET ?)').run(retain);
        this.remaining=this.max-retain;
      }
      const trace=detail?.turnId?projectKey(detail.turnId).slice(0,12):null;
      db.prepare('INSERT INTO diagnostic(at,project,code,trace,tool) VALUES(?,?,?,?,?)')
        .run(Date.now(),projectKey(projectId),code,trace,isLoggedTool(detail?.tool)?detail.tool:null);
      this.remaining--;
    }catch{this.degraded=true;}
  }
  read(request:LogQuery,limit=100):LogPage{
    const out:LogPage={kind:'logs',entries:[],more:false,bytes:0,capacity,degraded:this.degraded};
    const db=this.db;if(!db)return out;
    try{
      const params:(string|number)[]=[request.before??Number.MAX_SAFE_INTEGER],where=['seq<?'];
      if(request.projectId){params.push(projectKey(request.projectId));where.push('project=?');}
      if(request.code){params.push(request.code);where.push('code=?');}
      const n=Number.isSafeInteger(limit)?Math.max(1,Math.min(100,limit)):100;
      out.bytes=Number(db.prepare('PRAGMA page_count').get()?.page_count)*pageSize;
      const rows=db.prepare(`SELECT seq,at,code,trace,tool FROM diagnostic WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ?`).all(...params,n+1);
      for(const {code,at,seq,tool,trace} of rows){
        if(isErrorCode(code)&&typeof at==='number'&&Number.isSafeInteger(at)&&at>0&&at<=8640000000000000&&typeof seq==='number'&&Number.isSafeInteger(seq))
          out.entries.push({code,at,seq,...isLoggedTool(tool)?{tool}:{},
            ...typeof trace==='string'&&/^[0-9a-f]{12}$/.test(trace)?{trace}:{}});
      }
      out.more=out.entries.length>n;out.entries.length=Math.min(out.entries.length,n);
    }catch{out.degraded=this.degraded=true;}
    return out;
  }
  recent(projectId:string){
    if(!projectId)return [];
    const cutoff=Date.now()-24*3600*1000;
    return [...new Set(this.read({type:'logs.read',projectId},12).entries.filter(e=>e.at>=cutoff).map(e=>e.code))].slice(0,4);
  }
}
