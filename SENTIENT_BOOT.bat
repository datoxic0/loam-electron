@echo off
setlocal EnableExtensions EnableDelayedExpansion
title Loam + LocalPalace Sentient Launcher
color 0B

set "LOAM_ROOT=%~dp0"
if "%LOAM_ROOT:~-1%"=="\" set "LOAM_ROOT=%LOAM_ROOT:~0,-1%"
for %%I in ("%LOAM_ROOT%\..") do set "PROJECT_ROOT=%%~fI"
set "LOCALPALACE_ROOT=%PROJECT_ROOT%\localpalace"
set "TOKEN_FILE=%LOCALPALACE_ROOT%\.localpalace_token"
set "ELECTRON_EXE=%LOAM_ROOT%\node_modules\electron\dist\electron.exe"
set "PYTHONPATH=%PROJECT_ROOT%;%PYTHONPATH%"
set "ACTION=%~1"

if /I "%ACTION%"=="doctor" goto DOCTOR
if /I "%ACTION%"=="launch" goto LAUNCH
if /I "%ACTION%"=="repair" goto REPAIR

:MENU
cls
echo ============================================================
echo   LOAM + LOCALPALACE SENTIENT LAUNCHER
echo ============================================================
echo   Loam:        %LOAM_ROOT%
echo   LocalPalace: %LOCALPALACE_ROOT%
echo.
echo   1^) Launch both projects
echo   2^) Run diagnostics
echo   3^) Repair project dependencies
echo   4^) Exit
echo.
set "CHOICE="
set /p CHOICE="Select an option [1-4]: "
if "%CHOICE%"=="1" goto LAUNCH
if "%CHOICE%"=="2" goto DOCTOR
if "%CHOICE%"=="3" goto REPAIR
if "%CHOICE%"=="4" goto EXIT
echo [ERROR] Choose 1, 2, 3, or 4.
pause
goto MENU

:REQUIRE_RUNTIMES
where node >nul 2>&1
if errorlevel 1 call :INSTALL_RUNTIME node OpenJS.NodeJS.LTS https://nodejs.org/en/download
if errorlevel 1 exit /b 1
where python >nul 2>&1
if errorlevel 1 call :INSTALL_RUNTIME python Python.Python.3.12 https://www.python.org/downloads/
if errorlevel 1 exit /b 1
set "PATH=%ProgramFiles%\nodejs;%LOCALAPPDATA%\Programs\Python\Python312;%PATH%"
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>24||(a===24&&b>=22)?0:1)"
if errorlevel 1 (
    echo [ERROR] Loam needs Node.js 24.22 or newer. Installed version:
    node --version
    echo Install a current Node.js release, then run this launcher again.
    exit /b 1
)
python -c "import sys;sys.exit(0 if sys.version_info.__ge__((3,10)) else 1)" >nul 2>&1
if errorlevel 1 (
    echo [ERROR] LocalPalace needs Python 3.10 or newer.
    python --version
    exit /b 1
)
exit /b 0

:INSTALL_RUNTIME
set "MISSING_TOOL=%~1"
set "WINGET_PACKAGE=%~2"
set "DOWNLOAD_URL=%~3"
where winget >nul 2>&1
if errorlevel 1 goto RUNTIME_MANUAL
echo [INFO] %MISSING_TOOL% is missing. Trying winget package %WINGET_PACKAGE%...
winget install --id "%WINGET_PACKAGE%" --exact --accept-source-agreements --accept-package-agreements --silent
if errorlevel 1 goto RUNTIME_MANUAL
set "PATH=%ProgramFiles%\nodejs;%LOCALAPPDATA%\Programs\Python\Python312;%PATH%"
where %MISSING_TOOL% >nul 2>&1
if errorlevel 1 goto RUNTIME_MANUAL
echo [SUCCESS] %MISSING_TOOL% installed.
exit /b 0

