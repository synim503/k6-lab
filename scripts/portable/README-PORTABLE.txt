k6-lab, портативная версия
==========================
1. ШТАТНАЯ УСТАНОВКА НА LINUX (работает КАК с root/sudo, ТАК И ПОЛНОСТЬЮ БЕЗ sudo):
     tar -xzf k6-lab-linux-amd64.tar.gz && cd k6-lab
     ./install.sh                           # без sudo установит в ~/k6-lab (от root — в /opt/k6-lab) и настроит автозапуск
     ./install.sh --dir /data/k6-lab        # или в любой доступный каталог без прав root
     ./install.sh --setup-host 0.0.0.0      # если мастер первого запуска открываете по сети с другого ПК
   В архиве k6-lab-linux-*.tar.gz уже встроена JRE 17 — устанавливать Java на сервер не нужно.
   Управление установленным сервером:
     ~/k6-lab/ctl.sh status | restart | stop | start | logs
     ~/k6-lab/uninstall-service.sh          # отключить автозапуск и остановить (config/ и data/ сохраняются)
   Для разового запуска в терминале без установки: ./start.sh (Linux) или start.bat (Windows).

2. ПЕРВЫЙ ЗАПУСК (PostgreSQL 16):
   Откройте http://localhost:8080 — мастер спросит адрес, имя базы, пользователя и пароль PostgreSQL, проверит
   подключение и сохранит настройки и ключ шифрования секретов в config/k6lab.properties (сохраните этот файл!).
   Подготовка базы: create user k6lab with password '...'; create database k6lab owner k6lab;

3. ГЕНЕРАТОРЫ НАГРУЗКИ (с sudo или БЕЗ sudo):
   Дистрибутивы (статический Go-агент, k6 и k6 с расширениями xk6 для linux-amd64/arm64) подхватываются из dist/ сами.
   В интерфейсе: Генераторы -> Добавить сервер:
   - Режим «Без sudo (пользовательский, в ~/k6-agent)» — штатно ставит агент под обычной SSH-учёткой без прав root/sudo
     (автоматически выбирает systemd --user, cron или встроенный самовосстанавливающийся фоновый супервизор).
   - Режим «Системный (/opt/k6-agent, systemd)» — при наличии root или sudo.

4. ПОРТЫ, HTTPS И РАСШИРЕНИЯ:
   Порты:
   - 8443 (HTTPS веб-интерфейс и встроенный MCP-сервер /mcp: сервер сам генерирует локальный Root CA и SAN-сертификат в config/tls/)
   - 8080 (HTTP веб-интерфейс и мастер первого запуска)
   - 47331 (подключение агентов с генераторов)
   Меняются флагами ./install.sh --https-port / --port / --agent-port / --tls-sans / --no-https
   или в config/env.conf (K6LAB_HTTPS_PORT, K6LAB_HTTPS_ENABLED, K6LAB_TLS_SANS, K6LAB_HTTP_PORT, K6LAB_AGENT_PORT, JAVA_OPTS, K6LAB_STORAGE_DIR).
   Расширения xk6 в сборке "full": kafka, sql (postgres, mysql), faker, mqtt, sse (k6/x/kafka, k6/x/sql, k6/x/faker, k6/x/mqtt, k6/x/sse).

5. ОБНОВЛЕНИЕ ВЕРСИИ:
   Распакуйте новый архив в любую папку и выполните ./install.sh — скрипт автоматически найдёт существующий каталог
   установки (по активному процессу, systemd, /opt/k6-lab или ~/k6-lab), остановит прежнюю версию, перенесёт config/ и data/,
   сохранит резервную копию и запустит обновлённый сервер.
   При ручной переустановке в другой каталог перенесите данные командой:
     Linux:   ./upgrade.sh /путь/к/старому/k6-lab      Windows: upgrade.bat C:\путь\к\старому\k6-lab

6. WINDOWS:
   Запуск: start.bat (нужна Java 17+). Как служба Windows (от администратора): install-service.bat / uninstall-service.bat.
