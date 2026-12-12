// Browser-only fixture for the actual desktop renderer. No server API or desktop profile.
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
const files = new Map([
  ['src/search.js', 'export function filterTasks(tasks, search) {\n  const query = search.toLowerCase()\n  return tasks.filter(task => task.title.toLowerCase().includes(query))\n}'],
  ['README.md', '# Studio Atlas\n\nДемонстрационный проект Pi Pa.'],
])
const zero = {input:0, output:0, cacheRead:0, cacheWrite:0}
const unavailable = async () => { throw new Error('В деморежиме действие недоступно. Откройте Pi Pa Desktop.') }
const subscribe = () => () => {}
const noop = async () => {}

async function request({type, conversationId, segments, mode}) {
  switch (type) {
    case 'snapshot': return {projects:[project], conversations:chats, turns, watermark:turns.length}
    case 'chat.history.page': return {kind:'chat_history_page', conversationId,
      turns:turns.filter(t => t.conversationId === conversationId), modeChanges:[]}
    case 'conversation.mode': {
      const chat = chats.find(c => c.id === conversationId)
      if (!chat) return unavailable()
      return {...chat, mode, modeVersion:chat.modeVersion+1}
    }
    case 'agent.list': return {agents:[]}
    case 'pi.models.list': return {models:[{id:'demo/preview', name:'Демо · UI', thinking:true}]}
    case 'workspace.shelf.list': return {kind:'workspace_shelf', entries:[]}
    case 'workflow.run.list': return {runs:[]}
    case 'workflow.list': return {workflows:[]}
    case 'workflow.approval.list': return {approvals:[]}
    case 'human.questions.list': return {kind:'human_questions', questions:[]}
    case 'artifact.list': return {kind:'artifact_page', artifacts:[]}
    case 'project.diff.read': return {kind:'git_diff', status:'ok', text:'', truncated:false}
    case 'project.files.list': return {kind:'directory', status:'ok', truncated:false,
      entries:segments.length ? [{name:'search.js', type:'file'}] : [{name:'src', type:'directory'}, {name:'README.md', type:'file'}]}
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
    platform:'web', request, components:async () => ({pi:true, mcp:true, git:true, packaged:false}),
    onEvent:subscribe, onFailure:subscribe, onNotice:subscribe, onBrowserState:subscribe,
    onBrowserShortcut:subscribe, onRevealBrowser:subscribe, onTerminalEvent:subscribe,
    setTitlebarTheme:noop, setInterfaceLocale:noop, setNoticePrefs:noop, setBrowserOwner:noop,
    browser:async () => null, terminal:unavailable, selectProject:unavailable,
    backupProfile:unavailable, restoreProfile:unavailable, openRestoredProfile:unavailable,
    revealSkill:unavailable, openMessageLink:unavailable, exportDefinition:unavailable,
    exportArtifact:unavailable, exportWorkflowRun:unavailable, readBrowserCapture:unavailable,
    pickBrowser:unavailable, annotateBrowser:unavailable,
    copyMessageText:async text => { await navigator.clipboard.writeText(text); return true },
  }
  const styles = document.createElement('style')
  styles.textContent = '.workbench-status::before { content:"Демо UI · без подключения к Pi"; order:1; font-weight:600 } .workbench-status > span:last-child { display:none }'
  document.head.append(styles)
}
