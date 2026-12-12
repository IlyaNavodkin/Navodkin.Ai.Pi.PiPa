import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createProjectInspection } from '../../packages/pi-adapter/src/ask-project-inspection.js';

const digest=(text:string)=>createHash('sha256').update(text).digest('hex');
async function tree(t:TestContext){
  const base=await mkdtemp(join(tmpdir(),'pi-pa-ask-read-'));
  t.after(()=>rm(base,{recursive:true,force:true,maxRetries:3}));
  const cwd=join(base,'project'),foreign=join(base,'other'),skills=join(base,'skill-snapshot','package');
  const inside=join(cwd,'safe');await Promise.all([mkdir(inside,{recursive:true}),mkdir(foreign),mkdir(skills,{recursive:true})]);
  const local='line one\nAlpha literal .?*\nline three\n',privateText='Synthetic file kept outside Ask scope',skillText='# Frozen example\nAct only on visible text.\n';
  await Promise.all([writeFile(join(inside,'note.txt'),local),writeFile(join(inside,'image.bin'),Buffer.from([0,1,2,3])),
    writeFile(join(foreign,'secret.txt'),privateText),writeFile(join(skills,'SKILL.md'),skillText),writeFile(join(skills,'not-in-grant.md'),'not approved')]);
  return {base,cwd,foreign,skills,inside,local,privateText,skillText};
}
function refused(value:{text:string;isError:boolean}, skip:string) {
  assert.equal(value.isError,true);assert.ok(!value.text.includes(skip),'denial must not reveal fixture content or full path');
}

test('Ask reads lines and supports bounded literal grep, find and ls using relative project paths only',async t=>{
  const {cwd,base}=await tree(t);const inspection=await createProjectInspection(cwd);
  const range=await inspection.run('read',{path:'safe/note.txt',offset:2,limit:1});
  assert.equal(range.isError,false);assert.match(range.text,/Alpha literal/);assert.doesNotMatch(range.text,/line one|line three/);
  const grep=await inspection.run('grep',{path:'safe',pattern:'alpha literal',ignoreCase:true});
  assert.equal(grep.isError,false);assert.match(grep.text,/note\.txt/);assert.match(grep.text,/Alpha literal/);
  const find=await inspection.run('find',{path:'safe',pattern:'*.txt'});
  assert.equal(find.isError,false);assert.match(find.text,/note\.txt/);assert.doesNotMatch(find.text,/image\.bin/);
  const list=await inspection.run('ls',{});assert.equal(list.isError,false);assert.match(list.text,/safe/);
  for(const entry of [range,grep,find,list])assert.equal(entry.text.includes(base),false);
  const regex=await inspection.run('grep',{path:'safe',pattern:'.+',literal:false});refused(regex,'Alpha literal');
});

test('Ask refuses unscoped paths, non-text inputs and links rather than following them',async t=>{
  const {cwd,foreign,privateText}=await tree(t);const file=join(foreign,'secret.txt');
  await symlink(foreign,join(cwd,'linked-directory'),process.platform==='win32'?'junction':'dir');
  await link(file,join(cwd,'linked-file.txt'));
  const inspection=await createProjectInspection(cwd);
  refused(await inspection.run('read',{path:file}),privateText);
  refused(await inspection.run('read',{path:'../other/secret.txt'}),privateText);
  refused(await inspection.run('read',{path:'linked-directory/secret.txt'}),privateText);
  refused(await inspection.run('read',{path:'linked-file.txt'}),privateText);
  refused(await inspection.run('read',{path:'https://example.invalid/local-fixture'}),privateText);
  refused(await inspection.run('read',{path:'safe/image.bin'}),privateText);
  refused(await inspection.run('ls',{path:'linked-directory'}),privateText);
  const gather=await inspection.run('grep',{path:'.',pattern:privateText});
  assert.equal(gather.text.includes(privateText),false);
  assert.doesNotMatch(gather.text,/linked-directory\/secret\.txt|linked-file\.txt/);
});

test('Ask preserves exact frozen skill text without lending access to its directory or a changed copy',async t=>{
  const {cwd,skills,skillText}=await tree(t),approved=join(skills,'SKILL.md');
  const inspection=await createProjectInspection(cwd,[{filePath:approved,sha256:digest(skillText)}]);
  const available=await inspection.run('read',{path:approved});assert.equal(available.isError,false);assert.match(available.text,/Frozen example/);
  const sibling=await inspection.run('read',{path:join(skills,'not-in-grant.md')});refused(sibling,'not approved');
  refused(await inspection.run('ls',{path:skills}),'Frozen example');
  await writeFile(approved,'fixture skill changed independently');
  refused(await inspection.run('read',{path:approved}),'fixture skill changed');
  await writeFile(approved,skillText);await writeFile(join(dirname(skills),'disabled'),'fixture revoke');
  refused(await inspection.run('read',{path:approved}),'Frozen example');
});

test('malformed Ask inspection input never turns into another action',async t=>{
  const {cwd}=await tree(t),inspection=await createProjectInspection(cwd);
  for(const args of [null,[],{path:3},{path:'safe/note.txt',limit:-1},{path:'safe/note.txt',extra:'do not use'}]) {
    refused(await inspection.run('read',args),'Alpha literal');
  }
  refused(await inspection.run('write' as 'read',{path:'safe/note.txt',content:'must not change it'}),'Alpha literal');
  const check=await inspection.run('read',{path:'safe/note.txt'});
  assert.equal(check.isError,false);assert.match(check.text,/Alpha literal/);assert.doesNotMatch(check.text,/must not change it/);
});

test('protected project metadata, a replaced project identity and cancellation are rejected by the executor itself',async t=>{
  const {cwd,base}=await tree(t);const inspection=await createProjectInspection(cwd);
  await writeFile(join(cwd,'.env'),'PRIVATE SYNTHETIC METADATA');
  refused(await inspection.run('read',{path:'.env'}),'PRIVATE SYNTHETIC METADATA');
  const files=await inspection.run('ls',{});assert.equal(files.isError,false);assert.doesNotMatch(files.text,/\.env/);
  refused(await inspection.run('read',{path:'safe/note.txt'},AbortSignal.abort()),'Alpha literal');
  const {rename}=await import('node:fs/promises');
  await rename(cwd,join(base,'old-project'));await mkdir(cwd);await writeFile(join(cwd,'changed-root.txt'),'DIFFERENT SYNTHETIC PROJECT');
  refused(await inspection.run('read',{path:'changed-root.txt'}),'DIFFERENT SYNTHETIC PROJECT');
});
