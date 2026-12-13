const assert=require('node:assert/strict')
const {mkdtemp,rm}=require('node:fs/promises')
const {tmpdir}=require('node:os')
const {join,resolve,dirname}=require('node:path')
const {_electron}=require('playwright-core')
const {createPiFixture}=require('../../spikes/pi/r04.cjs')
const packaged=process.argv[2]==='--app'?resolve(process.argv[3]):undefined
const root=resolve(__dirname,'../..')

async function main(){
  const dir=await mkdtemp(join(tmpdir(),'pi-pa-examples-'))
  const fixture=await createPiFixture(dir,{toolDefinitions:true})
  let app,page
  const request=command=>page.evaluate(input=>window.piPa.request(input),command)
  const button=name=>page.getByRole('button',{name,exact:true})
  async function launch(){
    app=await _electron.launch({executablePath:packaged??require('electron'),args:packaged?[]:[root],
      cwd:packaged?dirname(packaged):root,env:{...fixture.environment,PIPA_PROFILE_DIR:join(dir,'profile')}})
    page=await require('./russian-window.cjs')(app)
    page.setDefaultTimeout(10000)
    await page.setViewportSize({width:1280,height:840})
    await button('Настройки').click()
    await button('Примеры').click()
    await page.getByRole('heading',{name:'Примеры'}).waitFor()
    assert.equal(await page.locator('.workspace-context:visible').count(),0)
  }
  try{
    await launch()
    await page.getByRole('checkbox',{name:'Заметка о релизе'}).check()
    await page.getByRole('checkbox',{name:'Два взгляда на идею'}).check()
    if(process.env.PIPA_EXAMPLE_SHOTS){
      for (const [theme,width,height] of [['light',1280,840],['dark',920,740]]){
        await require('./shell-actions.cjs').theme(page,theme)
        await page.setViewportSize({width,height})
        await page.screenshot({path:join(root,'.npm-cache','examples-'+theme+'.png'),animations:'disabled'})
        assert.ok(await page.locator('.pp-canvas').evaluate(el=>el.scrollWidth<=el.clientWidth+1))
      }
    }
    await button('Создать выбранные · 2').click()
    await button('Открыть схему').nth(1).waitFor()
    const first=await request({type:'workflow.example.list'})
    assert.equal(first.examples.length,2)
    assert.equal((await request({type:'workflow.list'})).workflows.length,2)
    await page.getByRole('checkbox',{name:'Согласование письма'}).check()
    await page.getByRole('checkbox',{name:'Анекдот с тремя проверками'}).check()
    await button('Создать выбранные · 2').click()
    await button('Открыть схему').nth(3).waitFor()
    const {examples}=await request({type:'workflow.example.list'})
    assert.equal(new Set(examples.map(x=>x.project.root)).size,4)
    const {workflows}=await request({type:'workflow.list'})
    assert.equal(workflows.length,4)
    assert.ok(workflows.every(w=>w.revisions.length===1))
    assert.equal((await request({type:'agent.list'})).agents.length,10)
    assert.equal(fixture.count,0)
    await button('Открыть схему').nth(1).click()
    await page.waitForFunction(()=>[...document.querySelectorAll('input')].some(x=>x.value==='Пример · Согласование письма'))
    await app.close()
    await launch()
    await button('Открыть схему').nth(3).waitFor()
    const again=await request({type:'workflow.example.install',id:'release',locale:'en'})
    assert.equal(again.examples[0].workflowId,first.examples[0].workflowId)
    assert.deepEqual((await request({type:'workflow.list'})).workflows,workflows)
    assert.equal((await request({type:'agent.list'})).agents.length,10)
    assert.equal(fixture.count,0)
    await require('./shell-actions.cjs').theme(page,'dark')
    await button('Открыть схему').nth(2).click()
    await button('Запустить v1').click()
    const dialog=page.getByRole('dialog',{name:'Новый запуск workflow'})
    await dialog.getByText('Пример · Разработчик · v1',{exact:true}).waitFor()
    assert.equal(await dialog.getByRole('combobox').count(),1)
    assert.doesNotMatch(await dialog.innerText(),/ветк|рабочи[ех] копи|git/i)
    await dialog.getByRole('textbox').fill('Проверьте идею сайта')
    if(process.env.PIPA_EXAMPLE_SHOTS)await dialog.screenshot({path:join(root,'.npm-cache','run65.png'),animations:'disabled'})
    await dialog.getByRole('button',{name:'Запустить схему'}).click()
    await dialog.waitFor({state:'hidden'})
    const firstCall=await fixture.waitFor(1)
    assert.equal(fixture.count,1)
    firstCall.reply('RESEARCH_DONE')
    ;(await fixture.waitFor(2)).reply('DEVELOPMENT_DONE')
    const projectId=examples.find(x=>x.id==='parallel').project.id
    await page.waitForFunction(async projectId=>(await window.piPa.request({type:'workflow.run.list',projectId})).runs.some(r=>r.status==='succeeded'),projectId)
    assert.equal(fixture.count,2)
    console.log('Sequential example in a project without Git passed.')
    await button('Настройки').click()
    await button('Примеры').click()
    await button('Открыть схему').nth(3).click()
    await button('Запустить v1').click()
    await dialog.getByText(/Агенты не могут записывать файлы/).waitFor()
    await dialog.getByRole('textbox').fill('Про чайник. Сохрани как joke.md')
    await dialog.getByRole('button',{name:'Запустить схему'}).click()
    await dialog.waitFor({state:'hidden'})
    const verdict=ok=>JSON.stringify({verdict:ok?'PASS':'FAIL',summary:ok?'Готово':'Правка',artifacts:[],
      findings:ok?[]:[{severity:'low',description:'Сократи финал'}]})
    const replies=['Текст','Редактура',verdict(false),'Текст 2','Редактура 2',verdict(true),verdict(false),
      '**Финал**',verdict(true),verdict(true),verdict(true)]
    for(const [i,reply] of replies.entries()){
      const call=await fixture.waitFor(i+3)
      assert.ok(!call.tools.some(tool=>['edit','write','powershell'].includes(tool.name)))
      assert.ok(call.context.some(entry=>entry.text.includes('Report missing file permissions')))
      call.reply(reply)
    }
    const sample=examples.find(x=>x.id==='jokes').project.id
    await page.waitForFunction(async projectId=>(await window.piPa.request({type:'workflow.run.list',projectId})).runs.some(r=>r.status==='succeeded'),sample)
    if(await button('К запуску').isVisible())await button('К запуску').click()
    await page.locator('.wf-answer strong').filter({hasText:'Финал'}).first().waitFor()
    await page.locator('summary').filter({hasText:'Артефакты запуска · 0'}).waitFor()
    assert.deepEqual((await request({type:'artifact.list',projectId:sample})).artifacts,[])
    assert.equal(fixture.count,13)
    console.log('Four examples, ten agents, three reviewers, returns to writer and editor and Markdown passed.')
  }catch(error){
    if(page&&!page.isClosed())console.error((await page.locator('body').innerText()).slice(0,800))
    throw error
  }finally{
    await app?.close()
    await fixture.close()
    await rm(dir,{recursive:true,force:true,maxRetries:3})
  }
}
main().catch(error=>{console.error(error);process.exitCode=1})
