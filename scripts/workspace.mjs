import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { init, execute } from './runtime/local-workspace.mjs';
const help = `Pi Pa | локальная рабочая область без Electron и без провайдера\n  node scripts/workspace.mjs demo\n  node scripts/workspace.mjs init <новая папка>\n  node scripts/workspace.mjs status <папка>\n  node scripts/workspace.mjs new-chat <папка>\n  node scripts/workspace.mjs mode <папка> <id чата> ask|work\n`;
const [command, folder, id, mode, ...extra] = process.argv.slice(2);
try {
  if ((!command || command === '--help' || command === 'help') && !folder) console.log(help);
  else if (command === 'demo' && !folder) {
    const dir = await mkdtemp(join(tmpdir(), 'pi-pa-local-'));
    try {
      const chat = await init(dir); console.log('1. Core IPC: создан проект и чат:', chat.title, chat.mode, 'v'+chat.modeVersion);
      const saved = await execute('mode',dir,chat.id,'ask'); console.log('2. Режим сохранён:', saved.mode, 'v'+saved.modeVersion);
      const again = (await execute('status',dir)).conversations.find(c=>c.id===chat.id);
      if (again?.mode !== 'ask' || again.modeVersion !== 1) throw Error('Режим не сохранился после перезапуска.');
      console.log('3. Перезапуск Core: SQLite вернул тот же чат в режиме Ask v1. Проверка пройдена.');
    } finally { await rm(dir,{recursive:true,force:true}); }
  } else {
    if (!folder || extra.length || (command === 'mode' ? (!id || !['ask','work'].includes(mode)) : (id || !['init','status','new-chat'].includes(command)))) throw Error(help);
    const dir = resolve(folder); const result = command === 'init' ? await init(dir) : await execute(command,dir,id,mode);
    console.log(JSON.stringify(result,null,2));
  }
} catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
