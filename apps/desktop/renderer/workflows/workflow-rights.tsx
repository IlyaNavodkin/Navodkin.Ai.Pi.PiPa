import { workflowProjectTools } from '../../../../packages/contracts/workflow-tools'
import { useInterfaceLocale } from '../locale-provider'
import type { AgentRevision } from './workflow-model'

export function WorkflowRights({ revision }: { revision?: AgentRevision }) {
  const { locale } = useInterfaceLocale()
  const tools = revision?.settings && workflowProjectTools(revision.settings)
  if (!tools?.length) return null
  return <small className="wf-work-rights">
    {locale === 'ru' ? 'Изменения проекта' : 'Project changes'} · {tools.join(', ')}
    {tools.includes('powershell') && (locale === 'ru'
      ? ' · Команды выполняются с правами текущего пользователя Windows.'
      : ' · Commands run with the current Windows user’s permissions.')}
  </small>
}
