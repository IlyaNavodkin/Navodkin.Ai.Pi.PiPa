import {captureIssue} from '../../contracts/capture-status.js';
import {safeToolInput,safeToolOutput,type ToolInputSummary,type ToolOutputSummary} from '../../contracts/activity-display.js'
import {browserNavigationUrl} from '../../contracts/browser.js'

const record=(x:unknown):x is Record<string,unknown>=>x!==null&&typeof x==='object'&&!Array.isArray(x)
const bounded=(x:unknown)=>typeof x==='string'?Math.min(x.length,1048576):undefined
function basename(value:unknown){
  if(typeof value!=='string'||value.length>1024||/[:\\]/.test(value)||value.startsWith('/')||value.split('/').includes('..'))return
  const name=value.split('/').at(-1)
  if(!name)return
  return {kind:name.includes('.')?name.split('.').at(-1)?.toLowerCase():undefined,conventionalName:name}
}
export function auditToolInput(name:string,value:unknown):ToolInputSummary|undefined{
  if(!record(value))return
  const fields=Math.min(64,Object.keys(value).length), summary={fields,...(fields?{omitted:true}:{})}
  switch(name){
    case 'read':return safeToolInput({...summary,category:'file',file:basename(value.path),offset:value.offset,limit:value.limit})
    case 'ls':return safeToolInput({...summary,category:'file',limit:value.limit})
    case 'grep':case 'find':
      return safeToolInput({...summary,category:'search',file:basename(value.path),limit:value.limit,queryChars:bounded(value.pattern)})
    case 'write':case 'edit':
      return safeToolInput({...summary,category:'text_edit',file:basename(value.path),
        inputChars:bounded(value.content??value.oldText),replacementChars:bounded(value.newText)})
    case 'powershell':case 'bash':return safeToolInput({...summary,category:'shell',inputChars:bounded(value.command)})
    case 'ask_human':return safeToolInput({...summary,category:'operator',inputChars:bounded(value.question)})
    case 'subagent':return safeToolInput({...summary,category:'delegation',inputChars:bounded(value.task)})
  }
  if(name.startsWith('browser_')){
    const url=browserNavigationUrl(value.url)
    const destination=url?(/^(127\.0\.0\.1|localhost|\[::1\])$/i.test(url.hostname)?'loopback':'web'):undefined
    return safeToolInput({...summary,category:'browser',x:value.x,y:value.y,key:value.key,scrollY:value.deltaY,
      points:Array.isArray(value.points)?value.points.length:undefined,inputChars:bounded(value.text),
      protocol:url?.protocol.slice(0,-1),destination})
  }
  return safeToolInput({...summary,...(name.startsWith('mcp_')?{category:'external'}:{})})
}
export function auditToolOutput(name:string,value:unknown):ToolOutputSummary|undefined{
  if(!record(value)||!Array.isArray(value.content))return
  const visible=value.content.slice(0,64).filter(record),text=visible.filter(v=>v.type==='text'),images=visible.filter(v=>v.type==='image')
  const details=name.startsWith('browser_')&&record(value.details)&&record(value.details.audit)?value.details.audit:undefined
  return safeToolOutput({parts:Math.min(64,value.content.length),textParts:text.length,imageParts:images.length,
    ...(text.length?{textChars:Math.min(1048576,text.reduce((total,v)=>total+(bounded(v.text)??0),0))}:{}),
    ...(name==='browser_screenshot'||name==='browser_headless'?{maskedRegions:details?.maskedRegions,
      captureIssue:value.content.length===1&&text.length===1?captureIssue(text[0].text):undefined}:{}),
    ...(details?{tabs:details.tabs,items:details.items,width:details.width,height:details.height,empty:details.empty}:{}),
    ...(value.content.length?{omitted:true}:{})})
}
