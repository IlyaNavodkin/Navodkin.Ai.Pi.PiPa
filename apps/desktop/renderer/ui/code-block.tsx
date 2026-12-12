import {useMemo,useState} from 'react'
import {CopyText} from './copy-text'
import {Icon} from './lucide'
import {codeTokens} from './code-tokens'
import {useInterfaceLocale} from '../locale-provider'
export function CodeBlock({text,language,closed}:{text:string;language?:string;closed:boolean}){
  const {locale}=useInterfaceLocale(),ru=locale==='ru'
  const [wrap,setWrap]=useState(false),[large,setLarge]=useState(false)
  const tokens=useMemo(()=>codeTokens(text,language),[text,language])
  const lines=text.split('\n').length,showMore=lines>15
  return <div className="pipa-code-block pp-source" data-streaming={!closed||undefined} data-wrap={wrap} data-large={large}>
    <div className="pipa-code-toolbar"><span className="pipa-code-language"><Icon name="command" size={14}/>
      {language||(ru?'Код':'Code')} · {lines} {ru?'стр.':'lines'}{!closed?' …':''}</span>
      <button type="button" className="pipa-quiet-action" aria-pressed={wrap} onClick={()=>setWrap(x=>!x)}>{ru?'Перенос':'Wrap'}</button>
      {showMore&&<button type="button" className="pipa-quiet-action" aria-pressed={large} onClick={()=>setLarge(x=>!x)}>{large?(ru?'Сжать':'Shrink'):(ru?'Расширить':'Expand')}</button>}
      <CopyText text={text}/></div>
    <pre tabIndex={0}><code>{tokens.map(({kind,text},i)=>kind==='plain'?text:<span key={i} data-type={kind}>{text}</span>)}</code></pre>
  </div>
}
