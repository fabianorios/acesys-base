@echo off
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"
if not exist "package.json" (
  echo Put this start.bat inside C:\acesys-base and run again.
  exit /b 1
)

REM Optional auto-update (ACESYS_AUTO_UPDATE=true in .env). Default off.
set "ACESYS_AUTO_UPDATE=false"
if exist "%~dp0.env" (
  for /f "usebackq eol=# tokens=1,* delims==" %%A in ("%~dp0.env") do (
    if /I "%%~A"=="ACESYS_AUTO_UPDATE" set "ACESYS_AUTO_UPDATE=%%~B"
  )
)
if /I "!ACESYS_AUTO_UPDATE!"=="true" (
  if exist "%~dp0update.bat" (
    echo [acesys] ACESYS_AUTO_UPDATE=true - update leve antes de subir...
    call "%~dp0update.bat" /auto
  )
)

echo Starting Acesys SQL playground (http://127.0.0.1:3000/playground) ...
echo [acesys] versao:
node "%~dp0tools\print-version.mjs" 2>nul
if errorlevel 1 (
  for /f "delims=" %%V in ('git log -1 --format^="%%h %%ad %%s" --date^=short 2^>nul') do echo [acesys] %%V
)
call npx --yes "@grok/agent-sdk@0.3.0" serve --dir . --mode single --dev
endlocal
