import {isSkillId} from './skills'
export interface SkillRevealCommand {candidateId:string;projectId?:string}
export interface SkillRevealPath {kind:'skill_reveal_path';directory:string}
export type SkillRevealRequest=SkillRevealCommand&{type:'skill.reveal.path'}
export function isSkillReveal(value:unknown):value is SkillRevealCommand{
  if(value===null||typeof value!=='object'||Array.isArray(value))return false;
  const x=value as Record<string,unknown>
  return Object.keys(x).every(key=>key==='candidateId'||key==='projectId')&&isSkillId(x.candidateId)&&
    (x.projectId===undefined||typeof x.projectId==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(x.projectId));
}
export function isSkillRevealRequest(value:unknown):value is SkillRevealRequest{
  if(!value||typeof value!=='object'||!('type'in value))return false
  const {type,...selection}=value
  return type==='skill.reveal.path'&&isSkillReveal(selection)
}
