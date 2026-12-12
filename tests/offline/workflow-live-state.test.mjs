import { test } from 'node:test'
import assert from 'node:assert/strict'
import { liveSteps } from '../../apps/desktop/renderer/workflows/workflow-live-state.ts'

const visit = (nodeId, id, status, extra = {}) => ({ nodeId, id, status, ...extra })

test('live view keeps parallel lanes separate, resolves the latest visit and ignores replaced history', () => {
  const activations = [
    visit('writer','v1','succeeded'),
    visit('writer','v2','running',{visitNumber:2,attempts:[{number:1},{number:2}]}),
    visit('other','lane-2','failed'),
    visit('approval','first','succeeded'),
    visit('approval','old','succeeded',{supersededByReworkId:'rework'}),
  ]
  const steps = liveSteps({ activations, status:'running' })
  assert.equal(steps.get('writer').activation.id,'v2')
  assert.equal(steps.get('writer').activation.attempts.at(-1).number,2)
  assert.equal(steps.get('other').state,'failed')
  assert.deepEqual(steps.get('approval'),{state:'superseded'})
  activations.push(visit('approval','replacement','waiting_approval'))
  assert.equal(liveSteps({ activations }).get('approval').activation.id,'replacement')
})

test('paused cursor never opens the old visit, paused activation still has a destination', () => {
  const run = { status:'paused', nextNodeId:'writer', activations:[visit('writer','first','succeeded')] }
  assert.deepEqual(liveSteps(run).get('writer'),{state:'next'})
  run.activations.push(visit('writer','second','paused'))
  assert.equal(liveSteps(run).get('writer').activation.id,'second')
})

test('browser, approval, interruption and partial acceptance preserve distinct outcomes', () => {
  const run = { activations:[
    visit('browser','b','queued',{waitingForBrowser:true}),
    visit('gate','g','waiting_approval'),
    visit('unknown','u','interrupted'),
    visit('review','r','failed'),
  ], partialAcceptance:{activationId:'r'} }
  assert.deepEqual([...liveSteps(run).values()].map(item => item.state),
    ['waiting_browser','waiting_approval','interrupted','accepted_partial'])
})
