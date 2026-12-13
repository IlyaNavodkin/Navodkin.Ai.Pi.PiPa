const assert=require('node:assert/strict')
const {mkdtemp,rm,mkdir,writeFile}=require('node:fs/promises')
const {tmpdir}=require('node:os')
const {join,resolve,dirname}=require('node:path')
const {_electron}=require('playwright-core')
const {createPiFixture}=require('../../spikes/pi/r04.cjs')
const {theme}=require('./shell-actions.cjs')
const packaged=process.argv[2]==='--app'?resolve(process.argv[3]):undefined
const root=resolve(__dirname,'../..')

async function main(){
  const dir=await mkdtemp(join(tmpdir(),'pi-pa-popovers-'))
  const project=join(dir,'Demo')
  await mkdir(project)
  await writeFile(join(project,'Notes.md'),'Sample')
  const fixture=await createPiFixture(dir)
  let app
  try{
    app=await _electron.launch({executablePath:packaged??require('electron'),args:packaged?[]:[root],
      cwd:packaged?dirname(packaged):root,env:{...fixture.environment,PIPA_PROFILE_DIR:join(dir,'profile')}})
    const page=await require('./russian-window.cjs')(app)
    page.setDefaultTimeout(7500)
    const errors=[]
    page.on('pageerror',e=>errors.push(e.message))
    const button=name=>page.getByRole('button',{name,exact:true})
    await app.evaluate(({dialog},folder)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]})},project)
    await button('Открыть папку').first().click()
    const input=page.getByRole('textbox',{name:'Сообщение для Pi',exact:true})
    await input.waitFor()
    const logo=button('О программе')
    const modal=page.getByRole('dialog',{name:'О программе'})
    for(const [scheme,width,height] of [['light',1920,1080],['dark',760,640]]){
      await app.evaluate(({BrowserWindow},size)=>BrowserWindow.getAllWindows()[0].setContentSize(...size),[width,height])
      await theme(page,scheme)
      async function inspect(name,el){
        await el.waitFor()
        await page.waitForFunction(()=>document.fonts.status==='loaded')
        await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))
        const visible=await el.evaluate(node=>{
          const {x,y,right,bottom}=node.getBoundingClientRect()
          return {x,y,right,bottom,width:innerWidth,height:innerHeight,overflow:node.scrollWidth-node.clientWidth}
        })
        const {x,y,right,bottom,width:w,height:h,overflow}=visible
        assert.ok(x>=-1&&y>=-1&&right<=w+1&&bottom<=h+1&&overflow<3,name+JSON.stringify(visible))
        if(process.env.PIPA_POP_SHOTS)await el.screenshot({path:join(root,'.npm-cache',scheme+'-'+name+'.png')})
      }
      await logo.press('Enter')
      await inspect('about',modal)
      await modal.getByText('v'+require('../../package.json').version,{exact:true}).first().waitFor()
      await modal.locator('summary').first().click()
      await modal.locator('details:not([open])').first().waitFor()
      await page.keyboard.press('Escape')
      await modal.waitFor({state:'hidden'})
      await page.waitForFunction(()=>document.activeElement?.closest('.workbench-brand'))
      for(const [name,selector] of [['agent','.pp-agent-switch'],['mode','.pipa-mode-chooser'],['usage','.pipa-usage-menu']]){
        const trigger=page.locator(selector+' summary')
        const panel=page.locator(selector+' .pipa-toolbar-popup')
        await trigger.press('Enter')
        await inspect(name,panel)
        await page.keyboard.press('Escape')
        await panel.waitFor({state:'hidden'})
        await trigger.click()
        await panel.waitFor()
        const box=await input.boundingBox()
        await input.click({position:{x:name==='usage'?12:box.width-16,y:14}})
        await panel.waitFor({state:'hidden'})
        assert.equal(await input.evaluate(node=>document.activeElement===node?'input':document.activeElement.tagName+' '+document.activeElement.className),'input',name)
      }
      await page.locator('.pipa-model-open').click()
      await inspect('model',page.locator('.pipa-model-popover'))
      await input.click({position:{x:12,y:14}})
      await page.locator('.pipa-model-popover').waitFor({state:'hidden'})
      await input.fill('@No')
      await page.getByRole('option',{name:'Notes.md'}).waitFor()
      await inspect('mentions',page.locator('.pp-mentions'))
      await page.getByRole('option',{name:'Notes.md'}).click()
      await page.locator('.pp-chip-label').click()
      await inspect('file',page.locator('.pp-chip-preview'))
      await page.keyboard.press('Escape')
      await page.locator('.pp-chip-preview').waitFor({state:'hidden'})
      await page.waitForFunction(()=>document.activeElement?.classList.contains('pp-chip-label'))
      await input.fill('')
      await input.press('Backspace')
      await page.locator('.pp-chip-label').waitFor({state:'hidden'})
      await page.locator('.pp-session-title').click()
      await inspect('sessions',page.locator('.pp-session-menu'))
      await page.keyboard.press('Escape')
      await page.locator('.pp-session-menu').waitFor({state:'hidden'})
      if(width>1000){
        for(const [name,selector] of [
          ['new','.pipa-new-project'],
          ['project','.project-list button[aria-haspopup="menu"]:not([data-slot])'],
          ['chat','.project-list [data-slot="dropdown-menu-trigger"]']
        ]){
          await page.locator(selector).first().click()
          const dropdown=page.locator('.pipa-menu-surface')
          await inspect(name,dropdown)
          await page.keyboard.press('ArrowDown')
          await page.keyboard.press('Escape')
          await dropdown.waitFor({state:'hidden'})
        }
        const {panel}=require('./shell-actions.cjs')
        await panel(page,'Навигация').click()
        await button('Быстрый доступ к сессиям').click()
        await inspect('quick',page.locator('.pp-session-menu'))
        await page.keyboard.press('Escape')
        await page.locator('.pp-session-menu').waitFor({state:'hidden'})
        await panel(page,'Навигация').click()
      }
    }
    assert.deepEqual(errors,[])
    assert.equal(fixture.count,0)
    console.log('About and floating panels verified at both sizes and themes.')
  }finally{
    await app?.close()
    await fixture.close()
    await rm(dir,{recursive:true,force:true,maxRetries:4})
  }
}
main().catch(e=>{console.error(e);process.exitCode=1})
