/** Portable, explicitly bounded companion suite for the real local Core; no third-party install. */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root=fileURLToPath(new URL('../../',import.meta.url));
if(Number(process.versions.node.split('.')[0]) < 24){console.error('Pi Pa offline tests require Node.js 24+.');process.exit(1);}
// Do not auto-discover Windows/Electron, network service, shell, or Pi SDK suites here.
// This complements (not replaces) npm test, type checking and Playwright on the target OS.
const suites={
  core:['activity-store','agent-store','agents','chat-forks','chat-groups','chat-mode','chat-mode-history','chat-sessions','chat-settings','core','diagnostics',
    'human-questions','profile-backup','profile-skill-backup','profile-snapshot','recovery-inbox','sdk-runtime','skill-runtime','subagent-runs','workflow-comments','workflow-parallel-graph','workflow-predicates','workflow-result','workflow-result-resolutions','workflow-store','workflow-runs','workflow-retry','workflow-rework',
    'workflow-browser-contract','workflow-executable-contract','workflow-parallel-runs'],
  renderer:['agent-browser-default','agent-skills','chat-mode-history','locale','r7-virtual-and-browser','terminal-stream','workflow-locale','workbench-r4','workspace-r6','workspace-state'],
  'pi-adapter':['ask-project-inspection','chat-activity','runtime-offline','worker-configuration','worker-transport-offline','workspace-context'],
};
const files=Object.entries(suites).flatMap(([group,names])=>names.map(name=>`tests/${group}/${name}.test.ts`));
files.push('tests/offline/r124-logs.test.mjs','tests/offline/r124-profile.test.mjs','tests/offline/r124-heap.test.mjs');
files.push('tests/offline/r123-picker.test.mjs','tests/offline/r10-components.test.mjs','tests/offline/r10-browser.test.mjs','tests/offline/r10-execution.test.mjs','tests/offline/r9-main.test.mjs','tests/offline/r9-ui.test.mjs','tests/offline/r9-packaging.test.mjs','tests/offline/r9-picker.test.mjs','tests/offline/r9-workflows.test.mjs','tests/offline/r9-notices.test.mjs','tests/offline/r9-insights.test.mjs','tests/offline/r8-browser-capture.test.mjs','tests/offline/r7.test.mjs','tests/offline/workspace-r6.test.mjs','tests/offline/chat-rewind.test.mjs','tests/offline/ipc.test.mjs','tests/offline/workspace-cli.test.mjs','tests/offline/desk.test.mjs','tests/offline/worker-entry.test.mjs','tests/offline/configuration-recovery.test.mjs','tests/offline/worker-confirmation.test.mjs','tests/offline/ask-leases.test.mjs');
const result=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning','--import','./scripts/runtime/source-loader.mjs',
  '--test','--test-concurrency=3',...files],{cwd:root,windowsHide:true,stdio:'inherit'});
if(result.error){console.error(result.error.message);process.exit(1);}
process.exitCode=result.status??1;
