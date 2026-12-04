@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 项目Git · 公网访问
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\tunnel.ps1"
