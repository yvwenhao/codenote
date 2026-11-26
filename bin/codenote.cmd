@echo off
setlocal
if defined CODENOTE_NODE (
  "%CODENOTE_NODE%" "%~dp0..\dist\cli.cjs" %*
) else (
  node "%~dp0..\dist\cli.cjs" %*
)
exit /b %errorlevel%
