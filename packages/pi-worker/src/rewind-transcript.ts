import { isDeepStrictEqual } from 'node:util';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative } from 'node:path';
import { isRewindId, TURN_BOUNDARY } from '../../contracts/chat-rewind.js';
import { MAX_CLONED_TRANSCRIPT_BYTES, verifyTranscriptCwd } from '../../pi-adapter/src/index.js';

export async function makeTranscriptPrefix(cwd:string, sourceFile:string, targetDir:string, turnId:string) {
  if (!isRewindId(turnId) || !isAbsolute(sourceFile) || !isAbsolute(targetDir) ||
      relative(await realpath(targetDir),targetDir)!=='' || relative(dirname(sourceFile),targetDir)==='') throw Error('Invalid rewind address.');
  const source=await lstat(sourceFile);
  if(!source.isFile() || source.nlink!==1 || source.size>MAX_CLONED_TRANSCRIPT_BYTES) throw Error('Invalid rewind transcript.');
  await verifyTranscriptCwd(sourceFile,cwd);
  const {SessionManager}=await import('@earendil-works/pi-coding-agent');
  // This is an independent manager, never the active AgentSession. SDK chooses/serializes the exact branch.
  const manager=SessionManager.open(sourceFile,targetDir,cwd);
  const branch=manager.getBranch();
  const matches=branch.filter(entry=>entry.type==='custom' && entry.customType===TURN_BOUNDARY &&
    isDeepStrictEqual(entry.data,{turnId}));
  if(matches.length!==1)throw Error('Missing or ambiguous verified turn boundary.');
  const index=branch.indexOf(matches[0]);
  const keep=branch.slice(0,index+1);
  if(!branch.slice(index+1).some(entry=>entry.type==='message' && entry.message.role==='user'))throw Error('Turn was not accepted.');
  manager.branch(matches[0].id);
  const context=manager.buildSessionProjection().messages;
  const hasConversation=keep.some(entry=>entry.type==='message' && (entry.message.role==='user'||entry.message.role==='assistant'));
  if(!hasConversation){
    if(context.some(message=>message.role!=='system'))throw Error('Unpersistable nonempty SDK prefix.');
    return {empty:true as const};
  }
  const file=manager.createBranchedSession(matches[0].id);
  if(!file || relative(targetDir,dirname(file))!=='' || relative(file,sourceFile)==='')throw Error('Invalid prefix destination.');
  const fresh=SessionManager.open(file,targetDir,cwd);
  if(!isDeepStrictEqual(fresh.buildSessionProjection().messages,context) ||
      !isDeepStrictEqual(fresh.getEntries().filter(entry=>entry.type!=='label').map(entry=>entry.id),
        keep.filter(entry=>entry.type!=='label').map(entry=>entry.id))) throw Error('Unverified prefix.');
  const handle=await open(file,'r+');
  try{await handle.sync();}finally{await handle.close();}
  return {file};
}
