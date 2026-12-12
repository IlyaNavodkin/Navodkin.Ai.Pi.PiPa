import { constants, type BigIntStats } from 'node:fs';
import { link, lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isFileRevision, isRewindFileEvidence, isRewindFileName, isRewindId, MAX_REWIND_FILE_BYTES,
  type FileRevision, type RewindFilePlan } from '../contracts/chat-rewind';
import { fileHash, revision, sameFileRevision } from '../pi-adapter/src/rewind-evidence';
import type { RewindTail } from './chat-rewinds';
import { compatibleFileSecurity, fileRewindAvailable, pinDirectory, type DirectoryGuard } from './rewind-directory';
import { textPreview } from './project-files';

export type FileProof = { name:string; earlier:FileRevision; current:FileRevision; previous:string };
export type FileIntent = { name:string; original:FileRevision; replacement:FileRevision };
type ReadResult={kind:'present'; revision:FileRevision; bytes:Buffer}|{kind:'absent'|'blocked'};
type ApplyResult={status:'applied';path:string;recoveryPath:string}|{status:'refused'|'recovery';message:string;recoveryPath?:string};

const conflict = 'Файл изменился после предпросмотра; исходная история сохранена.';
const uncertain = 'Файловый возврат не подтверждён. Не повторяйте его: сначала проверьте файл и сохранённый оригинал.';
const nofollow = (constants.O_NOFOLLOW??0) | (constants.O_NONBLOCK??0);
const stageName=(id:string)=>'.pi-pa-rewind-'+id;
export const rewindRecoveryPath=(id:string)=>stageName(id)+'/original';

function statEqual(a:BigIntStats,b:BigIntStats){
  return a.ino!==0n&&a.ino===b.ino&&a.dev===b.dev&&a.size===b.size&&a.mode===b.mode&&a.uid===b.uid&&a.gid===b.gid&&
    a.nlink===b.nlink&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;
}
function noFile(error:unknown){return !!error&&typeof error==='object'&&'code' in error&&error.code==='ENOENT';}
function expected(actual:ReadResult, value:FileRevision, moved=false) {
  return actual.kind==='present'&&sameFileRevision(actual.revision,value,moved);
}
function restoration(actual:ReadResult, value:FileRevision) {
  // Linking/unlinking updates inode metadata, but bytes, identity, file mode and mtime must still match.
  return expected(actual,value,true);
}

async function readFileVersion(guard:DirectoryGuard,name:string,links=1):Promise<ReadResult>{
  let initial:BigIntStats;
  const path=join(guard.address,name);
  try{
    if(!await guard.valid())return {kind:'blocked'};
    initial=await lstat(path,{bigint:true});
  }catch(error){return {kind:noFile(error)?'absent':'blocked'};}
  if(!initial.isFile()||initial.nlink!==BigInt(links)||initial.size>MAX_REWIND_FILE_BYTES||(initial.mode&0o7000n)!==0n)return {kind:'blocked'};
  try{
    const handle=await open(path,constants.O_RDONLY|nofollow);
    try{
      const actual=await handle.stat({bigint:true});
      if(!statEqual(initial,actual)||!await guard.valid()||!statEqual(initial,await lstat(path,{bigint:true})))return {kind:'blocked'};
      const bytes=Buffer.alloc(Number(actual.size)+1);
      let total=0;
      while(total<bytes.length){
        const {bytesRead}=await handle.read(bytes,total,bytes.length-total,total);
        if(!bytesRead)break;total+=bytesRead;
      }
      const content=bytes.subarray(0,total);
      if(total!==Number(actual.size)||textPreview(content).status!=='ok'||!statEqual(actual,await handle.stat({bigint:true}))||
        !await guard.valid()||!statEqual(actual,await lstat(path,{bigint:true})))return {kind:'blocked'};
      return {kind:'present',revision:revision(actual,content),bytes:content};
    }finally{await handle.close();}
  }catch{return {kind:'blocked'};}
}

function evidence(tail:RewindTail):{plan:RewindFilePlan;proof?:FileProof}{
  let proof:FileProof|undefined;
  const selected=new Set(tail.ids);
  for(const row of tail.rows){
    if(row.target){
      if(!selected.has(row.target)||row.status!=='succeeded')return {plan:{status:'incomplete'}};
      continue;
    }
    if(!row.dispatched&&row.status==='cancelled')continue;
    if(!row.files||row.status!=='succeeded'||row.operation)return {plan:{status:'incomplete'}};
    let value:unknown;
    try{value=JSON.parse(row.files);}catch{return {plan:{status:'incomplete'}};}
    if(!isRewindFileEvidence(value)||value.kind==='incomplete')return {plan:{status:'incomplete'}};
    if(value.kind==='complete')continue;
    const bytes=Buffer.from(value.previous,'base64');
    if(bytes.length!==value.before.size||fileHash(bytes)!==value.before.sha256||textPreview(bytes).status!=='ok'||
        value.before.mode!==value.after.mode||value.before.owner!==value.after.owner||value.before.group!==value.after.group) {
      return {plan:{status:'incomplete',path:value.name}};
    }
    if(proof){
      if(proof.name!==value.name||!sameFileRevision(proof.current,value.before))return {plan:{status:'incomplete'}};
      proof.current=value.after;
    }else proof={name:value.name,previous:value.previous,earlier:value.before,current:value.after};
  }
  if(!proof||proof.earlier.sha256===proof.current.sha256)return {plan:{status:'none'}};
  return {plan:{status:'ready',path:proof.name},proof};
}

