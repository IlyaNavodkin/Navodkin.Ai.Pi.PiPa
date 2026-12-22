import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Conversation, PiToolActivity, Turn } from '../../packages/contracts';
import type { WorkflowRunSummary } from '../../packages/contracts/workflow-run';
import { messageWebLink } from '../../packages/contracts/message-links';
import { markdownBlocks, markdownInline } from '../../apps/desktop/renderer/ui/markdown';
import { nextTabIndex } from '../../apps/desktop/renderer/ui/tab-navigation';
import { MAX_OPEN_TREE_BRANCHES, toggleTreeBranch } from '../../apps/desktop/renderer/ui/file-tree';
import { chatAttention, chatExecution, classifyTool, firstUnread, markViewed, nearEnd, projectRuns, readMarks,
  runAttention, runExecution } from '../../apps/desktop/renderer/ui/workbench-state';

const chat: Conversation = { id:'chat-a', projectId:'project-a', title:'Example', mode:'ask' };
const turn=(id:string,data:Partial<Turn>={}):Turn=>({id,conversationId:chat.id,message:'fixture',text:'Local answer',status:'succeeded',error:null,...data});
const tool=(name:string,status:PiToolActivity['status']='succeeded'):PiToolActivity=>({id:name,name,status});
const run=(id:string,status:WorkflowRunSummary['status'],projectId=chat.projectId):WorkflowRunSummary=>({
  id,status,projectId,workflowName:'Real run',revisionId:'r1',revisionNumber:1,desiredState:'running',createdAt:'2026-03-01T12:00:00.000Z',
  updatedAt:'2026-03-01T12:00:02.000Z',controlVersion:1,
});

test('both writers get a bounded Markdown subset with semantic headings, lists, quotes, code and tables',()=>{
  const text='# Demo\n\n1. **First**\n2. `Second`\n\n> Note\n\n```ts\nconst safe = true\n```\n\n| Label | State |\n| --- | :---: |\n| A | *OK* |';
  const blocks=markdownBlocks(text);
  assert.deepEqual(blocks.map(x=>x.kind),['heading','list','quote','code','table']);
  assert.deepEqual(blocks[1],{kind:'list',ordered:true,items:[[{kind:'strong',text:'First'}],[{kind:'code',text:'Second'}]]});
  assert.deepEqual(blocks[3],{kind:'code',language:'ts',text:'const safe = true',closed:true});
  assert.deepEqual(blocks[4],{kind:'table',header:[[{kind:'text',text:'Label'}],[{kind:'text',text:'State'}]],rows:[[[{kind:'text',text:'A'}],[{kind:'emphasis',text:'OK'}]]]});
  assert.equal(markdownBlocks('~~~json\n{}')[0].kind,'code');
  assert.deepEqual(markdownBlocks('~~~json\n{}'),[{kind:'code',language:'json',text:'{}',closed:false}]);
  assert.equal(markdownBlocks('x'.repeat(150_000)).at(-1)?.kind,'cutoff');
});

test('links permit canonical HTTP(S) only; HTML tags, images, credentials, file and script links stay inert',()=>{
  assert.equal(messageWebLink('HTTP://EXAMPLE.COM:80/path'),'http://example.com/path');
  for(const href of ['javascript:run()','file:///c:/secret','data:text/plain,x','pipa://test','//example.org',
    'https://a:b@example.org','https://a@example.org','https://example.org\\file','https://example.org\n/path',0,null,'https://'+'a'.repeat(2200)]) {
    assert.equal(messageWebLink(href),undefined);
  }
  const inlines=markdownInline('<img src="https://example.invalid/x"> ![illustration](https://example.invalid/p.png) [unsafe](file:///a) [doc](https://example.com/a) https://example.com/b.');
  assert.deepEqual(inlines.filter(n=>n.kind==='link'),[
    {kind:'link',href:'https://example.com/a',text:'doc'},
    {kind:'link',href:'https://example.com/b',text:'https://example.com/b'},
  ]);
  assert.equal(inlines.map(n=>n.text).join('').includes('<img'),true);
});

test('tab navigation wraps according to orientation, supports finite bounds and preserves other keys',()=>{
  assert.equal(nextTabIndex(0,2,'ArrowLeft'),1);
  assert.equal(nextTabIndex(1,2,'ArrowRight'),0);
  assert.equal(nextTabIndex(2,3,'ArrowUp','vertical'),1);
  assert.equal(nextTabIndex(2,3,'ArrowRight','vertical'),undefined);
  assert.equal(nextTabIndex(0,3,'End'),2);
  assert.equal(nextTabIndex(2,3,'Home'),0);
  assert.equal(nextTabIndex(3,3,'Home'),undefined);
  assert.equal(nextTabIndex(0,2,'Tab'),undefined);
});

