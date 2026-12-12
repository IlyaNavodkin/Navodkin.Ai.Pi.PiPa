import {createHash} from 'node:crypto'
import {constants,type BigIntStats} from 'node:fs'
import {lstat,open,realpath} from 'node:fs/promises'
import {basename,join,relative} from 'node:path'
import {findSessionFile,MAX_CLONED_TRANSCRIPT_BYTES} from '../pi-adapter/src'
import {isRewindId} from '../contracts/chat-rewind'
import {RequestError} from './request-error'

export type PrefixReceipt={file:string;sha256:string}|{empty:true}
const identity=(s:BigIntStats)=>[s.dev,s.ino,s.nlink,s.size,s.ctimeNs,s.mtimeNs,s.mode].join('/')
const allowedName=(name:string)=>/^[-A-Za-z0-9_.]{1,200}\.jsonl$/u.test(name)&&!name.startsWith('.')
const unavailable='Не удалось подтвердить версию истории Pi. Обновите чат и откройте новый предпросмотр.'

/** Only compare local receipts. Neither paths, hashes nor source records cross Desktop IPC. */
export async function sessionReceipt(profile:string,directory:string):Promise<PrefixReceipt>{
  try{
    const id=basename(directory),base=join(await realpath(profile),'sessions',id)
    const safe=async()=>isRewindId(id)&&(await lstat(directory)).isDirectory()&&relative(base,await realpath(directory))===''
    if(!await safe())throw Error()
    const path=await findSessionFile(directory)
    if(!path)return {empty:true}
    const file=basename(path),before=await lstat(path,{bigint:true})
    if(!allowedName(file)||!before.isFile()||before.nlink!==1n||before.size>MAX_CLONED_TRANSCRIPT_BYTES)throw Error()
    const fingerprint=identity(before),fd=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0))
    try{
      if(identity(await fd.stat({bigint:true}))!==fingerprint)throw Error()
      const hash=createHash('sha256'),buffer=Buffer.alloc(64*1024)
      let size=0
      while(size<=MAX_CLONED_TRANSCRIPT_BYTES){
        const {bytesRead}=await fd.read(buffer,0,buffer.length,size)
        if(!bytesRead)break
        size+=bytesRead;hash.update(buffer.subarray(0,bytesRead))
      }
      if(BigInt(size)!==before.size||identity(await fd.stat({bigint:true}))!==fingerprint||
        !await safe()||!await findSessionFile(directory,path)||identity(await lstat(path,{bigint:true}))!==fingerprint)throw Error()
      return {file,sha256:hash.digest('hex')}
    }finally{await fd.close()}
  }catch{throw new RequestError(unavailable)}
}
export async function requireReceipt(profile:string,directory:string,expected:PrefixReceipt){
  const current=await sessionReceipt(profile,directory)
  if('file' in expected?'file' in current&&current.file===expected.file&&current.sha256===expected.sha256:
    expected.empty===true&&'empty' in current)return
  throw new RequestError(unavailable)
}
