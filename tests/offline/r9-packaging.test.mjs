import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {lstat,mkdir,mkdtemp,rm,readFile,symlink,writeFile,realpath} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {execFileSync} from 'node:child_process'
import {createRequire} from 'node:module'
const require=createRequire(import.meta.url)
const {validate}=require('../../scripts/check-lock.cjs')
const {checkVersion}=require('../../scripts/bundle.cjs')
const {inside,stageRuntime,launcher,archiveStage,digest,tar}=require('../../scripts/package-native.cjs')
const {copyTree}=require('../../scripts/package-windows.cjs')
const root=fileURLToPath(new URL('../../',import.meta.url))
const read=file=>readFileSync(join(root,file),'utf8')
test('lock fail-loud: exact dependencies, SHA512 + registry only, pinned native CI actions and scripts',()=>{
  const pkg=JSON.parse(read('package.json')),lock=JSON.parse(read('package-lock.json'))
  assert.ok(validate(pkg,lock)>100)
  checkVersion(pkg,lock,'v'+pkg.version)
  assert.throws(()=>checkVersion(pkg,lock,'v9.9.9-mismatch'))
  assert.throws(()=>checkVersion(pkg,{...lock,version:'0.0.0'}))
  const originals=lock.packages['node_modules/electron']
  for(const patch of [{integrity:'sha512-blob'},{version:'0.0.1'},{link:true},{resolved:'https://example.com/bad.tgz'}]){
    lock.packages['node_modules/electron']={...originals,...patch};assert.throws(()=>validate(pkg,lock))
  }
  const yaml=read('scripts/desktop.yml')
  assert.match(yaml,/workflow_dispatch:/)
  assert.match(yaml,/1920x1080x24/)
  assert.match(yaml,/npm run bundle/)
  for(const os of ['windows-2025','ubuntu-22.04','macos-15'])assert.ok(yaml.includes(os))
  const actions=yaml.match(/uses: .+/g)
  assert.equal(actions.length,3);for(const action of actions)assert.match(action,/^uses: actions\/[a-z-]+@[0-9a-f]{40} /)
  for(const [,name] of yaml.matchAll(/npm run ([^\s]+)/g))assert.ok(pkg.scripts[name],name)
  assert.match(yaml,/if-no-files-found: error/);assert.doesNotMatch(yaml,/continue-on-error|publish|secrets\.|--no-sandbox/)
  assert.equal(launcher('win32'),'pi-pa.exe');assert.equal(launcher('linux'),'pi-pa')
  assert.match(launcher('darwin'),/Contents\/MacOS/);assert.throws(()=>launcher('unknown'))
})
test('stage a synthetic runtime in a path with spaces, deny escaping links and check the extracted archive and digest',async t=>{
  const root=await mkdtemp(join(await realpath(tmpdir()),'Pi Pa packaging '))
  t.after(()=>rm(root,{force:true,recursive:true,maxRetries:3}))
  const src=join(root,'runtime'),out=join(root,'Pi Pa'),unpack=join(root,'unpack')
  assert.ok(!inside(src,join(root,'runtime-2')))
  await mkdir(src);await mkdir(unpack)
  await writeFile(join(src,'electron'),'sample',{mode:0o755});await writeFile(join(src,'default_app.asar'),'not used')
  if(process.platform!=='win32')await symlink('electron',join(src,'internal'))
  await stageRuntime(src,out)
  await assert.rejects(lstat(join(out,'default_app.asar')))
  const win=process.platform==='win32',archive=join(root,win?'artifact.zip':'artifact.tar.gz')
  await archiveStage(out,archive)
  assert.ok((await readFile(archive+'.sha256','utf8')).startsWith(await digest(archive)))
  execFileSync(tar,['-xf',archive,'-C',unpack])
  assert.equal(await digest(join(src,'electron')),await digest(join(unpack,'Pi Pa','electron')))
  if(!win){
    assert.ok((await lstat(join(unpack,'Pi Pa','internal'))).isSymbolicLink())
    assert.ok((await lstat(join(unpack,'Pi Pa','electron'))).mode&0o111)
    await symlink('../artifact.tar.gz',join(src,'external'))
    await assert.rejects(stageRuntime(src,join(root,'rejected')))
  }
  const files=join(root,'compiled'),copy=join(root,'copy')
  await mkdir(files)
  for(const name of ['index.js','.env','auth.json','diagnostics.sqlite','state.sqlite','cookies'])await writeFile(join(files,name),'fixture')
  await copyTree(files,copy)
  assert.equal(await readFile(join(copy,'index.js'),'utf8'),'fixture')
  for(const name of ['.env','auth.json','diagnostics.sqlite','state.sqlite','cookies'])await assert.rejects(lstat(join(copy,name)))
})
