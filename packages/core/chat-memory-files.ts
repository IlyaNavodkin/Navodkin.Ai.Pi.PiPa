import {randomUUID} from 'node:crypto'
import {lstatSync,readdirSync,realpathSync,renameSync,unlinkSync,statfsSync} from 'node:fs'
import {lstat,readdir} from 'node:fs/promises'
import {join,relative} from 'node:path'
import type {DatabaseSync} from 'node:sqlite'
import {isRewindId} from '../contracts/chat-rewind'
import {RequestError} from './request-error'

export function disk(profile:string){
  const info=statfsSync(profile)
  const freeBytes=info.bavail*info.bsize
  return {freeBytes,diskBytes:info.blocks*info.bsize,lowDisk:freeBytes<512*1024*1024}
}

// Profile size counts file lengths once. Never descend into project junctions.
export async function scanProfile(profile:string){
  const seen=new Set<string>(),warnings:string[]=[]
  let profileBytes=0,cacheBytes=0,dbBytes=0,walBytes=0,missed=0
  const queue=[{path:profile,cache:false}]
  for(const {path,cache} of queue){
    let entries
    try{entries=await readdir(path,{withFileTypes:true})}catch{missed++;continue}
    for(let i=0;i<entries.length;i+=24){
      await Promise.all(entries.slice(i,i+24).map(async entry=>{
        if(entry.isSymbolicLink())return
        const file=join(path,entry.name)
        if(entry.isDirectory()){
          queue.push({path:file,cache:cache||/^(Cache|Code Cache|GPUCache|CacheStorage|DawnGraphiteCache|DawnWebGPUCache)$/i.test(entry.name)})
          return
        }
        try{
          const info=await lstat(file,{bigint:true})
          if(!info.isFile())return
          if(info.nlink>1n){
            const key=info.dev+'-'+info.ino
            if(seen.has(key))return
            seen.add(key)
          }
          const size=Number(info.size)
          profileBytes+=size
          if(cache)cacheBytes+=size
          if(path===profile&&entry.name==='state.sqlite')dbBytes=size
          if(path===profile&&entry.name==='state.sqlite-wal')walBytes=size
        }catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')missed++}
      }))
    }
  }
  if(missed)warnings.push('Часть профиля недоступна. Пропущено объектов: '+missed)
  return {profileBytes,cacheBytes,dbBytes,walBytes,warnings}
}

export type Transcript={dir:string;name:string;size:number;stamp:string;date:string}
const allowed=(name:string)=>/^[-A-Za-z0-9_][-A-Za-z0-9_.]{0,199}\.jsonl$/.test(name)
const unavailable=()=>new RequestError('Не удалось проверить файлы сессии Pi.')
function folder(profile:string,dir:string){
  if(!isRewindId(dir))throw unavailable()
  const sessions=join(realpathSync.native(profile),'sessions'),path=join(sessions,dir)
  for(const p of [sessions,path]){
    const st=lstatSync(p,{throwIfNoEntry:false})
    if(!st)return
    if(!st.isDirectory()||st.isSymbolicLink()||relative(p,realpathSync.native(p)))throw unavailable()
  }
  return path
}
function describe(path:string,dir:string,name:string):Transcript{
  const file=join(path,name),s=lstatSync(file,{bigint:true})
  if(!s.isFile()||s.nlink!==1n||relative(file,realpathSync.native(file)))throw unavailable()
  return {dir,name,size:Number(s.size),stamp:[s.dev,s.ino,s.size,s.mtimeNs,s.birthtimeNs].join('/'),date:s.mtime.toISOString()}
}
export function transcripts(profile:string,dirs:string[]){
  const files:Transcript[]=[]
  for(const dir of new Set(dirs)){
    const path=folder(profile,dir)
    if(!path)continue
    const names=readdirSync(path).sort()
    if(names.length>1)throw unavailable()
    for(const name of names){
      if(!allowed(name))throw unavailable()
      files.push(describe(path,dir,name))
    }
  }
  return files
}

// Persist intent before moving any transcript. A crash before commit restores
// staged names. A committed deletion never restores an old session into a new chat.
type Journal={nonce:string;files:Transcript[]}
function names(profile:string,{nonce}:Journal,file:Transcript){
  if(!isRewindId(nonce)||!allowed(file.name))throw unavailable()
  const path=folder(profile,file.dir)
  if(!path)throw unavailable()
  const staged='.clear-'+nonce+'-'+file.name
  return {path,source:join(path,file.name),staged,dest:join(path,staged)}
}
export function stage(db:DatabaseSync,profile:string,id:string,files:Transcript[]){
  if(!files.length)return
  const journal={nonce:randomUUID(),files}
  const seq=db.prepare("INSERT INTO events(conversation_id,type,data) VALUES (?,'conversation.memory_staging',?)")
    .run(id,JSON.stringify(journal)).lastInsertRowid
  for(const file of files){
    const {path,source,dest}=names(profile,journal,file)
    if(lstatSync(dest,{throwIfNoEntry:false})||describe(path,file.dir,file.name).stamp!==file.stamp)throw unavailable()
    renameSync(source,dest)
  }
  return seq
}
export function reconcile(db:DatabaseSync,profile:string,id?:string){
  const pending=new Set<string>()
  for(const row of db.prepare("SELECT seq,conversation_id AS id,type,data FROM events WHERE type IN ('conversation.memory_staging','conversation.memory_committed')").all()){
    if(id&&id!==row.id)continue
    try{
      const journal=JSON.parse(String(row.data)) as Journal
      const committed=row.type==='conversation.memory_committed'
      for(const file of journal.files){
        const {path,source,staged,dest}=names(profile,journal,file)
        if(!lstatSync(dest,{throwIfNoEntry:false})){
          if(!committed&&describe(path,file.dir,file.name).stamp!==file.stamp)throw unavailable()
          continue
        }
        if(describe(path,file.dir,staged).stamp!==file.stamp)throw unavailable()
        if(committed)unlinkSync(dest)
        else{
          if(lstatSync(source,{throwIfNoEntry:false}))throw unavailable()
          renameSync(dest,source)
        }
      }
      db.prepare("UPDATE events SET data='{}',type='conversation.memory_resolved' WHERE seq=?").run(row.seq)
    }catch{pending.add(String(row.id))}
  }
  return pending
}
