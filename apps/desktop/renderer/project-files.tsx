import { ProjectMedia, projectDrag } from './project-media'
import { MarkdownMessage } from './ui/markdown-message'
import { projectMediaType } from '../../../packages/contracts/files'
import {Icon} from './ui/lucide'
import {CopyText} from './ui/copy-text'
import {matchFile} from './ui/chat-state'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@mantine/core'
import type { Project } from '../../../packages/contracts'
import {
  isProjectFileSegment, isProjectPathShape, MAX_ATTACHED_FILE_CHARACTERS, type ProjectFileAttachment, type ProjectFilesRequest, type ProjectFilesResult,
} from '../../../packages/contracts/files'
import { ProjectFileRevert } from './project-file-revert'
import { ProjectArtifactCapture } from './artifact-panel'
import { useInterfaceLocale } from './locale-provider'
import { projectMessages } from './project-messages'
import { toggleTreeBranch } from './ui/file-tree'

const fileTreeCopy = {
  ru: { tree:'Дерево', flat:'Папка', limit:'Закройте ветку, чтобы открыть ещё одну.', tooDeep:'Слишком глубокий путь.' },
  en: { tree:'Tree', flat:'Folder', limit:'Collapse a folder to expand another.', tooDeep:'Path too deep.' },
} as const

type RequestState = { request: ProjectFilesRequest; refresh: number; result: ProjectFilesResult }

function useProjectFileRequest(request: ProjectFilesRequest | null, refresh: number) {
  const [state, setState] = useState<RequestState>()

  useEffect(() => {
    if (!request) return
    let active = true
    const kind = request.type === 'project.files.list' ? 'directory' : request.type==='project.files.media'?'media':'file'
    function finish(result: ProjectFilesResult) {
      if (active && request) setState({ request, refresh, result })
    }
    const fallback = { kind, status: 'unreadable' } as const
    void window.piPa.request(request).then(result => {
      finish('kind' in result && result.kind === kind ? result : fallback)
    }, () => finish(fallback))
    return () => { active = false }
  }, [request, refresh])

  return state?.request === request && state.refresh === refresh ? state.result : undefined
}

