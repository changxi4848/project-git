@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 项目Git · 启动器
node "%~dp0launcher.js"
if errorlevel 1 pause
