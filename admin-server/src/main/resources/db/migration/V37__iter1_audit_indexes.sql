-- V37: частичные индексы для быстрой выборки истории расписания без обрезки активной очереди,
-- сдвига ожидающих записей и агрегации терминальных запусков по группам.

create index if not exists scheduled_run_history_finished_idx
    on scheduled_run (finished_at desc nulls last, id desc)
    where status in ('STARTED', 'FAILED', 'CANCELLED');

create index if not exists scheduled_run_pending_shift_idx
    on scheduled_run (run_at asc)
    where status = 'PENDING' and shift_forward = true;

create index if not exists run_terminal_group_idx
    on run (script_id, status)
    include (thresholds_failed, degraded)
    where status in ('FINISHED', 'FAILED', 'ABORTED');
