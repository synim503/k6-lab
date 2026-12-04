// ============================================================================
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
// Пароль на стенде рекомендуется хранить в Секретах: KAFKA_PASSWORD=${secret:KAFKA_PASSWORD}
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
