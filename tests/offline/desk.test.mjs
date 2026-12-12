import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

test('isolated loopback manager: HTML assets, restricted API, independent modes, stale write rejected', {timeout:30000}, async()=>{
  const child=spawn(process.execPath,['scripts/desk.mjs'],{cwd:fileURLToPath(new URL('../../',import.meta.url)),stdio:['ignore','pipe','pipe']});
  const exit=once(child,'exit');const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  try {
    await lines.next();const second=await lines.next();assert.equal(second.done,false,'manager did not start');
    const url=new URL(second.value);assert.equal(url.hostname,'127.0.0.1');const origin=url.origin, key=url.hash.slice(1);
    const get=path=>fetch(origin+path);
    const post=(body,credentials=key,source=origin)=>fetch(origin+'/api',{method:'POST',headers:{'Content-Type':'application/json','Origin':source,'X-Pi-Pa-Key':credentials},body:JSON.stringify(body)});
    const page=await get('/');assert.match(page.headers.get('Content-Security-Policy'),/frame-ancestors 'none'/);assert.match(await page.text(),/Права Pi/);
    for(const asset of ['/desk.js','/style.css'])assert.equal((await get(asset)).status,200);
    const labels=await (await get('/desk.js')).text()
    assert.match(labels,/Work · Чат может менять файлы и запускать команды/)
    assert.doesNotMatch(labels,/Только инструменты закреплённой ревизии/)
    assert.equal((await post({action:'new'},'not-a-token')).status,403);assert.equal((await post({action:'new'},key,'http://other.invalid')).status,403);
    assert.equal((await post({action:'turn.send'})).status,400);
    const list=async()=>{const r=await post({action:'list'});assert.equal(r.status,200);return (await r.json()).chats};
    const [chat]=await list();assert.equal(chat.mode,'work');
    assert.equal((await post({action:'mode',mode:'ask',version:0,id:chat.id})).status,200);
    assert.equal((await post({action:'mode',mode:'work',version:0,id:chat.id})).status,409);
    assert.equal((await post({action:'new'})).status,200);
    const rows=await list();assert.equal(rows.length,2);assert.equal(rows[0].mode,'ask');assert.equal(rows[0].modeVersion,1);assert.equal(rows[1].mode,'work');
  } finally {child.kill('SIGTERM');await exit;}
});
