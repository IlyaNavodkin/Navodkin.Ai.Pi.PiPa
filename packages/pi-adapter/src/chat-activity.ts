import {productTools} from '../../contracts/product-tools.js';
import { createHash } from "node:crypto";
import { AGENT_PI_TOOLS, AGENT_PROJECT_TOOLS, type PiActivity } from "../../contracts/index.js";
import {safeInputUsage,safeDuration,type ThinkingStage} from '../../contracts/activity-display.js';
import { MAX_THINKING_BLOCK, MAX_THINKING_TURN, type ThinkingDisplay } from '../../contracts/chat-feed.js';
import type { BrowserInputOutcome } from "../../contracts/browser.js";
import {diagnosticOps,diagnosticTool} from '../../contracts/browser-diagnostics.js'
import { ASK_HUMAN_CAPABILITY } from "../../contracts/human-questions.js";
import {auditToolInput,auditToolOutput} from './tool-audit-projection.js';
import { browserInputToolNames, browserNavigationToolNames, browserTabToolName, browserToolNames,browserFilesListName,browserFileToolNames } from "./browser-channel.js";

const browserOutcomes = new Set<string>([...Object.values(browserInputToolNames), ...Object.values(browserNavigationToolNames),
  ...Object.values(browserFileToolNames),...diagnosticOps.map(diagnosticTool)]);
const displayedTools = new Set<string>([
  ...productTools,
  // Recognize historical activity in conversations recorded before ADR-070.
  'workflow_catalog','workflow_propose','agent_propose',
  ...AGENT_PI_TOOLS,
  ...AGENT_PROJECT_TOOLS,
  ...Object.values(browserToolNames),
  ...browserOutcomes,
  browserTabToolName,
  browserFilesListName,
  ASK_HUMAN_CAPABILITY,
  "subagent",
]);
const MAX_TOOL_CALLS = 128;
const MAX_TOOL_ID_LENGTH = 256;

type Tool = { id:string; name:string; callKey?:string };
type PendingTool={publicTool:Tool;sourceName:string;started:number};

function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function addCount(current: number, addition: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, current + addition);
}

function readInputOutcome(name: string, result: unknown): BrowserInputOutcome | undefined {
  if (!browserOutcomes.has(name)) return;
  if (!result || typeof result !== "object" || !("details" in result)) return;
  const { details } = result;
  if (!details || typeof details !== "object" || !("outcome" in details)) return;
  const { outcome } = details;
  if (outcome === "applied" || outcome === "rejected" || outcome === "stale_ref" || outcome === "unknown") return outcome;
}

function hasUnknownOutcome(result: unknown): boolean {
  if (!result || typeof result !== "object" || !("details" in result)) return false;
  const { details } = result;
  return Boolean(details && typeof details === "object" && "outcome" in details && details.outcome === "unknown");
}

