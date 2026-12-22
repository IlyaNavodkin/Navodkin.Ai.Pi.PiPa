import {workflowResponse,workflowTools} from './workflow-tools.js';
import { isHumanChoices } from "../../contracts/human-questions.js";
import { FileTurnCoverage } from '../../pi-adapter/src/rewind-evidence.js';
import { isRewindId, TURN_BOUNDARY } from '../../contracts/chat-rewind.js';
import { makeTranscriptPrefix } from './rewind-transcript.js';
import { existsSync } from 'node:fs';
import { createInterface } from "node:readline";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { ASK_HUMAN_CAPABILITY, PI_THINKING_LEVELS } from "../../contracts/index.js";
import {safePiRetry,type PiExecutionPhase,type PiRetryStatus} from '../../contracts/activity-display.js';
import { isAskTool } from "../../contracts/chat-policy.js";
import { MAX_AGENT_SKILLS } from "../../contracts/skills.js";
import { createAskToolDefinitions } from "../../pi-adapter/src/ask-project-inspection.js";
import { ChatActivity } from "../../pi-adapter/src/chat-activity.js";
import { encodeWorkspaceContext, readWorkspaceContext, WORKSPACE_CONTEXT_ENV } from "../../pi-adapter/src/workspace-context.js";
import { privateToolEnvironment } from "../../pi-adapter/src/project-tools-config.js";
import { isRecord } from "../../pi-adapter/src/session.js";
import { ConfigurationGate } from "./configuration.js";
import {
  MAX_WORKER_INPUT_LINE, WORKER_PROTOCOL_VERSION, type WorkerCapabilities, type WorkerCapabilitiesHandshake, type WorkerCommand,
  type WorkerConfiguration, type WorkerEvent, type WorkerModel, type WorkerOpenOptions, type WorkerResponse,
  type WorkerState, type WorkerProgress,type WorkerTurnResult, type WorkerUiDisposition, type WorkerUiStatus,
} from "../../pi-adapter/src/worker-protocol.js";
import type { AgentSession, AgentSessionEvent, ExtensionUIContext } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };

type Session = AgentSession;
const boundedSessions = new WeakSet<Session>();
import {isChatImage, type ChatImage} from '../../contracts/chat-image.js';
import {maxMarkBytes} from '../../contracts/browser-picker.js';
import {promptFailure} from '../../pi-adapter/src/prompt-failure.js';

function validMarkImages(value:unknown):value is readonly ChatImage[]{
  return Array.isArray(value)&&value.length>=1&&value.length<=4&&value.every(image=>
    isChatImage(image)&&image.width<=512&&image.height<=384&&Buffer.byteLength(image.base64,'base64')<=maxMarkBytes);
}
const UI_METHODS = ["input", "notify"] as const;
const THINKING: ReadonlySet<string> = new Set(PI_THINKING_LEVELS);
function send(record: WorkerResponse | WorkerEvent): void { process.stdout.write(JSON.stringify(record)+"\n"); }

function modelIdentity(model: unknown): WorkerState["model"] {
  if (!model || typeof model !== "object") return;
  const { provider, id, name } = model as { provider?: unknown; id?: unknown; name?: unknown };
  if (typeof provider !== "string" || typeof id !== "string" || !provider || !id) return;
  return { provider, id, ...(typeof name === "string" ? { name } : {}) };
}

function stateOf(session: Session): WorkerState {
  return {
    ...(boundedSessions.has(session) ? { projectInspection: "bounded" as const } : {}),
    model: modelIdentity(session.model),
    thinkingLevel: session.thinkingLevel,
    isStreaming: session.isStreaming,
    isCompacting: session.isCompacting,
    sessionId: session.sessionId,
    sessionFile: session.sessionFile,
    pendingMessageCount: session.pendingMessageCount,
    tools: session.getActiveToolNames(),
  };
}

let skills: { name: string }[] = [];
const pendingUi = new Map<string, (status: WorkerUiStatus, value?: string) => void>();
// Ограниченный набор закрытых запросов: отличает гонку от чужого идентификатора.
const resolvedUi: string[] = [];
const RESOLVED_UI_MEMORY = 32;
let uiSequence = 0;

function rememberResolved(requestId: string): void {
  resolvedUi.push(requestId);
  if (resolvedUi.length > RESOLVED_UI_MEMORY) resolvedUi.shift();
}

