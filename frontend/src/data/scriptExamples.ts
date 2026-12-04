export interface ScriptExampleTemplate {
  id: string;
  title: string;
  protocol: string;
  badgeVariant: 'info' | 'purple' | 'success' | 'warning' | 'default';
  suggestedName: string;
  summary: string;
  entrypoint: string;
  defaultExecFn: string;
  env: Record<string, string>;
  files: Record<string, string>;
}

const DEMO_CA_PEM = `# Демонстрационный корневой сертификат CA (для локальной проверки сборки).
# Для реального стенда замените содержимое на сертификат вашего УЦ или задайте KAFKA_CA_PEM=\${secret:KAFKA_CA_PEM}.
-----BEGIN CERTIFICATE-----
MIIBiDCCAS2gAwIBAgIUIiT0BWGvSHVVZ78TCRRh1BkntbEwCgYIKoZIzj0EAwIw
GTEXMBUGA1UEAwwOazYtbGFiLWRlbW8tY2EwHhcNMjYxMjA0MDgxNDQzWhcNMzYx
MjAxMDgxNDQzWjAZMRcwFQYDVQQDDA5rNi1sYWItZGVtby1jYTBZMBMGByqGSM49
AgEGCCqGSM49AwEHA0IABAOJPmQrzMJGTB9PQqlChnzLtC9w2hLSw1NnwZuwxoN/
QK0Tl+RIo+8ojUGHmjPVeZemYcCr0EAXH39h7uPkNCyjUzBRMB0GA1UdDgQWBBS/
Tm4SDL2HBGTDv41CLbMMLiLjrzAfBgNVHSMEGDAWgBS/Tm4SDL2HBGTDv41CLbMM
LiLjrzAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0kAMEYCIQCS6BWWUwaG
W1GnUwC8Yg7LcSDxFEcFaw0vhGyhbnS43wIhAJyUsGP3+TXt0wbwtgPc9T9xW7YF
L63584Yg+gFiI96J
-----END CERTIFICATE-----
`;

const DEMO_CLIENT_CERT_PEM = `# Демонстрационный клиентский сертификат CN=k6-lab-demo-client.
# Замените на клиентский сертификат стенда или задайте KAFKA_CLIENT_CERT_PEM=\${secret:KAFKA_CLIENT_CERT_PEM}.
-----BEGIN CERTIFICATE-----
MIIBjzCCATWgAwIBAgIUSyYti1KtXxkJWwEQ01YPEO0zfLEwCgYIKoZIzj0EAwIw
GTEXMBUGA1UEAwwOazYtbGFiLWRlbW8tY2EwHhcNMjYxMjA0MDgxNDQzWhcNMzYx
MjAxMDgxNDQzWjAdMRswGQYDVQQDDBJrNi1sYWItZGVtby1jbGllbnQwWTATBgcq
hkjOPQIBBggqhkjOPQMBBwNCAAT+nv3HyP10GSUdlJHgA3jIWOTD1PV8EC4bEFXs
WRAHY8VCgI8o1eZYAQ/sg4rCKnvVDCJ+dlV+9to9kf5FatiMo1cwVTATBgNVHSUE
DDAKBggrBgEFBQcDAjAdBgNVHQ4EFgQU3x6L2wW0RPhYyNvyaMwr3FBr9CMwHwYD
VR0jBBgwFoAUv05uEgy9hwRkw7+NQi2zDC4i468wCgYIKoZIzj0EAwIDSAAwRQIh
AOc82EjkRuZA0PWvOW1xF5sF2wqWSyuXmBk574xJbk8UAiB/QanhpZcWgpKO7XLr
FDFly6zSjRMD/Czmc8e2yiSWrA==
-----END CERTIFICATE-----
`;

const DEMO_CLIENT_KEY_PEM = `# Демонстрационный приватный ключ PKCS#8 без пароля (ТОЛЬКО ДЛЯ ПРИМЕРА).
# На боевом/тестовом стенде храните приватный ключ в «Администрирование → Секреты»
# и передавайте через KAFKA_CLIENT_KEY_PEM=\${secret:KAFKA_CLIENT_KEY_PEM}!
-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgH2QX0UDp6dvJXl7G
CythxeR+kMynpMG6+WRUfUWN/cahRANCAAT+nv3HyP10GSUdlJHgA3jIWOTD1PV8
EC4bEFXsWRAHY8VCgI8o1eZYAQ/sg4rCKnvVDCJ+dlV+9to9kf5FatiM
-----END PRIVATE KEY-----
`;

