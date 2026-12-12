import {mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {MAX_BROWSER_TABS, browserNavigationUrl} from '../../../packages/contracts/browser'
import {projectPage, type BrowserVisit} from '../../../packages/contracts/browser-workspace'

export type SavedTab = {entries:BrowserVisit[]; index:number}
export type BrowserHistory = {tabs:SavedTab[]; active:number; recent:BrowserVisit[]}

// Never serialize Chromium pageState (it can include form data) or live Pi references.
function visit(item:BrowserVisit, projectId:string):BrowserVisit|null {
  if(typeof item?.url!=='string'||typeof item.title!=='string')return null
  const url=browserNavigationUrl(item.url)??projectPage(item.url,projectId)
  if(!url)return null
  return {url:url.href,title:item.title.slice(0,120)}
}

export function savedTab(entries:BrowserVisit[],index:number,projectId:string):SavedTab {
  if(!Number.isInteger(index)||index<0||index>=entries.length||!visit(entries[index],projectId))
    return {entries:[],index:0}
  const start=Math.max(0, Math.min(index-16,entries.length-32))
  const result:SavedTab={entries:[],index:0}
  for(let i=start;i<Math.min(entries.length,start+32);i++){
    const page=visit(entries[i],projectId)
    if(i===index)result.index=result.entries.length
    if(page)result.entries.push(page)
  }
  return result
}

export class TabStore {
  readonly file:string
  readonly directory:string
  constructor(profile:string,readonly projectId:string,chat:string|null){
    this.directory=join(profile,'browser-tabs')
    const key=createHash('sha256').update(JSON.stringify([projectId,chat])).digest('hex')
    this.file=join(this.directory,key+'.json')
  }
  read():BrowserHistory|undefined{
    let raw:string
    try{raw=readFileSync(this.file,'utf8')}
    catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return;throw e}
    const data:BrowserHistory=JSON.parse(raw)
    if(!Array.isArray(data.tabs)||!Array.isArray(data.recent))throw Error('Invalid browser history')
    const tabs=data.tabs.slice(0,MAX_BROWSER_TABS).map(t=>savedTab(t.entries,t.index,this.projectId))
    const recent=data.recent.slice(0,100).map(t=>visit(t,this.projectId)).filter(t=>t!==null)
    return {tabs,recent,active:Number.isInteger(data.active)&&tabs[data.active]?data.active:0}
  }
  write(history:BrowserHistory){
    mkdirSync(this.directory,{recursive:true})
    writeFileSync(this.file+'.tmp',JSON.stringify(history),{mode:0o600})
    renameSync(this.file+'.tmp',this.file)
  }
}
