/** R12.4. Exercise every diagnostic through the actual Pi tool schema and Electron. */
const assert=require('node:assert/strict')
const {once}=require('node:events')
const {createServer}=require('node:http')
const {mkdtemp,mkdir,rm}=require('node:fs/promises')
const {tmpdir}=require('node:os')
const {join,resolve}=require('node:path')
const {_electron}=require('playwright-core')
const {createPiFixture}=require('../../spikes/pi/r04.cjs')
const repo=resolve(__dirname,'../..')

async function main(){
  const base=await mkdtemp(join(tmpdir(),'pi-pa-diagnostics-')),project=join(base,'project')
  const server=createServer((req,res)=>{
    const path=req.url.split('?')[0]
    if(path==='/ok'||path==='/failure')return res.writeHead(path==='/ok'?200:503,{'X-Fixture':'private-header'}).end('private-body')
    if(path==='/child')return res.end('child frame')
    if(path==='/favicon.ico')return res.writeHead(204).end()
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'})
    res.end(`<!doctype html><html lang="en"><title>Diagnostics</title><h1>Local page</h1>
      <iframe src="/child?private-frame=1"></iframe><input><img>
      <script>
      class HeapFixture{constructor(i){this.index=i}}
      window.items=Array.from({length:64},(_,i)=>new HeapFixture(i))
      window.renderFixture=function renderFixture(){
        performance.mark('begin')
        for(let i=0;i<350;i++)items.push(new HeapFixture(i))
        const until=performance.now()+230
        while(performance.now()<until)window.counter=(window.counter||0)+1
        performance.measure('testWork','begin')
      }
      console.error('fixture error '+location.pathname)
      console.warn('token=private-value')
      Promise.all([fetch('/ok?private-query=1'),fetch('/failure')]).then(()=>document.title='Requests done')
      </script></html>`)
  })
  let provider,app
  try{
    await mkdir(project)
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    const origin='http://127.0.0.1:'+server.address().port
    provider=await createPiFixture(base,{compaction:{enabled:false},toolDefinitions:true})
    app=await _electron.launch({executablePath:require('electron'),cwd:repo,args:[repo],env:{...provider.environment,PIPA_PROFILE_DIR:join(base,'profile')}})
    const page=await require('./russian-window.cjs')(app)
    page.setDefaultTimeout(15000)
    await app.evaluate(({BrowserWindow,dialog},path)=>{
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]})
      BrowserWindow.getAllWindows()[0].setContentSize(1320,840)
    },project)
    const button=name=>page.getByRole('button',{name,exact:true})
    await button('Открыть папку').click()
    await button('Новый чат').click()
    await page.getByRole('heading',{name:'Чат 1',exact:true}).waitFor()
    const prompt=page.getByRole('textbox',{name:'Сообщение для Pi'})
    await prompt.fill('Check the local fixture')
    await button('Отправить').click()
    let index=1,call=await provider.waitFor(1)
    const names=new Set(call.tools.map(t=>t.name))
    const diagnosticNames=new Set()
    async function tool(name,input){
      assert.ok(names.has('browser_'+name),'Missing '+name)
      call.toolCall('diagnostics_'+index,'browser_'+name,input)
      call=await provider.waitFor(++index)
      const text=call.context.findLast(message=>message.role==='tool').text
      assert.doesNotMatch(text,/private-(body|header|query|frame|value)/)
      try{return JSON.parse(text)}catch{assert.fail(name+' returned '+text.slice(0,200))}
    }
    let prior
    for(const mode of ['shared','headless']){
      const url=origin+'/'+mode
      let target
      if(mode==='shared'){
        const {tabId,documentId}=await tool('tabs',{})
        target=(await tool('navigate',{tabId,documentId,url})).nextTarget
      }else{
        const {tabId,documentId}=await tool('headless',{url})
        target={tabId,documentId}
      }
      assert.ok(target?.documentId)
      async function inspect(name,args={}){
        diagnosticNames.add('browser_'+name)
        const result=await tool(name,{...target,...args})
        assert.equal(result.outcome,'applied',mode+'/'+name+': '+JSON.stringify(result).slice(0,300))
        return result
      }
      const log=await inspect('console')
      assert.ok(log.entries.some(e=>e.level==='error'&&e.message==='fixture error /'+mode),JSON.stringify(log))
      assert.ok(!log.entries.some(e=>e.message.includes(mode==='shared'?'/headless':'/shared')))
      const network=await inspect('network_list')
      const ok=network.entries.find(e=>e.url===origin+'/ok')
      assert.equal(ok?.status,200,JSON.stringify(network))
      assert.equal(network.entries.find(e=>e.url===origin+'/failure')?.status,503)
      assert.deepEqual((await inspect('network_get',{id:ok.id})).entry,ok)
      if(prior)assert.equal((await tool('network_get',{...target,id:prior})).outcome,'rejected')
      prior=ok.id
      const {frames}=await inspect('frames')
      assert.equal(frames[0].url,url)
      assert.ok(frames.some(f=>f.parent===0&&f.url===origin+'/child'))
      const perf=await inspect('performance')
      assert.ok(perf.elements>=7&&perf.resourceEntries>=2&&perf.domContentLoadedMs>0)
      const audit=await inspect('audit')
      assert.equal(audit.accessibility.imagesWithoutAlt,1)
      assert.equal(audit.accessibility.unnamedControls.missing,1)
      assert.equal(audit.seo.description,false)
      assert.equal(audit.seo.h1Count,1)
      const first=await inspect('heap_snapshot')
      const summary=await inspect('heap_summary',{id:first.id})
      assert.ok(summary.nodeCount>0&&summary.selfBytes>0)
      const query=await inspect('heap_query',{id:first.id,query:'HeapFixture'})
      assert.equal(query.count,64)
      const object=await inspect('heap_object',{id:first.id,objectId:query.objects[0].objectId})
      assert.deepEqual(object.object,query.objects[0])
      const trace=await inspect('trace_start')
      const cpu=await inspect('cpu_start')
      await app.evaluate(async({webContents},url)=>{
        const wc=webContents.getAllWebContents().find(w=>w.getURL()===url)
        await wc.executeJavaScript('window.renderFixture()')
      },url)
      await inspect('cpu_stop',{id:cpu.id})
      await inspect('trace_stop',{id:trace.id})
      const sampled=await inspect('cpu_analyze',{id:cpu.id})
      assert.ok(sampled.functions.some(f=>f.name==='renderFixture'&&f.samples>0),JSON.stringify(sampled))
      const report=await inspect('trace_analyze',{id:trace.id})
      assert.ok(report.longestTaskMs>=200&&report.events.some(e=>e.type==='measure'&&e.durationMs>=200),JSON.stringify(report))
      const second=await inspect('heap_snapshot')
      const diff=await inspect('heap_compare',{id:first.id,otherId:second.id})
      assert.ok(diff.classes.some(c=>c.name==='HeapFixture'&&c.countDelta===350),JSON.stringify(diff.classes.slice(0,5)))
      if(mode==='shared'){
        const next=(await tool('navigate',{...target,url:origin+'/other'})).nextTarget
        assert.ok(next&&next.documentId!==target.documentId)
        assert.equal((await tool('console',target)).outcome,'rejected')
        assert.equal((await tool('cpu_start',target)).outcome,'rejected')
        assert.equal((await tool('network_get',{...next,id:ok.id})).outcome,'rejected')
        assert.equal((await tool('heap_summary',{...next,id:second.id})).outcome,'rejected')
      }
      console.log(mode,diagnosticNames.size,'diagnostics, CPU samples',sampled.samples,'long task ms',report.longestTaskMs,'heap +350 objects')
    }
    assert.equal(diagnosticNames.size,17)
    call.reply('Diagnostics complete')
    await page.locator('.turn[data-status=succeeded]').getByText('Diagnostics complete').waitFor()
    await page.locator('.pipa-mode-chooser > summary').click()
    await button('Ask').click()
    await page.waitForFunction(()=>document.querySelector('.chat-mode button[aria-pressed="true"]')?.textContent==='Ask')
    await prompt.fill('Ask only')
    await button('Отправить').click()
    const ask=await provider.waitFor(++index)
    assert.ok(!ask.tools.some(t=>t.name.startsWith('browser_')))
    ask.reply('Done')
    await page.locator('.turn[data-status=succeeded]').getByText('Done',{exact:true}).waitFor()
    console.log('Stale targets and Ask isolation passed')
  }finally{
    await app?.close();await provider?.close();server.close();server.closeAllConnections()
    await rm(base,{recursive:true,force:true,maxRetries:5,retryDelay:200})
  }
}
main().catch(e=>{console.error(e);process.exitCode=1})