export async function planRewindFiles(root:string,tail:RewindTail):Promise<{plan:RewindFilePlan;proof?:FileProof}>{
  const result=evidence(tail);
  if(!result.proof)return result;
  if(!await fileRewindAvailable())return {plan:{status:'unsupported',path:result.proof.name}};
  let guard:DirectoryGuard|undefined;
  try{
    guard=await pinDirectory(root);
    return expected(await readFileVersion(guard,result.proof.name),result.proof.current)?result:{plan:{status:'conflict',path:result.proof.name}};
  }catch{return {plan:{status:'unsupported',path:result.proof.name}};}
  finally{await guard?.close();}
}

async function syncDirectory(guard:DirectoryGuard){
  if(process.platform!=='linux')return; // Windows relies on guarded on-volume publication plus restart reconciliation.
  const handle=await open(guard.address,constants.O_RDONLY|constants.O_DIRECTORY);
  try{await handle.sync();}finally{await handle.close();}
}

async function writeSafeStage(stage:DirectoryGuard,name:string,bytes:Buffer,metadata:FileRevision):Promise<FileRevision>{
  const to=join(stage.address,name);
  if(!await stage.valid())throw Error('Staging directory changed.');
  const handle=await open(to,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|nofollow,metadata.mode);
  let address:FileRevision;
  try{
    if(process.platform!=='win32')await handle.chmod(metadata.mode);
    await handle.writeFile(bytes);
    await handle.sync();
    address=revision(await handle.stat({bigint:true}),bytes);
  }finally{await handle.close();}
  const final=await readFileVersion(stage,name);
  if(!expected(final,address)||final.kind!=='present'||address.mode!==metadata.mode||address.owner!==metadata.owner||address.group!==metadata.group)
    throw Error('Verified ownership or permission bits cannot be preserved.');
  return final.revision;
}

export async function restoreChatFile(root:string,id:string,proof:FileProof,signal:AbortSignal,
  onMove:(intent:FileIntent)=>void, onCommit:(path:string,verify:()=>Promise<void>)=>Promise<void>|void):Promise<ApplyResult>{
  if(!isRewindId(id)||!isRewindFileName(proof.name))return {status:'refused',message:conflict};
  let project:DirectoryGuard|undefined,stage:DirectoryGuard|undefined,moving=false;
  const recoveryPath=rewindRecoveryPath(id);
  try{
    project=await pinDirectory(root);
    if(!expected(await readFileVersion(project,proof.name),proof.current))return {status:'refused',message:conflict};
    signal.throwIfAborted();
    await mkdir(join(project.address,stageName(id)),{mode:0o700});
    stage=await pinDirectory(join(root,stageName(id)));
    const replacement=await writeSafeStage(stage,'replacement',Buffer.from(proof.previous,'base64'),proof.earlier);
    // Test no-clobber publication in the very same directory first.
    await link(join(stage.address,'replacement'),join(stage.address,'probe'));
    await unlink(join(stage.address,'probe'));
    await syncDirectory(stage);await syncDirectory(project);
    const staged=await readFileVersion(stage,'replacement');
    if(!await compatibleFileSecurity(join(project.address,proof.name),join(stage.address,'replacement')))
      return {status:'refused',message:'Не подтверждено сохранение прав доступа файла. История не изменена.'};
    if(!restoration(staged,replacement)||staged.kind!=='present'||
       !expected(await readFileVersion(project,proof.name),proof.current)||
       (await readFileVersion(stage,'original')).kind!=='absent'||!await project.valid()||!await stage.valid())return {status:'refused',message:conflict};
    signal.throwIfAborted();
    onMove({name:proof.name,original:proof.current,replacement:staged.revision});
    moving=true;
    const from=join(project.address,proof.name), original=join(stage.address,'original');
    await rename(from,original);
    await syncDirectory(stage);await syncDirectory(project);
    // An editor may race rename. Never overwrite the public name; keep the exact displaced object,
    // verify its identity and bytes, and try to put it back only if the public name is still absent.
    const displaced=await readFileVersion(stage,'original');
    if(!restoration(displaced,proof.current)){
      if(displaced.kind==='present')await putBackIfEmpty(project,stage,proof.name,displaced).catch(()=>false);
      return {status:'recovery',message:uncertain,recoveryPath};
    }
    if(!await stage.valid()||!await project.valid())return {status:'recovery',message:uncertain,recoveryPath};
    if(!await compatibleFileSecurity(original,join(stage.address,'replacement')))
      return {status:'recovery',message:uncertain,recoveryPath};
    await link(join(stage.address,'replacement'),from);
    await unlink(join(stage.address,'replacement'));
    await syncDirectory(project);await syncDirectory(stage);
    if(!restoration(await readFileVersion(project,proof.name),replacement)||
       !restoration(await readFileVersion(stage,'original'),proof.current))return {status:'recovery',message:uncertain,recoveryPath};
    const pinned=project,saved=stage;
    await onCommit(proof.name,async()=>{
      if(!restoration(await readFileVersion(pinned,proof.name),replacement)||
        !restoration(await readFileVersion(saved,'original'),proof.current))throw Error('Rewind conflict');
    });
    return {status:'applied',path:proof.name,recoveryPath};
  }catch{
    return moving?{status:'recovery',message:uncertain,recoveryPath}:
      {status:'refused',message:'Файловый возврат не подготовлен. История и файл остались прежними.'};
  }finally{try{await stage?.close().catch(()=>undefined);}finally{await project?.close().catch(()=>undefined);}}
}

