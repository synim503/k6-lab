// ============================================================================
// Пример 5: Работа с CSV-файлом тестовых данных (SharedArray + нарезка SPLIT)
// ============================================================================
// Как k6-lab работает с тестовыми данными на кластере генераторов:
//   1. Файл 'data/users.csv' лежит прямо в архиве скрипта (его можно редактировать
//      в браузере во вкладке «Редактор» или загружать новый).
//   2. В «Студии нагрузки → Файлы данных» для 'data/users.csv' можно включить режим:
//        • SPLIT (по умолчанию для уникальных УЗ) — агент на каждом генераторе перед
//          стартом автоматически вырежет свой непересекающийся диапазон строк
//          пропорционально весу генератора (и сохранит заголовок CSV)!
//        • COPY — каждый генератор получит полный справочник целиком.
//   3. SharedArray загружает массив ОДИН РАЗ в разделяемую память процесса k6,
//      поэтому 2000 VU не дублируют CSV в RAM!
// ============================================================================

import http from 'k6/http';
import { check } from 'k6';
import { SharedArray } from 'k6/data';
import exec from 'k6/execution';

const BASE_URL = (__ENV.BASE_URL || 'http://localhost:8080').replace(/\/+$/, '');

// Разбор CSV в init-контексте (1 копия в памяти на весь генератор)
const users = new SharedArray('users_csv', function () {
  const lines = open('./data/users.csv')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Пропускаем строку заголовка (login,password,region)
  return lines.slice(1).map((line) => {
    const [login, password, region] = line.split(',');
    return { login, password, region };
  });
});

export function loginWithCsvUser() {
  // exec.scenario.iterationInTest монотонно растёт внутри генератора без повторов
  const idx = exec.scenario.iterationInTest % users.length;
  const user = users[idx];

  const res = http.post(
    `${BASE_URL}/api/v1/auth/login`,
    JSON.stringify({ username: user.login, password: user.password, region: user.region }),
    {
      headers: { 'Content-Type': 'application/json' },
      tags: { name: 'POST /api/v1/auth/login' },
    }
  );

  check(res, {
    'auth status 200': (r) => r.status === 200,
  });
}

export default function () {
  loginWithCsvUser();
}
