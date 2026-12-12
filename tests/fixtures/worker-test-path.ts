import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Compiled tests run in dist/tests; the deliberately inert JS fixture is shipped with source tests.
export const fixtureWorker = resolve(__dirname,__filename.endsWith('.ts')?'.':'../../../tests/fixtures','local-worker-transport.cjs');
export async function workerDirectory() {
  const root=await mkdtemp(join(tmpdir(),'pi-pa-worker-peer-')),cwd=join(root,'project'),agentDir=join(root,'agent'),sessionDir=join(root,'session');
  const cleanup=()=>rm(root,{recursive:true,force:true,maxRetries:3});
  try {await Promise.all([mkdir(cwd),mkdir(agentDir),mkdir(sessionDir)]);return {root,cwd,agentDir,sessionDir,cleanup};}
  catch(error) {await cleanup();throw error;}
}