async function putBackIfEmpty(project:DirectoryGuard,stage:DirectoryGuard,name:string,original:Extract<ReadResult,{kind:'present'}>){
  if((await readFileVersion(project,name)).kind!=='absent'||!await stage.valid()||!await project.valid())return false;
  const copy=join(stage.address,'put-back');
  const staged=await writeSafeStage(stage,'put-back',original.bytes,original.revision);
  if(!restoration(await readFileVersion(stage,'original'),original.revision) ||
     !expected(await readFileVersion(stage,'put-back'),staged))return false;
  if(!await compatibleFileSecurity(join(stage.address,'original'),copy))return false;
  await link(copy,join(project.address,name));
  await unlink(copy);
  await syncDirectory(project);await syncDirectory(stage);
  return restoration(await readFileVersion(project,name),staged)&&restoration(await readFileVersion(stage,'original'),original.revision);
}

export function validFileIntent(value:unknown):value is FileIntent{
  if(!value||typeof value!=='object')return false;
  const fields=value as Record<string,unknown>;
  return isRewindFileName(fields.name)&&isFileRevision(fields.original)&&isFileRevision(fields.replacement);
}

export async function reconcileChatFile(root:string,id:string,intent:FileIntent,onCommit:(verify:()=>Promise<void>)=>Promise<void>):Promise<ApplyResult>{
  const recoveryPath=rewindRecoveryPath(id);
  if(!isRewindId(id)||!validFileIntent(intent))return {status:'recovery',message:uncertain};
  let project:DirectoryGuard|undefined,stage:DirectoryGuard|undefined;
  try{
    project=await pinDirectory(root);stage=await pinDirectory(join(root,stageName(id)));
    const original=await readFileVersion(stage,'original');
    let current=await readFileVersion(project,intent.name);
    if(current.kind==='blocked'){
      const linked=await readFileVersion(project,intent.name,2);
      const staged=await readFileVersion(stage,'replacement',2);
      if(restoration(linked,intent.replacement)&&restoration(staged,intent.replacement)&&restoration(original,intent.original)){
        await unlink(join(stage.address,'replacement'));
        current=await readFileVersion(project,intent.name);
      }
    }
    if(expected(current,intent.original)&&original.kind==='absent')return {status:'refused',message:'Возврат остановлен до изменения файла.'};
    if(restoration(current,intent.replacement)&&restoration(original,intent.original)){
      const pinned=project,saved=stage;
      await onCommit(async()=>{
        if(!restoration(await readFileVersion(pinned,intent.name),intent.replacement)||
          !restoration(await readFileVersion(saved,'original'),intent.original))throw Error('Recovery conflict');
      });
      return {status:'applied',path:intent.name,recoveryPath};
    }
    if(current.kind==='absent'&&original.kind==='present'&&restoration(original,intent.original)&&await putBackIfEmpty(project,stage,intent.name,original)){
      return {status:'refused',message:'Незавершённый возврат отменён, исходный файл возвращён без перезаписи.'};
    }
    return {status:'recovery',message:uncertain,recoveryPath};
  }catch{return {status:'recovery',message:uncertain,recoveryPath};}
  finally{try{await stage?.close().catch(()=>undefined);}finally{await project?.close().catch(()=>undefined);}}
}
