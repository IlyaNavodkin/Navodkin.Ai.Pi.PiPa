import {setTimeout as delay} from 'node:timers/promises'
import type {BrowserInputScope} from '../../../packages/contracts/browser'

const same=(a:BrowserInputScope|null,b:BrowserInputScope|null)=>a?.projectId===b?.projectId&&a?.conversationId===b?.conversationId
const key=(scope:BrowserInputScope)=>scope.projectId+'/'+scope.conversationId
/** Renderer selection is only a visibility boundary. The caller still needs a current Core lease. */
export class BrowserOwnerBoot {
  #owner:BrowserInputScope|null=null
  #epoch=0
  #revealed=new Set<string>()
  #opening:string|null=null
  constructor(private readonly timeout=2000){}
  select(owner:BrowserInputScope|null) {
    if(same(owner,this.#owner))return false
    this.#owner=owner
    this.#epoch++
    this.#opening=null
    return true
  }
  seen(scope:BrowserInputScope){
    const id=key(scope)
    if(!this.#revealed.has(id)&&this.#revealed.size>=2048)this.#revealed.delete(this.#revealed.values().next().value!)
    this.#revealed.add(id)
  }
  agrees(scope:BrowserInputScope){return same(this.#owner,scope)}
  async show(scope:BrowserInputScope,signal:AbortSignal,ready:()=>boolean,reveal:(scope:BrowserInputScope)=>void) {
    if(!same(this.#owner,scope)||signal.aborted)throw Error('Браузер этого чата недоступен.')
    if(ready()){this.seen(scope);return}
    const id=key(scope)
    if(this.#revealed.has(id)||this.#opening!==null)throw Error('Откройте браузер текущего чата.')
    const epoch=this.#epoch
    this.#opening=id
    this.seen(scope) // at most one automatic wake; a manual hide/takeover is never undone.
    try {
      reveal({projectId:scope.projectId,conversationId:scope.conversationId})
      const deadline=performance.now()+this.timeout
      while(epoch===this.#epoch&&!signal.aborted){
        if(ready())return
        if(performance.now()>=deadline)break
        await delay(24,undefined,{signal})
      }
      throw Error('Владелец браузера изменился или панель недоступна.')
    } finally {if(epoch===this.#epoch&&this.#opening===id)this.#opening=null}
  }
  reset(){this.select(null)}
}
