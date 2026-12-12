import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PiActivity } from '../../packages/contracts/index.js';
import { ChatActivity } from '../../packages/pi-adapter/src/chat-activity.js';
import { Store } from '../../packages/core/store.js';

// The SDK worker uses ChatActivity directly. Verify sanitization at that seam rather than
// running a second, retired Pi CLI protocol implementation just to exercise this class.
const start=(name:string,id:string)=>({type:'tool_execution_start',toolName:name,toolCallId:id,args:{path:'private-argument'}});
const end=(name:string,id:string,isError:boolean,outcome?:string)=>({type:'tool_execution_end',toolName:name,toolCallId:id,isError,
  result:{details:{outcome,raw:'private-result'},content:[{type:'text',text:'private-tool-text'}]}});
const usage=(input:number,output:number,cacheRead=0,cacheWrite=0)=>({input,output,cacheRead,cacheWrite,raw:'private-usage'});

const out={parts:1,textParts:1,imageParts:0,textChars:17,omitted:true};
const input=(category:string)=>({fields:1,category,omitted:true});
const withoutTime=<T extends {occurredAt?:number;durationMs?:number}>(item:T)=>{
  assert.ok(Number.isSafeInteger(item.occurredAt)&&item.occurredAt!>0);
  if(item.durationMs!==undefined)assert.ok(Number.isSafeInteger(item.durationMs)&&item.durationMs>=0);
  const {occurredAt:_,durationMs:__,...shape}=item;return shape;
};
const eventShapes=(events:PiActivity[])=>events.map(event=>event.kind==='tool'?withoutTime(event):event);

test('project mutation outcomes reach Core after the activity display limit', () => {
  const events: PiActivity[] = [];
  const activity = new ChatActivity(event => events.push(event));
  for (let i=0; i<128; ++i) {
    activity.tool(start('read', String(i)));
    activity.tool(end('read', String(i), false));
  }
  activity.tool(start('write', 'late'));
  activity.tool(end('write', 'late', true, 'unknown'));
  const last = events.at(-1);
  assert.ok(last?.kind === 'tool' && last.name === 'write' && last.status === 'unknown');
});

test('SDK activity filters raw tool records and preserves thinking stages without supplied text',()=>{
  const events:PiActivity[]=[];const activity=new ChatActivity(v=>events.push(v));
  activity.noteThinking();activity.noteThinking();
  activity.assistantUsage(usage(5,2));activity.tool(start('read','private-id'));
  activity.tool(start('read','private-id'));activity.tool(end('read','private-id',false));
  activity.tool(start('private-unknown-name','private-unknown-id'));activity.tool(end('private-unknown-name','private-unknown-id',true));
  activity.assistantUsage(usage(10,1,3));
  assert.deepEqual(eventShapes(events),[{kind:'thinking'},{kind:'thinking'},
    {kind:'usage',input:5,output:2,cacheRead:0,cacheWrite:0},{kind:'tool',id:'tool-1',name:'read',status:'running',inputSummary:input('file')},
    {kind:'tool',id:'tool-1',name:'read',status:'succeeded',outputSummary:out},{kind:'tool',id:'tool-2',name:'unknown',status:'running',inputSummary:{fields:1,omitted:true}},
    {kind:'tool',id:'tool-2',name:'unknown',status:'failed',failure:'failed',outputSummary:out},{kind:'usage',input:15,output:3,cacheRead:3,cacheWrite:0}]);
  assert.doesNotMatch(JSON.stringify(events),/private-/);
});

test('SDK activity owns usage per turn, counts a retry without exposing details and retains actual outcomes at abort',()=>{
  const events:PiActivity[]=[];const current=new ChatActivity(v=>events.push(v));
  current.assistantUsage(usage(10,2,1));current.assistantUsage(usage(20,4,2,1));
  assert.deepEqual(events,[{kind:'usage',input:10,output:2,cacheRead:1,cacheWrite:0},{kind:'usage',input:30,output:6,cacheRead:3,cacheWrite:1}]);
  const nextEvents:PiActivity[]=[];const next=new ChatActivity(v=>nextEvents.push(v));
  next.assistantUsage(usage(0,0));next.assistantUsage(usage(-1,1));next.tool(start('grep','private-aborted-id'));
  next.tool(end('grep','private-aborted-id',true));next.assistantUsage(usage(2,1));
  assert.deepEqual(eventShapes(nextEvents),[{kind:'tool',id:'tool-1',name:'grep',status:'running',inputSummary:input('search')},{kind:'tool',id:'tool-1',name:'grep',status:'failed',failure:'failed',outputSummary:out},
    {kind:'usage',input:2,output:1,cacheRead:0,cacheWrite:0}]);
});

