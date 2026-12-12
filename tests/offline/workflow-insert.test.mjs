import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isWorkflowGraph, validateWorkflowGraph } from '../../packages/contracts/workflow.ts'
import { insertionEdge, insertAgent } from '../../apps/desktop/renderer/workflows/workflow-insert.ts'
import { GraphHistory } from '../../apps/desktop/renderer/workflows/workflow-plan.ts'
import { newWorkflow, plannedAgents, validateWorkflow } from '../../apps/desktop/renderer/workflows/workflow-model.ts'

const author = { id: 'author-v1', name: 'Автор', number: 1 }
const editor = { id: 'editor-v2', name: 'Редактор', number: 2 }
const revisions = new Set([author.id, editor.id])
const draft = () => newWorkflow('Работа').draft

test('one undo restores the entire draft, including original edge and coordinates', () => {
  const graph = draft(), before = structuredClone(graph)
  const history = new GraphHistory()
  history.push(graph)
  const edited = insertAgent(graph, insertionEdge(graph), author, 'a', 'after-a')
  assert.deepEqual(graph, before)
  assert.equal(edited.nodes.at(-1).agentRevisionId, author.id)
  assert.equal(edited.nodes.at(-1).label, author.name)
  assert.equal(edited.edges[0].target, 'a')
  assert.deepEqual(edited.edges[1], { id: 'after-a', source: 'a', target: 'end', branch: 'next' })
  assert.deepEqual(validateWorkflowGraph(edited, revisions), [])
  assert.deepEqual(history.step('undo', edited), before)
  assert.equal(history.canUndo, false)
  assert.equal(history.step('redo', graph), edited)
  assert.equal(insertionEdge(edited), undefined, 'after the first step an explicit transition is required')

  const next = insertAgent(edited, insertionEdge(edited, edited.edges[1]), editor, 'b', 'after-b')
  assert.deepEqual(next.nodes.filter(n => n.kind === 'agent').map(n => n.agentRevisionId), [author.id, editor.id])
  assert.deepEqual(next.edges.map(e => [e.source, e.target]), [['start', 'a'], ['a', 'b'], ['b', 'end']])
  assert.equal(new Set(next.nodes.map(n => n.position.x)).size, 4)
  assert.equal(isWorkflowGraph(next), true)
  assert.deepEqual(validateWorkflowGraph(next, revisions), [])
  assert.equal(next.nodes.at(-1).previousAgentOutput, true)
  assert.deepEqual(plannedAgents({...next, nodes:next.nodes.toReversed()}).map(n=>n.id), ['a','b'])
  const reviewer = next.nodes.find(n => n.id === 'b')
  reviewer.resultFormat = 'verdict'
  reviewer.reviewRetry = { reworkNodeId: 'a', maxAttempts: 2 }
  assert.deepEqual(validateWorkflowGraph(next, revisions), [])
  assert.equal(insertionEdge(next, next.edges[1]), undefined, 'reviewer path is protected')
  assert.ok(insertionEdge(next, next.edges[2]))
})

test('preflight points to incompatible project tools, missing browser and broken handoff', () => {
  const original = draft()
  const graph = insertAgent(original, insertionEdge(original), author, 'a', 'after-a')
  assert.deepEqual(validateWorkflow(graph, [{ ...author, settings: { piTools: ['read','edit','write','powershell'] } }]), [])
  const unavailable = [{ ...author, settings: { piTools: ['read','ask_human'] } }]
  const issue = validateWorkflow(graph, unavailable)[0]
  assert.equal(issue.nodeId,'a')
  assert.match(issue.message,/ask_human/)
  graph.nodes.at(-1).browser = true
  assert.match(validateWorkflow(graph, unavailable)[0].message,/браузер/i)
  graph.nodes.at(-1).previousAgentOutput = true
  assert.equal(validateWorkflowGraph(graph,revisions)[0].code,'missing_previous_agent')
  graph.nodes[0].previousAgentOutput = true
  assert.equal(isWorkflowGraph(graph),false)
})

test('insertion on an approval branch preserves the original choice and all other edges', () => {
  const graph = draft()
  graph.nodes.push({ id: 'approval', label: 'Согласование', kind: 'approval', position: { x: 100, y: 0 }, detail: 'Можно?' })
  graph.edges[0].target = 'approval'
  graph.edges.push(
    { id: 'ok', source: 'approval', target: 'end', branch: 'approve' },
    { id: 'no', source: 'approval', target: 'end', branch: 'reject' },
  )
  const next = insertAgent(graph, insertionEdge(graph, graph.edges[2]), editor, 'b', 'after-b')
  assert.deepEqual(next.edges.slice(0, 2), graph.edges.slice(0, 2))
  assert.deepEqual(next.edges[2], { id: 'no', source: 'approval', target: 'b', branch: 'reject' })
  assert.deepEqual(next.edges[3], { id: 'after-b', source: 'b', target: 'end', branch: 'next' })
  assert.deepEqual(validateWorkflowGraph(next, revisions), [])
})

test('agent names fit the shorter node label without splitting the last character', () => {
  const graph = draft()
  const label = 'A'.repeat(69)
  const next = insertAgent(graph, insertionEdge(graph), { ...editor, name: '  ' + label + '🪶' }, 'a', 'after-a')
  assert.equal(next.nodes.at(-1).label, label)
  assert.equal(isWorkflowGraph(next), true)
})

test('no insert control for parallel lanes, self-loops or full graphs', () => {
  const graph = draft()
  graph.nodes[0].kind = 'fanout'
  graph.edges[0].branch = 'lane_1'
  assert.equal(insertionEdge(graph, graph.edges[0]), undefined)
  const loop = draft()
  loop.nodes[0].kind = 'agent'
  loop.edges[0].target = 'start'
  assert.equal(insertionEdge(loop, loop.edges[0]), undefined)
  const full = draft()
  while (full.nodes.length < 64) full.nodes.push({ ...full.nodes[1], id: String(full.nodes.length) })
  assert.equal(insertionEdge(full, full.edges[0]), undefined)
})
