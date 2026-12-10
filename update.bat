@echo off
setlocal EnableExtensions EnableDelayedExpansion
REM Acesys Base - atualiza o playground local sem exigir conhecimento de git.
REM Uso:
REM   update.bat              atualizacao completa
REM   update.bat /auto        fetch+pull/merge leve; nao trava se offline
REM   update.bat /dry-run     mostra o plano; nao altera git/npm/servico
REM
REM Nunca altera .env, logs\ ou .agent-serve\.
REM Scripts em uso [update.bat serve.* start.bat] nao entram no stash.
REM Copia a si mesmo para %%TEMP%% e re-executa de la para sobreviver a stash/reset.

REM --- re-exec from TEMP so stash cannot delete the running batch ---
if /I "%ACESYS_UPDATE_FROM_TEMP%"=="1" goto :start_work

cd /d "%~dp0"
if not exist "%CD%\package.json" (
  echo ERRO: rode update.bat de dentro da pasta do clone.
  exit /b 1
)
set "ACESYS_HOME=%CD%"
set "ACESYS_UPDATE_FROM_TEMP=1"
set "ACESYS_UPDATE_TEMPBAT=%TEMP%\acesys-update-run.bat"
copy /Y "%~f0" "%ACESYS_UPDATE_TEMPBAT%" >nul
if errorlevel 1 (
  echo ERRO: nao foi possivel copiar update.bat para TEMP.
  exit /b 1
)
call "%ACESYS_UPDATE_TEMPBAT%" %*
set "ACESYS_UPDATE_RC=!ERRORLEVEL!"
if exist "%ACESYS_UPDATE_TEMPBAT%" del "%ACESYS_UPDATE_TEMPBAT%" >nul 2>&1
exit /b !ACESYS_UPDATE_RC!

:start_work
if not defined ACESYS_HOME (
  echo ERRO: ACESYS_HOME nao definido.
  exit /b 1
)
cd /d "%ACESYS_HOME%"
if errorlevel 1 (
  echo ERRO: nao foi possivel entrar em "%ACESYS_HOME%"
  exit /b 1
)

set "SVC=AcesysBase"
set "NSSM=%ACESYS_HOME%\tools\nssm.exe"
set "MODE=full"
set "DRYRUN=0"
set "STASHED=0"
set "STASH_NAME="
set "UPDATED=0"
set "FETCH_OK=0"
set "EXITCODE=0"
set "BRANCH="
set "VERLINE="
set "HEADSHA="
set "MAINSHA="
set "DIRTY_WT=0"
set "DIRTY_IDX=0"
set "SERVICE_PRESENT=0"
set "BOOTSTRAP_RESET=0"

if /I "%~1"=="/auto" set "MODE=auto"
if /I "%~1"=="auto" set "MODE=auto"
if /I "%~1"=="--auto" set "MODE=auto"
if /I "%~2"=="/auto" set "MODE=auto"
if /I "%~2"=="auto" set "MODE=auto"
if /I "%~1"=="/dry-run" set "DRYRUN=1"
if /I "%~1"=="dry-run" set "DRYRUN=1"
if /I "%~1"=="--dry-run" set "DRYRUN=1"
if /I "%~2"=="/dry-run" set "DRYRUN=1"
if /I "%~2"=="dry-run" set "DRYRUN=1"
if /I "%~2"=="--dry-run" set "DRYRUN=1"

if not exist "%ACESYS_HOME%\logs" mkdir "%ACESYS_HOME%\logs"
set "LOG=%ACESYS_HOME%\logs\update.log"

call :log "========== update.bat mode=!MODE! dryrun=!DRYRUN! from_temp=1 =========="
call :log "cwd=%ACESYS_HOME%"
echo.
echo === Acesys update [!MODE!] ===
if "!DRYRUN!"=="1" echo DRY-RUN: nenhum git/npm/servico sera alterado.
echo Log: !LOG!
echo.

REM --- preflight ---
where git >nul 2>&1
if errorlevel 1 goto :err_no_git
where node >nul 2>&1
if errorlevel 1 goto :err_no_node
where npm >nul 2>&1
if errorlevel 1 goto :err_no_npm
if not exist "%ACESYS_HOME%\.git" goto :err_no_gitdir

