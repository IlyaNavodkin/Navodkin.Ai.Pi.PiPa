/** Deterministic DOM boundary double: exercises the production mounts, not Chromium layout. */
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {getEventListeners,setMaxListeners} from 'node:events'
import {mountAnnotationEditor} from '../../apps/desktop/renderer/ui/annotation-editor.ts'
import {mountExecutionOverview,turnEvidence} from '../../apps/desktop/renderer/ui/execution-overview.ts'

class Element extends EventTarget{
  style={}
  constructor(tag){super();this.tag=tag;this.children=[];this.attrs=new Map();this.dataset={};this.text='';this.value='';this.className=''}
  append(...items){for(const node of items){node.parent=this;this.children.push(node)}}
  replaceChildren(...items){this.children=[];this.text='';this.append(...items)}
  remove(){if(this.parent)this.parent.children=this.parent.children.filter(x=>x!==this)}
  setAttribute(key,value){this.attrs.set(key,String(value))}
  getAttribute(key){return this.attrs.get(key)}
  get childElementCount(){return this.children.length}
  set textContent(v){this.text=String(v);this.children=[]}
  get textContent(){return this.text+this.children.map(x=>x.textContent).join(' ')}
  all(){return [this,...this.children.flatMap(n=>n.all())]}
  find(tag,text=''){const x=this.all().find(n=>n.tag===tag&&n.textContent.includes(text));assert.ok(x,'Missing '+tag+' '+text);return x}
  focus(){document.focused=this}
  getBoundingClientRect(){return {left:0,top:0,width:100,height:100}}
  setPointerCapture(id){this.pointer=id}
  fire(type,details={}){this.dispatchEvent(Object.assign(new Event(type,{cancelable:true}),details))}
}
function dom(t){
  const before=globalThis.document,Original=globalThis.AbortController
  globalThis.AbortController=class extends Original{constructor(){super();setMaxListeners(80,this.signal)}}
  globalThis.document=Object.assign(new Element('document'),{createElement:n=>new Element(n),createElementNS:(_,n)=>new Element(n)})
  t.after(()=>{globalThis.AbortController=Original;if(before)globalThis.document=before;else delete globalThis.document})
  return new Element('div')
}

