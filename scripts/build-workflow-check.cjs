const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { mkdir, mkdtemp, realpath, rename, rm } = require('node:fs/promises');
const { basename, dirname, join, resolve } = require('node:path');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const repo = resolve(__dirname, '..');
const components = {
  x64: { vcvars: 'amd64', component: 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64' },
  arm64: { vcvars: 'arm64', component: 'Microsoft.VisualStudio.Component.VC.Tools.ARM64' },
};

async function findVcvars(component) {
  const installers = process.env['ProgramFiles(x86)'];
  assert.ok(installers, 'Visual Studio Build Tools with Windows SDK are required.');
  const vswhere = join(installers, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  const { stdout } = await exec(vswhere, [
    '-latest', '-products', '*', '-requires', component, '-property', 'installationPath',
  ], { windowsHide: true, timeout: 15_000 });
  assert.ok(stdout.trim(), 'Install the Visual Studio C++ desktop workload and Windows SDK for this architecture.');
  return realpath(join(stdout.trim(), 'VC', 'Auxiliary', 'Build', 'vcvarsall.bat'));
}

async function main() {
  assert.equal(process.platform, 'win32', 'This native asset is built on Windows.');
  const target = components[process.arch];
  assert.ok(target, 'Use Windows x64 or arm64.');
  const vcvars = await findVcvars(target.component);
  const dist = join(repo, 'dist');
  const destination = join(dist, 'packages', 'core', 'native', 'workflow-check-runner.exe');
  const fixture = join(dist, 'tests', 'core', 'fixtures', 'workflow-check-fixture.exe');
  await Promise.all([mkdir(dirname(destination), { recursive: true }), mkdir(dirname(fixture), { recursive: true })]);
  const root = await realpath(dist);
  const stage = await mkdtemp(join(root, 'workflow-check-build-'));
  try {
    const output = join(stage, 'workflow-check-runner.exe');
    const fixtureOutput = join(stage, 'workflow-check-fixture.exe');
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !['CL', '_CL_'].includes(key.toUpperCase()))),
      PIPA_CHECK_VCVARS: vcvars,
      PIPA_CHECK_SOURCE: join(repo, 'packages', 'core', 'native', 'workflow-check-runner.cpp'),
      PIPA_CHECK_OUTPUT: output,
      PIPA_CHECK_FIXTURE_SOURCE: join(repo, 'spikes', 'workflow-check', 'fixture.cpp'),
      PIPA_CHECK_FIXTURE_OUTPUT: fixtureOutput,
    };
    const flags = '/nologo /std:c++20 /W4 /WX /O2 /MT /EHsc /utf-8 /D_WIN32_WINNT=0x0A00';
    const command = '""%PIPA_CHECK_VCVARS%" ' + target.vcvars +
      ' >nul && cl.exe ' + flags + ' "%PIPA_CHECK_SOURCE%" /Fe:"%PIPA_CHECK_OUTPUT%" /link bcrypt.lib' +
      ' && cl.exe ' + flags + ' "%PIPA_CHECK_FIXTURE_SOURCE%" /Fe:"%PIPA_CHECK_FIXTURE_OUTPUT%""';
    const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
    try {
      await exec(shell, ['/d', '/s', '/c', command], {
        cwd: stage, env, windowsHide: true, windowsVerbatimArguments: true, timeout: 60_000,
      });
    } catch (error) {
      throw new Error([error.message, error.stdout, error.stderr].filter(Boolean).join('\n'));
    }
    await rename(fixtureOutput, fixture);
    await rename(output, destination);
    console.log(`Built Windows ${process.arch} workflow check runner at ${destination}.`);
  } finally {
    const owned = await realpath(stage);
    if (dirname(owned) === root && basename(owned).startsWith('workflow-check-build-')) {
      await rm(owned, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
