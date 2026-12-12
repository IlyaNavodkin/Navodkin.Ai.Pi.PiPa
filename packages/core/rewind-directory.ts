import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';

export interface DirectoryGuard { address: string; valid():Promise<boolean>; close():Promise<void> }

async function windowsGuardRunner(){
  for(const path of [join(__dirname,'native','terminal-runner.exe'),join(__dirname,'../../dist/packages/core/native/terminal-runner.exe')]){
    const verified=await lstat(path).catch(()=>undefined);
    if(verified?.isFile()&&!verified.isSymbolicLink()&&relative(path,await realpath(path))==='')return path;
  }
}
export async function fileRewindAvailable():Promise<boolean>{
  if(process.platform==='linux')return (await lstat('/proc/self/fd').catch(()=>undefined))?.isDirectory()===true;
  if(process.platform==='win32')return !!await windowsGuardRunner();
  return false;
}

export async function pinDirectory(root:string):Promise<DirectoryGuard>{
  if(!await fileRewindAvailable() || relative(root,await realpath(root))!=='')throw Error('Directory cannot be pinned.');
  const original=await lstat(root,{bigint:true});
  if(!original.isDirectory()||original.ino===0n)throw Error('Invalid project directory.');
  const canonical=async()=>{
    try{
      const latest=await lstat(root,{bigint:true});
      return latest.isDirectory()&&latest.ino===original.ino&&latest.dev===original.dev&&relative(root,await realpath(root))==='';
    }catch{return false;}
  };
  if(process.platform==='linux'){
    const handle=await open(root,constants.O_RDONLY|constants.O_DIRECTORY|(constants.O_NOFOLLOW??0));
    const address='/proc/self/fd/'+handle.fd;
    try{
      const stat=await handle.stat({bigint:true});
      if(stat.ino!==original.ino||stat.dev!==original.dev||relative(root,await realpath(address))!==''||!await canonical())throw Error('Project directory changed.');
      return {address,valid:async()=>{const current=await realpath(address).catch(()=>undefined);return !!current&&relative(root,current)===''&&await canonical();},close:()=>handle.close()};
    }catch(error){await handle.close();throw error;}
  }
  if(process.platform!=='win32' || !/^[a-z]:\\/iu.test(root))throw Error('No supported directory guard.');
  const runner=await windowsGuardRunner();
  if(!runner)throw Error('Windows guard helper is unavailable.');
  const child=spawn(runner,['--rewind-guard',root],{windowsHide:true,stdio:['pipe','pipe','ignore'],shell:false,
    env:process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{}});
  child.stdin.on('error',()=>undefined);
  let live=true;
  const exited=new Promise<void>(resolve=>{
    child.once('close',()=>{live=false;resolve();});
    child.once('error',()=>{live=false;resolve();});
  });
  const ready=new Promise<boolean>(resolve=>{
    let handshake='';
    const timer=setTimeout(()=>resolve(false),2500);
    child.stdout.on('data',bytes=>{
      handshake+=String(bytes);
      if(handshake==='PI_PA_R5_GUARD\n' || handshake.length>=15){
        clearTimeout(timer);
        resolve(handshake==='PI_PA_R5_GUARD\n');
      }
    });
    void exited.then(()=>{clearTimeout(timer);resolve(false);});
  });
  const close=async()=>{child.stdin.end();const timer=setTimeout(()=>child.kill(),1000);try{await exited;}finally{clearTimeout(timer);}};
  if(!await ready || !live || !await canonical()){await close();throw Error('Temporary native directory protection is not confirmed.');}
  return {address:root,valid:async()=>live&&await canonical(),close};
}

export async function compatibleFileSecurity(source:string,replacement:string):Promise<boolean>{
  if(process.platform!=='win32')return true;
  const runner=await windowsGuardRunner();
  if(!runner)return false;
  return new Promise(resolve=>execFile(runner,['--rewind-same-security',source,replacement],
    {windowsHide:true,timeout:2500,env:process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{}},error=>resolve(!error)));
}
