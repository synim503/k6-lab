// ============================================================================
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
      `k6-vu-${__VU}-${__ITER}`,
      2000 // timeout ms
    );
    client.connect();
    try {
      const msg = JSON.stringify({ deviceId: `dev-${__VU}`, tempC: 36.6, ts: Date.now() });
      client.publish(MQTT_TOPIC, 1, msg, false, 2000);
    } finally {
      client.close(1000);
    }
  });
}

export default function () {
  wsPingRoundtrip();
}
