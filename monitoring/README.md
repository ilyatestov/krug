# Наблюдаемость и мониторинг «Круг»

В каталоге собраны готовые конфигурации для сбора метрик `/metrics/prometheus`, алертов Prometheus и обзорного дашборда Grafana.

## Переменные окружения

- `KRUG_PUBLIC_PROMETHEUS=1` — открывает `/metrics/prometheus` для скрейпера во внутренней сети (по умолчанию требуется роль `admin`).
- `KRUG_OTEL_ENABLED=1` — включает трассировку OpenTelemetry (`0` — отключить).
- `OTEL_SERVICE_NAME=krug-chat` — имя сервиса в OTLP-трейсах.
- `OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318` — базовый URL OTLP/HTTP коллектора (путь `/v1/traces` подставляется автоматически, если не указан).
- `OTEL_EXPORTER_OTLP_HEADERS=` — необязательные заголовки формата `key=value,key2=value2`.

Трейсы передаются с W3C-заголовком `traceparent` на HTTP-уровне, охватывают входящие запросы (`HTTP ...`), операции PostgreSQL (`db.query:<OP>` без текста SQL и параметров), входящие WebSocket-события (`ws.inbound:<event>`) и широковещательную рассылку (`ws.broadcast:<event>`).

## Подключение

1. **Prometheus:** используйте `monitoring/prometheus/prometheus.yml` и подключите правила алертов `monitoring/prometheus/alerts.yml`.
2. **Grafana:** импортируйте `monitoring/grafana/dashboards/krug-overview.json` и выберите ваш источник данных Prometheus.

## Покрытие алертов

- Ошибки HTTP 5xx (`> 2%` за 5 мин) и задержка `p95 > 500 мс`.
- Повышенное потребление памяти RSS (`> 1 ГБ`).
- Глубина очередей и ошибки доставки SMTP, вебхуков и отложенных сообщений.
- Сбои публикации Redis Pub/Sub (репликация между репликами), всплески `replay_gap` и закрытия медленных WS/SSE клиентов.
- Ошибки экспорта OpenTelemetry (OTLP).
