package ru.k6lab.server.result;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.ControllerAdvice;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.util.HtmlUtils;
import ru.k6lab.server.api.ErrorRef;

import java.nio.charset.StandardCharsets;
import java.util.NoSuchElementException;

/**
 * Ошибки построения отчётов (HTML/PDF/Word/Markdown): вместо пустой страницы 500 - понятное сообщение с кодом ошибки
 * и первопричиной; полный стек пишется в лог с тем же кодом.
 */
@ControllerAdvice(assignableTypes = RunResultController.class)
public class ReportErrorAdvice {

    private static final Logger log = LoggerFactory.getLogger(ReportErrorAdvice.class);

    @ExceptionHandler(NoSuchElementException.class)
    public ResponseEntity<byte[]> notFound(NoSuchElementException e) {
        return page(HttpStatus.NOT_FOUND, "Запуск не найден", e.getMessage() == null ? "" : e.getMessage(), null);
    }

    /** «Запуск не найден» и неверные параметры - не внутренняя ошибка сервера. */
    @ExceptionHandler(IllegalArgumentException.class)
    public ResponseEntity<byte[]> badRequest(IllegalArgumentException e) {
        String msg = e.getMessage() == null ? "" : e.getMessage();
        boolean missing = msg.toLowerCase(java.util.Locale.ROOT).contains("не найден");
        return page(missing ? HttpStatus.NOT_FOUND : HttpStatus.BAD_REQUEST, missing ? "Запуск не найден" : "Некорректный запрос", msg, null);
    }

    @ExceptionHandler(Exception.class)
    public ResponseEntity<byte[]> failed(Exception e) {
        String errorId = ErrorRef.newId();
        log.error("Отчёт не построен [errorId={}]", errorId, e);
        return page(HttpStatus.INTERNAL_SERVER_ERROR, "Не удалось построить отчёт", ErrorRef.rootCause(e), errorId);
    }

    private static ResponseEntity<byte[]> page(HttpStatus status, String title, String detail, String errorId) {
        String html = "<!doctype html><html lang=\"ru\"><head><meta charset=\"utf-8\"><title>" + HtmlUtils.htmlEscape(title) + "</title></head>"
                + "<body style=\"font-family:system-ui,sans-serif;max-width:760px;margin:40px auto;color:#1e293b\">"
                + "<h2 style=\"color:#be123c\">" + HtmlUtils.htmlEscape(title) + "</h2>"
                + "<p style=\"background:#fff1f2;border:1px solid #fecdd3;border-radius:8px;padding:12px;font-family:monospace;white-space:pre-wrap\">"
                + HtmlUtils.htmlEscape(detail) + "</p>"
                + (errorId == null ? "" : "<p>Код ошибки: <b>" + errorId + "</b>. Полный стек — в журнале сервера (logs/k6-lab.log), "
                + "найдите строку <code>errorId=" + errorId + "</code>.</p>")
                + "</body></html>";
        return ResponseEntity.status(status).contentType(new MediaType("text", "html", StandardCharsets.UTF_8))
                .body(html.getBytes(StandardCharsets.UTF_8));
    }
}
