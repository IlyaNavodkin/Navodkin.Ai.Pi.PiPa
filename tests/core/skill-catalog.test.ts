import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { SkillCatalog } from '../../packages/core/skill-catalog';

const markdown = (name: string, body: string, manualOnly = false) =>
  `---\nname: ${name}\ndescription: Check local project materials.\n${manualOnly ? 'disable-model-invocation: true\n' : ''}---\n${body}`;

async function fixture(t: TestContext) {
  const tmp = await realpath(tmpdir());
  const root = await mkdtemp(join(tmp, 'pi-pa-skills-'));
  t.after(async () => {
    const target = await realpath(root);
    assert.equal(dirname(target), tmp);
    assert.ok(basename(target).startsWith('pi-pa-skills-'));
    await rm(target, { recursive: true, force: true, maxRetries: 3 });
  });
  const options = { homeDirectory: join(root, 'home'), agentDirectory: join(root, 'pi') };
  const profile = join(root, 'profile');
  const project = { id: randomUUID(), root: join(root, 'project'), title: 'Project' };
  await Promise.all([mkdir(profile), mkdir(project.root)]);
  return { root, project, create: () => new SkillCatalog(profile, options) };
}

async function file(path: string, text: string | Buffer) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

test('pinned skills keep original bytes, support Pi metadata and constrain project scope', async t => {
  const { root, project, create } = await fixture(t);
  const personal = join(root, 'pi', 'skills', 'review', 'SKILL.md');
  const local = join(project.root, '.pi', 'skills', 'review', 'SKILL.md');
  await file(personal, markdown('review', 'Personal review.'));
  await file(local, markdown('review', 'First draft.', true));
  const appendix = join(dirname(local), 'notes', 'steps.txt');
  await file(appendix, 'Original checklist');
  await file(join(root, 'home', '.agents', 'skills', 'audit', 'SKILL.md'), '---\ndescription: An audit checklist.\n---\nAudit.');
  await file(join(project.root, '.agents', 'skills', 'secondary', 'SKILL.md'), markdown('secondary', 'Secondary instructions.'));
  const catalog = create();
  const listed = await catalog.list(project);
  assert.deepEqual(listed.candidates.map(item => [item.source, item.name]).sort(), [
    ['pi-user', 'review'], ['project-agents', 'secondary'], ['project-pi', 'review'], ['user-agents', 'audit'],
  ]);
  assert.deepEqual(listed.diagnostics, []);
  const personalCandidate = listed.candidates.find(item => item.source === 'pi-user')!;
  const projectCandidate = listed.candidates.find(item => item.source === 'project-pi')!;
  assert.match(projectCandidate.id, /^[a-f0-9]{64}$/);
  assert.equal(projectCandidate.manualOnly, true);
  await assert.rejects(catalog.preview(projectCandidate.id));
  await assert.rejects(catalog.preview(projectCandidate.id, { ...project, id: randomUUID() }));
  assert.deepEqual(await catalog.preview(projectCandidate.id, project), {
    candidate: projectCandidate, text: markdown('review', 'First draft.', true), files: ['SKILL.md', 'notes/steps.txt'],
  });
  await assert.rejects(catalog.publish([personalCandidate.id, projectCandidate.id]));
  const [pinned] = await catalog.publish([projectCandidate.id]);
  assert.match(pinned, /^[a-f0-9]{64}$/);
  assert.notEqual(pinned, projectCandidate.id);
  assert.deepEqual(await catalog.publish([projectCandidate.id]), [pinned]);
  const [runtime] = await catalog.resolve([pinned], project.id);
  assert.equal(runtime.name, 'review');
  assert.equal(await readFile(runtime.filePath, 'utf8'), markdown('review', 'First draft.', true));
  assert.equal(await readFile(join(dirname(runtime.filePath), 'notes', 'steps.txt'), 'utf8'), 'Original checklist');
  await assert.rejects(catalog.resolve([pinned], randomUUID()));

  await file(appendix, 'New checklist');
  await assert.rejects(catalog.publish([projectCandidate.id]));
  await assert.rejects(catalog.preview(projectCandidate.id, project));
  const changed = (await catalog.list(project)).candidates.find(item => item.source === 'project-pi')!;
  assert.notEqual(changed.id, projectCandidate.id);
  assert.notEqual((await catalog.publish([changed.id]))[0], pinned);
  assert.equal(await readFile(join(dirname(runtime.filePath), 'notes', 'steps.txt'), 'utf8'), 'Original checklist');
  assert.deepEqual(await create().resolve([pinned], project.id), [runtime]);
  assert.equal((await create().disable(pinned)).status, 'disabled');
  await assert.rejects(create().resolve([pinned], project.id));
  assert.equal((await create().snapshots([pinned]))[0]?.status, 'disabled');
});

test('rejects invalid metadata, project junctions, package hard links and oversized packages', async t => {
  const { root, project, create } = await fixture(t);
  const skills = join(project.root, '.pi', 'skills');
  await file(join(skills, 'invalid', 'SKILL.md'), markdown('Bad_Name', 'Invalid.'));
  await file(join(skills, 'empty', 'SKILL.md'), 'No manifest.');
  const outside = join(root, 'outside', 'SKILL.md');
  await file(outside, markdown('outside', 'May not be read.'));
  await symlink(dirname(outside), join(skills, 'junction'), 'junction');
  await file(join(skills, 'hard-link', 'SKILL.md'), markdown('hard-link', 'Must refuse support file.'));
  await link(outside, join(skills, 'hard-link', 'secret.txt'));
  await file(join(skills, 'too-big', 'SKILL.md'), markdown('too-big', 'Exceeds package limit.'));
  await file(join(skills, 'too-big', 'huge.bin'), Buffer.alloc(20 * 1024 * 1024));
  const listed = await create().list(project);
  assert.deepEqual(listed.candidates, []);
  for (const prefix of ['invalid/', 'empty/', 'junction', 'hard-link', 'too-big']) {
    assert.ok(listed.diagnostics.some(item => item.path.startsWith(prefix)), prefix);
  }
  assert.ok(listed.diagnostics.every(item => !item.path.includes(root)));
});

test('missing or altered disk contents cannot load into Pi', async t => {
  const { root, project, create } = await fixture(t);
  await file(join(root, 'pi', 'skills', 'review', 'SKILL.md'), markdown('review', 'Review the task.'));
  const catalog = create();
  const [candidate] = (await catalog.list()).candidates;
  const [id] = await catalog.publish([candidate.id]);
  const [resolved] = await catalog.resolve([id], project.id);
  await file(join(dirname(resolved.filePath), 'additional.txt'), 'Unauthorised file.');
  assert.equal((await catalog.snapshots([id]))[0]?.status, 'unavailable');
  await assert.rejects(catalog.resolve([id], project.id));
  await assert.rejects(catalog.publish([candidate.id]));
  await assert.rejects(catalog.resolve(['a'.repeat(64)], project.id));
  await assert.rejects(catalog.resolve(['../elsewhere'], project.id));
});
