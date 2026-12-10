@echo off
setlocal EnableExtensions EnableDelayedExpansion
REM Acesys Base - atualiza o playground local sem exigir conhecimento de git.
REM Uso:
REM   update.bat           atualizacao completa (fetch, pull/merge, npm, servico)
REM   update.bat /auto     modo leve (fetch+pull/merge seguro; nao trava se offline)
REM
REM Nunca altera .env, logs\ ou .agent-serve\ (nao rastreados; stash so em arquivos rastreados).

cd /d "%~dp0"
set "ACESYS_HOME=%CD%"
set "SVC=AcesysBase"
set "NSSM=%ACESYS_HOME%\tools\nssm.exe"
set "MODE=full"
set "STASHED=0"
set "UPDATED=0"
set "FETCH_OK=0"
set "EXITCODE=0"

if /I "%~1"=="/auto" set "MODE=auto"
if /I "%~1"=="auto" set "MODE=auto"
if /I "%~1"=="--auto" set "MODE=auto"

if not exist "%ACESYS_HOME%\logs" mkdir "%ACESYS_HOME%\logs"
set "LOG=%ACESYS_HOME%\logs\update.log"

call :log "========== update.bat mode=!MODE! =========="
call :log "cwd=%ACESYS_HOME%"
echo.
echo === Acesys update (!MODE!) ===
echo Log: %LOG%
echo.

REM --- preflight ---
where git >nul 2>&1
if errorlevel 1 (
  call :fail "git nao encontrado. Instale Git for Windows e reabra o terminal."
  goto :done
)
where node >nul 2>&1
if errorlevel 1 (
  call :fail "node nao encontrado. Instale Node.js 22+ e reabra o terminal."
  goto :done
)
where npm >nul 2>&1
if errorlevel 1 (
  call :fail "npm nao encontrado. Reinstale Node.js (inclui npm)."
  goto :done
)
if not exist "%ACESYS_HOME%\.git" (
  call :fail "Esta pasta nao e um clone git (.git ausente). Clone o repositorio em C:\acesys-base."
  goto :done
)

for /f "delims=" %%B in ('git rev-parse --abbrev-ref HEAD 2^>nul') do set "BRANCH=%%B"
if not defined BRANCH set "BRANCH=HEAD"
call :log "branch=!BRANCH!"
echo Branch atual: !BRANCH!

REM --- fetch ---
if /I "!MODE!"=="auto" (
  echo Buscando origin (timeout ~20s; se offline, segue sem atualizar)...
  git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=20 fetch origin 1>>"%LOG%" 2>&1
  if errorlevel 1 (
    call :log "WARN fetch falhou ou timeout (offline?). Continuando sem atualizar."
    echo AVISO: nao foi possivel buscar origin (offline ou lento). Seguindo sem atualizar.
    set "FETCH_OK=0"
    goto :version
  )
) else (
  echo Buscando origin...
  git fetch origin 1>>"%LOG%" 2>&1
  if errorlevel 1 (
    call :fail "git fetch origin falhou. Verifique rede e remote. Detalhes em %LOG%"
    goto :done
  )
)
set "FETCH_OK=1"
call :log "fetch ok"

REM --- stash local tracked changes only (never -u/-a; leaves .env logs .agent-serve alone) ---
git diff --quiet 1>>"%LOG%" 2>&1
set "DIRTY_WT=!ERRORLEVEL!"
git diff --cached --quiet 1>>"%LOG%" 2>&1
set "DIRTY_IDX=!ERRORLEVEL!"
if not "!DIRTY_WT!"=="0" goto :do_stash
if not "!DIRTY_IDX!"=="0" goto :do_stash
goto :after_stash

:do_stash
echo Alteracoes locais em arquivos rastreados detectadas - guardando com git stash...
call :log "stashing tracked local changes"
git stash push -m "acesys-update auto %DATE% %TIME%" 1>>"%LOG%" 2>&1
if errorlevel 1 (
  call :fail "git stash falhou. Resolva o working tree e tente de novo. Nada foi perdido."
  goto :done
)
set "STASHED=1"
echo Stash criado. Depois: git stash list  /  git stash pop
call :log "stash ok"

:after_stash
REM --- pull or merge ---
if /I "!BRANCH!"=="main" goto :update_main
goto :update_other

:update_main
echo Atualizando main com fast-forward...
git pull --ff-only origin main 1>>"%LOG%" 2>&1
if errorlevel 1 (
  call :fail "git pull --ff-only falhou. Historico local diverge de origin/main. Nao forcamos rewrite. Veja %LOG%"
  goto :done
)
set "UPDATED=1"
call :log "pull --ff-only ok"
goto :after_git_update

:update_other
echo Branch "!BRANCH!" != main - mesclando origin/main...
git merge origin/main 1>>"%LOG%" 2>&1
if errorlevel 1 goto :merge_conflict
set "UPDATED=1"
call :log "merge origin/main ok"
goto :after_git_update

