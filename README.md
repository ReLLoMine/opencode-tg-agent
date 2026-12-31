# opencode-tg-agent

Telegram-мост для OpenCode V2: **одна сессия-пилот** на все одобренные Telegram-чаты.
Пилот решает сам, куда отвечать и отвечать ли вообще; входящее сообщение в любом
одобренном чате — единственный триггер.

## Контракт

- **Access**: `approved` чаты хранятся в `ctx.storage` (`tg.access`). Одобрение чата =
  доверие чату целиком (отдельного allowlist пользователей нет). Новый чат/добавление
  бота в группу → `pending`-заявка с кодом → карточка `[Одобрить] [Отклонить]` **только
  владельцу в его приватный чат** (не в группы и не в другие приватные); владелец —
  `options.ownerChatId` (если задан), иначе приватный чат, из которого нажимали одобрение
  (запоминается в `ctx.storage`, ключ `tg.owner`), иначе единственный приватный / самый
  свежий. Если приватного чата владельца нет — в запрашивающем чате остаётся код и
  подсказка `/tg-approve <код>` в OpenCode.
- **Trigger**: текст (или caption) из одобренного чата. Сообщения старше старта плагина
  (бэклог Telegram за простой) только архивируются, но не будят агента.
- **Одна сессия**: `agentSessionID` — синглтон в `ctx.storage` (`tg.session`),
  проверяется через `session.get` при старте; удалённая сессия пересоздаётся.
  `/new` пересоздаёт её для всех чатов.
- **Origin**: в prompt добавляется блок
  `[telegram chat="work" chat_id=-100… title="…" sender="Vasya (@vasya)" msg_id=42 addressed="yes|no" reason="…" bot="@…"]`.
  В личке `addressed="yes"`; в группе — `yes` только для `@упоминания` бота, reply на его
  сообщение или команды (`mention` / `reply_to_bot` / `command`), иначе `no` + note с
  просьбой вызвать `telegram_pass()`, если это разговор не про него. Опция
  `groupPolicy: "all"` (по умолчанию — все сообщения будят агента, он сам решает) или
  `"addressed"` (неадресованные в группе только архивируются, без вызова модели).
  Сообщения от **других ботов** в одобренных чатах не отбрасываются: архивируются и
  доходят до агента как обычные (в блоке добавляется `sender_is_bot="true"`); автоответов
  и циклов нет — ответ только через `telegram_send`. От ботов из неодобренных чатов
  сообщения игнорируются (заявку на доступ бот не создаёт).
