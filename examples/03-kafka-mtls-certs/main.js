// ============================================================================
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
//        KAFKA_CA_PEM=${secret:KAFKA_CA_PEM}
//        KAFKA_CLIENT_CERT_PEM=${secret:KAFKA_CLIENT_CERT_PEM}
//        KAFKA_CLIENT_KEY_PEM=${secret:KAFKA_CLIENT_KEY_PEM}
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
              clientCertPem: (key.clientCertsPem || []).map((f) => open(f)).join('\n'),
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
            clientCertPem: (combined.clientCertsPem || []).map((f) => open(f)).join('\n'),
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
    const paymentId = `pay-${__VU}-${__ITER}-${Date.now()}`;
    const payload = JSON.stringify({
      paymentId,
      accountFrom: `4081781000000${String(__VU).padStart(7, '0')}`,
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
