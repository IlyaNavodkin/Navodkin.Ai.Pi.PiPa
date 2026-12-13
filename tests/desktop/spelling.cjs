// Exercise Chromium's native spell check on the current Windows installation.
const assert=require('node:assert/strict')
const {mkdtemp,rm,mkdir}=require('node:fs/promises')
const {tmpdir}=require('node:os')
const {join,resolve}=require('node:path')
const {_electron}=require('playwright-core')
const {createPiFixture}=require('../../spikes/pi/r04.cjs')
async function run(){
  const root=await mkdtemp(join(tmpdir(),'pi-pa-spell-'))
  let app,fixture
  try{
    fixture=await createPiFixture(root)
    const folder=join(root,'project')
    await mkdir(folder)
    const cwd=resolve(__dirname,'../..')
    app=await _electron.launch({executablePath:require('electron'),cwd,args:[cwd],
      env:{...fixture.environment,PIPA_PROFILE_DIR:join(root,'profile')}})
    const page=await require('./russian-window.cjs')(app)
    page.setDefaultTimeout(12000)
    await app.evaluate(({dialog,Menu},folder)=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]})
      Menu.prototype.popup=function(){globalThis.editItems=this.items}
    },folder)
    await page.getByRole('button',{name:'Открыть папку'}).click()
    await page.getByRole('button',{name:'Новый чат'}).click()
    const field=page.locator('.composer textarea').first()
    for(const [word,expected] of [['карпаратив','корпоратив'],['heloo','hello']]){
      await field.fill(word+' · Pi Pa')
      await field.press('End')
      await field.press('Space')
      for(let i=0;i<20;i++){
        await page.waitForTimeout(250)
        await field.click({button:'right',position:{x:22,y:12}})
        const found=await app.evaluate((_,expected)=>{
          const items=globalThis.editItems??[]
          const suggestion=items.find(item=>item.label===expected)
          if(!suggestion||!items.some(item=>item.label==='Добавить в словарь'))return false
          suggestion.click()
          return true
        },expected)
        if(found)break
      }
      await page.waitForFunction(expected=>document.querySelector('.composer textarea').value.trim()===expected,expected+' · Pi Pa')
      assert.equal((await field.inputValue()).trim(),expected+' · Pi Pa')
      console.log(word,'→',expected)
    }
  }finally{
    await app?.close()
    await fixture?.close()
    await rm(root,{recursive:true,force:true,maxRetries:3})
  }
}
run().catch(e=>{console.error(e);process.exitCode=1})
