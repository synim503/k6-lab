package ru.k6lab.core.segment;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;

/**
 * Нарезка файла данных (режим SPLIT): генератор получает непрерывный блок строк, пропорциональный его
 * execution segment; блоки разных генераторов не пересекаются и покрывают файл целиком.
 * Для CSV заголовок сохраняется. Терминаторы строк (LF/CRLF) не меняются.
 */
public final class DataSplitter {

    private DataSplitter() {
    }

    public record Range(long from, long toExclusive) {
        public long count() {
            return toExclusive - from;
        }
    }

    public record Result(long totalRows, Range range) {
    }

    /** Диапазон строк данных [floor(start*N), floor(end*N)). */
    public static Range range(long rows, Fraction start, Fraction end) {
        return new Range(start.floorTimes(rows), end.floorTimes(rows));
    }

    /** Число строк данных (без заголовка). */
    public static long countRows(Path file, boolean header) throws IOException {
        long lines = 0;
        int last = -1;
        byte[] buf = new byte[1 << 16];
        try (InputStream in = Files.newInputStream(file)) {
            int n;
            while ((n = in.read(buf)) > 0) {
                for (int i = 0; i < n; i++) {
                    if (buf[i] == '\n') {
                        lines++;
                    }
                }
                last = buf[n - 1] & 0xFF;
            }
        }
        if (last >= 0 && last != '\n') {
            lines++;
        }
        return header ? Math.max(0, lines - 1) : lines;
    }

    /**
     * Записывает в {@code dst} заголовок (если есть) и строки данных своего сегмента. {@code dst} может совпадать
     * с {@code src}: тогда файл подменяется атомарно. Потоковая запись блоками 64 КБ с ранним выходом после конца сегмента.
     */
    public static Result split(Path src, Path dst, Fraction start, Fraction end, boolean header) throws IOException {
        long rows = countRows(src, header);
        Range range = range(rows, start, end);
        Path parent = dst.toAbsolutePath().getParent();
        Path tmp = Files.createTempFile(parent, dst.getFileName().toString() + ".", ".split.tmp");
        try {
            byte[] buf = new byte[1 << 16];
            try (InputStream in = Files.newInputStream(src);
                 OutputStream out = new BufferedOutputStream(Files.newOutputStream(tmp), 1 << 16)) {
                boolean inHeader = header;
                long dataIdx = 0;
                boolean writing = inHeader || (dataIdx >= range.from() && dataIdx < range.toExclusive());
                if (inHeader || dataIdx < range.toExclusive()) {
                    int n;
                    outer:
                    while ((n = in.read(buf)) > 0) {
                        int writeStart = writing ? 0 : -1;
                        for (int i = 0; i < n; i++) {
                            if (buf[i] == '\n') {
                                if (inHeader) {
                                    inHeader = false;
                                } else {
                                    dataIdx++;
                                }
                                boolean nextWriting = dataIdx >= range.from() && dataIdx < range.toExclusive();
                                if (writing && !nextWriting) {
                                    out.write(buf, writeStart, i - writeStart + 1);
                                    writeStart = -1;
                                } else if (!writing && nextWriting) {
                                    writeStart = i + 1;
                                }
                                writing = nextWriting;
                                if (!inHeader && dataIdx >= range.toExclusive()) {
                                    break outer;
                                }
                            }
                        }
                        if (writing && writeStart >= 0 && writeStart < n) {
                            out.write(buf, writeStart, n - writeStart);
                        }
                    }
                }
            }
            try {
                Files.move(tmp, dst, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (java.nio.file.AtomicMoveNotSupportedException e) {
                Files.move(tmp, dst, StandardCopyOption.REPLACE_EXISTING);
            }
            return new Result(rows, range);
        } catch (IOException | RuntimeException e) {
            Files.deleteIfExists(tmp);
            throw e;
        }
    }
}
