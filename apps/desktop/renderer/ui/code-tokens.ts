export type CodePart={kind:'plain'|'keyword'|'string'|'comment'|'number';text:string}
const langs=new Set(['ts','typescript','tsx','js','jsx','javascript','json','py','python','go','rs','rust','sql','sh','bash','zsh','shell','powershell','ps1'])
// No language server, parser plug-ins, HTML or network. Bound work on incomplete streaming snippets.
const words=/\/\/[^\n]*|#[^\n]*|--[^\n]*|"(?:[^"\\\n]|\\.){0,1024}"|'(?:[^'\\\n]|\\.){0,1024}'|`(?:[^`\\\n]|\\.){0,1024}`|\b(?:interface|type|function|def|let|const|var|async|await|return|export|import|from|class|new|public|private|for|in|of|if|else|switch|case|try|catch|raise|throw|while|true|false|null|none|select|where|insert|update|delete|join|group|order|by|go|fn|package|echo|fi|then|done|do|[0-9]+(?:\.[0-9]+)?)\b/gi
export function codeTokens(text:string,language:string|undefined):CodePart[]{
  const lang=(language??'').toLowerCase(),plain:CodePart[]=[{kind:'plain',text}]
  if(!langs.has(lang)||text.length>24_000)return plain
  let index=0
  const out:CodePart[]=[]
  for(const match of text.matchAll(words)){
    if(out.length>=1600)return plain
    const word=match[0],at=match.index??0,c=word[0]
    if(c==='-'&&lang!=='sql'||c==='#'&&!['py','python','ps1','powershell','sh','bash','zsh','shell'].includes(lang))continue
    if(at>index)out.push({kind:'plain',text:text.slice(index,at)})
    const kind=c==='/'||c==='#'||c==='-'?'comment':c==="'"||c==='"'||c==='`'?'string':/^\d/.test(c)?'number':'keyword'
    out.push({kind,text:word});index=at+word.length
  }
  if(text.length>index)out.push({kind:'plain',text:text.slice(index)})
  return out.length?out:plain
}
