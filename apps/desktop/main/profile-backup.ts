import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { dialog, type BrowserWindow } from 'electron'
import { createProfileBackup, INCOMPLETE_PROFILE_RESTORE, ProfileBackupError, restoreProfileBackup, type ProfileBackupEntry } from '../../../packages/core/profile-backup'
import type { ProfileBackupActionResult } from '../preload/profile-backup'
import type { CoreClient } from './core-client'

export const restoredProfileFlag = '--pipa-restored-profile'
export const incompleteRestoreMarker = INCOMPLETE_PROFILE_RESTORE
const stagePrefix = 'pi-pa-backup-stage-'

const profileText = {
  ru: { backup: 'Папка для резервной копии', save: 'Сохранить копию', bundle: 'Открыть папку резервной копии pi-pa',
    open: 'Открыть копию', destination: 'Папка для нового профиля', restore: 'Восстановить сюда',
    snapshot: 'Core не создал согласованный снимок профиля.', failed: 'Не удалось обработать профиль pi-pa.',
    errors: { exists: 'Папка назначения уже существует.', invalid_bundle: 'Резервная копия повреждена или имеет неподдерживаемый формат.',
      invalid_path: 'Выбранная папка недоступна для резервного копирования.', limit: 'Резервная копия превышает поддерживаемый размер.',
      changed: 'Файлы резервной копии изменились во время операции.', cancelled: 'Операция резервного копирования отменена.' },
    write: 'Файловая система не сохранила резервную копию полностью.' },
  en: { backup: 'Choose a backup folder', save: 'Save backup', bundle: 'Open a pi-pa backup folder',
    open: 'Open backup', destination: 'Choose a folder for the new profile', restore: 'Restore here',
    snapshot: 'Core could not create a consistent profile snapshot.', failed: 'Could not process the pi-pa profile.',
    errors: { exists: 'The destination folder already exists.', invalid_bundle: 'The backup is damaged or uses an unsupported format.',
      invalid_path: 'The selected folder is unavailable for backup.', limit: 'The backup exceeds the supported size.',
      changed: 'Backup files changed during the operation.', cancelled: 'The backup operation was cancelled.' },
    write: 'The filesystem did not save the complete backup.' },
}

function uniqueFolder(parent: string, prefix: string): string {
  const now = new Date()
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(part => String(part).padStart(2, '0')).join('-')
  return join(parent, `${prefix}-${date}-${randomUUID().slice(0, 8)}`)
}

async function selectDirectory(window: BrowserWindow, title: string, buttonLabel: string): Promise<string | undefined> {
  const result = await dialog.showOpenDialog(window, { title, buttonLabel, properties: ['openDirectory', 'createDirectory'] })
  return result.canceled ? undefined : result.filePaths[0]
}

async function cleanStage(base: string, staging: string): Promise<boolean> {
  try {
    const actual = await realpath(staging)
    if (dirname(actual) !== base || !basename(actual).startsWith(stagePrefix)) return false
    await rm(actual, { recursive: true, force: true, maxRetries: 3 })
    return true
  } catch { return false }
}

function describeError(error: unknown, text: typeof profileText.ru): string {
  if (!(error instanceof ProfileBackupError)) return text.failed
  if (error.code === 'filesystem') return text.write
  return text.errors[error.code]
}

async function validateDatabase(path: string, currentVersion: number, artifactEntries: ProfileBackupEntry[], signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  const check = new Worker(join(__dirname, 'validate-restored-profile.js'), { workerData: { path, currentVersion, artifactEntries } })
  const result = Promise.withResolvers<boolean>()
  const abort = () => result.resolve(false)
  const timeout = setTimeout(abort, 45_000)
  signal.addEventListener('abort', abort, { once: true })
  check.once('message', value => result.resolve(value === true))
  check.once('error', abort)
  check.once('exit', abort)
  try {
    if (!await result.promise) throw new ProfileBackupError('invalid_bundle')
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort', abort)
    await check.terminate()
  }
}

export async function backupProfile(window: BrowserWindow, core: CoreClient, signal: AbortSignal, locale: 'ru' | 'en' = 'ru'): Promise<ProfileBackupActionResult> {
  const text = profileText[locale]
  const parent = await selectDirectory(window, text.backup, text.save)
  if (!parent || signal.aborted) return { status: 'cancelled' }
  const base = await realpath(tmpdir())
  const stage = await mkdtemp(join(base, stagePrefix))
  let result: ProfileBackupActionResult
  try {
    let schemaVersion: number
    try { ({ schemaVersion } = await core.request({ type: 'profile.backup.snapshot', directory: stage })) }
    catch (error) {
      return { status: 'error', message: locale === 'ru' && error instanceof Error ? error.message : text.snapshot }
    }
    const path = uniqueFolder(parent, 'pi-pa-backup')
    const manifest = await createProfileBackup(stage, path, {
      signal,
      validateSnapshot: (filename, artifactEntries) => validateDatabase(filename, schemaVersion, artifactEntries, signal),
    })
    result = { status: 'created', path, files: manifest.files.length }
  } catch (error) {
    result = signal.aborted ? { status: 'cancelled' } : { status: 'error', message: describeError(error, text) }
  } finally {
    await cleanStage(base, stage)
  }
  return result
}

export async function restoreProfile(window: BrowserWindow, currentVersion: number, signal: AbortSignal, locale: 'ru' | 'en' = 'ru'): Promise<ProfileBackupActionResult> {
  const text = profileText[locale]
  const bundle = await selectDirectory(window, text.bundle, text.open)
  if (!bundle || signal.aborted) return { status: 'cancelled' }
  const parent = await selectDirectory(window, text.destination, text.restore)
  if (!parent || signal.aborted) return { status: 'cancelled' }
  try {
    const path = uniqueFolder(parent, 'pi-pa-restored')
    const manifest = await restoreProfileBackup(bundle, path, {
      signal,
      validateSnapshot: (filename, artifactEntries) => validateDatabase(filename, currentVersion, artifactEntries, signal),
    })
    return { status: 'restored', path, files: manifest.files.length }
  } catch (error) {
    return signal.aborted ? { status: 'cancelled' } : { status: 'error', message: describeError(error, text) }
  }
}
