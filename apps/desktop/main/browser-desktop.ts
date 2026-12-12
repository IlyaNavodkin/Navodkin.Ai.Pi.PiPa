import {app,dialog,type BrowserWindow,type Session} from 'electron'
import {basename,extname,relative,sep} from 'node:path'
import {readProjectBytes} from '../../../packages/core/project-files'
import {isProjectFileSegment,isProjectPathShape} from '../../../packages/contracts/files'
import {projectPage} from '../../../packages/contracts/browser-workspace'
import {TabStore} from './browser-history'
import {HeadlessPages} from './browser-headless'
import {BrowserDownloads} from './browser-files'

const types=new Map(Object.entries({
  '.html':'text/html; charset=utf-8','.htm':'text/html; charset=utf-8','.css':'text/css',
  '.js':'text/javascript','.mjs':'text/javascript','.json':'application/json','.svg':'image/svg+xml',
  '.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.avif':'image/avif','.gif':'image/gif',
  '.webp':'image/webp','.ico':'image/x-icon','.woff2':'font/woff2','.woff':'font/woff','.ttf':'font/ttf',
  '.wasm':'application/wasm','.webmanifest':'application/manifest+json'
}))

export class BrowserDesktop {
  readonly headless=new HeadlessPages()
  readonly downloads=new BrowserDownloads()
  constructor(private window:BrowserWindow,readonly root:(id:string)=>Promise<string>){}
  store(projectId:string,chat:string|null){
    return new TabStore(app.getPath('userData'),projectId,chat)
  }
  saveAs(filename:string){
    return dialog.showSaveDialogSync(this.window,{defaultPath:basename(filename)})
  }
  async openHtml(projectId:string){
    const root=await this.root(projectId)
    const result=await dialog.showOpenDialog(this.window,{defaultPath:root,properties:['openFile'],
      filters:[{name:'HTML',extensions:['html','htm']}]})
    if(result.canceled)return
    const path=relative(root,result.filePaths[0]).split(sep)
    if(!isProjectPathShape(path)||!path.every(isProjectFileSegment)||!/[.]html?$/i.test(path.at(-1)!))
      throw Error('Выберите HTML-файл в папке текущего проекта.')
    return 'pipa-project://'+projectId+'/'+path.map(encodeURIComponent).join('/')
  }
  register(session:Session,projectId:string){
    session.protocol.handle('pipa-project',async request=>{
      try{
        const url=projectPage(request.url,projectId)
        if(!url||request.method!=='GET')return new Response(null,{status:403})
        const path=url.pathname.slice(1).split('/').map(decodeURIComponent)
        const mime=types.get(extname(path.at(-1)??'').toLowerCase())
        if(!mime)return new Response(null,{status:415})
        const file=await readProjectBytes(await this.root(projectId),path,16*1024*1024)
        if(file.status==='ok')return new Response(Buffer.from(file.bytes),{headers:{
          'Content-Type':mime,'Cache-Control':'no-store','Cross-Origin-Resource-Policy':'same-origin'
        }})
      }catch{/* Do not expose local paths to page scripts. */}
      return new Response(null,{status:404})
    })
  }
}
