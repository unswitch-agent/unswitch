@echo off
if /i "%~1"=="send" goto send
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0unswitch.ps1" %*
exit /b %ERRORLEVEL%

:send
rem Without PowerShell in between, text from another command arrives as it is.
if not exist "%~dp0Unswitch.exe" echo Repair the Windows launcher to use this command. 1>&2 & exit /b 1
"%~dp0Unswitch.exe" --command %*
if %ERRORLEVEL%==64 echo Usage: unswitch send [--skill ID] [--choose] [--text] -- FILES 1>&2
if %ERRORLEVEL%==69 echo Unswitch did not answer. Open it and try again. 1>&2
exit /b %ERRORLEVEL%
