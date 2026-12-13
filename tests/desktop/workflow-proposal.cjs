const assert = require('node:assert/strict')
const {mkdtemp, mkdir, rm} = require('node:fs/promises')
const {join,resolve} = require('node:path')
const {tmpdir} = require('node:os')
const {_electron} = require('playwright-core')
const {createPiFixture} = require('../../spikes/pi/r04.cjs')
const root=resolve(__dirname,'../..')
const packaged=process.argv[2]==='--app'?resolve(process.argv[3]):undefined

async function test(){
  const dir=await mkdtemp(join(tmpdir(),'pi-pa-proposal-'))
  const project=join(dir,'Article')
  const fixture=await createPiFixture(dir,{toolDefinitions:true,compaction:{enabled:false}})
  let app,page
  try{
    await mkdir(project)
    app=await _electron.launch({executablePath:packaged??require('electron'),cwd:root,args:packaged?[]:[root],
      env:{...fixture.environment,PIPA_PROFILE_DIR:join(dir,'profile')}})
    page=await require('./russian-window.cjs')(app)
    page.setDefaultTimeout(12000)
    const errors=[]
    page.on('pageerror',e=>errors.push(e.message))
    await app.evaluate(({dialog},folder)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]})},project)
    const button=name=>page.getByRole('button',{name,exact:true})
    const request=data=>page.evaluate(data=>window.piPa.request(data),data)
    await button('Выбрать папку').click()
    await page.getByRole('textbox',{name:'Сообщение для Pi',exact:true}).fill('Создай воркфлоу для статьи с тремя критиками и пятью попытками')
    await button('Отправить').click()
    const first=await fixture.waitFor(1)
    assert.deepEqual(first.tools.map(t=>t.name).filter(n=>n.startsWith('workflow_')).sort(),['workflow_catalog','workflow_propose'])
    assert.match(JSON.stringify(first.context),/workflow_catalog.*workflow_propose/)
    first.toolCall('catalog','workflow_catalog',{})
    const second=await fixture.waitFor(2)
    assert.match(JSON.stringify(second.context.at(-1)),/agents/)
    const steps=['Исследователь','Автор','Редактор','Факты','Структура','Стиль'].map((name,i)=>({
      name,task:'Задание '+name,instructions:'Ты '+name,...(i>=3?{reviewOf:2,maxAttempts:5}:{})}))
    second.toolCall('plan','workflow_propose',{name:'Статья',inputHint:'Тема статьи',steps})
    const third=await fixture.waitFor(3)
    assert.match(JSON.stringify(third.context.at(-1)),/validated/)
    third.reply('Проверьте схему.')
    const card=page.locator('.pp-proposal')
    await card.waitFor()
    await page.locator('.pp-proposal-preview .react-flow__node').first().waitFor()
    assert.equal((await request({type:'agent.list'})).agents.length,0)
    assert.equal((await request({type:'workflow.list'})).workflows.length,0)
    for(const theme of ['dark','light']){
      await require('./shell-actions.cjs').theme(page,theme)
      await page.setViewportSize({width:760,height:730})
      await card.locator('.pp-proposal-title').click()
      await page.locator('.pp-proposal-preview').waitFor()
      assert.equal(await page.locator('.pp-proposal-preview').evaluate(el=>el.scrollWidth>el.clientWidth+1),false)
      await button('Закрыть схему').click()
      await page.setViewportSize({width:1300,height:840})
    }
    await card.getByText('Редактировать').click()
    await page.getByLabel('Название схемы',{exact:true}).fill('Статья о космосе')
    await button('Применить изменения').click()
    await card.getByText('Статья о космосе').waitFor()
    await page.getByRole('textbox',{name:'Сообщение для Pi',exact:true}).fill('Замени второго критика специалистом по доступности')
    await button('Отправить').click()
    const modify=await fixture.waitFor(4)
    modify.toolCall('look_up','workflow_catalog',{})
    const lookup=await fixture.waitFor(5)
    const {editable}=JSON.parse(lookup.context.at(-1).text)
    assert.equal(editable.name,'Статья о космосе')
    editable.steps[4].name='Доступность'
    editable.steps[4].instructions='Проверь доступность статьи'
    editable.steps[4].task='Найди непонятные фразы'
    lookup.toolCall('update','workflow_propose',editable)
    const corrected=await fixture.waitFor(6)
    assert.match(corrected.context.at(-1).text,/validated/)
    corrected.reply('Заменил критика.')
    await card.getByText(/Доступность/).waitFor()
    assert.equal(await card.count(),1)
    await card.getByText('Сохранить').click()
    await page.getByRole('dialog').getByText('Отмена').click()
    assert.equal((await request({type:'agent.list'})).agents.length,0)
    await page.reload()
    await card.getByText('Статья о космосе').waitFor()
    if(process.argv.includes('--draft')){
      await card.getByText('Сохранить').click()
      await button('Сохранить черновик').click()
      await card.getByText('Черновик сохранён').waitFor()
      assert.equal((await request({type:'workflow.list'})).workflows[0].revisions.length,0)
      assert.equal((await request({type:'workflow.run.list'})).runs.length,0)
    }
    await card.getByText('Запустить').click()
    await page.getByPlaceholder('Тема статьи').fill('Луна')
    await button('Опубликовать и запустить').click()
    for(let i=0;i<6;i++){
      const call=await fixture.waitFor(7+i)
      assert.ok(!call.tools.some(t=>t.name.startsWith('workflow_')))
      const prompt=JSON.stringify(call.context.at(-1))
      assert.match(prompt,/Луна/)
      if(i>=3)assert.match(prompt,/Готовая статья/)
      call.reply(i<3?['Исследование','Черновик','Готовая статья'][i]:JSON.stringify({verdict:'PASS',summary:'Хорошо',findings:[],artifacts:[]}))
    }
    await page.waitForFunction(async()=> (await window.piPa.request({type:'workflow.run.list'})).runs[0]?.status==='succeeded')
    await page.locator('.workflow-run-detail .pp-proposal').getByText('Готовая статья').waitFor()
    assert.equal((await request({type:'agent.list'})).agents.length,6)
    assert.equal((await request({type:'workflow.list'})).workflows.length,1)
    assert.deepEqual(errors,[])
    console.log('Work chat → SDK tools → preview, edit, cancel, reload, publish, three PASS: OK')
  }catch(e){
    if(page)console.error((await page.locator('body').innerText()).slice(-900))
    throw e
  }finally{
    await app?.close()
    await fixture.close()
    await rm(dir,{recursive:true,force:true,maxRetries:5})
  }
}
test().catch(error=>{console.error(error);process.exitCode=1})
