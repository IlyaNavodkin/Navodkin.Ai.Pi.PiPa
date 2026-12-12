import type {WebContents} from 'electron'
import type {BrowserObserveRequest} from '../../../packages/contracts/browser'
import {isDiagnosticRequest,type DiagnosticObservation} from '../../../packages/contracts/browser-diagnostics'
import {BROWSER_WORLD} from './browser-document'
import {readBrowserLog} from './browser-diagnostic-log'
import {inspectProfile} from './browser-diagnostic-profile'
import {inspectHeap} from './browser-diagnostic-heap'

// Fixed functions evaluated in the existing isolated world. No model-supplied JS.
function pageTiming(){
  const nav=performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming|undefined
  const resources=performance.getEntriesByType('resource') as PerformanceResourceTiming[]
  const paint=performance.getEntriesByName('first-contentful-paint','paint')[0]
  return {
    domContentLoadedMs:nav?.domContentLoadedEventEnd||null,loadMs:nav?.loadEventEnd||null,
    firstByteMs:nav?.responseStart||null,firstContentfulPaintMs:paint?.startTime??null,
    elements:document.getElementsByTagName('*').length,resourceEntries:resources.length,
    reportedTransferBytes:resources.reduce((n,r)=>n+r.transferSize,0),
    slowestResourceMs:resources.reduce((n,r)=>Math.max(n,r.duration),0)
  }
}
function pageAudit(){
  const count=(selector:string)=>document.querySelectorAll(selector).length
  const missingNames=(selector:string)=>{
    const elements=document.querySelectorAll<HTMLElement>(selector)
    let missing=0
    for(let i=0;i<Math.min(elements.length,2000);i++){
      const e=elements[i]
      if(e.getAttribute('aria-label')?.trim()||e.getAttribute('title')?.trim()||
        e.getAttribute('aria-labelledby')?.split(/\s+/).some(id=>document.getElementById(id)?.textContent?.trim()))continue
      if('labels' in e&&Array.from((e as HTMLInputElement).labels??[]).some(l=>l.textContent?.trim()))continue
      if(e.matches('button,a')&&(e.textContent?.trim()||e.querySelector('img[alt]:not([alt=""])')))continue
      missing++
    }
    return {missing,checked:Math.min(elements.length,2000),truncated:elements.length>2000}
  }
  const meta=(name:string)=>!!document.querySelector<HTMLMetaElement>('meta[name="'+name+'"]')?.content.trim()
  return {
    engine:'dom-checks',scope:'main document, light DOM, heuristic names',
    accessibility:{language:!!document.documentElement.lang.trim(),imagesWithoutAlt:count('img:not([alt])'),
      unnamedControls:missingNames('input:not([type=hidden],[type=submit],[type=reset],[type=button]),textarea,select,button'),
      unnamedLinks:missingNames('a[href]'),framesWithoutTitle:count('iframe:not([title]),iframe[title=""]')},
    seo:{title:!!document.title.trim(),description:meta('description'),h1Count:count('h1'),viewport:meta('viewport')},
    quality:{standardsMode:document.compatMode==='CSS1Compat',brokenImages:Array.from(document.images).filter(img=>img.complete&&!img.naturalWidth).length}
  }
}

function frameTree(wc:WebContents){
  const frames=wc.mainFrame.framesInSubtree
  const visible=frames.slice(0,48)
  return {truncated:frames.length>visible.length,frames:visible.map((frame,index)=>{
    const url=new URL(frame.url||'about:blank')
    const label=url.protocol==='pipa-project:'?'project:'+url.pathname:
      ['http:','https:'].includes(url.protocol)?url.origin+url.pathname:url.protocol
    return {index,parent:frame.parent?visible.indexOf(frame.parent):null,url:label.slice(0,240)}
  })}
}

export async function inspectDocument(wc:WebContents,request:BrowserObserveRequest,valid:()=>boolean):Promise<DiagnosticObservation>{
  const {target,diagnostic,turnId}=request
  if(!turnId||!target||!isDiagnosticRequest(diagnostic))throw Error('Invalid diagnostic request')
  const {op,id}=diagnostic
  const scope=[turnId,target.tabId,target.documentId].join('/')
  const reply=(data:Record<string,unknown>):DiagnosticObservation=>({kind:'diagnostic',op,...target,data})
  const stale={outcome:'rejected',reason:'The page changed. Refresh your browser target.'}
  if(!valid())return reply(stale)
  const recording=op.endsWith('.start')||op.endsWith('.stop')||op==='heap.snapshot'
  const unknown={outcome:'unknown',reason:'Recording not confirmed. Do not retry automatically.'}
  try{
    let data:Record<string,unknown>
    switch(op){
      case 'console':case 'network.list':case 'network.get':
        data=readBrowserLog(wc,op,id)
        break
      case 'frames':data=frameTree(wc);break
      case 'performance':case 'audit':{
        const probe=op==='performance'?pageTiming:pageAudit
        data=await wc.executeJavaScriptInIsolatedWorld(BROWSER_WORLD,[{code:'('+probe.toString()+')()'}])
        break
      }
      default:
        data=op.startsWith('heap.')?await inspectHeap(wc,scope,op,diagnostic,valid):await inspectProfile(wc,scope,op,id,valid)
    }
    if(!valid())return reply(recording?unknown:stale)
    return reply({outcome:'applied',...data})
  }catch{
    return reply(recording?unknown:{outcome:'rejected',reason:'Diagnostic unavailable. Check the current document and result id.'})
  }
}
