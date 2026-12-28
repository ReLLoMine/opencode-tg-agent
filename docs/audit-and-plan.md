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
  (фото/документ/voice/альбом), `telegram_edit`, `telegram_delete`, typing на длинных ходах;
- Markdown: таблицы → `<pre>`, цитаты → `<blockquote>`, спойлеры, strikethrough;
- ретеншн архива (`archiveMaxBytes`/`archiveRetentionDays`), `namespace` для инстансов;
- кроссплатформенные относительные пути от каталога проекта (`mediaDir`, `archiveFile`).

Осталось (L / инфраструктура):
- webhook-транспорт вместо long-poll (публичный HTTPS + secret);
- inline-режим, web apps, платежи/звёзды;
- полноценный мультибот в одном процессе (`namespace` + отдельные инстансы — частичное решение);
- редактирование/удаление старых записей архива (сейчас edit — отдельные события), TTS для voice.
