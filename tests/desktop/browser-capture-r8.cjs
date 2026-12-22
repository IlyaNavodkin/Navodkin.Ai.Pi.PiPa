// Windows acceptance: the real Pi Pa renderer, Electron native WebContents and pinned SDK.
const assert=require('node:assert/strict');
const {randomUUID,createHash}=require('node:crypto');
const {once}=require('node:events');
const {createServer}=require('node:http');
const {mkdtemp,mkdir,rm,readFile}=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const {_electron}=require('playwright-core');
const {createPiFixture}=require('../../spikes/pi/r04.cjs');
const repo=resolve(__dirname,'../..');
const ask=(page,input)=>page.evaluate(input=>window.piPa.request(input),input);
const fixtureText='Pi Pa R8 local page';
const images=!process.argv.includes('--text'),extended=!images||process.argv.includes('--vision');
const fixture='<!doctype html><meta name="viewport" content="width=device-width"><title>R8 local</title><style>h1{margin:0}body{margin:0;height:2200px}textarea,#bottom{box-sizing:border-box;position:absolute;width:100px;left:40px}textarea{top:80px;height:50px}#bottom{top:1900px;height:80px;background:#1177cc}</style><h1>'+fixtureText+'</h1><textarea role="combobox" aria-label="Запрос"></textarea><div class="target" hidden></div><div id="bottom" class="target"></div>';
let server,app,provider;
const basePromise=mkdtemp(join(tmpdir(),'pipa-r8-desktop-'));
async function main(){
  const base=await basePromise,project=join(base,'Test Project');
  await mkdir(project);
  server=createServer((req,res)=>req.url==='/fixture'?
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(fixture):
    res.writeHead(404).end());
  const ready=once(server,'listening');server.listen(0,'127.0.0.1');await ready;
  const url='http://127.0.0.1:'+server.address().port+'/fixture';
  provider=await createPiFixture(base,{compaction:{enabled:false},images,collectImages:true});
  const exe=process.argv.includes('--app')?resolve(process.argv[process.argv.indexOf('--app')+1]):null
  app=await _electron.launch({executablePath:exe??require('electron'),cwd:exe?require('node:path').dirname(exe):repo,args:exe?[]:[repo],env:{...provider.environment,PIPA_PROFILE_DIR:join(base,'profile')}});
  const page=await require('./russian-window.cjs')(app);page.setDefaultTimeout(20_000);
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await app.evaluate(({BrowserWindow,dialog},folder)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});
    BrowserWindow.getAllWindows()[0].setSize(1280,850);
  },project);
  await page.getByRole('button',{name:'Открыть папку',exact:true}).click();
  await page.getByRole('button',{name:'Новый чат',exact:true}).click();
  await page.getByRole('heading',{name:'Чат 1',exact:true}).waitFor();
  const chat=(await ask(page,{type:'snapshot',view:'shell'})).conversations[0];
  assert.equal(await page.getByRole('region',{name:'Общий браузер',exact:true}).count(),0);
  await page.getByRole('textbox',{name:'Сообщение для Pi',exact:true}).fill('Open the local test fixture');
  await page.getByRole('button',{name:'Отправить',exact:true}).click();
  let index=1,call=await provider.waitFor(index);
  async function tool(name,args){
    call.toolCall('r8_'+index,name,args);
    call=await provider.waitFor(++index);
    if(!extended)assert.equal(call.imageUrls.length,name==='browser_screenshot'?1:0);
    if(!images)assert.deepEqual(call.imageUrls,[]);
    const result=call.context.findLast(item=>item.role==='tool');
    assert.ok(result,name);
    try{return JSON.parse(result.text);}catch{return {error:result.text};}
  }
  const begun=performance.now();
  const opened=await tool('browser_tabs',{});
  const firstTabsMs=performance.now()-begun;
  assert.equal(opened.kind,'tabs');assert.equal(opened.tabs.length,1);
  const target={tabId:opened.tabId,documentId:opened.documentId};
  assert.equal((await tool('browser_snapshot',target)).empty,true);
  const navStarted=performance.now();
  const nav=await tool('browser_navigate',{...target,url});
  const navigationMs=performance.now()-navStarted;
  assert.equal(nav.outcome,'applied',JSON.stringify(nav));
  assert.equal(nav.nextTarget.tabId,target.tabId);
  assert.notEqual(nav.nextTarget.documentId,target.documentId);
  const snap=await tool('browser_snapshot',nav.nextTarget);
  assert.equal(snap.kind,'snapshot',JSON.stringify(snap));
  assert.ok(snap.items.some(row=>row.name===fixtureText));
  assert.ok((await tool('browser_snapshot',target)).error,'Old document identity is rejected.');
  if(extended){
    const clip={x:40,y:1900,width:100,height:80};
    let sharedCapture,full;
    for(const background of [false,true]){
      const {tabId,documentId}=background?await tool('browser_headless',{url,viewportWidth:1440,viewportHeight:900}):nav.nextTarget;
      const scope={tabId,documentId};
      async function shot(options,label){
        const result=await tool('browser_screenshot',{...scope,...options});
        assert.equal(result.kind,'screenshot',JSON.stringify(result).slice(0,500));
        assert.equal(result.mode,options.mode??'viewport');
        assert.equal(result.background,background);
        assert.equal(result.delivery,images?'model':'text-only');
        const card=page.locator('figure[data-browser-capture="'+result.captureId+'"]');
        await card.getByText((background?'Фоновый браузер':'Общая вкладка')+' · '+label,{exact:true}).waitFor();
        await card.getByText(images?/С изображением для модели/:/Модели только текст/).waitFor();
        await card.scrollIntoViewIfNeeded();
        await card.locator('img[src^="blob:"]').first().waitFor();
        const bytes=Buffer.from(await page.evaluate(async id=>{
          const history=await window.piPa.request({type:'snapshot'});
          const {projectId,conversationId,turnId}=history.turns.flatMap(t=>t.feed??[]).find(i=>i.kind==='capture'&&i.capture.id===id).capture;
          return Array.from((await window.piPa.readBrowserCapture({id,projectId,conversationId,turnId})).bytes);
        },result.captureId));
        if(images)assert.equal(call.imageUrls.at(-1),'data:image/png;base64,'+bytes.toString('base64'));
        return {...result,bytes};
      }
      const view=await shot({},'Видимая область');
      assert.equal(view.clip.y,0);
      full=await shot({mode:'full'},'Вся страница');
      assert.equal(full.clip.height,2200);
      assert.equal(full.height,1200);
      const region=await shot({mode:'region',clip},'Область');
      assert.deepEqual(region.clip,clip);
      const selected=await shot({mode:'element',selector:'.target'},'Элемент');
      assert.deepEqual(selected.clip,clip);
      assert.deepEqual(selected.bytes,region.bytes);
      const pixel=await app.evaluate(({nativeImage},png)=>[...nativeImage.createFromDataURL('data:image/png;base64,'+png).toBitmap().slice(0,4)],region.bytes.toString('base64'));
      assert.deepEqual(pixel,[204,119,17,255]);
      const found=await tool('browser_find',{...scope,text:'Запрос'});
      const ref={mode:'element',ref:found.items.find(i=>i.ref).ref,snapshotId:found.snapshotId};
      if(!background)await app.evaluate(({BrowserWindow})=>{
        const wc=BrowserWindow.getAllWindows()[0].contentView.children.find(c=>c.webContents).webContents
        return wc.executeJavaScript('document.body.insertAdjacentHTML("beforeend",\'<span style="position:absolute;inset:80px auto auto 40px;width:100px;height:50px"></span>\')')
      })
      const control=await shot(ref,'Элемент');
      assert.deepEqual(control.clip,{x:40,y:80,width:100,height:50});
      await tool('browser_snapshot',scope);
      assert.match((await tool('browser_screenshot',{...scope,...ref})).error,/BRW-323/);
      assert.match((await tool('browser_screenshot',{...scope,mode:'element',selector:'textarea,div'})).error,/BRW-322/);
      const list=await tool('browser_files_list',scope);
      const file=list.files.find(f=>f.id===selected.captureId);
      assert.equal(file?.source,'capture',JSON.stringify(list).slice(0,400));
      assert.equal(file.sha256,createHash('sha256').update(selected.bytes).digest('hex'));
      const path=background?'background.png':'visible.png';
      const save=async fileId=>tool('browser_files_get',{...scope,fileId,path});
      if(background){
        assert.ok(!list.files.some(f=>f.id===sharedCapture));
        assert.equal((await save(sharedCapture)).outcome,'rejected');
      }else sharedCapture=file.id;
      const exported=await save(file.id);
      assert.equal(exported.outcome,'applied',JSON.stringify(exported));
      assert.equal((await save(full.captureId)).outcome,'rejected');
      assert.deepEqual(await readFile(join(project,path)),selected.bytes);
      if(background){
        // The old per-turn quota stopped the next screenshot after twelve captures.
        await shot({mode:'region',clip},'Область');
        await shot({mode:'region',clip},'Область');
      }
      if(!background){
        await page.getByRole('button',{name:'Настройки страницы',exact:true}).click();
        const device=page.getByRole('button',{name:'Размер экрана'});
        await device.click();
        await page.locator('.pp-select-options').getByText('Телефон').click();
        await app.evaluate(async({webContents},url)=>{
          const w=webContents.getAllWebContents().find(w=>w.getURL()===url&&!w.isOffscreen());
          await w.executeJavaScript('new Promise((resolve,reject)=>{let n=0;function tick(){if(innerWidth===390)resolve(true);else if(++n>150)reject(Error("Phone size unavailable"));else requestAnimationFrame(tick)}tick()})');
        },url);
        const mobile=await shot({mode:'region',clip},'Область');
        assert.equal(mobile.viewportWidth,390);
        assert.deepEqual(mobile.bytes,region.bytes);
        await device.click();
        await page.locator('.pp-select-options').getByText('По панели').click();
        await page.getByRole('region',{name:'Общий браузер'}).getByRole('button',{name:'Закрыть панель'}).click();
      }
    }
    assert.equal((await tool('browser_tabs',{})).tabId,nav.nextTarget.tabId);
    const captures=(await ask(page,{type:'snapshot',conversationId:chat.id})).turns[0].feed.filter(item=>item.kind==='capture');
    assert.equal(captures.length,14);
    const occupied={count:captures.length,bytes:captures.reduce((sum,item)=>sum+item.capture.sizeBytes,0)};
    assert.deepEqual((await ask(page,{type:'memory.report'})).captures,occupied);
    assert.equal(await page.getByText(/Лимит снимков за ход|Осталось снимков в этом ходе/).count(),0);
    assert.equal(await app.evaluate(async({webContents},url)=>webContents.getAllWebContents()
      .find(w=>w.getURL()===url&&!w.isOffscreen()).executeJavaScript('scrollY'),url),0);
    call.reply('Capture checks done');
    await page.getByText('Capture checks done',{exact:true}).waitFor();
    await page.waitForFunction(async id=>(await window.piPa.request({type:'snapshot',conversationId:id})).turns[0].status==='succeeded',chat.id);
    const thumbnail=page.locator('figure[data-browser-capture="'+full.captureId+'"]');
    const collapse=page.getByRole('button',{name:'Свернуть панель «Контекст»'});
    if(await collapse.isVisible())await collapse.click();
    await thumbnail.getByRole('button',{name:'Открыть снимок'}).click();
    const viewer=page.locator('.workspace-context').getByRole('region',{name:'Снимок браузера'});
    const preview=viewer.locator('img');
    await preview.waitFor();
    await preview.evaluate(img=>img.decode());
    assert.equal(await preview.evaluate(img=>img.naturalHeight),full.height);
    assert.equal(await thumbnail.locator('img').count(),1);
    await viewer.getByRole('button',{name:'100%'}).click();
    await viewer.getByRole('button',{name:'Вписать'}).waitFor();
    await viewer.getByRole('button',{name:'Закрыть снимок'}).click();
    await viewer.waitFor({state:'hidden'});
    const log=await ask(page,{type:'logs.read'})
    const rows=log.entries.filter(item=>item.tool==='browser_screenshot')
    assert.ok(rows.some(item=>item.code==='BRW-322'),JSON.stringify(log))
    assert.ok(rows.some(item=>item.code==='BRW-323'))
    assert.equal(new Set(rows.map(item=>item.trace)).size,1)
    assert.match(rows[0].trace,/^[a-f0-9]{12}$/)
    await page.getByRole('button',{name:'Настройки',exact:true}).click()
    await page.getByRole('button',{name:'Журнал',exact:true}).click()
    const table=page.locator('.pp-logs')
    await table.locator('tr').filter({hasText:'BRW-322'}).first().waitFor()
    assert.ok((await table.innerText()).includes('#'+rows[0].trace))
    await page.getByText(/500 МБ/).waitFor()
    await page.getByRole('button',{name:'Копировать',exact:true}).waitFor()
    await page.getByRole('button',{name:'Память чатов',exact:true}).click();
    const summary=page.getByRole('region',{name:'Снимки браузера',exact:true});
    await summary.waitFor();
    assert.equal(await summary.locator('dd').nth(1).textContent(),'14');
    assert.notEqual(await summary.locator('dd').first().textContent(),'0 Б');
    assert.equal(await summary.locator('progress').count(),0);
    await summary.getByRole('button',{name:'Чаты со снимками'}).click();
    await page.locator('[data-memory-chat="'+chat.id+'"] .cm-row').getByRole('checkbox').check();
    await page.getByRole('button',{name:'Рассчитать очистку'}).click();
    await page.getByRole('button',{name:'Удалить вложения'}).click();
    await page.getByText('Очистка завершена',{exact:true}).waitFor();
    await page.waitForFunction(()=>document.querySelector('.cm-capture-stats > div:nth-child(2) dd')?.textContent==='0');
    assert.equal(await summary.locator('dd').first().textContent(),'0 Б');
    assert.deepEqual((await ask(page,{type:'memory.report'})).captures,{count:0,bytes:0});
    const retained=(await ask(page,{type:'snapshot',conversationId:chat.id})).turns[0];
    assert.equal(retained.text,'Capture checks done');
    assert.equal(retained.feed.filter(item=>item.kind==='capture'&&item.removed).length,14);
    assert.deepEqual(errors,[]);
    console.log('Verified 14 shared and background screenshots in one turn, previews, PNG export, '+(images?'image':'text')+' delivery and manual cleanup.');
    return;
  }
  const captureStarted=performance.now();
  const receipt=await tool('browser_screenshot',nav.nextTarget);
  const captureMs=performance.now()-captureStarted;
  assert.equal(receipt.kind,'screenshot',JSON.stringify(receipt));
  assert.equal(receipt.captureId,receipt.screenshotId);assert.ok(receipt.width>0&&receipt.height>0);
  assert.doesNotMatch(JSON.stringify(receipt),/base64|image\/png|data:/i);
  call.reply('Local PNG saved');
  await page.getByText('Local PNG saved',{exact:true}).waitFor();
  const card=page.locator('figure[data-browser-capture="'+receipt.captureId+'"]');
  await card.scrollIntoViewIfNeeded();await card.locator('img[src^="blob:"]').waitFor();
  await card.getByRole('button',{name:'Открыть снимок',exact:true}).click();
  await page.getByRole('region',{name:'Снимок браузера',exact:true}).locator('img[src^="blob:"]').waitFor();
  const history=await ask(page,{type:'snapshot',conversationId:chat.id});
  const capture=history.turns[0].feed.find(item=>item.kind==='capture').capture;
  assert.equal(capture.id,receipt.captureId);
  assert.doesNotMatch(JSON.stringify(history),/iVBORw0|imageBase64/);
  assert.equal(await page.evaluate(data=>window.piPa.readBrowserCapture(data),{
    id:capture.id,turnId:capture.turnId,projectId:capture.projectId,conversationId:randomUUID()}),null);
  await page.reload();
  const savedChat=page.getByRole('button',{name:'Open the local test fixture',exact:true});
  await savedChat.waitFor();
  if(!await card.count())await savedChat.click();
  await card.scrollIntoViewIfNeeded();await card.locator('img[src^="blob:"]').waitFor();
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({firstTabsMs,navigationMs,captureMs,scope:'full native pipeline, fixture model, local page'}));
}
main().finally(async()=>{
  try{await app?.close();}finally{await provider?.close();if(server){server.close();server.closeAllConnections();}
  await rm(await basePromise,{recursive:true,force:true,maxRetries:3});}
}).catch(error=>{console.error(error);process.exitCode=1;});
