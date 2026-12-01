@echo off
setlocal EnableExtensions EnableDelayedExpansion
title SalaryBot Windows Management Panel

:: ==============================================================================
::  SalaryBot Windows Management Script (CMD CLI + Auto-Start on Windows Reboot)
::  GitHub Repository : https://github.com/meh732/salarybot.git
::  One-Line CMD Setup:
::    curl -Ls https://raw.githubusercontent.com/meh732/salarybot/main/install.bat -o "%TEMP%\salarybot-install.bat" && "%TEMP%\salarybot-install.bat"
::  Management Command: salarybot
:: ==============================================================================

set "REPO_URL=https://github.com/meh732/salarybot.git"
set "ZIP_URL=https://github.com/meh732/salarybot/archive/refs/heads/main.zip"
set "DEFAULT_PORT=3000"
set "TASK_NAME=SalaryBotService"

:: Determine INSTALL_DIR: if run from existing project folder containing server.ts, use it; else C:\salarybot
set "SCRIPT_DIR=%~dp0"
if "%SCRIPT_DIR:~-1%"=="\" set "SCRIPT_DIR=%SCRIPT_DIR:~0,-1%"
if exist "%SCRIPT_DIR%\server.ts" if exist "%SCRIPT_DIR%\package.json" (
    set "INSTALL_DIR=%SCRIPT_DIR%"
) else (
    set "INSTALL_DIR=C:\salarybot"
)

:: Check Administrator privileges
set "IS_ADMIN=0"
net session >nul 2>&1
if %errorlevel%==0 set "IS_ADMIN=1"

:: Handle direct CLI arguments: install, update, uninstall, start, stop, restart, status, backup, autostart
if not "%~1"=="" (
    set "ARG=%~1"
    if /I "!ARG!"=="install"   call :install_panel & exit /b !errorlevel!
    if /I "!ARG!"=="--install" call :install_panel & exit /b !errorlevel!
    if /I "!ARG!"=="update"    call :update_panel & exit /b !errorlevel!
    if /I "!ARG!"=="--update"  call :update_panel & exit /b !errorlevel!
    if /I "!ARG!"=="uninstall" call :uninstall_panel & exit /b !errorlevel!
    if /I "!ARG!"=="start"     call :start_service & exit /b !errorlevel!
    if /I "!ARG!"=="stop"      call :stop_service & exit /b !errorlevel!
    if /I "!ARG!"=="restart"   call :restart_service & exit /b !errorlevel!
    if /I "!ARG!"=="status"    call :show_status_only & exit /b 0
    if /I "!ARG!"=="backup"    call :backup_db & exit /b !errorlevel!
    if /I "!ARG!"=="autostart" call :register_autostart & exit /b !errorlevel!
)

:menu_loop
cls
echo ======================================================================
echo       SalaryBot Windows Management Panel (CMD + Boot Auto-Start)
echo       GitHub: %REPO_URL%
echo ======================================================================
call :show_status
echo ----------------------------------------------------------------------
echo   0. Exit Panel
echo ----------------------------------------------------------------------
echo   1. Install SalaryBot on Windows (Full Setup + Auto-Start on Reboot)
echo   2. Update SalaryBot from GitHub (Preserves Database ^& Credentials)
echo   3. Uninstall SalaryBot Completely
echo ----------------------------------------------------------------------
echo   4. Configure Bot Tokens, Port, Web Panel Login ^& Admin Chat ID
echo   5. Set Webhook on Telegram / Bale API
echo   6. Backup Payroll Database (payroll-db.json)
echo   11. Change Web Panel Login Username ^& Password
echo   12. Repair / Re-Register Windows Auto-Start on Reboot
echo ----------------------------------------------------------------------
echo   7. Start SalaryBot Service (Background)
echo   8. Stop SalaryBot Service
echo   9. Restart SalaryBot Service
echo   10. View Live Service Logs
echo ======================================================================
echo.
set "choice="
set /p "choice=Please enter your selection [0-12]: "

if "%choice%"=="0" exit /b 0
if "%choice%"=="1" call :install_panel & goto :pause_return
if "%choice%"=="2" call :update_panel & goto :pause_return
if "%choice%"=="3" call :uninstall_panel & goto :pause_return
if "%choice%"=="4" call :config_tokens & goto :pause_return
if "%choice%"=="5" call :set_webhook_cli & goto :pause_return
if "%choice%"=="6" call :backup_db & goto :pause_return
if "%choice%"=="7" call :start_service & goto :pause_return
if "%choice%"=="8" call :stop_service & goto :pause_return
if "%choice%"=="9" call :restart_service & goto :pause_return
if "%choice%"=="10" call :view_logs & goto :pause_return
if "%choice%"=="11" call :change_panel_auth & goto :pause_return
if "%choice%"=="12" call :register_autostart & goto :pause_return

echo [ERROR] Invalid selection. Please enter a number between 0 and 12.
:pause_return
echo.
pause
goto :menu_loop

:: ==============================================================================
::  STATUS HELPERS
:: ==============================================================================
:detect_node
set "NODE_EXE="
for /f "delims=" %%i in ('where node 2^>nul') do (
    if not defined NODE_EXE set "NODE_EXE=%%i"
)
if not defined NODE_EXE if exist "C:\Program Files\nodejs\node.exe" set "NODE_EXE=C:\Program Files\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
exit /b 0

