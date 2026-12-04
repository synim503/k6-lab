# Готовые примеры нагрузочных скриптов k6-lab

Все генераторы нагрузки и сервер админки по умолчанию используют **полную сборку `xk6` (`full`)** со встроенными модулями:
- `k6/x/kafka` — Apache Kafka Producer / Consumer / SchemaRegistry / mTLS (PEM, Секреты, JKS) / SASL;
- `k6/x/sql` (`k6/x/sql/driver/postgres`, `k6/x/sql/driver/mysql`) — прямое тестирование СУБД;
- `k6/x/mqtt` — IoT и брокеры MQTT;
- `k6/x/sse` — Server-Sent Events;
- `k6/x/faker` — генерация синтетических тестовых данных.

Все эти шаблоны также доступны прямо в веб-интерфейсе:
1. **Скрипты → Новый скрипт → Готовые примеры** (создание скрипта в 1 клик).
2. **Отладка скрипта (Песочница) → Примеры сценариев** (интерактивный запуск и правка в браузере).

## Список примеров

### 1. `01-http-rest-api/` — HTTP REST API: несколько операций, авторизация и группировка URL
Эталонный HTTP-сценарий из 3 операций (каталог, карточка товара, создание заказа) с обёрткой op() для открытой и закрытой моделей нагрузки и защитой Prometheus от взрыва кардинальности через tags.name.
- **Точка входа:** `main.js` (операция по умолчанию: `createOrder`)
- **Файлы:** `main.js`
- **Переменные окружения по умолчанию:** `BASE_URL=http://localhost:8080`, `API_TOKEN=demo-token`

### 2. `02-kafka-producer-consumer/` — Apache Kafka (xk6-kafka): Producer, Consumer, SASL и SLA
Отправка и вычитка сообщений в Apache Kafka (PLAINTEXT / SASL PLAIN / SCRAM-SHA-256 / SCRAM-SHA-512) через встроенное расширение k6/x/kafka с замером SLA и ошибок в op().
- **Точка входа:** `main.js` (операция по умолчанию: `produceOrderEvent`)
- **Файлы:** `main.js`
- **Переменные окружения по умолчанию:** `KAFKA_BROKERS=localhost:9092`, `KAFKA_TOPIC=orders.events.v1`, `KAFKA_GROUP_ID=k6-lab-consumer-group`, `KAFKA_SASL_ALG=none`, `KAFKA_USER=loadtest`, `KAFKA_PASSWORD=`

### 3. `03-kafka-mtls-certs/` — Apache Kafka по сертификату (mTLS): Секреты PEM, файлы .pem и JKS
Подключение к защищённому кластеру Kafka по двустороннему TLS (mTLS): передача сертификатов и приватного ключа через «Секреты» (AES-GCM), файлы certs/*.pem в архиве скрипта или Java KeyStore (.jks) без гонок между VU.
- **Точка входа:** `main.js` (операция по умолчанию: `produceSecureEvent`)
- **Файлы:** `main.js`, `certs/ca.pem`, `certs/client.crt`, `certs/client.key`
- **Переменные окружения по умолчанию:** `KAFKA_BROKERS=kafka-ssl-01:9093,kafka-ssl-02:9093`, `KAFKA_TOPIC=payments.secure.v1`, `KAFKA_GROUP_ID=k6-lab-mtls-consumer`, `KAFKA_CERT_MODE=pem`, `KAFKA_INSECURE_TLS=false`

### 4. `04-sql-postgres/` — PostgreSQL / MySQL (xk6-sql): пул соединений, SELECT и INSERT
Прямое нагрузочное тестирование СУБД PostgreSQL (или MySQL) через встроенный драйвер k6/x/sql с контролем пула соединений на VU, параметризованными запросами и замером SLA в op().
- **Точка входа:** `main.js` (операция по умолчанию: `selectAccountBalance`)
- **Файлы:** `main.js`
- **Переменные окружения по умолчанию:** `DB_DSN=postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable`

### 5. `05-grpc-microservice/` — gRPC микросервис: .proto-контракт, пул канала и проверка StatusOK
Двухфайловый сценарий (main.js + billing.proto) для тестирования gRPC-сервисов с ленивой установкой HTTP/2-соединения один раз на VU и проверкой кодов ответа.
- **Точка входа:** `main.js` (операция по умолчанию: `checkLimit`)
- **Файлы:** `main.js`, `billing.proto`
- **Переменные окружения по умолчанию:** `GRPC_TARGET=localhost:9090`, `GRPC_PLAINTEXT=true`

### 6. `06-csv-shared-split/` — Параметризация из CSV: SharedArray + нарезка SPLIT по генераторам
Многофайловый пример (main.js + data/users.csv): экономичное чтение больших CSV в SharedArray (одна копия в памяти на все VU) и уникальная нарезка строк SPLIT между генераторами.
- **Точка входа:** `main.js` (операция по умолчанию: `loginWithCsvUser`)
- **Файлы:** `main.js`, `data/users.csv`
- **Переменные окружения по умолчанию:** `BASE_URL=http://localhost:8080`

### 7. `07-mqtt-websocket/` — WebSocket и MQTT (xk6-mqtt): двусторонние и IoT-протоколы
Проверка двустороннего обмена по WebSocket (k6/ws) и публикации телеметрии в MQTT-брокер (k6/x/mqtt) с переиспользованием соединения на VU и замером round-trip через op().
- **Точка входа:** `main.js` (операция по умолчанию: `wsPingRoundtrip`)
- **Файлы:** `main.js`
- **Переменные окружения по умолчанию:** `WS_URL=ws://localhost:8080/ws/echo`, `MQTT_BROKER=tcp://localhost:1883`, `MQTT_TOPIC=devices/telemetry`, `MQTT_USER=`, `MQTT_PASSWORD=`
