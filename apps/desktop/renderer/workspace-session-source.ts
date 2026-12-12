import {useEffect,useRef,useState} from 'react'
import type {WorkflowRunSummary} from '../../../packages/contracts/workflow-run'
import type {HumanQuestion} from '../../../packages/contracts/human-questions'
import type {ShelfEntry,ShelfRequest} from '../../../packages/contracts/workspace-shelf'

const empty={entries:[] as ShelfEntry[],runs:[] as WorkflowRunSummary[],questions:[] as HumanQuestion[]}
export function useWorkspaceSessions(connected:boolean){
  const [state,setState]=useState({...empty,runError:false})
  const [revision,remain]=useState(0)
  const epoch=useRef(0)
  useEffect(()=>{
    if(!connected)return
    let live=true
    let timer:ReturnType<typeof setTimeout>|undefined
    async function read(){
      if(!live)return
      const prior=epoch.current
      if(!document.hidden){
        const [shelf,runs,questions]=await Promise.allSettled([
          window.piPa.request({type:'workspace.shelf.list'}),
          window.piPa.request({type:'workflow.run.list'}),
          window.piPa.request({type:'human.questions.list'}),
        ])
        if(!live)return
        if(prior===epoch.current)setState(previous=>({
          entries:shelf.status==='fulfilled'&&'kind' in shelf.value&&shelf.value.kind==='workspace_shelf'?shelf.value.entries:previous.entries,
          runs:runs.status==='fulfilled'&&'runs' in runs.value?runs.value.runs:previous.runs,
          questions:questions.status==='fulfilled'&&'kind' in questions.value&&questions.value.kind==='human_questions'?questions.value.questions:previous.questions,
          runError:runs.status==='rejected',
        }))
      }
      if(live)timer=setTimeout(()=>{void read()},2300)
    }
    void read()
    return()=>{live=false;clearTimeout(timer)}
  },[connected,revision])
  async function change(value:Extract<ShelfRequest,{type:'workspace.shelf.change'}>){
    ++epoch.current
    const reply=await window.piPa.request(value)
    if(!('kind' in reply)||reply.kind!=='workspace_shelf')throw Error('Shelf operation did not confirm a result.')
    ++epoch.current
    setState(current=>({...current,entries:reply.entries}))
    remain(n=>n+1)
  }
  return {state,change,refresh:()=>remain(n=>n+1)}
}
