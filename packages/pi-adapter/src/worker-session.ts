import { isRewindFileEvidence } from '../../contracts/chat-rewind.js';
import type { ChatImage } from "../../contracts/chat-image.js";
import { promptFailureMessage } from './prompt-failure.js';
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { isHumanChoices, isHumanQuestionDecision, isHumanQuestionText, MAX_HUMAN_QUESTION_WAIT_MS,
  MAX_HUMAN_TOOL_CALL_ID_LENGTH } from "../../contracts/human-questions.js";
import type { PiActivity } from "../../contracts/index.js";
import type {PiExecutionPhase,PiExecutionStatus} from '../../contracts/activity-display.js';
import type { PiHumanQuestion, PiHumanQuestionDecision, PiHumanQuestionOutcome } from "./human-questions.js";
import { isRecord, PiWorkerRetirementError, PiWorkerUnresponsiveError, type PiCompactResult, type PiInFlightKind, type PiInFlightResult, type PiSession, type PiTurnResult } from "./session.js";
import {
  MAX_WORKER_INPUT_LINE, WORKER_PROTOCOL_VERSION, type WorkerCapabilities, type WorkerCapabilitiesHandshake, type WorkerCommandBody,
  type WorkerConfigureResult, type WorkerConfiguration, type WorkerEvent, type WorkerModel, type WorkerOpenOptions,
  type WorkerResponse, type WorkerState, type WorkerTurnResult, type WorkerUiDisposition, type WorkerUiStatus,
} from "./worker-protocol.js";
import {DEFAULT_WORKER_WATCHDOG,readWorkerProgress,WorkerWatchdog,type WorkerWatchdogTiming} from './worker-watchdog.js';

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_LINE = 1024 * 1024;
const UI_GRACE = 5_000;

type Pending = { deferred: ReturnType<typeof Promise.withResolvers<WorkerResponse>>; timeout?: ReturnType<typeof setTimeout> };
type PendingInput = { id: string; done: ReturnType<typeof Promise.withResolvers<PiInFlightResult>> };
type Human = {callId:string;question:string;choices?:string[];dialog?:{
  id:string;until:number;timer:ReturnType<typeof setTimeout>;decision?:PiHumanQuestionDecision["kind"];
  done:ReturnType<typeof Promise.withResolvers<PiHumanQuestionOutcome>>;
}};
type ActiveTurn = {
  onAssistantStart?: () => void;
  onText: (delta: string) => void; onActivity?: (activity: PiActivity) => void;
  ready: boolean; aborting: boolean; input?: PendingInput; human?: Human;
};

export interface WorkerSessionOptions extends WorkerOpenOptions {
  workerPath: string;
  execArgv?: string[];
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  watchdogTiming?:WorkerWatchdogTiming;
  onWorkerSpawn?: (pid:number)=>void;
  onWorkerExit?: (pid:number)=>void;
  onWorkflow?: (name:string,callId:string,args:unknown)=>unknown;
  onHumanQuestion?: (pending:PiHumanQuestion)=>void;
  onUiRequest?: (request: {
    requestId: string; method: string; payload: Record<string, unknown>; expectsResponse: boolean;
  }) => void;
}
export interface WorkerOpened { session: PiWorkerSession; state: WorkerState; capabilities: WorkerCapabilitiesHandshake }

export class PiWorkerSession implements PiSession {
  private readonly pending = new Map<string, Pending>();
  private readonly exited = Promise.withResolvers<void>();
  private didExit = false;
  private exitDrain?: ReturnType<typeof setTimeout>;
  private buffer = "";
  private requestId = 0;
  private imagePrompt = false;
  private markImages = false;
  private active?: ActiveTurn;
  private watchdog?:WorkerWatchdog;
  private closing?: Promise<void>;
  private failure?: Error;
  private onWorkflow?: WorkerSessionOptions["onWorkflow"];
  private onHumanQuestion?: WorkerSessionOptions["onHumanQuestion"];
  private onUiRequest?: WorkerSessionOptions["onUiRequest"];

