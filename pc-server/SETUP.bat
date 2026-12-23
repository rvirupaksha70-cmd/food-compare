@echo off
echo ============================================
echo   FoodCompare PC Server - One Time Setup
echo ============================================
echo.
echo Step 1: Installing Node.js packages...
cd /d "%~dp0"
call npm install
echo.
echo Step 2: Installing browser (Chromium)...
call npx playwright install chromium
echo.
echo ============================================
echo   Setup complete!
echo   Now run START.bat to launch the server.
echo ============================================
pause
