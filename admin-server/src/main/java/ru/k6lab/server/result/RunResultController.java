package ru.k6lab.server.result;

import org.springframework.http.ContentDisposition;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.stereotype.Controller;
import org.springframework.ui.Model;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.servlet.mvc.support.RedirectAttributes;
import ru.k6lab.server.run.Run;
import ru.k6lab.server.run.RunService;

import java.nio.charset.StandardCharsets;

/** Результаты запуска: итоги по ступеням, вывод инженера, отчёты HTML/PDF. */
@Controller
@RequestMapping("/runs/{id}")
public class RunResultController {

    static final java.util.List<String> CONCLUSIONS = java.util.List.of("Нагрузка выдерживается", "Есть нарушения SLA",
            "Деградация", "Результат недостоверен");

    private final RunService runService;
    private final StepResultService results;
    private final ReportService reports;

    public RunResultController(RunService runService, StepResultService results, ReportService reports) {
        this.runService = runService;
        this.results = results;
        this.reports = reports;
    }

    /** htmx-фрагмент вкладки «Результаты» (включая предварительные итоги во время выполнения теста). */
    @GetMapping("/results")
    public String panel(@PathVariable Long id,
                        @RequestParam(defaultValue = "false") boolean refresh,
                        Model model) {
        Run run = runService.get(id);
        boolean terminal = run.getStatus().isTerminal();
        boolean livePreview = !terminal && (run.getStatus() == ru.k6lab.core.runstate.RunStatus.RUNNING
                || run.getStatus() == ru.k6lab.core.runstate.RunStatus.STOPPING);
        ResultData data;
        if (terminal) {
            data = results.getOrCompute(id);
        } else if (livePreview) {
            data = results.preview(id, refresh);
        } else {
            data = results.load(id).orElse(null);
        }
        model.addAttribute("run", run);
        model.addAttribute("fmt", new ReportFormat());
        model.addAttribute("conclusions", CONCLUSIONS);
        model.addAttribute("data", data);
        model.addAttribute("customChecksConfig", results.getEffectiveCustomChecks(run, runService.snapshot(run)));
        model.addAttribute("terminal", terminal);
        model.addAttribute("livePreview", livePreview);
        return "runs/_results :: results";
    }

    @PostMapping("/results/recompute")
    public String recompute(@PathVariable Long id, RedirectAttributes ra) {
        try {
            results.compute(id);
            ra.addFlashAttribute("info", "Итоги пересчитаны");
        } catch (RuntimeException e) {
            ra.addFlashAttribute("error", "Не удалось пересчитать итоги: " + e.getMessage());
        }
        return "redirect:/runs/" + id + "#results";
    }

    @PostMapping("/conclusion")
    public String conclusion(@PathVariable Long id, @RequestParam(required = false) String conclusion,
                             @RequestParam(required = false) String comment, RedirectAttributes ra) {
        runService.setConclusion(id, conclusion, comment);
        ra.addFlashAttribute("info", "Вывод сохранён");
        return "redirect:/runs/" + id + "#results";
    }

