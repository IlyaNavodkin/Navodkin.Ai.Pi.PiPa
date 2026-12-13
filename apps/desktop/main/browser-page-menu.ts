// Adapted from OpenCode gui-plugins/src/browser/{page-menu,native-page-menu}.ts.
// Copyright (c) 2025 opencode, MIT. See THIRD_PARTY_NOTICES.md#opencode-mit.
import {Menu,clipboard,shell,dialog,type BrowserWindow,type ContextMenuParams,type MenuItemConstructorOptions as Item,type WebContents} from 'electron'
import {zoomSteps} from '../../../packages/contracts/browser-workspace'
import {browserNavigationUrl} from '../../../packages/contracts/browser'

type Host={
  current:()=>boolean
  manual:()=>void
  navigate:(action:'back'|'forward'|'reload'|'hardReload')=>void
  open:(url:string)=>void
  canOpen:boolean
  canRestore:boolean
  shortcut:(action:'new'|'restore'|'history'|'find'|'zoomIn'|'zoomOut'|'zoomReset')=>void
}

export class BrowserPageMenu {
  #active?:Menu
  close(win:BrowserWindow){
    const active=this.#active
    this.#active=undefined
    if(active&&!win.isDestroyed())active.closePopup(win)
  }

  show(win:BrowserWindow,wc:WebContents,ru:boolean,host:Host,p?:ContextMenuParams){
    this.close(win)
    const page=wc.getURL()
    const frame=p?.frame
    const frameURL=p?.frameURL||p?.pageURL
    const current=()=>!win.isDestroyed()&&!wc.isDestroyed()&&host.current()&&wc.getURL()===page&&
      (!p||p.pageURL===page&&!!frame&&!frame.detached&&!frame.isDestroyed()&&frame.url===frameURL)
    if(!current())return
    const t=(r:string,e:string)=>ru?r:e
    const run=async(action:()=>unknown)=>{
      if(!current())return
      try{
        host.manual()
        await action()
      }catch{
        if(current())dialog.showErrorBox('Pi Pa',t('Не удалось выполнить команду браузера.','Browser command failed.'))
      }
    }
    const item=(id:string,label:string,action:()=>unknown,enabled=true):Item=>({
      id,label,enabled,click:()=>{if(enabled)void run(action)}
    })
    const entries:Item[]=[]
    function group(...items:Item[]){
      if(!items.length)return
      if(entries.length)entries.push({type:'separator'})
      entries.push(...items)
    }
    const external=(url:string)=>shell.openExternal(url)
    const address=browserNavigationUrl(page)?.href
    const history=wc.navigationHistory
    if(!p)group(
      item('new',t('Новая вкладка','New tab'),()=>host.shortcut('new'),host.canOpen),
      item('restore',t('Вернуть закрытую вкладку','Reopen closed tab'),()=>host.shortcut('restore'),host.canRestore&&host.canOpen),
      item('history',t('История','History'),()=>host.shortcut('history')))
    group(
      item('back',t('Назад','Back'),()=>host.navigate('back'),history.canGoBack()),
      item('forward',t('Вперёд','Forward'),()=>host.navigate('forward'),history.canGoForward()),
      item('reload',t('Обновить','Reload'),()=>host.navigate('reload'),!!page),
      item('hardReload',t('Обновить без кеша','Reload without saved files'),()=>host.navigate('hardReload'),!!page))
    group(item('external',t('Открыть в браузере по умолчанию','Open in default browser'),()=>address&&external(address),!!address))
    if(!p){
      group(item('find',t('Найти на странице','Find in page'),()=>host.shortcut('find'),!!page),
        item('copyPage',t('Копировать адрес страницы','Copy page address'),()=>address&&clipboard.writeText(address),!!address))
      const zoom=Math.round(wc.getZoomFactor()*100)
      group(item('zoomIn',t('Увеличить','Zoom in'),()=>host.shortcut('zoomIn'),zoom<zoomSteps[zoomSteps.length-1]),
        item('zoomReset',t('Сбросить масштаб','Reset zoom')+' · '+zoom+'%',()=>host.shortcut('zoomReset'),zoom!==100),
        item('zoomOut',t('Уменьшить','Zoom out'),()=>host.shortcut('zoomOut'),zoom>zoomSteps[0]))
    }else{
      const link=browserNavigationUrl(p.linkURL)?.href
      if(link)group(
        item('openLink',t('Открыть ссылку в новой вкладке','Open link in new tab'),()=>host.open(link),host.canOpen),
        item('externalLink',t('Открыть ссылку во внешнем браузере','Open link in default browser'),()=>external(link)),
        item('copyLink',t('Копировать адрес ссылки','Copy link address'),()=>clipboard.writeText(link)))
      if(p.mediaType==='image'||p.mediaType==='canvas'){
        const src=browserNavigationUrl(p.srcURL)?.href
        const copy=item('copyImage',t('Копировать изображение','Copy image'),()=>wc.copyImageAt(p.x,p.y),p.hasImageContents)
        if(src)group(
          item('openImage',t('Открыть изображение в новой вкладке','Open image in new tab'),()=>host.open(src),host.canOpen),
          item('saveImage',t('Сохранить изображение как…','Save image as…'),()=>wc.downloadURL(src),p.hasImageContents),
          copy,item('copyImageAddress',t('Копировать адрес изображения','Copy image address'),()=>clipboard.writeText(src)))
        else group(copy)
      }
      const flags=p.editFlags
      const copy=item('copy',t('Копировать','Copy'),()=>wc.copy(),flags.canCopy)
      if(p.isEditable){
        const session=wc.session,enabled=session.isSpellCheckerEnabled()
        const spell=p.formControlType!=='input-password'&&p.formControlType!=='input-url'
        if(spell&&enabled&&p.misspelledWord)group(
          ...p.dictionarySuggestions.map((word,i)=>item('suggestion-'+i,word.replace(/&/g,'&&'),()=>wc.replaceMisspelling(word))),
          item('dictionary',t('Добавить в словарь','Learn spelling'),()=>session.addWordToSpellCheckerDictionary(p.misspelledWord)))
        group(item('cut',t('Вырезать','Cut'),()=>wc.cut(),flags.canCut),copy,
          item('paste',t('Вставить','Paste'),()=>wc.paste(),flags.canPaste),
          item('pastePlain',t('Вставить без форматирования','Paste as plain text'),()=>wc.pasteAndMatchStyle(),flags.canPaste),
          item('selectAll',t('Выделить всё','Select all'),()=>wc.selectAll(),flags.canSelectAll))
        if(spell){
          const toggle:Item={...item('spellcheck',t('Проверять орфографию','Check spelling'),
            ()=>session.setSpellCheckerEnabled(!session.isSpellCheckerEnabled())),type:'checkbox',checked:enabled}
          const tags=process.platform==='darwin'?[]:session.availableSpellCheckerLanguages
          const selected=tags.length?session.getSpellCheckerLanguages():[]
          const languages=tags.map((tag):Item=>({
            ...item('lang-'+tag,tag,()=>{
              const list=session.getSpellCheckerLanguages()
              const next=list.includes(tag)?list.filter(x=>x!==tag):[...list,tag]
              if(next.length)session.setSpellCheckerLanguages(next)
            },selected.length!==1||selected[0]!==tag),
            type:'checkbox',checked:selected.includes(tag)
          }))
          if(languages.length)group(toggle,{id:'languages',label:t('Языки проверки','Spellcheck languages'),enabled,submenu:languages})
          else group(toggle)
        }
      }else if(p.selectionText)group(copy)
    }
    const menu=Menu.buildFromTemplate(entries)
    this.#active=menu
    menu.popup({window:win,callback:()=>{if(this.#active===menu)this.#active=undefined}})
  }
}
