package ru.k6lab.server.run;

import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.context.event.EventListener;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import ru.k6lab.core.k6config.ConfigInput;
import ru.k6lab.core.profile.StepWindow;
import ru.k6lab.core.protocol.Message;
import ru.k6lab.core.protocol.Messages;
import ru.k6lab.core.runstate.RunStatus;
import ru.k6lab.server.agent.AgentEventListener;
import ru.k6lab.server.agent.AgentLifecycleEvents;
import ru.k6lab.server.agent.AgentSession;
import ru.k6lab.server.agent.AgentSessionRegistry;
import ru.k6lab.server.common.Hashes;
import ru.k6lab.server.generator.Generator;
import ru.k6lab.server.secret.SecretService;
import ru.k6lab.server.settings.SettingsService;

import java.net.URI;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

/**
 * Исполнение run: PREPARE всем генераторам -> ожидание PREPARED (таймаут) -> проверка часов (расхождение > 500 мс
 * блокирует запуск) -> START с общим start_at = now + 10 с -> RUNNING -> EXIT всех -> FINISHED/FAILED/ABORTED.
 * Отвал генератора = DEGRADED + failure policy. Состояние восстанавливается из БД и сверкой с агентами после рестарта.
 * Управление тестами - только через WebSocket агентов (SSH тут не участвует).
 */
@Service
public class RunOrchestrator implements AgentEventListener {

    private static final Logger log = LoggerFactory.getLogger(RunOrchestrator.class);
    public static final long START_DELAY_MS = 10_000;
    public static final long MAX_CLOCK_SKEW_MS = 500;
    private static final long PERSIST_EVERY_MS = 10_000;
    private static final long PENDING_CMD_TTL_MS = 5 * 60_000L;

    /** Сколько ждать вернувшегося генератора после планового окончания теста, прежде чем объявить его потерянным. */
    @org.springframework.beans.factory.annotation.Value("${k6lab.run.lost-grace-sec:180}")
    private long lostGraceSec;

    /** Состояние генератора в run (в памяти; ключевые поля дублируются в run_generator). */
    static final class GenCtx {
        long rgId;
        long genId;
        String name;
        int index;
        RunGenerator.Status status;
        Integer exitCode;
        long vus;
        long vusMax;
        long iterations;
        long dropped;
        String k6Status = "";
        long lastPersist;
        boolean offline;
        Instant offlineSince;
        boolean exitSeen;
        boolean startSent;
    }

    static final class Ctx {
        long runId;
        String scriptName;
        volatile RunStatus status;
        Run.FailurePolicy policy;
        int gracefulStopSec;
        int totalSec;
        boolean externallyControlled;
        boolean startSent;
        /** Все генераторы готовы, идёт проверка часов перед START (в отдельном потоке). */
        boolean starting;
        boolean stopRequested;
        boolean abortRequested;
        boolean finalized;
        String stopReason;
        Instant plannedStart;
        /** Шкала запуска привязана к реальному началу нагрузки (определено по данным Prometheus). */
        volatile boolean anchored;
        Instant stopRequestedAt;
        final Map<Long, GenCtx> gens = new LinkedHashMap<>();
        volatile List<LiveGen> liveGenSnapshot = List.of();
        final Map<String, Double> liveOpRates = new LinkedHashMap<>();
        boolean liveCustomMix;
        boolean liveStepsModified;
        int lastTargetVus;
        boolean softPaused;
        ScheduledFuture<?> prepareTimeout;
        ScheduledFuture<?> startTimer;
        ScheduledFuture<?> escalation;
        final ArrayDeque<OutboundCmd> outboundQueue = new ArrayDeque<>();
        final Object sendLock = new Object();
    }

    private record CmdRef(long runId, long generatorId, String kind, long sentAtMs) {
        CmdRef(long runId, long generatorId, String kind) {
            this(runId, generatorId, kind, System.currentTimeMillis());
        }
    }

    private record OutboundCmd(AgentSession session, long runId, long generatorId, String generatorName,
                               String cmdId, String kind, Message message, boolean quiet) {
    }

    private final RunService runService;
    private final RunReservation reservation;
    private final RunArtifactService artifacts;
    private final AgentSessionRegistry registry;
    private final RunLogService logs;
    private final RunEventBroadcaster broadcaster;
    private final SettingsService settings;
    private final ru.k6lab.server.metrics.MetricNamesService metricNames;
    private final SecretService secrets;
    private final ApplicationEventPublisher publisher;