- **Outbound — только инструментами** (namespace `telegram`), как `bash`; обычный
  финальный текст хода в Telegram **не** проецируется:
  - `telegram_send({to, text, replyTo?})` — текст с Markdown (→ Telegram HTML), можно
    несколько сообщений за ход («сейчас подумаю…» → результат); `to`: `origin`, alias,
    числовой chat_id или `*`;
  - `telegram_send_file({to, path, caption?})` — фото (png/jpg/webp ≤10 МБ) или документ
    (≤50 МБ) из локального файла;
  - `telegram_pass()` — осознанно промолчать (`✍` по умолчанию: `passReactionEmoji` или
    `reactions.pass`, с автоснятием по `passReactionTtlMs`);
  - `telegram_typing({to?, chat?, thread?, action?, durationMs?})` — вручную показать Telegram
    chat action (по умолчанию `typing…`) в чате; агент вызывает его, когда начинает готовить ответ.
    Telegram гасит action через ~5 с; `durationMs` (1000–300000 мс, меньшее значение поднимается до 1000)
    продлевает его переотправкой, пока в этот чат/топик не уйдёт сообщение или не выйдет время
    (по умолчанию 0 — один раз). `action` — из списка Bot API (`typing`, `upload_photo`,
    `upload_video`, …), неизвестное значение отклоняется;
  - `telegram_chats()`, `telegram_history({chat?, before?, limit?, from?, since?, until?, sort?, thread?})`,
    `telegram_search({query, chat?, limit?, from?, since?, until?, sort?, thread?})` — чаты и архив
    переписки (JSONL, `<project>/.tg-agent/archive.jsonl`). Фильтры: `from` (автор — имя,
    `@username` или user id, регистронезависимая подстрока), `since`/`until` (ISO дата/время,
    `YYYY-MM-DD`, Unix секунды/мс; `until` с датой включает весь день), `thread`, `limit`,
    `sort: "asc" | "desc"` (по умолчанию последние N в хронологическом порядке). Длинные
    выдачи обрезаются до ~4000 символов с пометкой `…ещё N`;
  - `telegram_pin({messageId, chat?/to?, silent?, thread?})`, `telegram_unpin({messageId?, chat?/to?, thread?})` —
    `pinChatMessage`/`unpinChatMessage` (silent → `disable_notification: true`; в архив пишутся
    события `direction: "pin"`/`"unpin"`; без `messageId` unpin снимает последний закреплённый);
  - `telegram_forward({messageId, from?, to?/chat?, thread?})` — `forwardMessage` между
    одобренными чатами (`from` — источник, по умолчанию origin; `to`/`chat` — назначение,
    по умолчанию origin; `thread` → `message_thread_id` целевого топика); в архив
    назначения пишется `out`-запись `[forward <source> #<id>] <текст>` с `forwardFrom`;
  - `telegram_since({chat?, afterMessageId?})` — новые сообщения чата после курсора
    последнего просмотра (курсор хранится в KV `tg.since` по chat_id и двигается
    автоматически; `afterMessageId` перекрывает стартовую точку, но не откатывает курсор);
  - `telegram_context({messageId, chat?, before?, after?})` — окно соседних сообщений
    архива вокруг `messageId` (по умолчанию 3 до / 3 после, до 20) + цитата целевого
    сообщения (`> …`); вывод обрезается до ~4000 символов с пометкой `…ещё N`;
  - `telegram_ask({text, options[], multiple?, to?/chat?, thread?, timeoutSec?})` —
    вопрос с inline-кнопками (callback_data с одноразовым токеном `q:<token>:<index>`),
    ждёт ответ пользователя и возвращает выбранный вариант(ы) агенту; `multiple: true`
    позволяет отметить несколько кнопок и нажать «✅ Готово» (есть «✖ Отмена»), иначе
    решает первый клик; `timeoutSec` по умолчанию 60 (до 3600). После ответа/таймаута/
    отмены кнопки снимаются (`editMessageText` с пустой клавиатурой), вопрос (`out` с
    `event: "ask"`) и ответ (`direction: "ask"`) пишутся в архив; повторные клики по
    старому токену получают «Устарело.»;
  - `telegram_status()` — диагностика: текущая сессия, одобренные чаты, lease/poller
    (owner, возраст, TTL, heartbeat), offset, активные ходы и очередь, размер архива и
    медиа-каталога, бот (`getMe`) и ключевые опции;
  - `telegram_commands({action?})` — меню команд бота без перезапуска: `action: "get"`
    (по умолчанию) вызывает `getMyCommands` и показывает текущий список; `action: "set"`
    вызывает `setMyCommands` с меню из кода (`BOT_COMMANDS`: `start`, `help`, `new`,
    `sessions`, `resume`, `chats`, `pending`, русские описания);
  - `telegram_api({method, params?})` — generic read-only вызов Bot API по allowlist:
    `getMe`, `getChat`, `getChatMember`, `getChatMemberCount`, `getChatAdministrators`,
    `getMyCommands`, `getStickerSet`, `getFile`; write-методы и неизвестные методы —
    ошибка; возвращает JSON-результат (обрезка ~4000 символов с пометкой);
  - входящие фото/документы скачиваются в `.../tg-agent/media/` и прикладываются к
    `session.prompt` как `files`; статус-реакции (настраиваются через `reactions`, по
    умолчанию: `🤔` в работе, `🥱` в очереди, `🤡` ошибка; `pass` — `✍` через
    `passReactionEmoji`/`reactions.pass`): при взятии в работу ставится `working`,
    снимается по завершении; `pass` ставит `passReactionEmoji`, ошибка — `error`.
- **Занятость**: сообщение из того же чата — `steer` (`working` на сообщении), из другого —
  в очередь: вместо текстового уведомления на сообщении ставится `queued`, когда очередь
  доходит — `queued` меняется на `working` и дальше как обычно (снятие / `pass` / `error`).
  Дефолты: `working 🤔`, `queued 🥱`, `error 🤡`; `pass ✍`. Все эмодзи валидируются по
  allowlist Bot API реакций при загрузке конфига (опции `reactions` и `passReactionEmoji`).
- **Дебаунс входящих**: несколько сообщений подряд в одном чате (не media group) копятся
  окном `messageDebounceMs` (по умолчанию 1500 мс; 0 — выключить) и отдаются агенту одним
  промптом с объединёнными текстами (как captions media group); `addressed` считается по
  любому сообщению пачки (и по последнему) — в `groupPolicy: "addressed"` достаточно
  упоминания в любом из них; команды `/start`, `/help`, `/chats`, `/pending`, `/new`,
  `/sessions`, `/resume` обрабатываются сразу (накопленная пачка перед командой
  сбрасывается первым промптом), ответы форм — тоже без задержки; медиа-группы идут своим
  путём `mediaGroupDelayMs`. Таймеры дебаунса очищаются при `stop()`/reload.
