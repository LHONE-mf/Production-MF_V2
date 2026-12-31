# C0 — прослеживаемость правил №1–83

**Статус документа: ПРОЕКТ — НА ТЕХНИЧЕСКОЙ ПРИЁМКЕ.**

[Правила №1–83](01_BUSINESS_LOGIC_APPROVED_1-83.md) — утверждённая бизнес-логика. [A1–A8](05_DECISION_LOG.md) и [C0.1–C0.10](10_C0_TECHNICAL_DESIGN_DECISIONS.md) — утверждённые решения. Формулировки столбца «Правило» взяты из §31 бизнес-логики, применение уточняют §§1–29. Связи с [моделью](20_C0_DATA_MODEL.md), [API](22_C0_OPENAPI.yaml) и [проверками T01–T19](25_C0_ACCEPTANCE_AND_DELIVERY.md) проходят техническую приёмку.

**[НЕ ДЕТАЛИЗИРОВАНО]** Для №8, 13–19, 22–26, 32, 48–68, 76, 79, 82–83 конкретные рецептуры, нормы, допуски, частота/методы проб, грейды и N:P, форматы приборов и печатных форм определяются по §32 и версиям требований. Согласованные количества проб, один проход, роли, обязательность контроля и правила идентификации сохраняются. Числа в синтетических сценариях служат тестовыми данными.

