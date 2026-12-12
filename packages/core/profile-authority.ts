import { randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readSync, unlinkSync, writeFileSync } from 'node:fs';

const KEY_BYTES = 32;

function isFsError(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

function readKey(path: string): Buffer | undefined {
  try {
    if (!lstatSync(path).isFile()) throw new Error('Invalid profile authority key file');
  } catch (error) {
    if (isFsError(error, 'ENOENT')) return;
    throw error;
  }
  const file = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.size !== KEY_BYTES) throw new Error('Invalid profile authority key');
    const bytes = Buffer.alloc(KEY_BYTES);
    if (readSync(file, bytes) !== KEY_BYTES) throw new Error('Incomplete profile authority key');
    return bytes;
  } finally { closeSync(file); }
}

function createKey(path: string): Buffer {
  const temporary = path + '.' + randomUUID();
  const file = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(file, randomBytes(KEY_BYTES));
      fsyncSync(file);
    } finally { closeSync(file); }
    try { linkSync(temporary, path); }
    catch (error) { if (!isFsError(error, 'EEXIST')) throw error; }
  } finally {
    try { unlinkSync(temporary); } catch { /* The temporary path is never used as authority. */ }
  }
  const key = readKey(path);
  if (!key) throw new Error('Missing profile authority key after publication');
  return key;
}

export function createProfileAuthority(path?: string): (create: boolean) => Buffer | undefined {
  let key: Buffer | undefined;
  return create => {
    if (!key && path) key = readKey(path);
    if (!key && create) key = path ? createKey(path) : randomBytes(KEY_BYTES);
    return key;
  };
}