- **Системные события** (не через модель): `permission.asked` → компактные карточки с
  кнопками **только в приватные одобренные чаты** (контекст сессии: название и каталог из
  `session_v2` + действие + первые ~3 строки/≤300 символов сути; только владельцу в приват,
  первый ответ побеждает; после ответа/закрытия с любой стороны/устаревания/таймаута карточка
  **удаляется** из чата); повторный `permission.asked` с тем же `requestID` не создаёт вторую
  карточку, пока первая жива; `permission.replied` и `permission.rejected` удаляют все
  карточки/маршруты этого запроса. Нажатие кнопки сначала вызывает `ctx.permission.reply`; если
  OpenCode отвечает `Permission request not found` (запрос из другого location — делегированная
  сессия), плагин делает fallback через локальный HTTP API OpenCode
  (`~/.local/state/opencode/service.json`, Basic auth `opencode:<password>`,
  `POST {url}/api/session/{sid}/permission/{rid}/reply` с `{"decision":...}`): 204/200 — успех,
  404 — «устарело» (очистка), прочие ошибки — `Ошибка: …`, карточка остаётся. Если файла
  `service.json` нет/он невалиден — прежнее поведение (`Устарело.`). При взятии lease и затем
  раз в 5 минут выполняется reconcile: `GET {url}/api/session/{sid}/permission` для пилотной и
  активных делегированных сессий (`agent-sessions.json`, с учётом TTL), недостающие pending-
  запросы пересоздают карточки (дедуп по `requestID`) — так переживается hot-reload;
  `form.created` (вопросы) → карточка тоже только владельцу в приват + ответ текстом (одно поле — весь
  текст, несколько — строки `ключ: значение`); ответ принимается только из чата владельца, где
  отправлена форма, остальные сообщения идут обычным путём; после ответа/отмены карточка удаляется;
  по умолчанию (`permissionSessionScope: "agent"`) permission/form-события пересылаются только для
  сессий, запущенных агентом: пилотной (`this.sessionID`, KV `tg.session`), её потомков по цепочке
  `session_v2.parent_id` (субагенты/внуки) и сессий, помеченных как делегированные агентом в реестре
  `opencode-sessions-plugin` (`<каталог проекта>/.tg-agent/agent-sessions.json`, опция
  `delegatedSessionsFile`; плагин sessions пишет туда `sessionID` после успешного `sessions_prompt`).
  Реестр читается с кэшем по mtime/size; записи старше `delegatedSessionsTtlMs` (по умолчанию 7 дней,
  `0` — без TTL) не принимаются; если файла нет — дополнительных сессий просто нет. События от чужих
  сессий владельца (TUI/другие проекты) игнорируются — карточка не отправляется, записи в
  `permissionCards`/`permByRequest`/`forms` не создаются. При ошибке чтения БД — fail-closed (только
  точное совпадение с пилотной + warning в лог); ошибка чтения реестра делегированных сессий тоже
  fail-closed — реестр игнорируется (+ warning), пилот/потомки продолжают работать;
  `permissionSessionScope: "all"` возвращает прежнее поведение — карточки для любых сессий;
  `session.execution.failed` → **только владельцу в приватный чат** (в origin-группы не
  отправляется). Формат (`formatExecutionError`): если схема ошибки известна (провайдерская
  `type`/`message` или `errors[]`) — структурный конверт `⚠️ Ошибка выполнения`, `type: …`,
  `message: …` (до ~300 символов, без `response.body`); если схема неизвестна —
  код-блок ```` ```json … ``` ```` с сырым JSON (до ~1500 символов).
- **События и вложения**: `new_chat_members`/`left_chat_member` (`member_joined`/`member_left`),
  **опросы/викторины** (`poll` → `event="poll"`, голоса `poll_answer` пассивно в архив),
  **геолокация/venue/контакты** (`location`/`venue`/`contact`), **стикеры и анимации/GIF**
  скачиваются в медиа-папку как файлы (в архиве входящая запись сразу содержит `mediaPath`;
  в промпте для стикера: путь + `file_id`, `set_name`,
  `emoji`, `is_animated`/`is_video` — можно запомнить и отправить позже через
  `telegram_sticker({sticker: file_id})` или `{setName, emoji}`); **edited_message/edited_channel_post** архивируются
  как `direction: "edit"` и будят агента (`event="edited"`, текст `[сообщение отредактировано] …`);
  **пересылки** помечаются `forwarded_from="…"` в промпте и архиве; **каналы**
  (`channel_post`) поддерживаются для одобренных чатов-kind `channel`. `addressed` — по
  обычным правилам (в группе без mention/reply при `groupPolicy: "addressed"` событие
  только в архив).
- **Миграция группы в супергруппу**: service-сообщение с `migrate_to_chat_id` (или
  `migrate_from_chat_id` в новой супергруппе) переносит одобренную запись `access` на новый
  `chat_id`, сохраняя `alias`/`title` (kind → `supergroup`), удаляет старую запись, чистит
  старый `pending` и его карточки (при необходимости создаёт новую заявку уже для
  супергруппы) и пишет лог `chat migrated: old -> new`. Если отправка (`sendMessage`,
  `sendSticker`, медиа, edit/delete/reaction) падает с `group chat was upgraded to a
  supergroup chat` и `parameters.migrate_to_chat_id`, запись мигрирует автоматически и
  вызов повторяется уже на новом `chat_id`.
- **Форум-топики**: `threadId` пробрасывается в промпт (`thread_id=…`), в архив и в исходящие
  (`message_thread_id` у `telegram_send`/`send_file`; по умолчанию — топик origin);
  `telegram_history`/`telegram_search` умеют фильтровать `thread`.
