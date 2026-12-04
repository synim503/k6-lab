-- V32: Сделать полную сборку xk6 (с Kafka, SQL, MQTT, SSE, Faker) дистрибутивом k6 по умолчанию для всех генераторов.

with preferred as (
    select distinct on (arch) id, arch
    from distribution_artifact
    where kind = 'XK6'
    order by arch, (case when label = 'full' then 0 else 1 end), created_at desc, id desc
)
update distribution_artifact d
set is_default = (d.id = p.id),
    lock_version = d.lock_version + 1
from preferred p
where d.arch = p.arch
  and d.kind in ('K6', 'XK6')
  and d.is_default <> (d.id = p.id);
