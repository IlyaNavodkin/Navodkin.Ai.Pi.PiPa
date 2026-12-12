import {hitTarget,maskIntersects,roleOrder,type ElementRole,type PickFrame,type PickItem,type Selection} from '../../../../packages/contracts/browser-picker'
import {MAX_ANNOTATION_NOTE,type BrowserBounds} from '../../../../packages/contracts/browser'
import {captureIssue,captureText} from '../../../../packages/contracts/capture-status'

type Locale='ru'|'en'
type Point={x:number;y:number}
type Options={
  locale:Locale
  frame:PickFrame
  initialNote:string
  full:boolean
  onNote:(value:string)=>void
  onCancel:()=>void
  onAttach:(selection:Selection,note:string)=>Promise<void>
  onAttachMany?:(items:PickItem[])=>Promise<void>
  remaining?:number
}
export const roleNames:Record<ElementRole,string>={button:'Кнопка',link:'Ссылка',image:'Картинка',heading:'Заголовок',paragraph:'Абзац',table:'Таблица',section:'Раздел',textbox:'Поле ввода',combobox:'Поле со списком'}
const clamp=(v:number,lo:number,hi:number)=>Math.min(Math.max(v,lo),hi)
export function pointerBox(a:Point,b:Point):BrowserBounds{
  return {x:Math.min(a.x,b.x),y:Math.min(a.y,b.y),width:Math.abs(a.x-b.x)+1,height:Math.abs(a.y-b.y)+1}
}
export function moveBox(b:BrowserBounds,dx:number,dy:number,resize:boolean){
  if(resize)return {...b,width:clamp(b.width+dx,1,10000-b.x),height:clamp(b.height+dy,1,10000-b.y)}
  return {...b,x:clamp(b.x+dx,0,10000-b.width),y:clamp(b.y+dy,0,10000-b.height)}
}
export function localizedIssue(error:unknown,locale:Locale){
  const message=error instanceof Error?error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/,''):error
  const code=captureIssue(message)
  if(code==='BRW-309')return locale==='ru'?'Страница изменилась. Выберите элемент ещё раз.':'The page changed. Select the element again.'
  return code?captureText(code,locale):undefined
}
function el<K extends keyof HTMLElementTagNameMap>(tag:K,text?:string,cls?:string){
  const node=document.createElement(tag)
  if(text!==undefined)node.textContent=text
  if(cls)node.className=cls
  return node
}
const ns='http://www.w3.org/2000/svg'
function rect(svg:SVGSVGElement,box:BrowserBounds,style:string){
  const mark=document.createElementNS(ns,'rect')
  mark.setAttribute('class',style)
  mark.setAttribute('vector-effect','non-scaling-stroke')
  writeBox(mark,box)
  svg.append(mark)
  return mark
}
function writeBox(mark:SVGRectElement,b:BrowserBounds){
  for(const key of ['x','y','width','height'] as const)mark.setAttribute(key,String(b[key]))
}
/** One production editor over the frozen viewport. No Electron IPC here: the React boundary
 * owns the exact project, chat and document and validates the reply before adding a draft. */
