import {captureText} from '../contracts/capture-status';
import {createHash} from 'node:crypto'
import {inflateSync} from 'node:zlib'
import type {DatabaseSync} from 'node:sqlite'
import {isBrowserCapture,isBrowserCaptureScope,isCaptureCallKey,MAX_BROWSER_CAPTURE_BYTES,MAX_CAPTURE_HEIGHT,MAX_CAPTURE_WIDTH,
  type BrowserCapture,type BrowserCaptureContent,type BrowserCaptureScope} from '../contracts/browser-capture'
import {isBrowserTabTarget} from '../contracts/browser'
import {RequestError} from './request-error'

export const MAX_PROFILE_CAPTURE_COUNT=384
export const MAX_PROFILE_CAPTURE_BYTES=48*1024*1024
export const MAX_CAPTURES_PER_TURN=12
const PNG=Buffer.from([137,80,78,71,13,10,26,10])
// Electron writes 4 KiB IDAT blocks. Allow the full byte budget plus a short
// zlib tail, IHDR, color metadata and IEND, while bounding tiny-chunk work.
const MAX_PNG_CHUNKS=Math.ceil(MAX_BROWSER_CAPTURE_BYTES/4096)+16
const safeChunks=new Set(['gAMA','cHRM','sRGB','pHYs','sBIT'])
const crcTable=Array.from({length:256},(_,i)=>{let n=i;for(let bit=0;bit<8;bit++)n=(n&1)?(n>>>1)^0xedb88320:n>>>1;return n>>>0;})
function crc(bytes:Uint8Array){
  let n=0xffffffff
  for(const byte of bytes)n=(n>>>8)^crcTable[(n^byte)&255]
  return (n^0xffffffff)>>>0
}

export function checkedPng(bytes:Buffer,width:number,height:number):boolean {
  if(bytes.length<67||bytes.length>MAX_BROWSER_CAPTURE_BYTES||!bytes.subarray(0,8).equals(PNG)||
     !Number.isSafeInteger(width)||width<1||width>MAX_CAPTURE_WIDTH||!Number.isSafeInteger(height)||height<1||height>MAX_CAPTURE_HEIGHT)return false
  let p=8,n=0,pixel=0,ended=false
  const data:Buffer[]=[]
  while(p+12<=bytes.length&&!ended&&n++<MAX_PNG_CHUNKS){
    const size=bytes.readUInt32BE(p),at=p+8,end=at+size
    if(end+4>bytes.length)return false
    const tag=bytes.toString('ascii',p+4,p+8)
    if(crc(bytes.subarray(p+4,end))!==bytes.readUInt32BE(end))return false
    if(n===1){
      if(tag!=='IHDR'||size!==13||bytes.readUInt32BE(at)!==width||bytes.readUInt32BE(at+4)!==height||
        bytes[at+8]!==8||![2,6].includes(bytes[at+9])||bytes[at+10]!==0||bytes[at+11]!==0||bytes[at+12]!==0)return false
      pixel=bytes[at+9]===6?4:3
    }else if(tag==='IDAT'){
      if(!size)return false
      data.push(bytes.subarray(at,end))
    }else if(tag==='IEND'){
      if(size!==0||!data.length||end+4!==bytes.length)return false
      ended=true
    }else if(!safeChunks.has(tag)||size>32||data.length)return false
    p=end+4
  }
  if(!ended||!pixel)return false
  const stride=width*pixel+1,limit=stride*height
  try{
    const decoded=inflateSync(Buffer.concat(data),{maxOutputLength:limit})
    if(decoded.length!==limit)return false
    for(let y=0;y<height;y++)if(decoded[y*stride]>4)return false
    return true
  }catch{return false}
}

