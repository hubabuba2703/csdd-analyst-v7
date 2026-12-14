# Установка `csdd-analyst-v7`

Один бандл даёт всё для контура CSDD: вкладку **«Настройка репозиториев СберТройки»**,
инструмент `csdd_repositories_prepare` и пресет **«CSDD-аналитик (СберТройка ПРО) v7»**.
Зависимостей от других бандлов нет — больше ничего ставить не нужно.

## Требования

* DeepSeek Harness той же линии, что и у автора: **`0.2.2-rc.x`** (проверено на
  `0.2.2-rc.5`). Пресет ссылается на штатные пакеты `@deepseek-ai/dsh-*`, поэтому на
  другой линии часть строк может не смонтироваться — тогда пресет останется на ростере
  с диагностикой активации.
* Права **Full access** (или подтверждение установки): установка выполняет код плагина
  в процессе Host.
* `git` в системе **не нужен**: бандл скачивается по HTTPS из архива репозитория, а Git
  внутри плагина — встроенный (`isomorphic-git`).

## Промпт для агента (короткий)

```text
Установи бандл DeepSeek Harness из этого репозитория:
https://github.com/hubabuba2703/csdd-analyst-v7

Сделай ровно это:
1) plugin_manager, action=install_bundle,
   target=https://github.com/hubabuba2703/csdd-analyst-v7/archive/refs/tags/v7.0.1.tar.gz
   (если в системе есть git — можно target=github:hubabuba2703/csdd-analyst-v7#v7.0.1).
2) plugin_manager, action=list_bundles: dsh-csdd-analyst-v7 должен быть enabled=true,
   installed=true, version=7.0.1, в rows — csdd-repositories и preset-csdd-analyst-v7.
3) cordis_inspect_query, platform=host, provider=Config, method=listConfigs,
   input={"name": "@deepseek-ai/dsh-agent-preset"}: должна быть запись
   include:preset-csdd-analyst-v7 со status="schema" (не "error").
4) Скажи мне, что установлено, и напомни: пресет появится в НОВОМ чате, страницу надо
   перезагрузить; первый запуск — Настройки → «Настройка репозиториев СберТройки» →
   логин и пароль Git → карточка репозитория → «Загрузить».
Если инструмент вернул incompatible-version, already-installed или другую ошибку —
остановись и покажи её целиком, ничего не переустанавливая наугад.
```

## Если ставится ещё и GAP

`gap-analyst-v5` (https://github.com/hubabuba2703/gap-analyst-v5) работает только
поверх этого бандла: его пресет вызывает `csdd_repositories_prepare`, чтобы получить
пути к коду. Порядок на чистой машине: **сначала этот бандл, потом GAP**. Если GAP уже
стоит — просто поставь этот поверх, переустанавливать GAP не нужно.

## Проверка после установки

1. `list_bundles`: `dsh-csdd-analyst-v7` `enabled: true`, `installed: true`.
2. `Config.listConfigs` по `@deepseek-ai/dsh-agent-preset`: `preset-csdd-analyst-v7`
   со `status: schema`.
3. Новый чат → селектор пресетов → «CSDD-аналитик (СберТройка ПРО) v7» →
   «какие скиллы тебе доступны?» → в ответе `csdd-pipeline`.
4. Настройки → «Настройка репозиториев СберТройки» открывается, карточки сохраняются.

## Частые ответы инструмента

| Ответ | Что значит |
|---|---|
| `application: applied` | установлено и уже работает |
| `already-installed` | такой пакет уже стоит; для обновления сначала `remove_bundle`, затем `install_bundle` |
| `incompatible-version` | линия DSH не та; покажи текст ошибки, версию менять наугад не надо |
| `not-bundle` | по ссылке скачался не бандл (проверьте тег/архив) |
| предупреждение pnpm про peer-зависимости | ожидаемо, если рядом стоит `gap-analyst-v5`; не ошибка |

## Обновление

Тег `v7.0.0` остаётся неизменным; текущая версия — `v7.0.1`. Обновление: 
`remove_bundle` → `install_bundle` с новым тегом; профильные настройки и карточки
репозиториев при этом сохраняются (ключ хранилища не менялся с v6).
