// Supplemental lab smoke. Real Chromium on loopback, not the Windows Electron renderer.
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BrowserSessionTabs} from '../../apps/desktop/main/browser-session-tabs.ts';
import {parseBrowserLeaseRequest} from '../../packages/core/browser-bridge.ts';
import {checkedPng} from '../../packages/core/browser-captures.ts';
import {Store} from '../../packages/core/store.ts';
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PIPA_PLAYWRIGHT_CORE||'playwright-core');
const html='<!doctype html><meta charset="utf-8"><style>body{font:18px sans-serif;background:#edefec}main{background:#fff;border:1px solid #63806d;padding:12px}</style><main><h1>Pi Pa loopback fixture</h1><button>Benign local control</button></main>';
const HTTP=createServer((req,res)=>{
  if(req.url!=='/fixture'){res.writeHead(404).end();return;}
  res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'}).end(html);
});
const listening=once(HTTP,'listening');HTTP.listen(0,'127.0.0.1');await listening;
const url='http://127.0.0.1:'+HTTP.address().port+'/fixture';
const temporary=await mkdtemp(join(tmpdir(),'pi-pa-r8-chromium-'));
const durations={};
let browser;
try{
  const started=performance.now();
  browser=await chromium.launch({executablePath:process.env.PIPA_CHROMIUM_BINARY||undefined,headless:true,args:['--disable-background-networking','--no-first-run']});
  durations.chromiumStartMs=performance.now()-started;
  const context=await browser.newContext({viewport:{width:640,height:480},serviceWorkers:'block'});
  await context.route('**/*',route=>route.request().url()===url?route.continue():route.abort());
  const filename=join(temporary,'state.sqlite'),directory=join(temporary,'fixture');
  await mkdir(directory);
  let store=new Store(filename),scope,png;
  try{
    const project=store.project(directory,'Loopback browser test'),chat=store.newConversation(project.id);
    const turn=store.enqueue(chat.id,randomUUID(),'Local capture test').turn;
    store.state(turn.id,'running');store.intent(turn.id);
    const owner={projectId:project.id,conversationId:chat.id};
    const registry=new BrowserSessionTabs();
    const measured=performance.now();
    const page=await context.newPage();
    await page.goto(url,{waitUntil:'domcontentloaded'});
    assert.equal(await page.getByRole('heading').textContent(),'Pi Pa loopback fixture');
    durations.firstPageAndHeadingMs=performance.now()-measured;
    const tab={id:randomUUID(),documentId:randomUUID()};
    const session=registry.resolve(owner,()=>({id:project.id,tabs:[tab],activeTabId:tab.id}));
    const target={tabId:tab.id,documentId:tab.documentId};
    const packet=Buffer.from(JSON.stringify({type:'snapshot',token:'x'.repeat(43),target}));
    const resolve=()=>{const request=parseBrowserLeaseRequest(packet);
      return request?.type==='snapshot'?registry.visible(owner,session,tab,request.target):null;};
    for(let i=0;i<10000;i++)assert.equal(resolve(),tab);
    const batch=[];
    for(let repeat=0;repeat<7;repeat++){
      const t=performance.now();let ok=0;
      for(let i=0;i<20_000;i++)if(resolve()===tab)ok++;
      assert.equal(ok,20_000);batch.push((performance.now()-t)*1000/20_000);
    }
    durations.routeMedianUs=batch.sort((a,b)=>a-b)[3];
    assert.equal(registry.visible(owner,session,tab,{...target,documentId:randomUUID()}),null);
    const captureStarted=performance.now();
    png=await page.screenshot({type:'png'});
    durations.chromiumScreenshotMs=performance.now()-captureStarted;
    assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
    assert.ok(checkedPng(png,640,480),'Production parser must accept actual Chromium PNG.');
    const writeStarted=performance.now();
    const {base64,...rest}={...owner,...target,id:randomUUID(),turnId:turn.id,callKey:createHash('sha256').update('local only').digest('hex'),
      width:640,height:480,base64:png.toString('base64')};
    scope=rest;store.recordBrowserCapture({...rest,base64});
    durations.captureValidationAndWriteMs=performance.now()-writeStarted;
    assert.equal(store.snapshot(chat.id).turns[0].feed.filter(e=>e.kind==='capture').length,1);
    store.state(turn.id,'succeeded');
  }finally{store.close();}
  store=new Store(filename);
  try{assert.deepEqual(Buffer.from(store.browserCaptures.read(scope).base64,'base64'),png);}
  finally{store.close();}
  console.log(JSON.stringify({chromium:browser.version(),viewport:'640×480',pngBytes:png.length,timings:Object.fromEntries(Object.entries(durations).map(([key,value])=>[key,+value.toFixed(3)]))}));
}finally{
  if(browser)await browser.close();
  HTTP.close();HTTP.closeAllConnections();await rm(temporary,{recursive:true,force:true});
}
