import type { DatabaseSync } from 'node:sqlite';
import type { ShelfEntry,ShelfKind,ShelfRequest,ShelfSnapshot } from '../contracts/workspace-shelf';
import { RequestError } from './request-error';

export function migrateWorkspaceShelf(db:DatabaseSync){
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_shelf (
      kind TEXT NOT NULL CHECK(kind IN ('chat','run')),
      id TEXT NOT NULL,
      project_id TEXT NOT NULL REFERENCES projects(id),
      pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1)),
      archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1)),
      touched TEXT,
      PRIMARY KEY(kind,id)
    );
    CREATE INDEX IF NOT EXISTS workspace_shelf_archived ON workspace_shelf(kind,archived,id);
    PRAGMA user_version=33;
  `);
}

type Change=Extract<ShelfRequest,{type:'workspace.shelf.change'}>;
export class WorkspaceShelf {
  constructor(private readonly db:DatabaseSync){}
  archived(kind:ShelfKind,id:string):boolean{
    return this.db.prepare('SELECT archived FROM workspace_shelf WHERE kind=? AND id=?').get(kind,id)?.archived===1;
  }
  touchChat(id:string) {
    this.db.prepare(`INSERT INTO workspace_shelf(kind,id,project_id,touched)
      SELECT 'chat',id,project_id,? FROM conversations WHERE id=?
      ON CONFLICT(kind,id) DO UPDATE SET touched=excluded.touched`).run(new Date().toISOString(),id);
  }
  target({kind,id,projectId}:Change):{status?:string}{
    const row=kind==='chat'?this.db.prepare(`SELECT c.id FROM conversations c WHERE c.id=? AND c.project_id=?
      AND c.managed_workflow_run_id IS NULL AND NOT EXISTS (SELECT 1 FROM subagent_runs s WHERE s.child_conversation_id=c.id)`).get(id,projectId):
      this.db.prepare('SELECT status FROM workflow_runs WHERE id=? AND project_id=?').get(id,projectId);
    if(!row)throw new RequestError('Элемент не найден в выбранном проекте.');
    return {status:typeof row.status==='string'?row.status:undefined};
  }
  change(request:Change):ShelfSnapshot{
    const {id,kind,projectId,action}=request;
    const target=this.target(request);
    if(action==='archive'&&kind==='run'&&target.status!=='succeeded'&&target.status!=='failed'&&
      target.status!=='cancelled'&&target.status!=='accepted_partial'){
      throw new RequestError('Активный, ожидающий, приостановленный или непроверенный запуск нельзя убрать.');
    }
    if(this.archived(kind,id)&&(action==='pin'||action==='unpin'))throw new RequestError('Сначала верните элемент из архива.');
    this.db.prepare(`INSERT INTO workspace_shelf(kind,id,project_id,pinned,archived) VALUES (?,?,?,?,?)
      ON CONFLICT(kind,id) DO UPDATE SET pinned=CASE WHEN ? THEN excluded.pinned ELSE pinned END,
        archived=CASE WHEN ? THEN excluded.archived ELSE archived END`).run(kind,id,projectId,action==='pin'?1:0,action==='archive'?1:0,
          action==='pin'||action==='unpin'?1:0,action==='archive'||action==='restore'?1:0);
    return this.list();
  }
  list():ShelfSnapshot {
    const rows=this.db.prepare(`SELECT s.id,s.kind,s.project_id AS projectId,s.pinned,s.archived,s.touched AS updatedAt,c.title
      FROM workspace_shelf s JOIN conversations c ON s.kind='chat' AND s.id=c.id AND s.project_id=c.project_id
      UNION ALL SELECT s.id,s.kind,s.project_id,s.pinned,s.archived,r.updated_at,
      json_extract(w.graph,'$.name') FROM workspace_shelf s JOIN workflow_runs r
      ON s.kind='run' AND s.id=r.id AND s.project_id=r.project_id JOIN workflow_revisions w ON w.id=r.revision_id
      ORDER BY updatedAt DESC`).all() as unknown as (Omit<ShelfEntry,'pinned'|'archived'|'updatedAt'>&{pinned:0|1;archived:0|1;updatedAt:string|null})[];
    return {kind:'workspace_shelf',entries:rows.map(({pinned,archived,updatedAt,...entry})=>({...entry,pinned:pinned===1,archived:archived===1,
      ...(updatedAt?{updatedAt}:{})}))};
  }
}
