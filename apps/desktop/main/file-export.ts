import { link, lstat, mkdtemp, open, realpath, rmdir, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { isProjectFileSegment } from '../../../packages/contracts/files'
import type { JsonExportResult } from '../preload/json-export'

type ExportError = Extract<JsonExportResult, { status: 'error' }>['reason']

function failure(reason: ExportError): JsonExportResult { return { status: 'error', reason } }

function code(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : undefined
}

function localAbsolutePath(path: string): boolean {
  return isAbsolute(path) && (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path))
}

export async function publishExclusiveExport(
  path: string, bytes: Uint8Array, canWrite: () => boolean, acceptName: (name: string) => boolean = () => true,
): Promise<JsonExportResult> {
  const name = basename(path)
  if (!localAbsolutePath(path) || !isProjectFileSegment(name) || !acceptName(name)) return failure('invalid_destination')
  let directory: string
  let directoryIdentity: { dev: bigint; ino: bigint }
  try {
    directory = await realpath(dirname(path))
    const stat = await lstat(directory, { bigint: true })
    if (!localAbsolutePath(directory) || !stat.isDirectory() || stat.ino === 0n) return failure('invalid_destination')
    directoryIdentity = stat
  } catch { return failure('invalid_destination') }
  const destination = join(directory, name)
  try {
    await lstat(destination)
    return failure('exists')
  } catch (error) {
    if (code(error) !== 'ENOENT') return failure('invalid_destination')
  }
  if (!canWrite()) return { status: 'cancelled' }

  async function sameDirectory(): Promise<boolean> {
    try {
      const current = await lstat(directory, { bigint: true })
      return current.isDirectory() && current.ino === directoryIdentity.ino && current.dev === directoryIdentity.dev &&
        relative(directory, await realpath(directory)) === ''
    } catch { return false }
  }

  let staging: string | undefined
  let data: string | undefined
  try {
    staging = await mkdtemp(join(directory, '.pi-pa-export-'))
    const payload = join(staging, 'payload')
    const handle = await open(payload, 'wx', 0o600)
    data = payload
    try {
      await handle.writeFile(bytes)
      await handle.sync()
    } finally { await handle.close() }
    if (!await sameDirectory()) return failure('invalid_destination')
    if (!canWrite()) return { status: 'cancelled' }
    try {
      // Link only a complete file and let the filesystem reject an existing destination.
      await link(data, destination)
    } catch (error) {
      if (code(error) === 'EEXIST') return failure('exists')
      if (['ENOSYS', 'EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM'].some(reason => code(error) === reason)) {
        return failure('unsupported_filesystem')
      }
      return failure('write_failed')
    }
    return { status: 'exported', name, sizeBytes: bytes.byteLength }
  } catch {
    return failure('write_failed')
  } finally {
    if (staging && await sameDirectory()) {
      if (data) await unlink(data).catch(() => undefined)
      await rmdir(staging).catch(() => undefined)
    }
  }
}
