import type { DatabaseSync } from 'node:sqlite';
import type { ShelfEntry,ShelfRequest,ShelfSnapshot } from '../contracts/workspace-shelf';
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
  deleted(id:string):boolean{
    return this.db.prepare("SELECT 1 FROM workspace_shelf WHERE kind='chat' AND id=? AND deleted=1").get(id)!==undefined;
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
    this.target(request);
    if(action!=='pin'&&action!=='unpin')throw new RequestError('Неизвестное действие со списком.');
    if(kind==='chat'&&this.deleted(id))throw new RequestError('Чат удалён.');
    this.db.prepare(`INSERT INTO workspace_shelf(kind,id,project_id,pinned) VALUES (?,?,?,?)
      ON CONFLICT(kind,id) DO UPDATE SET pinned=excluded.pinned`).run(kind,id,projectId,action==='pin'?1:0);
    return this.list();
  }
  list():ShelfSnapshot {
    const rows=this.db.prepare(`SELECT s.id,s.kind,s.project_id AS projectId,s.pinned,s.touched AS updatedAt,c.title
      FROM workspace_shelf s JOIN conversations c ON s.kind='chat' AND s.id=c.id AND s.project_id=c.project_id AND s.deleted=0
      UNION ALL SELECT s.id,s.kind,s.project_id,s.pinned,r.updated_at,
      json_extract(w.graph,'$.name') FROM workspace_shelf s JOIN workflow_runs r
      ON s.kind='run' AND s.id=r.id AND s.project_id=r.project_id JOIN workflow_revisions w ON w.id=r.revision_id
      ORDER BY updatedAt DESC`).all() as unknown as (Omit<ShelfEntry,'pinned'|'updatedAt'>&{pinned:0|1;updatedAt:string|null})[];
    return {kind:'workspace_shelf',entries:rows.map(({pinned,updatedAt,...entry})=>({...entry,pinned:pinned===1,
      ...(updatedAt?{updatedAt}:{})}))};
  }
}
