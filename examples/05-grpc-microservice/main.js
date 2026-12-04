// ============================================================================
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
        customer_id: `cust-${__VU}`,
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
