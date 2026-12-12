/** Browser QA entry. No copy of the controls: serve exact renderer TS, type-stripped only.
 * Test fixtures supply synthetic captures and an in-memory submit callback, not an Electron app. */
import {createServer} from 'node:http'
import {posix} from 'node:path'
import {spawnSync} from 'node:child_process'
import {createHash,randomBytes} from 'node:crypto'
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {stripTypeScriptTypes} from 'node:module'
import {fileURLToPath} from 'node:url'
import {inspectProtectedDocument,maskCss} from '../apps/desktop/main/browser-protection.ts'
import {browserDocumentCode} from '../apps/desktop/main/browser-document.ts'
const base='/'+randomBytes(12).toString('hex')+'/'
const root=fileURLToPath(new URL('../',import.meta.url))
const routes=new Map()
function route(path,body,content='text/html'){routes.set(base+path,[body,content+'; charset=utf-8'])}
const dom='apps/desktop/renderer/',contracts='packages/contracts/'
for(const path of [dom+'ui/execution-overview',dom+'ui/annotation-editor',
  ...['browser','browser-picker','chat-rewind','files','capture-status'].map(m=>contracts+m)]){
  route(path,stripTypeScriptTypes(readFileSync(root+path+'.ts','utf8')),'text/javascript')
}
const css=['orca-tokens-r6','ui/surfaces','ui/observation','browser-selection'].map(f=>readFileSync(root+dom+f+'.css','utf8')).join('\n')
route('controls.css',css,'text/css')
route('',`<!doctype html><html lang="ru"><meta charset="utf-8">
<title>Pi Pa R10 · Проверка компонентов</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="controls.css">
<style>
*{box-sizing:border-box}body{margin:0;padding:24px;color:var(--text);background:var(--background);font:14px/1.5 system-ui,sans-serif}
main{max-width:1070px;margin:auto}header{display:flex;gap:12px;flex-wrap:wrap;align-items:center;margin-bottom:20px}
header b{margin-right:auto}header small{display:block;color:var(--muted);font-weight:400}
a{color:var(--pipa-unread)}section#components{display:grid;grid-template-columns:minmax(0,1.3fr) minmax(0,1fr);gap:30px}
#editor{position:relative;min-height:685px;overflow:hidden;border:1px solid var(--pipa-popover-border);border-radius:14px}
h2{font-size:.77rem;letter-spacing:.04em;font-weight:600;color:var(--muted);margin:0 0 8px}
#slot{padding:10px;border:1px solid var(--pipa-popover-border);border-radius:14px}
aside>div+div{margin-top:16px}
#tools{display:flex;align-items:center;gap:9px;flex-wrap:wrap}output{color:var(--muted)}
main.narrow #components{grid-template-columns:repeat(2,minmax(0,285px))}
@media(max-width:750px){section#components,main.narrow #components{grid-template-columns:minmax(0,1fr)}}
</style><main><header><b>Pi Pa R10 · Проверка компонентов<small>Тестовые данные и кадр, без оболочки Electron</small></b>
<a href="probe">Страница с iframe</a><button type="button" class="pp-button" id="theme">Светлая тема</button>
<button type="button" class="pp-button" id="width">285 px</button></header>
<section id="components"><aside><h2>ЛЕНТА · ПОВТОРНЫЕ СОБЫТИЯ</h2><div id="slot"></div>
<div id="tools"><button id="stream" class="pp-button">Поток</button><button id="stop" class="pp-button">Стоп</button><button id="finish" class="pp-button">Ответ</button></div>
<div><output id="report"></output></div><div><output id="action"></output></div>
</aside><div><h2>ВЫБОР НА СНИМКЕ</h2><div id="editor"></div></div></section>
</main><script type="module" src="check.js"></script></html>`)
route('check.js',`import {mountExecutionOverview,turnEvidence,visibleEvents} from './apps/desktop/renderer/ui/execution-overview'
import {mountAnnotationEditor} from './apps/desktop/renderer/ui/annotation-editor'
const $=q=>document.querySelector(q)
const feed=[]
let seq=1
for(const [id,name] of ['browser_tabs','browser_snapshot','browser_screenshot'].entries()){
  feed.push({seq:seq++,kind:'thinking',stage:'start',occurredAt:1764586835000+id*6000},
    {seq:seq++,kind:'thinking',stage:'end',durationMs:1135+id*440},
    {seq:seq++,kind:'tool',tool:{id,name,status:'running'}},{seq:seq++,kind:'tool',tool:{id,name,status:'succeeded'}},
    {seq:seq++,kind:'usage',input:1850+id*110,output:21+id*10,cacheRead:20+id*5,cacheWrite:0})
}
feed.push({seq:seq++,kind:'thinking',stage:'start',occurredAt:1764586858000})
const turn=status=>({id:'test',status,text:status==='succeeded'?'OK':'',
  feed:status==='succeeded'?[...feed,{seq:seq++,kind:'text',start:0,end:2}]:feed})
const card=mountExecutionOverview($('#slot'),turnEvidence(turn('succeeded')),'ru')
for(const [button,status] of [['stream','running'],['stop','cancelled'],['finish','succeeded']]){
  $('#'+button).onclick=()=>card.update(turnEvidence(turn(status)),'ru')
}
const meta=v=>v.kind==='thinking'||v.kind==='usage'
$('#report').textContent=feed.filter(meta).length+' служебных записей → '+visibleEvents(turn('succeeded')).filter(meta).length+' строка. Все вызовы остаются в ленте.'
$('#theme').onclick=()=>{
  const light=document.documentElement.dataset.mantineColorScheme!=='light'
  document.documentElement.dataset.mantineColorScheme=light?'light':'dark'
  $('#theme').textContent=light?'Тёмная тема':'Светлая тема'
}
$('#width').onclick=()=>{$('#width').textContent=$('main').classList.toggle('narrow')?'Обычная ширина':'285 px'}
const canvas=document.createElement('canvas')
canvas.width=800;canvas.height=420
const g=canvas.getContext('2d')
g.fillStyle='#f7f8fb';g.fillRect(0,0,800,420)
g.fillStyle='#223449';g.font='600 35px sans-serif';g.fillText('Галерея',42,68)
g.fillStyle='#6987aa';g.fillRect(41,104,423,239)
g.fillStyle='#e3edff';g.beginPath();g.arc(335,165,32,0,Math.PI*2);g.fill()
g.fillStyle='#405a7a';g.beginPath();g.moveTo(41,303);g.lineTo(144,168);g.lineTo(277,290);g.lineTo(365,225);g.lineTo(464,315);g.lineTo(464,343);g.lineTo(41,343);g.fill()
g.fillStyle='#223449';g.font='23px sans-serif';g.fillText('Тестовый кадр',42,378)
g.fillStyle='#5c5c5c';g.fillRect(510,105,250,231)
const frame={width:800,height:420,url:'https://example.org/gallery',
  bytes:new Uint8Array(await (await new Promise(r=>canvas.toBlob(r))).arrayBuffer()),
  targets:[{role:'heading',box:{x:400,y:550,width:2400,height:1440}},{role:'image',box:{x:510,y:2470,width:5300,height:5700}}],
  masks:[{x:6375,y:2500,width:3125,height:5500}]}
mountAnnotationEditor($('#editor'),{frame,locale:'ru',initialNote:'',full:false,
  onNote(){},onCancel(){$('#action').textContent='Отмена (проверка события)'},
  async onAttach(selection,note){$('#action').textContent='Локальный обработчик: '+(selection.kind==='region'?'область':'элемент')+', символов: '+note.length+'. Сообщение не отправлено.'}
})
`,'text/javascript')
route('probe',`<!doctype html><html lang="ru"><meta charset="utf-8"><title>Pi Pa · Проверка документа</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><style>
body{margin:6%;font:16px/1.6 system-ui;color:#17233e}section{display:flex;gap:6%;align-items:center}
h1{font-size:clamp(23px,3vw,56px)}div,iframe{width:44%}iframe{height:170px;border:0;border-radius:12px}
button,a{display:inline-block;padding:8px 12px;border:1px solid #ccc;border-radius:8px;color:#17233e;background:white;margin-right:8px;font:inherit}
output{display:block;margin:20px 0;padding:16px;background:#eef3f8;border-radius:8px}input{display:block}
</style><p>Проверка документа · синтетическая страница, не Electron</p>
<section><div><h1>Заголовок рядом</h1><p>Этот элемент можно выбрать.</p></div>
<iframe title="Безобидная вставка" srcdoc="<body style='background:#ddd8f5;color:#2a214a;text-align:center;padding:32px;font:16px system-ui'>Встроенный блок<br>iframe · без полей</body>"></iframe></section>
<p id="field"></p><button id="normal">Проверить выбор</button><button id="credential">Добавить пустое поле OTP</button>
<a href="./">К компонентам</a><output role="status">Готово к проверке</output>
<script type="module" src="probe.js"></script></html>`)
route('probe.js',`import {maskIntersects} from './packages/contracts/browser-picker'
const inspect=${inspectProtectedDocument.toString()}
const picker=()=>${browserDocumentCode({kind:'picker'})}
const output=document.querySelector('output'),container=document.querySelector('#field')
const tick=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))
async function verify(){
  const style=document.createElement('style');style.textContent=${JSON.stringify(maskCss)}
  document.head.append(style)
  try{
    await tick()
    const plan=inspect(true),targets=picker()
    if(plan.deny){output.textContent='Отказ: '+plan.deny;return}
    const free=targets.filter(t=>!maskIntersects(t.box,plan.masks))
    output.textContent='Масок: '+plan.masks.length+' · Заголовок рядом: '+(free.some(t=>t.role==='heading')?'доступен':'нет')+' · Доступных целей: '+free.length
  }finally{style.remove()}
}
document.querySelector('#normal').onclick=()=>{container.replaceChildren();void verify()}
document.querySelector('#credential').onclick=()=>{
  const input=document.createElement('input');input.autocomplete='one-time-code';input.readOnly=true
  input.placeholder='Пустое тестовое поле';container.replaceChildren(input);void verify()
}
`,'text/javascript')
// Portable HTML contains the same TS modules as the renderer, no network requests or app IPC.
// Imported names are statically bundled from this fixed set; new dependency shapes fail loudly.
function portable(){
  const source=path=>routes.get(base+path)?.[0]
  const order=[contracts+'files',contracts+'chat-rewind',contracts+'browser-picker',contracts+'browser',contracts+'capture-status',
    dom+'ui/execution-overview',dom+'ui/annotation-editor']
  const built=new Set()
  function link(path){
    const value=source(path).replace(/^import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"][ \t]*;?/gm,(_statement,names,request)=>{
      const key=posix.normalize(posix.join(posix.dirname(path),request))
      if(!built.has(key)||!/^[a-zA-Z0-9_,\s]+$/.test(names))throw Error('Missing local dependency for '+path)
      return 'const {'+names+'}=registry['+JSON.stringify(key)+'];'
    })
    if(/^import\s/m.test(value))throw Error('Unsupported runtime import in '+path)
    return value
  }
  let js="const registry=Object.create(null);\n"
  for(const path of order){
    const names=[]
    const body=link(path).replace(/^export\s+(function|const|let|class)\s+(\w+)/gm,(_s,kind,name)=>{names.push(name);return kind+' '+name})
    if(/^export\s/m.test(body))throw Error('Unsupported runtime export in '+path)
    js+='registry['+JSON.stringify(path)+']=(()=>{\n'+body+'\nreturn {'+names.join(',')+'}})();\n'
    built.add(path)
  }
  const main=source('').split('<link rel="stylesheet" href="controls.css">')[1].split('<script type="module"')[0].replace('href="probe"','href="#document"')
  const documentFixture=source('probe').split('</title>')[1].split('<script type="module"')[0].replace('href="./"','href="#components"')
  js+=`addEventListener('hashchange',()=>location.reload())
const probing=location.hash==='#document'
const template=document.querySelector(probing?'#fixture-template':'#components-template')
document.body.append(template.content.cloneNode(true))
if(probing){
${link('probe.js')}
}else{
${link('check.js')}
}
`
  if(/<\/script/i.test(js))throw Error('Invalid script boundary')
  const checked=spawnSync(process.execPath,['--check','--input-type=module'],{input:js,encoding:'utf8'})
  if(checked.status!==0)throw Error(checked.stderr)
  const hash=createHash('sha256').update(js).digest('base64')
  const csp=`default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; frame-src 'self' about:; img-src blob:; base-uri 'none'; form-action 'none'; connect-src 'none'`
  const notices=['orca','opencode'].map(name=>readFileSync(root+'third-party/'+name+'-MIT.txt','utf8')).join('\n')
  const html=`<!doctype html><!-- Third-party notices accompanying these local modules:
${notices}
--><html lang="ru"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Pi Pa R10 · Локальная проверка компонентов</title>
<style>${source('controls.css')}</style></head><body>
<template id="fixture-template">${documentFixture}</template>
<template id="components-template">${main}</template>
<noscript>Для проверки компонентов нужен JavaScript. Стенд не обращается к сети.</noscript>
<script type="module">${js}</script></body></html>`
  const folder=root+'tests/visual/'
  mkdirSync(folder,{recursive:true})
  const file=folder+'Pi-Pa-R10-components.html'
  writeFileSync(file,html)
  console.log('tests/visual/Pi-Pa-R10-components.html · '+Buffer.byteLength(html)+' bytes · '+createHash('sha256').update(html).digest('hex'))
  return file
}
if(process.argv.includes('--export')){
  portable()
  process.exit(0)
}
const server=createServer((req,res)=>{
  const reply=routes.get(req.url)
  if(req.method!=='GET'||!reply||req.headers.host!=='127.0.0.1:'+server.address().port)return res.writeHead(404).end()
  res.writeHead(200,{'Content-Type':reply[1],'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
    'Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-src 'self' about:; img-src blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"})
  res.end(reply[0])
})
server.listen(0,'127.0.0.1',async()=>{
  const origin='http://127.0.0.1:'+server.address().port
  if(!process.argv.includes('--verify-http')){console.log(origin+base);return}
  try{
    for(const [key,[contents,mime]] of routes){
      const res=await fetch(origin+key)
      if(!res.ok||res.headers.get('Content-Type')!==mime||await res.text()!==contents)throw Error('Unexpected response '+key)
    }
    const hidden=await fetch(origin+'/not-available')
    if(hidden.status!==404)throw Error('Unknown resource accepted')
    console.log(routes.size+' allowed local resources; unknown path refused')
  }finally{server.close();server.closeAllConnections()}
})
const timer=setTimeout(()=>server.close(),20*60*1000)
timer.unref()