| № | Правило | Применимое A | C0 | Модель или API | Проверка |
|---:|---|---|---|---|---|
| 1 | Допуск изолированного повреждённого — ОТК либо начальник в рамках критериев | A4.8, A6.1 | C0.5–C0.6 | quality_decisions, quality_holds, stock_movements | T07 |
| 2 | Отрицательное ОТК нельзя отменить без повторного контроля | A4.8, A6.1 | C0.5–C0.6 | quality_decisions, quality_holds, stock_movements | T07 |
| 3 | Доработка по разрешению ОТК/начальника, затем повторный контроль | A4.8, A6.1 | C0.5–C0.6 | quality_decisions, quality_holds, stock_movements | T07 |
| 4 | Брак и списание — разные события; списание утверждает ОТК/начальник | A4.8, A6.1 | C0.5–C0.6 | quality_decisions, quality_holds, stock_movements | T07 |
| 5 | Утверждённое списание немедленно уменьшает физический учётный остаток | A4.8, A6.1 | C0.5–C0.6 | quality_decisions, quality_holds, stock_movements | T07 |
| 6 | После списания достаточно журнала, отдельный учёт отходов не нужен | A4.8, A6.1 | C0.5–C0.6 | quality_decisions, quality_holds, stock_movements | T07 |
| 7 | Уточнено: неполный личный черновик ПЗ **можно** сохранять | A4.1–A4.2 | C0.4, C0.9 | production_order_drafts, /production-orders/drafts | T12 |
| 8 | Полнота применимых технологических параметров нужна к согласованию/утверждению, не к сохранению черновика | A4.1–A4.2 | C0.4, C0.9 | production_order_drafts, /production-orders/drafts | T12 |
| 9 | Черновик начальника приватен, локален и резервно синхронизируется, не резервирует материалы | A4.1–A4.2 | C0.4, C0.9 | production_order_drafts, /production-orders/drafts | T12 |
| 10 | Новая номенклатура может создаваться в контексте ПЗ | A2.1–A2.2, A4.1 | C0.4–C0.5 | items, production_orders | T12 |
| 11 | Новая номенклатура публикуется только после утверждения ПЗ | A2.1–A2.2, A4.1 | C0.4–C0.5 | items, production_orders | T12 |
| 12 | Артикул создаётся автоматически, начальник вправе изменить, уникальность проверяется; начальник один | A2.1–A2.2, A4.1 | C0.4–C0.5 | items, production_orders | T12 |
| 13 | Начальник и технолог редактируют все параметры ПЗ и техкарт | A4.3, A6.3–A6.4 | C0.4, C0.8 | tech_card_versions, production_order_versions, operation_version_acknowledgements | T12 |
| 14 | Изменения ПЗ могут оставаться в ПЗ либо выпускать новую версию карты | A4.3, A6.3–A6.4 | C0.4, C0.8 | tech_card_versions, production_order_versions, operation_version_acknowledgements | T12 |
| 15 | Новая версия карты сперва черновая, утвердить могут начальник/технолог | A4.3, A6.3–A6.4 | C0.4, C0.8 | tech_card_versions, production_order_versions, operation_version_acknowledgements | T12 |
| 16 | В новых ПЗ выбираются утверждённые неотозванные версии карт | A4.3, A6.3–A6.4 | C0.4, C0.8 | tech_card_versions, production_order_versions, operation_version_acknowledgements | T12 |
| 17 | Отзыв карты запрещает новые ПЗ; по действующим ПЗ требуется решение | A4.3, A6.3–A6.4 | C0.4, C0.8 | tech_card_versions, production_order_versions, operation_version_acknowledgements | T12 |
| 18 | При критической ошибке безопасная остановка, при некритической можно окончить цикл по решению | A4.3, A6.3–A6.4 | C0.4, C0.8 | tech_card_versions, production_order_versions, operation_version_acknowledgements | T12 |
| 19 | Критичность ошибки карты устанавливает начальник/технолог с обоснованием | A4.3, A6.3–A6.4 | C0.4, C0.8 | tech_card_versions, production_order_versions, operation_version_acknowledgements | T12 |
| 20 | По критической ошибке изолируется потенциально затронутая продукция по генеалогии | A4.8, A6.3 | C0.5–C0.6 | lot_genealogy, quality_holds, quality_program_versions, quality_checks | T07 |
| 21 | Снятие изоляции — ОТК/начальник после подтверждения годности, возможно частично | A4.8, A6.3 | C0.5–C0.6 | lot_genealogy, quality_holds, quality_program_versions, quality_checks | T07 |
| 22 | Повторный контроль — сплошной либо допустимый обоснованный выборочный | A4.8, A6.3 | C0.5–C0.6 | lot_genealogy, quality_holds, quality_program_versions, quality_checks | T07 |
| 23 | Программу контроля утверждает ОТК/начальник, технолог готовит/редактирует | A4.8, A6.3 | C0.5–C0.6 | lot_genealogy, quality_holds, quality_program_versions, quality_checks | T07 |
| 24 | Неудовлетворительный повторный контроль сохраняет изоляцию | A4.8, A6.3 | C0.5–C0.6 | lot_genealogy, quality_holds, quality_program_versions, quality_checks | T07 |
| 25 | Нет общего ограничения числа повторных проверок, всё документируется | A4.8, A6.3 | C0.5–C0.6 | lot_genealogy, quality_holds, quality_program_versions, quality_checks | T07 |
| 26 | Повторные измерения проводят ОТК либо назначенные операторы | A4.8, A6.3 | C0.5–C0.6 | lot_genealogy, quality_holds, quality_program_versions, quality_checks | T07 |
| 27 | Ошибки измерений до утверждения правит автор, после — с разрешением ОТК/начальника | A4.5, A6.3 | C0.4, C0.6 | measurements, measurement_corrections, quality_holds | T07, T12 |
| 28 | Результаты фиксируются при закрытии операции мастером/начальником | A4.5, A6.3 | C0.4, C0.6 | GET /operations/{operationId}/measurements, GET /production-orders/{orderId}/versions/{versionId}/closed-mixes, measurements, measurement_corrections, quality_holds | T07, T12 |
| 29 | Исправление закрытой операции — отдельная запись, без повторного открытия | A4.5, A6.3 | C0.4, C0.6 | measurements, measurement_corrections, quality_holds | T07, T12 |
| 30 | Если исправление выявляет риск качества, затронутая продукция изолируется | A4.5, A6.3 | C0.4, C0.6 | measurements, measurement_corrections, quality_holds | T07, T12 |
| 31 | Обычные операции офлайн, критические после актуальной проверки | A3.4, A3.12, A5.20, A6.5 | C0.4, C0.7–C0.9 | /operations/{operationId}/critical-start, start_authorizations | T03, T04 |
| 32 | Критичность — обязательные системные ограничения плюс дополнительные из карты/ПЗ | A3.4, A3.12, A5.20, A6.5 | C0.4, C0.7–C0.9 | /operations/{operationId}/critical-start, start_authorizations | T03, T04 |
| 33 | Критическую операцию запускают лишь с актуальной онлайн-проверкой сервера | A3.4, A3.12, A5.20, A6.5 | C0.4, C0.7–C0.9 | /operations/{operationId}/critical-start, start_authorizations | T03, T04 |
| 34 | Уже разрешённую критическую операцию можно закончить офлайн | A3.4, A3.12, A5.20, A6.5 | C0.4, C0.7–C0.9 | /operations/{operationId}/critical-start, start_authorizations | T03, T04 |
| 35 | Офлайн завершение только разрешённого объёма; увеличение требует онлайн | A3.4, A3.12, A5.20, A6.5 | C0.4, C0.7–C0.9 | /operations/{operationId}/critical-start, start_authorizations | T03, T04 |
| 36 | Сервер резервирует материалы; резерв не равен физическому расходу | A5.12, A6.1, A6.5 | C0.5, C0.8 | reservations, stock_movements, reserve_reconciled, reserve_released | T02, T03, T14 |
| 37 | Резерв не снимается автоматически по времени | A5.12, A6.1, A6.5 | C0.5, C0.8 | reservations, stock_movements, reserve_reconciled, reserve_released | T02, T03, T14 |
| 38 | Ручная отмена резерва только после документальной сверки расхода/остатка | A5.12, A6.1, A6.5 | C0.5, C0.8 | reservations, stock_movements, reserve_reconciled, reserve_released | T02, T03, T14 |
| 39 | Сверку подтверждает мастер/начальник, спорный резерв окончательно освобождает начальник | A5.12, A6.1, A6.5 | C0.5, C0.8 | reservations, stock_movements, reserve_reconciled, reserve_released | T02, T03, T14 |
| 40 | Конфликт поздней синхронизации решает начальник, исходные записи сохраняются | A6.2, A6.8–A6.10 | C0.2, C0.5, C0.7 | sync_conflicts, conflict_reviews, stock_slice_blocks | T14 |
| 41 | Если риск качества/генеалогии — изоляция; если лишь учётная ошибка — учётная корректировка | A6.2, A6.8–A6.10 | C0.2, C0.5, C0.7 | sync_conflicts, conflict_reviews, stock_slice_blocks | T14 |
| 42 | Только начальник официально признаёт расхождение исключительно учётным | A6.2, A6.8–A6.10 | C0.2, C0.5, C0.7 | sync_conflicts, conflict_reviews, stock_slice_blocks | T14 |
| 43 | Объём доказательств зависит от характера ошибки; физическая сверка при неопределённости | A6.2, A6.8–A6.10 | C0.2, C0.5, C0.7 | sync_conflicts, conflict_reviews, stock_slice_blocks | T14 |
| 44 | Единая карточка расследования с доказательствами, выводом и решением | A6.2, A6.8–A6.10 | C0.2, C0.5, C0.7 | sync_conflicts, conflict_reviews, stock_slice_blocks | T14 |
| 45 | Система рассчитывает корректировку, применяет после подтверждения начальником | A6.2, A6.8–A6.10 | C0.2, C0.5, C0.7 | sync_conflicts, conflict_reviews, stock_slice_blocks | T14 |
| 46 | Подтверждённое доступное количество автоматически разблокируется при отсутствии других блокировок | A6.2, A6.8–A6.10 | C0.2, C0.5, C0.7 | sync_conflicts, conflict_reviews, stock_slice_blocks | T14 |
| 47 | Новые существенные данные после закрытого конфликта порождают связанный новый конфликт | A6.2, A6.8–A6.10 | C0.2, C0.5, C0.7 | sync_conflicts, conflict_reviews, stock_slice_blocks | T14 |
| 48 | **Новая редакция:** предварительное планирование замесов, мастер/начальник могут добавлять замесы без изменения требований | A4.3–A4.5, A6.1 | C0.3–C0.6 | /operations/{operationId}/measurements, measurements, operations, operation_result, material_consumed, stock_movements | T15, T18 |
| 49 | Авторасчёт потребности с остатками комнаты; оператор обязательно указывает фактические остатки после операции и потери | A4.3–A4.5, A6.1 | C0.3–C0.5 | GET /operations/{operationId}/mixing-inputs, POST /operations/{operationId}/mixing-inputs/preview, POST /operations/{operationId}/mixing-inputs/consume, operations, operation_result, material_consumed, stock_movements | T02, T03, T15, T18 |
| 50 | Просеивание/сушка и подготовка материала регистрируются внутри замеса | A4.3–A4.5, A6.1 | C0.3–C0.5 | operations, operation_result, material_consumed, stock_movements | T15, T18 |
| 51 | **Вариант В:** отдельная полная подтверждённая запись настроек для каждого участка нанесения | A4.3, A4.5, A6.3 | C0.4–C0.6 | operations, measurements, quality_checks, stock_movements | T18 |
| 52 | На каждом участке 1–3 образца по ширине (лево/центр/право), все измерения сохраняются | A4.3, A4.5, A6.3 | C0.4–C0.6 | operations, measurements, quality_checks, stock_movements | T18 |
| 53 | Каландрирование **одним проходом** | A4.3, A4.5, A6.3 | C0.4–C0.6 | operations, measurements, quality_checks, stock_movements | T18 |
| 54 | После каландра 1–3 измерения толщины по ширине, возможны дополнительные серии | A4.3, A4.5, A6.3 | C0.4–C0.6 | operations, measurements, quality_checks, stock_movements | T18 |
| 55 | Рулон передают целиком, учитывают количество электродов и технологические обрезки, остаток при необходимости возвращают отдельно | A4.3, A4.5, A6.3 | C0.4–C0.6 | operations, measurements, quality_checks, stock_movements | T18 |
| 56 | Цилиндрические: листы→полосы; призматические: штамповка; этапы внутри одной операции | A4.3, A4.5, A6.3 | C0.4–C0.6 | operations, measurements, quality_checks, stock_movements | T18 |
| 57 | Сортировка агрегированно по визуальному контролю, толщине и массе; ниже/выше диапазона массы — брак | A4.3, A4.5, A6.3 | C0.4–C0.6 | operations, measurements, quality_checks, stock_movements | T18 |
| 58 | Единая партия электродов, контейнеры по грейдам/годности с количеством и местом | A4.3, A4.8, A6.1 | C0.3–C0.6 | handling_units, lot_genealogy, production_order_versions | T18 |
| 59 | Совместимость катодных и анодных грейдов обязательна в карте/ПЗ с учётом N:P | A4.3, A4.8, A6.1 | C0.3–C0.6 | handling_units, lot_genealogy, production_order_versions | T18 |
| 60 | В одном ПЗ разрешены несколько совместимых пар грейдов с раздельными количествами | A4.3, A4.8, A6.1 | C0.3–C0.6 | handling_units, lot_genealogy, production_order_versions | T18 |
| 61 | Призматические/pouch идентифицируются индивидуально; цилиндрические — группами по замесам | A4.3, A4.10, A5.9–A5.10 | C0.3–C0.7 | operation_objects, measurements, event_files, file_attachments | T13, T18 |
| 62 | Электролит: призматические/pouch поэлементно, цилиндрические суммарно по группе | A4.3, A4.10, A5.9–A5.10 | C0.3–C0.7 | operation_objects, measurements, event_files, file_attachments | T13, T18 |
| 63 | Герметизация: параметры на группу одинаковых настроек, результаты с детализацией по формату | A4.3, A4.10, A5.9–A5.10 | C0.3–C0.7 | operation_objects, measurements, event_files, file_attachments | T13, T18 |
| 64 | Formation: импорт файлов с ручным вводом как резервом и хранением исходных файлов | A4.3, A4.10, A5.9–A5.10 | C0.3–C0.7 | operation_objects, measurements, event_files, file_attachments | T13, T18 |
| 65 | Aging: условия, длительность и контрольные измерения по карте/ПЗ | A4.3, A4.10, A5.9–A5.10 | C0.3–C0.7 | operation_objects, measurements, event_files, file_attachments | T13, T18 |
| 66 | **Вариант В:** обязательное положительное финальное заключение ОТК для готовых изделий | A4.8, A6.1 | C0.5–C0.6 | quality_reports, quality_decisions, final_release | T07, T15 |
| 67 | Готовая продукция учитывается по упаковкам/контейнерам, номера или группа внутри | A4.6, A6.1, A6.6 | C0.5–C0.6 | handling_units, handling_unit_contents, stock_movements, transfer_receipts | T06, T18 |
| 68 | Выдача готовой продукции целыми упаковками или частично | A4.6, A6.1, A6.6 | C0.5–C0.6 | handling_units, handling_unit_contents, stock_movements, transfer_receipts | T06, T18 |
| 69 | ПЗ завершает начальник, допускается завершение с недовыпуском | A4.1, A6.3 | C0.4, C0.8 | production_orders, /production-orders/{orderId}/decision | T12, T19 |
| 70 | Новое ПЗ из карты или копированием прежнего без копирования фактических данных | A4.1, A6.3 | C0.4, C0.8 | production_orders, /production-orders/{orderId}/decision | T12, T19 |
| 71 | Приоритеты ПЗ + ручное управление очередью мастером | A4.4–A4.5, A5.8 | C0.3–C0.4, C0.8 | operations, operation_assignments, operation_problem_reported, operation_closed | T12, T19 |
| 72 | **Выбор и календарь оборудования пока не нужны** | A4.4–A4.5, A5.8 | C0.3–C0.4, C0.8 | operations, operation_assignments, operation_problem_reported, operation_closed | T12, T19 |
| 73 | Список ПЗ и ход работ по стадиям с автоматическими статусами | A4.4–A4.5, A5.8 | C0.3–C0.4, C0.8 | operations, operation_assignments, operation_problem_reported, operation_closed | T12, T19 |
| 74 | Сообщение о проблеме оператором, уведомление мастера/начальника | A4.4–A4.5, A5.8 | C0.3–C0.4, C0.8 | operations, operation_assignments, operation_problem_reported, operation_closed | T12, T19 |
| 75 | Смена исполнителя без акта; комментарий предыдущего оператора необязателен | A4.4–A4.5, A5.8 | C0.3–C0.4, C0.8 | operations, operation_assignments, operation_problem_reported, operation_closed | T12, T19 |
| 76 | Проверка полноты обязательных данных перед закрытием операции | A4.4–A4.5, A5.8 | C0.3–C0.4, C0.8 | operations, operation_assignments, operation_problem_reported, operation_closed | T12, T19 |
| 77 | QR-идентификация с ручным поиском как резервом | A5.5, A6.7 | C0.5, C0.8 | transfers, /transfers | T06, T19 |
| 78 | Автоматические дневные сводки и экспорт в Excel | A4.5, A4.8, A4.10 | C0.6, C0.8 | server_events, stock_movements, quality_reports, final_release | T19 |
| 79 | Автоматический паспорт качества после ОТК, просмотр/PDF/печать | A4.5, A4.8, A4.10 | C0.6, C0.8 | server_events, stock_movements, quality_reports, final_release | T19 |
| 80 | Единый поиск и двунаправленная история происхождения | A4.1, A6.1 | C0.5, C0.8 | lot_genealogy, /inventory/lots/{lotId}/genealogy | T15, T19 |
| 81 | Незавершённый/готовый полуфабрикат числится на изготовившем участке до передачи; место внутри комнаты не требуется | A4.6–A4.7 | C0.5 | stock_positions, locations, transfers | T06, T15 |
| 82 | Подбор имеющихся подходящих полуфабрикатов с выбором начальником, без резерва в черновике | A4.1–A4.3, A4.7 | C0.3–C0.5 | production_order_drafts, stock_positions, operation_dependencies | T12, T19 |
| 83 | Автоматически **предложенный** маршрут с учётом наличия, подтверждаемый начальником | A4.1–A4.3, A4.7 | C0.3–C0.5 | production_order_drafts, stock_positions, operation_dependencies | T12, T19 |

