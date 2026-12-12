import type { DatabaseSync } from 'node:sqlite';
import type { TokenCounts, UsageRequest, UsageReport } from '../contracts/insights';

const fields=['input','output','cacheRead','cacheWrite'] as const;
const zero:TokenCounts={input:0,output:0,cacheRead:0,cacheWrite:0};
const dayMs=86_400_000;
const day=(time:number)=>new Date(time).toISOString().slice(0,10);
const monday=(time:number)=>time-((new Date(time).getUTCDay()+6)%7)*dayMs;
const sums='coalesce(sum(input),0) input, coalesce(sum(output),0) output, coalesce(sum(cacheRead),0) cacheRead, coalesce(sum(cacheWrite),0) cacheWrite';
const columns={model:['model','model'],agent:['agent','agentName'],workflow:['workflow','workflowName'],run:['run','workflowName']} as const;

export function migrateUsage(db:DatabaseSync){
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_observations (
      id INTEGER PRIMARY KEY, turn TEXT NOT NULL, observed INTEGER, project TEXT NOT NULL,
      model TEXT, agent TEXT, agentName TEXT, workflow TEXT, workflowName TEXT, run TEXT,
      input INTEGER NOT NULL, output INTEGER NOT NULL, cacheRead INTEGER NOT NULL, cacheWrite INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS usage_time ON usage_observations(observed);
    CREATE INDEX IF NOT EXISTS usage_project_time ON usage_observations(project,observed);
    CREATE INDEX IF NOT EXISTS usage_turn ON usage_observations(turn);
    PRAGMA user_version=37;
  `);
  // Old snapshots are cumulative. A copied transcript is not new consumption. No fabricated day
  // or model for historical counters, even if the current chat configuration names a model.
  db.exec(`WITH imported AS MATERIALIZED (SELECT turn_id FROM events WHERE type='turn.history_imported' AND turn_id IS NOT NULL),
    old AS (SELECT t.id, c.project_id, json_extract(CASE WHEN json_valid(t.activity) THEN t.activity END,'$.usage') AS u
    FROM turns t JOIN conversations c ON c.id=t.conversation_id WHERE t.activity IS NOT NULL
      AND t.id NOT IN (SELECT turn_id FROM imported) AND NOT EXISTS (SELECT 1 FROM usage_observations WHERE turn=t.id))
    INSERT INTO usage_observations(turn,project,input,output,cacheRead,cacheWrite)
    SELECT id,project_id,${fields.map(k=>`json_extract(u,'$.${k}')`).join(',')} FROM old
    WHERE json_valid(u) AND ${fields.map(k=>`json_type(u,'$.${k}')='integer' AND json_extract(u,'$.${k}') BETWEEN 0 AND 9007199254740991`).join(' AND ')}`);
}

/** Called inside the same transaction that advances the canonical turn usage watermark. */
export function recordUsage(db:DatabaseSync,turnId:string,next:TokenCounts,previous:TokenCounts=zero,model?:string,now=Date.now()){
  if(fields.some(k=>!Number.isSafeInteger(next[k])||next[k]<previous[k])||fields.every(k=>next[k]===previous[k]))return false;
  db.prepare(`INSERT INTO usage_observations(turn,observed,project,model,agent,agentName,workflow,workflowName,run,input,output,cacheRead,cacheWrite)
    SELECT t.id,?,c.project_id,?,a.agent_id,substr(json_extract(a.settings,'$.name'),1,80),
      w.workflow_id,substr(json_extract(w.graph,'$.name'),1,100),r.id,?,?,?,?
    FROM turns t JOIN conversations c ON t.conversation_id=c.id
    LEFT JOIN agent_revisions a ON c.agent_revision_id=a.id
    LEFT JOIN workflow_runs r ON r.id=c.managed_workflow_run_id
    LEFT JOIN workflow_revisions w ON r.revision_id=w.id WHERE t.id=?`)
    .run(now,model??null,...fields.map(k=>next[k]-previous[k]),turnId);
  return true;
}

export function usageReport(db:DatabaseSync,r:UsageRequest,now=Date.now()):UsageReport{
  const end=Math.floor(now/dayMs)*dayMs+dayMs,start=end-r.days*dayMs;
  const project=r.projectId?' AND project=?':'',scope=r.projectId?[r.projectId]:[];
  const from=` FROM usage_observations WHERE observed>=? AND observed<?${project}`,params=[start,end,...scope];
  const date=r.interval==='week'?"date(observed/1000,'unixepoch','-6 days','weekday 1')":"date(observed/1000,'unixepoch')";
  const points=db.prepare(`SELECT ${date} AS d, ${sums}${from} GROUP BY d ORDER BY d`).all(...params) as unknown as Array<{d:string}&TokenCounts>;
  const timeline:UsageReport['timeline']=[],total={...zero},byDate=new Map(points.map(({d,...counts})=>[d,counts]));
  for(let t=r.interval==='week'?monday(start):start;t<end;t+=dayMs*(r.interval==='week'?7:1)){
    const key=day(t),values=byDate.get(key)??zero;
    for(const field of fields)total[field]+=values[field];
    timeline.push({date:key,...values});
  }
  const [key,name]=columns[r.group];
  const breakdown=db.prepare(`SELECT ${key} AS key,max(${name}) AS name, ${sums}${from}
    GROUP BY ${key} ORDER BY sum(input+output+cacheRead+cacheWrite) DESC,${key} LIMIT 51 OFFSET ?`)
    .all(...params,r.offset??0).map(row=>({...row})) as unknown as UsageReport['breakdown'];
  const undated=db.prepare(`SELECT ${sums} FROM usage_observations WHERE observed IS NULL${project}`).get(...scope) as unknown as TokenCounts;
  return {kind:'usage',from:day(start),through:day(end-dayMs),total,timeline,undated:{...undated},breakdown:breakdown.slice(0,50),more:breakdown.length>50};
}