:read_env_port
set "CURRENT_PORT=3000"
if exist "%INSTALL_DIR%\.env" (
    for /f "usebackq tokens=1,* delims==" %%a in ("%INSTALL_DIR%\.env") do (
        if /I "%%a"=="PORT" if not "%%b"=="" set "CURRENT_PORT=%%b"
    )
)
exit /b 0

:check_running
set "IS_RUNNING=0"
call :read_env_port
if exist "%INSTALL_DIR%\logs\server.pid" (
    set /p SRV_PID=<"%INSTALL_DIR%\logs\server.pid"
    tasklist /FI "PID eq !SRV_PID!" 2>nul | find /I "node.exe" >nul && set "IS_RUNNING=1"
)
if "!IS_RUNNING!"=="0" if exist "%INSTALL_DIR%\logs\supervisor.pid" (
    set /p SUP_PID=<"%INSTALL_DIR%\logs\supervisor.pid"
    tasklist /FI "PID eq !SUP_PID!" 2>nul | find /I "node.exe" >nul && set "IS_RUNNING=1"
)
exit /b 0

:check_port_busy
:: Sets PORT_BUSY=1 if another non-SalaryBot process is already listening on %~1
set "PORT_BUSY=0"
set "CHK_PORT=%~1"
for /f "tokens=5" %%p in ('netstat -ano 2^>nul ^| findstr /R ":!CHK_PORT! .*LISTENING"') do (
    if not "%%p"=="0" (
        set "IS_OURS=0"
        if exist "%INSTALL_DIR%\logs\server.pid" (
            set /p OUR_SRV_PID=<"%INSTALL_DIR%\logs\server.pid"
            if "%%p"=="!OUR_SRV_PID!" set "IS_OURS=1"
        )
        if "!IS_OURS!"=="0" set "PORT_BUSY=1"
    )
)
exit /b 0

:show_status_only
call :show_status
exit /b 0

:show_status
call :read_env_port
call :check_running
echo   Install Path   : %INSTALL_DIR%
echo   Service Port   : %CURRENT_PORT%
if "%IS_ADMIN%"=="1" (
    echo   CMD Privilege  : Administrator ^(Boot Auto-Start Enabled^)
) else (
    echo   CMD Privilege  : Standard User ^(Run CMD as Admin for Boot Service^)
)
if not exist "%INSTALL_DIR%\server.ts" (
    echo   Service Status : Not Installed
    exit /b 0
)
if "%IS_RUNNING%"=="1" (
    echo   Service Status : Running
) else (
    echo   Service Status : Stopped
)
schtasks /Query /TN "%TASK_NAME%" >nul 2>&1
if %errorlevel%==0 (
    echo   Auto-Start     : Enabled ^(Windows Task Scheduler: %TASK_NAME%^)
) else if exist "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\SalaryBot-AutoStart.vbs" (
    echo   Auto-Start     : Enabled ^(Windows Startup Folder^)
) else (
    echo   Auto-Start     : Disabled
)
exit /b 0

:: ==============================================================================
::  ENSURE NODE.JS & GIT
:: ==============================================================================
:ensure_prerequisites
echo [1/6] Checking Node.js and system tools...
call :detect_node
if not defined NODE_EXE (
    echo [INFO] Node.js not found. Attempting automatic installation of Node.js 20 LTS...
    where winget >nul 2>&1
    if !errorlevel!==0 (
        winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements --silent
    )
    call :detect_node
    if not defined NODE_EXE (
        echo [INFO] Downloading Node.js 20 LTS MSI installer...
        curl -L -s "https://nodejs.org/dist/v20.18.0/node-v20.18.0-x64.msi" -o "%TEMP%\nodejs-lts.msi"
        if exist "%TEMP%\nodejs-lts.msi" (
            msiexec /i "%TEMP%\nodejs-lts.msi" /qn /norestart
            del /f /q "%TEMP%\nodejs-lts.msi" >nul 2>&1
        )
    )
    set "PATH=%PATH%;C:\Program Files\nodejs"
    call :detect_node
)
if not defined NODE_EXE (
    echo [ERROR] Could not install Node.js automatically. Please install Node.js 20 LTS from https://nodejs.org and retry.
    exit /b 1
)
for /f "delims=" %%v in ('"%NODE_EXE%" -v') do echo [OK] Node.js detected: %%v ^(%NODE_EXE%^)

set "HAS_GIT=0"
where git >nul 2>&1 && set "HAS_GIT=1"
if "%HAS_GIT%"=="0" (
    where winget >nul 2>&1
    if !errorlevel!==0 (
        echo [INFO] Installing Git via winget...
        winget install -e --id Git.Git --accept-package-agreements --accept-source-agreements --silent >nul 2>&1
        set "PATH=%PATH%;C:\Program Files\Git\cmd"
        where git >nul 2>&1 && set "HAS_GIT=1"
    )
)
exit /b 0