for /f "delims=" %%B in ('git -C "%ACESYS_HOME%" rev-parse --abbrev-ref HEAD 2^>nul') do set "BRANCH=%%B"
if not defined BRANCH set "BRANCH=HEAD"
call :log "branch=!BRANCH!"
echo Branch atual: !BRANCH!

REM --- fetch ---
if /I "!MODE!"=="auto" goto :fetch_auto
goto :fetch_full

:fetch_auto
echo Buscando origin com timeout; se offline, segue sem atualizar...
if "!DRYRUN!"=="1" goto :fetch_dry_auto
call git -C "%ACESYS_HOME%" -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=20 fetch origin 1>>"%LOG%" 2>&1
if errorlevel 1 goto :fetch_auto_fail
set "FETCH_OK=1"
call :log "fetch ok"
goto :after_fetch

:fetch_dry_auto
echo DRY-RUN: git fetch origin [auto timeout]
set "FETCH_OK=1"
goto :after_fetch

:fetch_auto_fail
call :log "WARN fetch falhou ou timeout. Continuando sem atualizar."
echo AVISO: nao foi possivel buscar origin. Seguindo sem atualizar.
set "FETCH_OK=0"
goto :version

:fetch_full
echo Buscando origin...
if "!DRYRUN!"=="1" goto :fetch_dry_full
call git -C "%ACESYS_HOME%" fetch origin 1>>"%LOG%" 2>&1
if errorlevel 1 goto :err_fetch
set "FETCH_OK=1"
call :log "fetch ok"
goto :after_fetch

:fetch_dry_full
echo DRY-RUN: git fetch origin
set "FETCH_OK=1"
goto :after_fetch

:after_fetch
REM Unstage bootstrap scripts so stash cannot yank the running updater off disk.
REM Keeps working-tree copies; only clears index entries from "git checkout -- file".
echo Protegendo scripts em uso [update.bat serve.* start.bat]...
if "!DRYRUN!"=="1" goto :protect_dry
call git -C "%ACESYS_HOME%" reset -q -- update.bat serve.bat serve.cmd start.bat 1>>"%LOG%" 2>&1
set "BOOTSTRAP_RESET=1"
call :log "git reset -q on updater scripts"
goto :after_protect

:protect_dry
echo DRY-RUN: git reset -q -- update.bat serve.bat serve.cmd start.bat
set "BOOTSTRAP_RESET=1"

:after_protect
REM --- stash local tracked changes, excluding scripts in use ---
call git -C "%ACESYS_HOME%" diff --quiet 1>>"%LOG%" 2>&1
set "DIRTY_WT=!ERRORLEVEL!"
call git -C "%ACESYS_HOME%" diff --cached --quiet 1>>"%LOG%" 2>&1
set "DIRTY_IDX=!ERRORLEVEL!"
if not "!DIRTY_WT!"=="0" goto :do_stash
if not "!DIRTY_IDX!"=="0" goto :do_stash
goto :after_stash

:do_stash
set "STASH_NAME=acesys-update %DATE% %TIME%"
echo Alteracoes locais em arquivos rastreados detectadas - guardando com git stash...
echo Stash: !STASH_NAME!
call :log "stashing tracked local changes name=!STASH_NAME!"
if "!DRYRUN!"=="1" goto :stash_dry
call git -C "%ACESYS_HOME%" stash push -m "!STASH_NAME!" -- . ":(exclude)update.bat" ":(exclude)serve.bat" ":(exclude)serve.cmd" ":(exclude)start.bat" 1>>"%LOG%" 2>&1
if errorlevel 1 goto :err_stash
set "STASHED=1"
echo.
echo Stash criado. Conteudo:
call git -C "%ACESYS_HOME%" stash show --stat
echo.
echo Depois: git stash list   /   git stash pop
call :log "stash ok"
goto :after_stash

:stash_dry
echo DRY-RUN: git stash push -m "!STASH_NAME!" com excludes dos scripts
set "STASHED=1"
goto :after_stash

:after_stash
if not exist "%ACESYS_HOME%\update.bat" (
  echo AVISO: update.bat sumiu do disco do repo; continuando a partir de TEMP.
  call :log "WARN update.bat missing in repo after stash; temp copy still running"
)
if /I "!BRANCH!"=="main" goto :update_main
goto :update_other

