const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { _electron: electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const directory = 'docs';
const file = 'заметки.txt';
const path = `${directory}/${file}`;
const original = 'Исходный снимок UTF-8 📄\nВторая строка снимка.\n';
const updated = 'Изменённый файл на диске.\n';
const firstChat = { title: 'Чат 1', prompt: 'PIPA_FILE_ATTACHMENT', reply: 'PIPA_FILE_ATTACHMENT_ANSWER' };
const secondChat = { title: 'Чат 2', prompt: 'PIPA_FILE_ATTACHMENT_OTHER_CHAT', reply: 'PIPA_FILE_OTHER_CHAT_ANSWER' };

function composer(page) {
  return page.getByRole('form', { name: 'Отправка сообщения', exact: true });
}

function attachment(scope) {
  return scope.getByRole('region', { name: 'Вложение файла', exact: true });
}

async function openChat(page, chat) {
  await page.getByRole('button', { name: chat.title, exact: true }).click();
  await page.getByRole('heading', { name: chat.title, exact: true }).waitFor();
}

async function verifyAttachment(scope) {
  const card = attachment(scope);
  const preview = await require('./open-chip.cjs')(card);
  assert.equal(await preview.locator('strong bdi').textContent(),path);
  assert.equal(await preview.locator('pre').textContent(),original);
  await card.locator('.pp-chip-label').click();
  await preview.waitFor({state:'hidden'});
}

async function verifyTurn(page, chat, hasAttachment) {
  const user = page.getByText(chat.prompt, { exact: true }).and(page.locator('.message-user .message-body'));
  const row = page.getByRole('list', { name: 'История чата', exact: true })
    .locator('.turn[data-status=succeeded]').filter({ has: user });
  await row.waitFor();
  assert.equal(await row.locator('.message-agent .message-body').textContent(), chat.reply);
  if (hasAttachment) await verifyAttachment(row);
  else assert.equal(await attachment(row).count(), 0);
}

function assertWireAttachment(call) {
  assert.equal(call.users.length, 1);
  const [message, block] = call.users[0].split('\n\n');
  assert.equal(message, firstChat.prompt);
  const lineBreak = block?.indexOf('\n');
  assert.ok(lineBreak > 0, 'Expected a separate project file block in the Pi user message.');
  assert.deepEqual(JSON.parse(block.slice(lineBreak + 1)), [{ path, text: original }]);
  assert.equal(call.users[0].includes(updated.trim()), false);
}

async function closeApp(app) {
  if (!app) return;
  const child = app.process();
  const signal = AbortSignal.timeout(20_000);
  try {
    await Promise.race([app.close(), once(signal, 'abort').then(() => { throw new Error('Electron quit timed out.'); })]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

async function main() {
  const base = resolve(tmpdir());
  const root = await mkdtemp(join(base, 'pi-pa-desktop-file-attachment-'));
  const profile = join(root, 'profile');
  const project = join(root, 'project');
  const filename = join(project, directory, file);
  let fixture;
  let app;
  async function launch() {
    app = await electron.launch({
      executablePath: require('electron'), args: [repo], cwd: repo,
      env: { ...fixture.environment, PIPA_PROFILE_DIR: profile }, timeout: 20_000,
    });
    const page = await require('./russian-window.cjs')(app);
    page.setDefaultTimeout(12_000);
    return page;
  }

  try {
    fixture = await createPiFixture(root);
    await mkdir(join(project, directory), { recursive: true });
    await writeFile(filename, original, 'utf8');
    const page = await launch();
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, project);
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    await page.getByRole('button', { name: 'Новый чат', exact: true }).click();
    await page.getByRole('heading', { name: firstChat.title, exact: true }).waitFor();
    await composer(page).getByRole('textbox', { name: 'Сообщение для Pi' }).fill(firstChat.prompt);

    const paperclip = composer(page).getByRole('button', {name:'Приложить файл'});
    async function chooseFile(input) {
      const waiting = page.waitForEvent('filechooser');
      await paperclip.click();
      await (await waiting).setFiles(input);
    }
    await chooseFile(filename);
    const local = attachment(composer(page));
    const details=await require('./open-chip.cjs')(local);
    assert.equal(await details.locator('pre').textContent(),original);
    assert.equal(await details.getByRole('button',{name:'Открыть файл проекта'}).count(),0);
    await page.locator('.chat-heading').click();
    await details.waitFor({state:'hidden'});
    await chooseFile([]);
    assert.equal(await local.count(),1);
    await local.getByRole('button',{name:'Удалить файл из сообщения'}).click();
    await chooseFile({name:'invalid.bin',mimeType:'application/octet-stream',buffer:Buffer.from([0,255])});
    await composer(page).getByRole('alert').filter({hasText:'UTF-8'}).waitFor();
    await chooseFile({name:'photo.png',mimeType:'image/png',buffer:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')});
    await composer(page).getByRole('img',{name:'Прикреплённое изображение'}).waitFor();
    await composer(page).getByRole('button',{name:/Убрать изображение|Удалить изображение/}).click();
    const panel = page.getByRole('region', { name: 'Файлы проекта', exact: true });
    const entries = panel.getByRole('list', { name: 'Файлы и папки', exact: true });
    await entries.getByRole('button', { name: directory, exact: true }).click();
    await entries.getByRole('button', { name: file, exact: true }).click();
    const preview = panel.getByRole('figure', { name: 'Предпросмотр файла', exact: true });
    assert.equal(await preview.locator('pre').textContent(), original);
    const attach = preview.getByRole('button', { name: 'Прикрепить к чату', exact: true });
    await attach.click();
    await verifyAttachment(composer(page));
    await attachment(composer(page)).getByRole('button', { name: 'Удалить файл из сообщения', exact: true }).click();
    await attachment(composer(page)).waitFor({ state: 'detached' });
    await attach.click();
    await verifyAttachment(composer(page));

    await page.getByRole('button', { name: 'Новый чат', exact: true }).click();
    await page.getByRole('heading', { name: secondChat.title, exact: true }).waitFor();
    const draft = composer(page).getByRole('textbox', { name: 'Сообщение для Pi' });
    assert.equal(await draft.inputValue(), '');
    assert.equal(await attachment(composer(page)).count(), 0);
    await draft.fill(secondChat.prompt);
    await openChat(page, firstChat);
    assert.equal(await draft.inputValue(), firstChat.prompt);
    await verifyAttachment(composer(page));

    await writeFile(filename, updated, 'utf8');
    await panel.getByRole('button', { name: 'Обновить файлы', exact: true }).click();
    const refreshed = preview.locator('pre').filter({ hasText: updated.trim() });
    await refreshed.waitFor();
    assert.equal(await refreshed.textContent(), updated);
    await verifyAttachment(composer(page));

    const submit = composer(page).getByRole('button', { name: 'Отправить', exact: true });
    await submit.click();
    const attachedCall = await fixture.waitFor(1);
    assertWireAttachment(attachedCall);
    attachedCall.reply(firstChat.reply);
    await verifyTurn(page, firstChat, true);
    await attachment(composer(page)).waitFor({ state: 'detached' });

    await openChat(page, secondChat);
    assert.equal(await draft.inputValue(), secondChat.prompt);
    assert.equal(await attachment(composer(page)).count(), 0);
    await submit.click();
    const plainCall = await fixture.waitFor(2);
    assert.deepEqual(plainCall.users, [secondChat.prompt]);
    plainCall.reply(secondChat.reply);
    await verifyTurn(page, secondChat, false);

    await chooseFile({name:'local.txt',mimeType:'text/plain',buffer:Buffer.from(original)});
    await attachment(composer(page)).waitFor();
    await draft.fill('PIPA_LOCAL_SNAPSHOT');
    await submit.click();
    const localCall = await fixture.waitFor(3);
    const payload = localCall.users.at(-1);
    assert.ok(payload.includes(JSON.stringify({localFile:'local.txt',text:original})));
    assert.ok(!payload.includes(root));
    localCall.reply('LOCAL_OK');
    await page.locator('.message-agent .message-body').getByText('LOCAL_OK',{exact:true}).waitFor();

    await closeApp(app);
    app = undefined;
    const reopened = await launch();
    await openChat(reopened, {title:firstChat.prompt});
    await verifyTurn(reopened, firstChat, true);
    await openChat(reopened, {title:secondChat.prompt});
    await verifyTurn(reopened, secondChat, false);
    await reopened.locator('.pp-chat-file .pp-chip-label').filter({hasText:'local.txt'}).waitFor();
    assert.equal(fixture.count, 3, 'Restart should not send any model requests.');
    console.log('Electron verified isolated chat drafts and an immutable UTF-8 file snapshot in the Pi request and restarted history.');
  } finally {
    try { await closeApp(app); }
    finally {
      await fixture?.close();
      if (dirname(root) === base && basename(root).startsWith('pi-pa-desktop-file-attachment-')) {
        await rm(root, { force: true, recursive: true, maxRetries: 3 });
      }
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
