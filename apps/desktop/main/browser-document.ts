import type { BrowserInputOperation,BrowserItem } from '../../../packages/contracts/browser'
import type {PageFile} from './browser-files'

export const MAX_SNAPSHOT_ITEMS = 72
export const MAX_SNAPSHOT_NAME = 180
export const BROWSER_WORLD = 1001

type DocumentRequest =
  | {kind:'bounds';snapshotId:string;ref:string;offscreen?:true}
  | { kind: 'snapshot'; snapshotId: string; includeTargets: boolean; find?: string;offscreen?:true }
  | { kind: 'target'; snapshotId: string; ref: string; operation: BrowserInputOperation; focused?: true;offscreen?:true;commit?:true;files?:PageFile[] }
  | { kind: 'annotation' }
  | { kind: 'picker' }


// Electron accepts source text rather than arguments for isolated-world scripts.
// Only this fixed function is executable. Request strings are encoded as JSON data.
export function browserDocumentCode(request: DocumentRequest): string {
  const data = JSON.stringify(JSON.stringify(request))
  return `(${documentOperation.toString()})(JSON.parse(${data}), ${MAX_SNAPSHOT_ITEMS}, ${MAX_SNAPSHOT_NAME})`
}

function documentOperation(request: DocumentRequest, maxItems: number, maxName: number): unknown {
  type Entry = {
    element: HTMLElement
    name: string
    role: 'button' | 'link' | 'textbox' | 'checkbox' | 'combobox' | 'file' | 'dropzone'
    operation: 'click' | 'fill' | 'check' | 'select' | 'upload' | 'drop'
    identity: string
  }
  const registry = globalThis as typeof globalThis & {
    __pipaInputRefs?: { id: string; refs: Map<string, Entry> }
  }
  const blocked = 'script,style,template,noscript,svg,iframe,canvas,[contenteditable],[hidden],[inert],[aria-hidden="true"]'
  const privateContent = `${blocked},form,input,textarea,select,option,output,[role="textbox"],[role="combobox"],[role="password"]`
  const dropZones='[ondrop],[data-dropzone],[aria-dropeffect],[role="button"][aria-label]'
  const interactive = 'a,button,input,textarea,select,option,label,summary,[contenteditable],[role="button"],[role="link"],[role="textbox"],[role="combobox"],[tabindex],'+dropZones
  const body = document.body

  function displayable(element: Element): boolean {
    const style = getComputedStyle(element)
    return style.display !== 'none' && style.visibility === 'visible' && style.opacity !== '0'
  }

  function text(value: string): string {
    return value.replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069\s]+/g, ' ').trim()
  }

  function next(node: Node, root: Node, descend: boolean): Node | null {
    if (descend && node.firstChild) return node.firstChild
    let ancestor: Node | null = node
    while (ancestor !== null && ancestor !== root && !ancestor.nextSibling) ancestor = ancestor.parentNode
    return ancestor === null || ancestor === root ? null : ancestor.nextSibling
  }

  function hitPoint(element: HTMLElement): { x: number; y: number } | null {
    // Custom file controls often display their label instead of the native input.
    if(element instanceof HTMLInputElement&&element.type==='file'&&!element.disabled&&
      (!element.getClientRects().length||!displayable(element))){
      const label=element.labels?.[0]
      return label?.control===element?hitPoint(label):null
    }
    if (!element.isConnected || element.ownerDocument !== document || element.matches(':disabled') ||
        element.closest(`${blocked},[aria-disabled="true"]`) || (!('offscreen' in request&&request.offscreen)&&document.visibilityState !== 'visible')) return null
    for (let ancestor: Element | null = element; ancestor !== null; ancestor = ancestor.parentElement) {
      if (!displayable(ancestor)) return null
    }
    const box = element.getBoundingClientRect()
    const left = Math.max(0, box.left)
    const top = Math.max(0, box.top)
    const right = Math.min(innerWidth, box.right)
    const bottom = Math.min(innerHeight, box.bottom)
    if (left >= right || top >= bottom) return null
    const x = Math.max(Math.ceil(left), Math.floor((left + right) / 2))
    const y = Math.max(Math.ceil(top), Math.floor((top + bottom) / 2))
    if (x >= right || y >= bottom) return null
    const hit = document.elementFromPoint(x, y)
    return hit?.closest(interactive) === element ? { x, y } : null
  }

  function safeLink(raw: string): boolean {
    try {
      const url = new URL(raw, document.baseURI)
      return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password
    } catch {
      return false
    }
  }

  function visibleLabel(root: HTMLElement): string {
    let value = ''
    let node: Node | null = root.firstChild
    for (let visited = 0; node && visited < 180 && value.length <= maxName * 2; visited++) {
      const excluded = node instanceof Element && (node.matches(privateContent) || !displayable(node))
      if (node instanceof Text) value += node.data.slice(0, maxName * 2 + 1 - value.length)
      node = next(node, root, !excluded)
    }
    return node === null && value.length <= maxName * 2 ? value : ''
  }

  function referencedLabel(element: HTMLElement): string {
    const ids = (element.getAttribute('aria-labelledby') ?? '').trim().split(/\s+/, 4)
    return text(ids.map(id => {
      const label = id ? document.getElementById(id) : null
      return label && !label.matches(privateContent) && !label.closest(blocked) && displayable(label) ? visibleLabel(label) : ''
    }).join(' '))
  }

  function describe(element: Element): Entry | null {
    if (!(element instanceof HTMLElement)) return null
    const ariaLabel = element.getAttribute('aria-label')
    if(element instanceof HTMLInputElement&&element.type==='file'){
      const label=element.labels?.[0]
      const name=referencedLabel(element)||text(ariaLabel??'')||(label&&displayable(label)?text(visibleLabel(label)):'')
      const accessible=name||text(element.name||element.id||'Choose file')
      return accessible&&accessible.length<=maxName?{element,name:accessible,role:'file',operation:'upload',identity:'file:'+element.multiple}:null
    }
    if(element.matches(dropZones)&&!element.matches('a,button,input,select,textarea')){
      const name=referencedLabel(element)||text(ariaLabel??'')||text(visibleLabel(element))
      return name&&name.length<=maxName?{element,name,role:'dropzone',operation:'drop',identity:'drop'}:null
    }
    if(element instanceof HTMLSelectElement||element instanceof HTMLInputElement&&element.type==='checkbox'){
      const label=element.labels?.[0]
      const name=referencedLabel(element)||text(ariaLabel??'')||(label&&displayable(label)?text(visibleLabel(label)):'')
      if(!name||name.length>maxName)return null
      if(element instanceof HTMLInputElement)return {element,name,role:'checkbox',operation:'check',identity:'checkbox'}
      if(element.multiple||element.options.length>3200)return null
      return {element,name,role:'combobox',operation:'select',identity:'select'}
    }
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      const type = element instanceof HTMLInputElement ? element.type : 'textarea'
      if (!['text', 'search', 'textarea'].includes(type) || element.readOnly) return null
      const label = element.labels?.[0]
      const visible = label && displayable(label) ? text(visibleLabel(label)) : ''
      const name = referencedLabel(element) || visible || text(ariaLabel ?? element.placeholder)
      const field = `${element.name} ${element.id} ${element.autocomplete} ${ariaLabel ?? ''} ${element.placeholder} ${name}`
      if (!name || name.length > maxName ||
          /password|passphrase|secret|token|one-time-code|otp|webauthn|credit.card|cc-|cvv|парол|секрет|токен/i.test(field)) return null
      return { element, name, role: 'textbox', operation: 'fill', identity: type }
    }
    if (element instanceof HTMLAnchorElement) {
      if (!element.hasAttribute('href') || !safeLink(element.href) ||
          (element.target && element.target !== '_self')) return null
      const name = text(visibleLabel(element)) || text(ariaLabel ?? '')
      return name && name.length <= maxName
        ? { element, name, role: 'link', operation: 'click', identity: element.href }
        : null
    }
    if (!(element instanceof HTMLButtonElement)) return null
    const name = text(visibleLabel(element)) || text(ariaLabel ?? '')
    if (!name || name.length > maxName) return null
    const form = element.form
    if (element.type !== 'submit' || form === null) {
      return { element, name, role: 'button', operation: 'click', identity: element.type }
    }
    const url = element.hasAttribute('formaction') ? element.formAction : form.action
    const target = element.hasAttribute('formtarget') ? element.formTarget : form.target
    if (!safeLink(url) || (target && target !== '_self')) return null
    return {
      element, name, role: 'button', operation: 'click',
      identity: `submit:${element.getAttribute('formmethod') ?? form.method}:${url}`,
    }
  }

  // The operation and visible label must distinguish each target.
  function choiceKey(entry: Entry): string {
    const comparableName = entry.name.normalize('NFKC').replace(/\p{Cf}/gu, '').toLowerCase()
    return `${entry.operation}:${comparableName}`
  }

  function visibleChoices(root: HTMLElement): Map<string, Entry | null> | null {
    const choices = new Map<string, Entry | null>()
    const controls = root.querySelectorAll('input,textarea,a[href],button,select,'+dropZones)
    if (controls.length > 3200) return null
    for (const control of controls) {
      const entry = describe(control)
      if (!entry || !hitPoint(entry.element)) continue
      const key = choiceKey(entry)
      choices.set(key, choices.has(key) ? null : entry)
    }
    return choices
  }

  if (request.kind === 'target'||request.kind==='bounds') {
    const store = registry.__pipaInputRefs
    const entry = store?.id === request.snapshotId ? store.refs.get(request.ref) : undefined
    if (!entry) return 'stale_ref'
    const current = describe(entry.element)
    if(request.kind==='bounds'){
      // A screenshot reads the original DOM node. It needs geometry, not a clickable centre.
      if(!entry.element.isConnected||!current||current.identity!==entry.identity||current.name!==entry.name||
        current.operation!==entry.operation)return 'stale_ref'
      if(!entry.element.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}))return 'hidden'
      const box=entry.element.getBoundingClientRect()
      return {x:box.x+scrollX,y:box.y+scrollY,width:box.width,height:box.height}
    }
    const point = hitPoint(entry.element)
    if (!point) return 'stale_ref'
    const operation = request.operation
    if (!current || current.name !== entry.name || current.operation!==entry.operation ||
        (operation.kind!=='hover'&&operation.kind!=='drop'&&current.operation !== (operation.kind === 'press' ? 'fill' : operation.kind)) ||
        current.identity !== entry.identity || !body ||
        visibleChoices(body)?.get(choiceKey(current))?.element !== entry.element) return 'stale_ref'
    if (operation.kind === 'click'||operation.kind==='hover') return point
    const element = entry.element
    if(operation.kind==='upload'||operation.kind==='drop'){
      if(!request.commit)return point
      if(!request.files?.length)return 'rejected'
      const transfer=new DataTransfer()
      for(const file of request.files){
        const binary=atob(file.data)
        const bytes=new Uint8Array(binary.length)
        for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i)
        transfer.items.add(new File([bytes],file.name,{type:file.mime}))
      }
      if(operation.kind==='upload'){
        if(!(element instanceof HTMLInputElement)||element.type!=='file'||(!element.multiple&&transfer.files.length>1))return 'rejected'
        element.files=transfer.files
        if(element.files.length!==request.files.length)return 'unknown'
        element.dispatchEvent(new Event('input',{bubbles:true,composed:true}))
        element.dispatchEvent(new Event('change',{bubbles:true}))
        return 'applied'
      }
      for(const type of ['dragenter','dragover','drop']){
        if(!element.isConnected)return 'unknown'
        element.dispatchEvent(new DragEvent(type,{bubbles:true,cancelable:true,composed:true,
          clientX:point.x,clientY:point.y,dataTransfer:transfer}))
      }
      return 'applied'
    }
    if(operation.kind==='check'&&element instanceof HTMLInputElement){
      return {...point,matched:!element.indeterminate&&element.checked===operation.checked}
    }
    if(operation.kind==='select'&&element instanceof HTMLSelectElement){
      const options=Array.from(element.options).filter(option=>option.value===operation.value)
      const option=options[0]
      if(options.length!==1||option.matches(':disabled')||option.hidden||option.closest('optgroup[hidden]'))return 'rejected'
      if(!request.commit)return point
      if(!option.selected){
        element.selectedIndex=option.index
        element.dispatchEvent(new Event('input',{bubbles:true,composed:true}))
        element.dispatchEvent(new Event('change',{bubbles:true}))
      }
      return element.isConnected&&option.selected&&element.value===operation.value?'applied':'unknown'
    }
    if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) return 'stale_ref'
    if ((operation.kind === 'press' || request.focused) && document.activeElement !== element) return 'stale_ref'
    if (operation.kind === 'press') return point
    if(operation.kind!=='fill')return 'stale_ref'
    const value = operation.text
    if ((element.maxLength >= 0 && value.length > element.maxLength) || /\r/.test(value) ||
        (element instanceof HTMLInputElement && /\n/.test(value))) return 'rejected'
    if(request.offscreen&&request.focused&&request.commit)element.select()
    return request.focused ? { ...point, allSelected: element.selectionStart === 0 && element.selectionEnd === element.value.length } : point
  }

  if(request.kind==='picker'){
    const list:{role:string;box:{x:number;y:number;width:number;height:number}}[]=[]
    if(!body||!innerWidth||!innerHeight||body.matches(privateContent)||!displayable(body)||document.visibilityState!=='visible')return list
    let current:Node|null=body.firstChild
    for(let n=0;current&&n<1800&&list.length<maxItems;n++){
      const element:Element|null=current instanceof Element?current:null
      const excluded=element&&(element.matches(privateContent)||!displayable(element))
      current=next(current,body,!excluded)
      if(!element||excluded)continue
      const role=element.matches('a[href],[role="link"]')?'link':
        element.matches('button,summary,[role="button"]')?'button':
        element.matches('h1,h2,h3,h4,h5,h6,[role="heading"]')?'heading':
        element.matches('img,[role="img"]')?'image':element.matches('p,blockquote,li,pre')?'paragraph':
        element.matches('section,article')?'section':element.matches('table,[role="table"]')?'table':null
      if(!role)continue
      const rect=element.getBoundingClientRect()
      const l=Math.max(0,rect.left),t=Math.max(0,rect.top),r=Math.min(innerWidth,rect.right),b=Math.min(innerHeight,rect.bottom)
      if(r-l<3||b-t<3||!element.contains(document.elementFromPoint((l+r)/2,(t+b)/2)))continue
      const x=Math.floor(l/innerWidth*10000),y=Math.floor(t/innerHeight*10000)
      list.push({role,box:{x,y,width:Math.ceil(r/innerWidth*10000)-x,height:Math.ceil(b/innerHeight*10000)-y}})
    }
    return list
  }

  if (request.kind === 'annotation') {
    const selection = getSelection()
    if (!body || !selection || selection.rangeCount !== 1 || selection.isCollapsed ||
        document.activeElement?.closest(privateContent)) return ''
    const range = selection.getRangeAt(0)
    const root = range.commonAncestorContainer
    const parent = root instanceof Element ? root : root.parentElement
    if (!parent || !body.contains(parent) || parent.closest(privateContent)) return ''
    for (let ancestor: Element | null = parent; ancestor !== null; ancestor = ancestor.parentElement) {
      if (!displayable(ancestor)) return ''
    }
    let quote = ''
    let node: Node | null = root
    for (let visited = 0; node && visited < 1800; visited++) {
      const intersects = range.intersectsNode(node)
      if (intersects && node instanceof Element && (node.matches(privateContent) || !displayable(node))) return ''
      if (intersects && node instanceof Text && quote.length < 500) {
        const from = node === range.startContainer ? range.startOffset : 0
        const to = Math.min(node === range.endContainer ? range.endOffset : node.length, from + 500 - quote.length)
        quote += node.data.slice(from, to)
      }
      node = next(node, root, intersects)
    }
    return node === null ? text(quote) : ''
  }

  const refs = new Map<string, Entry>()
  registry.__pipaInputRefs = { id: request.snapshotId, refs }
  if (!body || body.matches(privateContent) || document.documentElement.matches(privateContent) ||
      !displayable(body) || !displayable(document.documentElement)) return { items: [], truncated: false }

  // Match before spending the output budget, including for controls past the first 24.
  const needle = request.find && text(request.find).toLowerCase()
  const matches = (name: string) => !needle || name.toLowerCase().includes(needle)
  let truncated = false
  const referenced = new Set<Element>()
  const items: BrowserItem[] = []
  if (request.includeTargets) {
    const choices = visibleChoices(body)
    if (!choices) truncated = true
    for (const entry of choices?.values() ?? []) {
      if (entry === null || !matches(entry.name)) continue
      if (refs.size >= 24) { truncated = true; break }
      const ref = `e${refs.size + 1}`
      refs.set(ref, entry)
      referenced.add(entry.element)
      const item:BrowserItem={role:entry.role,name:entry.name,ref}
      const control=entry.element
      if(control instanceof HTMLInputElement&&control.type==='checkbox'&&!control.indeterminate)item.checked=control.checked
      if(control instanceof HTMLSelectElement){
        const options=Array.from(control.options).filter(o=>!o.hidden&&!o.closest('optgroup[hidden]'))
        item.options=options.filter(o=>o.value.length<=256).slice(0,32).map(o=>({
          label:text(o.label).slice(0,maxName),value:o.value,selected:o.selected,disabled:o.matches(':disabled')
        }))
        if(options.length>item.options.length)item.moreOptions=true
      }
      items.push(item)
    }
  }
  const semantic = 'h1,h2,h3,h4,h5,h6,a,button,summary,th,td,[role="heading"],[role="link"],[role="button"],[role="cell"]'
  let node: Node | null = body.firstChild
  for (let visited = 0; node && visited < 3200 && items.length < maxItems; visited++) {
    const excluded = node instanceof Element && (referenced.has(node) || node.matches(privateContent) || !displayable(node))
    if (node instanceof Text) {
      const limit = needle ? 4096 : maxName * 2
      const value = text(node.data.slice(0, limit))
      if (node.length > limit || (!needle && value.length > maxName)) truncated = true
      const index = needle ? value.toLowerCase().indexOf(needle) : 0
      if (value && index >= 0) {
        const start = Math.max(0, index - Math.floor((maxName - (needle?.length ?? 0)) / 2))
        const name = value.slice(start, start + maxName)
        const parent = node.parentElement?.closest(semantic)
        const ariaRole = parent?.getAttribute('role')
        const tag = parent?.tagName
        const role = ariaRole === 'heading' || ariaRole === 'link' || ariaRole === 'button' || ariaRole === 'cell' ? ariaRole
          : /^H[1-6]$/.test(tag ?? '') ? 'heading'
          : tag === 'A' ? 'link'
          : tag === 'BUTTON' || tag === 'SUMMARY' ? 'button'
          : tag === 'TH' || tag === 'TD' ? 'cell'
          : 'text'
        items.push({ role, name })
      }
    }
    node = next(node, body, !excluded)
  }
  return { items, truncated: truncated || node !== null }
}
