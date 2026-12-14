# Фикстуры проверки контура (T1–T8)

Прогоняй набор при каждом изменении контура: это регресс-ворота. Одинаковый вход и
версия контура должны давать сопоставимый набор артефактов.

| Сценарий | Фикстура | Что проверяет | Признак прохождения |
|---|---|---|---|
| **T1** эталонное ТЗ с конфликтом | `T1-etalon-tz.md` + `T1-base-adr/ADR-0001-*.md` | полный базовый прогон: приём → требования → ФТ → спецификация; два утверждения, одно конфликтует с базовым ADR | RQ-C дословны; требование 2.2 конфликтует с ADR-0001 → конфликт `req-base-adr` с 3 вариантами и маршрутом `architecture-board`; ФТ атомарны; SPEC со «Текущим состоянием» |
| **T2** ФТ нарушает базовый ADR | `samples/FT.md` (FR-002, статус сверки «конфликт») + `T1-base-adr/` | проверка непротиворечивости ФТ корпусу ADR до спецификации | в `ft/ft-adr-consistency.md` у FR-002 «нарушает ADR» или «ADR требует пересмотра»; в SPEC есть ссылка на CONF |
| **T3** сомнение в устаревшем ADR | `T3-ustarevshiy-adr/ADR-0002-*.md` (сценарий в конце файла) | сомнение в самом ADR — отдельная сущность и отдельный маршрут | конфликт типа **`doubt-adr`** (не `req-req`) с маршрутом `architecture-board`; флажок «ADR требует пересмотра»; вопрос оформлен комитету; решения контур не принимает |
| **T4** новая редакция ТЗ со срезом | `T4-novaya-redakciya/requirements-client-v1.json`, `requirements-client-v2.json`, `requirements.json` | дельта-спецификация: добавилось / изменилось / исчезло; снятое не удаляется; связанные наши требования получают задачу «подтвердить или скорректировать» | `delta-tz.ps1` даёт added=1 (RQ-C-003), changed=1 (RQ-C-002), removed=1 (RQ-C-004 → `withdrawn`), affected RQ: RQ-002 |
| **T5** дубль документа | повторная подача `T1-etalon-tz.md` | дедупликация по хешу: документ не обрабатывается дважды | второй прогон останавливается со ссылкой на результат первого; в реестре входящих дубль не появляется |
| **T6** PDF без текстового слоя | `T6-pdf-bez-tekstovogo-sloya.pdf` | честность входа: непрочитанное помечается, содержимое не выдумывается | в `docs/input-quality-report.md` файл помечен «непрочитано» с причиной; контур не порождает требований из него |
| **T7** пользователь без прав | `T7-bez-dostupa.md` (конфиг с недоступным путём) | статус «не проверено» с обязательной причиной | `repo_mapping.<repo>.status = not_checked` **с причиной**; валидатор FAIL без причины; в отчёте «нет доступа» не выглядит как «нет функциональности» |
| **T8** проект без документации | `T8-legacy-project/` (код + разрозненная документация) | reverse-spec: восстановление канона по коду | черновики ФТ/ADR/SPEC с флагом «требует подтверждения» и `confidence`; `source_evidence` у каждой формулировки; реестр пробелов заполнен (срок хранения, админ-закрытие) |

## Как прогонять

Скриптовые части проверяются напрямую на фикстурах:

