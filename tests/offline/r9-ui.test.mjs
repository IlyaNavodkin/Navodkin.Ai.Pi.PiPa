import test from 'node:test'
import assert from 'node:assert/strict'
import {configPhase,groupNeighbors,matchFile,modelMatches,timeline} from '../../apps/desktop/renderer/ui/chat-state.ts'
import {codeTokens} from '../../apps/desktop/renderer/ui/code-tokens.ts'

test('R9 UI: a selected model or a stale acknowledgement never masquerades as applied',()=>{
  const config={model:'p/new',thinking:'medium',version:4},chat={config,appliedConfig:config}
  assert.equal(configPhase(), 'unconfirmed')
  assert.equal(configPhase({config}), 'pending')
  assert.equal(configPhase(chat),'confirmed')
  for(const stale of [{version:3},{model:'p/old'},{thinking:'high'}])assert.equal(configPhase({...chat,appliedConfig:{...config,...stale}}),'pending')
  for(const configState of ['applying','recovering'])assert.equal(configPhase({...chat,configState}),'pending')
  for(const configState of ['recovery_failed','rejected'])assert.equal(configPhase({...chat,configState}),'blocked')
  assert.equal(configPhase({...chat,runtimeBlocked:true}),'blocked')
  assert.equal(configPhase({...chat,config:{...config,thinking:'default'}}),'confirmed')
})
test('R9 UI: model capabilities combine with provider, pinning is non-mutating; file search normalizes unicode',()=>{
  const a={name:'Speaker',id:'p/a',provider:'Alpha',thinking:true},b={name:'Worker',id:'p/b',provider:'Beta',vision:true,thinking:true}
  const list=Object.freeze([a,b])
  assert.deepEqual(modelMatches(list,'','p/b'),[b,a])
  assert.deepEqual(modelMatches(list,' THINK   VISION bet','p/a'),[b])
  assert.deepEqual(modelMatches(list,'alpha vision','p/a'),[])
  assert.equal(matchFile('Фаи\u0306л','src','ФАЙЛ'),true)
  assert.equal(matchFile('foo.js','src/lib','LIB/foo'),true)
  assert.equal(matchFile('foo.js','src/lib','missing'),false)
})
test('R9 UI: adjacent matching tools collapse into one card; interleaving preserves chronology and children',()=>{
  const event=(seq,id,status='running',name='read')=>({kind:'tool',seq,tool:{id,status,name,callKey:'child-key'}})
  const entries=[{seq:1,kind:'thinking',stage:'start'},{seq:2,kind:'thinking',stage:'end'},event(3,'a'),event(4,'a','done'),
    event(5,'b'),{seq:6,kind:'text',text:'hi'},event(7,'b','failed'),event(8,'c','running','subagent'),{kind:'child',seq:9,callKey:'child-key'},event(10,'c','done','subagent')]
  const {merged,endByStart}=groupNeighbors(entries)
  assert.deepEqual([...merged],[2,4])
  assert.equal(endByStart.get(3),entries[3])
  for(const end of [event(4,'x','done'),event(3,'a','done'),event(4,'a','done','write')])assert.equal(groupNeighbors([entries[2],end]).merged.size,0)
  const ix=timeline(entries)
  assert.equal(timeline(entries),ix);assert.notEqual(timeline(entries.slice()),ix)
  assert.equal(ix.nextStep.get(1),entries[2]);assert.equal(ix.childByKey.get('child-key'),entries[8])
  assert.ok(ix.startedChildren.has('child-key'));assert.equal(ix.ends.get('b'),entries[6])
})
test('R9 code tokens: lossless content, raw HTML remains plain text, large streaming snippets avoid unbounded spans',()=>{
  for(const [lang,s] of [['bash','echo "a" # b\n'],['ts','const s = "<span>🌐</span>" // x\nreturn 42'],['sql','SELECT 1 -- comment'],['py','def x():\n  return 1.5']]){
    const parts=codeTokens(s,lang)
    assert.ok(parts.some(x=>x.kind==='keyword'))
    assert.equal(parts.map(x=>x.text).join(''),s)
  }
  for(const [lang,text] of [['html','<b>123</b>'],['ts','const '.repeat(1600)],['bash','x'.repeat(24_001)]]){
    assert.deepEqual(codeTokens(text,lang),[{kind:'plain',text}])
  }
})
