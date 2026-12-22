// A deterministic JSONL peer for adapter/IPC tests. It never uses the SDK, network,
// shell, provider credentials or browser. Only its temporary cwd is written.
const { mkdirSync, writeFileSync, appendFileSync, copyFileSync }=require('node:fs');
const { join }=require('node:path');
const { createInterface }=require('node:readline');
const io=createInterface({input:process.stdin,crlfDelay:Infinity});
const write=(msg)=>process.stdout.write(JSON.stringify(msg)+'\n');
const success=(id,data)=>write({type:'response',id,ok:true,data});
const denied=(id,error='fixture rejected')=>write({type:'response',id,ok:false,error});
const commands=['open','rebind','fork','prompt','configure','steer','follow_up','abort','compact','get_state','verify_capabilities','get_available_models','ui_response','close'];
const models=[{provider:'fixture-adapter',id:'local',name:'Test model',reasoning:true},{provider:'fixture-adapter',id:'other',name:'Other model',reasoning:true},
  {provider:'fixture-adapter',id:'partial',name:'Partial state fixture',reasoning:true},{provider:'fixture-adapter',id:'stale',name:'Stale response fixture',reasoning:true},
  {provider:'fixture-adapter',id:'lost',name:'Lost configuration fixture',reasoning:true}];
let options,allowed=[],active=[],model=models[0],thinking='off',running,ui=0,transcript;
const finished=new Set();
const state=()=>({model:{provider:model.provider,id:model.id,name:model.name},thinkingLevel:thinking,isStreaming:!!running,isCompacting:false,
  sessionId:`fixture-${process.pid}`,sessionFile:transcript,pendingMessageCount:0,tools:active,
  ...(running?.progress?{execution:running.progress}:{}),
  ...(options?.inspection && options.instructions!=='fixture-undemonstrated-inspection'?{projectInspection:'bounded'}:{})});
