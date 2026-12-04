// ============================================================================
// Пример 1: HTTP REST API — несколько операций, авторизация и тегирование URL
// ============================================================================
// В k6-lab КАЖДАЯ экспортируемая функция (export function ...) автоматически
// распознаётся как отдельная бизнес-операция в «Студии нагрузки»:
//   • для каждой функции задаётся свой целевой RPS / профиль ступеней и свой SLA (p95/p99, % ошибок);
//   • блок export const options в файле писать НЕ нужно — платформа сама генерирует
//     точный сценарий k6 (ramping-arrival-rate или ramping-vus) под число генераторов;
//   • обёртка op() из './__admin/admin.js' позволяет использовать сценарий как в открытой
//     модели (по RPS), так и в закрытой модели (по VU с автоматическим pacing).
// ============================================================================

import http from 'k6/http';
import { op, check } from './__admin/admin.js';

// Переменные окружения задаются в «Студии нагрузки → Переменные окружения».
// Для боевых токенов создайте секрет в «Администрирование → Секреты» и укажите в профиле:
//   API_TOKEN=${secret:API_TOKEN}
// На генераторе подставится реальное значение, а во всех логах и отчётах оно будет скрыто.
const BASE_URL = (__ENV.BASE_URL || 'http://localhost:8080').replace(/\/+$/, '');
const API_TOKEN = __ENV.API_TOKEN || 'demo-token';

// Общие заголовки для всех HTTP-вызовов
function authHeaders() {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${API_TOKEN}`,
  };
}

// Операция 1: Просмотр списка товаров (лёгкий GET-запрос)
export function listCatalog() {
  op(() => {
    const res = http.get(`${BASE_URL}/api/v1/catalog?limit=20`, {
      headers: authHeaders(),
      // ВАЖНО: всегда задавайте осмысленный tags.name для URL с query-параметрами или ID!
      // Иначе каждый уникальный URL породит отдельные корзины гистограммы в Prometheus.
      tags: { name: 'GET /api/v1/catalog' },
      timeout: '10s',
    });

    check(res, {
      'catalog status is 200': (r) => r.status === 200,
    });
  });
}

// Операция 2: Получение карточки конкретного товара по динамическому ID
export function getProductDetail() {
  op(() => {
    const productId = 1000 + ((__VU * 997 + __ITER) % 500);

    const res = http.get(`${BASE_URL}/api/v1/catalog/${productId}`, {
      headers: authHeaders(),
      // Разные productId агрегируются в одну метрику по шаблону маршрута:
      tags: { name: 'GET /api/v1/catalog/:id' },
      timeout: '10s',
    });

    check(res, {
      'product status is 200': (r) => r.status === 200,
    });
  });
}

// Операция 3: Создание заказа (POST JSON с проверкой бизнес-ответа)
export function createOrder() {
  op(() => {
    const payload = JSON.stringify({
      customerId: `cust-${__VU}`,
      productId: 1001,
      quantity: 1,
      requestId: `${__VU}-${__ITER}-${Date.now()}`,
    });

    const res = http.post(`${BASE_URL}/api/v1/orders`, payload, {
      headers: authHeaders(),
      tags: { name: 'POST /api/v1/orders' },
      timeout: '10s',
    });

    check(res, {
      'order created (200/201)': (r) => r.status === 200 || r.status === 201,
      'has orderId': (r) => {
        try {
          return Boolean(r.json('orderId'));
        } catch (_) {
          return false;
        }
      },
    });
  });
}

// default используется при запуске всего набора операций подряд в «Отладке скрипта»
export default function () {
  listCatalog();
  getProductDetail();
  createOrder();
}
