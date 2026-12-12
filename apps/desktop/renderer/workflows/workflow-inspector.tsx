import { useRef, useState } from 'react'
import { Button, Checkbox, NativeSelect, NumberInput, TextInput, Textarea } from '@mantine/core'
import { BROWSER_TOOL_CAPABILITY } from '../../../../packages/contracts'
import { canReceiveAgentOutput } from '../../../../packages/contracts/workflow'
import { DEFAULT_WORKFLOW_CHECK_TIMEOUT_MS, MAX_WORKFLOW_CHECK_ARGUMENTS, MAX_WORKFLOW_CHECK_ARGUMENT_LENGTH,
  MAX_WORKFLOW_CHECK_ARGUMENT_TEXT, MAX_WORKFLOW_CHECK_TIMEOUT_MS, MAX_WORKFLOW_EXECUTABLE_PATH_LENGTH,
  MAX_WORKFLOW_NODE_VISITS, MAX_WORKFLOW_PREDICATE_VALUE_LENGTH, workflowPredicateSources, workflowReviewPath, workflowReviewSources,
  type WorkflowExecutableCheck, type WorkflowPredicate } from '../../../../packages/contracts/workflow'
import { useInterfaceLocale } from '../locale-provider'
import { NodeGlyph, type GraphSelection } from './workflow-canvas'
import { workflowEditorMessages } from './workflow-editor-messages'
import {
  outputs, type AgentRevision, type Branch, type NodeKind,
  type WorkflowGraph, type WorkflowNode,
} from './workflow-model'

import { WorkflowRights } from './workflow-rights'

const palette: NodeKind[] = ['start', 'end', 'agent', 'check', 'condition', 'approval', 'fanout', 'join']
const singletonKinds: ReadonlySet<NodeKind> = new Set(['start', 'fanout', 'join'])

interface InspectorProps {
  workflow: { revisions: readonly { number: number; id?: string }[] }
  graph: WorkflowGraph
  revisions: readonly AgentRevision[]
  selection: GraphSelection
  readOnly?: boolean
  onOpenRevision?(id: string): void
  onRename: (name: string) => void
  onEditNode: (id: string, patch: Partial<Pick<WorkflowNode,
    'previousAgentOutput' |
    'label' | 'detail' | 'agentRevisionId' | 'browser' | 'resultFormat' | 'reviewPolicy' | 'reviewRetry' | 'predicate' | 'executableCheck' | 'maxVisits'>>) => void
  onAdd: (kind: NodeKind) => void
  onInsertAgent?: (revisionId: string) => void
  onSelectEdge: (edgeId: string) => void
  onConnect: (source: string, target: string, branch: Branch) => void
  onRetarget: (edgeId: string, target: string) => void
  onDelete: () => void
}

const minimumReviewAttempts = 2
const reviewAttempts = Array.from({ length: MAX_WORKFLOW_NODE_VISITS - minimumReviewAttempts + 1 },
  (_, index) => String(minimumReviewAttempts + index))

function ReviewRetryFields({ graph, node, readOnly, onChange }: {
  graph: WorkflowGraph; node: WorkflowNode; readOnly?: boolean; onChange(retry: WorkflowNode['reviewRetry']): void
}) {
  const { locale } = useInterfaceLocale()
  const { inspector: labels, kinds } = workflowEditorMessages[locale]
  const retry = node.reviewRetry
  if (readOnly && !retry) return null
  const sources = workflowReviewSources(graph, node.id)
  const sourceId = retry?.reworkNodeId ?? ''
  const source = sources.find(item => item.id === sourceId)
  const invalid = !!retry && !source
  const visitLimit = Math.min(MAX_WORKFLOW_NODE_VISITS,
    ...workflowReviewPath(graph, node.id, sourceId).map(step => step.maxVisits ?? MAX_WORKFLOW_NODE_VISITS))
  const attemptOptions = [{ value: '1', label: labels.reviewRetryOff },
    ...reviewAttempts.map(value => ({ value, label: value }))]
  const sourceOptions = [
    ...sources.map(source => ({ value: source.id, label: source.label || kinds.agent })),
    ...(invalid ? [{ value: sourceId, label: labels.reviewRetrySourceUnavailable, disabled: true }] : []),
  ]
  return <>
    <NativeSelect label={labels.reviewRetryAttempts} value={String(retry?.maxAttempts ?? 1)} data={attemptOptions}
      disabled={!retry && sources.length === 0}
      description={retry || sources.length ? labels.reviewRetryAttemptsHint : labels.reviewRetryNoSource}
      error={retry && source && retry.maxAttempts > visitLimit ? labels.reviewRetryVisitConflict : undefined}
      onChange={event => {
        const value = event.currentTarget.value
        if (value === '1') onChange(undefined)
        else {
          const reworkNodeId = retry?.reworkNodeId ?? sources[0]?.id
          if (reworkNodeId && reviewAttempts.includes(value)) onChange({ reworkNodeId, maxAttempts: Number(value) })
        }
      }} />
    {retry && <NativeSelect label={labels.reviewReworkStep} value={sourceId} data={sourceOptions}
      error={invalid ? labels.reviewRetrySourceUnavailable : undefined}
      description={readOnly ? undefined : labels.reviewReworkHint}
      onChange={event => {
        const reworkNodeId = event.currentTarget.value
        if (sources.some(candidate => candidate.id === reworkNodeId)) onChange({ ...retry, reworkNodeId })
      }} />}
  </>
}

