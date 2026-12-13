import { Disclosure } from '../ui/surfaces'
import { FieldSelect } from '../ui/field-select'
import { TextInput } from '@mantine/core'
import { useState } from 'react'
import { isProjectFileSegment, isProjectPathShape } from '../../../../packages/contracts/files'
import type { WorkflowRun } from '../../../../packages/contracts/workflow-run'
import { ArtifactHistoryPane, ProjectArtifactCapture } from '../artifact-panel'
import { useInterfaceLocale } from '../locale-provider'

const labels = {
  ru: { title: 'Артефакты запуска', step: 'Шаг для артефакта', choose: 'Выберите шаг', file: 'Путь к файлу проекта',
    invalid: 'Укажите путь относительно корня проекта.' },
  en: { title: 'Run artifacts', step: 'Artifact step', choose: 'Select a step', file: 'Project file path',
    invalid: 'Enter a path relative to the project root.' },
}

export function WorkflowArtifacts({ run }: { run: WorkflowRun }) {
  const { locale } = useInterfaceLocale()
  const text = labels[locale]
  const [count, setCount] = useState<string>()
  const [selected, setSelected] = useState<string>()
  const [path, setPath] = useState('')
  const [refresh, reload] = useState(0)
  const steps = run.activations.filter(item => (item.kind === 'agent' || item.kind === 'check') &&
    !run.parallel?.lanes.some(lane => lane.nodeId === item.nodeId))
  const suggested = steps.findLast(item => item.projectActions?.some(action =>
    (action.name === 'write' || action.name === 'edit') && action.status === 'succeeded'))
  const stepId = selected ?? suggested?.id ?? ''
  const step = steps.find(item => item.id === stepId)
  const segments = path.split(/[\\/]/)
  const valid = isProjectPathShape(segments) && segments.every(isProjectFileSegment)
  return <Disclosure label={<><span>{text.title}</span>{count !== undefined && <span> · {count}</span>}</>}>
    {steps.length > 0 && <div className="workflow-run-form">
      <p className="wf-muted">{locale === 'ru'
        ? 'Текст ответа не создаёт артефакт. Чтобы сохранить снимок существующего файла, укажите шаг и путь от корня проекта.'
        : 'Reply text does not create an artifact. To save a snapshot of an existing file, choose a step and enter the project-relative path.'}</p>
      <FieldSelect label={text.step} value={stepId} onChange={value => { setSelected(value); setPath('') }}
        data={[{value:'',label:text.choose},...steps.map(item=>({value:item.id,
          label:item.label+(item.visitNumber && item.visitNumber>1?' · '+item.visitNumber:'')}))]}/>
      {step && <TextInput label={text.file} placeholder="reports/result.md" value={path} maxLength={1024}
        error={path && !valid ? text.invalid : undefined}
        onChange={event => { setSelected(stepId); setPath(event.currentTarget.value) }} />}
      {step && valid && <ProjectArtifactCapture key={JSON.stringify([step.id, step.turnId, segments])}
        projectId={run.projectId} segments={segments}
        scope={{ runId: run.id, activationId: step.id, ...(step.turnId ? { turnId: step.turnId } : {}) }}
        onSaved={() => reload(value => value + 1)} />}
    </div>}
    <ArtifactHistoryPane projectId={run.projectId} runId={run.id} refresh={refresh} onCount={setCount} />
  </Disclosure>
}
