@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 项目Git 团队版 · 启动
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start.ps1"
if errorlevel 1 pause
