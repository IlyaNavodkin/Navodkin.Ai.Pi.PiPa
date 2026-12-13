const assert = require('node:assert/strict');
const { mkdir, mkdtemp, realpath, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { _electron } = require('playwright-core');

const repo = resolve(__dirname, '../..');
const { Store } = require(join(repo, 'dist/packages/core/store.js'));
const marker = 'SEARCH_RESULT_1599';

async function seedHistory(profile) {
  const source = join(profile, 'SourceProject');
  const target = join(profile, 'TargetProject');
  await Promise.all([mkdir(source), mkdir(target)]);
  const store = new Store(join(profile, 'state.sqlite'));
  try {
    const sourceProject = store.project(source, 'SourceProject');
    const targetProject = store.project(target, 'TargetProject');
    const sourceChat = store.newConversation(sourceProject.id);
    const targetChat = store.newConversation(targetProject.id);

    function saveTurn(conversationId, requestId, message, reply, error = null) {
      const { turn } = store.enqueue(conversationId, requestId, message);
      store.append(turn.id, reply);
      store.state(turn.id, error ? 'failed' : 'succeeded', error);
    }

    saveTurn(sourceChat.id, 'unrelated', 'Source checkpoint', 'No search match here.', 'PIPA_PRIVATE_DIAG');
    for (let index = 0; index < 8; index++) {
      saveTurn(targetChat.id, `prefix-${index}`, `Prefix ${index}`, 'Intro row\n'.repeat(16));
    }
    saveTurn(targetChat.id, 'needle', 'Review deliverables', `Here is ${marker} in the response.`);
    for (let index = 0; index < 8; index++) {
      saveTurn(targetChat.id, `suffix-${index}`, `Suffix ${index}`, 'End row\n'.repeat(16));
    }
  } finally {
    store.close();
  }
}

async function main() {
  const tempRoot = await realpath(tmpdir());
  const profile = await mkdtemp(join(tempRoot, 'pipa-history-smoke-'));
  let app;
  try {
    await seedHistory(profile);
    app = await _electron.launch({
      executablePath: require('electron'),
      args: [repo],
      cwd: repo,
      env: { ...process.env, PIPA_PROFILE_DIR: profile },
      timeout: 20_000,
    });
    const page = await require('./russian-window.cjs')(app);
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error') errors.push(message.text());
    });

    const navigation = page.getByRole('complementary', { name: 'Проекты и чаты' });
    await navigation.getByRole('button', { name: 'SourceProject', exact: true }).waitFor();
    const search = page.getByRole('textbox', { name: 'Поиск по проектам и чатам' });
    const results = page.getByRole('list', { name: 'Результаты поиска' });
    await search.fill('pipa_private_diag');
    await page.getByText('Совпадений нет.').waitFor();
    await search.press('Escape');
    assert.equal(await search.inputValue(), '');

    await search.fill('PREFIX 0');
    await results.getByText('TargetProject · Название чата').waitFor();
    await search.fill('review deliverables');
    await results.getByText('TargetProject · Сообщение').waitFor();
    await search.fill(marker.toLowerCase());
    await results.getByText('TargetProject · Ответ Pi').waitFor();
    await search.press('Enter');

    const highlighted = page.locator('li[data-search-match="true"]');
    await highlighted.waitFor();
    assert.equal(await highlighted.evaluate(element => getComputedStyle(element).outlineStyle),'none');
    assert.equal(await highlighted.evaluate(element => getComputedStyle(element).backgroundColor),'rgba(0, 0, 0, 0)');
    assert.ok((await highlighted.textContent()).includes(marker));
    assert.equal(await highlighted.evaluate(element => document.activeElement === element), true);
    assert.equal(await highlighted.evaluate(element => {
      const scroller = element.closest('.viewport');
      const viewport = scroller.getBoundingClientRect();
      const target = element.getBoundingClientRect();
      return target.bottom > viewport.top && target.top < viewport.bottom && scroller.scrollTop > 0 &&
        scroller.scrollTop < scroller.scrollHeight - scroller.clientHeight;
    }), true);
    assert.equal(await navigation.getByRole('button', { name: 'TargetProject', exact: true }).getAttribute('aria-current'), 'true');
    await page.getByRole('button', { name: 'Prefix 0', exact: true }).click();
    assert.equal(await highlighted.count(), 0);
    assert.deepEqual(errors, []);
    console.log('History search passed in Electron using two projects and SQLite history.');
  } finally {
    await app?.close();
    const actual = await realpath(profile);
    assert.equal(dirname(actual), tempRoot);
    await rm(actual, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
