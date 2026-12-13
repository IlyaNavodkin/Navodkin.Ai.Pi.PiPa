// Browser-only fixture for the actual desktop renderer. No server API or desktop profile.
const examples=[]
const exampleWorkflows=[]
const project = { id: 'demo', title: 'Studio Atlas · Демо', root: '/demo/Studio Atlas' }
const chats = ['Поиск по задачам', 'Обновление навигации', 'План релиза'].map((title, index) => ({
  id: 'demo-' + index, projectId: project.id, title, mode: 'work', modeVersion: 0,
}))
const turns = [
  {
    message: 'Почему поиск не находит «дизайн», если ввести слово с пробелами?',
    text: 'В `search.js` пробелы по краям запроса сохраняются. Убери их перед сравнением.\n\n```js\nconst query = search.trim().toLowerCase()\n```\n\nПробелы внутри названия сохранятся.',
  },
  {
    message: 'Какие тесты добавить?',
    text: 'Проверь три случая на одном наборе задач.\n\n- **Пробелы по краям** — результаты совпадают с обычным запросом.\n- **Смешанный регистр** — «ДиЗайн» находит «Дизайн».\n- **Пустая строка** — виден весь список.',
  },
].map((turn, i) => ({...turn, id:'turn-'+i, historySeq:i+1, conversationId:chats[0].id,
  status:'succeeded', error:null, mode:'work', agentRevision:null}))
// Test the three title bar states with ?state=running and ?state=question.
const state = new URLSearchParams(location.search).get('state')
const agents = [
  ['Атлас','Проверяет интерфейс и адаптивность','orbit','fern'],
  ['Луна','Ищет ошибки и предлагает тесты','beam','iris'],
  ['Пиксель','Разбирает изменения в коде','grid','dusk'],
  ['Персик','Готовит документацию','initials','clay'],
].map(([name,description,avatar,avatarTone],i)=>{
  const draft={name,description,avatar,avatarTone,model:'demo/preview',thinking:'medium',
    instructions:description+'. Объясняй результат на русском языке.',piTools:['read','grep','ls','find'],mcpTools:[]}
  const id='agent-'+i
  return {id,name,draft,draftVersion:1,revisions:[{id:id+'-1',name,number:1,draftVersion:1,settings:draft}]}
})
const runs=[],questions=[]
if(state==='running'||state==='question'){
  turns.push({...turns[0],id:'turn-3',historySeq:3,conversationId:chats[1].id,status:'running',message:'Проверь навигацию',text:''})
  const now=new Date().toISOString()
  runs.push({id:'demo-run',projectId:project.id,workflowName:'Проверка релиза · Демо',status:'running',createdAt:now,updatedAt:now,revisionNumber:1})
  if(state==='question')questions.push({id:'demo-question',turnId:'turn-3',version:1,choices:['Для телефона','Для компьютера','Для обоих'],status:'pending',projectId:project.id,conversationId:chats[1].id,
    question:'Для каких экранов проверить навигацию?',createdAt:now,expiresAt:new Date(Date.now()+90000).toISOString()})
}
const files = new Map([
  ['src/search.js', 'export function filterTasks(tasks, search) {\n  const query = search.toLowerCase()\n  return tasks.filter(task => task.title.toLowerCase().includes(query))\n}'],
  ['README.md', '# Studio Atlas\n\nДемонстрационный проект Pi Pa.'],
])
const zero = {input:0, output:0, cacheRead:0, cacheWrite:0}
const unavailable = async () => { throw new Error('В деморежиме действие недоступно. Откройте Pi Pa Desktop.') }
const subscribe = () => () => {}
const listeners = new Set()
let seq=turns.length
const publish=turn=>{
  const event={type:'turn',seq:++seq,turn:{...turn}}
  for(const listener of listeners)listener(event)
}
if(state==='queue'){
  for(const message of ['Проверь поиск по задачам','Добавь тесты на пробелы','Обнови документацию']){
    turns.push({id:'demo-q'+seq,conversationId:chats[0].id,historySeq:++seq,message,text:'',status:'queued',
      error:null,queue:{paused:true,position:seq,next:false}})
  }
}
// Isolated preview state. No provider, background execution or persistent profile.
function previewQueue({conversationId,action,turnId,targetId,message,type}){
  if(state!=='queue')return unavailable()
  const rows=turns.filter(t=>t.conversationId===conversationId&&t.status==='queued').sort((a,b)=>a.queue.position-b.queue.position)
  const row=rows.find(t=>t.id===turnId)
  if(type==='turn.send'){
    const turn={id:'demo-q'+seq,conversationId,historySeq:seq+1,message,text:'',status:'queued',error:null,
      queue:{position:seq+1,paused:!!rows[0]?.queue.paused,next:false}}
    turns.push(turn);publish(turn);return turn
  }
  if(action==='edit')row.message=message
  if(type==='turn.abort')row.status='cancelled'
  if(action==='move'){
    const to=rows.findIndex(t=>t.id===targetId)
    rows.splice(rows.indexOf(row),1);rows.splice(to,0,row)
  }
  rows.forEach((item,position)=>{
    if(action==='clear')item.status='cancelled'
    if(action==='resume'||(action==='send'&&item===row)){
      item.status='succeeded';item.text='Демо · Pi не подключён';item.historySeq=seq+1
    }
    item.queue=item.status==='queued'?{position,paused:action==='pause'||item.queue.paused,next:false}:undefined
    publish(item)
  })
  return row??rows[0]
}
const noop = async () => {}