    @GetMapping(value = "/report.html", produces = MediaType.TEXT_HTML_VALUE)
    public ResponseEntity<byte[]> html(@PathVariable Long id, @RequestParam(defaultValue = "false") boolean download,
                                       @RequestParam(required = false) String time,
                                       @RequestParam(required = false) String sort,
                                       @RequestParam(required = false) String dir,
                                       @RequestParam(required = false) String warmup,
                                       @RequestParam(required = false) Long fromOffset,
                                       @RequestParam(required = false) Long toOffset,
                                       @RequestParam(required = false) String preset,
                                       @RequestParam(required = false) Integer stepNo,
                                       @RequestParam(required = false) Integer fromStepNo,
                                       @RequestParam(required = false) Integer toStepNo,
                                       @RequestParam(defaultValue = "false") boolean stepHoldOnly,
                                       @RequestParam(required = false) String startIso,
                                       @RequestParam(required = false) String endIso,
                                       @RequestParam(required = false) String title,
                                       @RequestParam(required = false) String sections,
                                       @RequestParam(required = false) Boolean includeCharts,
                                       @RequestParam(name = "excludeChart", required = false) java.util.List<String> excludeCharts,
                                       @RequestParam(defaultValue = "false") boolean overrideExcluded,
                                       @RequestParam(name = "onlyChart", required = false) java.util.List<String> onlyCharts,
                                       @RequestParam(name = "chartCategory", required = false) java.util.List<String> chartCategories) {
        Run run = runService.get(id);
        ReportService.ReportWindow win = reports.resolveRange(run, new ReportService.RangeRequest(
                preset, stepNo, fromStepNo, toStepNo, stepHoldOnly, startIso, endIso, fromOffset, toOffset));
        ReportConfig cfg = buildQueryConfig(run, title, sections, includeCharts, excludeCharts, overrideExcluded, time, warmup, sort, dir, win);
        java.util.function.Predicate<String> onlyPred = ReportService.buildOnlyChartsPredicate(onlyCharts);
        java.util.Set<String> catSet = ReportService.buildChartCategorySet(chartCategories);
        byte[] body = reports.renderHtml(id, cfg, onlyPred, catSet, absTime(time), parseSortBy(sort), parseSortDir(dir),
                parseSkipWarmup(warmup), win.startOffsetSec(), win.endOffsetSec())
                .getBytes(StandardCharsets.UTF_8);
        ResponseEntity.BodyBuilder b = ResponseEntity.ok().contentType(new MediaType("text", "html", StandardCharsets.UTF_8));
        if (download) {
            b.header(HttpHeaders.CONTENT_DISPOSITION, ContentDisposition.attachment().filename("run-" + id + "-report.html").build().toString());
        }
        return b.body(body);
    }

    private static ReportConfig buildQueryConfig(Run run, String title, String sectionsCsv, Boolean includeCharts,
                                                 java.util.List<String> excludeCharts, boolean overrideExcluded,
                                                 String time, String warmup,
                                                 String sort, String dir, ReportService.ReportWindow win) {
        java.util.List<String> effExcluded = overrideExcluded
                ? (excludeCharts != null ? excludeCharts : java.util.List.of())
                : excludeCharts;
        boolean anyOverride = title != null || (sectionsCsv != null && !sectionsCsv.isBlank())
                || includeCharts != null || overrideExcluded || (excludeCharts != null && !excludeCharts.isEmpty());
        if (!anyOverride) {
            return null;
        }
        java.util.List<String> parsedSections = (sectionsCsv == null || sectionsCsv.isBlank())
                ? null
                : java.util.Arrays.stream(sectionsCsv.split(",")).map(String::trim).filter(s -> !s.isEmpty()).toList();
        return ReportService.buildExportConfig(run, title, parsedSections, includeCharts, effExcluded,
                time, warmup, sort, dir, win.startOffsetSec(), win.endOffsetSec());
    }

    /** Ось времени графиков: abs - часы, rel - минуты от начала теста, не задано - как в настройках. */
    private static Boolean absTime(String time) {
        return time == null || time.isBlank() ? null : "abs".equalsIgnoreCase(time.trim());
    }

    /** Прогрев на графиках: skip/after/true - от конца прогрева, include/all/false - с начала теста, пусто - из настроек. */
    private static Boolean parseSkipWarmup(String warmup) {
        if (warmup == null || warmup.isBlank()) {
            return null;
        }
        String v = warmup.trim().toLowerCase(java.util.Locale.ROOT);
        if ("skip".equals(v) || "after".equals(v) || "true".equals(v) || "1".equals(v)) {
            return Boolean.TRUE;
        }
        if ("include".equals(v) || "all".equals(v) || "false".equals(v) || "0".equals(v)) {
            return Boolean.FALSE;
        }
        return null;
    }