:RUNTIME_MANUAL
echo [WARNING] Automatic installation of %MISSING_TOOL% did not complete.
echo [INFO] Opening the official download page: %DOWNLOAD_URL%
start "" "%DOWNLOAD_URL%"
echo Install %MISSING_TOOL%, then run SENTIENT_BOOT.bat again.
pause
exit /b 1

:PREPARE_NODE_DEPENDENCIES
if not exist "%LOAM_ROOT%\node_modules\electron\dist\electron.exe" (
    echo [INFO] Installing Loam dependencies from package-lock.json...
    pushd "%LOAM_ROOT%"
    call npm install
    set "INSTALL_CODE=!errorlevel!"
    popd
    if not "!INSTALL_CODE!"=="0" exit /b 1
)
if not exist "%LOAM_ROOT%\node_modules\electron\dist\electron.exe" exit /b 1
exit /b 0

:PREPARE_PYTHON_DEPENDENCIES
if not exist "%LOCALPALACE_ROOT%\__main__.py" (
    echo [ERROR] LocalPalace project not found: %LOCALPALACE_ROOT%
    exit /b 1
)
python -c "import fastapi,uvicorn,pydantic,psutil,duckdb" >nul 2>&1
if errorlevel 1 (
    echo [INFO] Installing LocalPalace runtime dependencies from its pyproject.toml...
    python -m pip install --editable "%LOCALPALACE_ROOT%"
    if errorlevel 1 exit /b 1
)
exit /b 0

:LAUNCH
echo [INFO] Checking runtimes and Loam dependencies...
call :REQUIRE_RUNTIMES
if errorlevel 1 goto RETURN_MENU
call :PREPARE_NODE_DEPENDENCIES
if errorlevel 1 goto RETURN_MENU

if not exist "%ELECTRON_EXE%" (
    echo [ERROR] Electron executable is missing: %ELECTRON_EXE%
    echo [INFO] Choose Repair project dependencies and try again.
    goto RETURN_MENU
)
call :PREPARE_PYTHON_DEPENDENCIES
if errorlevel 1 goto RETURN_MENU
call :ENSURE_TOKEN
if errorlevel 1 goto RETURN_MENU
call :ENSURE_LOCALPALACE
if errorlevel 1 goto RETURN_MENU

echo [INFO] Checking whether Windows allows Electron to start...
"%ELECTRON_EXE%" --version
if errorlevel 1 goto ELECTRON_BLOCKED

echo [INFO] LocalPalace is ready. Starting Loam...
pushd "%LOAM_ROOT%"
call npm run dev
set "LOAM_EXIT=!errorlevel!"
popd
if not "!LOAM_EXIT!"=="0" (
    echo [WARNING] Loam exited with code !LOAM_EXIT!.
    echo [INFO] Run option 2 for diagnostics. Windows Application Control can block Electron before Loam opens.
)
goto RETURN_MENU

:ENSURE_TOKEN
if not exist "%TOKEN_FILE%" (
    echo [INFO] Creating a private LocalPalace API token...
    for /f "delims=" %%T in ('powershell -NoProfile -Command "[guid]::NewGuid().ToString()"') do set "LOCALPALACE_TOKEN=%%T"
    if not defined LOCALPALACE_TOKEN (
        echo [ERROR] Could not generate the LocalPalace API token.
        exit /b 1
    )
    > "%TOKEN_FILE%" echo !LOCALPALACE_TOKEN!
) else (
    set "LOCALPALACE_TOKEN="
    set /p LOCALPALACE_TOKEN=<"%TOKEN_FILE%"
)
if not defined LOCALPALACE_TOKEN (
    echo [ERROR] LocalPalace API token file is empty: %TOKEN_FILE%
    exit /b 1
)
exit /b 0