export class ChatActivity {
  private readonly pendingTools = new Map<string,PendingTool>();
  private toolCount = 0;
  private usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  private reasoning:number|undefined;
  private thoughtStarted:number|undefined;
  private remaining = MAX_THINKING_TURN;
  private pendingDisplay?: ThinkingDisplay;
  private sentDisplay?: ThinkingDisplay;
  private displayTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly emit: (activity: PiActivity) => void) {}

  noteThinking(stage?:ThinkingStage):void {
    if(stage==='start'&&this.thoughtStarted!==undefined||stage==='end'&&this.thoughtStarted===undefined)return;
    if(stage==='start')this.thoughtStarted=performance.now();
    const durationMs=stage==='end'&&this.thoughtStarted!==undefined?safeDuration(Math.round(performance.now()-this.thoughtStarted)):undefined;
    if(stage==='end'){
      clearTimeout(this.displayTimer);
      this.displayTimer=undefined;
      this.flushDisplay();
      this.remaining -= this.sentDisplay?.text.length ?? 0;
      this.sentDisplay=undefined;
      this.thoughtStarted=undefined;
    }
    this.emit({kind:"thinking",...(stage?{stage,occurredAt:Date.now()}:{}),...(durationMs!==undefined?{durationMs}:{})});
  }

  /** Pi exposes the cumulative block used by its UI. Do not copy deltas, signatures or opaque replay data. */
  showThinking(block: {type:string; thinking?:string; redacted?:boolean} | undefined): void {
    // OpenAI-compatible streams can close the block after text_start already closed the phase.
    if (this.thoughtStarted === undefined || block?.type !== 'thinking' || !this.remaining) return;
    if (block.redacted || typeof block.thinking !== 'string') {
      this.pendingDisplay = this.sentDisplay ? {text:'',truncated:false} : undefined;
      this.flushDisplay();
      return;
    }
    if (!block.thinking && !this.sentDisplay && !this.pendingDisplay) return;
    const limit = Math.min(MAX_THINKING_BLOCK, this.remaining);
    this.pendingDisplay = {text:block.thinking.slice(0,limit),truncated:block.thinking.length>limit};
    if (this.displayTimer) return;
    this.flushDisplay();
    this.displayTimer = setTimeout(() => {
      this.displayTimer = undefined;
      this.flushDisplay();
    }, 120);
  }

  private flushDisplay(): void {
    const display = this.pendingDisplay;
    this.pendingDisplay = undefined;
    if (!display || (this.sentDisplay?.text === display.text && this.sentDisplay.truncated === display.truncated)) return;
    this.sentDisplay = display;
    this.emit({kind:'thinking_display', display});
  }

  /** Idempotent close of an observed phase, including missing SDK end on abort/text/tools. */
  endThinking():void { this.noteThinking('end'); }

  tool(record: Record<string, unknown>): void {
    const raw=record.toolCallId,name=record.toolName;
    if(typeof name!=='string')return;
    // A project mutation must have a terminal outcome even when the display budget is exhausted.
    const mutation=(AGENT_PROJECT_TOOLS as readonly string[]).includes(name);
    if(typeof raw!=='string'||!raw.length||raw.length>MAX_TOOL_ID_LENGTH){
      if(mutation && record.type==='tool_execution_start')this.emit({kind:'tool',id:`tool-${++this.toolCount}`,
        name,status:'unknown',failure:'not_confirmed',occurredAt:Date.now()});
      return;
    }
    const pending=this.pendingTools.get(raw);
    if(record.type==='tool_execution_start'){
      if(pending||(!mutation && this.toolCount>=MAX_TOOL_CALLS))return;
      const tool:Tool={id:`tool-${++this.toolCount}`,name:displayedTools.has(name)?name:'unknown',
        ...(name==='subagent'||name===browserToolNames.screenshot||name===browserToolNames.headless?{callKey:createHash('sha256').update(raw).digest('hex')}:{})};
      this.pendingTools.set(raw,{publicTool:tool,sourceName:name,started:performance.now()});
      const inputSummary=auditToolInput(name,record.args);
      this.emit({kind:'tool',...tool,status:'running',occurredAt:Date.now(),...(inputSummary?{inputSummary}:{})});
      return;
    }
    if(!pending||pending.sourceName!==name||typeof record.isError!=='boolean')return;
    this.pendingTools.delete(raw);
    const browserOutcome=readInputOutcome(name,record.result);
    const unknown=(AGENT_PROJECT_TOOLS as readonly string[]).includes(name)&&hasUnknownOutcome(record.result)||browserOutcome==='unknown';
    const outputSummary=auditToolOutput(name,record.result);
    const durationMs=safeDuration(Math.round(performance.now()-pending.started));
    this.emit({kind:'tool',...pending.publicTool,...(outputSummary?{outputSummary}:{}),occurredAt:Date.now(),
      ...(durationMs!==undefined?{durationMs}:{}),status:unknown?'unknown':record.isError?'failed':'succeeded',
      ...(browserOutcome?{browserOutcome}:{}),...(unknown?{failure:'not_confirmed'}:record.isError?{failure:'failed'}:{})});
  }

  finish(aborted:boolean){
    this.endThinking();
    for(const pending of this.pendingTools.values()){
      const durationMs=safeDuration(Math.round(performance.now()-pending.started));
      this.emit({kind:'tool',...pending.publicTool,status:'unknown',failure:aborted?'stopped':'not_confirmed',occurredAt:Date.now(),
        ...(durationMs!==undefined?{durationMs}:{})});
    }
    this.pendingTools.clear();
  }
  assistantUsage(value:unknown,modelId?:string):void {
    if (!value || typeof value !== "object") return;
    const {input,output,cacheRead,cacheWrite,reasoning}=value as Record<string,unknown>;
    if (!tokenCount(input) || !tokenCount(output) || !tokenCount(cacheRead) || !tokenCount(cacheWrite)) return;
    if (!input && !output && !cacheRead && !cacheWrite) return;
    this.usage = {
      input: addCount(this.usage.input, input),
      output: addCount(this.usage.output, output),
      cacheRead: addCount(this.usage.cacheRead, cacheRead),
      cacheWrite: addCount(this.usage.cacheWrite, cacheWrite),
    };
    if(tokenCount(reasoning)&&reasoning<=output)this.reasoning=addCount(this.reasoning??0,reasoning);
    const lastInput=safeInputUsage({modelId,tokens:input});
    this.emit({kind:"usage",...this.usage,...(this.reasoning!==undefined?{reasoning:this.reasoning}:{}),...(lastInput?{lastInput}:{})});
  }
}
