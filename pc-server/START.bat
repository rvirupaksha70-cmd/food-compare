@echo off
echo ============================================
echo   FoodCompare PC Server
echo ============================================
echo.
echo First time? Run SETUP.bat first!
echo.
cd /d "%~dp0"
node src/server.js
pause
