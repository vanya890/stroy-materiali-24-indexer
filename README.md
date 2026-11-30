# InSales IndexNow

Автоматическое уведомление участвующих поисковых систем об изменении URL магазина [stroy-materiali-24.ru](https://stroy-materiali-24.ru/) через протокол IndexNow.

## Архитектура

- **Cloudflare Worker** `insales-indexnow` каждую минуту проверяет Sitemap InSales, обнаруживает изменения и сохраняет очередь в Workers KV.
- Когда очередь появляется, Cloudflare вызывает GitHub REST API `workflow_dispatch`. GitHub Actions запускается только при наличии работы, а не по постоянному расписанию.
- Для вызова GitHub API Worker использует Fine-grained Personal Access Token, хранящийся только в Cloudflare Worker Secret `GITHUB_DISPATCH_TOKEN`. Токен ограничивается репозиторием `vanya890/stroy-materiali-24-indexer` и разрешением `Actions: Read and write`.
- **Переходный режим:** расписание GitHub Actions раз в пять минут пока оставлено как резерв до установки секрета. После настройки секрета расписание удаляется, остаётся только `workflow_dispatch`.
- Исходящий запрос к `api.indexnow.org` выполняется из GitHub Actions, а не из Cloudflare Workers. Это позволяет проверять гипотезу о влиянии общего исходящего IP Cloudflare на ответы HTTP 429.
- Sitemap: `https://stroy-materiali-24.ru/sitemap.xml`.
- Sitemap загружается условно по `ETag` через `If-None-Match`. При ответе `304` разбор XML не выполняется. `Last-Modified` хранится только как диагностическое значение.
- Если ETag не передаётся Worker, полный Sitemap запрашивается не чаще одного раза в 5 минут.
- Workers KV хранит снимок URL -> `lastmod`, контрольную дату Sitemap, текущую задачу отправки, состояние повторов, lease и состояние последнего запуска GitHub workflow.
- GitHub Actions получает одну порцию очереди через защищённые Worker endpoints `/github/claim` и `/github/ack`.
- Обратная авторизация использует GitHub Actions OIDC: Worker проверяет подпись JWT по публичным ключам GitHub и фиксированные repository ID, owner ID, `ref`, `workflow_ref`, `sub` и `aud`. Отдельный токен для доступа GitHub Actions к Worker не нужен.
- IndexNow API: `POST https://api.indexnow.org/indexnow`.
- Один POST содержит не более 10 000 URL. Для больших задач Cloudflare запускает отдельный workflow для каждой следующей порции.
- URL проверяются по точному HTTPS-хосту и нормализуются через `URL`, включая percent-encoding кириллицы и специальных символов.
- Корневой key-файл проверяется перед каждой задачей отправки. Отдельный Cloudflare Secret и `keyLocation` не нужны.

## Первый запуск и обнаружение изменений

Первый запуск **не отправляет весь Sitemap в IndexNow**. Он сохраняет базовый снимок каталога и доступные HTTP-валидаторы Sitemap. Это сделано намеренно: IndexNow предназначен для уведомления о новых, изменённых и удалённых страницах, а не для регулярной повторной отправки старого каталога.

После создания базового снимка отправляются только:
- новые URL;
- URL с изменившимся `lastmod`;
- URL, исчезнувшие из корректного Sitemap.

Полный каталог продолжает обслуживаться XML Sitemap.

## Ответы IndexNow

- **HTTP 200 OK**: IndexNow подтвердил получение URL. Worker отмечает ключ как `verified`.
- **HTTP 202 Accepted**: URL приняты, но проверка ключа ещё выполняется. Worker фиксирует принятую отправку и отмечает ключ как `pending`, не повторяя те же URL без изменения.
- **HTTP 429 Too Many Requests**: отправка не подтверждена; задача остаётся в очереди.
- **HTTP 400, 403, 422 и другие ошибки**: задача сохраняется, а повтор откладывается согласно классу ошибки.

Ответ 200 или 202 означает принятие URL протоколом, а не гарантию обхода или попадания страницы в поисковый индекс.

## Запуск и повторы

1. Cloudflare Cron проверяет Sitemap и создаёт pending job.
2. Worker отправляет `workflow_dispatch` в GitHub API. Ответ HTTP 204 означает, что событие запуска принято GitHub.
3. Worker хранит состояние dispatch по идентификатору задачи и номеру пакета, чтобы не создавать новый workflow на каждом минутном Cron.
4. Если GitHub API недоступен, Worker повторяет запуск с экспоненциальной задержкой и учитывает `Retry-After`.
5. Если workflow не успел получить lease, повторный запуск допускается после шестиминутного защитного интервала. Активная lease блокирует повторный dispatch.
6. После принятия пакета GitHub Actions подтверждает результат Worker. Если остались следующие пакеты, следующий запуск инициируется Cloudflare на ближайшем Cron.
7. При HTTP 429 IndexNow Worker сохраняет очередь и cooldown. Новый workflow не запускается до окончания cooldown.

Для IndexNow применяются задержки:
- HTTP 429: 15 минут, затем 30 минут, 1 час, 2 часа и далее до 24 часов.
- Для HTTP 429 минимальная пауза не может быть меньше 10 минут.
- Временные сетевые ошибки и HTTP 408/425/5xx: 2 минуты, затем экспоненциально до 1 часа.
- Ошибки запроса или конфигурации: 6 часов с увеличением до 24 часов.
- Если ошибки конкретного типа не повторялись более 24 часов, его счётчик начинается заново.

Если IndexNow прислал более длинный `Retry-After`, Worker всегда ждёт дольше локального расчётного интервала. Создание базового снимка Sitemap не сбрасывает сохранённые счётчики ошибок или активный cooldown.

GitHub Actions использует concurrency-группу и четырёхминутную lease-блокировку; время выполнения workflow ограничено тремя минутами. Если runner исчезнет до подтверждения, просроченную lease можно перехватить.

Workers KV является eventually-consistent: новое значение может становиться видимым в других точках сети через 60 секунд или дольше. Поэтому при редком сбое между HTTP-ответом и сохранением состояния теоретически возможен повторный dispatch или повторная отправка уже принятого пакета. Это гарантия доставки как минимум один раз, а не строгая exactly-once. Для строгой глобальной сериализации нужен Durable Object.

## Состояние Workers KV

Namespace: `insales-indexnow-state`.

- `sitemap:etag`: основной HTTP-валидатор Sitemap.
- `sitemap:next-poll-at`: время следующей проверки, если ETag недоступен; интервал 5 минут.
- `sitemap:last-modified`: информационное значение HTTP-заголовка.
- `sitemap:url-snapshot`: JSON URL -> `lastmod`.
- `indexnow:pending-job`: очередь изменений, целевой снимок и номер следующего пакета.
- `indexnow:cooldown-until`: время следующей разрешённой попытки в Unix milliseconds.
- `indexnow:retry-state`: счётчики ошибок IndexNow и последняя причина повтора.
- `indexnow:key-status`: `not_tested`, `verified` или `pending`.
- `indexnow:last-submission`: время, количество URL и HTTP-статусы последней принятой отправки.
- `indexnow:github-lease`: краткая блокировка порции на время работы GitHub Actions.
- `github:dispatch-state`: идентификатор задачи и пакета, попытка запуска и время следующего разрешённого dispatch.
- `github:oidc:jwks`: кеш публичных ключей GitHub Actions OIDC.

## Настройка GitHub dispatch

Создать Fine-grained Personal Access Token в GitHub:
- Resource owner: владелец репозитория.
- Repository access: только `stroy-materiali-24-indexer`.
- Repository permissions: `Actions: Read and write`.
- Contents, Administration и остальные разрешения не требуются.
- Выбрать срок действия токена и обновлять его до истечения.

Добавить токен в Cloudflare Dashboard:
**Workers & Pages -> insales-indexnow -> Settings -> Variables and Secrets -> Add -> Secret**.

Имя секрета: `GITHUB_DISPATCH_TOKEN`. Значение: созданный GitHub Fine-grained PAT. Не добавлять токен в Git, `wrangler.jsonc`, исходники или сообщения.

После добавления секрета проверить первый реальный запуск, вызванный Worker. Затем удалить `schedule` из `.github/workflows/indexnow-sender.yml`, оставив `workflow_dispatch`.

## Проверка и развёртывание

Требуется Node.js 20 или новее. Зависимости не нужны.

```bash
npm test
```

GitHub Actions автоматически запускает все unit-тесты перед каждой отправкой. Workflow: `.github/workflows/indexnow-sender.yml`.

Конфигурация Cloudflare хранится в `wrangler.jsonc`. Публичный диагностический endpoint:
`https://insales-indexnow.vanya-kuzyk1.workers.dev/healthz`.

Worker пишет структурированные события при создании базового снимка, постановке очереди, принятии внешнего пакета, завершении отправки и планировании повтора. GitHub Actions пишет результат каждой попытки в журнал workflow.

## Ограничения

- IndexNow используют только участвующие поисковые системы; Google не является участником протокола.
- Обнаружение изменений зависит от Sitemap и её `lastmod`. В текущем InSales Sitemap отметки `lastmod` имеют точность до дня: несколько изменений одной страницы за один календарный день могут не различаться.
- Если Sitemap содержит URL вне ожидаемого хоста или некорректные записи, снимок не принимается. Это предотвращает ложные уведомления об удалении страниц из-за неполного Sitemap.
- Отсутствие URL в следующем корректном Sitemap трактуется как удаление.
- Полный каталог продолжает обслуживаться XML Sitemap; IndexNow — дополнительный канал уведомлений, а не замена Sitemap.
