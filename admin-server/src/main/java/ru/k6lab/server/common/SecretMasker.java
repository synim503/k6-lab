package ru.k6lab.server.common;

import java.util.ArrayList;
import java.util.Collection;
import java.util.Comparator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/** Маскирует известные секреты в произвольном тексте (логи, вывод команд, сообщения об ошибках). */
public class SecretMasker {

    public static final String MASK = "******";

    private final Set<String> secretSet = new LinkedHashSet<>();
    private volatile String[] sortedSecrets = new String[0];

    public synchronized SecretMasker add(String... values) {
        if (values == null || values.length == 0) {
            return this;
        }
        boolean changed = false;
        for (String v : values) {
            if (v != null && v.length() >= 3 && secretSet.add(v)) {
                changed = true;
            }
        }
        if (changed) {
            rebuildSnapshot();
        }
        return this;
    }

    public synchronized SecretMasker addAll(Collection<String> values) {
        if (values == null || values.isEmpty()) {
            return this;
        }
        boolean changed = false;
        for (String v : values) {
            if (v != null && v.length() >= 3 && secretSet.add(v)) {
                changed = true;
            }
        }
        if (changed) {
            rebuildSnapshot();
        }
        return this;
    }

    private void rebuildSnapshot() {
        List<String> list = new ArrayList<>(secretSet);
        // длинные секреты первыми, чтобы вложенные не оставляли хвосты
        list.sort(Comparator.comparingInt(String::length).reversed());
        this.sortedSecrets = list.toArray(String[]::new);
    }

    public String mask(String text) {
        String[] snap = this.sortedSecrets;
        if (text == null || snap.length == 0) {
            return text;
        }
        String out = text;
        for (String s : snap) {
            out = out.replace(s, MASK);
        }
        return out;
    }
}