test('Pi display blocks stream in place, keep their order and never expose redacted or replay data',t=>{
  const directory=mkdtempSync(join(tmpdir(),'pi-pa-thinking-'));
  const store=new Store(join(directory,'state.sqlite'));
  t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true,maxRetries:3});});
  const chat=store.newConversation(store.project(directory,'Fixture').id);
  const id=store.enqueue(chat.id,'visible-thinking','Thinking fixture').turn.id;
  store.state(id,'running');
  const events:PiActivity[]=[];
  const activity=new ChatActivity(event=>{events.push(event);store.recordActivity(id,event);});
  const block={type:'thinking',thinking:'First',thinkingSignature:'private-signature'};
  activity.noteThinking('start');
  activity.showThinking(block);
  const feed=()=>store.turn(id).feed?.filter(item=>item.kind==='thinking'&&item.stage==='start')
    .map(item=>item.kind==='thinking'?item.display:undefined);
  assert.deepEqual(feed(),[{text:'First',truncated:false}]);
  for(let n=0;n<600;n++)activity.showThinking({...block,thinking:'First '+n});
  activity.endThinking();
  activity.showThinking(block);
  activity.endThinking();
  activity.tool(start('read','tool1'));
  activity.tool(end('read','tool1',false));
  activity.noteThinking('start');
  activity.showThinking({...block,thinking:'private-hidden',redacted:true});
  activity.endThinking();
  activity.noteThinking('start');
  activity.showThinking({...block,thinking:'X'.repeat(14000)});
  activity.finish(false);
  assert.deepEqual(feed(),[{text:'First 599',truncated:false},undefined,{text:'X'.repeat(12000),truncated:true}]);
  assert.equal(store.turn(id).text,'');
  assert.doesNotMatch(JSON.stringify([events,store.turn(id)]),/private-hidden|private-signature/);
  assert.equal(store.turn(id).feed?.some(e=>e.kind==='limit'),false);
});

test('Core persists only named SDK browser outcomes after reopening an actual SQLite profile',t=>{
  const directory=mkdtempSync(join(tmpdir(),'pi-pa-activity-sdk-'));t.after(()=>rmSync(directory,{recursive:true,force:true,maxRetries:3}));
  const filename=join(directory,'state.sqlite'),store=new Store(filename);let turnId:string;
  try {
    const project=store.project(directory,'Fixture'),chat=store.newConversation(project.id);
    turnId=store.enqueue(chat.id,'browser-outcomes','Browser outcome fixture').turn.id;store.state(turnId,'running');
    const activity=new ChatActivity(event=>{store.recordActivity(turnId,event);});
    const outcomes=[['browser_click','applied',false],['browser_fill','rejected',true],['browser_click','stale_ref',true],
      ['browser_fill','unknown',true],['read','unknown',false],['browser_click','private-unlisted-outcome',true]] as const;
    for(const [index,[name,outcome,isError]] of outcomes.entries()){const id=`private-browser-${index}`;activity.tool(start(name,id));activity.tool(end(name,id,isError,outcome));}
    store.state(turnId,'succeeded');
  } finally {store.close();}
  const reopened=new Store(filename);
  try {
    const saved=reopened.turn(turnId).activity;assert.deepEqual(saved?.tools?.map(withoutTime),[
      {id:'tool-1',name:'browser_click',status:'succeeded',browserOutcome:'applied'}, {id:'tool-2',name:'browser_fill',status:'failed',failure:'failed',browserOutcome:'rejected'},
      {id:'tool-3',name:'browser_click',status:'failed',failure:'failed',browserOutcome:'stale_ref'}, {id:'tool-4',name:'browser_fill',status:'unknown',failure:'not_confirmed',browserOutcome:'unknown'},
      {id:'tool-5',name:'read',status:'succeeded'},{id:'tool-6',name:'browser_click',status:'failed',failure:'failed'},
    ].map(record=>({...record,inputSummary:input(record.name==='read'?'file':'browser'),outputSummary:out})));assert.doesNotMatch(JSON.stringify(saved),/private-/);
  } finally {reopened.close();}
});
