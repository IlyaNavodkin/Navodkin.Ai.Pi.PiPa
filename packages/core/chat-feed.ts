import type {DatabaseSync} from 'node:sqlite';
import type {FeedData} from '../contracts/chat-feed';

export const MAX_CHAT_FEED_EVENTS=480;
export function migrateChatFeed(db:DatabaseSync){
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_feed (
      seq INTEGER PRIMARY KEY REFERENCES events(seq),
      turn_id TEXT NOT NULL REFERENCES turns(id),
      data TEXT NOT NULL CHECK(json_valid(data))
    );
    CREATE INDEX IF NOT EXISTS chat_feed_turn ON chat_feed(turn_id,seq);
    PRAGMA user_version=34;
  `);
}

/** The SQLite event sequence is the only order. Display text updates the original phase in Store. */
export function appendFeed(db:DatabaseSync,turnId:string,seq:number,data:FeedData):void{
  // Parallel chats share a database, but only events in this conversation split its stream.
  const last=db.prepare('SELECT seq,data FROM chat_feed WHERE turn_id=? ORDER BY seq DESC LIMIT 1').get(turnId);
  const previous=last && !db.prepare(`SELECT 1 FROM chat_feed f JOIN turns t ON t.id=f.turn_id
    WHERE f.seq>? AND t.conversation_id=(SELECT conversation_id FROM turns WHERE id=?) LIMIT 1`).get(last.seq,turnId)
    ? JSON.parse(String(last.data)) as FeedData : undefined;
  if(previous?.kind==='text'&&data.kind==='text'&&previous.end===data.start){
    db.prepare('UPDATE chat_feed SET data=? WHERE seq=?').run(JSON.stringify({...previous,end:data.end}),last!.seq);
    return;
  }
  if(previous?.kind==='thinking'&&data.kind==='thinking'&&previous.stage===data.stage)return;
  const count=Number(db.prepare('SELECT count(*) AS n FROM chat_feed WHERE turn_id=?').get(turnId)?.n);
  if(count>=MAX_CHAT_FEED_EVENTS&&data.kind!=='child'&&data.kind!=='capture')return;
  db.prepare('INSERT INTO chat_feed (seq,turn_id,data) VALUES (?,?,?)')
    .run(seq,turnId,JSON.stringify(count===MAX_CHAT_FEED_EVENTS-1&&data.kind!=='child'&&data.kind!=='capture'?{kind:'limit'}:data));
}
