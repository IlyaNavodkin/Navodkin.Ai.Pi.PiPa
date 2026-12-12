// Deterministic catalogue delay and failure on the built renderer. No provider or user profile.
if(process.versions.electron){
  const {app,BrowserWindow}=require('electron')
  app.setPath('userData',process.env.PIPA_LOADING_PROFILE)
  app.whenReady().then(()=>{
    const window=new BrowserWindow({width:1920,height:1080})
    return window.loadURL('about:blank')
  })
}else{
  run().catch(e=>{console.error(e);process.exitCode=1})
}

async function run(){
  const assert=require('node:assert/strict')
  const {readFile,mkdtemp,rm}=require('node:fs/promises')
  const {join,resolve}=require('node:path')
  const {pathToFileURL}=require('node:url')
  const {_electron}=require('playwright-core')
  const profile=await mkdtemp(join(require('node:os').tmpdir(),'pi-pa-loading-'))
  let app
  try{
    app=await _electron.launch({executablePath:require('electron'),args:[__filename],
      env:{...process.env,PIPA_LOADING_PROFILE:profile}})
    const page=await app.firstWindow()
    page.setDefaultTimeout(7500)
    const preview=await readFile(resolve('scripts/dev-ui/preview.js'),'utf8')
    await page.addInitScript({content:`document.addEventListener("readystatechange",()=>{
      const __PIPA_PREVIEW_REGION__='RU'
      ${preview}
      for(const chat of chats){
        chat.config=chat.appliedConfig={version:1,model:'demo/preview',thinking:'medium'}
      }
      window.calls=0
      window.piPa.request=async cmd=>{
        if(cmd.type==='pi.models.list'&&++window.calls===1){
          await new Promise((_,reject)=>{window.fail=()=>reject(Error('Catalogue unavailable'))})
        }
        return request(cmd)
      }
    },{once:true})`})
    await page.goto(pathToFileURL(resolve('dist/apps/desktop/renderer/index.html')).href)
    const open=page.locator('.pipa-model-open')
    const form=page.locator('form.chat-settings')
    await open.waitFor()
    assert.equal(await page.evaluate(()=>window.calls),1)
    for(let i=0;i<2;i++){
      await open.click()
      await form.locator('[role=status]').waitFor()
      assert.equal(await form.getAttribute('aria-busy'),'true')
      assert.equal(await form.locator('[role=alert]').count(),0)
      if(!i){await open.click();await form.waitFor({state:'detached'})}
    }
    assert.equal(await page.evaluate(()=>window.calls),1)
    await page.evaluate(()=>window.fail())
    await form.getByRole('alert').waitFor()
    await form.locator('.chat-settings-actions .dock-icon').click()
    await form.locator('[data-level=medium]').waitFor()
    assert.equal(await page.evaluate(()=>window.calls),2)
    assert.equal(await form.locator('[role=alert]').count(),0)
    assert.equal((await form.innerText()).match(/Демо · UI/g)?.length,1)
    console.log('Saved Thinking, delayed catalogue, reopen, explicit retry and single model label OK')
  }finally{
    await app?.close()
    await rm(profile,{recursive:true,force:true,maxRetries:3})
  }
}
