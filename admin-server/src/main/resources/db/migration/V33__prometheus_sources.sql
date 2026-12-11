-- V33: Дополнительные источники Prometheus / VictoriaMetrics только для чтения (PromQL).
-- Основной Prometheus (куда k6 пишет метрики через remote write) по-прежнему хранится в setting.
-- Графики отчёта, кастомные проверки SLA/автостопа и автопроверки расписания могут ссылаться на любой источник.

create table prometheus_source (
    id          bigserial primary key,
    name        text        not null,
    query_url   text        not null,
    auth_type   text        not null default 'NONE',
    auth_user   text,
    auth_secret bytea,
    created_by  text,
    created_at  timestamptz not null default now(),
    updated_at  timestamptz not null default now(),
    constraint prometheus_source_auth_type_chk check (auth_type in ('NONE', 'BASIC', 'BEARER'))
);

create unique index prometheus_source_name_uq on prometheus_source (lower(name));

-- null - основной Prometheus. Без FK: удалённый источник не должен молча подменяться основным,
-- правило покажет ошибку «источник не найден», пока пользователь не выберет другой.
alter table schedule_guard add column prom_source_id bigint;