export function mountAnnotationEditor(host:HTMLElement,options:Options){
  const {frame,locale}=options,ru=locale==='ru'
  const targets=frame.targets,masks=frame.masks??[]
  let full=options.full,busy=false,closed=false,loaded=false
  let remaining=clamp(options.remaining??4,0,4)
  const initial:Selection=targets.length?{kind:'element',index:0}:{kind:'region',box:{x:2000,y:2000,width:6000,height:6000}}
  const items:(PickItem&{missed?:string})[]=[{selection:initial,note:options.initialNote}]
  let current=items[0]
  let drag:{id:number;origin:Point;before:Selection;missed?:string}|undefined,hover=-1
  const box=({selection}:PickItem=current)=>selection.kind==='element'?targets[selection.index].box:selection.box
  const owner=new AbortController(),signal=owner.signal
  const title=ru?'Аннотация к снимку':'Annotate snapshot'
  const section=el('section',undefined,'pp-picker')
  section.setAttribute('aria-label',title)
  const button=(label:string,action:()=>void,cls='pp-button')=>{
    const item=el('button',label,cls)
    item.type='button';item.addEventListener('click',action,{signal})
    return item
  }
  const header=el('div',undefined,'pp-picker-title')
  const cancel=button(ru?'Отмена · Esc':'Cancel · Esc',()=>{if(!busy)options.onCancel()})
  header.append(el('strong',title),cancel)
  const address=new URL(frame.url)
  const source=el('small',(address.protocol==='pipa-project:'?address.pathname:address.hostname)+' · '+frame.width+' × '+frame.height)
  const tabs=el('div',undefined,'pp-segment')
  tabs.setAttribute('role','group');tabs.setAttribute('aria-label',ru?'Способ выделения':'Selection mode')
  function mode(kind:'element'|'region'){
    if(busy||drag||current.selection.kind===kind)return
    if(kind==='element'&&!targets.length)return
    hover=-1
    current.selection=kind==='element'?{kind,index:Number(choices.value)||0}:{kind,box:{...box()}}
    if(current.missed)current.missed=chooseTarget
    update()
  }
  const element=button(ru?'Элемент':'Element',()=>mode('element'),'')
  const area=button(ru?'Область':'Region',()=>mode('region'),'')
  tabs.append(element,area)
  const hint=el('small',undefined,'pp-picker-hint')
  const stage=el('div',undefined,'pp-picker-stage')
  stage.tabIndex=0;stage.setAttribute('role','group')
  const img=el('img')
  img.draggable=false;img.alt=ru?'Снимок вкладки':'Tab snapshot'
  const url=URL.createObjectURL(new Blob([new Uint8Array(frame.bytes)],{type:'image/png'}))
  const svg=document.createElementNS(ns,'svg')
  svg.setAttribute('viewBox','0 0 10000 10000');svg.setAttribute('preserveAspectRatio','none');svg.setAttribute('aria-hidden','true')
  for(const mask of masks)rect(svg,mask,'pp-picker-mask')
  const focus=rect(svg,box(),'pp-picker-frame')
  stage.append(img,svg)
  const choices=el('select')
  choices.setAttribute('aria-label',ru?'Элемент страницы':'Page element')
  targets.forEach((t,i)=>{
    const order=roleOrder(targets,i)
    const suffix=order.total>1?' '+order.ordinal+(ru?' из ':' of ')+order.total:''
    const option=el('option',(i+1)+'. '+(ru?roleNames[t.role]:t.role)+suffix+' · '+Math.round(t.box.x/100)+'%, '+Math.round(t.box.y/100)+'%')
    option.value=String(i)
    choices.append(option)
  })
  choices.addEventListener('change',()=>{
    if(!busy&&choices.value!==''){current.missed=undefined;current.selection={kind:'element',index:Number(choices.value)};hover=-1;update()}
  },{signal})
  const range=el('details')
  range.append(el('summary',ru?'Границы области, %':'Region bounds, %'))
  const controls=(['x','y','width','height'] as const).map(key=>{
    const row=el('label',ru?{x:'Слева',y:'Сверху',width:'Ширина',height:'Высота'}[key]:key,'pp-picker-range')
    const slider=el('input'),value=el('span')
    slider.type='range';slider.min=key==='x'||key==='y'?'0':'1';slider.step='1'
    slider.addEventListener('input',()=>{
      if(!busy){current.missed=undefined;current.selection={kind:'region',box:{...box(),[key]:Number(slider.value)}};update()}
    },{signal})
    row.append(slider,value);range.append(row)
    return (b:BrowserBounds)=>{
      slider.max=String(10000-b[({x:'width',y:'height',width:'x',height:'y'} as const)[key]])
      slider.value=String(b[key]);slider.disabled=busy
      value.textContent=(b[key]/100).toFixed(1)+'%'
    }
  })
  const info=el('small',undefined,'pp-picker-info')
  info.setAttribute('role','status')
  const note=el('textarea')
  note.spellcheck=true;note.rows=3;note.maxLength=MAX_ANNOTATION_NOTE;note.value=options.initialNote
  note.placeholder=ru?'Комментарий к выделению (необязательно)':'Optional comment on this selection'
  note.setAttribute('aria-label',ru?'Замечание':'Note')
  const warning=el('p',undefined,'pp-picker-warning')
  warning.setAttribute('role','alert');warning.hidden=true
  const explain=el('small',options.onAttachMany?
    (ru?'В чате можно выбрать, какие снимки отправить Pi.':'Choose which images to send to Pi in the chat.') :
    (ru?'Pi получит описание выделения и ваш комментарий, если он есть. Изображение останется на устройстве.':'Pi receives the selected subject and optional comment. The image stays on this device.'))
  const submit=button('',()=>void attach())
  const chooseTarget=ru?'Выберите элемент или выделите область.':'Choose an element or draw a region.'
  const strip=el('div',undefined,'pp-picker-strip')
  const numbers=el('div',undefined,'pp-picker-numbers')
  numbers.setAttribute('role','group');numbers.setAttribute('aria-label',ru?'Выделения':'Selections')
  const add=button(ru?'+ Ещё':'+ Add',()=>{
    if(add.disabled||items.length>=remaining)return
    items.push({selection:current.selection,note:'',missed:chooseTarget})
    activate(items.length-1)
    stage.focus()
  },'pp-button pp-picker-add')
  add.setAttribute('aria-label',ru?'Добавить выделение':'Add selection')
  const remove=button(ru?'Удалить':'Remove',()=>{
    if(remove.disabled||items.length<2)return
    const index=items.indexOf(current)
    items.splice(index,1)
    activate(Math.min(index,items.length-1))
    options.onNote(items[0].note)
    slots[items.indexOf(current)].tab.focus()
  })
  remove.setAttribute('aria-label',ru?'Удалить выделение':'Remove selection')
  strip.append(numbers,add,remove)
  function activate(i:number){
    if(busy||drag||!items[i])return
    current=items[i];hover=-1;warning.hidden=true
    note.value=current.note
    update()
  }
  // Keep the numbered buttons stable across edits so keyboard focus doesn't jump.
  const slots=Array.from({length:options.onAttachMany?4:0},(_,i)=>{
    const tab=button(String(i+1),()=>activate(i))
    tab.setAttribute('aria-label',(ru?'Выделение ':'Selection ')+(i+1))
    const frameBox=rect(svg,box(),'pp-picker-saved')
    const pin=el('span',String(i+1),'pp-picker-pin')
    pin.setAttribute('aria-hidden','true')
    stage.append(pin);numbers.append(tab)
    return {tab,frameBox,pin}
  })
  function updateMarks(invalid:number){
    add.disabled=busy||!!drag||!loaded||full||items.length>=remaining||invalid>=0
    remove.disabled=busy||!!drag||items.length===1
    add.title=(ru?'Выбрано ':'Selected ')+items.length+' / '+remaining
    for(const [i,{tab,pin,frameBox}] of slots.entries()){
      const item=items[i],active=item===current
      tab.hidden=!item
      tab.disabled=busy||!!drag
      tab.setAttribute('aria-pressed',String(active))
      pin.hidden=!item||!!item.missed
      frameBox.setAttribute('visibility',pin.hidden||active&&hover<0?'hidden':'visible')
      if(!item)continue
      const b=box(item)
      tab.dataset.blocked=String(item.missed!==chooseTarget&&(!!item.missed||maskIntersects(b,masks)))
      tab.title=item.note.trim()||(item.selection.kind==='region'?(ru?'Область':'Region'):choices.options?.[item.selection.index]?.textContent??'')
      if(!pin.hidden){
        writeBox(frameBox,b)
        pin.dataset.active=String(active)
        pin.style.left='clamp(0px,'+b.x/100+'%,100% - 19px)'
        pin.style.top='clamp(0px,'+b.y/100+'%,100% - 19px)'
      }
    }
  }
  function update(){
    const {selection,missed}=current
    const overLimit=items.length>remaining
    const invalid=items.findIndex(item=>!!item.missed||maskIntersects(box(item),masks))
    if(options.onAttachMany)updateMarks(invalid)
    const b=box(),masked=maskIntersects(b,masks),isArea=selection.kind==='region'
    element.setAttribute('aria-pressed',String(!isArea));area.setAttribute('aria-pressed',String(isArea))
    element.disabled=!targets.length||busy;area.disabled=busy
    note.disabled=cancel.disabled=choices.disabled=busy
    choices.hidden=isArea;range.hidden=!isArea
    if(selection.kind==='element')choices.value=missed?'':String(selection.index)
    else controls.forEach(write=>write(b))
    const instructions=isArea?(ru?'Протяните рамку. Стрелки сдвигают, Shift + стрелки меняют размер.':'Drag a box. Arrows move it, Shift + arrows resize it.'):
      (ru?'Нажмите на элемент или выберите его в списке.':'Click an element or select it from the list.')
    hint.textContent=instructions;stage.setAttribute('aria-label',instructions)
    writeBox(focus,!isArea&&hover>=0?targets[hover].box:b)
    focus.setAttribute('visibility',missed&&hover<0?'hidden':'visible')
    stage.dataset.blocked=String(missed!==chooseTarget&&(masked||!!missed))
    info.dataset.blocked=String((invalid>=0&&missed!==chooseTarget)||full||overLimit)
    // A valid box next to an embed is ready to use. Never ask the user to select it again.
    const percent=(n:number)=>n<100?'<1':String(Math.round(n/100))
    const selectionLabel=isArea?(ru?'Область: ':'Region: ')+percent(b.width)+'% × '+percent(b.height)+'%':
      (ru?'Элемент выбран':'Element selected')
    const message=full||overLimit?(ru?'В черновике недостаточно места для выделений.':'Not enough room for these selections in the draft.'):
      missed?missed:masked?captureText('BRW-314',locale):drag?(ru?'Отпустите, чтобы выбрать область.':'Release to select the region.'):
      invalid>=0?(ru?'Проверьте выделение ':'Review selection ')+(invalid+1):
      (options.onAttachMany?(items.indexOf(current)+1)+' / '+items.length+' · ':'')+selectionLabel+
      (masks.length?(ru?' · Скрыто вставок: ':' · Masked embeds: ')+masks.length:'')
    // Keep the live region quiet while the pointer moves. Announce the final bounds on release.
    info.setAttribute('aria-busy',String(!!drag))
    if(info.textContent!==message)info.textContent=message
    const caption=busy?(ru?'Прикрепляю…':'Attaching…'):(ru?'Прикрепить в чат':'Attach to chat')
    submit.textContent=caption+(!busy&&items.length>1?' · '+items.length:'')
    submit.setAttribute('aria-label',caption)
    submit.disabled=busy||!!drag||!loaded||full||overLimit||invalid>=0
    submit.setAttribute('aria-busy',String(busy))
  }
  async function attach(){
    if(closed||busy||submit.disabled)return
    busy=true;warning.hidden=true;update()
    try{
      if(options.onAttachMany)await options.onAttachMany(items.map(({selection,note})=>({selection,note:note.trim()})))
      else await options.onAttach(current.selection,note.value.trim())
    }
    catch(error){
      if(closed)return
      warning.textContent=localizedIssue(error,locale)??(ru?'Не удалось прикрепить. Проверьте вкладку и выберите фрагмент заново.':'Could not attach. Check the tab and select again.')
      warning.hidden=false
    }finally{if(!closed){busy=false;update()}}
  }
  const point=(e:PointerEvent):Point=>{
    const bounds=stage.getBoundingClientRect()
    return {x:clamp(Math.floor((e.clientX-bounds.left)*10000/bounds.width),0,9999),
      y:clamp(Math.floor((e.clientY-bounds.top)*10000/bounds.height),0,9999)}
  }
  stage.addEventListener('pointerdown',e=>{
    if(!loaded||busy||drag||e.button!==0||!e.isPrimary)return
    const p=point(e)
    if(current.selection.kind==='element'){
      const index=hitTarget(targets,p.x,p.y)
      if(index<0){
        hover=-1;current.missed=maskIntersects({...p,width:1,height:1},masks)?captureText('BRW-314',locale):
          (ru?'Нет элемента в этой точке. Попробуйте «Область».':'No target here. Try Region.')
        update();return
      }
      current.missed=undefined;hover=-1;current.selection={kind:'element',index};update()
    }else{
      stage.setPointerCapture(e.pointerId)
      drag={id:e.pointerId,origin:p,before:current.selection,missed:current.missed}
      current.missed=undefined;current.selection={kind:'region',box:pointerBox(p,p)};update()
    }
  },{signal})
  function move(e:PointerEvent){
    if(!loaded||busy)return
    const p=point(e)
    if(current.selection.kind==='element'){
      const index=hitTarget(targets,p.x,p.y)
      if(index!==hover){hover=index;update()}
    }else if(drag?.id===e.pointerId){
      current.selection={kind:'region',box:pointerBox(drag.origin,p)};update()
    }
  }
  stage.addEventListener('pointermove',move,{signal})
  stage.addEventListener('pointerup',e=>{if(e.pointerId===drag?.id){move(e);drag=undefined;update()}},{signal})
  function cancelDrag(e:PointerEvent){
    if(!drag||drag.id!==e.pointerId)return
    current.selection=drag.before;current.missed=drag.missed;drag=undefined;update()
  }
  stage.addEventListener('pointercancel',cancelDrag,{signal})
  stage.addEventListener('lostpointercapture',cancelDrag,{signal})
  stage.addEventListener('pointerleave',()=>{if(hover>=0){hover=-1;update()}},{signal})
  stage.addEventListener('keydown',e=>{
    if(busy||drag||!['ArrowLeft','ArrowUp','ArrowDown','ArrowRight'].includes(e.key))return
    e.preventDefault();hover=-1;current.missed=undefined
    const d=e.key==='ArrowLeft'||e.key==='ArrowUp'?-1:1
    if(current.selection.kind==='element')current.selection={kind:'element',index:clamp(current.selection.index+d,0,targets.length-1)}
    else{
      const horizontal=e.key==='ArrowLeft'||e.key==='ArrowRight',step=e.altKey?10:100
      current.selection={kind:'region',box:moveBox(box(),horizontal?d*step:0,horizontal?0:d*step,e.shiftKey)}
    }
    update()
  },{signal})
  note.addEventListener('input',()=>{current.note=note.value;if(current===items[0])options.onNote(note.value);update()},{signal})
  note.addEventListener('keydown',e=>{
    if((e.ctrlKey||e.metaKey)&&e.key==='Enter'&&!e.isComposing){e.preventDefault();void attach()}
  },{signal})
  document.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&!e.isComposing&&!busy){e.preventDefault();options.onCancel()}
  },{signal})
  img.addEventListener('load',()=>{
    loaded=img.naturalWidth===frame.width&&img.naturalHeight===frame.height
    if(!loaded){warning.textContent=captureText('BRW-313',locale);warning.hidden=false}
    update()
  },{signal})
  img.addEventListener('error',()=>{warning.textContent=captureText('BRW-312',locale);warning.hidden=false;loaded=false;update()},{signal})
  // The submit action must not cover the explanation or the end of the comment when
  // a narrow inspector scrolls (e.g. all four range controls are expanded).
  const content=el('div',undefined,'pp-picker-scroll')
  content.append(source)
  content.append(tabs,hint,stage,choices,range,info,note)
  section.append(header)
  if(options.onAttachMany)section.append(strip)
  section.append(content,warning,explain,submit)
  host.replaceChildren(section);img.src=url;update();note.focus({preventScroll:true})
  return {
    setFull(value:boolean){full=value;update()},
    setRemaining(value:number){remaining=clamp(value,0,4);update()},
    destroy(){closed=true;owner.abort();URL.revokeObjectURL(url);section.remove()}
  }
}
