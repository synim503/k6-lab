// ============================================================================
// Пример 3: Нагрузочное тестирование PostgreSQL / MySQL через xk6-sql
// ============================================================================
// В стандартную поставку xk6 на генераторах уже вшиты модули:
//   • 'k6/x/sql'
//   • 'k6/x/sql/driver/postgres'  (PostgreSQL)
//   • 'k6/x/sql/driver/mysql'     (MySQL / MariaDB)
// ============================================================================

import sql from 'k6/x/sql';
import driver from 'k6/x/sql/driver/postgres';
import { op, check } from './__admin/admin.js';

// Строка подключения берётся из переменной окружения (пароль — из секрета ${secret:DB_PASSWORD})
const DSN = __ENV.DB_DSN || 'postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable';

// Открываем пул соединений один раз на VU в init-контексте
const db = sql.open(driver, DSN);

// Операция 1: Быстрый параметризованный SELECT по первичному ключу
export function selectAccountBalance() {
  op(() => {
    const accountId = 1 + ((__VU * 131 + __ITER) % 10000);
    // Всегда используйте позиционные параметры ($1, $2 в Postgres; ? в MySQL) для работы prepared statements
    const rows = db.query('SELECT id, balance FROM accounts WHERE id = $1', accountId);
    check(rows, {
      'query executed': (r) => Array.isArray(r),
    });
  });
}

// Операция 2: Запись транзакции в журнал аудита (INSERT)
export function insertLedgerEntry() {
  op(() => {
    const accountId = 1 + (__VU % 1000);
    const amount = 100 + (__ITER % 500);
    const txRef = `k6-${__VU}-${__ITER}-${Date.now()}`;

    db.exec(
      'INSERT INTO account_ledger (account_id, delta, ext_ref, created_at) VALUES ($1, $2, $3, now())',
      accountId,
      amount,
      txRef
    );
  });
}

export function teardown() {
  db.close();
}

export default function () {
  selectAccountBalance();
}
