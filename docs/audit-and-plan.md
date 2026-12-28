# Аудит и состояние opencode-tg-agent

Дата: 2026-12-28. Медиа-пайплайн (video_digest, TinyASR/whisper/yt-dlp, `.tools`) вынесен в
отдельный репозиторий [opencode-media-plugin](https://github.com/ReLLoMine/opencode-media-plugin);
здесь остаётся только Telegram-плагин.

## Границы

- `src/` — Telegram Bot API: long-poll, чат/доступ, ходы агента, архив, реакции, карточки,
  медиа-вложения из Telegram (скачивание через `getFile`), инструменты `telegram_*`,
  команда `/tg-approve`.
- Всё, что вне Telegram (ffmpeg-дайджест, ASR, загрузка по URL), — в `opencode-media-plugin`
  (инструмент `media_digest`).

## Пробелы Telegram: статус

Реализовано:
- текст/caption, фото, документы, видео, video_note, голосовые, audio, стикеры, анимации/GIF;
- альбомы (склейка media group), реакции (`message_reaction` в архив), сервисные события
  участников (`member_joined`/`member_left`), опросы/викторины (`poll`, `poll_answer`),
  геолокация/venue/контакты;
- `edited_message`/`edited_channel_post` (архив `edit` + пробуждение агента);
- `forward_origin` (`forwarded_from`), пересылки;
- форум-топики: `thread_id` в промпте/архиве, `message_thread_id` в исходящих,
  `thread`-фильтр в истории/поиске;
- каналы (`channel_post`) для одобренных чатов-kind `channel`;
- исходящие: `telegram_send` (Markdown, replyTo/quote/thread), `telegram_send_file`
  (фото/документ/voice/альбом), `telegram_edit`, `telegram_delete`, `telegram_pin`/`unpin`,
  `telegram_forward`, `telegram_ask` (inline-кнопки, one-time token, single/multiple,
  timeout), typing на длинных ходах;
- история/поиск: фильтры `from`/`since`/`until`/`sort`/`limit`, обрезка вывода ~4000 с
  `…ещё N`, `telegram_since` (курсор в KV) и `telegram_context` (окно + цитата);
- `telegram_status`, `telegram_commands`, read-only `telegram_api`, единый контракт ошибок
  (`code`/`description`/`retry_after`/`migrate_to_chat_id`/`hint`);
- сеть: retry/backoff (`429` retry_after, `5xx`/network), token-bucket пейсинг (1/сек чат,
  20/мин группа, 30/сек глобально), таймаут write не ретраится;
- дебаунс входящих (`messageDebounceMs`, кроме команд/форм/media group) и настраиваемые
  статус-реакции (`reactions.working/queued/error`, `passReactionEmoji`);
- стикеры/паки (`telegram_stickers`, `telegram_sticker`, `telegram_sticker_preview` с
  атласом), миграция группы в супергруппу (service-сообщение + retry по ошибке send);
- TTS `telegram_tts`: локально в `~/Workplace/Assistant/.tools/tts/` установлены piper 1.9.3
  (ru-модели irina/denis/natasha) и espeak-ng 1.52 (fallback); опции voice/character/persona,
  rate/speed, pitch/formant/resonance (rubberband/asetrate/EQ), length_scale/noise_scale/noise_w/
  sentence_silence, espeak_pitch/espeak_range/ssml → ffmpeg ogg/opus → sendVoice;
- Markdown: таблицы → `<pre>`, цитаты → `<blockquote>`, спойлеры, strikethrough;
- ретеншн архива (`archiveMaxBytes`/`archiveRetentionDays`), `namespace` для инстансов;
- кроссплатформенные относительные пути от каталога проекта (`mediaDir`, `archiveFile`).

Осталось (L / инфраструктура):
- **webhook-транспорт — future, не реализован**: нужен публичный HTTPS-эндпоинт + secret,
  HTTP-роут рядом с OpenCode V2, `setWebhook`, дедупликация `update_id`/очередь вместо
  offset, согласование с lease/reload и fallback на polling; для одного пилотного инстанса
  long-poll с лизой/ретраями/пейсингом достаточно (подробнее — README, раздел Webhook);
- inline-режим, web apps, платежи/звёзды;
- полноценный мультибот в одном процессе (`namespace` + отдельные инстансы — частичное решение);
- редактирование/удаление старых записей архива (сейчас edit — отдельные события).
