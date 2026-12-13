// Native folder choices are scripted. SQLite, Electron IPC and Pi SDK use a temporary profile.
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, readFile, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { _electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');

async function main() {
  const repo = resolve(__dirname, '../..');
  const root = await mkdtemp(join(tmpdir(), 'pipa-projects-'));
  const first = join(root, 'Alpha'), second = join(root, 'Проект два');
  let app, fixture, page;
  const errors = [];
  async function launch() {
    app = await _electron.launch({ executablePath: require('electron'), args: [repo], cwd: repo,
      env: { ...fixture.environment, PIPA_PROFILE_DIR: join(root, 'profile') }, timeout: 20000 });
    page = await require('./russian-window.cjs')(app);
    page.setDefaultTimeout(10000);
    page.on('pageerror', e => errors.push(e.message));
  }
  const choose = folder => app.evaluate(({dialog}, path) => {
    dialog.showOpenDialog = async () => ({ canceled: !path, filePaths: path ? [path] : [] });
  }, folder);
  const role = (type, name) => page.getByRole(type, { name, exact: true });
  const button = name => role('button',name);
  const input = () => role('textbox','Сообщение для Pi');
  const snapshot = () => page.evaluate(() => window.piPa.request({type:'snapshot'}));
  async function action(title, label) {
    await button('Действия: ' + title).click();
    await page.locator('button[aria-expanded=true]').and(button('Действия: '+title)).waitFor();
    await role('menuitem', label).click();
    await page.getByRole('menu').waitFor({state:'hidden'});
  }
  async function rename(title, next) {
    await action(title, 'Переименовать');
    assert.equal(await role('textbox','Название').inputValue(), title);
    await role('textbox','Название').fill(next);
    await button('Сохранить').click();
    await page.locator('.pipa-session-sidebar').getByRole('button',{name:next,exact:true}).waitFor();
    const saved = await snapshot();
    assert.ok([...saved.projects,...saved.conversations].some(item=>item.title===next),next);
    await page.getByRole('dialog').waitFor({state:'hidden'});
  }
  try {
    await mkdir(first);
    fixture = await createPiFixture(root, {toolDefinitions:true});
    await launch();
    await choose(first);
    await button('Новый проект').click();
    await role('menuitem','Открыть папку').click();
    await input().fill('Черновик первого проекта');
    assert.equal((await snapshot()).conversations.length, 0);
    await choose(null);
    await button('Открыть папку').click();
    await page.locator('.pipa-new-project:enabled').waitFor();
    assert.equal(await input().inputValue(), 'Черновик первого проекта');
    await choose(root);
    await button('Новый проект').click();
    await role('menuitem','Создать папку').click();
    const folder = role('textbox','Имя папки');
    await folder.fill('../invalid');
    assert.equal(await button('Выбрать расположение…').isDisabled(), true);
    await folder.fill('Alpha');
    await button('Выбрать расположение…').click();
    await page.getByText(/Это имя занято/).waitFor();
    await folder.fill('Проект два');
    await button('Выбрать расположение…').click();
    await role('heading','Проект два').waitFor();
    const file = join(second, 'keep.txt');
    await writeFile(file, 'kept');
    assert.equal(await input().inputValue(), '');
    await input().fill('Объясни структуру');
    await input().press('Enter');
    const call = await fixture.waitFor(1);
    assert.equal(call.users.at(-1),'Объясни структуру');
    call.reply('Ответ проекта');
    await page.locator('.turn[data-status="succeeded"]').getByText('Ответ проекта').waitFor();
    await role('heading','Объясни структуру').waitFor();
    const initial = await snapshot();
    assert.equal(initial.conversations.length, 1);
    await rename('Объясни структуру','Разбор');
    await rename('Проект два','Beta');
    await action('Beta','Закрепить');
    await page.locator('.pipa-project-header .pipa-pin-mark').waitFor();
    assert.match(await page.locator('.pipa-project-fold').first().innerText(),/Beta/);
    await input().fill('Черновик второго проекта');
    await button('Alpha').click();
    await role('heading','Alpha').waitFor();
    assert.equal(await input().inputValue(),'Черновик первого проекта');
    await page.locator('.pipa-mode-chooser summary').click();
    await button('Ask').click();
    await role('heading','Чат 1').waitFor();
    assert.equal((await snapshot()).conversations.find(c=>c.title==='Чат 1').mode,'ask');
    assert.equal(await input().inputValue(),'Черновик первого проекта');
    await role('textbox','Поиск по проектам и чатам').fill('Ответ проекта');
    await page.locator('.history-result').click();
    await role('heading','Разбор').waitFor();
    assert.equal(await input().inputValue(),'Черновик второго проекта');
    await action('Beta','Убрать из списка');
    await button('Убрать из списка').click();
    await page.locator('.pipa-project-fold').and(button('Beta')).waitFor({state:'hidden'});
    assert.equal(await readFile(file,'utf8'),'kept');
    await button('Настройки').click();
    await button('Скрытые проекты').click();
    await page.getByRole('dialog').getByText('Beta',{exact:true}).waitFor();
    await button('Вернуть').click();
    await role('heading','Разбор').waitFor();
    await action('Beta','Убрать из списка');
    await button('Убрать из списка').click();
    await role('heading','Чат 1').waitFor();
    await app.close();
    await launch();
    await role('heading','Чат 1').waitFor();
    assert.equal(await button('Beta').count(),0);
    await choose(second);
    await button('Открыть папку').click();
    await role('heading','Разбор').waitFor();
    assert.equal((await snapshot()).projects.length,2);
    await page.locator('.pipa-project-header .pipa-pin-mark').waitFor();
    await button('Новый чат').click();
    await role('heading','Чат 2').waitFor();
    await app.close();
    await launch();
    await role('heading','Чат 2').waitFor();
    await button('Разбор').click();
    await page.locator('.turn').getByText('Ответ проекта').waitFor();
    assert.equal((await snapshot()).conversations.find(c=>c.title==='Разбор').id,initial.conversations[0].id);
    assert.equal(fixture.count,1);
    assert.deepEqual(errors,[]);
    console.log('Projects passed: open, cancel, collision, create, first prompt, Ask, drafts, search, rename, pin, hide, reopen and restart.');
  } finally {
    try { await app?.close(); } finally {
      await fixture?.close();
      await rm(root,{recursive:true,force:true,maxRetries:3});
    }
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
