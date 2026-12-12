const assert = require('node:assert/strict')
const { realpath } = require('node:fs/promises')
const { dirname, join, resolve } = require('node:path')
const { _electron } = require('playwright-core')
const { launcher } = require('../../scripts/package-native.cjs')

// Keep the same scenario for development and for the extracted native bundle.
module.exports = async function launchDesktop(repo, env, args = []) {
  for (const key of ['DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'LANG', 'TMPDIR']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  if (process.platform !== 'win32') env.HOME = dirname(env.PIPA_PROFILE_DIR)
  const [option, folder, ...extra] = process.argv.slice(2)
  if (!option) return _electron.launch({ executablePath: require('electron'), cwd: repo, args: [repo, ...args], env })
  assert.ok(option === '--distribution' && folder && !extra.length, 'Expected --distribution <bundle>')
  const executablePath = await realpath(resolve(folder, launcher(process.platform)))
  const cwd = dirname(executablePath)
  const resources = process.platform === 'darwin' ? join(cwd, '..', 'Resources') : join(cwd, 'resources')
  const app = await _electron.launch({ executablePath, cwd, args, env })
  try {
    const installed = await app.evaluate(({ app }) => ({
      packaged: app.isPackaged, root: app.getAppPath(), executable: process.execPath,
    }))
    assert.ok(installed.packaged)
    assert.equal(await realpath(installed.executable), executablePath)
    assert.equal(await realpath(installed.root), await realpath(join(resources, 'app')))
    return app
  } catch (error) {
    await app.close()
    throw error
  }
}
