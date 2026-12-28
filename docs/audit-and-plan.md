# Аудит и план рефакторинга opencode-tg-agent

Дата: 2026-12-28. Статус: выполнено по этапам (см. историю git).

## 1. Текущее устройство и границы ответственности

Сейчас один пакет-плагин (`src/`) делает всё:

- Telegram-транспорт: `telegram.ts` (Bot API, long-poll, лейза, медиа), `controller.ts`
  (чат/доступ/ходы/реакции/карточки/события), `archive.ts` (JSONL-архив), `pure.ts`,
  `config.ts`, `index.ts` (инструменты `telegram_*`, `/tg-approve`).
- Видео/аудио-пайплайн: `scripts/video_digest.py` (ffprobe/ffmpeg, кадры, контактный лист,
  yt-dlp с пре-чеком, faster-whisper/TinyASR), `scripts/build_tinyasr.sh` + сборка/модели
  TinyASR в `.tools/`.
- При скачивании видео/голосового Telegram-плагин вклеивает в промпт shell-команду
  `python3 ".../scripts/video_digest.py" "<path>"` — это связывает Telegram-плагин с
  конкретным путём/интерпретатором и ломается на Windows/переносе репо.

## 2. Куда выносить видео-часть: варианты

| Вариант | Плюсы | Минусы |
|---|---|---|
| **A. Отдельный OpenCode-плагин `media-plugin/`** (tool `media_digest`) | штатный интерфейс инструментов, без нового процесса/порта; агент вызывает инструмент как `bash`; легко тестировать; Telegram-плагин перестаёт знать про ffmpeg/whisper; скрипты остаются на прежних путях | нужно добавить второй плагин в конфиг локации |
| B. MCP-сервер (Python/Node) | стандартно для внешних инструментов | лишний процесс/конфиг/зависимость, для локального скрипта избыточно |
| C. Только skill + CLI | ничего не запускать | агент опять дёргает shell с путями/кавычками, нет типизированных аргументов и единой точки |

**Выбран A** (плюс README/skill-подсказка): плагин `media-plugin/` регистрирует namespace
`media` и инструмент `media_digest` с типизированными параметрами (`source` файл или URL,
`out`, `interval`, `max_frames`, `scene_threshold`, `asr`, `tinyasr_lang`,
`whisper_model`, `max_height`, `max_duration`, `max_size_mb`, `no_whisper`). Он вызывает
`scripts/video_digest.py` через `child_process.execFile` (без shell), кросс-платформенно
(выбор python: опция плагина `python` / env `MEDIA_PYTHON` / `python3` на *nix /
`python` на Windows; скрипт по умолчанию ищется относительно корня репозитория, можно
переопределить опцией `script`). Возвращает stdout + пути `digest.md`, `contact_sheet.jpg`
и содержимое дайджеста.

Совместимость: `scripts/video_digest.py` и `scripts/build_tinyasr.sh` остаются на прежних
путях и с прежними опциями; старые инструкции/скрипты продолжают работать.
Telegram-плагин в промпте теперь пишет только тип/путь/размер вложения
(`[вложение video: /path (N МБ)]`) — без shell-команды. В `examples/copilot.md` агент
научен звать `media_digest`, а если инструмента нет — скрипт вручную.

## 3. Целевая структура

```
opencode-tg-agent/
  src/                     # Telegram-плагин (только Telegram)
  media-plugin/
    package.json           # name: opencode-media-plugin, exports -> src/index.ts
    src/core.ts            # чистые функции: сборка argv, парсинг вывода
    src/index.ts           # Plugin.define: инструмент media_digest
  scripts/
    video_digest.py        # как было; кросс-платформенные venv/CLI пути
    build_tinyasr.py       # новый кросс-платформенный сборщик/загрузчик
    build_tinyasr.sh       # тонкий shim -> python build_tinyasr.py
  docs/audit-and-plan.md
  test/                    # pure/controller/video_digest/media_plugin
```

## 4. Кроссплатформенность (Linux + Windows)

- `src/config.ts`: путь архива по умолчанию — `XDG_STATE_HOME`/`~/.local/state/...` на
  *nix; `LOCALAPPDATA/opencode/tg-agent/archive.jsonl` на Windows.
- `scripts/video_digest.py`: venv python/yt-dlp — `Scripts/python.exe`,
  `Scripts/yt-dlp.exe` на Windows, `bin/...` на *nix; TinyASR CLI — `tinyasr_cli.exe` на
  Windows; запуск только через списки аргументов (без shell).
- `scripts/build_tinyasr.py`: чистый Python вместо bash/curl/gzip: скачивание через
  urllib, распаковка `gzip`, сборка `cargo build --release --features c-api`, компиляция
  CLI через `gcc`/`clang`/`cc` (на Windows — MinGW gcc; зависимости описаны в README).
  `build_tinyasr.sh` остаётся обёрткой для Linux/macOS.
