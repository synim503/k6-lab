-- V31: 3-уровневая RBAC (ADMIN, USER, VIEWER), эталонные запуски (baseline), индексы производительности и целостность внешних ключей.

do $$
declare
    cname text;
begin
    for cname in
        select c.conname
        from pg_constraint c
        join pg_class t on t.oid = c.conrelid
        join pg_namespace n on n.oid = t.relnamespace
        where n.nspname = current_schema()
          and t.relname = 'app_user'
          and c.contype = 'c'
          and pg_get_constraintdef(c.oid) ilike '%role%'
    loop
        execute format('alter table app_user drop constraint if exists %I', cname);
    end loop;
end $$;

alter table app_user
    add constraint app_user_role_check check (role in ('ADMIN', 'USER', 'VIEWER'));

alter table run
    add column if not exists baseline boolean not null default false;

alter table run_generator
    add column if not exists slot_released boolean not null default false;

update run_generator rg
set slot_released = true
where slot_released = false
  and (rg.status in ('EXITED', 'FAILED', 'LOST')
       or exists (
           select 1 from run r
           where r.id = rg.run_id
             and r.status in ('QUEUED', 'FINISHED', 'FAILED', 'ABORTED')
       ));

create index if not exists run_generator_active_slot_idx on run_generator (generator_id) where slot_released = false;
create index if not exists deployment_started_idx on deployment (started_at desc);
create index if not exists run_script_id_desc_idx on run (script_id, id desc);
create index if not exists run_script_version_idx on run (script_version_id);
create index if not exists run_baseline_idx on run (script_id) where baseline = true;
create index if not exists run_profile_expr_idx on run (script_id, ((request ->> 'loadProfileId')));

update scheduled_run sr
set profile_id = null
where profile_id is not null
  and not exists (select 1 from load_profile lp where lp.id = sr.profile_id);

do $$
begin
    if not exists (
        select 1
        from pg_constraint c
        join pg_class t on t.oid = c.conrelid
        join pg_namespace n on n.oid = t.relnamespace
        where n.nspname = current_schema()
          and t.relname = 'scheduled_run'
          and c.conname = 'scheduled_run_profile_fk'
    ) then
        alter table scheduled_run
            add constraint scheduled_run_profile_fk
            foreign key (profile_id) references load_profile (id) on delete set null;
    end if;
end $$;
