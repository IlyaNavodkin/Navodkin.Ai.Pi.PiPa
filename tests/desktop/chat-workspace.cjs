/** Screenshots use an isolated project, real Core/Pi and a local model fixture only. */
const assert=require('node:assert/strict')
const {mkdtemp,mkdir,rm,writeFile}=require('node:fs/promises')
const {tmpdir}=require('node:os')
const {join,resolve}=require('node:path')
const {_electron}=require('playwright-core')
const {createPiFixture,fixtureModels}=require('../../spikes/pi/r04.cjs')
const repo=resolve(__dirname,'../..')

async function checkTitlebar(page){
  const checks=await page.evaluate(()=>{
    const bar=document.querySelector('.titlebar')
    const bounds=selector=>bar.querySelector(selector).getBoundingClientRect()
    const area=navigator.windowControlsOverlay?.getTitlebarAreaRect()
    function clear(left,right){
      const logo=bounds('.brand-logo'),island=bounds('.pp-island'),theme=bounds('.theme-button')
      return logo.left>=left-1&&logo.right<=island.left&&theme.left>=island.left&&theme.right<=island.right&&island.right<=right+1
    }
    const island=bounds('.pp-island')
    const result={
      reserved:area?.width>0&&area.width<innerWidth&&clear(area.left,area.right),
      centered:innerWidth<1200||Math.abs(island.left+island.right-innerWidth)<2,
      draggable:getComputedStyle(bar.querySelector('.pp-title-row')).webkitAppRegion==='drag',
      interactive:[...bar.querySelectorAll('button')].every(el=>getComputedStyle(el).webkitAppRegion==='no-drag'),
    }
    // Exercise left and split control strips even on a right-hand Windows desktop.
    for(const [left,right] of [[90,0],[66,72]]){
      bar.style.setProperty('--left',left+'px')
      bar.style.setProperty('--right',right+'px')
      result['insets-'+left]=clear(left,innerWidth-right)
    }
    bar.style.removeProperty('--left')
    bar.style.removeProperty('--right')
    return result
  })
  for(const [key,value] of Object.entries(checks))assert.ok(value,key)
}

