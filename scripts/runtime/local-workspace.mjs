/** Local offline workspace client. The child is the same Core IPC entry as Electron. */
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const entry = fileURLToPath(new URL('../../packages/core/index.ts', import.meta.url));
const loader = new URL('./source-loader.mjs', import.meta.url).href;
const marker = '.pi-pa-offline-workspace';
const signature = 'pi-pa local CLI workspace 1\n';
async function openCore(folder) {
  // Refuse to treat arbitrary desktop profiles as a CLI demo. Only this CLI creates markers.
  if (await readFile(join(folder, marker), 'utf8') !== signature) throw Error('Это не папка рабочей области CLI.');
  const child = fork(entry, [join(folder, 'profile')], { cwd: fileURLToPath(new URL('../../', import.meta.url)),
    execArgv: ['--disable-warning=ExperimentalWarning', '--import', loader], stdio: ['ignore','ignore','pipe','ipc'],
    env: { PATH: process.env.PATH ?? '', HOME: folder, USERPROFILE: folder, TMPDIR: tmpdir(),
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) } });
  const waiters = new Map(); let detail = '';
  child.stderr.setEncoding('utf8').on('data', s => { detail = (detail + s).slice(-600); });
  const exited = once(child, 'exit'); exited.catch(() => {});
  function fail(err) { for (const w of waiters.values()) { clearTimeout(w.timer); w.reject(err); } waiters.clear(); }
  child.once('error', fail);
  child.once('exit', () => fail(Error('Процесс ядра завершился. ' + detail)));
  child.on('message', msg => {
    const w = waiters.get(msg?.id); if (!w) return;
    clearTimeout(w.timer); waiters.delete(msg.id);
    if ('error' in msg) w.reject(Error(msg.error)); else w.resolve(msg.value);
  });
  return {
    request(request) { return new Promise((resolve, reject) => {
      if (!child.connected) return reject(Error('Ядро не подключено.'));
      const id = randomUUID(); const timer = setTimeout(() => { waiters.delete(id); reject(Error('Ядро не ответило за 12 секунд.')); }, 12_000);
      waiters.set(id, {resolve, reject, timer});
      child.send({id, request}, e => { if (e) { clearTimeout(timer); waiters.delete(id); reject(e); } });
    }); },
    async close() {
      if (child.connected) child.disconnect();
      const timeout = setTimeout(() => child.kill(), 4000);
      try { const [code] = await exited; if (code !== 0) throw Error('Ядро завершилось с ошибкой. ' + detail); }
      finally { clearTimeout(timeout); }
    },
  };
}
export async function init(folder) {
  await mkdir(folder, {recursive:true});
  if ((await readdir(folder)).length !== 0) throw Error('Для init нужна новая или пустая папка.');
  await writeFile(join(folder, marker), signature, {flag:'wx', mode:0o600});
  await mkdir(join(folder,'project'));
  const core = await openCore(folder);
  try { const project = await core.request({type:'project.create',root:join(folder,'project')});
    return await core.request({type:'conversation.create', projectId:project.id});
  } finally { await core.close(); }
}
export async function execute(command, dir, chatId, mode, expectedVersion) {
  const core = await openCore(dir);
  try {
    const snapshot = await core.request({type:'snapshot'});
    if (command === 'status') return {projects:snapshot.projects, conversations:snapshot.conversations.map(({id,title,mode,modeVersion})=>({id,title,mode,modeVersion}))};
    if (command === 'new-chat') { const project = snapshot.projects[0]; if (!project) throw Error('Проект не найден.'); return await core.request({type:'conversation.create',projectId:project.id}); }
    const chat = snapshot.conversations.find(c=>c.id === chatId); if (!chat) throw Error('Чат не найден.');
    return await core.request({type:'conversation.mode',conversationId:chatId,expectedVersion:expectedVersion ?? chat.modeVersion,mode});
  } finally { await core.close(); }
}