export const SCRIPT_EXAMPLES: ScriptExampleTemplate[] = [
  {
    id: 'http-rest-api',
    title: 'HTTP REST API: несколько операций, авторизация и группировка URL',
    protocol: 'HTTP / REST',
    badgeVariant: 'info',
    suggestedName: 'orders-rest-api',
    summary:
      'Эталонный HTTP-сценарий из 3 операций (каталог, карточка товара, создание заказа) с обёрткой op() для открытой и закрытой моделей нагрузки и защитой Prometheus от взрыва кардинальности через tags.name.',
    entrypoint: 'main.js',
    defaultExecFn: 'createOrder',
    env: {
      BASE_URL: 'http://localhost:8080',
      API_TOKEN: 'demo-token',
    },
    files: {
      'main.js': `// ============================================================================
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
//   API_TOKEN=\${secret:API_TOKEN}
// На генераторе подставится реальное значение, а во всех логах и отчётах оно будет скрыто.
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
  op(() => {
    const res = http.get(\`\${BASE_URL}/api/v1/catalog?limit=20\`, {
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

    const res = http.get(\`\${BASE_URL}/api/v1/catalog/\${productId}\`, {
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
  });
}

// default используется при запуске всего набора операций подряд в «Отладке скрипта»
export default function () {
  listCatalog();
  getProductDetail();
  createOrder();
}
`,
    },
  },
  {
    id: 'kafka-producer-consumer',
    title: 'Apache Kafka (xk6-kafka): Producer, Consumer, SASL и SLA',
    protocol: 'Kafka (SASL)',
    badgeVariant: 'purple',
    suggestedName: 'kafka-events-load',
    summary:
      'Отправка и вычитка сообщений в Apache Kafka (PLAINTEXT / SASL PLAIN / SCRAM-SHA-256 / SCRAM-SHA-512) через встроенное расширение k6/x/kafka с замером SLA и ошибок в op().',
    entrypoint: 'main.js',
    defaultExecFn: 'produceOrderEvent',
    env: {
      KAFKA_BROKERS: 'localhost:9092',
      KAFKA_TOPIC: 'orders.events.v1',
      KAFKA_GROUP_ID: 'k6-lab-consumer-group',
      KAFKA_SASL_ALG: 'none',
      KAFKA_USER: 'loadtest',
      KAFKA_PASSWORD: '',
    },
    files: {
      'main.js': `// ============================================================================
// Пример 2: Apache Kafka (xk6-kafka) — Producer & Consumer (PLAINTEXT / SASL)
// ============================================================================
// Полная сборка xk6 с модулем 'k6/x/kafka' раскатывается на все генераторы
// и сервер админки по умолчанию (ничего собирать вручную не нужно).
//
// Для подключения к Kafka по клиентским сертификатам (mTLS: PEM / Секреты / JKS)
// см. соседний пример «Apache Kafka по сертификату (mTLS)».
//
// Как устроен замер SLA для не-HTTP протоколов:
//   • Платформа автоматически подкладывает рядом со скриптом модуль './__admin/admin.js'.
//   • Обёртка op(() => { ... }) записывает длительность операции в метрику op_duration
//     (по ней строятся p50/p90/p95/p99 на всех графиках, ступенях и автостопе),
//     а любое исключение или проваленный check() из './__admin/admin.js' идёт в % ошибок.
// ============================================================================

import {
  Writer,
  Reader,
  SchemaRegistry,
  SCHEMA_TYPE_STRING,
  SASL_PLAIN,
  SASL_SCRAM_SHA256,
  SASL_SCRAM_SHA512,
  CODEC_SNAPPY,
} from 'k6/x/kafka';
import { op, check } from './__admin/admin.js';

const BROKERS = (__ENV.KAFKA_BROKERS || 'localhost:9092')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const TOPIC = __ENV.KAFKA_TOPIC || 'orders.events.v1';

// Настройка SASL: none | plain | scram-sha256 | scram-sha512
// Пароль на стенде рекомендуется хранить в Секретах: KAFKA_PASSWORD=\${secret:KAFKA_PASSWORD}
function buildSaslConfig() {
  const alg = (__ENV.KAFKA_SASL_ALG || 'none').trim().toLowerCase();
  if (!alg || alg === 'none') return undefined;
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
// чтобы переиспользовать постоянные TCP-соединения к брокерам Kafka!
const writer = new Writer({
  brokers: BROKERS,
  topic: TOPIC,
  requiredAcks: 1, // 1 = подтверждение лидера партиции, -1 = все ISR-реплики
  compression: CODEC_SNAPPY,
  ...(sasl ? { sasl } : {}),
});

const reader = new Reader({
  brokers: BROKERS,
  groupTopics: [TOPIC],
  groupId: __ENV.KAFKA_GROUP_ID || 'k6-lab-consumer-group',
  maxWait: '1s',
  ...(sasl ? { sasl } : {}),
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
    // expectTimeout: true позволяет корректно вернуть меньше 10 сообщений, если топик почти пуст,
    // не выбрасывая ошибку таймаута ожидания полной пачки.
    const messages = reader.consume({ limit: 10, expectTimeout: true });
    check(messages, {
      'received array of messages': (msgs) => Array.isArray(msgs),
    });
  });
}

export function teardown() {
  writer.close();
  reader.close();
}

export default function () {
  produceOrderEvent();
}
`,
    },
  },
  {
    id: 'kafka-mtls-certs',
    title: 'Apache Kafka по сертификату (mTLS): Секреты PEM, файлы .pem и JKS',
    protocol: 'Kafka (mTLS)',
    badgeVariant: 'purple',
    suggestedName: 'kafka-mtls-ssl',
    summary:
      'Подключение к защищённому кластеру Kafka по двустороннему TLS (mTLS): передача сертификатов и приватного ключа через «Секреты» (AES-GCM), файлы certs/*.pem в архиве скрипта или Java KeyStore (.jks) без гонок между VU.',
    entrypoint: 'main.js',
    defaultExecFn: 'produceSecureEvent',
    env: {
      KAFKA_BROKERS: 'kafka-ssl-01:9093,kafka-ssl-02:9093',
      KAFKA_TOPIC: 'payments.secure.v1',
      KAFKA_GROUP_ID: 'k6-lab-mtls-consumer',
      KAFKA_CERT_MODE: 'pem',
      KAFKA_INSECURE_TLS: 'false',
    },
    files: {
      'main.js': `// ============================================================================
// Пример 3: Доступ к Apache Kafka по клиентскому сертификату (mTLS / SSL)
// ============================================================================
// Сценарий поддерживает ВСЕ 3 корпоративных способа передачи сертификатов:
//
// СПОСОБ А (Рекомендуемый для стендов) — через «Администрирование → Секреты»:
//   1. Зайдите в «Администрирование → Секреты → Добавить секрет» и загрузите
//      кнопкой «Загрузить из файла (.pem / .crt / .key)» три секрета:
//        • KAFKA_CA_PEM          — корневой/промежуточный сертификат УЦ брокера (ca.pem)
//        • KAFKA_CLIENT_CERT_PEM — клиентский сертификат (client.crt / цепочка PEM)
//        • KAFKA_CLIENT_KEY_PEM  — приватный ключ клиента БЕЗ пароля (client.key)
//   2. В «Студии нагрузки → Переменные окружения» укажите:
//        KAFKA_CA_PEM=\${secret:KAFKA_CA_PEM}
//        KAFKA_CLIENT_CERT_PEM=\${secret:KAFKA_CLIENT_CERT_PEM}
//        KAFKA_CLIENT_KEY_PEM=\${secret:KAFKA_CLIENT_KEY_PEM}
//      Ключи расшифровываются только в памяти агента и никогда не попадают на диск или в логи!
//
// СПОСОБ Б — PEM-файлы прямо внутри архива скрипта (папка certs/ слева):
//   Если переменные KAFKA_*_PEM не заданы, скрипт автоматически читает файлы
//   'certs/ca.pem', 'certs/client.crt' и 'certs/client.key' из дерева файлов скрипта.
//
// СПОСОБ В — Java KeyStore (.jks), если сертификаты выданы в виде keystore.jks / truststore.jks:
//   Загрузите .jks в папку certs/, поставьте KAFKA_CERT_MODE=jks и задайте пароли/алиасы.
//   Внутри используется SharedArray + LoadJKS: JKS распаковывается ровно 1 раз на генератор
//   в разделяемую память без файловых гонок даже при 1000+ виртуальных пользователей!
//
// Полезные команды конвертации (если выдан .p12/.pfx или зашифрованный ключ):
//   • Извлечь PEM из PKCS#12 (.p12 / .pfx):
//       openssl pkcs12 -in client.p12 -clcerts -nokeys -out client.crt
//       openssl pkcs12 -in client.p12 -cacerts -nokeys -chain -out ca.pem
//       openssl pkcs12 -in client.p12 -nocerts -nodes -out client.key
//   • Снять пароль с зашифрованного приватного ключа (ENCRYPTED PRIVATE KEY):
//       openssl pkcs8 -in encrypted.key -out client.key
// ============================================================================

import {
  Writer,
  Reader,
  SchemaRegistry,
  LoadJKS,
  SCHEMA_TYPE_STRING,
  TLS_1_2,
  SASL_PLAIN,
  SASL_SCRAM_SHA256,
  SASL_SCRAM_SHA512,
} from 'k6/x/kafka';
import { SharedArray } from 'k6/data';
import { op, check } from './__admin/admin.js';

const BROKERS = (__ENV.KAFKA_BROKERS || 'localhost:9093')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const TOPIC = __ENV.KAFKA_TOPIC || 'payments.secure.v1';
const CERT_MODE = (__ENV.KAFKA_CERT_MODE || 'pem').trim().toLowerCase();

// Если используется режим KAFKA_CERT_MODE=jks — распаковываем JKS один раз в SharedArray (на VU 0),
// чтобы сотни VU не перезаписывали временные .pem-файлы друг друга при параллельном старте.
const jksPemBundle =
  CERT_MODE === 'jks'
    ? new SharedArray('kafka_jks_pem_bundle', function () {
        const keystorePath = __ENV.KAFKA_JKS_PATH || 'certs/keystore.jks';
        const truststorePath = __ENV.KAFKA_TRUSTSTORE_JKS_PATH || '';

        // Поддерживается как один общий .jks, так и раздельные truststore.jks + keystore.jks
        if (truststorePath) {
          const trust = LoadJKS({
            path: truststorePath,
            password: __ENV.KAFKA_TRUSTSTORE_PASSWORD || '',
            serverCaAlias: __ENV.KAFKA_JKS_CA_ALIAS || 'caroot',
          });
          const key = LoadJKS({
            path: keystorePath,
            password: __ENV.KAFKA_JKS_PASSWORD || '',
            clientCertAlias: __ENV.KAFKA_JKS_CERT_ALIAS || 'client',
            clientKeyAlias: __ENV.KAFKA_JKS_KEY_ALIAS || 'client',
            clientKeyPassword: __ENV.KAFKA_JKS_KEY_PASSWORD || __ENV.KAFKA_JKS_PASSWORD || '',
          });
          return [
            {
              serverCaPem: open(trust.serverCaPem),
              clientCertPem: (key.clientCertsPem || []).map((f) => open(f)).join('\\n'),
              clientKeyPem: open(key.clientKeyPem),
            },
          ];
        }

        const combined = LoadJKS({
          path: keystorePath,
          password: __ENV.KAFKA_JKS_PASSWORD || '',
          serverCaAlias: __ENV.KAFKA_JKS_CA_ALIAS || 'caroot',
          clientCertAlias: __ENV.KAFKA_JKS_CERT_ALIAS || 'client',
          clientKeyAlias: __ENV.KAFKA_JKS_KEY_ALIAS || 'client',
          clientKeyPassword: __ENV.KAFKA_JKS_KEY_PASSWORD || __ENV.KAFKA_JKS_PASSWORD || '',
        });
        return [
          {
            serverCaPem: open(combined.serverCaPem),
            // Склеиваем всю цепочку сертификатов клиента (leaf + intermediate CA)
            clientCertPem: (combined.clientCertsPem || []).map((f) => open(f)).join('\\n'),
            clientKeyPem: open(combined.clientKeyPem),
          },
        ];
      })[0]
    : null;

function buildTlsConfig() {
  const insecureSkipTlsVerify = (__ENV.KAFKA_INSECURE_TLS || 'false') === 'true';

  if (CERT_MODE === 'jks' && jksPemBundle) {
    return {
      enableTls: true,
      minVersion: TLS_1_2,
      insecureSkipTlsVerify,
      serverCaPem: jksPemBundle.serverCaPem,
      clientCertPem: jksPemBundle.clientCertPem,
      clientKeyPem: jksPemBundle.clientKeyPem,
    };
  }

  // ВАЖНАЯ ОСОБЕННОСТЬ xk6-kafka:
  // Поле serverCaPem ОБЯЗАТЕЛЬНО должно быть заполнено при использовании клиентских сертификатов!
  // Если оставить serverCaPem пустым, xk6-kafka пропустит загрузку clientCertPem и clientKeyPem.
  // Каждое поле принимает ЛИБО PEM-строку из Секретов (__ENV), ЛИБО путь к файлу в архиве скрипта:
  return {
    enableTls: true,
    minVersion: TLS_1_2,
    insecureSkipTlsVerify,
    serverCaPem: __ENV.KAFKA_CA_PEM || 'certs/ca.pem',
    clientCertPem: __ENV.KAFKA_CLIENT_CERT_PEM || 'certs/client.crt',
    clientKeyPem: __ENV.KAFKA_CLIENT_KEY_PEM || 'certs/client.key',
  };
}

// Опционально: если кластер использует mTLS + SASL одновременно (протокол SASL_SSL)
function buildOptionalSasl() {
  const alg = (__ENV.KAFKA_SASL_ALG || 'none').trim().toLowerCase();
  if (!alg || alg === 'none') return undefined;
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

const tls = buildTlsConfig();
const sasl = buildOptionalSasl();
const sr = new SchemaRegistry();

const writer = new Writer({
  brokers: BROKERS,
  topic: TOPIC,
  requiredAcks: -1, // -1 = подтверждение всех синхронных реплик (типично для платёжных топиков)
  tls,
  ...(sasl ? { sasl } : {}),
});

const reader = new Reader({
  brokers: BROKERS,
  groupTopics: [TOPIC],
  groupId: __ENV.KAFKA_GROUP_ID || 'k6-lab-mtls-consumer',
  maxWait: '1s',
  tls,
  ...(sasl ? { sasl } : {}),
});

// Операция 1: Отправка защищённого платёжного сообщения в Kafka по mTLS
export function produceSecureEvent() {
  op(() => {
    const paymentId = \`pay-\${__VU}-\${__ITER}-\${Date.now()}\`;
    const payload = JSON.stringify({
      paymentId,
      accountFrom: \`4081781000000\${String(__VU).padStart(7, '0')}\`,
      amountMinor: 150000,
      currency: 'RUB',
      timestamp: new Date().toISOString(),
    });

    writer.produce({
      messages: [
        {
          key: sr.serialize({ data: paymentId, schemaType: SCHEMA_TYPE_STRING }),
          value: sr.serialize({ data: payload, schemaType: SCHEMA_TYPE_STRING }),
          headers: {
            authMode: CERT_MODE,
            correlationId: paymentId,
          },
        },
      ],
    });
  });
}

// Операция 2: Чтение сообщений из защищённого топика по mTLS
export function consumeSecureBatch() {
  op(() => {
    const messages = reader.consume({ limit: 10, expectTimeout: true });
    check(messages, {
      'mTLS batch consumed': (msgs) => Array.isArray(msgs),
    });
  });
}

export function teardown() {
  writer.close();
  reader.close();
}

export default function () {
  produceSecureEvent();
}
`,
      'certs/ca.pem': DEMO_CA_PEM,
      'certs/client.crt': DEMO_CLIENT_CERT_PEM,
      'certs/client.key': DEMO_CLIENT_KEY_PEM,
    },
  },
  {
    id: 'sql-postgres',
    title: 'PostgreSQL / MySQL (xk6-sql): пул соединений, SELECT и INSERT',
    protocol: 'SQL (xk6)',
    badgeVariant: 'success',
    suggestedName: 'postgres-db-load',
    summary:
      'Прямое нагрузочное тестирование СУБД PostgreSQL (или MySQL) через встроенный драйвер k6/x/sql с контролем пула соединений на VU, параметризованными запросами и замером SLA в op().',
    entrypoint: 'main.js',
    defaultExecFn: 'selectAccountBalance',
    env: {
      DB_DSN: 'postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable',
    },
    files: {
      'main.js': `// ============================================================================
// Пример 4: Нагрузочное тестирование PostgreSQL / MySQL через xk6-sql
// ============================================================================
// В стандартную поставку xk6 на генераторах и сервере админки уже вшиты модули:
//   • 'k6/x/sql'
//   • 'k6/x/sql/driver/postgres'  (PostgreSQL)
//   • 'k6/x/sql/driver/mysql'     (MySQL / MariaDB)
//
// Как передать пароль БД или клиентский сертификат безопасно:
//   • Через секрет в профиле нагрузки:
//       DB_DSN=postgres://app_user:\${secret:DB_PASSWORD}@db-host:5432/app_db?sslmode=require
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
    const txRef = \`k6-\${__VU}-\${__ITER}-\${Date.now()}\`;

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
`,
    },
  },
  {
    id: 'grpc-microservice',
    title: 'gRPC микросервис: .proto-контракт, пул канала и проверка StatusOK',
    protocol: 'gRPC',
    badgeVariant: 'warning',
    suggestedName: 'grpc-billing-service',
    summary:
      'Двухфайловый сценарий (main.js + billing.proto) для тестирования gRPC-сервисов с ленивой установкой HTTP/2-соединения один раз на VU и проверкой кодов ответа.',
    entrypoint: 'main.js',
    defaultExecFn: 'checkLimit',
    env: {
      GRPC_TARGET: 'localhost:9090',
      GRPC_PLAINTEXT: 'true',
    },
    files: {
      'main.js': `// ============================================================================
// Пример 5: Тестирование gRPC-сервиса с загрузкой .proto-схемы
// ============================================================================
// Обратите внимание на панель «Файлы»: рядом с main.js лежит billing.proto
// (его можно редактировать прямо в браузере). При сохранении скрипта оба файла
// упаковываются в единый версионируемый архив и автоматически рассылаются агентам.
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
    client.connect(TARGET, {
      plaintext: PLAINTEXT,
      timeout: '5s',
    });
    connected = true;
  }
}

// Операция 1: Проверка платёжного лимита клиента по gRPC
export function checkLimit() {
  op(() => {
    ensureConnected();

    const response = client.invoke(
      'billing.v1.BillingService/CheckLimit',
      {
        customer_id: \`cust-\${__VU}\`,
        amount_minor: 150000,
        currency: 'RUB',
      },
      { timeout: '5s' }
    );

    check(response, {
      'gRPC status is OK': (r) => Boolean(r && r.status === grpc.StatusOK),
      'limit field present': (r) => Boolean(r && r.message && r.message.approved !== undefined),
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
`,
      'billing.proto': `syntax = "proto3";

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
`,
    },
  },
  {
    id: 'csv-shared-split',
    title: 'Параметризация из CSV: SharedArray + нарезка SPLIT по генераторам',
    protocol: 'CSV / Тест-данные',
    badgeVariant: 'default',
    suggestedName: 'auth-csv-users',
    summary:
      'Многофайловый пример (main.js + data/users.csv): экономичное чтение больших CSV в SharedArray (одна копия в памяти на все VU) и уникальная нарезка строк SPLIT между генераторами.',
    entrypoint: 'main.js',
    defaultExecFn: 'loginWithCsvUser',
    env: {
      BASE_URL: 'http://localhost:8080',
    },
    files: {
      'main.js': `// ============================================================================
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

const BASE_URL = (__ENV.BASE_URL || 'http://localhost:8080').replace(/\\/+$/, '');

// Разбор CSV в init-контексте (1 копия в памяти на весь генератор)
const users = new SharedArray('users_csv', function () {
  const lines = open('./data/users.csv')
    .split(/\\r?\\n/)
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
      \`\${BASE_URL}/api/v1/auth/login\`,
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
`,
      'data/users.csv': `login,password,region
user_0001,Passw0rd_1,msk
user_0002,Passw0rd_2,spb
user_0003,Passw0rd_3,ekb
user_0004,Passw0rd_4,nsk
user_0005,Passw0rd_5,kzn
`,
    },
  },
  {
    id: 'mqtt-websocket',
    title: 'WebSocket и MQTT (xk6-mqtt): двусторонние и IoT-протоколы',
    protocol: 'WS / MQTT',
    badgeVariant: 'purple',
    suggestedName: 'realtime-ws-mqtt',
    summary:
      'Проверка двустороннего обмена по WebSocket (k6/ws) и публикации телеметрии в MQTT-брокер (k6/x/mqtt) с переиспользованием соединения на VU и замером round-trip через op().',
    entrypoint: 'main.js',
    defaultExecFn: 'wsPingRoundtrip',
    env: {
      WS_URL: 'ws://localhost:8080/ws/echo',
      MQTT_BROKER: 'tcp://localhost:1883',
      MQTT_TOPIC: 'devices/telemetry',
      MQTT_USER: '',
      MQTT_PASSWORD: '',
    },
    files: {
      'main.js': `// ============================================================================
// Пример 7: Тестирование WebSocket (k6/ws) и MQTT (xk6-mqtt)
// ============================================================================
// Показывает два популярных сценария реального времени:
//   • wsPingRoundtrip()      — установка WebSocket-сессии, отправка сообщения и ожидание ответа;
//   • publishMqttTelemetry() — публикация сообщения в MQTT-брокер (QoS 1) через 'k6/x/mqtt'.
//
// ВАЖНАЯ ОСОБЕННОСТЬ xk6-mqtt:
//   Экземпляр new MqttClient(...) ОБЯЗАТЕЛЬНО создаётся в init-контексте (на верхнем уровне модуля),
//   так как при создании он регистрирует метрики в реестре k6. Само сетевое подключение
//   client.connect() выполняется лениво при первом вызове внутри VU и переиспользуется!
// ============================================================================

import ws from 'k6/ws';
import { Client as MqttClient } from 'k6/x/mqtt';
import { op, check } from './__admin/admin.js';

const WS_URL = __ENV.WS_URL || 'ws://localhost:8080/ws/echo';
const MQTT_BROKER = __ENV.MQTT_BROKER || 'tcp://localhost:1883';
const MQTT_TOPIC = __ENV.MQTT_TOPIC || 'devices/telemetry';

// Уникальный clientId для каждого экземпляра VU + cleansess=true, чтобы не копить сиротские сессии на брокере.
// При использовании mTLS в MQTT передайте 7, 8 и 9 аргументами пути к 'certs/ca.pem', 'certs/client.crt', 'certs/client.key'.
const mqttClientId = \`k6-mqtt-\${Math.random().toString(36).slice(2, 10)}\`;
const mqttClient = new MqttClient(
  [MQTT_BROKER],
  __ENV.MQTT_USER || '',
  __ENV.MQTT_PASSWORD || '',
  true, // cleansess
  mqttClientId,
  3000 // timeout ms
);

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
      'ws handshake 101': (r) => Boolean(r && r.status === 101),
      'ws reply received': () => gotReply,
    });
  });
}

// Операция 2: Публикация телеметрии устройства по протоколу MQTT (QoS 1)
export function publishMqttTelemetry() {
  op(() => {
    if (!mqttClient.isConnected()) {
      mqttClient.connect();
    }
    const msg = JSON.stringify({ deviceId: \`dev-\${__VU}\`, tempC: 36.6, ts: Date.now() });
    mqttClient.publish(MQTT_TOPIC, 1, msg, false, 3000);
  });
}

export function teardown() {
  mqttClient.close();
}

export default function () {
  wsPingRoundtrip();
}
`,
    },
  },
];
