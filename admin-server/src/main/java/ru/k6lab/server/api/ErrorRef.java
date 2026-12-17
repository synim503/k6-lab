package ru.k6lab.server.api;

import java.util.HexFormat;
import java.util.concurrent.ThreadLocalRandom;

/** Код ошибки для пользователя и короткая первопричина исключения (без стека и секретов в URL/строках подключения). */
public final class ErrorRef {

    private ErrorRef() {
    }

    public static String newId() {
        byte[] b = new byte[4];
        ThreadLocalRandom.current().nextBytes(b);
        return HexFormat.of().formatHex(b);
    }

    /** Очищает строку ошибки от паролей, Bearer/API-токенов, учётных данных в URL и PEM-ключей. */
    public static String sanitize(String raw) {
        if (raw == null || raw.isEmpty()) {
            return "";
        }
        String msg = raw.replaceAll("(?s)-----BEGIN [A-Z0-9 _-]+-----.*?-----END [A-Z0-9 _-]+-----", "-----REDACTED PEM-----");
        msg = msg.replaceAll("(?s)-----BEGIN [A-Z0-9 _-]+-----[A-Za-z0-9+/=\\s]+", "-----REDACTED PEM-----");
        msg = msg.replaceAll("\\s+", " ").strip();
        msg = msg.replaceAll("(?i)(password|secret|token)=[^&\\s;]+", "$1=***");
        msg = msg.replaceAll("(?i)Bearer\\s+\\S+", "Bearer ***");
        msg = msg.replaceAll("k6lab_[A-Za-z0-9_-]+", "k6lab_***");
        msg = msg.replaceAll("://[^/@\\s]+@", "://***@");
        return msg;
    }

    /** «ИмяКласса: сообщение» самой глубокой причины, не длиннее 300 символов. */
    public static String rootCause(Throwable t) {
        Throwable cur = t;
        int depth = 0;
        while (cur.getCause() != null && cur.getCause() != cur && depth++ < 20) {
            cur = cur.getCause();
        }
        String msg = sanitize(cur.getMessage());
        String s = cur.getClass().getSimpleName() + (msg.isEmpty() ? "" : ": " + msg);
        return s.length() > 300 ? s.substring(0, 300) + "…" : s;
    }
}
