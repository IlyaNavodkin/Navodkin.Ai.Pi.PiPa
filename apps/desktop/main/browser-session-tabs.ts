/*
 * OpenCode Desktop routing conventions adapted from anomalyco/opencode@d98c6c183c72d0f9aa66108721b2a27c04936df2,
 * packages/plugin-browser/src/rpc.ts (TabID/TabTarget) and packages/plugin/src/gui/browser.ts (onscreen session).
 * Copyright (c) 2025 opencode, MIT. See THIRD_PARTY_NOTICES.md#opencode-mit.
 */
import type {BrowserInputScope,BrowserTabTarget} from '../../../packages/contracts/browser'

type Owner={projectId:string;conversationId:string|null}
interface SessionTab {id:string;documentId:string}
interface Session<Tab> {id:string;tabs:readonly Tab[];activeTabId:string|null}
const key=(owner:Owner)=>owner.projectId+'/'+(owner.conversationId??'human')

/** Focus describes what is visible, never an implicit source of authority for a page operation. */
export class BrowserSessionTabs<T extends Session<U>,U extends SessionTab>{
  #sessions=new Map<string,T>()
  constructor(private readonly limit=24){}
  resolve(owner:Owner,create:()=>T):T{
    const id=key(owner),cached=this.#sessions.get(id)
    if(cached)return cached
    if(this.#sessions.size>=this.limit)throw Error('Достигнут лимит браузерных сессий.')
    const session=create()
    if(session.id!==owner.projectId)throw Error('Раздел браузера не соответствует проекту.')
    this.#sessions.set(id,session)
    return session
  }
  at(owner:Owner):T|undefined{return this.#sessions.get(key(owner))}
  visible(scope:BrowserInputScope,session:T,tab:U|null,target?:BrowserTabTarget):U|null{
    if(this.at(scope)!==session||session.id!==scope.projectId||!tab||session.activeTabId!==tab.id||!session.tabs.includes(tab))return null
    return target&&(target.tabId!==tab.id||target.documentId!==tab.documentId)?null:tab
  }
  values(){return this.#sessions.values()}
  clear(){this.#sessions.clear()}
}