function PredicateFields({ graph, node, readOnly, onChange }: {
  graph: WorkflowGraph; node: WorkflowNode; readOnly?: boolean; onChange(predicate: WorkflowPredicate): void
}) {
  const { locale } = useInterfaceLocale()
  const { inspector: labels, kinds } = workflowEditorMessages[locale]
  if (readOnly && !node.predicate) return <p className="wf-muted">{labels.noPredicate}</p>
  const predicate: WorkflowPredicate = node.predicate ?? { source: { type: 'run_input' }, operator: 'contains', value: '' }
  const sources = workflowPredicateSources(graph, node.id)
  const sourceId = predicate.source.type === 'run_input' ? 'input' : `agent:${predicate.source.nodeId}`
  const sourceData = [{ label: labels.runInput, value: 'input' },
    ...sources.map(source => ({ label: labels.agentOutput(source.label || kinds.agent), value: `agent:${source.id}` }))]
  if (!sourceData.some(item => item.value === sourceId)) sourceData.push({ label: labels.sourceUnavailable, value: sourceId })

  return <>
    <NativeSelect label={labels.source} value={sourceId} data={sourceData}
      description={predicate.source.type === 'agent_output' ? labels.previousResult : undefined} onChange={event => {
      const selected = sources.find(item => `agent:${item.id}` === event.currentTarget.value)
      onChange({ ...predicate, source: selected ? { type: 'agent_output', nodeId: selected.id } : { type: 'run_input' } })
    }} />
    <NativeSelect label={labels.comparison} value={predicate.operator}
      data={[{ label: labels.contains, value: 'contains' }, { label: labels.equals, value: 'equals' }]}
      onChange={event => onChange({ ...predicate, operator: event.currentTarget.value === 'equals' ? 'equals' : 'contains' })} />
    <TextInput label={labels.expected} value={predicate.value} maxLength={MAX_WORKFLOW_PREDICATE_VALUE_LENGTH}
      onChange={event => onChange({ ...predicate, value: event.currentTarget.value })} description={labels.caseSensitive} />
  </>
}

function ExecutableCheckFields({ check, onChange }: { check: WorkflowExecutableCheck; onChange(check: WorkflowExecutableCheck): void }) {
  const { locale } = useInterfaceLocale()
  const labels = workflowEditorMessages[locale].inspector
  const argumentLength = check.args.reduce((sum, argument) => sum + argument.length, 0)
  return <>
    <TextInput label={labels.executable} value={check.executable} maxLength={MAX_WORKFLOW_EXECUTABLE_PATH_LENGTH}
      description={labels.executableHint}
      onChange={event => onChange({ ...check, executable: event.currentTarget.value })} />
    <NumberInput label={labels.timeout} value={check.timeoutMs} min={1} max={MAX_WORKFLOW_CHECK_TIMEOUT_MS}
      allowDecimal={false} clampBehavior="strict" onChange={value => {
        if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_WORKFLOW_CHECK_TIMEOUT_MS) {
          onChange({ ...check, timeoutMs: value })
        }
      }} />
    {check.args.map((argument, index) => <div className="wf-check-argument" key={index}>
      <TextInput label={labels.argument(index + 1)} value={argument}
        maxLength={Math.min(MAX_WORKFLOW_CHECK_ARGUMENT_LENGTH, MAX_WORKFLOW_CHECK_ARGUMENT_TEXT - argumentLength + argument.length)}
        onChange={event => {
          const value = event.currentTarget.value
          onChange({ ...check, args: check.args.map((item, position) => position === index ? value : item) })
        }} />
      <Button className="button button-small" variant="default" aria-label={labels.removeArgument(index + 1)}
        onClick={() => onChange({ ...check, args: check.args.filter((_, position) => position !== index) })}>{labels.remove}</Button>
    </div>)}
    <Button className="button button-small wf-inspector-action" variant="default" disabled={check.args.length >= MAX_WORKFLOW_CHECK_ARGUMENTS}
      onClick={() => onChange({ ...check, args: [...check.args, ''] })}>{labels.addArgument}</Button>
  </>
}