:update_main
echo Atualizando main com fast-forward...
if "!DRYRUN!"=="1" goto :pull_dry
call git -C "%ACESYS_HOME%" pull --ff-only origin main 1>>"%LOG%" 2>&1
if errorlevel 1 goto :err_pull
set "UPDATED=1"
call :log "pull --ff-only ok"
goto :after_git_update

:pull_dry
echo DRY-RUN: git pull --ff-only origin main
set "UPDATED=1"
goto :after_git_update

:update_other
echo Branch !BRANCH! diferente de main - mesclando origin/main...
if "!DRYRUN!"=="1" goto :merge_dry
call git -C "%ACESYS_HOME%" merge origin/main 1>>"%LOG%" 2>&1
if errorlevel 1 goto :merge_conflict
set "UPDATED=1"
call :log "merge origin/main ok"
goto :after_git_update

:merge_dry
echo DRY-RUN: git merge origin/main
set "UPDATED=1"
goto :after_git_update

:merge_conflict
call :log "merge conflict - aborting"
call git -C "%ACESYS_HOME%" merge --abort 1>>"%LOG%" 2>&1
echo.
echo ========================================
echo CONFLICTO ao mesclar origin/main em !BRANCH!.
echo O merge foi ABORTADO. Nada foi perdido.
if "!STASHED!"=="1" echo Seu stash continua em: git stash list
echo.
echo Opcoes:
echo   [1] Ficar em !BRANCH! e resolver o conflito depois.
echo   [2] Ir para main limpa: git switch main depois update.bat
echo   [3] Ver o que mudou: git log --oneline HEAD..origin/main
echo ========================================
set "EXITCODE=1"
goto :version

:after_git_update
if /I "!MODE!"=="auto" goto :skip_npm
goto :do_npm

:skip_npm
call :log "auto mode: skipping npm"
goto :service

:do_npm
echo Instalando dependencias npm...
if "!DRYRUN!"=="1" goto :npm_dry
if not exist "%ACESYS_HOME%\package-lock.json" goto :npm_install_only
call npm ci --prefix "%ACESYS_HOME%" 1>>"%LOG%" 2>&1
if errorlevel 1 goto :npm_ci_fallback
call :log "npm ci ok"
goto :service

:npm_dry
echo DRY-RUN: npm ci ou npm install
goto :service

:npm_ci_fallback
call :log "npm ci falhou - tentando npm install"
echo npm ci falhou; tentando npm install...
call npm install --prefix "%ACESYS_HOME%" 1>>"%LOG%" 2>&1
if errorlevel 1 goto :err_npm
call :log "npm install ok"
goto :service

:npm_install_only
call npm install --prefix "%ACESYS_HOME%" 1>>"%LOG%" 2>&1
if errorlevel 1 goto :err_npm
call :log "npm install ok"
goto :service

:service
if /I "!MODE!"=="auto" goto :version
if "!DRYRUN!"=="1" goto :service_dry
call :service_exists
if "!SERVICE_PRESENT!"=="1" goto :service_restart
echo Nenhum servico Windows !SVC! instalado.
echo Reinicie o playground: feche a janela do serve e rode serve.bat / serve.cmd / start.bat.
call :log "no service; advise manual restart"
goto :version

:service_dry
echo DRY-RUN: reinicio do servico !SVC! se existir
goto :version

:service_restart
echo Servico !SVC! encontrado - reiniciando...
call :log "restarting service !SVC!"
if exist "%NSSM%" goto :service_nssm
goto :service_sc

:service_nssm
"%NSSM%" stop "%SVC%" 1>>"%LOG%" 2>&1
timeout /t 2 /nobreak >nul
"%NSSM%" start "%SVC%" 1>>"%LOG%" 2>&1
if errorlevel 1 goto :service_nssm_fail
echo Servico !SVC! reiniciado.
call :log "service restarted via nssm"
goto :version

:service_nssm_fail
echo AVISO: nssm start falhou. Tente como Administrador: nssm restart !SVC!
call :log "WARN nssm start failed"
goto :version

:service_sc
sc stop "%SVC%" 1>>"%LOG%" 2>&1
timeout /t 2 /nobreak >nul
sc start "%SVC%" 1>>"%LOG%" 2>&1
if errorlevel 1 goto :service_sc_fail
echo Servico !SVC! reiniciado.
call :log "service restarted via sc"
goto :version

