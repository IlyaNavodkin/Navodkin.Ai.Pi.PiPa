import {test} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {readBrowserLog, watchBrowserLog} from '../../apps/desktop/main/browser-diagnostic-log.ts'

function fixture(){
  const events={}
  const webRequest={}
  for(const name of ['onSendHeaders','onCompleted','onErrorOccurred']){
    webRequest[name]=handler=>{
      assert.equal(events[name],undefined,'one listener per event and session')
      events[name]=handler
    }
  }
  const session={webRequest}
  const tab=id=>{
    const wc=Object.assign(new EventEmitter(),{id,session})
    watchBrowserLog(wc)
    return wc
  }
  const request=(webContentsId,id)=>({
    webContentsId,id,method:'POST',resourceType:'xhr',
    url:'https://user:PRIVATE@example.org/api?auth=PRIVATE#PRIVATE',
    requestHeaders:{authorization:'PRIVATE'},responseHeaders:{cookie:['PRIVATE']},
    fromCache:false,referrer:'PRIVATE',uploadData:[{bytes:'PRIVATE'}],
  })
  return {events,tab,request}
}

test('one session routes network entries only to the requesting tab and current document',()=>{
  const {events,tab,request}=fixture()
  const first=tab(1),second=tab(2)
  watchBrowserLog(first)
  const ok=request(1,1),http=request(2,2),error=request(1,3)
  events.onSendHeaders(ok)
  events.onSendHeaders(http)
  events.onSendHeaders(error)
  const {entries}=readBrowserLog(first,'network.list')
  assert.deepEqual(entries.map(e=>e.state),['pending','pending'])
  const id=entries[0].id
  assert.match(id,/^[a-f0-9-]{36}$/)
  assert.throws(()=>readBrowserLog(second,'network.get',id))
  events.onCompleted({...ok,statusCode:200})
  events.onCompleted({...http,statusCode:503})
  events.onErrorOccurred({...error,error:'net::ERR_CONNECTION_REFUSED'})
  const {entry}=readBrowserLog(first,'network.get',id)
  assert.equal(entry.url,'https://example.org/api')
  assert.equal(entry.status,200)
  assert.ok(Number.isInteger(entry.durationMs))
  assert.equal(entry.method,'POST')
  const failed=readBrowserLog(first,'network.list').entries[1]
  assert.equal(failed.state,'failed')
  assert.equal(failed.error,'net::ERR_CONNECTION_REFUSED')
  assert.doesNotMatch(JSON.stringify(readBrowserLog(first,'network.list')),/PRIVATE/)
  const [unavailable]=readBrowserLog(second,'network.list').entries
  assert.equal(unavailable.status,503)
  assert.equal(unavailable.state,'completed')
  first.emit('did-start-navigation',{isMainFrame:false,isSameDocument:false})
  assert.equal(readBrowserLog(first,'network.list').entries.length,2)
  first.emit('did-start-navigation',{isMainFrame:true,isSameDocument:false})
  events.onCompleted({...ok,statusCode:200})
  assert.throws(()=>readBrowserLog(first,'network.get',id))
  assert.deepEqual(readBrowserLog(first,'network.list').entries,[])
  assert.equal(readBrowserLog(second,'network.list').entries.length,1)
  second.emit('destroyed')
  assert.throws(()=>readBrowserLog(second,'network.list'))
})

test('console retains useful text, omits source URLs and obscures common credential formats',()=>{
  const wc=new EventEmitter()
  watchBrowserLog(wc) // No session in the portable Electron double.
  for(const message of ['bad state https://user:PRIVATE@site.test/api?x=PRIVATE#PRIVATE',
    'Failed /page?x=PRIVATE','Cookie: PRIVATE=1','{"access_token":"PRIVATE"}','Bearer PRIVATE']){
    wc.emit('console-message',{level:'error',message,lineNumber:17,sourceId:'PRIVATE'})
  }
  const log=readBrowserLog(wc,'console')
  assert.doesNotMatch(JSON.stringify(log),/PRIVATE/)
  assert.deepEqual(log.entries[0],{level:'error',message:'bad state https://site.test/api',lineNumber:17})
  assert.equal(log.truncated,false)
  wc.emit('did-navigate-in-page',{},'https://site.test/next',true)
  assert.deepEqual(readBrowserLog(wc,'console').entries,[])
})

test('bounded logs keep the newest entries and count both evictions and byte truncation',()=>{
  const {tab,events,request}=fixture()
  const wc=tab(1)
  for(let n=0;n<150;n++){
    wc.emit('console-message',{level:'info',message:n+'中'.repeat(1024),lineNumber:n})
    const item={...request(1,n),url:'https://site.test/'+n+'a'.repeat(600)}
    events.onSendHeaders(item)
    events.onCompleted({...item,statusCode:200})
  }
  for(const op of ['console','network.list']){
    const log=readBrowserLog(wc,op)
    assert.ok(Buffer.byteLength(JSON.stringify(log))<=24*1024)
    assert.equal(log.truncated,true)
    assert.equal(log.dropped+log.entries.length,150)
    assert.match(JSON.stringify(log.entries.at(-1)),/149/)
  }
})
