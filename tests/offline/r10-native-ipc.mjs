// A real local UDS/named pipe is required; run separately from no-socket offline tests.
import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID as uuid} from 'node:crypto'
import {captureError,captureText} from '../../packages/contracts/capture-status.ts'
import {createBrowserBridge} from '../../packages/core/browser-bridge.ts'
import {lstatSync,existsSync} from 'node:fs'
import {observeBrowser,isBrowserConnection} from '../../packages/pi-adapter/src/browser-channel.ts'
test('Core bridge ↔ real Pi adapter: only the closed issue language crosses the pipe; receipt has a count, never pixels',async t=>{
  let failure
  const target={tabId:uuid(),documentId:uuid()},id=uuid(),turn=uuid()
  const bridge=createBrowserBridge(async()=>{
    if(failure)throw failure
    return {kind:'screenshot',...target,screenshotId:id,captureId:id,url:'https://example.org/',title:'',width:320,height:200,maskedRegions:2}
  })
  t.after(()=>bridge.close())
  const lease=await bridge.authorize({projectId:uuid(),conversationId:uuid(),active:()=>turn,allowNavigation:true})
  const connection={endpoint:lease.env.PIPA_BROWSER_ENDPOINT,token:lease.env.PIPA_BROWSER_TOKEN}
  assert.ok(isBrowserConnection(connection))
  if(process.platform!=='win32'){
    assert.equal(lstatSync(connection.endpoint).mode&0o777,0o600)
    assert.equal(lstatSync(connection.endpoint.slice(0,-10)).mode&0o777,0o700)
    assert.equal(isBrowserConnection({...connection,endpoint:'/tmp/other.sock'}),false)
  }
  const fire=()=>observeBrowser(connection,'screenshot',target,undefined,'b'.repeat(64))
  const receipt=await fire();assert.equal(receipt.maskedRegions,2);assert.equal('imageBase64' in receipt,false)
  failure=captureError('BRW-306');await assert.rejects(fire(),/BRW-306/)
  failure=Error(captureText('BRW-306')+' PRIVATE');await assert.rejects(fire(),e=>!e.message.includes('PRIVATE')&&!e.message.includes('BRW-306'))
  lease.release();await bridge.close()
  if(process.platform!=='win32'){
    assert.equal(existsSync(connection.endpoint.slice(0,-10)),false)
    assert.equal(isBrowserConnection(connection),false)
  }
})
