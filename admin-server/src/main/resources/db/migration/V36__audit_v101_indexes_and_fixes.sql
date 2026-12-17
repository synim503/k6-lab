-- V36: идентификатор локального журнала агента (journal_id), недостающие индексы внешних ключей и выборок
-- таймлайна/статистики профилей/дефолтной партиции логов, а также нормализация уникального индекса baseline.

alter table generator
    add column if not exists journal_id varchar(64);

-- Быстрая выборка недавно завершившихся прогонов для таймлайна и паузы остывания без полного сканирования run
create index if not exists run_finished_at_desc_idx
    on run (finished_at desc)
    where finished_at is not null;

-- Покрывающий индекс для агрегации статистики запусков по профилям нагрузки без чтения TOAST JSONB
create index if not exists run_script_profile_stats_idx
    on run (script_id, ((request ->> 'loadProfileId')))
    include (started_at, queued_at)
    where (request ->> 'loadProfileId') is not null;

-- Индексы внешних ключей scheduled_run для исключения Seq Scan при удалении скриптов, запусков и профилей
create index if not exists scheduled_run_script_id_idx
    on scheduled_run (script_id);

create index if not exists scheduled_run_run_id_idx
    on scheduled_run (run_id)
    where run_id is not null;

create index if not exists scheduled_run_profile_id_idx
    on scheduled_run (profile_id)
    where profile_id is not null;

-- Индекс по времени в дефолтной партиции логов для быстрой очистки retention и миграции строк в дневные партиции
create index if not exists run_log_default_ts_idx
    on run_log_default (ts);

-- Нормализация ключа профиля (null / '' / пробелы -> 'base') для гарантии единственного эталона
with ranked_baselines as (
    select id,
           row_number() over (
               partition by script_id, coalesce(nullif(btrim(request ->> 'loadProfileId'), ''), 'base')
               order by id desc
           ) as rn
    from run
    where baseline = true
)
update run r
set baseline = false,
    lock_version = lock_version + 1
from ranked_baselines rb
where r.id = rb.id
  and rb.rn > 1;

drop index if exists run_one_baseline_uidx;

create unique index if not exists run_one_baseline_uidx
    on run (script_id, coalesce(nullif(btrim(request ->> 'loadProfileId'), ''), 'base'))
    where baseline = true;