function LinkForm({ graph, node, onConnect }: Pick<InspectorProps, 'graph' | 'onConnect'> & { node: WorkflowNode }) {
  const { locale } = useInterfaceLocale()
  const { branches: names, kinds, inspector: labels } = workflowEditorMessages[locale]
  const [pickedBranch, pickBranch] = useState<Branch>()
  const [target, setTarget] = useState('')
  const branches = outputs[node.kind].filter((branch) => !graph.edges.some((edge) => edge.source === node.id && edge.branch === branch))
  const targets = graph.nodes.filter(candidate => candidate.kind !== 'start' && (candidate.id !== node.id || node.maxVisits !== undefined))
  const branch = branches.find((candidate) => candidate === pickedBranch) ?? branches[0]
  if (!branch || !targets.length) return null

  return (
    <form className="wf-link-form" aria-label={labels.link} onSubmit={(event) => {
      event.preventDefault()
      if (target) onConnect(node.id, target, branch)
    }}>
      <h3>{labels.link}</h3>
      <NativeSelect
        label={labels.output}
        value={branch}
        onChange={(event) => pickBranch(branches.find((candidate) => candidate === event.currentTarget.value))}
        data={branches.map((candidate) => ({ value: candidate, label: names[candidate] }))}
      />
      <NativeSelect
        label={labels.nextNode}
        value={target}
        onChange={(event) => setTarget(event.currentTarget.value)}
        data={[
          { value: '', label: labels.chooseNode },
          ...targets.map((candidate) => ({ value: candidate.id, label: candidate.label || kinds[candidate.kind] })),
        ]}
      />
      <Button className="button wf-inspector-action" type="submit" variant="default" disabled={!target}>{labels.connect}</Button>
    </form>
  )
}

function InsertAgentForm({ revisions, onInsert }: {
  revisions: readonly AgentRevision[]
  onInsert: (revisionId: string) => void
}) {
  const { locale } = useInterfaceLocale()
  const labels = workflowEditorMessages[locale].inspector
  const [picked, setPicked] = useState('')
  const selected = revisions.find(item => item.id === picked)
  const action = locale === 'ru' ? 'Вставить агента' : 'Insert agent'
  if (!revisions.length) return <p className="wf-muted">{labels.publishAgent}</p>
  return (
    <form className="wf-link-form" aria-label={action} onSubmit={event => {
      event.preventDefault()
      if (selected) onInsert(selected.id)
    }}>
      <NativeSelect
        label={locale === 'ru' ? 'Версия агента для вставки' : 'Agent revision to insert'}
        value={selected?.id ?? ''}
        onChange={event => setPicked(event.currentTarget.value)}
        data={[
          { value: '', label: labels.chooseRevision },
          ...revisions.map(({ id, name, number }) => ({ value: id, label: `${name} · v${number}` })),
        ]}
      />
      <Button className="button wf-inspector-action" type="submit" variant="default" disabled={!selected}>{action}</Button>
    </form>
  )
}

