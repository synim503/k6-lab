package ru.k6lab.server.result;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.stereotype.Repository;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Переменные своих графиков отчёта: имя -> значение на скрипт; в запросах пишутся как $имя или ${имя}. */
@Repository
public class ChartVariableStore {

    public record Variable(long id, long scriptId, String name, String value) {
    }

    private static final RowMapper<Variable> ROWS = (rs, n) -> new Variable(rs.getLong("id"), rs.getLong("script_id"),
            rs.getString("name"), rs.getString("value"));

    private final JdbcTemplate jdbc;

    public ChartVariableStore(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    public List<Variable> list(long scriptId) {
        return jdbc.query("select * from chart_variable where script_id = ? order by lower(name)", ROWS, scriptId);
    }

    /** Пакетная загрузка переменных графиков для набора скриптов одним SQL-запросом (без N+1). */
    public Map<Long, List<Variable>> listByScripts(java.util.Collection<Long> scriptIds) {
        if (scriptIds == null || scriptIds.isEmpty()) {
            return Map.of();
        }
        String marks = String.join(",", java.util.Collections.nCopies(scriptIds.size(), "?"));
        Map<Long, List<Variable>> out = new LinkedHashMap<>();
        for (Variable v : jdbc.query("select * from chart_variable where script_id in (" + marks + ") order by script_id, lower(name)",
                ROWS, scriptIds.toArray())) {
            out.computeIfAbsent(v.scriptId(), k -> new java.util.ArrayList<>()).add(v);
        }
        return out;
    }

    public Map<String, String> map(long scriptId) {
        Map<String, String> out = new LinkedHashMap<>();
        list(scriptId).forEach(v -> out.put(v.name(), v.value()));
        return out;
    }

    /** Все переменные графиков по всем скриптам с приоритетом указанного {@code priorityScriptId} (для глобальных автопроверок планировщика). */
    public Map<String, String> mapAll(Long priorityScriptId) {
        List<Variable> all = jdbc.query("select * from chart_variable order by script_id asc, lower(name)", ROWS);
        Map<String, String> out = new LinkedHashMap<>();
        for (Variable v : all) {
            if (priorityScriptId == null || v.scriptId() != priorityScriptId) {
                out.putIfAbsent(v.name(), v.value());
            }
        }
        if (priorityScriptId != null) {
            for (Variable v : all) {
                if (v.scriptId() == priorityScriptId) {
                    out.put(v.name(), v.value());
                }
            }
        }
        return out;
    }

    /** Задаёт значение (атомарный upsert без гонки DuplicateKeyException). */
    public void save(long scriptId, String name, String value) {
        jdbc.update("insert into chart_variable (script_id, name, value) values (?, ?, ?) "
                + "on conflict (script_id, name) do update set value = excluded.value", scriptId, name, value);
    }

    /** При импорте дашборда: добавляет, только если переменной ещё нет (правки пользователя не затираются). Возвращает true, если добавлена. */
    public boolean addIfAbsent(long scriptId, String name, String value) {
        return jdbc.update("insert into chart_variable (script_id, name, value) values (?, ?, ?) on conflict (script_id, name) do nothing",
                scriptId, name, value) == 1;
    }

    public boolean delete(long scriptId, long id) {
        return jdbc.update("delete from chart_variable where script_id = ? and id = ?", scriptId, id) == 1;
    }
}
