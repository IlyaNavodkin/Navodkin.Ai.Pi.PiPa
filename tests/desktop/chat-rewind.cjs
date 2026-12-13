// Requires built Electron and, on Windows, npm run build:rewind. Uses a loopback model fixture, not a real provider.
const assert=require('node:assert/strict');
const {mkdtemp,mkdir,readFile,rm,writeFile}=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {isAbsolute,join,resolve}=require('node:path');
const {_electron}=require('playwright-core');
const {createPiFixture}=require('../../spikes/pi/r04.cjs');
const repo=resolve(__dirname,'../..');
const output=process.env.PIPA_R5_SCREENSHOTS;
const request=(page,input)=>page.evaluate(input=>window.piPa.request(input),input);
const dialog=page=>page.getByRole('dialog',{name:'Вернуться к реплике',exact:true});
const fileRadio=page=>dialog(page).getByRole('radio',{name:/С откатом изменений/u});
const justChat=page=>dialog(page).getByRole('radio',{name:/Без отката изменений/u});
const row=(page,text)=>page.locator('.turn[data-status=succeeded]').filter({has:page.getByText(text,{exact:true})});
const rewind=(page,text)=>row(page,text).getByRole('button',{name:'Вернуться сюда',exact:true}).click();
const cancel=page=>dialog(page).getByRole('button',{name:'Отмена',exact:true}).click();
const confirm=page=>dialog(page).getByRole('button',{name:'Подтвердить возврат',exact:true}).click();

async function visuallyCheck(app,page,width,filename) {
  await app.evaluate(({BrowserWindow},width)=>BrowserWindow.getAllWindows()[0].setSize(width,760),width);
  await page.waitForFunction(width=>window.innerWidth<=width+2,width);
  const box=await dialog(page).boundingBox(),windowWidth=await page.evaluate(()=>window.innerWidth);
  assert.ok(box&&box.x>=-1&&box.x+box.width<=windowWidth+1,'dialog overflows horizontally');
  const content=dialog(page).locator('.pipa-rewind-dialog');
  assert.equal(await content.evaluate(node=>node.scrollWidth<=node.clientWidth),true);
  assert.equal(await dialog(page).getByRole('button',{name:'Подтвердить возврат',exact:true}).isVisible(),true);
  if(output)await page.screenshot({path:join(output,filename),animations:'disabled'});
}

(async()=>{
  if(output){assert.ok(isAbsolute(output),'Screenshot folder must be an absolute path.');await mkdir(output,{recursive:true});}
  const base=await mkdtemp(join(tmpdir(),'pi-pa-desktop-rewind-')),profile=join(base,'profile'),project=join(base,'Synthetic project');
  let fixture,app;
  try {
    await mkdir(project);const path=join(project,'note.txt');await writeFile(path,'original text\n');
    fixture=await createPiFixture(base,{toolDefinitions:true});
    app=await _electron.launch({executablePath:require('electron'),args:[repo],cwd:repo,env:{...fixture.environment,PIPA_PROFILE_DIR:profile},timeout:20000});
    const page=await require('./russian-window.cjs')(app);page.setDefaultTimeout(18000);
    await app.evaluate(({dialog},folder)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});},project);
    await page.getByRole('button',{name:'Открыть папку',exact:true}).click();
    await page.getByRole('button',{name:'Synthetic project',exact:true}).and(page.locator('[aria-current=true]')).waitFor();
    const [opened]=(await request(page,{type:'snapshot'})).projects;
    await request(page,{type:'agent.save',id:'native-rewind-fixture',expectedVersion:0,settings:{name:'Example agent',description:'',avatar:'grid',
      avatarTone:'dusk',model:'default',thinking:'default',instructions:'Act on the synthetic note only.',piTools:['read','write'],mcpTools:[]}});
    const {revisions:[revision]}=await request(page,{type:'agent.publish',id:'native-rewind-fixture',expectedVersion:1});
    const chat=await request(page,{type:'conversation.create',projectId:opened.id,agentRevisionId:revision.id});
    await page.reload();
    await page.getByRole('complementary',{name:'Проекты и чаты',exact:true}).getByRole('button',{name:chat.title,exact:true}).click();
    const submit=async body=>{
      await page.getByRole('textbox',{name:'Сообщение для Pi',exact:true}).fill(body);
      await page.getByRole('button',{name:'Отправить',exact:true}).click();
    };
    await submit('Kept message');
    (await fixture.waitFor(1)).reply('Kept answer');
    await row(page,'Kept message').waitFor();
    const mutation='Write the synthetic note';
    await submit(mutation);
    const change=await fixture.waitFor(2);
    change.toolCall('rewind_fixture_1','write',{path:'note.txt',content:'Pi edits once\n'});
    (await fixture.waitFor(3)).reply('Edited once');
    await row(page,mutation).waitFor();
    await row(page,mutation).locator('[data-feed=tool-result] summary code',{hasText:'write'}).waitFor();
    assert.equal(await readFile(path,'utf8'),'Pi edits once\n');
    await rewind(page,mutation);
    await dialog(page).getByText('note.txt',{exact:true}).waitFor();
    assert.equal(await fileRadio(page).isEnabled(),true,'This native acceptance requires a usable local file guard.');
    assert.equal(await dialog(page).getByRole('button',{name:'Подтвердить возврат',exact:true}).isDisabled(),true);
    await visuallyCheck(app,page,1260,'rewind-wide.png');
    await visuallyCheck(app,page,500,'rewind-narrow.png');
    await cancel(page);
    await writeFile(path,'manual edit\n');
    await rewind(page,mutation);
    await dialog(page).getByText(/Файл изменился после действий Pi/u).waitFor();
    assert.equal(await fileRadio(page).isDisabled(),true);
    await visuallyCheck(app,page,500,'rewind-conflict.png');
    await justChat(page).check();await confirm(page);
    await dialog(page).waitFor({state:'hidden'});
    assert.equal(await readFile(path,'utf8'),'manual edit\n');
    assert.deepEqual((await request(page,{type:'snapshot',conversationId:chat.id})).turns.map(turn=>turn.message),['Kept message']);
    assert.equal(await page.getByRole('button',{name:/В черновик|Редактировать текст реплики/}).count(),0);
    assert.equal(await page.getByRole('textbox',{name:'Сообщение для Pi',exact:true}).inputValue(),'');
    assert.equal(fixture.count,3,'No implicit resubmission after rewind.');
    await submit('New tracked edit');
    const next=await fixture.waitFor(4);
    assert.deepEqual(next.users,['Kept message','New tracked edit']);
    next.toolCall('rewind_fixture_2','write',{path:'note.txt',content:'Pi edits twice\n'});
    (await fixture.waitFor(5)).reply('Edited twice');
    await row(page,'New tracked edit').waitFor();
    await rewind(page,'New tracked edit');
    await fileRadio(page).check();await confirm(page);
    await dialog(page).waitFor({state:'hidden'});
    assert.equal(await readFile(path,'utf8'),'manual edit\n');
    assert.equal(fixture.count,5,'No replay or external action during either rewind.');
    console.log('Electron: ready and conflicting rewind at 1260/500px, both modes, subsequent live SDK context and file contents OK.');
  }finally{try{await app?.close();}finally{await fixture?.close();await rm(base,{recursive:true,force:true,maxRetries:3});}}
})().catch(error=>{console.error(error);process.exitCode=1;});
