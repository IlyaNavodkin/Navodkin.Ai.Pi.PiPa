import {test} from 'node:test';
import assert from 'node:assert/strict';
import {editMenuLines} from '../../apps/desktop/main/edit-menu-policy';
import {presentChatFeed} from '../../apps/desktop/renderer/chat-feed';
import {ageLabel,sessionOrder,shelfKey} from '../../apps/desktop/renderer/ui/session-order';
import type {ShelfEntry} from '../../packages/contracts/workspace-shelf';
import type {Turn} from '../../packages/contracts';

test('parallel subagent fragments restore one Markdown block across virtual page boundaries',()=>{
  const text='**Решение:**\n9x + 4 = 4x − 11\n\nx = −3';
  const turn:Turn={id:'a',conversationId:'child',status:'succeeded',message:'Solve',text,error:null,
    feed:[{seq:1,kind:'prompt'},...text.split('').map((_,i)=>({seq:2+i*3,kind:'text' as const,start:i,end:i+1}))]};
  const rows=presentChatFeed([turn]);
  assert.equal(rows.length,1);
  assert.deepEqual('turn' in rows[0]&&rows[0].feed?.[1],{seq:2,kind:'text',start:0,end:text.length});
  assert.equal(turn.feed?.length,text.length+1);
});

test('pins are ranked ahead of newer rows only within the chosen project and session kind',()=>{
  const rows=[{id:'older',projectId:'a',time:'2025-01-01'},{id:'newer',projectId:'a',time:'2025-01-02'},
    {id:'hidden',projectId:'a',time:'2025-01-03'},{id:'external',projectId:'b',time:'2025-01-04'}];
  const meta=(id:string,kind:ShelfEntry['kind']):ShelfEntry=>({id,kind,projectId:'a',title:id,pinned:true});
  const defs=new Map([['chat:older',meta('older','chat')]]);
  assert.deepEqual(sessionOrder(rows,'a','chat',defs,r=>r.time).map(r=>r.id),['older','hidden','newer']);
  assert.deepEqual(sessionOrder(rows,'a','run',defs,r=>r.time).map(r=>r.id),['hidden','newer','older']);
  assert.deepEqual(sessionOrder(rows,'b','chat',defs,r=>r.time).map(r=>r.id),['external']);
  assert.equal(shelfKey('run','older'),'run:older');
  assert.equal(ageLabel('2025-01-01T10:00:00.000Z','ru',Date.parse('2025-01-01T12:00:00.000Z')),'2ч');
  assert.equal(ageLabel('2025-01-01T10:00:00.000Z','en',Date.parse('2025-01-03T10:00:00.000Z')),'2d');
  assert.equal(ageLabel(undefined,'en'),'');
});

test('chat rendering interleaves turn segments by committed receipt; later reconnects do not duplicate items',()=>{
  const base={conversationId:'chat',message:'Prompt',text:'Hello world',status:'succeeded',error:null} as const;
  const tool={id:'tool-1',name:'read',status:'running'} as const;
  const a:Turn={...base,id:'a',feed:[{seq:1,kind:'prompt'},{seq:2,kind:'thinking'},{seq:4,kind:'text',start:0,end:5},
    {seq:5,kind:'tool',tool},{seq:7,kind:'tool',tool:{...tool,status:'succeeded'}},{seq:8,kind:'text',start:5,end:11}]};
  const b:Turn={...base,id:'b',feed:[{seq:6,kind:'prompt'}]};
  const mode={conversationId:'chat',previousMode:'work',mode:'ask',version:1,seq:10} as const;
  const summarize=(input:ReturnType<typeof presentChatFeed>)=>input.map(item=>'change' in item?['mode',item.change.seq]:
    [item.turn.id,item.showPrompt,item.feed?.map(f=>f.seq)]);
  const expected=[['a',true,[1,2,4,5]],['b',true,[6]],['a',false,[7,8]],['mode',10]];
  assert.deepEqual(summarize(presentChatFeed([b,a],[mode])),expected);
  assert.deepEqual(summarize(presentChatFeed([{...a,feed:[...a.feed!,a.feed![2]]},b],[mode])),expected);
  const legacy=presentChatFeed([{...base,id:'legacy',historySeq:0}]);
  assert.deepEqual(summarize(legacy),[['legacy',true,undefined]],'historical text is not fabricated into R6 events');
});

test('native menu policy offers local alternatives in an editable field, read-only copy, and no secret suggestions',()=>{
  const context={isEditable:true,formControlType:'textarea',spellcheckEnabled:true,misspelledWord:'parled',
    dictionarySuggestions:['parled','parled','пароль','bad\u0000','zero\u200b','x'.repeat(65)],
    editFlags:{canUndo:true,canRedo:true,canCut:true,canCopy:true,canPaste:true,canSelectAll:true}};
  assert.deepEqual(editMenuLines(context),[
    {kind:'spell',word:'parled'},{kind:'spell',word:'пароль'},{kind:'learn',word:'parled'},{kind:'separator'},
    {kind:'role',role:'undo'},{kind:'role',role:'redo'},{kind:'separator'},
    {kind:'role',role:'cut'},{kind:'role',role:'copy'},{kind:'role',role:'paste'},{kind:'role',role:'selectAll'}]);
  assert.deepEqual(editMenuLines({...context,isEditable:false}),[{kind:'role',role:'copy'},{kind:'role',role:'selectAll'}]);
  assert.deepEqual(editMenuLines({...context,formControlType:'input-password'}),[{kind:'role',role:'paste'}]);
  assert.deepEqual(editMenuLines({...context,formControlType:'input-password',isEditable:false}),[]);
  assert.deepEqual(editMenuLines({...context,spellcheckEnabled:false}),editMenuLines(context));
  assert.deepEqual(editMenuLines({...context,spellcheckEnabled:false,dictionarySuggestions:[],editFlags:{}}),[]);
});
