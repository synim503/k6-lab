package ru.k6lab.server.api;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DataAccessException;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.dao.OptimisticLockingFailureException;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.validation.FieldError;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.MissingServletRequestParameterException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.method.annotation.MethodArgumentTypeMismatchException;
import org.springframework.web.multipart.MaxUploadSizeExceededException;

import java.io.IOException;
import java.sql.SQLException;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.NoSuchElementException;
import java.util.stream.Collectors;

/** Единый JSON-формат ошибок для REST API React SPA (/api/v1/**) и встроенного MCP-сервера (/mcp/**). */
@RestControllerAdvice(basePackages = {"ru.k6lab.server.api", "ru.k6lab.server.mcp", "ru.k6lab.server.tls"})
public class ApiExceptionHandler {

    private static final Logger log = LoggerFactory.getLogger(ApiExceptionHandler.class);

    @ExceptionHandler({IllegalArgumentException.class, MissingServletRequestParameterException.class, MethodArgumentTypeMismatchException.class})
    public ResponseEntity<Map<String, Object>> badRequest(Exception e) {
        return error(HttpStatus.BAD_REQUEST, e.getMessage());
    }

    @ExceptionHandler(MethodArgumentNotValidException.class)
    public ResponseEntity<Map<String, Object>> validationError(MethodArgumentNotValidException e) {
        String details = e.getBindingResult().getFieldErrors().stream()
                .map(fe -> fe.getField() + ": " + (fe.getDefaultMessage() != null ? fe.getDefaultMessage() : "некорректное значение"))
                .collect(Collectors.joining("; "));
        return error(HttpStatus.BAD_REQUEST, details.isEmpty() ? "Ошибка валидации параметров запроса" : details);
    }

    @ExceptionHandler(HttpMessageNotReadableException.class)
    public ResponseEntity<Map<String, Object>> unreadableJson(HttpMessageNotReadableException e) {
        return error(HttpStatus.BAD_REQUEST, "Некорректный формат JSON-запроса");
    }

    @ExceptionHandler(IllegalStateException.class)
    public ResponseEntity<Map<String, Object>> conflict(IllegalStateException e) {
        return error(HttpStatus.CONFLICT, e.getMessage());
    }

    @ExceptionHandler(DataIntegrityViolationException.class)
    public ResponseEntity<Map<String, Object>> dataIntegrity(DataIntegrityViolationException e) {
        log.warn("Нарушение целостности данных в REST API: {}", e.getMessage());
        return error(HttpStatus.CONFLICT, "Конфликт целостности данных: запись уже существует или используется связанными объектами");
    }

    @ExceptionHandler(OptimisticLockingFailureException.class)
    public ResponseEntity<Map<String, Object>> optimisticLock(OptimisticLockingFailureException e) {
        return error(HttpStatus.CONFLICT, "Данные были изменены параллельно, обновите страницу и повторите действие");
    }

    @ExceptionHandler(MaxUploadSizeExceededException.class)
    public ResponseEntity<Map<String, Object>> maxUploadSize(MaxUploadSizeExceededException e) {
        return error(HttpStatus.PAYLOAD_TOO_LARGE, "Превышен максимально допустимый размер загружаемого файла");
    }

    @ExceptionHandler(NoSuchElementException.class)
    public ResponseEntity<Map<String, Object>> notFound(NoSuchElementException e) {
        return error(HttpStatus.NOT_FOUND, e.getMessage());
    }

    @ExceptionHandler(AccessDeniedException.class)
    public ResponseEntity<Map<String, Object>> forbidden(AccessDeniedException e) {
        return error(HttpStatus.FORBIDDEN, "Недостаточно прав");
    }

    @ExceptionHandler(IOException.class)
    public ResponseEntity<Map<String, Object>> ioError(IOException e) {
        return error(HttpStatus.BAD_REQUEST, e.getMessage() != null ? e.getMessage() : "Ошибка ввода-вывода");
    }

    @ExceptionHandler(Exception.class)
    public ResponseEntity<Map<String, Object>> generic(Exception e) {
        String errorId = ErrorRef.newId();
        log.error("Непредвиденная ошибка REST API [errorId={}]", errorId, e);
        String title = e instanceof DataAccessException || e instanceof SQLException || hasDatabaseCause(e)
                ? "Внутренняя ошибка базы данных" : "Внутренняя ошибка сервера";
        // код ошибки и короткая причина видны пользователю: по ним сразу находится полный стек в логе сервера
        ResponseEntity<Map<String, Object>> resp = error(HttpStatus.INTERNAL_SERVER_ERROR,
                title + ": " + ErrorRef.rootCause(e) + " (код ошибки " + errorId + ")");
        resp.getBody().put("errorId", errorId);
        return resp;
    }

    private static boolean hasDatabaseCause(Throwable t) {
        Throwable cur = t;
        int depth = 0;
        while (cur != null && depth++ < 12) {
            if (cur instanceof SQLException || cur instanceof DataAccessException) {
                return true;
            }
            String cls = cur.getClass().getName();
            if (cls.startsWith("org.hibernate.") || cls.startsWith("org.postgresql.") || cls.startsWith("java.sql.")) {
                return true;
            }
            cur = cur.getCause();
        }
        return false;
    }

    private static ResponseEntity<Map<String, Object>> error(HttpStatus status, String message) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("ok", false);
        body.put("error", message != null && !message.isBlank() ? message : status.getReasonPhrase());
        return ResponseEntity.status(status).body(body);
    }
}