- **Исходящие инструменты**: `telegram_send` (Markdown, `replyTo`, `quote` — reply-цитата,
  `thread`), `telegram_send_file` (файл/фото/документ/gif, `voice: true` — голосовое,
  `files: [...]` — альбом 2–10 через `sendMediaGroup`; `replyTo` работает для одиночного
  файла, у альбома replyTo не пробрасывается; локальный `.webp/.tgs/.webm` или
  `sticker: true` — через `sendSticker`), **`telegram_stickers({name?, emoji?, limit?,
  refresh?})`** — список стикеров пака через `getStickerSet` (кэш 1 ч; `index. emoji —
  file_id (type/animated/video)`, без `name` — сводка закэшированных паков «пак → эмодзи»),
  **`telegram_sticker({sticker? | setName+emoji/index?, to?/chat?, thread?, replyTo?})`** —
  отправка стикера через `sendSticker` (по `file_id` или выбор из пака по эмодзи/индексу),
  **`telegram_sticker_preview({name, emoji?, from?, limit?, refresh?, separate?, columns?})`** —
  скачивает превью стикеров пака (`getFile` → download) в
  `<mediaDir>/stickers/<pack>/NN_<unique>.<ext>` (кэш по `file_id`; `.webp` — картинка,
  `.webm` — видео + ffmpeg-кадр `.frame.jpg`, `.tgs` — animated-вектор без bitmap-превью),
  склеивает растровые стикеры (webp + кадры видео) в **атлас-контактный лист**
  `<pack>/atlas_<from>-<to>.png` (Pillow; 8 колонок по умолчанию, подписи `#index`;
  `columns` 1–16) и возвращает **путь к атласу первой строкой**; отдельные пути к файлам
  выводятся только при `separate: true` (или как fallback, если атлас не собрался / нет
  Pillow). Нужен Python с Pillow (`TG_AGENT_PYTHON` — интерпретатор), иначе fallback на
  отдельные файлы,
  `telegram_edit`, `telegram_delete` (удаляет любое доступное боту сообщение: своё или
  любое при правах администратора с правом удаления; при отказе — понятная ошибка про
  права; архив остаётся как есть, при успехе добавляется событие `delete`),
  `telegram_reaction({emoji, messageId, chat?/to?, thread?})` (поставить/снять реакцию на
  сообщение; можно молча поставить 🤣/🎉/👍 и вызвать `telegram_pass()`; допускаются
  только эмодзи из официального Bot API allowlist реакций (🤔 🥱 🤡 ✍ 👀 и ещё 68 — полный
  список в `ALLOWED_REACTION_EMOJIS`), иначе — понятная ошибка до вызова API; реакция агента
  защищена от автоочистки статусов `finishTurn`/`stop` только если Telegram её принял, при
  отказе `setMessageReaction` ошибка логируется, ключ не добавляется и статус-реакции
  (`🤔` и т.п.) снимаются как обычно; пишется в архив как
  `reaction` с `userName: "agent"` только при успехе), `telegram_pass`; `telegram_edit`/`telegram_delete` пишут в архив события
  `direction: "edit"` (chatId, messageId, новый текст, ts) и `direction: "delete"`
  (chatId, messageId, ts) — видны в `telegram_history`/`telegram_search`
  (`agent edited: …`, `agent deleted`); авто-typing-индикатор (`sendChatAction typing` на каждом ходе) выключен по умолчанию; включается
  `typingIndicator: true` (тогда обновляется каждые `typingIntervalMs`, 4 с); вручную — `telegram_typing`; в группах/топиках `message_thread_id` сохраняется и для ошибок/прерываний.
- **Markdown**: `**bold**`, `*italic*`, `` `code` ``, блоки кода, ссылки, заголовки,
  `~~strike~~`, `||spoiler||` → `<tg-spoiler>`, цитаты `> ` → `<blockquote>`, таблицы →
  выровненный `<pre>` (таблиц в Telegram HTML нет).
- **Ретеншн архива**: `archiveMaxBytes` / `archiveRetentionDays` (0 = выкл.; при превышении
  архив переписывается с самыми свежими записями); `namespace` изолирует KV-ключи и путь
  архива для нескольких инстансов/ботов (инструменты всё равно общие на плагин-процесс).
- **Реакции пользователей**: `message_reaction` (поставленные/снятые эмодзи, кастомные
  эмодзи) подписаны в `allowed_updates`, но агента не будят — пишутся в архив как события
  (`direction: "reaction"`, кто/chat/message_id/+emoji/−emoji) и видны через
  `telegram_history` / `telegram_search`.
- **Сеть и лимиты (`TelegramApi`)**: `TelegramApi.call` ретраит `429` с ожиданием
  `parameters.retry_after` (или заголовка `Retry-After`, либо разбора `retry after N`),
  ограничивая попытки (`maxAttempts`, по умолчанию 4) и максимальное ожидание
  (`maxRetryWaitMs`, 30000 мс); `5xx` и сетевые ошибки ретраятся с экспоненциальным
  backoff (`retryBackoffMs`, 500 мс); на таймауте write-методы (всё, кроме `get*`) **не**
  ретраятся, чтобы не задвоить операцию, а `get*` ретраятся; `429` для write безопасен и
  ретраится. Пейсинг — простой token-bucket без зависимостей: не более ~1 сообщения/сек в
  чат, 20/мин в группу/супергруппу/канал (chat_id < 0), 30/сек глобально; мультипарт
  (медиа/стикеры/альбомы) идёт через тот же retry/429/5xx/safe-JSON путь, ожидание по чату
  не блокирует другие чаты (глобальный bucket сериализован отдельно).