test('file tree caps open branches and collapses only the selected directory and its descendants',()=>{
  let open: ReadonlySet<string>=new Set(['src','src/docs','src/docs/ru','src-old']);
  open=toggleTreeBranch(open,'src');
  assert.deepEqual([...open],['src-old']);
  for(let i=0;i<MAX_OPEN_TREE_BRANCHES-1;i++) open=toggleTreeBranch(open,'folder-'+i);
  assert.equal(open.size,MAX_OPEN_TREE_BRANCHES);
  assert.equal(toggleTreeBranch(open,'overflow'),open);
  assert.equal(toggleTreeBranch(toggleTreeBranch(open,'folder-0'),'new').has('new'),true);
});

test('chat stop/wait/result comes from execution evidence, independent of unread revisions',()=>{
  const pending=turn('running',{status:'running',text:''}), done=turn('done',{historySeq:1}), failed=turn('fall',{historySeq:2,status:'interrupted'});
  assert.equal(chatExecution(chat,[pending],true),'waiting');
  assert.equal(chatExecution(chat,[pending],false),'active');
  assert.equal(chatExecution({...chat,runtimeBlocked:true},[pending],true),'stopped');
  const paused=turn('paused',{status:'queued',queue:{paused:true,position:1,next:false}});
  assert.equal(chatExecution(chat,[done,paused],false),'stopped');
  assert.equal(chatExecution(chat,[pending,paused],false),'active');
  assert.equal(chatExecution(chat,[paused],true),'waiting');
  assert.equal(chatExecution(chat,[done],false),'done');
  assert.equal(chatExecution(chat,[done,failed],false),'stopped');
  const queued=turn('queued',{status:'queued',queue:{paused:false,position:1,next:false}});
  const recovery:Conversation={...chat,queueRecoveryVersion:1,queueRecovery:{turnIds:[failed.id],worker:'stopped'}};
  assert.equal(chatExecution(recovery,[done,failed,queued],false),'stopped');
  assert.equal(chatExecution({...chat,queueRecoveryVersion:2},[done,failed,queued],false),'active');
  assert.equal(chatExecution({...chat,queueRecoveryVersion:2},[done,failed,paused],false),'stopped');
  assert.equal(chatAttention([pending]),undefined);
  assert.equal(chatAttention([pending,done]),chatAttention([done]));
  assert.equal(firstUnread([done,failed],chatAttention([done])),'fall');
  assert.equal(firstUnread([done,failed],chatAttention([done,failed])),undefined);
});

test('read marking retains opaque revision stamps only; new content in the same turn remains unread',()=>{
  const a=turn('a',{status:'running',text:'partial',historySeq:8}),b=turn('b',{historySeq:10,text:'Some message never written to local attention'});
  const baseline=chatAttention([a])!;
  const changed=turn('a',{status:'running',text:'new partial chunk',historySeq:8});
  assert.equal(firstUnread([changed,b],baseline),'a');
  assert.equal(firstUnread([a,b],baseline),'b');
  const storage=markViewed({},'chat:'+chat.id,chatAttention([b]));
  assert.equal(markViewed(storage,'chat:'+chat.id,chatAttention([b])),storage);
  const wire=JSON.stringify({...storage,secret:'ignored by attention'});
  assert.equal(wire.includes(b.text),false);
  assert.deepEqual(readMarks(wire),storage);
  assert.deepEqual(readMarks('x'.repeat(250_000)),{});
  assert.equal(nearEnd(1000,650,300),true);
  assert.equal(nearEnd(1000,600,300),false);
});

test('workflow attention prioritizes independent actual runs only for the selected project',()=>{
  const runs=[run('finished','succeeded'),run('live','running'),run('waiting','waiting_approval'),run('foreign','running','other'),run('stopped','paused')];
  assert.deepEqual(projectRuns(runs,chat.projectId).map(row=>row.id),['waiting','live','stopped','finished']);
  assert.deepEqual(projectRuns(runs,'other').map(row=>row.id),['foreign']);
  assert.equal(runExecution('waiting_approval'),'waiting');
  assert.equal(runExecution('accepted_partial'),'done');
  assert.notEqual(runAttention(runs[2]),runAttention({...runs[2],status:'running',controlVersion:2}));
});

test('tool kinds preserve explicit sound categories without treating unknown names as successful behavior',()=>{
  assert.deepEqual(['read','grep','edit','powershell','browser_pointer','ask_human','subagent','mcp__test__look','unexpected']
    .map(name=>classifyTool(tool(name,'unknown'))),['read','read','change','command','browser','question','delegation','external','other']);
});
