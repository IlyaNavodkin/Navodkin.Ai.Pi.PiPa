'use strict'
const assert=require('node:assert/strict')
function validate(pkg,lock){
  assert.equal(lock.lockfileVersion,3,'Expected npm lockfileVersion 3')
  for(const kind of ['dependencies','devDependencies']){
    assert.deepEqual(lock.packages[''][kind],pkg[kind],kind+' changed; regenerate lock')
    for(const [name,v] of Object.entries(pkg[kind])){
      assert.match(v,/^\d+\.\d+\.\d+$/,'Pin exact production and build versions: '+name)
      assert.equal(lock.packages['node_modules/'+name]?.version,v,name)
    }
  }
  let count=0
  for(const [path,item] of Object.entries(lock.packages)){
    if(!path)continue
    assert.match(path,/^node_modules\//)
    assert.ok(!path.split('/').some(p=>!p||p==='.'||p==='..'||/[\\:]/.test(p)),path)
    assert.equal(Boolean(item.link),false,path)
    const src=new URL(item.resolved)
    assert.equal(src.origin,'https://registry.npmjs.org',path)
    assert.ok(!src.username&&!src.password&&!src.hash&&!src.search&&src.pathname.endsWith('.tgz'),path)
    assert.match(item.integrity,/^sha512-[A-Za-z0-9+/]{86}==$/,path)
    count++
  }
  return count
}
if(require.main===module)console.log('Registry entries with exact SHA-512:',validate(require('../package.json'),require('../package-lock.json')))
module.exports={validate}
