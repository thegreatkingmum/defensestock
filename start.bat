@echo off
setlocal
cd /d "%~dp0"

echo.
echo  Starting Defence Watch...
echo.

where python >nul 2>nul
if %errorlevel%==0 (
    python server.py
    goto :done
)

where py >nul 2>nul
if %errorlevel%==0 (
    py server.py
    goto :done
)

echo  Python 3 was not found on this machine.
echo  Install it from https://www.python.org/downloads/ and run this file again.
echo.
pause

:done
endlocal
