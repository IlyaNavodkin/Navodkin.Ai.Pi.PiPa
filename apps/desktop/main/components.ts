import { access, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

async function present(file: string, executable = false) {
  try {
    if (executable) await access(file, constants.X_OK)
    const info = await stat(file)
    return info.isFile() && info.size > 0
  } catch { return false }
}

// Inspect files only. A model catalogue is requested separately through Core.
export async function inspectComponents(root: string, packaged: boolean, env = process.env, platform = process.platform) {
  const windows = platform === 'win32'
  const native = join(root, 'dist', 'packages', 'core', 'native')
  const sdk = (name: string) => present(join(root, 'node_modules', '@earendil-works', name, 'dist', 'index.js'))
  async function gitAvailable() {
    for (const dir of (env.PATH ?? '').split(delimiter)) {
      if (isAbsolute(dir) && await present(join(dir, windows ? 'git.exe' : 'git'), true)) return true
    }
    return false
  }
  const [pi, worker, mcp, git, terminal, checks, shell] = await Promise.all([
    sdk('pi-coding-agent'), present(join(root, 'dist', 'packages', 'pi-worker', 'src', 'main.js')),
    sdk('pi-mcp'), gitAvailable(),
    windows ? present(join(native, 'terminal-runner.exe'), true) : null,
    windows ? present(join(native, 'workflow-check-runner.exe'), true) : null,
    windows ? !!env.SystemRoot && present(join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), true) : null,
  ])
  return { packaged, windows, pi: pi && worker, mcp, git, terminal, checks, shell }
}

export type ComponentReport = Awaited<ReturnType<typeof inspectComponents>>
