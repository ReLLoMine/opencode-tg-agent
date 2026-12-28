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
- **События и вложения**: `new_chat_members`/`left_chat_member` (`member_joined`/`member_left`),
  **опросы/викторины** (`poll` → `event="poll"`, голоса `poll_answer` пассивно в архив),
  **геолокация/venue/контакты** (`location`/`venue`/`contact`), **стикеры и анимации/GIF**
  скачиваются в медиа-папку как файлы; **edited_message/edited_channel_post** архивируются
  как `direction: "edit"` и будят агента (`event="edited"`, текст `[сообщение отредактировано] …`);
  **пересылки** помечаются `forwarded_from="…"` в промпте и архиве; **каналы**
  (`channel_post`) поддерживаются для одобренных чатов-kind `channel`. `addressed` — по
  обычным правилам (в группе без mention/reply при `groupPolicy: "addressed"` событие
  только в архив).
- **Форум-топики**: `threadId` пробрасывается в промпт (`thread_id=…`), в архив и в исходящие
  (`message_thread_id` у `telegram_send`/`send_file`; по умолчанию — топик origin);
  `telegram_history`/`telegram_search` умеют фильтровать `thread`.
- **Исходящие инструменты**: `telegram_send` (Markdown, `replyTo`, `quote` — reply-цитата,
  `thread`), `telegram_send_file` (файл/фото/документ/gif, `voice: true` — голосовое,
  `files: [...]` — альбом 2–10 через `sendMediaGroup`), `telegram_edit`, `telegram_delete`,
  `telegram_pass`; typing-индикатор обновляется каждые `typingIntervalMs` (4 с) на длинных
  ходах; в группах/топиках `message_thread_id` сохраняется и для ошибок/прерываний.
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
    },
    {
      "package": "/absolute/path/to/opencode-tg-agent/media-plugin",
      "options": {}
    }
  ]
}
```

4. Запусти OpenCode в пилот-локации (`~/Assistant`) — плагин поднимется, создаст/
   возьмёт сессию и начнёт поллить бота. Напиши боту в личку: придёт код; одобри
   `/tg-approve <код>` в OpenCode (или нажми кнопку в карточке, если уже есть
   одобренный чат). После одобрения пиши задачи — агент отвечает через инструменты
   `telegram_send` / `telegram_send_file` / `telegram_pass`. Для видео/голосовых/ссылок
   агент вызывает инструмент `media_digest` (его даёт второй плагин `media-plugin`).

Пилот из отдельного каталога работает с остальными проектами через абсолютные пути и
`shell`; при желании локацию можно сделать корнем рабочих проектов.

## Зависимости (Linux и Windows)

| Зависимость | Зачем | Обязательна | Linux | Windows |
|---|---|---|---|---|
| **OpenCode V2** | хост плагинов и агента | да | `opencode` | `opencode.exe` |
| **Node.js ≥ 20/24** + `npm install` в репо | типы/тесты, резолв `@opencode/plugin` локальными плагинами | да (dev) | nvm/пакет | nodejs.org; `npm install` в папке репо |
| **Telegram bot token** | @BotFather | да | env `TG_AGENT_BOT_TOKEN` или `tokenFile` (chmod 600) | env или `tokenFile` (`~` раскрывается, в JSON путях экранируй `\\`) |
| **Python ≥ 3.10** | `scripts/video_digest.py`, `scripts/build_tinyasr.py`, медиа-плагин | для медиа | `python3` | `python` (или `py -3`; можно задать `options.python`/`MEDIA_PYTHON`) |
| **ffmpeg + ffprobe** в PATH | кадры, контактный лист, декод в 16 kHz | для медиа | `apt install ffmpeg` | распаковать/установить ffmpeg и добавить `bin` в PATH |
| **yt-dlp** | скачивание видео по ссылке (с пре-чеком) | опционально | PATH или авто-`pip` в `.tools/venv` | PATH/`yt-dlp.exe` или авто-`pip` в `.tools\venv\Scripts` |
| **faster-whisper** | ASR-бэкенд `whisper` (фолбэк) | опционально | авто-`pip` в `.tools/venv` (+ модели с HF) | авто-`pip` в `.tools\venv` |
| **TinyASR**: Rust/cargo + C-компилятор | быстрый ASR `--asr tinyasr/auto` | опционально | rustup + `gcc` | rustup + **MinGW-w64 gcc** (или MSYS2); MSVC `cl` не скриптуется |
| **GPL-замечание** | TinyASR-код/модели не в репо | — | из каталога проекта: `python3 <repo>/scripts/build_tinyasr.py` → `<project>/.tools/tinyasr/` | `python <repo>\\scripts\\build_tinyasr.py` → `<project>\\.tools\\tinyasr\\` |

- Пути по умолчанию: медиа/дайджесты/.tools — **в проекте** (`.media/telegram`,
  `.media/digests`, `.tools`; опции `mediaDir`, `outDir`, `toolsDir`); архив — в state
  (Linux/macOS `$XDG_STATE_HOME/opencode/tg-agent/` или `~/.local/state/opencode/tg-agent/`,
  Windows `%LOCALAPPDATA%\opencode\tg-agent\`; переопределяется `options.archiveFile`).
- `bash scripts/build_tinyasr.sh` остался тонкой обёрткой для Linux/macOS; на Windows
  запускай `python scripts/build_tinyasr.py`. Скрипты `scripts/*.py` не требуют bash/curl/gzip
  (используется stdlib Python).
- Проверка медиа-стека: `python scripts/video_digest.py --help`; `ffmpeg -version`;
  `python scripts/build_tinyasr.py` (идемпотентно).

### Опции плагина (`options`)

| Опция | По умолчанию | Смысл |
|---|---|---|
| `tokenFile` | — | файл с токеном (первая непустая строка) |
| `mediaDir` | `<project>/.media/telegram` | каталог вложений из Telegram (абсолютный или относительно каталога проекта/локации) |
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
| `namespace` | — | префикс KV-ключей и подкаталога архива (несколько инстансов/ботов) |
| `archiveMaxBytes` | 0 | макс. размер архива в байтах (0 — без лимита), старые записи вытесняются |
| `archiveRetentionDays` | 0 | хранить архив N дней (0 — без ограничения) |
| `typingIntervalMs` | 4000 | период обновления `typing…` на длинных ходах (мин. 1000) |

## Видео, голосовые и ссылки

Границы: Telegram-плагин отвечает только за Telegram и скачивание вложений (включая
видео/video_note/voice/audio из чата через `getFile`), а разбор медиа и загрузка по
ссылкам вынесены в отдельный плагин **`media-plugin/`** (`opencode-media-plugin`) с
инструментом **`media_digest`** и в общий скрипт `scripts/video_digest.py`.

Плагин `media-plugin` (`options`: `python` — интерпретатор, по умолчанию `MEDIA_PYTHON` /
`python3` на *nix, `python` на Windows; `script` — путь к `video_digest.py`; `outDir` —
куда класть дайджесты, по умолчанию `.media/digests` внутри проекта; `toolsDir` — `.tools`
проекта (venv, TinyASR), передаётся скрипту как `MEDIA_TOOLS_DIR`; `timeoutMs`) не
зависит от Telegram и регистрирует tool `media_digest({source, out?, interval?, max_frames?,
scene_threshold?, asr?, tinyasr_lang?, whisper_model?, max_height?, max_duration?,
max_size_mb?, no_install?})`: для локального файла или URL запускает `video_digest.py` без
shell (cwd = каталог проекта) и возвращает stdout + пути `digest.md` / `contact_sheet.jpg` +
содержимое дайджеста. Если `out` не задан, создаётся
`<project>/.media/digests/<slug>-<YYYYMMDD-HHMMSS>/`; относительный `out` резолвится от
проекта. Агент вызывает его как обычный инструмент; путь к старому скрипту сохранён для
обратной совместимости.

### Где хранятся файлы (раскладка в проекте)

Всё медиа пишется в **проект, где запущена пилот-локация** (сейчас `~/Workplace/Assistant`):

```
~/Workplace/Assistant/
  .media/telegram/        вложения из Telegram (фото/видео/voice/доки/стикеры/анимации)
  .media/digests/<slug>-<ts>/  media_digest/video_digest: digest.md, contact_sheet.jpg, frames/, source/
  .tools/                 venv (faster-whisper, yt-dlp) + tinyasr/ (repo, target, cli, models)
```

Раньше вложения лежали в `~/.local/state/opencode/tg-agent/media` — перенесены сюда.
Архив сообщений остаётся в state (`$XDG_STATE_HOME/opencode/tg-agent/archive.jsonl` или
`%LOCALAPPDATA%\opencode\tg-agent\archive.jsonl`; переопределяется `archiveFile`).
Ручной запуск `python scripts/video_digest.py <source>` без `--out` тоже кладёт результат в
`<cwd>/.media/digests/<slug>-<ts>`, а `.tools` берёт из `$MEDIA_TOOLS_DIR` или `<cwd>/.tools`.

Входящие `video` / `video_note` / `voice` / `audio` (и `photo` / `document`) скачиваются через
`getFile` в `.../tg-agent/media/` (лимит Bot API ~20 МБ; большие пропускаются с пометкой в
промпте). Фото/документы прикладываются как `files`, а для видео/голосовых в текст промпта
добавляется только тип, путь и размер (`[вложение video: /path/file.mp4 (N МБ)]`):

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
  сборка/скачивание — из каталога проекта: `python /path/to/opencode-tg-agent/scripts/build_tinyasr.py`
  (кросс-платформенно; `.tools` = `<cwd>/.tools`, можно `--tools-dir` или `MEDIA_TOOLS_DIR`;
  `bash scripts/build_tinyasr.sh` — обёртка для Linux/macOS): source с GitHub + `cargo build
  --release --features c-api`, CLI-обёртка (gcc/MinGW), модели `en-ru-uk.tzf` +
  `silero_vad.onnx` + `tinypar.tpar` с HF `TelegramMessenger/TinyASR`. Язык распознавания задаётся один:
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

Пример для агента: `media_digest({source: "/path/to/media/clip.mp4", out: "/tmp/clip_digest"})`
(или `media_digest({source: "https://youtube.com/..."})`), потом ответ через
`telegram_send_file` (contact_sheet) + `telegram_send` (дайджест). Запасной путь без
media-плагина — `python scripts/video_digest.py "<path-or-url>" --out "<dir>"`.

## Команды бота

`/help`, `/start`, `/chats`, `/pending`, `/new` (пересоздать сессию для всех чатов).
Остальное (включая неизвестные слэш-команды) уходит агенту как текст.

## Разработка

```sh
npm test          # 53 теста: pure/controller (Telegram), media-plugin, video_digest
npm run typecheck
```

Устройство: `src/pure.ts` (чистые функции: парсинг, prompt, ответы форм),
`src/archive.ts` (JSONL-архив), `src/telegram.ts` (Bot API через fetch),
`src/controller.ts` (маршрутизация, ходы, события, карточки),
`src/index.ts` (`Plugin.define` + tools + команда `tg-approve`),
`media-plugin/src/core.ts` + `index.ts` (инструмент `media_digest`),
`scripts/video_digest.py`, `scripts/build_tinyasr.py`. Аудит и план —
[`docs/audit-and-plan.md`](docs/audit-and-plan.md).

## Ограничения

- Реализовано: текст/caption, фото, документы, видео, video_note, голосовые, audio, стикеры,
  анимации/GIF, альбомы, реакции, edited_message, пересылки (`forwarded_from`), опросы/
  викторины (+ `poll_answer` в архив), геолокация/venue/контакты, сервисные события
  участников, форум-топики (thread-aware ответы/история), каналы (`channel_post`),
  исходящие альбомы/голосовые/редактирование/удаление/reply-цитаты, расширенный Markdown,
  ретеншн архива, `namespace` для нескольких инстансов.
- Осталось (в основном L / инфраструктура): webhook-транспорт вместо long-poll (нужен
  публичный HTTPS/secret), inline-режим, web apps/платежи/звёзды, настоящий мультибот в
  одном процессе (сейчас `namespace` + отдельные копии/инстансы), редактирование/удаление
  исходных записей архива (сейчас события edit добавляются), TTS-голосовые (sendVoice
  есть — передавай .ogg), расширенные форматирования вне Telegram HTML.
- `form`-карточки и pending permissions живут в памяти: после рестарта
  permission-карточка остаётся неотвеченной (её можно ответить из TUI), форма — нет.
- Архив читается/ищется сканированием JSONL (без индекса), ретеншена нет.
- Markdown-конвертер упрощённый (код, bold, italic, ссылки, заголовки); при ошибке
  Telegram-парсера сообщение уходит plain-текстом.
- Windows: TinyASR собирается только GNU-тулчейном (rustup gnu + MinGW gcc); MSVC `cl`
  не поддерживается скриптом сборки (при необходимости собери `tinyasr_cli` вручную).
