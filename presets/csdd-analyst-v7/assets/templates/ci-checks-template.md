# Автопроверки CI

Контур выполняет эти проверки сам, и те же проверки должны стоять в CI на каждое
изменение — тогда качество требований становится свойством процесса.

Ассеты скриптов: `{{ASSETS}}`

| Проверка | Вид артефакта | Что ловит |
|---|---|---|
| `validate-csdd-json.ps1 -Kind requirements-client` | requirements-client.json | нецитируемые и не привязанные к пункту ТЗ требования |
| `validate-csdd-json.ps1 -Kind requirements` | requirements.json | отсутствие клона RQ-C, EARS, флага расхождения |
| `validate-csdd-json.ps1 -Kind conflicts` | conflicts.json | конфликт без маршрута, без вариантов и без цены |
| `validate-csdd-json.ps1 -Kind resolved` | requirements-resolved.json | статус сверки без доказательства или причины |
| `validate-csdd-json.ps1 -Kind tickets` | tickets/tickets.json | тикет без обоснования и критериев приёмки |
| `validate-csdd-json.ps1 -Kind metrics` | metrics.json | прогон без метрик |
| `check-ft-quality.ps1` | ft/FT.md | неатомарность, расплывчатость, отсутствие источника и AC |
| `check-traceability.ps1` | весь прогон | разрывы цепочки, утверждения без источника |
| `check-pins.ps1` | *.sha256 | работа не с принятой версией артефакта |

## Регресс-ворота

Изменение контура проверяется прогоном с нуля на малом ТЗ (фикстура T1) и сравнением
метрик с эталоном (`compare-run.ps1`): вердикт «совпало / улучшилось / ухудшилось» с
указанием этапа. Регресс-набор — ворота мержа для изменений ядра и плагина.
