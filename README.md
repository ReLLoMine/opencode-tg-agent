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
  - `telegram_pass()` — осознанно промолчать (👍 с автоснятием по `passReactionTtlMs`);
  - `telegram_chats()`, `telegram_history({chat?, before?, limit?})`,
    `telegram_search({query, chat?, limit?})` — чаты и архив переписки (JSONL,
    `~/.local/state/opencode/tg-agent/archive.jsonl`);
  - входящие фото/документы скачиваются в `.../tg-agent/media/` и прикладываются к
    `session.prompt` как `files`; реакции: 👀 при взятии в работу, снимаются по завершении
    (👍 при `pass`, 😢 при ошибке).
- **Занятость**: сообщение из того же чата — `steer` (👀 на сообщении), из другого — в
  очередь: вместо текстового уведомления на сообщении ставится ⏳, когда очередь доходит —
  ⏳ меняется на 👀 и дальше как обычно (снятие / 👍 / 😢).
- **Системные события** (не через модель): `permission.asked` → компактные карточки с
  кнопками **только в приватные одобренные чаты** (действие + первые ~3 строки/≤300
  символов сути; только владельцу в приват, первый ответ побеждает; после
  ответа/закрытия с любой стороны/устаревания/таймаута карточка **удаляется** из чата);
  `form.created` (вопросы) → карточка тоже только владельцу в приват + ответ текстом (одно поле — весь
  текст, несколько — строки `ключ: значение`), после ответа/отмены карточка удаляется;
  `session.execution.failed` → сообщение об ошибке в origin.
- **Сервисные события участников**: `new_chat_members` / `left_chat_member` в одобренных
  чатах распознаются как события `event="member_joined"` / `event="member_left"`:
  архивируются (`event` + текст «В группу добавлен: …; добавил: …» / «Участник покинул
  группу: …») и доходят до агента как сообщения с event-блоком. `addressed` считается по
  обычным правилам (в группе без mention/reply при `groupPolicy: "addressed"` — только
  архив, без вызова агента).
- **Реакции пользователей**: `message_reaction` (поставленные/снятые эмодзи, кастомные
  эмодзи) подписаны в `allowed_updates`, но агента не будят — пишутся в архив как события
  (`direction: "reaction"`, кто/chat/message_id/+emoji/−emoji) и видны через
  `telegram_history` / `telegram_search`.
- **Lifecycle**: long-poll `getUpdates` с лизой в `ctx.storage` (один поллер на токен,
  409/429/бэкофф), offset в `ctx.storage`, keep-alive (пинг сессией раз в 45 мин от
  idle-эвикшена location).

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
        "sessionTitle": "Telegram Agent"
      }
    }
  ]
}
```

4. Запусти OpenCode в пилот-локации (`~/Assistant`) — плагин поднимется, создаст/
   возьмёт сессию и начнёт поллить бота. Напиши боту в личку: придёт код; одобри
   `/tg-approve <код>` в OpenCode (или нажми кнопку в карточке, если уже есть
   одобренный чат). После одобрения пиши задачи — агент отвечает через инструменты
   `telegram_send` / `telegram_send_file` / `telegram_pass`.

Пилот из отдельного каталога работает с остальными проектами через абсолютные пути и
`shell`; при желании локацию можно сделать корнем рабочих проектов.

### Опции плагина (`options`)

| Опция | По умолчанию | Смысл |
|---|---|---|
| `tokenFile` | — | файл с токеном (первая непустая строка) |
| `token` | — | токен строкой (лучше env `TG_AGENT_BOT_TOKEN`) |
| `apiBase` | `https://api.telegram.org` | локальный Bot API / прокси |
| `chatIDs` | `[]` | bootstrap-чаты, считаются одобренными сразу |
| `agent` | — | ID агента, назначается сессии через `switchAgent` |
| `sessionTitle` | `Telegram Agent` | заголовок сессии |
| `archiveFile` | `~/.local/state/opencode/tg-agent/archive.jsonl` | архив переписки |
| `keepAliveMs` | 45 мин | период keep-alive пинга |
| `startupGraceMs` | 5000 | окно «свежести» сообщения (бэклог старше — только архив) |
| `editIntervalMs` | 1200 | троттлинг правок стрима |
| `pollTimeoutSec` | 50 | long-poll timeout |
| `groupPolicy` | `all` | `all` — любое сообщение в группе будит агента (он сам решает по `addressed`); `addressed` — только mention/reply/команда |
| `mediaGroupDelayMs` | 1200 | окно склейки альбома (media group) в один триггер |
| `passReactionTtlMs` | 5000 | через сколько мс снимать 👍 после `telegram_pass` (0 — не снимать; новая реакция на сообщении отменяет таймер) |
| `permissionCardTtlMs` | 600000 | через сколько мс удалять неотвеченную permission-карточку (0 — не удалять) |
| `ownerChatId` | авто | chat_id приватного чата владельца для всех системных карточек (иначе определяется автоматически: чат, где нажали одобрение → единственный приватный → самый свежий) |