// Мост Extension UI. Pi вызывает только те методы, которые использует расширение,
// поэтому остальные объявлены заглушками и в возможностях не обещаются.
function createUiContext(): ExtensionUIContext {
  const noop = (): void => {};
  const request = (method: string, payload: Record<string, unknown>, signal?: AbortSignal): Promise<{ status: WorkerUiStatus; value?: string }> => {
    if (signal?.aborted) return Promise.resolve({ status: "cancelled" });
    const requestId = `ui-${++uiSequence}`;
    return new Promise((resolve) => {
      const finish = (status: WorkerUiStatus, value?: string): void => {
        pendingUi.delete(requestId);
        rememberResolved(requestId);
        signal?.removeEventListener("abort", onAbort);
        resolve({ status, ...(value === undefined ? {} : { value }) });
      };
      const onAbort = (): void => {
        if (!pendingUi.has(requestId)) return;
        pendingUi.delete(requestId);
        rememberResolved(requestId);
        send({ type: "ui_closed", requestId, status: "cancelled" });
        resolve({ status: "cancelled" });
      };
      pendingUi.set(requestId, finish);
      signal?.addEventListener("abort", onAbort, { once: true });
      send({ type: "ui_request", requestId, method, payload, expectsResponse: true });
    });
  };
  const context = {
    select: () => Promise.resolve(undefined),
    confirm: () => Promise.resolve(false),
    input: async (title: string, placeholder?: string, opts?: { signal?: AbortSignal }) => {
      const result = await request("input", { title, ...(placeholder === undefined ? {} : { placeholder }) }, opts?.signal);
      return result.status === "resolved" ? result.value : undefined;
    },
    editor: () => Promise.resolve(undefined),
    notify: (message: string, type?: string): void => {
      // Уведомление не ждёт ответа и не попадает в набор ожидающих.
      send({
        type: "ui_request", requestId: `ui-${++uiSequence}`, method: "notify",
        payload: { message, ...(type ? { type } : {}) }, expectsResponse: false,
      });
    },
    onTerminalInput: () => () => {},
    setStatus: noop,
    setWorkingMessage: noop,
    setWorkingVisible: noop,
    setWorkingIndicator: noop,
    setHiddenThinkingLabel: noop,
    setWidget: noop,
    setFooter: noop,
    setEditorComponent: noop,
    getEditorComponent: () => undefined,
    pasteToEditor: noop,
  };
  // Остальные члены интерфейса относятся к терминальному UI и не вызываются в chat.
  return context as unknown as ExtensionUIContext;
}

function privateEnvironment(next:WorkerOpenOptions):void {
  const values=Object.entries(next.privateEnv??{});
  if(values.some(([key,v])=>!privateToolEnvironment.has(key)||typeof v!=="string"||v.length>65_536||v.includes("\0"))) {
    throw Error("Invalid private worker resources.");
  }
  for(const key of Object.keys(process.env))if(privateToolEnvironment.has(key.toUpperCase()))delete process.env[key];
  for(const [key,value] of values)process.env[key]=value;
}
function sameSet(a:readonly string[],b:readonly string[]){return a.length===b.length&&new Set(b).size===b.length&&a.every(x=>b.includes(x));}
function sameResources(a:WorkerOpenOptions,b:WorkerOpenOptions):boolean{
  const env=(o:WorkerOpenOptions)=>Object.entries(o.privateEnv??{}).filter(([k])=>k!==WORKSPACE_CONTEXT_ENV).sort(([a],[b])=>a.localeCompare(b));
  return JSON.stringify(env(a))===JSON.stringify(env(b))&&a.instructions===b.instructions&&sameSet(a.extensionPaths,b.extensionPaths)&&
    sameSet(a.skills,b.skills)&&sameSet(a.tools,b.tools)&&a.model===b.model&&a.thinking===b.thinking&&
    // Work and Ask can declare the same four tool names. They do not have the same executors.
    JSON.stringify(a.inspection)===JSON.stringify(b.inspection);
}