:service_sc_fail
echo AVISO: sc start falhou - talvez precise de Admin. Reinicie o servico manualmente.
call :log "WARN sc start failed"
goto :version

:version
echo.
echo --- Versao em execucao ---
set "VERLINE="
REM for /f avoids CALL double-expansion of %%h/%%ad/%%s
for /f "delims=" %%V in ('git -C "%ACESYS_HOME%" --no-pager log -1 --pretty^=format:"%%h %%ad %%s" --date^=short 2^>nul') do set "VERLINE=%%V"
if not defined VERLINE goto :version_oneline_fallback
echo !VERLINE!
call :log "HEAD=!VERLINE!"
goto :version_compare

:version_oneline_fallback
for /f "delims=" %%V in ('git -C "%ACESYS_HOME%" --no-pager log -1 --oneline 2^>nul') do set "VERLINE=%%V"
if not defined VERLINE goto :version_missing
echo !VERLINE!
call :log "HEAD=!VERLINE!"
goto :version_compare

:version_missing
echo nao foi possivel ler git log
call :log "WARN git log unavailable"
goto :version_compare

:version_compare
set "HEADSHA="
set "MAINSHA="
for /f "delims=" %%H in ('git -C "%ACESYS_HOME%" rev-parse HEAD 2^>nul') do set "HEADSHA=%%H"
if not "!FETCH_OK!"=="1" goto :version_no_main
for /f "delims=" %%M in ('git -C "%ACESYS_HOME%" rev-parse origin/main 2^>nul') do set "MAINSHA=%%M"
if not defined MAINSHA goto :version_no_main
if /I "!HEADSHA!"=="!MAINSHA!" goto :version_in_sync
echo Status: HEAD diferente de origin/main
echo   HEAD:        !HEADSHA!
echo   origin/main: !MAINSHA!
call :log "diverged HEAD=!HEADSHA! origin/main=!MAINSHA!"
goto :version_stash_note

:version_in_sync
echo Status: HEAD igual a origin/main
call :log "in sync with origin/main"
goto :version_stash_note

:version_no_main
echo Status: origin/main nao disponivel localmente - fetch nao rodou.
goto :version_stash_note

:version_stash_note
if not "!STASHED!"=="1" goto :version_done_msg
echo.
echo Lembrete: stash "!STASH_NAME!"
echo   git stash list
echo   git stash show --stat
echo   git stash pop

:version_done_msg
if not "!EXITCODE!"=="0" goto :version_done_err
if /I not "!MODE!"=="full" goto :version_log_ok
if "!DRYRUN!"=="1" goto :version_ok_dry
echo.
echo OK. Atualizacao concluida.
goto :version_log_ok

:version_ok_dry
echo.
echo OK. Dry-run concluido - nenhuma mudanca aplicada.
goto :version_log_ok

:version_log_ok
call :log "done ok EXITCODE=!EXITCODE! DRYRUN=!DRYRUN!"
goto :done

:version_done_err
call :log "done with errors EXITCODE=!EXITCODE!"
goto :done

:err_no_git
call :fail "git nao encontrado. Instale Git for Windows e reabra o terminal."
goto :done

:err_no_node
call :fail "node nao encontrado. Instale Node.js 22+ e reabra o terminal."
goto :done

:err_no_npm
call :fail "npm nao encontrado. Reinstale Node.js com npm."
goto :done

:err_no_gitdir
call :fail "Esta pasta nao e um clone git. Clone o repositorio em C:\acesys-base."
goto :done

:err_fetch
call :fail "git fetch origin falhou. Verifique rede e remote. Detalhes em logs\update.log"
goto :done

:err_stash
call :fail "git stash falhou. Resolva o working tree e tente de novo. Nada foi perdido."
goto :done

:err_pull
call :fail "git pull --ff-only falhou. Historico local diverge de origin/main. Nao forcamos rewrite. Veja logs\update.log"
goto :done

:err_npm
call :fail "npm ci e npm install falharam. Veja logs\update.log"
goto :done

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
if not exist "%NSSM%" goto :eof
"%NSSM%" status "%SVC%" >nul 2>&1
if not errorlevel 1 set "SERVICE_PRESENT=1"
goto :eof
