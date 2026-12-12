import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { AGENT_PI_TOOLS, ASK_HUMAN_CAPABILITY } from '../../contracts/index.js';
import { isRewindFileEvidence, type FileRevision, type RewindFileEvidence } from '../../contracts/chat-rewind.js';

type FileMutation = Extract<RewindFileEvidence,{kind:'file'}>;
const observerChannel = Symbol.for('pi-pa.internal.file-evidence.v1');
const scope=globalThis as typeof globalThis & { [observerChannel]?: FileTurnCoverage };

export function fileHash(bytes:Uint8Array) { return createHash('sha256').update(bytes).digest('hex'); }
export function revision(stats:BigIntStats,bytes:Uint8Array):FileRevision{
  return {sha256:fileHash(bytes),device:String(stats.dev),inode:String(stats.ino),size:bytes.length,
    modified:String(stats.mtimeNs),changed:String(stats.ctimeNs),mode:Number(stats.mode & 0o777n),owner:String(stats.uid),group:String(stats.gid)};
}
export function sameFileRevision(a:FileRevision,b:FileRevision,allowMoved=false) {
  return a.sha256===b.sha256&&a.device===b.device&&a.inode===b.inode&&a.size===b.size&&a.modified===b.modified&&
    (allowMoved||a.changed===b.changed)&&a.mode===b.mode&&a.owner===b.owner&&a.group===b.group;
}
export function observingMutation(id:string) { return scope[observerChannel]?.pending.has(id)===true; }
export function recordMutation(id:string,evidence:RewindFileEvidence):void { scope[observerChannel]?.record(id,evidence); }

export class FileTurnCoverage {
  readonly pending = new Map<string,{name:string; evidence?:FileMutation}>();
  private invalid = false;
  private total = 0;
  private evidence?:FileMutation;
  constructor(){scope[observerChannel]=this;}
  start(id:string,name:string){
    if (++this.total>128 || id.length>256 || this.pending.has(id)) { this.invalid=true;return; }
    if (name==='edit'||name==='write') this.pending.set(id,{name});
    else if (!AGENT_PI_TOOLS.some(tool=>tool===name) && name!==ASK_HUMAN_CAPABILITY) this.invalid=true;
  }
  record(id:string,evidence:RewindFileEvidence){
    const entry=this.pending.get(id);
    if(!entry||entry.evidence||!isRewindFileEvidence(evidence)||evidence.kind!=='file'){this.invalid=true;return;}
    entry.evidence=evidence;
  }
  end(id:string,name:string,error:boolean){
    if(name!=='edit'&&name!=='write')return;
    const entry=this.pending.get(id);this.pending.delete(id);
    if(!entry||entry.name!==name||!entry.evidence||error){this.invalid=true;return;}
    const next=entry.evidence;
    if(!this.evidence){this.evidence=next;return;}
    const first=this.evidence;
    if(first.name!==next.name || !sameFileRevision(first.after,next.before)){this.invalid=true;return;}
    this.evidence={...first,after:next.after};
  }
  finish():RewindFileEvidence{
    if(scope[observerChannel]===this) Reflect.deleteProperty(scope,observerChannel);
    return this.invalid||this.pending.size?{kind:'incomplete'}:this.evidence??{kind:'complete'};
  }
}
