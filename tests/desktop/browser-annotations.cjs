/** Browser annotations, isolated Electron, real Pi SDK and local page/provider only. */
const assert=require('node:assert/strict')
const {createServer}=require('node:http')
const {once}=require('node:events')
const {mkdir,mkdtemp,realpath,rm,writeFile}=require('node:fs/promises')
const {tmpdir}=require('node:os')
const {join,resolve,dirname}=require('node:path')
const {_electron}=require('playwright-core')
const {createPiFixture}=require('../../spikes/pi/r04.cjs')
const repo=resolve(__dirname,'../..')
const packaged=process.argv[2]==='--app'?resolve(process.argv[3]):undefined
const button=(context,name)=>context.getByRole('button',{name,exact:true})
const textbox=(context,name)=>context.getByRole('textbox',{name,exact:true})

async function main(images){
  const base=await mkdtemp(join(await realpath(tmpdir()),'Pi Pa annotations ')),project=join(base,'Site')
  let provider,app,page
  const requests=[],errors=[]
  // Detailed background exercises the native PNG encoder with photo-sized IDAT data.
  const background=`<canvas style="position:fixed;bottom:0;left:0;pointer-events:none;z-index:-1"></canvas>
    <script>
      const canvas=document.querySelector('canvas'),ctx=canvas.getContext('2d')
      canvas.width=document.documentElement.clientWidth
      canvas.height=Math.floor(213000/canvas.width)
      const image=ctx.createImageData(canvas.width,canvas.height)
      let seed=42
      for(let i=0;i<image.data.length;i+=4){
        seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5
        image.data[i]=seed&255;image.data[i+1]=(seed>>>8)&255;image.data[i+2]=(seed>>>16)&255;image.data[i+3]=255
      }
      ctx.putImageData(image,0,0)
    </script>`
  const site=createServer((req,res)=>{
    requests.push(req.url)
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'})
    res.end('<!doctype html><title>'+(req.url==='/other'?'Other page':'Review page')+'</title>'+
      '<style>body{background:linear-gradient(135deg,#fff,#259);height:180vh;margin:0}button{padding:24px}</style>'+
      '<h1>Review</h1><button>Apply</button><button>Cancel</button><main><div style="background:#098;height:55px;box-sizing:border-box;padding:8px;border:3px solid #123;margin:12px" onclick="location.href=\'/other\'">Group</div><div style="background:#456;height:40px;margin:12px">Details</div></main>'+(req.url==='/live'?background:''))
  })
  async function launch(){
    app=await _electron.launch({executablePath:packaged??require('electron'),cwd:packaged?dirname(packaged):repo,args:packaged?[]:[repo],
      env:{...provider.environment,PIPA_PROFILE_DIR:join(base,'profile')}})
    page=await require('./workflow-window.cjs')(app)
    if(process.env.PIPA_ANNOTATION_COMPACT) {
      await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1370,890))
    }
    page.setDefaultTimeout(12000)
    page.on('pageerror',e=>errors.push(e.message))
    await app.evaluate(({dialog},folder)=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]})
    },project)
    await button(page,'Открыть папку').first().waitFor()
  }
  const ask=cmd=>page.evaluate(c=>window.piPa.request(c),cmd)
  const history=()=>page.locator('.message-user .chat-annotation')
  const browser=()=>page.getByRole('region',{name:'Общий браузер',exact:true})
  const navigate=async(url,title)=>{
    const address=textbox(browser(),'Адрес браузера')
    await address.fill(url);await address.press('Enter')
    await button(browser(),title).waitFor()
  }
  const shot=async label=>{if(process.env.PIPA_ANNOTATION_SHOTS)await page.screenshot({path:join(repo,'.npm-cache','r123-'+label+'.png'),animations:'disabled'})}
  try{
    await mkdir(project)
    provider=await createPiFixture(base,{compaction:{enabled:false},images,collectImages:true,toolDefinitions:true})
    site.listen(0,'127.0.0.1');await once(site,'listening')
    const origin='http://127.0.0.1:'+site.address().port
    await launch()
    await button(page,'Открыть папку').first().click();await button(page,'Новый чат').click()
    await page.getByRole('heading',{name:'Чат 1',exact:true}).waitFor()
    const chat=(await ask({type:'snapshot',view:'shell'})).conversations[0]
    await button(page,'Браузер').click()
    await navigate(origin+'/page?hidden=1#private','Review page')
    await button(browser(),'Выделить область').click()
    const picker=browser().locator('.pp-picker'),frame=picker.locator('.pp-picker-stage img[src^="blob:"]')
    await frame.waitFor()
    const note=textbox(picker,'Замечание')
    const composer=page.locator('.pipa-composer-box'),draft=composer.locator('.chat-annotation')
    const share=composer.getByRole('checkbox',{name:'Передать PNG модели'})
    if(!images){
      await note.fill('Describe')
      await button(picker,'Прикрепить в чат').click()
      await share.check()
      await textbox(composer,'Сообщение для Pi').fill('Review with text only model')
      await button(composer,'Отправить').click()
      await page.locator('.turn[data-status=failed]').getByText(/Запрос не отправлен/).waitFor()
      assert.equal(provider.count,0)
      assert.deepEqual(errors,[])
      console.log('Browser annotations: text-only model rejected the crop before dispatch')
      return
    }
    await note.fill('Initial')
    async function add(top,comment){
      await button(picker,'Добавить выделение').click()
      await button(picker,'Область').click()
      // Keep the entire drag in the visible area even after editing a note below the image.
      await frame.evaluate((image,top)=>{
        const pane=image.closest('.pp-picker-scroll')
        const box=image.getBoundingClientRect()
        pane.scrollTop+=box.top+box.height*(top+.06)-pane.getBoundingClientRect().top-pane.clientHeight/2
      },top)
      const a=await frame.boundingBox()
      await page.mouse.move(a.x+a.width*.15,a.y+a.height*top);await page.mouse.down()
      await page.mouse.move(a.x+a.width*.8,a.y+a.height*(top+.12),{steps:6});await page.mouse.up()
      await note.fill(comment)
    }
    await add(.31,'Local')
    await add(.52,'Removed in editor')
    await button(picker,'Удалить выделение').click()
    await add(.54,'Last')
    await add(.72,'Removed in composer')
    await button(picker,'Выделение 1').click()
    assert.equal(await note.inputValue(),'Initial')
    await note.fill('First')
    const pins=await picker.locator('.pp-picker-pin:visible').evaluateAll(nodes=>nodes.map(n=>n.offsetTop/n.parentElement.clientHeight))
    assert.equal(pins.length,4)
    for(const [i,y] of [.31,.54,.72].entries())assert.ok(Math.abs(pins[i+1]-y)<.015)
    await picker.locator('.pp-picker-scroll').evaluate(el=>el.scrollTop=0)
    await shot('editor')
    await button(picker,'Прикрепить в чат').click()
    await picker.waitFor({state:'hidden'})
    await draft.nth(3).scrollIntoViewIfNeeded()
    await draft.nth(3).locator('img[src^="blob:"]').waitFor()
    await button(draft.nth(3),'Удалить аннотацию').click()
    await textbox(draft.nth(2),'Текст аннотации').fill('Edited')
    assert.equal(await share.count(),3)
    assert.equal(await share.nth(1).isChecked(),false)
    await share.nth(0).check();await share.nth(2).check()
    await textbox(composer,'Сообщение для Pi').fill('Review UI')
    await shot('draft')
    const pasted=await textbox(composer,'Сообщение для Pi').evaluate(async field=>{
      const canvas=document.createElement('canvas'),data=new DataTransfer()
      canvas.width=96;canvas.height=64
      canvas.getContext('2d').fillRect(0,0,96,64)
      const blob=await new Promise(resolve=>canvas.toBlob(resolve))
      data.items.add(new File([blob],'test.png',{type:'image/png'}))
      field.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}))
      return canvas.toDataURL()
    })
    await composer.locator('.pp-chat-image img').waitFor()
    await button(composer,'Отправить').click()
    const call=await provider.waitFor(1),text=call.users.at(-1)
    assert.doesNotMatch(text,/hidden=1|#private|iVBORw0|Removed in/)
    const notes=JSON.parse(text.split('\n').at(-1))
    assert.deepEqual(notes.map(n=>[n.comment,n.imageIndex]),[['First',2],['Local',undefined],['Edited',3]])
    assert.ok(notes.every(n=>n.source===origin+'/page'))
    assert.equal(call.imageUrls.length,3)
    assert.equal(call.imageUrls[0],pasted)
    call.reply('Reviewed')
    await history().nth(2).locator('img[src^="blob:"]').waitFor()
    await page.waitForFunction(async id=>(await window.piPa.request({type:'snapshot',conversationId:id})).turns[0]?.status==='succeeded',chat.id)
    const turn=(await ask({type:'snapshot',conversationId:chat.id})).turns[0]
    assert.deepEqual(turn.annotations.map(n=>n.mark.kind),['element','region','region'])
    assert.equal(new Set(turn.annotations.map(n=>n.mark.id)).size,3)
    for(const [index,item] of turn.annotations.entries()){
      assert.equal(!!item.sendImage,index!==1)
      const bytes=await page.evaluate(async s=>Array.from((await window.piPa.readBrowserCapture(s)).bytes),
        {id:item.mark.id,turnId:turn.id,conversationId:chat.id,projectId:chat.projectId})
      assert.ok(bytes.length>0&&bytes.length<=131072)
      assert.equal(call.imageUrls.indexOf('data:image/png;base64,'+Buffer.from(bytes).toString('base64')),[1,-1,2][index])
    }
    const source=()=>button(history().first(),'Открыть источник')
    await button(page,'Файлы').click()
    await source().click()
    await button(browser(),'Review page').waitFor()
    await navigate(origin+'/other','Other page')
    assert.equal(requests.filter(path=>path.startsWith('/page')).length,1)
    await source().click()
    await button(browser(),'Review page').waitFor()
    await button(browser(),'Other page').waitFor()
    assert.equal(await button(browser(),'Review page').getAttribute('aria-pressed'),'true')
    assert.deepEqual(requests.filter(path=>path.startsWith('/page')),['/page?hidden=1','/page'])
    await app.close();app=undefined
    await launch()
    await require('./shell-actions.cjs').theme(page,'dark')
    if(!await history().count())await page.getByText('Review UI',{exact:true}).first().click()
    await history().nth(2).locator('img[src^="blob:"]').waitFor()
    await shot('history')
    const previous=requests.length
    await source().click()
    await button(browser().locator('.browser-tab[data-active]'),'Review page').waitFor()
    assert.ok(requests.slice(previous).includes('/page'))
    assert.equal(requests.filter(path=>path.includes('hidden=1')).length,1)
    // A user can point at an element in Ask without granting the model browser tools.
    await button(page,'Новый чат').click()
    await page.locator('.pipa-mode-chooser > summary').click()
    await button(page,'Ask').click()
    await page.waitForFunction(()=>document.querySelector('.chat-mode button[aria-pressed="true"]')?.textContent==='Ask')
    if(!await browser().isVisible())await button(page,'Браузер').click()
    await navigate(origin+'/page','Review page')
    const askComposer=page.locator('.pipa-composer-box')
    async function attachSingle(){
      await button(browser(),'Выделить область').click()
      const dialog=browser().locator('.pp-picker')
      await dialog.locator('.pp-picker-stage img[src^="blob:"]').waitFor()
      await button(dialog,'Прикрепить в чат').click()
      await askComposer.locator('.pp-mark-card img').waitFor()
    }
    await attachSingle()
    await textbox(askComposer,'Текст аннотации').fill('   ')
    await textbox(askComposer,'Сообщение для Pi').fill('Describe the heading')
    await button(askComposer,'Отправить').click()
    const pending=await provider.waitFor(2)
    assert.deepEqual(pending.imageUrls,[])
    assert.match(pending.users.at(-1),/Crops remain local/)
    await attachSingle()
    await askComposer.getByRole('checkbox',{name:'Передать PNG модели'}).check()
    await textbox(askComposer,'Сообщение для Pi').fill('Now use this image')
    assert.equal(await button(askComposer,'Режим отправки').isDisabled(),true)
    await button(askComposer,'В очередь').click()
    await page.locator('.pp-queue li').filter({hasText:'Now use this image'}).waitFor()
    assert.equal(provider.count,2)
    pending.reply('Description')
    const queued=await provider.waitFor(3)
    assert.equal(queued.imageUrls.length,1)
    assert.equal(JSON.parse(queued.users.at(-1).split('\n').at(-1))[0].imageIndex,1)
    assert.ok(!queued.tools.some(t=>t.name.startsWith('browser_')))
    assert.ok(!queued.context.some(line=>line.text?.includes('Current browser_tabs at turn start:')))
    queued.reply('Queued image received')
    await page.locator('.turn[data-status=succeeded]').getByText('Queued image received').waitFor()
    await button(page,'Новый чат').click()
    await askComposer.locator('textarea').first().waitFor()
    if(!await browser().isVisible())await button(page,'Браузер').click()
    await navigate(origin+'/live','Review page')
    // The compact panel clips the canvas, so require a large frame only at desktop size.
    if(!process.env.PIPA_ANNOTATION_COMPACT){
      const nativeSize=await app.evaluate(async ({BrowserWindow})=>{
        const view=BrowserWindow.getAllWindows()[0].contentView.children.find(v=>v.webContents?.getTitle()==='Review page')
        await view.webContents.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))')
        return (await view.webContents.capturePage()).toPNG({scaleFactor:1}).length
      })
      assert.ok(nativeSize>512*1024,`Expected a detailed frame above 512 KiB, got ${nativeSize} bytes`)
    }
    const startRequests=requests.length
    const inspect=button(browser(),'Выбрать элемент')
    const popup=browser().locator('.pp-element-note')
    async function select(index,checkHover=false){
      await inspect.click()
      const hover=await app.evaluate(async ({BrowserWindow},{index,checkHover,save})=>{
        const view=BrowserWindow.getAllWindows()[0].contentView.children.find(v=>v.webContents?.getTitle()==='Review page')
        const wc=view.webContents
        for(let i=0;i<80&&!wc.debugger.isAttached();i++)await new Promise(r=>setTimeout(r,25))
        if(!wc.debugger.isAttached())throw Error('Inspector did not attach')
        const point=await wc.executeJavaScript('(()=>{window.scrollTo(0,90);const b=document.querySelectorAll("main div")['+index+'].getBoundingClientRect();return {x:Math.round(b.left+30),y:Math.round(b.top+16)}})()')
        // Attaching the debugger precedes Overlay.setInspectMode. Wait for actual
        // highlight paint before clicking the link, including after cancelling with Esc.
        const until=Date.now()+3000
        for(let i=0;;i++){
          wc.sendInputEvent({type:'mouseMove',...point,x:point.x+i%2})
          await new Promise(r=>setTimeout(r,50))
          const sample=await wc.capturePage({x:point.x+60,y:point.y,width:3,height:3})
          // Chromium blends blue over the fixture's #098 or #456.
          if(sample.toBitmap({scaleFactor:1})[0]>160)break
          if(Date.now()>until)throw Error('No visible overlay on the target')
        }
        let result
        if(checkHover){
          // Sample the rendered Chromium layer, not just the configuration sent to CDP.
          const image=await wc.capturePage()
          const width=image.getSize().width,bitmap=image.toBitmap({scaleFactor:1})
          const top=point.y-16
          const pixel=(x,y)=>[...bitmap.subarray((y*width+x)*4,(y*width+x)*4+3)].reverse()
          const center=Math.floor(width/2)
          result={margin:pixel(center,top-5),padding:pixel(center,top+6),content:pixel(center,point.y),
            info:pixel(145,top+135),top,
            png:save?image.crop({x:0,y:0,width,height:Math.min(image.getSize().height,top+315)}).toPNG({scaleFactor:1}):null}
        }
        for(const type of ['mouseDown','mouseUp'])wc.sendInputEvent({type,button:'left',clickCount:1,...point})
        return result
      },{index,checkHover,save:!!process.env.PIPA_ANNOTATION_SHOTS})
      if(hover?.png)await writeFile(join(repo,'.npm-cache','browser-inspector.png'),Buffer.from(hover.png))
      await popup.waitFor()
      assert.ok(!requests.slice(startRequests).includes('/other'),'Inspector followed the link')
      assert.equal(await popup.locator('code').textContent(),'body > main > div:nth-of-type('+(index+1)+')')
      const rect=await browser().locator('.pp-element-mark').boundingBox()
      assert.ok(Math.abs(rect.height-(index?40:55))<2)
      if(hover){
        assert.ok(hover.margin[0]>hover.margin[2]&&hover.padding[1]>hover.padding[2]&&hover.content[2]>hover.content[1])
        const clean=await browser().locator('.pp-element-overlay img').evaluate(async(img,top)=>{
          await img.decode()
          const canvas=document.createElement('canvas')
          canvas.width=img.naturalWidth;canvas.height=img.naturalHeight
          const ctx=canvas.getContext('2d')
          ctx.drawImage(img,0,0)
          const rgb=(x,y)=>[...ctx.getImageData(x,y,1,1).data].slice(0,3)
          return {content:rgb(Math.floor(canvas.width/2),top+16),info:rgb(145,top+135)}
        },hover.top)
        assert.deepEqual(clean.content,[0,153,136],'Overlay tint leaked into annotation')
        assert.ok(hover.info.some((v,i)=>Math.abs(v-clean.info[i])>15),'Expected DevTools info panel below the box only while hovering')
      }
    }
    await inspect.click()
    await page.keyboard.press('Escape')
    await page.waitForFunction(()=>document.querySelector('.pp-inspect').getAttribute('aria-pressed')==='false')
    await select(0,!process.env.PIPA_ANNOTATION_COMPACT)
    await shot('element')
    await page.keyboard.press('Escape')
    await popup.waitFor({state:'detached'})
    for(let i=0;i<(process.env.PIPA_INSPECT_STRESS?20:2);i++){
      await select(0)
      await page.keyboard.press('Escape')
      await popup.waitFor({state:'detached'})
    }
    for(const i of [0,1]){
      await select(i)
      if(!i)await popup.locator('textarea').fill('Change color')
      await button(popup,'Прикрепить в чат').click()
      const card=askComposer.locator('.chat-annotation').nth(i)
      await card.locator('img').waitFor()
      assert.ok(await card.getByRole('checkbox',{name:'Передать PNG модели'}).isChecked())
      assert.equal(provider.count,3)
    }
    // Starting another selection and navigating must not move existing drafts or retain an old node.
    await inspect.click()
    await navigate(origin+'/other','Other page')
    await page.waitForFunction(()=>document.querySelector('.pp-inspect').getAttribute('aria-pressed')==='false')
    assert.equal(await popup.count(),0)
    assert.equal(await askComposer.locator('.chat-annotation').count(),2)
    await textbox(askComposer,'Сообщение для Pi').fill('Review both elements')
    await button(askComposer,'Отправить').click()
    const live=await provider.waitFor(4)
    assert.equal(live.imageUrls.length,2)
    const prompt=live.context.map(line=>line.text).join('\n')
    assert.match(prompt,/Current browser_tabs at turn start: \{"tabId":"[^"]+","documentId":"[^"]+"\}/)
    assert.match(live.users.at(-1),/Review both elements/)
    const selection=JSON.parse(live.users.at(-1).split('\n').at(-1))
    assert.deepEqual(selection.map(n=>[n.selector,n.comment]),[['body > main > div:nth-of-type(1)','Change color'],['body > main > div:nth-of-type(2)',undefined]])
    // The annotation describes /live, but only /other is active now.
    const current=JSON.parse(prompt.match(/Current browser_tabs at turn start: (\{[^}]+\})/)[1])
    live.toolCall('active_targets','browser_tabs',{})
    const checked=await provider.waitFor(5)
    const active=JSON.parse(checked.context.findLast(item=>item.role==='tool').text)
    assert.deepEqual(current,{tabId:active.tabId,documentId:active.documentId})
    assert.ok(active.tabs.some(item=>item.id===current.tabId&&item.title==='Other page'))
    assert.ok(selection.every(item=>item.source===origin+'/live'))
    checked.reply('Live selection received')
    await page.locator('.turn[data-status=succeeded]').getByText('Live selection received').waitFor()
    assert.deepEqual(errors,[])
    console.log('Browser annotations: live DOM, optional note, two PNG crops in one prompt OK')
    console.log('Browser annotations: mixed marks, edits, selective PNG bytes, live and historical sources, restart and Ask queue OK')
  }catch(error){
    if(page&&!page.isClosed())await shot('failed').catch(()=>{})
    throw error
  }finally{
    await app?.close();await provider?.close();site.close();site.closeAllConnections()
    await rm(base,{recursive:true,force:true,maxRetries:5,retryDelay:200})
  }
}
main(true).then(()=>main(false)).catch(e=>{console.error(e);process.exitCode=1})