function validateInspection(options: WorkerOpenOptions): void {
  const context = readWorkspaceContext(options.privateEnv?.[WORKSPACE_CONTEXT_ENV]);
  const inspected = options.inspection;
  if (!inspected) {
    if (context?.mode === "ask") throw Error("Ask requires a confirmed inspection policy.");
    return;
  }
  const files = inspected.skillFiles;
  const approvedExtensions = [join(__dirname, "../../pi-adapter/src/workspace-context-extension.js")];
  if (options.tools.includes(ASK_HUMAN_CAPABILITY)) {
    approvedExtensions.push(join(__dirname, "../../pi-adapter/src/human-question-extension.js"));
  }
  if (context?.mode !== "ask" || context.scope !== "chat" || options.ephemeral || !sameSet(context.tools, options.tools) ||
      options.tools.some(tool => !isAskTool(tool)) || !sameSet(approvedExtensions, options.extensionPaths) ||
      Object.keys(options.privateEnv ?? {}).some(key => key !== WORKSPACE_CONTEXT_ENV) ||
      !Array.isArray(files) || files.length > MAX_AGENT_SKILLS || !files.every(file => file &&
        typeof file.filePath === "string" && isAbsolute(file.filePath) && !(process.platform === "win32" && !/^[a-z]:[\\/]/iu.test(file.filePath)) &&
        /[\\/]SKILL\.md$/u.test(file.filePath) && typeof file.sha256 === "string" && /^[a-f0-9]{64}$/u.test(file.sha256)) ||
      !sameSet(files.map(file => file.filePath), options.skills) ||
      process.platform === "win32" && !/^[a-z]:[\\/]/iu.test(options.cwd)) {
    throw Error("Worker refused an unconfirmed Ask capability.");
  }
}

async function openSession(options:WorkerOpenOptions):Promise<Session>{
  if(options.version!==WORKER_PROTOCOL_VERSION)throw Error("Worker protocol version mismatch.");
  validateInspection(options);
  const {createAgentSession,DefaultResourceLoader,SettingsManager,SessionManager}=await import("@earendil-works/pi-coding-agent");
  const inspectionTools = options.inspection ? await createAskToolDefinitions(options.cwd, options.tools, options.inspection) : undefined;
  privateEnvironment(options);
  process.chdir(options.cwd);
  // Do not feed Pi's package resolver project or profile package/extension settings. The workspace
  // supplies the trusted extension list and pinned skills; only data-only user runtime preferences carry across.
  const prefs=SettingsManager.create(options.cwd,options.agentDir,{projectTrusted:false}).getGlobalSettings();
  const preferenceKeys=["defaultProvider","defaultModel","defaultThinkingLevel","modelThinkingLevels","enabledModels",
    "steeringMode","followUpMode","compaction","retry","thinkingBudgets","transport","images","httpIdleTimeoutMs","websocketConnectTimeoutMs"] as const;
  const settingsManager=SettingsManager.inMemory(Object.fromEntries(preferenceKeys.filter(key=>Object.hasOwn(prefs,key))
    .map(key=>[key,Reflect.get(prefs,key)])),{projectTrusted:false});
  // The SDK tool context exposes the active model but not the session's image preference.
  process.env.PI_PA_BLOCK_IMAGES=settingsManager.getBlockImages?.()===true?'1':'0'
  const resourceLoader=new DefaultResourceLoader({cwd:options.cwd,agentDir:options.agentDir,settingsManager,
    noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,noContextFiles:true,
    disabledBuiltinExtensions:["mcp","codemode"], systemPrompt:"",
    appendSystemPromptOverride:()=>options.instructions ? [options.instructions] : [],
    additionalExtensionPaths:[...options.extensionPaths],additionalSkillPaths:[...options.skills]});
  await resourceLoader.reload();
  if(resourceLoader.getExtensions().errors.length)throw Error("SDK could not load approved resources.");
  skills=resourceLoader.getSkills().skills.map(skill=>({name:skill.name}));
  if(options.expectedSkills&&!sameSet(options.expectedSkills,skills.map(s=>s.name)))throw Error("SDK did not load exactly the approved skills.");
  const sessionManager=options.ephemeral?SessionManager.inMemory(options.cwd):options.sessionFile
    ?SessionManager.open(options.sessionFile,options.sessionDir):SessionManager.create(options.cwd,options.sessionDir);
  const {session,modelFallbackMessage}=await createAgentSession({cwd:options.cwd,agentDir:options.agentDir,
    resourceLoader,settingsManager,sessionManager,tools:[...options.tools],
    ...(!inspectionTools && options.tools.includes("pipa_capabilities") ? { customTools: await workflowTools(send,options.tools) } : {}),
    ...(inspectionTools ? { customTools: inspectionTools, excludeTools: ["mcp__*","codemode","tool_search"] } : {})});
  try{
    if(modelFallbackMessage&&!options.model)throw Error("Pi could not restore the transcript model.");
    await session.bindExtensions({uiContext:createUiContext()});
    // Pi also has a stock bash tool. Require the approved project extension.
    if (options.tools.includes("bash")) {
      const context = readWorkspaceContext(options.privateEnv?.[WORKSPACE_CONTEXT_ENV]);
      const extension = join(__dirname, "../../pi-adapter/src/project-tools-extension.js");
      if (process.platform !== "darwin" || context?.mode !== "work" || context.scope !== "chat" ||
          !session.getAllTools().some(tool => tool.name === "bash" && tool.sourceInfo.path === extension)) {
        throw Error("SDK did not bind the approved project Bash tool.");
      }
    }
    if(options.model){
      const separator=options.model.indexOf("/"),provider=options.model.slice(0,separator),id=options.model.slice(separator+1);
      if(separator<1||!id)throw Error("Invalid requested model.");
      const model=session.modelRuntime.getModel(provider,id);
      if(!model)throw Error("Requested model is unavailable.");
      if(session.model?.provider!==provider||session.model?.id!==id||options.thinking==="default")await session.setModel(model);
    }
    if(options.thinking&&options.thinking!=="default")session.setThinkingLevel(options.thinking as Session["thinkingLevel"]);
    if(!sameSet(options.tools,session.getActiveToolNames())){
      session.setActiveToolsByName([...options.tools]);
      if(!sameSet(options.tools,session.getActiveToolNames()))throw Error("SDK did not activate exactly the approved tools.");
    }
    if (inspectionTools) {
      const registered = session.getAllTools();
      if (!sameSet(options.tools, registered.map(tool => tool.name)) || inspectionTools.some(wanted =>
          !registered.some(tool => tool.name === wanted.name && tool.description === wanted.description && tool.sourceInfo.source === "sdk"))) {
        throw Error("SDK did not bind verified project inspection tools.");
      }
      boundedSessions.add(session);
    }
    return session;
  }catch(error){session.dispose();throw error;}
}

