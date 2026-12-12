import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { inspectComponents } from '../../apps/desktop/main/components'

test('component check distinguishes optional tools, missing worker and unsupported Windows helpers', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pipa-components-'))
  t.after(() => rm(root, {recursive:true, force:true}))
  const env = { PATH: root, SystemRoot: root }
  const put = async (path:string) => {
    const file = join(root, path)
    await mkdir(dirname(file), {recursive:true})
    await writeFile(file, 'fixture', {mode:0o755})
  }
  await put('node_modules/@earendil-works/pi-coding-agent/dist/index.js')
  assert.equal((await inspectComponents(root, false, env, 'win32')).pi, false)
  await put('dist/packages/pi-worker/src/main.js')
  await put('git.exe')
  const windows = await inspectComponents(root, true, env, 'win32')
  assert.deepEqual(windows, {packaged:true, windows:true, pi:true, mcp:false, git:true, terminal:false, checks:false, shell:false})
  for (const platform of ['darwin', 'linux'] as const) {
    const report = await inspectComponents(root, false, env, platform)
    assert.deepEqual(report, {packaged:false, windows:false, pi:true, mcp:false, git:false, terminal:null, checks:null, shell:null})
  }
})
