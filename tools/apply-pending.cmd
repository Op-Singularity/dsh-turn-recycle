@echo off
setlocal
rem Usage: apply-pending.cmd <workspace> [--exclude=<session-fragment>] ...
if "%~1"=="" (
  echo usage: apply-pending.cmd ^<workspace^> [--exclude^=<session-fragment^>]
  echo example: apply-pending.cmd "%%USERPROFILE%%\Documents\deepseek-harness\default-workspace"
  exit /b 2
)
set "WS=%~1"
set "NODE=%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
if not exist "%NODE%" (
  for /f "delims=" %%i in ('where node 2^>nul') do set "NODE=%%i"
)
if not exist "%NODE%" (
  echo Node not found. Run with the Node bundled with DSH or install Node.
  exit /b 2
)
echo This rewrites session archives. Make sure DSH is fully closed.
pause
"%NODE%" "%~dp0apply-pending.mjs" "%WS%" %2 %3 %4 %5
echo.
pause
