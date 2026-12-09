@echo off
chcp 65001 >nul
title 本地 API 聚合站 · 演示模式
cd /d "%~dp0"
node "portal\launch.mjs" --demo
if errorlevel 1 (
  echo.
  echo 启动失败：请确认已安装 Node.js 22+ 并已加入 PATH。
  pause
)
