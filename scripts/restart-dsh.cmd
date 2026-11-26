@echo off
setlocal
chcp 65001 >nul
set "EXE=X:\AI\deepseek\DeepSeek Harness.exe"

if not exist "%EXE%" (
  echo 找不到 DeepSeek Harness.exe: %EXE%
  pause
  exit /b 1
)

echo 正在关闭 DeepSeek Harness ...
taskkill /IM "DeepSeek Harness.exe" /F >nul 2>&1
timeout /t 2 /nobreak >nul

echo 重新启动 ...
start "" "%EXE%"
echo 完成。托盘图标右键现在应有「重启」。
timeout /t 2 /nobreak >nul
exit /b 0
