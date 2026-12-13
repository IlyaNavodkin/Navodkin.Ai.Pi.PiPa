import assert from 'node:assert/strict';
import { test } from 'node:test';
import registerWorkspaceContext from '../../packages/pi-adapter/src/workspace-context-extension.js';
import { buildPiPaContext, encodeWorkspaceContext, readWorkspaceContext, WORKSPACE_CONTEXT_ENV, type WorkspaceContext } from '../../packages/pi-adapter/src/workspace-context.js';

const bytes = (body: string) => Buffer.byteLength(`<pi_pa>\n${body}\n</pi_pa>`,'utf8');
const alias = (i: number) => `mcp_${i.toString(16).padStart(32,'0')}`;
const onlyLocal = ['read','grep','find','ls','edit','write','powershell','browser_snapshot','browser_tabs','browser_click','ask_human','subagent'];

test('minimal Pi envelope is byte bounded, ordered by canonical capability and independent of paths, credentials, tool metadata or source order',()=>{
  const mcp=Array.from({length:160},(_,i)=>alias(i));
  const discarded=['C:\\private\\project','/private/fixture/agent.md','secret-fixture-not-a-key','\\\\.\\pipe\\private-channel','ws://127.0.0.1:39101/devtools/browser/demo','</pi_pa>инъекция','mcp_provider_api_key'];
  const flags=[...onlyLocal,...mcp,...discarded];
  const input={mode:'work',scope:'chat',tools:flags} as const;
  const a=buildPiPaContext(input),b=buildPiPaContext({...input,tools:[...flags].reverse().concat(onlyLocal)});
  assert.deepEqual(Buffer.from(a),Buffer.from(b));assert.ok(bytes(a)<=1024);
  assert.match(a,/Mode: Work/);assert.match(a,/project file inspection/);assert.match(a,/project file changes/);
  assert.match(a,/MCP: mcp_/);assert.match(a,/\+\d+ more/);
  for(const entry of discarded)assert.equal(a.includes(entry),false);
  assert.doesNotMatch(a,/<(?:preamble|docs|cwd|pi_pa)>/);
  const ask=buildPiPaContext({mode:'ask',scope:'workflow',tools:['ls',alias(2)]});
  assert.match(ask,/Mode: Ask/);assert.match(ask,/managed workflow step/);assert.match(ask,/do not change files, run commands, or invoke write tools/);
  assert.match(ask,/project file inspection \(ls\)/);assert.doesNotMatch(ask,/file changes \(|project PowerShell|shared browser controls/);
});

test('workflow explains missing file permissions without advertising additional tools', () => {
  for (const tools of [[], ['edit'], ['write'], onlyLocal]) {
    const body = buildPiPaContext({mode:'work', scope:'workflow', tools, diagnostics:['BRW-303','PI-102']})
    assert.match(body, /Report missing file permissions/)
    assert.match(body, /Reply text is not a saved artifact/)
    assert.equal(body.includes('project file changes'), tools.length > 0)
    if (tools.length === 1) assert.ok(body.includes('project file changes (' + tools[0] + ')'))
    assert.ok(bytes(body) <= 1024)
  }
})

test('workspace context serialization carries only typed grant facts and rejects invalid envelopes',()=>{
  const grant:WorkspaceContext={mode:'ask',scope:'chat',tools:['read','read',alias(7),'token=fixture-only','/fixture/private']};
  const encoded=encodeWorkspaceContext(Object.assign(grant,{path:'/tmp/secret-fixture',token:'not-a-key',skillContents:'never include'}));
  assert.deepEqual(Object.keys(JSON.parse(encoded)).sort(),['mode','scope','tools']);
  assert.deepEqual(readWorkspaceContext(encoded),{mode:'ask',scope:'chat',tools:[alias(7),'read']});
  for(const invalid of ['',undefined,'not json','false','null','[]',JSON.stringify({mode:'work',scope:'chat',tools:[{}]}),
    JSON.stringify({mode:'unsafe',scope:'chat',tools:[]}),JSON.stringify({mode:'ask',scope:'unknown',tools:[]}), 'а'.repeat(2100)]) {
    assert.equal(readWorkspaceContext(invalid),undefined);
  }
});

test('real workspace extension adds only pi_pa and intersects revision grants with Pi active names, including an explicit empty selectedTools',()=>{
  type Event = { systemPromptOptions: { sections: Record<string,string>; selectedTools?:string[] } };
  let hook: ((event:Event)=>void)|undefined;
  registerWorkspaceContext({on(name:string,callback:(event:Event)=>void){assert.equal(name,'before_agent_start');hook=callback;},
    getActiveTools(){return ['read','ls','write'];}} as unknown as Parameters<typeof registerWorkspaceContext>[0]);
  assert.ok(hook);
  const old=process.env[WORKSPACE_CONTEXT_ENV];
  try {
    process.env[WORKSPACE_CONTEXT_ENV]=encodeWorkspaceContext({mode:'ask',scope:'chat',tools:['read','ls',alias(5)]});
    const stock={preamble:'Pi preamble',docs:'Pi docs',cwd:'/synthetic/project',addendum:'operator instructions',skills:'frozen skill content'};
    const event:Event={systemPromptOptions:{sections:{...stock},selectedTools:['read','write',alias(5)]}};
    hook(event);
    const {pi_pa,...kept}=event.systemPromptOptions.sections;assert.deepEqual(kept,stock);
    assert.match(pi_pa,/Mode: Ask/);assert.match(pi_pa,/\(read\)/);assert.match(pi_pa,new RegExp(alias(5)));
    assert.doesNotMatch(pi_pa,/project file changes|\/synthetic\/project|frozen skill content/);assert.ok(bytes(pi_pa)<=1024);
    const empty:Event={systemPromptOptions:{sections:{...stock},selectedTools:[]}};hook(empty);
    assert.match(empty.systemPromptOptions.sections.pi_pa,/no application tools/);
    delete process.env[WORKSPACE_CONTEXT_ENV];const unconfigured:Event={systemPromptOptions:{sections:{...stock}}};hook(unconfigured);
    assert.deepEqual(unconfigured.systemPromptOptions.sections,stock);
  } finally {if(old===undefined)delete process.env[WORKSPACE_CONTEXT_ENV];else process.env[WORKSPACE_CONTEXT_ENV]=old;}
});

test('only active Work chat tools advertise workflow design within the shared context budget',()=>{
  const tools=[...onlyLocal,'workflow_catalog','workflow_propose',...Array.from({length:32},(_,i)=>alias(i))];
  const input={tools,scope:'chat',mode:'work',diagnostics:['BRW-303','PI-102','PI-101','BRW-309']} as const;
  const section=buildPiPaContext(input);
  assert.match(section,/workflow_catalog then workflow_propose/);
  assert.ok(bytes(section)<=1024);
  for(const scope of ['workflow','subagent'] as const)assert.doesNotMatch(buildPiPaContext({...input,scope}),/workflow_propose/);
  assert.doesNotMatch(buildPiPaContext({...input,mode:'ask'}),/workflow_propose/);
  assert.doesNotMatch(buildPiPaContext({...input,tools:['workflow_catalog']}),/workflow_catalog/);
});
