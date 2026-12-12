import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root=fileURLToPath(new URL('../../../',import.meta.url));
const entry=fileURLToPath(new URL('../../../packages/core/index.ts',import.meta.url));
const imports=[new URL('../../../scripts/runtime/source-loader.mjs',import.meta.url),
  new URL('./sdk-fixture-loader.mjs',import.meta.url),new URL('./worker-source-entry-loader.mjs',import.meta.url)];

export async function until(read, timeout=6000) {
  const end=Date.now()+timeout;
  for (;;) {
    const value=await read();if(value!==undefined&&value!==false)return value;
    assert.ok(Date.now()<end,'timed out waiting for the local Core/worker condition');await sleep(5);
  }
}

/** Runs the genuine application Core main and SDK-worker command loop over real IPC/stdio.
 * Only the external SDK import is replaced. No credentials, cloud/browser or MCP are used. */
export async function makeCoreWorkerFixture(t) {
  const dir=await mkdtemp(join(tmpdir(),'pi-pa-core-sdk-entry-'));
  const profile=join(dir,'profile'),project=join(dir,'project'),agentDir=join(dir,'agent'),home=join(dir,'home');
  const children=[];
  t.after(async()=>{
    try { await Promise.all(children.map(child=>child.close())); }
    finally { await rm(dir,{recursive:true,force:true,maxRetries:3}); }
  });
  await Promise.all([mkdir(profile),mkdir(project),mkdir(agentDir),mkdir(home)]);
  const env={PATH:process.env.PATH??'',HOME:home,USERPROFILE:home,TEMP:dir,TMPDIR:dir,PI_CODING_AGENT_DIR:agentDir,
    NODE_OPTIONS:'--disable-warning=ExperimentalWarning '+imports.map(path=>'--import='+path.href).join(' '),
    ...(process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{})};
  const traceFile=join(project,'worker-entry-trace.jsonl');
  function start() {
    const child=fork(entry,[profile],{cwd:root,silent:true,execArgv:[],env,windowsHide:true});
    const exited=once(child,'exit');void exited.catch(()=>{});
    const pending=new Map(),events=[];let stderr='',closing,intentionalCrash=false;
    child.stdout.resume();child.stderr.setEncoding('utf8').on('data',v=>{stderr=(stderr+v).slice(-2000);});
    child.on('message',msg=>{
      if(msg?.event)events.push(msg.event);
      if(!pending.has(msg?.id))return;
      const p=pending.get(msg.id);pending.delete(msg.id);clearTimeout(p.timer);
      if(Object.hasOwn(msg,'error'))p.reject(Error(msg.error));else p.resolve(msg.value);
    });
    const fail=()=>{ for(const p of pending.values()){clearTimeout(p.timer);p.reject(Error('Core stopped: '+stderr));}pending.clear(); };
    child.once('error',fail);child.once('exit',fail);
    const core={events,reportFault(code,projectId){
      return new Promise((resolve,reject)=>child.send({type:'main.fault',code,projectId},error=>error?reject(error):resolve()))
    },request(request) {
      return new Promise((resolve,reject)=>{
        if(!child.connected){reject(Error('Core IPC was disconnected: '+stderr));return;}
        const id=randomUUID(),timer=setTimeout(()=>{pending.delete(id);reject(Error('Core timeout: '+request.type+' '+stderr));},18_000);
        pending.set(id,{timer,resolve,reject});child.send({id,request},error=>{if(error){clearTimeout(timer);pending.delete(id);reject(error);}});
      });
    }, async simulateCrash() {
      // Stop only this test's own Core. The fixture SDK worker deliberately remains bounded.
      assert.equal(intentionalCrash,false);intentionalCrash=true;assert.ok(child.kill('SIGKILL'));
      const [code,signal]=await exited;assert.ok(code!==0||signal,'Core did not terminate abruptly');
    }, close() {
      return closing??=(async()=>{
        if(child.connected)child.disconnect();const guard=setTimeout(()=>child.kill(),5500);
        try{const [code]=await exited;if(!intentionalCrash)assert.equal(code,0,stderr);}finally{clearTimeout(guard);}
      })();
    }};
    children.push(core);return core;
  }
  const readTrace=async()=>{
    const raw=await readFile(traceFile,'utf8').catch(error=>{if(error.code!=='ENOENT')throw error;return''});
    return raw.trim().split('\n').filter(Boolean).map(l=>JSON.parse(l));
  };
  return {dir,profile,project,agentDir,start,readTrace,
    injectFault:(fault)=>writeFile(join(project,'worker-entry-fault.json'),JSON.stringify(fault),{flag:'wx'}),
    releaseFault:()=>writeFile(join(project,'worker-entry-release'),'release',{flag:'wx'})};
}
