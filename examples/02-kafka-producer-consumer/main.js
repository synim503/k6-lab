// ============================================================================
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
    const orderId = `ord-${__VU}-${__ITER}-${Date.now()}`;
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
          key: sr.serialize({ data: `cust-${__VU}`, schemaType: SCHEMA_TYPE_STRING }),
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
