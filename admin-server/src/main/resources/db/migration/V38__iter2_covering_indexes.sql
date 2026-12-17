-- V38: полные покрывающие индексы для выборок и агрегации групп запусков (по скрипту и глобально) без Seq Scan.

drop index if exists run_terminal_group_idx;

create index if not exists run_script_status_group_id_idx
    on run (script_id, status, thresholds_failed, degraded, id desc);

create index if not exists run_status_group_id_idx
    on run (status, thresholds_failed, degraded, id desc);
