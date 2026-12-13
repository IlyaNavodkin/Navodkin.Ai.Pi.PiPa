const assert=require('node:assert/strict')
const {once}=require('node:events')
const {createServer}=require('node:http')
const {mkdtemp,mkdir,rm,writeFile,readFile}=require('node:fs/promises')
const {createHash}=require('node:crypto')
const {tmpdir}=require('node:os')
const {join,resolve}=require('node:path')
const {_electron}=require('playwright-core')
const {createPiFixture}=require('../../spikes/pi/r04.cjs')
const repo=resolve(__dirname,'../..')
const filesMode=process.argv.includes('--files')
const payload=Buffer.from([0,255,1,2,23,10,13,87])
const sha256=createHash('sha256').update(payload).digest('hex')

const fixture=`<!doctype html><meta charset="utf-8"><title>Controls fixture</title>
  <div id="status">Ready</div>
  <form><label>Name <input id="nameField" value="old"></label>
  <label>Zone <select id="zone"><option value="A">Alpha</option><option value="B">Beta</option>
    <option value="C" disabled>Gamma</option></select></label>
  <label><input id="flag" type="checkbox">Updates</label>
  <label><input id="locked" type="checkbox">Locked</label>
  <button type="button" id="save">Apply</button></form>
  <p id="message"></p>
  <label>Documents <input type="file" id="files" multiple></label>
  <label for="single">Choose report</label><input id="single" type="file" hidden>
  <div data-dropzone aria-label="Drop here" id="drop" style="padding:12px">Drop here</div>
  <a href="/export" download="report.bin">Export</a>
  <p id="receipt"></p>
  <script>
    const receipt=document.querySelector('#receipt')
    window.transfers=[]
    async function record(kind,files){
      const received=await Promise.all(Array.from(files,async file=>[file.name,Array.from(new Uint8Array(await file.arrayBuffer()))]))
      window.transfers.push([kind,received])
      receipt.textContent=kind+' accepted'
    }
    document.querySelector('#files').onchange=event=>record('upload',event.target.files)
    document.querySelector('#drop').ondragover=event=>event.preventDefault()
    document.querySelector('#drop').ondrop=event=>{event.preventDefault();record('drop',event.dataTransfer.files)}
    const saveButton=document.querySelector('#save')
    let changes=0, selects=0, clicks=0
    document.querySelector('#flag').onchange=()=>changes++
    window.lockedClicks=0
    document.querySelector('#locked').onclick=event=>{window.lockedClicks++;event.preventDefault()}
    document.querySelector('#zone').onchange=()=>selects++
    saveButton.onmouseenter=()=>document.querySelector('#status').textContent="Hover confirmed"
    saveButton.onclick=()=>{
      clicks++
      document.querySelector('#message').textContent='Saving'
      setTimeout(()=>document.querySelector('#message').textContent='Saved changes',600)
    }
    window.verify=()=>[document.querySelector('#nameField').value,document.querySelector('#zone').value,
      document.querySelector('#flag').checked,changes,selects,clicks]
  </script>`

