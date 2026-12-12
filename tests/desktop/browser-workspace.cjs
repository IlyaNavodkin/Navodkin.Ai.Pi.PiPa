// Real Electron, isolated profile, project resources and loopback HTTP only.
const assert=require('node:assert/strict')
const {once}=require('node:events')
const {createServer}=require('node:http')
const {mkdtemp,mkdir,readFile,writeFile,rm}=require('node:fs/promises')
const {tmpdir}=require('node:os')
const {join,resolve,dirname}=require('node:path')
const {setTimeout:delay}=require('node:timers/promises')
const {_electron}=require('playwright-core')
const repo=resolve(__dirname,'../..')
const packaged=process.argv[2]==='--app'?resolve(process.argv[3]):undefined
const requests=[]
const server=createServer((req,res)=>{
  requests.push(req.url)
  if(req.url==='/image.svg')return res.writeHead(200,{'Content-Type':'image/svg+xml'}).end('<svg xmlns="http://www.w3.org/2000/svg" width="50" height="50"><rect width="50" height="50" fill="blue"/></svg>')
  if(req.url==='/download')return res.writeHead(200,{'Content-Disposition':'attachment; filename="test.txt"','Content-Type':'text/plain'}).end('downloaded')
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'})
  res.end('<!doctype html><meta name="viewport" content="width=device-width"><title>Site '+req.url+'</title><h1>alpha one</h1><p>alpha two</p><a href="/download">Download</a>')
})
let app,page,region,address,root
const errors=[]
const button=(name,where=region)=>where.getByRole('button',{name,exact:true})
async function until(task,expected){
  let actual
  for(let n=0;n<100;n++){
    actual=await task()
    if(actual===expected)return
    await delay(65)
  }
  assert.equal(actual,expected)
}
async function start(){
  const env={...process.env,PI_OFFLINE:'1',PI_CODING_AGENT_DIR:join(root,'pi'),PIPA_PROFILE_DIR:join(root,'profile')}
  app=await _electron.launch({executablePath:packaged??require('electron'),cwd:packaged?dirname(packaged):repo,args:packaged?[]:[repo],env})
  page=await app.firstWindow()
  page.setDefaultTimeout(10000)
  page.on('pageerror',error=>errors.push(error.message))
  await app.evaluate(({BrowserWindow,dialog},paths)=>{
    dialog.showOpenDialog=async(_win,options)=>({canceled:false,filePaths:[options?.filters?paths.html:paths.project]})
    dialog.showSaveDialogSync=()=>paths.target
    BrowserWindow.getAllWindows()[0].setSize(1380,900)
  },{html:join(root,'project','my page.html'),project:join(root,'project'),target:join(root,'test.txt')})
  region=page.getByRole('region',{name:'Общий браузер',exact:true})
  address=region.getByRole('textbox',{name:'Адрес браузера',exact:true})
}
async function openBrowser(chat){
  await page.getByRole('heading',{name:chat,exact:true}).waitFor()
  if(!await region.isVisible())await button('Браузер',page.getByRole('group',{name:'Инструменты контекста'})).click()
  await region.locator('.browser-tab[data-active]').waitFor()
}
async function visit(url,title){
  await address.fill(url)
  await address.press('Enter')
  await button(title).waitFor()
  await until(()=>region.locator('.browser-tab[data-active] .mantine-Button-label').textContent(),title)
}
async function native(js){
  return app.evaluate(({BrowserWindow},js)=>{
    const view=BrowserWindow.getAllWindows()[0].contentView.children.find(c=>c.webContents)
    return view.webContents.executeJavaScript(js)
  },js)
}
async function pageMenus(host){
  await app.evaluate(({Menu,shell})=>{
    const popup=Menu.prototype.popup
    globalThis.menuProbe={shown:false}
    shell.openExternal=async url=>{globalThis.menuProbe.external=url}
    Menu.prototype.popup=function(options){
      const probe=globalThis.menuProbe
      probe.menu=this
      // Exercise the actual native popup once. Invoke its items directly for the remaining assertions.
      if(probe.shown)return
      this.once('menu-will-show',()=>{probe.shown=true;setTimeout(()=>this.closePopup(options.window),180)})
      this.once('menu-will-close',()=>{probe.closed=true})
      return popup.call(this,options)
    }
  })
  const click=id=>app.evaluate((_,id)=>{
    const item=globalThis.menuProbe.menu.getMenuItemById(id)
    if(!item?.enabled)throw Error('Missing or disabled menu command '+id)
    item.click()
  },id)
  const items=()=>app.evaluate(()=>globalThis.menuProbe.menu?.items.map(i=>[i.id,i.enabled,i.checked])??[])
  async function context(selector){
    await app.evaluate(async ({BrowserWindow},selector)=>{
      globalThis.menuProbe.menu=null
      const wc=BrowserWindow.getAllWindows()[0].contentView.children.find(c=>c.webContents).webContents
      const point=await wc.executeJavaScript('(()=>{const b=document.querySelector('+JSON.stringify(selector)+').getBoundingClientRect();return {x:Math.round(b.left+9),y:Math.round(b.top+9)}})()')
      wc.focus()
      wc.sendInputEvent({type:'mouseMove',...point})
      for(const type of ['mouseDown','mouseUp'])wc.sendInputEvent({type,button:'right',clickCount:1,...point})
    },selector)
    await until(async()=>(await items()).length>0,true)
    return Object.fromEntries((await items()).filter(([id])=>id).map(([id,enabled,checked])=>[id,{enabled,checked}]))
  }
  await native('document.body.insertAdjacentHTML("beforeend",\'<input value="hello"><img src="/image.svg"><input type="password">\')')
  const field=await context('input')
  await until(()=>app.evaluate(()=>!!globalThis.menuProbe.closed),true)
  for(const id of ['back','forward','reload','hardReload','external','cut','copy','paste','pastePlain','selectAll','spellcheck'])assert.ok(field[id],id)
  assert.ok(field.back.enabled&&!field.forward.enabled&&field.spellcheck.checked)
  if(process.platform!=='darwin')assert.ok(field.languages?.enabled)
  await click('spellcheck')
  assert.equal((await context('input')).spellcheck.checked,false)
  await click('spellcheck')
  await context('input')
  await click('selectAll')
  await until(()=>native('document.querySelector("input").selectionEnd-document.querySelector("input").selectionStart'),5)
  assert.equal((await context('[type=password]')).spellcheck,undefined)
  const image=await context('img')
  assert.ok(image.copyImage.enabled&&image.openImage.enabled&&image.copyImageAddress.enabled&&image.saveImage.enabled)
  const link=await context('a')
  assert.ok(link.openLink.enabled&&link.copyLink.enabled&&!link.paste)
  await click('external')
  assert.equal(await app.evaluate(()=>globalThis.menuProbe.external),'http://'+host+'/two')
  const count=()=>requests.filter(path=>path==='/two').length
  const before=count()
  await click('hardReload')
  await until(count,before+1)
  await until(()=>native('document.readyState'),'complete')
  await click('hardReload')
  await delay(250)
  assert.equal(count(),before+1,'A stale menu must not act on a reloaded document')
  await button('Меню браузера').click()
  await until(async()=>(await items()).some(([id])=>id==='history'),true)
  await click('back')
  await until(()=>address.inputValue(),'http://'+host+'/one')
  await until(()=>native('document.title'),'Site /one')
  assert.ok((await context('h1')).forward.enabled)
  await click('forward')
  await until(()=>address.inputValue(),'http://'+host+'/two')
  await until(()=>native('document.title'),'Site /two')
  await button('Меню браузера').click()
  await until(async()=>(await items()).some(([id])=>id==='history'),true)
  await click('find')
  const search=region.getByRole('textbox',{name:'Найти на странице'})
  await search.waitFor()
  await search.press('Escape')
  console.log('Native page menu, edit, spellcheck, image, link, reload, stale command and toolbar menu OK')
}
async function main(){
  root=await mkdtemp(join(tmpdir(),'pipa-browser-workspace-'))
  await mkdir(join(root,'project'))
  await writeFile(join(root,'project','my page.html'),'<title>Project</title><script src="./page.js"></script>')
  await writeFile(join(root,'project','page.js'),'document.title="Project loaded"')
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const host='127.0.0.1:'+server.address().port
  await start()
  await button('Открыть папку',page).click()
  await button('Новый чат',page).click()
  await openBrowser('Чат 1')
  await visit(host+'/one','Site /one')
  await native('const link=document.createElement("a");link.href="/link";link.target="_blank";document.body.append(link);link.click()')
  await button('Site /link').waitFor()
  await button('Закрыть вкладку «Site /link»').click()
  await until(()=>address.inputValue(),'http://'+host+'/one')
  await visit(host+'/two','Site /two')
  await pageMenus(host)
  await app.evaluate(({BrowserWindow})=>{
    const wc=BrowserWindow.getAllWindows()[0].contentView.children.find(c=>c.webContents).webContents
    wc.focus()
    for(const type of ['keyDown','keyUp'])wc.sendInputEvent({type,keyCode:'F',modifiers:['control']})
  })
  const find=region.getByRole('textbox',{name:'Найти на странице'})
  await find.fill('alpha')
  await region.getByText('1 / 2',{exact:true}).waitFor()
  await find.press('Enter')
  await region.getByText('2 / 2',{exact:true}).waitFor()
  await find.press('Escape')
  await address.press('Control+h')
  await until(()=>region.locator('.browser-visit').count(),3)
  await button('Закрыть панель').click()
  await button('Настройки страницы').click()
  await button('Увеличить').click()
  await button('110%').click()
  await button('100%').waitFor()
  const viewport=region.getByRole('combobox',{name:'Размер экрана'})
  await viewport.selectOption('phone')
  await until(()=>native('window.innerWidth'),390)
  await until(()=>native('navigator.maxTouchPoints'),5)
  await viewport.selectOption('tablet')
  await until(()=>native('window.innerWidth'),768)
  await viewport.selectOption('desktop')
  await until(()=>native('window.innerWidth'),1280)
  await viewport.selectOption('auto')
  await native('localStorage.setItem("key","present")')
  await button('Данные сайта').click()
  await button('Удалить данные').click()
  await region.getByText('Данные сайта удалены.').waitFor()
  await until(()=>native('localStorage.getItem("key")'),null)
  await native('document.querySelector("a").click()')
  await region.getByText('Сохранено · test.txt').waitFor()
  assert.equal(await readFile(join(root,'test.txt'),'utf8'),'downloaded')
  await app.evaluate(({dialog})=>{dialog.showSaveDialogSync=()=>undefined})
  await native('document.querySelector("a").click()')
  await region.getByText('Загрузка отменена · test.txt').waitFor()
  await until(()=>address.inputValue(),'http://'+host+'/two')
  await address.press('Control+t')
  await until(()=>address.inputValue(),'')
  await button('Настройки страницы').click()
  await button('HTML проекта').click()
  await button('Project loaded').waitFor()
  assert.match(await address.inputValue(),/^pipa-project:\/\/[^/]+\/my%20page.html$/)
  await address.press('Control+w')
  await until(()=>address.inputValue(),'http://'+host+'/two')
  await address.press('Control+Shift+t')
  await button('Project loaded').waitFor()
  await address.press('Control+Shift+Tab')
  await until(()=>address.inputValue(),'http://'+host+'/two')
  await button('Новый чат',page).click()
  await openBrowser('Чат 2')
  await until(()=>address.inputValue(),'')
  await visit(host+'/other','Site /other')
  await address.press('Control+t')
  await until(()=>address.inputValue(),'')
  await visit(host+'/active','Site /active')
  await app.close()
  app=null
  requests.length=0
  await start()
  await button('Чат 2',page).click()
  await openBrowser('Чат 2')
  await until(()=>address.inputValue(),'http://'+host+'/active')
  await until(()=>requests.includes('/active'),true)
  assert.ok(!requests.includes('/other'))
  await button('Site /other').click()
  await until(()=>requests.includes('/other'),true)
  await button('Чат 1',page).click()
  await openBrowser('Чат 1')
  await until(()=>address.inputValue(),'http://'+host+'/two')
  await until(()=>requests.includes('/two'),true)
  assert.equal(await region.locator('.browser-tab').count(),2)
  await address.press('Alt+ArrowLeft')
  await until(()=>address.inputValue(),'http://'+host+'/one')
  await button('Project loaded').click()
  await until(()=>native('document.title'),'Project loaded')
  await address.press('Control+h')
  await button('Очистить список').click()
  await until(()=>region.locator('.browser-visit').count(),0)
  assert.deepEqual(errors,[])
  console.log('PASS browser workspace: search, history, viewport, zoom, storage, download, HTML assets, reopen, per-chat restart and lazy tabs')
}
main().catch(async error=>{
  console.error(error,errors)
  if(page&&!page.isClosed())console.error((await page.locator('body').innerText()).slice(-900))
  process.exitCode=1
}).finally(async()=>{
  if(app)await app.close()
  server.close()
  server.closeAllConnections()
  if(root)await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:200})
})
