@echo off
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"
if not exist "package.json" goto :err_pkg

REM Optional auto-update. Default off. Set ACESYS_AUTO_UPDATE=true in .env
set "ACESYS_AUTO_UPDATE=false"
if not exist "%~dp0.env" goto :after_env
for /f "usebackq eol=# tokens=1,* delims==" %%A in ("%~dp0.env") do (
  if /I "%%~A"=="ACESYS_AUTO_UPDATE" set "ACESYS_AUTO_UPDATE=%%~B"
)

:after_env
if /I not "!ACESYS_AUTO_UPDATE!"=="true" goto :show_start
if not exist "%~dp0update.bat" goto :show_start
echo [acesys] ACESYS_AUTO_UPDATE=true - update leve antes de subir...
call "%~dp0update.bat" /auto

:show_start
echo Starting Acesys SQL playground http://127.0.0.1:3000/playground ...
echo [acesys] versao:
node "%~dp0tools\print-version.mjs" 2>nul
if not errorlevel 1 goto :run_serve
set "VERLINE="
for /f "delims=" %%V in ('git --no-pager log -1 --pretty^=format:"%%h %%ad %%s" --date^=short 2^>nul') do set "VERLINE=%%V"
if not defined VERLINE for /f "delims=" %%V in ('git --no-pager log -1 --oneline 2^>nul') do set "VERLINE=%%V"
if defined VERLINE echo [acesys] !VERLINE!

:run_serve
call npx --yes "@grok/agent-sdk@0.3.0" serve --dir . --mode single --dev
endlocal
exit /b 0

:err_pkg
echo Put this start.bat inside C:\acesys-base and run again.
endlocal
exit /b 1
