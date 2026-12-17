@echo off
setlocal
rem k6-lab: запуск портативной версии (Windows). Нужна Java 17+ (папка jre\ рядом имеет приоритет).
cd /d "%~dp0"
set "JAVA=java"
if exist "%~dp0jre\bin\java.exe" set "JAVA=%~dp0jre\bin\java.exe"
set "EFF_JAVA_OPTS=%JAVA_OPTS%"
if not defined EFF_JAVA_OPTS set "EFF_JAVA_OPTS=-Xmx1g"
if exist "%~dp0fonts" (
  "%JAVA%" -Djava.awt.headless=true "-Dsun.java2d.fontpath=%~dp0fonts" %EFF_JAVA_OPTS% -jar "%~dp0k6-lab-admin.jar"
) else (
  "%JAVA%" -Djava.awt.headless=true %EFF_JAVA_OPTS% -jar "%~dp0k6-lab-admin.jar"
)
pause