    private final Map<Long, Ctx> contexts = new ConcurrentHashMap<>();
    private final Object[] recoveryLocks = createLockStrip(64);
    private final Map<String, CmdRef> pendingCmds = new ConcurrentHashMap<>();
    private final ScheduledExecutorService scheduler = Executors.newScheduledThreadPool(4, r -> {
        Thread t = new Thread(r, "run-orchestrator");
        t.setDaemon(true);
        return t;
    });
    private final java.util.concurrent.ExecutorService clockPool = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "run-clock-sync");
        t.setDaemon(true);
        return t;
    });

    public RunOrchestrator(RunService runService, RunReservation reservation, RunArtifactService artifacts,
                           AgentSessionRegistry registry, RunLogService logs, RunEventBroadcaster broadcaster,
                           SettingsService settings, SecretService secrets, ApplicationEventPublisher publisher,
                           ru.k6lab.server.metrics.MetricNamesService metricNames) {
        this.metricNames = metricNames;
        this.runService = runService;
        this.reservation = reservation;
        this.artifacts = artifacts;
        this.registry = registry;
        this.logs = logs;
        this.broadcaster = broadcaster;
        this.settings = settings;
        this.secrets = secrets;
        this.publisher = publisher;
    }

    private static Object[] createLockStrip(int size) {
        Object[] locks = new Object[size];
        for (int i = 0; i < size; i++) {
            locks[i] = new Object();
        }
        return locks;
    }

    private Object recoveryLockFor(long runId) {
        return recoveryLocks[Long.hashCode(runId) & (recoveryLocks.length - 1)];
    }

    @PreDestroy
    void shutdown() {
        scheduler.shutdownNow();
        clockPool.shutdownNow();
    }

    /** Результат завершения run - для анализа результатов и отчётов. */
    public record RunFinished(long runId, RunStatus status) {
    }

    // ================================================================== запуск

    /** Начало исполнения захваченного run (статус уже PREPARING). */
    public void begin(Long runId) {
        Run run = runService.get(runId);
        if (run.getStatus().isTerminal()) {
            return;
        }
        RunSnapshot snap = runService.snapshot(run);
        List<RunGenerator> gens = runService.generatorsOf(runId);
        for (RunGenerator rg : gens) {
            if (rg.getGeneratorId() == null) {
                failQuietly(runId, "Генератор " + rg.getGeneratorName() + " был удалён до старта запуска");
                return;
            }
        }
        Map<String, String> secretValues;
        RunArtifactService.Artifact artifact;
        try {
            secretValues = secrets.resolve(SecretService.referencedNames(snap.env()));
            artifact = artifacts.forVersion(runService.versionOf(run));
        } catch (Exception e) {
            log.error("Run {}: не удалось подготовить секреты или артефакт версии", runId, e);
            failQuietly(runId, "Не удалось подготовить запуск: " + e.getMessage());
            return;
        }

        Ctx ctx = newCtx(run, snap);
        for (RunGenerator rg : gens) {
            ctx.gens.put(rg.getGeneratorId(), genCtx(rg));
        }
        refreshLiveSnapshot(ctx);

        boolean publishPreparing = false;
        List<Runnable> postLock = new ArrayList<>(2);
        // Захватываем монитор ctx ДО публикации в contexts, чтобы stop/abort/onEvent не вклинились до PREPARE
        synchronized (ctx) {
            contexts.put(runId, ctx);
            List<Runnable> prev = pushAfterCtxLock(postLock);
            MDC.put("run_id", String.valueOf(runId));
            try {
                if (ctx.finalized || runService.get(runId).getStatus().isTerminal()) {
                    contexts.remove(runId, ctx);
                    reservation.releaseRun(runId);
                    return;
                }
                logs.addSystem(runId, "INFO", "Run " + runId + ": подготовка на " + ctx.gens.size() + " генераторах");
                for (RunGenerator rg : gens) {
                    enqueueOutbound(ctx, buildPrepareCmd(ctx, run, snap, rg, artifact, secretValues));
                }
                refreshLiveSnapshot(ctx);
                if (!ctx.finalized) {
                    ctx.prepareTimeout = scheduler.schedule(() -> onPrepareTimeout(runId), run.getPrepareTimeoutSec(), TimeUnit.SECONDS);
                }
            } catch (Exception e) {
                log.error("Run {}: не удалось подготовить команду PREPARE", runId, e);
                fail(ctx, "Не удалось подготовить запуск: " + e.getMessage());
            } finally {
                MDC.remove("run_id");
                popAfterCtxLock(prev);
            }
            publishPreparing = !ctx.finalized;
        }
        runPostLock(postLock);
        if (publishPreparing) {
            broadcaster.publishStatus(runId, RunStatus.PREPARING.name());
        }
        drainOutbound(ctx);
    }

    private Ctx newCtx(Run run, RunSnapshot snap) {
        Ctx ctx = new Ctx();
        ctx.runId = run.getId();
        ctx.scriptName = run.getScriptName();
        ctx.status = run.getStatus();
        ctx.policy = run.getFailurePolicy();
        // плановый конец - по самому долгому сценарию конфига k6, а не только по профилю: у constant-vus, stages, startTime и т.п. своя длительность,
        // иначе сторож принял бы нормально идущий тест за зависший и прервал его
        var span = ru.k6lab.core.k6config.ConfigDuration.of(run.getK6Config());
        ctx.gracefulStopSec = (int) Math.max(snap.gracefulStopSec(), span.gracefulStopSec());
        ctx.totalSec = (int) Math.max(snap.steps().stream().mapToInt(s -> s.rampSec() + s.holdSec()).sum(), span.totalSec());
        ctx.externallyControlled = RunService.hasExecutor(run.getK6Config(), "externally-controlled");
        ctx.lastTargetVus = (int) initialExternallyControlledVus(run.getK6Config());
        ctx.plannedStart = run.getPlannedStartAt();
        ctx.anchored = run.getInitSec() != null;
        ctx.startSent = run.getPlannedStartAt() != null;
        ctx.stopRequested = run.getStatus() == RunStatus.STOPPING;
        ctx.stopReason = run.getStopReason();
        return ctx;
    }

    private GenCtx genCtx(RunGenerator rg) {
        GenCtx g = new GenCtx();
        g.rgId = rg.getId();
        g.genId = rg.getGeneratorId() != null ? rg.getGeneratorId() : -rg.getId();
        g.name = rg.getGeneratorName();
        g.index = rg.getSeqIndex();
        g.status = rg.getStatus();
        g.exitCode = rg.getExitCode();
        g.vus = rg.getLastVus() == null ? 0 : rg.getLastVus();
        g.iterations = rg.getLastIterations() == null ? 0 : rg.getLastIterations();
        g.dropped = rg.getLastDropped() == null ? 0 : rg.getLastDropped();
        return g;
    }

    private static void refreshLiveSnapshot(Ctx ctx) {
        List<LiveGen> snap = new ArrayList<>(ctx.gens.size());
        for (GenCtx g : ctx.gens.values()) {
            String k6St = ctx.softPaused && "running".equalsIgnoreCase(g.k6Status) ? "paused" : g.k6Status;
            snap.add(new LiveGen(g.genId, g.name, g.status.name(), g.vus, g.vusMax, g.iterations, g.dropped, k6St, g.offline));
        }
        ctx.liveGenSnapshot = List.copyOf(snap);
    }

    private record StrippedUnsent(Set<Long> prepareGenerators, Set<Long> startGenerators) {
    }

    /** Добавляет исходящую команду в FIFO-очередь контекста (вызывается внутри synchronized (ctx)). */
    private static void enqueueOutbound(Ctx ctx, OutboundCmd cmd) {
        if (cmd == null || cmd.session() == null) {
            return;
        }
        synchronized (ctx.outboundQueue) {
            ctx.outboundQueue.addLast(cmd);
        }
    }

    private static void enqueueAllOutbound(Ctx ctx, List<OutboundCmd> cmds) {
        if (cmds == null || cmds.isEmpty()) {
            return;
        }
        synchronized (ctx.outboundQueue) {
            for (OutboundCmd cmd : cmds) {
                if (cmd != null && cmd.session() != null) {
                    ctx.outboundQueue.addLast(cmd);
                }
            }
        }
    }

    /**
     * Удаляет ещё не отправленные в сокет команды PREPARE / START / управления при остановке или аварии run
     * (вызывается внутри synchronized (ctx)). Возвращает генераторы, чей PREPARE или START был снят до отправки.
     */
    private static StrippedUnsent stripUnsentOnCancelOrStop(Ctx ctx) {
        Set<Long> unsentPrepare = new HashSet<>();
        Set<Long> unsentStart = new HashSet<>();
        synchronized (ctx.outboundQueue) {
            var it = ctx.outboundQueue.iterator();
            while (it.hasNext()) {
                OutboundCmd cmd = it.next();
                String kind = cmd.kind();
                if ("PREPARE".equals(kind)) {
                    unsentPrepare.add(cmd.generatorId());
                    it.remove();
                } else if ("START".equals(kind)) {
                    unsentStart.add(cmd.generatorId());
                    it.remove();
                } else if ("PAUSE".equals(kind) || "RESUME".equals(kind)
                        || "SCALE_VUS".equals(kind) || "LIVE_PLAN".equals(kind)) {
                    it.remove();
                }
            }
        }
        for (Long gid : unsentStart) {
            GenCtx g = ctx.gens.get(gid);
            if (g != null) {
                g.startSent = false;
            }
        }
        return new StrippedUnsent(unsentPrepare, unsentStart);
    }

    /**
     * Выгружает FIFO-очередь исходящих команд контекста в порядке переходов состояния.
     * Строгий порядок мониторов: НИКОГДА не захватывать synchronized (ctx) внутри synchronized (ctx.sendLock).
     */
    private void drainOutbound(Ctx ctx) {
        drainOutboundInternal(ctx, null);
    }

    private int drainOutboundControl(Ctx ctx, Set<OutboundCmd> trackedBatch) {
        return drainOutboundInternal(ctx, trackedBatch);
    }

    private int drainOutboundInternal(Ctx ctx, Set<OutboundCmd> trackedBatch) {
        if (ctx == null) {
            return 0;
        }
        int sent = 0;
        RuntimeException lastControlErr = null;
        OutboundCmd failedLifecycleCmd = null;
        RuntimeException failedLifecycleErr = null;
        synchronized (ctx.sendLock) {
            while (true) {
                OutboundCmd cmd;
                synchronized (ctx.outboundQueue) {
                    cmd = ctx.outboundQueue.pollFirst();
                }
                if (cmd == null) {
                    break;
                }
                try {
                    dispatchOutbound(cmd);
                    if (trackedBatch != null && trackedBatch.contains(cmd)) {
                        sent++;
                    }
                } catch (RuntimeException e) {
                    if ("PREPARE".equals(cmd.kind()) || "START".equals(cmd.kind())) {
                        failedLifecycleCmd = cmd;
                        failedLifecycleErr = e;
                        break;
                    }
                    if (trackedBatch != null && trackedBatch.contains(cmd)) {
                        lastControlErr = e;
                    }
                    log.warn("Run {}: не удалось отправить {} генератору {}: {}",
                            cmd.runId(), cmd.kind(), cmd.generatorName(), e.getMessage());
                }
            }
        }
        if (failedLifecycleCmd != null) {
            String msg = "PREPARE".equals(failedLifecycleCmd.kind())
                    ? "Не удалось подготовить запуск на " + failedLifecycleCmd.generatorName() + ": " + failedLifecycleErr.getMessage()
                    : "Не удалось отправить START генератору " + failedLifecycleCmd.generatorName() + ": " + failedLifecycleErr.getMessage();
            log.error("Run {}: {}", ctx.runId, msg, failedLifecycleErr);
            List<Runnable> failPost = new ArrayList<>(2);
            synchronized (ctx) {
                List<Runnable> prev = pushAfterCtxLock(failPost);
                try {
                    fail(ctx, msg);
                } finally {
                    popAfterCtxLock(prev);
                }
            }
            runPostLock(failPost);
        }
        if (trackedBatch != null && sent == 0 && lastControlErr != null) {
            throw lastControlErr;
        }
        return sent;
    }

    private void dispatchOutbound(OutboundCmd cmd) {
        if (cmd == null || cmd.session() == null) {
            return;
        }
        pendingCmds.put(cmd.cmdId(), new CmdRef(cmd.runId(), cmd.generatorId(), cmd.kind()));
        try {
            cmd.session().send(cmd.message());
        } catch (RuntimeException e) {
            pendingCmds.remove(cmd.cmdId());
            if (cmd.quiet()) {
                log.debug("{} не отправлен генератору {}: {}", cmd.kind(), cmd.generatorId(), e.getMessage());
                return;
            }
            throw e;
        }
    }

    private OutboundCmd buildQuietCmd(long generatorId, String generatorName, long runId, String kind) {
        if (generatorId <= 0) {
            return null;
        }
        AgentSession session = registry.getReady(generatorId).orElse(null);
        if (session == null) {
            return null;
        }
        String cmdId = UUID.randomUUID().toString();
        String rid = String.valueOf(runId);
        Message m = switch (kind) {
            case "STOP" -> new Messages.Stop(cmdId, rid);
            case "ABORT" -> new Messages.Abort(cmdId, rid);
            default -> new Messages.CancelPrepare(cmdId, rid);
        };
        return new OutboundCmd(session, runId, generatorId, generatorName, cmdId, kind, m, true);
    }

    private OutboundCmd buildPrepareCmd(Ctx ctx, Run run, RunSnapshot snap, RunGenerator rg, RunArtifactService.Artifact artifact,
                                        Map<String, String> secretValues) {
        if (rg.getGeneratorId() == null) {
            throw new IllegalStateException("Генератор " + rg.getGeneratorName() + " не найден");
        }
        Generator gen = runService.generator(rg.getGeneratorId());
        if (gen == null) {
            throw new IllegalStateException("Генератор " + rg.getGeneratorName() + " удалён");
        }
        AgentSession session = registry.getReady(rg.getGeneratorId()).orElseThrow(
                () -> new IllegalStateException("Генератор " + rg.getGeneratorName() + " не подключён"));
        String token = Hashes.randomToken();
        runService.updateGenerator(rg.getId(), g -> {
            g.setArtifactTokenHash(Hashes.sha256Hex(token));
            g.setStatus(RunGenerator.Status.PREPARING);
        });
        ctx.gens.get(rg.getGeneratorId()).status = RunGenerator.Status.PREPARING;

        Map<String, String> tags = new LinkedHashMap<>();
        tags.put("test_run_id", String.valueOf(run.getId()));
        tags.put("generator", rg.getGeneratorName());
        tags.put("test_script", run.getScriptName());
        List<Messages.DataRule> rules = snap.dataFiles().stream()
                .map(d -> new Messages.DataRule(d.path(), d.mode(), d.hasHeader())).toList();
        SettingsService.Prometheus prom = settings.prometheus();
        Messages.PrometheusParams promParams = prom.configured()
                ? new Messages.PrometheusParams(prom.rwUrl(), prom.authHeaders(), settings.pushIntervalSec() + "s", true,
                        settings.classicHistograms(), settings.onlyNeededHistograms() ? keptHistogramsForPrepare() : List.of(),
                        allowedMetrics()) : null;
        String cmdId = UUID.randomUUID().toString();
        Messages.Prepare msg = new Messages.Prepare(cmdId, String.valueOf(run.getId()), artifactUrl(gen.getServerUrl(), run.getId(), token),
                artifact.sha256(), run.getK6Config(), snap.env(), secretValues, rg.segment(), snap.segmentSequence(),
                tags, rules, promParams, rg.getK6ApiPort(), ConfigInput.SYSTEM_TAGS,
                RunService.livePlan(run) != null ? ru.k6lab.core.k6config.LiveControlPlan.ENTRYPOINT : snap.script().entrypoint(),
                settings.logLinesPerSecond(), K6Flag.args(run.getRequest() == null ? null
                        : run.getRequest().get("k6Flags") instanceof List<?> l ? l : null));
        return new OutboundCmd(session, run.getId(), rg.getGeneratorId(), rg.getGeneratorName(), cmdId, "PREPARE", msg, false);
    }

    /**
     * Белый список метрик для агента: пусто - отправлять всё; иначе метрики из настройки плюс те, на которых строятся SLA и графики
     * админки (их нельзя отсечь, иначе запуск перестанет считаться).
     */
    public List<String> allowedMetrics() {
        List<String> user = settings.allowMetrics();
        if (user.isEmpty()) {
            return List.of();
        }
        List<String> all = new java.util.ArrayList<>(essentialMetrics());
        all.addAll(user);
        return all.stream().distinct().toList();
    }

    /** Имена метрик, нужные самой админке; в белый список они добавляются автоматически. */
    public List<String> essentialMetrics() {
        ru.k6lab.core.prom.PromQueries.Names n = metricNames.names();
        return java.util.stream.Stream.of(n.opDuration(), n.iterationDuration(), n.httpReqDuration(), n.iterations(), n.dropped(), n.opCount(), n.opErrors(),
                n.httpReqFailed(), n.checks(), n.vus(), n.vusMax()).distinct().toList();
    }

    /**
     * Гистограммы, которые нужны админке (перцентили SLA) плюс общая http_req_duration для Grafana. Остальные HTTP-гистограммы k6
     * (blocked, connecting, tls, sending, waiting, receiving) агент не отправляет: каждая даёт ~170 серий на набор меток.
     */
    public List<String> keptHistograms() {
        ru.k6lab.core.prom.PromQueries.Names n = metricNames.names();
        return java.util.stream.Stream.of(n.opDuration(), n.iterationDuration(), n.httpReqDuration()).distinct().toList();
    }

    private List<String> keptHistogramsForPrepare() {
        List<String> base = new ArrayList<>(keptHistograms());
        for (String pat : settings.allowMetrics()) {
            if (pat != null && !pat.isBlank() && !pat.contains("*") && !pat.contains("?")) {
                base.add(pat.strip());
            }
        }
        return base.stream().distinct().toList();
    }

    /** ws://host:port[/prefix]/agent/ws -> http://host:port[/prefix]/agent/artifact/{run}/{token} (поддерживает `_` в Docker-хостах и IPv6). */
    static String artifactUrl(String serverUrl, long runId, String token) {
        if (serverUrl == null || serverUrl.isBlank()) {
            throw new IllegalArgumentException("Не задан serverUrl генератора");
        }
        URI u = URI.create(serverUrl.trim());
        String rawScheme = u.getScheme() == null ? "ws" : u.getScheme().toLowerCase(java.util.Locale.ROOT);
        String scheme = ("wss".equals(rawScheme) || "https".equals(rawScheme)) ? "https" : "http";
        String authority = u.getRawAuthority();
        if (authority == null || authority.isBlank()) {
            throw new IllegalArgumentException("Некорректный serverUrl генератора: " + serverUrl);
        }
        int atIdx = authority.lastIndexOf('@');
        String hostPort = atIdx >= 0 ? authority.substring(atIdx + 1) : authority;
        boolean hasPort;
        if (hostPort.startsWith("[")) {
            int closeBracket = hostPort.indexOf(']');
            hasPort = closeBracket > 0 && closeBracket + 1 < hostPort.length() && hostPort.charAt(closeBracket + 1) == ':';
        } else {
            int colon = hostPort.lastIndexOf(':');
            hasPort = colon > 0 && colon == hostPort.indexOf(':');
        }
        if (!hasPort) {
            hostPort = hostPort + ("https".equals(scheme) ? ":443" : ":80");
        }
        String rawPath = u.getRawPath() == null ? "" : u.getRawPath();
        String prefix = "";
        int wsIdx = rawPath.indexOf("/agent/ws");
        if (wsIdx > 0) {
            prefix = rawPath.substring(0, wsIdx);
        } else if (!rawPath.isEmpty() && !"/".equals(rawPath) && !rawPath.startsWith("/agent/")) {
            prefix = rawPath.endsWith("/") ? rawPath.substring(0, rawPath.length() - 1) : rawPath;
        }
        return scheme + "://" + hostPort + prefix + "/agent/artifact/" + runId + "/" + token;
    }

    private void onPrepareTimeout(long runId) {
        Ctx ctx = contexts.get(runId);
        if (ctx == null) {
            return;
        }
        List<Runnable> postLock = new ArrayList<>(2);
        synchronized (ctx) {
            if (ctx.finalized || ctx.startSent) {
                return;
            }
            List<Runnable> prev = pushAfterCtxLock(postLock);
            try {
                List<String> waiting = ctx.gens.values().stream().filter(g -> g.status != RunGenerator.Status.PREPARED)
                        .map(g -> g.name).toList();
                fail(ctx, "Таймаут подготовки: не ответили генераторы " + String.join(", ", waiting));
            } finally {
                popAfterCtxLock(prev);
            }
        }
        runPostLock(postLock);
    }

    // ================================================================== события агентов

    @Override
    public void onEvent(long generatorId, Message message) {
        try {
            if (message instanceof Messages.CmdAck a) {
                onCmdAck(generatorId, a);
            } else if (message instanceof Messages.Prepared p) {
                withCtx(p.runId(), generatorId, (ctx, g) -> onPrepared(ctx, g));
            } else if (message instanceof Messages.PrepareFailed f) {
                withCtx(f.runId(), generatorId, (ctx, g) -> onPrepareFailed(ctx, g, f.reason()));
            } else if (message instanceof Messages.Status s) {
                withCtx(s.runId(), generatorId, (ctx, g) -> onAgentStatus(ctx, g, s));
            } else if (message instanceof Messages.K6Status k) {
                withCtx(k.runId(), generatorId, (ctx, g) -> onK6Status(ctx, g, k));
            } else if (message instanceof Messages.LogBatch b) {
                withCtx(b.runId(), generatorId, (ctx, g) -> onLogBatch(ctx, g, b));
            } else if (message instanceof Messages.Summary s) {
                withCtx(s.runId(), generatorId, (ctx, g) -> onSummary(ctx, g, s));
            } else if (message instanceof Messages.Exit e) {
                withCtx(e.runId(), generatorId, (ctx, g) -> onExit(ctx, g, e));
            }
        } catch (RuntimeException e) {
            log.error("Ошибка обработки события {} от генератора {}", message.getClass().getSimpleName(), generatorId, e);
        }
    }

    private interface GenAction {
        void apply(Ctx ctx, GenCtx gen);
    }

    private static final ThreadLocal<List<Runnable>> AFTER_CTX_LOCK = new ThreadLocal<>();

    private void deferAfterCtxLock(Runnable action) {
        List<Runnable> deferred = AFTER_CTX_LOCK.get();
        if (deferred != null) {
            deferred.add(action);
        } else {
            action.run();
        }
    }

    private static List<Runnable> pushAfterCtxLock(List<Runnable> postLock) {
        List<Runnable> prev = AFTER_CTX_LOCK.get();
        AFTER_CTX_LOCK.set(postLock);
        return prev;
    }

    private static void popAfterCtxLock(List<Runnable> prev) {
        if (prev != null) {
            AFTER_CTX_LOCK.set(prev);
        } else {
            AFTER_CTX_LOCK.remove();
        }
    }

    private static void runPostLock(List<Runnable> postLock) {
        for (Runnable r : postLock) {
            r.run();
        }
    }

    private void deferPublishStatus(long runId, String status) {
        deferAfterCtxLock(() -> broadcaster.publishStatus(runId, status));
    }

    private void deferPublishLog(long runId, List<RunEventBroadcaster.Line> lines) {
        deferAfterCtxLock(() -> broadcaster.publishLog(runId, lines));
    }

    private void withCtx(String runIdText, long generatorId, GenAction action) {
        long runId;
        try {
            runId = Long.parseLong(runIdText);
        } catch (NumberFormatException e) {
            return;
        }
        Ctx ctx = contexts.get(runId);
        if (ctx == null) {
            ctx = recoverContext(runId);
        }
        if (ctx == null) {
            return;
        }
        GenCtx gen = ctx.gens.get(generatorId);
        if (gen == null) {
            return;
        }
        List<Runnable> postLock = new ArrayList<>(2);
        synchronized (ctx) {
            if (ctx.finalized) {
                return;
            }
            List<Runnable> prev = AFTER_CTX_LOCK.get();
            AFTER_CTX_LOCK.set(postLock);
            MDC.put("run_id", String.valueOf(runId));
            try {
                action.apply(ctx, gen);
            } finally {
                MDC.remove("run_id");
                if (prev != null) {
                    AFTER_CTX_LOCK.set(prev);
                } else {
                    AFTER_CTX_LOCK.remove();
                }
            }
        }
        for (Runnable r : postLock) {
            r.run();
        }
    }

    private void onCmdAck(long generatorId, Messages.CmdAck ack) {
        CmdRef ref = pendingCmds.remove(ack.cmdId());
        if (ref == null || ack.ok()) {
            return;
        }
        Ctx ctx = contexts.get(ref.runId());
        if (ctx == null) {
            return;
        }
        List<Runnable> postLock = new ArrayList<>(2);
        synchronized (ctx) {
            List<Runnable> prev = pushAfterCtxLock(postLock);
            try {
                GenCtx g = ctx.gens.get(generatorId);
                String name = g == null ? String.valueOf(generatorId) : g.name;
                logs.addSystem(ctx.runId, "WARN", "Генератор " + name + " отклонил " + ref.kind() + ": " + ack.error());
                if (!ctx.finalized && !ctx.stopRequested) {
                    RunStatus curStatus = runService.get(ctx.runId).getStatus();
                    boolean shouldFail = ("PREPARE".equals(ref.kind()) && curStatus == RunStatus.PREPARING)
                            || ("START".equals(ref.kind()) && (curStatus == RunStatus.PREPARING || curStatus == RunStatus.RUNNING));
                    if (shouldFail) {
                        fail(ctx, "Генератор " + name + " отклонил " + ref.kind() + ": " + ack.error());
                    }
                }
            } finally {
                popAfterCtxLock(prev);
            }
        }
        runPostLock(postLock);
    }

    private void onPrepared(Ctx ctx, GenCtx g) {
        g.status = RunGenerator.Status.PREPARED;
        refreshLiveSnapshot(ctx);
        runService.updateGenerator(g.rgId, x -> {
            x.setStatus(RunGenerator.Status.PREPARED);
            x.setArtifactTokenHash(null);
            if (x.getArtifactConsumedAt() == null) {
                x.setArtifactConsumedAt(Instant.now());
            }
        });
        logs.addSystem(ctx.runId, "INFO", "Генератор " + g.name + " подготовлен");
        deferPublishStatus(ctx.runId, RunStatus.PREPARING.name());
        if (!ctx.startSent && !ctx.starting && !ctx.stopRequested
                && ctx.gens.values().stream().allMatch(x -> x.status == RunGenerator.Status.PREPARED)) {
            // не в потоке WebSocket этого генератора и не в 4-поточном scheduler: замер часов выполняется на clockPool
            ctx.starting = true;
            clockPool.execute(() -> startAll(ctx));
        }
    }

    private void onPrepareFailed(Ctx ctx, GenCtx g, String reason) {
        g.status = RunGenerator.Status.FAILED;
        refreshLiveSnapshot(ctx);
        runService.updateGenerator(g.rgId, x -> {
            x.setStatus(RunGenerator.Status.FAILED);
            x.setPrepareError(reason);
        });
        fail(ctx, "Генератор " + g.name + " не смог подготовиться: " + reason);
    }

    /**
     * Расхождение часов агента для синхронного старта. Свежий хороший замер берётся как есть; устаревший или превышающий допуск
     * замер перед отказом перемеряется заново: раньше единственный замер при подключении мог устареть (часы выровняли после него),
     * и запуск блокировался, пока агент не переустановят.
     */
    private Long freshClockOffset(AgentSession s) {
        Long cur = s.clockOffsetMs();
        if (cur != null && Math.abs(cur) <= MAX_CLOCK_SKEW_MS && s.lastSampleAgeMs() < 60_000) {
            return cur;
        }
        s.resetOffsetSamples();
        for (int i = 0; i < 5; i++) {
            try {
                s.send(new Messages.Ping("clk-start-" + System.nanoTime(), System.currentTimeMillis()));
            } catch (RuntimeException e) {
                break;
            }
        }
        long deadline = System.currentTimeMillis() + 2500;
        while (System.currentTimeMillis() < deadline && s.clockOffsetMs() == null) {
            try {
                Thread.sleep(50);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                break;
            }
        }
        try {
            Thread.sleep(300); // дать прийти остальным ответам: берётся замер с наименьшей задержкой
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        return s.clockOffsetMs();
    }

    /**
     * Все PREPARED: проверка часов, затем START всем с общим start_at. Часы измеряются без блокировки запуска (ожидание ответов агентов),
     * решение и отправка START - под ней.
     */
    private void startAll(Ctx ctx) {
        MDC.put("run_id", String.valueOf(ctx.runId));
        try {
            List<GenCtx> gens;
            synchronized (ctx) {
                gens = List.copyOf(ctx.gens.values());
            }
            Map<Long, Long> offsets = new HashMap<>();
            String problem = null;
            // Замеряем расхождение часов по всем генераторам параллельно с single-flight координацией на сессии агента
            record ClockResult(GenCtx gen, boolean disconnected, Long offset) {
            }
            List<java.util.concurrent.CompletableFuture<ClockResult>> futs = gens.stream()
                    .map(g -> {
                        AgentSession s = registry.getReady(g.genId).orElse(null);
                        if (s == null) {
                            return java.util.concurrent.CompletableFuture.completedFuture(new ClockResult(g, true, null));
                        }
                        return s.measureClockOffsetAsync(clockPool, MAX_CLOCK_SKEW_MS)
                                .handle((off, err) -> new ClockResult(g, false, err == null ? off : null));
                    })
                    .toList();
            for (var fut : futs) {
                ClockResult r = fut.join();
                if (r.disconnected()) {
                    problem = "Генератор " + r.gen().name + " отключился перед стартом";
                    break;
                }
                if (r.offset() == null) {
                    problem = "Не измерено расхождение часов генератора " + r.gen().name + " - синхронный старт невозможен";
                    break;
                }
                if (Math.abs(r.offset()) > MAX_CLOCK_SKEW_MS) {
                    problem = "Часы генератора " + r.gen().name + " расходятся с сервером на " + r.offset() + " мс (> " + MAX_CLOCK_SKEW_MS
                            + " мс): синхронный старт заблокирован. Настройте chrony/NTP на генераторе.";
                    break;
                }
                offsets.put(r.gen().genId, r.offset());
            }
            boolean publishPreparing = false;
            List<Runnable> postLock = new ArrayList<>(2);
            boolean exitedEarly = false;
            synchronized (ctx) {
                if (ctx.finalized || ctx.startSent || ctx.stopRequested) {
                    return;
                }
                List<Runnable> prev = pushAfterCtxLock(postLock);
                try {
                    if (problem != null) {
                        fail(ctx, problem);
                        exitedEarly = true;
                    } else {
                        List<OutboundCmd> startCmds = prepareStart(ctx, offsets);
                        enqueueAllOutbound(ctx, startCmds);
                        publishPreparing = !startCmds.isEmpty() && !ctx.finalized;
                    }
                } finally {
                    popAfterCtxLock(prev);
                }
            }
            runPostLock(postLock);
            if (exitedEarly) {
                return;
            }
            if (publishPreparing) {
                broadcaster.publishStatus(ctx.runId, RunStatus.PREPARING.name());
            }
            drainOutbound(ctx);
        } catch (RuntimeException e) {
            log.error("Run {}: не удалось отправить START", ctx.runId, e);
            List<Runnable> failPost = new ArrayList<>(2);
            synchronized (ctx) {
                List<Runnable> prev = pushAfterCtxLock(failPost);
                try {
                    fail(ctx, "Не удалось запустить тест: " + e);
                } finally {
                    popAfterCtxLock(prev);
                }
            }
            runPostLock(failPost);
        } finally {
            MDC.remove("run_id");
        }
    }

    private List<OutboundCmd> prepareStart(Ctx ctx, Map<Long, Long> offsets) {
        cancel(ctx.prepareTimeout);
        long startAt = System.currentTimeMillis() + START_DELAY_MS;
        ctx.plannedStart = Instant.ofEpochMilli(startAt);
        List<OutboundCmd> cmds = new ArrayList<>(ctx.gens.size());
        for (GenCtx g : ctx.gens.values()) {
            AgentSession session = registry.getReady(g.genId).orElse(null);
            if (session == null) {
                fail(ctx, "Не удалось отправить START генератору " + g.name + ": генератор не подключён");
                return List.of();
            }
            String cmdId = UUID.randomUUID().toString();
            Messages.Start msg = new Messages.Start(cmdId, String.valueOf(ctx.runId), startAt + offsets.get(g.genId));
            cmds.add(new OutboundCmd(session, ctx.runId, g.genId, g.name, cmdId, "START", msg, false));
        }
        for (GenCtx g : ctx.gens.values()) {
            g.startSent = true;
        }
        ctx.startSent = true;
        Run run = runService.get(ctx.runId);
        List<StepWindow> windows = StepWindow.of(runService.snapshot(run).steps().stream()
                .map(s -> new ru.k6lab.core.profile.StepPlan(s.no(), s.levelPct(), s.rampSec(), s.holdSec(), s.label())).toList());
        var livePlan = RunService.livePlan(run);
        Map<String, Double> initialOpRates = null;
        if (livePlan != null) {
            double initPct = run.getRequest() != null
                    && run.getRequest().get(RunService.LIVE_KEY) instanceof Map<?, ?> lm
                    && lm.get("startPct") instanceof Number sn
                    ? livePlan.levelFor(livePlan.vusFor(sn.doubleValue()))
                    : (windows.isEmpty() ? 100.0 : windows.get(0).levelPct());
            initialOpRates = new LinkedHashMap<>();
            for (var op : livePlan.ops()) {
                initialOpRates.put(op.name(), roundRate(op.ratePerSec() * initPct / 100.0));
            }
            ctx.liveOpRates.clear();
            ctx.liveOpRates.putAll(initialOpRates);
        }
        List<RunStep> steps = new ArrayList<>();
        for (StepWindow w : windows) {
            RunStep rs = new RunStep();
            rs.setRunId(ctx.runId);
            rs.setStepNo(w.no());
            rs.setLabel(w.label());
            rs.setLevelPct(w.levelPct());
            rs.setRampStartAt(ctx.plannedStart.plusSeconds(w.rampStartSec()));
            rs.setHoldStartAt(ctx.plannedStart.plusSeconds(w.holdStartSec()));
            rs.setHoldEndAt(ctx.plannedStart.plusSeconds(w.holdEndSec()));
            if (initialOpRates != null) {
                rs.setOpRates(new LinkedHashMap<>(initialOpRates));
            }
            steps.add(rs);
        }
        runService.updatePlannedStartAndSteps(ctx.runId, ctx.plannedStart, null, steps);
        logs.addSystem(ctx.runId, "INFO", "START отправлен всем генераторам, общий старт через " + (START_DELAY_MS / 1000) + " с");
        ctx.startTimer = scheduler.schedule(() -> onStartTime(ctx.runId), START_DELAY_MS, TimeUnit.MILLISECONDS);
        return cmds;
    }

    private static void ensureStartedAt(Run r, Instant now) {
        if (r.getStartedAt() == null) {
            Instant planned = r.getPlannedStartAt();
            r.setStartedAt(planned != null && !planned.isAfter(now) ? planned : now);
        }
    }

    private void onStartTime(long runId) {
        Ctx ctx = contexts.get(runId);
        if (ctx == null) {
            return;
        }
        boolean publishRunning = false;
        synchronized (ctx) {
            if (ctx.finalized || ctx.stopRequested) {
                return;
            }
            Run run = runService.get(runId);
            if (run.getStatus() == RunStatus.PREPARING) {
                Instant now = Instant.now();
                final boolean[] transitioned = {false};
                runService.update(runId, r -> {
                    if (r.getStatus() == RunStatus.PREPARING) {
                        r.transitionTo(RunStatus.RUNNING);
                        transitioned[0] = true;
                    }
                    if (r.getStatus() == RunStatus.RUNNING) {
                        ensureStartedAt(r, now);
                    }
                });
                ctx.status = RunStatus.RUNNING;
                if (transitioned[0]) {
                    logs.addSystem(runId, "INFO", "Тест запущен");
                    publishRunning = true;
                }
            }
        }
        if (publishRunning) {
            broadcaster.publishStatus(runId, RunStatus.RUNNING.name());
        }
    }

    private void onAgentStatus(Ctx ctx, GenCtx g, Messages.Status s) {
        RunGenerator.Status st = switch (s.state()) {
            case STARTING, RUNNING -> RunGenerator.Status.RUNNING;
            case STOPPING -> RunGenerator.Status.STOPPING;
            case EXITED -> RunGenerator.Status.EXITED;
            case PREPARED -> RunGenerator.Status.PREPARED;
            case PREPARING -> RunGenerator.Status.PREPARING;
        };
        if (g.status.isDone()) {
            return;
        }
        g.status = st;
        refreshLiveSnapshot(ctx);
        runService.updateGenerator(g.rgId, x -> x.setStatus(st));
        if (s.state() == Messages.AgentRunState.RUNNING && ctx.startSent && !ctx.stopRequested && !ctx.finalized
                && ctx.status == RunStatus.PREPARING) {
            Instant now = Instant.now();
            final boolean[] transitioned = {false};
            runService.update(ctx.runId, r -> {
                if (r.getStatus() == RunStatus.PREPARING) {
                    r.transitionTo(RunStatus.RUNNING);
                    transitioned[0] = true;
                }
                if (r.getStatus() == RunStatus.RUNNING) {
                    ensureStartedAt(r, now);
                }
            });
            ctx.status = RunStatus.RUNNING;
            if (transitioned[0]) {
                logs.addSystem(ctx.runId, "INFO", "Тест запущен");
            }
        }
        deferPublishStatus(ctx.runId, runStatusName(ctx));
    }

    private void onK6Status(Ctx ctx, GenCtx g, Messages.K6Status k) {
        g.vus = k.vus();
        g.vusMax = k.vusMax();
        g.iterations = k.iterations();
        g.dropped = k.droppedIterations();
        g.k6Status = k.status();
        refreshLiveSnapshot(ctx);
        long now = System.currentTimeMillis();
        if (now - g.lastPersist > PERSIST_EVERY_MS) {
            g.lastPersist = now;
            runService.updateGeneratorCounters(g.rgId, k.vus(), k.iterations(), k.droppedIterations());
        }
        deferPublishStatus(ctx.runId, runStatusName(ctx));
    }

    private void onLogBatch(Ctx ctx, GenCtx g, Messages.LogBatch b) {
        var rows = logs.add(ctx.runId, g.genId, b.lines());
        List<RunEventBroadcaster.Line> live = new ArrayList<>(rows.size());
        for (RunLogService.Row r : rows) {
            live.add(new RunEventBroadcaster.Line(r.ts().toEpochMilli(), g.genId, g.name, r.level(), r.line()));
        }
        if (b.dropped() > 0) {
            String msg = "Агент отбросил " + b.dropped() + " строк лога по лимиту строк/с";
            live.add(new RunEventBroadcaster.Line(System.currentTimeMillis(), g.genId, g.name, "WARN", msg));
            logs.addSystem(ctx.runId, "WARN", g.name + ": " + msg);
            runService.updateGenerator(g.rgId, x -> x.setDroppedLogLines(x.getDroppedLogLines() + b.dropped()));
        }
        deferPublishLog(ctx.runId, live);
    }

    private void onSummary(Ctx ctx, GenCtx g, Messages.Summary s) {
        runService.updateGenerator(g.rgId, x -> x.setSummary(s.summary()));
    }

    private void onExit(Ctx ctx, GenCtx g, Messages.Exit e) {
        g.exitSeen = true;
        g.exitCode = e.code();
        g.status = RunGenerator.Status.EXITED;
        refreshLiveSnapshot(ctx);
        runService.updateGenerator(g.rgId, x -> {
            x.setStatus(RunGenerator.Status.EXITED);
            x.setExitCode(e.code());
        });
        String kind = e.code() == 0 ? "успешно" : e.code() == Messages.Exit.THRESHOLDS_FAILED ? "thresholds не выполнены (код 99, не авария)"
                : "код " + e.code() + (e.signal() == null ? "" : ", " + e.signal());
        logs.addSystem(ctx.runId, e.code() == 0 || e.code() == Messages.Exit.THRESHOLDS_FAILED ? "INFO" : "ERROR",
                "k6 на " + g.name + " завершился: " + kind);
        checkDone(ctx);
    }

    private void checkDone(Ctx ctx) {
        if (ctx.gens.values().stream().allMatch(x -> x.status.isDone())) {
            finalizeRun(ctx);
        } else {
            deferPublishStatus(ctx.runId, runStatusName(ctx));
        }
    }

    // ================================================================== завершение

    private void finalizeRun(Ctx ctx) {
        if (ctx.finalized) {
            return;
        }
        ctx.finalized = true;
        cancel(ctx.prepareTimeout);
        cancel(ctx.startTimer);
        cancel(ctx.escalation);
        Run run = runService.get(ctx.runId);
        boolean thresholds = ctx.gens.values().stream().anyMatch(g -> g.exitCode != null && g.exitCode == Messages.Exit.THRESHOLDS_FAILED);
        // аварией считается только падение k6 (код выхода не 0 и не 99); потерянный генератор - это DEGRADED, не авария
        List<String> crashed = ctx.gens.values().stream()
                .filter(g -> g.exitCode != null && g.exitCode != 0 && g.exitCode != Messages.Exit.THRESHOLDS_FAILED)
                .map(g -> g.name + " (код " + g.exitCode + ")").toList();
        RunStatus target;
        String error = null;
        if (run.getStatus() == RunStatus.FAILED || run.getStatus().isTerminal()) {
            target = run.getStatus();
        } else if (ctx.abortRequested) {
            target = RunStatus.ABORTED;
        } else if (!crashed.isEmpty() && !ctx.stopRequested) {
            target = RunStatus.FAILED;
            error = "k6 завершился аварийно на: " + String.join(", ", crashed);
        } else if (ctx.gens.values().stream().allMatch(g -> g.status == RunGenerator.Status.LOST)) {
            // ни один генератор не довёл тест до конца: результата нет, это не успешное завершение
            target = RunStatus.FAILED;
            error = "Все генераторы потеряны: тест не доведён до конца";
        } else {
            target = RunStatus.FINISHED;
        }
        final RunStatus fTarget = target;
        final String fError = error;
        final Instant finNow = Instant.now();
        runService.update(ctx.runId, r -> {
            if (!r.getStatus().isTerminal()) {
                if (fTarget == RunStatus.FINISHED && r.getStatus() == RunStatus.PREPARING) {
                    r.transitionTo(RunStatus.RUNNING);
                    ensureStartedAt(r, finNow);
                }
                r.transitionTo(fTarget);
                if (fTarget == RunStatus.FINISHED) {
                    ensureStartedAt(r, finNow);
                }
            }
            r.setThresholdsFailed(thresholds);
            if (fError != null) {
                r.setError(fError);
            }
            if (ctx.stopReason != null) {
                r.setStopReason(ctx.stopReason);
            }
        });
        syncStepsReliability(ctx.runId, finNow);
        reservation.releaseRun(ctx.runId);
        logs.addSystem(ctx.runId, target == RunStatus.FAILED ? "ERROR" : "INFO", "Run завершён: " + target
                + (ctx.stopReason != null ? " (" + ctx.stopReason + ")" : "") + (thresholds ? ", thresholds k6 не выполнены" : ""));
        contexts.remove(ctx.runId);
        pendingCmds.values().removeIf(c -> c.runId() == ctx.runId);
        long finishedRunId = ctx.runId;
        deferPublishStatus(finishedRunId, fTarget.name());
        scheduler.schedule(() -> broadcaster.close(finishedRunId), 30, TimeUnit.SECONDS);
        deferAfterCtxLock(() -> publisher.publishEvent(new RunFinished(finishedRunId, fTarget)));
    }

    /** Ошибка до/во время старта: остановить всё, что поднялось, статус FAILED. */
    private void fail(Ctx ctx, String reason) {
        if (ctx.finalized) {
            return;
        }
        log.warn("Run {} FAILED: {}", ctx.runId, reason);
        logs.addSystem(ctx.runId, "ERROR", reason);
        runService.update(ctx.runId, r -> {
            r.setError(reason);
            if (r.getStatus() == RunStatus.PREPARING || r.getStatus() == RunStatus.QUEUED || r.getStatus() == RunStatus.RUNNING
                    || r.getStatus() == RunStatus.STOPPING) {
                r.transitionTo(RunStatus.FAILED);
            }
        });
        StrippedUnsent stripped = stripUnsentOnCancelOrStop(ctx);
        for (GenCtx g : ctx.gens.values()) {
            if (!stripped.prepareGenerators().contains(g.genId)) {
                boolean needsAbort = g.startSent
                        || (ctx.startSent && !stripped.startGenerators().contains(g.genId))
                        || g.status == RunGenerator.Status.RUNNING
                        || g.status == RunGenerator.Status.STOPPING;
                OutboundCmd q = buildQuietCmd(g.genId, g.name, ctx.runId, needsAbort ? "ABORT" : "CANCEL_PREPARE");
                enqueueOutbound(ctx, q);
            }
            if (!g.status.isDone()) {
                g.status = RunGenerator.Status.FAILED;
                runService.updateGenerator(g.rgId, x -> {
                    if (!x.getStatus().isDone()) {
                        x.setStatus(RunGenerator.Status.FAILED);
                    }
                });
            }
        }
        refreshLiveSnapshot(ctx);
        ctx.status = RunStatus.FAILED;
        ctx.finalized = true;
        cancel(ctx.prepareTimeout);
        cancel(ctx.startTimer);
        cancel(ctx.escalation);
        reservation.releaseRun(ctx.runId);
        contexts.remove(ctx.runId);
        pendingCmds.values().removeIf(c -> c.runId() == ctx.runId);
        long failedRunId = ctx.runId;
        deferAfterCtxLock(() -> {
            drainOutbound(ctx);
            pendingCmds.values().removeIf(c -> c.runId() == failedRunId);
        });
        deferPublishStatus(failedRunId, RunStatus.FAILED.name());
        scheduler.schedule(() -> broadcaster.close(failedRunId), 30, TimeUnit.SECONDS);
        deferAfterCtxLock(() -> publisher.publishEvent(new RunFinished(failedRunId, RunStatus.FAILED)));
    }

    /** Для диспетчера: run мог не дойти до контекста. */
    public void failQuietly(Long runId, String reason) {
        Ctx ctx = contexts.get(runId);
        if (ctx != null) {
            List<Runnable> postLock = new ArrayList<>(2);
            synchronized (ctx) {
                List<Runnable> prev = pushAfterCtxLock(postLock);
                try {
                    fail(ctx, reason);
                } finally {
                    popAfterCtxLock(prev);
                }
            }
            runPostLock(postLock);
            return;
        }
        Run run = runService.get(runId);
        if (!run.getStatus().isTerminal()) {
            runService.update(runId, r -> {
                r.setError(reason);
                r.transitionTo(RunStatus.FAILED);
            });
            reservation.releaseRun(runId);
            pendingCmds.values().removeIf(c -> c.runId() == runId);
            broadcaster.publishStatus(runId, RunStatus.FAILED.name());
            broadcaster.close(runId);
            publisher.publishEvent(new RunFinished(runId, RunStatus.FAILED));
        }
    }

    // ================================================================== управление пользователем и критериями

    /** Graceful stop: SIGINT на агентах. Причина фиксируется в run (для критериев остановки - их описание). */
    public void stop(Long runId, String reason) {
        Ctx ctx = contexts.get(runId);
        if (ctx == null) {
            // run в очереди или только что зарезервирован до публикации контекста (INITIALIZING / PREPARING до begin)
            var cancelledQueued = new java.util.concurrent.atomic.AtomicBoolean();
            var cancelledEarlyPreparing = new java.util.concurrent.atomic.AtomicBoolean();
            Run after = runService.update(runId, r -> {
                cancelledQueued.set(false);
                cancelledEarlyPreparing.set(false);
                if (r.getStatus() == RunStatus.QUEUED) {
                    r.setStopReason(reason);
                    r.transitionTo(RunStatus.ABORTED);
                    cancelledQueued.set(true);
                } else if (r.getStatus() == RunStatus.PREPARING && r.getPlannedStartAt() == null && !contexts.containsKey(runId)) {
                    r.setStopReason(reason);
                    r.transitionTo(RunStatus.ABORTED);
                    cancelledEarlyPreparing.set(true);
                }
            });
            if (cancelledQueued.get()) {
                pendingCmds.values().removeIf(c -> c.runId() == runId);
                broadcaster.publishStatus(runId, RunStatus.ABORTED.name());
                broadcaster.close(runId);
                publisher.publishEvent(new RunFinished(runId, RunStatus.ABORTED));
                return;
            }
            if (cancelledEarlyPreparing.get()) {
                for (RunGenerator rg : runService.generatorsOf(runId)) {
                    if (rg.getGeneratorId() != null) {
                        sendQuietly(rg.getGeneratorId(), runId, "CANCEL_PREPARE");
                    }
                    if (!rg.getStatus().isDone()) {
                        runService.updateGenerator(rg.getId(), x -> {
                            x.setStatus(RunGenerator.Status.EXITED);
                            x.setArtifactTokenHash(null);
                        });
                    }
                }
                pendingCmds.values().removeIf(c -> c.runId() == runId);
                reservation.releaseRun(runId);
                broadcaster.publishStatus(runId, RunStatus.ABORTED.name());
                scheduler.schedule(() -> broadcaster.close(runId), 30, TimeUnit.SECONDS);
                publisher.publishEvent(new RunFinished(runId, RunStatus.ABORTED));
                return;
            }
            if (after.getStatus().isTerminal()) {
                return;
            }
            // run успел перейти в PREPARING/RUNNING за время проверки — перепроверяем contexts (или восстанавливаем из БД)
            ctx = contexts.get(runId);
            if (ctx == null) {
                ctx = recoverContext(runId);
            }
            if (ctx == null) {
                throw new IllegalStateException("Run " + runId + " не выполняется (статус " + after.getStatus() + ")");
            }
        }
        boolean cleanPendingAfterSend = false;
        List<Runnable> postLock = new ArrayList<>(2);
        synchronized (ctx) {
            if (ctx.finalized || ctx.stopRequested) {
                return;
            }
            List<Runnable> prev = pushAfterCtxLock(postLock);
            try {
                StrippedUnsent stripped = stripUnsentOnCancelOrStop(ctx);
                ctx.stopRequested = true;
                ctx.stopReason = reason;
                ctx.stopRequestedAt = Instant.now();
                logs.addSystem(runId, "WARN", "Остановка: " + reason);
                Run run = runService.get(runId);
                if (run.getStatus() == RunStatus.PREPARING && !ctx.startSent) {
                    // тест ещё не стартовал: отменяем подготовку (только для генераторов, которым PREPARE уже ушёл)
                    for (GenCtx g : ctx.gens.values()) {
                        if (!stripped.prepareGenerators().contains(g.genId)) {
                            enqueueOutbound(ctx, buildQuietCmd(g.genId, g.name, runId, "CANCEL_PREPARE"));
                        }
                        g.status = RunGenerator.Status.EXITED;
                        runService.updateGenerator(g.rgId, x -> {
                            x.setStatus(RunGenerator.Status.EXITED);
                            x.setArtifactTokenHash(null);
                        });
                    }
                    refreshLiveSnapshot(ctx);
                    runService.update(runId, r -> {
                        r.setStopReason(reason);
                        r.transitionTo(RunStatus.ABORTED);
                    });
                    ctx.status = RunStatus.ABORTED;
                    ctx.finalized = true;
                    cancel(ctx.prepareTimeout);
                    cancel(ctx.startTimer);
                    reservation.releaseRun(runId);
                    contexts.remove(runId);
                    pendingCmds.values().removeIf(c -> c.runId() == runId);
                    cleanPendingAfterSend = true;
                    deferPublishStatus(runId, RunStatus.ABORTED.name());
                    scheduler.schedule(() -> broadcaster.close(runId), 30, TimeUnit.SECONDS);
                    deferAfterCtxLock(() -> publisher.publishEvent(new RunFinished(runId, RunStatus.ABORTED)));
                } else {
                    cancel(ctx.prepareTimeout);
                    cancel(ctx.startTimer);
                    runService.update(runId, r -> {
                        r.setStopReason(reason);
                        if (r.getStatus() == RunStatus.PREPARING || r.getStatus() == RunStatus.RUNNING) {
                            r.transitionTo(RunStatus.STOPPING);
                        }
                    });
                    ctx.status = RunStatus.STOPPING;
                    for (GenCtx g : ctx.gens.values()) {
                        if (!g.status.isDone() && !stripped.prepareGenerators().contains(g.genId)) {
                            enqueueOutbound(ctx, buildQuietCmd(g.genId, g.name, runId, "STOP"));
                        }
                    }
                    // если генераторы не уложились в graceful stop + запас - убиваем
                    ctx.escalation = scheduler.schedule(() -> escalate(runId), ctx.gracefulStopSec + 60L, TimeUnit.SECONDS);
                    deferPublishStatus(runId, RunStatus.STOPPING.name());
                }
            } finally {
                popAfterCtxLock(prev);
            }
        }
        drainOutbound(ctx);
        if (cleanPendingAfterSend) {
            pendingCmds.values().removeIf(c -> c.runId() == runId);
        }
        runPostLock(postLock);
    }

    private void escalate(long runId) {
        Ctx ctx = contexts.get(runId);
        if (ctx == null) {
            return;
        }
        boolean loseImmediately = false;
        synchronized (ctx) {
            if (ctx.finalized) {
                return;
            }
            boolean onlineLeft = ctx.gens.values().stream().anyMatch(g -> !g.status.isDone() && !g.offline);
            if (!onlineLeft) {
                // остановить некого: оставшиеся генераторы недоступны, ABORT им не отправить - закрываем run без пометки abort
                logs.addSystem(runId, "ERROR", "Остановка: недоступные генераторы не подтвердили остановку - объявляются потерянными");
                loseImmediately = true;
            } else {
                StrippedUnsent stripped = stripUnsentOnCancelOrStop(ctx);
                logs.addSystem(runId, "ERROR", "Генераторы не остановились за graceful stop + 60 с - принудительное завершение (ABORT)");
                ctx.abortRequested = true;
                for (GenCtx g : ctx.gens.values()) {
                    if (!g.status.isDone() && !stripped.prepareGenerators().contains(g.genId)) {
                        enqueueOutbound(ctx, buildQuietCmd(g.genId, g.name, runId, "ABORT"));
                    }
                }
                ctx.escalation = scheduler.schedule(() -> markLost(runId), 20, TimeUnit.SECONDS);
            }
        }
        if (loseImmediately) {
            markLost(runId);
            return;
        }
        drainOutbound(ctx);
    }

    /** Генераторы, так и не ответившие после ABORT, считаются потерянными: run закрывается. */
    private void markLost(long runId) {
        Ctx ctx = contexts.get(runId);
        if (ctx == null) {
            return;
        }
        List<Runnable> postLock = new ArrayList<>(2);
        synchronized (ctx) {
            List<Runnable> prev = pushAfterCtxLock(postLock);
            try {
                for (GenCtx g : ctx.gens.values()) {
                    if (!g.status.isDone()) {
                        g.status = RunGenerator.Status.LOST;
                        runService.updateGenerator(g.rgId, x -> x.setStatus(RunGenerator.Status.LOST));
                        logs.addSystem(runId, "ERROR", "Генератор " + g.name + " потерян: нет ответа агента");
                    }
                }
                refreshLiveSnapshot(ctx);
                checkDone(ctx);
            } finally {
                popAfterCtxLock(prev);
            }
        }
        runPostLock(postLock);
    }

    public void abort(Long runId) {
        Ctx ctx = contexts.get(runId);
        if (ctx == null) {
            stop(runId, "прервано пользователем (Abort)");
            return;
        }
        List<Runnable> postLock = new ArrayList<>(2);
        synchronized (ctx) {
            if (ctx.finalized) {
                return;
            }
            List<Runnable> prev = pushAfterCtxLock(postLock);
            try {
                StrippedUnsent stripped = stripUnsentOnCancelOrStop(ctx);
                ctx.stopRequested = true;
                ctx.abortRequested = true;
                if (ctx.stopRequestedAt == null) {
                    ctx.stopRequestedAt = Instant.now();
                }
                if (ctx.stopReason == null) {
                    ctx.stopReason = "прервано пользователем (Abort)";
                }
                cancel(ctx.prepareTimeout);
                cancel(ctx.startTimer);
                logs.addSystem(runId, "ERROR", "ABORT: принудительное завершение (SIGKILL)");
                runService.update(runId, r -> {
                    r.setStopReason(ctx.stopReason);
                    if (r.getStatus() == RunStatus.PREPARING || r.getStatus() == RunStatus.RUNNING) {
                        r.transitionTo(RunStatus.STOPPING);
                    }
                });
                ctx.status = RunStatus.STOPPING;
                for (GenCtx g : ctx.gens.values()) {
                    if (!g.status.isDone()) {
                        boolean preStart = (g.status == RunGenerator.Status.PREPARED || g.status == RunGenerator.Status.PREPARING)
                                && !g.startSent;
                        if (!stripped.prepareGenerators().contains(g.genId)) {
                            enqueueOutbound(ctx, buildQuietCmd(g.genId, g.name, runId, preStart ? "CANCEL_PREPARE" : "ABORT"));
                        }
                        if (preStart) {
                            g.status = RunGenerator.Status.EXITED;
                            runService.updateGenerator(g.rgId, x -> {
                                x.setStatus(RunGenerator.Status.EXITED);
                                x.setArtifactTokenHash(null);
                            });
                        }
                    }
                }
                refreshLiveSnapshot(ctx);
                cancel(ctx.escalation);
                ctx.escalation = scheduler.schedule(() -> markLost(runId), 15, TimeUnit.SECONDS);
                checkDone(ctx);
            } finally {
                popAfterCtxLock(prev);
            }
        }
        drainOutbound(ctx);
        runPostLock(postLock);
    }

    /** Pause/Resume/Scale: k6 поддерживает их для externally-controlled на любом числе генераторов (сам делит общее число VU по execution segments). */
    public void control(Long runId, String rawAction, Integer vus) {
        String action = rawAction == null ? "" : rawAction.trim().toUpperCase(java.util.Locale.ROOT);
        if (action.equals("SCALE") || action.equals("VUS")) {
            action = "SCALE_VUS";
        }
        Run initialRun = runService.get(runId);
        if ("SCALE_VUS".equals(action)) {
            if (vus == null || vus < 0) {
                throw new IllegalArgumentException("Целевое число VU должно быть неотрицательным целым числом");
            }
            long maxCap = maxExternallyControlledVus(initialRun.getK6Config());
            if (maxCap > 0 && vus > maxCap) {
                throw new IllegalArgumentException("Целевое число VU (" + vus + ") превышает потолок maxVUs (" + maxCap + ") сценария externally-controlled");
            }
        }
        Ctx ctx = contexts.get(runId);
        if (ctx == null) {
            throw new IllegalStateException("Run не выполняется");
        }
        List<OutboundCmd> cmds;
        String statusToPublish;
        synchronized (ctx) {
            if (ctx.finalized || ctx.stopRequested) {
                throw new IllegalStateException("Run уже завершён или останавливается");
            }
            if (!ctx.externallyControlled) {
                throw new IllegalStateException("k6 поддерживает pause/resume и смену VU только для executor externally-controlled "
                        + "(в экспертном режиме) или для запуска с живым управлением интенсивностью; для arrival-rate и ramping-vus - нет");
            }
            Run run = runService.get(runId);
            int nextTargetVus = ctx.lastTargetVus;
            boolean nextSoftPaused = ctx.softPaused;
            int effectiveStepVus;

            // Сначала валидируем и собираем команды для онлайн-генераторов; мутации ctx и запись RunStep выполняются только при успехе
            if ("SCALE_VUS".equals(action)) {
                cmds = buildRunningCmds(ctx, runId, "SCALE_VUS", vus);
                nextTargetVus = vus;
                nextSoftPaused = false;
                effectiveStepVus = vus;
            } else if ("PAUSE".equals(action)) {
                int liveSum = (int) ctx.gens.values().stream().mapToLong(g -> Math.max(0, g.vus)).sum();
                if (!ctx.softPaused && nextTargetVus <= 0 && liveSum > 0) {
                    nextTargetVus = liveSum;
                }
                nextSoftPaused = true;
                effectiveStepVus = 0;
                // На мультигенераторном запуске обходим панику upstream k6 (paused=true + --execution-segment) через SCALE_VUS 0
                cmds = ctx.gens.size() > 1
                        ? buildRunningCmds(ctx, runId, "SCALE_VUS", 0)
                        : buildRunningCmds(ctx, runId, "PAUSE", null);
            } else if ("RESUME".equals(action)) {
                int restore = nextTargetVus > 0
                        ? nextTargetVus
                        : Math.max(1, (int) initialExternallyControlledVus(run.getK6Config()));
                nextTargetVus = restore;
                nextSoftPaused = false;
                effectiveStepVus = restore;
                cmds = ctx.gens.size() > 1
                        ? buildRunningCmds(ctx, runId, "SCALE_VUS", restore)
                        : buildRunningCmds(ctx, runId, "RESUME", null);
            } else {
                cmds = buildRunningCmds(ctx, runId, action, vus);
                effectiveStepVus = nextTargetVus;
            }

            ctx.lastTargetVus = nextTargetVus;
            ctx.softPaused = nextSoftPaused;
            refreshLiveSnapshot(ctx);

            // Фиксируем новую ступень RunStep при ручном PAUSE / RESUME / SCALE_VUS (и для liveControl, и для raw externally-controlled)
            if (run.getStatus() == RunStatus.RUNNING && ctx.plannedStart != null) {
                var livePlan = RunService.livePlan(run);
                if (livePlan != null) {
                    double applied = livePlan.levelFor(effectiveStepVus);
                    Map<String, Double> stepRates = new LinkedHashMap<>();
                    if (effectiveStepVus == 0) {
                        for (var op : livePlan.ops()) {
                            stepRates.put(op.name(), 0.0);
                        }
                    } else if (ctx.liveCustomMix && !ctx.liveOpRates.isEmpty()) {
                        double prevSum = ctx.liveOpRates.values().stream().mapToDouble(Double::doubleValue).sum();
                        double newTotal = livePlan.totalRatePerSec() * applied / 100.0;
                        double factor = ("RESUME".equals(action) || prevSum <= 0) ? 1.0 : (newTotal / prevSum);
                        for (var op : livePlan.ops()) {
                            stepRates.put(op.name(), roundRate(ctx.liveOpRates.getOrDefault(op.name(), 0.0) * factor));
                        }
                        ctx.liveOpRates.clear();
                        ctx.liveOpRates.putAll(stepRates);
                    } else {
                        for (var op : livePlan.ops()) {
                            stepRates.put(op.name(), roundRate(op.ratePerSec() * applied / 100.0));
                        }
                        ctx.liveOpRates.clear();
                        ctx.liveOpRates.putAll(stepRates);
                    }
                    String stepLabel = "PAUSE".equals(action) ? "0% (пауза)" : RunService.fmtPct(applied) + "%";
                    recordLiveStep(runId, livePlan, applied, stepLabel, stepRates, ctx);
                } else {
                    long initVus = initialExternallyControlledVus(run.getK6Config());
                    long baseVus = initVus > 0 ? initVus : Math.max(1L, maxExternallyControlledVus(run.getK6Config()));
                    double appliedPct = Math.round((effectiveStepVus * 100.0 / baseVus) * 10.0) / 10.0;
                    String stepLabel = "PAUSE".equals(action)
                            ? "0% (пауза)"
                            : (effectiveStepVus + " VU (" + RunService.fmtPct(appliedPct) + "%)");
                    recordDynamicStep(runId, 5L, appliedPct, stepLabel, null, ctx);
                }
            }
            persistControlState(runId, ctx);
            enqueueAllOutbound(ctx, cmds);
            statusToPublish = runStatusName(ctx);
        }
        int sent = drainOutboundControl(ctx, Set.copyOf(cmds));
        broadcaster.publishStatus(runId, statusToPublish);
        logs.addSystem(runId, "INFO", "Команда " + action + (vus != null ? " " + vus : "") + " отправлена (" + sent + " ген.)");
    }

    private static long initialExternallyControlledVus(com.fasterxml.jackson.databind.JsonNode k6Config) {
        if (k6Config == null || !k6Config.path("scenarios").isObject()) {
            return 0L;
        }
        long initVus = 0L;
        var fields = k6Config.path("scenarios").fields();
        while (fields.hasNext()) {
            var sc = fields.next().getValue();
            if ("externally-controlled".equals(sc.path("executor").asText(""))) {
                long v = sc.path("vus").asLong(0L);
                if (v > initVus) {
                    initVus = v;
                }
            }
        }
        return initVus;
    }

    private static long maxExternallyControlledVus(com.fasterxml.jackson.databind.JsonNode k6Config) {
        if (k6Config == null || !k6Config.path("scenarios").isObject()) {
            return 0L;
        }
        long maxCap = 0L;
        var fields = k6Config.path("scenarios").fields();
        while (fields.hasNext()) {
            var sc = fields.next().getValue();
            if ("externally-controlled".equals(sc.path("executor").asText(""))) {
                long m = sc.path("maxVUs").asLong(sc.path("vus").asLong(0L));
                if (m > maxCap) {
                    maxCap = m;
                }
            }
        }
        return maxCap;
    }

    private void persistControlState(Long runId, Ctx ctx) {
        final int targetVus = ctx.lastTargetVus;
        final boolean paused = ctx.softPaused;
        final boolean customMix = ctx.liveCustomMix;
        runService.update(runId, r -> {
            Map<String, Object> reqCopy = r.getRequest() != null
                    ? new LinkedHashMap<>(r.getRequest())
                    : new LinkedHashMap<>();
            reqCopy.put("lastTargetVus", targetVus);
            reqCopy.put("softPaused", paused);
            reqCopy.put("liveCustomMix", customMix);
            r.setRequest(reqCopy);
        });
    }

    private List<OutboundCmd> buildRunningCmds(Ctx ctx, Long runId, String action, Integer vus) {
        List<OutboundCmd> cmds = new ArrayList<>();
        for (GenCtx g : ctx.gens.values()) {
            if (g.status != RunGenerator.Status.RUNNING || g.offline || g.genId <= 0) {
                continue;
            }
            AgentSession session = registry.getReady(g.genId).orElse(null);
            if (session == null) {
                continue;
            }
            String cmdId = UUID.randomUUID().toString();
            Message cmd = switch (action) {
                case "PAUSE" -> new Messages.Pause(cmdId, String.valueOf(runId));
                case "RESUME" -> new Messages.Resume(cmdId, String.valueOf(runId));
                // k6 делит общее число VU по execution segment сам: каждому генератору уходит одно и то же общее значение
                case "SCALE_VUS" -> new Messages.ScaleVus(cmdId, String.valueOf(runId), vus == null ? 1 : Math.max(0, vus));
                default -> throw new IllegalArgumentException("Неизвестное действие " + action);
            };
            cmds.add(new OutboundCmd(session, runId, g.genId, g.name, cmdId, action, cmd, false));
        }
        if (cmds.isEmpty()) {
            throw new IllegalStateException("Нет доступных онлайн-генераторов в состоянии RUNNING: дождитесь фактического старта нагрузки");
        }
        return cmds;
    }

    private List<OutboundCmd> buildLivePlanCmds(Ctx ctx, Long runId, String planJson, int vus) {
        List<OutboundCmd> cmds = new ArrayList<>();
        for (GenCtx g : ctx.gens.values()) {
            if (g.status != RunGenerator.Status.RUNNING || g.offline || g.genId <= 0) {
                continue;
            }
            AgentSession session = registry.getReady(g.genId).orElse(null);
            if (session == null) {
                continue;
            }
            String cmdId = UUID.randomUUID().toString();
            Message cmd = new Messages.LivePlan(cmdId, String.valueOf(runId), planJson, Math.max(0, vus));
            cmds.add(new OutboundCmd(session, runId, g.genId, g.name, cmdId, "LIVE_PLAN", cmd, false));
        }
        if (cmds.isEmpty()) {
            throw new IllegalStateException("Нет доступных онлайн-генераторов в состоянии RUNNING: дождитесь фактического старта нагрузки");
        }
        return cmds;
    }

    /** Результат смены уровня или пометодной интенсивности живого прогона. */
    public record LevelChange(double requestedPct, double appliedPct, int vus, int stepNo, double targetRatePerSec,
                              Map<String, Double> opRates) {
    }

    /** Ступень короче этого порога при следующей смене уровня не сохраняется отдельно, а заменяется новым уровнем. */
    static final long LIVE_MIN_STEP_SEC = 15;

    /** Текущие целевые интенсивности операций (оп/с) активного живого прогона, если заданы; иначе null. */
    public Map<String, Double> liveOpRates(long runId) {
        Ctx ctx = contexts.get(runId);
        if (ctx == null) {
            return null;
        }
        synchronized (ctx) {
            return ctx.liveOpRates.isEmpty() ? null : new LinkedHashMap<>(ctx.liveOpRates);
        }
    }

    /**
     * Живое управление интенсивностью: новый уровень (% от плана) = новое число VU управляемого сценария на всех генераторах.
     * Текущая ступень закрывается в момент смены, открывается новая (разгон - период итерации, пока новые VU входят со случайной
     * задержкой; удержание - до планового конца), поэтому итоги, SLA и автостоп считаются отдельно по каждой полке.
     */
    public LevelChange setLevel(Long runId, double levelPct, String who) {
        Ctx ctx = contexts.get(runId);
        if (ctx == null) {
            throw new IllegalStateException("Запуск не выполняется");
        }
        List<OutboundCmd> cmds;
        LevelChange result;
        String statusToPublish;
        synchronized (ctx) {
            var plan = requireLiveRunning(ctx, runId);
            double allowedMaxPct = plan.maxLevelPct();
            if (!Double.isFinite(levelPct) || levelPct < 0 || levelPct > allowedMaxPct + 1e-6) {
                throw new IllegalArgumentException("Уровень интенсивности: от 0 до " + RunService.fmtPct(allowedMaxPct)
                        + " % (потолок, заданный при старте)");
            }
            int vus = plan.vusFor(levelPct);
            double applied = plan.levelFor(vus);
            cmds = ctx.liveCustomMix
                    ? buildLivePlanCmds(ctx, runId, plan.planJson(), vus)
                    : buildRunningCmds(ctx, runId, "SCALE_VUS", vus);

            ctx.lastTargetVus = vus;
            ctx.softPaused = false;
            ctx.liveCustomMix = false;
            refreshLiveSnapshot(ctx);

            Map<String, Double> rates = new LinkedHashMap<>();
            for (var op : plan.ops()) {
                rates.put(op.name(), roundRate(op.ratePerSec() * applied / 100.0));
            }
            ctx.liveOpRates.clear();
            ctx.liveOpRates.putAll(rates);

            int no = recordLiveStep(runId, plan, applied, RunService.fmtPct(applied) + "%", rates, ctx);
            persistControlState(runId, ctx);
            enqueueAllOutbound(ctx, cmds);
            double target = plan.totalRatePerSec() * applied / 100.0;
            logs.addSystem(runId, "INFO", String.format(java.util.Locale.ROOT,
                    "Живое управление: уровень %s%% (%d VU, план %.2f оп/с), ступень %d, задал %s",
                    RunService.fmtPct(applied), vus, target, no, who == null ? "system" : who));
            statusToPublish = runStatusName(ctx);
            result = new LevelChange(levelPct, applied, vus, no, target, rates);
        }
        drainOutboundControl(ctx, Set.copyOf(cmds));
        broadcaster.publishStatus(runId, statusToPublish);
        return result;
    }

    /**
     * Пометодное живое управление: меняет целевую интенсивность (оп/с и/или % от базы) отдельных операций на лету
     * в рамках одного процесса k6 без перезапуска теста. Неуказанные операции сохраняют текущий уровень.
     */
    public LevelChange setOpRates(Long runId, Map<String, Double> requestedRates, Map<String, Double> requestedPcts, String who) {
        Ctx ctx = contexts.get(runId);
        if (ctx == null) {
            throw new IllegalStateException("Запуск не выполняется");
        }
        boolean hasRates = requestedRates != null && !requestedRates.isEmpty();
        boolean hasPcts = requestedPcts != null && !requestedPcts.isEmpty();
        if (!hasRates && !hasPcts) {
            throw new IllegalArgumentException("Укажите хотя бы одну операцию в opRates или opPcts");
        }
        List<OutboundCmd> cmds;
        LevelChange result;
        String statusToPublish;
        synchronized (ctx) {
            var plan = requireLiveRunning(ctx, runId);
            Map<String, Double> baseMap = new LinkedHashMap<>();
            for (var op : plan.ops()) {
                baseMap.put(op.name(), op.ratePerSec());
            }
            Map<String, Double> next = new LinkedHashMap<>();
            if (!ctx.liveOpRates.isEmpty()) {
                for (var op : plan.ops()) {
                    next.put(op.name(), ctx.liveOpRates.getOrDefault(op.name(), op.ratePerSec()));
                }
            } else {
                double curPct = currentStepLevelPct(runId, plan);
                for (var op : plan.ops()) {
                    next.put(op.name(), roundRate(op.ratePerSec() * curPct / 100.0));
                }
            }
            List<String> changed = new ArrayList<>();
            if (hasPcts) {
                for (var e : requestedPcts.entrySet()) {
                    String name = e.getKey();
                    Double base = baseMap.get(name);
                    if (base == null) {
                        throw new IllegalArgumentException("Операция «" + name + "» не найдена в живом плане прогона");
                    }
                    Double pct = e.getValue();
                    if (pct == null || !Double.isFinite(pct) || pct < 0) {
                        throw new IllegalArgumentException("Некорректный процент для операции «" + name + "»: должно быть число >= 0");
                    }
                    double r = roundRate(base * pct / 100.0);
                    next.put(name, r);
                    changed.add(name + "=" + fmtRate(r));
                }
            }
            if (hasRates) {
                for (var e : requestedRates.entrySet()) {
                    String name = e.getKey();
                    if (!baseMap.containsKey(name)) {
                        throw new IllegalArgumentException("Операция «" + name + "» не найдена в живом плане прогона");
                    }
                    Double r = e.getValue();
                    if (r == null || !Double.isFinite(r) || r < 0) {
                        throw new IllegalArgumentException("Некорректная интенсивность для операции «" + name + "»: должно быть число >= 0");
                    }
                    double rounded = roundRate(r);
                    next.put(name, rounded);
                    changed.add(name + "=" + fmtRate(rounded));
                }
            }
            double totalRate = next.values().stream().mapToDouble(Double::doubleValue).sum();
            double maxRate = plan.maxRatePerSec();
            if (totalRate > maxRate + 1e-6) {
                throw new IllegalArgumentException(String.format(java.util.Locale.ROOT,
                        "Суммарная интенсивность %.2f оп/с превышает потолок %.2f оп/с (%s%%, заданный при старте)",
                        totalRate, maxRate, RunService.fmtPct(plan.maxPct())));
            }
            int vus = totalRate > 0 ? Math.max(1, plan.vusForRate(totalRate)) : 0;
            double requestedPct = plan.totalRatePerSec() > 0 ? totalRate / plan.totalRatePerSec() * 100.0 : 0;
            double applied = plan.levelFor(vus);
            String planJson = plan.planJson(next);
            cmds = buildLivePlanCmds(ctx, runId, planJson, vus);

            ctx.lastTargetVus = vus;
            ctx.softPaused = false;
            ctx.liveOpRates.clear();
            ctx.liveOpRates.putAll(next);
            ctx.liveCustomMix = true;
            refreshLiveSnapshot(ctx);

            String suffix = changed.size() == 1 ? " (" + changed.get(0) + ")"
                    : (changed.size() <= 2 ? " (" + String.join(", ", changed) + ")" : " (изм. " + changed.size() + " оп.)");
            String label = totalRate <= 0 ? "0% (пауза)" : RunService.fmtPct(applied) + "%" + suffix;
            int no = recordLiveStep(runId, plan, applied, label, next, ctx);
            persistControlState(runId, ctx);
            enqueueAllOutbound(ctx, cmds);
            double target = plan.totalRatePerSec() * applied / 100.0;
            logs.addSystem(runId, "INFO", String.format(java.util.Locale.ROOT,
                    "Живое управление (по операциям): %s · %d VU, план %.2f оп/с (%s%%), ступень %d, задал %s",
                    String.join(", ", changed), vus, target, RunService.fmtPct(applied), no, who == null ? "system" : who));
            statusToPublish = runStatusName(ctx);
            result = new LevelChange(requestedPct, applied, vus, no, target, new LinkedHashMap<>(next));
        }
        drainOutboundControl(ctx, Set.copyOf(cmds));
        broadcaster.publishStatus(runId, statusToPublish);
        return result;
    }

    private ru.k6lab.core.k6config.LiveControlPlan requireLiveRunning(Ctx ctx, Long runId) {
        if (ctx.finalized || ctx.stopRequested) {
            throw new IllegalStateException("Запуск уже останавливается или завершён");
        }
        Run run = runService.get(runId);
        var plan = RunService.livePlan(run);
        if (plan == null) {
            throw new IllegalStateException("Запуск выполняется без живого управления интенсивностью: включите его при старте теста");
        }
        if (run.getStatus() != RunStatus.RUNNING || ctx.plannedStart == null) {
            throw new IllegalStateException("Менять интенсивность можно после фактического старта теста");
        }
        return plan;
    }

    private double currentStepLevelPct(Long runId, ru.k6lab.core.k6config.LiveControlPlan plan) {
        List<RunStep> steps = runService.stepsOf(runId);
        if (steps != null && !steps.isEmpty()) {
            return steps.stream().max(java.util.Comparator.comparingInt(RunStep::getStepNo)).get().getLevelPct();
        }
        return 100.0;
    }

    private int recordLiveStep(Long runId, ru.k6lab.core.k6config.LiveControlPlan plan, double applied, String label,
                               Map<String, Double> opRates, Ctx ctx) {
        long settleSec = Math.max(5, Math.min(60, (long) Math.ceil(plan.pacingMs() / 1000.0)));
        return recordDynamicStep(runId, settleSec, applied, label, opRates, ctx);
    }

    private int recordDynamicStep(Long runId, long settleSec, double applied, String label,
                                  Map<String, Double> opRates, Ctx ctx) {
        Instant now = Instant.now();
        List<RunStep> steps = new ArrayList<>(runService.stepsOf(runId));
        steps.sort(java.util.Comparator.comparingInt(RunStep::getStepNo));
        Instant end = steps.isEmpty() ? now.plusSeconds(60) : steps.get(steps.size() - 1).getHoldEndAt();
        if (!end.isAfter(now)) {
            end = now.plusSeconds(1);
        }
        RunStep last = steps.isEmpty() ? null : steps.get(steps.size() - 1);
        List<RunStep> out = new ArrayList<>();
        int no;
        if (last != null && Duration.between(last.getRampStartAt(), now).getSeconds() < LIVE_MIN_STEP_SEC) {
            for (RunStep s : steps) {
                if (s != last) {
                    out.add(copyStep(s));
                }
            }
            no = last.getStepNo();
        } else {
            for (RunStep s : steps) {
                RunStep c = copyStep(s);
                if (s == last) {
                    c.setHoldEndAt(now);
                    if (c.getHoldStartAt().isAfter(now)) {
                        c.setHoldStartAt(now);
                    }
                }
                out.add(c);
            }
            no = last == null ? 1 : last.getStepNo() + 1;
        }
        boolean anyOfflineNow = ctx != null && ctx.gens.values().stream()
                .anyMatch(g -> g.offline || g.status == RunGenerator.Status.LOST);
        RunStep n = new RunStep();
        n.setRunId(runId);
        n.setStepNo(no);
        n.setLabel(label.length() > 64 ? label.substring(0, 63) + "…" : label);
        n.setLevelPct(applied);
        n.setRampStartAt(now);
        Instant holdStart = now.plusSeconds(settleSec);
        n.setHoldStartAt(holdStart.isAfter(end) ? end : holdStart);
        n.setHoldEndAt(end);
        n.setReliable(!anyOfflineNow);
        n.setOpRates(opRates != null ? new LinkedHashMap<>(opRates) : null);
        out.add(n);
        if (ctx != null) {
            ctx.liveStepsModified = true;
        }
        runService.replaceSteps(runId, out);
        syncStepsReliability(runId, now);
        return no;
    }

    /** Синхронизирует флаг reliable в run_step по интервалам отключения генераторов (offlineIntervals) и статусам LOST. */
    private void syncStepsReliability(long runId, Instant evalUntil) {
        List<RunStep> steps = runService.stepsOf(runId);
        if (steps == null || steps.isEmpty()) {
            return;
        }
        List<RunGenerator> rgs = runService.generatorsOf(runId);
        if (rgs == null || rgs.isEmpty()) {
            return;
        }
        boolean changed = false;
        List<RunStep> updated = new ArrayList<>(steps.size());
        for (RunStep s : steps) {
            RunStep copy = copyStep(s);
            Instant stepStart = s.getHoldStartAt();
            Instant stepEnd = s.getHoldEndAt();
            if (copy.isReliable() && stepStart != null && stepEnd != null && evalUntil.isAfter(stepStart)) {
                Instant checkEnd = stepEnd.isAfter(evalUntil) ? evalUntil : stepEnd;
                boolean overlapsOffline = false;
                for (RunGenerator rg : rgs) {
                    if (rg.getOfflineIntervals() != null) {
                        for (RunGenerator.Interval iv : rg.getOfflineIntervals()) {
                            if (iv == null || iv.from() == null) {
                                continue;
                            }
                            Instant ivTo = iv.to() != null ? iv.to() : evalUntil;
                            if (iv.from().isBefore(checkEnd) && ivTo.isAfter(stepStart)) {
                                overlapsOffline = true;
                                break;
                            }
                        }
                    }
                    if (!overlapsOffline && rg.getStatus() == RunGenerator.Status.LOST
                            && (rg.getOfflineIntervals() == null || rg.getOfflineIntervals().isEmpty())) {
                        overlapsOffline = true;
                    }
                    if (overlapsOffline) {
                        break;
                    }
                }
                if (overlapsOffline) {
                    copy.setReliable(false);
                    changed = true;
                }
            }
            updated.add(copy);
        }
        if (changed) {
            runService.replaceSteps(runId, updated);
        }
    }

    private static double roundRate(double v) {
        return Math.round(v * 1000.0) / 1000.0;
    }

    private static String fmtRate(double v) {
        if (v == Math.floor(v)) {
            return String.valueOf((long) v);
        }
        return String.format(java.util.Locale.ROOT, "%.2f", v).replaceAll("0+$", "").replaceAll("\\.$", "");
    }

    private static RunStep copyStep(RunStep s) {
        RunStep c = new RunStep();
        c.setRunId(s.getRunId());
        c.setStepNo(s.getStepNo());
        c.setLabel(s.getLabel());
        c.setLevelPct(s.getLevelPct());
        c.setRampStartAt(s.getRampStartAt());
        c.setHoldStartAt(s.getHoldStartAt());
        c.setHoldEndAt(s.getHoldEndAt());
        c.setReliable(s.isReliable());
        c.setOpRates(s.getOpRates() != null ? new LinkedHashMap<>(s.getOpRates()) : null);
        return c;
    }

    private void sendQuietly(long generatorId, long runId, String kind) {
        if (generatorId <= 0) {
            return;
        }
        OutboundCmd cmd = buildQuietCmd(generatorId, String.valueOf(generatorId), runId, kind);
        if (cmd != null) {
            dispatchOutbound(cmd);
        }
    }

    // ================================================================== отвал и возврат генератора

    @EventListener
    public void onDisconnected(AgentLifecycleEvents.Disconnected ev) {
        for (Ctx ctx : List.copyOf(contexts.values())) {
            GenCtx g = ctx.gens.get(ev.generatorId());
            if (g == null) {
                continue;
            }
            String statusToPublish = null;
            boolean triggerStopAll = false;
            String stopReason = null;
            List<Runnable> postLock = new ArrayList<>(2);
            synchronized (ctx) {
                if (ctx.finalized || g.status.isDone()) {
                    continue;
                }
                List<Runnable> prev = AFTER_CTX_LOCK.get();
                AFTER_CTX_LOCK.set(postLock);
                MDC.put("run_id", String.valueOf(ctx.runId));
                try {
                    if (!ctx.startSent) {
                        fail(ctx, "Потеряна связь с генератором " + g.name + " на этапе подготовки");
                        continue;
                    }
                    if (!g.offline) {
                        Instant now = Instant.now();
                        g.offline = true;
                        g.offlineSince = now;
                        refreshLiveSnapshot(ctx);
                        runService.update(ctx.runId, r -> r.setDegraded(true));
                        runService.updateGenerator(g.rgId, x -> {
                            List<RunGenerator.Interval> l = new ArrayList<>(x.getOfflineIntervals());
                            if (l.stream().noneMatch(iv -> iv != null && iv.to() == null)) {
                                l.add(new RunGenerator.Interval(now, null));
                                x.setOfflineIntervals(l);
                            }
                        });
                        syncStepsReliability(ctx.runId, now.plusMillis(1));
                        logs.addSystem(ctx.runId, "ERROR", "Генератор " + g.name + " отвалился (DEGRADED). Политика: " + ctx.policy.getTitle()
                                + ". Ступени без этого генератора будут помечены недостоверными.");
                        statusToPublish = runStatusName(ctx);
                        if (ctx.policy == Run.FailurePolicy.STOP_ALL && !ctx.stopRequested) {
                            triggerStopAll = true;
                            stopReason = "отвал генератора " + g.name + " (политика: остановить все)";
                        }
                    }
                } finally {
                    MDC.remove("run_id");
                    if (prev != null) {
                        AFTER_CTX_LOCK.set(prev);
                    } else {
                        AFTER_CTX_LOCK.remove();
                    }
                }
            }
            for (Runnable r : postLock) {
                r.run();
            }
            if (statusToPublish != null) {
                broadcaster.publishStatus(ctx.runId, statusToPublish);
            }
            if (triggerStopAll) {
                stop(ctx.runId, stopReason);
            }
        }
    }

    @EventListener
    public void onConnected(AgentLifecycleEvents.Connected ev) {
        for (Ctx ctx : List.copyOf(contexts.values())) {
            GenCtx g = ctx.gens.get(ev.generatorId());
            if (g == null) {
                continue;
            }
            List<Runnable> postLock = new ArrayList<>(2);
            String statusToPublish = null;
            boolean triggerStopAll = false;
            String stopReason = null;
            synchronized (ctx) {
                if (ctx.finalized || g.status.isDone()) {
                    continue;
                }
                List<Runnable> prev = AFTER_CTX_LOCK.get();
                AFTER_CTX_LOCK.set(postLock);
                try {
                    Instant now = Instant.now();
                    boolean wasOffline = g.offline;
                    Instant since = g.offlineSince;
                    g.offline = false;
                    g.offlineSince = null;
                    final boolean[] closedAny = {false};
                    runService.updateGenerator(g.rgId, x -> {
                        List<RunGenerator.Interval> orig = x.getOfflineIntervals();
                        if (orig == null || orig.isEmpty() || orig.stream().noneMatch(iv -> iv != null && iv.to() == null)) {
                            return;
                        }
                        List<RunGenerator.Interval> l = new ArrayList<>(orig.size());
                        for (RunGenerator.Interval iv : orig) {
                            if (iv != null && iv.to() == null) {
                                l.add(new RunGenerator.Interval(iv.from(), now));
                                closedAny[0] = true;
                            } else if (iv != null) {
                                l.add(iv);
                            }
                        }
                        x.setOfflineIntervals(l);
                    });
                    if (wasOffline || closedAny[0]) {
                        syncStepsReliability(ctx.runId, now);
                        logs.addSystem(ctx.runId, "WARN", "Генератор " + g.name + " вернулся"
                                + (since != null ? " (был недоступен с " + since + ")" : ""));
                    }
                    // сверка: агент должен знать этот run, иначе k6 погиб вместе с ним (рестарт агента)
                    Messages.AgentRun agentRun = ev.hello().runs() == null ? null : ev.hello().runs().stream()
                            .filter(r -> r.runId().equals(String.valueOf(ctx.runId)))
                            .findFirst().orElse(null);
                    boolean known = agentRun != null;
                    if (known && !g.status.isDone()) {
                        if (agentRun.state() == Messages.AgentRunState.STARTING || agentRun.state() == Messages.AgentRunState.RUNNING) {
                            g.status = RunGenerator.Status.RUNNING;
                            runService.updateGenerator(g.rgId, x -> x.setStatus(RunGenerator.Status.RUNNING));
                        } else if (agentRun.state() == Messages.AgentRunState.STOPPING) {
                            g.status = RunGenerator.Status.STOPPING;
                            runService.updateGenerator(g.rgId, x -> x.setStatus(RunGenerator.Status.STOPPING));
                        } else if (agentRun.state() == Messages.AgentRunState.PREPARED && !ctx.startSent) {
                            g.status = RunGenerator.Status.PREPARED;
                            runService.updateGenerator(g.rgId, x -> x.setStatus(RunGenerator.Status.PREPARED));
                        }
                    }
                    if (!known && (g.status == RunGenerator.Status.RUNNING || g.status == RunGenerator.Status.STOPPING
                            || g.status == RunGenerator.Status.PREPARED || g.status == RunGenerator.Status.PREPARING)) {
                        g.status = RunGenerator.Status.LOST;
                        runService.updateGenerator(g.rgId, x -> x.setStatus(RunGenerator.Status.LOST));
                        syncStepsReliability(ctx.runId, now);
                        logs.addSystem(ctx.runId, "ERROR", "Агент " + g.name + " не знает этот run (был перезапущен?): генератор потерян");
                        runService.update(ctx.runId, r -> r.setDegraded(true));
                        boolean othersActive = ctx.gens.values().stream().anyMatch(x -> !x.status.isDone());
                        if (othersActive && ctx.policy == Run.FailurePolicy.STOP_ALL && !ctx.stopRequested) {
                            triggerStopAll = true;
                            stopReason = "потеря генератора " + g.name + " (политика: остановить все)";
                        }
                        refreshLiveSnapshot(ctx);
                        checkDone(ctx);
                    } else {
                        if (ctx.stopRequested && !g.status.isDone()) {
                            boolean preStart = !ctx.startSent && !g.startSent
                                    && (g.status == RunGenerator.Status.PREPARING || g.status == RunGenerator.Status.PREPARED);
                            String stopKind = preStart ? "CANCEL_PREPARE" : (ctx.abortRequested ? "ABORT" : "STOP");
                            enqueueOutbound(ctx, buildQuietCmd(g.genId, g.name, ctx.runId, stopKind));
                        } else if (!ctx.stopRequested && g.status == RunGenerator.Status.RUNNING && g.genId > 0) {
                            // Досылаем актуальное состояние живого управления / VU / паузы вернувшемуся RUNNING-агенту
                            AgentSession session = registry.getReady(g.genId).orElse(null);
                            if (session != null) {
                                Run run = runService.get(ctx.runId);
                                var livePlan = RunService.livePlan(run);
                                String rid = String.valueOf(ctx.runId);
                                if (livePlan != null) {
                                    String planJson = (ctx.liveCustomMix && !ctx.liveOpRates.isEmpty())
                                            ? livePlan.planJson(ctx.liveOpRates)
                                            : livePlan.planJson();
                                    int effVus = ctx.softPaused ? 0 : Math.max(0, ctx.lastTargetVus);
                                    String cmdId = UUID.randomUUID().toString();
                                    enqueueOutbound(ctx, new OutboundCmd(session, ctx.runId, g.genId, g.name, cmdId, "LIVE_PLAN",
                                            new Messages.LivePlan(cmdId, rid, planJson, effVus), true));
                                } else if (ctx.externallyControlled) {
                                    if (ctx.softPaused) {
                                        String cmdId = UUID.randomUUID().toString();
                                        Message msg = ctx.gens.size() > 1
                                                ? new Messages.ScaleVus(cmdId, rid, 0)
                                                : new Messages.Pause(cmdId, rid);
                                        enqueueOutbound(ctx, new OutboundCmd(session, ctx.runId, g.genId, g.name, cmdId,
                                                ctx.gens.size() > 1 ? "SCALE_VUS" : "PAUSE", msg, true));
                                    } else {
                                        if (ctx.gens.size() == 1) {
                                            String resumeId = UUID.randomUUID().toString();
                                            enqueueOutbound(ctx, new OutboundCmd(session, ctx.runId, g.genId, g.name, resumeId, "RESUME",
                                                    new Messages.Resume(resumeId, rid), true));
                                        }
                                        if (ctx.lastTargetVus >= 0) {
                                            String scaleId = UUID.randomUUID().toString();
                                            enqueueOutbound(ctx, new OutboundCmd(session, ctx.runId, g.genId, g.name, scaleId, "SCALE_VUS",
                                                    new Messages.ScaleVus(scaleId, rid, Math.max(0, ctx.lastTargetVus)), true));
                                        }
                                    }
                                }
                            }
                        }
                        refreshLiveSnapshot(ctx);
                        statusToPublish = runStatusName(ctx);
                    }
                } finally {
                    if (prev != null) {
                        AFTER_CTX_LOCK.set(prev);
                    } else {
                        AFTER_CTX_LOCK.remove();
                    }
                }
            }
            drainOutbound(ctx);
            for (Runnable r : postLock) {
                r.run();
            }
            if (statusToPublish != null) {
                broadcaster.publishStatus(ctx.runId, statusToPublish);
            }
            if (triggerStopAll) {
                stop(ctx.runId, stopReason);
            }
        }
    }

    /** Сторож: зависшие run закрываем, отсутствующие слишком долго генераторы объявляем потерянными. */
    @Scheduled(fixedDelay = 10_000, initialDelay = 20_000)
    public void watchdog() {
        long cmdCutoff = System.currentTimeMillis() - PENDING_CMD_TTL_MS;
        pendingCmds.entrySet().removeIf(e -> e.getValue().sentAtMs() < cmdCutoff);
        Instant now = Instant.now();
        for (Ctx ctx : List.copyOf(contexts.values())) {
            List<Runnable> postLock = new ArrayList<>(2);
            synchronized (ctx) {
                if (ctx.finalized) {
                    continue;
                }
                List<Runnable> prev = pushAfterCtxLock(postLock);
                try {
                    // пока нагрузка реально не началась (k6 инициализирует скрипт), плановый конец не наступил: добавляем запас на инициализацию
                    // запас нужен, только пока k6 инициализирует скрипт: никто из генераторов ещё не ответил по REST API k6 (он стартует после инициализации).
                    // Как только хоть один ответил, плановый конец считается как обычно, и потерянный генератор объявляется вовремя
                    boolean initializing = !ctx.anchored && settings.prometheus().configured()
                            && ctx.gens.values().stream().noneMatch(g -> g.k6Status != null && !g.k6Status.isEmpty());
                    long initAllowance = initializing ? INIT_ALLOWANCE_SEC : 0;
                    Instant deadline = ctx.stopRequestedAt != null
                            ? ctx.stopRequestedAt.plusSeconds(ctx.gracefulStopSec + 120L)
                            : ctx.plannedStart != null ? ctx.plannedStart.plusSeconds(ctx.totalSec + ctx.gracefulStopSec + lostGraceSec + initAllowance) : null;
                    if (deadline == null || now.isBefore(deadline)) {
                        continue;
                    }
                    boolean anyOffline = ctx.gens.values().stream().anyMatch(g -> g.offline && !g.status.isDone());
                    if (anyOffline) {
                        for (GenCtx g : ctx.gens.values()) {
                            if (g.offline && !g.status.isDone()) {
                                g.status = RunGenerator.Status.LOST;
                                runService.updateGenerator(g.rgId, x -> x.setStatus(RunGenerator.Status.LOST));
                                logs.addSystem(ctx.runId, "ERROR", "Генератор " + g.name + " не вернулся к плановому окончанию теста - потерян");
                            }
                        }
                        refreshLiveSnapshot(ctx);
                        checkDone(ctx);
                    } else if (!ctx.abortRequested) {
                        StrippedUnsent stripped = stripUnsentOnCancelOrStop(ctx);
                        logs.addSystem(ctx.runId, "ERROR", "Тест не завершился к плановому времени + запас - принудительное завершение");
                        ctx.abortRequested = true;
                        for (GenCtx g : ctx.gens.values()) {
                            if (!g.status.isDone() && !stripped.prepareGenerators().contains(g.genId)) {
                                enqueueOutbound(ctx, buildQuietCmd(g.genId, g.name, ctx.runId, "ABORT"));
                            }
                        }
                        // не ответившие на ABORT объявляются потерянными: иначе run остался бы активным навсегда
                        long id = ctx.runId;
                        cancel(ctx.escalation);
                        ctx.escalation = scheduler.schedule(() -> markLost(id), 20, TimeUnit.SECONDS);
                    }
                } finally {
                    popAfterCtxLock(prev);
                }
            }
            drainOutbound(ctx);
            runPostLock(postLock);
        }
    }

    /** Запас сторожа на инициализацию скрипта k6, пока нагрузка не началась. */
    static final long INIT_ALLOWANCE_SEC = 30 * 60;
    /** Сдвиг меньше этого значения - обычный разброс старта, шкалу не двигаем. */
    static final long REANCHOR_MIN_SEC = 2;

    /**
     * Нагрузка реально началась в {@code actualStart} (первая точка метрик в Prometheus). Если это заметно позже плановой точки
     * (k6 долго инициализировал скрипт), шкала запуска - плановый старт, границы ступеней и конец для сторожа - переносится на реальный старт:
     * иначе прогрев, окна итогов и SLA считались бы по времени, когда нагрузки ещё не было.
     */
    public void reanchor(long runId, Instant actualStart) {
        Ctx ctx = contexts.get(runId);
        if (ctx == null) {
            return;
        }
        String statusToPublish = null;
        synchronized (ctx) {
            Run run = runService.get(runId);
            if (run.getInitSec() != null || ctx.plannedStart == null) {
                return;
            }
            Instant oldPlannedStart = ctx.plannedStart;
            long delta = Math.max(0, Duration.between(oldPlannedStart, actualStart).getSeconds());
            if (delta < REANCHOR_MIN_SEC) {
                runService.update(runId, r -> r.setInitSec((int) delta));
                ctx.anchored = true;
                return;
            }
            Instant newStart = oldPlannedStart.plusSeconds(delta);
            List<RunStep> existing = new ArrayList<>(runService.stepsOf(runId));
            existing.sort(java.util.Comparator.comparingInt(RunStep::getStepNo));
            boolean dynamicControl = ctx.externallyControlled || RunService.livePlan(run) != null || ctx.liveStepsModified;
            List<RunStep> shifted = new ArrayList<>(existing.size());
            for (int i = 0; i < existing.size(); i++) {
                RunStep s = existing.get(i);
                RunStep n = copyStep(s);
                if (!dynamicControl) {
                    // Статический многоступенчатый сценарий k6: все ступени рассчитаны от plannedStart
                    n.setRampStartAt(s.getRampStartAt().plusSeconds(delta));
                    n.setHoldStartAt(s.getHoldStartAt().plusSeconds(delta));
                    n.setHoldEndAt(s.getHoldEndAt().plusSeconds(delta));
                } else {
                    // В живом / externally-controlled режиме уже записанные wall-clock переходы не сдвигаем в будущее:
                    // двигаем только старт 1-й ступени (если он производный от plannedStart) и открытый конец прогона у последней ступени.
                    boolean isFirst = (i == 0);
                    boolean isLast = (i == existing.size() - 1);
                    Instant updatedEnd = isLast ? s.getHoldEndAt().plusSeconds(delta) : s.getHoldEndAt();
                    n.setHoldEndAt(updatedEnd);
                    if (isFirst && !s.getRampStartAt().isAfter(oldPlannedStart)) {
                        Instant shiftedRamp = s.getRampStartAt().plusSeconds(delta);
                        Instant shiftedHold = s.getHoldStartAt().plusSeconds(delta);
                        n.setRampStartAt(shiftedRamp.isAfter(updatedEnd) ? updatedEnd : shiftedRamp);
                        n.setHoldStartAt(shiftedHold.isAfter(updatedEnd) ? updatedEnd : shiftedHold);
                    }
                }
                shifted.add(n);
            }
            runService.updatePlannedStartAndSteps(runId, newStart, (int) delta, shifted);
            ctx.plannedStart = newStart;
            ctx.anchored = true;
            logs.addSystem(runId, "INFO", "Инициализация скрипта k6 заняла " + delta + " с: шкала запуска сдвинута на реальное начало нагрузки");
            statusToPublish = runStatusName(ctx);
        }
        if (statusToPublish != null) {
            broadcaster.publishStatus(runId, statusToPublish);
        }
    }

    // ================================================================== восстановление после рестарта

    /** После рестарта сервера восстанавливаем контексты активных run: агенты переподключатся и досылают события. */
    @EventListener(ApplicationReadyEvent.class)
    public void recoverAll() {
        int reconciled = reservation.reconcileActiveSlots();
        if (reconciled > 0) {
            log.info("При старте скорректирован active_runs у {} генераторов по фактическим слотам run_generator", reconciled);
        }
        List<Run> active = runService.activeRuns();
        for (Run r : active) {
            if (r.getStatus() == RunStatus.QUEUED) {
                continue;
            }
            Ctx ctx = recoverContext(r.getId());
            if (ctx != null) {
                log.info("Run {} ({}) восстановлен после рестарта сервера", r.getId(), r.getStatus());
                logs.addSystem(r.getId(), "WARN", "Сервер перезапущен: ожидаем переподключения агентов");
                scheduler.schedule(() -> recoveryCheck(r.getId()), 90, TimeUnit.SECONDS);
            }
        }
    }

    private Ctx recoverContext(long runId) {
        Ctx fast = contexts.get(runId);
        if (fast != null) {
            return fast;
        }
        List<Runnable> postLock = new ArrayList<>(2);
        Ctx recovered;
        synchronized (recoveryLockFor(runId)) {
            Ctx existing = contexts.get(runId);
            if (existing != null) {
                return existing;
            }
            Run run;
            try {
                run = runService.get(runId);
            } catch (IllegalArgumentException e) {
                return null;
            }
            if (run.getStatus() == RunStatus.QUEUED || run.getStatus().isTerminal()) {
                return null;
            }
            Ctx ctx = newCtx(run, runService.snapshot(run));
            Map<String, Object> req = run.getRequest() != null ? run.getRequest() : Map.of();
            var livePlan = RunService.livePlan(run);
            List<RunGenerator> dbGens = runService.generatorsOf(runId);
            List<RunStep> existingSteps = runService.stepsOf(runId);
            RunStep lastStep = null;
            if (existingSteps != null && !existingSteps.isEmpty()) {
                if (existingSteps.size() > 1) {
                    ctx.liveStepsModified = true;
                }
                lastStep = existingSteps.stream().max(java.util.Comparator.comparingInt(RunStep::getStepNo)).orElse(null);
                if (lastStep != null && lastStep.getOpRates() != null && !lastStep.getOpRates().isEmpty()) {
                    ctx.liveOpRates.putAll(lastStep.getOpRates());
                }
            }
            // Восстанавливаем softPaused, liveCustomMix и lastTargetVus из run.request либо по последним ступеням и счётчикам генераторов
            if (req.get("softPaused") instanceof Boolean sp) {
                ctx.softPaused = sp;
            } else if (lastStep != null && lastStep.getLevelPct() == 0.0
                    && lastStep.getLabel() != null && lastStep.getLabel().contains("пауза")) {
                ctx.softPaused = true;
            }
            if (req.get("liveCustomMix") instanceof Boolean lcm) {
                ctx.liveCustomMix = lcm;
            } else if (livePlan != null && lastStep != null && !ctx.liveOpRates.isEmpty() && lastStep.getLevelPct() > 0) {
                double stepPct = lastStep.getLevelPct();
                for (var op : livePlan.ops()) {
                    double expectedProp = roundRate(op.ratePerSec() * stepPct / 100.0);
                    double actualRate = ctx.liveOpRates.getOrDefault(op.name(), expectedProp);
                    if (Math.abs(actualRate - expectedProp) > 1e-2) {
                        ctx.liveCustomMix = true;
                        break;
                    }
                }
            }
            if (req.get("lastTargetVus") instanceof Number tv && tv.intValue() >= 0) {
                ctx.lastTargetVus = tv.intValue();
            } else if (livePlan != null && lastStep != null) {
                if (!ctx.softPaused) {
                    ctx.lastTargetVus = livePlan.vusFor(lastStep.getLevelPct());
                } else if (existingSteps != null) {
                    RunStep prevActive = existingSteps.stream()
                            .filter(s -> s.getLevelPct() > 0)
                            .max(java.util.Comparator.comparingInt(RunStep::getStepNo))
                            .orElse(null);
                    if (prevActive != null) {
                        ctx.lastTargetVus = livePlan.vusFor(prevActive.getLevelPct());
                    } else if (req.get(RunService.LIVE_KEY) instanceof Map<?, ?> lm && lm.get("startPct") instanceof Number sn) {
                        ctx.lastTargetVus = livePlan.vusFor(sn.doubleValue());
                    }
                }
            } else if (ctx.externallyControlled) {
                long lastVusSum = dbGens.stream()
                        .mapToLong(rg -> rg.getLastVus() != null ? Math.max(0L, rg.getLastVus()) : 0L)
                        .sum();
                if (lastVusSum > 0) {
                    ctx.lastTargetVus = (int) lastVusSum;
                }
            }
            Instant recoveredAt = Instant.now();
            boolean missingGeneratorDetected = false;
            for (RunGenerator rg : dbGens) {
                GenCtx g = genCtx(rg);
                if (rg.getGeneratorId() == null) {
                    g.offline = true;
                    g.offlineSince = recoveredAt;
                    if (!g.status.isDone()) {
                        g.status = RunGenerator.Status.LOST;
                        runService.updateGenerator(g.rgId, x -> x.setStatus(RunGenerator.Status.LOST));
                        missingGeneratorDetected = true;
                    }
                    ctx.gens.put(g.genId, g);
                    continue;
                }
                g.offline = !g.status.isDone() && !registry.isConnected(rg.getGeneratorId());
                g.offlineSince = g.offline ? recoveredAt : null;
                if (g.offline) {
                    // фиксируем открытый offline-интервал в БД, чтобы StepResultService.reliable() видел простой после рестарта
                    runService.updateGenerator(g.rgId, x -> {
                        List<RunGenerator.Interval> l = new ArrayList<>(x.getOfflineIntervals());
                        boolean hasOpen = l.stream().anyMatch(iv -> iv != null && iv.to() == null);
                        if (!hasOpen) {
                            l.add(new RunGenerator.Interval(recoveredAt, null));
                            x.setOfflineIntervals(l);
                        }
                    });
                } else if (rg.getOfflineIntervals() != null
                        && rg.getOfflineIntervals().stream().anyMatch(iv -> iv != null && iv.to() == null)) {
                    runService.updateGenerator(g.rgId, x -> {
                        List<RunGenerator.Interval> orig = x.getOfflineIntervals();
                        if (orig == null || orig.isEmpty()) {
                            return;
                        }
                        List<RunGenerator.Interval> closed = new ArrayList<>(orig.size());
                        for (RunGenerator.Interval iv : orig) {
                            if (iv != null) {
                                closed.add(iv.to() == null ? new RunGenerator.Interval(iv.from(), recoveredAt) : iv);
                            }
                        }
                        x.setOfflineIntervals(closed);
                    });
                }
                ctx.gens.put(rg.getGeneratorId(), g);
            }
            if (missingGeneratorDetected) {
                runService.update(runId, r -> r.setDegraded(true));
            }
            refreshLiveSnapshot(ctx);
            synchronized (ctx) {
                Ctx concurrent = contexts.putIfAbsent(runId, ctx);
                if (concurrent != null) {
                    return concurrent;
                }
                List<Runnable> prev = pushAfterCtxLock(postLock);
                try {
                    if (run.getStatus() == RunStatus.PREPARING && !ctx.startSent) {
                        // подготовка была прервана рестартом: безопаснее провалить, чем гадать
                        ctx.prepareTimeout = scheduler.schedule(() -> onPrepareTimeout(runId), 60, TimeUnit.SECONDS);
                    } else if (run.getStatus() == RunStatus.PREPARING && run.getPlannedStartAt() != null) {
                        ctx.startTimer = scheduler.schedule(() -> onStartTime(runId), Math.max(0, Duration.between(Instant.now(), run.getPlannedStartAt()).toMillis()), TimeUnit.MILLISECONDS);
                    } else if (run.getStatus() == RunStatus.STOPPING) {
                        ctx.stopRequested = true;
                        ctx.abortRequested = run.getStopReason() != null && run.getStopReason().contains("(Abort)");
                        ctx.stopRequestedAt = Instant.now();
                        for (GenCtx g : ctx.gens.values()) {
                            if (!g.status.isDone() && !g.offline && g.genId > 0) {
                                enqueueOutbound(ctx, buildQuietCmd(g.genId, g.name, runId, ctx.abortRequested ? "ABORT" : "STOP"));
                            }
                        }
                        ctx.escalation = scheduler.schedule(() -> escalate(runId), ctx.gracefulStopSec + 60L, TimeUnit.SECONDS);
                    }
                    // сверка с агентами, которые успели переподключиться до recoverAll()
                    if (!ctx.finalized) {
                        boolean changed = missingGeneratorDetected;
                        for (GenCtx g : ctx.gens.values()) {
                            if (g.status.isDone() || g.genId <= 0) {
                                continue;
                            }
                            var sOpt = registry.getReady(g.genId);
                            if (sOpt.isPresent() && sOpt.get().lastHello() != null) {
                                Messages.Hello hello = sOpt.get().lastHello();
                                Messages.AgentRun agentRun = hello.runs() == null ? null : hello.runs().stream()
                                        .filter(r -> r.runId().equals(String.valueOf(runId)))
                                        .findFirst().orElse(null);
                                boolean known = agentRun != null;
                                if (known && (agentRun.state() == Messages.AgentRunState.STARTING || agentRun.state() == Messages.AgentRunState.RUNNING)) {
                                    g.status = RunGenerator.Status.RUNNING;
                                    runService.updateGenerator(g.rgId, x -> x.setStatus(RunGenerator.Status.RUNNING));
                                } else if (!known) {
                                    g.status = RunGenerator.Status.LOST;
                                    runService.updateGenerator(g.rgId, x -> x.setStatus(RunGenerator.Status.LOST));
                                    logs.addSystem(runId, "ERROR", "Агент " + g.name + " после рестарта не знает этот run: генератор потерян");
                                    runService.update(runId, r -> r.setDegraded(true));
                                    changed = true;
                                }
                            }
                        }
                        refreshLiveSnapshot(ctx);
                        if (changed) {
                            checkDone(ctx);
                        }
                    }
                } finally {
                    popAfterCtxLock(prev);
                }
            }
            recovered = ctx;
        }
        drainOutbound(recovered);
        runPostLock(postLock);
        return recovered;
    }

    /** Через 90 с после рестарта: генераторы, так и не вернувшиеся, считаем отвалившимися (DEGRADED). */
    private void recoveryCheck(long runId) {
        Ctx ctx = contexts.get(runId);
        if (ctx == null) {
            return;
        }
        String stopReason = null;
        synchronized (ctx) {
            if (ctx.finalized) {
                return;
            }
            boolean markedDegraded = false;
            for (GenCtx g : ctx.gens.values()) {
                if (!g.status.isDone() && (g.genId <= 0 || !registry.isConnected(g.genId))) {
                    if (!markedDegraded) {
                        runService.update(runId, r -> r.setDegraded(true));
                        markedDegraded = true;
                    }
                    logs.addSystem(runId, "ERROR", "Генератор " + g.name + " не переподключился после рестарта сервера");
                    if (ctx.policy == Run.FailurePolicy.STOP_ALL && !ctx.stopRequested && stopReason == null) {
                        stopReason = "генератор " + g.name + " не вернулся после рестарта сервера";
                    }
                }
            }
        }
        if (stopReason != null) {
            stop(runId, stopReason);
        }
    }

    // ================================================================== вспомогательное

    private String runStatusName(Ctx ctx) {
        RunStatus st = ctx.status;
        if (st != null) {
            return st.name();
        }
        try {
            return runService.get(ctx.runId).getStatus().name();
        } catch (RuntimeException e) {
            return "?";
        }
    }

    private static void cancel(ScheduledFuture<?> f) {
        if (f != null) {
            f.cancel(false);
        }
    }

    // ================================================================== чтение для UI

    /** Живое состояние генератора в run (счётчики из K6_STATUS). */
    public record LiveGen(long generatorId, String name, String status, long vus, long vusMax, long iterations, long dropped,
                          String k6Status, boolean offline) {
    }

    public List<LiveGen> liveGenerators(long runId) {
        Ctx ctx = contexts.get(runId);
        return ctx == null ? List.of() : ctx.liveGenSnapshot;
    }

    public boolean isActive(long runId) {
        return contexts.containsKey(runId);
    }

    public boolean supportsControl(long runId) {
        Ctx ctx = contexts.get(runId);
        return ctx != null && ctx.externallyControlled;
    }

    Set<Long> activeRunIds() {
        return Set.copyOf(contexts.keySet());
    }
}
