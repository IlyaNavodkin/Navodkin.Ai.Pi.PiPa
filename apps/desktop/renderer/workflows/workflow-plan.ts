import type {WorkflowGraph} from '../../../../packages/contracts/workflow'

// A source reachable from the predicate is not necessarily present on every route.
// Checks intentionally fall back to "block"; a missing condition source stops the run.
export function optionalSources(graph:WorkflowGraph){
  const start=graph.nodes.find(n=>n.kind==='start')
  if(!start)return []
  const children=new Map<string,string[]>()
  for(const e of graph.edges){const out=children.get(e.source)??[];out.push(e.target);children.set(e.source,out)}
  const reachableWithout=(id:string)=>{
    const seen=new Set<string>(),q=[start.id]
    while(q.length){const cur=q.pop()!;if(seen.has(cur)||cur===id)continue;seen.add(cur);q.push(...(children.get(cur)??[]))}
    return seen
  }
  return graph.nodes.flatMap(n=>{
    const source=n.predicate?.source
    if(source?.type!=='agent_output'||!reachableWithout(source.nodeId).has(n.id))return []
    const agent=graph.nodes.find(x=>x.id===source.nodeId&&x.kind==='agent')
    return agent?[{node:n,agent,fallback:n.kind==='check'?'block' as const:'stop' as const}]:[]
  })
}

/** Stable BFS columns with detached nodes parked on the last rail. Cycles cannot cause unbounded growth. */
export function arrange(graph:WorkflowGraph):WorkflowGraph{
  const depth=new Map<string,number>(),slots=new Map<number,number>(),queue=graph.nodes.filter(n=>n.kind==='start').map(n=>n.id)
  for(const id of queue)depth.set(id,0)
  for(let i=0;i<queue.length;i++)for(const edge of graph.edges){
    if(edge.source!==queue[i]||depth.has(edge.target))continue
    depth.set(edge.target,depth.get(edge.source)!+1);queue.push(edge.target)
  }
  const detached=Math.max(-1,...depth.values())+1
  // Straight transitions have no labels. Leave extra space for named branches.
  const column = graph.edges.every(edge => edge.branch === 'next') ? 204 : 292
  return {...graph,nodes:graph.nodes.map(node=>{
    const rank=depth.get(node.id)??detached,row=slots.get(rank)??0;slots.set(rank,row+1)
    return {...node,position:{x:rank*column,y:row*170}}
  })}
}

/** Immutable graphs share unchanged rows. Merge repeated text/drag samples, not distinct structural edits. */
export class GraphHistory{
  private past:WorkflowGraph[]=[]
  private future:WorkflowGraph[]=[]
  private last?:{key:string;at:number}
  get canUndo(){return this.past.length>0}
  get canRedo(){return this.future.length>0}
  push(before:WorkflowGraph,key?:string,now=Date.now()){
    if(!key||this.last?.key!==key||now-this.last.at>400||now<this.last.at){
      this.past.push(before);if(this.past.length>48)this.past.shift()
    }
    this.last=key?{key,at:now}:undefined
    this.future.length=0
  }
  step(direction:'undo'|'redo',current:WorkflowGraph){
    const from=direction==='undo'?this.past:this.future,to=direction==='undo'?this.future:this.past
    const next=from.pop()
    if(!next)return
    this.last=undefined;to.push(current);return next
  }
  barrier(){this.last=undefined}
}

export function mergeCatalog<T extends {id:string;draftVersion:number;revisions:readonly unknown[]}>(incoming:readonly T[],existing:readonly T[]){
  const entries=new Map(existing.map(x=>[x.id,x]))
  for(const entry of incoming){
    const current=entries.get(entry.id)
    if(!current||entry.draftVersion>current.draftVersion||entry.draftVersion===current.draftVersion&&entry.revisions.length>=current.revisions.length)entries.set(entry.id,entry)
  }
  return [...entries.values()]
}
