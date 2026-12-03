@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo.
echo 忘记管理员密码时用这个重置（不需要旧密码）。
echo.
set /p NEWPW=输入新的管理员密码（至少 8 位）:
if "%NEWPW%"=="" goto end
node tools/reset-root.js "%NEWPW%"
:end
pause
