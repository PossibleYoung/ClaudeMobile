@echo off
chcp 65001 >nul
title Claude Code 登录
cd /d "%~dp0"
echo.
echo  这一步给命令行版 Claude Code 登录你的 Claude 账号，只需要做一次。
echo  它会在电脑浏览器里打开 Claude 的登录授权页面（走你现有的代理）。
echo.
echo  不想继续就直接关闭这个窗口。
echo.
pause
"node_modules\@anthropic-ai\claude-agent-sdk-win32-x64\claude.exe" auth login
echo.
"node_modules\@anthropic-ai\claude-agent-sdk-win32-x64\claude.exe" auth status
echo.
echo 上面显示 "loggedIn": true 就是登录成功了。按任意键关闭窗口。
pause >nul
