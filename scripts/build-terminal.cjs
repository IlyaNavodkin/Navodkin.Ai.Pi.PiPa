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
  const destination = join(dist, 'packages', 'core', 'native', 'terminal-runner.exe');
  await mkdir(dirname(destination), { recursive: true });
  const root = await realpath(dist);
  const stage = await mkdtemp(join(root, 'terminal-build-'));
  try {
    const output = join(stage, 'terminal-runner.exe');
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        !['CL', '_CL_', 'LINK', '_LINK_'].includes(key.toUpperCase()))),
      PIPA_TERMINAL_VCVARS: vcvars,
      PIPA_TERMINAL_SOURCE: join(repo, 'packages', 'core', 'native', 'terminal-runner.cpp'),
      PIPA_TERMINAL_OUTPUT: output,
    };
    const flags = '/nologo /std:c++20 /W4 /WX /O2 /MT /EHsc /utf-8 /D_WIN32_WINNT=0x0A00';
    const command = '""%PIPA_TERMINAL_VCVARS%" ' + target.vcvars +
      ' >nul && cl.exe ' + flags + ' "%PIPA_TERMINAL_SOURCE%" /Fe:"%PIPA_TERMINAL_OUTPUT%" Advapi32.lib"';
    const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
    try {
      await exec(shell, ['/d', '/s', '/c', command], {
        cwd: stage, env, windowsHide: true, windowsVerbatimArguments: true, timeout: 60_000,
      });
    } catch (error) {
      throw new Error([error.message, error.stdout, error.stderr].filter(Boolean).join('\n'));
    }
    await rename(output, destination);
    console.log(`Built Windows ${process.arch} terminal runner at ${destination}.`);
  } finally {
    const owned = await realpath(stage);
    if (dirname(owned) === root && basename(owned).startsWith('terminal-build-')) {
      await rm(owned, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
