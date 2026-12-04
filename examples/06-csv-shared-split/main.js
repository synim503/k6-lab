// ============================================================================
// Пример 6: Работа с CSV-файлом тестовых данных (SharedArray + нарезка SPLIT)
// ============================================================================
// Как k6-lab работает с тестовыми данными на кластере генераторов:
//   1. Файл 'data/users.csv' лежит прямо в архиве скрипта (его можно редактировать
//      в браузере во вкладке «Редактор» или загружать новый).
//   2. В «Студии нагрузки → Тестовые данные (CSV)» для 'data/users.csv' можно выбрать:
//        • SPLIT — агент на каждом генераторе перед стартом автоматически вырежет
//          свой непересекающийся диапазон строк пропорционально весу генератора
//          (сохранив строку заголовка CSV), чтобы разные генераторы не брали одни и те же УЗ!
//        • COPY — каждый генератор получит полный справочник целиком.
//   3. SharedArray загружает массив ОДИН РАЗ в разделяемую память процесса k6,
//      поэтому 2000 VU не дублируют CSV в оперативной памяти!
// ============================================================================

import http from 'k6/http';
import { SharedArray } from 'k6/data';
import exec from 'k6/execution';
import { op, check } from './__admin/admin.js';

const BASE_URL = (__ENV.BASE_URL || 'http://localhost:8080').replace(/\/+$/, '');

// Разбор CSV в init-контексте (1 копия в памяти на весь генератор)
const users = new SharedArray('users_csv', function () {
  const lines = open('./data/users.csv')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Пропускаем строку заголовка (login,password,region)
  const parsed = lines.slice(1).map((line) => {
    const [login, password, region] = line.split(',');
    return { login, password, region };
  });

  if (parsed.length === 0) {
    throw new Error('Файл data/users.csv не содержит строк с учётными записями');
  }
  return parsed;
});

export function loginWithCsvUser() {
  op(() => {
    // exec.scenario.iterationInTest монотонно растёт внутри генератора без повторов
    const idx = exec.scenario.iterationInTest % users.length;
    const user = users[idx];

    const res = http.post(
      `${BASE_URL}/api/v1/auth/login`,
      JSON.stringify({ username: user.login, password: user.password, region: user.region }),
      {
        headers: { 'Content-Type': 'application/json' },
        tags: { name: 'POST /api/v1/auth/login' },
        timeout: '10s',
      }
    );

    check(res, {
      'auth status 200': (r) => r.status === 200,
    });
  });
}

export default function () {
  loginWithCsvUser();
}