test('real disclosure mount: keyboard-open state survives streaming and stop; usage visible once, never a private replay field',t=>{
  const host=dom(t)
  const feed=[{kind:'thinking',stage:'start',seq:1}]
  const active=turnEvidence({feed,status:'running'})
  const control=mountExecutionOverview(host,active,'ru')
  const details=host.find('details'),summary=host.find('summary')
  details.open=true;details.fire('toggle')
  assert.match(summary.textContent,/Pi размышляет/)
  const usage={kind:'usage',input:12,output:4,cacheRead:2,cacheWrite:1,reasoning:2}
  const stopped=turnEvidence({status:'cancelled',feed:[...feed,{...usage,seq:2},{...usage,input:25,seq:3}],activity:{thinking:'PRIVATE'}})
  control.update(stopped,'ru')
  assert.equal(details.open,true);assert.equal(host.find('summary'),summary)
  assert.match(summary.textContent,/Остановлено/)
  assert.equal(host.all().filter(n=>n.tag==='dl').length,1)
  assert.equal(host.find('dd').textContent,'25')
  assert.doesNotMatch(host.textContent,/PRIVATE|Начато|Событие в|токены размышления/iu)
  control.update(stopped,'en');assert.match(host.textContent,/Stopped/)
  control.destroy();assert.equal(host.children.length,0)
})
test('real annotation mount: never attach previous selection on masked click, drag back into safe area, submit once, cancel and cleanup',async t=>{
  const host=dom(t),calls=[]
  const frame={url:'https://example.org/',width:300,height:180,bytes:new Uint8Array([0]),
    targets:[{role:'heading',box:{x:500,y:500,width:3500,height:1800}}],
    masks:[{x:6000,y:1200,width:3000,height:5000}]}
  let cancelled=0,note=''
  const gate=Promise.withResolvers()
  const controller=mountAnnotationEditor(host,{locale:'ru',frame,initialNote:'',full:false,
    onNote:v=>note=v,onCancel:()=>cancelled++,async onAttach(s,n){calls.push([s,n]);await gate.promise}})
  const img=host.find('img'),stage=img.parent,area=host.find('button','Область')
  const field=host.find('textarea'),submit=host.find('button','Прикрепить')
  assert.equal(document.focused,field)
  assert.equal(field.parent.className,'pp-picker-scroll')
  assert.equal(field.parent.parent,submit.parent)
  assert.equal(submit.parent.children.at(-2).tag,'small')
  Object.assign(img,{naturalWidth:frame.width,naturalHeight:frame.height})
  img.fire('load');field.value='Check spacing';field.fire('input')
  assert.equal(note,field.value);assert.equal(submit.disabled,false)
  const press=(x,y)=>stage.fire('pointerdown',{button:0,isPrimary:true,clientX:x,clientY:y,pointerId:1})
  const release=(x,y)=>stage.fire('pointerup',{clientX:x,clientY:y,pointerId:1})
  press(70,30);assert.ok(submit.disabled);assert.match(host.textContent,/BRW-314/)
  field.fire('keydown',{key:'Enter',ctrlKey:true});assert.equal(calls.length,0)
  press(15,10);assert.ok(!submit.disabled)
  assert.match(host.textContent,/Элемент выбран · Скрыто вставок: 1/);assert.doesNotMatch(host.textContent,/Выберите область рядом/)
  area.fire('click');press(39,10)
  assert.ok(submit.disabled);assert.match(host.textContent,/Отпустите/)
  field.fire('keydown',{key:'Enter',ctrlKey:true});assert.equal(calls.length,0)
  stage.fire('pointermove',{clientX:75,clientY:35,pointerId:1})
  assert.match(host.textContent,/BRW-314/)
  release(75,35)
  assert.equal(submit.disabled,true);assert.equal(stage.dataset.blocked,'true')
  assert.match(host.textContent,/BRW-314/)
  press(37,12);release(10,31);assert.equal(submit.disabled,false)
  assert.match(host.textContent,/Область: 27% × 19% · Скрыто вставок: 1/);assert.doesNotMatch(host.textContent,/BRW-314|Выберите область рядом/)
  stage.fire('keydown',{key:'ArrowRight'});stage.fire('keydown',{key:'ArrowDown',shiftKey:true})
  controller.setFull(true);assert.ok(submit.disabled);controller.setFull(false)
  field.fire('keydown',{key:'Enter',ctrlKey:true});submit.fire('click')
  assert.deepEqual(calls,[[{kind:'region',box:{x:1100,y:1200,width:2701,height:2001}},'Check spacing']])
  document.fire('keydown',{key:'Escape'});assert.equal(cancelled,0)
  gate.resolve();await new Promise(r=>setImmediate(r))
  document.fire('keydown',{key:'Escape'});assert.equal(cancelled,1)
  controller.destroy();assert.equal(getEventListeners(document,'keydown').length,0);assert.equal(host.childElementCount,0)
})
test('one frame supports ordered notes, keyboard editing, cancelled drags, per-item removal and a single batch commit',async t=>{
  const host=dom(t),calls=[]
  const frame={url:'https://example.org/',width:300,height:180,bytes:new Uint8Array([0]),
    targets:[{role:'heading',box:{x:500,y:500,width:3500,height:1800}},
      {role:'button',box:{x:2500,y:5000,width:1500,height:600}}],
    masks:[{x:6000,y:6000,width:2500,height:2000}]}
  const ui=mountAnnotationEditor(host,{locale:'ru',frame,initialNote:'first',full:false,remaining:3,
    onNote:()=>{},onCancel:()=>{},onAttach:async()=>assert.fail('expected a batch'),
    async onAttachMany(items){calls.push(items)}})
  const img=host.find('img'),stage=img.parent,field=host.find('textarea')
  const label=text=>host.all().find(n=>n.getAttribute('aria-label')===text)
  const add=label('Добавить выделение'),remove=label('Удалить выделение'),submit=label('Прикрепить в чат')
  const setNote=value=>{field.value=value;field.fire('input')}
  const select=n=>label('Выделение '+n).fire('click')
  const pointer=(type,x,y)=>stage.fire(type,{button:0,isPrimary:true,clientX:x,clientY:y,pointerId:1})
  const pins=()=>host.all().filter(n=>n.className==='pp-picker-pin'&&!n.hidden).map(n=>n.textContent)
  Object.assign(img,{naturalWidth:frame.width,naturalHeight:frame.height})
  img.fire('load')
  assert.ok(remove.disabled)
  add.fire('click');assert.ok(submit.disabled);assert.equal(document.focused,stage)
  assert.equal(field.value,'')
  stage.fire('keydown',{key:'ArrowRight'})
  setNote('second')
  assert.deepEqual(pins(),['1','2'])
  add.fire('click');assert.ok(add.disabled)
  host.find('button','Область').fire('click')
  pointer('pointerdown',30,20);pointer('pointermove',47,40);pointer('pointercancel',47,40)
  assert.ok(submit.disabled)
  pointer('pointerdown',62,62);pointer('pointerup',67,71)
  select(1);assert.equal(field.value,'first');assert.ok(submit.disabled)
  assert.match(host.textContent,/Проверьте выделение 3/)
  setNote('revised')
  select(3)
  pointer('pointerdown',12,20);pointer('pointerup',42,40)
  setNote('  third  ')
  assert.deepEqual(pins(),['1','2','3'])
  ui.setRemaining(2);assert.ok(submit.disabled)
  select(2);assert.equal(field.value,'second')
  remove.fire('click');assert.deepEqual(pins(),['1','2'])
  assert.equal(field.value,'  third  ');assert.ok(!submit.disabled)
  field.fire('keydown',{ctrlKey:true,key:'Enter'});submit.fire('click')
  assert.deepEqual(calls,[[{selection:{kind:'element',index:0},note:'revised'},
    {selection:{kind:'region',box:{x:1200,y:2000,width:3001,height:2001}},note:'third'}]])
  ui.destroy();assert.equal(getEventListeners(document,'keydown').length,0)
})

test('portable entry is self-contained with an exact CSP script digest and production module markers',()=>{
  const html=readFileSync(new URL('../visual/Pi-Pa-R10-components.html',import.meta.url),'utf8')
  const code=html.match(/<script type="module">([\s\S]+?)<\/script>/)[1]
  assert.ok(html.includes("script-src 'sha256-"+createHash('sha256').update(code).digest('base64')+"'"))
  assert.ok(html.includes("connect-src 'none'"))
  assert.doesNotMatch(html,/<script[^>]+ src=|<link [^>]+href=|<iframe [^>]+ src=/)
  assert.match(code,/function mountAnnotationEditor/);assert.match(code,/function mountExecutionOverview/)
  assert.match(code,/function inspectProtectedDocument/);assert.match(code,/function documentOperation/)
})