type Input={id:string;message:string;started:boolean;progress:"waiting"|"queued"};
function userText(message:unknown):string|undefined{
  if(!isRecord(message)||message.role!=="user")return;
  if(typeof message.content==="string")return message.content;
  if(Array.isArray(message.content)&&message.content.length===1&&isRecord(message.content[0])&&message.content[0].type==="text"&&
     typeof message.content[0].text==="string")return message.content[0].text;
}
async function openCatalog() {
  const agentDir=process.env.PI_CODING_AGENT_DIR;
  if(!agentDir||!isAbsolute(agentDir))throw Error("Invalid agent directory");
  const entry="./catalog/catalog.mjs";
  type Api = Pick<typeof import("@earendil-works/pi-coding-agent",{with:{"resolution-mode":"import"}}),"ModelRuntime"> &
    Pick<typeof import("@earendil-works/pi-ai",{with:{"resolution-mode":"import"}}),"getSupportedThinkingLevels">;
  // Source and tsc-only runs use the same public APIs without the prebuilt bundle.
  const api:Api=typeof __dirname!=="undefined"&&existsSync(join(__dirname,entry))
    ? await import(entry)
    : {ModelRuntime:(await import("@earendil-works/pi-coding-agent")).ModelRuntime,
       getSupportedThinkingLevels:(await import("@earendil-works/pi-ai")).getSupportedThinkingLevels};
  const registry=await api.ModelRuntime.create({authPath:join(agentDir,"auth.json"),modelsPath:join(agentDir,"models.json")});
  return {registry,getSupportedThinkingLevels:api.getSupportedThinkingLevels};
}

