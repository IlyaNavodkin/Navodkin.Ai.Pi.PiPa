import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {test} from 'node:test'
import {savedTab,TabStore} from '../../apps/desktop/main/browser-history'
import {isBrowserCommand,browserNavigationUrl,isBrowserAnnotation,isBrowserToolInput} from '../../packages/contracts/browser'
import {Store} from '../../packages/core/store'
import {resolveBrowserAddress,projectPage,browserShortcut} from '../../packages/contracts/browser-workspace'
import {parseBrowserLeaseRequest} from '../../packages/core/browser-bridge'

test('form input accepts only explicit states and exact element targets',()=>{
  const target={tabId:randomUUID(),documentId:randomUUID(),snapshotId:randomUUID(),ref:'e1'}
  const valid=(operation:object)=>isBrowserToolInput({type:'input',target,operation})
  for(const op of [{kind:'hover'},{kind:'select',value:''},{kind:'check',checked:false}])assert.ok(valid(op))
  for(const op of [{kind:'hover',x:1},{kind:'select',value:'x'.repeat(257)},{kind:'select',value:1},
    {kind:'check'},{kind:'check',checked:'false'},{kind:'check',checked:true,force:true}])assert.equal(valid(op),false)
})

test('browser transfers require project-relative filenames and a tab-scoped download id',()=>{
  const target={tabId:randomUUID(),documentId:randomUUID()}
  const ref={...target,snapshotId:randomUUID(),ref:'e1'}
  const upload=(paths:unknown)=>isBrowserToolInput({type:'input',target:ref,operation:{kind:'upload',paths}})
  const save=(path:unknown,fileId:string=randomUUID())=>isBrowserToolInput({type:'input',target,operation:{kind:'files-get',fileId,path}})
  assert.ok(upload(['dir/test.txt','файлы\\снимок.png']))
  assert.ok(save('copies/one.bin'))
  for(const path of ['','../outside','x/../../file','/root','C:\\file','dir//file','dir/NUL.txt','a:b',null]){
    assert.equal(upload([path]),false)
    assert.equal(save(path),false)
  }
  assert.equal(save('copy','other'),false)
  assert.equal(upload([]),false)
  assert.equal(upload(Array(9).fill('a')),false)
})

