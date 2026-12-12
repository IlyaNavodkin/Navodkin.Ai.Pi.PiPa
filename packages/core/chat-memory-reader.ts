import {parentPort,workerData} from 'node:worker_threads'
import {DatabaseSync} from 'node:sqlite'
import {join} from 'node:path'
import {ChatMemory} from './chat-memory'

async function measure(){
  const {profile,models}=workerData
  const db=new DatabaseSync(join(profile,'state.sqlite'),{readOnly:true})
  try{
    const reader=new ChatMemory(db,profile,()=>{throw new Error('Read only')},true)
    db.exec('BEGIN')
    return await reader.report(()=>false,models)
  }finally{db.close()}
}
void measure().then(report=>parentPort!.postMessage(report))
