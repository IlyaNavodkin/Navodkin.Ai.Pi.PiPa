import type { AgentSettings, Project } from './index'
import type { WorkflowGraph, WorkflowNode, Branch } from './workflow'

export const exampleIds = ['release','approval','parallel'] as const
export type ExampleId = typeof exampleIds[number]
export type InstalledExample = { id: ExampleId; project: Project; workflowId: string }
export type ExampleLocale = 'ru'|'en'

export function workflowExample(id: ExampleId, locale: ExampleLocale) {
  const t = (ru:string,en:string) => locale==='ru'?ru:en
  const tag=t('Пример · ','Example · ')
  const name = {
    release: t('Заметка о релизе','Release notes'),
    approval: t('Согласование письма','Email approval'),
    parallel: t('Два взгляда на идею','Two perspectives'),
  }[id]
  const description = {
    release:t('Автор готовит текст о новой функции. Редактор получает черновик и сокращает его.',
      'A writer drafts a feature announcement. An editor receives the draft and shortens it.'),
    approval:t('Агент пишет приглашение. Вы решаете, одобрить его или вернуть на доработку. Письмо никуда не отправляется.',
      'An agent drafts an invitation. You approve or decline it. No email is sent.'),
    parallel:t('Два агента одновременно оценивают идею с точки зрения пользователя и разработчика.',
      'Two agents evaluate the same idea in parallel from the user and developer perspectives.'),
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
  }else{
    step('split','fanout',t('Разделить','Split'),1)
    const idea=t('Идея — напоминать о заметках за день до срока. ','Idea: remind users about notes one day before they are due. ')
    agent('user',t('Исследователь','Researcher'),2,0,idea+t('Назови две ситуации, когда это полезно.','Describe two useful scenarios.'))
    agent('dev',t('Разработчик','Developer'),2,2,idea+t('Назови два риска реализации и способы их проверить.','Identify two implementation risks and how to test them.'))
    step('join','join',t('Собрать ответы','Collect results'),3)
    step('end','end',t('Обе оценки готовы','Both reviews ready'),4)
    link('start','split');link('split','user','lane_1');link('split','dev','lane_2')
    link('user','join');link('dev','join');link('join','end')
  }
  function graph(revisions:string[]):WorkflowGraph {
    let index=0
    return {name:tag+name,nodes:nodes.map(n=>n.kind==='agent'?{...n,agentRevisionId:revisions[index++]}:n),edges}
  }
  return {name,description,title:tag+name,agents,graph}
}
