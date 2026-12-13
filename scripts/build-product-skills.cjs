const {copyFileSync,mkdirSync}=require('node:fs')
const {join}=require('node:path')
const {productGuides}=require('../dist/packages/contracts/product-tools.js')
for(const name of productGuides){
  const folder=join('packages','core','product-skills',name)
  mkdirSync(join('dist',folder),{recursive:true})
  copyFileSync(join(folder,'SKILL.md'),join('dist',folder,'SKILL.md'))
}
