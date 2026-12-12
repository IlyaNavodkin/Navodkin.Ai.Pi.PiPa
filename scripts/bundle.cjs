'use strict'
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { resolve } = require('node:path')
const { validate } = require('./check-lock.cjs')
const { launcher } = require('./package-native.cjs')

function checkVersion(pkg, lock, tag) {
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
  assert.equal(lock.version, pkg.version, 'package-lock version mismatch')
  assert.equal(lock.packages[''].version, pkg.version, 'locked app version mismatch')
  if (tag !== undefined) assert.equal(tag, 'v' + pkg.version, 'Git tag must match package.json')
}

function bundle() {
  const pkg = require('../package.json')
  const lock = require('../package-lock.json')
  validate(pkg, lock)
  checkVersion(pkg, lock, process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : undefined)
  launcher(process.platform)
  const cwd = resolve(__dirname, '..')
  const run = (...args) => execFileSync(process.execPath, args, { cwd, stdio: 'inherit', windowsHide: true })
  assert.ok(process.env.npm_execpath, 'Use npm run bundle')
  run(process.env.npm_execpath, 'run', 'build')
  if (process.platform === 'win32') {
    run('scripts/build-terminal.cjs')
    run('scripts/build-workflow-check.cjs')
  }
  run('scripts/package-native.cjs', ...process.argv.slice(2), '--smoke')
}

module.exports = { checkVersion }
if (require.main === module) bundle()