async function request({type, locale, selection, token, conversationId, questionId, decision, segments, mode, id, settings, model, thinking, expectedVersion, agentRevisionId}) {
  switch (type) {
    case 'turn.abort': case 'chat.queue': case 'turn.send':return previewQueue(arguments[0])
    case 'snapshot': return {projects:[project,...examples.map(item=>item.project)], conversations:chats.slice(), turns:structuredClone(turns), watermark:seq}
    case 'chat.history.page': return {kind:'chat_history_page', conversationId,
      turns:structuredClone(turns.filter(t => t.conversationId === conversationId)), modeChanges:[]}
    case 'conversation.config': {
      const chat=chats.find(c=>c.id===conversationId)
      if(!chat||(chat.config?.version??0)!==expectedVersion)return unavailable()
      chat.config={model,thinking,version:expectedVersion+1}
      return {...chat}
    }
    case 'conversation.mode': {
      const chat = chats.find(c => c.id === conversationId)
      if (!chat) return unavailable()
      Object.assign(chat,{mode,modeVersion:chat.modeVersion+1})
      return {...chat}
    }
    case 'agent.list': return {agents:agents.slice()}
    case 'agent.save':
    case 'agent.publish': {
      const index=agents.findIndex(agent=>agent.id===id)
      const prev=agents[index]
      if((prev?.draftVersion??0)!==expectedVersion) return unavailable()
      const draft=settings??prev.draft
      const revisions=prev?.revisions.slice()??[]
      const draftVersion=expectedVersion+Number(type==='agent.save')
      if(type==='agent.publish') revisions.push({id:id+'-'+(revisions.length+1),name:draft.name,
        number:revisions.length+1,draftVersion,settings:draft})
      const agent={id,name:draft.name,draft,draftVersion,revisions}
      agents[index<0?agents.length:index]=agent
      return agent
    }
    case 'conversation.create': {
      const chat={id:crypto.randomUUID(),title:'Чат '+(chats.length+1),projectId:project.id,mode,modeVersion:0,agentRevisionId}
      chats.push(chat)
      return chat
    }
    case 'conversation.agent': {
      const chat=chats.find(c=>c.id===conversationId)
      if(!chat)return unavailable()
      return {...chat,agentRevisionId,agentBindingVersion:expectedVersion+1}
    }
    case 'chat.group.list': return {kind:'chat_groups',projectId:project.id,groups:[],placements:[]}
    case 'skill.list': return {kind:'skill_catalog',candidates:[],diagnostics:[],snapshots:[]}
    case 'mcp.list': return {kind:'mcp_catalog',tools:[]}
    case 'pi.models.list': return {models:[{id:'demo/preview', name:'Демо · UI', thinking:true, thinkingLevels:['off','minimal','low','medium','high','xhigh','max']},
      {id:'demo/quick', name:'Демо · Flash', thinking:false, thinkingLevels:['off']}]}
    case 'recovery.list': return {kind:'recovery_inbox',items:[]}
    case 'workspace.diagnostics': return {
      schemaVersion:0, projectCount:1, conversationCount:chats.length,
      pi:{active:0,idle:0,retiring:0},workflowCounts:{running:runs.length,paused:0,waitingApproval:0},
      turnCounts:{queuedOrdinary:turns.filter(t=>t.status==='queued').length,queuedSupplemental:0,running:turns.filter(t=>t.status==='running').length,interrupted:0},
    }
    case 'memory.report': {
      const time = new Date().toISOString()
      return {kind:'memory.report',time,profileBytes:8192,freeBytes:2**34,diskBytes:2**36,
        dbBytes:8192,walBytes:0,reusableBytes:0,cacheBytes:0,ramBytes:0,processes:0,warnings:[],
        quota:{bytes:0,maxBytes:2**28,count:0,maxCount:500,maxPerTurn:10},
        chats:chats.map(({id,title})=>{
          const rows=turns.filter(t=>t.conversationId===id)
          const bytes=new Blob(rows.map(t=>t.message+t.text)).size
          return {id,title,projectId:project.id,project:project.title,updated:time,bytes,messageBytes:bytes,
            messages:rows.length,objects:[],busy:rows.some(t=>t.status==='running'),compact:false,turnCaptures:0}
        })}
    }
    case 'memory.preview': {
      if(selection.mode!=='delete-chat')return unavailable()
      const id=selection.chatIds[0]
      return {kind:'memory.plan',token:id,count:1,bytes:0,rows:[{id,count:1,bytes:0}]}
    }
    case 'memory.clear': {
      const index=chats.findIndex(c=>c.id===token)
      if(selection.mode!=='delete-chat'||selection.chatIds[0]!==token||index<0)return unavailable()
      chats.splice(index,1)
      for(let i=turns.length-1;i>=0;i--)if(turns[i].conversationId===token)turns.splice(i,1)
      return {kind:'memory.result',outcome:'applied',bytes:0,rows:[{id:token,bytes:0}]}
    }
    case 'workspace.shelf.list': return {kind:'workspace_shelf', entries:[]}
    case 'workflow.run.list': return {runs}
    case 'workflow.example.list':return {examples:examples.slice()}
    case 'workflow.example.install':{
      const current=examples.find(item=>item.id===id)
      if(current)return {examples:[current]}
      const {workflowExample}=await import('../../packages/contracts/workflow-examples')
      const spec=workflowExample(id,locale)
      const workflowId='demo-workflow-'+id
      const item={id,workflowId,project:{id:'demo-example-'+id,title:spec.title,root:'/demo/'+id}}
      const revisions=await Promise.all(spec.agents.map(async(settings,i)=>{
        const key=workflowId+'-'+i
        await request({type:'agent.save',id:key,expectedVersion:0,settings})
        const result=await request({type:'agent.publish',id:key,expectedVersion:1})
        return result.revisions[0].id
      }))
      const draft=spec.graph(revisions)
      examples.push(item)
      exampleWorkflows.push({id:workflowId,draft,draftVersion:1,revisions:[{id:workflowId+'-1',name:draft.name,number:1,draftVersion:1}]})
      return {examples:[item]}
    }
    case 'workflow.list': return {workflows:exampleWorkflows.slice()}
    case 'workflow.approval.list': return {approvals:[]}
    case 'human.questions.list': return {kind:'human_questions', questions:questions.filter(q=>!conversationId||q.conversationId===conversationId)}
    case 'human.question.decide': {
      const q=questions.find(item=>item.id===questionId&&item.conversationId===conversationId)
      if(!q||q.status!=='pending'||q.version!==expectedVersion)return unavailable()
      q.status=decision.kind==='answer'?'answered':'cancelled'
      q.version++
      q.decision=decision
      const turn=turns.find(t=>t.id===q.turnId)
      turn.status='succeeded'
      turn.text=q.status==='answered'?'Демо · Ответ получен.':'Демо · Вопрос отменён.'
      publish(turn)
      return {kind:'human_question',question:q}
    }
    case 'artifact.list': return {kind:'artifact_page', artifacts:[]}
    case 'project.diff.read': return {kind:'git_diff', status:'ok', text:'', truncated:false}
    case 'project.files.list': return {kind:'directory', status:'ok', truncated:false,
      entries:segments.length ? [{name:'search.js', type:'file'}] : [{name:'src', type:'directory'}, {name:'README.md', type:'file'}, {name:'atlas.svg', type:'file'}, {name:'signal.wav',type:'file'}]}
    case 'project.files.media': {
      if(segments[0]==='atlas.svg')return {kind:'media',status:'ok',mime:'image/svg+xml',base64:btoa(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 180"><rect width="360" height="180" rx="18" fill="#26272d"/><circle cx="180" cy="82" r="52" fill="#bce868"/><path stroke="#26272d" d="M167 72v9m26-9v9m-19 11q6 6 12 0" fill="none" stroke-width="5" stroke-linecap="round"/><text x="180" y="160" fill="white" text-anchor="middle" font-family="sans-serif">Studio Atlas</text></svg>')}
      const buf=new ArrayBuffer(4044), view=new DataView(buf)
      for(const [offset,label] of [[0,'RIFF'],[8,'WAVEfmt '],[36,'data']]) Array.from(label,(v,i)=>view.setUint8(offset+i,v.charCodeAt(0)))
      for(const [offset,value] of [[4,4036],[16,16],[24,8000],[28,8000],[40,4000]])view.setUint32(offset,value,true)
      for(const [offset,value] of [[20,1],[22,1],[32,1],[34,8]])view.setUint16(offset,value,true)
      for(let i=0;i<4000;i++)view.setUint8(i+44,128+28*Math.sin(i*Math.PI*.11)*(1-i/4000))
      return {kind:'media',status:'ok',mime:'audio/wav',base64:btoa(String.fromCharCode(...new Uint8Array(buf)))}
    }
    case 'project.files.read': {
      const text = files.get(segments.join('/'))
      return text ? {kind:'file', status:'ok', text, sizeBytes:new Blob([text]).size} : {kind:'file', status:'not_found'}
    }
    case 'usage.report': return {kind:'usage', total:zero, undated:zero, timeline:[], breakdown:[], more:false}
    case 'logs.read': return {kind:'logs', entries:[], bytes:0, capacity:0, degraded:false, more:false}
    default: return unavailable()
  }
}

if (!window.piPa) {
  window.piPa = {
    platform:'web', region:__PIPA_PREVIEW_REGION__, request, components:async () => ({pi:true, mcp:true, git:true, packaged:false}),
    onEvent:callback=>{listeners.add(callback);return ()=>listeners.delete(callback)}, onFailure:subscribe, onNotice:subscribe, onBrowserState:subscribe,
    onBrowserShortcut:subscribe, onRevealBrowser:subscribe,
    setTitlebarTheme:noop, setInterfaceLocale:noop, setNoticePrefs:noop, setBrowserOwner:noop,
    browser:async () => null, selectProject:unavailable,
    backupProfile:unavailable, restoreProfile:unavailable, openRestoredProfile:unavailable,
    revealSkill:unavailable, openMessageLink:unavailable, exportDefinition:unavailable,
    exportArtifact:unavailable, exportWorkflowRun:unavailable, readBrowserCapture:unavailable,
    pickBrowser:unavailable, annotateBrowser:unavailable,
    copyMessageText:async text => { await navigator.clipboard.writeText(text); return true },
  }
  const styles = document.createElement('style')
  styles.textContent = '.workbench-brand::after { content:"Демо"; font-size:11px; color:var(--muted); background:var(--pp-fill); border-radius:6px; padding:2px 5px } @media(max-width:780px){.workbench-brand::after{display:none}}'
  document.head.append(styles)
}
