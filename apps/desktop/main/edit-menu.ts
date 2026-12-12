import {Menu,type BrowserWindow,type MenuItemConstructorOptions} from 'electron';
import {editMenuLines} from './edit-menu-policy';

const labels={
  ru:{learn:'Добавить в словарь',undo:'Отменить',redo:'Повторить',cut:'Вырезать',copy:'Копировать',paste:'Вставить',selectAll:'Выделить всё'},
  en:{learn:'Learn Spelling',undo:'Undo',redo:'Redo',cut:'Cut',copy:'Copy',paste:'Paste',selectAll:'Select All'},
};

export function attachEditMenu(window:BrowserWindow,rendererUrl:string,getLocale:()=>keyof typeof labels):void{
  const contents=window.webContents;
  if(process.platform!=='darwin'){
    const available=contents.session.availableSpellCheckerLanguages;
    const languages=['ru','en-US'].filter(language=>available.includes(language));
    if(languages.length)contents.session.setSpellCheckerLanguages(languages);
  }
  contents.on('context-menu',(event,params)=>{
    if(window.isDestroyed()||contents.getURL()!==rendererUrl||params.pageURL!==rendererUrl||
      (params.frameURL!==''&&params.frameURL!==rendererUrl))return;
    if(!params.isEditable&&!params.selectionText&&!params.formControlType)return;
    const copy=labels[getLocale()];
    const template:MenuItemConstructorOptions[]=editMenuLines(params).map(line=>{
      if(line.kind==='separator')return {type:'separator'};
      if(line.kind==='role')return {role:line.role,label:copy[line.role]};
      if(line.kind==='learn')return {label:copy.learn,click:()=>{
        if(!window.isDestroyed()&&contents.getURL()===rendererUrl&&window.isFocused())
          contents.session.addWordToSpellCheckerDictionary(line.word);
      }};
      return {label:line.word.replace(/&/g,'&&'),click:()=>{
        if(!window.isDestroyed()&&contents.getURL()===rendererUrl&&window.isFocused())contents.replaceMisspelling(line.word);
      }};
    });
    if(!template.length)return;
    event.preventDefault();
    Menu.buildFromTemplate(template).popup({window,x:params.x,y:params.y});
  });
}
