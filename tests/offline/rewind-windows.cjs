const assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
assert.equal(process.platform,'win32','This gate checks the actual app Windows directory and file guard. Run npm run build:terminal first.');
const child=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning','--import','./scripts/runtime/source-loader.mjs',
  '--test','tests/offline/chat-rewind.test.mjs'],{stdio:'inherit',windowsHide:true,env:{...process.env,PIPA_REQUIRE_R5_FILE_REWIND:'1'}});
if(child.error)throw child.error;
process.exitCode=child.status??1;
