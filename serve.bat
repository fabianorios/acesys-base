@echo off
REM Alias Windows Explorer-friendly for serve.cmd (mesmo fluxo + auto-update opcional).
cd /d "%~dp0"
call "%~dp0serve.cmd" %*