export function ProjectFilesPane({ project, openFile, lastChange, hidden, onAttach, attachmentsFull }: {
  project: Pick<Project, 'id' | 'title'>; openFile?:string[]; lastChange?: number; hidden: boolean; onAttach?(file: ProjectFileAttachment): void; attachmentsFull?: boolean
}) {
  const { locale } = useInterfaceLocale()
  const labels = projectMessages[locale].files
  const treeCopy = fileTreeCopy[locale]
  const [tree,setTree] = useState(true)
  const [raw,setRaw] = useState(false)
  const [large,enlarge] = useState(false)
  const [find,filter]=useState('')
  const [wrap,toggleWrap]=useState(false)
  const list=useRef<HTMLDivElement>(null)
  const field=useRef<HTMLInputElement>(null)
  const ru=locale==='ru'
  const hint=tree?(ru?'По открытым веткам':'Filter expanded folders'):(ru?'По текущей папке':'Filter this folder')
  const [branches,setBranches] = useState<ReadonlySet<string>>(() => new Set())
  const [branchLimit,setBranchLimit] = useState(false)
  const [segments, setSegments] = useState<string[]>([])
  const [selectedFile, setSelectedFile] = useState<string | null>(null)
  const [manualRefresh, setRefresh] = useState(0)
  useLayoutEffect(() => {
    if (!openFile?.length) return
    setBranches(new Set(openFile.slice(0,-1).map((_,i)=>openFile.slice(0,i+1).join('/'))))
    filter('')
    setSegments(openFile.slice(0,-1))
    setSelectedFile(openFile.at(-1) ?? null)
  }, [openFile])
  const refresh = manualRefresh + (lastChange ?? 0)
  const activeCrumb = useRef<HTMLButtonElement>(null)
  const restoreFocus = useRef(false)
  const listRequest = useMemo<ProjectFilesRequest>(() => ({
    type: 'project.files.list', projectId: project.id, segments,
  }), [project.id, segments])
  const readRequest = useMemo<ProjectFilesRequest | null>(() => selectedFile ? ({
    type: projectMediaType(selectedFile)?'project.files.media':'project.files.read', projectId: project.id, segments: [...segments, selectedFile],
  }) : null, [project.id, segments, selectedFile])
  const directory = useProjectFileRequest(tree || hidden ? null : listRequest, refresh)
  const markdown = /\.(md|markdown|mdown)$/i.test(selectedFile??'')
  useEffect(()=>{setRaw(false);if(!selectedFile)enlarge(false)},[selectedFile])
  const preview = useProjectFileRequest(hidden?null:readRequest, refresh)
  const items=directory?.kind==='directory'&&directory.status==='ok'?directory.entries.filter(e=>matchFile(e.name,segments.join('/'),find)):[]
  const folder = segments.at(-1) ?? project.title

  useLayoutEffect(() => {
    if (!restoreFocus.current) return
    restoreFocus.current = false
    activeCrumb.current?.focus()
  }, [segments])

  function navigate(path: string[]) {
    restoreFocus.current = true
    setSelectedFile(null);filter('')
    setSegments(path)
  }

  return (
    <section className="context-section project-files" data-large={large&&!!selectedFile} data-view={tree?'tree':'folder'} aria-label={labels.region} hidden={hidden}>
      <header className="project-files-heading">
        <nav className="project-files-path" aria-label={labels.path}>
          {[project.title, ...segments].map((name, index) => (
            <Button key={index} type="button" variant="subtle" className="button button-small button-quiet"
              ref={index === segments.length ? activeCrumb : undefined} title={name}
              aria-current={index === segments.length ? 'location' : undefined}
              onClick={() => { if (index !== segments.length) navigate(segments.slice(0, index)) }}>
              <bdi>{name}</bdi>
            </Button>
          ))}
        </nav>
        <div className="project-files-actions pipa-files-controls">
          <Button type="button" variant="default" className="button button-small button-quiet" aria-pressed={tree}
            onClick={() => {setTree(!tree);filter('')}}>{treeCopy.tree}</Button>
          <Button type="button" variant="default" className="button button-small button-quiet"
            aria-label={labels.parent} title={labels.parent} disabled={!segments.length}
            onClick={() => navigate(segments.slice(0, -1))}><Icon name="arrow-up" size={15}/></Button>
          <Button type="button" variant="default" className="button button-small button-quiet"
            aria-label={labels.refresh} title={labels.refresh} onClick={() => setRefresh(count => count + 1)}><Icon name="refresh" size={15}/></Button>
        </div>
      </header>
      <label className="pp-file-find">
        <Icon name="search" size={15}/>
        <input ref={field} type="search" placeholder={hint} aria-label={hint} spellCheck={false} value={find} maxLength={160}
          onChange={e=>filter(e.currentTarget.value)}
          onKeyDown={e=>{
            if(e.key==='Escape')filter('')
            if(e.key==='ArrowDown'||e.key==='Enter'){e.preventDefault();list.current?.querySelector<HTMLButtonElement>('button.project-files-entry')?.focus()}
          }}/>
        {!tree&&directory?.status==='ok'&&<small>{items.length}</small>}
      </label>
      <div className="project-files-directory" ref={list} onKeyDown={e=>{
        const target=(e.target as HTMLElement).closest<HTMLButtonElement>('button.project-files-entry')
        if(!target||e.altKey||e.metaKey||e.ctrlKey||e.nativeEvent.isComposing)return
        const buttons=Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button.project-files-entry'))
        const at=buttons.indexOf(target)
        if(['ArrowDown','ArrowUp','Home','End'].includes(e.key)){
          e.preventDefault()
          if(e.key==='ArrowUp'&&at===0)field.current?.focus()
          else buttons[e.key==='Home'?0:e.key==='End'?buttons.length-1:at+(e.key==='ArrowDown'?1:-1)]?.focus()
        }else if(tree&&(e.key==='ArrowRight'||e.key==='ArrowLeft')){
          const open=target.getAttribute('aria-expanded')
          e.preventDefault()
          if(e.key==='ArrowRight'&&open==='false'||e.key==='ArrowLeft'&&open==='true')target.click()
          else if(e.key==='ArrowRight'&&open==='true')buttons[at+1]?.focus()
          else if(e.key==='ArrowLeft')target.closest('ul')?.parentElement?.querySelector<HTMLButtonElement>(':scope > button.project-files-entry')?.focus()
        }else if(e.key==='/'){e.preventDefault();field.current?.focus()}
      }}>
        {tree && !hidden ? <>
          {branchLimit && <p className="project-files-notice" role="status">{treeCopy.limit}</p>}
          <ProjectTreeFolder query={find} projectId={project.id} segments={emptyTreePath} refresh={refresh} branches={branches}
            current={readRequest?.segments.join('/')} onToggle={branch => {
              const next=toggleTreeBranch(branches,branch)
              setBranchLimit(next===branches)
              if(next!==branches)setBranches(next)
            }} onSelect={path => { setSegments(path.slice(0,-1)); setSelectedFile(path.at(-1)??null) }}/>
        </> : directory?.kind === 'directory' ? directory.status === 'ok' ? (
        <>
          {items.length ? (
            <ul className="project-files-entries" aria-label={labels.entries}>
              {items.map(entry => (
                <li key={entry.name}>
                  {entry.type === 'blocked' ? (
                    <span className="project-files-entry-blocked">
                      <bdi>{entry.name}</bdi><small>{labels.blocked}</small>
                    </span>
                  ) : (
                    <Button type="button" variant="subtle" className="button button-small button-quiet project-files-entry"
                      {...projectDrag(project.id,[...segments,entry.name],entry.type==='directory')} title={entry.name}
                      aria-current={selectedFile === entry.name ? 'true' : undefined}
                      onClick={() => entry.type === 'directory' ? navigate([...segments, entry.name]) : setSelectedFile(entry.name)}>
                      <span className="project-files-entry-icon" aria-hidden="true"><Icon name={entry.type==='directory'?'folder':'file'} size={15}/></span>
                      <bdi>{entry.name}</bdi>
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          ) : <p className="project-files-notice">{find?(ru?'В папке нет совпадений':'No matches in this folder'):labels.emptyDirectory}</p>}
          {directory.truncated && <p className="project-files-notice">{labels.truncated}</p>}
        </>
      ) : <p className="project-files-notice" role="status">{labels.issues[directory.status]}</p> :
        <p className="project-files-notice" role="status">{labels.openingFolder[0]}<bdi>{folder}</bdi>{labels.openingFolder[1]}</p>}
      </div>
      {readRequest && selectedFile && (
        <figure className="project-file-preview" data-wrap={wrap} aria-label={labels.preview}>
          <figcaption>
            <bdi>{selectedFile}</bdi>
            <button type="button" className="pipa-quiet-action" aria-pressed={large} onClick={()=>enlarge(!large)}>
              {large?(ru?'К дереву':'Show tree'):(ru?'Развернуть':'Expand')}
            </button>
            <button className="pipa-quiet-action" type="button" aria-label={ru?'Закрыть предпросмотр':'Close preview'}
              onClick={()=>{setSelectedFile(null);field.current?.focus()}}><Icon name="close" size={15}/></button>
            {preview?.kind === 'file' && preview.status === 'ok' && <div className="project-files-actions">
              <small>{preview.sizeBytes.toLocaleString(locale)} B</small>
              {markdown&&<button type="button" className="pipa-quiet-action" onClick={()=>setRaw(!raw)}>{raw?(ru?'Чтение':'Read'):(ru?'Исходник':'Source')}</button>}
              <CopyText text={preview.text}/>
              <button className="pipa-quiet-action" aria-pressed={wrap} type="button" onClick={()=>toggleWrap(!wrap)}>{ru?'Перенос':'Wrap'}</button>
              {onAttach && <Button
                type="button" className="button button-small" variant="default"
                disabled={attachmentsFull || preview.text.length > MAX_ATTACHED_FILE_CHARACTERS}
                title={attachmentsFull ? labels.attachmentsFull : preview.text.length > MAX_ATTACHED_FILE_CHARACTERS ? labels.attachmentLimit : undefined}
                onClick={() => onAttach({ projectId: project.id, segments: readRequest.segments, text: preview.text })}
              >{labels.attach}</Button>}
              <ProjectFileRevert key={readRequest.segments.join('/')} projectId={project.id} segments={readRequest.segments}
                onApplied={() => setRefresh(count => count + 1)} />
            </div>}
          </figcaption>
          {preview?.kind==='media'?<ProjectMedia key={readRequest.segments.join('/')} name={selectedFile} result={preview}/>:
          preview?.kind === 'file' ? preview.status === 'ok' ? (
            preview.text ? markdown&&!raw?<div className="pp-markdown-preview" tabIndex={0}><MarkdownMessage text={preview.text}
              limitedLabel={ru?'Упрощённое отображение':'Simplified view'} onOpenLink={href=>void window.piPa.openMessageLink(href,locale)}/></div> : <pre tabIndex={0}>{preview.text}</pre> : <p className="project-files-notice">{labels.emptyFile}</p>
          ) : <p className="project-files-notice" role="status">{labels.issues[preview.status]}</p> :
            <p className="project-files-notice" role="status">{labels.reading}</p>}
          <ProjectArtifactCapture key={readRequest.segments.join('/')} projectId={project.id} segments={readRequest.segments} />
        </figure>
      )}
      {readRequest&&selectedFile&&<FileTreeDivider ru={ru}/>}
    </section>
  )
}

const treeWidthKey='pipa.ui.tree-width.v1'
function FileTreeDivider({ru}:{ru:boolean}){
  const divider=useRef<HTMLDivElement>(null)
  const drag=useRef<{id:number;x:number;width:number}|null>(null)
  const [available,measure]=useState(0)
  const [preferred,setWidth]=useState(()=>{
    try{return Number(localStorage.getItem(treeWidthKey))||0}catch{return 0}
  })
  const min=210,max=Math.max(min,available-250)
  const clamp=(n:number)=>Math.round(Math.min(max,Math.max(min,n)))
  const width=clamp(preferred||available*.32)
  useLayoutEffect(()=>{
    const panel=divider.current!.parentElement!
    const observer=new ResizeObserver(([entry])=>measure(entry.contentRect.width))
    observer.observe(panel)
    return ()=>observer.disconnect()
  },[])
  useLayoutEffect(()=>{
    const panel=divider.current!.parentElement!
    panel.style.setProperty('--tree-width',width+'px')
    return ()=>{panel.style.removeProperty('--tree-width')}
  },[width])
  useEffect(()=>{
    const timer=setTimeout(()=>{try{localStorage.setItem(treeWidthKey,String(preferred))}catch{/* session only */}},150)
    return ()=>clearTimeout(timer)
  },[preferred])
  const label=ru?'Ширина дерева файлов':'File tree width'
  return <div ref={divider} className="pp-files-divider" role="separator" aria-orientation="vertical"
    tabIndex={0} aria-label={label} aria-valuenow={width} aria-valuemin={min} aria-valuemax={max}
    title={ru?'Потяните для изменения ширины. Двойной щелчок для сброса.':'Drag to resize. Double-click to reset.'}
    onDoubleClick={()=>setWidth(0)}
    onPointerDown={e=>{
      if(e.button!==0||!e.isPrimary)return
      e.currentTarget.setPointerCapture(e.pointerId)
      drag.current={id:e.pointerId,x:e.clientX,width}
    }}
    onPointerMove={e=>{
      const start=drag.current
      if(start?.id===e.pointerId)setWidth(clamp(start.width+e.clientX-start.x))
    }}
    onLostPointerCapture={()=>{drag.current=null}}
    onKeyDown={e=>{
      const step=e.shiftKey?48:12
      const next=({ArrowLeft:clamp(width-step),ArrowRight:clamp(width+step),Home:min,End:max,Enter:0} as Record<string,number>)[e.key]
      if(typeof next==='number'){e.preventDefault();e.stopPropagation();setWidth(next)}
    }}/>
}

const emptyTreePath: string[] = []
interface TreeProps {
  query:string
  projectId: string; segments: string[]; refresh: number; branches: ReadonlySet<string>; current?: string
  onToggle(path: string): void; onSelect(path: string[]): void
}

function ProjectTreeFolder(props: TreeProps) {
  const { locale } = useInterfaceLocale()
  const labels = projectMessages[locale].files
  const { projectId, segments, refresh, branches, current, onToggle, onSelect } = props
  const directoryKey=segments.join('/')
  const request = useMemo<ProjectFilesRequest>(() => ({type:'project.files.list', projectId, segments:directoryKey ? directoryKey.split('/') : []}),
    [projectId,directoryKey])
  const directory = useProjectFileRequest(request,refresh)
  if (directory?.kind !== 'directory') return <p className="project-files-notice" role="status">{labels.openingFolder[0]}<bdi>{segments.at(-1)??'/'}</bdi>{labels.openingFolder[1]}</p>
  if (directory.status !== 'ok') return <p className="project-files-notice" role="status">{labels.issues[directory.status]}</p>
  return <>
    <ul className="project-files-entries pipa-file-tree" aria-label={segments.at(-1)??labels.entries}>
      {directory.entries.map(entry => {
        const path=[...segments,entry.name]
        const key=path.join('/')
        const allowed=entry.type!=='blocked' && isProjectPathShape(path) && isProjectFileSegment(entry.name)
        const folder=entry.type==='directory'
        const expanded=folder && branches.has(key)
        if(!expanded&&!matchFile(entry.name,directoryKey,props.query))return null
        return <li key={entry.name}>
          {allowed?<Button type="button" variant="subtle" className="button button-small button-quiet project-files-entry"
            {...projectDrag(projectId,path,folder)} title={entry.name} aria-expanded={folder?expanded:undefined} aria-current={current===key?'true':undefined}
            onClick={()=>folder?onToggle(key):onSelect(path)}>
            <span className="project-files-entry-icon" aria-hidden="true">{folder?<><Icon name={expanded?'chevron-down':'chevron-right'} size={12}/><Icon name="folder" size={14}/></>:<Icon name="file" size={15}/>}</span><bdi>{entry.name}</bdi>
          </Button>:<span className="project-files-entry-blocked"><bdi>{entry.name}</bdi><small>{entry.type==='blocked'?labels.blocked:fileTreeCopy[locale].tooDeep}</small></span>}
          {allowed&&expanded&&<ProjectTreeFolder {...props} segments={path}/>}
        </li>
      })}
    </ul>
    {!directory.entries.length&&<p className="project-files-notice">{labels.emptyDirectory}</p>}
    {directory.truncated&&<p className="project-files-notice">{labels.truncated}</p>}
  </>
}
