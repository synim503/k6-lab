@echo off
setlocal
rem Удаляет задачу автозапуска и останавливает экземпляр k6-lab текущего каталога (данные и настройки не трогает). Запускать от администратора.
set "DIR=%~dp0"
if "%DIR:~-1%"=="\" set "DIR=%DIR:~0,-1%"
net session >nul 2>&1 || (echo Запустите от имени администратора & pause & exit /b 1)
powershell -NoProfile -ExecutionPolicy Bypass -Command "$dir = [System.IO.Path]::GetFullPath($env:DIR).TrimEnd('\'); try { $rawXml = schtasks /Query /TN 'k6-lab' /XML 2>$null; if ($LASTEXITCODE -eq 0 -and $rawXml) { $xml = [xml]$rawXml; $wd = [string]$xml.Task.Actions.Exec.WorkingDirectory; $cmd = [string]$xml.Task.Actions.Exec.Command; if (($wd -and [System.IO.Path]::GetFullPath($wd).TrimEnd('\') -ieq $dir) -or ($cmd -and $cmd.StartsWith($dir + '\', [System.StringComparison]::OrdinalIgnoreCase))) { schtasks /End /TN 'k6-lab' >$null 2>&1; schtasks /Delete /F /TN 'k6-lab' | Out-Null } } } catch {}; $jarTarget = ($dir + '\k6-lab-admin.jar').ToLowerInvariant(); Get-CimInstance Win32_Process -Filter \"Name='java.exe'\" | Where-Object { $cl = [string]$_.CommandLine; $cl -and ($cl.ToLowerInvariant().Contains($jarTarget) -or ($cl.ToLowerInvariant().Contains('k6-lab-admin.jar') -and $_.ExecutablePath -and $_.ExecutablePath.StartsWith($dir + '\', [System.StringComparison]::OrdinalIgnoreCase))) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1
echo Служба k6-lab для "%DIR%" остановлена и удалена.
pause