const output=(delta)=>write({type:'text',delta});
const audit=(op,fields={})=>appendFileSync(join(process.cwd(),'fixture-transport.jsonl'),JSON.stringify({op,pid:process.pid,...fields})+'\n');
function settle(status){const id=running.id;running=undefined;write({type:'settled',aborted:status==='aborted'});success(id,{status});}
function startOpen(c){
  const precedingTools=active;
  options=c.options;allowed=[...(options.tools??[])];active=[...(options.activeTools??allowed)];
  if(c.type==='rebind'&&options.instructions==='fixture-residual-write')active=[...new Set([...active,...precedingTools])];
  transcript=options.sessionFile??join(options.sessionDir,'test.jsonl');
  mkdirSync(options.sessionDir,{recursive:true});
  if(!options.sessionFile)writeFileSync(transcript,JSON.stringify({type:'session',id:`fixture-${process.pid}`,cwd:options.cwd})+'\n');
  if(c.type==='open'||options.model){model=models.find(m=>`${m.provider}/${m.id}`===options.model)??models[0];}
  if(c.type==='open'||options.thinking){thinking=!options.thinking||options.thinking==='default'?'off':options.thinking;}
  audit(c.type,{revision:options.version,ephemeral:!!options.ephemeral,tools:active,section:options.privateEnv?.PIPA_WORKSPACE_CONTEXT});
  return {state:state(),capabilities:{protocolVersion:options.instructions==='fixture-wrong-handshake'?0:options.version,commands,ui:{bridge:true,methods:['input','notify']}}};
}
function configuration(c){
  const config=c.config;const modelChoice=config.model && models.find(m=>m.provider===config.model.provider&&m.id===config.model.id);
  const reject=config.model&&!modelChoice,partial=modelChoice?.id==='partial';
  if(!reject){
    if(modelChoice)model=modelChoice;
    if(config.thinkingLevel&&!partial)thinking=config.thinkingLevel==='default'?'off':config.thinkingLevel;
    if(config.activeTools&&!partial)active=config.activeTools.filter(t=>allowed.includes(t));
  }
  const requestedTools=config.activeTools;
  audit('configure',{revision:c.revision,thinking,tools:active});
  if(modelChoice?.id==='lost')return setTimeout(()=>process.exit(0),100);
  const target=requestedTools?.filter(t=>allowed.includes(t))??active;
  const deniedTools=requestedTools?.filter(t=>!allowed.includes(t))??[];
  const residualTools=active.filter(t=>!target.includes(t)),missingTools=target.filter(t=>!active.includes(t));
  const reply=()=>success(c.id,{revision:modelChoice?.id==='stale'?c.revision+1:c.revision,
    outcome:reject?'rejected':partial?'partial':'applied',reason:reject?'preflight_rejected':partial?'setter_uncertain':'confirmed',
    state:state(),activeTools:active,deniedTools,missingTools,residualTools,
    ...(requestedTools?{requestedTools}:{}),mismatchedTools:[...new Set([...(requestedTools?.filter(t=>!active.includes(t))??[]),...residualTools])].sort()});
  if(partial)return setTimeout(reply,100);
  return reply();
}
io.on('line',(line)=>{
  const c=JSON.parse(line);
  switch(c.type){
    case 'open_catalog':return success(c.id,{version:c.version});
    case 'open': return success(c.id,startOpen(c));
    case 'rebind': return success(c.id,{state:startOpen(c).state});
    case 'fork':{
      const file=join(c.targetDir,'fixture-fork.jsonl');copyFileSync(c.sourceFile,file);audit('fork');return success(c.id,{file});
    }
    case 'get_state':
      if(running?.missOnce){running.missOnce=false;return;}
      return setTimeout(()=>success(c.id,state()),10);
    case 'get_available_models':return success(c.id,{models});
    case 'verify_capabilities':{
      const missingTools=c.projectTools.filter(x=>!allowed.includes(x));
      const missingSkills=c.skills.filter(x=>!options.skills.some(path=>path.includes(x)));
      return success(c.id,{ready:!missingTools.length&&!missingSkills.length,missingTools,missingSkills});
    }
    case 'configure':return configuration(c);
    case 'prompt':{
      audit('prompt',{content:c.message,tools:active,model:model.id});running={id:c.id};
      if(c.message==='responsive-stall'){
        running.missOnce=true;running.progress={id:c.id,revision:1,phase:'model'};
        write({type:'execution',progress:running.progress});
        return setTimeout(()=>{
          if(running?.id!==c.id)return;
          running.progress={id:c.id,revision:2,phase:'writing'};write({type:'execution',progress:running.progress});
          output('recovered');settle('succeeded');
        },950);
      }
      if(c.message==='freeze-worker'){
        output('partial before freeze');
        return setImmediate(()=>{Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10_000);});
      }
      if(c.message==='close-transport'){
        output('fixture delta before exit');process.stdout.write('',()=>process.exit(0));return;
      }
      if(c.message==='reject-fixture'){running=undefined;return denied(c.id,'provider raw fixture-secret never returned');}
      if(c.message==='utf8-fragments'){
        const bytes=Buffer.from(JSON.stringify({type:'text',delta:'line\u2028break🙂'})+'\n');
        const boundary=bytes.indexOf(Buffer.from('🙂'))+1;
        process.stdout.write(bytes.subarray(0,boundary));
        return setImmediate(()=>{process.stdout.write(bytes.subarray(boundary));settle('succeeded');});
      }
      if(c.message.startsWith('operator-')){
        write({type:'ui_request',requestId:'ui-999',method:'input',payload:{title:'Unbound form'},expectsResponse:true});
        const question='Which local fixture?';running.ui=`ui-${++ui}`;running.call='fixture-operator-call';running.scenario=c.message;
        running.progress={id:c.id,revision:1,phase:'waiting_user'};write({type:'execution',progress:running.progress});
        write({type:'human_tool',phase:'start',callId:running.call,question});
        const form={type:'ui_request',requestId:running.ui,method:'input',payload:{title:question},expectsResponse:true};
        write(form);write(form);
        if(c.message==='operator-expiry'){
          write({type:'human_tool',phase:'end',callId:'different-call',outcome:'answered',isError:false});
          write({type:'human_tool',phase:'end',callId:running.call,outcome:'expired',isError:true});return settle('succeeded');
        }
        return;
      }
      if(c.message==='need-operator'){
        write({type:'ui_request',requestId:`notify-${++ui}`,method:'notify',payload:{message:'Only a notice'},expectsResponse:false});
        running.ui=`ui-${++ui}`;
        return write({type:'ui_request',requestId:running.ui,method:'input',payload:{title:'Continue with this local fixture?'},expectsResponse:true});
      }
      if(c.message==='wait-for-stop'){write({type:'input_state',ready:true});return;}
      output('fixture response');return settle('succeeded');
    }
    case 'ui_response':{
      if(running?.ui===c.requestId){
        finished.add(c.requestId);success(c.id,{disposition:'accepted'});
        if(running.scenario==='operator-loss'){
          write({type:'human_tool',phase:'end',callId:'different-call',outcome:'answered',isError:false});
          return process.stdout.write('',()=>process.exit(0));
        }
        if(running.call){const answered=c.status==='resolved';write({type:'human_tool',phase:'end',callId:running.call,outcome:answered?'answered':'dismissed',isError:!answered});}
        output('operator replied');return settle('succeeded');
      }
      return success(c.id,{disposition:finished.has(c.requestId)?'already_resolved':'unknown_request'});
    }
    case 'steer': case 'follow_up':{
      if(!running||c.message==='server-rejected')return denied(c.id);
      if(c.message==='loss-before-ack')return process.exit(0);
      success(c.id,{disposition:'queued'});
      if(c.message==='loss-after-ack')return process.stdout.write('',()=>process.exit(0));
      write({type:'input_outcome',id:'unrelated-id',outcome:'unknown'});
      return write({type:'input_outcome',id:c.id,outcome:c.message==='declined'?'not_delivered':'delivered'});
    }
    case 'abort':{
      if(running?.ui){finished.add(running.ui);write({type:'ui_closed',requestId:running.ui,status:'cancelled'});}
      if(running?.call)write({type:'human_tool',phase:'end',callId:running.call,outcome:'cancelled',isError:true});
      if(running)settle('aborted');return success(c.id,{status:'aborted'});
    }
    case 'compact':{
      if(options.instructions==='fixture-compaction-loss')return process.exit(0);
      return success(c.id,{status:options.instructions==='fixture-empty-compaction'?'not_needed':'succeeded'});
    }
    case 'close':audit('close');success(c.id);return io.close();
    default:return denied(c.id);
  }
});