async function main():Promise<void>{
  let catalog:Awaited<ReturnType<typeof openCatalog>>|undefined;
  let session:Session|undefined, options:WorkerOpenOptions|undefined;
  let active=false, compacting=false, closing=false, bindingFailed=false, didSettle=false, aborted=false, primaryEnded=false, aborting=false;
  let lastStopReason:unknown, activity:ChatActivity|undefined, extra:Input|undefined;
  let failureCode:string|undefined;
  let coverage:FileTurnCoverage|undefined;
  let configurationRevision=-1;
  let execution:WorkerProgress|undefined;
  const liveTools=new Map<string,boolean>();
  function beginExecution(id:string,phase:PiExecutionPhase){
    liveTools.clear();execution={id,phase,revision:1};send({type:'execution',progress:execution});
  }
  function progress(phase?:PiExecutionPhase,retry?:PiRetryStatus){
    if(!execution)return;
    const nextPhase=phase??execution.phase,nextRetry=phase===undefined?execution.retry:retry;
    const changed=nextPhase!==execution.phase||JSON.stringify(nextRetry)!==JSON.stringify(execution.retry);
    execution={id:execution.id,revision:execution.revision+1,phase:nextPhase,...(nextRetry?{retry:nextRetry}:{})};
    if(changed)send({type:'execution',progress:execution});
  }
  function toolPhase():PiExecutionPhase{return [...liveTools.values()].some(Boolean)?'waiting_user':liveTools.size?'tool':'model';}
  function observeExecution(event:AgentSessionEvent){
    if(!execution)return;
    switch(event.type){
      case 'agent_start':case 'turn_start':progress('model');break;
      case 'message_start':if(event.message.role==='assistant')progress('model');else progress();break;
      case 'message_update':{
        const type=event.assistantMessageEvent?.type;
        if(type==='thinking_start'||type==='thinking_delta')progress('thinking');
        else if(type==='text_start'||type==='text_delta')progress('writing');
        else progress();
        break;
      }
      case 'tool_execution_start':liveTools.set(event.toolCallId,event.toolName===ASK_HUMAN_CAPABILITY);progress(toolPhase());break;
      case 'tool_execution_update':progress();break;
      case 'tool_execution_end':liveTools.delete(event.toolCallId);progress(toolPhase());break;
      case 'compaction_start':progress('compacting');break;
      case 'compaction_end':progress(compacting||primaryEnded&&!event.willRetry?'finishing':'preparing');break;
      case 'auto_retry_start':progress('retrying',safePiRetry(event));break;
      case 'summarization_retry_scheduled':progress('compacting',safePiRetry(event));break;
      case 'auto_retry_end':progress('model');break;
      case 'agent_end':case 'agent_settled':progress('finishing');break;
      case 'message_end':case 'entry_appended':progress();break;
    }
  }
  const gate=new ConfigurationGate();
  const capabilities:WorkerCapabilitiesHandshake={protocolVersion:WORKER_PROTOCOL_VERSION,imagePrompt:true,markImages:true,
    commands:["open_catalog","open","rebind","fork","rewind","prompt","steer","follow_up","abort","compact","configure","ui_response","workflow_response","get_state","verify_capabilities","get_available_models","close"],
    ui:{bridge:true,methods:[...UI_METHODS]}};
  const ready=()=>!!(active&&primaryEnded&&!extra&&!aborting&&!didSettle&&session?.pendingMessageCount===0);
  const reportReady=()=>send({type:"input_state",ready:ready()});
  function finishExtra(outcome:"delivered"|"not_delivered"|"unknown"){
    if(extra){send({type:"input_outcome",id:extra.id,outcome});extra=undefined;}
  }
  function subscribe(current:Session){
    current.subscribe(event=>{
      observeExecution(event);
      if(!active)return;
      if(event.type==="message_start" && event.message.role==="assistant")send({type:"assistant_start"});
      if(event.type==="message_update"){
        const update=event.assistantMessageEvent;
        if(update?.type==="thinking_start" || update?.type==="thinking_delta")activity?.noteThinking("start");
        if(update?.type==="thinking_delta" || update?.type==="thinking_end"){
          const block=update.partial?.content?.[update.contentIndex];
          if(block?.type==="thinking")activity?.showThinking(block);
        }
        if(update?.type==="thinking_end"||update?.type==="text_start"||update?.type==="text_delta"||
          update?.type==="toolcall_start"||update?.type==="done"||update?.type==="error")activity?.endThinking();
        if(update?.type==="text_delta"&&typeof update.delta==="string"&&update.delta)send({type:"text",delta:update.delta});
      }
      if(event.type==="message_start"&&primaryEnded&&extra&&userText(event.message)===extra.message)extra.started=true;
      if(event.type==="message_end"){
        if(event.message.role==="user"){
          if(!primaryEnded)primaryEnded=true;
          else if(extra?.started&&userText(event.message)===extra.message)finishExtra("delivered");
          reportReady();
        }
        if(event.message.role==="assistant"){
          activity?.endThinking();
          lastStopReason=event.message.stopReason;
          failureCode=lastStopReason==="error"?promptFailure(event.message.errorMessage):undefined;
          const modelId=typeof event.message.provider==="string"&&typeof event.message.model==="string"
            ?event.message.provider+"/"+event.message.model:undefined;
          activity?.assistantUsage(event.message.usage,modelId);
        }
      }
      if(event.type==="queue_update")reportReady();
      if(event.type==="tool_execution_start"){
        activity?.endThinking();
        coverage?.start(event.toolCallId,event.toolName);
        if(event.toolName===ASK_HUMAN_CAPABILITY&&isRecord(event.args)&&typeof event.args.question==="string"){
          send({type:"human_tool",phase:"start",callId:event.toolCallId,question:event.args.question,
            ...(isHumanChoices(event.args.choices) ? {choices:event.args.choices} : {})});
        }
        activity?.tool({type:"tool_execution_start",toolCallId:event.toolCallId,toolName:event.toolName,args:event.args});
      }
      if(event.type==="tool_execution_end"){
        coverage?.end(event.toolCallId,event.toolName,event.isError===true);
        if(event.toolName===ASK_HUMAN_CAPABILITY){
          const detail=isRecord(event.result)&&isRecord(event.result.details)?event.result.details:undefined;
          send({type:"human_tool",phase:"end",callId:event.toolCallId,isError:event.isError,
            ...(typeof detail?.outcome==="string"?{outcome:detail.outcome}:{})});
        }
        activity?.tool({type:"tool_execution_end",toolCallId:event.toolCallId,toolName:event.toolName,isError:event.isError,result:event.result});
      }
      if(event.type==="agent_settled"){
        didSettle=true;aborted=event.aborted===true;
        activity?.finish(aborted);
        if(extra)finishExtra(!extra.started&&extra.progress==="queued"?"not_delivered":"unknown");
        reportReady();
      }
    });
  }
  const runTurn=async(current:Session,id:string,message:string,turnId:string|undefined,images:readonly ChatImage[])=>{
    active=true;didSettle=false;aborted=false;primaryEnded=false;aborting=false;lastStopReason=undefined;
    beginExecution(id,'preparing');
    failureCode=undefined;
    activity=new ChatActivity(v=>send({type:"activity",activity:v}));
    let result:WorkerTurnResult;
    let marker: string|undefined, fileEvidence: ReturnType<FileTurnCoverage["finish"]>|undefined;
    try{
      if(turnId && isRewindId(turnId) && typeof current.sessionManager.appendCustomEntry==='function') {
        marker=current.sessionManager.appendCustomEntry(TURN_BOUNDARY,{turnId});
        coverage=new FileTurnCoverage();
      }
      await current.prompt(message,images.length ? {
        images:images.map(image=>({type:"image" as const,mimeType:"image/png",data:image.base64})),
      } : undefined);
      result=lastStopReason==="aborted"||aborted?{status:"aborted"}:
        lastStopReason==="error"||lastStopReason==="length"?{status:"failed",error:lastStopReason==="length"?"length":failureCode}:
        lastStopReason==="stop"||(!primaryEnded&&!didSettle)?{status:"succeeded"}:{status:"unknown"};
    }catch(error){result=aborted?{status:"aborted"}:primaryEnded?{status:"unknown"}:{status:"failed",error:promptFailure(error)};}
    finally{activity?.finish(aborted||aborting);activity=undefined;fileEvidence=coverage?.finish();coverage=undefined;finishExtra("unknown");}
    if (marker && turnId && primaryEnded && result.status==="succeeded" && current.sessionFile) {
      try {
        const branch=current.sessionManager.getBranch();
        const cut=branch.findIndex(entry=>entry.id===marker);
        if(cut>=0&&branch.slice(cut+1).some(entry=>entry.type==="message"&&entry.message.role==="user")){
          const transcript=await open(current.sessionFile,'r+');
          try{await transcript.sync();}finally{await transcript.close();}
          result.rewind={turnId,files:fileEvidence??{kind:"incomplete"}};
        }
      } catch { /* Prompt outcome remains true, but an unconfirmed checkpoint must not be offered. */ }
    }
    active=false;execution=undefined;liveTools.clear();
    send({type:"settled",aborted:result.status==="aborted"});
    send({type:"response",id,ok:true,data:result});
  };
  function idle(){return !!session&&!active&&!compacting&&!session.isCompacting&&!session.isStreaming&&session.pendingMessageCount===0;}
  async function runCompact(current:Session,id:string){
    compacting=true;aborting=false;
    beginExecution(id,'compacting');
    const file=current.sessionFile, before=current.sessionManager.getLeafId();
    let status="unknown";
    try{
      const bytes=file?await stat(file).then(s=>s.size).catch(()=>0):0;
      if(aborting)status="cancelled";
      else{
        const result=await current.compact();
        const checkpoint=current.sessionManager.getLeafEntry();
        const confirmed=checkpoint?.type==="compaction"&&checkpoint.id!==before&&checkpoint.firstKeptEntryId===result.firstKeptEntryId&&
          typeof file==="string"&&(await stat(file)).size>bytes;
        status=confirmed?"succeeded":"unknown";
      }
    }catch(error){
      const uncertain=current.sessionManager.getLeafId()!==before;
      const noOp=error instanceof Error&&["Already compacted","Nothing to compact (session too small)"].includes(error.message);
      status=uncertain?"unknown":aborting?"cancelled":noOp?"not_needed":"failed";
    }finally{compacting=false;execution=undefined;liveTools.clear();}
    send({type:"response",id,ok:true,data:{status}});
  }
  const input=createInterface({input:process.stdin,crlfDelay:Infinity});
  for await(const line of input){
    if(!line)continue;
    if(Buffer.byteLength(line)>MAX_WORKER_INPUT_LINE)break;
    let command:WorkerCommand;
    try{const parsed:unknown=JSON.parse(line);if(!isRecord(parsed)||typeof parsed.id!=="string"||typeof parsed.type!=="string")break;
      command=parsed as WorkerCommand;}
    catch{break;}
    const reply=(data?:unknown)=>send({type:"response",id:command.id,ok:true,...(data===undefined?{}:{data})});
    try{
      if(bindingFailed&&command.type!=="close")throw Error("Worker must be retired after failed capability reconciliation.");
      if(catalog&&command.type!=="get_available_models"&&command.type!=="close")throw Error("Catalogue worker is read only.");
      switch(command.type){
        case "open_catalog":
          if(session||options||command.version!==WORKER_PROTOCOL_VERSION)throw Error("Invalid catalogue request");
          catalog=await openCatalog();
          reply({version:WORKER_PROTOCOL_VERSION});break;
        case "open":
          if(session||options)throw Error("Worker already opened.");
          options=command.options;session=await openSession(options);subscribe(session);reply({state:stateOf(session),capabilities});break;
        case "rebind":{
          if(!session||!options||!idle()||gate.blocked)throw Error("Worker not idle for rebind.");
          const target=command.options,before=stateOf(session);
          validateInspection(target);
          if(target.version!==WORKER_PROTOCOL_VERSION||target.cwd!==options.cwd||target.agentDir!==options.agentDir||
             target.sessionDir!==options.sessionDir||target.ephemeral||options.ephemeral||
             (target.sessionFile&&target.sessionFile!==before.sessionFile))throw Error("Wrong worker transcript scope.");
          // No other command can interleave with rebinding. Remove the old resource grants before constructing the new session.
          try{
            if(sameResources(options,target)){privateEnvironment(target);}
            else{
              const old=session;session=undefined;old.dispose();
              session=await openSession(target);subscribe(session);
              if(target.sessionFile&&session.sessionId!==before.sessionId)throw Error("Rebind changed the stored transcript identity.");
            }
            options=target;reply({state:stateOf(session)});
          }catch{bindingFailed=true;throw Error("SDK resource rebind was not confirmed.");}
          break;
        }
        case "fork":{
          if(!session||!options?.ephemeral||!idle()||!isAbsolute(command.sourceFile)||!isAbsolute(command.targetDir)||
             relative(await realpath(command.targetDir),command.targetDir)!=="")throw Error("Invalid fork scope.");
          const {SessionManager}=await import("@earendil-works/pi-coding-agent");
          if((await stat(command.sourceFile)).size>64*1024*1024)throw Error("Fork transcript exceeds the limit.");
          const fork=SessionManager.forkFrom(command.sourceFile,options.cwd,command.targetDir);
          const file=fork.getSessionFile();if(!file)throw Error("Fork transcript not persisted.");reply({file});break;
        }
        case "rewind":
          if(!session||!options?.ephemeral||!idle())throw Error("Rewind requires an isolated SDK worker.");
          reply(await makeTranscriptPrefix(options.cwd,command.sourceFile,command.targetDir,command.turnId));break;
        case "prompt":{
          if(!session||!idle()||gate.blocked||typeof command.message!=="string")throw Error("Worker has no ready session.");
          if((command.image!==undefined&&!isChatImage(command.image))||
            (command.markImages!==undefined&&!validMarkImages(command.markImages))||
            ((command.image||command.markImages)&&(!session.model?.input.includes("image")||session.settingsManager.getBlockImages()))){
            reply({status:"failed",error:"image_unsupported"});break;
          }
          if(command.diagnostics!==undefined){
            const source=readWorkspaceContext(options?.privateEnv?.[WORKSPACE_CONTEXT_ENV]);
            // Rebuild from trusted scope/tools, not from tool output or the command itself.
            if(source)process.env[WORKSPACE_CONTEXT_ENV]=encodeWorkspaceContext({...source,diagnostics:command.diagnostics});
          }
          const images=[...(command.image?[command.image]:[]),...(command.markImages??[])];
          void runTurn(session,command.id,command.message,command.turnId,images);break;
        }
        case "abort":
          if(!session)throw Error("Worker has no session.");
          aborting=true;if(active)reportReady();await session.abort();reply({status:"aborted"});break;
        case "workflow_response": workflowResponse(command.requestId, command.result);reply({});break;
        case "ui_response":{
          const finish=pendingUi.get(command.requestId);
          const disposition:WorkerUiDisposition=finish?"accepted":resolvedUi.includes(command.requestId)?"already_resolved":"unknown_request";
          if(finish)finish(command.status,command.value);reply({disposition});break;
        }
        case "configure":{
          if(!session||!options||!idle())throw Error("Worker has no idle session.");
          const current=session,config:WorkerConfiguration=command.config;
          if (!isRecord(command.config) || (config.activeTools !== undefined &&
              (!Array.isArray(config.activeTools) || !config.activeTools.every(t=>typeof t==="string")))) throw Error("Malformed SDK-worker configure request.");
          const registered=new Set(current.getAllTools().map(t=>t.name));
          const ceiling=new Set(options.tools.filter(tool=>registered.has(tool)));
          const valid=()=>{
            if(!Number.isSafeInteger(command.revision)||command.revision<0||command.revision<=configurationRevision)return false;
            const model=config.model?current.modelRuntime.getModel(config.model.provider,config.model.id):current.model;
            if(config.model&&!model)return false;
            const level=config.thinkingLevel;
            return level===undefined||level==="off"||level==="default"||!!model?.reasoning&&THINKING.has(level);
          };
          const result=await gate.apply(command.revision,config,()=>stateOf(current),valid,async()=>{
            if(config.model){
              const model=current.modelRuntime.getModel(config.model.provider,config.model.id);
              if(!model)throw Error("Model unavailable.");
              if(current.model?.provider!==model.provider||current.model?.id!==model.id||config.thinkingLevel==="default")await current.setModel(model);
            }
            if(config.thinkingLevel&&config.thinkingLevel!=="default")current.setThinkingLevel(config.thinkingLevel as Session["thinkingLevel"]);
            if(config.activeTools)current.setActiveToolsByName(config.activeTools.filter(name=>ceiling.has(name)));
          },ceiling);
          if(result.outcome!=="rejected")configurationRevision=command.revision;
          reply(result);break;
        }
        case "steer":case "follow_up":{
          if(!session||gate.blocked||!ready()||typeof command.message!=="string")throw Error("Worker does not accept a supplemental message now.");
          const pending:Input={id:command.id,message:command.message,progress:"waiting",started:false};extra=pending;reportReady();
          try{
            const disposition=await(command.type==="steer"?session.steer(pending.message):session.followUp(pending.message));
            if(disposition==="queued"&&extra===pending){pending.progress="queued";}
            else if(extra===pending)finishExtra("unknown");
            reply({disposition});
          }catch{if(extra===pending)finishExtra("unknown");reply({disposition:"unknown"});}
          reportReady();break;
        }
        case "compact":{
          if(!session||!idle()||gate.blocked){reply({status:"failed"});break;}
          void runCompact(session,command.id);
          break;
        }
        case "verify_capabilities":{
          if(!session)throw Error("Worker has no session.");
          const known=new Set(session.getAllTools().map(t=>t.name)), loaded=new Set(skills.map(s=>s.name));
          const missingTools=command.projectTools.filter(t=>!known.has(t)),missingSkills=command.skills.filter(s=>!loaded.has(s));
          const data:WorkerCapabilities={ready:!missingTools.length&&!missingSkills.length,missingTools,missingSkills};reply(data);break;
        }
        case "get_available_models":{
          const registry=catalog?.registry??session?.modelRuntime;
          if(!registry)throw Error("Worker has no model registry.");
          const {getSupportedThinkingLevels}=catalog??await import("@earendil-works/pi-ai");
          const available=await registry.getAvailable();
          const models:WorkerModel[]=available.map(m=>({provider:m.provider,id:m.id,name:m.name,reasoning:m.reasoning===true,
            thinkingLevels:getSupportedThinkingLevels(m),
            ...(Number.isSafeInteger(m.contextWindow)&&m.contextWindow>0?{contextWindow:m.contextWindow}:{}),
            ...(Array.isArray(m.input)?{vision:m.input.includes("image")}:{})}));reply({models});break;
        }
        case "get_state":
          if(!session)throw Error("Worker has no session.");reply({...stateOf(session),...(execution?{execution}:{})});break;
        case "close":closing=true;reply();break;
        default:throw Error("Unsupported SDK-worker command.");
      }
    }catch{send({type:"response",id:command.id,ok:false,error:"SDK-worker rejected the operation."});}
    if(closing)break;
  }
  session?.dispose();process.stdout.write("",()=>process.exit(0));
}
main().catch(()=>{process.stderr.write("Pi SDK worker failed.\n");process.exit(1);});
