package ru.k6lab.server.tuning;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Правила поиска узких мест генератора по {@link HostMetrics}. Каждая находка - что видно, почему мешает нагрузке и, если это
 * настройка sysctl, какое значение рекомендуется. Применять можно только параметры из {@link #KEYS}: произвольных команд нет.
 */
public final class TuningAnalyzer {

    public enum Severity { CRIT, WARN, INFO }

    /** area: cpu, memory, network, tcp, ports, limits, conntrack, system. key/current/recommended - только для настроек sysctl. */
    public record Finding(Severity severity, String area, String title, String detail, String key, String current, String recommended) {
        public boolean hasSetting() {
            return key != null && recommended != null;
        }
    }

    public record Analysis(List<Finding> findings, Map<String, String> recommended) {
    }

    /** Параметры sysctl, которые админка читает и (по кнопке) меняет. */
    public static final List<String> KEYS = List.of(
            "net.core.somaxconn", "net.core.netdev_max_backlog", "net.core.netdev_budget", "net.ipv4.tcp_max_syn_backlog",
            "net.ipv4.ip_local_port_range", "net.ipv4.ip_local_reserved_ports",
            "net.ipv4.tcp_tw_reuse", "net.ipv4.tcp_fin_timeout", "net.core.rmem_max", "net.core.wmem_max",
            "net.ipv4.tcp_rmem", "net.ipv4.tcp_wmem", "net.netfilter.nf_conntrack_max", "fs.file-max", "fs.nr_open", "vm.swappiness");

    /** Настройки не из sysctl (запись в /sys): прозрачные большие страницы и режим частоты процессора. */
    public static final String THP = "sys.thp";
    public static final String GOVERNOR = "sys.cpu_governor";
    public static final List<String> SYS_KEYS = List.of(THP, GOVERNOR);

    /** Все параметры, которые разрешено менять. */
    public static List<String> allKeys() {
        List<String> all = new ArrayList<>(KEYS);
        all.addAll(SYS_KEYS);
        return all;
    }

    private static final java.util.regex.Pattern RESERVED_PORTS =
            java.util.regex.Pattern.compile("^[0-9]+(-[0-9]+)?(,[0-9]+(-[0-9]+)?)*$");

    private static boolean hasLineBreakOrNul(String s) {
        for (int i = 0; i < s.length(); i++) {
            char ch = s.charAt(i);
            if (ch == '\n' || ch == '\r' || ch == '\0') {
                return true;
            }
        }
        return false;
    }

    /** Допустимо ли значение параметра: для sysctl - числа в разумных границах ядра Linux, для sys.* - значение из фиксированного набора. */
    public static boolean valid(String key, String value) {
        if (key == null || value == null || hasLineBreakOrNul(value)) {
            return false;
        }
        String v = value.strip().replaceAll("[ \\t]+", " ");
        if (v.isEmpty()) {
            return false;
        }
        return switch (key) {
            case THP -> List.of("always", "madvise", "never").contains(v);
            case GOVERNOR -> List.of("performance", "powersave", "schedutil", "ondemand", "conservative").contains(v);
            case "net.ipv4.ip_local_port_range" -> validPortRange(v);
            case "net.ipv4.ip_local_reserved_ports" -> validReservedPorts(v);
            case "net.ipv4.tcp_rmem", "net.ipv4.tcp_wmem" -> validTriple(v, 1024L, 1_073_741_824L);
            case "fs.file-max", "fs.nr_open" -> validSingle(v, 65_536L, 100_000_000L);
            case "net.core.somaxconn", "net.core.netdev_max_backlog", "net.ipv4.tcp_max_syn_backlog" -> validSingle(v, 128L, 16_777_216L);
            case "net.core.netdev_budget" -> validSingle(v, 64L, 1_000_000L);
            case "net.ipv4.tcp_tw_reuse" -> validSingle(v, 0L, 2L);
            case "net.ipv4.tcp_fin_timeout" -> validSingle(v, 5L, 300L);
            case "net.core.rmem_max", "net.core.wmem_max" -> validSingle(v, 65_536L, 1_073_741_824L);
            case "net.netfilter.nf_conntrack_max" -> validSingle(v, 4_096L, 67_108_864L);
            case "vm.swappiness" -> validSingle(v, 0L, 200L);
            default -> false;
        };
    }

    /**
     * Допустимо ли сохранённое исходное значение параметра для отката ({@code rollback}):
     * принимает полные диапазоны ядра Linux (включая {@code fs.file-max = Long.MAX_VALUE} и пустой
     * {@code net.ipv4.ip_local_reserved_ports}), строго отклоняя метасимволы оболочки и переводы строк.
     */
    public static boolean validForRollback(String key, String value) {
        if (key == null || value == null || hasLineBreakOrNul(value)) {
            return false;
        }
        String v = value.strip().replaceAll("[ \\t]+", " ");
        if (v.isEmpty()) {
            return "net.ipv4.ip_local_reserved_ports".equals(key);
        }
        return switch (key) {
            case THP -> List.of("always", "madvise", "never").contains(v);
            case GOVERNOR -> List.of("performance", "powersave", "schedutil", "ondemand", "conservative", "userspace").contains(v);
            case "net.ipv4.ip_local_port_range" -> validRollbackPortRange(v);
            case "net.ipv4.ip_local_reserved_ports" -> validReservedPorts(v);
            case "net.ipv4.tcp_rmem", "net.ipv4.tcp_wmem" -> validRollbackTriple(v);
            case "vm.swappiness", "net.ipv4.tcp_tw_reuse" -> validSingle(v, 0L, Integer.MAX_VALUE);
            case "fs.file-max", "fs.nr_open",
                 "net.core.somaxconn", "net.core.netdev_max_backlog", "net.core.netdev_budget",
                 "net.ipv4.tcp_max_syn_backlog", "net.ipv4.tcp_fin_timeout",
                 "net.core.rmem_max", "net.core.wmem_max", "net.netfilter.nf_conntrack_max" ->
                    validSingle(v, 1L, Long.MAX_VALUE);
            default -> false;
        };
    }

    private static boolean validSingle(String v, long min, long max) {
        if (v.isEmpty() || !v.chars().allMatch(c -> c >= '0' && c <= '9')) {
            return false;
        }
        try {
            long n = Long.parseLong(v);
            return n >= min && n <= max;
        } catch (NumberFormatException e) {
            return false;
        }
    }

    private static boolean validRollbackPortRange(String v) {
        String[] parts = v.split(" ");
        if (parts.length != 2) {
            return false;
        }
        if (!validSingle(parts[0], 1L, 65535L) || !validSingle(parts[1], 1L, 65535L)) {
            return false;
        }
        long lo = Long.parseLong(parts[0]);
        long hi = Long.parseLong(parts[1]);
        return lo <= hi;
    }

    private static boolean validRollbackTriple(String v) {
        String[] parts = v.split(" ");
        return parts.length == 3
                && validSingle(parts[0], 1L, Long.MAX_VALUE)
                && validSingle(parts[1], 1L, Long.MAX_VALUE)
                && validSingle(parts[2], 1L, Long.MAX_VALUE);
    }

    private static boolean validPortRange(String v) {
        String[] parts = v.split(" ");
        if (parts.length != 2) {
            return false;
        }
        try {
            long lo = Long.parseLong(parts[0]);
            long hi = Long.parseLong(parts[1]);
            return lo >= 1024 && hi <= 65535 && lo < hi && (hi - lo) >= 1000;
        } catch (NumberFormatException e) {
            return false;
        }
    }

    private static boolean validReservedPorts(String v) {
        if (!RESERVED_PORTS.matcher(v).matches()) {
            return false;
        }
        for (String item : v.split(",")) {
            int dash = item.indexOf('-');
            try {
                if (dash < 0) {
                    int p = Integer.parseInt(item);
                    if (p < 1 || p > 65535) return false;
                } else {
                    int a = Integer.parseInt(item.substring(0, dash));
                    int b = Integer.parseInt(item.substring(dash + 1));
                    if (a < 1 || b > 65535 || a > b) return false;
                }
            } catch (NumberFormatException e) {
                return false;
            }
        }
        return true;
    }

    private static boolean validTriple(String v, long minFirst, long maxLast) {
        String[] parts = v.split(" ");
        if (parts.length != 3) {
            return false;
        }
        try {
            long a = Long.parseLong(parts[0]);
            long b = Long.parseLong(parts[1]);
            long c = Long.parseLong(parts[2]);
            return a >= minFirst && a <= b && b <= c && c <= maxLast;
        } catch (NumberFormatException e) {
            return false;
        }
    }

    /** Короткое объяснение параметра для редактора профилей оптимизации. */
    public static String describe(String key) {
        return switch (key) {
            case "net.core.somaxconn" -> "Очередь принятых соединений";
            case "net.core.netdev_max_backlog" -> "Очередь сетевых пакетов до обработки ядром";
            case "net.core.netdev_budget" -> "Сколько пакетов ядро обрабатывает за один цикл";
            case "net.ipv4.tcp_max_syn_backlog" -> "Очередь полуоткрытых соединений";
            case "net.ipv4.ip_local_port_range" -> "Диапазон локальных портов для исходящих соединений";
            case "net.ipv4.ip_local_reserved_ports" -> "Зарезервированные порты (защита REST API k6 6565–6800 от эфемерных сокетов)";
            case "net.ipv4.tcp_tw_reuse" -> "Повторное использование TIME_WAIT (1 - включено)";
            case "net.ipv4.tcp_fin_timeout" -> "Сколько секунд порт занят после закрытия";
            case "net.core.rmem_max", "net.core.wmem_max" -> "Максимальный размер сетевого буфера, байт";
            case "net.ipv4.tcp_rmem", "net.ipv4.tcp_wmem" -> "Буфер TCP: минимум, по умолчанию, максимум";
            case "net.netfilter.nf_conntrack_max" -> "Размер таблицы отслеживания соединений";
            case "fs.file-max" -> "Системный лимит открытых файлов";
            case "fs.nr_open" -> "Потолок лимита открытых файлов процесса";
            case "vm.swappiness" -> "Склонность ядра вытеснять память в своп (меньше - реже)";
            case THP -> "Прозрачные большие страницы: always, madvise или never";
            case GOVERNOR -> "Режим частоты процессора: performance, powersave, schedutil";
            default -> "";
        };
    }

    private static final long MIB16 = 16L * 1024 * 1024;

    private TuningAnalyzer() {
    }

    public static Analysis analyze(HostMetrics m) {
        List<Finding> out = new ArrayList<>();
        cpu(m, out);
        memory(m, out);
        network(m, out);
        tcp(m, out);
        ports(m, out);
        limits(m, out);
        conntrack(m, out);
        buffers(m, out);
        system(m, out);
        if (idleHost(m)) {
            out.add(0, new Finding(Severity.INFO, "system", "Во время профилирования нагрузки почти не было",
                    "CPU занят " + f(m.cpuBusyPct) + "%, сеть около " + f((m.rxMbit == null ? 0 : m.rxMbit) + (m.txMbit == null ? 0 : m.txMbit))
                            + " Мбит/с. Узкие места видны только под нагрузкой: запускайте профилирование, пока идёт тест.", null, null, null));
        } else if (out.stream().noneMatch(x -> x.severity() != Severity.INFO)) {
            out.add(0, new Finding(Severity.INFO, "system", "Узких мест на генераторе не найдено",
                    "По измеренным показателям ограничений, которые мешали бы нагрузке, не видно.", null, null, null));
        }
        Map<String, String> rec = new LinkedHashMap<>();
        for (Finding x : out) {
            if (x.hasSetting()) {
                rec.put(x.key(), x.recommended());
            }
        }
        return new Analysis(List.copyOf(out), rec);
    }

    private static boolean idleHost(HostMetrics m) {
        double net = (m.rxMbit == null ? 0 : m.rxMbit) + (m.txMbit == null ? 0 : m.txMbit);
        return m.cpuBusyPct != null && m.cpuBusyPct < 5 && net < 5;
    }

    // ------------------------------------------------------------------ правила

    private static void cpu(HostMetrics m, List<Finding> out) {
        if (m.cpuBusyPct != null) {
            if (m.cpuBusyPct >= 90) {
                out.add(new Finding(Severity.CRIT, "cpu", "Процессор генератора почти исчерпан (" + f(m.cpuBusyPct) + "%)",
                        "Нагрузка упирается в генератор, а не в тестируемую систему: добавьте генераторы, уменьшите число VU, размер тел запросов или объём логирования в скрипте.",
                        null, null, null));
            } else if (m.cpuBusyPct >= 75) {
                out.add(new Finding(Severity.WARN, "cpu", "Высокая загрузка процессора (" + f(m.cpuBusyPct) + "%)",
                        "Запас по CPU небольшой: при росте нагрузки генератор станет узким местом и начнёт искажать время ответа.", null, null, null));
            }
        }
        if (m.cpuStealPct != null && m.cpuStealPct >= 5) {
            out.add(new Finding(Severity.WARN, "cpu", "Гипервизор забирает процессор (steal " + f(m.cpuStealPct) + "%)",
                    "Виртуальная машина не получает заявленные ядра: время ответа будет плавать. Переместите генератор на менее загруженный хост виртуализации.",
                    null, null, null));
        }
        if (m.cpuSoftirqPct != null && m.cpuSoftirqPct >= 20) {
            out.add(new Finding(Severity.WARN, "network", "Много времени уходит на сетевые прерывания (softirq " + f(m.cpuSoftirqPct) + "%)",
                    "Обработка пакетов упирается в одно-два ядра. Включите несколько очередей сетевой карты и распределение прерываний (irqbalance, RPS/RSS).",
                    null, null, null));
        }
        if (m.cpuIowaitPct != null && m.cpuIowaitPct >= 10) {
            out.add(new Finding(Severity.WARN, "system", "Ожидание диска (iowait " + f(m.cpuIowaitPct) + "%)",
                    "Генератор ждёт диск: проверьте запись логов и временных файлов во время теста.", null, null, null));
        }
    }

    private static void memory(HostMetrics m, List<Finding> out) {
        if (m.memTotalKb > 0) {
            double free = m.memAvailKb * 100.0 / m.memTotalKb;
            if (free < 10) {
                out.add(new Finding(Severity.CRIT, "memory", "Заканчивается оперативная память (свободно " + f(free) + "%)",
                        "Каждый VU k6 держит свою копию данных скрипта. Уменьшите maxVUs и размер данных в памяти скрипта либо добавьте память.", null, null, null));
            } else if (free < 20) {
                out.add(new Finding(Severity.WARN, "memory", "Мало свободной памяти (" + f(free) + "%)",
                        "При росте числа VU память генератора закончится раньше, чем нагрузка достигнет цели.", null, null, null));
            }
        }
        if (m.swapTotalKb > 0 && m.swapTotalKb - m.swapFreeKb > 0) {
            String cur = m.sysctl.get("vm.swappiness");
            boolean change = cur == null || parseLong(cur) > 10;
            out.add(setting(Severity.WARN, "memory", "Генератор использует swap",
                    "Своп на нагрузочном хосте резко увеличивает задержки. Снижение swappiness уменьшает вытеснение в своп."
                            + (change ? "" : " vm.swappiness уже равен " + cur + ": своп используется из-за нехватки памяти, уменьшите maxVUs и данные в памяти скрипта либо добавьте память."),
                    "vm.swappiness", cur, 10, change));
        }
    }

    private static void network(HostMetrics m, List<Finding> out) {
        if (m.speedMbit != null && m.speedMbit > 0 && m.rxMbit != null && m.txMbit != null) {
            double util = Math.max(m.rxMbit, m.txMbit) * 100.0 / m.speedMbit;
            if (util >= 90) {
                out.add(new Finding(Severity.CRIT, "network", "Сетевая карта насыщена (" + f(util) + "% от " + m.speedMbit + " Мбит/с)",
                        "Канал генератора исчерпан: растёт время ответа и очередь, а k6 добавляет VU. Распределите нагрузку по большему числу генераторов или уменьшите размер запросов.",
                        null, null, null));
            } else if (util >= 70) {
                out.add(new Finding(Severity.WARN, "network", "Высокая загрузка сетевой карты (" + f(util) + "% от " + m.speedMbit + " Мбит/с)",
                        "До насыщения канала остаётся небольшой запас.", null, null, null));
            }
        }
        if (m.nicErrors != null && m.nicErrors > 0 || m.nicDrops != null && m.nicDrops > 0) {
            out.add(new Finding(Severity.WARN, "network", "Сетевой интерфейс теряет пакеты",
                    "За время измерения ошибок: " + (m.nicErrors == null ? 0 : m.nicErrors) + ", отброшено: " + (m.nicDrops == null ? 0 : m.nicDrops)
                            + ". Проверьте размер кольцевых буферов карты (ethtool -g), драйвер и качество канала.", null, null, null));
        }
        if (m.softnetDropped != null && m.softnetDropped > 0) {
            String cur = m.sysctl.get("net.core.netdev_max_backlog");
            long now = cur == null ? 1000 : parseLong(cur);
            out.add(setting(Severity.CRIT, "network", "Ядро отбрасывает пакеты в очереди приёма (" + m.softnetDropped + " за окно)",
                    "Очередь сетевых пакетов переполняется раньше, чем их успевают обработать.", "net.core.netdev_max_backlog", cur,
                    Math.min(65536, Math.max(now * 2, 5000)), now < 65536));
        }
        if (m.softnetSqueezed != null && m.softnetSqueezed > 0) {
            String cur = m.sysctl.get("net.core.netdev_budget");
            long now = cur == null ? 300 : parseLong(cur);
            out.add(setting(Severity.WARN, "network", "Обработка пакетов не успевает за бюджет (time_squeeze " + m.softnetSqueezed + ")",
                    "Ядро прерывает цикл обработки пакетов по лимиту времени. Увеличение бюджета даёт ядру обработать больше пакетов за цикл; "
                            + "заодно проверьте распределение прерываний по ядрам.",
                    "net.core.netdev_budget", cur, Math.min(2400, Math.max(now * 2, 600)), now < 2400));
        }
    }

    private static void tcp(HostMetrics m, List<Finding> out) {
        long over = (m.listenOverflows == null ? 0 : m.listenOverflows) + (m.listenDrops == null ? 0 : m.listenDrops);
        if (over > 0) {
            String cur = m.sysctl.get("net.core.somaxconn");
            out.add(setting(Severity.WARN, "tcp", "Переполняется очередь входящих соединений (" + over + " за окно)",
                    "Для нагрузочного генератора это редкость: возможно, на хосте работает ещё и принимающий сервис.", "net.core.somaxconn", cur, 4096,
                    cur != null && parseLong(cur) < 4096));
            String syn = m.sysctl.get("net.ipv4.tcp_max_syn_backlog");
            if (syn != null && parseLong(syn) < 4096) {
                out.add(setting(Severity.WARN, "tcp", "Мала очередь полуоткрытых соединений", "Поднимается вместе с somaxconn.",
                        "net.ipv4.tcp_max_syn_backlog", syn, 8192, true));
            }
        }
        if (m.tcpRetransPct != null) {
            if (m.tcpRetransPct >= 5) {
                out.add(new Finding(Severity.CRIT, "tcp", "Много повторных передач TCP (" + f(m.tcpRetransPct) + "%)",
                        "Пакеты теряются на пути до тестируемой системы или на ней самой: время ответа искажено сетью, а не приложением.", null, null, null));
            } else if (m.tcpRetransPct >= 2) {
                out.add(new Finding(Severity.WARN, "tcp", "Повышенные повторные передачи TCP (" + f(m.tcpRetransPct) + "%)",
                        "Проверьте канал и нагрузку на принимающей стороне.", null, null, null));
            }
        }
    }

    private static void ports(HostMetrics m, List<Finding> out) {
        String range = m.sysctl.get("net.ipv4.ip_local_port_range");
        long lo = 32768, hi = 60999;
        if (range != null) {
            String[] r = range.split("\\s+");
            if (r.length == 2) {
                lo = parseLong(r[0]);
                hi = parseLong(r[1]);
            }
        }
        long size = Math.max(1, hi - lo + 1);
        long used = (m.tcpInUse == null ? 0 : m.tcpInUse) + (m.tcpTimeWait == null ? 0 : m.tcpTimeWait);
        double share = used * 100.0 / size;
        boolean narrow = range != null && size < 40000;
        boolean widenRange = false;
        if (share >= 50) {
            out.add(new Finding(Severity.CRIT, "ports", "Заканчиваются локальные порты (занято " + used + " из " + size + ")",
                    "Новые соединения не получат порт: появятся ошибки подключения. Расширьте диапазон портов, включите повторное использование TIME_WAIT.",
                    "net.ipv4.ip_local_port_range", range, "1024 65535"));
            widenRange = true;
        } else if (narrow) {
            out.add(new Finding(Severity.WARN, "ports", "Узкий диапазон локальных портов (" + size + ")",
                    "Один хост может открыть к одному адресу не больше соединений, чем портов в диапазоне.", "net.ipv4.ip_local_port_range", range, "1024 65535"));
            widenRange = true;
        }
        if (widenRange) {
            String curReserved = m.sysctl.get("net.ipv4.ip_local_reserved_ports");
            if (!reservedCovers(curReserved, 6565, 6800)) {
                String recReserved = (curReserved == null || curReserved.isBlank() || !validReservedPorts(curReserved.strip()))
                        ? "6565-6800"
                        : curReserved.strip() + ",6565-6800";
                out.add(new Finding(Severity.INFO, "ports", "Резервирование портов REST API k6 (6565–6800)",
                        "При расширении ip_local_port_range от 1024 резервирует порты 6565–6800, чтобы исходящие соединения не заняли порт управления k6.",
                        "net.ipv4.ip_local_reserved_ports", curReserved, recReserved));
            }
        }
        String reuse = m.sysctl.get("net.ipv4.tcp_tw_reuse");
        if ((share >= 30 || (m.tcpTimeWait != null && m.tcpTimeWait >= 5000)) && reuse != null && !reuse.equals("1")) {
            out.add(new Finding(Severity.WARN, "ports", "Много соединений в TIME_WAIT (" + (m.tcpTimeWait == null ? 0 : m.tcpTimeWait) + ")",
                    "Повторное использование TIME_WAIT для исходящих соединений освобождает порты быстрее.", "net.ipv4.tcp_tw_reuse", reuse, "1"));
            String fin = m.sysctl.get("net.ipv4.tcp_fin_timeout");
            if (fin != null && parseLong(fin) > 30) {
                out.add(new Finding(Severity.INFO, "ports", "Долгий FIN-таймаут", "Сокращает время, которое порт занят после закрытия.",
                        "net.ipv4.tcp_fin_timeout", fin, "15"));
            }
        }
    }

    private static void limits(HostMetrics m, List<Finding> out) {
        for (HostMetrics.K6Proc p : m.k6) {
            if (p.soft() < 65535) {
                out.add(new Finding(Severity.CRIT, "limits", "Мал лимит открытых файлов у k6 (pid " + p.pid() + "): " + p.soft(),
                        "Каждое соединение занимает файловый дескриптор: при нескольких сотнях VU k6 упрётся в лимит и начнёт получать ошибки. "
                                + "Задайте LimitNOFILE=1048576 для сервиса агента (systemd drop-in) и перезапустите агент.", null, null, null));
            } else if (p.soft() != Long.MAX_VALUE && p.fds() * 100.0 / p.soft() >= 70) {
                out.add(new Finding(Severity.WARN, "limits", "k6 (pid " + p.pid() + ") использует " + p.fds() + " из " + p.soft() + " файловых дескрипторов",
                        "Запас лимита заканчивается.", null, null, null));
            }
        }
        String fm = m.sysctl.get("fs.file-max");
        if (fm != null && parseLong(fm) < 500_000) {
            out.add(setting(Severity.WARN, "limits", "Мал системный лимит открытых файлов (" + fm + ")", "Ограничивает число соединений всех процессов хоста.",
                    "fs.file-max", fm, 1_048_576, true));
        }
        String no = m.sysctl.get("fs.nr_open");
        if (no != null && parseLong(no) < 1_048_576 && !m.k6.isEmpty()) {
            out.add(setting(Severity.INFO, "limits", "Потолок fs.nr_open меньше 1 048 576", "Выше него процессу нельзя поднять лимит открытых файлов.",
                    "fs.nr_open", no, 1_048_576, true));
        }
    }

    private static void conntrack(HostMetrics m, List<Finding> out) {
        if (m.conntrackMax != null && m.conntrackMax > 0 && m.conntrackCount != null) {
            double share = m.conntrackCount * 100.0 / m.conntrackMax;
            if (share >= 70) {
                out.add(setting(share >= 90 ? Severity.CRIT : Severity.WARN, "conntrack",
                        "Таблица отслеживания соединений заполнена на " + f(share) + "%",
                        "При переполнении ядро отбрасывает новые соединения (сообщение «nf_conntrack: table full»).",
                        "net.netfilter.nf_conntrack_max", String.valueOf(m.conntrackMax), m.conntrackMax * 2, true));
            }
        }
    }

    private static void buffers(HostMetrics m, List<Finding> out) {
        double net = (m.rxMbit == null ? 0 : m.rxMbit) + (m.txMbit == null ? 0 : m.txMbit);
        boolean heavy = net >= 100 || (m.speedMbit != null && m.speedMbit >= 10_000);
        if (!heavy) {
            return;
        }
        for (String k : List.of("net.core.rmem_max", "net.core.wmem_max")) {
            String cur = m.sysctl.get(k);
            if (cur != null && parseLong(cur) < MIB16) {
                out.add(setting(Severity.INFO, "network", "Малый максимум сетевого буфера (" + k + ")",
                        "На быстром канале маленькие буферы ограничивают скорость одного соединения.", k, cur, MIB16, true));
            }
        }
        for (String k : List.of("net.ipv4.tcp_rmem", "net.ipv4.tcp_wmem")) {
            String cur = m.sysctl.get(k);
            String[] p = cur == null ? new String[0] : cur.split("\\s+");
            if (p.length == 3 && parseLong(p[2]) < MIB16) {
                out.add(new Finding(Severity.INFO, "network", "Малый максимум автонастройки буфера TCP (" + k + ")",
                        "Автонастройка не вырастает до размера, нужного быстрому каналу.", k, cur, p[0] + " " + p[1] + " " + MIB16));
            }
        }
    }

    private static void system(HostMetrics m, List<Finding> out) {
        if ("always".equals(m.thp)) {
            out.add(new Finding(Severity.INFO, "system", "Включены прозрачные большие страницы (THP=always)",
                    "Могут давать задержки при росте памяти k6. Рекомендуется madvise.", THP, "always", "madvise"));
        }
        if (m.governor != null && !m.governor.equals("performance")) {
            out.add(new Finding(Severity.INFO, "system", "Режим частоты процессора: " + m.governor,
                    "Для стабильных измерений лучше performance: частота не проседает при росте нагрузки.", GOVERNOR, m.governor, "performance"));
        }
    }

    // ------------------------------------------------------------------ помощники

    /** Рекомендация числом: добавляется, только если действительно меняет значение (needsChange). */
    private static Finding setting(Severity sev, String area, String title, String detail, String key, String current, long recommended, boolean needsChange) {
        if (!needsChange) {
            return new Finding(sev, area, title, detail, null, null, null);
        }
        return new Finding(sev, area, title, detail, key, current, String.valueOf(recommended));
    }

    private static boolean reservedCovers(String raw, int reqLo, int reqHi) {
        if (raw == null || raw.isBlank()) {
            return false;
        }
        for (String item : raw.strip().split(",")) {
            String s = item.strip();
            if (s.isEmpty()) continue;
            int dash = s.indexOf('-');
            try {
                int a = dash < 0 ? Integer.parseInt(s) : Integer.parseInt(s.substring(0, dash));
                int b = dash < 0 ? a : Integer.parseInt(s.substring(dash + 1));
                if (a <= reqLo && b >= reqHi) {
                    return true;
                }
            } catch (NumberFormatException ignored) {
            }
        }
        return false;
    }

    private static long parseLong(String s) {
        try {
            return Long.parseLong(s.strip());
        } catch (NumberFormatException | NullPointerException e) {
            return 0;
        }
    }

    private static String f(Double v) {
        return v == null ? "—" : String.format(Locale.ROOT, "%.1f", v);
    }

    private static String f(double v) {
        return String.format(Locale.ROOT, "%.1f", v);
    }
}