export function WorkflowInspector(props: InspectorProps) {
  const { locale } = useInterfaceLocale()
  const text = workflowEditorMessages[locale]
  const labels = text.inspector
  const { graph, selection, workflow } = props
  const node = selection?.kind === 'node' ? graph.nodes.find((entry) => entry.id === selection.id) : undefined
  const edge = selection?.kind === 'edge' ? graph.edges.find((entry) => entry.id === selection.id) : undefined
  const revision = props.revisions.find(item => item.id === node?.agentRevisionId)
  const heading = useRef<HTMLHeadingElement>(null)
  const outgoing = node ? graph.edges.filter(link => link.source === node.id) : []
  const insertAgent = props.onInsertAgent && <InsertAgentForm
    key={edge?.id ?? 'initial'}
    revisions={props.revisions}
    onInsert={id => { props.onInsertAgent?.(id); heading.current?.focus() }}
  />
  const browserUnavailable = graph.nodes.some(step => step.kind === 'fanout' || step.kind === 'join')
    ? labels.browserParallel
    : revision?.settings?.piTools.includes(BROWSER_TOOL_CAPABILITY) !== true ? labels.browserAgentRequired : undefined
  return (
    <aside className="wf-inspector" aria-label={labels.region}>
      <header className="wf-inspector-heading">
        <h2 ref={heading} tabIndex={-1}>{node ? labels.node : edge ? labels.edge : labels.workflow}</h2>
        {node && <span>{text.kinds[node.kind]}</span>}
      </header>
      <fieldset className="wf-inspector-fields" disabled={props.readOnly && Boolean(node ?? edge)}>
        {node ? (
          <>
            <TextInput spellCheck={true} label={labels.nodeName} value={node.label} maxLength={70} onChange={(event) => props.onEditNode(node.id, { label: event.currentTarget.value })} />
            {node.kind === 'agent' && (
              <NativeSelect
                label={labels.revision}
                value={node.agentRevisionId ?? ''}
                onChange={(event) => props.onEditNode(node.id, { agentRevisionId: event.currentTarget.value || undefined })}
                data={[
                  { value: '', label: labels.chooseRevision },
                  ...props.revisions.map(({ id, name, number }) => ({ value: id, label: `${name} · v${number}` })),
                ]}
                description={props.revisions.length ? undefined : labels.publishAgent}
              />
            )}
            {node.kind === 'agent' && <WorkflowRights revision={revision} />}
            {node.kind === 'agent' && (node.previousAgentOutput || (!props.readOnly && canReceiveAgentOutput(graph, node.id))) &&
              <Checkbox label={locale === 'ru' ? 'Передать результат предыдущего агента' : 'Include the previous agent’s output'}
                description={locale === 'ru' ? 'Вместе с исходным заданием. В раундах проверки используется контекст раунда.' :
                  'Included with the run input. Review rounds use their own context.'}
                checked={node.previousAgentOutput === true}
                onChange={event => props.onEditNode(node.id, { previousAgentOutput: event.currentTarget.checked ? true : undefined })} />}
            {node.kind === 'agent' && (!props.readOnly || node.browser) &&
              <Checkbox label={labels.browser} description={browserUnavailable ?? labels.browserHint}
                checked={node.browser === true} disabled={!node.browser && browserUnavailable !== undefined}
                onChange={event => props.onEditNode(node.id, { browser: event.currentTarget.checked ? true : undefined })} />}
            <Textarea spellCheck={true} label={labels.detail[node.kind]} value={node.detail} maxLength={3000} rows={3} onChange={(event) => props.onEditNode(node.id, { detail: event.currentTarget.value })} />
            {(node.kind === 'fanout' || node.kind === 'join') && <p className="wf-muted">{labels.parallelHint[node.kind]}</p>}
            {node.kind === 'check' && <NativeSelect label={labels.checkType} value={node.executableCheck ? 'executable' : 'predicate'}
              data={[{ value: 'predicate', label: labels.dataCheck }, { value: 'executable', label: labels.executableCheck }]}
              onChange={event => props.onEditNode(node.id, event.currentTarget.value === 'executable'
                ? { predicate: undefined, executableCheck: { executable: '', args: [], timeoutMs: DEFAULT_WORKFLOW_CHECK_TIMEOUT_MS } }
                : { executableCheck: undefined, predicate: { source: { type: 'run_input' }, operator: 'contains', value: '' } })} />}
            {node.kind === 'check' && node.executableCheck && <ExecutableCheckFields check={node.executableCheck}
              onChange={executableCheck => props.onEditNode(node.id, { executableCheck })} />}
            {(node.kind === 'condition' || node.kind === 'check' && !node.executableCheck) && <PredicateFields graph={graph} node={node} readOnly={props.readOnly}
              onChange={predicate => props.onEditNode(node.id, { predicate })} />}
            {node.kind === 'agent' && (
              <NativeSelect
                label={labels.format}
                value={node.resultFormat ?? 'text'}
                onChange={(event) => {
                  const value = event.currentTarget.value
                  if (value === 'text' || value === 'json' || value === 'verdict') {
                    props.onEditNode(node.id, value === 'verdict' ? { resultFormat: value } :
                      { resultFormat: value, reviewPolicy: undefined, reviewRetry: undefined })
                  }
                }}
                data={Object.entries(text.formats).map(([value, label]) => ({ value, label }))}
              />
            )}
            {node.kind === 'agent' && node.resultFormat === 'verdict' && <>
              <Checkbox label={labels.requirePass} description={labels.requirePassHint} checked={node.reviewPolicy === 'require_pass'}
                onChange={event => props.onEditNode(node.id, event.currentTarget.checked
                  ? { reviewPolicy: 'require_pass', reviewRetry: undefined } : { reviewPolicy: undefined })} />
              <ReviewRetryFields graph={graph} node={node} readOnly={props.readOnly}
                onChange={reviewRetry => props.onEditNode(node.id, reviewRetry
                  ? { reviewRetry, reviewPolicy: undefined } : { reviewRetry: undefined })} />
            </>}
            {!singletonKinds.has(node.kind) && node.kind !== 'end' && <NativeSelect label={labels.visits} value={node.maxVisits?.toString() ?? ''}
              description={labels.visitsHint}
              data={[{ value: '', label: labels.noLimit }, ...Array.from({ length: MAX_WORKFLOW_NODE_VISITS }, (_, index) => String(index + 1))]}
              onChange={event => props.onEditNode(node.id, { maxVisits: Number(event.currentTarget.value) || undefined })} />}
            <LinkForm key={node.id} graph={graph} node={node} onConnect={props.onConnect} />
            {!!outgoing.length && !props.readOnly && <div className="wf-link-form">
              <h3>{locale === 'ru' ? 'Исходящие связи' : 'Outgoing connections'}</h3>
              {outgoing.map(link => {
                const target = graph.nodes.find(item => item.id === link.target)?.label || text.unnamed
                const branch = link.branch === 'next' ? '' : ` · ${text.branches[link.branch]}`
                const action = locale === 'ru' ? 'Выбрать связь' : 'Select connection'
                return <Button key={link.id} className="button wf-outgoing" variant="default"
                  aria-label={`${action} ${node.label || text.unnamed} → ${target}${branch}`}
                  onClick={() => { props.onSelectEdge(link.id); heading.current?.focus() }}>
                  {text.branches[link.branch]} → {target}
                </Button>
              })}
            </div>}
            <Button className="button wf-inspector-action wf-danger" variant="default" onClick={props.onDelete}>{labels.removeNode}</Button>
          </>
        ) : edge ? (
          <>
            <dl className="wf-link-details">
              <div><dt>{labels.from}</dt><dd>{graph.nodes.find((entry) => entry.id === edge.source)?.label || text.unnamed}</dd></div>
              <div><dt>{labels.output}</dt><dd>{text.branches[edge.branch]}</dd></div>
            </dl>
            <NativeSelect
              label={labels.to}
              value={edge.target}
              onChange={(event) => props.onRetarget(edge.id, event.currentTarget.value)}
              data={graph.nodes.filter(entry => entry.kind !== 'start' && (entry.id !== edge.source || entry.maxVisits !== undefined))
                .map((entry) => ({ value: entry.id, label: entry.label || text.kinds[entry.kind] }))}
            />
            {insertAgent}
            <Button className="button wf-inspector-action wf-danger" variant="default" onClick={props.onDelete}>{labels.removeEdge}</Button>
          </>
        ) : (
          <>
            <TextInput spellCheck={true} label={labels.workflowName} value={graph.name} maxLength={80} readOnly={props.readOnly} onChange={(event) => props.onRename(event.currentTarget.value)} />
            {insertAgent}
            <section aria-label={labels.revisions}>
              <h3>{labels.revisionHeading}</h3>
              {workflow.revisions.length > 0 ? (
                <ol className="wf-revisions">
                  {[...workflow.revisions].reverse().map(({ number, id }) => (
                    <li key={number}>
                      <span>v{number}</span>
                      {id && props.onOpenRevision
                        ? <Button className="button button-small" variant="default" aria-label={labels.openRevision(number)} onClick={() => props.onOpenRevision?.(id)}>{labels.open}</Button>
                        : <span>{labels.published}</span>}
                    </li>
                  ))}
                </ol>
              ) : <p className="wf-muted">{labels.noRevisions}</p>}
            </section>
          </>
        )}
      </fieldset>
      {!props.readOnly && <section className="wf-palette" aria-label={labels.palette}>
        <h3>{labels.add}</h3>
        <div className="wf-palette-list">
          {palette.map((kind) => (
            <Button
              key={kind}
              className="button wf-palette-button"
              variant="default"
              aria-label={labels.addKind(text.kinds[kind])}
              disabled={singletonKinds.has(kind) && graph.nodes.some(entry => entry.kind === kind)}
              leftSection={<NodeGlyph kind={kind} />}
              onClick={() => props.onAdd(kind)}
            >
              {text.kinds[kind]}
            </Button>
          ))}
        </div>
      </section>}
    </aside>
  )
}
