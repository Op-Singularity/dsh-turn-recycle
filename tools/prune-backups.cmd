@echo off
setlocal
set "NODE=%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe"
if not exist "%NODE%" (
  for /f "delims=" %%i in ('where node 2^>nul') do set "NODE=%%i"
)
if not exist "%NODE%" (
  echo Node not found. Run with the Node bundled with DSH or install Node.
  exit /b 2
)
"%NODE%" "%~dp0prune-backups.mjs" %*
echo.
pause
