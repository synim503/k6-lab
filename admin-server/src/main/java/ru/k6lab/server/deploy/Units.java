package ru.k6lab.server.deploy;

/** Тексты unit-файлов, скриптов и конфигов, которые ставятся на генератор. */
final class Units {

    static final String SERVICE_NAME = "k6-agent";
    static final String SYSTEM_USER = "k6agent";
    static final String CRON_MARK = "k6-agent-managed";
    static final String SYSCTL_FILE = "/etc/sysctl.d/99-k6.conf";

    private Units() {
    }

    /** Команда запуска агента: нативный бинарь Go (без JRE); флаг оставлен для совместимости со старыми unit-тестами. */
    static String agentCommand(String dir) {
        return agentCommand(dir, true);
    }

    static String agentCommand(String dir, boolean nativeAgent) {
        return nativeAgent ? dir + "/k6-agent --agent.home=" + dir
                : dir + "/jre/bin/java -Xmx256m -XX:+ExitOnOutOfMemoryError -jar " + dir + "/agent.jar --agent.home=" + dir;
    }

    static String systemUnit(String dir) {
        return systemUnit(dir, true);
    }

    static String systemUnit(String dir, boolean nativeAgent) {
        return """
                [Unit]
                Description=k6-lab agent
                After=network-online.target
                Wants=network-online.target

                [Service]
                Type=simple
                User=%s
                WorkingDirectory=%s
                ExecStart=%s
                Restart=always
                RestartSec=3
                SuccessExitStatus=143
                LimitNOFILE=1048576
                LimitNPROC=infinity

                [Install]
                WantedBy=multi-user.target
                """.formatted(SYSTEM_USER, dir, agentCommand(dir, nativeAgent));
    }

    static String userUnit(String dir) {
        return userUnit(dir, true);
    }

    static String userUnit(String dir, boolean nativeAgent) {
        return """
                [Unit]
                Description=k6-lab agent (user)
                After=network-online.target

                [Service]
                Type=simple
                WorkingDirectory=%s
                ExecStart=%s
                Restart=always
                RestartSec=3
                SuccessExitStatus=143
                LimitNOFILE=1048576

                [Install]
                WantedBy=default.target
                """.formatted(dir, agentCommand(dir, nativeAgent));
    }

    static String agentConfig(String serverUrl, String token, String agentId, String dir) {
        return """
                agent.server-url=%s
                agent.token=%s
                agent.agent-id=%s
                agent.home=%s
                logging.file.name=%s/logs/agent.log
                logging.logback.rollingpolicy.max-file-size=10MB
                logging.logback.rollingpolicy.max-history=5
                """.formatted(serverUrl, token, agentId, dir, dir);
    }

    /** Супервизор для пользовательского режима без systemd --user (cron или автономный daemon-loop). */
    static String ctlScript() {
        return ctlScript(true);
    }