async function test(){
  const root=await mkdtemp(join(tmpdir(),'pi-pa-chat-')),project=join(root,'Studio Atlas')
  const errors=[]
  let app,fixture,page
  const shot=async label=>{
    if(!process.env.PIPA_CHAT_SHOTS)return
    await page.screenshot({path:join(repo,'.npm-cache',process.env.PIPA_CHAT_SHOTS+'-'+label+'.png'),animations:'disabled'})
  }
  const button=name=>page.getByRole('button',{name,exact:true})
  const request=data=>page.evaluate(data=>window.piPa.request(data),data)
  const size=(width,height)=>app.evaluate(({BrowserWindow},args)=>BrowserWindow.getAllWindows()[0].setContentSize(...args),[width,height])
  try{
    await mkdir(project)
    fixture=await createPiFixture(root,{toolDefinitions:true,compaction:{enabled:false}})
    app=await _electron.launch({executablePath:require('electron'),cwd:repo,args:[repo],env:{...fixture.environment,PIPA_PROFILE_DIR:join(root,'profile')}})
    page=await require('./workflow-window.cjs')(app)
    page.on('pageerror',e=>errors.push(e.message))
    page.setDefaultTimeout(10000)
    await app.evaluate(({dialog},folder)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]})},project)
    await require('./shell-actions.cjs').theme(page,'light')
    await page.locator('.brand-logo').waitFor()
    const back=button('Назад по разделам'),forward=button('Вперёд по разделам')
    assert.ok(await back.isDisabled()&&await forward.isDisabled())
    await button('Выбрать папку').click()
    const input=page.getByRole('textbox',{name:'Сообщение для Pi',exact:true})
    await input.waitFor()
    assert.equal(await page.locator('.app-error:empty').count(),0)
    await shot('empty')
    await Promise.all(['src','public','tests'].map(name=>mkdir(join(project,name))))
    const code='export function filterTasks(tasks, search) {\n  const query = search.toLowerCase()\n  return tasks.filter(task =>\n    task.title.toLowerCase().includes(query)\n  )\n}\n'
    await writeFile(join(project,'search.js'),code)
    await writeFile(join(project,'README.md'),'# Studio Atlas')
    const {projects:[opened]}=await request({type:'snapshot'})
    const agent=await request({type:'agent.save',id:'reviewer',expectedVersion:0,settings:{name:'Ревизор',description:'Проверяет код',avatar:'orbit',avatarTone:'fern',
      model:fixtureModels.provider+'/'+fixtureModels.reasoningModel,thinking:'low',instructions:'Review JavaScript.',piTools:['read','grep'],mcpTools:[]}})
    const {revisions}=await request({type:'agent.publish',id:agent.id,expectedVersion:agent.draftVersion})
    for(const title of ['План релиза','Обновление навигации','Поиск по задачам']){
      const chat=await request({type:'conversation.create',projectId:opened.id,...(title==='Поиск по задачам'?{agentRevisionId:revisions[0].id}:{})})
      await request({type:'workspace.rename',kind:'chat',id:chat.id,title})
    }
    await page.reload()
    await button('Поиск по задачам').click()
    await page.getByRole('heading',{name:'Поиск по задачам'}).waitFor()
    await button('search.js').click()
    await page.getByRole('figure',{name:'Предпросмотр файла'}).waitFor()
    await input.fill('Посмотри, почему поиск по задачам не находит «дизайн», если ввести слово с пробелами. Предложи исправление.')
    await button('Отправить').click()
    const first=await fixture.waitFor(1)
    first.thinking('Проверю, как обрабатывается строка поиска до сравнения с заголовком.')
    first.toolCall('read_search','read',{path:'search.js'})
    const response=await fixture.waitFor(2)
    assert.ok(response.context.some(item=>item.role==='tool'&&item.text.includes('filterTasks')))
    await page.locator('.pp-reply-author [data-phase=thinking][data-shape=round][data-color=green]').waitFor()
    response.delta('В `search.js` запрос переводится в нижний регистр, но пробелы по краям сохраняются.')
    await page.locator('[data-feed=text]').first().waitFor()
    await page.locator('.pp-reply-author [data-phase=answering]').waitFor()
    await shot('live')
    response.reply(' Поэтому `includes` ищет и их.\n\nДобавь **trim()** перед сравнением.\n\n```js\nconst query = search.trim().toLowerCase()\n```\n\nПробелы внутри названия сохранятся. Для строки из одних пробелов поиск вернёт все задачи.')
    await page.locator('.turn[data-status=succeeded] .pipa-code-block').waitFor()
    await input.fill('Какие тесты стоит добавить?')
    await input.press('Enter')
    const next=await fixture.waitFor(3)
    next.reply('Проверь три случая на одном наборе задач.\n\n- **Пробелы по краям** — результаты совпадают с обычным запросом.\n- **Смешанный регистр** — «ДиЗайн» находит «Дизайн».\n- **Пустая строка** — виден весь список.')
    await page.locator('.turn[data-status=succeeded]').nth(1).waitFor()
    await page.locator('.pp-reply-author [data-phase=idle]').nth(1).waitFor()
    await page.emulateMedia({reducedMotion:'reduce'})
    await page.locator('.pp-reply-author [data-motion-paused=true]').nth(1).waitFor()
    await page.emulateMedia({reducedMotion:'no-preference'})
    await page.locator('.pp-reply-author [data-motion-paused=false]').waitFor()
    for(let i=0;i<5 && await page.locator('.pp-notices button[aria-label="Скрыть"]').count();i++){
      await page.locator('.pp-notices button[aria-label="Скрыть"]').first().click()
    }
    await page.mouse.move(4,4)
    const noOverflow=async()=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1))
    await noOverflow()
    const selectedRow=page.locator('.pipa-session-row[data-selected=true]').first()
    await selectedRow.hover()
    const rowMetrics=await selectedRow.evaluate(async row=>{
      await document.fonts.ready
      const buttons=[...row.querySelectorAll(':scope > button')]
      return {
        family:getComputedStyle(buttons[0]).fontFamily,
        loaded:[...document.fonts].some(font=>font.family.includes('Manrope')&&font.status==='loaded'),
        separate:buttons[0].getBoundingClientRect().right<=buttons.at(-1).getBoundingClientRect().left,
        background:getComputedStyle(buttons[0]).backgroundColor,
      }
    })
    assert.match(rowMetrics.family,/Manrope/)
    assert.ok(rowMetrics.loaded&&rowMetrics.separate)
    assert.equal(rowMetrics.background,'rgba(0, 0, 0, 0)')
    await shot('light')
    await require('./shell-actions.cjs').theme(page,'dark')
    await page.locator('html[data-mantine-color-scheme=dark]').waitFor()
    await shot('dark')
    for(const dock of ['navigation','context']) await page.locator('[data-panel='+dock+'] .dock-head .dock-toggle').click()
    await page.locator('[data-panel=navigation][data-open=false] .dock-rail').waitFor()
    await page.locator('[data-panel=context][data-open=false] .context-tabs').waitFor()
    await noOverflow()
    await shot('rails')
    for(const dock of ['navigation','context']) await page.locator('[data-panel='+dock+'] .dock-head .dock-toggle').click()
    assert.equal(await page.locator('.pp-island-rule').count(),2)
    assert.equal(await page.locator('.message-agent').first().evaluate(el=>getComputedStyle(el).borderTopWidth),'0px')
    assert.equal(await button('Терминал').count(),0)
    await checkTitlebar(page)
    await page.locator('.pp-thinking button').click()
    await page.locator('.pp-thinking-text').waitFor()
    await page.locator('[data-feed=tool-result] summary').click()
    await shot('details')
    await input.fill('Сохрани этот черновик')
    const switchChat=async title=>{
      await page.locator('.pp-session-title').press('Enter')
      const target=page.getByRole('menuitem',{name:new RegExp(title)})
      await target.waitFor()
      await target.press('Enter')
      await page.getByRole('heading',{name:title,exact:true}).waitFor()
    }
    await switchChat('План релиза')
    assert.equal(await input.inputValue(),'')
    const heading=name=>page.getByRole('heading',{name,exact:true}).waitFor()
    await back.click()
    await heading('Поиск по задачам')
    assert.equal(await input.inputValue(),'Сохрани этот черновик')
    await forward.press('Enter')
    await heading('План релиза')
    await back.click()
    await heading('Поиск по задачам')
    for(const name of ['Расход токенов','Журнал','Архив сессий'])assert.equal(await button(name).count(),0)
    await button('Настройки').click()
    await heading('Настройки')
    assert.ok(await forward.isDisabled())
    await button('Расход токенов').click()
    await button('Расход токенов').and(page.locator('[aria-current=page]')).waitFor()
    await button('Журнал').click()
    await heading('Ошибки и диагностика')
    await back.click()
    await button('Расход токенов').and(page.locator('[aria-current=page]')).waitFor()
    await forward.click()
    await heading('Ошибки и диагностика')
    await button('Выйти из настроек').click()
    await heading('Поиск по задачам')
    assert.equal(fixture.count,3)
    assert.equal(await input.inputValue(),'Сохрани этот черновик')
    await button('Прикрепить к чату').click()
    await button('Закрыть предпросмотр').click()
    await button('Diff').click()
    await writeFile(join(project,'search.js'),'// newer file')
    await button('Открыть файл проекта').click()
    await page.locator('.project-file-preview pre').getByText('// newer file',{exact:true}).waitFor()
    assert.equal(await page.locator('.chat-file-content').textContent(),code)
    await button('Модель и рассуждение').click()
    const menu=page.locator('.pipa-model-popover')
    await menu.waitFor()
    await size(700,740)
    await page.locator('.workspace[data-compact=true]').waitFor()
    await page.waitForFunction(()=>{
      const popup=document.querySelector('.pipa-model-popover').getBoundingClientRect()
      const trigger=document.querySelector('.pipa-model-open').getBoundingClientRect()
      return popup.top>=0&&popup.bottom<=trigger.top&&popup.left>=0&&popup.right<=innerWidth
    })
    await page.keyboard.press('Escape')
    await menu.waitFor({state:'hidden'})
    await noOverflow()
    await shot('narrow')
    const open=button('Открыть файл проекта')
    await open.press('Enter')
    await page.locator('.project-file-preview').waitFor()
    await page.keyboard.press('Escape')
    await page.locator('.project-file-preview').waitFor({state:'hidden'})
    assert.ok(await open.evaluate(node=>document.activeElement===node))
    assert.equal(await input.inputValue(),'Сохрани этот черновик')
    await page.locator('.main .viewport').evaluate(el=>{el.scrollTop=70})
    await switchChat('План релиза')
    await back.click()
    await heading('Поиск по задачам')
    await page.waitForFunction(()=>Math.abs(document.querySelector('.main .viewport').scrollTop-70)<2)
    assert.equal(await input.inputValue(),'Сохрани этот черновик')
    await size(480,740)
    await page.waitForFunction(()=>innerWidth===480)
    await checkTitlebar(page)
    await size(1920,1080)
    await page.locator('.workspace:not([data-compact])').waitFor()
    await page.evaluate(()=>localStorage.setItem('pipa.ui.layout.v1',JSON.stringify({
      left:'navigation',widths:{navigation:240,context:318},hidden:{navigation:false,context:false}
    })))
    await page.reload()
    await page.locator('.dock-resize').first().waitFor()
    assert.deepEqual(await page.locator('.dock-resize').evaluateAll(nodes=>nodes.map(node=>Number(node.getAttribute('aria-valuenow')))),[240,318])
    await noOverflow()
    await shot('restored')
    assert.deepEqual(errors,[])
    console.log('Verified titlebar bounds, history, settings, project chat, mascot phases, reduced motion, tool, streaming, theme, session menu, file snapshot and compact drawer.')
  }catch(e){if(page&&!page.isClosed())await shot('failed');throw e}
  finally{await app?.close();await fixture?.close();await rm(root,{recursive:true,force:true,maxRetries:4})}
}
test().catch(error=>{console.error(error);process.exitCode=1})
