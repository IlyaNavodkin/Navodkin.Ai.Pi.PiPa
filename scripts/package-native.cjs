// Build for the current OS only, with a pinned Electron runtime. No publish step.
'use strict'
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {execFileSync}=require('node:child_process')
const {createReadStream}=require('node:fs')
const {tmpdir}=require('node:os')
const {access,cp,lstat,mkdir,mkdtemp,readFile,readlink,readdir,realpath,rename,rm,writeFile}=require('node:fs/promises')
const {basename,dirname,join,isAbsolute,relative,resolve,sep}=require('node:path')
const {compiledPaths,json,installedProduction,copyTree,assertAbsent,checkOutputParent}=require('./package-windows.cjs')
const {validate}=require('./check-lock.cjs')
const repo=resolve(__dirname,'..')
const mac=process.platform==='darwin',win=process.platform==='win32'
// Git for Windows can put GNU tar first on PATH. It treats D: as a remote host.
const tar=win?join(process.env.SystemRoot,'System32','tar.exe'):'tar'
function launcher(platform){
  if(platform==='darwin')return 'Pi Pa.app/Contents/MacOS/Pi Pa'
  if(platform==='linux')return 'pi-pa'
  if(platform==='win32')return 'pi-pa.exe'
  throw Error('No native package available for '+platform)
}
const exec=(file,args,cwd=repo)=>execFileSync(file,args,{cwd,stdio:'inherit',windowsHide:true})
function inside(root,file){
  const diff=relative(root,file)
  return !isAbsolute(diff)&&diff!=='..'&&!diff.startsWith('..'+sep)
}
// Only official Electron framework links are expected. Never resolve an absolute or escaping link into the archive.
async function stageRuntime(source,dest){
  const root=await realpath(source)
  await cp(source,dest,{recursive:true,errorOnExist:true,force:false,verbatimSymlinks:true,filter:async path=>{
    if(basename(path)==='default_app.asar')return false
    const meta=await lstat(path)
    if(meta.isSymbolicLink()){
      const link=await readlink(path)
      assert.ok(!isAbsolute(link)&&inside(root,resolve(dirname(path),link))&&inside(root,await realpath(path)),path)
    }else assert.ok(meta.isFile()||meta.isDirectory(),path)
    return true
  }})
}
async function writeApp(app,pkg,lock){
  await mkdir(app,{recursive:true})
  const {name,description,version,main,license}=pkg
  await writeFile(join(app,'package.json'),JSON.stringify({name,description,version,main,license,private:true},null,2)+'\n',{flag:'wx'})
  for(const entry of compiledPaths){
    const destination=join(app,'dist',entry)
    await mkdir(dirname(destination),{recursive:true})
    await copyTree(join(repo,'dist',entry),destination,p=>/\.exe$/i.test(p))
  }
  for(const {path,location} of await installedProduction(lock)){
    const destination=join(app,...path.split('/'))
    await mkdir(dirname(destination),{recursive:true})
    await copyTree(location,destination)
  }
}
async function digest(path){
  const sha=createHash('sha256')
  for await(const chunk of createReadStream(path))sha.update(chunk)
  return sha.digest('hex')
}
async function archiveStage(stage,output,platform=process.platform){
  const name=basename(stage)
  exec(tar,platform==='win32'?['-a','-cf',output,name]:['-czf',output,name],dirname(stage))
  await writeFile(output+'.sha256',(await digest(output))+'  '+basename(output)+'\n',{flag:'wx'})
}
async function packageNative(){
  assert.ok(['x64','arm64'].includes(process.arch))
  const launcherPath=launcher(process.platform)
  const pkg=await json(join(repo,'package.json')),lock=await json(join(repo,'package-lock.json'))
  const lockEntries=validate(pkg,lock),version=lock.packages['node_modules/electron'].version
  const runtime=join(repo,'node_modules','electron','dist')
  assert.equal((await readFile(join(runtime,'version'),'utf8')).trim(),version,'Electron version differs from package-lock.json')
  const fileName='Pi-Pa-'+pkg.version+'-'+process.platform+'-'+process.arch
  const supplied=process.argv.slice(2).filter(arg=>arg!=='--smoke')
  assert.ok(supplied.length<2&&!supplied[0]?.startsWith('-'),'Use [archive-path] [--smoke]')
  const target=resolve(supplied[0]||join(repo,'artifacts',fileName+(win?'.zip':'.tar.gz')))
  assert.ok(target.endsWith(win?'.zip':'.tar.gz'),'Use .zip on Windows and .tar.gz on POSIX')
  await mkdir(dirname(target),{recursive:true})
  const parent=await realpath(dirname(target))
  await checkOutputParent(parent)
  assert.equal(relative(parent,dirname(target)),'','Destination must not be linked')
  await assertAbsent(target);await assertAbsent(target+'.sha256')
  const work=await mkdtemp(join(parent,'.native-package-'))
  const bundle=join(work,fileName),appDir=mac?join(bundle,'Pi Pa.app'):bundle
  const temp=await realpath(tmpdir())
  let check
  const app=mac?join(appDir,'Contents','Resources','app'):join(bundle,'resources','app')
  try{
    if(win)exec(process.execPath,[join(repo,'scripts','package-windows.cjs'),bundle])
    else{
      if(mac)await mkdir(bundle)
      await stageRuntime(mac?join(runtime,'Electron.app'):runtime,appDir)
      if(mac)await rename(join(appDir,'Contents','MacOS','Electron'),join(bundle,launcherPath))
      else await rename(join(bundle,'electron'),join(bundle,'pi-pa'))
      await writeApp(app,pkg,lock)
    }
    for(const path of [pkg.main,'dist/apps/desktop/renderer/index.html','dist/apps/desktop/preload/index.js','dist/packages/core/index.js','dist/packages/pi-worker/src/main.js'])
      assert.ok((await lstat(join(app,path))).isFile(),path)
    const binary=join(bundle,launcherPath)
    await access(binary,win?0:1)
    // Keep the runtime's own LICENSE intact alongside the application's terms.
    await copyTree(join(repo,'LICENSE'),join(bundle,'LICENSE-Pi-Pa.txt'))
    await copyTree(join(repo,'THIRD_PARTY_NOTICES.md'),join(bundle,'THIRD_PARTY_NOTICES.md'))
    if(mac){
      // Electron uses the main executable name to distinguish packaged builds.
      const plist=join(appDir,'Contents','Info.plist')
      const update=(file,key,value)=>{
        const utility='/usr/libexec/PlistBuddy'
        let exists=true
        try{execFileSync(utility,['-c','Print :'+key,file],{stdio:'ignore'})}catch{exists=false}
        exec(utility,['-c',(exists?'Set :'+key+' ':'Add :'+key+' string ')+value,file])
      }
      update(plist,'CFBundleExecutable','Pi Pa')
      update(plist,'CFBundleName','Pi Pa');update(plist,'CFBundleDisplayName','Pi Pa')
      update(plist,'CFBundleIdentifier','local.pipa.workspace')
      update(plist,'CFBundleShortVersionString',pkg.version);update(plist,'CFBundleVersion',pkg.version)
      const frameworks=join(appDir,'Contents','Frameworks')
      for(const child of await readdir(frameworks))if(child.startsWith('Electron Helper')&&child.endsWith('.app')){
        const childPlist=join(frameworks,child,'Contents','Info.plist')
        const suffix=child.replace(/[^a-zA-Z]/g,'').toLowerCase()
        update(childPlist,'CFBundleIdentifier','local.pipa.workspace.'+suffix)
      }
      // Local ad-hoc identity only. Not Developer ID, notarization or a distribution signature.
      exec('/usr/bin/codesign',['--force','--deep','--sign','-',appDir])
      exec('/usr/bin/codesign',['--verify','--deep','--strict',appDir])
    }
    const info={name:pkg.name,version:pkg.version,platform:process.platform,arch:process.arch,electron:version,executable:launcherPath,
      lockEntries,lockSHA256:await digest(join(repo,'package-lock.json')),signing:mac?'ad-hoc, not notarized':'no Pi Pa distribution signature',
      helpers:{executableChecks:win,fileRewind:win||process.platform==='linux'}}
    await writeFile(join(bundle,'build-info.json'),JSON.stringify(info,null,2)+'\n',{flag:'wx'})
    const staged=join(work,basename(target))
    await archiveStage(bundle,staged)
    // Smoke-test the bytes we actually deliver, including links and permissions after extraction.
    assert.equal(await readFile(staged+'.sha256','utf8'),(await digest(staged))+'  '+basename(target)+'\n')
    check=await mkdtemp(join(temp,'Pi Pa test-'))
    exec(tar,['-xf',staged,'-C',check])
    const extracted=join(check,fileName)
    const restored=join(extracted,launcherPath)
    for (const [source, shipped] of [['LICENSE','LICENSE-Pi-Pa.txt'],['THIRD_PARTY_NOTICES.md','THIRD_PARTY_NOTICES.md']]) {
      assert.equal(await digest(join(extracted,shipped)),await digest(join(repo,source)))
    }
    assert.equal(await digest(restored),await digest(binary))
    assert.deepEqual(await json(join(extracted,'build-info.json')),info)
    if(mac)exec('/usr/bin/codesign',['--verify','--deep','--strict',join(extracted,'Pi Pa.app')])
    if(process.argv.includes('--smoke')||process.env.CI==='true'){
      const test=(name,...args)=>exec(process.execPath,[join(repo,'tests','desktop',name+'.cjs'),...args],check)
      test('r9-acceptance',restored)
      test('profile-backup','--distribution',extracted)
      if(win){
        test('portable',extracted)
        for(const name of ['workflow-executable-check','workflow-studio'])
          test(name,'--distribution',extracted)
      }
      info.smoke='passed'
    }
    await assertAbsent(target);await assertAbsent(target+'.sha256')
    await rename(staged,target);await rename(staged+'.sha256',target+'.sha256')
    console.log(JSON.stringify({...info,archive:basename(target)}))
  }finally{
    if(check&&dirname(check)===temp&&basename(check).startsWith('Pi Pa test-'))await rm(check,{recursive:true,force:true,maxRetries:5,retryDelay:200})
    if(dirname(work)===parent&&basename(work).startsWith('.native-package-'))await rm(work,{recursive:true,force:true,maxRetries:3})
  }
}
module.exports={inside,stageRuntime,launcher,archiveStage,digest,tar}
if(require.main===module)packageNative().catch(error=>{console.error(error);process.exitCode=1})
