@echo off
chcp 65001 >nul
title 停止服务
echo 正在停止 3000 / 3001 / 3002 端口上的进程...
for %%P in (3000 3001 3002) do (
  for /f "tokens=5" %%i in ('netstat -ano ^| findstr ":%%P" ^| findstr LISTENING') do (
    echo   kill PID %%i ^(port %%P^)
    taskkill /F /PID %%i >nul 2>&1
  )
)
echo 完成。
