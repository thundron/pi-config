@echo off
setlocal
node "%~dp0pi-wrapper.cjs" %*
exit /b %ERRORLEVEL%
