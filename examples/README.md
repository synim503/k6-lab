# Примеры сценариев k6-lab (с полной сборкой xk6 по умолчанию)

Все генераторы `k6-lab` по умолчанию раскатываются с полной сборкой `xk6` (`full`), в которую уже встроены:
- `k6/http`, `k6/net/grpc`, `k6/ws`, `k6/data` (стандартное ядро k6);
- `k6/x/kafka` (`xk6-kafka` — Producer, Consumer, Schema Registry, SASL/SCRAM, TLS);
- `k6/x/sql` + драйверы `postgres` и `mysql` (`xk6-sql`);
- `k6/x/mqtt` (`xk6-mqtt`), `k6/x/sse` (`xk6-sse`), `k6/x/faker` (`xk6-faker`).

Эти же шаблоны доступны прямо в веб-интерфейсе:
- **Скрипты → Новый скрипт → Готовые примеры** (создание скрипта в 1 клик);
- **Отладка скрипта (Песочница) → Примеры сценариев**.

## Каталог примеров
- `01-http-rest-api/` — **HTTP REST API: несколько операций, авторизация и группировка URL** (HTTP / REST)
- `02-kafka-producer-consumer/` — **Apache Kafka (xk6-kafka): Producer, Consumer, SASL/TLS и SLA** (Kafka (xk6))
- `03-sql-postgres/` — **PostgreSQL / MySQL (xk6-sql): пул соединений, SELECT и INSERT** (SQL (xk6))
- `04-grpc-microservice/` — **gRPC микросервис: .proto-контракт, пул канала и проверка StatusOK** (gRPC)
- `05-csv-shared-split/` — **Параметризация из CSV: SharedArray + нарезка SPLIT по генераторам** (CSV / Тест-данные)
- `06-mqtt-websocket/` — **WebSocket и MQTT (xk6-mqtt): двусторонние и IoT-протоколы** (WS / MQTT)
