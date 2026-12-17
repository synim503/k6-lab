package ru.k6lab.server.testdata;

import ru.k6lab.core.util.ZipUtil;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/** Статистика файлов данных внутри zip версии скрипта. */
public final class DataFileStats {

    private DataFileStats() {
    }

    /** Число строк данных (без заголовка) либо -1, если файла нет. */
    public static long countRows(byte[] zip, String path, boolean header) throws IOException {
        return countRows(new ByteArrayInputStream(zip), path, header);
    }

    /** Число строк данных (без заголовка) из потока архива либо -1, если файла нет. */
    public static long countRows(InputStream zipStream, String path, boolean header) throws IOException {
        if (path == null) {
            try (InputStream ignored = zipStream) {
                return -1L;
            }
        }
        Map<String, Long> res = countRowsBatch(zipStream, Map.of(path, header));
        return res.getOrDefault(path, -1L);
    }

    /**
     * Подсчитывает строки данных сразу для нескольких целевых файлов за один потоковый проход по ZIP-архиву
     * без загрузки всего архива в кучу (буфер 64 КБ). Отсутствующие или недопустимые пути получают -1.
     */
    public static Map<String, Long> countRowsBatch(InputStream zipStream, Map<String, Boolean> targetsWithHeader) throws IOException {
        if (targetsWithHeader == null || targetsWithHeader.isEmpty()) {
            if (zipStream != null) {
                zipStream.close();
            }
            return Map.of();
        }
        Map<String, Long> result = new LinkedHashMap<>();
        Map<String, List<String>> origKeysByNormPath = new HashMap<>();
        for (String origPath : targetsWithHeader.keySet()) {
            result.put(origPath, -1L);
            String norm = ZipUtil.safePath(origPath);
            if (norm != null) {
                origKeysByNormPath.computeIfAbsent(norm, k -> new ArrayList<>(1)).add(origPath);
            }
        }
        Set<String> remaining = new HashSet<>(origKeysByNormPath.keySet());
        if (remaining.isEmpty()) {
            if (zipStream != null) {
                zipStream.close();
            }
            return result;
        }
        byte[] buf = new byte[64 * 1024];
        try (ZipInputStream in = new ZipInputStream(zipStream)) {
            ZipEntry e;
            while (!remaining.isEmpty() && (e = in.getNextEntry()) != null) {
                if (e.isDirectory()) {
                    continue;
                }
                String entryPath = ZipUtil.safePath(e.getName());
                if (entryPath == null || !remaining.remove(entryPath)) {
                    continue;
                }
                long lines = 0;
                int last = -1;
                int n;
                while ((n = in.read(buf)) > 0) {
                    for (int i = 0; i < n; i++) {
                        if (buf[i] == '\n') {
                            lines++;
                        }
                    }
                    last = buf[n - 1] & 0xFF;
                }
                if (last >= 0 && last != '\n') {
                    lines++;
                }
                for (String origKey : origKeysByNormPath.get(entryPath)) {
                    boolean header = Boolean.TRUE.equals(targetsWithHeader.get(origKey));
                    result.put(origKey, header ? Math.max(0L, lines - 1) : lines);
                }
            }
        }
        return result;
    }

    /** Путь файла похож на файл данных, нарезаемый построчно (CSV/TXT/JSONL...). */
    public static boolean isLineBased(String path) {
        String p = path.toLowerCase();
        return p.endsWith(".csv") || p.endsWith(".txt") || p.endsWith(".tsv") || p.endsWith(".jsonl") || p.endsWith(".ndjson");
    }
}
