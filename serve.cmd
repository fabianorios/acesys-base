@echo off
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"

REM Optional auto-update. Default off. Set ACESYS_AUTO_UPDATE=true in .env
set "ACESYS_AUTO_UPDATE=false"
if not exist "%~dp0.env" goto :after_env
for /f "usebackq eol=# tokens=1,* delims==" %%A in ("%~dp0.env") do (
  if /I "%%~A"=="ACESYS_AUTO_UPDATE" set "ACESYS_AUTO_UPDATE=%%~B"
)

:after_env
if /I not "!ACESYS_AUTO_UPDATE!"=="true" goto :show_version
if not exist "%~dp0update.bat" goto :auto_missing
echo [acesys] ACESYS_AUTO_UPDATE=true - update leve antes de subir...
call "%~dp0update.bat" /auto
goto :show_version

:auto_missing
echo [acesys] ACESYS_AUTO_UPDATE=true mas update.bat ausente - pulando.

:show_version
echo [acesys] versao:
node "%~dp0tools\print-version.mjs" 2>nul
if not errorlevel 1 goto :run_serve
set "VERLINE="
for /f "delims=" %%V in ('git --no-pager log -1 --pretty^=format:"%%h %%ad %%s" --date^=short 2^>nul') do set "VERLINE=%%V"
if not defined VERLINE for /f "delims=" %%V in ('git --no-pager log -1 --oneline 2^>nul') do set "VERLINE=%%V"
if defined VERLINE echo [acesys] !VERLINE!

:run_serve
npx --yes "@grok/agent-sdk@0.3.0" serve --dir . --mode single --dev
endlocal