for(const version of [39,40,41])test(`v${version} browser journal preserves unknown outcomes, ordering and workflow index during upgrade`,t=>{
  const root=mkdtempSync(join(tmpdir(),'pipa-browser-upgrade-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const file=join(root,'state.sqlite')
  const old=new Store(file)
  const project=old.project(root,'Test')
  const chat=old.newConversation(project.id)
  const {turn}=old.enqueue(chat.id,'request','hi')
  old.close()
  const actionId=randomUUID(),documentId=randomUUID()
  const db=new DatabaseSync(file)
  try{
    db.exec(`DROP TABLE browser_actions;
      CREATE TABLE browser_actions (
        id TEXT PRIMARY KEY NOT NULL, turn_id TEXT NOT NULL REFERENCES turns(id),
        kind TEXT NOT NULL CHECK (kind IN ('click','fill','press','scroll','click-at','drag','navigate','tab-new','tab-select','tab-close'${version>=40?",'hover','select','check'":""}${version>=41?",'back','forward','reload','stop'":""})),
        document_id TEXT NOT NULL, argument_hash TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending','dispatched','applied','rejected','stale_ref','unknown'))
      );
      CREATE INDEX workflow_effect_browser ON browser_actions(turn_id,state);
      PRAGMA user_version=${version};`)
    db.prepare("INSERT INTO browser_actions(rowid,id,turn_id,kind,document_id,argument_hash,state) VALUES(17,?,?,?,?,'hash','unknown')")
      .run(actionId,turn.id,version===41?'reload':version===40?'check':'click',documentId)
  }finally{db.close()}
  const store=new Store(file)
  try{
    assert.equal(store.browserDispatch(actionId,turn.id),false)
    assert.equal(store.browserOutcome(actionId,'applied'),'unknown')
    assert.equal(store.browserHasUnconfirmedDispatch(turn.id),true)
    const target={tabId:randomUUID(),documentId,snapshotId:randomUUID(),ref:'e1'}
    for(const operation of [{kind:'hover'},{kind:'check',checked:false},{kind:'select',value:'B'}] as const){
      const id=randomUUID()
      store.browserIntent(turn.id,{projectId:project.id,conversationId:chat.id,type:'input',actionId:id,target,operation})
      assert.ok(store.browserDispatch(id,turn.id))
      assert.equal(store.browserOutcome(id,'applied'),'applied')
    }
    for(const kind of ['back','forward','reload','stop'] as const){
      const id=randomUUID()
      store.browserIntent(turn.id,{projectId:project.id,conversationId:chat.id,type:'input',actionId:id,
        target:{tabId:target.tabId,documentId},operation:{kind}})
      assert.ok(store.browserDispatch(id,turn.id))
      assert.equal(store.browserOutcome(id,'applied'),'applied')
    }
  }finally{store.close()}
  const after=new DatabaseSync(file)
  try{
    assert.deepEqual(after.prepare('PRAGMA foreign_key_check').all(),[])
    assert.deepEqual(after.prepare('PRAGMA index_info(workflow_effect_browser)').all().map(row=>row.name),['turn_id','state'])
    assert.deepEqual(after.prepare('SELECT rowid,kind,state FROM browser_actions ORDER BY rowid').all().map(row=>Object.values(row)),
      [[17,version===41?'reload':version===40?'check':'click','unknown'],[18,'hover','applied'],[19,'check','applied'],[20,'select','applied'],
        [21,'back','applied'],[22,'forward','applied'],[23,'reload','applied'],[24,'stop','applied']])
  }finally{after.close()}
})

test('screenshot modes use one exact target and reject mixed parameters',()=>{
  const target={tabId:randomUUID(),documentId:randomUUID()},snapshotId=randomUUID()
  const clip={x:0,y:90,width:100,height:20}
  const wire=(params:object)=>parseBrowserLeaseRequest(Buffer.from(JSON.stringify({
    type:'screenshot',target,token:'A'.repeat(43),captureCallKey:'a'.repeat(64),screenshot:{vision:true,...params}
  })))
  for(const item of [{mode:'viewport'},{mode:'full'},{mode:'region',clip},{mode:'element',selector:'#only'},
    {mode:'element',snapshotId,ref:'e1'}])assert.ok(wire(item))
  for(const item of [{},{mode:'full',clip},{mode:'region',clip:{...clip,width:0}},{mode:'region',clip:{...clip,x:-1}},
    {mode:'viewport',vision:'yes'},{mode:'element',selector:' '},{mode:'element',ref:'e1'},
    {mode:'element',selector:'button',ref:'e1',snapshotId}])assert.equal(wire(item),undefined)
})

test('headless screenshots require a scoped start or page reference and bounded document coordinates',()=>{
  const url='http://localhost:3000/',pageId=randomUUID()
  const wire=(params:object)=>parseBrowserLeaseRequest(Buffer.from(JSON.stringify({
    type:'screenshot',token:'A'.repeat(43),captureCallKey:'a'.repeat(64),headless:{vision:true,...params}
  })))
  assert.ok(wire({url,viewportWidth:3840,viewportHeight:2160}))
  assert.ok(wire({pageId,x:1600,y:1200,width:1600,height:1200}))
  for(const item of [{},{url,pageId},{pageId,viewportWidth:1024},{url:'file:///C:/test.html'},{url,width:0},
    {url,viewportWidth:8000},{url,y:-5},{url,x:0.1},{url,height:1201},{url,delivery:'model'},{url,vision:'yes'}]){
    assert.equal(wire(item),undefined)
  }
})

test('browser address resolves human input without changing the Pi navigation contract',()=>{
  assert.equal(resolveBrowserAddress(' localhost:5173/about '),'http://localhost:5173/about')
  assert.equal(resolveBrowserAddress('127.0.0.1:8080'),'http://127.0.0.1:8080/')
  assert.equal(resolveBrowserAddress('[::1]:5173'),'http://[::1]:5173/')
  assert.equal(resolveBrowserAddress('example.org/docs'),'https://example.org/docs')
  assert.equal(resolveBrowserAddress('to do'),'https://www.google.com/search?q=to%20do')
  for(const raw of ['file:///C:/test.html','javascript:alert(1)','https://me:password@host/','C:\\temp\\file.html','/tmp/x']){
    assert.equal(resolveBrowserAddress(raw),null)
  }
  assert.equal(browserNavigationUrl('localhost:5173'),null)
})

test('stored tab contains bounded GET addresses and titles without Chromium page state',()=>{
  const project=randomUUID()
  const entries=Array.from({length:50},(_,i)=>({title:String(i),url:'https://example.org/'+i,pageState:'form-secret'}))
  entries[31].url='https://me:password@host/'
  const saved=savedTab(entries,33,project)
  assert.ok(saved.entries.length<=32)
  assert.deepEqual(saved.entries[saved.index],{title:'33',url:'https://example.org/33'})
  assert.doesNotMatch(JSON.stringify(saved),/form-secret|password/)
  assert.deepEqual(savedTab(entries,31,project).entries,[])
  assert.notEqual(new TabStore('profile',project,null).file,new TabStore('profile',project,randomUUID()).file)
})

test('preview URLs are scoped to a project, accepted for annotations and excluded from Pi navigation',()=>{
  const projectId=randomUUID(),url='pipa-project://'+projectId+'/index.html'
  const note={projectId,conversationId:randomUUID(),tabId:randomUUID(),documentId:randomUUID(),url,note:'text',title:'Preview'}
  assert.ok(projectPage(url,projectId))
  assert.ok(isBrowserAnnotation(note))
  assert.equal(isBrowserAnnotation({...note,projectId:randomUUID()}),false)
  assert.equal(projectPage(url,randomUUID()),null)
  assert.equal(browserNavigationUrl(url),null)
})

test('native keyboard commands use physical codes for Russian layouts and validate site origin',()=>{
  assert.equal(browserShortcut('а','KeyF',true,false,false),'find')
  assert.equal(browserShortcut('Е','KeyT',true,true,false),'restore')
  assert.equal(browserShortcut('Tab','Tab',true,true,false),'previous')
  assert.equal(browserShortcut('f','KeyF',false,false,false),undefined)
  const projectId=randomUUID()
  assert.ok(isBrowserCommand({type:'site.clear',projectId,origin:'http://localhost:3000'}))
  assert.equal(isBrowserCommand({type:'site.clear',projectId,origin:'http://localhost:3000/a'}),false)
  assert.equal(isBrowserCommand({type:'device',projectId,device:'any'}),false)
  assert.equal(isBrowserCommand({type:'zoom',projectId,percent:-1}),false)
})

test('only bounded integer custom viewport sizes cross the desktop bridge',()=>{
  const projectId=randomUUID(),tabId=randomUUID()
  const valid=(width:unknown,height:unknown)=>isBrowserCommand({type:'device',projectId,tabId,device:{width,height}})
  assert.ok(valid(160,4096))
  for(const n of [0,159,4097,420.3,NaN,'320',undefined]){
    assert.equal(valid(n,800),false)
    assert.equal(valid(600,n),false)
  }
})
