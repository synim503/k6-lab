const e=[{id:"http-rest-api",title:"HTTP REST API: несколько операций, авторизация и группировка URL",protocol:"HTTP / REST",badgeVariant:"info",suggestedName:"orders-rest-api",summary:"Эталонный HTTP-сценарий из 3 операций (каталог, карточка товара, создание заказа) с защитой Prometheus от взрыва кардинальности динамических URL через tags.name и передачей секретов.",entrypoint:"main.js",defaultExecFn:"createOrder",env:{BASE_URL:"http://localhost:8080",API_TOKEN:"${secret:API_TOKEN}"},files:{"main.js":`// ============================================================================
// Пример 1: HTTP REST API — несколько операций, авторизация и тегирование URL
// ============================================================================
// В k6-lab КАЖДАЯ экспортируемая функция (export function ...) автоматически
// распознаётся как отдельная бизнес-операция в «Студии нагрузки»:
//   • для каждой функции задаётся свой целевой RPS / профиль ступеней и свой SLA (p95/p99, % ошибок);
//   • блок export const options в файле писать НЕ нужно — платформа сама генерирует
//     точный сценарий k6 (constant-arrival-rate / ramping-arrival-rate) под число генераторов.
// ============================================================================

import http from 'k6/http';
import { check } from 'k6';

// Переменные окружения задаются в «Студии нагрузки → Переменные окружения».
// Секреты подключаются синтаксисом \${secret:ИМЯ_СЕКРЕТА}: на генераторе подставится
// реальное значение, а во всех логах и отчётах оно будет автоматически замаскировано.
const BASE_URL = (__ENV.BASE_URL || 'http://localhost:8080').replace(/\\/+$/, '');
const API_TOKEN = __ENV.API_TOKEN || 'demo-token';

// Общие заголовки для всех HTTP-вызовов
function authHeaders() {
  return {
    'Content-Type': 'application/json',
    Authorization: \`Bearer \${API_TOKEN}\`,
  };
}

// Операция 1: Просмотр списка товаров (лёгкий GET-запрос)
export function listCatalog() {
  const res = http.get(\`\${BASE_URL}/api/v1/catalog?limit=20\`, {
    headers: authHeaders(),
    // ВАЖНО: всегда задавайте осмысленный tags.name для URL с параметрами/ID!
    // Иначе каждый уникальный URL создаст отдельные 172 корзины гистограммы в Prometheus.
    tags: { name: 'GET /api/v1/catalog' },
  });

  check(res, {
    'catalog status is 200': (r) => r.status === 200,
  });
}

// Операция 2: Получение карточки конкретного товара по динамическому ID
export function getProductDetail() {
  const productId = 1000 + ((__VU * 997 + __ITER) % 500);

  const res = http.get(\`\${BASE_URL}/api/v1/catalog/\${productId}\`, {
    headers: authHeaders(),
    // Разные productId агрегируются в одну метрику по шаблону маршрута:
    tags: { name: 'GET /api/v1/catalog/:id' },
  });

  check(res, {
    'product status is 200': (r) => r.status === 200,
  });
}

// Операция 3: Создание заказа (POST JSON с проверкой бизнес-ответа)
export function createOrder() {
  const payload = JSON.stringify({
    customerId: \`cust-\${__VU}\`,
    productId: 1001,
    quantity: 1,
    requestId: \`\${__VU}-\${__ITER}-\${Date.now()}\`,
  });

  const res = http.post(\`\${BASE_URL}/api/v1/orders\`, payload, {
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
}

// default используется при ручном запуске в «Отладке скрипта» (Песочнице)
export default function () {
  listCatalog();
  getProductDetail();
  createOrder();
}
`}},{id:"kafka-producer-consumer",title:"Apache Kafka (xk6-kafka): Producer, Consumer, SASL/TLS и SLA",protocol:"Kafka (xk6)",badgeVariant:"purple",suggestedName:"kafka-events-load",summary:"Отправка и чтение сообщений в Apache Kafka через встроенное расширение k6/x/kafka (раскатывается на генераторы по умолчанию). Замер чистого времени брокера и учёт ошибок через хелпер op().",entrypoint:"main.js",defaultExecFn:"produceOrderEvent",env:{KAFKA_BROKERS:"kafka-01:9092,kafka-02:9092",KAFKA_TOPIC:"orders.events.v1",KAFKA_SASL_ALG:"none",KAFKA_USER:"loadtest",KAFKA_PASSWORD:"${secret:KAFKA_PASSWORD}"},files:{"main.js":`// ============================================================================
// Пример 2: Apache Kafka (xk6-kafka) — Producer & Consumer с замером SLA
// ============================================================================
// Полная сборка xk6 с модулем 'k6/x/kafka' устанавливается на все генераторы
// по умолчанию (ничего докачивать не требуется).
//
// Как устроен замер метрик для не-HTTP протоколов (Kafka, SQL, gRPC, MQTT):
//   • Платформа автоматически подкладывает в архив каждого скрипта модуль './__admin/admin.js'.
//   • Обёртка op(() => { ... }) замеряет длительность вызова в метрику k6_op_duration_seconds
//     (по ней считаются p50/p90/p95/p99 на всех графиках, ступенях и в сравнении прогонов),
//     а любое исключение или проваленный check() из './__admin/admin.js' идёт в % ошибок!
// ============================================================================

import {
  Writer,
  Reader,
  SchemaRegistry,
  SCHEMA_TYPE_STRING,
  SASL_PLAIN,
  SASL_SCRAM_SHA256,
  SASL_SCRAM_SHA512,
} from 'k6/x/kafka';
import { op, check } from './__admin/admin.js';

// Конфигурация подключения из переменных окружения скрипта/профиля
const BROKERS = (__ENV.KAFKA_BROKERS || 'localhost:9092')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const TOPIC = __ENV.KAFKA_TOPIC || 'orders.events.v1';

// Опциональная настройка SASL (none | plain | scram-sha256 | scram-sha512)
function buildSaslConfig() {
  const alg = (__ENV.KAFKA_SASL_ALG || 'none').toLowerCase();
  if (alg === 'none' || !alg) return undefined;
  const map = {
    plain: SASL_PLAIN,
    'scram-sha256': SASL_SCRAM_SHA256,
    'scram-sha512': SASL_SCRAM_SHA512,
  };
  return {
    username: __ENV.KAFKA_USER || '',
    password: __ENV.KAFKA_PASSWORD || '',
    algorithm: map[alg] || SASL_SCRAM_SHA512,
  };
}

const sasl = buildSaslConfig();
const sr = new SchemaRegistry();

// ВАЖНО: Writer и Reader создаются ОДИН РАЗ на виртуального пользователя (в init-контексте),
// чтобы переиспользовать постоянные TCP-соединения к брокерам Kafka, а не открывать сокет на каждый вызов!
const writer = new Writer({
  brokers: BROKERS,
  topic: TOPIC,
  requiredAcks: 1, // 1 = подтверждение лидера партиции, -1 = все ISR-реплики
  sasl,
  // При использовании TLS раскомментируйте:
  // tls: { enableTls: true, insecureSkipTlsVerify: false },
});

const reader = new Reader({
  brokers: BROKERS,
  groupTopics: [TOPIC],
  groupID: __ENV.KAFKA_GROUP_ID || 'k6-lab-consumer-group',
  maxWait: '1s',
  sasl,
});

// Операция 1: Публикация события заказа в топик Kafka (Producer)
export function produceOrderEvent() {
  op(() => {
    const orderId = \`ord-\${__VU}-\${__ITER}-\${Date.now()}\`;
    const eventJson = JSON.stringify({
      eventId: orderId,
      eventType: 'ORDER_CREATED',
      amount: 2490.5,
      currency: 'RUB',
      createdAt: new Date().toISOString(),
    });

    writer.produce({
      messages: [
        {
          // Ключ определяет партицию (сообщения одного клиента идут строго по порядку)
          key: sr.serialize({ data: \`cust-\${__VU}\`, schemaType: SCHEMA_TYPE_STRING }),
          value: sr.serialize({ data: eventJson, schemaType: SCHEMA_TYPE_STRING }),
          headers: {
            source: 'k6-lab',
            traceId: orderId,
          },
        },
      ],
    });
  });
}

// Операция 2: Вычитка пачки сообщений Consumer-группой
export function consumeOrderBatch() {
  op(() => {
    const messages = reader.consume({ limit: 10 });
    check(messages, {
      'received array of messages': (msgs) => Array.isArray(msgs),
    });
  });
}

// Корректное закрытие сетевых соединений по окончании прогона
export function teardown() {
  writer.close();
  reader.close();
}

export default function () {
  produceOrderEvent();
}
`}},{id:"sql-postgres",title:"PostgreSQL / MySQL (xk6-sql): пул соединений, SELECT и INSERT",protocol:"SQL (xk6)",badgeVariant:"success",suggestedName:"postgres-db-load",summary:"Прямое нагрузочное тестирование СУБД PostgreSQL (или MySQL) через встроенный драйвер k6/x/sql с параметризованными запросами и точным замером времени выполнения SQL в op().",entrypoint:"main.js",defaultExecFn:"selectAccountBalance",env:{DB_DSN:"postgres://app_user:${secret:DB_PASSWORD}@db-host:5432/app_db?sslmode=disable"},files:{"main.js":`// ============================================================================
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

// Строка подключения берётся из переменной окружения (пароль — из секрета \${secret:DB_PASSWORD})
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
    const txRef = \`k6-\${__VU}-\${__ITER}-\${Date.now()}\`;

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
`}},{id:"grpc-microservice",title:"gRPC микросервис: .proto-контракт, пул канала и проверка StatusOK",protocol:"gRPC",badgeVariant:"warning",suggestedName:"grpc-billing-service",summary:"Двухфайловый сценарий (main.js + billing.proto) для тестирования gRPC-сервисов с ленивой установкой соединения один раз на виртуального пользователя и проверкой кодов ответа.",entrypoint:"main.js",defaultExecFn:"checkLimit",env:{GRPC_TARGET:"billing-svc:9090",GRPC_PLAINTEXT:"true"},files:{"main.js":`// ============================================================================
// Пример 4: Тестирование gRPC-сервиса с загрузкой .proto-схемы
// ============================================================================
// Обратите внимание на панель «Файлы» слева: рядом с main.js лежит billing.proto.
// При сохранении скрипта оба файла упаковываются в единый версионируемый архив!
// ============================================================================

import grpc from 'k6/net/grpc';
import { op, check } from './__admin/admin.js';

const TARGET = __ENV.GRPC_TARGET || 'localhost:9090';
const PLAINTEXT = (__ENV.GRPC_PLAINTEXT || 'true') === 'true';

const client = new grpc.Client();
// .proto загружается строго в init-контексте (до старта итераций)
client.load(['.'], 'billing.proto');

// Флаг установки TCP/HTTP2-соединения отдельно для каждого VU
let connected = false;

function ensureConnected() {
  if (!connected) {
    client.connect(TARGET, { plaintext: PLAINTEXT, timeout: '5s' });
    connected = true;
  }
}

// Операция 1: Проверка платёжного лимита клиента по gRPC
export function checkLimit() {
  op(() => {
    ensureConnected();

    const response = client.invoke('billing.v1.BillingService/CheckLimit', {
      customer_id: \`cust-\${__VU}\`,
      amount_minor: 150000,
      currency: 'RUB',
    });

    check(response, {
      'gRPC status is OK': (r) => r && r.status === grpc.StatusOK,
      'limit approved': (r) => Boolean(r && r.message && r.message.approved !== undefined),
    });
  });
}

export function teardown() {
  if (connected) {
    client.close();
  }
}

export default function () {
  checkLimit();
}
`,"billing.proto":`syntax = "proto3";

package billing.v1;

service BillingService {
  rpc CheckLimit (CheckLimitRequest) returns (CheckLimitResponse);
}

message CheckLimitRequest {
  string customer_id = 1;
  int64 amount_minor = 2;
  string currency = 3;
}

message CheckLimitResponse {
  bool approved = 1;
  int64 remaining_minor = 2;
}
`}},{id:"csv-shared-split",title:"Параметризация из CSV: SharedArray + нарезка SPLIT по генераторам",protocol:"CSV / Тест-данные",badgeVariant:"default",suggestedName:"auth-csv-users",summary:"Многофайловый пример (main.js + data/users.csv): экономичное чтение больших CSV в SharedArray (одна копия в памяти на все VU) и уникальная нарезка строк SPLIT между генераторами.",entrypoint:"main.js",defaultExecFn:"loginWithCsvUser",env:{BASE_URL:"http://localhost:8080"},files:{"main.js":`// ============================================================================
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

const BASE_URL = (__ENV.BASE_URL || 'http://localhost:8080').replace(/\\/+$/, '');

// Разбор CSV в init-контексте (1 копия в памяти на весь генератор)
const users = new SharedArray('users_csv', function () {
  const lines = open('./data/users.csv')
    .split(/\\r?\\n/)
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
    \`\${BASE_URL}/api/v1/auth/login\`,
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
`,"data/users.csv":`login,password,region
user_0001,Passw0rd_1,msk
user_0002,Passw0rd_2,spb
user_0003,Passw0rd_3,ekb
user_0004,Passw0rd_4,nsk
user_0005,Passw0rd_5,kzn
`}},{id:"mqtt-websocket",title:"WebSocket и MQTT (xk6-mqtt): двусторонние и IoT-протоколы",protocol:"WS / MQTT",badgeVariant:"purple",suggestedName:"realtime-ws-mqtt",summary:"Проверка двустороннего обмена по WebSocket (k6/ws) и публикации телеметрии в MQTT-брокер (k6/x/mqtt) с точным замером задержки round-trip через op().",entrypoint:"main.js",defaultExecFn:"wsPingRoundtrip",env:{WS_URL:"ws://localhost:8080/ws/echo",MQTT_BROKER:"tcp://mqtt-broker:1883",MQTT_TOPIC:"devices/telemetry"},files:{"main.js":`// ============================================================================
// Пример 6: Тестирование WebSocket и MQTT (xk6-mqtt)
// ============================================================================
// Показывает два популярных сценария реального времени:
//   • wsPingRoundtrip()   — установка WebSocket-сессии, отправка сообщения и ожидание ответа;
//   • publishTelemetry()  — публикация сообщения в MQTT-брокер через встроенный 'k6/x/mqtt'.
// ============================================================================

import ws from 'k6/ws';
import { Client as MqttClient } from 'k6/x/mqtt';
import { op, check } from './__admin/admin.js';

const WS_URL = __ENV.WS_URL || 'ws://localhost:8080/ws/echo';
const MQTT_BROKER = __ENV.MQTT_BROKER || 'tcp://localhost:1883';
const MQTT_TOPIC = __ENV.MQTT_TOPIC || 'devices/telemetry';

// Операция 1: Замер полного цикла обмена по WebSocket
export function wsPingRoundtrip() {
  op(() => {
    let gotReply = false;

    const res = ws.connect(WS_URL, { tags: { name: 'WS /ws/echo' } }, function (socket) {
      socket.on('open', function () {
        socket.send(JSON.stringify({ type: 'PING', vu: __VU, ts: Date.now() }));
      });

      socket.on('message', function () {
        gotReply = true;
        socket.close();
      });

      socket.setTimeout(function () {
        socket.close();
      }, 5000);
    });

    check(res, {
      'ws handshake 101': (r) => r && r.status === 101,
      'ws reply received': () => gotReply,
    });
  });
}

// Операция 2: Публикация телеметрии устройства по протоколу MQTT (QoS 1)
export function publishMqttTelemetry() {
  op(() => {
    const client = new MqttClient(
      [MQTT_BROKER],
      __ENV.MQTT_USER || '',
      __ENV.MQTT_PASSWORD || '',
      false, // cleansess
      \`k6-vu-\${__VU}-\${__ITER}\`,
      2000 // timeout ms
    );
    client.connect();
    try {
      const msg = JSON.stringify({ deviceId: \`dev-\${__VU}\`, tempC: 36.6, ts: Date.now() });
      client.publish(MQTT_TOPIC, 1, msg, false, 2000);
    } finally {
      client.close(1000);
    }
  });
}

export default function () {
  wsPingRoundtrip();
}
`}}];export{e as S};
