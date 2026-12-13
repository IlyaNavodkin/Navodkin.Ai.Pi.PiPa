const assert = require('node:assert/strict')
const {randomUUID} = require('node:crypto')
const {mkdtemp, mkdir, rm} = require('node:fs/promises')
const {tmpdir} = require('node:os')
const {dirname, join, resolve} = require('node:path')
const {_electron} = require('playwright-core')
const {createPiFixture} = require('../../spikes/pi/r04.cjs')
const chooseField = require('./choose-field.cjs')

async function main() {
  const root = resolve(__dirname, '../..')
  const packaged = process.argv[2] === '--app' ? resolve(process.argv[3]) : undefined
  const dir = await mkdtemp(join(tmpdir(), 'pi-pa-workflow-question-'))
  const fixture = await createPiFixture(dir)
  let app
  try {
    app = await _electron.launch({executablePath: packaged ?? require('electron'), args: packaged ? [] : [root],
      cwd: packaged ? dirname(packaged) : root, env: {...fixture.environment, PIPA_PROFILE_DIR: join(dir, 'profile')}})
    const page = await require('./workflow-window.cjs')(app)
    page.setDefaultTimeout(12000)
    const request = command => page.evaluate(input => window.piPa.request(input), command)
    const button = name => page.getByRole('button', {name, exact:true})
    const folder = join(dir, 'ExampleProject')
    await mkdir(folder)
    await app.evaluate(({dialog}, folder) => {
      dialog.showOpenDialog = async () => ({canceled:false, filePaths:[folder]})
    }, folder)
    await page.getByRole('button', {name:'Открыть папку'}).click()
    await page.getByText('ExampleProject', {exact:true}).first().waitFor()
    const projectId = (await request({type:'snapshot'})).projects[0].id
    await button('Настройки').click()
    if (process.env.PIPA_WORKFLOW_SHOTS) {
      for (const scheme of ['light', 'dark']) {
        await require('./shell-actions.cjs').theme(page, scheme)
        await page.setViewportSize(scheme === 'light' ? {width:1180,height:840} : {width:920,height:720})
        for (const label of ['Основные', 'Память чатов', 'Примеры', 'Журнал', 'Скрытые проекты', 'Расход токенов']) {
          await button(label).click()
          if (label === 'Журнал') await page.getByRole('combobox', {name:'Код'}).waitFor()
          if (label === 'Расход токенов') await page.getByRole('combobox', {name:'Проект'}).click()
          await page.screenshot({path:join(root,'.npm-cache',scheme+'-'+label+'.png'), animations:'disabled'})
          if (label === 'Расход токенов' || label === 'Скрытые проекты') await page.keyboard.press('Escape')
        }
      }
    }
    await button('Расход токенов').click()
    await chooseField(page.getByRole('combobox', {name:'Проект'}), projectId)
    await chooseField(page.getByRole('combobox', {name:'Период'}), '7')
    await button('Журнал').click()
    await page.getByRole('combobox', {name:'Код'}).click()
    await page.keyboard.press('Escape')
    await button('Выйти из настроек').click()
    await button('Запуски').click()
    await page.locator('.wf-empty-runs').waitFor()
    if (process.env.PIPA_WORKFLOW_SHOTS) await page.screenshot({path:join(root,'.npm-cache','empty66.png'),animations:'disabled'})
    const savedAgent = await request({type:'agent.save', id:randomUUID(), expectedVersion:0,
      settings:{name:'Интервьюер', description:'', model:'default', thinking:'default',
        avatar:'initials', avatarTone:'fern', instructions:'', piTools:['ask_human'], mcpTools:[]}})
    const agent = await request({type:'agent.publish', id:savedAgent.id, expectedVersion:savedAgent.draftVersion})
    const graph = {name:'Выбор темы', nodes:[
      {id:'start', kind:'start', label:'Начало', detail:'', position:{x:0,y:0}},
      {id:'agent', kind:'agent', label:'Тема', detail:'Уточни тему.', agentRevisionId:agent.revisions[0].id, position:{x:180,y:0}},
      {id:'end', kind:'end', label:'Финиш', detail:'', position:{x:360,y:0}},
    ], edges:[
      {id:'a', source:'start', target:'agent', branch:'next'},
      {id:'b', source:'agent', target:'end', branch:'next'},
    ]}
    const saved = await request({type:'workflow.save', id:randomUUID(), expectedVersion:0, graph})
    const published = await request({type:'workflow.publish', id:saved.id, expectedVersion:saved.draftVersion})
    const run = await request({type:'workflow.run.start', projectId, revisionId:published.revisions[0].id,
      requestId:randomUUID(), input:'Уточни тему.'})
    const question = 'О чём пишем?'
    const choices = ['Спорт', 'Наука', 'Путешествия']
    const first = await fixture.waitFor(1)
    first.toolCall('call_topic', 'ask_human', {question, choices})
    await page.locator('.pp-question').filter({hasText:question}).waitFor()
    const requests = button('Запросы')
    const badge = requests.locator('.pp-request-count')
    await badge.filter({hasText:/^1$/}).waitFor()
    assert.equal(fixture.count, 1)
    await requests.click()
    const inbox = page.getByRole('region', {name:'Вопросы Pi'})
    await inbox.getByRole('radio', {name:choices[1]}).check()
    await inbox.getByRole('button', {name:'Отправить ответ'}).click()
    const resumed = await fixture.waitFor(2)
    resumed.reply('Выбрали науку.')
    await badge.waitFor({state:'hidden'})
    await page.waitForFunction(async runId =>
      (await window.piPa.request({type:'workflow.run.get',runId})).status === 'succeeded', run.id)
    assert.equal(fixture.count, 2)
    console.log('Settings filters, empty runs, workflow question, badge, answer and completion passed')
  } finally {
    await app?.close()
    await fixture.close()
    await rm(dir, {recursive:true, force:true, maxRetries:5})
  }
}
main().catch(error => {console.error(error); process.exitCode = 1})
