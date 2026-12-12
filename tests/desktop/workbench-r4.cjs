// Run after the full Electron build. Test profile, projects and provider are temporary and local.
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {mkdtemp,mkdir,writeFile,rm}=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const {_electron}=require('playwright-core');
const {createPiFixture}=require('../../spikes/pi/r04.cjs');
const repo=resolve(__dirname,'../..');
const request=(page,command)=>page.evaluate(input=>window.piPa.request(input),command);
const transcript=(page)=>page.getByRole('list',{name:'История чата',exact:true});
const tabs=(page)=>page.getByRole('tablist',{name:'Сеансы проекта',exact:true});

(async()=>{
  const base=await mkdtemp(join(tmpdir(),'pi-pa-workbench-r4-'));
  const root=join(base,'Work room'),blank=join(base,'Other room'),profile=join(base,'profile');
  let app,fixture;
  try {
    await Promise.all([mkdir(join(root,'docs'),{recursive:true}),mkdir(blank)]);
    await writeFile(join(root,'docs','note.txt'),'Synthetic project note');
    fixture=await createPiFixture(base);
    app=await _electron.launch({executablePath:require('electron'),args:[repo],cwd:repo,env:{...fixture.environment,PIPA_PROFILE_DIR:profile},timeout:20000});
    const page=await app.firstWindow();page.setDefaultTimeout(16000);
    await app.evaluate(({dialog,shell},path)=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]});
      globalThis.pipaR4Links=[];
      dialog.showMessageBox=async(_parent,options)=>{
        globalThis.pipaR4Links.push(['prompt',options.detail,options.defaultId]);
        return {response:0,checkboxChecked:false};
      };
      shell.openExternal=async(url)=>{globalThis.pipaR4Links.push(['external',url]);};
    },root);
    await page.getByRole('button',{name:'Открыть папку',exact:true}).click();
    const operator=page.getByRole('complementary',{name:'Проекты и чаты',exact:true});
    const fold=operator.getByRole('button',{name:'Work room',exact:true});
    await fold.and(page.locator('[aria-expanded=true]')).waitFor();
    assert.equal(await fold.getAttribute('aria-expanded'),'true');
    const {projects}=await request(page,{type:'snapshot'});const [project]=projects;
    const foreign=await request(page,{type:'project.create',root:blank});
    await page.getByRole('button',{name:'Новый чат',exact:true}).click();
    await transcript(page).waitFor({state:'hidden'});
    const input=page.getByRole('textbox',{name:'Сообщение для Pi',exact:true});
    await input.fill('First request');
    await page.getByRole('button',{name:'Отправить',exact:true}).click();
    const call=await fixture.waitFor(1);
    call.reply('# Plan\n\n- **Done**\n\n[Reference](https://example.invalid/guide)\n\n'+Array.from({length:50},(_,i)=>'Paragraph '+i).join('\n\n'));
    const message=transcript(page).locator('.turn[data-status=succeeded]').filter({hasText:'First request'});
    await message.getByRole('heading',{name:'Plan',exact:true}).waitFor({state:'attached'});
    assert.equal(await message.locator('strong',{hasText:'Done'}).count(),1);
    await message.getByRole('link',{name:'Reference',exact:true}).click();
    assert.deepEqual(await app.evaluate(()=>globalThis.pipaR4Links),[['prompt','https://example.invalid/guide',0]]);
    await page.locator('.pipa-transcript-frame > .viewport').evaluate(element=>{element.scrollTop=0;});
    await page.getByRole('button',{name:/К последнему/}).waitFor();
    await page.getByRole('button',{name:/К последнему/}).click();
    await page.getByRole('button',{name:/К последнему/}).waitFor({state:'hidden'});
    await message.getByRole('button',{name:'В черновик',exact:true}).click();
    assert.equal(await input.inputValue(),'First request');
    assert.equal(fixture.count,1,'Restoring a draft sends nothing and preserves history.');
    await input.fill('Other prepared text');
    await message.getByRole('button',{name:'В черновик',exact:true}).click();
    const replace=page.locator('.pipa-draft-confirm');
    await replace.getByRole('button',{name:'Отмена',exact:true}).click();
    assert.equal(await input.inputValue(),'Other prepared text');

    await page.getByRole('button',{name:'Дерево',exact:true}).click();
    await page.getByRole('button',{name:'docs',exact:true}).click();
    await page.getByRole('button',{name:'note.txt',exact:true}).click();
    await page.getByText('Synthetic project note',{exact:true}).waitFor();

    const id=randomUUID(),graph={
      name:'Approval for current project',
      nodes:['start','approval','end'].map((kind,x)=>({id:kind,kind,label:kind,position:{x,y:0},detail:x===1?'Confirm a synthetic task?':''})),
      edges:[
        {id:'start-approval',source:'start',target:'approval',branch:'next'},
        {id:'approve-end',source:'approval',target:'end',branch:'approve'},
        {id:'reject-end',source:'approval',target:'end',branch:'reject'},
      ],
    };
    await request(page,{type:'workflow.save',id,expectedVersion:0,graph});
    const {revisions:[revision]}=await request(page,{type:'workflow.publish',id,expectedVersion:1});
    const start=projectId=>request(page,{type:'workflow.run.start',projectId,revisionId:revision.id,requestId:randomUUID(),input:''});
    const one=await start(project.id);
    const two=await start(project.id);
    await start(foreign.id);
    await tabs(page).getByRole('tab',{name:'Чат',exact:true}).press('ArrowRight');
    const workflow=page.getByRole('tabpanel',{name:'Воркфлоу',exact:true});
    await workflow.getByRole('button',{name:'Обновить',exact:true}).click();
    await workflow.getByText('#'+one.id.slice(0,8),{exact:false}).waitFor();
    await workflow.getByText('#'+two.id.slice(0,8),{exact:false}).waitFor();
    assert.equal(await workflow.locator('.pipa-attention-row').count(),2);
    assert.equal(await workflow.getByText('Ждёт пользователя',{exact:true}).count(),2);
    await workflow.locator('.pipa-attention-row').filter({hasText:one.id.slice(0,8)}).click();
    await page.getByRole('region',{name:'Ход выполнения',exact:true}).waitFor();
    const resize=page.locator('[data-panel=context] .dock-resize');
    await resize.press('Home');
    assert.equal(await resize.getAttribute('aria-valuenow'),'172');
    await resize.press('Enter');
    const width=await resize.getAttribute('aria-valuenow');
    assert.ok(Number(width)>172);
    await page.reload();
    assert.equal(await page.locator('[data-panel=context] .dock-resize').getAttribute('aria-valuenow'),width);
    console.log('Electron Workbench R4: scoped runs, Markdown, link cancellation, draft safety, file tree, keyboard and persistent dock OK');
  } finally {try {await app?.close();} finally {await fixture?.close();await rm(base,{recursive:true,force:true,maxRetries:3});}}
})().catch(error=>{console.error(error);process.exitCode=1;});
