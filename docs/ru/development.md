# Разработка с Codex и Claude Code

Общие инструкции находятся в корневом `AGENTS.md`; отдельного файла инструкций для
Claude Code в репозитории нет, он читает этот файл напрямую. Оба агента используют
один UI-навык из `.agents/skills/swellwright-ui`; файл в `.claude/skills` — точка
входа, а не отдельный набор правил.

Каноническая подробная инструкция: [English development guide](../en/development.md).
Текущее состояние: [project-status.md](project-status.md).

## Подготовка

Нужны Node 26 и pnpm 10.34.9 (точная версия в `package.json`). После переноса каталога
переустанавливайте зависимости: Windows junction-ссылки могут сохранить старые абсолютные пути.

```text
pnpm install --frozen-lockfile --ignore-scripts
pnpm run doctor
pnpm run check
pnpm run openapi:check
python scripts/check-hygiene.py
pnpm run artifacts:check
```

Для локального API с данными и консоли следуйте [инструкции Compose](../../deploy/compose/README.md)
на отдельном одноразовом стенде с Linux-контейнерами. Для прямого доступа через loopback
без прокси задайте `SW_TRUSTED_PROXIES=false`. Используйте локальный setup token,
создайте владельца приложения и подключите TOTP; сохраняйте `SW_AUTH_KEY`.

Для разработки без БД скопируйте корневой `.env.example` в `.env`, оставьте
`SW_DATABASE_URL` и `SW_VALKEY_URL` пустыми также в среде запуска, выполните `pnpm run build`
и запустите `pnpm --filter @swellwright/api dev` и `pnpm --filter @swellwright/web dev`.
В этом режиме вход и функции с хранением данных не работают. Чтобы Vite обращался
к допущенному API в Compose, задайте для него `SW_DEV_API=http://127.0.0.1:3100`
(или адрес из `SW_LISTEN`). API вне контейнера должен получать только допущенный runtime URL.
Для [внешней БД](../../packages/db/README.md#migration-job-linux) нужны отдельные
учётные записи и защищённое прямое соединение с PostgreSQL 17. Координатор запускается
как PID 1 в отдельном Linux job, не обычной командой Windows или Linux. URL владельца
не заменяет допуск. Боевые секреты для разработки не нужны.

## Что подтверждают проверки

У веб-консоли (`apps/web`) есть модульные тесты логики без браузера: `test/*.test.ts`
собираются `test/tsconfig.json` в `test-dist/` и запускаются `node --test`. Отрисовку,
вёрстку и доступность они не проверяют.

`check` включает тесты, но без соответствующих сервисов тесты PostgreSQL и Valkey
пропускаются; часть shell/SSH-тестов требует Linux. Указывайте эти пропуски в отчёте.
Для проверки API с ограниченными правами PostgreSQL задайте обе переменные
`SW_TEST_RUNTIME_ACL_DATABASE_URL` и `SW_TEST_RUNTIME_DATABASE_URL` для одной
одноразовой БД PostgreSQL 17. Если задана только `SW_TEST_DATABASE_URL`, тесты
работают от владельца и не проверяют права роли приложения. Подробнее — в
[описании фикстур БД](../../packages/db/README.md#everyday-api-test-fixtures).
`docker-compose.dev.yml` даёт зависимости на loopback для тестов и работы со схемой,
но не готовый runtime-логин. URL владельца передавайте как `SW_DATABASE_URL` только
отдельным вызовам `db:migrate:deploy` и `db:schema:check` на одноразовой БД.
CI требует прогона API без пропусков; для отзыва `CONNECT` используется отдельный
`SW_TEST_CONNECT_RUNTIME_URL`. Тесты координатора используют предварительно
проверенный движок Prisma; bundled-сценарии — отдельные одноразовые кластеры.
Для миграций нужен также `db:schema:check`; для установщика — artifact suite и shellcheck
на Linux. Изменённый `install.sh` — новая версия: `pnpm run artifacts:build` записывает её
в `releases.json`, а `artifacts:check` падает, если у записанной версии другие байты, в том
числе по сравнению с `origin/main` (или `SW_ARTIFACT_BASE_REF`; CI берёт целевую ветку PR).
Проверяйте реальное поведение SSH и брандмауэра на одноразовом Linux-стенде. Без
терминала шаг `ssh` не закрывает вход root или вход по паролю. До срабатывания
отката проверьте новый вход указанным администратором и `sudo id -u` с результатом
`0` до и после применения настроек. После перезагрузки включённый таймер
отсчитывает срок заново; проверьте и этот сценарий на стенде. Отдельный workflow
**Released artifact integrity** использует проверяющий скрипт из базовой ревизии,
получает коммит запроса как объекты Git без checkout и
становится доступен после его слияния в целевую ветку.
Docker smoke и реальные sshd-проверки описаны в CI. Git Bash подходит для
DCO, но не заменяет Linux-стенд. PGlite не доказывает корректность параллельных транзакций PostgreSQL.

Не меняйте системные политики доступа ради прохождения теста. MCP боевой панели
не является зависимостью сборки. PR и merge выполняются в пределах текущего разрешения.
