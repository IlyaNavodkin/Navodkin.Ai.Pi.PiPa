import {execFileSync} from 'node:child_process'
import {readFileSync, writeFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {createInterface} from 'node:readline/promises'

process.chdir(fileURLToPath(new URL('../',import.meta.url)))
const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim()
const history='apps/desktop/renderer/ui/releases.json'
const files=['package.json','package-lock.json',history,'CHANGELOG.md']
const read=file=>JSON.parse(readFileSync(file,'utf8'))
const pkg=read(files[0]), lock=read(files[1]), releases=read(history)
const labels={breaking:'Несовместимые изменения',feat:'Новое',fix:'Исправления',perf:'Быстродействие',refactor:'Улучшения',other:'Другие изменения'}
const levels=['auto','patch','minor','major']
function notes({version,date,groups}){
  let text='## v'+version+' · '+date+'\n'
  for(const [kind,items] of Object.entries(groups)){
    text+='\n### '+labels[kind]+'\n\n'
    for(const item of items)text+='- '+item.text.replaceAll('&','&amp;').replaceAll('<','&lt;').replace(/([\\*_~\x60[\]])/g,'\\$1')+'\n'
  }
  return text
}
const markdown=()=>'# Pi Pa · История изменений\n\n'+releases.map(notes).join('\n')
function verify(){
  if(!/^\d+\.\d+\.\d+$/.test(pkg.version)||[lock.version,lock.packages[''].version,releases[0].version].some(v=>v!==pkg.version))
    throw Error('Package, lock and history versions must agree')
  if(new Set(releases.map(x=>x.version)).size!==releases.length)throw Error('Duplicate release version')
  for(const entry of releases){
    if(!/^\d{4}-\d{2}-\d{2}$/.test(entry.date)||!Number.isFinite(Date.parse(entry.date)))throw Error('Invalid release date')
    const groups=Object.entries(entry.groups)
    if(!groups.length||groups.some(([key,list])=>!Object.hasOwn(labels,key)||!Array.isArray(list)||!list.length||
      list.some(item=>typeof item.text!=='string'||!item.text.trim())))throw Error('Invalid release notes')
  }
  if(process.env.GITHUB_REF_TYPE==='tag'&&process.env.GITHUB_REF_NAME!=='v'+pkg.version)throw Error('Release tag mismatch')
  if(markdown()!==readFileSync(files[3],'utf8').replaceAll('\r\n','\n'))throw Error('CHANGELOG.md differs from release history')
}
function plan(){
  const tag='v'+pkg.version
  const tagged=git('tag','--list',tag)
  if(!tagged&&pkg.version!=='0.1.0')throw Error('Missing local tag '+tag+'. Fetch tags before releasing.')
  // Baseline of the untagged 0.1.0 build. Its earlier subjects predate Conventional Commits.
  const base=tagged||'ed10b5ed99a44d0f5be84bd0dcfcca48f49b6c72'
  git('merge-base','--is-ancestor',base,'HEAD')
  const entries=git('log','--no-merges','--format=%s%x00%b%x00',base+'..HEAD').split('\0')
  let level=0
  const changes={}
  for(let i=0;i+1<entries.length;i+=2){
    const match=/^([a-z]+)(?:\([^)]+\))?(!)?:\s+(.+)$/.exec(entries[i].trim())
    if(!match)continue
    const [,type,bang,text]=match
    const breaking=bang||/^BREAKING[ -]CHANGE:\s*\S/m.test(entries[i+1])
    if(!breaking&&!['feat','fix','perf','refactor'].includes(type))continue
    const kind=breaking?'breaking':type
    level=Math.max(level,breaking?3:type==='feat'?2:1)
    changes[kind]??=[]
    changes[kind].push({text})
  }
  const groups=Object.fromEntries(Object.keys(labels).filter(key=>changes[key]).map(key=>[key,changes[key]]))
  return {groups,level}
}
async function run(args){
  if(args.length===1&&args[0]==='--markdown'){process.stdout.write(markdown());return}
  if(args.length===1&&args[0]==='--check'){verify();return}
  if(args.length===1&&args[0]==='--notes'){verify();process.stdout.write(notes(releases[0]));return}
  if(args.includes('--help'))return console.log('npm run release -- [auto|patch|minor|major] [--dry-run] [--yes] [--push|--no-push]')
  const bumps=args.filter(arg=>levels.includes(arg))
  if(bumps.length>1||args.some(a=>![...levels,'--dry-run','--yes','--push','--no-push'].includes(a))||
    (args.includes('--push')&&args.includes('--no-push')))throw Error('Unknown or conflicting arguments. See --help')
  verify()
  const push=args.includes('--push')
  if(push&&!args.includes('--dry-run'))git('fetch','origin','--tags')
  const {groups,level}=plan()
  const requested=levels.indexOf(bumps[0]??'auto')
  if(requested&&requested<level)throw Error('Commits require at least '+levels[level])
  if(!requested&&!level)return console.log('No release changes.')
  if(!level)groups.other=[{text:'Обновление сборки Pi Pa.',en:'Pi Pa build update.'}]
  const bump=requested||level
  const parts=pkg.version.split('.').map(Number)
  parts[3-bump]++
  parts.fill(0,4-bump)
  const version=parts.join('.'),tag='v'+version
  const release={version,date:new Date().toISOString().slice(0,10),groups}
  console.log(notes(release))
  if(args.includes('--dry-run'))return
  const head=git('rev-parse','HEAD')
  function guard(){
    if(git('branch','--show-current')!=='main'||git('status','--porcelain')||git('rev-parse','HEAD')!==head)
      throw Error('Release requires a clean, unchanged main branch')
    if(git('tag','--list',tag))throw Error('Tag already exists')
    if(git('branch','-r','--list','origin/main'))git('merge-base','--is-ancestor','origin/main','HEAD')
  }
  guard()
  if(!args.includes('--yes')){
    const prompt=createInterface({input:process.stdin,output:process.stdout})
    try{if((await prompt.question('Create '+tag+(push?' and push to origin':' locally')+'? [y/N] ')).trim().toLowerCase()!=='y')return}
    finally{prompt.close()}
  }
  guard()
  pkg.version=lock.version=lock.packages[''].version=version
  releases.unshift(release)
  for(const [i,obj] of [pkg,lock,releases].entries())writeFileSync(files[i],JSON.stringify(obj,null,2)+'\n')
  writeFileSync(files[3],markdown())
  verify()
  for(const task of ['test:release','test','build']){
    execFileSync(process.execPath,[process.env.npm_execpath,'run',task],{stdio:'inherit'})
  }
  if(git('rev-parse','HEAD')!==head||git('branch','--show-current')!=='main')throw Error('Branch changed during checks')
  verify()
  git('add','--',...files)
  git('commit','--only','-m','chore(release): '+tag,'--',...files)
  git('tag','-a',tag,'-m',notes(release))
  console.log('Created '+tag+' locally')
  if(push)console.log(git('push','--atomic','origin','main','refs/tags/'+tag))
}
run(process.argv.slice(2)).catch(error=>{console.error(error.message);process.exitCode=1})
