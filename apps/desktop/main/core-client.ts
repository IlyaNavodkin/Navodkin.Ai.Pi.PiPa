import { fork, type ChildProcess } from 'node:child_process'
import type { CoreRequest, CoreResponse, CoreValue, DesktopEvent, DesktopRequest, DesktopValue, ProfileBackupRequest, ProfileSnapshot, Project } from '../../../packages/contracts'
import type { BrowserInputRequest, BrowserInputResult, BrowserInputScope, BrowserObservation, BrowserObserveReply, BrowserObserveRequest } from '../../../packages/contracts/browser'
import type { ArtifactExportBytesRequest, ArtifactExportContent } from '../../../packages/contracts/artifacts'
import type { TerminalProjectRequest } from '../../../packages/contracts/terminal'

interface PendingRequest {
  resolve: (value: CoreValue) => void
  reject: (error: Error) => void
}

export class CoreClient {
  readonly #child: ChildProcess
  readonly #closed: Promise<void>
  readonly #pending = new Map<string, PendingRequest>()
  readonly #browserInputs = new Map<string, AbortController>()
  readonly #browserAuthority = new Map<string, (allowed: boolean) => void>()
  #nextId = 0
  #failure: Error | undefined
  readonly #browserObservers=new Map<string,AbortController>()
  #closing = false