export function decodeCapturePng(base64:unknown,width:number,height:number):Buffer|undefined{
  if(typeof base64!=='string'||base64.length>4*Math.ceil(MAX_BROWSER_CAPTURE_BYTES/3)||!/^[A-Za-z0-9+/]+={0,2}$/.test(base64))return
  const bytes=Buffer.from(base64,'base64')
  if(bytes.toString('base64')===base64&&checkedPng(bytes,width,height))return bytes
}
export function migrateBrowserCaptures(db:DatabaseSync):void{
  db.exec(`
    CREATE TABLE IF NOT EXISTS browser_captures (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
      conversation_id TEXT NOT NULL REFERENCES conversations(id),
      turn_id TEXT NOT NULL REFERENCES turns(id), call_key TEXT NOT NULL CHECK(length(call_key)=64),
      tab_id TEXT NOT NULL, document_id TEXT NOT NULL, width INTEGER NOT NULL CHECK(width BETWEEN 1 AND 1600),
      height INTEGER NOT NULL CHECK(height BETWEEN 1 AND 1200), mime TEXT NOT NULL CHECK(mime='image/png'),
      created_at TEXT NOT NULL, sha256 TEXT NOT NULL CHECK(length(sha256)=64),
      png BLOB NOT NULL CHECK(length(png) BETWEEN 67 AND 786432), UNIQUE(turn_id,call_key)
    );
    CREATE INDEX IF NOT EXISTS browser_captures_by_scope ON browser_captures(project_id,conversation_id,turn_id);
    PRAGMA user_version=36;
  `)
}
export interface IncomingBrowserCapture extends BrowserCaptureScope {
  view?:import('../contracts/browser-capture').BrowserCaptureView
  callKey:string;tabId:string;documentId:string;width:number;height:number;base64:string;
}
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex')
const columns=`s.id,s.project_id projectId,s.conversation_id conversationId,s.turn_id turnId,s.call_key callKey,
  s.tab_id tabId,s.document_id documentId,s.width,s.height,s.mime,s.created_at createdAt,length(s.png) sizeBytes`
const visible=`JOIN turns t ON t.id=s.turn_id AND t.conversation_id=s.conversation_id
  JOIN conversations c ON c.id=s.conversation_id AND c.project_id=s.project_id
  WHERE s.id=? AND s.project_id=? AND s.conversation_id=? AND s.turn_id=?
  AND NOT EXISTS(SELECT 1 FROM chat_archived_turns a WHERE a.turn_id=s.turn_id)
  AND NOT EXISTS(SELECT 1 FROM workspace_shelf w WHERE w.kind='chat' AND w.id=s.conversation_id AND w.deleted=1)`
const inaccessible=()=>new RequestError('Снимок недоступен в этом чате.')

export class BrowserCaptures{
  constructor(private readonly db:DatabaseSync){}
  files(scope:import('../contracts/browser').BrowserInputScope,tabId:string){
    // Only screenshots published in this tab's chat feed. Annotations can also own
    // PNG rows, but those are not browser tool outputs.
    const rows=this.db.prepare(`SELECT s.id,s.sha256,length(s.png) AS bytes,s.turn_id AS turnId
      FROM browser_captures s JOIN turns t ON t.id=s.turn_id
      WHERE s.project_id=? AND s.conversation_id=? AND s.tab_id=?
        AND NOT EXISTS(SELECT 1 FROM chat_archived_turns a WHERE a.turn_id=t.id)
        AND EXISTS(SELECT 1 FROM chat_feed f WHERE f.turn_id=s.turn_id
          AND json_extract(f.data,'$.kind')='capture' AND json_extract(f.data,'$.capture.id')=s.id)
      ORDER BY s.rowid DESC LIMIT 32`).all(scope.projectId,scope.conversationId,tabId)
    return rows.map(row=>({id:String(row.id),turnId:String(row.turnId),sha256:String(row.sha256),bytes:Number(row.bytes)}))
  }
  record(input:IncomingBrowserCapture):{capture:BrowserCapture;created:boolean}{
    if(!isBrowserCaptureScope(input)||!isBrowserTabTarget(input)||!isCaptureCallKey(input.callKey))throw inaccessible()
    if(!this.db.prepare(`SELECT 1 FROM turns t JOIN conversations c ON c.id=t.conversation_id
      WHERE t.id=? AND t.conversation_id=? AND c.project_id=? AND t.mode='work' AND c.mode='work'
      AND t.status='running' AND t.dispatched=1 AND c.runtime_fence IS NULL AND t.input_mode IS NULL AND t.operation IS NULL
      AND NOT EXISTS(SELECT 1 FROM chat_archived_turns a WHERE a.turn_id=t.id)
      AND NOT EXISTS(SELECT 1 FROM workspace_shelf w WHERE w.kind='chat' AND w.id=c.id AND w.deleted=1)`)
      .get(input.turnId,input.conversationId,input.projectId))throw inaccessible()
    return this.store(input)
  }

