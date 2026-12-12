import { useEffect, useState } from 'react'
import { Button } from '@mantine/core'
import type { ComponentReport } from '../main/components'
import { useInterfaceLocale } from './locale-provider'

type Catalog = {
  models: readonly unknown[]
  loadingModels: boolean
  modelsError?: string
  refreshModels(): Promise<void>
  ensureModels(): void
}

export function useComponentCheck(connected: boolean, catalog: Catalog, open: () => void) {
  const ru = useInterfaceLocale().locale === 'ru'
  const [report, setReport] = useState<ComponentReport | null>()
  const [revision, retry] = useState(0)
  const { ensureModels, refreshModels, loadingModels, modelsError, models } = catalog
  useEffect(() => {
    let active = true
    async function read() {
      try {
        const result = await window.piPa.components()
        if (!active) return
        setReport(result)
        if (result.pi && connected) {
          if (revision) void refreshModels()
          else ensureModels()
        }
      } catch { if (active) setReport(null) }
    }
    void read()
    return () => { active = false }
  }, [revision, connected, ensureModels, refreshModels])

  const issues: [string, string][] = []
  const restore = report?.packaged
    ? ru ? 'Распакуйте полный архив Pi Pa в новую папку и запустите приложение оттуда.' : 'Extract the complete Pi Pa archive into a new folder and launch it there.'
    : ru ? 'В папке исходников выполните npm ci и npm run build.' : 'Run npm ci and npm run build in the source folder.'
  if (report === null) issues.push(ru ? ['Проверка недоступна', 'Перезапустите Pi Pa и проверьте компоненты ещё раз.']
    : ['Check unavailable', 'Restart Pi Pa and check components again.'])
  if (report) {
    if (!report.pi) issues.push([ru ? 'Pi SDK не найден' : 'Pi SDK missing', restore])
    else if (connected && !loadingModels && (modelsError || !models.length)) {
      issues.push([modelsError ? (ru ? 'Каталог Pi недоступен' : 'Pi catalogue unavailable') : (ru ? 'Нет моделей Pi' : 'No Pi models'),
        ru ? 'Проверьте настройки провайдера и ключ API. Если используете Pi CLI, откройте его и выполните /login. После изменения переменных среды перезапустите Pi Pa.'
          : 'Check your provider and API key. If using Pi CLI, open it and run /login. Restart Pi Pa after changing environment variables.'])
    }
    if (!report.mcp) issues.push([ru ? 'Pi MCP не найден' : 'Pi MCP missing', restore])
    if (!report.git) issues.push([ru ? 'Git не найден' : 'Git missing',
      ru ? 'Для Diff и рабочих копий установите Git, добавьте его в PATH и перезапустите Pi Pa.' : 'For diffs and worktrees, install Git, add it to PATH and restart Pi Pa.'])
    if (report.shell === false) issues.push(['Windows PowerShell', ru ? 'Восстановите Windows PowerShell для терминала и команд агента.' : 'Restore Windows PowerShell for terminal and agent commands.'])
    if (report.terminal === false) issues.push([ru ? 'Нет помощника терминала' : 'Terminal helper missing', report.packaged ? restore : 'npm run build:terminal'])
    if (report.checks === false) issues.push([ru ? 'Нет исполнителя проверок workflow' : 'Workflow runner missing', report.packaged ? restore : 'npm run build:workflow-check'])
  }
  const title = ru ? 'Компоненты приложения' : 'Application components'
  const pending = report === undefined || (report?.pi && connected && loadingModels)
  const label = issues[0]?.[0]
  const notice = label && <span role="status" className="component-notice">
    <Button size="compact-xs" color="orange" variant="light" onClick={open} title={title}
      aria-label={title + ' · ' + label}>
      <span className="component-label">{label}</span> ⚠ {issues.length}
    </Button>
  </span>
  const panel = <article aria-label={title} className="component-report">
    <header className="workspace-diagnostics-heading">
      <h2>{title}</h2>
      <Button variant="default" size="compact-sm" disabled={pending} onClick={() => {
        setReport(undefined)
        retry(n => n + 1)
      }}>{ru ? 'Проверить снова' : 'Check again'}</Button>
    </header>
    <div aria-live="polite">
      {issues.map(([name, detail]) => <p key={name}><strong>{name}</strong> · {detail}</p>)}
      {pending && <p>{ru ? 'Проверяем компоненты…' : 'Checking components…'}</p>}
      {report && !pending && !issues.length && <p>{ru ? 'Компоненты найдены.' : 'Components found.'}</p>}
      {report?.pi && !pending && connected && !modelsError && <p>{ru ? 'Доступно моделей Pi' : 'Available Pi models'} · {models.length}</p>}
    </div>
    {report && <small>{ru ? 'Pi SDK входит в приложение. Отдельная установка Pi CLI не требуется.' : 'Pi SDK is bundled. Pi CLI is optional.'}
      {!report.windows && (ru ? ' Терминал PowerShell и исполняемые проверки workflow доступны на Windows.' : 'PowerShell and executable workflow checks require Windows.')}
      {report.windows && !report.packaged && (!report.checks || !report.terminal) && (ru ? ' Для сборки помощников нужны MSVC и Windows SDK.' : 'Building helpers requires MSVC and the Windows SDK.')}</small>}
  </article>
  return { notice, panel }
}
