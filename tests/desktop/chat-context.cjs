const assert = require('node:assert/strict');
const {mkdtemp,mkdir,writeFile,rm} = require('node:fs/promises');
const {join,resolve} = require('node:path');
const {tmpdir} = require('node:os');
const {_electron} = require('playwright-core');
const {createPiFixture} = require('../../spikes/pi/r04.cjs');

async function exercise(images) {
  const root=await mkdtemp(join(tmpdir(),'pipa-chat-context-'));
  const repo=resolve(__dirname,'../..'),project=join(root,'sample');
  let app,page,fixture;
  const errors=[];
  const input=()=>page.getByRole('textbox',{name:'Сообщение для Pi',exact:true});
  const button=name=>page.getByRole('button',{name,exact:true});
  const snapshot=()=>page.evaluate(()=>window.piPa.request({type:'snapshot'}));
  async function launch(){
    app=await _electron.launch({executablePath:require('electron'),args:[repo],cwd:repo,
      env:{...fixture.environment,PIPA_PROFILE_DIR:join(root,'profile')},timeout:20000});
    page=await require('./russian-window.cjs')(app);
    page.setDefaultTimeout(12000);
    page.on('pageerror',error=>errors.push(error.message));
  }
  // Dispatch a real PNG File without changing the user's Windows clipboard.
  async function paste(){
    const url=await input().evaluate(async field=>{
      const canvas=document.createElement('canvas');
      canvas.width=96;canvas.height=64;
      const ctx=canvas.getContext('2d');
      ctx.fillStyle='#78bded';ctx.fillRect(0,0,96,64);
      ctx.fillStyle='#111';ctx.fillRect(10,20,50,12);
      const blob=await new Promise(resolve=>canvas.toBlob(resolve));
      const data=new DataTransfer();
      data.items.add(new File([blob],'test.png',{type:'image/png'}));
      field.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
      return canvas.toDataURL();
    });
    await page.locator('.pp-chat-image img').waitFor();
    return url;
  }
  try{
    await mkdir(join(project,'docs'),{recursive:true});
    const path=join(project,'docs','план проекта.txt');
    await writeFile(path,'исходный текст');
    await writeFile(join(project,'large.txt'),'x'.repeat(12001));
    fixture=await createPiFixture(root,{images,toolDefinitions:true});
    await launch();
    await app.evaluate(({dialog},folder)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]})},project);
    await button('Открыть папку').click();
    await input().fill('user@host.test');
    assert.equal(await page.locator('.pp-mentions').count(),0);
    await input().fill('Вопрос @large');
    await page.getByRole('option',{name:'large.txt'}).waitFor();
    await input().press('Enter');
    await page.locator('.pp-mentions').getByText(/Вложение поддерживает/).waitFor();
    await input().press('Escape');
    assert.equal((await snapshot()).conversations.length,0);
    await input().fill('@docs');
    await page.getByRole('option',{name:'docs/'}).waitFor();
    await input().press('Enter');
    await page.locator('.composer .pp-chip-label').filter({hasText:'docs'}).waitFor();
    await input().fill('Вопрос @план');
    await page.getByRole('option',{name:'docs/план проекта.txt'}).waitFor();
    await input().press('Enter');
    await page.locator('.composer .chat-annotation .pp-chip-label').filter({hasText:'план проекта.txt'}).waitFor();
    assert.equal((await input().inputValue()).trim(),'Вопрос');
    await writeFile(path,'новая версия');
    await paste();
    await button('Убрать изображение').click();
    await page.locator('.pp-chat-image').waitFor({state:'hidden'});
    const expected=await paste();
    if(images){
      await button('Модель и рассуждение').click();
      await page.getByRole('form',{name:'Настройки модели чата'}).waitFor();
      await page.keyboard.press('Escape');
    }
    await page.locator('.pipa-mode-chooser summary').click();
    await button('Ask').click();
    await page.getByRole('heading',{name:'Чат 1',exact:true}).waitFor();
    await page.locator('.pp-chat-image img').waitFor();
    await input().fill('Сравни с планом');
    await input().press('Enter');
    if(images){
      const call=await fixture.waitFor(1);
      assert.deepEqual(call.imageUrls,[expected]);
      assert.match(call.users[0],/исходный текст/);
      assert.match(call.users[0],/@docs\//);
      assert.doesNotMatch(call.users[0],/новая версия|base64/);
      assert.ok(!call.tools.some(t=>t.name.startsWith('browser_')||['edit','write','powershell'].includes(t.name)));
      call.reply('Сверено');
      await page.locator('.turn[data-status=succeeded]').getByText('Сверено').waitFor();
      const {turns}=await snapshot();
      assert.deepEqual(turns[0].image,{width:96,height:64});
      assert.equal(turns[0].mode,'ask');
      assert.ok(!JSON.stringify(turns).includes('iVBOR'));
      await page.locator('.pipa-usage-menu > summary').click();
      await page.locator('.pipa-usage-menu').getByText('Токены · ввод 4 · вывод 2',{exact:true}).waitFor();
      await app.close();
      await launch();
      await page.locator('.message-user .pp-chip-label').filter({hasText:'docs'}).waitFor();
      await page.locator('.pp-saved-image summary').click();
      await page.locator('.pp-saved-image img').waitFor();
      assert.equal(await page.locator('.pp-saved-image img').evaluate(img=>img.naturalWidth),96);
      assert.equal(fixture.count,1);
      await button('Новый чат').click();
      await page.getByRole('heading',{name:'Чат 2',exact:true}).waitFor();
      await input().fill('Отдельный запрос');
      await input().press('Enter');
      const active=await fixture.waitFor(2);
      assert.deepEqual(active.imageUrls,[]);
      active.delta('Начало ответа');
      await page.locator('.message-agent').getByText('Начало ответа').waitFor();
      await button('Остановить').click();
      await page.locator('.turn[data-status=cancelled]').waitFor();
      assert.equal(fixture.count,2);
    }else{
      await page.locator('.turn[data-status=failed]').getByText(/Запрос не отправлен/).waitFor();
      assert.equal(fixture.count,0);
    }
    assert.deepEqual(errors,[]);
    console.log(images?'Ask reached the local vision provider with the exact PNG and immutable @file. History restored.':
      'Text-only model rejected the image before provider dispatch.');
  }finally{
    try{await app?.close()}finally{await fixture?.close();await rm(root,{recursive:true,force:true,maxRetries:3})}
  }
}
exercise(true).then(()=>exercise(false)).catch(error=>{console.error(error);process.exitCode=1});
