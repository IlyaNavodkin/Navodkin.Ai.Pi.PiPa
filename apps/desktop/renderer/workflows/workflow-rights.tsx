import { workflowProjectTools } from '../../../../packages/contracts/workflow-tools'
import { useInterfaceLocale } from '../locale-provider'
import type { AgentRevision } from './workflow-model'

export function WorkflowRights({ revision, compact = false }: { revision?: AgentRevision; compact?: boolean }) {
  const { locale } = useInterfaceLocale()
  const ru = locale === 'ru'
  if (!revision?.settings) return null
  const tools = workflowProjectTools(revision.settings)
  const files = tools.includes('write')
    ? (ru ? 'Создание и перезапись файлов' : 'Create and overwrite files')
    : tools.includes('edit')
      ? (ru ? 'Правка существующих файлов' : 'Edit existing files')
      : (ru ? 'Без write и edit' : 'No write or edit tools')
  return <small className="wf-work-rights">
    {files}{tools.length > 0 && ' · ' + tools.join(', ')}
    {tools.includes('powershell') && (ru
      ? ' · Команды выполняются с правами текущего пользователя Windows.'
      : ' · Commands run with the current Windows user’s permissions.')}
    {!compact && !tools.includes('write') && (ru
      ? ' Для создания файлов включите write у агента и выберите здесь новую ревизию.'
      : ' To create files, enable write for the agent and select its new revision here.')}
  </small>
}
