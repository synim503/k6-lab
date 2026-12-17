package ru.k6lab.server.run;

import jakarta.persistence.EntityManager;
import jakarta.persistence.LockTimeoutException;
import jakarta.persistence.PessimisticLockException;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.dao.PessimisticLockingFailureException;
import org.springframework.dao.QueryTimeoutException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;
import ru.k6lab.core.runstate.RunStatus;
import ru.k6lab.core.segment.ExecutionSegments;
import ru.k6lab.server.agent.AgentSessionRegistry;
import ru.k6lab.server.generator.Generator;
import ru.k6lab.server.generator.GeneratorRepository;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.function.Supplier;

/**
 * Захват генераторов под run. Явно выбранные генераторы блокируются {@code SELECT ... ORDER BY id FOR UPDATE}
 * с коротким {@code lock_timeout = '2s'} (чтобы 1-мс пульс агента не вызывал ложный пропуск в очереди FIFO),
 * а запуски по числу генераторов ({@code poolMode = true}) подбирают любые подключённые свободные хосты динамически
 * через {@code FOR UPDATE SKIP LOCKED}.
 */
@Service
public class RunReservation {

    /** Порт REST API k6 на генераторе: 6565 + число уже идущих там run (у каждого k6 свой порт). */
    public static final int BASE_API_PORT = 6565;

    private final RunRepository runs;
    private final RunGeneratorRepository runGenerators;
    private final GeneratorRepository generators;
    private final AgentSessionRegistry registry;
    private final TransactionTemplate tx;
    private final EntityManager em;

    public RunReservation(RunRepository runs, RunGeneratorRepository runGenerators, GeneratorRepository generators,
                          AgentSessionRegistry registry) {
        this(runs, runGenerators, generators, registry, null, null);
    }

    @Autowired
    public RunReservation(RunRepository runs, RunGeneratorRepository runGenerators, GeneratorRepository generators,
                          AgentSessionRegistry registry, PlatformTransactionManager txm, EntityManager em) {
        this.runs = runs;
        this.runGenerators = runGenerators;
        this.generators = generators;
        this.registry = registry;
        this.tx = txm != null ? new TransactionTemplate(txm) : null;
        this.em = em;
    }

    private <T> T inTx(Supplier<T> fn) {
        return tx != null ? tx.execute(st -> fn.get()) : fn.get();
    }

    @SuppressWarnings("unchecked")
    public Optional<List<RunGenerator>> reserve(Long runId) {
        try {
            return inTx(() -> reserveInternal(runId));
        } catch (PessimisticLockingFailureException | QueryTimeoutException
                 | LockTimeoutException | PessimisticLockException e) {
            return Optional.empty();
        }
    }