:: ==============================================================================
::  WRITE WINDOWS DAEMON SUPERVISOR, HIDDEN VBS, TASK XML & GLOBAL CLI
:: ==============================================================================
:write_windows_service_files
call :detect_node
if not defined NODE_EXE (
    echo [ERROR] Node.js executable not found!
    exit /b 1
)
if not exist "%INSTALL_DIR%\logs" mkdir "%INSTALL_DIR%\logs"

:: 1. Node.js Watchdog Supervisor (loads .env, manages PID, rotates log, restarts on crash)
(
echo const fs = require('fs'^);
echo const path = require('path'^);
echo const { spawn } = require('child_process'^);
echo.
echo const APP_DIR = __dirname;
echo const LOG_DIR = path.join(APP_DIR, 'logs'^);
echo const LOG_FILE = path.join(LOG_DIR, 'salarybot.log'^);
echo const SUP_PID_FILE = path.join(LOG_DIR, 'supervisor.pid'^);
echo const SRV_PID_FILE = path.join(LOG_DIR, 'server.pid'^);
echo.
echo if (!fs.existsSync(LOG_DIR^)^) fs.mkdirSync(LOG_DIR, { recursive: true }^);
echo.
echo // Prevent duplicate supervisor instances
echo if (fs.existsSync(SUP_PID_FILE^)^) {
echo   try {
echo     const oldPid = Number(fs.readFileSync(SUP_PID_FILE, 'utf8'^).trim(^)^);
echo     if (oldPid ^&^& oldPid !== process.pid^) {
echo       process.kill(oldPid, 0^);
echo       process.exit(0^);
echo     }
echo   } catch {}
echo }
echo fs.writeFileSync(SUP_PID_FILE, String(process.pid^), 'utf8'^);
echo.
echo function loadDotEnv(^) {
echo   const envPath = path.join(APP_DIR, '.env'^);
echo   const out = Object.assign({}, process.env, { NODE_ENV: 'production' }^);
echo   if (fs.existsSync(envPath^)^) {
echo     const lines = fs.readFileSync(envPath, 'utf8'^).split(/\r?\n/^);
echo     for (const line of lines^) {
echo       const trimmed = line.trim(^);
echo       if (!trimmed ^|^| trimmed.startsWith('#'^)^) continue;
echo       const eq = trimmed.indexOf('='^);
echo       if (eq ^> 0^) {
echo         const k = trimmed.slice(0, eq^).trim(^);
echo         const v = trimmed.slice(eq + 1^).trim(^).replace(/^["']^|["']$/g, ''^);
echo         out[k] = v;
echo       }
echo     }
echo   }
echo   return out;
echo }
echo.
echo function appendLog(msg^) {
echo   try {
echo     if (fs.existsSync(LOG_FILE^) ^&^& fs.statSync(LOG_FILE^).size ^> 10 * 1024 * 1024^) {
echo       const tail = fs.readFileSync(LOG_FILE^).slice(-1024 * 1024^);
echo       fs.writeFileSync(LOG_FILE, tail^);
echo     }
echo     fs.appendFileSync(LOG_FILE, msg^);
echo   } catch {}
echo }
echo.
echo let stopping = false;
echo let child = null;
echo.
echo function startChild(^) {
echo   if (stopping^) return;
echo   const env = loadDotEnv(^);
echo   const tsxCli = path.join(APP_DIR, 'node_modules', 'tsx', 'dist', 'cli.mjs'^);
echo   const serverFile = path.join(APP_DIR, 'server.ts'^);
echo   appendLog(`\n[${new Date(^).toISOString(^)}] Starting SalaryBot server on port ${env.PORT ^|^| 3000}...\n`^);
echo   child = spawn(process.execPath, [tsxCli, serverFile], {
echo     cwd: APP_DIR,
echo     env,
echo     windowsHide: true,
echo     stdio: ['ignore', 'pipe', 'pipe'],
echo   }^);
echo   if (child.pid^) fs.writeFileSync(SRV_PID_FILE, String(child.pid^), 'utf8'^);
echo   child.stdout.on('data', (d^) =^> appendLog(d^)^);
echo   child.stderr.on('data', (d^) =^> appendLog(d^)^);
echo   child.on('exit', (code, signal^) =^> {
echo     appendLog(`[${new Date(^).toISOString(^)}] Server exited (code=${code}, signal=${signal}).\n`^);
echo     if (!stopping^) setTimeout(startChild, 3000^);
echo   }^);
echo }
echo.
echo function shutdown(^) {
echo   stopping = true;
echo   try { if (child ^&^& child.pid^) process.kill(child.pid^); } catch {}
echo   try { if (fs.existsSync(SRV_PID_FILE^)^) fs.unlinkSync(SRV_PID_FILE^); } catch {}
echo   try { if (fs.existsSync(SUP_PID_FILE^)^) fs.unlinkSync(SUP_PID_FILE^); } catch {}
echo   process.exit(0^);
echo }
echo process.on('SIGTERM', shutdown^);
echo process.on('SIGINT', shutdown^);
echo startChild(^);
) > "%INSTALL_DIR%\salarybot-supervisor.cjs"

:: 2. Zero-window VBScript launcher (never shows popup CMD window)
(
echo Set WshShell = CreateObject("WScript.Shell"^)
echo WshShell.CurrentDirectory = "%INSTALL_DIR%"
echo WshShell.Run """%NODE_EXE%"" ""%INSTALL_DIR%\salarybot-supervisor.cjs""", 0, False
) > "%INSTALL_DIR%\salarybot-hidden.vbs"

:: 3. Windows Task Scheduler XML (NO 72h limit, auto-restart, battery safe)
if "%IS_ADMIN%"=="1" (
    (
    echo ^<?xml version="1.0" encoding="UTF-16"?^>
    echo ^<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"^>
    echo   ^<RegistrationInfo^>
    echo     ^<Description^>SalaryBot Telegram and Bale Payroll Service ^(Auto-Start on Windows Boot^)^</Description^>
    echo   ^</RegistrationInfo^>
    echo   ^<Triggers^>
    echo     ^<BootTrigger^>
    echo       ^<Enabled^>true^</Enabled^>
    echo       ^<Delay^>PT5S^</Delay^>
    echo     ^</BootTrigger^>
    echo   ^</Triggers^>
    echo   ^<Principals^>
    echo     ^<Principal id="Author"^>
    echo       ^<UserId^>S-1-5-18^</UserId^>
    echo       ^<RunLevel^>HighestAvailable^</RunLevel^>
    echo     ^</Principal^>
    echo   ^</Principals^>
    echo   ^<Settings^>
    echo     ^<MultipleInstancesPolicy^>IgnoreNew^</MultipleInstancesPolicy^>
    echo     ^<DisallowStartIfOnBatteries^>false^</DisallowStartIfOnBatteries^>
    echo     ^<StopIfGoingOnBatteries^>false^</StopIfGoingOnBatteries^>
    echo     ^<AllowHardTerminate^>true^</AllowHardTerminate^>
    echo     ^<StartWhenAvailable^>true^</StartWhenAvailable^>
    echo     ^<RunOnlyIfNetworkAvailable^>false^</RunOnlyIfNetworkAvailable^>
    echo     ^<AllowStartOnDemand^>true^</AllowStartOnDemand^>
    echo     ^<Enabled^>true^</Enabled^>
    echo     ^<Hidden^>true^</Hidden^>
    echo     ^<RunOnlyIfIdle^>false^</RunOnlyIfIdle^>
    echo     ^<WakeToRun^>false^</WakeToRun^>
    echo     ^<ExecutionTimeLimit^>PT0S^</ExecutionTimeLimit^>
    echo     ^<Priority^>5^</Priority^>
    echo     ^<RestartOnFailure^>
    echo       ^<Interval^>PT1M^</Interval^>
    echo       ^<Count^>999^</Count^>
    echo     ^</RestartOnFailure^>
    echo   ^</Settings^>
    echo   ^<Actions Context="Author"^>
    echo     ^<Exec^>
    echo       ^<Command^>%NODE_EXE%^</Command^>
    echo       ^<Arguments^>"%INSTALL_DIR%\salarybot-supervisor.cjs"^</Arguments^>
    echo       ^<WorkingDirectory^>%INSTALL_DIR%^</WorkingDirectory^>
    echo     ^</Exec^>
    echo   ^</Actions^>
    echo ^</Task^>
    ) > "%INSTALL_DIR%\SalaryBotService.xml"
) else (
    (
    echo ^<?xml version="1.0" encoding="UTF-16"?^>
    echo ^<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"^>
    echo   ^<RegistrationInfo^>
    echo     ^<Description^>SalaryBot Telegram and Bale Payroll Service ^(User Logon Auto-Start^)^</Description^>
    echo   ^</RegistrationInfo^>
    echo   ^<Triggers^>
    echo     ^<LogonTrigger^>
    echo       ^<Enabled^>true^</Enabled^>
    echo     ^</LogonTrigger^>
    echo   ^</Triggers^>
    echo   ^<Settings^>
    echo     ^<MultipleInstancesPolicy^>IgnoreNew^</MultipleInstancesPolicy^>
    echo     ^<DisallowStartIfOnBatteries^>false^</DisallowStartIfOnBatteries^>
    echo     ^<StopIfGoingOnBatteries^>false^</StopIfGoingOnBatteries^>
    echo     ^<StartWhenAvailable^>true^</StartWhenAvailable^>
    echo     ^<AllowStartOnDemand^>true^</AllowStartOnDemand^>
    echo     ^<Enabled^>true^</Enabled^>
    echo     ^<Hidden^>true^</Hidden^>
    echo     ^<ExecutionTimeLimit^>PT0S^</ExecutionTimeLimit^>
    echo   ^</Settings^>
    echo   ^<Actions Context="Author"^>
    echo     ^<Exec^>
    echo       ^<Command^>wscript.exe^</Command^>
    echo       ^<Arguments^>"%INSTALL_DIR%\salarybot-hidden.vbs"^</Arguments^>
    echo       ^<WorkingDirectory^>%INSTALL_DIR%^</WorkingDirectory^>
    echo     ^</Exec^>
    echo   ^</Actions^>
    echo ^</Task^>
    ) > "%INSTALL_DIR%\SalaryBotService.xml"
)

:: 4. Global 'salarybot' CMD shortcut
(
echo @echo off
echo call "%INSTALL_DIR%\install.bat" %%*
) > "%INSTALL_DIR%\salarybot.cmd"

if "%IS_ADMIN%"=="1" (
    copy /Y "%INSTALL_DIR%\salarybot.cmd" "%SystemRoot%\System32\salarybot.cmd" >nul 2>&1
)

:: Add INSTALL_DIR cleanly to User PATH via PowerShell (never truncates PATH)
powershell -NoProfile -Command "$d='%INSTALL_DIR%'; $p=[Environment]::GetEnvironmentVariable('Path','User'); if(-not $p){$p=''}; $parts=$p -split ';' | Where-Object {$_}; if($parts -notcontains $d){ [Environment]::SetEnvironmentVariable('Path', (($parts + $d) -join ';'), 'User') }" >nul 2>&1
exit /b 0

:register_autostart
call :write_windows_service_files
if %errorlevel% neq 0 exit /b 1

echo [INFO] Registering Windows Auto-Start Task (%TASK_NAME%)...
schtasks /Delete /TN "%TASK_NAME%" /F >nul 2>&1
powershell -NoProfile -Command "$xml = Get-Content -Raw '%INSTALL_DIR%\SalaryBotService.xml'; Set-Content -Path '%INSTALL_DIR%\SalaryBotService.xml' -Value $xml -Encoding Unicode" >nul 2>&1
schtasks /Create /TN "%TASK_NAME%" /XML "%INSTALL_DIR%\SalaryBotService.xml" /F >nul 2>&1
if %errorlevel%==0 (
    echo [OK] Windows Task Scheduler '%TASK_NAME%' registered successfully!
) else (
    echo [WARN] Task Scheduler XML registration skipped; registering Startup Folder shortcut...
)

if "%IS_ADMIN%"=="0" (
    copy /Y "%INSTALL_DIR%\salarybot-hidden.vbs" "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\SalaryBot-AutoStart.vbs" >nul 2>&1
    echo [OK] Startup shortcut installed at Windows Startup folder.
    echo [TIP] To run BEFORE Windows logon as SYSTEM service, open CMD as Administrator and run: salarybot autostart
) else (
    del /f /q "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\SalaryBot-AutoStart.vbs" >nul 2>&1
    call :read_env_port
    netsh advfirewall firewall delete rule name="SalaryBot Panel (Port !CURRENT_PORT!)" >nul 2>&1
    netsh advfirewall firewall add rule name="SalaryBot Panel (Port !CURRENT_PORT!)" dir=in action=allow protocol=TCP localport=!CURRENT_PORT! >nul 2>&1
    echo [OK] Windows Firewall rule added for TCP Port !CURRENT_PORT!.
)
exit /b 0

:: ==============================================================================
::  INSTALL PANEL (OPTION 1)
:: ==============================================================================
:install_panel
call :ensure_prerequisites
if %errorlevel% neq 0 exit /b 1

echo [2/6] Fetching SalaryBot source code into %INSTALL_DIR%...
if exist "%INSTALL_DIR%\server.ts" (
    if exist "%INSTALL_DIR%\.git" if "%HAS_GIT%"=="1" (
        echo [INFO] Existing git repo detected. Updating from origin/main...
        git -C "%INSTALL_DIR%" fetch --all
        git -C "%INSTALL_DIR%" reset --hard origin/main || git -C "%INSTALL_DIR%" pull
    ) else (
        echo [INFO] Using existing project directory: %INSTALL_DIR%
    )
) else (
    if "%HAS_GIT%"=="1" (
        git clone "%REPO_URL%" "%INSTALL_DIR%"
    ) else (
        echo [INFO] Git not installed; downloading ZIP archive from GitHub...
        curl -L -s "%ZIP_URL%" -o "%TEMP%\salarybot-main.zip"
        if not exist "%TEMP%\salarybot-main.zip" (
            echo [ERROR] Failed to download repository archive!
            exit /b 1
        )
        powershell -NoProfile -Command "Expand-Archive -Path '%TEMP%\salarybot-main.zip' -DestinationPath '%TEMP%\salarybot-extract' -Force"
        if not exist "%INSTALL_DIR%" mkdir "%INSTALL_DIR%"
        xcopy /E /Y /I "%TEMP%\salarybot-extract\salarybot-main\*" "%INSTALL_DIR%\" >nul
        rmdir /S /Q "%TEMP%\salarybot-extract" >nul 2>&1
        del /f /q "%TEMP%\salarybot-main.zip" >nul 2>&1
    )
)

if not exist "%INSTALL_DIR%\package.json" (
    echo [ERROR] package.json not found in %INSTALL_DIR%!
    exit /b 1
)

echo [3/6] Installing npm dependencies and building production bundle...
pushd "%INSTALL_DIR%"
call npm install --legacy-peer-deps
if %errorlevel% neq 0 (
    popd
    echo [ERROR] npm install failed!
    exit /b 1
)
call npm run build
if %errorlevel% neq 0 (
    popd
    echo [ERROR] npm run build failed!
    exit /b 1
)
popd

echo [4/6] Configuring Port, Web Panel Login, Bot Tokens, and Admin ID...
:ask_install_port
set "input_port="
set /p "input_port=Enter Panel & Webhook Port [default: 3000]: "
if "%input_port%"=="" set "input_port=3000"
call :check_port_busy "%input_port%"
if "%PORT_BUSY%"=="1" (
    echo [WARNING] Port %input_port% is ALREADY used by another bot or application on this Windows machine!
    set "port_override="
    set /p "port_override=Choose another free port (recommended) or type 'force' to keep %input_port%: "
    if /I not "!port_override!"=="force" (
        if not "!port_override!"=="" (
            set "input_port=!port_override!"
            call :check_port_busy "!input_port!"
            if "!PORT_BUSY!"=="1" goto :ask_install_port
        ) else (
            goto :ask_install_port
        )
    )
)

set "panel_user="
set /p "panel_user=Enter Web Panel Login Username [default: admin]: "
if "%panel_user%"=="" set "panel_user=admin"

set "panel_pass="
set /p "panel_pass=Enter Web Panel Login Password [default: admin123456]: "
if "%panel_pass%"=="" set "panel_pass=admin123456"

set "tg_token="
set /p "tg_token=Enter Telegram Bot Token (@BotFather) [optional]: "

set "bale_token="
set /p "bale_token=Enter Bale Bot Token (@botfather) [optional]: "

set "admin_id="
set /p "admin_id=Enter Admin Numeric Chat ID (e.g. 589402194) [optional]: "

set "admin_secret="
set /p "admin_secret=Enter In-Bot Master Secret for /setadmin [default: 123456]: "
if "%admin_secret%"=="" set "admin_secret=123456"

(
echo PORT=%input_port%
echo NODE_ENV=production
echo PANEL_USERNAME=%panel_user%
echo PANEL_PASSWORD=%panel_pass%
echo TELEGRAM_BOT_TOKEN=%tg_token%
echo BALE_BOT_TOKEN=%bale_token%
echo ADMIN_IDS=%admin_id%
echo ADMIN_SECRET=%admin_secret%
) > "%INSTALL_DIR%\.env"

echo [5/6] Configuring Windows Auto-Start Service & 'salarybot' CMD command...
call :register_autostart

echo [6/6] Starting SalaryBot service...
call :restart_service

echo.
echo ======================================================================
echo   [SUCCESS] SalaryBot Installed and Configured for Windows Auto-Start!
echo ======================================================================
echo   Web Panel URL        : http://localhost:%input_port%
echo   Web Panel Username   : %panel_user%
echo   Web Panel Password   : %panel_pass%
echo   Telegram Webhook URL : /api/webhook/telegram
echo   Bale Webhook URL     : /api/webhook/bale
echo   In-Bot Admin Command : /setadmin %admin_secret%
echo   Management Command   : Type 'salarybot' anytime in CMD!
echo   Reboot Persistence   : Auto-starts automatically after Windows restart
echo ======================================================================
exit /b 0

:: ==============================================================================
::  UPDATE PANEL (OPTION 2)
:: ==============================================================================
:update_panel
echo [INFO] Updating SalaryBot on Windows (preserving database ^& .env)...
if not exist "%INSTALL_DIR%\package.json" (
    echo [ERROR] SalaryBot is not installed in %INSTALL_DIR%! Run option 1 first.
    exit /b 1
)

call :stop_service

if exist "%INSTALL_DIR%\data\payroll-db.json" (
    copy /Y "%INSTALL_DIR%\data\payroll-db.json" "%TEMP%\payroll-db-backup.json" >nul
    echo [OK] Database backed up to %TEMP%\payroll-db-backup.json
)
if exist "%INSTALL_DIR%\.env" (
    copy /Y "%INSTALL_DIR%\.env" "%TEMP%\salarybot-env-backup" >nul
)

where git >nul 2>&1
if %errorlevel%==0 if exist "%INSTALL_DIR%\.git" (
    git -C "%INSTALL_DIR%" fetch --all
    git -C "%INSTALL_DIR%" reset --hard origin/main || git -C "%INSTALL_DIR%" pull
) else (
    echo [INFO] Downloading latest release ZIP from GitHub...
    curl -L -s "%ZIP_URL%" -o "%TEMP%\salarybot-main.zip"
    if exist "%TEMP%\salarybot-main.zip" (
        powershell -NoProfile -Command "Expand-Archive -Path '%TEMP%\salarybot-main.zip' -DestinationPath '%TEMP%\salarybot-extract' -Force"
        xcopy /E /Y /I "%TEMP%\salarybot-extract\salarybot-main\*" "%INSTALL_DIR%\" >nul
        rmdir /S /Q "%TEMP%\salarybot-extract" >nul 2>&1
        del /f /q "%TEMP%\salarybot-main.zip" >nul 2>&1
    )
)

if exist "%TEMP%\payroll-db-backup.json" (
    if not exist "%INSTALL_DIR%\data" mkdir "%INSTALL_DIR%\data"
    copy /Y "%TEMP%\payroll-db-backup.json" "%INSTALL_DIR%\data\payroll-db.json" >nul
)
if exist "%TEMP%\salarybot-env-backup" (
    copy /Y "%TEMP%\salarybot-env-backup" "%INSTALL_DIR%\.env" >nul
)

:: Prompt to keep or update Web Panel Login Username & Password
set "CUR_USER=admin"
set "CUR_PASS="
if exist "%INSTALL_DIR%\.env" (
    for /f "usebackq tokens=1,* delims==" %%a in ("%INSTALL_DIR%\.env") do (
        if /I "%%a"=="PANEL_USERNAME" if not "%%b"=="" set "CUR_USER=%%b"
        if /I "%%a"=="PANEL_PASSWORD" if not "%%b"=="" set "CUR_PASS=%%b"
    )
)
echo --- Web Panel Security Credentials (Login Username ^& Password) ---
set "upd_user="
set /p "upd_user=Enter Web Panel Login Username [default/current: %CUR_USER%]: "
if "%upd_user%"=="" set "upd_user=%CUR_USER%"

set "upd_pass="
set /p "upd_pass=Enter Web Panel Login Password [leave blank to keep current]: "
if "%upd_pass%"=="" (
    if not "%CUR_PASS%"=="" (set "upd_pass=%CUR_PASS%") else (set "upd_pass=admin123456")
)

powershell -NoProfile -Command "$f='%INSTALL_DIR%\.env'; $lines=@(); if(Test-Path $f){$lines=Get-Content $f | Where-Object {$_ -notmatch '^PANEL_(USERNAME|PASSWORD)='}}; $lines += 'PANEL_USERNAME=%upd_user%'; $lines += 'PANEL_PASSWORD=%upd_pass%'; Set-Content -Path $f -Value $lines -Encoding UTF8"

pushd "%INSTALL_DIR%"
call npm install --legacy-peer-deps
call npm run build
popd

call :register_autostart
call :start_service

echo [SUCCESS] SalaryBot updated and restarted without losing any data!
echo   Web Panel Username: %upd_user% ^| Password: %upd_pass%
exit /b 0

:: ==============================================================================
::  UNINSTALL PANEL (OPTION 3)
:: ==============================================================================
:uninstall_panel
set "confirm="
set /p "confirm=[WARNING] Are you sure you want to uninstall SalaryBot? [y/n]: "
if /I not "%confirm%"=="y" (
    echo [INFO] Uninstall cancelled.
    exit /b 0
)

if exist "%INSTALL_DIR%\data\payroll-db.json" (
    copy /Y "%INSTALL_DIR%\data\payroll-db.json" "%USERPROFILE%\Desktop\salarybot-final-backup.json" >nul 2>&1
    echo [OK] Final database backup saved to Desktop: salarybot-final-backup.json
)

call :stop_service
schtasks /Delete /TN "%TASK_NAME%" /F >nul 2>&1
del /f /q "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\SalaryBot-AutoStart.vbs" >nul 2>&1
del /f /q "%SystemRoot%\System32\salarybot.cmd" >nul 2>&1
rmdir /S /Q "%INSTALL_DIR%" >nul 2>&1
echo [SUCCESS] SalaryBot service, task scheduler entry, and files removed.
exit /b 0

:: ==============================================================================
::  CONFIG & AUTH (OPTIONS 4 & 11)
:: ==============================================================================
:config_tokens
echo --- Configure Web Panel Login, Bot Tokens, Port, Admin ID ^& Master Secret ---
set "pnl_usr="
set /p "pnl_usr=Web Panel Login Username [default: admin]: "
if "%pnl_usr%"=="" set "pnl_usr=admin"

set "pnl_pwd="
set /p "pnl_pwd=Web Panel Login Password [default: admin123456]: "
if "%pnl_pwd%"=="" set "pnl_pwd=admin123456"

set "tg_tok="
set /p "tg_tok=Telegram Bot Token (@BotFather): "
set "bale_tok="
set /p "bale_tok=Bale Bot Token (@botfather): "
set "adm_id="
set /p "adm_id=Admin Numeric Chat IDs (comma-separated): "
set "adm_sec="
set /p "adm_sec=In-Bot Master Secret for /setadmin [default 123456]: "
if "%adm_sec%"=="" set "adm_sec=123456"
:ask_config_port
set "srv_port="
set /p "srv_port=Service Port [default 3000]: "
if "%srv_port%"=="" set "srv_port=3000"
call :check_port_busy "%srv_port%"
if "%PORT_BUSY%"=="1" (
    echo [WARNING] Port %srv_port% is ALREADY used by another application on this Windows machine!
    goto :ask_config_port
)

(
echo PORT=%srv_port%
echo NODE_ENV=production
echo PANEL_USERNAME=%pnl_usr%
echo PANEL_PASSWORD=%pnl_pwd%
echo TELEGRAM_BOT_TOKEN=%tg_tok%
echo BALE_BOT_TOKEN=%bale_tok%
echo ADMIN_IDS=%adm_id%
echo ADMIN_SECRET=%adm_sec%
) > "%INSTALL_DIR%\.env"

call :register_autostart
call :restart_service
echo [SUCCESS] Configuration saved! Web Panel User: %pnl_usr% ^| Pass: %pnl_pwd%
exit /b 0

:change_panel_auth
echo --- Change Web Panel Login Username ^& Password ---
set "new_usr="
set /p "new_usr=Enter New Web Panel Username [default: admin]: "
if "%new_usr%"=="" set "new_usr=admin"
set "new_pwd="
set /p "new_pwd=Enter New Web Panel Password [default: admin123456]: "
if "%new_pwd%"=="" set "new_pwd=admin123456"

if not exist "%INSTALL_DIR%" mkdir "%INSTALL_DIR%"
powershell -NoProfile -Command "$f='%INSTALL_DIR%\.env'; $lines=@(); if(Test-Path $f){$lines=Get-Content $f | Where-Object {$_ -notmatch '^PANEL_(USERNAME|PASSWORD)='}}; $lines += 'PANEL_USERNAME=%new_usr%'; $lines += 'PANEL_PASSWORD=%new_pwd%'; Set-Content -Path $f -Value $lines -Encoding UTF8"
call :restart_service
echo [SUCCESS] Web Panel credentials updated! Username: %new_usr% ^| Password: %new_pwd%
exit /b 0

:: ==============================================================================
::  WEBHOOK & BACKUP (OPTIONS 5 & 6)
:: ==============================================================================
:set_webhook_cli
echo --- Register Webhook on Telegram / Bale ---
set "plat_choice="
set /p "plat_choice=Select Platform (1: Telegram | 2: Bale): "
set "wh_token="
set /p "wh_token=Enter Bot Token: "
set "wh_domain="
set /p "wh_domain=Enter Server HTTPS URL (e.g. https://bot.example.com): "

if "%plat_choice%"=="2" (
    curl -s "https://tapi.bale.ai/bot%wh_token%/setWebhook?url=%wh_domain%/api/webhook/bale"
) else (
    curl -s "https://api.telegram.org/bot%wh_token%/setWebhook?url=%wh_domain%/api/webhook/telegram"
)
echo.
exit /b 0

:backup_db
if exist "%INSTALL_DIR%\data\payroll-db.json" (
    for /f "tokens=1-3 delims=/- " %%a in ("%date%") do set "DT=%%c-%%a-%%b"
    set "OUT=%USERPROFILE%\Desktop\salarybot-backup-%RANDOM%.json"
    copy /Y "%INSTALL_DIR%\data\payroll-db.json" "!OUT!" >nul
    echo [SUCCESS] Full database backup saved to: !OUT!
) else (
    echo [ERROR] Database file not found at %INSTALL_DIR%\data\payroll-db.json!
)
exit /b 0

:: ==============================================================================
::  START / STOP / RESTART / LOGS (OPTIONS 7-10)
:: ==============================================================================
:start_service
if not exist "%INSTALL_DIR%\salarybot-supervisor.cjs" (
    call :write_windows_service_files
)
call :check_running
if "%IS_RUNNING%"=="1" (
    echo [INFO] SalaryBot is already running on port %CURRENT_PORT%.
    exit /b 0
)
echo [INFO] Starting SalaryBot background service...
schtasks /Query /TN "%TASK_NAME%" >nul 2>&1
if %errorlevel%==0 if "%IS_ADMIN%"=="1" (
    schtasks /Run /TN "%TASK_NAME%" >nul 2>&1
    timeout /t 3 /nobreak >nul
    call :check_running
    if "!IS_RUNNING!"=="1" (
        echo [OK] SalaryBot service started via Task Scheduler ^(Port !CURRENT_PORT!^).
        exit /b 0
    )
)
wscript.exe "%INSTALL_DIR%\salarybot-hidden.vbs"
timeout /t 3 /nobreak >nul
call :check_running
if "%IS_RUNNING%"=="1" (
    echo [OK] SalaryBot background service is running on port %CURRENT_PORT%!
) else (
    echo [WARN] Service launched; check logs in %INSTALL_DIR%\logs\salarybot.log if port %CURRENT_PORT% is not up yet.
)
exit /b 0

:stop_service
echo [INFO] Stopping SalaryBot background service (isolated to %INSTALL_DIR% only)...
schtasks /End /TN "%TASK_NAME%" >nul 2>&1
if exist "%INSTALL_DIR%\logs\supervisor.pid" (
    set /p SUP_PID=<"%INSTALL_DIR%\logs\supervisor.pid"
    taskkill /F /T /PID !SUP_PID! >nul 2>&1
    del /f /q "%INSTALL_DIR%\logs\supervisor.pid" >nul 2>&1
)
if exist "%INSTALL_DIR%\logs\server.pid" (
    set /p SRV_PID=<"%INSTALL_DIR%\logs\server.pid"
    taskkill /F /T /PID !SRV_PID! >nul 2>&1
    del /f /q "%INSTALL_DIR%\logs\server.pid" >nul 2>&1
)
:: Safely terminate only orphaned Node processes whose CommandLine belongs strictly to INSTALL_DIR
powershell -NoProfile -Command "$dir=[Regex]::Escape('%INSTALL_DIR%'); Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match $dir } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1
echo [OK] SalaryBot service stopped cleanly without affecting any other bots or services.
exit /b 0

:restart_service
call :stop_service
timeout /t 1 /nobreak >nul
call :start_service
exit /b 0

:view_logs
if exist "%INSTALL_DIR%\logs\salarybot.log" (
    echo --- Last 40 lines of %INSTALL_DIR%\logs\salarybot.log ---
    powershell -NoProfile -Command "Get-Content -Path '%INSTALL_DIR%\logs\salarybot.log' -Tail 40"
) else (
    echo [INFO] No logs generated yet at %INSTALL_DIR%\logs\salarybot.log
)
exit /b 0
