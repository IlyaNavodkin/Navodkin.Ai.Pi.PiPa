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
  const [opened, setOpened] = useState(false)
  const [stepId, setStepId] = useState('')
  const [path, setPath] = useState('')
  const [refresh, reload] = useState(0)
  const steps = run.activations.filter(item => (item.kind === 'agent' || item.kind === 'check') &&
    !run.parallel?.lanes.some(lane => lane.nodeId === item.nodeId))
  const step = steps.find(item => item.id === stepId)
  const segments = path.split(/[\\/]/)
  const valid = isProjectPathShape(segments) && segments.every(isProjectFileSegment)
  return <Disclosure onToggle={event => setOpened(event.currentTarget.open)} label={<>{text.title}</>}>
    {opened && <>
      {steps.length > 0 && <div className="workflow-run-form">
        <FieldSelect label={text.step} value={stepId} onChange={setStepId}
          data={[{value:'',label:text.choose},...steps.map(item=>({value:item.id,
            label:item.label+(item.visitNumber && item.visitNumber>1?' · '+item.visitNumber:'')}))]}/>
        {step && <TextInput label={text.file} value={path} maxLength={1024} error={path && !valid ? text.invalid : undefined}
          onChange={event => setPath(event.currentTarget.value)} />}
        {step && valid && <ProjectArtifactCapture key={JSON.stringify([step.id, step.turnId, segments])}
          projectId={run.projectId} segments={segments}
          scope={{ runId: run.id, activationId: step.id, ...(step.turnId ? { turnId: step.turnId } : {}) }}
          onSaved={() => reload(value => value + 1)} />}
      </div>}
      <ArtifactHistoryPane projectId={run.projectId} runId={run.id} refresh={refresh} />
    </>}
  </Disclosure>
}