    @SuppressWarnings("unchecked")
    private Optional<List<RunGenerator>> reserveInternal(Long runId) {
        if (em != null) {
            em.createNativeQuery("SET LOCAL lock_timeout = '2s'").executeUpdate();
        }
        Run run = runs.findById(runId).orElseThrow();
        if (run.getStatus() != RunStatus.QUEUED) {
            return Optional.empty();
        }
        Map<String, Object> req = run.getRequest() != null ? run.getRequest() : Map.of();
        List<Map<String, Object>> sel = req.get("generators") instanceof List<?> l
                ? (List<Map<String, Object>>) l : List.of();
        boolean poolMode = Boolean.TRUE.equals(req.get("poolMode"));

        List<Generator> picked = new ArrayList<>();
        List<Integer> weights = new ArrayList<>();

        if (poolMode) {
            int need = req.get("generatorCount") instanceof Number n && n.intValue() >= 1
                    ? n.intValue() : Math.max(1, sel.size());
            List<Generator> connectedAvail = generators.lockPoolAvailable().stream()
                    .filter(g -> registry.isConnected(g.getId()))
                    .toList();
            if (connectedAvail.size() < need) {
                return Optional.empty();
            }
            Map<Long, Generator> availById = new HashMap<>();
            for (Generator g : connectedAvail) {
                availById.put(g.getId(), g);
            }
            Set<Long> chosenIds = new HashSet<>();
            for (Map<String, Object> m : sel) {
                if (picked.size() >= need) {
                    break;
                }
                long candId = ((Number) m.get("id")).longValue();
                Generator g = availById.get(candId);
                if (g != null && chosenIds.add(candId)) {
                    picked.add(g);
                    int w = m.get("weight") instanceof Number wn ? Math.max(1, wn.intValue()) : 1;
                    weights.add(w);
                }
            }
            for (Generator g : connectedAvail) {
                if (picked.size() >= need) {
                    break;
                }
                if (chosenIds.add(g.getId())) {
                    picked.add(g);
                    weights.add(1);
                }
            }
            if (picked.size() < need) {
                return Optional.empty();
            }
            Map<String, Object> updatedReq = new LinkedHashMap<>(req);
            List<Map<String, Object>> updatedSel = new ArrayList<>(picked.size());
            for (int i = 0; i < picked.size(); i++) {
                updatedSel.add(Map.of("id", picked.get(i).getId(), "weight", weights.get(i)));
            }
            updatedReq.put("generators", updatedSel);
            run.setRequest(updatedReq);
        } else {
            if (sel.isEmpty()) {
                return Optional.empty();
            }
            List<Long> sortedIds = sel.stream()
                    .map(m -> ((Number) m.get("id")).longValue())
                    .distinct()
                    .sorted()
                    .toList();
            for (Long gid : sortedIds) {
                if (!registry.isConnected(gid)) {
                    return Optional.empty();
                }
            }
            Map<Long, Generator> locked = new HashMap<>();
            generators.lockExplicit(sortedIds).forEach(g -> locked.put(g.getId(), g));
            if (locked.size() < sortedIds.size()) {
                return Optional.empty();
            }
            for (Map<String, Object> m : sel) {
                Generator g = locked.get(((Number) m.get("id")).longValue());
                if (g == null || !registry.isConnected(g.getId())) {
                    return Optional.empty();
                }
                picked.add(g);
                weights.add(((Number) m.get("weight")).intValue());
            }
        }

        ExecutionSegments.Plan plan = ExecutionSegments.weighted(weights);
        List<RunGenerator> out = new ArrayList<>();
        List<Map<String, Object>> info = new ArrayList<>();
        Map<String, Set<Integer>> hostPortsCache = new HashMap<>();
        for (int i = 0; i < picked.size(); i++) {
            Generator g = picked.get(i);
            RunGenerator rg = new RunGenerator();
            rg.setRunId(run.getId());
            rg.setGeneratorId(g.getId());
            rg.setGeneratorName(g.getName());
            rg.setSeqIndex(i);
            rg.setWeight(weights.get(i));
            rg.setSegmentStart(plan.start(i).toString());
            rg.setSegmentEnd(plan.end(i).toString());
            rg.setStatus(RunGenerator.Status.RESERVED);
            rg.setSlotReleased(false);
            Set<Integer> usedPorts = new HashSet<>(runGenerators.activePortsByGeneratorId(g.getId()));
            String hostKey = g.getHost() == null ? "" : g.getHost().trim().toLowerCase();
            Set<Integer> sameHostPorts = null;
            if (!hostKey.isEmpty()) {
                sameHostPorts = hostPortsCache.computeIfAbsent(hostKey,
                        hk -> new HashSet<>(runGenerators.activePortsByHost(hk)));
                usedPorts.addAll(sameHostPorts);
            }
            int apiPort = BASE_API_PORT;
            while (usedPorts.contains(apiPort)) {
                apiPort++;
            }
            if (sameHostPorts != null) {
                sameHostPorts.add(apiPort);
            }
            rg.setK6ApiPort(apiPort);
            generators.incrementActiveRuns(g.getId());
            out.add(runGenerators.saveAndFlush(rg));
            Map<String, Object> gi = new LinkedHashMap<>();
            gi.put("id", g.getId());
            gi.put("name", g.getName());
            gi.put("weight", weights.get(i));
            gi.put("segment", rg.segment());
            info.add(gi);
        }
        Map<String, Object> snap = new LinkedHashMap<>(run.getSnapshot());
        snap.put("generators", info);
        snap.put("segmentSequence", plan.sequence());
        run.setSnapshot(snap);
        run.transitionTo(RunStatus.PREPARING);
        runs.save(run);
        return Optional.of(out);
    }