- **Контракт ошибок**: `TelegramError` несёт поля `method`, `code`, `description`,
  `retry_after` (в т.ч. разобранный из `retry after N`), `migrate_to_chat_id`, `hint` и
  форматируется как несколько строк:
  ```
  sendMessage: 403 Forbidden: ...
  code: 403
  description: Forbidden: ...
  hint: Нет прав: бот не администратор чата или не имеет нужного права (проверьте права администратора/бота).
  ```
  `hint` подсказывает причину: `401` → токен (`TG_AGENT_BOT_TOKEN`/`tokenFile`), `429` →
  повторить через `retry_after=N`, `403` → права администратора/бота, `400` → параметры
  запроса, `409` → webhook/другой poller; при `migrate_to_chat_id` в hint добавляется новый
  `chat_id`. Все ошибки инструментов (`telegram_*`), включая обёртки удаления/закрепления/
  пересылки и результаты `send_file`/`sticker`/`send`, используют это форматирование
  (`formatTelegramError`/`describeError`).
- **Lifecycle**: long-poll `getUpdates` с лизой в `ctx.storage` (один поллер на токен,
  409/429/бэкофф), offset в `ctx.storage`, keep-alive (пинг сессией раз в 45 мин от
  idle-эвикшена location). При `stop()`/горячей перезагрузке (watcher) best-effort (таймаут
  2 с) снимаются статус-реакции (`🤔`/`🥱`/`✍`/`🤡` по умолчанию, или заданные в
  `reactions`/`passReactionEmoji`) с активных и поставленных в очередь
  сообщений и удаляются неподтверждённые permission/form-карточки (их привязки живут в
  памяти); после reload новый инстанс пересоздаёт карточки для всё ещё висящих permission-
  запросов через HTTP reconcile (pilot + делегированные сессии). Активный ход и очередь
  при этом не восстанавливаются, `form`-карточки теряются, access-заявки переживают reload
  (хранятся в KV).

## Установка

1. Клонируй репозиторий в удобное место (например `~/opencode-tg-agent`) и поставь
   dev-зависимости (нужны только для тестов/typecheck): `npm install`.
