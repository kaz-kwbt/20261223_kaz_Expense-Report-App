@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo   経費精算書作成アプリ (Expense Report App)
echo   http://127.0.0.1:8765
echo ============================================
rem Stop any old server still holding port 8765 so the latest version always starts cleanly
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":8765" ^| findstr "LISTENING"') do (
    echo 既存の古いサーバー (PID %%a) を終了しています...
    taskkill /F /PID %%a >nul 2>&1
)
start "" http://127.0.0.1:8765
uv run uvicorn app.main:app --host 127.0.0.1 --port 8765 --reload
pause
