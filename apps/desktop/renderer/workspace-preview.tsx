import {CaptureViewer} from './ui/browser-capture-card'
import type {BrowserCapture} from '../../../packages/contracts/browser-capture'
import { CollapsedDock } from './workspace-layout'
import { useContext, useEffect, useState } from 'react'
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

type ContextTab = 'files' | 'artifacts' | 'browser' | 'diff'
const tabs: ContextTab[] = ['browser', 'files', 'artifacts', 'diff']
const icons = {browser:'globe',files:'folder',artifacts:'file',diff:'branch'} as const
export function ContextPreview({ capture, closeCapture, browser, browserOpenRequest,fileOpenRequest,fileSegments, project, lastChange, onAttachFile, attachmentsFull }: {
  capture?:BrowserCapture; closeCapture?:()=>void
  browser?: ProjectBrowserProps; browserOpenRequest?: number; fileOpenRequest?:number; fileSegments?:string[]; project?: Pick<Project, 'id' | 'title'>;
  lastChange?: number; onAttachFile?(file: ProjectFileAttachment): void; attachmentsFull?: boolean
}) {
  const { locale } = useInterfaceLocale()
  const expand=useContext(CollapsedDock)
  const [view, setView] = useState<ContextTab>('files')
  useEffect(() => {
    if((browserOpenRequest??0)>(fileOpenRequest??0))setView('browser')
    else if(fileOpenRequest!==undefined)setView('files')
  },[browserOpenRequest,fileOpenRequest])
  const active = view==='browser'&&!browser?'files':view
  const labels={...projectMessages[locale].context,artifacts:artifactMessages[locale].title}
  if(!project)return expand?null:<p className="context-section pipa-tree-empty">{locale==='ru'?'Выберите проект.':'Select a project.'}</p>
  return <div className="workspace-context">
    <div className="context-tabs" role="group" aria-label={labels.tools}>
      {tabs.filter(tab=>tab!=='browser'||browser).map(tab=><Button key={tab} variant="default" className="button button-small button-quiet"
        aria-label={labels[tab]} title={labels[tab]} aria-pressed={tab===active} onClick={()=>{setView(tab);expand?.()}}>
          <Icon name={icons[tab]} size={14}/><span className="pp-context-label">{labels[tab]}</span>
        </Button>)}
    </div>
    <ProjectFilesPane key={project.id} project={project} openFile={fileSegments} lastChange={lastChange} hidden={active!=='files'||!!capture} onAttach={onAttachFile} attachmentsFull={attachmentsFull}/>
    {active==='files'&&capture&&closeCapture&&<CaptureViewer key={capture.id} capture={capture} close={closeCapture}/>}
    {active==='browser'&&browser?<ProjectBrowser key={browser.projectId+':'+browser.conversationId} {...browser}/>:
      active==='diff'?<ProjectDiffPane key={project.id} projectId={project.id}/>:
      active==='artifacts'?<ArtifactHistoryPane key={project.id} projectId={project.id} className="context-section"/>:
      null}
  </div>
}