2. Создай токен бота у [@BotFather](https://t.me/BotFather) и положи его в файл с
   правами `600` (например `~/.config/opencode/tg-agent-token`) или задай
   `TG_AGENT_BOT_TOKEN` в окружении OpenCode.
   **Для групп:** в BotFather (`/mybots` → бот → Bot Settings → **Group Privacy**) privacy
   нужно **выключить** — иначе Telegram доставляет боту только команды, упоминания и reply
   на его сообщения, и `groupPolicy: "all"` (видеть все сообщения группы) не сработает.
   Включённый Group Privacy = режим только `addressed`.
3. Заведи **отдельную пилот-локацию** (например `~/Assistant`), чтобы плагин не
   грузился во все проекты сразу: положи туда `.opencode/opencode.jsonc` и агента
   `.opencode/agents/copilot.md` (примеры — в [`examples/`](examples/)).

```jsonc
// ~/Assistant/.opencode/opencode.jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "default_agent": "copilot",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-tg-agent",
      "options": {
        "tokenFile": "~/.config/opencode/tg-agent-token",
        "agent": "copilot",
        "sessionTitle": "Telegram Agent",
        "reactions": { "working": "🤔", "queued": "🥱", "error": "🤡" },
        "passReactionEmoji": "✍"
      }
    }
  ]
}
```

4. Запусти OpenCode в пилот-локации (`~/Assistant`) — плагин поднимется, создаст/
   возьмёт сессию и начнёт поллить бота. Напиши боту в личку: придёт код; одобри
   `/tg-approve <код>` в OpenCode (или нажми кнопку в карточке, если уже есть
   одобренный чат). После одобрения пиши задачи — агент отвечает через инструменты
   `telegram_send` / `telegram_send_file` / `telegram_pass`. Разбор видео/голосовых/ссылок
   (ffmpeg/whisper/TinyASR/yt-dlp) — отдельный плагин-репозиторий
   [`opencode-media-plugin`](https://github.com/ReLLoMine/opencode-media-plugin).

Пилот из отдельного каталога работает с остальными проектами через абсолютные пути и
`shell`; при желании локацию можно сделать корнем рабочих проектов.

## Зависимости (Linux и Windows)

| Зависимость | Зачем | Обязательна | Linux | Windows |
|---|---|---|---|---|
| **OpenCode V2** | хост плагинов и агента | да | `opencode` | `opencode.exe` |
| **Node.js ≥ 20/24** + `npm install` в репо | типы/тесты, резолв `@opencode/plugin` локальными плагинами | да (dev) | nvm/пакет | nodejs.org; `npm install` в папке репо |
| **Telegram bot token** | @BotFather | да | env `TG_AGENT_BOT_TOKEN` или `tokenFile` (chmod 600) | env или `tokenFile` (`~` раскрывается, в JSON путях экранируй `\\`) |

- Вложения из Telegram по умолчанию — в проекте: `<project>/.media/telegram` (опция `mediaDir`).
- Архив сообщений — тоже в проекте: `<project>/.tg-agent/archive.jsonl` (опция `archiveFile`;
  при `namespace` — `.tg-agent/<namespace>/archive.jsonl`). Старый файл из
  `~/.local/state/opencode/tg-agent/` перенесён в `~/Workplace/Assistant/.tg-agent/archive.jsonl`.
- Разбор медиа и `.tools` — в репозитории
  [opencode-media-plugin](https://github.com/ReLLoMine/opencode-media-plugin).

### Опции плагина (`options`)

| Опция | По умолчанию | Смысл |
|---|---|---|
| `tokenFile` | — | файл с токеном (первая непустая строка) |
| `mediaDir` | `<project>/.media/telegram` | каталог вложений из Telegram (абсолютный или относительно каталога проекта/локации) |
| `token` | — | токен строкой (лучше env `TG_AGENT_BOT_TOKEN`) |
| `apiBase` | `https://api.telegram.org` | локальный Bot API / прокси |
| `chatIDs` | `[]` | bootstrap-чаты, одобрены сразу, но до первого реального апдейта помечены `bootstrap` (не считаются приватными/владельцем); kind/title уточняются из Telegram на первом сообщении/реакции/`my_chat_member` |
| `agent` | — | ID агента, назначается сессии через `switchAgent` |
| `sessionTitle` | `Telegram Agent` | заголовок сессии |
| `archiveFile` | `<project>/.tg-agent/archive.jsonl` | архив переписки (абсолютный или относительно каталога проекта) |
| `keepAliveMs` | 45 мин | период keep-alive пинга |
| `startupGraceMs` | 5000 | окно «свежести» сообщения (бэклог старше — только архив) |
| `pollTimeoutSec` | 50 | long-poll timeout |
| `groupPolicy` | `all` | `all` — любое сообщение в группе будит агента (он сам решает по `addressed`); `addressed` — только mention/reply/команда |
| `mediaGroupDelayMs` | 1200 | окно склейки альбома (media group) в один триггер |
| `messageDebounceMs` | 1500 | окно дебаунса подряд идущих сообщений одного чата в один промпт (0 — выключить; команды/формы/media group не дебаунсятся) |
| `prompt` | `{}` | настройки текста промпта: `note` (свой текст вместо стандартного `[note: ...]` при `addressed=false`; `null`/`""` — убрать), `replyHint` (замена строки `[reply via telegram_send...]`; `null`/`""` — убрать), `extra` (доп. блок в конец каждого промпта), `template` (полный шаблон с плейсхолдерами). Плоские алиасы: `promptNote`, `promptReplyHint`, `promptExtra`, `promptTemplate` (вложенный `prompt` приоритетнее) |
| `reactions` | `{ working: "🤔", queued: "🥱", error: "🤡" }` | статус-реакции: `working` (в работе), `queued` (в очереди), `error` (ошибка); можно также `pass` (перекрывает `passReactionEmoji`). Все значения — из Bot API allowlist реакций, при невалидном эмодзи плагин не стартует с понятной ошибкой |
| `passReactionEmoji` | `✍` | реакция на `telegram_pass` (допустимый reaction-эмодзи Bot API; альтернатива — `reactions.pass`) |
| `passReactionTtlMs` | 5000 | через сколько мс снимать `passReactionEmoji` после `telegram_pass` (0 — не снимать; новая реакция на сообщении отменяет таймер) |
| `permissionCardTtlMs` | 600000 | через сколько мс удалять неотвеченную permission-карточку (0 — не удалять) |
| `permissionSessionScope` | `agent` | `agent` — слать permission/form-карточки только для пилотной сессии, её потомков (`session_v2.parent_id`) и делегированных сессий из реестра `opencode-sessions-plugin`, чужие сессии (TUI/другие проекты) игнорировать; `all` — для всех сессий; при ошибке БД — только точное совпадение с пилотной + warning |
| `delegatedSessionsFile` | `<project>/.tg-agent/agent-sessions.json` | реестр сессий, в которые агент отправлял промпты через `sessions_prompt` (`{sessions:{<id>:{updatedAt,...}}}`); относительный путь — от каталога проекта; отсутствие файла = нет доп. сессий |
| `delegatedSessionsTtlMs` | `604800000` (7 дней) | TTL записей реестра делегированных сессий; старые записи не принимаются (0 — без TTL) |
| `serviceFile` | `~/.local/state/opencode/service.json` | локальный дескриптор OpenCode `{url, password}` для HTTP fallback ответов на permission и reconcile (секрет не логируется); относительный путь — от каталога проекта |
| `logFile` | `<project>/.tg-agent/tg-agent.log` | файл для `warn()` (с ротацией `*.log.1` при 512 КБ, троттлингом одинаковых сообщений 5 с и редактированием токенов) |
| `ownerChatId` | авто | chat_id приватного чата владельца для всех системных карточек (иначе определяется автоматически: чат, где нажали одобрение → единственный приватный → самый свежий) |
| `namespace` | — | префикс KV-ключей и подкаталога архива `.tg-agent/<namespace>/` (несколько инстансов/ботов) |
| `archiveMaxBytes` | 0 | макс. размер архива в байтах (0 — без лимита), старые записи вытесняются |
| `archiveRetentionDays` | 0 | хранить архив N дней (0 — без ограничения) |
| `typingIndicator` | `false` | слать `typing…` в чат, пока длится ход (вкл.: `true`) |
| `typingIntervalMs` | 4000 | период обновления `typing…` на длинных ходах, если `typingIndicator` включён (мин. 1000) |

## Настройка промпта

По умолчанию текст промпта совпадает с прежним поведением:

```
[telegram chat="..." chat_id=... sender="..." ...]
reply_to: ... (если есть)
<текст сообщения>
[/telegram]
[reply via telegram_send({"to":"origin","text":"..."}) — plain final text is NOT delivered to Telegram]
[note: ...]  (только при addressed=false)
```

Опции (в `options.prompt` или плоскими `promptNote` / `promptReplyHint` / `promptExtra` / `promptTemplate`):

- `note` — текст внутри `[note: ...]` для `addressed=false`; `null` или `""` убирают note полностью; для `addressed=true` note не добавляется никогда.
- `replyHint` — замена всей строки `[reply via telegram_send(...)]`; `null`/`""` убирают её.
- `extra` — дополнительный блок в конец каждого промпта (например, доп. правила); в шаблоне доступен как `{extra}` (сырой текст) и `{extraBlock}` (с ведущим `\n` для дефолтного шаблона). Если в кастомном `template` нет ни `{extra}`, ни `{extraBlock}`, `extra` всё равно дописывается в конец через `\n`.
- `template` — полный шаблон промпта. Дефолт: `"{header}\n{replyLine}{text}\n[/telegram]\n{replyHint}{note}{extraBlock}"`.
  Плейсхолдеры: `{header}`, `{replyLine}`, `{text}`, `{replyHint}`, `{note}` (блок с окружающими `\n`), `{noteText}` (текст note), `{extra}`, `{extraBlock}`, `{chat}`/`{alias}`, `{chatId}`, `{title}`, `{sender}`/`{who}`, `{userName}`, `{userId}`, `{msgId}`/`{messageId}`, `{threadId}`, `{addressed}`, `{reason}`/`{addressedReason}`, `{botUsername}`/`{bot}`, `{event}`, `{forwardedFrom}`, `{replyText}`, `{replyAuthor}`, `{replyMessageId}`. Неизвестные плейсхолдеры остаются как есть (например `{unknown}`).

Пример:

```jsonc
"prompt": {
  "note": "Это не к тебе — просто вызови telegram_pass().",
  "replyHint": "[ответь через telegram_send]",
  "extra": "Пиши кратко и по делу.",
  "template": "{header}\n{replyLine}{text}\n[/telegram]\n{replyHint}{note}{extraBlock}"
}
```

## Видео, голосовые и ссылки

Telegram-плагин только скачивает вложения из Telegram через `getFile` (лимит Bot API ~20 МБ;
большие пропускаются с пометкой в промпте) в `<project>/.media/telegram` и передаёт агенту
тип/путь/размер (`[вложение video: /path/file.mp4 (N МБ)]`); фото/документы прикладываются
как `files`.

Разбор медиа (ffmpeg-кадры, контактный лист, faster-whisper/TinyASR, yt-dlp с метаданным
пре-чеком, `media_digest`, `.media/digests`, `.tools`) вынесен в отдельный репозиторий:
**https://github.com/ReLLoMine/opencode-media-plugin** (`opencode-media-plugin`, инструмент
`media_digest`). Подключение — вторым плагином в `opencode.jsonc`; зависимости (Python,
ffmpeg, yt-dlp, whisper/TinyASR/rust/gcc) описаны в README того репозитория.

## Команды бота

`/help`, `/start`, `/chats`, `/pending`, `/new` (пересоздать сессию для всех чатов),
`/sessions` (список последних сессий бота: id, title, время; текущая отмечена; читаются из
SQLite-БД OpenCode `session_v2` — `parent_id IS NULL`, каталог пилот-сессии или title
`Telegram Agent`, с фолбэком на историю в `tg.sessions`), `/resume [id|префикс]` — переключить
бота на эту сессию (без аргумента — предыдущая из истории `tg.sessions`, хранится до 20
записей и обновляется при create/switch; проверка существования через `ctx.session.get`,
затем `switchAgent` + `saveSession`).
Ответы команд оформлены Markdown→Telegram HTML (заголовки/жирный, списки с эмодзи, код для
id/кодов, заголовки чатов экранируются `mdSafeText`, подсказки внизу).
Остальное (включая неизвестные слэш-команды) уходит агенту как текст.
При старте (после `getMe`) плагин регистрирует меню команд в Telegram через
`setMyCommands` с русскими описаниями: `start` — «Запустить бота», `help` — «Справка по
командам», `new` — «Пересоздать сессию агента», `sessions` — «Список последних сессий бота»,
`resume` — «Вернуться к сессии (/resume <id> или предыдущая)», `chats` — «Список одобренных
чатов», `pending` — «Заявки на доступ» (ошибки регистрации логируются и не ломают запуск).

## Разработка

```sh
npm test          # тесты Telegram-плагина: pure + controller
npm run typecheck
```

Устройство: `src/pure.ts` (чистые функции: парсинг, prompt, ответы форм),
`src/archive.ts` (JSONL-архив), `src/telegram.ts` (Bot API через fetch),
`src/controller.ts` (маршрутизация, ходы, события, карточки),
`src/index.ts` (`Plugin.define` + tools + команда `tg-approve`). Аудит и план —
[`docs/audit-and-plan.md`](docs/audit-and-plan.md). Медиа-часть — в отдельном репо
[opencode-media-plugin](https://github.com/ReLLoMine/opencode-media-plugin).

## TTS для голосовых — отдельный плагин

TTS вынесен из `opencode-tg-agent` в отдельный репозиторий:
[**ReLLoMine/opencode-tts-plugin**](https://github.com/ReLLoMine/opencode-tts-plugin)
(локально `~/Workplace/opencode-tts-plugin`). Он даёт инструмент `tts_synthesize({text, ...})`
(Silero TTS v4_ru на CPU + ruaccent для ударений/ё, espeak-ng fallback, характер/интонация,
pitch/formant/resonance, ffmpeg → ogg/opus) и возвращает путь к `.ogg` в
`<project>/.tools/tts/out/`. Установка зависимостей — `scripts/install_tts.py` (Linux) или
`install.ps1` (Windows) из нового репо; модели/окружения лежат в `<project>/.tools/tts/`.

В Telegram-плагине TTS-опций и `telegram_tts` больше нет: сгенерированный `.ogg` агент
отправляет голосовым через `telegram_send_file({path, voice: true})` (см. инструменты
выше). Подключение нового плагина — в `~/Workplace/Assistant/.opencode/opencode.jsonc`
(третий плагин) и в `examples/opencode.jsonc`.

## Webhook-транспорт — future (не реализован)

Оценка: переключение с long-poll на webhook — **средне-крупный рефакторинг**, в этой
итерации сознательно отложено. Что потребуется: публичный HTTPS-эндпоинт (reverse proxy +
TLS/secret), регистрация `setWebhook` с `secret_token` и валидация заголовка
`X-Telegram-Bot-Api-Secret-Token`, HTTP-роут внутри/рядом с OpenCode V2 (текущий плагин
работает только через long-poll `getUpdates`), замена offset-курсора на дедупликацию по
`update_id`/очередь, защита от параллельной обработки и согласование с lease в KV,
корректная жизнь при reload/недоступности тоннеля и fallback на polling. Пока остаётся
long-poll с лизой, ретраями и пейсингом — для одного пилотного инстанса этого достаточно.

## Ограничения

- Реализовано: текст/caption, фото, документы, видео, video_note, голосовые, audio, стикеры,
  анимации/GIF, альбомы, реакции, edited_message, пересылки (`forwarded_from`), опросы/
  викторины (+ `poll_answer` в архив), геолокация/venue/контакты, сервисные события
  участников, форум-топики (thread-aware ответы/история), каналы (`channel_post`),
  исходящие альбомы/голосовые/редактирование/удаление/reply-цитаты, расширенный Markdown,
  ретеншн архива, `namespace` для нескольких инстансов, фильтры истории/поиска и обрезка
  вывода, единый контракт ошибок, `telegram_ask`, `telegram_since`/`telegram_context`,
  `telegram_pin`/`telegram_unpin`/`telegram_forward`; TTS вынесен в отдельный
  плагин `opencode-tts-plugin`.
- Осталось (в основном L / инфраструктура): webhook-транспорт вместо long-poll (нужен
  публичный HTTPS/secret — оценка в разделе выше), inline-режим, web apps/платежи/звёзды,
  настоящий мультибот в одном процессе (сейчас `namespace` + отдельные копии/инстансы),
  редактирование/удаление исходных записей архива (сейчас события edit добавляются),
  расширенные форматирования вне Telegram HTML.
- `form`-карточки живут в памяти и после рестарта теряются; pending permissions при старте
  пересоздаются HTTP reconcile'ом (пока запрос висит в OpenCode), ответить можно кнопкой или из TUI.
- Архив читается/ищется сканированием JSONL (без индекса); ретеншн опционален (`archiveMaxBytes`/`archiveRetentionDays`, 0 = без ограничения).
- Markdown-конвертер упрощённый (код, bold, italic, ссылки, заголовки); при ошибке
  Telegram-парсера сообщение уходит plain-текстом.
