@echo off
setlocal EnableExtensions DisableDelayedExpansion

set "PIPA_STEP=Opening the project folder"
pushd "%~dp0"
if not "%errorlevel%"=="0" goto :folderFailed

set "PIPA_STEP=Checking Node.js and npm"
where node.exe >nul 2>&1
if errorlevel 1 goto :missingNode
where npm.cmd >nul 2>&1
if errorlevel 1 goto :missingNode
node -e "const [major, minor] = process.versions.node.split('.').map(Number); process.exit(major > 22 || (major === 22 && minor >= 19) ? 0 : 1)"
if errorlevel 1 goto :missingNode

if not exist "node_modules\electron\dist\electron.exe" goto :install
if not exist "node_modules\@earendil-works\pi-coding-agent\dist\index.js" goto :missingPi
if not exist "node_modules\@earendil-works\pi-mcp\dist\index.js" goto :missingPi
fc /b "package-lock.json" "node_modules\.pi-pa-package-lock.json" >nul 2>&1
if not errorlevel 1 goto :build
goto :install

:missingPi
echo [Pi Pa] Pi SDK or Pi MCP is missing. Restoring local packages with npm ci...

:install
set "PIPA_STEP=Installing dependencies"
echo [Pi Pa] %PIPA_STEP%...
call npm.cmd ci --include=dev
if not "%errorlevel%"=="0" goto :failed
copy /y "package-lock.json" "node_modules\.pi-pa-package-lock.json" >nul
if not "%errorlevel%"=="0" goto :failed

:build
set "PIPA_STEP=Building the desktop app"
echo [Pi Pa] %PIPA_STEP%...
call npm.cmd run build
if not "%errorlevel%"=="0" goto :failed

set "PIPA_STEP=Running the desktop app"
echo [Pi Pa] %PIPA_STEP%...
call npm.cmd start
if not "%errorlevel%"=="0" goto :failed
popd
exit /b 0

:missingNode
echo [Pi Pa] Install Node.js 22.19 or newer with npm, then open a new console. 1>&2
set "PIPA_EXIT_CODE=1"
goto :leaveProject

:failed
set "PIPA_EXIT_CODE=%errorlevel%"

:leaveProject
popd
goto :reportFailure

:folderFailed
set "PIPA_EXIT_CODE=%errorlevel%"

:reportFailure
echo [Pi Pa] %PIPA_STEP% failed ^(exit code %PIPA_EXIT_CODE%^). 1>&2
pause
exit /b %PIPA_EXIT_CODE%
