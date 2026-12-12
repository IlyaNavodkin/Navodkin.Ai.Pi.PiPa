import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const cli = fileURLToPath(new URL('../../scripts/workspace.mjs', import.meta.url));
const exec = promisify(execFile);
const call = async (...args) => (await exec(process.execPath, [cli,...args], { timeout:9000, windowsHide:true,
  env:{PATH:process.env.PATH??'',...(process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{})} })).stdout;
const json = async (...args) => JSON.parse(await call(...args));

test('terminal user can initialize, switch a chat to Ask, reopen and see it alongside an independent Work chat',async t=>{
  const root=await mkdtemp(join(tmpdir(),'pi-pa-cli-test-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const dir=join(root,'new space');const first=await json('init',dir);
  assert.equal(first.mode,'work');assert.equal(first.modeVersion,0);
  const saved=await json('mode',dir,first.id,'ask');assert.equal(saved.mode,'ask');assert.equal(saved.modeVersion,1);
  assert.equal((await json('mode',dir,first.id,'ask')).modeVersion,1);
  const second=await json('new-chat',dir);assert.notEqual(first.id,second.id);
  const status=await json('status',dir);assert.equal(status.projects.length,1);
  assert.deepEqual(status.conversations.map(c=>[c.id,c.mode,c.modeVersion]),[[first.id,'ask',1],[second.id,'work',0]]);
  await assert.rejects(call('mode',dir,first.id,'other'));await assert.rejects(call('mode',dir,'unknown-chat','work'));
  assert.equal((await json('status',dir)).conversations[0].mode,'ask');
});
test('CLI refuses a nonempty directory and arbitrary unknown workspace without changing existing files',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'pi-pa-cli-guard-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  await mkdir(join(dir,'keep'));const file=join(dir,'keep','note');await writeFile(file,'untouched');
  await assert.rejects(call('init',dir));await assert.rejects(call('status',dir));
  assert.deepEqual(await readdir(dir),['keep']);assert.equal(await readFile(file,'utf8'),'untouched');
});
