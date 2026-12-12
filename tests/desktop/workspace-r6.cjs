// Runs the genuine built Pi Pa desktop renderer, Core and local HTTP model fixture.
// Opt-in screenshots contain only tool-generated fixture text and temporary project names.
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {mkdtemp,mkdir,writeFile,rm}=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {isAbsolute,join,resolve}=require('node:path');
const {_electron}=require('playwright-core');
const {createPiFixture}=require('../../spikes/pi/r04.cjs');
const repo=resolve(__dirname,'../..');
const request=(page,input)=>page.evaluate(input=>window.piPa.request(input),input);
const theme=(page,name)=>page.getByRole('group',{name:'Тема оформления'}).getByRole('button',{name,exact:true}).click();
const left=page=>page.locator('[data-panel=navigation][data-side=left]');
const right=page=>page.locator('[data-panel=context][data-side=right]');
const sessions=page=>left(page).getByRole('tablist',{name:'Сессии по проектам'});
const shortcuts=page=>page.getByRole('group',{name:'Боковые панели'});
async function capture(page,name){
  const dir=process.env.PIPA_R6_SCREENSHOTS;
  if(!dir)return;
  assert.ok(isAbsolute(dir),'PIPA_R6_SCREENSHOTS must be absolute');
  await mkdir(dir,{recursive:true});
  await page.screenshot({path:join(dir,name),animations:'disabled'});
}
async function size(app,width,height){
  await app.evaluate(({BrowserWindow},[w,h])=>{BrowserWindow.getAllWindows()[0].setSize(w,h);},[width,height]);
}
(async()=>{
  const base=await mkdtemp(join(tmpdir(),'pipa-r6-desktop-'));
  const alpha=join(base,'Синтетический проект'),beta=join(base,'Другой проект');
  let app,fixture;
  try {
    await Promise.all([mkdir(join(alpha,'docs'),{recursive:true}),mkdir(beta)]);
    await writeFile(join(alpha,'docs','note.txt'),'Sample file solely for native smoke testing');
    fixture=await createPiFixture(base);
    app=await _electron.launch({executablePath:require('electron'),args:[repo],cwd:repo,
      env:{...fixture.environment,PIPA_PROFILE_DIR:join(base,'profile')},timeout:20000});
    const page=await require('./workflow-window.cjs')(app);page.setDefaultTimeout(16000);
    const errors=[];page.on('pageerror',error=>errors.push(error.message));
    await app.evaluate(({dialog,Menu},folder)=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});
      globalThis.pipaR6Menu=[];
      // Exercise native renderer-to-main context-menu delivery without leaving the OS menu open.
      Menu.prototype.popup=function(){globalThis.pipaR6Menu.push(this.items.map(item=>item.label));};
    },alpha);
    await sessions(page).getByRole('tab',{name:'Чаты',exact:true}).waitFor();
    assert.equal(await right(page).getByRole('tab',{name:/Чат|Воркфлоу/}).count(),0);
    assert.equal(await page.getByRole('button',{name:/^Демо(?:-|\s)|^Пример$/i}).count(),0);
    await theme(page,'Тёмная');
    await page.locator('html[data-mantine-color-scheme=dark]').waitFor();
    await left(page).getByRole('button',{name:'Открыть папку',exact:true}).click();
    const [project]=(await request(page,{type:'snapshot'})).projects;
    const other=await request(page,{type:'project.create',root:beta});
    await left(page).getByRole('button',{name:'Новый чат',exact:true}).click();
    await left(page).getByRole('button',{name:'Чат 1',exact:true}).waitFor();
    await left(page).getByRole('button',{name:'Новый чат',exact:true}).click();
    const chatPanel=left(page).getByRole('tabpanel',{name:'Чаты',exact:true});
    const row1=chatPanel.locator('.pipa-session-row').filter({has:page.getByRole('button',{name:'Чат 1',exact:true})});
    await row1.getByRole('button',{name:'Действия: Чат 1',exact:true}).click();
    await page.getByRole('menuitem',{name:'Закрепить',exact:true}).click();
    await row1.and(page.locator('[data-pinned=true]')).waitFor();
    assert.match(await chatPanel.locator('.pipa-session-row').first().innerText(),/Чат 1/);
    await row1.getByRole('button',{name:'Действия: Чат 1',exact:true}).click();
    await page.getByRole('menuitem',{name:'Удалить из списка…',exact:true}).click();
    await page.getByRole('dialog').getByRole('button',{name:'Убрать в архив',exact:true}).click();
    await row1.waitFor({state:'hidden'});
    assert.equal(await page.getByRole('button',{name:'Назад по разделам',exact:true}).isDisabled(),true,
      'history skips the archived chat and the empty project placeholder');
    await left(page).getByRole('button',{name:'Настройки',exact:true}).click();
    await left(page).getByRole('button',{name:'Архив сессий',exact:true}).click();
    const archived=page.getByRole('dialog').getByRole('button',{name:'Вернуть',exact:true});
    await archived.click();
    await archived.waitFor({state:'hidden'});
    await page.keyboard.press('Escape');
    await left(page).getByRole('button',{name:'Выйти из настроек',exact:true}).click();
    await row1.and(page.locator('[data-pinned=true]')).waitFor();

    const input=page.getByRole('textbox',{name:'Сообщение для Pi',exact:true});
    await input.fill('Synthetic sentence for local spelling');
    assert.equal(await input.getAttribute('spellcheck'),'true');
    await input.click({button:'right'});
    await page.waitForFunction(async()=>document.activeElement?.getAttribute('spellcheck')==='true');
    const untilMenu=Date.now()+4000;
    let captured;
    while(Date.now()<untilMenu){
      captured=await app.evaluate(()=>globalThis.pipaR6Menu.at(-1));
      if(captured?.length)break;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.ok(captured?.includes('Вставить')||captured?.includes('Выделить всё'),'Actual main-process context menu absent');
    await input.fill('Fixture question');
    await page.getByRole('button',{name:'Отправить',exact:true}).click();
    await app.evaluate(({BrowserWindow,dialog,shell})=>{
      BrowserWindow.getAllWindows()[0].focus();
      globalThis.linkActions=[];
      dialog.showMessageBox=async(_parent,options)=>{
        globalThis.linkActions.push(['prompt',options.detail,options.defaultId]);
        return {response:0,checkboxChecked:false};
      };
      shell.openExternal=async url=>{globalThis.linkActions.push(['external',url]);};
    });
    const call=await fixture.waitFor(1);
    call.reply('# Response heading\n\n- **Accepted**\n\n[Reference](https://example.invalid/guide)\n\n'+
      Array.from({length:50},(_,i)=>'Paragraph '+i).join('\n\n'));
    await page.getByRole('heading',{name:'Response heading',exact:true}).waitFor();
    const feed=await page.locator('[data-seq]').evaluateAll(nodes=>nodes.map(node=>Number(node.dataset.seq)));
    assert.ok(feed.length>=2 && feed.every((seq,index)=>index===0||feed[index-1]<seq));

    const history=page.getByRole('list',{name:'История чата',exact:true});
    assert.equal(await history.locator('strong',{hasText:'Accepted'}).count(),1);
    await history.getByRole('link',{name:'Reference',exact:true}).click();
    assert.deepEqual(await app.evaluate(()=>globalThis.linkActions),[['prompt','https://example.invalid/guide',0]]);
    await page.locator('.pipa-transcript-frame > .viewport').evaluate(element=>{element.scrollTop=0;});
    const jump=page.getByRole('button',{name:/К последнему/});
    await jump.click();
    await jump.waitFor({state:'hidden'});
    const restore=history.getByRole('button',{name:'В черновик',exact:true});
    await restore.click();
    assert.equal(await input.inputValue(),'Fixture question');
    await input.fill('Other prepared text');
    await restore.click();
    await page.locator('.pipa-draft-confirm').getByRole('button',{name:'Отмена',exact:true}).click();
    assert.equal(await input.inputValue(),'Other prepared text');
    assert.equal(fixture.count,1,'Restoring a draft sends nothing.');
    await input.fill('');

    const workflowId=randomUUID(),graph={name:'Synthetic review',nodes:[
      {id:'start',kind:'start',label:'Start',position:{x:0,y:0},detail:''},
      {id:'approval',kind:'approval',label:'Approve',position:{x:1,y:0},detail:'Confirm only this fixture'},
      {id:'end',kind:'end',label:'End',position:{x:2,y:0},detail:''}],
      edges:[
        {id:'start-approval',source:'start',target:'approval',branch:'next'},
        {id:'approve-end',source:'approval',target:'end',branch:'approve'},
        {id:'reject-end',source:'approval',target:'end',branch:'reject'},
      ]};
    await request(page,{type:'workflow.save',id:workflowId,expectedVersion:0,graph});
    const {revisions:[revision]}=await request(page,{type:'workflow.publish',id:workflowId,expectedVersion:1});
    const run=projectId=>request(page,{type:'workflow.run.start',projectId,revisionId:revision.id,requestId:randomUUID(),input:''});
    const one=await run(project.id),two=await run(project.id);await run(other.id);
    await sessions(page).getByRole('tab',{name:'Чаты',exact:true}).press('ArrowRight');
    const list=left(page).getByRole('list',{name:'Воркфлоу: Синтетический проект',exact:true});
    const active=list.locator('.pipa-session-row').filter({hasText:'#'+one.id.slice(0,8)});
    await active.waitFor();
    assert.equal(await list.locator('.pipa-session-row').count(),2);
    assert.ok(await list.getByText('#'+two.id.slice(0,8),{exact:true}).isVisible());
    assert.equal(await active.getAttribute('data-tone'),'waiting');
    await active.getByRole('button',{name:'Действия: Synthetic review',exact:true}).click();
    assert.equal(await page.getByRole('menuitem',{name:'Удалить из списка…',exact:true}).isEnabled(),false);
    await page.keyboard.press('Escape');
    assert.equal(await right(page).getByRole('tab',{name:/Чат|Воркфлоу/}).count(),0);
    await capture(page,'01-sessions-dark.png');
    await theme(page,'Светлая');
    await page.locator('html[data-mantine-color-scheme=light]').waitFor();
    await capture(page,'02-sessions-light.png');

    const separator=left(page).getByRole('separator');
    const prior=Number(await separator.getAttribute('aria-valuenow'));
    await separator.press('ArrowRight');
    const width=Number(await separator.getAttribute('aria-valuenow'));
    assert.equal(width,prior+16);
    await page.reload();
    await sessions(page).getByRole('tab',{name:'Воркфлоу',exact:true}).and(page.locator('[aria-selected=true]')).waitFor();
    assert.equal(Number(await separator.getAttribute('aria-valuenow')),width);
    await size(app,535,690);
    await page.locator('.workspace[data-compact=true]').waitFor();
    const drawer=shortcuts(page).getByRole('button',{name:'Навигация',exact:true});
    await drawer.click();
    await left(page).getByRole('tab',{name:'Воркфлоу',exact:true}).waitFor();
    await capture(page,'03-narrow-navigation.png');
    assert.deepEqual(errors,[]);
    console.log('Electron workspace: tabs, native edit menu, Markdown feed, per-project runs and both themes/drawer checked.');
  } finally {try{await app?.close();}finally{await fixture?.close();await rm(base,{recursive:true,force:true,maxRetries:3});}}
})().catch(error=>{console.error(error);process.exitCode=1});
