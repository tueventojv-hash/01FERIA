@echo off
chcp 65001 >nul
title APP FERIA - Servidor en Ejecucion
cd /d "%~dp0"

set "PY_EXE="
if exist "%LOCALAPPDATA%\Programs\Python\Python315\python.exe" (
    set "PY_EXE=%LOCALAPPDATA%\Programs\Python\Python315\python.exe"
) else (
    for /d %%D in ("%LOCALAPPDATA%\Programs\Python\Python*") do (
        if exist "%%D\python.exe" set "PY_EXE=%%D\python.exe"
    )
)

if "%PY_EXE%"=="" (
    where python >nul 2>nul && set "PY_EXE=python"
)

if "%PY_EXE%"=="" (
    echo [ERROR] No se encontro Python instalado en este equipo.
    pause
    exit /b 1
)

echo Iniciando APP FERIA...
"%PY_EXE%" app.py --open
pause
