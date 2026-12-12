// Local viewer for one fresh temporary profile. No generic Core IPC/API proxy.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { init, execute } from './runtime/local-workspace.mjs';
const dir = await mkdtemp(join(tmpdir(),'pi-pa-desk-'));
const key = randomBytes(32).toString('base64url');
let origin, queue = Promise.resolve(), closing = false;
const assets = new Map(await Promise.all([['/','index.html','text/html'],['/style.css','style.css','text/css'],['/desk.js','desk.js','text/javascript']]
  .map(async ([route,file,type]) => [route, [await readFile(new URL('./desk/'+file,import.meta.url)),type]])));
const server = createServer({requestTimeout:6000,headersTimeout:6000},async(req,res)=>{
  const end=(code,text,type='text/plain')=>{res.writeHead(code,{'Content-Type':type+'; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
    'Referrer-Policy':'no-referrer','Cross-Origin-Resource-Policy':'same-origin','Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"});res.end(text)};
  if (closing || !origin || req.headers.host !== new URL(origin).host) return end(403,'Forbidden');
  if (req.method==='GET' && assets.has(req.url)) { const [bytes,type]=assets.get(req.url);return end(200,bytes,type); }
  if (req.method!=='POST' || req.url!=='/api') return end(404,'Not found');
  if (req.headers.origin!==origin || req.headers['x-pi-pa-key']!==key || req.headers['content-type']!=='application/json') return end(403,'Forbidden');
  try {
    let body='',n=0; for await(const chunk of req){n+=chunk.byteLength;if(n>2048)return end(413,'Too large');body+=chunk.toString('utf8')}
    const v=JSON.parse(body); let task;
    if(v?.action==='list') task=()=>execute('status',dir);
    else if(v?.action==='new')task=()=>execute('new-chat',dir);
    else if(v?.action==='mode' && typeof v.id==='string' && /^[a-f0-9-]{36}$/.test(v.id) && ['ask','work'].includes(v.mode) && Number.isSafeInteger(v.version) && v.version>=0)
      task=()=>execute('mode',dir,v.id,v.mode,v.version);
    else return end(400,'Unknown operation');
    const job=queue.then(task); queue=job.catch(()=>{}); const data=await job;
    if(v.action==='list') return end(200,JSON.stringify({chats:data.conversations}),'application/json');
    return end(200,JSON.stringify({id:data.id}),'application/json');
  } catch {return end(409,'Действие не сохранено. Обновите список и повторите.');}
});
async function stop() {
  if(closing)return;closing=true;server.closeAllConnections();if(server.listening)await new Promise(r=>server.close(r));await queue; await rm(dir,{recursive:true,force:true});
}
try {
  await init(dir);
  await new Promise((ok,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',ok)});
  origin=`http://127.0.0.1:${server.address().port}`;
  console.log('Pi Pa · локальная панель. Откройте ссылку ниже. Остановка: Ctrl+C.');
  console.log(origin+'/#'+key); process.once('SIGINT',stop);process.once('SIGTERM',stop);
}catch(e){console.error(e.message);await stop();process.exitCode=1;}
