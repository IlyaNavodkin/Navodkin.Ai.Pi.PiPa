// Routing-only measurement. It does NOT measure Browser/IPC/Electron/model latency.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {parseBrowserLeaseRequest} from '../../packages/core/browser-bridge.ts';
import {BrowserSessionTabs} from '../../apps/desktop/main/browser-session-tabs.ts';
const owner={projectId:randomUUID(),conversationId:randomUUID()};
const tab={id:randomUUID(),documentId:randomUUID()};
const tabs=new BrowserSessionTabs();
const session=tabs.resolve(owner,()=>({id:owner.projectId,tabs:[tab],activeTabId:tab.id}));
const target={tabId:tab.id,documentId:tab.documentId};
const packet=Buffer.from(JSON.stringify({type:'snapshot',token:'x'.repeat(43),target}));
function route(){
  const request=parseBrowserLeaseRequest(packet);
  return request?.type==='snapshot'?tabs.visible(owner,session,tab,request.target):null;
}
function batch(count){
  let matches=0;
  const start=performance.now();
  for(let i=0;i<count;i++)if(route()===tab)matches++;
  const elapsed=performance.now()-start;
  assert.equal(matches,count);
  return elapsed/count*1000;
}
batch(20_000);
const results=Array.from({length:9},()=>batch(50_000)).sort((a,b)=>a-b);
console.log(JSON.stringify({node:process.version,platform:process.platform+' '+process.arch,measured:'JSON parse + explicit owner/tab/document lookup (in-process)',operations:450_000,
  medianUs:+results[4].toFixed(3),fastestUs:+results[0].toFixed(3),slowestUs:+results[8].toFixed(3),excluded:'IPC, native Chromium, Electron renderer, network, screenshots, Pi SDK/provider'}));
