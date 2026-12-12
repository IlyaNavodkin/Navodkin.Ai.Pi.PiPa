const { spawn } = require('node:child_process');
const { resolve } = require('node:path');

const root = resolve(__dirname, '..');
const npm = process.env.npm_execpath;
const core = ['--test', 'dist/tests/core/*.test.js', 'dist/tests/pi-adapter/*.test.js', 'dist/tests/renderer/*.test.js'];
const desktop = [
  ['tests/desktop/smoke.cjs', '--workspace'],
  ['tests/desktop/workspace-r6.cjs'],
  ['tests/desktop/chat-workspace.cjs'],
  ['tests/desktop/composer-r7.cjs'],
  ['tests/desktop/chat-rewind.cjs'],
  ['tests/desktop/locale.cjs'],
  ['tests/desktop/locale-workflows.cjs'],
  ['tests/desktop/smoke.cjs', '--agents'],
  ['tests/desktop/agent-skills.cjs'],
  ['tests/desktop/agent-project-tools.cjs'],
  ['tests/desktop/agent-switch.cjs'],
  ['tests/desktop/mcp.cjs'],
  ['tests/desktop/mcp-write.cjs'],
  ['tests/desktop/subagent.cjs'],
  ['tests/desktop/smoke.cjs', '--browser'],
  ['tests/desktop/control.cjs'],
  ['tests/desktop/browser-navigation.cjs'],
  ['tests/desktop/browser-navigation.cjs', '--history'],
  ['tests/desktop/browser-navigation.cjs', '--r12'],
  ['tests/desktop/browser-workspace.cjs'],
  ['tests/desktop/browser-headless.cjs'],
  ['tests/desktop/browser-forms.cjs'],
  ['tests/desktop/browser-forms.cjs','--files'],
  ['tests/desktop/browser-capture-r8.cjs'],
  ['tests/desktop/browser-capture-r8.cjs','--vision'],
  ['tests/desktop/browser-capture-r8.cjs','--text'],
  ['tests/desktop/browser-pointer.cjs'],
  ['tests/desktop/search.cjs'],
  ['tests/desktop/chat-r04.cjs'],
  ['tests/desktop/chat-settings.cjs'],
  ['tests/desktop/chat-mode.cjs'],
  ['tests/desktop/chat-compact.cjs'],
  ['tests/desktop/chat-memory.cjs'],
  ['tests/desktop/browser-annotations.cjs'],
  ['tests/desktop/browser-diagnostics.cjs'],
  ['tests/desktop/chat-parallel.cjs'],
  ['tests/desktop/chat-renderer-reload.cjs'],
  ['tests/desktop/chat-groups.cjs'],
  ['tests/desktop/chat-fork.cjs'],
  ['tests/desktop/project-files.cjs'],
  ['tests/desktop/project-locale.cjs'],
  ['tests/desktop/project-diff.cjs'],
  ['tests/desktop/project-revert.cjs'],
  ['tests/desktop/project-worktree.cjs'],
  ['tests/desktop/project-terminal.cjs'],
  ['tests/desktop/file-attachment.cjs'],
  ['tests/desktop/artifacts.cjs'],
  ['tests/desktop/workflows.cjs'],
  ['tests/desktop/workflow-studio.cjs'],
  ['tests/desktop/workflow-run.cjs'],
  ['tests/desktop/workflow-mcp.cjs'],
  ['tests/desktop/workflow-browser.cjs'],
  ['tests/desktop/workflow-parallel.cjs'],
  ['tests/desktop/workflow-retry.cjs'],
  ['tests/desktop/recovery-inbox.cjs'],
  ['tests/desktop/human-questions.cjs'],
  ['tests/desktop/workflow-predicates.cjs'],
  ['tests/desktop/workflow-result-resolution.cjs'],
  ['tests/desktop/workflow-review-retry.cjs'],
  ['tests/desktop/workflow-executable-check.cjs'],
  ['tests/desktop/workflow-run-export.cjs'],
  ['tests/desktop/definition-export.cjs'],
  ['tests/desktop/profile-backup.cjs'],
];

function run(args) {
  return new Promise((resolveExit) => {
    console.log(`\n${args.slice(0, 2).join(' ')}`);
    const child = spawn(process.execPath, args, { cwd: root, stdio: 'inherit', windowsHide: true });
    child.once('error', () => resolveExit(false));
    child.once('exit', code => resolveExit(code === 0));
  });
}

async function main() {
  if (!npm) throw new Error('Запустите проверку через npm run verify.');
  if (!await run([npm, 'run', 'build:typescript'])) return false;
  if (process.platform === 'win32' && !await run([npm, 'run', 'build:workflow-check'])) return false;
  if (process.platform === 'win32' && !await run([npm, 'run', 'build:terminal'])) return false;
  const failures = [];
  if (!await run(core)) failures.push(core.join(' '));
  if (!await run([npm, 'run', 'build:renderer'])) return false;
  const checks = process.platform === 'win32' ? desktop : [];
  for (const args of checks) {
    if (!await run(args)) failures.push(args.join(' '));
  }
  if (process.platform !== 'win32') console.log('\nПроверки Electron требуют Windows.');
  if (failures.length) console.error(`\nНе прошли проверки\n${failures.join('\n')}`);
  else console.log(`\nПроверки завершены (${checks.length + 1} команд).`);
  return failures.length === 0;
}

main().then(passed => { process.exitCode = passed ? 0 : 1; }, error => { console.error(error); process.exitCode = 1; });