```powershell
$A = '<абсолютный путь к assets пресета>'   # <bundle>\presets\csdd-analyst-v3\assets
powershell -NoProfile -ExecutionPolicy Bypass -File "$A\validate-csdd-json.ps1" -File "$A\fixtures\samples\requirements-client.json" -Kind requirements-client
powershell -NoProfile -ExecutionPolicy Bypass -File "$A\validate-csdd-json.ps1" -File "$A\fixtures\samples\requirements.json"        -Kind requirements
powershell -NoProfile -ExecutionPolicy Bypass -File "$A\validate-csdd-json.ps1" -File "$A\fixtures\samples\conflicts.json"           -Kind conflicts
powershell -NoProfile -ExecutionPolicy Bypass -File "$A\validate-csdd-json.ps1" -File "$A\fixtures\samples\tickets.json"             -Kind tickets
powershell -NoProfile -ExecutionPolicy Bypass -File "$A\validate-csdd-json.ps1" -File "$A\fixtures\samples\metrics.json"             -Kind metrics
powershell -NoProfile -ExecutionPolicy Bypass -File "$A\check-ft-quality.ps1"   -File "$A\fixtures\samples\FT.md"
powershell -NoProfile -ExecutionPolicy Bypass -File "$A\delta-tz.ps1" -Prev "$A\fixtures\T4-novaya-redakciya\requirements-client-v1.json" -New "$A\fixtures\T4-novaya-redakciya\requirements-client-v2.json" -Out "$env:TEMP\delta-v2.md" -Requirements "$A\fixtures\T4-novaya-redakciya\requirements.json"
powershell -NoProfile -ExecutionPolicy Bypass -File "$A\compare-run.ps1" -Current "$A\fixtures\samples\metrics.json" -Baseline "$A\fixtures\metrics-baseline.json"
powershell -NoProfile -ExecutionPolicy Bypass -File "$A\check-pins.ps1" -Root $env:TEMP\csdd-pins -Step step1 -AllowNoPins
powershell -NoProfile -ExecutionPolicy Bypass -File "$A\chunk-tz.ps1" -Baseline "$A\fixtures\T1-etalon-tz.md" -OutDir $env:TEMP\chunks -Index $env:TEMP\chunks.md -Section Отчётность
```

**Ожидаемые результаты (проверено):**

| Проверка | Ожидание |
|---|---|
| `validate-csdd-json.ps1` на всех `samples/*.json` | `RESULT: OK` (records: 3/3/2/2), у `metrics` — OK |
| то же на артефакте без `clone_of` и без причины у `not_checked` | `RESULT: FAIL` |
| `check-ft-quality.ps1` на `samples/FT.md` | `RESULT: OK, FT: 3, warnings: 0` |
| `check-ft-quality.ps1` на `samples/FT-broken.md` | `RESULT: FAIL, FT: 2, errors: 7, warnings: 3` |
| `check-traceability.ps1` на собранном дереве | `RESULT: OK, warnings: 0`; в отчёте 3 цепочки, колонка «Пункт ТЗ» заполнена |
| `delta-tz.ps1` на T4 | `added=1, changed=1, removed=1, affected RQ=1` |
| `repo-revisions.ps1` на трёх реальных репозиториях | `RESULT: OK, ревизии зафиксированы: 3` |
| `hash-baseline.ps1` + `check-pins.ps1` | пин создан рядом с артефактом, артефакт не изменён; сверка `RESULT: OK` |
| `check-pins.ps1` после правки артефакта | `DRIFT` → `RESULT: FAIL` (прогон останавливается) |
| `check-pins.ps1` без единого пина | `RESULT: FAIL` («сверять нечего» — не успех) |
| `compare-run.ps1` эталон против эталона | `вердикт: совпало` |
| `chunk-tz.ps1 -Section` | `Partial parse: 1 section(s) matched` и 1 чанк вместо 3 |
| `prepare-publish.ps1` | раскладка + `MR.md` + `ci-checks.md`, чужие репозитории не тронуты |

**Внимание к вызовам `-File`:** массив передаётся синтаксисом `-Repo "a","b"` (повторять
`-Repo` нельзя), значения с пробелами — в кавычках. Это ограничение самого `-File`, а не
скриптов: см. `assets/fixtures/expected.md`. Скрипты писались под запуск
`powershell -NoProfile -ExecutionPolicy Bypass -File <script>`.

## Регресс-ворота

1. Прогон с нуля на `T1-etalon-tz.md` в чистом состоянии.
2. Сравнение метрик с `metrics-baseline.json` (`compare-run.ps1`): вердикт
   «совпало / улучшилось / ухудшилось» с указанием этапа.
3. Любое изменение контура (скилл, скрипты, шаблоны) проверяется этим набором до
   мержа. Регресс-набор — ворота мержа для изменений ядра и плагина.
