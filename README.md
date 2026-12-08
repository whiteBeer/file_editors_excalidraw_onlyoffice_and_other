# file_editors_excalidraw_onlyoffice_and_other

Сервисы совместного редактирования файлов и схем под одним `docker-compose.yml`:

- **Excalidraw** (`excalidraw/`) — редактор схем с совместным редактированием в реальном времени по WebSocket и встраиванием через `api.js`.
- **OnlyOffice Document Server** (`onlyoffice/`) — сервер редактирования офисных документов (`onlyoffice/documentserver:9.2.1`) с конфигурацией подписи исходящих callback'ов и системным плагином подсветки правок по отделам.

Оба контейнера работают во внешней Docker-сети `project-net`.

## Структура

```text
.
├── docker-compose.yml
├── .env.example
├── excalidraw/
│   ├── Dockerfile             # multi-stage сборка Vite + Node 24
│   ├── server.mjs             # HTTP-сервер статики/API и WebSocket-релей комнат
│   ├── merge.mjs              # слияние элементов сцены и расчёт дельты
│   ├── public/api.js          # клиентский загрузчик window.BoardAPI.Editor (iframe)
│   ├── editor/                # фронтенд редактора на React 19 + @excalidraw/excalidraw
│   └── *.test.mjs             # автотесты (node:test)
└── onlyoffice/
    ├── local-production-linux.json          # оверлей конфигурации Document Server
    └── plugins/dept-highlighter/            # системный плагин подсветки правок по отделам
```

## Быстрый старт

1. Убедитесь, что внешняя сеть `project-net` создана:

   ```bash
   docker network create project-net
   ```

2. Создайте `.env` на основе `.env.example` и заполните значения:

   ```bash
   cp .env.example .env
   ```

3. Запустите сервисы:

   ```bash
   docker compose up -d --build
   ```

## Переменные окружения

Задаются в корневом `.env` (см. `.env.example`):

| Переменная | По умолчанию | Описание |
| --- | --- | --- |
| `EXCALIDRAW_PORT` | `3010` | Порт `excalidraw-editor` на хосте (внутри контейнера `3010`; при локальном запуске используется `server.mjs`) |
| `EXCALIDRAW_API_URL` | `http://nginx_web` | Базовый URL бэкенда для загрузки/сохранения сцен и проверки прав |
| `ONLYOFFICE_PORT` | `8082` | Порт контейнера `onlyoffice` на хосте (внутри контейнера `:80`) |
| `ONLYOFFICE_JWT_ENABLED` | `false` | Включает проверку JWT для `browser` и входящих `request.inbox` в OnlyOffice |
| `ONLYOFFICE_JWT_SECRET` | _(пусто)_ | Общий HS256-секрет для подписи обмена между OnlyOffice и бэкендом |

Дополнительные необязательные переменные для `excalidraw/server.mjs`:
- `EXCALIDRAW_ACCESS_MS` (по умолчанию `5000`) — интервал фоновой перепроверки прав подключённых участников (мс).

## Excalidraw (`excalidraw/`)

### Архитектура и маршруты

`server.mjs` отдаёт встроенный скрипт `api.js`, собранную статику редактора из `dist/` и держит WebSocket-комнаты по `{groupId}:{fileId}`.

Поддерживаются прямые пути и пути с префиксом `/excalidraw` (для проксирования через nginx):

- `GET /` или `GET /excalidraw` — healthcheck (`200 ok`);
- `GET /api.js` или `GET /excalidraw/api.js` — загрузчик `window.BoardAPI.Editor(elementId, config)`;
- `GET /editor/` или `GET /excalidraw/editor/` — страница редактора (без завершающего слэша выполняется `302` редирект);
- `POST /file-groups/{groupId}/files/{fileId}/revoke` или `POST /excalidraw/file-groups/{groupId}/files/{fileId}/revoke` — мгновенное отключение отозванных участников (`{ "userIds": [...] }`) или закрытие всей комнаты при удалении файла (`{ "closeRoom": true }`), требуется токен владельца каталога;
- `WS /` или `WS /excalidraw/` — синхронизация элементов (`elements`), файлов (`files`), настроек холста (`appState`), курсоров (`pointer`) и состава участников (`presence`); участники без права записи работают в режиме просмотра (`viewModeEnabled`).

Загрузка и сохранение сцен выполняются через `EXCALIDRAW_API_URL`:
- `GET /spa/api/file-groups/{groupId}/files/{fileId}/excalidraw` (и `?access=1` для проверки прав без загрузки файла из MinIO);
- `PUT /spa/api/file-groups/{groupId}/files/{fileId}/excalidraw`.

### Локальная разработка и тесты

Требуется Node.js 24+:

```bash
cd excalidraw
npm ci
npm test
npm run build
npm start
```

> В `excalidraw/Dockerfile` финальный образ копирует из стадии `build` только `node_modules/ws` (единственную production-зависимость). При добавлении новых runtime-зависимостей обновите `Dockerfile`.

## OnlyOffice Document Server (`onlyoffice/`)

- Образ: `onlyoffice/documentserver:9.2.1`, данные хранятся в `../onlyoffice_data`.
- Файл `onlyoffice/local-production-linux.json` монтируется в `/etc/onlyoffice/documentserver/local-production-linux.json:ro` поверх штатного `local.json` и принудительно включает `services.CoAuthoring.token.enable.request.outbox = true`. Благодаря этому Document Server подписывает исходящие callback-запросы секретом `JWT_SECRET` (в заголовке `Authorization: Bearer ...`), даже пока `ONLYOFFICE_JWT_ENABLED=false`.
- После изменения конфигурации или образа перезапустите контейнер, когда нет активных сессий редактирования:

  ```bash
  docker compose up -d --no-deps onlyoffice
  ```

### Плагин `dept-highlighter`

Системный невизуальный плагин для Word (`onlyoffice/plugins/dept-highlighter`, GUID `asc.{3F6C2B8E-7D14-4C5A-9E21-6B0D8F4A2C71}`), монтируется в `sdkjs-plugins/dept-highlighter:ro`. Подсвечивает правки пользователя в режиме рецензирования цветом его отдела и снимает заливку при принятии правок.

## Проксирование через Nginx

Портал проксирует оба сервиса по сети `project-net`:
- `/excalidraw/` → `http://file_editors_excalidraw_onlyoffice_and_other:3010` (с поддержкой WebSocket `Upgrade` / `Connection: upgrade` и отключённой буферизацией);
- `/onlyoffice/` → `http://onlyoffice` (с перезаписью префикса `/onlyoffice/`, WebSocket-заголовками и `X-Forwarded-Host` / `X-Forwarded-Proto`).
