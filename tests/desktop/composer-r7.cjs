// Genuine Electron + Core + localhost model fixture. Never open an existing profile.
const assert=require('node:assert/strict');
const {mkdtemp,mkdir,rm}=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {join,resolve,isAbsolute}=require('node:path');
const {_electron}=require('playwright-core');
const {createPiFixture}=require('../../spikes/pi/r04.cjs');
const repo=resolve(__dirname,'../..');
const request=(page,input)=>page.evaluate(input=>window.piPa.request(input),input);
async function snapshot(page,name){
  const root=process.env.PIPA_R7_SCREENSHOTS;
  if(!root)return;
  assert.ok(isAbsolute(root));
  await mkdir(root,{recursive:true});
  await page.screenshot({path:join(root,name),animations:'disabled'});
}
(async()=>{
  const base=await mkdtemp(join(tmpdir(),'pipa-r7-composer-')),project=join(base,'Composer Fixture');
  let app,fixture;
  try{
    await mkdir(project);fixture=await createPiFixture(base,{compaction:{enabled:false}});
    app=await _electron.launch({executablePath:require('electron'),args:[repo],cwd:repo,env:{...fixture.environment,PIPA_PROFILE_DIR:join(base,'profile')}});
    const page=await require('./workflow-window.cjs')(app);page.setDefaultTimeout(12_000);const crashes=[];
    page.on('pageerror',error=>crashes.push(error.message));
    await app.evaluate(({dialog},folder)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});},project);
    await page.getByRole('button',{name:'Открыть папку',exact:true}).click();
    await page.getByRole('button',{name:'Новый чат',exact:true}).click();
    await page.getByRole('heading',{name:'Чат 1',exact:true}).waitFor();
    const source=(await request(page,{type:'snapshot',view:'shell'})).conversations[0];
    const composer=page.locator('.pipa-composer-box');
    const input=composer.getByRole('textbox',{name:'Сообщение для Pi',exact:true});
    await composer.getByRole('button',{name:'Модель и рассуждение',exact:true}).click();
    const search=page.getByRole('textbox',{name:'Поиск моделей',exact:true});
    await search.waitFor();
    const models=(await request(page,{type:'pi.models.list'})).models;assert.ok(models.length>0);
    await search.fill(models[0].name);
    await page.locator('.pipa-model-catalog [data-model-id]').first().waitFor();
    await snapshot(page,'01-model-upward.png');
    await search.press('Escape');
    await composer.locator('.pipa-mode-chooser > summary').click();
    await composer.getByRole('button',{name:'Ask',exact:true}).click();
    await composer.locator('.pipa-mode-chooser summary .pp-mode-dot[data-mode=ask]').waitFor();
    assert.equal((await request(page,{type:'snapshot',view:'shell'})).conversations[0].id,source.id);
    await input.fill('Fixture input');
    await composer.getByRole('button',{name:'Отправить',exact:true}).click();
    const call=await fixture.waitFor(1);
    await composer.getByText('Ожидает модель…',{exact:true}).waitFor();
    await composer.locator('.pipa-compose-stop').waitFor();
    await composer.getByRole('timer').waitFor();
    await snapshot(page,'02-streaming.png');
    for(const scheme of ['dark','light']){
      await require('./shell-actions.cjs').theme(page,scheme);
      const strip=composer.locator('.pp-activity-strip');
      assert.ok(await strip.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(535,690));
      await page.locator('.workspace[data-compact=true]').waitFor();
      assert.ok(await strip.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      await composer.getByRole('timer').waitFor();
      await snapshot(page,'02-streaming-'+scheme+'-narrow.png');
      await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(1920,1080));
      await page.locator('.workspace:not([data-compact=true])').waitFor();
    }
    call.reply('Stable output\n\n```bash\nprintf test-fixture\n```');
    const copy=page.getByRole('button',{name:'Копировать',exact:true});
    await copy.waitFor();
    // Exercise the real copy IPC without overwriting the user's system clipboard.
    await app.evaluate(({BrowserWindow,clipboard})=>{
      BrowserWindow.getAllWindows()[0].focus();
      clipboard.writeText=value=>{globalThis.copiedSnippet=value};
    });
    await page.waitForFunction(()=>document.hasFocus());
    await copy.click();
    await page.getByText('Скопировано',{exact:true}).waitFor();
    assert.equal((await app.evaluate(()=>globalThis.copiedSnippet)).trim(),'printf test-fixture');
    await page.locator('.pipa-usage-menu > summary').click();
    await page.getByText('Контекст модели',{exact:true}).waitFor();
    await snapshot(page,'03-context.png');
    await page.getByRole('navigation',{name:'Разделы приложения'}).getByRole('button',{name:'Настройки',exact:true}).click();
    await page.getByRole('navigation',{name:'Настройки',exact:true}).getByRole('button',{name:'Основные',exact:true}).waitFor();
    assert.equal(await page.getByRole('tab',{name:'Чаты',exact:true}).count(),0);
    await page.getByRole('button',{name:'Выйти из настроек',exact:true}).click();
    await page.getByRole('tab',{name:'Чаты',exact:true}).waitFor();
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(535,690));
    await page.locator('.workspace[data-compact=true]').waitFor();
    await snapshot(page,'04-compact.png');
    assert.deepEqual(crashes,[]);
  }finally{try{await app?.close();}finally{await fixture?.close();await rm(base,{recursive:true,force:true,maxRetries:3});}}
})().catch(error=>{console.error(error);process.exitCode=1});
