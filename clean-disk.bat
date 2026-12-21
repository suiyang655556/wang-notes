@echo off
chcp 65001 >nul
echo 正在清理临时文件...
del /f /s /q %TEMP%\* 2>nul
del /f /s /q %windir%\Temp\* 2>nul
del /f /s /q %windir%\Prefetch\* 2>nul
echo 正在清理回收站...
PowerShell -Command "Clear-RecycleBin -Force -ErrorAction SilentlyContinue"
echo 正在清理 Windows 更新缓存...
net stop wuauserv >nul 2>&1
del /f /s /q %windir%\SoftwareDistribution\Download\* 2>nul
net start wuauserv >nul 2>&1
echo 清理完成，按任意键退出。
pause >nul