:ENSURE_LOCALPALACE
node -e "fetch('http://127.0.0.1:8000/health').then(async r=>{const j=await r.json().catch(()=>({}));process.exit(r.ok&&j.service==='localpalace'?0:2)}).catch(()=>process.exit(1))" >nul 2>&1
if not errorlevel 1 (
    echo [SUCCESS] LocalPalace is already healthy on 127.0.0.1:8000.
    exit /b 0
)
if errorlevel 2 (
    echo [ERROR] Port 8000 belongs to another service. Nothing was stopped.
    echo Close that service or configure LocalPalace on another port, then retry.
    exit /b 1
)
echo [INFO] Starting LocalPalace. It manages Ollama startup through its own lifecycle.
start "LocalPalace API" /min /D "%PROJECT_ROOT%" python -m localpalace web --host 127.0.0.1 --port 8000 --no-open
for /L %%I in (1,1,60) do (
    timeout /t 1 /nobreak >nul
    node -e "fetch('http://127.0.0.1:8000/health').then(async r=>{const j=await r.json().catch(()=>({}));process.exit(r.ok&&j.service==='localpalace'?0:2)}).catch(()=>process.exit(1))" >nul 2>&1
    if !errorlevel! equ 0 goto LOCALPALACE_READY
    if !errorlevel! equ 2 goto LOCALPALACE_CONFLICT
)
echo [ERROR] LocalPalace did not become healthy within 60 seconds.
echo Check Python dependencies and port 8000, then choose Diagnostics.
exit /b 1

:LOCALPALACE_CONFLICT
echo [ERROR] Another service answered on port 8000. It was left untouched.
exit /b 1

:LOCALPALACE_READY
echo [SUCCESS] LocalPalace is healthy on 127.0.0.1:8000.
exit /b 0

:ELECTRON_BLOCKED
echo.
echo [ERROR] Windows prevented Electron from starting; Loam cannot open yet.
echo If Windows reports an Application Control policy block, ask the device
echo administrator to allow this Electron executable:
echo   %ELECTRON_EXE%
echo LocalPalace is running at http://127.0.0.1:8000/ and will open in your browser.
start "" "http://127.0.0.1:8000/"
echo This launcher does not bypass Windows security policy.
goto RETURN_MENU

:DOCTOR
if not exist "%LOAM_ROOT%\scripts\sentient-doctor.cjs" (
    echo [ERROR] Diagnostics script is missing.
    goto RETURN_MENU
)
node "%LOAM_ROOT%\scripts\sentient-doctor.cjs"
set "DOCTOR_EXIT=!errorlevel!"
if /I "%ACTION%"=="doctor" goto DOCTOR_STANDALONE
goto RETURN_MENU

:DOCTOR_STANDALONE
echo.
pause
endlocal & exit /b %DOCTOR_EXIT%

:REPAIR
call :REQUIRE_RUNTIMES
if errorlevel 1 goto RETURN_MENU
echo [INFO] Reconciling Loam dependencies from package-lock.json...
pushd "%LOAM_ROOT%"
call npm install
set "REPAIR_CODE=!errorlevel!"
popd
if not "!REPAIR_CODE!"=="0" goto REPAIR_FAILED
call :PREPARE_NODE_DEPENDENCIES
if errorlevel 1 goto REPAIR_FAILED
echo [INFO] Reconciling LocalPalace dependencies from pyproject.toml...
call :PREPARE_PYTHON_DEPENDENCIES
if errorlevel 1 goto REPAIR_FAILED
echo [SUCCESS] Project dependencies are ready.
goto RETURN_MENU

:REPAIR_FAILED
echo [ERROR] Dependency repair failed. Review the messages above.
goto RETURN_MENU

:RETURN_MENU
echo.
pause
if /I "%ACTION%"=="launch" goto EXIT
if /I "%ACTION%"=="doctor" goto EXIT
if /I "%ACTION%"=="repair" goto EXIT
goto MENU

:EXIT
echo [INFO] Launcher finished.
if not defined ACTION pause
endlocal
exit /b 0
