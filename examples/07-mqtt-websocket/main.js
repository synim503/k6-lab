// ============================================================================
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
const mqttClientId = `k6-mqtt-${Math.random().toString(36).slice(2, 10)}`;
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
    const msg = JSON.stringify({ deviceId: `dev-${__VU}`, tempC: 36.6, ts: Date.now() });
    mqttClient.publish(MQTT_TOPIC, 1, msg, false, 3000);
  });
}

export function teardown() {
  mqttClient.close();
}

export default function () {
  wsPingRoundtrip();
}