    private static ChartStyle.SortBy parseSortBy(String s) {
        if (s == null || s.isBlank()) {
            return null;
        }
        try {
            return ChartStyle.SortBy.valueOf(s.trim().toUpperCase(java.util.Locale.ROOT));
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    private static ChartStyle.SortDir parseSortDir(String s) {
        if (s == null || s.isBlank()) {
            return null;
        }
        try {
            return ChartStyle.SortDir.valueOf(s.trim().toUpperCase(java.util.Locale.ROOT));
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    private static final String DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

    /** Отчёт в Word: имя файла «сценарий - профиль». */
    @GetMapping(value = "/report.docx", produces = DOCX)
    public ResponseEntity<byte[]> docx(@PathVariable Long id, @RequestParam(required = false) String time,
                                       @RequestParam(required = false) String sort,
                                       @RequestParam(required = false) String dir,
                                       @RequestParam(required = false) String warmup,
                                       @RequestParam(required = false) Long fromOffset,
                                       @RequestParam(required = false) Long toOffset,
                                       @RequestParam(required = false) String preset,
                                       @RequestParam(required = false) Integer stepNo,
                                       @RequestParam(required = false) Integer fromStepNo,
                                       @RequestParam(required = false) Integer toStepNo,
                                       @RequestParam(defaultValue = "false") boolean stepHoldOnly,
                                       @RequestParam(required = false) String startIso,
                                       @RequestParam(required = false) String endIso,
                                       @RequestParam(required = false) String title,
                                       @RequestParam(required = false) String sections,
                                       @RequestParam(required = false) Boolean includeCharts,
                                       @RequestParam(name = "excludeChart", required = false) java.util.List<String> excludeCharts,
                                       @RequestParam(defaultValue = "false") boolean overrideExcluded,
                                       @RequestParam(name = "onlyChart", required = false) java.util.List<String> onlyCharts,
                                       @RequestParam(name = "chartCategory", required = false) java.util.List<String> chartCategories) {
        Run run = runService.get(id);
        ReportService.ReportWindow win = reports.resolveRange(run, new ReportService.RangeRequest(
                preset, stepNo, fromStepNo, toStepNo, stepHoldOnly, startIso, endIso, fromOffset, toOffset));
        ReportConfig cfg = buildQueryConfig(run, title, sections, includeCharts, excludeCharts, overrideExcluded, time, warmup, sort, dir, win);
        java.util.function.Predicate<String> onlyPred = ReportService.buildOnlyChartsPredicate(onlyCharts);
        java.util.Set<String> catSet = ReportService.buildChartCategorySet(chartCategories);
        String rawTitle = ReportService.title(run, cfg);
        String name = (rawTitle == null || rawTitle.isBlank() ? ("run-" + id) : rawTitle)
                .replaceAll("[\\\\/:*?\"<>|\\r\\n]", "_");
        return ResponseEntity.ok().contentType(MediaType.parseMediaType(DOCX))
                .header(HttpHeaders.CONTENT_DISPOSITION, ContentDisposition.attachment().filename(name + " (запуск " + id + ").docx", StandardCharsets.UTF_8).build().toString())
                .body(reports.renderDocx(id, cfg, onlyPred, catSet, absTime(time), parseSortBy(sort), parseSortDir(dir),
                        parseSkipWarmup(warmup), win.startOffsetSec(), win.endOffsetSec()));
    }

    @GetMapping(value = "/report.pdf", produces = MediaType.APPLICATION_PDF_VALUE)
    public ResponseEntity<byte[]> pdf(@PathVariable Long id, @RequestParam(required = false) String time,
                                      @RequestParam(required = false) String sort,
                                      @RequestParam(required = false) String dir,
                                      @RequestParam(required = false) String warmup,
                                      @RequestParam(required = false) Long fromOffset,
                                      @RequestParam(required = false) Long toOffset,
                                      @RequestParam(required = false) String preset,
                                      @RequestParam(required = false) Integer stepNo,
                                      @RequestParam(required = false) Integer fromStepNo,
                                      @RequestParam(required = false) Integer toStepNo,
                                      @RequestParam(defaultValue = "false") boolean stepHoldOnly,
                                      @RequestParam(required = false) String startIso,
                                      @RequestParam(required = false) String endIso,
                                      @RequestParam(required = false) String title,
                                      @RequestParam(required = false) String sections,
                                      @RequestParam(required = false) Boolean includeCharts,
                                      @RequestParam(name = "excludeChart", required = false) java.util.List<String> excludeCharts,
                                      @RequestParam(defaultValue = "false") boolean overrideExcluded,
                                      @RequestParam(name = "onlyChart", required = false) java.util.List<String> onlyCharts,
                                      @RequestParam(name = "chartCategory", required = false) java.util.List<String> chartCategories) {
        Run run = runService.get(id);
        ReportService.ReportWindow win = reports.resolveRange(run, new ReportService.RangeRequest(
                preset, stepNo, fromStepNo, toStepNo, stepHoldOnly, startIso, endIso, fromOffset, toOffset));
        ReportConfig cfg = buildQueryConfig(run, title, sections, includeCharts, excludeCharts, overrideExcluded, time, warmup, sort, dir, win);
        java.util.function.Predicate<String> onlyPred = ReportService.buildOnlyChartsPredicate(onlyCharts);
        java.util.Set<String> catSet = ReportService.buildChartCategorySet(chartCategories);
        return ResponseEntity.ok().contentType(MediaType.APPLICATION_PDF)
                .header(HttpHeaders.CONTENT_DISPOSITION, ContentDisposition.attachment().filename("run-" + id + "-report.pdf").build().toString())
                .body(reports.renderPdf(id, cfg, onlyPred, catSet, absTime(time), parseSortBy(sort), parseSortDir(dir),
                        parseSkipWarmup(warmup), win.startOffsetSec(), win.endOffsetSec()));
    }

    @GetMapping(value = "/report.md", produces = "text/markdown;charset=UTF-8")
    public ResponseEntity<byte[]> markdown(@PathVariable Long id,
                                           @RequestParam(defaultValue = "false") boolean inline,
                                           @RequestParam(required = false) Long fromOffset,
                                           @RequestParam(required = false) Long toOffset,
                                           @RequestParam(required = false) String preset,
                                           @RequestParam(required = false) Integer stepNo,
                                           @RequestParam(required = false) Integer fromStepNo,
                                           @RequestParam(required = false) Integer toStepNo,
                                           @RequestParam(defaultValue = "false") boolean stepHoldOnly,
                                           @RequestParam(required = false) String startIso,
                                           @RequestParam(required = false) String endIso,
                                           @RequestParam(required = false) String title,
                                           @RequestParam(required = false) String sections) {
        Run run = runService.get(id);
        ReportService.ReportWindow win = reports.resolveRange(run, new ReportService.RangeRequest(
                preset, stepNo, fromStepNo, toStepNo, stepHoldOnly, startIso, endIso, fromOffset, toOffset));
        ReportConfig cfg = buildQueryConfig(run, title, sections, null, null, false, null, null, null, null, win);
        byte[] body = reports.renderMarkdown(id, cfg, win.startOffsetSec(), win.endOffsetSec()).getBytes(StandardCharsets.UTF_8);
        ResponseEntity.BodyBuilder b = ResponseEntity.ok()
                .contentType(new MediaType("text", "markdown", StandardCharsets.UTF_8));
        if (!inline) {
            b.header(HttpHeaders.CONTENT_DISPOSITION,
                    ContentDisposition.attachment().filename("run-" + id + "-report.md").build().toString());
        }
        return b.body(body);
    }
}
