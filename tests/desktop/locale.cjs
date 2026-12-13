const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdir, mkdtemp, realpath, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { _electron: electron } = require('playwright-core');

const repo = resolve(__dirname, '../..');
const prefix = 'pi-pa-desktop-locale-';
const systemKeys = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
]);
const words = {
  ru: { nav: 'Разделы приложения', settings: 'Настройки', language: 'Язык интерфейса',
    diagnostics: 'Диагностика', panels: 'Боковые панели', navigation: 'Навигация',
    theme: 'Тема оформления', light: 'Светлая', dark: 'Тёмная', chats: 'Чаты' },
  en: { nav: 'Application sections', settings: 'Settings', language: 'Interface language',
    diagnostics: 'Diagnostics', panels: 'Side panels', navigation: 'Navigation',
    theme: 'Appearance theme', light: 'Light', dark: 'Dark', chats: 'Chats', agents: 'Agents' },
};

const screen = (page, locale, name) => page.getByRole('navigation', { name: words[locale].nav })
  .getByRole('button', { name: words[locale][name], exact: true });
const preference = (page, locale) => page.getByRole('group', { name: words[locale].language, exact: true });

async function assertSettings(page, locale) {
  await page.locator(`html[lang=${locale}]`).waitFor();
  const labels = words[locale];
  await page.getByRole('heading', { name: labels.settings, exact: true }).waitFor();
  await page.getByRole('heading', { name: labels.diagnostics, exact: true }).waitFor();
  await page.locator('[data-panel=navigation] .dock-toggle').waitFor();
  await page.locator('[data-panel=context]').waitFor({state:'hidden'});
  assert.equal(await preference(page, locale).locator('[aria-pressed=true]').textContent(), locale === 'ru' ? 'Русский' : 'English');
  assert.equal(await page.locator('[data-panel=navigation] .dock-title').textContent(), labels.settings);
  assert.equal(await page.title(), 'Pi Pa');
}

async function enterSettings(page, locale) {
  await screen(page, locale, 'settings').click();
  await assertSettings(page, locale);
}

async function chooseTheme(page, locale, scheme, change = true) {
  if (change) await require('./shell-actions.cjs').theme(page,scheme)
  await page.locator('html[data-mantine-color-scheme='+scheme+']').waitFor()
  const label=await page.locator('.theme-button').getAttribute('aria-label')
  assert.match(label,locale==='en'?/Switch to/:/Включить/)
  return page.locator('body').evaluate(body => getComputedStyle(body).backgroundColor);
}

