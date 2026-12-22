import {safePiExecutionPhase,safePiRetry,type PiExecutionPhase,type PiExecutionStatus} from '../../contracts/activity-display.js';
import {isRecord} from './session.js';
import type {WorkerProgress} from './worker-protocol.js';

export interface WorkerWatchdogTiming {
  intervalMs:number;
  timeoutMs:number;
  missedProbes:number;
  idleWarningMs:number;
}

export const DEFAULT_WORKER_WATCHDOG:WorkerWatchdogTiming={
  intervalMs:10_000,timeoutMs:5_000,missedProbes:3,idleWarningMs:180_000,
};

export function readWorkerProgress(value:unknown):WorkerProgress|undefined{
  if(!isRecord(value)||typeof value.id!=='string'||typeof value.revision!=='number'||
    !Number.isSafeInteger(value.revision)||value.revision<1)return;
  const phase=safePiExecutionPhase(value.phase),retry=safePiRetry(value.retry);
  if(phase)return {id:value.id,revision:value.revision,phase,...(retry?{retry}:{})};
}

/** Observes one running SDK operation. A responsive worker may legitimately have no progress. */
export class WorkerWatchdog {
  private readonly timer:ReturnType<typeof setInterval>;
  private stopped=false;
  private probing=false;
  private missed=0;
  private revision=0;
  private phaseStartedAt=Date.now();
  private lastProgressAt=this.phaseStartedAt;
  private lastProgress=performance.now();
  private lastContact=this.lastProgress;
  private retry:WorkerProgress['retry'];
  private previous?:string;

  constructor(readonly id:string,private phase:PiExecutionPhase,private readonly timing:WorkerWatchdogTiming,
    private readonly probe:()=>Promise<WorkerProgress|undefined>,private readonly unresponsive:()=>void,
    private readonly publish?:(status:PiExecutionStatus)=>void){
    this.timer=setInterval(()=>{void this.check();},timing.intervalMs);
    this.timer.unref();
    this.report();
  }

  observe(progress:WorkerProgress){
    if(this.stopped||progress.id!==this.id||progress.revision<=this.revision)return;
    this.revision=progress.revision;
    if(this.phase!==progress.phase||JSON.stringify(this.retry)!==JSON.stringify(progress.retry)){
      this.phase=progress.phase;this.retry=progress.retry;this.phaseStartedAt=Date.now();
    }
    this.noteProgress();
  }

  noteProgress(){
    if(this.stopped)return;
    this.lastContact=this.lastProgress=performance.now();
    this.lastProgressAt=Date.now();this.missed=0;
    this.report();
  }

  stop(){this.stopped=true;clearInterval(this.timer);}

  private async check(){
    if(this.stopped||this.probing)return;
    const sentAt=performance.now();
    this.probing=true;
    try{
      const progress=await this.probe();
      if(this.stopped)return;
      this.lastContact=performance.now();this.missed=0;
      if(progress)this.observe(progress);
    }catch{
      if(this.stopped)return;
      // Real output proves liveness. A suspended parent process can also miss a single deadline.
      const timely=performance.now()-sentAt<=this.timing.timeoutMs+this.timing.intervalMs;
      this.missed=timely&&this.lastContact<=sentAt?this.missed+1:0;
      if(this.missed>=this.timing.missedProbes){this.stop();this.unresponsive();return;}
    }finally{
      this.probing=false;
      this.report();
    }
  }

  private report(){
    if(this.stopped)return;
    const expectedDelay=this.retry?.delayMs??0;
    const slow=this.phase!=='waiting_user'&&performance.now()-this.lastProgress>=expectedDelay+this.timing.idleWarningMs;
    const status:PiExecutionStatus={phase:this.phase,phaseStartedAt:this.phaseStartedAt,lastProgressAt:this.lastProgressAt,
      ...(this.retry?{retry:this.retry}:{}),...(slow?{slow:true}:{}),...(this.missed?{checking:true}:{})};
    // Transport checks and streamed tokens do not become stored history events.
    const key=JSON.stringify({...status,lastProgressAt:undefined});
    if(key===this.previous)return;
    this.previous=key;this.publish?.(status);
  }
}