  constructor(
    entry: string,
    profile: string,
    onEvent: (event: DesktopEvent) => void,
    onFailure: (message: string) => void,
    observeBrowser: (request:BrowserObserveRequest,signal:AbortSignal) => Promise<BrowserObservation>,
    inputBrowser: (request: BrowserInputRequest, authorize: () => Promise<boolean>, signal: AbortSignal) => Promise<BrowserInputResult>,
    onNotice?:(notice:import('../../../packages/contracts/notices').WorkspaceNotice)=>void,
  ) {
    this.#child = fork(entry, [profile], {
      execPath: process.execPath,
      execArgv: [],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    })
    this.#closed = new Promise((resolve) => {
      this.#child.once('exit', () => resolve())
      this.#child.once('error', () => {
        if (this.#child.pid === undefined) resolve()
      })
    })

    const fail = () => {
      if (this.#failure !== undefined) return
      this.#failure = new Error('Ядро pi-pa остановилось. Перезапустите приложение, чтобы восстановить историю.')
      for (const request of this.#pending.values()) request.reject(this.#failure)
      this.#pending.clear()
      for (const pending of this.#browserInputs.values()) pending.abort()
      for (const pending of this.#browserObservers.values()) pending.abort()
      for (const decide of this.#browserAuthority.values()) decide(false)
      if (!this.#closing) onFailure(this.#failure.message)
    }

    this.#child.on('error', fail)
    this.#child.on('exit', fail)
    this.#child.on('disconnect', fail)
    this.#child.on('message', (message: CoreResponse) => {
      if('notice' in message){onNotice?.(message.notice);return}
      if ('browserInputAuthority' in message) {
        const { actionId, allowed } = message.browserInputAuthority
        this.#browserAuthority.get(actionId)?.(allowed)
        return
      }
      if ('browserInputCancel' in message) {
        const id = message.browserInputCancel
        this.#browserAuthority.get(id)?.(false)
        this.#browserInputs.get(id)?.abort()
        return
      }
      if ('browserInput' in message) {
        const pending = message.browserInput
        const { actionId } = pending
        const controller = new AbortController()
        this.#browserInputs.set(actionId, controller)
        const reply = (result: BrowserInputResult) => {
          this.#browserAuthority.get(actionId)?.(false)
          this.#browserInputs.delete(actionId)
          if (this.#child.connected) this.#child.send({ browserInputResult: result }, () => undefined)
        }
        const authorize = () => new Promise<boolean>(resolve => {
          if (controller.signal.aborted || !this.#child.connected || this.#browserAuthority.has(actionId)) { resolve(false); return }
          const timer = setTimeout(() => this.#browserAuthority.get(actionId)?.(false), 3000)
          this.#browserAuthority.set(actionId, value => {
            clearTimeout(timer)
            this.#browserAuthority.delete(actionId)
            resolve(value && !controller.signal.aborted)
          })
          this.#child.send({ authorizeBrowserInput: actionId }, error => {
            if (error) this.#browserAuthority.get(actionId)?.(false)
          })
        })
        void inputBrowser(pending, authorize, controller.signal).then(reply, () => reply({
          kind: 'input', actionId, outcome: 'unknown', message: 'Не удалось подтвердить исход действия.',
        }))
        return
      }
      if ('browserObserveCancel' in message) {
        this.#browserObservers.get(message.browserObserveCancel)?.abort()
        return
      }
      if ('browserObserve' in message) {
        const {id,request}=message.browserObserve
        const controller=new AbortController()
        this.#browserObservers.set(id,controller)
        void observeBrowser(request,controller.signal).then(
          result=>({ok:true as const,result}),
          error=>({ok:false as const,error:error instanceof Error?error.message:'Браузер недоступен.'}),
        ).then(reply=>{
          if(this.#child.connected&&!controller.signal.aborted)this.#child.send({browserObserveResult:{id,reply}},()=>undefined)
        }).finally(()=>this.#browserObservers.delete(id))
        return
      }
      if ('event' in message) {
        onEvent(message.event)
        return
      }

      const request = this.#pending.get(message.id)
      if (request === undefined) return
      this.#pending.delete(message.id)
      if ('error' in message) request.reject(new Error(message.error))
      else request.resolve(message.value)
    })
  }

  reportFault(code:import('../../../packages/contracts/capture-status').CaptureIssue|'BRW-303'|'BRW-304'|'BRW-305'|'APP-002'|'APP-003',projectId?:string){
    if(this.#child.connected&&!this.#closing)this.#child.send({type:'main.fault',code,projectId},()=>undefined)
  }

  setWorkflowBrowserScope(scope: BrowserInputScope | null): void {
    if (!this.#child.connected || this.#closing) return
    this.#child.send({ type: 'workflow-browser-scope', scope }, () => undefined)
  }

  request(request:import('../../../packages/contracts').MarkedSend):Promise<import('../../../packages/contracts').Turn>
  request(request: DesktopRequest): Promise<DesktopValue>
  request(request: ProfileBackupRequest): Promise<ProfileSnapshot>
  request(request: ArtifactExportBytesRequest): Promise<ArtifactExportContent>
  request(request:import('../../../packages/contracts/skill-reveal').SkillRevealRequest):Promise<import('../../../packages/contracts/skill-reveal').SkillRevealPath>;
  request(request:import('../../../packages/contracts/browser-capture').BrowserCaptureRead):Promise<import('../../../packages/contracts/browser-capture').BrowserCaptureContent>;
  request(request: TerminalProjectRequest): Promise<Project>
  request(request: CoreRequest): Promise<CoreValue> {
    if (this.#failure !== undefined) return Promise.reject(this.#failure)
    if (!this.#child.connected || this.#closing) return Promise.reject(new Error('Ядро pi-pa недоступно.'))

    const id = String(++this.#nextId)
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject })
      try {
        this.#child.send({ id, request }, (error) => {
          if (error === null) return
          this.#pending.delete(id)
          reject(new Error('Связь с ядром прервалась. Проверьте историю перед повтором команды.'))
        })
      } catch {
        this.#pending.delete(id)
        reject(new Error('Связь с ядром прервалась. Проверьте историю перед повтором команды.'))
      }
    })
  }

  async close(): Promise<void> {
    if (this.#closing) return this.#closed
    this.#closing = true
    if (this.#child.connected) this.#child.disconnect()
    const killTimer = setTimeout(() => {
      if (this.#child.exitCode === null && this.#child.signalCode === null) this.#child.kill()
    }, 12000)
    try {
      await this.#closed
    } finally {
      clearTimeout(killTimer)
    }
  }
}
