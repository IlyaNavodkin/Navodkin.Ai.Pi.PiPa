'use strict'
const assert = require('node:assert/strict')
const {readFile, writeFile} = require('node:fs/promises')

// Only called on our staging copy, before hashing and any distribution signing.
module.exports = async function brandWindows(file, logo, version) {
  const {NtExecutable, NtExecutableResource, Resource, Data} = await import('resedit')
  const png = await readFile(logo)
  assert.equal(png.readUInt32BE(16), 256)
  assert.equal(png.readUInt32BE(20), 256)
  const exe = NtExecutable.from(await readFile(file), {ignoreCert:true})
  const resources = NtExecutableResource.from(exe)
  const groups = Resource.IconGroupEntry.fromEntries(resources.entries)
  const versions = Resource.VersionInfo.fromEntries(resources.entries)
  assert.ok(groups.length && versions.length, 'Missing Electron resources')
  for (const {id,lang} of groups) {
    Resource.IconGroupEntry.replaceIconsForResource(resources.entries,id,lang,[new Data.RawIconItem(png,256,256,32)])
  }
  for (const info of versions) {
    for (const locale of info.getAllLanguagesForStringValues()) {
      info.setFileVersion(version.split('-')[0],locale.lang)
      info.setProductVersion(version.split('-')[0],locale.lang)
      info.setStringValues(locale, {
        FileDescription:'Pi Pa',ProductName:'Pi Pa',CompanyName:'Pi Pa',
        InternalName:'pi-pa',OriginalFilename:'pi-pa.exe',ProductVersion:version,
      })
    }
    info.outputToResourceEntries(resources.entries)
  }
  resources.outputResource(exe)
  const output = exe.generate()
  const check = NtExecutableResource.from(NtExecutable.from(output))
  const [icon] = Resource.IconGroupEntry.fromEntries(check.entries)[0].getIconItemsFromEntries(check.entries)
  assert.ok(icon.isRaw() && png.equals(Buffer.from(icon.bin)), 'Missing Pi Pa icon')
  await writeFile(file,Buffer.from(output))
}
