import type { AgentSettings, Project } from './index'
import type { WorkflowGraph, WorkflowNode, Branch } from './workflow'

export const exampleIds = ['release','approval','parallel','jokes'] as const
export type ExampleId = typeof exampleIds[number]
export type InstalledExample = { id: ExampleId; project: Project; workflowId: string }
export type ExampleLocale = 'ru'|'en'

export function workflowExample(id: ExampleId, locale: ExampleLocale) {
  const t = (ru:string,en:string) => locale==='ru'?ru:en
  const tag=t('Пример · ','Example · ')
  const name = {
    jokes:t('Анекдот с тремя проверками','Joke review workshop'),
    release: t('Заметка о релизе','Release notes'),
    approval: t('Согласование письма','Email approval'),
    parallel: t('Два взгляда на идею','Two perspectives'),
  }[id]
  const description = {
    jokes:t('Задайте тему. Автор пишет анекдот, редактор сокращает его. Три проверяющих оценивают сюжет, ритм и уместность. При замечании текст возвращается автору или редактору на одну доработку за проход.',
      'Give a topic. A writer and editor craft a joke. Three reviewers assess the story, timing and suitability. Each can send it back to the writer or editor once per pass.'),
    release:t('Автор готовит текст о новой функции. Редактор получает черновик и сокращает его.',
      'A writer drafts a feature announcement. An editor receives the draft and shortens it.'),
    approval:t('Агент пишет приглашение. Вы решаете, одобрить его или вернуть на доработку. Письмо никуда не отправляется.',
      'An agent drafts an invitation. You approve or decline it. No email is sent.'),
    parallel:t('Сначала исследователь оценит пользу идеи, затем разработчик проверит риски.',
      'A researcher explores the benefits, then a developer reviews the risks.'),
  }[id]
  const nodes:WorkflowNode[]=[]
  const edges:WorkflowGraph['edges']=[]
  const agents:AgentSettings[]=[]
  const step=(key:string,kind:WorkflowNode['kind'],label:string,x:number,y=1,detail='')=>{
    const node:WorkflowNode={id:key,kind,label,position:{x:x*260,y:y*130},detail}
    nodes.push(node)
    return node
  }
  function agent(key:string,label:string,x:number,y:number,task:string) {
    agents.push({name:tag+label,description,model:'default',thinking:'default',avatar:'initials',
      avatarTone:agents.length?'iris':'fern',piTools:[],mcpTools:[],
      instructions:t('Работай только с текстом задания. Ответь кратко по-русски.',
        'Use only the supplied text. Answer briefly in English.')})
    const node=step(key,'agent',label,x,y,task)
    node.resultFormat='text'
    return node
  }
  function link(source:string,target:string,branch:Branch='next'){
    edges.push({id:source+'-'+target,source,target,branch})
  }
  step('start','start',t('Начало','Start'),0)
  if(id==='release'){
    agent('writer',t('Автор','Writer'),1,1,t(
      'Напиши три предложения о новой функции заметок. Теперь заметки можно искать без учёта регистра и лишних пробелов.',
      'Write three sentences about the new notes search that ignores case and extra spaces.'))
    agent('editor',t('Редактор','Editor'),2,1,t(
      'Сократи полученный черновик до заголовка и одного предложения. Сохрани оба улучшения поиска.',
      'Turn the draft into a headline and one sentence. Keep both search improvements.')).previousAgentOutput=true
    step('end','end',t('Готовый текст','Final text'),3)
    link('start','writer');link('writer','editor');link('editor','end')
  }else if(id==='approval'){
    agent('author',t('Организатор','Organizer'),1,1,t(
      'Составь короткое приглашение на демонстрацию нового поиска в пятницу в 15:00. Встреча займёт 20 минут.',
      'Draft a short invitation to a 20-minute demo of the new search on Friday at 3 pm.'))
    step('review','approval',t('Согласование','Review'),2,1,t('Подходит ли текст приглашения?','Do you approve the invitation?'))
    step('approved','end',t('Одобрено','Approved'),3,0)
    step('declined','end',t('Нужны правки','Needs changes'),3,2)
    link('start','author');link('author','review');link('review','approved','approve');link('review','declined','reject')
  }else if(id==='jokes'){
    agent('writer',t('Юморист','Comedy writer'),1,1,t(
      'Напиши короткий добрый анекдот на тему из входных данных. Если тема пустая, напиши про чайник. При возврате исправь текст по замечанию. Верни только анекдот.',
      'Write a short friendly joke on the input topic, or about a kettle if blank. On rework address the finding. Return only the joke.'))
    agent('editor',t('Литературный редактор','Copy editor'),2,1,t(
      'Сократи анекдот, сохрани тему и поставь неожиданную реплику в конец. При возврате учти замечание. Верни только готовый текст.',
      'Tighten the joke. Keep the topic and put the punchline last. Address any feedback. Return only the revised joke.')).previousAgentOutput=true
    const checks=[
      ['story',t('Сюжет','Story'),'writer',t('Есть ли понятная завязка и неожиданный финал?','Is there a clear setup and a surprise ending?')],
      ['timing',t('Ритм','Timing'),'editor',t('Легко ли читать и нет ли объяснения после шутки?','Is it concise and free of explanation after the punchline?')],
      ['tone',t('Уместность','Suitability'),'writer',t('Анекдот доброжелательный и соответствует теме?','Is it friendly and on topic?')],
    ] as const
    link('start','writer');link('writer','editor')
    let previous='editor'
    for(const [index,[key,label,reworkNodeId,question]] of checks.entries()){
      const reviewer=agent(key,label,index+3,1,question+t(
        ' Дай вердикт PASS или FAIL. При FAIL укажи конкретную правку в findings.',
        ' Return a PASS or FAIL verdict. On FAIL specify the requested change in findings.'))
      reviewer.resultFormat='verdict'
      reviewer.reviewRetry={reworkNodeId,maxAttempts:2}
      link(previous,key)
      previous=key
    }
    step('end','end',t('Проверки завершены','Reviews complete'),6)
    link(previous,'end')
  }else{
    const idea=t('Оцени идею из входных данных. Если они пусты, рассмотри напоминания о заметках за день до срока. ','Evaluate the idea from the run input. If blank, use reminders one day before notes are due. ')
    agent('user',t('Исследователь','Researcher'),1,1,idea+t('Назови две ситуации, когда это полезно.','Describe two useful scenarios.'))
    agent('dev',t('Разработчик','Developer'),2,1,idea+t('Назови два риска реализации и способы их проверить.','Identify two implementation risks and how to test them.'))
    step('end','end',t('Обе оценки готовы','Both reviews ready'),3)
    link('start','user');link('user','dev');link('dev','end')
  }
  function graph(revisions:string[]):WorkflowGraph {
    let index=0
    return {name:tag+name,nodes:nodes.map(n=>n.kind==='agent'?{...n,agentRevisionId:revisions[index++]}:n),edges}
  }
  return {name,description,title:tag+name,agents,graph}
}
