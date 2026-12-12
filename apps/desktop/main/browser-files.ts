import {createHash,randomUUID} from 'node:crypto'
import {mkdtempSync} from 'node:fs'
import {open,rmdir,unlink} from 'node:fs/promises'
import {basename,dirname,extname,join} from 'node:path'
import {tmpdir} from 'node:os'
import type {DownloadItem,WebContents} from 'electron'
import {browserFileSegments,MAX_BROWSER_FILE_BYTES,type BrowserDownload,type BrowserInputOutcome} from '../../../packages/contracts/browser'
import {checkProjectPath,readProjectBytes} from '../../../packages/core/project-files'

export type PageFile={name:string;mime:string;data:string}
const mimeTypes:Record<string,string>={
  '.txt':'text/plain','.csv':'text/csv','.json':'application/json','.pdf':'application/pdf','.zip':'application/zip',
  '.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif',
  '.svg':'image/svg+xml','.html':'text/html','.md':'text/markdown','.xml':'application/xml',
}

export async function readPageFiles(root:string,paths:string[]):Promise<PageFile[]>{
  const files:PageFile[]=[]
  let remaining=MAX_BROWSER_FILE_BYTES
  for(const path of paths){
    const segments=browserFileSegments(path)
    if(!segments)throw Error('Неверный путь файла.')
    const result=await readProjectBytes(root,segments,remaining)
    if(result.status!=='ok')throw Error('Файл недоступен или превышен лимит размера.')
    remaining-=result.bytes.length
    const name=segments.at(-1)!
    files.push({name,mime:mimeTypes[extname(name).toLowerCase()]??'application/octet-stream',
      data:Buffer.from(result.bytes).toString('base64')})
  }
  return files
}

// A download ID belongs to one WebContents. Never expose the user's save path,
// and never reopen a user-selected file when Pi requests a copy later.
export class BrowserDownloads {
  private records=new WeakMap<WebContents,BrowserDownload[]>()
  private copies=new Map<string,Uint8Array>()
  private retain(id:string,bytes:Uint8Array){
    this.copies.set(id,bytes)
    let total=Array.from(this.copies.values()).reduce((size,data)=>size+data.length,0)
    for(const [key,data] of this.copies){
      if(total<=32*1024*1024&&this.copies.size<=128)break
      total-=data.length
      this.copies.delete(key)
    }
  }
  list(source:WebContents):BrowserDownload[]{
    return (this.records.get(source)??[]).map(record=>({...record,
      status:record.status==='completed'&&!this.copies.has(record.id)?'unavailable':record.status}))
  }
  track(source:WebContents,item:DownloadItem,path?:string){
    const rows=this.records.get(source)??[]
    if(!this.records.has(source)){
      this.records.set(source,rows)
      source.once('destroyed',()=>{
        for(const row of rows)this.copies.delete(row.id)
        this.records.delete(source)
      })
    }
    const record:BrowserDownload={id:randomUUID(),name:basename(item.getFilename()).slice(0,255),
      mime:item.getMimeType().slice(0,128),status:'running',bytes:0}
    rows.unshift(record)
    if(rows.length>32)this.copies.delete(rows.pop()!.id)
    const temporary=!path
    const destination=path??join(mkdtempSync(join(tmpdir(),'pi-pa-download-')),'payload')
    const cleanup=async()=>{
      if(!temporary)return
      await unlink(destination).catch(()=>undefined)
      await rmdir(dirname(destination)).catch(()=>undefined)
    }
    try{item.setSavePath(destination)}catch(error){
      record.status='interrupted'
      void cleanup()
      throw error
    }
    item.on('updated',()=>{
      record.bytes=item.getReceivedBytes()
      if(temporary&&record.bytes>MAX_BROWSER_FILE_BYTES)item.cancel()
    })
    item.once('done',async(_event,status)=>{
      try{
        record.bytes=item.getReceivedBytes()
        if(record.bytes>MAX_BROWSER_FILE_BYTES){record.status='too_large';return}
        if(status!=='completed'){record.status=status;return}
        const data=await readProjectBytes(dirname(destination),[basename(destination)],MAX_BROWSER_FILE_BYTES)
        if(data.status!=='ok'||data.bytes.length!==record.bytes){record.status='unavailable';return}
        if(source.isDestroyed()||!rows.includes(record))return
        this.retain(record.id,data.bytes)
        record.sha256=createHash('sha256').update(data.bytes).digest('hex')
        record.status='completed'
      }catch{record.status='unavailable'}
      finally{await cleanup()}
    })
  }
  async save(source:WebContents,id:string,root:string,path:string,authorize:()=>Promise<boolean>,current:()=>boolean,
    capturePng?:string):Promise<BrowserInputOutcome>{
    const segments=browserFileSegments(path)
    const data=capturePng?Buffer.from(capturePng,'base64'):this.copies.get(id)
    if(!segments||!data||(!capturePng&&!this.records.get(source)?.some(row=>row.id===id&&row.status==='completed')))return 'rejected'
    const parent=await checkProjectPath(root,segments.slice(0,-1))
    if(parent.status!=='ok'||!parent.stats.isDirectory())return 'rejected'
    if(!await authorize())return 'rejected'
    const checked=await checkProjectPath(root,segments.slice(0,-1))
    if(checked.status!=='ok'||checked.stats.ino!==parent.stats.ino||checked.stats.dev!==parent.stats.dev||
      !current()||(!capturePng&&this.copies.get(id)!==data))return 'stale_ref'
    const file=await open(join(parent.path,segments.at(-1)!),'wx').catch(()=>undefined)
    if(!file)return 'rejected'
    try{
      try{await file.writeFile(data)}finally{await file.close()}
      return 'applied'
    }catch{return 'unknown'}
  }
}
