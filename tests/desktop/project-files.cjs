const assert = require('node:assert/strict');
const { mkdir, mkdtemp, realpath, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { _electron } = require('playwright-core');

const repo = resolve(__dirname, '../..');

async function openPanel(page, name) {
  const toggle = require('./shell-actions.cjs').panel(page, name);
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
}

async function openProject(app, page, folder) {
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, folder);
  await openPanel(page, 'Навигация');
  await page.getByRole('button', { name: 'Открыть папку' }).click();
  await openPanel(page, 'Контекст');
  const pane = page.getByRole('region', { name: 'Файлы проекта', exact: true });
  await pane.getByRole('navigation', { name: 'Путь к папке' }).getByRole('button', { name: basename(folder), exact: true }).waitFor();
  return pane;
}

async function holdPreview(app, filename) {
  await app.evaluate((_, { filename, clientPath }) => {
    const projectRequire = process.getBuiltinModule('node:module').createRequire(clientPath);
    const { CoreClient } = projectRequire(clientPath);
    const request = CoreClient.prototype.request;
    let reach, release;
    const reached = new Promise(resolve => { reach = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    CoreClient.prototype.request = async function (command) {
      const result = await request.call(this, command);
      if (command.type === 'project.files.read' && command.segments.at(-1) === filename) {
        reach();
        await gate;
      }
      return result;
    };
    globalThis.pipaFileFixture = {
      reached,
      release() {
        CoreClient.prototype.request = request;
        release();
        delete globalThis.pipaFileFixture;
      },
    };
  }, { filename, clientPath: join(repo, 'dist/apps/desktop/main/core-client.js') });
}

async function waitForHeldPreview(app) {
  await app.evaluate(async () => {
    let timer;
    try {
      await Promise.race([
        globalThis.pipaFileFixture.reached,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('File request did not reach the Core response gate')), 5000);
        }),
      ]);
    } finally { clearTimeout(timer); }
  });
}

