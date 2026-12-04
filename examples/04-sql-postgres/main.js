// ============================================================================
// Пример 4: Нагрузочное тестирование PostgreSQL / MySQL через xk6-sql
// ============================================================================
// В стандартную поставку xk6 на генераторах и сервере админки уже вшиты модули:
//   • 'k6/x/sql'
//   • 'k6/x/sql/driver/postgres'  (PostgreSQL)
//   • 'k6/x/sql/driver/mysql'     (MySQL / MariaDB)
//
// Как передать пароль БД или клиентский сертификат безопасно:
//   • Через секрет в профиле нагрузки:
//       DB_DSN=postgres://app_user:${secret:DB_PASSWORD}@db-host:5432/app_db?sslmode=require
//   • При mTLS к PostgreSQL положите сертификаты в папку certs/ архива скрипта:
//       DB_DSN=postgres://app_user@db-host:5432/app_db?sslmode=verify-full&sslrootcert=certs/ca.pem&sslcert=certs/client.crt&sslkey=certs/client.key
// ============================================================================

import sql from 'k6/x/sql';
import driver from 'k6/x/sql/driver/postgres';
import { op, check } from './__admin/admin.js';

const DSN = __ENV.DB_DSN || 'postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable';

// ВАЖНО: sql.open вызывается один раз на каждого виртуального пользователя (VU).
// Поскольку один VU выполняет запросы последовательно, ограничиваем пул 1 соединением на VU
// (max_open_conns: 1, max_idle_conns: 1), чтобы 200 VU держали ровно <= 200 коннектов к СУБД.
const db = sql.open(driver, DSN, {
  max_open_conns: 1,
  max_idle_conns: 1,
  conn_max_lifetime: '5m',
});

// Операция 1: Быстрый параметризованный SELECT по первичному ключу с таймаутом 5 с
export function selectAccountBalance() {
  op(() => {
    const accountId = 1 + ((__VU * 131 + __ITER) % 10000);
    // Всегда используйте позиционные параметры ($1, $2 в Postgres; ? в MySQL) для prepared statements
    const rows = db.queryWithTimeout('5s', 'SELECT id, balance FROM accounts WHERE id = $1', accountId);
    check(rows, {
      'query executed': (r) => Array.isArray(r),
    });
  });
}

// Операция 2: Запись транзакции в журнал аудита (INSERT) с таймаутом 5 с
export function insertLedgerEntry() {
  op(() => {
    const accountId = 1 + (__VU % 1000);
    const amount = 100 + (__ITER % 500);
    const txRef = `k6-${__VU}-${__ITER}-${Date.now()}`;

    const res = db.execWithTimeout(
      '5s',
      'INSERT INTO account_ledger (account_id, delta, ext_ref, created_at) VALUES ($1, $2, $3, now())',
      accountId,
      amount,
      txRef
    );
    check(res, {
      '1 row inserted': (r) => r.rowsAffected() === 1,
    });
  });
}

export function teardown() {
  db.close();
}

export default function () {
  selectAccountBalance();
}