async function main(){
  const base=await mkdtemp(join(tmpdir(),'pi-pa-forms-')),project=join(base,'project')
  const server=createServer((req,res)=>{
    if(req.url==='/export')return res.writeHead(200,{'Content-Type':'application/octet-stream',
      'Content-Disposition':'attachment; filename="report.bin"'}).end(payload)
    res.writeHead(200,{'Content-Type':'text/html'}).end(fixture)
  })
  let provider,app
  try{
    await mkdir(project)
    if(filesMode){
      await writeFile(join(project,'sample.bin'),payload)
      await writeFile(join(project,'тест.txt'),'Hello')
      await writeFile(join(project,'large.bin'),Buffer.alloc(5*1024*1024))
    }
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    const origin='http://127.0.0.1:'+server.address().port
    provider=await createPiFixture(base,{compaction:{enabled:false},toolDefinitions:true})
    app=await _electron.launch({executablePath:require('electron'),cwd:repo,args:[repo],env:{...provider.environment,PIPA_PROFILE_DIR:join(base,'profile')}})
    const page=await require('./russian-window.cjs')(app)
    page.setDefaultTimeout(15000)
    await app.evaluate(({BrowserWindow,dialog},path)=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]})
      dialog.showSaveDialogSync=()=>path+'-download.bin'
      BrowserWindow.getAllWindows()[0].setContentSize(1320,840)
    },project)
    const button=name=>page.getByRole('button',{name,exact:true})
    await button('Открыть папку').click()
    await button('Новый чат').click()
    await page.getByRole('heading',{name:'Чат 1',exact:true}).waitFor()
    await page.getByRole('textbox',{name:'Сообщение для Pi'}).fill('Test controls in both pages')
    await button('Отправить').click()
    let index=1,call=await provider.waitFor(1)
    async function tool(name,input){
      call.toolCall('controls_'+index,'browser_'+name,input)
      call=await provider.waitFor(++index)
      const text=call.context.findLast(message=>message.role==='tool').text
      try{return JSON.parse(text)}catch{assert.fail(name+' returned '+text.slice(0,200))}
    }
    const native=async url=>app.evaluate(async({webContents},url)=>{
      const wc=webContents.getAllWebContents().find(w=>w.getURL()===url)
      return wc.executeJavaScript('window.verify()')
    },url)
    let sharedFile
    for(const mode of ['shared','headless']){
      const url=origin+'/'+mode
      let target,pageId
      if(mode==='shared'){
        const {tabId,documentId}=await tool('tabs',{})
        target=(await tool('navigate',{tabId,documentId,url})).nextTarget
      }else{
        const frame=await tool('headless',{url})
        pageId=frame.pageId
        target={tabId:frame.tabId,documentId:frame.documentId}
      }
      assert.ok(target?.documentId)
      async function reference(name,validate){
        const result=await tool('find',{...target,text:name})
        const item=result.items.find(row=>row.name===name&&row.ref)
        assert.ok(item,mode+' missing '+name+' '+JSON.stringify(result))
        validate?.(item)
        return {...target,snapshotId:result.snapshotId,ref:item.ref}
      }
      async function action(name,args,outcome='applied'){
        const result=await tool(name,args)
        assert.equal(result.outcome,outcome,mode+' '+name+' '+JSON.stringify(result))
      }
      if(filesMode){
        const fields=[{type:'text',name:'Name',value:'Тест'},{type:'select',name:'Zone',value:'B'},
          {type:'check',name:'Updates',checked:true}]
        const filled=await tool('fill_form',{...target,fields})
        assert.equal(filled.applied,3,JSON.stringify(filled))
        assert.equal(new Set(filled.results.map(row=>row.actionId)).size,3)
        const partial=await tool('fill_form',{...target,fields:[{...fields[0],value:'Partial'},
          {...fields[1],value:'C'},{...fields[2],checked:false}]})
        assert.deepEqual(partial.results.map(row=>row.outcome),['applied','rejected'])
        assert.equal(partial.remaining,1)
        assert.deepEqual(await native(url),['Partial','B',true,1,1,0])
        const uncertain=await tool('fill_form',{...target,fields:[{type:'check',name:'Locked',checked:true},fields[0]]})
        assert.equal(uncertain.outcome,'unknown')
        assert.equal(uncertain.remaining,1)
        assert.equal((await native(url))[0],'Partial')
        await action('files_upload',{...await reference('Choose report'),paths:['sample.bin','тест.txt']},'rejected')
        await action('files_upload',{...await reference('Choose report'),paths:['large.bin']})
        assert.equal(await app.evaluate(({webContents},url)=>webContents.getAllWebContents()
          .find(w=>w.getURL()===url).executeJavaScript('document.querySelector("#single").files[0].size'),url),5*1024*1024)
        await action('files_upload',{...await reference('Documents'),paths:['large.bin','sample.bin']},'rejected')
        await action('files_upload',{...await reference('Documents'),paths:['sample.bin','тест.txt']})
        assert.ok((await tool('wait',{...target,text:'upload accepted'})).met)
        await action('files_drop',{...await reference('Drop here'),paths:['sample.bin']})
        assert.ok((await tool('wait',{...target,text:'drop accepted'})).met)
        const transfers=await app.evaluate(({webContents},url)=>webContents.getAllWebContents()
          .find(w=>w.getURL()===url).executeJavaScript('window.transfers'),url)
        const binary=['sample.bin',[...payload]]
        assert.deepEqual(transfers,[['upload',[binary,['тест.txt',[...Buffer.from('Hello')]]]],['drop',[binary]]])
        assert.deepEqual((await tool('files_list',target)).files.filter(item=>item.source!=='capture'),[])
        if(sharedFile)await action('files_get',{...target,fileId:sharedFile,path:'foreign.bin'},'rejected')
        await action('click',await reference('Export'))
        let file
        for(let attempt=0;attempt<15;attempt++){
          const listed=await tool('files_list',target)
          file=listed.files.find(item=>item.source!=='capture')
          if(file&&file.status!=='running')break
          await page.waitForTimeout(100)
        }
        assert.equal(file?.status,'completed',JSON.stringify(file))
        assert.equal(file.sha256,sha256)
        assert.equal(file.bytes,payload.length)
        assert.equal(file.path,undefined)
        if(mode==='shared')sharedFile=file.id
        const path=mode+'.bin'
        await action('files_get',{...target,fileId:file.id,path})
        assert.deepEqual(await readFile(join(project,path)),payload)
        await action('files_get',{...target,fileId:file.id,path:'тест.txt'},'rejected')
        assert.equal(await readFile(join(project,'тест.txt'),'utf8'),'Hello')
        console.log('PASS '+mode+' grouped form, partial outcome, upload, drop, download checksum and exclusive copy')
        continue
      }
      await action('fill',{...await reference('Name'),text:''})
      assert.equal((await native(url))[0],'')
      await action('fill',{...await reference('Name'),text:'Pi Па'})
      const first=await reference('Zone',item=>assert.deepEqual(item.options.map(o=>[o.value,o.selected,o.disabled]),
        [['A',true,false],['B',false,false],['C',false,true]]))
      await action('select',{...first,value:'C'},'rejected')
      await action('select',{...await reference('Zone'),value:'B'})
      await action('select',{...first,value:'A'},'stale_ref')
      await action('select',{...await reference('Zone'),value:'B'})
      for(const checked of [false,true]){
        const ref=await reference('Updates',item=>assert.equal(item.checked,checked))
        await action('check',{...ref,checked:true})
      }
      await action('hover',await reference('Apply'))
      assert.equal((await tool('wait',{...target,text:'Hover confirmed',timeoutMs:2000})).met,true)
      assert.deepEqual(await native(url),['Pi Па','B',true,1,1,0])
      const ready=await tool('wait',{...target,text:'Apply'})
      assert.ok(ready.met)
      await action('click',{...target,snapshotId:ready.snapshotId,ref:ready.items.find(row=>row.ref).ref})
      const saved=await tool('wait',{...target,text:'Saved changes',timeoutMs:3000})
      assert.equal(saved.met,true)
      assert.equal((await tool('wait',{...target,text:'Saving',condition:'textGone'})).met,true)
      assert.equal((await tool('wait',{...target,text:'never appears',timeoutMs:220})).met,false)
      if(mode==='headless'){
        const frame=await tool('headless',{pageId,width:800,height:240})
        assert.equal(frame.documentId,target.documentId)
        assert.ok(frame.elements.some(item=>item.name==='Saved changes'))
      }
      await action('check',{...await reference('Locked'),checked:true},'unknown')
      assert.equal(await app.evaluate(({webContents},url)=>webContents.getAllWebContents()
        .find(w=>w.getURL()===url).executeJavaScript('window.lockedClicks'),url),1)
      assert.deepEqual(await native(url),['Pi Па','B',true,1,1,1])
      console.log('PASS '+mode+' form: fill, select, stale ref, repeated check, hover, click, wait and timeout')
    }
    if(!filesMode)assert.deepEqual(await native(origin+'/shared'),['Pi Па','B',true,1,1,1])
    call.reply('Both controls checked')
    await page.getByText('Both controls checked',{exact:true}).waitFor()
    if(filesMode)return
    await page.getByRole('textbox',{name:'Сообщение для Pi'}).fill('Cancel a long wait')
    await button('Отправить').click()
    call=await provider.waitFor(++index)
    const {tabId,documentId}=await tool('tabs',{})
    call.toolCall('cancel_wait','browser_wait',{tabId,documentId,text:'never appears',timeoutMs:30000})
    await page.locator('.pipa-composer-activity').filter({hasText:'browser_wait'}).waitFor()
    await button('Остановить').click()
    await page.locator('.turn[data-status=cancelled]').waitFor()
    assert.equal(provider.count,index)
    console.log('PASS cancellation during browser_wait without resuming the model')
  }finally{
    await app?.close()
    await provider?.close()
    server.close()
    server.closeAllConnections()
    await rm(base,{recursive:true,force:true,maxRetries:5,retryDelay:200})
  }
}
main().catch(error=>{console.error(error);process.exitCode=1})