  // Separate from SDK observation authorization. The emitting turn and owner are checked inside
  // the enqueue transaction; this path cannot attach a blob to an existing or streaming turn.
  recordSelection(input:IncomingBrowserCapture){
    if(!isBrowserCaptureScope(input)||!isBrowserTabTarget(input)||!isCaptureCallKey(input.callKey)||
      !this.db.prepare(`SELECT 1 FROM turns t JOIN conversations c ON c.id=t.conversation_id JOIN json_each(t.annotations) a
        WHERE t.id=? AND t.conversation_id=? AND c.project_id=? AND t.status='queued' AND c.managed_workflow_run_id IS NULL
        AND t.operation IS NULL AND json_extract(a.value,'$.mark.id')=? AND json_extract(a.value,'$.tabId')=?
        AND json_extract(a.value,'$.documentId')=? AND json_extract(a.value,'$.conversationId')=t.conversation_id
        AND json_extract(a.value,'$.projectId')=c.project_id`)
      .get(input.turnId,input.conversationId,input.projectId,input.id,input.tabId,input.documentId))throw inaccessible()
    return this.store(input)
  }
  private store(input:IncomingBrowserCapture):{capture:BrowserCapture;created:boolean}{
    const bytes=decodeCapturePng(input.base64,input.width,input.height)
    if(!bytes)throw new RequestError('Некорректный формат или размер снимка.')
    const hash=sha(bytes)
    const old=this.db.prepare(`SELECT ${columns},s.sha256 FROM browser_captures s WHERE id=? OR (turn_id=? AND call_key=?)`)
      .get(input.id,input.turnId,input.callKey)
    if(old){
      if(old.sha256!==hash||old.id!==input.id||old.tabId!==input.tabId||old.documentId!==input.documentId||
        old.projectId!==input.projectId||old.conversationId!==input.conversationId||old.turnId!==input.turnId||old.callKey!==input.callKey)throw inaccessible()
      const {sha256:_hash,...capture}=old
      if(!isBrowserCapture(capture))throw inaccessible()
      return {capture,created:false}
    }
    const budget=this.db.prepare(`SELECT count(*) total,coalesce(sum(length(png)),0) bytes,
      count(*) FILTER(WHERE turn_id=?) turn FROM browser_captures`).get(input.turnId)
    if(!budget)throw inaccessible()
    if(Number(budget.turn)>=MAX_CAPTURES_PER_TURN)throw new RequestError(captureText('BRW-316'))
    if(Number(budget.total)>=MAX_PROFILE_CAPTURE_COUNT)throw new RequestError(captureText('BRW-320'))
    if(Number(budget.bytes)+bytes.length>MAX_PROFILE_CAPTURE_BYTES)throw new RequestError(captureText('BRW-321'))
    const capture:BrowserCapture={id:input.id,projectId:input.projectId,conversationId:input.conversationId,turnId:input.turnId,
      callKey:input.callKey,tabId:input.tabId,documentId:input.documentId,width:input.width,height:input.height,
      mime:'image/png',sizeBytes:bytes.length,createdAt:new Date().toISOString()}
    this.db.prepare(`INSERT INTO browser_captures(id,project_id,conversation_id,turn_id,call_key,tab_id,document_id,width,height,mime,created_at,sha256,png)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(capture.id,capture.projectId,capture.conversationId,capture.turnId,capture.callKey,
        capture.tabId,capture.documentId,capture.width,capture.height,capture.mime,capture.createdAt,hash,bytes)
    return {capture,created:true}
  }

  read(scope:BrowserCaptureScope):BrowserCaptureContent{
    if(!isBrowserCaptureScope(scope))throw inaccessible()
    const row=this.db.prepare(`SELECT ${columns},s.sha256,s.png FROM browser_captures s ${visible}`)
      .get(scope.id,scope.projectId,scope.conversationId,scope.turnId)
    if(!row)throw inaccessible()
    const {sha256,png,...capture}=row
    if(!isBrowserCapture(capture)||!(png instanceof Uint8Array))throw inaccessible()
    const bytes=Buffer.from(png)
    if(sha(bytes)!==sha256||!checkedPng(bytes,capture.width,capture.height))throw inaccessible()
    return {kind:'browser_capture_content',capture,base64:bytes.toString('base64')}
  }
}