:merge_conflict
call :log "merge conflict - aborting"
git merge --abort 1>>"%LOG%" 2>&1
echo.
echo ========================================
echo CONFLICTO ao mesclar origin/main em !BRANCH!.
echo O merge foi ABORTADO. Nada foi perdido.
if "!STASHED!"=="1" echo Seu stash continua em: git stash list
echo.
echo Opcoes:
echo   [1] Ficar em !BRANCH! e resolver o conflito depois.
echo   [2] Ir para main limpa:  git switch main ^&^& update.bat
echo   [3] Ver o que mudou:     git log --oneline HEAD..origin/main
echo ========================================
set "EXITCODE=1"
goto :version

:after_git_update

REM --- npm (full mode only) ---
if /I "!MODE!"=="auto" (
  call :log "auto mode: skipping npm"
  goto :service
)

echo Instalando dependencias npm...
if exist "%ACESYS_HOME%\package-lock.json" (
  call npm ci 1>>"%LOG%" 2>&1
  if errorlevel 1 (
    call :log "npm ci falhou - tentando npm install"
    echo npm ci falhou; tentando npm install...
    call npm install 1>>"%LOG%" 2>&1
    if errorlevel 1 (
      call :fail "npm ci e npm install falharam. Veja %LOG%"
      goto :done
    )
  )
) else (
  call npm install 1>>"%LOG%" 2>&1
  if errorlevel 1 (
    call :fail "npm install falhou. Veja %LOG%"
    goto :done
  )
)
call :log "npm ok"

:service
if /I "!MODE!"=="auto" goto :version

REM Reinicia servico Windows AcesysBase se existir (NSSM / sc).
call :service_exists
if "!SERVICE_PRESENT!"=="1" (
  echo Servico %SVC% encontrado - reiniciando...
  call :log "restarting service %SVC%"
  if exist "%NSSM%" (
    "%NSSM%" stop "%SVC%" 1>>"%LOG%" 2>&1
    timeout /t 2 /nobreak >nul
    "%NSSM%" start "%SVC%" 1>>"%LOG%" 2>&1
    if errorlevel 1 (
      echo AVISO: nssm start falhou. Tente como Administrador: nssm restart %SVC%
      call :log "WARN nssm start failed"
    ) else (
      echo Servico %SVC% reiniciado.
      call :log "service restarted via nssm"
    )
  ) else (
    sc stop "%SVC%" 1>>"%LOG%" 2>&1
    timeout /t 2 /nobreak >nul
    sc start "%SVC%" 1>>"%LOG%" 2>&1
    if errorlevel 1 (
      echo AVISO: sc start falhou ^(talvez precise de Admin^). Reinicie o servico manualmente.
      call :log "WARN sc start failed"
    ) else (
      echo Servico %SVC% reiniciado.
      call :log "service restarted via sc"
    )
  )
) else (
  echo Nenhum servico Windows "%SVC%" instalado.
  echo Reinicie o playground: feche a janela do serve e rode serve.bat / serve.cmd / start.bat.
  call :log "no service; advise manual restart"
)

:version
echo.
echo --- Versao em execucao ---
for /f "delims=" %%V in ('git log -1 --format^="%%h %%ad %%s" --date^=short 2^>nul') do set "VERLINE=%%V"
if defined VERLINE (
  echo !VERLINE!
  call :log "HEAD=!VERLINE!"
) else (
  echo ^(nao foi possivel ler git log^)
)

set "HEADSHA="
set "MAINSHA="
for /f "delims=" %%H in ('git rev-parse HEAD 2^>nul') do set "HEADSHA=%%H"
if "!FETCH_OK!"=="1" (
  for /f "delims=" %%M in ('git rev-parse origin/main 2^>nul') do set "MAINSHA=%%M"
)
if defined MAINSHA (
  if /I "!HEADSHA!"=="!MAINSHA!" (
    echo Status: HEAD == origin/main
    call :log "in sync with origin/main"
  ) else (
    echo Status: HEAD != origin/main
    echo   HEAD:        !HEADSHA!
    echo   origin/main: !MAINSHA!
    call :log "diverged HEAD=!HEADSHA! origin/main=!MAINSHA!"
  )
) else (
  echo Status: origin/main nao disponivel localmente ^(fetch nao rodou^).
)

if "!STASHED!"=="1" (
  echo.
  echo Lembrete: ha um stash com suas alteracoes locais.
  echo   git stash list
  echo   git stash pop
)

if "!EXITCODE!"=="0" (
  if /I "!MODE!"=="full" echo.
  if /I "!MODE!"=="full" echo OK. Atualizacao concluida.
  call :log "done ok"
) else (
  call :log "done with errors EXITCODE=!EXITCODE!"
)

:done
endlocal & exit /b %EXITCODE%

:fail
echo.
echo ERRO: %~1
call :log "ERROR %~1"
set "EXITCODE=1"
goto :eof

:log
>>"%LOG%" echo [%DATE% %TIME%] %~1
goto :eof

:service_exists
set "SERVICE_PRESENT=0"
sc query "%SVC%" >nul 2>&1
if not errorlevel 1 set "SERVICE_PRESENT=1"
if exist "%NSSM%" (
  "%NSSM%" status "%SVC%" >nul 2>&1
  if not errorlevel 1 set "SERVICE_PRESENT=1"
)
goto :eof
