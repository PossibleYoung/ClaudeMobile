@echo off
chcp 65001 >nul
title Claude 手机版
cd /d "%~dp0"
node server.mjs
echo.
echo 服务已停止。按任意键关闭窗口。
pause >nul