## Видео, голосовые и ссылки

Входящие `video` / `video_note` / `voice` / `audio` (и `photo` / `document`) скачиваются через
`getFile` в `.../tg-agent/media/` (лимит Bot API ~20 МБ; большие пропускаются с пометкой в
промпте). Фото/документы прикладываются как `files`, а для видео/голосовых в текст промпта
добавляется путь к файлу и готовая команда разбора:

```sh
python3 scripts/video_digest.py <file|url> [--out DIR] [--interval 5] [--max-frames 16]
    [--scene-threshold 0.2] [--asr auto|tinyasr|whisper|none]
    [--tinyasr-lang en|ru|uk] [--tinyasr-threads 4] [--tinyasr-beam 4]
    [--whisper-model base|small] [--whisper-lang auto] [--no-whisper]
    [--max-height 720] [--max-duration 900] [--max-size-mb 256]
```

Скрипт (`ffprobe`/`ffmpeg`, Python stdlib) делает в `--out` (по умолчанию `<файл>.digest`):
`digest.md` («таймкод — реплика — [кадр файл]»), кадры по сетке раз в N сек + по смене
сцен (`frames/`), контактный лист `contact_sheet.jpg` (JPEG-сетка до 16 кадров) и ASR с
таймкодами. Если ASR/сеть/ffmpeg недоступны — дайджест просто получается без
транскрипта/кадров.

### ASR: TinyASR (по умолчанию) и faster-whisper

- **TinyASR** (Rust/C, GPL-3.0-or-later, INT4-пак `en-ru-uk` ~33 МБ) — основной бэкенд:
  `--asr auto` использует его, если собран (`.tools/tinyasr/`), иначе откатывается на
  whisper. Бинарь и модели в репозиторий **не вендорятся** (`.tools/` в `.gitignore`);
  сборка/скачивание — `bash scripts/build_tinyasr.sh` (source с GitHub + `cargo build
  --release --features c-api`, CLI-обёртка, модели `en-ru-uk.tzf` + `silero_vad.onnx` +
  `tinypar.tpar` с HF `TelegramMessenger/TinyASR`). Язык распознавания задаётся один:
  `--tinyasr-lang en|ru|uk` (по умолчанию `en`). Пример: на 11-секундном JFK-клипе
  (4 потока, CPU): tinyasr ≈0.31 с (0.52 с со всем запуском) vs faster-whisper base
  ≈2.2 с (2.6 с с загрузкой); whisper чуть аккуратнее с пунктуацией/регистром, tinyasr
  даёт word timestamps и быстрее в ~7 раз.
- **faster-whisper** (`--asr whisper` / фолбэк `auto`): `.tools/venv`, модель `--whisper-model`
  (base/small), CPU; при отсутствии ставится через pip (если нет сети — пропускается).
- `--asr none` (или старый `--no-whisper`) — без транскрипта.

Для ссылок (YouTube и т.п.) скрипт **сначала** делает метаданные-пре-чек без скачивания
(`yt-dlp --simulate --dump-json`): если длительность > `--max-duration` (по умолчанию 15 мин)
или размер > `--max-size-mb` (256 МБ) — печатает агенту вердикт `СКИП: видео слишком длинное
(X ч, лимит …) — не буду скачивать` и выходит, ничего не скачивая и ничего не отправляя в
чат (решение об ответе принимает агент). Если в лимитах — качает `yt-dlp` (из PATH или
`.tools/venv`) с ограничением `--max-height` и прогоняет тот же дайджест. В `.tools/venv`
при отсутствии тулзы ставятся автоматически (`pip install yt-dlp faster-whisper`).

Пример для агента: `python3 scripts/video_digest.py "/path/to/media/clip.mp4" --out /tmp/clip_digest`,
потом ответ через `telegram_send_file` (contact_sheet) + `telegram_send` (дайджест).

## Команды бота

`/help`, `/start`, `/chats`, `/pending`, `/new` (пересоздать сессию для всех чатов).
Остальное (включая неизвестные слэш-команды) уходит агенту как текст.

## Разработка

```sh
npm test          # 16 тестов: pure + controller на фейковом Telegram/ctx
npm run typecheck
```

Устройство: `src/pure.ts` (чистые функции: парсинг, prompt, ответы форм),
`src/archive.ts` (JSONL-архив), `src/telegram.ts` (Bot API через fetch),
`src/controller.ts` (маршрутизация, ходы, события, карточки),
`src/index.ts` (`Plugin.define` + tools + команда `tg-approve`).

## Ограничения MVP

- Входящие поддержаны для фото и документов; voice/video/sticker — нет. Исходящие —
  текст/Markdown, фото и документы.
- `form`-карточки и pending permissions живут в памяти: после рестарта
  permission-карточка остаётся неотвеченной (её можно ответить из TUI), форма — нет.
- Архив читается/ищется сканированием JSONL (без индекса), ретеншена нет.
- Markdown-конвертер упрощённый (код, bold, italic, ссылки, заголовки); при ошибке
  Telegram-парсера сообщение уходит plain-текстом.