async function releasePreview(app, page) {
  await app.evaluate(() => { globalThis.pipaFileFixture.release(); });
  await page.evaluate(async () => {
    await window.piPa.request({ type: 'snapshot' });
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

async function main() {
  const temporary = await realpath(tmpdir());
  const fixture = await mkdtemp(join(temporary, 'pipa-project-files-'));
  const alpha = join(fixture, 'Files Alpha');
  const beta = join(fixture, 'Files Beta');
  const source = join(alpha, 'src');
  let app;
  try {
    await Promise.all([mkdir(source, { recursive: true }), mkdir(beta)]);
    const sound=Buffer.alloc(8044,128);
    Buffer.from('52494646641f000057415645666d74201000000001000100401f0000401f00000100080064617461401f0000','hex').copy(sound);
    await Promise.all([
      writeFile(join(alpha, 'sound.wav'), sound),
      writeFile(join(alpha, 'photo.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')),
      writeFile(join(source, 'readme.md'), '## Пример текста UTF-8\n'),
      writeFile(join(source, 'invalid.txt'), Uint8Array.from([0x41, 0xc3, 0x28])),
      writeFile(join(source, 'slow.txt'), 'ALPHA_DELAYED_READ'),
      writeFile(join(beta, 'readme.md'), 'BETA_ONLY_PREVIEW'),
    ]);

    app = await _electron.launch({
      executablePath: require('electron'),
      args: [repo],
      cwd: repo,
      env: { ...process.env, PIPA_PROFILE_DIR: join(fixture, 'profile') },
      timeout: 20_000,
    });
    const page = await require('./workflow-window.cjs')(app);
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', failure => errors.push(failure.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    const pane = await openProject(app, page, alpha);
    const entries = pane.getByRole('list', { name: 'Файлы и папки' });
    const preview = pane.getByRole('figure', { name: 'Предпросмотр файла' });
    assert.equal(await pane.getAttribute('data-view'), 'tree');
    await entries.getByRole('button', {name:'sound.wav'}).click();
    await page.waitForFunction(()=>document.querySelector('.pp-media-preview audio')?.duration===1);
    await entries.getByRole('button', {name:'photo.png'}).click();
    await page.waitForFunction(()=>document.querySelector('.pp-media-preview img')?.naturalWidth===1);
    await pane.getByRole('button',{name:'Закрыть предпросмотр'}).click();
    const src = entries.getByRole('button', { name: 'src', exact: true });
    const input=page.getByRole('textbox',{name:'Сообщение для Pi', exact:true});
    await entries.getByRole('button', {name:'photo.png'}).dragTo(input);
    await page.locator('.pp-chat-image img').waitFor();
    await page.locator('.pp-chat-image button').click();
    await src.dragTo(input);
    const folderChip=page.locator('.composer .pp-chip').filter({hasText:'src'})
    await folderChip.waitFor()
    assert.equal(await input.inputValue(),'')
    await input.fill('a')
    await input.press('Backspace')
    assert.equal(await folderChip.count(),1)
    await input.press('Backspace')
    await folderChip.waitFor({state:'detached'})
    await src.click();
    await entries.getByRole('button',{name:'readme.md'}).dragTo(input);
    const fileChip=page.locator('.composer .pp-chip').filter({hasText:'readme.md'})
    const previewChip=await require('./open-chip.cjs')(fileChip)
    await previewChip.locator('.chat-file-content').waitFor()
    await input.click()
    await previewChip.waitFor({state:'hidden'})
    await entries.getByRole('button', { name: 'readme.md', exact: true }).click();
    await preview.locator('.pp-markdown-preview').getByText('Пример текста UTF-8').waitFor();
    await preview.getByRole('button',{name:'Исходник'}).click();
    await preview.locator('pre').getByText('## Пример текста UTF-8').waitFor();
    await preview.getByRole('button',{name:'Чтение'}).click();
    await entries.getByRole('button', { name: 'invalid.txt', exact: true }).click();
    await preview.getByText('Файл не удалось прочитать как UTF-8.').waitFor();

    await holdPreview(app, 'slow.txt');
    await entries.getByRole('button', { name: 'slow.txt', exact: true }).click();
    await waitForHeldPreview(app);
    await preview.getByText('Читаем файл…').waitFor();
    await entries.getByRole('button', { name: 'readme.md', exact: true }).click();
    await preview.getByText('Пример текста UTF-8').waitFor();
    await releasePreview(app, page);
    assert.match(await preview.textContent(), /Пример текста UTF-8/);
    assert.equal(await page.getByText('ALPHA_DELAYED_READ').count(), 0);

    await pane.getByRole('button', { name: 'К родительской папке' }).click();
    await pane.locator('.pipa-files-controls [aria-pressed=true]').click();
    await entries.getByRole('button', { name: 'src', exact: true }).click();
    assert.equal(await preview.count(), 0);

    await holdPreview(app, 'slow.txt');
    await entries.getByRole('button', { name: 'slow.txt', exact: true }).click();
    await waitForHeldPreview(app);
    await openProject(app, page, beta);
    await entries.getByRole('button', { name: 'readme.md', exact: true }).click();
    await preview.getByText('BETA_ONLY_PREVIEW').waitFor();
    await releasePreview(app, page);
    assert.match(await preview.textContent(), /BETA_ONLY_PREVIEW/);
    assert.equal(await page.getByText('ALPHA_DELAYED_READ').count(), 0);
    assert.equal(await entries.getByRole('button', { name: 'src', exact: true }).count(), 0);
    assert.deepEqual(errors, []);
    console.log('Project file navigation and preview passed in Electron with real Core requests and delayed responses.');
  } finally {
    try {
      if (app) await app.close();
    } finally {
      const target = await realpath(fixture);
      assert.equal(dirname(target), temporary);
      await rm(target, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

main().catch(failure => {
  console.error(failure);
  process.exitCode = 1;
});
