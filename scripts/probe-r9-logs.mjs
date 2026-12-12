// Reproduce production retention without producing any user-facing session or allocating 1 GB.
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,readdirSync,statSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {SupportLog} from '../packages/core/support-log.ts'
const dir=mkdtempSync(join(tmpdir(),'Pi Pa journal stress '))
const bytes=()=>readdirSync(dir).reduce((n,name)=>n+statSync(join(dir,name)).size,0)
try{
  const path=join(dir,'diagnostics.sqlite')
  new SupportLog(dir).close()
  const seed=new DatabaseSync(path)
  try{
    seed.exec(`WITH RECURSIVE series(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM series WHERE i<250000)
      INSERT INTO diagnostic(at,project,code) SELECT 1797028200000+i,printf('%064x',i),'TOOL-201' FROM series`)
  }finally{seed.close()}
  const before=bytes(),log=new SupportLog(dir)
  let page
  try{
    log.record('BRW-304','sample')
    page=log.read({type:'logs.read'})
    assert.equal(page.degraded,false);assert.equal(page.entries.length,100)
    assert.equal(page.entries[0].seq,250001)
  }finally{log.close()}
  const check=new DatabaseSync(path,{readOnly:true})
  try{
    const data=check.prepare('SELECT count(*) retained,min(seq) oldest,max(seq) newest FROM diagnostic').get()
    assert.equal(data.retained,225001);assert.equal(data.oldest,25001)
    assert.ok(before<=page.capacity&&bytes()<=page.capacity)
    console.log(JSON.stringify({rowsSeeded:250000,...data,bytesBefore:before,bytesAfterClosing:bytes(),databaseLimit:page.capacity,
      pageEntries:page.entries.length,unit:'bytes',notes:'Synthetic rows; size after DELETE-mode transaction, not a peak I/O trace.'}))
  }finally{check.close()}
}finally{rmSync(dir,{recursive:true,force:true,maxRetries:3})}
