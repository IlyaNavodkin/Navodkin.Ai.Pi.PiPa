import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Conversation, ConversationModeChange, Turn } from '../../packages/contracts';
import { presentChatFeed } from '../../apps/desktop/renderer/chat-feed';
import { initialWorkspace, updateWorkspace } from '../../apps/desktop/renderer/workspace-state';

const initial:Conversation={id:'chat',projectId:'project',title:'Chat',mode:'work',modeVersion:0};
const turn=(id:string,data:Partial<Turn>={}):Turn=>({id,conversationId:initial.id,message:id,text:'',status:'succeeded',error:null,...data});
const ask:ConversationModeChange={conversationId:initial.id,seq:4,previousMode:'work',mode:'ask',version:1};

test('timeline inserts confirmed mode markers chronologically without assigning an invented mode to legacy messages',()=>{
  const turns=[turn('legacy'),turn('work',{mode:'work',historySeq:3}),turn('queued',{status:'queued',historySeq:5}),turn('ask',{mode:'ask',historySeq:6})];
  // The live feed orders queued messages by their recorded receipt as well.
  const merged=presentChatFeed(turns,[ask]);
  assert.deepEqual(merged.map(row=>'turn'in row?`${row.turn.id}:${row.turn.mode??'unrecorded'}`:`changed:${row.change.mode}`),
    ['legacy:unrecorded','work:work','changed:ask','queued:unrecorded','ask:ask']);
  assert.equal(merged[0]&&'turn'in merged[0]&&merged[0].turn,turns[0]);
});

test('renderer keeps separate mode/config revisions and deduplicates streamed and snapshotted audit markers',()=>{
  const r1={version:1,model:'fixture/one',thinking:'low'},r2={version:2,model:'fixture/two',thinking:'off'};
  const first={...initial,config:r1,appliedConfig:r1};
  const old={projects:[],conversations:[first],turns:[turn('work',{mode:'work',historySeq:3})],watermark:3};
  let ui=updateWorkspace(initialWorkspace,{type:'snapshot',snapshot:old});
  const event={type:'conversation.mode_changed',seq:ask.seq,change:ask,conversation:{...initial,mode:'ask',modeVersion:1}} as const;
  ui=updateWorkspace(ui,{type:'event',event});ui=updateWorkspace(ui,{type:'event',event});
  ui=updateWorkspace(ui,{type:'snapshot',snapshot:old});
  assert.equal(ui.snapshot.conversations[0].mode,'ask');assert.deepEqual(ui.snapshot.modeChanges,[ask]);
  ui=updateWorkspace(ui,{type:'conversation',conversation:{...first,config:r2,appliedConfig:r2}});
  assert.equal(ui.snapshot.conversations[0].mode,'ask');assert.deepEqual(ui.snapshot.conversations[0].appliedConfig,r2);
  const back={conversationId:initial.id,seq:9,previousMode:'ask',mode:'work',version:2} as const;
  ui=updateWorkspace(ui,{type:'event',event:{type:'conversation.mode_changed',seq:back.seq,change:back,conversation:{...first,modeVersion:2}}});
  assert.equal(ui.snapshot.conversations[0].modeVersion,2);assert.deepEqual(ui.snapshot.conversations[0].config,r2);
  ui=updateWorkspace(ui,{type:'snapshot',snapshot:{...old,watermark:9,modeChanges:[ask,back]}});
  assert.deepEqual(ui.snapshot.modeChanges,[ask,back]);assert.equal(ui.snapshot.turns[0].mode,'work');
});

test('late config recovery cannot erase the pause or a confirmed application at the same revision',()=>{
  const previous={version:1,model:'fixture/old',thinking:'low'},desired={version:2,model:'fixture/new',thinking:'high'};
  const applying={...initial,config:desired,appliedConfig:previous,configState:'applying' as const};
  const recovering={...applying,configState:'recovering' as const},failed={...applying,configState:'recovery_failed' as const};
  const rejected={...applying,configState:'rejected' as const};
  const confirmed={...initial,config:desired,appliedConfig:desired};
  let ui=updateWorkspace(initialWorkspace,{type:'conversation',conversation:applying});
  ui=updateWorkspace(ui,{type:'conversation',conversation:failed});
  ui=updateWorkspace(ui,{type:'conversation',conversation:recovering});
  assert.equal(ui.snapshot.conversations[0].configState,'recovery_failed');
  assert.deepEqual(ui.snapshot.conversations[0].appliedConfig,previous);
  ui=updateWorkspace(ui,{type:'conversation',conversation:confirmed});
  for(const stale of [recovering,failed,rejected])ui=updateWorkspace(ui,{type:'conversation',conversation:stale});
  assert.equal(ui.snapshot.conversations[0].configState,undefined);
  assert.deepEqual(ui.snapshot.conversations[0].config,desired);assert.deepEqual(ui.snapshot.conversations[0].appliedConfig,desired);
});