    /** Выбранные для run генераторы, которых больше нет (удалены, пока run ждал в очереди): такой run не запустится никогда. */
    @Transactional(readOnly = true)
    @SuppressWarnings("unchecked")
    public List<Long> missingGenerators(Long runId) {
        Run run = runs.findById(runId).orElse(null);
        if (run == null || run.getRequest() == null) {
            return List.of();
        }
        Map<String, Object> req = run.getRequest();
        if (Boolean.TRUE.equals(req.get("poolMode"))) {
            int need = req.get("generatorCount") instanceof Number n && n.intValue() >= 1 ? n.intValue() : 1;
            return generators.count() < need ? List.of(-1L) : List.of();
        }
        if (!(req.get("generators") instanceof List<?> sel)) {
            return List.of();
        }
        List<Long> missing = new ArrayList<>();
        for (Map<String, Object> m : (List<Map<String, Object>>) sel) {
            long id = ((Number) m.get("id")).longValue();
            if (!generators.existsById(id)) {
                missing.add(id);
            }
        }
        return missing;
    }

    /**
     * Проверяет, заблокирован ли запуск из-за недоступности/обслуживания целевых генераторов (а не просто из-за занятости
     * текущим идущим тестом). Если генераторы в сети и лишь заняты другими тестами — возвращает {@link Optional#empty()}.
     */
    @Transactional(readOnly = true)
    @SuppressWarnings("unchecked")
    public Optional<String> unreservableReason(Long runId) {
        Run run = runs.findById(runId).orElse(null);
        if (run == null || run.getRequest() == null) {
            return Optional.empty();
        }
        Map<String, Object> req = run.getRequest();
        List<Generator> all = generators.findAll();
        if (Boolean.TRUE.equals(req.get("poolMode"))) {
            List<?> sel = req.get("generators") instanceof List<?> l ? l : List.of();
            int need = req.get("generatorCount") instanceof Number n && n.intValue() >= 1
                    ? n.intValue() : Math.max(1, sel.size());
            long healthyConnected = all.stream()
                    .filter(g -> g.getStatus() == Generator.Status.ONLINE
                            && !g.isMaintenance()
                            && registry.isConnected(g.getId()))
                    .count();
            if (healthyConnected < need) {
                return Optional.of("Таймаут ожидания в очереди: подключённых генераторов вне обслуживания "
                        + healthyConnected + ", а требуется " + need);
            }
            return Optional.empty();
        }
        if (!(req.get("generators") instanceof List<?> sel)) {
            return Optional.empty();
        }
        Map<Long, Generator> byId = new HashMap<>();
        all.forEach(g -> byId.put(g.getId(), g));
        List<String> unavailable = new ArrayList<>();
        for (Map<String, Object> m : (List<Map<String, Object>>) sel) {
            long id = ((Number) m.get("id")).longValue();
            Generator g = byId.get(id);
            if (g == null) {
                unavailable.add("#" + id + " (удалён)");
            } else if (g.isMaintenance()) {
                unavailable.add(g.getName() + " (в обслуживании)");
            } else if (g.getStatus() != Generator.Status.ONLINE || !registry.isConnected(id)) {
                unavailable.add(g.getName() + " (нет связи с агентом)");
            }
        }
        if (!unavailable.isEmpty()) {
            return Optional.of("Таймаут ожидания в очереди: генераторы недоступны — " + String.join(", ", unavailable));
        }
        return Optional.empty();
    }

    /** Идемпотентно освобождает слоты всех генераторов run (по флагу slot_released = false -> true). */
    @Transactional
    public void releaseRun(Long runId) {
        if (runId == null) {
            return;
        }
        List<RunGenerator> rgs = new ArrayList<>(runGenerators.findByRunIdOrderBySeqIndexAsc(runId));
        rgs.sort(java.util.Comparator.comparing(rg -> rg.getGeneratorId() == null ? Long.MAX_VALUE : rg.getGeneratorId()));
        for (RunGenerator rg : rgs) {
            if (!rg.isSlotReleased() && runGenerators.markSlotReleased(rg.getId()) > 0 && rg.getGeneratorId() != null) {
                generators.decrementActiveRuns(rg.getGeneratorId());
            }
        }
    }

    /** Освобождает генераторы run (active_runs - 1) атомарным UPDATE в стабильном порядке id. */
    @Transactional
    public void release(List<Long> generatorIds) {
        if (generatorIds == null || generatorIds.isEmpty()) {
            return;
        }
        generatorIds.stream().filter(java.util.Objects::nonNull).sorted().forEach(generators::decrementActiveRuns);
    }

    /** На старте сервера закрывает осиротевшие слоты завершённых запусков и выравнивает generator.active_runs по run_generator. */
    @Transactional
    public int reconcileActiveSlots() {
        runGenerators.releaseOrphanedSlots();
        return generators.reconcileActiveRuns();
    }
}
