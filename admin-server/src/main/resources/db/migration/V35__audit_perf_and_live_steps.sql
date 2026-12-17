-- V35: индексы для быстрого чтения партиционированного run_log, сохранение пометодных op_rates в run_step,
-- поддержка live_control / k6_flags в расписании, уникальный индекс baseline и FK для generator_metrics.

alter table run_step
    add column if not exists op_rates jsonb;

alter table scheduled_run
    add column if not exists live_control jsonb;

alter table scheduled_run
    add column if not exists k6_flags jsonb;

create index if not exists run_log_run_id_idx on run_log (run_id, id);
create index if not exists run_log_run_gen_id_idx on run_log (run_id, generator_id, id);

-- Очистка осиротевших метрик удалённых генераторов и добавление каскадного внешнего ключа
delete from generator_metrics gm
where not exists (select 1 from generator g where g.id = gm.generator_id);

do $$
begin
    if not exists (
        select 1
        from pg_constraint c
        join pg_class t on t.oid = c.conrelid
        join pg_namespace n on n.oid = t.relnamespace
        where n.nspname = current_schema()
          and t.relname = 'generator_metrics'
          and c.conname = 'generator_metrics_generator_fk'
    ) then
        alter table generator_metrics
            add constraint generator_metrics_generator_fk
            foreign key (generator_id) references generator (id) on delete cascade;
    end if;
end $$;

-- Гарантия единственного эталона (baseline = true) на пару (script_id, профиль)
with ranked as (
    select id,
           row_number() over (
               partition by script_id, coalesce((request ->> 'loadProfileId'), 'base')
               order by id desc
           ) as rn
    from run
    where baseline = true
)
update run r
set baseline = false
from ranked rk
where r.id = rk.id
  and rk.rn > 1;

create unique index if not exists run_one_baseline_uidx
    on run (script_id, coalesce((request ->> 'loadProfileId'), 'base'))
    where baseline = true;
