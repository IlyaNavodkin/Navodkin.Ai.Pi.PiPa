import { lazy, Suspense, useEffect, useState } from 'react'
import {Icon} from './ui/lucide'
import { Button } from '@mantine/core'
import type { Project } from '../../../packages/contracts'
import type { ProjectFileAttachment } from '../../../packages/contracts/files'
import { ProjectBrowser, type ProjectBrowserProps } from './project-browser'
import { ProjectFilesPane } from './project-files'
import { ProjectDiffPane } from './project-diff'
import { ArtifactHistoryPane } from './artifact-panel'
import { artifactMessages } from './artifact-messages'
import { useInterfaceLocale } from './locale-provider'
import { projectMessages } from './project-messages'
import { terminalMessages } from './terminal-messages'

type ContextTab = 'files' | 'artifacts' | 'browser' | 'diff' | 'terminal'
const tabs: ContextTab[] = ['browser', 'files', 'artifacts', 'diff', 'terminal']
const icons = {browser:'globe',files:'folder',artifacts:'file',diff:'branch',terminal:'command'} as const
const ProjectTerminal = lazy(() => import('./project-terminal.js').then(module => ({ default: module.ProjectTerminal })))
export function ContextPreview({ browser, browserOpenRequest,fileOpenRequest,fileSegments, project, lastChange, onAttachFile, attachmentsFull }: {
  browser?: ProjectBrowserProps; browserOpenRequest?: number; fileOpenRequest?:number; fileSegments?:string[]; project?: Pick<Project, 'id' | 'title'>;
  lastChange?: number; onAttachFile?(file: ProjectFileAttachment): void; attachmentsFull?: boolean
}) {
  const { locale } = useInterfaceLocale()
  const [view, setView] = useState<ContextTab>('files')
  useEffect(() => {
    if((browserOpenRequest??0)>(fileOpenRequest??0))setView('browser')
    else if(fileOpenRequest!==undefined)setView('files')
  },[browserOpenRequest,fileOpenRequest])
  const active = view==='browser'&&!browser?'files':view
  const labels={...projectMessages[locale].context,artifacts:artifactMessages[locale].title}
  if(!project)return <p className="context-section pipa-tree-empty">{locale==='ru'?'Выберите проект.':'Select a project.'}</p>
  return <div className="workspace-context">
    <div className="context-tabs" role="group" aria-label={labels.tools}>
      {tabs.filter(tab=>tab!=='browser'||browser).map(tab=><Button key={tab} variant="default" className="button button-small button-quiet"
        aria-label={labels[tab]} title={labels[tab]} aria-pressed={tab===active} onClick={()=>setView(tab)}>
          <Icon name={icons[tab]} size={14}/><span className="pp-context-label">{labels[tab]}</span>
        </Button>)}
    </div>
    <ProjectFilesPane key={project.id} project={project} openFile={fileSegments} lastChange={lastChange} hidden={active!=='files'} onAttach={onAttachFile} attachmentsFull={attachmentsFull}/>
    {active==='browser'&&browser?<ProjectBrowser key={browser.projectId+':'+browser.conversationId} {...browser}/>:
      active==='diff'?<ProjectDiffPane key={project.id} projectId={project.id}/>:
      active==='artifacts'?<ArtifactHistoryPane key={project.id} projectId={project.id} className="context-section"/>:
      active==='terminal'?<Suspense fallback={<p className="context-section" role="status">{terminalMessages[locale].attaching}</p>}>
        <ProjectTerminal key={project.id} project={project}/></Suspense>:null}
  </div>
}
