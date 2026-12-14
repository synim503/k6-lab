-- V34: Персональные API-токены для встроенного MCP-сервера (/mcp) и REST API (/api/v1/**).
-- Открытый токен никогда не сохраняется в БД: хранится только SHA-256 хеш и короткий префикс для отображения.

create table api_token (
    id           bigserial primary key,
    user_id      bigint       not null references app_user (id) on delete cascade,
    name         varchar(120) not null,
    token_prefix varchar(24)  not null,
    token_hash   varchar(64)  not null unique,
    max_role     varchar(20)  not null default 'USER' check (max_role in ('VIEWER', 'USER', 'ADMIN')),
    expires_at   timestamptz,
    last_used_at timestamptz,
    last_used_ip varchar(64),
    revoked_at   timestamptz,
    created_at   timestamptz  not null default now()
);

create index api_token_user_idx on api_token (user_id, created_at desc);
