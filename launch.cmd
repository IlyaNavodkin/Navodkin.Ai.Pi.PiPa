@echo off
setlocal EnableExtensions DisableDelayedExpansion

set "PIPA_STEP=Opening the project folder"
pushd "%~dp0"
if not "%errorlevel%"=="0" goto :folderFailed

if /i "%~1"=="--bundle" goto :dependencies
if /i "%~1"=="--source" goto :dependencies
rem A new directory appears before testing finishes. Only use completed builds.
for /f "delims=" %%D in ('dir /b /ad /o-n "artifacts\windows\????????-??????" 2^>nul') do (
  if exist "artifacts\windows\%%D\ready" if exist "artifacts\windows\%%D\app\pi-pa.exe" (
    set "PIPA_OUTPUT=artifacts\windows\%%D"
    goto :portable
  )
)

:dependencies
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
if /i "%~1"=="--bundle" goto :bundle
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

:bundle
set "PIPA_STEP=Preparing the Windows build directory"
set "PIPA_OUTPUT="
for /f %%D in ('powershell.exe -NoProfile -Command "Get-Date -Format yyyyMMdd-HHmmss"') do set "PIPA_OUTPUT=artifacts\windows\%%D"
if not defined PIPA_OUTPUT goto :noOutput
mkdir "%PIPA_OUTPUT%"
if errorlevel 1 goto :failed
set "PIPA_STEP=Building and testing the Windows ZIP"
echo [Pi Pa] %PIPA_STEP%...
call npm.cmd run bundle -- "%PIPA_OUTPUT%\Pi-Pa.zip"
if errorlevel 1 goto :failed
set "PIPA_STEP=Unpacking the tested app"
mkdir "%PIPA_OUTPUT%\app"
if errorlevel 1 goto :failed
"%SystemRoot%\System32\tar.exe" -xf "%PIPA_OUTPUT%\Pi-Pa.zip" -C "%PIPA_OUTPUT%\app" --strip-components 1
if errorlevel 1 goto :failed
if not exist "%PIPA_OUTPUT%\app\pi-pa.exe" goto :noOutput
echo OK>"%PIPA_OUTPUT%\ready"
if errorlevel 1 goto :failed
echo [Pi Pa] Ready: "%CD%\%PIPA_OUTPUT%\app\pi-pa.exe"
echo [Pi Pa] Open launch.cmd to start this build.
popd
exit /b 0

:portable
set "PIPA_STEP=Starting the latest Windows build"
echo [Pi Pa] Starting "%CD%\%PIPA_OUTPUT%\app\pi-pa.exe"
start "" /D "%CD%\%PIPA_OUTPUT%\app" "%CD%\%PIPA_OUTPUT%\app\pi-pa.exe"
if errorlevel 1 goto :failed
popd
exit /b 0

:noOutput
set "PIPA_EXIT_CODE=1"
goto :leaveProject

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
