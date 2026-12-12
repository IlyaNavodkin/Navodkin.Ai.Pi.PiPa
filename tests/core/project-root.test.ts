import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { isCoreRequest, isDesktopRequest } from '../../packages/contracts';
import { Core } from '../../packages/core/core';

const first = randomUUID();
test('only the private Core route resolves a registered project for the browser', () => {
  const route = { type: 'project.resolveRoot', projectId: first };
  assert.equal(isCoreRequest(route), true);
  assert.equal(isDesktopRequest(route), false);
});

test('Core resolves only a registered project and rejects a replaced checkout path', async () => {
  const temp = await realpath(tmpdir());
  const prefix = 'pi-pa-browser-project-';
  const root = await mkdtemp(join(temp, prefix));
  const core = new Core(join(root, 'profile'), async () => { throw new Error('Unexpected Pi session'); }, () => {});
  try {
    const cwd = join(root, 'project');
    const other = join(root, 'other');
    await mkdir(cwd);
    await mkdir(other);
    const project = await core.handle({ type: 'project.create', root: cwd });
    assert.ok('root' in project);
    assert.deepEqual({ ...await core.handle({ type: 'project.resolveRoot', projectId: project.id }) }, project);
    await assert.rejects(core.handle({ type: 'project.resolveRoot', projectId: randomUUID() }), /Проект не найден/);
    await rename(cwd, join(root, 'original'));
    await symlink(other, cwd, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(core.handle({ type: 'project.resolveRoot', projectId: project.id }), /Расположение папки проекта изменилось/);
  } finally {
    await core.close();
    const target = await realpath(root);
    if (dirname(target) === temp && basename(target).startsWith(prefix)) await rm(target, { recursive: true, force: true, maxRetries: 3 });
  }
});