  private constructor(private readonly child: ChildProcessWithoutNullStreams, signal?:AbortSignal,
    private readonly watchdogTiming=DEFAULT_WORKER_WATCHDOG) {
    const stop = ()=> {void this.close().catch(()=>{});};
    signal?.addEventListener("abort",stop,{once:true});
    child.stderr.resume();
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => this.receive(chunk));
    child.stdout.on("end", () => this.fail("worker stdout closed"));
    child.stdout.on("error",()=>this.fail("worker stdout failed"));
    child.stdin.on("error", () => this.fail("worker stdin failed"));
    child.once("error", () => this.fail("worker process failed"));
    const exited=()=>{
      this.didExit=true;signal?.removeEventListener("abort",stop);this.watchdog?.stop();this.exited.resolve();
    };
    // On Windows the process exit event can precede the final stdout data.
    // Keep consuming buffered protocol messages until the output stream closes.
    child.once("exit",()=>{
      exited();
      if(!this.failure){
        // A descendant holding the pipe open must not keep an exited SDK operation alive.
        this.exitDrain=setTimeout(()=>this.fail("worker output did not close after exit"),5000);
        this.exitDrain.unref();
      }
    });
    child.once("close",()=>{exited();this.fail("worker process closed");});
  }
  private static launch({workerPath,execArgv,env,signal,cwd,agentDir,watchdogTiming}: Pick<WorkerSessionOptions,'workerPath'|'execArgv'|'env'|'signal'|'cwd'|'agentDir'|'watchdogTiming'>) {
    signal?.throwIfAborted();
    const child=spawn(process.execPath,[...(execArgv??[]),workerPath],{
      cwd,env:{...(env??process.env),PI_CODING_AGENT_DIR:agentDir},stdio:["pipe","pipe","pipe"],windowsHide:true,
    });
    return new PiWorkerSession(child,signal,watchdogTiming);
  }

  static async openCatalog(options: Pick<WorkerSessionOptions,'workerPath'|'execArgv'|'env'|'signal'|'cwd'|'agentDir'>) {
    const session=this.launch(options);
    try {
      const result=await session.data<{version:number}>({type:"open_catalog",version:WORKER_PROTOCOL_VERSION});
      if(result.version!==WORKER_PROTOCOL_VERSION)throw Error("Invalid catalogue handshake");
      options.signal?.throwIfAborted();
      return session;
    } catch (error) {
      try { await session.close(); } catch (cause) { throw new PiWorkerRetirementError(cause); }
      throw error;
    }
  }

  static async open(options: WorkerSessionOptions): Promise<WorkerOpened> {
    const {workerPath,execArgv,env,signal,onUiRequest,onHumanQuestion,onWorkflow,watchdogTiming,onWorkerSpawn,onWorkerExit,...open}=options;
    const session=this.launch(options);
    session.onWorkflow=onWorkflow;session.onUiRequest=onUiRequest;session.onHumanQuestion=onHumanQuestion;
    try {
      const pid=session.child.pid;
      if(onWorkerSpawn){
        if(!pid)throw Error('SDK-worker process identity is unavailable.');
        if(onWorkerExit)void session.exited.promise.then(()=>onWorkerExit(pid)).catch(()=>{});
        // The worker has not opened a transcript yet. Persist its identity before sending open.
        onWorkerSpawn(pid);
      }
      const opened=await session.data<{state:WorkerState;capabilities:WorkerCapabilitiesHandshake}>({type:"open",options:{...open,version:WORKER_PROTOCOL_VERSION}});
      if (!opened?.state || opened.capabilities?.protocolVersion !== WORKER_PROTOCOL_VERSION) throw new Error("SDK worker handshake rejected.");
      session.imagePrompt=opened.capabilities.imagePrompt===true;
      session.markImages=opened.capabilities.markImages===true;
      signal?.throwIfAborted();
      return {session,...opened};
    } catch (error) {
      try { await session.close(); } catch (cause) { throw new PiWorkerRetirementError(cause); }
      throw error;
    }
  }
  private receive(chunk:string):void {
    this.buffer+=chunk;
    try {
      let end:number;
      while ((end=this.buffer.indexOf("\n"))>=0) {
        if(end>MAX_LINE)throw Error();
        const line=this.buffer.slice(0,end); this.buffer=this.buffer.slice(end+1);
        if(!line)continue;
        const value:unknown=JSON.parse(line);
        if(!isRecord(value)||typeof value.type!=="string")throw Error();
        this.dispatch(value as WorkerResponse | WorkerEvent);
      }
      if(this.buffer.length>MAX_LINE)throw Error();
    } catch {this.fail("worker sent invalid protocol data");}
  }
  private dispatch(event:WorkerResponse|WorkerEvent):void {
    if(this.failure)return;
    if(event.type==="response"){
      if(typeof event.id!=="string"||typeof event.ok!=="boolean")throw Error();
      const pending=this.pending.get(event.id);if(!pending)return;
      this.pending.delete(event.id);clearTimeout(pending.timeout);pending.deferred.resolve(event);return;
    }
    if(event.type==='execution'){
      const progress=readWorkerProgress(event.progress);
      if(progress)this.watchdog?.observe(progress);
      return;
    }
    const active=this.active;if(!active)return;
    switch(event.type){
      case "assistant_start": active.onAssistantStart?.();return;
      case "text": if(typeof event.delta!=="string")throw Error();this.watchdog?.noteProgress();active.onText(event.delta);return;
      case "activity": this.watchdog?.noteProgress();active.onActivity?.(event.activity);return;
      case "input_state": active.ready=event.ready===true;return;
      case "input_outcome":
        if(active.input?.id===event.id&&["delivered","not_delivered","unknown"].includes(event.outcome))active.input.done.resolve(event.outcome);return;
      case "settled": active.ready=false;return;
      case "human_tool": this.observeHumanTool(active,event);return;
      case "workflow_request": {
        const handler=this.onWorkflow;
        const respond=(result:string)=>{
          if(this.active!==active)return;
          void this.data({type:"workflow_response",requestId:event.requestId,result}).catch(()=>{});
        };
        try {
          const outcome=handler?.(event.name,event.callId,event.args);
          void Promise.resolve(outcome).then(value=>respond(JSON.stringify(value??{error:"Tool unavailable"})))
            .catch(()=>respond(JSON.stringify({outcome:"unknown",error:"Inspect current state before retrying."})));
        } catch { respond(JSON.stringify({outcome:"unknown",error:"Inspect current state before retrying."})); }
        return;
      }
      case "ui_request":
        this.onUiRequest?.(event);
        if(this.onHumanQuestion&&event.method==="input"&&event.expectsResponse)this.observeHumanDialog(active,event);
        return;
      // A transport close is not proof of answer delivery. The actual tool settles the question.
      case "ui_closed":return;
    }
  }
  private observeHumanTool(active:ActiveTurn,event:Extract<WorkerEvent,{type:"human_tool"}>):void {
    if(!this.onHumanQuestion||typeof event.callId!=="string"||!event.callId||event.callId.length>MAX_HUMAN_TOOL_CALL_ID_LENGTH||/[\x00-\x1f\x7f]/.test(event.callId))return;
    if(event.phase==="start"){
      if(!isHumanQuestionText(event.question)||active.aborting)return;
      if(active.human&&active.human.callId!==event.callId)throw Error();
      active.human??={callId:event.callId,question:event.question,...(isHumanChoices(event.choices)?{choices:event.choices}:{})};return;
    }
    if(event.phase!=="end"||active.human?.callId!==event.callId)return;
    const decision=active.human.dialog?.decision,outcome=event.outcome;
    const matched=(outcome==="answered"&&event.isError===false&&decision==="answer")||
      (event.isError===true&&((outcome==="dismissed"&&decision==="dismiss")||outcome==="expired"||outcome==="cancelled"));
    this.finishHuman(active,matched?outcome as PiHumanQuestionOutcome:"unknown");
  }
  private observeHumanDialog(active:ActiveTurn,event:Extract<WorkerEvent,{type:"ui_request"}>):void {
    const tool=active.human;
    if(!tool||active.aborting||!/^ui-\d+$/.test(event.requestId)||event.payload?.title!==tool.question)return;
    if(tool.dialog){if(tool.dialog.id!==event.requestId)throw Error();return;}
    const done=Promise.withResolvers<PiHumanQuestionOutcome>();
    const dialog={id:event.requestId,until:Date.now()+MAX_HUMAN_QUESTION_WAIT_MS,done,
      timer:setTimeout(()=>this.fail("worker human question did not settle"),MAX_HUMAN_QUESTION_WAIT_MS+UI_GRACE)};
    tool.dialog=dialog;
    this.onHumanQuestion?.({toolCallId:tool.callId,question:tool.question,...(tool.choices?{choices:tool.choices}:{}),timeoutMs:MAX_HUMAN_QUESTION_WAIT_MS,
      respond:decision=>this.replyHuman(active,tool,decision),completion:done.promise});
  }
  private replyHuman(active:ActiveTurn,tool:Human,decision:PiHumanQuestionDecision):boolean {
    const dialog=tool.dialog;
    if(this.failure||this.closing||this.active!==active||active.aborting||active.human!==tool||!dialog||dialog.decision||
        Date.now()>=dialog.until||(decision.kind==="answer"&&!isHumanQuestionDecision(decision)))return false;
    dialog.decision=decision.kind; // one final response, even if the request times out
    void this.respondToUi(dialog.id,decision.kind==="answer"?"resolved":"dismissed",decision.kind==="answer"?decision.text:undefined)
      .then(result=>{if(result!=="accepted"&&active.human===tool)this.finishHuman(active,"unknown");},()=>{
        if(active.human===tool)this.finishHuman(active,"unknown");
      });
    return true;
  }
  private finishHuman(active:ActiveTurn,outcome:PiHumanQuestionOutcome):void {
    const dialog=active.human?.dialog;active.human=undefined;
    if(dialog){clearTimeout(dialog.timer);dialog.done.resolve(outcome);}
  }
  private fail(reason:string|Error):void {
    if(this.failure)return;this.failure=typeof reason==='string'?Error(reason):reason;
    clearTimeout(this.exitDrain);
    this.watchdog?.stop();
    for(const pending of this.pending.values()){clearTimeout(pending.timeout);pending.deferred.reject(this.failure);}
    this.pending.clear();
    if(this.active){this.finishHuman(this.active,"unknown");this.active.input?.done.resolve("unknown");}
  }
  private command(body:WorkerCommandBody,timeoutMs:number|null=REQUEST_TIMEOUT_MS,probe=false):{id:string;response:Promise<WorkerResponse>} {
    const id=`w-${++this.requestId}`;
    if(this.failure||this.didExit)return{id,response:Promise.reject(this.failure??Error("SDK-worker process closed"))};
    const deferred=Promise.withResolvers<WorkerResponse>();
    const timeout=timeoutMs===null?undefined:setTimeout(()=>{
      if(probe){if(this.pending.delete(id))deferred.reject(Error('SDK-worker health check timed out.'));}
      else this.fail("SDK-worker did not answer in time.");
    },timeoutMs);
    this.pending.set(id,{deferred,timeout});
    try{this.child.stdin.write(JSON.stringify({...body,id})+"\n");}
    catch{this.fail("SDK-worker write failed");}
    return{id,response:deferred.promise};
  }
  private async data<T>(body:WorkerCommandBody,timeoutMs?:number):Promise<T>{
    const reply=await this.command(body,timeoutMs).response;
    if(reply.ok!==true)throw Error("SDK-worker rejected the operation.");
    return reply.data as T;
  }
  private watch(id:string,phase:PiExecutionPhase,onExecution?: (status:PiExecutionStatus)=>void){
    const watchdog=new WorkerWatchdog(id,phase,this.watchdogTiming,async()=>{
      const reply=await this.command({type:'get_state'},this.watchdogTiming.timeoutMs,true).response;
      if(!reply.ok||!isRecord(reply.data)||typeof reply.data.sessionId!=='string')throw Error('Invalid health check.');
      const progress=readWorkerProgress(reply.data.execution);
      if(progress?.id===id)return progress;
      if(reply.data.execution!==undefined||!(reply.data.isStreaming===true||reply.data.isCompacting===true))
        throw Error('SDK-worker did not report the active operation.');
      return undefined;
    },()=>this.fail(new PiWorkerUnresponsiveError()),status=>{
      try{onExecution?.(status);}catch{this.fail('SDK-worker execution status could not be recorded.');}
    });
    this.watchdog=watchdog;
    if(this.failure)watchdog.stop();
    return watchdog;
  }
  private finishWatch(watchdog:WorkerWatchdog|undefined){
    watchdog?.stop();
    if(this.watchdog===watchdog)this.watchdog=undefined;
  }
  async prompt(message:string,onText:ActiveTurn["onText"],onActivity?:ActiveTurn["onActivity"],turnId?:string,
    diagnostics?:readonly import("../../contracts/insights.js").ErrorCode[],image?:ChatImage,markImages?:readonly ChatImage[],
    onAssistantStart?:()=>void,onExecution?:(status:PiExecutionStatus)=>void):Promise<PiTurnResult>{
    if(this.active||this.watchdog||this.closing)throw Error("SDK-worker has no idle session.");
    if(this.failure)throw this.failure;
    const active:ActiveTurn={onText,onActivity,onAssistantStart,ready:false,aborting:false};this.active=active;
    let watchdog:WorkerWatchdog|undefined;
    try{
      const body={type:"prompt" as const,message,...(turnId?{turnId}:{}),...(diagnostics?{diagnostics}:{}),
        ...(image?{image}:{}),...(markImages?.length?{markImages}:{})};
      if((image || body.markImages) && (!this.imagePrompt || (body.markImages && !this.markImages) ||
        Buffer.byteLength(JSON.stringify(body))>(body.markImages?MAX_WORKER_INPUT_LINE:MAX_LINE)-64))
        return {status:"failed",error:"Изображение не отправлено. Проверьте версию Pi Pa и размер сообщения."};
      const command=this.command(body,null);
      watchdog=this.watch(command.id,'preparing',onExecution);
      const r=await command.response;
      if(r.ok!==true)return{status:"failed",error:"SDK-worker rejected the prompt before execution."};
      const value=r.data as WorkerTurnResult;
      switch(value?.status){
        case "succeeded":return{status:"succeeded",...(turnId && value.rewind?.turnId===turnId && isRewindFileEvidence(value.rewind.files)?{rewind:value.rewind.files}:{})};
        case "aborted":return{status:"cancelled"};
        case "failed":return{status:"failed",error:promptFailureMessage(value.error)};
        default:throw Error("SDK-worker did not establish the turn outcome.");
      }
    }finally{this.finishWatch(watchdog);this.finishHuman(active,"unknown");active.input?.done.resolve("unknown");this.active=undefined;}
  }
  canSendInFlight():boolean{
    const a=this.active;return !!(a&&a.ready&&!a.input&&!a.aborting&&!this.failure&&!this.closing&&!this.didExit);
  }
  async sendInFlight(kind:PiInFlightKind,message:string):Promise<PiInFlightResult>{
    const a=this.active;if(!a||!this.canSendInFlight())return"rejected";
    const {id,response}=this.command({type:kind,message});
    const input={id,done:Promise.withResolvers<PiInFlightResult>()};a.input=input;a.ready=false;
    try{
      const reply=await response;
      if(!reply.ok)return"rejected";
      const value=reply.data as {disposition?:string};
      if(value?.disposition!=="queued")return"unknown";
      return await input.done.promise;
    }catch{return"unknown";}
    finally{if(a.input===input)a.input=undefined;}
  }
  async abort():Promise<void>{
    if(this.active){this.active.aborting=true;this.active.ready=false;}
    this.watchdog?.stop();
    await this.data({type:"abort"});
  }
  getState():Promise<Record<string,unknown>>{return this.data({type:"get_state"});}
  state():Promise<WorkerState>{return this.data({type:"get_state"});}
  verifyCapabilities(projectTools:readonly string[],skills:readonly string[]):Promise<WorkerCapabilities>{return this.data({type:"verify_capabilities",projectTools,skills});}
  async getAvailableModels():Promise<WorkerModel[]>{return(await this.data<{models:WorkerModel[]}>({type:"get_available_models"})).models;}
  configure(revision:number,config:WorkerConfiguration):Promise<WorkerConfigureResult>{return this.data({type:"configure",revision,config});}
  async rebind(options:WorkerOpenOptions,onHumanQuestion?:WorkerSessionOptions["onHumanQuestion"],onWorkflow?:WorkerSessionOptions["onWorkflow"]):Promise<WorkerState>{
    if(this.active||this.closing)throw Error("SDK-worker has no idle session.");
    const {state}=await this.data<{state:WorkerState}>({type:"rebind",options});this.onWorkflow=onWorkflow;this.onHumanQuestion=onHumanQuestion;return state;
  }
  prepareRewind(sourceFile:string,targetDir:string,turnId:string):Promise<{file?:string;empty?:true}>{return this.data({type:"rewind",sourceFile,targetDir,turnId});}
  async forkTranscript(sourceFile:string,targetDir:string):Promise<string>{return(await this.data<{file:string}>({type:"fork",sourceFile,targetDir})).file;}
  async respondToUi(requestId:string,status:WorkerUiStatus,value?:string):Promise<WorkerUiDisposition>{
    return(await this.data<{disposition:WorkerUiDisposition}>({type:"ui_response",requestId,status,...(value===undefined?{}:{value})})).disposition;
  }
  async steer(message:string):Promise<string>{return(await this.data<{disposition:string}>({type:"steer",message})).disposition;}
  async followUp(message:string):Promise<string>{return(await this.data<{disposition:string}>({type:"follow_up",message})).disposition;}
  async compact(onExecution?:(status:PiExecutionStatus)=>void):Promise<PiCompactResult>{
    if(this.active||this.watchdog||this.closing)return 'failed';
    if(this.failure)return 'unknown';
    let watchdog:WorkerWatchdog|undefined;
    try{
      const command=this.command({type:'compact'},null);
      watchdog=this.watch(command.id,'compacting',onExecution);
      const reply=await command.response;
      if(!reply.ok)return 'unknown';
      const status=(reply.data as {status:PiCompactResult})?.status;
      return["succeeded","not_needed","cancelled","failed","unknown"].includes(status)?status:"unknown";
    }catch(error){if(error instanceof PiWorkerUnresponsiveError)throw error;return"unknown";}finally{this.finishWatch(watchdog);}
  }
  // Compatibility with the SDK protocol's original test stand.
  compactTurn():Promise<PiCompactResult>{return this.compact();}
  close():Promise<void>{
    if(this.didExit)return Promise.resolve();
    return this.closing??=(async()=>{
      this.watchdog?.stop();
      try{await this.command({type:"close"},3000).response;}catch{}
      this.child.stdin.end();
      const kill=setTimeout(()=>this.child.kill(),3500);
      let limit:ReturnType<typeof setTimeout>|undefined;
      try{await Promise.race([this.exited.promise,new Promise<void>((_,reject)=>{limit=setTimeout(()=>reject(Error("SDK-worker exit was not confirmed.")),8000);})]);}
      finally{clearTimeout(kill);clearTimeout(limit);}
    })();
  }
}
