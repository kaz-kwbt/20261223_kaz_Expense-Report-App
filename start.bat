@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo   経費精算書作成アプリ (Expense Report App)
echo   http://127.0.0.1:8765
echo ============================================
start "" http://127.0.0.1:8765
uv run uvicorn app.main:app --host 127.0.0.1 --port 8765
pause