## Сквозные инфраструктурные условия

| Решение | Контракт и доказательство |
|---|---|
| A1, A5.21–A5.22 | [Доступ и сеть](24_C0_ACCESS_AND_SECURITY.md), T10. |
| A2.1–A2.3, A3.1–A3.13 | [Матрица ролей, сессии и допуск](24_C0_ACCESS_AND_SECURITY.md), T04–T05, T12, T16. |
| A4.1–A4.10 | [Модель видимости, остатка и истории](20_C0_DATA_MODEL.md), T05–T07, T12–T15. |
| A5.1–A5.20, A6.1–A6.10 | [События, курсоры, конфликты](23_C0_EVENT_SYNC_PROTOCOL.md), T01–T07, T12–T15. |
| A7.1–A7.7 | [Модель Android](20_C0_DATA_MODEL.md), [приёмка и восстановление](25_C0_ACCEPTANCE_AND_DELIVERY.md), T01, T05, T08–T09, T13, T16. |
| A8.1–A8.5 | [Границы и разрешения](25_C0_ACCEPTANCE_AND_DELIVERY.md), T08–T11, T15, T17. |

## Входной контроль C2.1.3

Уточнение источника входных требований в §9, связанные проверки T01, T02, T04, T07, T09, T12–T14 и решения A3–A6. Версия перечня, зафиксированный случай, акт, самостоятельное заключение, блокировка и оригинал прослеживаются по идентификаторам материала, партии и физического действия. [C2.1.3.1–3](35_C2_1_3_INCOMING_QA_AND_INTEGRATION.md) · [Сценарии приёмки](25_C0_ACCEPTANCE_AND_DELIVERY.md#сценарии-c213).

## Производственные задания C2.1.5

| Контракт | Реализация и проверка |
| --- | --- |
| №48, 69–71, A4, C2.1.5.1–2 | `production-orders` и личный поток черновиков. Интеграционные тесты сверяют приватность и изоляцию организации, три источника, роль утверждения, возврат, повтор, предложения версии и отзыв карты. |
| №82–83, A4, C2.1.5.3 | Снимок стадии, критериев, рецептуры и замесов, публикация в одной транзакции. Проверяются точные количества, конфликт SKU и нулевой складской эффект. Подбор выпущенных полуфабрикатов требует происхождения, качества и совместимости из последующих срезов. |
| A5–A7, E16 | Signed v1/v3, Room, outbox, серверная команда и восстановление исходников. Проверки включают смешанные версии, исходное авторство, другую установку, повтор и несовместимый клиент. |
| A4.3–A4.4, C2.1.6 | Накапливаются версии и решение при отзыве. Назначения, очереди участков, подтверждение перехода оператора и критический старт остаются в контракте следующего среза. |
