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

    /** «ИмяКласса: сообщение» самой глубокой причины, не длиннее 300 символов. */
    public static String rootCause(Throwable t) {
        Throwable cur = t;
        int depth = 0;
        while (cur.getCause() != null && cur.getCause() != cur && depth++ < 20) {
            cur = cur.getCause();
        }
        String msg = cur.getMessage() == null ? "" : cur.getMessage().replaceAll("\\s+", " ").strip();
        // пароли в строках подключения не показываем
        msg = msg.replaceAll("(?i)(password|secret|token)=[^&\\s;]+", "$1=***");
        String s = cur.getClass().getSimpleName() + (msg.isEmpty() ? "" : ": " + msg);
        return s.length() > 300 ? s.substring(0, 300) + "…" : s;
    }
}
