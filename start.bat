@echo off
setlocal
cd /d "%~dp0"
title Pulse messenger

set "CHECK64=import struct,sys; sys.exit(0 if struct.calcsize('P') == 8 and sys.version_info >= (3, 11) else 1)"

rem Prefer a 64-bit Python 3.11+: 32-bit builds have no ready-made packages and need compilers.
set "PY="
py -3-64 -c "%CHECK64%" >nul 2>nul && set "PY=py -3-64"
if not defined PY py -3 -c "%CHECK64%" >nul 2>nul && set "PY=py -3"
if not defined PY python -c "%CHECK64%" >nul 2>nul && set "PY=python"
if not defined PY (
  echo.
  echo  A 64-bit Python 3.11 or newer is required.
  echo  Your Python is missing, too old, or 32-bit ^(e.g. "Python313-32"^).
  echo  Download the "Windows installer (64-bit)" from https://www.python.org/downloads/windows/
  echo  and tick "Add python.exe to PATH" during setup. Then run start.bat again.
  echo.
  start "" https://www.python.org/downloads/windows/
  pause
  exit /b 1
)

rem A virtual environment left over from a 32-bit Python is useless: rebuild it.
if exist ".venv\Scripts\python.exe" (
  ".venv\Scripts\python.exe" -c "%CHECK64%" >nul 2>nul || (
    echo Removing the old 32-bit virtual environment...
    rmdir /s /q .venv
  )
)

if not exist ".venv\Scripts\python.exe" (
  echo [1/3] Creating virtual environment...
  %PY% -m venv .venv || goto :fail
)

rem autobahn (used by Daphne) has no prebuilt wheel for the newest Python:
rem build its pure-Python version instead of the optional C extension.
set "AUTOBAHN_USE_NVX=0"

echo [2/3] Installing dependencies...
".venv\Scripts\python.exe" -m pip install -q --disable-pip-version-check -r requirements.txt || goto :fail

echo [3/3] Preparing database...
".venv\Scripts\python.exe" manage.py migrate -v 0 || goto :fail

echo.
echo  Pulse is running:  http://localhost:8000
echo  Other devices on your Wi-Fi: http://YOUR-PC-IP:8000
echo  Keep this window open. Press Ctrl+C to stop.
echo.
start "" http://localhost:8000
".venv\Scripts\python.exe" manage.py runserver 0.0.0.0:8000
goto :eof

:fail
echo.
echo Something went wrong. See the messages above.
pause
exit /b 1