async function main() {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, prefix));
  const firstProfile = join(root, 'first');
  const independentProfile = join(root, 'independent');
  const project = join(root, 'Проект для проверки');
  const agentDir = join(root, 'isolated-pi');
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => systemKeys.has(key.toUpperCase())));
  let app;

  async function launch(profile) {
    app = await electron.launch({
      executablePath: require('electron'), args: ['--lang=ru', repo], cwd: repo,
      env: { ...environment, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PIPA_PROFILE_DIR: profile }, timeout: 20_000,
    });
    const page = await app.firstWindow();
    page.setDefaultTimeout(10_000);
    return page;
  }

  async function close() {
    const current = app;
    app = undefined;
    if (!current) return;
    const child = current.process();
    const deadline = AbortSignal.timeout(20_000);
    try {
      await Promise.race([current.close(), once(deadline, 'abort').then(() => { throw new Error('Electron quit timed out.'); })]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  }

  try {
    await Promise.all([mkdir(project), mkdir(agentDir)]);
    const initial = await launch(firstProfile);
    await enterSettings(initial, 'en');
    await preference(initial, 'en').getByRole('button', { name: 'Русский' }).click();
    await assertSettings(initial, 'ru');
    const lightSurface = await chooseTheme(initial, 'ru', 'light');
    await preference(initial, 'ru').getByRole('button', { name: 'English' }).click();
    await assertSettings(initial, 'en');
    const darkSurface = await chooseTheme(initial, 'en', 'dark');
    assert.notEqual(lightSurface, darkSurface);
    await initial.getByRole('button',{name:'Manage storage',exact:true}).click();
    await initial.getByRole('heading',{name:'Chat storage',exact:true}).waitFor();
    await initial.getByText('Profile on disk',{exact:true}).waitFor();
    const nav=initial.locator('.pp-settings-sidebar nav');
    for (const [section,label] of [['Chat storage','Database, cache and processes'],['Usage','Data by period'],['Logs','Error catalog']]) {
      await nav.getByRole('button',{name:section,exact:true}).click();
      const summary=initial.locator('.pp-disclosure > summary').filter({hasText:label});
      await summary.locator('svg').waitFor();
      assert.equal(await initial.locator('[data-panel=context]').isVisible(),false);
      await summary.press('Enter');
      assert.equal(await summary.evaluate(el=>el.parentElement.open),true);
      await summary.press('Space');
      assert.equal(await summary.evaluate(el=>el.parentElement.open),false);
    }
    await nav.getByRole('button',{name:'Hidden projects'}).click();
    await initial.getByRole('dialog',{name:'Hidden projects'}).waitFor();
    assert.equal(await initial.locator('[data-panel=context]').isVisible(),false);
    await initial.keyboard.press('Escape');
    await initial.getByRole('button',{name:'Back to workspace',exact:true}).click();
    await initial.locator('[data-panel=context]').waitFor({state:'visible'});
    await initial.getByRole('tab',{name:words.en.chats,exact:true}).waitFor();
    await initial.locator('.titlebar').getByRole('button', { name: 'About Pi Pa', exact: true }).waitFor();
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, project);
    await initial.getByRole('button', { name: 'Open folder', exact: true }).click();
    await initial.getByRole('heading', { name: basename(project), exact: true }).waitFor();
    await initial.getByRole('button', { name: 'New chat', exact: true }).click();
    const englishDraft = initial.getByRole('textbox', { name: 'Message to Pi', exact: true });
    const draft = 'Черновик + original content';
    await englishDraft.fill(draft);
    const chatTitle = await initial.getByRole('main').getByRole('heading', { level: 1 }).textContent();
    assert.ok(chatTitle?.trim());
    const state = await initial.evaluate(() => window.piPa.request({ type: 'snapshot' }));
    assert.equal(state.projects.length, 1);
    assert.equal(state.projects[0].title, basename(project));
    assert.equal(state.conversations.length, 1);
    assert.equal(state.conversations[0].title, chatTitle);
    assert.deepEqual(state.turns, []);
    await initial.getByRole('button', { name: 'Model and reasoning', exact: true }).waitFor();

    await screen(initial, 'en', 'agents').click();
    await initial.getByRole('button', { name: 'Create agent', exact: true }).click();
    const agentName = 'Русские данные / English labels';
    const instructions = 'Сохрани исходный текст.';
    await initial.getByRole('textbox', { name: 'Agent name', exact: true }).fill(agentName);
    await initial.getByRole('textbox', { name: 'System instructions', exact: true }).fill(instructions);
    await initial.getByRole('button', { name: 'Save draft', exact: true }).click();
    await initial.getByText('Draft saved.', { exact: true }).waitFor();
    await initial.getByRole('button', { name: 'Publish revision', exact: true }).click();
    await initial.getByText('Revision v1 published.', { exact: true }).waitFor();
    const catalog = await initial.evaluate(() => window.piPa.request({ type: 'agent.list' }));
    assert.equal(catalog.agents[0].revisions[0].settings.instructions, instructions);
    assert.equal(catalog.agents[0].revisions[0].name, agentName);
    await initial.locator('.agent-revisions summary').click();
    await app.evaluate(({ dialog }) => {
      dialog.showSaveDialog = async (_window, options) => {
        globalThis.testLocaleSaveDialog = { title: options.title, buttonLabel: options.buttonLabel };
        return { canceled: true, filePath: '' };
      };
    });
    await initial.getByRole('button', { name: 'Export JSON', exact: true }).click();
    await initial.getByText('Export cancelled.', { exact: true }).waitFor();
    assert.deepEqual(await app.evaluate(() => globalThis.testLocaleSaveDialog), { title: 'Save agent revision', buttonLabel: 'Save' });

    await enterSettings(initial, 'en');
    await preference(initial, 'en').getByRole('button', { name: 'Русский' }).click();
    await assertSettings(initial, 'ru');
    await initial.getByRole('button',{name:'Выйти из настроек',exact:true}).click();
    await initial.getByRole('button',{name:chatTitle,exact:true}).click();
    const russianDraft = initial.getByRole('textbox', { name: 'Сообщение для Pi', exact: true });
    assert.equal(await russianDraft.inputValue(), draft);
    assert.equal(await initial.getByRole('main').getByRole('heading', { level: 1 }).textContent(), chatTitle);
    await enterSettings(initial, 'ru');
    await preference(initial, 'ru').getByRole('button', { name: 'English' }).click();
    await assertSettings(initial, 'en');
    await close();

    const independent = await launch(independentProfile);
    await enterSettings(independent, 'en');
    await close();

    const reopened = await launch(firstProfile);
    await enterSettings(reopened, 'en');
    await chooseTheme(reopened, 'en', 'dark', false);
    await preference(reopened, 'en').getByRole('button', { name: 'Русский' }).click();
    await assertSettings(reopened, 'ru');
    await chooseTheme(reopened, 'ru', 'light');
    await close();

    const returned = await launch(firstProfile);
    await enterSettings(returned, 'ru');
    await chooseTheme(returned, 'ru', 'light', false);

    console.log('Verified English defaults with --lang=ru, RU/EN desktop shell and chat, original title and draft, both themes, and profile language after restart.');
  } finally {
    try { await close(); }
    finally {
      const owned = await realpath(root);
      if (dirname(owned) === base && basename(owned).startsWith(prefix)) {
        await rm(owned, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
