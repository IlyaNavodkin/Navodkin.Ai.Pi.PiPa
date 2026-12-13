// Deterministic API double, not a model/provider or an alternate shipping backend.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import contextExtension from '../../../packages/pi-adapter/src/workspace-context-extension.js';
import { createProjectWriteTools } from '../../../packages/pi-adapter/src/project-files-tools.js';
import registerSubagent from '../../../packages/pi-adapter/src/subagent-extension.js';
const MODEL={provider:'local-fixture',id:'example',name:'example',reasoning:true,contextWindow:8192,input:['text','image']}, OTHER={...MODEL,id:'second',input:['text']};
const audit=(cwd,event)=>appendFileSync(join(cwd,'worker-entry-trace.jsonl'),JSON.stringify({pid:process.pid,...event})+'\n');
function takeFault(cwd,point,details={}) {
  const path=join(cwd,'worker-entry-fault.json');let value;
  try {value=JSON.parse(readFileSync(path,'utf8'));}catch(error){if(error.code==='ENOENT')return;throw error;}
  const steps=Array.isArray(value)?value:[value], next=steps[0];
  if(next?.point!==point)return;
  if(steps.length===1)unlinkSync(path);else writeFileSync(path,JSON.stringify(steps.slice(1)));
  audit(cwd,{kind:'fixture-fault',point,behavior:next.behavior,...details});return next.behavior;
}
async function waitForFixtureRelease(cwd) {
  const marker=join(cwd,'worker-entry-release');const end=Date.now()+8500;
  while(!existsSync(marker)){if(Date.now()>end)throw Error('Local SDK fixture release was not written.');await sleep(5);}
  unlinkSync(marker);
}
export const SettingsManager={
  create(_cwd,_agentDir,options){assert.equal(options.projectTrusted,false);return{getGlobalSettings:()=>({packages:['NOT_ALLOWED'],extensions:['NOT_ALLOWED'],defaultThinkingLevel:'low'})}},
  inMemory(data){assert.deepEqual(data,{defaultThinkingLevel:'low'});return data},
};
export class DefaultResourceLoader {
  constructor(options){this.options=options;assert.equal(options.noExtensions,true);assert.equal(options.noSkills,true);assert.equal(options.noContextFiles,true)}
  async reload(){}
  getSkills(){return{skills:[]}}
  getExtensions(){return{errors:[]}}
}
function manager(cwd,dir,file){
  const retained=file?readFileSync(file,'utf8').trim().split('\n').map(line=>JSON.parse(line)):[];
  const header=retained.shift()??{type:'session',id:randomUUID(),cwd};
  let entries=retained,leaf=entries.at(-1)?.id??null;
  return {cwd,header,file:file??(dir&&join(dir,header.id+'.jsonl')),getSessionFile(){return this.file},
    getLeafId(){return leaf},getLeafEntry(){return entries.find(entry=>entry.id===leaf)},
    getEntries(){return [...entries]},
    getBranch(id=leaf){const path=[];let entry=entries.find(x=>x.id===id);while(entry){path.unshift(entry);entry=entries.find(x=>x.id===entry.parentId)}return path},
    branch(id){assert.ok(entries.some(entry=>entry.id===id));leaf=id},
    appendCustomEntry(customType,data){return this.append({type:'custom',customType,data})},
    buildSessionProjection(){return {messages:this.getBranch().filter(entry=>entry.type==='message').map(entry=>entry.message)}},
    createBranchedSession(id){
      assert.ok(dir);
      const subset=this.getBranch(id);
      const path=join(dir,randomUUID()+'.jsonl');
      if(subset.some(record=>record.type==='message')){
        writeFileSync(path,[{...header,id:randomUUID()},...subset].map(record=>JSON.stringify(record)).join('\n')+'\n',{flag:'wx'});
      }
      return path;
    },
    append(record){
      if(record.type==='message'&&!record.message)record={type:'message',message:{role:record.role,content:record.content}};
      const next={id:randomUUID(),parentId:leaf,...record};entries.push(next);leaf=next.id;
      if(this.file){
        if(!existsSync(this.file)){
          if(entries.some(entry=>entry.type==='message'))writeFileSync(this.file,[header,...entries].map(e=>JSON.stringify(e)).join('\n')+'\n');
        }else appendFileSync(this.file,JSON.stringify(next)+'\n');
      }
      return leaf;
    },
  };
}
export const SessionManager={
  inMemory(cwd){return manager(cwd)},create(cwd,dir){return manager(cwd,dir)},
  open(file,dir){return manager(JSON.parse(readFileSync(file,'utf8').split('\n')[0]).cwd,dir,file)},
  forkFrom(sourceFile,cwd,target){const next=manager(cwd,target);const records=readFileSync(sourceFile,'utf8').split('\n');
    writeFileSync(next.file,JSON.stringify(next.header)+'\n'+records.slice(1).join('\n'));return next},
};
// These definitions call the same instrumented filesystem operations used by pinned SDK tools.
export function createWriteToolDefinition(_cwd,options={}) {
  return {name:'write',description:'fixture write',async execute(_id,args){
    if(!options.operations)throw Error('Use Pi Pa project scope for fixture writes.');
    await options.operations.mkdir(dirname(args.path));
    await options.operations.writeFile(args.path,args.content);
    return {content:[{type:'text',text:'written'}]};
  }};
}
export function createEditToolDefinition(_cwd,options={}) {
  return {name:'edit',description:'fixture edit',async execute(_id,args){
    if(!options.operations)throw Error('Use Pi Pa project scope for fixture edits.');
    await options.operations.access(args.path);
    const before=(await options.operations.readFile(args.path)).toString('utf8');
    assert.ok(before.includes(args.oldText));
    await options.operations.writeFile(args.path,before.replace(args.oldText,args.newText));
    return {content:[{type:'text',text:'edited'}]};
  }};
}
export async function createAgentSession(options){
  const {cwd,sessionManager,resourceLoader,tools}=options;
  const hooks={},subs=[];
  const openingFault=takeFault(cwd,'open',{tools:[...tools]});
  if(openingFault==='refuse')throw Error('Local SDK fixture refused this createAgentSession.');
  if(openingFault==='hold')await waitForFixtureRelease(cwd);
  const residual=openingFault==='residual-write';
  const customTools=options.customTools??[];
  const registered=new Map(customTools.map(definition=>[definition.name,definition]));
  const sourceFor=name=>registered.has(name)&&openingFault!=='stock-same-name'?'sdk':'builtin';
  const session={sessionManager,sessionFile:sessionManager.file,sessionId:sessionManager.header.id,
    model:MODEL,thinkingLevel:'low',isStreaming:false,isCompacting:false,pendingMessageCount:0,tools:residual?[...new Set([...tools,'write'])]:[...tools],
    modelRuntime:{getModel(provider,id){
      if(takeFault(cwd,'preflight-model',{model:id})==='reject')return undefined;
      return [MODEL,OTHER].find(m=>m.id===id&&m.provider===provider);
    },async getAvailable(){return[MODEL,OTHER]}},
    getActiveToolNames(){return this.tools},getAllTools(){return [...new Set([...tools,...registered.keys()])].map(name=>({name,
      description: registered.get(name)?.description??'fixture builtin',sourceInfo:{source:sourceFor(name)}}))},
    setActiveToolsByName(next){
      const fault=takeFault(cwd,'set-tools',{asked:[...next]});
      if(residual||fault==='retain')return;
      this.tools=next.filter(name=>tools.includes(name));
    },
    async setModel(model){
      const fault=takeFault(cwd,'set-model',{model:model.id});
      if(fault==='throw-unchanged'){
        sessionManager.append({type:'model_change',fixture:true});
        throw Error('Fixture setter failed after a durable auxiliary event.');
      }
      this.model=model;this.thinkingLevel='low';
      if(fault==='throw-partial')throw Error('Fixture setter failed after a visible change.');
      if(fault==='hold')await waitForFixtureRelease(cwd);
      if(fault==='exit')await new Promise(()=>process.stdout.write('',()=>process.exit(0)));
    },
    setThinkingLevel(level){
      if(takeFault(cwd,'set-thinking',{level})==='retain')return;
      this.thinkingLevel=level;
    },
    async bindExtensions({uiContext}){
      this.ui=uiContext;
      if(resourceLoader.options.additionalExtensionPaths.some(p=>p.endsWith('workspace-context-extension.js'))){
        contextExtension({on(name,callback){hooks[name]=callback},getActiveTools:()=>this.tools});
      }
      if(resourceLoader.options.additionalExtensionPaths.some(p=>p.endsWith('subagent-extension.js'))){
        await registerSubagent({registerTool(definition){registered.set(definition.name,definition)}});
      }
    },subscribe(handler){subs.push(handler)},emit(event){for(const handler of subs)handler(event)},
    async prompt(input){
      this.isStreaming=true;this.cancel=new AbortController();const m={role:'user',content:input};
      const prefix=sessionManager.buildSessionProjection().messages.filter(entry=>entry.role==='user').map(entry=>entry.content);
      sessionManager.append({type:'message',message:m});
      this.emit({type:'message_start',message:m});this.emit({type:'message_end',message:m});
      const opts={systemPromptOptions:{selectedTools:this.tools,sections:{}}};hooks.before_agent_start?.(opts);
      audit(cwd,{kind:'prompt',input,model:this.model.id,thinking:this.thinkingLevel,tools:this.tools,section:opts.systemPromptOptions.sections.pi_pa,prefix});
      if(input.startsWith('fixture-inspection:')){
        const {tool,args}=JSON.parse(input.slice('fixture-inspection:'.length));
        const selected=this.tools.includes(tool)&&sourceFor(tool)==='sdk'?registered.get(tool):undefined;
        let result=undefined;
        if(selected){result=await selected.execute('fixture-read-1',args,this.cancel.signal,undefined,{});}
        audit(cwd,{kind:'fixture-inspection',tool,source:sourceFor(tool),invoked:!!selected,allowed:this.tools.includes(tool),
          ...(result?{isError:result.isError,text:result.content.map(entry=>entry.text).join('\n')}:{} )});
      }
      if(input.startsWith('fixture-write:')){
        const {tool,args}=JSON.parse(input.slice('fixture-write:'.length));
        assert.ok(this.tools.includes(tool));
        const id='fixture-mutation-1';
        this.emit({type:'tool_execution_start',toolName:tool,toolCallId:id,args});
        try{
          const available=await createProjectWriteTools(cwd);
          const result=await available[tool].execute(id,args,this.cancel.signal,undefined,{});
          this.emit({type:'tool_execution_end',toolName:tool,toolCallId:id,isError:false,result});
        }catch(error){
          this.emit({type:'tool_execution_end',toolName:tool,toolCallId:id,isError:true,result:{content:[{type:'text',text:'failed fixture write'}]}});
          throw error;
        }
      }
      if(input==='fixture-untracked'){
        const toolName='fixture_external',toolCallId='fixture-unknown-1';
        this.emit({type:'tool_execution_start',toolName,toolCallId,args:{}});
        this.emit({type:'tool_execution_end',toolName,toolCallId,isError:false,result:{}});
      }
      if(input==='ask the operator'){
        assert.ok(this.tools.includes('ask_human'));
        const question='Confirm fixture answer?',toolCallId='fixture-call-1';
        this.emit({type:'tool_execution_start',toolName:'ask_human',toolCallId,args:{question}});
        this.ui.notify('fixture notification');const answer=await this.ui.input(question,undefined,{signal:this.cancel.signal});
        this.emit({type:'tool_execution_end',toolName:'ask_human',toolCallId,isError:!answer,
          result:{details:{outcome:answer?'answered':this.cancel.signal.aborted?'cancelled':'dismissed'}}});
      }
      if(input==='r10 interrupted phase'||input==='r10 repeated phase'){
        const update=(type,extra={})=>this.emit({type:'message_update',assistantMessageEvent:{type,...extra}})
        update('thinking_start');update('thinking_start');update('thinking_delta',{delta:'FIXTURE_PRIVATE_REASONING_DO_NOT_STORE'})
        if(input==='r10 interrupted phase'){
          if(!this.cancel.signal.aborted)await new Promise(resolve=>this.cancel.signal.addEventListener('abort',resolve,{once:true}))
          this.isStreaming=false
          this.emit({type:'agent_settled',aborted:true})
          return
        }
        update('toolcall_start')
        this.emit({type:'tool_execution_start',toolName:'read',toolCallId:'r10-a',args:{}})
        this.emit({type:'tool_execution_end',toolName:'read',toolCallId:'r10-a',isError:false,result:{content:[]}})
        this.emit({type:'message_end',message:{role:'assistant',stopReason:'toolUse',usage:{input:400,output:25,cacheRead:2,cacheWrite:1}}})
        update('thinking_start');update('thinking_end');update('thinking_end')
        this.emit({type:'message_end',message:{role:'assistant',stopReason:'toolUse',usage:{input:130,output:7,cacheRead:5,cacheWrite:0}}})
        update('thinking_start')
      }
      if(input==='fixture timeline'){
        this.emit({type:'message_update',assistantMessageEvent:{type:'thinking_start'}});
        this.emit({type:'message_update',assistantMessageEvent:{type:'thinking_delta',delta:'FIXTURE_PRIVATE_REASONING_DO_NOT_STORE'}});
        this.emit({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'Prior '}});
        this.emit({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'section'}});
        this.emit({type:'tool_execution_start',toolName:'read',toolCallId:'fixture-timeline',args:{raw:'FIXTURE_PRIVATE_ARGS_DO_NOT_STORE'}});
        await waitForFixtureRelease(cwd);
        this.emit({type:'tool_execution_end',toolName:'read',toolCallId:'fixture-timeline',isError:false,
          result:{content:[{type:'text',text:'FIXTURE_PRIVATE_RESULT_DO_NOT_STORE'}]}});
      }
      if(input==='fixture delegate'){
        if(this.tools.includes('subagent')){
          const toolName='subagent',toolCallId='fixture-delegation-1',args={task:'local bounded child'};
          this.emit({type:'tool_execution_start',toolName,toolCallId,args});
          const result=await registered.get(toolName).execute(toolCallId,args,this.cancel.signal);
          this.emit({type:'tool_execution_end',toolName,toolCallId,isError:result.isError,result});
        }
      }
      if(input==='local bounded child')await waitForFixtureRelease(cwd);
      if(input==='hold fixture turn')await new Promise(resolve=>this.cancel.signal.addEventListener('abort',resolve,{once:true}));
      const aborted=this.cancel.signal.aborted;this.isStreaming=false;
      sessionManager.append({type:'message',role:'assistant',content:'Fixture reply'});
      this.emit({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:'Fixture reply'}});
      this.emit({type:'message_end',message:{role:'assistant',stopReason:aborted?'aborted':'stop'}});
      this.emit({type:'agent_settled',aborted});
    },
    async compact(){this.sessionManager.append({type:'compaction',firstKeptEntryId:'fixture-entry'});return{firstKeptEntryId:'fixture-entry'}},
    async abort(){this.cancel?.abort()},dispose(){this.cancel?.abort();subs.length=0},
  };
  audit(cwd,{kind:'sdk-open',sessionId:session.sessionId,tools:[...tools],toolSources:Object.fromEntries(session.getAllTools().map(x=>[x.name,x.sourceInfo.source])),ephemeral:!session.sessionFile});
  return {session};
}

// Only the synthetic frontmatter used by this harness; production goes through the pinned SDK.
export function getAgentDir(){return process.env.PI_CODING_AGENT_DIR}
export function parseFrontmatter(text){
  const match=/^---\n([\s\S]*?)\n---\r?\n?/.exec(text)
  if(!match)return{frontmatter:{},body:text}
  return {frontmatter:Object.fromEntries(match[1].split('\n').map(line=>[line.slice(0,line.indexOf(':')).trim(),line.slice(line.indexOf(':')+1).trim()])),
    body:text.slice(match[0].length)}
}
export const ModelRuntime = {async create(){return {async getAvailable(){return [MODEL,OTHER]}}}};
