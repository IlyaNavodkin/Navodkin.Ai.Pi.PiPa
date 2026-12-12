@echo off
setlocal EnableExtensions DisableDelayedExpansion
call "%~dp0launch.cmd" --bundle
if errorlevel 1 exit /b 1
pause