- Тесты: без `which`, python-интерпретатор выбирается по платформе, `package.json`
  перечисляет тестовые файлы явно (без glob-раскрытия shell).
- README: таблица зависимостей (OpenCode V2, Node, Python, ffmpeg/ffprobe, yt-dlp,
  faster-whisper, TinyASR: cargo/rustc + C-компилятор, token), Windows-заметки.

## 5. Пробелы Telegram (приоритезированный список)

Уже есть: текст, фото/документы/видео/video_note/голосовые/audio, альбомы (склейка),
реплаи с цитатой, реакции пользователей (архив), кнопки/колбэки (permission/form/доступ),
команды, mention/reply-адресация, группы/супергруппы, сервисные события участников,
сообщения других ботов, пересылаемые сообщения как текст, форум-топики частично
(`threadId` в Origin/архиве), индикация typing на старте хода, keep-alive, доступ.

| # | Пробел | Приоритет | Усилия | Заметки |
|---|---|---|---|---|
| 1 | `edited_message`: правки не учитываются/не будят агента | Высокий | S | архивировать как событие `edited`/обновлять запись; опционально триггерить |
| 2 | Форум-топики (threads): ответы агента идут без `message_thread_id`, доступ/карточки не учитывают топик | Высокий | M | пробрасывать `message_thread_id` в sendMessage, хранить thread в access/binding при необходимости |
| 3 | Пересылки (`forward_origin`) не помечаются в промпте/архиве | Высокий | S | добавить `forwarded_from=...` в Origin/блок, важно для безопасности/контекста |
| 4 | Стикеры/анимации/GIF: не скачиваются и не передаются | Средний | S | скачивать как документ/webp/mp4, отдавать как файл/путь |
| 5 | Опросы (`poll`, `poll_answer`), викторины | Средний | S–M | архивировать вопросы/ответы, показывать агенту |
| 6 | Геолокация/контакты/venue | Средний | S | превращать в текстовую заметку/ссылку на карту, без скачивания |
| 7 | Редактирование/удаление исходящих сообщений, reply-разметка, цитаты в ответах | Средний | S–M | tools `telegram_edit/delete`, `replyTo` уже есть |
| 8 | Длинные ходы: typing не обновляется (Telegram гасит через ~5 с) | Средний | S | периодический `sendChatAction` пока ход активен |
| 9 | Исходящие альбомы/голосовые (TTS), документы >50 МБ | Средний | M | sendMediaGroup, sendVoice |
| 10 | Markdown: таблицы, цитаты, спойлеры, подчёркивание | Низкий–средний | S | расширить конвертер |
| 11 | Каналы (`channel_post`, комментарии) | Низкий | M | approval kind channel; отдельные правила addressed |
| 12 | Несколько ботов / мультиаккаунт | Низкий | M | namespace состояния по bot id / отдельные плагины |
| 13 | Inline-режим, web apps, платежи/звёзды | Низкий | L | вне сценария «сотрудник в чате» |
| 14 | Webhooks вместо long-poll | Низкий | M | нужен публичный HTTPS/secret; long-poll проще |
| 15 | Редактирование/удаление сообщений самим ботом в архиве, ретеншн архива | Низкий | S | TTL/размер, ротация |

## 6. Риски и совместимость

- Текущая установка (`~/Workplace/Assistant/.opencode/opencode.jsonc`) использует корневой
  пакет; его `id`/tools/commands/пути не меняются. В медиа-плагин добавляется отдельная
  запись `plugins`; при её отсутствии Telegram-плагин работает как раньше.
- Старые вызовы `python3 scripts/video_digest.py ...` и `bash scripts/build_tinyasr.sh`
  продолжают работать.
- Сборка TinyASR по-прежнему не вендорится (`.tools/` в `.gitignore`).

## 7. Этапы (выполнено)

1. Аудит + план (этот документ) — `2a63919`.
2. `media-plugin/`: `media_digest`, Telegram-плагин больше не вклеивает команду разбора —
   `adef3a5`.
3. Кроссплатформенные правки (`config.ts`, `video_digest.py`, `build_tinyasr.py`, тесты,
   `package.json`), README с зависимостями — `7534a36`.
4. Пробелы Telegram: edited_message, forward_origin, форум-топики (thread-aware
   send/history), стикеры/анимации, опросы/poll_answer, геолокация/контакты, каналы,
   исходящие edit/delete/альбомы/голосовые/reply-цитаты, typing на длинных ходах,
   расширенный Markdown (таблицы/цитаты/спойлеры), ретеншн архива, `namespace`.
   Остались L-пункты: webhooks, inline, web apps/платежи, полноценный мультибот в одном
   процессе (см. README «Ограничения»).
