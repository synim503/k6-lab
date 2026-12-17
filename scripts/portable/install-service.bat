@echo off
setlocal
rem Устанавливает k6-lab как службу автозапуска Windows (задача планировщика от имени SYSTEM, без лимита 72ч, перезапуск при сбое).
rem Запускать от администратора. Сначала один раз запустите start.bat и пройдите мастер настройки PostgreSQL.
set "DIR=%~dp0"
if "%DIR:~-1%"=="\" set "DIR=%DIR:~0,-1%"
cd /d "%DIR%"
net session >nul 2>&1 || (echo Запустите от имени администратора & pause & exit /b 1)
if not exist "config\k6lab.properties" (echo Сначала запустите start.bat и пройдите мастер настройки, затем повторите. & pause & exit /b 1)

set "XML=%TEMP%\k6-lab-task-%RANDOM%.xml"

rem Формируем обёрточный run-service.cmd и валидный UTF-16LE XML задачи планировщика с XML-экранированием пути через PowerShell
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; $q=[string][char]34; $nl=[Environment]::NewLine; $dir=$env:DIR; $cmdFile=Join-Path $dir 'run-service.cmd'; $cmdLines=@('@echo off','setlocal',('cd /d '+$q+'%%~dp0'+$q),('set '+$q+'JAVA=java'+$q),('if exist '+$q+'%%~dp0jre\bin\java.exe'+$q+' set '+$q+'JAVA=%%~dp0jre\bin\java.exe'+$q),('if exist '+$q+'%%~dp0fonts'+$q+' ('),('  '+$q+'%%JAVA%%'+$q+' -Djava.awt.headless=true '+$q+'-Dsun.java2d.fontpath=%%~dp0fonts'+$q+' -Xmx1g -jar '+$q+'%%~dp0k6-lab-admin.jar'+$q+' >> '+$q+'%%~dp0k6-lab.log'+$q+' 2>&1'),') else (',('  '+$q+'%%JAVA%%'+$q+' -Djava.awt.headless=true -Xmx1g -jar '+$q+'%%~dp0k6-lab-admin.jar'+$q+' >> '+$q+'%%~dp0k6-lab.log'+$q+' 2>&1'),')'); [System.IO.File]::WriteAllText($cmdFile, ($cmdLines -join $nl)+$nl, [System.Text.Encoding]::Default); $escCmd=[System.Security.SecurityElement]::Escape($cmdFile); $escDir=[System.Security.SecurityElement]::Escape($dir); $xmlLines=@(('<?xml version='+$q+'1.0'+$q+' encoding='+$q+'UTF-16'+$q+'?>'),('<Task version='+$q+'1.2'+$q+' xmlns='+$q+'http://schemas.microsoft.com/windows/2004/02/mit/task'+$q+'>'),'  <Triggers><BootTrigger><Enabled>true</Enabled></BootTrigger></Triggers>',('  <Principals><Principal id='+$q+'Author'+$q+'><UserId>S-1-5-18</UserId><RunLevel>HighestAvailable</RunLevel></Principal></Principals>'),'  <Settings>','    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>','    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>','    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>','    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>','    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>','    <Enabled>true</Enabled>','  </Settings>',('  <Actions Context='+$q+'Author'+$q+'><Exec><Command>'+$escCmd+'</Command><WorkingDirectory>'+$escDir+'</WorkingDirectory></Exec></Actions>'),'</Task>'); [System.IO.File]::WriteAllText($env:XML, ($xmlLines -join $nl)+$nl, [System.Text.Encoding]::Unicode)"
if errorlevel 1 (
  echo Не удалось сформировать XML задачи планировщика.
  del /f /q "%XML%" >nul 2>&1
  pause
  exit /b 1
)

schtasks /Create /F /TN "k6-lab" /XML "%XML%" || (del /f /q "%XML%" >nul 2>&1 & exit /b 1)
del /f /q "%XML%" >nul 2>&1
schtasks /Run /TN "k6-lab"
echo Служба k6-lab установлена и запущена (без лимита 72ч, с автоперезапуском). Лог: "%DIR%\k6-lab.log". Удаление: uninstall-service.bat
pause
