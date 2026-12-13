import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,copyFileSync,writeFileSync,readFileSync,rmSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {tmpdir} from 'node:os'

test('Conventional Commits produce synchronized release notes, package, tag and About history',t=>{
  const cwd=mkdtempSync(join(tmpdir(),'pi-pa-release-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true,maxRetries:4}))
  const env={...process.env,GITHUB_REF_TYPE:'',GIT_CONFIG_GLOBAL:join(cwd,'.git','empty')}
  const exec=(cmd,...args)=>execFileSync(cmd,args,{cwd,encoding:'utf8',env,stdio:'pipe'}).trim()
  const git=(...args)=>exec('git',...args)
  const run=(...args)=>exec(process.execPath,'scripts/release.mjs',...args)
  const write=(name,data)=>writeFileSync(join(cwd,name),JSON.stringify(data))
  const read=name=>JSON.parse(readFileSync(join(cwd,name)))
  const history='apps/desktop/renderer/ui/releases.json'
  mkdirSync(join(cwd,'scripts'))
  mkdirSync(join(cwd,'apps/desktop/renderer/ui'),{recursive:true})
  copyFileSync('scripts/release.mjs',join(cwd,'scripts/release.mjs'))
  const version='1.0.0'
  write('package.json',{name:'sample',version,scripts:{'test:release':'node -v',test:'node -v',build:'node scripts/release.mjs --check'}})
  write('package-lock.json',{version,packages:{'':{version}}})
  write(history,[{version,date:'2026-01-01',groups:{feat:[{text:'Base'}]}}])
  writeFileSync(join(cwd,'CHANGELOG.md'),run('--markdown')+'\n')
  git('init','-b','main')
  git('config','user.name','Local Test')
  git('config','user.email','test@example.invalid')
  git('add','.')
  const commit=message=>git('commit','--allow-empty','-m',message)
  commit('base')
  git('tag','v1.0.0')
  commit('docs: examples')
  assert.match(run('--dry-run'),/No release changes/)
  commit('refactor(ui): align buttons')
  assert.match(run('--dry-run'),/v1\.0\.1/)
  commit('perf: load faster')
  commit('fix(chat): close outside')
  commit('feat(ui): история <версий>')
  assert.match(run('--dry-run'),/v1\.1\.0/)
  assert.equal(git('status','--porcelain'),'')
  assert.throws(()=>run('patch','--yes'),/at least minor/)
  writeFileSync(join(cwd,'untracked'),'dirty')
  assert.throws(()=>run('--yes'),/clean/)
  rmSync(join(cwd,'untracked'))
  run('--yes','--no-push')
  assert.equal(git('cat-file','-t','v1.1.0'),'tag')
  assert.equal(git('status','--porcelain'),'')
  assert.equal(read('package-lock.json').packages[''].version,'1.1.0')
  assert.equal(read(history)[0].groups.feat[0].text,'история <версий>')
  assert.match(run('--notes'),/история &lt;версий>/)
  assert.match(run('--yes'),/No release changes/)
  commit('fix(api): compatibility\n\nBREAKING CHANGE: new message format')
  assert.match(run('--dry-run'),/v2\.0\.0/)
  commit('feat!: new schema')
  assert.match(run('--dry-run'),/v2\.0\.0/)
  env.GITHUB_REF_TYPE='tag'
  env.GITHUB_REF_NAME='v9.9.9'
  assert.throws(()=>run('--check'),/tag mismatch/)
})