    static String ctlScript(boolean nativeAgent) {
        String marker = nativeAgent ? "k6-agent" : "agent.jar";
        return """
                #!/bin/sh
                # Управление агентом k6-lab без root/systemd (cron или встроенный самовосстанавливающийся daemon-loop).
                DIR="$(cd "$(dirname "$0")/.." && pwd)"
                PIDFILE="$DIR/data/agent.pid"
                SUP_PIDFILE="$DIR/data/supervisor.pid"
                STOPFILE="$DIR/data/stopped"
                LOCKFILE="$DIR/data/agent.lock"
                mkdir -p "$DIR/data" "$DIR/logs"
                is_running() {
                  [ -f "$PIDFILE" ] || return 1
                  pid="$(cat "$PIDFILE" 2>/dev/null)"
                  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || return 1
                  if [ -r "/proc/$pid/cmdline" ]; then
                    tr '\\0' ' ' < "/proc/$pid/cmdline" | grep -Fq "@@MARKER@@" || return 1
                  fi
                  return 0
                }
                is_sup_running() {
                  [ -f "$SUP_PIDFILE" ] || return 1
                  spid="$(cat "$SUP_PIDFILE" 2>/dev/null)"
                  [ -n "$spid" ] && kill -0 "$spid" 2>/dev/null || return 1
                  if [ -r "/proc/$spid/cmdline" ]; then
                    tr '\\0' ' ' < "/proc/$spid/cmdline" | grep -Fq "daemon-loop" || return 1
                  fi
                  return 0
                }
                start() {
                  rm -f "$STOPFILE"
                  is_running && return 0
                  cd "$DIR" || exit 1
                  nohup @@CMD@@ </dev/null >>"$DIR/logs/agent-stderr.log" 2>&1 9>&- &
                  echo $! > "$PIDFILE"
                }
                ensure() {
                  [ -f "$STOPFILE" ] && return 0
                  start
                }
                daemon_loop() {
                  echo $$ > "$SUP_PIDFILE"
                  child=""
                  trap '[ -n "$child" ] && kill "$child" 2>/dev/null || true; rm -f "$SUP_PIDFILE"; exit 0' INT TERM EXIT
                  while [ ! -f "$STOPFILE" ]; do
                    if ! is_running; then
                      cd "$DIR" || exit 1
                      @@CMD@@ </dev/null >>"$DIR/logs/agent-stderr.log" 2>&1 &
                      child=$!
                      echo "$child" > "$PIDFILE"
                      wait "$child" 2>/dev/null || true
                      child=""
                    else
                      sleep 3
                      continue
                    fi
                    [ -f "$STOPFILE" ] && break
                    sleep 3
                  done
                }
                start_daemon() {
                  rm -f "$STOPFILE"
                  if ! is_sup_running; then
                    if command -v setsid >/dev/null 2>&1; then
                      nohup setsid "$DIR/bin/agent-ctl.sh" daemon-loop >/dev/null 2>&1 </dev/null 9>&- &
                    else
                      nohup "$DIR/bin/agent-ctl.sh" daemon-loop >/dev/null 2>&1 </dev/null 9>&- &
                    fi
                  fi
                  i=0
                  while ! is_running && [ $i -lt 6 ]; do sleep 1; i=$((i+1)); done
                }
                stop() {
                  : > "$STOPFILE"
                  if is_sup_running; then
                    spid="$(cat "$SUP_PIDFILE" 2>/dev/null)"
                    [ -n "$spid" ] && kill "$spid" 2>/dev/null
                    sleep 1
                    [ -n "$spid" ] && kill -9 "$spid" 2>/dev/null
                  fi
                  if is_running; then
                    pid="$(cat "$PIDFILE")"
                    kill "$pid" 2>/dev/null
                    i=0
                    while is_running && [ $i -lt 20 ]; do sleep 1; i=$((i+1)); done
                    is_running && kill -9 "$pid" 2>/dev/null
                  fi
                  rm -f "$PIDFILE" "$SUP_PIDFILE" "$LOCKFILE"
                }
                if [ "$1" = "daemon-loop" ]; then
                  daemon_loop
                  exit 0
                fi
                run_cmd() {
                  case "$1" in
                    start) start ;;
                    ensure) ensure ;;
                    daemon) start_daemon ;;
                    stop) stop ;;
                    restart) stop; start ;;
                    status) is_running && echo running || { echo stopped; exit 3; } ;;
                    *) echo "usage: $0 {start|stop|restart|ensure|daemon|status}"; exit 2 ;;
                  esac
                }
                case "$1" in
                  start|ensure|daemon)
                    if command -v flock >/dev/null 2>&1; then
                      ( flock -n 9 || exit 0; run_cmd "$1" ) 9>"$LOCKFILE"
                    else
                      run_cmd "$1"
                    fi
                    ;;
                  *)
                    run_cmd "$1"
                    ;;
                esac
                """.replace("@@MARKER@@", marker).replace("@@CMD@@", nativeAgent ? "\"$DIR/k6-agent\" --agent.home=\"$DIR\""
                : "\"$DIR/jre/bin/java\" -Xmx256m -XX:+ExitOnOutOfMemoryError -jar \"$DIR/agent.jar\" --agent.home=\"$DIR\"");
    }

    static String sysctl() {
        return """
                # k6-lab: тюнинг для нагрузочного генератора
                net.ipv4.ip_local_port_range = 1024 65535
                net.ipv4.ip_local_reserved_ports = 6565-6800
                net.ipv4.tcp_tw_reuse = 1
                net.core.somaxconn = 65535
                fs.file-max = 2097152
                """;
    }
}
