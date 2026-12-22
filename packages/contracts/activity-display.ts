import {isCaptureIssue,type CaptureIssue} from './capture-status.js';
/** Audit values cross stdio only through a small typed vocabulary. No arbitrary strings or raw paths. */
const fileKinds=['ts','tsx','js','mjs','json','md','txt','html','css','yaml','toml','py','rs','go','sql'] as const
const fileNames=['README.md','package.json','tsconfig.json','AGENTS.md','LICENSE','CHANGELOG.md'] as const
const keyNames=['Enter','Escape','ArrowUp','ArrowDown'] as const
export interface ToolFileSummary { kind?:typeof fileKinds[number]; conventionalName?:typeof fileNames[number] }
export interface ToolInputSummary {
  fields:number;
  category?:'file'|'search'|'text_edit'|'browser'|'shell'|'operator'|'delegation'|'external';
  file?:ToolFileSummary;
  offset?:number;
  limit?:number;
  queryChars?:number;
  inputChars?:number;
  replacementChars?:number;
  x?:number;
  y?:number;
  scrollY?:number;
  points?:number;
  key?:typeof keyNames[number];
  protocol?:'http'|'https';
  destination?:'loopback'|'web';
  omitted?:true;
}
export interface ToolOutputSummary {
  parts:number;textParts:number;imageParts:number;
  textChars?:number;
  tabs?:number;
  items?:number;
  width?:number;
  height?:number;
  maskedRegions?:number;
  captureIssue?:CaptureIssue;
  empty?:true;
  omitted?:true;
}
export type ToolFailure='failed'|'stopped'|'not_confirmed'
export type ThinkingStage='start'|'end';
export interface LastInputUsage {modelId:string;tokens:number}
export const piExecutionPhases=['preparing','model','thinking','writing','tool','compacting','retrying','waiting_user','finishing'] as const
export type PiExecutionPhase=typeof piExecutionPhases[number]
export interface PiRetryStatus {attempt:number;maxAttempts:number;delayMs:number}
export interface PiExecutionStatus {
  phase:PiExecutionPhase;
  phaseStartedAt:number;
  lastProgressAt:number;
  retry?:PiRetryStatus;
  slow?:true;
  checking?:true;
}

const count=(n:unknown,max:number):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0&&n<=max;
const record=(x:unknown):x is Record<string,unknown>=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const typed=<const T extends readonly string[]>(list:T,value:unknown):T[number]|undefined=>
  typeof value==='string'?list.find(member=>member===value):undefined;
export function safeEpoch(value:unknown):number|undefined{
  return count(value,8_640_000_000_000_000)&&value>=1_500_000_000_000?value:undefined
}
export function safePiExecutionPhase(value:unknown):PiExecutionPhase|undefined{return typed(piExecutionPhases,value)}
export function safePiRetry(value:unknown):PiRetryStatus|undefined{
  if(record(value)&&count(value.attempt,1000)&&value.attempt>0&&count(value.maxAttempts,1000)&&
    value.maxAttempts>=value.attempt&&count(value.delayMs,Number.MAX_SAFE_INTEGER))
    return {attempt:value.attempt,maxAttempts:value.maxAttempts,delayMs:value.delayMs}
}
export function safePiExecutionStatus(value:unknown):PiExecutionStatus|undefined{
  if(!record(value))return
  const phase=safePiExecutionPhase(value.phase),phaseStartedAt=safeEpoch(value.phaseStartedAt),lastProgressAt=safeEpoch(value.lastProgressAt)
  if(!phase||!phaseStartedAt||!lastProgressAt)return
  const retry=safePiRetry(value.retry)
  return {phase,phaseStartedAt,lastProgressAt,...(retry?{retry}:{}),...(value.slow===true?{slow:true}:{}),
    ...(value.checking===true?{checking:true}:{})}
}
export function safeDuration(value:unknown):number|undefined{
  return count(value,3_600_000)?value:undefined
}
export function safeToolFailure(value:unknown):ToolFailure|undefined{
  return typed(['failed','stopped','not_confirmed'],value)
}
function file(value:unknown):ToolFileSummary|undefined {
  if(!record(value))return
  const kind=typed(fileKinds,value.kind),conventionalName=typed(fileNames,value.conventionalName)
  return kind||conventionalName?{...(kind?{kind}:{}),...(conventionalName?{conventionalName}:{})}:undefined
}
export function safeToolInput(value:unknown):ToolInputSummary|undefined{
  if(!record(value)||!count(value.fields,64))return
  const result:ToolInputSummary={fields:value.fields}
  const category=typed(['file','search','text_edit','browser','shell','operator','delegation','external'],value.category)
  if(category)result.category=category
  const f=file(value.file)
  if(f)result.file=f
  for(const key of ['offset','limit','queryChars','inputChars','replacementChars','x','y','points'] as const){
    const max=key==='points'?32:key==='x'||key==='y'?16383:1048576
    if(count(value[key],max))result[key]=value[key]
  }
  if(typeof value.scrollY==='number'&&Number.isSafeInteger(value.scrollY)&&Math.abs(value.scrollY)<=1200)result.scrollY=value.scrollY
  const key=typed(keyNames,value.key)
  if(key)result.key=key
  const protocol=typed(['http','https'],value.protocol),destination=typed(['loopback','web'],value.destination)
  if(protocol&&destination){result.protocol=protocol;result.destination=destination}
  if(value.omitted===true)result.omitted=true
  return result
}
export function safeToolOutput(value:unknown):ToolOutputSummary|undefined{
  if(!record(value)||!count(value.parts,64)||!count(value.textParts,64)||!count(value.imageParts,64)||value.textParts+value.imageParts>value.parts)return
  const result:ToolOutputSummary={parts:value.parts,textParts:value.textParts,imageParts:value.imageParts};
  for(const key of ['textChars','tabs','items','width','height'] as const){
    const max=key==='tabs'?32:key==='items'?512:key==='textChars'?1048576:16384
    if(count(value[key],max))result[key]=value[key]
  }
  if(isCaptureIssue(value.captureIssue))result.captureIssue=value.captureIssue
  if(count(value.maskedRegions,64)&&value.maskedRegions>0)result.maskedRegions=value.maskedRegions
  if(value.empty===true)result.empty=true
  if(value.omitted===true)result.omitted=true
  return result
}
export function safeInputUsage(value:unknown):LastInputUsage|undefined{
  if(record(value)&&typeof value.modelId==='string'&&value.modelId.length<=300&&/^\S+?\/\S+$/.test(value.modelId)&&count(value.tokens,100_000_000))
    return {modelId:value.modelId,tokens:value.tokens};
}
